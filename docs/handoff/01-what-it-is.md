# §1. What it is, in one paragraph

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

A desktop web app that shows NWS weather alerts and radar, built around one
constraint: **the user is paying for every byte.** Nothing fetches without being
asked, the app states what an action will cost before you take it, and it keeps
running totals against an optional cap. It is a PWA (installable, offline
shell) written as plain browser scripts with no build step. Leaflet 1.9.4,
MapLibre GL 5.24.0 and the Leaflet-MapLibre binding 0.1.3 are vendored with
their BSD-2-Clause, BSD-3-Clause and ISC licences; there is no package manager.

