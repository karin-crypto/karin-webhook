"use strict";

/**
 * Spec for the WhatsApp webhook handshake.
 *
 * These tests fail while GET /webhook/whatsapp reflects hub.challenge as
 * HTML, including when WHATSAPP_VERIFY_TOKEN is missing or blank. They pass
 * once a non-empty secret is required and the challenge is returned as
 * plain text with nosniff.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const PLACEHOLDER_VERIFY = "placeholder-verify-token";
const HTML_CHALLENGE = "<script>window.__xss=sessionStorage.getItem(\"portal_token\")</script>";
const PLAIN_CHALLENGE = "1234567890";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on("error", reject);
  });
}

function startServer(extraEnv) {
  const env = { ...process.env };
  for (const key of [
    "WHATSAPP_VERIFY_TOKEN",
    "WHATSAPP_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_APP_SECRET",
    "DATABASE_URL",
    "ROETO_API_URL",
    "ROETO_API_KEY",
    "ROETO_CLIENT_ID",
    "ROETO_CLIENT_SECRET",
    "TWILIO_ACCOUNT_SID",
    "TWILIO_AUTH_TOKEN",
    "TWILIO_FROM_NUMBER",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  return {
    child,
    output: () => output,
  };
}

function waitForListen(child, output) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("server did not listen: " + output()));
    }, 8000);
    const done = (err) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const onData = () => {
      if (output().includes("Server running")) done();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => done(new Error("server exited " + code + ": " + output())));
    onData();
  });
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function withServer(extraEnv, fn) {
  const port = await freePort();
  const { child, output } = startServer({ ...extraEnv, PORT: String(port) });
  try {
    await waitForListen(child, output);
    await fn(port);
  } finally {
    await stopServer(child);
  }
}

function request(port, method, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function verifyPath(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(value));
  }
  return "/webhook/whatsapp?" + parts.join("&");
}

function mediaType(res) {
  return String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
}

function assertRefused(res, challenge) {
  const type = res.headers["content-type"] || "";
  const reflected = challenge !== undefined && res.body.includes(challenge);
  assert.equal(
    res.status,
    403,
    "status=" + res.status + " type=" + type + " reflected=" + reflected
  );
  assert.equal(reflected, false);
  assert.equal(String(type).toLowerCase().includes("text/html"), false);
}

function assertPlainChallenge(res, challenge) {
  const type = res.headers["content-type"] || "";
  const nosniff = res.headers["x-content-type-options"] || "";
  assert.equal(res.status, 200, "status=" + res.status + " type=" + type);
  assert.equal(res.body, challenge);
  assert.equal(mediaType(res), "text/plain", "type=" + type + " nosniff=" + nosniff);
  assert.equal(String(nosniff).toLowerCase(), "nosniff");
  assert.equal(String(type).toLowerCase().includes("text/html"), false);
}

test("unset verify token does not accept a subscribe handshake", async () => {
  await withServer({}, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({ "hub.mode": "subscribe", "hub.challenge": HTML_CHALLENGE })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("empty verify token does not match an empty hub.verify_token", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: "" }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": "",
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("whitespace verify token does not match a whitespace hub.verify_token", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: "   " }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": "   ",
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("unset verify token still rejects a presented token", async () => {
  await withServer({}, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": PLACEHOLDER_VERIFY,
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("wrong verify token does not reflect the challenge", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: PLACEHOLDER_VERIFY }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": PLACEHOLDER_VERIFY + "-nope",
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("subscribe mode is required even when the verify token matches", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: PLACEHOLDER_VERIFY }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "unsubscribe",
        "hub.verify_token": PLACEHOLDER_VERIFY,
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertRefused(res, HTML_CHALLENGE);
  });
});

test("matching verify token returns a plain-text challenge", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: PLACEHOLDER_VERIFY }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": PLACEHOLDER_VERIFY,
        "hub.challenge": PLAIN_CHALLENGE,
      })
    );
    assertPlainChallenge(res, PLAIN_CHALLENGE);
  });
});

test("matching verify token does not serve an HTML challenge as a page", async () => {
  await withServer({ WHATSAPP_VERIFY_TOKEN: PLACEHOLDER_VERIFY }, async (port) => {
    const res = await request(
      port,
      "GET",
      verifyPath({
        "hub.mode": "subscribe",
        "hub.verify_token": PLACEHOLDER_VERIFY,
        "hub.challenge": HTML_CHALLENGE,
      })
    );
    assertPlainChallenge(res, HTML_CHALLENGE);
  });
});

test("repeated hub.challenge is refused when the verify token is unset", async () => {
  await withServer({}, async (port) => {
    const pathName =
      "/webhook/whatsapp?hub.mode=subscribe&hub.challenge=" +
      encodeURIComponent("<b>one</b>") +
      "&hub.challenge=" +
      encodeURIComponent("<b>two</b>");
    const res = await request(port, "GET", pathName);
    assertRefused(res, "<b>one</b>");
    assert.equal(res.body.includes("<b>two</b>"), false);
    assert.notEqual(mediaType(res), "text/html");
  });
});

test("POST /webhook/whatsapp does not reflect hub.challenge", async () => {
  await withServer({}, async (port) => {
    const res = await request(
      port,
      "POST",
      verifyPath({ "hub.mode": "subscribe", "hub.challenge": HTML_CHALLENGE })
    );
    assert.equal(res.body.includes(HTML_CHALLENGE), false);
    assert.notEqual(mediaType(res), "text/html");
  });
});
