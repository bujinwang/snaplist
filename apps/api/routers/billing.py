"""Create a hosted Stripe Checkout session for the authenticated seller (E8-T1)."""

from __future__ import annotations

from hashlib import sha256

import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import HttpUrl, ValidationError

from apps.api import errors, web
from apps.api.auth import Caller, current_caller
from apps.api.schemas import CheckoutRequest, CheckoutResponse, ErrorResponse, PlanTier
from apps.api.settings import Settings
from apps.api.stripe_prices import live_mode, verify_price

router = APIRouter(prefix="/v1", tags=["billing"])
STRIPE_SESSIONS_URL = "https://api.stripe.com/v1/checkout/sessions"


def _checkout_price(settings: Settings, body: CheckoutRequest) -> str:
    price_setting = f"stripe_price_{body.plan}"
    for name in (
        "stripe_secret",
        "stripe_webhook_secret",
        price_setting,
        "stripe_checkout_success_url",
        "stripe_checkout_cancel_url",
    ):
        if not getattr(settings, name):
            raise errors.ApiError(
                errors.STATUS_NOT_IMPLEMENTED,
                errors.ErrorCode.NOT_IMPLEMENTED,
                "Checkout is not configured on this deployment.",
                details={errors.DETAIL_MISSING_CREDENTIAL: name, "ticket": "E8-T1"},
            )
    if (
        body.success_url != settings.stripe_checkout_success_url
        or body.cancel_url != settings.stripe_checkout_cancel_url
    ):
        raise errors.bad_request("Use the configured checkout return URLs.")
    return getattr(settings, price_setting)


@router.post(
    "/checkout",
    response_model=CheckoutResponse,
    responses={code: {"model": ErrorResponse} for code in (409, 501, 503)},
    summary="Create a hosted Stripe subscription checkout session",
)
def create_checkout(
    body: CheckoutRequest,
    request: Request,
    caller: Caller = Depends(current_caller),
) -> CheckoutResponse:
    settings = web.settings_of(request)
    price_id = _checkout_price(settings, body)
    live = live_mode(settings)
    if live:
        for target in (body.success_url, body.cancel_url):
            try:
                url = HttpUrl(target)
            except ValidationError as exc:
                raise errors.unavailable("Invalid checkout return URL.") from exc
            if url.scheme != "https" or url.username or url.password:
                raise errors.unavailable("Live checkout requires HTTPS return URLs.")
    repository = web.repository_of(request)
    if not repository.billing_schema_ready(live=live):
        raise errors.unavailable("The billing database is not ready for checkout.")
    if repository.get_plan(caller.user_id) != PlanTier.FREE:
        raise errors.conflict("This seller already has a paid subscription.")
    user_id = str(caller.user_id)
    form = {
        "mode": "subscription",
        "line_items[0][price]": price_id,
        "line_items[0][quantity]": "1",
        "success_url": body.success_url,
        "cancel_url": body.cancel_url,
        "client_reference_id": user_id,
        "metadata[user_id]": user_id,
        "metadata[plan]": body.plan,
        "subscription_data[metadata][user_id]": user_id,
        "subscription_data[metadata][plan]": body.plan,
    }
    headers = {}
    attempt = request.headers.get("Idempotency-Key")
    if attempt:
        # Stripe scopes keys to the merchant. Two sellers can supply the same attempt id.
        headers["Idempotency-Key"] = sha256(f"checkout:{user_id}:{attempt}".encode()).hexdigest()
    try:
        with httpx.Client(auth=(settings.stripe_secret, ""), timeout=10.0) as client:
            verify_price(client, body.plan, price_id, live=live)
            response = client.post(STRIPE_SESSIONS_URL, data=form, headers=headers)
            response.raise_for_status()
            session = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise errors.unavailable("Stripe could not create the checkout session.") from exc
    if not isinstance(session, dict):
        raise errors.unavailable("Stripe returned an incomplete checkout session.")
    session_id = session.get("id")
    url = session.get("url")
    if (
        not isinstance(session_id, str)
        or not session_id.startswith("cs_")
        or not isinstance(url, str)
    ):
        raise errors.unavailable("Stripe returned an incomplete checkout session.")
    try:
        checkout_url = HttpUrl(url)
    except ValidationError as exc:
        raise errors.unavailable("Stripe returned an invalid checkout URL.") from exc
    if checkout_url.scheme != "https":
        raise errors.unavailable("Stripe returned an invalid checkout URL.")
    return CheckoutResponse(session_id=session_id, checkout_url=url)
