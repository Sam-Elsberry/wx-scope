# WX-SCOPE — handoff docs

For whoever (or whatever) picks this up next. The root `README.md` explains what
the app is and how to use it; these docs are about how to change it without
breaking it.

Read the section your change touches — not all of them. Read §5 before touching
`js/radar.js`. **And when you are done, update what you touched.** You are the
next editor's only source for what you just learned. §11 is a checklist of what
goes stale with what.

Section numbers (`§5.10`, `§6`, …) are used throughout the code comments,
tests and issues; they map to files as follows:

| § | File | Read when |
|---|---|---|
| 1 | [01-what-it-is.md](01-what-it-is.md) | First time only |
| 2 | [02-ground-rules.md](02-ground-rules.md) | Any architectural change; anything that fetches |
| 3 | [03-running.md](03-running.md) | An edit "does nothing"; pollers "don't run" |
| 4 | [04-architecture.md](04-architecture.md) | Module boundaries, load/boot order, `WX.on`/`WX.emit` events |
| 5 | [05-invariants.md](05-invariants.md) | Any logic change — async state, freshness, costs, cap, offline shell, gestures (5.1–5.10) |
| 6 | [06-data-sources.md](06-data-sources.md) | Anything touching an upstream feed, byte accounting or clocks |
| 7 | [07-fixed-bugs.md](07-fixed-bugs.md) | Before fixing a bug (is it a regression?) and after (add a row) |
| 8 | [08-testing.md](08-testing.md) | Writing or running tests |
| 9 | [09-state-on-disk.md](09-state-on-disk.md) | Any `localStorage` key or cache shape |
| 10 | [10-roadmap.md](10-roadmap.md) | Ruling something out; standing owner decisions |
| 11 | [11-updating-docs.md](11-updating-docs.md) | Before calling any change done |

Open work is in GitHub issues (`gh issue list`). History is in
[`../archive/`](../archive/) — read it only when an issue points there.
