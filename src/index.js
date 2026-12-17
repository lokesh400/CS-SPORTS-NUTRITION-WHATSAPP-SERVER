require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { pool, initDB } = require('./db');
const {
  connectToWhatsApp,
  forceReconnect,
  gracefulShutdown,
  sendWhatsAppMessage,
  logoutSession,
  getStatus,
  getQR
} = require('./whatsapp');
const { getBotResponse, CHATBOT_DATA } = require('./chatbot');

const app = express();
const PORT = process.env.PORT || 4000;
const API_KEY = process.env.API_KEY || 'cs-sports-wa-secret-2026';
const HMAC_SECRET = process.env.HMAC_SECRET || '';
const CLIENT_NAME = process.env.CLIENT_NAME || 'CS Sports & Nutrition';

// Ephemeral in-memory signing secret (regenerated on restart)
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');
const SESSION_COOKIE_NAME = 'cs_wa_admin_session';

// Simple in-memory login rate limiter
const loginAttempts = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 15 * 60 * 1000;
  }
  if (entry.count >= 10) {
    return { allowed: false, error: 'Too many failed login attempts. Try again in 15 minutes.' };
  }
  return { allowed: true };
}
function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) {
    entry.count = 1;
    entry.resetAt = now + 15 * 60 * 1000;
  } else {
    entry.count += 1;
  }
  loginAttempts.set(ip, entry);
}
function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://cssportsnutrition.com,http://localhost:8080')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true
  })
);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

function parseCookies(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const name = parts.shift()?.trim();
    if (!name) return;
    list[name] = decodeURIComponent(parts.join('='));
  });
  return list;
}

function signSessionToken() {
  const payload = `admin:${Date.now()}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
  } catch (_) {
    return false;
  }
}

function timingSafeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (_) {
    return false;
  }
}

function isRequestAuthenticated(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
    return true;
  }
  const apiKeyHeader = req.headers['x-api-key'];
  if (apiKeyHeader && timingSafeEquals(String(apiKeyHeader), API_KEY)) {
    return true;
  }
  return false;
}

function adminGuardMiddleware(req, res, next) {
  if (isRequestAuthenticated(req)) {
    return next();
  }
  return res.status(401).json({ success: false, error: 'Unauthorized: Please sign in first.' });
}

function secureAuthMiddleware(req, res, next) {
  const apiKeyHeader = req.headers['x-api-key'];
  if (!apiKeyHeader || !timingSafeEquals(String(apiKeyHeader), API_KEY)) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing x-api-key.' });
  }

  // Optional HMAC signature verification when HMAC_SECRET is configured
  if (HMAC_SECRET) {
    const ts = req.headers['x-timestamp'];
    const sig = req.headers['x-signature'];
    if (!ts || !sig) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Missing HMAC signature headers.' });
    }
    const ageMs = Math.abs(Date.now() - Number(ts));
    if (!Number.isFinite(ageMs) || ageMs > 5 * 60 * 1000) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Request timestamp expired.' });
    }
    const rawPayload = `${ts}.${JSON.stringify(req.body || {})}`;
    const expectedSig = crypto.createHmac('sha256', HMAC_SECRET).update(rawPayload).digest('hex');
    if (!timingSafeEquals(String(sig), expectedSig)) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Invalid HMAC signature.' });
    }
  }

  return next();
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: CLIENT_NAME, uptime: process.uptime() });
});

// Admin Login
app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const isAjax = req.xhr || req.headers.accept?.includes('application/json');
  const rate = checkRateLimit(ip);

  if (!rate.allowed) {
    if (!isAjax && req.accepts('html')) {
      return res.redirect('/?error=' + encodeURIComponent(rate.error));
    }
    return res.status(429).json({ success: false, error: rate.error });
  }

  const passkey = (req.body.passkey || '').trim();
  if (!passkey) {
    if (!isAjax && req.accepts('html')) {
      return res.redirect('/?error=' + encodeURIComponent('Admin passkey is required.'));
    }
    return res.status(400).json({ success: false, error: 'Admin passkey is required.' });
  }

  if (!timingSafeEquals(passkey, API_KEY)) {
    recordFailedLogin(ip);
    if (!isAjax && req.accepts('html')) {
      return res.redirect('/?error=' + encodeURIComponent('Access denied: Invalid Admin Passkey.'));
    }
    return res.status(401).json({ success: false, error: 'Access denied: Invalid Admin Passkey.' });
  }

  clearFailedLogins(ip);
  const token = signSessionToken();
  const isHttps =
    process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';

  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${isHttps ? '; Secure' : ''}`
  );

  if (!isAjax && req.accepts('html')) {
    return res.redirect('/');
  }
  return res.json({ success: true, message: 'Authentication successful.' });
});

// Admin Logout
app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  const isAjax = req.xhr || req.headers.accept?.includes('application/json');
  if (!isAjax && req.accepts('html')) {
    return res.redirect('/');
  }
  return res.json({ success: true, message: 'Session terminated.' });
});

// Status endpoints
app.get('/status', adminGuardMiddleware, (req, res) => {
  res.json(getStatus());
});

app.get('/api/status', adminGuardMiddleware, (req, res) => {
  res.json({
    ...getStatus(),
    qr: getQR(),
    uptime: process.uptime(),
    serverTime: new Date().toISOString()
  });
});

// Dashboard Direct Message Sender
app.post('/api/dashboard/send', adminGuardMiddleware, async (req, res) => {
  const { to, message, imageUrl } = req.body || {};
  if (!to || !message) {
    return res.status(400).json({ success: false, error: 'Both "to" and "message" are required.' });
  }
  try {
    const result = await sendWhatsAppMessage(to, message, imageUrl);
    return res.json({ success: true, message: 'Message dispatched successfully.', data: result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Dashboard Disconnect / Reconnect
app.post('/api/dashboard/disconnect', adminGuardMiddleware, async (req, res) => {
  try {
    const result = await logoutSession();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/dashboard/reconnect', adminGuardMiddleware, async (req, res) => {
  try {
    const result = await forceReconnect();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// System Health
app.get('/api/system', adminGuardMiddleware, (req, res) => {
  res.json({
    success: true,
    stats: {
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      nodeVersion: process.version,
      platform: process.platform
    }
  });
});

// Chatbot Simulator & Config
app.post('/api/simulate-chat', adminGuardMiddleware, (req, res) => {
  const { text } = req.body || {};
  const response = getBotResponse(text);
  res.json({
    success: true,
    reply: response.text,
    title: response.title,
    menuId: response.menuId
  });
});

app.get('/api/chatbot-config', adminGuardMiddleware, (req, res) => {
  res.json({ success: true, menus: CHATBOT_DATA });
});

// External CS Sports Portal Dispatch Endpoint (/send)
app.post('/send', secureAuthMiddleware, async (req, res) => {
  const { to, message, imageUrl } = req.body || {};
  if (!to || !message) {
    return res.status(400).json({
      success: false,
      error: 'Both "to" and "message" fields are required in JSON body.'
    });
  }
  try {
    const result = await sendWhatsAppMessage(to, message, imageUrl);
    return res.json({ success: true, message: 'Message sent successfully.', data: result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// External Logout
app.post('/logout', secureAuthMiddleware, async (req, res) => {
  try {
    const result = await logoutSession();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Web Frontend Routes
app.get('/', (req, res) => {
  if (!isRequestAuthenticated(req)) {
    return res.sendFile(path.join(__dirname, 'login.html'));
  }
  return res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/dashboard', (req, res) => {
  if (!isRequestAuthenticated(req)) {
    return res.sendFile(path.join(__dirname, 'login.html'));
  }
  return res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/qr', (req, res) => {
  if (!isRequestAuthenticated(req)) {
    return res.sendFile(path.join(__dirname, 'login.html'));
  }
  return res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err.message);
  const status = err.status || err.statusCode || 500;
  if (req.path.startsWith('/api/') || req.headers.accept?.includes('application/json')) {
    return res.status(status).json({ success: false, error: err.message || 'Internal Server Error' });
  }
  return res.status(status).send(`<h2>Error</h2><p>${err.message || 'Internal Server Error'}</p>`);
});

let serverInstance = null;

async function bootstrapWhatsAppWithRetry() {
  while (true) {
    try {
      await initDB();
      connectToWhatsApp().catch((err) => {
        console.error('[WHATSAPP] Unhandled connect error:', err.message);
      });
      return;
    } catch (err) {
      console.error('[SERVER] Database init failed, retrying in 5s:', err.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function startServer() {
  console.log(`[SERVER] Starting ${CLIENT_NAME} WhatsApp Server...`);
  serverInstance = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[SERVER] HTTP Server running on http://0.0.0.0:${PORT}`);
  });
  bootstrapWhatsAppWithRetry().catch((err) => {
    console.error('[SERVER] Bootstrap error:', err.message);
  });
}

let isShutdownInProgress = false;

async function handleShutdown(signal) {
  if (isShutdownInProgress) return;
  isShutdownInProgress = true;
  console.log(`[SERVER] Received ${signal}. Shutting down gracefully...`);
  try {
    await gracefulShutdown();
  } catch (_) {}
  try {
    if (serverInstance) {
      await Promise.race([
        new Promise((resolve) => serverInstance.close(resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000))
      ]);
    }
    await pool.end();
  } catch (_) {}
  process.exit(0);
}

process.on('unhandledRejection', (reason) => {
  console.error('[SERVER] Unhandled Rejection (kept alive):', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught Exception (kept alive):', err?.message || err);
});

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

startServer();
