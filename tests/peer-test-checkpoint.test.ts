// Mandatory peer-test checkpoint vs overdue Tasmi'a (pure; no network). Regression for the deadlock: a
// member who finished a live mandatory test's range is stopped by the database from reciting the
// quarters after it; those quarters were then counted as her overdue Tasmi'a, so at 3 she became
// «مؤهلة للإقصاء», got serious warnings/alerts, and the candidate rule refused her for the very test
// that would let her continue. One shared rule (mandatoryCheckpoint.ts) now feeds every consumer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluateCandidate, nextTasmiaQuarter } from '../supabase/functions/_shared/peer-tests/eligibility.ts';
import { computeMemberDelayStatus } from '../supabase/functions/_shared/logic/memberDelayStatus.ts';
import { computeMembersDelays } from '../supabase/functions/_shared/logic/batchDelays.ts';
import {
  applyMandatoryCheckpoint,
  isBlockedByMandatoryTest,
  memberCheckpoint,
  type BatchCheckpointData,
  type CheckpointTest,
} from '../supabase/functions/_shared/logic/mandatoryCheckpoint.ts';
import { buildBatchAdminAlerts, buildMemberNotifications } from '../supabase/functions/_shared/logic/notifications.ts';
import { calculateMemberRequiredQuarter } from '../supabase/functions/_shared/logic/calculations.ts';

const source = (f: string) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

// The scenario of the report: a live mandatory test on quarters 1 → 4 (inclusive), whole range required.
const T: CheckpointTest = {
  id: 't1', test_type: 'mandatory', status: 'published', visible_from: null, visible_until: null, range_start: 1, range_end: 4,
};

/** Member 'm' on program `day` (one quarter a day, every review done) who recited `done`. */
function member(done: number[], day: number, opts: { test?: Partial<CheckpointTest> | null; passed?: boolean; now?: Date } = {}) {
  const dates = range(1, day).map((d) => `2026-10-${String(d).padStart(2, '0')}`);
  const tests = opts.test === null ? [] : [{ ...T, ...(opts.test || {}) }];
  const data: BatchCheckpointData = {
    tests,
    passedAttempts: opts.passed ? [{ test_id: 't1', candidate_id: 'm' }] : [],
    now: opts.now,
  };
  const recitations = done.map((q) => ({ member_id: 'm', quarter_number: q }));
  const delay = computeMemberDelayStatus({
    memberId: 'm', quarterOfDay: day, activeCycleDates: dates, recitations,
    revisions: dates.map((date) => ({ member_id: 'm', date })), todayDate: dates[day - 1],
    checkpoint: memberCheckpoint(data, 'm'),
  });
  const evaluation = evaluateCandidate({ test: tests[0] || T, completedQuarters: new Set(done), hasPassed: !!opts.passed, delay });
  return { delay, evaluation, data, dates, recitations, day };
}
type M = ReturnType<typeof member>;

const memberNotes = (m: M) =>
  buildMemberNotifications({
    batchId: 'b', today: m.dates[m.day - 1], isActive: true, hasStarted: true, isCompleted: false, isRestDay: false,
    tasmia: { pastMissedCount: m.delay.missedQuartersCount, requiredQuarter: m.delay.requiredQuarter },
    revision: { pastMissedDates: [] },
    distant: { overdue: [], todayAssignment: null, hasCompletedToday: false },
  }).filter((n) => n.kind === 'tasmia-overdue');
const adminAlerts = (m: M) => buildBatchAdminAlerts({ id: 'b', name: 'دفعة' }, [{ id: 'm', name: 'عضوة', phone: '0' }], new Map([['m', m.delay]]));

test('reproduction: WITHOUT the checkpoint (old behaviour) the finished member is refused, «مؤهلة للإقصاء» and alerted', () => {
  const old = member(range(1, 4), 10, { test: null });
  assert.deepEqual(old.delay.missedQuarters, [5, 6, 7, 8, 9]);
  assert.equal(old.delay.isSeverelyBehind, true);
  assert.deepEqual(
    evaluateCandidate({ test: T, completedQuarters: new Set(range(1, 4)), hasPassed: false, delay: old.delay }).reasons,
    ['مؤهلة للإقصاء بسبب تأخر التسميع (5 أرباع فائتة)']
  );
});

test('A. range 1→4 completed, test not passed, program day 9–10 and long after: eligible, nothing overdue', () => {
  for (const day of [5, 6, 9, 10, 15, 31]) {
    const m = member(range(1, 4), day);
    assert.equal(nextTasmiaQuarter(m.delay, day), 5, `day ${day}`);
    assert.equal(m.delay.blockingMandatoryTest?.id, 't1', `day ${day}: blocked by the test`);
    assert.deepEqual(m.delay.checkpointExcusedQuarters, range(5, day - 1), `day ${day}: excused quarters`);
    assert.equal(m.delay.missedQuartersCount, 0, `day ${day}`);
    assert.equal(m.delay.isBehind, false);
    assert.equal(m.delay.isSeverelyBehindRecitation, false);
    assert.equal(m.delay.isSeverelyBehind, false, `day ${day}: not «مؤهلة للإقصاء» (L)`);
    assert.equal(m.evaluation.is_eligible, true, `day ${day}: ${m.evaluation.reasons}`);
    assert.deepEqual(m.evaluation.reasons, []);
    assert.equal(m.evaluation.is_eliminable, false);
    assert.deepEqual(memberNotes(m), [], `day ${day}: no member overdue warning (J)`);
    assert.deepEqual(adminAlerts(m), [], `day ${day}: no admin serious alert (K)`);
  }
  // her real revision debt is untouched by the checkpoint
  const dates = range(1, 10).map((d) => `2026-10-${String(d).padStart(2, '0')}`);
  const withRevisionDebt = computeMemberDelayStatus({
    memberId: 'm', quarterOfDay: 10, activeCycleDates: dates, recitations: range(1, 4).map((q) => ({ member_id: 'm', quarter_number: q })),
    revisions: dates.slice(4).map((date) => ({ member_id: 'm', date })), todayDate: dates[9], checkpoint: memberCheckpoint({ tests: [T], passedAttempts: [] }, 'm'),
  });
  assert.equal(withRevisionDebt.missedRevisionDaysCount, 4);
  assert.equal(withRevisionDebt.isSeverelyBehindRevision, true);
  assert.equal(withRevisionDebt.missedQuartersCount, 0);
});

test('B. one quarter missing INSIDE the range: not blocked (she may recite it), real delay fully counted, range reason', () => {
  const m = member([1, 2, 4], 10);
  assert.equal(nextTasmiaQuarter(m.delay, 10), 3);
  assert.equal(m.delay.blockingMandatoryTest, null);
  assert.deepEqual(m.delay.checkpointExcusedQuarters, []);
  assert.deepEqual(m.delay.missedQuarters, [3, 5, 6, 7, 8, 9]);
  assert.equal(m.delay.isSeverelyBehind, true);
  assert.equal(m.evaluation.is_eligible, false);
  assert.equal(m.evaluation.missing_quarters, 1);
  assert.deepEqual(m.evaluation.reasons, [
    'لم تُتمّ تسميع جميع أرباع النطاق بعد (متبقٍ 1 من الأرباع 1 إلى 4)',
    'مؤهلة للإقصاء بسبب تأخر التسميع (6 أرباع فائتة)',
  ]);
  assert.equal(memberNotes(m).length, 1);
  assert.equal(adminAlerts(m).length, 1);
  // early, before 3 days of debt: only the range reason
  const early = member([1, 2, 4], 5);
  assert.deepEqual(early.evaluation.reasons, ['لم تُتمّ تسميع جميع أرباع النطاق بعد (متبقٍ 1 من الأرباع 1 إلى 4)']);
  // she recites the missing quarter → blocked, and the quarters after the range stop counting
  const after = member([1, 2, 3, 4], 10);
  assert.equal(after.delay.blockingMandatoryTest?.id, 't1');
  assert.equal(after.evaluation.is_eligible, true);
});

test('B2. a member genuinely behind who has not reached the range end keeps her whole delay', () => {
  const m = member([1, 2], 10);
  assert.equal(m.delay.blockingMandatoryTest, null);
  assert.deepEqual(m.delay.missedQuarters, range(3, 9));
  assert.equal(m.delay.isSeverelyBehind, true);
});

test('C. several missing quarters: exact count in the reason, delay counted', () => {
  const m = member([1, 4], 10);
  assert.equal(m.evaluation.missing_quarters, 2);
  assert.match(m.evaluation.reasons[0], /متبقٍ 2 من الأرباع 1 إلى 4/);
  assert.equal(m.delay.missedQuartersCount, 7);
});

test('D. boundaries are inclusive: range_start and range_end are required; range_end may be recited, range_end+1 is stopped', () => {
  const t = { range_start: 3, range_end: 6 };
  // eligibility
  assert.equal(member(range(1, 5), 7, { test: t }).evaluation.missing_quarters, 1); // 6 missing
  assert.equal(member([1, 2, 4, 5, 6], 7, { test: t }).evaluation.missing_quarters, 1); // 3 missing
  assert.equal(member([1, 3, 4, 5, 6], 7, { test: t }).evaluation.missing_quarters, 0); // 2 is outside the range
  // checkpoint: next quarter 6 (= range_end) is allowed, 7 (= range_end + 1) is the first one stopped
  const test6 = { ...T, ...t };
  assert.equal(isBlockedByMandatoryTest({ test: test6, hasPassed: false, nextQuarter: 6 }), false);
  assert.equal(isBlockedByMandatoryTest({ test: test6, hasPassed: false, nextQuarter: 7 }), true);
  assert.equal(member(range(1, 5), 7, { test: t }).delay.blockingMandatoryTest, null);
  assert.equal(member(range(1, 6), 7, { test: t }).delay.blockingMandatoryTest?.id, 't1');
  // range end = today's quarter, caught up: blocked for tomorrow, nothing excused yet
  const today = member(range(1, 4), 4);
  assert.equal(today.delay.blockingMandatoryTest?.id, 't1');
  assert.deepEqual(today.delay.checkpointExcusedQuarters, []);
  assert.equal(today.evaluation.is_eligible, true);
});

test('E. after a pass the checkpoint is lifted: no block, later quarters are owed again, «سبق لها اجتياز»', () => {
  const m = member(range(1, 4), 10, { passed: true });
  assert.equal(m.delay.blockingMandatoryTest, null);
  assert.deepEqual(m.delay.missedQuarters, range(5, 9));
  assert.equal(m.evaluation.is_eligible, false);
  assert.equal(m.evaluation.reasons[0], 'سبق لها اجتياز هذا الاختبار');
  // another member's pass does not lift hers
  const data: BatchCheckpointData = { tests: [T], passedAttempts: [{ test_id: 't1', candidate_id: 'other' }] };
  assert.equal(memberCheckpoint(data, 'm')!.passedTestIds.size, 0);
});

test('F. a recommended test never blocks and never excuses quarters', () => {
  const m = member(range(1, 4), 10, { test: { test_type: 'recommended' } });
  assert.equal(m.delay.blockingMandatoryTest, null);
  assert.equal(m.delay.missedQuartersCount, 5);
  assert.equal(m.evaluation.is_eligible, false);
});

test('G. hidden, finished, draft, not-yet-visible or expired tests do not block or excuse', () => {
  const now = new Date('2026-10-10T12:00:00Z');
  for (const over of [
    { status: 'hidden' as const },
    { status: 'finished' as const },
    { status: 'draft' as const },
    { visible_from: '2026-10-11T00:00:00Z' },
    { visible_until: '2026-10-10T00:00:00Z' },
  ]) {
    const m = member(range(1, 4), 10, { test: over, now });
    assert.equal(m.delay.blockingMandatoryTest, null, JSON.stringify(over));
    assert.equal(m.delay.missedQuartersCount, 5, JSON.stringify(over));
  }
  // inside its window: it blocks
  const live = member(range(1, 4), 10, { test: { visible_from: '2026-10-09T00:00:00Z', visible_until: '2026-10-11T00:00:00Z' }, now });
  assert.equal(live.delay.blockingMandatoryTest?.id, 't1');
});

test('H/I. no audience or fresh-start baseline in Sisters: the checkpoint is per cycle and per member; a late joiner is treated the same', () => {
  const dates = range(1, 10).map((d) => `2026-10-${String(d).padStart(2, '0')}`);
  const delay = computeMemberDelayStatus({
    memberId: 'm', quarterOfDay: 10, activeCycleDates: dates, recitations: range(1, 4).map((q) => ({ member_id: 'm', quarter_number: q })),
    revisions: dates.slice(5).map((date) => ({ member_id: 'm', date })), todayDate: dates[9], joinedOnDate: dates[5],
    checkpoint: memberCheckpoint({ tests: [T], passedAttempts: [] }, 'm'),
  });
  assert.equal(delay.blockingMandatoryTest?.id, 't1');
  assert.equal(delay.missedQuartersCount, 0);
  assert.equal(delay.missedRevisionDaysCount, 0);
});

test('J/K/L. batch level (admin alerts, «مؤهلة للإقصاء»): only the member with a real delay is flagged', () => {
  const dates = range(1, 10).map((d) => `2026-10-${String(d).padStart(2, '0')}`);
  const members = [
    { id: 'done', name: 'أتمّت النطاق', phone: '1' },
    { id: 'hole', name: 'ينقصها ربع', phone: '2' },
    { id: 'passed', name: 'اجتازت', phone: '3' },
  ];
  const recitations = [
    ...range(1, 4).map((q) => ({ member_id: 'done', quarter_number: q })),
    ...[1, 2, 4].map((q) => ({ member_id: 'hole', quarter_number: q })),
    ...range(1, 9).map((q) => ({ member_id: 'passed', quarter_number: q })),
  ];
  const revisions = members.flatMap((m) => dates.map((date) => ({ member_id: m.id, date })));
  const cycleInfo = { quarter_of_day: 10 } as any;
  const delays = computeMembersDelays(members, cycleInfo, dates, recitations, revisions, dates[9], {
    tests: [T], passedAttempts: [{ test_id: 't1', candidate_id: 'passed' }],
  });
  assert.deepEqual(members.map((m) => delays.get(m.id)!.isSeverelyBehind), [false, true, false]);
  assert.deepEqual(buildBatchAdminAlerts({ id: 'b', name: 'دفعة' }, members, delays).map((a) => a.memberId), ['hole']);
});

test('the member dashboard derives the same numbers from the raw status (applyMandatoryCheckpoint)', () => {
  const raw = calculateMemberRequiredQuarter('m', 10, range(1, 4).map((q) => ({ member_id: 'm', quarter_number: q })));
  const gate = applyMandatoryCheckpoint(raw, 10, memberCheckpoint({ tests: [T], passedAttempts: [] }, 'm'));
  assert.equal(gate.blockingTest?.id, 't1');
  assert.deepEqual(gate.owedPastMissedQuarters, []);
  assert.deepEqual(gate.checkpointExcusedQuarters, raw.pastMissedQuarters);
});

test('every consumer goes through the one shared rule', () => {
  const batch = source('supabase/functions/_shared/logic/batchDelays.ts');
  assert.match(batch, /from\('peer_tests'\)/);
  assert.match(batch, /\.eq\('status', 'passed'\)/);
  assert.match(batch, /checkpoint: memberCheckpoint\(checkpoint, m\.id\)/);
  const fn = source('supabase/functions/peer-tests/index.ts');
  assert.match(fn, /computeBatchDelays\(program, programDate\(\)\)/);
  assert.match(fn, /isBlockedByMandatoryTest\(\{/);
  const member = source('src/components/MemberDashboard.tsx');
  assert.match(member, /applyMandatoryCheckpoint\(/);
  assert.match(member, /const isBlockedByPeerTest = Boolean\(cycleInfo\.has_started && checkpointGate\.blockingTest\)/);
  const admin = source('src/components/AdminDashboard.tsx');
  assert.match(admin, /checkpoint: memberCheckpoint\(checkpointData, m\.id\)/);
  assert.doesNotMatch(admin, /calculateMemberRequiredQuarter/);
  const app = source('src/App.tsx');
  assert.match(app, /computeMembersDelays\(members, cycleInfo, activeDates, recitations, revisions, today, \{/);
  // the database guard is the same condition (live mandatory test, quarter > range_end, no passed attempt)
  const sql = source('supabase/migrations/20261019120000_tasmia_listener_correction.sql');
  assert.match(sql, /t\.test_type = 'mandatory'[\s\S]*peer_test_is_live[\s\S]*new\.quarter_number > t\.range_end[\s\S]*a\.status = 'passed'/);
});
