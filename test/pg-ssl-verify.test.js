"use strict";

/**
 * Spec: a Postgres peer that presents a certificate this process does not
 * trust must be rejected before any session bytes are written.
 *
 * Covers both pools that open DATABASE_URL:
 *   - createStore()        (store.js, customer chat history)
 *   - createLedger()       (ofek/ledger.js, research ledger)
 * and both documented SSL switches:
 *   - PGSSL=true
 *   - sslmode=require in the connection URL
 *
 * These tests fail while either pool accepts that certificate.
 */

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const tls = require("tls");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const { createStore } = require("../store");
const { createLedger } = require("../ofek/ledger");

const DB_USER = "dbuser";
// Obvious placeholder. Not a real credential.
const DB_PASSWORD = "placeholder";
const CHAT_MARKER = "customer-chat-marker";
const LEDGER_MARKER = "ledger-body-marker";

const ENV_KEYS = ["DATABASE_URL", "PGSSL", "PGSSLMODE"];

function snapshotEnv() {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function makeSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-ssl-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=impostor.invalid",
    ],
    { stdio: "ignore" }
  );
  const material = {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return material;
}

function packet(code, payload) {
  const body = payload || Buffer.alloc(0);
  const out = Buffer.alloc(1 + 4 + body.length);
  out[0] = code;
  out.writeUInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

function cstring(value) {
  return Buffer.concat([Buffer.from(String(value), "utf8"), Buffer.from([0])]);
}

function authCleartext() {
  const payload = Buffer.alloc(4);
  payload.writeInt32BE(3, 0);
  return packet(0x52, payload);
}

function authOkAndReady() {
  const ok = Buffer.alloc(4);
  ok.writeInt32BE(0, 0);
  return Buffer.concat([packet(0x52, ok), packet(0x5a, Buffer.from("I"))]);
}

function commandComplete(tag) {
  return packet(0x43, cstring(tag));
}

function readyForQuery() {
  return packet(0x5a, Buffer.from("I"));
}

function emptySelectDescription() {
  // One unused text column so a SELECT that returns no rows still has a description.
  const name = cstring("col");
  const rest = Buffer.alloc(18);
  rest.writeInt32BE(0, 0);
  rest.writeInt16BE(0, 4);
  rest.writeInt32BE(25, 6);
  rest.writeInt16BE(-1, 10);
  rest.writeInt32BE(-1, 12);
  rest.writeInt16BE(0, 16);
  const count = Buffer.alloc(2);
  count.writeInt16BE(1, 0);
  return packet(0x54, Buffer.concat([count, name, rest]));
}

function startImpostor() {
  const { key, cert } = makeSelfSignedCert();
  const secureContext = tls.createSecureContext({ key, cert });
  const sockets = new Set();
  const state = {
    port: 0,
    tlsAccepted: false,
    sawPlaintextStartup: false,
    sawStartup: false,
    sawPassword: false,
    chunks: [],
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let prefix = Buffer.alloc(0);
    const takePrefix = (chunk) => {
      prefix = Buffer.concat([prefix, chunk]);
      if (prefix.length < 8) return;
      socket.removeListener("data", takePrefix);
      const length = prefix.readInt32BE(0);
      const code = prefix.readInt32BE(4);
      const rest = prefix.subarray(8);
      // 80877103 is the Postgres SSLRequest code, from pg-protocol requestSsl().
      if (length === 8 && code === 80877103) {
        socket.write("S");
        const tlsSocket = new tls.TLSSocket(socket, { isServer: true, secureContext });
        sockets.add(tlsSocket);
        tlsSocket.on("close", () => sockets.delete(tlsSocket));
        tlsSocket.on("error", () => {});
        tlsSocket.once("secure", () => {
          state.tlsAccepted = true;
        });
        let pending = rest;
        const consume = (data) => {
          state.chunks.push(data);
          pending = Buffer.concat([pending, data]);
          pending = consumeClient(tlsSocket, pending, state);
        };
        tlsSocket.on("data", consume);
        if (rest.length) consume(Buffer.alloc(0));
        return;
      }
      state.sawPlaintextStartup = true;
      state.chunks.push(prefix);
      socket.end();
    };
    socket.on("data", takePrefix);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      state.port = server.address().port;
      resolve({
        port: state.port,
        get tlsAccepted() {
          return state.tlsAccepted;
        },
        get sawPlaintextStartup() {
          return state.sawPlaintextStartup;
        },
        get sawStartup() {
          return state.sawStartup;
        },
        get sawPassword() {
          return state.sawPassword;
        },
        received() {
          return Buffer.concat(state.chunks);
        },
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function consumeClient(tlsSocket, buffer, state) {
  if (!state.phase) state.phase = "startup";
  if (state.phase === "startup") {
    if (buffer.length < 4) return buffer;
    const length = buffer.readInt32BE(0);
    if (length < 8 || buffer.length < length) return buffer;
    state.sawStartup = true;
    state.phase = "password";
    tlsSocket.write(authCleartext());
    buffer = buffer.subarray(length);
  }
  while (buffer.length >= 5) {
    const code = buffer[0];
    const length = buffer.readUInt32BE(1);
    const total = 1 + length;
    if (length < 4 || buffer.length < total) return buffer;
    const payload = buffer.subarray(5, total);
    buffer = buffer.subarray(total);
    if (code === 0x70 && state.phase === "password") {
      state.sawPassword = payload.length > 1;
      state.phase = "ready";
      tlsSocket.write(authOkAndReady());
      continue;
    }
    if (code === 0x51) {
      const query = payload.toString("utf8");
      const tag = /^\s*select/i.test(query)
        ? null
        : /^\s*insert/i.test(query)
          ? "INSERT 0 1"
          : /^\s*begin/i.test(query)
            ? "BEGIN"
            : /^\s*commit/i.test(query)
              ? "COMMIT"
              : /^\s*rollback/i.test(query)
                ? "ROLLBACK"
                : "CREATE TABLE";
      if (tag === null) tlsSocket.write(emptySelectDescription());
      tlsSocket.write(commandComplete(tag || "SELECT 0"));
      tlsSocket.write(readyForQuery());
      continue;
    }
    if (code === 0x50) tlsSocket.write(packet(0x31, Buffer.alloc(0)));
    else if (code === 0x42) tlsSocket.write(packet(0x32, Buffer.alloc(0)));
    else if (code === 0x44) tlsSocket.write(packet(0x6e, Buffer.alloc(0)));
    else if (code === 0x45) tlsSocket.write(commandComplete("INSERT 0 1"));
    else if (code === 0x53) tlsSocket.write(readyForQuery());
  }
  return buffer;
}

function databaseUrl(port, sslmode) {
  const base = `postgres://${DB_USER}:${DB_PASSWORD}@127.0.0.1:${port}/appdb`;
  return sslmode ? `${base}?sslmode=${sslmode}` : base;
}

async function closeQuietly(resource) {
  if (!resource || typeof resource.close !== "function") return;
  await Promise.race([
    Promise.resolve()
      .then(() => resource.close())
      .catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 500)),
  ]);
}

/**
 * Drive one documented SSL configuration through a real store or ledger call.
 * Resolves with the impostor's observations and whatever the product threw.
 */
async function exercise(config, run) {
  const impostor = await startImpostor();
  const saved = snapshotEnv();
  process.env.DATABASE_URL = databaseUrl(impostor.port, config.sslmode);
  if (config.pgssl) process.env.PGSSL = "true";
  else delete process.env.PGSSL;
  delete process.env.PGSSLMODE;
  let err = null;
  let resource;
  try {
    resource = run.create();
    await Promise.race([
      run.go(resource),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("timed out waiting for the database operation")), 4000)
      ),
    ]);
  } catch (caught) {
    err = caught;
  } finally {
    await closeQuietly(resource);
    restoreEnv(saved);
    await impostor.close();
  }
  return { err, impostor };
}

function assertPeerRejected(result) {
  const received = result.impostor.received();
  assert.deepEqual(
    {
      tlsAccepted: result.impostor.tlsAccepted,
      sawPlaintextStartup: result.impostor.sawPlaintextStartup,
      sawStartup: result.impostor.sawStartup,
      sawPassword: result.impostor.sawPassword,
      chatText: received.includes(Buffer.from(CHAT_MARKER)),
      ledgerBody: received.includes(Buffer.from(LEDGER_MARKER)),
    },
    {
      tlsAccepted: false,
      sawPlaintextStartup: false,
      sawStartup: false,
      sawPassword: false,
      chatText: false,
      ledgerBody: false,
    }
  );
  assert.ok(result.err, "the product accepted an unverified database certificate");
  const text = `${result.err.code || ""} ${result.err.message || ""}`;
  assert.match(
    text,
    /self[- ]signed certificate|unable to verify the first certificate|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_/i
  );
}

describe("postgres certificate verification", { concurrency: 1 }, () => {
test("chat store rejects an untrusted certificate when PGSSL=true", async () => {
  const result = await exercise({ pgssl: true }, {
    create: () => createStore(),
    go: (store) => store.append("session-1", [{ role: "user", content: CHAT_MARKER }]),
  });
  assertPeerRejected(result);
});

test("research ledger rejects an untrusted certificate when PGSSL=true", async () => {
  const result = await exercise({ pgssl: true }, {
    create: () => createLedger(),
    go: (ledger) => ledger.recordForecast({ asset: LEDGER_MARKER }),
  });
  assertPeerRejected(result);
});

test("chat store rejects an untrusted certificate when the URL sets sslmode=require", async () => {
  const result = await exercise({ sslmode: "require" }, {
    create: () => createStore(),
    go: (store) => store.append("session-1", [{ role: "user", content: CHAT_MARKER }]),
  });
  assertPeerRejected(result);
});

test("research ledger rejects an untrusted certificate when the URL sets sslmode=require", async () => {
  const result = await exercise({ sslmode: "require" }, {
    create: () => createLedger(),
    go: (ledger) => ledger.recordForecast({ asset: LEDGER_MARKER }),
  });
  assertPeerRejected(result);
});

test("chat store rejects an untrusted certificate when PGSSL=true and sslmode=require are both set", async () => {
  const result = await exercise({ pgssl: true, sslmode: "require" }, {
    create: () => createStore(),
    go: (store) => store.append("session-1", [{ role: "user", content: CHAT_MARKER }]),
  });
  assertPeerRejected(result);
});

test("research ledger rejects an untrusted certificate when PGSSL=true and sslmode=require are both set", async () => {
  const result = await exercise({ pgssl: true, sslmode: "require" }, {
    create: () => createLedger(),
    go: (ledger) => ledger.recordForecast({ asset: LEDGER_MARKER }),
  });
  assertPeerRejected(result);
});
});
