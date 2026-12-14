"""Exercise the checkout HTTP boundary without creating a session on a Stripe account."""

from base64 import b64encode
from urllib.parse import parse_qsl

import httpx
import pytest
from fastapi.testclient import TestClient

from apps.api.settings import Settings

RETURN_URLS = {
    "success_url": "https://app.example/success?session={CHECKOUT_SESSION_ID}",
    "cancel_url": "https://app.example/cancel",
}
CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_example"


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


@pytest.mark.parametrize(
    "failure", ["timeout", "rejected", "invalid_json", "missing_url", "invalid_url"]
)
def test_provider_failure(client: TestClient, headers_a, monkeypatch, failure):
    def fail(self, request):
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
