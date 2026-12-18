# EPICORE Worker
- ورودی: `src/index.js` (fetch + scheduled). مسیرها: `src/api.js`. SQL فقط در `src/db/repo.js`.
- مدل: `src/engine/*`. کارها: `src/jobs/*` (sync, lineups, analysis, results, scheduler).
- Secrets: `API_FOOTBALL_KEY`, `EPICORE_ADMIN_TOKEN` (فقط با `wrangler secret put`).
- دستورها: `npm test`, `npm run test:ui`, `npm run gen:migration`, `npm run backtest -- <export.json>`, `npm run deploy` (فقط با اجازه شما).
- Endpointهای عمومی: `/health /api/meta /api/competitions /api/countries /api/matches /api/matches/:id /api/signals /api/ranking /api/signals/history /api/performance`.
- Endpointهای ادمین (Bearer): `GET /admin/status|schema-check|competitions|countries`، `POST /admin/sync-leagues|competitions|resolve-defaults|sync-fixtures|lineup-scan|run-analysis|run-cron|evaluate|backtest`.

## تست
`npm test` (۱۳۹ تست، بدون شبکه، با D1/API جعلی). `npm run test:ui` نیازمند `npm install` + `npx playwright install chromium` (نه روی Termux). مایگریشن‌ها: `0100` منجمد، `0101` افزودنی.
