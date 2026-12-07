require('dotenv').config();

function requiredEnv(name) {
  const val = process.env[name];
  if (!val || !val.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

const RMQ_HOSTS = requiredEnv('RMQ_HOSTS').split(',').map((h) => h.trim()).filter(Boolean);
const RMQ_PORT = process.env.RMQ_PORT || '5672';
const RMQ_USER = requiredEnv('RMQ_USER');
const RMQ_PASSWORD = requiredEnv('RMQ_PASSWORD');
const RMQ_VHOST = process.env.RMQ_VHOST || 'messenger';

const express = require('express');
const rateLimit = require('express-rate-limit');
const amqp = require('amqplib');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const app = express();
const PORT = Number(process.env.PORT) || 7812;

function getRmqUrls() {
  if (process.env.RMQ_URLS) {
    return process.env.RMQ_URLS.split(',').map((u) => u.trim()).filter(Boolean);
  }
  const user = encodeURIComponent(RMQ_USER);
  const pass = encodeURIComponent(RMQ_PASSWORD);
  const vhost = encodeURIComponent(RMQ_VHOST);
  return RMQ_HOSTS.map((host) => `amqp://${user}:${pass}@${host}:${RMQ_PORT}/${vhost}`);
}

const RMQ_URLS = getRmqUrls();
const LOG_QUEUE = 'q_central_logging';
const AUTH_QUEUE = 'q_auth_requests';
const QUORUM_QUEUE_OPTS = { durable: true, arguments: { 'x-queue-type': 'quorum' } };
const RPC_TIMEOUT_MS = 8000;
const COOKIE_NAME = 'fs_session';

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers on all responses 
// inline scripts/styles allowed for current static HTML pages
app.use((req, res, next) => {
  res.setHeader('X-Served-By', os.hostname());
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  next();
});

// floods & bad payloads are counted and blocked early
const recentLogAlerts = new Map();
function logRateLimitViolation(req, limiterName) {
  const clientIp = req.ip || 'unknown';
  const key = `${limiterName}:${clientIp}`;
  const now = Date.now();
  const lastLogged = recentLogAlerts.get(key) || 0;
  if (now - lastLogged > 60_000) {
    recentLogAlerts.set(key, now);
    sendCentralizedLog(
      'WARNING',
      `Rate limit exceeded (${limiterName}) from IP ${clientIp} on ${req.method} ${req.originalUrl}`
    );
  }
}

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/raw',
  handler: (req, res) => {
    logRateLimitViolation(req, 'general');
    res.status(429).json({
      success: false,
      error: 'Too many requests, please try again later.'
    });
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    logRateLimitViolation(req, 'auth');
    res.status(429).json({
      success: false,
      error: 'Too many requests, please try again later.'
    });
  }
});

app.use('/api/', generalLimiter);
app.use('/api/login', authLimiter);
app.use('/api/register', authLimiter);

// after rate limiter, body parse
app.use(express.json({ limit: '16kb', strict: true }));
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err instanceof SyntaxError)) {
    return res.status(400).json({
      success: false,
      error: err.type === 'entity.too.large'
        ? 'Request payload is too large.'
        : 'Malformed JSON payload.'
    });
  }
  next(err);
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

process.on('unhandledRejection', (reason) => console.error('[!] Async rejection:', reason));
process.on('uncaughtException', (err) => console.error('[!] Exception:', err.message));

// ---------- Input Validation Helpers ----------
const CONTROL_TEST_RE = /[\x00-\x1F\x7F]/;
const MULTILINE_CONTROL_TEST_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/;
const INT_RE = /^-?\d+$/;

function hasControlChars(value, allowNewlines = false) {
  return (allowNewlines ? MULTILINE_CONTROL_TEST_RE : CONTROL_TEST_RE).test(value);
}

function validateString(raw, max, { required = false, min = 0, allowNewlines = false, trim = true, field = 'input' } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) return { ok: false, error: `${field} is required.` };
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Invalid ${field}.` };
  }
  if (hasControlChars(raw, allowNewlines)) {
    return { ok: false, error: `${field} contains invalid control characters.` };
  }
  const value = trim ? raw.trim() : raw;
  if (required && value.length === 0) {
    return { ok: false, error: `${field} is required.` };
  }
  if (value.length > 0 && value.length < min) {
    return { ok: false, error: `${field} must be at least ${min} characters.` };
  }
  if (value.length > max) {
    return { ok: false, error: `${field} must be at most ${max} characters.` };
  }
  return { ok: true, value };
}

function parseStrictInt(raw, min, max, defaultVal = null, field = 'number') {
  if (raw === undefined || raw === null || raw === '') {
    if (defaultVal !== null) return { ok: true, value: defaultVal };
    return { ok: false, error: `Invalid ${field}.` };
  }
  const text = typeof raw === 'number' ? String(raw) : (typeof raw === 'string' ? raw.trim() : '');
  if (!INT_RE.test(text)) {
    return { ok: false, error: `${field} must be an integer.` };
  }
  const n = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, error: `${field} must be between ${min} and ${max}.` };
  }
  return { ok: true, value: n };
}

function validateHttpsUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'Image URL must be a string.' };
  if (hasControlChars(raw, false)) return { ok: false, error: 'Image URL contains invalid characters.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 255) return { ok: false, error: 'Image URL must be at most 255 characters.' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'Image URL must start with https://.' };
    }
    return parsed.href.length <= 255
      ? { ok: true, value: parsed.href }
      : { ok: false, error: 'Image URL must be at most 255 characters.' };
  } catch {
    return { ok: false, error: 'Invalid image URL format.' };
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

// ---------- RabbitMQ Helpers ----------
let connPromise = null;
function getConnection() {
  if (!connPromise) {
    connPromise = (async () => {
      const candidates = [...RMQ_URLS].sort(() => Math.random() - 0.5);
      let lastErr;
      for (const url of candidates) {
        try {
          const conn = await amqp.connect(url, { timeout: 3000 });
          conn.on('error', (err) => { console.error('[!] RMQ error:', err.message); connPromise = null; });
          conn.on('close', () => { connPromise = null; });
          console.log(`[*] Connected to RabbitMQ node: ${url.replace(/:[^:@]+@/, ':***@')}`);
          return conn;
        } catch (err) {
          lastErr = err;
          console.warn(`[!] RMQ node unreachable (${url.replace(/:[^:@]+@/, ':***@')}): ${err.message}`);
        }
      }
      throw lastErr || new Error('All RabbitMQ cluster nodes are unreachable');
    })().catch((err) => {
      connPromise = null;
      throw err;
    });
  }
  return connPromise;
}

async function rpc(payload) {
  const conn = await getConnection();
  const ch = await conn.createChannel();
  try {
    await ch.assertQueue(AUTH_QUEUE, QUORUM_QUEUE_OPTS);
    const replyQ = await ch.assertQueue('', { exclusive: true, autoDelete: true });
    const correlationId = crypto.randomUUID();

    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Auth service timed out')), RPC_TIMEOUT_MS);
      ch.consume(replyQ.queue, (msg) => {
        if (msg && msg.properties.correlationId === correlationId) {
          clearTimeout(timer);
          resolve(JSON.parse(msg.content.toString()));
        }
      }, { noAck: true }).catch(reject);
    });

    ch.sendToQueue(AUTH_QUEUE, Buffer.from(JSON.stringify(payload)), {
      persistent: true,
      correlationId,
      replyTo: replyQ.queue,
    });
    return await reply;
  } finally {
    setTimeout(() => ch.close().catch(() => { }), 500);
  }
}

async function sendCentralizedLog(level, message) {
  try {
    const conn = await getConnection();
    const ch = await conn.createChannel();
    await ch.assertQueue(LOG_QUEUE, QUORUM_QUEUE_OPTS);
    const payload = { service: 'frontend', level, message, timestamp: new Date().toISOString() };
    ch.sendToQueue(LOG_QUEUE, Buffer.from(JSON.stringify(payload)), { persistent: true });
    setTimeout(() => ch.close().catch(() => { }), 500);
    return { success: true, payload };
  } catch (err) {
    console.error('[!] Failed to publish log:', err.message);
    return { success: false, error: err.message };
  }
}

function parseCookies(header = '') {
  const out = Object.create(null);
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const rawKey = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      const key = decodeURIComponent(rawKey);
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = decodeURIComponent(rawVal);
    } catch {
    }
  }
  return out;
}

const sessionToken = (req) => parseCookies(req.headers.cookie)[COOKIE_NAME];

async function checkSession(req) {
  const token = sessionToken(req);
  if (!token || token.length > 128 || hasControlChars(token, false)) return { state: 'anonymous' };
  try {
    const r = await rpc({ action: 'validate', token });
    if (r.success && r.user) return { state: 'ok', user: r.user };
    if (r.error) {
      console.error(`[!] Session check returned error: "${r.error}". Not redirecting.`);
      return { state: 'unavailable' };
    }
    return { state: 'anonymous' };
  } catch (err) {
    console.error('[!] Session check failed:', err.message);
    return { state: 'unavailable' };
  }
}

function setSessionCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`
  );
}

// ---------- Page Routes ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/landing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/index', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/menu', (req, res) => res.redirect(301, '/index'));
app.get('/menu.html', (req, res) => res.redirect(301, '/index'));
app.get('/search', (req, res) => res.sendFile(path.join(__dirname, 'public', 'search.html')));
app.get('/drink/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'drink.html')));
app.get('/share', (req, res) => res.sendFile(path.join(__dirname, 'public', 'share.html')));

app.get('/settings', async (req, res) => {
  const s = await checkSession(req);
  if (s.state === 'anonymous') return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'public', 'settings.html'));
});

app.get('/login', async (req, res) => {
  const s = await checkSession(req);
  if (s.state === 'ok') return res.redirect('/landing');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/register', async (req, res) => {
  const s = await checkSession(req);
  if (s.state === 'ok') return res.redirect('/landing');
  res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

// ---------- Auth + Account API ----------
app.get('/api/me', async (req, res) => {
  const s = await checkSession(req);
  if (s.state === 'ok') return res.json({ success: true, user: s.user });
  if (s.state === 'unavailable') {
    return res.status(503).json({ success: false, error: 'Session check unavailable.' });
  }
  res.status(401).json({ success: false, error: 'Not logged in.' });
});

app.post('/api/register', async (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Invalid request body.' });
  }
  const u = validateString(req.body.username, 50, { required: true, min: 2, field: 'Username' });
  if (!u.ok) return res.status(400).json({ success: false, error: u.error });

  const e = validateString(req.body.email, 254, { required: true, field: 'Email' });
  if (!e.ok || !EMAIL_RE.test(e.value)) {
    return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
  }

  const p = validateString(req.body.password, 128, { required: true, min: 8, trim: false, field: 'Password' });
  if (!p.ok) return res.status(400).json({ success: false, error: p.error });

  try {
    const r = await rpc({ action: 'register', username: u.value, email: e.value, password: p.value });
    if (!r.success) return res.status(409).json({ success: false, error: r.error || 'Registration failed.' });
    res.json({ success: true, user: r.user });
  } catch (err) {
    console.error('[!] Register failed:', err.message);
    res.status(503).json({ success: false, error: 'Login service is not responding. Please try again.' });
  }
});

app.post('/api/login', async (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Invalid request body.' });
  }
  const u = validateString(req.body.username, 50, { required: true, field: 'Username' });
  if (!u.ok) return res.status(400).json({ success: false, error: u.error });

  const p = validateString(req.body.password, 128, { required: true, trim: false, field: 'Password' });
  if (!p.ok) return res.status(400).json({ success: false, error: p.error });

  try {
    const r = await rpc({ action: 'login', username: u.value, password: p.value });
    if (!r.success || !r.token) {
      return res.status(401).json({ success: false, error: r.error || 'Invalid username or password.' });
    }
    setSessionCookie(res, r.token);
    res.json({ success: true, user: r.user });
  } catch (err) {
    console.error('[!] Login failed:', err.message);
    res.status(503).json({ success: false, error: 'Login service is not responding. Please try again.' });
  }
});

app.post('/api/logout', async (req, res) => {
  const token = sessionToken(req);
  if (token && token.length <= 128 && !hasControlChars(token, false)) {
    try { await rpc({ action: 'logout', token }); } catch { }
  }
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ success: true });
});

app.post('/api/log', async (req, res) => {
  const ALLOWED_LEVELS = new Set(['INFO', 'WARNING', 'ERROR']);
  const lvl = validateString(req.body?.level, 16, { field: 'Level' });
  const msg = validateString(req.body?.message, 500, { field: 'Message' });
  if (!lvl.ok || !msg.ok) {
    return res.status(400).json({ success: false, error: lvl.ok ? msg.error : lvl.error });
  }
  const level = ALLOWED_LEVELS.has(lvl.value.toUpperCase()) ? lvl.value.toUpperCase() : 'INFO';
  res.json(await sendCentralizedLog(level, msg.value || 'Hello World!!!'));
});

// ---------- Drinks / Pantry / Reviews / Account Settings ----------
function proxy(method, routePath, action, build = () => ({})) {
  app[method](routePath, async (req, res) => {
    const built = build(req);
    if (built && built.__error) {
      return res.status(400).json({ success: false, error: built.__error });
    }
    try {
      const r = await rpc({ action, token: sessionToken(req), ...built });
      const status = r.success ? 200
        : r.error === 'not_logged_in' ? 401
        : (r.error === 'database_timeout' || r.error === 'authentication_unavailable') ? 503
        : 400;
      res.status(status).json(r);
    } catch (err) {
      console.error(`[!] ${action} failed:`, err.message);
      res.status(503).json({ success: false, error: 'Service is not responding. Please try again.' });
    }
  });
}

proxy('post', '/api/account/settings', 'update_account', (req) => {
  if (!isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const cur = validateString(req.body.current_password, 128, { required: true, trim: false, field: 'Current password' });
  if (!cur.ok) return { __error: cur.error };
  const nu = validateString(req.body.new_username, 50, { min: 2, field: 'New username' });
  if (!nu.ok) return { __error: nu.error };
  const np = validateString(req.body.new_password, 128, { min: 8, trim: false, field: 'New password' });
  if (!np.ok) return { __error: np.error };
  return { current_password: cur.value, new_username: nu.value, new_password: np.value };
});

proxy('get', '/api/random-drinks', 'drinks_random', (req) => {
  const limit = parseStrictInt(req.query.limit, 1, 24, 6, 'limit');
  if (!limit.ok) return { __error: limit.error };
  return { limit: limit.value, with_image: req.query.with_image === '1' };
});

proxy('get', '/api/suggest/drinks', 'suggest_drinks', (req) => {
  const q = validateString(req.query.q, 60, { field: 'Search query' });
  if (!q.ok) return { __error: q.error };
  return { q: q.value };
});

proxy('get', '/api/suggest/ingredients', 'suggest_ingredients', (req) => {
  const q = validateString(req.query.q, 100, { field: 'Ingredient query' });
  if (!q.ok) return { __error: q.error };
  return { q: q.value };
});

proxy('get', '/api/categories', 'categories');

proxy('get', '/api/drinks', 'drinks_list', (req) => {
  const q = validateString(req.query.q, 60, { field: 'Search query' });
  const category = validateString(req.query.category, 60, { field: 'Category' });
  const tag = validateString(req.query.tag, 30, { field: 'Tag' });
  const limit = parseStrictInt(req.query.limit, 1, 100, 24, 'limit');
  const offset = parseStrictInt(req.query.offset, 0, 10000, 0, 'offset');
  for (const r of [q, category, tag, limit, offset]) {
    if (!r.ok) return { __error: r.error };
  }
  return { q: q.value, category: category.value, tag: tag.value, limit: limit.value, offset: offset.value };
});

proxy('get', '/api/drinks/:id', 'drink_get', (req) => {
  const id = parseStrictInt(req.params.id, 1, 10_000_000, null, 'drink_id');
  if (!id.ok) return { __error: id.error };
  return { drink_id: id.value };
});

proxy('get', '/api/pantry', 'pantry_list');

proxy('post', '/api/pantry', 'pantry_add', (req) => {
  if (!isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const ing = validateString(req.body.ingredient, 100, { required: true, min: 2, field: 'Ingredient' });
  const qty = validateString(req.body.quantity, 40, { field: 'Quantity' });
  if (!ing.ok) return { __error: ing.error };
  if (!qty.ok) return { __error: qty.error };
  return { ingredient: ing.value, quantity: qty.value };
});

proxy('patch', '/api/pantry', 'pantry_update', (req) => {
  if (!isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const ing = validateString(req.body.ingredient, 100, { required: true, min: 2, field: 'Ingredient' });
  const qty = validateString(req.body.quantity, 40, { field: 'Quantity' });
  if (!ing.ok) return { __error: ing.error };
  if (!qty.ok) return { __error: qty.error };
  return { ingredient: ing.value, quantity: qty.value };
});

proxy('delete', '/api/pantry/:ingredient', 'pantry_remove', (req) => {
  const ing = validateString(req.params.ingredient, 100, { required: true, field: 'Ingredient' });
  if (!ing.ok) return { __error: ing.error };
  return { ingredient: ing.value };
});

proxy('post', '/api/match', 'recipes_match', (req) => {
  if (req.body !== undefined && !isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const limit = parseStrictInt(req.body?.limit, 1, 50, 12, 'limit');
  if (!limit.ok) return { __error: limit.error };

  let ingredients;
  if (req.body?.ingredients !== undefined) {
    if (!Array.isArray(req.body.ingredients) || req.body.ingredients.length > 50) {
      return { __error: 'Ingredients must be a list of at most 50 items.' };
    }
    ingredients = [];
    for (const item of req.body.ingredients) {
      const check = validateString(item, 100, { required: true, field: 'Ingredient' });
      if (!check.ok) return { __error: check.error };
      ingredients.push(check.value);
    }
  }
  return { ingredients, limit: limit.value };
});

app.post('/api/recipes', async (req, res) => {
  if (!isPlainObject(req.body)) {
    return res.status(400).json({ success: false, error: 'Invalid request body.' });
  }
  const name = validateString(req.body.name, 100, { required: true, field: 'Recipe name' });
  const category = validateString(req.body.category, 60, { field: 'Category' });
  const glass = validateString(req.body.glass, 60, { field: 'Glassware' });
  const instructions = validateString(req.body.instructions, 2000, { required: true, allowNewlines: true, field: 'Instructions' });
  const thumb = validateHttpsUrl(req.body.thumb_url);

  for (const r of [name, category, glass, instructions, thumb]) {
    if (!r.ok) return res.status(400).json({ success: false, error: r.error });
  }

  if (!Array.isArray(req.body.ingredients) || req.body.ingredients.length < 1 || req.body.ingredients.length > 15) {
    return res.status(400).json({ success: false, error: 'Add 1 to 15 ingredients.' });
  }
  const ingredients = [];
  for (const item of req.body.ingredients) {
    if (!isPlainObject(item)) return res.status(400).json({ success: false, error: 'Invalid ingredient entry.' });
    const ingName = validateString(item.name, 100, { required: true, field: 'Ingredient name' });
    const ingMeasure = validateString(item.measure, 60, { field: 'Ingredient measure' });
    if (!ingName.ok) return res.status(400).json({ success: false, error: ingName.error });
    if (!ingMeasure.ok) return res.status(400).json({ success: false, error: ingMeasure.error });
    ingredients.push({ name: ingName.value, measure: ingMeasure.value });
  }

  try {
    const r = await rpc({
      action: 'recipe_submit',
      token: sessionToken(req),
      name: name.value,
      category: category.value,
      glass: glass.value,
      instructions: instructions.value,
      thumb_url: thumb.value,
      ingredients
    });
    const status = r.success ? 200
      : r.error === 'not_logged_in' ? 401
      : (r.error === 'database_timeout' || r.error === 'authentication_unavailable') ? 503
      : 400;
    res.status(status).json(r);
  } catch (err) {
    console.error('[!] recipe_submit failed:', err.message);
    res.status(503).json({ success: false, error: 'Service is not responding. Please try again.' });
  }
});

proxy('post', '/api/drinks/:id/reviews', 'review_submit', (req) => {
  if (!isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const id = parseStrictInt(req.params.id, 1, 10_000_000, null, 'drink_id');
  const rating = parseStrictInt(req.body.rating, 1, 5, null, 'Rating');
  const comment = validateString(req.body.comment, 1000, { allowNewlines: true, field: 'Comment' });
  for (const r of [id, rating, comment]) {
    if (!r.ok) return { __error: r.error };
  }
  return { drink_id: id.value, rating: rating.value, comment: comment.value };
});

proxy('delete', '/api/drinks/:id/reviews', 'review_delete', (req) => {
  const id = parseStrictInt(req.params.id, 1, 10_000_000, null, 'drink_id');
  if (!id.ok) return { __error: id.error };
  return { drink_id: id.value };
});

app.get('/raw', (req, res) => res.status(200).send('Hello World!!!'));

// ===== Add to fe/server.js, after the /register page route =====
app.get('/dashboard', async (req, res) => {
  const s = await checkSession(req);
  if (s.state !== 'ok') return res.redirect(302, '/login?next=/dashboard');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

const USERNAME_PARAM = (raw) => validateString(raw, 50, { required: true, min: 2, field: 'Username' });

app.get('/profile/:username', (req, res) => {
  if (!USERNAME_PARAM(req.params.username).ok) return res.status(400).send('Invalid username.');
  res.sendFile(path.join(__dirname, 'public', 'profile.html'));
});

// /api/me must now include role. BE-FE's validate reply must carry it (see AuthService.cs note).

app.get('/api/dashboard', async (req, res) => {
  const s = await checkSession(req);
  if (s.state === 'unavailable') return res.status(503).json({ success: false, error: 'Session check unavailable.' });
  if (s.state !== 'ok') return res.status(401).json({ success: false, error: 'not_logged_in' });
  const isAdmin = s.user.role === 'admin';
  try {
    const r = await rpc({ action: isAdmin ? 'admin_dashboard' : 'user_drinks', token: sessionToken(req) });
    if (!r.success) return res.status(r.error === 'forbidden' ? 403 : 400).json(r);
    res.json({ success: true, role: isAdmin ? 'admin' : 'user', username: s.user.username,
               ...(isAdmin ? { users: r.users || [] } : { drinks: r.drinks || [] }) });
  } catch (err) {
    console.error('[!] dashboard failed:', err.message);
    res.status(503).json({ success: false, error: 'Service is not responding. Please try again.' });
  }
});

app.get('/api/profile/:username', async (req, res) => {
  const u = USERNAME_PARAM(req.params.username);
  if (!u.ok) return res.status(400).json({ success: false, error: u.error });
  try {
    const r = await rpc({ action: 'user_drinks', username: u.value });
    if (!r.success) return res.status(400).json(r);
    res.json({ success: true, username: u.value, drinks: r.drinks || [] });
  } catch (err) {
    res.status(503).json({ success: false, error: 'Service is not responding. Please try again.' });
  }
});

function recipeBody(req) {
  if (!isPlainObject(req.body)) return { __error: 'Invalid request body.' };
  const name = validateString(req.body.name, 100, { required: true, field: 'Recipe name' });
  const category = validateString(req.body.category, 60, { field: 'Category' });
  const glass = validateString(req.body.glass, 60, { field: 'Glassware' });
  const instructions = validateString(req.body.instructions, 2000, { required: true, allowNewlines: true, field: 'Instructions' });
  const thumb = validateHttpsUrl(req.body.thumb_url);
  for (const r of [name, category, glass, instructions, thumb]) if (!r.ok) return { __error: r.error };
  const raw = req.body.ingredients;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 15) return { __error: 'Add 1 to 15 ingredients.' };
  const ingredients = [];
  for (const i of raw) {
    if (!isPlainObject(i)) return { __error: 'Invalid ingredient entry.' };
    const n = validateString(i.name, 100, { required: true, field: 'Ingredient name' });
    const m = validateString(i.measure, 60, { field: 'Ingredient measure' });
    if (!n.ok) return { __error: n.error };
    if (!m.ok) return { __error: m.error };
    ingredients.push({ name: n.value, measure: m.value });
  }
  return { name: name.value, category: category.value, glass: glass.value,
           instructions: instructions.value, thumb_url: thumb.value, ingredients };
}
const idParam = (req) => parseStrictInt(req.params.id, 1, 10_000_000, null, 'drink_id');

proxy('put', '/api/recipes/:id', 'recipe_update', (req) => {
  const id = idParam(req); if (!id.ok) return { __error: id.error };
  const b = recipeBody(req); if (b.__error) return b;
  return { drink_id: id.value, ...b };
});
proxy('delete', '/api/recipes/:id', 'recipe_delete', (req) => {
  const id = idParam(req); if (!id.ok) return { __error: id.error };
  return { drink_id: id.value };
});

// Needs a custom handler so 403 maps correctly and the cookie can be cleared on self-delete.
async function deleteAccountRoute(req, res, targetRaw) {
  const t = USERNAME_PARAM(targetRaw);
  if (!t.ok) return res.status(400).json({ success: false, error: t.error });
  try {
    const r = await rpc({ action: 'account_delete', token: sessionToken(req), target_username: t.value });
    const status = r.success ? 200 : r.error === 'not_logged_in' ? 401 : r.error === 'forbidden' ? 403 : 400;
    if (r.success && r.deleted_self === true) {
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    }
    res.status(status).json(r);
  } catch (err) {
    res.status(503).json({ success: false, error: 'Service is not responding. Please try again.' });
  }
}
app.delete('/api/account', async (req, res) => {
  if (!isPlainObject(req.body)) return res.status(400).json({ success: false, error: 'Invalid request body.' });
  const s = await checkSession(req);
  if (s.state !== 'ok') return res.status(401).json({ success: false, error: 'not_logged_in' });
  // Self-delete only: the confirmation must equal the session's own username.
  if (req.body.confirm_username !== s.user.username) return res.status(400).json({ success: false, error: 'Username does not match.' });
  deleteAccountRoute(req, res, req.body.confirm_username);
});
app.delete('/api/admin/users/:username', (req, res) => deleteAccountRoute(req, res, req.params.username));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[*] FrontEnd service running on http://0.0.0.0:${PORT}`);
  sendCentralizedLog('INFO', `FrontEnd service booted successfully on port ${PORT}`);
});