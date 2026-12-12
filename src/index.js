import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  fetchLatestBaileysVersion,
  getContentType,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { useSupabaseAuthState } from './supabaseAuth.js';
import { startKeepAliveServer } from './server.js';
import {
  authorizeIncomingUser,
  ensureSuperAdminSeeded,
  extractSenderPhone,
  logActivity,
  normalizePhoneNumber,
  setAdminNotifier,
} from './accessControl.js';
import { startMemoryScheduler } from './memoryManager.js';
import { processUserMessage, setGroupLister } from './services/gemini.js';

const logger = pino({ level: 'silent' });

const DEFAULT_VN_PROMPT =
  'User mengirim Voice Note, dengarkan dan jalankan perintah atau tanggapi isinya.';

const IMAGE_EXTENSION_MAP = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const AUDIO_EXTENSION_MAP = {
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
};

const EXT_TO_MIME_MAP = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

let isWaConnected = false;
let activeSock = null;
const userProcessingQueues = new Map();

function stripJidDevice(jid) {
  if (!jid) return '';
  return String(jid).trim().replace(/:\d+(?=@)/, '');
}

/**
 * Extracts bot JID, LID, and normalized phone digits from active Baileys socket user.
 * @param {object} sock
 * @returns {{ botJid: string, botLid: string, botPhone: string, botLidUser: string }}
 */
export function getBotIdentities(sock) {
  const botJid = stripJidDevice(sock?.user?.id || '');
  const botLid = stripJidDevice(sock?.user?.lid || '');
  const botPhone = normalizePhoneNumber(
    sock?.user?.phoneNumber || sock?.user?.id || process.env.MAIN_WA_NUMBER || ''
  );
  const botLidUser = botLid ? botLid.split('@')[0] : '';
  return { botJid, botLid, botPhone, botLidUser };
}

/**
 * Parses comma-separated `ALLOWED_GROUP_JIDS` environment variable.
 * @param {string} [rawEnv]
 * @returns {string[]}
 */
export function parseAllowedGroupJids(rawEnv = process.env.ALLOWED_GROUP_JIDS) {
  return String(rawEnv || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function matchesBotIdentity(candidateJid, botIds) {
  const clean = stripJidDevice(candidateJid);
  if (!clean) return false;
  if (botIds?.botJid && clean === botIds.botJid) return true;
  if (botIds?.botLid && clean === botIds.botLid) return true;

  if (!clean.endsWith('@lid')) {
    const digits = normalizePhoneNumber(clean);
    if (botIds?.botPhone && digits && digits === botIds.botPhone) return true;
  }

  const userPart = clean.split('@')[0];
  if (botIds?.botLidUser && userPart && userPart === botIds.botLidUser) return true;
  return false;
}

/**
 * Extracts raw text/caption and `contextInfo` from any supported Baileys message wrapper without downloading media.
 * @param {object} message
 * @returns {{ rawText: string, contextInfo: object|null }}
 */
export function extractRawTextAndContextInfo(message) {
  const content = extractMessageContent(message);
  if (!content) {
    return { rawText: '', contextInfo: null };
  }

  const contentType = getContentType(content);
  const activeNode = contentType ? content[contentType] : null;
  const contextInfo =
    activeNode && typeof activeNode === 'object' ? activeNode.contextInfo || null : null;

  let rawText = '';
  if (contentType === 'conversation') {
    rawText = content.conversation || '';
  } else if (contentType === 'extendedTextMessage') {
    rawText = content.extendedTextMessage?.text || '';
  } else if (activeNode && typeof activeNode === 'object') {
    rawText = activeNode.caption || activeNode.text || '';
  }

  return { rawText, contextInfo };
}

/**
 * Checks whether a group message explicitly mentions/tags the bot or replies to a bot message.
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @param {{ botJid: string, botLid: string, botPhone: string, botLidUser: string }} botIds
 * @returns {boolean}
 */
export function isGroupMessageTriggered(msg, botIds) {
  const { rawText, contextInfo } = extractRawTextAndContextInfo(msg?.message);

  const mentionedJids = Array.isArray(contextInfo?.mentionedJid)
    ? contextInfo.mentionedJid
    : [];
  const isMentionedInContext = mentionedJids.some((jid) => matchesBotIdentity(jid, botIds));

  const text = String(rawText || '');
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasPhoneTag =
    Boolean(botIds?.botPhone) &&
    new RegExp(`@${escapeRegex(botIds.botPhone)}(?!\\d)`, 'i').test(text);
  const hasLidTag =
    Boolean(botIds?.botLidUser) &&
    new RegExp(`@${escapeRegex(botIds.botLidUser)}(?!\\d)`, 'i').test(text);

  const isReplyToBot = Boolean(
    contextInfo?.quotedMessage && matchesBotIdentity(contextInfo?.participant, botIds)
  );

  return isMentionedInContext || hasPhoneTag || hasLidTag || isReplyToBot;
}

/**
 * Strips bot `@<phone>` and `@<lid>` tags from incoming group message text before sending to Gemini.
 * @param {string} text
 * @param {{ botPhone?: string, botLidUser?: string }} botIds
 * @returns {string}
 */
export function stripBotMentions(text, botIds) {
  let cleaned = String(text || '');
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (botIds?.botPhone) {
    cleaned = cleaned.replace(new RegExp(`@${escapeRegex(botIds.botPhone)}(?!\\d)`, 'gi'), '');
  }
  if (botIds?.botLidUser) {
    cleaned = cleaned.replace(new RegExp(`@${escapeRegex(botIds.botLidUser)}(?!\\d)`, 'gi'), '');
  }
  return cleaned.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Serializes message handling per memory scope (`phoneNumber` or `group_<groupJid>`) so turns stay ordered.
 * @param {string} queueKey
 * @param {() => Promise<void>} taskFn
 * @returns {Promise<void>}
 */
function enqueueUserTask(queueKey, taskFn) {
  const prev = userProcessingQueues.get(queueKey) || Promise.resolve();
  const next = prev.then(taskFn).catch((err) => {
    console.error(`Error pada antrean pesan (${queueKey}):`, err);
  });
  userProcessingQueues.set(queueKey, next);
  next.finally(() => {
    if (userProcessingQueues.get(queueKey) === next) {
      userProcessingQueues.delete(queueKey);
    }
  });
  return next;
}

/**
 * Downloads media bytes from an incoming Baileys message as a Buffer.
 * @param {object} sock
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {Promise<Buffer>}
 */
async function downloadIncomingMediaBuffer(sock, msg) {
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );
}

/**
 * Resolves a useful MIME type for uploaded documents if WhatsApp reports application/octet-stream.
 * @param {string|undefined|null} rawMime
 * @param {string} fileName
 * @returns {string}
 */
function resolveDocumentMimeType(rawMime, fileName) {
  const clean = String(rawMime || '').trim();
  if (clean && clean !== 'application/octet-stream') {
    return clean;
  }
  const ext = path.extname(fileName || '').toLowerCase();
  return EXT_TO_MIME_MAP[ext] || clean || 'application/octet-stream';
}

/**
 * Extracts text/caption and downloadable media (image, document, or voice note/audio) from a Baileys message.
 * @param {object} sock
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {Promise<{ userText: string, mediaFile: { buffer: Buffer, mimeType: string, originalFileName: string } | null }>}
 */
async function extractIncomingPayload(sock, msg) {
  const content = extractMessageContent(msg.message);
  if (!content) {
    return { userText: '', mediaFile: null };
  }

  const contentType = getContentType(content);

  let userText = '';
  let mediaFile = null;

  if (contentType === 'conversation') {
    userText = content.conversation || '';
  } else if (contentType === 'extendedTextMessage') {
    userText = content.extendedTextMessage?.text || '';
  } else if (contentType === 'documentMessage') {
    const doc = content.documentMessage;
    const originalFileName = doc?.fileName || 'Document';
    const mimeType = resolveDocumentMimeType(doc?.mimetype, originalFileName);
    userText = doc?.caption || '';
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = { buffer, mimeType, originalFileName };
  } else if (contentType === 'imageMessage') {
    const img = content.imageMessage;
    const mimeType = img?.mimetype || 'image/jpeg';
    const baseMime = mimeType.split(';')[0].trim().toLowerCase();
    const ext = IMAGE_EXTENSION_MAP[baseMime] || '.jpg';
    userText = img?.caption || '';
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = {
      buffer,
      mimeType,
      originalFileName: `IMG-${Date.now()}${ext}`,
    };
  } else if (contentType === 'audioMessage') {
    const audio = content.audioMessage;
    const mimeType = audio?.mimetype || 'audio/ogg; codecs=opus';
    const baseMime = mimeType.split(';')[0].trim().toLowerCase();
    const ext = AUDIO_EXTENSION_MAP[baseMime] || '.ogg';
    const prefix = audio?.ptt ? 'PTT' : 'AUD';
    userText = DEFAULT_VN_PROMPT;
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = {
      buffer,
      mimeType,
      originalFileName: `${prefix}-${Date.now()}${ext}`,
    };
  }

  return { userText: userText.trim(), mediaFile };
}

/**
 * Connects WhatsApp Baileys using Supabase persistent auth state.
 */
async function connectWhatsApp() {
  const { state, saveCreds, clearSession } = await useSupabaseAuthState('main');

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
  });

  activeSock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nScan QR WhatsApp berikut untuk login (tersimpan permanen ke Supabase):');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isWaConnected = true;
      console.log('Bot asisten WhatsApp terhubung dan sesi tersinkron dengan Supabase!');
    }

    if (connection === 'close') {
      isWaConnected = false;
      const error = lastDisconnect?.error;
      const statusCode =
        error?.output?.statusCode ??
        (error ? new Boom(error).output?.statusCode : undefined);

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(
        `Koneksi WhatsApp terputus (status: ${statusCode ?? 'unknown'}). ${
          shouldReconnect ? 'Mencoba menghubungkan ulang...' : 'Sesi logged out.'
        }`
      );

      if (shouldReconnect) {
        setTimeout(() => {
          connectWhatsApp().catch((err) => console.error('Gagal reconnect WhatsApp:', err));
        }, 3000);
      } else {
        console.log('Membersihkan sesi Supabase agar bisa scan QR ulang saat restart...');
        await clearSession().catch((err) => console.error('Gagal hapus sesi:', err.message));
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.fromMe) continue;

        const remoteJid = msg.key.remoteJid;
        if (!remoteJid) continue;
        if (remoteJid === 'status@broadcast') continue;

        const isGroup = remoteJid.endsWith('@g.us');
        const botIds = getBotIdentities(sock);

        if (isGroup) {
          const allowedGroups = parseAllowedGroupJids();
          if (allowedGroups.length > 0 && !allowedGroups.includes(remoteJid)) {
            continue;
          }
          if (!isGroupMessageTriggered(msg, botIds)) {
            continue;
          }
        }

        const senderPhone = extractSenderPhone(msg.key);
        if (!senderPhone) {
          if (isGroup) {
            await logActivity({
              phoneNumber: String(msg.key.participant || msg.key.participantAlt || 'unknown'),
              userName: msg.pushName || 'Unknown',
              actionType: 'group_message',
              targetResource: remoteJid,
              status: 'denied',
              details: 'Pengirim di grup tidak memiliki nomor telepon yang dapat dinormalisasi.',
            });
          }
          continue;
        }

        // Layer 1 Door Filter: silently ignore unknown, inactive, or expired users
        const user = await authorizeIncomingUser(senderPhone);
        if (!user) {
          if (isGroup) {
            await logActivity({
              phoneNumber: senderPhone,
              userName: msg.pushName || 'Unknown',
              actionType: 'group_message',
              targetResource: remoteJid,
              status: 'denied',
              details: 'Pengirim di grup tidak terdaftar, nonaktif, atau kadaluarsa di bot_users.',
            });
          }
          continue;
        }

        const queueKey = isGroup ? `group_${remoteJid}` : user.phone_number;

        await enqueueUserTask(queueKey, async () => {
          const { userText: rawUserText, mediaFile } = await extractIncomingPayload(sock, msg);
          const userText = isGroup ? stripBotMentions(rawUserText, botIds) : rawUserText;
          if (!userText && !mediaFile) return;

          await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

          try {
            const { replyText, filesToSend } = await processUserMessage({
              user,
              userText,
              mediaFile,
              isGroup,
              groupJid: isGroup ? remoteJid : null,
            });

            if (replyText) {
              await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
            }

            for (const file of filesToSend) {
              await sock.sendMessage(
                remoteJid,
                {
                  document: file.buffer,
                  mimetype: file.mimeType,
                  fileName: file.name,
                },
                { quoted: msg }
              );
            }
          } catch (error) {
            console.error('Error saat memproses pesan:', error);
            const rawMsg = String(error?.message || 'Terjadi kesalahan internal.');
            let userMessage = `Maaf, proses gagal: ${rawMsg}`;
            if (/503|UNAVAILABLE|high demand/i.test(rawMsg)) {
              userMessage =
                'Maaf, server AI Gemini sedang mengalami lonjakan trafik sementara (503). Coba kirim ulang pesanmu beberapa detik lagi ya.';
            } else if (/429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg)) {
              userMessage =
                'Maaf, batas permintaan AI sementara tercapai (429). Tunggu beberapa detik lalu coba lagi ya.';
            }
            await sock
              .sendMessage(remoteJid, { text: userMessage }, { quoted: msg })
              .catch(() => {});
          } finally {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
          }
        });
      } catch (outerError) {
        console.error('Error pada handler messages.upsert:', outerError);
      }
    }
  });
}

/**
 * Bootstraps keep-alive HTTP server, RBAC super_admin seed, memory scheduler, and WhatsApp socket.
 */
async function bootstrap() {
  const hasOAuthDrive = Boolean(
    process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() &&
      process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() &&
      process.env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim()
  );
  console.log(
    hasOAuthDrive
      ? 'Google Drive auth: OAuth2 (akun user aktif — upload file didukung).'
      : 'Google Drive auth: Service Account (peringatan: kuota upload Drive 0 byte; isi GOOGLE_OAUTH_* di .env untuk upload).'
  );

  startKeepAliveServer({ isWaConnected: () => isWaConnected });

  setAdminNotifier(async (alertText) => {
    const rawAdmin = process.env.MAIN_WA_NUMBER;
    if (!rawAdmin || !activeSock || !isWaConnected) return;
    const adminJid = rawAdmin.includes('@')
      ? rawAdmin
      : `${normalizePhoneNumber(rawAdmin)}@s.whatsapp.net`;
    await activeSock.sendMessage(adminJid, { text: alertText });
  });

  setGroupLister(async () => {
    if (!activeSock || !isWaConnected) {
      throw new Error('WhatsApp belum terhubung.');
    }
    const groupsMap = await activeSock.groupFetchAllParticipating();
    return Object.values(groupsMap || {})
      .map((group) => ({
        jid: group.id,
        subject: group.subject || '(Tanpa Nama)',
        participantsCount: Array.isArray(group.participants) ? group.participants.length : 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
  });

  await ensureSuperAdminSeeded();
  startMemoryScheduler();
  await connectWhatsApp();
}

const currentFilePath = fileURLToPath(import.meta.url);
const entryFilePath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun =
  process.platform === 'win32'
    ? currentFilePath.toLowerCase() === entryFilePath.toLowerCase()
    : currentFilePath === entryFilePath;

if (isDirectRun) {
  bootstrap().catch((error) => {
    console.error('Fatal error saat menjalankan aplikasi:', error);
    process.exit(1);
  });
}
