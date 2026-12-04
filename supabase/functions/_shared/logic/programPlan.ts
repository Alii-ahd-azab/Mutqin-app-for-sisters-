// THE program plan of a cycle: which Qur'an range each program day owes, for Tasmi'a and for the
// self-revision (pure TypeScript, bundled by Vite and Deno). The database computes the same thing in
// app_private.tasmia_obligation / app_private.revision_obligation (tests/plan-parity-db.test.ts).
//
// Settings are SEGMENTS (public.program_track_segments) keyed by PROGRAM DAY — never by calendar date —
// so rest days, pauses and «المراجعة البعيدة» days (which have no program-day index) can never consume an
// obligation or a repetition, and inserting such a day later moves only the displayed date of a future
// change, never its program day. A segment that has started is immutable, so a completed day's content
// never changes; a new setting always begins on a later program day.
//
// Every formula is closed-form (O(1) per day). With B = the unit's boundaries (starts + END) and
// i0 = the index of the first boundary strictly after the segment's start S:
//
//   sequential obligation j (j = day − F):  [ j = 0 ? S : B[i0 + j·n − 1],  B[min(i0 + (j+1)·n − 1, last)) )
//
// i.e. the first obligation after a change is "the rest of the current unit + (n − 1) whole units",
// and every later one is aligned to the new unit: no content is skipped or repeated when the unit or
// the amount changes.

import {
  END_SEQ,
  PROGRAM_START_SEQ,
  firstBoundaryAfter,
  unitBoundaries,
  type QuranUnit,
} from './quranPositions.ts';

export type TrackKind = 'tasmia' | 'revision';
/** sequential = Tasmi'a; trailing = legacy revision window; chunked = revision chunks with repetitions. */
export type TrackMode = 'sequential' | 'trailing' | 'chunked';

export interface TrackSegment {
  id?: string;
  track: TrackKind;
  from_program_day: number;
  mode: TrackMode;
  unit: QuranUnit;
  quantity: number;
  repetitions?: number | null;
  /** Frozen cursor at from_program_day (sequential / chunked); null for trailing. */
  start_seq?: number | null;
  cancelled_at?: string | null;
  created_at?: string;
  created_by_name?: string | null;
  /** Informational only (the date shown when it was saved); never authoritative. */
  effective_from_date?: string | null;
}

export interface Obligation {
  track: TrackKind;
  programDay: number;
  startSeq: number;
  endSeq: number;
  unit: QuranUnit;
  quantity: number;
  mode: TrackMode;
  /** Revision (chunked): 1-based chunk number within its segment, its repetition and the total. */
  chunkNo: number | null;
  repetitionNo: number | null;
  repetitions: number | null;
}

/** The behaviour every cycle had before settings existed: 1 quarter a day from al-Baqarah 1. */
export const LEGACY_TASMIA_SEGMENT: TrackSegment = {
  track: 'tasmia',
  from_program_day: 1,
  mode: 'sequential',
  unit: 'quarter',
  quantity: 1,
  repetitions: null,
  start_seq: PROGRAM_START_SEQ,
};

/** …and a review of the last 8 recited quarters. */
export const LEGACY_REVISION_SEGMENT: TrackSegment = {
  track: 'revision',
  from_program_day: 1,
  mode: 'trailing',
  unit: 'quarter',
  quantity: 8,
  repetitions: null,
  start_seq: null,
};

/** Range of sequential step j from S (n units per step); null when it starts at or after END. */
export function sequentialStep(unit: QuranUnit, n: number, S: number, j: number): [number, number] | null {
  if (S >= END_SEQ || j < 0 || n < 1) return null;
  const B = unitBoundaries(unit);
  const last = B.length - 1;
  const i0 = firstBoundaryAfter(B, S);
  let start: number;
  if (j === 0) start = S;
  else {
    const si = i0 + j * n - 1;
    start = si >= last ? END_SEQ : B[si];
  }
  if (start >= END_SEQ) return null;
  return [start, B[Math.min(i0 + (j + 1) * n - 1, last)]];
}

/** Number of sequential steps from S until the end of the Qur'an. */
export function sequentialStepCount(unit: QuranUnit, n: number, S: number): number {
  if (S >= END_SEQ || n < 1) return 0;
  const B = unitBoundaries(unit);
  const last = B.length - 1;
  const i0 = firstBoundaryAfter(B, S);
  return Math.ceil((last - i0 + 1) / n);
}

/** Non-cancelled segments of one track, ordered by program day (later rows win on a tie). */
export function activeSegments(segments: readonly TrackSegment[] | undefined | null, track: TrackKind): TrackSegment[] {
  const list = (segments || [])
    .filter((s) => s.track === track && !s.cancelled_at)
    .sort((a, b) => a.from_program_day - b.from_program_day || String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const byDay = new Map<number, TrackSegment>();
  for (const s of list) byDay.set(s.from_program_day, s);
  const out = [...byDay.values()].sort((a, b) => a.from_program_day - b.from_program_day);
  const legacy = track === 'tasmia' ? LEGACY_TASMIA_SEGMENT : LEGACY_REVISION_SEGMENT;
  if (out.length === 0 || out[0].from_program_day > 1) out.unshift(legacy);
  return out;
}

function segmentIndexFor(segs: readonly TrackSegment[], day: number): number {
  let idx = -1;
  for (let i = 0; i < segs.length; i++) if (segs[i].from_program_day <= day) idx = i;
  return idx;
}

export interface ProgramPlan {
  tasmiaSegments: TrackSegment[];
  revisionSegments: TrackSegment[];
  /** Where the cycle's Tasmi'a starts (al-Baqarah 1 unless configured). */
  cycleStartSeq: number;
  /** Program days that have a Tasmi'a obligation (the cycle completes on the last one). */
  totalDays: number;
  tasmia(day: number): Obligation | null;
  revision(day: number): Obligation | null;
  /** Start of day's Tasmi'a obligation; END_SEQ when the day has none (after completion). */
  tasmiaStartSeq(day: number): number;
  /** Every Tasmi'a day is exactly quarter = program day (the legacy plan): legacy wording applies. */
  isLegacyTasmia: boolean;
}

export function buildProgramPlan(segments?: readonly TrackSegment[] | null): ProgramPlan {
  const tSegs = activeSegments(segments, 'tasmia');
  const rSegs = activeSegments(segments, 'revision');

  // Tasmi'a ---------------------------------------------------------------------------------------
  const tStarts: number[] = [];
  const tasmiaRange = (i: number, day: number): [number, number] | null => {
    const s = tSegs[i];
    return sequentialStep(s.unit, s.quantity, tStarts[i], day - s.from_program_day);
  };
  // In order: a segment without a stored start continues where the previous one's last day ended.
  for (let i = 0; i < tSegs.length; i++) {
    const s = tSegs[i];
    if (s.start_seq != null) tStarts.push(s.start_seq);
    else if (i === 0) tStarts.push(PROGRAM_START_SEQ);
    else tStarts.push(tasmiaRange(i - 1, s.from_program_day - 1)?.[1] ?? END_SEQ);
  }

  const cycleStartSeq = tStarts[0] ?? PROGRAM_START_SEQ;

  let totalDays = 0;
  for (let i = 0; i < tSegs.length; i++) {
    const s = tSegs[i];
    const next = tSegs[i + 1];
    const count = sequentialStepCount(s.unit, s.quantity, tStarts[i]);
    const used = next ? Math.min(count, next.from_program_day - s.from_program_day) : count;
    if (used > 0) totalDays = s.from_program_day + used - 1;
  }

  const tCache = new Map<number, Obligation | null>();
  const tasmia = (day: number): Obligation | null => {
    if (!Number.isInteger(day) || day < 1) return null;
    if (tCache.has(day)) return tCache.get(day)!;
    const i = segmentIndexFor(tSegs, day);
    let ob: Obligation | null = null;
    if (i >= 0) {
      const r = tasmiaRange(i, day);
      const s = tSegs[i];
      if (r) {
        ob = {
          track: 'tasmia', programDay: day, startSeq: r[0], endSeq: r[1], unit: s.unit, quantity: s.quantity,
          mode: 'sequential', chunkNo: null, repetitionNo: null, repetitions: null,
        };
      }
    }
    tCache.set(day, ob);
    return ob;
  };

  // Revision --------------------------------------------------------------------------------------
  const chunkRange = (s: TrackSegment, S: number, c: number): [number, number] | null => {
    const k1 = sequentialStepCount(s.unit, s.quantity, S);
    if (c < k1) return sequentialStep(s.unit, s.quantity, S, c);
    // The chunk cursor reached the end of the Qur'an: wrap to the cycle's start.
    const k2 = sequentialStepCount(s.unit, s.quantity, cycleStartSeq);
    if (k2 === 0) return null;
    return sequentialStep(s.unit, s.quantity, cycleStartSeq, (c - k1) % k2);
  };
  const trailingRange = (s: TrackSegment, day: number): [number, number] | null => {
    const t = tasmia(day);
    if (!t) return null;
    const E = t.endSeq;
    const B = unitBoundaries(s.unit);
    const idxLast = firstBoundaryAfter(B, E - 1) - 1; // last boundary < E
    const startIdx = idxLast - s.quantity + 1;
    const start = Math.max(startIdx >= 0 ? B[startIdx] : cycleStartSeq, cycleStartSeq);
    return [start, E];
  };

  const rStarts: number[] = [];
  const revisionRangeOf = (i: number, day: number): { r: [number, number]; chunk: number | null; rep: number | null } | null => {
    const s = rSegs[i];
    if (s.mode === 'chunked') {
      const R = Math.max(1, s.repetitions || 1);
      const j = day - s.from_program_day;
      const c = Math.floor(j / R);
      const r = chunkRange(s, rStarts[i], c);
      return r ? { r, chunk: c + 1, rep: (j % R) + 1 } : null;
    }
    const r = trailingRange(s, day);
    return r ? { r, chunk: null, rep: null } : null;
  };
  for (let i = 0; i < rSegs.length; i++) {
    const s = rSegs[i];
    if (s.mode !== 'chunked') rStarts.push(0);
    else if (s.start_seq != null) rStarts.push(s.start_seq);
    else rStarts.push(defaultChunkStart(i));
  }
  function defaultChunkStart(i: number): number {
    if (i === 0) return cycleStartSeq;
    const prev = rSegs[i - 1];
    const F = rSegs[i].from_program_day;
    if (prev.mode === 'chunked') {
      const R = Math.max(1, prev.repetitions || 1);
      const c = Math.ceil((F - prev.from_program_day) / R);
      return chunkRange(prev, rStarts[i - 1], c)?.[0] ?? cycleStartSeq;
    }
    return (F > 1 ? trailingRange(prev, F - 1)?.[0] : undefined) ?? cycleStartSeq;
  }

  const rCache = new Map<number, Obligation | null>();
  const revision = (day: number): Obligation | null => {
    if (!Number.isInteger(day) || day < 1) return null;
    if (rCache.has(day)) return rCache.get(day)!;
    let ob: Obligation | null = null;
    // No Tasmi'a obligation (the cycle is complete): no revision obligation either.
    if (tasmia(day)) {
      const i = segmentIndexFor(rSegs, day);
      const res = i >= 0 ? revisionRangeOf(i, day) : null;
      if (res) {
        const s = rSegs[i];
        ob = {
          track: 'revision', programDay: day, startSeq: res.r[0], endSeq: res.r[1], unit: s.unit, quantity: s.quantity,
          mode: s.mode, chunkNo: res.chunk, repetitionNo: res.rep, repetitions: s.mode === 'chunked' ? Math.max(1, s.repetitions || 1) : null,
        };
      }
    }
    rCache.set(day, ob);
    return ob;
  };

  const isLegacyTasmia =
    tSegs.every((s) => s.unit === 'quarter' && s.quantity === 1) && cycleStartSeq === PROGRAM_START_SEQ;

  return {
    tasmiaSegments: tSegs,
    revisionSegments: rSegs,
    cycleStartSeq,
    totalDays,
    tasmia,
    revision,
    tasmiaStartSeq: (day) => tasmia(day)?.startSeq ?? END_SEQ,
    isLegacyTasmia,
  };
}

export const LEGACY_PLAN: ProgramPlan = buildProgramPlan(null);

const planCache = new WeakMap<object, ProgramPlan>();

/** The plan of a cycle's settings (memoized per settings object). */
export function programPlanOf(settings: { track_segments?: readonly TrackSegment[] | null } | null | undefined): ProgramPlan {
  if (!settings || !settings.track_segments || settings.track_segments.length === 0) return LEGACY_PLAN;
  let plan = planCache.get(settings);
  if (!plan) {
    plan = buildProgramPlan(settings.track_segments);
    planCache.set(settings, plan);
  }
  return plan;
}

/**
 * Program day from which a revision change saved now takes effect: the next program day, or — while a
 * chunked segment is running — the first day of its next chunk (the current chunk's repetitions are
 * never cut short). `startedSegments` are the segments with from_program_day < nextDay.
 */
export function revisionChangeDay(plan: ProgramPlan, nextDay: number): number {
  const started = plan.revisionSegments.filter((s) => s.from_program_day < nextDay);
  const cur = started[started.length - 1];
  if (!cur || cur.mode !== 'chunked') return nextDay;
  const R = Math.max(1, cur.repetitions || 1);
  const r = (nextDay - cur.from_program_day) % R;
  return r === 0 ? nextDay : nextDay + (R - r);
}
