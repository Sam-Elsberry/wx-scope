'use strict';

// Deterministic service-worker lifecycle/fetch harness. Each scenario evaluates
// a fresh sw.js so cache and event state cannot leak between branches.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ORIGIN = 'http://localhost:8777';
const swSource = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
const buildMatch = swSource.match(/const SHELL_BUILD = (\d+);/);
const shellMatch = swSource.match(/const SHELL = \[([\s\S]*?)\n\];/);
if (!buildMatch || !shellMatch) throw new Error('could not read shell constants from sw.js');
const PREFIX = 'wx-shell-' + encodeURIComponent(ORIGIN + '/') + '-';
const VERSION = PREFIX + 'v' + buildMatch[1];
const READY = VERSION + '-ready';
const INSTALLING = VERSION + '-installing';
const SHELL_URLS = Array.from(shellMatch[1].matchAll(/^\s*['"]([^'"]+)['"]/gm), m => m[1]);
const SHELL_COUNT = SHELL_URLS.length;

// Aliased entries are published from one response instead of being downloaded
// twice, so the number of *fetches* a successful install makes is the number
// of distinct sources, not the number of cache keys.
const aliasMatch = swSource.match(/const SHELL_ALIASES = \{([\s\S]*?)\};/);
const ALIASES = {};
if (aliasMatch) {
  for (const m of aliasMatch[1].matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) ALIASES[m[1]] = m[2];
}
const DISTINCT_SOURCES = new Set(SHELL_URLS.map(url => ALIASES[url] || url)).size;

function cacheConstants(source, scope) {
  const match = source.match(/const SHELL_BUILD = (\d+);/);
  if (!match) throw new Error('missing shell build');
  const prefix = 'wx-shell-' + encodeURIComponent(scope) + '-';
  const version = prefix + 'v' + match[1];
  return { prefix, version, ready: version + '-ready', installing: version + '-installing' };
}

function absolute(value) {
  return new URL(value && value.url ? value.url : String(value), ORIGIN + '/').href;
}

function contentTypeFor(value) {
  const pathname = new URL(absolute(value)).pathname;
  if (/\.css$/i.test(pathname)) return 'text/css; charset=utf-8';
  if (/\.js$/i.test(pathname)) return 'text/javascript; charset=utf-8';
  if (/\.webmanifest$/i.test(pathname)) return 'application/manifest+json';
  if (/\.txt$/i.test(pathname)) return 'text/plain; charset=utf-8';
  if (/\.png$/i.test(pathname)) return 'image/png';
  return 'text/html; charset=utf-8';
}

function headersOf(contentType) {
  return { get(name) { return String(name).toLowerCase() === 'content-type' ? contentType : null; } };
}

function networkResponse(response, request) {
  if (!response || typeof response !== 'object') return response;
  if (!Object.prototype.hasOwnProperty.call(response, 'url')) response.url = absolute(request);
  if (!Object.prototype.hasOwnProperty.call(response, 'redirected')) response.redirected = false;
  if (!response.headers) response.headers = headersOf(contentTypeFor(request));
  if (!response.clone) response.clone = function () { return this; };
  if (!response.arrayBuffer) response.arrayBuffer = async function () { return new ArrayBuffer(4096); };
  return response;
}

class FakeRequest {
  constructor(url, init) {
    this.url = absolute(url);
    this.method = (init && init.method) || 'GET';
    this.mode = (init && init.mode) || 'same-origin';
    this.cache = init && init.cache;
  }
}

class FakeCache {
  constructor(name, beforePut) {
    this.name = name;
    this.entries = new Map();
    this.beforePut = beforePut;
  }
  async put(req, res) {
    if (this.beforePut) await this.beforePut(this.name, req, res);
    this.entries.set(absolute(req), res);
  }
  async match(req) { return this.entries.get(absolute(req)); }
  async keys() { return Array.from(this.entries.keys()).map(url => new FakeRequest(url)); }
}

function harness(options) {
  options = options || {};
  const stores = options.stores || new Map();
  const handlers = {};
  let skipped = 0, claimed = 0, fetches = 0;
  const errorResponse = { ok: false, type: 'error', source: 'Response.error' };
  // Real responses expose clone(); the publish path relies on it to write one
  // downloaded body under more than one cache key.
  let fetchImpl = options.fetch ||
    (async req => ({ ok: true, status: 200, source: absolute(req), clone() { return this; } }));
  const caches = {
    async open(name) {
      if (options.openFails === name) throw new Error('cache open failed');
      if (!stores.has(name)) stores.set(name, new FakeCache(name, options.beforePut));
      return stores.get(name);
    },
    async delete(name) { return stores.delete(name); },
    async keys() { return Array.from(stores.keys()); }
  };
  const context = {
    URL, Request: FakeRequest,
    Date: options.now ? class extends Date { static now() { return options.now(); } } : Date,
    Response: class {
      constructor(body) { this.body = body; }
      async json() { return JSON.parse(this.body); }
      static error() { return errorResponse; }
    },
    Promise, console, AbortController,
    setTimeout: (options.timers && options.timers.setTimeout) || setTimeout,
    clearTimeout: (options.timers && options.timers.clearTimeout) || clearTimeout,
    fetch(req, init) {
      fetches++;
      return Promise.resolve().then(() => fetchImpl(req, init))
        .then(response => networkResponse(response, req));
    }, caches,
    self: {
      location: { origin: ORIGIN },
      registration: { scope: options.scope || ORIGIN + '/' },
      clients: { async claim() { claimed++; } },
      async skipWaiting() { skipped++; },
      addEventListener(name, fn) { handlers[name] = fn; }
    }
  };
  vm.runInNewContext(options.source || swSource, context, { filename: 'sw.js' });
  return {
    stores, handlers, caches, errorResponse,
    setFetch(fn) { fetchImpl = fn; },
    get skipped() { return skipped; },
    get claimed() { return claimed; },
    get fetches() { return fetches; }
  };
}

// Shell deadlines are minutes long by design, so they are only testable
// against a clock the test drives.
class FakeClock {
  constructor() {
    this.now = 0;
    this.nextId = 0;
    this.pending = new Map();
    this.timers = {
      setTimeout: (fn, ms) => {
        const id = ++this.nextId;
        this.pending.set(id, { fn, due: this.now + (Number(ms) || 0) });
        return id;
      },
      clearTimeout: id => { this.pending.delete(id); }
    };
  }
  advance(ms) {
    const target = this.now + ms;
    for (;;) {
      let dueId = null, due = null;
      for (const [id, timer] of this.pending) {
        if (timer.due <= target && (!due || timer.due < due.due)) { dueId = id; due = timer; }
      }
      if (!due) break;
      this.now = due.due;
      this.pending.delete(dueId);
      due.fn();
    }
    this.now = target;
  }
}

async function drain(times) {
  for (let i = 0; i < (times || 1500); i++) await Promise.resolve();
}

function dispatchWait(handler, event) {
  let promise;
  handler(Object.assign({}, event, { waitUntil(value) { promise = value; } }));
  if (!promise) throw new Error('event did not call waitUntil');
  return promise;
}

function dispatchFetch(h, request) {
  let promise;
  h.handlers.fetch({ request, respondWith(value) { promise = value; } });
  return promise;
}

async function dispatchMessage(h, type, data, trace) {
  let message;
  const messages = [];
  const port = {
    onmessage: null,
    postMessage(value) {
      message = value;
      messages.push(value);
      if (value && value.state === 'reserve') {
        Promise.resolve().then(() => port.onmessage && port.onmessage({ data: {
          type: 'RESERVATION_CONFIRMED', operationId: value.operationId
        } }));
      }
    }
  };
  await dispatchWait(h.handlers.message, {
    data: Object.assign({ type }, data || {}), ports: [port]
  });
  return trace ? { message, messages } : message;
}

async function fill(cache, prefix) {
  for (const url of SHELL_URLS) await cache.put(url, { source: prefix + url });
}

function snapshot(cache) {
  return Array.from(cache.entries, ([key, value]) => [key, value.source]);
}

(async () => {
  // Registration installs only the small worker. It cannot silently download
  // an unmetered second copy of the application shell.
  const cheap = harness();
  await dispatchWait(cheap.handlers.install, {});
  if (cheap.fetches !== 0 || cheap.stores.size !== 0 || cheap.skipped !== 1) {
    throw new Error('install lifecycle fetched or cached shell resources automatically');
  }

  // A non-OK explicit shell fetch fails cleanly and never publishes a cache.
  const failed = harness({
    fetch: async req => ({ ok: !absolute(req).includes('/css/wx.css'), status: 404 })
  });
  const failedMessage = await dispatchMessage(failed, 'CACHE_SHELL');
  if (!failedMessage || failedMessage.complete !== false || failed.stores.has(READY) ||
      failed.stores.has(INSTALLING)) {
    throw new Error('failed explicit cache request published or leaked temporary state');
  }
  if (!failedMessage.receipt || !failedMessage.receipt.settled ||
      failedMessage.receipt.spent !== failed.fetches * (4096 + 1024)) {
    throw new Error('HTTP failure did not bill downloaded bodies including the failed response');
  }
  const failedReload = harness({ stores: failed.stores });
  const recalledFailure = await dispatchMessage(failedReload, 'VERIFY_SHELL', {
    operationId: failedMessage.operationId, accounting: 1
  });
  if (!recalledFailure.receipt || recalledFailure.receipt.spent !== failedMessage.receipt.spent ||
      failedReload.fetches !== 0) throw new Error('reload could not recover a failed-install receipt locally');

  const beforeFetch = harness();
  let declinedMessage;
  const declinePort = { onmessage: null, postMessage(value) {
    declinedMessage = value;
    if (value.state === 'reserve') Promise.resolve().then(() => declinePort.onmessage({ data: {
      type: 'RESERVATION_DECLINED', operationId: value.operationId
    } }));
  } };
  await dispatchWait(beforeFetch.handlers.message, { data: { type: 'CACHE_SHELL', operationId: 'declined' }, ports: [declinePort] });
  if (beforeFetch.fetches !== 0 || !declinedMessage.receipt || declinedMessage.receipt.spent !== 0 ||
      !declinedMessage.receipt.settled) throw new Error('pre-fetch decline did not produce a zero-transfer receipt');

  // A login/captive-portal body with HTTP 200 is not a usable shell asset.
  // Reject both MIME substitution and a redirected final URL, retaining the
  // complete older cache until a verified replacement can be published.
  const wrongMime = harness({ fetch: async req => {
    if (!absolute(req).endsWith('/css/wx.css')) {
      return { ok: true, status: 200, source: absolute(req), clone() { return this; } };
    }
    return { ok: true, status: 200, source: '<html>login</html>',
      headers: headersOf('text/html; charset=utf-8'), clone() { return this; } };
  } });
  const mimeOlderName = PREFIX + 'v1-ready';
  const mimeOlder = new FakeCache(mimeOlderName);
  await fill(mimeOlder, 'working-old:');
  wrongMime.stores.set(mimeOlderName, mimeOlder);
  const wrongMimeMessage = await dispatchMessage(wrongMime, 'CACHE_SHELL');
  if (!wrongMimeMessage || wrongMimeMessage.complete !== false ||
      !/content type/.test(String(wrongMimeMessage.error)) ||
      wrongMime.stores.has(READY) || !wrongMime.stores.has(mimeOlderName)) {
    throw new Error('HTTP-200 wrong-MIME shell body replaced a verified older cache');
  }

  const portal = harness({ fetch: async req => {
    if (!absolute(req).endsWith('/manifest.webmanifest')) {
      return { ok: true, status: 200, source: absolute(req), clone() { return this; } };
    }
    return { ok: true, status: 200, redirected: true, url: 'http://portal.invalid/login',
      source: '<html>portal</html>', headers: headersOf('text/html'), clone() { return this; } };
  } });
  const portalOlder = new FakeCache(mimeOlderName);
  await fill(portalOlder, 'working-old:');
  portal.stores.set(mimeOlderName, portalOlder);
  const portalMessage = await dispatchMessage(portal, 'CACHE_SHELL');
  if (!portalMessage || portalMessage.complete !== false ||
      !/redirected or changed origin/.test(String(portalMessage.error)) ||
      portal.stores.has(READY) || !portal.stores.has(mimeOlderName)) {
    throw new Error('captive-portal redirect was published as an offline shell');
  }

  // A successful opt-in publishes every entry, removes temporary state, and
  // reports readiness to the requesting page.
  const success = harness();
  const cachedMessage = await dispatchMessage(success, 'CACHE_SHELL');
  const ready = success.stores.get(READY);
  if (!cachedMessage || !cachedMessage.complete || !ready ||
      (await ready.keys()).length !== SHELL_COUNT || success.stores.has(INSTALLING)) {
    throw new Error('successful explicit shell cache did not publish atomically');
  }
  if (!cachedMessage.receipt || cachedMessage.receipt.spent !== DISTINCT_SOURCES * (4096 + 1024) ||
      !cachedMessage.receipt.settled) throw new Error('successful install billed aliases or retained reservation margin');

  // A ready cache is authoritative inside CACHE_SHELL itself. Repeated direct
  // messages must not request another reservation or touch the network.
  const readyFetches = success.fetches;
  const readyAgain = await dispatchMessage(success, 'CACHE_SHELL', null, true);
  if (!readyAgain.message.complete ||
      readyAgain.messages.some(value => value && value.state === 'reserve') ||
      success.fetches !== readyFetches) {
    throw new Error('CACHE_SHELL reserved or fetched again for an already-ready build');
  }

  // VERIFY is a snapshot: another same-build worker may finish after the page
  // sees incomplete. The later CACHE message must recheck shared readiness
  // before asking the UI to charge a second shell reservation.
  const raceStores = new Map();
  let releasePeer;
  const peerGate = new Promise(resolve => { releasePeer = resolve; });
  let peerStarted = 0;
  const peerPublisher = harness({ stores: raceStores, fetch: async req => {
    if (++peerStarted === 1) await peerGate;
    return { ok: true, status: 200, source: 'peer:' + absolute(req), clone() { return this; } };
  } });
  const peerRequester = harness({ stores: raceStores });
  const beforePeer = await dispatchMessage(peerRequester, 'VERIFY_SHELL');
  if (beforePeer.complete) throw new Error('peer race did not begin from an incomplete status');
  const peerFlight = dispatchMessage(peerPublisher, 'CACHE_SHELL');
  for (let i = 0; i < 100 && !peerStarted; i++) await Promise.resolve();
  if (!peerStarted) throw new Error('peer publisher did not reach the gated fetch');
  releasePeer();
  if (!(await peerFlight).complete) throw new Error('peer publisher did not complete');
  const afterPeer = await dispatchMessage(peerRequester, 'CACHE_SHELL', null, true);
  if (!afterPeer.message.complete ||
      afterPeer.messages.some(value => value && value.state === 'reserve') ||
      peerRequester.fetches !== 0) {
    throw new Error('stale VERIFY caused a second reservation after peer publication');
  }

  // Even all-successful fetches must not publish a cache whose key set is short.
  const incomplete = harness();
  const realOpen = incomplete.caches.open;
  incomplete.caches.open = async name => {
    const cache = await realOpen(name);
    if (name === INSTALLING && !cache.shortened) {
      cache.shortened = true;
      const realKeys = cache.keys.bind(cache);
      cache.keys = async () => (await realKeys()).slice(1);
    }
    return cache;
  };
  const incompleteMessage = await dispatchMessage(incomplete, 'CACHE_SHELL');
  if (!incompleteMessage || incompleteMessage.complete !== false ||
      incomplete.stores.has(READY) || incomplete.stores.has(INSTALLING)) {
    throw new Error('incomplete shell was published or left temporary state');
  }

  // A mid-publication quota failure removes only the new destination. A
  // complete older cache used by the active worker remains unchanged.
  let readyPuts = 0;
  const publishFailure = harness({
    beforePut: async name => {
      if (name === READY && ++readyPuts === 3) throw new Error('quota failure');
    }
  });
  const activeName = PREFIX + 'v1-ready';
  const active = new FakeCache(activeName);
  await fill(active, 'active:');
  publishFailure.stores.set(activeName, active);
  const before = JSON.stringify(snapshot(active));
  const publishMessage = await dispatchMessage(publishFailure, 'CACHE_SHELL');
  if (!publishMessage || publishMessage.complete !== false || publishFailure.stores.has(READY) ||
      publishFailure.stores.has(INSTALLING) || JSON.stringify(snapshot(active)) !== before) {
    throw new Error('publish failure mutated the active cache or left a partial destination');
  }

  // Activation claims clients but retains older complete caches until an
  // explicitly requested replacement has succeeded.
  const activating = harness();
  activating.stores.set(PREFIX + 'v1-ready', new FakeCache(PREFIX + 'v1-ready'));
  await dispatchWait(activating.handlers.activate, {});
  if (!activating.stores.has(PREFIX + 'v1-ready') || activating.claimed !== 1) {
    throw new Error('activation discarded the only offline cache or failed to claim clients');
  }

  // C14: './' and index.html are one download published under two keys.
  const aliased = harness();
  const aliasResult = await dispatchMessage(aliased, 'CACHE_SHELL');
  const aliasCache = aliased.stores.get(READY);
  if (!aliasResult.complete || aliased.fetches !== DISTINCT_SOURCES) {
    throw new Error('the offline copy downloaded ' + aliased.fetches + ' files for ' +
      DISTINCT_SOURCES + ' distinct shell sources');
  }
  if (!await aliasCache.match('./') || !await aliasCache.match('index.html') ||
      (await aliasCache.keys()).length !== SHELL_COUNT) {
    throw new Error('an aliased shell entry was not published under both of its keys');
  }

  /* ---------- a hung asset must not strand the offline copy ----------
     Every shell asset used to be awaited with no deadline, so one same-origin
     request that never settled left this flight pending forever. The page's
     button stayed disabled with the reservation already charged, and every
     later attempt joined the same dead flight until the tab was reloaded. */
  const clock = new FakeClock();
  let hungRequests = 0, hungAborts = 0;
  const stranded = harness({
    timers: clock.timers,
    fetch: (req, init) => {
      if (!absolute(req).endsWith('/js/radar.js')) {
        return Promise.resolve({ ok: true, status: 200, source: absolute(req), clone() { return this; } });
      }
      hungRequests++;
      if (init && init.signal) init.signal.addEventListener('abort', () => { hungAborts++; });
      return new Promise(() => { /* never settles */ });
    }
  });
  const strandedFlight = dispatchMessage(stranded, 'CACHE_SHELL');
  let strandedSettled = false;
  strandedFlight.then(() => { strandedSettled = true; }, () => { strandedSettled = true; });
  await drain();
  if (!hungRequests) throw new Error('the hung shell asset was never requested');
  if (strandedSettled) throw new Error('the hung install settled before its deadline');
  const midFlight = await dispatchMessage(stranded, 'VERIFY_SHELL');
  if (!midFlight.installing) throw new Error('an in-progress install did not report itself installing');
  if (!midFlight.receipt || midFlight.receipt.settled || midFlight.receipt.spent <= 4096) {
    throw new Error('partial flight did not persist its transferred and in-flight estimated cost');
  }
  const restartedWorker = harness({ stores: stranded.stores });
  const interruptedReceipt = await dispatchMessage(restartedWorker, 'VERIFY_SHELL', {
    operationId: midFlight.operationId, accounting: 1
  });
  if (!interruptedReceipt.receipt || !interruptedReceipt.receipt.settled ||
      interruptedReceipt.receipt.spent !== midFlight.receipt.spent || restartedWorker.fetches !== 0) {
    throw new Error('worker restart refunded interrupted transfer or started an unrequested retry');
  }

  clock.advance(5 * 60 * 1000);
  await drain();
  // Without a deadline the flight simply never settles, so assert before
  // awaiting it: a regression here must fail rather than hang.
  if (!strandedSettled) throw new Error('the deadline did not settle the hung install');
  const strandedMessage = await strandedFlight;
  if (!strandedMessage || strandedMessage.complete !== false ||
      !String(strandedMessage.error).includes('timed out')) {
    throw new Error('the hung install did not fail with its deadline: ' +
      JSON.stringify(strandedMessage));
  }
  if (!strandedMessage.receipt || !strandedMessage.receipt.settled ||
      strandedMessage.receipt.spent !== midFlight.receipt.spent ||
      strandedMessage.receipt.spent >= 2560 * 1024) {
    throw new Error('timed-out partial install did not retain transfer estimates while releasing unspent shell');
  }
  if (!hungAborts) throw new Error('the deadline did not abort the hung request');
  if (stranded.stores.has(READY) || stranded.stores.has(INSTALLING)) {
    throw new Error('a timed-out install left partial or published cache state');
  }
  const afterStranded = await dispatchMessage(stranded, 'VERIFY_SHELL');
  if (afterStranded.installing) {
    throw new Error('the single-flight slot was still held after the deadline');
  }
  // Recovery must not need a reload: the next attempt starts a fresh install.
  stranded.setFetch(async req =>
    ({ ok: true, status: 200, source: absolute(req), clone() { return this; } }));
  const recovered = await dispatchMessage(stranded, 'CACHE_SHELL');
  if (!recovered.complete || !stranded.stores.has(READY)) {
    throw new Error('a timed-out install could not be retried in the same worker');
  }

  /* ---------- C06: a new worker can still serve an older verified shell ----------
     skipWaiting + claim mean this version controls the tab before the user has
     chosen to save its shell. Losing the network in that window used to fail
     navigation outright while a complete previous shell sat unused in storage. */
  const upgraded = harness();
  const previous = new FakeCache(PREFIX + 'v1-ready');
  await fill(previous, 'old:');
  upgraded.stores.set(PREFIX + 'v1-ready', previous);
  await dispatchWait(upgraded.handlers.install, {});
  await dispatchWait(upgraded.handlers.activate, {});

  const stillUnsaved = await dispatchMessage(upgraded, 'VERIFY_SHELL');
  if (!stillUnsaved || stillUnsaved.complete !== false) {
    throw new Error('an older shell was reported as this version being saved, hiding the offline action');
  }

  // Online, the fallback must stay out of the way: the network is authoritative.
  upgraded.setFetch(async req => ({ ok: true, source: 'network:' + absolute(req) }));
  const live = await dispatchFetch(upgraded, new FakeRequest('/js/radar.js'));
  if (!live || live.source !== 'network:' + ORIGIN + '/js/radar.js') {
    throw new Error('an older shell was served while the network was available');
  }

  // Retryable gateway/service failures are operationally offline for verified
  // shell navigation and assets. Use the complete older cache for 502/503/504,
  // but preserve the live error when no verified hit exists.
  for (const status of [502, 503, 504]) {
    const retryStores = new Map();
    const retryOlder = new FakeCache(PREFIX + 'v1-ready');
    await fill(retryOlder, 'retry-old:');
    retryStores.set(PREFIX + 'v1-ready', retryOlder);
    const retry = harness({ stores: retryStores, fetch: async req => ({
      ok: false, status, source: 'network-' + status + ':' + absolute(req)
    }) });
    const retryNav = await dispatchFetch(retry, new FakeRequest('/deep/link', { mode: 'navigate' }));
    const retryAsset = await dispatchFetch(retry, new FakeRequest('/js/radar.js'));
    if (!retryNav || !String(retryNav.source).includes('retry-old:index.html') ||
        !retryAsset || retryAsset.source !== 'retry-old:js/radar.js') {
      throw new Error('HTTP ' + status + ' ignored the verified older shell fallback');
    }
  }
  const noVerifiedFallback = harness({ fetch: async req => ({
    ok: false, status: 503, source: 'network-503:' + absolute(req)
  }) });
  const retained503 = await dispatchFetch(noVerifiedFallback,
    new FakeRequest('/deep/link', { mode: 'navigate' }));
  if (!retained503 || retained503.status !== 503 ||
      !String(retained503.source).startsWith('network-503:')) {
    throw new Error('HTTP 503 was not retained when no verified cache hit existed');
  }

  upgraded.setFetch(async () => { throw new Error('offline'); });
  const oldNav = await dispatchFetch(upgraded, new FakeRequest('/deep/link', { mode: 'navigate' }));
  const oldAsset = await dispatchFetch(upgraded, new FakeRequest('/js/radar.js'));
  if (!oldNav || !String(oldNav.source).includes('old:index.html') ||
      !oldAsset || oldAsset.source !== 'old:js/radar.js') {
    throw new Error('offline navigation failed while a complete older shell was in storage');
  }

  // The real v23 -> scoped-v24 migration starts from an unscoped cache name.
  // It is a valid fallback only for the origin-root registration.
  const migrationStores = new Map();
  const legacyV23 = new FakeCache('wx-shell-v23-ready');
  await fill(legacyV23, 'v23:');
  migrationStores.set('wx-shell-v23-ready', legacyV23);
  const rootMigration = harness({ stores: migrationStores });
  rootMigration.setFetch(async () => { throw new Error('offline'); });
  const migratedNav = await dispatchFetch(rootMigration, new FakeRequest('/deep', { mode: 'navigate' }));
  if (!migratedNav || !String(migratedNav.source).includes('v23:index.html')) {
    throw new Error('root-scope upgrade lost the complete unscoped v23 fallback');
  }
  const subMigration = harness({ stores: migrationStores, scope: ORIGIN + '/sub/' });
  subMigration.setFetch(async () => { throw new Error('offline'); });
  const refusedLegacy = await dispatchFetch(subMigration, new FakeRequest('/sub/deep', { mode: 'navigate' }));
  if (refusedLegacy !== subMigration.errorResponse) {
    throw new Error('subscope worker claimed an unscoped legacy root cache');
  }
  rootMigration.setFetch(async req => ({ ok: true, status: 200, source: 'root-new:' + absolute(req),
    clone() { return this; } }));
  if (!(await dispatchMessage(rootMigration, 'CACHE_SHELL')).complete ||
      migrationStores.has('wx-shell-v23-ready')) {
    throw new Error('published scoped root shell retained its legacy migration cache');
  }

  // An older cache that cannot satisfy this version's shell list is not
  // compatible, and guessing would serve a half-broken app.
  const incompatible = harness();
  const partial = new FakeCache(PREFIX + 'v1-ready');
  await fill(partial, 'old:');
  partial.entries.delete(absolute('js/ui.js'));
  incompatible.stores.set(PREFIX + 'v1-ready', partial);
  await dispatchWait(incompatible.handlers.activate, {});
  incompatible.setFetch(async () => { throw new Error('offline'); });
  const refused = await dispatchFetch(incompatible, new FakeRequest('/', { mode: 'navigate' }));
  if (refused !== incompatible.errorResponse) {
    throw new Error('an incomplete older shell was served as if it were a working app');
  }

  // Publishing this version ends the fallback: older caches are cleaned up.
  upgraded.setFetch(async req => ({ ok: true, status: 200, source: 'new:' + absolute(req),
    clone() { return this; } }));
  const replaced = await dispatchMessage(upgraded, 'CACHE_SHELL');
  if (!replaced.complete || upgraded.stores.has(PREFIX + 'v1-ready')) {
    throw new Error('publishing the current shell left the superseded cache behind');
  }
  upgraded.setFetch(async () => { throw new Error('offline'); });
  const newNav = await dispatchFetch(upgraded, new FakeRequest('/deep/link', { mode: 'navigate' }));
  if (!newNav || !String(newNav.source).includes('new:')) {
    throw new Error('the published current shell did not take over offline navigation');
  }

  // Cache miss uses the network; offline navigation uses index; offline assets
  // return an explicit error response.
  success.setFetch(async req => ({ ok: true, source: 'network:' + absolute(req) }));
  const network = await dispatchFetch(success, new FakeRequest('/uncached.js'));
  if (!network || network.source !== 'network:' + ORIGIN + '/uncached.js') {
    throw new Error('cache miss did not fall back to network');
  }
  success.setFetch(async () => { throw new Error('offline'); });
  const navFallback = await dispatchFetch(success, new FakeRequest('/deep/link', { mode: 'navigate' }));
  if (!navFallback || !String(navFallback.source).includes('/index.html')) {
    throw new Error('offline navigation did not return cached index.html');
  }
  const assetFallback = await dispatchFetch(success, new FakeRequest('/missing.png'));
  if (assetFallback !== success.errorResponse) {
    throw new Error('offline non-navigation did not return Response.error()');
  }
  if (dispatchFetch(success, new FakeRequest('/post', { method: 'POST' })) !== undefined ||
      dispatchFetch(success, new FakeRequest('https://api.weather.gov/alerts')) !== undefined) {
    throw new Error('worker intercepted a non-GET or cross-origin request');
  }

  // A controlled diagnostic cache-buster is deliberately untouched, even
  // though ignoreSearch shell matching would otherwise serve stale bytes.
  if (dispatchFetch(success, new FakeRequest('/index.html?selftest=123')) !== undefined ||
      dispatchFetch(success, new FakeRequest('/selftest.html')) !== undefined) {
    throw new Error('worker intercepted a selftest diagnostic request');
  }

  const verified = await dispatchMessage(success, 'VERIFY_SHELL');
  if (!verified || !verified.complete || verified.version !== VERSION) {
    throw new Error('status message did not report the complete shell');
  }
  ready.entries.delete(absolute('css/wx.css'));
  const missing = await dispatchMessage(success, 'VERIFY_SHELL');
  if (!missing || missing.complete !== false) {
    throw new Error('status message did not reject an incomplete shell');
  }

  /* ---------- D19: scope and generation ownership ---------- */
  const sharedScopes = new Map();
  const scopeA = ORIGIN + '/a/';
  const scopeB = ORIGIN + '/b/';
  const namesA = cacheConstants(swSource, scopeA);
  const namesB = cacheConstants(swSource, scopeB);
  const appA = harness({ stores: sharedScopes, scope: scopeA });
  const appB = harness({ stores: sharedScopes, scope: scopeB });
  if (!(await dispatchMessage(appA, 'CACHE_SHELL')).complete ||
      !(await dispatchMessage(appB, 'CACHE_SHELL')).complete ||
      !sharedScopes.has(namesA.ready) || !sharedScopes.has(namesB.ready)) {
    throw new Error('one registration scope published into or deleted another scope cache');
  }

  // Let an older worker begin first and finish last. Its cleanup may remove
  // only older caches from this scope; the newer published generation survives.
  const oldBuild = Number(buildMatch[1]) - 1;
  const oldSource = swSource.replace(
    /const SHELL_BUILD = \d+;/, 'const SHELL_BUILD = ' + oldBuild + ';');
  const sharedVersions = new Map();
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  let oldFetches = 0;
  const oldWorker = harness({
    stores: sharedVersions, source: oldSource,
    fetch: async req => {
      if (++oldFetches === 1) await oldGate;
      return { ok: true, status: 200, source: 'old:' + absolute(req), clone() { return this; } };
    }
  });
  const newWorker = harness({ stores: sharedVersions });
  const oldFlight = dispatchMessage(oldWorker, 'CACHE_SHELL');
  for (let i = 0; i < 100 && !oldFetches; i++) await Promise.resolve();
  if (!oldFetches) throw new Error('older worker flight did not start');
  const newResult = await dispatchMessage(newWorker, 'CACHE_SHELL');
  const newNames = cacheConstants(swSource, ORIGIN + '/');
  if (!newResult.complete || !sharedVersions.has(newNames.ready)) {
    throw new Error('new generation did not publish while the old flight was pending');
  }
  releaseOld();
  const oldResult = await oldFlight;
  if (!oldResult.complete || !sharedVersions.has(newNames.ready)) {
    throw new Error('older worker finishing last deleted or superseded the new generation');
  }

  console.log('PASS opt-in service-worker caching, atomic publish, aliased navigation entry, ' +
    'older-shell fallback, scoped/generation-owned caches, fetch fallbacks, and status');
})().catch(e => {
  console.error('FAIL ' + e.message);
  process.exitCode = 1;
});
