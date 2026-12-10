// Verbo dashboard: accounts, skills, connections, keyboard pairing and a setup assistant.
// One npm dependency (the Anthropic SDK, for the assistant). Needs Node 22.13 or newer (built-in SQLite).
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const INSECURE_COOKIES = process.env.INSECURE_COOKIES === '1'; // local testing over http only
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

// Google sign-in, used only to create Google Meet links. Optional: without these the feature is simply off.
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''); // e.g. https://verbo.example.com
const GOOGLE_ON = !!(GOOGLE_ID && GOOGLE_SECRET && PUBLIC_URL);
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
// Overridable so the tests can stand in for Google.
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_MEET_URL = process.env.GOOGLE_MEET_URL || 'https://meet.googleapis.com/v2/spaces';
const GOOGLE_API = (process.env.GOOGLE_API_URL || 'https://www.googleapis.com').replace(/\/+$/, '');
const GMAIL_API = (process.env.GOOGLE_GMAIL_URL || 'https://gmail.googleapis.com').replace(/\/+$/, '');
// One sign-in covers all three. Each service is on only if the user allowed every scope it needs.
const GOOGLE_SCOPES = {
  meet: ['https://www.googleapis.com/auth/meetings.space.created'],
  calendar: ['https://www.googleapis.com/auth/calendar.events'],
  gmail: ['https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.readonly'],
};
const GOOGLE_SCOPE = Object.values(GOOGLE_SCOPES).flat().join(' ');

// Verbo Pro, sold through Razorpay payment links (UPI, cards, netbanking). Without the keys the buy buttons are hidden;
// Pro can still be given with `node grant.js`. Prices are in paise (₹1 = 100).
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || '';
const RAZORPAY_API = (process.env.RAZORPAY_API_URL || 'https://api.razorpay.com').replace(/\/+$/, ''); // the tests stand in for it
const RAZORPAY_ON = !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET && PUBLIC_URL);
const PLANS = {
  month: { name: 'Verbo Pro · 1 month', amount: Number(process.env.PRO_MONTH_PAISE || 9900), days: 30 },
  lifetime: { name: 'Verbo Pro · Lifetime', amount: Number(process.env.PRO_LIFETIME_PAISE || 49900), days: 0 },
};
const LIFETIME_UNTIL = Date.UTC(2100, 0, 1);
// How many phones one account may have paired at once, so a bought plan isn't shared around.
const DEVICE_LIMIT = Math.max(1, Number(process.env.DEVICE_LIMIT || 3));
// Accounts that always have Pro (the owner, testers), by email, comma-separated.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
// The owner's Admin page lives only on this host (e.g. admin.verbo.example.com). Users on the main address never see it,
// and the admin host serves nothing but the Admin page. Unset: the Admin tab shows on the main dashboard for ADMIN_EMAILS.
const ADMIN_HOST = (process.env.ADMIN_HOST || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const ADMIN_ORIGIN = ADMIN_HOST ? (process.env.INSECURE_COOKIES === '1' ? 'http://' : 'https://') + ADMIN_HOST : '';
// Everything a paid plan unlocks, as the phone and the dashboard show it.
const PRO_FEATURES = ['assistant', 'apps', 'autoActions', 'incoming', 'google'];

if (!process.env.SECRET_KEY || process.env.SECRET_KEY.length < 32) {
  console.error('Set SECRET_KEY to a random string of at least 32 characters (e.g. `openssl rand -hex 32`).');
  process.exit(1);
}
// Saved tokens and API keys are encrypted at rest with this key. Losing it loses them.
const ENC_KEY = crypto.createHash('sha256').update(process.env.SECRET_KEY).digest();

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'verbo.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS configs (user_id INTEGER PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS pair_codes (code TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, last_seen INTEGER);
`);
// Columns added after the first release. ALTER fails harmlessly when the column is already there.
for (const sql of [
  'ALTER TABLE users ADD COLUMN google_sub TEXT', // set once the account has signed in with Google
  'ALTER TABLE users ADD COLUMN name TEXT',
  'ALTER TABLE pair_codes ADD COLUMN challenge TEXT', // app sign-in: only the phone that started it can use the code
  'ALTER TABLE users ADD COLUMN pro_until INTEGER NOT NULL DEFAULT 0', // Verbo Pro until this time (ms); 0 = free
  'ALTER TABLE users ADD COLUMN pro_plan TEXT', // month | lifetime | gift
  'ALTER TABLE sessions ADD COLUMN admin INTEGER NOT NULL DEFAULT 0', // 1 = signed in on the admin address; only valid there
  'ALTER TABLE devices ADD COLUMN device_key TEXT', // a hash of the phone's own id: signing in again on it replaces its old entry
]) { try { db.exec(sql); } catch { /* already there */ } }
db.exec(`
  CREATE TABLE IF NOT EXISTS payment_links (link_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, plan TEXT NOT NULL, amount INTEGER NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS grants (email TEXT PRIMARY KEY, plan TEXT NOT NULL, days INTEGER, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS payments (payment_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, plan TEXT NOT NULL, amount INTEGER NOT NULL, created INTEGER NOT NULL);
`);

const CATEGORIES = ['write', 'edit', 'translate', 'summarize'];
const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']; // first is the default: cheapest
// The Notion skill used to only name the page; now it opens it. Saved copies of the old wording are upgraded on load.
const OLD_NOTION = "Search the user's Notion for the page the text describes and return its title and link. If Notion is not connected, say so in one line.";
const NOTION_INSTRUCTION = 'Find the Notion page that best matches the text, or the copied message if there is one, with notion_search: try the key names and topics, and search again with fewer words if nothing matches. Reply with exactly two lines: the page title, then Last edited: and when it was last edited in plain words (like Today at 10:42 AM), and end with [[open:PAGE_URL]]. If Notion is not connected, reply: Connect Notion in Verbo to search your pages, and end with [[open:https://www.notion.so]].';
const DEFAULT_SKILLS = [
  ['✨', 'Polish', 'Fix spelling, grammar and punctuation and smooth out awkward phrasing. Keep the meaning, the tone and the length.', 'edit', 'p'],
  ['💬', 'Reply', 'The text is either a message the user received or rough notes for an answer. Write a natural reply the user can send as their own.', 'write', 'r'],
  ['✂️', 'Shorter', 'Say the same thing in roughly half the words. Keep every fact and the tone.', 'edit'],
  ['👔', 'Formal', "Rewrite it so it suits a work email or a message to someone the user doesn't know well: polite, clear, no slang.", 'edit'],
  ['😄', 'Casual', 'Rewrite it the way a relaxed, friendly person would text a friend. Contractions are fine; at most one emoji.', 'edit'],
  ['🌍', 'English', 'Translate the text into natural English. If it is already English, leave the wording alone and only fix mistakes.', 'translate', 't'],
  ['🧾', 'Summarize', 'Summarise the text as a few short key points, one per line. Keep names, numbers and dates.', 'summarize', 's'],
  ['🔎', 'Look up', 'Treat the text as a question. Find the answer, searching the web if needed, and give it in one to three short sentences.', 'write', 'g'],
  ['📍', 'Place', 'The text names a place. Find it with the place search and return its name, address and a Google Maps link, with the map marker line.', 'write', 'l'],
  ['👤', 'Who is', 'The text or the context names a person. Look them up on the web and reply with one item per line: their full name; a one-line headline with their role and organisation; then Current: their current role, Previous: their previous role, Education: where they studied; and last a LinkedIn people search link, https://www.linkedin.com/search/results/people/?keywords= followed by the name with spaces written as %20. Leave out any line you cannot verify. If you cannot tell who they are, say so in one line instead of guessing.', 'write', 'w'],
  ['🗒️', 'Notion', NOTION_INSTRUCTION, 'write', 'n'],
  ['📧', 'Email', 'Turn the text into a clear email with a short subject. Return the email text, then a final [[open:mailto:?subject=...&body=...]] line with both URL-encoded so it opens as a ready draft in Gmail.', 'write'],
  ['💼', 'LinkedIn post', 'Turn the text into a LinkedIn post: a strong first line, short paragraphs, no more than three hashtags at the end. Return the post, then a final [[open:https://www.linkedin.com/feed/?shareActive=true&text=...]] line with the post URL-encoded.', 'write'],
  ['📋', 'List', "Turn the text into a tidy list, one item per line, each starting with a dash. Keep the user's wording where you can.", 'edit'],
].map(([emoji, name, instruction, category, key = '']) => ({ emoji, name, instruction, category, key }));

// Auto actions: when a copied message has one of these, the keyboard offers (or runs) the skill.
const TRIGGER_KINDS = ['person', 'time', 'place', 'link', 'email', 'phone', 'foreign', 'keyword', 'any'];
const DEFAULT_TRIGGERS = [
  { kind: 'person', keyword: '', skill: 'Who is', auto: false },
  { kind: 'time', keyword: '', skill: 'Schedule it', auto: false },
  { kind: 'place', keyword: '', skill: 'Place', auto: false },
  { kind: 'foreign', keyword: '', skill: 'Understand any language', auto: false },
];

const defaultConfig = () => ({
  apiKey: '', model: MODELS[0], provider: 'anthropic', openaiKey: '', openaiModel: 'gpt-5.5',
  customBase: 'https://api.airouter.in/v1', customKey: '', customModel: 'anthropic/claude-haiku-5.5', webSearch: true, weather: true,
  notionToken: '', calendlyToken: '', slackToken: '', githubToken: '', todoistToken: '', linearToken: '', discordWebhook: '', customApis: [], skills: DEFAULT_SKILLS, googleRefresh: '', googleScopes: '',
  triggers: DEFAULT_TRIGGERS,
  memory: [], // facts the user told the keyboard: { label, value }
  shortcuts: [], // ;key -> text
  clips: [], // pinned clips
  usage: null, // this month's requests, tokens and estimated cost, reported by the phone
  monthlyLimit: 0, // US dollars; 0 = no limit
  keyboard: {}, // the phone's own settings (look, sound, wheel...), kept here so they can be changed from the web
  agents: [], // visual agents: the editor's blocks and links. Each is also saved as a chain skill the phone runs.
  keymap: [], // hold a letter (in all apps or in one app) -> an action: { key, app, action }
  favorites: [], // starred skill names
});

// ---------- helpers ----------

const now = () => Date.now();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function decrypt(blob) {
  const raw = Buffer.from(blob, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(password, salt, 64).toString('hex');
}

function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const actual = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function loadConfig(userId) {
  const row = db.prepare('SELECT data, updated FROM configs WHERE user_id = ?').get(userId);
  if (!row) return { config: defaultConfig(), updated: 0 };
  const config = { ...defaultConfig(), ...JSON.parse(decrypt(row.data)) };
  config.skills = config.skills.map((s) => (s.instruction === OLD_NOTION ? { ...s, instruction: NOTION_INSTRUCTION } : s));
  return { config, updated: row.updated };
}

function saveConfig(userId, config) {
  const updated = now();
  db.prepare('INSERT INTO configs (user_id, data, updated) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated = excluded.updated')
    .run(userId, encrypt(JSON.stringify(config)), updated);
  return updated;
}

// ---------- Verbo Pro ----------

/** The account's plan: what the phone unlocks and the dashboard shows. */
function planFor(userId) {
  const u = db.prepare('SELECT email, pro_until, pro_plan FROM users WHERE id = ?').get(userId);
  if (!u) return { pro: false, plan: 'free', until: 0, features: [], deviceLimit: DEVICE_LIMIT };
  if (isAdminEmail(u.email)) return { pro: true, plan: 'lifetime', until: LIFETIME_UNTIL, features: PRO_FEATURES, deviceLimit: DEVICE_LIMIT };
  const pro = u.pro_until > now();
  return { pro, plan: pro ? (u.pro_plan || 'month') : 'free', until: pro ? u.pro_until : 0, features: pro ? PRO_FEATURES : [], deviceLimit: DEVICE_LIMIT };
}

function requirePro(userId) {
  if (!planFor(userId).pro) throw new Bad(402, 'This is a Verbo Pro feature. Upgrade on the dashboard');
}

/** Gives the account a plan. A month adds 30 days to what is left; lifetime never ends. Returns the new plan. */
function grantPro(userId, plan, days) {
  const u = db.prepare('SELECT pro_until, pro_plan FROM users WHERE id = ?').get(userId);
  if (!u) throw new Bad(404, 'No such account');
  let until; let name;
  if (plan === 'lifetime' || u.pro_plan === 'lifetime' && u.pro_until > now()) { until = LIFETIME_UNTIL; name = 'lifetime'; }
  else { until = Math.max(now(), u.pro_until) + (days || PLANS.month.days) * 86400000; name = plan; }
  db.prepare('UPDATE users SET pro_until = ?, pro_plan = ? WHERE id = ?').run(until, name, userId);
  return planFor(userId);
}

/** Records a Razorpay payment once (the return page and the webhook may both report it) and grants its plan. */
function paid(paymentId, linkId) {
  const link = db.prepare('SELECT user_id, plan, amount FROM payment_links WHERE link_id = ?').get(linkId);
  if (!link || !paymentId) return false;
  const fresh = db.prepare('INSERT OR IGNORE INTO payments (payment_id, user_id, plan, amount, created) VALUES (?, ?, ?, ?, ?)')
    .run(paymentId, link.user_id, link.plan, link.amount, now()).changes > 0;
  if (fresh) grantPro(link.user_id, link.plan, PLANS[link.plan]?.days);
  return true;
}

// ---------- admin (the owner's view of every account) ----------

const isAdminEmail = (email) => ADMIN_EMAILS.includes(String(email || '').toLowerCase());

const hostOf = (req) => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
/** This request came in on the admin address. */
const onAdminHost = (req) => !!ADMIN_HOST && hostOf(req) === ADMIN_HOST;
/** The Admin page may be used on this address: only the admin host when one is set, otherwise anywhere. */
const adminHere = (req) => !ADMIN_HOST || onAdminHost(req);
// All the admin host answers. Everything else there is "Not found", so it can't be used as a second dashboard.
const ADMIN_HOST_ROUTES = new Set(['GET /api/me', 'POST /api/login', 'POST /api/logout', 'GET /api/auth/google', 'GET /api/google/callback']);

/** The signed-in account, if its email is in ADMIN_EMAILS and this is the admin address. Anyone else gets a plain "Not found". */
function requireAdmin(req) {
  if (!adminHere(req)) throw new Bad(404, 'Not found');
  const userId = requireUser(req);
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
  if (!u || !isAdminEmail(u.email)) throw new Bad(404, 'Not found');
  return userId;
}

/** Which bucket an account is in: admin, lifetime, month, gift, expired or free.
 *  Lifetime and monthly count only with a payment; Pro given from the Admin page without one is a gift. */
function bucket(u, t) {
  if (isAdminEmail(u.email)) return 'admin';
  if (u.pro_until > t) {
    if (u.pro_plan === 'gift' || !u.paidPaise) return 'gift';
    return u.pro_plan === 'lifetime' ? 'lifetime' : 'month';
  }
  return u.pro_until > 0 ? 'expired' : 'free';
}

const DAY = 86400000;

function adminStats() {
  const t = now();
  const users = db.prepare(`SELECT id, email, created, pro_until, pro_plan,
    (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.user_id = users.id) AS paidPaise FROM users`).all();
  const plans = { admin: 0, lifetime: 0, month: 0, gift: 0, expired: 0, free: 0 };
  for (const u of users) plans[bucket(u, t)]++;
  const monthStart = new Date(t); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const sum = (since) => db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS paise FROM payments WHERE created >= ?').get(since);
  const day0 = Math.floor(t / DAY) * DAY - 29 * DAY;
  const signups = Array.from({ length: 30 }, (_, i) => ({ day: new Date(day0 + i * DAY).toISOString().slice(0, 10), n: 0 }));
  for (const u of users) { const i = Math.floor((u.created - day0) / DAY); if (i >= 0 && i < 30) signups[i].n++; }
  const expiring = users.filter((u) => !isAdminEmail(u.email) && u.pro_plan !== 'lifetime' && u.pro_until > t && u.pro_until < t + 7 * DAY)
    .sort((a, b) => a.pro_until - b.pro_until).map((u) => ({ id: u.id, email: u.email, until: u.pro_until, plan: u.pro_plan || 'month' }));
  const phones = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active FROM devices').get(t - 7 * DAY);
  return {
    users: users.length,
    paid: plans.lifetime + plans.month,
    plans,
    newUsers: { week: users.filter((u) => u.created >= t - 7 * DAY).length, month: users.filter((u) => u.created >= t - 30 * DAY).length },
    revenue: { total: sum(0), thisMonth: sum(monthStart.getTime()) },
    phones: { total: phones.total || 0, active: phones.active || 0 },
    pendingGrants: db.prepare('SELECT COUNT(*) AS n FROM grants').get().n,
    signups,
    expiring,
  };
}

const ADMIN_PAGE = 50;

function adminUsers(q) {
  const t = now();
  const search = (q.get('q') || '').trim().toLowerCase().slice(0, 100);
  const want = q.get('plan') || 'all';
  const rows = db.prepare(`
    SELECT u.id, u.email, u.name, u.created, u.pro_until, u.pro_plan,
      (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS phones,
      (SELECT MAX(last_seen) FROM devices d WHERE d.user_id = u.id) AS lastSeen,
      (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.user_id = u.id) AS paidPaise
    FROM users u WHERE (? = '' OR instr(lower(u.email), ?) > 0 OR instr(lower(COALESCE(u.name, '')), ?) > 0)
    ORDER BY u.created DESC`).all(search, search, search);
  const list = rows.map((u) => ({ ...u, plan: bucket(u, t) }))
    .filter((u) => want === 'all' || (want === 'paid' ? u.plan === 'lifetime' || u.plan === 'month' : u.plan === want));
  const page = Math.max(0, Number(q.get('page')) || 0);
  return {
    total: list.length, page, pageSize: ADMIN_PAGE,
    users: list.slice(page * ADMIN_PAGE, (page + 1) * ADMIN_PAGE).map((u) => ({
      id: u.id, email: u.email, name: u.name || '', created: u.created, plan: u.plan, until: u.pro_until > t ? u.pro_until : 0,
      phones: u.phones, lastSeen: u.lastSeen || 0, paid: u.paidPaise,
    })),
  };
}

/** The same changes as `node grant.js`: lifetime, month (+30 days), days N (gift) or free. */
function adminGrant(body) {
  const id = Number(body.userId);
  const u = Number.isInteger(id) && db.prepare('SELECT id, email, pro_until, pro_plan FROM users WHERE id = ?').get(id);
  if (!u) throw new Bad(404, 'No such account');
  return grantTo(u, body);
}

/** Give or change a plan on an account row (id, email, pro_until, pro_plan). */
function grantTo(u, body) {
  if (isAdminEmail(u.email)) throw new Bad(400, 'Admin accounts always have Pro');
  const t = now();
  const left = Math.max(t, u.pro_until);
  let until; let plan;
  if (body.plan === 'lifetime') { until = LIFETIME_UNTIL; plan = 'lifetime'; }
  else if (body.plan === 'month') { until = left + 30 * DAY; plan = u.pro_plan === 'lifetime' && u.pro_until > t ? 'lifetime' : 'month'; }
  else if (body.plan === 'days') {
    const n = Number(body.days);
    if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Bad(400, 'Days must be a whole number from 1 to 3650');
    until = left + n * DAY; plan = u.pro_plan === 'lifetime' && u.pro_until > t ? 'lifetime' : 'gift';
  } else if (body.plan === 'free') { until = 0; plan = null; }
  else throw new Bad(400, 'Unknown plan. Use lifetime, month, days or free');
  if (plan === 'lifetime') until = LIFETIME_UNTIL;
  db.prepare('UPDATE users SET pro_until = ?, pro_plan = ? WHERE id = ?').run(until, plan, u.id);
  return planFor(u.id);
}

// ---------- Pro given by email (Admin "Give Pro") ----------
// An account that exists gets it at once. An email with no account yet gets it when that account is made
// (password or Google); the grant also lets that email sign up while sign-up is closed.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const pendingGrant = (email) => db.prepare('SELECT email, plan, days FROM grants WHERE email = ?').get(String(email || '').toLowerCase());

function checkGrantBody(body) {
  if (body.plan === 'lifetime' || body.plan === 'month') return { plan: body.plan, days: null };
  if (body.plan === 'days') {
    const n = Number(body.days);
    if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Bad(400, 'Days must be a whole number from 1 to 3650');
    return { plan: 'days', days: n };
  }
  throw new Bad(400, 'Unknown plan. Use lifetime, month or days');
}

function adminGive(body) {
  const email = String(body.email || '').trim().toLowerCase();
  if (email.length > 200 || !EMAIL_RE.test(email)) throw new Bad(400, 'Enter a valid email address');
  if (isAdminEmail(email)) throw new Bad(400, 'Admin accounts always have Pro');
  const g = checkGrantBody(body);
  const u = db.prepare('SELECT id, email, pro_until, pro_plan FROM users WHERE email = ?').get(email);
  if (u) return { status: 'applied', email, plan: grantTo(u, g) };
  db.prepare('INSERT INTO grants (email, plan, days, created) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET plan = excluded.plan, days = excluded.days, created = excluded.created')
    .run(email, g.plan, g.days, now());
  return { status: 'pending', email };
}

/** A new account: apply the Pro waiting for its email, if any. */
function claimGrant(userId, email) {
  const g = pendingGrant(email);
  if (!g) return;
  const u = db.prepare('SELECT id, email, pro_until, pro_plan FROM users WHERE id = ?').get(userId);
  if (u && !isAdminEmail(u.email)) grantTo(u, { plan: g.plan, days: g.days });
  db.prepare('DELETE FROM grants WHERE email = ?').run(g.email);
}

const adminGrants = () => ({ grants: db.prepare('SELECT email, plan, days, created FROM grants ORDER BY created DESC').all() });

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function readRaw(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Bad(413, 'Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Tokens for apps the keyboard can act in. Kept on the server and synced to paired phones, which make the calls.
const APP_TOKENS = ['notionToken', 'calendlyToken', 'slackToken', 'githubToken', 'todoistToken', 'linearToken', 'discordWebhook'];

// What the browser gets: secrets are never sent back, only whether they are set.
const hint = (secret) => (secret && secret.length >= 8 ? secret.slice(-4) : '');

// Keyboard settings the dashboard may store: name -> allowed values (list), [min, max] for numbers, or a type.
const THEMES = ['system', 'dark', 'light', 'amoled', 'custom', 'ocean', 'rose', 'forest', 'sunset', 'mint'];
const KEYBOARD_FIELDS = {
  assistantOn: 'boolean', numberRow: 'boolean', sound: 'boolean', haptic: 'boolean', autoCorrect: 'boolean',
  suggestions: 'boolean', wheelOn: 'boolean', batterySaver: 'boolean', keysOn: 'boolean',
  agentMode: ['auto', 'ask', 'manual'], theme: THEMES,
  keyShape: ['raised', 'rounded', 'square', 'bubble', 'glass', 'outline', 'flat'],
  soundPack: ['system', 'typewriter', 'mechanical', 'pop', 'drop', 'soft'], hapticStrength: ['light', 'medium', 'strong'],
  heightPercent: [80, 130], soundVolume: [5, 100], customAccent: [-2147483648, 2147483647],
  wheel: 'list', languages: 'list',
};
const KEYBOARD_DEFAULTS = {
  assistantOn: true, numberRow: false, sound: true, haptic: true, autoCorrect: true, suggestions: true, wheelOn: true,
  batterySaver: true, keysOn: true, agentMode: 'auto', theme: 'system', keyShape: 'raised', soundPack: 'system', hapticStrength: 'medium',
  heightPercent: 100, soundVolume: 60, wheel: ['translate', 'rewrite', 'ai', 'meet', 'voice', 'clips'],
  languages: ['English', 'Hindi', 'Spanish', 'French', 'Chinese (Simplified)'],
};

function cleanKeyboard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Bad(400, 'Keyboard settings must be an object');
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    const rule = KEYBOARD_FIELDS[name];
    if (!rule) continue; // settings this server doesn't know are ignored, so older and newer phones can both sync
    if (rule === 'boolean') { if (typeof value === 'boolean') out[name] = value; }
    else if (rule === 'list') {
      if (Array.isArray(value) && value.length <= 40 && value.every((v) => typeof v === 'string' && v.length <= 80)) out[name] = value;
    } else if (typeof rule[0] === 'number') {
      if (Number.isInteger(value) && value >= rule[0] && value <= rule[1]) out[name] = value;
    } else if (rule.includes(value)) out[name] = value;
  }
  return out;
}

function publicConfig(config) {
  return {
    model: config.model, provider: config.provider, openaiModel: config.openaiModel, openaiKeySet: !!config.openaiKey,
    customBase: config.customBase, customModel: config.customModel, customKeySet: !!config.customKey,
    webSearch: config.webSearch, weather: config.weather, skills: config.skills,
    googleAvailable: GOOGLE_ON, googleConnected: !!config.googleRefresh, googleServices: googleServices(config),
    keyboard: { ...KEYBOARD_DEFAULTS, ...config.keyboard },
    // The last four characters, so a saved key can be recognised without ever being shown.
    apiKeyHint: hint(config.apiKey), openaiKeyHint: hint(config.openaiKey), customKeyHint: hint(config.customKey),
    apiKeySet: !!config.apiKey, notionSet: !!config.notionToken, calendlySet: !!config.calendlyToken,
    appsSet: Object.fromEntries(APP_TOKENS.map((t) => [t, !!config[t]])),
    customApis: config.customApis.map(({ headerValue, ...rest }) => ({ ...rest, headerValueSet: !!headerValue })),
    triggers: config.triggers,
    memory: config.memory,
    shortcuts: config.shortcuts,
    clips: config.clips,
    usage: config.usage,
    monthlyLimit: config.monthlyLimit,
    agents: config.agents,
    keymap: config.keymap,
    favorites: config.favorites,
  };
}

class Bad extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const str = (v, max, what) => {
  if (typeof v !== 'string') throw new Bad(400, `${what} must be text`);
  const t = v.trim();
  if (t.length > max) throw new Bad(400, `${what} is too long`);
  return t;
};

// Merges an update from the dashboard into the stored config.
// For secrets: leaving the field out keeps the saved value, an empty string clears it.
function applyUpdate(config, body) {
  const next = { ...config };
  if ('model' in body) {
    if (!MODELS.includes(body.model)) throw new Bad(400, 'Unknown model');
    next.model = body.model;
  }
  if ('provider' in body) {
    if (!['anthropic', 'openai', 'custom'].includes(body.provider)) throw new Bad(400, 'Unknown provider');
    next.provider = body.provider;
  }
  if ('openaiModel' in body) {
    if (typeof body.openaiModel !== 'string' || !/^[A-Za-z0-9._:-]{1,80}$/.test(body.openaiModel.trim())) throw new Bad(400, 'That does not look like a model ID');
    next.openaiModel = body.openaiModel.trim();
  }
  if ('customBase' in body) {
    const base = typeof body.customBase === 'string' ? body.customBase.trim().replace(/\/+$/, '') : '';
    // Plain http is accepted only in local test mode, where the tests stand in for a gateway.
    if (!(INSECURE_COOKIES ? /^https?:\/\/[^\s]{3,300}$/ : /^https:\/\/[^\s]{3,300}$/).test(base)) throw new Bad(400, 'The gateway address must start with https://');
    next.customBase = base;
  }
  if ('customModel' in body) {
    if (typeof body.customModel !== 'string' || !/^[A-Za-z0-9._:\/-]{1,100}$/.test(body.customModel.trim())) throw new Bad(400, 'That does not look like a model name');
    next.customModel = body.customModel.trim();
  }
  if ('keyboard' in body) next.keyboard = { ...config.keyboard, ...cleanKeyboard(body.keyboard) };
  for (const flag of ['webSearch', 'weather']) if (flag in body) next[flag] = body[flag] === true;
  for (const secret of ['apiKey', 'openaiKey', 'customKey', ...APP_TOKENS]) {
    if (typeof body[secret] === 'string') next[secret] = str(body[secret], 500, 'Token');
  }
  if (next.discordWebhook && next.discordWebhook !== config.discordWebhook && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(next.discordWebhook)) {
    throw new Bad(400, 'Paste the whole webhook address, starting https://discord.com/api/webhooks/');
  }
  if ('skills' in body) {
    if (!Array.isArray(body.skills) || body.skills.length > 60) throw new Bad(400, 'Too many skills');
    next.skills = body.skills.map((s) => {
      const skill = {
        emoji: str(s.emoji ?? '', 16, 'Emoji'), name: str(s.name, 40, 'Skill name'), instruction: str(s.instruction, 2000, 'Instruction'),
        category: CATEGORIES.includes(s.category) ? s.category : 'edit',
        key: typeof s.key === 'string' && /^[a-z]$/.test(s.key.trim().toLowerCase()) ? s.key.trim().toLowerCase() : '',
      };
      if (!skill.name || !skill.instruction) throw new Bad(400, 'A skill needs a name and an instruction');
      return skill;
    });
  }
  if ('shortcuts' in body) {
    if (!Array.isArray(body.shortcuts) || body.shortcuts.length > 100) throw new Bad(400, 'Too many shortcuts');
    next.shortcuts = body.shortcuts.map((s) => {
      const key = str(s?.key ?? '', 21, 'Key').replace(/^;/, '').toLowerCase();
      if (!/^[a-z0-9_]{1,20}$/.test(key)) throw new Bad(400, 'A shortcut key is letters and numbers, like addr');
      const text = typeof s?.text === 'string' ? s.text.slice(0, 2000) : '';
      if (!text.trim()) throw new Bad(400, 'A shortcut needs its text');
      return { key, text };
    });
  }
  if ('monthlyLimit' in body) {
    const n = Number(body.monthlyLimit);
    if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Bad(400, 'The monthly limit must be between 0 and 1000 dollars');
    next.monthlyLimit = Math.round(n * 100) / 100;
  }
  if ('usage' in body) {
    const u = body.usage;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
    if (!u || typeof u !== 'object' || !/^\d{4}-\d{2}$/.test(String(u.month))) throw new Bad(400, 'Usage report is not readable');
    const skills = u.skills && typeof u.skills === 'object' ? Object.entries(u.skills).slice(0, 40) : [];
    next.usage = {
      month: String(u.month), requests: num(u.requests), inTokens: num(u.inTokens), outTokens: num(u.outTokens), searches: num(u.searches), cost: num(u.cost),
      unpriced: u.unpriced === true,
      skills: Object.fromEntries(skills.map(([k, v]) => [String(k).slice(0, 40), { n: num(v?.n), cost: num(v?.cost) }])),
    };
  }
  if ('clips' in body) {
    if (!Array.isArray(body.clips) || body.clips.length > 30 || !body.clips.every((c) => typeof c === 'string' && c.length <= 2000)) throw new Bad(400, 'Pinned clips must be up to 30 texts');
    next.clips = body.clips.filter((c) => c.trim());
  }
  if ('memory' in body) {
    if (!Array.isArray(body.memory) || body.memory.length > 100) throw new Bad(400, 'Too many things to remember');
    next.memory = body.memory.map((f) => {
      const fact = { label: str(f?.label ?? '', 60, 'Name'), value: str(f?.value ?? '', 500, 'Value') };
      if (!fact.label || !fact.value) throw new Bad(400, 'Each memory needs a name and a value');
      return fact;
    });
  }
  if ('triggers' in body) {
    if (!Array.isArray(body.triggers) || body.triggers.length > 20) throw new Bad(400, 'Too many auto actions');
    next.triggers = body.triggers.map((t) => {
      if (!t || !TRIGGER_KINDS.includes(t.kind)) throw new Bad(400, 'Unknown kind of auto action');
      const trigger = { kind: t.kind, keyword: str(t.keyword ?? '', 100, 'Words'), skill: str(t.skill ?? '', 40, 'Skill'), auto: t.auto === true };
      if (!trigger.skill) throw new Bad(400, 'An auto action needs a skill');
      if (trigger.kind === 'keyword' && !trigger.keyword) throw new Bad(400, 'Type the words to look for');
      return trigger;
    });
  }
  if ('favorites' in body) {
    if (!Array.isArray(body.favorites) || body.favorites.length > 60 || !body.favorites.every((f) => typeof f === 'string' && f.length <= 40)) throw new Bad(400, 'Favourites must be skill names');
    next.favorites = [...new Set(body.favorites)];
  }
  if ('keymap' in body) next.keymap = cleanKeymap(body.keymap);
  if ('agents' in body) next.agents = cleanAgents(body.agents);
  if ('customApis' in body) {
    if (!Array.isArray(body.customApis) || body.customApis.length > 40) throw new Bad(400, 'Too many APIs');
    next.customApis = body.customApis.map((a) => {
      const api = {
        id: typeof a.id === 'string' && a.id.length <= 40 ? a.id : crypto.randomUUID(),
        name: str(a.name, 60, 'API name'), description: str(a.description ?? '', 600, 'Description'),
        url: str(a.url, 1000, 'Address'), headerName: str(a.headerName ?? '', 100, 'Header name'),
      };
      if (!api.name || !api.url.startsWith('https://')) throw new Bad(400, 'An API needs a name and an https:// address');
      const previous = config.customApis.find((p) => p.id === api.id);
      api.headerValue = typeof a.headerValue === 'string' ? str(a.headerValue, 1000, 'Header value') : previous?.headerValue ?? '';
      return api;
    });
  }
  return next;
}

// What a held key can open besides a skill or an act: the wheel's tools.
const KEY_TOOLS = ['ai', 'translate', 'rewrite', 'meet', 'voice', 'clips'];

/** Key actions: hold a letter, in every app or in one app (by its package name), to run something. */
function cleanKeymap(list) {
  if (!Array.isArray(list) || list.length > 80) throw new Bad(400, 'Too many key actions');
  const seen = new Set();
  return list.map((k) => {
    const key = typeof k?.key === 'string' ? k.key.trim().toLowerCase() : '';
    if (!/^[a-z]$/.test(key)) throw new Bad(400, 'A key action needs one letter');
    const app = typeof k.app === 'string' ? k.app.trim() : '';
    if (!/^[A-Za-z0-9._]{0,100}$/.test(app)) throw new Bad(400, 'That does not look like an app');
    const action = typeof k.action === 'string' ? k.action.slice(0, 2100) : '';
    const m = /^(skill|act|tool|text):([\s\S]+)$/.exec(action);
    if (!m || !m[2].trim()) throw new Bad(400, 'A key action needs something to do');
    if (m[1] === 'tool' && !KEY_TOOLS.includes(m[2])) throw new Bad(400, 'Unknown keyboard tool');
    if (m[1] !== 'text' && m[2].length > 40) throw new Bad(400, 'Skill name is too long');
    if (seen.has(key + '@' + app)) throw new Bad(400, `Hold ${key.toUpperCase()} is set twice for the same app`);
    seen.add(key + '@' + app);
    return { key, app, action };
  });
}

const NODE_KINDS = ['trigger', 'step', 'action'];

/** Visual agents from the editor. Only the shape is checked here; the dashboard also saves each one as a chain skill. */
function cleanAgents(list) {
  if (!Array.isArray(list) || list.length > 30) throw new Bad(400, 'Too many agents');
  const ids = new Set();
  return list.map((a) => {
    if (!a || typeof a !== 'object') throw new Bad(400, 'An agent is not readable');
    const id = typeof a.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(a.id) ? a.id : crypto.randomUUID();
    if (ids.has(id)) throw new Bad(400, 'Two agents have the same id');
    ids.add(id);
    const agent = {
      id, name: str(a.name ?? '', 40, 'Agent name'), emoji: str(a.emoji ?? '', 16, 'Emoji'),
      description: str(a.description ?? '', 300, 'Description'), active: a.active !== false,
    };
    if (!agent.name) throw new Bad(400, 'An agent needs a name');
    if (!Array.isArray(a.nodes) || a.nodes.length > 24) throw new Bad(400, 'An agent has up to 24 blocks');
    const nodeIds = new Set();
    agent.nodes = a.nodes.map((n) => {
      if (!n || !NODE_KINDS.includes(n.kind)) throw new Bad(400, 'Unknown kind of block');
      const clamp = (v) => Math.round(Math.min(Math.max(Number(v) || 0, -5000), 5000));
      const node = { id: str(String(n.id ?? ''), 40, 'Block id'), kind: n.kind, ref: str(n.ref ?? '', 60, 'Block'), text: str(n.text ?? '', 1000, 'Block text'), auto: n.auto === true, x: clamp(n.x), y: clamp(n.y) };
      if (!node.id || nodeIds.has(node.id)) throw new Bad(400, 'Each block needs its own id');
      if (node.kind === 'trigger' && !['manual', ...TRIGGER_KINDS].includes(node.ref)) throw new Bad(400, 'Unknown trigger');
      nodeIds.add(node.id);
      return node;
    });
    if (!Array.isArray(a.edges) || a.edges.length > 60) throw new Bad(400, 'Too many links');
    agent.edges = a.edges.filter((e) => e && nodeIds.has(e.from) && nodeIds.has(e.to) && e.from !== e.to).map((e) => ({ from: e.from, to: e.to }));
    return agent;
  });
}

// Small fixed-window limiter for login, signup and pairing attempts.
const oauthStates = new Map(); // one-time values for Google sign-in in progress
const attempts = new Map();
function limit(key, max, windowMs) {
  const t = now();
  const entry = attempts.get(key);
  if (!entry || entry.reset < t) { attempts.set(key, { count: 1, reset: t + windowMs }); return; }
  if (++entry.count > max) throw new Bad(429, 'Too many attempts. Try again later');
}
setInterval(() => {
  const t = now();
  for (const [k, v] of attempts) if (v.reset < t) attempts.delete(k);
  for (const [k, v] of oauthStates) if (v.expires < t) oauthStates.delete(k);
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(t);
  db.prepare('DELETE FROM pair_codes WHERE expires < ?').run(t);
}, 10 * 60 * 1000).unref();

// Behind one trusted proxy, the address it saw is the LAST X-Forwarded-For entry. Earlier entries come from the
// client and can be anything, so taking the first let one client rotate fake IPs past every rate limit.
const clientIp = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop()) || req.socket.remoteAddress;

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return reject(new Bad(415, 'Send JSON'));
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Bad(413, 'Too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch { reject(new Bad(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const cookie = (value, maxAgeSec) =>
  `verbo_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${INSECURE_COOKIES ? '' : '; Secure'}`;

function startSession(res, userId, admin = false) {
  const token = randomToken();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires, admin) VALUES (?, ?, ?, ?)').run(sha(token), userId, now() + SESSION_MS, admin ? 1 : 0);
  return { 'Set-Cookie': cookie(token, SESSION_MS / 1000) };
}

function sessionToken(req) {
  return /(?:^|;\s*)verbo_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
}

/** With an admin address, a session works only where it was made: admin sessions there, dashboard sessions here. */
const sessionHere = (req) => (ADMIN_HOST && onAdminHost(req) ? 1 : 0);

function requireUser(req) {
  const token = sessionToken(req);
  const row = token && db.prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ? AND admin = ?').get(sha(token), now(), sessionHere(req));
  if (!row) throw new Bad(401, 'Sign in first');
  return row.user_id;
}

function requireDevice(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  const row = token && db.prepare('SELECT id, user_id FROM devices WHERE token_hash = ?').get(sha(token));
  if (!row) throw new Bad(401, 'This keyboard is not paired');
  db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), row.id);
  return row;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

// ---------- routes ----------

const routes = {
  'GET /api/me': (req) => {
    const token = sessionToken(req);
    const row = token && db.prepare('SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires > ? AND s.admin = ?').get(sha(token), now(), sessionHere(req));
    return { body: { email: row?.email ?? null, name: row?.name || '', allowSignup: ALLOW_SIGNUP && !onAdminHost(req), googleLogin: GOOGLE_ON, plan: row ? planFor(row.id) : null,
      admin: !!row && isAdminEmail(row.email) && adminHere(req), adminHost: onAdminHost(req) } };
  },

  // --- Admin: only for ADMIN_EMAILS ---

  'GET /api/admin/stats': (req) => { requireAdmin(req); return { body: adminStats() }; },
  'GET /api/admin/users': (req) => { requireAdmin(req); return { body: adminUsers(new URL(req.url, 'http://x').searchParams) }; },
  'POST /api/admin/grant': async (req) => { requireAdmin(req); return { body: { plan: adminGrant(await readJson(req)) } }; },
  'POST /api/admin/give': async (req) => { requireAdmin(req); return { body: adminGive(await readJson(req)) }; },
  'GET /api/admin/grants': (req) => { requireAdmin(req); return { body: adminGrants() }; },
  'POST /api/admin/grants/cancel': async (req) => {
    requireAdmin(req);
    const email = String((await readJson(req)).email || '').toLowerCase();
    if (!db.prepare('DELETE FROM grants WHERE email = ?').run(email).changes) throw new Bad(404, 'Nothing waiting for that email');
    return { body: adminGrants() };
  },

  // --- Verbo Pro ---

  'GET /api/billing': (req) => ({
    body: {
      plan: planFor(requireUser(req)), enabled: RAZORPAY_ON,
      prices: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { name: v.name, amount: v.amount }])),
    },
  }),

  // Makes a Razorpay payment link for the signed-in account and sends the browser to it.
  'POST /api/billing/link': async (req) => {
    const userId = requireUser(req);
    limit('billing:' + userId, 20, 60 * 60 * 1000);
    if (!RAZORPAY_ON) throw new Bad(400, 'Payments are not set up on this server');
    const body = await readJson(req);
    const plan = PLANS[body.plan];
    if (!plan) throw new Bad(400, 'Unknown plan');
    if (planFor(userId).plan === 'lifetime') throw new Bad(409, 'You already have Verbo Pro for life');
    const email = db.prepare('SELECT email FROM users WHERE id = ?').get(userId).email;
    let res;
    try {
      res = await fetch(RAZORPAY_API + '/v1/payment_links', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Authorization: 'Basic ' + Buffer.from(RAZORPAY_KEY_ID + ':' + RAZORPAY_KEY_SECRET).toString('base64'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: plan.amount, currency: 'INR', description: plan.name, reference_id: `vb${userId}-${body.plan}-${crypto.randomBytes(5).toString('hex')}`,
          customer: { email }, notify: { email: false, sms: false }, reminder_enable: false,
          callback_url: PUBLIC_URL + '/api/billing/return', callback_method: 'get', notes: { user_id: String(userId), plan: body.plan },
        }),
      });
    } catch {
      throw new Bad(502, 'Could not reach Razorpay. Try again');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id || !data.short_url) throw new Bad(502, 'Razorpay did not make the payment link. Try again');
    db.prepare('INSERT INTO payment_links (link_id, user_id, plan, amount, created) VALUES (?, ?, ?, ?, ?)').run(data.id, userId, body.plan, plan.amount, now());
    return { body: { url: data.short_url } };
  },

  // Razorpay sends the browser back here after paying. The signature proves the payment is real.
  'GET /api/billing/return': (req) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const linkId = q.get('razorpay_payment_link_id') || '';
    const paymentId = q.get('razorpay_payment_id') || '';
    const status = q.get('razorpay_payment_link_status') || '';
    const expected = hmac(RAZORPAY_KEY_SECRET, [linkId, q.get('razorpay_payment_link_reference_id') || '', status, paymentId].join('|'));
    const ok = RAZORPAY_ON && status === 'paid' && sameHex(expected, q.get('razorpay_signature') || '') && paid(paymentId, linkId);
    return { status: 302, body: {}, headers: { Location: '/?pro=' + (ok ? 'active' : 'failed') } };
  },

  // Razorpay's server-to-server notice, so a payment counts even if the browser never came back.
  'POST /api/billing/webhook': async (req) => {
    const raw = await readRaw(req);
    if (!RAZORPAY_WEBHOOK_SECRET || !sameHex(hmac(RAZORPAY_WEBHOOK_SECRET, raw), String(req.headers['x-razorpay-signature'] || ''))) throw new Bad(400, 'Bad signature');
    let event;
    try { event = JSON.parse(raw); } catch { throw new Bad(400, 'Invalid JSON'); }
    if (event.event === 'payment_link.paid') {
      paid(event.payload?.payment?.entity?.id, event.payload?.payment_link?.entity?.id);
    }
    return { body: { ok: true } };
  },

  'POST /api/signup': async (req, res) => {
    limit('signup:' + clientIp(req), 10, 60 * 60 * 1000);
    const body = await readJson(req);
    const email = str(body.email, 200, 'Email').toLowerCase();
    if (!ALLOW_SIGNUP && !pendingGrant(email)) throw new Bad(403, 'Sign-up is closed on this server');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Bad(400, 'Enter a valid email address');
    if (typeof body.password !== 'string' || body.password.length < 10 || body.password.length > 200) throw new Bad(400, 'Use a password of at least 10 characters');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new Bad(409, 'That email already has an account');
    const info = db.prepare('INSERT INTO users (email, pw, created) VALUES (?, ?, ?)').run(email, hashPassword(body.password), now());
    claimGrant(Number(info.lastInsertRowid), email);
    return { body: { email }, headers: startSession(res, Number(info.lastInsertRowid)) };
  },

  'POST /api/login': async (req, res) => {
    limit('login:' + clientIp(req), 10, 15 * 60 * 1000);
    const body = await readJson(req);
    const email = str(body.email ?? '', 200, 'Email').toLowerCase();
    const user = db.prepare('SELECT id, pw FROM users WHERE email = ?').get(email);
    // Always do the (slow) password check, so response time doesn't reveal which emails have accounts.
    // Accounts made with Google have no password; they still take the slow check, against the dummy.
    const ok = typeof body.password === 'string' && checkPassword(body.password, user?.pw ? user.pw : DUMMY_HASH);
    if (!user || !user.pw || !ok) throw new Bad(401, 'Wrong email or password. If you signed up with Google, choose Continue with Google');
    if (onAdminHost(req) && !isAdminEmail(email)) throw new Bad(403, 'This account is not an admin');
    return { body: { email }, headers: startSession(res, user.id, onAdminHost(req)) };
  },

  'POST /api/logout': (req) => {
    const token = sessionToken(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
    return { body: {}, headers: { 'Set-Cookie': cookie('', 0) } };
  },

  'GET /api/config': (req) => ({ body: publicConfig(loadConfig(requireUser(req)).config) }),

  'PUT /api/config': async (req) => {
    const userId = requireUser(req);
    // Read the body first. Loading the stored config before this await let a second save slip in
    // between, and the slower one then wrote back a stale copy and silently undid the other.
    const body = await readJson(req);
    const next = applyUpdate(loadConfig(userId).config, body);
    saveConfig(userId, next);
    return { body: publicConfig(next) };
  },

  'GET /api/devices': (req) => ({
    body: db.prepare('SELECT id, name, created, last_seen AS lastSeen FROM devices WHERE user_id = ? ORDER BY created DESC').all(requireUser(req)),
  }),

  'POST /api/devices/code': (req) => {
    const userId = requireUser(req);
    db.prepare('DELETE FROM pair_codes WHERE user_id = ?').run(userId);
    const code = newCode();
    db.prepare('INSERT INTO pair_codes (code, user_id, expires) VALUES (?, ?, ?)').run(code, userId, now() + 10 * 60 * 1000);
    return { body: { code, minutes: 10 } };
  },

  'POST /api/devices/remove': async (req) => {
    const userId = requireUser(req);
    const body = await readJson(req);
    db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(Number(body.id), userId);
    return { body: {} };
  },

  // --- called by the keyboard app ---

  'POST /api/device/pair': async (req) => {
    limit('pair:' + clientIp(req), 10, 15 * 60 * 1000);
    const body = await readJson(req);
    const code = str(body.code ?? '', 20, 'Code').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const row = db.prepare('SELECT user_id, challenge FROM pair_codes WHERE code = ? AND expires > ?').get(code, now());
    if (!row) throw new Bad(400, 'That code is wrong or has expired');
    // A code made by "Continue with Google" in the app works only for the phone that started that sign-in.
    if (row.challenge && (typeof body.verifier !== 'string' || crypto.createHash('sha256').update(body.verifier).digest('base64url') !== row.challenge)) {
      throw new Bad(400, 'That sign-in was started on another phone. Try again');
    }
    // The same phone signing in again (a reinstall) takes the place of its old entry instead of counting twice.
    const deviceKey = typeof body.deviceId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(body.deviceId) ? sha('device:' + body.deviceId) : null;
    if (deviceKey) db.prepare('DELETE FROM devices WHERE user_id = ? AND device_key = ?').run(row.user_id, deviceKey);
    const count = db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').get(row.user_id).n;
    if (count >= DEVICE_LIMIT) {
      throw new Bad(403, `This account is already on ${count} phones, the most it can use. Remove one under Settings › Phones on the dashboard, then sign in again`);
    }
    db.prepare('DELETE FROM pair_codes WHERE code = ?').run(code);
    const token = randomToken();
    db.prepare('INSERT INTO devices (user_id, name, token_hash, created, device_key) VALUES (?, ?, ?, ?, ?)')
      .run(row.user_id, str(body.name ?? 'Phone', 60, 'Name') || 'Phone', sha(token), now(), deviceKey);
    return { body: { token } };
  },

  'GET /api/device/config': (req) => {
    const device = requireDevice(req);
    const { config, updated } = loadConfig(device.user_id);
    // The Google sign-in stays on the server; the phone only learns whether it exists.
    const { googleRefresh, googleScopes, ...rest } = config;
    return { body: { ...rest, googleConnected: GOOGLE_ON && !!googleRefresh, googleServices: googleServices(config), plan: planFor(device.user_id), updated } };
  },

  // The phone sends its own changes (a key typed on the phone, a setting flipped there) so that the
  // dashboard never overwrites them with an older copy. Only the fields it lists are touched.
  'PUT /api/device/config': async (req) => {
    const device = requireDevice(req);
    const body = await readJson(req);
    const { config } = loadConfig(device.user_id);
    const next = applyUpdate(config, body);
    const updated = saveConfig(device.user_id, next);
    const { googleRefresh, googleScopes, ...rest } = next;
    return { body: { ...rest, googleConnected: GOOGLE_ON && !!googleRefresh, googleServices: googleServices(next), plan: planFor(device.user_id), updated } };
  },

  // --- the setup assistant ---

  'POST /api/chat': async (req) => {
    const userId = requireUser(req);
    limit('chat:' + userId, 80, 60 * 60 * 1000);
    const body = await readJson(req);
    if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Bad(400, 'Say something first');
    const messages = body.messages.slice(-16).map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user', content: str(String(m.content ?? ''), 4000, 'Message'),
    })).filter((m) => m.content);
    if (messages.length === 0 || messages[messages.length - 1].role !== 'user') throw new Bad(400, 'Say something first');
    while (messages[0].role !== 'user') messages.shift(); // a conversation has to open with the user
    const { config } = loadConfig(userId);
    const text = await callModel(config, chatSystem(config), messages);
    return { body: parseChat(text) };
  },

  // Try a skill or an agent on the web: each step runs in turn on the user's own key, without tools.
  'POST /api/run': async (req) => {
    const userId = requireUser(req);
    limit('run:' + userId, 60, 60 * 60 * 1000);
    const body = await readJson(req);
    let text = str(String(body.text ?? ''), 4000, 'Text');
    if (!text) throw new Bad(400, 'Type some text to try it on');
    if (!Array.isArray(body.steps) || body.steps.length === 0 || body.steps.length > 12) throw new Bad(400, 'Nothing to run');
    const steps = body.steps.map((s) => ({ name: str(String(s?.name ?? ''), 60, 'Step name') || 'Step', instruction: str(String(s?.instruction ?? ''), 2000, 'Instruction') }));
    const { config } = loadConfig(userId);
    const logs = [];
    for (const step of steps) {
      const started = now();
      if (!step.instruction) { logs.push({ name: step.name, output: text, ms: 0 }); continue; }
      try {
        const out = await callModel(config, RUN_SYSTEM, [{ role: 'user', content: `Instruction: ${step.instruction}\n\nText:\n${text}` }]);
        text = out.trim() || text;
        logs.push({ name: step.name, output: text, ms: now() - started });
      } catch (e) {
        if (!(e instanceof Bad)) throw e;
        logs.push({ name: step.name, error: e.message, ms: now() - started });
        return { body: { logs, result: null } };
      }
    }
    return { body: { logs, result: text } };
  },

  // --- Google Meet ---

  'GET /api/google/start': (req) => {
    if (!GOOGLE_ON) throw new Bad(400, 'Google sign-in is not set up on this server');
    const userId = requireUser(req);
    const state = randomToken();
    oauthStates.set(state, { mode: 'connect', userId, expires: now() + 10 * 60 * 1000 });
    const query = new URLSearchParams({
      client_id: GOOGLE_ID, redirect_uri: PUBLIC_URL + '/api/google/callback', response_type: 'code',
      scope: GOOGLE_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    });
    return { status: 302, body: {}, headers: { Location: GOOGLE_AUTH_URL + '?' + query } };
  },

  // "Continue with Google": signs in to the dashboard or, with app=1, signs the phone in and pairs it.
  'GET /api/auth/google': (req) => {
    if (!GOOGLE_ON) throw new Bad(400, 'Google sign-in is not set up on this server');
    limit('auth:' + clientIp(req), 30, 15 * 60 * 1000);
    const params = new URL(req.url, 'http://x').searchParams;
    const admin = onAdminHost(req);
    const app = !admin && params.get('app') === '1';
    const challenge = params.get('challenge') || '';
    if (app && !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Bad(400, 'Start the sign-in from the Verbo app');
    const state = randomToken();
    // On the admin address Google must send the browser back there, so the session cookie is set on that address.
    const redirect = (admin ? ADMIN_ORIGIN : PUBLIC_URL) + '/api/google/callback';
    oauthStates.set(state, { mode: admin ? 'admin' : app ? 'app' : 'login', challenge, redirect, expires: now() + 10 * 60 * 1000 });
    const query = new URLSearchParams({
      client_id: GOOGLE_ID, redirect_uri: redirect, response_type: 'code',
      scope: 'openid email profile', prompt: 'select_account', state,
    });
    return { status: 302, body: {}, headers: { Location: GOOGLE_AUTH_URL + '?' + query } };
  },

  // Google sends the browser back here. The session cookie is not sent on this hop (it comes from another
  // site), so the one-time state value made in /start is what ties the answer to the signed-in user.
  'GET /api/google/callback': async (req) => {
    const params = new URL(req.url, 'http://x').searchParams;
    const pending = oauthStates.get(params.get('state') || '');
    oauthStates.delete(params.get('state') || '');
    const back = (result) => ({ status: 302, body: {}, headers: { Location: '/?google=' + result } });
    if (pending && pending.mode !== 'connect') return googleLogin(pending, params);
    if (!pending || pending.expires < now() || !params.get('code')) return back('failed');
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: params.get('code'), client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET,
        redirect_uri: PUBLIC_URL + '/api/google/callback', grant_type: 'authorization_code',
      }),
    });
    const tokens = await res.json().catch(() => ({}));
    if (!res.ok || !tokens.refresh_token) return back('failed');
    const { config } = loadConfig(pending.userId);
    // Google lists what the user actually allowed; they can untick Gmail or Calendar on the consent page.
    saveConfig(pending.userId, { ...config, googleRefresh: tokens.refresh_token, googleScopes: typeof tokens.scope === 'string' ? tokens.scope : GOOGLE_SCOPE });
    return back('connected');
  },

  'POST /api/google/disconnect': (req) => {
    const userId = requireUser(req);
    const { config } = loadConfig(userId);
    saveConfig(userId, { ...config, googleRefresh: '', googleScopes: '' });
    return { body: publicConfig({ ...config, googleRefresh: '', googleScopes: '' }) };
  },

  /** Called by a paired keyboard: makes a new Google Meet room in the owner's account and returns its link. */
  'POST /api/device/meet': async (req) => {
    const device = requireDevice(req);
    requirePro(device.user_id);
    limit('meet:' + device.user_id, 30, 60 * 60 * 1000);
    return { body: { url: await meetLink(device.user_id) } };
  },

  /** Called by a paired keyboard while the assistant works: one Calendar or Gmail action in the owner's account. */
  'POST /api/device/google': async (req) => {
    const device = requireDevice(req);
    requirePro(device.user_id);
    limit('google:' + device.user_id, 120, 60 * 60 * 1000);
    const body = await readJson(req);
    return { body: { result: await googleAction(device.user_id, body) } };
  },
};

// ---------- Continue with Google ----------

const RUN_SYSTEM = 'You are the assistant inside the Verbo keyboard, being tried out on the web dashboard. Apply the instruction to the text and reply with only the result, no preamble. Tools and connected apps are not available here: where a step would use one (web search, Notion, Calendar, Slack, sending a message), do what you can from the text and add one line starting with → saying what the phone would do.';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** A tiny page with no script (the CSP allows none). [go] sends the browser on at once. */
const htmlPage = (title, body, go) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${go ? `<meta http-equiv="refresh" content="0;url=${esc(go)}">` : ''}<title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0b1f;color:#eceaff;font:16px/1.5 system-ui,sans-serif;text-align:center;padding:16px}a{display:inline-block;margin-top:18px;background:#7c5cff;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600}p{color:#a9a3cf}</style></head><body><div>${body}</div></body></html>`;

/** The account for a Google identity: by Google id, then by email (linking it), else a new account. */
function googleUser({ sub, email, name }) {
  let user = db.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub);
  if (user) { db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id); return user.id; }
  user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (user) {
    // Sign-up never checked email ownership, so someone else could have made a password account on this
    // address first. Google has now proven who owns it, so that password and its sessions stop working.
    db.prepare("UPDATE users SET google_sub = ?, name = ?, pw = '' WHERE id = ?").run(sub, name, user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    return user.id;
  }
  if (!ALLOW_SIGNUP && !pendingGrant(email)) throw new Bad(403, 'Sign-up is closed on this server');
  const id = Number(db.prepare("INSERT INTO users (email, pw, created, google_sub, name) VALUES (?, '', ?, ?, ?)").run(email, now(), sub, name).lastInsertRowid);
  claimGrant(id, email);
  return id;
}

async function googleLogin(pending, params) {
  oauthStates.delete(params.get('state') || '');
  const fail = (why) => ({ html: htmlPage('Sign-in failed', `<h2>Sign-in did not complete</h2><p>${esc(why)}</p><a href="/">Back to Verbo</a>`) });
  if (pending.expires < now() || !params.get('code')) return fail('Google did not send the sign-in back. Try again.');
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: params.get('code'), client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, redirect_uri: pending.redirect || PUBLIC_URL + '/api/google/callback', grant_type: 'authorization_code' }),
  });
  const tokens = await res.json().catch(() => ({}));
  // The ID token came straight from Google's token endpoint over TLS, so its claims can be read without checking a signature.
  let claims = {};
  try { claims = JSON.parse(Buffer.from(String(tokens.id_token).split('.')[1], 'base64url').toString('utf8')); } catch { claims = {}; }
  const issuer = ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss);
  if (!res.ok || !issuer || claims.aud !== GOOGLE_ID || !claims.sub || !claims.email || claims.email_verified === false) return fail('Google did not confirm the account.');
  if (pending.mode === 'admin' && !isAdminEmail(String(claims.email))) return fail('This Google account is not an admin.');
  let userId;
  try { userId = googleUser({ sub: String(claims.sub), email: String(claims.email).toLowerCase(), name: String(claims.name || '').slice(0, 80) }); } catch (e) {
    if (e instanceof Bad) return fail(e.message);
    throw e;
  }
  if (pending.mode === 'app') {
    // A one-time pairing code that only the phone holding the verifier for this sign-in can use.
    const code = newCode();
    db.prepare('INSERT INTO pair_codes (code, user_id, expires, challenge) VALUES (?, ?, ?, ?)').run(code, userId, now() + 5 * 60 * 1000, pending.challenge);
    const open = `intent://auth?code=${code}#Intent;scheme=verbo;package=app.verbo.keyboard;end`;
    return { html: htmlPage('Back to Verbo', `<h2>Signed in</h2><p>Opening the Verbo app…</p><a href="${esc(open)}">Open Verbo</a>`, open) };
  }
  // The page moves on by itself, so the next request starts on this site and carries the new SameSite cookie.
  return { html: htmlPage('Signed in', '<p>Signing you in…</p>', '/'), headers: startSession(null, userId, pending.mode === 'admin') };
}

// ---------- Google: Meet, Calendar and Gmail on the owner's sign-in ----------

/** The services the stored sign-in allows. Sign-ins made before Calendar and Gmail were added cover Meet only. */
function googleServices(config) {
  if (!GOOGLE_ON || !config.googleRefresh) return [];
  const granted = (config.googleScopes || GOOGLE_SCOPES.meet[0]).split(/\s+/);
  return Object.entries(GOOGLE_SCOPES).filter(([, scopes]) => scopes.every((s) => granted.includes(s))).map(([name]) => name);
}

/** A fresh access token from the stored refresh token. A revoked sign-in is forgotten so the dashboard offers Connect again. */
async function googleAccess(userId) {
  const { config } = loadConfig(userId);
  if (!GOOGLE_ON || !config.googleRefresh) throw new Bad(409, 'Connect Google on the dashboard first');
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, refresh_token: config.googleRefresh, grant_type: 'refresh_token' }),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.access_token) {
    if (tokens.error === 'invalid_grant') saveConfig(userId, { ...config, googleRefresh: '', googleScopes: '' });
    throw new Bad(409, 'Google sign-in has expired. Connect Google again on the dashboard');
  }
  return { token: tokens.access_token, services: googleServices(config) };
}

async function googleFetch(token, method, url, body) {
  const res = await fetch(url, {
    method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    throw new Bad(409, 'Google refused: ' + (data.error?.message || 'no permission') + '. Reconnect Google on the dashboard and allow everything it asks for');
  }
  if (!res.ok) throw new Bad(502, 'Google returned an error: ' + (data.error?.message || res.status));
  return data;
}

async function meetLink(userId) {
  const { token } = await googleAccess(userId);
  const meetRes = await fetch(GOOGLE_MEET_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' });
  const space = await meetRes.json().catch(() => ({}));
  if (!meetRes.ok || typeof space.meetingUri !== 'string') throw new Bad(502, 'Google could not create the meeting. Try again');
  return space.meetingUri;
}

const oneLine = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const emailList = (v, what) => {
  const list = oneLine(v, 1000).split(/[,;]\s*/).map((s) => s.trim()).filter(Boolean);
  for (const e of list) if (!EMAIL.test(e)) throw new Bad(400, `${what}: "${e}" is not an email address`);
  return list;
};
const when = (v, what) => {
  const s = oneLine(v, 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?$/.test(s)) throw new Bad(400, `${what} must look like 2026-11-15T13:00:00`);
  return s.length === 16 ? s + ':00' : s;
};

/** A plain-text email in the form Gmail's API takes (base64url of the whole message). */
function mime({ to, cc, subject, body }) {
  const lines = [];
  if (to.length) lines.push('To: ' + to.join(', '));
  if (cc.length) lines.push('Cc: ' + cc.join(', '));
  lines.push('Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=', 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64'));
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

function header(message, name) {
  return (message.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
}

function plainText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return Buffer.from(part.body.data, 'base64url').toString('utf8');
  for (const p of part.parts || []) { const t = plainText(p); if (t) return t; }
  if (part.mimeType === 'text/html' && part.body?.data) return Buffer.from(part.body.data, 'base64url').toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  return '';
}

async function googleAction(userId, b) {
  const action = String(b.action || '');
  const need = { meet: 'meet', calendar_events: 'calendar', calendar_create: 'calendar', gmail_search: 'gmail', gmail_read: 'gmail', gmail_send: 'gmail', gmail_draft: 'gmail' }[action];
  if (!need) throw new Bad(400, 'Unknown Google action');
  const { token, services } = await googleAccess(userId);
  if (!services.includes(need)) throw new Bad(409, `Google ${need === 'gmail' ? 'Gmail' : need === 'calendar' ? 'Calendar' : 'Meet'} is not allowed yet. Open the dashboard → Connections → Google → Reconnect, and tick every box`);
  const cal = GOOGLE_API + '/calendar/v3/calendars/primary/events';
  const gmail = GMAIL_API + '/gmail/v1/users/me';

  if (action === 'meet') return 'Meet link: ' + await meetLink(userId);

  if (action === 'calendar_events') {
    const days = Math.min(Math.max(parseInt(b.days, 10) || 7, 1), 60);
    const q = new URLSearchParams({ timeMin: new Date().toISOString(), timeMax: new Date(now() + days * 864e5).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '20' });
    if (oneLine(b.query, 200)) q.set('q', oneLine(b.query, 200));
    const data = await googleFetch(token, 'GET', `${cal}?${q}`);
    const lines = (data.items || []).map((e) => `${e.start?.dateTime || e.start?.date} | ${e.summary || '(no title)'}${e.location ? ' | ' + e.location : ''}${e.hangoutLink ? ' | ' + e.hangoutLink : ''}`);
    return lines.length ? lines.join('\n') : `Nothing on the calendar in the next ${days} days.`;
  }

  if (action === 'calendar_create') {
    const title = oneLine(b.title, 200);
    if (!title) throw new Bad(400, 'The event needs a title');
    const timeZone = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(String(b.timeZone || '')) ? b.timeZone : 'UTC';
    const event = {
      summary: title, location: oneLine(b.location, 300) || undefined, description: String(b.description ?? '').slice(0, 4000) || undefined,
      start: { dateTime: when(b.start, 'start'), timeZone }, end: { dateTime: when(b.end, 'end'), timeZone },
      attendees: emailList(b.attendees, 'attendees').map((email) => ({ email })),
    };
    const withMeet = b.meet === true || b.meet === 'true';
    if (withMeet) event.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
    const q = new URLSearchParams({ conferenceDataVersion: '1', sendUpdates: event.attendees.length ? 'all' : 'none' });
    const e = await googleFetch(token, 'POST', `${cal}?${q}`, event);
    return `Saved "${e.summary}" for ${e.start?.dateTime || event.start.dateTime}${event.attendees.length ? `, invited ${event.attendees.length}` : ''} | ${e.htmlLink}${e.hangoutLink ? ' | Meet: ' + e.hangoutLink : ''}`;
  }

  if (action === 'gmail_search') {
    const list = await googleFetch(token, 'GET', `${gmail}/messages?${new URLSearchParams({ maxResults: '8', q: oneLine(b.query, 300) })}`);
    const ids = (list.messages || []).map((m) => m.id);
    if (!ids.length) return 'No emails match.';
    const meta = await Promise.all(ids.map((id) => googleFetch(token, 'GET', `${gmail}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`)));
    return meta.map((m) => `id ${m.id} | ${header(m, 'Date')} | ${header(m, 'From')} | ${header(m, 'Subject')} | ${(m.snippet || '').slice(0, 160)}`).join('\n');
  }

  if (action === 'gmail_read') {
    const id = oneLine(b.id, 100);
    if (!/^[A-Za-z0-9]+$/.test(id)) throw new Bad(400, 'Use an id from gmail_search');
    const m = await googleFetch(token, 'GET', `${gmail}/messages/${id}?format=full`);
    const text = plainText(m.payload).trim() || m.snippet || '(no text)';
    return `From: ${header(m, 'From')}\nTo: ${header(m, 'To')}\nDate: ${header(m, 'Date')}\nSubject: ${header(m, 'Subject')}\n\n${text.slice(0, 6000)}`;
  }

  // gmail_send and gmail_draft
  const msg = { to: emailList(b.to, 'to'), cc: emailList(b.cc, 'cc'), subject: oneLine(b.subject, 300), body: String(b.body ?? '').slice(0, 20000) };
  if (action === 'gmail_send') {
    if (!msg.to.length) throw new Bad(400, 'Who should it go to? Give an email address, or save a draft instead');
    await googleFetch(token, 'POST', `${gmail}/messages/send`, { raw: mime(msg) });
    return `Sent "${msg.subject}" to ${msg.to.join(', ')}`;
  }
  await googleFetch(token, 'POST', `${gmail}/drafts`, { message: { raw: mime(msg) } });
  return `Draft "${msg.subject}" saved in Gmail | https://mail.google.com/mail/u/0/#drafts`;
}

// ---------- the setup assistant ----------

/** What the assistant is told: what the product is, what this user has set up, and the reply format. */
function chatSystem(config) {
  const kb = { ...KEYBOARD_DEFAULTS, ...config.keyboard };
  const skills = config.skills.map((s) => `- ${s.name}${s.key ? ` (hold ${s.key.toUpperCase()})` : ''}${kb.wheel.includes('skill:' + s.name) ? ' (on the wheel)' : ''}: ${s.instruction.slice(0, 160)}`).join('\n') || '(none)';
  const usedKeys = config.skills.filter((s) => s.key).map((s) => s.key.toUpperCase()).join(', ') || 'none';
  const hasKey = config.provider === 'openai' ? !!config.openaiKey : config.provider === 'custom' ? !!config.customKey : !!config.apiKey;
  return `You are the setup assistant inside the Verbo dashboard. Verbo is an Android keyboard with an AI assistant built in. You help the user set it up: create skills, give skills a hold key, put skills on the wheel, and connect apps. You do not carry out keyboard actions yourself.

How Verbo works:
- A skill is one saved instruction applied to the text in the field (or to a copied message). It appears as a key above the keyboard, can be bound to a letter (hold that letter to run it), and can be put on the wheel (hold the space bar, slide, release). The wheel holds six shortcuts.
- Skills can use connected tools during an action: web search, place search with maps, weather, Google with one sign-in (Meet links, reading and saving Calendar events with invites, searching, reading, drafting and sending Gmail), the user's own HTTPS APIs, and these apps once a token is pasted under Connections: Notion (search, read, create pages), Calendly (booking links), Slack (list channels, read, send, search messages), GitHub (repos, search and create issues), Todoist (list and add tasks), Linear (search and create issues), Discord (send to a channel through a webhook).
- Gmail, LinkedIn, WhatsApp, Telegram, Outlook, Google Calendar, Maps, YouTube and X need no connection: a skill writes the text and opens the app with a draft or post filled in, and the user presses send there. With Google connected, Gmail and Calendar skills act directly instead. Reading LinkedIn profiles is not available.
- Connections, the AI model and API key, and keyboard settings each have a page in this dashboard.

This user right now:
Skills:
${skills}
Hold keys in use: ${usedKeys}
Wheel: ${kb.wheel.map((id) => id.replace('skill:', '')).join(', ')}
Connected: ${APP_TOKENS.map((t) => `${t.replace(/Token$|Webhook$/, '')} ${config[t] ? 'yes' : 'no'}`).join(', ')}, Google ${googleServices(config).join(' + ') || 'no'}, custom APIs ${config.customApis.length}
AI key saved: ${hasKey ? 'yes' : 'no'}

Reply with one JSON object and nothing else: {"reply": "...", "actions": [...]}.
"reply" is what you say to the user: plain text, short, friendly, no markdown. When you propose something, say in a sentence what it will do; the details go in the action.
"actions" is a list (often empty) of things the user can approve with one click. Nothing happens until they click. Each is one of:
- {"type": "create_skill", "name": "two or three words", "emoji": "one emoji", "does": "one sentence for the user", "instruction": "two to four sentences addressed to the assistant that runs the skill: what to do with the text, what to keep, what the result looks like; name the app link or tool to use if one is involved", "group": "write|edit|translate|summarize", "key": "a free letter or empty", "wheel": true or false}
- {"type": "bind_key", "skill": "exact skill name", "key": "one letter"}
- {"type": "add_to_wheel", "skill": "exact skill name"}
- {"type": "open", "page": "connections|settings|phones", "label": "short button text", "why": "one sentence"} for anything the user must do themselves, such as pasting a token or signing in to Google.
Suggest a hold key only if that letter is free. If the wish is vague, ask one short question instead of guessing. If a skill needs a connection the user doesn't have, propose the skill and add an "open" action for the connection.`;
}

/** Reads the assistant's JSON reply. Anything unexpected is dropped; if it isn't JSON at all, the text is shown as is. */
function parseChat(text) {
  let data = null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) { try { data = JSON.parse(text.slice(start, end + 1)); } catch { data = null; } }
  if (!data || typeof data.reply !== 'string') return { reply: text.trim().slice(0, 4000) || 'I could not put an answer together. Try rephrasing.', actions: [] };
  const short = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const letter = (v) => (typeof v === 'string' && /^[a-zA-Z]$/.test(v.trim()) ? v.trim().toLowerCase() : '');
  const actions = [];
  for (const a of Array.isArray(data.actions) ? data.actions.slice(0, 6) : []) {
    if (!a || typeof a !== 'object') continue;
    if (a.type === 'create_skill' && short(a.name, 40) && short(a.instruction, 2000)) {
      actions.push({ type: 'create_skill', name: short(a.name, 40), emoji: short(a.emoji, 16), does: short(a.does, 300), instruction: short(a.instruction, 2000),
        group: CATEGORIES.includes(a.group) ? a.group : 'edit', key: letter(a.key), wheel: a.wheel === true });
    } else if (a.type === 'bind_key' && short(a.skill, 40) && letter(a.key)) {
      actions.push({ type: 'bind_key', skill: short(a.skill, 40), key: letter(a.key) });
    } else if (a.type === 'add_to_wheel' && short(a.skill, 40)) {
      actions.push({ type: 'add_to_wheel', skill: short(a.skill, 40) });
    } else if (a.type === 'open' && ['connections', 'settings', 'phones'].includes(a.page)) {
      actions.push({ type: 'open', page: a.page, label: short(a.label, 40) || 'Open', why: short(a.why, 300) });
    }
  }
  return { reply: data.reply.trim().slice(0, 4000), actions };
}

/** One model call on the user's own key and provider. Returns the reply text. */
async function callModel(config, system, messages) {
  const provider = config.provider;
  const key = provider === 'openai' ? config.openaiKey : provider === 'custom' ? config.customKey : config.apiKey;
  if (!key) throw new Bad(409, 'Add your AI key under Settings first, then I can help');

  if (provider === 'anthropic') {
    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.default || sdk;
    const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 60000 });
    try {
      const base = { model: config.model, max_tokens: 4000, system, messages };
      // Opus and Sonnet 5.5 can decline a request; the fallback lets another model answer instead of failing.
      const response = /opus-5-5|sonnet-5-5/.test(config.model)
        ? await client.beta.messages.create({ ...base, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
        : await client.messages.create(base);
      if (response.stop_reason === 'refusal') throw new Bad(422, 'The assistant declined that request');
      return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    } catch (e) {
      if (e instanceof Bad) throw e;
      if (e instanceof Anthropic.AuthenticationError) throw new Bad(409, 'Your Claude API key was rejected. Check it under Settings');
      if (e instanceof Anthropic.PermissionDeniedError) throw new Bad(409, 'Your Claude API key cannot use that model');
      if (e instanceof Anthropic.RateLimitError) throw new Bad(429, 'Claude rate limit reached. Try again in a moment');
      if (e instanceof Anthropic.APIConnectionError) throw new Bad(502, 'Could not reach Claude. Try again');
      if (e instanceof Anthropic.APIError) throw new Bad(502, 'Claude returned an error (' + e.status + '). Try again');
      throw e;
    }
  }

  const openai = provider === 'openai';
  const url = openai ? 'https://api.openai.com/v1/responses' : config.customBase.replace(/\/+$/, '') + '/chat/completions';
  const payload = openai
    ? { model: config.openaiModel, instructions: system, input: messages }
    : { model: config.customModel, messages: [{ role: 'system', content: system }, ...messages] };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  } catch {
    throw new Bad(502, 'Could not reach the AI service. Try again');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) throw new Bad(409, 'Your AI key was rejected. Check it under Settings');
  if (res.status === 402) throw new Bad(409, 'The AI account is out of credit');
  if (res.status === 404) throw new Bad(409, 'The AI service does not know that model. Check it under Settings');
  if (res.status === 429) throw new Bad(429, 'AI rate limit reached. Try again in a moment');
  if (!res.ok) throw new Bad(502, 'The AI service returned an error (' + res.status + '). Try again');
  if (openai) {
    return (data.output || []).filter((o) => o.type === 'message').flatMap((o) => o.content || [])
      .filter((c) => c.type === 'output_text').map((c) => c.text).join('');
  }
  return String(data.choices?.[0]?.message?.content ?? '');
}

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SECURITY = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};

function serveStatic(pathname, res) {
  const file = path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY });
  fs.createReadStream(file).pipe(res);
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(pathname, res);
  }
  try {
    const key = `${req.method} ${pathname}`;
    const handler = routes[key];
    if (!handler) throw new Bad(404, 'Not found');
    if (onAdminHost(req) && !ADMIN_HOST_ROUTES.has(key) && !pathname.startsWith('/api/admin/')) throw new Bad(404, 'Not found');
    const { status = 200, body, headers, html } = await handler(req, res);
    if (html) {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY, ...headers });
      return res.end(html);
    }
    send(res, status, body, headers);
  } catch (e) {
    if (!(e instanceof Bad)) console.error(e);
    send(res, e instanceof Bad ? e.status : 500, { error: e instanceof Bad ? e.message : 'Server error' });
  }
}).listen(PORT, () => console.log(`Verbo dashboard listening on port ${PORT}`));
