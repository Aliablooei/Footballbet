# چک‌لیست راه‌اندازی واقعی (Go-Live) — EPICORE V2
> **هیچ‌یک از این مراحل توسط توسعه‌دهنده/Claude اجرا نشده است.** هر مرحلهٔ علامت‌خورده با 🔑 نیازمند تأیید یا دسترسی صریح مالک است. تا مشاهدهٔ واقعی «معیار پذیرش» (بخش پایانی)، پروژه «زنده/آماده» اعلام نمی‌شود.
> نکتهٔ ایمنی: توکن‌ها را هرگز در چت، فایل، کد یا GitHub ننویسید. در Termux با `read -s` وارد کنید (در history ذخیره نمی‌شود).

## مقادیر ثابت
| مورد | مقدار |
|---|---|
| Worker | `epicore-api` — `https://epicore-api.alix-offic1384.workers.dev` |
| D1 | `epicore-db` (binding `DB`، id: `52db76c4-a892-4677-a78f-68179e94450b`) |
| Pages | `https://aliablooei.github.io` (مسیر پروژه: `/footballbet/`) |
| Cron | `*/5 * * * *` |
| Secrets | `API_FOOTBALL_KEY`، `EPICORE_ADMIN_TOKEN` (فقط داشبورد Cloudflare) |

## آماده‌سازی Termux (یک‌بار)
```
pkg update -y && pkg install -y git curl python nodejs
export W=https://epicore-api.alix-offic1384.workers.dev
read -s -p "Admin token: " T; echo; export EPI_TOKEN="$T"; unset T   # فقط در همین نشست
adm() { curl -sS -H "Authorization: Bearer $EPI_TOKEN" "$@"; }        # کمک‌تابع: adm $W/admin/status
```

## ترتیب مایگریشن‌ها و پیش‌نیازها
1. `0100_epicore_v2_additive_tables.sql` — **قبلاً روی D1 زنده اعمال شده**؛ هرگز ویرایش/اجرای مجدد لازم نیست (ایدمپوتنت است).
2. `0101_epicore_v2_stats_attempts.sql` — فقط `CREATE TABLE IF NOT EXISTS match_stats_attempts` + یک `CREATE INDEX IF NOT EXISTS`. **پیش‌نیاز: 0100.** (تست‌شده روی شبیه‌ساز: ایدمپوتنت، بدون FK، بدون دست‌زدن به جدول موجود.)
3. **آیا 0101 دقیقاً پیش از دیپلوی Worker لازم است؟** تحلیل کد + تست (`test/release.test.js`): بدون 0101 فقط مرحلهٔ «آمار کرنر» (`stats`) در Cron خطا می‌دهد (tick وضعیت `partial` می‌گیرد) و `/admin/schema-check` مقدار `ok:false` می‌دهد؛ lineups/analysis/results/sync و آزادسازی قفل سالم می‌مانند. پس **اجبار فنی پیش از دیپلوی نیست، اما توصیه می‌شود 0101 را قبل از دیپلوی اجرا کنید** (افزودنی و بی‌خطر است) تا هیچ tick ناقصی ثبت نشود.

---
## ۱) نسخهٔ پشتیبان از دیتابیس 🔑
**چه می‌شود:** یک نقطهٔ بازگشت (Time Travel bookmark) و یک فایل SQL کامل.
**الف) بررسی Time Travel (Actions):** پیش‌نیاز: در GitHub → Settings → Secrets and variables → Actions → تب **Variables** متغیر `CLOUDFLARE_ACCOUNT_ID` (شناسهٔ حساب؛ محرمانه نیست) و در Secrets مقدار `CLOUDFLARE_API_TOKEN` وجود داشته باشد؛ در غیر این‌صورت workflow با پیام واضح متوقف می‌شود. سپس Actions → «EPICORE D1 Time Travel Check» → Run workflow. خروجی موفق: `OK: D1 Time Travel is available for epicore-db (bookmark not shown on purpose).` — چون مخزن عمومی است، **شناسهٔ bookmark عمداً چاپ نمی‌شود**؛ نسخهٔ پشتیبان واقعی همان فایل SQL بخش (ب) است. Time Travel همیشه روشن است؛ بازهٔ بازگشت ۷ روز (Free) / ۳۰ روز (Paid) ([مستندات Cloudflare](https://developers.cloudflare.com/d1/reference/time-travel/)).
**ب) فایل SQL کامل (Termux، بدون wrangler):**
```
cd ~ && git clone https://github.com/Aliablooei/footballbet.git 2>/dev/null; cd footballbet && git pull --ff-only
bash worker/scripts/d1-export-termux.sh      # توکن Cloudflare با دسترسی D1 را بی‌صدا می‌پرسد
```
خروجی موفق: `saved: /data/.../epicore-db-backup-….sql (N bytes)`. اسکریپت روی حساب واقعی تست نشده؛ در صورت خطا همان خروجی (بدون توکن) را بفرستید.
**خطا:** `error`/۴۰۳ ⇒ دسترسی توکن (D1 Write) را بررسی کنید؛ تایم‌اوت ⇒ دوباره اجرا. **فایل SQL را در GitHub عمومی نگذارید.**

## ۲) وضعیت فعلی Worker
```
curl -sS $W/health ; echo
curl -sS $W/api/meta | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["model"]["id"], d["model"]["valueBet"])'
adm $W/admin/status | python3 -m json.tool | head -60
```
موفق: `"status":"ok"`, `"database":true`, `"football_api":true`؛ `secrets` هر دو true. **خطا:** `401` ⇒ توکن اشتباه؛ `database:false` ⇒ binding `DB` را در داشبورد بررسی کنید. نیاز به تأیید: خیر (فقط خواندن). قبل از ادامه `quota.total_used` را یادداشت کنید.

## ۳) Schema فعلی D1
```
adm $W/admin/schema-check | python3 -c 'import sys,json; d=json.load(sys.stdin); print("ok:",d["ok"]); print({k:v for k,v in d["tables"].items() if not v["exists"] or v["missing_columns"] or v["pk_not_text"]})'
```
قبل از 0101 انتظار: `ok: False` و فقط `match_stats_attempts` ناموجود. هر جدول/ستون دیگری ناموجود بود ⇒ **متوقف شوید** و خروجی را بفرستید.

## ۴) اجرای مایگریشن 0101 🔑
- **راه ۱ (پیشنهادی):** GitHub → Actions → «EPICORE D1 Migration 0101» → Run workflow (Secret ریپو `CLOUDFLARE_API_TOKEN` با دسترسی D1 Edit و Variable ریپو `CLOUDFLARE_ACCOUNT_ID` لازم است). 
- **راه ۲:** داشبورد Cloudflare → Storage & Databases → D1 → `epicore-db` → Console؛ محتوای `worker/migrations/0101_epicore_v2_stats_attempts.sql` را (دو دستور) پیست و Execute کنید.
خروجی موفق: بدون خطا. **خطا:** `already exists` بی‌خطر است (ایدمپوتنت)؛ خطای دیگر ⇒ اجرا را متوقف و بازگشت به بخش ۱۹ در صورت نیاز.

## ۵) تأیید مایگریشن
```
adm $W/admin/schema-check | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["ok"], d["tables"]["match_stats_attempts"])'
```
موفق: `True` و `exists: True`. خطا: دوباره بخش ۴ را بررسی کنید.

## ۶) انتشار Worker 🔑
مسیر Workers Builds: پس از **commit و push توسط خود شما** به شاخهٔ `main` (Root=`worker`، Deploy=`npx wrangler deploy`)، Cloudflare خودکار دیپلوی می‌کند. در Termux (توجه: Wrangler روی Termux اجرا نمی‌شود):
```
cd ~/footballbet && git status --short        # باید فقط تغییرات این بسته باشد
git stash                                     # اگر تغییرات محلی قدیمی دارید (مثلاً اسکریپت patch قبلی)
# محتوای ZIP را روی پوشه جایگزین کنید، سپس:
cd worker && npm test                         # انتظار: ۱۵۳ تست (یا بیشتر) و fail 0
cd .. && git add -A && git commit -m "EPICORE V2 final release" && git push origin main
```
خروجی موفق: در Cloudflare → Workers & Pages → epicore-api → Deployments یک Deployment/Build جدید با وضعیت Success. **خطا:** لاگ Build را ببینید؛ اگر ناموفق بود Worker قبلی فعال می‌ماند (بخش ۱۹). 
> تغییر `wrangler.toml` در این نسخه: `[observability] enabled = true` اضافه شد (Workers Logs). Binding/Cron/Vars تغییری نکرده‌اند.

## ۷) Health و Status
بخش ۲ را تکرار کنید. موفق: `version: "2.0.0"`، `/api/meta` شامل `valueBet` و `concepts`. بررسی Observability: داشبورد → Worker → Observability/Logs (invocation logs هر Cron).

## ۸) API-Football
```
adm $W/admin/status | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["quota"]); print(d["overview"]["usage"][:5])'
```
حدود: ۸۰ خودکار + ۹۰ کل در روز UTC (پلن رایگان: ۱۰۰/روز، ۱۰/دقیقه). موفق: `response_status` ۲۰۰ در `usage`. اگر ۴۲۹ دیدید: Cron همان اجرا را متوقف می‌کند و tick بعدی دوباره امتحان می‌کند؛ علت را با همان خروجی (بدون کلید) بررسی کنید. **هیچ درخواست دستی اضافه نزنید.**

## ۹) انتشار Frontend (در صورت نیاز) 🔑
GitHub → Settings → Pages → Source = **GitHub Actions**؛ سپس Actions → «EPICORE Frontend (GitHub Pages)» → Run workflow. موفق: URL نمایش‌داده‌شده در job (`https://aliablooei.github.io/footballbet/`). بررسی: صفحه باز شود، نشان «Offline-capable/Install» مرورگر، `config.js` به Worker اشاره کند. خطا: Source صفحه را بررسی کنید.

## ۱۰) CORS
```
curl -sS -i -H "Origin: https://aliablooei.github.io" $W/api/meta | grep -i "access-control-allow-origin"
curl -sS -i -H "Origin: https://evil.example" $W/api/meta | grep -ic "access-control-allow-origin"
```
موفق: خط اول `https://aliablooei.github.io`؛ شمارش دوم `0`. خطا: `ALLOWED_ORIGINS` در `wrangler.toml` (فقط Origin بدون مسیر).

## ۱۱) Cron
داشبورد → Worker → Triggers باید `*/5 * * * *` را نشان دهد. بعد از ۱۰ دقیقه:
```
adm $W/admin/status | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(c["started_at"],c["status"]) for c in d["overview"]["crons"][:6]]'
```
موفق: چند ردیف `ok` (یا `partial` فقط با دلیل مشخص و گذرا مثل `provider_rate_limited`). خطا: `details_json` ردیف را بخوانید؛ اگر `d1_query_budget` تکرار شد `D1_QUERY_LIMIT` را (فقط روی پلن Paid) بالا ببرید.

## ۱۲) دریافت مسابقات 🔑
(ممکن است API مصرف کند؛ هر کدام یک‌بار): `adm -X POST $W/admin/resolve-defaults -H 'content-type: application/json' -d '{}'` سپس `adm -X POST $W/admin/sync-fixtures -H 'content-type: application/json' -d '{"competition":"39"}'` (برای هر لیگ فعال). موفق: `counts.matches` در `/admin/status` افزایش یابد.
> تا ۸ لیگ هدف: Premier League، La Liga، Bundesliga، Serie A، Ligue 1، Persian Gulf Pro League، UEFA CL، UEFA EL.

## ۱۳) ترکیب رسمی
تحلیل فقط پس از ترکیب رسمی انجام می‌شود. Cron ترکیب را در kickoff −۶۰/−۴۰/−۲۵ دقیقه بررسی می‌کند. در `/admin/status` → `statuses` مسابقه از `waiting_lineups` به `lineups_confirmed` برود. بررسی دستی (۱ تماس API) 🔑: `adm -X POST $W/admin/lineup-scan -H 'content-type: application/json' -d '{"match_id":"<ID>"}'`.

## ۱۴) اجرای تحلیل
پس از ترکیب، دقیقاً **یک** تحلیل ثبت می‌شود. موفق: `statuses` شامل `analysis_succeeded` و `counts.analysis_runs` یک واحد زیاد شود؛ فراخوانی دوباره `{"skipped":"already_analyzed"}` می‌دهد. اگر Odds شکست خورد تحلیل آماری باز هم انجام می‌شود (`flags` شامل `odds_unavailable:*`).

## ۱۵) Prediction و Signal
```
curl -sS "$W/api/matches/<ID>" | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(p["market"],p["selection"],p["probability"],p["signal_level"]) for p in d["predictions"]]'
curl -sS $W/api/signals | python3 -m json.tool | head -40
```
موفق: ۱۳ پیش‌بینی، مجموع 1X2 ≈ ۱؛ سیگنال فقط A/B با دلایل شفاف. یادآوری: **سیگنال ≠ Value Bet**.

## ۱۶) Value Bet
```
curl -sS $W/api/value-bets | python3 -m json.tool | head -40
curl -sS "$W/api/matches/<ID>" | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(p["market"],p["selection"],p["value_bet"]["isValue"],p["value_bet"]["blockedBy"]) for p in d["predictions"]]'
```
موفق: بدون Odds ⇒ `blockedBy: ["no_market_odds"]`؛ با Odds معتبر ⇒ `ev`, `marketOdds`, `overround`. لیست خالی **طبیعی است** (Value Bet نادر است). کرنر همیشه `corner_market_not_validated`.

## ۱۷) خطاها و لاگ‌ها
`adm $W/admin/status` → `overview.errors`؛ داشبورد → Observability. خطای قابل‌قبول گذرا: `provider_rate_limited`. نگران‌کننده: `internal_error` تکراری، `no such table`.

## ۱۸) چند اجرای متوالی Cron
۱ ساعت صبر؛ ≥۱۰ ردیف `cron_runs` با وضعیت `ok`/`partial`گذرا؛ `quota.auto_used` ≤ ۸۰؛ قفل Cron آزاد (`/admin/run-cron` ۲ بار پشت‌سرهم، دومی `skipped: locked` یا بدون کار). فقط بعد از این بخش، مدارک «معیار پذیرش» را بررسی کنید.

## ۱۹) بازگشت به نسخهٔ قبلی 🔑
- **Worker:** داشبورد → Workers & Pages → epicore-api → Deployments → سه‌نقطهٔ کنار نسخهٔ قبلی → **Rollback** ([مستندات](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks)). منابع (D1) برگردانده نمی‌شوند. یا در Git: `git revert <commit>` و push.
- **D1:** 0101 افزودنی است؛ نیازی به بازگشت ندارد (جدول اضافی بی‌ضرر است). در صورت خرابی داده: Workflow بازیابی عمداً در مخزن نیست (بازیابی دادهٔ پس از نقطهٔ بازگشت را از بین می‌برد). بازیابی فقط دستی و با تصمیم مالک، با فایل SQL بخش ۱-ب یا Time Travel خود Cloudflare انجام می‌شود؛ پیش از هر بازیابی با من مشورت کنید.
- **Frontend:** workflow Pages را روی commit قبلی اجرا کنید.

---
## معیار پذیرش (باید واقعاً دیده شود)
1) ورود به پنل ✔ (گزارش‌شده توسط مالک) 2) دریافت مسابقات لیگ‌های هدف 3) به‌روزرسانی مسابقه/ترکیب 4) تحلیل پس از ترکیب رسمی 5) پیش‌بینی/سیگنال 6) نتیجهٔ واقعی و ارزیابی 7) Cron پایدار (بخش ۱۸). کیفیت پیش‌بینی/سودآوری **جداگانه** و فقط با داده واقعی انباشته ارزیابی می‌شود.
