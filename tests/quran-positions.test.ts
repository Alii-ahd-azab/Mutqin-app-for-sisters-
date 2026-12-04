// Canonical Qur'an positions: the 604-page Madinah Mushaf mapping, the 240 program quarters and the
// generated boundary data (TS and SQL) are pinned, so an accidental dataset change fails the suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import mushafLines from '../supabase/functions/_shared/data/mushafLines.json' with { type: 'json' };
import quranQuarters from '../supabase/functions/_shared/data/quranQuarters.json' with { type: 'json' };
import {
  END_SEQ,
  PAGE_STARTS,
  PROGRAM_START_SEQ,
  QUARTER_STARTS,
  ayahOfSeq,
  isStartBoundary,
  mergeRanges,
  openingWords,
  pageOfSeq,
  pageStartSeq,
  quarterEndSeq,
  quarterOfSeq,
  quarterStartSeq,
  rangesCover,
  seqOfAyah,
} from '../supabase/functions/_shared/logic/quranPositions.ts';

const ayat = mushafLines as { surah: number; ayah: number; page: number; page_end: number; surah_name: string }[];
const sha = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);

test('dataset: 6236 ayat, 114 suras, 604 pages, no ayah crosses a page, pages monotonic', () => {
  assert.equal(ayat.length, 6236);
  assert.equal(new Set(ayat.map((a) => a.surah)).size, 114);
  assert.equal(new Set(ayat.map((a) => a.page)).size, 604);
  assert.ok(ayat.every((a) => a.page === a.page_end));
  assert.ok(ayat.every((a, i) => i === 0 || a.page >= ayat[i - 1].page));
});

test('page table pinned (604 starts; verified against Tanzil, see data/README.md)', () => {
  assert.equal(PAGE_STARTS.length, 604);
  // Derived independently from mushafLines.json …
  const derived: number[] = [];
  ayat.forEach((a, i) => {
    if (derived[a.page - 1] === undefined) derived[a.page - 1] = i + 1;
  });
  assert.deepEqual([...PAGE_STARTS], derived);
  // … and pinned: a change of the page mapping must be deliberate.
  assert.equal(sha(PAGE_STARTS), 'dbfa02ea18d53ffd');
  assert.equal(sha(QUARTER_STARTS), '98132ea9855a12d2');
  // Spot checks (sura:ayah of well-known page starts of the Madinah Mushaf).
  const at = (p: number) => {
    const r = ayahOfSeq(pageStartSeq(p));
    return `${r.surah}:${r.ayah}`;
  };
  assert.equal(at(1), '1:1');
  assert.equal(at(2), '2:1');
  assert.equal(at(3), '2:6');
  assert.equal(at(50), '3:1');
  assert.equal(at(100), '4:135');
  assert.equal(at(103), '4:155');
  assert.equal(at(262), '15:1');
  assert.equal(at(282), '17:1');
  assert.equal(at(582), '78:1');
  assert.equal(at(604), '112:1');
});

test('quarter table: quarter 1 = al-Baqarah 1 (seq 8), quarters match quranQuarters.json, quarter 240 ends at END', () => {
  assert.equal(QUARTER_STARTS.length, 240);
  assert.equal(quarterStartSeq(1), PROGRAM_START_SEQ);
  assert.equal(PROGRAM_START_SEQ, seqOfAyah(2, 1));
  for (const q of quranQuarters as { quarter: number; surahNumber: number; ayahNumber: number }[])
    assert.equal(quarterStartSeq(q.quarter), seqOfAyah(q.surahNumber, q.ayahNumber), `quarter ${q.quarter}`);
  assert.equal(quarterEndSeq(240), END_SEQ);
  assert.equal(quarterOfSeq(7), 0, 'al-Fatiha is before program quarter 1');
  assert.equal(quarterOfSeq(8), 1);
});

test('page P = [first ayah of P, first ayah of P+1): page 1, page 100–102, page 604 ends at END', () => {
  assert.deepEqual([pageStartSeq(1), pageStartSeq(2)], [1, 8]);
  assert.deepEqual([pageStartSeq(100), pageStartSeq(103)], [628, 648]);
  assert.equal(pageStartSeq(604), 6222);
  assert.equal(pageStartSeq(605), END_SEQ);
  assert.equal(pageOfSeq(1), 1);
  assert.equal(pageOfSeq(7), 1);
  assert.equal(pageOfSeq(8), 2);
  assert.equal(pageOfSeq(6236), 604);
  const last = ayahOfSeq(6236);
  assert.deepEqual([last.surah, last.ayah, last.page], [114, 6, 604]);
});

test('seq ↔ sura:ayah round trip for every ayah; boundaries have opening words', () => {
  ayat.forEach((a, i) => {
    const r = ayahOfSeq(i + 1);
    assert.equal(`${r.surah}:${r.ayah}:${r.page}:${r.surahName}`, `${a.surah}:${a.ayah}:${a.page}:${a.surah_name}`);
    assert.equal(seqOfAyah(a.surah, a.ayah), i + 1);
  });
  for (const s of [...PAGE_STARTS, ...QUARTER_STARTS]) {
    assert.ok(isStartBoundary(s));
    assert.ok(openingWords(s).length > 0, `opening words of ${s}`);
  }
  assert.equal(isStartBoundary(9), false);
});

test('coverage helpers: merged ranges and full coverage', () => {
  const m = mergeRanges([[10, 20], [20, 25], [30, 40], [5, 12]]);
  assert.deepEqual(m, [[5, 25], [30, 40]]);
  assert.ok(rangesCover(m, 6, 25));
  assert.ok(!rangesCover(m, 6, 26));
  assert.ok(!rangesCover(m, 24, 31));
});

test('SQL boundary arrays (migration) are exactly the generated data', () => {
  const sql = fs.readFileSync('supabase/migrations/20261204120000_quran_positions.sql', 'utf8');
  const arrays = [...sql.matchAll(/array\[([\d,]+)\]::integer\[\]/g)].map((m) => m[1].split(',').map(Number));
  assert.deepEqual(arrays[0], [...PAGE_STARTS, END_SEQ]);
  assert.deepEqual(arrays[1], [...QUARTER_STARTS, END_SEQ]);
  const generated = fs.readFileSync('supabase/functions/_shared/data/quranBoundaries.sql', 'utf8');
  assert.ok(generated.includes(`array[${[...PAGE_STARTS, END_SEQ].join(',')}]`));
});
