#!/usr/bin/env node
"use strict";
/**
 * Daily market-move check for the scheduled email to Karin.
 *   node scripts/market-alert.js [--asof YYYY-MM-DD] [--recent '[{"tradeDate":"2026-12-17","direction":1}]']
 * Prints one JSON object: { alert, kind, tradeDate, direction, subject, text, tracks, ... }.
 * Network: Bank of Israel and the index source; in a cloud session run with NODE_USE_ENV_PROXY=1.
 */
const { checkMarketMove } = require("../ofek/market-alert");
const trackService = require("../ofek/track-service");

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  const recent = arg("--recent") ? JSON.parse(arg("--recent")) : [];
  let extra = [];
  try { extra = [{ label: "הפניקס – מסלול השקעה כללי (פוליסות)", betas: trackService.resolveModel({ fundId: 50, dataset: "insurance" }).model.betas }]; } catch { /* optional */ }
  const r = await checkMarketMove({ asOf: arg("--asof"), baseline: trackService.loadBaseline(), recentAlerts: recent, extraTracks: extra });
  process.stdout.write(JSON.stringify(r, null, 1) + "\n");
})().catch((e) => { process.stdout.write(JSON.stringify({ ok: false, error: e.message }) + "\n"); process.exit(1); });
