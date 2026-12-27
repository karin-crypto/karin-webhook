# קרין קרן – אתר, פורטל לקוחות ומיה 🤖

This app serves the **Karin Keren financial agency** website and client portal
(Roeto + Twilio OTP), plus **Mia (מיה)** — a Hebrew AI customer-service agent
powered by Claude. Mia answers customers in Hebrew, keeps per-session
conversation context, and speaks both a generic JSON webhook and WhatsApp.

When no `ANTHROPIC_API_KEY` is configured Mia falls back to a built-in
rule-based Hebrew responder, so the service still runs out of the box.

## הרצה מהירה (Quick start)

```bash
npm install

# Optional: enable Claude / WhatsApp / Postgres
cp .env.example .env
# then edit .env (ANTHROPIC_API_KEY etc.)

npm start
```

- <http://localhost:3000> — the business website (client portal at `/portal.html`)
- <http://localhost:3000/mia.html> — Mia's chat page

## ה־API

### `POST /webhook`

Request body:

```json
{ "message": "מתי תגיע ההזמנה שלי?", "sessionId": "<id from the previous response>" }
```

Response:

```json
{ "reply": "כדי לבדוק סטטוס הזמנה אצטרך את מספר ההזמנה שלך...", "sessionId": "..." }
```

- `message` (required) – the customer's message.
- `sessionId` (optional) – the id returned by a previous response; pass it back
  on each turn to preserve conversation context. Session ids are issued by the
  server: an omitted, unknown, or client-invented id starts a new conversation
  and a new id is returned, so always keep the `sessionId` from the latest
  response. Web sessions are stored separately from WhatsApp conversations and
  can never address them.

Example:

```bash
curl -X POST http://localhost:3000/webhook \
  -H "Content-Type: application/json" \
  -d '{"message":"שלום, אשמח לבטל הזמנה"}'
```

### `GET /health`

Liveness probe (used by Railway) — includes Mia's status: active model,
whether Claude is enabled, the conversation store, and WhatsApp configuration.

### `GET /mia.html`

A minimal RTL Hebrew chat widget for testing Mia in the browser. The website
itself is served at `GET /` and the client portal at `/portal.html`.

## חיבור לווצאפ (WhatsApp Cloud API)

Mia speaks WhatsApp via Meta's Cloud API.

1. In the [Meta App dashboard](https://developers.facebook.com/) add the
   **WhatsApp** product and grab your **Phone number ID** and an access token.
2. Set these env vars (see `.env.example`):
   - `WHATSAPP_VERIFY_TOKEN` — any string you choose
   - `WHATSAPP_TOKEN` — Graph API access token
   - `WHATSAPP_PHONE_NUMBER_ID` — the sending number's ID
   - `WHATSAPP_APP_SECRET` — the Meta app secret (App settings → Basic); every
     inbound POST must carry a matching `X-Hub-Signature-256`. Without it the
     webhook rejects all inbound messages.
3. Under **WhatsApp → Configuration**, set the webhook:
   - **Callback URL:** `https://<your-host>/webhook/whatsapp`
   - **Verify token:** same value as `WHATSAPP_VERIFY_TOKEN`
   - Subscribe to the **`messages`** field.

Meta calls `GET /webhook/whatsapp` once to verify, then POSTs incoming messages
to the same path. Mia replies through the Graph API, keyed by the customer's
phone number so each contact keeps its own conversation context.

> During local development, expose your server with a tunnel (e.g. `ngrok http 3000`)
> and use the HTTPS URL it gives you as the callback URL.

## הגדרות (Configuration)

| Env var                    | Default            | Description                                                    |
| -------------------------- | ------------------ | -------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`        | _(none)_           | Enables Claude-powered replies.                                |
| `MIA_MODEL`                | `claude-opus-4-8`  | Model that powers Mia (`claude-haiku-4-5` is cheaper/faster).  |
| `MIA_BUSINESS`             | `החברה`            | Business name Mia represents (used in her prompt).             |
| `MIA_LIMIT_PER_CLIENT_PER_MINUTE` | `3`         | Claude calls per client (socket address, or verified WhatsApp sender) per 60 s. Over the limit `/webhook` returns 429. |
| `MIA_LIMIT_GLOBAL_PER_MINUTE` | `5`             | Claude calls per process per 60 s, across all clients.         |
| `MIA_LIMIT_GLOBAL_PER_DAY` | `5`                | Claude calls per process per UTC day — the daily spend cap. Raise it to your expected traffic. |
| `MIA_MAX_MESSAGE_CHARS`    | `4096`             | Longest accepted chat message (`/webhook` returns 413 beyond it). |
| `PORT`                     | `3000`             | Port the server listens on.                                    |
| `DATABASE_URL`             | _(none)_           | Postgres connection string. Set → persistent history; unset → in-memory. |
| `PGSSL`                    | _(none)_           | `true` for managed Postgres that requires SSL.                 |
| `WHATSAPP_VERIFY_TOKEN`    | _(none)_           | Matches the verify token in Meta's webhook config.             |
| `WHATSAPP_TOKEN`           | _(none)_           | Graph API access token for sending messages.                   |
| `WHATSAPP_PHONE_NUMBER_ID` | _(none)_           | The sending phone number's ID.                                 |
| `WHATSAPP_APP_SECRET`      | _(none)_           | Required — verifies `X-Hub-Signature-256`; unset rejects all inbound posts. |
| `WHATSAPP_API_VERSION`     | `v21.0`            | Graph API version.                                             |
| `TRUST_PROXY_HOPS`         | _(none)_           | Number of reverse proxies in front of the app (`1` on Railway). Unset → the socket address is the client for `/webhook`'s new-session limit. |

## אחסון שיחות (Conversation storage)

Conversation history (last 20 messages per session, at most 256 sessions — the
least recently active session is dropped first) is stored in:

- **Postgres** when `DATABASE_URL` is set — survives restarts and scales across
  instances. The `mia_messages` table is created automatically on startup.
- **In-memory** otherwise — zero config, but lost on restart.

For a hosted WhatsApp bot, set `DATABASE_URL` so context isn't lost when the
process recycles.

`POST /webhook` lets one client address (one IPv6 /64) start at most 32 new
sessions per 10 minutes; further new sessions get HTTP 429, while messages on
sessions it already started are still answered.

## חיבור לערוצים נוספים (Other channels)

To add Telegram or another channel, translate inbound messages, give the channel
its own namespace with `scopedStore(store, "<channel>:")` from `store.js`, call
`generateReply(channelStore, sessionId, message, { clientKey })` from `agent.js`,
and send the reply back — exactly as `whatsapp.js` does. Only key a conversation
by an id the channel has authenticated (for WhatsApp, the sender of a
signature-checked webhook), never by an id a caller can choose. `clientKey` must
also be something the caller cannot choose freely (a socket address or a
signature-verified sender), since it is the key of the per-client spend limit.

## הערות (Notes)

- Mia is instructed never to invent prices, policies, or order statuses. To give
  her real account/order data, extend `agent.js` with tool use or a lookup step.

## אופק – OFEK AI 4.0 (מחקר השקעות, פנימי)

מודול מחקר השקעות פנימי לצוות. כל הנתיבים תחת `/api/ofek` דורשים
`Authorization: Bearer $OFEK_ADMIN_TOKEN` (בלי הטוקן ה־API כבוי).

| נתיב | מה עושה |
|---|---|
| `GET /api/ofek/status` | גרסה, מצב מנוע המחקר, סוג היומן ובדיקת שלמות |
| `POST /api/ofek/research` | דוח מחקר (Claude + חיפוש רשת) במבנה הדוח המקצועי. `context` = תוצאות כמותיות שחושבו בפועל |
| `POST /api/ofek/forecast-card/validate` | בדיקת כרטיס תחזית (שדות חובה, עיגול נגד דיוק מדומה, טווח סטטיסטי מול שיפוטי) |
| `POST /api/ofek/forecasts` | רישום תחזית ביומן |
| `POST /api/ofek/forecasts/:id/revise` | גרסה חדשה (המקור נשמר כפי שהיה) |
| `POST /api/ofek/forecasts/:id/outcome` | רישום תוצאה בפועל + שגיאת חיזוי |
| `GET /api/ofek/forecasts`, `/forecasts/:id/history`, `/ledger/verify` | עיון ביומן ובדיקת שרשרת ה־hash |
| `GET /api/ofek/evaluate` | MAE / RMSE / Bias / כיוון / כיסוי טווח בתקופת פעילות אמיתית, מול מודל ייחוס נאיבי |
| `POST /api/ofek/evaluate/walk-forward` | בדיקת Walk-Forward היסטורית למודלי הייחוס |
| `POST /api/ofek/evaluate/compare` | מבחן פרמוטציה — "שיפור" רק אם מובהק |
| `POST /api/ofek/evaluate/sentiment` | מודול 9.6.6: מבחן ערך חיזויי לאינדיקטור סנטימנט — מאושר / מאושר למשטרים מסוימים / נדחה, כולל תיקון לבדיקות מרובות (`testsConducted`) ותלות בין תצפיות (`blockSize`) |
| `POST /api/ofek/sentiment/read` | מודול 9.6: קריאת סנטימנט אומרים / עושים / מתמחרים — אחוזונים Point-in-Time, פיזור בתוך משפחה, ביטחון תיאורי וביטחון חיזויי נפרדים. עם `record` נרשמת ביומן (9.6.11) |
| `GET /api/ofek/sentiment/readings` | יומן קריאות הסנטימנט |
| `POST /api/ofek/signals` | Early Market Signal Engine — 3 רמות לפי מדדים שסופקו |
| `POST /api/ofek/retirement/simulate` | צבירה, דמי ניהול, מונטה קרלו, סיכון רצף ואריכות ימים |
| `POST /api/ofek/pension/compare` | השוואת מסלולים באותה רמת סיכון ובאותה תקופה |
| `POST /api/ofek/video/check` | בקרת איכות לסרטון לפני פרסום (כולל אישור קארין) |
| `POST /api/ofek/agent` → `GET /agent/jobs/:id` | **סוכן אופק**: מקבל משימה (ואופציונלית קובץ CSV/טקסט), מתכנן, מחפש ברשת ובמקורות המורשים, מריץ את כל מודולי אופק ככלים, וכותב דוח עם עקבות עבודה. רץ ברקע; ממשק: `/ofek.html` |
| `GET /api/ofek/agent/proposals` · `POST /agent/proposals/:id/decision` | הצעות תחזית של הסוכן — נרשמות כתחזית רק באישור קארין (approve / reject) |
| `POST /api/ofek/pension/import` | ייבוא נתוני גמל־נט / פנסיה־נט: CSV, רשומות JSON או data.gov.il (CKAN). מיפוי עמודות ניתן לשינוי; אפשר להשוות ישירות (`compare`) |
| `POST /api/ofek/reports/analyze` | מנתח דוחות (PDF או טקסט): חילוץ נתונים עם ציטוט ועמוד; הקוד מאמת ציטוטים ומחשב שינוי מהדוח הקודם; נשמר כטיוטה |
| `POST /api/ofek/reports/:id/review` · `GET /reports` | אישור טיוטה (קארין) ותיקונים; רשימת דוחות לפי ישות |
| `GET /api/ofek/sources` | מקורות נתונים מורשים שמחוברים (ללא טוקנים) |
| `POST /api/ofek/models/dcf` | בונה מודלים: DCF עם תרחישים וטבלת רגישות; מחייב מקור לכל הנחה |
| `POST /api/ofek/models/comps` | מכפילי השוואה: טווח רבעונים, סינון חריגים ומכפילים שליליים |
| `POST /api/ofek/quality-gate` | OFEK QUALITY GATE (9.6.13) לסרטון / פוסט / סקירת שוק / דוח ללקוח — עבר / עבר בהערות / נחסם. בסרטון רצה גם בקרת הסרטון המלאה |
| `GET/POST /api/ofek/indicators` | מרשם אינדיקטורים (9.6.1): כרטיס מלא, הוספה ושינוי באישור קארין בלבד |
| `GET /api/ofek/indicators/:id` · `POST /indicators/:id/card` | מצב, היסטוריה וניסויים של אינדיקטור; עדכון כרטיס עם סיבה |
| `POST /api/ofek/indicators/:id/experiments` | מריץ בדיקת ערך חיזויי (9.6.6) ורושם אותה ביומן עם הרישום המוקדם ומספר הבדיקות בפועל |
| `POST /api/ofek/indicators/:id/status` | מחזור חיים: מחקרי → תקופת ניסיון (ניסוי מאושר; באישור מוגבל — כלל משטר בזמן אמת) → פעיל (אישור קארין + סיכום ניסיון) → מושעה |
| `GET /api/ofek/track-model/baseline` | **מודל המסלולים**: רגישות של כל קטגוריית מסלול (כללי, מניות, תלוי גיל, אג"ח, עוקב S&P — גמל/השתלמות, פנסיה, פוליסות) ושל המסלולים הגדולים לחמישה גורמי שוק (ת"א 125, S&P 500, דולר/שקל, אג"ח ממשלתי, אג"ח קונצרני), עם דיוק מחוץ למדגם ותאריך הנתונים. `?product=` לסינון |
| `GET /api/ofek/track-model/funds?q=&dataset=&limit=` | חיפוש מסלול לפי שם בכל המסלולים הפעילים (כ־1,260): מספר קופה, מוצר, נכסים, חשיפות, והאם יש לו מודל. למסלול עם היסטוריה קצרה המקדמים נשענים חלקית על סוג המסלול, וזה מצוין |
| `GET /api/ofek/track-model/scenarios` · `POST /track-model/scenario` | מפת תרחישים: השפעה צפויה (נקודות אחוז) של תרחיש שוק על מסלול (`fundId` / `category` / `betas`). תרחיש בשם, `shocks` מותאמים, או הטבלה המלאה |
| `POST /api/ofek/track-model/nowcast` | אומדן מוקדם לתשואת חודש שעוד לא פורסם, מתנועות השוק מתחילת החודש (`factors`, `asOf`, `source` חובה). מוחזר עם טווח טעות ומסומן כאומדן כולל `negativeMonth` — הסיכוי המוערך שהחודש יסתיים בירידה (מדד מחקרי שנבדק באמצע החודש: מעל 70% — כ־9 מכל 10 חודשים הסתיימו בירידה) |
| `POST /api/ofek/track-model/fund` | ניתוח מלא של מסלול לפי מספר קופה: היסטוריה רשמית מ־data.gov.il, מודל, דיוק, תרחישים, סטטיסטיקת עיתוי הפקדה, ועם `asOf` — אומדן מוקדם. דורש `factorRows` או מקור מדדים מופעל |
| `GET /api/ofek/track-model/watch?asOf=` · `POST /track-model/watch` | **מבט יומי**: אומדן מוקדם מתחילת החודש לכל סוג מסלול, עד כמה הוא חריג מול ההיסטוריה של אותו סוג, סביבת השוק, התרחישים הדומים מספר התרחישים, והאם כדאי להכין הסבר למבוטחים. GET מושך נתוני שוק בעצמו (דורש מקור מדדים); POST מקבל תנועות שוק מאומתות כולל `earlyWarning` — מדד התרעה בשתי רמות ("למעקב" מסיכוי של 30%, "התרעה" מ־50%) לירידה חודשית של יותר מ־1% במסלול הכללי, ולכל סוג מסלול הסיכוי שהחודש יסתיים בירידה. ב־`forecast` נוסף `shortTerm`: טווח סביר לחודש, ל־3 חודשים ולחצי שנה |
| `GET /api/ofek/edition-feed/preview` · `POST /edition-feed/approve` · `GET /edition-feed/approved` | **נתונים למהדורה הכלכלית**: תצוגה מקדימה של מה שמותר לפרסם (תשואות רשמיות לפי סוג מסלול, אג"ח ממשלתי ואינפלציה צפויה מבנק ישראל, רקורד מסלול כללי — בלי אומדנים, סיכויים או תחזיות; מפת התרחישים כבויה כברירת מחדל ומופעלת רק עם `OFEK_EDITION_SCENARIO_MAP=1`), ואישור שנרשם ביומן. התצוגה המקדימה מחזירה `approvable` ו־`blockers`; **השרת דוחה אישור (422) של חבילה חלקית**: פחות מ־15 סוגי מסלולים, מאגר שלא זמין, חסרים נתוני בנק ישראל, חסרה תשואה חודשית או מתחילת השנה, חסרות ציפיות אינפלציה, נתונים רשמיים או של בנק ישראל ישנים מ־90 יום (מסוף החודש שהם מתארים), תצוגה מקדימה בת יותר משעה (409), או (כשמפת התרחישים כלולה) בסיס חישוב ישן מ־45 יום. המהדורה קוראת רק את מה שאושר, דרך `GET /api/ofek-feed/edition` עם מפתח נפרד `OFEK_EDITION_TOKEN` |
| `POST /api/ofek/track-model/explain` · `GET /track-model/playbook` | הסבר בשפה פשוטה לחודש של מסלול (מה הוביל, מה קיזז, סביבת השוק) וטיוטת הודעה קצרה ללקוח — בלי שמות ובלי חתימה, תמיד לאישור קארין. ספר התרחישים: לכל תרחיש שוק — מה קורה, מה להסביר, וההשפעה על סוגי המסלולים העיקריים |
| `POST /api/ofek/track-model/forecast` | **תחזית למסלול** (לפי מספר קופה או סוג מסלול): טווח תשואה שנתית ומצטברת לשנה, 3, 5 ו־10 שנים, סיכוי משוער להפסד, שני עוגנים (היסטורי ומבוסס תשואות אג"ח מבנק ישראל), ההנחות, כיול מהבדיקה ההיסטורית (2011–2026 עם נתוני שוק מ־2008: כ־83% מהתוצאות בתוך הטווח, כ־4% מתחתיו), עוגן תמחור ל־S&P 500 לפי מכפיל שילר (`ofek/data/valuation-snapshot.json`, לעדכן אחת לרבעון), טווח שמתרחב כשהתנודתיות האחרונה גבוהה, הרקורד של מסלול כללי מאז 1999, מבחני קיצון לפי תקופות עבר (משבר 2008, קורונה, 2022), התחזית אחרי דמי הניהול הממוצעים במסלול, הרקורד של המסלול, סיכום, טיוטת הודעה וטיוטות כרטיס תחזית. `annualFee` מנכה דמי ניהול. `savings { years, balance, monthlyDeposit }` מוסיף את טווח הצבירה הצפויה בסוף התקופה (אחרי דמי ניהול, וגם במחירי היום). בקרנות פנסיה מקיפות החלק המובטח הצמוד למדד (30%) מחושב לפי האינפלציה הצפויה ולא לפי זו של חמש השנים האחרונות (`trailingInflation5y` ב־`ofek/data/yield-snapshot.json`, לעדכן עם רענון הבסיס). `reliability` — דירוג אמינות התחזית לפי מה שהבדיקה ההיסטורית תומכת בו (גבוהה / בינונית / נמוכה / נמוכה מאוד). `ownRecord.afterDeclines` — מה קרה בעבר מהרגע שהמסלול ירד 1%, 3% או כעומק הירידה הנוכחית מהשיא: כמה פעמים העמיקה וכמה זמן עד החזרה לשיא. הטווח הוא התחזית — לא המספר המרכזי |
| `POST /api/ofek/track-model/year-over-year` | "למה השנה חלשה משנה שעברה" למסלול אחד: תשואה רשמית באותם חודשים בשתי השנים, תנועות השוק בכל תקופה, פירוק הפער לפי גורם והחלק שאינו מוסבר, וטיוטת הודעה (בלי שמות, לאישור קארין) כולל `yearEnd`: הערכה לסיום השנה — תשואה רשמית מתחילת השנה, אומדן לחודשים שעוד לא פורסמו וטווח סביר (80%) לסוף השנה |
| `POST /api/ofek/track-model/attribution` | פירוק הפער בין שתי תקופות (למשל שנה מול שנה) לפי גורמי השוק ולחלק שאינו מוסבר |
| `POST /api/ofek/track-model/deposit-timing` | סטטיסטיקה היסטורית ל"להפקיד עכשיו או לפרוס": חד־פעמי מול פריסה, אחרי חודש שלילי, תקופות החזקה, ירידות והתאוששות. לא המלצה אישית |
| `POST /api/ofek/track-model/volatility-outlook` | רמת התנודתיות הצפויה בחודש הקרוב מההיסטוריה של המסלול: אחרי חודש שלילי התנועות גדולות יותר, לשני הכיוונים. סטטיסטיקה תיאורית בשלב מחקרי — אינה חוזה כיוון |
| `POST /api/ofek/track-model/fit` · `/track-model/predictability` | אמידת מודל על נתונים שסופקו + בדיקת walk-forward; בדיקה האם תנועות החודש הקודם חוזות את החודש הבא (במחקר 2012–2026: לא) |
| `GET /api/ofek/market/factors?from=YYYYMM&to=YYYYMM&asOf=` | גורמי השוק החודשיים ותנועות מתחילת החודש. דולר — בנק ישראל; מדדים — רק כש־`OFEK_INDEX_SOURCE=globes` |

יומן התחזיות מאפשר רק הוספה (append-only) ושרשרת hash; ב־Postgres טריגר חוסם
UPDATE/DELETE. בלי `DATABASE_URL` היומן נשמר בזיכרון בלבד וכל תגובה מציינת זאת.
מקורות נתונים בתשלום (S&P, Morningstar, Daloopa וכו') מתחברים לדוחות המחקר דרך `OFEK_MCP_SERVERS` — נדרש מינוי אצל הספק.
אין במודול מסחר, ניוד או העברת כספים. נתוני האתר (compare-app) הם נתוני דמו ואין להזין אותם למחקר.

בדיקות: `npm test`.

### עדכון שוק יומי (פנימי)

כל בוקר, שני עד שבת, אופק בודק את יום המסחר האחרון ואת שלושת ימי המסחר האחרונים יחד, ומחשב את ההשפעה המשוערת על סוגי המסלולים העיקריים (לפי מודל המסלולים). עדכון נרשם כאשר:

- ההשפעה המשוערת על המסלול הכללי ביום אחד היא 0.3% ומעלה (לכל כיוון), או ש-ת"א 125 או S&P 500 זזו 2% ומעלה, או שהדולר זז 1.5% ומעלה;
- או, בלי יום חריג, ההשפעה המצטברת בשלושה ימי מסחר היא 0.6% ומעלה ולא נרשם כבר עדכון באותו כיוון.

- השרת מריץ את הבדיקה בעצמו (אחרי 07:25 שעון ישראל) ורושם את העדכון ביומן; העדכונים מוצגים בעמוד אופק תחת "עדכוני שוק יומיים", ושם גם כפתור "בדיקה עכשיו".
- `GET /api/ofek/market-alerts` – העדכונים שנרשמו. `POST /api/ofek/market-alerts/run` – בדיקה עכשיו (`{"asOf":"YYYY-MM-DD","record":false}` לבדיקה בלי רישום).
- `node scripts/market-alert.js [--asof YYYY-MM-DD]` – אותה בדיקה מהשורה, מחזירה JSON (בסשן ענן: `NODE_USE_ENV_PROXY=1`). משמשת את המייל היומי לקארין (ראו `.claude/skills/market-move-alert/SKILL.md`).
- זו הערכה לפי רגישות היסטורית, לא תשואה רשמית. שערי המדדים מגלובס – לשימוש פנימי בלבד, לא לפרסום. לא נשלח דבר למבוטחים ולא מתפרסם דבר במהדורה בלי אישור קארין.

### כרטיס מסלול לפגישה (פנימי)

בראש עמוד אופק: חיפוש בכל 1,262 המסלולים (גמל, השתלמות, פנסיה, פוליסות, בכל החברות) ודף אחד לכל מסלול:
תשואות רשמיות (חודש, מתחילת השנה, 3 ו-5 שנים), תנודתיות, שארפ, דמי ניהול ונזילות — כל אחד עם המקום מול מסלולים דומים (אותו מוצר ואותו סוג מסלול) והחציון שלהם;
עקביות בחמש השנים המלאות האחרונות; הירידה החדה ביותר; איפה הכסף מושקע; טבלת המסלולים הדומים; ונקודות לשיחה.
חלק נפרד, "מאז הפרסום הרשמי", מעריך לפי המודל כמה המסלול זז מסוף החודש הרשמי האחרון ולמה — לשימוש פנימי בלבד, ואינו מודפס.
כפתור ההדפסה מפיק דף ממותג (בלי ההערכה הפנימית).

- `POST /api/ofek/track-model/card` — `{ "fundId": 50, "dataset": "insurance" }`.
- מקורות: גמל-נט / פנסיה-נט / ביטוח-נט (data.gov.il, מידע פתוח); עקביות וירידה מהשיא — חישוב אופק מהתשואות הרשמיות. הכרטיס מציג נתונים ואינו המלצה.
