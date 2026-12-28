'use strict';

// Served-browser UX regressions. No provider traffic: remote requests are
// fulfilled with fixtures or rejected. Run serve.py 8781, then this script.
// Optional WX_UX_BASE_URL / WX_BROWSER_BIN / NODE_PATH override local setup.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let playwright;
try { playwright = require('playwright'); }
catch (_) { throw new Error('playwright is not installed; run npm install'); }
const base = process.env.WX_UX_BASE_URL || 'http://localhost:8781';
const output = path.resolve(__dirname, '../.work-backlog/ux-browser');
fs.mkdirSync(output, { recursive: true });
const candidates = [process.env.WX_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
const executablePath = candidates.find(candidate => candidate && fs.existsSync(candidate));
// A valid 1x1 transparent RGBA PNG. Tiles are decoded with createImageBitmap
// since #22, which rejects the slightly malformed pixel an <img> used to accept.
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');
const results = [], screenshots = [];
const now = Date.now(), epoch = Math.floor(now / 1000);
const iso = delta => new Date(now + delta).toISOString();
const location = { lat: 35.47, lon: -97.52, source: 'saved', name: 'Oklahoma City' };
const places = Array.from({ length: 8 }, (_, i) => ({ lat: 35 + i, lon: -97, name: 'Place ' + (i + 1) }));
function alert(id, description) {
  return { id, type: 'Feature', geometry: null, properties: {
    event: 'Severe Thunderstorm Warning', severity: 'Severe', certainty: 'Observed', urgency: 'Immediate',
    sent: iso(-600000), effective: iso(-600000), onset: iso(-600000), expires: iso(3600000),
    areaDesc: 'Fixture County', description: description || 'Fixture warning. Take shelter indoors.', instruction: 'Fixture instructions.'
  } };
}
function periods(hourly) {
  return Array.from({ length: hourly ? 16 : 4 }, (_, i) => ({
    number: i + 1, name: i === 0 ? 'Tonight' : 'Forecast period ' + (i + 1),
    startTime: iso(i * (hourly ? 3600000 : 43200000)), endTime: iso((i + 1) * (hourly ? 3600000 : 43200000)),
    isDaytime: i % 2 === 0, temperature: 72 + i, temperatureUnit: 'F',
    shortForecast: 'Partly cloudy with a chance of thunderstorms',
    detailedForecast: 'A deliberately long forecast description that must wrap and remain readable without hovering or making another provider request. Thunderstorms may develop later in the period.',
    probabilityOfPrecipitation: { value: 40 }, windSpeed: '5 mph', windDirection: 'S'
  }));
}

async function fixture(browser, options = {}) {
  const context = await browser.newContext({ viewport: options.viewport || { width: 1280, height: 720 },
    deviceScaleFactor: options.scale || 1, serviceWorkers: 'block', geolocation: { latitude: 35.47, longitude: -97.52 },
    permissions: ['geolocation'], reducedMotion: 'reduce' });
  // These scenarios test the ask-first contract, which is Metered mode. The app
  // defaults to Unmetered; M01 covers that default by passing metered: false.
  const storage = Object.assign({ basemap: false, townLabels: false, metered: true }, options.storage || {});
  await context.addInitScript(values => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem('wxscope.' + key, JSON.stringify(value));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Fixture clipboard refusal'); } } });
  }, storage);
  const state = { requests: [], errors: [], warnings: [alert('main-warning')], alertFailure: false, radarDelay: 0 };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === new URL(base).origin) return route.continue();
    state.requests.push({ url: req.url(), method: req.method() });
    const headers = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Date, Layer-Time-Actual', date: new Date().toUTCString() };
    const json = body => route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(body) });
    if (url.hostname === 'api.weather.gov') {
      if (url.pathname.includes('/alerts/')) {
        if (state.alertFailure) return route.fulfill({ status: 503, headers, body: 'Fixture outage' });
        const point = url.searchParams.get('point') || '';
        return json({ type: 'FeatureCollection', features: point.startsWith('35.4700') ? state.warnings : [] });
      }
      if (url.pathname.startsWith('/points/')) return json({ properties: { observationStations: 'https://api.weather.gov/gridpoints/OUN/100,100/stations', forecast: 'https://api.weather.gov/gridpoints/OUN/100,100/forecast', forecastHourly: 'https://api.weather.gov/gridpoints/OUN/100,100/forecast/hourly', timeZone: 'America/Chicago', relativeLocation: { properties: { city: 'Oklahoma City', state: 'OK' } } } });
      if (url.pathname.includes('/observations/latest')) return json({ properties: { timestamp: iso(-300000), textDescription: 'Partly cloudy', temperature: { value: 22 }, windSpeed: { value: 8 }, windDirection: { value: 180 }, relativeHumidity: { value: 60 }, dewpoint: { value: 14 }, barometricPressure: { value: 101300 }, visibility: { value: 16000 }, cloudLayers: [] } });
      if (url.pathname.endsWith('/stations')) return json({ features: [{ properties: { stationIdentifier: 'KOKC', name: 'Oklahoma City fixture' } }] });
      if (url.pathname.includes('/forecast')) return json({ properties: { generatedAt: iso(-600000), periods: periods(url.pathname.endsWith('/hourly')) } });
    }
    if (url.hostname === 'api.rainviewer.com') {
      if (state.radarDelay) await new Promise(resolve => setTimeout(resolve, state.radarDelay));
      return json({ host: 'https://tile.rainviewer.com', radar: { past: [epoch - 1200, epoch - 600].map(time => ({ time, path: '/v2/radar/' + time.toString(16) })) } });
    }
    if (url.hostname === 'gibs.earthdata.nasa.gov' && req.method() === 'HEAD') {
      if (state.radarDelay) await new Promise(resolve => setTimeout(resolve, state.radarDelay));
      headers['layer-time-actual'] = new Date((epoch - 1800) * 1000).toISOString();
      return route.fulfill({ status: 200, headers, body: '' });
    }
    if (url.hostname === 'tile.rainviewer.com' || url.hostname === 'gibs.earthdata.nasa.gov') return route.fulfill({ status: 200, contentType: 'image/png', headers, body: pixel });
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => state.errors.push(error.message));
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.WX && WX.radar && document.getElementById('alertsCheckBtn').onclick);
  return { context, page, state };
}

async function step(name, work) {
  try { await work(); results.push({ name, pass: true }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, pass: false, error: error.message }); console.error('FAIL ' + name + ': ' + error.message); }
}
async function text(page, selector) { return (await page.locator(selector).textContent()) || ''; }
async function shot(page, label) {
  const file = path.join(output, label + '.png');
  await page.screenshot({ path: file, fullPage: true });
  screenshots.push(file);
}
async function locationViaUI(page, lat, lon) {
  await page.locator('#changeLocationBtn').click();
  await page.locator('#latIn').fill(String(lat));
  await page.locator('#lonIn').fill(String(lon));
  await page.locator('#locSetBtn').click();
}

async function launchBrowser() {
  try {
    return await playwright.chromium.launch({ executablePath, headless: true, args: ['--disable-gpu'] });
  } catch (error) {
    console.error('Could not launch a browser for the UX suite. If this is Playwright\'s own bundled ' +
      'Chromium (no WX_BROWSER_BIN and no local Chrome/Edge found), install it with: ' +
      'npx playwright install chromium');
    throw error;
  }
}

async function run() {
  const browser = await launchBrowser();
  try {
    await step('Q01 first-run methods, invalid input, local map onboarding', async () => {
      const h = await fixture(browser);
      try {
        // #21: without a geocoder proxy, served search uses the offline city/ZIP
        // index. It is enabled, but boot must not have fetched the index.
        assert(await h.page.locator('#searchIn').isEnabled());
        assert.match(await h.page.locator('#searchBtn').getAttribute('title'), /city\/ZIP index/);
        assert.match(await text(h.page, '#geocodeNote'), /City\/ZIP search works offline/i);
        assert(await h.page.locator('#locBtn').isVisible());
        assert.strictEqual(h.state.requests.length, 0, 'boot spent provider data');
        await locationViaUI(h.page, '35north', -97.52);
        assert.strictEqual(await h.page.locator('#latIn').getAttribute('aria-invalid'), 'true');
        assert.strictEqual(await h.page.locator('#latIn').inputValue(), '35north');
        assert.strictEqual(await h.page.evaluate(() => WX.hasLocation()), false);
        await locationViaUI(h.page, 35.47, -97.52);
        await h.page.waitForFunction(() => WX.hasLocation() && WX.mapview.map);
        assert.strictEqual(h.state.requests.length, 0, 'coordinate entry silently loaded weather');
        assert.match(await text(h.page, '#weatherStartLabel'), /not checked/i);
        assert(await h.page.locator('#startAlertsBtn').isVisible());
        assert(await h.page.locator('#startRadarBtn').isVisible());
        assert.deepStrictEqual(h.state.errors, []);
        await shot(h.page, 'onboarding-1280x720');
      } finally { await h.context.close(); }
    });

    await step('M01 unmetered default loads weather on location and drops price tags', async () => {
      const h = await fixture(browser, { storage: { metered: false } });
      try {
        assert.strictEqual(await text(h.page, '#meteredBtn'), 'Unmetered');
        assert.strictEqual(h.state.requests.length, 0, 'boot spent provider data with no location');
        await locationViaUI(h.page, 35.47, -97.52);
        await h.page.waitForFunction(() => WX.alerts.everChecked);
        const urls = () => h.state.requests.map(r => r.url).join(' ');
        await h.page.waitForFunction(() => WX.radar.open || WX.radar.loading);
        assert.match(urls(), /api\.weather\.gov\/alerts/, 'alerts were not checked automatically');
        assert.match(urls(), /api\.weather\.gov\/points/, 'conditions were not read automatically');
        assert.doesNotMatch(await text(h.page, '#alertsCheckBtn'), /KB/, 'unmetered button still shows a price');
        await h.page.locator('#meteredBtn').click();
        assert.strictEqual(await text(h.page, '#meteredBtn'), 'Metered');
        assert.match(await text(h.page, '#alertsCheckBtn'), /KB/, 'metered button lost its price');
      } finally { await h.context.close(); }
    });

    await step('M02 unmetered boot on a saved place loads weather without a click', async () => {
      // initCore() emits data:ready synchronously; a listener registered after
      // it never fired, so a reload on a saved place stayed unchecked.
      const h = await fixture(browser, { storage: { metered: false, location } });
      try {
        await h.page.waitForFunction(() => WX.alerts.everChecked, null, { timeout: 10000 });
        assert.match(h.state.requests.map(r => r.url).join(' '), /api\.weather\.gov\/alerts/);
      } finally { await h.context.close(); }
    });

    await step('M02b unmetered reopen checks alerts again on a place checked before', async () => {
      // The seen-id baseline stored by the first visit is not a check: reading
      // it as one left a returning user with no alert request at all.
      const h = await fixture(browser, { storage: { metered: false, location } });
      const alertRequests = () => h.state.requests.filter(r => r.url.includes('api.weather.gov/alerts')).length;
      try {
        await h.page.waitForFunction(() => localStorage.getItem('wxscope.seenAlertLocation') && WX.alerts.everChecked);
        assert.strictEqual(alertRequests(), 1);
        await h.page.reload();
        await h.page.waitForFunction(() => /Last checked/.test(document.getElementById('alertsMeta').textContent), null, { timeout: 10000 });
        assert.strictEqual(alertRequests(), 2, 'a stored baseline suppressed the alert check');
      } finally { await h.context.close(); }
    });

    await step('M03 info markers show their help and the cost table fits the sidebar', async () => {
      const h = await fixture(browser, { storage: { location }, viewport: { width: 1440, height: 900 } });
      try {
        const markers = await h.page.locator('.info[data-tip]').count();
        assert(markers >= 6, 'expected visible info markers, found ' + markers);
        await h.page.locator('#dataDetails > summary').click();
        const marker = h.page.locator('#dataDetails .info[data-tip]').first();
        await marker.scrollIntoViewIfNeeded();
        await marker.hover();
        const tip = h.page.locator('.info-tip');
        await tip.waitFor({ state: 'visible' });
        assert.strictEqual(await tip.textContent(), await marker.getAttribute('data-tip'));
        const box = await tip.boundingBox();
        assert(box.x >= 0 && box.x + box.width <= 1440 && box.y >= 0 && box.y + box.height <= 900, 'tooltip left the viewport');
        await h.page.keyboard.press('Escape');
        await tip.waitFor({ state: 'hidden' });
        await marker.focus();
        await tip.waitFor({ state: 'visible' });
        const overflow = await h.page.evaluate(() => {
          const table = document.querySelector('.cost-table');
          const costs = table.closest('.costs').getBoundingClientRect();
          return [...table.querySelectorAll('td')].filter(td => td.getBoundingClientRect().right > costs.right + 1 || td.scrollWidth > td.clientWidth + 1).map(td => td.textContent);
        });
        assert.deepStrictEqual(overflow, [], 'cost table cells overflow the panel');
      } finally { await h.context.close(); }
    });

    await step('Q04 summary refusal keeps selectable preview and returns focus', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        await h.page.locator('#summaryBtn').click();
        assert(await h.page.locator('#summaryDialog').isVisible());
        assert.strictEqual(await h.page.locator('#summaryText').getAttribute('readonly'), '');
        assert.match(await h.page.locator('#summaryText').inputValue(), /not checked|not been checked/i);
        await h.page.locator('#summaryCopyBtn').click();
        assert.match(await text(h.page, '#summaryStatus'), /refused/);
        assert.strictEqual(await h.page.evaluate(() => document.activeElement.id), 'summaryText');
        await h.page.keyboard.press('Escape');
        assert(!(await h.page.locator('#summaryDialog').isVisible()));
        assert.strictEqual(await h.page.evaluate(() => document.activeElement.id), 'summaryBtn');
        assert.strictEqual(h.state.requests.length, 0);
      } finally { await h.context.close(); }
    });

    await step('Q05 saved nickname, rename, delete, Undo and full-list replacement', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        await h.page.locator('#changeLocationBtn').click();
        await h.page.locator('#saveLocBtn').click();
        await h.page.locator('#savedNameIn').fill('Home');
        await h.page.locator('#savedConfirmBtn').click();
        assert.match(await text(h.page, '#savedList'), /Home/);
        await h.page.getByRole('button', { name: 'Rename Home', exact: true }).click();
        await h.page.locator('#savedNameIn').fill('Home base');
        await h.page.locator('#savedConfirmBtn').click();
        await h.page.getByRole('button', { name: 'Remove Home base', exact: true }).click();
        assert.strictEqual(await h.page.evaluate(() => document.activeElement.id), 'saveLocBtn');
        await h.page.locator('#savedUndoBtn').click();
        assert.match(await text(h.page, '#savedList'), /Home base/);
        await h.page.evaluate(saved => localStorage.setItem('wxscope.savedPlaces', JSON.stringify(saved)), places);
        await h.page.reload({ waitUntil: 'networkidle' });
        await h.page.locator('#changeLocationBtn').click();
        await h.page.locator('#saveLocBtn').click();
        assert(await h.page.locator('#savedReplace').isVisible());
        await h.page.locator('#savedNameIn').fill('Ninth place');
        await h.page.locator('#savedConfirmBtn').click();
        assert.match(await text(h.page, '#savedDialogStatus'), /Choose a place/);
        assert.strictEqual(await h.page.evaluate(() => WX.location.savedPlaces().length), 8);
        await h.page.locator('#savedReplaceSelect').selectOption('3');
        await h.page.locator('#savedConfirmBtn').click();
        const saved = await h.page.evaluate(() => WX.location.savedPlaces());
        assert.strictEqual(saved.length, 8);
        assert(saved.some(p => p.name === 'Ninth place'));
        assert(!saved.some(p => p.name === 'Place 4'));
        assert.strictEqual(h.state.requests.length, 0, 'saved-place local actions spent network');
      } finally { await h.context.close(); }
    });

    await step('Q11 Q18 Q20 alert context, failure recovery, cached watch details', async () => {
      const h = await fixture(browser, { storage: { location, savedPlaces: [places[0]] } });
      try {
        assert.strictEqual(await h.page.locator('#alertSettings').evaluate(el => el.open), false);
        await h.page.locator('#alertSettings > summary').click();
        assert(await h.page.locator('#adaptToggle').isDisabled());
        await h.page.locator('#alertSettings > summary').click();
        await h.page.locator('#startAlertsBtn').click();
        await h.page.locator('.alert-head').waitFor();
        await h.page.locator('.alert-head').click();
        await h.page.locator('.alert-head').focus();
        h.state.warnings = [alert('main-warning', 'The refreshed fixture warning preserves reading context.')];
        await h.page.evaluate(() => WX.alerts.load());
        assert.strictEqual(await h.page.locator('.alert-head').getAttribute('aria-expanded'), 'true');
        assert(await h.page.evaluate(() => document.activeElement.classList.contains('alert-head')));
        const beforeWatch = await h.page.evaluate(() => ({ lat: WX.state.lat, lon: WX.state.lon, ids: WX.alerts.features.map(f => f.id) }));
        await h.page.locator('#watchBtn').click();
        await h.page.locator('.watch-details').waitFor();
        assert.match(await text(h.page, '#watchList'), /No active NWS alerts/);
        assert.match(await text(h.page, '#watchList'), /Not monitored automatically/);
        const requestsBeforeDetails = h.state.requests.length;
        await h.page.locator('.watch-details').click();
        assert(await h.page.locator('#watchDetailDialog').isVisible());
        assert.deepStrictEqual(await h.page.evaluate(() => ({ lat: WX.state.lat, lon: WX.state.lon, ids: WX.alerts.features.map(f => f.id) })), beforeWatch);
        assert.strictEqual(h.state.requests.length, requestsBeforeDetails);
        await h.page.locator('#watchDetailCloseBtn').click();
        h.state.alertFailure = true;
        await h.page.evaluate(() => WX.alerts.load());
        // A retained result: the stale line says the check failed, once, and
        // keeps its unconfirmed warning and age.
        const staleBody = await h.page.locator('#panelAlerts .panel-body').evaluate(el => Array.from(el.children).filter(c => !c.classList.contains('sr-only')).map(c => c.innerText).join('\n'));
        assert.strictEqual((staleBody.match(/could not check/gi) || []).length, 1, staleBody);
        assert.match(await text(h.page, '#alertsMeta .stale-note'), /could not check NWS alerts — showing (cached alerts from|unconfirmed alerts last confirmed) \S+ ago/);
        assert.match(await text(h.page, '#alertRequestStatus'), /Details/);
        assert.match(await text(h.page, '#alertsList'), /Severe Thunderstorm/);
        assert.deepStrictEqual(h.state.errors, []);
      } finally { await h.context.close(); }
    });

    await step('Q11 alert failure with no prior result is said once', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        h.state.alertFailure = true;
        await h.page.evaluate(() => WX.alerts.load());
        const body = await h.page.locator('#panelAlerts .panel-body').evaluate(el => Array.from(el.children).filter(c => !c.classList.contains('sr-only')).map(c => c.innerText).join('\n'));
        assert.strictEqual((body.match(/could not check/gi) || []).length, 1, body);
        assert.doesNotMatch(body, /No active NWS alerts/);
        const said = await text(h.page, '#alertsAnnounce');
        assert.match(said, /^Could not check NWS alerts\. No confirmed alert list/);
        assert.doesNotMatch(said, /No active NWS alerts/);
        assert.match(await text(h.page, '#alertsList .stale-note'), /Could not check NWS alerts · no confirmed alert list/);
        assert.match(await text(h.page, '#alertsMeta'), /^Last attempt \S+ ago\.$/);
        assert.match(await text(h.page, '#alertsCheckBtn'), /^Check alerts/);
        assert.strictEqual(await h.page.locator('#alertsCheckBtn').isDisabled(), false);
        await h.page.locator('#alertRequestStatus details > summary').click();
        assert.match(await text(h.page, '#alertRequestStatus details'), /HTTP 503/);
        assert.deepStrictEqual(h.state.errors, []);
      } finally { await h.context.close(); }
    });

    await step('I03 I04 Q07 Q16 Q18 forecast/hourly free visibility and readable details', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        await h.page.locator('#condBtn').click();
        await h.page.locator('#forecastBtn').waitFor({ state: 'visible' });
        await h.page.locator('#forecastBtn').click();
        await h.page.locator('#forecastBox .fc-what').first().waitFor();
        assert.match(await text(h.page, '#forecastStatus'), /issued|retrieved|updated/i);
        assert.strictEqual(await h.page.locator('.fc-what').first().evaluate(el => getComputedStyle(el).whiteSpace), 'normal');
        await h.page.locator('#forecastCloseBtn').click();
        const beforeShow = h.state.requests.length;
        await h.page.locator('#forecastBtn').click();
        assert(await h.page.locator('#forecastBox').isVisible());
        assert.strictEqual(h.state.requests.length, beforeShow);
        await h.page.locator('#hourlyBtn').click();
        await h.page.locator('.hourly-cell').first().waitFor();
        await h.page.locator('.hourly-cell').first().click();
        assert.match(await text(h.page, '#hourlyDetailBody'), /Chance of precipitation/);
        await h.page.locator('#hourlyDetailCloseBtn').click();
        assert(await h.page.evaluate(() => document.activeElement.classList.contains('hourly-cell')));
        await h.page.locator('#hourlyCloseBtn').click();
        const beforeUnits = h.state.requests.length;
        await h.page.locator('#unitsToggle').click();
        assert(!(await h.page.locator('#hourlyRow').isVisible()));
        await h.page.locator('#hourlyBtn').click();
        assert(await h.page.locator('#hourlyRow').isVisible());
        assert.strictEqual(h.state.requests.length, beforeUnits);
        assert.deepStrictEqual(h.state.errors, []);
        await shot(h.page, 'forecast-hourly-1280x720');
      } finally { await h.context.close(); }
    });

    await step('J01 J02 J03 truthful alert/cap status and Escape from outside hourly detail', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        // J01: a check superseded by a location change leaves no stale status.
        await h.context.route('**/alerts/active**', async route => {
          await new Promise(resolve => setTimeout(resolve, 800));
          await route.fallback();
        });
        const pending = h.page.evaluate(() => WX.alerts.load());
        await h.page.waitForFunction(() => document.getElementById('alertRequestStatus').textContent.includes('Checking'));
        await h.page.evaluate(() => WX.location.set(40, -100, 'manual'));
        await pending;
        assert.strictEqual(await text(h.page, '#alertRequestStatus'), '');
        await h.context.unroute('**/alerts/active**');

        // J02: with automatic checks off, the cap names nothing as paused.
        assert.strictEqual(await h.page.locator('#autoToggle').isChecked(), false);
        await h.page.evaluate(() => { WX.data.setCap(0.001, 'session'); WX.addData(4096, 'api', 'fixture', false); });
        await h.page.waitForFunction(() => WX.data.capHit);
        assert.strictEqual(await text(h.page, '#alertSettingsSummary'), 'Auto-check off');
        assert.doesNotMatch(await text(h.page, '#budgetPaused'), /alert checks|radar refresh/);
        await h.page.locator('#alertSettings > summary').click();
        await h.page.locator('#autoToggle').check();
        assert.strictEqual(await text(h.page, '#alertSettingsSummary'), 'Paused at cap');
        assert.match(await text(h.page, '#budgetPaused'), /Paused: automatic alert checks/);
        await h.page.evaluate(() => WX.data.setCap(0, 'session'));
        await h.page.waitForFunction(() => !WX.data.capHit);
        assert.match(await text(h.page, '#alertSettingsSummary'), /^Every \d+ min$/);

        // J03: Escape closes an open hour detail even when focus is elsewhere.
        await h.page.evaluate(() => WX.location.set(35.47, -97.52, 'saved', { name: 'Oklahoma City' }));
        await h.page.locator('#condBtn').click();
        await h.page.locator('#hourlyBtn').waitFor({ state: 'visible' });
        await h.page.locator('#hourlyBtn').click();
        await h.page.locator('.hourly-cell').first().click();
        assert(await h.page.locator('#hourlyDetail').isVisible());
        await h.page.locator('#unitsToggle').focus();
        await h.page.keyboard.press('Escape');
        assert(!(await h.page.locator('#hourlyDetail').isVisible()), 'Escape outside the detail left it open');
        assert.strictEqual(await h.page.evaluate(() => document.activeElement.id), 'unitsToggle',
          'Escape from outside moved focus unexpectedly');
        assert.deepStrictEqual(h.state.errors, []);
      } finally { await h.context.close(); }
    });

    await step('K06 watchlist names severity in the row and the details dialog', async () => {
      const h = await fixture(browser, { storage: { location, savedPlaces: [{ lat: 35.47, lon: -97.52, name: 'Same point' }] } });
      try {
        h.state.warnings = [alert('sev-warning')];
        await h.page.locator('#watchBtn').click();
        await h.page.locator('.watch-details').waitFor();
        // The row said "Severe Thunderstorm Warning" in orange and nothing else,
        // so the severity was carried by colour alone.
        assert.match(await text(h.page, '#watchList'), /Severe Thunderstorm Warning\s*·\s*Severe/,
            'K06: the watchlist row still encodes severity in colour alone');
        await h.page.locator('.watch-details').click();
        const body = await text(h.page, '#watchDetailBody');
        assert.match(body, /Severe Thunderstorm Warning\s*·\s*Severe/,
            'K06: the details dialog named no severity at all');
        // And the article takes the matching border, as the main list does.
        const borders = await h.page.evaluate(() => {
          const el = document.querySelector('#watchDetailBody .watch-alert');
          const style = getComputedStyle(el);
          const probe = document.createElement('div');
          probe.style.color = 'var(--orange)';
          document.body.appendChild(probe);
          const orange = getComputedStyle(probe).color;
          probe.remove();
          return { has: el.classList.contains('Severe'), border: style.borderLeftColor, orange };
        });
        assert.strictEqual(borders.has, true);
        assert.strictEqual(borders.border, borders.orange,
            'K06: .watch-alert.Severe has no rule, so every severity drew identically');
        assert.deepStrictEqual(h.state.errors, []);
      } finally { await h.context.close(); }
    });

    await step('J04 watch details never print an epoch expiry', async () => {
      const h = await fixture(browser, { storage: { location, savedPlaces: [{ lat: 35.47, lon: -97.52, name: 'Same point' }] } });
      try {
        const noExpiry = alert('no-expiry');
        delete noExpiry.properties.expires;
        h.state.warnings = [noExpiry];
        await h.page.locator('#watchBtn').click();
        await h.page.locator('.watch-details').click();
        const body = await text(h.page, '#watchDetailBody');
        assert.match(body, /Until n\/a/);
        assert.doesNotMatch(body, /19[67]\d|Wed, 7:00 PM/, 'watch details printed the Unix epoch as an expiry');
        assert.deepStrictEqual(h.state.errors, []);
      } finally { await h.context.close(); }
    });

    await step('H03 I01 I05 Q02 Q03 Q06 Q14 layer status, parity and cached history', async () => {
      const h = await fixture(browser, { storage: { location } });
      try {
        h.state.radarDelay = 100;
        await h.page.locator('#startRadarBtn').click();
        assert.match(await text(h.page, '#captionText'), /loading/i);
        await h.page.waitForFunction(() => WX.radar.open);
        assert.match(await text(h.page, '#radarMapStatus'), /generation/);
        const beforePreview = h.state.requests.length;
        await h.page.locator('#histSlider').focus();
        await h.page.keyboard.press('ArrowLeft');
        await h.page.waitForFunction(() => document.getElementById('historyState').textContent.includes('History'));
        const beforeLatest = h.state.requests.length;
        await h.page.locator('#latestFrameBtn').click();
        await h.page.waitForFunction(() => document.getElementById('historyState').textContent.includes('Latest'));
        assert.strictEqual(h.state.requests.length, beforeLatest, 'Latest metadata/cache navigation spent network');
        assert(h.state.requests.length >= beforePreview);
        await h.page.locator('#layersMenuBtn').click();
        await h.page.locator('#goesOverlayToggle').check();
        await h.page.waitForFunction(() => WX.goes.open);
        assert.match(await text(h.page, '#goesMapStatus'), /GOES-East/);
        assert.strictEqual(await h.page.locator('#goesSelect').inputValue(), 'auto');
        assert.match(await text(h.page, '#goesActionCost'), /header probes/);
        await h.page.evaluate(() => WX.data.setCap(0.001, 'session'));
        assert(!(await h.page.locator('#goesRefreshBtn').isDisabled()));
        const headsBefore = h.state.requests.filter(r => r.method === 'HEAD').length;
        const joined = await h.page.evaluate(() => Promise.all([WX.goes.refresh(), WX.goes.refresh()]));
        assert.deepStrictEqual(joined, [true, true]);
        assert.strictEqual(h.state.requests.filter(r => r.method === 'HEAD').length, headsBefore + 2);
        await h.page.locator('#layersMenuCloseBtn').click();
        assert(await h.page.locator('#goesMapStatus').isVisible());
        assert.strictEqual(await h.page.locator('#goesStatus').getAttribute('aria-live'), null);
        assert.deepStrictEqual(h.state.errors, []);
        await shot(h.page, 'layers-1280x720');
      } finally { await h.context.close(); }
    });

    for (const spec of [{ name: '1280x720', width: 1280, height: 720 }, { name: '1440x900', width: 1440, height: 900 },
      { name: 'narrow-800x720', width: 800, height: 720 }, { name: 'zoom200-equivalent', width: 640, height: 360, scale: 2 },
      { name: 'minimum-320x256', width: 320, height: 256 }]) {
      await step('Q10 Q19 restored layout ' + spec.name, async () => {
        const h = await fixture(browser, { storage: { location }, viewport: { width: spec.width, height: spec.height }, scale: spec.scale });
        try {
          assert.strictEqual(h.state.requests.length, 0, 'restoration authorized weather requests');
          const metrics = await h.page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth,
            alerts: document.getElementById('startAlertsBtn').getBoundingClientRect().toJSON(), radar: document.getElementById('startRadarBtn').getBoundingClientRect().toJSON() }));
          assert(metrics.scroll <= metrics.width + 1, 'page-wide horizontal overflow: ' + JSON.stringify(metrics));
          if (spec.width >= 1280) for (const button of [metrics.alerts, metrics.radar]) {
            assert(button.top >= 0 && button.bottom <= spec.height, 'returning action is outside the visible viewport');
          }
          await shot(h.page, 'restored-' + spec.name);
          await h.page.locator('#layersMenuBtn').click();
          const popup = await h.page.locator('#layersMenu').boundingBox();
          assert(popup.x >= 0 && popup.y >= 0 && popup.x + popup.width <= spec.width + 1 && popup.y + popup.height <= spec.height + 1,
            'Layers escapes the visible viewport: ' + JSON.stringify(popup));
          assert(await h.page.locator('#layersMenuCloseBtn').isVisible());
          await h.page.locator('#layersMenuCloseBtn').click();
          assert.strictEqual(await h.page.evaluate(() => document.activeElement.id), 'layersMenuBtn');
          await h.page.locator('#layersMenuBtn').click();
          await shot(h.page, 'layers-open-' + spec.name);
          assert.deepStrictEqual(h.state.errors, []);
        } finally { await h.context.close(); }
      });
    }
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), base,
      note: 'Real Chromium rendering with mocked weather. 200% equivalent uses a 640×360 CSS viewport at device scale 2. This does not verify real screen-reader speech.', results, screenshots }, null, 2));
  }
  const failed = results.filter(result => !result.pass);
  console.log(results.length - failed.length + '/' + results.length + ' browser scenarios passed; evidence: ' + output);
  if (failed.length) process.exitCode = 1;
}
module.exports = { fixture, alert, periods, location, places, executablePath, playwright };
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
