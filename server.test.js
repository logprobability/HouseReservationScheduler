const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('./server');

const PASSWORD = 'test-password';

async function start() {
  const { server, db } = createApp({ dbPath: ':memory:', adminPassword: PASSWORD, loginDelayMs: 200 });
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

    // Room notes are shown to guests (list + calendar) but don't block bookings
    assert.match(decodeURIComponent((await post('/admin/notes', { room: 'B', check_in: future(70), check_out: future(80), note: '' }, cookie)).headers.get('location')), /err=/);
    await post('/admin/notes', { room: 'B', check_in: future(70), check_out: future(80), note: 'Being renovated' }, cookie);
    assert.match(await book(ann, 'B', 72, 73), /ok=/);
    const guestHtml = await (await fetch(`${base}/g/${ann.token}?m=${future(75).slice(0, 7)}`)).text();
    assert.ok(guestHtml.includes('Being renovated') && guestHtml.includes('class="taken noted'));
    const note = db.prepare('SELECT id FROM room_notes').get();
    await post(`/admin/notes/${note.id}/delete`, {});                         // needs the admin cookie
    assert.ok(db.prepare('SELECT 1 FROM room_notes').get());
    await post(`/admin/notes/${note.id}/delete`, {}, cookie);
    assert.ok(!db.prepare('SELECT 1 FROM room_notes').get());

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
    assert.equal((await fetch(`${base}/g/${ann.token}?m=${future(10).slice(0, 7)}`)).status, 200);
  } finally {
    server.close();
  }
});
