"""Real loopback HTTP integration of synthetic owner scopes, no app or ambient DB."""

from __future__ import annotations

import json
from http.client import HTTPConnection
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import pytest

from apps.api.fixtures.personal_wardrobe import (
    FixtureDenied,
    FixtureNotFound,
    PersonalWardrobeFixture,
)
from apps.api.fixtures.personal_wardrobe_http import FixtureEndpoint, serve_wardrobe_fixture


def shirt(name="Synthetic shirt"):
    return {
        "name": name,
        "category": "top",
        "color": "blue",
        "warmth": 1,
        "styles": ["casual"],
        "occasions": ["work"],
        "available": True,
    }


def profile(budget=40):
    return {
        "preferredColors": ["blue"],
        "preferredStyles": ["casual"],
        "avoidColors": [],
        "budgetCad": budget,
    }


@pytest.fixture
def repo(tmp_path):
    with PersonalWardrobeFixture.create(tmp_path) as repository:
        yield repository
    assert not repository.fixture_path.parent.exists()


def request(endpoint: FixtureEndpoint, method, path, data=None, *, headers=None, raw=None):
    url = urlsplit(endpoint.base_url)
    assert url.hostname == "127.0.0.1"
    host = url.netloc
    actual_headers = {
        "Host": host,
        "X-Fixture-Generation": str(endpoint.generation),
        "X-Fixture-Instance": endpoint.instance,
    }
    if data is not None:
        raw = json.dumps(data).encode()
    if raw is not None:
        actual_headers["Content-Type"] = "application/json"
    for k, v in (headers or {}).items():
        if v is None:
            actual_headers.pop(k, None)
        else:
            actual_headers[k] = v
    with_connection = HTTPConnection(url.hostname, url.port, timeout=8)
    try:
        with_connection.request(method, path, body=raw, headers=actual_headers)
        response = with_connection.getresponse()
        body = response.read()
        assert response.getheader("Content-Type") == "application/json; charset=utf-8"
        assert response.getheader("Cache-Control") == "no-store"
        assert response.getheader("Access-Control-Allow-Origin") is None
        return response.status, json.loads(body)
    finally:
        with_connection.close()


def create(ep, item=None, revision=0):
    return request(
        ep,
        "POST",
        "/wardrobe",
        {
            "item": item or shirt(),
            "expectedWardrobeRevision": revision,
        },
    )


def test_http_create_update_delete_export_and_profile_two_owner_isolation(repo):
    a, b = repo.create_owner(), repo.create_owner()
    with serve_wardrobe_fixture(repo, a) as ep_a, serve_wardrobe_fixture(repo, b) as ep_b:
        assert ep_a.base_url != ep_b.base_url and ep_a.instance != ep_b.instance
        assert request(ep_a, "GET", "/wardrobe") == (200, {"wardrobeRevision": 0, "items": []})
        status, result = create(ep_a)
        assert status == 201
        item = result["item"]
        assert result == {
            "wardrobeRevision": 1,
            "item": {**shirt(), "id": item["id"], "revision": 1},
        }
        status, result = create(ep_b, shirt("Synthetic other"))
        assert status == 201
        item_b = result["item"]
        path = "/wardrobe/" + item["id"]
        assert request(ep_a, "GET", path) == (200, item)
        assert request(ep_b, "GET", path) == (404, {"error": "not_found"})
        assert request(ep_a, "GET", "/wardrobe/" + item_b["id"]) == (404, {"error": "not_found"})
        change = {
            "item": shirt("Synthetic renamed"),
            "expectedWardrobeRevision": 1,
            "expectedItemRevision": 1,
        }
        delete = {"expectedWardrobeRevision": 1, "expectedItemRevision": 1}
        assert request(ep_b, "PUT", path, change) == (404, {"error": "not_found"})
        assert request(ep_b, "DELETE", path, delete) == (404, {"error": "not_found"})
        assert request(ep_a, "PUT", path, change) == (
            200,
            {
                "wardrobeRevision": 2,
                "item": {**change["item"], "id": item["id"], "revision": 2},
            },
        )
        assert request(ep_a, "PUT", path, change) == (409, {"error": "revision_conflict"})
        assert create(ep_a, revision=1) == (409, {"error": "revision_conflict"})
        assert request(ep_a, "DELETE", path, delete) == (409, {"error": "revision_conflict"})
        assert request(ep_a, "DELETE", path, {**delete, "expectedWardrobeRevision": 2}) == (
            409,
            {"error": "revision_conflict"},
        )
        assert request(
            ep_a,
            "DELETE",
            path,
            {
                "expectedWardrobeRevision": 2,
                "expectedItemRevision": 2,
            },
        ) == (200, {"wardrobeRevision": 3, "deleted": {"id": item["id"], "revision": 3}})
        assert request(ep_a, "GET", path) == (404, {"error": "not_found"})
        assert request(ep_a, "GET", "/wardrobe/" + str(uuid4())) == (404, {"error": "not_found"})
        assert request(ep_a, "PUT", path, change) == (404, {"error": "not_found"})
        assert request(ep_a, "DELETE", path, delete) == (404, {"error": "not_found"})
        assert request(ep_a, "GET", "/profile") == (200, {"profileRevision": 0, "profile": None})
        assert request(
            ep_a, "PUT", "/profile", {"profile": profile(), "expectedProfileRevision": 0}
        ) == (
            200,
            {"profileRevision": 1, "profile": profile()},
        )
        assert request(
            ep_a, "PUT", "/profile", {"profile": profile(15), "expectedProfileRevision": 0}
        ) == (
            409,
            {"error": "revision_conflict"},
        )
        assert request(ep_b, "GET", "/profile") == (200, {"profileRevision": 0, "profile": None})
        assert request(ep_a, "GET", "/export") == (
            200,
            {
                "fixtureOnly": True,
                "wardrobeRevision": 3,
                "items": [],
                "tombstones": [{"id": item["id"], "revision": 3}],
                "profileRevision": 1,
                "profile": profile(),
            },
        )
        assert request(ep_a, "DELETE", "/profile", {"expectedProfileRevision": 1}) == (
            200,
            {"profileRevision": 2, "profile": None},
        )
        assert request(ep_a, "DELETE", "/profile", {"expectedProfileRevision": 1}) == (
            409,
            {"error": "revision_conflict"},
        )
        assert request(ep_b, "GET", "/export") == (
            200,
            {
                "fixtureOnly": True,
                "wardrobeRevision": 1,
                "items": [item_b],
                "tombstones": [],
                "profileRevision": 0,
                "profile": None,
            },
        )
        status, exported = request(ep_a, "GET", "/export")
        assert status == 200
        for private in (a.nonce, b.nonce, str(a.owner_id), str(b.owner_id), item_b["id"]):
            assert private not in json.dumps(exported)


def test_generation_and_listener_fences_restart_retains_same_disposable_db(repo):
    a = repo.create_owner()
    with serve_wardrobe_fixture(repo, a) as old:
        status, created = create(old)
        assert status == 201
        new = repo.rotate_session(a)
        # Even the correct old listener+generation headers do not bypass repo revocation.
        for method, path, data in [
            ("GET", "/wardrobe", None),
            ("GET", "/export", None),
            ("POST", "/wardrobe", {"item": shirt(), "expectedWardrobeRevision": 1}),
        ]:
            assert request(old, method, path, data) == (403, {"error": "stale_scope"})
        assert request(
            old, "GET", "/wardrobe", headers={"X-Fixture-Generation": str(new.generation)}
        ) == (
            403,
            {"error": "stale_scope"},
        )
    with pytest.raises(FixtureDenied):
        with serve_wardrobe_fixture(repo, a):
            pytest.fail("Old minted capability must not start a listener")
    with serve_wardrobe_fixture(repo, new) as restarted:
        assert restarted.generation == new.generation
        assert restarted.instance != old.instance
        assert request(
            restarted, "GET", "/wardrobe", headers={"X-Fixture-Instance": old.instance}
        ) == (
            403,
            {"error": "stale_listener"},
        )
        assert request(
            restarted, "GET", "/wardrobe", headers={"X-Fixture-Generation": str(old.generation)}
        ) == (
            403,
            {"error": "stale_scope"},
        )
        assert request(restarted, "GET", "/wardrobe") == (
            200,
            {"wardrobeRevision": 1, "items": [created["item"]]},
        )
    # Restart with same generation still requires new public listener instance.
    with serve_wardrobe_fixture(repo, new) as restarted_again:
        assert request(
            restarted_again, "GET", "/wardrobe", headers={"X-Fixture-Instance": restarted.instance}
        ) == (
            403,
            {"error": "stale_listener"},
        )
        assert request(restarted_again, "GET", "/wardrobe")[1]["items"] == [created["item"]]
    assert repo.fixture_path.exists()


def test_http_strict_request_scope_and_json_rejections_leave_state_unchanged(repo):
    a, b = repo.create_owner(), repo.create_owner()
    with serve_wardrobe_fixture(repo, a) as ep, serve_wardrobe_fixture(repo, b) as other:
        for headers, error in [
            ({"Host": "example.invalid"}, "invalid_host"),
            ({"Origin": "https://example.invalid"}, "invalid_origin"),
            ({"Origin": other.base_url}, "invalid_origin"),
            ({"X-Fixture-Instance": None}, "stale_listener"),
            ({"X-Fixture-Generation": None}, "generation_required"),
            ({"X-Fixture-Generation": "01"}, "generation_required"),
            ({"X-Fixture-Generation": "2"}, "stale_scope"),
        ]:
            assert request(ep, "GET", "/wardrobe", headers=headers) == (403, {"error": error})
        assert request(ep, "GET", "/wardrobe?owner_id=" + str(b.owner_id)) == (
            404,
            {"error": "not_found"},
        )
        assert request(ep, "POST", "/export", {}) == (405, {"error": "method_not_allowed"})
        assert request(ep, "OPTIONS", "/wardrobe") == (405, {"error": "method_not_allowed"})
        assert request(ep, "GET", "/wardrobe", {}) == (400, {"error": "unexpected_body"})
        assert request(ep, "POST", "/wardrobe", {}, headers={"Content-Type": "text/plain"}) == (
            415,
            {"error": "json_required"},
        )
        assert request(ep, "POST", "/wardrobe", raw=b"x" * (64 * 1024 + 1)) == (
            413,
            {"error": "body_too_large"},
        )
        for raw in (
            b"{}",
            b"[]",
            b'{"item":{},"item":{}}',
            b'{"expectedWardrobeRevision":NaN}',
            b"\xff",
        ):
            assert request(ep, "POST", "/wardrobe", raw=raw) == (400, {"error": "invalid_body"})
        for revision in (True, "0", -1, 1.5, 2**53):
            assert create(ep, revision=revision) == (400, {"error": "invalid_revision"})
        assert request(
            ep,
            "POST",
            "/wardrobe",
            {
                "ownerId": str(b.owner_id),
                "item": shirt(),
                "expectedWardrobeRevision": 0,
            },
        ) == (400, {"error": "invalid_body"})
        assert request(
            ep,
            "POST",
            "/wardrobe",
            {
                "item": {**shirt(), "id": str(uuid4())},
                "expectedWardrobeRevision": 0,
            },
        ) == (400, {"error": "invalid_fixture_record"})
        assert request(
            ep,
            "PUT",
            "/profile",
            {
                "profile": {**profile(), "traditions": ["Synthetic tradition"]},
                "expectedProfileRevision": 0,
            },
        ) == (400, {"error": "invalid_fixture_record"})
        assert request(ep, "GET", "/wardrobe", headers={"Origin": ep.base_url}) == (
            200,
            {"wardrobeRevision": 0, "items": []},
        )
        assert request(other, "GET", "/wardrobe") == (200, {"wardrobeRevision": 0, "items": []})
        assert request(ep, "GET", "/profile") == (200, {"profileRevision": 0, "profile": None})


def test_http_failure_demands_reload_and_revision_fence_prevents_duplicate_mutation(
    repo, monkeypatch
):
    a = repo.create_owner()
    with serve_wardrobe_fixture(repo, a) as endpoint:
        with monkeypatch.context() as patch:

            def fail(*_):
                raise RuntimeError("Synthetic failure, not safe to return details")

            patch.setattr(repo, "_bump", fail)
            assert create(endpoint) == (500, {"error": "fixture_failure_reload"})
        assert request(endpoint, "GET", "/wardrobe") == (200, {"wardrobeRevision": 0, "items": []})
        status, result = create(endpoint)
        assert status == 201
        # If the success response were lost, the old expected revision cannot create
        # another record. A client reloads before taking another explicit action.
        assert create(endpoint) == (409, {"error": "revision_conflict"})
        assert request(endpoint, "GET", "/wardrobe") == (
            200,
            {"wardrobeRevision": 1, "items": [result["item"]]},
        )


def test_noncanonical_leading_slashes_are_not_normalized_into_mutation_routes(repo):
    a = repo.create_owner()
    with serve_wardrobe_fixture(repo, a) as endpoint:
        for method, path, data in [
            ("GET", "//wardrobe", None),
            ("POST", "//wardrobe", {"item": shirt(), "expectedWardrobeRevision": 0}),
            ("GET", "///profile", None),
            ("PUT", "///profile", {"profile": profile(), "expectedProfileRevision": 0}),
        ]:
            assert request(endpoint, method, path, data) == (404, {"error": "not_found"})
        assert request(endpoint, "GET", "/export") == (
            200,
            {
                "fixtureOnly": True,
                "wardrobeRevision": 0,
                "items": [],
                "tombstones": [],
                "profileRevision": 0,
                "profile": None,
            },
        )


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
def test_sample_png_metadata_and_http_invalidation(repo, method):
    """Only a committed owner mutation may clear the private generated image."""
    owner, other = repo.create_owner(), repo.create_owner()
    sample = repo.create_sample_top(owner, 0)["item"]
    item_id = UUID(sample["id"])
    png = repo.read_sample_png(owner, item_id, expected_item_revision=1)
    path = "/wardrobe/" + sample["id"]
    expected = {**shirt("Generated blue tee"), "id": sample["id"], "revision": 1}
    wardrobe = {"wardrobeRevision": 1, "items": [expected]}
    mutation = {"expectedWardrobeRevision": 1, "expectedItemRevision": 1}
    if method == "PUT":
        mutation["item"] = shirt("Updated synthetic top")

    with serve_wardrobe_fixture(repo, owner) as ep, serve_wardrobe_fixture(repo, other) as foreign:
        assert request(ep, "GET", path) == (200, expected)
        assert request(ep, "GET", "/wardrobe") == (200, wardrobe)
        assert request(ep, "GET", "/export") == (
            200,
            {
                **wardrobe,
                "fixtureOnly": True,
                "tombstones": [],
                "profileRevision": 0,
                "profile": None,
            },
        )
        assert request(ep, "GET", path + "/photo") == (404, {"error": "not_found"})
        assert request(foreign, method, path, mutation) == (404, {"error": "not_found"})
        stale = {**mutation, "expectedItemRevision": 2}
        assert request(ep, method, path, stale) == (409, {"error": "revision_conflict"})
        assert repo.read_sample_png(owner, item_id, expected_item_revision=1) == png

        result = {"id": sample["id"], "revision": 2}
        receipt = (
            {"item": {**mutation["item"], **result}} if method == "PUT" else {"deleted": result}
        )
        assert request(ep, method, path, mutation) == (200, {"wardrobeRevision": 2, **receipt})
        with pytest.raises(FixtureNotFound):
            repo.read_sample_png(owner, item_id, expected_item_revision=2)
