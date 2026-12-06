// Browser regression test for the member directory's alphabet rail (Vite dev server tests/e2e/vite.config.ts +
// the in-memory Supabase stand-in; no network, no production data). Several letters hold 8 members each, and
// every jump — tap or drag, downward and UPWARD — must land on the BEGINNING of the chosen section: its heading
// at the scroll offset under the sticky page header and its first member right below it (not the section's
// last member, which is where a sticky heading of an already-passed section sits).
//
//   npx vite --config tests/e2e/vite.config.ts --port 4174 --strictPort      (separate terminal)
//   PLAYWRIGHT_PATH=<playwright package dir> node tests/e2e/browser-e2e-alphabet-rail.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const APP = process.env.APP_URL || 'http://localhost:4174/';

const results = [];
const record = (check, ok, detail = '') => {
  results.push({ check, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}${detail ? `  (${detail})` : ''}`);
};

const START = '2026-12-01';
const NOON = new Date(Date.parse('2026-12-10T12:00:00Z') - 2 * 3600_000);
const MASTER = 'u-master';
const BATCH = 'b-a';
const CYCLE = 'c-a';
// 8 members per letter: big sections, so landing on the section's end is clearly distinguishable.
const FIRST_NAMES = { ا: 'أسماء', ب: 'بشرى', ح: 'حنان', س: 'سارة', ع: 'عائشة', م: 'مريم', ي: 'يسرا' };
const SECOND_NAMES = ['إبراهيم', 'خالد', 'زياد', 'طارق', 'كريم', 'ماجد', 'نبيل', 'هشام'];

function world() {
  const p = (id, full_name, phone, role, is_master_admin = false) => ({
    id, full_name, phone, role, active: true, created_at: '2026-11-01T00:00:00Z', deactivated_at: null, is_master_admin,
  });
  const members = [];
  let n = 0;
  for (const first of Object.values(FIRST_NAMES))
    for (const second of SECOND_NAMES) members.push(p(`u-${++n}`, `${first} ${second}`, `010${String(10000000 + n)}`, 'member'));
  const empty = ['tasmia_submissions', 'review_confirmations', 'group_rest_days', 'program_pauses', 'daily_thoughts', 'peer_tests', 'peer_test_attempts',
    'distant_review_assignments', 'distant_review_completions', 'notification_states', 'admin_notification_batch_subscriptions',
    'admin_alert_dismissals', 'voided_daily_records', 'auto_elimination_batch_config', 'auto_elimination_run_batches', 'auto_elimination_checks',
    'member_status_events', 'auto_elimination_runs', 'program_track_segments'];
  return {
    userId: MASTER,
    tables: {
      profiles: [p(MASTER, 'المشرفة العامة', '01000000001', 'admin', true), ...members],
      batches: [{ id: BATCH, name: 'الدفعة أ', created_at: '2026-11-01T00:00:00Z', archived_at: null }],
      cycles: [{ id: CYCLE, batch_id: BATCH, cycle_number: 1, name: null, starts_on: START, status: 'active', ended_on: null, created_by: null, created_at: '2026-11-01T00:00:00Z' }],
      batch_memberships: members.map((m) => ({ id: `bm-${m.id}`, batch_id: BATCH, user_id: m.id, membership_role: 'member', joined_at: '2026-11-20T09:00:00Z', created_at: '2026-11-20T09:00:00Z' })),
      ...Object.fromEntries(empty.map((t) => [t, []])),
    },
  };
}

const browser = await chromium.launch();
async function open(viewport) {
  const context = await browser.newContext({ locale: 'ar-EG', viewport, timezoneId: 'Europe/London' });
  await context.route(/supabase\.co/, (route) => {
    record('no request reaches Supabase', false, route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => record('no page error', false, e.message));
  await page.clock.install({ time: NOON });
  await page.addInitScript((wd) => {
    window.__E2E_WORLD__ = wd;
    if (!sessionStorage.getItem('e2e.init')) {
      localStorage.clear();
      sessionStorage.setItem('e2e.init', '1');
    }
  }, world());
  await page.goto(APP);
  await page.waitForSelector('#notifications-button', { timeout: 30000 });
  await page.getByRole('button', { name: /إدارة الأخوات/ }).first().click();
  await page.waitForSelector('[data-members-section="ي"]', { timeout: 15000 });
  await page.waitForTimeout(300);
  return { page, context };
}

/** Where the chosen section ended up: heading top, gap to its first member, and which member is at the top. */
const placement = (page, letter) =>
  page.evaluate((l) => {
    const h = document.querySelector(`[data-members-section="${l}"]`);
    const section = h.closest('section');
    const rows = [...section.querySelectorAll('[id^="member-row-"]')];
    const hb = h.getBoundingClientRect();
    const first = rows[0].getBoundingClientRect();
    const last = rows.at(-1).getBoundingClientRect();
    // The member at the top of the viewport (just under the heading).
    const topRow = rows.findIndex((r) => r.getBoundingClientRect().bottom > hb.bottom + 1);
    return {
      headingTop: Math.round(hb.top),
      sectionTop: Math.round(section.getBoundingClientRect().top),
      gapToFirst: Math.round(first.top - hb.bottom),
      firstRowVisible: first.top >= 0 && first.bottom <= window.innerHeight,
      lastRowTop: Math.round(last.top),
      topRowIndex: topRow,
      scrollMarginTop: parseFloat(getComputedStyle(section).scrollMarginTop) || parseFloat(getComputedStyle(h).scrollMarginTop) || 0,
      active: document.querySelector('#members-alphabet-rail [aria-current="true"]')?.getAttribute('data-rail-section') ?? null,
    };
  }, letter);

/** The section starts at its beginning: heading where the scroll offset puts it, first member right below. */
async function expectStart(page, letter, label) {
  const p = await placement(page, letter);
  const ok =
    p.sectionTop === p.headingTop && // the heading is in its natural place (not pinned at the section end)
    Math.abs(p.headingTop - p.scrollMarginTop) <= 4 &&
    p.gapToFirst >= 0 && p.gapToFirst <= 12 &&
    p.firstRowVisible &&
    p.topRowIndex === 0 &&
    p.active === letter;
  record(`${label}: section «${letter}» starts at its beginning`, ok, JSON.stringify(p));
}

const railButton = (page, letter) => page.locator(`#members-alphabet-rail [data-rail-section="${letter}"]`);
const centre = async (page, letter) => {
  const b = await railButton(page, letter).boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
async function drag(page, from, to) {
  const a = await centre(page, from);
  const b = await centre(page, to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(a.x, a.y + ((b.y - a.y) * i) / 12);
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(400);
}
const tapAndSettle = async (page, letter) => {
  await railButton(page, letter).click();
  await page.waitForTimeout(1200); // smooth scrolling
};

try {
  for (const [label, viewport] of [
    ['desktop', { width: 1280, height: 900 }],
    ['mobile', { width: 375, height: 812 }],
  ]) {
    const { page, context } = await open(viewport);
    const counts = await page.locator('[data-members-section]').evaluateAll((els) => els.map((e) => e.closest('section').querySelectorAll('[id^="member-row-"]').length));
    // «ا» may also list the master admin (المشرفة العامة).
    record(`${label}: several sections of 8+ members`, counts.length === 7 && counts[0] >= 8 && counts.slice(1).every((c) => c === 8), JSON.stringify(counts));

    // Tap: downward, then upward from a lower letter (the reported case), then upward from the very bottom.
    await tapAndSettle(page, 'ع');
    await expectStart(page, 'ع', `${label} tap downward`);
    await tapAndSettle(page, 'ا');
    await expectStart(page, 'ا', `${label} tap upward ع → ا`);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(300);
    await tapAndSettle(page, 'ح');
    await expectStart(page, 'ح', `${label} tap upward bottom → ح`);
    await tapAndSettle(page, 'ب');
    await expectStart(page, 'ب', `${label} tap upward ح → ب`);

    // Drag along the rail: downward, then upward across several sections.
    await drag(page, 'ب', 'م');
    await expectStart(page, 'م', `${label} drag downward ب → م`);
    await drag(page, 'م', 'ا');
    await expectStart(page, 'ا', `${label} drag upward م → ا`);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(300);
    await drag(page, 'ي', 'س');
    await expectStart(page, 'س', `${label} drag upward bottom → س`);

    // Nothing else moved the list after the jump (no second, unwanted scroll).
    const y1 = await page.evaluate(() => window.scrollY);
    await page.waitForTimeout(800);
    record(`${label}: the list stays put after a jump`, (await page.evaluate(() => window.scrollY)) === y1);
    record(`${label}: no horizontal overflow`, (await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0);
    await context.close();
  }
} catch (e) {
  record('run completed', false, e.message);
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
