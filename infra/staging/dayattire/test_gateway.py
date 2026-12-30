"""End-to-end synthetic HTTP → verified token → restricted Postgres role."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from http.client import HTTPConnection
from threading import Thread
from uuid import uuid4

import pytest

from infra.staging.dayattire.gateway import (
    AUDIENCE,
    ISSUER,
    DisposablePostgres,
    SyntheticIdentity,
    make_server,
)

pytestmark = pytest.mark.skipif(
    not os.environ.get("DAYATTIRE_DISPOSABLE_CONTAINER"),
    reason="run infra/staging/dayattire/verify.sh to create an isolated database",
)


def token(secret, subject, **overrides):
    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": subject,
        "role": "authenticated",
        "iat": now - 1,
        "exp": now + 300,
        "jti": str(uuid4()),
        **overrides,
    }

    def encode(data):
        return (
            base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":")).encode())
            .decode()
            .rstrip("=")
        )

    signing = encode({"alg": "HS256", "typ": "JWT"}) + "." + encode(claims)
    signature = base64.urlsafe_b64encode(
        hmac.new(secret.encode(), signing.encode(), hashlib.sha256).digest()
    )
    return signing + "." + signature.decode().rstrip("="), claims["jti"]


@pytest.fixture
def gateway():
    db = DisposablePostgres(
        os.environ["DAYATTIRE_DOCKER_ENDPOINT"],
        os.environ["DAYATTIRE_DISPOSABLE_CONTAINER"],
        os.environ["DAYATTIRE_DISPOSABLE_NONCE"],
    )
    secret = secrets.token_hex(32)
    revoked = set()
    server = make_server(SyntheticIdentity(secret, revoked), db)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1], secret, revoked
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def request(port, method, path, bearer=None, body=None, raw=None):
    headers = {}
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    if body is not None or raw is not None:
        headers["Content-Type"] = "application/json"
        raw = raw if raw is not None else json.dumps(body).encode()
    conn = HTTPConnection("127.0.0.1", port, timeout=20)
    try:
        conn.request(method, path, body=raw, headers=headers)
        response = conn.getresponse()
        assert response.getheader("Cache-Control") == "no-store"
        return response.status, json.loads(response.read())
    finally:
        conn.close()


def test_authentication_fails_closed(gateway):
    port, secret, revoked = gateway
    subject = str(uuid4())
    good, jti = token(secret, subject)
    expired, _ = token(secret, subject, exp=int(time.time()) - 10)
    wrong_aud, _ = token(secret, subject, aud="seller")
    wrong_issuer, _ = token(secret, subject, iss="other")
    wrong_role, _ = token(secret, subject, role="service_role")
    forged, _ = token(secrets.token_hex(32), subject)
    for bearer in (None, expired, wrong_aud, wrong_issuer, wrong_role, forged, good + "x"):
        assert request(port, "GET", "/wardrobe", bearer) == (401, {"error": "unauthorized"})
    assert request(port, "GET", "/wardrobe", good)[0] == 200
    revoked.add(jti)
    assert request(port, "GET", "/wardrobe", good) == (401, {"error": "unauthorized"})


def test_private_lifecycle_and_owner_isolation(gateway):
    port, secret, _ = gateway
    alice, _ = token(secret, str(uuid4()))
    bob, _ = token(secret, str(uuid4()))
    item = {
        "name": "Synthetic blue tee",
        "category": "top",
        "color": "blue",
        "warmth": 1,
        "styles": ["casual"],
        "occasions": ["work"],
        "available": True,
    }
    status, created = request(
        port, "POST", "/wardrobe/items", alice, {"item": item, "wardrobeRevision": 0}
    )
    assert status == 200
    item_id = created["item"]["id"]
    assert created["wardrobeRevision"] == 1
    assert request(port, "GET", "/wardrobe", bob)[1]["items"] == []
    mutation = {"wardrobeRevision": 1, "itemRevision": 1, "item": {**item, "color": "navy"}}
    path = "/wardrobe/items/" + item_id
    assert request(port, "PUT", path, bob, mutation) == (404, {"error": "not_found"})
    # An item revision newer than its aggregate is malformed, not a stale write.
    assert request(port, "PUT", path, alice, {**mutation, "wardrobeRevision": 0}) == (
        400,
        {"error": "invalid_request"},
    )
    assert request(port, "PUT", path, alice, mutation)[1]["item"]["revision"] == 2
    assert request(port, "PUT", path, alice, mutation) == (409, {"error": "revision_conflict"})
    assert (
        request(port, "DELETE", path, alice, {"wardrobeRevision": 2, "itemRevision": 2})[0] == 200
    )
    snapshot = request(port, "GET", "/wardrobe", alice)[1]
    assert snapshot["items"] == [] and snapshot["tombstones"] == [{"id": item_id, "revision": 3}]
    assert request(port, "PUT", path, alice, mutation)[0] == 404


def test_profile_and_strict_input(gateway):
    port, secret, _ = gateway
    alice, _ = token(secret, str(uuid4()))
    profile = {
        "preferredColors": ["blue"],
        "preferredStyles": ["casual"],
        "avoidColors": [],
        "budgetCad": 120,
    }
    assert (
        request(
            port, "PUT", "/wardrobe/profile", alice, {"profile": profile, "profileRevision": 0}
        )[1]["profileRevision"]
        == 1
    )
    assert (
        request(
            port, "PUT", "/wardrobe/profile", alice, {"profile": profile, "profileRevision": 0}
        )[0]
        == 409
    )
    assert request(port, "DELETE", "/wardrobe/profile", alice, {"profileRevision": 1})[0] == 200
    assert (
        request(
            port,
            "PUT",
            "/wardrobe/profile",
            alice,
            raw=b'{"profileRevision":0,"profileRevision":1,"profile":{}}',
        )[0]
        == 400
    )
    assert (
        request(
            port,
            "PUT",
            "/wardrobe/profile",
            alice,
            {"profile": profile, "profileRevision": 2, "owner": str(uuid4())},
        )[0]
        == 400
    )
    assert request(port, "GET", "/wardrobe?owner=other", alice)[0] == 404
