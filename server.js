'use strict';
/* =========================================================
   ORBI — serveur (Node.js ≥ 22.13, aucune dépendance externe)
   - API JSON sous /api
   - Base SQLite (node:sqlite) dans DATA_DIR/orbi.db
   - Photos dans DATA_DIR/uploads
   - Sert le site (dossier public/)
   ========================================================= */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS = path.join(DATA_DIR, 'uploads');
const PUBLIC = path.join(__dirname, 'public');
const SPOT_TZ = process.env.SPOT_TZ || 'Europe/Paris';
const ADMINS = new Set((process.env.ADMIN_HANDLES || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';
fs.mkdirSync(UPLOADS, { recursive: true });

const scrypt = promisify(crypto.scrypt);

/* ---------- Thèmes du Spot (identiques côté client) ---------- */
const THEMES = [
  { n: 'Golden hour', d: "La lumière dorée de fin de journée. Montre-nous ton plus beau ciel.", k: ['sunset', 'desert', 'ocean'] },
  { n: 'Reflets', d: "Eau, vitres, flaques : tout ce qui dédouble le monde.", k: ['lake', 'ocean', 'city'] },
  { n: 'Nuit étoilée', d: "Quand la ville dort, le ciel se réveille.", k: ['night'] },
  { n: 'Ma ville', d: "Ton quartier, tes rues, ta vue préférée.", k: ['city'] },
  { n: 'Horizon', d: "Une ligne, deux mondes. Montre-nous ton horizon.", k: ['ocean', 'desert', 'sunset'] },
  { n: 'Couleurs vives', d: "Sature tout. Plus c'est vif, mieux c'est.", k: ['abstract'] },
  { n: 'Sommets', d: "Crêtes, pics et grands espaces.", k: ['sunset', 'lake', 'forest'] },
  { n: 'Forêt', d: "Arbres, brume et chemins secrets.", k: ['forest'] },
  { n: 'Minimalisme', d: "Moins de choses, plus d'émotion.", k: ['desert', 'abstract'] },
  { n: 'Bleu', d: "Toutes les nuances, du ciel à l'océan.", k: ['ocean', 'night', 'lake'] },
];
const KINDS = ['sunset', 'ocean', 'night', 'city', 'desert', 'abstract', 'forest', 'lake'];
const FILTERS = ['none', 'eclat', 'ambre', 'givre', 'noir', 'reve', 'retro', 'neon'];
const RESERVED = new Set(['orbi', 'admin', 'api', 'uploads', 'support', 'moderation', 'root', 'system', 'help']);

/* ---------- Dates (fuseau du Spot) ---------- */
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: SPOT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hmsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: SPOT_TZ, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function dayKey(t = Date.now()) {
  const p = Object.fromEntries(dayFmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function endOfDay(t = Date.now()) {
  const p = Object.fromEntries(hmsFmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  const since = (+p.hour) * 3600 + (+p.minute) * 60 + (+p.second);
  return t - (t % 1000) + (86400 - since) * 1000;
}
const shiftDay = (k, n) => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const themeOf = k => { const [y, m, d] = k.split('-').map(Number); return THEMES[Math.round(Date.UTC(y, m - 1, d) / 864e5) % THEMES.length]; };
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/* ---------- Base de données ---------- */
const db = new DatabaseSync(path.join(DATA_DIR, 'orbi.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL COLLATE NOCASE, name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '',
  c1 TEXT NOT NULL DEFAULT '#2F7BFF', c2 TEXT NOT NULL DEFAULT '#8B5CF6', photo TEXT, verified INTEGER NOT NULL DEFAULT 0,
  pass TEXT, created INTEGER NOT NULL, orbes INTEGER NOT NULL DEFAULT 0, streak_n INTEGER NOT NULL DEFAULT 0, streak_last TEXT,
  srch TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS posts(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, img TEXT, scene_k TEXT, scene_s INTEGER,
  filter TEXT NOT NULL DEFAULT 'none', caption TEXT NOT NULL DEFAULT '', loc TEXT NOT NULL DEFAULT '', spot_day TEXT, created INTEGER NOT NULL,
  srch TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS posts_created ON posts(created DESC);
CREATE INDEX IF NOT EXISTS posts_user ON posts(user_id, created DESC);
CREATE INDEX IF NOT EXISTS posts_spot ON posts(spot_day);
CREATE UNIQUE INDEX IF NOT EXISTS posts_one_spot ON posts(spot_day, user_id) WHERE spot_day IS NOT NULL;
CREATE TABLE IF NOT EXISTS likes(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created INTEGER NOT NULL, PRIMARY KEY(user_id, post_id));
CREATE INDEX IF NOT EXISTS likes_post ON likes(post_id);
CREATE TABLE IF NOT EXISTS saves(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created INTEGER NOT NULL, PRIMARY KEY(user_id, post_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, text TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id, id);
CREATE TABLE IF NOT EXISTS follows(follower INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, followee INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL, PRIMARY KEY(follower, followee));
CREATE INDEX IF NOT EXISTS follows_followee ON follows(followee);
CREATE TABLE IF NOT EXISTS stories(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, img TEXT, scene_k TEXT, scene_s INTEGER, filter TEXT NOT NULL DEFAULT 'none', cap TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS stories_created ON stories(created);
CREATE TABLE IF NOT EXISTS votes(day TEXT NOT NULL, voter INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created INTEGER NOT NULL, PRIMARY KEY(day, voter, post_id));
CREATE INDEX IF NOT EXISTS votes_post ON votes(post_id);
CREATE TABLE IF NOT EXISTS notifs(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, actor INTEGER REFERENCES users(id) ON DELETE CASCADE, type TEXT NOT NULL, post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE, extra TEXT, created INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS notifs_user ON notifs(user_id, id DESC);
CREATE TABLE IF NOT EXISTS results(day TEXT PRIMARY KEY, post_id INTEGER, user_id INTEGER, votes INTEGER NOT NULL, n INTEGER NOT NULL, theme TEXT NOT NULL, img TEXT, scene_k TEXT, scene_s INTEGER, filter TEXT);
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, reporter INTEGER, post_id INTEGER, reason TEXT, created INTEGER NOT NULL);
`);
const stmts = new Map();
const st = sql => { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s); } return s; };
const all = (sql, ...a) => st(sql).all(...a);
const get = (sql, ...a) => st(sql).get(...a);
const run = (sql, ...a) => st(sql).run(...a);
function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

/* ---------- Compte officiel ---------- */
let ORBI = get('SELECT * FROM users WHERE handle=?', 'orbi');
if (!ORBI) {
  run(`INSERT INTO users(handle,name,bio,c1,c2,verified,created,srch) VALUES('orbi','Orbi',?, '#2F7BFF','#F0386B',1,?,?)`,
    "Le compte officiel.\nChaque jour, une photo fait la Une.", Date.now(), 'orbi orbi');
  ORBI = get('SELECT * FROM users WHERE handle=?', 'orbi');
}
if (!get('SELECT 1 x FROM posts WHERE user_id=?', ORBI.id)) {
  const cap = "Bienvenue sur Orbi 💫 Chaque jour, un thème. Chaque nuit à minuit, la photo la plus votée devient la Une : la première chose que tout le monde voit en ouvrant l'app. Demain, ça peut être toi. #spot #lune";
  run('INSERT INTO posts(user_id,scene_k,scene_s,caption,created,srch) VALUES(?,?,?,?,?,?)', ORBI.id, 'abstract', 777, cap, Date.now(), norm(cap));
}

/* ---------- Utilitaires ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (s, m) => { throw new HttpError(s, m); };
const pubUser = u => u ? ({ id: u.id, handle: u.handle, name: u.name, c: [u.c1, u.c2], photo: u.photo || null, v: !!u.verified }) : null;
const joinedUser = r => r.handle == null ? null : ({ id: r.uid ?? r.user_id, handle: r.handle, name: r.name, c: [r.c1, r.c2], photo: r.uphoto || null, v: !!r.verified });
const deletedUser = { id: 0, handle: 'compte supprimé', name: '?', c: ['#9aa0a6', '#5f6368'], photo: null, v: false };
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
const isColor = c => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
const likeArg = s => '%' + s.replace(/[\\%_]/g, m => '\\' + m) + '%';
const tagsOf = s => (String(s).match(/#[\p{L}\p{N}_]+/gu) || []).map(t => t.toLowerCase());

const RL = new Map();
function limit(key, max, win) {
  const now = Date.now(); let e = RL.get(key);
  if (!e || e.reset < now) { e = { n: 0, reset: now + win }; RL.set(key, e); }
  if (++e.n > max) fail(429, 'Trop de tentatives, réessaie dans quelques minutes.');
}
setInterval(() => { const now = Date.now(); for (const [k, v] of RL) if (v.reset < now) RL.delete(k); }, 60000).unref();

async function hashPass(p) { const salt = crypto.randomBytes(16); const h = await scrypt(p, salt, 32); return salt.toString('hex') + ':' + h.toString('hex'); }
async function checkPass(p, stored) {
  if (!stored) { await scrypt(p, 'x'.repeat(16), 32); return false; }
  const [s, h] = stored.split(':'); const hh = await scrypt(p, Buffer.from(s, 'hex'), 32);
  return crypto.timingSafeEqual(hh, Buffer.from(h, 'hex'));
}
const tokHash = t => crypto.createHash('sha256').update(t).digest('hex');
function newSession(uid) { const t = crypto.randomBytes(32).toString('base64url'); run('INSERT INTO sessions(token,user_id,created) VALUES(?,?,?)', tokHash(t), uid, Date.now()); return t; }

function saveImage(dataUrl, maxBytes = 5 * 1024 * 1024) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) fail(400, 'Image invalide.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) fail(413, 'Image trop lourde.');
  const ok = m[1] === 'jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    : m[1] === 'png' ? buf.toString('hex', 0, 8) === '89504e470d0a1a0a'
    : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (!ok) fail(400, 'Image invalide.');
  const name = crypto.randomBytes(16).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  fs.writeFileSync(path.join(UPLOADS, name), buf);
  return '/uploads/' + name;
}
function rmImage(url) {
  if (!url || !url.startsWith('/uploads/')) return;
  const n = get(`SELECT (SELECT COUNT(*) FROM posts WHERE img=?1)+(SELECT COUNT(*) FROM stories WHERE img=?1)+(SELECT COUNT(*) FROM results WHERE img=?1)+(SELECT COUNT(*) FROM users WHERE photo=?1) n`, url).n;
  if (!n) fs.rm(path.join(UPLOADS, path.basename(url)), () => {});
}
function notify(uid, actor, type, postId = null, extra = null) {
  if (uid === actor && type !== 'welcome') return;
  run('INSERT INTO notifs(user_id,actor,type,post_id,extra,created) VALUES(?,?,?,?,?,?)', uid, actor, type, postId, extra == null ? null : JSON.stringify(extra), Date.now());
}

/* ---------- Publications ---------- */
const POST_SQL = `SELECT p.*, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified,
  (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id) AS likes,
  (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id) AS ncom,
  EXISTS(SELECT 1 FROM likes l WHERE l.post_id=p.id AND l.user_id=$me) AS liked,
  EXISTS(SELECT 1 FROM saves s WHERE s.post_id=p.id AND s.user_id=$me) AS saved
  FROM posts p JOIN users u ON u.id=p.user_id`;
function fmtPost(r, me) {
  const c = get('SELECT c.text, u.handle FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=? ORDER BY c.id DESC LIMIT 1', r.id);
  return {
    id: r.id, user: { id: r.user_id, handle: r.handle, name: r.name, c: [r.c1, r.c2], photo: r.uphoto || null, v: !!r.verified },
    img: r.img || null, scene: r.scene_k ? { k: r.scene_k, s: r.scene_s } : null, filter: r.filter, caption: r.caption, loc: r.loc,
    t: r.created, likes: r.likes, liked: !!r.liked, saved: !!r.saved, ncom: r.ncom, spot: r.spot_day || null,
    mine: r.user_id === me, last: c ? { handle: c.handle, text: c.text } : null,
  };
}
function postsWhere(where, params, me, order = 'p.created DESC', lim = 20) {
  return all(`${POST_SQL} WHERE ${where} ORDER BY ${order} LIMIT ${Math.min(Math.max(1, lim | 0), 200)}`, { ...params, $me: me }).map(r => fmtPost(r, me));
}
function postById(id, me) { const r = get(`${POST_SQL} WHERE p.id=$id`, { $me: me, $id: id }); return r ? fmtPost(r, me) : null; }

/* ---------- Le Spot ---------- */
function boardOf(day) {
  return all(`SELECT p.id, p.user_id, p.img, p.scene_k, p.scene_s, p.filter, p.created, COUNT(v.voter) AS votes
    FROM posts p LEFT JOIN votes v ON v.post_id=p.id AND v.day=p.spot_day
    WHERE p.spot_day=? GROUP BY p.id ORDER BY votes DESC, p.created ASC`, day);
}
let checkedDay = null;
function finalize() {
  const today = dayKey();
  if (checkedDay === today) return;
  const days = all('SELECT DISTINCT spot_day AS d FROM posts WHERE spot_day IS NOT NULL AND spot_day<? AND spot_day NOT IN (SELECT day FROM results)', today);
  for (const { d } of days) {
    const b = boardOf(d); if (!b.length) continue;
    const w = b[0], th = themeOf(d).n;
    tx(() => {
      run('INSERT OR IGNORE INTO results(day,post_id,user_id,votes,n,theme,img,scene_k,scene_s,filter) VALUES(?,?,?,?,?,?,?,?,?,?)',
        d, w.id, w.user_id, w.votes, b.length, th, w.img, w.scene_k, w.scene_s, w.filter);
      run('UPDATE users SET orbes=orbes+100 WHERE id=?', w.user_id);
      b.forEach((e, i) => notify(e.user_id, ORBI.id, i === 0 ? 'spot_win' : 'spot_result', e.id, { theme: th, rank: i + 1, n: b.length, day: d }));
    });
  }
  checkedDay = today;
}
function pickDuel(day, me) {
  const fresh = all('SELECT id FROM posts WHERE spot_day=? AND user_id<>? AND id NOT IN (SELECT post_id FROM votes WHERE day=? AND voter=?) ORDER BY RANDOM() LIMIT 2', day, me, day, me).map(r => r.id);
  if (!fresh.length) return null;
  if (fresh.length === 1) {
    const other = get('SELECT id FROM posts WHERE spot_day=? AND user_id<>? AND id<>? ORDER BY RANDOM() LIMIT 1', day, me, fresh[0]);
    if (!other) return null;
    fresh.push(other.id);
  }
  return fresh.map(id => postById(id, me));
}

/* ---------- Session courante ---------- */
function meInfo(u) {
  const today = dayKey(), th = themeOf(today);
  return {
    user: pubUser(u), bio: u.bio, orbes: u.orbes, streak: u.streak_n,
    unread: get('SELECT COUNT(*) AS n FROM notifs WHERE user_id=? AND read=0', u.id).n,
    day: today, theme: th, endsAt: endOfDay(), now: Date.now(),
    joined: !!get('SELECT 1 AS x FROM posts WHERE spot_day=? AND user_id=?', today, u.id),
    admin: ADMINS.has(u.handle.toLowerCase()),
  };
}
function daily(u) {
  const today = dayKey();
  if (u.streak_last === today) return false;
  const n = u.streak_last === shiftDay(today, -1) ? u.streak_n + 1 : 1;
  run('UPDATE users SET streak_n=?, streak_last=?, orbes=orbes+5 WHERE id=?', n, today, u.id);
  u.streak_n = n; u.streak_last = today; u.orbes += 5;
  return true;
}
function validHandle(h) {
  h = String(h || '').toLowerCase().trim();
  if (!/^[a-z0-9._]{3,24}$/.test(h)) fail(400, "Nom d'utilisateur : 3 à 24 caractères (lettres, chiffres, . et _).");
  if (RESERVED.has(h)) fail(409, 'Ce nom est réservé.');
  return h;
}

/* ---------- Routes ---------- */
const routes = [];
const R = (m, p, f, open = false) => routes.push({ m, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), f, open });

R('POST', '/api/signup', async ({ body, ip }) => {
  limit('signup:' + ip, 10, 36e5);
  finalize();
  const name = str(body.name, 40); if (!name) fail(400, 'Ton prénom ?');
  const handle = validHandle(body.handle);
  const pass = String(body.password || '');
  if (pass.length < 8) fail(400, 'Mot de passe : 8 caractères minimum.');
  if (pass.length > 200) fail(400, 'Mot de passe trop long.');
  const c = Array.isArray(body.c) && isColor(body.c[0]) && isColor(body.c[1]) ? body.c : ['#2F7BFF', '#8B5CF6'];
  if (get('SELECT 1 AS x FROM users WHERE handle=?', handle)) fail(409, "Ce nom d'utilisateur est déjà pris.");
  const hp = await hashPass(pass);
  const u = tx(() => {
    const r = run('INSERT INTO users(handle,name,c1,c2,pass,created,srch) VALUES(?,?,?,?,?,?,?)', handle, name, c[0], c[1], hp, Date.now(), norm(name + ' ' + handle));
    const id = Number(r.lastInsertRowid);
    run('INSERT OR IGNORE INTO follows(follower,followee,created) VALUES(?,?,?)', id, ORBI.id, Date.now());
    notify(id, ORBI.id, 'welcome', null, { name, theme: themeOf(dayKey()).n });
    return get('SELECT * FROM users WHERE id=?', id);
  });
  daily(u);
  return { token: newSession(u.id), me: meInfo(u) };
}, true);

R('POST', '/api/login', async ({ body, ip }) => {
  limit('login:' + ip, 20, 6e5);
  finalize();
  const handle = String(body.handle || '').toLowerCase().trim().replace(/^@/, '');
  const u = get('SELECT * FROM users WHERE handle=?', handle);
  if (!(await checkPass(String(body.password || ''), u && u.pass))) fail(401, "Nom d'utilisateur ou mot de passe incorrect.");
  const up = daily(u);
  return { token: newSession(u.id), me: { ...meInfo(u), streakUp: up } };
}, true);

R('POST', '/api/logout', ({ token }) => { run('DELETE FROM sessions WHERE token=?', tokHash(token)); return { ok: true }; });

R('GET', '/api/me', ({ me }) => { finalize(); const up = daily(me); return { ...meInfo(me), streakUp: up }; });

R('PATCH', '/api/me', ({ me, body }) => {
  const sets = [], args = [];
  if (body.name !== undefined) { const n = str(body.name, 40); if (!n) fail(400, 'Nom invalide.'); sets.push('name=?'); args.push(n); me.name = n; }
  if (body.handle !== undefined) {
    const h = validHandle(body.handle);
    if (h !== me.handle.toLowerCase() && get('SELECT 1 AS x FROM users WHERE handle=?', h)) fail(409, 'Ce nom est déjà pris.');
    sets.push('handle=?'); args.push(h); me.handle = h;
  }
  if (body.bio !== undefined) { sets.push('bio=?'); args.push(str(body.bio, 150)); }
  if (body.c !== undefined) { if (!Array.isArray(body.c) || !isColor(body.c[0]) || !isColor(body.c[1])) fail(400, 'Couleur invalide.'); sets.push('c1=?', 'c2=?'); args.push(body.c[0], body.c[1]); }
  let old = null;
  if (body.photo !== undefined) { old = me.photo; sets.push('photo=?'); args.push(body.photo === null ? null : saveImage(body.photo, 2 * 1024 * 1024)); }
  sets.push('srch=?'); args.push(norm(me.name + ' ' + me.handle));
  run(`UPDATE users SET ${sets.join(',')} WHERE id=?`, ...args, me.id);
  if (old) rmImage(old);
  return meInfo(get('SELECT * FROM users WHERE id=?', me.id));
});

R('DELETE', '/api/me', async ({ me, body }) => {
  if (!(await checkPass(String(body.password || ''), me.pass))) fail(401, 'Mot de passe incorrect.');
  const imgs = all('SELECT img FROM posts WHERE user_id=?1 UNION SELECT img FROM stories WHERE user_id=?1', me.id).map(r => r.img);
  imgs.push(me.photo);
  run('DELETE FROM users WHERE id=?', me.id);
  imgs.forEach(rmImage);
  return { ok: true };
});

R('GET', '/api/home', ({ me, query }) => {
  finalize();
  const today = dayKey();
  const r = get(`SELECT r.*, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified FROM results r LEFT JOIN users u ON u.id=r.user_id ORDER BY r.day DESC LIMIT 1`);
  const une = r ? fmtResult(r) : null;
  return {
    une,
    today: { theme: themeOf(today), endsAt: endOfDay(), count: get('SELECT COUNT(*) AS n FROM posts WHERE spot_day=?', today).n, joined: !!get('SELECT 1 AS x FROM posts WHERE spot_day=? AND user_id=?', today, me.id) },
    stories: storiesFor(me.id),
    posts: feed(me.id, query.get('mode'), null),
  };
});
function fmtResult(r) {
  return { day: r.day, theme: r.theme, votes: r.votes, n: r.n, user: joinedUser(r) || deletedUser, img: r.img, scene: r.scene_k ? { k: r.scene_k, s: r.scene_s } : null, filter: r.filter, post: r.post_id && get('SELECT 1 AS x FROM posts WHERE id=?', r.post_id) ? r.post_id : null };
}
function feed(me, mode, before) {
  const b = Number(before) || 9e15;
  if (mode === 'follow') return postsWhere('p.created<$b AND (p.user_id=$me OR p.user_id IN (SELECT followee FROM follows WHERE follower=$me))', { $b: b }, me);
  if (mode === 'spot') return postsWhere('p.created<$b AND p.spot_day IS NOT NULL', { $b: b }, me);
  return postsWhere('p.created<$b', { $b: b }, me);
}
function storiesFor(me) {
  const rows = all(`SELECT s.*, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified,
      (s.user_id=$me) AS isme, EXISTS(SELECT 1 FROM follows f WHERE f.follower=$me AND f.followee=s.user_id) AS fol
    FROM stories s JOIN users u ON u.id=s.user_id WHERE s.created>$since
    ORDER BY isme DESC, fol DESC, s.user_id, s.created ASC`, { $me: me, $since: Date.now() - 864e5 });
  const groups = [], idx = new Map();
  for (const r of rows) {
    if (!idx.has(r.user_id)) { idx.set(r.user_id, groups.length); groups.push({ user: joinedUser(r), items: [] }); }
    groups[idx.get(r.user_id)].items.push({ id: r.id, img: r.img, scene: r.scene_k ? { k: r.scene_k, s: r.scene_s } : null, filter: r.filter, cap: r.cap, t: r.created });
  }
  return groups.slice(0, 60);
}

R('GET', '/api/feed', ({ me, query }) => ({ posts: feed(me.id, query.get('mode'), query.get('before')) }));

R('GET', '/api/posts/:id', ({ me, params }) => { const p = postById(+params.id, me.id); if (!p) fail(404, "Cette publication n'existe plus."); return p; });

R('POST', '/api/posts', ({ me, body }) => {
  limit('post:' + me.id, 30, 36e5);
  let img = null, scene = null;
  if (body.img) img = saveImage(body.img);
  else if (body.scene && KINDS.includes(body.scene.k) && Number.isInteger(body.scene.s) && body.scene.s >= 0 && body.scene.s < 2 ** 31) scene = body.scene;
  else fail(400, 'Ajoute une photo.');
  const filter = FILTERS.includes(body.filter) ? body.filter : 'none';
  const caption = str(body.caption, 2200), loc = str(body.loc, 60), now = Date.now(), today = dayKey();
  const spot = !!body.spot && !get('SELECT 1 AS x FROM posts WHERE spot_day=? AND user_id=?', today, me.id);
  const id = tx(() => {
    const r = run('INSERT INTO posts(user_id,img,scene_k,scene_s,filter,caption,loc,spot_day,created,srch) VALUES(?,?,?,?,?,?,?,?,?,?)',
      me.id, img, scene && scene.k, scene && scene.s, filter, caption, loc, spot ? today : null, now, norm(caption + ' ' + loc));
    if (body.story) run('INSERT INTO stories(user_id,img,scene_k,scene_s,filter,cap,created) VALUES(?,?,?,?,?,?,?)', me.id, img, scene && scene.k, scene && scene.s, filter, caption.slice(0, 140), now);
    run('UPDATE users SET orbes=orbes+? WHERE id=?', spot ? 35 : 10, me.id);
    return Number(r.lastInsertRowid);
  });
  return { post: postById(id, me.id), spot, gained: spot ? 35 : 10 };
});

R('DELETE', '/api/posts/:id', ({ me, params }) => {
  const p = get('SELECT * FROM posts WHERE id=?', +params.id); if (!p) fail(404, 'Introuvable.');
  if (p.user_id !== me.id && !ADMINS.has(me.handle.toLowerCase())) fail(403, 'Action non autorisée.');
  run('DELETE FROM posts WHERE id=?', p.id);
  rmImage(p.img);
  return { ok: true };
});

R('POST', '/api/posts/:id/like', ({ me, params, body }) => {
  const p = get('SELECT id, user_id FROM posts WHERE id=?', +params.id); if (!p) fail(404, 'Introuvable.');
  if (body.like) {
    const r = run('INSERT OR IGNORE INTO likes(user_id,post_id,created) VALUES(?,?,?)', me.id, p.id, Date.now());
    if (r.changes) { run("DELETE FROM notifs WHERE user_id=? AND actor=? AND type='like' AND post_id=?", p.user_id, me.id, p.id); notify(p.user_id, me.id, 'like', p.id); }
  } else {
    run('DELETE FROM likes WHERE user_id=? AND post_id=?', me.id, p.id);
    run("DELETE FROM notifs WHERE user_id=? AND actor=? AND type='like' AND post_id=? AND read=0", p.user_id, me.id, p.id);
  }
  return { liked: !!body.like, likes: get('SELECT COUNT(*) AS n FROM likes WHERE post_id=?', p.id).n };
});

R('POST', '/api/posts/:id/save', ({ me, params, body }) => {
  if (!get('SELECT 1 AS x FROM posts WHERE id=?', +params.id)) fail(404, 'Introuvable.');
  if (body.save) run('INSERT OR IGNORE INTO saves(user_id,post_id,created) VALUES(?,?,?)', me.id, +params.id, Date.now());
  else run('DELETE FROM saves WHERE user_id=? AND post_id=?', me.id, +params.id);
  return { saved: !!body.save };
});

R('POST', '/api/posts/:id/report', ({ me, params, body }) => {
  limit('report:' + me.id, 20, 36e5);
  run('INSERT INTO reports(reporter,post_id,reason,created) VALUES(?,?,?,?)', me.id, +params.id, str(body.reason, 300), Date.now());
  return { ok: true };
});

R('GET', '/api/posts/:id/comments', ({ me, params }) => {
  const post = postById(+params.id, me.id); if (!post) fail(404, "Cette publication n'existe plus.");
  const isAdmin = ADMINS.has(me.handle.toLowerCase());
  const comments = all(`SELECT c.*, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=? ORDER BY c.id ASC LIMIT 500`, post.id)
    .map(c => ({ id: c.id, user: joinedUser(c), text: c.text, t: c.created, canDelete: c.user_id === me.id || post.mine || isAdmin }));
  return { post, comments };
});

R('POST', '/api/posts/:id/comments', ({ me, params, body }) => {
  limit('comment:' + me.id, 60, 6e5);
  const p = get('SELECT id, user_id FROM posts WHERE id=?', +params.id); if (!p) fail(404, 'Introuvable.');
  const text = str(body.text, 300); if (!text) fail(400, 'Commentaire vide.');
  run('INSERT INTO comments(post_id,user_id,text,created) VALUES(?,?,?,?)', p.id, me.id, text, Date.now());
  notify(p.user_id, me.id, 'comment', p.id, { text: text.slice(0, 80) });
  return { ok: true };
});

R('DELETE', '/api/comments/:id', ({ me, params }) => {
  const c = get('SELECT c.*, p.user_id AS owner FROM comments c JOIN posts p ON p.id=c.post_id WHERE c.id=?', +params.id); if (!c) fail(404, 'Introuvable.');
  if (c.user_id !== me.id && c.owner !== me.id && !ADMINS.has(me.handle.toLowerCase())) fail(403, 'Action non autorisée.');
  run('DELETE FROM comments WHERE id=?', c.id);
  return { ok: true };
});

R('GET', '/api/users/:h', ({ me, params }) => {
  const u = get('SELECT * FROM users WHERE handle=?', decodeURIComponent(params.h)); if (!u) fail(404, "Ce compte n'existe pas.");
  const isMe = u.id === me.id;
  const out = {
    user: pubUser(u), bio: u.bio, isMe,
    following: !!get('SELECT 1 AS x FROM follows WHERE follower=? AND followee=?', me.id, u.id),
    counts: {
      posts: get('SELECT COUNT(*) AS n FROM posts WHERE user_id=?', u.id).n,
      followers: get('SELECT COUNT(*) AS n FROM follows WHERE followee=?', u.id).n,
      following: get('SELECT COUNT(*) AS n FROM follows WHERE follower=?', u.id).n,
    },
    posts: postsWhere('p.user_id=$uid', { $uid: u.id }, me.id, 'p.created DESC', 120),
    stories: storiesFor(me.id).filter(g => g.user.id === u.id),
  };
  if (isMe) out.stats = { orbes: u.orbes, streak: u.streak_n, wins: get('SELECT COUNT(*) AS n FROM results WHERE user_id=?', u.id).n, spots: get('SELECT COUNT(*) AS n FROM posts WHERE user_id=? AND spot_day IS NOT NULL', u.id).n };
  return out;
});

R('POST', '/api/users/:h/follow', ({ me, params, body }) => {
  const u = get('SELECT id FROM users WHERE handle=?', decodeURIComponent(params.h)); if (!u) fail(404, "Ce compte n'existe pas.");
  if (u.id === me.id) fail(400, 'Tu ne peux pas te suivre toi-même.');
  if (body.follow) {
    const r = run('INSERT OR IGNORE INTO follows(follower,followee,created) VALUES(?,?,?)', me.id, u.id, Date.now());
    if (r.changes) { run("DELETE FROM notifs WHERE user_id=? AND actor=? AND type='follow'", u.id, me.id); notify(u.id, me.id, 'follow'); }
  } else run('DELETE FROM follows WHERE follower=? AND followee=?', me.id, u.id);
  return { following: !!body.follow };
});

R('GET', '/api/saved', ({ me }) => ({ posts: postsWhere('p.id IN (SELECT post_id FROM saves WHERE user_id=$me)', {}, me.id, 'p.created DESC', 200) }));

R('GET', '/api/suggestions', ({ me }) => ({
  users: all(`SELECT u.*, (SELECT COUNT(*) FROM follows f WHERE f.followee=u.id) AS nf FROM users u
    WHERE u.id<>?1 AND u.id NOT IN (SELECT followee FROM follows WHERE follower=?1) ORDER BY nf DESC, u.created DESC LIMIT 8`, me.id).map(pubUser),
}));

function trendingTags(n = 14) {
  const m = new Map();
  for (const r of all('SELECT caption, created FROM posts ORDER BY created DESC LIMIT 600')) {
    const w = 1 + Math.max(0, 7 - (Date.now() - r.created) / 864e5) / 7;
    for (const t of new Set(tagsOf(r.caption))) m.set(t, (m.get(t) || 0) + w);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(x => x[0]);
}
R('GET', '/api/explore', ({ me }) => ({
  tags: trendingTags(),
  posts: postsWhere('p.created>$since', { $since: Date.now() - 30 * 864e5 }, me.id, 'likes DESC, p.created DESC', 60),
}));

R('GET', '/api/search', ({ me, query }) => {
  const raw = str(query.get('q'), 80), nq = norm(raw.replace(/^[#@]/, ''));
  if (!nq) return { people: [], tags: [], posts: [] };
  const q = likeArg(nq);
  const people = all("SELECT * FROM users WHERE srch LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\' ORDER BY (handle=?2) DESC, verified DESC LIMIT 30", q, nq).map(pubUser);
  const posts = postsWhere("p.srch LIKE $q ESCAPE '\\' OR u.handle LIKE $q ESCAPE '\\'", { $q: q }, me.id, 'likes DESC, p.created DESC', 60);
  const counts = new Map();
  for (const r of all("SELECT caption FROM posts WHERE srch LIKE ? ESCAPE '\\' LIMIT 1000", likeArg('#' + nq)))
    for (const t of new Set(tagsOf(r.caption))) if (norm(t).includes(nq)) counts.set(t, (counts.get(t) || 0) + 1);
  const tags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([tag, n]) => ({ tag, n }));
  return { people, tags, posts };
});

R('GET', '/api/spot', ({ me }) => {
  finalize();
  const day = dayKey(), b = boardOf(day);
  const ps = b.length ? postsWhere('p.id IN (SELECT value FROM json_each($ids))', { $ids: JSON.stringify(b.map(e => e.id)) }, me.id, 'p.id', 500) : [];
  const byId = new Map(ps.map(p => [p.id, p]));
  const board = b.map(e => ({ post: byId.get(e.id), votes: e.votes })).filter(e => e.post);
  const mi = board.findIndex(e => e.post.user.id === me.id);
  const fame = all(`SELECT r.*, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified FROM results r LEFT JOIN users u ON u.id=r.user_id ORDER BY r.day DESC LIMIT 14`).map(fmtResult);
  return {
    day, theme: themeOf(day), endsAt: endOfDay(), board,
    mine: mi < 0 ? null : { rank: mi + 1, votes: board[mi].votes, post: board[mi].post },
    fame, duel: pickDuel(day, me.id),
    voted: get('SELECT COUNT(*) AS n FROM votes WHERE day=? AND voter=?', day, me.id).n,
  };
});

R('POST', '/api/spot/vote', ({ me, body }) => {
  limit('vote:' + me.id, 300, 36e5);
  const day = dayKey();
  const p = get('SELECT id, user_id FROM posts WHERE id=? AND spot_day=?', +body.post, day);
  if (!p) fail(400, "Cette photo n'est plus en lice.");
  if (p.user_id === me.id) fail(400, 'Tu ne peux pas voter pour toi.');
  const r = run('INSERT OR IGNORE INTO votes(day,voter,post_id,created) VALUES(?,?,?,?)', day, me.id, p.id, Date.now());
  const voted = get('SELECT COUNT(*) AS n FROM votes WHERE day=? AND voter=?', day, me.id).n;
  let gained = 0;
  if (r.changes && voted <= 30) { run('UPDATE users SET orbes=orbes+1 WHERE id=?', me.id); gained = 1; }
  return { voted, gained, orbes: get('SELECT orbes FROM users WHERE id=?', me.id).orbes, duel: pickDuel(day, me.id) };
});

R('GET', '/api/notifs', ({ me }) => {
  const list = all(`SELECT n.*, u.id AS uid, u.handle, u.name, u.c1, u.c2, u.photo AS uphoto, u.verified, p.img AS pimg, p.scene_k, p.scene_s, p.filter AS pfilter
    FROM notifs n LEFT JOIN users u ON u.id=n.actor LEFT JOIN posts p ON p.id=n.post_id WHERE n.user_id=? ORDER BY n.id DESC LIMIT 80`, me.id)
    .map(n => ({ id: n.id, type: n.type, actor: joinedUser(n), extra: n.extra ? JSON.parse(n.extra) : null, t: n.created, read: !!n.read,
      post: n.post_id && (n.pimg || n.scene_k) ? { id: n.post_id, img: n.pimg, scene: n.scene_k ? { k: n.scene_k, s: n.scene_s } : null, filter: n.pfilter } : null }));
  run('UPDATE notifs SET read=1 WHERE user_id=? AND read=0', me.id);
  return { notifs: list };
});

/* ---------- Serveur HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers });
  res.end(body);
}
function json(res, status, obj) { send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); }
function readBody(req, max = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new HttpError(413, 'Requête trop volumineuse.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); } catch { reject(new HttpError(400, 'JSON invalide.')); } });
    req.on('error', reject);
  });
}
function serveFile(res, file, cache) {
  fs.stat(file, (err, s) => {
    if (err || !s.isFile()) return send(res, 404, 'Introuvable', { 'Content-Type': 'text/plain; charset=utf-8' });
    const ext = path.extname(file).toLowerCase();
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': s.size, 'Cache-Control': cache };
    if (ext === '.html') h['Content-Security-Policy'] = CSP;
    res.writeHead(200, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...h });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  try {
    if (p.startsWith('/api/')) {
      const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
      for (const r of routes) {
        if (r.m !== req.method) continue;
        const m = r.re.exec(p); if (!m) continue;
        let me = null, token = null;
        const a = /^Bearer (.+)$/.exec(req.headers.authorization || '');
        if (a) { token = a[1]; me = get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', tokHash(token)) || null; }
        if (!r.open && !me) fail(401, 'Connecte-toi pour continuer.');
        const body = req.method === 'GET' ? {} : await readBody(req);
        const out = await r.f({ req, me, token, body, params: m.groups || {}, query: url.searchParams, ip });
        return json(res, 200, out);
      }
      return json(res, 404, { error: 'Route inconnue.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '');
    if (p.startsWith('/uploads/')) {
      const f = path.join(UPLOADS, path.basename(p));
      return serveFile(res, f, 'public, max-age=31536000, immutable');
    }
    let f = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!f.startsWith(PUBLIC + path.sep)) return send(res, 403, '');
    if (!fs.existsSync(f)) f = path.join(PUBLIC, 'index.html');
    return serveFile(res, f, f.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600');
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    if (String(e && e.message).includes('UNIQUE constraint failed: posts.spot_day')) return json(res, 409, { error: 'Tu as déjà une photo au Spot aujourd’hui.' });
    console.error(e);
    return json(res, 500, { error: 'Erreur du serveur, réessaie.' });
  }
});
server.listen(PORT, () => console.log(`Orbi en ligne sur http://localhost:${PORT}  (données : ${DATA_DIR}, fuseau du Spot : ${SPOT_TZ})`));
