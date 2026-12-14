# انتشار با Termux (اندروید) — فقط با تأیید خودتان اجرا کنید
> **Wrangler روی Termux نصب نمی‌شود** (workerd روی android/arm64 پشتیبانی ندارد). برای دیپلوی از Workers Builds (اتصال ریپوی GitHub در داشبورد Cloudflare) یا `proot-distro` (Ubuntu داخل Termux) استفاده کنید. دیتابیس را می‌توان از کنسول D1 داشبورد بررسی کرد.

## ۰) پیش‌نیاز
```
pkg update && pkg install nodejs git
npm i -g wrangler        # در صورت مشکل: npx wrangler ...
wrangler login
```
## ۱) آدرس Worker را بررسی کنید
در پیام شما `epicore-api.alix.offic1384.workers.dev` (با نقطه) بود ولی `config.js` پیش‌فرض `alix-offic1384` (با خط تیره) دارد. آدرس واقعی را از داشبورد Cloudflare ببینید و در `public/config.js` بگذارید. همین‌طور نام کاربری GitHub (`aliablooei` یا `aliabloei`) و `ALLOWED_ORIGINS` در `worker/wrangler.toml`.
## ۲) Worker
```
cd worker
npm test
npx wrangler secret put API_FOOTBALL_KEY
npx wrangler secret put EPICORE_ADMIN_TOKEN
npx wrangler deploy
```
## ۳) دیتابیس (فقط با اجازه، بعد از schema-check — docs/D1-SCHEMA-RECONCILIATION.md)
```
npx wrangler d1 migrations apply epicore-db --remote
```
(فقط `0100_...` در پوشه migrations است.)
## ۴) فرانت‌اند (GitHub Pages)
محتوای پوشه `public/` (شامل `config.js`، `i18n.js`، `sw.js`، `manifest.webmanifest`، `assets/`) را در ریشه ریپو `Aliablooei/Footballbet` (یا پوشه `/docs` با تنظیم Pages) کپی کنید:
```
git clone https://github.com/Aliablooei/Footballbet.git && cd Footballbet
cp -r ../EPICORE-V2/public/. .
git add -A && git commit -m "EPICORE V2" && git push
```
فایل‌های قدیمی را فقط پس از بررسی خودتان حذف کنید. در Settings → Pages شاخه را انتخاب کنید.
## ۵) بررسی
`https://<worker>/health` و سپس ورود ادمین در برنامه با توکن.
