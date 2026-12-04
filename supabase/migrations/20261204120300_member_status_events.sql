-- Mutqin for Sisters: automatic INITIAL elimination (إقصاء مبدئي تلقائي), with a full audit trail.
--
-- Initial elimination stays what it has always been: profiles.active = false (every server rule already
-- blocks an inactive member; nothing is deleted, the admin restores her with one button). New here:
--
--   * public.member_status_events: every elimination / restoration, AUTOMATIC or MANUAL, with program
--     date, time, actor, reason and the debt / baseline snapshot. Rows are never updated or deleted
--     (a permanent account deletion cascades, as for the rest of her history).
--   * public.auto_elimination_checks: one row per member and program date — her outstanding past debt
--     in each track, her ALLOWANCE (the lowest debt recorded since her baseline: old debt does not count)
--     and the NEW misses = debt − allowance. 3 new misses in either track → automatic initial elimination.
--   * public.auto_elimination_config: kill switch, threshold and effective_from (the first program date
--     the rule applies; never in the past — nobody is eliminated retroactively).
--   * public.auto_elimination_runs: one row per scheduled run (monitoring).
--   * public.auto_elimination_apply: the ONLY automatic writer. Under the batch's program-state version
--     lock it rejects a decision computed from a stale snapshot (any change of calendar, settings,
--     submissions, reviews, peer tests, memberships or account state since the job read the version, a
--     new program date, or a peer-test window that opened/closed meanwhile): nothing is written and the
--     next run retries. Idempotent: one check per member and date, one automatic event per member and date.
--   * public.member_set_active: manual elimination / restoration (admin-users Edge Function) with its
--     event; a restoration stores the member's current debt as her new allowance (new baseline).
--
-- No existing row changes.

-- ---------------------------------------------------------------------------------------------------
-- 1. TABLES
-- ---------------------------------------------------------------------------------------------------

create table public.auto_elimination_config (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  effective_from date,
  threshold smallint not null default 3 check (threshold between 1 and 30),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);

insert into public.auto_elimination_config (id) values (true);

comment on table public.auto_elimination_config is
  'Automatic initial elimination: kill switch (enabled), first program date it applies (effective_from, never in the past) and threshold of NEW missed program days.';

create table public.member_status_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  batch_id uuid references public.batches(id) on delete set null,
  cycle_id uuid references public.cycles(id) on delete set null,
  event_type text not null check (event_type in ('eliminated', 'restored')),
  source text not null check (source in ('automatic', 'manual')),
  reason_code text not null check (reason_code in ('tasmia_misses', 'revision_misses', 'both', 'manual')),
  reason_text text check (reason_text is null or char_length(reason_text) <= 500),
  program_date date not null,
  details jsonb not null default '{}'::jsonb,
  actor_id uuid references public.profiles(id) on delete set null,
  actor_name_snapshot text,
  member_name_snapshot text not null,
  created_at timestamptz not null default now(),
  constraint member_status_events_restore_is_manual check (event_type = 'eliminated' or source = 'manual'),
  constraint member_status_events_auto_reason check (source = 'manual' or reason_code <> 'manual')
);

create unique index member_status_events_auto_once
  on public.member_status_events (user_id, program_date) where event_type = 'eliminated' and source = 'automatic';
create index member_status_events_user_idx on public.member_status_events (user_id, created_at desc);
create index member_status_events_batch_idx on public.member_status_events (batch_id, created_at desc);

comment on table public.member_status_events is
  'Initial elimination / restoration history of members (automatic or manual): when, why, by whom, with the debt and baseline snapshot. Never updated or deleted.';

create table public.auto_elimination_checks (
  user_id uuid not null references public.profiles(id) on delete cascade,
  program_date date not null,
  batch_id uuid not null references public.batches(id) on delete cascade,
  cycle_id uuid not null references public.cycles(id) on delete cascade,
  epoch_key text not null,
  epoch_started_on date not null,
  tasmia_debt integer not null check (tasmia_debt >= 0),
  revision_debt integer not null check (revision_debt >= 0),
  tasmia_allowance integer not null check (tasmia_allowance between 0 and tasmia_debt),
  revision_allowance integer not null check (revision_allowance between 0 and revision_debt),
  tasmia_new integer not null check (tasmia_new = tasmia_debt - tasmia_allowance),
  revision_new integer not null check (revision_new = revision_debt - revision_allowance),
  outcome text not null check (outcome in ('ok', 'eliminated')),
  run_id uuid,
  evaluated_at timestamptz not null default now(),
  primary key (user_id, program_date)
);

create index auto_elimination_checks_batch_idx on public.auto_elimination_checks (batch_id, program_date desc);

comment on table public.auto_elimination_checks is
  'Daily automatic-elimination check of one member: past debt per track, allowance (lowest debt since her baseline) and NEW misses = debt - allowance.';

create table public.auto_elimination_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  program_date date not null,
  status text not null default 'running' check (status in ('running', 'ok', 'partial', 'error', 'disabled')),
  batches integer not null default 0,
  evaluated integer not null default 0,
  eliminated integer not null default 0,
  stale integer not null default 0,
  errors jsonb not null default '[]'::jsonb
);

create index auto_elimination_runs_started_idx on public.auto_elimination_runs (started_at desc);

-- ---------------------------------------------------------------------------------------------------
-- 2. RLS: members read their own history, admins the members of the batches they manage
-- ---------------------------------------------------------------------------------------------------

create function app_private.can_view_member_status(p_user_id uuid, p_batch_id uuid) returns boolean
    language sql stable security definer
    set search_path to ''
    as $$
  select p_user_id = auth.uid()
      or app_private.is_master_admin()
      or p_batch_id in (select app_private.managed_batch_ids())
      or exists (
        select 1 from public.batch_memberships m
        where m.user_id = p_user_id and m.membership_role = 'member'
          and m.batch_id in (select app_private.managed_batch_ids())
      )
$$;

alter table public.auto_elimination_config enable row level security;
alter table public.member_status_events enable row level security;
alter table public.auto_elimination_checks enable row level security;
alter table public.auto_elimination_runs enable row level security;

create policy auto_elimination_config_select on public.auto_elimination_config
  for select to authenticated using (true);
create policy member_status_events_select on public.member_status_events
  for select to authenticated using (app_private.can_view_member_status(user_id, batch_id));
create policy auto_elimination_checks_select on public.auto_elimination_checks
  for select to authenticated using (app_private.can_view_member_status(user_id, batch_id));
create policy auto_elimination_runs_select on public.auto_elimination_runs
  for select to authenticated using (exists (select 1 from app_private.managed_batch_ids()));

-- ---------------------------------------------------------------------------------------------------
-- 3. AUTOMATIC ELIMINATION (service role: the auto-eliminations Edge Function, run by pg_cron)
-- ---------------------------------------------------------------------------------------------------

create function public.auto_elimination_apply(
  p_batch_id uuid, p_version bigint, p_program_date date, p_evaluated_at timestamptz, p_run_id uuid, p_items jsonb) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_cfg       public.auto_elimination_config;
  v_version   bigint;
  v_cycle_id  uuid;
  v_item      jsonb;
  v_user      uuid;
  v_profile   public.profiles;
  v_t_debt    integer;
  v_r_debt    integer;
  v_t_allow   integer;
  v_r_allow   integer;
  v_elim      boolean;
  v_reason    text;
  v_rows      integer;
  v_checked   integer := 0;
  v_already   integer := 0;
  v_skipped   integer := 0;
  v_eliminated integer := 0;
begin
  -- The lock every writer of this batch's program state takes (their version bump): from here until
  -- commit nothing that changes a member's debt can interleave.
  insert into app_private.batch_program_versions (batch_id) values (p_batch_id) on conflict (batch_id) do nothing;
  select v.version into v_version from app_private.batch_program_versions v where v.batch_id = p_batch_id for update;

  if v_version is distinct from p_version then
    return jsonb_build_object('status', 'stale', 'reason', 'program_state_changed');
  end if;
  if app_private.program_today() is distinct from p_program_date then
    return jsonb_build_object('status', 'stale', 'reason', 'program_date_changed');
  end if;

  select c.id into v_cycle_id from public.cycles c where c.batch_id = p_batch_id and c.status = 'active';
  if v_cycle_id is null then
    return jsonb_build_object('status', 'stale', 'reason', 'no_active_cycle');
  end if;

  -- A peer-test window that opened or closed after the job evaluated changes the checkpoint.
  if exists (
    select 1 from public.peer_tests t
    where t.cycle_id = v_cycle_id
      and ((t.visible_from > p_evaluated_at and t.visible_from <= now())
        or (t.visible_until > p_evaluated_at and t.visible_until <= now()))
  ) then
    return jsonb_build_object('status', 'stale', 'reason', 'peer_test_window');
  end if;

  select * into v_cfg from public.auto_elimination_config where id;
  if not coalesce(v_cfg.enabled, false) or v_cfg.effective_from is null or v_cfg.effective_from > p_program_date then
    return jsonb_build_object('status', 'disabled');
  end if;

  for v_item in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_user := (v_item ->> 'user_id')::uuid;
    if (v_item ->> 'cycle_id')::uuid is distinct from v_cycle_id then
      raise exception 'auto_elimination_apply: item of another cycle' using errcode = 'check_violation';
    end if;

    select p.* into v_profile from public.profiles p where p.id = v_user for update;
    if v_profile.id is null or v_profile.role <> 'member' or not v_profile.active
       or not exists (select 1 from public.batch_memberships m
                      where m.user_id = v_user and m.batch_id = p_batch_id and m.membership_role = 'member') then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    v_t_debt := (v_item ->> 'tasmia_debt')::integer;
    v_r_debt := (v_item ->> 'revision_debt')::integer;
    v_t_allow := (v_item ->> 'tasmia_allowance')::integer;
    v_r_allow := (v_item ->> 'revision_allowance')::integer;
    v_elim := (v_t_debt - v_t_allow) >= v_cfg.threshold or (v_r_debt - v_r_allow) >= v_cfg.threshold;
    if v_elim is distinct from coalesce((v_item ->> 'eliminate')::boolean, false) then
      raise exception 'auto_elimination_apply: decision does not match the threshold' using errcode = 'check_violation';
    end if;

    insert into public.auto_elimination_checks
      (user_id, program_date, batch_id, cycle_id, epoch_key, epoch_started_on, tasmia_debt, revision_debt,
       tasmia_allowance, revision_allowance, tasmia_new, revision_new, outcome, run_id)
    values (v_user, p_program_date, p_batch_id, v_cycle_id, v_item ->> 'epoch_key', (v_item ->> 'epoch_started_on')::date,
            v_t_debt, v_r_debt, v_t_allow, v_r_allow, v_t_debt - v_t_allow, v_r_debt - v_r_allow,
            case when v_elim then 'eliminated' else 'ok' end, p_run_id)
    on conflict (user_id, program_date) do nothing;
    get diagnostics v_rows = row_count;
    if v_rows = 0 then
      v_already := v_already + 1;
      continue;
    end if;
    v_checked := v_checked + 1;

    if v_elim then
      v_reason := case
        when (v_t_debt - v_t_allow) >= v_cfg.threshold and (v_r_debt - v_r_allow) >= v_cfg.threshold then 'both'
        when (v_t_debt - v_t_allow) >= v_cfg.threshold then 'tasmia_misses'
        else 'revision_misses'
      end;
      update public.profiles set active = false, deactivated_at = now() where id = v_user;
      insert into public.member_status_events
        (user_id, batch_id, cycle_id, event_type, source, reason_code, reason_text, program_date, details, member_name_snapshot)
      values (v_user, p_batch_id, v_cycle_id, 'eliminated', 'automatic', v_reason,
              left(v_item ->> 'reason_text', 500), p_program_date,
              coalesce(v_item -> 'details', '{}'::jsonb) || jsonb_build_object('run_id', p_run_id, 'threshold', v_cfg.threshold),
              v_profile.full_name);
      v_eliminated := v_eliminated + 1;
    end if;
  end loop;

  return jsonb_build_object('status', 'ok', 'checked', v_checked, 'already', v_already, 'skipped', v_skipped, 'eliminated', v_eliminated);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 4. MANUAL ELIMINATION / RESTORATION (service role: admin-users checks the permission)
-- ---------------------------------------------------------------------------------------------------

create function public.member_set_active(
  p_user_id uuid, p_active boolean, p_actor uuid, p_reason text, p_snapshot jsonb, p_expected_version bigint) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_profile  public.profiles;
  v_batch    uuid;
  v_cycle    uuid;
  v_version  bigint;
  v_event    public.member_status_events;
  v_reason   text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  select m.batch_id into v_batch from public.batch_memberships m where m.user_id = p_user_id and m.membership_role = 'member';
  if v_batch is not null then
    insert into app_private.batch_program_versions (batch_id) values (v_batch) on conflict (batch_id) do nothing;
    select v.version into v_version from app_private.batch_program_versions v where v.batch_id = v_batch for update;
    -- A restoration's debt snapshot must come from the current program state.
    if p_expected_version is not null and v_version is distinct from p_expected_version then
      raise exception 'تغيّرت بيانات الدفعة أثناء الحفظ؛ أعيدي المحاولة.' using errcode = 'serialization_failure';
    end if;
    select c.id into v_cycle from public.cycles c where c.batch_id = v_batch and c.status = 'active';
  end if;

  select p.* into v_profile from public.profiles p where p.id = p_user_id for update;
  if v_profile.id is null then
    raise exception 'العضو غير موجود' using errcode = 'no_data_found';
  end if;
  if v_profile.role <> 'member' then
    raise exception 'الإقصاء المبدئي خاص بحسابات الأعضاء' using errcode = 'check_violation';
  end if;
  if v_reason is not null and char_length(v_reason) > 500 then
    raise exception 'سبب الإقصاء طويل جدًا (500 حرف كحد أقصى)' using errcode = 'check_violation';
  end if;
  if v_profile.active = p_active then
    return jsonb_build_object('changed', false);
  end if;

  update public.profiles
  set active = p_active, deactivated_at = case when p_active then null else now() end
  where id = p_user_id;

  insert into public.member_status_events
    (user_id, batch_id, cycle_id, event_type, source, reason_code, reason_text, program_date, details,
     actor_id, actor_name_snapshot, member_name_snapshot)
  values (p_user_id, v_batch, v_cycle, case when p_active then 'restored' else 'eliminated' end, 'manual', 'manual', v_reason,
          app_private.program_today(), coalesce(p_snapshot, '{}'::jsonb) || jsonb_build_object('cycle_id', v_cycle),
          p_actor, (select btrim(a.full_name) from public.profiles a where a.id = p_actor), v_profile.full_name)
  returning * into v_event;

  return jsonb_build_object('changed', true, 'event', to_jsonb(v_event));
end;
$$;

-- Kill switch / effective date (service role: admin-actions, master admins only).
create function public.auto_elimination_configure(p_enabled boolean, p_effective_from date, p_actor uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_cfg   public.auto_elimination_config;
  v_from  date;
begin
  select * into v_cfg from public.auto_elimination_config where id for update;
  v_from := coalesce(p_effective_from, v_cfg.effective_from, app_private.program_today());
  if p_enabled and v_from < app_private.program_today() and v_from is distinct from v_cfg.effective_from then
    raise exception 'لا يمكن أن يبدأ الإقصاء التلقائي بتاريخ ماضٍ' using errcode = 'check_violation';
  end if;
  update public.auto_elimination_config
  set enabled = p_enabled, effective_from = case when p_enabled then v_from else v_cfg.effective_from end,
      updated_at = now(), updated_by = p_actor
  where id
  returning * into v_cfg;
  return to_jsonb(v_cfg);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 5. PRIVILEGES
-- ---------------------------------------------------------------------------------------------------

do $$
declare
  t text;
  f text;
  r text;
begin
  foreach t in array array['public.auto_elimination_config', 'public.member_status_events', 'public.auto_elimination_checks', 'public.auto_elimination_runs'] loop
    execute format('revoke all on table %s from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on table %s from %I', t, r);
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('grant select on table %s to authenticated', t);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select on table public.auto_elimination_config, public.member_status_events, public.auto_elimination_checks to service_role';
    execute 'grant select, insert, update on table public.auto_elimination_runs to service_role';
  end if;

  foreach f in array array[
    'app_private.can_view_member_status(uuid, uuid)',
    'public.auto_elimination_apply(uuid, bigint, date, timestamptz, uuid, jsonb)',
    'public.member_set_active(uuid, boolean, uuid, text, jsonb, bigint)',
    'public.auto_elimination_configure(boolean, date, uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function app_private.can_view_member_status(uuid, uuid) to authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function app_private.can_view_member_status(uuid, uuid) to service_role';
    execute 'grant execute on function public.auto_elimination_apply(uuid, bigint, date, timestamptz, uuid, jsonb) to service_role';
    execute 'grant execute on function public.member_set_active(uuid, boolean, uuid, text, jsonb, bigint) to service_role';
    execute 'grant execute on function public.auto_elimination_configure(boolean, date, uuid) to service_role';
  end if;
end;
$$;
