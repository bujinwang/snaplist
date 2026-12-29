-- The own-row policy in 0001 restricts rows, not columns. A table-level UPDATE
-- grant would let sellers write the billing plan added by 0004.
begin;

-- Preserve ordinary profile edits only where sellers already had table-wide access.
do $$
begin
    if has_table_privilege('authenticated', 'public.profiles', 'UPDATE') then
        -- REVOKE at table level also removes column grants. Regrant these afterwards.
        revoke update on public.profiles from authenticated;
        grant update (display_name, locale, onboarding_completed_at)
            on public.profiles to authenticated;
    end if;
end $$;

revoke update on public.profiles from public, anon;
revoke update (plan) on public.profiles from public, anon, authenticated;

commit;
