"use strict";

/**
 * Spec for client-login SMS. These tests fail while a CRM miss is treated as
 * demo mode and a login code is texted to the shared fallback phone.
 *
 * Contract:
 * - If ROETO_API_URL is set, a lookup that returns no client (OAuth 404,
 *   API-key 404, or no CRM credentials) responds 404 and does not send SMS.
 *   A code is sent only to the phone on the CRM record returned by that same
 *   lookup. A second lookup must not choose the destination or the session name.
 * - If ROETO_API_URL is unset, a billable text is sent only when
 *   OTP_DEMO_MODE=true and NODE_ENV is not "production". Otherwise the
 *   request is rejected and no text is sent.
 *
 * Run: node --test test/client-login-otp.test.js
 */

const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PRELOAD = path.join(__dirname, "support", "twilio-capture.js");
const ACCOUNT_SID = "AC00000000000000000000000000000000";
const FROM_NUMBER = "+15550001111";
const ACCESS_TOKEN = "crm-test-access-token";
const API_KEY = "test-roeto-api-key";
const CLIENT_ID = "test-roeto-client-id";
const CLIENT_SECRET = "test-roeto-client-secret";
const DEMO_PHONE = "0500000099";
const DEMO_E164 = "+972500000099";
const BUILTIN_DEMO_E164 = "+972501234567";
const MESSAGES_URI =
  "https://api.twilio.com/2010-04-01/Accounts/" + ACCOUNT_SID + "/Messages.json";

let serial = 81000000;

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

function nextId() {
  for (let i = 0; i < 20; i++) {
    const base = String(serial++).padStart(8, "0");
    for (let check = 0; check <= 9; check++) {
      const id = base + String(check);
      if (isIsraeliId(id)) return id;
    }
  }
  throw new Error("could not build a checksum-valid id");
}

function phoneE164(local) {
  const d = String(local).replace(/\D/g, "");
  if (d.startsWith("972")) return "+" + d;
  if (d.startsWith("0")) return "+972" + d.slice(1);
  return "+972" + d;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    server.on("error", reject);
  });
}

function createCrm() {
  const scripts = new Map();
  const seen = [];
  let tokenBehavior = "allow";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const grantOk = params.get("grant_type") === "client_credentials";
      const hasClient = Boolean(params.get("client_id") && params.get("client_secret"));
      seen.push({ kind: "token", grantOk, hasClient, denied: tokenBehavior === "deny" });
      if (tokenBehavior === "deny" || !grantOk || !hasClient) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("token denied");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }));
      return;
    }

    const match = url.pathname.match(/^\/api\/clients\/([^/]+)$/);
    if (req.method === "GET" && match) {
      const id = decodeURIComponent(match[1]);
      const auth = req.headers.authorization || "";
      let authKind = "other";
      if (auth === "Bearer " + ACCESS_TOKEN) authKind = "oauth-access-token";
      else if (auth === "Bearer " + API_KEY) authKind = "api-key";
      const queue = scripts.get(id) || [];
      const step = queue.length ? queue.shift() : { status: 404 };
      seen.push({ kind: "client", id, authKind, status: step.status });
      if (step.status === 200) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(step.json || {}));
        return;
      }
      res.writeHead(step.status || 404, { "content-type": "text/plain" });
      res.end(step.text || "");
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no such crm route");
  });

  return {
    server,
    script(id, steps) {
      scripts.set(id, steps.map((step) => Object.assign({}, step)));
    },
    setTokenBehavior(mode) {
      tokenBehavior = mode;
    },
    seen() {
      return seen.slice();
    },
    clientLookups(id) {
      return seen.filter((entry) => entry.kind === "client" && entry.id === id);
    },
  };
}

async function postJson(base, pathname, body) {
  const res = await fetch(base + pathname, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  // request-otp answers the same way for every valid ID before the CRM lookup
  // runs, so give the lookup and any text time to finish before checking them.
  if (pathname === "/api/auth/request-otp") await new Promise((resolve) => setTimeout(resolve, 400));
  return { status: res.status, body: parsed };
}

function readSms(sink) {
  const text = fs.readFileSync(sink, "utf8").trim();
  if (!text) return [];
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function clearSms(sink) {
  fs.writeFileSync(sink, "");
}

function codeFrom(message) {
  const body = message && message.data && message.data.Body;
  const match = String(body || "").match(/\b(\d{6})\b/);
  return match ? match[1] : null;
}

function describeSms(messages) {
  return messages.map((message) => ({
    method: message.method,
    uri: message.uri,
    to: message.data && message.data.To,
    from: message.data && message.data.From,
    hasLoginCode: Boolean(codeFrom(message)),
  }));
}

async function loginAttempts(base, id, sent) {
  const attempts = [];
  for (const message of sent) {
    const code = codeFrom(message);
    let loginAccepted = false;
    let sessionName = null;
    if (code) {
      const verified = await postJson(base, "/api/auth/verify-otp", { id_number: id, otp: code });
      loginAccepted = Boolean(verified.body && verified.body.ok === true && verified.body.token);
      sessionName = verified.body && verified.body.name;
    }
    attempts.push({
      method: message.method,
      uri: message.uri,
      to: message.data && message.data.To,
      from: message.data && message.data.From,
      loginAccepted,
      sessionName,
    });
  }
  return attempts;
}

function startApp(port, sink, env) {
  const childEnv = {
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || "",
    LANG: process.env.LANG || "C",
    PORT: String(port),
    OTP_SMS_SINK: sink,
    TWILIO_ACCOUNT_SID: ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: "test-twilio-auth-token",
    TWILIO_FROM_NUMBER: FROM_NUMBER,
    // Every request here comes from 127.0.0.1; the per-source and global
    // request limits are tested in request-otp-rate-limit.test.js.
    OTP_MAX_PER_SOURCE: "1000",
    OTP_MAX_GLOBAL: "1000",
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) continue;
    childEnv[key] = String(value);
  }
  const child = spawn(process.execPath, ["--require", PRELOAD, path.join(ROOT, "index.js")], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (buf) => {
    logs += buf.toString();
  });
  child.stderr.on("data", (buf) => {
    logs += buf.toString();
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start\n" + logs)), 10000);
    const check = () => {
      if (logs.includes("Server running on port")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", check);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("server exited " + code + "\n" + logs));
    });
  });
  return { child, ready, logs: () => logs };
}

async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function boot(crmUrl, env) {
  const sink = path.join(os.tmpdir(), "otp-sms-" + process.pid + "-" + Math.random().toString(16).slice(2) + ".log");
  fs.writeFileSync(sink, "");
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const app = startApp(port, sink, Object.assign({ ROETO_API_URL: crmUrl }, env));
  await app.ready;
  return {
    base: "http://127.0.0.1:" + port,
    sink,
    stop: () => stopApp(app.child),
    logs: app.logs,
  };
}

describe("client login SMS", { concurrency: 1 }, () => {
  const crm = createCrm();
  let crmUrl;

  before(async () => {
    const port = await listen(crm.server);
    crmUrl = "http://127.0.0.1:" + port;
  });

  after(async () => {
    await new Promise((resolve) => crm.server.close(() => resolve()));
  });

  describe("OAuth CRM, API key unset, Twilio connected, test phone set", () => {
    let app;
    const env = {
      ROETO_CLIENT_ID: CLIENT_ID,
      ROETO_CLIENT_SECRET: CLIENT_SECRET,
      DEV_TEST_PHONE: DEMO_PHONE,
      NODE_ENV: "production",
    };

    before(async () => {
      app = await boot(crmUrl, env);
    });
    after(async () => {
      await app.stop();
    });

    test("unknown id does not text the fallback phone or accept that login code", async () => {
      const id = nextId();
      const clientPhone = "0500000077";
      crm.script(id, [
        { status: 404 },
        { status: 200, json: { phone: clientPhone, name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      const sent = readSms(app.sink);
      const attempts = await loginAttempts(app.base, id, sent);
      const lookups = crm.clientLookups(id);
      assert.equal(lookups[0] && lookups[0].authKind, "oauth-access-token");
      assert.equal(lookups[0] && lookups[0].status, 404);
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, attempts },
        { httpStatus: 200, ok: true, attempts: [] }
      );
    });

    test("a dashed unknown id is normalized and still does not send", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 404 },
        { status: 200, json: { phone: "0500000066", name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const dashed = id.slice(0, 3) + "-" + id.slice(3);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: dashed });
      const attempts = await loginAttempts(app.base, id, readSms(app.sink));
      assert.equal(crm.clientLookups(id).length >= 1, true);
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, attempts },
        { httpStatus: 200, ok: true, attempts: [] }
      );
    });

    test("new ids do not each get their own texts when the CRM has no client", async () => {
      clearSms(app.sink);
      const ids = [nextId(), nextId(), nextId(), nextId()];
      const statuses = [];
      for (const id of ids) {
        crm.script(id, [
          { status: 404 },
          { status: 200, json: { phone: "0500000055", name: "Should Not Be Used" } },
        ]);
        const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
        statuses.push(res.status);
        assert.equal(crm.clientLookups(id)[0] && crm.clientLookups(id)[0].status, 404);
      }
      const sms = describeSms(readSms(app.sink));
      assert.deepEqual(
        { statuses, texts: sms.length, destinations: sms.map((message) => message.to) },
        { statuses: [200, 200, 200, 200], texts: 0, destinations: [] }
      );
    });

    test("repeating one unknown id never sends, and the fourth try is limited", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 404 },
        { status: 404 },
        { status: 404 },
        { status: 404 },
      ]);
      clearSms(app.sink);
      const statuses = [];
      for (let i = 0; i < 4; i++) {
        const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
        statuses.push(res.status);
      }
      assert.deepEqual(
        { statuses, texts: describeSms(readSms(app.sink)).length },
        { statuses: [200, 200, 200, 429], texts: 0 }
      );
    });

    test("a CRM record is texted only at the phone from that same lookup", async () => {
      const id = nextId();
      const phone = "0500000011";
      crm.script(id, [
        { status: 200, json: { phone, name: "Client A", mobile: "0500000022" } },
        { status: 200, json: { phone: "0500000022", name: "Client B" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      const sent = readSms(app.sink);
      const attempts = await loginAttempts(app.base, id, sent);
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].method, "post");
      assert.equal(attempts[0].uri, MESSAGES_URI);
      assert.equal(attempts[0].to, phoneE164(phone));
      assert.equal(attempts[0].from, FROM_NUMBER);
      assert.notEqual(attempts[0].to, DEMO_E164);
      assert.equal(attempts[0].loginAccepted, true);
      assert.equal(attempts[0].sessionName, "Client A");
      const code = codeFrom(sent[0]);
      assert.equal(JSON.stringify(res.body).includes(code), false);
    });

    test("a CRM record with no phone does not fall back to the demo phone", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 200, json: { name: "No Phone" } },
        { status: 200, json: { phone: DEMO_PHONE, name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      // Same reply as for a real client; the check is that nothing was sent.
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
      assert.deepEqual(describeSms(readSms(app.sink)), []);
    });

    test("a CRM error does not send a demo text", async () => {
      const id = nextId();
      crm.script(id, [{ status: 503, text: "unavailable" }]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      // Same reply as for a real client; the check is that nothing was sent.
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
      assert.deepEqual(describeSms(readSms(app.sink)), []);
    });

    test("a checksum-invalid id is refused before any CRM lookup or text", async () => {
      const before = crm.seen().length;
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: "123456789" });
      assert.equal(res.status, 400);
      assert.equal(res.body.ok, false);
      assert.equal(crm.seen().length, before);
      assert.deepEqual(describeSms(readSms(app.sink)), []);
    });
  });

  describe("OAuth CRM and Twilio connected, test phone unset", () => {
    let app;

    before(async () => {
      app = await boot(crmUrl, {
        ROETO_CLIENT_ID: CLIENT_ID,
        ROETO_CLIENT_SECRET: CLIENT_SECRET,
        NODE_ENV: "production",
      });
    });
    after(async () => {
      await app.stop();
    });

    test("unknown id does not text the built-in default phone", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 404 },
        { status: 200, json: { phone: "0500000044", name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      const attempts = await loginAttempts(app.base, id, readSms(app.sink));
      assert.equal(crm.clientLookups(id)[0] && crm.clientLookups(id)[0].authKind, "oauth-access-token");
      for (const attempt of attempts) assert.notEqual(attempt.to, BUILTIN_DEMO_E164);
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, attempts },
        { httpStatus: 200, ok: true, attempts: [] }
      );
    });
  });

  describe("API-key CRM, Twilio connected", () => {
    let app;

    before(async () => {
      app = await boot(crmUrl, {
        ROETO_API_KEY: API_KEY,
        DEV_TEST_PHONE: DEMO_PHONE,
        NODE_ENV: "production",
      });
    });
    after(async () => {
      await app.stop();
    });

    test("unknown id under API-key mode does not send", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 404 },
        { status: 200, json: { phone: "0500000033", name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      assert.equal(crm.clientLookups(id)[0] && crm.clientLookups(id)[0].authKind, "api-key");
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, attempts: await loginAttempts(app.base, id, readSms(app.sink)) },
        { httpStatus: 200, ok: true, attempts: [] }
      );
    });

    test("API-key hit texts the phone from that same lookup", async () => {
      const id = nextId();
      const phone = "0500000012";
      crm.script(id, [
        { status: 200, json: { phone, name: "Key Client" } },
        { status: 200, json: { phone: DEMO_PHONE, name: "Other" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      const attempts = await loginAttempts(app.base, id, readSms(app.sink));
      assert.equal(res.status, 200);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].to, phoneE164(phone));
      assert.equal(attempts[0].uri, MESSAGES_URI);
      assert.equal(attempts[0].loginAccepted, true);
      assert.equal(attempts[0].sessionName, "Key Client");
    });
  });

  describe("OAuth and API key both set", () => {
    let app;

    before(async () => {
      app = await boot(crmUrl, {
        ROETO_CLIENT_ID: CLIENT_ID,
        ROETO_CLIENT_SECRET: CLIENT_SECRET,
        ROETO_API_KEY: API_KEY,
        DEV_TEST_PHONE: DEMO_PHONE,
        NODE_ENV: "production",
      });
    });
    after(async () => {
      await app.stop();
    });

    test("unknown id is not found when both CRM auth modes are configured", async () => {
      const id = nextId();
      crm.script(id, [
        { status: 404 },
        { status: 200, json: { phone: DEMO_PHONE, name: "Should Not Be Used" } },
      ]);
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      assert.equal(crm.clientLookups(id)[0] && crm.clientLookups(id)[0].authKind, "oauth-access-token");
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, sms: describeSms(readSms(app.sink)) },
        { httpStatus: 200, ok: true, sms: [] }
      );
    });
  });

  describe("CRM base URL set, no client credentials and no API key", () => {
    let app;

    before(async () => {
      app = await boot(crmUrl, { DEV_TEST_PHONE: DEMO_PHONE, NODE_ENV: "production" });
    });
    after(async () => {
      await app.stop();
    });

    test("a configured base URL with no credentials does not send a demo text", async () => {
      const id = nextId();
      const before = crm.seen().length;
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      assert.equal(crm.seen().length, before);
      assert.deepEqual(
        { httpStatus: res.status, ok: res.body.ok, sms: describeSms(readSms(app.sink)) },
        { httpStatus: 200, ok: true, sms: [] }
      );
    });
  });

  describe("OAuth token endpoint rejects the client", () => {
    let app;
    let localCrm;

    before(async () => {
      localCrm = createCrm();
      localCrm.setTokenBehavior("deny");
      const port = await listen(localCrm.server);
      app = await boot("http://127.0.0.1:" + port, {
        ROETO_CLIENT_ID: CLIENT_ID,
        ROETO_CLIENT_SECRET: CLIENT_SECRET,
        DEV_TEST_PHONE: DEMO_PHONE,
        NODE_ENV: "production",
      });
    });
    after(async () => {
      await app.stop();
      await new Promise((resolve) => localCrm.server.close(() => resolve()));
    });

    test("a failed token request does not send a demo text", async () => {
      const id = nextId();
      clearSms(app.sink);
      const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
      assert.equal(localCrm.seen().some((entry) => entry.kind === "token" && entry.denied), true);
      // Same reply as for a real client; the check is that nothing was sent.
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
      assert.deepEqual(describeSms(readSms(app.sink)), []);
    });
  });

  describe("CRM base URL unset", () => {
    test("Twilio stays idle unless demo mode is explicitly enabled", async () => {
      const app = await boot("", {
        ROETO_API_URL: "",
        DEV_TEST_PHONE: DEMO_PHONE,
        NODE_ENV: "development",
      });
      try {
        clearSms(app.sink);
        const id = nextId();
        const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
        assert.deepEqual(
          { httpStatus: res.status, ok: res.body.ok, sms: describeSms(readSms(app.sink)) },
          { httpStatus: 200, ok: true, sms: [] }
        );
      } finally {
        await app.stop();
      }
    });

    test("explicit demo mode outside production texts only the test phone", async () => {
      const app = await boot("", {
        ROETO_API_URL: "",
        DEV_TEST_PHONE: DEMO_PHONE,
        OTP_DEMO_MODE: "true",
        NODE_ENV: "development",
      });
      try {
        clearSms(app.sink);
        const id = nextId();
        const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
        const attempts = await loginAttempts(app.base, id, readSms(app.sink));
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].method, "post");
        assert.equal(attempts[0].uri, MESSAGES_URI);
        assert.equal(attempts[0].to, DEMO_E164);
        assert.equal(attempts[0].from, FROM_NUMBER);
        assert.equal(attempts[0].loginAccepted, true);
      } finally {
        await app.stop();
      }
    });

    test("demo mode cannot send texts when NODE_ENV is production", async () => {
      const app = await boot("", {
        ROETO_API_URL: "",
        DEV_TEST_PHONE: DEMO_PHONE,
        OTP_DEMO_MODE: "true",
        NODE_ENV: "production",
      });
      try {
        clearSms(app.sink);
        const id = nextId();
        const res = await postJson(app.base, "/api/auth/request-otp", { id_number: id });
        assert.deepEqual(
          { httpStatus: res.status, ok: res.body.ok, sms: describeSms(readSms(app.sink)) },
          { httpStatus: 200, ok: true, sms: [] }
        );
      } finally {
        await app.stop();
      }
    });
  });
});
