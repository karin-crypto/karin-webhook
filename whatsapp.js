"use strict";

/**
 * WhatsApp Cloud API (Meta) channel for Mia.
 *
 * Routes (registered on the Express app):
 *   GET  /webhook/whatsapp   webhook verification handshake (Meta calls once)
 *   POST /webhook/whatsapp   inbound messages -> Mia -> reply via Graph API
 *
 * Setup (Meta App > WhatsApp > Configuration):
 *   - Callback URL: https://<your-host>/webhook/whatsapp
 *   - Verify token: must match WHATSAPP_VERIFY_TOKEN
 *   - Subscribe to the "messages" webhook field
 *
 * Required env to receive messages and send replies:
 *   WHATSAPP_VERIFY_TOKEN      a non-empty secret you choose (used in the handshake;
 *                              the handshake is refused while it is unset or blank)
 *   WHATSAPP_TOKEN             access token for the Graph API
 *   WHATSAPP_PHONE_NUMBER_ID   the sending phone number's ID
 *   WHATSAPP_APP_SECRET        Meta app secret; every inbound POST must carry a
 *                              matching X-Hub-Signature-256. If unset, all
 *                              inbound posts are rejected.
 * Optional:
 *   WHATSAPP_API_VERSION       Graph API version (default v21.0)
 */

const crypto = require("crypto");
const { generateReply, BudgetExceededError, MessageTooLongError } = require("./agent");
const { socketClientKey } = require("./mia-budget");
const { scopedStore } = require("./store");

const {
  WHATSAPP_VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  WHATSAPP_APP_SECRET,
  WHATSAPP_API_VERSION = "v21.0",
} = process.env;

// A blank verify token would let anyone complete the handshake, so it counts as unset.
const verifyTokenSet =
  typeof WHATSAPP_VERIFY_TOKEN === "string" && WHATSAPP_VERIFY_TOKEN.trim() !== "";

const whatsappConfigured = Boolean(
  verifyTokenSet &&
    WHATSAPP_TOKEN &&
    WHATSAPP_PHONE_NUMBER_ID &&
    WHATSAPP_APP_SECRET
);

function verifyTokenMatches(presented) {
  if (!verifyTokenSet || typeof presented !== "string") return false;
  const a = crypto.createHash("sha256").update(presented).digest();
  const b = crypto.createHash("sha256").update(WHATSAPP_VERIFY_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

// Dedupe message IDs — Meta retries deliveries and may resend the same message.
const seenMessages = new Set();
function alreadyProcessed(id) {
  if (!id) return false;
  if (seenMessages.has(id)) return true;
  seenMessages.add(id);
  if (seenMessages.size > 1000) {
    seenMessages.delete(seenMessages.values().next().value);
  }
  return false;
}

// Without an app secret no inbound post can be authenticated, so the webhook
// stays closed rather than open.
function verifySignature(req) {
  if (!WHATSAPP_APP_SECRET) return false;
  const sig = req.get("x-hub-signature-256");
  if (!sig || !Buffer.isBuffer(req.rawBody)) return false;
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", WHATSAPP_APP_SECRET).update(req.rawBody).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

async function sendWhatsAppText(to, text) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    console.warn(
      "WhatsApp send skipped: WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set"
    );
    return;
  }
  const url = `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });
  if (!res.ok) {
    console.error(`WhatsApp send failed ${res.status}: ${await res.text()}`);
  }
}

function registerWhatsApp(app, store) {
  // Only this signature-checked route can address WhatsApp threads.
  const threads = scopedStore(store, "whatsapp:");

  // 1. Verification handshake
  app.get("/webhook/whatsapp", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (
      mode === "subscribe" &&
      typeof challenge === "string" &&
      verifyTokenMatches(token)
    ) {
      // The challenge is attacker-controllable text on the site's origin: never let it render.
      res.set({
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      });
      return res.status(200).end(challenge);
    }
    res.set("X-Content-Type-Options", "nosniff");
    return res.status(403).type("text/plain").end("Forbidden");
  });

  // 2. Inbound messages
  app.post("/webhook/whatsapp", async (req, res) => {
    if (!verifySignature(req)) return res.sendStatus(403);
    // Act only on the bytes the signature covers, not on whatever a body
    // parser placed in req.body.
    let body;
    try {
      body = JSON.parse(req.rawBody.toString("utf8"));
    } catch {
      return res.sendStatus(400);
    }
    res.sendStatus(200); // ack fast so Meta doesn't retry

    try {
      const value = body?.entry?.[0]?.changes?.[0]?.value;
      const msg = value?.messages?.[0];
      if (!msg || msg.type !== "text") return; // ignore statuses / non-text
      if (alreadyProcessed(msg.id)) return;

      const from = msg.from; // customer's phone number
      const text = msg.text?.body;
      if (!from || !text) return;

      // A verified signature means Meta sent it, so the sender number is
      // genuine; otherwise the sender field is caller-controlled.
      const clientKey = WHATSAPP_APP_SECRET ? `wa:${from}` : socketClientKey(req);
      const reply = await generateReply(threads, String(from), text, { clientKey });
      await sendWhatsAppText(from, reply);
    } catch (err) {
      if (err instanceof BudgetExceededError || err instanceof MessageTooLongError) {
        console.warn(`WhatsApp message not answered: ${err.message}`);
        return;
      }
      console.error("WhatsApp handler error:", err);
    }
  });
}

module.exports = { registerWhatsApp, sendWhatsAppText, whatsappConfigured };
