// The trial copy: its own database file (mivtza-demo.db) with made-up students. Run: npm run demo
process.env.DEMO = '1';
const { db } = require('./db');

if (db.prepare('SELECT COUNT(*) AS n FROM students').get().n === 0) {
  const cls = (name, shift) => Number(db.prepare('INSERT INTO classes (name, shift) VALUES (?, ?)').run(name, shift).lastInsertRowid);
  const [m1, m2] = [cls('כיתת ניסיון א', 'morning'), cls('כיתת ניסיון ב', 'morning')];
  const [a1, a2] = [cls('קבוצת ניסיון 1', 'afternoon'), cls('קבוצת ניסיון 2', 'afternoon')];
  const st = db.prepare('INSERT INTO students (first_name, morning_class_id, afternoon_class_id, nfc_pilot) VALUES (?, ?, ?, ?)');
  for (let i = 1; i <= 10; i++) st.run(`תלמיד ניסיון ${i}`, i <= 5 ? m1 : m2, i % 2 ? a1 : a2, i <= 5 ? 1 : 0);

  const d = new Date();
  d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 14);
  const week = db.prepare('INSERT OR IGNORE INTO weeks (start_date) VALUES (?)');
  for (let i = 0; i < 8; i++, d.setUTCDate(d.getUTCDate() + 7)) week.run(d.toISOString().slice(0, 10));

  // Shacharit hours are the example from the spec. The all-day item lets a real sticker be tried at any hour.
  const win = db.prepare('INSERT INTO item_windows (item_id, start, present_until, late_until) VALUES (?, ?, ?, ?)');
  const shacharit = db.prepare("SELECT id FROM items WHERE name = 'שחרית' AND kind = 'daily'").get().id;
  db.prepare('UPDATE items SET nfc = 1, points = 10, late_points = 5 WHERE id = ?').run(shacharit);
  win.run(shacharit, '07:15', '07:30', '07:40');
  const any = Number(db.prepare(`INSERT INTO items (name, kind, shift, points, days, sort, nfc, late_points)
    VALUES ('בדיקת מדבקה (כל היום)', 'daily', 'morning', 1, '0,1,2,3,4,5,6', 99, 1, 0)`).run().lastInsertRowid);
  win.run(any, '00:00', '23:59', '23:59');
  db.prepare("UPDATE settings SET value = 'עותק ניסיון' WHERE key = 'program_name'").run();
}
require('./server');
