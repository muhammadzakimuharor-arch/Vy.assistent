import 'dotenv/config';
import http from 'node:http';
import { supabase } from './services/supabaseClient.js';

/**
 * Starts the lightweight HTTP keep-alive server for Render.com & UptimeRobot.
 * @param {{ isWaConnected: () => boolean }} options
 * @returns {http.Server}
 */
export function startKeepAliveServer({ isWaConnected }) {
  const port = Number(process.env.PORT || 10000);

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          service: 'wa-personal-assistant',
          status: 'running',
          wa_connected: Boolean(isWaConnected?.()),
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    if (req.method === 'GET' && urlPath === '/ping') {
      try {
        const { error } = await supabase
          .from('bot_users')
          .select('phone_number', { count: 'exact' })
          .limit(1);

        if (error) {
          throw error;
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            status: 'alive',
            wa_connected: Boolean(isWaConnected?.()),
            timestamp: new Date().toISOString(),
          })
        );
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            status: 'error',
            wa_connected: Boolean(isWaConnected?.()),
            error: error?.message || 'Supabase ping gagal',
            timestamp: new Date().toISOString(),
          })
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`HTTP keep-alive server berjalan pada port ${port} (GET / dan GET /ping).`);
  });

  return server;
}
