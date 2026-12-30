"""Real same-origin static runner + fixed-scope local relay integration tests."""

from __future__ import annotations

import base64
import json
from http.client import HTTPConnection
from urllib.parse import urlsplit
from uuid import UUID

from apps.api.fixtures.personal_wardrobe import PersonalWardrobeFixture
from apps.api.fixtures.personal_wardrobe_browser import (
    PREFIX,
    VIEW_EPOCH_HEADER,
    serve_browser_fixture,
)


def request(endpoint, method, path, body=None, headers=None):
    target = urlsplit(endpoint.base_url)
    request_headers = {"Host": target.netloc, VIEW_EPOCH_HEADER: endpoint.epoch}
    if body is not None:
        body = json.dumps(body).encode()
        request_headers["Content-Type"] = "application/json"
    for k, v in (headers or {}).items():
        if v is None:
            request_headers.pop(k, None)
        else:
            request_headers[k] = v
    conn = HTTPConnection("127.0.0.1", target.port, timeout=8)
    try:
        conn.request(method, path, body=body, headers=request_headers)
        response = conn.getresponse()
        raw = response.read()
        assert response.getheader("Access-Control-Allow-Origin") is None
        assert response.getheader("Cache-Control") == "no-store"
        if response.getheader("Content-Type") == "application/json; charset=utf-8":
            assert response.getheader(VIEW_EPOCH_HEADER) == endpoint.epoch
            assert response.getheader("X-Fixture-Generation") is None
            assert response.getheader("X-Fixture-Instance") is None
            return response.status, json.loads(raw)
        return response.status, raw
    finally:
        conn.close()


def item():
    return {
        "name": "Synthetic blue top",
        "category": "top",
        "color": "blue",
        "warmth": 1,
        "styles": ["casual"],
        "occasions": ["work"],
        "available": True,
    }


def static_root(tmp_path):
    root = tmp_path / "generated-test-build"
    root.mkdir()
    (root / "index.html").write_text("<html>Fictional wardrobe proof</html>")
    (root / "bundle.js").write_text("/* Synthetic generated test */")
    return root


def test_relay_actual_http_static_and_two_owner_crud_restore(tmp_path):
    root = static_root(tmp_path)
    with PersonalWardrobeFixture.create(tmp_path) as repo:
        a, b = repo.create_owner(), repo.create_owner()
        with (
            serve_browser_fixture(repo, a, root) as ep_a,
            serve_browser_fixture(repo, b, root) as ep_b,
        ):
            assert ep_a.epoch != ep_b.epoch and ep_a.base_url != ep_b.base_url
            assert request(ep_a, "GET", "/") == (200, b"<html>Fictional wardrobe proof</html>")
            assert request(ep_a, "GET", "/bundle.js") == (200, b"/* Synthetic generated test */")
            assert request(ep_a, "GET", PREFIX + "/wardrobe") == (
                200,
                {"wardrobeRevision": 0, "items": []},
            )
            status, created = request(
                ep_a,
                "POST",
                PREFIX + "/wardrobe",
                {
                    "item": item(),
                    "expectedWardrobeRevision": 0,
                },
            )
            assert status == 201
            item_id = created["item"]["id"]
            assert request(ep_b, "GET", PREFIX + "/wardrobe/" + item_id) == (
                404,
                {"error": "not_found"},
            )
            assert request(ep_b, "GET", PREFIX + "/wardrobe") == (
                200,
                {"wardrobeRevision": 0, "items": []},
            )
            assert request(ep_a, "GET", PREFIX + "/wardrobe") == (
                200,
                {"wardrobeRevision": 1, "items": [created["item"]]},
            )
            assert request(
                ep_a,
                "POST",
                PREFIX + "/wardrobe",
                {
                    "item": item(),
                    "expectedWardrobeRevision": 0,
                },
            ) == (409, {"error": "revision_conflict"})
        with serve_browser_fixture(repo, a, root) as restarted:
            assert request(
                restarted,
                "GET",
                PREFIX + "/wardrobe",
                headers={
                    VIEW_EPOCH_HEADER: ep_a.epoch,
                },
            ) == (403, {"error": "stale_listener"})
            assert request(restarted, "GET", PREFIX + "/wardrobe") == (
                200,
                {"wardrobeRevision": 1, "items": [created["item"]]},
            )
            assert request(
                restarted,
                "DELETE",
                PREFIX + "/wardrobe/" + item_id,
                {
                    "expectedWardrobeRevision": 1,
                    "expectedItemRevision": 1,
                },
            ) == (200, {"wardrobeRevision": 2, "deleted": {"id": item_id, "revision": 2}})
            assert request(restarted, "GET", PREFIX + "/export")[1] == {
                "fixtureOnly": True,
                "wardrobeRevision": 2,
                "items": [],
                "tombstones": [{"id": item_id, "revision": 2}],
                "profileRevision": 0,
                "profile": None,
            }


def test_relay_only_exact_origin_epoch_routes_and_files_no_traversal(tmp_path):
    root = static_root(tmp_path)
    private = tmp_path / "private-synthetic.txt"
    private.write_text("Never serve outside selected generated build.")
    (root / "private-link.txt").symlink_to(private)
    with PersonalWardrobeFixture.create(tmp_path) as repo:
        a = repo.create_owner()
        with serve_browser_fixture(repo, a, root) as ep:
            path = PREFIX + "/wardrobe"
            payload = {"item": item(), "expectedWardrobeRevision": 0}
            for headers, expected in [
                ({"Host": "example.invalid"}, (403, "invalid_host")),
                ({"Origin": "https://example.invalid"}, (403, "invalid_origin")),
                ({VIEW_EPOCH_HEADER: None}, (403, "stale_listener")),
                ({"X-Fixture-Generation": "1"}, (400, "invalid_header")),
                ({"X-Fixture-Instance": "injected"}, (400, "invalid_header")),
            ]:
                assert request(ep, "POST", path, payload, headers) == (
                    expected[0],
                    {"error": expected[1]},
                )
            for bad in [
                "/" + path,
                PREFIX + "//wardrobe",
                path + "?owner=x",
                PREFIX + "/other",
                "/wardrobe",
                "/%2e%2e/private-synthetic.txt",
                "/private-link.txt",
                "/missing",
                "/.hidden",
            ]:
                assert request(ep, "GET", bad) == (404, {"error": "not_found"}), bad
            assert request(ep, "POST", "/" + path, payload) == (404, {"error": "not_found"})
            assert request(ep, "OPTIONS", path) == (405, {"error": "method_not_allowed"})
            assert request(ep, "GET", path, headers={"Origin": ep.base_url}) == (
                200,
                {"wardrobeRevision": 0, "items": []},
            )
            repo.rotate_session(a)
            assert request(ep, "GET", path) == (403, {"error": "stale_scope"})


def test_sample_creation_through_scoped_relay(tmp_path):
    root = static_root(tmp_path)
    with PersonalWardrobeFixture.create(tmp_path) as repo:
        owner = repo.create_owner()
        path = PREFIX + "/wardrobe"
        body = {"sample": "blue-tee", "expectedWardrobeRevision": 0}
        with serve_browser_fixture(repo, owner, root) as ep:
            for extra in ({"owner": "other"}, {"item": item()}, {"sample": "unknown"}):
                assert request(ep, "POST", path, {**body, **extra}) == (
                    400,
                    {"error": "invalid_body"},
                )
            assert request(ep, "POST", path, body, {VIEW_EPOCH_HEADER: "old"})[0] == 403
            status, receipt = request(ep, "POST", path, body)
            assert status == 201
            key = receipt["item"]["id"]
            expected = {**item(), "name": "Generated blue tee", "id": key, "revision": 1}
            assert receipt == {"wardrobeRevision": 1, "item": expected}
            assert repo.read_sample_png(owner, UUID(key), expected_item_revision=1).startswith(
                b"\x89PNG"
            )
            assert request(ep, "POST", path, body) == (409, {"error": "revision_conflict"})
            assert request(ep, "GET", path) == (200, {"wardrobeRevision": 1, "items": [expected]})


def test_private_preview_requires_current_owner_session_and_revision(tmp_path):
    root = static_root(tmp_path)
    with PersonalWardrobeFixture.create(tmp_path) as repo:
        owner, other = repo.create_owner(), repo.create_owner()
        key = repo.create_sample_top(owner, 0)["item"]["id"]
        path = PREFIX + "/wardrobe/" + key + "/preview/"
        png = repo.read_sample_png(owner, UUID(key), expected_item_revision=1)
        with (
            serve_browser_fixture(repo, owner, root) as ep,
            serve_browser_fixture(repo, other, root) as foreign,
        ):
            assert request(ep, "GET", path + "1") == (
                200,
                {"id": key, "revision": 1, "png": base64.b64encode(png).decode("ascii")},
            )
            assert request(foreign, "GET", path + "1") == (404, {"error": "not_found"})
            assert request(ep, "GET", path + "1", headers={VIEW_EPOCH_HEADER: "old"})[0] == 403
            assert request(ep, "GET", path + "2")[0] == 409
            assert request(ep, "GET", path + "01")[0] == 404
            assert request(ep, "POST", path + "1", {})[0] == 405
            current = repo.rotate_session(owner)
            assert request(ep, "GET", path + "1")[0] == 403
        with serve_browser_fixture(repo, current, root) as ep:
            assert request(ep, "GET", path + "1")[0] == 200
            repo.update_item(
                current, UUID(key), item(), expected_wardrobe_revision=1, expected_item_revision=1
            )
            for revision in ("1", "2"):
                assert request(ep, "GET", path + revision) == (404, {"error": "not_found"})
