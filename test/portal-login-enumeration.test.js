"use strict";

// Spec for POST /api/auth/request-otp and POST /api/auth/verify-otp.
// These tests fail while a checksum-valid national ID is enough for an
// unauthenticated caller to learn whether the CRM has that client, or to
// read any digits of the phone on file. They pass when every well-formed
// ID gets the same success body with no phone digits, the text is sent
// only for a client the CRM actually returned with a phone, and verify-otp
// uses one failure body for every wrong code. A run of wrong codes longer
// than a short per-id lock, and the next code request after that run, must
// also stay the same for an id the CRM has a phone for, an id it returns
// with no phone, and an id it does not have. Only the id with a phone gets
// the lockout alert text.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PHONE = "0587654321";
const CUSTOMER_NAME = "Enum Target";
const API_KEY = "placeholder-roeto-api-key";
const CLIENT_ID = "placeholder-roeto-client-id";
const CLIENT_SECRET = "placeholder-roeto-client-secret";
const ACCESS_TOKEN = "placeholder-access-token";
const CUSTOMER_E164 = "+972587654321";

function checksumOk(id) {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(id[i]) * (i % 2 === 0 ? 1 : 2);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

function validIds(count) {
  const ids = [];
  for (let n = 10000000; ids.length < count; n++) {
    const id = String(n).padStart(9, "0");
    if (checksumOk(id)) ids.push(id);
  }
  return ids;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Speaks the CRM calls implemented in fetchRoetoClient / getRoetoAccessToken:
// API key: GET /api/clients/{id} with Authorization Bearer <API key>.
// OAuth: POST /oauth/token (client_credentials), then the same GET with the
// access token. 404 means no client. Any other non-2xx is an error.
function startCrm(mode, knownId, noPhoneId) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url.split("?")[0];
    if (mode === "oauth" && req.method === "POST" && url === "/oauth/token") {
      const form = new URLSearchParams(body);
      const ok = form.get("grant_type") === "client_credentials"
        && form.get("client_id") === CLIENT_ID
        && form.get("client_secret") === CLIENT_SECRET;
      requests.push({ method: "POST", url, authOk: ok, status: ok ? 200 : 401 });
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(ok ? JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }) : "{}");
      return;
    }
    if (req.method === "GET" && url.startsWith("/api/clients/")) {
      const expected = mode === "oauth" ? `Bearer ${ACCESS_TOKEN}` : `Bearer ${API_KEY}`;
      const authOk = req.headers.authorization === expected;
      const id = decodeURIComponent(url.slice("/api/clients/".length));
      let status = 401;
      let payload = {};
      if (authOk && id === knownId) {
        status = 200;
        payload = { phone: PHONE, name: CUSTOMER_NAME };
      } else if (authOk && id === noPhoneId) {
        status = 200;
        payload = { name: "No Phone Client" };
      } else if (authOk) {
        status = 404;
        payload = { error: "not found" };
      }
      requests.push({ method: "GET", url, authOk, status });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    requests.push({ method: req.method, url, authOk: false, status: 404 });
    res.writeHead(404);
    res.end();
  });
  return { server, requests };
}

function startPortal(port, crmPort, mode) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: String(port),
    ROETO_API_URL: `http://127.0.0.1:${crmPort}`,
  };
  if (mode === "oauth") {
    env.ROETO_CLIENT_ID = CLIENT_ID;
    env.ROETO_CLIENT_SECRET = CLIENT_SECRET;
  } else {
    env.ROETO_API_KEY = API_KEY;
  }
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
  };
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return await pred();
}

async function post(port, pathname, body, form) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
    },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { _raw: text }; }
  return { status: res.status, body: parsed, text };
}

function smsDestinations(log) {
  return [...log.matchAll(/\[SMS-DEV\] To: (\+\d+)/g)].map((m) => m[1]);
}

function issuedCode(log) {
  const re = new RegExp(`\\[SMS-DEV\\] To: \\${CUSTOMER_E164} \\|[^\\n]*?(\\d{6})`, "g");
  const matches = [...log.matchAll(re)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

function leaksPhoneOrName(payload) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  return raw.includes(PHONE)
    || raw.includes(CUSTOMER_E164)
    || raw.includes("-****")
    || raw.includes(CUSTOMER_NAME)
    || raw.includes("לא נמצא");
}

async function collectViolations(port, readLog, requests, knownId, unknownId, noPhoneId) {
  const failures = [];
  const known = await post(port, "/api/auth/request-otp", { id_number: knownId });
  await waitFor(() => readLog().includes(CUSTOMER_E164), 1000);
  const unknown = await post(port, "/api/auth/request-otp", { id_number: unknownId });
  const noPhone = await post(port, "/api/auth/request-otp", { id_number: noPhoneId });
  const unknownForm = await post(port, "/api/auth/request-otp", { id_number: unknownId }, true);
  await delay(200);

  const sawKnown = requests.some((r) => r.method === "GET" && r.url === `/api/clients/${knownId}` && r.authOk && r.status === 200);
  const sawUnknown = requests.some((r) => r.method === "GET" && r.url === `/api/clients/${unknownId}` && r.authOk && r.status === 404);
  const sawNoPhone = requests.some((r) => r.method === "GET" && r.url === `/api/clients/${noPhoneId}` && r.authOk && r.status === 200);
  if (!sawKnown || !sawUnknown || !sawNoPhone) {
    failures.push(`CRM lookup did not see the submitted ids: ${JSON.stringify(requests)}`);
  }

  const describe = (r) => `${r.status} ${JSON.stringify(r.body)}`;
  if (known.status !== unknown.status || JSON.stringify(known.body) !== JSON.stringify(unknown.body)
    || known.status !== noPhone.status || JSON.stringify(known.body) !== JSON.stringify(noPhone.body)
    || known.status !== unknownForm.status || JSON.stringify(known.body) !== JSON.stringify(unknownForm.body)) {
    failures.push(
      `request-otp distinguished clients: known ${describe(known)}; missing ${describe(unknown)}; ` +
      `no-phone ${describe(noPhone)}; form ${describe(unknownForm)}`
    );
  }
  for (const [label, res] of [["known", known], ["missing", unknown], ["no-phone", noPhone]]) {
    if (res.status !== 200 || !res.body || res.body.ok !== true) {
      failures.push(`request-otp for ${label} was not a success body`);
    }
    if (leaksPhoneOrName(res.body) || leaksPhoneOrName(res.text)) {
      failures.push(`request-otp for ${label} included a phone digit, a phone mask, the customer name, or a not-found error`);
    }
  }

  const dests = smsDestinations(readLog());
  if (dests.some((d) => d !== CUSTOMER_E164)) {
    failures.push(`SMS went somewhere other than the phone on the CRM record (${dests.join(", ")})`);
  }
  if (!dests.includes(CUSTOMER_E164)) {
    failures.push("no SMS to the phone on the CRM record");
  }

  const wrong = "000000";
  const knownWrong = await post(port, "/api/auth/verify-otp", { id_number: knownId, otp: wrong });
  const unknownWrong = await post(port, "/api/auth/verify-otp", { id_number: unknownId, otp: wrong });
  if (knownWrong.status !== unknownWrong.status || JSON.stringify(knownWrong.body) !== JSON.stringify(unknownWrong.body)) {
    failures.push(`verify-otp distinguished clients: known ${describe(knownWrong)}; missing ${describe(unknownWrong)}`);
  }
  for (const [label, res] of [["known", knownWrong], ["missing", unknownWrong]]) {
    if (res.body && res.body.ok === true) failures.push(`verify-otp accepted a wrong code for ${label}`);
    if (leaksPhoneOrName(res.body)) failures.push(`verify-otp failure for ${label} leaked client details`);
  }

  const code = issuedCode(readLog());
  if (!code) {
    failures.push("could not observe an SMS code for the CRM phone");
  } else {
    const unknownReal = await post(port, "/api/auth/verify-otp", { id_number: unknownId, otp: code });
    if (unknownReal.body && unknownReal.body.ok === true) {
      failures.push("verify-otp accepted the customer's code for an id the CRM does not have");
    }
    if (JSON.stringify(unknownReal.body) !== JSON.stringify(knownWrong.body) || unknownReal.status !== knownWrong.status) {
      failures.push(`verify-otp for a missing id differed from a wrong code: ${describe(unknownReal)} vs ${describe(knownWrong)}`);
    }
    const authed = await post(port, "/api/auth/verify-otp", { id_number: knownId, otp: code });
    if (authed.status !== 200 || !authed.body || authed.body.ok !== true || typeof authed.body.token !== "string" || authed.body.token.length < 16) {
      failures.push("the code sent to the CRM phone did not sign that client in");
    }
    if (leaksPhoneOrName({ ...authed.body, token: undefined, name: undefined })) {
      failures.push("verify-otp success included a phone digit or a phone mask");
    }
  }

  const badId = `${knownId.slice(0, 8)}${knownId[8] === "0" ? "1" : "0"}`;
  const bad = await post(port, "/api/auth/request-otp", { id_number: badId });
  if (bad.status !== 400 || !bad.body || bad.body.ok !== false) {
    failures.push(`a checksum-invalid id was not rejected (${describe(bad)})`);
  }
  if (requests.some((r) => r.url === `/api/clients/${badId}`)) {
    failures.push("a checksum-invalid id was sent to the CRM");
  }

  return failures;
}

async function boot(mode, knownId, noPhoneId) {
  const crm = startCrm(mode, knownId, noPhoneId);
  const crmPort = await listen(crm.server);
  const appPort = await freePort();
  const portal = startPortal(appPort, crmPort, mode);
  const up = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, 20000);
  if (!up) {
    const detail = `${portal.stderr()}\n${portal.stdout()}`;
    portal.child.kill("SIGKILL");
    crm.server.close();
    throw new Error(`portal did not start\n${detail}`);
  }
  return { crm, portal, appPort };
}

async function shutdown(started) {
  if (!started) return;
  const { crm, portal } = started;
  if (portal && portal.child && portal.child.exitCode === null) {
    portal.child.kill("SIGTERM");
    await waitFor(() => portal.child.exitCode !== null, 2000);
    if (portal.child.exitCode === null) portal.child.kill("SIGKILL");
  }
  if (crm && crm.server.listening) {
    await new Promise((resolve) => crm.server.close(resolve));
  }
}

const [knownId, unknownId, noPhoneId] = validIds(3);

// Long enough to pass a short per-id lock. Equality is the assertion, not a
// particular status on a particular try.
const WRONG_GUESSES = 12;

test("repeated wrong codes do not reveal which national ids belong to clients", { timeout: 30000 }, async () => {
  let started;
  try {
    started = await boot("apiKey", knownId, noPhoneId);
    const { appPort, portal, crm } = started;
    const ids = [
      ["client", knownId],
      ["unknown", unknownId],
      ["no-phone", noPhoneId],
    ];
    const failures = [];
    const describe = (res) => `${res.status} ${JSON.stringify(res.body)}`;

    const opened = [];
    for (const [label, id] of ids) {
      opened.push([label, await post(appPort, "/api/auth/request-otp", { id_number: id })]);
    }
    for (const [label, res] of opened.slice(1)) {
      if (res.status !== opened[0][1].status || JSON.stringify(res.body) !== JSON.stringify(opened[0][1].body)) {
        failures.push(`request-otp distinguished ${opened[0][0]} (${describe(opened[0][1])}) from ${label} (${describe(res)})`);
      }
    }

    const ready = await waitFor(() => {
      const sawClient = crm.requests.some((r) => r.method === "GET" && r.url === `/api/clients/${knownId}` && r.status === 200);
      const sawUnknown = crm.requests.some((r) => r.method === "GET" && r.url === `/api/clients/${unknownId}` && r.status === 404);
      const sawNoPhone = crm.requests.some((r) => r.method === "GET" && r.url === `/api/clients/${noPhoneId}` && r.status === 200);
      return sawClient && sawUnknown && sawNoPhone && portal.stdout().includes(CUSTOMER_E164);
    }, 3000);
    if (!ready) {
      assert.fail(`CRM lookup or login text did not finish\n${portal.stderr()}\n${portal.stdout()}`);
    }

    const wrong = "000000";
    for (let n = 0; n < WRONG_GUESSES; n++) {
      const round = [];
      for (const [label, id] of ids) {
        round.push([label, await post(appPort, "/api/auth/verify-otp", { id_number: id, otp: wrong })]);
      }
      for (const [label, res] of round.slice(1)) {
        if (res.status !== round[0][1].status || JSON.stringify(res.body) !== JSON.stringify(round[0][1].body)) {
          failures.push(
            `verify-otp guess ${n + 1} distinguished ${round[0][0]} (${describe(round[0][1])}) from ${label} (${describe(res)})`
          );
        }
      }
    }

    const again = [];
    for (const [label, id] of ids) {
      again.push([label, await post(appPort, "/api/auth/request-otp", { id_number: id })]);
    }
    for (const [label, res] of again.slice(1)) {
      if (res.status !== again[0][1].status || JSON.stringify(res.body) !== JSON.stringify(again[0][1].body)) {
        failures.push(
          `a later code request distinguished ${again[0][0]} (${describe(again[0][1])}) from ${label} (${describe(res)})`
        );
      }
    }

    const dests = smsDestinations(portal.stdout());
    if (dests.some((d) => d !== CUSTOMER_E164)) {
      failures.push(`a text was sent to a number that is not the phone on the client record (${dests.join(", ")})`);
    }
    const lockAlerts = [...portal.stdout().matchAll(/\[SMS-DEV\] To: (\+\d+) \| [^\d\n]*$/gm)].map((m) => m[1]);
    if (lockAlerts.join(", ") !== CUSTOMER_E164) {
      failures.push(`expected one lockout alert to the client phone, got [${lockAlerts.join(", ")}]`);
    }

    assert.deepEqual(failures, []);
  } finally {
    await shutdown(started);
  }
});

for (const mode of ["apiKey", "oauth"]) {
  test(`unauthenticated portal login does not reveal CRM clients (${mode})`, { timeout: 30000 }, async () => {
    let started;
    try {
      started = await boot(mode, knownId, noPhoneId);
      const failures = await collectViolations(
        started.appPort,
        started.portal.stdout,
        started.crm.requests,
        knownId,
        unknownId,
        noPhoneId,
      );
      assert.deepEqual(failures, []);
    } finally {
      await shutdown(started);
    }
  });
}
