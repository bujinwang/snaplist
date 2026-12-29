"""Validate hosted Checkout prerequisites; creation blocked pending durable binding."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from pydantic import HttpUrl, ValidationError

from apps.api import errors, web
from apps.api.auth import Caller, current_caller
from apps.api.billing_db import BILLING_ACTIVATION_BLOCKED, schema_ready
from apps.api.schemas import CheckoutRequest, CheckoutResponse, ErrorResponse, PlanTier
from apps.api.settings import Settings
from apps.api.stripe_prices import live_mode

router = APIRouter(prefix="/v1", tags=["billing"])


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
    summary="Hosted Stripe subscription Checkout (activation held)",
)
def create_checkout(
    body: CheckoutRequest,
    request: Request,
    caller: Caller = Depends(current_caller),
) -> CheckoutResponse:
    settings = web.settings_of(request)
    _checkout_price(settings, body)
    live = live_mode(settings)
    if not caller.verified and live:
        raise errors.unavailable("Production billing requires verified seller identity.")
    if live:
        for target in (body.success_url, body.cancel_url):
            try:
                url = HttpUrl(target)
            except ValidationError as exc:
                raise errors.unavailable("Invalid checkout return URL.") from exc
            if url.scheme != "https" or url.username or url.password:
                raise errors.unavailable("Live checkout requires HTTPS return URLs.")
    repository = web.repository_of(request)
    if not schema_ready(repository, live=live):
        raise errors.unavailable("The billing database is not ready for checkout.")
    if repository.get_plan(caller.user_id) != PlanTier.FREE:
        raise errors.conflict("This seller already has a paid subscription.")
    # Distinct caller-supplied attempt IDs can create duplicate recurring
    # subscriptions before any webhook arrives. Do not contact Stripe until
    # durable reservation, exact session/subscription/account/price binding,
    # and reviewed ordering/reconciliation are implemented. No runtime flag
    # bypass and no success-shaped placeholder.
    raise errors.unavailable(BILLING_ACTIVATION_BLOCKED)
