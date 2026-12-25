// House reservation scheduler: one file, data in a single SQLite file. Its one dependency sends email.
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const nodemailer = require('nodemailer');

// Edit these names to match the house. The keys (A1, A2, B) are stored in the database, so don't change those.
const ROOMS = { A1: 'Guest 1', A2: 'Guest 2', B: 'Den' };
const ALL = 'ALL';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDate(s) {
  return DATE_RE.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
}

function addDays(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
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
    CREATE TABLE IF NOT EXISTS closures (  -- the hosts close a room, e.g. while it's renovated: no bookings
      id INTEGER PRIMARY KEY,
      room TEXT NOT NULL CHECK (room IN ('A1', 'A2', 'B', 'ALL')),
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',  -- the reason guests see
      CHECK (check_in < check_out)
    );
    CREATE TABLE IF NOT EXISTS suggestions (  -- dates the hosts invite a guest to pick from
      id INTEGER PRIMARY KEY,
      guest_id INTEGER NOT NULL REFERENCES guests(id),
      batch TEXT NOT NULL,         -- ranges suggested together are alternatives: booking one clears the batch
      room TEXT CHECK (room IN ('A1', 'A2', 'B', 'ALL')),  -- NULL: the guest chooses
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,
      CHECK (check_in < check_out)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS family_stays (
      id INTEGER PRIMARY KEY,
      check_in TEXT NOT NULL,
      check_out TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      CHECK (check_in < check_out)
    );
  `);
  // Room notes became closures; carry over any rows already entered.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'room_notes'").get()) {
    db.exec(`BEGIN;
      INSERT INTO closures (room, check_in, check_out, note) SELECT room, check_in, check_out, note FROM room_notes;
      DROP TABLE room_notes;
      COMMIT;`);
  }
  return db;
}

// Returns null on success or an error message. The overlap check and insert share one
// transaction so two simultaneous requests can never both get the same room.
function overlaps(db, table, room, checkIn, checkOut) {
  return db.prepare(`
    SELECT * FROM ${table}
    WHERE check_in < ? AND ? < check_out AND (? = 'ALL' OR room = 'ALL' OR room = ?)
    ORDER BY check_in`).all(checkOut, checkIn, room, room);
}

function book(db, guestId, room, checkIn, checkOut, note) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const [closed] = overlaps(db, 'closures', room, checkIn, checkOut);
    const [clash] = overlaps(db, 'reservations', room, checkIn, checkOut);
    if (closed || clash) {
      db.exec('ROLLBACK');
      return closed
        ? `Sorry, ${roomLabel(closed.room)} is closed ${closed.check_in} to ${closed.check_out}${closed.note ? ` (${closed.note})` : ''}.`
        : `Sorry, ${roomLabel(clash.room)} is already reserved ${clash.check_in} to ${clash.check_out}.`;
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

// ---------- Email ----------

// Sends through a Gmail account with an app password; null when the server isn't set up for email.
function gmailSender({ GMAIL_USER: user, GMAIL_APP_PASSWORD: pass }) {
  if (!user || !pass) return null;
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  return message => transport.sendMail({ from: `House reservations <${user}>`, ...message });
}

const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

// The addresses typed on the admin page: returns { emails } or { error }.
function parseEmails(text) {
  const emails = [...new Set((text || '').split(/[\s,;]+/).filter(Boolean).map(e => e.toLowerCase()))];
  const bad = emails.filter(e => !EMAIL_RE.test(e));
  if (bad.length) return { error: `Not an email address: ${bad.join(', ')}` };
  if (emails.length > 10) return { error: 'Please enter at most 10 addresses.' };
  return { emails };
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
}

function getSetting(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

// Links in emails use the address the admins themselves reach the site by, never a guest request's Host header.
function adminLink(db) {
  const url = getSetting(db, 'admin_url');
  return url ? `\n\nAdmin page: ${url}` : '';
}

function notifyEmails(db) {
  return parseEmails(getSetting(db, 'notify_emails')).emails ?? [];
}

function prettyDate(date) {
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function stayText(r) {
  const nights = Math.round((new Date(r.check_out) - new Date(r.check_in)) / 864e5);
  return `${roomLabel(r.room)}, ${prettyDate(r.check_in)} to ${prettyDate(r.check_out)} (${nights} night${nights > 1 ? 's' : ''})`;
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
  fieldset { border: 1px solid #ddd; border-radius: 6px; margin: 1em 0; }
  fieldset label { display: inline; font-weight: 400; margin-right: 1em; white-space: nowrap; }
  .year { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 18px; margin-top: 1em; align-items: start; }
  table.month { border-collapse: collapse; width: 100%; font-size: 14px; }
  table.month caption { font-weight: 700; text-align: left; padding-bottom: 4px; }
  table.month caption a { color: inherit; }
  .year.focused { grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); }
  .year.focused table.month td { height: 46px; font-size: 16px; }
  table.month.current { outline: 2px solid #2c6e49; outline-offset: 6px; }
  table.month.current caption { font-size: 1.15em; }
  table.month th { font-size: 12px; font-weight: 600; color: #666; }
  table.month td { border: 1px solid #e3e3dd; background: #fff; height: 30px; text-align: center; }
  table.month td.empty { border: none; background: none; }
  table.month td.past { background: #f3f3ee; color: #bbb; }
  table.month td.blocked { background: #2b2b2b; color: #999; }
  table.month td.family { text-decoration: underline 3px #3d5a80; text-underline-offset: 3px; }
  table.month td.today { outline: 2px solid #2c6e49; outline-offset: -2px; }
  .key span { display: inline-block; width: 1em; height: 1em; vertical-align: -2px; border: 1px solid #ccc; margin: 0 .3em 0 1em; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .suggestion { border: 1px solid #9c9; background: #f3faf5; border-radius: 6px; padding: .2em 1em 1em; margin: 1em 0; }
  .suggestion form + form { border-top: 1px dashed #9c9; margin-top: 1em; padding-top: .5em; }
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

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

// The room checkboxes above the year view; none ticked means all rooms.
function selectedRooms(q) {
  const rooms = q.getAll('rooms').filter(r => Object.hasOwn(ROOMS, r));
  return rooms.length ? rooms : Object.keys(ROOMS);
}

// The month clicked on in the calendar, or null for the 12-month view.
function focusedMonth(q) {
  const m = q.get('focus');
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
}

// Twelve months from this one, or a focused month with its neighbours.
// A night is blacked out when any selected room is taken.
function yearView(db, basePath, selected, focus) {
  const shown = focus ? [-1, 0, 1].map(i => shiftMonth(focus, i))
    : Array.from({ length: 12 }, (_, i) => shiftMonth(today().slice(0, 7), i));
  const start = `${shown[0]}-01`, end = `${shiftMonth(shown.at(-1), 1)}-01`;
  const href = params => h(`${basePath}?${new URLSearchParams([...selected.map(r => ['rooms', r]), ...params])}#calendar`);
  const overlapping = sql => db.prepare(sql).all(end, start);
  const nights = new Map(); // date -> { taken: Set of rooms, labels: [], family }
  const night = d => nights.get(d) ?? nights.set(d, { taken: new Set(), labels: [], family: false }).get(d);
  const each = (row, fn) => {
    for (let d = row.check_in < start ? start : row.check_in; d < row.check_out && d < end; d = addDays(d, 1)) fn(night(d));
  };
  const roomsOf = room => room === ALL ? Object.keys(ROOMS) : [room];

  for (const r of overlapping(`SELECT r.*, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.check_in < ? AND ? < r.check_out`)) {
    each(r, n => { roomsOf(r.room).forEach(id => n.taken.add(id)); n.labels.push(`${r.name}: ${roomLabel(r.room)}`); });
  }
  for (const c of overlapping('SELECT * FROM closures WHERE check_in < ? AND ? < check_out')) {
    each(c, n => { roomsOf(c.room).forEach(id => n.taken.add(id)); n.labels.push(`${roomLabel(c.room)} closed${c.note ? `: ${c.note}` : ''}`); });
  }
  for (const f of overlapping('SELECT * FROM family_stays WHERE check_in < ? AND ? < check_out')) {
    each(f, n => { n.family = true; n.labels.push(f.note ? `Family home (${f.note})` : 'Family home'); });
  }

  const now = today();
  const months = shown.map(month => {
    const [y, m] = month.split('-').map(Number);
    const blanks = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const cells = Array(blanks).fill('<td class="empty"></td>');
    for (let i = 1; i <= days; i++) {
      const d = `${month}-${String(i).padStart(2, '0')}`;
      const n = nights.get(d);
      const blocked = n && selected.some(id => n.taken.has(id));
      const cls = [d < now && 'past', d === now && 'today', blocked && 'blocked', n?.family && 'family'].filter(Boolean).join(' ');
      const title = n ? n.labels.join('\n') : '';
      cells.push(`<td data-d="${d}"${cls ? ` class="${cls}"` : ''}${title ? ` title="${h(title)}"` : ''}>${i}${blocked ? '<span class="sr"> taken</span>' : ''}</td>`);
    }
    while (cells.length % 7) cells.push('<td class="empty"></td>');
    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) weeks.push(`<tr>${cells.slice(i, i + 7).join('')}</tr>`);
    const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return `<table class="month${month === focus ? ' current' : ''}"><caption><a href="${href([['focus', month]])}">${label}</a></caption>
<thead><tr>${['S', 'M', 'T', 'W', 'T', 'F', 'S'].map(d => `<th>${d}</th>`).join('')}</tr></thead><tbody>${weeks.join('')}</tbody></table>`;
  });

  return `<h2 id="calendar">Calendar</h2>
<form method="get" action="${basePath}#calendar"><fieldset><legend>Show nights when these rooms are all free</legend>
  ${Object.entries(ROOMS).map(([id, label]) => `<label><input type="checkbox" name="rooms" value="${id}"${selected.includes(id) ? ' checked' : ''}> ${h(label)}</label>`).join('')}
  ${focus ? `<input type="hidden" name="focus" value="${focus}">` : ''}
  <button>Update</button></fieldset></form>
<p class="muted key">Dates are nights. Tick every room to see when the whole house is free. Click a month to zoom in.<br>
  <span style="background:#2b2b2b"></span>Taken or closed
  <span style="border:none;border-bottom:3px solid #3d5a80"></span>Family home</p>
${focus ? `<p><a href="${href([['focus', shiftMonth(focus, -1)]])}">← Earlier</a> &nbsp;·&nbsp;
  <a href="${href([])}">Show 12 months</a> &nbsp;·&nbsp; <a href="${href([['focus', shiftMonth(focus, 1)]])}">Later →</a></p>` : ''}
<div class="year${focus ? ' focused' : ''}">${months.join('')}</div>`;
}

// `prefix` keeps element ids unique when a page has several of these forms.
// `note: null` leaves out the note field.
function dateFields(prefix, { from = 'Arrive', to = 'Leave', note = 'Note (optional)', noteRequired = false, required = true, values = {} } = {}) {
  const req = required ? ' required' : '';
  return `<div><label for="${prefix}in">${from}</label><input type="date" id="${prefix}in" name="check_in" value="${h(values.check_in)}"${req}></div>
<div><label for="${prefix}out">${to}</label><input type="date" id="${prefix}out" name="check_out" value="${h(values.check_out)}"${req}></div>
${note === null ? '' : `<div><label for="${prefix}note">${note}</label><input id="${prefix}note" name="note" maxlength="200"${noteRequired ? ' required' : ''}></div>`}`;
}

// `choose` adds a first, empty option with that label.
function roomSelect(prefix, choose = '') {
  return `<div><label for="${prefix}room">Room</label><select id="${prefix}room" name="room">
    ${choose ? `<option value="">${h(choose)}</option>` : ''}
    ${[...Object.keys(ROOMS), ALL].map(id => `<option value="${id}">${h(roomLabel(id))}</option>`).join('')}</select></div>`;
}

function groupBy(rows, key) {
  const groups = new Map();
  for (const r of rows) (groups.get(r[key]) ?? groups.set(r[key], []).get(r[key])).push(r);
  return [...groups.values()];
}

function upcomingClosures(db) {
  return db.prepare('SELECT * FROM closures WHERE check_out > ? ORDER BY check_in').all(today());
}

function closureLine(c) {
  return `<b>${h(roomLabel(c.room))}</b> closed ${h(c.check_in)} to ${h(c.check_out)}${c.note ? `: ${h(c.note)}` : ''}`;
}

function guestPage(db, guest, q) {
  const mine = db.prepare('SELECT * FROM reservations WHERE guest_id = ? AND check_out > ? ORDER BY check_in').all(guest.id, today());
  const base = `/g/${guest.token}`;
  const closures = upcomingClosures(db);
  const suggested = groupBy(db.prepare('SELECT * FROM suggestions WHERE guest_id = ? AND check_in >= ? ORDER BY check_in').all(guest.id, today()), 'batch');
  const coming = db.prepare(`SELECT r.*, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id
    WHERE r.check_out > ? ORDER BY r.check_in`).all(today());
  return page('Reserve a room', `<h1>Hi ${h(guest.name)}!</h1>${message(q)}
${suggested.map(batch => `<section class="suggestion"><h2>Dates we'd love to have you</h2>
  ${batch.length > 1 ? '<p>Pick whichever works best.</p>' : ''}
  ${batch.map(sg => `<form method="post" action="${base}/book" class="row">
    <input type="hidden" name="suggestion_id" value="${sg.id}">
    ${sg.room ? `<input type="hidden" name="room" value="${sg.room}"><div><b>${h(roomLabel(sg.room))}</b></div>` : roomSelect(`s${sg.id}-`)}
    ${dateFields(`s${sg.id}-`, { values: sg })}
    <div><button class="primary">Reserve these dates</button></div></form>`).join('')}</section>`).join('')}
<h2>Make a reservation</h2>
${closures.length ? `<ul class="list">${closures.map(c => `<li>${closureLine(c)}</li>`).join('')}</ul>` : ''}
<form method="post" action="${base}/book" class="row">
  ${roomSelect('b-')}
  ${dateFields('b-')}
  <div><button class="primary">Reserve</button></div>
</form>
<h2>Your upcoming reservations</h2>
${mine.length ? `<ul class="list">${mine.map(r => `<li>${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}
  <form class="inline" method="post" action="${base}/cancel/${r.id}" onsubmit="return confirm('Cancel this reservation?')"><button class="danger">Cancel</button></form></li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
${yearView(db, base, selectedRooms(q), focusedMonth(q))}
<h2>Who's coming</h2>
${coming.length ? `<ul class="list">${coming.map(r => `<li><b>${h(r.name)}</b>: ${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}</li>`).join('')}</ul>` : '<p class="muted">No one booked yet.</p>'}
<p class="muted">Keep this page's link private — it is your key to make and cancel reservations.</p>`);
}

function adminPage(db, q, origin, emailReady) {
  const emails = notifyEmails(db);
  const guests = db.prepare('SELECT * FROM guests ORDER BY token IS NULL, name').all();
  const upcoming = db.prepare(`SELECT r.*, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id
    WHERE r.check_out > ? ORDER BY r.check_in`).all(today());
  const family = db.prepare('SELECT * FROM family_stays WHERE check_out > ? ORDER BY check_in').all(today());
  const closures = upcomingClosures(db);
  const suggested = groupBy(db.prepare(`SELECT s.*, g.name, g.token FROM suggestions s JOIN guests g ON g.id = s.guest_id
    WHERE s.check_out > ? ORDER BY g.name, s.batch, s.check_in`).all(today()), 'batch');
  const linkBox = g => `<input class="link" readonly value="${h(origin)}/g/${h(g.token)}" onclick="this.select()" aria-label="Link for ${h(g.name)}">`;
  const post = (action, label, cls = '', confirmText = '') =>
    `<form class="inline" method="post" action="${action}"${confirmText ? ` onsubmit="return confirm('${h(confirmText)}')"` : ''}><button class="${cls}">${label}</button></form>`;

  return page('House admin', `<h1>House admin</h1>${message(q)}
<p>${post('/admin/logout', 'Log out')}</p>

<h2>Email notifications</h2>
${emailReady ? '' : '<p class="msg err">Email isn\'t set up on the server yet, so nothing will be sent. See "Email" in the README.</p>'}
<p class="muted">These addresses get an email whenever a guest books or cancels. Separate several with commas.</p>
<form method="post" action="/admin/email" class="row">
  <div><label for="emails">Send to</label><input id="emails" name="emails" size="45" maxlength="1000" value="${h(emails.join(', '))}" placeholder="mom@example.com, dad@example.com"></div>
  <div><button class="primary">Save</button></div></form>
${emailReady && emails.length ? `<p>${post('/admin/email/test', 'Send a test email')}</p>` : ''}

<h2>When we're home</h2>
<form method="post" action="/admin/family" class="row">${dateFields('f-')}<div><button class="primary">Add</button></div></form>
${family.length ? `<ul class="list">${family.map(f => `<li>${h(f.check_in)} to ${h(f.check_out)}${f.note ? ` (${h(f.note)})` : ''}
  ${post(`/admin/family/${f.id}/delete`, 'Remove', 'danger', 'Remove these dates?')}</li>`).join('')}</ul>` : '<p class="muted">No upcoming dates.</p>'}

<h2>Close a room</h2>
<p class="muted">Nobody can book a closed room on those nights. Guests see the reason, e.g. "Being renovated".</p>
<form method="post" action="/admin/closures" class="row">${roomSelect('c-')}${dateFields('c-', { from: 'From', to: 'Until', note: 'Reason (optional)' })}
  <div><button class="primary">Close</button></div></form>
${closures.length ? `<ul class="list">${closures.map(c => `<li>${closureLine(c)}
  ${post(`/admin/closures/${c.id}/delete`, 'Reopen', 'danger', 'Reopen this room for those dates?')}</li>`).join('')}</ul>` : '<p class="muted">Nothing closed.</p>'}

<h2>Suggest dates to a guest</h2>
<p class="muted">Offer one to three date ranges; the guest picks one. They see them at the top of their usual link, so send them that link (shown below). Add a new person under Guests first.</p>
${guests.some(g => g.token) ? `<form method="post" action="/admin/suggestions">
  <div class="row"><div><label for="s-guest">Guest</label><select id="s-guest" name="guest_id">
    ${guests.filter(g => g.token).map(g => `<option value="${g.id}">${h(g.name)}</option>`).join('')}</select></div>
  ${roomSelect('s-', 'Let them choose')}</div>
  ${[1, 2, 3].map(i => `<div class="row">${dateFields(`s${i}-`, { from: i === 1 ? 'From' : `Or from`, to: 'To', note: null, required: i === 1 })}</div>`).join('')}
  <p><button class="primary">Suggest</button></p></form>` : '<p class="muted">Add a guest first.</p>'}
${suggested.length ? `<ul class="list">${suggested.map(batch => `<li><b>${h(batch[0].name)}</b>: ${h(batch[0].room ? roomLabel(batch[0].room) : 'any room')},
  ${batch.map(sg => `${h(sg.check_in)} to ${h(sg.check_out)}`).join(' or ')}
  ${post(`/admin/suggestions/${h(batch[0].batch)}/delete`, 'Withdraw', 'danger', 'Withdraw these suggested dates?')}
  ${batch[0].token ? `<br>${linkBox(batch[0])}` : '<br><span class="muted">Their link is turned off.</span>'}</li>`).join('')}</ul>` : '<p class="muted">No open suggestions.</p>'}

<h2>Guests</h2>
<p class="muted">Add a friend, then copy their personal link and send it to them by text or email. Anyone with the link can book as that guest.</p>
<form method="post" action="/admin/guests" class="row">
  <div><label for="name">Name</label><input id="name" name="name" required maxlength="80"></div>
  <div><button class="primary">Add guest</button></div>
</form>
<ul class="list">${guests.map(g => `<li><b>${h(g.name)}</b><br>
  ${g.token ? `${linkBox(g)}
  ${post(`/admin/guests/${g.id}/revoke`, 'Turn off link', 'danger', 'Turn off this link? Their existing reservations stay.')}`
    : `<span class="muted">Link turned off.</span> ${post(`/admin/guests/${g.id}/new-link`, 'Give new link')}`}</li>`).join('')}</ul>

<h2>Upcoming reservations</h2>
${upcoming.length ? `<ul class="list">${upcoming.map(r => `<li><b>${h(r.name)}</b> — ${h(roomLabel(r.room))}, ${h(r.check_in)} to ${h(r.check_out)}${r.note ? ` <span class="muted">(${h(r.note)})</span>` : ''}
  ${post(`/admin/reservations/${r.id}/delete`, 'Delete', 'danger', 'Delete this reservation?')}</li>`).join('')}</ul>` : '<p class="muted">None.</p>'}

${yearView(db, '/admin', selectedRooms(q), focusedMonth(q))}`);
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

function createApp({ dbPath, adminPassword, loginDelayMs = 1000, sendMail = null }) {
  const db = openDb(dbPath);
  // Booking and cancelling never wait for, or fail because of, email.
  const notify = (subject, text) => {
    const to = notifyEmails(db);
    if (!sendMail || !to.length) return;
    Promise.resolve().then(() => sendMail({ to: to.join(', '), subject, text }))
      .catch(e => console.error('Email failed:', e.message));
  };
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
      const origin = `${proto}://${req.headers.host}`;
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
          const note = (f.get('note') || '').slice(0, 200);
          const err = (isRoom(room) ? null : 'Please choose a room.')
            || validStay(checkIn, checkOut)
            || (checkIn < today() ? 'Arrival date is in the past.' : null)
            || book(db, guest.id, room, checkIn, checkOut, note);
          if (err) return redirect(withMsg(base, 'err', err));
          const stay = stayText({ room, check_in: checkIn, check_out: checkOut });
          notify(`New booking: ${guest.name}, ${stay}`,
            `${guest.name} booked ${stay}.${note ? `\n\nTheir note: ${note}` : ''}${adminLink(db)}`);
          db.prepare(`DELETE FROM suggestions WHERE guest_id = ?
            AND batch = (SELECT batch FROM suggestions WHERE id = ? AND guest_id = ?)`).run(guest.id, Number(f.get('suggestion_id')), guest.id);
          return redirect(withMsg(base, 'ok', `Reserved ${roomLabel(room)}, ${checkIn} to ${checkOut}.`));
        }
        if (req.method === 'POST' && (m = sub.match(/^\/cancel\/(\d+)$/))) {
          const cancelled = db.prepare('DELETE FROM reservations WHERE id = ? AND guest_id = ? RETURNING *').get(Number(m[1]), guest.id);
          if (!cancelled) return redirect(base);
          const stay = stayText(cancelled);
          notify(`Cancelled: ${guest.name}, ${stay}`, `${guest.name} cancelled ${stay}.${adminLink(db)}`);
          return redirect(withMsg(base, 'ok', 'Reservation cancelled.'));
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
        if (req.method === 'GET' && path === '/admin') {
          if (getSetting(db, 'admin_url') !== `${origin}/admin`) setSetting(db, 'admin_url', `${origin}/admin`);
          return send(200, adminPage(db, q, origin, Boolean(sendMail)));
        }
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
        if (path === '/admin/email') {
          const { emails, error } = parseEmails(f.get('emails'));
          if (error) return redirect(withMsg('/admin', 'err', error));
          setSetting(db, 'notify_emails', emails.join(', '));
          return redirect(withMsg('/admin', 'ok', emails.length ? `Notifications will go to ${emails.join(', ')}.` : 'Email notifications turned off.'));
        }
        if (path === '/admin/email/test') {
          const to = notifyEmails(db);
          if (!sendMail || !to.length) return redirect(withMsg('/admin', 'err', 'Add an address first (and set up email on the server).'));
          try {
            await sendMail({ to: to.join(', '), subject: 'Test from the house reservation app',
              text: `Email notifications are working. You'll hear about new bookings and cancellations.${adminLink(db)}` });
          } catch (e) {
            return redirect(withMsg('/admin', 'err', `Couldn't send: ${e.message}`));
          }
          return redirect(withMsg('/admin', 'ok', `Test email sent to ${to.join(', ')}.`));
        }
        if (path === '/admin/family') {
          const checkIn = f.get('check_in'), checkOut = f.get('check_out');
          const err = validStay(checkIn, checkOut);
          if (err) return redirect(withMsg('/admin', 'err', err));
          db.prepare('INSERT INTO family_stays (check_in, check_out, note) VALUES (?, ?, ?)').run(checkIn, checkOut, (f.get('note') || '').slice(0, 200));
          return redirect(withMsg('/admin', 'ok', 'Dates added.'));
        }
        if (path === '/admin/closures') {
          const room = f.get('room'), checkIn = f.get('check_in'), checkOut = f.get('check_out');
          const err = (isRoom(room) ? null : 'Please choose a room.') || validStay(checkIn, checkOut);
          if (err) return redirect(withMsg('/admin', 'err', err));
          db.prepare('INSERT INTO closures (room, check_in, check_out, note) VALUES (?, ?, ?, ?)').run(room, checkIn, checkOut, (f.get('note') || '').trim().slice(0, 200));
          // Existing bookings are kept: the hosts decide whether to delete them.
          const booked = overlaps(db, 'reservations', room, checkIn, checkOut).length;
          return redirect(withMsg('/admin', 'ok', `${roomLabel(room)} closed.${booked ? ` ${booked} existing reservation${booked > 1 ? 's overlap' : ' overlaps'} those dates; delete ${booked > 1 ? 'them' : 'it'} below if needed.` : ''}`));
        }
        if (path === '/admin/suggestions') {
          const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND token IS NOT NULL').get(Number(f.get('guest_id')));
          const room = f.get('room') || null;
          const ins = f.getAll('check_in'), outs = f.getAll('check_out');
          const ranges = ins.map((checkIn, i) => [checkIn, outs[i] || '']).filter(([a, b]) => a || b);
          const err = (guest ? null : 'Please choose a guest.')
            || (room === null || isRoom(room) ? null : 'Please choose a room.')
            || (ranges.length ? null : 'Please choose some dates.')
            || ranges.map(([a, b]) => validStay(a, b) || (a < today() ? 'Those dates are in the past.' : null)).find(Boolean);
          if (err) return redirect(withMsg('/admin', 'err', err));
          const batch = crypto.randomBytes(8).toString('hex');
          const insert = db.prepare('INSERT INTO suggestions (guest_id, batch, room, check_in, check_out) VALUES (?, ?, ?, ?, ?)');
          db.exec('BEGIN');
          for (const [a, b] of ranges) insert.run(guest.id, batch, room, a, b);
          db.exec('COMMIT');
          return redirect(withMsg('/admin', 'ok', `Dates suggested to ${guest.name}. Send them their link from the list below.`));
        }
        if ((m = path.match(/^\/admin\/suggestions\/([0-9a-f]{16})\/delete$/))) {
          db.prepare('DELETE FROM suggestions WHERE batch = ?').run(m[1]);
          return redirect(withMsg('/admin', 'ok', 'Suggestion withdrawn.'));
        }
        if ((m = path.match(/^\/admin\/closures\/(\d+)\/delete$/))) {
          db.prepare('DELETE FROM closures WHERE id = ?').run(Number(m[1]));
          return redirect(withMsg('/admin', 'ok', 'Reopened.'));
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
  process.env.TZ ||= 'America/Denver'; // the house's time zone; "today" follows its clock
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword || adminPassword.length < 12) {
    console.error('Set ADMIN_PASSWORD (at least 12 characters), e.g.  ADMIN_PASSWORD=... node server.js');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  const sendMail = gmailSender(process.env);
  if (!sendMail) console.log('Email is off: set GMAIL_USER and GMAIL_APP_PASSWORD to turn it on.');
  const { server } = createApp({ dbPath: process.env.DB_PATH || 'house.db', adminPassword, sendMail });
  server.listen(port, () => console.log(`House scheduler running at http://localhost:${port}/admin`));
}

module.exports = { createApp, ROOMS };
