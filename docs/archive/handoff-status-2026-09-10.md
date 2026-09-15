# §12. Status checkpoint — 2026-09-10

*Archived from HANDOFF.md §12. Superseded: open work now lives in GitHub issues.*

Every confirmed finding in [FIXLIST.md](FIXLIST.md) is fixed, with regression
coverage: H01–H05, I01–I06 and J01–J10. The Q01–Q20 usability work is
delivered: the "weather not checked" card, header Change location, settings
disclosures, the layer status strip, free Show/Hide of loaded forecasts, the
summary dialog, saved-place nicknames/Undo/replacement, Latest
available/History, and consistent loading/failure/Retry/Details feedback. The
shell build is 38.

`tests/audit-2026-09-05.probe.js` no longer reproduces faults. It is the
desired-behaviour entry point for I01–I06 and runs inside `verify.ps1`.

What automation cannot close:
- real screen-reader speech (live-region structure is tested, speech and
  queuing are not);
- the participant usability walkthroughs listed in FIXLIST;
- rechecking the `file://` basemap in browsers other than Chromium.

Keep FIXLIST as the place new findings are recorded and dispositioned.
