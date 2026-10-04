'use strict';

// Regression coverage for js/gazetteer.js (#21): the offline city/ZIP search
// index built from the US Census Bureau Gazetteer. Follows the vm-sandbox
// harness style of tests/location-races.test.js.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js', 'gazetteer.js'), 'utf8');

const PLACES_FIXTURE = [
  '# US Census Bureau 2024 Gazetteer (public domain): places',
  'Norman\tAR\t34459\t-93677\t' /* no PEP estimate, e.g. a CDP */,
  'Norman\tNC\t35170\t-79723\t3200',
  'Norman\tNE\t40479\t-98792\t480',
  'Norman\tOK\t35241\t-97345\t128026',
  'Normandy\tMO\t38712\t-90322\t4879'
].join('\n') + '\n';

const ZIPS_FIXTURE = [
  '# US Census Bureau 2024 Gazetteer (public domain): ZIP code tabulation areas',
  '73069\t35253\t-97464',
  '00601\t18181\t-66750'
].join('\n') + '\n';

function fakeCache(entries) {
  const store = new Map(Object.entries(entries || {}));
  return {
    async match(url) {
      const key = typeof url === 'string' ? url : url.url;
      const found = Array.from(store.keys()).find(k => key.endsWith(k) || k.endsWith(key));
      return found ? { text: async () => store.get(found) } : undefined;
    },
    async put(url, response) {
      const key = typeof url === 'string' ? url : url.url;
      store.set(key, await response.text());
    },
    _store: store
  };
}

function boot(options = {}) {
  options = options || {};
  const trackedFetches = [];
  let capHit = !!options.capHit;
  const cache = fakeCache(options.cachedFiles);
  const cachesMock = options.noCaches ? undefined : {
    async open() { return cache; }
  };
  const responses = options.responses || {};
  const WX = {
    registerApiPath(url, key) { WX._apiPaths = WX._apiPaths || []; WX._apiPaths.push({ url, key }); return true; },
    data: { get capHit() { return capHit; } },
    async trackedFetch(url) {
      trackedFetches.push(url);
      const key = Object.keys(responses).find(k => url.endsWith(k));
      const body = key ? responses[key] : null;
      if (body == null) return { ok: false, status: 404 };
      return { ok: true, status: 200, async text() { return body; } };
    }
  };
  const protocol = options.protocol || 'http:';
  const href = protocol === 'file:' ? 'file:///wx-scope/index.html' : 'http://localhost:8777/index.html';
  const context = {
    window: { WX },
    location: { protocol, href },
    URL, Response,
    caches: cachesMock,
    console
  };
  vm.runInNewContext(source, context, { filename: 'gazetteer.js' });
  return { WX, setCapHit: v => { capHit = v; }, trackedFetches, cache };
}

(async () => {
  // Size constants must match the committed data files exactly: a rebuilt
  // file with a stale constant must fail this, not silently mis-quote cost.
  const placesPath = path.join(root, 'data', 'gazetteer-places-2024.txt');
  const zipsPath = path.join(root, 'data', 'gazetteer-zips-2024.txt');
  const g0 = boot();
  assert.strictEqual(g0.WX.gazetteer.PLACES_BYTES, fs.statSync(placesPath).size,
    'PLACES_BYTES constant does not match data/gazetteer-places-2024.txt on disk');
  assert.strictEqual(g0.WX.gazetteer.ZIPS_BYTES, fs.statSync(zipsPath).size,
    'ZIPS_BYTES constant does not match data/gazetteer-zips-2024.txt on disk');

  // The header/comment line is skipped, not parsed as data.
  const parsedPlaces = g0.WX.test.gazetteerParse.parsePlaces(PLACES_FIXTURE);
  assert.strictEqual(parsedPlaces.length, 5, 'header line was parsed as a place row');
  assert(parsedPlaces.every(p => p.name !== '#'), 'the comment line leaked into parsed places');

  // The optional 5th (population) column: present values parse to numbers,
  // and a blank column (no PEP estimate, e.g. most CDPs) parses to null, not 0
  // or NaN — a 0 or NaN population must never pass a minPop filter by accident.
  const normanOK = parsedPlaces.find(p => p.usps === 'OK');
  assert.strictEqual(normanOK.pop, 128026, 'a present population column did not parse');
  const normanAR = parsedPlaces.find(p => p.usps === 'AR');
  assert.strictEqual(normanAR.pop, null, 'a blank population column did not parse to null');

  const parsedZips = g0.WX.test.gazetteerParse.parseZips(ZIPS_FIXTURE);
  assert.strictEqual(parsedZips.length, 2, 'header line was parsed as a ZIP row');

  // Case/diacritic/whitespace-insensitive name search, loaded from an
  // existing Cache Storage entry (a free, non-network path).
  const search = boot({ cachedFiles: { 'gazetteer-places-2024.txt': PLACES_FIXTURE, 'gazetteer-zips-2024.txt': ZIPS_FIXTURE } });
  assert.strictEqual(await search.WX.gazetteer.loadFromCache('places'), true, 'a cache hit was reported as a miss');
  assert.strictEqual(search.trackedFetches.length, 0, 'reading an existing local cache entry triggered a network fetch');

  for (const q of ['Norman, OK', 'norman ok', 'NORMAN']) {
    const results = search.WX.gazetteer.search(q);
    const hit = results.find(r => r.display_name === 'Norman, OK');
    assert(hit, 'query ' + JSON.stringify(q) + ' did not find Norman, OK; got ' + JSON.stringify(results));
    assert(Math.abs(hit.lat - 35.241) < 1e-6 && Math.abs(hit.lon - (-97.345)) < 1e-6,
      'Norman, OK resolved to the wrong coordinates');
  }
  // A bare city name with several matching states returns all of them
  // (exact-name match), capped, not just the first alphabetically.
  const bareNorman = search.WX.gazetteer.search('Norman');
  assert(bareNorman.length >= 4, 'an ambiguous city name did not return its several states');

  // #47: results rank by population, not file (state) order; exact before prefix.
  const rank = boot({ cachedFiles: { 'gazetteer-places-2024.txt': [
    '# US Census Bureau 2024 Gazetteer (public domain): places',
    'Springfield\tAR\t35000\t-92000\t',
    'Springfield\tCO\t37000\t-102000\t1300',
    'Springfield\tFL\t30000\t-85000\t9000',
    'Springfield\tGA\t32000\t-81000\t5000',
    'Springfield\tID\t43000\t-112000\t400',
    'Springfield\tIL\t39800\t-89600\t114000',
    'Springfield\tMO\t37200\t-93300\t169000',
    'Springfieldton\tAK\t60000\t-150000\t999999',
    'Portland\tME\t43600\t-70200\t68000',
    'Portland\tOR\t45500\t-122600\t650000'
  ].join('\n') + '\n' } });
  await rank.WX.gazetteer.loadFromCache('places');
  const sp = rank.WX.gazetteer.search('Springfield').map(r => r.display_name);
  assert.strictEqual(sp.slice(0, 3).join('|'), ['Springfield, MO', 'Springfield, IL', 'Springfield, FL'].join('|'),
    'Springfield not ranked by population: ' + JSON.stringify(sp));
  assert.strictEqual(sp.length, 5, 'result cap not applied');
  assert(!sp.includes('Springfieldton, AK'), 'prefix match outranked exact matches');
  const spPrefix = rank.WX.gazetteer.search('Spring').map(r => r.display_name);
  assert.strictEqual(spPrefix[0], 'Springfieldton, AK', 'prefix search not ranked by population');
  assert.strictEqual(rank.WX.gazetteer.search('Portland, Oregon')[0].display_name, 'Portland, OR',
    'full state name after a comma was not accepted');

  // placesIn(): mapview.js's offline town-label source (#19). Synchronous,
  // filters by bounding box and population, and never fabricates a population
  // for a place the PEP program did not estimate (Norman, AR, above).
  const bounds = search.WX.gazetteer.placesIn(-90, -180, 90, 180, 5000);
  const names = bounds.map(p => p.name + ', ' + p.st);
  assert(names.includes('Norman, OK'), 'placesIn missed a place over the population threshold');
  assert(!names.includes('Norman, NC'), 'placesIn included a place under the population threshold');
  assert(!names.includes('Norman, AR'), 'placesIn included a place with no population estimate at all');
  assert(!names.includes('Normandy, MO'), 'placesIn included a place under the population threshold');
  const narrow = search.WX.gazetteer.placesIn(0, 0, 1, 1, 0);
  assert.strictEqual(narrow.length, 0, 'placesIn ignored the bounding box');

  // ZIP search.
  assert.strictEqual(await search.WX.gazetteer.loadFromCache('zips'), true, 'ZIP cache hit was reported as a miss');
  const zipHit = search.WX.gazetteer.search('73069');
  assert.strictEqual(zipHit.length, 1, 'ZIP 73069 was not found');
  assert.strictEqual(zipHit[0].display_name, 'ZIP 73069');
  assert(Math.abs(zipHit[0].lat - 35.253) < 1e-6 && Math.abs(zipHit[0].lon - (-97.464)) < 1e-6,
    'ZIP 73069 resolved to the wrong coordinates');

  // A query never triggers a fetch before the download button is confirmed:
  // a cache miss from loadFromCache() must not itself fetch anything, and
  // search() before any dataset is loaded must return no results rather than
  // fetch on demand.
  const noCache = boot();
  assert.strictEqual(await noCache.WX.gazetteer.loadFromCache('places'), false, 'a genuine cache miss was reported as a hit');
  assert.strictEqual(noCache.trackedFetches.length, 0, 'checking the local cache alone triggered a network fetch');
  assert.strictEqual(noCache.WX.gazetteer.search('Norman, OK').length, 0,
    'search() fetched or fabricated a result before any dataset was downloaded');
  assert.strictEqual(noCache.trackedFetches.length, 0, 'search() before download triggered a network fetch');
  assert.strictEqual(noCache.WX.gazetteer.placesIn(-90, -180, 90, 180, 0), null,
    'placesIn() returned a result list instead of null before the places dataset was loaded');

  // Only an explicit download() call may fetch, and it does so exactly once.
  const download = boot({ responses: { 'gazetteer-places-2024.txt': PLACES_FIXTURE } });
  const result = await download.WX.gazetteer.download('places');
  assert.strictEqual(result.ok, true, 'a confirmed download did not succeed: ' + JSON.stringify(result));
  assert.strictEqual(download.trackedFetches.length, 1, 'download() did not fetch exactly once');
  assert.strictEqual(download.WX.gazetteer.ready('places'), true, 'a successful download did not become searchable');
  assert(download.WX.gazetteer.search('Norman, OK').length > 0, 'a successful download did not search');
  // The result was also persisted to Cache Storage for next time.
  const stored = await download.cache.match('gazetteer-places-2024.txt');
  assert(stored, 'a successful download was not persisted to Cache Storage');

  // A cap-blocked state refuses outright and never fetches, mirroring the
  // offline-shell save button's refusal at the cap (js/ui.js).
  const capped = boot({ capHit: true, responses: { 'gazetteer-places-2024.txt': PLACES_FIXTURE } });
  const cappedResult = await capped.WX.gazetteer.download('places');
  assert.strictEqual(cappedResult.ok, false, 'a cap-blocked download reported success');
  assert.strictEqual(cappedResult.capBlocked, true, 'a cap-blocked download did not report capBlocked');
  assert.strictEqual(capped.trackedFetches.length, 0, 'a cap-blocked download fetched anyway');

  // file:// has no data files to fetch and must never attempt to.
  const fileProtocol = boot({ protocol: 'file:', responses: { 'gazetteer-places-2024.txt': PLACES_FIXTURE } });
  assert.strictEqual(fileProtocol.WX.gazetteer.available(), false, 'file:// reported the gazetteer as available');
  assert.strictEqual(await fileProtocol.WX.gazetteer.loadFromCache('places'), false,
    'file:// reported a cache hit for a dataset it cannot fetch');
  const fileResult = await fileProtocol.WX.gazetteer.download('places');
  assert.strictEqual(fileResult.ok, false, 'file:// reported a successful download');
  assert.strictEqual(fileProtocol.trackedFetches.length, 0, 'file:// triggered a network fetch');

  // #48: concurrent download() calls share one fetch; a failure clears the
  // in-flight slot so a later call fetches again.
  const conc = boot({ responses: { 'gazetteer-places-2024.txt': PLACES_FIXTURE } });
  const pair = [conc.WX.gazetteer.download('places'), conc.WX.gazetteer.download('places')];
  assert.strictEqual(conc.WX.gazetteer.downloading('places'), true, 'downloading() false while in flight');
  const [ra, rb] = await Promise.all(pair);
  assert.strictEqual(ra.ok && rb.ok, true, 'concurrent downloads did not both resolve ok');
  assert.strictEqual(conc.trackedFetches.length, 1, 'concurrent download() calls fetched more than once');
  assert.strictEqual(conc.WX.gazetteer.downloading('places'), false, 'downloading() stuck true after settle');
  const flaky = boot({ responses: {} });
  const f1 = await flaky.WX.gazetteer.download('places');
  const f2 = await flaky.WX.gazetteer.download('places');
  assert.strictEqual(f1.ok || f2.ok, false, 'failed downloads reported ok');
  assert.strictEqual(flaky.trackedFetches.length, 2, 'a call after a failed download did not fetch again');

  console.log('PASS gazetteer offline city/ZIP search regression');
})().catch(e => {
  console.error(e);
  process.exit(1);
});
