"""Focused regressions for serve.py security headers and malformed requests."""

import http.client
import os
import socket
import sys
import tempfile
import threading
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
from http.server import ThreadingHTTPServer  # noqa: E402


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
        assert "serve.py %PORT% --open-browser" in launcher
        assert "timeout /t" not in launcher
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


if __name__ == "__main__":
    main()
