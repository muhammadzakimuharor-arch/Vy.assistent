import 'dotenv/config';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GoogleGenAI, Type } from '@google/genai';
import {
  appendSheetRow,
  createSheetTab,
  deleteSheetRow,
  listSheetTabs,
  readSheetRows,
  updateSheetRow,
} from './googleSheets.js';
import {
  downloadDriveFileBuffer,
  readDriveFileContent,
  renameDriveFile,
  searchDriveFiles,
  searchMemberDriveFiles,
  trashDriveFile,
  uploadDriveFileBuffer,
} from './googleDrive.js';
import {
  GROUP_CHAT_LIMIT,
  ensureMemoryCompaction,
  getMemoryContext,
  getTodayChatHistory,
  saveChatMessage,
  saveUserFact,
} from '../memoryManager.js';
import {
  enforceMemberSandbox,
  grantMemberAccess,
  listMembersAndLogs,
  lockdownAllMembers,
  logActivity,
  revokeMemberAccess,
} from '../accessControl.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const MAX_TOOL_ITERATIONS = 8;
const MAX_INLINE_MEDIA_BYTES = 18 * 1024 * 1024;
const RETRY_DELAYS_MS = [1200, 2500];

/**
 * Checks whether a Gemini API error is a transient overload/rate-limit failure safe to retry.
 * @param {any} error
 * @returns {boolean}
 */
function isTransientGeminiError(error) {
  const status = Number(error?.status || error?.code || 0);
  if (status === 429 || status === 500 || status === 503) return true;
  const msg = String(error?.message || '');
  return /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(msg);
}

/**
 * Calls `ai.models.generateContent` with short exponential backoff on transient 503/429 spikes.
 * @param {object} params
 * @returns {Promise<any>}
 */
async function generateContentWithRetry(params) {
  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_DELAYS_MS.length && isTransientGeminiError(error)) {
        const waitMs = RETRY_DELAYS_MS[attempt];
        console.warn(
          `Gemini API sementara sibuk (percobaan ${attempt + 1}), mencoba ulang dalam ${waitMs}ms...`
        );
        await delay(waitMs);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

let groupLister = null;

/**
 * Registers a callback used by `list_joined_groups` to fetch WhatsApp groups the bot joined.
 * @param {() => Promise<Array<{ jid: string, subject: string, participantsCount: number }>>} listerFn
 */
export function setGroupLister(listerFn) {
  groupLister = typeof listerFn === 'function' ? listerFn : null;
}

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
};

// --- Tool Declarations ---

const FACT_TOOL = {
  name: 'save_user_fact',
  description:
    'Menyimpan fakta atau preferensi jangka panjang penting milik user ke memori inti permanen (user_facts).',
  parameters: {
    type: Type.OBJECT,
    properties: {
      fact_key: {
        type: Type.STRING,
        description:
          'Kunci fakta singkat dan unik, contoh: "panggilan_favorit", "format_laporan", "lokasi_domisili".',
      },
      fact_value: {
        type: Type.STRING,
        description: 'Nilai fakta yang ingin diingat secara permanen.',
      },
    },
    required: ['fact_key', 'fact_value'],
  },
};

const SHEET_TOOLS = [
  {
    name: 'append_sheet_row',
    description:
      'Menambahkan satu baris data baru ke tab tertentu pada Google Sheets milik user.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description:
            'Nama tab tujuan atau range kolom di Google Sheet, contoh: "Keuangan", "Catatan", atau "Keuangan!A:E".',
        },
        values: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Daftar nilai tiap kolom dalam 1 baris secara berurutan sebagai array of strings.',
        },
      },
      required: ['tabName', 'values'],
    },
  },
  {
    name: 'read_sheet_rows',
    description:
      'Membaca baris data dari tab/range tertentu pada Google Sheets beserta nomor baris aslinya (Row 2: [...], dst.). Wajib dipanggil sebelum update_sheet_row atau delete_sheet_row.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        range: {
          type: Type.STRING,
          description: 'Range A1 notation yang ingin dibaca, contoh: "Keuangan!A1:E50".',
        },
      },
      required: ['range'],
    },
  },
  {
    name: 'delete_sheet_row',
    description:
      'Menghapus satu baris pada Google Sheets berdasarkan nomor baris 1-indexed (rowNumber >= 2). Pastikan sudah memverifikasi nomor baris via read_sheet_rows terlebih dahulu.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description: 'Nama tab sheet tujuan, contoh: "Keuangan" atau "Catatan".',
        },
        rowNumber: {
          type: Type.INTEGER,
          description: 'Nomor baris 1-indexed yang akan dihapus (wajib >= 2 agar header aman).',
        },
      },
      required: ['tabName', 'rowNumber'],
    },
  },
  {
    name: 'update_sheet_row',
    description:
      'Memperbarui isi baris tertentu pada Google Sheets berdasarkan nomor baris 1-indexed. Pastikan sudah memverifikasi nomor baris via read_sheet_rows terlebih dahulu.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description: 'Nama tab sheet tujuan, contoh: "Keuangan" atau "Catatan".',
        },
        rowNumber: {
          type: Type.INTEGER,
          description: 'Nomor baris 1-indexed yang akan diperbarui.',
        },
        values: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Daftar nilai kolom pengganti untuk baris tersebut secara berurutan sebagai array of strings.',
        },
      },
      required: ['tabName', 'rowNumber', 'values'],
    },
  },
];

const ADMIN_TOOLS = [
  {
    name: 'grant_member_access',
    description:
      'Memberikan atau memperbarui akses Google Drive terbatas (sandbox) untuk member/tamu baru di bot_users.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        phone_number: {
          type: Type.STRING,
          description: 'Nomor HP/WA member (misal "08123456789" atau "628123456789").',
        },
        name: {
          type: Type.STRING,
          description: 'Nama panggilan member.',
        },
        folder_name_or_id: {
          type: Type.STRING,
          description:
            'Nama folder baru/existing di dalam Drive Utama (misal "Referensi Artikel") atau Google Drive Folder ID.',
        },
        can_view: {
          type: Type.BOOLEAN,
          description: 'Izinkan melihat, mencari, membaca, dan mengunduh file (default true).',
        },
        can_upload: {
          type: Type.BOOLEAN,
          description: 'Izinkan mengunggah file ke folder tersebut (default true).',
        },
        can_edit: {
          type: Type.BOOLEAN,
          description: 'Izinkan mengubah/rename file di folder tersebut (default false).',
        },
        can_delete: {
          type: Type.BOOLEAN,
          description: 'Izinkan menghapus (memindahkan ke trash) file di folder tersebut (default false).',
        },
        duration_hours: {
          type: Type.NUMBER,
          description:
            'Durasi masa berlaku akses dalam jam (misal 72 untuk 3 hari). Kosongkan/null jika tanpa batas waktu.',
        },
      },
      required: ['phone_number', 'name', 'folder_name_or_id'],
    },
  },
  {
    name: 'revoke_member_access',
    description:
      'Mencabut akses member tertentu (set is_active = false) berdasarkan nomor HP atau nama.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        phone_number_or_name: {
          type: Type.STRING,
          description: 'Nomor HP atau nama member yang aksesnya ingin dicabut.',
        },
      },
      required: ['phone_number_or_name'],
    },
  },
  {
    name: 'lockdown_all_members',
    description:
      'Tombol darurat untuk menonaktifkan seluruh user ber-role member sekaligus (is_active = false).',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'list_members_and_logs',
    description:
      'Menampilkan daftar seluruh member (status aktif, sisa masa aktif, izin aksi, folder Drive) serta 10 log aktivitas terakhir.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'list_sheet_tabs',
    description: 'Membaca daftar seluruh nama tab/sheet yang ada di dalam MAIN_SHEET_ID.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'create_sheet_tab',
    description:
      'Membuat tab/sheet baru di dalam MAIN_SHEET_ID dan mengisi baris header pertama.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tab_name: {
          type: Type.STRING,
          description: 'Nama tab baru yang ingin dibuat.',
        },
        headers_array: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Daftar judul kolom pada baris pertama tab baru.',
        },
      },
      required: ['tab_name'],
    },
  },
];

const LIST_GROUPS_TOOL = {
  name: 'list_joined_groups',
  description:
    'Menampilkan daftar grup WhatsApp tempat bot tergabung beserta nama grup, Group JID (@g.us), dan jumlah anggota (khusus Super Admin di chat pribadi).',
  parameters: {
    type: Type.OBJECT,
    properties: {},
  },
};

function buildDriveTools(isSuperAdmin) {
  return [
    {
      name: 'search_drive_files',
      description: isSuperAdmin
        ? 'Mencari file di Google Drive user (utama, kedua, atau semua) termasuk subfolder berdasarkan kecocokan nama file maupun isi teks file.'
        : 'Mencari file di dalam folder Drive yang diizinkan untuk Anda berdasarkan kecocokan nama atau isi file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          keyword: {
            type: Type.STRING,
            description:
              'Kata kunci pencarian nama atau isi file. Gunakan string kosong "" untuk melihat daftar file terbaru.',
          },
          ...(isSuperAdmin
            ? {
                driveTarget: {
                  type: Type.STRING,
                  format: 'enum',
                  enum: ['utama', 'kedua', 'semua'],
                  description:
                    'Target penyimpanan Drive: "utama", "kedua", atau "semua" (default "semua").',
                },
              }
            : {}),
        },
        required: ['keyword'],
      },
    },
    {
      name: 'read_drive_file_content',
      description:
        'Mengintip dan membaca isi file di Google Drive berdasarkan fileId (Google Docs, Sheets, teks/CSV/JSON, PDF, gambar).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID file Google Drive dari hasil search_drive_files.',
          },
        },
        required: ['fileId'],
      },
    },
    {
      name: 'send_drive_file_to_wa',
      description:
        'Mengunduh file dari Google Drive berdasarkan fileId agar dikirimkan ke chat WhatsApp user.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID file Google Drive dari hasil search_drive_files.',
          },
        },
        required: ['fileId'],
      },
    },
    {
      name: 'upload_wa_file_to_drive',
      description:
        'Mengunggah file, foto, PDF, atau voice note yang dikirim user pada pesan WhatsApp saat ini ke Google Drive. Jika nama asli generik, buat nama file baru yang deskriptif dengan ekstensi asli.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          targetFileName: {
            type: Type.STRING,
            description:
              'Nama file tujuan di Google Drive lengkap dengan ekstensinya, contoh: "Struk_Belanja_2026-12-13.jpg".',
          },
          ...(isSuperAdmin
            ? {
                driveTarget: {
                  type: Type.STRING,
                  format: 'enum',
                  enum: ['utama', 'kedua'],
                  description:
                    'Target Google Drive: "utama" (default 400 GB) atau "kedua" (drive bot 15 GB).',
                },
                subfolderName: {
                  type: Type.STRING,
                  description:
                    'Nama subfolder opsional di dalam drive target. Jika belum ada akan dibuatkan otomatis.',
                },
              }
            : {}),
        },
        required: [],
      },
    },
    {
      name: 'rename_drive_file',
      description: 'Mengubah nama file Google Drive berdasarkan fileId.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID file Google Drive yang ingin diubah namanya.',
          },
          newName: {
            type: Type.STRING,
            description: 'Nama file baru lengkap dengan ekstensi jika ada.',
          },
        },
        required: ['fileId', 'newName'],
      },
    },
    ...(isSuperAdmin
      ? []
      : [
          {
            name: 'delete_drive_file',
            description:
              'Memindahkan file di folder sandbox member ke trash Google Drive (memerlukan izin can_delete).',
            parameters: {
              type: Type.OBJECT,
              properties: {
                fileId: {
                  type: Type.STRING,
                  description: 'ID file Google Drive yang akan dihapus (dipindahkan ke trash).',
                },
              },
              required: ['fileId'],
            },
          },
        ]),
  ];
}

/**
 * Normalizes MIME type by stripping parameters (e.g. "; codecs=opus") for Gemini inlineData.
 * @param {string} mimeType
 * @returns {string}
 */
function normalizeMimeType(mimeType) {
  return String(mimeType || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

/**
 * Checks whether a MIME type can be sent directly to Gemini as inlineData.
 * @param {string} baseMime
 * @returns {boolean}
 */
function isInlineDataSupported(baseMime) {
  return (
    baseMime.startsWith('image/') ||
    baseMime.startsWith('audio/') ||
    baseMime === 'application/pdf' ||
    baseMime.startsWith('text/')
  );
}

/**
 * Sanitizes targetFileName and guarantees the original extension is preserved.
 * @param {string} requestedName
 * @param {string} originalFileName
 * @param {string} baseMime
 * @returns {string}
 */
function resolveUploadFileName(requestedName, originalFileName, baseMime) {
  const sanitized = String(requestedName || originalFileName || 'file')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();

  const fallbackExt = path.extname(originalFileName || '') || MIME_TO_EXT[baseMime] || '';
  if (!path.extname(sanitized) && fallbackExt) {
    return `${sanitized}${fallbackExt}`;
  }
  return sanitized;
}

/**
 * Formats isolated 4-layer memory context (facts + daily/weekly/monthly summaries) for System Prompt.
 * @param {{ daily: object[], weekly: object[], monthly: object[], facts: object[] }} memoryCtx
 * @returns {string}
 */
function formatMemorySection(memoryCtx) {
  const lines = ['Memori Jangka Panjang & Ringkasan Riwayat User Ini:'];

  if (memoryCtx.facts.length > 0) {
    lines.push('- Fakta Permanen (user_facts):');
    for (const f of memoryCtx.facts) {
      lines.push(`  • ${f.fact_key}: ${f.fact_value}`);
    }
  } else {
    lines.push('- Fakta Permanen: (belum ada fakta tersimpan)');
  }

  if (memoryCtx.daily.length > 0) {
    lines.push('- Ringkasan Harian Terakhir (maks 7 hari):');
    for (const d of memoryCtx.daily) {
      lines.push(`  [${d.period_key}]\n  ${d.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  if (memoryCtx.weekly.length > 0) {
    lines.push('- Ringkasan Mingguan Terbaru:');
    for (const w of memoryCtx.weekly) {
      lines.push(`  [${w.period_key}]\n  ${w.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  if (memoryCtx.monthly.length > 0) {
    lines.push('- Ringkasan Bulanan Terbaru:');
    for (const m of memoryCtx.monthly) {
      lines.push(`  [${m.period_key}]\n  ${m.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  return lines.join('\n');
}

/**
 * Returns the active tool declarations permitted for the current role and chat context.
 * @param {{ isSuperAdmin: boolean, isGroup: boolean }} params
 * @returns {Array<object>}
 */
export function getActiveToolDeclarations({ isSuperAdmin, isGroup }) {
  if (isGroup) {
    // In public groups, strictly disable Sheets, Admin, group-listing, and personal fact tools.
    return [...buildDriveTools(isSuperAdmin)];
  }
  return isSuperAdmin
    ? [...SHEET_TOOLS, ...buildDriveTools(true), FACT_TOOL, ...ADMIN_TOOLS, LIST_GROUPS_TOOL]
    : [...buildDriveTools(false), FACT_TOOL];
}

/**
 * Builds role-specific system instruction with isolated memory injected (private chats only).
 * @param {object} user
 * @param {object} memoryCtx
 * @param {{ isGroup?: boolean, groupJid?: string|null }} [options]
 * @returns {string}
 */
export function buildSystemInstruction(user, memoryCtx, { isGroup = false, groupJid = null } = {}) {
  const nowWib = new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta',
  }).format(new Date());

  const todayIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
  }).format(new Date());

  const groupPrivacyNotice = isGroup
    ? [
        '',
        'KONTEKS GRUP WHATSAPP PUBLIK & ISOLASI PRIVASI (WAJIB DIPATUHI):',
        `- Kamu sedang berada di dalam grup WhatsApp publik (Group JID: ${groupJid || '-'}), dan sedang merespons pesan dari "${user.name || user.phone_number}" (role: ${user.role}).`,
        '- DILARANG KERAS menyebutkan, membocorkan, atau mengarang data pribadi admin, catatan keuangan, isi Google Sheets, daftar member, riwayat chat pribadi, maupun fakta/memori jangka panjang milik Super Admin di dalam grup ini.',
        '- Tool Google Sheets, manajemen admin/member, daftar grup, dan save_user_fact dinonaktifkan selama di dalam grup demi menjaga kerahasiaan data pribadi admin.',
      ]
    : [];

  const memoryBlock = isGroup ? '' : formatMemorySection(memoryCtx);

  if (user.role !== 'super_admin') {
    return [
      `Kamu adalah asisten WhatsApp yang membantu ${user.name} mengakses ruang kerja Google Drive khusus miliknya.`,
      `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
      ...groupPrivacyNotice,
      '',
      'Gaya komunikasi:',
      '- Gunakan Bahasa Indonesia yang ramah, santai, profesional, to-the-point, dan mudah dibaca di WhatsApp.',
      '',
      'Hak Akses & Batasan Sandbox Anda (WAJIB DIPATUHI):',
      `- Folder Drive yang diizinkan: "${user.allowed_drive_folder_name || 'Folder Khusus'}" (ID: ${user.allowed_drive_folder_id || '-'}).`,
      `- Izin aksi aktif: view/download=${Boolean(user.can_view)}, upload=${Boolean(user.can_upload)}, edit/rename=${Boolean(user.can_edit)}, delete=${Boolean(user.can_delete)}.`,
      '- Anda hanya boleh mengelola file di dalam folder sandbox tersebut.',
      '- Anda TIDAK memiliki akses ke Google Sheets, Drive lain, data user lain, maupun perintah admin.',
      '',
      'Kemampuan Multimodal & Auto-Rename:',
      '- Dengarkan Voice Note (audio/*), analisis gambar (image/*) dan dokumen PDF secara langsung.',
      '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]` dan user meminta simpan/upload ke Drive, LANGSUNG panggil tool `upload_wa_file_to_drive` (abaikan riwayat kegagalan lama di chat sebelumnya).',
      '- Saat upload dengan nama bawaan generik (IMG-..., AUD-..., PTT-..., Document), ganti dengan nama file yang rapi dan deskriptif dengan ekstensi asli.',
      ...(isGroup
        ? []
        : [
            '- Gunakan save_user_fact bila user menyampaikan preferensi atau fakta penting miliknya sendiri.',
          ]),
      ...(memoryBlock ? ['', memoryBlock] : []),
    ].join('\n');
  }

  if (isGroup) {
    return [
      `Kamu adalah asisten WhatsApp yang merespons ${user.name || 'Zaqi'} (Super Admin) di dalam grup WhatsApp.`,
      `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
      ...groupPrivacyNotice,
      '',
      'Gaya komunikasi:',
      '- Gunakan Bahasa Indonesia yang ramah, ringkas, sopan, profesional, dan nyaman dibaca di grup WhatsApp.',
      '- Saat menampilkan hasil pencarian Drive, sertakan nama file beserta fileId secara ringkas bila diperlukan.',
      '',
      'Kemampuan Multimodal & Google Drive di Grup:',
      '- Dengarkan Voice Note (audio/*), analisis gambar (image/*) serta dokumen PDF/teks sesuai kebutuhan diskusi grup.',
      '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]` dan user meminta simpan/upload ke Drive, LANGSUNG panggil tool `upload_wa_file_to_drive` (abaikan riwayat kegagalan lama di chat sebelumnya).',
      '- Akses Google Drive tersedia ("utama" sebagai default 400 GB, atau "kedua" bila diminta), namun berhati-hatilah agar tidak menampilkan atau membocorkan file sensitif/pribadi admin tanpa diminta secara eksplisit.',
      '- JANGAN PERNAH menghapus file Google Drive secara permanen.',
      '- Jangan mengarang isi file, ID file, atau link. Selalu verifikasi melalui tool Drive bila diminta.',
    ].join('\n');
  }

  return [
    `Kamu adalah asisten pribadi serba bisa untuk ${user.name || 'Zaqi'} (Super Admin) via WhatsApp.`,
    `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
    '',
    'Gaya komunikasi:',
    '- Gunakan Bahasa Indonesia yang santai, adaptif (fleksibel mengikuti panggilan atau nada bicara user seperti Bos/sayang/dll), to-the-point, dan cerdas layaknya rekan kerja teknis yang cekatan.',
    '- Format balasan rapi dan ringkas agar nyaman dibaca di layar WhatsApp.',
    '- Saat menampilkan hasil pencarian Drive, sertakan nama file beserta fileId secara ringkas bila user mungkin menindaklanjutinya.',
    '',
    'Kemampuan Multimodal (Voice Note, Foto/Vision, PDF/Dokumen):',
    '- Voice Note (audio/*): Dengarkan langsung isi audio/VN yang dikirim user dan langsung jalankan perintah di dalamnya atau tanggapi isinya secara natural.',
    '- Foto/Vision & PDF: Analisis gambar (struk belanja, nota, catatan, screenshot) maupun isi PDF/teks secara langsung. Jika diminta mencatat transaksi dari foto struk, ekstrak item, tanggal, nominal/totalnya secara akurat lalu simpan ke Google Sheets.',
    '',
    'Arsitektur Dual-Drive Google Drive:',
    '- "utama": Drive akun utama user berkapasitas besar (400 GB). Gunakan "utama" sebagai default jika user tidak menyebut pilihan drive saat menyimpan/upload file.',
    '- "kedua": Drive akun bot berkapasitas 15 GB. Gunakan "kedua" hanya jika user secara eksplisit meminta simpan atau cari di "drive kedua", "drive bot", atau "drive cadangan".',
    '- Saat mencari file tanpa spesifikasi drive dari user, gunakan driveTarget "semua" agar pencarian mencakup kedua drive.',
    '',
    'Aturan Auto-Rename saat Upload (upload_wa_file_to_drive):',
    '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]`, file fisik BENAR-BENAR TERLAMPIR dan siap diunggah. Jika user meminta simpan/upload file tersebut ke Google Drive, LANGSUNG panggil tool `upload_wa_file_to_drive` sekarang (jangan pernah mengklaim tidak ada file fisik dan abaikan catatan gagal upload di riwayat chat lama).',
    '- Jika user tidak menentukan nama file secara eksplisit dan nama file bawaan WhatsApp bersifat generik (seperti "IMG-...", "AUD-...", "PTT-...", atau "Document"), buatkan nama file baru yang rapi, deskriptif sesuai isi/konteks media, dan pertahankan ekstensi aslinya (contoh: "Struk_Belanja_2026-12-13.jpg" atau "Catatan_Rapat.pdf").',
    '',
    'Manajemen Memori, Sheets, Drive, Grup, dan Akses Tamu (Admin Tools):',
    '- Gunakan save_user_fact jika user menyampaikan fakta pribadi jangka panjang yang penting (misal preferensi, rekening, target, atau kebiasaan).',
    '- Sebelum memanggil delete_sheet_row atau update_sheet_row, SELALU panggil read_sheet_rows terlebih dahulu untuk memastikan nomor baris (Row X) yang tepat.',
    '- Gunakan list_sheet_tabs / create_sheet_tab saat user menanyakan daftar tab atau meminta membuat tab baru beserta header kolomnya.',
    '- Gunakan grant_member_access, revoke_member_access, lockdown_all_members, dan list_members_and_logs untuk mengelola akses WhatsApp member/tamu ke folder Drive tertentu.',
    '- Gunakan list_joined_groups bila admin meminta daftar nama grup dan Group JID (@g.us) tempat bot tergabung.',
    '- JANGAN PERNAH menghapus file Google Drive secara permanen. Jika diminta menghapus file Drive permanen, tolak dengan sopan dan sarankan hapus manual lewat Google Drive.',
    '- Selalu minta konfirmasi sebelum menimpa/menghapus data penting bila instruksi masih ambigu.',
    '- Jangan mengarang isi file, ID file, link, log, atau isi Google Sheet. Selalu verifikasi melalui tool.',
    '',
    memoryBlock,
  ].join('\n');
}

/**
 * Resolves super_admin drive folder targets.
 * @param {'utama'|'kedua'|'semua'} driveTarget
 * @returns {Array<{ label: string, folderId: string }>}
 */
function resolveSuperAdminDriveTargets(driveTarget = 'semua') {
  const utamaId = process.env.MAIN_DRIVE_FOLDER_ID;
  const keduaId = process.env.SECONDARY_DRIVE_FOLDER_ID;

  if (driveTarget === 'utama') {
    return utamaId ? [{ label: 'utama', folderId: utamaId }] : [];
  }
  if (driveTarget === 'kedua') {
    return keduaId ? [{ label: 'kedua', folderId: keduaId }] : [];
  }
  return [
    ...(utamaId ? [{ label: 'utama', folderId: utamaId }] : []),
    ...(keduaId ? [{ label: 'kedua', folderId: keduaId }] : []),
  ];
}

/**
 * Executes a single tool call while enforcing RBAC and member Hard Sandbox at the code level.
 */
async function executeToolCall({
  name,
  args = {},
  user,
  isGroup = false,
  mediaFile,
  filesToSend,
  binaryFollowUpParts,
}) {
  const isSuperAdmin = user.role === 'super_admin';
  const mainSheetId = process.env.MAIN_SHEET_ID;

  try {
    // Hard RBAC & Group Privacy guards before switch
    const superAdminOnlyTools = new Set([
      'append_sheet_row',
      'read_sheet_rows',
      'delete_sheet_row',
      'update_sheet_row',
      'grant_member_access',
      'revoke_member_access',
      'lockdown_all_members',
      'list_members_and_logs',
      'list_sheet_tabs',
      'create_sheet_tab',
      'list_joined_groups',
    ]);

    const groupDisabledTools = new Set([
      ...superAdminOnlyTools,
      'save_user_fact',
    ]);

    if (isGroup && groupDisabledTools.has(name)) {
      return {
        success: false,
        error:
          'Akses ditolak: Tool ini dinonaktifkan di dalam grup WhatsApp demi menjaga privasi data admin.',
      };
    }

    if (!isSuperAdmin && superAdminOnlyTools.has(name)) {
      await logActivity({
        phoneNumber: user.phone_number,
        userName: user.name,
        actionType: name,
        targetResource: 'RESTRICTED_TOOL',
        status: 'denied',
        details: 'Member mencoba memanggil tool khusus super_admin.',
      });
      return { success: false, error: 'Akses ditolak: Tool ini hanya untuk Super Admin.' };
    }

    switch (name) {
      // --- Shared Memory Tool (strictly scoped to caller's phone_number) ---
      case 'save_user_fact': {
        const saved = await saveUserFact(user.phone_number, args.fact_key, args.fact_value);
        return { success: true, saved };
      }

      // --- Sheets Tools (super_admin only) ---
      case 'append_sheet_row': {
        const result = await appendSheetRow(mainSheetId, args.tabName, args.values);
        return { success: true, ...result };
      }

      case 'read_sheet_rows': {
        const rows = await readSheetRows(mainSheetId, args.range);
        return {
          success: true,
          range: args.range,
          totalRows: rows.length,
          rows,
        };
      }

      case 'delete_sheet_row': {
        const result = await deleteSheetRow(mainSheetId, args.tabName, args.rowNumber);
        return { success: true, ...result };
      }

      case 'update_sheet_row': {
        const result = await updateSheetRow(mainSheetId, args.tabName, args.rowNumber, args.values);
        return { success: true, ...result };
      }

      case 'list_sheet_tabs': {
        const tabs = await listSheetTabs(mainSheetId);
        return { success: true, totalTabs: tabs.length, tabs };
      }

      case 'create_sheet_tab': {
        const created = await createSheetTab(mainSheetId, args.tab_name, args.headers_array);
        return { success: true, ...created };
      }

      // --- Admin Member Management Tools (super_admin only) ---
      case 'grant_member_access': {
        const member = await grantMemberAccess(args);
        return { success: true, member };
      }

      case 'revoke_member_access': {
        const result = await revokeMemberAccess(args.phone_number_or_name);
        return { success: true, ...result };
      }

      case 'lockdown_all_members': {
        const result = await lockdownAllMembers();
        return { success: true, ...result };
      }

      case 'list_members_and_logs': {
        const result = await listMembersAndLogs();
        return { success: true, ...result };
      }

      case 'list_joined_groups': {
        if (!groupLister) {
          return {
            success: false,
            error: 'Fungsi daftar grup WhatsApp belum tersedia saat ini.',
          };
        }
        const groups = await groupLister();
        return {
          success: true,
          totalGroups: groups.length,
          groups,
        };
      }

      // --- Drive Tools (dual-drive for super_admin; Hard Sandbox for member) ---
      case 'search_drive_files': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'search_drive_files');
          const files = await searchMemberDriveFiles(
            user.allowed_drive_folder_id,
            args.keyword ?? ''
          );
          return {
            success: true,
            folder: user.allowed_drive_folder_name || user.allowed_drive_folder_id,
            totalFound: files.length,
            files,
          };
        }

        const target = args.driveTarget || 'semua';
        const targets = resolveSuperAdminDriveTargets(target);
        if (targets.length === 0) {
          return {
            success: false,
            error: `Folder ID untuk drive "${target}" belum dikonfigurasi di .env.`,
          };
        }

        const combinedResults = [];
        for (const item of targets) {
          const files = await searchDriveFiles([item.folderId], args.keyword ?? '');
          for (const file of files) {
            combinedResults.push({ ...file, drive: item.label });
          }
        }

        return {
          success: true,
          driveTarget: target,
          totalFound: combinedResults.length,
          files: combinedResults,
        };
      }

      case 'read_drive_file_content': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'download', args.fileId);
        }

        const fileContent = await readDriveFileContent(args.fileId);

        if (!isSuperAdmin) {
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'download',
            targetResource: `${fileContent.name} (${args.fileId})`,
            status: 'allowed',
            details: 'Membaca/mengintip isi file dari folder sandbox.',
          });
        }

        if (fileContent.isBinary && fileContent.base64Data) {
          binaryFollowUpParts.push(
            {
              text: `[Isi file biner dari read_drive_file_content: "${fileContent.name}" (${fileContent.mimeType})]`,
            },
            {
              inlineData: {
                mimeType: fileContent.mimeType,
                data: fileContent.base64Data,
              },
            }
          );

          return {
            success: true,
            isBinary: true,
            name: fileContent.name,
            mimeType: fileContent.mimeType,
            note: 'File biner (PDF/gambar) telah dilampirkan sebagai inlineData agar dapat dibaca langsung.',
          };
        }

        return {
          success: !fileContent.unsupported,
          ...fileContent,
        };
      }

      case 'send_drive_file_to_wa': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'download', args.fileId);
        }

        const downloaded = await downloadDriveFileBuffer(args.fileId);
        filesToSend.push(downloaded);

        if (!isSuperAdmin) {
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'download',
            targetResource: `${downloaded.name} (${args.fileId})`,
            status: 'allowed',
            details: `Mengunduh dan mengirim file ke WhatsApp (${downloaded.buffer.length} byte).`,
          });
        }

        return {
          success: true,
          queuedForWhatsApp: true,
          fileName: downloaded.name,
          mimeType: downloaded.mimeType,
          sizeBytes: downloaded.buffer.length,
        };
      }

      case 'upload_wa_file_to_drive': {
        if (!mediaFile || !Buffer.isBuffer(mediaFile.buffer)) {
          return {
            success: false,
            error: 'Tidak ada file atau media terlampir pada pesan WhatsApp saat ini.',
          };
        }

        const originalName = mediaFile.originalFileName || mediaFile.fileName || 'file';
        const baseMime = normalizeMimeType(mediaFile.mimeType);
        const finalFileName = resolveUploadFileName(args.targetFileName, originalName, baseMime);

        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_upload', 'upload');
          // Lock upload strictly into user's allowed_drive_folder_id (no subfolder escaping).
          const uploaded = await uploadDriveFileBuffer(
            user.allowed_drive_folder_id,
            finalFileName,
            baseMime,
            mediaFile.buffer
          );
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'upload',
            targetResource: `${uploaded.name} (${uploaded.id})`,
            status: 'allowed',
            details: `Upload ke folder ${user.allowed_drive_folder_name || user.allowed_drive_folder_id}.`,
          });
          return {
            success: true,
            folder: user.allowed_drive_folder_name || user.allowed_drive_folder_id,
            file: uploaded,
          };
        }

        const driveTarget = args.driveTarget === 'kedua' ? 'kedua' : 'utama';
        const targetFolderId =
          driveTarget === 'kedua'
            ? process.env.SECONDARY_DRIVE_FOLDER_ID
            : process.env.MAIN_DRIVE_FOLDER_ID;

        if (!targetFolderId) {
          return {
            success: false,
            error: `Folder ID untuk drive "${driveTarget}" belum dikonfigurasi.`,
          };
        }

        const uploaded = await uploadDriveFileBuffer(
          targetFolderId,
          finalFileName,
          baseMime,
          mediaFile.buffer,
          args.subfolderName
        );

        return {
          success: true,
          driveTarget,
          subfolderName: args.subfolderName || null,
          file: uploaded,
        };
      }

      case 'rename_drive_file': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_edit', 'edit', args.fileId);
        }

        const renamed = await renameDriveFile(args.fileId, args.newName);

        if (!isSuperAdmin) {
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'edit',
            targetResource: `${renamed.name} (${renamed.id})`,
            status: 'allowed',
            details: `Rename file menjadi "${renamed.name}".`,
          });
        }

        return { success: true, file: renamed };
      }

      case 'delete_drive_file': {
        if (isSuperAdmin) {
          return {
            success: false,
            error:
              'Penghapusan file Drive tidak diizinkan untuk Super Admin melalui bot demi keamanan.',
          };
        }

        await enforceMemberSandbox(user, 'can_delete', 'delete', args.fileId);
        const trashed = await trashDriveFile(args.fileId);

        await logActivity({
          phoneNumber: user.phone_number,
          userName: user.name,
          actionType: 'delete',
          targetResource: `${trashed.name} (${trashed.id})`,
          status: 'allowed',
          details: 'Memindahkan file sandbox ke trash.',
        });

        return { success: true, file: trashed };
      }

      default:
        return { success: false, error: `Tool "${name}" tidak dikenali.` };
    }
  } catch (error) {
    return {
      success: false,
      error: error?.message || String(error),
    };
  }
}

/**
 * Processes an incoming message for an authorized user with isolated 4-layer Supabase memory
 * (or isolated group-only daily memory when in a WhatsApp group) and role-separated Function Calling tools.
 * @param {object} params
 * @param {object} params.user - Authenticated user record from `bot_users`
 * @param {string} params.userText
 * @param {{ buffer: Buffer, mimeType: string, originalFileName?: string, fileName?: string }|null} [params.mediaFile]
 * @param {boolean} [params.isGroup=false]
 * @param {string|null} [params.groupJid=null]
 * @returns {Promise<{ replyText: string, filesToSend: Array<{ buffer: Buffer, name: string, mimeType: string }> }>}
 */
export async function processUserMessage({
  user,
  userText,
  mediaFile = null,
  isGroup = false,
  groupJid = null,
}) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY belum diisi di environment variables.');
  }

  const phoneNumber = user.phone_number;
  const isSuperAdmin = user.role === 'super_admin';
  const memoryKey = isGroup && groupJid ? `group_${groupJid}` : phoneNumber;

  let todayHistory = [];
  let memoryCtx = { daily: [], weekly: [], monthly: [], facts: [] };

  if (isGroup) {
    // Privacy isolation: in group chat, NEVER load memory_summaries, user_facts, or super_admin private history.
    todayHistory = await getTodayChatHistory(memoryKey, GROUP_CHAT_LIMIT);
  } else {
    // Trigger hierarchical memory compaction if needed (no-op once per WIB day per user)
    await ensureMemoryCompaction(phoneNumber);
    [todayHistory, memoryCtx] = await Promise.all([
      getTodayChatHistory(phoneNumber),
      getMemoryContext(phoneNumber),
    ]);
  }

  const cleanText = String(userText || '').trim();
  const originalName = mediaFile?.originalFileName || mediaFile?.fileName || 'file';
  const baseMime = mediaFile ? normalizeMimeType(mediaFile.mimeType) : '';

  const mediaNote = mediaFile
    ? `[Lampiran media WhatsApp: nama="${originalName}", mimeType="${mediaFile.mimeType}", ukuran=${mediaFile.buffer.length} byte]`
    : '';

  const senderPrefix = isGroup
    ? `[Pengirim di grup: ${user.name || phoneNumber} (${phoneNumber})]`
    : '';

  const historyUserText =
    [senderPrefix, mediaNote, cleanText].filter(Boolean).join('\n').trim() || '(pesan kosong)';

  const runtimeMediaBanner =
    mediaFile && Buffer.isBuffer(mediaFile.buffer)
      ? `[STATUS SISTEM LAMPIRAN AKTIF]: File fisik "${originalName}" (${baseMime}, ${mediaFile.buffer.length} byte) BENAR-BENAR TERLAMPIR pada pesan terbaru ini. Jika user meminta simpan/upload, WAJIB langsung panggil tool upload_wa_file_to_drive sekarang.`
      : '';

  const currentUserParts = [
    {
      text:
        [
          runtimeMediaBanner,
          historyUserText,
          mediaFile && !cleanText
            ? '(User mengirim lampiran tanpa caption teks. Analisis isinya dan tanggapi atau proses sesuai konteks.)'
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
    },
  ];

  if (
    mediaFile &&
    Buffer.isBuffer(mediaFile.buffer) &&
    mediaFile.buffer.length <= MAX_INLINE_MEDIA_BYTES
  ) {
    if (isInlineDataSupported(baseMime)) {
      currentUserParts.push({
        inlineData: {
          data: mediaFile.buffer.toString('base64'),
          mimeType: baseMime,
        },
      });
    } else if (baseMime === 'application/json') {
      currentUserParts.push({
        text: `[Isi dokumen JSON "${originalName}"]:\n${mediaFile.buffer.toString('utf8').slice(0, 15000)}`,
      });
    }
  }

  const contents = [
    ...todayHistory,
    {
      role: 'user',
      parts: currentUserParts,
    },
  ];

  const activeDeclarations = getActiveToolDeclarations({ isSuperAdmin, isGroup });

  const config = {
    systemInstruction: buildSystemInstruction(user, memoryCtx, { isGroup, groupJid }),
    tools: [{ functionDeclarations: activeDeclarations }],
  };

  const filesToSend = [];
  let finalReplyText = '';

  for (let step = 0; step < MAX_TOOL_ITERATIONS; step++) {
    const response = await generateContentWithRetry({
      model: MODEL_NAME,
      contents,
      config,
    });

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    const functionCalls =
      response.functionCalls && response.functionCalls.length > 0
        ? response.functionCalls
        : (modelContent?.parts || [])
            .filter((part) => part.functionCall)
            .map((part) => part.functionCall);

    if (!functionCalls || functionCalls.length === 0) {
      finalReplyText = (response.text || '').trim();
      break;
    }

    const functionResponseParts = [];
    const binaryFollowUpParts = [];

    for (const fc of functionCalls) {
      const toolResult = await executeToolCall({
        name: fc.name,
        args: fc.args,
        user,
        isGroup,
        mediaFile,
        filesToSend,
        binaryFollowUpParts,
      });

      functionResponseParts.push({
        functionResponse: {
          ...(fc.id ? { id: fc.id } : {}),
          name: fc.name,
          response: toolResult,
        },
      });
    }

    contents.push({
      role: 'user',
      parts: [...functionResponseParts, ...binaryFollowUpParts],
    });
  }

  if (!finalReplyText) {
    finalReplyText =
      filesToSend.length > 0
        ? `Siap, ${filesToSend.length} file sudah aku kirim ya.`
        : 'Maaf, permintaanmu belum menghasilkan jawaban akhir. Coba ulangi dengan instruksi lebih spesifik ya.';
  }

  // Persist user & assistant messages into isolated daily chat_messages table (group_<jid> or phone_number)
  await saveChatMessage(memoryKey, 'user', historyUserText);
  await saveChatMessage(memoryKey, 'model', finalReplyText);

  return {
    replyText: finalReplyText,
    filesToSend,
  };
}
