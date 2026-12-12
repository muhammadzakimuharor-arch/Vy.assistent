import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { googleDriveAuth } from './googleSheets.js';

const drive = google.drive({ version: 'v3', auth: googleDriveAuth });

const MAX_READ_TEXT_CHARS = 15000;
const MAX_READ_BINARY_BYTES = 15 * 1024 * 1024;

const GOOGLE_EXPORT_MAP = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
};

const TEXT_COMPATIBLE_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/x-yaml',
  'application/sql',
  'application/csv',
]);

/**
 * Escapes backslashes and single quotes for Google Drive search queries.
 * @param {string} value
 * @returns {string}
 */
function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Builds the Drive keyword filter clause matching filename OR fullText content.
 * @param {string} query
 * @returns {string}
 */
function buildKeywordClause(query) {
  const trimmedQuery = String(query || '').trim();
  const terms = trimmedQuery.split(/\s+/).filter(Boolean);

  if (terms.length === 1) {
    const safeQuery = escapeDriveQuery(terms[0]);
    return `(name contains '${safeQuery}' or fullText contains '${safeQuery}')`;
  }
  if (terms.length > 1) {
    return terms
      .map((term) => {
        const safeTerm = escapeDriveQuery(term);
        return `(name contains '${safeTerm}' or fullText contains '${safeTerm}')`;
      })
      .join(' and ');
  }
  return '';
}

/**
 * Fetches metadata (including parents) of a Google Drive file for sandbox and shortcut checks.
 * @param {string} fileId
 * @returns {Promise<{ id: string, name: string, mimeType: string, parents: string[], webViewLink: string, shortcutDetails?: object }>}
 */
export async function getDriveFileMetadata(fileId) {
  if (!fileId || !String(fileId).trim()) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const res = await drive.files.get({
    fileId: String(fileId).trim(),
    fields: 'id, name, mimeType, parents, webViewLink, shortcutDetails',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name || 'file',
    mimeType: res.data.mimeType || 'application/octet-stream',
    parents: res.data.parents || [],
    webViewLink: res.data.webViewLink || '',
    shortcutDetails: res.data.shortcutDetails,
  };
}

/**
 * Collects root folder IDs and their descendant subfolder IDs up to a bounded depth.
 * @param {string[]} rootFolderIds
 * @param {number} [maxDepth=3]
 * @param {number} [maxFolders=100]
 * @returns {Promise<string[]>}
 */
async function collectSearchFolderIds(rootFolderIds, maxDepth = 3, maxFolders = 100) {
  const visited = new Set(rootFolderIds);
  let frontier = [...rootFolderIds];

  for (let depth = 0; depth < maxDepth && frontier.length > 0 && visited.size < maxFolders; depth++) {
    const nextFrontier = [];
    for (let i = 0; i < frontier.length; i += 20) {
      const chunk = frontier.slice(i, i + 20);
      const parentsClause = chunk
        .map((id) => `'${escapeDriveQuery(id)}' in parents`)
        .join(' or ');

      const res = await drive.files.list({
        q: `(${parentsClause}) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'files(id)',
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      for (const folder of res.data.files || []) {
        if (folder.id && !visited.has(folder.id)) {
          visited.add(folder.id);
          nextFrontier.push(folder.id);
          if (visited.size >= maxFolders) break;
        }
      }
      if (visited.size >= maxFolders) break;
    }
    frontier = nextFrontier;
  }

  return [...visited];
}

/**
 * Searches files inside one or more Google Drive folders (and their subfolders) by filename or full-text content.
 * @param {string[]} folderIdsArray
 * @param {string} query
 * @returns {Promise<Array<{ id: string, name: string, mimeType: string, webViewLink: string }>>}
 */
export async function searchDriveFiles(folderIdsArray, query) {
  const validFolderIds = [...new Set((folderIdsArray || []).map((id) => id?.trim()).filter(Boolean))];
  if (validFolderIds.length === 0) {
    return [];
  }

  const allFolderIds = await collectSearchFolderIds(validFolderIds);
  const keywordClause = buildKeywordClause(query);
  const foundMap = new Map();

  for (let i = 0; i < allFolderIds.length; i += 20) {
    const chunk = allFolderIds.slice(i, i + 20);
    const parentsClause = chunk
      .map((id) => `'${escapeDriveQuery(id)}' in parents`)
      .join(' or ');

    const qParts = [`(${parentsClause})`, 'trashed = false'];
    if (keywordClause) {
      qParts.push(`(${keywordClause})`);
    }

    const res = await drive.files.list({
      q: qParts.join(' and '),
      fields: 'files(id, name, mimeType, webViewLink, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 25,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    for (const file of res.data.files || []) {
      if (file.id && !foundMap.has(file.id)) {
        foundMap.set(file.id, {
          id: file.id,
          name: file.name || 'tanpa-nama',
          mimeType: file.mimeType || 'application/octet-stream',
          webViewLink: file.webViewLink || '',
        });
      }
    }
  }

  return [...foundMap.values()].slice(0, 25);
}

/**
 * Hard-sandboxed Drive search strictly locked to `'allowedFolderId' in parents and trashed = false`.
 * @param {string} allowedFolderId
 * @param {string} query
 * @returns {Promise<Array<{ id: string, name: string, mimeType: string, webViewLink: string }>>}
 */
export async function searchMemberDriveFiles(allowedFolderId, query) {
  if (!allowedFolderId || !String(allowedFolderId).trim()) {
    throw new Error('allowed_drive_folder_id member belum dikonfigurasi.');
  }

  const safeFolder = escapeDriveQuery(String(allowedFolderId).trim());
  const keywordClause = buildKeywordClause(query);
  const qParts = [`'${safeFolder}' in parents`, 'trashed = false'];
  if (keywordClause) {
    qParts.push(`(${keywordClause})`);
  }

  const res = await drive.files.list({
    q: qParts.join(' and '),
    fields: 'files(id, name, mimeType, webViewLink, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 25,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  return (res.data.files || []).map((file) => ({
    id: file.id,
    name: file.name || 'tanpa-nama',
    mimeType: file.mimeType || 'application/octet-stream',
    webViewLink: file.webViewLink || '',
  }));
}

/**
 * Truncates text content cleanly to MAX_READ_TEXT_CHARS.
 * @param {string} text
 * @returns {{ content: string, truncated: boolean, totalChars: number }}
 */
function truncateTextContent(text) {
  const fullText = String(text || '');
  const truncated = fullText.length > MAX_READ_TEXT_CHARS;
  return {
    content: truncated ? fullText.slice(0, MAX_READ_TEXT_CHARS) : fullText,
    truncated,
    totalChars: fullText.length,
  };
}

/**
 * Reads a file's text content or returns base64 binary payload (PDF/image) for multimodal inspection.
 * @param {string} fileId
 * @returns {Promise<{ isBinary: boolean, name: string, mimeType: string, content?: string, truncated?: boolean, totalChars?: number, base64Data?: string, unsupported?: boolean, message?: string }>}
 */
export async function readDriveFileContent(fileId) {
  if (!fileId || !String(fileId).trim()) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const metaRes = await drive.files.get({
    fileId: String(fileId).trim(),
    fields: 'id, name, mimeType, size, shortcutDetails',
    supportsAllDrives: true,
  });

  const { id, name = 'file', mimeType = 'application/octet-stream', size, shortcutDetails } =
    metaRes.data;

  if (mimeType === 'application/vnd.google-apps.shortcut' && shortcutDetails?.targetId) {
    return readDriveFileContent(shortcutDetails.targetId);
  }

  if (mimeType === 'application/vnd.google-apps.folder') {
    throw new Error(`"${name}" adalah folder, bukan file dokumen.`);
  }

  if (mimeType === 'application/vnd.google-apps.document') {
    const res = await drive.files.export(
      { fileId: id, mimeType: 'text/plain' },
      { responseType: 'arraybuffer' }
    );
    const textData = Buffer.from(res.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType,
      exportedAs: 'text/plain',
      ...truncateTextContent(textData),
    };
  }

  if (mimeType === 'application/vnd.google-apps.spreadsheet') {
    const res = await drive.files.export(
      { fileId: id, mimeType: 'text/csv' },
      { responseType: 'arraybuffer' }
    );
    const csvData = Buffer.from(res.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType,
      exportedAs: 'text/csv',
      ...truncateTextContent(csvData),
    };
  }

  if (mimeType === 'application/vnd.google-apps.presentation') {
    const res = await drive.files.export(
      { fileId: id, mimeType: 'text/plain' },
      { responseType: 'arraybuffer' }
    );
    const textData = Buffer.from(res.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType,
      exportedAs: 'text/plain',
      ...truncateTextContent(textData),
    };
  }

  const baseMime = mimeType.split(';')[0].trim().toLowerCase();

  if (baseMime.startsWith('text/') || TEXT_COMPATIBLE_MIMES.has(baseMime)) {
    const fileRes = await drive.files.get(
      { fileId: id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    const utf8Text = Buffer.from(fileRes.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType: baseMime,
      ...truncateTextContent(utf8Text),
    };
  }

  if (baseMime === 'application/pdf' || baseMime.startsWith('image/')) {
    const numericSize = Number(size || 0);
    if (numericSize > MAX_READ_BINARY_BYTES) {
      throw new Error(
        `Ukuran file "${name}" terlalu besar (${Math.round(numericSize / (1024 * 1024))} MB) untuk dibaca langsung.`
      );
    }

    const fileRes = await drive.files.get(
      { fileId: id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    const buffer = Buffer.from(fileRes.data);
    if (buffer.length > MAX_READ_BINARY_BYTES) {
      throw new Error(`Ukuran file "${name}" melebihi batas 15 MB untuk pratinjau langsung.`);
    }

    return {
      isBinary: true,
      mimeType: baseMime,
      base64Data: buffer.toString('base64'),
      name,
    };
  }

  return {
    isBinary: false,
    unsupported: true,
    name,
    mimeType: baseMime,
    message: `Format file "${mimeType}" tidak bisa dibaca teksnya secara langsung. Gunakan send_drive_file_to_wa jika ingin mengirim file ke WhatsApp.`,
  };
}

/**
 * Downloads a Google Drive file as a Buffer, exporting native Google Workspace files to PDF/XLSX.
 * @param {string} fileId
 * @returns {Promise<{ buffer: Buffer, name: string, mimeType: string }>}
 */
export async function downloadDriveFileBuffer(fileId) {
  if (!fileId || !String(fileId).trim()) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const metaRes = await drive.files.get({
    fileId: String(fileId).trim(),
    fields: 'id, name, mimeType, shortcutDetails',
    supportsAllDrives: true,
  });

  const { id, name, mimeType, shortcutDetails } = metaRes.data;

  // Follow shortcut target if the selected item is a Google Drive shortcut.
  if (mimeType === 'application/vnd.google-apps.shortcut' && shortcutDetails?.targetId) {
    return downloadDriveFileBuffer(shortcutDetails.targetId);
  }

  if (mimeType === 'application/vnd.google-apps.folder') {
    throw new Error(`"${name}" adalah folder, bukan file dokumen.`);
  }

  const exportConfig = GOOGLE_EXPORT_MAP[mimeType];
  if (exportConfig) {
    const exportRes = await drive.files.export(
      {
        fileId: id,
        mimeType: exportConfig.mimeType,
      },
      { responseType: 'arraybuffer' }
    );

    const safeName = name || 'dokumen';
    const finalName = safeName.toLowerCase().endsWith(exportConfig.extension)
      ? safeName
      : `${safeName}${exportConfig.extension}`;

    return {
      buffer: Buffer.from(exportRes.data),
      name: finalName,
      mimeType: exportConfig.mimeType,
    };
  }

  if (mimeType?.startsWith('application/vnd.google-apps.')) {
    throw new Error(`Tipe file Google native "${mimeType}" belum mendukung ekspor otomatis.`);
  }

  const fileRes = await drive.files.get(
    {
      fileId: id,
      alt: 'media',
      supportsAllDrives: true,
    },
    { responseType: 'arraybuffer' }
  );

  return {
    buffer: Buffer.from(fileRes.data),
    name: name || 'file',
    mimeType: mimeType || 'application/octet-stream',
  };
}

/**
 * Finds an existing subfolder inside targetFolderId or creates it if missing.
 * @param {string} targetFolderId
 * @param {string} subfolderName
 * @returns {Promise<{ id: string, name: string }>}
 */
async function resolveOrCreateSubfolder(targetFolderId, subfolderName) {
  const cleanName = subfolderName.trim();
  const res = await drive.files.list({
    q: `'${escapeDriveQuery(targetFolderId)}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQuery(cleanName)}' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 5,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const existing = res.data.files?.[0];
  if (existing?.id) {
    return { id: existing.id, name: existing.name || cleanName };
  }

  const created = await drive.files.create({
    requestBody: {
      name: cleanName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [targetFolderId],
    },
    fields: 'id, name',
    supportsAllDrives: true,
  });

  if (!created.data.id) {
    throw new Error(`Gagal membuat subfolder "${cleanName}" di Google Drive.`);
  }

  return { id: created.data.id, name: created.data.name || cleanName };
}

/**
 * Resolves a folder by Drive ID or finds/creates a subfolder inside rootFolderId by name.
 * @param {string} rootFolderId
 * @param {string} folderNameOrId
 * @returns {Promise<{ id: string, name: string }>}
 */
export async function resolveOrCreateFolderByNameOrId(rootFolderId, folderNameOrId) {
  const input = String(folderNameOrId || '').trim();
  if (!input) {
    throw new Error('folder_name_or_id tidak boleh kosong.');
  }

  // Check if input looks like an existing Google Drive folder ID.
  if (/^[A-Za-z0-9_-]{15,}$/.test(input)) {
    try {
      const meta = await drive.files.get({
        fileId: input,
        fields: 'id, name, mimeType, trashed',
        supportsAllDrives: true,
      });
      if (
        meta.data.id &&
        meta.data.mimeType === 'application/vnd.google-apps.folder' &&
        !meta.data.trashed
      ) {
        return { id: meta.data.id, name: meta.data.name || input };
      }
    } catch {
      // Not a valid/accessible folder ID; treat as folder name under rootFolderId.
    }
  }

  if (!rootFolderId) {
    throw new Error('MAIN_DRIVE_FOLDER_ID belum dikonfigurasi untuk membuat folder baru.');
  }

  return resolveOrCreateSubfolder(rootFolderId, input);
}

/**
 * Uploads a file buffer to targetFolderId (or a subfolder inside it).
 * @param {string} targetFolderId
 * @param {string} fileName
 * @param {string} mimeType
 * @param {Buffer} buffer
 * @param {string} [subfolderName]
 * @returns {Promise<{ id: string, name: string, mimeType: string, webViewLink: string }>}
 */
export async function uploadDriveFileBuffer(
  targetFolderId,
  fileName,
  mimeType,
  buffer,
  subfolderName
) {
  if (!targetFolderId) {
    throw new Error('Folder tujuan Google Drive belum dikonfigurasi.');
  }
  if (!fileName || !String(fileName).trim()) {
    throw new Error('fileName tidak boleh kosong.');
  }
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('Data file harus berupa Buffer yang valid.');
  }

  let parentFolderId = targetFolderId;
  if (subfolderName && String(subfolderName).trim()) {
    const sub = await resolveOrCreateSubfolder(targetFolderId, String(subfolderName));
    parentFolderId = sub.id;
  }

  const uploadRes = await drive.files.create({
    requestBody: {
      name: String(fileName).trim(),
      parents: [parentFolderId],
    },
    media: {
      mimeType: mimeType || 'application/octet-stream',
      body: Readable.from(buffer),
    },
    fields: 'id, name, mimeType, webViewLink',
    supportsAllDrives: true,
  });

  return {
    id: uploadRes.data.id,
    name: uploadRes.data.name,
    mimeType: uploadRes.data.mimeType,
    webViewLink: uploadRes.data.webViewLink || '',
  };
}

/**
 * Renames an existing file in Google Drive.
 * @param {string} fileId
 * @param {string} newName
 * @returns {Promise<{ id: string, name: string, mimeType: string, webViewLink: string }>}
 */
export async function renameDriveFile(fileId, newName) {
  if (!fileId || !String(fileId).trim()) {
    throw new Error('fileId tidak boleh kosong.');
  }
  const cleanName = String(newName || '').trim();
  if (!cleanName) {
    throw new Error('newName tidak boleh kosong.');
  }

  const res = await drive.files.update({
    fileId: String(fileId).trim(),
    requestBody: { name: cleanName },
    fields: 'id, name, mimeType, webViewLink',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name,
    mimeType: res.data.mimeType,
    webViewLink: res.data.webViewLink || '',
  };
}

/**
 * Moves a file in Google Drive to trash (recoverable soft delete).
 * @param {string} fileId
 * @returns {Promise<{ id: string, name: string, trashed: boolean }>}
 */
export async function trashDriveFile(fileId) {
  if (!fileId || !String(fileId).trim()) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const res = await drive.files.update({
    fileId: String(fileId).trim(),
    requestBody: { trashed: true },
    fields: 'id, name, trashed',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name,
    trashed: Boolean(res.data.trashed),
  };
}
