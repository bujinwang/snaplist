"""Loopback-only DayAttire staging proof. Never mount in the production API.

The issuer key and revocation set are supplied by the disposable test runner.
The database transport uses docker exec into its private, networkless container;
it is deliberately not a production connection pool or identity provider.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
import subprocess
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import UUID

from apps.api import errors
from apps.api.auth import verify_jwt

ISSUER = "dayattire-disposable-staging"
AUDIENCE = "dayattire-wardrobe"
MAX_BODY = 16_384
MAX_REV = 9_007_199_254_740_991
ITEM_PATH = re.compile(r"/wardrobe/items/([0-9a-f-]{36})")
B64 = re.compile(r"[A-Za-z0-9_-]+")


def unique(pairs: list[tuple[str, object]]) -> dict:
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("duplicate key")
        out[k] = v
    return out


def parse_json(raw: bytes) -> object:
    return json.loads(
        raw,
        object_pairs_hook=unique,
        parse_constant=lambda _: (_ for _ in ()).throw(ValueError("constant")),
    )


def canonical_uuid(value: object) -> str:
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("uuid")
    return value


def revision(value: object, minimum: int = 0) -> int:
    if type(value) is not int or not minimum <= value <= MAX_REV:
        raise ValueError("revision")
    return value


class GatewayFailure(Exception):
    def __init__(self, status: int, code: str):
        self.status, self.code = status, code
        super().__init__(code)


class SyntheticIdentity:
    """Local test issuer only. Tokens are never issued by the HTTP server."""

    def __init__(self, secret: str, revoked: set[str]):
        if len(secret) < 32:
            raise ValueError("short signing key")
        self.secret = secret
        self.revoked = revoked

    def subject(self, authorization: str | None) -> str:
        try:
            if not authorization or not authorization.startswith("Bearer "):
                raise ValueError("bearer")
            token = authorization[7:]
            if len(token) > 2048:
                raise ValueError("size")
            parts = token.split(".")
            if len(parts) != 3 or any(not B64.fullmatch(p) for p in parts):
                raise ValueError("encoding")
            decoded = []
            for p in parts:
                raw = base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))
                if base64.urlsafe_b64encode(raw).decode().rstrip("=") != p:
                    raise ValueError("noncanonical")
                decoded.append(raw)
            if parse_json(decoded[0]) != {"alg": "HS256", "typ": "JWT"}:
                raise ValueError("algorithm")
            claims = parse_json(decoded[1])
            if not isinstance(claims, dict):
                raise ValueError("claims")
            verify_jwt(token, hs256_secret=self.secret)
            if set(claims) != {"iss", "aud", "sub", "exp", "iat", "jti", "role"}:
                raise ValueError("claims")
            now = time.time()
            if (
                claims["iss"] != ISSUER
                or claims["aud"] != AUDIENCE
                or claims["role"] != "authenticated"
                or type(claims["exp"]) is not int
                or type(claims["iat"]) is not int
                or claims["iat"] > now
                or claims["exp"] <= now
                or not 0 < claims["exp"] - claims["iat"] <= 3600
            ):
                raise ValueError("claims")
            subject = canonical_uuid(claims["sub"])
            if canonical_uuid(claims["jti"]) in self.revoked:
                raise ValueError("revoked")
            return subject
        except (ValueError, TypeError, KeyError, UnicodeError, binascii.Error, errors.ApiError):
            raise GatewayFailure(401, "unauthorized") from None


def sql_json(value: object) -> str:
    # Only an ASCII base64 literal enters SQL; no user-controlled SQL or psql commands.
    raw = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    encoded = base64.b64encode(raw).decode("ascii")
    return "convert_from(decode('" + encoded + "','base64'),'UTF8')::jsonb"


class DisposablePostgres:
    """Test transport. Refuses any container except the runner's isolated container."""

    def __init__(self, endpoint: str, container: str, nonce: str):
        if not re.fullmatch(r"unix:///[^ \n]+", endpoint):
            raise ValueError("local Docker socket required")
        if not re.fullmatch(r"[0-9a-f]{64}", container) or not re.fullmatch(r"[0-9a-f]{32}", nonce):
            raise ValueError("invalid disposable identity")
        self.docker = ["docker", "--host", endpoint]
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("DOCKER_")}
        self.container = container
        info = json.loads(self._run(["inspect", container]))[0]
        host = info["HostConfig"]
        if (
            info["Config"]["Labels"].get("dayattire.disposable") != nonce
            or host["NetworkMode"] != "none"
            or host.get("PortBindings")
            or host.get("Binds")
            or info.get("Mounts")
        ):
            raise ValueError("container is not isolated")

    def _run(self, args: list[str], stdin: str | None = None) -> str:
        result = subprocess.run(
            self.docker + args,
            input=stdin,
            text=True,
            capture_output=True,
            env=self.env,
            timeout=15,
            check=False,
        )
        if result.returncode:
            match = re.search(r"ERROR:\s+([A-Z0-9]{5})", result.stderr)
            code = match.group(1) if match else ""
            status, label = {
                "P0001": (409, "revision_conflict"),
                "P0002": (404, "not_found"),
                "22023": (400, "invalid_request"),
                "28000": (401, "unauthorized"),
                "54000": (409, "capacity"),
            }.get(code, (503, "storage_unavailable"))
            raise GatewayFailure(status, label)
        return result.stdout

    def execute(self, subject: str, expression: str) -> dict:
        subject = canonical_uuid(subject)
        sql = (
            "begin;\nset local role authenticated;\n"
            "set local request.jwt.claim.sub = '" + subject + "';\n"
            "select " + expression + ";\ncommit;\n"
        )
        out = self._run(
            [
                "exec",
                "-i",
                self.container,
                "psql",
                "-X",
                "-qAt",
                "-v",
                "ON_ERROR_STOP=1",
                "-v",
                "VERBOSITY=sqlstate",
                "-h",
                "/var/run/postgresql",
                "-U",
                "snaplist_fixture_admin",
                "-d",
                "postgres",
            ],
            sql,
        )
        try:
            result = json.loads(out.strip())
            if not isinstance(result, dict):
                raise ValueError("response")
            return result
        except ValueError:
            raise GatewayFailure(503, "storage_unavailable") from None


def operation(method: str, path: str, body: object) -> str:
    def fields(*names: str) -> dict:
        if type(body) is not dict or set(body) != set(names):
            raise ValueError("fields")
        return body

    if method == "GET" and path == "/wardrobe" and body is None:
        return "wardrobe_candidate.export_owner()"
    if method == "POST" and path == "/wardrobe/items":
        b = fields("item", "wardrobeRevision")
        return (
            "wardrobe_candidate.write_item('create',null,"
            + sql_json(b["item"])
            + ","
            + str(revision(b["wardrobeRevision"]))
            + ",null)"
        )
    match = ITEM_PATH.fullmatch(path)
    if match and method in {"PUT", "DELETE"}:
        item = canonical_uuid(match.group(1))
        b = fields("wardrobeRevision", "itemRevision", *(["item"] if method == "PUT" else []))
        payload = sql_json(b["item"]) if method == "PUT" else "null"
        return (
            "wardrobe_candidate.write_item('"
            + ("update" if method == "PUT" else "delete")
            + "','"
            + item
            + "',"
            + payload
            + ","
            + str(revision(b["wardrobeRevision"]))
            + ","
            + str(revision(b["itemRevision"], 1))
            + ")"
        )
    if path == "/wardrobe/profile" and method in {"PUT", "DELETE"}:
        b = fields("profileRevision", *(["profile"] if method == "PUT" else []))
        payload = sql_json(b["profile"]) if method == "PUT" else "null"
        return (
            "wardrobe_candidate.write_profile('"
            + ("set" if method == "PUT" else "clear")
            + "',"
            + payload
            + ","
            + str(revision(b["profileRevision"]))
            + ")"
        )
    raise GatewayFailure(404, "not_found")


def make_server(identity: SyntheticIdentity, database: DisposablePostgres) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        server_version = "DayAttireDisposable/1"
        sys_version = ""

        def log_message(self, *_: object) -> None:
            pass

        def respond(self, status: int, payload: dict) -> None:
            raw = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def handle_operation(self) -> None:
            try:
                self.connection.settimeout(5)
                subject = identity.subject(self.headers.get("Authorization"))
                body = None
                if self.command != "GET":
                    size = self.headers.get("Content-Length", "")
                    if (
                        not size.isdecimal()
                        or not 0 < int(size) <= MAX_BODY
                        or self.headers.get_content_type() != "application/json"
                        or self.headers.get("Transfer-Encoding") is not None
                    ):
                        raise ValueError("body")
                    body = parse_json(self.rfile.read(int(size)))
                elif self.headers.get("Content-Length") not in (None, "0"):
                    raise ValueError("body")
                expression = operation(self.command, self.path, body)
                self.respond(200, database.execute(subject, expression))
            except GatewayFailure as exc:
                self.respond(exc.status, {"error": exc.code})
            except (ValueError, TypeError, UnicodeError, OverflowError):
                self.respond(400, {"error": "invalid_request"})
            except (OSError, subprocess.SubprocessError):
                self.respond(503, {"error": "storage_unavailable"})

        do_GET: Callable = handle_operation
        do_POST: Callable = handle_operation
        do_PUT: Callable = handle_operation
        do_DELETE: Callable = handle_operation

    return ThreadingHTTPServer(("127.0.0.1", 0), Handler)
