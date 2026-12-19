# تقویم تعطیلات و پیشنهاد مرخصی

یک Cloudflare Worker که تقویم سال جاری شمسی را از [time.ir](https://www.time.ir) می‌خواند و یک نمای تقویمی فارسی (RTL) نمایش می‌دهد: تعطیلات رسمی، جمعه‌ها، امروز، و روزهای پیشنهادی مرخصی برای ساخت پل تعطیلی تا پایان سال شمسی.

## امکانات
- شمارش معکوس تا تعطیلی بعدی و جمعه بعدی
- تقویم شمسی با رنگ‌بندی: تعطیل رسمی (قرمز)، پیشنهاد مرخصی (زرد)، امروز (سبز)، جمعه (بنفش)
- پیشنهاد مرخصی فقط وقتی یک روز کاری بین دو بازه تعطیلی/جمعه گیر افتاده باشد
- داده‌ها در Cloudflare KV کش می‌شوند و فقط با تغییر ماه شمسی (یا `?refresh=1`) دوباره از time.ir خوانده می‌شوند
- بدون نیاز به سرور؛ اجرا روی Cloudflare Workers

## اجرا و دیپلوی

پیش‌نیاز: Node.js و حساب Cloudflare.

```bash
npm install
```

یک فایل `wrangler.toml` بسازید (نمونه: `wrangler.toml.example`):

```toml
name = "holiday-report"
main = "src/worker.js"
compatibility_date = "2026-11-01"

# account_id = "YOUR_CLOUDFLARE_ACCOUNT_ID"

[[kv_namespaces]]
binding = "HOLIDAY_KV"
id = "YOUR_KV_NAMESPACE_ID"
```

ساخت namespace و دیپلوی:

```bash
npx wrangler kv namespace create HOLIDAY_KV
# id خروجی را در wrangler.toml قرار دهید
npx wrangler deploy
```

اجرای محلی:

```bash
npx wrangler dev
```

## API
- `GET /` صفحه تقویم
- `GET /api/holidays` خروجی JSON (شامل تعطیلات، پیشنهادها، تقویم)
- `GET /api/holidays?refresh=1` تازه‌سازی اجباری کش

## نکات امنیتی
- `wrangler.toml` در `.gitignore` است چون شامل شناسه حساب و KV می‌شود؛ از `wrangler.toml.example` استفاده کنید.
- توکن‌ها/کلیدهای Cloudflare را کامیت نکنید (`.dev.vars` و `.env` هم نادیده گرفته شده‌اند).
- داده‌ها فقط از `time.ir` خوانده می‌شوند و هیچ اطلاعات کاربری جمع‌آوری یا ذخیره نمی‌شود.

## مجوز
MIT
