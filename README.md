# DevYar

کتابخانهٔ منابع تیم با بات تلگرام، Cloudflare Workers و D1. بات از روی ریپلای و منشن، گفت‌وگو را برای بازبینی ثبت می‌کند. منابع اشتراکی پس از تأیید مدیر قابل جست‌وجو هستند.

## تست محلی

با Node.js 24، این دستورها را در پوشه‌ای اجرا کنید که `wrangler.jsonc` دارد.

```sh
npm ci
npm run check
npm test
npm run db:local
npm run dev
```

آدرس `http://localhost:8787/health` باید وضعیت `ok` نشان دهد. تست‌های خودکار از D1 محلی و پاسخ‌های شبیه‌سازی‌شدهٔ تلگرام استفاده می‌کنند. برای تنظیمات محرمانهٔ محلی از `.dev.vars` استفاده کنید.

## Cloudflare

1. در داشبورد Cloudflare یک D1 Database به نام `devyar` بسازید و شناسه را در بخش `d1_databases` فایل `wrangler.jsonc` قرار دهید.
2. پس از ورود به CLI با `npx wrangler login`، با `npm run db:remote` اسکیما را روی D1 ایجاد کنید.
3. در Workers & Pages یک Worker به نام `devyar` به GitHub وصل کنید. ریشهٔ Build همان پوشهٔ دارای `wrangler.jsonc` و دستور Deploy برابر `npm run deploy` است.
4. در **Worker → Settings → Variables and Secrets**، شناسهٔ گروه در `ALLOWED_CHAT_IDS` و شناسهٔ مدیر در `ADMIN_IDS` را با نوع Text تنظیم کنید. برای تنظیم تاپیک‌های گروه از `DISCUSSION_TOPIC_IDS`، `TOPIC_MAPPING` و `INTERNAL_TOPIC_IDS` استفاده کنید. در گروه Forum، تاپیک General با شناسهٔ `1` شناخته می‌شود.
5. در **Worker → Settings → Variables and Secrets**، توکن BotFather را در `TELEGRAM_BOT_TOKEN` و یک مقدار تصادفیِ مستقل را در `TELEGRAM_WEBHOOK_SECRET` به‌صورت Secret تنظیم کنید. برای استفاده از REST API می‌توانید توکن‌های خواندن، ثبت و مدیریت را هم از همین مسیر تنظیم کنید.
6. پس از پاسخ موفق `/health`، برای بات آزمایشی متغیرهای محرمانه را در محیط محلی بارگذاری کنید و `npm run webhook -- set https://<worker>/telegram/webhook` را بزنید. دستور `npm run webhook -- status` وضعیت را بررسی می‌کند. برای تغییر مسیر بات عملیاتی، ابتدا زمان جابه‌جایی از polling به webhook را مشخص کنید.

در یک گروه آزمایشی با تاپیک مجاز و امکان دریافت پیام‌های معمولی برای بات، یک متن یا لینک بفرستید. روی آن ریپلای کنید و بات را منشن کنید. بعد از تأیید مدیر، نتیجه را با `/search عبارت` و جدول `resources` بررسی کنید.

در پیش‌نمایش، می‌توانید چند دسته را علامت بزنید و یکی را برای انتشار اصلی انتخاب کنید. برای ویرایش تگ‌ها به پیش‌نمایش ریپلای کنید و مانند `/tags MCP، Excalidraw، رسم دیاگرام` فهرست را بفرستید. تغییرات روی همان پیام پیش‌نمایش نمایش داده می‌شوند.

`npm run db:export` ساختار و داده‌های D1 را در `devyar-backup.sql` دانلود می‌کند. این فایل در Git نادیده گرفته می‌شود.

## پنل مدیریت

پنل در مسیر `/admin/` همین Worker قرار دارد. مقادیر `PANEL_USERNAME`، `PANEL_PASSWORD` و `PANEL_SESSION_KEY` را در `.dev.vars` محلی یا به‌صورت Worker Secrets تنظیم کنید. کلید نشست را با `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` تولید کنید.

در تنظیمات پنل، برای هر دسته شناسهٔ تاپیک مقصد را ثبت کنید. بعد از تأیید و انتشار، منبع در کتابخانه ثبت می‌شود و بات یک پیام کوتاه با لینک پیام‌های اصلی و تگ‌ها به همان تاپیک می‌فرستد.

## AI اختیاری

برای تنظیم Gemini یا ارائه‌دهندهٔ دیگری سازگار با OpenAI، آدرس و مدل را با `AI_BASE_URL` و `AI_MODEL` و کلید را با Secret به نام `AI_API_KEY` تنظیم کنید. برای خاموش کردن پردازش AI از `AI_ENABLED=false` استفاده کنید.
