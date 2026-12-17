const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');
const { pool } = require('./db');

const PREFIX = 'baileys_';

// Serialize all auth writes so concurrent creds.update / keys.set calls never race
// and gracefulShutdown can flush pending PostgreSQL writes before exiting.
let writeQueue = Promise.resolve();

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

async function flushAuthWrites() {
  await writeQueue;
}

async function readKey(key) {
  const fullKey = `${PREFIX}${key}`;
  const res = await pool.query('SELECT value FROM whatsapp_auth WHERE key = $1', [fullKey]);
  if (res.rows.length === 0) return null;
  try {
    return JSON.parse(res.rows[0].value, BufferJSON.reviver);
  } catch (err) {
    console.error(`[AUTH] Failed to parse key ${fullKey}:`, err.message);
    return null;
  }
}

async function writeKey(key, data) {
  const fullKey = `${PREFIX}${key}`;
  const serialized = JSON.stringify(data, BufferJSON.replacer);
  await pool.query(
    `INSERT INTO whatsapp_auth (key, value, updated_at)
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = CURRENT_TIMESTAMP`,
    [fullKey, serialized]
  );
}

async function removeKey(key) {
  const fullKey = `${PREFIX}${key}`;
  await pool.query('DELETE FROM whatsapp_auth WHERE key = $1', [fullKey]);
}

async function clearAllAuthData(reason = 'unspecified') {
  return enqueueWrite(async () => {
    console.warn(`[AUTH] Clearing all stored Baileys session data from PostgreSQL. Reason: ${reason}`);
    await pool.query('DELETE FROM whatsapp_auth WHERE key LIKE $1', [`${PREFIX}%`]);
  });
}

async function usePostgresAuthState() {
  let creds = await readKey('creds');
  if (!creds) {
    console.log('[AUTH] No existing session in PostgreSQL. Initializing fresh credentials.');
    creds = initAuthCreds();
    await writeKey('creds', creds);
  } else {
    console.log('[AUTH] Loaded existing WhatsApp session from PostgreSQL.');
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;

          const fullKeys = ids.map((id) => `${PREFIX}${type}-${id}`);
          const res = await pool.query(
            'SELECT key, value FROM whatsapp_auth WHERE key = ANY($1::varchar[])',
            [fullKeys]
          );

          const keyMap = {};
          for (const row of res.rows) {
            try {
              keyMap[row.key] = JSON.parse(row.value, BufferJSON.reviver);
            } catch (err) {
              console.error(`[AUTH] Error parsing key ${row.key}:`, err.message);
            }
          }

          for (const id of ids) {
            const fk = `${PREFIX}${type}-${id}`;
            let value = keyMap[fk] ?? null;
            if (type === 'app-state-sync-key' && value) {
              const { proto } = require('@whiskeysockets/baileys');
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }

          return data;
        },
        set: (data) => {
          return enqueueWrite(async () => {
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              for (const category of Object.keys(data)) {
                for (const id of Object.keys(data[category])) {
                  const value = data[category][id];
                  const key = `${category}-${id}`;
                  if (value) {
                    const fullKey = `${PREFIX}${key}`;
                    const serialized = JSON.stringify(value, BufferJSON.replacer);
                    await client.query(
                      `INSERT INTO whatsapp_auth (key, value, updated_at)
                       VALUES ($1, $2, CURRENT_TIMESTAMP)
                       ON CONFLICT (key) DO UPDATE SET
                         value = EXCLUDED.value,
                         updated_at = CURRENT_TIMESTAMP`,
                      [fullKey, serialized]
                    );
                  } else {
                    await client.query('DELETE FROM whatsapp_auth WHERE key = $1', [`${PREFIX}${key}`]);
                  }
                }
              }
              await client.query('COMMIT');
            } catch (err) {
              await client.query('ROLLBACK');
              console.error('[AUTH] Transaction error saving Signal keys:', err.message);
              throw err;
            } finally {
              client.release();
            }
          });
        }
      }
    },
    saveCreds: () => enqueueWrite(() => writeKey('creds', creds)),
    clearAuth: clearAllAuthData
  };
}

module.exports = { usePostgresAuthState, flushAuthWrites };
