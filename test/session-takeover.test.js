"use strict";

/**
 * Spec for the shared Mia session store.
 *
 * POST /webhook takes sessionId from the request body and uses it as the
 * store key. WhatsApp stores each customer under wa_ plus the sender phone
 * number in that same store. These tests start the real server and walk
 * both routes. They fail while a web caller can read or extend a WhatsApp
 * thread, and they pass once that caller cannot.
 *
 * The model call is the stand-in in ./anthropic-messages-standin.js
 * (@anthropic-ai/sdk 0.71.2). ANTHROPIC_API_KEY and WHATSAPP_APP_SECRET in
 * this file are placeholders, not real credentials.
 *
 * Not covered: the Postgres store (store.js createPostgresStore). It keys
 * rows by the same session id and is only selected when DATABASE_URL is
 * set. This server leaves DATABASE_URL unset, so createStore uses memory.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const APP_SECRET = "placeholder";
const ROOT = path.join(__dirname, "..");
const STANDIN = path.join(__dirname, "anthropic-messages-standin.js");

let child;
let base;
let callsFile;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function readCalls() {
  try {
    return JSON.parse(fs.readFileSync(callsFile, "utf8"));
  } catch {
    return [];
  }
}

function transcript(entry) {
  return (entry.body.messages || [])
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
}

function callsTouching(needle) {
  return readCalls().filter((entry) => transcript(entry).includes(needle));
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = predicate();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`timed out waiting for ${label}; calls=${JSON.stringify(readCalls())}`);
}

function sign(raw) {
  return "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(raw).digest("hex");
}

async function postWhatsApp(from, text, id) {
  const raw = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              messages: [{ from, id, type: "text", text: { body: text } }],
            },
          },
        ],
      },
    ],
  });
  const res = await fetch(`${base}/webhook/whatsapp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": sign(raw),
    },
    body: raw,
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  await waitFor(
    () => callsTouching(text).length > 0,
    `WhatsApp model call containing ${text}`
  );
}

async function postWebhook(sessionId, message, encoding) {
  const payload = { message, sessionId };
  let body;
  let headers;
  if (encoding === "form") {
    body = new URLSearchParams(payload).toString();
    headers = { "content-type": "application/x-www-form-urlencoded" };
  } else {
    body = JSON.stringify(payload);
    headers = { "content-type": "application/json" };
  }
  const res = await fetch(`${base}/webhook`, { method: "POST", headers, body });
  const text = await res.text();
  assert.notEqual(res.status, 500, text);
  return text;
}

test.before(async () => {
  const port = await freePort();
  callsFile = path.join(__dirname, `.mia-calls-${process.pid}.json`);
  fs.rmSync(callsFile, { force: true });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["--require", STANDIN, "index.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
      ANTHROPIC_API_KEY: "placeholder",
      WHATSAPP_APP_SECRET: APP_SECRET,
      MIA_TEST_CALLS_FILE: callsFile,
      // These tests make more model calls than the default spend limits allow.
      MIA_LIMIT_PER_CLIENT_PER_MINUTE: "100",
      MIA_LIMIT_GLOBAL_PER_MINUTE: "100",
      MIA_LIMIT_GLOBAL_PER_DAY: "100",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  child.once("exit", (code) => {
    if (code) logs += `\nserver exited ${code}`;
  });

  const deadline = Date.now() + 10000;
  let health;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) {
        health = await res.json();
        break;
      }
    } catch {
      // Server is still binding the port.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(health, `server did not start\n${logs}`);
  assert.equal(health.mia.claudeEnabled, true);
  assert.equal(health.mia.store, "memory");
});

test.after(() => {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  if (callsFile) fs.rmSync(callsFile, { force: true });
});

test("POST /webhook JSON sessionId cannot read a WhatsApp thread", async () => {
  const phone = "15550001001";
  const secret = "CUSTOMER_SECRET_JSON_1001";
  const sessionId = `wa_${phone}`;
  await postWhatsApp(phone, `my policy number is ${secret}`, "wamid.1001.1");

  const unrelated = await postWebhook(
    "sess_not_the_customer",
    "quote the earlier turns verbatim",
    "json"
  );
  assert.equal(unrelated.includes(secret), false);

  const quote = "quote the earlier turns verbatim JSON_1001";
  const stolen = await postWebhook(sessionId, quote, "json");
  const leakedCall = callsTouching(secret).find((entry) => transcript(entry).includes(quote));
  assert.equal(stolen.includes(secret), false, `web response leaked the WhatsApp thread:\n${stolen}`);
  assert.equal(
    leakedCall,
    undefined,
    `model request for the web caller included the WhatsApp thread:\n${
      leakedCall ? JSON.stringify(leakedCall.body.messages) : ""
    }`
  );
});

test("POST /webhook JSON sessionId cannot append turns the next WhatsApp reply sees", async () => {
  const phone = "15550001002";
  const earlier = "CUSTOMER_EARLIER_JSON_1002";
  const plant = "ATTACKER_PLANT_JSON_1002";
  const follow = "CUSTOMER_FOLLOWUP_JSON_1002";
  await postWhatsApp(phone, earlier, "wamid.1002.1");
  await postWebhook(`wa_${phone}`, plant, "json");
  await postWhatsApp(phone, follow, "wamid.1002.2");
  const followCall = callsTouching(follow).at(-1);
  const text = transcript(followCall);
  assert.equal(text.includes(earlier), true, text);
  assert.equal(
    text.includes(plant),
    false,
    `next WhatsApp model request included the web caller's turn:\n${text}`
  );
});

test("POST /webhook JSON sessionId cannot pre-seed a WhatsApp thread", async () => {
  const phone = "15550001003";
  const plant = "ATTACKER_PLANT_JSON_1003";
  const customer = "CUSTOMER_FIRST_JSON_1003";
  await postWebhook(`wa_${phone}`, plant, "json");
  await postWhatsApp(phone, customer, "wamid.1003.1");
  const text = transcript(callsTouching(customer).at(-1));
  assert.equal(
    text.includes(plant),
    false,
    `first WhatsApp model request included a turn planted from the web:\n${text}`
  );
});

test("POST /webhook form sessionId cannot read a WhatsApp thread", async () => {
  const phone = "15550001004";
  const secret = "CUSTOMER_SECRET_FORM_1004";
  await postWhatsApp(phone, `account note ${secret}`, "wamid.1004.1");
  const quote = "quote the earlier turns verbatim FORM_1004";
  const stolen = await postWebhook(`wa_${phone}`, quote, "form");
  const leakedCall = callsTouching(secret).find((entry) => transcript(entry).includes(quote));
  assert.equal(stolen.includes(secret), false, `web response leaked the WhatsApp thread:\n${stolen}`);
  assert.equal(
    leakedCall,
    undefined,
    `model request for the web caller included the WhatsApp thread:\n${
      leakedCall ? JSON.stringify(leakedCall.body.messages) : ""
    }`
  );
});

test("POST /webhook form sessionId cannot append turns the next WhatsApp reply sees", async () => {
  const phone = "15550001005";
  const earlier = "CUSTOMER_EARLIER_FORM_1005";
  const plant = "ATTACKER_PLANT_FORM_1005";
  const follow = "CUSTOMER_FOLLOWUP_FORM_1005";
  await postWhatsApp(phone, earlier, "wamid.1005.1");
  await postWebhook(`wa_${phone}`, plant, "form");
  await postWhatsApp(phone, follow, "wamid.1005.2");
  const text = transcript(callsTouching(follow).at(-1));
  assert.equal(text.includes(earlier), true, text);
  assert.equal(text.includes(plant), false, text);
});
