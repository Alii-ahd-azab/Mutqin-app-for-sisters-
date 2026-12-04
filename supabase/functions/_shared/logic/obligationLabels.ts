// Arabic wording of Qur'an ranges and obligations (pure TypeScript, bundled by Vite and Deno).
// A range is [startSeq, endSeq): "ابدئي من" its first ayah, "توقفي عند" the first ayah after it.

import {
  END_SEQ,
  ayahOfSeq,
  isUnitBoundary,
  openingWords,
  pageOfSeq,
  quarterOfSeq,
  type QuranUnit,
} from './quranPositions.ts';
import type { Obligation } from './programPlan.ts';

/** «صفحة واحدة / صفحتان / 3 صفحات / 11 صفحة», «ربع واحد / ربعان / 3 أرباع / 11 ربعًا». */
export function arabicAmount(n: number, unit: QuranUnit): string {
  if (unit === 'page') {
    if (n === 1) return 'صفحة واحدة';
    if (n === 2) return 'صفحتان';
    return n <= 10 ? `${n} صفحات` : `${n} صفحة`;
  }
  if (n === 1) return 'ربع واحد';
  if (n === 2) return 'ربعان';
  return n <= 10 ? `${n} أرباع` : `${n} ربعًا`;
}

/** «صفحة / ربع» per program day, for settings summaries: «صفحتان يوميًا». */
export function dailyAmountLabel(n: number, unit: QuranUnit): string {
  return `${arabicAmount(n, unit)} يوميًا`;
}

const unitOf = (unit: QuranUnit, seq: number) => (unit === 'page' ? pageOfSeq(seq) : quarterOfSeq(seq));

/**
 * Title of a range in its unit:
 *   «صفحة 125», «الصفحات 125–127», «الربع رقم 12», «الأرباع 12–14»,
 *   a partial first unit after a change: «بقية الصفحة 144», «من بقية الصفحة 144 إلى الصفحة 146».
 */
export function rangeTitle(startSeq: number, endSeq: number, unit: QuranUnit): string {
  const first = unitOf(unit, startSeq);
  const last = unitOf(unit, endSeq - 1);
  const partialStart = !isUnitBoundary(unit, startSeq);
  const partialEnd = endSeq !== END_SEQ && !isUnitBoundary(unit, endSeq);
  const one = unit === 'page' ? 'الصفحة' : 'الربع';
  const many = unit === 'page' ? 'الصفحات' : 'الأرباع';
  if (first === last) {
    if (partialStart) return `بقية ${one} ${first}`;
    if (partialEnd) return `أول ${one} ${first}`;
    return unit === 'page' ? `صفحة ${first}` : `الربع رقم ${first}`;
  }
  if (partialStart || partialEnd) {
    return `من ${partialStart ? 'بقية ' : ''}${one} ${first} إلى ${partialEnd ? 'أثناء ' : ''}${one} ${last}`;
  }
  return `${many} ${first}–${last}`;
}

export function obligationTitle(ob: Pick<Obligation, 'startSeq' | 'endSeq' | 'unit'>): string {
  return rangeTitle(ob.startSeq, ob.endSeq, ob.unit);
}

/** Short form for buttons / badges: «الربع 12», «صفحة 125», «الصفحات 125–127». */
export function obligationShort(ob: Pick<Obligation, 'startSeq' | 'endSeq' | 'unit'>): string {
  return obligationTitle(ob).replace('الربع رقم', 'الربع');
}

export interface SeqBound {
  surahName: string;
  surahNumber: number;
  ayahNumber: number;
  page: number;
  ayahText: string;
  /** «سورة البقرة - الآية 26» */
  label: string;
  isEndNotice?: boolean;
}

export interface SeqBounds {
  start: SeqBound;
  stop: SeqBound;
}

/** «ابدئي من» (first ayah) and «توقفي عند» (first ayah after the range, or the end of the Qur'an). */
export function rangeBounds(startSeq: number, endSeq: number): SeqBounds {
  const s = ayahOfSeq(startSeq);
  const start: SeqBound = {
    surahName: s.surahName,
    surahNumber: s.surah,
    ayahNumber: s.ayah,
    page: s.page,
    ayahText: openingWords(startSeq),
    label: `سورة ${s.surahName} - الآية ${s.ayah}`,
  };
  if (endSeq >= END_SEQ) {
    return {
      start,
      stop: {
        surahName: 'الناس',
        surahNumber: 114,
        ayahNumber: 6,
        page: 604,
        ayahText: 'مِنَ ٱلْجِنَّةِ وَٱلنَّاسِ',
        label: 'سورة الناس - الآية 6 (ختام المصحف الشريف)',
        isEndNotice: true,
      },
    };
  }
  const e = ayahOfSeq(endSeq);
  return {
    start,
    stop: {
      surahName: e.surahName,
      surahNumber: e.surah,
      ayahNumber: e.ayah,
      page: e.page,
      ayahText: openingWords(endSeq),
      label: `سورة ${e.surahName} - الآية ${e.ayah}`,
    },
  };
}

/** «التكرار 2 من 3» for a chunked revision; '' otherwise. */
export function repetitionLabel(ob: Pick<Obligation, 'repetitionNo' | 'repetitions'>): string {
  if (!ob.repetitions || !ob.repetitionNo) return '';
  return `التكرار ${ob.repetitionNo} من ${ob.repetitions}`;
}

/** Size of a range in its unit (partial units counted as one): used for «الكمية». */
export function rangeUnitCount(startSeq: number, endSeq: number, unit: QuranUnit): number {
  return unitOf(unit, endSeq - 1) - unitOf(unit, startSeq) + 1;
}

/** Missed Tasmi'a days: «3 أرباع فائتة» in the legacy plan (a day = a quarter), «3 أيام تسميع فائتة» otherwise. */
export function missedTasmiaLabel(count: number, legacyQuarters: boolean): string {
  if (legacyQuarters) return `${count} أرباع فائتة`;
  return count <= 10 ? `${count} أيام تسميع فائتة` : `${count} يومًا تسميع فائتًا`;
}
