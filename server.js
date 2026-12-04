"use strict";

/**
 * Пульт логиста «Своё» — HTTP-сервер и REST API.
 *
 * Запуск:   node server.js            (порт 8080)
 *           PORT=3000 node server.js
 * База:     data/svoe.db  (SQLite, переопределяется DB_PATH)
 * Доступ:   логин/пароль + сессия в HttpOnly-cookie.
 *           Демо-учётка: logist / svoe2026 (меняется в меню профиля).
 *           PANEL_TOKEN — дополнительный доступ для интеграций.
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

loadEnv(path.join(__dirname, ".env"));

const db = require("./db");
const documents = require("./documents");

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "0.0.0.0";
const TOKEN = (process.env.PANEL_TOKEN || "").trim();
const COOKIE_SECURE = process.env.COOKIE_SECURE === "true";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY = 3 * 1024 * 1024;
const COOKIE_NAME = "svoe_sid";
const SESSION_MAX_AGE = 12 * 3600;

/** Простейший загрузчик .env — без внешних зависимостей. */
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, "");
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8"
};

/* ------------------------------------------------------------------ */
/* служебные ответы                                                    */
/* ------------------------------------------------------------------ */

function setCommonHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
  );
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendError(res, status, message, extra) {
  sendJson(res, status, { error: message, ...(extra || {}) });
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store"
  });
  res.end(html);
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1));
  }
  return null;
}

function sessionCookie(token, maxAge) {
  return `${COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${maxAge}` +
    (COOKIE_SECURE ? "; Secure" : "");
}

/* ------------------------------------------------------------------ */
/* тело запроса                                                        */
/* ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new db.ApiError(413, "Слишком большой запрос"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object") {
          return reject(new db.ApiError(400, "Ожидается JSON-объект"));
        }
        resolve(parsed);
      } catch {
        reject(new db.ApiError(400, "Некорректный JSON"));
      }
    });
    req.on("error", reject);
  });
}

/* ------------------------------------------------------------------ */
/* статика                                                             */
/* ------------------------------------------------------------------ */

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
  if (rel.includes("\0")) return sendError(res, 400, "Некорректный путь");

  const file = path.resolve(PUBLIC_DIR, rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return sendError(res, 403, "Доступ запрещён");
  }

  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return sendError(res, 404, "Файл не найден");

    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      "Last-Modified": stat.mtime.toUTCString()
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* ------------------------------------------------------------------ */
/* вход и сессии                                                       */
/* ------------------------------------------------------------------ */

const ATTEMPT_LIMIT = 10;
const ATTEMPT_WINDOW = 5 * 60_000;
const attempts = new Map();

function attemptKey(req, login) {
  return (req.socket.remoteAddress || "?") + "|" + String(login || "").toLowerCase();
}

function tooManyAttempts(key) {
  const rec = attempts.get(key);
  if (!rec) return false;
  if (Date.now() > rec.until) { attempts.delete(key); return false; }
  return rec.count >= ATTEMPT_LIMIT;
}

function noteAttempt(key, ok) {
  if (ok) { attempts.delete(key); return; }
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || now > rec.until) attempts.set(key, { count: 1, until: now + ATTEMPT_WINDOW });
  else rec.count += 1;
}

function currentUser(req) {
  return db.sessionUser(cookieValue(req, COOKIE_NAME));
}

/* ------------------------------------------------------------------ */
/* маршруты                                                            */
/* ------------------------------------------------------------------ */

const routes = [
  ["GET", /^\/api\/health$/, () => db.health(), { open: true }],

  ["POST", /^\/api\/auth\/login$/, async (ctx, body) => {
    const key = attemptKey(ctx.req, body.login);
    if (tooManyAttempts(key)) {
      throw new db.ApiError(429, "Слишком много попыток. Подождите 5 минут");
    }

    const row = db.verifyLogin(body.login, body.password);
    noteAttempt(key, !!row);
    if (!row) throw new db.ApiError(401, "Неверный логин или пароль");

    const session = db.createSession(row.id);
    ctx.res.setHeader("Set-Cookie", sessionCookie(session.token, SESSION_MAX_AGE));
    return { user: db.publicUser(row) };
  }, { open: true }],

  ["GET", /^\/api\/auth\/me$/, (ctx) => {
    if (!ctx.user) throw new db.ApiError(401, "Нужен вход");
    return { user: { id: ctx.user.id, login: ctx.user.login, name: ctx.user.name, role: ctx.user.role } };
  }],

  ["POST", /^\/api\/auth\/logout$/, (ctx) => {
    const token = cookieValue(ctx.req, COOKIE_NAME);
    db.deleteSession(token);
    ctx.res.setHeader("Set-Cookie", sessionCookie("", 0));
    return { ok: true };
  }],

  ["POST", /^\/api\/auth\/password$/, (ctx, body) => {
    if (!ctx.user) throw new db.ApiError(401, "Нужен вход");
    db.changePassword(ctx.user.id, body.current, body.next);
    const session = db.createSession(ctx.user.id);
    ctx.res.setHeader("Set-Cookie", sessionCookie(session.token, SESSION_MAX_AGE));
    return { ok: true };
  }],

  ["GET", /^\/api\/state$/, () => db.getState()],

  ["GET", /^\/api\/events$/, (ctx) => ({ events: db.listEvents(ctx.query.get("limit") || 30) })],

  ["GET", /^\/api\/couriers$/, () => ({ couriers: db.getState().couriers })],

  ["GET", /^\/api\/couriers\/([A-Za-z0-9_-]+)$/, (ctx, id) => {
    const state = db.getState();
    const courier = state.couriers.find((c) => c.id === id);
    if (!courier) throw new db.ApiError(404, "Курьер не найден");
    return { courier, stops: state.stops.filter((s) => s.courierId === id) };
  }],

  ["POST", /^\/api\/couriers\/([A-Za-z0-9_-]+)\/sms$/, (ctx, id) => db.smsCourier(id, ctx.user.name)],

  ["POST", /^\/api\/couriers\/([A-Za-z0-9_-]+)\/pin$/, (ctx, id) => db.resetCourierPin(id, ctx.user.name)],

  ["GET", /^\/api\/clients$/, (ctx) => ({
    clients: db.listClients(ctx.query.get("q") || "")
  })],

  ["POST", /^\/api\/clients$/, (ctx, body) => {
    const result = db.createClient(body, ctx.user.name);
    return { ok: true, clientId: result.clientId, client: result.client.client, orders: result.client.orders };
  }],

  ["GET", /^\/api\/clients\/(\d+)$/, (ctx, id) => db.getClient(id)],

  ["PATCH", /^\/api\/clients\/(\d+)$/, (ctx, id, body) => {
    const result = db.updateClient(id, body, ctx.user.name);
    return { ok: true, client: result.client.client, orders: result.client.orders };
  }],

  ["GET", /^\/api\/stops\/(\d+)$/, (ctx, id) => {
    const state = db.getState();
    const stop = state.stops.find((s) => s.id === Number(id));
    if (!stop) throw new db.ApiError(404, "Точка не найдена");
    return { stop };
  }],

  ["POST", /^\/api\/stops$/, (ctx, body) => db.createStop(body, ctx.user.name)],

  ["PATCH", /^\/api\/stops\/(\d+)$/, (ctx, id, body) => db.setAddress(id, body.address, ctx.user.name)],

  ["POST", /^\/api\/stops\/(\d+)\/transfer$/, (ctx, id, body) =>
    db.transferStop(id, body.courier_id || body.courierId, ctx.user.name)],

  ["POST", /^\/api\/stops\/(\d+)\/sms$/, (ctx, id) => db.sendSms(id, ctx.user.name)],

  ["POST", /^\/api\/stops\/(\d+)\/cancel$/, (ctx, id) => db.cancelStop(id, ctx.user.name)],

  ["POST", /^\/api\/stops\/(\d+)\/deliver$/, (ctx, id, body) =>
    db.deliverStop(id, body.done_at || body.doneAt, ctx.user.name)],

  ["POST", /^\/api\/stops\/(\d+)\/report$/, (ctx, id, body) =>
    db.addReport(id, body, ctx.user.name)],

  ["POST", /^\/api\/admin\/reset$/, (ctx) => db.reset(ctx.user.name)]
];

/* ------------------------------------------------------------------ */
/* API приложения курьера                                              */
/* ------------------------------------------------------------------ */

async function handleCourier(req, res, url) {
  if (req.method === "POST" && url.pathname === "/api/courier/login") {
    const body = await readBody(req);
    return sendJson(res, 200, db.courierLogin(body.phone, body.pin));
  }

  const auth = String(req.headers.authorization || "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const courier = db.courierByToken(token);
  if (!courier) return sendError(res, 401, "Нужен вход курьера");

  if (req.method === "GET" && url.pathname === "/api/courier/route") {
    return sendJson(res, 200, db.courierRoute(courier.id));
  }

  if (req.method === "POST" && url.pathname === "/api/courier/logout") {
    return sendJson(res, 200, db.courierLogout(token));
  }

  let match = url.pathname.match(/^\/api\/courier\/stops\/(\d+)\/deliver$/);
  if (req.method === "POST" && match) {
    const body = await readBody(req);
    return sendJson(res, 200, db.courierDeliver(courier.id, Number(match[1]), body.done_at));
  }

  match = url.pathname.match(/^\/api\/courier\/stops\/(\d+)\/report$/);
  if (req.method === "POST" && match) {
    const body = await readBody(req);
    return sendJson(res, 200, db.courierReport(courier.id, Number(match[1]), body));
  }

  return sendError(res, 404, "Метод курьерского API не найден");
}

async function handleApi(req, res, url) {
  const match = url.pathname.match(/^\/api(\/.*)$/);
  if (!match) return sendError(res, 404, "Метод API не найден");

  if (url.pathname.startsWith("/api/courier/")) {
    return handleCourier(req, res, url);
  }

  const user = currentUser(req);
  const serviceUser = TOKEN && req.headers["x-panel-token"] === TOKEN
    ? { id: 0, login: "service", name: "Сервис", role: "service" }
    : null;
  const effective = user || serviceUser;

  /* фотоотчёты отдаём файлом, минуя JSON */
  if (req.method === "GET" && /^\/api\/photos\/\d+$/.test(url.pathname)) {
    if (!effective) return sendError(res, 401, "Нужен вход в панель");
    const id = Number(url.pathname.split("/").pop());
    const { file, mime } = db.reportPhoto(id);
    const stat = fs.statSync(file);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Cache-Control": "private, max-age=3600"
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  for (const [method, pattern, handler, opts] of routes) {
    if (req.method !== method) continue;
    const m = url.pathname.match(pattern);
    if (!m) continue;

    if (!(opts && opts.open) && !effective) {
      return sendError(res, 401, "Нужен вход в панель");
    }

    const ctx = { req, res, query: url.searchParams, user: effective, token: user ? user.token : null };
    const body = method === "POST" || method === "PATCH" || method === "PUT" ? await readBody(req) : {};
    const result = await handler(ctx, ...m.slice(1), body);
    return sendJson(res, 200, result);
  }

  sendError(res, 404, "Метод API не найден");
}

/* ------------------------------------------------------------------ */
/* сервер                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const started = process.hrtime.bigint();
  setCommonHeaders(res);

  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendError(res, 400, "Некорректный URL");
  }

  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(`${req.method} ${url.pathname} → ${res.statusCode} · ${ms.toFixed(1)} ms`);
  });

  try {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    if (url.pathname.startsWith("/documents/")) {
      if (!currentUser(req)) {
        return sendHtml(res, 401,
          '<!doctype html><meta charset="utf-8"><title>Нужен вход</title>' +
          '<body style="font:16px system-ui;padding:40px"><h1>Нужен вход в панель</h1>' +
          '<p><a href="/">Войти</a>, затем откройте документ снова.</p></body>');
      }
      const state = db.getState();
      const sheet = url.pathname.match(/^\/documents\/route-sheet\/([A-Za-z0-9_-]+)$/);
      const invoice = url.pathname.match(/^\/documents\/invoice\/(\d+)$/);

      if (sheet) return sendHtml(res, 200, documents.renderRouteSheet(state, sheet[1]));
      if (invoice) return sendHtml(res, 200, documents.renderInvoice(state, Number(invoice[1])));
      return sendHtml(res, 404, "<h1>Документ не найден</h1>");
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendError(res, 405, "Метод не поддерживается");
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    if (err instanceof db.ApiError) {
      return sendError(res, err.status, err.message);
    }
    console.error("Необработанная ошибка:", err);
    if (!res.headersSent) sendError(res, 500, "Внутренняя ошибка сервера");
  }
});

db.open();

server.listen(PORT, HOST, () => {
  console.log("");
  console.log("  Пульт логиста «Своё»");
  console.log(`  http://localhost:${PORT}`);
  console.log(`  База: ${db.DB_PATH}`);
  console.log("  Вход: logist / svoe2026 (смените пароль в меню профиля)");
  console.log(`  PANEL_TOKEN: ${TOKEN ? "задан (доступ для интеграций)" : "не задан"}`);
  console.log("");
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Порт ${PORT} уже занят. Запустите с другим портом: PORT=8081 node server.js`);
  } else {
    console.error("Ошибка сервера:", err);
  }
  process.exit(1);
});

function shutdown(signal) {
  console.log(`\n${signal}: останавливаюсь…`);
  server.close(() => {
    db.close();
    console.log("Сервер остановлен.");
    process.exit(0);
  });
  setTimeout(() => {
    db.close();
    process.exit(0);
  }, 3000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
