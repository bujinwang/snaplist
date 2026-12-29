"""Verify real local HMAC but hold every billing state mutation/receipt."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from apps.api import billing_db
from apps.api.main import create_app
from apps.api.repository import SqliteRepository
from apps.api.schemas import PlanTier
from apps.api.settings import Settings

TEST_SECRET = "whsec_test_known_secret"
USER = UUID("33333333-3333-4333-8333-333333333333")
USER_HEADERS = {"x-snaplist-user-id": str(USER)}


@pytest.fixture
def webhook_client() -> TestClient:
    settings = Settings(env="local", supabase_jwt_secret="", stripe_webhook_secret=TEST_SECRET)
    repository = SqliteRepository(":memory:")
    app = create_app(repository=repository, settings=settings)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        repository.close()


@pytest.fixture
def no_secret_client() -> TestClient:
    settings = Settings(env="local", supabase_jwt_secret="")
    repository = SqliteRepository(":memory:")
    app = create_app(repository=repository, settings=settings)
    try:
        with TestClient(app) as client:
            yield client
    finally:
        repository.close()


def _sign(payload: bytes, *, timestamp: int | None = None) -> str:
    stamp = timestamp if timestamp is not None else int(time.time())
    digest = hmac.new(
        TEST_SECRET.encode(), f"{stamp}.".encode() + payload, hashlib.sha256
    ).hexdigest()
    return f"t={stamp},v1={digest}"


def _event(event_type="checkout.session.completed", *, plan="pro", event_id=None, fields=None):
    return {
        "id": event_id or f"evt_{uuid4().hex}",
        "type": event_type,
        "livemode": False,
        "data": {"object": {
            "id": "cs_test_fixture",
            "payment_status": "paid",
            "mode": "subscription",
            "client_reference_id": str(USER),
            "metadata": {"user_id": str(USER), "plan": plan},
            **(fields or {}),
        }},
    }


def _deliver(client, event):
    payload = json.dumps(event).encode()
    return client.post("/v1/webhooks/stripe", content=payload,
                       headers={"Stripe-Signature": _sign(payload)})


def test_missing_secret_returns_503_and_names_credential(no_secret_client: TestClient):
    response = no_secret_client.post("/v1/webhooks/stripe", content=b"{}")
    assert response.status_code == 503
    assert response.json()["error"]["details"]["missing_credential"] == "stripe_webhook_secret"


@pytest.mark.parametrize("key,mode,status", [
    ("", False, 503),
    ("sk_test_example", False, 503),
    ("rk_test_example", False, 503),
    ("sk_live_example", False, 400),
    ("sk_live_example", True, 503),
])
def test_signed_sandbox_or_live_event_cannot_change_production_plan_or_consume_receipt(
    client, settings, repository, key, mode, status,
):
    settings.env = "production"
    settings.stripe_webhook_secret = TEST_SECRET
    settings.stripe_secret = key
    event = {**_event(), "livemode": mode}
    response = _deliver(client, event)
    assert response.status_code == status
    assert repository.get_plan(USER) == PlanTier.FREE
    assert repository.claim_stripe_event(event["id"]) is True


@pytest.mark.parametrize("event_type,fields", [
    ("checkout.session.completed", {"payment_status": "paid"}),
    ("checkout.session.completed", {"payment_status": "unpaid"}),
    ("checkout.session.completed", {"mode": "payment"}),
    ("checkout.session.async_payment_succeeded", {}),
    ("checkout.session.expired", {}),
    ("customer.subscription.updated", {"status": "active"}),
    ("customer.subscription.updated", {"status": "incomplete"}),
    ("customer.subscription.deleted", {}),
    ("invoice.paid", {"parent": {"subscription_details": {"metadata": {
        "user_id": str(USER), "plan": "pro",
    }}}}),
    ("invoice.paid", {"subscription_details": {"metadata": {"user_id": str(USER), "plan": "pro"}}}),
])
def test_signed_event_is_not_a_binding_or_receipt(event_type, fields, webhook_client):
    event = _event(event_type, fields=fields)
    for _ in range(2):
        response = _deliver(webhook_client, event)
        assert response.status_code == 503
        assert response.json()["error"]["message"] == billing_db.BILLING_ACTIVATION_BLOCKED
    repository = webhook_client.app.state.repository
    assert webhook_client.get("/v1/usage", headers=USER_HEADERS).json()["plan"] == "free"
    assert repository.claim_stripe_event(event["id"]) is True


def test_bad_or_stale_signature_is_400_and_grants_nothing(webhook_client):
    payload = json.dumps(_event()).encode()
    for signature in (None, "t=1,v1=deadbeef", _sign(payload, timestamp=int(time.time()) - 301)):
        response = webhook_client.post(
            "/v1/webhooks/stripe", content=payload,
            headers={"Stripe-Signature": signature} if signature else {},
        )
        assert response.status_code == 400
        assert response.json()["error"]["code"] == "invalid_request"
    assert webhook_client.get("/v1/usage", headers=USER_HEADERS).json()["plan"] == "free"


def test_livemode_must_be_explicit_even_in_local_offline_fixture(webhook_client):
    event = _event()
    del event["livemode"]
    assert _deliver(webhook_client, event).status_code == 503
    assert _deliver(webhook_client, {**event, "livemode": True}).status_code == 503
    assert webhook_client.app.state.repository.claim_stripe_event(event["id"]) is True


def test_existing_paid_plan_is_not_downgraded_by_unbound_old_subscription(webhook_client):
    repository = webhook_client.app.state.repository
    repository.set_plan(USER, PlanTier.PRO)
    event = _event("customer.subscription.deleted", event_id="evt_stale_cancellation")
    assert _deliver(webhook_client, event).status_code == 503
    assert repository.get_plan(USER) == PlanTier.PRO
    assert repository.claim_stripe_event(event["id"]) is True


def test_reopening_database_does_not_consume_unbound_event_or_change_plan(tmp_path):
    path = str(tmp_path / "restart.db")
    settings = Settings(env="local", supabase_jwt_secret="", stripe_webhook_secret=TEST_SECRET)
    event = _event(event_id="evt_unbound")
    for _ in range(2):
        repository = SqliteRepository(path)
        try:
            with TestClient(create_app(repository=repository, settings=settings)) as client:
                assert _deliver(client, event).status_code == 503
                assert repository.get_plan(USER) == PlanTier.FREE
        finally:
            repository.close()
    reopened = SqliteRepository(path)
    try:
        assert reopened.claim_stripe_event(event["id"]) is True
    finally:
        reopened.close()


def test_webhook_db_probe_exception_fails_closed(repository, settings, monkeypatch):
    settings.stripe_webhook_secret = TEST_SECRET
    event = _event()

    def fail(*args, **kwargs):
        raise RuntimeError("sensitive database connection details")

    with TestClient(create_app(repository=repository, settings=settings)) as client:
        monkeypatch.setattr(repository, "billing_schema_ready", fail)
        response = _deliver(client, event)
        assert response.status_code == 503
        assert "sensitive" not in response.text
        assert repository.get_plan(USER) == PlanTier.FREE
        assert repository.claim_stripe_event(event["id"]) is True
