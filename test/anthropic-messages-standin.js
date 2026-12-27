"use strict";

/**
 * Stand-in for @anthropic-ai/sdk 0.71.2, loaded with node --require before
 * index.js. It follows the SDK steps that move a messages.create body onto
 * the wire and back, which this process cannot call:
 *
 *   resources/messages/messages.js Messages.create posts `body` to
 *   /v1/messages with no rewrite of `messages`.
 *   internal/request-options.js FallbackEncoder JSON.stringifies that body.
 *   internal/parse.js defaultParseResponse returns the JSON object for an
 *   application/json response.
 *
 * agent.js claudeReply then keeps content blocks whose type is "text".
 * The text of this completion is the transcript of `messages`, because the
 * attack asks the model to quote earlier turns and nothing in the product
 * rewrites that completion before it is returned to the caller.
 */

const fs = require("fs");
const Module = require("module");

const callsFile = process.env.MIA_TEST_CALLS_FILE;
const calls = [];

function transmittedBody(body) {
  return JSON.parse(JSON.stringify(body));
}

function transcript(body) {
  const parts = [];
  for (const message of body.messages || []) {
    if (typeof message.content === "string") parts.push(message.content);
  }
  return parts.join("\n");
}

function record(body) {
  if (!callsFile) return;
  calls.push({ path: "/v1/messages", body: transmittedBody(body) });
  const tmp = `${callsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(calls));
  fs.renameSync(tmp, callsFile);
}

class Anthropic {
  constructor() {
    this.messages = {
      create: async (body) => {
        record(body);
        return { content: [{ type: "text", text: transcript(body) }] };
      },
    };
  }
}

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "@anthropic-ai/sdk") return Anthropic;
  return originalRequire.apply(this, arguments);
};
