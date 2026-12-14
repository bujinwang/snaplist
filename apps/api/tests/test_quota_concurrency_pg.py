"""Cross-connection quota and idempotency races, proven on Postgres.

`PostgresRepository.transaction()` runs at READ COMMITTED and the enqueue path is read-then-write:
`spend_one` reads the quota balance and then appends a ledger row, and `create_item` reads the
idempotency key and then creates an item + job and stores the key. With two API processes
(uvicorn `--workers N`, two replicas) each process has its own connection, so both can read
`used=2` for a free limit of 3 and both spend, ending at 4; and two retries of the same
`Idempotency-Key` can both miss and both create.

`Repository.lock_user_for_write` closes both windows with a transaction-scoped advisory lock
keyed on the user id. These tests model two processes with two `PostgresRepository` instances
(two connections) and a `threading.Barrier`, and call the same primitive the routers call.

Skipped unless `SNAPLIST_TEST_PG` is set. SQLite needs no equivalent test: there is one
connection, `begin immediate`, and an `RLock`, so its writers are already serial.
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Callable, Iterator
from uuid import UUID

import pytest

from apps.api import usage
from apps.api.repository import PostgresRepository, Repository, UsageEventRecord
from apps.api.schemas import JobKind, JobState

PG_URL = os.environ.get("SNAPLIST_TEST_PG")
pytestmark = pytest.mark.skipif(not PG_URL, reason="SNAPLIST_TEST_PG not set")

# Keep collection honest on a lean checkout: "URL set but driver missing" must skip this module
# rather than abort the whole run (same reason as test_rls_isolation_pg.py).
if PG_URL:
    pytest.importorskip(
        "psycopg",
        reason="SNAPLIST_TEST_PG is set but psycopg is not installed (uv sync --group pg)",
    )

USER = UUID("77777777-7777-4777-8777-777777777777")
CREATE_ENDPOINT = "POST /v1/items"
#: Generous: a deadlock or a lock that is never released must fail the test, not hang it.
JOIN_TIMEOUT = 10.0
LIMITS = usage.PlanLimits(free=3, starter=100, pro=400)


@pytest.fixture
def connections() -> Iterator[tuple[PostgresRepository, PostgresRepository]]:
    """Two connections to the same scratch database — the two "processes"."""
    assert PG_URL is not None  # the module is skipped otherwise
    first = PostgresRepository(PG_URL)
    second = PostgresRepository(PG_URL)
    try:
        first.truncate_all()
        yield first, second
    finally:
        first.close()
        second.close()


def _used(repository: Repository) -> int:
    start, end = usage.period_for()
    return repository.quota_units_used(USER, start=start, end=end)


def _seed_spend(repository: Repository, units: int) -> None:
    """Pre-seed real ledger rows (and their items/jobs) through the public API."""
    for _ in range(units):
        item = repository.create_item(user_id=USER)
        job = repository.create_job(item_id=item.id, user_id=USER, kind=JobKind.FULL)
        usage.spend_one(repository, USER, job_id=job.id, item_id=item.id, limits=LIMITS)


def _run_together(
    attempts: list[tuple[Repository, Callable[[Repository], object]]],
) -> list[object]:
    """Start one callable per connection at a barrier; return each result or exception."""
    barrier = threading.Barrier(len(attempts))
    results: list[object] = [None] * len(attempts)

    def run(index: int, repository: Repository, work: Callable[[Repository], object]) -> None:
        barrier.wait(timeout=JOIN_TIMEOUT)
        try:
            results[index] = work(repository)
        except BaseException as exc:  # noqa: BLE001 - reported by the caller's assertions
            results[index] = exc

    threads = [
        threading.Thread(target=run, args=(index, repository, work), daemon=True)
        for index, (repository, work) in enumerate(attempts)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=JOIN_TIMEOUT)
    assert not any(thread.is_alive() for thread in threads), (
        "a thread never finished: the advisory lock may have been held past its transaction"
    )
    return results


# ---------------------------------------------------------------------------------------
# The quota read-check-write
# ---------------------------------------------------------------------------------------
def test_two_connections_cannot_spend_past_the_free_ceiling(
    connections: tuple[PostgresRepository, PostgresRepository],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Free limit 3, pre-seeded at 2, two concurrent spends: exactly one may win.

    Without the lock both connections read `used=2` before either commits and both append
    `item_enqueued`, leaving `used=4`. With it, the second transaction reads 3 and raises.

    `spend_one` reads the balance and then appends. The monkeypatch below widens only that
    real window (a short sleep *inside* the append, after the read) so the race is observable
    on every run instead of depending on scheduler luck. It does not create the window: the
    window is the defect. With the advisory lock the second transaction cannot reach either
    step until the first commits, so the delay costs one wait, never correctness.
    """
    first, second = connections
    _seed_spend(first, LIMITS.free - 1)
    assert _used(first) == LIMITS.free - 1

    prepared: list[tuple[Repository, Callable[[Repository], object]]] = []
    for repository in (first, second):
        item = repository.create_item(user_id=USER)
        job = repository.create_job(item_id=item.id, user_id=USER, kind=JobKind.FULL)

        def spend(repo: Repository, item_id: UUID = item.id, job_id: UUID = job.id) -> str:
            with repo.transaction():
                repo.lock_user_for_write(USER)
                usage.spend_one(repo, USER, job_id=job_id, item_id=item_id, limits=LIMITS)
            return "spent"

        prepared.append((repository, spend))

    original_append = PostgresRepository.append_usage_event

    def slow_append(repository: PostgresRepository, event: UsageEventRecord) -> None:
        if event.event == usage.EVENT_ITEM_ENQUEUED:
            time.sleep(0.25)
        original_append(repository, event)

    monkeypatch.setattr(PostgresRepository, "append_usage_event", slow_append)
    results = _run_together(prepared)

    spent = [result for result in results if result == "spent"]
    rejected = [result for result in results if isinstance(result, usage.QuotaExceeded)]
    assert len(spent) == 1, results
    assert len(rejected) == 1, results
    assert _used(first) == LIMITS.free, "the ledger must stop at the ceiling, never exceed it"


# ---------------------------------------------------------------------------------------
# The idempotency miss-create-store
# ---------------------------------------------------------------------------------------
def _create_like_router(repository: Repository, key: str) -> tuple[UUID, UUID]:
    """The create transaction's shape, without FastAPI/storage: lock → lookup → create → spend.

    This is deliberately the router's body, not a mock of it. If the router's ordering changes,
    this test should change with it; the point is that the primitive it relies on serializes
    the miss-create-store window.
    """
    with repository.transaction():
        repository.lock_user_for_write(USER)
        replay = repository.get_idempotent_item(key, user_id=USER, endpoint=CREATE_ENDPOINT)
        if replay is not None:
            return replay
        item = repository.create_item(user_id=USER)
        job = repository.create_job(item_id=item.id, user_id=USER, kind=JobKind.FULL)
        usage.spend_one(repository, USER, job_id=job.id, item_id=item.id, limits=LIMITS)
        repository.store_idempotent_item(
            key, user_id=USER, endpoint=CREATE_ENDPOINT, item_id=item.id, job_id=job.id
        )
        return item.id, job.id


def test_two_connections_with_one_key_create_one_item_and_one_spend(
    connections: tuple[PostgresRepository, PostgresRepository],
) -> None:
    """Two concurrent retries of the same `Idempotency-Key` must agree and spend once."""
    first, second = connections
    key = "concurrent-create-key"

    results = _run_together(
        [(first, lambda repo: _create_like_router(repo, key)),
         (second, lambda repo: _create_like_router(repo, key))]
    )

    assert all(isinstance(result, tuple) for result in results), results
    assert results[0] == results[1], (
        "both retries must return the item and job the first one created "
        f"(second wrote over the key?): {results}"
    )
    jobs = [job for job in first.list_jobs_by_state(JobState.QUEUED) if job.user_id == USER]
    assert len(jobs) == 1, f"one key must create one item/job, got {len(jobs)}"
    assert _used(first) == 1, "one key must spend exactly one unit"
    assert (
        first.get_idempotent_item(key, user_id=USER, endpoint=CREATE_ENDPOINT) == results[0]
    )
