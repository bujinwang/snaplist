# Stripe sandbox acceptance

<!-- e8-stripe-webhook-blocked -->

The Checkout and webhook routes have local integration coverage. Acceptance against Stripe
requires a sandbox account, recurring prices for both plans, configured return URLs and a
webhook endpoint with its signing secret. Follow section 3 of [the runbook](../../docs/RUNBOOK.md).

With billing configuration missing, `POST /v1/checkout` returns 501 and names the missing
setting. Without the webhook signing secret, `POST /v1/webhooks/stripe` returns 503.
