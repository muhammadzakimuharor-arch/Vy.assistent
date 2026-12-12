import 'dotenv/config';
import { supabase } from './services/supabaseClient.js';
import {
  getDriveFileMetadata,
  resolveOrCreateFolderByNameOrId,
} from './services/googleDrive.js';

let adminNotifier = null;

/**
 * Registers a callback used to send urgent WhatsApp security alerts to MAIN_WA_NUMBER.
 * @param {(messageText: string) => Promise<void>} notifierFn
 */
export function setAdminNotifier(notifierFn) {
  adminNotifier = typeof notifierFn === 'function' ? notifierFn : null;
}

/**
 * Normalizes a WhatsApp JID or raw phone number into canonical digits-only `628xxx` format.
 * @param {string} jidOrPhone
 * @returns {string}
 */
export function normalizePhoneNumber(jidOrPhone) {
  if (!jidOrPhone) return '';
  const withoutDomain = String(jidOrPhone).split('@')[0].split(':')[0];
  let digits = withoutDomain.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }
  return digits;
}

/**
 * Extracts normalized `628xxx` phone number from an incoming Baileys message key.
 * Supports both private chats (remoteJid/remoteJidAlt) and group chats
 * (participant/participantAlt, preferring @s.whatsapp.net over @lid).
 * @param {import('@whiskeysockets/baileys').WAMessageKey} key
 * @returns {string}
 */
export function extractSenderPhone(key) {
  if (!key) return '';
  const isGroup = Boolean(key.remoteJid && key.remoteJid.endsWith('@g.us'));
  const candidates = isGroup
    ? [key.participant, key.participantAlt].filter(Boolean)
    : [key.remoteJid, key.remoteJidAlt].filter(Boolean);

  // Prefer explicit @s.whatsapp.net JID if primary ID is @lid.
  const sJid = candidates.find((jid) => jid.endsWith('@s.whatsapp.net'));
  return normalizePhoneNumber(sJid || candidates[0] || '');
}

/**
 * Returns the normalized super_admin phone number derived from MAIN_WA_NUMBER.
 * @returns {string}
 */
export function getSuperAdminPhone() {
  return normalizePhoneNumber(process.env.MAIN_WA_NUMBER || '');
}

/**
 * Ensures the super_admin from MAIN_WA_NUMBER exists and is active in `bot_users`.
 * @returns {Promise<void>}
 */
export async function ensureSuperAdminSeeded() {
  const superAdminPhone = getSuperAdminPhone();
  if (!superAdminPhone) {
    console.warn('MAIN_WA_NUMBER belum diatur; super_admin tidak di-seed.');
    return;
  }

  const { error } = await supabase.from('bot_users').upsert(
    {
      phone_number: superAdminPhone,
      name: 'Zaqi',
      role: 'super_admin',
      is_active: true,
      allowed_drive_folder_id: process.env.MAIN_DRIVE_FOLDER_ID || null,
      allowed_drive_folder_name: 'Drive Utama',
      can_view: true,
      can_upload: true,
      can_edit: true,
      can_delete: true,
      expires_at: null,
      notes: 'Super Admin utama dari MAIN_WA_NUMBER',
    },
    { onConflict: 'phone_number' }
  );

  if (error) {
    console.error('Gagal melakukan seed super_admin di bot_users:', error.message);
  }
}

/**
 * Checks `bot_users` for sender authorization, enforcing `is_active` and `expires_at`.
 * Returns null if unauthorized/inactive/expired (so caller ignores silently).
 * @param {string} phoneNumber
 * @returns {Promise<object|null>}
 */
export async function authorizeIncomingUser(phoneNumber) {
  const cleanPhone = normalizePhoneNumber(phoneNumber);
  if (!cleanPhone) return null;

  const { data: user, error } = await supabase
    .from('bot_users')
    .select('*')
    .eq('phone_number', cleanPhone)
    .maybeSingle();

  if (error) {
    console.error(`Gagal cek bot_users untuk ${cleanPhone}:`, error.message);
    return null;
  }

  // Fallback safeguard if super_admin hasn't been seeded yet
  if (!user && cleanPhone === getSuperAdminPhone()) {
    await ensureSuperAdminSeeded();
    return {
      phone_number: cleanPhone,
      name: 'Zaqi',
      role: 'super_admin',
      is_active: true,
      allowed_drive_folder_id: process.env.MAIN_DRIVE_FOLDER_ID || null,
      allowed_drive_folder_name: 'Drive Utama',
      can_view: true,
      can_upload: true,
      can_edit: true,
      can_delete: true,
      expires_at: null,
    };
  }

  if (!user || !user.is_active) {
    return null;
  }

  if (user.expires_at && new Date(user.expires_at).getTime() <= Date.now()) {
    await supabase
      .from('bot_users')
      .update({ is_active: false })
      .eq('phone_number', cleanPhone);
    return null;
  }

  return user;
}

/**
 * Writes an audit record to `activity_logs`.
 * @param {object} params
 * @param {string} params.phoneNumber
 * @param {string} [params.userName]
 * @param {string} params.actionType
 * @param {string} [params.targetResource]
 * @param {'allowed'|'denied'} params.status
 * @param {string} [params.details]
 * @returns {Promise<void>}
 */
export async function logActivity({
  phoneNumber,
  userName = '',
  actionType,
  targetResource = '',
  status,
  details = '',
}) {
  try {
    await supabase.from('activity_logs').insert({
      phone_number: phoneNumber,
      user_name: userName,
      action_type: actionType,
      target_resource: targetResource,
      status,
      details,
    });
  } catch (error) {
    console.error('Gagal menulis activity_logs:', error.message);
  }
}

/**
 * Sends a short security alert message to MAIN_WA_NUMBER on denied member attempts.
 * @param {object} user
 * @param {string} actionType
 * @param {string} targetResource
 * @param {string} reason
 */
async function notifySecurityViolation(user, actionType, targetResource, reason) {
  if (!adminNotifier) return;
  const text = [
    '*[PERINGATAN KEAMANAN]* Percobaan akses ditolak:',
    `- User: ${user.name} (${user.phone_number})`,
    `- Aksi: ${actionType}`,
    `- Target: ${targetResource || '-'}`,
    `- Alasan: ${reason}`,
  ].join('\n');

  try {
    await adminNotifier(text);
  } catch (error) {
    console.error('Gagal mengirim notifikasi keamanan ke super_admin:', error.message);
  }
}

/**
 * Hard Sandbox verification for member Drive actions:
 * verifies permission flag AND verifies `parents` contains `user.allowed_drive_folder_id`.
 * Logs denied attempts and alerts super_admin via WhatsApp.
 * @param {object} user
 * @param {'can_view'|'can_upload'|'can_edit'|'can_delete'} permissionFlag
 * @param {string} actionType
 * @param {string|null} [fileId]
 * @returns {Promise<{ fileMeta: object|null }>}
 */
export async function enforceMemberSandbox(user, permissionFlag, actionType, fileId = null) {
  if (user.role === 'super_admin') {
    return { fileMeta: null };
  }

  const allowedFolderId = user.allowed_drive_folder_id;
  if (!allowedFolderId) {
    const reason = 'Folder Drive member belum dikonfigurasi.';
    await logActivity({
      phoneNumber: user.phone_number,
      userName: user.name,
      actionType,
      targetResource: fileId || '-',
      status: 'denied',
      details: reason,
    });
    await notifySecurityViolation(user, actionType, fileId || '-', reason);
    throw new Error(`Akses ditolak: ${reason}`);
  }

  if (!user[permissionFlag]) {
    const reason = `Izin ${permissionFlag} tidak aktif untuk user ini.`;
    await logActivity({
      phoneNumber: user.phone_number,
      userName: user.name,
      actionType,
      targetResource: fileId || allowedFolderId,
      status: 'denied',
      details: reason,
    });
    await notifySecurityViolation(user, actionType, fileId || allowedFolderId, reason);
    throw new Error(`Akses ditolak: Anda tidak memiliki izin untuk aksi "${actionType}".`);
  }

  if (!fileId) {
    return { fileMeta: null };
  }

  const fileMeta = await getDriveFileMetadata(fileId);
  const parents = Array.isArray(fileMeta.parents) ? fileMeta.parents : [];

  if (
    fileMeta.mimeType === 'application/vnd.google-apps.shortcut' ||
    !parents.includes(allowedFolderId)
  ) {
    const reason = `File "${fileMeta.name || fileId}" berada di luar folder sandbox (${allowedFolderId}).`;
    await logActivity({
      phoneNumber: user.phone_number,
      userName: user.name,
      actionType,
      targetResource: `${fileMeta.name || fileId} (${fileId})`,
      status: 'denied',
      details: reason,
    });
    await notifySecurityViolation(user, actionType, `${fileMeta.name || fileId}`, reason);
    throw new Error('Akses ditolak: File tersebut berada di luar folder yang diizinkan.');
  }

  return { fileMeta };
}

/**
 * Grants or updates Drive access for a member in `bot_users` (super_admin only).
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function grantMemberAccess({
  phone_number,
  name,
  folder_name_or_id,
  can_view = true,
  can_upload = true,
  can_edit = false,
  can_delete = false,
  duration_hours = null,
}) {
  const normalizedPhone = normalizePhoneNumber(phone_number);
  if (!normalizedPhone) {
    throw new Error('Nomor HP member tidak valid.');
  }
  if (normalizedPhone === getSuperAdminPhone()) {
    throw new Error('Tidak dapat mengubah role super_admin menjadi member.');
  }
  if (!name || !String(name).trim()) {
    throw new Error('Nama member wajib diisi.');
  }

  const mainDriveId = process.env.MAIN_DRIVE_FOLDER_ID;
  const folder = await resolveOrCreateFolderByNameOrId(mainDriveId, folder_name_or_id);

  const numericHours =
    duration_hours !== null && duration_hours !== undefined && duration_hours !== ''
      ? Number(duration_hours)
      : null;

  const expiresAt =
    numericHours !== null && Number.isFinite(numericHours) && numericHours > 0
      ? new Date(Date.now() + numericHours * 3600 * 1000).toISOString()
      : null;

  const payload = {
    phone_number: normalizedPhone,
    name: String(name).trim(),
    role: 'member',
    is_active: true,
    allowed_drive_folder_id: folder.id,
    allowed_drive_folder_name: folder.name,
    can_view: Boolean(can_view),
    can_upload: Boolean(can_upload),
    can_edit: Boolean(can_edit),
    can_delete: Boolean(can_delete),
    expires_at: expiresAt,
  };

  const { data, error } = await supabase
    .from('bot_users')
    .upsert(payload, { onConflict: 'phone_number' })
    .select()
    .single();

  if (error) {
    throw new Error(`Gagal menyimpan akses member: ${error.message}`);
  }

  await logActivity({
    phoneNumber: getSuperAdminPhone(),
    userName: 'Super Admin',
    actionType: 'grant_member_access',
    targetResource: `${payload.name} (${normalizedPhone}) -> ${folder.name}`,
    status: 'allowed',
    details: `view=${payload.can_view}, upload=${payload.can_upload}, edit=${payload.can_edit}, delete=${payload.can_delete}, expires_at=${expiresAt || 'never'}`,
  });

  return data;
}

/**
 * Revokes access (sets `is_active = false`) for a member matching phone number or name.
 * @param {string} phoneOrName
 * @returns {Promise<{ revokedUsers: Array<{ phone_number: string, name: string }> }>}
 */
export async function revokeMemberAccess(phoneOrName) {
  const queryText = String(phoneOrName || '').trim();
  if (!queryText) {
    throw new Error('phone_number_or_name wajib diisi.');
  }

  const maybePhone = normalizePhoneNumber(queryText);
  const { data: members, error } = await supabase
    .from('bot_users')
    .select('phone_number, name, is_active')
    .eq('role', 'member');

  if (error) {
    throw new Error(`Gagal membaca daftar member: ${error.message}`);
  }

  const matched = (members || []).filter(
    (m) =>
      (maybePhone && m.phone_number === maybePhone) ||
      m.name.toLowerCase() === queryText.toLowerCase() ||
      m.name.toLowerCase().includes(queryText.toLowerCase())
  );

  if (matched.length === 0) {
    throw new Error(`Member "${queryText}" tidak ditemukan.`);
  }

  const targetPhones = matched.map((m) => m.phone_number);
  const { error: updateErr } = await supabase
    .from('bot_users')
    .update({ is_active: false })
    .in('phone_number', targetPhones);

  if (updateErr) {
    throw new Error(`Gagal mencabut akses member: ${updateErr.message}`);
  }

  await logActivity({
    phoneNumber: getSuperAdminPhone(),
    userName: 'Super Admin',
    actionType: 'revoke_member_access',
    targetResource: matched.map((m) => `${m.name} (${m.phone_number})`).join(', '),
    status: 'allowed',
    details: 'Akses member dinonaktifkan.',
  });

  return { revokedUsers: matched.map((m) => ({ phone_number: m.phone_number, name: m.name })) };
}

/**
 * Emergency lockdown: disables all `member` accounts at once.
 * @returns {Promise<{ disabledCount: number }>}
 */
export async function lockdownAllMembers() {
  const { data, error } = await supabase
    .from('bot_users')
    .update({ is_active: false })
    .eq('role', 'member')
    .eq('is_active', true)
    .select('phone_number');

  if (error) {
    throw new Error(`Gagal melakukan lockdown member: ${error.message}`);
  }

  const count = data?.length || 0;
  await logActivity({
    phoneNumber: getSuperAdminPhone(),
    userName: 'Super Admin',
    actionType: 'lockdown_all_members',
    targetResource: 'ALL_MEMBERS',
    status: 'allowed',
    details: `Menonaktifkan ${count} akun member.`,
  });

  return { disabledCount: count };
}

/**
 * Lists all members with remaining expiration info and the last 10 activity logs.
 * @returns {Promise<{ members: object[], recentLogs: object[] }>}
 */
export async function listMembersAndLogs() {
  const [membersRes, logsRes] = await Promise.all([
    supabase
      .from('bot_users')
      .select('*')
      .eq('role', 'member')
      .order('created_at', { ascending: false }),
    supabase
      .from('activity_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(10),
  ]);

  if (membersRes.error || logsRes.error) {
    throw new Error(
      `Gagal membaca data member/log: ${membersRes.error?.message || logsRes.error?.message}`
    );
  }

  const nowMs = Date.now();
  const members = (membersRes.data || []).map((m) => {
    let remainingHours = null;
    let isExpired = false;
    if (m.expires_at) {
      const diffMs = new Date(m.expires_at).getTime() - nowMs;
      isExpired = diffMs <= 0;
      remainingHours = isExpired ? 0 : Number((diffMs / 3600000).toFixed(1));
    }

    return {
      phone_number: m.phone_number,
      name: m.name,
      is_active: m.is_active && !isExpired,
      is_expired: isExpired,
      remaining_hours: remainingHours,
      expires_at: m.expires_at,
      allowed_drive_folder_id: m.allowed_drive_folder_id,
      allowed_drive_folder_name: m.allowed_drive_folder_name,
      permissions: {
        can_view: m.can_view,
        can_upload: m.can_upload,
        can_edit: m.can_edit,
        can_delete: m.can_delete,
      },
    };
  });

  return {
    members,
    recentLogs: logsRes.data || [],
  };
}
