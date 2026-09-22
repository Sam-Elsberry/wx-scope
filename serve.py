"""Static server for WX-SCOPE.

python -m http.server sends no cache headers at all, which leaves the browser
free to heuristically cache a file for as long as it likes. That is how you end
up editing a module, reloading, and running yesterday's code — and worse, how a
service worker can bake a stale file into a new shell version.

`Cache-Control: no-cache` does not mean "don't store": it means "revalidate
before use". Files are still cached, but every launch checks, and unchanged
files come back as a ~200 byte 304 rather than a re-download. For an app that
counts its bytes that is the right trade: correctness for roughly 2 KB per cold
launch, and the service worker means it usually isn't even asked.
"""

import argparse
import hashlib
import sys
import webbrowser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from http import HTTPStatus
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# This policy is an HTTP response header rather than a meta tag. (The app
# once had to open from file://, where no header applies; #22 dropped that.)
# connect-src is the complete allowlist used by the application. Weather
# raster tiles are fetched by js/mapgl.js's protocol handler (#22), not loaded
# as <img>, so every tile host is here: RainViewer's tile host is whichever
# *.rainviewer.com its metadata names (radar.js accepts only that domain),
# and GIBS serves both the satellite freshness HEAD probe and its tiles.
# Overpass is no longer contacted at all (#19: town labels now read the
# offline Census places index, data/gazetteer-places-2024.txt, a same-origin
# path already covered by 'self'). A configured identifying geocoder proxy
# must be exposed at a same-origin path; `connect-src 'self'` permits it
# without allowing arbitrary persisted hosts to widen this policy.
CSP = (
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; "
    "style-src 'self' 'unsafe-inline'; font-src 'self'; form-action 'self'; "
    "frame-src 'none'; media-src 'none'; manifest-src 'self'; "
    "script-src 'self'; "
    "connect-src 'self' https://api.weather.gov https://api.rainviewer.com "
    "https://*.rainviewer.com "
    "https://mesonet.agron.iastate.edu https://tiles.openfreemap.org "
    "https://gibs.earthdata.nasa.gov; "
    "img-src 'self' data: blob: https:; worker-src 'self' blob:"
)
# The diagnostic's responsive-layout probe is a same-origin srcdoc frame.
# Keep this exception on the diagnostic only; production cannot embed frames.
CSP_SELFTEST = CSP.replace(
    "script-src 'self'", "script-src 'self' 'unsafe-inline'"
).replace("frame-src 'none'", "frame-src 'self'")


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".webmanifest": "application/manifest+json",
        ".js": "text/javascript",
    }

    @staticmethod
    def _etag(path):
        """Content-derived validator; mtimes are deliberately not trusted."""
        try:
            if not path.is_file():
                return None
            digest = hashlib.sha256()
            with path.open("rb") as source:
                for chunk in iter(lambda: source.read(128 * 1024), b""):
                    digest.update(chunk)
            return '"sha256-%s"' % digest.hexdigest()
        except OSError:
            return None

    @staticmethod
    def _etag_matches(header, current):
        if not header or not current:
            return False
        for candidate in header.split(","):
            candidate = candidate.strip()
            # Sliced rather than str.removeprefix, which is 3.9+. This server
            # otherwise runs on 3.7, and there the missing method raised only on
            # the first revalidating request: the launch worked and the reload
            # half-loaded with no message.
            if candidate.startswith("W/"):
                candidate = candidate[2:]
            if candidate == "*" or candidate == current:
                return True
        return False

    def send_head(self):
        # SimpleHTTPRequestHandler's inherited conditional check is based on a
        # whole-second Last-Modified timestamp. Supply a byte-derived ETag and
        # make If-None-Match authoritative, so two edits inside one timestamp
        # can never validate changed sw.js or shell assets as unchanged.
        local = Path(self.translate_path(self.path))
        if local.is_dir() and self.path.split("?", 1)[0].endswith("/"):
            for index_name in ("index.html", "index.htm"):
                candidate = local / index_name
                if candidate.is_file():
                    local = candidate
                    break
        # Remember the normalized file that this response actually resolves to.
        # Raw request spelling is not authoritative: percent-encoding and a
        # case-insensitive filesystem may name selftest.html in several ways.
        self._response_local_path = local.resolve() if local.is_file() else None
        self._response_etag = self._etag(local)
        supplied = self.headers.get("If-None-Match")
        if supplied and self._etag_matches(supplied, self._response_etag):
            self.send_response(HTTPStatus.NOT_MODIFIED)
            self.end_headers()
            return None
        if supplied and self.headers.get("If-Modified-Since"):
            del self.headers["If-Modified-Since"]
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        etag = getattr(self, "_response_etag", None)
        if etag:
            self.send_header("ETag", etag)
        # The production shell has no inline script. selftest.html deliberately
        # embeds its no-build runner, so allow inline script on that one local
        # diagnostic page without weakening index.html or any app asset.
        response_path = getattr(self, "_response_local_path", None)
        is_selftest = response_path is not None and response_path.name.casefold() == "selftest.html"
        policy = CSP_SELFTEST if is_selftest else CSP
        self.send_header("Content-Security-Policy", policy)
        super().end_headers()

    def log_message(self, fmt, *args):
        # One quiet line per request; the default logs the full request line
        # and timestamp, which drowns the port banner people actually need.
        # A malformed request may reach log_error before `path` is assigned,
        # and log_error's arguments are not shaped like the normal access log.
        sys.stderr.write("  %s %s\n" % (fmt % args, getattr(self, "path", "-")))


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Serve WX-SCOPE locally")
    parser.add_argument("port", nargs="?", type=int, default=8777)
    parser.add_argument(
        "--open-browser", action="store_true",
        help="open the app only after the listening socket has bound",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    handler = partial(Handler, directory=str(ROOT))
    # Constructing the server binds synchronously. No browser action is taken
    # until this succeeds, so an occupied port cannot open an unrelated site.
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as httpd:
        url = f"http://localhost:{args.port}"
        print(f"\n  WX-SCOPE serving {ROOT.name} on {url}")
        print("  Ctrl+C to stop.\n")
        if args.open_browser:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n  stopped.")


if __name__ == "__main__":
    main()
