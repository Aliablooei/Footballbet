# EPICORE V2 — تحلیل هوشمند فوتبال

فرانت‌اند PWA (GitHub Pages) + Cloudflare Worker + D1 + API-Football + Cron.
تحلیل هر بازی **فقط پس از تأیید رسمی ترکیب دو تیم** انجام می‌شود (Poisson/xG، کالیبراسیون، امتیاز سیگنال، اعتماد).

## ساختار
- `public/` فرانت‌اند (تم روز = سبز، تم شب = آبی/بنفش؛ فارسی/انگلیسی RTL/LTR). آدرس Worker در `public/config.js`.
- `worker/` Worker، موتور مدل، Cron، تست‌ها، اسکریپت‌ها.
- `worker/migrations/0100_...sql` (منجمد) و `0101_...sql` تنها مایگریشن‌های مجاز (فقط CREATE IF NOT EXISTS؛ داده‌ای حذف/بازنویسی نمی‌شود).
- `worker/migrations_legacy/` مایگریشن‌های قدیمی؛ **روی دیتابیس زنده اجرا نشوند**.
- `docs/` راهنماها: معماری، سیاست تحلیل، تطبیق D1، Secrets/D1/Cron، انتشار با Termux، تست‌ها و محدودیت‌ها.

## شروع سریع (محلی)
```
cd worker && npm test          # ۶۱ تست خودکار (Node ≥ 22 با node:sqlite)
npm run test:ui                # تست مرورگر واقعی (نیاز به Playwright/Chromium)
```
به Cloudflare یا دیتابیس زنده **چیزی خودکار تغییر نمی‌کند**؛ انتشار و مایگریشن فقط با دستور صریح خود شما (docs/DEPLOYMENT-TERMUX.md).

## هشدار صادقانه
هیچ بخشی روی Cloudflare/API-Football واقعی تست نشده (دسترسی و کلید نبود). جزئیات در `docs/TESTING-AND-LIMITATIONS.md`.


## نسخهٔ بازبینی‌شده (توجه)
- مایگریشن‌ها: `0100` (اعمال‌شده روی دیتابیس زنده، منجمد) و `0101_epicore_v2_stats_attempts.sql` (افزودنی، جدول `match_stats_attempts`؛ قبل از دیپلوی این نسخه لازم است).
- Circuit Breaker نرخ‌درخواست (۴۲۹) در همهٔ مراحل Cron؛ بودجه D1 با توقف سخت؛ آمار کرنر با retry.
- راه‌اندازی: `docs/GO-LIVE-CHECKLIST.md`؛ استقرار از گوشی: `docs/DEPLOYMENT-TERMUX.md` (Wrangler روی Termux کار نمی‌کند).
- وضعیت تست و محدودیت‌ها: `docs/TESTING-AND-LIMITATIONS.md`.
- ممیزی موتور (Signal/Value Bet، بک‌تست زمانی، قدرت حریف، کرنر): `docs/ENGINE-AUDIT-REPORT.md`.
