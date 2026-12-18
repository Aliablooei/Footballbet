# Secrets / D1 / Cron
Secrets فقط در Cloudflare (هرگز در کد، GitHub یا config.js):
```
(در داشبورد: Worker → Settings → Variables and Secrets؛ Wrangler روی Termux اجرا نمی‌شود)
```
Cron در `wrangler.toml` (`*/5 * * * *`) با `wrangler deploy` فعال می‌شود. D1 binding: `DB` / `epicore-db`.
پلن رایگان: حدود ۵۰ کوئری D1 در هر اجرا؛ `D1_QUERY_LIMIT` پیش‌فرض ۴۵. در پلن پولی می‌توانید افزایش دهید.
بعد از دیپلوی (با اجازه شما) از پنل ادمین: «همگام‌سازی لیگ‌ها» → «تعیین لیگ‌های پیش‌فرض» → «همگام‌سازی برنامه». شناسه‌ها/فصل‌ها از API اعتبارسنجی می‌شوند، حدس زده نمی‌شوند.
بک‌تست آفلاین (Termux): خروجی `scripts/export-matches.sql` را با `wrangler d1 execute --json` بگیرید و `npm run backtest -- file.json`.

بودجه D1: همهٔ کوئری‌های هر اجرا (قفل، شروع/پایان cron_runs، آزادسازی قفل؛ batch به‌ازای هر statement) شمرده می‌شوند، حد سخت است و ۲ کوئری پایانی رزرو می‌ماند. ۴۲۹ API-Football: Circuit Breaker همان اجرا را برای تماس‌های provider متوقف می‌کند؛ تحلیل از دادهٔ ذخیره‌شده ادامه می‌یابد.

## Workers Builds: شاخه‌های غیر Production (Preview)
- Workers Builds برای شاخه‌ها/PRها به‌طور پیش‌فرض `npx wrangler preview` را اجرا می‌کند (Production همچنان `npx wrangler deploy` روی `main`). این دستور بدون بلوک `previews` در `wrangler.toml` خطای «missing a previews block» می‌دهد؛ برای همین یک بلوک **خالی** `[previews]` در `worker/wrangler.toml` هست.
- Previewها تنظیمات Production را به ارث نمی‌برند: Preview بدون D1، بدون `vars` و بدون Secret ساخته می‌شود و به دیتابیس Production دست نمی‌زند. **هرگز `[[d1_databases]]` (شناسهٔ دیتابیس Production) را داخل `[previews]` کپی نکنید** (Previewهایی که `database_id` یکسان دارند ردیف‌ها را به اشتراک می‌گذارند). Cron و routeها فقط Production را هدف می‌گیرند.
- Root directory در تنظیمات Build باید `worker` باشد (جایی که `wrangler.toml` است)؛ با Root = `/` ابزار فایل پیکربندی را پیدا نمی‌کند.
- اگر نمی‌خواهید Previewها ساخته شوند: Cloudflare ← Worker ← Settings ← Build ← Branch control ← حذف تیک «Enable Preview Builds» (بدون تغییر فایل).
