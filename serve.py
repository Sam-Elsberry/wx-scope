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
import datetime
import email.utils
import hashlib
import http.client
import json
import re
import socket
import sys
import urllib.error
import urllib.request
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
# www.spc.noaa.gov serves the opt-in SPC outlook and storm-report files
# (js/spc.js), both plain fetch()es through the core fetch wrapper.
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
    "https://gibs.earthdata.nasa.gov https://www.spc.noaa.gov; "
    "img-src 'self' data: blob: https:; worker-src 'self' blob:"
)
# The diagnostic's responsive-layout probe is a same-origin srcdoc frame.
# Keep this exception on the diagnostic only; production cannot embed frames.
CSP_SELFTEST = CSP.replace(
    "script-src 'self'", "script-src 'self' 'unsafe-inline'"
).replace("frame-src 'none'", "frame-src 'self'")


# IEM single-site metadata pass-through (#38).
#
# IEM's ridge/<SITE>/<CODE>_0.json sends `Date` and `Access-Control-Allow-
# Origin: *` but no `Access-Control-Expose-Headers`, so browser JavaScript
# cannot read its clock, and radar.js must refuse a single-site scan it cannot
# age against the source (invariant 5.2a). This one route fetches that ~150 B
# file and copies IEM's own `Date` into a same-origin header the page can read.
# It is deliberately the whole of the proxy: one host, two products, a
# three-letter site, a small body, no redirects. Tiles stay direct.
#
# Never substitute this server's clock: it is the laptop's clock, which is what
# the refusal exists to avoid. With no usable upstream Date the header is left
# out, and the response carries no `Date` of its own either.
IEM_ORIGIN = "https://mesonet.agron.iastate.edu"
IEM_ROUTE_PREFIX = "/iem/"
IEM_RIDGE_ROUTE = re.compile(r"/iem/ridge/([A-Z]{3})/(N0B|N0S)_0\.json")
IEM_RIDGE_UPSTREAM = "/data/gis/images/4326/ridge/{site}/{code}_0.json"
IEM_TIMEOUT_S = 10
IEM_MAX_BYTES = 16 * 1024
UPSTREAM_DATE_HEADER = "X-Upstream-Date"


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    """Every redirect is refused, so none can leave the IEM host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # urllib then raises the 3xx as an HTTPError


class UpstreamFailure(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status


def _upstream_date(value):
    """IEM's Date as a canonical HTTP date, or None if it is not a usable one.

    Re-emitted rather than copied, so nothing but a well-formed GMT date can
    reach the page. A date with no zone is refused: the browser would read it
    as local time and fold this laptop's time zone into the source clock.
    """
    if not value:
        return None
    try:
        parsed = email.utils.parsedate_to_datetime(value.strip())
    except (TypeError, ValueError, IndexError):
        # 3.7-3.9 raise TypeError on garbage; 3.10+ raise ValueError.
        return None
    if parsed is None or parsed.tzinfo is None:
        return None
    return email.utils.format_datetime(parsed.astimezone(datetime.timezone.utc), usegmt=True)


def fetch_iem_ridge(site, code):
    """Fetch one IEM ridge metadata file: (status, upstream Date or None, body).

    Raises UpstreamFailure for anything that is not an answer from IEM itself:
    transport errors, timeouts, redirects, oversized or non-JSON bodies.
    """
    url = IEM_ORIGIN + IEM_RIDGE_UPSTREAM.format(site=site, code=code)
    request = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "WX-SCOPE serve.py (single-site radar clock pass-through)",
    })
    opener = urllib.request.build_opener(_RefuseRedirects)
    try:
        response = opener.open(request, timeout=IEM_TIMEOUT_S)
    except urllib.error.HTTPError as error:
        response = error  # a real status from IEM (or a refused redirect)
    except socket.timeout:
        raise UpstreamFailure(HTTPStatus.GATEWAY_TIMEOUT, "IEM timed out")
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as error:
        # Before 3.10 a connect timeout arrives wrapped in URLError.
        if isinstance(getattr(error, "reason", None), socket.timeout):
            raise UpstreamFailure(HTTPStatus.GATEWAY_TIMEOUT, "IEM timed out")
        raise UpstreamFailure(HTTPStatus.BAD_GATEWAY, "IEM unreachable: %s" % error)
    try:
        status = response.getcode()
        if status is None or 300 <= status < 400:
            raise UpstreamFailure(HTTPStatus.BAD_GATEWAY, "IEM redirected; not followed")
        date = _upstream_date(response.headers.get("Date"))
        if status != HTTPStatus.OK:
            return status, date, b""
        try:
            body = response.read(IEM_MAX_BYTES + 1)
        except socket.timeout:
            raise UpstreamFailure(HTTPStatus.GATEWAY_TIMEOUT, "IEM timed out")
        except (http.client.HTTPException, OSError) as error:
            raise UpstreamFailure(HTTPStatus.BAD_GATEWAY, "IEM body failed: %s" % error)
        if len(body) > IEM_MAX_BYTES:
            raise UpstreamFailure(HTTPStatus.BAD_GATEWAY, "IEM body over the size cap")
        try:
            json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise UpstreamFailure(HTTPStatus.BAD_GATEWAY, "IEM body is not JSON")
        return status, date, body
    finally:
        response.close()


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

    def do_GET(self):
        self._no_store = False
        if self.path.startswith(IEM_ROUTE_PREFIX):
            self._serve_iem()
            return
        super().do_GET()

    def do_HEAD(self):
        self._no_store = False
        super().do_HEAD()

    def _serve_iem(self):
        # Matched against the raw request path: no percent-decoding, no query
        # string, nothing but the exact shape. Anything else is a plain 404.
        self._response_etag = None
        self._response_local_path = None
        match = IEM_RIDGE_ROUTE.fullmatch(self.path)
        if not match:
            self.send_error(HTTPStatus.NOT_FOUND, "Not an IEM pass-through path")
            return
        try:
            status, date, body = fetch_iem_ridge(match.group(1), match.group(2))
        except UpstreamFailure as failure:
            status, date, body = failure.status, None, b""
            self.log_error("IEM pass-through: %s", failure)
        # send_response() would stamp this server's own Date on the reply, and
        # this server's clock is the one thing the route must never offer.
        self.log_request(status)
        self.send_response_only(status)
        self.send_header("Server", self.version_string())
        if date:
            self.send_header(UPSTREAM_DATE_HEADER, date)
        self.send_header("Content-Type", "application/json" if body else "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self._no_store = True
        self.end_headers()
        if body:
            self.wfile.write(body)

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
        # A forwarded clock is only true at the moment it was fetched; a
        # cached copy would hand the page an old one.
        self.send_header("Cache-Control", "no-store" if getattr(self, "_no_store", False) else "no-cache")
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
