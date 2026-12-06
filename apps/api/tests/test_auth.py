"""Identity resolution: the two modes, and what each one actually promises.

The tests are written so the *claims* in `apps/api/auth.py` are checkable:

* local dev: a self-declared uuid, refused in production
* JWT (HS256): a real signature check — a tampered token, an expired token and `alg: none` are
  all rejected, which is the part that matters
* JWT (ES256 / RS256 via JWKS): Supabase's current flow — real ECDSA/RSA signatures verified
  against a JWKS document, plus the algorithm-confusion guard (an HS256 token against a
  JWKS-only deployment, or an ES256 token with no JWKS, is a 401, never an accept)
* unconfigured in production: 503, not an open door

The tokens here are generated with `hmac` / `cryptography` exactly like a Supabase project would
sign them, so this proves the verification code, not a mock of it.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from apps.api.auth import CLOUD_CREDENTIAL_FIELDS, AuthMode, resolve_auth_mode
from apps.api.main import create_app
from apps.api.repository import SqliteRepository
from apps.api.settings import Settings

SECRET = "test-jwt-secret-do-not-use-anywhere"
USER = UUID("11111111-1111-4111-8111-111111111111")


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def make_token(
    secret: str = SECRET,
    *,
    subject: str = str(USER),
    expires_in: int = 3600,
    algorithm: str = "HS256",
    tamper: bool = False,
) -> str:
    header = _b64url(json.dumps({"alg": algorithm, "typ": "JWT"}).encode())
    payload = _b64url(
        json.dumps(
            {
                "sub": subject,
                "role": "authenticated",
                "iat": int(time.time()) - 10,
                "exp": int(time.time()) + expires_in,
            }
        ).encode()
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    signature = hmac.new(secret.encode(), signing_input, hashlib.sha256).digest()
    if tamper:
        signature = bytes(byte ^ 0xFF for byte in signature)
    return f"{header}.{payload}.{_b64url(signature)}"


@pytest.fixture
def jwt_app():
    settings = Settings(env="staging", supabase_jwt_secret=SECRET)
    repository = SqliteRepository(":memory:")
    try:
        yield create_app(repository=repository, settings=settings)
    finally:
        repository.close()


@pytest.fixture
def jwt_client(jwt_app) -> TestClient:
    return TestClient(jwt_app)


# ---------------------------------------------------------------------------------------
# local dev mode
# ---------------------------------------------------------------------------------------
def test_local_dev_without_the_header_is_401(client: TestClient) -> None:
    response = client.get("/v1/usage")
    assert response.status_code == 401, response.text
    body = response.json()
    assert body["error"]["code"] == "unauthorized"
    assert "X-SnapList-User-Id" in body["error"]["message"]


def test_local_dev_with_a_malformed_header_is_401(client: TestClient) -> None:
    response = client.get("/v1/usage", headers={"x-snaplist-user-id": "me"})
    assert response.status_code == 401
    assert "uuid" in response.json()["error"]["message"]


def test_local_dev_accepts_a_uuid_and_labels_the_response(
    client: TestClient, headers_a: dict[str, str]
) -> None:
    response = client.get("/v1/usage", headers=headers_a)
    assert response.status_code == 200
    assert response.headers["x-snaplist-auth-mode"] == "local_dev"


def test_readyz_reports_the_unverified_identity(client: TestClient) -> None:
    body = client.get("/readyz").json()
    assert body["auth_mode"] == "local_dev"
    assert body["unverified_identity"] is True
    # names only, never values
    assert "supabase_service_key" in body["missing_credentials"]


# ---------------------------------------------------------------------------------------
# JWT mode
# ---------------------------------------------------------------------------------------
def test_a_valid_hs256_token_is_accepted(jwt_client: TestClient) -> None:
    response = jwt_client.get("/v1/usage", headers={"authorization": f"Bearer {make_token()}"})
    assert response.status_code == 200, response.text
    assert response.headers["x-snaplist-auth-mode"] == "supabase_jwt"
    assert response.json()["plan"] == "free"


def test_a_tampered_signature_is_401(jwt_client: TestClient) -> None:
    token = make_token(tamper=True)
    response = jwt_client.get("/v1/usage", headers={"authorization": f"Bearer {token}"})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthorized"


def test_a_token_signed_with_the_wrong_secret_is_401(jwt_client: TestClient) -> None:
    token = make_token(secret="some-other-secret")
    response = jwt_client.get("/v1/usage", headers={"authorization": f"Bearer {token}"})
    assert response.status_code == 401


def test_an_expired_token_is_401(jwt_client: TestClient) -> None:
    token = make_token(expires_in=-3600)
    response = jwt_client.get("/v1/usage", headers={"authorization": f"Bearer {token}"})
    assert response.status_code == 401
    assert "expired" in response.json()["error"]["message"].lower()


def test_alg_none_is_refused_with_501_not_accepted(jwt_client: TestClient) -> None:
    token = make_token(algorithm="none")
    response = jwt_client.get("/v1/usage", headers={"authorization": f"Bearer {token}"})
    assert response.status_code == 501, "an unverifiable algorithm must never fall through"
    assert response.json()["error"]["code"] == "not_implemented"


def test_the_local_dev_header_is_ignored_when_a_jwt_secret_exists(jwt_client: TestClient) -> None:
    response = jwt_client.get("/v1/usage", headers={"x-snaplist-user-id": str(USER)})
    assert response.status_code == 401, "a self-declared uuid must not work in JWT mode"


def test_a_non_bearer_authorization_header_is_401(jwt_client: TestClient) -> None:
    response = jwt_client.get("/v1/usage", headers={"authorization": "Basic abc"})
    assert response.status_code == 401


# ---------------------------------------------------------------------------------------
# unconfigured
# ---------------------------------------------------------------------------------------
def test_production_without_a_secret_is_503() -> None:
    settings = Settings(env="production", supabase_jwt_secret="")
    repository = SqliteRepository(":memory:")
    try:
        app = create_app(repository=repository, settings=settings)
        client = TestClient(app)
        response = client.get("/v1/usage", headers={"x-snaplist-user-id": str(USER)})
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "internal"
        # The refusal names the missing configuration, and nothing else.
        assert "SUPABASE_JWKS_URL" in response.json()["error"]["message"]
    finally:
        repository.close()


# ---------------------------------------------------------------------------------------
# Fail-safe: an unset ENV must not turn a configured deployment into local_dev
# ---------------------------------------------------------------------------------------
def _settings_without_env(**kwargs: object) -> Settings:
    """Build Settings with ENV genuinely unset (no ambient env, no `.env` file)."""
    return Settings(
        _env_file=None,
        supabase_jwt_secret="",
        supabase_jwks_url="",
        **kwargs,
    )


def test_unset_env_with_cloud_credentials_is_unconfigured_not_local_dev(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The audit's defect: Supabase configured, ENV forgotten → the header must not work."""
    monkeypatch.delenv("ENV", raising=False)
    settings = _settings_without_env(
        supabase_url="https://project.supabase.co",
        supabase_service_key="service-role-key",
    )
    assert "env" not in settings.model_fields_set, "the test must exercise a truly unset ENV"
    assert resolve_auth_mode(settings) is AuthMode.UNCONFIGURED

    repository = SqliteRepository(":memory:")
    try:
        client = TestClient(create_app(repository=repository, settings=settings))
        response = client.get("/v1/usage", headers={"x-snaplist-user-id": str(USER)})
        assert response.status_code == 503, response.text
        assert response.headers["x-snaplist-auth-mode"] == "unconfigured"
        assert response.json()["error"]["code"] == "internal"
        readyz = client.get("/readyz").json()
        assert readyz["auth_mode"] == "unconfigured"
        assert readyz["unverified_identity"] is False
    finally:
        repository.close()


@pytest.mark.parametrize("credential", CLOUD_CREDENTIAL_FIELDS)
def test_any_cloud_credential_without_env_is_unconfigured(
    monkeypatch: pytest.MonkeyPatch, credential: str
) -> None:
    """One configured hosted service is enough to make a missing ENV ambiguous."""
    monkeypatch.delenv("ENV", raising=False)
    settings = _settings_without_env(**{credential: "configured"})
    assert resolve_auth_mode(settings) is AuthMode.UNCONFIGURED


def test_explicit_env_local_still_allows_local_dev_with_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The opt-in is unchanged: an operator who *says* ENV=local keeps the dev stand-in."""
    monkeypatch.delenv("ENV", raising=False)
    settings = _settings_without_env(
        env="local",
        supabase_url="https://project.supabase.co",
        supabase_service_key="service-role-key",
    )
    assert resolve_auth_mode(settings) is AuthMode.LOCAL_DEV

    repository = SqliteRepository(":memory:")
    try:
        client = TestClient(create_app(repository=repository, settings=settings))
        response = client.get("/v1/usage", headers={"x-snaplist-user-id": str(USER)})
        assert response.status_code == 200, response.text
        assert response.headers["x-snaplist-auth-mode"] == "local_dev"
    finally:
        repository.close()


def test_no_credentials_at_all_without_env_keeps_local_dev(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An empty checkout (`make test`, `make dev`) must keep working with no ENV."""
    monkeypatch.delenv("ENV", raising=False)
    empty = {field: "" for field in CLOUD_CREDENTIAL_FIELDS}
    settings = _settings_without_env(**empty)
    assert "env" not in settings.model_fields_set
    assert resolve_auth_mode(settings) is AuthMode.LOCAL_DEV

    repository = SqliteRepository(":memory:")
    try:
        client = TestClient(create_app(repository=repository, settings=settings))
        response = client.get("/v1/usage", headers={"x-snaplist-user-id": str(USER)})
        assert response.status_code == 200, response.text
    finally:
        repository.close()


# ---------------------------------------------------------------------------------------
# Asymmetric (ES256 / RS256 via JWKS) — Supabase's current flow
# ---------------------------------------------------------------------------------------
def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64u_int(value: int) -> str:
    length = max((value.bit_length() + 7) // 8, 1)
    return _b64u(value.to_bytes(length, "big"))


def _es256_keypair() -> tuple[object, dict[str, object]]:
    """A P-256 key and the JWK that publishes it (as Supabase's JWKS would)."""
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    numbers = key.public_key().public_numbers()
    jwk = {
        "kty": "EC",
        "crv": "P-256",
        "kid": "test-kid",
        "use": "sig",
        "alg": "ES256",
        "x": _b64u_int(numbers.x),
        "y": _b64u_int(numbers.y),
    }
    return key, jwk


def _es256_token(key, *, subject: str = str(USER), expires_in: int = 3600, kid: str = "test-kid",
                 tamper: bool = False) -> str:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    header = _b64u(json.dumps({"alg": "ES256", "typ": "JWT", "kid": kid}).encode())
    payload = _b64u(
        json.dumps(
            {
                "sub": subject,
                "role": "authenticated",
                "iat": int(time.time()) - 10,
                "exp": int(time.time()) + expires_in,
            }
        ).encode()
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    der = key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    if tamper:
        signature = bytes(byte ^ 0xFF for byte in signature)
    return f"{header}.{payload}.{_b64u(signature)}"


def test_es256_token_verifies_against_jwks() -> None:
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    claims = verify_jwt(_es256_token(key), jwks={"keys": [jwk]})
    assert claims["sub"] == str(USER)


def test_es256_tampered_signature_is_rejected() -> None:
    from apps.api import errors
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(_es256_token(key, tamper=True), jwks={"keys": [jwk]})
    assert excinfo.value.status_code == 401


def test_es256_signed_by_a_different_key_is_rejected() -> None:
    from apps.api import errors
    from apps.api.auth import verify_jwt

    signing_key, _ = _es256_keypair()
    _, published_jwk = _es256_keypair()
    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(_es256_token(signing_key), jwks={"keys": [published_jwk]})
    assert excinfo.value.status_code == 401


def test_es256_unknown_kid_is_rejected() -> None:
    from apps.api import errors
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(_es256_token(key, kid="some-other-kid"), jwks={"keys": [jwk]})
    assert excinfo.value.status_code == 401
    assert "kid" in excinfo.value.message.lower()


def test_rs256_token_verifies_against_jwks() -> None:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    from apps.api.auth import verify_jwt

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    numbers = key.public_key().public_numbers()
    jwk = {
        "kty": "RSA",
        "kid": "rsa-kid",
        "use": "sig",
        "alg": "RS256",
        "n": _b64u_int(numbers.n),
        "e": _b64u_int(numbers.e),
    }
    header = _b64u(json.dumps({"alg": "RS256", "typ": "JWT", "kid": "rsa-kid"}).encode())
    payload = _b64u(json.dumps({"sub": str(USER), "exp": int(time.time()) + 3600}).encode())
    signature = key.sign(
        f"{header}.{payload}".encode("ascii"), padding.PKCS1v15(), hashes.SHA256()
    )
    token = f"{header}.{payload}.{_b64u(signature)}"
    assert verify_jwt(token, jwks={"keys": [jwk]})["sub"] == str(USER)


def test_es256_without_a_jwks_is_401_not_accepted() -> None:
    """An ES256 token with no JWKS configured is a supported alg we have no key for → 401."""
    from apps.api import errors
    from apps.api.auth import verify_jwt

    key, _ = _es256_keypair()
    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(_es256_token(key), hs256_secret=SECRET)  # HS256 secret present, no JWKS
    assert excinfo.value.status_code == 401


def test_hs256_without_a_secret_is_401_not_accepted() -> None:
    """Algorithm confusion guard: an HS256 token against a JWKS-only deployment is refused."""
    from apps.api import errors
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(make_token(), jwks={"keys": [jwk]})  # no hs256_secret
    assert excinfo.value.status_code == 401


def test_a_token_without_a_kid_is_rejected() -> None:
    """A token whose header omits `kid` must not be matched against every key in the set."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    from apps.api import errors
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    # Header deliberately has no `kid` at all (not an empty one).
    header = _b64u(json.dumps({"alg": "ES256", "typ": "JWT"}).encode())
    payload = _b64u(json.dumps({"sub": str(USER), "exp": int(time.time()) + 3600}).encode())
    der = key.sign(f"{header}.{payload}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    token = f"{header}.{payload}.{_b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"

    with pytest.raises(errors.ApiError) as excinfo:
        verify_jwt(token, jwks={"keys": [jwk]})
    assert excinfo.value.status_code == 401
    assert "kid" in excinfo.value.message.lower()


def test_a_bad_candidate_key_is_skipped_not_fatal() -> None:
    """One unusable JWKS entry must not abort verification a later valid entry can satisfy."""
    from apps.api.auth import verify_jwt

    key, jwk = _es256_keypair()
    # Same kid as the real key, but an RSA-shaped body for an ES256 token: unusable.
    broken = {"kty": "RSA", "kid": jwk["kid"], "n": "AQAB", "e": "AQAB"}
    claims = verify_jwt(_es256_token(key), jwks={"keys": [broken, jwk]})
    assert claims["sub"] == str(USER)


def test_jwks_fetch_refuses_cleartext_http() -> None:
    """The JWKS is the trust root; a plaintext URL is refused, not silently fetched."""
    from apps.api.auth import _http_get_json

    with pytest.raises(ValueError, match="https"):
        _http_get_json("http://example.test/jwks.json")


def test_jwks_url_mode_verifies_es256_end_to_end() -> None:
    """A JWKS-configured app accepts an ES256 token, using an injected document (no network)."""
    from apps.api import auth as auth_module

    key, jwk = _es256_keypair()
    original = auth_module._DEFAULT_JWKS_CACHE
    auth_module._DEFAULT_JWKS_CACHE = auth_module.JwksCache(
        fetcher=lambda _url: {"keys": [jwk]}
    )
    settings = Settings(env="staging", supabase_jwks_url="https://example.test/jwks.json")
    repository = SqliteRepository(":memory:")
    try:
        app = create_app(repository=repository, settings=settings)
        client = TestClient(app)
        response = client.get(
            "/v1/usage", headers={"authorization": f"Bearer {_es256_token(key)}"}
        )
        assert response.status_code == 200, response.text
        assert response.headers["x-snaplist-auth-mode"] == "supabase_jwt"
    finally:
        auth_module._DEFAULT_JWKS_CACHE = original
        repository.close()


def test_readyz_reports_jwks_mode_without_calling_it_unverified() -> None:
    from apps.api import auth as auth_module

    key, jwk = _es256_keypair()
    original = auth_module._DEFAULT_JWKS_CACHE
    auth_module._DEFAULT_JWKS_CACHE = auth_module.JwksCache(
        fetcher=lambda _url: {"keys": [jwk]}
    )
    settings = Settings(env="staging", supabase_jwks_url="https://example.test/jwks.json")
    repository = SqliteRepository(":memory:")
    try:
        app = create_app(repository=repository, settings=settings)
        body = TestClient(app).get("/readyz").json()
        assert body["auth_mode"] == "supabase_jwt"
        assert body["unverified_identity"] is False
    finally:
        auth_module._DEFAULT_JWKS_CACHE = original
        repository.close()
