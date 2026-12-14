"""Exercise the checkout HTTP boundary without creating a session on a Stripe account."""

import os
from base64 import b64encode
from urllib.parse import parse_qsl
from uuid import UUID

import httpx
import pytest
from fastapi.testclient import TestClient

from apps.api.repository import PostgresRepository
from apps.api.schemas import PlanTier
from apps.api.settings import Settings

RETURN_URLS = {
    "success_url": "https://app.example/success?session={CHECKOUT_SESSION_ID}",
    "cancel_url": "https://app.example/cancel",
}
CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_example"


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
        pytest.fail("Checkout contacted Stripe before validating the request")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unexpected_call)


@pytest.mark.parametrize("plan", ["starter", "pro"])
def test_authenticated_checkout(
    client: TestClient, headers_a, headers_b, monkeypatch: pytest.MonkeyPatch, plan: str
):
    requests = []

    def stripe_session(self, request):
        if request.method == "GET":
            assert str(request.url) == f"https://api.stripe.com/v1/prices/price_{plan}"
            return httpx.Response(200, json=stripe_price(plan))
        requests.append(request)
        return httpx.Response(200, json={"id": "cs_test_example", "url": CHECKOUT_URL})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", stripe_session)
    for headers in (headers_a, headers_a, headers_b):
        user = headers["x-snaplist-user-id"]
        response = client.post(
            "/v1/checkout",
            headers={**headers, "Idempotency-Key": "one-checkout-attempt"},
            json={"plan": plan, **RETURN_URLS},
        )
        assert response.status_code == 200
        assert response.json() == {"session_id": "cs_test_example", "checkout_url": CHECKOUT_URL}
        request = requests[-1]
        assert request.method == "POST"
        assert str(request.url) == "https://api.stripe.com/v1/checkout/sessions"
        expected_auth = "Basic " + b64encode(b"sk_test_example:").decode()
        assert request.headers["authorization"] == expected_auth
        assert dict(parse_qsl(request.content.decode())) == {
            "mode": "subscription",
            "line_items[0][price]": f"price_{plan}",
            "line_items[0][quantity]": "1",
            "client_reference_id": user,
            "metadata[user_id]": user,
            "metadata[plan]": plan,
            "subscription_data[metadata][user_id]": user,
            "subscription_data[metadata][plan]": plan,
            **RETURN_URLS,
        }
        assert client.get("/v1/usage", headers=headers).json()["plan"] == "free"
    keys = [r.headers["Idempotency-Key"] for r in requests]
    assert keys[0] == keys[1] and keys[0] != keys[2]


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


def test_live_checkout_requires_postgres_and_verified_seller(
    client, repository, settings, monkeypatch
):
    from apps.api.tests.test_auth import SECRET, make_token

    settings.env = "production"
    settings.stripe_secret = "sk_live_example"
    settings.supabase_jwt_secret = SECRET
    body = {"plan": "starter", **RETURN_URLS}
    assert client.post("/v1/checkout", json=body).status_code == 401
    headers = {"Authorization": f"Bearer {make_token()}"}
    if not isinstance(repository, PostgresRepository):
        assert client.post("/v1/checkout", headers=headers, json=body).status_code == 503
        return

    settings.stripe_checkout_cancel_url = "http://app.example/cancel"
    insecure = {**body, "cancel_url": settings.stripe_checkout_cancel_url}
    assert client.post("/v1/checkout", headers=headers, json=insecure).status_code == 503
    settings.stripe_checkout_cancel_url = RETURN_URLS["cancel_url"]

    def stripe(self, request):
        if request.method == "GET":
            return httpx.Response(200, json={**stripe_price("starter"), "livemode": True})
        return httpx.Response(200, json={"id": "cs_live_example", "url": CHECKOUT_URL})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", stripe)
    response = client.post("/v1/checkout", headers=headers, json=body)
    assert response.status_code == 200
    assert client.get("/v1/usage", headers=headers).json()["plan"] == "free"


def test_price_check_reads_both_prices_and_hides_provider_errors(monkeypatch, capsys):
    from apps.api import stripe_prices

    calls = []

    def stripe(self, request):
        assert request.method == "GET"
        calls.append(request.url.path)
        if request.url.path.endswith("price_pro"):
            return httpx.Response(403, json={"error": "sensitive diagnostics"})
        return httpx.Response(200, json=stripe_price("starter"))

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", stripe)
    monkeypatch.setenv("STRIPE_SECRET", "sk_test_never_print")
    monkeypatch.setenv("STRIPE_PRICE_STARTER", "price_starter")
    monkeypatch.setenv("STRIPE_PRICE_PRO", "price_pro")
    assert stripe_prices.main() == 1
    assert calls == ["/v1/prices/price_starter", "/v1/prices/price_pro"]
    out, err = capsys.readouterr()
    assert "sk_test_never_print" not in out + err
    assert "sensitive diagnostics" not in out + err


@pytest.mark.parametrize(
    "bad_price",
    [
        {"livemode": True},
        {"unit_amount": 1900},
        {"active": False},
        {"currency": "eur"},
        {"recurring": None},
        {"recurring": {"interval": "year", "interval_count": 1, "usage_type": "licensed"}},
    ],
)
def test_misconfigured_price_cannot_open_checkout(client, headers_a, monkeypatch, bad_price):
    def retrieve_price(self, request):
        assert request.method == "GET", "provider must not receive a session request"
        return httpx.Response(200, json={**stripe_price("pro"), **bad_price})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", retrieve_price)
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 503


@pytest.mark.parametrize("current", [PlanTier.STARTER, PlanTier.PRO])
def test_paid_seller_cannot_start_a_second_subscription(client, repository, headers_a, current):
    repository.set_plan(UUID(headers_a["x-snaplist-user-id"]), current)
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 409
    assert client.get("/v1/usage", headers=headers_a).json()["plan"] == current.value


@pytest.mark.skipif(not os.getenv("SNAPLIST_TEST_PG"), reason="requires PostgreSQL")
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


@pytest.mark.parametrize(
    "failure", ["timeout", "rejected", "invalid_json", "missing_url", "invalid_url"]
)
def test_provider_failure(client: TestClient, headers_a, monkeypatch, failure):
    def fail(self, request):
        if request.method == "GET":
            return httpx.Response(200, json=stripe_price("pro"))
        if failure == "timeout":
            raise httpx.ReadTimeout("sensitive diagnostics")
        if failure == "rejected":
            return httpx.Response(400, json={"error": "sensitive diagnostics"})
        if failure == "invalid_json":
            return httpx.Response(200, content=b"not json")
        url = "https://[" if failure == "invalid_url" else None
        return httpx.Response(200, json={"id": "cs_test_example", "url": url})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", fail)
    response = client.post("/v1/checkout", headers=headers_a, json={"plan": "pro", **RETURN_URLS})
    assert response.status_code == 503
    assert set(response.json()) == {"error"}
    assert "sensitive diagnostics" not in response.text
