const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

// On Railway only an attached Volume survives a redeploy, so its mount path wins over everything else.
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(__dirname, 'data');
const STORAGE_TEMPORARY = !!(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT_NAME)
  && !process.env.RAILWAY_VOLUME_MOUNT_PATH;
fs.mkdirSync(DATA_DIR, { recursive: true });
// DEMO=1 runs the trial copy: a separate database file with made-up students, never the real one.
const DEMO = process.env.DEMO === '1';
const DB_NAME = DEMO ? 'mivtza-demo' : 'mivtza';
const DB_PATH = path.join(DATA_DIR, `${DB_NAME}.db`);

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','secretary','teacher')),
  can_office INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  morning_teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  afternoon_teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL DEFAULT '',
  class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1
);
-- kind: daily = every study day; weekly = once a week; exam = once a week, entered as a grade
-- shift: morning / afternoon teacher of the class, or office (secretary + authorised teacher)
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('daily','weekly','exam')),
  shift TEXT NOT NULL CHECK (shift IN ('morning','afternoon','office')),
  points INTEGER NOT NULL DEFAULT 0,
  days TEXT NOT NULL DEFAULT '0,1,2,3,4',
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS weeks (
  id INTEGER PRIMARY KEY,
  start_date TEXT UNIQUE NOT NULL,
  parasha TEXT NOT NULL DEFAULT '',
  vacation INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS days_off (
  date TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT ''
);
-- daily items: date = the day; weekly/exam items: date = the week's Sunday
CREATE TABLE IF NOT EXISTS entries (
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  value INTEGER NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (student_id, item_id, date)
);
CREATE TABLE IF NOT EXISTS bonuses (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  points INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_date ON entries(date);
`);

// v2: a class ("group") belongs to one teacher and one shift, and each student has a
// morning group and an afternoon group that can differ.
function addColumn(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    return true;
  }
  return false;
}
if (addColumn('classes', 'shift', "TEXT NOT NULL DEFAULT 'morning'")) {
  db.exec('ALTER TABLE classes ADD COLUMN teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  db.exec('UPDATE classes SET teacher_id = morning_teacher_id');
}
if (addColumn('students', 'morning_class_id', 'INTEGER REFERENCES classes(id) ON DELETE SET NULL')) {
  db.exec('ALTER TABLE students ADD COLUMN afternoon_class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL');
  db.exec('UPDATE students SET morning_class_id = class_id');
}
// v3: items entered by the secretary on one list of all students (e.g. the Tuesday talk)
if (addColumn('items', 'general', 'INTEGER NOT NULL DEFAULT 0')) {
  db.exec(`UPDATE items SET general = 1, shift = 'office' WHERE name = 'שיחה יום ג''' OR name LIKE 'שיחה%'`);
}
// v4: phone numbers for the points phone line (several allowed, separated by commas)
addColumn('students', 'phone', "TEXT NOT NULL DEFAULT ''");
// v5: extra teachers who may enter points for a group besides its own teacher
db.exec(`CREATE TABLE IF NOT EXISTS class_helpers (
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (class_id, user_id)
)`);
// v6: which students registered for the program (for separate reports), and the Friday/Shabbat
// items move from the group tables to the secretary's general list.
if (addColumn('students', 'registered', 'INTEGER NOT NULL DEFAULT 0')) {
  db.exec("UPDATE items SET general = 1 WHERE shift = 'office'");
}

// v7: items that run only between two dates (e.g. a Chanukah item), and special points for an
// item in chosen weeks (e.g. double points on Chanukah). Dates are YYYY-MM-DD, '' = no limit.
addColumn('items', 'from_date', "TEXT NOT NULL DEFAULT ''");
addColumn('items', 'to_date', "TEXT NOT NULL DEFAULT ''");
db.exec(`CREATE TABLE IF NOT EXISTS item_week_points (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (item_id, week_start)
)`);

// v8: attendance by NFC stickers (see nfc.js). Nothing here changes existing data: until an admin marks a
// pilot group and activities, all of it stays empty and unused.
addColumn('students', 'nfc_pilot', 'INTEGER NOT NULL DEFAULT 0');
addColumn('students', 'nfc_from', "TEXT NOT NULL DEFAULT ''"); // Sunday from which stickers give points, '' = trial
addColumn('items', 'nfc', 'INTEGER NOT NULL DEFAULT 0');
addColumn('items', 'late_points', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS stations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  token_hash TEXT UNIQUE,
  pair_hash TEXT,
  pair_expires INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT,
  last_scan TEXT,
  created_at TEXT NOT NULL
);
-- one row per assignment, kept as history; a sticker and a student have one active assignment at most
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  active INTEGER NOT NULL DEFAULT 1,
  assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TEXT NOT NULL,
  ended_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ended_at TEXT,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_uid ON tags(uid) WHERE active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS tags_student ON tags(student_id) WHERE active = 1;
-- weekday NULL = every day of the item; a row for one weekday replaces it on that day
CREATE TABLE IF NOT EXISTS item_windows (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  weekday INTEGER,
  start TEXT NOT NULL,
  present_until TEXT NOT NULL,
  late_until TEXT NOT NULL
);
-- one row per student, activity and day. counted = 0: recorded on trial, gives no points
CREATE TABLE IF NOT EXISTS attendance (
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('present','late')),
  source TEXT NOT NULL CHECK (source IN ('sticker','manual')),
  at TEXT,
  station_id INTEGER REFERENCES stations(id) ON DELETE SET NULL,
  counted INTEGER NOT NULL DEFAULT 0,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (student_id, item_id, date)
);
CREATE INDEX IF NOT EXISTS attendance_date ON attendance(date);
-- every touch of a sticker, with the answer it got (sent again if the station repeats the report)
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY,
  station_id INTEGER NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  scan_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  result TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  response TEXT NOT NULL,
  UNIQUE (station_id, scan_id)
);
CREATE INDEX IF NOT EXISTS scans_student ON scans(student_id, scanned_at);
`);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

const DEFAULT_SETTINGS = {
  program_name: 'מבצע חורף תשפ"ז',
  target: '3800',
  edit_days: '2',
  logo: '',
  // grade >= min gives points; checked from the top down
  exam_rules: JSON.stringify([
    { min: 90, points: 50 },
    { min: 80, points: 40 },
    { min: 70, points: 30 },
  ]),
};

const DEFAULT_ITEMS = [
  ['שחרית', 'daily', 'morning', 5],
  ["סדר א'", 'daily', 'morning', 4],
  ['שיעור בוקר', 'daily', 'morning', 4],
  ['מנחה', 'daily', 'afternoon', 3],
  ["סדר ב'", 'daily', 'afternoon', 4],
  ['שיעור אחה"צ', 'daily', 'afternoon', 4],
  ['מעריב', 'daily', 'afternoon', 3],
  ["סדר ג'", 'daily', 'afternoon', 4],
  ['שחרית עש"ק', 'weekly', 'office', 8, '5'],
  ["שיחה יום ג'", 'weekly', 'afternoon', 8, '2'],
  ['שחרית שב"ק', 'weekly', 'office', 8, '6'],
  ['מבחן בוקר', 'exam', 'morning', 50, ''],
  ['מבחן אחה"צ', 'exam', 'afternoon', 50, ''],
];

function seed() {
  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

  if (db.prepare('SELECT COUNT(*) AS n FROM items').get().n === 0) {
    const ins = db.prepare('INSERT INTO items (name, kind, shift, points, days, sort) VALUES (?, ?, ?, ?, ?, ?)');
    DEFAULT_ITEMS.forEach(([name, kind, shift, points, days], i) =>
      ins.run(name, kind, shift, points, days ?? '0,1,2,3,4', i));
  }

  // Without ADMIN_PASSWORD the first visitor to the site creates the admin account (see /api/setup).
  if (process.env.ADMIN_PASSWORD && db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
    db.prepare(`INSERT INTO users (username, password_hash, display_name, role, can_office, must_change)
                VALUES (?, ?, 'מנהל', 'admin', 1, 0)`)
      .run(process.env.ADMIN_USERNAME || 'admin', hashPassword(process.env.ADMIN_PASSWORD));
  }
}
seed();
// Chanukah 5787 (Shabbat 5.12.2026 to Shabbat 12.12.2026), set up once; it can be changed later
// in "הגדרת ניקוד". Shabbat shacharit on both Shabbatot is worth 20, Sunday shacharit 10
// (the regular 5 from the daily count plus a 5 point Chanukah item), and Kollel Chanukah 5.
function seedChanukah5787() {
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'chanukah_5787'").get()) return;
  if (db.prepare('SELECT COUNT(*) AS n FROM items').get().n === 0) return;
  db.exec('BEGIN');
  try {
    const shabbat = db.prepare(`SELECT id FROM items WHERE name LIKE 'שחרית שב%' AND kind = 'weekly'`).all();
    const over = db.prepare('INSERT OR REPLACE INTO item_week_points (item_id, week_start, points) VALUES (?, ?, 20)');
    for (const it of shabbat) for (const ws of ['2026-11-29', '2026-12-06']) over.run(it.id, ws);
    const sort = (db.prepare('SELECT MAX(sort) AS m FROM items').get().m ?? 0) + 1;
    const ins = db.prepare(`INSERT INTO items (name, kind, shift, points, days, sort, general, from_date, to_date)
      VALUES (?, ?, ?, 5, ?, ?, ?, '2026-12-06', '2026-12-12')`);
    ins.run("תוספת שחרית יום א' חנוכה", 'weekly', 'morning', '0', sort, 0);
    ins.run('כוילל חנוכה', 'daily', 'office', '0,1,2,3,4,5', sort + 1, 1);
    db.prepare("INSERT INTO settings (key, value) VALUES ('chanukah_5787', '1')").run();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
seedChanukah5787();
// Nobody is asked to replace the password they were given (the forced change confused teachers).
db.exec('UPDATE users SET must_change = 0 WHERE must_change = 1');

function getSettings() {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) out[row.key] = row.value;
  return out;
}

function backup() {
  const dir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${DB_NAME}-${new Date().toISOString().slice(0, 10)}.db`);
  if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter(f => f.startsWith(DB_NAME + '-2') && f.endsWith('.db')).sort().slice(0, -14);
  for (const f of old) fs.unlinkSync(path.join(dir, f));
  return file;
}

module.exports = { db, DB_PATH, DEMO, STORAGE_TEMPORARY, hashPassword, checkPassword, getSettings, backup };
