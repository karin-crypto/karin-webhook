"use strict";

/**
 * Daily market-move alert for Karin.
 *
 * Every trading morning: how did the last trading day (and the last three
 * trading days together) move the markets that drive savings tracks, and
 * what does that do to each main track type? When the move is large enough
 * to show in clients' balances, an alert is raised — before clients see it in
 * their policy or fund, which usually updates a business day or two later.
 *
 * The rule is stateless, so the Ofek server (which records the alert in the
 * internal page) and a scheduled Claude session (which emails Karin) reach
 * the same decision from the same data:
 *   - last trading day: the estimated effect on the general track is 0.3% or
 *     more either way, or the Tel Aviv or the US index moved 2% or more, or
 *     the dollar moved 1.5% or more;
 *   - otherwise, last three trading days together: 0.6% or more on the
 *     general track ("streak"), unless an alert in the same direction was
 *     already raised in that window.
 * The effect on a track is its historical sensitivity times each move (the
 * Ofek track model). It is an estimate for orientation, not a return.
 *
 * Index closes come from the licensed-for-private-use index source, so the
 * figures are for Karin's internal use and not for publication.
 */

const market = require("./connectors/market");

const THRESHOLDS = { generalDay: 0.3, generalStreak: 0.6, index: 2, usd: 1.5 };
const GENERAL = "גמל/השתלמות · כללי";
// Track types shown in the alert, in this order.
const TRACK_TYPES = [
  { key: GENERAL, label: "מסלול כללי (גמל והשתלמות)" },
  { key: "ביטוח · כללי", label: "פוליסות חיסכון – מסלול כללי" },
  { key: "פנסיה מקיפה · כללי", label: "קרן פנסיה – מסלול כללי" },
  { key: "גמל/השתלמות · מניות", label: "מסלול מניות" },
  { key: "גמל/השתלמות · עוקב S&P 500", label: "מסלול עוקב S&P 500" },
  { key: "גמל/השתלמות · 60 ומעלה", label: "מסלול לבני 60 ומעלה" },
  { key: "גמל/השתלמות · אשראי ואג\"ח", label: "מסלול אשראי ואג\"ח" },
];
const FACTOR_HE = { ta125: 'ת"א 125', spx: "S&P 500", usd: "דולר מול שקל", gov: 'אג"ח ממשלתיות', corp: 'אג"ח חברות' };
const INDEX_FACTORS = ["ta125", "spx", "gov", "corp"];

const round = (x, d = 2) => (Number.isFinite(x) ? Number(x.toFixed(d)) + 0 : null);
const ymd = (iso) => iso.replace(/-/g, "");
const dmy = (iso) => { const [y, m, d] = iso.split("-"); return `${+d}.${+m}.${y}`; };
const minusDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

/** The last `n + 1` distinct closes of one index up to `date` (ISO), newest first. */
async function recentCloses(factor, date, n, { fetchImpl, today }) {
  const out = [];
  let ask = date;
  for (let guard = 0; out.length < n + 1 && guard < n + 12; guard++) {
    const r = await market.fetchIndexClose({ factor, date: ymd(ask), ...(fetchImpl ? { fetchImpl } : {}), today });
    if (!out.length || out[out.length - 1].date !== r.date) out.push(r);
    ask = minusDays(r.date, 1);
  }
  if (out.length < n + 1) throw new market.MarketDataError(`לא נמצאו מספיק ימי מסחר ל-${FACTOR_HE[factor]}`, 502);
  return out;
}

/**
 * Market moves of the last trading day and of the last three trading days,
 * per factor, up to `asOf` (default: yesterday, Israel time).
 */
async function recentMoves({ asOf = null, fetchImpl, today = new Date() } = {}) {
  const date = asOf || minusDays(market.israelDate(today), 1);
  const days = 3;
  const moves = { day: {}, streak: {}, dates: {} };
  for (const f of INDEX_FACTORS) {
    const c = await recentCloses(f, date, days, { fetchImpl, today });
    moves.day[f] = (c[0].close / c[1].close - 1) * 100;
    moves.streak[f] = (c[0].close / c[days].close - 1) * 100;
    moves.dates[f] = { last: c[0].date, previous: c[1].date, streakFrom: c[days].date };
  }
  const usd = await market.fetchUsdIls({ from: minusDays(date, 21), to: date, ...(fetchImpl ? { fetchImpl } : {}) });
  const rates = usd.filter((r) => Number.isFinite(r.rate)).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (rates.length < days + 1) throw new market.MarketDataError("בנק ישראל: אין מספיק שערים יציגים", 502);
  const last = rates[rates.length - 1];
  moves.day.usd = (last.rate / rates[rates.length - 2].rate - 1) * 100;
  moves.streak.usd = (last.rate / rates[rates.length - 1 - days].rate - 1) * 100;
  moves.dates.usd = { last: last.date, previous: rates[rates.length - 2].date, streakFrom: rates[rates.length - 1 - days].date };
  moves.tradeDate = Object.values(moves.dates).map((d) => d.last).sort().pop();
  return moves;
}

const effectOf = (betas, mv) => Object.keys(betas).reduce((s, f) => s + (Number.isFinite(mv[f]) ? betas[f] * mv[f] : 0), 0);

/**
 * Decide whether to alert. `recentAlerts`: earlier alerts [{ tradeDate, direction }]
 * (from the ledger or the sent mail) — a streak alert is skipped when one in the
 * same direction was already raised within the streak's window.
 */
function evaluate(moves, baseline, { recentAlerts = [], extraTracks = [] } = {}) {
  const cat = (k) => baseline.categories.find((c) => c.category === k);
  const general = cat(GENERAL);
  if (!general) throw new Error("מודל המסלול הכללי חסר בבסיס");
  const dayEffect = effectOf(general.betas, moves.day);
  const streakEffect = effectOf(general.betas, moves.streak);
  const reasons = [];
  if (Math.abs(dayEffect) >= THRESHOLDS.generalDay) reasons.push("general_day");
  for (const f of ["ta125", "spx"]) if (Math.abs(moves.day[f]) >= THRESHOLDS.index) reasons.push(`${f}_day`);
  if (Math.abs(moves.day.usd) >= THRESHOLDS.usd) reasons.push("usd_day");
  let kind = reasons.length ? "day" : null;
  if (!kind && Math.abs(streakEffect) >= THRESHOLDS.generalStreak) {
    const dir = Math.sign(streakEffect);
    const from = Object.values(moves.dates).map((d) => d.streakFrom).sort()[0];
    const already = recentAlerts.some((a) => a.tradeDate > from && a.tradeDate <= moves.tradeDate && a.direction === dir);
    if (!already) { kind = "streak"; reasons.push("general_streak"); }
  }
  const mv = kind === "streak" ? moves.streak : moves.day;
  const tracks = TRACK_TYPES.map((t) => ({ t, c: cat(t.key) })).filter((x) => x.c)
    .map(({ t, c }) => ({ label: t.label, effect: round(effectOf(c.betas, mv)), per100k: Math.round(effectOf(c.betas, mv) * 1000) }))
    .concat(extraTracks.map((x) => ({ label: x.label, effect: round(effectOf(x.betas, mv)), per100k: Math.round(effectOf(x.betas, mv) * 1000) })));
  const generalEffect = kind === "streak" ? streakEffect : dayEffect;
  return {
    alert: !!kind,
    kind,
    reasons,
    tradeDate: moves.tradeDate,
    direction: Math.sign(generalEffect) || 0,
    generalEffect: round(generalEffect),
    dayEffect: round(dayEffect),
    streakEffect: round(streakEffect),
    moves: { day: Object.fromEntries(Object.entries(moves.day).map(([k, v]) => [k, round(v)])), streak: Object.fromEntries(Object.entries(moves.streak).map(([k, v]) => [k, round(v)])) },
    dates: moves.dates,
    tracks,
    thresholds: THRESHOLDS,
  };
}

const pct = (v) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "מינוס " : ""}${Math.abs(v).toFixed(Math.abs(v) < 1 ? 2 : 1)}%`);

/** Plain Hebrew text of an alert, for the internal page and the email. */
function describe(r) {
  if (!r.alert) return { subject: null, text: `אין שינוי חריג. יום המסחר האחרון (${dmy(r.tradeDate)}): השפעה משוערת על המסלול הכללי ${pct(r.dayEffect)}.` };
  const mv = r.kind === "streak" ? r.moves.streak : r.moves.day;
  const when = r.kind === "streak" ? `בשלושת ימי המסחר האחרונים (עד ${dmy(r.tradeDate)})` : `ביום המסחר האחרון (${dmy(r.tradeDate)})`;
  const up = r.direction > 0;
  const subject = `עדכון שווקים: ${up ? "עלייה" : "ירידה"} של כ-${Math.abs(r.generalEffect).toFixed(1)}% במסלול כללי – ${dmy(r.tradeDate)}`;
  const lines = [
    `${when} השווקים זזו כך: ${["spx", "ta125", "usd", "corp", "gov"].map((f) => `${FACTOR_HE[f]} ${pct(mv[f])}`).join(", ")}.`,
    `ההשפעה המשוערת על המסלולים (לכל 100,000 ₪):`,
    ...r.tracks.map((t) => `• ${t.label}: ${pct(t.effect)} (כ-${Math.abs(t.per100k).toLocaleString("en-US")} ₪ ${t.per100k >= 0 ? "עלייה" : "ירידה"})`),
    `השינוי צפוי להופיע בפוליסות ובקופות של המבוטחים בימי העסקים הקרובים, כי הערכים בפורטלים מתעדכנים באיחור.`,
    `זו הערכה לפי הרגישות ההיסטורית של כל סוג מסלול, לא תשואה רשמית. שערי המדדים לשימוש פנימי בלבד.`,
  ];
  return { subject, text: lines.join("\n") };
}

/** Full check: moves, decision and text. */
async function checkMarketMove({ asOf = null, baseline, recentAlerts = [], extraTracks = [], fetchImpl, today = new Date() } = {}) {
  const moves = await recentMoves({ asOf, fetchImpl, today });
  const r = evaluate(moves, baseline, { recentAlerts, extraTracks });
  return { ...r, ...describe(r), checkedAt: today.toISOString() };
}

/**
 * Server side: run the check and record an alert in the ledger (shown on the
 * internal Ofek page). One record per trading day at most; earlier alerts are
 * passed in so a three-day streak is not reported twice.
 */
function createMarketAlerts({ ledger, loadBaseline, extraTracks = () => [], fetchImpl, now = () => new Date() } = {}) {
  const crypto = require("crypto");
  const recorded = async () => (await ledger.entries()).filter((e) => e.type === "market_alert");
  async function run({ asOf = null, record = true } = {}) {
    const earlier = await recorded();
    const r = await checkMarketMove({ asOf, baseline: loadBaseline(), recentAlerts: earlier.map((e) => ({ tradeDate: e.tradeDate, direction: e.direction })), extraTracks: extraTracks(), ...(fetchImpl ? { fetchImpl } : {}), today: now() });
    if (!r.alert || !record) return { ...r, recorded: false };
    if (earlier.some((e) => e.tradeDate === r.tradeDate)) return { ...r, recorded: false, duplicate: true };
    const entry = await ledger.appendEntry(() => ({
      id: `ma_${crypto.randomUUID()}`, type: "market_alert", recordedAt: now().toISOString(),
      tradeDate: r.tradeDate, kind: r.kind, direction: r.direction, generalEffect: r.generalEffect,
      subject: r.subject, text: r.text, moves: r.moves, tracks: r.tracks, reasons: r.reasons,
    }));
    return { ...r, recorded: true, id: entry.id };
  }
  async function list({ limit = 30 } = {}) {
    return (await recorded()).slice(-limit).reverse();
  }
  return { run, list };
}

module.exports = { checkMarketMove, recentMoves, evaluate, describe, createMarketAlerts, THRESHOLDS, TRACK_TYPES };
