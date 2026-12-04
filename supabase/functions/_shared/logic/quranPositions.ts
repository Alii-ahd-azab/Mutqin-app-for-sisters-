// Canonical Qur'an positions of Mutqin (pure TypeScript, bundled by Vite and Deno).
//
// seq = the global ayah number (1 = al-Fatiha 1 … 6236 = an-Nas 6) and END_SEQ = 6237. Every Tasmi'a /
// revision obligation is a half-open range [start_seq, end_seq). Pages (604, Madinah Mushaf) and program
// quarters (240, quarter 1 = al-Baqarah 1) both resolve to these positions, so switching units never
// skips or repeats content. Data: ../data/quranBoundaries.json (see ../data/README.md).
// The database has the same page / quarter start arrays (app_private.quran_*_starts()).

import boundaries from '../data/quranBoundaries.json' with { type: 'json' };

export type QuranUnit = 'quarter' | 'page';

export const TOTAL_AYAT = 6236;
export const END_SEQ = 6237;
export const TOTAL_PAGES = 604;
export const TOTAL_QUARTERS = 240;
/** Where every existing cycle starts: program quarter 1 = al-Baqarah 1 (page 2). */
export const PROGRAM_START_SEQ = 8;

const data = boundaries as unknown as {
  surahs: [string, number, number][];
  pageStarts: number[];
  quarterStarts: number[];
  openings: Record<string, string>;
};

/** First ayah (seq) of page p (1..604); index 0 = page 1. */
export const PAGE_STARTS: readonly number[] = data.pageStarts;
/** First ayah (seq) of program quarter q (1..240); index 0 = quarter 1. */
export const QUARTER_STARTS: readonly number[] = data.quarterStarts;

const PAGE_BOUNDARIES: readonly number[] = [...PAGE_STARTS, END_SEQ];
const QUARTER_BOUNDARIES: readonly number[] = [...QUARTER_STARTS, END_SEQ];

/** The unit's start positions followed by END_SEQ (strictly increasing). */
export function unitBoundaries(unit: QuranUnit): readonly number[] {
  return unit === 'page' ? PAGE_BOUNDARIES : QUARTER_BOUNDARIES;
}

/** Index of the first boundary strictly greater than seq (binary search). */
export function firstBoundaryAfter(b: readonly number[], seq: number): number {
  let lo = 0;
  let hi = b.length - 1;
  if (b[hi] <= seq) return b.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (b[mid] > seq) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function pageStartSeq(page: number): number {
  return page >= TOTAL_PAGES + 1 ? END_SEQ : PAGE_STARTS[page - 1];
}

export function quarterStartSeq(quarter: number): number {
  return quarter >= TOTAL_QUARTERS + 1 ? END_SEQ : QUARTER_STARTS[quarter - 1];
}

/** First ayah AFTER quarter q (its stopping boundary). */
export function quarterEndSeq(quarter: number): number {
  return quarterStartSeq(quarter + 1);
}

/** Page (1..604) containing seq; END_SEQ → 605. */
export function pageOfSeq(seq: number): number {
  return firstBoundaryAfter(PAGE_BOUNDARIES, seq);
}

/** Program quarter (1..240) containing seq; 0 for al-Fatiha (before quarter 1); END_SEQ → 241. */
export function quarterOfSeq(seq: number): number {
  return firstBoundaryAfter(QUARTER_BOUNDARIES, seq);
}

export function isUnitBoundary(unit: QuranUnit, seq: number): boolean {
  const b = unitBoundaries(unit);
  const i = firstBoundaryAfter(b, seq) - 1;
  return i >= 0 && b[i] === seq;
}

/** A valid starting position: the first ayah of a page or of a quarter. */
export function isStartBoundary(seq: number): boolean {
  return seq >= 1 && seq < END_SEQ && (isUnitBoundary('page', seq) || isUnitBoundary('quarter', seq));
}

export interface AyahRef {
  seq: number;
  surah: number;
  surahName: string;
  ayah: number;
  page: number;
}

/** Sura / ayah / page of a position (seq 1..6236). */
export function ayahOfSeq(seq: number): AyahRef {
  const s = Math.min(TOTAL_AYAT, Math.max(1, seq));
  let lo = 0;
  let hi = data.surahs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (data.surahs[mid][1] <= s) lo = mid;
    else hi = mid - 1;
  }
  const [name, first] = data.surahs[lo];
  return { seq: s, surah: lo + 1, surahName: name, ayah: s - first + 1, page: pageOfSeq(s) };
}

/** Global seq of sura:ayah (undefined when it does not exist). */
export function seqOfAyah(surah: number, ayah: number): number | undefined {
  const s = data.surahs[surah - 1];
  if (!s || ayah < 1 || ayah > s[2]) return undefined;
  return s[1] + ayah - 1;
}

/** Opening words of a boundary ayah (page / quarter starts); '' when not a boundary. */
export function openingWords(seq: number): string {
  return data.openings[String(seq)] || '';
}

/** Ranges [start, end) whose union is computed; returns merged, sorted, non-overlapping ranges. */
export function mergeRanges(ranges: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = ranges.filter(([s, e]) => e > s).map(([s, e]) => [s, e] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Does the union of the ranges cover [start, end) entirely? */
export function rangesCover(merged: readonly (readonly [number, number])[], start: number, end: number): boolean {
  if (end <= start) return true;
  return merged.some(([s, e]) => s <= start && e >= end);
}

/** Canonical range of a legacy quarter-numbered record (quarter q = program day q). */
export function legacyQuarterRange(quarter: number): [number, number] {
  return [quarterStartSeq(quarter), quarterEndSeq(quarter)];
}
