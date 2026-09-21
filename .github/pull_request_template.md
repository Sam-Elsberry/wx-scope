Fixes #

## What changed

<!-- One or two sentences on the behaviour, not the diff. -->

## Data cost

<!-- Does this change what the app fetches, or how much? If yes: the measured
     size (measure it, don't guess — §6), the visible trigger, the cost estimate
     shown first, and the DATA-panel row. If no: "No new fetches." -->

## Checks

- [ ] `npm test` passes
- [ ] `SHELL_BUILD` in `sw.js` and `EXPECTED_SHELL_BUILD` in `selftest.html` bumped together, or no shell file (`index.html`, `css/`, `js/`, icons) changed
- [ ] Docs updated per `docs/handoff/11-updating-docs.md` (§6 for feeds, §7 for a fixed bug, §9 for storage keys, README for user-visible behaviour)
- [ ] Still works from `file://` (weather features intact without the vector basemap)

## Screenshots

<!-- Visual changes only: before/after, captured with serve.py. Delete otherwise. -->

## Left for the owner

<!-- Anything that needs a person in front of the machine: Windows-only files
     (run.cmd, .ps1), a screen reader, real users, a live-provider check, or a
     judgement by eye. List it explicitly and add the manual-check label.
     Never report these as verified. Delete the section if there are none. -->
