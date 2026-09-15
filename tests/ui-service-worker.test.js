'use strict';

// D17/D18/D20: exercise ui.js against a two-way MessageChannel and a mock
// service-worker lifecycle. This covers cap reconciliation, durable reservation
// handshake (including a legacy controller), and update control ownership.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const uiSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui.js'), 'utf8');

function classList() {
  const values = new Set();
  return { add(v) { values.add(v); }, remove(v) { values.delete(v); },
    contains(v) { return values.has(v); },
    toggle(v) { values.has(v) ? values.delete(v) : values.add(v); return values.has(v); } };
}

class Port {
  constructor() { this.onmessage = null; this.peer = null; }
  postMessage(data) {
    Promise.resolve().then(() => {
      if (this.peer && this.peer.onmessage) this.peer.onmessage({ data });
    });
  }
}

class MessageChannelMock {
  constructor() {
    this.port1 = new Port();
    this.port2 = new Port();
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

class WorkerMock {
  constructor(options) {
    this.protocol = options && options.protocol === 2 ? 2 : 0;
    this.accounting = options && options.accounting;
    this.receipt = null;
    this.version = (options && options.version) || (this.protocol === 2 ? 'scoped-v24' : 'wx-shell-v23');
    this.deferVerify = !!(options && options.deferVerify);
    this.complete = false;
    this.operation = null;
    this.ports = [];
    this.cacheCalls = 0;
    this.verifyCalls = 0;
    this.verifyPorts = [];
    this.stateListeners = [];
  }
  addEventListener(type, fn) { if (type === 'statechange') this.stateListeners.push(fn); }
  postMessage(data, ports) {
    const port = ports[0];
    if (data.type === 'VERIFY_SHELL') {
      this.verifyCalls++;
      if (this.deferVerify) this.verifyPorts.push(port);
      else this.replyVerify(port);
      return;
    }
    if (data.type !== 'CACHE_SHELL') return;
    this.cacheCalls++;
    if (!this.protocol) {
      this.operation = this.operation || data.operationId || 'legacy-flight';
      this.ports.push(port);
      return;
    }
    if (this.operation) {
      this.ports.push(port);
      port.postMessage({ state: 'joined', protocol: 2, version: this.version,
        operationId: this.operation });
      return;
    }
    this.operation = data.operationId;
    if (this.accounting === 1) this.receipt = { operationId: this.operation, version: this.version,
      seq: 0, spent: 0, at: Date.now(), settled: false };
    this.ports.push(port);
    port.onmessage = event => {
      const reply = event.data || {};
      if (reply.type === 'RESERVATION_CONFIRMED' && reply.operationId === this.operation) {
        this.authorized = true;
      } else if (reply.type === 'RESERVATION_DECLINED') {
        this.fail('reservation declined');
      }
    };
    port.postMessage({ state: 'reserve', protocol: 2, version: this.version,
      operationId: this.operation, accounting: this.accounting });
  }
  replyVerify(port, extra) {
    port.postMessage(Object.assign({ complete: this.complete, version: this.version,
      protocol: this.protocol || undefined, installing: !!this.operation,
      operationId: this.operation, accounting: this.accounting, receipt: this.receipt }, extra || {}));
  }
  resolveVerify(extra) {
    const port = this.verifyPorts.shift();
    if (!port) throw new Error('no deferred verification to resolve');
    this.replyVerify(port, extra);
  }
  finish(spent) {
    this.complete = true;
    const operationId = this.operation;
    this.operation = null;
    if (this.receipt) this.receipt = Object.assign({}, this.receipt, {
      seq: this.receipt.seq + 1, spent: spent == null ? 1000000 : spent, settled: true
    });
    for (const port of this.ports.splice(0)) port.postMessage({ complete: true,
      protocol: this.protocol || undefined, version: this.version, operationId, receipt: this.receipt });
  }
  fail(error, spent) {
    const operationId = this.operation;
    this.operation = null;
    if (this.receipt) this.receipt = Object.assign({}, this.receipt, {
      seq: this.receipt.seq + 1, spent: spent || 0, settled: true
    });
    for (const port of this.ports.splice(0)) port.postMessage({ complete: false,
      protocol: this.protocol || undefined, version: this.version, operationId, error, receipt: this.receipt });
  }
}

// The install watchdog is measured in tens of seconds, so it is only testable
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

function makeHarness(worker, options) {
  options = options || {};
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, className: '', textContent: '', innerHTML: '', hidden: false, checked: false,
      value: '', disabled: false, open: false, style: {}, classList: classList(),
      setAttribute(name, value) { this[name] = String(value); },
      addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; }
    });
    return elements.get(id);
  }
  const documentListeners = Object.create(null);
  const documentObject = {
    readyState: 'loading', body: { classList: classList() },
    getElementById: element, querySelectorAll() { return []; },
    addEventListener(type, fn) { (documentListeners[type] || (documentListeners[type] = [])).push(fn); }
  };
  const swListeners = Object.create(null);
  const regListeners = Object.create(null);
  const registration = {
    active: worker, installing: options.installing || null, waiting: options.waiting || null,
    addEventListener(type, fn) { (regListeners[type] || (regListeners[type] = [])).push(fn); }
  };
  let registerCalls = 0;
  const container = {
    controller: Object.prototype.hasOwnProperty.call(options, 'controller') ? options.controller : worker,
    register() {
      registerCalls++;
      if (registerCalls <= (options.registerFailures || 0)) {
        return Promise.reject(new Error('registration refused'));
      }
      return Promise.resolve(registration);
    },
    ready: options.readyReject
      ? Promise.reject(new Error('no ready worker')) : Promise.resolve(registration),
    addEventListener(type, fn) { (swListeners[type] || (swListeners[type] = [])).push(fn); }
  };
  const listeners = Object.create(null);
  const stored = options.stored || new Map();
  if (options.reservation) stored.set('offlineShellReservationV1', options.reservation);
  let reservations = 0;
  let reloads = 0;
  const connCalls = [];
  const WX = {
    $(id) { return element(id); },
    on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); },
    store: {
      get(key, fallback) { return stored.has(key) ? stored.get(key) : fallback; },
      set(key, value) { stored.set(key, value); return true; }, del(key) { stored.delete(key); },
      bool(_key, fallback) { return fallback === true; }
    },
    data: { cap: 10, capScope: 'today', capHit: options.capHit === true, totalBytes: 0, todayBytes: 0 },
    addData(bytes) { reservations++; WX.data.totalBytes += bytes; WX.data.todayBytes += bytes; },
    setConn(state, label) { connCalls.push({ state, label }); },
    escapeHtml(value) { return String(value); }, stampOf() { return ''; }, zoneNote() { return ''; },
    hasLocation() { return false; }, state: { lat: null, lon: null }, initCore() {},
    location: { name: '', picking: false, initUI() {}, closeResults() { return false; }, cancelPicking() {} },
    conditions: { initUI() {}, summary() { return ''; }, refresh() {} },
    alerts: { initUI() {}, summary() { return []; }, stopPolling() {}, resumePolling() { return false; }, load() {} },
    mapview: { initUI() {}, invalidate() {}, zoomBy() {}, recenter() {}, setLabelsEnabled() {} },
    radar: { open: false, initUI() {}, summary() { return ''; }, stopPolling() {}, resumePolling() { return false; },
      renderCosts() {}, toggle() {}, setProduct() {}, stepFrame() {}, togglePlay() {}, toggleMotion() {}, cancelMotion() {} }
  };
  WX.data.reserveShell = (operationId, version, bytes) => {
    const key = 'testShell.' + operationId;
    if (!stored.has(key)) {
      if (options.failReserve) return false;
      stored.set(key, { bytes, version });
      reservations++;
      WX.data.totalBytes += bytes;
      WX.data.todayBytes += bytes;
    }
    return true;
  };
  WX.data.reconcileShell = receipt => {
    const record = stored.get('testShell.' + receipt.operationId);
    if (!record || (record.seq || 0) > receipt.seq) return false;
    const bytes = receipt.settled ? receipt.spent : record.bytes;
    WX.data.totalBytes += bytes - record.bytes;
    WX.data.todayBytes += bytes - record.bytes;
    stored.set('testShell.' + receipt.operationId, { bytes, seq: receipt.seq, version: receipt.version });
    return true;
  };
  const locationObject = {
    protocol: 'http:', href: 'http://localhost/index.html', origin: 'http://localhost',
    reload() { reloads++; }
  };
  const windowObject = { WX, isSecureContext: true,
    addEventListener() {} };
  windowObject.window = windowObject;
  const context = {
    window: windowObject, document: documentObject, navigator: { serviceWorker: container },
    location: locationObject, MessageChannel: MessageChannelMock,
    Date, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL, Promise, console, L: {},
    setTimeout: options.clock ? options.clock.timers.setTimeout : function () { return 1; },
    clearTimeout: options.clock ? options.clock.timers.clearTimeout : function () {}
  };
  vm.runInNewContext(uiSource, context, { filename: 'ui.js' });
  documentListeners.DOMContentLoaded[0]();
  return {
    WX, element, worker, registration, container, regListeners, swListeners, stored,
    connCalls,
    get registerCalls() { return registerCalls; },
    get reservations() { return reservations; }, get reloads() { return reloads; }
  };
}

async function settle() { for (let i = 0; i < 16; i++) await Promise.resolve(); }

(async () => {
  const modern = makeHarness(new WorkerMock({ protocol: 2 }));
  await settle();
  const offline = modern.element('offlineBtn');
  if (offline.hidden || offline.disabled) throw new Error('ready unsaved offline action was not enabled');

  modern.WX.data.capHit = true;
  modern.WX.emit('data:cap', { capMB: 10, scope: 'today' });
  if (!offline.disabled || !/paused/.test(offline.textContent)) {
    throw new Error('cap did not pause the ready offline action');
  }
  modern.WX.data.capHit = false;
  modern.WX.emit('data:uncap');
  await settle();
  if (offline.disabled || offline.hidden || !/save offline copy/i.test(offline.textContent)) {
    throw new Error('uncap did not re-enable the already-started service-worker control');
  }
  if (modern.connCalls.some(call => call.label === 'data cap')) {
    throw new Error('the data cap took ownership of the shared connection indicator');
  }

  // A rejected first registration with no existing worker must expose a real
  // retry action rather than a permanently disabled "preparing" button.
  const registrationWorker = new WorkerMock({ protocol: 2, version: 'retry-v30' });
  const registrationFailure = makeHarness(null, {
    controller: null, registerFailures: 1, readyReject: true
  });
  await settle();
  const retryButton = registrationFailure.element('offlineBtn');
  if (retryButton.hidden || retryButton.disabled || !/retry offline setup/i.test(retryButton.textContent) ||
      typeof retryButton.onclick !== 'function') {
    throw new Error('registration failure did not expose a retryable offline setup state');
  }
  registrationFailure.registration.active = registrationWorker;
  registrationFailure.container.controller = registrationWorker;
  retryButton.onclick();
  await settle();
  if (registrationFailure.registerCalls !== 2 || retryButton.disabled ||
      !/save offline copy/i.test(retryButton.textContent)) {
    throw new Error('offline setup retry did not perform and reconcile a new registration');
  }

  const modernFlight = offline.onclick();
  await settle();
  if (!modern.worker.authorized || modern.reservations !== 1 || modern.worker.cacheCalls !== 1) {
    throw new Error('modern worker fetched before one durable reservation handshake');
  }
  offline.onclick();
  await settle();
  if (modern.reservations !== 1 || modern.worker.cacheCalls !== 1) {
    throw new Error('retry joined an active modern flight but reserved/started again');
  }
  modern.worker.finish();
  await modernFlight;
  await settle();
  if (modern.element('offlineTag').hidden || !offline.hidden) {
    throw new Error('late completion did not reconcile the offline-ready UI');
  }

  // A v23 controller does not know the reserve handshake. The new page must
  // pre-reserve exactly once before sending its legacy CACHE_SHELL message.
  const legacy = makeHarness(new WorkerMock({ protocol: 0, version: 'wx-shell-v23' }));
  await settle();
  const legacyFlight = legacy.element('offlineBtn').onclick();
  await settle();
  if (legacy.reservations !== 1 || legacy.worker.cacheCalls !== 1) {
    throw new Error('legacy controller was allowed to fetch without one reservation');
  }
  legacy.element('offlineBtn').onclick();
  await settle();
  if (legacy.reservations !== 1 || legacy.worker.cacheCalls !== 1) {
    throw new Error('legacy retry reserved or started the same flight twice');
  }
  legacy.worker.finish();
  await legacyFlight;

  const legacyReload = makeHarness(new WorkerMock({ protocol: 0, version: 'wx-shell-v23' }), {
    reservation: { version: 'wx-shell-v23', operationId: 'detached-legacy-flight', reservedAt: Date.now() }
  });
  await settle();
  if (!legacyReload.element('offlineBtn').disabled ||
      !/worker update/.test(legacyReload.element('offlineBtn').textContent) ||
      legacyReload.worker.cacheCalls) {
    throw new Error('unverifiable legacy reservation allowed a fresh unaccounted install');
  }

  const staleWorker = new WorkerMock({ protocol: 2, version: 'scoped-v24' });
  const stale = makeHarness(staleWorker, { reservation: {
    version: 'scoped-v24', operationId: 'stale-operation', reservedAt: Date.now()
  } });
  await settle();
  const staleFlight = stale.element('offlineBtn').onclick();
  await settle();
  if (stale.reservations !== 1 || !staleWorker.authorized) {
    throw new Error('stale non-installing reservation suppressed a fresh install charge');
  }
  staleWorker.finish();
  await staleFlight;

  // Also cover corruption/staleness introduced after the initial VERIFY. The
  // click-time status check must invalidate it before the worker can request a
  // reservation for a genuinely fresh operation.
  const lateStaleWorker = new WorkerMock({ protocol: 2, version: 'scoped-v24' });
  const lateStale = makeHarness(lateStaleWorker);
  await settle();
  lateStale.stored.set('offlineShellReservationV1', {
    version: 'scoped-v24', operationId: 'late-stale-operation', reservedAt: Date.now()
  });
  const lateStaleFlight = lateStale.element('offlineBtn').onclick();
  await settle();
  if (lateStale.reservations !== 1 || !lateStaleWorker.authorized) {
    throw new Error('click-time stale reservation suppressed a fresh install charge');
  }
  lateStaleWorker.finish();
  await lateStaleFlight;

  // Merely installed is not controlled. The reload action appears only after
  // controllerchange and a VERIFY_SHELL exchange with the incoming worker.
  const updates = makeHarness(new WorkerMock({ protocol: 2, version: 'old-v24' }));
  await settle();
  const incoming = new WorkerMock({ protocol: 2, version: 'new-v25' });
  updates.registration.installing = incoming;
  for (const fn of updates.regListeners.updatefound || []) fn();
  incoming.state = 'installed';
  for (const fn of incoming.stateListeners) fn();
  if (!updates.element('updateBtn').hidden) {
    throw new Error('update reload was exposed while incoming worker was only installed');
  }
  updates.container.controller = incoming;
  for (const fn of updates.swListeners.controllerchange || []) fn();
  await settle();
  if (updates.element('updateBtn').hidden || updates.element('updateBtn').disabled || !incoming.verifyCalls) {
    throw new Error('controlled update was not reverified before enabling reload');
  }
  updates.element('updateBtn').onclick();
  if (updates.reloads !== 1) throw new Error('controlled update action did not reload exactly once');

  const preIncoming = new WorkerMock({ protocol: 2, version: 'preexisting-v25' });
  const preexisting = makeHarness(new WorkerMock({ protocol: 2, version: 'preexisting-v24' }), {
    installing: preIncoming
  });
  await settle();
  preexisting.container.controller = preIncoming;
  for (const fn of preexisting.swListeners.controllerchange || []) fn();
  await settle();
  if (preexisting.element('updateBtn').hidden || !preIncoming.verifyCalls) {
    throw new Error('pre-existing update/controller transition was not offered after verification');
  }

  // Two controller changes may overlap. The newer verification can resolve
  // first; a stale timeout from the superseded controller must not hide or
  // authorize controls for the current generation.
  const generations = makeHarness(new WorkerMock({ protocol: 2, version: 'generation-old' }));
  await settle();
  const superseded = new WorkerMock({ protocol: 2, version: 'generation-middle', deferVerify: true });
  generations.container.controller = superseded;
  for (const fn of generations.swListeners.controllerchange || []) fn();
  await settle();
  const newest = new WorkerMock({ protocol: 2, version: 'generation-newest', deferVerify: true });
  generations.container.controller = newest;
  for (const fn of generations.swListeners.controllerchange || []) fn();
  await settle();
  newest.resolveVerify();
  await settle();
  if (generations.element('updateBtn').hidden || generations.element('updateBtn').disabled) {
    throw new Error('newest controller verification did not expose the reload action');
  }
  superseded.resolveVerify({ timeout: true, version: null });
  await settle();
  if (generations.element('updateBtn').hidden || generations.element('updateBtn').disabled) {
    throw new Error('stale controller verification overwrote the newest generation');
  }
  generations.element('updateBtn').onclick();
  if (generations.reloads !== 1) {
    throw new Error('generation-safe controlled update did not reload exactly once');
  }

  /* ---------- a worker that never answers must not disable the control forever ----------
     The page cannot invent a failure while the worker is genuinely still
     downloading — abandoning a live install is what makes a retry ambiguous
     about who already paid — but a worker terminated mid-flight answers
     nothing at all, and the button used to stay at "saving offline copy…"
     until the tab was reloaded. So the page re-asks rather than times out. */
  const silentClock = new FakeClock();
  const silentWorker = new WorkerMock({ protocol: 2, version: 'scoped-v25' });
  const silent = makeHarness(silentWorker, { clock: silentClock });
  await settle();
  const silentButton = silent.element('offlineBtn');
  const silentFlight = silentButton.onclick();
  await settle();
  if (!silentWorker.authorized || silent.reservations !== 1) {
    throw new Error('the silent-worker scenario did not reach an authorized install');
  }
  let silentSettled = false;
  silentFlight.then(() => { silentSettled = true; }, () => { silentSettled = true; });

  // Still installing the same operation: keep waiting and keep the control busy.
  const verifiesBefore = silentWorker.verifyCalls;
  silentClock.advance(30000);
  await settle();
  if (silentWorker.verifyCalls !== verifiesBefore + 1) {
    throw new Error('the install watchdog did not re-ask the worker');
  }
  if (silentSettled || !silentButton.disabled) {
    throw new Error('the page abandoned an install the worker reported as still running');
  }

  // The worker is gone: its flight vanished without ever posting a result.
  silentWorker.operation = null;
  silentClock.advance(30000);
  await settle();
  const silentResult = await silentFlight;
  if (!silentSettled || silentResult.complete !== false || !silentResult.stranded) {
    throw new Error('a vanished install never released the page: ' + JSON.stringify(silentResult));
  }
  if (silentButton.disabled || silentButton.hidden || !/save offline copy/i.test(silentButton.textContent)) {
    throw new Error('the offline control stayed disabled after the install was released');
  }

  const meteredWorker = new WorkerMock({ protocol: 2, accounting: 1 });
  const metered = makeHarness(meteredWorker);
  await settle();
  const firstAttempt = metered.element('offlineBtn').onclick();
  await settle();
  if (metered.reservations !== 1 || !meteredWorker.authorized ||
      metered.stored.get('offlineShellReservationV1').accounting !== 1) {
    throw new Error('accounting-capable install did not reserve durably before authorization');
  }
  meteredWorker.fail('first asset refused', 1024);
  await firstAttempt;
  if (metered.WX.data.todayBytes !== 1024 || metered.stored.has('offlineShellReservationV1')) {
    throw new Error('failed install did not reconcile unused hold and retain transferred bytes');
  }
  const secondAttempt = metered.element('offlineBtn').onclick();
  await settle();
  const detached = makeHarness(meteredWorker, { stored: metered.stored, capHit: true });
  await settle();
  if (detached.reservations !== 0 || meteredWorker.ports.length !== 2) {
    throw new Error('reload at cap did not locally verify and rejoin its existing reservation');
  }
  meteredWorker.finish(900000);
  await secondAttempt;
  await settle();
  if (metered.WX.data.todayBytes !== 901024 || metered.reservations !== 2 ||
      metered.stored.has('offlineShellReservationV1')) {
    throw new Error('retry charged reservation margin or lost the earlier partial transfer');
  }
  const refused = makeHarness(new WorkerMock({ protocol: 2, accounting: 1 }), { failReserve: true });
  await settle();
  await refused.element('offlineBtn').onclick();
  if (refused.worker.authorized || refused.reservations !== 0) {
    throw new Error('failed durable reservation allowed an offline transfer');
  }

  console.log('PASS offline cap reconciliation, durable reservation, generation-safe update reload, install watchdog, and H01 receipt/retry/rejoin recovery');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
