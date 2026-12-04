# Qur'an data of Mutqin

All Qur'an data is local. Nothing is fetched from a remote API at runtime, and nothing here changes the
Qur'an text or the Mushaf page mapping.

| File | Content | Used by |
|---|---|---|
| `mushafLines.json` | 6236 ayat of the Madinah Mushaf (Hafs, 15 lines, 604 pages): sura, ayah, sura name, text, page, first/last line | peer-test generator (Edge Function only), dataset tests |
| `quranQuarters.json` | the 240 program quarters (رُبع الحزب): juz, hizb, first ayah, page, opening words | web app, Edge Functions |
| `quranBoundaries.json` | **generated**: sura table, first ayah (`seq`) of every page and quarter, opening words of every such ayah | web app, Edge Functions (`logic/quranPositions.ts`) |
| `quranBoundaries.sql` | **generated**: the page / quarter start arrays as SQL literals (pasted into migration `20261204120000_quran_positions.sql`) | database |

Regenerate the generated files with `node scripts/build-quran-positions.mjs` (the build fails if an
ayah crosses a page, if pages are not monotonic or if a page has no starting ayah).

## Canonical position

* `seq` = the global ayah number: 1 = al-Fatiha 1 … 6236 = an-Nas 6. `END = 6237`.
* Every obligation is a half-open range `[start_seq, end_seq)`: start at the first ayah, stop
  immediately before `end_seq`.
* Page `P` = `[first ayah of page P, first ayah of page P+1)`; page 604 ends at `END`.
* Quarter `q` = `[first ayah of quarter q, first ayah of quarter q+1)`; quarter 240 ends at `END`.
* Program quarter 1 starts at **al-Baqarah 1** (seq 8), as Mutqin has always defined it; al-Fatiha
  (page 1, seq 1–7) belongs to no program quarter.

## Source and verification

* Page mapping: the 604-page Madinah Mushaf (King Fahd Complex print, Hafs). Every one of the 604 page
  starts in `mushafLines.json` was checked against the independent page table of Tanzil
  (`tanzil.net/res/text/metadata/quran-data.js`, "Quran Metadata ver 1.0", © Tanzil.info,
  Creative Commons Attribution 3.0): 604 / 604 identical (verified 2026-12-04).
* Quarter starts: quarters 2–240 are identical to Tanzil's `HizbQaurter` table; quarter 1 differs on
  purpose (Tanzil starts it at al-Fatiha 1, Mutqin at al-Baqarah 1).
* `tests/quran-positions.test.ts` pins the derived page and quarter tables (checksums and spot
  checks), so an accidental change of the dataset fails the test suite.
