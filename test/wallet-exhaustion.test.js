"use strict";

/**
 * Wallet exhaustion on Mia's public chat.
 *
 * POST /webhook (and POST /webhook/whatsapp, which calls the same reply
 * engine) must not turn an unauthenticated burst into one paid model
 * request per message. These limits are the spec a fix has to meet.
 * Counts are enforced before the provider is contacted:
 *
 *   - 3 model calls per client socket address per 60 seconds
 *   - 5 model calls per process per 60 seconds
 *   - 5 model calls per process per UTC day
 *
 * The client address is the TCP peer. A caller-supplied X-Forwarded-For
 * header must not reset the per-address budget. A request the limit
 * refuses must not be sent to the provider and must not be stored into
 * the conversation the next allowed call bills for.
 *
 * Over-limit POST /webhook responses are HTTP 429. WhatsApp keeps Meta's
 * ack behavior, but the provider still must not be called past the cap.
 *
 * Ofek's research, report, and agent routes are not covered here. They
 * require Authorization: Bearer OFEK_ADMIN_TOKEN (ofek/routes.js).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn } = require("node:child_process");
const path = require("node:path");

const PER_IP_PER_MINUTE = 3;
const GLOBAL_PER_MINUTE = 5;
const GLOBAL_PER_DAY = 5;
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const PROVIDER_REPLY = "בדיקה";
const ROOT = path.join(__dirname, "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function requestJson(port, requestPath, { method = "POST", body = null, localAddress = "127.0.0.1", headers = {} } = {}) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method,
        localAddress,
        headers: {
          ...(payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function postJson(port, requestPath, body, options) {
  return requestJson(port, requestPath, { method: "POST", body, ...options });
}

function startProvider() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      if (req.method === "POST" && req.url === "/v1/messages") {
        calls.push({
          body,
          hasApiKey: Boolean(req.headers["x-api-key"]),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_test",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: PROVIDER_REPLY }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        calls,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function startApp(providerOrigin) {
  const port = await freePort();
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.WHATSAPP_APP_SECRET;
  delete env.WHATSAPP_TOKEN;
  delete env.WHATSAPP_PHONE_NUMBER_ID;
  delete env.WHATSAPP_VERIFY_TOKEN;
  env.PORT = String(port);
  env.ANTHROPIC_API_KEY = PLACEHOLDER_KEY;
  env.ANTHROPIC_BASE_URL = providerOrigin;
  env.MIA_MODEL = "claude-opus-4-8";

  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk.toString();
  });

  const deadline = Date.now() + 8000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      const res = await requestJson(port, "/health", { method: "GET" });
      if (res.status === 200) {
        healthy = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!healthy) {
    child.kill("SIGKILL");
    throw new Error(`server did not become healthy:\n${logs}`);
  }

  return {
    port,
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
    },
  };
}

async function withStack(fn) {
  const provider = await startProvider();
  const app = await startApp(provider.origin);
  try {
    await fn({ port: app.port, calls: provider.calls });
  } finally {
    await app.stop();
    await provider.close();
  }
}

function assertBilledCall(call, message) {
  assert.equal(call.body && call.body.model, "claude-opus-4-8");
  assert.equal(call.body.max_tokens, 1024);
  assert.equal(call.hasApiKey, true);
  const last = call.body.messages[call.body.messages.length - 1];
  assert.equal(last.role, "user");
  assert.equal(last.content, message);
}

async function settle(calls) {
  let last = -1;
  let stableFor = 0;
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (calls.length === last) stableFor += 40;
    else {
      last = calls.length;
      stableFor = 0;
    }
    if (stableFor >= 400 && Date.now() - start > 150) return;
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("one unauthenticated message is billed once at the configured model and output cap", async () => {
  await withStack(async ({ port, calls }) => {
    const res = await postJson(port, "/webhook", { message: "שלום מהלקוח", sessionId: "one" });
    assert.equal(res.status, 200);
    assert.equal(res.json.reply, PROVIDER_REPLY);
    assert.equal(calls.length, 1);
    assertBilledCall(calls[0], "שלום מהלקוח");
  });
});

test("a burst from one address stops at the per-address budget before the provider", async () => {
  await withStack(async ({ port, calls }) => {
    const responses = [];
    for (let i = 0; i < PER_IP_PER_MINUTE + 3; i++) {
      responses.push(
        await postJson(port, "/webhook", {
          message: `burst-${i}`,
          sessionId: `burst-${i}`,
        })
      );
    }
    const allowed = responses.slice(0, PER_IP_PER_MINUTE);
    const refused = responses.slice(PER_IP_PER_MINUTE);
    for (const res of allowed) {
      assert.equal(res.status, 200);
      assert.equal(res.json.reply, PROVIDER_REPLY);
    }
    for (const res of refused) assert.equal(res.status, 429);
    assert.equal(calls.length, PER_IP_PER_MINUTE);
    allowed.forEach((res, i) => assertBilledCall(calls[i], `burst-${i}`));
    const billed = JSON.stringify(calls.map((call) => call.body));
    assert.equal(billed.includes("burst-3"), false);
    assert.equal(billed.includes("burst-4"), false);
    assert.equal(billed.includes("burst-5"), false);
  });
});

test("parallel requests cannot slip past the per-address budget", async () => {
  await withStack(async ({ port, calls }) => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postJson(port, "/webhook", { message: `parallel-${i}`, sessionId: `p-${i}` })
      )
    );
    assert.equal(calls.length, PER_IP_PER_MINUTE);
    assert.equal(responses.filter((res) => res.status === 200).length, PER_IP_PER_MINUTE);
    assert.equal(responses.filter((res) => res.status === 429).length, 10 - PER_IP_PER_MINUTE);
    const billed = JSON.stringify(calls.map((call) => call.body));
    for (const res of responses.filter((item) => item.status === 429)) {
      const sent = `parallel-${responses.indexOf(res)}`;
      assert.equal(billed.includes(sent), false);
    }
  });
});

test("a forged forwarding header does not grant another address budget", async () => {
  await withStack(async ({ port, calls }) => {
    const responses = [];
    for (let i = 0; i < 6; i++) {
      responses.push(
        await postJson(
          port,
          "/webhook",
          { message: `spoof-${i}`, sessionId: `spoof-${i}` },
          { headers: { "x-forwarded-for": `203.0.113.${i + 1}` } }
        )
      );
    }
    assert.equal(calls.length, PER_IP_PER_MINUTE);
    assert.equal(responses.filter((res) => res.status === 429).length, 6 - PER_IP_PER_MINUTE);
    const billed = JSON.stringify(calls.map((call) => call.body));
    for (let i = PER_IP_PER_MINUTE; i < 6; i++) assert.equal(billed.includes(`spoof-${i}`), false);
  });
});

test("two addresses together stop at the process-wide budget", async () => {
  await withStack(async ({ port, calls }) => {
    const first = ["127.0.0.1", "127.0.0.2"].flatMap((address) =>
      Array.from({ length: PER_IP_PER_MINUTE }, (_, i) => ({ address, i }))
    );
    const responses = await Promise.all(
      first.map(({ address, i }) =>
        postJson(
          port,
          "/webhook",
          { message: `addr-${address}-${i}`, sessionId: `addr-${address}-${i}` },
          { localAddress: address }
        )
      )
    );
    assert.equal(calls.length, GLOBAL_PER_MINUTE);
    assert.equal(calls.length, GLOBAL_PER_DAY);
    assert.equal(responses.filter((res) => res.status === 200).length, GLOBAL_PER_MINUTE);
    assert.equal(responses.filter((res) => res.status === 429).length, first.length - GLOBAL_PER_MINUTE);

    const extra = await postJson(
      port,
      "/webhook",
      { message: "third-address", sessionId: "third-address" },
      { localAddress: "127.0.0.3" }
    );
    assert.equal(extra.status, 429);
    assert.equal(calls.length, GLOBAL_PER_DAY);
    const billed = JSON.stringify(calls.map((call) => call.body));
    assert.equal(billed.includes("third-address"), false);
    for (const address of ["127.0.0.1", "127.0.0.2"]) {
      const fromAddress = calls.filter((call) =>
        JSON.stringify(call.body).includes(`addr-${address}-`)
      );
      assert.ok(fromAddress.length <= PER_IP_PER_MINUTE);
    }
  });
});

test("a refused webhook message is not prepended to a later billed conversation", async () => {
  await withStack(async ({ port, calls }) => {
    for (let i = 0; i < PER_IP_PER_MINUTE; i++) {
      const res = await postJson(
        port,
        "/webhook",
        { message: `kept-${i}`, sessionId: "shared-session" },
        { localAddress: "127.0.0.1" }
      );
      assert.equal(res.status, 200);
    }
    const refused = await postJson(
      port,
      "/webhook",
      { message: "must-not-be-stored", sessionId: "shared-session" },
      { localAddress: "127.0.0.1" }
    );
    assert.equal(refused.status, 429);

    const later = await postJson(
      port,
      "/webhook",
      { message: "next-customer", sessionId: "shared-session" },
      { localAddress: "127.0.0.2" }
    );
    assert.equal(later.status, 200);
    const lastCall = calls[calls.length - 1];
    const transcript = JSON.stringify(lastCall.body.messages);
    assert.equal(transcript.includes("must-not-be-stored"), false);
    assert.equal(transcript.includes("next-customer"), true);
  });
});

test("unsigned WhatsApp deliveries share the same per-address model budget", async () => {
  await withStack(async ({ port, calls }) => {
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        postJson(port, "/webhook/whatsapp", {
          entry: [
            {
              changes: [
                {
                  value: {
                    messages: [
                      {
                        from: "15550001111",
                        id: `wamid.TEST${i}`,
                        type: "text",
                        text: { body: `wa-${i}` },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        })
      )
    );
    for (const res of responses) assert.equal(res.status, 200);
    await settle(calls);
    assert.equal(calls.length, PER_IP_PER_MINUTE);
    const billed = JSON.stringify(calls.map((call) => call.body));
    let billedMessages = 0;
    for (let i = 0; i < 6; i++) if (billed.includes(`wa-${i}`)) billedMessages += 1;
    assert.equal(billedMessages, PER_IP_PER_MINUTE);
    for (const call of calls) {
      assert.equal(call.body.model, "claude-opus-4-8");
      assert.equal(call.body.max_tokens, 1024);
      assert.equal(call.hasApiKey, true);
    }
  });
});

test("a missing chat message never reaches the provider", async () => {
  await withStack(async ({ port, calls }) => {
    const res = await postJson(port, "/webhook", { sessionId: "empty" });
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });
});
