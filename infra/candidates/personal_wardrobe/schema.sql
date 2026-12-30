-- UNMOUNTED DESIGN CANDIDATE ONLY. Never apply to an existing or hosted database.
-- Review ADR-012, retention and real gateway authorization before any migration.
-- Deliberately outside infra/migrations; no seller table, role or v1 contract changes.
begin;

create role snaplist_wardrobe_definer nologin noinherit nosuperuser nocreatedb
  nocreaterole noreplication nobypassrls;
create schema wardrobe_private;
create schema wardrobe_candidate;
revoke all on schema wardrobe_private, wardrobe_candidate from public, anon, authenticated, service_role;
grant usage on schema wardrobe_private, wardrobe_candidate to snaplist_wardrobe_definer;
grant usage on schema wardrobe_candidate to authenticated;
grant usage on schema auth to snaplist_wardrobe_definer;
grant execute on function auth.uid() to snaplist_wardrobe_definer;

-- SQL validates normalized JSONB values; the future wire layer additionally must
-- reject duplicate input keys, invalid JSON types and lexical coercions.
create function wardrobe_private.valid_text(value text, max_length integer)
returns boolean language sql immutable strict
set search_path = pg_catalog, pg_temp
as $$
  select char_length(value) between 1 and max_length
     and value !~ '[[:cntrl:]]'
     and value !~ '^[[:space:]]|[[:space:]]$';
$$;

create function wardrobe_private.valid_tags(value jsonb)
returns boolean language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  entry jsonb;
  tag text;
  seen text[] := array[]::text[];
begin
  if jsonb_typeof(value) is distinct from 'array' then return false; end if;
  if jsonb_array_length(value) > 32 then return false; end if;
  for entry in select jsonb_array_elements(value) loop
    if jsonb_typeof(entry) is distinct from 'string' then return false; end if;
    tag := entry #>> '{}';
    if not wardrobe_private.valid_text(tag, 64) or tag = any(seen)
       or tag ~* '^(tradition|creator|culture|religion)[[:space:]]*:'
    then return false; end if;
    seen := array_append(seen, tag);
  end loop;
  return true;
end;
$$;

create function wardrobe_private.valid_item(value jsonb)
returns boolean language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  keys constant text[] := array['name','category','color','warmth','styles','occasions','available'];
begin
  if jsonb_typeof(value) is distinct from 'object' then return false; end if;
  if not (value ?& keys) or value - keys <> '{}'::jsonb then return false; end if;
  return coalesce(
    jsonb_typeof(value->'name') = 'string' and wardrobe_private.valid_text(value->>'name',120)
    and jsonb_typeof(value->'color') = 'string' and wardrobe_private.valid_text(value->>'color',64)
    and jsonb_typeof(value->'category') = 'string'
    and value->>'category' in ('top','bottom','dress','outerwear','shoes','bag','accessory')
    and value->'warmth' in ('0'::jsonb,'1'::jsonb,'2'::jsonb,'3'::jsonb)
    and jsonb_typeof(value->'available') = 'boolean'
    and wardrobe_private.valid_tags(value->'styles')
    and wardrobe_private.valid_tags(value->'occasions'), false);
end;
$$;

create function wardrobe_private.valid_profile(value jsonb)
returns boolean language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  keys constant text[] := array['preferredColors','preferredStyles','avoidColors','budgetCad'];
  budget numeric;
begin
  if jsonb_typeof(value) is distinct from 'object' then return false; end if;
  if not (value ?& keys) or value - keys <> '{}'::jsonb
     or jsonb_typeof(value->'budgetCad') is distinct from 'number'
  then return false; end if;
  budget := (value->>'budgetCad')::numeric;
  return wardrobe_private.valid_tags(value->'preferredColors')
    and wardrobe_private.valid_tags(value->'preferredStyles')
    and wardrobe_private.valid_tags(value->'avoidColors')
    and budget between 0 and 1000000 and trunc(budget,2) = budget;
end;
$$;

-- Stable verified UUID is the ownership key. No seller profile FK or merge.
-- Account removal policy is intentionally unresolved (see candidate README).
create table wardrobe_private.owner_state (
  owner_id uuid primary key not null,
  wardrobe_revision bigint not null default 0 check (wardrobe_revision between 0 and 9007199254740991),
  profile_revision bigint not null default 0 check (profile_revision between 0 and 9007199254740991),
  profile jsonb check (profile is null or wardrobe_private.valid_profile(profile))
);
create table wardrobe_private.items (
  id uuid primary key not null default gen_random_uuid(),
  owner_id uuid not null references wardrobe_private.owner_state(owner_id),
  revision bigint not null default 1 check (revision between 1 and 9007199254740991),
  deleted boolean not null default false,
  payload jsonb,
  check ((not deleted and payload is not null and wardrobe_private.valid_item(payload))
      or (deleted and payload is null and revision >= 2))
);
create index wardrobe_items_owner_idx on wardrobe_private.items(owner_id, deleted, id);
alter table wardrobe_private.owner_state enable row level security;
alter table wardrobe_private.owner_state force row level security;
alter table wardrobe_private.items enable row level security;
alter table wardrobe_private.items force row level security;
create policy wardrobe_owner_scope on wardrobe_private.owner_state
  for all to snaplist_wardrobe_definer using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy wardrobe_item_scope on wardrobe_private.items
  for all to snaplist_wardrobe_definer using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create function wardrobe_private.guard_owner_revisions()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op='DELETE' then raise exception 'owner_lifecycle_not_approved' using errcode='22023'; end if;
  if new.owner_id is distinct from old.owner_id or not (
    (new.wardrobe_revision=old.wardrobe_revision+1 and new.profile_revision=old.profile_revision
       and new.profile is not distinct from old.profile)
    or (new.wardrobe_revision=old.wardrobe_revision and new.profile_revision=old.profile_revision+1)
  ) then raise exception 'owner_identity_or_revision_invalid' using errcode='22023'; end if;
  return new;
end;
$$;
create trigger wardrobe_owner_revisions before update or delete on wardrobe_private.owner_state
  for each row execute function wardrobe_private.guard_owner_revisions();

create function wardrobe_private.guard_item_identity()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then raise exception 'item_identity_retained' using errcode='22023'; end if;
  if old.deleted or new.id is distinct from old.id or new.owner_id is distinct from old.owner_id
     or new.revision is distinct from old.revision + 1
  then raise exception 'item_identity_or_revision_invalid' using errcode='22023'; end if;
  return new;
end;
$$;
create trigger wardrobe_item_final before update or delete on wardrobe_private.items
  for each row execute function wardrobe_private.guard_item_identity();

-- Internal function owner is not table owner, not BYPASSRLS, and cannot create
-- objects in companion schemas, alter companion tables, transfer owner IDs,
-- or directly delete records. Review inherited PUBLIC permissions on any real
-- database before activation; no existing seller grants are changed here.
revoke all on all tables in schema wardrobe_private from public, anon, authenticated, service_role;
grant select on wardrobe_private.owner_state, wardrobe_private.items to snaplist_wardrobe_definer;
grant insert(owner_id) on wardrobe_private.owner_state to snaplist_wardrobe_definer;
grant insert(owner_id,payload) on wardrobe_private.items to snaplist_wardrobe_definer;
grant update(wardrobe_revision,profile_revision,profile) on wardrobe_private.owner_state to snaplist_wardrobe_definer;
grant update(revision,deleted,payload) on wardrobe_private.items to snaplist_wardrobe_definer;
revoke all on all functions in schema wardrobe_private from public, anon, authenticated, service_role;
grant execute on all functions in schema wardrobe_private to snaplist_wardrobe_definer;

-- Only a trusted Supabase/PostgREST auth boundary can establish auth.uid().
-- The SQL role itself must never be exposed as database-login credentials.
create function wardrobe_private.subject()
returns uuid language plpgsql stable set search_path = pg_catalog, pg_temp
as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception 'verified_subject_required' using errcode='28000'; end if;
  return actor;
end;
$$;

-- Explicit action, no request-owned identity parameter. Empty reads don't create state.
-- Every mutation serializes at the exact subject's state row, checks aggregate
-- revisions, then changes one record and its aggregate atomically.
create function wardrobe_candidate.write_item(
  operation text, item_id uuid, item_payload jsonb,
  expected_wardrobe_revision bigint, expected_item_revision bigint
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  actor uuid := wardrobe_private.subject();
  aggregate_revision bigint;
  target wardrobe_private.items%rowtype;
begin
  if operation is null or operation not in ('create','update','delete')
     or expected_wardrobe_revision is null or expected_wardrobe_revision < 0
     or expected_wardrobe_revision > 9007199254740991
     or (operation = 'create' and (item_id is not null or expected_item_revision is not null))
     or (operation <> 'create' and (item_id is null or expected_item_revision is null
          or expected_item_revision < 1 or expected_item_revision > expected_wardrobe_revision))
     or (operation = 'delete' and item_payload is not null)
     or (operation <> 'delete' and not wardrobe_private.valid_item(item_payload))
  then raise exception 'invalid_item_request' using errcode='22023'; end if;

  insert into wardrobe_private.owner_state(owner_id) values (actor) on conflict do nothing;
  select s.wardrobe_revision into strict aggregate_revision
    from wardrobe_private.owner_state s where s.owner_id = actor for update;

  if operation <> 'create' then
    select i.* into target from wardrobe_private.items i
      where i.id = item_id and i.owner_id = actor and not i.deleted;
    if not found then raise exception 'item_not_found' using errcode='P0002'; end if;
  end if;
  if aggregate_revision <> expected_wardrobe_revision
     or (operation <> 'create' and target.revision <> expected_item_revision)
  then raise exception 'revision_conflict' using errcode='P0001'; end if;
  if aggregate_revision >= 9007199254740991 then
    raise exception 'revision_capacity' using errcode='54000';
  end if;

  if operation = 'create' then
    if (select count(*) from wardrobe_private.items i where i.owner_id = actor) >= 5000 then
      raise exception 'wardrobe_capacity' using errcode='54000';
    end if;
    insert into wardrobe_private.items(owner_id,payload) values (actor,item_payload)
      returning * into target;
  elsif operation = 'update' then
    update wardrobe_private.items i set payload=item_payload, revision=i.revision+1
      where i.owner_id=actor and i.id=item_id and not i.deleted returning * into strict target;
  else
    update wardrobe_private.items i set payload=null, deleted=true, revision=i.revision+1
      where i.owner_id=actor and i.id=item_id and not i.deleted returning * into strict target;
  end if;
  update wardrobe_private.owner_state s set wardrobe_revision=aggregate_revision+1 where s.owner_id=actor;
  if operation = 'delete' then
    return jsonb_build_object('wardrobeRevision',aggregate_revision+1,
      'deleted',jsonb_build_object('id',target.id,'revision',target.revision));
  end if;
  return jsonb_build_object('wardrobeRevision',aggregate_revision+1,'item',
    target.payload || jsonb_build_object('id',target.id,'revision',target.revision));
end;
$$;

create function wardrobe_candidate.write_profile(
  operation text, profile_payload jsonb, expected_profile_revision bigint
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  actor uuid := wardrobe_private.subject();
  old_state wardrobe_private.owner_state%rowtype;
begin
  if operation is null or operation not in ('set','clear')
     or expected_profile_revision is null or expected_profile_revision not between 0 and 9007199254740991
     or (operation='clear' and profile_payload is not null)
     or (operation='set' and not wardrobe_private.valid_profile(profile_payload))
  then raise exception 'invalid_profile_request' using errcode='22023'; end if;
  insert into wardrobe_private.owner_state(owner_id) values (actor) on conflict do nothing;
  select s.* into strict old_state from wardrobe_private.owner_state s where s.owner_id=actor for update;
  if old_state.profile_revision <> expected_profile_revision then
    raise exception 'revision_conflict' using errcode='P0001';
  end if;
  if old_state.profile_revision >= 9007199254740991 then
    raise exception 'revision_capacity' using errcode='54000';
  end if;
  if operation='clear' and old_state.profile is null then
    raise exception 'profile_not_found' using errcode='P0002';
  end if;
  update wardrobe_private.owner_state s set profile=profile_payload,profile_revision=s.profile_revision+1
    where s.owner_id=actor returning * into strict old_state;
  return jsonb_build_object('profileRevision',old_state.profile_revision,'profile',old_state.profile);
end;
$$;

-- One statement snapshot, including only the active subject's own data and
-- payload-free ID tombstones. No filesystem, download, sharing or provider path.
create function wardrobe_candidate.export_owner()
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $$
declare
  actor uuid := wardrobe_private.subject();
  result jsonb;
begin
  select jsonb_build_object(
    'wardrobeRevision', coalesce(s.wardrobe_revision,0),
    'profileRevision', coalesce(s.profile_revision,0),
    'profile', s.profile,
    'items', coalesce(r.active_items,'[]'::jsonb),
    'tombstones', coalesce(r.tombstones,'[]'::jsonb)
  ) into result
  from (select actor as subject) a
  left join wardrobe_private.owner_state s on s.owner_id=a.subject
  left join lateral (
    select
      jsonb_agg(i.payload || jsonb_build_object('id',i.id,'revision',i.revision) order by i.id)
        filter (where not i.deleted) as active_items,
      jsonb_agg(jsonb_build_object('id',i.id,'revision',i.revision) order by i.id)
        filter (where i.deleted) as tombstones
    from wardrobe_private.items i where i.owner_id=a.subject
  ) r on true;
  return result;
end;
$$;

-- Make restricted role the definer. CREATE grant is temporary for ownership
-- transfer only; the role has no new DDL privilege at end of transaction.
grant create on schema wardrobe_candidate to snaplist_wardrobe_definer;
alter function wardrobe_candidate.write_item(text,uuid,jsonb,bigint,bigint) owner to snaplist_wardrobe_definer;
alter function wardrobe_candidate.write_profile(text,jsonb,bigint) owner to snaplist_wardrobe_definer;
alter function wardrobe_candidate.export_owner() owner to snaplist_wardrobe_definer;
revoke create on schema wardrobe_candidate from snaplist_wardrobe_definer;
revoke all on all functions in schema wardrobe_private from public, anon, authenticated, service_role;
grant execute on all functions in schema wardrobe_private to snaplist_wardrobe_definer;
revoke all on all functions in schema wardrobe_candidate from public, anon, authenticated, service_role;
grant execute on function wardrobe_candidate.write_item(text,uuid,jsonb,bigint,bigint),
  wardrobe_candidate.write_profile(text,jsonb,bigint), wardrobe_candidate.export_owner() to authenticated;

commit;
