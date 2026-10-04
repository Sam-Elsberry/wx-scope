"""Focused regressions for serve.py security headers and malformed requests."""

import http.client
import json
import os
import socket
import sys
import tempfile
import threading
import time
from functools import partial
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

# D23: tooling flags belong to the importer, not serve.py. Importing Handler
# must not parse or reject them.
original_argv = sys.argv[:]
try:
    sys.argv = ["inspector", "--probe"]
    import serve  # noqa: E402
finally:
    sys.argv = original_argv

CSP = serve.CSP
Handler = serve.Handler
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402


EXPECTED_CONNECT_HOSTS = {
    "https://api.weather.gov",
    "https://api.rainviewer.com",
    # Radar tiles are fetched (mapgl.js, #22) from the *.rainviewer.com host
    # RainViewer's metadata names, so they need connect-src, not only img-src.
    "https://*.rainviewer.com",
    "https://mesonet.agron.iastate.edu",
    "https://tiles.openfreemap.org",
    # Satellite freshness probes (HEAD) and tiles are both fetch()ed.
    "https://gibs.earthdata.nasa.gov",
    # Opt-in SPC severe outlook and storm-report files are fetch()ed.
    "https://www.spc.noaa.gov",
    # Overpass is gone (#19): town labels read the offline Census places
    # index at a same-origin path, already covered by 'self'.
}


def main():
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(Handler, directory=str(ROOT))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    try:
        conn = http.client.HTTPConnection(host, port, timeout=3)
        conn.request("GET", "/index.html")
        response = conn.getresponse()
        response.read()
        policy = response.getheader("Content-Security-Policy")
        assert response.status == 200
        assert policy == CSP
        assert "script-src 'self'" in policy
        assert "img-src 'self' data: blob: https:" in policy
        assert "worker-src 'self' blob:" in policy
        for directive in (
            "default-src 'self'", "style-src 'self' 'unsafe-inline'",
            "font-src 'self'", "form-action 'self'", "frame-src 'none'",
            "media-src 'none'", "manifest-src 'self'",
        ):
            assert directive in policy
        connect = next(
            part.strip() for part in policy.split(";")
            if part.strip().startswith("connect-src ")
        ).split()[1:]
        assert set(connect) == {"'self'", *EXPECTED_CONNECT_HOSTS}
        print("PASS HTTP responses carry the constrained CSP allowlist")

        # Documented geocoder proxy paths are same-origin and therefore pass
        # the shipped policy without adding an arbitrary external host.
        proxy_url = f"http://{host}:{port}/nominatim"
        assert "'self'" in connect
        assert proxy_url.startswith(f"http://{host}:{port}/")
        print("PASS same-origin configured geocoder proxy is permitted by CSP")

        conn.request("GET", "/selftest.html")
        selftest_response = conn.getresponse()
        selftest_response.read()
        selftest_policy = selftest_response.getheader("Content-Security-Policy")
        assert "script-src 'self' 'unsafe-inline'" in selftest_policy
        assert "frame-src 'self'" in selftest_policy
        assert selftest_policy.replace(
            "script-src 'self' 'unsafe-inline'", "script-src 'self'"
        ).replace("frame-src 'self'", "frame-src 'none'") == CSP
        print("PASS inline-script and same-origin layout-probe exceptions are scoped to selftest.html")

        # CSP follows the normalized file selected by translate_path(), not the
        # raw URL spelling. Encoded dots and Windows' case-insensitive alias
        # must therefore receive the same diagnostic policy as the canonical
        # request, without broadening ordinary app responses.
        conn.request("GET", "/selftest%2Ehtml")
        encoded = conn.getresponse()
        encoded.read()
        assert encoded.status == 200
        assert "script-src 'self' 'unsafe-inline'" in encoded.getheader(
            "Content-Security-Policy"
        )
        conn.request("GET", "/SELFTEST.HTML")
        case_alias = conn.getresponse()
        case_alias.read()
        if os.name == "nt":
            assert case_alias.status == 200
            assert "script-src 'self' 'unsafe-inline'" in case_alias.getheader(
                "Content-Security-Policy"
            )
        else:
            assert case_alias.status == 404
            assert case_alias.getheader("Content-Security-Policy") == CSP
        print("PASS self-test CSP follows encoded and filesystem-case aliases")

        # BaseHTTPRequestHandler logs this through log_error before assigning
        # `path`. The connection must receive its 400 instead of dying with an
        # AttributeError in our logger.
        def raw_exchange(request_bytes):
            # Read to EOF: send_error closes the connection, so a hang or a
            # half-written reply fails on the socket timeout instead.
            with socket.create_connection((host, port), timeout=3) as raw:
                raw.sendall(request_bytes)
                reply = b""
                while True:
                    chunk = raw.recv(4096)
                    if not chunk:
                        return reply
                    reply += chunk

        # A request line naming an HTTP version gets a real status line.
        reply = raw_exchange(b"GET / extra HTTP/1.1\r\n\r\n")
        status_line = reply.split(b"\r\n", 1)[0]
        assert status_line.startswith(b"HTTP/1.") and b" 400 " in status_line, reply[:200]
        # A line with no version is answered as HTTP/0.9 on every Python the
        # server supports: http.server writes the error body with no status
        # line or headers. That body is still the 400 refusal. (3.11 matched
        # the old status-line check only because its body happens to contain
        # "explanation: 400 - "; 3.10's says "HTTPStatus.BAD_REQUEST".)
        reply = raw_exchange(b"MALFORMED\r\n\r\n")
        if reply.startswith(b"HTTP/"):
            assert b" 400 " in reply.split(b"\r\n", 1)[0], reply[:200]
        else:
            assert b"Error code: 400" in reply, reply[:200]
        # The server must still answer the next, well-formed request.
        conn = http.client.HTTPConnection(host, port, timeout=3)
        conn.request("GET", "/index.html")
        after = conn.getresponse()
        after.read()
        conn.close()
        assert after.status == 200
        print("PASS malformed requests receive HTTP 400 without logger failure or server damage")

        # D24: main() constructs/binds the server before calling webbrowser.
        # This server already owns the port, so launch must fail without opening.
        with mock.patch.object(serve, "ThreadingHTTPServer", side_effect=OSError("occupied")), \
                mock.patch.object(serve.webbrowser, "open") as browser_open:
            try:
                serve.main([str(port), "--open-browser"])
            except OSError:
                pass
            else:
                raise AssertionError("occupied port unexpectedly bound")
            browser_open.assert_not_called()
        launcher = (ROOT / "run.cmd").read_text(encoding="utf-8")
        # run.cmd no longer opens a browser; the user opens the address.
        # serve.py still supports --open-browser (checked above).
        assert "%PY_CMD% serve.py %PORT%" in launcher
        assert "timeout /t" not in launcher
        # An unescaped ")" in an echo inside a parenthesised block ends the
        # block early: "(file://)" made the "no Python" message, pause and
        # exit run even when Python 3.11 had been found.
        depth = 0
        for number, raw in enumerate(launcher.splitlines(), 1):
            line = raw.strip()
            if depth and line.lower().startswith("echo"):
                bare = line.replace("^(", "").replace("^)", "")
                assert "(" not in bare and ")" not in bare, \
                    "run.cmd line %d: unescaped parenthesis inside a block" % number
            if line.endswith("("):
                depth += 1
            elif line == ")":
                depth -= 1
        assert depth == 0, "run.cmd has unbalanced blocks"
        print("PASS occupied-port startup cannot open a browser")
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)

    # D21: changed bytes with an identical whole-second timestamp must receive
    # 200 and a new ETag even when the client also sends stale Last-Modified.
    with tempfile.TemporaryDirectory() as tmp:
        temp_root = Path(tmp)
        asset = temp_root / "sw.js"
        asset.write_bytes(b"first-build")
        fixed = 1_800_000_000
        os.utime(asset, (fixed, fixed))
        etag_server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(Handler, directory=str(temp_root))
        )
        etag_thread = threading.Thread(target=etag_server.serve_forever, daemon=True)
        etag_thread.start()
        etag_host, etag_port = etag_server.server_address
        try:
            conn = http.client.HTTPConnection(etag_host, etag_port, timeout=3)
            conn.request("GET", "/sw.js")
            first = conn.getresponse()
            first_body = first.read()
            first_etag = first.getheader("ETag")
            last_modified = first.getheader("Last-Modified")
            assert first.status == 200 and first_body == b"first-build" and first_etag

            asset.write_bytes(b"other-build")
            os.utime(asset, (fixed, fixed))
            conn.request("GET", "/sw.js", headers={
                "If-None-Match": first_etag,
                "If-Modified-Since": last_modified,
            })
            changed = conn.getresponse()
            changed_body = changed.read()
            changed_etag = changed.getheader("ETag")
            assert changed.status == 200 and changed_body == b"other-build"
            assert changed_etag and changed_etag != first_etag

            conn.request("GET", "/sw.js", headers={"If-None-Match": changed_etag})
            unchanged = conn.getresponse()
            unchanged.read()
            assert unchanged.status == 304
            print("PASS content ETags reject same-timestamp stale validation")

            # K09: a browser revalidating a cached file sends the validator
            # back weak-prefixed, and every reload takes this path. The prefix
            # is stripped with a slice because str.removeprefix is 3.9+, so
            # cover the weak, list and wildcard spellings against a regression.
            for spelling in (
                "W/" + changed_etag,
                '"sha256-nomatch", W/' + changed_etag,
                "*",
            ):
                conn.request("GET", "/sw.js", headers={"If-None-Match": spelling})
                weak = conn.getresponse()
                weak.read()
                assert weak.status == 304, (spelling, weak.status)

            conn.request("GET", "/sw.js", headers={
                "If-None-Match": 'W/"sha256-nomatch"',
            })
            stale_weak = conn.getresponse()
            assert stale_weak.read() == b"other-build"
            assert stale_weak.status == 200
            print("PASS weak, list and wildcard If-None-Match validators are honoured")

            index = temp_root / "index.html"
            index.write_bytes(b"first-index")
            os.utime(index, (fixed, fixed))
            conn.request("GET", "/")
            first_nav = conn.getresponse()
            first_nav.read()
            nav_etag = first_nav.getheader("ETag")
            nav_modified = first_nav.getheader("Last-Modified")
            assert first_nav.status == 200 and nav_etag
            index.write_bytes(b"other-index")
            os.utime(index, (fixed, fixed))
            conn.request("GET", "/", headers={
                "If-None-Match": nav_etag,
                "If-Modified-Since": nav_modified,
            })
            changed_nav = conn.getresponse()
            changed_nav.read()
            assert changed_nav.status == 200
            assert changed_nav.getheader("ETag") != nav_etag
            print("PASS directory navigation ETag tracks its served index bytes")
        finally:
            etag_server.shutdown()
            etag_server.server_close()
            etag_thread.join(timeout=3)
    iem_pass_through()


# ---------------------------------------------------------------------------
# #38: the IEM single-site metadata pass-through. A local stand-in plays IEM,
# so nothing here ever contacts the real service.

IEM_DATE = "Wed, 23 Sep 2026 12:00:00 GMT"
IEM_BODY = json.dumps({"meta": {"valid": "2026-09-23T11:56:00Z"}}).encode()


class FakeIEM(BaseHTTPRequestHandler):
    """Answers by path; records every request it receives."""

    requests = []
    routes = {}

    def do_GET(self):
        FakeIEM.requests.append(self.path)
        status, headers, body, delay = FakeIEM.routes.get(
            self.path, (404, {"Date": IEM_DATE}, b"", 0))
        if delay:
            time.sleep(delay)
        # send_response_only: a stand-in that sends no Date must really send none.
        self.send_response_only(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


def upstream(site, code):
    return serve.IEM_RIDGE_UPSTREAM.format(site=site, code=code)


def iem_pass_through():
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeIEM)
    fake_thread = threading.Thread(target=fake.serve_forever, daemon=True)
    fake_thread.start()
    fake_host, fake_port = fake.server_address
    # A port with nothing serving on it, for the unreachable case.
    elsewhere = ThreadingHTTPServer(("127.0.0.1", 0), FakeIEM)
    elsewhere_port = elsewhere.server_address[1]

    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(ROOT)))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address

    def get(path):
        conn = http.client.HTTPConnection(host, port, timeout=10)
        conn.request("GET", path)
        response = conn.getresponse()
        body = response.read()
        conn.close()
        return response, body

    no_proxy = "127.0.0.1,localhost"
    try:
        with mock.patch.object(serve, "IEM_ORIGIN", "http://%s:%d" % (fake_host, fake_port)), \
                mock.patch.dict(os.environ, {"no_proxy": no_proxy, "NO_PROXY": no_proxy}):
            FakeIEM.routes = {
                upstream("TLX", "N0B"): (200, {"Date": IEM_DATE, "Content-Type": "application/json"},
                                          IEM_BODY, 0),
                upstream("FDR", "N0S"): (200, {"Content-Type": "application/json"}, IEM_BODY, 0),
                upstream("VNX", "N0B"): (200, {"Date": "not a date"}, IEM_BODY, 0),
                # No zone: a browser would read it as local time.
                upstream("MLB", "N0B"): (200, {"Date": "Wed, 23 Sep 2026 12:00:00 -0000"}, IEM_BODY, 0),
                # A non-GMT zone is re-emitted as the same instant in GMT.
                upstream("OAX", "N0B"): (200, {"Date": "Wed, 23 Sep 2026 07:00:00 -0500"}, IEM_BODY, 0),
                upstream("BIG", "N0B"): (200, {"Date": IEM_DATE},
                                         b'"' + b"x" * serve.IEM_MAX_BYTES + b'"', 0),
                upstream("HTM", "N0B"): (200, {"Date": IEM_DATE}, b"<html>not json</html>", 0),
                # Points back at the stand-in, so a followed redirect would be recorded.
                upstream("RDR", "N0B"): (302, {"Date": IEM_DATE, "Location":
                                               "http://%s:%d/elsewhere" % (fake_host, fake_port)}, b"", 0),
                upstream("ERR", "N0B"): (503, {"Date": IEM_DATE}, b"", 0),
            }

            # Only the exact shape is served, and a refused path never reaches IEM.
            FakeIEM.requests = []
            for bad in (
                "/iem/ridge/tlx/N0B_0.json",        # lower case
                "/iem/ridge/KTLX/N0B_0.json",       # four letters
                "/iem/ridge/TL/N0B_0.json",
                "/iem/ridge/TLX/N0Q_0.json",        # another product
                "/iem/ridge/TLX/N0B_1.json",
                "/iem/ridge/TLX/N0B_0.json?x=1",    # any query string
                "/iem/ridge/TLX/N0B_0.json/",
                "/iem/ridge/%54LX/N0B_0.json",      # percent-encoded
                "/iem/ridge/../../sw.js",
                "/iem/ridge/TLX/../../../sw.js",
                "/iem/ridge/TLX/N0B_0.json%00",
                "/iem/",
                "/iem/cache/tile.py/1.0.0/ridge::TLX-N0B-0/7/29/50.png",
            ):
                response, _ = get(bad)
                assert response.status == 404, (bad, response.status)
                assert response.getheader(serve.UPSTREAM_DATE_HEADER) is None, bad
            assert FakeIEM.requests == [], FakeIEM.requests
            print("PASS IEM pass-through serves only ridge/<AAA>/N0B|N0S_0.json and never forwards a refused path")

            FakeIEM.requests = []
            response, body = get("/iem/ridge/TLX/N0B_0.json")
            assert response.status == 200
            assert FakeIEM.requests == [upstream("TLX", "N0B")], FakeIEM.requests
            assert body == IEM_BODY
            assert response.getheader(serve.UPSTREAM_DATE_HEADER) == IEM_DATE
            # This server's own clock is never offered, not even as a plain Date.
            assert response.getheader("Date") is None
            assert response.getheader("Content-Type") == "application/json"
            assert response.getheader("Content-Length") == str(len(IEM_BODY))
            assert response.getheader("Cache-Control") == "no-store"
            assert response.getheader("X-Content-Type-Options") == "nosniff"
            assert response.getheader("Content-Security-Policy") == CSP
            print("PASS IEM pass-through forwards IEM's own Date as X-Upstream-Date and nothing of its own")

            response, _ = get("/iem/ridge/OAX/N0B_0.json")
            assert response.getheader(serve.UPSTREAM_DATE_HEADER) == IEM_DATE
            for site, code in (("FDR", "N0S"), ("VNX", "N0B"), ("MLB", "N0B")):
                response, body = get("/iem/ridge/%s/%s_0.json" % (site, code))
                assert response.status == 200 and body == IEM_BODY
                assert response.getheader(serve.UPSTREAM_DATE_HEADER) is None, site
                assert response.getheader("Date") is None, site
            print("PASS no upstream Date (or an unparseable or zoneless one) is never replaced with the local clock")

            response, _ = get("/iem/ridge/XYZ/N0B_0.json")
            assert response.status == 404
            assert response.getheader(serve.UPSTREAM_DATE_HEADER) == IEM_DATE
            response, _ = get("/iem/ridge/ERR/N0B_0.json")
            assert response.status == 503
            print("PASS IEM statuses pass through (404 stays 404, with IEM's clock)")

            for site, why in (("BIG", "size cap"), ("HTM", "non-JSON body")):
                response, body = get("/iem/ridge/%s/N0B_0.json" % site)
                assert response.status == 502, (why, response.status)
                assert body == b"", why
                assert response.getheader(serve.UPSTREAM_DATE_HEADER) is None, why
            print("PASS an oversized or non-JSON IEM body is refused, not relayed")

            FakeIEM.requests = []
            response, _ = get("/iem/ridge/RDR/N0B_0.json")
            assert response.status == 502, response.status
            assert FakeIEM.requests == [upstream("RDR", "N0B")], FakeIEM.requests
            print("PASS an IEM redirect is refused, never followed off the host")

            FakeIEM.routes[upstream("SLO", "N0B")] = (200, {"Date": IEM_DATE}, IEM_BODY, 2)
            with mock.patch.object(serve, "IEM_TIMEOUT_S", 0.5):
                started = time.monotonic()
                response, _ = get("/iem/ridge/SLO/N0B_0.json")
                assert response.status == 504, response.status
                assert time.monotonic() - started < 1.9
            assert serve.IEM_TIMEOUT_S == 10
            print("PASS a slow IEM answer times out as 504")

        # Nothing listening at all is a gateway failure, not an answer about a site.
        with mock.patch.object(serve, "IEM_ORIGIN", "http://127.0.0.1:%d" % elsewhere_port), \
                mock.patch.dict(os.environ, {"no_proxy": no_proxy, "NO_PROXY": no_proxy}):
            elsewhere.server_close()
            response, _ = get("/iem/ridge/TLX/N0B_0.json")
            assert response.status in (502, 504), response.status
            assert response.getheader(serve.UPSTREAM_DATE_HEADER) is None
        print("PASS an unreachable IEM is a 502/504 with no clock")

        assert serve.IEM_ORIGIN == "https://mesonet.agron.iastate.edu"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
        fake.shutdown()
        fake.server_close()
        fake_thread.join(timeout=3)


if __name__ == "__main__":
    main()
