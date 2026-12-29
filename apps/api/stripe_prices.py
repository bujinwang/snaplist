"""Verify the configured Stripe prices without creating a Checkout session or charging anyone."""

import re
import sys

import httpx

from apps.api import errors
from apps.api.settings import Settings

MONTHLY_CENTS = {"starter": 1900, "pro": 4900}


def live_mode(settings: Settings) -> bool:
    # An omitted ENV defaults to local for offline development, not as
    # evidence of a deliberately isolated Stripe deployment.
    environment = settings.env.lower()
    if "env" not in settings.model_fields_set:
        raise errors.unavailable("Billing requires an explicit deployment environment.")
    if environment in {"prod", "production"}:
        if not re.fullmatch(r"(?:sk|rk)_live_[A-Za-z0-9_]+", settings.stripe_secret):
            raise errors.unavailable("Production billing requires a Stripe live server key.")
        return True
    if environment not in {"local", "test", "development", "staging"}:
        raise errors.unavailable("Billing deployment environment is not recognized.")
    if not re.fullmatch(r"(?:sk|rk)_test_[A-Za-z0-9_]+", settings.stripe_secret):
        raise errors.unavailable("Nonproduction billing requires a Stripe test server key.")
    return False


def verify_price(client: httpx.Client, plan: str, price_id: str, *, live: bool) -> None:
    if not re.fullmatch(r"price_[A-Za-z0-9_]+", price_id):
        raise errors.unavailable("Checkout requires a Stripe price ID.")
    try:
        response = client.get(f"https://api.stripe.com/v1/prices/{price_id}")
        response.raise_for_status()
        price = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise errors.unavailable("Stripe could not verify the checkout price.") from exc
    recurring = price.get("recurring") if isinstance(price, dict) else None
    if not (
        isinstance(recurring, dict)
        and price.get("id") == price_id
        and price.get("active") is True
        and price.get("livemode") is live
        and price.get("currency") == "usd"
        and price.get("unit_amount") == MONTHLY_CENTS[plan]
        and price.get("billing_scheme") == "per_unit"
        and not price.get("transform_quantity")
        and recurring.get("interval") == "month"
        and recurring.get("interval_count") == 1
        and recurring.get("usage_type") == "licensed"
    ):
        raise errors.unavailable("The Stripe price does not match the selected monthly plan.")


def main() -> int:
    settings = Settings()
    try:
        live = live_mode(settings)
        with httpx.Client(auth=(settings.stripe_secret, ""), timeout=10.0) as client:
            for plan in MONTHLY_CENTS:
                price_id = getattr(settings, f"stripe_price_{plan}")
                verify_price(client, plan, price_id, live=live)
                print(f"{plan} monthly price verified ({'live' if live else 'test'} mode).")
    except errors.ApiError as exc:
        print(exc.message, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
