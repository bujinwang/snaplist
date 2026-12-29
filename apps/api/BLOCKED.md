# Stripe billing activation hold

<!-- e8-stripe-webhook-blocked -->

**Billing is intentionally unavailable even with valid Stripe configuration.**
The current schema/PR79 has no durable per-seller Checkout reservation and
no authoritative payment/session/subscription/price/account binding or
event ordering reconciliation. Two distinct attempts could previously
create concurrent recurring subscriptions before a webhook arrived; a
signed but stale/unbound event could grant or downgrade access from
metadata alone. Those are not acceptable billing controls.

- Missing Checkout configuration still returns 501 with the credential
  name. Invalid mode/return URL or incomplete DB schema returns 503.
  Fully configured free-seller Checkout returns 503 without any Stripe
  request or fabricated session. Paid-seller duplicate attempt returns
  409. There is no runtime flag that can enable creation.
- Missing webhook signing secret returns 503; invalid signatures return
  400. Valid signed events return 503 without consuming a receipt,
  upgrading/downgrading a plan or claiming success. Stripe may retry
  after safe dispatch is implemented.
- Production accepts only explicit live server-key configuration;
  explicit nonproduction accepts only test server-key configuration.
  Unknown/implicit environment or mismatched mode fails closed.
- The DB capability probe now requires profiles RLS enabled, and DB
  probe failures return false without diagnostic/credential disclosure.
  /readyz reports billing mode/schema/activation as distinct facts;
  overall ready remains false while the activation hold exists.

See docs/HANDOFF-backend.md for the required durable-billing design,
verified synthetic evidence and remaining approval gates. Do not
configure a real Stripe account, apply migrations to an existing DB or
activate payment collection from this workstream.
