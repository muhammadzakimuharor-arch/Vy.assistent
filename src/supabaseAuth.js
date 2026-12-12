import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { supabase } from './services/supabaseClient.js';

/**
 * Serializes Baileys auth objects using BufferJSON.replacer into plain JSON-safe values for JSONB.
 * @param {unknown} value
 * @returns {unknown}
 */
function serializeAuthValue(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

/**
 * Revives Baileys auth objects (including Buffers) using BufferJSON.reviver.
 * @param {unknown} value
 * @returns {any}
 */
function deserializeAuthValue(value) {
  if (value === null || value === undefined) return null;
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
}

/**
 * Creates a Supabase-backed Baileys AuthenticationState stored in `public.wa_sessions`.
 * @param {string} [sessionId='main']
 * @returns {Promise<{ state: import('@whiskeysockets/baileys').AuthenticationState, saveCreds: () => Promise<void>, clearSession: () => Promise<void> }>}
 */
export async function useSupabaseAuthState(sessionId = 'main') {
  let writeQueue = Promise.resolve();

  const enqueueWrite = (fn) => {
    const next = writeQueue.then(fn);
    writeQueue = next.catch((error) => {
      console.error('Error pada antrean penulisan wa_sessions:', error.message);
    });
    return next;
  };

  const readSingleKey = async (keyId) => {
    const { data, error } = await supabase
      .from('wa_sessions')
      .select('data')
      .eq('session_id', sessionId)
      .eq('key_id', keyId)
      .maybeSingle();

    if (error) {
      throw new Error(`Gagal membaca wa_sessions (${keyId}): ${error.message}`);
    }
    return data ? deserializeAuthValue(data.data) : null;
  };

  const upsertRows = async (rows) => {
    if (rows.length === 0) return;
    const { error } = await supabase
      .from('wa_sessions')
      .upsert(rows, { onConflict: 'session_id,key_id' });

    if (error) {
      throw new Error(`Gagal menyimpan wa_sessions: ${error.message}`);
    }
  };

  const deleteKeys = async (keyIds) => {
    if (keyIds.length === 0) return;
    const { error } = await supabase
      .from('wa_sessions')
      .delete()
      .eq('session_id', sessionId)
      .in('key_id', keyIds);

    if (error) {
      throw new Error(`Gagal menghapus kunci wa_sessions: ${error.message}`);
    }
  };

  const clearSession = () =>
    enqueueWrite(async () => {
      const { error } = await supabase
        .from('wa_sessions')
        .delete()
        .eq('session_id', sessionId);

      if (error) {
        throw new Error(`Gagal membersihkan sesi ${sessionId}: ${error.message}`);
      }
    });

  const creds = (await readSingleKey('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!Array.isArray(ids) || ids.length === 0) return result;

          const keyIdToRawId = new Map();
          const keyIds = ids.map((id) => {
            const keyId = `${type}-${id}`;
            keyIdToRawId.set(keyId, id);
            return keyId;
          });

          const { data, error } = await supabase
            .from('wa_sessions')
            .select('key_id, data')
            .eq('session_id', sessionId)
            .in('key_id', keyIds);

          if (error) {
            throw new Error(`Gagal membaca keys (${type}) dari wa_sessions: ${error.message}`);
          }

          for (const row of data || []) {
            const rawId = keyIdToRawId.get(row.key_id);
            if (!rawId) continue;

            let revived = deserializeAuthValue(row.data);
            if (type === 'app-state-sync-key' && revived) {
              revived = proto.Message.AppStateSyncKeyData.fromObject(revived);
            }
            if (revived !== null && revived !== undefined) {
              result[rawId] = revived;
            }
          }

          return result;
        },

        set: async (data) => {
          const rowsToUpsert = [];
          const keyIdsToDelete = [];
          const nowIso = new Date().toISOString();

          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const keyId = `${category}-${id}`;
              if (value) {
                rowsToUpsert.push({
                  session_id: sessionId,
                  key_id: keyId,
                  data: serializeAuthValue(value),
                  updated_at: nowIso,
                });
              } else {
                keyIdsToDelete.push(keyId);
              }
            }
          }

          await enqueueWrite(async () => {
            await upsertRows(rowsToUpsert);
            await deleteKeys(keyIdsToDelete);
          });
        },
      },
    },

    saveCreds: () =>
      enqueueWrite(async () => {
        await upsertRows([
          {
            session_id: sessionId,
            key_id: 'creds',
            data: serializeAuthValue(creds),
            updated_at: new Date().toISOString(),
          },
        ]);
      }),

    clearSession,
  };
}
