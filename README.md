# EPICORE V2 — تحلیل هوشمند فوتبال

فرانت‌اند PWA (GitHub Pages) + Cloudflare Worker + D1 + API-Football + Cron.
تحلیل هر بازی **فقط پس از تأیید رسمی ترکیب دو تیم** انجام می‌شود (Poisson/xG، کالیبراسیون، امتیاز سیگنال، اعتماد).

## ساختار
- `public/` فرانت‌اند (تم روز = سبز، تم شب = آبی/بنفش؛ فارسی/انگلیسی RTL/LTR). آدرس Worker در `public/config.js`.
- `worker/` Worker، موتور مدل، Cron، تست‌ها، اسکریپت‌ها.
- `worker/migrations/0100_...sql` تنها مایگریشن مجاز (فقط CREATE IF NOT EXISTS؛ داده‌ای حذف/بازنویسی نمی‌شود).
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
