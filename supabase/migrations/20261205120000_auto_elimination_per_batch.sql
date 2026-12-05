-- Mutqin for Sisters: automatic initial elimination configured PER BATCH (follow-up of
-- 20261204120300_member_status_events.sql, which is already applied in production).
--
--   * public.auto_elimination_batch_config: one row per batch — enabled, effective_from (first program
--     date the rule counts), threshold (NEW missed program days in ONE track, 1..30). No row = disabled.
--     Stopping a batch only sets enabled = false: its date and threshold stay saved. Re-enabling needs a
--     fresh effective_from (today or later), so days missed while it was stopped never count.
--   * Every change of a batch's configuration bumps that batch's program-state version (same lock as
--     submissions, rest days, settings, …): a worker that decided with the old configuration is stale.
--     auto_elimination_apply also compares the configuration the worker used with the current one under
--     the lock — any difference (stopped, other date, other threshold) → 'stale', nothing written.
--   * public.auto_elimination_run_batches: the outcome of every batch in every scheduled run
--     (evaluated / disabled / skipped / stale / error).
--   * The global singleton public.auto_elimination_config is removed (it was never enabled; nothing is
--     copied, so no batch becomes enabled by this migration). Its configure / apply functions are
--     replaced by per-batch versions.
--
-- No member, history, check or event row changes.

-- ---------------------------------------------------------------------------------------------------
-- 1. PER-BATCH CONFIGURATION
-- ---------------------------------------------------------------------------------------------------

create table public.auto_elimination_batch_config (
  batch_id uuid primary key references public.batches(id) on delete cascade,
  enabled boolean not null default false,
  effective_from date,
  threshold smallint not null default 3 check (threshold between 1 and 30),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null,
  constraint auto_elimination_batch_config_enabled_needs_date check (not enabled or effective_from is not null)
);

comment on table public.auto_elimination_batch_config is
  'Automatic initial elimination of ONE batch: enabled, first program date it counts (effective_from) and threshold of NEW missed program days in one track (1..30). No row = disabled. Written only by auto_elimination_configure (master admins).';

-- A configuration change is a change of the batch's program state (stale-decision protection).
create function app_private.bump_auto_elimination_config_version() returns trigger
    language plpgsql security definer
    set search_path to ''
    as $$
begin
  perform app_private.bump_batch_program_version(coalesce(new.batch_id, old.batch_id));
  return coalesce(new, old);
end;
$$;

create trigger bump_program_version after insert or update or delete on public.auto_elimination_batch_config
  for each row execute function app_private.bump_auto_elimination_config_version();

alter table public.auto_elimination_batch_config enable row level security;
-- Master admins: every batch; batch admins: their batches; members: their own batch (warnings).
create policy auto_elimination_batch_config_select on public.auto_elimination_batch_config
  for select to authenticated using (batch_id in (select app_private.viewable_batch_ids()));

-- ---------------------------------------------------------------------------------------------------
-- 2. RUN LOG PER BATCH, THRESHOLD USED BY EACH CHECK
-- ---------------------------------------------------------------------------------------------------

create table public.auto_elimination_run_batches (
  run_id uuid not null references public.auto_elimination_runs(id) on delete cascade,
  batch_id uuid not null references public.batches(id) on delete cascade,
  status text not null check (status in ('evaluated', 'disabled', 'skipped', 'stale', 'error')),
  reason text check (reason is null or char_length(reason) <= 200),
  threshold smallint,
  effective_from date,
  checked integer not null default 0,
  eliminated integer not null default 0,
  error text check (error is null or char_length(error) <= 1000),
  created_at timestamptz not null default now(),
  primary key (run_id, batch_id)
);

create index auto_elimination_run_batches_batch_idx on public.auto_elimination_run_batches (batch_id, created_at desc);

comment on table public.auto_elimination_run_batches is
  'Outcome of each batch in each scheduled automatic-elimination run: evaluated, disabled (no config / stopped), skipped (not yet effective), stale (state changed during the run, retried next run) or error.';

alter table public.auto_elimination_run_batches enable row level security;
create policy auto_elimination_run_batches_select on public.auto_elimination_run_batches
  for select to authenticated using (batch_id in (select app_private.managed_batch_ids()));

alter table public.auto_elimination_checks add column threshold smallint check (threshold is null or threshold between 1 and 30);
comment on column public.auto_elimination_checks.threshold is 'The batch threshold this check was decided with (audit).';

-- ---------------------------------------------------------------------------------------------------
-- 3. REMOVE THE GLOBAL SINGLETON
-- ---------------------------------------------------------------------------------------------------

drop function public.auto_elimination_configure(boolean, date, uuid);
drop function public.auto_elimination_apply(uuid, bigint, date, timestamptz, uuid, jsonb);
drop table public.auto_elimination_config;

-- ---------------------------------------------------------------------------------------------------
-- 4. CONFIGURE ONE BATCH (service role: admin-actions, master admins only)
-- ---------------------------------------------------------------------------------------------------
-- NULL arguments keep the saved value. Rules:
--   * threshold: integer 1..30;
--   * turning the rule ON (from stopped / never configured) needs an explicit effective_from, today or
--     later — the stopped interval is never counted retroactively;
--   * any NEW effective_from must be today or later (a running rule keeps its own past start);
--   * stopping (p_enabled = false) changes nothing but `enabled`: date and threshold stay saved;
--   * nothing is evaluated here: a new threshold applies from the next scheduled evaluation.

create function public.auto_elimination_configure(
  p_batch_id uuid, p_enabled boolean, p_effective_from date, p_threshold integer, p_actor uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_old       public.auto_elimination_batch_config;
  v_new       public.auto_elimination_batch_config;
  v_today     date := app_private.program_today();
  v_enabled   boolean;
  v_from      date;
  v_threshold integer;
begin
  if not exists (select 1 from public.batches b where b.id = p_batch_id and b.archived_at is null) then
    raise exception 'الدفعة غير موجودة أو مؤرشفة' using errcode = 'check_violation';
  end if;

  select * into v_old from public.auto_elimination_batch_config c where c.batch_id = p_batch_id for update;

  v_enabled := coalesce(p_enabled, v_old.enabled, false);
  v_threshold := coalesce(p_threshold, v_old.threshold, 3);
  v_from := coalesce(p_effective_from, v_old.effective_from);

  if v_threshold < 1 or v_threshold > 30 then
    raise exception 'عدد أيام التقصير يجب أن يكون عددًا صحيحًا من 1 إلى 30' using errcode = 'check_violation';
  end if;
  if v_enabled and not coalesce(v_old.enabled, false) and p_effective_from is null then
    raise exception 'اختاري تاريخ بدء احتساب التقصير قبل التفعيل' using errcode = 'check_violation';
  end if;
  if p_effective_from is not null and p_effective_from is distinct from v_old.effective_from and p_effective_from < v_today then
    raise exception 'لا يمكن أن يبدأ احتساب التقصير بتاريخ ماضٍ' using errcode = 'check_violation';
  end if;
  if v_enabled and not coalesce(v_old.enabled, false) and p_effective_from < v_today then
    raise exception 'لا يمكن أن يبدأ احتساب التقصير بتاريخ ماضٍ' using errcode = 'check_violation';
  end if;

  if v_old.batch_id is not null
     and v_old.enabled = v_enabled and v_old.effective_from is not distinct from v_from and v_old.threshold = v_threshold then
    return jsonb_build_object('changed', false, 'config', to_jsonb(v_old));
  end if;

  insert into public.auto_elimination_batch_config as c (batch_id, enabled, effective_from, threshold, updated_at, updated_by)
  values (p_batch_id, v_enabled, v_from, v_threshold, now(), p_actor)
  on conflict (batch_id) do update
    set enabled = excluded.enabled, effective_from = excluded.effective_from, threshold = excluded.threshold,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
  returning * into v_new;

  return jsonb_build_object('changed', true, 'config', to_jsonb(v_new),
                            'previous', case when v_old.batch_id is null then null else to_jsonb(v_old) end);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 5. APPLY ONE BATCH'S DECISIONS (service role: the auto-eliminations Edge Function)
-- ---------------------------------------------------------------------------------------------------
-- p_config = the configuration the worker decided with ({enabled, effective_from, threshold}).

create function public.auto_elimination_apply(
  p_batch_id uuid, p_version bigint, p_program_date date, p_evaluated_at timestamptz, p_run_id uuid,
  p_config jsonb, p_items jsonb) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_cfg       public.auto_elimination_batch_config;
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
  -- The lock every writer of this batch's program state takes (their version bump), configuration
  -- changes included: from here until commit nothing that changes the decision can interleave.
  insert into app_private.batch_program_versions (batch_id) values (p_batch_id) on conflict (batch_id) do nothing;
  select v.version into v_version from app_private.batch_program_versions v where v.batch_id = p_batch_id for update;

  if v_version is distinct from p_version then
    return jsonb_build_object('status', 'stale', 'reason', 'program_state_changed');
  end if;
  if app_private.program_today() is distinct from p_program_date then
    return jsonb_build_object('status', 'stale', 'reason', 'program_date_changed');
  end if;

  -- The configuration the worker used must still be the batch's current, active configuration.
  select * into v_cfg from public.auto_elimination_batch_config c where c.batch_id = p_batch_id;
  if v_cfg.batch_id is null or not v_cfg.enabled or v_cfg.effective_from > p_program_date
     or coalesce((p_config ->> 'enabled')::boolean, false) is distinct from true
     or (p_config ->> 'effective_from')::date is distinct from v_cfg.effective_from
     or (p_config ->> 'threshold')::integer is distinct from v_cfg.threshold::integer then
    return jsonb_build_object('status', 'stale', 'reason', 'config_changed');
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
    -- One track must reach the threshold on its own (the two tracks are never added together).
    v_elim := (v_t_debt - v_t_allow) >= v_cfg.threshold or (v_r_debt - v_r_allow) >= v_cfg.threshold;
    if v_elim is distinct from coalesce((v_item ->> 'eliminate')::boolean, false) then
      raise exception 'auto_elimination_apply: decision does not match the threshold' using errcode = 'check_violation';
    end if;

    insert into public.auto_elimination_checks
      (user_id, program_date, batch_id, cycle_id, epoch_key, epoch_started_on, tasmia_debt, revision_debt,
       tasmia_allowance, revision_allowance, tasmia_new, revision_new, outcome, run_id, threshold)
    values (v_user, p_program_date, p_batch_id, v_cycle_id, v_item ->> 'epoch_key', (v_item ->> 'epoch_started_on')::date,
            v_t_debt, v_r_debt, v_t_allow, v_r_allow, v_t_debt - v_t_allow, v_r_debt - v_r_allow,
            case when v_elim then 'eliminated' else 'ok' end, p_run_id, v_cfg.threshold)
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
              coalesce(v_item -> 'details', '{}'::jsonb)
                || jsonb_build_object('run_id', p_run_id, 'threshold', v_cfg.threshold, 'effective_from', v_cfg.effective_from),
              v_profile.full_name);
      v_eliminated := v_eliminated + 1;
    end if;
  end loop;

  return jsonb_build_object('status', 'ok', 'checked', v_checked, 'already', v_already, 'skipped', v_skipped,
                            'eliminated', v_eliminated, 'threshold', v_cfg.threshold);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 6. PRIVILEGES
-- ---------------------------------------------------------------------------------------------------

do $$
declare
  t text;
  f text;
  r text;
begin
  foreach t in array array['public.auto_elimination_batch_config', 'public.auto_elimination_run_batches'] loop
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
    execute 'grant select on table public.auto_elimination_batch_config to service_role';
    execute 'grant select, insert on table public.auto_elimination_run_batches to service_role';
  end if;

  foreach f in array array[
    'app_private.bump_auto_elimination_config_version()',
    'public.auto_elimination_configure(uuid, boolean, date, integer, uuid)',
    'public.auto_elimination_apply(uuid, bigint, date, timestamptz, uuid, jsonb, jsonb)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.auto_elimination_configure(uuid, boolean, date, integer, uuid) to service_role';
    execute 'grant execute on function public.auto_elimination_apply(uuid, bigint, date, timestamptz, uuid, jsonb, jsonb) to service_role';
  end if;
end;
$$;
