"use strict";

/**
 * Слой данных пульта «Своё».
 * SQLite через встроенный модуль node:sqlite — внешних зависимостей нет.
 * Файл базы: data/svoe.db (переопределяется DB_PATH).
 */

const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DB_PATH = process.env.DB_PATH
  ? path.resolve(__dirname, process.env.DB_PATH)
  : path.join(__dirname, "data", "svoe.db");

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS couriers (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  route_no     INTEGER NOT NULL UNIQUE,
  area         TEXT NOT NULL,
  phone        TEXT NOT NULL,
  last_sync_at TEXT NOT NULL,
  pin_hash     TEXT,
  pin_salt     TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  login      TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'logist',
  pass_hash  TEXT NOT NULL,
  pass_salt  TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS courier_sessions (
  token      TEXT PRIMARY KEY,
  courier_id TEXT NOT NULL REFERENCES couriers(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_courier_sessions ON courier_sessions (courier_id);

CREATE TABLE IF NOT EXISTS clients (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,
  address    TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_clients_name ON clients (name);

CREATE TABLE IF NOT EXISTS stops (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  courier_id       TEXT NOT NULL REFERENCES couriers(id) ON DELETE CASCADE,
  client_id        INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  seq              INTEGER NOT NULL,
  win_start        TEXT NOT NULL,
  win_end          TEXT NOT NULL,
  address          TEXT NOT NULL,
  client           TEXT NOT NULL,
  phone            TEXT NOT NULL,
  amount           INTEGER NOT NULL CHECK (amount >= 0),
  payment          TEXT NOT NULL CHECK (payment IN ('cash','card')),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
  done_at          TEXT,
  late_min         INTEGER NOT NULL DEFAULT 0 CHECK (late_min >= 0),
  moved            INTEGER NOT NULL DEFAULT 0,
  sms_sent         INTEGER NOT NULL DEFAULT 0,
  transferred_from TEXT,
  outcome          TEXT,
  items            TEXT,
  updated_at       TEXT NOT NULL,
  UNIQUE (courier_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_stops_courier ON stops (courier_id, seq);
CREATE INDEX IF NOT EXISTS idx_stops_status  ON stops (status);
CREATE INDEX IF NOT EXISTS idx_stops_client  ON stops (client_id);

CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  stop_id     INTEGER NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  comment     TEXT,
  photo_file  TEXT,
  photo_mime  TEXT,
  client_uuid TEXT UNIQUE,
  created_at  TEXT NOT NULL,
  created_by  TEXT
);

CREATE INDEX IF NOT EXISTS idx_reports_stop ON reports (stop_id);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  courier_id TEXT,
  stop_id    INTEGER,
  actor      TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_at ON events (at DESC);

CREATE TABLE IF NOT EXISTS shifts (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  date      TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at   TEXT NOT NULL,
  active    INTEGER NOT NULL DEFAULT 1
);
`;

let db = null;

/* ------------------------------------------------------------------ */
/* утилиты                                                             */
/* ------------------------------------------------------------------ */

const pad = (n) => (n < 10 ? "0" : "") + n;
/* время смены хранится как «настенные» часы, без пересчёта часового пояса */
const hhmm = (d) => pad(d.getHours()) + ":" + pad(d.getMinutes());
const exact = (detail, d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
  (detail ? "." + String(d.getMilliseconds()).padStart(3, "0") : "");
const nowStamp = () => exact(true, new Date());
const minutesAgo = (n) => exact(true, new Date(Date.now() - n * 60_000));

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря"];

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const PHOTOS_DIR = path.join(__dirname, "data", "photos");

const REPORT_REASONS = {
  not_home: "Никого дома",
  no_answer: "Не дозвонился",
  refused: "Отказался от заказа",
  wrong_address: "Неверный адрес"
};

function safeItems(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* подключение, схема, миграции                                        */
/* ------------------------------------------------------------------ */

function ensureColumn(conn, table, column, ddl) {
  const cols = conn.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function open(file) {
  const target = file || DB_PATH;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  db = new DatabaseSync(target);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);

  /* миграции со версии без авторизации и клиентов */
  ensureColumn(db, "stops", "client_id", "client_id INTEGER REFERENCES clients(id)");
  ensureColumn(db, "events", "actor", "actor TEXT");
  ensureColumn(db, "stops", "outcome", "outcome TEXT");
  ensureColumn(db, "couriers", "pin_hash", "pin_hash TEXT");
  ensureColumn(db, "couriers", "pin_salt", "pin_salt TEXT");
  ensureColumn(db, "stops", "items", "items TEXT");

  const { c } = db.prepare("SELECT COUNT(*) AS c FROM couriers").get();
  if (c === 0) seed();
  ensureDemoUser();

  /* чистим просроченные сессии */
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowStamp());
  return db;
}

function close() {
  if (db) {
    try { db.close(); } catch { /* уже закрыта */ }
    db = null;
  }
}

function handle() {
  if (!db) throw new ApiError(503, "База данных не открыта");
  return db;
}

function tx(fn) {
  const conn = handle();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(conn);
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    try { conn.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* пользователи и сессии                                               */
/* ------------------------------------------------------------------ */

const SESSION_HOURS = 12;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}

function userByLogin(login) {
  return handle().prepare("SELECT * FROM users WHERE lower(login) = lower(?)").get(String(login || "").trim()) || null;
}

function publicUser(row) {
  return { id: row.id, login: row.login, name: row.name, role: row.role };
}

function createUser({ login, name, password, role }) {
  const cleanLogin = String(login || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(cleanLogin)) {
    throw new ApiError(400, "Логин: 3–32 символа, латиница, цифры, точка, дефис");
  }
  if (String(password || "").length < 6) throw new ApiError(400, "Пароль короче 6 символов");
  if (userByLogin(cleanLogin)) throw new ApiError(409, "Такой логин уже занят");

  const salt = crypto.randomBytes(16).toString("hex");
  handle().prepare(
    "INSERT INTO users (login, name, role, pass_hash, pass_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(cleanLogin, String(name || cleanLogin).trim(), role || "logist",
    hashPassword(password, salt), salt, nowStamp());

  return publicUser(userByLogin(cleanLogin));
}

function ensureDemoUser() {
  const { c } = handle().prepare("SELECT COUNT(*) AS c FROM users").get();
  if (c > 0) return;
  createUser({ login: "logist", name: "Ирина Ковалёва", password: "svoe2026", role: "logist" });
}

function verifyLogin(login, password) {
  const row = userByLogin(login);
  if (!row) return null;
  const attempt = Buffer.from(hashPassword(password, row.pass_salt), "hex");
  const known = Buffer.from(row.pass_hash, "hex");
  if (attempt.length !== known.length) return null;
  return crypto.timingSafeEqual(attempt, known) ? row : null;
}

function changePassword(userId, current, next) {
  const row = handle().prepare("SELECT * FROM users WHERE id = ?").get(Number(userId));
  if (!row) throw new ApiError(401, "Сессия истекла");
  const attempt = Buffer.from(hashPassword(current, row.pass_salt), "hex");
  const known = Buffer.from(row.pass_hash, "hex");
  if (attempt.length !== known.length || !crypto.timingSafeEqual(attempt, known)) {
    throw new ApiError(400, "Текущий пароль неверен");
  }
  if (String(next || "").length < 6) throw new ApiError(400, "Новый пароль короче 6 символов");

  const salt = crypto.randomBytes(16).toString("hex");
  handle().prepare("UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?")
    .run(hashPassword(next, salt), salt, Number(userId));

  /* остальные сессии этого пользователя закрываем */
  handle().prepare("DELETE FROM sessions WHERE user_id = ?").run(Number(userId));
  return { ok: true };
}

function createSession(userId) {
  const token = crypto.randomBytes(24).toString("hex");
  const expires = new Date(Date.now() + SESSION_HOURS * 3600_000);
  handle().prepare("INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(token, Number(userId), nowStamp(), exact(true, expires));
  return { token, expiresAt: exact(true, expires) };
}

function sessionUser(token) {
  if (!token) return null;
  const row = handle().prepare(
    `SELECT u.id, u.login, u.name, u.role, s.token, s.expires_at AS expiresAt
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`
  ).get(String(token), nowStamp());
  return row || null;
}

function deleteSession(token) {
  if (token) handle().prepare("DELETE FROM sessions WHERE token = ?").run(String(token));
}

/* ------------------------------------------------------------------ */
/* курьеры: вход с телефона и работа с маршрутом                      */
/* ------------------------------------------------------------------ */

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "").slice(-10);
}

function courierByPhone(phone) {
  const last10 = normalizePhone(phone);
  if (last10.length < 10) return null;
  const list = handle().prepare("SELECT * FROM couriers").all();
  return list.find((c) => normalizePhone(c.phone) === last10) || null;
}

/** Демо-PIN — последние 4 цифры номера курьера. */
function courierPin(courier) {
  const digits = String(courier.phone || "").replace(/\D/g, "");
  return digits.slice(-4) || "0000";
}

function courierPublic(row) {
  return { id: row.id, name: row.name, route: row.route_no, area: row.area, phone: row.phone };
}

function setCourierPin(conn, courierId, pin) {
  const salt = crypto.randomBytes(12).toString("hex");
  (conn || handle()).prepare("UPDATE couriers SET pin_hash = ?, pin_salt = ? WHERE id = ?")
    .run(hashPassword(String(pin), salt), salt, String(courierId));
}

function pinMatches(courier, pin) {
  const value = String(pin || "").trim();
  if (!courier.pin_hash || !courier.pin_salt) return value === courierPin(courier);
  const attempt = Buffer.from(hashPassword(value, courier.pin_salt), "hex");
  const known = Buffer.from(courier.pin_hash, "hex");
  if (attempt.length !== known.length) return false;
  return crypto.timingSafeEqual(attempt, known);
}

/** Логист выдаёт новый PIN; код показывается один раз. */
function resetCourierPin(courierId, actor) {
  const courier = getCourier(courierId);
  const pin = String(1000 + Math.floor(Math.random() * 9000));
  tx((conn) => {
    setCourierPin(conn, courier.id, pin);
    log(conn, "access", `Логист выдал новый PIN курьеру ${courier.name}`, courier.id, null, actor);
  });
  return { ok: true, courierId: courier.id, pin };
}

function courierLogin(phone, pin) {
  const courier = courierByPhone(phone);
  if (!courier) throw new ApiError(401, "Курьер с таким телефоном не найден");
  if (!pinMatches(courier, pin)) throw new ApiError(401, "Неверный PIN");

  /* старые базы: сохраняем PIN в виде хеша при первом входе */
  if (!courier.pin_hash) setCourierPin(null, courier.id, String(pin).trim());

  const token = crypto.randomBytes(24).toString("hex");
  handle().prepare("INSERT INTO courier_sessions (token, courier_id, created_at) VALUES (?, ?, ?)")
    .run(token, courier.id, nowStamp());

  return { token, courier: courierPublic(courier), pinHint: "последние 4 цифры телефона" };
}

function courierByToken(token) {
  if (!token) return null;
  return handle().prepare(
    `SELECT c.* FROM courier_sessions s JOIN couriers c ON c.id = s.courier_id WHERE s.token = ?`
  ).get(String(token)) || null;
}

function courierLogout(token) {
  if (token) handle().prepare("DELETE FROM courier_sessions WHERE token = ?").run(String(token));
  return { ok: true };
}

function courierRoute(courierId) {
  const state = getState();
  const courier = state.couriers.find((c) => c.id === courierId);
  if (!courier) throw new ApiError(404, "Курьер не найден");

  const stops = state.stops
    .filter((s) => s.courierId === courierId)
    .map((s) => ({
      id: s.id,
      seq: s.seq,
      win: s.win,
      address: s.address,
      client: s.client,
      phone: s.phone,
      amount: s.amount,
      payment: s.payment,
      status: s.status,
      outcome: s.outcome,
      lateMin: s.lateMin,
      moved: s.moved,
      items: s.items,
      report: s.report
    }));

  return {
    serverTime: state.serverTime,
    shift: state.shift,
    courier: {
      id: courier.id,
      name: courier.name,
      route: courier.route,
      area: courier.area,
      phone: courier.phone
    },
    stops
  };
}

function assertOwnStop(courierId, stopId) {
  const stop = getStop(stopId);
  if (stop.courier_id !== courierId) throw new ApiError(403, "Это точка другого курьера");
  return stop;
}

function courierDeliver(courierId, stopId, doneAt) {
  assertOwnStop(courierId, stopId);
  return deliverStop(stopId, doneAt, "Курьер");
}

function courierReport(courierId, stopId, payload) {
  assertOwnStop(courierId, stopId);
  return addReport(stopId, payload, "Курьер");
}

/* ------------------------------------------------------------------ */
/* демонстрационные данные                                             */
/* ------------------------------------------------------------------ */

const NAMES = [
  "Иванова М. П.", "Панкратов С. И.", "Дёмина О. К.", "Шевцов А. Р.",
  "Романов П. Е.", "Лапина В. С.", "Бирюков К. М.", "Титова Н. А.",
  "Орлова А. П.", "Гуськов И. Н.", "Мельникова Т. В.", "Кузнецов Д. А.",
  "Соколов Е. В.", "Ершова Л. М.", "Данилов Ю. П.", "Фомина С. А."
];

const CLIENT_FULL = {
  "Иванова М. П.": "Иванова Мария Петровна",
  "Панкратов С. И.": "Панкратов Сергей Иванович",
  "Дёмина О. К.": "Дёмина Ольга Константиновна",
  "Шевцов А. Р.": "Шевцов Андрей Романович",
  "Романов П. Е.": "Романов Павел Егорович",
  "Лапина В. С.": "Лапина Вера Сергеевна",
  "Бирюков К. М.": "Бирюков Кирилл Максимович",
  "Титова Н. А.": "Титова Наталья Алексеевна",
  "Орлова А. П.": "Орлова Анна Павловна",
  "Гуськов И. Н.": "Гуськов Игорь Николаевич",
  "Мельникова Т. В.": "Мельникова Татьяна Викторовна",
  "Кузнецов Д. А.": "Кузнецов Дмитрий Анатольевич",
  "Соколов Е. В.": "Соколов Евгений Валерьевич",
  "Ершова Л. М.": "Ершова Людмила Михайловна",
  "Данилов Ю. П.": "Данилов Юрий Петрович",
  "Фомина С. А.": "Фомина Светлана Андреевна"
};

const IGOR_ADDR = [
  "ул. Заречная, 14, кв. 2", "пер. Тихий, 3", "СНТ «Берёзка», уч. 8", "ул. Садовая, 27",
  "СНТ «Ромашка», уч. 41", "СНТ «Ромашка», уч. 19", "д. Лужки, ул. Полевая, 7",
  "д. Лужки, ул. Полевая, 19", "СНТ «Заря», уч. 3", "СНТ «Заря», уч. 27",
  "КП «Сосны», 5", "ул. Лесная, 2"
];

const ZONES = {
  lugki:   (n) => `д. Лужки, ул. Полевая, ${n}`,
  sad:     (n) => `ул. Садовая, ${n}`,
  zarya:   (n) => `СНТ «Заря», уч. ${n}`,
  sosny:   (n) => `КП «Сосны», ${n}`,
  center:  (n) => (n % 2 ? "ул. Заречная, " : "пер. Тихий, ") + n,
  berezka: (n) => `СНТ «Берёзка», уч. ${n}`,
  lesnaya: (n) => `ул. Лесная, ${n}`
};

const ZONE_NUMS = [2, 3, 5, 7, 8, 11, 12, 14, 15, 17, 18, 19, 21, 22, 23, 25,
  26, 27, 28, 29, 31, 32, 33, 35, 36, 37, 38, 39, 40, 41, 43, 44, 45, 47, 49, 51, 55];

const CREW = [
  { id: "ig", name: "Игорь Ветров",   route: 14, total: 12, done: 4,  sync: 2,  area: "СНТ «Ромашка» → д. Лужки", addrs: IGOR_ADDR, late: { seq: 5, min: 18 } },
  { id: "nk", name: "Нина Ковалёва",  route: 15, total: 11, done: 7,  sync: 6,  area: "д. Лужки", zone: "lugki" },
  { id: "ps", name: "Пётр Савельев",  route: 16, total: 14, done: 9,  sync: 1,  area: "ул. Садовая", zone: "sad" },
  { id: "lg", name: "Людмила Гусева", route: 17, total: 12, done: 5,  sync: 46, area: "СНТ «Заря»", zone: "zarya" },
  { id: "st", name: "Сергей Титов",   route: 18, total: 13, done: 10, sync: 3,  area: "КП «Сосны»", zone: "sosny" },
  { id: "am", name: "Анна Морозова",  route: 19, total: 10, done: 8,  sync: 8,  area: "центр", zone: "center" },
  { id: "vl", name: "Виктор Лапин",   route: 20, total: 12, done: 3,  sync: 4,  area: "СНТ «Берёзка»", zone: "berezka", late: { seq: 5, min: 12 } },
  { id: "od", name: "Ольга Дёмина",   route: 21, total: 12, done: 12, sync: 11, area: "ул. Лесная", zone: "lesnaya" }
];

const LATE_DONE = [["ig", 1, 6], ["ps", 2, 4], ["lg", 3, 9]];

function phoneFor(seed) {
  const a = 100 + (seed * 37) % 900;
  const b = 10 + (seed * 53) % 90;
  const c = 10 + (seed * 71) % 90;
  return `+7 9${10 + seed % 80} ${a}-${pad(b)}-${pad(c)}`;
}

function buildAddresses(cfg) {
  if (cfg.addrs) return cfg.addrs.slice();
  const mk = ZONES[cfg.zone];
  const out = [];
  for (let i = 0; i < cfg.total; i++) out.push(mk(ZONE_NUMS[(i * 3 + cfg.route) % ZONE_NUMS.length]));
  return out;
}

/* каталог для накладных: количество и цена по позиции */
const CATALOG = [
  { name: "Молоко 1 л", price: 120 },
  { name: "Творог 0,4 кг", price: 190 },
  { name: "Яйца 10 шт", price: 140 },
  { name: "Сыр 0,3 кг", price: 320 },
  { name: "Масло 0,2 кг", price: 210 },
  { name: "Хлеб", price: 90 },
  { name: "Зелень", price: 70 }
];

function buildItems(seed) {
  const count = 2 + (seed % 3);
  const items = [];
  for (let i = 0; i < count; i++) {
    const product = CATALOG[(seed + i * 3) % CATALOG.length];
    items.push({ name: product.name, qty: 1 + ((seed + i) % 2), price: product.price });
  }
  return items;
}

function seed() {
  const now = Date.now();
  const shiftStart = new Date(now - 4.7 * 3600_000);
  shiftStart.setMinutes(0, 0, 0);
  const shiftEnd = new Date(shiftStart.getTime() + 12 * 3600_000);
  const actor = "Ирина Ковалёва";

  const insertCourier = db.prepare(
    "INSERT INTO couriers (id, name, route_no, area, phone, last_sync_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const insertClient = db.prepare(
    "INSERT INTO clients (name, phone, address, note, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const insertStop = db.prepare(
    `INSERT INTO stops (courier_id, client_id, seq, win_start, win_end, address, client, phone,
                        amount, payment, status, done_at, late_min, moved, sms_sent,
                        transferred_from, outcome, items, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?)`
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (at, kind, text, courier_id, stop_id, actor) VALUES (?, ?, ?, ?, ?, ?)"
  );

  tx((conn) => {
    conn.prepare("INSERT INTO shifts (date, starts_at, ends_at, active) VALUES (?, ?, ?, 1)")
      .run(exact(false, shiftStart).slice(0, 10), exact(false, shiftStart), exact(false, shiftEnd));

    const clientIds = new Map();
    const stopIds = new Map();

    CREW.forEach((cfg, ci) => {
      const phone = phoneFor(ci + 3);
      insertCourier.run(cfg.id, cfg.name, cfg.route, cfg.area, phone, minutesAgo(cfg.sync));
      setCourierPin(conn, cfg.id, phone.replace(/\D/g, "").slice(-4));

      const addrs = buildAddresses(cfg);
      addrs.forEach((addr, i) => {
        const band = Math.min(4, Math.floor(i / addrs.length * 5));
        const winStart = new Date(shiftStart.getTime() + band * 2 * 3600_000);
        const winEnd = new Date(winStart.getTime() + 2 * 3600_000);
        const isDone = i < cfg.done;
        const lateDone = LATE_DONE.find((x) => x[0] === cfg.id && x[1] === i + 1);
        const name = NAMES[(i + ci * 3) % NAMES.length];
        const phone = phoneFor(i + ci * 3 + 1);

        if (!clientIds.has(name)) {
          const res = insertClient.run(
            CLIENT_FULL[name] || name, phone, addr,
            ci === 0 ? "Постоянный заказ: молоко, яйца" : null,
            exact(true, new Date()), actor
          );
          clientIds.set(name, Number(res.lastInsertRowid));
        }

        let doneAt = null;
        if (isDone) {
          const planned = winStart.getTime() + (15 + (i * 7) % 40) * 60_000;
          const limit = now - (3 + (i % 20)) * 60_000;
          doneAt = exact(true, new Date(Math.min(planned, limit)));
        }

        let late = 0;
        if (cfg.late && cfg.late.seq === i + 1) late = cfg.late.min;
        if (lateDone) late = lateDone[2];

        const items = buildItems(i * 7 + ci * 13 + 1);
        const amount = items.reduce((sum, it) => sum + it.qty * it.price, 0);

        const res = insertStop.run(
          cfg.id, clientIds.get(name), i + 1, hhmm(winStart), hhmm(winEnd), addr,
          name, phone,
          amount,
          i % 3 === 0 ? "card" : "cash",
          isDone ? "done" : "pending",
          doneAt, late, null, JSON.stringify(items), exact(true, new Date())
        );
        stopIds.set(cfg.id + ":" + (i + 1), Number(res.lastInsertRowid));
      });
    });

    [
      [1, "shift", "Логист Ирина К. открыла смену", null, null],
      [3, "address", "Перенос: точка 5 маршрута 14 → СНТ «Ромашка», уч. 12", "ig", 5],
      [6, "sms", "SMS клиенту Романову П. Е.: «курьер будет в 13:10»", "ig", 9],
      [20, "offline", "Людмила Гусева вышла из зоны покрытия — маршрут 17 работает офлайн", "lg", null],
      [45, "shift", "Смена маршрута 21 закрыта, касса сдана", "od", null]
    ].forEach(([mins, kind, text, cid, sid]) => {
      insertEvent.run(minutesAgo(mins), kind, text, cid, sid, actor);
    });

    /* два демонстрационных фотоотчёта «клиента нет дома» */
    [
      { key: "ps:12", reason: "not_home", comment: "Дверь закрыта, свет горит, не открыли", file: "demo-1.jpg", mins: 14 },
      { key: "am:9", reason: "not_home", comment: "Калитка на замке, соседи сказали, что хозяева уехали", file: "demo-2.jpg", mins: 26 }
    ].forEach((r) => {
      const stopId = stopIds.get(r.key);
      if (!stopId) return;
      const file = r.file && fs.existsSync(path.join(__dirname, "data", "photos", r.file)) ? r.file : null;

      conn.prepare("UPDATE stops SET status = 'cancelled', outcome = ?, late_min = 0, updated_at = ? WHERE id = ?")
        .run(r.reason, exact(true, new Date()), stopId);

      conn.prepare(
        `INSERT INTO reports (stop_id, reason, comment, photo_file, photo_mime, client_uuid, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(stopId, r.reason, r.comment, file, file ? "image/jpeg" : null,
        "seed-" + stopId, minutesAgo(r.mins), "Курьер");

      insertEvent.run(minutesAgo(r.mins), "report",
        `Нет дома: точка ${r.key.split(":")[1]}, фото приложено`, r.key.split(":")[0], stopId, "Курьер");
    });
  });
}

/* ------------------------------------------------------------------ */
/* журнал                                                              */
/* ------------------------------------------------------------------ */

function log(conn, kind, text, courierId, stopId, actor) {
  (conn || handle()).prepare(
    "INSERT INTO events (at, kind, text, courier_id, stop_id, actor) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(nowStamp(), kind, text, courierId || null, stopId || null, actor || null);
}

/* ------------------------------------------------------------------ */
/* чтение состояния                                                    */
/* ------------------------------------------------------------------ */

function listEvents(limit) {
  return handle().prepare(
    `SELECT id, at, kind, text, courier_id AS courierId, stop_id AS stopId, actor
       FROM events ORDER BY at DESC, id DESC LIMIT ?`
  ).all(Math.min(Math.max(Number(limit) || 30, 1), 200));
}

function shiftRow() {
  return handle().prepare(
    "SELECT date, starts_at, ends_at FROM shifts WHERE active = 1 ORDER BY id DESC LIMIT 1"
  ).get() || null;
}

function buildWindows(row) {
  if (!row) return [];
  const start = new Date(row.starts_at);
  const end = new Date(row.ends_at);
  const out = [];
  for (let i = 0; i < 6; i++) {
    const a = new Date(start.getTime() + i * 2 * 3600_000);
    const b = new Date(a.getTime() + 2 * 3600_000);
    if (a >= end) break;
    out.push({ start: hhmm(a), end: hhmm(b), label: `${hhmm(a)}–${hhmm(b)}` });
  }
  return out;
}

function getShift() {
  const row = shiftRow();
  if (!row) return null;
  const start = new Date(row.starts_at);
  const end = new Date(row.ends_at);
  return {
    date: row.date,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    start: hhmm(start),
    end: hhmm(end),
    label: `${start.getDate()} ${MONTHS[start.getMonth()]} · ${hhmm(start)}–${hhmm(end)}`
  };
}

function getState() {
  const conn = handle();
  const now = Date.now();
  const couriersRows = conn.prepare(
    "SELECT id, name, route_no, area, phone, last_sync_at FROM couriers ORDER BY route_no"
  ).all();
  const stopRows = conn.prepare(
    `SELECT s.id, s.courier_id, s.client_id, s.seq, s.win_start, s.win_end, s.address, s.client,
            s.phone, s.amount, s.payment, s.status, s.done_at, s.late_min, s.moved, s.sms_sent,
            s.transferred_from, s.outcome, s.items,
            r.id AS report_id, r.reason AS report_reason, r.comment AS report_comment,
            r.created_at AS report_at, r.photo_file AS report_photo
       FROM stops s
       LEFT JOIN reports r ON r.id = (SELECT id FROM reports WHERE stop_id = s.id ORDER BY id DESC LIMIT 1)
      ORDER BY s.courier_id, s.seq`
  ).all();

  const stops = stopRows.map((s) => ({
    id: s.id,
    courierId: s.courier_id,
    clientId: s.client_id,
    seq: s.seq,
    win: `${s.win_start}–${s.win_end}`,
    address: s.address,
    client: s.client,
    phone: s.phone,
    amount: s.amount,
    payment: s.payment,
    status: s.status,
    doneAt: s.done_at,
    lateMin: s.late_min,
    moved: !!s.moved,
    smsSent: !!s.sms_sent,
    transferredFrom: s.transferred_from,
    outcome: s.outcome || null,
    items: safeItems(s.items),
    report: s.report_id
      ? {
          id: s.report_id,
          reason: s.report_reason,
          comment: s.report_comment,
          at: s.report_at,
          photo: s.report_photo ? "/api/photos/" + s.report_id : null
        }
      : null
  }));

  const byCourier = new Map();
  for (const s of stops) {
    if (!byCourier.has(s.courierId)) byCourier.set(s.courierId, []);
    byCourier.get(s.courierId).push(s);
  }

  const couriers = couriersRows.map((c) => {
    const list = byCourier.get(c.id) || [];
    const done = list.filter((s) => s.status === "done").length;
    const pending = list.filter((s) => s.status === "pending");
    const risks = pending.filter((s) => s.lateMin > 0);
    const syncMinutes = Math.max(0, Math.round((now - Date.parse(c.last_sync_at)) / 60_000));
    const closed = list.length > 0 && list.every((s) => s.status !== "pending");

    let state = "ok";
    if (closed) state = "done";
    else if (risks.length) state = "risk";
    else if (syncMinutes >= 30) state = "off";

    return {
      id: c.id,
      name: c.name,
      route: c.route_no,
      area: c.area,
      phone: c.phone,
      lastSyncAt: c.last_sync_at,
      syncMinutes,
      done,
      total: list.length,
      pending: pending.length,
      state,
      lateMax: risks.reduce((m, s) => Math.max(m, s.lateMin), 0),
      nextStopId: pending.length ? pending[0].id : null
    };
  });

  const delivered = stops.filter((s) => s.status === "done");
  const lateDone = delivered.filter((s) => s.lateMin > 0).length;
  const clientsCount = conn.prepare("SELECT COUNT(*) AS c FROM clients").get().c;

  const kpi = {
    orders: stops.length,
    delivered: delivered.length,
    inWindow: delivered.length ? Math.round(100 * (delivered.length - lateDone) / delivered.length) : null,
    risks: stops.filter((s) => s.status === "pending" && s.lateMin > 0).length,
    offline: couriers.filter((c) => c.state === "off").length,
    cash: delivered.filter((s) => s.payment === "cash").reduce((a, s) => a + s.amount, 0),
    clients: clientsCount,
    returns: stops.filter((s) => s.outcome).length
  };

  const alerts = [];
  for (const s of stops) {
    const c = couriers.find((x) => x.id === s.courierId);
    if (!c) continue;
    if (s.status === "pending" && s.lateMin > 0) {
      alerts.push({
        level: "risk", courierId: c.id, stopId: s.id,
        title: `Опоздание +${s.lateMin} мин`,
        text: `${c.name} · точка ${s.seq} · ${s.address}`,
        action: "Перейти к точке"
      });
    } else if (s.status === "pending" && s.moved) {
      alerts.push({
        level: "moved", courierId: c.id, stopId: s.id,
        title: "Адрес изменён",
        text: `${c.name} · точка ${s.seq} · ждём подтверждения курьера`,
        action: "Проверить"
      });
    }
  }
  for (const c of couriers) {
    if (c.state !== "off") continue;
    alerts.push({
      level: "off", courierId: c.id, stopId: null,
      title: `Нет связи ${c.syncMinutes} мин`,
      text: `${c.name} · маршрут ${c.route} · данные придут при синхронизации`,
      action: "Открыть маршрут"
    });
  }
  const order = { risk: 0, moved: 1, off: 2 };
  alerts.sort((a, b) => order[a.level] - order[b.level]);

  return {
    serverTime: nowStamp(),
    shift: getShift(),
    windows: buildWindows(shiftRow()),
    kpi,
    couriers,
    stops,
    alerts,
    events: listEvents(30)
  };
}

/* ------------------------------------------------------------------ */
/* клиенты                                                             */
/* ------------------------------------------------------------------ */

function cleanText(value, max, label, required) {
  const s = String(value == null ? "" : value).replace(/[\r\n\t]+/g, " ").trim();
  if (required && !s) throw new ApiError(400, `${label}: поле обязательно`);
  if (s.length > max) throw new ApiError(400, `${label}: не длиннее ${max} символов`);
  return s;
}

function clientRow(id) {
  const row = handle().prepare("SELECT * FROM clients WHERE id = ?").get(Number(id));
  if (!row) throw new ApiError(404, "Клиент не найден");
  return row;
}

function listClients(q) {
  const conn = handle();
  const base = `SELECT c.id, c.name, c.phone, c.address, c.note, c.created_at AS createdAt,
      (SELECT COUNT(*) FROM stops s WHERE s.client_id = c.id) AS orders,
      (SELECT COUNT(*) FROM stops s WHERE s.client_id = c.id AND s.status = 'pending') AS active
    FROM clients c`;
  if (!q || !String(q).trim()) {
    return conn.prepare(base + " ORDER BY c.name").all();
  }
  const like = "%" + String(q).trim().toLowerCase() + "%";
  return conn.prepare(
    base + " WHERE lower(c.name) LIKE ? OR c.phone LIKE ? OR lower(c.address) LIKE ? ORDER BY c.name"
  ).all(like, like, like);
}

function getClient(id) {
  const client = clientRow(id);
  const orders = handle().prepare(
    `SELECT s.id, s.seq, s.win_start AS winStart, s.win_end AS winEnd, s.status, s.amount,
            s.payment, s.done_at AS doneAt, s.address, s.courier_id AS courierId,
            c.name AS courierName, c.route_no AS courierRoute
       FROM stops s JOIN couriers c ON c.id = s.courier_id
      WHERE s.client_id = ? ORDER BY s.id DESC`
  ).all(Number(id));
  return { client, orders };
}

function createClient(payload, actor) {
  const name = cleanText(payload.name, 80, "Имя", true);
  const phone = cleanText(payload.phone, 32, "Телефон", true);
  const address = cleanText(payload.address, 160, "Адрес", true);
  const note = cleanText(payload.note, 200, "Заметка", false);

  if (name.length < 2) throw new ApiError(400, "Имя слишком короткое");
  if (phone.replace(/\D/g, "").length < 6) throw new ApiError(400, "Проверьте номер телефона");
  if (address.length < 4) throw new ApiError(400, "Адрес слишком короткий");

  const res = tx((conn) => {
    const r = conn.prepare(
      "INSERT INTO clients (name, phone, address, note, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(name, phone, address, note || null, nowStamp(), actor || null);
    log(conn, "client", `Новый клиент: ${name} · ${address}`, null, null, actor);
    return Number(r.lastInsertRowid);
  });

  return { ok: true, clientId: res, client: getClient(res) };
}

function updateClient(id, payload, actor) {
  const current = clientRow(id);
  const name = payload.name === undefined ? current.name : cleanText(payload.name, 80, "Имя", true);
  const phone = payload.phone === undefined ? current.phone : cleanText(payload.phone, 32, "Телефон", true);
  const address = payload.address === undefined ? current.address : cleanText(payload.address, 160, "Адрес", true);
  const note = payload.note === undefined ? current.note : cleanText(payload.note, 200, "Заметка", false);

  if (phone.replace(/\D/g, "").length < 6) throw new ApiError(400, "Проверьте номер телефона");

  tx((conn) => {
    conn.prepare("UPDATE clients SET name = ?, phone = ?, address = ?, note = ? WHERE id = ?")
      .run(name, phone, address, note || null, current.id);
    conn.prepare("UPDATE stops SET client = ?, phone = ? WHERE client_id = ? AND status = 'pending'")
      .run(name, phone, current.id);
    log(conn, "client", `Клиент обновлён: ${name}`, null, null, actor);
  });

  return { ok: true, client: getClient(current.id) };
}

/* ------------------------------------------------------------------ */
/* точки маршрута                                                      */
/* ------------------------------------------------------------------ */

function getStop(id) {
  const row = handle().prepare(
    `SELECT s.*, c.name AS courier_name, c.route_no
       FROM stops s JOIN couriers c ON c.id = s.courier_id WHERE s.id = ?`
  ).get(Number(id));
  if (!row) throw new ApiError(404, "Точка не найдена");
  return row;
}

function getCourier(id) {
  const row = handle().prepare("SELECT * FROM couriers WHERE id = ?").get(String(id));
  if (!row) throw new ApiError(404, "Курьер не найден");
  return row;
}

function createStop(payload, actor) {
  const client = clientRow(payload.client_id || payload.clientId);
  const courier = getCourier(payload.courier_id || payload.courierId);
  const address = cleanText(payload.address || client.address, 160, "Адрес", true);
  if (address.length < 4) throw new ApiError(400, "Адрес слишком короткий");

  const amount = Math.round(Number(payload.amount));
  if (!Number.isFinite(amount) || amount < 0 || amount > 200000) {
    throw new ApiError(400, "Сумма должна быть от 0 до 200 000 ₽");
  }
  const payment = payload.payment === "card" ? "card" : "cash";

  const win = String(payload.window || "").trim();
  if (!/^\d{2}:\d{2}–\d{2}:\d{2}$/.test(win)) throw new ApiError(400, "Выберите окно доставки");
  const [winStart, winEnd] = win.split("–");

  const result = tx((conn) => {
    const seq = conn.prepare(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM stops WHERE courier_id = ?"
    ).get(courier.id).s;

    const r = conn.prepare(
      `INSERT INTO stops (courier_id, client_id, seq, win_start, win_end, address, client, phone,
                          amount, payment, status, done_at, late_min, moved, sms_sent,
                          transferred_from, outcome, items, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, 0, 0, NULL, NULL, ?, ?)`
    ).run(courier.id, client.id, seq, winStart, winEnd, address, client.name, client.phone,
      amount, payment, JSON.stringify([{ name: "Заказ продуктов", qty: 1, price: amount }]), nowStamp());

    log(conn, "order",
      `Новый заказ: ${client.name} · ${address} · ${amount} ₽ · маршрут ${courier.route_no}`,
      courier.id, Number(r.lastInsertRowid), actor);

    return { stopId: Number(r.lastInsertRowid), courierId: courier.id, seq };
  });

  return { ok: true, ...result, state: getState() };
}

function transferStop(stopId, toCourierId, actor) {
  const result = tx((conn) => {
    const stop = getStop(stopId);
    if (stop.status !== "pending") {
      throw new ApiError(409, "Передать можно только ожидающую точку");
    }
    const target = getCourier(toCourierId);
    if (target.id === stop.courier_id) throw new ApiError(400, "Точка уже у этого курьера");

    const { pending } = conn.prepare(
      "SELECT COUNT(*) AS pending FROM stops WHERE courier_id = ? AND status = 'pending'"
    ).get(target.id);
    if (pending === 0) throw new ApiError(409, "У курьера закрыта смена — передача невозможна");

    const nextSeq = conn.prepare(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM stops WHERE courier_id = ?"
    ).get(target.id).s;

    conn.prepare(
      `UPDATE stops SET courier_id = ?, seq = ?, late_min = 0, moved = 0,
              transferred_from = ?, updated_at = ? WHERE id = ?`
    ).run(target.id, nextSeq, String(stop.route_no), nowStamp(), stop.id);

    log(conn, "transfer",
      `Передача: точка ${stop.seq} маршрута ${stop.route_no} → ${target.name} (маршрут ${target.route_no})`,
      target.id, stop.id, actor);

    return { stopId: stop.id, to: target.id };
  });
  return { ok: true, ...result, state: getState() };
}

function setAddress(stopId, address, actor) {
  const clean = cleanText(address, 160, "Адрес", true);
  if (clean.length < 4) throw new ApiError(400, "Адрес слишком короткий");

  const result = tx((conn) => {
    const stop = getStop(stopId);
    if (stop.status === "done") throw new ApiError(409, "Точка уже доставлена");

    conn.prepare("UPDATE stops SET address = ?, moved = 1, updated_at = ? WHERE id = ?")
      .run(clean, nowStamp(), stop.id);

    log(conn, "address",
      `Адрес точки ${stop.seq} (маршрут ${stop.route_no}): ${clean} — курьер подтвердит`,
      stop.courier_id, stop.id, actor);

    return { stopId: stop.id, address: clean };
  });
  return { ok: true, ...result, state: getState() };
}

function cancelStop(stopId, actor) {
  const result = tx((conn) => {
    const stop = getStop(stopId);
    if (stop.status === "done") throw new ApiError(409, "Доставленную точку нельзя отменить");
    if (stop.status === "cancelled") return { stopId: stop.id };

    conn.prepare("UPDATE stops SET status = 'cancelled', late_min = 0, updated_at = ? WHERE id = ?")
      .run(nowStamp(), stop.id);

    log(conn, "cancel", `Доставка точки ${stop.seq} (маршрут ${stop.route_no}) отменена логистом`,
      stop.courier_id, stop.id, actor);

    return { stopId: stop.id };
  });
  return { ok: true, ...result, state: getState() };
}

function sendSms(stopId, actor) {
  const result = tx((conn) => {
    const stop = getStop(stopId);
    conn.prepare("UPDATE stops SET sms_sent = 1, updated_at = ? WHERE id = ?")
      .run(nowStamp(), stop.id);
    log(conn, "sms", `SMS клиенту ${stop.client}: «курьер будет в ближайшие 30 минут»`,
      stop.courier_id, stop.id, actor);
    return { stopId: stop.id, client: stop.client };
  });
  return { ok: true, ...result, state: getState() };
}

function smsCourier(courierId, actor) {
  const result = tx((conn) => {
    const courier = getCourier(courierId);
    log(conn, "sms", `SMS курьеру: ${courier.name} · маршрут ${courier.route_no}`,
      courier.id, null, actor);
    return { courierId: courier.id };
  });
  return { ok: true, ...result, state: getState() };
}

/**
 * Фотоотчёт курьера «клиента нет дома».
 * payload: { reason, comment, photo (data URL или base64), client_uuid }
 */
function addReport(stopId, payload, actor) {
  const stop = getStop(stopId);
  const reason = String(payload.reason || "not_home");
  if (!REPORT_REASONS[reason]) throw new ApiError(400, "Неизвестная причина");

  const uuid = payload.client_uuid || payload.clientUuid || null;
  if (uuid) {
    const existing = handle().prepare("SELECT * FROM reports WHERE client_uuid = ?").get(String(uuid));
    if (existing) {
      return { ok: true, reportId: existing.id, duplicate: true, state: getState() };
    }
  }

  if (stop.status === "done") throw new ApiError(409, "Точка уже доставлена");

  const comment = cleanText(payload.comment, 200, "Комментарий", false);

  let file = null;
  let mime = null;
  if (payload.photo) {
    const match = String(payload.photo).match(/^data:(image\/(?:jpeg|png|webp));base64,([\s\S]+)$/);
    const raw = match ? match[2] : String(payload.photo);
    mime = match ? match[1] : "image/jpeg";

    let buffer;
    try { buffer = Buffer.from(raw, "base64"); } catch { buffer = null; }
    if (!buffer || buffer.length < 128) throw new ApiError(400, "Пустое или повреждённое фото");
    if (buffer.length > 2 * 1024 * 1024) throw new ApiError(413, "Фото больше 2 МБ");

    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    file = crypto.randomBytes(8).toString("hex") + "." + ext;
    fs.mkdirSync(PHOTOS_DIR, { recursive: true });
    fs.writeFileSync(path.join(PHOTOS_DIR, file), buffer);
  }

  const result = tx((conn) => {
    const r = conn.prepare(
      `INSERT INTO reports (stop_id, reason, comment, photo_file, photo_mime, client_uuid, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(stop.id, reason, comment || null, file, mime, uuid, nowStamp(), actor || null);

    conn.prepare(
      "UPDATE stops SET status = 'cancelled', outcome = ?, late_min = 0, updated_at = ? WHERE id = ?"
    ).run(reason, nowStamp(), stop.id);

    log(conn, "report",
      `Нет дома: точка ${stop.seq} (маршрут ${stop.route_no}) · ${REPORT_REASONS[reason]}${file ? " · фото" : ""}`,
      stop.courier_id, stop.id, actor);

    return { reportId: Number(r.lastInsertRowid) };
  });

  return { ok: true, ...result, state: getState() };
}

function reportPhoto(id) {
  const row = handle().prepare("SELECT photo_file, photo_mime FROM reports WHERE id = ?").get(Number(id));
  if (!row || !row.photo_file) throw new ApiError(404, "Фото не найдено");
  const file = path.join(PHOTOS_DIR, row.photo_file);
  if (!fs.existsSync(file)) throw new ApiError(404, "Файл фото не найден");
  return { file, mime: row.photo_mime || "image/jpeg" };
}

/** Имитация синхронизации приложения курьера: отметка «доставлено». */
function deliverStop(stopId, doneAt, actor) {
  const result = tx((conn) => {
    const stop = getStop(stopId);
    if (stop.status === "done") throw new ApiError(409, "Точка уже доставлена");

    const at = doneAt && !Number.isNaN(Date.parse(doneAt)) ? exact(true, new Date(doneAt)) : nowStamp();
    conn.prepare(
      "UPDATE stops SET status = 'done', done_at = ?, late_min = 0, updated_at = ? WHERE id = ?"
    ).run(at, nowStamp(), stop.id);

    conn.prepare("UPDATE couriers SET last_sync_at = ? WHERE id = ?").run(nowStamp(), stop.courier_id);

    log(conn, "deliver", `Курьер ${stop.courier_name} отметил доставку: точка ${stop.seq}, ${stop.address}`,
      stop.courier_id, stop.id, actor);

    return { stopId: stop.id };
  });
  return { ok: true, ...result, state: getState() };
}

function reset(actor) {
  tx((conn) => {
    conn.exec("DELETE FROM reports; DELETE FROM stops; DELETE FROM events; DELETE FROM shifts; DELETE FROM couriers; DELETE FROM clients;");
    conn.exec("DELETE FROM sqlite_sequence WHERE name IN ('stops','events','shifts','clients','reports');");
  });
  seed();
  return { ok: true, state: getState() };
}

function health() {
  const conn = handle();
  const stops = conn.prepare("SELECT COUNT(*) AS c FROM stops").get().c;
  const clients = conn.prepare("SELECT COUNT(*) AS c FROM clients").get().c;
  const reports = conn.prepare("SELECT COUNT(*) AS c FROM reports").get().c;
  const users = conn.prepare("SELECT COUNT(*) AS c FROM users").get().c;
  return {
    ok: true,
    version: 2,
    node: process.version,
    db: DB_PATH,
    stops,
    clients,
    reports,
    users,
    time: nowStamp()
  };
}

module.exports = {
  ApiError,
  open,
  close,
  health,
  getState,
  listEvents,
  getClient,
  listClients,
  createClient,
  updateClient,
  createStop,
  transferStop,
  setAddress,
  cancelStop,
  sendSms,
  smsCourier,
  addReport,
  reportPhoto,
  REPORT_REASONS,
  deliverStop,
  reset,
  createUser,
  verifyLogin,
  changePassword,
  createSession,
  sessionUser,
  deleteSession,
  courierLogin,
  resetCourierPin,
  courierByToken,
  courierLogout,
  courierRoute,
  courierDeliver,
  courierReport,
  publicUser,
  plural,
  DB_PATH
};
