// Automatic initial elimination: the pure rule (autoElimination.ts) — baseline selection, allowance,
// new misses, threshold per track, restoration snapshot. The database pipeline and races are covered by
// tests/auto-elimination-db.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEliminationItems,
  currentNewMisses,
  evaluateMember,
  memberEpoch,
} from '../supabase/functions/_shared/logic/autoElimination.ts';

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
