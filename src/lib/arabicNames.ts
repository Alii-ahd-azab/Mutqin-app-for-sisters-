// Arabic-aware member names for the admins' directory: search normalization, alphabetical sections and
// sorting. Normalization is for MATCHING / SORTING only — stored names are never changed.

/** The rail's Arabic letters, in alphabetical (alifbāʾī) order. */
export const ARABIC_LETTERS = [
  'ا', 'ب', 'ت', 'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز', 'س', 'ش', 'ص',
  'ض', 'ط', 'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي',
] as const;
/** Latin names (one section, labelled A–Z) and everything else (#). */
export const LATIN_SECTION = 'A–Z';
export const OTHER_SECTION = '#';
export const ALL_SECTIONS: readonly string[] = [...ARABIC_LETTERS, LATIN_SECTION, OTHER_SECTION];

const DIACRITICS = /[ؐ-ًؚ-ٰٟۖ-ۭـ]/g; // harakat, Qur'anic marks, tatweel
const ARABIC_INDIC = /[٠-٩۰-۹]/g;

/**
 * Search / sort key: no diacritics or tatweel, أ إ آ ٱ → ا, ى → ي, ة → ه, ؤ → و, ئ → ي, single spaces,
 * Latin lower-cased, Arabic-Indic digits → 0-9.
 */
export function normalizeArabic(s: string): string {
  return (s || '')
    .normalize('NFC')
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ء/g, '')
    .replace(ARABIC_INDIC, (d) => String((d.charCodeAt(0) & 0xf) % 10))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Digits only (phone matching): Arabic-Indic digits converted, everything else dropped. */
export function phoneDigits(s: string): string {
  return (s || '').replace(ARABIC_INDIC, (d) => String((d.charCodeAt(0) & 0xf) % 10)).replace(/\D/g, '');
}

/** The rail section of a name: its first letter (normalized), A–Z for Latin, # otherwise. */
export function sectionOf(name: string): string {
  const n = normalizeArabic(name);
  const ch = n.charAt(0);
  if ((ARABIC_LETTERS as readonly string[]).includes(ch)) return ch;
  if (/[a-z]/.test(ch)) return LATIN_SECTION;
  return OTHER_SECTION;
}

const collator = new Intl.Collator('ar', { sensitivity: 'base', numeric: true, ignorePunctuation: true });

export interface NameKey {
  section: string;
  sectionIndex: number;
  key: string;
  /** Normalized name, and the same without spaces («عبد الله» = «عبدالله»). */
  norm: string;
  compact: string;
  phone: string;
}

export function nameKey(name: string, phone = ''): NameKey {
  const norm = normalizeArabic(name);
  const section = sectionOf(name);
  return { section, sectionIndex: ALL_SECTIONS.indexOf(section), key: norm, norm, compact: norm.replace(/ /g, ''), phone: phoneDigits(phone) };
}

/** Alphabetical order: section (rail order), then Arabic-aware collation of the normalized name. */
export function compareNames(a: { key: NameKey; name: string; id: string }, b: { key: NameKey; name: string; id: string }): number {
  return (
    a.key.sectionIndex - b.key.sectionIndex ||
    collator.compare(a.key.key, b.key.key) ||
    collator.compare(a.name, b.name) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Does a member match the query? Every word of the (normalized) query must occur in the name, in any
 * order; the query without spaces may also match the name without spaces. 3+ digits also search the
 * phone (when the phone may be shown).
 */
export function matchesQuery(key: NameKey, query: string, allowPhone = true): boolean {
  const q = normalizeArabic(query);
  if (!q) return true;
  const words = q.split(' ');
  if (words.every((w) => key.norm.includes(w))) return true;
  if (key.compact.includes(q.replace(/ /g, ''))) return true;
  const digits = phoneDigits(query);
  return allowPhone && digits.length >= 3 && digits.length === q.replace(/[\s+-]/g, '').length && key.phone.includes(digits);
}
