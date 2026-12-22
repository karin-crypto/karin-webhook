"use strict";

/**
 * Meeting card for one savings track: everything Karin needs in front of a
 * client, on one page.
 *
 *  - Official figures (Capital Market Authority, data.gov.il, open data):
 *    returns for the last month, year to date, 3 and 5 years, risk
 *    (standard deviation, Sharpe, alpha as reported), liquidity, exposures,
 *    fees.
 *  - Peer comparison: the same product and the same track type at every
 *    other company, at the same report month — rank and median per measure.
 *  - Consistency: calendar-year returns of the last five full years and the
 *    track's rank among its peers in each year; the deepest fall from a peak
 *    in the last five years (computed from the official monthly returns).
 *  - Since the last official month (internal only): the estimated move from
 *    the end of that month to the last trading day, split by market, from the
 *    Ofek track model and the index closes (licensed for private use only).
 *
 * Nothing here is a recommendation; the card says what happened and why.
 */

const gemelnet = require("./connectors/gemelnet");
const market = require("./connectors/market");
const trackService = require("./track-service");

const FACTOR_HE = { ta125: 'ת"א 125', spx: "S&P 500", usd: "הדולר", gov: 'אג"ח ממשלתיות', corp: 'אג"ח חברות' };
const INDEX_FACTORS = ["ta125", "spx", "gov", "corp"];
const CACHE_MS = 6 * 3600e3;
const YEARS = 5;

class TrackCardError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const num = (v) => (typeof v === "number" ? v : v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Number(x.toFixed(d)) + 0);
const period = (r) => String(r.REPORT_PERIOD || "").replace(/\D/g, "").slice(0, 6);
const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const monthHe = (p) => `${["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"][Number(p.slice(4)) - 1]} ${p.slice(0, 4)}`;
const lastDayOf = (p) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(4)), 0)).toISOString().slice(0, 10);
const minusDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
const dmy = (iso) => { const [y, m, d] = iso.split("-"); return `${+d}.${+m}.${y}`; };

/** Peers of a track: the same dataset, product and track type. */
function peerGroup(fund, funds) {
  const key = (f) => `${f.ds}|${f.product}|${f.cat || f.catLabel || ""}`;
  const k = key(fund);
  return funds.filter((f) => key(f) === k);
}

/** Rank of `value` among `values` (1 = best). `higherIsBetter` decides the order. */
function rankOf(value, values, higherIsBetter = true) {
  if (value == null) return null;
  const xs = values.filter((x) => x != null);
  const better = xs.filter((x) => (higherIsBetter ? x > value : x < value)).length;
  return { rank: better + 1, of: xs.length };
}

/** Calendar-year compounded returns from monthly rows { period, ret }. Full years only. */
function calendarYears(rows) {
  const by = new Map();
  for (const r of rows) {
    const y = r.period.slice(0, 4);
    if (!by.has(y)) by.set(y, []);
    by.get(y).push(r.ret);
  }
  const out = {};
  for (const [y, rets] of by) if (rets.length === 12) out[y] = (rets.reduce((g, r) => g * (1 + r / 100), 1) - 1) * 100;
  return out;
}

/** Deepest fall from a peak, in percent, over monthly rows (and when it happened). */
function maxDrawdown(rows) {
  let level = 1, peak = 1, peakAt = null, worst = 0, at = null, from = null;
  for (const r of rows) {
    level *= 1 + r.ret / 100;
    if (level > peak) { peak = level; peakAt = r.period; }
    const dd = (level / peak - 1) * 100;
    if (dd < worst) { worst = dd; at = r.period; from = peakAt; }
  }
  return { depth: round(worst), from, to: at };
}

/** Monthly rows per fund id from raw CKAN records (one row per period). */
function monthlyById(records) {
  const out = new Map();
  for (const r of records) {
    const id = Number(r.FUND_ID);
    const p = period(r);
    const ret = num(r.MONTHLY_YIELD);
    if (!Number.isInteger(id) || p.length !== 6 || ret == null) continue;
    if (!out.has(id)) out.set(id, new Map());
    out.get(id).set(p, { period: p, ret, rec: r });
  }
  return new Map([...out].map(([id, m]) => [id, [...m.values()].sort((a, b) => (a.period < b.period ? -1 : 1))]));
}

const pickOfficial = (rec) => ({
  period: period(rec),
  monthly: num(rec.MONTHLY_YIELD),
  ytd: num(rec.YEAR_TO_DATE_YIELD),
  y3: num(rec.YIELD_TRAILING_3_YRS),
  y5: num(rec.YIELD_TRAILING_5_YRS),
  avg3: num(rec.AVG_ANNUAL_YIELD_TRAILING_3YRS),
  avg5: num(rec.AVG_ANNUAL_YIELD_TRAILING_5YRS),
  sd: num(rec.STANDARD_DEVIATION),
  sharpe: num(rec.SHARPE_RATIO),
  alpha: num(rec.ALPHA),
  liquid: num(rec.LIQUID_ASSETS_PERCENT),
  equity: num(rec.STOCK_MARKET_EXPOSURE),
  foreign: num(rec.FOREIGN_EXPOSURE),
  fx: num(rec.FOREIGN_CURRENCY_EXPOSURE),
  fee: num(rec.AVG_ANNUAL_MANAGEMENT_FEE),
  depositFee: num(rec.AVG_DEPOSIT_FEE),
  assets: num(rec.TOTAL_ASSETS),
  company: rec.PARENT_COMPANY_NAME || null,
});

/** Exposures are reported as amounts in some files: express them as % of assets. */
function asPct(v, assets) {
  if (v == null) return null;
  if (assets && Math.abs(v) > 100) return round((v / assets) * 100, 1);
  return round(v, 1);
}

const MEASURES = [
  { key: "ytd", label: "מתחילת השנה", higher: true },
  { key: "y3", label: "3 שנים (מצטבר)", higher: true },
  { key: "y5", label: "5 שנים (מצטבר)", higher: true },
  { key: "sd", label: "תנודתיות (סטיית תקן)", higher: false },
  { key: "sharpe", label: "תשואה ביחס לסיכון (שארפ)", higher: true },
  { key: "fee", label: "דמי ניהול ממוצעים מהצבירה", higher: false },
];

/**
 * Market moves from the end of the last official month to the last trading
 * day before `today`, and their estimated effect on the track by factor.
 */
async function sinceOfficial({ betas, officialPeriod, fetchImpl, today = new Date() }) {
  const start = lastDayOf(officialPeriod);
  const end = minusDays(market.israelDate(today), 1);
  if (end <= start) return null;
  const opt = { ...(fetchImpl ? { fetchImpl } : {}), today };
  const moves = {}, dates = {};
  for (const f of INDEX_FACTORS) {
    const a = await market.fetchIndexClose({ factor: f, date: start.replace(/-/g, ""), ...opt });
    const b = await market.fetchIndexClose({ factor: f, date: end.replace(/-/g, ""), ...opt });
    moves[f] = (b.close / a.close - 1) * 100;
    dates[f] = b.date;
  }
  const usd = await market.fetchUsdIls({ from: minusDays(start, 10), to: end, ...(fetchImpl ? { fetchImpl } : {}) });
  const atStart = usd.filter((r) => r.date <= start).pop();
  const last = usd[usd.length - 1];
  if (atStart && last) { moves.usd = (last.rate / atStart.rate - 1) * 100; dates.usd = last.date; }
  const contributions = Object.keys(betas)
    .filter((f) => Number.isFinite(moves[f]))
    .map((f) => ({ factor: f, label: FACTOR_HE[f], move: round(moves[f]), effect: round(betas[f] * moves[f]) }))
    .sort((x, y) => Math.abs(y.effect) - Math.abs(x.effect));
  const effect = contributions.reduce((s, c) => s + c.effect, 0);
  const through = Object.values(dates).filter(Boolean).sort().pop() || end;
  return { from: start, through, effect: round(effect), contributions, internalOnly: true };
}

/** Plain Hebrew talking points for the meeting, from the card's numbers only. */
function talkingPoints(card) {
  const o = card.official;
  const pts = [];
  const pct = (v) => `${v < 0 ? "מינוס " : ""}${Math.abs(v).toFixed(1)}%`;
  if (o.ytd != null) pts.push(`מתחילת ${o.period.slice(0, 4)} ועד סוף ${monthHe(o.period)} המסלול השיג ${pct(o.ytd)}${card.peers.median.ytd != null && card.peers.ranks.ytd ? `, מול ${pct(card.peers.median.ytd)} בחציון של ${card.peers.ranks.ytd.of} מסלולים דומים (מקום ${card.peers.ranks.ytd.rank})` : ""}.`);
  if (o.y5 != null && card.peers.ranks.y5) pts.push(`בחמש שנים: ${pct(o.y5)} במצטבר — מקום ${card.peers.ranks.y5.rank} מתוך ${card.peers.ranks.y5.of}.`);
  const c = card.consistency;
  if (c && c.years.length) pts.push(`עקביות: בחצי העליון של המסלולים הדומים ב-${c.topHalf} מתוך ${c.years.length} השנים האחרונות.`);
  if (c && c.maxDrawdown && c.maxDrawdown.depth < 0) pts.push(`הירידה החדה ביותר בחמש השנים: ${pct(c.maxDrawdown.depth)} (משיא ב${monthHe(c.maxDrawdown.from || c.maxDrawdown.to)} עד ${monthHe(c.maxDrawdown.to)}).`);
  if (o.equity != null || o.foreign != null) pts.push(`איפה הכסף: ${o.equity != null ? `כ-${Math.round(o.equity)}% במניות` : ""}${o.equity != null && o.foreign != null ? ", " : ""}${o.foreign != null ? `כ-${Math.round(o.foreign)}% בחו"ל` : ""}${o.fx != null ? `, כ-${Math.round(o.fx)}% חשיפה למטבע חוץ` : ""}.`);
  const h = card.holdings;
  if (h && h.now && h.threeYearsAgo) {
    const ch = [];
    const d = (k, label) => { const a = h.threeYearsAgo[k], b = h.now[k]; if (a != null && b != null && Math.abs(b - a) >= 3) ch.push(`${label} ${b > a ? "עלה" : "ירד"} מ-${Math.round(a)}% ל-${Math.round(b)}%`); };
    d("equity", "החלק במניות"); d("foreign", 'החלק בחו"ל'); d("illiquid", "החלק הלא סחיר");
    if (ch.length) pts.push(`מה השתנה בשלוש שנים: ${ch.join("; ")}.`);
  }
  if (h && h.now && h.now.illiquid != null && h.illiquidMedian != null) pts.push(`נכסים לא סחירים (הלוואות, נדל"ן, השקעות פרטיות — שוויים מוערך ולא נקבע בבורסה): ${Math.round(h.now.illiquid)}% מהמסלול, מול ${Math.round(h.illiquidMedian)}% בחציון המסלולים הדומים.`);
  if (o.fee != null) pts.push(`דמי ניהול ממוצעים בפועל במסלול: ${o.fee.toFixed(2)}% מהצבירה (מה שהלקוח משלם תלוי בהסכם שלו).`);
  return pts;
}

/** The internal estimate since the last official month, as one sentence. */
function sinceText(card) {
  const o = card.official;
  const s = card.sinceOfficial;
  if (s && s.contributions.length) {
    const main = s.contributions.filter((x) => Math.abs(x.effect) >= 0.05 && Math.sign(x.effect) === Math.sign(s.effect)).slice(0, 2).map((x) => `${x.label} (${x.move > 0 ? "+" : ""}${x.move.toFixed(1)}%)`).join(" ו-");
    return `מאז סוף ${monthHe(o.period)} ועד ${dmy(s.through)}: הערכה של ${s.effect > 0 ? "עלייה" : "ירידה"} של כ-${Math.abs(s.effect).toFixed(1)}%${main ? `, בעיקר בגלל ${main}` : ""}. הערכה פנימית לפי רגישות המסלול לשווקים, לא תשואה רשמית.`;
  }
  return null;
}

function createTrackCard({ fetchImpl, now = () => new Date(), loadFunds = trackService.loadFunds } = {}) {
  const groupCache = new Map(); // peer-group key -> { at, records }

  async function groupRecords(dataset, ids) {
    const key = `${dataset}:${ids.slice().sort((a, b) => a - b).join(",")}`;
    const hit = groupCache.get(key);
    if (hit && now().getTime() - hit.at < CACHE_MS) return hit.records;
    const resources = [...gemelnet.HISTORY_RESOURCES[dataset], gemelnet.RESOURCES[dataset]];
    const records = [];
    for (const resourceId of resources) {
      // the newest history file reaches back far enough for five full years
      const ask = () => gemelnet.fetchCkan({ resourceId, filters: { FUND_ID: ids }, maxRows: 60000, pageSize: 5000, ...(fetchImpl ? { fetchImpl } : {}) });
      let got;
      try { got = await ask(); } catch { got = await ask(); } // data.gov.il drops a connection now and then: one retry
      records.push(...got.records);
    }
    groupCache.set(key, { at: now().getTime(), records });
    return records;
  }

  async function build({ dataset, fundId, includeEstimate = true } = {}) {
    const file = loadFunds();
    if (!file) throw new TrackCardError("קובץ המסלולים חסר", 500);
    const id = Number(fundId);
    const fund = file.funds.find((f) => f.id === id && (!dataset || f.ds === dataset));
    if (!fund) throw new TrackCardError("המסלול לא נמצא במאגר המסלולים");
    const peers = peerGroup(fund, file.funds);
    let raw;
    try { raw = await groupRecords(fund.ds, peers.map((p) => p.id)); } catch (e) { throw new TrackCardError(`מאגר רשות שוק ההון (data.gov.il) לא זמין כרגע: ${e.message}. נסו שוב בעוד דקה.`, 502); }
    const series = monthlyById(raw);
    const own = series.get(id);
    if (!own || !own.length) throw new TrackCardError("אין נתונים רשמיים למסלול הזה במאגרי רשות שוק ההון", 404);
    const last = own[own.length - 1];
    const o = pickOfficial(last.rec);
    o.equity = asPct(o.equity, o.assets); o.foreign = asPct(o.foreign, o.assets); o.fx = asPct(o.fx, o.assets);

    // peers at the same report month
    const atMonth = peers.map((p) => {
      const rows = series.get(p.id) || [];
      const row = rows.find((r) => r.period === o.period);
      if (!row) return null;
      const x = pickOfficial(row.rec);
      return { fundId: p.id, name: p.name, ...x };
    }).filter(Boolean);
    const ranks = {}, med = {};
    for (const m of MEASURES) {
      const vals = atMonth.map((x) => x[m.key]);
      ranks[m.key] = rankOf(o[m.key], vals, m.higher);
      med[m.key] = round(median(vals));
    }
    const table = atMonth
      .filter((x) => x.y5 != null || x.ytd != null)
      .sort((a, b) => (b.y5 ?? -1e9) - (a.y5 ?? -1e9))
      .map((x) => ({ fundId: x.fundId, name: x.name, ytd: x.ytd, y3: x.y3, y5: x.y5, sd: x.sd, sharpe: x.sharpe, fee: x.fee, assetsMillions: x.assets, self: x.fundId === id }));

    // consistency over the last five full calendar years
    const lastFull = Number(o.period.slice(4)) === 12 ? Number(o.period.slice(0, 4)) : Number(o.period.slice(0, 4)) - 1;
    const yearsWanted = Array.from({ length: YEARS }, (_, i) => String(lastFull - YEARS + 1 + i));
    const peerYears = new Map(peers.map((p) => [p.id, calendarYears(series.get(p.id) || [])]));
    const ownYears = peerYears.get(id) || {};
    const years = yearsWanted.filter((y) => ownYears[y] != null).map((y) => {
      const vals = [...peerYears.values()].map((v) => v[y]).filter((v) => v != null);
      const r = rankOf(ownYears[y], vals, true);
      return { year: y, ret: round(ownYears[y]), rank: r.rank, of: r.of, median: round(median(vals)) };
    });
    const fiveYearRows = own.filter((r) => r.period > `${lastFull - YEARS}12`);
    const consistency = {
      years,
      topHalf: years.filter((y) => y.rank <= Math.ceil(y.of / 2)).length,
      topQuarter: years.filter((y) => y.rank <= Math.ceil(y.of / 4)).length,
      maxDrawdown: fiveYearRows.length ? maxDrawdown(fiveYearRows) : null,
    };

    // what the track holds, now and 1 and 3 years ago; illiquid share against peers
    const mix = (rec) => {
      const x = pickOfficial(rec);
      return { period: x.period, liquid: x.liquid == null ? null : round(x.liquid, 1), illiquid: x.liquid == null ? null : round(100 - x.liquid, 1), equity: asPct(x.equity, x.assets), foreign: asPct(x.foreign, x.assets), fx: asPct(x.fx, x.assets) };
    };
    const back = (months) => {
      const y = Number(o.period.slice(0, 4)), m = Number(o.period.slice(4)) - months;
      const d = new Date(Date.UTC(y, m - 1, 1));
      const want = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const row = own.find((r) => r.period === want);
      return row ? mix(row.rec) : null;
    };
    const illiquidVals = atMonth.map((x) => (x.liquid == null ? null : 100 - x.liquid));
    const holdings = {
      now: mix(last.rec), yearAgo: back(12), threeYearsAgo: back(36),
      illiquidRank: o.liquid == null ? null : rankOf(100 - o.liquid, illiquidVals, true), // 1 = the largest illiquid share
      illiquidMedian: round(median(illiquidVals), 1),
    };

    // since the last official month (internal estimate)
    let since = null, sinceError = null;
    let model = null;
    try { model = trackService.resolveModel({ fundId: id, dataset: fund.ds }).model; } catch { model = null; }
    if (includeEstimate && model && market.indexSourceEnabled()) {
      try { since = await sinceOfficial({ betas: model.betas, officialPeriod: o.period, fetchImpl, today: now() }); } catch (e) { sinceError = e.message; }
    } else if (includeEstimate) {
      sinceError = model ? "מקור המדדים האוטומטי אינו מופעל" : "למסלול אין מודל";
    }

    const card = {
      fundId: id, dataset: fund.ds, name: fund.name, product: fund.product, trackType: fund.catLabel || null,
      company: o.company,
      official: { ...o, periodLabel: monthHe(o.period) },
      peers: { count: atMonth.length, basis: `${fund.product}${fund.catLabel ? ` · ${fund.catLabel}` : ""}`, ranks, median: med, table },
      consistency,
      holdings,
      model: model ? { betas: model.betas, r2: model.r2, mae: model.accuracy ? model.accuracy.mae : null, basisNote: model.basisNote } : null,
      sinceOfficial: since,
      sinceOfficialError: sinceError,
      sources: [
        "תשואות, סיכון, נזילות, הרכב, חשיפות ודמי ניהול: רשות שוק ההון, ביטוח וחיסכון — גמל-נט / פנסיה-נט / ביטוח-נט (data.gov.il, מידע פתוח).",
        "עקביות וירידה מהשיא: חישוב של אופק מהתשואות החודשיות הרשמיות.",
        "הערכה מאז הפרסום הרשמי: מודל אופק ושערי מדדים מגלובס — לשימוש פנימי בלבד, לא להצגה או למסירה ללקוח.",
      ],
      disclaimer: "תשואות העבר אינן מבטיחות תשואות בעתיד. הכרטיס מציג נתונים ואינו המלצה לפעולה.",
      builtAt: now().toISOString(),
    };
    card.talkingPoints = talkingPoints(card);
    if (card.sinceOfficial) card.sinceOfficial.text = sinceText(card);
    return card;
  }

  return { build };
}

module.exports = { createTrackCard, peerGroup, rankOf, calendarYears, maxDrawdown, monthlyById, talkingPoints, sinceText, TrackCardError };
