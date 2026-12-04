// Shared business logic: used by the web app (re-exported from
// src/lib/calculations.ts) AND by the Edge Functions, so both always
// apply the exact same rules. Pure TypeScript only (no DOM/Deno APIs).
import type {
  CycleInfo,
  DistantReviewAssignment,
  DistantReviewCompletion,
  GroupSettings,
  RestDay,
  RevisionLog,
  RecitationLog,
  User,
} from './programTypes.ts';
import {
  addDays,
  membershipDate,
  programDate,
  weekdayOf,
} from './programDate.ts';
import { programPlanOf } from './programPlan.ts';
import { quarterOfSeq } from './quranPositions.ts';

/**
 * Parse YYYY-MM-DD as UTC midnight.
 */
function parseDateStringToMidnightMs(
  dateStr: string
): number {
  const parts =
    dateStr.split('-');

  if (parts.length !== 3) {
    return Date.now();
  }

  const year =
    parseInt(parts[0], 10);

  const month =
    parseInt(parts[1], 10) - 1;

  const day =
    parseInt(parts[2], 10);

  return Date.UTC(
    year,
    month,
    day
  );
}


/**
 * Example:
 * 2026-09-18
 * →
 * الجمعة 18 سبتمبر 2026
 */
export function formatArabicDateWithDayName(
  dateStr: string
): string {
  if (
    !dateStr ||
    !/^\d{4}-\d{2}-\d{2}$/.test(
      dateStr
    )
  ) {
    return dateStr || '';
  }

  const parts =
    dateStr.split('-');

  const y =
    parseInt(parts[0], 10);

  const m =
    parseInt(parts[1], 10) - 1;

  const d =
    parseInt(parts[2], 10);

  const date =
    new Date(y, m, d);

  const days = [
    'الأحد',
    'الاثنين',
    'الثلاثاء',
    'الأربعاء',
    'الخميس',
    'الجمعة',
    'السبت',
  ];

  const months = [
    'يناير',
    'فبراير',
    'مارس',
    'أبريل',
    'مايو',
    'يونيو',
    'يوليو',
    'أغسطس',
    'سبتمبر',
    'أكتوبر',
    'نوفمبر',
    'ديسمبر',
  ];

  return `${
    days[date.getDay()]
  } ${d} ${
    months[date.getMonth()]
  } ${y}`;
}


/**
 * Message before program start.
 */
export function getPreLaunchMessage(
  daysUntilStart: number,
  startDateStr: string
): string {
  const formattedDate =
    formatArabicDateWithDayName(
      startDateStr
    );

  if (daysUntilStart <= 1) {
    return `البرنامج سيبدأ غدًا ${formattedDate} — استعد لتبدأ رحلتك مع القرآن الكريم!`;
  }

  if (daysUntilStart === 2) {
    return `البرنامج سيبدأ بعد يومين (${formattedDate}) — استعد لتبدأ رحلتك مع القرآن الكريم!`;
  }

  if (
    daysUntilStart >= 3 &&
    daysUntilStart <= 10
  ) {
    return `البرنامج سيبدأ بعد ${daysUntilStart} أيام (${formattedDate}) — استعد لتبدأ رحلتك مع القرآن الكريم!`;
  }

  return `البرنامج سيبدأ بعد ${daysUntilStart} يومًا (${formattedDate}) — استعد لتبدأ رحلتك مع القرآن الكريم!`;
}


/**
 * Inclusive calendar days.
 *
 * Same date = 1
 * Target before start = 0
 */
export function getCalendarDaysElapsed(
  startDateStr: string,
  targetDateStr: string
): number {
  const startMs =
    parseDateStringToMidnightMs(
      startDateStr
    );

  const targetMs =
    parseDateStringToMidnightMs(
      targetDateStr
    );

  if (targetMs < startMs) {
    return 0;
  }

  const msPerDay =
    1000 * 60 * 60 * 24;

  const diffDays =
    Math.floor(
      (targetMs - startMs) /
        msPerDay
    );

  return diffDays + 1;
}


/**
 * Core 240-day program calculation.
 *
 * One active day = one new quarter.
 *
 * Rest days do not count.
 * Paused days do not count.
 *
 * Revision window = latest 8 quarters.
 */
/**
 * Is this calendar date inside a program pause?
 *
 * Uses the pause DATES when known (every pause of the
 * cycle, including resumed ones): a pause covers
 * [from, until) — the resume date is active again.
 * Falls back to the open pause only for legacy settings
 * without pause_periods.
 */
export function isPausedDate(
  settings: GroupSettings | undefined | null,
  dateStr: string
): boolean {
  if (!settings) {
    return false;
  }

  if (settings.pause_periods) {
    return settings.pause_periods.some(
      (p) =>
        dateStr >= p.from &&
        (p.until === null || dateStr < p.until)
    );
  }

  return !!(
    settings.is_paused &&
    settings.paused_at &&
    dateStr >= settings.paused_at
  );
}


/**
 * «المراجعة البعيدة» dates that are non-program days: within
 * [start, target], not a rest day and not paused (a paused
 * date is already excluded from the program).
 */
export function getDistantReviewDaysInPeriod(
  settings: GroupSettings,
  restDays: RestDay[],
  startDateStr: string,
  targetDateStr: string
): string[] {
  const restSet = new Set(
    restDays.map((r) => r.date)
  );

  return [
    ...new Set(
      settings.distant_review_dates || []
    ),
  ].filter(
    (d) =>
      d >= startDateStr &&
      d <= targetDateStr &&
      !restSet.has(d) &&
      !isPausedDate(settings, d)
  );
}


export function calculateCycleInfo(
  settings: GroupSettings,
  restDays: RestDay[],
  targetDateStr: string =
    programDate()
): CycleInfo {
  /*
   * The cycle's length comes from its program plan (daily-amount
   * settings): 240 days in the legacy plan (1 quarter a day), up to
   * 604 in page mode. "quarter_of_day" stays the PROGRAM DAY index:
   * every Tasmi'a / revision obligation is identified by it.
   */
  const plan = programPlanOf(settings);

  const totalQuarters = plan.totalDays;

  const startDate =
    settings.start_date ||
    targetDateStr;

  const startMs =
    parseDateStringToMidnightMs(
      startDate
    );

  const targetMs =
    parseDateStringToMidnightMs(
      targetDateStr
    );

  const hasStarted =
    targetMs >= startMs;

  const msPerDay =
    1000 * 60 * 60 * 24;

  const daysUntilStart =
    hasStarted
      ? 0
      : Math.ceil(
          (startMs - targetMs) /
            msPerDay
        );

  if (!hasStarted) {
    return {
      has_started: false,
      days_until_start:
        daysUntilStart,

      cycle_day: 0,
      quarter_of_day: 0,

      review_start: 0,
      review_end: 0,
      review_count: 0,

      is_rest_day: false,
      rest_day_note:
        undefined,
      is_distant_review_day: false,

      is_paused:
        !!settings.is_paused,

      paused_at:
        settings.paused_at,

      is_completed: false,

      days_elapsed: 0,
      rest_days_count: 0,
      distant_review_days_count: 0,
      paused_days_count: 0,

      start_date:
        startDate,

      current_cycle_number:
        settings.current_cycle_number ||
        1,

      today_date:
        targetDateStr,

      total_program_days:
        totalQuarters,

      tasmia_today: null,

      revision_today: null,
    };
  }

  const daysElapsed =
    getCalendarDaysElapsed(
      startDate,
      targetDateStr
    );

  const todayRestDay =
    restDays.find(
      (rd) =>
        rd.date ===
        targetDateStr
    );

  const isRestDay =
    !!todayRestDay;

  const restDaysInPeriod =
    restDays.filter(
      (rd) =>
        rd.date >= startDate &&
        rd.date <= targetDateStr
    );

  const restDaysCount =
    restDaysInPeriod.length;

  let totalPausedDays: number;

  if (settings.pause_periods) {
    /*
     * Paused calendar dates between start and target that
     * are not already rest days. This makes the program day
     * equal to the number of ACTIVE dates — the same days
     * getActiveCycleDates returns — so Tasmi'a (quarter of
     * the day) and revision (program_day) always agree.
     */
    const restDateSet = new Set(
      restDaysInPeriod.map((rd) => rd.date)
    );

    totalPausedDays = 0;

    for (
      let i = 0;
      i < daysElapsed;
      i++
    ) {
      const dStr = new Date(
        startMs + i * msPerDay
      ).toISOString().slice(0, 10);

      if (
        !restDateSet.has(dStr) &&
        isPausedDate(settings, dStr)
      ) {
        totalPausedDays++;
      }
    }
  } else {
    let currentPauseDays = 0;

    if (
      settings.is_paused &&
      settings.paused_at &&
      targetDateStr >=
        settings.paused_at
    ) {
      currentPauseDays =
        getCalendarDaysElapsed(
          settings.paused_at,
          targetDateStr
        );
    }

    totalPausedDays =
      (settings.total_paused_days ||
        0) +
      currentPauseDays;
  }

  /*
   * «المراجعة البعيدة» days do not advance the
   * normal program either (never counted twice:
   * a rest or paused date is already excluded).
   */
  const distantDays =
    getDistantReviewDaysInPeriod(
      settings,
      restDays,
      startDate,
      targetDateStr
    );

  /*
   * A scheduled distant review is today's obligation even
   * on a paused or rest date (the calendar still counts
   * that date once, as a non-program day).
   */
  const isDistantReviewDay = (
    settings.distant_review_dates || []
  ).includes(targetDateStr);

  let calculatedCycleDay =
    daysElapsed -
    restDaysCount -
    distantDays.length -
    totalPausedDays;

  /*
   * Once the program has begun,
   * the visible program day should
   * never fall below Day 1.
   */
  if (
    calculatedCycleDay < 1
  ) {
    calculatedCycleDay = 1;
  }

  const isCompleted =
    calculatedCycleDay >=
    totalQuarters;

  const effectiveCycleDay =
    isCompleted
      ? totalQuarters
      : calculatedCycleDay;

  const quarterOfDay =
    effectiveCycleDay;

  const tasmiaToday =
    plan.tasmia(effectiveCycleDay);

  const revisionToday =
    plan.revision(effectiveCycleDay);

  /*
   * Legacy quarter view of today's review (whole quarters it touches);
   * the dashboards show revision_today's exact range.
   */
  const reviewStart =
    revisionToday
      ? Math.max(1, quarterOfSeq(revisionToday.startSeq))
      : 1;

  const reviewEnd =
    revisionToday
      ? Math.max(reviewStart, Math.min(240, quarterOfSeq(revisionToday.endSeq - 1)))
      : reviewStart;

  const reviewCount =
    reviewEnd -
    reviewStart +
    1;

  return {
    has_started: true,
    days_until_start: 0,

    cycle_day:
      effectiveCycleDay,

    quarter_of_day:
      quarterOfDay,

    review_start:
      reviewStart,

    review_end:
      reviewEnd,

    review_count:
      reviewCount,

    is_rest_day:
      isRestDay,

    rest_day_note:
      todayRestDay?.note,

    is_distant_review_day:
      isDistantReviewDay,

    is_paused:
      !!settings.is_paused,

    paused_at:
      settings.paused_at,

    is_completed:
      isCompleted,

    days_elapsed:
      daysElapsed,

    rest_days_count:
      restDaysCount,

    distant_review_days_count:
      distantDays.length,

    paused_days_count:
      totalPausedDays,

    start_date:
      startDate,

    current_cycle_number:
      settings.current_cycle_number ||
      1,

    today_date:
      targetDateStr,

    total_program_days:
      totalQuarters,

    tasmia_today:
      tasmiaToday,

    revision_today:
      revisionToday,
  };
}


/**
 * TASMI'A / RECITATION LOGIC
 *
 * "Quarter" below is the OBLIGATION index, i.e. the program day: in
 * the legacy plan day N owed quarter N; with daily-amount settings day
 * N owes the range programPlan.ts gives it (a page, 3 quarters, …).
 * A submission fulfils exactly one program day (program_day, or the
 * quarter number of a legacy row).
 *
 * The member must always complete the
 * OLDEST missing quarter first.
 *
 * Example:
 *
 * Group is on quarter 14.
 * Member completed only 1..8.
 *
 * Required quarter = 9.
 *
 * After submitting 9:
 * required = 10.
 *
 * Catch-up can continue several times
 * on the same calendar day.
 *
 * The CURRENT group quarter does not
 * count as a past missed quarter yet.
 */
export function calculateMemberRequiredQuarter(
  memberId: string,
  groupQuarterOfDay: number,
  recitationLogs: {
    member_id?: string;
    reciter_id?: string;
    quarter_number?: number | null;
    // The obligation's program day (legacy rows: their quarter number IS the program day).
    program_day?: number | null;
  }[]
): {
  requiredQuarter: number;

  isBehind: boolean;

  missedQuarters: number[];

  pastMissedQuarters: number[];

  pastMissedQuartersCount:
    number;

  allCompletedUpToToday:
    boolean;

  hasCompletedToday:
    boolean;
} {
  if (
    groupQuarterOfDay <= 0
  ) {
    return {
      requiredQuarter: 1,
      isBehind: false,

      missedQuarters: [],

      pastMissedQuarters: [],

      pastMissedQuartersCount:
        0,

      allCompletedUpToToday:
        true,

      hasCompletedToday:
        false,
    };
  }

  const completedQuarters =
    new Set<number>();

  for (
    const log of
    recitationLogs
  ) {
    const logMemberId =
      log.member_id ||
      log.reciter_id;

    const day =
      log.program_day ??
      log.quarter_number;

    if (
      logMemberId === memberId &&
      day
    ) {
      completedQuarters.add(day);
    }
  }

  const missedQuarters:
    number[] = [];

  const pastMissedQuarters:
    number[] = [];

  let firstMissingQuarter:
    number | null = null;

  for (
    let q = 1;
    q <= groupQuarterOfDay;
    q++
  ) {
    if (
      completedQuarters.has(q)
    ) {
      continue;
    }

    missedQuarters.push(q);

    if (
      firstMissingQuarter ===
      null
    ) {
      firstMissingQuarter = q;
    }

    /*
     * IMPORTANT:
     *
     * q === today's group quarter
     * is NOT a past delay.
     *
     * Only earlier obligations count
     * toward severe delay / removal.
     */
    if (
      q < groupQuarterOfDay
    ) {
      pastMissedQuarters.push(
        q
      );
    }
  }

  const hasCompletedToday =
    completedQuarters.has(
      groupQuarterOfDay
    );

  if (
    firstMissingQuarter !== null
  ) {
    return {
      requiredQuarter:
        firstMissingQuarter,

      isBehind:
        firstMissingQuarter <
        groupQuarterOfDay,

      missedQuarters,

      pastMissedQuarters,

      pastMissedQuartersCount:
        pastMissedQuarters.length,

      allCompletedUpToToday:
        false,

      hasCompletedToday,
    };
  }

  return {
    requiredQuarter:
      groupQuarterOfDay,

    isBehind: false,

    missedQuarters: [],

    pastMissedQuarters: [],

    pastMissedQuartersCount:
      0,

    allCompletedUpToToday:
      true,

    hasCompletedToday:
      true,
  };
}


/**
 * Returns all obligation dates from the
 * cycle beginning until target date.
 *
 * Global rest days and «المراجعة البعيدة»
 * days are excluded.
 *
 * While the program is currently paused,
 * dates beginning at paused_at are also
 * excluded.
 */
export function getActiveCycleDates(
  startDateStr: string,
  targetDateStr: string,
  restDays: RestDay[] = [],
  settings?: GroupSettings
): string[] {
  if (targetDateStr < startDateStr) {
    return [];
  }

  /*
   * «المراجعة البعيدة» days are not normal
   * program days either.
   */
  const restDaySet =
    new Set([
      ...restDays.map(
        (r) => r.date
      ),
      ...(settings?.distant_review_dates ||
        []),
    ]);

  const activeDates:
    string[] = [];

  for (
    let dStr = startDateStr;
    dStr <= targetDateStr;
    dStr = addDays(dStr, 1)
  ) {
    if (
      restDaySet.has(dStr)
    ) {
      continue;
    }

    /*
     * Paused dates are not program days — whether the pause
     * is still open or was already resumed.
     */
    if (
      isPausedDate(settings, dStr)
    ) {
      continue;
    }

    activeDates.push(dStr);
  }

  return activeDates;
}


/**
 * The program day (1-based) of a date, or null when the date is
 * not an active program day: rest day, «المراجعة البعيدة» day or
 * paused date. Same source of truth as getActiveCycleDates.
 */
export function programDayOfDate(
  startDateStr: string,
  dateStr: string,
  restDays: RestDay[] = [],
  settings?: GroupSettings
): number | null {
  const index =
    getActiveCycleDates(
      startDateStr,
      dateStr,
      restDays,
      settings
    ).indexOf(dateStr);

  return index < 0 ? null : index + 1;
}


export interface MemberRevisionStatus {
  /*
   * Whether today is an active program day. On rest days
   * and pause days there is NO new revision obligation.
   */
  isTodayProgramDay: boolean;

  /*
   * Past obligation days only.
   * Today is not counted as missed.
   */
  missedRevisionDaysCount:
    number;

  pastMissedRevisionDaysCount:
    number;

  pastMissedDates:
    string[];

  /*
   * This can include today if the member
   * has not reviewed yet today.
   */
  missedDates:
    string[];

  hasReviewedToday:
    boolean;

  totalCompletedRevisions:
    number;

  /*
   * At least one PAST missed day.
   */
  isBehindRevision:
    boolean;

  /*
   * YOUR RULE:
   *
   * Severe delay / eligible for removal
   * begins when THREE PAST obligation
   * days are missing.
   *
   * Example:
   *
   * Day 1 missed
   * Day 2 missed
   * Day 3 missed
   *
   * On Day 4:
   * pastMissedCount = 3
   * => severe = true
   *
   * Day 4 itself is NOT counted yet.
   */
  isSeverelyBehindRevision:
    boolean;
}


/**
 * Calendar date (YYYY-MM-DD) on which a
 * member joined her current batch, from
 * the membership's joined_at timestamp:
 * its Makkah calendar date, the same in
 * every browser, the Edge Functions and
 * SQL (see membershipDate).
 */
export function joinedOnDateFromTimestamp(
  joinedAt?: string | null
): string | undefined {
  if (!joinedAt) {
    return undefined;
  }

  return membershipDate(joinedAt);
}


/**
 * REVIEW LOGIC
 *
 * Every active program day has one
 * review obligation covering up to
 * eight quarters.
 *
 * Only PAST days count toward delay.
 * Today's unfinished review does not
 * count as a missed past day yet.
 *
 * JOIN DATE (new and moved members):
 * revision days BEFORE the member joined
 * her current batch are not owed at all.
 * (Tasmi'a is different: the batch's
 * whole Tasmi'a backlog stays owed — see
 * calculateMemberRequiredQuarter.)
 */
export function calculateMemberRevisionStatus(
  memberId: string,
  activeCycleDates: string[],
  revisionLogs: RevisionLog[],
  todayDateStr: string =
    programDate(),
  joinedOnDate?: string
): MemberRevisionStatus {
  const memberLogs =
    revisionLogs.filter(
      (r) =>
        r.member_id ===
        memberId
    );

  const reviewedDates =
    new Set(
      memberLogs.map(
        (r) => r.date
      )
    );

  const missedDates:
    string[] = [];

  const pastMissedDates:
    string[] = [];

  for (
    const date of
    activeCycleDates
  ) {
    if (
      reviewedDates.has(date)
    ) {
      continue;
    }

    // Before she joined this batch: not owed.
    if (
      joinedOnDate &&
      date < joinedOnDate
    ) {
      continue;
    }

    missedDates.push(date);

    /*
     * Strictly before today.
     *
     * Today's obligation never counts
     * toward removal eligibility.
     */
    if (
      date < todayDateStr
    ) {
      pastMissedDates.push(
        date
      );
    }
  }

  const pastMissedCount =
    pastMissedDates.length;

  const hasReviewedToday =
    reviewedDates.has(
      todayDateStr
    );

  return {
    isTodayProgramDay:
      activeCycleDates.includes(
        todayDateStr
      ),

    missedRevisionDaysCount:
      pastMissedCount,

    pastMissedRevisionDaysCount:
      pastMissedCount,

    pastMissedDates,

    missedDates,

    hasReviewedToday,

    totalCompletedRevisions:
      memberLogs.length,

    isBehindRevision:
      pastMissedCount >= 1,

    /*
     * THREE previous missed days
     * means severe delay.
     */
    isSeverelyBehindRevision:
      pastMissedCount >= 3,
  };
}


/**
 * «المراجعة البعيدة»: is this assignment owed by a member?
 * Its date has come, lies in the cycle and the member had
 * joined her batch by then. A scheduled distant review
 * takes priority: a pause or a rest day on that date does
 * NOT cancel it (only deleting the assignment does). Same
 * rule as public.complete_distant_review.
 */
export function isDistantReviewOwed(
  assignment: Pick<DistantReviewAssignment, 'review_date'>,
  settings: GroupSettings,
  _restDays: RestDay[],
  todayDateStr: string,
  joinedOnDate?: string
): boolean {
  const d = assignment.review_date;

  if (
    d > todayDateStr ||
    d < settings.start_date
  ) {
    return false;
  }

  return !(
    joinedOnDate &&
    d < joinedOnDate
  );
}


export interface MemberDistantReviewStatus {
  /** Today's assignment when it is owed by the member (completed or not). */
  todayAssignment: DistantReviewAssignment | null;
  hasCompletedToday: boolean;
  /** Owed assignments of past dates that are not completed, oldest first. */
  overdue: DistantReviewAssignment[];
  overdueCount: number;
  /** Everything still to do: overdue ones, then today's if not completed. */
  outstanding: DistantReviewAssignment[];
  completionByAssignment: Map<string, DistantReviewCompletion>;
}


/**
 * A member's distant-review obligations. Identity is
 * assignment_id + member_id: each scheduled day is its own
 * obligation (never merged with another, even with an
 * overlapping range) and a completion settles exactly that
 * one, forever. Pass the ACTIVE cycle's assignments.
 */
export function calculateMemberDistantReviewStatus(
  memberId: string,
  assignments: DistantReviewAssignment[],
  completions: DistantReviewCompletion[],
  settings: GroupSettings,
  restDays: RestDay[],
  todayDateStr: string,
  joinedOnDate?: string
): MemberDistantReviewStatus {
  const completionByAssignment =
    new Map<string, DistantReviewCompletion>();

  for (const c of completions) {
    if (c.member_id === memberId) {
      completionByAssignment.set(
        c.assignment_id,
        c
      );
    }
  }

  const owed = assignments
    .filter((a) =>
      isDistantReviewOwed(
        a,
        settings,
        restDays,
        todayDateStr,
        joinedOnDate
      )
    )
    .sort((a, b) =>
      a.review_date.localeCompare(
        b.review_date
      )
    );

  const todayAssignment =
    owed.find(
      (a) =>
        a.review_date ===
        todayDateStr
    ) || null;

  const hasCompletedToday =
    !!todayAssignment &&
    completionByAssignment.has(
      todayAssignment.id
    );

  const overdue = owed.filter(
    (a) =>
      a.review_date < todayDateStr &&
      !completionByAssignment.has(a.id)
  );

  return {
    todayAssignment,
    hasCompletedToday,
    overdue,
    overdueCount: overdue.length,
    outstanding:
      todayAssignment &&
      !hasCompletedToday
        ? [...overdue, todayAssignment]
        : overdue,
    completionByAssignment,
  };
}


export interface WeekRange {
  startDate: string;

  endDate: string;

  todayDate: string;

  daysPassedInWeek: number;

  activeRecitationDaysThisWeek:
    string[];
}


/**
 * Current statistics week:
 * Saturday → Friday.
 */
export function getCurrentWeekRange(
  todayDateStr: string =
    programDate(),
  settingsStartDate?: string,
  restDays: RestDay[] = [],
  // «المراجعة البعيدة» dates: no normal recitation is due on them either.
  distantReviewDates: string[] = []
): WeekRange {
  // weekday: 0 = Sunday … 6 = Saturday
  const daysSinceSaturday =
    (weekdayOf(todayDateStr) + 1) % 7;

  const startDate =
    addDays(
      todayDateStr,
      -daysSinceSaturday
    );

  const endDate =
    addDays(startDate, 6);

  const daysPassed =
    daysSinceSaturday + 1;

  const activeRecitationDaysThisWeek:
    string[] = [];

  const restDaySet =
    new Set([
      ...restDays.map(
        (r) => r.date
      ),
      ...distantReviewDates,
    ]);

  const effectiveStart =
    settingsStartDate ||
    startDate;

  for (
    let i = 0;
    i < daysPassed;
    i++
  ) {
    const dStr =
      addDays(startDate, i);

    if (
      dStr <= todayDateStr &&
      dStr >= effectiveStart &&
      !restDaySet.has(dStr)
    ) {
      activeRecitationDaysThisWeek.push(
        dStr
      );
    }
  }

  return {
    startDate,
    endDate,
    todayDate:
      todayDateStr,

    daysPassedInWeek:
      daysPassed,

    activeRecitationDaysThisWeek,
  };
}


/**
 * Umm al-Qura Hijri date.
 */
export function getHijriDate(
  dateStr?: string
): string {
  try {
    let date: Date;

    if (
      dateStr &&
      /^\d{4}-\d{2}-\d{2}$/.test(
        dateStr
      )
    ) {
      const parts =
        dateStr.split('-');

      date = new Date(
        Number(parts[0]),
        Number(parts[1]) - 1,
        Number(parts[2]),
        12,
        0,
        0
      );
    } else {
      date = new Date();
    }

    const formatter =
      new Intl.DateTimeFormat(
        'ar-SA-u-ca-islamic-umalqura',
        {
          weekday: 'long',
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        }
      );

    let formatted =
      formatter.format(date);

    formatted =
      formatted.replace(
        /\s+هـ$/,
        'هـ'
      );

    if (
      !formatted.includes('هـ')
    ) {
      formatted =
        `${formatted}هـ`;
    }

    return formatted;
  } catch (error) {
    console.error(
      'Failed to format Hijri date:',
      error
    );

    return '';
  }
}


export interface ListenerStatsItem {
  user: User;

  timesListened: number;
}


/**
 * Listening leaderboard.
 *
 * One submitted recitation =
 * one listening credit for the listener.
 *
 * Therefore:
 *
 * 3 quarters submitted in one call
 * = 3 forms
 * = 3 listening credits.
 */
export function calculateListenersLeaderboard(
  activeMembers: User[],
  recitations:
    RecitationLog[],
  startDate?: string,
  endDate?: string
): ListenerStatsItem[] {
  const filteredRecitations =
    recitations.filter(
      (r) => {
        if (
          !r.listener_id
        ) {
          return false;
        }

        const reciterId =
          r.member_id ||
          r.reciter_id;

        /*
         * Do not award listening credit
         * for listening to oneself.
         */
        if (
          reciterId ===
          r.listener_id
        ) {
          return false;
        }

        if (
          startDate &&
          r.date < startDate
        ) {
          return false;
        }

        if (
          endDate &&
          r.date > endDate
        ) {
          return false;
        }

        return true;
      }
    );

  const countsMap =
    new Map<
      string,
      number
    >();

  for (
    const r of
    filteredRecitations
  ) {
    if (
      !r.listener_id
    ) {
      continue;
    }

    countsMap.set(
      r.listener_id,

      (
        countsMap.get(
          r.listener_id
        ) || 0
      ) + 1
    );
  }

  const list:
    ListenerStatsItem[] =
    activeMembers.map(
      (member) => ({
        user: member,

        timesListened:
          countsMap.get(
            member.id
          ) || 0,
      })
    );

  list.sort(
    (a, b) => {
      if (
        b.timesListened !==
        a.timesListened
      ) {
        return (
          b.timesListened -
          a.timesListened
        );
      }

      return a.user.name
        .localeCompare(
          b.user.name,
          'ar'
        );
    }
  );

  return list;
}


/**
 * Total listening credits for one member.
 */
export function calculateUserListeningCount(
  userId: string,
  recitations:
    RecitationLog[],
  startDate?: string,
  endDate?: string
): number {
  return recitations.filter(
    (r) => {
      if (
        r.listener_id !==
        userId
      ) {
        return false;
      }

      const reciterId =
        r.member_id ||
        r.reciter_id;

      if (
        reciterId === userId
      ) {
        return false;
      }

      if (
        startDate &&
        r.date < startDate
      ) {
        return false;
      }

      if (
        endDate &&
        r.date > endDate
      ) {
        return false;
      }

      return true;
    }
  ).length;
}