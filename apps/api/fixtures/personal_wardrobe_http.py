"""Private disposable synthetic HTTP harness, not authentication or an app route.

A runner must already hold an explicitly allocated PersonalWardrobeFixture and its
server-side synthetic capability. Each loopback listener is bound to exactly one
capability for its entire lifetime. Clients cannot supply a subject, capability,
database path or provider. No server starts at import or from ambient settings.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from uuid import UUID, uuid4

from .personal_wardrobe import (
    MAX_REVISION,
    FixtureCaller,
    FixtureCapacity,
    FixtureConflict,
    FixtureDenied,
    FixtureInvalid,
    FixtureNotFound,
    PersonalWardrobeFixture,
)

_MAX_BODY_BYTES = 64 * 1024
_GENERATION = "X-Fixture-Generation"
_INSTANCE = "X-Fixture-Instance"
_ITEM_PATH = re.compile(r"/wardrobe/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")


@dataclass(frozen=True, slots=True)
class FixtureEndpoint:
    """Synthetic harness address and public revision fence, never a capability."""

    base_url: str
    generation: int
    instance: str


class _RequestFailure(Exception):
    def __init__(self, status: int, code: str):
        self.status = status
        self.code = code
        super().__init__(code)


def _reject_duplicate_keys(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate fixture key.")
        result[key] = value
    return result


def _reject_constant(_: str) -> None:
    raise ValueError("Non-JSON fixture value.")


def _fields(value: object, names: tuple[str, ...]) -> dict:
    if type(value) is not dict or set(value) != set(names):
        raise _RequestFailure(400, "invalid_body")
    return value


def _revision(value: object, minimum: int = 0) -> int:
    if type(value) is not int or not minimum <= value <= MAX_REVISION:
        raise _RequestFailure(400, "invalid_revision")
    return value


@contextmanager
def serve_wardrobe_fixture(
    repo: PersonalWardrobeFixture, caller: FixtureCaller
) -> Iterator[FixtureEndpoint]:
    """Start/stop one fixed-scope ephemeral IPv4 loopback listener.

    Caller is captured server-side, never accepted by HTTP or returned. Repository
    remains open across listener close/restart until its caller closes it. Intended
    only for a synthetic runner on a trusted local host; loopback is not user auth.
    """
    if type(repo) is not PersonalWardrobeFixture or type(caller) is not FixtureCaller:
        raise FixtureInvalid("Invalid fixture server scope.")
    # Verify the minted capability before starting a listener. Every operation
    # rechecks its generation and private nonce transactionally inside the repo.
    repo.get_profile(caller)
    instance = str(uuid4())  # Public listener freshness fence, not an owner ID or secret.

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        server_version = "PersonalWardrobeFixture/1"
        sys_version = ""

        def setup(self) -> None:
            self.request.settimeout(3)
            super().setup()

        def log_message(self, *_: object) -> None:
            # Don't emit raw bodies, scopes, paths or request data.
            return

        def _respond(self, status: int, payload: dict) -> None:
            raw = json.dumps(payload, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
            self.close_connection = True
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(raw)

        def send_error(self, code: int, message=None, explain=None) -> None:
            # Protocol parser errors and unknown methods must not reflect raw input.
            self._respond(code, {"error": "invalid_http_request"})

        def _single_header(self, name: str) -> str | None:
            values = self.headers.get_all(name, [])
            if len(values) > 1:
                raise _RequestFailure(400, "invalid_header")
            return values[0] if values else None

        def _fence(self) -> None:
            # BaseHTTPRequestHandler normalizes a leading // in self.path; refuse
            # a rewritten raw request-target rather than letting it select a route.
            raw_parts = self.requestline.split()
            if len(raw_parts) != 3 or raw_parts[1] != self.path:
                raise _RequestFailure(404, "not_found")
            # Exact loopback Host (including allocated port), and never support
            # cross-origin requests/CORS. Same-origin requests may include Origin.
            host = f"127.0.0.1:{self.server.server_port}"
            if self._single_header("Host") != host:
                raise _RequestFailure(403, "invalid_host")
            origin = self._single_header("Origin")
            if origin is not None and origin != f"http://{host}":
                raise _RequestFailure(403, "invalid_origin")
            if self._single_header(_INSTANCE) != instance:
                raise _RequestFailure(403, "stale_listener")
            generation = self._single_header(_GENERATION)
            if generation is None or not re.fullmatch(r"[1-9][0-9]{0,15}", generation):
                raise _RequestFailure(403, "generation_required")
            if int(generation) != caller.generation:
                raise _RequestFailure(403, "stale_scope")
            if self._single_header("Transfer-Encoding") is not None:
                raise _RequestFailure(400, "invalid_body")

        def _body(self, *, required: bool) -> object:
            raw_length = self._single_header("Content-Length")
            if raw_length is not None and not re.fullmatch(r"[0-9]{1,8}", raw_length):
                raise _RequestFailure(400, "invalid_body")
            length = int(raw_length or "0")
            if length > _MAX_BODY_BYTES:
                raise _RequestFailure(413, "body_too_large")
            if not required:
                if length:
                    raise _RequestFailure(400, "unexpected_body")
                return None
            if length == 0:
                raise _RequestFailure(400, "invalid_body")
            if self._single_header("Content-Type") not in (
                "application/json",
                "application/json; charset=utf-8",
            ):
                raise _RequestFailure(415, "json_required")
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise _RequestFailure(400, "invalid_body")
            try:
                return json.loads(
                    raw.decode("utf-8"),
                    object_pairs_hook=_reject_duplicate_keys,
                    parse_constant=_reject_constant,
                )
            except (ValueError, RecursionError) as exc:
                raise _RequestFailure(400, "invalid_body") from exc

        def _dispatch(self) -> tuple[int, dict]:
            self._fence()
            method = self.command
            item_match = _ITEM_PATH.fullmatch(self.path)
            preview = re.fullmatch(_ITEM_PATH.pattern + r"/preview/([1-9][0-9]{0,15})", self.path)
            if preview:
                if method != "GET":
                    raise _RequestFailure(405, "method_not_allowed")
                self._body(required=False)
                revision = _revision(int(preview[2]), 1)
                png = repo.read_sample_png(
                    caller, UUID(preview[1]), expected_item_revision=revision
                )
                return 200, {
                    "id": preview[1],
                    "revision": revision,
                    "png": base64.b64encode(png).decode("ascii"),
                }
            if self.path == "/wardrobe":
                if method == "GET":
                    self._body(required=False)
                    return 200, repo.list_wardrobe(caller)
                if method == "POST":
                    body = self._body(required=True)
                    if type(body) is dict and body.get("sample") == "blue-tee":
                        data = _fields(body, ("sample", "expectedWardrobeRevision"))
                        return 201, repo.create_sample_top(
                            caller, _revision(data["expectedWardrobeRevision"])
                        )
                    data = _fields(body, ("item", "expectedWardrobeRevision"))
                    return 201, repo.create_item(
                        caller, data["item"], _revision(data["expectedWardrobeRevision"])
                    )
                raise _RequestFailure(405, "method_not_allowed")
            if item_match:
                item_id = UUID(item_match[1])
                if method == "GET":
                    self._body(required=False)
                    return 200, repo.get_item(caller, item_id)
                fields = ("expectedWardrobeRevision", "expectedItemRevision")
                if method == "PUT":
                    data = _fields(self._body(required=True), (*fields, "item"))
                    return 200, repo.update_item(
                        caller,
                        item_id,
                        data["item"],
                        expected_wardrobe_revision=_revision(data["expectedWardrobeRevision"]),
                        expected_item_revision=_revision(data["expectedItemRevision"], 1),
                    )
                if method == "DELETE":
                    data = _fields(self._body(required=True), fields)
                    return 200, repo.delete_item(
                        caller,
                        item_id,
                        expected_wardrobe_revision=_revision(data["expectedWardrobeRevision"]),
                        expected_item_revision=_revision(data["expectedItemRevision"], 1),
                    )
                raise _RequestFailure(405, "method_not_allowed")
            if self.path == "/profile":
                if method == "GET":
                    self._body(required=False)
                    return 200, repo.get_profile(caller)
                if method == "PUT":
                    data = _fields(
                        self._body(required=True), ("profile", "expectedProfileRevision")
                    )
                    return 200, repo.set_profile(
                        caller, data["profile"], _revision(data["expectedProfileRevision"])
                    )
                if method == "DELETE":
                    data = _fields(self._body(required=True), ("expectedProfileRevision",))
                    return 200, repo.clear_profile(
                        caller, _revision(data["expectedProfileRevision"])
                    )
                raise _RequestFailure(405, "method_not_allowed")
            if self.path == "/export":
                if method == "GET":
                    self._body(required=False)
                    return 200, repo.export_owner(caller)
                raise _RequestFailure(405, "method_not_allowed")
            raise _RequestFailure(404, "not_found")

        def _handle(self) -> None:
            try:
                status, data = self._dispatch()
            except _RequestFailure as exc:
                status, data = exc.status, {"error": exc.code}
            except FixtureDenied:
                status, data = 403, {"error": "stale_scope"}
            except FixtureConflict:
                status, data = 409, {"error": "revision_conflict"}
            except FixtureCapacity:
                status, data = 409, {"error": "fixture_capacity"}
            except FixtureInvalid:
                status, data = 400, {"error": "invalid_fixture_record"}
            except FixtureNotFound:
                status, data = 404, {"error": "not_found"}
            except TimeoutError:
                status, data = 408, {"error": "request_timeout"}
            except Exception:
                # A failed transport/mutation isn't retried. No exception details
                # or raw payloads leave the runner; inspect local synthetic tests.
                status, data = 500, {"error": "fixture_failure_reload"}
            try:
                self._respond(status, data)
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                # The result may have committed before transport failed. Clients
                # must reload authoritative state before deciding whether to retry.
                self.close_connection = True

        do_GET = do_POST = do_PUT = do_DELETE = _handle
        do_OPTIONS = do_PATCH = do_HEAD = _handle

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    try:
        thread.start()
        yield FixtureEndpoint(f"http://127.0.0.1:{server.server_port}", caller.generation, instance)
    finally:
        if thread.is_alive():
            server.shutdown()
            thread.join(timeout=5)
        server.server_close()
