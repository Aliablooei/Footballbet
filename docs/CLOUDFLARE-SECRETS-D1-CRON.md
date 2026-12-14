# Secrets / D1 / Cron
Secrets فقط در Cloudflare (هرگز در کد، GitHub یا config.js):
```
cd worker
npx wrangler secret put API_FOOTBALL_KEY
npx wrangler secret put EPICORE_ADMIN_TOKEN
```
Cron در `wrangler.toml` (`*/5 * * * *`) با `wrangler deploy` فعال می‌شود. D1 binding: `DB` / `epicore-db`.
پلن رایگان: حدود ۵۰ کوئری D1 در هر اجرا؛ `D1_QUERY_LIMIT` پیش‌فرض ۴۵. در پلن پولی می‌توانید افزایش دهید.
بعد از دیپلوی (با اجازه شما) از پنل ادمین: «همگام‌سازی لیگ‌ها» → «تعیین لیگ‌های پیش‌فرض» → «همگام‌سازی برنامه». شناسه‌ها/فصل‌ها از API اعتبارسنجی می‌شوند، حدس زده نمی‌شوند.
بک‌تست آفلاین (Termux): خروجی `scripts/export-matches.sql` را با `wrangler d1 execute --json` بگیرید و `npm run backtest -- file.json`.
