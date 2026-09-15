'use strict';

// Real shared-origin tabs and service workers. Serve with serve.py 8781.
// Shell requests use the local server; this test needs no provider data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let playwright;
try { playwright = require('playwright'); }
catch (_) { throw new Error('playwright is not installed; run npm install'); }
const base = process.env.WX_UX_BASE_URL || 'http://localhost:8781';
const output = path.resolve(__dirname, '../.work-backlog/accounting-browser');
const candidates = [process.env.WX_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
const executablePath = candidates.find(candidate => candidate && fs.existsSync(candidate));
const results = [];
async function step(name, fn) {
  await fn();
  results.push({ name, pass: true });
  console.log('PASS ' + name);
}
async function idle(page) {
  await page.waitForFunction(() => window.WX && WX.ui && navigator.serviceWorker.controller && !document.getElementById('offlineBtn').disabled);
  await page.evaluate(() => WX.data.flush());
}
async function sameUsage(a, b) {
  await b.waitForFunction(expected => Math.abs(WX.data.todayBytes - expected) < 1,
    await a.evaluate(() => WX.data.todayBytes));
}
(async () => {
  fs.mkdirSync(output, { recursive: true });
  let browser;
  try {
    browser = await playwright.chromium.launch({ executablePath, headless: true });
  } catch (error) {
    console.error('Could not launch a browser for the accounting suite. If this is Playwright\'s own bundled ' +
      'Chromium (no WX_BROWSER_BIN and no local Chrome/Edge found), install it with: ' +
      'npx playwright install chromium');
    throw error;
  }
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  const errors = [];
  try {
    const a = await context.newPage(), b = await context.newPage();
    for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));
    await Promise.all([a.goto(base, { waitUntil: 'networkidle' }), b.goto(base, { waitUntil: 'networkidle' })]);
    await Promise.all([idle(a), idle(b)]);
    await step('two actual tabs share additive usage, cap changes and clear-history events', async () => {
      await a.evaluate(() => { WX.data.clearHistory(); WX.data.setCap(0, 'today'); });
      await b.waitForFunction(() => WX.data.todayBytes === 0);
      await a.evaluate(() => { WX.addData(1024, 'api', 'test-a', false); WX.data.flush(); });
      await b.evaluate(() => { WX.addData(2048, 'api', 'test-b', false); WX.data.flush(); });
      await a.waitForFunction(() => WX.data.todayBytes === 3072);
      await sameUsage(a, b);
      await a.evaluate(() => WX.data.setCap(0.002, 'today'));
      await b.waitForFunction(() => WX.data.capHit && WX.data.cap === 0.002 && WX.data.capScope === 'today');
      await b.evaluate(() => WX.data.clearHistory());
      await a.waitForFunction(() => !WX.data.capHit && WX.data.todayBytes === 0);
    });
    await step('two actual tabs release daily cap at rollover without a provider request', async () => {
      await a.evaluate(() => { WX.addData(4096, 'api', 'test-rollover', false); WX.data.flush(); });
      await b.waitForFunction(() => WX.data.capHit);
      const next = await a.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.getTime(); });
      await Promise.all([a, b].map(page => page.clock.setFixedTime(new Date(next))));
      await Promise.all([a, b].map(page => page.evaluate(t => WX.data.rolloverAt(new Date(t)), next)));
      for (const page of [a, b]) assert.deepStrictEqual(await page.evaluate(() => [WX.data.todayBytes, WX.data.capHit]), [0, false]);
      await Promise.all([a, b].map(page => page.clock.setFixedTime(new Date())));
      await a.evaluate(() => { WX.data.setCap(0, 'today'); WX.data.clearHistory(); });
      await b.waitForFunction(() => WX.data.cap === 0 && WX.data.todayBytes === 0);
    });
    await step('actual shell install settles once across two tabs and survives offline reload', async () => {
      // The two clicks can join a live operation or observe its completed
      // cache; both outcomes must reserve and bill exactly one transfer.
      await Promise.all([a, b].map(page => page.locator('#offlineBtn').click()));
      await Promise.all([a, b].map(page => page.waitForFunction(() => !document.getElementById('offlineTag').hidden)));
      await sameUsage(a, b);
      const installed = await a.evaluate(() => {
        const reserves = WX.store.keys('shellUsage.').filter(k => k.endsWith('.reserve'));
        const receipts = WX.store.keys('shellUsage.').filter(k => k.includes('.receipt.')).map(k => WX.store.get(k));
        return { reserves: reserves.length, spent: Math.max(...receipts.map(r => r.spent)),
          final: receipts.some(r => r.settled), reserved: WX.data.shellReservedBytes, today: WX.data.todayBytes };
      });
      assert.strictEqual(installed.reserves, 1);
      assert.strictEqual(installed.final, true);
      assert.strictEqual(installed.reserved, 0);
      // A pre-asset estimate can be larger than its final decoded body; use
      // the authoritative highest-sequence receipt for the actual debit.
      const finalSpent = await a.evaluate(() => WX.store.keys('shellUsage.').filter(k => k.includes('.receipt.'))
        .map(k => WX.store.get(k)).sort((x, y) => y.seq - x.seq)[0].spent);
      assert.strictEqual(installed.today, finalSpent);
      assert(finalSpent > 0 && finalSpent < 2560 * 1024);
      await context.setOffline(true);
      await Promise.all([a.reload({ waitUntil: 'networkidle' }), b.reload({ waitUntil: 'networkidle' })]);
      for (const page of [a, b]) {
        await page.waitForFunction(() => window.WX && !document.getElementById('offlineTag').hidden);
        assert.strictEqual(await page.evaluate(() => WX.data.todayBytes), finalSpent);
        assert.strictEqual(await page.evaluate(() => WX.data.totalBytes), 0);
        // The app shell has no <h1>; the brand in the title bar identifies it.
        assert.strictEqual(await page.locator('.brand').textContent(), 'WX-SCOPE');
      }
      results.push({ receiptBytes: finalSpent, reservations: installed.reserves, offlineReloadTabs: 2 });
    });
    assert.deepStrictEqual(errors, []);
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ browser: browser.version(), results, errors }, null, 2));
  } finally { await context.close(); await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
