"""Disconnected SQLite proof of personal wardrobe lifecycle and ownership.

Not an API, authentication implementation, production store, or applied migration. The
factory creates a fresh private temporary directory and database under an explicit caller
root. Each operation opens/closes an independent connection to that exact fixture file.
Only synthetic fixture owners minted here are accepted; no seller data or settings are read.
Do not supply real user data. Production ownership/RLS, provider, asset, privacy/retention,
and verified auth integration remain separate gates under ADR-012.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
import struct
import zlib
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypeVar
from uuid import UUID, uuid4

MAX_ITEMS_PER_OWNER = 5000  # Includes tombstones; never silently evict an ID.
MAX_OWNERS = 32
MAX_REVISION = 2**53 - 1
_MAX_LABEL = 120
_MAX_TAG = 64
_MAX_TAGS = 32
_CATEGORIES = frozenset(("top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"))
_ITEM_FIELDS = frozenset(
    ("name", "category", "color", "warmth", "styles", "occasions", "available")
)
_PROFILE_FIELDS = frozenset(("preferredColors", "preferredStyles", "avoidColors", "budgetCad"))
_SENSITIVE_PREFIXES = frozenset(("tradition", "creator", "culture", "religion"))
_SCHEMA = f"""
CREATE TABLE fixture_owners (
  owner_id TEXT NOT NULL PRIMARY KEY CHECK(typeof(owner_id)='text'),
  generation INTEGER NOT NULL
    CHECK(typeof(generation)='integer' AND generation BETWEEN 1 AND {MAX_REVISION}),
  nonce TEXT NOT NULL CHECK(typeof(nonce)='text' AND length(nonce)=64),
  wardrobe_revision INTEGER NOT NULL DEFAULT 0
    CHECK(typeof(wardrobe_revision)='integer' AND wardrobe_revision BETWEEN 0 AND {MAX_REVISION}),
  profile_revision INTEGER NOT NULL DEFAULT 0
    CHECK(typeof(profile_revision)='integer' AND profile_revision BETWEEN 0 AND {MAX_REVISION})
);
CREATE TRIGGER fixture_owner_identity_immutable BEFORE UPDATE OF owner_id ON fixture_owners
WHEN NEW.owner_id IS NOT OLD.owner_id
BEGIN SELECT RAISE(ABORT, 'Fixture owner identity is immutable'); END;
CREATE TABLE personal_items (
  item_id TEXT NOT NULL PRIMARY KEY CHECK(typeof(item_id)='text'),
  owner_id TEXT NOT NULL REFERENCES fixture_owners(owner_id) CHECK(typeof(owner_id)='text'),
  revision INTEGER NOT NULL
    CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND {MAX_REVISION}),
  deleted INTEGER NOT NULL CHECK(typeof(deleted)='integer' AND deleted IN (0,1)),
  generated_png BLOB CHECK(generated_png IS NULL OR
    (deleted=0 AND typeof(generated_png)='blob' AND length(generated_png) BETWEEN 1 AND 8192)),
  payload TEXT CHECK(payload IS NULL OR typeof(payload)='text'),
  CHECK((deleted=0 AND payload IS NOT NULL) OR (deleted=1 AND payload IS NULL))
);
CREATE INDEX owner_items ON personal_items(owner_id, deleted, item_id);
CREATE TRIGGER item_id_nonreusable BEFORE INSERT ON personal_items
WHEN EXISTS (SELECT 1 FROM personal_items WHERE item_id=NEW.item_id)
BEGIN SELECT RAISE(ABORT, 'Fixture item IDs cannot be reused'); END;
CREATE TRIGGER item_identity_immutable BEFORE UPDATE OF item_id,owner_id ON personal_items
WHEN NEW.item_id IS NOT OLD.item_id OR NEW.owner_id IS NOT OLD.owner_id
BEGIN SELECT RAISE(ABORT, 'Fixture item identity is immutable'); END;
CREATE TRIGGER item_tombstone_final BEFORE UPDATE ON personal_items WHEN OLD.deleted=1
BEGIN SELECT RAISE(ABORT, 'Fixture item tombstone is final'); END;
CREATE TRIGGER item_id_retained BEFORE DELETE ON personal_items
BEGIN SELECT RAISE(ABORT, 'Fixture item IDs must be retained'); END;
CREATE TABLE personal_profiles (
  owner_id TEXT NOT NULL PRIMARY KEY REFERENCES fixture_owners(owner_id)
    CHECK(typeof(owner_id)='text'),
  payload TEXT NOT NULL CHECK(typeof(payload)='text')
);
CREATE TRIGGER profile_owner_immutable BEFORE UPDATE OF owner_id ON personal_profiles
WHEN NEW.owner_id IS NOT OLD.owner_id
BEGIN SELECT RAISE(ABORT, 'Fixture profile owner is immutable'); END;
"""


def _generated_top_png() -> bytes:
    """64x64 RGB shirt on a neutral background. No uploads or embedded metadata."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    pixels = bytearray()
    for y in range(64):
        pixels.append(0)  # PNG scanline filter: none
        for x in range(64):
            dx = abs(2 * x - 63)
            torso = 10 <= y < 56 and dx < 32
            sleeves = 10 <= y < 26 and dx < min(54, 32 + 3 * (y - 10))
            neckline = dx**2 + 4 * (y - 10) ** 2 < 144
            if (torso or sleeves) and not neckline:
                pixels.extend((32, 90 + x, 185))
            else:
                pixels.extend((248, 246, 240))
    header = struct.pack(">IIBBBBB", 64, 64, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(pixels))
        + chunk(b"IEND", b"")
    )


class WardrobeFixtureError(Exception):
    """Fixed-message fixture failures; no record content or credential reflection."""


class FixtureDenied(WardrobeFixtureError):
    pass


class FixtureConflict(WardrobeFixtureError):
    pass


class FixtureInvalid(WardrobeFixtureError):
    pass


class FixtureNotFound(WardrobeFixtureError):
    pass


class FixtureCapacity(WardrobeFixtureError):
    pass


@dataclass(frozen=True, slots=True)
class FixtureCaller:
    """Synthetic capability minted by the fixture; never a real auth token."""

    owner_id: UUID
    generation: int
    nonce: str = field(repr=False)


_T = TypeVar("_T")


def _invalid() -> FixtureInvalid:
    return FixtureInvalid("Invalid fixture input.")


def _is_text(value: object, maximum: int) -> bool:
    return (
        type(value) is str
        and 0 < len(value) <= maximum
        and value == value.strip()
        and not any(
            ord(ch) < 32 or 127 <= ord(ch) <= 159 or 0xD800 <= ord(ch) <= 0xDFFF for ch in value
        )
    )


def _tags(value: object) -> list[str]:
    if type(value) is not list or len(value) > _MAX_TAGS:
        raise _invalid()
    result: list[str] = []
    for tag in value:
        if not _is_text(tag, _MAX_TAG):
            raise _invalid()
        # Explicit opt-in cultural/creator/faith labels remain session-only pending review.
        prefix, separator, _ = tag.partition(":")
        if separator and prefix.strip().casefold() in _SENSITIVE_PREFIXES:
            raise _invalid()
        if tag in result:
            raise _invalid()
        result.append(tag)
    return result


def _fields(value: object, fields: frozenset[str]) -> dict:
    if (
        type(value) is not dict
        or any(type(key) is not str for key in value)
        or set(value) != fields
    ):
        raise _invalid()
    return value


def _item(value: object) -> dict:
    raw = _fields(value, _ITEM_FIELDS)
    if (
        not _is_text(raw["name"], _MAX_LABEL)
        or not _is_text(raw["color"], _MAX_TAG)
        or type(raw["category"]) is not str
        or raw["category"] not in _CATEGORIES
        or type(raw["warmth"]) is not int
        or raw["warmth"] not in (0, 1, 2, 3)
        or type(raw["available"]) is not bool
    ):
        raise _invalid()
    return {
        "name": raw["name"],
        "category": raw["category"],
        "color": raw["color"],
        "warmth": raw["warmth"],
        "styles": _tags(raw["styles"]),
        "occasions": _tags(raw["occasions"]),
        "available": raw["available"],
    }


def _profile(value: object) -> dict:
    raw = _fields(value, _PROFILE_FIELDS)
    budget = raw["budgetCad"]
    if type(budget) not in (int, float) or not 0 <= budget <= 1_000_000:
        raise _invalid()
    # Bound to cents; do not silently round an explicit input. Numeric comparison above rejects
    # NaN and infinity without a string conversion. The small bound avoids float cent ambiguity.
    if round(budget, 2) != budget:
        raise _invalid()
    return {
        "preferredColors": _tags(raw["preferredColors"]),
        "preferredStyles": _tags(raw["preferredStyles"]),
        "avoidColors": _tags(raw["avoidColors"]),
        "budgetCad": budget if budget != 0 else 0,
    }


def _revision(value: object, minimum: int = 0) -> int:
    if type(value) is not int or not minimum <= value <= MAX_REVISION:
        raise _invalid()
    return value


def _uuid(value: object) -> str:
    if type(value) is not UUID:
        raise _invalid()
    return str(value)


def _encode(payload: dict) -> str:
    return json.dumps(
        payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )


def _decode(payload: str, validator: Callable[[object], dict]) -> dict:
    try:
        value = validator(json.loads(payload))
        if _encode(value) != payload:
            raise _invalid()
        return value
    except (ValueError, TypeError, WardrobeFixtureError) as exc:
        raise FixtureInvalid("Malformed stored fixture record.") from exc


class PersonalWardrobeFixture:
    """Owner-scoped disposable repository; construct only with create(explicit_temp_root)."""

    def __init__(self, temporary_root: Path):
        if (
            not isinstance(temporary_root, Path)
            or not temporary_root.is_absolute()
            or not temporary_root.is_dir()
        ):
            raise _invalid()
        # New unique mode-0700 directory prevents connecting to any existing selected database.
        self._directory = TemporaryDirectory(
            prefix="snaplist-personal-fixture-", dir=temporary_root
        )
        self._path = Path(self._directory.name) / "personal.sqlite3"
        self._closed = False
        try:
            # Exclusive creation: sqlite mode=rw below will never recreate a missing DB.
            with self._path.open("xb"):
                pass
            self._path.chmod(0o600)
            with self._connection() as db:
                db.executescript(_SCHEMA)
        except Exception:
            self.close()
            raise

    @classmethod
    def create(cls, temporary_root: Path) -> PersonalWardrobeFixture:
        return cls(temporary_root)

    @property
    def fixture_path(self) -> Path:
        """Only for local synthetic durability/cleanup verification; never a configurable DB URI."""
        return self._path

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._directory.cleanup()

    def __enter__(self) -> PersonalWardrobeFixture:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        if self._closed:
            raise FixtureDenied("Fixture is closed.")
        if self._path.is_symlink() or not self._path.is_file():
            raise FixtureDenied("Fixture database unavailable.")
        db = sqlite3.connect(
            self._path.as_uri() + "?mode=rw", uri=True, isolation_level=None, timeout=5
        )
        try:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            yield db
        finally:
            db.close()

    def _transaction(self, operation: Callable[[sqlite3.Connection], _T]) -> _T:
        # Use the same transaction for generation verification, expected revisions and mutation.
        # This serializes fixture threads, including reads; not a production concurrency model.
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                result = operation(db)
                db.execute("COMMIT")
                return result
            except BaseException:
                db.execute("ROLLBACK")
                raise

    def create_owner(self) -> FixtureCaller:
        """Synthetic harness operation only. No external/user-supplied owner ID accepted."""

        def operation(db: sqlite3.Connection) -> FixtureCaller:
            if db.execute("SELECT COUNT(*) FROM fixture_owners").fetchone()[0] >= MAX_OWNERS:
                raise FixtureCapacity("Fixture owner limit reached.")
            owner, nonce = uuid4(), secrets.token_hex(32)
            db.execute(
                "INSERT INTO fixture_owners(owner_id,generation,nonce) VALUES (?,1,?)",
                (str(owner), nonce),
            )
            return FixtureCaller(owner, 1, nonce)

        return self._transaction(operation)

    def _owner(self, db: sqlite3.Connection, caller: FixtureCaller) -> sqlite3.Row:
        if (
            type(caller) is not FixtureCaller
            or type(caller.owner_id) is not UUID
            or type(caller.generation) is not int
            or not 1 <= caller.generation <= MAX_REVISION
            or type(caller.nonce) is not str
            or len(caller.nonce) != 64
            or not caller.nonce.isascii()
        ):
            raise FixtureDenied("Fixture caller not accepted.")
        row = db.execute(
            "SELECT * FROM fixture_owners WHERE owner_id=?", (str(caller.owner_id),)
        ).fetchone()
        if (
            row is None
            or row["generation"] != caller.generation
            or not secrets.compare_digest(row["nonce"], caller.nonce)
        ):
            raise FixtureDenied("Fixture caller not accepted.")
        return row

    def rotate_session(self, caller: FixtureCaller) -> FixtureCaller:
        """Model explicit owner-session revocation without moving or deleting their records."""

        def operation(db: sqlite3.Connection) -> FixtureCaller:
            row = self._owner(db, caller)
            if row["generation"] >= MAX_REVISION:
                raise FixtureCapacity("Fixture generation limit reached.")
            generation, nonce = row["generation"] + 1, secrets.token_hex(32)
            db.execute(
                "UPDATE fixture_owners SET generation=?, nonce=? WHERE owner_id=?",
                (generation, nonce, row["owner_id"]),
            )
            return FixtureCaller(caller.owner_id, generation, nonce)

        return self._transaction(operation)

    @staticmethod
    def _check_revision(actual: int, expected: object, minimum: int = 0) -> None:
        if actual != _revision(expected, minimum):
            raise FixtureConflict("Fixture revision changed; reload before editing.")
        if actual >= MAX_REVISION:
            raise FixtureCapacity("Fixture revision limit reached.")

    @staticmethod
    def _bump(db: sqlite3.Connection, owner: str, kind: str) -> None:
        if kind == "wardrobe":
            db.execute(
                "UPDATE fixture_owners SET wardrobe_revision=wardrobe_revision+1 WHERE owner_id=?",
                (owner,),
            )
        elif kind == "profile":
            db.execute(
                "UPDATE fixture_owners SET profile_revision=profile_revision+1 WHERE owner_id=?",
                (owner,),
            )
        else:
            raise RuntimeError("Unknown fixture revision kind.")

    @staticmethod
    def _active_row(db: sqlite3.Connection, owner: str, item_id: UUID) -> sqlite3.Row:
        row = db.execute(
            "SELECT * FROM personal_items WHERE owner_id=? AND item_id=? AND deleted=0",
            (owner, _uuid(item_id)),
        ).fetchone()
        # Same result for foreign, absent or deleted ID; no existence disclosure.
        if row is None:
            raise FixtureNotFound("Fixture item not found.")
        return row

    @staticmethod
    def _item_view(row: sqlite3.Row) -> dict:
        return {"id": row["item_id"], "revision": row["revision"], **_decode(row["payload"], _item)}

    def _list_items(self, db: sqlite3.Connection, owner: str) -> list[dict]:
        rows = db.execute(
            "SELECT item_id,revision,payload FROM personal_items "
            "WHERE owner_id=? AND deleted=0 ORDER BY item_id",
            (owner,),
        )
        return [self._item_view(row) for row in rows]

    def list_wardrobe(self, caller: FixtureCaller) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            row = self._owner(db, caller)
            return {
                "wardrobeRevision": row["wardrobe_revision"],
                "items": self._list_items(db, row["owner_id"]),
            }

        return self._transaction(operation)

    def get_item(self, caller: FixtureCaller, item_id: UUID) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            row = self._owner(db, caller)
            return self._item_view(self._active_row(db, row["owner_id"], item_id))

        return self._transaction(operation)

    def create_item(
        self, caller: FixtureCaller, value: dict, expected_wardrobe_revision: int
    ) -> dict:
        return self._create_item(caller, value, expected_wardrobe_revision, generated=False)

    def create_sample_top(self, caller: FixtureCaller, expected_wardrobe_revision: int) -> dict:
        """Explicit local-only action. Neither file bytes nor a source path are accepted."""
        value = {
            "name": "Generated blue tee",
            "category": "top",
            "color": "blue",
            "warmth": 1,
            "styles": ["casual"],
            "occasions": ["work"],
            "available": True,
        }
        return self._create_item(caller, value, expected_wardrobe_revision, generated=True)

    def read_sample_png(
        self, caller: FixtureCaller, item_id: UUID, *, expected_item_revision: int
    ) -> bytes:
        def operation(db: sqlite3.Connection) -> bytes:
            owner = self._owner(db, caller)
            row = self._active_row(db, owner["owner_id"], item_id)
            if row["generated_png"] is None:
                raise FixtureNotFound("Fixture item not found.")
            self._check_revision(row["revision"], expected_item_revision, 1)
            # Only the known synthetic illustration can cross the preview boundary.
            if row["generated_png"] != _generated_top_png():
                raise _invalid()
            return row["generated_png"]

        return self._transaction(operation)

    def _create_item(
        self,
        caller: FixtureCaller,
        value: dict,
        expected_wardrobe_revision: int,
        *,
        generated: bool,
    ) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            self._check_revision(owner["wardrobe_revision"], expected_wardrobe_revision)
            payload = _encode(_item(value))
            if (
                db.execute(
                    "SELECT COUNT(*) FROM personal_items WHERE owner_id=?", (owner["owner_id"],)
                ).fetchone()[0]
                >= MAX_ITEMS_PER_OWNER
            ):
                raise FixtureCapacity("Fixture item limit reached; no ID was evicted.")
            item_id = uuid4()
            # Generated IDs cannot be supplied/reused. A collision with ANY owner or tombstone
            # is rejected by the PK, not turned into an UPDATE or another owner's record.
            try:
                db.execute(
                    "INSERT INTO personal_items(item_id,owner_id,revision,deleted,payload,"
                    "generated_png) "
                    "VALUES (?,?,1,0,?,?)",
                    (
                        str(item_id),
                        owner["owner_id"],
                        payload,
                        _generated_top_png() if generated else None,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise FixtureConflict("Fixture item ID cannot be reused.") from exc
            self._bump(db, owner["owner_id"], "wardrobe")
            return {
                "wardrobeRevision": owner["wardrobe_revision"] + 1,
                "item": self._item_view(self._active_row(db, owner["owner_id"], item_id)),
            }

        return self._transaction(operation)

    def update_item(
        self,
        caller: FixtureCaller,
        item_id: UUID,
        value: dict,
        *,
        expected_wardrobe_revision: int,
        expected_item_revision: int,
    ) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            row = self._active_row(db, owner["owner_id"], item_id)
            self._check_revision(owner["wardrobe_revision"], expected_wardrobe_revision)
            self._check_revision(row["revision"], expected_item_revision, 1)
            self._item_view(row)  # Refuse an unexpected malformed stored record.
            payload = _encode(_item(value))
            db.execute(
                "UPDATE personal_items SET payload=?,generated_png=NULL,revision=revision+1 "
                "WHERE owner_id=? AND item_id=? AND deleted=0",
                (payload, owner["owner_id"], row["item_id"]),
            )
            self._bump(db, owner["owner_id"], "wardrobe")
            return {
                "wardrobeRevision": owner["wardrobe_revision"] + 1,
                "item": self._item_view(self._active_row(db, owner["owner_id"], item_id)),
            }

        return self._transaction(operation)

    def delete_item(
        self,
        caller: FixtureCaller,
        item_id: UUID,
        *,
        expected_wardrobe_revision: int,
        expected_item_revision: int,
    ) -> dict:
        """Logical payload removal and ID tombstone; not secure physical database erasure."""

        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            row = self._active_row(db, owner["owner_id"], item_id)
            self._check_revision(owner["wardrobe_revision"], expected_wardrobe_revision)
            self._check_revision(row["revision"], expected_item_revision, 1)
            self._item_view(row)
            db.execute(
                "UPDATE personal_items SET deleted=1,payload=NULL,generated_png=NULL,"
                "revision=revision+1 "
                "WHERE owner_id=? AND item_id=? AND deleted=0",
                (owner["owner_id"], row["item_id"]),
            )
            self._bump(db, owner["owner_id"], "wardrobe")
            return {
                "wardrobeRevision": owner["wardrobe_revision"] + 1,
                "deleted": {"id": row["item_id"], "revision": row["revision"] + 1},
            }

        return self._transaction(operation)

    @staticmethod
    def _profile_view(db: sqlite3.Connection, owner: sqlite3.Row) -> dict:
        row = db.execute(
            "SELECT payload FROM personal_profiles WHERE owner_id=?", (owner["owner_id"],)
        ).fetchone()
        return {
            "profileRevision": owner["profile_revision"],
            "profile": _decode(row["payload"], _profile) if row else None,
        }

    def get_profile(self, caller: FixtureCaller) -> dict:
        return self._transaction(lambda db: self._profile_view(db, self._owner(db, caller)))

    def set_profile(
        self, caller: FixtureCaller, value: dict, expected_profile_revision: int
    ) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            self._check_revision(owner["profile_revision"], expected_profile_revision)
            self._profile_view(db, owner)
            payload = _encode(_profile(value))
            db.execute(
                "INSERT INTO personal_profiles(owner_id,payload) VALUES (?,?) "
                "ON CONFLICT(owner_id) DO UPDATE SET payload=excluded.payload",
                (owner["owner_id"], payload),
            )
            self._bump(db, owner["owner_id"], "profile")
            return self._profile_view(db, self._owner(db, caller))

        return self._transaction(operation)

    def clear_profile(self, caller: FixtureCaller, expected_profile_revision: int) -> dict:
        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            self._check_revision(owner["profile_revision"], expected_profile_revision)
            self._profile_view(db, owner)
            deleted = db.execute(
                "DELETE FROM personal_profiles WHERE owner_id=?", (owner["owner_id"],)
            )
            if deleted.rowcount != 1:
                raise FixtureNotFound("Fixture profile not found.")
            self._bump(db, owner["owner_id"], "profile")
            return self._profile_view(db, self._owner(db, caller))

        return self._transaction(operation)

    def export_owner(self, caller: FixtureCaller) -> dict:
        """Own active records + payload-free tombstones in one read transaction; no file/share."""

        def operation(db: sqlite3.Connection) -> dict:
            owner = self._owner(db, caller)
            tombstones = db.execute(
                "SELECT item_id,revision FROM personal_items "
                "WHERE owner_id=? AND deleted=1 ORDER BY item_id",
                (owner["owner_id"],),
            )
            return {
                "fixtureOnly": True,
                "wardrobeRevision": owner["wardrobe_revision"],
                "items": self._list_items(db, owner["owner_id"]),
                "tombstones": [
                    {"id": row["item_id"], "revision": row["revision"]} for row in tombstones
                ],
                **self._profile_view(db, owner),
            }

        return self._transaction(operation)
