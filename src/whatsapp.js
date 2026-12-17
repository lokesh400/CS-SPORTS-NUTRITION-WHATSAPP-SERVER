const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  DEFAULT_CONNECTION_CONFIG
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const { pool } = require('./db');
const { usePostgresAuthState, flushAuthWrites } = require('./auth');
const { handleChatbotMessage } = require('./chatbot');

const CLIENT_NAME = process.env.CLIENT_NAME || 'CS Sports & Nutrition';
const ADVISORY_LOCK_KEY = 847291042; // Distinct PostgreSQL advisory lock key for CS Sports WhatsApp Server

let sock = null;
let currentQR = null;
let connectionStatus = 'disconnected';
let statusDetail = 'Initializing WhatsApp engine...';
let lastError = null;
let connectedPhone = null;
let clearAuthFn = null;
let isConnecting = false;
let isShuttingDown = false;
let consecutiveLoggedOutCount = 0;
let reconnectTimer = null;
let qrTimeoutTimer = null;
let lockClient = null;

const recentMessageIds = new Map();

function cleanupRecentMessages() {
  const now = Date.now();
  for (const [id, ts] of recentMessageIds.entries()) {
    if (now - ts > 60000) {
      recentMessageIds.delete(id);
    }
  }
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (qrTimeoutTimer) {
    clearTimeout(qrTimeoutTimer);
    qrTimeoutTimer = null;
  }
}

function cleanupSocket(graceful = false) {
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      if (graceful && typeof sock.end === 'function') {
        sock.end(undefined);
      }
      if (sock.ws && typeof sock.ws.close === 'function') {
        sock.ws.close();
      }
    } catch (_) {}
    sock = null;
  }
}

async function getSafeBaileysVersion() {
  try {
    const result = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Version fetch timeout')), 8000))
    ]);
    if (result?.version) return result.version;
  } catch (err) {
    console.warn('[WHATSAPP] Could not fetch latest Baileys version, using built-in default:', err.message);
  }
  return DEFAULT_CONNECTION_CONFIG.version;
}

async function acquireSessionLock() {
  if (lockClient) return true;
  try {
    lockClient = await pool.connect();
    const res = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [ADVISORY_LOCK_KEY]);
    const locked = res.rows[0]?.locked === true;
    if (!locked) {
      lockClient.release();
      lockClient = null;
      return false;
    }
    lockClient.on('error', () => {
      lockClient = null;
    });
    return true;
  } catch (err) {
    if (lockClient) {
      try {
        lockClient.release();
      } catch (_) {}
      lockClient = null;
    }
    console.warn('[WHATSAPP] Advisory lock check failed (will retry):', err.message);
    return false;
  }
}

async function releaseSessionLock() {
  if (!lockClient) return;
  try {
    await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
  } catch (_) {}
  try {
    lockClient.release();
  } catch (_) {}
  lockClient = null;
}

function scheduleReconnect(delayMs, reason) {
  if (isShuttingDown) return;
  clearTimers();
  statusDetail = reason || `Reconnecting in ${Math.round(delayMs / 1000)}s...`;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp().catch((err) => {
      console.error('[WHATSAPP] Scheduled reconnect error:', err.message);
    });
  }, delayMs);
}

function unwrapMessageContent(message) {
  if (!message) return {};
  if (message.ephemeralMessage?.message) {
    return unwrapMessageContent(message.ephemeralMessage.message);
  }
  if (message.viewOnceMessage?.message) {
    return unwrapMessageContent(message.viewOnceMessage.message);
  }
  if (message.viewOnceMessageV2?.message) {
    return unwrapMessageContent(message.viewOnceMessageV2.message);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(message.documentWithCaptionMessage.message);
  }
  return message;
}

function extractSenderPhone(m) {
  const jid = m?.key?.participant || m?.key?.remoteJid || '';
  if (!jid || jid.endsWith('@g.us')) return null;
  const digits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits || null;
}

async function connectToWhatsApp() {
  if (isShuttingDown || isConnecting) return sock;
  isConnecting = true;
  clearTimers();

  try {
    const locked = await acquireSessionLock();
    if (!locked) {
      connectionStatus = 'disconnected';
      statusDetail = 'Another instance holds the WhatsApp session lock. Retrying in 10s...';
      scheduleReconnect(10000, statusDetail);
      return null;
    }

    connectionStatus = 'connecting';
    statusDetail = 'Loading WhatsApp session from PostgreSQL...';
    lastError = null;

    const { state, saveCreds, clearAuth } = await usePostgresAuthState();
    clearAuthFn = clearAuth;

    const version = await getSafeBaileysVersion();
    const logger = pino({ level: 'silent' });

    cleanupSocket();

    const activeSock = makeWASocket({
      version,
      logger,
      auth: state,
      browser: [CLIENT_NAME, 'Chrome', '120.0.0'],
      printQRInTerminal: false,
      markOnlineOnConnect: true,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => ({ conversation: '' }),
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock = activeSock;

    activeSock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        console.error('[WHATSAPP] Failed to save creds:', err.message);
      }
    });

    activeSock.ev.on('connection.update', async (update) => {
      if (sock !== activeSock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          currentQR = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          connectionStatus = 'qr';
          statusDetail = `Scan QR code with WhatsApp to link ${CLIENT_NAME}.`;
          lastError = null;
          console.log('[WHATSAPP] New QR code generated. Open dashboard /qr to scan.');
        } catch (qrErr) {
          console.error('[WHATSAPP] QR generation error:', qrErr.message);
        }
      }

      if (connection === 'open') {
        clearTimers();
        consecutiveLoggedOutCount = 0;
        currentQR = null;
        connectionStatus = 'open';
        lastError = null;
        const rawId = activeSock.user?.id || '';
        connectedPhone = rawId.split(':')[0].split('@')[0].replace(/\D/g, '') || null;
        statusDetail = connectedPhone
          ? `Connected as +${connectedPhone}`
          : 'Connected to WhatsApp';
        console.log(`[WHATSAPP] Connected successfully! (${statusDetail})`);
      } else if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'Connection closed';
        currentQR = null;
        connectionStatus = 'disconnected';
        lastError = reasonMsg;
        connectedPhone = null;

        if (isShuttingDown) {
          statusDetail = 'Server shutting down.';
          return;
        }

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        if (isLoggedOut) {
          consecutiveLoggedOutCount += 1;
          console.warn(`[WHATSAPP] Logged out (${consecutiveLoggedOutCount}/2): ${reasonMsg}`);
          if (consecutiveLoggedOutCount >= 2 && clearAuthFn) {
            await clearAuthFn('Device logged out from WhatsApp');
            consecutiveLoggedOutCount = 0;
          }
          scheduleReconnect(3000, 'WhatsApp logged out. Generating fresh QR...');
        } else if (statusCode === DisconnectReason.restartRequired) {
          scheduleReconnect(1000, 'Restart required by WhatsApp. Reconnecting...');
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          await releaseSessionLock();
          scheduleReconnect(15000, 'Session replaced by another instance. Waiting 15s before reconnecting...');
        } else {
          scheduleReconnect(5000, `Disconnected (${reasonMsg}). Reconnecting in 5s...`);
        }
      }
    });

    activeSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;
      cleanupRecentMessages();
      const now = Date.now();

      for (const m of messages) {
        if (!m?.message || !m?.key) continue;
        if (m.key.fromMe) continue;
        if (m.key.remoteJid === 'status@broadcast') continue;

        const msgId = m.key.id;
        if (msgId && recentMessageIds.has(msgId)) continue;
        if (msgId) recentMessageIds.set(msgId, now);

        const fromJid = m.key.remoteJid;
        // Ignore group messages so the store chatbot only responds to direct customer chats
        if (!fromJid || fromJid.endsWith('@g.us')) continue;

        const unwrapped = unwrapMessageContent(m.message);
        const rawText =
          unwrapped.conversation ||
          unwrapped.extendedTextMessage?.text ||
          unwrapped.imageMessage?.caption ||
          unwrapped.buttonsResponseMessage?.selectedDisplayText ||
          unwrapped.templateButtonReplyMessage?.selectedDisplayText ||
          '';

        if (!rawText.trim()) continue;

        const senderPhone = extractSenderPhone(m);
        console.log(`[CHATBOT] Incoming message from ${fromJid} (phone: ${senderPhone || 'unknown'}): "${rawText}"`);

        try {
          await handleChatbotMessage(activeSock, fromJid, rawText, {
            rawMessage: m,
            senderPhone,
            receivedAt: now,
            getLiveSocket: () => sock
          });
        } catch (err) {
          console.error('[CHATBOT] Error sending response:', err.message);
        }
      }
    });

    return activeSock;
  } catch (err) {
    console.error('[WHATSAPP] Connection initialization failed (session preserved):', err.message);
    clearTimers();
    cleanupSocket();
    connectionStatus = 'disconnected';
    lastError = err.message;
    statusDetail = `Database/network error: ${err.message}. Retrying in 5s...`;
    scheduleReconnect(5000, statusDetail);
    return null;
  } finally {
    isConnecting = false;
  }
}

async function forceReconnect() {
  console.log('[WHATSAPP] Admin triggered manual socket reconnect (preserving database session)...');
  clearTimers();
  consecutiveLoggedOutCount = 0;
  isConnecting = false;
  cleanupSocket();
  currentQR = null;
  connectionStatus = 'connecting';
  statusDetail = 'Manual reconnect triggered...';
  lastError = null;
  connectToWhatsApp();
  return { success: true, message: 'Reconnecting WhatsApp engine without clearing saved session.' };
}

async function gracefulShutdown() {
  isShuttingDown = true;
  clearTimers();
  cleanupSocket(true);
  try {
    await flushAuthWrites();
  } catch (err) {
    console.error('[WHATSAPP] Error flushing auth writes during shutdown:', err.message);
  }
  await releaseSessionLock();
  console.log('[WHATSAPP] Graceful shutdown completed (session preserved in PostgreSQL).');
}

function normalizePhoneNumber(to) {
  let cleanNumber = String(to || '').replace(/\D/g, '');
  if (cleanNumber.length === 11 && cleanNumber.startsWith('0')) {
    cleanNumber = '91' + cleanNumber.slice(1);
  } else if (cleanNumber.length === 10) {
    cleanNumber = '91' + cleanNumber;
  }
  return cleanNumber;
}

async function sendWhatsAppMessage(to, message, imageUrl = null) {
  if (connectionStatus !== 'open' || !sock) {
    throw new Error('WhatsApp is not connected. Please scan the QR code at /qr first.');
  }

  const cleanNumber = normalizePhoneNumber(to);
  if (!cleanNumber || cleanNumber.length < 10) {
    throw new Error('Invalid phone number provided.');
  }

  let jid = `${cleanNumber}@s.whatsapp.net`;
  try {
    const [result] = await sock.onWhatsApp(cleanNumber);
    if (result?.exists && result?.jid) {
      jid = result.jid;
    }
  } catch (lookupErr) {
    console.warn('[WHATSAPP] onWhatsApp lookup warning:', lookupErr.message);
  }

  let sent;
  try {
    if (imageUrl && typeof imageUrl === 'string' && imageUrl.startsWith('http')) {
      try {
        sent = await sock.sendMessage(jid, {
          image: { url: imageUrl },
          caption: message
        });
      } catch (imgErr) {
        console.warn('[WHATSAPP] Image send failed, falling back to text:', imgErr.message);
        sent = await sock.sendMessage(jid, { text: message });
      }
    } else {
      sent = await sock.sendMessage(jid, { text: message });
    }
  } catch (sendErr) {
    console.error('[WHATSAPP] sendMessage failed:', sendErr.message, sendErr.data || '');
    throw sendErr;
  }

  return {
    success: true,
    messageId: sent?.key?.id || null,
    to: cleanNumber,
    timestamp: sent?.messageTimestamp || Date.now()
  };
}

async function sendTextMessage(to, message) {
  return sendWhatsAppMessage(to, message, null);
}

async function logoutSession() {
  clearTimers();
  consecutiveLoggedOutCount = 0;
  const activeSock = sock;
  sock = null;
  if (activeSock) {
    try {
      activeSock.ev.removeAllListeners();
      await activeSock.logout();
    } catch (_) {}
    try {
      if (activeSock.ws && typeof activeSock.ws.close === 'function') {
        activeSock.ws.close();
      }
    } catch (_) {}
  }
  if (clearAuthFn) {
    await clearAuthFn('Manual admin logout');
  }
  connectionStatus = 'disconnected';
  statusDetail = 'Logged out by admin. Generating new QR...';
  lastError = null;
  connectedPhone = null;
  currentQR = null;
  scheduleReconnect(2000, statusDetail);
  return { success: true, message: 'Logged out successfully.' };
}

function getStatus() {
  return {
    status: connectionStatus,
    statusDetail,
    lastError,
    connected: connectionStatus === 'open',
    phone: connectedPhone ? `+${connectedPhone}` : null,
    hasQR: currentQR !== null
  };
}

function getQR() {
  return currentQR;
}

module.exports = {
  connectToWhatsApp,
  forceReconnect,
  gracefulShutdown,
  sendWhatsAppMessage,
  sendTextMessage,
  logoutSession,
  getStatus,
  getQR,
  normalizePhoneNumber
};
