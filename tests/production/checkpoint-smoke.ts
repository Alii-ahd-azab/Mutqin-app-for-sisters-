// Production smoke test of the mandatory peer-test checkpoint on the SISTERS project (cuexuketulmyskmdvosp),
// through the DEPLOYED peer-tests Edge Function, the real database guard and real Auth sessions.
//
// Only TEMPORARY data: one «SMOKE CP …» batch and «SMOKE» accounts are created, used and deleted with every
// row they wrote (Tasmi'a, reviews, the test, its attempts and questions). Real members are never written.
//
// Scenario (program day 10): a live mandatory test on quarters 1 → 4.
//   done     recited 1..4          → blocked by the checkpoint; quarters 5..9 must NOT be overdue
//   hole     recited 1, 2, 4        → a real delay (3 and 5..9) and the range is incomplete
//   examiner recited 1..9          → examines «done»
//
//   SUPABASE_URL=… SUPABASE_PUBLISHABLE_KEY=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx tests/production/checkpoint-smoke.ts
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { addDays, programDate } from '../../supabase/functions/_shared/logic/programDate.ts';
import { computeBatchDelays, loadBatchProgram } from '../../supabase/functions/_shared/logic/batchDelays.ts';
import { buildBatchAdminAlerts } from '../../supabase/functions/_shared/logic/notifications.ts';
import { phoneToAuthEmail } from '../../src/lib/authHelpers.ts';

const SISTERS = 'cuexuketulmyskmdvosp';
const url = process.env.SUPABASE_URL || '';
if (!url.includes(SISTERS) || url.includes('uaublandjewfzmhnbflc')) throw new Error('Refusing: SUPABASE_URL is not the Sisters project.');
const publishable = process.env.SUPABASE_PUBLISHABLE_KEY as string;
const service: SupabaseClient = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY as string, { auth: { persistSession: false } });

const results: { check: string; ok: boolean; detail?: string }[] = [];
const record = (check: string, ok: unknown, detail = '') => {
  results.push({ check, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}${detail ? `  — ${detail}` : ''}`);
};
const tag = randomBytes(3).toString('hex');
const TODAY = programDate();
const START = addDays(TODAY, -9); // program day 10 (no rest day, pause or distant day)
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

type Acc = { key: string; id: string; phone: string; password: string };
const acc: Record<string, Acc> = {};
let batch: { id: string; name: string; cycle: string } | null = null;

function client() {
  const store = new Map<string, string>();
  return createClient(url, publishable, {
    auth: { persistSession: true, autoRefreshToken: false, storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) } },
  });
}
async function signIn(a: Acc) {
  const c = client();
  const { error } = await c.auth.signInWithPassword({ email: phoneToAuthEmail(a.phone), password: a.password });
  if (error) throw new Error(`sign-in ${a.key}: ${error.message}`);
  return c;
}
const must = <T,>(r: { data: T; error: any }, what: string): T => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return r.data;
};
async function createAccount(key: string, role: 'member' | 'admin', opts: { memberBatch?: string; adminBatches?: string[] } = {}) {
  const phone = `0199${randomBytes(4).readUInt32BE(0).toString().padStart(7, '0').slice(0, 7)}`;
  const password = randomBytes(12).toString('base64url');
  const { data, error } = await service.auth.admin.createUser({ email: phoneToAuthEmail(phone), password, email_confirm: true });
  if (error || !data.user) throw new Error(`createUser ${key}: ${error?.message}`);
  acc[key] = { key, id: data.user.id, phone, password };
  must(
    await service.rpc('create_profile_with_membership', {
      p_id: data.user.id, p_full_name: `SMOKE ${key} ${tag}`, p_phone: phone, p_role: role, p_is_master_admin: false,
      p_member_batch_id: opts.memberBatch ?? null, p_admin_batch_ids: opts.adminBatches ?? [], p_actor: null,
    }),
    `profile ${key}`
  );
  if (role === 'member') must(await service.from('batch_memberships').update({ joined_at: `${START}T06:00:00Z` }).eq('user_id', data.user.id), 'joined_at');
}
async function invoke(c: SupabaseClient, body: Record<string, unknown>) {
  const { data, error } = await c.functions.invoke('peer-tests', { body });
  if (!error) return { data, error: null as string | null };
  let message = error.message;
  try {
    message = (await (error as any).context.json()).error || message;
  } catch {
    /* keep message */
  }
  return { data: null, error: message };
}
const delaysNow = async (c: SupabaseClient) => {
  const program = await loadBatchProgram(c, { id: batch!.cycle, batch_id: batch!.id, cycle_number: 1, starts_on: START });
  return { program, ...computeBatchDelays(program, TODAY) };
};

async function run() {
  const name = `SMOKE CP ${tag}`;
  const b = must(await service.rpc('create_batch_with_cycle', { p_name: name, p_start_date: START, p_actor: null }), 'batch') as any;
  const cycle = must(await service.from('cycles').select('id').eq('batch_id', b.id).eq('status', 'active').single(), 'cycle') as any;
  batch = { id: b.id, name, cycle: cycle.id };
  await createAccount('adminA', 'admin', { adminBatches: [batch.id] });
  for (const k of ['done', 'hole', 'examiner']) await createAccount(k, 'member', { memberBatch: batch.id });

  const tasmia = (k: string, listener: string, qs: number[]) =>
    qs.map((q) => ({ cycle_id: batch!.cycle, user_id: acc[k].id, listener_id: acc[listener].id, quarter_number: q, listener_name_snapshot: 'x' }));
  must(await service.from('tasmia_submissions').insert([...tasmia('done', 'examiner', range(1, 4)), ...tasmia('hole', 'examiner', [1, 2, 4]), ...tasmia('examiner', 'done', range(1, 9))]), 'tasmia');
  const reviews = (k: string) => range(1, 9).map((d) => ({ cycle_id: batch!.cycle, user_id: acc[k].id, program_day: d, start_quarter: Math.max(1, d - 7), end_quarter: d }));
  must(await service.from('review_confirmations').insert([...reviews('done'), ...reviews('hole'), ...reviews('examiner')]), 'reviews');

  const admin = await signIn(acc.adminA);
  const done = await signIn(acc.done);
  const examiner = await signIn(acc.examiner);

  // The admin publishes a mandatory test on quarters 1 → 4 now (deployed Edge Function).
  const saved = await invoke(admin, {
    action: 'admin-save', batch_id: batch.id, title: `SMOKE ${tag}`, range_start: 1, range_end: 4, questions_count: 2, lines_per_question: 3,
    max_errors: 5, test_type: 'mandatory', difficulty: 'any', visibility: 'now',
  });
  record('admin publishes a live mandatory test 1 → 4', !saved.error && saved.data?.test?.status === 'published', saved.error || '');
  const testId = saved.data?.test?.id as string;

  // Initial state: program day 10, quarter 10.
  const s0 = await delaysNow(service);
  record('program day 10 (quarter 10)', s0.cycleInfo.quarter_of_day === 10, String(s0.cycleInfo.quarter_of_day));
  const d = (k: string) => s0.delayById.get(acc[k].id)!;
  record('A. finished member: blocked by the test, quarters 5..9 excused, 0 overdue, not «مؤهلة للإقصاء»',
    d('done').blockingMandatoryTest?.id === testId && JSON.stringify(d('done').checkpointExcusedQuarters) === JSON.stringify(range(5, 9)) && d('done').missedQuartersCount === 0 && !d('done').isSeverelyBehind,
    JSON.stringify({ blocking: d('done').blockingMandatoryTest?.range_end, excused: d('done').checkpointExcusedQuarters, missed: d('done').missedQuarters }));
  record('B. missing quarter inside the range: not blocked, real delay 3 and 5..9 counted, «مؤهلة للإقصاء»',
    d('hole').blockingMandatoryTest === null && JSON.stringify(d('hole').missedQuarters) === JSON.stringify([3, 5, 6, 7, 8, 9]) && d('hole').isSeverelyBehind,
    JSON.stringify(d('hole').missedQuarters));

  // Database guard (her own session, like the browser): quarter 5 is refused before a pass.
  const q5 = await done.from('tasmia_submissions').insert({ cycle_id: batch.cycle, user_id: acc.done.id, listener_id: acc.examiner.id, quarter_number: 5 });
  record('DB guard: quarter 5 refused for the finished member before a pass', !!q5.error && /الاختبار الإلزامي/.test(q5.error.message), q5.error?.message || 'accepted');

  // K. Admin serious alerts through the admin's own session (RLS) — the app's pipeline.
  const sa = await delaysNow(admin);
  const alerts = buildBatchAdminAlerts({ id: batch.id, name }, sa.members, sa.delayById).map((a) => a.memberId);
  record('admin session reads the checkpoint data (tests + passed attempts)', sa.program.checkpoint.tests.some((t: any) => t.id === testId));
  record('K. admin alerts: only the real delay (hole), none for the finished member', alerts.length === 1 && alerts[0] === acc.hole.id, JSON.stringify(alerts.map((id) => Object.values(acc).find((a) => a.id === id)?.key)));

  // Candidate list from the deployed Edge Function (examiner session).
  const cands = await invoke(examiner, { action: 'candidates', test_id: testId });
  const c = (k: string) => (cands.data?.candidates || []).find((x: any) => x.id === acc[k].id);
  record('candidates: finished member ELIGIBLE (no deadlock)', c('done')?.is_eligible === true && c('done')?.reasons.length === 0 && c('done')?.is_eliminable === false, JSON.stringify(c('done') || cands.error));
  record('candidates: member with a hole refused with the exact range reason and her real delay',
    c('hole')?.is_eligible === false && c('hole').reasons[0] === 'لم تُتمّ تسميع جميع أرباع النطاق بعد (متبقٍ 1 من الأرباع 1 إلى 4)' && c('hole').reasons[1] === 'مؤهلة للإقصاء بسبب تأخر التسميع (6 أرباع فائتة)',
    JSON.stringify(c('hole')?.reasons));

  const impact = await invoke(admin, { action: 'admin-impact', test_id: testId });
  const blockedKeys = (impact.data?.blocked_members || []).map((m: any) => Object.values(acc).find((a) => a.id === m.id)?.key).sort();
  record('admin-impact: same rule (finished members blocked, the member with a hole not)', JSON.stringify(blockedKeys) === JSON.stringify(['done', 'examiner']), JSON.stringify(blockedKeys) + (impact.error || ''));

  const refused = await invoke(examiner, { action: 'start', test_id: testId, candidate_id: acc.hole.id });
  record('start: refused for the member with a hole', !!refused.error && refused.error.includes('لم تُتمّ تسميع'), refused.error || 'started');

  const started = await invoke(examiner, { action: 'start', test_id: testId, candidate_id: acc.done.id });
  record('start: session opened for the finished member', !started.error && !!started.data?.attempt_id && started.data.questions.length === 2, started.error || '');
  const submitted = await invoke(examiner, { action: 'submit', attempt_id: started.data?.attempt_id, errors: [0, 0], question_notes: ['', ''] });
  record('submit: she passes', !submitted.error && submitted.data?.attempt?.status === 'passed', submitted.error || JSON.stringify(submitted.data?.attempt));

  // After the pass, the checkpoint is lifted.
  const q5b = await done.from('tasmia_submissions').insert({ cycle_id: batch.cycle, user_id: acc.done.id, listener_id: acc.examiner.id, quarter_number: 5 });
  record('after the pass: DB accepts quarter 5', !q5b.error, q5b.error?.message || '');
  const s1 = await delaysNow(service);
  const after = s1.delayById.get(acc.done.id)!;
  record('after the pass: no block; quarters 6..9 are owed again (she may recite them)', after.blockingMandatoryTest === null && JSON.stringify(after.missedQuarters) === JSON.stringify(range(6, 9)), JSON.stringify(after.missedQuarters));
  const cands2 = await invoke(examiner, { action: 'candidates', test_id: testId });
  const c2 = (cands2.data?.candidates || []).find((x: any) => x.id === acc.done.id);
  record('candidates after the pass: «سبق لها اجتياز هذا الاختبار»', c2?.has_passed === true && c2.reasons[0] === 'سبق لها اجتياز هذا الاختبار', JSON.stringify(c2?.reasons));
}

async function cleanup() {
  const ids = Object.values(acc).map((a) => a.id);
  if (batch) {
    const tests = ((await service.from('peer_tests').select('id').eq('cycle_id', batch.cycle)).data || []).map((t: any) => t.id);
    const attempts = tests.length ? ((await service.from('peer_test_attempts').select('id').in('test_id', tests)).data || []).map((a: any) => a.id) : [];
    const steps: [string, () => PromiseLike<any>][] = [
      ['questions', () => service.from('peer_test_attempt_questions').delete().in('attempt_id', attempts.length ? attempts : ['00000000-0000-0000-0000-000000000000'])],
      ['attempts', () => service.from('peer_test_attempts').delete().in('test_id', tests.length ? tests : ['00000000-0000-0000-0000-000000000000'])],
      ['tests', () => service.from('peer_tests').delete().eq('cycle_id', batch!.cycle)],
      ['tasmia', () => service.from('tasmia_submissions').delete().eq('cycle_id', batch!.cycle)],
      ['reviews', () => service.from('review_confirmations').delete().eq('cycle_id', batch!.cycle)],
      ['memberships', () => service.from('batch_memberships').delete().eq('batch_id', batch!.id)],
      ['cycles', () => service.from('cycles').delete().eq('id', batch!.cycle)],
      ['batches', () => service.from('batches').delete().eq('id', batch!.id)],
    ];
    for (const [n, f] of steps) {
      const r = await f();
      if (r.error) console.log(`cleanup ${n}: ${r.error.message}`);
    }
  }
  for (const id of ids) {
    const { error } = await service.auth.admin.deleteUser(id);
    if (error) console.log(`cleanup user: ${error.message}`);
  }
  const left = await service.from('profiles').select('id').in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
  const leftB = await service.from('batches').select('id').like('name', `SMOKE CP ${tag}`);
  const leftT = await service.from('peer_tests').select('id').like('title', `SMOKE ${tag}`);
  record('cleanup: no temporary account, batch or test left', (left.data || []).length === 0 && (leftB.data || []).length === 0 && (leftT.data || []).length === 0);
}

try {
  await run();
} catch (e: any) {
  record('smoke run completed', false, e.stack || String(e));
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
