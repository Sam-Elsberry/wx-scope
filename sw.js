/* sw.js — opt-in offline app shell.

   Registering this worker is intentionally cheap: the install event downloads
   no shell assets. The page must explicitly send CACHE_SHELL after presenting
   and checking the conservative offline-copy cost against the user's cap.
   Radar tiles and weather payloads are always left to the network.

   Bump SHELL_BUILD whenever a shell file changes. */

const SHELL_BUILD = 41;
const REGISTRATION_SCOPE = self.registration && self.registration.scope
  ? self.registration.scope : self.location.origin + '/';
// Cache Storage is origin-global. Encoding the full registration scope keeps
// /a/ and /b/ deployments from publishing into or cleaning up each other.
const SHELL_PREFIX = 'wx-shell-' + encodeURIComponent(REGISTRATION_SCOPE) + '-';
const SHELL_VERSION = SHELL_PREFIX + 'v' + SHELL_BUILD;
const READY_CACHE = SHELL_VERSION + '-ready';
const INSTALL_CACHE = SHELL_VERSION + '-installing';
const RECEIPT_CACHE = SHELL_PREFIX + 'receipts';
const ROOT_SCOPE = new URL(REGISTRATION_SCOPE).pathname === '/';
const LEGACY_ROOT_READY = 'wx-shell-v23-ready';

// './' and 'index.html' are the same bytes under two cache keys: a navigation
// to the directory root and a direct request. Fetching them separately paid
// for the document twice on every offline copy, so the alias is fetched once
// and published under both keys.
const SHELL_ALIASES = { './': 'index.html' };

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/wx.css',
  'js/core.js',
  'js/nexrad.js',
  'js/location.js',
  'js/conditions.js',
  'js/alerts.js',
  'js/mapview.js',
  'js/viewspend.js',
  'js/radar.js',
  'js/goes.js',
  'js/ui.js',
  'vendor/leaflet.js',
  'vendor/leaflet.css',
  'vendor/leaflet-LICENSE.txt',
  'vendor/maplibre-gl.js',
  'vendor/maplibre-gl.css',
  'vendor/maplibre-gl-LICENSE.txt',
  'vendor/leaflet-maplibre-gl.js',
  'vendor/leaflet-maplibre-gl-LICENSE.txt',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon-32.png'
];

const SHELL_MIME = {
  html: ['text/html'],
  webmanifest: ['application/manifest+json'],
  css: ['text/css'],
  js: ['text/javascript', 'application/javascript'],
  txt: ['text/plain'],
  png: ['image/png']
};

function expectedShellMime(source) {
  const path = new URL(source, REGISTRATION_SCOPE).pathname;
  const match = /\.([a-z0-9]+)$/i.exec(path);
  return SHELL_MIME[match ? match[1].toLowerCase() : 'html'] || null;
}

function validateShellResponse(response, request, source) {
  if (!response || !response.ok) {
    throw new Error('shell fetch failed: ' + source +
      ' (HTTP ' + (response ? response.status : 'no response') + ')');
  }
  let finalUrl;
  try { finalUrl = new URL(response.url); } catch (e) { finalUrl = null; }
  const requestedUrl = new URL(request.url);
  if (!finalUrl || response.redirected === true || finalUrl.origin !== requestedUrl.origin ||
      finalUrl.href !== requestedUrl.href) {
    throw new Error('shell fetch redirected or changed origin: ' + source);
  }
  const expected = expectedShellMime(source);
  const rawType = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-type') : '';
  const actual = String(rawType || '').split(';', 1)[0].trim().toLowerCase();
  if (!expected || !expected.includes(actual)) {
    throw new Error('shell fetch has wrong content type: ' + source +
      ' (' + (actual || 'missing') + ')');
  }
}

let cacheShellFlight = null;
let cacheShellOperation = null;
let cacheShellReceipt = null;
const receiptPorts = new Set();

// Reserve the worst plausible in-flight asset before requesting it. Completed
// bodies replace that estimate with decoded bytes plus header overhead. The
// fallback bounds are checked against the files on disk by shell-budget.test.
const SHELL_ASSET_FALLBACK = 192 * 1024;
const SHELL_LARGE_FALLBACK = 1200 * 1024;
const SHELL_HEADER_BYTES = 1024;
function assetFallback(source) {
  return (source === 'vendor/maplibre-gl.js' ? SHELL_LARGE_FALLBACK : SHELL_ASSET_FALLBACK) + SHELL_HEADER_BYTES;
}
function receiptUrl(operationId) {
  return new URL('__wx_shell_receipt__/' + encodeURIComponent(operationId), REGISTRATION_SCOPE).href;
}
async function readReceipt(operationId) {
  if (!operationId) return null;
  try {
    const cache = await caches.open(RECEIPT_CACHE);
    const response = await cache.match(receiptUrl(operationId));
    return response ? await response.json() : null;
  } catch (e) { return undefined; }
}
async function publishReceipt(receipt, patch) {
  Object.assign(receipt, patch || {}, { seq: receipt.seq + 1, at: Date.now() });
  const snapshot = Object.assign({}, receipt);
  const cache = await caches.open(RECEIPT_CACHE);
  await cache.put(receiptUrl(receipt.operationId), new Response(JSON.stringify(snapshot), {
    headers: { 'Content-Type': 'application/json' }
  }));
  for (const port of receiptPorts) {
    try { port.postMessage({ state: 'progress', receipt: snapshot }); } catch (e) { /* detached page */ }
  }
  return snapshot;
}

async function cacheComplete(cache) {
  const entries = await Promise.all(SHELL.map(url => cache.match(url)));
  return entries.every(Boolean);
}

// The complete shell for *this* version, or null when it has not been
// published yet. Readiness reported to the page is deliberately this and
// nothing else: the offline-copy button must stay available until the current
// shell exists.
async function currentShell() {
  const ready = await caches.open(READY_CACHE);
  if (await cacheComplete(ready)) return ready;
  // Compatibility with complete caches created by pre-v22 workers. This is
  // intentionally read-only; a replacement never mutates an active cache.
  const legacy = await caches.open(SHELL_VERSION);
  return await cacheComplete(legacy) ? legacy : null;
}

async function readyCache() {
  return (await currentShell()) || caches.open(READY_CACHE);
}

function versionOf(name) {
  if (typeof name !== 'string' || !name.startsWith(SHELL_PREFIX)) return null;
  const m = /^v(\d+)(?:-(?:ready|installing))?$/.exec(name.slice(SHELL_PREFIX.length));
  return m ? Number(m[1]) : null;
}

const CURRENT_VERSION = versionOf(SHELL_VERSION);

/* ---------- offline fallback to an older shell ----------
   This worker calls skipWaiting() and claims clients immediately, so a new
   version takes control before the user has chosen to save its shell. Older
   complete caches were deliberately retained but never selected, so losing the
   network in that window failed navigation outright while a perfectly good
   previous shell sat in storage.

   The upgrade policy is therefore explicit: an older cache may serve, but only
   as an offline fallback, only until this version is published, and only if it
   is *complete against this version's shell list*. That is the compatibility
   test — if the file list changed between builds the old cache cannot satisfy
   the current page and is not used. Publishing the current shell deletes every
   other wx-shell-* cache, which ends the fallback. */
async function fallbackShell() {
  const names = await caches.keys();
  const older = names
    .map(name => ({ name: name, v: versionOf(name) }))
    .filter(entry => entry.v !== null && CURRENT_VERSION !== null && entry.v < CURRENT_VERSION)
    .sort((a, b) => b.v - a.v);
  for (const entry of older) {
    const cache = await caches.open(entry.name);
    if (await cacheComplete(cache)) return cache;
  }
  // v23 predates scope namespacing. Only the origin-root registration could
  // have owned that unscoped cache; subpath registrations must never infer
  // ownership from it. Keep it read-only until this scoped build publishes.
  if (ROOT_SCOPE && names.includes(LEGACY_ROOT_READY)) {
    const legacy = await caches.open(LEGACY_ROOT_READY);
    if (await cacheComplete(legacy)) return legacy;
  }
  return null;
}

/* One same-origin request that never settles used to strand the entire offline
   copy: every shell asset was awaited with no deadline and no abort, so a
   single hung fetch left this flight pending forever. Every later CACHE_SHELL
   then joined that dead flight, and the page's button stayed disabled — with
   the reservation already charged — until the user reloaded.

   This is a stranding backstop, not a performance budget. Tripping it costs
   the user bytes they have already paid for, so it sits far beyond any
   plausible transfer of one shell file over a slow metered link. Aborting is
   best-effort; the deadline is what guarantees the flight settles. */
const SHELL_ASSET_TIMEOUT_MS = 5 * 60 * 1000;
// Another generation can still be completing a waitUntil flight after this
// worker takes control. A recent receipt is therefore live until progress has
// been absent longer than the asset deadline plus a scheduling grace period.
// Every paid asset publishes progress before its fetch and after its body.
const SHELL_RECEIPT_STALE_MS = SHELL_ASSET_TIMEOUT_MS + 60 * 1000;

function olderReceipt(receipt) {
  const version = receipt && versionOf(receipt.version);
  return version !== null && version < CURRENT_VERSION &&
    receipt.version === SHELL_PREFIX + 'v' + version && Number.isFinite(receipt.at);
}

async function settleInterruptedReceipt(receipt) {
  if (!receipt || receipt.settled === true || cacheShellFlight) return receipt;
  // The current generation cannot have another live instance after restart.
  if (receipt.version === SHELL_VERSION) return publishReceipt(receipt, { settled: true });
  if (!olderReceipt(receipt) || Date.now() - receipt.at < SHELL_RECEIPT_STALE_MS) return receipt;
  // Re-read immediately before recovery. If the old worker made progress
  // while verification ran, keep its newer receipt and full reservation.
  const latest = await readReceipt(receipt.operationId);
  if (!latest || latest.settled === true || latest.seq !== receipt.seq ||
      latest.at !== receipt.at || latest.version !== receipt.version || cacheShellFlight) {
    return latest || receipt;
  }
  // Preserve the original build, sequence, completed bytes and the fallback
  // for the last in-flight asset. Only release the unused reservation margin.
  return publishReceipt(latest, { settled: true });
}

function withAssetDeadline(label, run) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (controller) { try { controller.abort(); } catch (e) { /* best effort */ } }
      reject(new Error('shell asset timed out: ' + label));
    }, SHELL_ASSET_TIMEOUT_MS);
  });
  const attempt = Promise.resolve().then(() => run(controller ? controller.signal : null));
  return Promise.race([attempt, deadline]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function cacheShell(receipt) {
  const existing = await caches.open(READY_CACHE);
  if (await cacheComplete(existing)) return { complete: true, version: SHELL_VERSION };

  await caches.delete(INSTALL_CACHE);
  const temp = await caches.open(INSTALL_CACHE);
  try {
    // Fetch only after the page's explicit, budget-checked CACHE_SHELL action.
    // Aliased entries reuse the response already paid for rather than
    // downloading the same document a second time.
    const fetched = new Map();
    for (const url of SHELL) {
      const source = SHELL_ALIASES[url] || url;
      // One deadline covers the download *and* the write: a body that never
      // finishes streaming strands the put just as surely as a hung request.
      await withAssetDeadline(source, async signal => {
        let res = fetched.get(source);
        if (!res) {
          const before = receipt.spent;
          // Persist intent before fetch. If the worker is killed, the next
          // page can settle this conservative partial charge without erasing
          // bytes that may have crossed the wire while it was detached.
          await publishReceipt(receipt, { spent: before + assetFallback(source) });
          const request = new Request(source, { cache: 'reload' });
          res = await fetch(request, signal ? { signal: signal } : undefined);
          // Consume the body before validation too: wrong MIME/error bodies
          // still cost bytes, even though they cannot enter the app shell.
          const body = await res.clone().arrayBuffer();
          await publishReceipt(receipt, { spent: before + body.byteLength + SHELL_HEADER_BYTES });
          validateShellResponse(res, request, source);
          fetched.set(source, res);
        }
        await temp.put(url, typeof res.clone === 'function' ? res.clone() : res);
      });
    }
    const keys = await temp.keys();
    if (keys.length !== SHELL.length || !await cacheComplete(temp)) {
      throw new Error('incomplete shell cache');
    }

    // READY_CACHE is a separate destination. If any put fails, delete only
    // that new partial destination; an active complete legacy/same-version
    // cache remains byte-for-byte untouched.
    await caches.delete(READY_CACHE);
    const ready = await caches.open(READY_CACHE);
    try {
      for (const req of keys) {
        const response = await temp.match(req);
        if (!response) throw new Error('staged shell response disappeared');
        await ready.put(req, response);
      }
      if (!await cacheComplete(ready)) throw new Error('incomplete published shell');
    } catch (e) {
      await caches.delete(READY_CACHE);
      throw e;
    }

    await caches.delete(INSTALL_CACHE);
    const names = await caches.keys();
    // Delete only older generations owned by this registration scope. An old
    // worker finishing after a newer one may publish its own version, but it
    // can never delete or replace the newer generation.
    await Promise.all(names.filter(name => {
      const version = versionOf(name);
      if (ROOT_SCOPE && name === LEGACY_ROOT_READY) return true;
      return name !== READY_CACHE && version !== null &&
        (version < CURRENT_VERSION || name === SHELL_VERSION);
    }).map(name => caches.delete(name)));
    return { complete: true, version: SHELL_VERSION };
  } catch (e) {
    await caches.delete(INSTALL_CACHE);
    // At this point the pre-existing READY_CACHE was known incomplete. Do not
    // leave that empty/partial destination looking like publish state.
    await caches.delete(READY_CACHE);
    throw e;
  }
}

self.addEventListener('install', event => {
  // Registration/update downloads only sw.js. Shell installation is an
  // explicit user action handled by CACHE_SHELL below.
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  // Old complete caches are retained until a replacement has been published.
  event.waitUntil(self.clients.claim());
});

function authorizeShell(port, operationId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('offline reservation was not confirmed')), 30000);
    port.onmessage = event => {
      const data = event.data || {};
      if (data.operationId !== operationId) return;
      if (data.type === 'RESERVATION_CONFIRMED') {
        clearTimeout(timer);
        resolve();
      } else if (data.type === 'RESERVATION_DECLINED') {
        clearTimeout(timer);
        reject(new Error('offline reservation declined'));
      }
    };
    port.postMessage({
      state: 'reserve', complete: false, protocol: 2,
      accounting: 1,
      version: SHELL_VERSION, operationId: operationId
    });
  });
}

function operationFrom(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value)
    ? value : 'worker-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

self.addEventListener('message', event => {
  if (!event.data || !event.ports || !event.ports[0]) return;
  const port = event.ports[0];
  if (event.data.type === 'VERIFY_SHELL') {
    event.waitUntil(readyCache().then(cache => cacheComplete(cache))
      .then(async complete => {
        let receipt = await readReceipt(event.data.operationId || cacheShellOperation);
        if (receipt === null && event.data.operationId && !cacheShellFlight && event.data.accounting === 1) {
          // No durable intent exists, so this accounting-capable operation
          // could not have reached fetch. Distinguish missing from unreadable:
          // a Cache Storage error must never be interpreted as zero transfer.
          receipt = { operationId: event.data.operationId,
            version: event.data.operationVersion || SHELL_VERSION,
            seq: 0, spent: 0, at: Date.now(), settled: true };
        }
        receipt = await settleInterruptedReceipt(receipt);
        const receiptRetryAfterMs = receipt && receipt.settled !== true && olderReceipt(receipt)
          ? Math.max(1, SHELL_RECEIPT_STALE_MS - Math.max(0, Date.now() - receipt.at)) : 0;
        port.postMessage({
        complete: complete, protocol: 2, version: SHELL_VERSION,
        accounting: 1, receipt: receipt, receiptRetryAfterMs: receiptRetryAfterMs,
        installing: !!cacheShellFlight, operationId: cacheShellOperation
      }); })
      .catch(() => port.postMessage({
        complete: false, protocol: 2, version: SHELL_VERSION,
        accounting: 1,
        installing: !!cacheShellFlight, operationId: cacheShellOperation
      })));
    return;
  }
  if (event.data.type === 'CACHE_SHELL') {
    receiptPorts.add(port);
    if (!cacheShellFlight) {
      cacheShellOperation = operationFrom(event.data.operationId);
      const operation = cacheShellOperation;
      // VERIFY_SHELL is only a snapshot. A peer worker may publish this exact
      // build after a page observes `complete:false` but before its CACHE_SHELL
      // message arrives. Recheck inside the single-flight boundary and return
      // the ready result without requesting (and charging) another reservation.
      const flight = currentShell().then(existing => {
        if (existing) return { complete: true, version: SHELL_VERSION };
        cacheShellReceipt = { operationId: operation, version: SHELL_VERSION,
          seq: 0, spent: 0, at: Date.now(), settled: false };
        return authorizeShell(port, operation).then(async () => {
          await publishReceipt(cacheShellReceipt);
          return cacheShell(cacheShellReceipt);
        });
      }).then(async result => {
        const receipt = cacheShellReceipt && await publishReceipt(cacheShellReceipt, { settled: true });
        return Object.assign({}, result, { accounting: 1, receipt: receipt });
      }, async error => {
        const receipt = cacheShellReceipt && await publishReceipt(cacheShellReceipt, { settled: true });
        return { complete: false, version: SHELL_VERSION, accounting: 1,
          receipt: receipt, error: error.message };
      });
      cacheShellFlight = flight;
      const clearFlight = () => {
        if (cacheShellFlight === flight) {
          cacheShellFlight = null;
          cacheShellOperation = null;
          cacheShellReceipt = null;
          receiptPorts.clear();
        }
      };
      flight.then(clearFlight, clearFlight);
    } else {
      port.postMessage({
        state: 'joined', complete: false, protocol: 2,
        version: SHELL_VERSION, operationId: cacheShellOperation
      });
    }
    const operation = cacheShellOperation;
    event.waitUntil(cacheShellFlight
      .then(result => port.postMessage(Object.assign({}, result, {
        protocol: 2, operationId: operation
      })))
      .catch(e => port.postMessage({
        complete: false, protocol: 2, version: SHELL_VERSION,
        operationId: operation, error: e.message
      })));
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Diagnostics must inspect the bytes currently served. In particular,
  // ignoreSearch cache matching must never neutralize selftest's cache buster.
  if (url.searchParams.has('selftest') || /\/selftest\.html$/.test(url.pathname)) return;

  const retryableStatus = status => status === 502 || status === 503 || status === 504;
  const isShellAsset = SHELL.some(source =>
    new URL(source, REGISTRATION_SCOPE).pathname === url.pathname);
  const eligibleForVerifiedFallback = req.mode === 'navigate' || isShellAsset;

  async function verifiedFallback(current) {
    const cache = current || await fallbackShell();
    if (!cache) return null;
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || null;
    return null;
  }

  // Cache-first and cache-only for a complete opt-in shell of *this* version;
  // never revalidate in the background. A miss uses the network. When this
  // version has no published shell yet, a complete older one still answers
  // once the network fails, so an upgrade cannot leave the app with no offline
  // copy at all while a usable one is in storage.
  event.respondWith((async () => {
    const current = await currentShell();
    if (current) {
      const hit = await current.match(req, { ignoreSearch: true });
      if (hit) return hit;
    }
    try {
      const live = await fetch(req);
      if (eligibleForVerifiedFallback && retryableStatus(live.status)) {
        const fallback = await verifiedFallback(current);
        if (fallback) return fallback;
      }
      return live;
    } catch (e) {
      const fallback = await verifiedFallback(current);
      if (fallback) return fallback;
      return Response.error();
    }
  })());
});
