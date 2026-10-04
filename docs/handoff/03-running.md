# §3. Running it, and two traps that will waste your afternoon

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

```bash
python serve.py 8777          # from inside wx-scope/, or just double-click run.cmd
```

Double-clicking `index.html` (`file://`) is no longer supported (#22): the map
is one MapLibre instance behind `js/mapgl.js` with no Leaflet fallback, and it
needs the response CSP that only `serve.py` supplies. Launch with `run.cmd` or
`python serve.py <port>`.

Use `serve.py`, **not** `python -m http.server`. It supplies
`Cache-Control: no-cache`, the production CSP, and a content-derived SHA-256
`ETag`. `If-None-Match` is authoritative, so a file changed twice within one
whole-second mtime cannot be validated as unchanged. Without revalidation you
will spend hours debugging code that is not running. This has happened.
Repeatedly. It also serves `/iem/ridge/<SITE>/<N0B|N0S>_0.json`, the
pass-through that gives single-site radar IEM's clock (#38, §6); any other
server 404s it and single-site radar is refused. That route stays stdlib-only
and 3.7-compatible like the rest of the file.

`run.cmd` does not open a browser (the user opens `http://localhost:8777`
themselves); `serve.py --open-browser` still opens one, after a successful
bind. If a crashed server is still holding the port, `free-port.cmd [port]`
force-stops whatever process is listening on it (Windows PowerShell
`Get-NetTCPConnection`/`Stop-Process`), so use it only for a leftover
WX-SCOPE server.

`serve.py` needs **Python 3.7 or newer**, and `run.cmd` checks both of its
interpreter branches against that floor. Keep it that way: 3.9-only niceties
like `str.removeprefix` cost an old laptop its reloads and say nothing about
why (§7, K09).

**Trap 1 — the service worker serves a stale shell.** It is cache-first by
design. While developing, either bump `SHELL_BUILD` in `sw.js`, or:

```js
navigator.serviceWorker.getRegistrations().then(r => r.forEach(x => x.unregister()))
   .then(() => caches.keys().then(k => Promise.all(k.map(c => caches.delete(c)))))
```

then hard-reload. If an edit "does nothing", this is why. Check what the server
is actually serving with `fetch('/js/radar.js', {cache:'no-store'}).then(r=>r.text())`
before you debug anything else. This catches CSS too, and it is easy to forget
that: a stylesheet edit that appears not to apply is this, not a specificity
problem.

**Trap 2 — pollers do not run in an embedded browser pane, and it has two
halves.** A poller tick returns early when `document.hidden` is true, and
preview panes / headless frames often report `hidden: true` permanently. Nothing
polls, and you will conclude the poller is broken. `WX.Poller` accepts an
`isHidden` test seam; use it instead of redefining a browser property that may
be non-configurable:

```js
WX.Poller(fn, { isHidden: () => false });
```

That fixes the property, **not the scheduler**. A backgrounded tab also throttles
timers hard — measured at roughly two firings a second in the preview pane, no
matter what interval was requested. So any test that counts ticks inside a fixed
wall-clock window still fails, now for a completely different reason, and the
obvious response (make the intervals bigger) makes the suite slow for everyone
without making it correct. Wait for a condition with a generous deadline instead;
`selftest.html` waits by condition with a generous deadline.

