# معماری
GitHub Pages (PWA، فقط shell استاتیک کش می‌شود، API هرگز کش SW نمی‌شود) → Cloudflare Worker → D1 و API-Football.

## چرخه Cron (هر ۵ دقیقه، `runTick`)
۱) برنامه‌ریزی بازی‌ها ۲) بررسی ترکیب (کیک‌آف −۶۰/−۴۰/−۲۵ دقیقه، حداکثر ۳ بار؛ بعد `not_analyzed`) ۳) تحلیل بازی‌های با ترکیب تأییدشده ۴) نتایج (فاصله ۳۰ دقیقه) ۵) ارزیابی سیگنال‌ها ۶) همگام‌سازی برنامه (هر ۱۲ ساعت) ۷) آمار ۸) پاکسازی کش.
قفل `job_locks` از اجرای هم‌زمان جلوگیری می‌کند.

## سهمیه API
یک `UPDATE ... WHERE used < limit` اتمیک؛ خودکار ≤۸۰، کل ≤۹۰ در روز UTC. بودجه نرم هر کار: sync 12، lineups 30، analysis 22، results 10، stats 6. کش + لاگ مصرف. کلید هرگز لاگ/برگردانده نمی‌شود.

## D1
شناسه‌ها متنی و قطعی (`apifb:fx:123`). نوشتن‌های حجمی با `json_each(?)` (حد ۱۰۰ پارامتر). محدودیت ~۵۰ کوئری در هر فراخوانی (پلن رایگان) با `D1_QUERY_LIMIT` (پیش‌فرض ۴۵) و `withQueryBudget` رعایت می‌شود. تحلیل هر بازی در یک batch تراکنشی ذخیره می‌شود و دوباره اجرا نمی‌شود (`analyzed_at`).

## ظرفیت
با بودجه ۸۰ درخواست خودکار در روز، تقریباً ۷ تا ۱۲ بازی تحلیل‌شده در روز (بسته به کش و تعداد تیم‌ها). بازی‌های بیشتر به‌صورت صادقانه `not_analyzed` می‌شوند.


## افزوده‌ها (بازبینی)
- `lib/budget.js`: بودجه D1 سخت + رزرو؛ `lib/provider.js`: تشخیص ۴۲۹ و breaker هر اجرا؛ `match_stats_attempts` (0101): وضعیت تلاش جدا از داده؛ `planLineupJobs/dueLineupJobs` فقط برای `lineups_confirmed=0`.
- `engine/value.js` (Value Bet)، `engine/experiments.js` (مقایسهٔ آزمایشی، بدون اثر روی تولید)، `splitByKickoffGroups` + `settleMinutes` در `engine/backtest.js`.
