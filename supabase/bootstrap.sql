-- One-time prerequisite for a new, empty Supabase project.
-- Existing BRIMS databases must keep their own migration history.
begin;
do $$
begin
  if to_regclass('public.residents') is not null
     or to_regclass('public.admin_profiles') is not null then
    raise exception 'BRIMS already exists. Skip bootstrap and use the migration history.';
  end if;
end;
$$;

create table public.admin_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  full_name text,
  role text not null default 'admin',
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create function public.is_active_admin()
returns boolean language sql stable security definer set search_path = ''
as $$ select exists (
  select 1 from public.admin_profiles
  where user_id = (select auth.uid()) and is_active
); $$;
revoke all on function public.is_active_admin() from public, anon;
grant execute on function public.is_active_admin() to authenticated;

-- Keep this column order: the early admin view uses r.* and a later migration
-- expands it with an explicitly ordered list.
create table public.residents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users(id),
  tracking_number text not null unique default ('CENSUS-' || upper(gen_random_uuid()::text)),
  region text not null default 'CAR',
  province text not null default 'Benguet',
  city_municipality text not null default 'Baguio City',
  barangay text not null default 'Old Lucban',
  philsys_number text,
  last_name text not null,
  suffix text,
  first_name text not null,
  middle_name text,
  birth_date date not null,
  birth_place text not null,
  sex text not null check (sex in ('Male', 'Female')),
  civil_status text not null,
  religion text,
  residential_address text not null,
  citizenship text not null default 'Filipino',
  profession_occupation text,
  contact_number text,
  email_address text,
  highest_education text,
  education_status text,
  vocational_course text,
  tenurial_status text constraint residents_tenurial_status_check
    check (tenurial_status in ('Landlord/Landlady','House Owner','Sharer','Caretaker','Renter',
      'Owned','Rented','Rent Free','Living with Relatives','Informal Settler','Others')),
  monthly_rent numeric(12,2),
  status text not null default 'pending_review'
    check (status in ('pending_review','verified','returned','rejected')),
  submitted_at timestamptz not null default now(),
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  household_photo_url text,
  philsys_number_normalized text generated always as
    (nullif(regexp_replace(lower(coalesce(philsys_number,'')), '[^a-z0-9]', '', 'g'), '')) stored
);

create schema if not exists private;
grant usage on schema private to authenticated;
-- Used by the existing census UI. Never return a matching profile or its ID.
create function private.check_resident_duplicate(
  candidate_philsys text, candidate_first_name text, candidate_middle_name text,
  candidate_last_name text, candidate_birth_date date
) returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  philsys text := nullif(regexp_replace(lower(coalesce(candidate_philsys,'')), '[^a-z0-9]', '', 'g'), '');
  first_key text := regexp_replace(lower(btrim(coalesce(candidate_first_name,''))), '[[:space:]]+', ' ', 'g');
  middle_key text := regexp_replace(lower(btrim(coalesce(candidate_middle_name,''))), '[[:space:]]+', ' ', 'g');
  last_key text := regexp_replace(lower(btrim(coalesce(candidate_last_name,''))), '[[:space:]]+', ' ', 'g');
begin
  if actor is null then raise exception 'Authentication is required.' using errcode = '42501'; end if;
  return jsonb_build_object('duplicate', exists (
    select 1 from public.residents r where r.user_id is distinct from actor
    and (r.philsys_number_normalized = philsys or (
      r.birth_date = candidate_birth_date
      and regexp_replace(lower(btrim(r.first_name)), '[[:space:]]+', ' ', 'g') = first_key
      and regexp_replace(lower(btrim(r.last_name)), '[[:space:]]+', ' ', 'g') = last_key
      and (middle_key = '' or nullif(btrim(r.middle_name),'') is null
        or regexp_replace(lower(btrim(r.middle_name)), '[[:space:]]+', ' ', 'g') = middle_key)
    ))
  ));
end; $$;
create function public.check_resident_duplicate(
  candidate_philsys text, candidate_first_name text, candidate_middle_name text,
  candidate_last_name text, candidate_birth_date date
) returns jsonb language sql security invoker set search_path = ''
as $$ select private.check_resident_duplicate($1,$2,$3,$4,$5); $$;
revoke all on function private.check_resident_duplicate(text,text,text,text,date),
  public.check_resident_duplicate(text,text,text,text,date) from public, anon;
grant execute on function private.check_resident_duplicate(text,text,text,text,date),
  public.check_resident_duplicate(text,text,text,text,date) to authenticated;

create table public.categories (
  id integer generated by default as identity primary key,
  name text not null unique,
  description text
);
insert into public.categories(name) values
  ('None'),('Senior Citizen'),('PWD'),('Solo Parent'),('4Ps Beneficiary'),
  ('Indigenous People'),('Youth'),('OFW'),('Pregnant Woman'),('Others');
create table public.resident_categories (
  resident_id uuid not null references public.residents(id) on delete cascade,
  category_id integer not null references public.categories(id),
  indigenous_group text,
  other_description text,
  primary key (resident_id, category_id)
);
create table public.government_ids (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid not null references public.residents(id) on delete cascade,
  id_type text not null,
  id_number text,
  front_image_url text,
  back_image_url text,
  is_verified boolean not null default false,
  created_at timestamptz not null default now()
);
create table public.face_verifications (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid not null references public.residents(id) on delete cascade,
  captured_face_url text,
  is_matched boolean not null default false,
  match_distance double precision,
  similarity_score double precision,
  liveness_passed boolean not null default false,
  liveness_actions jsonb not null default '[]',
  verification_recommendation text,
  id_quality jsonb not null default '{}',
  verification_status text default 'passed' check (verification_status in ('passed','skipped')),
  verification_reason text,
  device_type text,
  verified_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create table public.remarks (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid not null references public.residents(id) on delete cascade,
  admin_id uuid not null references public.admin_profiles(id),
  remark_text text not null,
  status_change text not null,
  created_at timestamptz not null default now()
);
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid not null references public.residents(id) on delete cascade,
  title text not null,
  message text not null,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid not null references public.residents(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  service_type text not null,
  -- The second migration replaces the old generated fee with the service rules.
  fee numeric(10,2) generated always as (0::numeric) stored not null check (fee >= 0),
  appointment_date date not null,
  appointment_time time not null,
  purpose text not null,
  status text not null default 'pending'
    check (status in ('pending','confirmed','completed','cancelled','rejected')),
  admin_notes text,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 3 and 120),
  message text not null check (char_length(btrim(message)) between 5 and 2000),
  priority text not null default 'info' check (priority in ('info','important','urgent')),
  audience text not null default 'all'
    check (audience in ('all','pending_review','verified','returned','rejected')),
  is_published boolean not null default true,
  published_at timestamptz not null default now(),
  expires_at timestamptz,
  created_by uuid references public.admin_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expires_at is null or expires_at > published_at)
);

do $$
declare tbl text;
begin
  foreach tbl in array array['admin_profiles','residents','categories','resident_categories',
    'government_ids','face_verifications','remarks','notifications','audit_logs','appointments','announcements']
  loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('revoke all on public.%I from public, anon, authenticated', tbl);
    execute format('grant select on public.%I to authenticated', tbl);
  end loop;
  foreach tbl in array array['resident_categories','government_ids','face_verifications','remarks','notifications']
  loop
    execute format(
      'create policy accessible_resident_record on public.%1$I for select to authenticated
        using (exists (select 1 from public.residents r where r.id = %1$I.resident_id))', tbl);
  end loop;
end;
$$;
grant update on public.residents to authenticated;
grant update (fee, status, admin_notes) on public.appointments to authenticated;
grant insert, update, delete on public.announcements to authenticated;

create policy own_admin_profile on public.admin_profiles for select to authenticated
  using (user_id = (select auth.uid()));
create policy accessible_residents on public.residents for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_active_admin()));
create policy categories_list on public.categories for select to authenticated using (true);
create policy accessible_appointments on public.appointments for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_active_admin()));
create policy admin_appointment_updates on public.appointments for update to authenticated
  using ((select public.is_active_admin())) with check ((select public.is_active_admin()));
create policy admin_audit_read on public.audit_logs for select to authenticated using ((select public.is_active_admin()));
create policy admin_announcement_read on public.announcements for select to authenticated using ((select public.is_active_admin()));
create policy admin_announcement_create on public.announcements for insert to authenticated with check ((select public.is_active_admin()));
create policy admin_announcement_delete on public.announcements for delete to authenticated using ((select public.is_active_admin()));

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
  ('resident-verification','resident-verification',false,8388608,array['image/jpeg','image/png','image/webp']),
  ('household-images','household-images',false,8388608,array['image/jpeg','image/png','image/webp']);
create policy brims_upload_own_census_images on storage.objects for insert to authenticated
  with check (bucket_id in ('resident-verification','household-images')
    and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy brims_read_verification_images on storage.objects for select to authenticated
  using (bucket_id = 'resident-verification' and
    ((storage.foldername(name))[1] = (select auth.uid())::text or (select public.is_active_admin())));
create policy brims_update_own_census_images on storage.objects for update to authenticated
  using (bucket_id in ('resident-verification','household-images')
    and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id in ('resident-verification','household-images')
    and (storage.foldername(name))[1] = (select auth.uid())::text);

alter publication supabase_realtime add table public.notifications, public.appointments, public.residents;
commit;
