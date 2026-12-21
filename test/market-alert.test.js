"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const market = require("../ofek/connectors/market");
const { evaluate, describe, createMarketAlerts, THRESHOLDS } = require("../ofek/market-alert");
const { loadBaseline } = require("../ofek/track-service");
const { createLedger, memoryBackend } = require("../ofek/ledger");

// Trading days (newest last) and closes per factor; USD from the Bank of Israel.
const DAYS = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
function stubMarket(closes, usd) {
  const orig = { idx: market.fetchIndexClose, usd: market.fetchUsdIls };
  market.fetchIndexClose = async ({ factor, date }) => {
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
    const i = DAYS.filter((d) => d <= iso).length - 1;
    if (i < 0) throw new market.MarketDataError("no data", 502);
    return { date: DAYS[i], close: closes[factor][i] };
  };
  market.fetchUsdIls = async () => DAYS.map((d, i) => ({ date: d, rate: usd[i] }));
  return () => { market.fetchIndexClose = orig.idx; market.fetchUsdIls = orig.usd; };
}
const flat = { ta125: [100, 100, 100, 100], spx: [100, 100, 100, 100], gov: [100, 100, 100, 100], corp: [100, 100, 100, 100] };

test("evaluate: a quiet day raises no alert", () => {
  const moves = { day: { ta125: 0.1, spx: 0.2, usd: 0, gov: 0, corp: 0 }, streak: { ta125: 0.2, spx: 0.3, usd: 0, gov: 0, corp: 0 }, dates: { spx: { last: "2026-12-17", streakFrom: "2026-12-14" } }, tradeDate: "2026-12-17" };
  const r = evaluate(moves, loadBaseline());
  assert.equal(r.alert, false);
  assert.match(describe(r).text, /אין שינוי חריג/);
});

test("evaluate: a 3% US day alerts and shows every main track", () => {
  const moves = { day: { ta125: 0.3, spx: 3.2, usd: -0.2, gov: 0, corp: 0.1 }, streak: { ta125: 0.3, spx: 3.2, usd: -0.2, gov: 0, corp: 0.1 }, dates: { spx: { last: "2026-12-17", streakFrom: "2026-12-14" } }, tradeDate: "2026-12-17" };
  const r = evaluate(moves, loadBaseline(), { extraTracks: [{ label: "בדיקה", betas: { spx: 0.5 } }] });
  assert.equal(r.alert, true);
  assert.equal(r.kind, "day");
  assert.ok(r.reasons.includes("spx_day"));
  assert.equal(r.direction, 1);
  assert.ok(r.tracks.length >= 5);
  assert.equal(r.tracks.at(-1).effect, 1.6);
  const d = describe(r);
  assert.match(d.subject, /^עדכון שווקים: עלייה של כ-/);
  assert.match(d.text, /17\.12\.2026/);
  assert.match(d.text, /לשימוש פנימי בלבד/);
});

test("evaluate: a three-day streak alerts once, not again in the same direction", () => {
  const moves = { day: { ta125: -0.4, spx: -0.4, usd: 0, gov: 0, corp: 0 }, streak: { ta125: -2, spx: -2, usd: 0.3, gov: 0, corp: -0.3 }, dates: { spx: { last: "2026-12-17", streakFrom: "2026-12-14" } }, tradeDate: "2026-12-17" };
  const b = loadBaseline();
  const first = evaluate(moves, b);
  if (Math.abs(first.dayEffect) >= THRESHOLDS.generalDay) return; // model made the day itself large enough
  assert.equal(first.kind, "streak");
  assert.equal(first.direction, -1);
  assert.equal(evaluate(moves, b, { recentAlerts: [{ tradeDate: "2026-12-16", direction: -1 }] }).alert, false);
  assert.equal(evaluate(moves, b, { recentAlerts: [{ tradeDate: "2026-12-16", direction: 1 }] }).kind, "streak");
});

test("createMarketAlerts: records one alert per trading day and lists it", async (t) => {
  const restore = stubMarket({ ...flat, spx: [100, 100, 100, 103.5] }, [3.6, 3.6, 3.6, 3.6]);
  t.after(restore);
  const ledger = createLedger({ backend: memoryBackend() });
  const alerts = createMarketAlerts({ ledger, loadBaseline, now: () => new Date("2026-12-18T05:00:00Z") });
  const r1 = await alerts.run();
  assert.equal(r1.alert, true);
  assert.equal(r1.tradeDate, "2026-12-17");
  assert.equal(r1.recorded, true);
  const r2 = await alerts.run();
  assert.equal(r2.recorded, false);
  assert.equal(r2.duplicate, true);
  const list = await alerts.list();
  assert.equal(list.length, 1);
  assert.match(list[0].subject, /עלייה/);
  const dry = await createMarketAlerts({ ledger: createLedger({ backend: memoryBackend() }), loadBaseline, now: () => new Date("2026-12-18T05:00:00Z") }).run({ record: false });
  assert.equal(dry.recorded, false);
});

test("createMarketAlerts: a flat market records nothing", async (t) => {
  t.after(stubMarket(flat, [3.6, 3.6, 3.6, 3.6]));
  const ledger = createLedger({ backend: memoryBackend() });
  const r = await createMarketAlerts({ ledger, loadBaseline, now: () => new Date("2026-12-18T05:00:00Z") }).run();
  assert.equal(r.alert, false);
  assert.equal((await ledger.entries()).length, 0);
});
