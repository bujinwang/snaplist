"""ADR-003 §4 — the explicit merge of an anonymous account into an existing one.

What this file proves, in order:

* the merge moves every row's `user_id` (items, assets, jobs, usage_events, idempotency_keys)
  and records `profiles.merged_into` — the logged half of ADR-003 §4;
* the free-tier consumption moves with the rows and is **not** credited back (a merge is not a
  quota reset);
* a replay is idempotent: the same anonymous account merged twice returns the recorded target
  and moves nothing;
* the target identity comes from a verified second token, not a body field, so a self-merge
  and a missing target token are both refused;
* `events.subject` is not rewritten — analytics history stays as emitted (ADR-008).

The tests run in local-dev mode (a self-declared uuid per request) because that is the mode
`make test` has; the token-verification half of the same route is covered in `test_auth.py`.
"""

from __future__ import annotations

from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from apps.api.repository import RepositoryError
from apps.api.tests.conftest import create_item

ANON = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
ACCOUNT = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


def _anon_headers() -> dict[str, str]:
    return {"x-snaplist-user-id": str(ANON)}


def _merge(client: TestClient, *, target: str | None = str(ACCOUNT)) -> object:
    headers = dict(_anon_headers())
    if target is not None:
        headers["x-snaplist-merge-into"] = target
    return client.post("/v1/account/merge", headers=headers)


def test_merge_moves_items_and_records_the_target(client: TestClient) -> None:
    ids = create_item(client, _anon_headers(), filename="tee.jpg")
    # The target must exist as an account; in local dev a verified token is just a uuid, and
    # the repository ensures its profile row.
    response = _merge(client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["merged_into"] == str(ACCOUNT)
    assert body["items_moved"] == 1

    # The item now belongs to the account and no longer to the anonymous caller.
    assert client.get(f"/v1/items/{ids['item_id']}", headers=_anon_headers()).status_code == 404
    assert (
        client.get(
            f"/v1/items/{ids['item_id']}", headers={"x-snaplist-user-id": str(ACCOUNT)}
        ).status_code
        == 200
    )


def test_merge_survives_a_shared_idempotency_key(client: TestClient) -> None:
    """Both accounts using the same `Idempotency-Key` must not brick the merge.

    `idempotency_keys` is keyed on `(user_id, endpoint, key)`, so re-pointing the source's row
    onto a target that already used the same key/endpoint violated the primary key. That raised
    a bare `IntegrityError`/`UniqueViolation` (not `RepositoryError`), the transaction rolled
    back, and the API answered 503 — on every retry. The merge now deletes the source's
    colliding rows first (first-write-wins), so it succeeds and the target's row survives.
    """
    key = {"idempotency-key": "shared-upload-attempt-1"}
    target_headers = {"x-snaplist-user-id": str(ACCOUNT)}
    anon_ids = create_item(client, {**_anon_headers(), **key}, filename="anon.jpg")
    account_ids = create_item(client, {**target_headers, **key}, filename="account.jpg")
    assert anon_ids["item_id"] != account_ids["item_id"]

    response = _merge(client)
    assert response.status_code == 200, response.text
    assert response.json() == {"merged_into": str(ACCOUNT), "items_moved": 1}

    # Both items now belong to the account...
    for item_id in (anon_ids["item_id"], account_ids["item_id"]):
        assert client.get(f"/v1/items/{item_id}", headers=target_headers).status_code == 200

    # ...and the shared key replays to the *target's* item: its idempotency row was kept, the
    # source's colliding one was dropped. First-write-wins is deterministic.
    replay = client.post("/v1/items", headers={**target_headers, **key}, json={})
    assert replay.status_code == 202, replay.text
    assert replay.json()["item_id"] == account_ids["item_id"]
    assert replay.json()["job_id"] == account_ids["job_id"]


def test_merge_moves_non_colliding_idempotency_rows(client: TestClient) -> None:
    """A source key the target never used still moves, so replaying it finds the moved item."""
    anon_key = {"idempotency-key": "anon-only-key-1"}
    anon_ids = create_item(client, {**_anon_headers(), **anon_key}, filename="anon.jpg")

    assert _merge(client).status_code == 200

    replay = client.post(
        "/v1/items",
        headers={"x-snaplist-user-id": str(ACCOUNT), **anon_key},
        json={},
    )
    assert replay.status_code == 202, replay.text
    assert replay.json()["item_id"] == anon_ids["item_id"]


def test_merge_moves_usage_and_does_not_refund_quota(client: TestClient) -> None:
    create_item(client, _anon_headers(), filename="a.jpg")
    create_item(client, _anon_headers(), filename="b.jpg")
    assert client.get("/v1/usage", headers=_anon_headers()).json()["items_used"] == 2

    assert _merge(client).status_code == 200

    # The consumption moved with the rows: the account now owes the 2 units...
    account_usage = client.get("/v1/usage", headers={"x-snaplist-user-id": str(ACCOUNT)}).json()
    assert account_usage["items_used"] == 2
    # ...and the anonymous account is empty, not refunded.
    assert client.get("/v1/usage", headers=_anon_headers()).json()["items_used"] == 0


def test_a_second_merge_is_idempotent_and_moves_nothing(
    client: TestClient, repository
) -> None:
    create_item(client, _anon_headers(), filename="tee.jpg")
    first = _merge(client).json()
    assert first["items_moved"] == 1
    # The merge is *recorded*, not merely implied by the rows having moved: that record is
    # what ADR-003 §4 calls the logged half, and what makes the replay authoritative.
    assert repository.get_merge_target(ANON) == ACCOUNT

    replay = _merge(client)
    assert replay.status_code == 200
    assert replay.json() == {"merged_into": str(ACCOUNT), "items_moved": 0}


def test_a_replay_cannot_redirect_rows_to_a_different_account(client: TestClient) -> None:
    """The recorded target wins: a second merge naming a new account does not move rows again.

    This is the difference between "idempotent because the rows already moved" and "idempotent
    because the merge is recorded". Without the record, a replay to a second target would
    happily re-point the (now-empty) anonymous row and *report* success against the new target.
    """
    create_item(client, _anon_headers(), filename="tee.jpg")
    assert _merge(client).json()["merged_into"] == str(ACCOUNT)

    other = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    replay = _merge(client, target=other)
    assert replay.status_code == 200
    assert replay.json() == {"merged_into": str(ACCOUNT), "items_moved": 0}


def test_merge_into_self_is_refused(client: TestClient) -> None:
    response = _merge(client, target=str(ANON))
    assert response.status_code == 400
    assert response.json()["error"]["details"]["reason"] == "merge_target_is_self"


def test_merge_without_a_target_token_is_401(client: TestClient) -> None:
    response = _merge(client, target=None)
    assert response.status_code == 401
    assert response.json()["error"]["details"]["reason"] == "merge_target_token_missing"


def test_merge_does_not_rewrite_analytics_subject(client: TestClient, repository) -> None:
    """`events.subject` keeps its `anon_` prefix — history is append-only (ADR-008)."""
    ids = create_item(client, _anon_headers(), filename="tee.jpg")
    event = {
        "event": "upload_started",
        "event_id": "00000000-0000-4000-8000-000000000001",
        "client_ts": "2026-11-20T00:00:00Z",
        "session_id": "s1",
        "subject": f"anon_{ANON}",
        "item_id": ids["item_id"],
        "app_version": "1.0.0",
        "platform": "ios",
        "source": "camera",
        "capture_mode": "single",
    }
    assert client.post("/v1/events", headers=_anon_headers(), json=event).status_code in (
        201,
        202,
    )

    assert _merge(client).status_code == 200

    stored = repository.get_analytics_event(UUID(event["event_id"]))
    assert stored is not None
    assert stored.subject == f"anon_{ANON}", "merge must not rewrite an emitted subject"


def test_merge_requires_the_caller_to_be_authenticated(client: TestClient) -> None:
    response = client.post("/v1/account/merge", headers={"x-snaplist-merge-into": str(ACCOUNT)})
    assert response.status_code == 401


def test_local_dev_merge_target_accepts_a_bare_uuid_or_a_bearer_prefix(client: TestClient) -> None:
    """The header is a token; local dev accepts the uuid with or without a `Bearer ` prefix."""
    create_item(client, _anon_headers(), filename="tee.jpg")
    response = client.post(
        "/v1/account/merge",
        headers={
            "x-snaplist-user-id": str(ANON),
            "x-snaplist-merge-into": f"Bearer {ACCOUNT}",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["merged_into"] == str(ACCOUNT)


def test_a_non_uuid_merge_target_is_401(client: TestClient) -> None:
    response = client.post(
        "/v1/account/merge",
        headers={"x-snaplist-user-id": str(ANON), "x-snaplist-merge-into": "not-a-uuid"},
    )
    assert response.status_code == 401


def test_merge_repository_rejects_self_merge_directly(repository) -> None:
    with pytest.raises(RepositoryError):
        repository.merge_anonymous_account(anonymous_user_id=ANON, target_user_id=ANON)


def test_a_concurrent_merge_to_a_different_target_is_refused_by_the_claim(
    repository, client: TestClient
) -> None:
    """The race fix, proven at the layer where it lives.

    Two merges of the same anonymous account with *different* targets: the second must return
    the first's recorded target and move nothing, because `merge_anonymous_account` claims the
    merge with `... where merged_into is null`. Before the fix, the second call re-ran the
    UPDATE loop and re-stamped `merged_into`, so the record could name a target the rows never
    reached. Here the item is created first (so there is something that *could* be moved twice),
    then both merges run in sequence — the deterministic form of the interleaving.
    """
    ids = create_item(client, _anon_headers(), filename="tee.jpg")
    other = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")

    first_target, moved = repository.merge_anonymous_account(
        anonymous_user_id=ANON, target_user_id=ACCOUNT
    )
    assert first_target == ACCOUNT
    assert moved == 1

    second_target, moved_again = repository.merge_anonymous_account(
        anonymous_user_id=ANON, target_user_id=other
    )
    # The second merge reports the FIRST target and moves nothing — the rows are not stolen
    # back out of ACCOUNT and re-pointed to `other`.
    assert second_target == ACCOUNT
    assert moved_again == 0
    assert repository.get_merge_target(ANON) == ACCOUNT
    # The item is still with the first target.
    assert client.get(
        f"/v1/items/{ids['item_id']}", headers={"x-snaplist-user-id": str(ACCOUNT)}
    ).status_code == 200
