"""Explicit isolated fixture tests (outside the seller API conftest and ambient settings)."""

from __future__ import annotations

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from threading import Barrier
from uuid import UUID, uuid4

import pytest

from apps.api.fixtures import personal_wardrobe as module
from apps.api.fixtures.personal_wardrobe import (
    FixtureCapacity,
    FixtureConflict,
    FixtureDenied,
    FixtureInvalid,
    FixtureNotFound,
    PersonalWardrobeFixture,
)


def item(name: str = "Synthetic top", **changes) -> dict:
    return {
        "name": name,
        "category": "top",
        "color": "blue",
        "warmth": 1,
        "styles": ["casual"],
        "occasions": ["work"],
        "available": True,
        **changes,
    }


def profile(**changes) -> dict:
    return {
        "preferredColors": ["blue"],
        "preferredStyles": ["casual"],
        "avoidColors": [],
        "budgetCad": 125.5,
        **changes,
    }


@pytest.fixture
def repo(tmp_path):
    with PersonalWardrobeFixture.create(tmp_path) as repository:
        yield repository
    assert not repository.fixture_path.parent.exists()


def make(repo, owner, revision=0, **value):
    return repo.create_item(owner, item(**value), revision)


def key(result):
    return UUID(result["item"]["id"])


def mutate(repo, owner, item_id, wardrobe_revision, item_revision, **value):
    return repo.update_item(
        owner,
        item_id,
        item(**value),
        expected_wardrobe_revision=wardrobe_revision,
        expected_item_revision=item_revision,
    )


def delete(repo, owner, item_id, wardrobe_revision, item_revision):
    return repo.delete_item(
        owner,
        item_id,
        expected_wardrobe_revision=wardrobe_revision,
        expected_item_revision=item_revision,
    )


def test_explicit_new_fixture_no_existing_db_and_cleanup(tmp_path):
    unrelated = tmp_path / "personal.sqlite3"
    unrelated.write_bytes(b"unrelated fixture sentinel")
    with PersonalWardrobeFixture.create(tmp_path) as first:
        with PersonalWardrobeFixture.create(tmp_path) as second:
            assert first.fixture_path != second.fixture_path
            assert first.fixture_path.parent.parent == tmp_path
            assert first.fixture_path.stat().st_mode & 0o777 == 0o600
            assert first.fixture_path.parent.stat().st_mode & 0o777 == 0o700
            assert unrelated.read_bytes() == b"unrelated fixture sentinel"
            owner = first.create_owner()
            with pytest.raises(FixtureDenied):
                second.list_wardrobe(owner)
        assert not second.fixture_path.parent.exists()
    assert not first.fixture_path.parent.exists()
    with pytest.raises(FixtureDenied):
        first.list_wardrobe(owner)
    assert unrelated.read_bytes() == b"unrelated fixture sentinel"
    with pytest.raises(FixtureInvalid):
        PersonalWardrobeFixture.create(Path("."))
    with pytest.raises(FixtureInvalid):
        PersonalWardrobeFixture.create(unrelated)


def test_crud_archive_availability_profile_export_and_copy(repo):
    owner = repo.create_owner()
    assert repo.list_wardrobe(owner) == {"wardrobeRevision": 0, "items": []}
    assert repo.get_profile(owner) == {"profileRevision": 0, "profile": None}
    source = item()
    first = repo.create_item(owner, source, 0)
    item_id = key(first)
    assert first == {"wardrobeRevision": 1, "item": {"id": str(item_id), "revision": 1, **source}}
    source["name"] = "Not persisted"
    source["styles"].append("not saved")
    first["item"]["styles"].append("result mutation")
    assert repo.get_item(owner, item_id)["name"] == "Synthetic top"
    assert repo.get_item(owner, item_id)["styles"] == ["casual"]
    changed = mutate(repo, owner, item_id, 1, 1, name="Updated", available=False)
    assert changed["wardrobeRevision"] == 2
    assert changed["item"]["id"] == str(item_id)
    assert changed["item"]["revision"] == 2
    assert changed["item"]["available"] is False
    assert repo.list_wardrobe(owner)["items"] == [changed["item"]]
    assert repo.set_profile(owner, profile(), 0) == {"profileRevision": 1, "profile": profile()}
    exported = repo.export_owner(owner)
    assert exported == {
        "fixtureOnly": True,
        "wardrobeRevision": 2,
        "items": [changed["item"]],
        "tombstones": [],
        "profileRevision": 1,
        "profile": profile(),
    }
    assert "nonce" not in json.dumps(exported)
    assert owner.nonce not in repr(owner) and owner.nonce not in json.dumps(exported)
    # Every repository operation opens a fresh connection. Also inspect fresh SQLite reader.
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        assert db.execute("SELECT COUNT(*) FROM personal_items").fetchone() == (1,)
        assert db.execute("SELECT COUNT(*) FROM personal_profiles").fetchone() == (1,)
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert tables == {"fixture_owners", "personal_items", "personal_profiles"}


def test_two_owner_foreign_ids_are_indistinguishable_and_exports_isolated(repo):
    a, b = repo.create_owner(), repo.create_owner()
    item_a = make(repo, a, name="Only A synthetic")
    item_b = make(repo, b, name="Only B synthetic")
    repo.set_profile(a, profile(budgetCad=11), 0)
    repo.set_profile(b, profile(budgetCad=22), 0)
    before_a, before_b = repo.export_owner(a), repo.export_owner(b)
    for other in [key(item_b), uuid4()]:
        with pytest.raises(FixtureNotFound, match="^Fixture item not found\\.$"):
            repo.get_item(a, other)
        with pytest.raises(FixtureNotFound, match="^Fixture item not found\\.$"):
            mutate(repo, a, other, 999, 999)
        with pytest.raises(FixtureNotFound, match="^Fixture item not found\\.$"):
            delete(repo, a, other, 999, 999)
    with pytest.raises(FixtureNotFound):
        repo.get_item(b, key(item_a))
    assert repo.export_owner(a) == before_a and repo.export_owner(b) == before_b
    assert str(key(item_b)) not in json.dumps(before_a)
    assert str(key(item_a)) not in json.dumps(before_b)
    assert repo.get_profile(a)["profile"]["budgetCad"] == 11
    assert repo.get_profile(b)["profile"]["budgetCad"] == 22


def test_stale_generation_and_forged_owner_capabilities_are_refused(repo):
    a, b = repo.create_owner(), repo.create_owner()
    first = make(repo, a)
    active = repo.rotate_session(a)
    assert active.owner_id == a.owner_id and active.generation == 2 and active.nonce != a.nonce
    forbidden = [
        a,
        replace(active, owner_id=b.owner_id),
        replace(active, nonce=a.nonce),
        replace(active, generation=True),
        replace(active, nonce="é" * 64),
        replace(active, generation=3),
        {"owner_id": active.owner_id},
    ]
    for caller in forbidden:
        for operation in [
            lambda caller=caller: repo.list_wardrobe(caller),
            lambda caller=caller: repo.get_item(caller, key(first)),
            lambda caller=caller: make(repo, caller, 1),
            lambda caller=caller: mutate(repo, caller, key(first), 1, 1),
            lambda caller=caller: delete(repo, caller, key(first), 1, 1),
            lambda caller=caller: repo.get_profile(caller),
            lambda caller=caller: repo.set_profile(caller, profile(), 0),
            lambda caller=caller: repo.clear_profile(caller, 0),
            lambda caller=caller: repo.export_owner(caller),
            lambda caller=caller: repo.rotate_session(caller),
        ]:
            with pytest.raises(FixtureDenied, match="^Fixture caller not accepted\\.$"):
                operation()
    assert repo.list_wardrobe(active)["items"] == [first["item"]]
    assert repo.list_wardrobe(b)["items"] == []


def test_stale_aggregate_item_and_profile_revisions_mutate_nothing(repo):
    a = repo.create_owner()
    first = make(repo, a)
    second = make(repo, a, 1, name="Second")
    repo.set_profile(a, profile(), 0)
    before = repo.export_owner(a)
    for operation in [
        lambda: make(repo, a, 0),
        lambda: mutate(repo, a, key(first), 1, 1),
        lambda: mutate(repo, a, key(first), 2, 2),
        lambda: delete(repo, a, key(second), 1, 1),
        lambda: delete(repo, a, key(second), 2, 2),
        lambda: repo.set_profile(a, profile(budgetCad=5), 0),
        lambda: repo.clear_profile(a, 0),
    ]:
        with pytest.raises(FixtureConflict):
            operation()
        assert repo.export_owner(a) == before
    for malformed in [True, -1, 2.0, str(2), module.MAX_REVISION + 1]:
        with pytest.raises(FixtureInvalid):
            make(repo, a, malformed)
    assert repo.export_owner(a) == before


def test_deleted_payload_removed_nonreusable_global_id_even_other_owner(repo, monkeypatch):
    a, b = repo.create_owner(), repo.create_owner()
    first = make(repo, a, name="Synthetic deleted item")
    deleted_id = key(first)
    assert delete(repo, a, deleted_id, 1, 1) == {
        "wardrobeRevision": 2,
        "deleted": {"id": str(deleted_id), "revision": 2},
    }
    assert repo.list_wardrobe(a) == {"wardrobeRevision": 2, "items": []}
    for owner in [a, b]:
        with pytest.raises(FixtureNotFound):
            repo.get_item(owner, deleted_id)
        with pytest.raises(FixtureNotFound):
            mutate(repo, owner, deleted_id, 2, 2)
        with pytest.raises(FixtureNotFound):
            delete(repo, owner, deleted_id, 2, 2)
    expected = repo.export_owner(a)
    assert expected["tombstones"] == [{"id": str(deleted_id), "revision": 2}]
    assert "Synthetic deleted item" not in json.dumps(expected)
    assert repo.export_owner(b)["tombstones"] == []
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        assert db.execute("SELECT revision,deleted,payload FROM personal_items").fetchone() == (
            2,
            1,
            None,
        )
    with monkeypatch.context() as patch:
        patch.setattr(module, "uuid4", lambda: deleted_id)
        with pytest.raises(FixtureConflict):
            make(repo, a, 2)
        with pytest.raises(FixtureConflict):
            make(repo, b, 0)
    assert repo.export_owner(a) == expected and repo.list_wardrobe(b)["items"] == []
    later_id = key(make(repo, a, 2))
    assert later_id != deleted_id
    assert repo.list_wardrobe(a)["wardrobeRevision"] == 3


def test_profile_delete_and_reset_revision_does_not_affect_wardrobe_or_other_owner(repo):
    a, b = repo.create_owner(), repo.create_owner()
    make(repo, a)
    repo.set_profile(a, profile(), 0)
    repo.set_profile(b, profile(budgetCad=9), 0)
    assert repo.clear_profile(a, 1) == {"profileRevision": 2, "profile": None}
    assert repo.list_wardrobe(a)["wardrobeRevision"] == 1
    assert repo.get_profile(b)["profile"]["budgetCad"] == 9
    with pytest.raises(FixtureNotFound):
        repo.clear_profile(a, 2)
    with pytest.raises(FixtureConflict):
        repo.set_profile(a, profile(), 1)
    assert repo.set_profile(a, profile(budgetCad=3), 2)["profileRevision"] == 3


def test_invalid_exact_payloads_are_rejected_without_any_mutation(repo):
    a = repo.create_owner()
    first = make(repo, a)
    repo.set_profile(a, profile(), 0)
    before = repo.export_owner(a)
    bad_items = [
        item(id=str(key(first))),
        item(owner_id=str(a.owner_id)),
        item(revision=1),
        item(photo="synthetic.png"),
        item(context={}),
        item(available="true"),
        item(warmth=True),
        item(warmth=4),
        item(category="seller sku"),
        item(name=" x"),
        item(name="x\n"),
        item(name="\ud800"),
        item(color=""),
        item(name="x" * 121),
        item(styles=["tradition:sample"]),
        item(occasions=["CREATOR :sample"]),
        item(styles=["a", "a"]),
        item(styles=["a"] * 33),
        item(styles=tuple()),
        {k: v for k, v in item().items() if k != "available"},
        [item()],
        None,
    ]
    for invalid in bad_items:
        with pytest.raises(FixtureInvalid):
            repo.create_item(a, invalid, 1)
        with pytest.raises(FixtureInvalid):
            repo.update_item(
                a, key(first), invalid, expected_wardrobe_revision=1, expected_item_revision=1
            )
    for invalid in [
        profile(traditions=[]),
        profile(favoriteCreators=[]),
        profile(location="synthetic"),
        profile(preferredStyles=["religion:demo"]),
        profile(avoidColors=["culture:demo"]),
        profile(budgetCad=True),
        profile(budgetCad=float("nan")),
        profile(budgetCad=float("inf")),
        profile(budgetCad=-0.1),
        profile(budgetCad=1_000_001),
        profile(budgetCad=1.234),
        profile(budgetCad="10"),
        None,
    ]:
        with pytest.raises(FixtureInvalid):
            repo.set_profile(a, invalid, 1)
    assert repo.export_owner(a) == before


def test_rollback_after_row_mutation_and_before_revision_bump(repo, monkeypatch):
    a = repo.create_owner()
    first = make(repo, a)
    repo.set_profile(a, profile(), 0)
    before = repo.export_owner(a)

    def fail(*_):
        raise RuntimeError("injected fixture-only rollback")

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_bump", fail)
        for operation in [
            lambda: make(repo, a, 1),
            lambda: mutate(repo, a, key(first), 1, 1, name="Not committed"),
            lambda: delete(repo, a, key(first), 1, 1),
            lambda: repo.set_profile(a, profile(budgetCad=99), 1),
            lambda: repo.clear_profile(a, 1),
        ]:
            with pytest.raises(RuntimeError, match="injected"):
                operation()
            assert repo.export_owner(a) == before
    assert make(repo, a, 1)["wardrobeRevision"] == 2


def test_two_concurrent_writes_same_expected_revision_one_success_one_conflict(repo):
    a = repo.create_owner()
    gate = Barrier(2)

    def worker(label):
        gate.wait(timeout=5)
        try:
            result = make(repo, a, 0, name=label)
            return result["item"]["name"]
        except FixtureConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(worker, name) for name in ["Synthetic 1", "Synthetic 2"]]
        outcomes = [future.result(timeout=10) for future in futures]
    assert outcomes.count("conflict") == 1
    winner = [name for name in outcomes if name != "conflict"][0]
    listed = repo.list_wardrobe(a)
    assert listed["wardrobeRevision"] == 1
    assert [record["name"] for record in listed["items"]] == [winner]


def test_corrupt_persisted_fixture_payload_fails_closed_not_silent_overwrite(repo):
    a = repo.create_owner()
    first = make(repo, a)
    repo.set_profile(a, profile(), 0)
    # Deliberate corruption of this newly created disposable fixture only.
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        db.execute("UPDATE personal_items SET payload='{}' WHERE item_id=?", (str(key(first)),))
        db.execute("UPDATE personal_profiles SET payload='{}' WHERE owner_id=?", (str(a.owner_id),))
    for operation in [
        lambda: repo.get_item(a, key(first)),
        lambda: repo.list_wardrobe(a),
        lambda: mutate(repo, a, key(first), 1, 1),
        lambda: delete(repo, a, key(first), 1, 1),
        lambda: repo.get_profile(a),
        lambda: repo.set_profile(a, profile(), 1),
        lambda: repo.clear_profile(a, 1),
        lambda: repo.export_owner(a),
    ]:
        with pytest.raises(FixtureInvalid, match="Malformed stored fixture record"):
            operation()
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        assert db.execute(
            "SELECT wardrobe_revision,profile_revision FROM fixture_owners"
        ).fetchone() == (1, 1)
        assert db.execute("SELECT payload FROM personal_items").fetchone() == ("{}",)
        assert db.execute("SELECT payload FROM personal_profiles").fetchone() == ("{}",)


def test_capacity_counts_tombstones_never_evicts_and_owner_scopes_independent(repo, monkeypatch):
    monkeypatch.setattr(module, "MAX_ITEMS_PER_OWNER", 1)
    a, b = repo.create_owner(), repo.create_owner()
    first = make(repo, a)
    delete(repo, a, key(first), 1, 1)
    before = repo.export_owner(a)
    with pytest.raises(FixtureCapacity):
        make(repo, a, 2)
    assert repo.export_owner(a) == before
    assert make(repo, b)["wardrobeRevision"] == 1
    monkeypatch.setattr(module, "MAX_OWNERS", 2)
    with pytest.raises(FixtureCapacity):
        repo.create_owner()


def test_sql_constraints_reject_identity_transfer_tombstone_resurrection_and_erasure(repo):
    a, b = repo.create_owner(), repo.create_owner()
    first = make(repo, a)
    item_id = key(first)
    repo.set_profile(a, profile(), 0)
    # Adversarial direct writes against the explicit disposable fixture only.
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        for sql, params in [
            ("UPDATE personal_items SET item_id=? WHERE item_id=?", (str(uuid4()), str(item_id))),
            (
                "UPDATE personal_items SET owner_id=? WHERE item_id=?",
                (str(b.owner_id), str(item_id)),
            ),
            ("DELETE FROM personal_items WHERE item_id=?", (str(item_id),)),
            (
                "UPDATE personal_profiles SET owner_id=? WHERE owner_id=?",
                (str(b.owner_id), str(a.owner_id)),
            ),
        ]:
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, params)
    assert repo.list_wardrobe(a)["items"] == [first["item"]]
    delete(repo, a, item_id, 1, 1)
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        for sql, params in [
            ("UPDATE personal_items SET deleted=0,payload='{}' WHERE item_id=?", (str(item_id),)),
            ("UPDATE personal_items SET revision=1 WHERE item_id=?", (str(item_id),)),
            ("DELETE FROM personal_items WHERE item_id=?", (str(item_id),)),
            (
                "INSERT OR REPLACE INTO personal_items "
                "(item_id,owner_id,revision,deleted,payload) VALUES (?,?,1,0,'{}')",
                (str(item_id), str(b.owner_id)),
            ),
        ]:
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, params)
    assert repo.export_owner(a)["tombstones"] == [{"id": str(item_id), "revision": 2}]
    assert repo.list_wardrobe(b)["items"] == []


def test_sql_rejects_null_identities_and_out_of_range_or_noninteger_metadata(repo):
    a, b = repo.create_owner(), repo.create_owner()
    first = make(repo, a)
    item_id = str(key(first))
    owner_id = str(a.owner_id)
    repo.set_profile(a, profile(), 0)
    before_a, before_b = repo.export_owner(a), repo.export_owner(b)
    # Check the schema even with foreign_keys OFF (SQLite's default for direct connections).
    # SQLite's rowid-backed text PKs implicitly permit NULL unless NOT NULL is explicit.
    with closing(sqlite3.connect(repo.fixture_path)) as db, db:
        for sql, params in [
            ("UPDATE fixture_owners SET owner_id=NULL WHERE owner_id=?", (owner_id,)),
            ("UPDATE fixture_owners SET owner_id=? WHERE owner_id=?", (str(uuid4()), owner_id)),
            ("UPDATE personal_items SET item_id=NULL WHERE item_id=?", (item_id,)),
            ("UPDATE personal_items SET owner_id=NULL WHERE item_id=?", (item_id,)),
            ("UPDATE personal_profiles SET owner_id=NULL WHERE owner_id=?", (owner_id,)),
            (
                "INSERT INTO fixture_owners(owner_id,generation,nonce) VALUES (NULL,1,?)",
                ("a" * 64,),
            ),
            (
                "INSERT INTO personal_items(item_id,owner_id,revision,deleted,payload) "
                "VALUES (NULL,?,1,0,'{}')",
                (owner_id,),
            ),
            ("INSERT INTO personal_profiles(owner_id,payload) VALUES (NULL,'{}')", ()),
        ]:
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, params)
        for table, identity, row_key, columns in [
            (
                "fixture_owners",
                "owner_id",
                owner_id,
                [
                    "generation",
                    "wardrobe_revision",
                    "profile_revision",
                ],
            ),
            ("personal_items", "item_id", item_id, ["revision", "deleted"]),
        ]:
            for column in columns:
                for value in (None, "not an integer", b"1", 1.5, -1, module.MAX_REVISION + 1):
                    with pytest.raises(sqlite3.IntegrityError):
                        db.execute(
                            f"UPDATE {table} SET {column}=? WHERE {identity}=?", (value, row_key)
                        )
        for sql, params in [
            ("UPDATE fixture_owners SET generation=0 WHERE owner_id=?", (owner_id,)),
            ("UPDATE personal_items SET revision=0 WHERE item_id=?", (item_id,)),
            ("UPDATE personal_items SET deleted=2 WHERE item_id=?", (item_id,)),
            ("UPDATE fixture_owners SET nonce=? WHERE owner_id=?", (b"a" * 64, owner_id)),
            ("UPDATE personal_items SET payload=? WHERE item_id=?", (b"{}", item_id)),
            ("UPDATE personal_profiles SET payload=? WHERE owner_id=?", (b"{}", owner_id)),
        ]:
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, params)
    assert repo.export_owner(a) == before_a
    assert repo.export_owner(b) == before_b
    assert repo.list_wardrobe(a)["items"] == [first["item"]]


def test_generated_png_scope_and_session(repo):
    alice, bob = repo.create_owner(), repo.create_owner()
    sample = repo.create_sample_top(alice, 0)
    item_id = UUID(sample["item"]["id"])
    png = repo.read_sample_png(alice, item_id, expected_item_revision=1)
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(png) <= 8192
    assert repo.export_owner(alice)["items"] == [sample["item"]]
    assert repo.export_owner(bob)["items"] == []
    for target in (item_id, uuid4()):
        with pytest.raises(FixtureNotFound, match="Fixture item not found"):
            repo.read_sample_png(bob, target, expected_item_revision=2)
    with pytest.raises(FixtureConflict):
        repo.read_sample_png(alice, item_id, expected_item_revision=2)
    current = repo.rotate_session(alice)
    with pytest.raises(FixtureDenied):
        repo.read_sample_png(alice, item_id, expected_item_revision=1)
    with pytest.raises(FixtureDenied):
        repo.create_sample_top(alice, 1)
    with pytest.raises(FixtureConflict):
        repo.create_sample_top(current, 0)
    assert repo.read_sample_png(current, item_id, expected_item_revision=1) == png
    assert repo.list_wardrobe(current)["wardrobeRevision"] == 1


@pytest.mark.parametrize("delete", [False, True])
def test_generated_png_invalidation(repo, delete):
    owner = repo.create_owner()
    item_id = UUID(repo.create_sample_top(owner, 0)["item"]["id"])
    revisions = dict(expected_wardrobe_revision=1, expected_item_revision=1)
    if delete:
        repo.delete_item(owner, item_id, **revisions)
    else:
        repo.update_item(owner, item_id, item(), **revisions)
    for revision in (1, 2):
        with pytest.raises(FixtureNotFound):
            repo.read_sample_png(owner, item_id, expected_item_revision=revision)
    with closing(sqlite3.connect(repo.fixture_path)) as db:
        assert db.execute("SELECT generated_png FROM personal_items").fetchone() == (None,)
