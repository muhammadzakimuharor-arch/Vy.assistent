import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive',
];

function createOAuthClient() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim();

  if (clientId && clientSecret && refreshToken) {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    return oauth2Client;
  }
  return null;
}

/**
 * Builds GoogleAuth supporting both raw JSON string (`GOOGLE_SERVICE_ACCOUNT_JSON` for Render),
 * local key file path (`GOOGLE_APPLICATION_CREDENTIALS`), or OAuth2 fallback.
 * @returns {import('googleapis').Auth.GoogleAuth | import('googleapis').Auth.OAuth2Client}
 */
function createGoogleAuth() {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    let credentials;
    try {
      credentials = JSON.parse(rawJson);
    } catch (error) {
      throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON tidak valid JSON: ${error.message}`);
    }
    if (typeof credentials.private_key === 'string') {
      credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
    }
    return new google.auth.GoogleAuth({
      credentials,
      scopes: SCOPES,
    });
  }

  const keyFilePath = path.resolve(
    process.cwd(),
    process.env.GOOGLE_APPLICATION_CREDENTIALS || './service-account.json'
  );

  if (fs.existsSync(keyFilePath)) {
    return new google.auth.GoogleAuth({
      keyFile: keyFilePath,
      scopes: SCOPES,
    });
  }

  const oauthFallback = createOAuthClient();
  if (oauthFallback) {
    return oauthFallback;
  }

  return new google.auth.GoogleAuth({
    keyFile: keyFilePath,
    scopes: SCOPES,
  });
}

export const googleAuth = createGoogleAuth();

/**
 * Creates Google Drive auth preferring OAuth2 (user's 400 GB quota) when configured,
 * falling back to Service Account auth when OAuth2 env vars are absent.
 * @returns {import('googleapis').Auth.OAuth2Client | import('googleapis').Auth.GoogleAuth}
 */
export function createDriveAuth() {
  return createOAuthClient() || googleAuth;
}

export const googleDriveAuth = createDriveAuth();

const sheets = google.sheets({ version: 'v4', auth: googleAuth });

/**
 * Extracts a clean tab title from a tabName or A1 range string.
 * @param {string} tabName
 * @returns {string}
 */
function extractTabName(tabName) {
  const raw = String(tabName || '').trim();
  if (!raw) {
    throw new Error('Nama tab sheet (tabName) tidak boleh kosong.');
  }
  const beforeBang = raw.includes('!') ? raw.split('!')[0].trim() : raw;
  if (beforeBang.startsWith("'") && beforeBang.endsWith("'") && beforeBang.length >= 2) {
    return beforeBang.slice(1, -1).replace(/''/g, "'");
  }
  return beforeBang;
}

/**
 * Formats a tab name for A1 range notation.
 * @param {string} cleanTabName
 * @returns {string}
 */
function formatTabForA1(cleanTabName) {
  return /[\s'!]/.test(cleanTabName)
    ? `'${cleanTabName.replace(/'/g, "''")}'`
    : cleanTabName;
}

/**
 * Normalizes a tab name or A1 range for Google Sheets append operations.
 * @param {string} tabName
 * @returns {string}
 */
function normalizeAppendRange(tabName) {
  const clean = String(tabName || '').trim();
  if (!clean) {
    throw new Error('Nama tab sheet (tabName) tidak boleh kosong.');
  }
  if (clean.includes('!')) {
    return clean;
  }
  return `${formatTabForA1(extractTabName(clean))}!A1`;
}

/**
 * Parses the starting 1-indexed row number from an A1 range string.
 * @param {string} range
 * @returns {number}
 */
function parseStartRow(range) {
  const cellPart = String(range || '').includes('!')
    ? String(range).split('!')[1]
    : String(range || '');
  const startCell = cellPart.split(':')[0] || '';
  const match = startCell.match(/^[A-Z$]*(\d+)/i);
  if (!match) return 1;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

/**
 * Fetches sheet metadata (sheetId gid and title) for a spreadsheet.
 * @param {string} sheetId
 * @returns {Promise<Array<{ sheetId: number, title: string }>>}
 */
async function getSheetMetadata(sheetId) {
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: sheetId,
      fields: 'sheets.properties(sheetId,title)',
    });
    return (meta.data.sheets || [])
      .map((sheet) => ({
        sheetId: sheet.properties?.sheetId,
        title: sheet.properties?.title,
      }))
      .filter((item) => item.title && typeof item.sheetId === 'number');
  } catch {
    return [];
  }
}

/**
 * Fetches available sheet tab names to provide helpful diagnostics on range errors.
 * @param {string} sheetId
 * @returns {Promise<string[]>}
 */
async function getAvailableTabs(sheetId) {
  const sheetsMeta = await getSheetMetadata(sheetId);
  return sheetsMeta.map((item) => item.title);
}

/**
 * Lists all sheet tab titles in the spreadsheet.
 * @param {string} sheetId
 * @returns {Promise<Array<{ sheetId: number, title: string }>>}
 */
export async function listSheetTabs(sheetId) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi.');
  }
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: 'sheets.properties(sheetId,title)',
  });
  return (meta.data.sheets || [])
    .map((sheet) => ({
      sheetId: sheet.properties?.sheetId,
      title: sheet.properties?.title,
    }))
    .filter((item) => item.title);
}

/**
 * Creates a new tab in the spreadsheet via batchUpdate (addSheet) and populates row 1 with headers.
 * @param {string} sheetId
 * @param {string} tabName
 * @param {string[]} [headersArray=[]]
 * @returns {Promise<{ sheetId: number|null|undefined, title: string, headers: string[] }>}
 */
export async function createSheetTab(sheetId, tabName, headersArray = []) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi.');
  }
  const cleanTab = extractTabName(tabName);

  const batchRes = await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: {
      requests: [
        {
          addSheet: {
            properties: {
              title: cleanTab,
            },
          },
        },
      ],
    },
  });

  const createdProps = batchRes.data.replies?.[0]?.addSheet?.properties;
  const cleanHeaders = Array.isArray(headersArray)
    ? headersArray.map((h) => String(h ?? '').trim()).filter((h) => h.length > 0)
    : [];

  if (cleanHeaders.length > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${formatTabForA1(cleanTab)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [cleanHeaders],
      },
    });
  }

  return {
    sheetId: createdProps?.sheetId,
    title: createdProps?.title || cleanTab,
    headers: cleanHeaders,
  };
}

/**
 * Appends a single row to the specified Google Sheet tab.
 * @param {string} sheetId
 * @param {string} tabName
 * @param {Array<string|number|boolean>} valuesArray
 * @returns {Promise<{ updatedRange: string|null|undefined, updatedRows: number, values: Array<string|number|boolean> }>}
 */
export async function appendSheetRow(sheetId, tabName, valuesArray) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi untuk tenant ini.');
  }
  if (!Array.isArray(valuesArray) || valuesArray.length === 0) {
    throw new Error('valuesArray harus berupa array yang tidak kosong.');
  }

  const targetRange = normalizeAppendRange(tabName);

  try {
    const response = await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: targetRange,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [valuesArray],
      },
    });

    return {
      updatedRange: response.data.updates?.updatedRange,
      updatedRows: response.data.updates?.updatedRows ?? 1,
      values: valuesArray,
    };
  } catch (error) {
    const tabs = await getAvailableTabs(sheetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    throw new Error(`Gagal menulis ke Google Sheet (${targetRange}): ${error.message}.${tabHint}`);
  }
}

/**
 * Reads rows from the specified Google Sheet range and includes 1-indexed row numbers.
 * @param {string} sheetId
 * @param {string} range
 * @returns {Promise<string[]>}
 */
export async function readSheetRows(sheetId, range) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi untuk tenant ini.');
  }
  const cleanRange = String(range || '').trim();
  if (!cleanRange) {
    throw new Error('Parameter range tidak boleh kosong.');
  }

  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: cleanRange,
    });
    const rows = response.data.values || [];
    const startRow = parseStartRow(response.data.range || cleanRange);

    return rows.map((row, index) => `Row ${startRow + index}: ${JSON.stringify(row)}`);
  } catch (error) {
    const tabs = await getAvailableTabs(sheetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    throw new Error(`Gagal membaca Google Sheet (${cleanRange}): ${error.message}.${tabHint}`);
  }
}

/**
 * Deletes a 1-indexed row from the specified tab (rejects rowNumber <= 1 to protect headers).
 * @param {string} sheetId
 * @param {string} tabName
 * @param {number} rowNumber
 * @returns {Promise<{ deletedTab: string, deletedRow: number, sheetGid: number }>}
 */
export async function deleteSheetRow(sheetId, tabName, rowNumber) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi untuk tenant ini.');
  }

  const parsedRow = Number(rowNumber);
  if (!Number.isInteger(parsedRow) || parsedRow <= 1) {
    throw new Error(
      'rowNumber harus berupa bilangan bulat >= 2 (baris 1 adalah header dan tidak boleh dihapus).'
    );
  }

  const targetTab = extractTabName(tabName);
  const sheetsMeta = await getSheetMetadata(sheetId);
  const matchedSheet =
    sheetsMeta.find((item) => item.title === targetTab) ||
    sheetsMeta.find((item) => item.title.toLowerCase() === targetTab.toLowerCase());

  if (!matchedSheet) {
    const available = sheetsMeta.map((item) => item.title).join(', ');
    throw new Error(
      `Tab "${targetTab}" tidak ditemukan.${available ? ` Tab yang tersedia: ${available}.` : ''}`
    );
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: {
      requests: [
        {
          deleteDimension: {
            range: {
              sheetId: matchedSheet.sheetId,
              dimension: 'ROWS',
              startIndex: parsedRow - 1,
              endIndex: parsedRow,
            },
          },
        },
      ],
    },
  });

  return {
    deletedTab: matchedSheet.title,
    deletedRow: parsedRow,
    sheetGid: matchedSheet.sheetId,
  };
}

/**
 * Updates values in a specific 1-indexed row of a Google Sheet tab.
 * @param {string} sheetId
 * @param {string} tabName
 * @param {number} rowNumber
 * @param {Array<string|number|boolean>} valuesArray
 * @returns {Promise<{ updatedRange: string|null|undefined, updatedRows: number, rowNumber: number, values: Array<string|number|boolean> }>}
 */
export async function updateSheetRow(sheetId, tabName, rowNumber, valuesArray) {
  if (!sheetId) {
    throw new Error('MAIN_SHEET_ID belum dikonfigurasi untuk tenant ini.');
  }

  const parsedRow = Number(rowNumber);
  if (!Number.isInteger(parsedRow) || parsedRow < 1) {
    throw new Error('rowNumber harus berupa bilangan bulat >= 1.');
  }
  if (!Array.isArray(valuesArray) || valuesArray.length === 0) {
    throw new Error('valuesArray harus berupa array yang tidak kosong.');
  }

  const cleanTab = extractTabName(tabName);
  const targetRange = `${formatTabForA1(cleanTab)}!A${parsedRow}`;

  try {
    const response = await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: targetRange,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [valuesArray],
      },
    });

    return {
      updatedRange: response.data.updatedRange,
      updatedRows: response.data.updatedRows ?? 1,
      rowNumber: parsedRow,
      values: valuesArray,
    };
  } catch (error) {
    const tabs = await getAvailableTabs(sheetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    throw new Error(`Gagal memperbarui Google Sheet (${targetRange}): ${error.message}.${tabHint}`);
  }
}
