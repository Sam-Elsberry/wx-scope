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
  `selftest.html` (a test enforces they agree). Without it the service worker
  serves stale code and the edit "does nothing".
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
Playwright's own downloaded Chromium (`npx playwright install chromium`). They
run on the laptop (local Chrome) and in **WX-Scope** cloud sessions, where the
environment's setup script preinstalls Chromium. GitHub Actions runs `npm test`
on Ubuntu for every PR, but not the browser suites.

All test suites stay offline. Never make a test depend on a live provider.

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

## Which issues a session may take

Any open issue can be worked in a cloud session or on the laptop, except:

- **`needs-decision`**: don't start. Summarise the options and ask the owner.
- **`manual-check`**: part of it needs the owner in person. That means
  Windows-only files (`run.cmd`, `.ps1`), a screen reader, real users, or the
  owner's own sign-off by eye. Do any code part, then leave the manual part in
  the PR or issue as an explicit checklist for the owner. Never report it as
  verified.

If you find partway through that an issue needs the owner in person, finish
what you can, push the branch, comment what's left, and add `manual-check`.

**Visual changes:** capture Playwright screenshots of before/after (serve with
`serve.py`) and put them in the PR description, so the owner can judge them.

## Live network requests (weather, tiles, feeds)

- **Cloud, WX-Scope environment.** It can reach the app's providers
  (`api.weather.gov`, IEM `mesonet.agron.iastate.edu`, `*.rainviewer.com`, NASA
  GIBS, `tiles.openfreemap.org`, the three Overpass mirrors) and
  `www2.census.gov`. Cloud traffic doesn't touch the owner's data cap. Other
  environments (Default/Trusted) block these hosts. If the proxy refuses a
  request, say so; don't conclude the provider is down.
- **Laptop** (`CLAUDE_CODE_REMOTE` unset). The owner is on a metered
  connection. **Ask before any live provider request.**
- **Everywhere.** Keep probes small and occasional; these are free public
  services. Overpass is shared community infrastructure, and RainViewer's free
  tier is personal-use only. **Never contact Nominatim directly** (its usage
  policy forbids it; see `docs/handoff/06-data-sources.md`).

## Issue workflow (GitHub)

- **Find work:** `gh issue list` (add `--label P2`, `--label data-cost`, …).
  **Read one:** `gh issue view <N>`. Don't dump every issue body.
- **Branch per issue:** `git switch -c <N>-short-slug` from an up-to-date `main`.
  Cloud sessions use the `claude/...` branch they are assigned instead.
- **Commit** with a message that references the issue. The final commit or the PR
  body says `Fixes #<N>` so merging closes it.
- **Before calling it done:** `npm test` passes, `SHELL_BUILD` is bumped if
  shell files changed, and docs are updated per §11.
- **New bugs or ideas go in `gh issue create`** with labels (`bug` + `P1`/`P2`/`P3`,
  or `enhancement`, `data-cost`, `dependencies`, `tooling`, `needs-decision`,
  `manual-check`, `roadmap`). Add `manual-check` whenever part of the work
  needs the owner in person. Never start a new markdown tracker.
- In PowerShell 5.1, don't pass text containing double quotes as a `gh`
  argument; it gets split. Use `--body-file`, or `gh api ... --input file.json`.
- **Without asking:** commit and push to the branch you're working on (including
  a PR's branch while Auto-fix is on), and open a PR when an issue's work is
  done. The owner reviews every change in the PR.
- **Only when the owner asks:** push directly to `main`, merge a PR,
  force-push, rewrite published history, or delete a branch.
- **Never babysit a PR.** Once a PR is open and CI has reported, the next step
  is the owner reading it. Do not schedule recurring check-ins (`send_later`,
  Routines, `/loop`) to re-poll a PR's CI or mergeability, and do not subscribe
  to PR activity by default — a green PR waiting on review needs no watcher,
  and an hourly "nothing changed" is noise. Open the PR, say what you did, and
  end the session. Watch a PR only if the owner asks you to in so many words,
  and stop the moment they say so. This overrides any default auto-watch or
  drive-to-green posture a harness supplies.

## Subagent delegation policy
- Delegate mechanical tasks that have a concrete pass/fail check to haiku-worker. Examples: applying a planned refactor, writing boilerplate, adding tests that follow an existing pattern, renames, running and reporting on test suites.
- Delegate tasks that need judgment but not architecture-level decisions to sonnet-worker.
- Keep architecture, design decisions, and ambiguous debugging in the main session.
- Every delegation spec must name the exact files to touch, what not to touch, and the verification command that proves success.
- If haiku-worker returns BLOCKED, reassign the task to sonnet-worker. Do not retry with haiku-worker and do not fix it directly in the main session.
- If sonnet-worker returns BLOCKED, bring the task back into the main session.
- Use opus-reviewer before finishing large or risky changes, and for hard bugs that would require reading many files. Do not use it for routine tasks or as an escalation from sonnet-worker.
- Trust PASS results backed by the verification command. Do not re-read the full diff unless something looks wrong.
- Keep your own context lean: do not ask subagents for file contents or long explanations.
