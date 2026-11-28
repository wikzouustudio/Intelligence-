'use strict';
/* =========================================================
   REIGN — serveur autonome (Node.js ≥ 22.13, aucune dépendance)
   Sert public/app.html et une petite base de documents
   compatible avec la page (comptes, règles d'écriture par membre).
   ========================================================= */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC = path.join(__dirname, 'public');
const ADMINS = new Set((process.env.ADMIN_HANDLES || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';
const COLLECTIONS = new Set(['members', 'posts', 'pix', 'likes', 'comments', 'follows', 'votes']);
const MAX_DOC = 300 * 1024;
fs.mkdirSync(DATA_DIR, { recursive: true });
const scrypt = promisify(crypto.scrypt);

const db = new DatabaseSync(path.join(DATA_DIR, 'reign.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL COLLATE NOCASE, pass TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, parent TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS docs_parent ON docs(parent);
CREATE TABLE IF NOT EXISTS colver(parent TEXT PRIMARY KEY, v INTEGER NOT NULL);
`);
const stmts = new Map();
const st = sql => { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s); } return s; };
const get = (sql, ...a) => st(sql).get(...a), all = (sql, ...a) => st(sql).all(...a), run = (sql, ...a) => st(sql).run(...a);

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const fail = (s, m) => { throw new HttpError(s, m); };
const RL = new Map();
function limit(key, max, win) {
  const now = Date.now(); let e = RL.get(key);
  if (!e || e.reset < now) { e = { n: 0, reset: now + win }; RL.set(key, e); }
  if (++e.n > max) fail(429, 'Trop de tentatives, réessaie dans quelques minutes.');
}
setInterval(() => { const now = Date.now(); for (const [k, v] of RL) if (v.reset < now) RL.delete(k); }, 60000).unref();
const tokHash = t => crypto.createHash('sha256').update(t).digest('hex');
const isColor = c => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);

/* Chemins : collection/doc[/sous-collection/doc…] — on n'écrit que sous son propre identifiant */
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
function parsePath(p, wantDoc) {
  const segs = String(p || '').split('/');
  if (!segs.every(s => SEG.test(s) && s !== '.' && s !== '..') || segs.length > 16) fail(400, 'Chemin invalide.');
  if (!COLLECTIONS.has(segs[0])) fail(400, 'Collection inconnue.');
  if (wantDoc && segs.length % 2) fail(400, 'Chemin de document attendu.');
  if (!wantDoc && !(segs.length % 2)) fail(400, 'Chemin de collection attendu.');
  return segs;
}
function bump(parent) { run('INSERT INTO colver(parent,v) VALUES(?,1) ON CONFLICT(parent) DO UPDATE SET v=v+1', parent); }
function writeDoc(p, data) {
  const parent = p.slice(0, p.lastIndexOf('/'));
  if (data === null) run('DELETE FROM docs WHERE path=?', p);
  else run('INSERT INTO docs(path,parent,data,updated) VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated=excluded.updated', p, parent, data, Date.now());
  bump(parent);
}

const routes = [];
const R = (m, p, f, open = false) => routes.push({ m, p, f, open });

R('POST', '/api/signup', async ({ body, ip }) => {
  limit('signup:' + ip, 10, 36e5);
  const handle = String(body.handle || '').toLowerCase().trim();
  if (!/^[a-z0-9._]{3,20}$/.test(handle)) fail(400, 'Pseudo : 3 à 20 caractères (lettres, chiffres, . et _).');
  const pass = String(body.password || '');
  if (pass.length < 8 || pass.length > 200) fail(400, 'Mot de passe : 8 caractères minimum.');
  if (get('SELECT 1 AS x FROM users WHERE handle=?', handle)) fail(409, 'Ce pseudo est déjà pris.');
  const taken = all("SELECT data FROM docs WHERE parent='members'").some(r => { try { return JSON.parse(r.data).handle === handle; } catch { return false; } });
  if (taken) fail(409, 'Ce pseudo est déjà pris.');
  const salt = crypto.randomBytes(16), hash = await scrypt(pass, salt, 32);
  const uid = 'u_' + crypto.randomBytes(12).toString('hex');
  run('INSERT INTO users(id,handle,pass,created) VALUES(?,?,?,?)', uid, handle, salt.toString('hex') + ':' + hash.toString('hex'), Date.now());
  writeDoc('members/' + uid, JSON.stringify({ handle, bio: '', color: isColor(body.color) ? body.color : '#2340ff', joined: Date.now() }));
  const t = crypto.randomBytes(32).toString('base64url');
  run('INSERT INTO sessions(token,uid,created) VALUES(?,?,?)', tokHash(t), uid, Date.now());
  return { token: t, uid, admin: ADMINS.has(handle) };
}, true);

R('POST', '/api/login', async ({ body, ip }) => {
  limit('login:' + ip, 20, 6e5);
  const u = get('SELECT * FROM users WHERE handle=?', String(body.handle || '').toLowerCase().trim());
  let ok = false;
  if (u) { const [s, h] = u.pass.split(':'); ok = crypto.timingSafeEqual(await scrypt(String(body.password || ''), Buffer.from(s, 'hex'), 32), Buffer.from(h, 'hex')); }
  else await scrypt('x', 'y'.repeat(16), 32);
  if (!ok) fail(401, 'Pseudo ou mot de passe incorrect.');
  const t = crypto.randomBytes(32).toString('base64url');
  run('INSERT INTO sessions(token,uid,created) VALUES(?,?,?)', tokHash(t), u.id, Date.now());
  return { token: t, uid: u.id, admin: ADMINS.has(u.handle.toLowerCase()) };
}, true);

R('GET', '/api/me', ({ me }) => ({ uid: me.id, admin: ADMINS.has(me.handle.toLowerCase()) }));

R('GET', '/api/col', ({ query }) => {
  const segs = parsePath(query.get('path'), false), parent = segs.join('/');
  const v = (get('SELECT v FROM colver WHERE parent=?', parent) || { v: 0 }).v;
  if (String(v) === query.get('v')) return { same: true };
  return { v, docs: all('SELECT path, data FROM docs WHERE parent=?', parent).map(r => ({ id: r.path.slice(parent.length + 1), data: JSON.parse(r.data) })) };
});
R('GET', '/api/doc', ({ query }) => {
  const p = parsePath(query.get('path'), true).join('/');
  const r = get('SELECT data FROM docs WHERE path=?', p);
  return { data: r ? JSON.parse(r.data) : null };
});
function canWrite(me, segs) { return segs[1] === me.id || ADMINS.has(me.handle.toLowerCase()); }
R('PUT', '/api/doc', ({ me, query, body }) => {
  limit('w:' + me.id, 900, 6e5);
  const segs = parsePath(query.get('path'), true);
  if (!canWrite(me, segs)) fail(403, 'Tu ne peux modifier que tes propres données.');
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) fail(400, 'Document invalide.');
  const s = JSON.stringify(body.data);
  if (s.length > MAX_DOC) fail(413, 'Document trop lourd.');
  writeDoc(segs.join('/'), s);
  return { ok: true };
});
R('DELETE', '/api/doc', ({ me, query }) => {
  const segs = parsePath(query.get('path'), true);
  if (!canWrite(me, segs)) fail(403, 'Tu ne peux modifier que tes propres données.');
  writeDoc(segs.join('/'), null);
  return { ok: true };
});

/* Page : app.html enveloppée comme sur claude.ai */
const SHELL_HEAD = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0b0b0f"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Reign"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.webmanifest"><style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body>`;
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const MIME = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
const sec = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > MAX_DOC + 4096) { reject(new HttpError(413, 'Requête trop volumineuse.')); req.destroy(); } else ch.push(c); });
    req.on('end', () => { if (!ch.length) return resolve({}); try { const v = JSON.parse(Buffer.concat(ch).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); } catch { reject(new HttpError(400, 'JSON invalide.')); } });
    req.on('error', reject);
  });
}
const json = (res, s, o) => { res.writeHead(s, { ...sec, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      const r = routes.find(x => x.m === req.method && x.p === url.pathname);
      if (!r) return json(res, 404, { error: 'Route inconnue.' });
      const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
      let me = null; const a = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      if (a) me = get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=?', tokHash(a[1])) || null;
      if (!r.open && !me) fail(401, 'Connecte-toi pour continuer.');
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      return json(res, 200, await r.f({ me, body, query: url.searchParams, ip }));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, sec); return res.end(); }
    const name = path.basename(url.pathname);
    if (name && name !== 'app.html' && MIME[path.extname(name)] && fs.existsSync(path.join(PUBLIC, name))) {
      res.writeHead(200, { ...sec, 'Content-Type': MIME[path.extname(name)], 'Cache-Control': 'public, max-age=3600' });
      return fs.createReadStream(path.join(PUBLIC, name)).pipe(res);
    }
    const page = SHELL_HEAD + fs.readFileSync(path.join(PUBLIC, 'app.html'), 'utf8') + '</body></html>';
    res.writeHead(200, { ...sec, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': CSP });
    res.end(page);
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    console.error(e); return json(res, 500, { error: 'Erreur du serveur, réessaie.' });
  }
}).listen(PORT, () => console.log(`Reign en ligne sur http://localhost:${PORT} (données : ${DATA_DIR})`));
