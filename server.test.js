const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('./server');

const PASSWORD = 'test-password';

async function start(sendMail) {
  const { server, db } = createApp({ dbPath: ':memory:', adminPassword: PASSWORD, loginDelayMs: 200, sendMail });
  await new Promise(r => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const post = (path, form, cookie = '') => fetch(base + path, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(form),
  });
  return { server, db, base, post };
}

const future = days => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

test('booking rules, admin auth and guest isolation', async () => {
  const { server, db, base, post } = await start();
  try {
    // Admin login required
    assert.match((await post('/admin/guests', { name: 'Eve' })).headers.get('location'), /^\/admin$/);
    assert.match((await post('/admin/login', { password: 'nope' })).headers.get('location'), /err=/);
    const t0 = Date.now();                                                    // parallel guesses are serialized
    await Promise.all([1, 2, 3].map(() => post('/admin/login', { password: 'nope' })));
    assert.ok(Date.now() - t0 >= 550);
    const login = await post('/admin/login', { password: PASSWORD });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    await post('/admin/guests', { name: 'Ann' }, cookie);
    await post('/admin/guests', { name: 'Bob' }, cookie);
    const [ann, bob] = db.prepare('SELECT * FROM guests ORDER BY id').all();
    assert.equal(db.prepare('SELECT count(*) n FROM guests').get().n, 2);

    // Ranges are inclusive: book(g, room, 10, 12) takes days 10, 11 and 12
    const book = (g, room, a, b) => post(`/g/${g.token}/book`, { room, first_day: future(a), last_day: future(b) })
      .then(r => decodeURIComponent(r.headers.get('location')));
    const admin = (path, form) => post(path, form, cookie).then(r => decodeURIComponent(r.headers.get('location')));

    assert.match(await book(ann, 'A1', 10, 12), new RegExp(`ok=Reserved Guest 1, ${future(10)} to ${future(12)}\\.`));
    assert.match(await book(bob, 'A1', 12, 14), /err=.*already reserved/);   // last day counts
    assert.match(await book(bob, 'A1', 13, 14), /ok=/);                       // next guest starts the day after
    assert.match(await book(bob, 'A2', 10, 12), /ok=/);                       // other room is separate
    assert.match(await book(bob, 'ALL', 5, 10), /err=/);                      // whole house blocked by any room
    assert.match(await book(bob, 'ALL', 20, 24), /ok=/);
    assert.match(await book(ann, 'B', 24, 25), /err=/);                       // single room blocked by whole house
    assert.match(await book(ann, 'A1', 30, 30), /ok=/);                       // a single day
    assert.match(await book(ann, 'B', 3, 2), /err=.*before the first day/);   // bad range
    assert.match(await book(ann, 'C', 30, 31), /err=/);                       // unknown room
    assert.match(await book(ann, 'toString', 30, 31), /err=/);
    assert.equal(db.prepare('SELECT check_out FROM reservations WHERE check_in = ?').get(future(30)).check_out, future(31));

    // Concurrent identical requests: exactly one succeeds
    await Promise.all([1, 2, 3, 4, 5].map(() => book(ann, 'B', 40, 41)));
    assert.equal(db.prepare("SELECT count(*) n FROM reservations WHERE room = 'B'").get().n, 1);

    // Primary (and so the whole house) can be booked only while the family is away
    assert.match(await admin('/admin/family', { first_day: future(50), last_day: future(59) }), /ok=Dates added\.$/);
    assert.match(await book(ann, 'P', 55, 56), /err=.*only available while the family is away/);
    assert.match(await book(ann, 'ALL', 52, 53), /err=.*family is away/);
    assert.match(await book(ann, 'A1', 52, 53), /ok=/);                       // guest rooms are unaffected
    assert.match(await book(ann, 'P', 60, 61), /ok=/);                        // the day after they leave
    assert.match(await admin('/admin/family', { first_day: future(61), last_day: future(61) }), /1 guest reservation for Primary/);
    const cell = async (g, d, query = '') => {
      const html = await (await fetch(`${base}/g/${g.token}${query}`)).text();
      return html.match(new RegExp(`<td data-d="${future(d)}"[^>]*>`))[0];
    };
    assert.doesNotMatch(await cell(ann, 55), /blocked/);                       // default view: Guest 1 and 2 only
    const defaultBoxes = (await (await fetch(`${base}/g/${ann.token}`)).text()).match(/value="\w+" checked/g);
    assert.deepEqual(defaultBoxes, ['value="A1" checked', 'value="A2" checked']);
    assert.match(await cell(ann, 55, '?rooms=P'), /class="[^"]*blocked/);

    // Closures block bookings for that room (and the whole house), and show as taken
    assert.match(await admin('/admin/closures', { room: 'B', first_day: future(70), last_day: future(79), note: 'Being renovated' }), /ok=Den closed\.$/);
    const closedMsg = await book(ann, 'B', 72, 72);
    assert.match(closedMsg, /err=Sorry, Den isn't available/);
    assert.doesNotMatch(closedMsg, /renovated/);                              // guests never see the reason
    assert.match(await book(ann, 'ALL', 79, 80), /err=.*isn't available/);    // the "through" day is closed
    assert.match(await book(ann, 'A1', 72, 72), /ok=/);                       // other rooms stay open
    assert.match(await book(ann, 'B', 80, 80), /ok=/);                        // reopens the day after
    const closedMonth = `?rooms=B&focus=${future(75).slice(0, 7)}`;
    const guestClosed = await (await fetch(`${base}/g/${ann.token}${closedMonth}`)).text();
    assert.ok(!guestClosed.includes('renovated') && guestClosed.includes('Unavailable: Den'));
    const adminClosed = await (await fetch(`${base}/admin${closedMonth}`, { headers: { cookie } })).text();
    assert.ok(adminClosed.includes(`closed ${future(70)} to ${future(79)}: Being renovated`) && adminClosed.includes('Den closed: Being renovated'));
    assert.match(await cell(ann, 75, '?rooms=B'), /class="[^"]*blocked/);
    assert.doesNotMatch(await cell(ann, 75, '?rooms=A2'), /blocked/);
    assert.match(await admin('/admin/closures', { room: 'A1', first_day: future(72), last_day: future(72) }), /1 existing reservation overlaps/);
    const closure = db.prepare("SELECT id FROM closures WHERE room = 'B'").get();
    await post(`/admin/closures/${closure.id}/delete`, {});                     // needs the admin cookie
    assert.ok(db.prepare('SELECT 1 FROM closures WHERE id = ?').get(closure.id));
    await post(`/admin/closures/${closure.id}/delete`, {}, cookie);
    assert.match(await book(ann, 'B', 72, 72), /ok=/);

    // Year view blacks out a day only when a selected room is taken
    assert.match(await cell(ann, 14), /class="[^"]*blocked/);                    // A1 taken (Bob, 13 to 14)
    assert.doesNotMatch(await cell(ann, 15), /blocked/);
    assert.doesNotMatch(await cell(ann, 14, '?rooms=A2&rooms=B'), /blocked/);
    assert.match(await cell(ann, 14, '?rooms=A1&rooms=B'), /blocked/);
    assert.match(await cell(ann, 22, '?rooms=P'), /blocked/);                    // whole-house booking blocks every room

    // Guests never see who else is staying; admins do
    const annHtml = await (await fetch(`${base}/g/${ann.token}`)).text();
    assert.ok(!annHtml.includes('Bob') && !annHtml.includes("Who's coming"));
    assert.ok(annHtml.includes('Reserved: Guest 1'));
    assert.ok((await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).includes('Bob: Guest 1'));

    // The date picker (and its labelled targets) appears only once a month is focused
    const twelve = await (await fetch(`${base}/g/${ann.token}`)).text();
    assert.ok(!twelve.includes('class="pick"') && !twelve.includes('<script>'));
    assert.ok(twelve.includes('data-range-label="make a reservation"'));
    const picker = await (await fetch(`${base}/g/${ann.token}?focus=${future(40).slice(0, 7)}`)).text();
    assert.ok(picker.includes('<div class="pick" hidden>') && picker.includes('Clear selection') && picker.includes('(function datePicker()'));
    assert.ok((await (await fetch(`${base}/admin?focus=${future(40).slice(0, 7)}`, { headers: { cookie } })).text())
      .includes('data-range-label="suggestion, range 3"'));

    // Focusing a month shows it with its neighbours and keeps the room filter
    const month = future(40).slice(0, 7);
    const focused = await (await fetch(`${base}/g/${ann.token}?rooms=B&focus=${month}`)).text();
    assert.equal(focused.match(/<table class="month/g).length, 3);
    assert.match(focused, new RegExp(`<table class="month current"><caption><a href="[^"]*focus=${month}`));
    assert.match(focused, /rooms=B&amp;focus=/);
    assert.equal((await (await fetch(`${base}/g/${ann.token}?focus=2027-13`)).text()).match(/<table class="month/g).length, 12);

    // Suggested dates: shown only to that guest, booked with a note, then the whole batch clears
    const range = (a, b) => [['first_day', a === '' ? '' : future(a)], ['last_day', b === '' ? '' : future(b)]];
    assert.match(await admin('/admin/suggestions', [['guest_id', ann.id], ['room', ''], ...range(-3, -1)]), /err=.*past/);
    assert.match(await admin('/admin/suggestions', [['guest_id', ann.id], ['room', ''], ...range('', '')]), /err=/);
    assert.match(await admin('/admin/suggestions', [['guest_id', ann.id], ['room', ''], ...range(100, 102), ...range(110, 111), ...range('', '')]), /ok=/);
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 2);
    const annPage = await (await fetch(`${base}/g/${ann.token}`)).text();
    assert.ok(annPage.includes(`value="${future(110)}"`) && annPage.includes(`value="${future(111)}"`));   // prefilled inclusive
    assert.ok(!(await (await fetch(`${base}/g/${bob.token}`)).text()).includes(`value="${future(110)}"`));
    const [, second] = db.prepare('SELECT id FROM suggestions ORDER BY check_in').all();
    await post(`/g/${bob.token}/book`, { suggestion_id: second.id, room: 'A1', first_day: future(200), last_day: future(200) });
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 2);    // Bob can't clear Ann's
    assert.match(decodeURIComponent((await post(`/g/${ann.token}/book`, { suggestion_id: second.id, room: 'B',
      first_day: future(110), last_day: future(111), note: 'Bringing the dog' })).headers.get('location')), /ok=/);
    const viaSuggestion = db.prepare('SELECT note, check_out FROM reservations WHERE check_in = ?').get(future(110));
    assert.deepEqual({ ...viaSuggestion }, { note: 'Bringing the dog', check_out: future(112) });
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 0);

    // A guest sees their own bookings and notes (list and calendar); other guests don't
    const dogMonth = `?rooms=B&focus=${future(110).slice(0, 7)}`;
    const annOwn = await (await fetch(`${base}/g/${ann.token}${dogMonth}`)).text();
    assert.ok(annOwn.includes(`Den, ${future(110)} to ${future(111)} <span class="muted">(Bringing the dog)</span>`));
    assert.match(annOwn, new RegExp(`<td data-d="${future(110)}" class="[^"]*blocked mine[^"]*" title="Your booking: Den \\(Bringing the dog\\)"`));
    const bobView = await (await fetch(`${base}/g/${bob.token}${dogMonth}`)).text();
    assert.ok(!bobView.includes('Bringing the dog'));
    const bobCell = bobView.match(new RegExp(`<td data-d="${future(110)}"[^>]*>`))[0];
    assert.match(bobCell, /blocked/);
    assert.doesNotMatch(bobCell, /mine/);
    assert.match(bobCell, /title="Reserved: Den"/);

    // Guests cannot cancel each other's reservations
    const annRes = db.prepare('SELECT id FROM reservations WHERE guest_id = ?').get(ann.id);
    await post(`/g/${bob.token}/cancel/${annRes.id}`, {});
    assert.ok(db.prepare('SELECT 1 FROM reservations WHERE id = ?').get(annRes.id));
    await post(`/g/${ann.token}/cancel/${annRes.id}`, {});
    assert.ok(!db.prepare('SELECT 1 FROM reservations WHERE id = ?').get(annRes.id));

    // Revoked link stops working
    await post(`/admin/guests/${bob.id}/revoke`, {}, cookie);
    assert.equal((await fetch(`${base}/g/${bob.token}`)).status, 404);

    // Pages render and escape names
    await post('/admin/guests', { name: '<script>x</script>' }, cookie);
    await post('/admin/guests', { name: "O'Brien" }, cookie);
    const adminHtml = await (await fetch(`${base}/admin`, { headers: { cookie } })).text();
    assert.ok(adminHtml.includes('&lt;script&gt;') && !adminHtml.includes('<script>x'));
    assert.ok(!/confirm\([^)]*O/.test(adminHtml));                           // no names inside inline JS
    assert.equal((await fetch(`${base}/admin`, { headers: { cookie: 'admin=é' } })).status, 200);
    assert.equal((await fetch(`${base}/g/${ann.token}?rooms=nope`)).status, 200);
  } finally {
    server.close();
  }
});

test('email notifications for bookings and cancellations', async () => {
  const sent = [];
  let failNext = false;
  const { server, db, base, post } = await start(async message => {
    if (failNext) {
      const error = typeof failNext === 'string' ? Object.assign(new Error('Invalid login'), { response: failNext }) : new Error('smtp down');
      failNext = false;
      throw error;
    }
    sent.push(message);
  });
  const settle = () => new Promise(r => setTimeout(r, 20));
  try {
    const cookie = (await post('/admin/login', { password: PASSWORD })).headers.get('set-cookie').split(';')[0];
    const loc = r => decodeURIComponent(r.headers.get('location'));
    await post('/admin/guests', { name: 'Ann' }, cookie);
    const ann = db.prepare('SELECT * FROM guests').get();
    const book = (a, b, note = '') => post(`/g/${ann.token}/book`, { room: 'B', first_day: future(a), last_day: future(b), note });

    await book(1, 1);                                                          // no addresses yet: nothing sent
    await settle();
    assert.equal(sent.length, 0);

    assert.match(loc(await post('/admin/email', { emails: 'mom@example.com, not-an-email' }, cookie)), /err=.*not-an-email/);
    assert.match(loc(await post('/admin/email', { emails: 'Mom@example.com; dad@example.com mom@example.com' }, cookie)), /ok=/);
    assert.ok((await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).includes('value="mom@example.com, dad@example.com"'));
    await post('/admin/email', { emails: 'eve@example.com' });                // needs the admin cookie
    assert.ok((await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).includes('mom@example.com'));

    assert.match(loc(await book(10, 12, 'Bringing the dog')), /ok=/);
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'mom@example.com, dad@example.com');
    assert.match(sent[0].subject, /^New booking: Ann, Den, .* \(3 days\)$/);
    assert.match(sent[0].text, /Their note: Bringing the dog/);
    assert.match(sent[0].text, new RegExp(`Admin page: ${base}/admin$`));

    const res = db.prepare('SELECT id FROM reservations WHERE check_in = ?').get(future(10));
    await new Promise(r => require('node:http').request(`${base}/g/${ann.token}/cancel/${res.id}`,
      { method: 'POST', headers: { host: 'evil.example' } }, r).end());
    await settle();
    assert.match(sent[1].subject, /^Cancelled: Ann, Den/);
    assert.ok(!sent[1].text.includes('evil.example'));                       // guest requests can't change email links

    failNext = true;                                                           // a failed email doesn't block booking
    assert.match(loc(await book(20, 20)), /ok=/);
    await settle();
    assert.equal(sent.length, 2);

    assert.match(loc(await post('/admin/email/test', {}, cookie)), /ok=Test email sent/);
    failNext = true;
    assert.match(loc(await post('/admin/email/test', {}, cookie)), /err=Couldn't send: smtp down/);
    failNext = '534-5.7.9 Application-specific password required. https://support.google.com/mail/?p=InvalidSecondFactor';
    assert.match(loc(await post('/admin/email/test', {}, cookie)), /err=Couldn't send: Gmail needs an app password, not the regular Gmail password/);
    failNext = '535-5.7.8 Username and Password not accepted. https://support.google.com/mail/?p=BadCredentials';
    assert.match(loc(await post('/admin/email/test', {}, cookie)), /err=Couldn't send: Gmail didn't accept the address and app password/);
    assert.match(loc(await post('/admin/email', { emails: '' }, cookie)), /turned off/);
    await book(30, 30);
    await settle();
    assert.equal(sent.length, 3);                                              // only the test email was added
  } finally {
    server.close();
  }
});

test('an existing database gains the Primary room without losing data', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-'));
  const file = path.join(dir, 'house.db');
  try {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE guests (id INTEGER PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE);
      CREATE TABLE reservations (id INTEGER PRIMARY KEY, guest_id INTEGER NOT NULL REFERENCES guests(id),
        room TEXT NOT NULL CHECK (room IN ('A1', 'A2', 'B', 'ALL')), check_in TEXT NOT NULL, check_out TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', CHECK (check_in < check_out));
      CREATE TABLE suggestions (id INTEGER PRIMARY KEY, guest_id INTEGER NOT NULL REFERENCES guests(id), batch TEXT NOT NULL,
        room TEXT CHECK (room IN ('A1', 'A2', 'B', 'ALL')), check_in TEXT NOT NULL, check_out TEXT NOT NULL, CHECK (check_in < check_out));
      CREATE TABLE room_notes (id INTEGER PRIMARY KEY, room TEXT NOT NULL CHECK (room IN ('A1', 'A2', 'B', 'ALL')),
        check_in TEXT NOT NULL, check_out TEXT NOT NULL, note TEXT NOT NULL, CHECK (check_in < check_out));
      INSERT INTO guests VALUES (1, 'Ann', 'x');
      INSERT INTO reservations VALUES (7, 1, 'B', '2030-01-01', '2030-01-03', 'hi');
      INSERT INTO suggestions VALUES (3, 1, 'b', NULL, '2030-02-01', '2030-02-02');
      INSERT INTO room_notes VALUES (1, 'A2', '2030-03-01', '2030-03-05', 'Being renovated');`);
    old.close();
    for (let i = 0; i < 2; i++) {                                              // and reopening is a no-op
      const { db } = createApp({ dbPath: file, adminPassword: PASSWORD });
      assert.deepEqual({ ...db.prepare('SELECT * FROM reservations WHERE id = 7').get() },
        { id: 7, guest_id: 1, room: 'B', check_in: '2030-01-01', check_out: '2030-01-03', note: 'hi' });
      assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 1);
      assert.equal(db.prepare('SELECT note FROM closures').get().note, 'Being renovated');
      if (i === 0) {
        db.prepare("INSERT INTO reservations (guest_id, room, check_in, check_out) VALUES (1, 'P', '2030-04-01', '2030-04-02')").run();
        db.prepare("INSERT INTO closures (room, check_in, check_out) VALUES ('P', '2030-05-01', '2030-05-02')").run();
      }
      assert.throws(() => db.prepare("INSERT INTO reservations (guest_id, room, check_in, check_out) VALUES (1, 'Z', '2030-06-01', '2030-06-02')").run());
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
