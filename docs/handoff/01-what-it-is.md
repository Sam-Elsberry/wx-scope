# §1. What it is, in one paragraph

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

A desktop web app that shows NWS weather alerts and radar, built around one
constraint: **the user is paying for every byte.** Nothing fetches without being
asked, the app states what an action will cost before you take it, and it keeps
running totals against an optional cap. It is a PWA (installable, offline
shell) written as plain browser scripts with no build step, launched with
`run.cmd`/`serve.py` (double-click `file://` is unsupported, #22). MapLibre GL
5.24.0 is vendored with its BSD-3-Clause licence; there is no package manager.
The map is one MapLibre instance behind `js/mapgl.js`, a Leaflet-shaped
adapter — Leaflet and the Leaflet-MapLibre binding it used to sit beside were
removed in #22.

