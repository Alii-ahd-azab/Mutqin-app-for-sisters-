// Peer-testing rules (pure functions, unit-tested; used by the Edge Function).
// Two rules are deliberately SEPARATE:
//   * a CANDIDATE must have completed the whole range, must not have passed
//     already, and must not be severely behind in Tasmi'a. Overdue self-revision
//     never prevents her from taking a test;
//   * an EXAMINER only needs to be an active member of the test's batch —
//     being «مؤهلة للإقصاء» does NOT prevent her from examining others.
// And:
//   * the mandatory checkpoint (mandatoryCheckpoint.ts) is applied INSIDE the delay status: quarters
//     a live mandatory test forbids her to recite are never her overdue Tasmi'a, so completing the
//     range always leads to the test, never to a rejection that keeps her out of it.

import type { MemberDelayStatus } from '../logic/memberDelayStatus.ts';
import { nextQuarterToRecite } from '../logic/mandatoryCheckpoint.ts';

export { isBlockedByMandatoryTest, isPeerTestLive } from '../logic/mandatoryCheckpoint.ts';

export interface PeerTestRow {
  id: string;
  cycle_id: string;
  title: string;
  range_start: number;
  range_end: number;
  questions_count: number;
  lines_per_question: number;
  max_errors: number | null;
  test_type: 'mandatory' | 'recommended';
  difficulty: 'any' | 'easy' | 'medium' | 'hard' | 'mixed';
  status: 'draft' | 'published' | 'hidden' | 'finished';
  visible_from: string | null;
  visible_until: string | null;
}

/**
 * Arabic reason when overdue Tasmi'a blocks a candidate, otherwise null.
 * Overdue self-revision is deliberately not a reason. `delay` must come from computeMemberDelayStatus
 * WITH the checkpoint (computeBatchDelays passes it), so checkpoint-forbidden quarters never count.
 */
export function tasmiaDelayReason(delay: MemberDelayStatus): string | null {
  return delay.isSeverelyBehindRecitation
    ? `مؤهلة للإقصاء بسبب تأخر التسميع (${delay.missedQuartersCount} أرباع فائتة)`
    : null;
}

/** Quarters of the test range the member has not recited yet. */
export function missingRangeQuarters(
  test: Pick<PeerTestRow, 'range_start' | 'range_end'>,
  completedQuarters: Set<number>
): number[] {
  const missing: number[] = [];
  for (let q = test.range_start; q <= test.range_end; q++) {
    if (!completedQuarters.has(q)) missing.push(q);
  }
  return missing;
}

export interface CandidateEvaluation {
  is_eligible: boolean;
  reasons: string[];
  has_passed: boolean;
  missing_quarters: number;
  is_eliminable: boolean;
}

export function evaluateCandidate(input: {
  test: Pick<PeerTestRow, 'range_start' | 'range_end'>;
  completedQuarters: Set<number>;
  hasPassed: boolean;
  delay: MemberDelayStatus;
}): CandidateEvaluation {
  const reasons: string[] = [];

  if (input.hasPassed) {
    reasons.push('سبق لها اجتياز هذا الاختبار');
  }

  const missing = missingRangeQuarters(input.test, input.completedQuarters);
  if (missing.length > 0) {
    reasons.push(
      `لم تُتمّ تسميع جميع أرباع النطاق بعد (متبقٍ ${missing.length} من الأرباع ${input.test.range_start} إلى ${input.test.range_end})`
    );
  }

  const tasmiaDelay = tasmiaDelayReason(input.delay);
  if (tasmiaDelay) {
    reasons.push(tasmiaDelay);
  }

  return {
    is_eligible: reasons.length === 0,
    reasons,
    has_passed: input.hasPassed,
    missing_quarters: missing.length,
    is_eliminable: input.delay.isSeverelyBehind,
  };
}

/**
 * The quarter the member would recite next: her first missing quarter,
 * or tomorrow's quarter when she is fully caught up.
 */
export function nextTasmiaQuarter(delay: MemberDelayStatus, quarterOfDay: number): number {
  return nextQuarterToRecite(delay, quarterOfDay);
}
