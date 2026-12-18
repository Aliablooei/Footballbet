# تطبیق ساختار D1 (تأییدشده با خروجی واقعی، ۱۴ دسامبر ۲۰۲۶)

منبع: خروجی `sqlite_master` دیتابیس `epicore-db` که مالک از کنسول Cloudflare گرفت (۱۵ جدول، ۱۲ ایندکس، ۱۶ تریگر، شناسه‌ها TEXT، بدون جدول `d1_migrations`).
نسخه‌ی عیناً همان DDL در `worker/schema/live-schema.sql` است و **تست‌ها روی آن اجرا می‌شوند** (فقط محلی؛ هرگز روی دیتابیس زنده اعمال نمی‌شود).

## نتیجه‌ی تطبیق
- نام جدول‌ها و ستون‌ها با `EXISTING` یکی بود (فقط `odds_snapshots.created_at` در فهرست من نبود؛ اضافه شد). تست خودکار این برابری را نگه می‌دارد.
- ۱۱ جدول جدید `0100` با هیچ جدول موجود هم‌نام نیستند، پس `CREATE TABLE IF NOT EXISTS` چیزی را رد/بازنویسی نمی‌کند.
- ایندکس‌های اختیاری قبلی تقریباً همه از قبل در دیتابیس بودند؛ فقط یکی (`matches(analysis_status,kickoff_at)`) باقی ماند و اختیاری است.

## مغایرت‌هایی که با قیدهای واقعی پیدا و در کد اصلاح شد (روی دیتابیس زنده خطا می‌دادند)
| محل | فرض اشتباه | واقعیت (CHECK) | اصلاح |
|---|---|---|---|
| `scheduled_analysis_jobs.analysis_type` | `lineup_check`, `analysis` | فقط `initial/final/emergency` | بررسی ترکیب = `initial`، تحلیل = `final` |
| `scheduled_analysis_jobs.status` | `done`, `expired`, `exhausted` | فقط `pending/running/completed/failed/cancelled` | `completed` / `cancelled` (+ `last_error`) |
| `analysis_runs.analysis_type` | `pre_match` | `initial/final/emergency/manual/backtest` | `final` |
| `signal_evaluations.status` | `successful/failed/unevaluable` | `pending/won/lost/void/cancelled` | `won/lost/void/cancelled` (API و رابط هم) |
| `predictions.confidence` | بازه ۰ تا ۱ | بازه ۰ تا ۱۰۰ | ذخیره به درصد، هنگام خواندن به کسر برمی‌گردد |
| `predictions.fair_odds` | ممکن بود ۱ شود | باید > ۱ باشد | اگر ≤ ۱ بود NULL |

## تریگرهای immutable
`predictions, signals, signal_evaluations, odds_snapshots, data_snapshots, match_results, api_usage_logs, audit_logs` اجازه‌ی UPDATE/DELETE نمی‌دهند. کد فقط INSERT روی آن‌ها می‌زند (در تست‌ها با تریگرهای واقعی تأیید شد). جدول‌های ما (کش، سهمیه، قفل و ...) خارج از این تریگرها هستند.

## هنوز تأیید نشده
داده‌ی موجود در جدول‌ها (مثلاً مقدارهای واقعی `status` بازی‌ها یا اینکه لیگ‌ها همگام شده‌اند) را ندیده‌ام؛ فقط ساختار را.


## مایگریشن 0101
`0101_epicore_v2_stats_attempts.sql` فقط `CREATE TABLE IF NOT EXISTS match_stats_attempts` و یک ایندکس اضافه می‌کند (ردیابی تلاش‌های دریافت آمار جدا از خود داده). `0100` بدون تغییر. دیتابیس زنده فاقد جدول `d1_migrations` است (با `d1 execute --file` اعمال شده)، پس از `wrangler d1 migrations apply` استفاده نکنید.
