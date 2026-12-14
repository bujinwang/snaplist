"""Caller identity.

Three inputs decide how a request is authenticated, in this order:

`supabase_jwks_url`
    Supabase's current (asymmetric) flow. An `Authorization: Bearer <jwt>` is verified
    against the project's published JWKS: `ES256` (P-256, the Supabase default) and `RS256`
    are accepted, and the `kid` in the token header selects the key. The JWKS document is
    fetched once and cached for `JWKS_TTL_SECONDS`; a fetch failure is a 503, never a silent
    fall-through to "trust it".

`supabase_jwt_secret`
    The legacy symmetric flow. An `HS256` token is checked against the project's JWT secret
    with `hmac.compare_digest`, `exp`/`nbf` are enforced, and `sub` must be a uuid.

    Both can be configured at once; the token's `alg` picks the verifier, and an algorithm
    with **no configured key source is rejected** rather than guessed at. That is the guard
    against algorithm-confusion attacks: a JWKS deployment will not verify an `HS256` token
    using a public key as an HMAC secret, and an `HS256` deployment will not accept an
    unsigned or `RS256` token it has no key for.

`local_dev`
    Only when neither of the above is configured *and* `ENV` was explicitly set to
    local/test/development. The caller identifies itself with `X-SnapList-User-Id: <uuid>`.
    This is **not authentication**: it is a development stand-in so the vertical slice and its
    cross-user-isolation tests can run with zero credentials. Every `/v1` response carries
    `x-snaplist-auth-mode: local_dev` so a client cannot mistake one for the other, and the
    header is refused outright the moment a JWT source exists or ENV is not local.

    An *unset* `ENV` is deliberately not enough. If any cloud credential is configured
    (Supabase, Stripe, FASHN, Modal) but `ENV` was never supplied, the process could be a
    deployment that forgot one variable — treating the `"local"` fallback as consent would
    reopen the unverified header to anyone, and with it `POST /v1/account/merge`. That
    ambiguous case is `UNCONFIGURED` (503), not `local_dev`. A truly empty checkout — no
    credentials at all — still gets local dev, which is what `make test` relies on.

There is no fourth mode. A deployment with no key source gets 503 on every `/v1` route — a
misconfiguration must be loud, not an open door.

`alg: none` (and any algorithm other than the three above) is refused with 501, not accepted.
"""

from __future__ import annotations

import base64
import hmac
import json
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from enum import StrEnum
from hashlib import sha256
from typing import Any
from uuid import UUID

from fastapi import Request

from apps.api import errors
from apps.api.settings import Settings, get_settings

LOCAL_DEV_HEADER = "x-snaplist-user-id"
AUTH_MODE_HEADER = "x-snaplist-auth-mode"
#: A second, independent bearer token that proves the identity an anonymous caller is merging
#: into (ADR-003 §4). A body field naming the target would be a claim, not a proof: anyone
#: could merge their rows into any account. See `apps/api/routers/account.py`.
MERGE_INTO_HEADER = "x-snaplist-merge-into"

# Local environments where the unverified header is allowed. Everything else must have a
# real secret. `staging` and `production` are deliberately absent.
LOCAL_ENVS = frozenset({"local", "test", "development"})

#: Settings fields that mean this process talks to a real service. They never authenticate a
#: caller themselves; they only break the "was ENV set?" tie. Any one of them being non-empty
#: while ENV is at its fallback makes the configuration ambiguous, and ambiguous is 503.
CLOUD_CREDENTIAL_FIELDS = (
    "supabase_url",
    "supabase_service_key",
    "stripe_secret",
    "stripe_webhook_secret",
    "fashn_api_key",
    "modal_token_id",
    "modal_token_secret",
)

# 30 seconds of clock skew tolerance, the usual allowance for a laptop that just woke up.
CLOCK_SKEW_SECONDS = 30

#: How long a fetched JWKS document is trusted before it is fetched again. Five minutes is
#: short enough that a key rotation is picked up quickly and long enough that auth does not
#: turn every request into an outbound HTTP call.
JWKS_TTL_SECONDS = 300

#: Asymmetric algorithms this build can verify. Anything else is 501, never "accept".
ASYMMETRIC_ALGORITHMS = frozenset({"ES256", "RS256"})


class AuthMode(StrEnum):
    SUPABASE_JWT = "supabase_jwt"
    LOCAL_DEV = "local_dev"
    UNCONFIGURED = "unconfigured"


@dataclass(frozen=True, slots=True)
class Caller:
    """Who is asking. `verified` is False only in local dev."""

    user_id: UUID
    mode: AuthMode
    verified: bool


def _env_was_explicitly_set(settings: Settings) -> bool:
    """True when `ENV` came from the environment, `.env`, or a constructor keyword.

    A bare `Settings()` leaves every field out of `model_fields_set`; pydantic-settings adds a
    field the moment any source supplies it. That is exactly the distinction the fail-safe
    needs: "the operator chose local" versus "nobody chose anything".
    """
    return "env" in settings.model_fields_set


def _has_cloud_credentials(settings: Settings) -> bool:
    """Whether this process is configured for any hosted service at all."""
    return any(getattr(settings, field) for field in CLOUD_CREDENTIAL_FIELDS)


def resolve_auth_mode(settings: Settings) -> AuthMode:
    """A real key source wins; local dev requires a local ENV that was actually chosen.

    `Settings.env` defaults to `"local"` so an empty `.env` works, but that fallback is not
    evidence of a laptop. If `ENV` was never supplied and any cloud credential is present, we
    cannot distinguish a misconfigured deployment from a bare checkout — and guessing "local"
    would accept `X-SnapList-User-Id: <any uuid>` without verification. Refuse instead (503).
    """
    if settings.supabase_jwks_url or settings.supabase_jwt_secret:
        return AuthMode.SUPABASE_JWT
    if settings.env.lower() not in LOCAL_ENVS:
        return AuthMode.UNCONFIGURED
    if _env_was_explicitly_set(settings):
        return AuthMode.LOCAL_DEV
    # ENV is still at its fallback. No credentials means an unambiguous bare checkout, which is
    # how `make test` / `make dev` run; any credential makes the missing ENV a real ambiguity.
    if _has_cloud_credentials(settings):
        return AuthMode.UNCONFIGURED
    return AuthMode.LOCAL_DEV


# ---------------------------------------------------------------------------------------
# JWT decoding helpers
# ---------------------------------------------------------------------------------------
def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def _b64url_to_int(segment: str) -> int:
    return int.from_bytes(_b64url_decode(segment), "big")


def _split_jwt(token: str) -> tuple[str, str, str]:
    parts = token.split(".")
    if len(parts) != 3:
        raise errors.unauthorized("Authorization header is not a JWT (expected 3 segments).")
    return parts[0], parts[1], parts[2]


def _decode_jwt(token: str) -> tuple[dict[str, Any], dict[str, Any], bytes, bytes]:
    """Return (header, payload, signing_input, signature). Raises 401 on anything malformed."""
    header_b64, payload_b64, signature_b64 = _split_jwt(token)
    try:
        header = json.loads(_b64url_decode(header_b64))
        payload = json.loads(_b64url_decode(payload_b64))
        signature = _b64url_decode(signature_b64)
    except (ValueError, json.JSONDecodeError) as exc:
        raise errors.unauthorized("Authorization header is not decodable as a JWT.") from exc
    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise errors.unauthorized("JWT header and payload must be JSON objects.")
    return header, payload, f"{header_b64}.{payload_b64}".encode("ascii"), signature


def _check_time_claims(payload: Mapping[str, Any], now: float | None) -> None:
    current = time.time() if now is None else now
    expiry = payload.get("exp")
    if not isinstance(expiry, int | float):
        raise errors.unauthorized("JWT has no `exp` claim; refusing an immortal token.")
    if current > float(expiry) + CLOCK_SKEW_SECONDS:
        raise errors.unauthorized("JWT has expired.")
    not_before = payload.get("nbf")
    if isinstance(not_before, int | float) and current + CLOCK_SKEW_SECONDS < float(not_before):
        raise errors.unauthorized("JWT is not valid yet (`nbf`).")


# ---------------------------------------------------------------------------------------
# Verifiers. Each takes an already-decoded token; `verify_jwt` picks one from the header.
# ---------------------------------------------------------------------------------------
def _verify_hs256(secret: str, signing_input: bytes, signature: bytes) -> None:
    expected = hmac.new(secret.encode("utf-8"), signing_input, sha256).digest()
    if not hmac.compare_digest(expected, signature):
        raise errors.unauthorized("JWT signature is not valid.")


def _public_key_from_jwk(jwk: Mapping[str, Any], algorithm: str) -> Any:
    """Build a `cryptography` public key from one JWK. Wrong-shaped keys are a 401."""
    from cryptography.hazmat.primitives.asymmetric import ec, rsa  # noqa: PLC0415

    kty = jwk.get("kty")
    try:
        if algorithm == "ES256" and kty == "EC":
            if jwk.get("crv") != "P-256":
                raise errors.unauthorized("JWKS key for ES256 is not on curve P-256.")
            numbers = ec.EllipticCurvePublicNumbers(
                _b64url_to_int(str(jwk["x"])),
                _b64url_to_int(str(jwk["y"])),
                ec.SECP256R1(),
            )
            return numbers.public_key()
        if algorithm == "RS256" and kty == "RSA":
            numbers = rsa.RSAPublicNumbers(
                _b64url_to_int(str(jwk["e"])),
                _b64url_to_int(str(jwk["n"])),
            )
            return numbers.public_key()
    except (KeyError, ValueError) as exc:
        raise errors.unauthorized("JWKS contains a key this build cannot read.") from exc
    raise errors.unauthorized(f"JWKS has no key usable for algorithm {algorithm!r}.")


def _verify_asymmetric(
    algorithm: str,
    header: Mapping[str, Any],
    signing_input: bytes,
    signature: bytes,
    jwks: Mapping[str, Any],
) -> None:
    from cryptography.exceptions import InvalidSignature  # noqa: PLC0415
    from cryptography.hazmat.primitives import hashes  # noqa: PLC0415
    from cryptography.hazmat.primitives.asymmetric import ec, padding  # noqa: PLC0415
    from cryptography.hazmat.primitives.asymmetric.utils import (  # noqa: PLC0415
        encode_dss_signature,
    )

    raw_keys = jwks.get("keys")
    if not isinstance(raw_keys, list) or not raw_keys:
        raise errors.unauthorized("JWKS document contains no keys.")
    kid = header.get("kid")
    # Require a `kid` and match it exactly. Accepting a token with no `kid` would make every
    # published key a candidate and verify against whichever one happens to work — fine today,
    # but it would silently accept a token signed by any future key added to the set.
    if not isinstance(kid, str) or not kid:
        raise errors.unauthorized("JWT has no `kid`; refusing to guess which key signed it.")
    candidates = [key for key in raw_keys if isinstance(key, dict) and key.get("kid") == kid]
    if not candidates:
        raise errors.unauthorized("JWT `kid` is not present in the JWKS.")

    if algorithm == "ES256":
        # JWT ES256 signatures are raw r||s (64 bytes); `cryptography` wants DER.
        if len(signature) != 64:
            raise errors.unauthorized("ES256 signature has the wrong length.")
        der_signature = encode_dss_signature(
            int.from_bytes(signature[:32], "big"),
            int.from_bytes(signature[32:], "big"),
        )
    else:
        der_signature = signature

    for jwk in candidates:
        # A candidate that is not a usable key (wrong kty/curve, malformed field) must be
        # skipped, not abort the loop — otherwise one bad entry in the set would 401 a token a
        # later good entry could verify. It still cannot forge anything: a skipped key simply
        # verifies nothing.
        try:
            public_key = _public_key_from_jwk(jwk, algorithm)
        except errors.ApiError:
            continue
        try:
            if algorithm == "ES256":
                public_key.verify(der_signature, signing_input, ec.ECDSA(hashes.SHA256()))
            else:
                public_key.verify(
                    der_signature, signing_input, padding.PKCS1v15(), hashes.SHA256()
                )
            return
        except InvalidSignature:
            continue
    raise errors.unauthorized("JWT signature is not valid.")


def verify_jwt(
    token: str,
    *,
    hs256_secret: str | None = None,
    jwks: Mapping[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, object]:
    """Verify a Supabase access token and return its claims.

    The token's `alg` selects the verifier, but only among key sources that were actually
    configured: an `ES256` token with no JWKS, or an `HS256` token with no secret, is a 401
    (a supported algorithm we have no key for), never a silent accept. An algorithm this
    build does not know at all — including `alg: none` — is a 501.
    """
    header, payload, signing_input, signature = _decode_jwt(token)
    algorithm = header.get("alg")

    if algorithm == "HS256":
        if not hs256_secret:
            raise errors.unauthorized(
                "JWT is HS256 but no SUPABASE_JWT_SECRET is configured for this deployment."
            )
        _verify_hs256(hs256_secret, signing_input, signature)
    elif isinstance(algorithm, str) and algorithm in ASYMMETRIC_ALGORITHMS:
        if jwks is None:
            raise errors.unauthorized(
                f"JWT is {algorithm} but no JWKS document is configured or reachable."
            )
        _verify_asymmetric(algorithm, header, signing_input, signature, jwks)
    else:
        # Asymmetric verification of an unknown algorithm, or `none`, must never fall through.
        raise errors.not_implemented(
            f"Unsupported JWT algorithm {algorithm!r}. This build verifies HS256, ES256 and "
            "RS256 only; `alg: none` is always refused (E5-T5)."
        )

    _check_time_claims(payload, now)
    return payload


def verify_hs256_jwt(token: str, secret: str, *, now: float | None = None) -> dict[str, object]:
    """Backwards-compatible alias for the HS256-only path used by older callers."""
    return verify_jwt(token, hs256_secret=secret, now=now)


# ---------------------------------------------------------------------------------------
# JWKS fetching (cached). Kept out of `verify_jwt` so the crypto is testable with a document.
# ---------------------------------------------------------------------------------------
def _http_get_json(url: str) -> dict[str, Any]:
    """Fetch a JSON document over HTTPS. `httpx` is imported lazily, like the VLM adapter.

    The scheme is enforced: a JWKS is the trust root for every token, so fetching it in
    cleartext would let anything on the path substitute keys. `http://` is refused rather than
    silently downgraded.
    """
    import httpx  # noqa: PLC0415

    if not url.lower().startswith("https://"):
        raise ValueError(f"JWKS URL must be https://, got {url.split(':', 1)[0]}://")
    response = httpx.get(url, timeout=10.0)
    response.raise_for_status()
    document = response.json()
    if not isinstance(document, dict):
        raise ValueError("JWKS endpoint did not return a JSON object.")
    return document


class JwksCache:
    """A tiny TTL cache for one or more JWKS URLs.

    The fetcher is injectable so tests can supply a document without a network call, and so a
    future deployment could point at a file or an in-memory key set.
    """

    def __init__(
        self,
        *,
        ttl_seconds: int = JWKS_TTL_SECONDS,
        fetcher: Callable[[str], dict[str, Any]] | None = None,
    ) -> None:
        self._ttl = ttl_seconds
        self._fetcher = fetcher or _http_get_json
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, dict[str, Any]]] = {}

    def get(self, url: str, *, now: float | None = None) -> dict[str, Any]:
        current = time.monotonic() if now is None else now
        with self._lock:
            entry = self._cache.get(url)
            if entry is not None and current - entry[0] < self._ttl:
                return entry[1]
        document = self._fetcher(url)
        with self._lock:
            self._cache[url] = (current, document)
        return document


#: The process-wide cache used by `current_caller`. Tests swap this with a fake fetcher.
_DEFAULT_JWKS_CACHE = JwksCache()


# ---------------------------------------------------------------------------------------
# Caller resolution
# ---------------------------------------------------------------------------------------
def _bearer_token(authorization: str | None) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise errors.unauthorized(
            "Missing `Authorization: Bearer <supabase access token>` header."
        )
    return authorization.split(" ", 1)[1].strip()


def _caller_from_jwt(
    authorization: str | None,
    *,
    hs256_secret: str | None,
    jwks_document: Mapping[str, Any] | None,
) -> Caller:
    claims = verify_jwt(
        _bearer_token(authorization),
        hs256_secret=hs256_secret,
        jwks=jwks_document,
    )
    subject = claims.get("sub")
    try:
        user_id = UUID(str(subject))
    except (TypeError, ValueError) as exc:
        raise errors.unauthorized("JWT `sub` claim is not a uuid.") from exc
    return Caller(user_id=user_id, mode=AuthMode.SUPABASE_JWT, verified=True)


def _caller_from_local_header(local_user: str | None) -> Caller:
    if not local_user:
        raise errors.unauthorized(
            "Local dev auth: send `X-SnapList-User-Id: <uuid>`. No JWT source is configured and "
            "ENV is an explicit local value, so this header stands in for a verified Supabase "
            "token and is refused outside a deliberate local environment."
        )
    try:
        user_id = UUID(local_user.strip())
    except ValueError as exc:
        raise errors.unauthorized("`X-SnapList-User-Id` must be a uuid.") from exc
    return Caller(user_id=user_id, mode=AuthMode.LOCAL_DEV, verified=False)


def resolve_caller(
    headers: dict[str, str],
    settings: Settings,
    *,
    jwks_document: Mapping[str, Any] | None = None,
) -> Caller:
    """Pure function: headers + settings (+ an optional JWKS document) -> Caller.

    No I/O happens here. `current_caller` is the one place that may fetch the JWKS document;
    passing it in keeps this function unit-testable and keeps the network out of the crypto.
    """
    mode = resolve_auth_mode(settings)
    if mode is AuthMode.SUPABASE_JWT:
        return _caller_from_jwt(
            headers.get("authorization"),
            hs256_secret=settings.supabase_jwt_secret or None,
            jwks_document=jwks_document,
        )
    if mode is AuthMode.LOCAL_DEV:
        return _caller_from_local_header(headers.get(LOCAL_DEV_HEADER))
    raise errors.unavailable(
        "Authentication is not configured: set SUPABASE_JWKS_URL or SUPABASE_JWT_SECRET "
        "(see docs/RUNBOOK.md §7).",
        details={errors.DETAIL_MISSING_CREDENTIAL: "supabase_jwks_url"},
    )


def _peek_algorithm(token: str) -> str | None:
    try:
        header, _, _, _ = _decode_jwt(token)
    except errors.ApiError:
        return None
    algorithm = header.get("alg")
    return algorithm if isinstance(algorithm, str) else None


def _settings_of(request: Request) -> Settings:
    return getattr(request.app.state, "settings", None) or get_settings()


def _jwks_for_token(settings: Settings, token: str) -> dict[str, Any] | None:
    """The JWKS document for `token`, fetched only if its `alg` is asymmetric.

    Returns None when no JWKS is configured or the token is not asymmetric, so an HS256 or
    local-dev deployment never makes an outbound call. A fetch failure is a 503: an auth
    backend we cannot reach is not a reason to accept a token.
    """
    if not settings.supabase_jwks_url or _peek_algorithm(token) not in ASYMMETRIC_ALGORITHMS:
        return None
    try:
        return _DEFAULT_JWKS_CACHE.get(settings.supabase_jwks_url)
    except Exception as exc:  # noqa: BLE001 - any fetch failure is one 503
        raise errors.unavailable(
            "Could not fetch the Supabase JWKS document; refusing to verify a token against "
            "an unreachable key set.",
            details={errors.DETAIL_MISSING_CREDENTIAL: "supabase_jwks_url"},
        ) from exc


def current_caller(request: Request) -> Caller:
    """FastAPI dependency. Reads settings off `app.state` so tests can swap them."""
    settings = _settings_of(request)
    headers = {key.lower(): value for key, value in request.headers.items()}
    if resolve_auth_mode(settings) is not AuthMode.SUPABASE_JWT:
        return resolve_caller(headers, settings)
    token = headers.get("authorization")
    jwks_document = _jwks_for_token(settings, _bearer_token(token)) if token else None
    return resolve_caller(headers, settings, jwks_document=jwks_document)


def resolve_merge_target(request: Request) -> Caller:
    """Verify the *second* token in `X-SnapList-Merge-Into` and return its identity.

    This is a dependency of its own so the merge route can prove the target account without
    trusting a body field. It resolves exactly like `current_caller`, so the same three modes
    apply — but it never falls back to local-dev's self-declared uuid when a real JWT source
    is configured, and it rejects a target equal to the caller (checked in the router, where
    both callers are in scope).
    """
    settings = _settings_of(request)
    headers = {key.lower(): value for key, value in request.headers.items()}
    raw = headers.get(MERGE_INTO_HEADER)
    if not raw:
        raise errors.unauthorized(
            f"Missing `{MERGE_INTO_HEADER}: Bearer <token of the account to merge into>`.",
            details={"reason": "merge_target_token_missing"},
        )
    bearer = raw if raw.lower().startswith("bearer ") else f"Bearer {raw}"
    target_headers = {"authorization": bearer}
    if resolve_auth_mode(settings) is not AuthMode.SUPABASE_JWT:
        # In local dev the target is a self-declared uuid, same stand-in as the caller. Reuse
        # the same `Bearer ` split `_bearer_token` uses so the two paths cannot disagree on case.
        target_headers = {LOCAL_DEV_HEADER: _bearer_token(bearer)}
        return resolve_caller(target_headers, settings)
    jwks_document = _jwks_for_token(settings, _bearer_token(target_headers["authorization"]))
    return resolve_caller(target_headers, settings, jwks_document=jwks_document)
