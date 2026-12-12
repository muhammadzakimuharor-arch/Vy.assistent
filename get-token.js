import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { google } from 'googleapis';

const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/spreadsheets',
];

function loadOAuthCredentials() {
  const jsonPath = path.resolve(process.cwd(), 'json2.json');
  if (fs.existsSync(jsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const cfg = parsed.installed || parsed.web;
    if (cfg?.client_id && cfg?.client_secret) {
      return { clientId: cfg.client_id, clientSecret: cfg.client_secret };
    }
  }

  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) {
    return { clientId, clientSecret };
  }

  throw new Error(
    'File json2.json atau env GOOGLE_OAUTH_CLIENT_ID & GOOGLE_OAUTH_CLIENT_SECRET tidak ditemukan.'
  );
}

const { clientId, clientSecret } = loadOAuthCredentials();

let redirectUri = '';
let oAuth2Client = null;

async function exchangeAndVerify(code) {
  const { tokens } = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokens);

  const drive = google.drive({ version: 'v3', auth: oAuth2Client });
  let accountInfo = '';
  try {
    const about = await drive.about.get({
      fields: 'user(emailAddress), storageQuota(limit, usage)',
    });
    const email = about.data.user?.emailAddress || '-';
    const limitBytes = Number(about.data.storageQuota?.limit || 0);
    const limitGb =
      limitBytes > 0 ? `${(limitBytes / 1024 ** 3).toFixed(1)} GB` : 'Unlimited';
    accountInfo = `Akun terhubung: ${email} (Kapasitas Drive: ${limitGb})`;
  } catch (err) {
    accountInfo = `Peringatan cek Drive API: ${err.message} (Pastikan Google Drive API / drive.googleapis.com sudah ENABLED di Google Cloud Console!).`;
  }

  console.log('\n========================================');
  console.log(accountInfo);
  console.log('Tambahkan 3 baris ini ke file .env dan Environment Variables Render.com:\n');
  console.log(`GOOGLE_OAUTH_CLIENT_ID=${clientId}`);
  console.log(`GOOGLE_OAUTH_CLIENT_SECRET=${clientSecret}`);
  console.log(
    `GOOGLE_OAUTH_REFRESH_TOKEN=${
      tokens.refresh_token ||
      '(kosong - revoke akses aplikasi lama di myaccount.google.com/permissions lalu ulangi)'
    }`
  );
  console.log('========================================\n');
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, redirectUri);
    const errorParam = urlObj.searchParams.get('error');
    if (errorParam) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`OAuth ditolak: ${errorParam}`);
      console.error('OAuth ditolak oleh Google:', errorParam);
      server.close();
      process.exit(1);
      return;
    }

    const code = urlObj.searchParams.get('code');
    if (!code) {
      // Ignore browser favicon/preflight requests without closing the listener.
      res.writeHead(204);
      res.end();
      return;
    }

    await exchangeAndVerify(code);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Berhasil! Silakan cek terminal untuk menyalin GOOGLE_OAUTH_REFRESH_TOKEN ke .env.');
    server.close();
    process.exit(0);
  } catch (err) {
    console.error('Gagal menukar token:', err.message);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Gagal menukar token: ${err.message}`);
    server.close();
    process.exit(1);
  }
});

server.on('error', (err) => {
  console.error('Server OAuth error:', err.message);
  process.exit(1);
});

// Listen on ephemeral free port (0) across IPv4/IPv6 localhost so EADDRINUSE never occurs.
server.listen(0, () => {
  const { port } = server.address();
  redirectUri = `http://localhost:${port}`;
  oAuth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  console.log(`\nCallback server aktif di ${redirectUri}`);
  console.log('\nBuka link ini di browser (login pakai akun Google 400 GB):\n' + authUrl + '\n');
  console.log(
    'Atau jika tidak redirect otomatis, paste URL lengkap/code dari address bar browser di sini:\n'
  );

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('URL/Code (opsional): ', async (input) => {
    rl.close();
    const trimmed = (input || '').trim();
    if (!trimmed) return;
    try {
      const code = trimmed.includes('code=')
        ? new URL(trimmed).searchParams.get('code')
        : trimmed;
      await exchangeAndVerify(code);
      server.close();
      process.exit(0);
    } catch (err) {
      console.error('Gagal memproses input:', err.message);
      server.close();
      process.exit(1);
    }
  });
});
