"""Stripe webhook verification boundary (E8-T2).

The raw-body HMAC and timestamp are verified before inspecting event mode.
Signed events are deliberately not acknowledged or persisted as processed:
PR79 has no authoritative session/subscription/account/price binding or
ordering ledger. Until reviewed, no signed event may grant/downgrade access.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from apps.api import errors, web
from apps.api.auth import AuthMode, resolve_auth_mode
from apps.api.billing_db import BILLING_ACTIVATION_BLOCKED, schema_ready
from apps.api.schemas import ErrorResponse
from apps.api.stripe_prices import live_mode

router = APIRouter(prefix="/v1", tags=["billing"])

#: Tolerance for the `t=` timestamp in the signature header, to reject replayed/old payloads.
_SIGNATURE_TOLERANCE_SECONDS = 300

#: apps/api/BLOCKED.md — written when the webhook is hit without a configured secret.
_BLOCKED_PATH = Path(__file__).resolve().parent.parent / "BLOCKED.md"
_BLOCKED_MARKER = "<!-- e8-stripe-webhook-blocked -->"


class WebhookError(Exception):
    """Raised when a webhook payload cannot be verified or parsed (never a 2xx)."""


def _parse_signature_header(header: str | None) -> tuple[str, list[str]] | None:
    """Split `Stripe-Signature` into `(timestamp, [signatures])`, or None if unusable."""
    if not header:
        return None
    timestamp: str | None = None
    signatures: list[str] = []
    for item in header.split(","):
        key, separator, value = item.partition("=")
        if not separator:
            continue
        key = key.strip()
        value = value.strip()
        if key == "t":
            timestamp = value
        elif key == "v1" and value:
            signatures.append(value)
    if timestamp is None or not signatures:
        return None
    return timestamp, signatures


def verify_stripe_signature(secret: str, header: str | None, payload: bytes) -> None:
    """Verify a `Stripe-Signature` header against `payload`.

    Raises `WebhookError` on a missing/malformed header, an expired timestamp, or a signature
    that does not match. Constant-time comparison; no network access.
    """
    parsed = _parse_signature_header(header)
    if parsed is None:
        raise WebhookError("missing or malformed Stripe-Signature header")
    timestamp, signatures = parsed
    try:
        stamp = int(timestamp)
    except ValueError as exc:
        raise WebhookError("invalid timestamp in Stripe-Signature") from exc
    now = int(time.time())
    if abs(now - stamp) > _SIGNATURE_TOLERANCE_SECONDS:
        raise WebhookError("Stripe-Signature timestamp outside tolerance")
    signed = f"{timestamp}.".encode("ascii") + payload
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    if not any(hmac.compare_digest(expected, candidate) for candidate in signatures):
        raise WebhookError("signature verification failed")


def construct_event(secret: str, header: str | None, payload: bytes) -> dict[str, object]:
    """Verify and parse a webhook body. Returns the Stripe event, or raises `WebhookError`."""
    verify_stripe_signature(secret, header, payload)
    try:
        event = json.loads(payload)
    except json.JSONDecodeError as exc:
        raise WebhookError("webhook body is not valid JSON") from exc
    if not isinstance(event, dict):
        raise WebhookError("webhook body is not a JSON object")
    event_id = event.get("id")
    event_type = event.get("type")
    if not isinstance(event_id, str) or not isinstance(event_type, str):
        raise WebhookError("webhook body is missing id/type")
    return event


def ensure_blocked_md() -> None:
    """Idempotently record that real E8 webhook acceptance is blocked on Stripe keys.

    Writes/ appends `apps/api/BLOCKED.md` the first time it is needed; subsequent calls are
    no-ops so a deployment that loses its secret does not spam the file. Best-effort: a write
    failure must never fail a request.
    """
    try:
        existing = _BLOCKED_PATH.read_text(encoding="utf-8") if _BLOCKED_PATH.exists() else ""
    except OSError:
        existing = ""
    if _BLOCKED_MARKER in existing:
        return
    block = _BLOCKED_BODY.format(marker=_BLOCKED_MARKER)
    new_content = (
        (existing.rstrip() + "\n\n" + block).strip() + "\n" if existing.strip() else block
    )
    try:
        _BLOCKED_PATH.write_text(new_content, encoding="utf-8")
    except OSError:
        pass


_BLOCKED_BODY = """\
# Stripe webhook acceptance

{marker}

Configure STRIPE_WEBHOOK_SECRET for this endpoint. See docs/RUNBOOK.md section 3 for Stripe
sandbox setup and checkout acceptance.
"""


@router.post(
    "/webhooks/stripe",
    responses={400: {"model": ErrorResponse}, 503: {"model": ErrorResponse}},
    summary="Verify a Stripe webhook; subscription dispatch blocked pending safety review",
)
async def stripe_webhook(request: Request) -> JSONResponse:
    """Authenticate Stripe delivery; never grant a plan or claim a receipt yet."""
    settings = web.settings_of(request)
    secret = settings.stripe_webhook_secret
    if not secret:
        # Honest refusal: webhooks are disabled without the signing secret.
        ensure_blocked_md()
        raise errors.unavailable(
            "Stripe webhooks are not configured on this deployment; the webhook receiver is "
            "disabled until STRIPE_WEBHOOK_SECRET is set.",
            details={errors.DETAIL_MISSING_CREDENTIAL: "stripe_webhook_secret"},
        )

    payload = await request.body()
    try:
        event = construct_event(secret, request.headers.get("stripe-signature"), payload)
    except WebhookError as exc:
        # 400, never 200: an unverified webhook must never be treated as verified.
        message = exc.args[0] if exc.args else "rejected"
        raise errors.bad_request(
            f"Webhook signature invalid: {message}",
            details={"reason": "webhook_signature_invalid"},
        ) from exc

    # A signed sandbox event must never change a live seller. Only the explicit
    # local development mode supports offline webhook fixtures without a key.
    live = False
    if settings.stripe_secret:
        live = live_mode(settings)
        if event.get("livemode") is not live:
            raise errors.bad_request("Stripe event mode does not match this deployment.")
    elif (
        "env" not in settings.model_fields_set
        or resolve_auth_mode(settings) != AuthMode.LOCAL_DEV
        or event.get("livemode") is not False
    ):
        raise errors.unavailable("Configure the Stripe key to verify the webhook mode.")

    repository = web.repository_of(request)
    if not schema_ready(repository, live=live):
        raise errors.unavailable("The billing database is not ready to record payments.")

    # A verified signature authenticates the sender, not the association
    # of this event with our seller, subscribed price or current subscription.
    # Do not consume the receipt or return 2xx: Stripe may retry after a
    # reviewed persistent binding/ordering ledger is implemented.
    raise errors.unavailable(BILLING_ACTIVATION_BLOCKED)
