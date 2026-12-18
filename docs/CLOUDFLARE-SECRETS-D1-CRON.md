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
