"""Explicit test-only static build + same-origin relay for synthetic wardrobe HTTP.

A runner selects its disposable repo, synthetic caller, and generated static
root. Browser sees only a public view epoch; the fixed backend listener
instance/generation headers and server-side caller stay inside the runner.
No app/router import, environment configuration or non-loopback network.
"""

from __future__ import annotations

import json
import mimetypes
import re
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from .personal_wardrobe import FixtureCaller, FixtureInvalid, PersonalWardrobeFixture
from .personal_wardrobe_http import serve_wardrobe_fixture

PREFIX = "/__wardrobe_fixture"
VIEW_EPOCH_HEADER = "X-Fixture-View-Epoch"
_MAX_REQUEST = 64 * 1024
_MAX_RELAY_RESPONSE = 16 * 1024 * 1024  # Synthetic browser proof, not bulk export.
_ITEM = re.compile(r"/wardrobe/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


@dataclass(frozen=True, slots=True)
class BrowserFixtureEndpoint:
    base_url: str
    epoch: str


@contextmanager
def serve_browser_fixture(
    repo: PersonalWardrobeFixture, caller: FixtureCaller, static_root: Path
) -> Iterator[BrowserFixtureEndpoint]:
    """Serve only an explicit local generated test build and fixed synthetic routes."""
    if (
        not isinstance(static_root, Path)
        or not static_root.is_absolute()
        or not static_root.is_dir()
    ):
        raise FixtureInvalid("Explicit generated fixture static directory required.")
    root = static_root.resolve(strict=True)
    if not (root / "index.html").is_file() or (root / "index.html").is_symlink():
        raise FixtureInvalid("Fixture static root lacks index.html.")
    epoch = str(uuid4())

    with serve_wardrobe_fixture(repo, caller) as backend:
        target = urlsplit(backend.base_url)

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"
            server_version = "WardrobeBrowserFixture/1"
            sys_version = ""

            def setup(self) -> None:
                self.request.settimeout(3)
                super().setup()

            def log_message(self, *_: object) -> None:
                return

            def _headers(self, status: int, size: int, media_type: str, *, api=False) -> None:
                self.close_connection = True
                self.send_response(status)
                self.send_header("Content-Type", media_type)
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Connection", "close")
                if api:
                    self.send_header(VIEW_EPOCH_HEADER, epoch)
                self.end_headers()

            def _error(self, status: int, code: str) -> None:
                raw = json.dumps({"error": code}, separators=(",", ":")).encode()
                self._headers(status, len(raw), "application/json; charset=utf-8", api=True)
                if self.command != "HEAD":
                    self.wfile.write(raw)

            def send_error(self, code, message=None, explain=None) -> None:
                self._error(code, "invalid_http_request")

            def _header(self, key: str) -> str | None:
                values = self.headers.get_all(key, [])
                if len(values) > 1:
                    raise ValueError("Ambiguous fixture header.")
                return values[0] if values else None

            def _body(self, *, write: bool) -> bytes | None:
                if self._header("Transfer-Encoding") is not None:
                    self._error(400, "invalid_body")
                    raise _Responded
                length = self._header("Content-Length") or "0"
                if not re.fullmatch(r"[0-9]{1,8}", length):
                    self._error(400, "invalid_body")
                    raise _Responded
                size = int(length)
                if size > _MAX_REQUEST:
                    self._error(413, "body_too_large")
                    raise _Responded
                if not write:
                    if size:
                        self._error(400, "unexpected_body")
                        raise _Responded
                    return None
                if self._header("Content-Type") != "application/json":
                    self._error(415, "json_required")
                    raise _Responded
                raw = self.rfile.read(size)
                if not size or len(raw) != size:
                    self._error(400, "invalid_body")
                    raise _Responded
                return raw

            def _relay(self) -> None:
                path = self.path[len(PREFIX) :]
                method = self.command
                methods = (
                    ("GET", "POST")
                    if path == "/wardrobe"
                    else ("GET", "PUT", "DELETE")
                    if _ITEM.fullmatch(path) or path == "/profile"
                    else ("GET",)
                    if path == "/export"
                    or re.fullmatch(_ITEM.pattern + r"/preview/[1-9][0-9]{0,15}", path)
                    else ()
                )
                if not methods:
                    return self._error(404, "not_found")
                if method not in methods:
                    return self._error(405, "method_not_allowed")
                if self._header(VIEW_EPOCH_HEADER) != epoch:
                    return self._error(403, "stale_listener")
                if (
                    self._header("X-Fixture-Generation") is not None
                    or self._header("X-Fixture-Instance") is not None
                ):
                    return self._error(400, "invalid_header")
                body = self._body(write=method != "GET")
                # No ambient proxy, redirects, DNS discovery or caller-controlled URL.
                conn = HTTPConnection("127.0.0.1", target.port, timeout=8)
                try:
                    headers = {
                        "Host": target.netloc,
                        "X-Fixture-Generation": str(backend.generation),
                        "X-Fixture-Instance": backend.instance,
                    }
                    if body is not None:
                        headers["Content-Type"] = "application/json"
                    conn.request(method, path, body=body, headers=headers)
                    response = conn.getresponse()
                    if response.getheader("Content-Type") != "application/json; charset=utf-8":
                        return self._error(502, "fixture_failure_reload")
                    size = response.getheader("Content-Length")
                    if not size or not size.isdigit() or int(size) > _MAX_RELAY_RESPONSE:
                        return self._error(502, "fixture_failure_reload")
                    raw = response.read(int(size) + 1)
                    if len(raw) != int(size):
                        return self._error(502, "fixture_failure_reload")
                    self._headers(
                        response.status, len(raw), "application/json; charset=utf-8", api=True
                    )
                    self.wfile.write(raw)
                finally:
                    conn.close()

            def _static(self) -> None:
                if self.command not in ("GET", "HEAD"):
                    return self._error(405, "method_not_allowed")
                self._body(write=False)
                if self.path == "/":
                    path = root / "index.html"
                else:
                    # Static assets may need percent-decoded names, never traversal,
                    # alternate filesystem roots, directory listing or symlink escape.
                    try:
                        decoded = unquote(self.path, errors="strict")
                    except UnicodeError:
                        return self._error(404, "not_found")
                    parts = decoded[1:].split("/")
                    if not decoded.startswith("/") or any(
                        p in ("", ".", "..")
                        or p.startswith(".")
                        or chr(92) in p
                        or "\x00" in p
                        or "?" in p
                        or "#" in p
                        for p in parts
                    ):
                        return self._error(404, "not_found")
                    path = root.joinpath(*parts)
                try:
                    if not path.resolve(strict=True).is_relative_to(root) or not path.is_file():
                        return self._error(404, "not_found")
                    # Even symlinks inside the selected static root are not served.
                    if any(
                        p.is_symlink()
                        for p in (path, *path.parents)
                        if p != root and p.is_relative_to(root)
                    ):
                        return self._error(404, "not_found")
                    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
                    file = path.open("rb")
                except OSError:
                    return self._error(404, "not_found")
                with file:
                    self._headers(200, path.stat().st_size, media_type)
                    if self.command != "HEAD":
                        try:
                            shutil.copyfileobj(file, self.wfile)
                        except OSError:
                            # A partial file response is never retried.
                            self.close_connection = True

            def _handle(self) -> None:
                try:
                    parts = self.requestline.split()
                    if (
                        len(parts) != 3
                        or parts[1] != self.path
                        or "?" in self.path
                        or "#" in self.path
                    ):
                        return self._error(404, "not_found")
                    host = f"127.0.0.1:{self.server.server_port}"
                    if self._header("Host") != host:
                        return self._error(403, "invalid_host")
                    origin = self._header("Origin")
                    if origin is not None and origin != f"http://{host}":
                        return self._error(403, "invalid_origin")
                    if self.path.startswith(PREFIX + "/") or self.path == PREFIX:
                        self._relay()
                    else:
                        self._static()
                except _Responded:
                    return
                except ValueError:
                    self._error(400, "invalid_header")
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True
                except Exception:
                    self._error(502, "fixture_failure_reload")

            do_GET = do_POST = do_PUT = do_DELETE = _handle
            do_OPTIONS = do_HEAD = do_PATCH = _handle

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        try:
            thread.start()
            yield BrowserFixtureEndpoint(f"http://127.0.0.1:{server.server_port}", epoch)
        finally:
            if thread.is_alive():
                server.shutdown()
                thread.join(timeout=5)
            server.server_close()


class _Responded(Exception):
    """A terminal request framing failure already sent its response."""
