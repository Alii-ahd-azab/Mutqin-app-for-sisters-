-- Mutqin for Sisters: Tasmi'a and self-revision obligations identified by PROGRAM DAY, with the Qur'an
-- range computed and stored by the DATABASE (never trusted from the browser).
--
--   * tasmia_submissions / review_confirmations get program_day (Tasmi'a), start_seq, end_seq, unit,
--     quantity (+ revision mode / chunk / repetition). The insert guards fill them from
--     app_private.tasmia_obligation / revision_obligation and ignore whatever the browser sent.
--   * Legacy rows are NOT rewritten: their new columns stay NULL and they are read exactly as before
--     (Tasmi'a quarter q = program day q = [quarter q start, quarter q+1 start); a review keeps its
--     start/end quarters). An old app that still inserts only quarter_number is accepted as long as the
--     cycle's plan says day q is exactly quarter q (otherwise it is asked to refresh).
--   * One obligation per member and program day: unique (cycle, user, coalesce(program_day, quarter)) for
--     Tasmi'a; the existing unique (cycle, user, program_day) for reviews (so pressing «تأكيد» several
--     times can never record more than one repetition of a day).
--   * The 240 ceilings on program days are raised (a page-a-day cycle has up to 604 program days).
--   * The guards first bump the batch's program-state version and then re-check that the member is still
--     active, so a submission can never slip in after a concurrent automatic elimination decided.
--   * Same-day «المراجعة البعيدة» conversion moves rows by program day; peer-test start checks coverage
--     of the test range by canonical Qur'an ranges (a page that crosses the range end counts).
--
-- No existing row changes.

-- ---------------------------------------------------------------------------------------------------
-- 1. COLUMNS
-- ---------------------------------------------------------------------------------------------------

alter table public.tasmia_submissions
  add column program_day integer,
  add column start_seq smallint,
  add column end_seq smallint,
  add column unit text,
  add column quantity smallint;

alter table public.tasmia_submissions
  alter column quarter_number drop not null,
  add constraint tasmia_submissions_program_day_check check (program_day is null or program_day between 1 and 1000),
  add constraint tasmia_submissions_identity_check check (program_day is not null or quarter_number is not null),
  add constraint tasmia_submissions_unit_check check (unit is null or unit in ('quarter', 'page')),
  add constraint tasmia_submissions_range_check check (
    (start_seq is null) = (end_seq is null)
    and (start_seq is null or (start_seq between 1 and 6236 and end_seq between 2 and 6237 and end_seq > start_seq))
  );

create unique index tasmia_submissions_cycle_user_day_key
  on public.tasmia_submissions (cycle_id, user_id, (coalesce(program_day, quarter_number)));

comment on column public.tasmia_submissions.program_day is
  'The program day (obligation) this submission fulfils; NULL on legacy rows, where quarter_number = program day.';
comment on column public.tasmia_submissions.quarter_number is
  'Legacy: the quarter of a legacy row. On new rows only set when the obligation is exactly quarter = program day.';

alter table public.review_confirmations
  add column start_seq smallint,
  add column end_seq smallint,
  add column unit text,
  add column quantity smallint,
  add column mode text,
  add column chunk_no integer,
  add column repetition_no smallint,
  add column repetitions smallint;

alter table public.review_confirmations
  alter column start_quarter drop not null,
  alter column end_quarter drop not null,
  add constraint review_confirmations_unit_check check (unit is null or unit in ('quarter', 'page')),
  add constraint review_confirmations_mode_check check (mode is null or mode in ('trailing', 'chunked')),
  add constraint review_confirmations_range_check check (
    (start_seq is null) = (end_seq is null)
    and (start_seq is null or (start_seq between 1 and 6236 and end_seq between 2 and 6237 and end_seq > start_seq))
  );

alter table public.voided_daily_records
  add column start_seq smallint,
  add column end_seq smallint,
  add column unit text,
  add column quantity smallint,
  add column mode text,
  add column chunk_no integer,
  add column repetition_no smallint,
  add column repetitions smallint;

-- Raise the 240 ceilings on program days (names differ between installations: find them).
do $$
declare
  r record;
begin
  for r in
    select c.conrelid::regclass::text as tbl, c.conname
    from pg_constraint c
    where c.contype = 'c'
      and c.conrelid in ('public.review_confirmations'::regclass, 'public.voided_daily_records'::regclass,
                         'public.distant_review_assignments'::regclass)
      and pg_get_constraintdef(c.oid) ~ '(program_day|cancelled_program_day)'
      and pg_get_constraintdef(c.oid) ~ '240'
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end;
$$;

alter table public.review_confirmations
  add constraint review_confirmations_program_day_check check (program_day between 1 and 1000);
alter table public.voided_daily_records
  add constraint voided_daily_records_program_day_check check (program_day between 1 and 1000);
alter table public.distant_review_assignments
  add constraint distant_review_assignments_cancelled_program_day_check
    check (cancelled_program_day is null or cancelled_program_day between 1 and 1000);

-- ---------------------------------------------------------------------------------------------------
-- 2. HELPERS
-- ---------------------------------------------------------------------------------------------------

-- Quarter number whose START is p_seq (241 for END), or null when p_seq is not a quarter start.
create function app_private.quran_quarter_index(p_seq integer) returns integer
    language sql immutable parallel safe
    set search_path to ''
    as $$ select array_position(app_private.quran_quarter_starts(), p_seq) $$;

-- The obligation of program day p_day may be recorded now: it has arrived, and today was not turned
-- into a «المراجعة البعيدة» day that cancelled it (same message as same_day_distant_review_guard).
create function app_private.assert_program_day_arrived(p_cycle_id uuid, p_day integer, p_message text) returns void
    language plpgsql stable security definer
    set search_path to ''
    as $$
begin
  if exists (
    select 1 from public.distant_review_assignments d
    where d.cycle_id = p_cycle_id
      and d.review_date = app_private.program_today()
      and d.cancelled_program_day is not null
      and p_day >= d.cancelled_program_day
  ) then
    raise exception 'تحوّل اليوم إلى يوم مراجعة بعيدة، ولا يوجد ورد يومي جديد اليوم. يرجى تحديث الصفحة.'
      using errcode = 'check_violation';
  end if;
  if p_day is null or p_day < 1 or p_day > app_private.cycle_active_day_count(p_cycle_id, app_private.program_today()) then
    raise exception '%', p_message using errcode = 'check_violation';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 3. TASMI'A INSERT GUARD
-- ---------------------------------------------------------------------------------------------------
--
-- Same checks as before (active cycle, same batch, eligible listener, mandatory peer-test checkpoint,
-- server-side listener name and timestamps) plus: the obligation (program day) must have arrived, its
-- range comes from the plan, and the checkpoint compares Qur'an positions.

create or replace function app_private.tasmia_batch_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_batch_id      uuid;
  v_status        text;
  v_listener_name text;
  v_block_start   smallint;
  v_block_end     smallint;
  v_active        boolean;
  v_legacy        boolean := false;
  v_ob            record;
begin
  select c.batch_id, c.status::text
  into v_batch_id, v_status
  from public.cycles c
  where c.id = new.cycle_id;

  if v_batch_id is null then
    raise exception 'الدورة غير موجودة'
      using errcode = 'foreign_key_violation';
  end if;

  if v_status <> 'active' then
    raise exception 'لا يمكن التسجيل في دورة مؤرشفة'
      using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.batch_memberships m
    where m.user_id = new.user_id
      and m.batch_id = v_batch_id
      and m.membership_role = 'member'
  ) then
    raise exception 'العضوة لا تنتمي إلى هذه الدفعة'
      using errcode = 'check_violation';
  end if;

  -- Serialize with the automatic elimination (it compares this version under a lock), then re-read the
  -- account: an elimination committed while this insert waited is seen here.
  perform app_private.bump_batch_program_version(v_batch_id);
  select p.active into v_active from public.profiles p where p.id = new.user_id;
  if not coalesce(v_active, false) then
    raise exception 'الحساب غير نشط حاليًا؛ لا يمكن تسجيل التسميع.'
      using errcode = 'check_violation';
  end if;

  if new.listener_id is null then
    raise exception 'يجب اختيار الأخت المستمعة'
      using errcode = 'check_violation';
  end if;

  if new.listener_id = new.user_id then
    raise exception 'لا يمكن اختيار نفسكِ كمستمعة'
      using errcode = 'check_violation';
  end if;

  v_listener_name := app_private.tasmia_listener_name(v_batch_id, new.user_id, new.listener_id);

  if v_listener_name is null then
    raise exception 'المستمعة يجب أن تكون عضوة نشطة من نفس الدفعة'
      using errcode = 'check_violation';
  end if;

  -- The obligation: its program day (an older app sends only the quarter, which was the program day).
  if new.program_day is null then
    if new.quarter_number is null then
      raise exception 'يوم البرنامج مطلوب' using errcode = 'check_violation';
    end if;
    new.program_day := new.quarter_number;
    v_legacy := true;
  end if;

  perform app_private.assert_program_day_arrived(new.cycle_id, new.program_day, 'لا يمكن تسجيل ورد يوم لم يحن بعد.');

  v_ob := app_private.tasmia_obligation(new.cycle_id, new.program_day);
  if v_ob.start_seq is null then
    raise exception 'لا يوجد ورد تسميع لهذا اليوم.' using errcode = 'check_violation';
  end if;

  if v_legacy and (v_ob.start_seq <> app_private.quran_quarter_start_seq(new.program_day)
                   or v_ob.end_seq <> app_private.quran_quarter_end_seq(new.program_day)) then
    raise exception 'تغيّر مقدار التسميع اليومي؛ يرجى تحديث الصفحة.' using errcode = 'check_violation';
  end if;

  -- Set by the server; any value sent by the browser is ignored.
  new.start_seq := v_ob.start_seq;
  new.end_seq := v_ob.end_seq;
  new.unit := v_ob.unit;
  new.quantity := v_ob.quantity;
  new.quarter_number := case
    when v_ob.start_seq = app_private.quran_quarter_start_seq(new.program_day)
     and v_ob.end_seq = app_private.quran_quarter_end_seq(new.program_day)
      then new.program_day
  end;

  -- Mandatory peer-test checkpoint (database-enforced): nothing that STARTS after the range of a live
  -- mandatory test she has not passed. An obligation that contains the range end is allowed.
  select t.range_start, t.range_end
  into v_block_start, v_block_end
  from public.peer_tests t
  where t.cycle_id = new.cycle_id
    and t.test_type = 'mandatory'
    and app_private.peer_test_is_live(t.status, t.visible_from, t.visible_until)
    and new.start_seq >= app_private.quran_quarter_end_seq(t.range_end)
    and not exists (
      select 1 from public.peer_test_attempts a
      where a.test_id = t.id
        and a.candidate_id = new.user_id
        and a.status = 'passed'
    )
  order by t.range_end
  limit 1;

  if v_block_end is not null then
    raise exception 'يجب اجتياز الاختبار الإلزامي للأرباع (% - %) بنجاح أولاً قبل متابعة تسميع الأرباع التالية',
      v_block_start, v_block_end
      using errcode = 'P0001', hint = 'peer_test_required';
  end if;

  new.listener_name_snapshot := v_listener_name;

  -- The correction window counts from submitted_at, so it can never be
  -- in the future, and a new row always has its one correction available.
  new.submitted_at := least(coalesce(new.submitted_at, now()), now());
  new.listener_changed_at := null;

  return new;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 4. REVIEW INSERT GUARD
-- ---------------------------------------------------------------------------------------------------

create or replace function app_private.review_batch_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_batch_id    uuid;
  v_status      text;
  v_active      boolean;
  v_ob          record;
begin
  select c.batch_id, c.status::text
  into v_batch_id, v_status
  from public.cycles c
  where c.id = new.cycle_id;

  if v_batch_id is null then
    raise exception 'الدورة غير موجودة'
      using errcode = 'foreign_key_violation';
  end if;

  if v_status <> 'active' then
    raise exception 'لا يمكن التسجيل في دورة مؤرشفة'
      using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.batch_memberships m
    where m.user_id = new.user_id
      and m.batch_id = v_batch_id
      and m.membership_role = 'member'
  ) then
    raise exception 'العضوة لا تنتمي إلى هذه الدفعة'
      using errcode = 'check_violation';
  end if;

  perform app_private.bump_batch_program_version(v_batch_id);
  select p.active into v_active from public.profiles p where p.id = new.user_id;
  if not coalesce(v_active, false) then
    raise exception 'الحساب غير نشط حاليًا؛ لا يمكن تأكيد المراجعة.'
      using errcode = 'check_violation';
  end if;

  if new.program_day is null then
    raise exception 'يوم البرنامج مطلوب' using errcode = 'check_violation';
  end if;

  perform app_private.assert_program_day_arrived(new.cycle_id, new.program_day, 'لا يمكن تأكيد مراجعة يوم لم يحن بعد.');

  v_ob := app_private.revision_obligation(new.cycle_id, new.program_day);
  if v_ob.start_seq is null then
    raise exception 'لا توجد مراجعة مطلوبة لهذا اليوم.' using errcode = 'check_violation';
  end if;

  -- Set by the server; any range sent by the browser is ignored.
  new.start_seq := v_ob.start_seq;
  new.end_seq := v_ob.end_seq;
  new.unit := v_ob.unit;
  new.quantity := v_ob.quantity;
  new.mode := v_ob.mode;
  new.chunk_no := v_ob.chunk_no;
  new.repetition_no := v_ob.repetition_no;
  new.repetitions := v_ob.repetitions;
  -- Legacy columns: the quarters when the range is made of whole quarters.
  if app_private.quran_quarter_index(v_ob.start_seq) is not null and app_private.quran_quarter_index(v_ob.end_seq) is not null then
    new.start_quarter := app_private.quran_quarter_index(v_ob.start_seq);
    new.end_quarter := app_private.quran_quarter_index(v_ob.end_seq) - 1;
  else
    new.start_quarter := null;
    new.end_quarter := null;
  end if;
  new.confirmed_at := least(coalesce(new.confirmed_at, now()), now());

  return new;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 5. SAME-DAY «المراجعة البعيدة»: by program day
-- ---------------------------------------------------------------------------------------------------

create or replace function app_private.same_day_distant_review_guard() returns trigger
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_day integer;
begin
  perform pg_advisory_xact_lock_shared(app_private.same_day_distant_review_lock_key(new.cycle_id));

  if tg_table_name = 'tasmia_submissions' then
    v_day := coalesce(new.program_day, new.quarter_number);
  else
    v_day := new.program_day;
  end if;

  if exists (
    select 1 from public.distant_review_assignments d
    where d.cycle_id = new.cycle_id
      and d.review_date = app_private.program_today()
      and d.cancelled_program_day is not null
      and v_day >= d.cancelled_program_day
  ) then
    raise exception 'تحوّل اليوم إلى يوم مراجعة بعيدة، ولا يوجد ورد يومي جديد اليوم. يرجى تحديث الصفحة.'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create or replace function public.distant_review_create_today(
  p_batch_id uuid, p_review_date date, p_start_quarter integer, p_end_quarter integer,
  p_note text, p_cancelled_program_day integer, p_actor uuid) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_cycle  record;
  v_today  date := app_private.program_today();
  v_note   text := nullif(btrim(coalesce(p_note, '')), '');
  v_row    public.distant_review_assignments;
  v_tasmia integer := 0;
  v_review integer := 0;
begin
  select c.id, c.starts_on into v_cycle
  from public.cycles c where c.batch_id = p_batch_id and c.status = 'active';
  if v_cycle.id is null then
    raise exception 'لا توجد دورة نشطة لهذه الدفعة' using errcode = 'check_violation';
  end if;
  if p_review_date is distinct from v_today then
    raise exception 'تغيّر يوم البرنامج. يرجى تحديث الصفحة وإعادة المحاولة.' using errcode = 'check_violation';
  end if;
  if p_review_date < v_cycle.starts_on then
    raise exception 'تاريخ المراجعة البعيدة يسبق بداية الدورة الحالية.' using errcode = 'check_violation';
  end if;
  if p_start_quarter is null or p_end_quarter is null
     or p_start_quarter < 1 or p_end_quarter > 240 or p_start_quarter >= p_end_quarter then
    raise exception 'نطاق الأرباع غير صالح: «إلى الربع» هو موضع التوقف (بداية ذلك الربع)، فيجب أن يكون بعد «من الربع» وضمن 1–240.' using errcode = 'check_violation';
  end if;
  if v_note is not null and char_length(v_note) > 300 then
    raise exception 'الملاحظة طويلة جدًا (300 حرف كحد أقصى).' using errcode = 'check_violation';
  end if;
  if p_cancelled_program_day is not null and p_cancelled_program_day not between 1 and 1000 then
    raise exception 'يوم البرنامج غير صالح' using errcode = 'check_violation';
  end if;

  -- Waits for submissions in progress; new ones wait for this transaction, then see the day.
  perform pg_advisory_xact_lock(app_private.same_day_distant_review_lock_key(v_cycle.id));

  if exists (select 1 from public.distant_review_assignments d where d.cycle_id = v_cycle.id and d.review_date = p_review_date) then
    raise exception 'يوجد يوم مراجعة بعيدة مجدول في هذا التاريخ بالفعل.' using errcode = 'unique_violation';
  end if;

  -- The Edge Function's program day (shared TS calendar) must agree with the database calendar.
  if p_cancelled_program_day is distinct from app_private.cycle_program_day_of(v_cycle.id, p_review_date) then
    raise exception 'تغيّر يوم البرنامج. يرجى تحديث الصفحة وإعادة المحاولة.' using errcode = 'check_violation';
  end if;

  insert into public.distant_review_assignments
    (cycle_id, batch_id, review_date, start_quarter, end_quarter, note, created_by, created_by_name_snapshot, cancelled_program_day)
  values (v_cycle.id, p_batch_id, p_review_date, p_start_quarter, p_end_quarter, v_note, p_actor,
          (select btrim(p.full_name) from public.profiles p where p.id = p_actor), p_cancelled_program_day)
  returning * into v_row;

  if p_cancelled_program_day is not null then
    with moved as (
      delete from public.tasmia_submissions t
      where t.cycle_id = v_cycle.id and coalesce(t.program_day, t.quarter_number) = p_cancelled_program_day
      returning t.*
    ), archived as (
      insert into public.voided_daily_records
        (assignment_id, cycle_id, user_id, kind, original_id, program_day, program_date,
         listener_id, listener_name_snapshot, listener_changed_at, notes, recorded_at, voided_by,
         start_seq, end_seq, unit, quantity)
      select v_row.id, m.cycle_id, m.user_id, 'tasmia', m.id, coalesce(m.program_day, m.quarter_number), p_review_date,
             m.listener_id, m.listener_name_snapshot, m.listener_changed_at, m.notes, m.submitted_at, p_actor,
             m.start_seq, m.end_seq, m.unit, m.quantity
      from moved m
      returning 1
    )
    select count(*) into v_tasmia from archived;

    with moved as (
      delete from public.review_confirmations r
      where r.cycle_id = v_cycle.id and r.program_day = p_cancelled_program_day
      returning r.*
    ), archived as (
      insert into public.voided_daily_records
        (assignment_id, cycle_id, user_id, kind, original_id, program_day, program_date,
         start_quarter, end_quarter, recorded_at, voided_by,
         start_seq, end_seq, unit, quantity, mode, chunk_no, repetition_no, repetitions)
      select v_row.id, m.cycle_id, m.user_id, 'review', m.id, m.program_day, p_review_date,
             m.start_quarter, m.end_quarter, m.confirmed_at, p_actor,
             m.start_seq, m.end_seq, m.unit, m.quantity, m.mode, m.chunk_no, m.repetition_no, m.repetitions
      from moved m
      returning 1
    )
    select count(*) into v_review from archived;
  end if;

  return jsonb_build_object('assignment', to_jsonb(v_row), 'voided_tasmia', v_tasmia, 'voided_reviews', v_review);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 6. PEER-TEST START: coverage of the range by canonical Qur'an ranges
-- ---------------------------------------------------------------------------------------------------

-- Has the member recited all of [range_start quarter, range_end quarter] in this cycle? (union of her
-- Tasmi'a ranges, legacy quarter rows included; a page crossing the range end covers its part)
create function app_private.tasmia_covers_quarters(p_cycle_id uuid, p_user_id uuid, p_range_start integer, p_range_end integer) returns boolean
    language sql stable security definer
    set search_path to ''
    as $$
  select coalesce(
    range_agg(app_private.tasmia_record_range(s.quarter_number, s.start_seq, s.end_seq))
      @> int4range(app_private.quran_quarter_start_seq(p_range_start), app_private.quran_quarter_end_seq(p_range_end)),
    false)
  from public.tasmia_submissions s
  where s.cycle_id = p_cycle_id and s.user_id = p_user_id
$$;

create or replace function public.peer_test_start_attempt(p_test_id uuid, p_candidate_id uuid, p_examiner_id uuid, p_questions jsonb) returns uuid
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  v_test       public.peer_tests;
  v_batch_id   uuid;
  v_cycle_open boolean;
  v_cand_name  text;
  v_exam_name  text;
  v_attempt_id uuid;
begin
  select t.* into v_test from public.peer_tests t where t.id = p_test_id for share;
  if v_test.id is null
     or not app_private.peer_test_is_live(v_test.status, v_test.visible_from, v_test.visible_until) then
    raise exception 'الاختبار غير متاح حاليًا' using errcode = 'check_violation';
  end if;

  select c.batch_id, c.status = 'active' into v_batch_id, v_cycle_open
  from public.cycles c where c.id = v_test.cycle_id;
  if not coalesce(v_cycle_open, false) then
    raise exception 'دورة هذا الاختبار غير نشطة' using errcode = 'check_violation';
  end if;

  if p_candidate_id = p_examiner_id then
    raise exception 'لا يمكن للعضوة اختبار نفسها' using errcode = 'check_violation';
  end if;

  select p.full_name into v_exam_name
  from public.profiles p
  join public.batch_memberships m on m.user_id = p.id and m.membership_role = 'member'
  where p.id = p_examiner_id and p.role = 'member' and p.active and m.batch_id = v_batch_id;
  if v_exam_name is null then
    raise exception 'المُختبِرة يجب أن تكون عضوة نشطة في هذه الدفعة' using errcode = 'check_violation';
  end if;

  select p.full_name into v_cand_name
  from public.profiles p
  join public.batch_memberships m on m.user_id = p.id and m.membership_role = 'member'
  where p.id = p_candidate_id and p.role = 'member' and p.active and m.batch_id = v_batch_id;
  if v_cand_name is null then
    raise exception 'العضوة المُختبَرة يجب أن تكون عضوة نشطة في هذه الدفعة' using errcode = 'check_violation';
  end if;

  -- The whole range must already be recited in this cycle (canonical coverage; same rule as
  -- evaluateCandidate in supabase/functions/_shared/peer-tests/eligibility.ts).
  if not app_private.tasmia_covers_quarters(v_test.cycle_id, p_candidate_id, v_test.range_start, v_test.range_end) then
    raise exception 'لم تُتمّ العضوة تسميع جميع أرباع نطاق الاختبار بعد' using errcode = 'check_violation';
  end if;

  if exists (
    select 1 from public.peer_test_attempts a
    where a.test_id = p_test_id and a.candidate_id = p_candidate_id and a.status = 'passed'
  ) then
    raise exception 'اجتازت العضوة هذا الاختبار من قبل' using errcode = 'check_violation';
  end if;

  if jsonb_typeof(p_questions) <> 'array' or jsonb_array_length(p_questions) <> v_test.questions_count then
    raise exception 'عدد الأسئلة لا يطابق إعدادات الاختبار' using errcode = 'check_violation';
  end if;

  -- A new session replaces any unfinished one for this candidate.
  update public.peer_test_attempts
  set status = 'cancelled'
  where test_id = p_test_id and candidate_id = p_candidate_id and status = 'in_progress';

  insert into public.peer_test_attempts (
    test_id, candidate_id, candidate_name_snapshot, examiner_id, examiner_name_snapshot,
    status, max_errors_snapshot, attempt_date
  )
  values (
    p_test_id, p_candidate_id, v_cand_name, p_examiner_id, v_exam_name,
    'in_progress', v_test.max_errors, app_private.program_today()
  )
  returning id into v_attempt_id;

  insert into public.peer_test_attempt_questions (
    attempt_id, question_number, start_surah, start_surah_name, start_ayah,
    end_surah, end_surah_name, end_ayah,
    start_page, start_line, end_page, end_line, actual_lines, difficulty_level
  )
  select v_attempt_id, q.question_number, q.start_surah, q.start_surah_name, q.start_ayah,
         q.end_surah, q.end_surah_name, q.end_ayah,
         q.start_page, q.start_line, q.end_page, q.end_line, q.actual_lines, q.difficulty_level
  from jsonb_to_recordset(p_questions) as q(
    question_number smallint, start_surah smallint, start_surah_name text, start_ayah smallint,
    end_surah smallint, end_surah_name text, end_ayah smallint, start_page smallint, start_line smallint,
    end_page smallint, end_line smallint, actual_lines smallint, difficulty_level text
  );

  return v_attempt_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- 7. VERSION TRIGGERS: changes of submissions/reviews other than inserts (inserts bump in the guards)
-- ---------------------------------------------------------------------------------------------------

create trigger bump_program_version after update or delete on public.tasmia_submissions
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after update or delete on public.review_confirmations
  for each row execute function app_private.bump_program_version_trigger();
create trigger bump_program_version after insert or update or delete on public.voided_daily_records
  for each row execute function app_private.bump_program_version_trigger();

-- ---------------------------------------------------------------------------------------------------
-- 8. PRIVILEGES
-- ---------------------------------------------------------------------------------------------------

do $$
declare
  f text;
  r text;
begin
  foreach f in array array['app_private.quran_quarter_index(integer)', 'app_private.tasmia_covers_quarters(uuid, uuid, integer, integer)',
                          'app_private.assert_program_day_arrived(uuid, integer, text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
end;
$$;
