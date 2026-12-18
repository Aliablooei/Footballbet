// Real-browser UI test (Chromium via Playwright) against the real Worker handler on synthetic data.
const assert = require("node:assert/strict");
const { mkdirSync } = require("node:fs");
const { chromium } = require("playwright");
const SHOTS = process.env.SHOTS_DIR || require("path").join(require("os").tmpdir(), "epicore-ui-shots");
require("fs").mkdirSync(SHOTS, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
let passed = 0;
const ok = (name) => { passed++; console.log("ok -", name); };

(async () => {
  const { start, TOKEN } = await import("./server.mjs");
  const app = await start();
  const browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: "fa-IR", timezoneId: "Asia/Tehran", serviceWorkers: "allow" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/fonts\.(googleapis|gstatic)|ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION|BLOCKED|FAILED|TUNNEL)|Failed to load resource/i.test(m.text())) errors.push("console: " + m.text()); });
  const overflow = async (label) => { const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]); assert.ok(w[0] <= w[1] + 1, `${label}: horizontal overflow ${w}`); };
  const settle = async () => { await page.waitForFunction(() => !document.querySelector("#app .empty-state")?.textContent.match(/…$/) , null, { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(150); };
  const go = async (hash) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForTimeout(100); await settle(); };

  try {
    await page.goto(app.url + "/", { waitUntil: "load" });
    await page.waitForSelector(".metric", { timeout: 8000 });
    assert.equal(await page.getAttribute("html", "dir"), "rtl"); assert.equal(await page.getAttribute("html", "lang"), "fa");
    assert.match(await page.textContent("#connection"), /متصل/);
    assert.ok((await page.locator(".signal-card").count()) >= 1, "dashboard shows real signal cards");
    assert.ok((await page.locator(".match-card").count()) >= 2, "dashboard shows matches");
    await overflow("dashboard"); ok("dashboard loads RTL/fa, connected, real data, no overflow");
    await page.screenshot({ path: `${SHOTS}/dashboard-fa-green.png`, fullPage: false });

    // theme: dark in both modes (no white theme)
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
    const t1 = await page.getAttribute("html", "data-theme"); const b1 = await bg();
    await page.click("#themeBtn"); const t2 = await page.getAttribute("html", "data-theme"); const b2 = await bg();
    assert.notEqual(t1, t2); assert.deepEqual([t1, t2].sort(), ["blue", "green"]);
    for (const b of [b1, b2]) assert.ok(b.every((c) => c < 40), `background must be dark: ${b}`);
    const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
    assert.ok(accent, "accent defined"); ok("day(green)/night(blue) themes toggle; both dark; no white theme");

    // language -> LTR english
    await page.click("#langBtn"); await page.waitForTimeout(200); await settle();
    assert.equal(await page.getAttribute("html", "dir"), "ltr"); assert.equal(await page.getAttribute("html", "lang"), "en");
    assert.match(await page.textContent("#nav"), /Dashboard/); assert.match(await page.textContent("main"), /Top analytical opportunities/);
    await page.screenshot({ path: `${SHOTS}/dashboard-en-${await page.getAttribute("html", "data-theme")}.png` });
    await overflow("dashboard-en"); ok("language switch fa->en flips dir/lang and all text");
    assert.equal(await page.evaluate(() => localStorage.getItem("epicore-lang")), "en");

    // signals + filters
    await go("#/signals");
    const all = await page.locator(".signal-card").count(); assert.ok(all >= 1);
    const levelSel = page.locator("select").nth(1);
    await Promise.all([page.waitForResponse((r) => r.url().includes("level=A") && r.status() === 200), levelSel.selectOption("A")]);
    await page.waitForTimeout(200);
    const onlyA = await page.locator(".signal-card").count();
    assert.ok(await page.locator(".signal-card .badge.lvl-B").count() === 0, "level filter A shows no B cards");
    await Promise.all([page.waitForResponse((r) => r.url().includes("/api/signals") && !r.url().includes("level=")), levelSel.selectOption("")]);
    await page.waitForFunction((n) => document.querySelectorAll(".signal-card").length === n, all, { timeout: 8000 });
    await page.fill('input[type=search]', "zzzz-no-such-team");
    await page.waitForFunction(() => document.querySelectorAll(".signal-card").length === 0, null, { timeout: 8000 });
    assert.ok(await page.locator(".empty-state").count() >= 1);
    await page.fill('input[type=search]', "");
    await page.waitForFunction((n) => document.querySelectorAll(".signal-card").length === n, all, { timeout: 8000 });
    await overflow("signals"); ok("signals list, search filter and empty state work");

    // detail dialog
    await page.locator(".signal-card").first().click();
    await page.waitForSelector("#dialog[open] .pred-row", { timeout: 6000 });
    const d = await page.textContent("#dialogContent");
    assert.match(d, /Predictions/); assert.match(d, /Value Bet|Not a value bet|No market odds/); assert.match(d, /xG/); assert.match(d, /epicore-poisson-1\.0\.0/);
    await page.screenshot({ path: `${SHOTS}/detail-en.png` });
    await page.click("#closeDialog"); assert.equal(await page.locator("#dialog[open]").count(), 0);
    ok("match detail dialog shows real analysis (xG, predictions, model version)");

    // all other views render without errors
    for (const v of ["matches", "leagues", "ranking", "valuebets", "history", "performance", "rules"]) { await go("#/" + v); assert.ok((await page.textContent("#app")).length > 20, v); await overflow(v); }
    await go("#/performance"); assert.match(await page.textContent("#app"), /No settled predictions|Small sample|Reliable/);
    await go("#/valuebets"); assert.match(await page.textContent("#app"), /Value Bet/); await go("#/performance"); assert.match(await page.textContent("#app"), /Value bet performance/);
    await go("#/rules"); assert.match(await page.textContent("#app"), /70/); assert.match(await page.textContent("#app"), /85|84/);
    await go("#/leagues"); assert.match(await page.textContent("#app"), /Premier League/);
    await go("#/matches"); await page.waitForSelector(".match-card");
    ok("matches / leagues / ranking / history / performance / rules render");

    // XSS: hostile team name must be inert text
    await go("#/matches"); await page.waitForSelector(".match-card");
    assert.equal(await page.evaluate(() => window.__xss), undefined, "no script execution from data");
    assert.ok((await page.textContent("#app")).includes("<img src=x"), "hostile name shown as literal text");
    ok("XSS: hostile team name rendered as text, not executed");

    // admin
    await go("#/admin");
    assert.ok(await page.locator('input[type=password]').count() === 1);
    await page.fill('input[type=password]', "wrong-token"); await page.click(".primary-btn"); await page.waitForTimeout(500);
    assert.match(await page.textContent(".admin-login .notice"), /Invalid token/);
    await page.fill('input[type=password]', TOKEN); await page.click(".primary-btn");
    await page.waitForSelector(".quota", { timeout: 8000 });
    const adminText = await page.textContent("#app");
    assert.match(adminText, /API quota/); assert.match(adminText, /\/ 80/); assert.match(adminText, /\/ 90/);
    assert.ok(!adminText.includes(TOKEN) && !adminText.includes("KEY-UI-TEST"), "secrets never rendered");
    assert.ok((await page.evaluate(() => Object.keys(localStorage))).every((k) => ["epicore-lang", "epicore-theme"].includes(k)), "only language/theme prefs in localStorage");
    assert.ok(!(await page.evaluate(() => JSON.stringify({ ...localStorage }))).includes(TOKEN), "token not in localStorage");
    await page.screenshot({ path: `${SHOTS}/admin-en.png`, fullPage: true });
    await page.getByRole("button", { name: "Check D1 schema" }).click(); await page.waitForTimeout(500);
    assert.match(await page.textContent(".result"), /Schema matches expectations/);
    await page.getByRole("button", { name: "Run backtest" }).click(); await page.waitForTimeout(700);
    assert.match(await page.textContent(".result"), /evaluation_not_reliable/);
    await page.getByRole("button", { name: "Run Cron now" }).click(); await page.waitForTimeout(900);
    assert.match(await page.textContent(".result"), /d1_queries/);
    await overflow("admin"); ok("admin: wrong token rejected, login works, quota/secrets shown without values, schema-check/backtest/cron actions run");
    await page.getByRole("button", { name: "Sign out" }).click(); await page.waitForSelector('input[type=password]');
    assert.equal(await page.evaluate(() => sessionStorage.getItem("epicore-admin")), null); ok("admin sign-out clears token");

    // PWA
    const man = await page.evaluate(async () => (await fetch("./manifest.webmanifest")).json());
    assert.equal(man.display, "standalone"); assert.ok(man.icons.length >= 1);
    const sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (!r) return null; await navigator.serviceWorker.ready; return !!r.active; });
    assert.equal(sw, true, "service worker active"); ok("PWA: manifest valid, service worker registered and active");

    // desktop layout screenshot (fa, green)
    const dctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "fa-IR", timezoneId: "Asia/Tehran" });
    const dp = await dctx.newPage(); await dp.goto(app.url + "/#/signals"); await dp.waitForSelector(".signal-card"); await dp.screenshot({ path: `${SHOTS}/signals-desktop-fa.png` }); for (const h of ["#/", "#/matches", "#/performance"]) { await dp.goto(app.url + "/" + h); await dp.waitForTimeout(300); assert.equal(await dp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "desktop overflow on " + h); } ok("desktop 1280px: signals/matches/performance render without horizontal overflow"); await dctx.close();

    assert.deepEqual(errors, [], "no console/page errors: " + errors.join(" | "));
    ok("no console or page errors during the whole session");
    console.log(`\n# ui tests passed: ${passed}`);
  } catch (e) { console.error("UI TEST FAILED:", e.message, "\n", errors); process.exitCode = 1; await page.screenshot({ path: `${SHOTS}/failure.png` }).catch(() => {}); }
  finally { await browser.close(); app.server.close(); }
})();
