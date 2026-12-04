// Daily-amount settings in the database (local PGlite on the Sisters production schema; synthetic data):
//   * TS ↔ SQL parity of the program plan (random mixed page/quarter settings, both revision modes) and
//     of the program calendar (rest days, pauses, «المراجعة البعيدة» days);
//   * settings segments: defaults reproduce today's behaviour, a change starts on the NEXT program day,
//     pending changes are replaced (history kept), started ones are immutable, from_program_day is
//     authoritative (a rest day added later moves only the displayed date — Correction 2);
//   * insert guards: server-computed ranges, legacy inserts, no future days, one row per program day,
//     chunk repetitions, mandatory checkpoint by position, peer-test coverage (TS ↔ SQL);
//   * RLS: who may read / write settings.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { addDays, programDate } from '../supabase/functions/_shared/logic/programDate.ts';
import { getActiveCycleDates } from '../supabase/functions/_shared/logic/calculations.ts';
import { buildProgramSettings, dateOfProgramDay } from '../supabase/functions/_shared/logic/programState.ts';
import { buildProgramPlan, type TrackSegment } from '../supabase/functions/_shared/logic/programPlan.ts';
import { PROGRAM_START_SEQ, pageStartSeq, quarterEndSeq, quarterStartSeq } from '../supabase/functions/_shared/logic/quranPositions.ts';
import { evaluateCandidate, missingRangeQuarters } from '../supabase/functions/_shared/peer-tests/eligibility.ts';
import { computeMemberDelayStatus } from '../supabase/functions/_shared/logic/memberDelayStatus.ts';
import { applyNewMigrations, createSchemaDb, SCHEMA_DUMP } from './harness.ts';

const skip = !fs.existsSync(SCHEMA_DUMP) && `schema dump not found (${SCHEMA_DUMP}); set SISTERS_SCHEMA_DUMP`;

let db: PGlite;
let TODAY: string;
const id: Record<string, string> = {};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0] as any;
const rows = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as any[];

async function scratch(fn: () => Promise<void>) {
  await db.query('begin');
  try {
    await fn();
  } finally {
    await db.query('rollback');
  }
}
async function fails(sql: string, p: unknown[] = [], check?: RegExp | string) {
  await db.query('savepoint f');
  let err: any = null;
  try {
    await db.query(sql, p);
  } catch (e) {
    err = e;
  }
  await db.query('rollback to savepoint f');
  assert.ok(err, `expected failure: ${sql}`);
  if (typeof check === 'string') assert.equal(err.code, check, err.message);
  else if (check) assert.match(err.message, check);
}
async function become(uid: string | null) {
  await db.query('reset role');
  if (!uid) return;
  await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
  await db.query('set local role authenticated');
}

/** Today is program day DAY of cycle A (no rest days yet). */
const DAY = 30;

before(async () => {
  if (skip) return;
  db = await createSchemaDb();
  TODAY = programDate();
  const people: [string, string, 'member' | 'admin', boolean][] = [
    ['master', 'المشرفة العامة', 'admin', true],
    ['adminA', 'مشرفة أ', 'admin', false],
    ['adminB', 'مشرفة ب', 'admin', false],
    ['m1', 'عائشة', 'member', false],
    ['m2', 'مريم', 'member', false],
    ['m3', 'خديجة', 'member', false],
    ['mB', 'سارة', 'member', false],
  ];
  let i = 1;
  for (const [key, name, role, master] of people) {
    id[key] = uuid(i++);
    await db.query('insert into auth.users(id, email) values ($1, $2)', [id[key], `${key}@t.local`]);
    await db.query('insert into public.profiles(id, full_name, phone, role, is_master_admin) values ($1,$2,$3,$4,$5)', [id[key], name, `0101000${i}`, role, master]);
  }
  id.batchA = uuid(101);
  id.batchB = uuid(102);
  id.cycleA = uuid(201);
  id.cycleB = uuid(202);
  await db.query("insert into public.batches(id, name) values ($1, 'أ'), ($2, 'ب')", [id.batchA, id.batchB]);
  await db.query('insert into public.cycles(id, batch_id, cycle_number, starts_on) values ($1,$2,1,$3), ($4,$5,1,$3)', [id.cycleA, id.batchA, addDays(TODAY, -(DAY - 1)), id.cycleB, id.batchB]);
  for (const [u, b, role] of [['adminA', 'batchA', 'admin'], ['adminB', 'batchB', 'admin'], ['m1', 'batchA', 'member'], ['m2', 'batchA', 'member'], ['m3', 'batchA', 'member'], ['mB', 'batchB', 'member']])
    await db.query('insert into public.batch_memberships(batch_id, user_id, membership_role, joined_at) values ($1,$2,$3,$4)', [id[b], id[u], role, `${addDays(TODAY, -40)}T09:00:00Z`]);
  await applyNewMigrations(db);
});
after(() => db?.close());

// ---------------------------------------------------------------------------------------------------
// Plan parity
// ---------------------------------------------------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Random settings history: TS derives every later segment's start, which is then stored in SQL. */
function randomSegments(seed: number): TrackSegment[] {
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const segs: TrackSegment[] = [];
  let from = 1;
  const startSeq = pick([PROGRAM_START_SEQ, 1, pageStartSeq(50), quarterStartSeq(30)]);
  for (let k = 0; k < 4; k++) {
    const unit = pick(['quarter', 'page'] as const);
    segs.push({ track: 'tasmia', from_program_day: from, mode: 'sequential', unit, quantity: 1 + Math.floor(r() * 4), start_seq: k === 0 ? startSeq : null });
    from += 3 + Math.floor(r() * 40);
  }
  from = 1;
  for (let k = 0; k < 4; k++) {
    const mode = k === 0 ? pick(['trailing', 'chunked'] as const) : pick(['trailing', 'chunked'] as const);
    const unit = pick(['quarter', 'page'] as const);
    segs.push({
      track: 'revision', from_program_day: from, mode, unit, quantity: 1 + Math.floor(r() * 9),
      repetitions: mode === 'chunked' ? 1 + Math.floor(r() * 4) : null,
      start_seq: mode === 'chunked' && k === 0 ? startSeq : null,
    });
    from += 2 + Math.floor(r() * 50);
  }
  // Freeze the derived starts (what the save RPC stores).
  const plan = buildProgramPlan(segs);
  return segs.map((s) => {
    if (s.start_seq != null || s.mode === 'trailing') return s;
    const ob = s.track === 'tasmia' ? plan.tasmia(s.from_program_day) : plan.revision(s.from_program_day);
    return { ...s, start_seq: ob?.startSeq ?? plan.cycleStartSeq };
  });
}

test('TS ↔ SQL plan parity: legacy defaults for every day 1..250 (both tracks)', { skip }, async () => {
  const plan = buildProgramPlan(null);
  const sql = await rows(`select d, (app_private.tasmia_obligation($1, d)).*, (app_private.revision_obligation($1, d)).start_seq as r_start, (app_private.revision_obligation($1, d)).end_seq as r_end from generate_series(1, 250) d`, [id.cycleA]);
  for (const r of sql) {
    const t = plan.tasmia(r.d);
    const v = plan.revision(r.d);
    assert.deepEqual([r.start_seq, r.end_seq], t ? [t.startSeq, t.endSeq] : [null, null], `tasmia day ${r.d}`);
    assert.deepEqual([r.r_start, r.r_end], v ? [v.startSeq, v.endSeq] : [null, null], `revision day ${r.d}`);
  }
});

test('TS ↔ SQL plan parity: 12 random mixed page/quarter histories, trailing and chunked revision, days 1..700', { skip }, async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const segs = randomSegments(seed);
    const plan = buildProgramPlan(segs);
    await scratch(async () => {
      await db.query('delete from public.program_track_segments where cycle_id = $1', [id.cycleA]);
      for (const s of segs)
        await db.query(
          'insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq) values ($1,$2,$3,$4,$5,$6,$7,$8)',
          [id.cycleA, s.track, s.from_program_day, s.mode, s.unit, s.quantity, s.repetitions ?? null, s.start_seq ?? null]
        );
      const sql = await rows(
        `select d, t.start_seq ts, t.end_seq te, r.start_seq rs, r.end_seq re, r.chunk_no, r.repetition_no
         from generate_series(1, 700) d
         cross join lateral app_private.tasmia_obligation($1, d) t
         cross join lateral app_private.revision_obligation($1, d) r`,
        [id.cycleA]
      );
      for (const r of sql) {
        const t = plan.tasmia(r.d);
        const v = plan.revision(r.d);
        assert.deepEqual([r.ts, r.te], t ? [t.startSeq, t.endSeq] : [null, null], `seed ${seed} tasmia day ${r.d}`);
        assert.deepEqual([r.rs, r.re, r.chunk_no, r.repetition_no], v ? [v.startSeq, v.endSeq, v.chunkNo, v.repetitionNo] : [null, null, null, null], `seed ${seed} revision day ${r.d}`);
      }
    });
  }
});

test('TS ↔ SQL calendar parity: rest days, past and open pauses, «المراجعة البعيدة» days (incl. on a rest day)', { skip }, async () => {
  await scratch(async () => {
    const start = addDays(TODAY, -(DAY - 1));
    const rest = [addDays(start, 3), addDays(start, 10), addDays(start, 40)];
    for (const d of rest) await db.query('insert into public.group_rest_days(cycle_id, rest_date) values ($1,$2)', [id.cycleA, d]);
    await db.query('insert into public.program_pauses(cycle_id, paused_on, resumed_on) values ($1,$2,$3), ($1,$4,null)', [id.cycleA, addDays(start, 5), addDays(start, 8), addDays(start, 45)]);
    const distant = [addDays(start, 12), addDays(start, 10), addDays(start, 50)];
    for (const d of distant)
      await db.query('insert into public.distant_review_assignments(cycle_id, batch_id, review_date, start_quarter, end_quarter) values ($1,$2,$3,1,9)', [id.cycleA, id.batchA, d]);
    const settings = buildProgramSettings({ id: id.cycleA, starts_on: start, cycle_number: 1 }, [
      { paused_on: addDays(start, 5), resumed_on: addDays(start, 8) },
      { paused_on: addDays(start, 45), resumed_on: null },
    ], distant);
    const restDays = rest.map((d) => ({ id: d, date: d, note: '', added_by_admin_id: '', created_at: '' }));
    for (let k = -2; k <= 60; k++) {
      const date = addDays(start, k);
      const ts = getActiveCycleDates(start, date, restDays, settings).length;
      const sql = (await one('select app_private.cycle_active_day_count($1, $2) n', [id.cycleA, date])).n;
      assert.equal(sql, ts, `program days up to ${date}`);
    }
    for (let day = 1; day <= 40; day++) {
      const sql = (await one('select app_private.cycle_date_of_program_day($1, $2)::text d', [id.cycleA, day])).d;
      assert.equal(sql, dateOfProgramDay(settings, restDays, day), `date of program day ${day}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------
// Settings segments
// ---------------------------------------------------------------------------------------------------

const save = (track: string, mode: string, unit: string, qty: number, reps: number | null = null, start: number | null = null, batch = id.batchA) =>
  one('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8) r', [batch, track, mode, unit, qty, reps, start, id.adminA]).then((x) => x.r);

test('migration defaults reproduce today: every existing cycle has legacy settings; a new cycle copies its batch\'s latest', { skip }, async () => {
  const segs = await rows('select track, from_program_day, mode, unit, quantity, repetitions, start_seq from public.program_track_segments where cycle_id = $1 order by track', [id.cycleA]);
  assert.deepEqual(segs, [
    { track: 'revision', from_program_day: 1, mode: 'trailing', unit: 'quarter', quantity: 8, repetitions: null, start_seq: null },
    { track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'quarter', quantity: 1, repetitions: null, start_seq: 8 },
  ]);
  await scratch(async () => {
    await save('tasmia', 'sequential', 'page', 2);
    await save('revision', 'chunked', 'page', 1, 3);
    const c = await one("insert into public.cycles(batch_id, cycle_number, starts_on, status) values ($1, 2, $2, 'archived') returning id", [id.batchA, TODAY]);
    const copied = await rows('select track, from_program_day, mode, unit, quantity, repetitions, start_seq from public.program_track_segments where cycle_id = $1 order by track', [c.id]);
    assert.deepEqual(copied, [
      { track: 'revision', from_program_day: 1, mode: 'chunked', unit: 'page', quantity: 1, repetitions: 3, start_seq: 8 },
      { track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'page', quantity: 2, repetitions: null, start_seq: 8 },
    ]);
  });
});

test('a change saved today starts on the NEXT program day; today is untouched; the start continues the cursor', { skip }, async () => {
  await scratch(async () => {
    const r = await save('tasmia', 'sequential', 'page', 1);
    assert.equal(r.from_program_day, DAY + 1);
    assert.equal(r.segment.start_seq, quarterEndSeq(DAY), 'continues where today\'s quarter ends');
    assert.equal(r.effective_date, addDays(TODAY, 1));
    const today = await one('select * from app_private.tasmia_obligation($1, $2)', [id.cycleA, DAY]);
    assert.deepEqual([today.start_seq, today.end_seq, today.unit], [quarterStartSeq(DAY), quarterEndSeq(DAY), 'quarter']);
  });
});

test('saving again before it starts replaces the pending change (the replaced one stays as cancelled history)', { skip }, async () => {
  await scratch(async () => {
    await save('tasmia', 'sequential', 'page', 1);
    await save('tasmia', 'sequential', 'page', 3);
    const all = await rows("select quantity, cancelled_at is not null as cancelled from public.program_track_segments where cycle_id=$1 and track='tasmia' and from_program_day=$2 order by created_at", [id.cycleA, DAY + 1]);
    assert.deepEqual(all.map((x) => [x.quantity, x.cancelled]).sort(), [[1, true], [3, false]]);
    const same = await save('tasmia', 'sequential', 'page', 3);
    assert.equal(same.cancelled, 1);
    const r = await save('tasmia', 'sequential', 'quarter', 1);
    assert.equal(r.unchanged, true, 'back to the running settings: nothing new is added');
    assert.equal((await one("select count(*)::int n from public.program_track_segments where cycle_id=$1 and track='tasmia' and cancelled_at is null", [id.cycleA])).n, 1);
  });
});

test('a started segment is immutable (cannot be cancelled or edited); a pending one can only be cancelled', { skip }, async () => {
  await scratch(async () => {
    const r = await save('tasmia', 'sequential', 'page', 1);
    await fails('update public.program_track_segments set quantity = 9 where id = $1', [r.segment.id], /لا تُعدَّل/);
    await fails("update public.program_track_segments set cancelled_at = now() where track='tasmia' and from_program_day = 1 and cycle_id = $1", [id.cycleA], /بدأ تطبيقه/);
    // Time passes: the cycle started one day earlier → day DAY+1 is today: the change has started.
    await db.query('update public.cycles set starts_on = starts_on - 1 where id = $1', [id.cycleA]);
    await fails('select public.program_track_settings_cancel($1, $2, $3)', [id.batchA, r.segment.id, id.adminA], /بدأ تطبيقه/);
  });
});

test('Correction 2: from_program_day is authoritative; a rest day added before it moves only the derived date', { skip }, async () => {
  await scratch(async () => {
    const r = await save('tasmia', 'sequential', 'page', 1);
    assert.equal(r.from_program_day, DAY + 1);
    assert.equal(r.effective_date, addDays(TODAY, 1));
    // Tomorrow becomes a rest day.
    await db.query('insert into public.group_rest_days(cycle_id, rest_date) values ($1, $2)', [id.cycleA, addDays(TODAY, 1)]);
    const seg = await one('select from_program_day, effective_from_date::text e from public.program_track_segments where id = $1', [r.segment.id]);
    assert.equal(seg.from_program_day, DAY + 1, 'still program day DAY+1');
    assert.equal(seg.e, addDays(TODAY, 1), 'the stored date is informational only (unchanged)');
    const derived = (await one('select app_private.cycle_date_of_program_day($1, $2)::text d', [id.cycleA, DAY + 1])).d;
    assert.equal(derived, addDays(TODAY, 2), 'the displayed date moves to the day after the rest day');
    const settings = buildProgramSettings({ id: id.cycleA, starts_on: addDays(TODAY, -(DAY - 1)), cycle_number: 1 }, [], []);
    const restDays = [{ id: 'r', date: addDays(TODAY, 1), note: '', added_by_admin_id: '', created_at: '' }];
    assert.equal(dateOfProgramDay(settings, restDays, DAY + 1), addDays(TODAY, 2), 'the app derives the same date');
    // The obligation content of day DAY+1 is still the first page segment's.
    const ob = await one('select * from app_private.tasmia_obligation($1, $2)', [id.cycleA, DAY + 1]);
    assert.equal(ob.unit, 'page');
  });
});

test('revision chunked: a change waits for the end of the running chunk; trailing→chunked starts at the current window', { skip }, async () => {
  await scratch(async () => {
    const first = await save('revision', 'chunked', 'page', 1, 3);
    assert.equal(first.from_program_day, DAY + 1);
    const winStart = (await one('select start_seq from app_private.revision_obligation($1, $2)', [id.cycleA, DAY])).start_seq;
    assert.equal(first.segment.start_seq, winStart, 'chunks start at the start of today\'s window');
    // Two program days later (cycle start moved back twice) the chunk is at repetition 2 of 3.
    await db.query('update public.cycles set starts_on = starts_on - 2 where id = $1', [id.cycleA]);
    const next = await save('revision', 'chunked', 'page', 2, 2);
    assert.equal(next.from_program_day, DAY + 4, 'after the chunk\'s third repetition (day DAY+3)');
    const tsPlan = buildProgramPlan(
      (await rows('select * from public.program_track_segments where cycle_id=$1 and cancelled_at is null', [id.cycleA])) as TrackSegment[]
    );
    const sql = await one('select * from app_private.revision_obligation($1, $2)', [id.cycleA, DAY + 4]);
    assert.equal(sql.start_seq, tsPlan.revision(DAY + 4)!.startSeq);
    assert.equal(sql.start_seq, (await one('select end_seq from app_private.revision_obligation($1, $2)', [id.cycleA, DAY + 3])).end_seq, 'the next chunk follows the previous one');
  });
});

test('settings: validation, start position only before the cycle starts, service role only', { skip }, async () => {
  await scratch(async () => {
    await fails('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8)', [id.batchA, 'tasmia', 'sequential', 'page', 0, null, null, id.adminA], /المقدار اليومي/);
    await fails('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8)', [id.batchA, 'revision', 'chunked', 'page', 1, null, null, id.adminA], /التكرار/);
    await fails('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8)', [id.batchA, 'tasmia', 'sequential', 'page', 1, null, 9, id.adminA], /بداية صفحة أو ربع/);
    await fails('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8)', [id.batchA, 'tasmia', 'sequential', 'page', 1, null, pageStartSeq(10), id.adminA], /قبل انطلاق الدورة/);
    // A cycle that has not started: day 1 may be configured with an explicit start (page 1).
    await db.query('update public.cycles set starts_on = $2 where id = $1', [id.cycleB, addDays(TODAY, 3)]);
    const r = await save('tasmia', 'sequential', 'page', 1, null, 1, id.batchB);
    assert.deepEqual([r.from_program_day, r.segment.start_seq], [1, 1]);
    await become(id.adminA);
    await fails('select public.program_track_settings_save($1,$2,$3,$4,$5,$6,$7,$8)', [id.batchA, 'tasmia', 'sequential', 'page', 1, null, null, id.adminA], '42501');
    await fails("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, start_seq) values ($1,'tasmia',50,'sequential','page',1,8)", [id.cycleA], '42501');
    await become(null);
  });
});

test('RLS: members read their active cycle\'s settings, batch admins their batches, nobody else', { skip }, async () => {
  await scratch(async () => {
    await become(id.m1);
    assert.equal((await rows('select cycle_id from public.program_track_segments')).every((r) => r.cycle_id === id.cycleA), true);
    assert.equal((await rows('select 1 from public.program_track_segments')).length, 2);
    await become(id.adminB);
    assert.deepEqual([...new Set((await rows('select cycle_id from public.program_track_segments')).map((r) => r.cycle_id))], [id.cycleB]);
    await become(id.master);
    assert.equal(new Set((await rows('select cycle_id from public.program_track_segments')).map((r) => r.cycle_id)).size, 2);
    await become(null);
  });
});

// ---------------------------------------------------------------------------------------------------
// Insert guards
// ---------------------------------------------------------------------------------------------------

const insTasmia = (user: string, day: number | null, quarter: number | null = null, extra: Record<string, unknown> = {}) =>
  one(
    `insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, quarter_number, listener_name_snapshot, start_seq, end_seq)
     values ($1,$2,$3,$4,$5,'x',$6,$7) returning program_day, quarter_number, start_seq, end_seq, unit, quantity`,
    [id.cycleA, user, user === id.m2 ? id.m1 : id.m2, day, quarter, extra.start_seq ?? null, extra.end_seq ?? null]
  );
const insReview = (user: string, day: number) =>
  one(
    `insert into public.review_confirmations(cycle_id, user_id, program_day, start_quarter, end_quarter) values ($1,$2,$3,1,1)
     returning program_day, start_seq, end_seq, start_quarter, end_quarter, mode, chunk_no, repetition_no, repetitions`,
    [id.cycleA, user, day]
  );

test('Tasmi\'a guard: the database computes the range; browser-sent ranges are ignored; legacy inserts still work', { skip }, async () => {
  await scratch(async () => {
    const r = await insTasmia(id.m1, 5, null, { start_seq: 1, end_seq: 6237 });
    assert.deepEqual([r.program_day, r.quarter_number, r.start_seq, r.end_seq, r.unit, r.quantity], [5, 5, quarterStartSeq(5), quarterEndSeq(5), 'quarter', 1]);
    const legacy = await insTasmia(id.m1, null, 6);
    assert.deepEqual([legacy.program_day, legacy.quarter_number, legacy.start_seq], [6, 6, quarterStartSeq(6)]);
    await fails("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [id.cycleA, id.m1, id.m2, 5], '23505');
    await fails("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, quarter_number, listener_name_snapshot) values ($1,$2,$3,5,'x')", [id.cycleA, id.m1, id.m2], '23505');
    await fails("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [id.cycleA, id.m1, id.m2, DAY + 1], /لم يحن بعد/);
  });
});

test('Tasmi\'a guard in page mode: page obligations, quarter_number null, an old app is asked to refresh', { skip }, async () => {
  await scratch(async () => {
    // Settings history that made day DAY a page day: pages from day DAY-2.
    await db.query("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, start_seq) values ($1,'tasmia',$2,'sequential','page',2,$3)", [id.cycleA, DAY - 2, quarterEndSeq(DAY - 3)]);
    const plan = buildProgramPlan((await rows('select * from public.program_track_segments where cycle_id=$1', [id.cycleA])) as TrackSegment[]);
    const r = await insTasmia(id.m1, DAY);
    assert.deepEqual([r.start_seq, r.end_seq, r.unit, r.quantity, r.quarter_number], [plan.tasmia(DAY)!.startSeq, plan.tasmia(DAY)!.endSeq, 'page', 2, null]);
    await fails("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, quarter_number, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [id.cycleA, id.m2, id.m1, DAY - 1], /تحديث الصفحة/);
  });
});

test('Review guard: server range; one confirmation per program day; chunk repetitions; catch-up of different days allowed', { skip }, async () => {
  await scratch(async () => {
    const legacy = await insReview(id.m1, 12);
    assert.deepEqual([legacy.start_quarter, legacy.end_quarter, legacy.start_seq, legacy.end_seq, legacy.mode], [5, 12, quarterStartSeq(5), quarterEndSeq(12), 'trailing']);
    await fails('insert into public.review_confirmations(cycle_id, user_id, program_day, start_quarter, end_quarter) values ($1,$2,12,1,1)', [id.cycleA, id.m1], '23505');
    await fails('insert into public.review_confirmations(cycle_id, user_id, program_day, start_quarter, end_quarter) values ($1,$2,$3,1,1)', [id.cycleA, id.m1, DAY + 1], /لم يحن بعد/);

    await db.query("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq) values ($1,'revision',20,'chunked','page',1,3,$2)", [id.cycleA, pageStartSeq(2)]);
    // Days 20, 21, 22 = page 2 (repetitions 1..3), day 23 = page 3.
    const reps = [];
    for (const d of [20, 21, 22, 23]) reps.push(await insReview(id.m2, d)); // catch-up of four different days on one calendar day
    assert.deepEqual(reps.map((x) => [x.chunk_no, x.repetition_no, x.repetitions, x.start_seq]), [
      [1, 1, 3, pageStartSeq(2)], [1, 2, 3, pageStartSeq(2)], [1, 3, 3, pageStartSeq(2)], [2, 1, 3, pageStartSeq(3)],
    ]);
    assert.equal(reps[0].start_quarter, null, 'not whole quarters: legacy columns left empty');
    await fails('insert into public.review_confirmations(cycle_id, user_id, program_day, start_quarter, end_quarter) values ($1,$2,21,1,1)', [id.cycleA, id.m2], '23505');
  });
});

test('mandatory checkpoint by position: a page containing the range end is allowed; the next one is blocked', { skip }, async () => {
  await scratch(async () => {
    // Pages from day 1 from al-Baqarah 1: find the day whose page crosses the end of quarter 4.
    await db.query("delete from public.program_track_segments where cycle_id=$1 and track='tasmia'", [id.cycleA]);
    await db.query("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, start_seq) values ($1,'tasmia',1,'sequential','page',1,8)", [id.cycleA]);
    const plan = buildProgramPlan([{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'page', quantity: 1, start_seq: 8 }]);
    const RE = quarterEndSeq(4);
    let crossing = 1;
    while (!(plan.tasmia(crossing)!.startSeq < RE && plan.tasmia(crossing)!.endSeq >= RE)) crossing++;
    await db.query("insert into public.peer_tests(id, cycle_id, title, range_start, range_end, questions_count, lines_per_question, test_type, status) values ($1,$2,'اختبار',1,4,3,5,'mandatory','published')", [uuid(900), id.cycleA]);
    for (let d = 1; d <= crossing; d++) await insTasmia(id.m1, d); // includes the page that contains the range end
    await fails("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, program_day, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [id.cycleA, id.m1, id.m2, crossing + 1], /الاختبار الإلزامي/);

    // TS agrees: she is blocked, nothing past the range is owed, and she is an eligible candidate.
    const recitations = Array.from({ length: crossing }, (_, i) => ({ member_id: id.m1, program_day: i + 1 }));
    const delay = computeMemberDelayStatus({
      memberId: id.m1, quarterOfDay: DAY, activeCycleDates: [], recitations, revisions: [], todayDate: TODAY, plan,
      checkpoint: { tests: [{ id: uuid(900), test_type: 'mandatory', status: 'published', visible_from: null, visible_until: null, range_start: 1, range_end: 4 }], passedTestIds: new Set() },
    });
    assert.equal(delay.blockingMandatoryTest?.id, uuid(900));
    assert.equal(delay.missedQuartersCount, 0, 'days after the range are excused');
    const ranges = recitations.map((r) => [plan.tasmia(r.program_day)!.startSeq, plan.tasmia(r.program_day)!.endSeq] as [number, number]);
    const ev = evaluateCandidate({ test: { range_start: 1, range_end: 4 }, completedQuarters: ranges, hasPassed: false, delay, legacyQuarters: false });
    assert.equal(ev.is_eligible, true, ev.reasons.join(' | '));
    const sqlCovers = (await one('select app_private.tasmia_covers_quarters($1,$2,1,4) c', [id.cycleA, id.m1])).c;
    assert.equal(sqlCovers, true, 'database coverage agrees');
  });
});

test('peer-test coverage TS ↔ SQL on mixed quarter/page histories (holes, partial pages, legacy rows)', { skip }, async () => {
  const cases: { segs: TrackSegment[]; days: number[]; legacy: number[] }[] = [
    { segs: [{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'quarter', quantity: 1, start_seq: 8 }, { track: 'tasmia', from_program_day: 4, mode: 'sequential', unit: 'page', quantity: 1 }], days: [4, 5, 6, 7, 8], legacy: [1, 2, 3] },
    { segs: [{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'quarter', quantity: 1, start_seq: 8 }, { track: 'tasmia', from_program_day: 4, mode: 'sequential', unit: 'page', quantity: 1 }], days: [4, 6, 7, 8], legacy: [1, 2, 3] },
    { segs: [{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'page', quantity: 2, start_seq: 8 }], days: [1, 2, 3, 4], legacy: [] },
    { segs: [{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'page', quantity: 2, start_seq: 8 }], days: [1, 3, 4], legacy: [] },
  ];
  for (const [k, c] of cases.entries()) {
    const segs = buildProgramPlan(c.segs);
    const frozen = c.segs.map((s) => (s.start_seq != null ? s : { ...s, start_seq: segs.tasmia(s.from_program_day)!.startSeq }));
    await scratch(async () => {
      await db.query("delete from public.program_track_segments where cycle_id=$1 and track='tasmia'", [id.cycleA]);
      for (const s of frozen)
        await db.query("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, start_seq) values ($1,'tasmia',$2,'sequential',$3,$4,$5)", [id.cycleA, s.from_program_day, s.unit, s.quantity, s.start_seq]);
      // Legacy rows of quarters 1..3 (written before the migration: no range stored).
      for (const q of c.legacy)
        await db.query("insert into public.tasmia_submissions(cycle_id, user_id, listener_id, quarter_number, listener_name_snapshot) values ($1,$2,$3,$4,'x')", [id.cycleA, id.m3, id.m2, q]);
      await db.query('update public.tasmia_submissions set program_day = null, start_seq = null, end_seq = null, unit = null, quantity = null where user_id = $1', [id.m3]);
      for (const d of c.days) await insTasmia(id.m3, d);
      const rowsT = await rows('select quarter_number, start_seq, end_seq from public.tasmia_submissions where user_id = $1', [id.m3]);
      const ranges = rowsT.map((r) => (r.start_seq != null ? [r.start_seq, r.end_seq] : [quarterStartSeq(r.quarter_number), quarterEndSeq(r.quarter_number)]) as [number, number]);
      for (const [rs, re] of [[1, 1], [1, 3], [1, 4], [2, 5], [4, 6]]) {
        const ts = missingRangeQuarters({ range_start: rs, range_end: re }, ranges).length === 0;
        const sql = (await one('select app_private.tasmia_covers_quarters($1,$2,$3,$4) c', [id.cycleA, id.m3, rs, re])).c;
        assert.equal(sql, ts, `case ${k}: quarters ${rs}..${re}`);
      }
    });
  }
});

test('same-day «المراجعة البعيدة» in page mode: the cancelled program day\'s rows move to the archive with their range', { skip }, async () => {
  await scratch(async () => {
    await db.query("insert into public.program_track_segments(cycle_id, track, from_program_day, mode, unit, quantity, start_seq) values ($1,'tasmia',$2,'sequential','page',1,$3)", [id.cycleA, DAY - 1, quarterEndSeq(DAY - 2)]);
    const t = await insTasmia(id.m1, DAY);
    await insReview(id.m1, DAY);
    const r = await one('select public.distant_review_create_today($1,$2,1,9,null,$3,$4) r', [id.batchA, TODAY, DAY, id.adminA]);
    assert.deepEqual([r.r.voided_tasmia, r.r.voided_reviews], [1, 1]);
    const v = await one("select program_day, start_seq, end_seq, unit from public.voided_daily_records where kind='tasmia' and user_id=$1", [id.m1]);
    assert.deepEqual([v.program_day, v.start_seq, v.end_seq, v.unit], [DAY, t.start_seq, t.end_seq, 'page']);
    await fails('select public.distant_review_create_today($1,$2,1,9,null,$3,$4)', [id.batchB, TODAY, 7, id.adminB], /تغيّر يوم البرنامج/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Members directory: what api.getMemberDirectory reads (memberships + embedded profiles and batches)
// ---------------------------------------------------------------------------------------------------

test('directory RLS: master sees every batch; a batch admin only hers (even when asking for others); anon nothing', { skip }, async () => {
  const directory = `select m.user_id, m.batch_id, b.name, p.full_name
    from public.batch_memberships m
    join public.batches b on b.id = m.batch_id
    join public.profiles p on p.id = m.user_id
    where m.membership_role = 'member' and b.archived_at is null`;
  await scratch(async () => {
    await become(id.master);
    assert.deepEqual(new Set((await rows(directory)).map((r) => r.batch_id)), new Set([id.batchA, id.batchB]));
    await become(id.adminA);
    const a = await rows(directory);
    assert.ok(a.length > 0 && a.every((r) => r.batch_id === id.batchA), 'batch A admin: batch A only');
    assert.equal((await rows(`${directory} and m.batch_id = $1`, [id.batchB])).length, 0, 'filtering for batch B returns nothing (RLS, not the UI)');
    assert.equal((await rows('select 1 from public.profiles where id = $1', [id.mB])).length, 0, 'batch B member profile hidden');
    await become(id.adminB);
    assert.deepEqual([...new Set((await rows(directory)).map((r) => r.batch_id))], [id.batchB]);
    await become(null);
  });
  await db.query('begin');
  try {
    await db.query("select set_config('request.jwt.claims', '', true)");
    await db.query('set local role anon');
    await assert.rejects(db.query(directory), /permission denied/);
  } finally {
    await db.query('rollback');
  }
});
