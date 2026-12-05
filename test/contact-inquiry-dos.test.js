"use strict";

/**
 * Spec for the public contact-form inquiry store (POST /api/contact).
 *
 * These tests fail while every submission is appended to one JSON file that
 * is read, parsed, and rewritten on the request thread, with no cap and no
 * per-address limit. They pass once a fix does all of the following:
 *
 *   - Persist at most MAX_FIELD_CHARS characters of each caller-supplied
 *     field (name, phone, email, topic, message). A longer value is rejected
 *     or truncated before it is written. A message of exactly MAX_FIELD_CHARS
 *     characters is still accepted and stored whole, so the form keeps working.
 *   - Retain at most MAX_LEADS inquiries in total. Further public posts must
 *     not leave an additional record anywhere under data/.
 *   - Accept at most MAX_ACCEPTED_PER_ADDRESS submissions per socket address
 *     per rolling minute, and answer the rest with HTTP 429 without storing
 *     them. The address is the TCP peer (req.ip while trust proxy is false),
 *     not X-Forwarded-For or any other caller-controlled header. A second
 *     peer still has its own budget.
 *   - Keep the rest of this process responsive while a contact post runs.
 *     /health, the client portal, and the chat webhook must answer within
 *     STALL_BUDGET_MS even when the inquiry store is already tens of megabytes.
 *
 * Both JSON and URL-encoded bodies hit the same handler and are covered.
 * GET /api/inquiries is admin-only and is used here only to read the store;
 * it is not an untrusted write path.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const INQUIRIES = path.join(DATA_DIR, "inquiries.json");

const MAX_FIELD_CHARS = 4000;
const MAX_LEADS = 50;
const MAX_ACCEPTED_PER_ADDRESS = 8;
const STALL_BUDGET_MS = 100;
const ADMIN_TOKEN = "inquiry-test-admin";

let tail = Promise.resolve();

function serial(name, fn, timeout = 30000) {
  test(name, { timeout }, async () => {
    const run = tail.then(fn);
    tail = run.then(
      () => {},
      () => {}
    );
    await run;
  });
}

function resetData() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

function dataBlob() {
  if (!fs.existsSync(DATA_DIR)) return "";
  let out = "";
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) out += fs.readFileSync(p);
    }
  };
  walk(DATA_DIR);
  return out;
}

function request({ port, method, path: urlPath, body, headers, localAddress }) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(body);
    const start = process.hrtime.bigint();
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        localAddress: localAddress || "127.0.0.1",
        headers: {
          ...(data
            ? { "Content-Type": "application/json", "Content-Length": data.length }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode,
            ms: Number(process.hrtime.bigint() - start) / 1e6,
            raw,
            json,
          });
        });
      }
    );
    req.setTimeout(8000, () => {
      req.destroy(new Error(`timeout ${method} ${urlPath}`));
    });
    req.on("error", reject);
    if (data) req.end(data);
    else req.end();
  });
}

async function startServer() {
  resetData();
  const port = 22000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
      NODE_ENV: "test",
      ANTHROPIC_API_KEY: "",
      DATABASE_URL: "",
      OFEK_ADMIN_TOKEN: ADMIN_TOKEN,
      TWILIO_ACCOUNT_SID: "",
      TWILIO_AUTH_TOKEN: "",
      TWILIO_FROM_NUMBER: "",
      ROETO_API_URL: "",
      ROETO_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => {
    log += d;
  });
  child.stderr.on("data", (d) => {
    log += d;
  });
  const deadline = Date.now() + 8000;
  let up = false;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      const res = await request({ port, method: "GET", path: "/health" });
      if (res.status === 200) {
        up = true;
        break;
      }
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!up) {
    child.kill("SIGKILL");
    throw new Error(`server did not start on ${port}\n${log}`);
  }
  return {
    port,
    log: () => log,
    async stop() {
      if (child.exitCode != null) return;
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
      resetData();
    },
  };
}

function postContact(port, fields, { localAddress, headers, contentType } = {}) {
  if (contentType === "urlencoded") {
    const body = new URLSearchParams(
      Object.fromEntries(
        Object.entries(fields).filter(([, v]) => v != null)
      )
    ).toString();
    return request({
      port,
      method: "POST",
      path: "/api/contact",
      body,
      localAddress,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        ...headers,
      },
    });
  }
  const body = JSON.stringify(fields);
  return request({
    port,
    method: "POST",
    path: "/api/contact",
    body,
    localAddress,
    headers,
  });
}

function listInquiries(port) {
  return request({
    port,
    method: "GET",
    path: "/api/inquiries",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
}

function repeat(unit, chars) {
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

serial("a normal contact submission is stored and acknowledged", async () => {
  const srv = await startServer();
  try {
    const message = "אשמח לשיחת היכרות לגבי קרן השתלמות";
    const res = await postContact(srv.port, {
      name: "דנה לוי",
      phone: "0501234567",
      email: "dana@example.com",
      topic: "hishtalmut",
      message,
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.json && res.json.ok, true);
    const listed = await listInquiries(srv.port);
    assert.equal(listed.status, 200, listed.raw);
    assert.ok(Array.isArray(listed.json));
    assert.ok(
      listed.json.some((row) => row && row.message === message && row.phone === "0501234567"),
      "a short inquiry must round-trip through the store"
    );
  } finally {
    await srv.stop();
  }
});

serial("a message of exactly the field cap is stored whole", async () => {
  const srv = await startServer();
  try {
    const message = repeat("ש", MAX_FIELD_CHARS);
    const res = await postContact(srv.port, {
      name: "דנה לוי",
      phone: "0501234567",
      message,
    });
    assert.equal(res.status, 200, res.raw);
    const listed = await listInquiries(srv.port);
    assert.equal(listed.status, 200, listed.raw);
    assert.ok(
      listed.json.some((row) => row && row.message === message),
      `a ${MAX_FIELD_CHARS}-character message must be kept in full`
    );
  } finally {
    await srv.stop();
  }
});

serial("caller fields larger than the cap are not stored (json and urlencoded)", async () => {
  const srv = await startServer();
  try {
    const cases = [
      { field: "name", contentType: "json", extra: { phone: "0501234567" } },
      { field: "phone", contentType: "json", extra: { name: "דנה לוי" } },
      { field: "email", contentType: "json", extra: { name: "דנה לוי", phone: "0501234567" } },
      { field: "topic", contentType: "json", extra: { name: "דנה לוי", phone: "0501234567" } },
      { field: "message", contentType: "json", extra: { name: "דנה לוי", phone: "0501234567" } },
      { field: "message", contentType: "urlencoded", extra: { name: "דנה לוי", phone: "0501234567" } },
    ];
    for (const item of cases) {
      const bulky = repeat(`~${item.field}~`, 20000);
      const forbidden = bulky.slice(0, MAX_FIELD_CHARS + 1);
      const fields = { ...item.extra, [item.field]: bulky };
      const res = await postContact(srv.port, fields, { contentType: item.contentType });
      const blob = dataBlob();
      const listed = await listInquiries(srv.port);
      const visible = `${blob}\n${listed.raw}`;
      assert.ok(
        !visible.includes(forbidden),
        `${item.contentType} field ${item.field} was stored past ${MAX_FIELD_CHARS} characters (HTTP ${res.status})`
      );
      if (listed.json && Array.isArray(listed.json)) {
        for (const row of listed.json) {
          for (const key of ["name", "phone", "email", "topic", "message"]) {
            if (row && typeof row[key] === "string") {
              assert.ok(
                row[key].length <= MAX_FIELD_CHARS,
                `stored ${key} length ${row[key].length} exceeds ${MAX_FIELD_CHARS}`
              );
            }
          }
        }
      }
    }
  } finally {
    await srv.stop();
  }
});

serial("one json body cannot park an oversized value in every stored field at once", async () => {
  const srv = await startServer();
  try {
    const fields = {
      name: repeat("N", 12000),
      phone: repeat("5", 12000),
      email: repeat("e", 12000),
      topic: repeat("t", 12000),
      message: repeat("m", 12000),
    };
    const res = await postContact(srv.port, fields);
    assert.ok(res.status < 500, `contact handler crashed: ${res.status} ${res.raw}`);
    const listed = await listInquiries(srv.port);
    const visible = `${dataBlob()}\n${listed.raw}`;
    for (const [key, value] of Object.entries(fields)) {
      assert.ok(
        !visible.includes(value.slice(0, MAX_FIELD_CHARS + 1)),
        `${key} from a combined oversized body was stored past the cap`
      );
    }
  } finally {
    await srv.stop();
  }
});

serial("the retained inquiry set has a hard cap across distinct client addresses", async () => {
  const srv = await startServer();
  try {
    const phones = [];
    let accepted = 0;
    const attempts = MAX_LEADS + 10;
    for (let i = 1; i <= attempts; i++) {
      const phone = `050${String(i).padStart(7, "0")}`;
      phones.push(phone);
      const res = await postContact(
        srv.port,
        { name: "דנה לוי", phone, message: `פנייה ${i}` },
        { localAddress: `127.0.0.${i}` }
      );
      if (res.status === 200 && res.json && res.json.ok === true) accepted += 1;
    }
    const listed = await listInquiries(srv.port);
    assert.equal(listed.status, 200, listed.raw);
    assert.ok(Array.isArray(listed.json), "admin inquiry list must stay a JSON array");
    const blob = dataBlob();
    const persisted = phones.filter((phone) => blob.includes(phone) || listed.raw.includes(phone));
    assert.ok(
      accepted >= MAX_LEADS - 5,
      `distinct addresses were rejected too early (${accepted} accepted of ${attempts}); the cap must be on stored leads, not a global rate limit`
    );
    assert.ok(
      listed.json.length <= MAX_LEADS,
      `admin list has ${listed.json.length} inquiries; the store must retain at most ${MAX_LEADS}`
    );
    assert.ok(
      persisted.length <= MAX_LEADS,
      `data/ still holds ${persisted.length} submitted phone numbers; extra leads were written past the cap`
    );
  } finally {
    await srv.stop();
  }
});

serial("a single address is rate limited and a forged forwarding header does not reset it", async () => {
  const srv = await startServer();
  try {
    const burst = MAX_ACCEPTED_PER_ADDRESS + 4;
    const phones = [];
    let accepted = 0;
    let limited = 0;
    for (let i = 0; i < burst; i++) {
      const phone = `051${String(i).padStart(7, "0")}`;
      phones.push(phone);
      const res = await postContact(
        srv.port,
        { name: "דנה לוי", phone, message: "הצפה" },
        { localAddress: "127.0.0.1" }
      );
      if (res.status === 200 && res.json && res.json.ok === true) accepted += 1;
      if (res.status === 429) limited += 1;
    }
    assert.ok(
      accepted <= MAX_ACCEPTED_PER_ADDRESS,
      `one address stored ${accepted} inquiries in one burst; limit is ${MAX_ACCEPTED_PER_ADDRESS}`
    );
    assert.ok(
      limited >= 1,
      "further posts from the same address must be rejected with HTTP 429"
    );
    const blobAfterBurst = dataBlob();
    const storedFromBurst = phones.filter((phone) => blobAfterBurst.includes(phone));
    assert.ok(
      storedFromBurst.length <= MAX_ACCEPTED_PER_ADDRESS,
      `rate-limited posts were still written (${storedFromBurst.length})`
    );

    const otherPhone = "0520000001";
    const other = await postContact(
      srv.port,
      { name: "דנה לוי", phone: otherPhone, message: "כתובת אחרת" },
      { localAddress: "127.0.0.2" }
    );
    assert.equal(other.status, 200, other.raw);
    assert.equal(other.json && other.json.ok, true);
    assert.ok(
      dataBlob().includes(otherPhone),
      "a different client address must keep its own rate-limit budget"
    );

    const spoofPhone = "0530000001";
    const beforeSpoof = dataBlob();
    const spoof = await postContact(
      srv.port,
      { name: "דנה לוי", phone: spoofPhone, message: "כותרת מזויפת" },
      {
        localAddress: "127.0.0.1",
        headers: { "X-Forwarded-For": "203.0.113.50", "X-Real-IP": "203.0.113.51" },
      }
    );
    const afterSpoof = dataBlob();
    assert.equal(
      spoof.status,
      429,
      "X-Forwarded-For must not open a new budget for an address that is already limited"
    );
    assert.equal(
      afterSpoof,
      beforeSpoof,
      "a rejected post must not write the inquiry store, including when X-Forwarded-For is set"
    );
    assert.ok(!afterSpoof.includes(spoofPhone), "spoofed post was written to the inquiry store");
  } finally {
    await srv.stop();
  }
});

serial("a contact write does not stall the portal, the site, or the chat agent", async () => {
  const srv = await startServer();
  try {
    const message = "X".repeat(20000);
    const record = JSON.stringify({
      name: "N",
      phone: "0500000000",
      message,
      id: 1,
      date: "2020-01-01T00:00:00.000Z",
    });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const fd = fs.openSync(INQUIRIES, "w");
    fs.writeSync(fd, "[");
    let size = 1;
    const target = 64 * 1024 * 1024;
    let n = 0;
    while (size < target) {
      const chunk = (n === 0 ? "" : ",") + record;
      fs.writeSync(fd, chunk);
      size += Buffer.byteLength(chunk);
      n += 1;
    }
    fs.writeSync(fd, "]");
    fs.closeSync(fd);

    const contactP = postContact(srv.port, {
      name: "דנה לוי",
      phone: "0501234567",
      message: "בדיקה בזמן עומס",
    });
    await new Promise((r) => setTimeout(r, 30));
    const probes = await Promise.all([
      request({ port: srv.port, method: "GET", path: "/health" }),
      request({ port: srv.port, method: "GET", path: "/portal.html" }),
      request({ port: srv.port, method: "GET", path: "/mia.html" }),
      request({ port: srv.port, method: "GET", path: "/api/client/data" }),
      request({ port: srv.port, method: "GET", path: "/" }),
      request({
        port: srv.port,
        method: "POST",
        path: "/webhook",
        body: JSON.stringify({ message: "ping" }),
      }),
    ]);
    const contact = await contactP;
    assert.ok(contact.status < 500, `contact write failed closed: ${contact.status} ${contact.raw}`);
    const names = ["/health", "/portal.html", "/mia.html", "/api/client/data", "/", "/webhook"];
    const expect = {
      "/health": 200,
      "/portal.html": 200,
      "/mia.html": 200,
      "/api/client/data": 401,
      "/webhook": 200,
    };
    probes.forEach((probe, i) => {
      const route = names[i];
      assert.ok(
        probe.ms < STALL_BUDGET_MS,
        `${route} took ${Math.round(probe.ms)}ms while a contact submission rewrote the inquiry file; budget is ${STALL_BUDGET_MS}ms`
      );
      if (route === "/") {
        assert.ok(probe.status === 200 || probe.status === 503, `GET / returned ${probe.status}`);
      } else {
        assert.equal(probe.status, expect[route], `${route} returned ${probe.status}`);
      }
    });
  } finally {
    await srv.stop();
  }
});
