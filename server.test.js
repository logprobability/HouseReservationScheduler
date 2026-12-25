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

    const book = (g, room, a, b) => post(`/g/${g.token}/book`, { room, check_in: future(a), check_out: future(b) })
      .then(r => decodeURIComponent(r.headers.get('location')));

    assert.match(await book(ann, 'A1', 10, 13), /ok=/);
    assert.match(await book(bob, 'A1', 12, 14), /err=.*already reserved/);   // same room overlaps
    assert.match(await book(bob, 'A1', 13, 15), /ok=/);                       // checkout day = next check-in
    assert.match(await book(bob, 'A2', 10, 13), /ok=/);                       // other A room is separate
    assert.match(await book(bob, 'ALL', 5, 11), /err=/);                      // whole house blocked by any room
    assert.match(await book(bob, 'ALL', 20, 25), /ok=/);
    assert.match(await book(ann, 'B', 24, 26), /err=/);                       // single room blocked by whole house
    assert.match(await book(ann, 'B', 3, 2), /err=/);                         // bad range
    assert.match(await book(ann, 'C', 30, 31), /err=/);                       // unknown room
    assert.match(await book(ann, 'toString', 30, 31), /err=/);

    // Concurrent identical requests: exactly one succeeds
    await Promise.all([1, 2, 3, 4, 5].map(() => book(ann, 'B', 40, 42)));
    assert.equal(db.prepare("SELECT count(*) n FROM reservations WHERE room = 'B'").get().n, 1);

    // Family stays are informational only
    await post('/admin/family', { check_in: future(50), check_out: future(60) }, cookie);
    assert.match(await book(ann, 'ALL', 52, 54), /ok=/);

    // Closures block bookings for that room (and the whole house), and show as taken
    const closeMsg = await post('/admin/closures', { room: 'B', check_in: future(70), check_out: future(80), note: 'Being renovated' }, cookie)
      .then(r => decodeURIComponent(r.headers.get('location')));
    assert.match(closeMsg, /ok=Den closed\.$/);
    assert.match(await book(ann, 'B', 72, 73), /err=.*closed.*Being renovated/);
    assert.match(await book(ann, 'ALL', 79, 81), /err=.*closed/);
    assert.match(await book(ann, 'A1', 72, 73), /ok=/);                         // other rooms stay open
    assert.match(await book(ann, 'B', 80, 81), /ok=/);                          // reopens on the "until" night
    assert.ok((await (await fetch(`${base}/g/${ann.token}`)).text()).includes('Being renovated'));
    const cell = async (g, d, query = '') => {
      const html = await (await fetch(`${base}/g/${g.token}${query}`)).text();
      return html.match(new RegExp(`<td data-d="${future(d)}"[^>]*>`))[0];
    };
    assert.match(await cell(ann, 75, '?rooms=B'), /class="[^"]*blocked/);
    assert.doesNotMatch(await cell(ann, 75, '?rooms=A2'), /blocked/);
    assert.match(await post('/admin/closures', { room: 'A1', check_in: future(72), check_out: future(73) }, cookie)
      .then(r => decodeURIComponent(r.headers.get('location'))), /1 existing reservation overlaps/);
    const closure = db.prepare("SELECT id FROM closures WHERE room = 'B'").get();
    await post(`/admin/closures/${closure.id}/delete`, {});                     // needs the admin cookie
    assert.ok(db.prepare('SELECT 1 FROM closures WHERE id = ?').get(closure.id));
    await post(`/admin/closures/${closure.id}/delete`, {}, cookie);
    assert.match(await book(ann, 'B', 72, 73), /ok=/);

    // Year view blacks out a night only when a selected room is taken
    assert.match(await cell(ann, 14), /class="[^"]*blocked/);                    // A1 taken that night
    assert.doesNotMatch(await cell(ann, 14, '?rooms=A2&rooms=B'), /blocked/);
    assert.match(await cell(ann, 14, '?rooms=A1&rooms=B'), /blocked/);
    assert.match(await cell(ann, 22, '?rooms=B'), /blocked/);                    // whole-house booking blocks every room

    // Focusing a month shows it with its neighbours and keeps the room filter
    const month = future(40).slice(0, 7);
    const focused = await (await fetch(`${base}/g/${ann.token}?rooms=B&focus=${month}`)).text();
    assert.equal(focused.match(/<table class="month/g).length, 3);
    assert.match(focused, new RegExp(`<table class="month current"><caption><a href="[^"]*focus=${month}`));
    assert.match(focused, /rooms=B&amp;focus=/);
    assert.equal((await (await fetch(`${base}/g/${ann.token}?focus=2027-13`)).text()).match(/<table class="month/g).length, 12);

    // Suggested dates: shown only to that guest, booked with a note, then the whole batch clears
    const suggest = form => post('/admin/suggestions', form, cookie).then(r => decodeURIComponent(r.headers.get('location')));
    assert.match(await suggest([['guest_id', ann.id], ['room', ''], ['check_in', future(-3)], ['check_out', future(-1)]]), /err=.*past/);
    assert.match(await suggest([['guest_id', ann.id], ['room', ''], ['check_in', ''], ['check_out', '']]), /err=/);
    assert.match(await suggest([['guest_id', ann.id], ['room', ''], ['check_in', future(100)], ['check_out', future(103)],
      ['check_in', future(110)], ['check_out', future(112)], ['check_in', ''], ['check_out', '']]), /ok=/);
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 2);
    assert.ok((await (await fetch(`${base}/g/${ann.token}`)).text()).includes(`value="${future(110)}"`));
    assert.ok(!(await (await fetch(`${base}/g/${bob.token}`)).text()).includes(`value="${future(110)}"`));
    const [, second] = db.prepare('SELECT id FROM suggestions ORDER BY check_in').all();
    await post(`/g/${bob.token}/book`, { suggestion_id: second.id, room: 'A1', check_in: future(200), check_out: future(201) });
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 2);    // Bob can't clear Ann's
    assert.match(decodeURIComponent((await post(`/g/${ann.token}/book`, { suggestion_id: second.id, room: 'B',
      check_in: future(110), check_out: future(112), note: 'Bringing the dog' })).headers.get('location')), /ok=/);
    assert.equal(db.prepare("SELECT note FROM reservations WHERE check_in = ?").get(future(110)).note, 'Bringing the dog');
    assert.equal(db.prepare('SELECT count(*) n FROM suggestions').get().n, 0);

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
    if (failNext) { failNext = false; throw new Error('smtp down'); }
    sent.push(message);
  });
  const settle = () => new Promise(r => setTimeout(r, 20));
  try {
    const cookie = (await post('/admin/login', { password: PASSWORD })).headers.get('set-cookie').split(';')[0];
    const loc = r => decodeURIComponent(r.headers.get('location'));
    await post('/admin/guests', { name: 'Ann' }, cookie);
    const ann = db.prepare('SELECT * FROM guests').get();
    const book = (a, b, note = '') => post(`/g/${ann.token}/book`, { room: 'B', check_in: future(a), check_out: future(b), note });

    await book(1, 2);                                                          // no addresses yet: nothing sent
    await settle();
    assert.equal(sent.length, 0);

    assert.match(loc(await post('/admin/email', { emails: 'mom@example.com, not-an-email' }, cookie)), /err=.*not-an-email/);
    assert.match(loc(await post('/admin/email', { emails: 'Mom@example.com; dad@example.com mom@example.com' }, cookie)), /ok=/);
    assert.ok((await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).includes('value="mom@example.com, dad@example.com"'));
    await post('/admin/email', { emails: 'eve@example.com' });                // needs the admin cookie
    assert.ok((await (await fetch(`${base}/admin`, { headers: { cookie } })).text()).includes('mom@example.com'));

    assert.match(loc(await book(10, 13, 'Bringing the dog')), /ok=/);
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'mom@example.com, dad@example.com');
    assert.match(sent[0].subject, /^New booking: Ann, Den, .* \(3 nights\)$/);
    assert.match(sent[0].text, /Their note: Bringing the dog/);
    assert.match(sent[0].text, new RegExp(`Admin page: ${base}/admin$`));

    const res = db.prepare('SELECT id FROM reservations WHERE check_in = ?').get(future(10));
    await new Promise(r => require('node:http').request(`${base}/g/${ann.token}/cancel/${res.id}`,
      { method: 'POST', headers: { host: 'evil.example' } }, r).end());
    await settle();
    assert.match(sent[1].subject, /^Cancelled: Ann, Den/);
    assert.ok(!sent[1].text.includes('evil.example'));                       // guest requests can't change email links

    failNext = true;                                                           // a failed email doesn't block booking
    assert.match(loc(await book(20, 21)), /ok=/);
    await settle();
    assert.equal(sent.length, 2);

    assert.match(loc(await post('/admin/email/test', {}, cookie)), /ok=Test email sent/);
    failNext = true;
    assert.match(loc(await post('/admin/email/test', {}, cookie)), /err=Couldn't send: smtp down/);
    assert.match(loc(await post('/admin/email', { emails: '' }, cookie)), /turned off/);
    await book(30, 31);
    await settle();
    assert.equal(sent.length, 3);                                              // only the test email was added
  } finally {
    server.close();
  }
});
