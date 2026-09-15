# WX-SCOPE

A desktop PWA showing NWS alerts, radar, forecasts and GOES satellite imagery. It
is built around one constraint: **the user pays for every byte.** Plain browser
scripts, no build step. `README.md` is the user guide; `docs/handoff/` explains
how to change the app without breaking it.

## Ground rules (full reasoning: docs/handoff/02-ground-rules.md)

- **No build step, framework, bundler or CDN.** Plain `<script defer>` files in
  dependency order, each an IIFE on `window.WX`. Vendored libs live in `vendor/`.
- **No ES modules.** The app must open by double-clicking `index.html`
  (`file://`), and browsers refuse `type="module"` there.
- **`file://` keeps weather features even without the vector basemap.**
- **Desktop only.** No phone layout.
- **Nothing spends data without the user asking.** Every fetch needs a visible
  trigger, a cost estimate shown first, and a DATA-panel row.
- **Docs are part of the change.** Update what you touched; see
  `docs/handoff/11-updating-docs.md`.

## Traps (details: docs/handoff/03-running.md)

- Serve with `python serve.py 8777`, never `python -m http.server`.
- **Any edit to `index.html`, `css/`, `js/` or the shell file list** needs a
  `SHELL_BUILD` bump in `sw.js` and the matching `EXPECTED_SHELL_BUILD` in
  `selftest.html` (a test enforces they agree). Without it the service worker serves stale code and the edit "does
  nothing".
- Pollers don't tick in the embedded preview pane (`document.hidden`). Use the
  `WX.Poller(fn, { isHidden: () => false })` seam and wait on conditions, not
  tick counts.

## Tests (details: docs/handoff/08-testing.md)

`npm test` is the one command, on the laptop and in the cloud alike. It runs
`tests/run-all.js`, which syntax-checks the app scripts and then runs every
Node test plus `tests/server-hardening.test.py` under an auto-detected
Python 3.

If `node` isn't on PATH in your shell, call npm by full path instead:

```powershell
& 'C:\Program Files\nodejs\npm.cmd' test
```

`tests\verify.ps1` still works as a thin Windows wrapper (same `-NodePath` /
`-PythonPath` / `-PythonArgs` params as before) and additionally runs the
PowerShell-only `verify-python-runtime.test.ps1`. Do not append `2>&1` to it:
the Python server test logs to stderr, and PowerShell 5.1 turns a passing run
into exit code 255.

Browser suites (`tests/ux-browser.test.js`, `tests/accounting-browser.test.js`)
need `serve.py` running and are not in `npm test`/`verify.ps1`. Run
`python serve.py 8781`, then `npm run test:browser`. They need `playwright`
installed (`npm install`) and either a local Chrome/Edge, `WX_BROWSER_BIN`, or
Playwright's own downloaded Chromium (`npx playwright install chromium`);
laptop only — a cloud session generally can't reach weather/tile providers or
Playwright's browser-download host unless that domain is explicitly allowed.
None of the suites contacts upstream providers; don't add live traffic
without the owner's OK.

## Where to read (read only what the task touches)

| Task touches | Read |
|---|---|
| Async code, freshness/age, cost figures, cap, offline shell, map gestures | `docs/handoff/05-invariants.md` (§5.1–5.10) |
| Any upstream feed, byte accounting, clocks | `docs/handoff/06-data-sources.md` |
| Module boundaries, boot order, events | `docs/handoff/04-architecture.md` |
| A bug fix (regression check, then add a row) | `docs/handoff/07-fixed-bugs.md` |
| `localStorage` keys / cache shapes | `docs/handoff/09-state-on-disk.md` |

`§N` references in code and issues map to `docs/handoff/NN-*.md`. Don't read
`docs/archive/` (old audit and fix logs, ~230 KB) unless an issue points there.
`js/radar.js` (133 KB) and `js/core.js` (92 KB) are large: grep for the function
you need rather than reading them whole.

## Cloud vs laptop: which issues this session may take

Check where you are running first: cloud sessions have `CLAUDE_CODE_REMOTE=true`
(`echo $CLAUDE_CODE_REMOTE`); on the owner's Windows laptop it is unset.

| Label | Cloud session | Laptop session |
|---|---|---|
| `cloud-ok` | Work it. | Work it. |
| `needs-laptop` | **Don't start it.** Tell the owner it needs the laptop and why (the reason is in the label description and the issue body). | Work it. |
| `needs-decision` | Don't start either place. Summarise the options and ask the owner. | Same. |
| No `cloud-ok`/`needs-laptop` label | Classify it first with the rule below, add the label (`gh issue edit N --add-label ...`), and say which you chose. | Same. |

**Rule:** `needs-laptop` if the work needs any of these. Otherwise `cloud-ok`.
- live provider traffic (weather APIs, tiles, Overpass, Nominatim, census.gov and similar), which the cloud network blocks;
- measuring real byte sizes;
- judging how something looks;
- a real browser, screen reader or `file://` check;
- running Windows-only files (`run.cmd`, `.ps1`).

If a `cloud-ok` issue turns out to need the laptop partway through, stop.
Commit and push what is done on the branch, comment on the issue with what is
left and why, and swap the label to `needs-laptop`. Doing only the code-only
part of a `needs-laptop` issue in the cloud is fine when the owner explicitly
asks for it.

## Issue workflow (GitHub)

- **Find work:** `gh issue list` (add `--label P2`, `--label data-cost`, …).
  **Read one:** `gh issue view <N>`. Don't dump every issue body.
- **Branch per issue:** `git switch -c <N>-short-slug` from an up-to-date `main`.
- **Commit** with a message that references the issue. The final commit or the PR
  body says `Fixes #<N>` so merging closes it.
- **Before calling it done:** `verify.ps1` passes, `SHELL_BUILD` is bumped if
  shell files changed, and docs are updated per §11.
- **New bugs or ideas go in `gh issue create`** with labels (`bug` + `P1`/`P2`/`P3`,
  or `enhancement`, `data-cost`, `dependencies`, `tooling`, `needs-decision`,
  `manual-check`, `roadmap`), plus `cloud-ok` or `needs-laptop`. Never start a
  new markdown tracker.
- In PowerShell 5.1, don't pass text containing double quotes as a `gh`
  argument; it gets split. Use `--body-file`, or `gh api ... --input file.json`.
- Commit, push or open PRs only when the owner asks.
