"use strict";

/**
 * Portal one-time-code login must stop accepting guesses after a few misses.
 *
 * These tests exercise POST /api/auth/request-otp, POST /api/auth/verify-otp,
 * and GET /api/client/data on the real server. The CRM stand-in follows
 * fetchRoetoClient / getRoetoAccessToken: OAuth2 client-credentials token,
 * then GET /api/clients/{id} with that bearer token. It is not a live Roeto
 * or Twilio service.
 *
 * Spec while a fix is absent:
 *   A live code must stop working after MAX_MISSES wrong verifications for
 *   that national ID, including when each guess uses a different spelling
 *   that normalizes to the same ID. The original code must not open a
 *   session or return the customer file. A parallel burst of wrong guesses
 *   larger than MAX_MISSES must do the same before any later correct guess.
 *
 * MAX_MISSES is the most wrong checks allowed against one live code.
 * Issuing a new code stays separately limited (OTP_MAX_TRIES on request-otp).
 *
 * Not covered here: a constant-time compare (no shared second verifier),
 * and a per-source-IP counter distinct from the per-ID counter. Every
 * request in this file comes from one local client, so an IP counter alone
 * is not what these tests require; they require the normalized national ID.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");

const MAX_MISSES = 5;
const REPO = path.join(__dirname, "..");

const IDS = {
  happy: "000000018",
  limited: "000000026",
  parallel: "000000034",
  other: "000000042",
  sends: "000000059",
};

function customer(id, phone, marker) {
  return {
    phone,
    name: "לקוח בדיקה",
    policies: [{ policy_number: "P-" + marker, type: "pension", company: "Example Insurer" }],
    documents: [{ id: "D-" + marker, name: "policy.pdf" }],
    summary: { balance: 1000 },
    crmAccount: marker,
  };
}

function equivalentId(id, i) {
  if (i === 0) return id.replace(/^0+/, "") || "0";
  const at = (i % (id.length - 1)) + 1;
  return id.slice(0, at) + "-".repeat(i) + id.slice(at);
}

function wrongCode(i) {
  // genOTP() is 100000..999999, so these never match a real code.
  return String(i).padStart(6, "0");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const n = probe.address().port;
      probe.close((err) => (err ? reject(err) : resolve(n)));
    });
  });
}

function startCrm(customers) {
  const issued = new Set();
  const seen = { tokenPosts: 0, clientGets: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (params.get("grant_type") !== "client_credentials" || !params.get("client_id") || !params.get("client_secret")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        seen.tokenPosts += 1;
        const access = "placeholder-roeto-access";
        issued.add(access);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: access, expires_in: 3600 }));
      });
      return;
    }
    const match = url.pathname.match(/^\/api\/clients\/([^/]+)$/);
    if (req.method === "GET" && match) {
      const id = decodeURIComponent(match[1]);
      seen.clientGets.push(id);
      const auth = req.headers.authorization || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!issued.has(token)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const row = customers.get(id);
      if (!row) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(row));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, seen });
    });
  });
}

function request(port, method, urlPath, { body, token } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function fileExposed(data) {
  if (!data || typeof data !== "object") return false;
  const policies = Array.isArray(data.policies) && data.policies.length > 0;
  const documents = Array.isArray(data.documents) && data.documents.length > 0;
  const raw = data._raw && typeof data._raw === "object" && Object.prototype.hasOwnProperty.call(data._raw, "crmAccount");
  return policies && documents && raw;
}

async function assertNoSession(port, verifyRes) {
  const body = verifyRes.body || {};
  if (body.token) {
    const file = await request(port, "GET", "/api/client/data", { token: body.token });
    if (fileExposed(file.body && file.body.data)) {
      assert.fail("verify-otp issued a portal session and GET /api/client/data returned policies, documents, and the raw CRM record");
    }
    assert.fail("verify-otp issued a portal session");
  }
  assert.notEqual(body.ok, true);
  assert.ok(verifyRes.status === 401 || verifyRes.status === 429, "wrong or spent code must be rejected");
}

test("one-time code guesses", async (t) => {
  const customers = new Map([
    [IDS.happy, customer(IDS.happy, "0501000001", "crm-happy")],
    [IDS.limited, customer(IDS.limited, "0501000002", "crm-limited")],
    [IDS.parallel, customer(IDS.parallel, "0501000003", "crm-parallel")],
    [IDS.other, customer(IDS.other, "0501000004", "crm-other")],
    [IDS.sends, customer(IDS.sends, "0501000005", "crm-sends")],
  ]);
  const crm = await startCrm(customers);
  const port = await freePort();
  let logs = "";
  const child = spawn(process.execPath, ["index.js"], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      ROETO_API_URL: `http://127.0.0.1:${crm.port}`,
      ROETO_CLIENT_ID: "placeholder-client-id",
      ROETO_CLIENT_SECRET: "placeholder-client-secret",
      ROETO_TOKEN_PATH: "/oauth/token",
      ROETO_CLIENT_PATH: "/api/clients/{id}",
      OTP_EXPIRY_MINUTES: "10",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => {
    logs += c.toString();
  });
  child.stderr.on("data", (c) => {
    logs += c.toString();
  });

  t.after(async () => {
    if (!child.killed) child.kill("SIGTERM");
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
    await new Promise((resolve) => crm.server.close(resolve));
  });

  const healthDeadline = Date.now() + 8000;
  let healthy = false;
  while (Date.now() < healthDeadline) {
    try {
      const health = await request(port, "GET", "/health");
      if (health.status === 200) {
        healthy = true;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(healthy, true);

  async function issuedCode(localPhone) {
    const digits = String(localPhone).replace(/\D/g, "");
    const to = digits.startsWith("972") ? "+" + digits : "+972" + digits.replace(/^0/, "");
    const deadline = Date.now() + 5000;
    const needle = `[SMS-DEV] To: ${to} |`;
    while (Date.now() < deadline) {
      const line = logs.split("\n").filter((l) => l.includes(needle)).pop();
      if (line) {
        const m = line.match(/קוד כניסה לפורטל: (\d{6})/);
        if (m) return m[1];
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("server did not issue a code");
  }

  async function requestOtp(idNumber) {
    return request(port, "POST", "/api/auth/request-otp", { body: { id_number: idNumber } });
  }

  async function verifyOtp(idNumber, otp) {
    return request(port, "POST", "/api/auth/verify-otp", { body: { id_number: idNumber, otp } });
  }

  await t.test("first correct code returns the customer file", async () => {
    const sent = await requestOtp(IDS.happy);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.ok, true);
    // The CRM lookup runs after the uniform reply, so wait for the code first.
    const otp = await issuedCode("0501000001");
    assert.ok(crm.seen.tokenPosts >= 1);
    assert.ok(crm.seen.clientGets.includes(IDS.happy));
    assert.match(otp, /^[1-9]\d{5}$/);
    const verified = await verifyOtp(IDS.happy, otp);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.ok, true);
    assert.equal(typeof verified.body.token, "string");
    const file = await request(port, "GET", "/api/client/data", { token: verified.body.token });
    assert.equal(file.status, 200);
    assert.equal(file.body.ok, true);
    assert.equal(file.body.data.policies.length, 1);
    assert.equal(file.body.data.policies[0].policy_number, "P-crm-happy");
    assert.equal(file.body.data.documents.length, 1);
    assert.equal(file.body.data.documents[0].id, "D-crm-happy");
    assert.equal(file.body.data._raw.crmAccount, "crm-happy");
    assert.equal(file.body.data._raw.phone, "0501000001");
  });

  await t.test("wrong guesses past the limit reject the issued code", async () => {
    const sent = await requestOtp(IDS.limited);
    assert.equal(sent.status, 200, "code was not issued for the victim id");
    const otp = await issuedCode("0501000002");
    for (let i = 0; i < MAX_MISSES; i++) {
      const miss = await verifyOtp(equivalentId(IDS.limited, i), wrongCode(i));
      if (miss.body && miss.body.token) {
        assert.fail("a wrong code opened a session");
      }
      assert.notEqual(miss.body && miss.body.ok, true);
    }
    const guessed = await verifyOtp(equivalentId(IDS.limited, MAX_MISSES), otp);
    await assertNoSession(port, guessed);
  });

  await t.test("a parallel burst of wrong guesses invalidates the issued code", async () => {
    const sent = await requestOtp(IDS.parallel);
    assert.equal(sent.status, 200);
    const otp = await issuedCode("0501000003");
    const burst = await Promise.all(
      Array.from({ length: MAX_MISSES + 15 }, (_, i) =>
        verifyOtp(equivalentId(IDS.parallel, i), wrongCode(100 + i))
      )
    );
    for (const miss of burst) {
      if (miss.body && miss.body.token) assert.fail("a wrong code opened a session");
    }
    const guessed = await verifyOtp(IDS.parallel, otp);
    await assertNoSession(port, guessed);
  });

  await t.test("misses for one id leave another id's code usable", async () => {
    const sentOther = await requestOtp(IDS.other);
    assert.equal(sentOther.status, 200);
    const otpOther = await issuedCode("0501000004");
    const sent = await requestOtp(IDS.sends);
    assert.equal(sent.status, 200);
    const otp = await issuedCode("0501000005");
    for (let i = 0; i < MAX_MISSES; i++) {
      const miss = await verifyOtp(equivalentId(IDS.other, i), wrongCode(i));
      if (miss.body && miss.body.token) assert.fail("a wrong code opened a session");
    }
    const verified = await verifyOtp(IDS.sends, otp);
    assert.equal(verified.status, 200);
    assert.equal(verified.body && verified.body.ok, true);
    const file = await request(port, "GET", "/api/client/data", { token: verified.body.token });
    assert.equal(file.body.data._raw.crmAccount, "crm-sends");
    const locked = await verifyOtp(equivalentId(IDS.other, MAX_MISSES), otpOther);
    await assertNoSession(port, locked);
  });

  await t.test("request-otp still stops after three sends for one id", async () => {
    const id = "000000067";
    customers.set(id, customer(id, "0501000006", "crm-sends-2"));
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const res = await requestOtp(id);
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
    assert.equal(statuses[3], 429);
  });
});
