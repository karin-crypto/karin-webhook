"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const { createLedger, memoryBackend } = require("../ofek/ledger");
const { createEditionFeed, EDITION_CATEGORIES, approvalBlockers } = require("../ofek/edition-feed");
const { createOfekRouter, createEditionFeedRouter } = require("../ofek/routes");
const { RESOURCES } = require("../ofek/connectors/gemelnet");
const market = require("../ofek/connectors/market");
const trackService = require("../ofek/track-service");

// Six general provident tracks, four equity tracks (too few to publish), one pension general track.
const FUNDS = {
  funds: [
    ...[1, 2, 3, 4, 5, 6].map((id) => ({ id, ds: "gemel", cat: "גמל/השתלמות · כללי" })),
    ...[11, 12, 13, 14].map((id) => ({ id, ds: "gemel", cat: "גמל/השתלמות · מניות" })),
    { id: 21, ds: "pension", cat: "פנסיה מקיפה · כללי" },
  ],
};
const ROWS = {
  gemel: [
    ...[1, 2, 3, 4, 5, 6].map((id) => ({ FUND_ID: id, REPORT_PERIOD: 202610, MONTHLY_YIELD: id / 10, YEAR_TO_DATE_YIELD: id, AVG_ANNUAL_YIELD_TRAILING_3YRS: 10, AVG_ANNUAL_YIELD_TRAILING_5YRS: 6, AVG_ANNUAL_MANAGEMENT_FEE: 0.5 })),
    ...[11, 12, 13, 14].map((id) => ({ FUND_ID: id, REPORT_PERIOD: 202610, MONTHLY_YIELD: -1, YEAR_TO_DATE_YIELD: 9 })),
    { FUND_ID: 99, REPORT_PERIOD: 202610, MONTHLY_YIELD: 50 }, // a track with no type is ignored
  ],
  pension: [{ FUND_ID: 21, REPORT_PERIOD: 202610, MONTHLY_YIELD: -0.7 }],
  insurance: [],
};

function fakeFetch() {
  const byResource = Object.fromEntries(Object.entries(RESOURCES).map(([ds, id]) => [id, ds]));
  return async (url) => {
    const u = new URL(url);
    if (u.hostname !== "data.gov.il") return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
    const ds = byResource[u.searchParams.get("resource_id")];
    const rows = ROWS[ds] || [];
    if (u.searchParams.get("sort")) {
      return { ok: true, json: async () => ({ success: true, result: { records: [{ REPORT_PERIOD: 202610 }], total: 1 } }) };
    }
    const filters = JSON.parse(u.searchParams.get("filters") || "{}");
    const recs = rows.filter((r) => !filters.REPORT_PERIOD || r.REPORT_PERIOD === filters.REPORT_PERIOD);
    const offset = Number(u.searchParams.get("offset") || 0);
    return { ok: true, json: async () => ({ success: true, result: { records: recs.slice(offset), total: recs.length } }) };
  };
}

const NOW = new Date("2026-12-13T08:00:00Z"); // a fixed "today", so the freshness limits do not depend on the real date
const make = (over = {}) => {
  market._clearCache();
  const ledger = createLedger({ backend: memoryBackend() });
  const feed = createEditionFeed({ ledger, loadBaseline: trackService.loadBaseline, loadFunds: () => FUNDS, fetchImpl: fakeFetch(), now: () => NOW, ...over });
  return { ledger, feed };
};
const approval = { approvedBy: "karin", approvedAt: "2026-12-12T10:00:00Z" };

// A complete month: every one of the 15 track types with 5 tracks, plus Bank of Israel yields.
const FULL_FUNDS = { funds: [] };
const FULL_ROWS = { gemel: [], pension: [], insurance: [] };
EDITION_CATEGORIES.forEach((cat, i) => {
  const ds = cat.startsWith("גמל") ? "gemel" : cat.startsWith("פנסיה") ? "pension" : "insurance";
  for (let k = 1; k <= 5; k++) {
    const id = (i + 1) * 100 + k;
    FULL_FUNDS.funds.push({ id, ds, cat });
    FULL_ROWS[ds].push({ FUND_ID: id, REPORT_PERIOD: 202610, MONTHLY_YIELD: k / 10, YEAR_TO_DATE_YIELD: k, AVG_ANNUAL_YIELD_TRAILING_3YRS: 8, AVG_ANNUAL_YIELD_TRAILING_5YRS: 6, AVG_ANNUAL_MANAGEMENT_FEE: 0.5 });
  }
});
const BOI_CSV = ["SERIES_CODE,TIME_PERIOD,OBS_VALUE", "ZC_TSB_ZND_05Y_MA,2026-11,3.9", "ZC_TSB_ZND_10Y_MA,2026-11,4.3", "EXP_EXB_ZD_10Y_MA,2026-11,2.4"].join("\n");
function fullFetch({ boi = true, down = [], csv = BOI_CSV } = {}) {
  const byResource = Object.fromEntries(Object.entries(RESOURCES).map(([ds, id]) => [id, ds]));
  return async (url) => {
    const u = new URL(url);
    if (u.hostname.endsWith("boi.gov.il")) return boi ? { ok: true, status: 200, text: async () => csv } : { ok: false, status: 503, text: async () => "" };
    const ds = byResource[u.searchParams.get("resource_id")];
    if (u.hostname !== "data.gov.il" || down.includes(ds)) return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
    if (u.searchParams.get("sort")) return { ok: true, json: async () => ({ success: true, result: { records: [{ REPORT_PERIOD: 202610 }], total: 1 } }) };
    const recs = FULL_ROWS[ds].slice(Number(u.searchParams.get("offset") || 0));
    return { ok: true, json: async () => ({ success: true, result: { records: recs, total: recs.length } }) };
  };
}
const makeFull = (over = {}) => make({ loadFunds: () => FULL_FUNDS, fetchImpl: fullFetch(), ...over });

test("edition feed: official medians per track type, thin types left out, nothing internal", async () => {
  const { feed } = make();
  const { bundle, hash } = await feed.build();
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(bundle.officialReturns.period, "202610");
  assert.deepEqual(bundle.officialReturns.rows.map((r) => r.category), ["גמל/השתלמות · כללי"]); // 4 equity tracks and 1 pension track are too few
  const g = bundle.officialReturns.rows[0];
  assert.equal(g.tracks, 6);
  assert.equal(g.month, 0.35); // median of 0.1 … 0.6
  assert.equal(g.yearToDate, 3.5);
  assert.equal(g.averageFee, 0.5);
  assert.equal(bundle.israelYields, null); // the Bank of Israel was unreachable: left out, not invented
  assert.equal(bundle.scenarioMap, null); // left out until the licence question is settled
  assert.equal(bundle.officialReturns.completeness.present, 1);
  assert.equal(bundle.officialReturns.completeness.expected, 15);
  assert.ok(bundle.generalTrackRecord.windows["5y"]);
  assert.ok(EDITION_CATEGORIES.includes("ביטוח · כללי"));
  const text = JSON.stringify(bundle);
  for (const internal of ["estimate", "probability", "earlyWarning", "forecast", "Globes", "גלובס"]) assert.equal(text.includes(internal), false, internal);
});

test("edition feed: datasets on different months share the earliest month; a failing dataset is named, not fatal", async () => {
  // Gemel-Net has published November, Bituach-Net is still on October; Pension-Net is down
  const rows = {
    gemel: [
      ...[1, 2, 3, 4, 5, 6].map((id) => ({ FUND_ID: id, REPORT_PERIOD: 202611, MONTHLY_YIELD: -1 })),
      ...[1, 2, 3, 4, 5, 6].map((id) => ({ FUND_ID: id, REPORT_PERIOD: 202610, MONTHLY_YIELD: id / 10 })),
    ],
    insurance: [31, 32, 33, 34, 35].map((id) => ({ FUND_ID: id, REPORT_PERIOD: 202610, MONTHLY_YIELD: 0.2 })),
  };
  const latest = { gemel: 202611, insurance: 202610 };
  const funds = { funds: [...FUNDS.funds, ...[31, 32, 33, 34, 35].map((id) => ({ id, ds: "insurance", cat: "ביטוח · כללי" }))] };
  const byResource = Object.fromEntries(Object.entries(RESOURCES).map(([ds, id]) => [id, ds]));
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const ds = byResource[u.searchParams.get("resource_id")];
    if (u.hostname !== "data.gov.il" || ds === "pension") return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
    if (u.searchParams.get("sort")) return { ok: true, json: async () => ({ success: true, result: { records: [{ REPORT_PERIOD: latest[ds] }] } }) };
    const f = JSON.parse(u.searchParams.get("filters") || "{}");
    const recs = rows[ds].filter((r) => r.REPORT_PERIOD === f.REPORT_PERIOD).slice(Number(u.searchParams.get("offset") || 0));
    return { ok: true, json: async () => ({ success: true, result: { records: recs, total: recs.length } }) };
  };
  const { feed } = make({ loadFunds: () => funds, fetchImpl });
  const { bundle } = await feed.build();
  const o = bundle.officialReturns;
  assert.equal(o.period, "202610");
  assert.deepEqual(o.unavailable, ["pension"]);
  assert.deepEqual(o.latestByDataset, { gemel: "202611", insurance: "202610" });
  assert.deepEqual(o.rows.map((r) => r.category), ["גמל/השתלמות · כללי", "ביטוח · כללי"]); // provident funds are kept, at October
  assert.equal(o.rows[0].month, 0.35);
  assert.equal(bundle.generalTrackRecord.afterDeclines, undefined); // decline frequencies stay internal
  // every dataset down: the preview fails rather than publishing an empty table
  const down = make({ fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "" }) });
  await assert.rejects(down.feed.build(), /אף מאגר/);
});

test("edition feed: approval is required, must match the preview, and is what the edition reads", async () => {
  const { feed, ledger } = makeFull();
  assert.equal(await feed.latestApproved(), null);
  const { hash, bundle } = await feed.build();
  await assert.rejects(feed.approve({ hash }), (e) => e.status === 403);
  await assert.rejects(feed.approve({ hash: "0".repeat(64), approval }), (e) => e.status === 409);
  const entry = await feed.approve({ hash, approval });
  assert.equal(entry.type, "edition_feed_approved");
  const live = await feed.latestApproved();
  assert.equal(live.bundleHash, hash);
  assert.deepEqual(live.bundle, bundle);
  assert.equal((await ledger.verify()).ok, true);
});

test("edition feed routes: own token, approved data only; admin preview and approve", async () => {
  const { feed, ledger } = makeFull();
  const app = express();
  app.use(express.json());
  app.use("/api/ofek-feed", createEditionFeedRouter({ editionFeed: feed, token: "edition-token", adminToken: "admin-token" }));
  app.use("/api/ofek", createOfekRouter({ ledger, token: "admin-token", editionFeed: feed, runResearch: async () => ({}) }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token, body } = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await call("/api/ofek-feed/edition")).status, 401);
    assert.equal((await call("/api/ofek-feed/edition", { token: "admin-token" })).status, 401); // the admin token does not open the feed
    assert.equal((await call("/api/ofek/edition-feed/preview", { token: "edition-token" })).status, 401); // nor the reverse
    const before = await (await call("/api/ofek-feed/edition", { token: "edition-token" })).json();
    assert.equal(before.bundle, null);
    const preview = await (await call("/api/ofek/edition-feed/preview", { token: "admin-token" })).json();
    assert.equal(preview.approved, null);
    const ok = await call("/api/ofek/edition-feed/approve", { token: "admin-token", body: { hash: preview.hash, approval } });
    assert.equal(ok.status, 201);
    const after = await (await call("/api/ofek-feed/edition", { token: "edition-token" })).json();
    assert.equal(after.approved.bundleHash, preview.hash);
    assert.equal(after.bundle.officialReturns.period, "202610");
    const again = await (await call("/api/ofek/edition-feed/preview", { token: "admin-token" })).json();
    assert.equal(again.approved.same, true);
  } finally {
    server.close();
  }
});

test("edition feed: a token equal to the admin token keeps the feed off", async () => {
  const { feed } = make();
  const app = express();
  app.use("/api/ofek-feed", createEditionFeedRouter({ editionFeed: feed, token: "same", adminToken: "same" }));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/ofek-feed/edition`, { headers: { authorization: "Bearer same" } });
    assert.equal(r.status, 503);
  } finally {
    server.close();
  }
});

test("edition feed: no token configured means the feed is off", async () => {
  const { feed } = make();
  const app = express();
  app.use("/api/ofek-feed", createEditionFeedRouter({ editionFeed: feed, token: "", adminToken: "admin" }));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/ofek-feed/edition`, { headers: { authorization: "Bearer x" } });
    assert.equal(r.status, 503);
  } finally {
    server.close();
  }
});

test("edition feed: a complete bundle shows all 15 types and can be approved", async () => {
  const { feed } = makeFull();
  const b = await feed.build();
  assert.equal(b.approvable, true);
  assert.deepEqual(b.blockers, []);
  const o = b.bundle.officialReturns;
  assert.equal(o.rows.length, 15);
  assert.deepEqual(o.rows.map((r) => r.category), EDITION_CATEGORIES);
  assert.deepEqual(o.completeness, { expected: 15, present: 15, minTracks: 5, categories: EDITION_CATEGORIES, missing: [] });
  assert.ok(b.bundle.israelYields && b.bundle.israelYields.y10 === 4.3);
});

test("edition feed: a partial bundle is refused by the server and nothing is written", async () => {
  const { feed, ledger } = make(); // one type out of 15, no Bank of Israel
  const b = await feed.build();
  assert.equal(b.approvable, false);
  assert.ok(b.blockers.some((t) => t.includes("חסרים סוגי מסלולים: 1 מתוך 15")));
  assert.ok(b.blockers.some((t) => t.includes("בנק ישראל")));
  await assert.rejects(feed.approve({ hash: b.hash, approval }), (e) => e.status === 422 && /חבילה חלקית/.test(e.message));
  assert.equal(await feed.latestApproved(), null);
  assert.equal((await ledger.entries()).length, 0);
});

test("edition feed: a missing dataset, or missing Bank of Israel data, blocks approval on its own", async () => {
  for (const [over, re] of [
    [{ fetchImpl: fullFetch({ down: ["pension"] }) }, /לא זמינים: pension|חסרים סוגי מסלולים/],
    [{ fetchImpl: fullFetch({ boi: false }) }, /בנק ישראל/],
  ]) {
    const { feed } = makeFull(over);
    const b = await feed.build();
    assert.equal(b.approvable, false);
    assert.ok(b.blockers.some((t) => re.test(t)), b.blockers.join("|"));
    await assert.rejects(feed.approve({ hash: b.hash, approval }), (e) => e.status === 422);
  }
});

test("edition feed: scenario map is optional; when present its baseline must be fresh", async () => {
  const day = new Date("2026-12-13T08:00:00Z");
  const fresh = makeFull({ includeScenarioMap: true, now: () => day });
  const b = await fresh.feed.build();
  const sm = b.bundle.scenarioMap;
  assert.equal(sm.label, "המחשה משוערת, לא תחזית");
  assert.ok(sm.baseline.computedAt && sm.baseline.dataThrough);
  assert.ok(sm.rows.length >= 1 && sm.rows.every((r) => Object.keys(r.impacts).length === sm.scenarios.length));
  assert.equal(b.approvable, true);
  // the same baseline, months later: refused
  const old = makeFull({ includeScenarioMap: true, now: () => new Date("2027-02-15T08:00:00Z") });
  const o = await old.feed.build();
  assert.equal(o.approvable, false);
  assert.ok(o.blockers.some((t) => t.includes("ישן מ-45 יום")));
  await assert.rejects(old.feed.approve({ hash: o.hash, approval }), (e) => e.status === 422);
});

test("edition feed routes: preview reports blockers, approve of a partial bundle answers 422", async () => {
  const { feed, ledger } = make();
  const app = express();
  app.use(express.json());
  app.use("/api/ofek", createOfekRouter({ ledger, token: "admin-token", editionFeed: feed, runResearch: async () => ({}) }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", authorization: "Bearer admin-token" }, body: body ? JSON.stringify(body) : undefined });
  try {
    const p = await (await call("/api/ofek/edition-feed/preview")).json();
    assert.equal(p.approvable, false);
    assert.ok(p.blockers.length >= 1);
    const r = await call("/api/ofek/edition-feed/approve", { hash: p.hash, approval });
    assert.equal(r.status, 422);
    assert.equal((await r.json()).ok, false);
  } finally {
    server.close();
  }
});

const completeBundle = async () => structuredClone((await makeFull().feed.build()).bundle);

test("approval blockers: the complete bundle has none", async () => {
  assert.deepEqual(approvalBlockers(await completeBundle(), NOW), []);
});

test("approval blockers: a missing dataset blocks on its own (independent of the missing-types check)", async () => {
  const b = await completeBundle();
  b.officialReturns.unavailable = ["pension"]; // every row is present, only the dataset is reported as down
  const blockers = approvalBlockers(b, NOW);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0], /מאגרים של רשות שוק ההון לא זמינים: pension/);
});

test("approval blockers: missing inflation expectations, monthly return or year-to-date return", async () => {
  let b = await completeBundle();
  b.israelYields.inflationExpectation10y = null;
  assert.deepEqual(approvalBlockers(b, NOW).map((t) => /ציפיות אינפלציה/.test(t)), [true]);
  b = await completeBundle();
  b.officialReturns.rows[2].month = null;
  b.officialReturns.rows[3].yearToDate = null;
  const t = approvalBlockers(b, NOW);
  assert.equal(t.length, 2);
  assert.ok(t.some((x) => x.includes("חסרה תשואה חודשית") && x.includes(b.officialReturns.rows[2].category)));
  assert.ok(t.some((x) => x.includes("חסרה תשואה מתחילת השנה") && x.includes(b.officialReturns.rows[3].category)));
  // through the real feed: Bank of Israel answers without the inflation series
  const csv = ["SERIES_CODE,TIME_PERIOD,OBS_VALUE", "ZC_TSB_ZND_05Y_MA,2026-11,3.9", "ZC_TSB_ZND_10Y_MA,2026-11,4.3"].join("\n");
  const { feed } = makeFull({ fetchImpl: fullFetch({ csv }) });
  const built = await feed.build();
  assert.equal(built.approvable, false);
  await assert.rejects(feed.approve({ hash: built.hash, approval }), (e) => e.status === 422 && /ציפיות אינפלציה/.test(e.message));
});

test("approval blockers: official data and Bank of Israel data older than 90 days", async () => {
  // official month 10/2026 ends on 31.10: 43 days old on 13.12 (fine), 125 days old on 05.03.2027 (too old)
  assert.deepEqual(approvalBlockers(await completeBundle(), new Date("2026-12-13T08:00:00Z")), []);
  const late = approvalBlockers(await completeBundle(), new Date("2027-03-05T08:00:00Z")); // BoI month 11/2026 ends 30.11: 95 days
  assert.ok(late.some((t) => /הנתונים הרשמיים ישנים מ-90 יום/.test(t)));
  assert.ok(late.some((t) => /נתוני בנק ישראל ישנים מ-90 יום/.test(t)));
  // exactly the limit: 31.10 + 90 days = 29.01.2027 passes, the next day does not
  assert.equal(approvalBlockers(await completeBundle(), new Date("2027-01-29T00:00:00Z")).filter((t) => /הנתונים הרשמיים ישנים/.test(t)).length, 0);
  assert.equal(approvalBlockers(await completeBundle(), new Date("2027-01-30T00:00:00Z")).filter((t) => /הנתונים הרשמיים ישנים/.test(t)).length, 1);
  // stale Bank of Israel only, through the real feed
  const csv = ["SERIES_CODE,TIME_PERIOD,OBS_VALUE", "ZC_TSB_ZND_05Y_MA,2026-05,3.9", "ZC_TSB_ZND_10Y_MA,2026-05,4.3", "EXP_EXB_ZD_10Y_MA,2026-05,2.4"].join("\n");
  const { feed } = makeFull({ fetchImpl: fullFetch({ csv }) });
  const b = await feed.build();
  assert.equal(b.approvable, false);
  assert.deepEqual(b.blockers.map((t) => /נתוני בנק ישראל ישנים/.test(t)), [true]);
  // unreadable dates are refused too
  const x = await completeBundle();
  x.officialReturns.period = "abc"; x.israelYields.asOf = null;
  const bl = approvalBlockers(x, NOW);
  assert.ok(bl.some((t) => /חודש הדיווח/.test(t)) && bl.some((t) => /תאריך נתוני בנק ישראל/.test(t)));
});

test("edition feed: a preview can be approved only within an hour", async () => {
  let t = new Date("2026-12-13T08:00:00Z");
  const { feed, ledger } = makeFull({ now: () => t });
  const b = await feed.build();
  t = new Date(t.getTime() + 59 * 60e3);
  assert.equal((await feed.build()).approvable, true); // still within the hour
  // an hour and a minute later: the preview is shown as not approvable and the server answers 409
  t = new Date(new Date("2026-12-13T08:00:00Z").getTime() + 61 * 60e3);
  const old = await feed.build(); // served from the cache, which is older than an hour
  assert.equal(old.approvable, false);
  assert.ok(old.blockers.some((x) => /בת יותר משעה/.test(x)));
  await assert.rejects(feed.approve({ hash: b.hash, approval }), (e) => e.status === 409 && /שעה אחת/.test(e.message));
  assert.equal((await ledger.entries()).length, 0);
  // refreshing gives a new preview that can be approved
  const fresh = await feed.build({ fresh: true });
  assert.equal(fresh.approvable, true);
  assert.equal((await feed.approve({ hash: fresh.hash, approval })).type, "edition_feed_approved");
  // and approval at 59 minutes works
  const t0 = new Date("2026-12-13T09:00:00Z"); let t2 = t0;
  const again = makeFull({ now: () => t2 });
  const c = await again.feed.build(); t2 = new Date(t0.getTime() + 59 * 60e3);
  assert.equal((await again.feed.approve({ hash: c.hash, approval })).type, "edition_feed_approved");
});
