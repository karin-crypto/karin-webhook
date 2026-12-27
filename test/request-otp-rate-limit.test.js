"use strict";

/**
 * Contract for the missing login rate limit.
 *
 * These tests exercise the real POST /api/auth/request-otp handler (and the
 * shared CRM lookup used by GET /api/client/data). They fail while every
 * checksum-valid national ID is stored in the in-memory attempt map, with no
 * per-source or global ceiling and no deadline on the CRM call.
 *
 * A fix should make this file pass without weakening the assertions:
 *   - Per national ID: at most PER_ID_MAX code requests per WINDOW_MS
 *     (the limit the handler already claims).
 *   - Per TCP source address: at most PER_SOURCE_MAX code requests per
 *     WINDOW_MS. The source address is the socket peer. The server does not
 *     enable trust proxy, so a client-supplied X-Forwarded-For must not
 *     increase that budget.
 *   - Across every source: at most GLOBAL_MAX code requests per WINDOW_MS.
 *   - Ceilings are decided and reserved before any CRM call, SMS, or new
 *     attempt-map insert. A request the handler refuses must not do those.
 *   - After WINDOW_MS, the cleanup timer (the interval registered at startup)
 *     deletes attempt-map keys whose timestamps have fallen out of the window,
 *     even if that ID is never requested again. The next window has a fresh
 *     budget.
 *   - CRM HTTP calls (client lookup and the OAuth token request) stop waiting
 *     within CRM_TIMEOUT_MS, and the route then responds.
 *
 * Not covered here: POST /api/auth/verify-otp, POST /api/contact, and the
 * Ofek/WhatsApp routes do not record login attempts or call the CRM.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const net = require("net");

const WINDOW_MS = 15 * 60 * 1000;
const CLEANUP_MS = 5 * 60 * 1000;
const PER_ID_MAX = 3;
const PER_SOURCE_MAX = 10;
const GLOBAL_MAX = 30;
const CRM_TIMEOUT_MS = 3000;
const CRM_TIMEOUT_SLACK_MS = 1500;

const PLACEHOLDER_API_KEY = "placeholder-not-a-secret";
const PLACEHOLDER_CLIENT_ID = "placeholder-client-id";
const PLACEHOLDER_CLIENT_SECRET = "placeholder-not-a-secret";
const CUSTOMER_PHONE = "0500000001";

const intervals = [];
const maps = new Set();
const idInserts = [];
const smsLog = [];
const crm = { mode: "ok", calls: [] };

let clock = Date.now();
Date.now = () => clock;

const origSet = Map.prototype.set;
Map.prototype.set = function (key, value) {
  maps.add(this);
  if (typeof key === "string" && /^\d{9}$/.test(key)) idInserts.push(key);
  return origSet.call(this, key, value);
};

const origLog = console.log;
console.log = (...args) => {
  const line = args.map((part) => (typeof part === "string" ? part : "")).join(" ");
  if (line.includes("[SMS-DEV]") || line.startsWith("SMS sent")) {
    smsLog.push(line);
    return;
  }
  origLog.apply(console, args);
};

function isIsraeliId(raw) {
  const id = String(raw).replace(/\D/g, "").padStart(9, "0");
  if (id.length !== 9) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = parseInt(id[i], 10) * (i % 2 === 0 ? 1 : 2);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

let seed = 10_000_000;
function nextId() {
  const eight = String(seed++).padStart(8, "0");
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    let n = parseInt(eight[i], 10) * (i % 2 === 0 ? 1 : 2);
    if (n > 9) n -= 9;
    sum += n;
  }
  const check = (10 - (sum % 10)) % 10;
  const id = eight + String(check);
  if (!isIsraeliId(id)) throw new Error(`generated id ${id} failed checksum`);
  return id;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function expireWindow() {
  clock += WINDOW_MS + CLEANUP_MS + 1;
  for (const timer of intervals) timer.fn();
}

function mapHas(id) {
  for (const map of maps) if (map.has(id)) return true;
  return false;
}

function useApiKeyMode() {
  process.env.ROETO_API_URL = "http://127.0.0.1:9";
  process.env.ROETO_API_KEY = PLACEHOLDER_API_KEY;
  delete process.env.ROETO_CLIENT_ID;
  delete process.env.ROETO_CLIENT_SECRET;
  crm.mode = "ok";
}

function installFetch() {
  global.fetch = async (url, opts) => {
    crm.calls.push({ url: String(url), opts });
    if (crm.mode === "hang") return new Promise(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    const target = String(url);
    if (target.includes("/oauth/token")) {
      return new Response(
        JSON.stringify({ access_token: "placeholder-token", expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    const id = decodeURIComponent(target.split("/").pop());
    if (isIsraeliId(id)) {
      return new Response(
        JSON.stringify({ phone: CUSTOMER_PHONE, name: "בדיקה" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("not found", { status: 404 });
  };
}

function request({ method, path, body, localAddress, headers, timeoutMs }) {
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        localAddress,
        headers: {
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`no response within ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let port;
function requestOtp(id, { localAddress = "127.0.0.1", xForwardedFor, timeoutMs = 5000 } = {}) {
  return request({
    method: "POST",
    path: "/api/auth/request-otp",
    body: { id_number: id },
    localAddress,
    timeoutMs,
    headers: xForwardedFor ? { "X-Forwarded-For": xForwardedFor } : {},
  });
}

function snap() {
  return { crm: crm.calls.length, sms: smsLog.length, inserts: idInserts.length };
}

function assertNoNewSideEffects(before, id) {
  const inserted = idInserts.slice(before.inserts);
  assert.equal(crm.calls.length, before.crm, "CRM was called for a refused login");
  assert.equal(smsLog.length, before.sms, "SMS was sent for a refused login");
  assert.equal(inserted.includes(id), false, `attempt map recorded ${id} before refusing`);
  assert.equal(mapHas(id), false, `attempt map still holds ${id} after refusing`);
}

async function waitUntil(predicate, message, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(message);
}

test.describe("client login rate limit", { concurrency: 1 }, () => {
  test.before(async () => {
    installFetch();
    useApiKeyMode();
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    port = await freePort();
    process.env.PORT = String(port);

    const origSetInterval = global.setInterval;
    global.setInterval = (fn, ms, ...args) => {
      intervals.push({ fn, ms });
      const handle = origSetInterval(fn, ms, ...args);
      if (handle && typeof handle.unref === "function") handle.unref();
      return handle;
    };
    require("../index.js");
    global.setInterval = origSetInterval;

    await new Promise((resolve, reject) => {
      const started = process.hrtime.bigint();
      const probe = () => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.end();
          resolve();
        });
        socket.on("error", () => {
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
          if (elapsedMs > 5000) reject(new Error("server did not listen"));
          else setTimeout(probe, 20);
        });
      };
      probe();
    });

    for (const handle of process._getActiveHandles()) {
      if (handle && handle.constructor && handle.constructor.name === "Server" && handle.unref) {
        handle.unref();
      }
    }
  });

  test.beforeEach(() => {
    useApiKeyMode();
    expireWindow();
  });

  test.after(() => {
    for (const handle of process._getActiveHandles()) {
      if (!handle || !handle.constructor) continue;
      const name = handle.constructor.name;
      if (name === "Server" && typeof handle.unref === "function") handle.unref();
      if ((name === "Socket" || name === "TCP") && (handle.localPort === port || handle.remotePort === port)) {
        if (typeof handle.destroy === "function") handle.destroy();
      }
    }
  });

  test("fourth code for one national ID does not call the CRM or send SMS", async () => {
    const id = nextId();
    const source = "127.0.0.1";
    for (let i = 0; i < PER_ID_MAX; i++) {
      const res = await requestOtp(id, { localAddress: source });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json && res.json.ok, true);
    }
    const before = snap();
    const blocked = await requestOtp(id, { localAddress: source });
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(crm.calls.length, before.crm, "CRM was called after the per-ID cap");
    assert.equal(smsLog.length, before.sms, "SMS was sent after the per-ID cap");
  });

  test("distinct IDs from one source stop at the per-source ceiling before CRM, SMS, or map insert", async () => {
    const source = "127.0.0.2";
    for (let i = 0; i < PER_SOURCE_MAX; i++) {
      const id = nextId();
      const res = await requestOtp(id, { localAddress: source });
      assert.equal(res.status, 200, res.text);
      assert.equal(mapHas(id), true);
    }
    const id = nextId();
    const before = snap();
    const blocked = await requestOtp(id, { localAddress: source });
    assert.equal(blocked.status, 429, blocked.text);
    assertNoNewSideEffects(before, id);
  });

  test("X-Forwarded-For does not raise the per-source ceiling", async () => {
    const source = "127.0.0.3";
    for (let i = 0; i < PER_SOURCE_MAX; i++) {
      const res = await requestOtp(nextId(), {
        localAddress: source,
        xForwardedFor: `198.51.100.${i + 1}`,
      });
      assert.equal(res.status, 200, res.text);
    }
    const id = nextId();
    const before = snap();
    const blocked = await requestOtp(id, {
      localAddress: source,
      xForwardedFor: "198.51.100.200",
    });
    assert.equal(blocked.status, 429, blocked.text);
    assertNoNewSideEffects(before, id);
  });

  test("concurrent requests from one source cannot pass the per-source ceiling", async () => {
    const source = "127.0.0.4";
    const ids = Array.from({ length: PER_SOURCE_MAX + 12 }, () => nextId());
    const before = snap();
    const results = await Promise.all(ids.map((id) => requestOtp(id, { localAddress: source })));
    const accepted = results.filter((res) => res.status === 200);
    const refused = [];
    results.forEach((res, index) => {
      if (res.status !== 200) refused.push({ id: ids[index], res });
    });
    assert.equal(accepted.length, PER_SOURCE_MAX, `accepted ${accepted.length}: ${results.map((r) => r.status).join(",")}`);
    assert.equal(refused.length, ids.length - PER_SOURCE_MAX);
    assert.equal(crm.calls.length - before.crm, PER_SOURCE_MAX, "CRM calls exceeded the per-source ceiling");
    assert.equal(smsLog.length - before.sms, PER_SOURCE_MAX, "SMS sends exceeded the per-source ceiling");
    for (const { id, res } of refused) {
      assert.equal(res.status, 429, res.text);
      assert.equal(idInserts.includes(id), false, `attempt map recorded refused id ${id}`);
      assert.equal(mapHas(id), false);
    }
  });

  test("a global ceiling applies across distinct source addresses", async () => {
    const ids = Array.from({ length: GLOBAL_MAX + 1 }, () => nextId());
    const results = [];
    for (let i = 0; i < ids.length; i++) {
      results.push(await requestOtp(ids[i], { localAddress: `127.0.0.${10 + i}` }));
    }
    const accepted = results.filter((res) => res.status === 200);
    assert.equal(accepted.length, GLOBAL_MAX, `accepted ${accepted.length}`);
    const blocked = results[results.length - 1];
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(idInserts.includes(ids[ids.length - 1]), false);
    assert.equal(mapHas(ids[ids.length - 1]), false);
  });

  test("cleanup timer drops attempt-map keys after the window and the budget resets", async () => {
    const source = "127.0.0.5";
    const ids = [];
    for (let i = 0; i < PER_SOURCE_MAX; i++) {
      const id = nextId();
      ids.push(id);
      const res = await requestOtp(id, { localAddress: source });
      assert.equal(res.status, 200, res.text);
      assert.equal(mapHas(id), true, `id ${id} was not stored`);
    }
    assert.ok(intervals.length >= 1, "startup cleanup timer was not registered");
    clock += WINDOW_MS + CLEANUP_MS + 1;
    for (const timer of intervals) timer.fn();
    for (const id of ids) {
      assert.equal(mapHas(id), false, `attempt key ${id} survived the window`);
    }
    const again = nextId();
    const res = await requestOtp(again, { localAddress: source });
    assert.equal(res.status, 200, res.text);
  });

  test("an invalid national ID is refused before CRM, SMS, or an attempt-map insert", async () => {
    const before = snap();
    const res = await requestOtp("123456789", { localAddress: "127.0.0.6" });
    assert.equal(res.status, 400, res.text);
    assert.equal(isIsraeliId("123456789"), false);
    assertNoNewSideEffects(before, "123456789");
  });

  test("login responds when the CRM client lookup never returns", async () => {
    crm.mode = "hang";
    const id = nextId();
    const before = snap();
    const started = process.hrtime.bigint();
    let res;
    try {
      res = await requestOtp(id, {
        localAddress: "127.0.0.7",
        timeoutMs: CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS,
      });
    } catch (err) {
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      assert.fail(
        `login stayed open for ${Math.round(elapsed)}ms (${err.message}); CRM calls so far ${crm.calls.length - before.crm}`
      );
    }
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsed < CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS, `login took ${Math.round(elapsed)}ms`);
    // The reply is the same for every valid ID and does not wait for the CRM.
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json, { ok: true });
    await waitUntil(() => crm.calls.length > before.crm, "request never reached the CRM lookup");
  });

  test("login responds when the CRM token request never returns", async () => {
    process.env.ROETO_CLIENT_ID = PLACEHOLDER_CLIENT_ID;
    process.env.ROETO_CLIENT_SECRET = PLACEHOLDER_CLIENT_SECRET;
    delete process.env.ROETO_API_KEY;
    crm.mode = "hang";
    const id = nextId();
    const before = snap();
    const started = process.hrtime.bigint();
    let res;
    try {
      res = await requestOtp(id, {
        localAddress: "127.0.0.8",
        timeoutMs: CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS,
      });
    } catch (err) {
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      assert.fail(
        `login stayed open for ${Math.round(elapsed)}ms waiting on the token request (${err.message}); CRM calls ${crm.calls.length - before.crm} urls ${crm.calls.slice(before.crm).map((call) => call.url).join(",")}`
      );
    }
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsed < CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS, `login took ${Math.round(elapsed)}ms`);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json, { ok: true });
    await waitUntil(() => crm.calls.length > before.crm, "request never reached the CRM token endpoint");
    const last = crm.calls[crm.calls.length - 1];
    assert.match(last.url, /\/oauth\/token$/);
  });

  test("authenticated client data responds when its CRM lookup never returns", async () => {
    const id = nextId();
    const sent = await requestOtp(id, { localAddress: "127.0.0.9" });
    assert.equal(sent.status, 200, sent.text);
    const sms = smsLog[smsLog.length - 1] || "";
    const code = (sms.match(/פורטל: (\d{6})/) || [])[1];
    assert.ok(code, "OTP was not sent");
    const verified = await request({
      method: "POST",
      path: "/api/auth/verify-otp",
      body: { id_number: id, otp: code },
      localAddress: "127.0.0.9",
      timeoutMs: 5000,
    });
    assert.equal(verified.status, 200, verified.text);
    const token = verified.json && verified.json.token;
    assert.equal(typeof token, "string");

    crm.mode = "hang";
    const before = snap();
    const started = process.hrtime.bigint();
    let res;
    try {
      res = await request({
        method: "GET",
        path: "/api/client/data",
        localAddress: "127.0.0.9",
        timeoutMs: CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS,
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      assert.fail(
        `client data stayed open for ${Math.round(elapsed)}ms (${err.message}); CRM calls ${crm.calls.length - before.crm}`
      );
    }
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(crm.calls.length > before.crm, "client data never reached the CRM");
    assert.ok(elapsed < CRM_TIMEOUT_MS + CRM_TIMEOUT_SLACK_MS, `client data took ${Math.round(elapsed)}ms`);
    assert.equal(typeof res.status, "number");
  });
});
