"use strict";

/**
 * Spec for the WhatsApp webhook signature check.
 *
 * These tests fail while an unset or empty WHATSAPP_APP_SECRET lets an
 * unsigned POST /webhook/whatsapp choose the recipient and send a reply
 * with the deployment's Graph API credentials. They pass once a missing
 * secret disables that webhook and every post is rejected unless
 * X-Hub-Signature-256 matches the raw body that names the recipient.
 *
 * The GET verification handshake is not covered: it never sends a message.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const { createStore } = require("../store");

delete process.env.ANTHROPIC_API_KEY;
delete process.env.DATABASE_URL;

const outbound = [];
global.fetch = async (url, options = {}) => {
  outbound.push({
    url: String(url),
    method: options.method,
    body: options.body,
  });
  return {
    ok: true,
    status: 200,
    async text() {
      return "";
    },
  };
};

const SENDING = {
  WHATSAPP_VERIFY_TOKEN: "placeholder-verify-token",
  WHATSAPP_TOKEN: "placeholder-whatsapp-token",
  WHATSAPP_PHONE_NUMBER_ID: "placeholder-phone-id",
  WHATSAPP_API_VERSION: "v21.0",
};

const ATTACKER_NUMBER = "15550002222";
const CUSTOMER_NUMBER = "15550001111";
const GREETING = "שלום";
const GREETING_REPLY =
  "שלום וברוך הבא! אני מיה, נציגת השירות. איך אפשר לעזור לך היום?";

function loadWhatsApp(env) {
  for (const key of [
    "WHATSAPP_VERIFY_TOKEN",
    "WHATSAPP_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_APP_SECRET",
    "WHATSAPP_API_VERSION",
  ]) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
  const id = require.resolve("../whatsapp");
  delete require.cache[id];
  return require("../whatsapp");
}

function cloudPayload({ from, id, text }) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "entry-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "not-the-sending-id" },
              messages: [
                {
                  from,
                  id,
                  timestamp: "1700000000",
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function sign(secret, raw) {
  return (
    "sha256=" +
    crypto.createHmac("sha256", secret).update(raw).digest("hex")
  );
}

async function startApp(register) {
  const app = express();
  // Same capture as index.js: the signature is over the bytes that are parsed.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  const store = createStore();
  const writes = [];
  const observed = {
    kind: store.kind,
    writes,
    async getHistory(sessionId) {
      return store.getHistory(sessionId);
    },
    async append(sessionId, messages) {
      writes.push({ sessionId, messages: messages.map((m) => ({ ...m })) });
      return store.append(sessionId, messages);
    },
    async close() {
      return store.close();
    },
  };
  register(app, observed);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return { server, observed };
}

function post(server, raw, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/webhook/whatsapp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(raw),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    req.end(raw);
  });
}

function graphSends() {
  return outbound.filter(
    (call) =>
      call.method === "POST" &&
      /^https:\/\/graph\.facebook\.com\/[^/]+\/[^/]+\/messages$/.test(call.url)
  );
}

function sendSummary() {
  return graphSends().map((call) => {
    const body = JSON.parse(call.body);
    return {
      url: call.url,
      to: body.to,
      text: body.text && body.text.body,
    };
  });
}

async function waitForWork() {
  const start = Date.now();
  while (Date.now() - start < 500) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function assertNothingSent(observed) {
  assert.deepEqual(
    sendSummary(),
    [],
    "an unauthenticated delivery must not call the Graph API"
  );
  assert.deepEqual(
    observed.writes,
    [],
    "an unauthenticated delivery must not generate a reply"
  );
}

test("missing app secret rejects an unsigned post before any reply is sent", async (t) => {
  outbound.length = 0;
  const { registerWhatsApp } = loadWhatsApp({ ...SENDING });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const raw = JSON.stringify(
    cloudPayload({
      from: ATTACKER_NUMBER,
      id: "wamid.unsigned-missing-secret",
      text: GREETING,
    })
  );
  const res = await post(server, raw);
  await waitForWork();

  assertNothingSent(observed);
  assert.equal(res.statusCode, 403);
});

test("empty app secret rejects an unsigned post before any reply is sent", async (t) => {
  outbound.length = 0;
  const { registerWhatsApp } = loadWhatsApp({
    ...SENDING,
    WHATSAPP_APP_SECRET: "",
  });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const raw = JSON.stringify(
    cloudPayload({
      from: ATTACKER_NUMBER,
      id: "wamid.unsigned-empty-secret",
      text: GREETING,
    })
  );
  const res = await post(server, raw);
  await waitForWork();

  assertNothingSent(observed);
  assert.equal(res.statusCode, 403);
});

test("a signature for some other secret is rejected when this app secret is unset", async (t) => {
  outbound.length = 0;
  const { registerWhatsApp } = loadWhatsApp({ ...SENDING });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const raw = JSON.stringify(
    cloudPayload({
      from: CUSTOMER_NUMBER,
      id: "wamid.forged-signature",
      text: GREETING,
    })
  );
  const res = await post(server, raw, {
    "x-hub-signature-256": sign("some-other-secret", raw),
  });
  await waitForWork();

  assertNothingSent(observed);
  assert.equal(res.statusCode, 403);
});

test("new message ids do not bypass a missing app secret", async (t) => {
  outbound.length = 0;
  const { registerWhatsApp } = loadWhatsApp({ ...SENDING });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  for (const id of ["wamid.repeat-a", "wamid.repeat-b"]) {
    const raw = JSON.stringify(
      cloudPayload({ from: ATTACKER_NUMBER, id, text: GREETING })
    );
    const res = await post(server, raw);
    assert.equal(res.statusCode, 403);
  }
  await waitForWork();

  assertNothingSent(observed);
});

test("a post whose signature does not match the raw body is rejected", async (t) => {
  outbound.length = 0;
  const { registerWhatsApp } = loadWhatsApp({
    ...SENDING,
    WHATSAPP_APP_SECRET: "placeholder-app-secret",
  });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const raw = JSON.stringify(
    cloudPayload({
      from: ATTACKER_NUMBER,
      id: "wamid.bad-signature",
      text: GREETING,
    })
  );
  const res = await post(server, raw, {
    "x-hub-signature-256": sign("placeholder-app-secret", Buffer.from("{}")),
  });
  await waitForWork();

  assertNothingSent(observed);
  assert.equal(res.statusCode, 403);
});

test("a signature over one body does not authorize a different recipient", async (t) => {
  outbound.length = 0;
  const secret = "placeholder-app-secret";
  const { registerWhatsApp } = loadWhatsApp({
    ...SENDING,
    WHATSAPP_APP_SECRET: secret,
  });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const signed = JSON.stringify(
    cloudPayload({
      from: CUSTOMER_NUMBER,
      id: "wamid.signed-other-body",
      text: GREETING,
    })
  );
  const delivered = JSON.stringify(
    cloudPayload({
      from: ATTACKER_NUMBER,
      id: "wamid.signed-other-body",
      text: GREETING,
    })
  );
  const res = await post(server, delivered, {
    "x-hub-signature-256": sign(secret, signed),
  });
  await waitForWork();

  assertNothingSent(observed);
  assert.equal(res.statusCode, 403);
});

test("a matching signature sends one reply to the from number in that body", async (t) => {
  outbound.length = 0;
  const secret = "placeholder-app-secret";
  const { registerWhatsApp } = loadWhatsApp({
    ...SENDING,
    WHATSAPP_APP_SECRET: secret,
  });
  const { server, observed } = await startApp(registerWhatsApp);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const payload = cloudPayload({
    from: CUSTOMER_NUMBER,
    id: "wamid.signed-ok",
    text: GREETING,
  });
  const raw = JSON.stringify(payload);
  const headers = { "x-hub-signature-256": sign(secret, raw) };

  const first = await post(server, raw, headers);
  await waitForWork();

  assert.equal(first.statusCode, 200);
  assert.deepEqual(
    observed.writes.map((write) => write.sessionId),
    // One write holding both turns, in the WhatsApp-only namespace.
    [`whatsapp:${CUSTOMER_NUMBER}`]
  );
  assert.equal(graphSends().length, 1);
  const sent = graphSends()[0];
  const body = JSON.parse(sent.body);
  assert.equal(
    sent.url,
    "https://graph.facebook.com/v21.0/placeholder-phone-id/messages"
  );
  assert.equal(body.messaging_product, "whatsapp");
  assert.equal(body.to, CUSTOMER_NUMBER);
  assert.equal(body.type, "text");
  assert.equal(body.text.body, GREETING_REPLY);
  assert.notEqual(body.to, payload.entry[0].changes[0].value.metadata.phone_number_id);

  const second = await post(server, raw, headers);
  await waitForWork();
  assert.equal(second.statusCode, 200);
  assert.equal(graphSends().length, 1);
  assert.equal(observed.writes.length, 1);
});
