// Automatic INITIAL elimination (إقصاء مبدئي تلقائي) — the decision, as pure TypeScript (bundled by Vite
// and Deno). The auto-eliminations Edge Function applies it through public.auto_elimination_apply; the
// dashboards read the same numbers.
//
// A MISS is the existing outstanding past debt (computeMemberDelayStatus: today excluded, catching up a
// past obligation removes it, rest / pause / «المراجعة البعيدة» days are never obligations, checkpoint-
// excused Tasmi'a days are not owed). One missed program day = one miss, whatever its amount.
//
// OLD debt never triggers the automatic rule. Each member has a BASELINE (epoch): the latest of
//   * the rule's effective date (auto_elimination_config.effective_from),
//   * her batch's current cycle start,
//   * the date she joined her current batch (a transfer starts a new baseline),
//   * her last restoration (member_status_events 'restored').
// Every evaluation records her debt per track; her ALLOWANCE is the lowest debt recorded since the
// baseline (on a restoration: the debt at that moment). NEW misses = debt − allowance. When NEW misses
// reach the threshold (3) in Tasmi'a OR in revision → automatic initial elimination.
//   e.g. 0 old debt: miss Mon, do Tue, miss Wed, do Thu, miss Fri → debt 3, allowance 0 → eliminated Sat.
//   e.g. 5 old debt, doing the daily amount every day → debt stays 5 = allowance → never eliminated by
//        the old debt; 3 further missed days → 8 − 5 = 3 → eliminated.

import type { MemberDelayStatus } from './memberDelayStatus.ts';

export interface EliminationConfig {
  enabled: boolean;
  effective_from: string | null;
  threshold: number;
}

export interface EliminationCheckRow {
  user_id: string;
  program_date: string;
  cycle_id: string;
  epoch_key: string;
  epoch_started_on: string;
  tasmia_debt: number;
  revision_debt: number;
  tasmia_allowance: number;
  revision_allowance: number;
  tasmia_new: number;
  revision_new: number;
  outcome: 'ok' | 'eliminated';
}

export interface MemberStatusEventRow {
  id: string;
  user_id: string;
  event_type: 'eliminated' | 'restored';
  source: 'automatic' | 'manual';
  reason_code: 'tasmia_misses' | 'revision_misses' | 'both' | 'manual';
  reason_text: string | null;
  program_date: string;
  details: Record<string, any> | null;
  actor_name_snapshot: string | null;
  member_name_snapshot: string;
  batch_id: string | null;
  cycle_id: string | null;
  created_at: string;
}

export type EpochSource = 'effective_date' | 'cycle' | 'join' | 'restore';

export interface Epoch {
  key: string;
  startedOn: string;
  source: EpochSource;
  /** Debt recorded at a restoration (its allowance), when it belongs to this cycle. */
  snapshot: { tasmia: number; revision: number } | null;
}

/** The member's current baseline period. */
export function memberEpoch(input: {
  effectiveFrom: string;
  cycle: { id: string; starts_on: string };
  joinedOn?: string | null;
  lastRestore?: Pick<MemberStatusEventRow, 'id' | 'program_date' | 'details'> | null;
}): Epoch {
  const candidates: { date: string; source: EpochSource; ref: string; rank: number }[] = [
    { date: input.effectiveFrom, source: 'effective_date', ref: input.effectiveFrom, rank: 0 },
    { date: input.cycle.starts_on, source: 'cycle', ref: input.cycle.starts_on, rank: 1 },
  ];
  if (input.joinedOn) candidates.push({ date: input.joinedOn, source: 'join', ref: input.joinedOn, rank: 2 });
  if (input.lastRestore) candidates.push({ date: input.lastRestore.program_date, source: 'restore', ref: input.lastRestore.id, rank: 3 });
  // Latest date wins; on the same date the more specific event (restore > join > cycle > rule start).
  const best = candidates.sort((a, b) => b.date.localeCompare(a.date) || b.rank - a.rank)[0];
  let snapshot: Epoch['snapshot'] = null;
  if (best.source === 'restore') {
    const d = input.lastRestore?.details || {};
    if (d.cycle_id === input.cycle.id && Number.isFinite(d.tasmia_debt) && Number.isFinite(d.revision_debt)) {
      snapshot = { tasmia: Number(d.tasmia_debt), revision: Number(d.revision_debt) };
    }
  }
  return { key: `${input.cycle.id}|${best.source}|${best.ref}`, startedOn: best.date, source: best.source, snapshot };
}

export interface EliminationEvaluation {
  tasmiaDebt: number;
  revisionDebt: number;
  tasmiaAllowance: number;
  revisionAllowance: number;
  tasmiaNew: number;
  revisionNew: number;
  eliminate: boolean;
  reasonCode: 'tasmia_misses' | 'revision_misses' | 'both' | null;
}

/** Allowance = the lowest debt since the baseline; new misses = debt − allowance. */
export function evaluateMember(input: {
  debt: { tasmia: number; revision: number };
  previous: Pick<EliminationCheckRow, 'epoch_key' | 'tasmia_allowance' | 'revision_allowance'> | null;
  epoch: Epoch;
  threshold: number;
}): EliminationEvaluation {
  const { tasmia, revision } = input.debt;
  const same = input.previous && input.previous.epoch_key === input.epoch.key;
  const baseT = same ? input.previous!.tasmia_allowance : input.epoch.snapshot?.tasmia ?? tasmia;
  const baseR = same ? input.previous!.revision_allowance : input.epoch.snapshot?.revision ?? revision;
  const tasmiaAllowance = Math.max(0, Math.min(baseT, tasmia));
  const revisionAllowance = Math.max(0, Math.min(baseR, revision));
  const tasmiaNew = tasmia - tasmiaAllowance;
  const revisionNew = revision - revisionAllowance;
  const t = tasmiaNew >= input.threshold;
  const r = revisionNew >= input.threshold;
  return {
    tasmiaDebt: tasmia,
    revisionDebt: revision,
    tasmiaAllowance,
    revisionAllowance,
    tasmiaNew,
    revisionNew,
    eliminate: t || r,
    reasonCode: t && r ? 'both' : t ? 'tasmia_misses' : r ? 'revision_misses' : null,
  };
}

/** «إقصاء مبدئي تلقائي: 3 أيام تسميع فائتة جديدة منذ …» */
export function autoEliminationReason(e: EliminationEvaluation, epochStartLabel: string): string {
  const parts: string[] = [];
  if (e.reasonCode === 'tasmia_misses' || e.reasonCode === 'both') parts.push(`${e.tasmiaNew} أيام تسميع فائتة جديدة`);
  if (e.reasonCode === 'revision_misses' || e.reasonCode === 'both') parts.push(`${e.revisionNew} أيام مراجعة فائتة جديدة`);
  return `إقصاء مبدئي تلقائي: ${parts.join(' و')} منذ ${epochStartLabel}`;
}

export interface EliminationItem {
  user_id: string;
  cycle_id: string;
  epoch_key: string;
  epoch_started_on: string;
  tasmia_debt: number;
  revision_debt: number;
  tasmia_allowance: number;
  revision_allowance: number;
  eliminate: boolean;
  reason_text: string | null;
  details: Record<string, unknown>;
}

/**
 * The items of one batch for public.auto_elimination_apply: every active member not yet checked today.
 * `delays` must come from computeBatchDelays (the same status the dashboards show).
 */
export function buildEliminationItems(input: {
  config: EliminationConfig;
  today: string;
  cycle: { id: string; starts_on: string };
  members: { id: string; joined_at?: string }[];
  delays: Map<string, MemberDelayStatus>;
  /** Latest check row of each member (any date before today). */
  previousByUser: Map<string, EliminationCheckRow>;
  /** Latest restoration event of each member. */
  restoreByUser: Map<string, MemberStatusEventRow>;
  /** Members already checked today (skipped: one check per member and day). */
  checkedToday: Set<string>;
  joinedOn: (joinedAt?: string) => string | undefined;
  dateLabel: (date: string) => string;
}): EliminationItem[] {
  const { config, today } = input;
  if (!config.enabled || !config.effective_from || today < config.effective_from) return [];
  const items: EliminationItem[] = [];
  for (const m of input.members) {
    if (input.checkedToday.has(m.id)) continue;
    const delay = input.delays.get(m.id);
    if (!delay) continue;
    const epoch = memberEpoch({
      effectiveFrom: config.effective_from,
      cycle: input.cycle,
      joinedOn: input.joinedOn(m.joined_at),
      lastRestore: input.restoreByUser.get(m.id) || null,
    });
    const previous = input.previousByUser.get(m.id);
    const ev = evaluateMember({
      debt: { tasmia: delay.missedQuartersCount, revision: delay.missedRevisionDaysCount },
      previous: previous && previous.cycle_id === input.cycle.id ? previous : null,
      epoch,
      threshold: config.threshold,
    });
    items.push({
      user_id: m.id,
      cycle_id: input.cycle.id,
      epoch_key: epoch.key,
      epoch_started_on: epoch.startedOn,
      tasmia_debt: ev.tasmiaDebt,
      revision_debt: ev.revisionDebt,
      tasmia_allowance: ev.tasmiaAllowance,
      revision_allowance: ev.revisionAllowance,
      eliminate: ev.eliminate,
      reason_text: ev.eliminate ? autoEliminationReason(ev, input.dateLabel(epoch.startedOn)) : null,
      details: ev.eliminate
        ? {
            tasmia: { debt: ev.tasmiaDebt, allowance: ev.tasmiaAllowance, new: ev.tasmiaNew, missed_program_days: delay.missedQuarters },
            revision: { debt: ev.revisionDebt, allowance: ev.revisionAllowance, new: ev.revisionNew, missed_dates: delay.missedRevisionDates },
            epoch: { key: epoch.key, started_on: epoch.startedOn, source: epoch.source },
            cycle_id: input.cycle.id,
          }
        : {},
    });
  }
  return items;
}

/** A member's current position toward the automatic rule (dashboards): new misses per track. */
export function currentNewMisses(
  delay: Pick<MemberDelayStatus, 'missedQuartersCount' | 'missedRevisionDaysCount'>,
  latest: Pick<EliminationCheckRow, 'tasmia_allowance' | 'revision_allowance'> | null | undefined
): { tasmia: number; revision: number } | null {
  if (!latest) return null;
  return {
    tasmia: Math.max(0, delay.missedQuartersCount - Math.min(latest.tasmia_allowance, delay.missedQuartersCount)),
    revision: Math.max(0, delay.missedRevisionDaysCount - Math.min(latest.revision_allowance, delay.missedRevisionDaysCount)),
  };
}
