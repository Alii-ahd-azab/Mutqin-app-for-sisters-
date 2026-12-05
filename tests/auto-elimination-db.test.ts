// Automatic initial elimination end to end on the Sisters schema (local PGlite; synthetic data): the job's
// pipeline (program-state token → the dashboards' delay status → autoElimination.ts → the database's
// auto_elimination_apply), the baseline / allowance rule, restoration, audit, idempotency, RLS — and every
// concurrent change of an input of the delay status between the job's read and its write (Correction 1):
// a stale decision writes NOTHING and the next run decides from fresh data.
//
// The program clock is simulated: app_private.program_today() reads a test setting (this throwaway
// database only), and the shared TS code is called with the same date.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { addDays } from '../supabase/functions/_shared/logic/programDate.ts';
import { computeBatchDelays, type BatchProgram } from '../supabase/functions/_shared/logic/batchDelays.ts';
import { buildProgramSettings, mapTrackSegments, type TrackSegmentRow } from '../supabase/functions/_shared/logic/programState.ts';
import { formatArabicDateWithDayName, joinedOnDateFromTimestamp } from '../supabase/functions/_shared/logic/calculations.ts';
import { buildEliminationItems, eliminationConfigState, type EliminationCheckRow, type EliminationConfig, type MemberStatusEventRow } from '../supabase/functions/_shared/logic/autoElimination.ts';
import { buildBatchAdminAlerts, SERIOUS_DEBT_THRESHOLD } from '../supabase/functions/_shared/logic/notifications.ts';
import { SEVERE_DELAY_THRESHOLD } from '../supabase/functions/_shared/logic/memberDelayStatus.ts';
import { applyNewMigrations, createSchemaDb, SCHEMA_DUMP } from './harness.ts';

const skip = !fs.existsSync(SCHEMA_DUMP) && `schema dump not found (${SCHEMA_DUMP}); set SISTERS_SCHEMA_DUMP`;

let db: PGlite;
const id: Record<string, string> = {};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0] as any;
const rows = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as any[];

/** Program day 1 of cycle A. */
const D1 = '2026-12-05';
const dateOf = (day: number) => addDays(D1, day - 1);
let today = D1;
async function setToday(date: string) {
  today = date;
  await db.query("select set_config('test.today', $1, false)", [date]);
}

/** An expected failure inside the test transaction (a savepoint keeps the transaction usable). */
async function expectError(sql: string, params: unknown[], check: RegExp | string) {
  await db.query('savepoint expect_error');
  let err: any = null;
  try {
    await db.query(sql, params);
  } catch (e) {
    err = e;
  }
  await db.query('rollback to savepoint expect_error');
  assert.ok(err, `expected failure: ${sql}`);
  if (typeof check === 'string') assert.equal(err.code, check, err.message);
  else assert.match(err.message, check);
}

async function scratch(fn: () => Promise<void>) {
  await db.query('begin');
  try {
    await fn();
  } finally {
    await db.query('rollback');
    await setToday(D1);
  }
}

before(async () => {
  if (skip) return;
  db = await createSchemaDb();
  const people: [string, string, 'member' | 'admin', boolean][] = [
    ['master', 'المشرفة العامة', 'admin', true],
    ['adminA', 'مشرفة أ', 'admin', false],
    ['adminB', 'مشرفة ب', 'admin', false],
    ['zero', 'ملتزمة', 'member', false],
    ['tas', 'ثلاثة تسميع', 'member', false],
    ['rev', 'ثلاثة مراجعة', 'member', false],
    ['old', 'دين قديم', 'member', false],
    ['listener', 'المستمعة', 'member', false],
    ['mB', 'من ب', 'member', false],
    ['b1', 'ب واحد', 'member', false],
    ['b2', 'ب اثنان', 'member', false],
    ['b3', 'ب ثلاثة', 'member', false],
  ];
  let i = 1;
  for (const [key, name, role, master] of people) {
    id[key] = uuid(i++);
    await db.query('insert into auth.users(id, email) values ($1, $2)', [id[key], `${key}@t.local`]);
    await db.query('insert into public.profiles(id, full_name, phone, role, is_master_admin) values ($1,$2,$3,$4,$5)', [id[key], name, `0102000${i}`, role, master]);
  }
  id.batchA = uuid(101);
  id.batchB = uuid(102);
  id.cycleA = uuid(201);
  id.cycleB = uuid(202);
  await db.query("insert into public.batches(id, name) values ($1, 'أ'), ($2, 'ب')", [id.batchA, id.batchB]);
  await db.query('insert into public.cycles(id, batch_id, cycle_number, starts_on) values ($1,$2,1,$3), ($4,$5,1,$3)', [id.cycleA, id.batchA, D1, id.cycleB, id.batchB]);
  for (const [u, b, role] of [['adminA', 'batchA', 'admin'], ['adminB', 'batchB', 'admin'], ['zero', 'batchA', 'member'], ['tas', 'batchA', 'member'], ['rev', 'batchA', 'member'], ['old', 'batchA', 'member'], ['listener', 'batchA', 'member'], ['mB', 'batchB', 'member'], ['b1', 'batchB', 'member'], ['b2', 'batchB', 'member'], ['b3', 'batchB', 'member']])
    await db.query('insert into public.batch_memberships(batch_id, user_id, membership_role, joined_at) values ($1,$2,$3,$4)', [id[b], id[u], role, '2026-11-01T09:00:00Z']);
  await applyNewMigrations(db);
  // The simulated program clock (this test database only).
  await db.exec(`create or replace function app_private.program_today() returns date language sql stable set search_path to '' as $$ select current_setting('test.today')::date $$`);
  await setToday(D1);
});
after(() => db?.close());

// ---------------------------------------------------------------------------------------------------
// The job's pipeline (what supabase/functions/auto-eliminations does, reading through SQL instead of
// PostgREST)
// ---------------------------------------------------------------------------------------------------

async function loadProgram(batchId: string): Promise<BatchProgram> {
  const cycle = await one("select id, batch_id, cycle_number, starts_on::text from public.cycles where batch_id=$1 and status='active'", [batchId]);
  const pauses = await rows('select paused_on::text, resumed_on::text from public.program_pauses where cycle_id=$1', [cycle.id]);
  const rest = await rows('select id, rest_date::text, reason, created_at::text from public.group_rest_days where cycle_id=$1', [cycle.id]);
  const distant = await rows('select review_date::text from public.distant_review_assignments where cycle_id=$1', [cycle.id]);
  const segments = await rows('select *, effective_from_date::text, created_at::text, cancelled_at::text from public.program_track_segments where cycle_id=$1', [cycle.id]);
  const members = await rows(
    "select p.id, p.full_name as name, p.phone, to_char(m.joined_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') joined_at from public.batch_memberships m join public.profiles p on p.id=m.user_id where m.batch_id=$1 and m.membership_role='member' and p.role='member' and p.active",
    [batchId]
  );
  const tasmia = await rows('select user_id, quarter_number, program_day, start_seq, end_seq from public.tasmia_submissions where cycle_id=$1', [cycle.id]);
  const reviews = await rows("select user_id, program_day, confirmed_at::text from public.review_confirmations where cycle_id=$1", [cycle.id]);
  const tests = await rows('select id, test_type, status, visible_from::text, visible_until::text, range_start, range_end from public.peer_tests where cycle_id=$1', [cycle.id]);
  const passed = await rows("select a.test_id, a.candidate_id from public.peer_test_attempts a join public.peer_tests t on t.id=a.test_id where t.cycle_id=$1 and a.status='passed'", [cycle.id]);
  return {
    cycle,
    settings: buildProgramSettings(cycle, pauses, distant.map((d) => d.review_date), mapTrackSegments(segments as TrackSegmentRow[])),
    restDays: rest.map((r) => ({ id: r.id, date: r.rest_date, note: r.reason || '', added_by_admin_id: '', created_at: r.created_at })),
    members,
    tasmia,
    reviews,
    checkpoint: { tests, passedAttempts: passed },
  };
}

/** The batch's own configuration (null = no row = disabled). */
const batchConfig = async (batchId: string): Promise<EliminationConfig | null> =>
  (await one('select batch_id, enabled, effective_from::text, threshold from public.auto_elimination_batch_config where batch_id=$1', [batchId])) ?? null;

/**
 * One run for one batch, as supabase/functions/auto-eliminations does it: the token first, THEN the
 * batch's own configuration (a disabled / not-yet-effective batch is not evaluated at all), the decision
 * with ITS threshold and date, and the write with the configuration used. `during` = a concurrent change
 * between the decision and its write.
 */
async function runJob(batchId = id.batchA, during?: () => Promise<unknown>, opts: { evaluatedAt?: string } = {}) {
  const runDate = today;
  const token = (await one('select public.program_state_token($1) t', [batchId])).t;
  const cfg = await batchConfig(batchId);
  const state = eliminationConfigState(cfg, today);
  if (state !== 'active') return { res: { status: state === 'not_yet_effective' ? 'skipped' : state } as any, items: [] as any[] };
  const program = await loadProgram(batchId);
  const { delayById } = computeBatchDelays(program, today);
  const prev = await rows(
    "select user_id, program_date::text, cycle_id, epoch_key, epoch_started_on::text, tasmia_debt, revision_debt, tasmia_allowance, revision_allowance, tasmia_new, revision_new, outcome from public.auto_elimination_checks where batch_id=$1 and program_date < $2 order by program_date desc",
    [batchId, today]
  );
  const previousByUser = new Map<string, EliminationCheckRow>();
  for (const r of prev) if (!previousByUser.has(r.user_id)) previousByUser.set(r.user_id, r);
  const restores = await rows("select id, user_id, program_date::text, details from public.member_status_events where event_type='restored' order by created_at desc");
  const restoreByUser = new Map<string, MemberStatusEventRow>();
  for (const r of restores) if (!restoreByUser.has(r.user_id)) restoreByUser.set(r.user_id, r);
  const checkedToday = new Set((await rows('select user_id from public.auto_elimination_checks where program_date=$1', [today])).map((r) => r.user_id as string));
  const items = buildEliminationItems({
    config: cfg!, today, cycle: program.cycle, members: program.members, delays: delayById,
    previousByUser, restoreByUser, checkedToday, joinedOn: joinedOnDateFromTimestamp, dateLabel: formatArabicDateWithDayName,
  });
  if (during) await during();
  const used = { enabled: cfg!.enabled, effective_from: cfg!.effective_from, threshold: cfg!.threshold };
  const res = (await one('select public.auto_elimination_apply($1,$2,$3,$4,$5,$6,$7) r', [batchId, token.version, runDate, opts.evaluatedAt ?? token.read_at, uuid(999), JSON.stringify(used), JSON.stringify(items)])).r;
  return { res, items, used };
}

const active = async (key: string) => (await one('select active from public.profiles where id=$1', [id[key]])).active as boolean;
const autoEvents = async (key: string) => (await one("select count(*)::int n from public.member_status_events where user_id=$1 and source='automatic'", [id[key]])).n as number;
/** The master admin's per-batch configuration (admin-actions → public.auto_elimination_configure). NULL keeps the saved value. */
const configure = (batchKey: string, c: { enabled?: boolean | null; from?: string | null; threshold?: number | null }) =>
  db.query('select public.auto_elimination_configure($1, $2, $3, $4, $5) r', [id[batchKey], c.enabled ?? null, c.from ?? null, c.threshold ?? null, id.master]);
const enable = (from: string, batchKey = 'batchA', threshold?: number) => configure(batchKey, { enabled: true, from, threshold });
const stop = (batchKey = 'batchA') => configure(batchKey, { enabled: false });

const B_MEMBERS = ['mB', 'b1', 'b2', 'b3'];
const cycleOf = (key: string) => (B_MEMBERS.includes(key) ? id.cycleB : id.cycleA);
/** An active member of the same batch listens (the guard requires one). */
async function listenerOf(key: string) {
  if (!B_MEMBERS.includes(key)) return key === 'listener' ? id.zero : id.listener;
  for (const k of B_MEMBERS) if (k !== key && (await active(k))) return id[k];
  throw new Error('no active listener in batch B');
}

/** The member recites her oldest missing obligation (what the app lets her do). */
async function recite(key: string) {
  const done = new Set((await rows('select coalesce(program_day, quarter_number) d from public.tasmia_submissions where user_id=$1', [id[key]])).map((r) => r.d));
  const count = (await one('select app_private.cycle_active_day_count($1, $2) n', [cycleOf(key), today])).n;
  for (let d = 1; d <= count; d++)
    if (!done.has(d))
      return db.query("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [cycleOf(key), id[key], await listenerOf(key), d]);
}
/** The member confirms today's revision (a missed one can be caught up separately). */
async function reviewToday(key: string) {
  const day = (await one('select app_private.cycle_program_day_of($1, $2) d', [cycleOf(key), today])).d;
  if (day) await db.query('insert into public.review_confirmations(cycle_id, user_id, program_day) values ($1,$2,$3)', [cycleOf(key), id[key], day]);
}
const reviewDay = (key: string, day: number) => db.query('insert into public.review_confirmations(cycle_id, user_id, program_day) values ($1,$2,$3)', [cycleOf(key), id[key], day]);

/** Simulate program days from..to: the 05:00 run first, then the day's work (`work(key, day)` true = done). */
async function simulate(from: number, to: number, work: (key: string, day: number) => { tasmia: boolean; revision: boolean }) {
  const log: Record<number, any> = {};
  for (let d = from; d <= to; d++) {
    await setToday(dateOf(d));
    log[d] = (await runJob()).res;
    for (const key of ['zero', 'tas', 'rev', 'old', 'listener']) {
      if (!(await active(key))) continue;
      const w = work(key, d);
      if (w.tasmia) await recite(key);
      if (w.revision) await reviewToday(key);
    }
  }
  return log;
}

// ---------------------------------------------------------------------------------------------------
// Rule, baseline, effective date
// ---------------------------------------------------------------------------------------------------

test('3 non-consecutive NEW Tasmi\'a misses / revision misses → automatic initial elimination; today never counts', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    const MISS = new Set([1, 3, 5]);
    await simulate(1, 5, (key, d) => ({
      tasmia: key !== 'tas' || !MISS.has(d),
      revision: key !== 'rev' || !MISS.has(d),
    }));
    // Morning of day 5: day 5 is today (not a miss) → 2 new misses each: nobody eliminated yet.
    assert.equal(await active('tas'), true);
    assert.equal(await active('rev'), true);
    const day5 = await rows("select user_id, tasmia_new, revision_new from public.auto_elimination_checks where program_date=$1", [dateOf(5)]);
    assert.deepEqual(day5.find((r) => r.user_id === id.tas), { user_id: id.tas, tasmia_new: 2, revision_new: 0 });
    // Morning of day 6: day 5 became a past day → 3 new misses.
    await setToday(dateOf(6));
    const { res } = await runJob();
    assert.equal(res.status, 'ok');
    assert.equal(res.eliminated, 2);
    assert.equal(await active('tas'), false);
    assert.equal(await active('rev'), false);
    assert.equal(await active('zero'), true);
    const ev = await one("select reason_code, source, event_type, program_date::text, details, reason_text from public.member_status_events where user_id=$1", [id.tas]);
    assert.deepEqual([ev.reason_code, ev.source, ev.event_type, ev.program_date], ['tasmia_misses', 'automatic', 'eliminated', dateOf(6)]);
    assert.equal(ev.details.tasmia.new, 3);
    assert.match(ev.reason_text, /إقصاء مبدئي تلقائي: 3 أيام تسميع فائتة جديدة/);
    const evR = await one('select reason_code from public.member_status_events where user_id=$1', [id.rev]);
    assert.equal(evR.reason_code, 'revision_misses');
  });
});

test('old debt never triggers it: the allowance absorbs debt before the effective date; only 3 NEW misses count', { skip }, async () => {
  await scratch(async () => {
    // Days 1..4 before the rule: "old" misses everything (4 Tasmi'a + 4 revision days).
    await simulate(1, 4, (key) => ({ tasmia: key !== 'old', revision: key !== 'old' }));
    await enable(dateOf(5));
    // From day 5 she does exactly one Tasmi'a (her oldest) and today's revision every day.
    await simulate(5, 12, () => ({ tasmia: true, revision: true }));
    assert.equal(await active('old'), true, 'never eliminated by the old debt');
    const c = await one('select tasmia_debt, tasmia_allowance, tasmia_new, revision_debt, revision_allowance, revision_new from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id.old, dateOf(12)]);
    assert.deepEqual(c, { tasmia_debt: 4, tasmia_allowance: 4, tasmia_new: 0, revision_debt: 4, revision_allowance: 4, revision_new: 0 });
    // Three more missed days → 7 − 4 = 3 new.
    await simulate(13, 16, (key, d) => ({ tasmia: key !== 'old' || d === 16, revision: true }));
    assert.equal(await active('old'), false);
    assert.equal(await autoEvents('old'), 1);
  });
});

test('paying old debt down lowers the allowance (later misses count from the lower point)', { skip }, async () => {
  await scratch(async () => {
    await simulate(1, 4, (key) => ({ tasmia: key !== 'old', revision: true }));
    await enable(dateOf(5));
    // Day 5: she catches up 3 old days + today's (4 recitations) → next morning debt 1 → allowance 1.
    await setToday(dateOf(5));
    await runJob();
    for (let k = 0; k < 4; k++) await recite('old');
    await simulate(6, 9, (key) => ({ tasmia: key !== 'old', revision: true }));
    // Morning of day 9: debt = 1 (old) + 3 (days 6, 7, 8) = 4; allowance 1 → 3 new → eliminated.
    assert.equal(await active('old'), false);
    const c = await one('select tasmia_debt, tasmia_allowance from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id.old, dateOf(9)]);
    assert.deepEqual(c, { tasmia_debt: 4, tasmia_allowance: 1 });
  });
});

test('effective date: nothing before effective_from, nothing while disabled (kill switch), never a past start', { skip }, async () => {
  await scratch(async () => {
    await simulate(1, 6, (key) => ({ tasmia: key !== 'tas', revision: true }));
    assert.equal(await active('tas'), true, 'disabled by default: 5 missed days, no elimination');
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks')).n, 0);
    await setToday(dateOf(6));
    await expectError('select public.auto_elimination_configure($1, true, $2, null, $3)', [id.batchA, dateOf(5), id.master], /تاريخ ماضٍ/);
    await enable(dateOf(8));
    const { res, items } = await runJob();
    assert.equal(items.length, 0);
    assert.equal(res.status, 'skipped', 'enabled from a later date: not evaluated yet');
    await setToday(dateOf(8));
    await runJob();
    assert.equal(await active('tas'), true, 'first evaluation: her 7 old misses become her allowance');
    await stop();
    await simulate(9, 12, (key) => ({ tasmia: key !== 'tas', revision: true }));
    assert.equal(await active('tas'), true, 'kill switch: no elimination');
  });
});

test('rest days, pauses and «المراجعة البعيدة» days are not obligations and never count as misses', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    // Days 3, 4 (dates) are rest/distant; 6..7 paused: "tas" does nothing on those dates — and misses day 1 only.
    await db.query('insert into public.group_rest_days(cycle_id, rest_date) values ($1,$2)', [id.cycleA, dateOf(3)]);
    await db.query('insert into public.distant_review_assignments(cycle_id, batch_id, review_date, start_quarter, end_quarter) values ($1,$2,$3,1,9)', [id.cycleA, id.batchA, dateOf(4)]);
    await db.query('insert into public.program_pauses(cycle_id, paused_on, resumed_on) values ($1,$2,$3)', [id.cycleA, dateOf(6), dateOf(8)]);
    for (let d = 1; d <= 9; d++) {
      await setToday(dateOf(d));
      await runJob();
      // Nobody does anything on non-program dates (no catch-up either); "tas" misses only program day 1.
      const isProgramDay = (await one('select app_private.cycle_program_day_of($1, $2) d', [id.cycleA, today])).d != null;
      if (d !== 1 && isProgramDay) for (const key of ['zero', 'tas', 'rev', 'old', 'listener']) {
        if (await active(key)) {
          await recite(key);
          await reviewToday(key);
        }
      }
    }
    assert.equal(await active('tas'), true);
    const c = await one('select tasmia_new from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id.tas, dateOf(9)]);
    assert.equal(c.tasmia_new, 1, 'only the real program day 1 is a miss');
  });
});

test('a member who joins late (or is transferred) starts a new baseline: the inherited Tasmi\'a backlog never eliminates her', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    await simulate(1, 6, () => ({ tasmia: true, revision: true }));
    // "newcomer" joins on day 7 owing the batch's whole Tasmi'a backlog (6 days).
    await db.query("insert into auth.users(id, email) values ($1, 'new@t.local')", [uuid(60)]);
    await db.query("insert into public.profiles(id, full_name, phone, role) values ($1, 'المنضمة', '01029999999', 'member')", [uuid(60)]);
    await db.query("insert into public.batch_memberships(batch_id, user_id, membership_role, joined_at) values ($1, $2, 'member', $3)", [id.batchA, uuid(60), `${dateOf(7)}T09:00:00Z`]);
    id.newcomer = uuid(60);
    await setToday(dateOf(7));
    await runJob();
    // Days 8..12: everyone does her daily work; she recites one obligation a day (her oldest).
    for (let d = 8; d <= 12; d++) {
      await setToday(dateOf(d));
      await runJob();
      for (const key of ['zero', 'tas', 'rev', 'old', 'listener', 'newcomer']) {
        await recite(key);
        await reviewToday(key);
      }
    }
    await setToday(dateOf(13));
    await runJob();
    assert.equal(await active('newcomer'), true, 'backlog absorbed by her join baseline');
    const c = await one('select epoch_key, tasmia_debt, tasmia_allowance, tasmia_new from public.auto_elimination_checks where user_id=$1 and program_date=$2', [uuid(60), dateOf(13)]);
    assert.match(c.epoch_key, /\|join\|/);
    // The 6 inherited days are her allowance; only her own join day (7, not recited that day) is new.
    assert.deepEqual([c.tasmia_debt, c.tasmia_allowance, c.tasmia_new], [7, 6, 1], JSON.stringify(c));
  });
});

// ---------------------------------------------------------------------------------------------------
// Restoration, audit, idempotency
// ---------------------------------------------------------------------------------------------------

test('restoration sets a new baseline: no instant re-elimination; 3 new misses → second automatic elimination', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    await simulate(1, 3, (key) => ({ tasmia: key !== 'tas', revision: true }));
    await setToday(dateOf(4));
    await runJob();
    assert.equal(await active('tas'), false);
    // Day 5: still eliminated (cannot submit); restored at noon with her current debt (4) as the new allowance.
    await setToday(dateOf(5));
    await runJob();
    const token = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    await db.query('select public.member_set_active($1, true, $2, $3, $4, $5)', [id.tas, id.adminA, 'وعدت بالالتزام', JSON.stringify({ tasmia_debt: 4, revision_debt: 0 }), token.version]);
    const restore = await one("select source, event_type, actor_name_snapshot, reason_text, details from public.member_status_events where user_id=$1 and event_type='restored'", [id.tas]);
    assert.deepEqual([restore.source, restore.actor_name_snapshot, restore.reason_text, restore.details.tasmia_debt, restore.details.cycle_id], ['manual', 'مشرفة أ', 'وعدت بالالتزام', 4, id.cycleA]);
    // She does today's work (her oldest) every day from day 6: never re-eliminated by the old misses.
    await simulate(6, 9, () => ({ tasmia: true, revision: true }));
    assert.equal(await active('tas'), true);
    // Day 5's own obligation was missed after the restore → counts as a new miss.
    const c = await one('select tasmia_debt, tasmia_allowance, tasmia_new, epoch_key from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id.tas, dateOf(6)]);
    assert.deepEqual([c.tasmia_debt, c.tasmia_allowance, c.tasmia_new], [5, 4, 1]);
    assert.match(c.epoch_key, /\|restore\|/);
    // Two more missed days → 3 new → eliminated again (second automatic event).
    await simulate(10, 12, (key) => ({ tasmia: key !== 'tas', revision: true }));
    assert.equal(await active('tas'), false);
    assert.equal(await autoEvents('tas'), 2);
  });
});

test('audit: manual vs automatic, actor and reason; elimination is reversible (never a deletion)', { skip }, async () => {
  await scratch(async () => {
    await db.query('select public.member_set_active($1, false, $2, $3, $4, null)', [id.zero, id.adminA, 'غياب متكرر', '{}']);
    const ev = await one("select source, reason_code, reason_text, actor_name_snapshot, member_name_snapshot, event_type from public.member_status_events where user_id=$1", [id.zero]);
    assert.deepEqual(ev, { source: 'manual', reason_code: 'manual', reason_text: 'غياب متكرر', actor_name_snapshot: 'مشرفة أ', member_name_snapshot: 'ملتزمة', event_type: 'eliminated' });
    assert.equal(await active('zero'), false);
    assert.ok(await one('select 1 x from public.profiles where id=$1', [id.zero]), 'the account still exists');
    const again = (await one('select public.member_set_active($1, false, $2, null, $3, null) r', [id.zero, id.adminA, '{}'])).r;
    assert.equal(again.changed, false, 'no duplicate event');
    await expectError('select public.member_set_active($1, false, $2, null, $3, null)', [id.adminA, id.master, '{}'], /حسابات الأعضاء/);
    await become(id.adminA);
    await expectError("update public.member_status_events set reason_text='x'", [], /permission denied/);
    await expectError('delete from public.member_status_events', [], /permission denied/);
    await become(null);
  });
});

test('idempotent: one check per member and day, one automatic event per member and day; a repeated write is refused', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    await simulate(1, 3, (key) => ({ tasmia: key !== 'tas', revision: true }));
    await setToday(dateOf(4));
    const token = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    const first = await runJob();
    assert.equal(first.res.eliminated, 1);
    // The same decision written again with the same token: the version moved (her deactivation) → stale.
    const replay = (await one('select public.auto_elimination_apply($1,$2,$3,$4,$5,$6,$7) r', [id.batchA, token.version, today, token.read_at, uuid(998), JSON.stringify(first.used), JSON.stringify(first.items)])).r;
    assert.equal(replay.status, 'stale');
    // A second run the same day: everyone is already checked → nothing to do.
    const second = await runJob();
    assert.equal(second.items.length, 0);
    // Even a forged write with a fresh token cannot add a second row or event.
    const t2 = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    const forged = (await one('select public.auto_elimination_apply($1,$2,$3,$4,$5,$6,$7) r', [id.batchA, t2.version, today, t2.read_at, uuid(997), JSON.stringify(first.used), JSON.stringify(first.items.filter((x) => x.user_id !== id.tas))])).r;
    assert.equal(forged.already, first.items.length - 1);
    assert.equal(await autoEvents('tas'), 1);
    await assert.rejects(
      db.query("insert into public.member_status_events(user_id, event_type, source, reason_code, program_date, member_name_snapshot) values ($1,'eliminated','automatic','tasmia_misses',$2,'x')", [id.tas, today]),
      /member_status_events_auto_once|duplicate key/
    );
  });
});

test('an eliminated member cannot submit afterwards (the guards re-read her account after the batch lock)', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    await simulate(1, 3, (key) => ({ tasmia: key !== 'tas', revision: true }));
    await setToday(dateOf(4));
    await runJob();
    await expectError("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, listener_name_snapshot) values ($1,$2,$3,1,'x')", [id.cycleA, id.tas, id.listener], /الحساب غير نشط/);
    await expectError('insert into public.review_confirmations(cycle_id, user_id, program_day) values ($1,$2,4)', [id.cycleA, id.tas], /الحساب غير نشط/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Correction 1: a concurrent change of ANY input between the decision and the write → nothing written
// ---------------------------------------------------------------------------------------------------

async function setupEliminationCandidate() {
  await enable(D1);
  await simulate(1, 3, (key) => ({ tasmia: key !== 'tas', revision: key !== 'rev' }));
  await setToday(dateOf(4)); // tas: 3 new Tasmi'a misses; rev: 3 new revision misses
}

async function assertStaleThenRetry(during: () => Promise<unknown>, expectTasEliminatedAfterRetry: boolean, label: string) {
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, during);
    assert.equal(res.status, 'stale', `${label}: the decision is stale`);
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks where program_date=$1', [today])).n, 0, `${label}: no check written`);
    assert.equal(await active('tas'), true, `${label}: nobody eliminated from the stale snapshot`);
    assert.equal(await autoEvents('tas'), 0);
    const retry = await runJob();
    assert.equal(retry.res.status, 'ok', `${label}: the retry decides from fresh data`);
    assert.equal(await active('tas'), !expectTasEliminatedAfterRetry, `${label}: retry outcome`);
  });
}

test('race: a Tasmi\'a submission during the run (her catch-up) → stale; retry: not eliminated', { skip }, async () => {
  await assertStaleThenRetry(() => recite('tas') as Promise<unknown>, false, 'submission');
});

test('race: a review confirmation during the run → stale; retry from fresh data', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => reviewDay('rev', 1));
    assert.equal(res.status, 'stale');
    assert.equal(await active('rev'), true);
    await runJob();
    assert.equal(await active('rev'), true, '2 new revision misses after the catch-up');
    assert.equal(await active('tas'), false, 'the others are decided normally');
  });
});

test('race: rest day created during the run (day 3 becomes a rest day) → stale; retry: 2 misses only', { skip }, async () => {
  await assertStaleThenRetry(() => db.query('insert into public.group_rest_days(cycle_id, rest_date) values ($1,$2)', [id.cycleA, dateOf(3)]), false, 'rest day created');
});

test('race: rest day deleted during the run → stale', { skip }, async () => {
  await scratch(async () => {
    await db.query('insert into public.group_rest_days(id, cycle_id, rest_date) values ($1,$2,$3)', [uuid(700), id.cycleA, dateOf(30)]);
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => db.query('delete from public.group_rest_days where id=$1', [uuid(700)]));
    assert.equal(res.status, 'stale');
    assert.equal(await active('tas'), true);
  });
});

test('race: pause during the run → stale; resume during the run → stale', { skip }, async () => {
  await assertStaleThenRetry(() => db.query('insert into public.program_pauses(cycle_id, paused_on) values ($1,$2)', [id.cycleA, dateOf(3)]), false, 'pause');
  await scratch(async () => {
    await db.query('insert into public.program_pauses(id, cycle_id, paused_on) values ($1,$2,$3)', [uuid(701), id.cycleA, dateOf(20)]);
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => db.query('update public.program_pauses set resumed_on=$2 where id=$1', [uuid(701), dateOf(21)]));
    assert.equal(res.status, 'stale', 'resume');
  });
});

test('race: «المراجعة البعيدة» day created / same-day conversion during the run → stale', { skip }, async () => {
  await assertStaleThenRetry(
    () => db.query('insert into public.distant_review_assignments(cycle_id, batch_id, review_date, start_quarter, end_quarter) values ($1,$2,$3,1,9)', [id.cycleA, id.batchA, dateOf(2)]),
    false,
    'distant day on a missed date'
  );
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => db.query('select public.distant_review_create_today($1,$2,1,9,null,4,$3)', [id.batchA, today, id.adminA]));
    assert.equal(res.status, 'stale', 'same-day conversion');
    assert.equal(await active('tas'), true);
  });
});

test('race: settings change during the run → stale', { skip }, async () => {
  await assertStaleThenRetry(() => db.query("select public.program_track_settings_save($1,'tasmia','sequential','page',1,null,null,$2)", [id.batchA, id.adminA]), true, 'settings');
});

test('race: mandatory peer-test status change / pass / window boundary during the run → stale', { skip }, async () => {
  await scratch(async () => {
    await db.query("insert into public.peer_tests(id, cycle_id, title, range_start, range_end, questions_count, lines_per_question, test_type, status) values ($1,$2,'t',1,1,3,5,'mandatory','draft')", [uuid(800), id.cycleA]);
    await setupEliminationCandidate();
    const a = await runJob(id.batchA, () => db.query("update public.peer_tests set status='published' where id=$1", [uuid(800)]));
    assert.equal(a.res.status, 'stale', 'status change');
    const b = await runJob(id.batchA, () =>
      db.query("insert into public.peer_test_attempts(test_id, candidate_id, candidate_name_snapshot, examiner_name_snapshot, status, attempt_date) values ($1,$2,'x','y','passed',$3)", [uuid(800), id.tas, today])
    );
    assert.equal(b.res.status, 'stale', 'pass');
    await db.query("update public.peer_tests set visible_until = now() - interval '1 minute' where id=$1", [uuid(800)]);
    const c = await runJob(id.batchA, undefined, { evaluatedAt: new Date(Date.now() - 3600_000).toISOString() });
    assert.equal(c.res.status, 'stale', 'a window that closed after the evaluation');
    assert.equal(await active('tas'), true);
  });
});

test('race: restoration / manual elimination / transfer during the run → stale', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    await db.query('update public.profiles set active=false where id=$1', [id.old]);
    const a = await runJob(id.batchA, () => db.query('select public.member_set_active($1, true, $2, null, $3, null)', [id.old, id.adminA, '{}']));
    assert.equal(a.res.status, 'stale', 'restoration');
    const b = await runJob(id.batchA, () => db.query('select public.member_set_active($1, false, $2, null, $3, null)', [id.zero, id.adminA, '{}']));
    assert.equal(b.res.status, 'stale', 'manual elimination');
    const c = await runJob(id.batchA, () => db.query('select public.move_member_batch($1, $2, $3, $4)', [id.listener, id.batchB, id.batchA, id.master]));
    assert.equal(c.res.status, 'stale', 'transfer');
    assert.equal(await active('tas'), true);
  });
});

test('race: the 05:00 program-date boundary passes during the run → stale', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => setToday(dateOf(5)));
    assert.equal(res.status, 'stale');
    assert.equal(res.reason, 'program_date_changed');
  });
});

test('a stale restoration snapshot is refused (serialization failure → the Edge Function recomputes)', { skip }, async () => {
  await scratch(async () => {
    await db.query('update public.profiles set active=false where id=$1', [id.old]);
    const token = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    await db.query('insert into public.group_rest_days(cycle_id, rest_date) values ($1,$2)', [id.cycleA, dateOf(2)]);
    await assert.rejects(
      db.query('select public.member_set_active($1, true, $2, null, $3, $4)', [id.old, id.adminA, '{"tasmia_debt":1,"revision_debt":0}', token.version]),
      (e: any) => e.code === '40001'
    );
  });
});

// ---------------------------------------------------------------------------------------------------
// RLS
// ---------------------------------------------------------------------------------------------------

async function become(uid: string | null) {
  await db.query('reset role');
  if (!uid) return;
  await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
  await db.query('set local role authenticated');
}

test('RLS: a member sees her own history, batch admins their members, other batches nothing; nobody writes', { skip }, async () => {
  await scratch(async () => {
    await enable(D1);
    await simulate(1, 3, (key) => ({ tasmia: key !== 'tas', revision: true }));
    await setToday(dateOf(4));
    await runJob();
    await db.query('select public.member_set_active($1, false, $2, null, $3, null)', [id.mB, id.adminB, '{}']);
    await become(id.tas);
    assert.deepEqual((await rows('select user_id from public.member_status_events')).map((r) => r.user_id), [id.tas]);
    assert.ok((await rows('select 1 from public.auto_elimination_checks')).length >= 1);
    assert.equal((await rows('select 1 from public.auto_elimination_runs')).length, 0, 'members: no run log');
    await become(id.adminA);
    const a = await rows('select distinct user_id from public.member_status_events');
    assert.deepEqual(a.map((r) => r.user_id), [id.tas], 'batch A admin: not batch B\'s member');
    await become(id.adminB);
    assert.deepEqual((await rows('select distinct user_id from public.member_status_events')).map((r) => r.user_id), [id.mB]);
    assert.equal((await rows('select 1 from public.auto_elimination_checks where batch_id=$1', [id.batchA])).length, 0);
    await expectError('select public.auto_elimination_apply($1,0,$2,now(),null,$3,$4)', [id.batchB, today, '{}', '[]'], /permission denied/);
    await expectError("insert into public.member_status_events(user_id, event_type, source, reason_code, program_date, member_name_snapshot) values ($1,'eliminated','manual','manual',$2,'x')", [id.mB, today], /permission denied/);
    await become(id.master);
    assert.equal((await rows('select distinct user_id from public.member_status_events')).length, 2);
    await expectError('select public.auto_elimination_configure($1, true, $2, 3, $3)', [id.batchA, today, id.master], /permission denied/);
    await expectError('select public.member_set_active($1, true, $2, null, $3, null)', [id.tas, id.master, '{}'], /permission denied/);
    await become(null);
  });
});

// ---------------------------------------------------------------------------------------------------
// Per-batch configuration: threshold, effective date, stop / re-enable (each batch independent)
// ---------------------------------------------------------------------------------------------------

const A_MEMBERS = ['zero', 'tas', 'rev', 'old', 'listener'];
/** Both batches: each morning every batch's run (its own configuration), then the day's work of every active member. */
async function simulateAll(from: number, to: number, work: (key: string, day: number) => { tasmia: boolean; revision: boolean }) {
  const log: Record<string, Record<number, any>> = { batchA: {}, batchB: {} };
  for (let d = from; d <= to; d++) {
    await setToday(dateOf(d));
    for (const b of ['batchA', 'batchB']) log[b][d] = (await runJob(id[b])).res;
    for (const key of [...A_MEMBERS, ...B_MEMBERS]) {
      if (!(await active(key))) continue;
      const w = work(key, d);
      if (w.tasmia) await recite(key);
      if (w.revision) await reviewToday(key);
    }
  }
  return log;
}
const misses = (plan: Record<string, { tasmia?: number[]; revision?: number[] }>) => (key: string, d: number) => ({
  tasmia: !(plan[key]?.tasmia || []).includes(d),
  revision: !(plan[key]?.revision || []).includes(d),
});
const cfgRow = async (batchKey: string) =>
  one('select batch_id, enabled, effective_from::text, threshold, updated_by from public.auto_elimination_batch_config where batch_id=$1', [id[batchKey]]);
const version = async (batchKey: string) => Number((await one('select public.program_state_token($1) t', [id[batchKey]])).t.version);
const counts = async () => one("select (select count(*)::int from public.member_status_events) events, (select count(*)::int from public.auto_elimination_checks) checks, (select count(*)::int from public.profiles where role='member' and not active) inactive");
const check = (key: string, day: number) =>
  one('select tasmia_debt, tasmia_allowance, tasmia_new, revision_new, threshold, outcome, epoch_key from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id[key], dateOf(day)]);

test('per batch: A threshold 3 from day 1, B threshold 5 from day 3 — 3 non-consecutive misses eliminate in A, not in B; 5 eliminate in B; B\'s old debt is allowed', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await enable(dateOf(3), 'batchB', 5);
    const log = await simulateAll(1, 12, misses({ tas: { tasmia: [1, 3, 5] }, b1: { tasmia: [3, 5, 7, 9, 11] }, b2: { tasmia: [1, 2] } }));
    assert.equal(log.batchB[1].status, 'skipped', 'B not yet effective on day 1');
    assert.equal(log.batchB[3].status, 'ok', 'B evaluated from its own date');
    assert.equal(await active('tas'), false, 'A: 3 new misses (days 1, 3, 5) → eliminated');
    assert.equal((await one("select program_date::text d from public.member_status_events where user_id=$1", [id.tas])).d, dateOf(6));
    assert.deepEqual(await check('b1', 8).then((c) => [c.tasmia_new, c.outcome, c.threshold]), [3, 'ok', 5], 'B: 3 new misses with threshold 5 → not eliminated');
    assert.deepEqual(await check('b1', 11).then((c) => [c.tasmia_new, c.outcome]), [4, 'ok']);
    assert.equal(await active('b1'), false, 'B: the 5th new miss (non-consecutive) → eliminated');
    const ev = await one("select program_date::text d, reason_code, reason_text, details from public.member_status_events where user_id=$1", [id.b1]);
    assert.deepEqual([ev.d, ev.reason_code, ev.details.threshold], [dateOf(12), 'tasmia_misses', 5]);
    assert.match(ev.reason_text, /5 أيام تسميع فائتة جديدة .*\(الحد 5 أيام\)/);
    assert.equal(await active('b2'), true, 'B: 2 misses before B\'s effective date are old debt');
    assert.deepEqual(await check('b2', 12).then((c) => [c.tasmia_debt, c.tasmia_allowance, c.tasmia_new]), [2, 2, 0]);
    assert.equal((await one('select threshold from public.auto_elimination_checks where user_id=$1 and program_date=$2', [id.zero, dateOf(4)])).threshold, 3, 'A decided with A\'s threshold');
  });
});

test('threshold 5: 3 Tasmi\'a + 2 revision misses do NOT add up; 5 Tasmi\'a alone and 5 revision alone each trigger', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchB', 5);
    await simulateAll(1, 6, misses({ b1: { tasmia: [1, 2, 3], revision: [4, 5] }, b2: { tasmia: [1, 2, 3, 4, 5] }, b3: { revision: [1, 2, 3, 4, 5] } }));
    assert.equal(await active('b1'), true);
    assert.deepEqual(await check('b1', 6).then((c) => [c.tasmia_new, c.revision_new, c.outcome]), [3, 2, 'ok']);
    assert.equal(await active('b2'), false);
    assert.equal(await active('b3'), false);
    const reasons = await rows("select user_id, reason_code from public.member_status_events where source='automatic' order by user_id");
    assert.deepEqual(reasons.map((r) => [r.user_id, r.reason_code]), [[id.b2, 'tasmia_misses'], [id.b3, 'revision_misses']]);
  });
});

test('catching up lowers the current NEW misses (threshold 5: 4 new → catch-up → 2 new, not eliminated)', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchB', 5);
    await simulateAll(1, 4, misses({ b1: { tasmia: [1, 2, 3, 4] } }));
    await setToday(dateOf(5));
    await runJob(id.batchB);
    assert.equal((await check('b1', 5)).tasmia_new, 4, 'one more miss would eliminate her');
    for (let k = 0; k < 3; k++) await recite('b1'); // days 1, 2, 3 caught up; days 4 and 5 still owed
    await setToday(dateOf(6));
    await runJob(id.batchB);
    assert.deepEqual(await check('b1', 6).then((c) => [c.tasmia_debt, c.tasmia_new, c.outcome]), [2, 2, 'ok']);
    assert.equal(await active('b1'), true);
  });
});

test('restoration starts a new baseline under the batch threshold (5): old misses never re-eliminate; 5 new ones do', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchB', 5);
    await simulateAll(1, 6, misses({ b2: { tasmia: [1, 2, 3, 4, 5] } }));
    assert.equal(await active('b2'), false);
    const token = (await one('select public.program_state_token($1) t', [id.batchB])).t;
    await db.query('select public.member_set_active($1, true, $2, null, $3, $4)', [id.b2, id.adminB, JSON.stringify({ tasmia_debt: 6, revision_debt: 0 }), token.version]);
    await simulateAll(7, 11, misses({ b2: { tasmia: [7, 8, 9, 10] } }));
    assert.equal(await active('b2'), true, '4 new misses after the restoration: below 5');
    assert.match((await check('b2', 11)).epoch_key, /\|restore\|/);
    await simulateAll(12, 13, misses({ b2: { tasmia: [12] } }));
    assert.equal(await active('b2'), false, 'the 5th new miss → second automatic elimination');
    assert.equal(await autoEvents('b2'), 2);
  });
});

test('threshold change: nothing is evaluated or written during the save; the next evaluation uses the new threshold (5 → 3 and 3 → 5)', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 5);
    await simulate(1, 4, misses({ tas: { tasmia: [1, 2, 3] } }));
    assert.equal((await check('tas', 4)).tasmia_new, 3);
    const before = await counts();
    await configure('batchA', { threshold: 3 });
    assert.deepEqual(await counts(), before, 'the save itself eliminates nobody and writes no check');
    assert.equal(await active('tas'), true);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold]), [true, D1, 3], 'date kept');
    assert.equal((await runJob()).items.length, 0, 'today is already checked: the new threshold waits for the next evaluation');
    await setToday(dateOf(5));
    await runJob();
    assert.equal(await active('tas'), false, 'next morning: 3 new misses ≥ 3');
    assert.equal((await one('select details from public.member_status_events where user_id=$1', [id.tas])).details.threshold, 3);
  });
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await simulate(1, 2, misses({ rev: { revision: [1, 2] } }));
    await setToday(dateOf(3));
    await runJob();
    assert.equal((await check('rev', 3)).revision_new, 2);
    await configure('batchA', { threshold: 5 });
    await simulate(3, 6, misses({ rev: { revision: [3] } }));
    assert.equal(await active('rev'), true, '3 new misses no longer reach the raised threshold');
    assert.deepEqual(await check('rev', 6).then((c) => [c.revision_new, c.threshold]), [3, 5]);
  });
});

test('changing one batch\'s configuration leaves every other batch untouched (row and program-state version)', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await enable(dateOf(2), 'batchB', 7);
    const bRow = await cfgRow('batchB');
    const bVersion = await version('batchB');
    const aVersion = await version('batchA');
    await configure('batchA', { threshold: 9 });
    await stop('batchA');
    await configure('batchA', { enabled: true, from: today, threshold: 4 });
    assert.deepEqual(await cfgRow('batchB'), bRow);
    assert.equal(await version('batchB'), bVersion, 'B\'s running evaluations are not disturbed');
    assert.ok((await version('batchA')) >= aVersion + 3, 'every change of A bumps A');
    const none = ((await configure("batchA", { threshold: 4 })).rows[0] as any).r;
    assert.equal(none.changed, false, 'an identical save changes nothing');
  });
});

test('only the master admin (through admin-actions) configures; batch admins and members cannot; RLS: each sees her batches only', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await enable(D1, 'batchB', 5);
    assert.equal((await rows('select 1 from public.auto_elimination_batch_config')).length, 2, 'master path: every batch configurable');
    await db.query("insert into public.auto_elimination_runs(id, program_date) values ($1, $2)", [uuid(990), today]);
    await db.query("insert into public.auto_elimination_run_batches(run_id, batch_id, status) values ($1,$2,'evaluated'), ($1,$3,'disabled')", [uuid(990), id.batchA, id.batchB]);
    for (const who of ['adminA', 'tas', 'master']) {
      await become(id[who]);
      await expectError('select public.auto_elimination_configure($1, false, null, null, $2)', [id.batchA, id[who]], /permission denied/);
      await expectError('update public.auto_elimination_batch_config set enabled=false', [], /permission denied/);
      await expectError("insert into public.auto_elimination_batch_config(batch_id) values ($1)", [id.batchB], /permission denied/);
      await expectError('delete from public.auto_elimination_batch_config', [], /permission denied/);
      await become(null);
    }
    await become(id.adminA);
    assert.deepEqual((await rows('select batch_id from public.auto_elimination_batch_config')).map((r) => r.batch_id), [id.batchA]);
    assert.deepEqual((await rows('select batch_id from public.auto_elimination_run_batches')).map((r) => r.batch_id), [id.batchA]);
    await become(id.tas);
    assert.deepEqual((await rows('select batch_id, threshold from public.auto_elimination_batch_config')), [{ batch_id: id.batchA, threshold: 3 }], 'a member reads her own batch (warnings)');
    assert.equal((await rows('select 1 from public.auto_elimination_run_batches')).length, 0);
    await become(id.master);
    assert.equal((await rows('select 1 from public.auto_elimination_batch_config')).length, 2);
    assert.equal((await rows('select 1 from public.auto_elimination_run_batches')).length, 2);
    await become(null);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.threshold]), [true, 3], 'unchanged by the refused attempts');
  });
});

test('no configuration = safely disabled: nothing evaluated, nobody eliminated', { skip }, async () => {
  await scratch(async () => {
    const log = await simulateAll(1, 7, misses({ tas: { tasmia: [1, 2, 3, 4, 5, 6] }, b2: { revision: [1, 2, 3, 4, 5, 6] } }));
    assert.equal(log.batchA[7].status, 'disabled');
    assert.equal(log.batchB[7].status, 'disabled');
    assert.deepEqual(await counts(), { events: 0, checks: 0, inactive: 0 });
  });
});

test('threshold validation: whole numbers 1..30 only (database too); enabling needs a date', { skip }, async () => {
  await scratch(async () => {
    for (const bad of [0, -1, 31, 100])
      await expectError('select public.auto_elimination_configure($1, null, null, $2, $3)', [id.batchA, bad, id.master], /من 1 إلى 30/);
    await expectError('select public.auto_elimination_configure($1, null, null, $2, $3)', [id.batchA, '2.5', id.master], /invalid input syntax/);
    await expectError('select public.auto_elimination_configure($1, null, null, $2, $3)', [id.batchA, 'خمسة', id.master], /invalid input syntax/);
    await configure('batchA', { threshold: 1 });
    await configure('batchA', { threshold: 30 });
    assert.equal((await cfgRow('batchA')).threshold, 30);
    await expectError('update public.auto_elimination_batch_config set threshold=31', [], /check/);
    await expectError('update public.auto_elimination_batch_config set enabled=true, effective_from=null', [], /enabled_needs_date|check/);
    await expectError('select public.auto_elimination_configure($1, true, null, null, $2)', [id.batchA, id.master], /اختاري تاريخ بدء/);
    await expectError('select public.auto_elimination_configure($1, true, $2, null, $3)', [uuid(4040), today, id.master], /الدفعة غير موجودة/);
  });
});

test('race: a configuration change (threshold 3 → 5) during the run → stale, nothing written; the retry uses 5', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => configure('batchA', { threshold: 5 }));
    assert.equal(res.status, 'stale');
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks where program_date=$1', [today])).n, 0);
    assert.equal(await active('tas'), true, 'not eliminated with the old threshold');
    const retry = await runJob();
    assert.equal(retry.res.status, 'ok');
    assert.equal(await active('tas'), true, '3 new misses < 5');
    assert.equal((await check('tas', 4)).threshold, 5);
  });
});

test('race: STOP pressed during an in-flight evaluation → stale, nothing written; the next evaluation skips the batch', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    const { res } = await runJob(id.batchA, () => stop());
    assert.equal(res.status, 'stale');
    assert.equal(await active('tas'), true);
    assert.equal(await active('rev'), true);
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks where program_date=$1', [today])).n, 0);
    assert.equal((await runJob()).res.status, 'disabled', 'retry: the batch is now stopped');
    assert.equal(await autoEvents('tas'), 0);
  });
});

test('race: the database itself re-checks the configuration the worker used (an old configuration is refused even with a fresh token)', { skip }, async () => {
  await scratch(async () => {
    await setupEliminationCandidate();
    const decided = await runJob(id.batchA, () => configure('batchA', { threshold: 4 }));
    assert.equal(decided.res.status, 'stale');
    const t = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    const forged = (await one('select public.auto_elimination_apply($1,$2,$3,$4,$5,$6,$7) r', [id.batchA, t.version, today, t.read_at, uuid(996), JSON.stringify(decided.used), JSON.stringify(decided.items)])).r;
    assert.deepEqual([forged.status, forged.reason], ['stale', 'config_changed']);
    await stop();
    const t2 = (await one('select public.program_state_token($1) t', [id.batchA])).t;
    const afterStop = (await one('select public.auto_elimination_apply($1,$2,$3,$4,$5,$6,$7) r', [id.batchA, t2.version, today, t2.read_at, uuid(995), JSON.stringify({ ...decided.used, threshold: 4 }), JSON.stringify(decided.items)])).r;
    assert.deepEqual([afterStop.status, afterStop.reason], ['stale', 'config_changed'], 'a stopped batch accepts no decision');
    assert.equal(await active('tas'), true);
  });
});

test('STOP: only that batch is disabled; date and threshold kept; nobody restored; history kept; the other batch keeps running', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await enable(D1, 'batchB', 4);
    await simulateAll(1, 4, misses({ tas: { tasmia: [1, 2, 3] } }));
    assert.equal(await active('tas'), false);
    const bRow = await cfgRow('batchB');
    const before = await counts();
    const history = await rows('select * from public.member_status_events order by id');
    await setToday(dateOf(4));
    const r = ((await stop()).rows[0] as any).r;
    assert.equal(r.changed, true);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold]), [false, D1, 3], 'only `enabled` changed');
    assert.deepEqual(await cfgRow('batchB'), bRow, 'B untouched');
    assert.deepEqual(await counts(), before, 'no restore, no deletion');
    assert.deepEqual(await rows('select * from public.member_status_events order by id'), history);
    assert.equal(await active('tas'), false, 'the eliminated member stays eliminated');
    // A threshold edit while stopped keeps the batch stopped.
    await configure('batchA', { threshold: 6 });
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold]), [false, D1, 6]);
    // Days 5..9: "rev" (A) misses 4 revision days, b2 (B) misses 4 Tasmi'a days.
    const log = await simulateAll(5, 9, misses({ rev: { revision: [5, 6, 7, 8] }, b2: { tasmia: [5, 6, 7, 8] } }));
    assert.equal(log.batchA[9].status, 'disabled');
    assert.equal(await active('rev'), true, 'A stopped: no evaluation, no elimination');
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks where batch_id=$1 and program_date>$2', [id.batchA, dateOf(4)])).n, 0);
    assert.equal(log.batchB[9].status, 'ok');
    assert.equal(await active('b2'), false, 'B still running with its own threshold (4)');
  });
});

test('re-enable: a new start date (today or later) is required; misses made while stopped never eliminate retroactively', { skip }, async () => {
  await scratch(async () => {
    await enable(D1, 'batchA', 3);
    await simulate(1, 2, () => ({ tasmia: true, revision: true }));
    await stop();
    // Stopped from day 2: "tas" misses days 2..6 (5 Tasmi'a days).
    await simulate(3, 6, misses({ tas: { tasmia: [3, 4, 5, 6] } }));
    await setToday(dateOf(7));
    await expectError('select public.auto_elimination_configure($1, true, null, null, $2)', [id.batchA, id.master], /اختاري تاريخ بدء/);
    await expectError('select public.auto_elimination_configure($1, true, $2, null, $3)', [id.batchA, D1, id.master], /تاريخ ماضٍ/);
    await expectError('select public.auto_elimination_configure($1, true, $2, null, $3)', [id.batchA, dateOf(6), id.master], /تاريخ ماضٍ/);
    await enable(dateOf(7));
    await runJob();
    assert.equal(await active('tas'), true, 'restart: the stopped interval is old debt');
    const c = await check('tas', 7);
    assert.deepEqual([c.tasmia_debt, c.tasmia_allowance, c.tasmia_new], [4, 4, 0]);
    assert.match(c.epoch_key, new RegExp(`\\|effective_date\\|${dateOf(7)}$`));
    // From the new start: 3 new misses → eliminated.
    await simulate(7, 10, misses({ tas: { tasmia: [7, 8, 9] } }));
    assert.equal(await active('tas'), false);
  });
});

// ---------------------------------------------------------------------------------------------------
// Settings correction: «تطبيق الإقصاء التلقائي» = date + threshold + enabled in ONE request; OFF = the
// batch's standard severe-delay monitoring (the admins' 3-day alert, notifications.ts), never an elimination
// ---------------------------------------------------------------------------------------------------

/** Exactly what the settings card's «تطبيق الإقصاء التلقائي» sends: one request with all three values. */
const applyRule = async (from: string, threshold: number, batchKey = 'batchA') =>
  ((await configure(batchKey, { enabled: true, from, threshold })).rows[0] as any).r;

/** The admins' alerts of batch A now (the same shared code as App.tsx / getBatchAdminAlerts). */
async function adminAlertsA() {
  const { members, delayById } = computeBatchDelays(await loadProgram(id.batchA), today);
  return buildBatchAdminAlerts({ id: id.batchA, name: 'أ' }, members, delayById).map((a) => ({
    member: a.memberId,
    issues: a.issues.map((i) => `${i.category}:${i.count}`).join('+'),
    key: a.key,
    eligible: a.eligibleForExclusion,
  }));
}

test('Apply (one request): saves the date and threshold AND enables a never-configured batch; updates a running rule in place; a new date starts a new baseline; a past new date is refused', { skip }, async () => {
  await scratch(async () => {
    await simulate(1, 2, () => ({ tasmia: true, revision: true })); // not configured: disabled runs
    await setToday(dateOf(3));
    const first = await applyRule(today, 5);
    assert.equal(first.changed, true);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold, c.updated_by]), [true, dateOf(3), 5, id.master], 'one request: enabled with its date and threshold');
    await simulate(3, 5, misses({ tas: { tasmia: [3, 4, 5] } }));
    await setToday(dateOf(6));
    // Updating the running rule: the saved (now past) start date stays valid, the threshold changes.
    const v = await version('batchA');
    assert.equal((await applyRule(dateOf(3), 4)).changed, true);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold]), [true, dateOf(3), 4]);
    assert.ok((await version('batchA')) > v, 'an update bumps the program state (in-flight decisions become stale)');
    await expectError('select public.auto_elimination_configure($1, true, $2, 4, $3)', [id.batchA, dateOf(5), id.master], /تاريخ ماضٍ/);
    // A new start date (today): a fresh baseline — the 3 misses before it are old debt.
    await applyRule(today, 4);
    assert.deepEqual(await cfgRow('batchA').then((c) => [c.enabled, c.effective_from, c.threshold]), [true, dateOf(6), 4]);
    await runJob();
    const c = await check('tas', 6);
    assert.deepEqual([c.tasmia_debt, c.tasmia_allowance, c.tasmia_new, c.threshold], [3, 3, 0, 4]);
    assert.match(c.epoch_key, new RegExp(`\\|effective_date\\|${dateOf(6)}$`));
    assert.equal(await active('tas'), true);
    assert.equal((await applyRule(today, 4)).changed, false, 'the same values again change nothing');
  });
});

test('OFF = the standard 3-day admin alert (Tasmi\'a OR self-revision), never an elimination; stopping keeps existing alerts; the custom threshold never changes the alert; repeated runs add nothing', { skip }, async () => {
  await scratch(async () => {
    assert.equal(SERIOUS_DEBT_THRESHOLD, 3);
    assert.equal(SEVERE_DELAY_THRESHOLD, 3);
    // Rule ON with a high threshold (10): 3 overdue days eliminate nobody but already alert the admins.
    await enable(D1, 'batchA', 10);
    await simulate(1, 3, misses({ tas: { tasmia: [1, 2, 3] }, rev: { revision: [1, 2, 3] }, old: { tasmia: [2, 3] } }));
    await setToday(dateOf(4));
    await runJob();
    const on = await adminAlertsA();
    assert.deepEqual(
      on.map((a) => [a.member, a.issues, a.eligible]).sort(),
      [[id.rev, 'revision:3', true], [id.tas, 'tasmia:3', true]].sort(),
      '3 Tasmi\'a days → alert; 3 self-revision days → alert; 2 days → none'
    );
    // STOP (the batch is disabled while members are already severely overdue): their alerts stay.
    await stop();
    assert.deepEqual(await adminAlertsA(), on, 'same members, same alert keys');
    // The scheduler keeps running every 15 minutes: disabled, writes nothing, the alerts keep their keys.
    const before = await counts();
    const states = async () => (await one('select count(*)::int n from public.notification_states')).n;
    const statesBefore = await states();
    for (let k = 0; k < 3; k++) assert.equal((await runJob()).res.status, 'disabled');
    assert.deepEqual(await counts(), before);
    assert.equal(await states(), statesBefore, 'no notification row is created by a run');
    assert.deepEqual(await adminAlertsA(), on, 'no duplicate: one alert per member, stable key');
    // The custom threshold (saved for reference while stopped) never moves the 3-day alert.
    for (const t of [1, 2, 30]) {
      await configure('batchA', { threshold: t });
      assert.deepEqual(await adminAlertsA(), on, `threshold ${t} saved: alerts unchanged`);
    }
    // More misses while OFF: the alerts follow the debt (a third member reaches 3), nobody is eliminated.
    await simulate(4, 6, misses({ tas: { tasmia: [4, 5, 6] }, rev: { revision: [4, 5, 6] }, old: { tasmia: [4, 5, 6] } }));
    await setToday(dateOf(7));
    const later = await adminAlertsA();
    assert.deepEqual(later.map((a) => a.member).sort(), [id.old, id.rev, id.tas].sort());
    for (const key of ['tas', 'rev', 'old']) assert.equal(await active(key), true, `${key}: not eliminated while OFF`);
    assert.equal(await autoEvents('tas') + await autoEvents('rev') + await autoEvents('old'), 0);
    assert.equal((await one('select count(*)::int n from public.auto_elimination_checks where batch_id=$1 and program_date>$2', [id.batchA, dateOf(4)])).n, 0, 'no evaluation while OFF');
  });
  await scratch(async () => {
    // Never configured at all (batch B): the same standard alert applies; A's rule (ON) changes nothing in B.
    await enable(D1, 'batchA', 3);
    await simulateAll(1, 3, misses({ b1: { tasmia: [1, 2, 3] }, b2: { revision: [2, 3] } }));
    await setToday(dateOf(4));
    await runJob(id.batchB);
    const { members, delayById } = computeBatchDelays(await loadProgram(id.batchB), today);
    const bAlerts = buildBatchAdminAlerts({ id: id.batchB, name: 'ب' }, members, delayById);
    assert.deepEqual(bAlerts.map((a) => [a.memberId, a.issues.map((i) => `${i.category}:${i.count}`).join('+')]), [[id.b1, 'tasmia:3']]);
    assert.equal(await active('b1'), true);
  });
});
