"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createTrackCard, rankOf, calendarYears, maxDrawdown, peerGroup } = require("../ofek/track-card");
const { createOfekRouter } = require("../ofek/routes");
const { createLedger, memoryBackend } = require("../ofek/ledger");

test("rankOf: higher or lower is better", () => {
  assert.deepEqual(rankOf(5, [3, 5, 7, null]), { rank: 2, of: 3 });
  assert.deepEqual(rankOf(5, [3, 5, 7], false), { rank: 2, of: 3 });
  assert.deepEqual(rankOf(3, [3, 5, 7], false), { rank: 1, of: 3 });
  assert.equal(rankOf(null, [1]), null);
});

test("calendarYears keeps full years only; maxDrawdown finds the deepest fall", () => {
  const rows = [];
  for (let m = 1; m <= 12; m++) rows.push({ period: `2024${String(m).padStart(2, "0")}`, ret: 1 });
  rows.push({ period: "202501", ret: -10 }, { period: "202502", ret: 5 });
  const y = calendarYears(rows);
  assert.equal(Object.keys(y).length, 1);
  assert.ok(Math.abs(y["2024"] - 12.68) < 0.01);
  const dd = maxDrawdown(rows);
  assert.equal(dd.depth, -10);
  assert.equal(dd.from, "202412");
  assert.equal(dd.to, "202501");
});

// Fake data.gov.il: three peer tracks with 6 years of monthly returns.
const FUNDS = {
  factorOrder: ["ta125", "spx", "usd", "gov", "corp"], basisNote: { own: "own" },
  funds: [
    { id: 1, ds: "insurance", name: "א כללי", product: "פוליסה", cat: "ביטוח · כללי", catLabel: "כללי", aum: 100, basis: "own", a: 0, b: [0.2, 0.3, 0.1, 0, 0.1] },
    { id: 2, ds: "insurance", name: "ב כללי", product: "פוליסה", cat: "ביטוח · כללי", catLabel: "כללי", aum: 50, basis: "own", a: 0, b: [0.2, 0.3, 0.1, 0, 0.1] },
    { id: 3, ds: "insurance", name: "ג כללי", product: "פוליסה", cat: "ביטוח · כללי", catLabel: "כללי", aum: 20, basis: "own", a: 0, b: [0.2, 0.3, 0.1, 0, 0.1] },
    { id: 4, ds: "insurance", name: "ד מניות", product: "פוליסה", cat: "ביטוח · מניות", catLabel: "מניות", aum: 20, basis: "own", a: 0, b: [0.5, 0.5, 0, 0, 0] },
  ],
};
function fakeCkan() {
  const rows = [];
  for (const [id, ret] of [[1, 0.8], [2, 0.5], [3, 0.6]]) {
    for (let y = 2020; y <= 2026; y++) for (let m = 1; m <= 12; m++) {
      if (y === 2026 && m > 11) continue;
      rows.push({ FUND_ID: id, REPORT_PERIOD: y * 100 + m, MONTHLY_YIELD: y === 2022 && id === 1 ? -1 : ret, YEAR_TO_DATE_YIELD: ret * 10, YIELD_TRAILING_3_YRS: ret * 40, YIELD_TRAILING_5_YRS: ret * 60, STANDARD_DEVIATION: 5 + id, SHARPE_RATIO: 1 - id / 10, AVG_ANNUAL_MANAGEMENT_FEE: 0.8 + id / 100, LIQUID_ASSETS_PERCENT: 80, STOCK_MARKET_EXPOSURE: 45, FOREIGN_EXPOSURE: 55, FOREIGN_CURRENCY_EXPOSURE: 20, TOTAL_ASSETS: 1000, PARENT_COMPANY_NAME: "חברה" });
    }
  }
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = new URL(url);
    const ids = JSON.parse(u.searchParams.get("filters")).FUND_ID;
    const offset = Number(u.searchParams.get("offset"));
    // the current file only: older files are empty in this fake
    const isCurrent = u.searchParams.get("resource_id") === "c6c62cc7-fe02-4b18-8f3e-813abfbb4647";
    const all = isCurrent ? rows.filter((r) => ids.includes(r.FUND_ID)) : [];
    const page = all.slice(offset, offset + Number(u.searchParams.get("limit")));
    return { ok: true, json: async () => ({ success: true, result: { records: page, total: all.length } }) };
  };
  return { fetchImpl, calls: () => calls };
}

test("peerGroup: same dataset, product and track type", () => {
  assert.deepEqual(peerGroup(FUNDS.funds[0], FUNDS.funds).map((f) => f.id), [1, 2, 3]);
});

test("createTrackCard: official figures, peer ranks, consistency, talking points; cached", async () => {
  const { fetchImpl, calls } = fakeCkan();
  const cards = createTrackCard({ fetchImpl, loadFunds: () => FUNDS, now: () => new Date("2026-12-21T10:00:00Z") });
  const c = await cards.build({ dataset: "insurance", fundId: 1, includeEstimate: false });
  assert.equal(c.official.period, "202611");
  assert.equal(c.peers.count, 3);
  assert.deepEqual(c.peers.ranks.ytd, { rank: 1, of: 3 });
  assert.deepEqual(c.peers.ranks.sd, { rank: 1, of: 3 }); // lowest volatility is best
  assert.deepEqual(c.peers.ranks.fee, { rank: 1, of: 3 });
  assert.equal(c.peers.table[0].self, true);
  assert.deepEqual(c.consistency.years.map((y) => y.year), ["2021", "2022", "2023", "2024", "2025"]);
  assert.equal(c.consistency.years.find((y) => y.year === "2022").rank, 3);
  assert.equal(c.consistency.topHalf, 4);
  assert.ok(c.consistency.maxDrawdown.depth < -11);
  assert.equal(c.sinceOfficial, null);
  assert.equal(c.holdings.now.illiquid, 20);
  assert.equal(c.holdings.threeYearsAgo.period, "202311");
  assert.equal(c.holdings.yearAgo.period, "202511");
  assert.deepEqual(c.holdings.illiquidRank, { rank: 1, of: 3 });
  assert.ok(c.talkingPoints.some((p) => /לא סחירים/.test(p)));
  assert.ok(c.talkingPoints.some((p) => /מקום 1/.test(p)));
  assert.ok(!c.talkingPoints.join(" ").match(/מומלץ|כדאי/));
  const before = calls();
  await cards.build({ dataset: "insurance", fundId: 2, includeEstimate: false });
  assert.equal(calls(), before, "the peer group is cached");
});

test("createTrackCard: unknown track and data outage give clear errors", async () => {
  const cards = createTrackCard({ fetchImpl: async () => { throw new Error("fetch failed"); }, loadFunds: () => FUNDS });
  await assert.rejects(cards.build({ fundId: 999 }), /לא נמצא/);
  await assert.rejects(cards.build({ fundId: 1, includeEstimate: false }), (e) => e.status === 502 && /data\.gov\.il/.test(e.message));
});

test("route /track-model/card validates input and returns the card", async (t) => {
  const app = express();
  app.use(express.json());
  const stub = { build: async (a) => ({ fundId: a.fundId, dataset: a.dataset }) };
  app.use("/api/ofek", createOfekRouter({ ledger: createLedger({ backend: memoryBackend() }), token: "secret", runResearch: async () => ({}), trackCard: stub }));
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/ofek/track-model/card`;
  const post = (body, auth = "Bearer secret") => fetch(base, { method: "POST", headers: { "Content-Type": "application/json", Authorization: auth }, body: JSON.stringify(body) });
  assert.equal((await post({ fundId: 50 }, "Bearer nope")).status, 401);
  assert.equal((await post({ fundId: "x" })).status, 400);
  assert.equal((await post({ fundId: 50, dataset: "crypto" })).status, 400);
  const r = await post({ fundId: 50, dataset: "insurance" });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).card, { fundId: 50, dataset: "insurance" });
});
