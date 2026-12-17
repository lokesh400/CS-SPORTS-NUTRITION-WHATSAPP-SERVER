const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL || process.env.DATABASE_CONNECTION_URI || '';

const pool = new Pool({
  connectionString,
  ssl: connectionString && !connectionString.includes('localhost') && !connectionString.includes('127.0.0.1')
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected PostgreSQL pool error:', err.message);
});

async function initDB() {
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured in .env');
  }

  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_auth (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_key ON whatsapp_auth(key);
    `);

    console.log('[DB] PostgreSQL connected and whatsapp_auth table verified.');
  } finally {
    client.release();
  }
}

module.exports = { pool, initDB };
