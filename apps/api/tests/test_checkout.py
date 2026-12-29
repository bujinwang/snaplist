"""Billing activation hold: no Stripe creation until durable reservation/binding."""

import os
from uuid import UUID

import httpx
import pytest
from fastapi.testclient import TestClient

from apps.api import billing_db, errors, stripe_prices
from apps.api.repository import PostgresRepository
from apps.api.schemas import PlanTier
from apps.api.settings import Settings

RETURN_URLS = {
    "success_url": "https://app.example/success?session={CHECKOUT_SESSION_ID}",
    "cancel_url": "https://app.example/cancel",
}


def stripe_price(plan: str) -> dict:
    return {
        "id": f"price_{plan}",
        "active": True,
        "livemode": False,
        "currency": "usd",
        "unit_amount": 1900 if plan == "starter" else 4900,
        "billing_scheme": "per_unit",
        "recurring": {"interval": "month", "interval_count": 1, "usage_type": "licensed"},
    }


@pytest.fixture(autouse=True)
def configure_stripe(settings: Settings, monkeypatch: pytest.MonkeyPatch):
    settings.stripe_secret = "sk_test_example"
    settings.stripe_webhook_secret = "whsec_example"
    settings.stripe_price_starter = "price_starter"
    settings.stripe_price_pro = "price_pro"
    settings.stripe_checkout_success_url = RETURN_URLS["success_url"]
    settings.stripe_checkout_cancel_url = RETURN_URLS["cancel_url"]

    def unexpected_call(self, request):
        pytest.fail("Billing activation hold must prevent every Stripe HTTP request")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unexpected_call)


@pytest.mark.parametrize("plan", ["starter", "pro"])
def test_distinct_or_replayed_attempts_cannot_start_subscriptions(
    client: TestClient, headers_a, headers_b, plan: str,
):
    for headers, attempt in ((headers_a, "attempt-1"), (headers_a, "attempt-1"),
                             (headers_a, "attempt-2"), (headers_b, "attempt-1"),
                             (headers_a, None)):
        response = client.post(
            "/v1/checkout",
            headers={**headers, **({"Idempotency-Key": attempt} if attempt else {})},
            json={"plan": plan, **RETURN_URLS},
        )
        assert response.status_code == 503
        assert response.json()["error"]["message"] == billing_db.BILLING_ACTIVATION_BLOCKED
        assert set(response.json()) == {"error"}
        assert client.get("/v1/usage", headers=headers).json()["plan"] == "free"


def test_checkout_requires_auth_and_trusted_return_urls(client: TestClient, headers_a):
    body = {"plan": "starter", **RETURN_URLS}
    assert client.post("/v1/checkout", json=body).status_code == 401
    for field in RETURN_URLS:
        response = client.post(
            "/v1/checkout", headers=headers_a, json={**body, field: "https://other.example"}
        )
        assert response.status_code == 400


def test_checkout_refuses_live_key_in_development(client: TestClient, headers_a, settings):
    settings.stripe_secret = "sk_live_example"
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 503
    assert "test server key" in response.json()["error"]["message"]


@pytest.mark.parametrize("key", ["sk_test_example", "rk_test_example", "sk_live_example"])
def test_production_checkout_refuses_test_key_and_holds_live_key(
    client, repository, settings, key,
):
    from apps.api.tests.test_auth import SECRET, make_token

    settings.env = "production"
    settings.stripe_secret = key
    settings.supabase_jwt_secret = SECRET
    body = {"plan": "starter", **RETURN_URLS}
    assert client.post("/v1/checkout", json=body).status_code == 401
    headers = {"Authorization": f"Bearer {make_token()}"}
    response = client.post("/v1/checkout", headers=headers, json=body)
    assert response.status_code == 503
    message = response.json()["error"]["message"]
    if "_test_" in key:
        assert "live server key" in message
        assert client.get("/readyz").json()["billing_mode_ready"] is False
    elif not isinstance(repository, PostgresRepository):
        assert "billing database" in message
    else:
        assert message == billing_db.BILLING_ACTIVATION_BLOCKED
    assert client.get("/readyz").json()["ready"] is False
    assert client.get("/readyz").json()["billing_activation_ready"] is False
    assert client.get("/v1/usage", headers=headers).json()["plan"] == "free"


def test_live_return_url_requires_https_before_activation(client, settings):
    from apps.api.tests.test_auth import SECRET, make_token

    settings.env = "production"
    settings.stripe_secret = "sk_live_example"
    settings.supabase_jwt_secret = SECRET
    settings.stripe_checkout_cancel_url = "http://app.example/cancel"
    headers = {"Authorization": f"Bearer {make_token()}"}
    response = client.post(
        "/v1/checkout", headers=headers,
        json={"plan": "starter", **RETURN_URLS, "cancel_url": settings.stripe_checkout_cancel_url},
    )
    assert response.status_code == 503
    assert "HTTPS return URLs" in response.json()["error"]["message"]


@pytest.mark.parametrize("environment,key,expected", [
    ("production", "sk_live_example", True),
    ("prod", "rk_live_example", True),
    ("local", "sk_test_example", False),
    ("test", "rk_test_example", False),
    ("development", "sk_test_example", False),
    ("staging", "rk_test_example", False),
    ("production", "sk_test_example", None),
    ("prod", "rk_test_example", None),
    ("local", "sk_live_example", None),
    ("staging", "rk_live_example", None),
    ("typo", "sk_test_example", None),
    ("test", "pk_test_example", None),
    ("test", "sk_test_", None),
    ("test", "sk_test_example\n", None),
])
def test_explicit_environment_and_server_key_must_match(environment, key, expected):
    settings = Settings(env=environment, stripe_secret=key)
    if expected is None:
        with pytest.raises(errors.ApiError) as rejected:
            stripe_prices.live_mode(settings)
        assert rejected.value.status_code == 503
        assert key not in rejected.value.message
    else:
        assert stripe_prices.live_mode(settings) is expected


def test_ambiguous_default_env_is_not_test_billing_consent(monkeypatch):
    monkeypatch.delenv("ENV", raising=False)
    settings = Settings(_env_file=None, stripe_secret="sk_test_example")
    assert "env" not in settings.model_fields_set
    with pytest.raises(errors.ApiError, match="explicit deployment environment"):
        stripe_prices.live_mode(settings)


def test_price_check_reads_both_prices_and_hides_provider_errors(monkeypatch, capsys):
    calls = []

    def stripe(self, request):
        assert request.method == "GET"
        calls.append(request.url.path)
        if request.url.path.endswith("price_pro"):
            return httpx.Response(403, json={"error": "sensitive diagnostics"})
        return httpx.Response(200, json=stripe_price("starter"))

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", stripe)
    monkeypatch.setenv("ENV", "test")
    monkeypatch.setenv("STRIPE_SECRET", "sk_test_never_print")
    monkeypatch.setenv("STRIPE_PRICE_STARTER", "price_starter")
    monkeypatch.setenv("STRIPE_PRICE_PRO", "price_pro")
    assert stripe_prices.main() == 1
    assert calls == ["/v1/prices/price_starter", "/v1/prices/price_pro"]
    out, err = capsys.readouterr()
    assert "sk_test_never_print" not in out + err
    assert "sensitive diagnostics" not in out + err


@pytest.mark.parametrize("bad_price", [
    {"livemode": True},
    {"unit_amount": 1900},
    {"active": False},
    {"currency": "eur"},
    {"recurring": None},
    {"recurring": {"interval": "year", "interval_count": 1, "usage_type": "licensed"}},
])
def test_misconfigured_price_rejected_by_read_only_helper(bad_price):
    def retrieve_price(request):
        assert request.method == "GET"
        return httpx.Response(200, json={**stripe_price("pro"), **bad_price})

    with httpx.Client(transport=httpx.MockTransport(retrieve_price)) as client:
        with pytest.raises(errors.ApiError, match="does not match"):
            stripe_prices.verify_price(client, "pro", "price_pro", live=False)


def test_valid_price_helper_is_read_only():
    def retrieve_price(request):
        assert request.method == "GET"
        return httpx.Response(200, json=stripe_price("pro"))

    with httpx.Client(transport=httpx.MockTransport(retrieve_price)) as client:
        stripe_prices.verify_price(client, "pro", "price_pro", live=False)


@pytest.mark.parametrize("current", [PlanTier.STARTER, PlanTier.PRO])
def test_paid_seller_cannot_start_a_second_subscription(client, repository, headers_a, current):
    repository.set_plan(UUID(headers_a["x-snaplist-user-id"]), current)
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 409
    assert client.get("/v1/usage", headers=headers_a).json()["plan"] == current.value


@pytest.mark.skipif(not os.getenv("SNAPLIST_TEST_PG"), reason="requires disposable PostgreSQL")
def test_checkout_waits_for_receipt_migration(client, repository, headers_a):
    if not isinstance(repository, PostgresRepository):
        pytest.skip("PostgreSQL migration")
    import psycopg

    with psycopg.connect(os.environ["SNAPLIST_TEST_PG"], autocommit=True) as db:
        db.execute("alter table public.stripe_webhook_receipts rename to pending_receipts")
        try:
            response = client.post(
                "/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS}
            )
            assert response.status_code == 503
            assert client.get("/readyz").json()["billing_schema_ready"] is False
        finally:
            db.execute("alter table public.pending_receipts rename to stripe_webhook_receipts")
    assert client.get("/readyz").json()["billing_schema_ready"] is True
    assert client.get("/readyz").json()["billing_activation_ready"] is False


def test_schema_probe_exception_is_sanitized_and_fail_closed(
    client, repository, headers_a, monkeypatch
):
    def fail(*args, **kwargs):
        raise RuntimeError("sensitive database connection details")

    monkeypatch.setattr(repository, "billing_schema_ready", fail)
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 503
    assert "sensitive" not in response.text
    readiness = client.get("/readyz")
    assert readiness.status_code == 200
    assert readiness.json()["billing_schema_ready"] is False
    assert readiness.json()["ready"] is False
    assert "sensitive" not in readiness.text
