// Browser end-to-end test of the three Phase-2 features on the REAL Sisters app (Vite dev server with the
// in-memory Supabase stand-in, tests/e2e/fakeSupabase.ts) and a faked clock:
//   1. daily amounts: page mode, several pages, a quarter→page switch (partial page), chunked revision
//      with repetitions, the admin settings card (pending change; its date follows a later rest day);
//   2. automatic initial elimination: the member's counter and banner, the admin's audit (automatic vs
//      manual), the per-batch settings card (exactly two actions: Apply / Stop) and — with the rule OFF —
//      the standard 3-day admin warning; the decision itself is covered by tests/auto-elimination-db.test.ts;
//   3. members directory: scope selector (master «كل المجموعات», multi-batch admin «كل دفعاتي», single
//      batch admin), Arabic search normalization, Arabic sorting and sections, the alphabet rail (tap,
//      drag, active letter, disabled letters), desktop and mobile layouts.
//
//   npx vite --config tests/e2e/vite.config.ts --port 4174 --strictPort      (separate terminal)
//   PLAYWRIGHT_PATH=<playwright package dir> node tests/e2e/browser-e2e-features.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const APP = process.env.APP_URL || 'http://localhost:4174/';

const results = [];
const record = (check, ok, detail = '') => {
  results.push({ check, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}${detail && !ok ? `  — ${detail}` : ''}`);
};

// December: Cairo is UTC+2.
const cairo = (date, time) => new Date(Date.parse(`${date}T${time}Z`) - 2 * 3600_000);
const START = '2026-12-01';
const NOON = cairo('2026-12-10', '12:00:00'); // program day 10

const ids = {
  master: 'u-master', adminA: 'u-admin-a', adminAB: 'u-admin-ab',
  batchA: 'b-a', batchB: 'b-b', batchC: 'b-c', cycleA: 'c-a', cycleB: 'c-b', cycleC: 'c-c',
};
// Batch A: names across the alphabet (hamza forms, a compound name, Latin and a digit-led name).
const A_NAMES = [
  'أسماء يوسف', 'إيمان خالد', 'آمنة سعيد', 'بشرى علي', 'تسنيم حسن', 'ثريا أحمد', 'جميلة فؤاد', 'حنان محمود',
  'خديجة علي', 'دعاء سمير', 'رقية عادل', 'زينب حامد', 'سارة نبيل', 'شيماء رضا', 'صفية جمال', 'ضحى كمال',
  'طيبة ناصر', 'عائشة محمد', 'غادة سامي', 'فاطمة الزهراء', 'قمر الدين', 'كوثر وليد', 'لبنى صلاح', 'مريم أحمد',
  'نور الهدى', 'هبة الله فتحي', 'وفاء رشيد', 'يسرا مجدي', 'Sarah Adams', '٣ تجربة',
];
const memberIdOf = (i) => `u-a-${i}`;
const AISHA = memberIdOf(A_NAMES.indexOf('عائشة محمد'));
const MARYAM = memberIdOf(A_NAMES.indexOf('مريم أحمد'));
const ZAINAB = memberIdOf(A_NAMES.indexOf('زينب حامد'));
const HUDA = memberIdOf(A_NAMES.indexOf('نور الهدى'));

// `config` = batch A's automatic-elimination configuration; `configs` = rows for any batches.
function world({ userId, segments = [], tasmiaDays = {}, reviewDays = {}, rest = [], inactive = [], events = [], checks = [], config = null, configs = [], follows = [] }) {
  const p = (id, full_name, phone, role, is_master_admin = false, active = true) => ({
    id, full_name, phone, role, active, created_at: '2026-11-01T00:00:00Z', deactivated_at: active ? null : '2026-12-08T03:05:00Z', is_master_admin,
  });
  const profiles = [
    p(ids.master, 'المشرفة العامة', '01000000001', 'admin', true),
    p(ids.adminA, 'مشرفة الدفعة أ', '01000000002', 'admin'),
    p(ids.adminAB, 'مشرفة أ و ب', '01000000003', 'admin'),
    ...A_NAMES.map((n, i) => p(memberIdOf(i), n, `0101${String(1000000 + i * 7919).slice(-7)}`, 'member', false, !inactive.includes(memberIdOf(i)))),
    p('u-b-1', 'سلمى من ب', '01099990001', 'member'),
    p('u-b-2', 'ليلى من ب', '01099990002', 'member'),
    p('u-c-1', 'ريم من ج', '01099990003', 'member'),
  ];
  const ms = (u, b, role) => ({ id: `bm-${u}-${b}`, batch_id: b, user_id: u, membership_role: role, joined_at: '2026-11-20T09:00:00Z', created_at: '2026-11-20T09:00:00Z' });
  const tables = {
    profiles,
    batches: [
      { id: ids.batchA, name: 'الدفعة أ', created_at: '2026-11-01T00:00:00Z', archived_at: null },
      { id: ids.batchB, name: 'الدفعة ب', created_at: '2026-11-02T00:00:00Z', archived_at: null },
      { id: ids.batchC, name: 'الدفعة ج', created_at: '2026-11-03T00:00:00Z', archived_at: null },
    ],
    cycles: [ids.cycleA, ids.cycleB, ids.cycleC].map((id, k) => ({
      id, batch_id: [ids.batchA, ids.batchB, ids.batchC][k], cycle_number: 1, name: null, starts_on: START, status: 'active', ended_on: null, created_by: null, created_at: '2026-11-01T00:00:00Z',
    })),
    batch_memberships: [
      ms(ids.adminA, ids.batchA, 'admin'), ms(ids.adminAB, ids.batchA, 'admin'), ms(ids.adminAB, ids.batchB, 'admin'),
      ...A_NAMES.map((_, i) => ms(memberIdOf(i), ids.batchA, 'member')),
      ms('u-b-1', ids.batchB, 'member'), ms('u-b-2', ids.batchB, 'member'), ms('u-c-1', ids.batchC, 'member'),
    ],
    program_track_segments: segments.map((s, k) => ({ id: `seg-${k}`, cycle_id: ids.cycleA, repetitions: null, effective_from_date: null, created_by_name_snapshot: 'مشرفة الدفعة أ', created_at: `2026-11-30T00:00:0${k}Z`, cancelled_at: null, ...s })),
    tasmia_submissions: [],
    review_confirmations: [],
    group_rest_days: rest.map((d) => ({ id: `r-${d}`, cycle_id: ids.cycleA, rest_date: d, reason: 'راحة', created_by: ids.adminA, created_at: '2026-11-01T00:00:00Z' })),
    program_pauses: [],
    daily_thoughts: [],
    peer_tests: [],
    peer_test_attempts: [],
    distant_review_assignments: [],
    distant_review_completions: [],
    notification_states: [],
    admin_notification_batch_subscriptions: follows.map((b) => ({ admin_user_id: ids.master, batch_id: b, enabled: true })),
    admin_alert_dismissals: [],
    voided_daily_records: [],
    auto_elimination_batch_config: [...(config ? [{ batch_id: ids.batchA, updated_at: '2026-12-04T10:00:00Z', ...config }] : []), ...configs],
    auto_elimination_run_batches: [],
    auto_elimination_checks: checks,
    member_status_events: events,
    auto_elimination_runs: [],
  };
  for (const [member, days] of Object.entries(tasmiaDays))
    for (const d of days)
      tables.tasmia_submissions.push({ id: `t-${member}-${d}`, cycle_id: ids.cycleA, user_id: member, listener_id: MARYAM, listener_name_snapshot: 'مريم أحمد', listener_changed_at: null, quarter_number: null, program_day: d, start_seq: null, end_seq: null, unit: null, quantity: null, notes: null, submitted_at: '2026-12-05T08:00:00Z' });
  for (const [member, days] of Object.entries(reviewDays))
    for (const d of days)
      tables.review_confirmations.push({ id: `v-${member}-${d}`, cycle_id: ids.cycleA, user_id: member, program_day: d, start_quarter: null, end_quarter: null, confirmed_at: '2026-12-05T08:00:00Z' });
  return { userId, tables };
}

const browser = await chromium.launch();
async function open(w, { width = 1280, height = 900 } = {}) {
  const context = await browser.newContext({ locale: 'ar-EG', viewport: { width, height }, timezoneId: 'Europe/London', hasTouch: width < 600 });
  const page = await context.newPage();
  page.on('pageerror', (e) => record('no page error', false, e.message));
  page.on('console', (m) => m.type() === 'error' && record('no console error', false, m.text().slice(0, 200)));
  await page.clock.install({ time: NOON });
  await page.addInitScript((wd) => {
    window.__E2E_WORLD__ = wd;
    if (!sessionStorage.getItem('e2e.init')) {
      localStorage.clear();
      sessionStorage.setItem('e2e.init', '1');
    }
  }, w);
  await page.goto(APP);
  await page.waitForSelector('#notifications-button', { timeout: 20000 });
  await page.waitForTimeout(400);
  return { page, context };
}
const shot = async (page, name) => process.env.SCREENSHOT_DIR && page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png`, fullPage: false });
const text = async (page, sel) => ((await page.locator(sel).count()) ? (await page.locator(sel).first().innerText()).trim() : '');
const openMembers = async (page) => {
  await page.getByRole('button', { name: /إدارة الأخوات/ }).click();
  await page.waitForSelector('#members-list');
};
const sectionTop = (page, letter) =>
  page.evaluate((l) => {
    const h = [...document.querySelectorAll('[data-members-section]')].find((x) => x.dataset.membersSection === l);
    return h ? Math.round(h.getBoundingClientRect().top) : null;
  }, letter);
const railButton = (page, letter) => page.locator(`#members-alphabet-rail [data-rail-section="${letter}"]`);

const PAGE_SEGS = [
  { track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'page', quantity: 1, start_seq: 8 },
  { track: 'revision', from_program_day: 1, mode: 'chunked', unit: 'page', quantity: 1, repetitions: 3, start_seq: 8 },
];
const days = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

try {
  // ================================================================== 1. member: page mode + chunked revision
  let { page, context } = await open(world({ userId: AISHA, segments: PAGE_SEGS, tasmiaDays: { [AISHA]: days(1, 9) }, reviewDays: { [AISHA]: days(1, 9) } }));
  record('page mode: today\'s Tasmi\'a is «صفحة 11» (1 page a day from page 2)', (await text(page, '#tasmia-obligation-title')) === 'صفحة 11', await text(page, '#tasmia-obligation-title'));
  const tCard = await text(page, '#tasmia-card');
  record('page mode: exact start and stop shown (al-Baqarah 70 → first ayah of page 12)', tCard.includes('ابدأي من:') && tCard.includes('سورة البقرة - الآية 70') && tCard.includes('توقفي عند:'), tCard.slice(0, 400));
  const rCard = await text(page, '#revision-card');
  record('chunked revision: «صفحة 5 — التكرار 1 من 3»', (await text(page, '#revision-repetition')) === 'التكرار 1 من 3' && rCard.includes('صفحة 5'), rCard.slice(0, 300));
  await shot(page, 'member-page-mode');
  // Record today's Tasmi'a through the modal: the database (fake guard) stores page 11's range.
  await page.click('#open-recitation-modal-btn');
  record('recitation modal shows the obligation title', (await text(page, '#recitation-obligation-title')) === 'صفحة 11');
  await page.selectOption('#listener-select', MARYAM);
  await page.click('#submit-recitation-btn');
  await page.waitForTimeout(600);
  const stored = await page.evaluate(() => window.__e2e.world.tables.tasmia_submissions.find((r) => r.program_day === 10));
  record('submit sends the program day; the range is the server\'s (page 11)', stored && stored.program_day === 10 && stored.unit === 'page' && stored.quarter_number === null, JSON.stringify(stored));
  record('after recording: caught up for today', (await text(page, '#tasmia-card')).includes('مواكبة للخطة (صفحة 11)'));
  await page.click('#open-revision-modal-btn');
  const rModal = await text(page, '#revision-modal-title');
  record('revision modal: chunk + repetition + one confirmation per day', rModal.includes('صفحة 5') && rModal.includes('التكرار 1 من 3') && rModal.includes('كل تأكيد يُحتسب تكرارًا واحدًا'), rModal);
  await page.click('#submit-revision-btn');
  await page.waitForTimeout(600);
  const revs = await page.evaluate(() => window.__e2e.world.tables.review_confirmations.filter((r) => r.program_day === 10).length);
  record('one confirmation row for today', revs === 1);
  await context.close();

  // several pages a day
  ({ page, context } = await open(world({ userId: AISHA, segments: [{ ...PAGE_SEGS[0], quantity: 3 }], tasmiaDays: { [AISHA]: days(1, 9) }, reviewDays: { [AISHA]: days(1, 9) } })));
  record('3 pages a day: «الصفحات 29–31»', (await text(page, '#tasmia-obligation-title')) === 'الصفحات 29–31', await text(page, '#tasmia-obligation-title'));
  await context.close();

  // quarter → page switch from today: the rest of the page that quarter 10 starts in (nothing skipped)
  ({ page, context } = await open(world({
    userId: AISHA,
    segments: [{ track: 'tasmia', from_program_day: 1, mode: 'sequential', unit: 'quarter', quantity: 1, start_seq: 8 }, { track: 'tasmia', from_program_day: 10, mode: 'sequential', unit: 'page', quantity: 1, start_seq: 165 }],
    tasmiaDays: { [AISHA]: days(1, 9) },
  })));
  const sw = await text(page, '#tasmia-obligation-title');
  record('unit switch mid-cycle: today = «بقية الصفحة 24» (the tail of the page where quarter 10 starts)', sw === 'بقية الصفحة 24', sw);
  await context.close();

  // ================================================================== 2. automatic initial elimination (display)
  const autoEvent = {
    id: 'ev-1', user_id: ZAINAB, batch_id: ids.batchA, cycle_id: ids.cycleA, event_type: 'eliminated', source: 'automatic', reason_code: 'tasmia_misses',
    reason_text: 'إقصاء مبدئي تلقائي: 3 أيام تسميع فائتة جديدة منذ السبت 5 ديسمبر 2026', program_date: '2026-12-08', details: {}, actor_name_snapshot: null, member_name_snapshot: 'زينب حامد', created_at: '2026-12-08T03:05:00Z',
  };
  const autoWorld = (userId) => world({
    userId, segments: PAGE_SEGS, inactive: [ZAINAB], events: [autoEvent],
    config: { enabled: true, effective_from: '2026-12-05', threshold: 3 },
    tasmiaDays: { [HUDA]: days(1, 7) }, reviewDays: { [HUDA]: days(1, 9) },
    checks: [{ user_id: HUDA, program_date: '2026-12-10', cycle_id: ids.cycleA, epoch_key: 'x', epoch_started_on: '2026-12-05', tasmia_debt: 2, revision_debt: 0, tasmia_allowance: 0, revision_allowance: 0, tasmia_new: 2, revision_new: 0, outcome: 'ok' }],
  });
  // (An eliminated member cannot open the dashboard — the app signs inactive accounts out; the login
  // message carries the reason from her status history.)
  ({ page, context } = await open(autoWorld(HUDA)));
  record('member near the rule: «يوم فائت جديد آخر» badge and the 2 / 3 counter', (await page.locator('#auto-elimination-warning-badge').count()) === 1 && (await text(page, '#auto-elimination-counter')).includes('2 من 3'), await text(page, '#member-unified-delay-alert'));
  await context.close();
  ({ page, context } = await open(autoWorld(ids.adminA)));
  await openMembers(page);
  const hudaRow = await text(page, `#member-row-${HUDA}`);
  record('admin directory: automatic-elimination progress per member (2/3)', hudaRow.includes('الإقصاء التلقائي: التسميع 2/3'), hudaRow);
  await page.getByRole('button', { name: /الأعضاء المُقصَون/ }).click();
  const zRow = await text(page, `#member-row-${ZAINAB}`);
  record('excluded list: «إقصاء مبدئي تلقائي» with date and reason (not a deletion)', zRow.includes('إقصاء مبدئي تلقائي') && zRow.includes('3 أيام تسميع فائتة جديدة') && zRow.includes('إعادة تفعيل'), zRow);
  await page.locator(`#member-row-${ZAINAB}`).getByRole('button', { name: /السجل/ }).click();
  const hist = await text(page, '#elimination-history-list');
  record('history modal: automatic vs manual badge, Cairo time', hist.includes('إقصاء مبدئي') && hist.includes('تلقائي'), hist);
  await context.close();

  // ================================================================== 2b. per-batch threshold in the member's warnings
  const hudaCheck = (n) => [{ user_id: HUDA, program_date: '2026-12-10', cycle_id: ids.cycleA, epoch_key: 'x', epoch_started_on: '2026-12-05', tasmia_debt: n, revision_debt: 0, tasmia_allowance: 0, revision_allowance: 0, tasmia_new: n, revision_new: 0, outcome: 'ok' }];
  const thresholdWorld = (cfg, done) => world({ userId: HUDA, segments: PAGE_SEGS, config: cfg, tasmiaDays: { [HUDA]: days(1, done) }, reviewDays: { [HUDA]: days(1, 9) }, checks: hudaCheck(9 - done) });
  ({ page, context } = await open(thresholdWorld({ enabled: true, effective_from: '2026-12-05', threshold: 5 }, 7)));
  record('threshold 5, 2 new misses: counter «2 من 5», no «one more» badge', (await text(page, '#auto-elimination-counter')).includes('2 من 5') && (await page.locator('#auto-elimination-warning-badge').count()) === 0, await text(page, '#auto-elimination-counter'));
  await context.close();
  ({ page, context } = await open(thresholdWorld({ enabled: true, effective_from: '2026-12-05', threshold: 5 }, 5)));
  record('threshold 5, 4 new misses: «one more new miss» badge and «4 من 5»', (await page.locator('#auto-elimination-warning-badge').count()) === 1 && (await text(page, '#auto-elimination-counter')).includes('4 من 5'), await text(page, '#auto-elimination-counter'));
  await context.close();
  ({ page, context } = await open(thresholdWorld({ enabled: false, effective_from: '2026-12-05', threshold: 3 }, 5)));
  record('rule stopped for her batch: no automatic-elimination counter or badge', (await page.locator('#auto-elimination-counter').count()) === 0 && (await page.locator('#auto-elimination-warning-badge').count()) === 0);
  await context.close();

  // ================================================================== 2c. automatic-elimination settings: exactly two actions (master)
  const settingsWorld = (userId) => world({
    userId,
    configs: [
      { batch_id: ids.batchA, enabled: true, effective_from: '2026-12-05', threshold: 3, updated_at: '2026-12-04T10:00:00Z' },
      { batch_id: ids.batchB, enabled: true, effective_from: '2026-12-12', threshold: 5, updated_at: '2026-12-04T10:00:00Z' },
    ],
  });
  const STANDARD = 'يستمر التنبيه الإداري عند بلوغ 3 أيام من التقصير، دون إقصاء تلقائي.';
  const worldCfg = (page, batchId) => page.evaluate((b) => JSON.parse(JSON.stringify(window.__e2e.world.tables.auto_elimination_batch_config.find((r) => r.batch_id === b) || null)), batchId);
  const configureCalls = (page) => page.evaluate(() => (window.__e2e.configureCalls || []).length);
  const actionButtons = async (page) => (await page.locator('#auto-elimination-actions button').allInnerTexts()).map((t) => t.trim());
  const statusIs = (page, part) => page.waitForFunction((p) => (document.querySelector('#auto-elimination-status')?.textContent || '').includes(p), part);
  const openAutoSettings = async (page) => {
    await page.getByRole('button', { name: /الإعدادات/ }).first().click();
    await page.waitForSelector('#auto-elimination-settings');
    await page.waitForTimeout(300);
  };
  const pickBatch = async (page, batchId) => {
    await page.selectOption('#auto-elimination-batch', batchId);
    await page.waitForTimeout(250);
  };
  ({ page, context } = await open(settingsWorld(ids.master)));
  await openAutoSettings(page);
  const batchOptions = await page.locator('#auto-elimination-batch option').allInnerTexts();
  record('auto-elimination: master chooses the batch first (every batch listed)', ['الدفعة أ', 'الدفعة ب', 'الدفعة ج'].every((b) => batchOptions.includes(b)), JSON.stringify(batchOptions));
  await pickBatch(page, ids.batchA);
  let buttons = await actionButtons(page);
  record('exactly two action buttons: «تطبيق الإقصاء التلقائي» and «إيقاف الإقصاء التلقائي»', buttons.length === 2 && buttons[0] === 'تطبيق الإقصاء التلقائي' && buttons[1] === 'إيقاف الإقصاء التلقائي', JSON.stringify(buttons));
  record('no separate enable button, no «تطبيق الإعدادات»', (await page.locator('#auto-elimination-enable, #auto-elimination-save').count()) === 0 && (await page.getByRole('button', { name: 'تفعيل الإقصاء التلقائي' }).count()) === 0 && !(await text(page, '#auto-elimination-settings')).includes('تطبيق الإعدادات'));
  record(
    'batch A (ON): «الإقصاء التلقائي مفعّل لهذه الدفعة», start date and threshold shown; Stop enabled; Apply idle until something changes',
    (await text(page, '#auto-elimination-status')) === 'الإقصاء التلقائي مفعّل لهذه الدفعة' &&
      (await text(page, '#auto-elimination-current-from')).includes('5 ديسمبر') &&
      (await text(page, '#auto-elimination-current-threshold')).includes('3 أيام') &&
      (await page.inputValue('#auto-elimination-threshold')) === '3' &&
      (await page.inputValue('#auto-elimination-from')) === '2026-12-05' &&
      !(await page.locator('#auto-elimination-stop').isDisabled()) &&
      (await page.locator('#auto-elimination-apply').isDisabled()) &&
      (await page.locator('#auto-elimination-apply-hint').count()) === 1,
    await text(page, '#auto-elimination-state-box')
  );
  await pickBatch(page, ids.batchB);
  record('switching to batch B loads B\'s own values (threshold 5, starts 12 December)', (await text(page, '#auto-elimination-batch-name')).includes('الدفعة ب') && (await page.inputValue('#auto-elimination-threshold')) === '5' && (await page.inputValue('#auto-elimination-from')) === '2026-12-12' && (await text(page, '#auto-elimination-status')) === 'الإقصاء التلقائي مفعّل لهذه الدفعة' && (await text(page, '#auto-elimination-current-from')).includes('يبدأ احتساب التقصير'), await text(page, '#auto-elimination-state-box'));
  await pickBatch(page, ids.batchC);
  buttons = await actionButtons(page);
  record(
    'batch C (never configured, OFF): standard 3-day warning mode shown; both buttons present, Stop disabled with «متوقف بالفعل»; Apply ready (today, 3)',
    (await text(page, '#auto-elimination-status')) === 'الإقصاء التلقائي متوقف لهذه الدفعة' &&
      (await text(page, '#auto-elimination-standard-warning')) === STANDARD &&
      buttons.length === 2 &&
      (await page.locator('#auto-elimination-stop').isDisabled()) &&
      (await text(page, '#auto-elimination-stop-hint')).includes('متوقف بالفعل') &&
      !(await page.locator('#auto-elimination-apply').isDisabled()) &&
      (await page.inputValue('#auto-elimination-threshold')) === '3' &&
      (await page.inputValue('#auto-elimination-from')) === '2026-12-10',
    await text(page, '#auto-elimination-settings')
  );
  // Threshold input validation (A)
  await pickBatch(page, ids.batchA);
  const invalidBlocks = [];
  for (const bad of ['0', '31', '2.5', '-1']) {
    await page.fill('#auto-elimination-threshold', bad);
    invalidBlocks.push((await page.locator('#auto-elimination-threshold-error').count()) === 1 && (await page.locator('#auto-elimination-apply').isDisabled()));
  }
  record('threshold input: 0, 31, 2.5, -1 refused (message, Apply disabled)', invalidBlocks.every(Boolean), JSON.stringify(invalidBlocks));
  // Editing never opens a confirmation by itself
  await page.fill('#auto-elimination-threshold', '5');
  await page.fill('#auto-elimination-from', '2026-12-11');
  await page.fill('#auto-elimination-from', '2026-12-05');
  record('editing the threshold or the date opens no confirmation', (await page.locator('#auto-elimination-confirm').count()) === 0 && (await configureCalls(page)) === 0);
  // Apply on a running rule: one confirmation, ONE request, updated
  await page.click('#auto-elimination-apply');
  const applyText = await text(page, '#auto-elimination-confirm');
  record('Apply on a running rule: one confirmation naming the batch, date and threshold', applyText.includes('تحديث') && applyText.includes('الدفعة أ') && applyText.includes('5 ديسمبر') && applyText.includes('5 أيام'), applyText);
  await page.click('#auto-elimination-confirm-yes');
  await page.waitForSelector('#auto-elimination-message');
  let aCfg = await worldCfg(page, ids.batchA);
  let calls = await page.evaluate(() => window.__e2e.configureCalls);
  record('Apply updated A in ONE request: still enabled, threshold 5, same start date', aCfg.threshold === 5 && aCfg.enabled === true && aCfg.effective_from === '2026-12-05' && calls.length === 1 && calls[0].enabled === true && calls[0].threshold === 5, JSON.stringify({ aCfg, calls }));
  const bBefore = await worldCfg(page, ids.batchB);
  // Stop: confirmation dialog, cancel, then confirm
  await page.click('#auto-elimination-stop');
  const dialogText = await text(page, '#auto-elimination-confirm');
  record('Stop asks for confirmation (batch named; standard 3-day warning continues; history kept, nobody restored)', dialogText.includes('الدفعة أ') && dialogText.includes('لن يتم حذف السجل أو إعادة تفعيل العضوات المقصيات') && dialogText.includes('يستمر التنبيه الإداري عند بلوغ 3 أيام'), dialogText);
  await page.click('#auto-elimination-confirm-no');
  record('cancel: dialog closed, A still enabled, no request', (await page.locator('#auto-elimination-confirm').count()) === 0 && (await worldCfg(page, ids.batchA)).enabled === true && (await configureCalls(page)) === 1);
  await page.click('#auto-elimination-stop');
  await page.click('#auto-elimination-confirm-yes');
  await statusIs(page, 'متوقف');
  aCfg = await worldCfg(page, ids.batchA);
  record('Stop: A disabled, its threshold (5) and start date kept', aCfg.enabled === false && aCfg.threshold === 5 && aCfg.effective_from === '2026-12-05' && (await configureCalls(page)) === 2, JSON.stringify(aCfg));
  buttons = await actionButtons(page);
  record(
    'after Stop: «متوقف لهذه الدفعة» + the standard 3-day admin-warning line; both buttons still shown, Stop disabled',
    (await text(page, '#auto-elimination-status')) === 'الإقصاء التلقائي متوقف لهذه الدفعة' &&
      (await text(page, '#auto-elimination-standard-warning')) === STANDARD &&
      buttons.length === 2 &&
      (await page.locator('#auto-elimination-stop').isDisabled()),
    await text(page, '#auto-elimination-state-box')
  );
  record('the saved threshold and date stay visible for reference', (await text(page, '#auto-elimination-saved-reference')).includes('5 ديسمبر') && (await text(page, '#auto-elimination-saved-reference')).includes('5 أيام'), await text(page, '#auto-elimination-saved-reference'));
  record('stopping A leaves B untouched', JSON.stringify(await worldCfg(page, ids.batchB)) === JSON.stringify(bBefore));
  // Re-enable with the same Apply button: a fresh start date (today by default, never the stale saved one)
  record('re-enable form: today (10 December) instead of the stale saved date; the custom threshold (5) kept', (await page.inputValue('#auto-elimination-from')) === '2026-12-10' && (await page.inputValue('#auto-elimination-threshold')) === '5', await page.inputValue('#auto-elimination-from'));
  await page.fill('#auto-elimination-from', '2026-12-05');
  record('a past start date is refused before any request (Apply disabled)', (await page.locator('#auto-elimination-from-error').count()) === 1 && (await page.locator('#auto-elimination-apply').isDisabled()));
  await page.fill('#auto-elimination-from', '2026-12-10');
  await page.click('#auto-elimination-apply');
  const enableText = await text(page, '#auto-elimination-confirm');
  record('Apply on a stopped batch: one confirmation with the new start date and threshold', enableText.includes('تفعيل') && enableText.includes('الدفعة أ') && enableText.includes('10 ديسمبر') && enableText.includes('5 أيام'), enableText);
  await page.click('#auto-elimination-confirm-yes');
  await statusIs(page, 'مفعّل');
  aCfg = await worldCfg(page, ids.batchA);
  calls = await page.evaluate(() => window.__e2e.configureCalls);
  record('Apply saved the date and threshold AND enabled A in ONE request (no second click)', aCfg.enabled === true && aCfg.effective_from === '2026-12-10' && aCfg.threshold === 5 && calls.length === 3 && calls[2].enabled === true && calls[2].effective_from === '2026-12-10' && calls[2].threshold === 5 && (await text(page, '#auto-elimination-message')).includes('تم تفعيل'), JSON.stringify({ aCfg, last: calls[2] }));
  const [deskApply, deskStop] = await Promise.all([page.locator('#auto-elimination-apply').boundingBox(), page.locator('#auto-elimination-stop').boundingBox()]);
  record('desktop: the two buttons side by side', Math.abs(deskApply.y - deskStop.y) < 2 && deskApply.x > deskStop.x, JSON.stringify({ deskApply, deskStop }));
  await shot(page, 'auto-elimination-settings');
  await context.close();
  ({ page, context } = await open(settingsWorld(ids.master), { width: 375, height: 800 }));
  await openAutoSettings(page);
  await page.locator('#auto-elimination-settings').scrollIntoViewIfNeeded();
  const cardOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  const [mCard, mApply, mStop] = await Promise.all(['#auto-elimination-settings', '#auto-elimination-apply', '#auto-elimination-stop'].map((s) => page.locator(s).boundingBox()));
  const inside = (b) => b.x >= mCard.x - 1 && b.x + b.width <= mCard.x + mCard.width + 1;
  record('mobile 375: card fits (no horizontal scroll), selector usable, both buttons side by side inside the card', !cardOverflow && (await page.locator('#auto-elimination-batch').isVisible()) && Math.abs(mApply.y - mStop.y) < 2 && inside(mApply) && inside(mStop), JSON.stringify({ mApply, mStop, mCard }));
  await shot(page, 'auto-elimination-settings-mobile');
  await pickBatch(page, ids.batchC);
  await shot(page, 'auto-elimination-settings-mobile-off');
  await context.close();
  // A batch admin: read-only state of her own batch, no controls
  ({ page, context } = await open(settingsWorld(ids.adminA)));
  await openAutoSettings(page);
  const controls = await page.locator('#auto-elimination-batch, #auto-elimination-threshold, #auto-elimination-from, #auto-elimination-apply, #auto-elimination-stop').count();
  record('batch admin: sees her batch\'s state only, no configuration controls', controls === 0 && (await text(page, '#auto-elimination-status')) === 'الإقصاء التلقائي مفعّل لهذه الدفعة' && (await text(page, '#auto-elimination-current-threshold')).includes('3 أيام'), `controls=${controls}`);
  const refused = await page.evaluate(async () => (await window.__e2e.supabase.functions.invoke('admin-actions', { body: { action: 'auto-elimination-configure', batch_id: 'b-a', enabled: false } })).data);
  record('batch admin: a direct configure request is refused (master only)', !!refused.error && (await worldCfg(page, ids.batchA)).enabled === true, JSON.stringify(refused));
  await context.close();

  // ================================================================== 2d. automatic elimination OFF → the standard 3-day admin warning
  // Batch A: every member up to date except HUDA (3 overdue Tasmi'a days: 7, 8, 9), AISHA (3 overdue
  // self-revision days) and MARYAM (2 overdue revision days — below the standard 3).
  const fullDays = Object.fromEntries(A_NAMES.map((_, i) => [memberIdOf(i), days(1, 9)]));
  const offWorld = (userId, { config = null, follows = [] } = {}) => world({
    userId, config, follows,
    tasmiaDays: { ...fullDays, [HUDA]: days(1, 6) },
    reviewDays: { ...fullDays, [AISHA]: days(1, 6), [MARYAM]: days(1, 7) },
  });
  const openPanel = async (page) => {
    if (!(await page.locator('#notifications-panel').count())) await page.click('#notifications-button');
    await page.waitForSelector('#notifications-panel');
    await page.waitForTimeout(300);
  };
  const alertIds = async (page) => (await page.locator('#notifications-panel [id^="admin-alert-"]').evaluateAll((els) => els.map((e) => e.id))).sort();
  const expectedAlerts = [`admin-alert-${AISHA}`, `admin-alert-${HUDA}`].sort();
  const offCases = [
    ['stopped (saved threshold 7)', { enabled: false, effective_from: '2026-12-05', threshold: 7 }],
    ['never configured', null],
    ['ON with threshold 7 (not reached)', { enabled: true, effective_from: '2026-12-05', threshold: 7 }],
    ['ON with threshold 1', { enabled: true, effective_from: '2026-12-05', threshold: 1 }],
  ];
  for (const [label, config] of offCases) {
    ({ page, context } = await open(offWorld(ids.adminA, { config })));
    await openPanel(page);
    const got = await alertIds(page);
    record(`batch admin, rule ${label}: the standard 3-day alert for 3 Tasmi'a days and for 3 self-revision days (2 days: none)`, JSON.stringify(got) === JSON.stringify(expectedAlerts) && (await page.locator(`#admin-alert-${MARYAM}`).count()) === 0, JSON.stringify(got));
    if (label.startsWith('stopped')) {
      const hudaCard = await text(page, `#admin-alert-${HUDA}`);
      const aishaCard = await text(page, `#admin-alert-${AISHA}`);
      record('OFF: serious alert content (3 days in التسميع / in المراجعة الذاتية), urgent control, actionable', hudaCard.includes('3 أيام متأخرة في التسميع') && aishaCard.includes('3 أيام متأخرة في المراجعة الذاتية') && (await page.locator('#notifications-button').getAttribute('data-urgent')) === 'true' && (await page.locator(`#admin-alert-${HUDA}`).getByText('إدارة العضوة').count()) === 1, `${hudaCard} | ${aishaCard}`);
      const w = await page.evaluate(() => ({ events: window.__e2e.world.tables.member_status_events.length, inactive: window.__e2e.world.tables.profiles.filter((p) => p.role === 'member' && !p.active).length }));
      record('OFF: nobody eliminated (no status event, no inactive member)', w.events === 0 && w.inactive === 0, JSON.stringify(w));
      // Refreshes (as on every data reload / new scheduler run): the same two alerts, never duplicated.
      await page.keyboard.press('Escape');
      await page.reload();
      await page.waitForSelector('#notifications-button');
      await openPanel(page);
      record('OFF: after a reload the same two alerts (no duplicates)', JSON.stringify(await alertIds(page)) === JSON.stringify(expectedAlerts), JSON.stringify(await alertIds(page)));
    }
    await context.close();
  }
  // Master admin: per-batch notification preferences still decide
  ({ page, context } = await open(offWorld(ids.master, { config: { enabled: false, effective_from: '2026-12-05', threshold: 7 }, follows: [ids.batchA] })));
  await openPanel(page);
  record('master following batch A (rule stopped): sees A\'s 3-day alerts', JSON.stringify(await alertIds(page)) === JSON.stringify(expectedAlerts), JSON.stringify(await alertIds(page)));
  await context.close();
  ({ page, context } = await open(offWorld(ids.master, { config: { enabled: false, effective_from: '2026-12-05', threshold: 7 } })));
  await openPanel(page);
  record('master not following batch A: no alert from A (preference respected)', (await alertIds(page)).length === 0);
  await context.close();
  // The member herself (rule stopped): her serious 3-day warning, no automatic-elimination counter
  ({ page, context } = await open(offWorld(HUDA, { config: { enabled: false, effective_from: '2026-12-05', threshold: 7 } })));
  record('member (rule stopped): serious 3-day warning in her header, no automatic-elimination counter', (await page.locator('#notifications-button').getAttribute('data-urgent')) === 'true' && (await page.locator('#auto-elimination-counter').count()) === 0);
  await context.close();

  // ================================================================== 3. admin settings card (Correction 2)
  ({ page, context } = await open(world({ userId: ids.adminA })));
  await page.getByRole('button', { name: /الإعدادات/ }).first().click();
  await page.waitForSelector('#program-amounts-settings');
  record('settings: current Tasmi\'a amount shown (legacy default: ربع واحد يوميًا)', (await text(page, '#current-tasmia-setting')).includes('ربع واحد يوميًا'));
  await page.selectOption('#tasmia-unit', 'page');
  await page.fill('#tasmia-quantity', '2');
  await page.click('#save-tasmia-settings');
  await page.waitForSelector('#pending-program-settings');
  let pending = await text(page, '#pending-program-settings');
  record('saved change starts on the NEXT program day (11 — Friday 11 December)', pending.includes('صفحتان يوميًا') && pending.includes('من يوم البرنامج 11') && pending.includes('11 ديسمبر'), pending);
  // A rest day is added for 11 December: same program day, its displayed date moves to 12 December.
  await page.evaluate(() => {
    window.__e2e.world.tables.group_rest_days.push({ id: 'r-new', cycle_id: 'c-a', rest_date: '2026-12-11', reason: 'راحة', created_by: 'u-admin-a', created_at: '2026-12-10T10:00:00Z' });
    window.__e2e.save();
  });
  await page.reload();
  await page.waitForSelector('#notifications-button');
  await page.getByRole('button', { name: /الإعدادات/ }).first().click();
  await page.waitForSelector('#pending-program-settings');
  pending = await text(page, '#pending-program-settings');
  record('Correction 2: still program day 11, displayed date follows the calendar (12 December)', pending.includes('من يوم البرنامج 11') && pending.includes('12 ديسمبر') && !pending.includes('11 ديسمبر'), pending);
  await shot(page, 'admin-settings');
  await context.close();

  // ================================================================== 4. members directory — master admin, desktop
  ({ page, context } = await open(world({ userId: ids.master })));
  await openMembers(page);
  const scopeOptions = await page.locator('#members-scope option').allInnerTexts();
  record('master: scope selector offers «كل المجموعات» and every batch', scopeOptions.includes('كل المجموعات') && ['الدفعة أ', 'الدفعة ب', 'الدفعة ج'].every((b) => scopeOptions.includes(b)), JSON.stringify(scopeOptions));
  const firstNames = await page.locator('#members-list [id^="member-row-"] span.font-bold.text-sm').allInnerTexts();
  record('Arabic alphabetical order: hamza forms of alef first, then ب …', firstNames[0] && ['أسماء يوسف', 'آمنة سعيد', 'إيمان خالد'].includes(firstNames[0]) && firstNames.indexOf('بشرى علي') > firstNames.indexOf('إيمان خالد'), firstNames.slice(0, 6).join(' | '));
  const sectionsShown = await page.locator('[data-members-section]').evaluateAll((els) => els.map((e) => e.dataset.membersSection));
  record('only non-empty sections rendered; Latin (A–Z) and # after ي', !sectionsShown.includes('ظ') && sectionsShown.indexOf('A–Z') > sectionsShown.indexOf('ي') && sectionsShown[sectionsShown.length - 1] === '#', sectionsShown.join(' '));
  record('rail: all letters shown, empty ones disabled (ظ)', (await railButton(page, 'ظ').getAttribute('aria-disabled')) === 'true' && (await railButton(page, 'ق').getAttribute('aria-disabled')) === 'false');
  // tap
  await railButton(page, 'ق').click();
  await page.waitForTimeout(900);
  const qTop = await sectionTop(page, 'ق');
  record('rail tap: jumps to section «ق» (near the top, below the sticky header)', qTop !== null && qTop >= 40 && qTop <= 160, String(qTop));
  record('rail: active letter highlighted after the jump', (await railButton(page, 'ق').getAttribute('aria-current')) === 'true');
  record('rail tap does not type into the search box', (await page.inputValue('#members-search')) === '');
  // drag from ا down to ي
  const a = await railButton(page, 'ا').boundingBox();
  const y = await railButton(page, 'ي').boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(a.x + a.width / 2, a.y + ((y.y - a.y) * k) / 10 + a.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(500);
  const yTop = await sectionTop(page, 'ي');
  const atBottom = await page.evaluate(() => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4);
  const yVisible = yTop !== null && yTop >= 40 && yTop < (await page.evaluate(() => window.innerHeight));
  record('rail drag: following the finger to «ي» (at its section, or the page end when it cannot scroll further)', yVisible && ((yTop <= 200) || atBottom), `${yTop} bottom=${atBottom}`);
  record('rail drag: «ي» highlighted', (await railButton(page, 'ي').getAttribute('aria-current')) === 'true');
  await shot(page, 'directory-desktop');
  // all batches
  await page.selectOption('#members-scope', '__all__');
  await page.waitForSelector('.member-batch-badge');
  const allRows = await text(page, '#members-list');
  record('«كل المجموعات»: members of every batch with their batch badge', allRows.includes('ريم من ج') && allRows.includes('سلمى من ب') && allRows.includes('الدفعة ج'), '');
  // search normalization
  const search = async (q) => {
    await page.fill('#members-search', q);
    await page.waitForTimeout(250);
    return page.locator('#members-list [id^="member-row-"]').allInnerTexts();
  };
  let res = await search('عايشه');
  record('search: «عايشه» finds «عائشة محمد» (hamza / ta marbuta)', res.length === 1 && res[0].includes('عائشة محمد'), res.join(' / '));
  res = await search('امنه');
  record('search: «امنه» finds «آمنة سعيد» (alef madda)', res.some((r) => r.includes('آمنة سعيد')));
  res = await search('هبةالله');
  record('search: «هبةالله» finds «هبة الله فتحي» (spaces ignored)', res.length === 1 && res[0].includes('هبة الله'));
  res = await search('علي خديجة');
  record('search: words in any order', res.length === 1 && res[0].includes('خديجة علي'));
  res = await search('مِرْيَم');
  record('search: diacritics ignored', res.some((r) => r.includes('مريم أحمد')));
  res = await search('sarah');
  record('search: Latin names, case-insensitive', res.length === 1 && res[0].includes('Sarah Adams'));
  res = await search('٠١٠٩٩٩٩٠٠٠٣');
  record('search: phone with Arabic-Indic digits (master sees member phones)', res.length === 1 && res[0].includes('ريم من ج'), res.join(' / '));
  const railAfterSearch = await railButton(page, 'ر').getAttribute('aria-disabled');
  record('rail follows the filtered list (only «ر» available)', railAfterSearch === 'false' && (await railButton(page, 'ا').getAttribute('aria-disabled')) === 'true');
  await context.close();

  // ================================================================== 5. scope permissions in the UI
  ({ page, context } = await open(world({ userId: ids.adminA })));
  await openMembers(page);
  record('single-batch admin: no all-batches scope', (await page.locator('#members-scope').count()) === 0 && !(await text(page, '#members-list')).includes('سلمى من ب'));
  await context.close();
  ({ page, context } = await open(world({ userId: ids.adminAB })));
  await openMembers(page);
  const abOptions = await page.locator('#members-scope option').allInnerTexts();
  record('multi-batch admin: «كل دفعاتي» + her two batches only (no batch ج)', abOptions.includes('كل دفعاتي') && !abOptions.includes('كل المجموعات') && !abOptions.includes('الدفعة ج'), JSON.stringify(abOptions));
  await page.selectOption('#members-scope', '__all__');
  await page.waitForSelector('.member-batch-badge');
  const ab = await text(page, '#members-list');
  record('«كل دفعاتي»: batches أ and ب only — never another batch\'s members', ab.includes('سلمى من ب') && !ab.includes('ريم من ج'), '');
  await context.close();

  // ================================================================== 6. mobile layout
  ({ page, context } = await open(world({ userId: ids.master }), { width: 375, height: 760 }));
  await openMembers(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  record('mobile: no horizontal page scroll', overflow <= 1, String(overflow));
  const rail = await page.locator('#members-alphabet-rail').boundingBox();
  const list = await page.locator('#members-list').boundingBox();
  record('mobile: the rail is on the right and does not cover member cards', rail && list && rail.x >= list.x + list.width - 1, JSON.stringify({ rail, list }));
  record('mobile: the rail is narrow (≤ 28px)', rail.width <= 28, String(rail.width));
  const letterH = await railButton(page, 'م').boundingBox();
  record('mobile: letters keep a usable height (≥ 14px)', letterH.height >= 14, String(letterH.height));
  await railButton(page, 'م').tap();
  await page.waitForTimeout(900);
  const mTop = await sectionTop(page, 'م');
  record('mobile: tapping «م» jumps to its section', mTop !== null && mTop >= 30 && mTop <= 200, String(mTop));
  const card = await page.locator(`#member-row-${MARYAM}`).boundingBox();
  record('mobile: member rows are cards (full list width, no table)', card.width >= list.width - 2 && (await page.locator('#members-list table').count()) === 0, JSON.stringify(card));
  await shot(page, 'directory-mobile');
  await context.close();
} catch (e) {
  record('feature E2E run completed', false, e.stack || String(e));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
