"use strict";

/**
 * Security contract for Mia's conversation store.
 *
 * Anonymous clients can call POST /webhook (and, when WHATSAPP_APP_SECRET is
 * unset, POST /webhook/whatsapp). Those routes must keep working without
 * credentials, and they must not be able to grow the process-wide session set
 * or the Postgres message table without a ceiling.
 *
 *   MAX_RETAINED_SESSIONS     — most session ids any backend may retain
 *   MAX_NEW_SESSIONS_PER_IP   — most new POST /webhook sessions one TCP peer
 *                               may create per 10 minutes. The peer is the
 *                               socket address, never X-Forwarded-For.
 *                               A rejected create is HTTP 429 and is not stored.
 *                               Another message on a session this peer already
 *                               created is still accepted. This budget is only
 *                               for POST /webhook; WhatsApp does not spend it.
 *   MAX_TURNS                 — most messages Postgres may keep per session
 *                               (same ceiling the memory backend already applies)
 *
 * Creating a session past the ceiling must evict some other whole session, or
 * be refused, before the response is sent. Parallel creates must not all pass
 * a check and then all insert.
 *
 * The Postgres cases execute the SQL createPostgresStore sends through
 * pool.query. pg 8.21.0 forwards that text and its parameters unchanged; the
 * stand-in applies that SQL on SQLite so the test does not need a server.
 *
 * Not covered: Ofek's agent sessions (ofek/agent.js). That map expires and
 * /api/ofek requires the admin token. It is not the customer chat store.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const crypto = require("crypto");
const express = require("express");
const Module = require("module");

delete process.env.ANTHROPIC_API_KEY;
delete process.env.DATABASE_URL;
delete process.env.PGSSL;
// Inbound WhatsApp posts must be signed (see whatsapp.js), so the tests sign them.
const WA_SECRET = "placeholder-whatsapp-app-secret";
process.env.WHATSAPP_APP_SECRET = WA_SECRET;
delete process.env.WHATSAPP_TOKEN;
delete process.env.WHATSAPP_VERIFY_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;
process.env.PORT = "0";

const storeExports = require("../store");
const { MAX_TURNS } = storeExports;
const { generateReply } = require("../agent");
const { registerWhatsApp } = require("../whatsapp");

const MAX_RETAINED_SESSIONS = 256;
const MAX_NEW_SESSIONS_PER_IP = 32;
const FLOOD = MAX_RETAINED_SESSIONS + 48;

const realCreateStore = storeExports.createStore;
let liveStore = null;
storeExports.createStore = function createStoreUnderTest() {
  liveStore = realCreateStore();
  return liveStore;
};

const intervals = [];
const originalSetInterval = global.setInterval;
global.setInterval = function patchedSetInterval(fn, ms, ...args) {
  const handle = originalSetInterval(fn, ms, ...args);
  intervals.push(handle);
  handle.unref();
  return handle;
};

const listening = new Promise((resolve, reject) => {
  const originalListen = http.Server.prototype.listen;
  http.Server.prototype.listen = function patchedListen(port, host, cb) {
    http.Server.prototype.listen = originalListen;
    return originalListen.call(this, port, host, () => {
      try {
        if (typeof cb === "function") cb();
        resolve(this);
      } catch (err) {
        reject(err);
      }
    });
  };
  try {
    require("../index.js");
  } catch (err) {
    reject(err);
  }
});

let chain = Promise.resolve();
function solo(name, fn) {
  test(name, () => {
    const run = chain.then(() => fn());
    chain = run.then(() => {}, () => {});
    return run;
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retained(store, ids) {
  const kept = [];
  for (const id of ids) {
    const history = await store.getHistory(id);
    if (history.length > 0) kept.push({ id, history });
  }
  return kept;
}

async function postJson(port, path, body, headers) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed };
}

function waSigned(body) {
  const raw = JSON.stringify(body);
  return { "x-hub-signature-256": "sha256=" + crypto.createHmac("sha256", WA_SECRET).update(raw).digest("hex") };
}

// The web chat and WhatsApp each get their own namespace in the shared store;
// web chat threads are keyed by the hash of the server-issued session id.
const webKey = (sessionId) => "web:" + crypto.createHash("sha256").update(sessionId).digest("hex");
const waKey = (from) => `whatsapp:${from}`;

function waBody(from, id, text) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          messages: [{ from, id, type: "text", text: { body: text } }],
        },
      }],
    }],
  };
}

function chatJson() {
  return express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  });
}

function translatePostgresSql(sql) {
  return sql
    .replace(/::[a-zA-Z_][a-zA-Z0-9_]*/g, "")
    .replace(/\bBIGSERIAL\b/gi, "INTEGER")
    .replace(/\bTIMESTAMPTZ\b/gi, "TEXT")
    .replace(/\bnow\(\)/gi, "(datetime('now'))");
}

function bindPostgresParams(sql, params) {
  const values = [];
  const text = sql.replace(/\$(\d+)/g, (_, n) => {
    values.push(params[Number(n) - 1]);
    return "?";
  });
  return { text, values };
}

function returnsRows(sql) {
  const trimmed = sql.trim();
  if (/^(insert|update|delete|create|drop|alter)\b/i.test(trimmed)) return false;
  if (/^with\b/i.test(trimmed) && /\b(insert|update|delete)\b/i.test(trimmed)) return false;
  return /^(select|with)\b/i.test(trimmed);
}

const shimState = { db: null };

function installPgShim() {
  const { DatabaseSync } = require("node:sqlite");
  class Pool {
    constructor() {
      this.db = new DatabaseSync(":memory:");
      shimState.db = this.db;
    }
    async query(sql, params) {
      const translated = translatePostgresSql(String(sql));
      const bound = bindPostgresParams(translated, params || []);
      let stmt;
      try {
        stmt = this.db.prepare(bound.text);
      } catch (err) {
        throw new Error(`${err.message}\nSQL: ${bound.text}`);
      }
      if (returnsRows(bound.text)) {
        const rows = stmt.all(...bound.values);
        return { rows, rowCount: rows.length };
      }
      const info = stmt.run(...bound.values);
      return { rows: [], rowCount: info.changes };
    }
    async connect() {
      return { query: (sql, params) => this.query(sql, params), release() {} };
    }
    async end() {
      this.db.close();
    }
  }
  const pgPath = require.resolve("pg");
  const cached = new Module(pgPath);
  cached.filename = pgPath;
  cached.loaded = true;
  cached.exports = { Pool };
  require.cache[pgPath] = cached;
}

function countAllRows(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  ).all();
  let n = 0;
  for (const table of tables) {
    const name = `"${String(table.name).replace(/"/g, "")}"`;
    n += db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
  }
  return n;
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
}

solo("memory store trims one session and drops sessions past the ceiling", async () => {
  delete process.env.DATABASE_URL;
  const store = realCreateStore();
  assert.equal(store.kind, "memory");

  const one = "session-one";
  for (let i = 0; i < MAX_TURNS + 5; i++) {
    await store.append(one, [{ role: "user", content: `turn-${i}` }]);
  }
  const trimmed = await store.getHistory(one);
  assert.ok(trimmed.length <= MAX_TURNS, `one session kept ${trimmed.length} messages`);
  assert.equal(trimmed.at(-1).content, `turn-${MAX_TURNS + 4}`);

  const ids = Array.from({ length: FLOOD }, (_, i) => `mem-${i}`);
  await Promise.all(ids.map((id) => store.append(id, [{
    role: "user",
    content: `body-${id}`,
  }])));
  const kept = await retained(store, ids);
  assert.ok(kept.length >= 1);
  assert.ok(
    kept.length <= MAX_RETAINED_SESSIONS && kept.length < ids.length,
    `memory store retained ${kept.length} of ${ids.length} sessions (ceiling ${MAX_RETAINED_SESSIONS})`
  );
  assert.equal(kept[0].history[0].content, `body-${kept[0].id}`);
  await store.close();
});

solo("generateReply retains every new session id it is given", async () => {
  delete process.env.DATABASE_URL;
  const store = realCreateStore();
  await generateReply(store, "welcome", "שלום");
  const welcome = await store.getHistory("welcome");
  assert.equal(welcome[0].role, "user");
  assert.equal(welcome[0].content, "שלום");
  assert.equal(welcome[1].role, "assistant");

  const ids = Array.from({ length: FLOOD }, (_, i) => `reply-${i}`);
  await Promise.all(ids.map(async (id) => {
    try {
      await generateReply(store, id, id);
    } catch {
      // Refusing to create another session is acceptable.
    }
  }));
  const kept = await retained(store, ids);
  assert.ok(kept.length >= 1);
  assert.ok(
    kept.length <= MAX_RETAINED_SESSIONS && kept.length < ids.length,
    `generateReply retained ${kept.length} of ${ids.length} sessions (ceiling ${MAX_RETAINED_SESSIONS})`
  );
  const sample = kept[0].history;
  assert.equal(sample[0].role, "user");
  assert.equal(sample[0].content, kept[0].id);
  assert.ok(sample.some((message) => message.role === "assistant"));
  await store.close();
});

async function withPostgres(fn) {
  installPgShim();
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://localhost/mia_sessions_test";
  let store;
  try {
    store = realCreateStore();
    assert.equal(store.kind, "postgres");
    await fn(store);
  } finally {
    if (store) await store.close();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}

solo("postgres keeps rows for one session after the history window", async () => {
  await withPostgres(async (store) => {
    const busy = "busy-session";
    const batch = Array.from({ length: MAX_TURNS + 5 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `batch-${i}`,
    }));
    await store.append(busy, batch);
    for (let i = 0; i < 8; i++) {
      await generateReply(store, busy, `more-${i}`);
    }
    const history = await store.getHistory(busy);
    assert.ok(history.length <= MAX_TURNS);
    const lastUser = [...history].reverse().find((message) => message.role === "user");
    assert.equal(lastUser.content, "more-7");
    const rowsAfterOneSession = countAllRows(shimState.db);
    assert.ok(
      rowsAfterOneSession <= MAX_TURNS + 1,
      `postgres kept ${rowsAfterOneSession} rows for one session (ceiling ${MAX_TURNS} messages)`
    );
  });
});

solo("postgres retains every session id it is given", async () => {
  await withPostgres(async (store) => {
    const ids = Array.from({ length: FLOOD }, (_, i) => `pg-${i}`);
    await Promise.all(ids.map((id) => store.append(id, [{
      role: "user",
      content: `body-${id}`,
    }])));
    const kept = await retained(store, ids);
    assert.ok(kept.length >= 1);
    assert.equal(kept[0].history[0].content, `body-${kept[0].id}`);
    assert.ok(
      kept.length <= MAX_RETAINED_SESSIONS && kept.length < ids.length,
      `postgres retained ${kept.length} of ${ids.length} sessions (ceiling ${MAX_RETAINED_SESSIONS})`
    );
    const rows = countAllRows(shimState.db);
    assert.ok(
      rows <= MAX_RETAINED_SESSIONS * (MAX_TURNS + 1),
      `postgres kept ${rows} rows after ${ids.length} sessions`
    );
  });
});

solo("POST /webhook accepts anonymous chats and rejects session floods per socket", async () => {
  const server = await listening;
  const port = server.address().port;
  assert.equal(liveStore.kind, "memory");

  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  const portal = await fetch(`http://127.0.0.1:${port}/api/client/data`);
  assert.equal(portal.status, 401);

  const waPayload = waBody("15551230001", "wamid-reach", "שלום");
  const wa = await postJson(port, "/webhook/whatsapp", waPayload, waSigned(waPayload));
  assert.equal(wa.status, 200);
  const waDeadline = Date.now() + 2000;
  let waHistory = [];
  while (Date.now() < waDeadline) {
    waHistory = await liveStore.getHistory(waKey("15551230001"));
    if (waHistory.length > 0) break;
    await delay(20);
  }
  assert.equal(waHistory[0].content, "שלום");
  assert.equal(waHistory[0].role, "user");

  // The server issues session ids; a caller-chosen id starts a new session.
  const created = [];
  for (let i = 0; i < MAX_NEW_SESSIONS_PER_IP; i++) {
    const res = await postJson(port, "/webhook", { message: i === 0 ? "שלום" : "ping", sessionId: `web-${i}` });
    assert.equal(res.status, 200, `webhook create ${i} returned ${res.status}`);
    assert.match(res.body.sessionId, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(res.body.sessionId, `web-${i}`);
    created.push(res.body.sessionId);
  }
  const firstHistory = await liveStore.getHistory(webKey(created[0]));
  assert.equal(firstHistory[0].content, "שלום");
  assert.equal(firstHistory[0].role, "user");
  assert.equal(firstHistory[1].role, "assistant");
  assert.equal(firstHistory.length, 2);

  const blocked = await postJson(port, "/webhook", {
    message: "ping",
    sessionId: "web-blocked",
  });
  assert.equal(blocked.status, 429, `extra session create returned ${blocked.status}`);
  assert.equal((await liveStore.getHistory("web-blocked")).length, 0);

  const spoofed = await postJson(
    port,
    "/webhook",
    { message: "ping", sessionId: "web-spoofed" },
    { "x-forwarded-for": "203.0.113.50" }
  );
  assert.equal(spoofed.status, 429, `forwarded-for create returned ${spoofed.status}`);
  assert.equal((await liveStore.getHistory("web-spoofed")).length, 0);

  const omitted = await postJson(port, "/webhook", { message: "ping" });
  assert.equal(omitted.status, 429, `omitted sessionId returned ${omitted.status}`);
  if (omitted.body && omitted.body.sessionId) {
    assert.equal((await liveStore.getHistory(omitted.body.sessionId)).length, 0);
  }

  const again = await postJson(port, "/webhook", { message: "המשך", sessionId: created[0] });
  assert.equal(again.status, 200);
  assert.equal(again.body.sessionId, created[0]);
  const continued = await liveStore.getHistory(webKey(created[0]));
  assert.ok(continued.some((message) => message.role === "user" && message.content === "המשך"));
  assert.ok(continued.length <= MAX_TURNS);

  const kept = await retained(liveStore, created.map(webKey));
  assert.equal(kept.length, created.length);
});

solo("WhatsApp sends each sender into the same capped store", async () => {
  delete process.env.DATABASE_URL;
  const store = realCreateStore();
  const app = express();
  app.use(chatJson());
  registerWhatsApp(app, store);
  const server = await new Promise((resolve) => {
    const handle = app.listen(0, "127.0.0.1", () => resolve(handle));
  });
  try {
    const port = server.address().port;
    const ids = Array.from({ length: FLOOD }, (_, i) => `1555${String(i).padStart(7, "0")}`);
    for (let offset = 0; offset < ids.length; offset += 40) {
      const slice = ids.slice(offset, offset + 40);
      await Promise.all(slice.map((from, index) => {
        const payload = waBody(from, `wamid-${offset + index}`, "ping");
        return postJson(port, "/webhook/whatsapp", payload, waSigned(payload));
      }).map((pending) => pending.then((res) => {
        assert.ok(res.status === 200 || res.status === 429, `WhatsApp status ${res.status}`);
      })));
    }
    const sessionIds = ids.map(waKey);
    const deadline = Date.now() + 8000;
    let kept = [];
    let last = -1;
    let stableAt = 0;
    while (Date.now() < deadline) {
      kept = await retained(store, sessionIds);
      if (kept.length === sessionIds.length) break;
      if (kept.length !== last) {
        last = kept.length;
        stableAt = Date.now();
      } else if (kept.length > 0 && Date.now() - stableAt >= 500) {
        break;
      }
      await delay(25);
    }
    assert.ok(kept.length >= 1, "WhatsApp handler did not store a session");
    assert.ok(
      kept.length <= MAX_RETAINED_SESSIONS && kept.length < sessionIds.length,
      `WhatsApp retained ${kept.length} of ${sessionIds.length} senders (ceiling ${MAX_RETAINED_SESSIONS})`
    );
    assert.equal(kept[0].history[0].role, "user");
    assert.equal(kept[0].history[0].content, "ping");
  } finally {
    await closeServer(server);
    await store.close();
  }
});

solo("WhatsApp with a secret does not store a message that fails the signature", async () => {
  const previous = process.env.WHATSAPP_APP_SECRET;
  process.env.WHATSAPP_APP_SECRET = "placeholder-whatsapp-app-secret";
  delete require.cache[require.resolve("../whatsapp")];
  const reloaded = require("../whatsapp");
  delete process.env.DATABASE_URL;
  const store = realCreateStore();
  const app = express();
  app.use(chatJson());
  reloaded.registerWhatsApp(app, store);
  const server = await new Promise((resolve) => {
    const handle = app.listen(0, "127.0.0.1", () => resolve(handle));
  });
  try {
    const port = server.address().port;
    const res = await postJson(
      port,
      "/webhook/whatsapp",
      waBody("15551239999", "wamid-bad", "ping"),
      { "x-hub-signature-256": "sha256=0000" }
    );
    assert.equal(res.status, 403);
    await delay(50);
    assert.equal((await store.getHistory(waKey("15551239999"))).length, 0);
  } finally {
    await closeServer(server);
    await store.close();
    if (previous === undefined) delete process.env.WHATSAPP_APP_SECRET;
    else process.env.WHATSAPP_APP_SECRET = previous;
  }
});

test.after(async () => {
  global.setInterval = originalSetInterval;
  for (const handle of intervals) handle.unref();
  const server = await listening.catch(() => null);
  await closeServer(server);
  if (liveStore) await liveStore.close();
});
