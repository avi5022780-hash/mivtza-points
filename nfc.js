// Attendance by NFC stickers: stations (Android phones), sticker assignment, time windows, and the pilot.
//
// A student takes part when nfc_pilot = 1. Until nfc_from (a Sunday) arrives the reports are only
// recorded (trial). From that week on, items marked nfc belong to the stickers for that student:
// the weekly count in entries is derived from attendance, late arrivals add late_points, and the
// entry screens refuse to change those cells. That way each student+item+week has one source only.
const crypto = require('crypto');

const PAIR_MINUTES = 10;
const ASSIGN_MINUTES = 3;
const REPEAT_SECONDS = 60; // the same sticker held or tapped again must not run into the next activity
const ONLINE_SECONDS = 90;
const MAX_DELAY_MS = 24 * 3600 * 1000;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const fullName = s => `${s.first_name} ${s.last_name}`.trim();

function israelTime(at) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

module.exports = function setupNfc(ctx) {
  const { app, db, demo, wrap, fail, staff, adminOnly, audit, isDate, today, weekday, addDays, weekStart,
          inWindow, getSettings, computeTotals } = ctx;

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  // ---------- who reports what ----------

  const countsFor = (student, item, ws) =>
    !!(item.nfc && student.nfc_pilot && student.nfc_from && ws >= student.nfc_from);

  // Returns a test: does this student+item+week belong to the stickers?
  function stickerCells() {
    const students = new Map(db.prepare("SELECT id, nfc_pilot, nfc_from FROM students WHERE nfc_pilot = 1 AND nfc_from != ''").all().map(s => [s.id, s]));
    const items = new Map(db.prepare('SELECT id, nfc FROM items WHERE nfc = 1').all().map(i => [i.id, i]));
    return (sid, iid, ws) => {
      const s = students.get(Number(sid)), i = items.get(Number(iid));
      return !!s && !!i && countsFor(s, i, ws);
    };
  }

  function latePoints() {
    return db.prepare(`SELECT a.student_id, a.item_id, a.date, i.late_points AS points FROM attendance a
      JOIN items i ON i.id = a.item_id WHERE a.status = 'late' AND a.counted = 1 AND i.late_points != 0`).all();
  }

  // A count typed by hand (after a student went back to the usual reporting) replaces the sticker days.
  function handEdited(sid, iid, ws) {
    db.prepare('UPDATE attendance SET counted = 0 WHERE student_id = ? AND item_id = ? AND date BETWEEN ? AND ? AND counted = 1')
      .run(sid, iid, ws, addDays(ws, 6));
  }

  function syncCount(sid, item, ws, userId) {
    const n = db.prepare(`SELECT COUNT(*) AS n FROM attendance WHERE student_id = ? AND item_id = ?
      AND date BETWEEN ? AND ? AND status = 'present' AND counted = 1`).get(sid, item.id, ws, addDays(ws, 6)).n;
    const value = item.kind === 'weekly' ? Math.min(n, 1) : n;
    if (!value) db.prepare('DELETE FROM entries WHERE student_id = ? AND item_id = ? AND date = ?').run(sid, item.id, ws);
    else db.prepare(`INSERT INTO entries (student_id, item_id, date, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (student_id, item_id, date) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(sid, item.id, ws, value, userId, new Date().toISOString());
  }

  // ---------- activities and their hours ----------

  function takesPlace(item, date) {
    return item.active && item.kind !== 'exam' && item.days.split(',').includes(String(weekday(date)))
      && inWindow(item, weekStart(date)) && (!item.from_date || date >= item.from_date) && (!item.to_date || date <= item.to_date)
      && !db.prepare('SELECT 1 FROM days_off WHERE date = ?').get(date)
      && !db.prepare('SELECT 1 FROM weeks WHERE start_date = ? AND vacation = 1').get(weekStart(date));
  }

  // The hours of every sticker activity on a date. Hours set for one weekday replace the usual ones.
  function dayWindows(date) {
    const wd = weekday(date);
    const all = db.prepare('SELECT * FROM item_windows WHERE weekday IS NULL OR weekday = ?').all(wd);
    return db.prepare('SELECT * FROM items WHERE nfc = 1').all().filter(i => takesPlace(i, date)).flatMap(item => {
      const mine = all.filter(w => w.item_id === item.id);
      const w = mine.find(x => x.weekday != null) || mine[0];
      return w ? [{ ...w, item }] : [];
    }).sort((a, b) => a.start.localeCompare(b.start) || a.id - b.id);
  }
  const openWindows = t => dayWindows(t.date).filter(w => w.start <= t.time && t.time <= w.late_until);

  // ---------- a sticker touches a station ----------

  const pendingAssign = new Map(); // station id -> { student_id, expires, uid }
  function assignFor(stationId) {
    const p = pendingAssign.get(stationId);
    if (p && p.expires < Date.now()) { pendingAssign.delete(stationId); return null; }
    return p || null;
  }

  const cleanUid = u => {
    const uid = String(u || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
    return /^([0-9A-F]{2}){4,10}$/.test(uid) ? uid : '';
  };

  function decide(station, uid, at) {
    const tag = db.prepare(`SELECT s.* FROM tags t JOIN students s ON s.id = t.student_id WHERE t.uid = ? AND t.active = 1`).get(uid);
    if (!tag) return { result: 'unknown', message: 'המדבקה לא מוכרת. נא לפנות למזכירות' };
    const student = tag;
    const who = { student_id: student.id, name: fullName(student) };
    if (!student.active || !student.nfc_pilot) return { result: 'rejected', ...who, message: 'הדיווח במדבקה לא פעיל עבורך' };
    const t = israelTime(at);
    const open = openWindows(t);
    if (!open.length) return { result: 'closed', ...who, message: 'אין כרגע פעילות פתוחה לדיווח' };

    const reported = w => db.prepare('SELECT * FROM attendance WHERE student_id = ? AND item_id = ? AND date = ?').get(student.id, w.item.id, t.date);
    const w = open.find(x => !reported(x));
    const recent = db.prepare(`SELECT item_id FROM scans WHERE student_id = ? AND result IN ('present','late')
      AND scanned_at BETWEEN ? AND ? LIMIT 1`).get(student.id, new Date(at - REPEAT_SECONDS * 1000).toISOString(), new Date(at.getTime() + REPEAT_SECONDS * 1000).toISOString());
    if (!w || recent) {
      const item = recent ? db.prepare('SELECT * FROM items WHERE id = ?').get(recent.item_id) : open[open.length - 1].item;
      return { result: 'already', ...who, item_id: item.id, item: item.name, message: 'כבר דיווחת' };
    }

    const status = t.time <= w.present_until ? 'present' : 'late';
    const ws = weekStart(t.date);
    const counted = countsFor(student, w.item, ws) ? 1 : 0;
    const before = counted ? computeTotals().perStudent.get(student.id)?.total || 0 : 0;
    db.prepare(`INSERT INTO attendance (student_id, item_id, date, status, source, at, station_id, counted, updated_at)
      VALUES (?, ?, ?, ?, 'sticker', ?, ?, ?, ?)`).run(student.id, w.item.id, t.date, status, t.time, station.id, counted, new Date().toISOString());
    if (counted) syncCount(student.id, w.item, ws, null);
    const total = computeTotals().perStudent.get(student.id)?.total || 0;
    return { result: status, ...who, item_id: w.item.id, item: w.item.name, trial: !counted,
             points: counted ? total - before : null, total: counted ? total : null,
             message: status === 'late' ? 'הדיווח נקלט, באיחור' : 'הדיווח נקלט' };
  }

  // scanId is made by the station, so a report sent twice after a lost connection is answered, not repeated.
  function scan(station, body, anyTime) {
    const uid = cleanUid(body.uid);
    const scanId = String(body.scan_id || '');
    if (!uid || !/^[\w-]{8,64}$/.test(scanId)) fail(400, 'דיווח לא תקין');
    const now = new Date();
    let at = now;
    if (body.at) {
      at = new Date(body.at);
      if (isNaN(at)) fail(400, 'שעה לא תקינה');
      if (!anyTime) {
        if (at > now) at = now;
        if (now - at > MAX_DELAY_MS) return { result: 'rejected', message: 'הדיווח ישן מדי' };
      }
    }
    return tx(() => {
      const seen = db.prepare('SELECT response FROM scans WHERE station_id = ? AND scan_id = ?').get(station.id, scanId);
      if (seen) return JSON.parse(seen.response);
      const p = assignFor(station.id);
      let out;
      if (p && !body.queued) {
        p.uid = uid;
        out = { result: 'assign', message: 'המדבקה נקראה. יש לאשר את השיוך במסך הניהול' };
      } else out = decide(station, uid, at);
      db.prepare(`INSERT INTO scans (station_id, scan_id, uid, student_id, item_id, result, scanned_at, received_at, response)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(station.id, scanId, uid, out.student_id ?? null, out.item_id ?? null, out.result,
          at.toISOString(), now.toISOString(), JSON.stringify(out));
      db.prepare('UPDATE stations SET last_seen = ?, last_scan = ? WHERE id = ?').run(now.toISOString(), now.toISOString(), station.id);
      return out;
    });
  }

  // ---------- station API (the Android app) ----------

  let badPairs = [];
  app.post('/station/api/pair', wrap(req => {
    badPairs = badPairs.filter(t => t > Date.now() - 600000);
    if (badPairs.length >= 20) fail(429, 'יותר מדי ניסיונות. יש לנסות שוב בעוד כמה דקות');
    const code = String(req.body?.code || '').replace(/\D/g, '');
    const st = code && db.prepare('SELECT * FROM stations WHERE pair_hash = ? AND pair_expires > ?').get(sha(code), Date.now());
    if (!st) { badPairs.push(Date.now()); fail(403, 'קוד השיוך שגוי או שפג תוקפו'); }
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare("UPDATE stations SET token_hash = ?, pair_hash = NULL, pair_expires = 0, last_seen = ? WHERE id = ?")
      .run(sha(token), new Date().toISOString(), st.id);
    audit(null, 'nfc-station-pair', st.name);
    return { token, name: st.name };
  }));

  function stationAuth(req, res, next) {
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.get('Authorization') || '')?.[1];
    const st = token && db.prepare('SELECT * FROM stations WHERE token_hash = ?').get(sha(token));
    if (!st) return res.status(401).json({ error: 'העמדה לא משויכת. יש לשייך אותה מחדש' });
    if (!st.active) return res.status(403).json({ error: 'העמדה הושבתה' });
    req.station = st;
    next();
  }

  app.get('/station/api/state', stationAuth, wrap(req => {
    db.prepare('UPDATE stations SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), req.station.id);
    const s = getSettings();
    const t = israelTime(new Date());
    return { station: req.station.name, program_name: s.program_name, demo,
             activity: openWindows(t).at(-1)?.item.name || null, assigning: !!assignFor(req.station.id),
             ...(req.query.logo ? { logo: s.logo } : {}) };
  }));

  app.post('/station/api/scan', stationAuth, wrap(req => scan(req.station, req.body || {}, false)));

  // ---------- management ----------

  const pilotStudents = () => db.prepare('SELECT * FROM students WHERE active = 1 AND nfc_pilot = 1 ORDER BY last_name, first_name').all();

  app.get('/api/admin/nfc', staff, wrap(() => {
    const names = new Map(db.prepare('SELECT id, name FROM classes').all().map(c => [c.id, c.name]));
    const tags = new Map(db.prepare('SELECT * FROM tags WHERE active = 1').all().map(t => [t.student_id, t]));
    const windows = db.prepare('SELECT * FROM item_windows ORDER BY weekday, start').all();
    return {
      demo, today: today(),
      students: pilotStudents().map(s => ({ id: s.id, name: fullName(s), nfc_from: s.nfc_from,
        groups: [names.get(s.morning_class_id), names.get(s.afternoon_class_id)].filter(Boolean).join(' · '),
        tag: tags.has(s.id) ? { id: tags.get(s.id).id, uid: tags.get(s.id).uid, at: tags.get(s.id).assigned_at } : null })),
      classes: db.prepare('SELECT id, name, shift FROM classes ORDER BY shift DESC, sort, name').all().map(c => {
        const col = c.shift === 'afternoon' ? 'afternoon_class_id' : 'morning_class_id';
        return { ...c, ...db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(nfc_pilot), 0) AS pilot FROM students WHERE active = 1 AND ${col} = ?`).get(c.id) };
      }),
      stations: db.prepare('SELECT id, name, location, active, last_seen, last_scan, token_hash IS NOT NULL AS paired FROM stations ORDER BY id').all()
        .map(s => ({ ...s, online: !!s.last_seen && Date.now() - new Date(s.last_seen) < ONLINE_SECONDS * 1000 })),
      items: db.prepare("SELECT id, name, kind, days, points, late_points, nfc FROM items WHERE active = 1 AND kind != 'exam' ORDER BY sort, id").all()
        .map(i => ({ ...i, windows: windows.filter(w => w.item_id === i.id) })),
    };
  }));

  // --- pilot ---

  app.post('/api/admin/nfc/pilot', adminOnly, wrap(req => {
    const cls = db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(req.body?.class_id));
    if (!cls) fail(404, 'קבוצה לא נמצאה');
    const on = !!req.body.on;
    const col = cls.shift === 'afternoon' ? 'afternoon_class_id' : 'morning_class_id';
    const r = on ? db.prepare(`UPDATE students SET nfc_pilot = 1 WHERE active = 1 AND ${col} = ?`).run(cls.id)
      : db.prepare(`UPDATE students SET nfc_pilot = 0, nfc_from = '' WHERE ${col} = ?`).run(cls.id);
    audit(req.user.id, 'nfc-pilot', { group: cls.name, on, students: Number(r.changes) });
    return { ok: true };
  }));

  // Points from stickers start on a Sunday, so a week never mixes typed counts with sticker days.
  app.post('/api/admin/nfc/start', adminOnly, wrap(req => {
    const from = req.body?.date || '';
    const waiting = pilotStudents().filter(s => !s.nfc_from || s.nfc_from > today());
    if (from) {
      if (!isDate(from) || weekday(from) !== 0) fail(400, 'יש לבחור יום ראשון');
      if (from < today()) fail(400, 'יש לבחור יום ראשון שעוד לא עבר');
      if (!waiting.length) fail(400, 'אין תלמידים שממתינים להתחלה');
      if (!db.prepare('SELECT 1 FROM items i JOIN item_windows w ON w.item_id = i.id WHERE i.nfc = 1').get()) fail(400, 'קודם יש להגדיר פעילויות ושעות');
    }
    tx(() => {
      const nfcItems = new Map(db.prepare('SELECT * FROM items WHERE nfc = 1').all().map(i => [i.id, i]));
      for (const s of waiting) {
        if (from) for (const e of db.prepare('SELECT item_id FROM entries WHERE student_id = ? AND date = ?').all(s.id, from))
          if (nfcItems.has(e.item_id)) fail(400, `כבר הוזנו נקודות לשבוע הזה אצל ${fullName(s)}. יש לבחור את יום ראשון הבא`);
        db.prepare('UPDATE students SET nfc_from = ? WHERE id = ?').run(from, s.id);
        if (!from) continue;
        // reports made earlier the same Sunday, before the button was pressed
        for (const a of db.prepare('SELECT DISTINCT item_id FROM attendance WHERE student_id = ? AND date >= ?').all(s.id, from)) {
          if (!nfcItems.has(a.item_id)) continue;
          db.prepare('UPDATE attendance SET counted = 1 WHERE student_id = ? AND item_id = ? AND date >= ?').run(s.id, a.item_id, from);
          syncCount(s.id, nfcItems.get(a.item_id), from, req.user.id);
        }
      }
    });
    audit(req.user.id, 'nfc-start', { from: from || 'בוטל', students: waiting.length });
    return { ok: true };
  }));

  // --- activities ---

  app.put('/api/admin/nfc/items/:id', adminOnly, wrap(req => {
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(req.params.id));
    if (!item || item.kind === 'exam') fail(404, 'סעיף לא נמצא');
    const { nfc, late_points, windows } = req.body || {};
    const late = Number(late_points || 0);
    if (!Number.isInteger(late) || late < 0) fail(400, 'ניקוד איחור לא תקין');
    if (!Array.isArray(windows)) fail(400, 'נתונים חסרים');
    if (nfc && !windows.length) fail(400, 'יש להגדיר שעות דיווח');
    const days = new Set();
    for (const w of windows) {
      if (![w.start, w.present_until, w.late_until].every(x => TIME.test(x))) fail(400, 'יש למלא את כל השעות');
      if (!(w.start <= w.present_until && w.present_until <= w.late_until)) fail(400, 'סדר השעות לא תקין: פתיחה, בזמן, סיום');
      const wd = w.weekday == null || w.weekday === '' ? null : Number(w.weekday);
      if (wd !== null && !(wd >= 0 && wd <= 6)) fail(400, 'יום לא תקין');
      if (days.has(wd)) fail(400, 'לכל יום אפשר להגדיר שעות פעם אחת');
      days.add(wd);
      w.wd = wd;
    }
    tx(() => {
      db.prepare('UPDATE items SET nfc = ?, late_points = ? WHERE id = ?').run(nfc ? 1 : 0, late, item.id);
      db.prepare('DELETE FROM item_windows WHERE item_id = ?').run(item.id);
      const ins = db.prepare('INSERT INTO item_windows (item_id, weekday, start, present_until, late_until) VALUES (?, ?, ?, ?, ?)');
      for (const w of windows) ins.run(item.id, w.wd, w.start, w.present_until, w.late_until);
    });
    audit(req.user.id, 'nfc-item', { name: item.name, nfc: !!nfc, late_points: late });
    return { ok: true };
  }));

  // --- stations ---

  function newPairCode(id) {
    const code = String(crypto.randomInt(10000000, 100000000));
    db.prepare('UPDATE stations SET pair_hash = ?, pair_expires = ? WHERE id = ?').run(sha(code), Date.now() + PAIR_MINUTES * 60000, id);
    return code;
  }
  const getStation = id => db.prepare('SELECT * FROM stations WHERE id = ?').get(Number(id)) || fail(404, 'עמדה לא נמצאה');

  app.post('/api/admin/nfc/stations', adminOnly, wrap(req => {
    const name = String(req.body?.name || '').trim();
    if (!name) fail(400, 'יש למלא שם עמדה');
    const id = Number(db.prepare('INSERT INTO stations (name, location, created_at) VALUES (?, ?, ?)')
      .run(name, String(req.body.location || '').trim(), new Date().toISOString()).lastInsertRowid);
    audit(req.user.id, 'nfc-station', name);
    return { id, code: newPairCode(id), minutes: PAIR_MINUTES };
  }));

  app.post('/api/admin/nfc/stations/:id/code', adminOnly, wrap(req => {
    const st = getStation(req.params.id);
    audit(req.user.id, 'nfc-station', `${st.name} · קוד שיוך חדש`);
    return { code: newPairCode(st.id), minutes: PAIR_MINUTES };
  }));

  app.put('/api/admin/nfc/stations/:id', adminOnly, wrap(req => {
    const st = getStation(req.params.id);
    const name = String(req.body?.name || st.name).trim();
    db.prepare('UPDATE stations SET name = ?, location = ?, active = ? WHERE id = ?')
      .run(name, String(req.body?.location ?? st.location).trim(), req.body?.active ? 1 : 0, st.id);
    audit(req.user.id, 'nfc-station', `${name} · ${req.body?.active ? 'פעילה' : 'מושבתת'}`);
    return { ok: true };
  }));

  // --- stickers ---

  app.post('/api/admin/nfc/assign', staff, wrap(req => {
    const st = getStation(req.body?.station_id);
    if (!st.active || !st.token_hash) fail(400, 'העמדה לא מחוברת או מושבתת');
    const s = db.prepare('SELECT * FROM students WHERE id = ? AND active = 1 AND nfc_pilot = 1').get(Number(req.body?.student_id));
    if (!s) fail(404, 'התלמיד לא נמצא בקבוצת הניסוי');
    const cur = assignFor(st.id);
    if (cur && cur.user_id !== req.user.id) fail(409, 'משתמש אחר משייך עכשיו מדבקה בעמדה הזו');
    pendingAssign.set(st.id, { student_id: s.id, user_id: req.user.id, expires: Date.now() + ASSIGN_MINUTES * 60000, uid: null });
    return { ok: true };
  }));

  app.get('/api/admin/nfc/assign/:station', staff, wrap(req => {
    const p = assignFor(Number(req.params.station));
    if (!p) return { waiting: false };
    const owner = p.uid && db.prepare('SELECT s.* FROM tags t JOIN students s ON s.id = t.student_id WHERE t.uid = ? AND t.active = 1').get(p.uid);
    return { waiting: true, uid: p.uid, student_id: p.student_id, owner: owner ? { id: owner.id, name: fullName(owner) } : null };
  }));

  app.delete('/api/admin/nfc/assign/:station', staff, wrap(req => { pendingAssign.delete(Number(req.params.station)); return { ok: true }; }));

  app.post('/api/admin/nfc/assign/:station/confirm', staff, wrap(req => {
    const sid = Number(req.params.station);
    const p = assignFor(sid);
    // the browser sends back what it showed, so a different sticker touched meanwhile is not approved by mistake
    if (!p?.uid || p.uid !== req.body?.uid || p.student_id !== Number(req.body?.student_id)) fail(400, 'יש להצמיד את המדבקה שוב');
    const owner = db.prepare('SELECT s.* FROM tags t JOIN students s ON s.id = t.student_id WHERE t.uid = ? AND t.active = 1').get(p.uid);
    if (owner) fail(400, `המדבקה כבר משויכת ל${fullName(owner)}`);
    const now = new Date().toISOString();
    tx(() => {
      db.prepare("UPDATE tags SET active = 0, ended_at = ?, ended_by = ?, reason = 'הוחלפה' WHERE student_id = ? AND active = 1").run(now, req.user.id, p.student_id);
      db.prepare('INSERT INTO tags (uid, student_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)').run(p.uid, p.student_id, req.user.id, now);
    });
    pendingAssign.delete(sid);
    audit(req.user.id, 'nfc-tag', { student: p.student_id, uid: p.uid });
    return { ok: true };
  }));

  app.post('/api/admin/nfc/tags/:id/cancel', staff, wrap(req => {
    const r = db.prepare('UPDATE tags SET active = 0, ended_at = ?, ended_by = ?, reason = ? WHERE id = ? AND active = 1')
      .run(new Date().toISOString(), req.user.id, String(req.body?.reason || 'בוטלה').slice(0, 100), Number(req.params.id));
    if (!r.changes) fail(404, 'המדבקה כבר לא פעילה');
    audit(req.user.id, 'nfc-tag-cancel', req.params.id);
    return { ok: true };
  }));

  app.get('/api/admin/nfc/tags', staff, wrap(() => ({
    rows: db.prepare(`SELECT t.*, s.first_name, s.last_name, a.display_name AS assigned_name, e.display_name AS ended_name FROM tags t
      JOIN students s ON s.id = t.student_id LEFT JOIN users a ON a.id = t.assigned_by LEFT JOIN users e ON e.id = t.ended_by
      ORDER BY t.id DESC LIMIT 500`).all().map(t => ({ ...t, name: fullName(t) })),
  })));

  // --- attendance of a day, corrections, and the comparison with what teachers typed ---

  app.get('/api/admin/nfc/day', staff, wrap(req => {
    const date = isDate(req.query.date) ? req.query.date : today();
    const marks = {};
    for (const a of db.prepare('SELECT * FROM attendance WHERE date = ?').all(date))
      marks[`${a.student_id}:${a.item_id}`] = { status: a.status, source: a.source, at: a.at, counted: !!a.counted };
    return {
      date, marks, future: date > today(),
      windows: dayWindows(date).map(w => ({ item_id: w.item.id, name: w.item.name, start: w.start, present_until: w.present_until, late_until: w.late_until })),
      students: pilotStudents().map(s => ({ id: s.id, name: fullName(s) })),
      rejected: db.prepare(`SELECT c.scanned_at, c.uid, c.result, st.name AS station, s.first_name, s.last_name FROM scans c
        JOIN stations st ON st.id = c.station_id LEFT JOIN students s ON s.id = c.student_id
        WHERE c.result IN ('unknown','rejected','closed') ORDER BY c.id DESC LIMIT 200`).all()
        .filter(r => israelTime(new Date(r.scanned_at)).date === date).map(r => ({ ...r, name: r.first_name ? fullName(r) : '' })),
    };
  }));

  app.put('/api/admin/nfc/day', staff, wrap(req => {
    const { student_id, item_id, date, status } = req.body || {};
    const s = db.prepare('SELECT * FROM students WHERE id = ? AND active = 1 AND nfc_pilot = 1').get(Number(student_id));
    const item = db.prepare('SELECT * FROM items WHERE id = ? AND nfc = 1').get(Number(item_id));
    if (!s || !item || !isDate(date)) fail(400, 'נתונים חסרים');
    if (date > today()) fail(400, 'אי אפשר לסמן יום שעוד לא הגיע');
    if (![null, 'present', 'late'].includes(status)) fail(400, 'סימון לא תקין');
    if (status && !takesPlace(item, date)) fail(400, 'הפעילות לא מתקיימת ביום הזה');
    const ws = weekStart(date);
    const counted = countsFor(s, item, ws) ? 1 : 0;
    const old = db.prepare('SELECT status FROM attendance WHERE student_id = ? AND item_id = ? AND date = ?').get(s.id, item.id, date);
    tx(() => {
      if (!status) db.prepare('DELETE FROM attendance WHERE student_id = ? AND item_id = ? AND date = ?').run(s.id, item.id, date);
      else db.prepare(`INSERT INTO attendance (student_id, item_id, date, status, source, counted, updated_by, updated_at)
        VALUES (?, ?, ?, ?, 'manual', ?, ?, ?) ON CONFLICT (student_id, item_id, date)
        DO UPDATE SET status = excluded.status, source = 'manual', counted = excluded.counted, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(s.id, item.id, date, status, counted, req.user.id, new Date().toISOString());
      if (counted) syncCount(s.id, item, ws, req.user.id);
    });
    const he = { present: 'בזמן', late: 'איחור' };
    audit(req.user.id, 'nfc-fix', { תלמיד: fullName(s), פעילות: item.name, תאריך: date, היה: he[old?.status] || 'לא דווח', עכשיו: he[status] || 'לא דווח' });
    return { ok: true };
  }));

  app.get('/api/admin/nfc/compare', staff, wrap(req => {
    const ws = weekStart(isDate(req.query.date) ? req.query.date : today());
    const items = db.prepare('SELECT * FROM items WHERE nfc = 1 AND active = 1 ORDER BY sort, id').all();
    const cells = {};
    const cell = (s, i) => cells[`${s}:${i}`] ??= { present: 0, late: 0, typed: null };
    for (const a of db.prepare('SELECT * FROM attendance WHERE date BETWEEN ? AND ?').all(ws, addDays(ws, 6))) cell(a.student_id, a.item_id)[a.status]++;
    for (const e of db.prepare('SELECT * FROM entries WHERE date = ?').all(ws)) cell(e.student_id, e.item_id).typed = e.value;
    const students = pilotStudents();
    return { week_start: ws, cells, items: items.map(i => ({ id: i.id, name: i.name })),
             live: students.some(s => s.nfc_from && ws >= s.nfc_from),
             students: students.map(s => ({ id: s.id, name: fullName(s) })) };
  }));

  // Trial copy only: a pretend sticker, at any date and time.
  if (demo) app.post('/api/admin/nfc/demo-scan', adminOnly, wrap(req => {
    const st = getStation(req.body?.station_id);
    if (!st.active) fail(400, 'העמדה מושבתת');
    return scan(st, { uid: req.body.uid, at: req.body.at, scan_id: crypto.randomUUID() }, true);
  }));

  return { stickerCells, latePoints, handEdited };
};
