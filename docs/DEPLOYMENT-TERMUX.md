# انتشار از گوشی اندروید (Termux + داشبورد Cloudflare + وب GitHub)
> **Wrangler روی Termux نصب/اجرا نمی‌شود** (`Unsupported platform: android arm64` — workerd روی اندروید/ARM64 پشتیبانی ندارد). پس هیچ دستور `wrangler ...` را در Termux اجرا نکنید. راه‌های رسمی:
> 1. **Workers Builds** (اتصال ریپوی GitHub به Worker در داشبورد Cloudflare؛ هر push به `main` دیپلوی می‌کند) ← راه اصلی؛ تنظیم فعلی: Root directory = `worker`، Deploy command = `npx wrangler deploy`.
> 2. **GitHub Actions دستی** برای مایگریشن D1 (`.github/workflows/epicore-migration-0101.yml`، فقط `workflow_dispatch`).
> 3. اختیاری: `proot-distro` (Ubuntu داخل Termux) اگر خواستید Wrangler محلی داشته باشید.
> Termux فقط برای `git`, `curl` و (اگر خواستید) `npm test` به کار می‌رود. **هیچ‌چیز خودکار مایگریشن اجرا نمی‌کند؛ push فقط Worker را دیپلوی می‌کند.**

## ۰) پیش‌نیاز Termux (فقط تست/گیت)
```
pkg update && pkg install nodejs git
cd ~/epicore/worker && npm test          # بدون هیچ شبکه/توکن؛ API و D1 جعلی
```
## ۱) آدرس‌ها (تأییدشده توسط مالک از داشبورد)
Worker: `https://epicore-api.alix-offic1384.workers.dev` (خط تیره). Pages: `https://aliablooei.github.io`. `ALLOWED_ORIGINS` در `worker/wrangler.toml` فقط همین Origin است.
## ۲) Secrets (فقط داشبورد Cloudflare → Worker → Settings → Variables and Secrets)
`API_FOOTBALL_KEY` و `EPICORE_ADMIN_TOKEN` — هرگز در کد، GitHub، `config.js`، چت یا لاگ.
## ۳) مایگریشن‌ها (هر کدام فقط با تأیید صریح مالک)
- `0100` قبلاً روی دیتابیس زنده اعمال شده؛ **هرگز ویرایش یا دوباره اجرا نکنید** (ایدمپوتنت است ولی فایل منجمد است).
- `0101_epicore_v2_stats_attempts.sql` (جدول `match_stats_attempts`) **قبل از (یا همراه) دیپلوی این نسخه** لازم است؛ وگرنه `/admin/schema-check` آن را «missing» نشان می‌دهد و مرحلهٔ آمار کرنر خطا می‌دهد. اجرا: GitHub → Actions → «EPICORE D1 Migration 0101» → Run workflow (نیازمند Secret ریپو `CLOUDFLARE_API_TOKEN`). یا چسباندن محتوای فایل (فقط یک `CREATE TABLE IF NOT EXISTS` و یک `CREATE INDEX IF NOT EXISTS`) در کنسول D1 داشبورد.
## ۴) فرانت‌اند
محتوای `public/` در ریشهٔ ریپو برای GitHub Pages است؛ `public/config.js` به آدرس Worker بالا اشاره می‌کند.
## ۵) بررسی
`/health` و `/api/meta` (عمومی)، سپس ورود ادمین در برنامه. ترتیب کامل، دستورهای دقیق Termux، پشتیبان‌گیری و بازگشت: `docs/GO-LIVE-CHECKLIST.md`.

Workflowهای دستی (فقط `workflow_dispatch`): `epicore-migration-0101.yml` (فقط 0101؛ دستی)، `epicore-pages.yml` (انتشار `public/` روی Pages؛ Source باید «GitHub Actions» باشد)، `epicore-d1-backup.yml` (فقط‌خواندنی؛ فقط وضعیت موفق/ناموفق Time Travel، بدون چاپ bookmark). Workflowهای اجرای مجدد `0100` و بازیابی (Restore) عمداً در مخزن نیستند. Workflowهایی که به Cloudflare وصل می‌شوند، Variable ریپو `CLOUDFLARE_ACCOUNT_ID` و Secret `CLOUDFLARE_API_TOKEN` می‌خواهند و بدون آن‌ها با پیام واضح متوقف می‌شوند.
