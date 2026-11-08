// THE mandatory peer-test checkpoint, as ONE shared rule (pure TypeScript, bundled by Vite and Deno).
//
// The database guard (app_private.tasmia_batch_guard) rejects any Tasmi'a quarter after the range of
// a LIVE mandatory test of the cycle that the member has not passed. The quarters it forbids can
// never be her delay: a member who finished the range on time and waits to be tested would otherwise
// see them pile up as overdue, become «مؤهلة للإقصاء», trigger serious alerts, and — worst — be
// refused as a candidate for the very test that would let her continue.
//
// So while the checkpoint blocks her (the next quarter she would recite is after the range), only
// overdue quarters she was allowed to recite (up to the range end) count. Every consumer goes through
// this file: the delay status (dashboards, notifications, admin alerts, «مؤهلة للإقصاء», candidate
// rule) and the member's Tasmi'a gate and the admin impact count.
//
// Not excused: a missing quarter inside the range (she may recite it, so she is not blocked and her
// whole delay counts), a test that is hidden/finished/outside its window, a recommended test, or any
// delay after she has passed.

export interface CheckpointTest {
  id: string;
  test_type: 'mandatory' | 'recommended';
  status: 'draft' | 'published' | 'hidden' | 'finished';
  visible_from: string | null;
  visible_until: string | null;
  range_start: number;
  range_end: number;
}

/** Published and inside its show window (same rule as app_private.peer_test_is_live). */
export function isPeerTestLive(
  test: Pick<CheckpointTest, 'status' | 'visible_from' | 'visible_until'>,
  now: Date = new Date()
): boolean {
  if (test.status !== 'published') return false;
  const t = now.getTime();
  if (test.visible_from && Date.parse(test.visible_from) > t) return false;
  if (test.visible_until && Date.parse(test.visible_until) <= t) return false;
  return true;
}

/** The quarter she would recite next: her first missing quarter, or tomorrow's when caught up. */
export function nextQuarterToRecite(
  status: { allCompletedUpToToday: boolean; requiredQuarter: number },
  quarterOfDay: number
): number {
  return status.allCompletedUpToToday ? quarterOfDay + 1 : status.requiredQuarter;
}

/** One test: does it stop her next quarter right now? (Same condition as the database guard.) */
export function isBlockedByMandatoryTest(input: {
  test: Pick<CheckpointTest, 'test_type' | 'status' | 'visible_from' | 'visible_until' | 'range_end'>;
  hasPassed: boolean;
  nextQuarter: number;
  now?: Date;
}): boolean {
  return (
    input.test.test_type === 'mandatory' &&
    isPeerTestLive(input.test, input.now) &&
    !input.hasPassed &&
    input.nextQuarter > input.test.range_end
  );
}

/** What one member's checkpoint needs: the cycle's tests and the tests she has passed. */
export interface MemberCheckpointInput {
  tests: CheckpointTest[];
  passedTestIds: ReadonlySet<string>;
  now?: Date;
}

/** A batch's tests and passed attempts (status 'passed' only), split per member by memberCheckpoint. */
export interface BatchCheckpointData {
  tests: CheckpointTest[];
  passedAttempts: { test_id: string; candidate_id: string }[];
  now?: Date;
}

export function memberCheckpoint(data: BatchCheckpointData | null | undefined, memberId: string): MemberCheckpointInput | null {
  if (!data || data.tests.length === 0) return null;
  return {
    tests: data.tests,
    passedTestIds: new Set(data.passedAttempts.filter((a) => a.candidate_id === memberId).map((a) => a.test_id)),
    now: data.now,
  };
}

/** The live mandatory test that stops her next quarter (the lowest range end, as in the database), or null. */
export function blockingMandatoryTest(
  checkpoint: MemberCheckpointInput | null | undefined,
  nextQuarter: number
): CheckpointTest | null {
  if (!checkpoint) return null;
  let found: CheckpointTest | null = null;
  for (const test of checkpoint.tests) {
    if (
      isBlockedByMandatoryTest({ test, hasPassed: checkpoint.passedTestIds.has(test.id), nextQuarter, now: checkpoint.now }) &&
      (!found || test.range_end < found.range_end)
    ) {
      found = test;
    }
  }
  return found;
}

export interface CheckpointedQuarters {
  /** The live mandatory test that blocks her, or null. */
  blockingTest: CheckpointTest | null;
  /** Past missed quarters that really count. */
  owedPastMissedQuarters: number[];
  /** Past missed quarters excused because the checkpoint forbids reciting them. */
  checkpointExcusedQuarters: number[];
}

/**
 * Applies the checkpoint to her raw Tasmi'a status (calculateMemberRequiredQuarter): while a live
 * mandatory test blocks her, quarters after its range are not owed.
 */
export function applyMandatoryCheckpoint(
  status: { allCompletedUpToToday: boolean; requiredQuarter: number; pastMissedQuarters: number[] },
  quarterOfDay: number,
  checkpoint: MemberCheckpointInput | null | undefined
): CheckpointedQuarters {
  const blockingTest = blockingMandatoryTest(checkpoint, nextQuarterToRecite(status, quarterOfDay));
  if (!blockingTest) {
    return { blockingTest: null, owedPastMissedQuarters: status.pastMissedQuarters, checkpointExcusedQuarters: [] };
  }
  return {
    blockingTest,
    owedPastMissedQuarters: status.pastMissedQuarters.filter((q) => q <= blockingTest.range_end),
    checkpointExcusedQuarters: status.pastMissedQuarters.filter((q) => q > blockingTest.range_end),
  };
}
