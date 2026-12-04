// The program plan (programPlan.ts): legacy reproduction, page mode, amounts, unit switches with no
// skipped / repeated content, revision trailing window and chunks with repetitions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_PLAN,
  buildProgramPlan,
  revisionChangeDay,
  type TrackSegment,
} from '../supabase/functions/_shared/logic/programPlan.ts';
import { END_SEQ, PROGRAM_START_SEQ, ayahOfSeq, pageStartSeq, quarterStartSeq, seqOfAyah } from '../supabase/functions/_shared/logic/quranPositions.ts';

const T = (from: number, unit: 'quarter' | 'page', quantity: number, start_seq: number | null = null): TrackSegment => ({
  track: 'tasmia', from_program_day: from, mode: 'sequential', unit, quantity, start_seq,
});
const R = (from: number, mode: 'trailing' | 'chunked', unit: 'quarter' | 'page', quantity: number, repetitions: number | null = null, start_seq: number | null = null): TrackSegment => ({
  track: 'revision', from_program_day: from, mode, unit, quantity, repetitions, start_seq,
});
const ref = (seq: number) => (seq === END_SEQ ? 'END' : `${ayahOfSeq(seq).surah}:${ayahOfSeq(seq).ayah}`);

/** Every plan must tile the Qur'an from its start: day d+1 starts where day d ended, until END. */
function assertContinuous(plan: ReturnType<typeof buildProgramPlan>) {
  let cursor = plan.cycleStartSeq;
  for (let d = 1; d <= plan.totalDays; d++) {
    const ob = plan.tasmia(d)!;
    assert.ok(ob, `day ${d} has an obligation`);
    assert.equal(ob.startSeq, cursor, `day ${d} starts where day ${d - 1} ended (no skip, no repeat)`);
    assert.ok(ob.endSeq > ob.startSeq);
    cursor = ob.endSeq;
  }
  assert.equal(cursor, END_SEQ, 'the plan reaches the end of the Qur\'an');
  assert.equal(plan.tasmia(plan.totalDays + 1), null);
}

test('legacy plan: day d = quarter d for all 240 days; revision = the last 8 quarters', () => {
  assert.equal(LEGACY_PLAN.totalDays, 240);
  assert.ok(LEGACY_PLAN.isLegacyTasmia);
  for (let d = 1; d <= 240; d++) {
    const t = LEGACY_PLAN.tasmia(d)!;
    assert.deepEqual([t.startSeq, t.endSeq], [quarterStartSeq(d), quarterStartSeq(d + 1)]);
    const r = LEGACY_PLAN.revision(d)!;
    assert.deepEqual([r.startSeq, r.endSeq], [quarterStartSeq(Math.max(1, d - 7)), quarterStartSeq(d + 1)], `revision day ${d}`);
  }
  assert.equal(LEGACY_PLAN.tasmia(241), null);
  assert.equal(LEGACY_PLAN.revision(241), null);
  assertContinuous(LEGACY_PLAN);
});

test('page mode: 1 page a day from al-Baqarah 1 (page 2) → 603 days; page 604 ends at END', () => {
  const p = buildProgramPlan([T(1, 'page', 1, PROGRAM_START_SEQ)]);
  assert.equal(p.totalDays, 603);
  assert.deepEqual([p.tasmia(1)!.startSeq, p.tasmia(1)!.endSeq], [pageStartSeq(2), pageStartSeq(3)]);
  assert.deepEqual([p.tasmia(603)!.startSeq, p.tasmia(603)!.endSeq], [pageStartSeq(604), END_SEQ]);
  assertContinuous(p);
});

test('page mode from page 1 (explicit start): 604 days, day 1 = al-Fatiha', () => {
  const p = buildProgramPlan([T(1, 'page', 1, 1)]);
  assert.equal(p.totalDays, 604);
  assert.deepEqual([p.tasmia(1)!.startSeq, p.tasmia(1)!.endSeq], [1, 8]);
  assertContinuous(p);
});

test('3 pages a day: pages 100–102 = [al-Nisa 135, al-Nisa 155); last day is shorter and ends at END', () => {
  const p = buildProgramPlan([T(1, 'page', 3, pageStartSeq(100))]);
  assert.deepEqual([ref(p.tasmia(1)!.startSeq), ref(p.tasmia(1)!.endSeq)], ['4:135', '4:155']);
  assert.equal(p.totalDays, Math.ceil((605 - 100) / 3));
  const last = p.tasmia(p.totalDays)!;
  assert.equal(last.endSeq, END_SEQ);
  assertContinuous(p);
});

test('multiple quarters a day: 3 quarters → 80 days', () => {
  const p = buildProgramPlan([T(1, 'quarter', 3, PROGRAM_START_SEQ)]);
  assert.equal(p.totalDays, 80);
  assert.deepEqual([p.tasmia(2)!.startSeq, p.tasmia(2)!.endSeq], [quarterStartSeq(4), quarterStartSeq(7)]);
  assertContinuous(p);
});

test('switch quarter → page mid-cycle (real data): the rest of page 144 first, then whole pages', () => {
  // Quarters up to day 57; from day 58: 1 page a day. Quarter 58 starts at al-Anʿam 127 (mid page 144).
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), T(58, 'page', 1)]);
  assert.deepEqual([p.tasmia(57)!.startSeq, p.tasmia(57)!.endSeq], [quarterStartSeq(57), quarterStartSeq(58)]);
  const d58 = p.tasmia(58)!;
  assert.deepEqual([ref(d58.startSeq), ref(d58.endSeq)], ['6:127', '6:132'], 'rest of page 144');
  assert.deepEqual([p.tasmia(59)!.startSeq, p.tasmia(59)!.endSeq], [pageStartSeq(145), pageStartSeq(146)]);
  assertContinuous(p);
});

test('switch page → quarter mid-cycle: the rest of quarter 58 (3 ayat, kept — never skipped), then whole quarters', () => {
  // Pages on days 58–59 (rest of 144, page 145); quarters again from day 60: the cursor is page 146 =
  // al-Anʿam 138, inside quarter 58 (which ends before al-Anʿam 141).
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), T(58, 'page', 1), T(60, 'quarter', 1)]);
  assert.deepEqual([p.tasmia(59)!.startSeq, p.tasmia(59)!.endSeq], [pageStartSeq(145), pageStartSeq(146)]);
  const d60 = p.tasmia(60)!;
  assert.deepEqual([ref(d60.startSeq), ref(d60.endSeq)], ['6:138', '6:141'], 'tiny leftover of quarter 58 preserved');
  assert.deepEqual([p.tasmia(61)!.startSeq, p.tasmia(61)!.endSeq], [quarterStartSeq(59), quarterStartSeq(60)]);
  assertContinuous(p);
});

test('amount increase and decrease keep continuity; history of earlier days unchanged by later segments', () => {
  const base = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ)]);
  const changed = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), T(11, 'quarter', 4), T(21, 'quarter', 2), T(31, 'page', 2)]);
  for (let d = 1; d <= 10; d++) assert.deepEqual(changed.tasmia(d), base.tasmia(d), `day ${d} unchanged`);
  assert.deepEqual([changed.tasmia(11)!.startSeq, changed.tasmia(11)!.endSeq], [quarterStartSeq(11), quarterStartSeq(15)]);
  assert.deepEqual([changed.tasmia(21)!.startSeq, changed.tasmia(21)!.endSeq], [quarterStartSeq(51), quarterStartSeq(53)]);
  assertContinuous(changed);
});

test('a cancelled (replaced) pending segment is ignored', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), { ...T(5, 'page', 2), cancelled_at: '2026-12-04T10:00:00Z' }, T(5, 'page', 1)]);
  assert.equal(p.tasmiaSegments.length, 2);
  assert.equal(p.tasmia(5)!.quantity, 1);
});

test('revision chunked: 1 page × 3 repetitions — same page three program days, then the next page', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), R(1, 'chunked', 'page', 1, 3, pageStartSeq(2))]);
  const days = [1, 2, 3, 4, 5, 6, 7].map((d) => p.revision(d)!);
  assert.deepEqual(days.map((o) => o.chunkNo), [1, 1, 1, 2, 2, 2, 3]);
  assert.deepEqual(days.map((o) => o.repetitionNo), [1, 2, 3, 1, 2, 3, 1]);
  assert.deepEqual([days[0].startSeq, days[0].endSeq], [pageStartSeq(2), pageStartSeq(3)]);
  assert.equal(days[2].startSeq, days[0].startSeq);
  assert.deepEqual([days[3].startSeq, days[3].endSeq], [pageStartSeq(3), pageStartSeq(4)]);
});

test('revision chunked: 4 quarters × 2 repetitions; chunks advance by 4 quarters', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), R(1, 'chunked', 'quarter', 4, 2, PROGRAM_START_SEQ)]);
  assert.deepEqual([p.revision(1)!.startSeq, p.revision(1)!.endSeq], [quarterStartSeq(1), quarterStartSeq(5)]);
  assert.deepEqual([p.revision(2)!.startSeq, p.revision(2)!.repetitionNo], [quarterStartSeq(1), 2]);
  assert.deepEqual([p.revision(3)!.startSeq, p.revision(3)!.endSeq], [quarterStartSeq(5), quarterStartSeq(9)]);
});

test('revision chunked wraps to the cycle start after the end of the Qur\'an', () => {
  const p = buildProgramPlan([T(1, 'page', 1, PROGRAM_START_SEQ), R(1, 'chunked', 'page', 300, 1, PROGRAM_START_SEQ)]);
  assert.deepEqual([p.revision(1)!.startSeq, p.revision(1)!.endSeq], [pageStartSeq(2), pageStartSeq(302)]);
  assert.deepEqual([p.revision(2)!.startSeq, p.revision(2)!.endSeq], [pageStartSeq(302), pageStartSeq(602)]);
  assert.deepEqual([p.revision(3)!.startSeq, p.revision(3)!.endSeq], [pageStartSeq(602), END_SEQ]);
  assert.deepEqual([p.revision(4)!.startSeq, p.revision(4)!.endSeq], [pageStartSeq(2), pageStartSeq(302)], 'wrap');
});

test('revision trailing window follows page-mode Tasmi\'a (window = last 8 quarter boundaries before the page end)', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), T(58, 'page', 1)]);
  const r = p.revision(58)!;
  assert.equal(r.endSeq, seqOfAyah(6, 132));
  assert.equal(r.startSeq, quarterStartSeq(51), 'quarters 51..58 (58 partially) reviewed');
});

test('revision changes wait for the end of the running chunk (repetitions never cut short)', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), R(1, 'chunked', 'page', 1, 3, pageStartSeq(2))]);
  // Days 1..3 chunk 1, 4..6 chunk 2. Saving on day 4 (next day 5) → effective day 7.
  assert.equal(revisionChangeDay(p, 5), 7);
  assert.equal(revisionChangeDay(p, 7), 7);
  assert.equal(revisionChangeDay(LEGACY_PLAN, 5), 5, 'trailing: next program day');
  // The new chunked segment continues with the NEXT chunk (no repeat, no skip).
  const p2 = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), R(1, 'chunked', 'page', 1, 3, pageStartSeq(2)), R(7, 'chunked', 'page', 2, 2)]);
  assert.deepEqual([p2.revision(7)!.startSeq, p2.revision(7)!.endSeq], [pageStartSeq(4), pageStartSeq(6)]);
});

test('trailing → chunked: chunks start at the start of the previous day\'s window by default', () => {
  const p = buildProgramPlan([T(1, 'quarter', 1, PROGRAM_START_SEQ), R(1, 'trailing', 'quarter', 8), R(21, 'chunked', 'quarter', 2, 2)]);
  assert.equal(p.revision(21)!.startSeq, quarterStartSeq(13), 'day 20 window was quarters 13..20');
});

test('after Tasmi\'a completes, neither track has an obligation', () => {
  const p = buildProgramPlan([T(1, 'quarter', 120, PROGRAM_START_SEQ)]);
  assert.equal(p.totalDays, 2);
  assert.equal(p.tasmia(3), null);
  assert.equal(p.revision(3), null);
});
