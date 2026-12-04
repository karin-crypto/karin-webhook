"use strict";

/**
 * Spend limits for Mia's paid model calls.
 *
 * Every public channel reaches the model through generateReply() in agent.js,
 * which reserves one slot here before it stores the message or contacts the
 * provider. reserve() checks and records in the same synchronous step, so
 * concurrent requests cannot all pass the check before any of them is counted.
 *
 * Limits (per process, in memory):
 *   MIA_LIMIT_PER_CLIENT_PER_MINUTE  model calls per client key per 60 s  (default 3)
 *   MIA_LIMIT_GLOBAL_PER_MINUTE      model calls in total per 60 s        (default 5)
 *   MIA_LIMIT_GLOBAL_PER_DAY         model calls in total per UTC day     (default 5)
 */

const WINDOW_MS = 60 * 1000;

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

class BudgetExceededError extends Error {
  constructor(scope, retryAfterSeconds) {
    super(`Mia model budget exceeded (${scope})`);
    this.name = "BudgetExceededError";
    this.scope = scope;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(now) {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function createBudget({
  perClientPerMinute = positiveInt(process.env.MIA_LIMIT_PER_CLIENT_PER_MINUTE, 3),
  globalPerMinute = positiveInt(process.env.MIA_LIMIT_GLOBAL_PER_MINUTE, 5),
  globalPerDay = positiveInt(process.env.MIA_LIMIT_GLOBAL_PER_DAY, 5),
  now = Date.now,
} = {}) {
  const perClient = new Map(); // clientKey -> [timestamps within the window]
  let global = []; // timestamps within the window
  let day = null;
  let dayCount = 0;
  let lastSweep = 0;

  const recent = (list, t) => list.filter((ts) => t - ts < WINDOW_MS);
  const retryAfter = (list, t) => Math.max(1, Math.ceil((list[0] + WINDOW_MS - t) / 1000));

  function sweep(t) {
    if (t - lastSweep < WINDOW_MS) return;
    lastSweep = t;
    for (const [key, list] of perClient) {
      const kept = recent(list, t);
      if (kept.length) perClient.set(key, kept);
      else perClient.delete(key);
    }
  }

  /** Records one model call for clientKey, or throws BudgetExceededError. */
  function reserve(clientKey) {
    const key = String(clientKey || "unknown");
    const t = now();
    sweep(t);

    const today = utcDay(t);
    if (day !== today) {
      day = today;
      dayCount = 0;
    }
    if (dayCount >= globalPerDay) {
      throw new BudgetExceededError("daily", secondsUntilNextUtcDay(t));
    }

    global = recent(global, t);
    if (global.length >= globalPerMinute) {
      throw new BudgetExceededError("global", retryAfter(global, t));
    }

    const mine = recent(perClient.get(key) || [], t);
    if (mine.length >= perClientPerMinute) {
      perClient.set(key, mine);
      throw new BudgetExceededError("client", retryAfter(mine, t));
    }

    mine.push(t);
    perClient.set(key, mine);
    global.push(t);
    dayCount += 1;
  }

  return { reserve };
}

/** The TCP peer address. Forwarding headers are caller-controlled and ignored. */
function socketClientKey(req) {
  const addr = (req.socket && req.socket.remoteAddress) || "unknown";
  return `ip:${addr.replace(/^::ffff:/, "")}`;
}

module.exports = { createBudget, BudgetExceededError, socketClientKey, positiveInt };
