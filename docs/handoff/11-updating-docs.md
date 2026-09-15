# §11. Before you call it done — updating these docs

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

This project has no CI, no types, and a test suite that deliberately covers only
what can be checked without a network. What stops the same bug being written
twice are these docs. Treat them as part of the change, not as paperwork after
it, and be specific: "handled edge cases" helps nobody, while "IEM answers
unknown sites with a transparent tile, not a 404" saves a day.

Work down this table. Most changes touch two or three rows, not all of them.

| If you changed… | Update |
| --- | --- |
| Anything that fetches | §2's spending rule in practice: a visible trigger, a cost estimate, a DATA-panel row. Add the measured size to §6 and the README's data-source table — **measure it, don't guess**; the forecast button was wrong by 5x for exactly that reason. |
| Module boundaries or load order | The §4 table, and the note about `location.initUI()` running first. |
| Anything using `WX.on` / `WX.emit` | The §4 events table. An event whose payload meaning is subtle (`alerts` carries only unexpired features) needs that spelled out. |
| Added a JS file | §4 table, the `<script>` order in `index.html`, `SHELL` in `sw.js`, and `JS_FILES` in `selftest.html`. |
| Built a DOM id at run time | `DYNAMIC_IDS` in `selftest.html` — a regex cannot see it, so the scrape will pass while the app throws. |
| A `localStorage` key | The §9 table. If it is the per-location grid-point cache, bump `META_VERSION` too, or every place already visited keeps the old shape forever. If the value gates anything that spends, read it through `WX.store.bool`/`pick`/`int` (§5.7a) — never by truthiness. |
| Anything in the `SHELL` list, or a shell file's size | `SHELL_BUILD` in `sw.js`, and re-run `tests/shell-budget.test.js`: it prints the measured total and the remaining headroom under `OFFLINE_SHELL_BYTES`. If the margin is gone, raise the constant *and* the figure the offline button quotes together. |
| How an age is derived | §5.2a. Freshness goes through the module's source-clock reconciliation, rejects implausibly future timestamps, and says "unverified" when no source clock was available. A bare `Date.now()` age is a bug now, not a shortcut. |
| Added a radar product | §5.2 (wire it into `renderAge`), its legend and caption, the product table at the top of `radar.js`, and the README's product list. |
| Discovered feed behaviour | §6. **Including negative results.** "There is no archive at this endpoint, here is the probe that proves it" is worth more than most positive findings, because otherwise the next person re-derives it from scratch — as the `N0S_1` entry now prevents. |
| Fixed a real bug | One row in §7: symptom, then cause. Keep it to the line that would have stopped you writing it. Close the GitHub issue from the commit or PR with `Fixes #N`. |
| Found a new bug or idea | A GitHub issue (`gh issue create`), with a priority label (`P1`–`P3`) for bugs. Never a new markdown tracker. |
| Learned an ordering or lifetime rule the hard way | §5. If you needed a fourth race-guard mechanism, say why the three existing ones didn't fit. |
| Ruled something out | §10's "deliberately not done", with the reason. Otherwise it comes back as a good idea every six months. |
| A shell file (markup, CSS, JS, icons) | `SHELL_BUILD` in `sw.js`. Forget this and your change appears not to exist — see Trap 1. |
| Behaviour a user sees | `README.md` as well. The two files have different jobs: README is what it does, these docs are why it is built that way. |

Two habits worth keeping, both of which paid off in this codebase already:

- **Probe upstream before you build on it.** A `curl` against the live feed costs
  a minute and has twice now overturned an assumption that would otherwise have
  become a feature — most recently a velocity loop that no endpoint can serve.
- **Write down what surprised you, while it is still surprising.** By the time
  you have worked around something it feels obvious, and that is precisely when
  it stops getting written down.

