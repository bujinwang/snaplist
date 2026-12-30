-- Synthetic two-subject adversarial verification. The local auth shim GUC is
-- set by the fixture admin only; this does not establish real gateway auth.
begin;
create temporary table result_ids(id uuid not null);
grant select,insert on result_ids to authenticated;
-- One explicitly synthetic seller item shares A's subject but is not wardrobe
-- stock and must not be copied, edited, counted or billed by companion operations.
insert into public.profiles(user_id) values ('11111111-1111-4111-8111-111111111111');
insert into public.items(id,user_id) values ('99999999-9999-4999-8999-999999999999',
    '11111111-1111-4111-8111-111111111111');
create temporary table seller_baseline as
select (select jsonb_agg(to_jsonb(i)) from public.items i) as items,
       (select jsonb_agg(to_jsonb(p)) from public.profiles p) as profiles;
-- Baseline seller counts and permissions remain unchanged by companion operations.
create temporary table seller_counts as
select (select count(*) from public.items) items,
       (select count(*) from public.profiles) profiles,
       (select count(*) from public.jobs) jobs,
       (select count(*) from public.assets) assets,
       (select count(*) from public.usage_events) usage_events,
       (select count(*) from public.subscriptions) subscriptions;

-- Review direct privileges and separate no-login function owner.
do $$
begin
  if exists(select 1 from pg_roles where rolname='snaplist_wardrobe_definer'
      and (rolcanlogin or rolbypassrls or rolsuper or rolcreaterole or rolcreatedb)) then
    raise exception 'privileged definer';
  end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='wardrobe_private' and c.relkind='r'
      and (not c.relrowsecurity or not c.relforcerowsecurity
           or c.relowner=(select oid from pg_roles where rolname='snaplist_wardrobe_definer'))) then
    raise exception 'RLS/ownership missing';
  end if;
  if has_schema_privilege('authenticated','wardrobe_private','USAGE')
     or has_table_privilege('authenticated','wardrobe_private.items','SELECT')
     or has_table_privilege('service_role','wardrobe_private.items','SELECT')
     or has_function_privilege('anon','wardrobe_candidate.export_owner()','EXECUTE')
     or has_function_privilege('service_role','wardrobe_candidate.export_owner()','EXECUTE')
     or has_table_privilege('snaplist_wardrobe_definer','wardrobe_private.items','DELETE')
     or has_column_privilege('snaplist_wardrobe_definer','wardrobe_private.items','id','INSERT')
     or has_column_privilege('snaplist_wardrobe_definer','wardrobe_private.items','owner_id','UPDATE')
     or has_table_privilege('snaplist_wardrobe_definer','public.items','SELECT')
     or has_table_privilege('snaplist_wardrobe_definer','public.usage_events','INSERT') then
    raise exception 'unexpected privilege';
  end if;
end $$;

set local role authenticated;
set local request.jwt.claim.sub = '';
do $$
begin
  begin
    perform wardrobe_candidate.export_owner();
    raise exception 'missing subject accepted';
  exception when invalid_authorization_specification then null;
  end;
end $$;
set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $$
declare
  result jsonb;
  item jsonb := '{"name":"Synthetic shirt","category":"top","color":"blue","warmth":1,"styles":["casual"],"occasions":["work"],"available":true}';
  profile jsonb := '{"preferredColors":["blue"],"preferredStyles":["casual"],"avoidColors":[],"budgetCad":20.5}';
begin
  result := wardrobe_candidate.export_owner();
  if result <> '{"wardrobeRevision":0,"profileRevision":0,"profile":null,"items":[],"tombstones":[]}' then raise exception 'nonempty fixture'; end if;
  result := wardrobe_candidate.write_item('create',null,item,0,null);
  if result->>'wardrobeRevision' <> '1' or result#>>'{item,revision}' <> '1'
     or (result->'item') - array['id','revision'] <> item then raise exception 'bad create'; end if;
  insert into result_ids values ((result#>>'{item,id}')::uuid);
  begin
    perform wardrobe_candidate.write_item('create',null,item,0,null);
    raise exception 'stale revision accepted';
  exception when raise_exception then
    if sqlerrm <> 'revision_conflict' then raise; end if;
  end;
  begin
    perform wardrobe_candidate.write_item('create',gen_random_uuid(),item,1,null);
    raise exception 'client identity accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform wardrobe_candidate.write_item('create',null,item||'{"photo":"synthetic"}',1,null);
    raise exception 'unexpected item field accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform wardrobe_candidate.write_item('create',null,item||'{"styles":["creator:fake"]}',1,null);
    raise exception 'sensitive item tag accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform wardrobe_candidate.write_profile('set',profile||'{"traditions":["fake"]}',0);
    raise exception 'sensitive profile field accepted';
  exception when invalid_parameter_value then null; end;
  begin
    perform wardrobe_candidate.write_profile('set',profile||'{"budgetCad":0.001}',0);
    raise exception 'fractional cent accepted';
  exception when invalid_parameter_value then null; end;
  result := wardrobe_candidate.write_profile('set',profile,0);
  if result <> jsonb_build_object('profileRevision',1,'profile',profile) then raise exception 'bad profile set'; end if;
  result := wardrobe_candidate.export_owner();
  if result->>'wardrobeRevision'<>'1' or jsonb_array_length(result->'items')<>1
     or result->'profile'<>profile then raise exception 'bad export after failed operations'; end if;
  begin
    perform * from wardrobe_private.items;
    raise exception 'raw table read accepted';
  exception when insufficient_privilege then null; end;
end $$;

-- Same auth role, different synthetic verified subject, independent revisions.
set local request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
do $$
declare
  result jsonb;
  foreign_id uuid := (select id from result_ids);
  item jsonb := '{"name":"Synthetic other","category":"bottom","color":"gray","warmth":1,"styles":[],"occasions":[],"available":true}';
begin
  if wardrobe_candidate.export_owner() <> '{"wardrobeRevision":0,"profileRevision":0,"profile":null,"items":[],"tombstones":[]}' then raise exception 'foreign data exposed'; end if;
  begin
    perform wardrobe_candidate.write_item('update',foreign_id,item,1,1);
    raise exception 'foreign update accepted';
  exception when no_data_found then null; end;
  begin
    perform wardrobe_candidate.write_item('delete',foreign_id,null,1,1);
    raise exception 'foreign delete accepted';
  exception when no_data_found then null; end;
  result := wardrobe_candidate.write_item('create',null,item,0,null);
  if result->>'wardrobeRevision'<>'1' or (result#>>'{item,id}')::uuid=foreign_id then raise exception 'bad other owner create'; end if;
end $$;

set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $$
declare
  result jsonb;
  owned_id uuid := (select id from result_ids);
  item jsonb := '{"name":"Synthetic edited shirt","category":"top","color":"blue","warmth":1,"styles":["casual"],"occasions":["work"],"available":false}';
begin
  result := wardrobe_candidate.write_item('update',owned_id,item,1,1);
  if result->>'wardrobeRevision'<>'2' or result#>>'{item,revision}'<>'2' or result#>>'{item,id}'<>owned_id::text then raise exception 'bad update'; end if;
  begin
    perform wardrobe_candidate.write_item('delete',owned_id,null,2,1);
    raise exception 'stale exact item revision accepted';
  exception when raise_exception then if sqlerrm <> 'revision_conflict' then raise; end if; end;
  result := wardrobe_candidate.write_item('delete',owned_id,null,2,2);
  if result <> jsonb_build_object('wardrobeRevision',3,'deleted',jsonb_build_object('id',owned_id,'revision',3)) then raise exception 'bad delete'; end if;
  begin
    perform wardrobe_candidate.write_item('update',owned_id,item,3,3);
    raise exception 'deleted item reused';
  exception when no_data_found then null; end;
  result := wardrobe_candidate.write_profile('clear',null,1);
  if result <> '{"profileRevision":2,"profile":null}' then raise exception 'bad clear'; end if;
  result := wardrobe_candidate.export_owner();
  if result <> jsonb_build_object('wardrobeRevision',3,'profileRevision',2,'profile',null,
      'items','[]'::jsonb,'tombstones',jsonb_build_array(jsonb_build_object('id',owned_id,'revision',3))) then
    raise exception 'bad tombstone/export';
  end if;
  -- A subtransaction failure must roll back both mutations and revision bump.
  begin
    perform wardrobe_candidate.write_item('create',null,item,3,null);
    raise exception 'synthetic rollback';
  exception when raise_exception then if sqlerrm <> 'synthetic rollback' then raise; end if; end;
  if wardrobe_candidate.export_owner() <> result then raise exception 'rollback did not restore snapshot'; end if;
end $$;

reset role;
set local role snaplist_wardrobe_definer;
set local request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
do $$
begin
  if (select count(*) from wardrobe_private.items)<>1 then raise exception 'definer RLS leaked'; end if;
  begin
    insert into wardrobe_private.items(owner_id,payload) values ('11111111-1111-4111-8111-111111111111',
      '{"name":"Synthetic shirt","category":"top","color":"blue","warmth":1,"styles":[],"occasions":[],"available":true}');
    raise exception 'definer cross-owner insert accepted';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
-- Direct administrative proof of permanent tombstone identity, not a claim
-- that a database administrator cannot disable triggers/constraints.
do $$
declare
  owned_id uuid := (select id from result_ids);
begin
  begin
    update wardrobe_private.owner_state set wardrobe_revision=7
      where owner_id='11111111-1111-4111-8111-111111111111';
    raise exception 'owner revision jump accepted';
  exception when invalid_parameter_value then null; end;
  begin
    update wardrobe_private.owner_state set owner_id=gen_random_uuid(),profile_revision=profile_revision+1
      where owner_id='11111111-1111-4111-8111-111111111111';
    raise exception 'owner identity changed';
  exception when invalid_parameter_value then null; end;
  if (select payload from wardrobe_private.items where id=owned_id) is not null
     or (select revision from wardrobe_private.items where id=owned_id)<>3 then raise exception 'payload not removed'; end if;
  begin
    update wardrobe_private.items set deleted=false, payload='{}', revision=4 where id=owned_id;
    raise exception 'tombstone changed';
  exception when invalid_parameter_value then null; end;
  begin
    delete from wardrobe_private.items where id=owned_id;
    raise exception 'tombstone removed';
  exception when invalid_parameter_value then null; end;
  begin
    insert into wardrobe_private.items(id,owner_id,payload) values (owned_id,
      '22222222-2222-4222-8222-222222222222','{"name":"Synthetic new","category":"top","color":"blue","warmth":1,"styles":[],"occasions":[],"available":true}');
    raise exception 'tombstone ID reused';
  exception when unique_violation then null; end;
  if (select row_to_json(sc) from seller_counts sc)::jsonb <> jsonb_build_object(
      'items',(select count(*) from public.items), 'profiles',(select count(*) from public.profiles),
      'jobs',(select count(*) from public.jobs), 'assets',(select count(*) from public.assets),
      'usage_events',(select count(*) from public.usage_events), 'subscriptions',(select count(*) from public.subscriptions)) then
    raise exception 'seller side effects';
  end if;
  if (select items from seller_baseline) is distinct from (select jsonb_agg(to_jsonb(i)) from public.items i)
     or (select profiles from seller_baseline) is distinct from (select jsonb_agg(to_jsonb(p)) from public.profiles p) then
    raise exception 'seller records changed';
  end if;
end $$;
rollback;
select 'PASS: synthetic PostgreSQL wardrobe ownership, revisions, tombstones, export, rollback, least privilege and seller isolation';
