> **Archived 2026-09-15 — no longer maintained.** Open work moved to GitHub issues (the open K01–K11 findings became issues #1–#11). The handoff docs moved from `HANDOFF.md` to [`docs/handoff/`](../handoff/README.md). Read this file only when an issue points here; line numbers and statuses below are historical.

# WX-SCOPE audit continuation — remediation done, audit still unfinished

The full release audit was stopped before completion on 2026-08-15. Every
finding it had confirmed by then has since been reproduced, fixed and covered
by a regression, and the leads it left open have been resolved one way or the
other. **The audit itself is still incomplete.** This document is what remains,
not a claim that the release is clean.

Read `HANDOFF.md` first, then this file, and treat the current workspace as
authoritative.

## 1. State

- Workspace: `C:\Users\viko\Downloads\wx-scope\wx-scope`
- `sw.js` declares `SHELL_BUILD = 27`.
- `FIXLIST.md` lists the nine E-series findings as closed, with the residual
  limitations each fix accepts.
- There is no usable Git worktree in this copy. The pre-audit read-only snapshot
  is at `C:\Users\viko\AppData\Local\Temp\wx-scope-audit-baseline-01a003ec`.
- `HANDOFF.zip`, a stale duplicate of these same files, was removed to the
  Recycle Bin.

## 2. Verification as it stands

```powershell
$node = 'C:\Users\viko\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
$python = 'C:\Users\viko\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'
powershell -ExecutionPolicy Bypass -File tests\verify.ps1 -NodePath $node -PythonPath $python
```

Do not pipe that through `2>&1` in PowerShell: the Python server test writes its
request log to stderr, and the redirect turns a passing run into a
`NativeCommandError` with a non-zero exit code.

- 22 JavaScript regression files pass, plus syntax, shell budget and the Python
  server checks.
- Offline shell: 25 entries, 24 distinct downloads, 1,849,159 bytes, 57,342
  bytes of headroom under the reservation margin. That margin has fallen from
  78,051 across this work and should be watched.
- Served `selftest.html`: **100 passed — all good**.
- Served app: clean boot, no console errors, every `aria-controls` resolves, the
  offline control is enabled, and the basemap gate behaves correctly.

These remain a smoke test, not complete browser or assistive-technology
coverage. One specific gap: MapLibre does not load its style at all in the
in-app browser pane — a standalone MapLibre map fails there identically, so it
is environmental — which means **no basemap tile loading has been observed in a
browser**. The gate around it has been; the rendering underneath it has not.

## 3. Findings closed since the interruption

Details and severities are in `FIXLIST.md`; causes are one line each in
`HANDOFF.md` §7 as E01–E09. In summary:

- **E01 (P1)** overlapping cross-tab clears erasing newer usage — the release
  blocker. Fixed by re-reading the persisted epoch before every delete.
- **E02, E03, E04 (P2)** — the three confirmed P2s: the no-Web-Locks ledger
  leak, the hung shell asset, and the silent async results.
- **E05, E06 (P2)** — two of the four leads confirmed as real defects: Overpass
  coordinates coercing to (0, 0), and semantically empty alerts becoming
  permanent phantom warnings.
- **E07 (P3)** — `trackedFetch` discarding a caller signal. Confirmed as an API
  hazard only: no production caller passed one. Fixed for symmetry with
  `quietFetch`.
- **E08 (P3)** — the conditions single-flight lead. The race is real but the
  obvious fix is wrong: keying the flight on `metadataGeneration` would let a
  press made during a flight's *own* remap miss the in-flight key and start a
  second paid request. The discarded press is reported instead.

- **E09 (P1)** — found *after* the audit's own pass, from a user report that low
  caps were being destroyed by an accidental pan or zoom. The basemap was the
  only source in the app with no `capHit` check anywhere, and pan/zoom were the
  only actions that spent without quoting a price. Full evidence, the measured
  tile sizes and the rejected alternative are in `AUDIT.md` §E09; the invariant
  is `HANDOFF.md` §5.10.

One lead was examined and **cleared**: the `finally` blocks in
`js/conditions.js` re-enable a control from an older lifetime only when
`samePlace()` holds, and a concurrent flight for the same place cannot exist
under the current key, so no older lifetime can re-enable a control another
flight owns.

E09 is worth a note for whoever resumes: it was not found by the audit, it was
found by a user noticing their cap vanish. The audit's module passes had not
reached `mapview.js`, which is a reminder that §4 below is a list of places
defects are still expected to be, not a formality.

## 4. What has still never been audited

This is the real remaining work. None of it was completed before the stop, and
none of it was done during remediation.

1. The independent audit of alerts, location, conditions, radar, Nexrad and
   their cross-module ownership transitions. Only the specific paths named in
   the E-series were examined.
2. The independent platform audit beyond those items: core accounting and fetch
   lifecycle as a whole, map UI, service-worker update and recovery paths,
   server and launcher behaviour, malformed persistence.
3. The static security review — HTML injection sinks, URL construction, CSP
   boundaries, message-channel trust, storage schemas, abort ownership, timer
   cleanup. The interrupted broad `rg` scan never finished and was not resumed.
4. Served and `file://` graceful-degradation paths by hand, including
   keyboard-only flows. Live IEM radar and an operator-provided geocoder proxy
   remain environment-dependent manual checks.
5. Cross-tab and cross-reload behaviour in a real browser rather than VM
   harnesses — especially cap clear/rollover and offline installation recovery.
   E01 and E02 are covered by deterministic harnesses, not by two real tabs.
6. Assistive-technology verification of the E04 announcements. They are asserted
   mechanically; no screen reader has been run against them.

## 5. Dependency and upstream notes

- The app vendors Leaflet 1.9.4. GitHub lists a moderate, unreviewed advisory
  for Leaflet through 1.9.4 involving `bindPopup`:
  <https://github.com/advisories/GHSA-h5cx-hfj5-x8v3>. The source scan found no
  application call to `bindPopup`; it uses tooltips whose dynamic names are
  escaped. Track the advisory, but do not claim the current app is exploitable
  through that path without new evidence.
- MapLibre GL 5.24.0 is vendored. Newer major releases exist, but MapLibre 6
  removes WebGL 1 support, so an upgrade needs compatibility testing and should
  not be presented as an automatic security fix.
- Direct IEM SITE/velocity response clocks can be hidden by CORS, and the app
  intentionally refuses data it cannot verify. This is an upstream/manual
  limitation, not by itself a code defect.
- The configured geocoder must be an identifying, cache/rate-limited proxy. The
  client can enforce endpoint shape and origin rules but cannot prove operator
  behaviour.

## 6. Suggested order for whoever resumes

1. Finish §4.3, the static security review — it is the largest untouched surface
   and the one least likely to be caught by anything else here.
2. Then §4.1 and §4.2, module by module, rather than by symptom.
3. Then the manual browser work in §4.4–§4.6.
4. Re-run the full suite and the served self-test after any further change. If a
   cached shell member changes, bump `SHELL_BUILD` exactly once after all edits
   settle and rerun the shell/service-worker tests.
5. Produce a severity-ranked final report separating confirmed defects, manual
   limitations and dependency watch items.
