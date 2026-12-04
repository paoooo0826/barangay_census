-- Run after all migrations in a disposable test database. No image bytes or
-- accounts are retained. Metadata only is enough to exercise the SQL claims.
begin;
do $$
declare
  actor uuid := gen_random_uuid();
  other_actor uuid := gen_random_uuid();
  resident uuid;
  address text := gen_random_uuid()::text;
  linked_id text := actor || '/' || gen_random_uuid() || '/id-front.jpg';
  linked_house text := actor || '/' || gen_random_uuid() || '-household.jpg';
  orphan_id text := actor || '/' || gen_random_uuid() || '/captured-face.jpg';
  orphan_house text := actor || '/' || gen_random_uuid() || '-household.jpg';
  recent_id text := actor || '/' || gen_random_uuid() || '/id-back.jpg';
  unmanaged text := actor || '/other-file.jpg';
  claimed text[];
begin
  insert into auth.users (id, email)
    values (actor, actor || '@test.invalid'), (other_actor, other_actor || '@test.invalid');
  insert into storage.objects (bucket_id, name, owner_id, metadata, created_at, updated_at)
  select b, p, actor::text, '{"size":128,"mimetype":"image/jpeg"}',
    now() - age, now() - age from (values
    ('resident-verification', linked_id, interval '10 days'),
    ('household-images', linked_house, interval '10 days'),
    ('resident-verification', orphan_id, interval '10 days'),
    ('household-images', orphan_house, interval '10 days'),
    ('resident-verification', recent_id, interval '7 days'),
    ('resident-verification', unmanaged, interval '10 days')
  ) fixture(b, p, age);
  insert into public.residents(user_id, first_name, last_name, birth_date, birth_place,
    sex, civil_status, residential_address, household_photo_url)
  values (actor,'Retention',address,'1990-01-01','Baguio','Female','Single','Fixture',linked_house)
  returning id into resident;
  insert into public.government_ids(resident_id, id_type, front_image_url)
  values (resident,'PhilSys ID',linked_id);

  perform set_config('request.jwt.claim.sub', actor::text, true);
  execute 'set local role authenticated';
  begin
    perform public.claim_expired_census_uploads();
    raise exception 'Resident can call the worker RPC';
  exception when insufficient_privilege then null; end;
  perform set_config('storage.allow_delete_query','true',true);
  delete from storage.objects where bucket_id = 'household-images' and name = linked_house;
  if not exists (select 1 from storage.objects where name = linked_house) then
    raise exception 'A resident deleted a linked household photo';
  end if;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);

  execute 'set local role service_role';
  select array_agg(path) into claimed from public.claim_expired_census_uploads();
  if not (coalesce(claimed,'{}') @> array[orphan_id, orphan_house])
      or coalesce(claimed,'{}') && array[linked_id, linked_house, recent_id, unmanaged] then
    raise exception 'Cleanup did not distinguish linked, expired, current and unmanaged files';
  end if;
  if exists (select 1 from public.claim_expired_census_uploads() where path in (orphan_id,orphan_house)) then
    raise exception 'A second worker could claim the same batch immediately';
  end if;
  execute 'reset role';

  begin
    update public.government_ids set front_image_url = orphan_id where resident_id = resident;
    raise exception 'A claimed path was attached to a census';
  exception when invalid_parameter_value then null; end;
  begin
    update public.residents set household_photo_url = orphan_house where id = resident;
    raise exception 'A claimed household photo was attached to a census';
  exception when invalid_parameter_value then null; end;

  update private.census_upload_cleanup_claims set claimed_at = now() - interval '25 minutes'
    where object_name in (orphan_id,orphan_house);
  execute 'set local role service_role';
  if (select count(*) from public.claim_expired_census_uploads() where path in (orphan_id,orphan_house)) <> 2 then
    raise exception 'A failed Storage removal could not be retried';
  end if;
  execute 'reset role';
end;
$$;
rollback;
