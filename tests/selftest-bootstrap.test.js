'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'selftest.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const bootstrapMatch = html.match(/<script id="selftestBootstrap">([\s\S]*?)<\/script>/);
const buildMatch = sw.match(/const SHELL_BUILD = (\d+);/);
if (!bootstrapMatch || !buildMatch) throw new Error('could not locate self-test bootstrap/build');
if (new RegExp('EXPECTED_SHELL_BUILD = ' + buildMatch[1] + '\\b').test(bootstrapMatch[1]) === false) {
  throw new Error('self-test worker expectation did not follow the shell build');
}
if (/<script\s+src="js\//.test(html)) {
  throw new Error('self-test still has parser-loaded application dependencies');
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

function node(tag) {
  return {
    tagName: tag.toUpperCase(), className: '', textContent: '', children: [],
    appendChild(child) { this.children.push(child); return child; }
  };
}

(async () => {
  const listeners = Object.create(null);
  const loadedScripts = [];
  const loadedStyles = [];
  let registerCalls = 0, updateCalls = 0, legacyProbes = 0, currentProbes = 0;
  const out = node('div');
  const tally = node('div');
  const stylesheet = node('link');

  const current = {
    postMessage(data, ports) {
      if (data.type !== 'VERIFY_SHELL') return;
      currentProbes++;
      ports[0].postMessage({ protocol: 2, version: 'wx-test-v' + buildMatch[1] });
    }
  };
  let container;
  const legacy = {
    postMessage(data) {
      if (data.type !== 'VERIFY_SHELL') return;
      legacyProbes++;
      // This old controller ignores the message/query semantics. Activation of
      // the updated worker must invalidate the unanswered probe immediately.
      Promise.resolve().then(() => {
        container.controller = current;
        for (const fn of listeners.controllerchange || []) fn();
      });
    }
  };
  const registration = { async update() { updateCalls++; } };
  container = {
    controller: legacy,
    async register(url, options) {
      registerCalls++;
      if (url !== 'sw.js' || !options || options.updateViaCache !== 'none') {
        throw new Error('bootstrap did not request a no-cache worker update');
      }
      return registration;
    },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (listeners[type]) listeners[type] = listeners[type].filter(item => item !== fn);
    }
  };

  Object.defineProperty(stylesheet, 'href', {
    set(value) {
      loadedStyles.push(value);
      Promise.resolve().then(() => stylesheet.onload && stylesheet.onload());
    }
  });
  const documentObject = {
    head: {
      appendChild(script) {
        if (container.controller !== current || updateCalls !== 1) {
          throw new Error('dependency loaded before the current worker controlled the page');
        }
        loadedScripts.push(script.src);
        Promise.resolve().then(() => script.onload && script.onload());
        return script;
      }
    },
    getElementById(id) {
      return { out, tally, selftestStylesheet: stylesheet }[id] || null;
    },
    createElement(tag) { return node(tag); }
  };
  const windowObject = {};
  windowObject.window = windowObject;
  const context = {
    window: windowObject, document: documentObject,
    navigator: { serviceWorker: container }, location: { protocol: 'http:' },
    MessageChannel: MessageChannelMock,
    Date, Math, Promise, String, Error, setTimeout, clearTimeout
  };
  vm.runInNewContext(bootstrapMatch[1], context, { filename: 'selftest-bootstrap.js' });
  await windowObject.__wxSelftestBoot;

  const expected = ['core', 'nexrad', 'location', 'conditions', 'alerts', 'mapview', 'radar', 'goes'];
  if (registerCalls !== 1 || updateCalls !== 1 || legacyProbes !== 1 || currentProbes < 1 ||
      loadedStyles.length !== 1 || !loadedStyles[0].includes('?selftest=') ||
      loadedScripts.length !== expected.length ||
      loadedScripts.some((src, i) => !src.startsWith('js/' + expected[i] + '.js?selftest='))) {
    throw new Error('legacy-controller bootstrap did not update, verify, and load in order');
  }

  windowObject.__wxSelftestFail(new Error('activation unavailable'));
  if (out.children.length !== 1 || out.children[0].children.length !== 2 ||
      !/stale service-worker controller/.test(out.children[0].children[1].textContent) ||
      !/1 failed/.test(tally.textContent)) {
    throw new Error('failed activation did not stop with one stale-controller diagnostic');
  }

  console.log('PASS self-test updates a legacy controller before cache-busted dependency loading');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
