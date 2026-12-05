import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { corsHeaders, json, createAdminClient } from '../_shared/auth.ts';
import { computeBatchDelays, loadBatchProgram, type BatchProgramCycle } from '../_shared/logic/batchDelays.ts';
import { formatArabicDateWithDayName, joinedOnDateFromTimestamp } from '../_shared/logic/calculations.ts';
import { programDate } from '../_shared/logic/programDate.ts';
import {
  buildEliminationItems,
  eliminationConfigState,
  type EliminationCheckRow,
  type EliminationConfig,
  type MemberStatusEventRow,
} from '../_shared/logic/autoElimination.ts';

/*
 * AUTOMATIC INITIAL ELIMINATION (إقصاء مبدئي تلقائي) — run by pg_cron every 15 minutes through pg_net
 * (migration 20261204120400_auto_elimination_schedule.sql), whether or not anyone has the website open.
 *
 * Each run, for every active batch, INDEPENDENTLY: reads the batch's program-state token (version +
 * program date), THEN the batch's own configuration (public.auto_elimination_batch_config — no row or
 * stopped = disabled: its members are not evaluated). An active batch is loaded with the SAME shared code
 * as the dashboards, decided with autoElimination.ts using ITS threshold and effective date, and handed to
 * public.auto_elimination_apply with the configuration used; under the batch lock the database re-checks
 * the token (a configuration change bumps it too) and the configuration itself. A decision computed from a
 * stale snapshot or an old configuration is rejected without writing anything and retried (once now —
 * from fresh data, so a batch stopped meanwhile is then skipped — otherwise on the next run). Every member
 * is evaluated once per program date (the first run after 05:00 Cairo). One batch's failure or malformed
 * configuration never prevents the others; each batch's outcome is logged in auto_elimination_run_batches.
 *
 * Authentication: the shared secret AUTO_ELIMINATION_CRON_SECRET (function secret; the cron job reads the
 * same value from Vault) in the x-cron-secret header. No user session is involved.
 */

const PAGE = 1000;

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) return rows;
  }
}

type Outcome = {
  batch_id: string;
  status: 'evaluated' | 'disabled' | 'skipped' | 'stale' | 'error';
  reason?: string;
  threshold?: number | null;
  effective_from?: string | null;
  checked?: number;
  eliminated?: number;
  error?: string;
};

async function evaluateBatch(admin: SupabaseClient, cycle: BatchProgramCycle, runId: string): Promise<Outcome> {
  // 1. The token first: any change committed after this read (configuration included) makes the decision stale.
  const { data: token, error: tokenError } = await admin.rpc('program_state_token', { p_batch_id: cycle.batch_id });
  if (tokenError || !token) throw new Error(tokenError?.message || 'no program-state token');
  const today = String(token.program_date);
  if (today !== programDate()) return { batch_id: cycle.batch_id, status: 'stale', reason: 'program_date_boundary' };

  // 2. This batch's own configuration (read after the token). Missing / stopped → not evaluated at all.
  const { data: cfg, error: cfgError } = await admin
    .from('auto_elimination_batch_config')
    .select('batch_id, enabled, effective_from, threshold')
    .eq('batch_id', cycle.batch_id)
    .maybeSingle();
  if (cfgError) throw new Error(cfgError.message);
  const config: EliminationConfig | null = cfg
    ? { batch_id: cfg.batch_id, enabled: !!cfg.enabled, effective_from: cfg.effective_from ?? null, threshold: Number(cfg.threshold) }
    : null;
  const base = { batch_id: cycle.batch_id, threshold: config?.threshold ?? null, effective_from: config?.effective_from ?? null };
  const state = eliminationConfigState(config, today);
  if (state === 'disabled') return { ...base, status: 'disabled', reason: config ? 'stopped' : 'not_configured' };
  if (state === 'not_yet_effective') return { ...base, status: 'skipped', reason: 'not_yet_effective' };
  if (state === 'invalid') return { ...base, status: 'error', reason: 'invalid_config', error: 'invalid configuration' };

  // 3. Members already checked today are skipped (one check per member and program date).
  const checkedRows = await fetchAll<{ user_id: string }>((from, to) =>
    admin.from('auto_elimination_checks').select('user_id').eq('batch_id', cycle.batch_id).eq('program_date', today).order('user_id').range(from, to)
  );
  const checkedToday = new Set(checkedRows.map((r) => r.user_id));

  // 4. The batch, with the dashboards' own code.
  const program = await loadBatchProgram(admin, cycle);
  const pending = program.members.filter((m) => !checkedToday.has(m.id));
  if (pending.length === 0) return { ...base, status: 'evaluated', reason: 'already_checked_today', checked: 0, eliminated: 0 };
  const { delayById } = computeBatchDelays(program, today);

  const ids = pending.map((m) => m.id);
  const previousByUser = new Map<string, EliminationCheckRow>();
  const restoreByUser = new Map<string, MemberStatusEventRow>();
  for (let i = 0; i < ids.length; i += 100) {
    const slice = ids.slice(i, i + 100);
    const prev = await fetchAll<EliminationCheckRow>((from, to) =>
      admin
        .from('auto_elimination_checks')
        .select('user_id, program_date, cycle_id, epoch_key, epoch_started_on, tasmia_debt, revision_debt, tasmia_allowance, revision_allowance, tasmia_new, revision_new, outcome')
        .in('user_id', slice)
        .lt('program_date', today)
        .order('program_date', { ascending: false })
        .range(from, to)
    );
    for (const r of prev) if (!previousByUser.has(r.user_id)) previousByUser.set(r.user_id, r);
    const restores = await fetchAll<MemberStatusEventRow>((from, to) =>
      admin
        .from('member_status_events')
        .select('id, user_id, event_type, source, reason_code, reason_text, program_date, details, actor_name_snapshot, member_name_snapshot, batch_id, cycle_id, created_at')
        .in('user_id', slice)
        .eq('event_type', 'restored')
        .order('created_at', { ascending: false })
        .range(from, to)
    );
    for (const r of restores) if (!restoreByUser.has(r.user_id)) restoreByUser.set(r.user_id, r);
  }

  const items = buildEliminationItems({
    config: config!,
    today,
    cycle,
    members: pending,
    delays: delayById,
    previousByUser,
    restoreByUser,
    checkedToday,
    joinedOn: joinedOnDateFromTimestamp,
    dateLabel: formatArabicDateWithDayName,
  });
  if (items.length === 0) return { ...base, status: 'evaluated', checked: 0, eliminated: 0 };

  // 5. Apply under the batch lock with the configuration used; rejected (nothing written) when anything —
  //    the configuration included — changed since step 1.
  const { data, error } = await admin.rpc('auto_elimination_apply', {
    p_batch_id: cycle.batch_id,
    p_version: token.version,
    p_program_date: today,
    p_evaluated_at: token.read_at,
    p_run_id: runId,
    p_config: { enabled: config!.enabled, effective_from: config!.effective_from, threshold: config!.threshold },
    p_items: items,
  });
  if (error) throw new Error(error.message);
  if (data.status === 'stale') return { ...base, status: 'stale', reason: data.reason };
  return { ...base, status: 'evaluated', checked: data.checked ?? 0, eliminated: data.eliminated ?? 0 };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const secret = Deno.env.get('AUTO_ELIMINATION_CRON_SECRET') || '';
  const given = req.headers.get('x-cron-secret') || '';
  if (secret.length < 32 || !timingSafeEqual(given, secret)) return json({ error: 'unauthorized' }, 401);

  const admin = createAdminClient();
  const today = programDate();
  const { data: run, error: runError } = await admin.from('auto_elimination_runs').insert({ program_date: today }).select('id').single();
  if (runError || !run) return json({ error: runError?.message || 'run not recorded' }, 500);

  const finish = async (status: string, totals: Record<string, unknown>) => {
    await admin.from('auto_elimination_runs').update({ status, finished_at: new Date().toISOString(), ...totals }).eq('id', run.id);
    return json({ run_id: run.id, status, ...totals });
  };

  try {
    const { data: cycles, error: cyclesError } = await admin
      .from('cycles')
      .select('id, batch_id, cycle_number, starts_on, batch:batches!inner(archived_at)')
      .eq('status', 'active')
      .is('batch.archived_at', null);
    if (cyclesError) throw new Error(cyclesError.message);

    const outcomes: Outcome[] = [];
    for (const c of (cycles || []) as (BatchProgramCycle & { batch: unknown })[]) {
      const cycle: BatchProgramCycle = { id: c.id, batch_id: c.batch_id, cycle_number: c.cycle_number, starts_on: c.starts_on };
      try {
        let outcome = await evaluateBatch(admin, cycle, run.id);
        // A concurrent change (a configuration change included) made this snapshot stale: recompute once
        // from fresh data — a batch stopped meanwhile is now skipped.
        if (outcome.status === 'stale') outcome = await evaluateBatch(admin, cycle, run.id);
        outcomes.push(outcome);
      } catch (e) {
        console.error('auto-eliminations batch failed', { batch: cycle.batch_id, message: (e as Error).message });
        outcomes.push({ batch_id: cycle.batch_id, status: 'error', error: (e as Error).message });
      }
    }

    // Per-batch log (monitoring): never blocks the run summary.
    if (outcomes.length > 0) {
      const { error: logError } = await admin.from('auto_elimination_run_batches').insert(
        outcomes.map((o) => ({
          run_id: run.id,
          batch_id: o.batch_id,
          status: o.status,
          reason: o.reason?.slice(0, 200) ?? null,
          threshold: o.threshold ?? null,
          effective_from: o.effective_from ?? null,
          checked: o.checked ?? 0,
          eliminated: o.eliminated ?? 0,
          error: o.error?.slice(0, 1000) ?? null,
        }))
      );
      if (logError) console.error('auto-eliminations batch log failed', logError.message);
    }

    const problems = outcomes.filter((o) => o.status === 'error' || o.status === 'stale');
    const evaluatedBatches = outcomes.filter((o) => o.status === 'evaluated').length;
    return await finish(problems.length > 0 ? 'partial' : evaluatedBatches > 0 ? 'ok' : 'disabled', {
      batches: outcomes.length,
      evaluated: outcomes.reduce((s, o) => s + (o.checked || 0), 0),
      eliminated: outcomes.reduce((s, o) => s + (o.eliminated || 0), 0),
      stale: outcomes.filter((o) => o.status === 'stale').length,
      errors: problems.map((o) => ({ batch_id: o.batch_id, status: o.status, reason: o.reason, error: o.error })),
    });
  } catch (e) {
    console.error('auto-eliminations failed', (e as Error).message);
    return await finish('error', { errors: [{ error: (e as Error).message }] });
  }
});
