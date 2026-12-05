// Automatic initial elimination: the pure rule (autoElimination.ts) — baseline selection, allowance,
// new misses, threshold per track, restoration snapshot. The database pipeline and races are covered by
// tests/auto-elimination-db.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  arabicDays,
  autoEliminationReason,
  buildEliminationItems,
  currentNewMisses,
  eliminationConfigState,
  evaluateMember,
  isValidThreshold,
  memberEpoch,
  nearAutoElimination,
} from '../supabase/functions/_shared/logic/autoElimination.ts';
import { buildMemberNotifications } from '../supabase/functions/_shared/logic/notifications.ts';
import { SEVERE_DELAY_THRESHOLD } from '../supabase/functions/_shared/logic/memberDelayStatus.ts';

const cycle = { id: 'c1', starts_on: '2026-11-01' };

test('baseline: the latest of rule start, cycle start, join date and last restoration', () => {
  assert.equal(memberEpoch({ effectiveFrom: '2026-12-05', cycle }).source, 'effective_date');
  assert.equal(memberEpoch({ effectiveFrom: '2026-10-01', cycle }).source, 'cycle');
  assert.equal(memberEpoch({ effectiveFrom: '2026-12-05', cycle, joinedOn: '2026-12-09' }).source, 'join');
  const restored = memberEpoch({
    effectiveFrom: '2026-12-05', cycle, joinedOn: '2026-12-09',
    lastRestore: { id: 'e1', program_date: '2026-12-09', details: { cycle_id: 'c1', tasmia_debt: 4, revision_debt: 1 } },
  });
  assert.deepEqual([restored.source, restored.startedOn, restored.snapshot], ['restore', '2026-12-09', { tasmia: 4, revision: 1 }]);
  const otherCycle = memberEpoch({ effectiveFrom: '2026-12-05', cycle, lastRestore: { id: 'e1', program_date: '2026-12-10', details: { cycle_id: 'old', tasmia_debt: 4, revision_debt: 1 } } });
  assert.equal(otherCycle.snapshot, null, 'a restoration snapshot of another cycle is not used');
  assert.notEqual(memberEpoch({ effectiveFrom: '2026-12-05', cycle }).key, memberEpoch({ effectiveFrom: '2026-12-05', cycle: { ...cycle, id: 'c2' } }).key);
});

test('the user\'s example: miss Mon, do Tue, miss Wed, do Thu, miss Fri → eliminated on Saturday', () => {
  const epoch = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  // Morning debts (oldest-first catch-up): Tue 1, Wed 1, Thu 2, Fri 2, Sat 3.
  let prev: any = null;
  const out: boolean[] = [];
  for (const debt of [0, 1, 1, 2, 2, 3]) {
    const ev = evaluateMember({ debt: { tasmia: debt, revision: 0 }, previous: prev, epoch, threshold: 3 });
    out.push(ev.eliminate);
    prev = { epoch_key: epoch.key, tasmia_allowance: ev.tasmiaAllowance, revision_allowance: ev.revisionAllowance };
  }
  assert.deepEqual(out, [false, false, false, false, false, true]);
});

test('allowance = lowest debt since the baseline; catching up cures misses; tracks are independent', () => {
  const epoch = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  const step = (prev: any, t: number, r: number) => evaluateMember({ debt: { tasmia: t, revision: r }, previous: prev, epoch, threshold: 3 });
  const a = step(null, 5, 1); // old debt at the first check
  assert.deepEqual([a.tasmiaAllowance, a.tasmiaNew, a.revisionAllowance, a.revisionNew], [5, 0, 1, 0]);
  const p = (e: any) => ({ epoch_key: epoch.key, tasmia_allowance: e.tasmiaAllowance, revision_allowance: e.revisionAllowance });
  const b = step(p(a), 7, 3);
  assert.deepEqual([b.tasmiaNew, b.revisionNew, b.eliminate], [2, 2, false]);
  const c = step(p(b), 6, 4);
  assert.deepEqual([c.revisionNew, c.reasonCode, c.eliminate], [3, 'revision_misses', true]);
  const d = step(p(b), 8, 4);
  assert.equal(d.reasonCode, 'both');
  const cured = step(p(b), 5, 1);
  assert.deepEqual([cured.tasmiaNew, cured.revisionNew], [0, 0]);
});

test('restoration snapshot: misses after the restoration count, the old ones never do', () => {
  const epoch = memberEpoch({
    effectiveFrom: '2026-12-05', cycle,
    lastRestore: { id: 'r', program_date: '2026-12-10', details: { cycle_id: 'c1', tasmia_debt: 9, revision_debt: 0 } },
  });
  const old = { epoch_key: 'c1|effective_date|2026-12-05', tasmia_allowance: 0, revision_allowance: 0 };
  const ev = evaluateMember({ debt: { tasmia: 10, revision: 0 }, previous: old, epoch, threshold: 3 });
  assert.deepEqual([ev.tasmiaAllowance, ev.tasmiaNew, ev.eliminate], [9, 1, false]);
});

test('items: nothing when disabled or before the effective date; already-checked members skipped', () => {
  const delay = { missedQuartersCount: 3, missedRevisionDaysCount: 0, missedQuarters: [1, 2, 3], missedRevisionDates: [] } as any;
  const base = {
    today: '2026-12-08', cycle, members: [{ id: 'm1' }, { id: 'm2' }], delays: new Map([['m1', delay], ['m2', delay]]),
    previousByUser: new Map(), restoreByUser: new Map(), checkedToday: new Set(['m2']),
    joinedOn: () => undefined, dateLabel: (d: string) => d,
  };
  assert.equal(buildEliminationItems({ ...base, config: { enabled: false, effective_from: '2026-12-05', threshold: 3 } }).length, 0);
  assert.equal(buildEliminationItems({ ...base, config: { enabled: true, effective_from: '2026-12-09', threshold: 3 } }).length, 0);
  const items = buildEliminationItems({ ...base, config: { enabled: true, effective_from: '2026-12-05', threshold: 3 } });
  assert.deepEqual(items.map((i) => [i.user_id, i.eliminate, i.tasmia_allowance]), [['m1', false, 3]], 'first check: existing debt becomes the allowance');
});

test('currentNewMisses: the dashboards\' live counter toward the rule', () => {
  assert.equal(currentNewMisses({ missedQuartersCount: 4, missedRevisionDaysCount: 0 }, null), null);
  assert.deepEqual(currentNewMisses({ missedQuartersCount: 4, missedRevisionDaysCount: 1 }, { tasmia_allowance: 2, revision_allowance: 3 }), { tasmia: 2, revision: 0 });
});

// ---------------------------------------------------------------------------------------------------
// Per-batch configuration and configurable threshold
// ---------------------------------------------------------------------------------------------------

test('threshold validation: whole numbers 1..30 only', () => {
  for (const ok of [1, 2, 5, 30]) assert.equal(isValidThreshold(ok), true, String(ok));
  for (const bad of [0, -1, 31, 2.5, NaN, Infinity, '5', '', null, undefined, {}]) assert.equal(isValidThreshold(bad), false, String(bad));
});

test('configuration state of a batch: missing / stopped / not yet effective / malformed / active', () => {
  const today = '2026-12-08';
  assert.equal(eliminationConfigState(null, today), 'disabled', 'no configuration = disabled');
  assert.equal(eliminationConfigState({ enabled: false, effective_from: '2026-12-01', threshold: 5 }, today), 'disabled', 'stopped (date and threshold kept)');
  assert.equal(eliminationConfigState({ enabled: true, effective_from: '2026-12-09', threshold: 5 }, today), 'not_yet_effective');
  assert.equal(eliminationConfigState({ enabled: true, effective_from: null, threshold: 5 }, today), 'invalid');
  assert.equal(eliminationConfigState({ enabled: true, effective_from: '2026-12-01', threshold: 0 }, today), 'invalid');
  assert.equal(eliminationConfigState({ enabled: true, effective_from: '2026-12-01', threshold: 2.5 }, today), 'invalid');
  assert.equal(eliminationConfigState({ enabled: true, effective_from: '2026-12-08', threshold: 5 }, today), 'active');
});

test('threshold 5, the user\'s example: miss, do, miss, miss, do, miss, do, miss → eliminated once 5 NEW misses are outstanding', () => {
  const epoch = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  const pattern = ['miss', 'do', 'miss', 'miss', 'do', 'miss', 'do', 'miss'];
  let debt = 0;
  let prev: any = null;
  const eliminatedOnMorning: number[] = [];
  for (let day = 0; day <= pattern.length; day++) {
    const ev = evaluateMember({ debt: { tasmia: debt, revision: 0 }, previous: prev, epoch, threshold: 5 });
    if (ev.eliminate) eliminatedOnMorning.push(day);
    prev = { epoch_key: epoch.key, tasmia_allowance: ev.tasmiaAllowance, revision_allowance: ev.revisionAllowance };
    if (day < pattern.length && pattern[day] === 'miss') debt++;
  }
  assert.deepEqual(eliminatedOnMorning, [8], 'the 5th (non-consecutive) miss becomes a past day on the morning after day 8');
});

test('the two tracks are never added together: 3 Tasmi\'a + 2 revision ≠ 5; 5 in one track = 5', () => {
  const epoch = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  const first = { epoch_key: epoch.key, tasmia_allowance: 0, revision_allowance: 0 };
  const ev = (t: number, r: number) => evaluateMember({ debt: { tasmia: t, revision: r }, previous: first, epoch, threshold: 5 });
  assert.equal(ev(3, 2).eliminate, false);
  assert.equal(ev(4, 4).eliminate, false);
  assert.deepEqual([ev(5, 0).eliminate, ev(5, 0).reasonCode], [true, 'tasmia_misses']);
  assert.deepEqual([ev(0, 5).eliminate, ev(0, 5).reasonCode], [true, 'revision_misses']);
  assert.deepEqual([ev(6, 5).reasonCode], ['both']);
});

test('items use the batch\'s threshold; nothing for a missing, stopped or malformed configuration', () => {
  const delay = (n: number) => ({ missedQuartersCount: n, missedRevisionDaysCount: 0, missedQuarters: [], missedRevisionDates: [] }) as any;
  const base = {
    today: '2026-12-10', cycle, members: [{ id: 'm1' }], delays: new Map([['m1', delay(4)]]),
    previousByUser: new Map([['m1', { user_id: 'm1', program_date: '2026-12-09', cycle_id: 'c1', epoch_key: 'c1|effective_date|2026-12-05', epoch_started_on: '2026-12-05', tasmia_debt: 0, revision_debt: 0, tasmia_allowance: 0, revision_allowance: 0, tasmia_new: 0, revision_new: 0, outcome: 'ok' as const }]]),
    restoreByUser: new Map(), checkedToday: new Set<string>(), joinedOn: () => undefined, dateLabel: (d: string) => d,
  };
  const at = (threshold: number) => buildEliminationItems({ ...base, config: { enabled: true, effective_from: '2026-12-05', threshold } })[0];
  assert.equal(at(3).eliminate, true);
  assert.equal(at(5).eliminate, false, '4 new misses below 5');
  assert.equal(at(4).eliminate, true);
  assert.match(at(4).reason_text!, /4 أيام تسميع فائتة جديدة منذ 2026-12-05 \(الحد 4 أيام\)/);
  assert.equal(buildEliminationItems({ ...base, config: null as any }).length, 0);
  assert.equal(buildEliminationItems({ ...base, config: { enabled: false, effective_from: '2026-12-05', threshold: 3 } }).length, 0);
  assert.equal(buildEliminationItems({ ...base, config: { enabled: true, effective_from: '2026-12-05', threshold: 0 } }).length, 0);
});

test('re-enabling with a new start date starts a new baseline: misses from the stopped interval become allowance', () => {
  const before = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  const after = memberEpoch({ effectiveFrom: '2026-12-20', cycle });
  assert.notEqual(before.key, after.key);
  const prev = { epoch_key: before.key, tasmia_allowance: 0, revision_allowance: 0 };
  const ev = evaluateMember({ debt: { tasmia: 7, revision: 2 }, previous: prev, epoch: after, threshold: 3 });
  assert.deepEqual([ev.tasmiaAllowance, ev.tasmiaNew, ev.revisionNew, ev.eliminate], [7, 0, 0, false]);
});

test('warning «one more new miss»: dynamic threshold; never while the rule is off', () => {
  assert.deepEqual(nearAutoElimination({ tasmia: 4, revision: 0 }, 5), { tasmia: true, revision: false, any: true });
  assert.equal(nearAutoElimination({ tasmia: 2, revision: 2 }, 5).any, false);
  assert.equal(nearAutoElimination({ tasmia: 2, revision: 0 }, 3).any, true);
  assert.equal(nearAutoElimination(null, 5).any, false, 'rule off for her batch');
  const base = {
    batchId: 'b', today: '2026-12-10', isActive: true, hasStarted: true, isCompleted: false, isRestDay: false,
    tasmia: { pastMissedCount: 4, requiredQuarter: 3 }, revision: { pastMissedDates: [] },
    distant: { overdue: [], todayAssignment: null, hasCompletedToday: false },
  };
  const n5 = buildMemberNotifications({ ...base, autoElimination: { tasmiaNew: 4, revisionNew: 0, threshold: 5 } }).find((n) => n.kind === 'auto-elimination-risk');
  assert.ok(n5);
  assert.match(n5!.body, /\(5 أيام\)/);
  assert.equal(buildMemberNotifications({ ...base, autoElimination: { tasmiaNew: 3, revisionNew: 0, threshold: 5 } }).some((n) => n.kind === 'auto-elimination-risk'), false);
  assert.equal(buildMemberNotifications({ ...base, autoElimination: null }).some((n) => n.kind === 'auto-elimination-risk'), false);
});

test('Arabic day counts; the separate severe-delay threshold is unchanged', () => {
  assert.deepEqual([1, 2, 3, 10, 11, 30].map(arabicDays), ['يوم واحد', 'يومان', '3 أيام', '10 أيام', '11 يومًا', '30 يومًا']);
  assert.equal(SEVERE_DELAY_THRESHOLD, 3);
  const epoch = memberEpoch({ effectiveFrom: '2026-12-05', cycle });
  const ev = evaluateMember({ debt: { tasmia: 0, revision: 11 }, previous: { epoch_key: epoch.key, tasmia_allowance: 0, revision_allowance: 0 }, epoch, threshold: 11 });
  assert.equal(autoEliminationReason(ev, 'x', 11), 'إقصاء مبدئي تلقائي: 11 يومًا مراجعة فائتة جديدة منذ x (الحد 11 يومًا)');
});

test('the member\'s own serious 3-day warning does not depend on the automatic rule or its custom threshold; stable keys (no duplicates)', () => {
  const base = {
    batchId: 'b', today: '2026-12-10', isActive: true, hasStarted: true, isCompleted: false, isRestDay: false,
    tasmia: { pastMissedCount: 3, requiredQuarter: 7 }, revision: { pastMissedDates: ['2026-12-07', '2026-12-08', '2026-12-09'] },
    distant: { overdue: [], todayAssignment: null, hasCompletedToday: false },
  };
  const serious = (autoElimination: { tasmiaNew: number; revisionNew: number; threshold: number } | null) =>
    buildMemberNotifications({ ...base, autoElimination })
      .filter((n) => n.kind === 'tasmia-overdue' || n.kind === 'revision-overdue')
      .map((n) => [n.kind, n.tone, n.urgent, n.key]);
  const off = serious(null);
  assert.deepEqual(off.map((n) => n.slice(0, 3)), [['tasmia-overdue', 'serious', true], ['revision-overdue', 'serious', true]], 'rule OFF: the standard 3-day warnings');
  for (const threshold of [1, 3, 10, 30]) assert.deepEqual(serious({ tasmiaNew: 0, revisionNew: 0, threshold }), off, `rule ON, threshold ${threshold}: same 3-day warnings`);
  assert.deepEqual(serious(null), off, 'recomputed (every refresh): identical keys');
  const two = buildMemberNotifications({ ...base, autoElimination: { tasmiaNew: 2, revisionNew: 0, threshold: 1 }, tasmia: { pastMissedCount: 2, requiredQuarter: 8 }, revision: { pastMissedDates: [] } });
  assert.equal(two.find((n) => n.kind === 'tasmia-overdue')?.tone, 'strong', 'a threshold of 1 does not make 2 days serious');
});
