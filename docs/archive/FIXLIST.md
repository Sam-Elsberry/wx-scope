> **Archived 2026-09-15 — no longer maintained.** Open work moved to GitHub issues (the open K01–K11 findings became issues #1–#11). The handoff docs moved from `HANDOFF.md` to [`docs/handoff/`](../handoff/README.md). Read this file only when an issue points here; line numbers and statuses below are historical.

# WX-SCOPE fix list — status as of 2026-09-14

A full code audit on 2026-09-14 found eleven new issues (**K01–K11**, below).
All are **open**. Two are P2 and nine are P3; none is P1. The existing suites
still pass on the unchanged tree. The K section comes first because it is the
open work.

The 2026-09-05 → 2026-09-10 remediation pass implemented all 11 H/I defects
and all 20 Q proposals. It was interrupted before it recorded any results. A
review on 2026-09-10 re-verified that work against the final files, recorded the
per-item dispositions below, and found ten new issues (**J01–J10**). All ten
were fixed that day, leaving no confirmed finding open until the K-series.
Manual verification that automation cannot do also remains. The historical
sections further down describe the original faults, not current behavior.
G/F/E/D findings remain closed.

| Series | Status |
|---|---|
| H01–H05 (2026-09-04 audit) | **All fixed and verified** |
| I01–I06 (2026-09-05 audit) | **All fixed and verified** |
| Q01–Q20 (UX proposals) | **All delivered.** Q09 was finished by J08 and Q18 by J03. |
| J01–J10 (2026-09-10 review) | **All fixed 2026-09-10**, with regression coverage |
| K01–K11 (2026-09-14 audit) | **Open.** P2: K01, K02. P3: K03–K11. |
| Screen reader, participant walkthroughs | **Not done** (see *Manual and environmental checks* below) |

## K-series — findings from the 2026-09-14 code audit (open)

**How these were found.** Thirteen independent reviewers each read one area
in full:
- core.js accounting;
- core.js runtime;
- the two halves of radar.js;
- conditions.js;
- alerts.js;
- location, nexrad and mapview;
- goes and ui;
- sw.js, serve.py and the launcher;
- markup, CSS and accessibility;
- security and spending across all modules;
- the tests;
- the documentation.

Every reported finding was then re-checked against the current code before
being recorded. Seven reports did not survive that check (see *Considered and
not filed*). Two items were added during verification: K05, from a mechanical
event cross-check, and K07, a J02 residual that a reviewer flagged but did not
confirm.

Unless marked otherwise, evidence is code-traced, not executed. K02's contrast
ratios were computed from the CSS tokens with sRGB relative luminance and
alpha compositing.

Suggested order:
1. **K01 and K03**, the radar status surfaces that can disagree with the map.
2. **K02.**
3. The rest, which are small.

K08 changes a shell file list, so its fix needs a `SHELL_BUILD` bump and the
matching `EXPECTED_SHELL_BUILD`. So does any edit to `index.html`, `css/` or
`js/` made for the other items.

### K01 · P2 · The on-map radar status never says STALE, and prints a future-stamped frame as "0s old" — open

**Symptom:** the always-visible `#radarMapStatus` strip gives the frame's age
as a plain "… 42m old", with no stale marking, even when the title-bar
readout for the same frame says `STALE`. A frame whose time is ahead of the
source clock shows as "0s old" on the strip, while the title bar says
"timestamp ahead of source". The GOES strip does carry an age warning; the
radar strip is the outlier.

**Evidence:**
- `renderMapStatus` (`radar.js:652–666`) appends
  `WX.fmtAge(radarNowS() - frameEpoch) + ' old'` with no `staleWarnS()` /
  `staleBadS()` / `SITE_MAX_FUTURE_S` test.
- `renderAge` (`radar.js:1057–1097`) classifies the same `frameEpoch`:
  - `timestamp ahead of source` at `:1073–1077`;
  - `· STALE` with amber and red classes at `:1083–1085`.
- `WX.fmtAge` clamps negative ages to `0s` (`core.js:125–126`).
- `compositeData` admits composite frames up to `COMPOSITE_MAX_FUTURE_S`
  (24 h) ahead of the device clock (`radar.js:130`, `:348`).
- By contrast, `goes.js:196–199` appends "age warning" or "check image
  age/health" to its strip from the same severity model as its status text.

**Trigger:** radar is open and polling is paused by the cap, or refreshes
keep failing. The displayed frame passes 30 minutes: the title bar turns red
and says STALE, while the map strip still reads as a normal age. Or RainViewer
publishes a frame more than 5 minutes ahead of the source clock.

**Fix:** move the age classification out of `renderAge` into one helper.
Use it in both places so the strip appends `· STALE` / `· timestamp ahead of
source` and takes a warning or alarm class (see K04). Regression: a frame
31 minutes old and a frame 10 minutes in the future, asserting both
`#frameAge` and `#radarMapStatus`.

### K02 · P2 · Expired alerts and forecast periods drop below WCAG AA contrast — open

**Symptom:** expired alert cards are kept in the list on purpose, greyed, with
their "ENDED" badge, so they can still be read. But they are dimmed with
whole-element `opacity`, which also dims the text. Expired forecast periods
use the same technique.

**Evidence (computed):** measured against the sidebar background `--surface`
`#0f131b`:

| Rule | Text | Effective contrast |
|---|---|---|
| `.alert.expired{opacity:.5}` + `.alert-name{color:var(--text-3)}` (`wx.css:707–708`) | alert name | **2.23:1** |
| same, `.alert-where` / `.alert-desc` (`--text-2`, `wx.css:676–700`) | counties, description | **2.91:1** |
| `.forecast .expired{opacity:.7}` (`wx.css:1089`) on `.fc-when` (`--text-3`, `:599`) | period label | **3.31:1** |

Without the opacity, `--text-3` on `--surface-2` measures 5.27:1. That is the
kind of measured value the token comment at `wx.css:51–56` promises.

**Trigger:** any alert the 30-second sweep marks expired, or any forecast or
hourly period past its end time while the panel is open. Both are routine.

**Fix:** drop the element-level opacity. De-emphasize with explicit colour
tokens that measure at least 4.5:1 on the real background, and dim only the
decorative parts (border, background). Add the expired colours to whatever
contrast check guards the tokens.

### K03 · P3 · A poll that removes single-site imagery leaves the radar tag, Retry label and cost rows describing a loaded layer — open

**Symptom:** with SITE or velocity radar open, an automatic check can take the
imagery down. The two cases are that no nearby site is still publishing, or
the retained scan aged past the one-hour limit. The map, caption and on-map
strip then correctly say there is no image, but three other surfaces keep
describing a loaded layer:
- the Layers tag still reads "Radar · on · site reflectivity";
- `#radarRefreshBtn` still says "Refresh radar", not "Retry radar";
- the DATA row still says "loaded · refresh …" and is marked spent, and the
  pan estimate still includes a radar frame.

A transport failure that only marks the scan unconfirmed also leaves the
button at "Refresh radar".

**Evidence:**
- `check()` reaches `openSiteProduct` / `showNoSiteData` / `ageSiteFrame`
  from the site branch (`radar.js:2116–2150`) and returns without calling
  `renderCosts()`. Its only `renderCosts()` calls are in the composite and
  satellite branches (`:2172`, `:2204`).
- `showNoSiteData` (`:1626–1638`) removes the layer and calls only
  `renderAge()`, `renderLegend()` and `caption()`.
- `ageSiteFrame` (`:1645–1659`) likewise sets `siteUnconfirmed` without
  `renderRefreshState()`.
- The tag and button text are computed in `renderRefreshState`
  (`:640–647`, `open && activeLayer()`), and the rows in `renderCosts`
  (`:768`, `:784–786`).
- Nothing in the poll cycle repaints them. They change only on unrelated
  repaints: a sidebar toggle (`ui.js:17`), `tiles:measured`, a GOES
  selection change (`goes.js:261`, `:266`), or a product or site change.

**Fix:** call `renderCosts()` (which ends in `renderRefreshState()`) at the
end of `showNoSiteData`, and `renderRefreshState()` in `ageSiteFrame`.
Regression: in `radar-lifecycle`, a poll whose site metadata answers with no
current scan asserts the tag, the Retry label and `costLoadRow`.

### K04 · P3 · On-map layer status strips never get their warning colour — open

**Evidence:**
- Both strips set `className = 'layer-status' + (… ? ' warn-note' : '')`
  (`radar.js:665`, `goes.js:201`).
- The stylesheet only defines:
  - `.note.warn-note` (`wx.css:518`), which requires class `note`;
  - `.layer-status.warn` / `.degraded` / `.alarm` / `.bad`
    (`wx.css:1060–1061`).

The strip therefore stays neutral grey during "update failed", "imagery
unavailable here" and "gaps unknown". The GOES strip also ignores its own
alarm severity for the class.

**Fix:** use `warn` for partial or degraded states and `alarm` for failed or
stale ones, from the same severity used for the text (K01).

### K05 · P3 · The "Weather not checked for [place]" card ignores a conditions check — open

**Evidence:**
- `ui.js:914` subscribes `renderStart` to
  `['location','alerts','alerts:checked','radar','goes','conditions']`.
- Nothing emits `conditions`. A grep of every `WX.emit` finds no such event,
  and it is not in HANDOFF §4.
- `renderStart` (`ui.js:170–185`) treats `WX.conditions.summary()` as
  "checked".
- The Conditions button (`conditions.js:1135`, `condBtn.onclick = refresh`)
  emits none of the listened events.

**Trigger:** set a location, then press Check conditions only. Current
conditions appear in the panel, but the map card keeps saying "Weather not
checked for [place]" and offering Check alerts / Show radar until some other
event happens to fire.

**Fix:** emit a documented event (for example `conditions`, with
`{checked: true}`) when an observation commits or clears. Add it to the §4
events table, or replace the dead subscription with an explicit call.
Regression: in `ui-boot` or `ux-browser`, a conditions-only check hides the
card.

### K06 · P3 · Watchlist results show severity by colour alone, and the details dialog not at all — open

**Evidence:**
- The main alert list prints the severity word as text (`alerts.js:534`).
- The saved-place summary row shows only the event name in a colour-coded
  `.watch-hit <severity>` span (`alerts.js:981`; colours at `wx.css:728–731`).
- The details dialog renders `<article class="watch-alert <severity>">`
  (`alerts.js:898`), but no `.watch-alert.<severity>` rule exists. Only
  `.watch-alert` with a yellow border does (`wx.css:1100`). No severity
  text appears anywhere in the dialog.

A Tornado Warning and a Small Craft Advisory look identical there.

**Fix:** include the severity word in the row and in each dialog heading, as
the main list does. Add `.watch-alert.Extreme/.Severe/.Moderate` rules
mirroring `.alert.*` (`wx.css:651–653`).

### K07 · P3 · At the cap, the budget panel lists "loop playback" for single-site radar, which has no loop (J02 residual) — open

**Evidence:** `pausedWork()` pushes "loop playback of uncached frames"
whenever `WX.radar.open` (`ui.js:208`). SITE and velocity have no timeline
at all (`openSiteProduct` disables it, `radar.js:1714`), so at the cap the
panel names paused work that cannot exist. J02's rule was that this list
names only work the cap is actually holding back.

**Fix:** list it only for a frame product with more than one frame (expose
the product kind from `WX.radar`). Extend the J02 `ux-browser` scenario with
SITE open at the cap.

### K08 · P3 · The offline copy downloads an icon nothing uses — open

**Evidence:**
- `SHELL` includes `icons/apple-touch-icon.png` (`sw.js:54`), 18,797 bytes.
- Nothing references it: `index.html:10–11` links only the manifest and
  `favicon-32.png`, `manifest.webmanifest` lists only the 192/512/maskable
  icons, and no CSS or JS mentions it.
- Every "Save offline copy" downloads it, and the meter charges for it.
- `tests/shell-budget.test.js:84` checks only that referenced assets are in
  `SHELL`, not the reverse, so dead entries pass.

**Fix:** remove the entry and bump `SHELL_BUILD`, or deliberately link the
icon. Extend `shell-budget` to reject `SHELL` entries nothing references
(allowing `./` and the licence files explicitly).

### K09 · P3 · `run.cmd` accepts Python 3.7/3.8, but `serve.py` needs 3.9 — open

**Evidence:**
- `run.cmd:12` checks only `sys.version_info.major == 3`, and the `py -3`
  fallback (`:14–16`) checks nothing.
- `serve.py:80` calls `str.removeprefix`, which was added in Python 3.9.

On 3.7 or 3.8, the first load works. The first revalidating request (any
reload, which carries `If-None-Match`) then raises `AttributeError` in
`send_head`, and that connection is dropped. The page half-loads with no
message. (3.6 fails at import with a visible error, which is acceptable.)
Python 3.8 is the last release for Windows 7, which makes an old
metered-connection laptop the likely victim.

**Fix:** require `sys.version_info >= (3, 9)` in both launcher branches and
say so in the message and README, or replace `removeprefix` with a slice.
Add a `server-hardening` case for `If-None-Match: W/"…"`.

### K10 · P3 · README misstates two costs the app itself quotes correctly — open

**Evidence:**
- **Conditions:** the data-source table says "~7.5 KB the first time or
  after the 7-day metadata TTL" (`README.md:407`).
  - The app quotes and budgets `COST_FIRST_OBS = COST_SETUP + COST_OBS` =
    ~10 KB (`conditions.js:44–45`; shown at `:1068–1071` and `:1103–1105`).
  - After the TTL it quotes up to ~12.5 KB remap (`COST_OBS_REMAP`).
- **GIBS probes:** the README says "at most three small HEAD probes per load
  and two per poll" (`README.md:444`).
  - `SAT_MAX_TIME_PROBES = 7` walk-back probes follow the stated-time HEAD on
    any load or poll (`radar.js:446`, `:494–517`).
  - The UI quotes "2–8 small header probes" (`radar.js:754`,
    `goes.js:189`).

**Fix:** state ~10 KB for a first read (up to ~12.5 KB after the TTL), and
"typically 2, at most 8" GIBS probes. Both are HANDOFF §11 "anything that
fetches" rows.

### K11 · P3 · Dead code and hidden markup misdescribe current behavior — open

- **`WX.mapview.restoreLabelsPref()`** (`mapview.js:859–865`) has no caller;
  only two test stubs mention it (`radar-lifecycle.test.js:153`,
  `satellite.test.js:202`). Its comment says radar.js restores town labels
  through it. The real restore is inline in the `data:ready` and `location`
  handlers (`mapview.js:831–838`, `:843–856`). A maintainer who trusts the
  comment could delete the working path, or wire the method in and restore
  a paid Overpass request twice.
- **`#priceValue` / `#priceDetail`** are permanently `hidden`
  (`index.html:310–311`).
  - `renderCosts` still writes them on every repaint (`radar.js:775–777`).
  - The `.price-tag` / `.price-k` / `.price-v` / `.price-sub` styles
    (`wx.css:818–828`) style nothing.
  - `radar-lifecycle.test.js:855` asserts the text of a span no user can see.

**Fix:** delete the method and its comment. Either remove the hidden spans,
their CSS, the writer and the assertion, or deliberately restore the hero
price. Moving the test assertion to the visible `#radarActionCost` keeps the
coverage.

### Considered and not filed (2026-09-14)

Each of these was reported by a reviewer and rejected after checking the code.
They are recorded so the next audit does not re-derive them.

- **"Unflushed usage is lost at a month rollover."** True, but harmless. The
  bytes belong to the day or month that just closed. Nothing displays a
  closed period, and cap scopes are only today and session. On an ordinary
  midnight, `rolled()` keeps `monthBytes` (`core.js:377–386`).
- **"Storm motion across the antimeridian fabricates a huge speed."** Leaflet
  click coordinates are continuous across the displayed map, and the view is
  centred on the in-range `WX.state.lon`. Clicks near the user therefore
  differ by small deltas; a wrap needs a pan of more than 180° between the
  two clicks.
- **"Warning polygons crossing the dateline render as a band."** There is no
  evidence that NWS storm-based polygons cross ±180°, and zone-based alerts
  arrive with `geometry: null`. Not reproducible from real inputs.
- **"Watchlist times are in the active location's zone."** `WX.stampOf`
  always appends the zone abbreviation (`core.js:171–179`), so the instants
  are correct and labelled. Per-place zones are already HANDOFF §10 item 3.
- **"'Offline copy saved.' shows while accounting is pending."** The shell
  really is complete. The control correctly switches to "Retry offline
  accounting", and the unsettled reservation keeps totals conservative
  (`ui.js:490–518`, `:700–702`).
- **"`accountingPending` is never read."** This is the same item as the
  previous entry, not a separate defect.
- **An unsettled offline reservation counting forever.** This was a
  reviewer's unconfirmed suspicion. The worker's interrupted-receipt recovery
  (`sw.js:213–219`, used at `:382`) and the page's "Retry offline accounting"
  path settle it, so it was not filed.

Also checked with no finding:
- every `$('id')` and ARIA reference against `index.html`, with no duplicate
  ids;
- every cross-module `WX.<module>.<member>` reference, by loading all nine
  modules into one VM context;
- CSP `connect-src` against every host the JS contacts;
- every `innerHTML` sink for escaping;
- manifest icon dimensions;
- the verify.ps1 coverage of `tests/`;
- the keyboard table against the handlers;
- the HANDOFF §4, §8 and §9 tables.

### Verification and limits of the K-series audit

- **The unchanged tree still passes:**
  - `tests/verify.ps1` exits 0: shell 2,051,987 bytes, **331,140 bytes** of
    headroom.
  - `tests/ux-browser.test.js`: **13/13**.
  - `tests/accounting-browser.test.js`: **3/3** (both against `serve.py` on
    port 8777).
- **The first attempt was cut off.** It planned 19 reviewers, follow-up gap
  rounds and independent verifier agents, but hit the account usage limit
  before any reviewer finished. The audit was re-run leaner: 13 reviewers,
  no gap rounds, and main-loop verification only.
- **Some reviewers read their scope only partly:**
  - The tests reviewer read about half the harnesses end to end and
    pattern-checked the rest (exit-code handling, swallowed errors,
    unawaited promises).
  - The security/spending reviewer spot-checked the middle of radar.js and
    the interior of goes.js and ui.js by grep rather than line by line.

  A later audit should give those areas a full read.
- **Not done:** no browser reproduction of K01, K03, K05 or K07; no real
  screen-reader or keyboard-only pass; no live provider traffic. HANDOFF §12
  still says every FIXLIST finding is fixed; update it when K work starts.

### J-series fixes shipped 2026-09-10

| ID | Change | Regression coverage |
|---|---|---|
| J01 | The `location` handler clears `#alertRequestStatus`, so neither a superseded "Checking alerts…" nor an old place's failure line survives a move. The retry text quotes `alertCost()` (~2.5 KB) instead of a hard-coded ~2 KB. | `alerts-regression` (superseded check; failure then move); `ux-browser` J01–J03 scenario |
| J02 | `alerts.js` is now the only writer of `#alertSettingsSummary`, and it re-renders on `data:ready`, `data:cap` and `data:uncap`. `ui.js` builds `#budgetPaused` from work that is actually enabled, or says "No automatic work was running", and re-renders when those toggles or layers change. | `ux-browser`: auto-check off at cap → "Auto-check off"; on → "Paused at cap" plus the listed item; uncap → "Every N min" |
| J03 | `WX.conditions.closeDetail()` exists, so the global Escape closes an open hour detail. Focus returns to the hour only if it was inside the detail. | `ux-browser`: Escape with focus on °F/°C closes the detail and leaves focus in place |
| J07 | `WX.radar.cancel()` during a manual site change restores `siteOverride`, the picker and the explanation to the site still drawn. The two duplicated distance-note builders now share `siteDistanceText`. | `radar-lifecycle`: cancel rolls the picker back, the abandoned response draws nothing, and the next refresh stays on the drawn site. Verified to fail without the fix. |
| J09 | Radar and GOES failures show a plain-language line; the raw diagnostic moved into the existing Details disclosures. Radar gained a visible `#radarFailureText` beside Retry, written only on change because it is a live region. The copied GOES summary keeps the reason. Actions and checkbox labels are sentence-cased ("Save this place", "Show area", "Measure storm motion", "Load this view", "Save offline copy"…); the cost-table row labels are unchanged. | `radar-lifecycle` (failure → Details → successful retry clears it; verified to fail without the fix); `goes-overlay` (diagnostic only in Details, summary keeps the reason, cleared on success) |
| J04 | Watch details print "Until n/a" when an alert has no `ends`/`expires`, matching the main list. | `ux-browser` J04 scenario (no epoch date) |
| J05 | `reconcileShell` ignores a receipt whose sequence is already stored, and deletes older receipts once a newer one is durable. At load, `compactShellRecords` drops superseded and orphan receipts, plus settled operations from before the previous month once this document's session baseline covers them. `clearHistory` deletes superseded `shellUsageReset.<epoch>` baselines. In a real browser, one install went from **53 keys / 12.9 KB to 2 keys / 461 bytes**. | `shell-accounting`: 50 receipts → 2 keys, late receipt ignored, old-build debris compacted with totals unchanged, one reset baseline after repeated clears. `accounting-browser` still bills once. |
| J06 | `accounting-browser.test.js` checks `.brand` instead of a nonexistent `<h1>`. It now passes end to end for the first time and writes `results.json`. | The suite itself (3/3) |
| J08 | See the J08 section. In short: README (`file://`, summary, shell size, interface, shortcut table, browser suites, FIXLIST role), HANDOFF (§2 rules, events, §5.9 offline accounting and the build-bump lesson, §7 rows, §8 suites, §9 keys, §10, §12), `run.cmd` wording, and the Location help now names the README section in plain text instead of a dead link. | `verify.ps1` (shell-budget link check, launcher checks) |
| J10 | See below. `SHELL_BUILD` 36 → 37 → 38 in `sw.js` (38 for the follow-up shell edits), with `EXPECTED_SHELL_BUILD` to match in `selftest.html`. | `selftest-bootstrap`, `sw-install`, served self-test |

### J10 · P1 · The remediation never reached users with a saved offline copy (fixed)

**Evidence:**
- `sw.js` serves a complete shell of the current `SHELL_BUILD` cache-first,
  without revalidation (`sw.js:474–484`).
- The build was still **36**, the number published on 2026-08-26, even though
  the 2026-09-05 → 09-10 pass rewrote `index.html`, `css/wx.css` and most of
  `js/`. The file's own rule is "Bump SHELL_BUILD whenever a shell file
  changes."
- Anyone who had saved an offline copy would therefore keep receiving the
  pre-remediation app, online or offline. After a worker update, that old
  shell also ran under the new worker.

**Fixed** by bumping to 37, then to 38 for the follow-up shell edits. Keep
bumping it with every shell edit.

### Post-fix verification (2026-09-10, final)

- **`tests/verify.ps1`: exit 0.**
  - Shell: 26 entries, 25 distinct downloads, **2,051,987 bytes**.
  - Headroom: **331,140 bytes** under the 10% margin.
- **`tests/ux-browser.test.js`: 13/13**, including the new J01–J03 and J04
  scenarios.
- **`tests/accounting-browser.test.js`: 3/3** as committed. One offline
  install was billed once across two real tabs, and both reloaded offline.
- **Served `selftest.html` in headless Chromium: 107 passed — all good** at
  build 38.
- The in-app browser pane cannot register the service worker ("unknown error
  occurred when fetching the script"), so the self-test stops there with its
  stale-controller diagnostic. That is an environment limitation; `sw.js`
  serves HTTP 200 and the same page passes in Chromium.
- Screenshot of the radar failure state (failure line, Details, Retry):
  scratchpad `radar-failure-details.png`. It was not added to the repo.

## Verification of the remediated tree (2026-09-10, before the J fixes; see *Post-fix verification* above)

- **`tests/verify.ps1` passes on the final files** (exit 0). That covers
  syntax checks, all 26 JavaScript entry points, Python runtime resolution and
  server hardening. The I-series entry point also runs
  `conditions-state-ownership` and `goes-overlay`. The prior agent's last full
  run (`.work-backlog/verify-sept10.log`, 21:31) predated its final edits to
  `sw.js`, `selftest.html`, `radar-lifecycle.test.js` and
  `sw-install.test.js`, so this rerun is the authoritative one.
  - Offline shell: 26 entries, 25 distinct downloads, **2,043,896 bytes**.
  - The 10% margin allows 2,383,127 bytes, leaving **339,231 bytes** of
    headroom.
- **Mocked Chromium UX suite (`tests/ux-browser.test.js`): 11/11 pass on the
  final files.** This run regenerated `.work-backlog/ux-browser/report.json`
  and its screenshots. The layout scenarios covered 1280×720, 1440×900,
  800×720, a 200%-zoom equivalent and 320×256. No provider traffic was made.
- **Real two-tab accounting (`tests/accounting-browser.test.js`):** the
  committed file fails at a stale assertion (J06). A scratch copy with that
  one selector corrected passed 3/3:
  - Additive usage, cap and clear-history events were shared across both
    tabs.
  - The daily cap was released at rollover.
  - Two simultaneous installs made **one reservation**. They billed
    **2,069,496 bytes** once and left 0 bytes reserved after settlement.
  - Both tabs reloaded offline with identical totals.
- **Served `selftest.html`: 107 passed** (prior agent, 2026-09-11 01:35 UTC).
  That run came after the last modification of every app file; nothing has
  changed since.
- **Live environment checks** (prior agent, 2026-09-11 01:33 UTC, recorded in
  `.work-backlog/environment-verification.json`):
  - OpenFreeMap style and two z8 PBF tiles returned HTTP 200. Chromium 153
    rendered 122 features.
  - IEM TLX N0B metadata returned HTTP 200 without an exposed `Date` header.
    The app reported the clock as unverified, as designed for the
    single-site refusal.
  - `file://` booted with the map and street basemap on
    (`.work-backlog/file-mode.png`).
  - No geocoder proxy is configured, so search is disabled by design.
- **Housekeeping:** two orphaned `serve.py 8781` processes from the
  interrupted run are still running (PIDs 47280 and 38004).

## Per-item disposition

| ID | Disposition | Where / evidence |
|---|---|---|
| H01 | **Fixed** | Reservations never enter the additive ledger. A provisional hold plus sequenced worker receipts contribute one replaceable amount (`core.js` `reserveShell`/`reconcileShell`/`shellTotals`; `sw.js` `publishReceipt`). Retries and peer tabs join one operation id. `shell-accounting`, `ui-service-worker` and the real two-tab browser run pass. Residual storage growth: J05. |
| H02 | **Fixed** | After resolution, `doRefresh` owns its station identity, not the shared generation. `adoptMeta` invalidates only what changed, and a lost result ends in an explicit "Station mapping changed" state instead of a spinner. `conditions-state-ownership`. |
| H03 | **Fixed** | `openRadar()` sets "loading <product>…" before its first await (`radar.js:1932`). Covered by the ux-browser H03 scenario. |
| H04 | **Fixed** | The raw-phase F5 lookup runs before the modal-dialog check (`ui.js:288–291`). `ui-boot` "dialog F5 ownership". |
| H05 | **Fixed** | The CSP adds `default-src 'self'`, `style-src 'self' 'unsafe-inline'`, `font-src`, `form-action 'self'`, `frame-src 'none'`, `media-src 'none'` and `manifest-src 'self'`. The self-test variant allows only `frame-src 'self'`. `server-hardening.test.py`. |
| I01 | **Fixed** | `goes.js` `loadOverlay` joins identical band/satellite/location flights. `radar.js` `loadSatelliteMetadata` coalesces flights with owner liveness. Busy state is shared through `radar.renderRefreshState`. In ux-browser, two concurrent refreshes resolve `[true, true]` with one probe flight. |
| I02 | **Fixed** | `WX.goes.summary()` uses the same compact status as the display: tile health, failed-refresh retention, pending update and cap pause. `goes-overlay`. |
| I03 | **Fixed** | Periods require valid start/end times. Every period shows its full date and issue/retrieval provenance. Expiry is re-evaluated locally every 60 s, and refresh is a separate priced action. `conditions-state-ownership`, ux-browser. |
| I04 | **Fixed** | Visibility state (`forecastVisible`/`hourlyVisible`) is separate from rendering; a unit change preserves a closed strip. ux-browser. |
| I05 | **Fixed** | The dedicated GOES refresh is disabled only while loading or without a location, and is labelled as allowed over the cap. ux-browser cap parity. |
| I06 | **Fixed** | `#goesStatus` is no longer a live region. `#goesAnnouncements` speaks only when a meaningful state key changes. `audit-2026-09-05.probe.js`, ux-browser. |
| Q01 | Delivered | The empty state names the available methods, with device location and coordinates within reach and unavailable search explained. ux-browser Q01. |
| Q02 | Delivered | Action quotes, including probe overhead and an over-cap note, sit beside the radar and GOES controls (`#radarActionCost`, `#goesActionCost`, Show radar). |
| Q03 | Delivered | New "Automatic · East/West for this location" option. An automatic choice deletes `goesSat` rather than storing a spacecraft. |
| Q04 | Delivered | Read-only summary dialog with Copy / Save text / Close, a fallback when the clipboard is refused, and focus return. ux-browser Q04. |
| Q05 | Delivered | Nicknames, rename, a visible 8-place limit with replacement, Undo, and place-specific accessible names. ux-browser Q05. |
| Q06 | Delivered | An on-map layer status strip (`#radarMapStatus`, `#goesMapStatus`) shows age, health and pause state, and opens Layers. |
| Q07 | Delivered | Show/Hide of loaded forecast and hourly results is free; Refresh is priced separately; forecast gained a Hide action. |
| Q08 | Delivered | Remaining budget, a paused summary, and explicit Reset session vs Clear history copy. Residual: J02. |
| Q09 | Delivered | The picking copy was fixed in the remediation; README, HANDOFF, `run.cmd` and the Location help were refreshed in J08. |
| Q10 | Delivered | A "Weather not checked for [place]" card with Check alerts / Show radar, visible at 1280×720. |
| Q11 | Delivered | Alert settings, Conditions settings and Data details disclosures; dependent controls are disabled while auto-check is off; an "Add a saved place" action. |
| Q12 | Delivered | Main actions renamed; leftover labels fixed in J09. |
| Q13 | Delivered | Radar and GOES controls are grouped per layer. Loop length and storm motion moved to the timeline's "Playback and motion". |
| Q14 | Delivered | "Latest available" / "History ·" state, loop range and cache-mark help. Latest spends no metadata (ux-browser). |
| Q15 | Delivered | Stable loading labels, "Still waiting…", Cancel for radar/GOES, and priced Retry. Radar/GOES diagnostics moved behind Details in J09. |
| Q16 | Delivered | Detailed forecasts wrap. The keyboard-accessible hourly detail has dates and labels "Chance of precipitation". |
| Q17 | Delivered | Header Change location, labelled fields, `aria-invalid` without clearing values, and a Cancel that restores the place. Optional pasted-pair parsing was not implemented. |
| Q18 | Delivered | Alert expansion and focus survive a refresh, and dialogs and saved-place removal return focus. The Escape gap was fixed in J03. |
| Q19 | Delivered | ux-browser layouts pass (listed above); copy casing fixed in J09. |
| Q20 | Delivered | "No active NWS alerts" / "Could not check", free cached details, and a separate "View this location". ux-browser Q20. |

## J-series — new findings from the 2026-09-10 review

Found by re-reading every file the remediation touched (`ui.js`, `alerts.js`,
`radar.js`, `goes.js`, `location.js`, `conditions.js`, the shell accounting in
`core.js`/`sw.js`, and `index.html`), then cross-checking every `$('id')` in JS
against the markup (no missing ids). Items marked *reproduced* were confirmed in
headless Chromium using the project's own mocked `ux-browser` fixture, with no
provider traffic.

### J01 · P2 · Superseded alert check leaves stale status under the new location — fixed 2026-09-10

**Symptom:** after a location change during an alert check, "Checking
alerts…" stays under the new place. A failure message from the old place stays
the same way.

**Evidence:**
- `doLoad` writes `#alertRequestStatus` (`alerts.js:151–152`) and clears it
  only on a *current* success (`:180`).
- Its `catch` (`:184`) and `finally` (`:193`) skip superseded requests.
- The `location` handler (`:1092–1116`) never clears it.

**Reproduced:** delay the alerts response and change location mid-flight. The
status stays "Checking alerts… Previous warnings remain visible with their
original dates." while the list says "Location set; check alerts." A failed
check leaves "Retaining the previous dated result" under a place that has no
result at all. The retry text also hard-codes "~2 KB" while the button quotes
~2.5 KB (`:188`).

**Fix:** clear the status in the `location` handler. Build the retry price
from `alertCost()`.

### J02 · P3 · Cap status claims automatic checks are paused when they are off — fixed 2026-09-10

**Evidence:**
- `ui.js` `renderSettings` (`:186–193`) writes `#alertSettingsSummary` as
  "Paused at cap" whenever `capHit`.
- It runs after `alerts.js` `renderPollNote` (`:832`), which correctly checks
  `autoToggle`, and overwrites it.
- The two writers also disagree on interval: ui shows the base interval,
  alerts the effective severe-weather interval.
- `#budgetPaused` (`ui.js:851–853`) lists alert and radar checks as paused
  whether or not either was running.

**Reproduced:** with auto-check off, crossing the cap shows "Paused at cap"
beside a poll note that says "Enable automatic checking…".

**Fix:** give the summary one owner (`alerts.js`). Build the paused list from
`pausedByCap`.

### J03 · P3 · Escape cannot close the hourly detail unless focus is inside it (Q18 residual) — fixed 2026-09-10

**Evidence:** the global Escape chain calls `WX.conditions.closeDetail`
(`ui.js:260`), which does not exist. Only the panel's own `keydown` handler
(`conditions.js:1154–1159`) can close it.

**Reproduced:** open an hour's detail, focus the °F/°C button, press Escape.
The detail stays open.

**Fix:** export `closeDetail()` from conditions; it should return whether it
closed the detail.

### J04 · P3 · Watchlist details print a 1969 expiry for alerts without `ends`/`expires` — fixed 2026-09-10

**Evidence:** `openWatchDetails` formats `new Date(expiryOf(f))`
(`alerts.js:900`) without the null check the main list has (`:536`).

**Reproduced:** a fixture alert without `expires` renders "Until Wed, 7:00 PM
EST" (the Unix epoch). NWS normally sends `expires`, but validation only
requires `event`.

**Fix:** show "until n/a", as the main list does.

### J05 · P3 · Offline-shell accounting records are never pruned (sibling of closed E02) — fixed 2026-09-10

**Evidence:**
- `reconcileShell` stores every worker receipt under its own key
  (`core.js:536`).
- The worker publishes one receipt at start, two per downloaded asset and one
  at settlement (`sw.js:273`, `:279`, `:411`, `:415`).
- Nothing deletes `shellUsage.*`: not settlement, not `clearHistory`
  (`:1250–1301`, which snapshots a baseline instead), not month rollover.
  `shellUsageReset.<epoch>` keys also accumulate, one per clear.
- `renderMeter` scans these keys about four times per render
  (`usageAggregate`, `shellTotals`, `totalBytes`), and it renders on every
  charged tile.

**Measured in a real browser:** one install leaves **53 keys, about 12.9 KB**.

**Fix:** after settlement, keep only the reservation plus the highest-sequence
receipt. Delete records once they fall outside the current day and month
windows. Prune reset baselines from superseded epochs.

### J06 · P3 · The real two-tab accounting browser test cannot pass — fixed 2026-09-10

**Evidence:**
- `tests/accounting-browser.test.js:89` asserts the text of `h1`, but
  `index.html` has no `<h1>`; the brand is `span.brand`.
- The test times out right after its H01 assertions pass.
- `.work-backlog/accounting-browser/` has no `results.json` from 2026-09-07,
  so the test has never completed.

**Verified:** with only that selector changed to `.brand`, all three
scenarios pass (see Verification). Neither Playwright suite is in
`verify.ps1` or documented.

**Fix:** use `.brand`, and document how to run both browser suites
(`serve.py 8781` plus Playwright and a local Chrome or Edge).

### J07 · P3 · Cancelling a manual site change leaves the picker naming a site that is not drawn — fixed 2026-09-10

**Evidence (code-traced, not executed):**
- The `siteSelect` change handler commits `siteOverride` and the select value
  before loading (`radar.js:2543–2551`).
- `WX.radar.cancel()` (`:2416–2431`) clears `siteTransition`, so the handler's
  rollback (`:2555–2559`) never runs.
- The old site stays drawn and polled under a picker showing the new one.
- The next manual refresh silently switches sites, because `resolveSite`
  prefers `siteOverride`.

This is the same control/picture mismatch class as the closed picker
transaction fixes.

**Fix:** when cancel interrupts a site transition, restore `siteOverride` and
the select to `activeSite`.

### J08 · P3 · Documentation not refreshed after remediation (Q09 residual) — fixed 2026-09-10

**Evidence:**
- `HANDOFF.md:45` still says "There is no test suite worth the name here"
  (Q09's own example).
- `README.md` (last edited 2026-08-26) and `HANDOFF.md` (2026-09-05, before
  implementation) don't describe Latest available/History, the summary
  dialog, nicknames, the layer status strip, or the two Playwright suites.
- The Location help link (`index.html:75`) points to
  `README.md#geocoding-and-weather-request-policy`, which doesn't exist, and
  opens in the app's own tab.
- `run.cmd` says the street basemap needs a server, but the 2026-09-10
  `file://` check rendered it in Chromium. Re-check other browsers before
  rewording.

**Fix:** refresh README and HANDOFF to the G08 standard. Fix or retarget the
link. Reconcile the `file://` basemap statement.

**Resolution (2026-09-10):**
- **HANDOFF** now:
  - replaces the "no test suite" line (§2);
  - words the `file://` basemap as browser-dependent;
  - adds the `data:updated`, `data:history-clear` and `data:cap-save` events;
  - documents offline-copy accounting, J05 compaction and the J10
    build-bump lesson (§5.9);
  - adds §7 rows for H01–J10;
  - lists `shell-accounting`, `ui-boot`, the I-series entry point and both
    Playwright suites (§8);
  - adds the `shellUsage.*`, `shellUsageReset.*` and `disclosure.*` keys
    (§9);
  - replaces the 2026-09-05 checkpoint with current status (§12).
- **README** now:
  - corrects the shell size and the `file://` and summary caveats;
  - describes the new interface (Change location, settings disclosures, the
    "weather not checked" card, layer status strip, failure/Retry/Details,
    saved-place nicknames and Undo, free forecast Show/Hide, Latest
    available/History);
  - mirrors the real shortcut table, including `?`;
  - documents how to run the browser suites.
- **`run.cmd`** says the basemap may be blocked from a file by some browsers.
- **The Location help** no longer links to a nonexistent anchor or navigates
  away. It states the proxy requirements inline and names `README.md` →
  "Provider and distribution limits" in plain text. A link would have to join
  the offline shell (the shell-budget test requires every local link to be
  cached, as the licence files are), which would add ~50 KB to every user's
  metered offline download for operator-only documentation.

### J09 · P3 · Copy and dead-markup residue (Q12/Q15/Q19) — fixed 2026-09-10

**Evidence:**
- `#radarFailureDetails` and `#goesFailureDetails` (`index.html:365`, `:449`)
  are never populated; radar and GOES put raw errors inline instead
  ("Details: HTTP 503").
- Terse lower-case labels remain beside the new sentence-case ones: "save
  this one", "show area", "measure storm motion", "load this view", "zoom in ·
  less data", "save offline copy", "update ready — reload".
- `#weatherStart`'s static label says ~2 KB until JavaScript replaces it.

**Fix:** route diagnostics into the existing Details elements, then do one
copy pass.

---

*Everything below is the historical record from the 2026-09-04 and
2026-09-05 audits and the proposal write-up, kept for traceability. Statements
such as "open" or "not yet applied" describe the tree as it was then; the
dispositions above are current.*

---

## I-series — findings from the 2026-09-05 code and usability audit (all fixed 2026-09-10)

Start with **I03 and H01**, then **H02, I01, I02, I05 and I06**. H03/H04
and I04 are small interaction fixes that can accompany that work; H05 is
defense-in-depth. Keep the existing regression coverage when fixing siblings
of previously closed findings.

### Confirmed defects

Each I-series finding was reproduced by executing the current production
module in an existing isolated fixture. The reproducible snapshot is
[`tests/audit-2026-09-05.probe.js`](../../tests/audit-2026-09-05.probe.js).
It uses mocked weather responses and performs no provider requests. At audit
time it asserted the faulty behavior. The remediation has since converted it
into a desired-behavior regression entry point, which `verify.ps1` now runs.
Run it with `node tests/audit-2026-09-05.probe.js` from the project root.

#### I03 · P1 · Expired forecasts can still look like upcoming weather

**Evidence:** `js/conditions.js:205` validates forecast text/temperature and
only checks that hourly `startTime` parses. It does not validate period
expiry or use the response's `generatedAt`/`updateTime`. The commit paths at
`:635–645` and `:698–710` announce “updated”; `renderForecast()` at `:855`
prints relative names such as “Tonight”, while `renderHourly()` at `:867`
prints only a clock time. Neither result carries an issue date, retrieval age,
or expired state. Stored in-memory periods also remain until a new request,
mapping change, or location change; the observation age timer does not age
these forecasts.

**Reproduction:** Return an otherwise valid forecast/hourly response whose
start/end times ended 47 hours ago. Both products render normally and announce
an update. The forecast still says “Tonight”, with no stale/expired warning.
A long-running tab retaining yesterday's successful forecast has the same
missing provenance even without a stale upstream response.

**Remediation/acceptance:** Preserve issue/retrieval time and period validity;
show explicit dates when relative labels become ambiguous. Re-evaluate expiry
locally without fetching, clearly mark or remove expired periods, and provide
a priced manual refresh. Use the app's existing clock-provenance rules when
source time cannot be verified. Cover an old successful response, midnight,
an open tab aging past the last period, and a failed refresh.

#### I01 · P2 · Repeated GOES refreshes duplicate paid work

**Evidence:** `js/goes.js:318–326` cancels and supersedes *every* loading
transaction, including an identical refresh. It invalidates ownership but
does not cancel the metadata request. The shared refresh control is re-enabled
by `renderSelection()` at `:215` while an old overlay remains open.
`WX.goesSource.latest()` (`js/radar.js:2549`) calls `loadSatelliteMetadata()`
directly, bypassing the radar metadata coalescer at `:262`. Each call can start
its own HEAD probe sequence. Both the toolbar (`radar.js:2307`) and distinct F5
presses (`ui.js:169`) reach this path; keyboard auto-repeat suppression does
not coalesce separate presses.

**Reproduction:** With GOES already open, call refresh twice before the first
completes. The shared button remains enabled, the fixture records two source
calls, and the results are `[false, true]`: the first paid result is discarded.
This is distinct from G05, which correctly cleans up superseded tile layers.

**Remediation/acceptance:** Join identical pending requests using band,
satellite and location identity; retain supersession for an actual selection
change. Centralize shared refresh-button busy state so a GOES repaint cannot
release radar's busy control. Verify toolbar/F5 overlap makes one metadata
flight and one candidate, while changed selections still cancel promptly.

#### I02 · P2 · Copied GOES summaries omit known image failures

**Evidence:** `js/goes.js:118–131` tracks and displays partial/all-error tile
health, but `WX.goes.summary()` at `:483–491` returns only spacecraft, band,
timestamp and age. It omits `tileHealth` and refresh `failure` entirely.
`js/ui.js:91–93` copies that result into the situation summary.

**Reproduction:** Load a verified overlay, then make its next visible-view
cycle fail every tile. Layers correctly says “no usable visible tile set
loaded” and becomes an alarm. The exported summary still describes the dated
overlay without saying that the visible view failed. This is an export-path
sibling of closed G07/G09, not a failure of their live health or clock fixes.

**Remediation/acceptance:** Share a compact provenance/health formatter between
display and export. Include degraded/unknown coverage and failed-refresh
retention in copied text, while keeping the observed time. Test partial
failure, total failure, recovery, and a failed refresh retaining older imagery.

#### I05 · P2 · The dedicated GOES refresh button contradicts cap behavior

**Evidence:** `js/goes.js:213` disables `goesRefreshBtn` whenever `capHit` is
true, although `refresh()` at `:481` is explicitly authorized manual work and
`loadOverlay()` at `:331` only gates non-explicit work. The shared toolbar and
F5 remain usable. The DATA note promises that manual actions still work.

**Reproduction:** Open GOES, reach the cap, and repaint via `data:cap`.
The dedicated button is disabled while the shared button is enabled; calling
the same manual refresh through the shared path succeeds.

**Remediation/acceptance:** Apply one manual-action policy to both buttons and
the shortcut. Keep a cost/over-cap explanation beside the dedicated button,
and distinguish busy/unavailable states from automatic polling being paused.
Test parity at the cap and during an in-flight request alongside I01.

#### I06 · P2 · GOES age ticks repeatedly rewrite a verbose live region

**Evidence:** `index.html:395` declares `goesStatus` a polite status live
region. `js/goes.js:186–194` repaints it every 15 seconds while open;
`renderStatus()` at `:140–172` replaces the whole paragraph, including the
unchanged band explanation and interpretation, on each tick. Alerts already
avoid this pattern with dedicated, meaning-change-only announcements
(`js/alerts.js:628`).

**Reproduction:** After a successful GOES load, advance the fixture clock by
15 seconds twice and fire the age timer. The entire status text is assigned
twice without any image/health/selection change. The probe also confirms the
live-region declaration in the real markup. Exact speech and queuing behavior
still needs a real screen-reader pass; the recurring announcement source is
confirmed in code.

**Remediation/acceptance:** Keep visible ages ticking, but use a separate
announcement region deduplicated by meaningful state: loaded, failed,
degraded/recovered, and entry into stale thresholds. Verify ordinary ticks
produce no live announcement and meaningful transitions are spoken once.

#### I04 · P3 · Changing units reopens a dismissed hourly strip

**Evidence:** `js/conditions.js:922` closes the strip by setting `hidden`.
The unit toggle at `:935` calls `renderHourly()` for any retained periods;
that renderer unconditionally unhides the row at `:883`.

**Reproduction:** Load hourly, close it with its close button, then switch
°F/°C. The strip reappears without an open request. No additional fetch occurs.

**Remediation/acceptance:** Separate product visibility from rendering cached
values. Unit changes should update content while preserving the user's closed
state; an explicit show/load action may reopen it.

### Quality-of-life proposals — not confirmed defects

These were written as product suggestions; all were implemented on
2026-09-10 (see the disposition table at the top for Q09/Q18 residue). Priorities
here describe delivery order rather than bug severity. Start with Q01, Q02,
Q04 and Q06 for the largest reduction in everyday friction. The follow-up
plan below groups these and Q10–Q20 into coherent implementation milestones;
the IDs remain stable so related work can be tracked without duplicating it.

| ID | Observed friction / source | Improvement and acceptance target |
|---|---|---|
| Q01 | First-run copy offers search even when it is disabled; LOCATION sits after two panels that cannot help until a place is set (`index.html:48–166`, `:290–296`; `location.js:551`). | Make the empty state reflect available methods. Put a direct device-location action and coordinate entry/help within reach; explain unavailable search briefly, with deployment details in help. Preserve the existing consent boundary for GPS/search. A new user should reach a usable map without opening developer tools or hunting through panels. |
| Q02 | The Layers radar action has no adjacent price; its quote is in the separate DATA table (`index.html:347`, `radar.js:668`). GOES costs are clearer, but the refresh button has no action quote. | Put the current estimated cost beside show/refresh/product-change controls, including cap consequences. Derive prices from the same functions as DATA, update after a settled view, and include metadata/probe overhead or state it separately. Keep labels short enough for desktop window resizing. |
| Q03 | GOES chooses East/West automatically until the user selects a spacecraft, but the selector contains only East and West (`index.html:382–385`, `goes.js:502–506`). | Add “Automatic · East/West for this location” and an explicit way back to automatic selection. Persist the policy rather than just the displayed spacecraft. Verify that automatic selection follows a cross-country location change and manual selection remains fixed. |
| Q04 | A refused clipboard write tells the user to find their summary in the browser console (`ui.js:100–120`). | Open a selectable, read-only summary preview with Copy and Close, optionally Save text. Show the same preview as the fallback after clipboard failure. Preserve keyboard focus and the provenance added for I02; do not require developer tools. |
| Q05 | Saved places have only go/delete actions and no rename; saving a ninth silently drops the last of eight (`location.js:474–515`). | Add local nicknames, a visible 8-place limit, and a replacement choice when full. Offer Undo for removal and restore focus to a nearby named control. Give each remove button a place-specific accessible name. Keep watchlist prices in sync with the final list. |
| Q06 | GOES age, failed-refresh and tile-health detail live inside the normally closed Layers dialog (`index.html:323–400`, `goes.js:145`). The on-map GOES-only caption provides only its identity. | Keep a compact per-layer status visible beside the map/timeline: loading, observed time/age, degraded, paused, or failed. Provide a direct path from the status to its control. A user should notice unusable cloud imagery with Layers closed; ordinary clock ticks must follow I06's quiet-announcement rule. |
| Q07 | Hourly has a close button but reopening through “+ hourly” performs another request; forecast has no equivalent close control (`conditions.js:594`, `:664`, `:921–935`). | Separate Show/Hide cached results from Refresh, price only Refresh, and label the data's age/expiry from I03. Add a forecast collapse action and preserve visibility through unit changes. Toggling already-loaded panels should cost zero bytes. |
| Q08 | The budget panel emphasizes spent totals; its one “cap” combines automatic pauses, manual exceptions, and basemap gating (`index.html:169–242`, `ui.js:239–280`). | Show remaining budget for the selected scope and a compact list of what is paused. Make session reset versus clearing daily/monthly history explicit, and state which polling will resume when the cap clears. Preserve any newer user intent when resuming; exercise this with both pollers and GOES. |
| Q09 | Some explanatory text still describes earlier versions: `location.js:520` says picking needs radar; `run.cmd:28` omits the file-mode basemap limitation; `HANDOFF.md:45` says there is no worthwhile test suite despite the current harnesses. | Refresh those explanations and the first-run help together. Say that location owns the map, document file-mode basemap degradation, and point maintainers to `tests/verify.ps1` plus browser self-tests. Keep infrastructure/proxy instructions in deployment help rather than the main task flow. |

### UX refinement plan — follow-up review

**Desired experience:** On opening WX-SCOPE, the user should immediately know
which place they are viewing, whether any weather has actually been checked,
and the next useful action. After loading weather, the map and results should
dominate; settings should be available where they are needed. Every action
should explain what it affects, acknowledge a press, and provide a clear way
out of a loading, failed, historical, or capped state.

**Observed in the served app at 1280×720:** the restored-location view showed
alert automation controls, an empty watchlist, daylight, and conditions
preferences before any weather result. The Location heading was at the bottom
edge of the sidebar. The map rendered, but the only visible timeline message
was “radar off”; showing radar required opening Layers. Expanding Advanced
layer settings made that popover tall and scrollable, with radar refresh,
loop length, opacity, and storm-motion controls grouped together. These are
observed hierarchy/discoverability issues, not evidence that users failed a
usability test or that the existing layout/accessibility regressions failed.

Keep the useful foundations: the restrained dark palette, distinct warning
colors, explicit weather downloads, per-action prices, source timestamps,
local-first saved places, and keyboard shortcuts. Refinement should reduce
decisions and reading effort while preserving those guarantees. Avoid adding
more permanent panels, automatic paid onboarding, or a new configuration mode
as the answer to every issue.

#### Additional experience proposals

#### Q10 · Make a returning user's next action visible

**Friction:** A restored location opens a map with no weather loaded, a header
that says “ready”, several “not checked” messages, and disabled history
controls. The user must infer that the application is ready but its weather
is unknown (`ui.js:boot`, `index.html:#mapEmpty`, `#connText`, `#layersControl`,
and `.timeline`). Q01 covers choosing the first location; this item covers
the next step and subsequent launches.

**Proposed behavior:** Show a compact “Weather not checked for this place”
state with a priced **Check alerts** action and an adjacent **Show radar**
action. Keep these available without opening Layers. Let each product retain
its own independent trigger; avoid a bundled “get everything” download. Give
an empty timeline a short explanation and a Show radar action rather than
an unexplained row of disabled controls. Remove the initial prompt when it
has served its purpose, without shifting a focused control.

**Acceptance:** From a restored location, both actions are visible without
scrolling at 1280×720. A user can distinguish app connectivity from checked
weather. Reloading does not silently authorize additional weather products.

#### Q11 · Put results before preferences

**Friction:** Auto-check settings and an empty watchlist occupy much of the
initial Alerts panel. “Check more often…” appears enabled while the parent
automatic checking switch is off. Conditions likewise shows linked-refresh
preferences before a reading exists (`index.html:#panelAlerts`,
`#panelConditions`; `ui.js:boot` restores every panel open by default).

**Proposed behavior:** Keep Alerts and Current conditions focused on their
result, age, price, and refresh action. Group frequency, adaptive behavior,
and desktop notifications under a named **Alert settings** disclosure;
give conditions its own small settings disclosure. Preserve a compact
“Auto-check off” or “Every 10 min” summary when collapsed. Make dependent
settings visibly inactive, with an explanation, until automatic checking is
enabled. Replace the empty watchlist block with **Add a saved place**, which
opens the relevant local controls. Keep usage/remaining budget visible while
moving measurement methodology and maintenance actions into Data details.

**Acceptance:** The default sidebar shows useful results or next actions before
preferences. One expansion exposes a product's settings. Collapsing settings
never stops polling or changes consent, and restored disclosures respect the
user's choice. Severe alerts remain prominent in every disclosure state.

#### Q12 · Use consistent, understandable action names

**Friction:** “check”, “read”, “find”, “set”, “show”, and “load” mix very short
labels with technical names such as SITE, GOES, and generation. Interpretation
often requires a tooltip or prior weather knowledge (`index.html` action
labels; `radar.js:PRODUCTS`, `ui.js:SHORTCUTS`).

**Proposed behavior:** Use **Check alerts**, **Refresh conditions**,
**Search**, **Use this location**, and **Show/Hide radar** consistently.
Label clouds **Satellite clouds (GOES)** on first introduction. Explain radar
choices next to their selection: Composite — broad precipitation overview;
Single-site — one radar station; Velocity — wind toward/away from the radar.
Retain the existing scientific caveats and source-specific time labels in
details. Do not rename all timestamps “observed” when a source only provides
a generation time. Mirror visible terms in shortcuts and accessible names.

**Acceptance:** A first-time user can explain what the selected product shows
without hovering. Buttons identify their action even when read outside their
panel context. Copy changes preserve costs and freshness uncertainty.

#### Q13 · Keep each layer's controls together

**Friction:** Street map and GOES use switches while radar uses a button;
radar opacity and refresh settings are separated from its product selection
in a generic Advanced section (`index.html:#layersMenu`, `.layers-advanced`).

**Proposed behavior:** Give all layer rows the same visibility pattern:
layer name, explicit On/Off/loading state, estimated show cost, and a clearly
labelled control. Group radar product, opacity, refresh frequency, and its
legend beneath Radar; group band, spacecraft, opacity, and refresh beneath
Satellite clouds. Keep advanced source settings in a disclosure within the
layer they affect. Put loop length beside playback controls and storm-motion
entry beside the timeline/map tools, where their purpose is evident.

**Acceptance:** Users can change radar opacity without inspecting unrelated
cloud settings. Switching one layer off leaves the other intact. Selection
styling distinguishes a saved product preference from imagery currently
shown; loading never looks like a successfully loaded image. Preserve H03,
I01 and I05 fixes when consolidating controls.

#### Q14 · Make historical playback unmistakable and easy to leave

**Friction:** The timeline shows a timestamp, transport icons, and cached-frame
ticks, but lacks a plainly labelled route back to the newest available frame.
Loop length is inside Advanced settings (`index.html:.timeline`,
`#loopLenSelect`; `radar.js:renderFrameTicks`, `stepFrame`).

**Proposed behavior:** Add **Latest available** beside the time and an explicit
**History · [time]** state when viewing an older frame. Identify the loop's
time range and put its existing 4/8/all choice near Play. Provide short help
for filled/hollow cached-frame marks. Keep preview scrubbing free and quote
any uncached frame before committing it. Label the selected/latest source
time accurately; never imply that “latest” means a live camera or fresh data.

**Acceptance:** After scrubbing backward, one action returns to the newest
known frame. No metadata download is hidden inside that navigation. Timestamp,
history state, source age, and loading target remain distinguishable; keyboard
users receive the same frame identity and can operate every action.

#### Q15 · Standardize loading, failure, and recovery feedback

**Friction:** Feedback ranges from a spinner or disabled control to a short
toast, a detailed layer paragraph, or a raw exception in content. Toasts use
one 3.2-second lifetime (`ui.js:WX.toast`); product loading/error paths live
independently in `conditions.js`, `radar.js`, `goes.js`, and `location.js`.

**Proposed behavior:** Give each paid action a stable loading label such as
“Refreshing conditions…” and prevent duplicate identical work. After a slow
response, show “Still waiting…” plus Cancel only where cancellation actually
stops or safely abandons the operation. A failure should name the affected
product, explain whether previous data remains, and offer a **priced Retry**.
Keep actionable errors beside the affected control until resolved or dismissed;
reserve transient toasts for completed, low-consequence actions. Put HTTP and
diagnostic details behind **Details**. Never invent a percent-complete meter
when transfer progress is unknown.

**Acceptance:** Offline, timeout, malformed response, and partial-tile scenarios
each have a clear next step. The user knows whether anything usable remains.
A retry is one explicit operation; cancel/retry cannot let an older result
overwrite newer intent. Coordinate with H02, I01, I02 and Q04/Q06.

#### Q16 · Make forecast text and units readable without hunting

**Friction:** `.fc-what` in `css/wx.css` truncates short forecasts to one line;
`conditions.js:renderForecast` offers no expansion or title for that text.
Hourly descriptions live in native hover titles, while precipitation values
appear as bare percentages (`conditions.js:renderHourly`).

**Proposed behavior:** Allow forecast descriptions to wrap or expand locally
to their full already-downloaded text. Offer a keyboard-accessible hourly
detail view containing date/time, description, temperature and **Chance of
precipitation**. Label the percentage once in the strip and its accessible
description. Keep temperatures and units aligned and use clear date separators
when the forecast crosses midnight. Combine this with I03's validity labels
and Q07's free show/hide behavior.

**Acceptance:** A long forecast is fully readable without hovering or fetching.
An hourly cell is understandable by keyboard and screen reader. Unit changes
preserve visibility, focus, dates and selected hour.

#### Q17 · Make changing place a direct, recoverable task

**Friction:** The current place in the header is passive text. Changing it
requires finding Location, often below the fold; coordinates use placeholders
as their visible labels and errors appear in the shared location note
(`index.html:#coordsLabel`, `#latIn`, `#lonIn`; `location.js:apply`, `initUI`).

**Proposed behavior:** Add a visible **Change location** action by the current
place. It should reveal the sidebar if collapsed, open Location, and focus the
appropriate available input. Show explicit Latitude/Longitude labels and an
example of accepted formatting; mark the field that needs correction without
clearing either value. Optionally accept a pasted coordinate pair as a local
parse operation. Always show the place name with coordinates available in
details, using Q05 nicknames when geocoding is unavailable.

**Acceptance:** Changing place is reachable from the header even with all
panels collapsed. Invalid input does not move the map. Selecting a place names
the new context and makes its unchecked weather state explicit; Cancel leaves
the current place and weather context intact. Re-check location race ownership.

#### Q18 · Preserve focus and reading position during updates

**Friction:** Alert rendering rebuilds its list with `innerHTML` and closed
disclosures (`alerts.js:render`); saved lists and conditions also replace
markup. Layers has explicit focus return, but the same interaction discipline
is not expressed as a shared contract (`ui.js:setLayersMenu`,
`location.js:renderSaved`, `conditions.js:render`).

**Proposed behavior:** Preserve expansion and reading position for an alert
that keeps the same identity across a refresh. Keep keyboard focus on the
equivalent action after a result update; when an item disappears, choose a
nearby named control rather than the page body. Define and apply focus return
for closing hourly/detail views, cancelling map picking, changing place and
deleting a saved place. Make Escape exit the innermost active interaction
first and provide a visible Cancel for picking/measuring.

**Acceptance:** A mocked alert refresh while reading an expanded alert preserves
its context when the ID remains. When it expires/disappears, the transition
is clear and focus stays usable. No unsolicited focus jump occurs on polling
or age ticks. Verify Tab/Shift+Tab, Escape and screen-reader behavior manually.
This is a UX acceptance proposal; these complete interaction sequences have
not yet been tested in this pass.

#### Q19 · Apply a deliberate visual and spacing pass

**Friction:** The 1280×720 view gives many small uppercase headings, helper
paragraphs and inactive controls similar visual weight. Toolbar glyphs mix
text symbols and an emoji clipboard, and recurring help competes with task
content (`css/wx.css` typography/control rules; `index.html` header, sidebar,
map controls and timeline).

**Proposed behavior:** Establish three clear levels: weather/result, action,
supporting detail. Use sentence case for prose/actions, consistent control
heights and aligned labels, a compact spacing scale, and a coherent local
icon set with accessible names. Show action labels where icons are ambiguous;
retain tooltips as supplementary help. Prioritize readable descriptions and
timestamps over fitting more controls on screen. Keep destructive maintenance
controls away from routine refresh. Move extended methodology into details,
while retaining estimates, attribution, uncertainty and warnings where needed.

**Acceptance:** Review 1280×720 and 1440×900 desktops plus a narrow desktop
window and 200% browser zoom. No clipped action labels, hidden critical status,
overlapping map overlays, or unnecessary page-wide horizontal scrolling.
Preserve existing compact-layout tests, visible focus, contrast, and reduced
motion. No phone-specific redesign is implied.

#### Q20 · Give watchlist results a precise, useful next step

**Friction:** The saved-place scan returns static rows with the top event or
“clear”, and no result-row action (`alerts.js:checkSaved`). “Clear” can be read
as a weather condition even though this request only checks NWS alerts.

**Proposed behavior:** Say **No active NWS alerts** for a successful empty
result and **Could not check** for failure. Keep the one-off timestamp and
“not monitored automatically” explanation visible. Allow opening a place's
already-fetched alert details without changing the main location; provide a
separate **View this location** action when moving the map is intended.
Keep a currently displayed main-place warning intact while reading watchlist
details. Treat filtered severity views as filters, never as an all-clear claim.

**Acceptance:** Users can tell which places were checked successfully, when,
and which need attention. Reading cached details makes no provider request.
An explicit place switch is the only action that replaces the main location.

#### Shared interaction and copy contract

Apply these examples across the proposals above. Values in brackets are
dynamic; wording is proposed, not an assertion about current app behavior.

| State / intent | Proposed presentation | Interaction rule |
|---|---|---|
| Nothing checked | “Weather not checked for [place]” + Check alerts / Show radar | Independent priced actions; no automatic weather download. |
| Manual request | “Refreshing conditions…” | Acknowledge immediately; repeated presses join the active request. |
| Existing data during refresh | “Updating · showing [source time], [age] old” | Keep the retained data's provenance visible. |
| Failed replacement | “Couldn't update radar. Showing [time].” + Retry · estimated cost | Persistent, scoped error; do not present retained data as current. |
| Blank/failed imagery | “Imagery unavailable here” + details/retry | Never translate missing pixels into clear weather. |
| Older selected frame | “History · [time]” + Latest available | Return to newest known frame without an implicit metadata refresh. |
| Cap reached | “Automatic checks paused · [remaining] left today” | Name the scope and permitted manual action; apply I05 consistently. |
| No alerts | “No active NWS alerts · checked [time]” | State the source/result, not a general weather-safety conclusion. |
| Completed local action | “Saved [place]” or “Summary copied” | Brief confirmation; an undoable removal needs a reachable Undo action. |

“Show” and “Hide” describe visibility; “Refresh” or “Check” describe a request.
If showing a not-yet-loaded product costs data, put the estimate beside that
action. A toggle that looks on must distinguish “requested/loading” from
“visible”, and a disabled action must have a readable reason. Keep immediate
feedback stable enough that the pointer or focus does not lose its target.

#### Delivery order

| Milestone | Items to deliver together | Completion target |
|---|---|---|
| 1. Understand and begin | Q01, Q10, Q11, Q12, Q17 | A new or returning user can choose a place and deliberately load their first weather result without hunting for controls. |
| 2. Trust and recover | Q02, Q04, Q06, Q08, Q15, Q18 with H02/H03 and I01/I02/I03/I05/I06 | Costs, busy states, retained data, expiry, cap behavior, errors and keyboard focus tell a consistent story. |
| 3. Use it every day | Q03, Q05, Q07, Q13, Q14, Q16, Q20 with I04 | Changing layers, places and history feels predictable; revisiting loaded text is free and reversible. |
| 4. Finish and verify | Q09, Q19 and the task walkthroughs below | Copy, spacing, icons, help and documentation agree with the final behavior. All earlier milestones get the same visual treatment. |

The delivery order does not demote P1 correctness work: H01 and I03 remain
release priorities. Ship each milestone as a coherent user flow; avoid adding
isolated new controls that leave the underlying labels/states inconsistent.

#### Usability walkthroughs before calling the app refined

These are **future acceptance checks**, not claimed test results. Use
controlled fixtures for weather/time/failure scenarios and new profiles for
onboarding. Start without explaining the interface to the participant.

| Task | Observable success |
|---|---|
| First visit, search unavailable | User finds an available location method, understands why search is unavailable, and loads an explicitly chosen weather product. |
| Return with saved place, weather off | User identifies the place and unchecked state and finds Show radar without opening Layers. |
| Inspect a warning during a refresh | User keeps their expanded warning and reading position; timestamp/provenance changes remain understandable. |
| Inspect yesterday's forecast | User notices its date/expiry instead of interpreting “Tonight” as a new forecast. |
| Explore history, return to now | User recognizes the historical selection and returns to Latest available without accidental additional downloads. |
| Enable clouds, change opacity, hide radar | User finds each layer's own controls and can tell that clouds remain visible after radar is hidden. |
| Slow/offline request | User sees what is pending or retained, understands failure, and can retry or leave the operation without losing context. |
| Reach the data cap | User identifies the paused automatic work and the cost/consequence of a manual action. |
| Close hourly, change units, reopen it | Visibility stays intentional and reopening downloaded content does not fetch again. |
| Save, rename and remove a place | User can distinguish places, handle the full-list limit, and undo an accidental removal. |
| Copy when clipboard access is refused | User can obtain the full selectable text without the browser console. |
| Keyboard-only / 200% zoom | Every task action remains reachable and readable, focus is visible and returns sensibly, and updates do not interrupt reading repeatedly. |

Record wrong turns, requests for help, accidental paid requests, and unclear
state interpretations. Use task completion and those observations to judge
refinement; passing DOM/layout assertions alone does not prove intuitive use.

**Review limits:** This follow-up inspected the served restored-location
screen, screenshots, Layers/Advanced interactions, and relevant source. It
adds design proposals and acceptance criteria, not application changes or
new confirmed defect IDs. No weather requests were deliberately triggered;
the existing restored-location basemap loaded under the app's normal policy.
The previous automated results below remain the earlier audit's results;
they were not rerun for this documentation-only update. Full onboarding,
controlled failure scenarios and real assistive-technology testing remain
part of the planned walkthroughs.

### Verification, existing-issue review, and limits (2026-09-05 audit, historical)

- The existing `tests/verify.ps1` run passed all 26 JavaScript test files
  (including the shell-budget check), syntax checks, and the Python
  runtime-resolution test.
  Its final server invocation failed because the local Windows Python launcher
  targets an inaccessible Store interpreter. Running `server-hardening.test.py`
  directly with the bundled Python runtime passed all server checks. This is
  an environment limitation, not a new app defect.
- Served `/selftest.html` on local port 8778: **107 passed**. Inspected the
  served app's restored-location state, Layers controls and accessibility tree.
  First-run proposals also use the empty-state source; this browser session
  already had a saved location and was not a clean-profile first-run test.
- The six new snapshot probes passed, meaning all six recorded faulty behaviors
  were reproduced. Production JS, CSS, HTML, server and worker behavior were
  left unchanged; the probes and this backlog are the deliverables.
- Read the H-series and historical closed records, traced current UI/location,
  conditions, GOES and radar integration paths, and reviewed targeted alerts,
  map, accounting, service-worker and launcher paths alongside their tests.
  This is a targeted source/interaction audit, not a claim of exhaustive review
  of every line, new provider measurements, or a dependency-security audit.
- H01–H05 were still open at that time (fixed 2026-09-10). **H01 remediation caution:** a failed shell install
  can have downloaded earlier assets before failing. Reconcile the *unspent*
  reservation and preserve actual/estimated transferred bytes; blindly refunding
  the full reservation on every failure would create an undercount. Its
  “never transferred” wording should not be read as applying to all bytes of
  every partial failure.
- Live weather outage behavior, real assistive-technology speech, full-browser
  basemap rendering, two-tab offline/cap scenarios, and `file://` behavior still
  need their existing environmental checks. No new defect was inferred merely
  from a provider or browser limitation.

## Previous audit context — 2026-09-04

The 2026-09-04 pass re-read every JS module, `sw.js`, `serve.py`, `index.html`,
`css/wx.css`, and `selftest.html` against the current source, specifically
hunting for defects the G/F/E-series had not already covered, or a live
sibling of a class they closed elsewhere (`tests/verify.ps1` passed clean
beforehand — 25 JavaScript regression files plus syntax, offline-shell, and
Python server-hardening checks — so this started from a known-good baseline,
not a suspected regression). Every H-series item below was independently
re-traced against the current file/line numbers, and where practical checked
by direct execution rather than accepted on inspection alone: the F5/dialog
interaction (H04) was confirmed with a real dispatched `KeyboardEvent` against
a served instance of the app; the conditions.js race (H02) was confirmed by
running the real module through the exact interleaving in a standalone
harness. None of the five had been fixed at the time; that audit only recorded
what was found, with file/line evidence and a suggested remediation direction
for each. All five were fixed on 2026-09-10.

The G-series began with the reported zoom-out blackout and then covered the
whole current source, map/layer lifecycle, data pricing/accounting, GOES state
ownership, accessibility/layout, documentation, automated suite, and served
browser. Every confirmed item was reproduced or proven from a deterministic
lifecycle harness, remediated, and given focused coverage that fails against
the former behavior.

Severity follows [AUDIT.md](AUDIT.md): P1 can silently spend data, defeat a
safety control, misrepresent weather, or miss a severe-weather transition; P2
is a confirmed narrower correctness, resilience, or accessibility defect; P3 is
a packaging or quality defect.

## H-series — findings from the 2026-09-04 audit (all fixed 2026-09-10)

All five were remediated on 2026-09-10; see the disposition table at the top.
The text below is the original audit record. Each was traced to specific
file/line evidence with a concrete trigger scenario, cross-checked against
every closed G/F/E/D-series finding and the relevant regression test files to
rule out rediscovery, and — where practical — confirmed by direct execution
rather than inspection alone.

### P1 — fixed 2026-09-10

| ID | Confirmed finding and evidence | Original remediation direction (applied 2026-09-10) |
|---|---|---|
| H01 | **A failed or retried offline-shell install permanently overcharges the data-cap ledger with bytes that were never transferred, and nothing in the app can refund it.** `js/ui.js:461-479` charges `WX.addData(OFFLINE_SHELL_BYTES, 'shell', …, true)` (2,621,440 bytes) the instant the worker's `state:'reserve'` message arrives with no matching local reservation, and that call feeds `bumpUsage()` (`js/core.js:681-691`), which writes straight into the durable, cross-tab, cap-enforced `dayBytes`/`monthBytes` ledger. `sw.js`'s `clearFlight` (`sw.js:321-326`) always resets `cacheShellOperation` to `null` once a `CACHE_SHELL` flight settles, success or failure, and `js/ui.js:548-554` deletes the local reservation record on every non-`budget` failure — but neither path, nor anything else in `core.js`, ever reverses the charge: `WX.addData`/`bumpUsage` both clamp input through `finiteNonnegative()` (`core.js:327-329`, `684`), which turns any negative amount into 0, and the only ways to reduce the ledger are `WX.resetData()` (wipes the whole session meter) or `WX.data.clearHistory()` (wipes all history) — neither is called on this path. On retry, `saveOfflineShell()` (`js/ui.js:517-519`) sees a null `operationId` and a deleted reservation, so it mints a brand-new operation id and repeats the exact same charge — each failed attempt is a real, compounding, irreversible phantom charge against the user's cap, capable of tripping `capHit` and halting all automatic polling with none of the "spent" bytes ever having crossed the network. | Give the reservation protocol an explicit rollback message (or make the `core.js` charge provisional/reversible until a commit step), and reverse it in the exact `js/ui.js:548-554` failure branch; and/or keep the same operation id across retries of one logical attempt instead of minting a new one on every failure. |

### P2 — fixed 2026-09-10

| ID | Confirmed finding and evidence | Original remediation direction (applied 2026-09-10) |
|---|---|---|
| H02 | **A forecast- or hourly-triggered station remap silently discards `doRefresh`'s own successful, already-downloaded observation and leaves the conditions panel frozen on its loading spinner with no error and no announcement.** `metadataGeneration` (`js/conditions.js:62`) is one counter shared by three independently-scheduled flows — `doRefresh` (observation), `doLoadForecast`, `doLoadHourly` — and each treats *any* increment of it, from any of the three, as proof its own work is stale. `doRefresh` captures `expectedGeneration` once (`js/conditions.js:507`) and gates every exit (`517`, `525`, `538`, `555`, all bare `return`s) on a blanket `metadataGeneration === expectedGeneration` (`509`). But `doLoadForecast`/`doLoadHourly`'s own 404 remaps (`613`, `679`) bump that same shared counter after re-resolving — often to the *same* station, since the code's own comment at `324-336` documents that a 404 from one product does not mean the grid mapping is stale, and `adoptMeta()` (`388-415`) correctly leaves `obs` untouched when `previous.station === fresh.station`. `doRefresh`'s generation check does not consult station identity at all, so it discards its perfectly valid, correctly-attributed response anyway. Unlike `doLoadForecast`/`doLoadHourly`, which call `abandonedForMapping()` (`140-143`) to announce the discard (the fix for the closed E08 finding), `doRefresh` has no equivalent, and its `finally` block (`586`) re-enables the button regardless — leaving the panel stuck on "reading nearest station…" (`511`) with a fully paid-for read thrown away and no visible explanation. Confirmed by executing the real module through this exact interleaving: `condBody` frozen on the spinner, `condBtn.disabled === false`, `WX.conditions.summary() === null`. | Scope invalidation to what each flight actually depends on (station identity for `doRefresh`; `forecastUrl`/`hourlyUrl` for the other two) instead of one shared counter — or, at minimum, give `doRefresh`'s four discard sites the same `abandonedForMapping()`-style announcement the other two flows already have. |
| H03 | **Opening radar flips the layers-panel badge and toggle button to "on" synchronously, while the on-map caption — including an active GOES-only caption — can keep showing the pre-open state for the entire load.** `setChrome(on)` (`js/radar.js:1778-1796`) only rewrites `captionText` inside its `if (!on)` branch; called with `on === true` (from `openRadar()` at `1817`, before `settleSelection(...)` even starts the real load) it updates `radarStateTag` ("radar · <tag>") and the toggle button ("hide radar") immediately but never touches the caption. None of `openReflectivity` (awaits `loadCompositeMetadata()` at `1253`), `openSatellite` (`1284`), or `openSiteProduct`'s multi-probe `resolveSite` walk (up to `SITE_MAX_PROBES` sequential fetches) sets an interim caption before their own first await — the caption only changes once `applySiteFrame`/`showFrame`/`showNoSiteData` finally settles, seconds later on a slow site-product walk. This is the same visible-state-vs-status-text class the closed G02/G07 findings fixed elsewhere; `switchProduct()` already got the equivalent interim-caption treatment (`caption('loading ' + P().tag + '…', '')` at `2107`, set immediately, before its own await) but `openRadar()` never did. | Give `openRadar()` the same immediate interim-caption call `switchProduct()` already has, before its first await, so the caption cannot lag the badge/button by a load's whole duration. |
| H04 | **F5 is documented to "work anywhere" specifically so it can preempt the browser's full-page reload with a lightweight in-app refresh, but the keyboard-help dialog being open silently defeats that and lets the full reload through.** The `raw`-phase comment at `js/ui.js:132` states raw-phase entries run "before the modifier and focus guards (F5 must work anywhere)," and the F5 shortcut (`169-176`, `phase: 'raw'`) exists to call `WX.radar.refreshFrame()`/`WX.goes.refresh()` and `preventDefault()` the native reload — because a full reload re-fetches the basemap and reopens every previously-open weather layer on boot, a materially larger spend in an app whose stated purpose is metered-data-consciousness. But `onKeydown()` checks `if ($('helpDialog').open) return;` at line `209`, *before* the raw-phase lookup at `211`, so while the dialog is open F5 never reaches its handler and `preventDefault()` is never called. Live-verified with a real dispatched `KeyboardEvent('keydown', {key:'F5', cancelable:true})` against a served instance: dialog closed → `defaultPrevented === true` (correct); dialog open → `defaultPrevented === false` (the native reload goes through). Trigger: set a location, open radar, press `?` to open the shortcuts dialog, press F5 — the browser reloads the page instead of the app running its cheap in-place refresh. | Move the raw-phase lookup (or at least the F5 entry specifically) ahead of the `$('helpDialog').open` check in `onKeydown()`, consistent with the phase's own documented contract. |

### P3 — fixed 2026-09-10

| ID | Confirmed finding and evidence | Original remediation direction (applied 2026-09-10) |
|---|---|---|
| H05 | **The server's Content-Security-Policy has no `default-src`, leaving `style-src`, `font-src`, `form-action`, `frame-src`, `manifest-src`, and `media-src` completely unrestricted.** `serve.py:34-43` sets `base-uri`, `object-src`, `frame-ancestors`, `script-src`, `connect-src`, `img-src`, and `worker-src`, but any directive CSP does not name, and that a `default-src` fallback does not cover, is unrestricted by definition. The app currently has no external stylesheets, `@font-face`, iframes, media elements, or cross-origin form targets (confirmed by grep across `index.html`/`css/wx.css`), so `frame-src 'none'`, `media-src 'none'`, `manifest-src 'self'`, and `form-action 'self'` (there is a real `<form id="searchForm">` at `index.html:134`) could all be added with zero functional impact, closing off markup-injection-only attack classes (remote iframe embedding, CSS-exfiltration via an injected remote stylesheet, form-action hijack) that `script-src 'self'` alone does not block. `style-src` needs care, not a bare `'self'`: the JS sets `.style.<property>` extensively (`js/core.js:1071`, `js/mapview.js:463,467`, `js/radar.js:825`, `js/ui.js:110`'s `cssText` assignment), and browsers enforce `style-src` against the whole inline-style attribute regardless of whether it changed via `setAttribute`, `.cssText`, or one longhand property — so `style-src 'self'` alone would break the app; `style-src 'self' 'unsafe-inline'` would still stop a remote stylesheet from loading via injected markup, which is the actual gap. This is defense-in-depth only: no injection sink was found anywhere in this audit or any prior one that would make it directly exploitable today. | Add `default-src 'self'` and/or the specific missing directives — `style-src 'self' 'unsafe-inline'; font-src 'self'; form-action 'self'; frame-src 'none'; media-src 'none'; manifest-src 'self'` — to both `CSP` and `CSP_SELFTEST` in `serve.py:34-44`. |

### Scope and limits of the H-series pass

This was a static-analysis-first audit (module-by-module source reading,
cross-checked against every closed finding and the existing regression
suite) with targeted live verification of the two findings most amenable to
it (H02, H04), not a full repeat of the G-series' browser/accessibility/QA
pass. It found no new issue in `js/alerts.js`, `js/location.js`,
`js/mapview.js`'s cost metering, `js/nexrad.js`, the no-lock usage ledger, the
tile-occurrence accounting, the service-worker shell-versioning/validation
machinery, or the Layers-menu/320×256 layout — all held up under renewed
adversarial reading and are treated as still correctly closed. At the time, no
regression coverage existed for H01–H05. The 2026-09-10 remediation added it
(see the disposition table).

## G-series — closed findings from the 2026-08-26 full audit

### P1 — closed

| ID | Confirmed finding and evidence | Remediation completed |
|---|---|---|
| G02 | **Map and weather prices were rendered against the zoom being left, not the destination.** `js/mapview.js` emits the teardown event at `movestart`/`zoomstart`, before Leaflet changes `getZoom()`. Both `radar.renderCosts()` and the GOES cost/status path listened there, so a wide view could retain a close-view quote until another event happened. | Kept `map:viewchange` as the pre-move teardown contract and added `map:viewsettled` after `moveend`/`zoomend`. Radar and GOES reprice only from the settled event. `mapview-safety` and `goes-overlay` assert old-view stability followed by destination repricing. |
| G03 | **The basemap quote and meter modeled a different renderer than the one on screen.** leaflet-maplibre-gl drives MapLibre at Leaflet zoom minus one and uses a 512px vector footprint, but the app gave both cameras the same bounds, counted 256px/display-zoom tiles, and metered every planet PBF at the source-z8 average. Live browser-compressed samples on 2026-08-26 reached 535,514 bytes at source z3. This underquoted and undercounted the broadest views. | Set MapLibre bounds to 3–16 for Leaflet 4–17, centralized exact source zoom/512px view math in `mapview.basemapCost()`, made radar consume that quote, and added per-source-zoom cautious means/ceilings to both preflight and accounting (including versioned TileJSON paths). Regressions pin the z8 displayed-view quote to 12 source-z7 tiles and the z3/z7 accounting weights. |
| G04 | **A retained GOES image could stay authoritative without its age repainting, and refresh failure could mask the visible timestamp.** `goes.js` updated status only on unrelated UI/events and rendered failure as the whole status even when a verified older layer remained. | Added a 15-second open-only age ticker; loading/failure status now appends the complete observed time, age, band, satellite, tile health, and interpretation of the retained layer. Hide/no-layer states stop the ticker. The harness advances time with no other event and proves the status changes. |
| G05 | **Hiding or superseding GOES left an unverified candidate attached/fetching until load or a five-second timeout.** The candidate existed only inside `loadOverlay()`, while generation invalidation changed logical ownership without removing the physical Leaflet layer or cancelling its verification timer. | Promoted the candidate to one globally owned `pendingLayer`, gave its readiness wait an explicit cancel path, and synchronously removes/cancels it on supersede, hide, location replacement, or map close. The regression holds a candidate pending and proves both supersede and hide remove it immediately. |
| G07 | **GOES validated only its initial visible tile set.** Leaflet starts new tile cycles after pan, zoom and location moves; a later all-error view could therefore be blank while the status still described the first successful view as healthy. | Persist per-layer cycle statistics and re-evaluate every later `loading` → `load` cycle. All-error views are alarmed as unknown rather than clear, partial failure names the ratio, and a later healthy cycle clears the warning. The regression exercises failed, partial, and recovered post-commit cycles. |

### P2 — closed correctness, resilience, and accessibility findings

| ID | Confirmed finding and evidence | Remediation completed |
|---|---|---|
| G01 | **Zooming out to a data-gated view looked like a dead black renderer.** The basemap was correctly refused, but the only explanation/action lived inside the closed Layers popover; its Street map checkbox remained checked and the map exposed only the near-black Leaflet background. The issue was reproduced through successive zoom-outs in the served app. | Added a persistent on-map zero-network grid and named notice for wide, capped, off, and unavailable states; the wide state quotes one-view cost and offers load/zoom-in actions. Layers now shows `on`, `paused`, `off`, or `unavailable`, and a permanent polite live region announces transitions. Renderer-start failure retains the fallback instead of dismissing it. Desktop and 320px layouts are covered. |
| G06 | **A failed GOES refresh converted automatic satellite choice into a stored manual override.** Rollback assigned and persisted the concrete displayed spacecraft, so a location that later crossed the East/West policy boundary stopped adapting. | Store the policy (`displayedSatelliteOverride`) with each committed layer and restore it on failure. An automatic choice deletes/keeps absent `goesSat`; the regression fails a refresh, crosses the longitude boundary, and proves GOES-West is selected automatically. |
| G09 | **The copied situation summary always used raw device-clock age and always labelled it unverified, even when GOES metadata carried a readable source clock.** The live Layers status applied `clockSkewMs`, so the two user-visible reports could disagree by the device's clock error. | Centralized displayed-age calculation and use it in both live status and `WX.goes.summary()`, including future-timestamp wording and verified/unverified provenance. The regression supplies a 10-minute source-clock skew and pins the corrected summary age. |

### P3 — closed packaging and quality findings

| ID | Confirmed finding and evidence | Remediation completed |
|---|---|---|
| G08 | **The maintainer documentation no longer described the application that shipped.** `HANDOFF.md` omitted `goes.js`, the `goes`/`map`/settled-view events and GOES preferences; §5.4 still claimed only radar could create the map; its test table omitted the GOES harness; basemap measurements and adapter math were stale. A `radar.js` comment repeated the obsolete ownership rule. | Updated README/HANDOFF architecture, events, lifecycle/cost invariants, current live measurements, GOES safety rules, state keys, test routing, and bug history; corrected the stale source comment and bumped the offline shell build. |

### Layers-menu audit result

The Layers control is not half implemented. Served-browser inspection and the
static/boot regressions confirmed a named non-modal dialog, connected trigger,
close button, outside-click dismissal, `Escape` dismissal with focus return,
and live bindings for the basemap, town labels, radar, GOES, opacity, refresh,
and advanced settings. Its apparent incompleteness was G01: the checked Street
map row did not disclose that the current wide view had been refused. The state
tag, on-map action, and persistent status now close that gap.

### Verification of the G-series tree

- `tests/verify.ps1` passes all JavaScript/service-worker syntax checks, **25
  JavaScript regression harnesses**, offline-shell invariants, Windows Python
  runtime resolution, and Python HTTP-server hardening tests.
- Clean served `selftest.html`: **107 passed — all good**.
- Clean served app: no browser console warnings or errors. The browser pass
  reproduced the gate by zooming out, confirmed the persistent `paused` state
  and priced actions while Layers remained closed, recovered through **zoom in
  · less data**, and verified the basemap returned to `on`.
- Layers browser QA confirmed the named dialog, complete control content,
  checked Street map state, close behavior, `Escape`, and focus return.
- Desktop visual QA caught and corrected an initially compressed notice layout;
  the 320×256 pass then caught and corrected its collision with the map-control
  rail. Final screenshots show readable actions with no overlap, and body
  scrolling reaches the map and timeline.
- Offline shell build: **36**; 26 entries, 25 distinct downloads, **1,974,959
  bytes**. The 10% margin allows 2,383,127 bytes, leaving **408,168 bytes** of
  headroom.

## F-series — closed findings from the 2026-08-25 audit

### P1 — closed

| ID | Confirmed finding and evidence | Remediation requirement (completed) |
|---|---|---|
| F01 | **No-Web-Locks cleanup can delete a peer's newly written usage.** `js/core.js:486-524`, `543-558`, `1108-1115`. Both stale-ledger pruning and history clearing inspect a stable `.owner` record, then delete it after checking only the global epoch. A peer can rewrite that same key with current bytes between the read and delete. Fault injection erased both a 5-byte new-month write and a 7-byte post-clear write, leaving the key absent and totals at zero. | Make fallback ledger keys immutable for the record lifetime, such as epoch/month-qualified owner keys; an extra non-atomic reread is insufficient. Add no-lock interleavings for both pruning and clearing. |
| F02 | **Opaque image-tile retransfers are permanently treated as cache hits.** `js/core.js:717`, `779-807`, `841-871`; the assumption is encoded in `tests/accounting-occurrence.test.js:125-134`. `chargedTileUrls` suppresses every later zero-size Resource Timing occurrence for a URL. Without `Timing-Allow-Origin`, zero can also be a cache-evicted network re-download. Two distinct RainViewer timings charged 90,000 bytes for the first and zero for the second. | Charge each distinct opaque occurrence conservatively unless the browser supplies affirmative cache evidence. Replace the test that equates every later hidden-size occurrence with a cache hit. |
| F03 | **A cap update can fail to persist silently and revert for peers or after reload.** `js/core.js:65-69`, `346-350`, `1059-1071`. `setCap()` ignores every `WX.store.set()` result even though the combined `dataCapState` record is authoritative. With that write forced to fail, the live tab showed 2 MB/today while storage remained 100 MB/session and no warning appeared. | Treat the combined-record write as the commit, report a persistent non-durable/error state on failure, and reconcile the live state deliberately. Test failed writes, reload, and a peer tab. |
| F04 | **Playback endlessly retries a failed paid frame and continues after the data cap.** `js/radar.js:1033-1044`, `1066-1126`, `2074-2080`, `2089-2092`; `js/ui.js:186-199`. `showFrame()` returns `false` and leaves `frameIdx` unchanged, but `playStep()` ignores the result and requests the same failed URL again. The cap handler stops polling, not playback or uncached frame loads. | Pause whenever `showFrame()` does not return `true`, stop playback on `data:cap`, and gate every uncached frame load at the cap behind an explicit retry/purchase action. Test tile failure, timeout, and cap crossing. |
| F05 | **Zoom 3 blanks every raster product while the app continues to present its captions as authoritative.** `js/mapview.js:260`, `347`, `557`, `563-568`; `js/radar.js:664`, `1038-1041`, `1343-1345`. The Leaflet map has no `minZoom`, its basemap allows 3, and broad geometry fitting can select 3, while all weather tile layers require zoom 4. Leaflet then removes their tiles without a tile-failure cycle. | Set the map and basemap minimum to 4 and clamp direct zoom and geometry fitting. Exercise composite, SITE, velocity, visible, and infrared layers at the lower bound with fidelity-level Leaflet behavior. |
| F06 | **A focused map runs both WX-SCOPE shortcuts and Leaflet keyboard navigation.** `js/mapview.js:347`; `js/ui.js:99-104`, `136-174`, `655`; bundled `vendor/leaflet.js`. Left/Right steps history and also pans 80 pixels; `+`/`-` is also handled twice. The pan can cancel the requested step, discard held frames, and trigger fresh paid view traffic. `preventDefault()` does not stop Leaflet's separate document listener. | Give keyboard ownership to one layer: disable Leaflet keyboard handling and provide the intended accessible controls, or explicitly coordinate focus/propagation. With the map focused, assert one action and an unchanged center for history keys. |
| F07 | **A manual conditions read and alert-linked automatic read can overlap, duplicate paid requests, discard the manual result, and release the button while work is still live.** `js/conditions.js:68-73`, `438-523`, `904-910`. The `auto`/`manual` suffix creates two same-location flights; the newer owner wins, while the older owner's coordinate-only `finally` re-enables the button. A manual-first/auto-second reproduction made two identical fetches, showed no manual result, and exposed an enabled button before the automatic flight settled. | Add one per-location coordinator: automatic work should join or defer to live manual work, while preserving the special case where a manual press may supersede cap-stopped automatic work. Release the button only from its current owner. Test both overlap orders and the cap exception. |
| F08 | **An accepted id-less severe alert is displayed but can never be new or notify the user.** `js/alerts.js:269-273`, `339-355`, `374-392`. Validation permits a missing `feature.id`, while newness requires a truthy ID. After a successful empty baseline, an id-less severe feature produced one visible active alert but zero `alerts:new` events and no desktop notification. | Require a valid stable ID, normalize a documented fallback such as `properties.id`, or derive a collision-resistant stable identity before validation succeeds. Add a baseline-to-id-less-severe transition test. |

### P2 — closed correctness, resilience, and accessibility findings

| ID | Confirmed finding and evidence | Remediation requirement (completed) |
|---|---|---|
| F09 | **An old A→B→A metadata resolver can overwrite the newer A cache.** `js/conditions.js:371-424`, with lifetimes advanced at `876-878`. `resolveMeta()` checks coordinates only, not `locationGeneration`, `metadataGeneration`, or caller ownership, before persisting. In the reproduced race the newer station `KNEW2` was replaced in storage by stale `KOLD2`, even though the stale UI continuation was rejected. | Pass an exact lifetime/ownership predicate through metadata resolution and check it after every await and immediately before storage, or move the cache commit into the guarded caller. Assert that an old A resolver cannot overwrite the returned-to-A mapping. |
| F10 | **Discarding a successful unread response later fabricates a network timeout.** `js/core.js:1275-1309`, `1330-1377`; live discard paths include `js/conditions.js:379-395`, `458-472`. Successful responses remain guarded until a body helper runs. A stale continuation can abandon HTTP 200 without settling the guard, so its timer later aborts and changes connection status to “timed out.” | Add an explicit guarded discard/cancel operation and call it on every stale continuation, settling abandoned successes without reporting transport failure. Extend `fetch-body-lifetime` coverage beyond unread error responses. |
| F11 | **History clearing always claims success and overwrites the cap-resumption status.** `js/core.js:1084-1124`, `1689-1694`; `js/ui.js:206-221`. With storage writes forced to fail, the status still said totals were cleared while 3 MB and `capHit` remained. On success, the generic message immediately replaced the more important “Back under the cap … polling resumed” transition. | Return and report persistence success, and preserve the authoritative cap transition; use separate status surfaces if both messages matter. Test failed storage and a successful clear that resumes pollers. |
| F12 | **Service-worker registration failure leaves a permanently disabled “preparing offline copy…” control.** `js/ui.js:315-356`, `606-630`. Reconciliation with neither registration nor controller exposes a disabled control with no retry after `register()` rejects. | Show an explicit retryable failure state or hide the unavailable control. Add rejected-registration/no-existing-worker coverage. |
| F13 | **A legacy controlling worker can make the current self-test report false failures.** Fixed query strings in `selftest.html:48-57` cannot bypass an already-running worker that ignores search strings; the bypass exists only in current `sw.js:313-315`. The same current files produced 40 failures/64 passes under an old localhost controller and 104/104 on a clean origin. | Before loading test dependencies, update the registration and wait for activation/`controllerchange`, then load unique cache-busted modules dynamically. If this cannot complete, stop with one explicit stale-controller diagnostic. Add a browser regression with a legacy controller. |
| F14 | **Offline installation accepts HTTP-200 error/login bodies as a complete shell.** `sw.js:59-61`, `164-176`, `182-206`. A fake 200 HTML portal response for `css/wx.css` was cached, marked `complete=true`, and allowed the older working cache to be removed. | Validate final URL/origin, redirect state, and expected MIME for each asset; preferably also validate build hashes or a sentinel before publication and cleanup. Test wrong MIME/body and captive-portal responses. |
| F15 | **A verified older shell is ignored when the network returns HTTP 5xx.** `sw.js:322-340` falls back only on thrown fetch failures. With a complete older cache and a network 503, navigation returned the 503 rather than cached content. | For eligible same-origin shell/navigation requests, use the verified fallback for retryable non-OK responses while retaining the live response if no cache hit exists. Test 502/503/504 navigation and assets. |
| F16 | **An automatic poll can supersede manual radar refresh and leave its button disabled permanently.** `js/radar.js:1763-1803`, `1810-1920`. The poll takes a newer `loadGen`; the stale manual `finally` then refuses to release the button, and polling never owns it. Reproduction settled both operations with current imagery but `refreshDisabled=true`. | Give the manual action separate operation/button ownership, or explicitly transfer and release ownership when another generation supersedes it. Test both overlap orders. |
| F17 | **A successful same-epoch SITE poll does not clear the prior “UNCONFIRMED” outage state.** `js/radar.js:1412-1425`, `1830-1854`. A transport failure sets `siteUnconfirmed`; a verified recovery with the already displayed epoch updates only clock skew, so the source still appears unreachable indefinitely. | On every verified success, including an unchanged epoch, clear the outage flag, restore normal caption/about text, and rerender age. Add failure→same-epoch-success coverage. |
| F18 | **Automatic GOES boundary reload failure leaves satellite permanently at “loading…”.** `js/radar.js:2257-2286`. Crossing the East/West boundary discards the current product before `openSatellite(gen)`; its rejected promise is swallowed. Reproduction left zero visible layers, a null summary, and “loading GOES-West visible…”. | Add a generation/product-guarded catch/finally path equivalent to the manual selector path, with an explicit empty/failure state and age/cost/motion reconciliation. Test boundary-crossing metadata failure. |
| F19 | **Composite schema validation accepts coercible non-numeric timestamps.** `js/radar.js:325-340`. `Number.isFinite(Number(f.time))` accepts `null`, `""`, `[]`, `true`, and numeric strings as fabricated epochs paired with otherwise valid tile paths. | Require a finite number with a plausible source-time bound, cap the frame count, and define/enforce unique monotonic ordering. Add malformed-value and ordering tests. |
| F20 | **The portrait/high-zoom layout overlaps and hides controls at a 400%-zoom equivalent.** `css/wx.css:94-115`, `835-851`; `index.html:409-428`. At a 320×256 CSS viewport, sidebar/map content painted over the timeline, body overflow was hidden, and wheel scrolling could not reach the obscured controls. | Permit vertical reflow/scrolling for short narrow viewports and remove conflicting fixed minimum heights. Add a 320×256 hit-testing and reachability test. |
| F21 | **Satellite mode is still exposed as “radar” to screen readers and in cost labels.** `index.html:145-147`, `275`, `278`, `342`, `396`, `410-421`; `js/radar.js:913`, `919-940`, `2064-2088`. In infrared mode the accessibility tree still announced radar-frame controls, history, and an “Interactive weather radar map”; visible data rows also call satellite imagery radar/scans. | Use neutral imagery/frame wording or update every relevant name from the selected product family. Assert satellite-mode accessible names and visible cost labels. |
| F22 | **The keyboard-help dialog has no accessible name.** `index.html:431-435`. Chromium exposed an unnamed `dialog`; the visible “KEYBOARD” heading was a separate node and did not label it. | Give the heading an ID and bind it with `aria-labelledby` (or an equivalent explicit name). Add an accessibility-tree assertion. |

### P3 — closed packaging and quality findings

| ID | Confirmed finding and evidence | Remediation requirement (completed) |
|---|---|---|
| F23 | **Clearing a runtime cap leaves the connection indicator saying “data cap.”** `js/ui.js:186-223`. Raising the cap cleared `capHit` but did not release the shared connection label until another network event occurred. | Remove cap ownership from the connection indicator or clear it conditionally on `data:uncap`. Test cap tighten→raise without a fetch. |
| F24 | **The verification wrapper cannot directly use the launcher's supported `py -3` fallback.** `tests/verify.ps1:1-4`, `85`; compare `run.cmd:14-17`. `-PythonPath "py -3"` is treated as one executable name, so a py-launcher-only Windows install cannot run the documented wrapper directly. | Probe `python` and then `py -3`, or represent the executable and argument list separately. Test both Windows Python layouts. |
| F25 | **`serve.py` selects the self-test CSP from the raw URL rather than the file served.** `serve.py:108-110`. `/selftest%2Ehtml` and Windows-case-insensitive `/SELFTEST.HTML` both served the self-test file with production CSP, blocking its inline runner. | Select the exception from the normalized resolved file path and test encoded and case aliases. |

## Original representative reproduction evidence

- No-lock usage cleanup: both injected races reported `keyExists=false` and
  zero today/month totals after the peer's newer write.
- Opaque retransfers: two distinct timing signatures for one tile charged
  `90000`, then `0` bytes.
- Conditions manual/automatic overlap: two fetches were live, the manual
  summary remained null, and the button was enabled before automatic work
  settled.
- Conditions A→B→A cache race: persisted station changed from `KNEW2` back to
  stale `KOLD2`.
- Alert transition: one id-less severe alert was visible, but zero new-alert
  events fired.
- Failed playback: consecutive attempts used the same failed tile URL, including
  after `capHit=true`.
- SITE recovery: the post-success summary still included `UNCONFIRMED — source
  unreachable` for the same epoch.
- Offline copy: a fake CSS response containing `<html>portal</html>` was
  published with `complete=true`; a separate 503 test returned the network 503
  instead of the verified older cache.
- Pre-remediation served self-test: a clean origin passed **104/104**; an origin controlled by an
  older worker reported **40 failed, 64 passed**, confirming F13 rather than
  current source failures.

## Verification of the F-series remediated tree (2026-08-25, historical)

- `tests/verify.ps1`: all **25 JavaScript regression files**, JavaScript/service-
  worker syntax checks, offline-shell budget checks, and Python server-hardening
  tests pass when given the bundled Node and Python runtimes.
- Clean served `selftest.html`: **105 passed — all good**.
- Clean served app smoke test: full boot with no console warnings or errors.
- Browser audit additionally covered the legacy-worker diagnostic path, a
  320×256/400%-zoom-equivalent layout with scroll, full card containment, and
  control hit-testing, plus satellite-mode accessible names.
- Offline shell build: **31**; 25 entries, 24 distinct downloads, **1,927,589
  bytes**. The 10% margin allows 2,383,127 bytes, leaving **455,538 bytes** of
  headroom.

These checks are the completion baseline for the F-series. Each remediation has
focused regression coverage, followed by the complete suite and served self-test.

## E-series — closed findings from the interrupted 2026-08-15 audit

All nine were previously reproduced deterministically, fixed, and locked down
with regressions that fail against their older code.

| ID | Severity | Finding | Fix |
|---|---|---|---|
| E01 | P1 | Overlapping cross-tab history clears erased usage recorded after the newer clear, undercounting spend and defeating the cap | `clearHistory()` re-reads `usageEpochV2` before every delete and stops pruning the moment its epoch is no longer current |
| E02 | P2 | Without Web Locks, every reload stranded one permanent `usageLedger.*` key until storage filled | The fallback key is the tab's `sessionStorage` identity; duplicate-tab collisions migrate to a private key; records outside every window are collected |
| E03 | P2 | One never-settling shell asset left the offline install pending forever with the reservation charged and the button disabled | Per-asset deadline with abort in `sw.js`; the page re-verifies with the worker instead of timing out |
| E04 | P2 | Saved-place, forecast and hourly results were completely silent to screen readers | `aria-controls` on all three buttons, a watchlist status region, and start/result/failure announcements from the click path only |
| E05 | P2 | A malformed Overpass element drew a town label at (0, 0) and counted it; a null element failed the whole batch | Coordinates must be real in-range numbers; malformed elements are skipped individually |
| E06 | P2 | An alert with empty properties rendered as a phantom warning that could never expire and was cached for six hours | `validAlertFeature` requires a non-empty string `event` |
| E07 | P3 | `trackedFetch` silently discarded a caller's `AbortSignal`, unlike `quietFetch` | The caller signal is chained into the internal controller |
| E08 | P3 | A forecast/hourly press during a station remap was absorbed with no result and no message | The discarded continuation now says the mapping changed; the flight key is deliberately unchanged, since keying on metadata generation would let a press during a remap start a second paid request |
| E09 | P1 | The basemap ignored the data cap entirely and spent on every pan/zoom without quoting a price — one accidental zoom-out could exceed a whole 5 MB cap | The basemap is bought per view: dropped on `movestart`, bought back silently when cheap, offered at a measured price when not, stopped at the cap, and removable with a low-data switch |

Prior D-series findings remain closed; see [AUDIT.md](AUDIT.md).

## Manual and environmental checks

The audits found no separate confirmed vulnerability in the reviewed injection,
URL-construction, CSP, message-channel, persistence-schema, abort, and timer
surfaces beyond the F-series. Status of the environment-dependent checks as of
2026-09-10:

- **Done: the MapLibre basemap downloads and renders in a full browser.**
  Headless Chromium 153 (not the in-app pane) fetched the OpenFreeMap style
  and z8 PBF tiles with HTTP 200 and rendered 122 features
  (`.work-backlog/environment-verification.json`,
  `live-openfreemap.png`).
- **Done: two real tabs.** Cap changes, clear/rollover and offline
  installation were exercised across real tabs and an offline reload; the
  committed test passes since J06.
- **Done: `file://` boot.** The app was ready with the map and basemap
  on and no page errors.
- **Done, as designed: live IEM.** Metadata answers, but `Date` is not
  exposed to browser script, so single-site imagery is refused (accepted
  limitation below).
- **Not applicable: operator-provided geocoder proxy.** None is configured
  here, and search stays disabled.
- **Not done: real screen-reader speech.** This includes the E04, F20–F22,
  I06 and alert announcements. The Narrator pass was blocked because Computer
  Use was not granted access to Chrome. Automated checks confirm the
  live-region structure only, not speech or queuing.
- **Not done: a full manual keyboard-only pass.** Automated scenarios cover
  focus return for Layers, the summary dialog, saved places and hourly
  detail; J03 is the known gap.
- **Not done: the participant usability walkthroughs** listed under the UX
  refinement plan. These need real users and cannot be substituted by
  scripted runs.

## Accepted residual limitations and tracked upstream checks

- **Duplicated tabs without Web Locks.** Two documents inheriting one
  `sessionStorage` identity can lose a single flush if their read and write
  genuinely interleave before takeover is detected. The separate F01 cleanup
  race is closed by immutable epoch/month-qualified ledger keys; it was not part
  of this accepted limitation.
- **Alert validation is all-or-nothing.** Requiring the event name means one
  malformed upstream feature fails the whole response rather than rendering a
  fabricated alert. F08's stable identity normalization preserves that policy.
- **A forecast/hourly press absorbed by a superseded flight is reported rather
  than retried automatically.** Retrying would spend money without a second
  authorization.
- A geocoder deployment must provide an identifying, rate-limited, cached proxy;
  the client can validate endpoint shape but not operator behavior.
- Direct IEM SITE/velocity radar is intentionally refused when browser CORS
  filtering hides the response `Date` header.
- Continue monitoring vendored Leaflet 1.9.4 for a release addressing
  GHSA-h5cx-hfj5-x8v3. The application still has no call to the affected
  `bindPopup` path.
