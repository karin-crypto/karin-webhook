"use strict";

/**
 * Data for the public weekly edition (המהדורה הכלכלית), behind Karin's approval.
 *
 * buildEditionBundle() assembles ONLY figures that may be published:
 *   - official monthly, year-to-date and 3/5-year returns per track type,
 *     from the Capital Market Authority (Gemel-Net, Pension-Net, Bituach-Net
 *     on data.gov.il) — medians across the tracks of each type;
 *   - Israeli government bond yields and inflation expectations from the
 *     Bank of Israel;
 *   - optionally (off by default, OFEK_EDITION_SCENARIO_MAP=1) the scenario map:
 *     how a given market move translated into each track type;
 *   - the record of the median general track since 1999 (official data).
 * It never includes early estimates, decline probabilities, warnings or
 * forecasts, and nothing derived from the index closes whose licence does
 * not cover publication.
 *
 * Nothing reaches the edition until it is approved: approve() records the
 * exact bundle in the append-only ledger, and the edition reads only the
 * latest approved bundle (latestApproved()).
 */

const crypto = require("crypto");
const { LedgerError, canonical } = require("./ledger");
const { requireApproval } = require("./indicators");
const { RESOURCES, fetchCkan } = require("./connectors/gemelnet");
const market = require("./connectors/market");
const tm = require("./track-model");
const forecastEngine = require("./track-forecast");

const CKAN = "https://data.gov.il/api/3/action/datastore_search";
const CACHE_MS = 6 * 3600e3;

// Track types shown in the edition, in display order.
const EDITION_CATEGORIES = [
  "גמל/השתלמות · כללי",
  "גמל/השתלמות · מניות",
  "גמל/השתלמות · עוקב S&P 500",
  "גמל/השתלמות · אשראי ואג\"ח",
  "גמל/השתלמות · כספי (שקלי)",
  "גמל/השתלמות · עד 50",
  "גמל/השתלמות · 50–60",
  "גמל/השתלמות · 60 ומעלה",
  "פנסיה מקיפה · כללי",
  "פנסיה מקיפה · עד 50",
  "פנסיה מקיפה · 50–60",
  "פנסיה מקיפה · 60 ומעלה",
  "ביטוח · כללי",
  "ביטוח · מניות",
  "ביטוח · עוקב S&P 500",
];
// Scenario map rows: the main types only, to keep the table readable.
const SCENARIO_CATEGORIES = [
  "גמל/השתלמות · כללי",
  "גמל/השתלמות · מניות",
  "גמל/השתלמות · עוקב S&P 500",
  "גמל/השתלמות · אשראי ואג\"ח",
  "גמל/השתלמות · 60 ומעלה",
  "ביטוח · כללי",
];
const MIN_TRACKS = 5;
// The scenario map is derived from monthly closes of market indices whose licence may not
// cover publication, so it is left out of the bundle unless explicitly switched on.
const BASELINE_MAX_AGE_DAYS = 45;
// Official and Bank of Israel data older than this (from the end of the month they describe) is not approved.
const FRESHNESS_MAX_DAYS = 90;
// A preview can be approved only within an hour of being built.
const PREVIEW_MAX_AGE_MS = 3600e3;

const SOURCES = [
  { id: "cma_gemelnet", name: "רשות שוק ההון — גמל-נט, פנסיה-נט, ביטוח-נט (data.gov.il)", rating: "A" },
  { id: "boi_yield_curve", name: "בנק ישראל — עקום תשואות ממשלתי וציפיות אינפלציה", rating: "A" },
];

// "+ 0" turns -0 into 0, so a bundle hashes the same before and after it is stored
const round = (x, d = 2) => (Number.isFinite(x) ? Number(x.toFixed(d)) + 0 : null);
const median = (a) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

/** Latest REPORT_PERIOD in a dataset (YYYYMM as a number). */
async function latestPeriod(resourceId, fetchImpl) {
  const params = new URLSearchParams({ resource_id: resourceId, limit: "1", sort: "REPORT_PERIOD desc", fields: "REPORT_PERIOD" });
  const res = await fetchImpl(`${CKAN}?${params}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`data.gov.il ${res.status}`);
  const body = await res.json();
  const rec = body && body.success && body.result && Array.isArray(body.result.records) ? body.result.records[0] : null;
  const p = rec ? Number(rec.REPORT_PERIOD) : NaN;
  if (!Number.isInteger(p)) throw new Error("data.gov.il: לא נמצא חודש דיווח אחרון");
  return p;
}

/**
 * Official returns of the latest reported month, by track type.
 * `categoryOf(dataset, fundId)` maps a track to its type (from the stored model file).
 */
async function officialReturnsByType({ categoryOf, fetchImpl = fetch } = {}) {
  // 1. each dataset's latest month; a dataset that cannot be read is left out and named
  const latest = {};
  const unavailable = [];
  for (const ds of Object.keys(RESOURCES)) {
    try { latest[ds] = await latestPeriod(RESOURCES[ds], fetchImpl); } catch { unavailable.push(ds); }
  }
  if (!Object.keys(latest).length) throw new Error("data.gov.il: אף מאגר של רשות שוק ההון לא זמין כרגע");
  // 2. one month for the whole table: the latest month every readable dataset has published
  const period = Math.min(...Object.values(latest));
  const byCat = new Map();
  for (const ds of Object.keys(latest)) {
    let records;
    try {
      ({ records } = await fetchCkan({ resourceId: RESOURCES[ds], filters: { REPORT_PERIOD: period }, maxRows: 5000, pageSize: 5000, fetchImpl }));
    } catch { unavailable.push(ds); continue; }
    for (const r of records || []) {
      const cat = categoryOf(ds, Number(r.FUND_ID));
      if (!cat || !EDITION_CATEGORIES.includes(cat)) continue;
      if (!byCat.has(cat)) byCat.set(cat, []);
      byCat.get(cat).push(r);
    }
  }
  const missing = [];
  const rows = EDITION_CATEGORIES.map((cat) => {
    const recs = (byCat.get(cat) || []).filter((r) => Number(r.REPORT_PERIOD) === period && Number.isFinite(num(r.MONTHLY_YIELD)));
    if (recs.length < MIN_TRACKS) { missing.push({ category: cat, tracks: recs.length }); return null; }
    const pick = (f) => round(median(recs.map((r) => num(r[f]))));
    const count = (f) => recs.filter((r) => Number.isFinite(num(r[f]))).length;
    const [product, type] = cat.split(" · ");
    return {
      category: cat, product, type, tracks: recs.length, tracksWithFiveYears: count("AVG_ANNUAL_YIELD_TRAILING_5YRS"),
      month: pick("MONTHLY_YIELD"),
      yearToDate: pick("YEAR_TO_DATE_YIELD"),
      threeYearsAnnual: pick("AVG_ANNUAL_YIELD_TRAILING_3YRS"),
      fiveYearsAnnual: pick("AVG_ANNUAL_YIELD_TRAILING_5YRS"),
      averageFee: pick("AVG_ANNUAL_MANAGEMENT_FEE"),
    };
  }).filter(Boolean);
  return {
    period: String(period),
    latestByDataset: Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, String(v)])),
    unavailable: [...new Set(unavailable)],
    completeness: { expected: EDITION_CATEGORIES.length, present: rows.length, minTracks: MIN_TRACKS, categories: EDITION_CATEGORIES, missing },
    rows,
  };
}

function scenarioMap(baseline) {
  const cats = SCENARIO_CATEGORIES.map((c) => baseline.categories.find((x) => x.category === c)).filter(Boolean);
  return {
    label: "המחשה משוערת, לא תחזית",
    baseline: { computedAt: baseline.computedAt || null, dataThrough: baseline.dataThrough || null },
    scenarios: Object.entries(tm.SCENARIOS).map(([key, s]) => ({ key, description: s.he })),
    rows: cats.map((c) => ({ category: c.category, impacts: Object.fromEntries(Object.keys(tm.SCENARIOS).map((k) => [k, round(tm.scenarioImpact(c, k).impact, 1)])) })),
    note: "השפעה משוערת בנקודות אחוז אם התרחיש מתממש בתוך חודש, לפי הרגישות של כל סוג מסלול בחמש השנים האחרונות. חישוב לפי העבר, לא תחזית.",
  };
}

function generalTrackRecord() {
  const g = forecastEngine.GENERAL_TRACK_RECORD;
  return {
    period: g.period,
    windows: g.windows,
    note: "מה שקרה בפועל במסלול כללי חציוני בקופות גמל ובקרנות השתלמות, לפי נתוני רשות שוק ההון, לפני דמי ניהול. תיאור העבר, לא תחזית.",
  };
}

/** Days from the last day of a YYYYMM / YYYY-MM month to `today`; null when the month cannot be read. */
function monthAgeDays(value, today) {
  const m = /^(\d{4})-?(\d{2})$/.exec(String(value == null ? "" : value));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
  const end = Date.UTC(Number(m[1]), Number(m[2]), 0); // day 0 of the next month = last day of this one
  return (today.getTime() - end) / 864e5;
}

/**
 * Reasons a bundle must not be approved. An empty list means it is complete.
 * Checked on the server at approval time; there is no way to override it.
 * `builtAt` (ms) is when the preview was built; omit it to skip the age check.
 */
function approvalBlockers(bundle, today = new Date(), builtAt = null) {
  const out = [];
  if (builtAt !== null && today.getTime() - builtAt > PREVIEW_MAX_AGE_MS) out.push("התצוגה המקדימה בת יותר משעה. יש לרענן אותה לפני האישור");
  const o = bundle && bundle.officialReturns;
  if (!o || !Array.isArray(o.rows)) return [...out, "חסרות התשואות הרשמיות"];
  const c = o.completeness;
  if (!c || c.present !== c.expected || o.rows.length !== EDITION_CATEGORIES.length) {
    const names = ((c && c.missing) || []).map((m) => `${m.category} (${m.tracks} מסלולים)`).join("; ");
    out.push(`חסרים סוגי מסלולים: ${o.rows.length} מתוך ${EDITION_CATEGORIES.length}${names ? ` — ${names}` : ""}`);
  }
  if (o.unavailable && o.unavailable.length) out.push(`מאגרים של רשות שוק ההון לא זמינים: ${o.unavailable.join(", ")}`);
  const noMonth = o.rows.filter((r) => !Number.isFinite(r.month)).map((r) => r.category);
  if (noMonth.length) out.push(`חסרה תשואה חודשית: ${noMonth.join("; ")}`);
  const noYtd = o.rows.filter((r) => !Number.isFinite(r.yearToDate)).map((r) => r.category);
  if (noYtd.length) out.push(`חסרה תשואה מתחילת השנה: ${noYtd.join("; ")}`);
  const age = monthAgeDays(o.period, today);
  if (age === null) out.push("לא ידוע חודש הדיווח של הנתונים הרשמיים");
  else if (age > FRESHNESS_MAX_DAYS) out.push(`הנתונים הרשמיים ישנים מ-${FRESHNESS_MAX_DAYS} יום (חודש דיווח ${o.period})`);
  const y = bundle.israelYields;
  if (!y) out.push("חסרים נתוני בנק ישראל (תשואות אג\"ח וציפיות אינפלציה)");
  else {
    if (!Number.isFinite(y.inflationExpectation10y)) out.push("חסרות ציפיות אינפלציה לעשר שנים (בנק ישראל)");
    if (!Number.isFinite(y.y5) || !Number.isFinite(y.y10)) out.push("חסרות תשואות אג\"ח ממשלתי (בנק ישראל)");
    const yAge = monthAgeDays(y.asOf, today);
    if (yAge === null) out.push("לא ידוע תאריך נתוני בנק ישראל");
    else if (yAge > FRESHNESS_MAX_DAYS) out.push(`נתוני בנק ישראל ישנים מ-${FRESHNESS_MAX_DAYS} יום (נכון ל-${y.asOf})`);
  }
  const sm = bundle.scenarioMap;
  if (sm) {
    const at = sm.baseline && sm.baseline.computedAt ? Date.parse(sm.baseline.computedAt) : NaN;
    if (!Number.isFinite(at)) out.push("לא ידוע תאריך החישוב של מפת התרחישים");
    else if ((today.getTime() - at) / 864e5 > BASELINE_MAX_AGE_DAYS) out.push(`בסיס מפת התרחישים ישן מ-${BASELINE_MAX_AGE_DAYS} יום (חושב ב-${sm.baseline.computedAt})`);
  }
  return out;
}

function hashBundle(bundle) {
  return crypto.createHash("sha256").update(canonical(bundle)).digest("hex");
}

function createEditionFeed({ ledger, loadBaseline, loadFunds, fetchImpl = fetch, now = () => new Date(), includeScenarioMap = process.env.OFEK_EDITION_SCENARIO_MAP === "1" } = {}) {
  let cache = null; // { at, bundle, hash }

  const categoryOf = (() => {
    let map = null;
    return (ds, id) => {
      if (!map) map = new Map(loadFunds().funds.filter((f) => f.cat).map((f) => [`${f.ds}:${f.id}`, f.cat]));
      return map.get(`${ds}:${id}`) || null;
    };
  })();

  const withBlockers = (c) => { const blockers = approvalBlockers(c.bundle, now(), c.at); return { ...c, blockers, approvable: blockers.length === 0 }; };

  async function build({ fresh = false } = {}) {
    if (!fresh && cache && now().getTime() - cache.at < CACHE_MS) return withBlockers(cache);
    const [official, yields] = await Promise.all([
      officialReturnsByType({ categoryOf, fetchImpl }),
      market.fetchYieldCurve({ fetchImpl, today: now() }).catch(() => null),
    ]);
    const bundle = {
      version: 1,
      officialReturns: { ...official, basis: "חציון המסלולים מכל סוג, תשואה ברוטו לפני דמי ניהול, כפי שדווחה לרשות שוק ההון", source: SOURCES[0].name },
      israelYields: yields ? { asOf: yields.asOf, y5: round(yields.y5), y10: round(yields.y10), inflationExpectation10y: round(yields.inflation), source: SOURCES[1].name } : null,
      scenarioMap: includeScenarioMap ? scenarioMap(loadBaseline()) : null,
      generalTrackRecord: generalTrackRecord(),
      sources: SOURCES,
      excluded: "לא כלול: אומדנים מוקדמים, סיכויים לירידה, התרעות ותחזיות — אלה נשארים לשימוש פנימי.",
      disclaimer: "מידע כללי בלבד. אינו ייעוץ או המלצה, ואינו מביא בחשבון את צרכיכם האישיים. תשואת עבר אינה מבטיחה תשואה בעתיד.",
    };
    cache = { at: now().getTime(), bundle, hash: hashBundle(bundle) };
    return withBlockers(cache);
  }

  async function approve({ hash, approval } = {}) {
    const ap = requireApproval(approval, "אישור נתונים למהדורה");
    if (!/^[0-9a-f]{64}$/.test(String(hash || ""))) throw new LedgerError("hash: מזהה הנתונים שאושרו בתצוגה המקדימה");
    if (!cache || cache.hash !== hash) throw new LedgerError("הנתונים השתנו מאז התצוגה המקדימה. יש לרענן את התצוגה ולאשר שוב.", 409);
    if (now().getTime() - cache.at > PREVIEW_MAX_AGE_MS) throw new LedgerError("התצוגה המקדימה בתוקף לשעה אחת ופגה. יש לרענן אותה ולאשר שוב.", 409);
    const blockers = approvalBlockers(cache.bundle, now(), cache.at);
    if (blockers.length) throw new LedgerError(`אי אפשר לאשר חבילה חלקית. ${blockers.join(". ")}.`, 422);
    const bundle = cache.bundle;
    return ledger.appendEntry(() => ({
      id: `ed_${crypto.randomUUID()}`, type: "edition_feed_approved", recordedAt: now().toISOString(),
      bundleHash: hash, approvedBy: ap.approvedBy, approvedAt: ap.approvedAt, bundle,
    }));
  }

  async function latestApproved() {
    const all = (await ledger.entries()).filter((e) => e.type === "edition_feed_approved");
    const e = all[all.length - 1];
    return e ? { approvedAt: e.approvedAt, recordedAt: e.recordedAt, bundleHash: e.bundleHash, bundle: e.bundle } : null;
  }

  return { build, approve, latestApproved };
}

module.exports = { createEditionFeed, officialReturnsByType, hashBundle, approvalBlockers, BASELINE_MAX_AGE_DAYS, FRESHNESS_MAX_DAYS, PREVIEW_MAX_AGE_MS, EDITION_CATEGORIES, SCENARIO_CATEGORIES };
