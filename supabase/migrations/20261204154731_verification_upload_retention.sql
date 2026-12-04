begin;
set local lock_timeout = '5s';

-- Only the maintenance worker can claim objects. A claim prevents an old
-- upload from being attached while the worker deletes it via Storage.
create table private.census_upload_cleanup_claims (
  bucket_id text not null,
  object_name text not null,
  claimed_at timestamptz not null,
  primary key (bucket_id, object_name)
);
alter table private.census_upload_cleanup_claims enable row level security;
revoke all on private.census_upload_cleanup_claims from public, anon, authenticated;

create function private.unlinked_census_upload(p_bucket text, p_name text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select case p_bucket
    when 'resident-verification' then
      not exists (select 1 from public.government_ids g
        where g.front_image_url = p_name or g.back_image_url = p_name)
      and not exists (select 1 from public.face_verifications f
        where f.captured_face_url = p_name)
    when 'household-images' then
      not exists (select 1 from public.residents r where r.household_photo_url = p_name)
    else false
  end;
$$;
revoke all on function private.unlinked_census_upload(text, text) from public, anon, authenticated;

-- Match the Storage metadata row locks used by the existing evidence checks.
-- Any new reference waits for an in-progress claim, and a claim skips a row
-- currently being attached to a census. Existing paths can still be read.
create function private.protect_census_upload_link()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  bucket text := tg_argv[0];
  field text;
  path text;
begin
  for field in select unnest(tg_argv[1:]) loop
    path := to_jsonb(new)->>field;
    if nullif(path, '') is null or
       (tg_op = 'UPDATE' and path is not distinct from to_jsonb(old)->>field) then
      continue;
    end if;
    perform 1 from storage.objects o where o.bucket_id = bucket and o.name = path for share;
    if bucket = 'household-images' and auth.uid() is not null then
      -- Direct updates and the census RPC both go through this trigger.
      if not exists (select 1 from storage.objects o
        where o.bucket_id = bucket and o.name = path
          and split_part(path, '/', 1) = (to_jsonb(new)->>'user_id')
          and coalesce(o.owner_id, o.owner::text) = (to_jsonb(new)->>'user_id')
          and coalesce((o.metadata->>'size')::numeric, 0) > 0
          and o.metadata->>'mimetype' in ('image/jpeg','image/png','image/webp')
          and o.is_delete_marker is not true) then
        raise exception 'Attach a household photo uploaded by this account.' using errcode = '22023';
      end if;
    end if;
    if exists (select 1 from private.census_upload_cleanup_claims c
      where c.bucket_id = bucket and c.object_name = path) then
      raise exception 'This upload has expired. Attach a new image before submitting.' using errcode = '22023';
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function private.protect_census_upload_link() from public, anon, authenticated;

create trigger protect_census_id_upload_links
before insert or update of front_image_url, back_image_url on public.government_ids
for each row execute function private.protect_census_upload_link(
  'resident-verification', 'front_image_url', 'back_image_url');
create trigger protect_census_face_upload_link
before insert or update of captured_face_url on public.face_verifications
for each row execute function private.protect_census_upload_link(
  'resident-verification', 'captured_face_url');
create trigger protect_census_household_upload_link
before insert or update of household_photo_url on public.residents
for each row execute function private.protect_census_upload_link(
  'household-images', 'household_photo_url');

create index residents_household_photo_path_idx on public.residents(household_photo_url)
where household_photo_url is not null;

-- Like government ID evidence, household images attached to a record must
-- survive a failed client response and cannot be overwritten or reused.
create function private.can_change_census_upload(p_bucket text, p_name text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select (select auth.uid()) is not null
    and split_part(p_name, '/', 1) = (select auth.uid())::text
    and private.unlinked_census_upload(p_bucket, p_name)
    and not exists (select 1 from private.census_upload_cleanup_claims c
      where c.bucket_id = p_bucket and c.object_name = p_name)
$$;
revoke all on function private.can_change_census_upload(text, text) from public, anon;
grant execute on function private.can_change_census_upload(text, text) to authenticated;

create policy "Census upload paths cannot be reused after claim"
  on storage.objects as restrictive for insert to authenticated
  with check (bucket_id not in ('resident-verification', 'household-images')
    or private.can_change_census_upload(bucket_id, name));
create policy "Census uploads cannot be changed after linking or claim"
  on storage.objects as restrictive for update to authenticated
  using (bucket_id not in ('resident-verification', 'household-images')
    or private.can_change_census_upload(bucket_id, name))
  with check (bucket_id not in ('resident-verification', 'household-images')
    or private.can_change_census_upload(bucket_id, name));
create policy "Census uploads cannot be deleted after linking or claim"
  on storage.objects as restrictive for delete to authenticated
  using (bucket_id not in ('resident-verification', 'household-images')
    or private.can_change_census_upload(bucket_id, name));

create function private.claim_expired_census_uploads()
returns table (bucket text, path text)
language plpgsql security definer set search_path = ''
as $$
declare
  uuid_pattern constant text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  evidence_pattern text := '^' || uuid_pattern || '/' || uuid_pattern ||
    '([/-])(id-front|id-back|captured-face)\.(jpg|jpeg|png|webp)$';
  household_pattern text := '^' || uuid_pattern || '/' || uuid_pattern ||
    '-household\.(jpg|jpeg|png|webp)$';
  cutoff timestamptz := now() - interval '8 days';
  retry_before timestamptz := now() - interval '20 minutes';
  candidate record;
begin
  -- A failed Storage removal leaves the claim in place for another pass.
  delete from private.census_upload_cleanup_claims c
  where not exists (select 1 from storage.objects o
    where o.bucket_id = c.bucket_id and o.name = c.object_name and o.is_delete_marker is not true);

  for candidate in
    select o.bucket_id, o.name from storage.objects o
    where ((o.bucket_id = 'resident-verification' and o.name ~ evidence_pattern)
           or (o.bucket_id = 'household-images' and o.name ~ household_pattern))
      and coalesce(o.owner_id, o.owner::text) = split_part(o.name, '/', 1)
      and greatest(o.created_at, o.updated_at) < cutoff
      and o.is_delete_marker is not true
      and private.unlinked_census_upload(o.bucket_id, o.name)
      and not exists (select 1 from private.census_upload_cleanup_claims c
        where c.bucket_id = o.bucket_id and c.object_name = o.name and c.claimed_at >= retry_before)
    order by greatest(o.created_at, o.updated_at), o.name
    limit 100
    for update of o skip locked
  loop
    -- Recheck after locking, in case a submission committed since the scan.
    if not private.unlinked_census_upload(candidate.bucket_id, candidate.name) then
      continue;
    end if;
    insert into private.census_upload_cleanup_claims (bucket_id, object_name, claimed_at)
      values (candidate.bucket_id, candidate.name, now())
      on conflict (bucket_id, object_name) do update set claimed_at = excluded.claimed_at
      where census_upload_cleanup_claims.claimed_at < retry_before;
    if found then
      bucket := candidate.bucket_id;
      path := candidate.name;
      return next;
    end if;
  end loop;
end;
$$;
revoke all on function private.claim_expired_census_uploads() from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.claim_expired_census_uploads() to service_role;

create function public.claim_expired_census_uploads()
returns table (bucket text, path text)
language sql security invoker set search_path = ''
as $$ select * from private.claim_expired_census_uploads(); $$;
revoke all on function public.claim_expired_census_uploads() from public, anon, authenticated;
grant execute on function public.claim_expired_census_uploads() to service_role;

notify pgrst, 'reload schema';
commit;
