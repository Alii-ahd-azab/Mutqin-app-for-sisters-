-- Mutqin for Sisters: admin-controlled daily amounts (Tasmi'a and self-revision), as effective-dated
-- SETTINGS SEGMENTS keyed by PROGRAM DAY, plus the program calendar and the program plan in SQL, and the
-- per-batch PROGRAM-STATE VERSION used to reject stale automatic-elimination decisions.
--
--   * public.program_track_segments: one row per setting change of one track of one cycle. The row's
--     from_program_day is AUTHORITATIVE (effective_from_date is informational only: a rest day, pause or
--     «المراجعة البعيدة» day added later moves program day N to another date, never the reverse). A
--     segment whose day has arrived is immutable; a pending one may only be cancelled (kept as history).
--   * Every existing cycle gets the legacy settings (Tasmi'a: 1 quarter a day from al-Baqarah 1;
--     revision: the last 8 recited quarters), so installing this migration changes nobody's obligation.
--     Every NEW cycle gets its batch's latest settings (trigger on public.cycles).
--   * app_private.cycle_active_day_count: the program calendar (same rule as getActiveCycleDates in
--     supabase/functions/_shared/logic/calculations.ts: rest days, «المراجعة البعيدة» days and paused
--     dates [paused_on, resumed_on) are not program days).
--   * app_private.tasmia_obligation / revision_obligation: the program plan (same closed-form rules as
--     supabase/functions/_shared/logic/programPlan.ts; tests/plan-parity-db.test.ts compares them).
--   * public.program_track_settings_save / _cancel: the only way to change settings (service role; the
--     admin-actions Edge Function checks the caller manages the batch). A change saved today starts on
--     the NEXT program day (a revision change in chunked mode: at the next chunk), never today.
--   * app_private.batch_program_versions: bumped (in the writing transaction) by every change of an
--     input of the members' delay status; the automatic elimination compares it under a lock.
--
-- No existing row changes.

-- ---------------------------------------------------------------------------------------------------
-- 1. PROGRAM-STATE VERSION (per batch)
-- ---------------------------------------------------------------------------------------------------

create table app_private.batch_program_versions (
  batch_id uuid primary key references public.batches(id) on delete cascade,
  version bigint not null default 0,
  changed_at timestamptz not null default now()
);

comment on table app_private.batch_program_versions is
  'Incremented by every change of an input of the delay status of a batch''s members (calendar, settings, submissions, peer tests, memberships, account state). The automatic elimination rejects a decision computed from an older version.';

create function app_private.bump_batch_program_version(p_batch_id uuid) returns void
    language plpgsql security definer
    set search_path to ''
    as $$
begin
  if p_batch_id is null then
    return;
  end if;
  insert into app_private.batch_program_versions as v (batch_id, version, changed_at)
  values (p_batch_id, 1, now())
  on conflict (batch_id) do update set version = v.version + 1, changed_at = now();
end;
$$;

create function app_private.bump_program_version_trigger() returns trigger
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_row    jsonb := to_jsonb(coalesce(new, old));
  v_old    jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else null end;
  v_batch  uuid;
  v_ids    uuid[] := '{}';
begin
  case tg_table_name
    when 'cycles' then
      v_ids := array[(v_row ->> 'batch_id')::uuid];
    when 'distant_review_assignments' then
      v_ids := array[(v_row ->> 'batch_id')::uuid];
    when 'batch_memberships' then
      v_ids := array[(v_row ->> 'batch_id')::uuid];
      if v_old is not null then
        v_ids := v_ids || (v_old ->> 'batch_id')::uuid;
      end if;
    when 'peer_test_attempts' then
      select c.batch_id into v_batch
      from public.peer_tests t join public.cycles c on c.id = t.cycle_id
      where t.id = (v_row ->> 'test_id')::uuid;
      v_ids := array[v_batch];
    when 'profiles' then
      select coalesce(array_agg(m.batch_id), '{}') into v_ids
      from public.batch_memberships m where m.user_id = (v_row ->> 'id')::uuid;
    else
      -- Tables keyed by cycle: rest days, pauses, settings, peer tests, submissions, reviews, voided rows.
      select c.batch_id into v_batch from public.cycles c where c.id = (v_row ->> 'cycle_id')::uuid;
      v_ids := array[v_batch];
  end case;

  -- A stable order keeps two transactions that touch the same batches from deadlocking.
  perform app_private.bump_batch_program_version(b)
  from (select distinct b from unnest(v_ids) b where b is not null order by b) x;

  return coalesce(new, old);
end;
$$;

-- Read by the service role (the automatic-elimination job) through public.program_state_token.
create function public.program_state_token(p_batch_id uuid) returns jsonb
    language sql stable security definer
    set search_path to ''
    as $$
  select jsonb_build_object(
    'batch_id', p_batch_id,
    'version', coalesce((select v.version from app_private.batch_program_versions v where v.batch_id = p_batch_id), 0),
    'program_date', app_private.program_today(),
    'read_at', now()
  )
$$;

-- ---------------------------------------------------------------------------------------------------
-- 2. PROGRAM CALENDAR
-- ---------------------------------------------------------------------------------------------------

-- Is this date a program day of the cycle? (not a rest day, not a «المراجعة البعيدة» day, not paused)
create function app_private.cycle_is_program_date(p_cycle_id uuid, p_date date) returns boolean
    language sql stable security definer
    set search_path to ''
    as $$
  select not exists (select 1 from public.group_rest_days r where r.cycle_id = p_cycle_id and r.rest_date = p_date)
     and not exists (select 1 from public.distant_review_assignments a where a.cycle_id = p_cycle_id and a.review_date = p_date)
     and not exists (
       select 1 from public.program_pauses p
       where p.cycle_id = p_cycle_id and p_date >= p.paused_on and (p.resumed_on is null or p_date < p.resumed_on)
     )
$$;

-- Number of program days of the cycle from its start up to and including p_date (0 before the start).
create function app_private.cycle_active_day_count(p_cycle_id uuid, p_date date) returns integer
    language sql stable security definer
    set search_path to ''
    as $$
  select count(*)::integer
  from public.cycles c
  cross join lateral generate_series(c.starts_on, p_date, interval '1 day') as g(d)
  where c.id = p_cycle_id
    and app_private.cycle_is_program_date(c.id, g.d::date)
$$;

-- Program day (1-based) of a date, or null when the date is not a program day.
create function app_private.cycle_program_day_of(p_cycle_id uuid, p_date date) returns integer
    language sql stable security definer
    set search_path to ''
    as $$
  select case
    when p_date >= c.starts_on and app_private.cycle_is_program_date(c.id, p_date)
      then app_private.cycle_active_day_count(c.id, p_date)
  end
  from public.cycles c where c.id = p_cycle_id
$$;

-- The calendar date program day p_day falls on with the CURRENT calendar (scans forward; informational).
create function app_private.cycle_date_of_program_day(p_cycle_id uuid, p_day integer) returns date
    language plpgsql stable security definer
    set search_path to ''
    as $$
declare
  v_date  date;
  v_count integer := 0;
begin
  select c.starts_on into v_date from public.cycles c where c.id = p_cycle_id;
  if v_date is null or p_day < 1 then
    return null;
  end if;
  for i in 0..3000 loop
    if app_private.cycle_is_program_date(p_cycle_id, v_date) then
      v_count := v_count + 1;
      if v_count = p_day then
        return v_date;
      end if;
    end if;
    v_date := v_date + 1;
  end loop;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 3. SETTINGS SEGMENTS
-- ---------------------------------------------------------------------------------------------------

create table public.program_track_segments (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null references public.cycles(id) on delete cascade,
  track text not null check (track in ('tasmia', 'revision')),
  from_program_day integer not null check (from_program_day between 1 and 1000),
  mode text not null check (mode in ('sequential', 'trailing', 'chunked')),
  unit text not null check (unit in ('quarter', 'page')),
  quantity smallint not null check (quantity between 1 and 604),
  repetitions smallint check (repetitions is null or repetitions between 1 and 30),
  start_seq smallint check (start_seq is null or start_seq between 1 and 6236),
  effective_from_date date,
  created_by uuid references public.profiles(id) on delete set null,
  created_by_name_snapshot text,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id) on delete set null,
  constraint program_track_segments_track_mode_check check (
    (track = 'tasmia' and mode = 'sequential') or (track = 'revision' and mode in ('trailing', 'chunked'))
  ),
  constraint program_track_segments_chunked_reps_check check ((mode = 'chunked') = (repetitions is not null)),
  constraint program_track_segments_trailing_start_check check ((mode = 'trailing') = (start_seq is null))
);

create unique index program_track_segments_active_key
  on public.program_track_segments (cycle_id, track, from_program_day) where cancelled_at is null;
create index program_track_segments_cycle_idx on public.program_track_segments (cycle_id);

comment on table public.program_track_segments is
  'Daily-amount settings of a cycle, per track, from a PROGRAM DAY (authoritative). effective_from_date is informational only. Started segments are immutable; pending ones may only be cancelled.';
comment on column public.program_track_segments.start_seq is
  'Qur''an position (global ayah number) where this segment''s first obligation starts (sequential / chunked).';

alter table public.program_track_segments enable row level security;

create policy program_track_segments_select_accessible on public.program_track_segments
  for select to authenticated
  using ((cycle_id in (select app_private.managed_cycle_ids() as managed_cycle_ids))
         or (cycle_id = (select app_private.member_active_cycle_id() as member_active_cycle_id)));

-- Legacy settings for every existing cycle (= today's behaviour).
insert into public.program_track_segments (cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, created_at)
select c.id, 'tasmia', 1, 'sequential', 'quarter', 1, null, 8, c.created_at from public.cycles c;
insert into public.program_track_segments (cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, created_at)
select c.id, 'revision', 1, 'trailing', 'quarter', 8, null, null, c.created_at from public.cycles c;

-- A new cycle starts with its batch's latest settings (or the legacy ones), from al-Baqarah 1.
create function app_private.seed_cycle_track_segments() returns trigger
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_t public.program_track_segments;
  v_r public.program_track_segments;
begin
  select s.* into v_t
  from public.program_track_segments s join public.cycles c on c.id = s.cycle_id
  where c.batch_id = new.batch_id and c.id <> new.id and s.track = 'tasmia' and s.cancelled_at is null
  order by c.cycle_number desc, s.from_program_day desc limit 1;
  select s.* into v_r
  from public.program_track_segments s join public.cycles c on c.id = s.cycle_id
  where c.batch_id = new.batch_id and c.id <> new.id and s.track = 'revision' and s.cancelled_at is null
  order by c.cycle_number desc, s.from_program_day desc limit 1;

  insert into public.program_track_segments (cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, effective_from_date, created_by)
  values (new.id, 'tasmia', 1, 'sequential', coalesce(v_t.unit, 'quarter'), coalesce(v_t.quantity, 1), null, 8, new.starts_on, new.created_by);

  insert into public.program_track_segments (cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, effective_from_date, created_by)
  values (new.id, 'revision', 1, coalesce(v_r.mode, 'trailing'), coalesce(v_r.unit, 'quarter'), coalesce(v_r.quantity, 8),
          case when v_r.mode = 'chunked' then v_r.repetitions end,
          case when v_r.mode = 'chunked' then 8 end,
          new.starts_on, new.created_by);
  return new;
end;
$$;

create trigger seed_cycle_track_segments after insert on public.cycles
  for each row execute function app_private.seed_cycle_track_segments();

-- Only a pending segment may change, and only by being cancelled.
create function app_private.program_track_segments_guard() returns trigger
    language plpgsql security definer
    set search_path to ''
    as $$
begin
  if (to_jsonb(new) - array['cancelled_at', 'cancelled_by']) is distinct from (to_jsonb(old) - array['cancelled_at', 'cancelled_by'])
     or old.cancelled_at is not null
     or new.cancelled_at is null then
    raise exception 'إعدادات المقدار اليومي لا تُعدَّل؛ يُلغى التغيير المجدول ويُضاف تغيير جديد.' using errcode = 'check_violation';
  end if;
  if old.from_program_day <= app_private.cycle_active_day_count(old.cycle_id, app_private.program_today()) then
    raise exception 'لا يمكن إلغاء إعداد بدأ تطبيقه؛ التغييرات تسري على الأيام القادمة فقط.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger program_track_segments_guard before update on public.program_track_segments
  for each row execute function app_private.program_track_segments_guard();

-- ---------------------------------------------------------------------------------------------------
-- 4. PROGRAM PLAN (closed form; mirrors programPlan.ts)
-- ---------------------------------------------------------------------------------------------------

-- Sequential step j from p_start (p_n units per step): [start_seq, end_seq), or nulls at/after END.
create function app_private.plan_sequential_step(p_unit text, p_n integer, p_start integer, p_j integer,
                                                 out start_seq integer, out end_seq integer)
    language plpgsql immutable
    set search_path to ''
    as $$
declare
  b    integer[] := app_private.quran_unit_boundaries(p_unit);
  last integer := array_length(b, 1);
  i0   integer;
  si   integer;
begin
  if p_start is null or p_start >= 6237 or p_j < 0 or p_n < 1 then
    return;
  end if;
  i0 := app_private.quran_first_boundary_after(b, p_start);
  if p_j = 0 then
    start_seq := p_start;
  else
    si := i0 + p_j * p_n - 1;
    start_seq := case when si >= last then 6237 else b[si] end;
  end if;
  if start_seq >= 6237 then
    start_seq := null;
    return;
  end if;
  end_seq := b[least(i0 + (p_j + 1) * p_n - 1, last)];
end;
$$;

create function app_private.plan_sequential_step_count(p_unit text, p_n integer, p_start integer) returns integer
    language sql immutable
    set search_path to ''
    as $$
  select case
    when p_start is null or p_start >= 6237 or p_n < 1 then 0
    else ceil((array_length(b, 1) - app_private.quran_first_boundary_after(b, p_start) + 1)::numeric / p_n)::integer
  end
  from (select app_private.quran_unit_boundaries(p_unit) as b) x
$$;

-- The segment of a track effective on a program day (null: none stored → legacy defaults apply).
create function app_private.track_segment_at(p_cycle_id uuid, p_track text, p_day integer) returns public.program_track_segments
    language sql stable security definer
    set search_path to ''
    as $$
  select s.* from public.program_track_segments s
  where s.cycle_id = p_cycle_id and s.track = p_track and s.cancelled_at is null and s.from_program_day <= p_day
  order by s.from_program_day desc
  limit 1
$$;

-- Where the cycle's Tasmi'a starts (al-Baqarah 1 unless configured).
create function app_private.cycle_start_seq(p_cycle_id uuid) returns integer
    language sql stable security definer
    set search_path to ''
    as $$
  select coalesce((
    select s.start_seq::integer from public.program_track_segments s
    where s.cycle_id = p_cycle_id and s.track = 'tasmia' and s.cancelled_at is null and s.from_program_day = 1
    limit 1), 8)
$$;

create function app_private.tasmia_obligation(p_cycle_id uuid, p_day integer,
                                              out start_seq integer, out end_seq integer, out unit text, out quantity integer)
    language plpgsql stable security definer
    set search_path to ''
    as $$
declare
  s public.program_track_segments;
  r record;
begin
  if p_day is null or p_day < 1 then
    return;
  end if;
  s := app_private.track_segment_at(p_cycle_id, 'tasmia', p_day);
  if s.id is null then
    s.unit := 'quarter'; s.quantity := 1; s.start_seq := 8; s.from_program_day := 1;
  end if;
  r := app_private.plan_sequential_step(s.unit, s.quantity, s.start_seq, p_day - s.from_program_day);
  if r.start_seq is null then
    return;
  end if;
  start_seq := r.start_seq; end_seq := r.end_seq; unit := s.unit; quantity := s.quantity;
end;
$$;

create function app_private.revision_obligation(p_cycle_id uuid, p_day integer,
                                                out start_seq integer, out end_seq integer, out unit text, out quantity integer,
                                                out mode text, out chunk_no integer, out repetition_no integer, out repetitions integer)
    language plpgsql stable security definer
    set search_path to ''
    as $$
declare
  s       public.program_track_segments;
  t       record;
  r       record;
  b       integer[];
  v_cycle integer := app_private.cycle_start_seq(p_cycle_id);
  idx     integer;
  si      integer;
  rep     integer;
  j       integer;
  c       integer;
  k1      integer;
  k2      integer;
begin
  t := app_private.tasmia_obligation(p_cycle_id, p_day);
  if t.start_seq is null then
    return; -- no Tasmi'a obligation (cycle complete / invalid day): no revision obligation either
  end if;
  s := app_private.track_segment_at(p_cycle_id, 'revision', p_day);
  if s.id is null then
    s.mode := 'trailing'; s.unit := 'quarter'; s.quantity := 8; s.from_program_day := 1;
  end if;

  if s.mode = 'trailing' then
    b := app_private.quran_unit_boundaries(s.unit);
    idx := app_private.quran_first_boundary_after(b, t.end_seq - 1) - 1; -- last boundary < E (1-based)
    si := idx - s.quantity + 1;
    start_seq := greatest(case when si >= 1 then b[si] else v_cycle end, v_cycle);
    end_seq := t.end_seq;
  else
    rep := greatest(1, s.repetitions);
    j := p_day - s.from_program_day;
    c := j / rep;
    k1 := app_private.plan_sequential_step_count(s.unit, s.quantity, s.start_seq);
    if c < k1 then
      r := app_private.plan_sequential_step(s.unit, s.quantity, s.start_seq, c);
    else
      k2 := app_private.plan_sequential_step_count(s.unit, s.quantity, v_cycle);
      if k2 = 0 then
        return;
      end if;
      r := app_private.plan_sequential_step(s.unit, s.quantity, v_cycle, (c - k1) % k2);
    end if;
    start_seq := r.start_seq; end_seq := r.end_seq;
    chunk_no := c + 1; repetition_no := (j % rep) + 1; repetitions := rep;
  end if;
  unit := s.unit; quantity := s.quantity; mode := s.mode;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 5. SAVE / CANCEL A SETTING (service role; admin-actions checks the batch permission)
-- ---------------------------------------------------------------------------------------------------

create function public.program_track_settings_save(
  p_batch_id uuid, p_track text, p_mode text, p_unit text, p_quantity integer, p_repetitions integer,
  p_start_seq integer, p_actor uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_cycle    public.cycles;
  v_today    date := app_private.program_today();
  v_next     integer;
  v_from     integer;
  v_start    integer;
  v_prev     public.program_track_segments;
  v_row      public.program_track_segments;
  v_cancel   integer := 0;
  r          record;
begin
  if p_track not in ('tasmia', 'revision') then
    raise exception 'المسار غير صالح' using errcode = 'check_violation';
  end if;
  if p_unit not in ('quarter', 'page') then
    raise exception 'الوحدة يجب أن تكون صفحة أو ربعًا' using errcode = 'check_violation';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > (case when p_unit = 'page' then 60 else 40 end) then
    raise exception 'المقدار اليومي غير صالح' using errcode = 'check_violation';
  end if;
  if p_track = 'tasmia' and p_mode is distinct from 'sequential' then
    raise exception 'نمط التسميع غير صالح' using errcode = 'check_violation';
  end if;
  if p_track = 'revision' and p_mode not in ('trailing', 'chunked') then
    raise exception 'نمط المراجعة غير صالح' using errcode = 'check_violation';
  end if;
  if p_mode = 'chunked' and (p_repetitions is null or p_repetitions < 1 or p_repetitions > 30) then
    raise exception 'عدد مرات التكرار يجب أن يكون بين 1 و30' using errcode = 'check_violation';
  end if;
  if p_start_seq is not null and not app_private.quran_is_start_boundary(p_start_seq) then
    raise exception 'موضع البداية يجب أن يكون بداية صفحة أو ربع' using errcode = 'check_violation';
  end if;

  select c.* into v_cycle from public.cycles c
  where c.batch_id = p_batch_id and c.status = 'active' order by c.cycle_number desc limit 1 for update;
  if v_cycle.id is null then
    raise exception 'لا توجد دورة نشطة لهذه الدفعة' using errcode = 'check_violation';
  end if;

  -- Serializes with every other writer of this batch's program state.
  perform app_private.bump_batch_program_version(p_batch_id);

  v_next := app_private.cycle_active_day_count(v_cycle.id, v_today) + 1;
  v_from := v_next;

  if p_track = 'revision' then
    -- A running chunked segment keeps its current chunk until its last repetition.
    v_prev := app_private.track_segment_at(v_cycle.id, 'revision', v_next - 1);
    if v_prev.id is not null and v_prev.mode = 'chunked' and v_prev.from_program_day < v_next then
      v_from := v_next + (v_prev.repetitions - ((v_next - v_prev.from_program_day) % v_prev.repetitions)) % v_prev.repetitions;
    end if;
  end if;

  if exists (
    select 1 from public.tasmia_submissions s where p_track = 'tasmia' and s.cycle_id = v_cycle.id and coalesce(s.program_day, s.quarter_number) >= v_from
    union all
    select 1 from public.review_confirmations rc where p_track = 'revision' and rc.cycle_id = v_cycle.id and rc.program_day >= v_from
  ) then
    raise exception 'يوجد تسجيل لأيام لم تبدأ بعد؛ يرجى تحديث الصفحة.' using errcode = 'check_violation';
  end if;

  -- Replace any pending (not yet started) change of this track.
  update public.program_track_segments s
  set cancelled_at = now(), cancelled_by = p_actor
  where s.cycle_id = v_cycle.id and s.track = p_track and s.cancelled_at is null and s.from_program_day >= v_next;
  get diagnostics v_cancel = row_count;

  v_prev := app_private.track_segment_at(v_cycle.id, p_track, v_from - 1);

  if p_track = 'tasmia' then
    if v_from = 1 then
      v_start := coalesce(p_start_seq, 8);
    else
      if p_start_seq is not null then
        raise exception 'يمكن تحديد موضع البداية قبل انطلاق الدورة فقط' using errcode = 'check_violation';
      end if;
      r := app_private.tasmia_obligation(v_cycle.id, v_from - 1);
      v_start := r.end_seq;
      if v_start is null or v_start >= 6237 then
        raise exception 'اكتملت الختمة في هذه الدورة؛ لا توجد أيام تسميع قادمة.' using errcode = 'check_violation';
      end if;
    end if;
  elsif p_mode = 'chunked' then
    if p_start_seq is not null then
      v_start := p_start_seq;
    elsif v_from = 1 then
      v_start := app_private.cycle_start_seq(v_cycle.id);
    elsif v_prev.id is not null and v_prev.mode = 'chunked' then
      r := app_private.revision_obligation(v_cycle.id, v_from); -- the next chunk under the running segment
      v_start := coalesce(r.start_seq, app_private.cycle_start_seq(v_cycle.id));
    else
      r := app_private.revision_obligation(v_cycle.id, v_from - 1); -- start of the current window
      v_start := coalesce(r.start_seq, app_private.cycle_start_seq(v_cycle.id));
    end if;
  end if;

  -- Same settings as the ones already running: nothing new to add (a pending change was cancelled).
  if v_prev.id is not null and v_from > 1 and v_prev.mode = p_mode and v_prev.unit = p_unit and v_prev.quantity = p_quantity
     and v_prev.repetitions is not distinct from (case when p_mode = 'chunked' then p_repetitions end)
     and p_start_seq is null then
    return jsonb_build_object('unchanged', true, 'cancelled', v_cancel, 'from_program_day', v_from);
  end if;

  insert into public.program_track_segments
    (cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, effective_from_date, created_by, created_by_name_snapshot)
  values (v_cycle.id, p_track, v_from, p_mode, p_unit, p_quantity,
          case when p_mode = 'chunked' then p_repetitions end,
          case when p_mode = 'trailing' then null else v_start end,
          app_private.cycle_date_of_program_day(v_cycle.id, v_from), p_actor,
          (select btrim(p.full_name) from public.profiles p where p.id = p_actor))
  returning * into v_row;

  return jsonb_build_object('segment', to_jsonb(v_row), 'cancelled', v_cancel, 'from_program_day', v_from,
                            'effective_date', app_private.cycle_date_of_program_day(v_cycle.id, v_from));
end;
$$;

create function public.program_track_settings_cancel(p_batch_id uuid, p_segment_id uuid, p_actor uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_row public.program_track_segments;
begin
  select s.* into v_row from public.program_track_segments s join public.cycles c on c.id = s.cycle_id
  where s.id = p_segment_id and c.batch_id = p_batch_id and c.status = 'active' for update of s;
  if v_row.id is null or v_row.cancelled_at is not null then
    raise exception 'التغيير المجدول غير موجود' using errcode = 'no_data_found';
  end if;
  perform app_private.bump_batch_program_version(p_batch_id);
  update public.program_track_segments set cancelled_at = now(), cancelled_by = p_actor where id = v_row.id;
  return jsonb_build_object('cancelled', v_row.id);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 6. VERSION TRIGGERS on the inputs of the delay status (submissions/reviews: next migration's guards)
-- ---------------------------------------------------------------------------------------------------

create trigger bump_program_version after insert or update or delete on public.cycles
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.group_rest_days
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.program_pauses
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.distant_review_assignments
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.program_track_segments
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.peer_tests
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.peer_test_attempts
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.batch_memberships
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after update of active, role on public.profiles
  for each row execute function app_private.bump_program_version_trigger();

-- ---------------------------------------------------------------------------------------------------
-- 7. PRIVILEGES
-- ---------------------------------------------------------------------------------------------------

revoke all on table public.program_track_segments from public;
do $$
declare
  f text;
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table public.program_track_segments from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant select on table public.program_track_segments to authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert, update on table public.program_track_segments to service_role';
  end if;

  foreach f in array array[
    'app_private.bump_batch_program_version(uuid)', 'app_private.bump_program_version_trigger()',
    'public.program_state_token(uuid)',
    'app_private.cycle_is_program_date(uuid, date)', 'app_private.cycle_active_day_count(uuid, date)',
    'app_private.cycle_program_day_of(uuid, date)', 'app_private.cycle_date_of_program_day(uuid, integer)',
    'app_private.seed_cycle_track_segments()', 'app_private.program_track_segments_guard()',
    'app_private.plan_sequential_step(text, integer, integer, integer)', 'app_private.plan_sequential_step_count(text, integer, integer)',
    'app_private.track_segment_at(uuid, text, integer)', 'app_private.cycle_start_seq(uuid)',
    'app_private.tasmia_obligation(uuid, integer)', 'app_private.revision_obligation(uuid, integer)',
    'public.program_track_settings_save(uuid, text, text, text, integer, integer, integer, uuid)',
    'public.program_track_settings_cancel(uuid, uuid, uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.program_state_token(uuid) to service_role';
    execute 'grant execute on function public.program_track_settings_save(uuid, text, text, text, integer, integer, integer, uuid) to service_role';
    execute 'grant execute on function public.program_track_settings_cancel(uuid, uuid, uuid) to service_role';
    execute 'grant all on table app_private.batch_program_versions to service_role';
  end if;
end;
$$;
revoke all on table app_private.batch_program_versions from public;
