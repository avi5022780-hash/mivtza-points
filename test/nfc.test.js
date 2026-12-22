// Runs the real server on a throwaway database and drives it over HTTP.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');

const PORT = 3977, BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mivtza-'));
let proc, cookie, db, station, token, shacharit, ids;
const T1 = '04A1B2C3D4E501', T2 = '04A1B2C3D4E502';

const add = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
const thisSunday = add(today, -new Date(today + 'T00:00:00Z').getUTCDay());
// a past week, so every day of it may be reported
const week = add(thisSunday, -7);
// the moment when the clock in Israel shows this time
function il(date, time) {
  for (const off of [2, 3]) {
    const d = new Date(Date.parse(`${date}T${time}:20Z`) - off * 36e5);
    if (new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }).format(d) === time) return d.toISOString();
  }
}
async function call(method, url, body, headers = {}) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', cookie, ...headers }, body: body && JSON.stringify(body) });
  if (url === '/api/login') cookie = res.headers.get('set-cookie').split(';')[0];
  return { status: res.status, ...(await res.json()) };
}
const tap = (uid, date, time) => call('POST', '/api/admin/nfc/demo-scan', { station_id: station, uid, at: il(date, time) });
const total = async id => (await call('GET', `/api/students/${id}/card`)).total;
const live = from => db.prepare('UPDATE students SET nfc_from = ? WHERE nfc_pilot = 1').run(from);
const typed = (sid, value, w = week) => call('POST', '/api/entry', { class_id: ids.m1, date: w, changes: [{ student_id: sid, item_id: shacharit, value }] });
const stationScan = (body, t = token) => call('POST', '/station/api/scan', body, { Authorization: 'Bearer ' + t });

before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'demo.js'], { cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: dir, PORT, ADMIN_PASSWORD: 'only-a-test' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => proc.stdout.on('data', d => String(d).includes('Listening') && r()));
  await call('POST', '/api/login', { username: 'admin', password: 'only-a-test' });
  db = new DatabaseSync(path.join(dir, 'mivtza-demo.db'));
  db.exec("UPDATE items SET nfc = 0 WHERE name LIKE 'בדיקת מדבקה%'");
  shacharit = db.prepare("SELECT id FROM items WHERE name = 'שחרית'").get().id;
  const c = db.prepare('SELECT id FROM classes ORDER BY id').all().map(x => x.id);
  ids = { m1: c[0], m2: c[1], a1: c[2] };
});
after(() => { proc.kill(); db.close(); fs.rmSync(dir, { recursive: true }); });

test('the trial copy uses its own database file', () => {
  assert.ok(!fs.existsSync(path.join(dir, 'mivtza.db')));
});

test('a station pairs once, with a one-time code', async () => {
  const st = await call('POST', '/api/admin/nfc/stations', { name: 'בדיקה' });
  station = st.id;
  assert.equal((await call('POST', '/station/api/pair', { code: '00000000' })).status, 403);
  token = (await call('POST', '/station/api/pair', { code: st.code })).token;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal((await call('POST', '/station/api/pair', { code: st.code })).status, 403);
  assert.equal((await stationScan({ uid: T1, scan_id: 'aaaaaaaa1' }, 'f'.repeat(64))).status, 401);
  assert.equal((await fetch(BASE + '/api/admin/nfc', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
});

test('assigning: tap, approve, and one sticker for one student', async () => {
  const assign = async (student_id, uid) => {
    await call('POST', '/api/admin/nfc/assign', { student_id, station_id: station });
    assert.equal((await stationScan({ uid, scan_id: crypto.randomUUID() })).result, 'assign');
    return call('POST', `/api/admin/nfc/assign/${station}/confirm`, { uid, student_id });
  };
  assert.equal((await assign(1, T1)).status, 200);
  assert.equal((await assign(2, T1)).status, 400);
  await call('DELETE', `/api/admin/nfc/assign/${station}`);
  assert.equal((await assign(2, T2)).status, 200);
  assert.equal((await call('POST', '/api/admin/nfc/assign', { student_id: 6, station_id: station })).status, 404); // not in the pilot
});

test('trial: recorded, no points, and teachers still type', async () => {
  const r = await tap(T1, week, '07:20');
  assert.deepEqual([r.result, r.trial, r.points], ['present', true, null]);
  assert.equal(await total(1), 0);
  assert.equal((await typed(1, 2)).status, 200);
  assert.equal(await total(1), 20);
  const cmp = await call('GET', '/api/admin/nfc/compare?date=' + week);
  assert.deepEqual(cmp.cells[`1:${shacharit}`], { present: 1, late: 0, typed: 2 });
  await typed(1, null);
  db.exec('DELETE FROM attendance');
});

test('counting: on time, late, edges of the hours, and no double points', async () => {
  live(week);
  assert.deepEqual((({ result, points, total }) => ({ result, points, total }))(await tap(T1, week, '07:30')), { result: 'present', points: 10, total: 10 });
  assert.equal((await tap(T1, week, '07:31')).result, 'already');
  assert.equal((await tap(T1, week, '07:39')).result, 'already');
  const late = await tap(T1, add(week, 1), '07:31');
  assert.deepEqual([late.result, late.points, late.total], ['late', 5, 15]);
  assert.equal((await tap(T1, add(week, 2), '07:14')).result, 'closed');
  assert.equal((await tap(T1, add(week, 2), '07:41')).result, 'closed');
  assert.equal((await tap(T1, add(week, 5), '07:20')).result, 'closed'); // Friday is not a day of this item
  assert.equal((await tap('04FFFFFFFFFF01', week, '07:20')).result, 'unknown');
  assert.equal(await total(1), 15);
});

test('two stations at once and a resent report give points once', async () => {
  const d = add(week, 2);
  const rs = await Promise.all(Array.from({ length: 8 }, () => tap(T2, d, '07:20')));
  assert.equal(rs.filter(r => r.result === 'present').length, 1);
  assert.equal(await total(2), 10);
  const scan = { uid: T2, scan_id: 'same-report-1', at: new Date().toISOString() };
  const a = await stationScan(scan), b = await stationScan(scan);
  assert.deepEqual(a, b);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scans WHERE scan_id = 'same-report-1'").get().n, 1);
});

test('teachers cannot change sticker cells, also through the week move', async () => {
  assert.equal((await typed(1, 5)).status, 400);
  assert.equal((await typed(6, 1)).status, 400); // another group's student
  const grid = await call('GET', `/api/entry?class_id=${ids.m1}&date=${week}`);
  assert.ok(grid.sticker_cells.includes(`1:${shacharit}`));
  assert.equal(grid.sticker_cells.some(c => !c.endsWith(`:${shacharit}`)), false);
  assert.equal((await call('POST', '/api/entry/move', { class_id: ids.m1, from: week, to: add(week, -7), overwrite: true })).status, 400);
  assert.equal(await total(1), 15);
});

test('students outside the pilot are typed as before', async () => {
  const r = await call('POST', '/api/entry', { class_id: ids.m2, date: week, changes: [{ student_id: 6, item_id: shacharit, value: 3 }] });
  assert.equal(r.status, 200);
  assert.equal(await total(6), 30);
});

test('manual correction updates points and is logged', async () => {
  const fix = status => call('PUT', '/api/admin/nfc/day', { student_id: 1, item_id: shacharit, date: add(week, 1), status });
  await fix('present'); assert.equal(await total(1), 20);
  await fix(null); assert.equal(await total(1), 10);
  await fix('late'); assert.equal(await total(1), 15);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'nfc-fix'").get().n, 3);
});

test('back to usual reporting keeps the points, and a typed number replaces them', async () => {
  await call('POST', '/api/admin/nfc/pilot', { class_id: ids.m1, on: false });
  assert.equal(await total(1), 15);
  assert.equal((await typed(1, 4)).status, 200);
  assert.equal(await total(1), 40); // 4 x 10, without the 5 late points on top
  assert.equal((await tap(T1, add(week, 3), '07:20')).result, 'rejected');
});

test('points can start only on a Sunday that has not passed', async () => {
  await call('POST', '/api/admin/nfc/pilot', { class_id: ids.m1, on: true });
  const start = date => call('POST', '/api/admin/nfc/start', { date });
  assert.equal((await start(add(thisSunday, 8))).status, 400);
  assert.equal((await start(week)).status, 400);
  assert.equal((await start(add(thisSunday, 7))).status, 200);
});

test('a cancelled sticker stops working and a disabled station is refused', async () => {
  const id = db.prepare('SELECT id FROM tags WHERE uid = ? AND active = 1').get(T1).id;
  await call('POST', `/api/admin/nfc/tags/${id}/cancel`, { reason: 'אבדה' });
  assert.equal((await tap(T1, week, '07:20')).result, 'unknown');
  await call('PUT', `/api/admin/nfc/stations/${station}`, { active: false });
  assert.equal((await stationScan({ uid: T2, scan_id: 'aaaaaaaa9' })).status, 403);
});
