const express = require('express');
const path    = require('path');
const fs      = require('fs');
const crypto  = require('crypto');
const net     = require('net');

const { createStore, scopedStore, MAX_MESSAGE_CHARS, MAX_SESSION_ID_CHARS } = require('./store');
const { generateReply, BudgetExceededError, MessageTooLongError, MIA_MODEL, claudeEnabled } = require('./agent');
const { socketClientKey } = require('./mia-budget');
const { createInquiryStore, cleanInquiryFields, createRateLimiter, clientKey, MAX_FIELD_CHARS } = require('./inquiries');
const { registerWhatsApp, whatsappConfigured }    = require('./whatsapp');
const { createOfekRouter, createEditionFeedRouter } = require('./ofek/routes');
const { createEditionFeed } = require('./ofek/edition-feed');
const { createMarketAlerts } = require('./ofek/market-alert');
const { indexSourceEnabled, israelDate } = require('./ofek/connectors/market');
const ofekTrackService = require('./ofek/track-service');
const { createLedger }     = require('./ofek/ledger');

const app  = express();
const PORT = process.env.PORT || 3000;
// Number of reverse proxies in front of the app. Unset: req.ip is the TCP peer and X-Forwarded-For is ignored.
const TRUST_PROXY_HOPS = parseInt(process.env.TRUST_PROXY_HOPS, 10);
if (TRUST_PROXY_HOPS > 0) app.set('trust proxy', TRUST_PROXY_HOPS);
const WA_NUMBER = '972502423356';

const miaStore = createStore();
const webChatStore = scopedStore(miaStore, 'web:');

// rawBody is needed by the WhatsApp channel to verify X-Hub-Signature-256.
const jsonDefault = express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } });
// Ofek's report analyzer accepts PDFs as base64, so it needs a larger body limit.
const jsonReports = express.json({ limit: '35mb' });
// Only an authenticated request gets the large limit.
function ofekAuthorized(req) {
  const token = process.env.OFEK_ADMIN_TOKEN;
  const auth = req.headers.authorization || '';
  if (!token || !auth.startsWith('Bearer ')) return false;
  const a = crypto.createHash('sha256').update(auth.slice(7)).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}
app.use((req, res, next) =>
  (req.path.startsWith('/api/ofek/reports') && ofekAuthorized(req) ? jsonReports : jsonDefault)(req, res, next));
app.use(express.urlencoded({ extended: true }));
// ---- Main website: React comparison app (compare-app/dist, built by `npm run build`) ----
const COMPARE_DIST = path.join(__dirname, 'compare-app', 'dist');
const COMPARE_INDEX = path.join(COMPARE_DIST, 'index.html');
const hasCompareApp = fs.existsSync(COMPARE_INDEX);
if (hasCompareApp) app.use(express.static(COMPARE_DIST, { index: 'index.html' }));
else console.warn('⚠  compare-app/dist not found – run "npm run build" to build the website');

// Legacy static assets (client portal, Mia, tools, images)
app.use(express.static(path.join(__dirname, 'public')));

/* ========================
   DATA PERSISTENCE
   ======================== */
const inquiryStore = createInquiryStore({ file: path.join(__dirname, 'data', 'inquiries.json') });
const CONTACT_MAX_PER_MINUTE = 8;
const contactLimiter = createRateLimiter({ limit: CONTACT_MAX_PER_MINUTE, windowMs: 60 * 1000 });

/* ========================
   TWILIO SMS
   ======================== */
let twilioClient = null;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  try {
    const twilio = require('twilio');
    twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    console.log('Twilio initialized');
  } catch (e) {
    console.warn('Twilio package not installed. Run: npm install twilio');
  }
}

async function sendSMS(toRaw, body) {
  const to = formatPhoneIL(toRaw);
  if (twilioClient && process.env.TWILIO_FROM_NUMBER) {
    await twilioClient.messages.create({ body, from: process.env.TWILIO_FROM_NUMBER, to });
    console.log(`SMS sent to ${to}`);
  } else {
    // Dev mode – print OTP to server logs instead of sending real SMS
    console.log(`[SMS-DEV] To: ${to} | ${body}`);
  }
}

function formatPhoneIL(phone) {
  const d = String(phone).replace(/\D/g, '');
  if (d.startsWith('972')) return '+' + d;
  if (d.startsWith('0'))   return '+972' + d.slice(1);
  return '+972' + d;
}

/* ========================
   OTP & SESSION STORES (in-memory)
   ======================== */
const otpStore     = new Map(); // idNumber -> { otp, expires, phone, clientName, clientData }
const sessionStore = new Map(); // token    -> { idNumber, expires, clientName, clientData }
const rateMap      = new Map(); // idNumber -> [timestamps]
const failMap      = new Map(); // idNumber -> [timestamps of wrong codes]
const sourceRateMap = new Map(); // source address -> [timestamps]
let   globalOtpRequests = [];    // [timestamps] across all sources

const OTP_TTL_MS     = (parseInt(process.env.OTP_EXPIRY_MINUTES) || 10) * 60 * 1000;
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const OTP_WINDOW_MS  = 15 * 60 * 1000;
const OTP_MAX_TRIES  = 3;  // per 15 minutes per ID
// Wrong codes per ID per window, across every code issued in it. Not reset by
// request-otp, otherwise each new code would bring a fresh set of guesses.
const OTP_MAX_MISSES = 5;
const OTP_LOCK_MS    = 15 * 60 * 1000;
const OTP_MAX_PER_SOURCE = parseInt(process.env.OTP_MAX_PER_SOURCE) || 10; // per 15 minutes per source address
const OTP_MAX_GLOBAL     = parseInt(process.env.OTP_MAX_GLOBAL)     || 30; // per 15 minutes, all sources
const CRM_TIMEOUT_MS     = parseInt(process.env.ROETO_TIMEOUT_MS)   || 3000;

function genOTP()  { return (100000 + crypto.randomInt(900000)).toString(); }

function validateIsraeliId(raw) {
  const id = String(raw).replace(/\D/g, '').padStart(9, '0');
  if (id.length !== 9) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = parseInt(id[i]) * (i % 2 === 0 ? 1 : 2);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

// Demo login texts DEV_TEST_PHONE for any valid ID. It must be switched on
// explicitly, needs a test phone, and never runs with a CRM or in production.
function otpDemoMode() {
  return !process.env.ROETO_API_URL
    && process.env.OTP_DEMO_MODE === 'true'
    && process.env.NODE_ENV !== 'production'
    && Boolean(process.env.DEV_TEST_PHONE);
}

function liveAttempts(timestamps, now) {
  return (timestamps || []).filter(t => now - t < OTP_WINDOW_MS);
}

function pruneAttempts(map, now) {
  for (const [key, ts] of map) if (!liveAttempts(ts, now).length) map.delete(key);
}

// IPv4-mapped addresses count as IPv4; IPv6 clients are grouped by /64, the
// smallest block one subscriber is normally assigned.
function rateLimitSource(req) {
  const addr = String(req.ip || req.socket.remoteAddress || '').split('%')[0];
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (!net.isIPv6(addr)) return addr;
  const [head, tail] = addr.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

// Every ceiling is checked before anything is recorded, and nothing between the
// check and the record yields, so concurrent requests cannot overshoot and a
// refused request leaves no entry behind. Map sizes stay bounded by OTP_MAX_GLOBAL.
function reserveOtpAttempt(id, source) {
  const now = Date.now();
  const idTs     = liveAttempts(rateMap.get(id), now);
  const sourceTs = liveAttempts(sourceRateMap.get(source), now);
  globalOtpRequests = liveAttempts(globalOtpRequests, now);
  if (idTs.length >= OTP_MAX_TRIES ||
      sourceTs.length >= OTP_MAX_PER_SOURCE ||
      globalOtpRequests.length >= OTP_MAX_GLOBAL) return false;
  idTs.push(now);
  sourceTs.push(now);
  globalOtpRequests.push(now);
  rateMap.set(id, idTs);
  sourceRateMap.set(source, sourceTs);
  return true;
}

function recentFailures(id) {
  const now = Date.now();
  const ts = (failMap.get(id) || []).filter(t => now - t < OTP_LOCK_MS);
  if (ts.length) failMap.set(id, ts); else failMap.delete(id);
  return ts;
}

function isVerifyLocked(id) {
  return recentFailures(id).length >= OTP_MAX_MISSES;
}

function otpMatches(expected, given) {
  const a = crypto.createHash('sha256').update(String(expected)).digest();
  const b = crypto.createHash('sha256').update(String(given)).digest();
  return crypto.timingSafeEqual(a, b);
}

function getSession(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  const s = sessionStore.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) { sessionStore.delete(token); return null; }
  return { ...s, token };
}

/* ========================
   ROETO (ראוטרו) API ADAPTER
   ========================
   Supports two auth modes:
   Mode A – OAuth2 client credentials (Roeto default):
     ROETO_API_URL        – e.g. https://api.roeto.co.il
     ROETO_CLIENT_ID      – Client ID from Roeto API settings
     ROETO_CLIENT_SECRET  – Client Secret from Roeto API settings
     ROETO_TOKEN_PATH     – token endpoint path (default: /oauth/token)
   Mode B – Simple API key:
     ROETO_API_URL   – base URL
     ROETO_API_KEY   – Bearer token
   Optional:
     ROETO_CLIENT_PATH – path with {id} (default: /api/clients/{id})
     ROETO_PHONE_FIELD – JSON field for phone (default: phone)
     ROETO_NAME_FIELD  – JSON field for name  (default: name)
   ======================== */
let _roetoToken = null; // { value, expiresAt }

function roetoConfigured() {
  return !!process.env.ROETO_API_URL && !!(
    (process.env.ROETO_CLIENT_ID && process.env.ROETO_CLIENT_SECRET) || process.env.ROETO_API_KEY
  );
}

async function getRoetoAccessToken(signal) {
  if (_roetoToken && Date.now() < _roetoToken.expiresAt - 60000) {
    return _roetoToken.value;
  }
  const base         = process.env.ROETO_API_URL;
  const clientId     = process.env.ROETO_CLIENT_ID;
  const clientSecret = process.env.ROETO_CLIENT_SECRET;
  const tokenPath    = process.env.ROETO_TOKEN_PATH || '/oauth/token';

  const res = await fetch(base + tokenPath, {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     clientId,
      client_secret: clientSecret,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Roeto token ${res.status}: ${await res.text()}`);
  const json = await res.json();
  _roetoToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
  return _roetoToken.value;
}

// One deadline covers the token request, the client lookup and both response
// bodies. The race also ends the wait if a fetch never honours the abort.
function fetchRoetoClient(idNumber) {
  if (!roetoConfigured()) return Promise.resolve(null); // dev mode – not configured
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Roeto request timed out after ${CRM_TIMEOUT_MS}ms`);
      controller.abort(err);
      reject(err);
    }, CRM_TIMEOUT_MS);
  });
  return Promise.race([lookupRoetoClient(idNumber, controller.signal), deadline])
    .finally(() => clearTimeout(timer));
}

async function lookupRoetoClient(idNumber, signal) {
  const base = process.env.ROETO_API_URL;

  let authHeader;
  if (process.env.ROETO_CLIENT_ID && process.env.ROETO_CLIENT_SECRET) {
    const token = await getRoetoAccessToken(signal);
    authHeader = `Bearer ${token}`;
  } else {
    authHeader = `Bearer ${process.env.ROETO_API_KEY}`;
  }

  const pathTpl = process.env.ROETO_CLIENT_PATH || '/api/clients/{id}';
  const url = base + pathTpl.replace('{id}', encodeURIComponent(idNumber));

  const res = await fetch(url, {
    headers: { 'Authorization': authHeader, 'Accept': 'application/json' },
    signal,
  });

  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Roeto API ${res.status}: ${await res.text()}`);

  const raw = await res.json();
  const pf  = process.env.ROETO_PHONE_FIELD || 'phone';
  const nf  = process.env.ROETO_NAME_FIELD  || 'name';

  return {
    _raw:      raw,
    phone:     raw[pf]  || raw.mobile || raw.cellPhone || raw.phone,
    name:      raw[nf]  || raw.fullName || raw.clientName || raw.name || 'לקוח/ה',
    policies:  raw.policies  || raw.insurances || raw.policyList || [],
    documents: raw.documents || raw.files      || raw.docList    || [],
    summary:   raw.summary   || raw.dashboard  || null,
  };
}

/* ========================
   POST /api/auth/request-otp
   Body: { id_number: "123456789" }
   ======================== */
async function issueOtp(idNumber) {
  let phone, clientName, clientData;

  // A code goes only to the phone on a CRM record, or to DEV_TEST_PHONE in an
  // explicitly enabled demo mode. Every other case sends nothing.
  if (process.env.ROETO_API_URL) {
    const client = await fetchRoetoClient(idNumber);
    if (!client || !client.phone) return;
    phone      = client.phone;
    clientName = client.name;
    clientData = client;
  } else if (otpDemoMode()) {
    phone      = process.env.DEV_TEST_PHONE;
    clientName = 'לקוח/ה יקר/ה';
    clientData = null;
  } else {
    return;
  }

  const otp = genOTP();
  otpStore.set(idNumber, { otp, expires: Date.now() + OTP_TTL_MS, phone, clientName, clientData });

  await sendSMS(phone, `קרן קרן פיננסים | קוד כניסה לפורטל: ${otp} (בתוקף ${OTP_TTL_MS / 60000} דקות)`);
}

app.post('/api/auth/request-otp', (req, res) => {
  const raw = String(req.body.id_number || '').replace(/\D/g, '').padStart(9, '0');

  if (!validateIsraeliId(raw)) {
    return res.status(400).json({ ok: false, error: 'מספר תעודת זהות לא תקין' });
  }

  if (isVerifyLocked(raw) || !reserveOtpAttempt(raw, rateLimitSource(req))) {
    return res.status(429).json({ ok: false, error: 'ניסיונות רבים מדי. נסי שוב בעוד 15 דקות.' });
  }

  // The response must not depend on whether (or how quickly) the CRM finds a
  // client, so it is sent before the lookup and is identical for every valid ID.
  res.json({ ok: true });

  issueOtp(raw).catch(err => console.error('request-otp:', err.message));
});

/* ========================
   POST /api/auth/verify-otp
   Body: { id_number, otp }
   ======================== */
const OTP_REJECTED = { ok: false, error: 'הקוד שגוי או שפג תוקפו. נסי שוב או בקשי קוד חדש.' };

app.post('/api/auth/verify-otp', (req, res) => {
  const raw = String(req.body.id_number || '').replace(/\D/g, '').padStart(9, '0');
  const otp = String(req.body.otp || '').trim();

  // Everything from the lock check to deleting the code runs synchronously, so
  // concurrent guesses cannot all pass the lock check before one is counted.
  if (isVerifyLocked(raw)) {
    otpStore.delete(raw);
    return res.status(429).json({ ok: false, error: 'ניסיונות רבים מדי. נסי שוב בעוד 15 דקות.' });
  }

  const record = otpStore.get(raw);
  if (record && Date.now() > record.expires) otpStore.delete(raw);
  // One answer for a missing, expired or wrong code, so a guess learns nothing.
  if (!record || Date.now() > record.expires) return res.status(401).json(OTP_REJECTED);

  if (!otpMatches(record.otp, otp)) {
    const fails = recentFailures(raw);
    fails.push(Date.now());
    failMap.set(raw, fails);
    if (fails.length >= OTP_MAX_MISSES) {
      otpStore.delete(raw);
      console.warn(`verify-otp: ID ${raw.slice(-3).padStart(9, '*')} locked after ${fails.length} wrong codes`);
      sendSMS(record.phone, 'קרן קרן פיננסים | זוהו מספר ניסיונות כניסה שגויים לפורטל עם תעודת הזהות שלך. הכניסה נחסמה זמנית. אם לא את/ה ניסית להיכנס, פני אלינו.')
        .catch(err => console.error('verify-otp alert:', err.message));
      return res.status(429).json({ ok: false, error: 'ניסיונות רבים מדי. נסי שוב בעוד 15 דקות.' });
    }
    return res.status(401).json(OTP_REJECTED);
  }

  otpStore.delete(raw);
  failMap.delete(raw);

  const token = crypto.randomBytes(32).toString('hex');
  sessionStore.set(token, {
    idNumber:   raw,
    clientName: record.clientName,
    clientData: record.clientData,
    expires:    Date.now() + SESSION_TTL_MS,
  });

  res.json({ ok: true, token, name: record.clientName });
});

/* ========================
   POST /api/auth/logout
   ======================== */
app.post('/api/auth/logout', (req, res) => {
  const s = getSession(req);
  if (s) sessionStore.delete(s.token);
  res.json({ ok: true });
});

/* ========================
   GET /api/client/data
   ======================== */
app.get('/api/client/data', async (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ ok: false, error: 'לא מחובר. התחברי מחדש.' });

  try {
    const fresh = await fetchRoetoClient(session.idNumber);
    const data  = fresh || session.clientData;
    res.json({ ok: true, data, name: session.clientName });
  } catch (err) {
    console.error('client/data:', err.message);
    res.json({ ok: true, data: session.clientData, name: session.clientName });
  }
});

/* ========================
   POST /api/contact
   ======================== */
app.post('/api/contact', async (req, res) => {
  if (!contactLimiter.take(clientKey(req.ip))) {
    return res.status(429).json({ ok: false, error: 'נשלחו פניות רבות מדי. נסי שוב בעוד דקה.' });
  }
  const { fields, error } = cleanInquiryFields(req.body);
  if (error) return res.status(400).json({ ok: false, error: `כל שדה מוגבל ל-${MAX_FIELD_CHARS} תווים` });
  const { name, phone, email, topic, message } = fields;
  if (!name || !phone) return res.status(400).json({ ok: false, error: 'שם וטלפון הם שדות חובה' });

  try {
    await inquiryStore.add(fields);
  } catch (err) {
    console.error('contact: saving inquiry failed:', err.message);
    return res.status(500).json({ ok: false, error: 'שגיאה בשמירת הפנייה. נסי שוב.' });
  }

  const topicLabels = {
    pension: 'קרן פנסיה', gemel: 'קופת גמל',
    'bituach-menahalim': 'ביטוח מנהלים', hishtalmut: 'קרן השתלמות',
    'insurance-life': 'ביטוח חיים', 'insurance-health': 'ביטוח בריאות',
    risk: 'ניהול סיכונים', other: 'אחר'
  };
  const waText = encodeURIComponent(
    `שלום קרן!\nפנייה חדשה מהאתר:\nשם: ${name}\nטלפון: ${phone}\n` +
    (email   ? `אימייל: ${email}\n` : '') +
    (topic   ? `נושא: ${topicLabels[topic] || topic}\n` : '') +
    (message ? `הודעה: ${message}` : '')
  );
  res.json({ ok: true, waUrl: `https://wa.me/${WA_NUMBER}?text=${waText}` });
});

// Leads contain customers' personal details: admin only (same token as Ofek).
app.get('/api/inquiries', (req, res) => {
  if (!process.env.OFEK_ADMIN_TOKEN) return res.status(503).json({ ok: false, error: 'OFEK_ADMIN_TOKEN לא מוגדר' });
  if (!ofekAuthorized(req)) return res.status(401).json({ ok: false, error: 'לא מורשה' });
  res.json(inquiryStore.list());
});

/* ========================
   MIA – AI CUSTOMER SERVICE AGENT
   Chat page: /mia.html | Generic webhook + WhatsApp channel
   ======================== */
// Web chat session ids are bearer tokens minted here; the store is keyed by
// their hash so the table never holds a usable token.
const WEB_SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const webThreadKey = (sessionId) => crypto.createHash('sha256').update(sessionId).digest('hex');

async function resolveWebSession(given) {
  if (typeof given === 'string' && WEB_SESSION_ID.test(given)) {
    const threadKey = webThreadKey(given);
    if ((await webChatStore.getHistory(threadKey)).length > 0) return { sessionId: given, threadKey };
  }
  const sessionId = crypto.randomBytes(32).toString('base64url');
  return { sessionId, threadKey: webThreadKey(sessionId) };
}

const NEW_SESSION_WINDOW_MS   = 10 * 60 * 1000;
const MAX_NEW_SESSIONS_PER_IP = 32;
const MAX_TRACKED_PEERS       = 4096;
const newSessionsByPeer = new Map(); // peer -> { start, ids: Set<sessionId> } (oldest window first)

// TRUST_PROXY_HOPS (set near the top) decides whether req.ip honours X-Forwarded-For.

// One IPv6 /64 is one peer: a single host usually controls the whole prefix.
function peerKey(req) {
  let addr = req.ip || req.socket.remoteAddress || '';
  if (addr.startsWith('::ffff:') && net.isIPv4(addr.slice(7))) addr = addr.slice(7);
  if (!net.isIPv6(addr)) return addr;
  const [head, tail = ''] = addr.split('%')[0].split('::');
  const left  = head ? head.split(':') : [];
  const right = addr.includes('::') && tail ? tail.split(':') : [];
  const groups = left.concat(Array(8 - left.length - right.length).fill('0'), right);
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

// Synchronous check-and-reserve: parallel requests cannot all pass the check.
function allowSession(peer, sessionId) {
  const now = Date.now();
  let entry = newSessionsByPeer.get(peer);
  if (!entry || now - entry.start >= NEW_SESSION_WINDOW_MS) {
    entry = { start: now, ids: new Set() };
    newSessionsByPeer.delete(peer);
    newSessionsByPeer.set(peer, entry);
    while (newSessionsByPeer.size > MAX_TRACKED_PEERS) {
      newSessionsByPeer.delete(newSessionsByPeer.keys().next().value);
    }
  }
  if (entry.ids.has(sessionId)) return true;
  if (entry.ids.size >= MAX_NEW_SESSIONS_PER_IP) return false;
  entry.ids.add(sessionId);
  return true;
}

app.post('/webhook', async (req, res) => {
  try {
    const message = req.body && req.body.message;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: "Missing 'message' (string) in request body." });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return res.status(400).json({ error: `'message' is longer than ${MAX_MESSAGE_CHARS} characters.` });
    }
    const requested = req.body.sessionId;
    if (requested !== undefined && requested !== null && requested !== '' &&
        (typeof requested !== 'string' || requested.length > MAX_SESSION_ID_CHARS)) {
      return res.status(400).json({ error: `'sessionId' must be a string of at most ${MAX_SESSION_ID_CHARS} characters.` });
    }
    const { sessionId, threadKey } = await resolveWebSession(requested);

    if (!allowSession(peerKey(req), threadKey)) {
      return res.status(429).json({ error: 'Too many new conversations. Please try again later.' });
    }

    const reply = await generateReply(webChatStore, threadKey, message, { clientKey: socketClientKey(req) });
    res.json({ reply, sessionId });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      res.set('Retry-After', String(err.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many messages. Please try again later.' });
    }
    if (err instanceof MessageTooLongError) {
      return res.status(413).json({ error: `Message is longer than ${err.limit} characters.` });
    }
    console.error('Unexpected error in /webhook:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

registerWhatsApp(app, miaStore);

/* ========================
   OFEK AI 4.0 – INVESTMENT RESEARCH (internal, token-protected)
   ======================== */
const ofekLedger = createLedger();
// one feed instance, so a preview and its approval see the same data
const ofekEditionFeed = createEditionFeed({ ledger: ofekLedger, loadBaseline: ofekTrackService.loadBaseline, loadFunds: ofekTrackService.loadFunds });
// read-only feed for the public weekly edition (own token; approved data only)
app.use('/api/ofek-feed', createEditionFeedRouter({ editionFeed: ofekEditionFeed }));
// daily market-move alerts, recorded on the internal Ofek page (Phoenix general policy track shown as well)
const ofekMarketAlerts = createMarketAlerts({
  ledger: ofekLedger,
  loadBaseline: ofekTrackService.loadBaseline,
  extraTracks: () => {
    try { return [{ label: 'הפניקס – מסלול השקעה כללי (פוליסות)', betas: ofekTrackService.resolveModel({ fundId: 50, dataset: 'insurance' }).model.betas }]; } catch { return []; }
  },
});
app.use('/api/ofek', createOfekRouter({ ledger: ofekLedger, editionFeed: ofekEditionFeed, marketAlerts: ofekMarketAlerts }));

// Every morning Monday to Saturday from 07:25 Israel time, once a day: check the last
// trading day and record an alert when the move is large enough to show in clients' balances.
let lastMarketCheck = null;
async function dailyMarketCheck(now = new Date()) {
  if (!process.env.OFEK_ADMIN_TOKEN || !indexSourceEnabled()) return;
  const today = israelDate(now);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  if (get('weekday') === 'Sun' || minutes < 7 * 60 + 25 || lastMarketCheck === today) return;
  lastMarketCheck = today;
  try {
    const r = await ofekMarketAlerts.run({});
    console.log(`ofek market check ${today}: ${r.alert ? (r.recorded ? 'alert recorded' : 'alert already recorded') : 'no alert'} (trading day ${r.tradeDate}, general ${r.generalEffect}%)`);
  } catch (err) {
    lastMarketCheck = null; // try again on the next tick
    console.error('ofek market check failed:', err.message);
  }
}
setInterval(() => { dailyMarketCheck().catch(() => {}); }, 15 * 60 * 1000);

app.get('/health', (req, res) => res.json({
  status: 'ok',
  mia: { claudeEnabled, model: MIA_MODEL, store: miaStore.kind, whatsapp: whatsappConfigured },
  ofek: { enabled: !!process.env.OFEK_ADMIN_TOKEN, ledger: ofekLedger.kind },
}));
// Website routes (SPA): always serve the React app's index.html
const spaRoutes = ['/', '/index.html', '/funds', '/funds/*', '/compare', '/articles', '/articles/*', '/contact'];
app.get(spaRoutes, (req, res) => {
  if (!hasCompareApp) return res.status(503).send('האתר בבנייה – compare-app/dist חסר. הריצו npm run build.');
  res.sendFile(COMPARE_INDEX);
});

/* ========================
   CLEANUP EXPIRED RECORDS (every 5 min)
   ======================== */
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpStore)     if (now > v.expires) otpStore.delete(k);
  for (const [k, v] of sessionStore) if (now > v.expires) sessionStore.delete(k);
  for (const k of failMap.keys())    recentFailures(k);
  for (const [k, v] of newSessionsByPeer) if (now - v.start >= NEW_SESSION_WINDOW_MS) newSessionsByPeer.delete(k);
  contactLimiter.sweep(now);
  pruneAttempts(rateMap, now);
  pruneAttempts(sourceRateMap, now);
  globalOtpRequests = liveAttempts(globalOtpRequests, now);
}, 5 * 60 * 1000);

/* ========================
   SCHEDULED WHATSAPP DISPATCHER (Keren CRM)
   Pings the Base44 dispatchScheduledMessages function on an interval so that
   scheduled client messages ("send X to a client at 08:00") fire on time.
   Configure via env:
     KEREN_DISPATCH_URL           https://keren-wealth-flow.base44.app/functions/dispatchScheduledMessages
     KEREN_DISPATCH_TOKEN         same value as the Base44 SIGNNOW_HOOK_TOKEN (or DISPATCH_TOKEN) secret
     KEREN_DISPATCH_INTERVAL_SEC  optional, default 120
   When unset, scheduled messages still flush opportunistically on WhatsApp activity,
   but not at an exact time.
   ======================== */
const DISPATCH_URL      = process.env.KEREN_DISPATCH_URL;
const DISPATCH_TOKEN    = process.env.KEREN_DISPATCH_TOKEN;
const DISPATCH_EVERY_MS = (parseInt(process.env.KEREN_DISPATCH_INTERVAL_SEC) || 120) * 1000;
if (DISPATCH_URL && DISPATCH_TOKEN) {
  const pingDispatch = async () => {
    try {
      const sep = DISPATCH_URL.includes('?') ? '&' : '?';
      const res = await fetch(`${DISPATCH_URL}${sep}token=${encodeURIComponent(DISPATCH_TOKEN)}`);
      if (!res.ok) console.warn(`Scheduled dispatch ping returned ${res.status}`);
    } catch (e) {
      console.warn('Scheduled dispatch ping failed:', e.message);
    }
  };
  setInterval(pingDispatch, DISPATCH_EVERY_MS);
  console.log(`Scheduled WhatsApp dispatcher active – pinging every ${DISPATCH_EVERY_MS / 1000}s`);
} else {
  console.warn('⚠  KEREN_DISPATCH_URL / KEREN_DISPATCH_TOKEN not set – scheduled WhatsApp messages will only flush on WhatsApp activity');
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  if (!process.env.ROETO_API_URL) {
    console.warn(otpDemoMode()
      ? '⚠  ROETO_API_URL not set – client login in demo mode (codes go to DEV_TEST_PHONE)'
      : '⚠  ROETO_API_URL not set – client login disabled (set OTP_DEMO_MODE=true and DEV_TEST_PHONE for local demo)');
  }
  if (!twilioClient)              console.warn('⚠  Twilio not configured – OTP codes printed to console');
  console.log(
    `Mia: Claude ${claudeEnabled ? 'enabled' : 'disabled (rule-based fallback)'} | ` +
    `model: ${MIA_MODEL} | store: ${miaStore.kind} | ` +
    `whatsapp: ${whatsappConfigured ? 'configured' : 'not configured'}`
  );
});

// Graceful shutdown so Mia's DB connections close cleanly.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(async () => {
      await miaStore.close();
      await ofekLedger.close();
      process.exit(0);
    });
  });
}
