// Program state helpers shared by the web app and the Edge Functions.
// Pure TypeScript only (bundled by both Vite and Deno).

import type { GroupSettings, RestDay, TrackSegment } from './programTypes.ts';
import { addDays, programDate } from './programDate.ts';

/** A public.program_track_segments row as read by the app / Edge Functions. */
export interface TrackSegmentRow {
  id: string;
  cycle_id: string;
  track: 'tasmia' | 'revision';
  from_program_day: number;
  mode: 'sequential' | 'trailing' | 'chunked';
  unit: 'quarter' | 'page';
  quantity: number;
  repetitions: number | null;
  start_seq: number | null;
  effective_from_date: string | null;
  created_by_name_snapshot: string | null;
  created_at: string;
  cancelled_at: string | null;
}

export const TRACK_SEGMENT_COLUMNS =
  'id, cycle_id, track, from_program_day, mode, unit, quantity, repetitions, start_seq, effective_from_date, created_by_name_snapshot, created_at, cancelled_at';

export function mapTrackSegments(rows: TrackSegmentRow[]): TrackSegment[] {
  return rows.map((r) => ({
    id: r.id,
    track: r.track,
    from_program_day: r.from_program_day,
    mode: r.mode,
    unit: r.unit,
    quantity: r.quantity,
    repetitions: r.repetitions,
    start_seq: r.start_seq,
    cancelled_at: r.cancelled_at,
    created_at: r.created_at,
    created_by_name: r.created_by_name_snapshot,
    effective_from_date: r.effective_from_date,
  }));
}

/**
 * The calendar date program day N falls on with the CURRENT calendar (rest days, pauses, «المراجعة
 * البعيدة» days), extending past today assuming no further non-program day is added. This — never a
 * stored date — is what the admin sees for a future setting: a rest day inserted later moves it.
 */
export function dateOfProgramDay(
  settings: GroupSettings,
  restDays: RestDay[],
  day: number
): string | null {
  if (day < 1 || !settings.start_date) return null;
  const rest = new Set([...restDays.map((r) => r.date), ...(settings.distant_review_dates || [])]);
  const paused = (d: string) =>
    (settings.pause_periods || []).some((p) => d >= p.from && (p.until === null || d < p.until));
  let count = 0;
  let d = settings.start_date;
  for (let i = 0; i < 4000; i++) {
    if (!rest.has(d) && !paused(d)) {
      count++;
      if (count === day) return d;
    }
    d = addDays(d, 1);
  }
  return null;
}

export interface ProgramCycleRow {
  id: string;
  starts_on: string;
  cycle_number: number;
}

export interface ProgramPauseRow {
  paused_on: string;
  resumed_on: string | null;
}

/** Whole days between two YYYY-MM-DD dates (0 if invalid or not after). */
export function dayDifference(
  startDate: string,
  endDate: string
): number {
  const start = Date.parse(
    `${startDate}T00:00:00Z`
  );

  const end = Date.parse(
    `${endDate}T00:00:00Z`
  );

  if (
    Number.isNaN(start) ||
    Number.isNaN(end) ||
    end <= start
  ) {
    return 0;
  }

  return Math.floor(
    (end - start) /
      (1000 * 60 * 60 * 24)
  );
}

/**
 * Program settings of one cycle (start date + pause state),
 * built from its cycle row and pause rows, plus the dates of
 * its «المراجعة البعيدة» days (non-program days).
 */
export function buildProgramSettings(
  cycle: ProgramCycleRow,
  pauses: ProgramPauseRow[],
  distantReviewDates: string[] = [],
  // The cycle's daily-amount settings (absent: the legacy plan).
  trackSegments?: TrackSegment[] | null
): GroupSettings {
  const currentPause =
    pauses.find(
      (pause) => pause.resumed_on === null
    ) || null;

  const completedPauseDays =
    pauses.reduce((total, pause) => {
      if (!pause.resumed_on) {
        return total;
      }

      return (
        total +
        dayDifference(
          pause.paused_on,
          pause.resumed_on
        )
      );
    }, 0);

  return {
    id: cycle.id,
    start_date: cycle.starts_on,
    total_quarters: 240,
    review_window: 8,
    current_cycle_number: cycle.cycle_number,
    is_paused: !!currentPause,
    paused_at: currentPause?.paused_on || null,
    total_paused_days: completedPauseDays,
    pause_periods: pauses.map((pause) => ({
      from: pause.paused_on,
      until: pause.resumed_on,
    })),
    distant_review_dates: [
      ...distantReviewDates,
    ].sort(),
    ...(trackSegments && trackSegments.length > 0
      ? { track_segments: trackSegments }
      : {}),
  };
}

/**
 * Calendar date of a revision confirmation: the active program date
 * of its program_day, falling back to the program date (05:00
 * Africa/Cairo) of the confirmation timestamp.
 */
export function revisionDateForProgramDay(
  activeDates: string[],
  programDay: number,
  confirmedAt: string
): string {
  return (
    activeDates[programDay - 1] ||
    programDateOfTimestamp(confirmedAt)
  );
}

/** The program date (05:00 Africa/Cairo) of a stored timestamp. */
export function programDateOfTimestamp(
  timestamp: string
): string {
  const instant = new Date(timestamp);

  return Number.isNaN(instant.getTime())
    ? String(timestamp).slice(0, 10)
    : programDate(instant);
}
