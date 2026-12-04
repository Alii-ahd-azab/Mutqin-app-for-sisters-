// Members directory: Arabic search normalization (matching only), alphabetical sections and sorting,
// phone search; plus the notification wording/keys of the daily-amount and auto-elimination changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_SECTIONS, compareNames, matchesQuery, nameKey, normalizeArabic, phoneDigits, sectionOf } from '../src/lib/arabicNames.ts';
import { buildMemberNotifications } from '../supabase/functions/_shared/logic/notifications.ts';

const sortNames = (names: string[]) =>
  names.map((n, i) => ({ id: String(i), name: n, key: nameKey(n) })).sort(compareNames).map((x) => x.name);

test('normalization is for matching only: diacritics, tatweel, alef/hamza forms, ى/ي, ة/ه, spaces', () => {
  assert.equal(normalizeArabic('  أَحْمَـــد   '), 'احمد');
  assert.equal(normalizeArabic('إيمان'), 'ايمان');
  assert.equal(normalizeArabic('آمنة'), 'امنه');
  assert.equal(normalizeArabic('ٱلهدى'), 'الهدي');
  assert.equal(normalizeArabic('رؤى'), 'روي');
  assert.equal(normalizeArabic('Sarah  ADAMS'), 'sarah adams');
  assert.equal(phoneDigits('٠١٠-١٢٣ ٤٥'), '01012345');
  const name = 'عائشة';
  normalizeArabic(name);
  assert.equal(name, 'عائشة', 'the stored name is never modified');
});

test('search: every word in any order, compact names, diacritics, phone digits only when allowed', () => {
  const k = nameKey('هبة الله عبد الرحمن', '01012345678');
  assert.ok(matchesQuery(k, 'هبه'));
  assert.ok(matchesQuery(k, 'الرحمن هبة'));
  assert.ok(matchesQuery(k, 'هبةالله'));
  assert.ok(matchesQuery(k, 'عبدالرحمن'));
  assert.ok(matchesQuery(k, 'هِبَة'));
  assert.ok(!matchesQuery(k, 'مريم'));
  assert.ok(matchesQuery(k, '2345'));
  assert.ok(matchesQuery(k, '٠١٠١٢'));
  assert.ok(!matchesQuery(k, '2345', false), 'admin phones are not searchable');
  assert.ok(!matchesQuery(k, '12'), 'fewer than 3 digits never match a phone');
  assert.ok(matchesQuery(k, ''));
});

test('sections: Arabic first letters (hamza forms under ا), A–Z for Latin, # for the rest', () => {
  assert.equal(sectionOf('أسماء'), 'ا');
  assert.equal(sectionOf('إيمان'), 'ا');
  assert.equal(sectionOf('آمنة'), 'ا');
  assert.equal(sectionOf('يسرا'), 'ي');
  assert.equal(sectionOf('Sarah'), 'A–Z');
  assert.equal(sectionOf('٣ تجربة'), '#');
  assert.equal(sectionOf(''), '#');
  assert.equal(ALL_SECTIONS.length, 30);
  assert.deepEqual(ALL_SECTIONS.slice(0, 4), ['ا', 'ب', 'ت', 'ث']);
  assert.deepEqual(ALL_SECTIONS.slice(-5), ['ه', 'و', 'ي', 'A–Z', '#']);
});

test('Arabic-aware alphabetical order (not code-point order); Latin after Arabic, # last', () => {
  const sorted = sortNames(['يسرا', 'Sarah', 'بشرى', 'إيمان', 'هدى', 'وفاء', 'ثريا', 'تسنيم', 'آمنة', '٣ تجربة', 'أسماء', 'ali']);
  assert.deepEqual(sorted.slice(0, 3).sort(), ['آمنة', 'أسماء', 'إيمان'].sort());
  assert.deepEqual(sorted.slice(3), ['بشرى', 'تسنيم', 'ثريا', 'هدى', 'وفاء', 'يسرا', 'ali', 'Sarah', '٣ تجربة']);
  // Code-point order would put إ (U+0625) before ا (U+0627); alphabetically «ابتسام» < «إيمان».
  assert.deepEqual(['إيمان', 'ابتسام'].sort(), ['إيمان', 'ابتسام'], 'plain JS sort (the wrong order)');
  assert.deepEqual(sortNames(['إيمان', 'ابتسام']), ['ابتسام', 'إيمان']);
});

test('notifications: the Tasmi\'a warning names the obligation; keys stay per program day', () => {
  const base = {
    batchId: 'b', today: '2026-12-10', isActive: true, hasStarted: true, isCompleted: false, isRestDay: false,
    revision: { pastMissedDates: [] }, distant: { overdue: [], todayAssignment: null, hasCompletedToday: false },
  };
  const legacy = buildMemberNotifications({ ...base, tasmia: { pastMissedCount: 1, requiredQuarter: 7 } });
  assert.match(legacy[0].body, /الربع 7/);
  const page = buildMemberNotifications({ ...base, tasmia: { pastMissedCount: 1, requiredQuarter: 7, requiredLabel: 'صفحة 8' } });
  assert.match(page[0].body, /صفحة 8/);
  assert.equal(page[0].key, legacy[0].key, 'same key (program day 7): seen/archived state survives');
});

test('notifications: «one more NEW missed day» warning only while the automatic rule is close', () => {
  const base = {
    batchId: 'b', today: '2026-12-10', isActive: true, hasStarted: true, isCompleted: false, isRestDay: false,
    tasmia: { pastMissedCount: 4, requiredQuarter: 3 }, revision: { pastMissedDates: [] },
    distant: { overdue: [], todayAssignment: null, hasCompletedToday: false },
  };
  assert.equal(buildMemberNotifications({ ...base, autoElimination: { tasmiaNew: 1, revisionNew: 0, threshold: 3 } }).some((n) => n.kind === 'auto-elimination-risk'), false);
  const near = buildMemberNotifications({ ...base, autoElimination: { tasmiaNew: 2, revisionNew: 0, threshold: 3 } }).find((n) => n.kind === 'auto-elimination-risk');
  assert.ok(near && near.urgent && /التسميع/.test(near.body));
  assert.equal(buildMemberNotifications({ ...base, autoElimination: null }).some((n) => n.kind === 'auto-elimination-risk'), false, 'rule off: no warning');
});
