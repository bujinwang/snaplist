begin;

-- The billing service claims a verified event once, in the plan update transaction.
create table if not exists public.stripe_webhook_receipts (
    event_id text primary key
);

-- Only the backend may claim a receipt, including when Supabase grants table access
-- to API roles. service_role has BYPASSRLS.
alter table public.stripe_webhook_receipts enable row level security;
revoke all on public.stripe_webhook_receipts from public, anon, authenticated;
grant select, insert on public.stripe_webhook_receipts to service_role;

commit;
