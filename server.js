// House reservation scheduler: one file, no dependencies, data in a single SQLite file.
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// Edit these names to match the house. The keys (A1, A2, B) are stored in the database, so don't change those.
const ROOMS = { A1: 'Guest 1', A2: 'Guest 2', B: 'Den' };
const ALL = 'ALL';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

function isDate(s) {
  return DATE_RE.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
}

function today() {
  return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in the server's local time zone
}

function h(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function isRoom(room) {
  return Object.hasOwn(ROOMS, room) || room === ALL;
}

function roomLabel(room) {
  return room === ALL ? 'Whole house (all rooms)' : ROOMS[room];
}

function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS guests (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      token TEXT UNIQUE            -- NULL once the link is revoked
    );
    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY,
      guest_id INTEGER NOT NULL REFERENCES guests(id),
      room TEXT NOT NULL CHECK (room IN ('A1', 'A2', 'B', 'ALL')),
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,     -- exclusive: the guest leaves this morning
      note TEXT NOT NULL DEFAULT '',
      CHECK (check_in < check_out)
    );
    CREATE TABLE IF NOT EXISTS room_notes (  -- e.g. "being renovated"; shown to guests, doesn't block bookings
      id INTEGER PRIMARY KEY,
      room TEXT NOT NULL CHECK (room IN ('A1', 'A2', 'B', 'ALL')),
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,
      note TEXT NOT NULL,
      CHECK (check_in < check_out)
    );
    CREATE TABLE IF NOT EXISTS family_stays (
      id INTEGER PRIMARY KEY,
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      CHECK (check_in < check_out)
    );
  `);
  return db;
}

// Returns null on success or an error message. The overlap check and insert share one
// transaction so two simultaneous requests can never both get the same room.
function book(db, guestId, room, checkIn, checkOut, note) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const clash = db.prepare(`
      SELECT room, check_in, check_out FROM reservations
      WHERE check_in < ? AND ? < check_out AND (? = 'ALL' OR room = 'ALL' OR room = ?)
      ORDER BY check_in LIMIT 1
    `).get(checkOut, checkIn, room, room);
    if (clash) {
      db.exec('ROLLBACK');
      return `Sorry, ${roomLabel(clash.room)} is already reserved ${clash.check_in} to ${clash.check_out}.`;
    }
    db.prepare('INSERT INTO reservations (guest_id, room, check_in, check_out, note) VALUES (?, ?, ?, ?, ?)')
      .run(guestId, room, checkIn, checkOut, note);
    db.exec('COMMIT');
    return null;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function validStay(checkIn, checkOut) {
  if (!isDate(checkIn) || !isDate(checkOut)) return 'Please choose both dates.';
  if (checkIn >= checkOut) return 'Check-out must be after check-in.';
  return null;
}

// ---------- HTML ----------

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)}</title>
<style>
  body { font: 17px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 1000px; padding: 16px; color: #222; background: #fafaf7; }
  h1 { font-size: 1.6em; margin: .2em 0 .6em; }
  h2 { font-size: 1.2em; margin-top: 1.8em; border-bottom: 1px solid #ddd; }
  form.inline { display: inline; }
  label { display: block; margin: .5em 0 .2em; font-weight: 600; }
  input, select, button { font: inherit; padding: .4em .6em; }
  button { cursor: pointer; border: 1px solid #888; border-radius: 6px; background: #fff; }
  button.primary { background: #2c6e49; color: #fff; border-color: #2c6e49; }
  button.danger { color: #a00; border-color: #c99; }
  .msg { padding: .7em 1em; border-radius: 6px; background: #e6f2ea; border: 1px solid #9c9; }
  .msg.err { background: #fbeaea; border-color: #d99; }
  .row { display: flex; flex-wrap: wrap; gap: 1em; align-items: end; }
  .scroll { overflow-x: auto; }
  table.cal { border-collapse: collapse; font-size: 13px; }
  table.cal th, table.cal td { border: 1px solid #ddd; min-width: 22px; height: 26px; text-align: center; padding: 0 2px; }
  table.cal th.room { text-align: left; white-space: nowrap; padding: 0 8px; background: #fff; position: sticky; left: 0; }
  table.cal .wknd { background: #f0f0ea; }
  table.cal td.taken { background: #e07a5f; color: #fff; }
  table.cal td.family { background: #3d5a80; color: #fff; }
  table.cal td.noted { background: repeating-linear-gradient(45deg, #f2cc8f, #f2cc8f 4px, #fbe7c6 4px, #fbe7c6 8px); font-weight: 700; }
  table.cal td.taken.noted { background: #e07a5f; box-shadow: inset 0 -4px #f2cc8f; }
  table.cal td.today { outline: 2px solid #222; outline-offset: -2px; }
  ul.list { padding-left: 1.2em; } ul.list li { margin: .4em 0; }
  input.link { width: 100%; max-width: 32em; font-size: 14px; }
  .muted { color: #666; }
</style></head><body>${body}</body></html>`;
}

function message(q) {
  if (q.get('ok')) return `<p class="msg" role="status">${h(q.get('ok'))}</p>`;
  if (q.get('err')) return `<p class="msg err" role="alert">${h(q.get('err'))}</p>`;
  return '';
}

function monthParam(q) {
  const m = q.get('m');
  return m && MONTH_RE.test(m) ? m : today().slice(0, 7);
}

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

// Guests' notes are shown only to the admins.
function calendar(db, month, basePath, showNotes = false) {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const first = `${month}-01`, after = `${shiftMonth(month, 1)}-01`;
  const reservations = db.prepare(`
    SELECT r.*, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id
    WHERE r.check_in < ? AND ? < r.check_out ORDER BY r.check_in`).all(after, first);
  const family = db.prepare('SELECT * FROM family_stays WHERE check_in < ? AND ? < check_out').all(after, first);
  const notes = db.prepare('SELECT * FROM room_notes WHERE check_in < ? AND ? < check_out').all(after, first);
  const dates = Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
  const now = today();
  const covers = (s, d) => s.check_in <= d && d < s.check_out;
  const dayClass = d => [new Date(d + 'T00:00:00Z').getUTCDay() % 6 === 0 ? 'wknd' : '', d === now ? 'today' : ''].join(' ');

  const rows = Object.entries(ROOMS).map(([id, label]) => `<tr><th class="room" scope="row">${h(label)}</th>${dates.map(d => {
    const inRoom = s => (s.room === id || s.room === ALL) && covers(s, d);
    const r = reservations.find(inRoom), n = notes.find(inRoom);
    const title = [r?.name, n?.note].filter(Boolean).join(' — ');
    return `<td class="${r ? 'taken' : ''} ${n ? 'noted' : ''} ${dayClass(d)}"${title ? ` title="${h(title)}"` : ''}>${r ? h(r.name.slice(0, 2)) : n ? '!' : ''}</td>`;
  }).join('')}</tr>`);
  rows.push(`<tr><th class="room" scope="row">Family at home</th>${dates.map(d => {
    const f = family.find(f => covers(f, d));
    return f ? `<td class="family ${dayClass(d)}" title="${h(f.note || 'Family home')}">●</td>` : `<td class="${dayClass(d)}"></td>`;
  }).join('')}</tr>`);

  const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const sep = basePath.includes('?') ? '&' : '?';
  return `<h2>${h(label)}</h2>
<p><a href="${basePath}${sep}m=${shiftMonth(month, -1)}">← Previous month</a> &nbsp;·&nbsp; <a href="${basePath}${sep}m=${shiftMonth(month, 1)}">Next month →</a></p>
<div class="scroll"><table class="cal"><thead><tr><th class="room">Night of</th>${dates.map(d => `<th class="${dayClass(d)}">${Number(d.slice(8))}</th>`).join('')}</tr></thead>
<tbody>${rows.join('')}</tbody></table></div>
${reservations.length ? `<ul class="list">${reservations.map(r => `<li><b>${h(r.name)}</b> — ${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}${r.note && showNotes ? ` <span class="muted">(${h(r.note)})</span>` : ''}</li>`).join('')}</ul>` : '<p class="muted">No guest reservations this month.</p>'}
${family.length ? `<p>Family at home: ${family.map(f => `${h(f.check_in)} to ${h(f.check_out)}${f.note ? ` (${h(f.note)})` : ''}`).join('; ')}</p>` : ''}`;
}

// `prefix` keeps element ids unique when a page has several of these forms.
function dateFields(prefix, { from = 'Arrive', to = 'Leave', note = 'Note (optional)', noteRequired = false } = {}) {
  return `<div><label for="${prefix}in">${from}</label><input type="date" id="${prefix}in" name="check_in" required></div>
<div><label for="${prefix}out">${to}</label><input type="date" id="${prefix}out" name="check_out" required></div>
<div><label for="${prefix}note">${note}</label><input id="${prefix}note" name="note" maxlength="200"${noteRequired ? ' required' : ''}></div>`;
}

function roomSelect(prefix) {
  return `<div><label for="${prefix}room">Room</label><select id="${prefix}room" name="room">
    ${[...Object.keys(ROOMS), ALL].map(id => `<option value="${id}">${h(roomLabel(id))}</option>`).join('')}</select></div>`;
}

function upcomingNotes(db) {
  return db.prepare('SELECT * FROM room_notes WHERE check_out > ? ORDER BY check_in').all(today());
}

function noteLine(n) {
  return `<b>${h(roomLabel(n.room))}</b>, ${h(n.check_in)} to ${h(n.check_out)}: ${h(n.note)}`;
}

function guestPage(db, guest, q) {
  const mine = db.prepare('SELECT * FROM reservations WHERE guest_id = ? AND check_out > ? ORDER BY check_in').all(guest.id, today());
  const base = `/g/${guest.token}`;
  const notes = upcomingNotes(db);
  return page('Reserve a room', `<h1>Hi ${h(guest.name)}!</h1>${message(q)}
<h2>Make a reservation</h2>
${notes.length ? `<p><b>Please note:</b></p><ul class="list">${notes.map(n => `<li>${noteLine(n)}</li>`).join('')}</ul>` : ''}
<form method="post" action="${base}/book" class="row">
  ${roomSelect('b-')}
  ${dateFields('b-')}
  <div><button class="primary">Reserve</button></div>
</form>
<h2>Your upcoming reservations</h2>
${mine.length ? `<ul class="list">${mine.map(r => `<li>${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}
  <form class="inline" method="post" action="${base}/cancel/${r.id}" onsubmit="return confirm('Cancel this reservation?')"><button class="danger">Cancel</button></form></li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
${calendar(db, monthParam(q), base)}
<p class="muted">Keep this page's link private — it is your key to make and cancel reservations.</p>`);
}

function adminPage(db, q, origin) {
  const guests = db.prepare('SELECT * FROM guests ORDER BY token IS NULL, name').all();
  const upcoming = db.prepare(`SELECT r.*, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id
    WHERE r.check_out > ? ORDER BY r.check_in`).all(today());
  const family = db.prepare('SELECT * FROM family_stays WHERE check_out > ? ORDER BY check_in').all(today());
  const notes = upcomingNotes(db);
  const post = (action, label, cls = '', confirmText = '') =>
    `<form class="inline" method="post" action="${action}"${confirmText ? ` onsubmit="return confirm('${h(confirmText)}')"` : ''}><button class="${cls}">${label}</button></form>`;

  return page('House admin', `<h1>House admin</h1>${message(q)}
<p>${post('/admin/logout', 'Log out')}</p>

<h2>When we're home</h2>
<form method="post" action="/admin/family" class="row">${dateFields('f-')}<div><button class="primary">Add</button></div></form>
${family.length ? `<ul class="list">${family.map(f => `<li>${h(f.check_in)} to ${h(f.check_out)}${f.note ? ` (${h(f.note)})` : ''}
  ${post(`/admin/family/${f.id}/delete`, 'Remove', 'danger', 'Remove these dates?')}</li>`).join('')}</ul>` : '<p class="muted">No upcoming dates.</p>'}

<h2>Room notes</h2>
<p class="muted">Guests see these, e.g. "Being renovated" or "No heat yet". They don't stop anyone booking.</p>
<form method="post" action="/admin/notes" class="row">${roomSelect('n-')}${dateFields('n-', { from: 'From', to: 'Until', note: 'Note', noteRequired: true })}
  <div><button class="primary">Add note</button></div></form>
${notes.length ? `<ul class="list">${notes.map(n => `<li>${noteLine(n)}
  ${post(`/admin/notes/${n.id}/delete`, 'Remove', 'danger', 'Remove this note?')}</li>`).join('')}</ul>` : '<p class="muted">No upcoming notes.</p>'}

<h2>Guests</h2>
<p class="muted">Add a friend, then copy their personal link and send it to them by text or email. Anyone with the link can book as that guest.</p>
<form method="post" action="/admin/guests" class="row">
  <div><label for="name">Name</label><input id="name" name="name" required maxlength="80"></div>
  <div><button class="primary">Add guest</button></div>
</form>
<ul class="list">${guests.map(g => `<li><b>${h(g.name)}</b><br>
  ${g.token ? `<input class="link" readonly value="${h(origin)}/g/${h(g.token)}" onclick="this.select()" aria-label="Link for ${h(g.name)}">
  ${post(`/admin/guests/${g.id}/revoke`, 'Turn off link', 'danger', 'Turn off this link? Their existing reservations stay.')}`
    : `<span class="muted">Link turned off.</span> ${post(`/admin/guests/${g.id}/new-link`, 'Give new link')}`}</li>`).join('')}</ul>

<h2>Upcoming reservations</h2>
${upcoming.length ? `<ul class="list">${upcoming.map(r => `<li><b>${h(r.name)}</b> — ${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}${r.note ? ` <span class="muted">(${h(r.note)})</span>` : ''}
  ${post(`/admin/reservations/${r.id}/delete`, 'Delete', 'danger', 'Delete this reservation?')}</li>`).join('')}</ul>` : '<p class="muted">None.</p>'}

${calendar(db, monthParam(q), '/admin', true)}`);
}

function loginPage(q) {
  return page('House admin', `<h1>House admin</h1>${message(q)}
<form method="post" action="/admin/login"><label for="password">Password</label>
<input type="password" id="password" name="password" required autofocus> <button class="primary">Log in</button></form>`);
}

// ---------- HTTP ----------

function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10_000) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(new URLSearchParams(body)));
    req.on('error', reject);
  });
}

function createApp({ dbPath, adminPassword, loginDelayMs = 1000 }) {
  const db = openDb(dbPath);
  const sha = s => crypto.createHash('sha256').update(s).digest();
  const passwordHash = sha(adminPassword);
  const sessionValue = crypto.createHmac('sha256', adminPassword).update('admin-session').digest('hex');
  let failedLogins = Promise.resolve(); // wrong guesses queue here, so at most one per delay from anyone

  const isAdmin = req => {
    const cookie = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith('admin='));
    const value = cookie ? cookie.slice(6) : '';
    return Buffer.byteLength(value) === sessionValue.length && crypto.timingSafeEqual(Buffer.from(value), Buffer.from(sessionValue));
  };

  const server = http.createServer(async (req, res) => {
    // Guest links carry their key in the URL: keep it out of Referer headers and search engines.
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const send = (status, html, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
      res.end(html);
    };
    const redirect = (to, headers = {}) => { res.writeHead(303, { Location: to, ...headers }); res.end(); };
    const withMsg = (path, kind, text) => `${path}?${kind}=${encodeURIComponent(text)}`;
    const notFound = () => send(404, page('Not found', '<h1>Not found</h1><p>This link is not valid. Please ask for a new one.</p>'));

    try {
      const url = new URL(req.url, 'http://x');
      const q = url.searchParams;
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      let m;

      if (req.method === 'GET' && path === '/') return redirect('/admin');

      // --- Guest pages: the token in the URL identifies the guest ---
      if ((m = path.match(/^\/g\/([0-9a-f]{48})(\/.*)?$/))) {
        const guest = db.prepare('SELECT * FROM guests WHERE token = ?').get(m[1]);
        if (!guest) return notFound();
        const base = `/g/${guest.token}`;
        const sub = m[2] || '';
        if (req.method === 'GET' && sub === '') return send(200, guestPage(db, guest, q));
        if (req.method === 'POST' && sub === '/book') {
          const f = await readForm(req);
          const room = f.get('room'), checkIn = f.get('check_in'), checkOut = f.get('check_out');
          const err = (isRoom(room) ? null : 'Please choose a room.')
            || validStay(checkIn, checkOut)
            || (checkIn < today() ? 'Arrival date is in the past.' : null)
            || book(db, guest.id, room, checkIn, checkOut, (f.get('note') || '').slice(0, 200));
          return redirect(err ? withMsg(base, 'err', err) : withMsg(base, 'ok', `Reserved ${roomLabel(room)}, ${checkIn} to ${checkOut}.`));
        }
        if (req.method === 'POST' && (m = sub.match(/^\/cancel\/(\d+)$/))) {
          const { changes } = db.prepare('DELETE FROM reservations WHERE id = ? AND guest_id = ?').run(Number(m[1]), guest.id);
          return redirect(changes ? withMsg(base, 'ok', 'Reservation cancelled.') : base);
        }
        return notFound();
      }

      // --- Admin ---
      if (req.method === 'POST' && path === '/admin/login') {
        const f = await readForm(req);
        if (!crypto.timingSafeEqual(sha(f.get('password') || ''), passwordHash)) {
          // The correct password never waits, so this can't lock the real admins out.
          failedLogins = failedLogins.then(() => new Promise(r => setTimeout(r, loginDelayMs)));
          await failedLogins;
          return redirect(withMsg('/admin', 'err', 'Wrong password.'));
        }
        const secure = proto === 'https' ? '; Secure' : '';
        return redirect('/admin', { 'Set-Cookie': `admin=${sessionValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${secure}` });
      }
      if (path === '/admin' || path.startsWith('/admin/')) {
        if (!isAdmin(req)) return req.method === 'GET' && path === '/admin' ? send(200, loginPage(q)) : redirect('/admin');
        if (req.method === 'GET' && path === '/admin') return send(200, adminPage(db, q, `${proto}://${req.headers.host}`));
        if (req.method !== 'POST') return notFound();
        const f = await readForm(req);

        if (path === '/admin/logout') return redirect('/admin', { 'Set-Cookie': 'admin=; Path=/; Max-Age=0' });
        if (path === '/admin/guests') {
          const name = (f.get('name') || '').trim().slice(0, 80);
          if (!name) return redirect(withMsg('/admin', 'err', 'Please enter a name.'));
          db.prepare('INSERT INTO guests (name, token) VALUES (?, ?)').run(name, crypto.randomBytes(24).toString('hex'));
          return redirect(withMsg('/admin', 'ok', `Added ${name}. Copy their link below and send it to them.`));
        }
        if ((m = path.match(/^\/admin\/guests\/(\d+)\/revoke$/))) {
          db.prepare('UPDATE guests SET token = NULL WHERE id = ?').run(Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'Link turned off.'));
        }
        if ((m = path.match(/^\/admin\/guests\/(\d+)\/new-link$/))) {
          db.prepare('UPDATE guests SET token = ? WHERE id = ?').run(crypto.randomBytes(24).toString('hex'), Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'New link created.'));
        }
        if (path === '/admin/family') {
          const checkIn = f.get('check_in'), checkOut = f.get('check_out');
          const err = validStay(checkIn, checkOut);
          if (err) return redirect(withMsg('/admin', 'err', err));
          db.prepare('INSERT INTO family_stays (check_in, check_out, note) VALUES (?, ?, ?)').run(checkIn, checkOut, (f.get('note') || '').slice(0, 200));
          return redirect(withMsg('/admin', 'ok', 'Dates added.'));
        }
        if (path === '/admin/notes') {
          const room = f.get('room'), checkIn = f.get('check_in'), checkOut = f.get('check_out');
          const note = (f.get('note') || '').trim().slice(0, 200);
          const err = (isRoom(room) ? null : 'Please choose a room.')
            || validStay(checkIn, checkOut) || (note ? null : 'Please write the note.');
          if (err) return redirect(withMsg('/admin', 'err', err));
          db.prepare('INSERT INTO room_notes (room, check_in, check_out, note) VALUES (?, ?, ?, ?)').run(room, checkIn, checkOut, note);
          return redirect(withMsg('/admin', 'ok', 'Note added.'));
        }
        if ((m = path.match(/^\/admin\/notes\/(\d+)\/delete$/))) {
          db.prepare('DELETE FROM room_notes WHERE id = ?').run(Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'Note removed.'));
        }
        if ((m = path.match(/^\/admin\/family\/(\d+)\/delete$/))) {
          db.prepare('DELETE FROM family_stays WHERE id = ?').run(Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'Dates removed.'));
        }
        if ((m = path.match(/^\/admin\/reservations\/(\d+)\/delete$/))) {
          db.prepare('DELETE FROM reservations WHERE id = ?').run(Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'Reservation deleted.'));
        }
      }
      return notFound();
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(500, page('Error', '<h1>Something went wrong</h1><p>Please go back and try again.</p>'));
    }
  });
  return { server, db };
}

if (require.main === module) {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword || adminPassword.length < 12) {
    console.error('Set ADMIN_PASSWORD (at least 12 characters), e.g.  ADMIN_PASSWORD=... node server.js');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  const { server } = createApp({ dbPath: process.env.DB_PATH || 'house.db', adminPassword });
  server.listen(port, () => console.log(`House scheduler running at http://localhost:${port}/admin`));
}

module.exports = { createApp, ROOMS };
