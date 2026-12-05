// Browser E2E only: an in-memory stand-in for the Supabase client, swapped in for src/lib/supabase.ts
// by tests/e2e/vite.config.ts. The REAL app (components, API client, shared calculations) runs on
// top of it; the database rules themselves (RLS, RPCs, guards) are covered by tests/db.test.ts.
//
// The world (tables + signed-in user) comes from window.__E2E_WORLD__ (set by the test before the
// page loads). Writes are kept in localStorage, so they survive a page reload like server rows do.
// Minimal batch scoping mirrors RLS: a batch admin reads only her batches, a member only her own.

import { getActiveCycleDates, programDayOfDate } from '../../supabase/functions/_shared/logic/calculations.ts';
import { buildProgramSettings } from '../../supabase/functions/_shared/logic/programState.ts';
import { buildProgramPlan, revisionChangeDay, type TrackSegment } from '../../supabase/functions/_shared/logic/programPlan.ts';
import { quarterEndSeq, quarterStartSeq } from '../../supabase/functions/_shared/logic/quranPositions.ts';
import { isValidThreshold } from '../../supabase/functions/_shared/logic/autoElimination.ts';

type Row = Record<string, any>;
type World = { userId: string | null; tables: Record<string, Row[]>; today?: string };

const STORE = 'e2e.world';
const w = window as any;

function load(): World {
  try {
    const saved = window.localStorage.getItem(STORE);
    if (saved) return JSON.parse(saved);
  } catch {
    // no storage: start from the injected world
  }
  return JSON.parse(JSON.stringify(w.__E2E_WORLD__ || { userId: null, tables: {} }));
}
const world: World = load();
const save = () => window.localStorage.setItem(STORE, JSON.stringify(world));
w.__e2e = { world, save };
const table = (name: string) => (world.tables[name] ||= []);
const uid = () => world.userId;
const profile = (id: string | null) => table('profiles').find((p) => p.id === id);
const isMaster = () => !!profile(uid())?.is_master_admin && profile(uid())?.role === 'admin';
const newId = () => crypto.randomUUID();
const err = (message: string, code = 'P0001') => ({ data: null, error: { message, code } });

function managedBatchIds(): Set<string> {
  const p = profile(uid());
  if (!p) return new Set();
  if (isMaster()) return new Set(table('batches').map((b) => b.id));
  if (p.role === 'admin') return new Set(table('batch_memberships').filter((m) => m.user_id === p.id && m.membership_role === 'admin').map((m) => m.batch_id));
  return new Set(table('batch_memberships').filter((m) => m.user_id === p.id && m.membership_role === 'member').map((m) => m.batch_id));
}
const cycleBatch = (cycleId: string) => table('cycles').find((c) => c.id === cycleId)?.batch_id;

/** Row-level visibility (a subset of the Sisters policies, enough for the UI paths under test). */
function visible(name: string, r: Row): boolean {
  const me = uid();
  const batches = managedBatchIds();
  switch (name) {
    case 'batches':
      return batches.has(r.id);
    case 'cycles':
    case 'daily_thoughts':
    case 'distant_review_assignments':
      return batches.has(r.batch_id);
    case 'group_rest_days':
    case 'program_pauses':
    case 'tasmia_submissions':
    case 'review_confirmations':
    case 'peer_tests':
    case 'program_track_segments':
      return batches.has(cycleBatch(r.cycle_id));
    case 'member_status_events':
    case 'auto_elimination_checks': {
      if (r.user_id === me) return true;
      if (profile(me)?.role !== 'admin') return false;
      return batches.has(r.batch_id) || table('batch_memberships').some((m) => m.user_id === r.user_id && m.membership_role === 'member' && batches.has(m.batch_id));
    }
    case 'auto_elimination_runs':
      return profile(me)?.role === 'admin';
    case 'auto_elimination_batch_config':
      return batches.has(r.batch_id);
    case 'auto_elimination_run_batches':
      return profile(me)?.role === 'admin' && batches.has(r.batch_id);
    case 'batch_memberships':
      return batches.has(r.batch_id);
    case 'distant_review_completions': {
      const a = table('distant_review_assignments').find((x) => x.id === r.assignment_id);
      return r.user_id === me || (profile(me)?.role === 'admin' && !!a && batches.has(a.batch_id));
    }
    case 'notification_states':
      return r.user_id === me;
    case 'admin_notification_batch_subscriptions':
      return r.admin_user_id === me && isMaster();
    case 'admin_alert_dismissals':
      return r.admin_user_id === me;
    case 'voided_daily_records':
      return r.user_id === me || (profile(me)?.role === 'admin' && batches.has(cycleBatch(r.cycle_id)));
    default:
      return true;
  }
}

class Query implements PromiseLike<any> {
  private filters: ((r: Row) => boolean)[] = [];
  private orders: [string, boolean][] = [];
  private from = 0;
  private to = Infinity;
  private mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private payload: any = null;
  private singleMode: 'one' | 'maybe' | null = null;
  private embed: string | null = null;
  private embedBatch: string | null = null;
  constructor(private name: string) {}
  select(cols = '*') {
    const m = /(\w+):profiles!\w+\(/.exec(cols);
    this.embed = m ? m[1] : null;
    const b = /(\w+):batches!inner\(/.exec(cols);
    this.embedBatch = b ? b[1] : null;
    return this;
  }
  lt(c: string, v: unknown) {
    this.filters.push((r) => r[c] < (v as any));
    return this;
  }
  eq(c: string, v: unknown) {
    this.filters.push((r) => r[c] === v);
    return this;
  }
  neq(c: string, v: unknown) {
    this.filters.push((r) => r[c] !== v);
    return this;
  }
  in(c: string, vs: unknown[]) {
    this.filters.push((r) => vs.includes(r[c]));
    return this;
  }
  is(c: string, v: unknown) {
    // 'batch.archived_at' on an embedded batch (the directory query).
    const [rel, col] = c.includes('.') ? c.split('.') : [null, c];
    this.filters.push((r) => {
      const row = rel ? table('batches').find((b) => b.id === r.batch_id) ?? {} : r;
      return (row[col] ?? null) === v;
    });
    return this;
  }
  order(c: string, o?: { ascending?: boolean }) {
    this.orders.push([c, o?.ascending !== false]);
    return this;
  }
  range(a: number, b: number) {
    this.from = a;
    this.to = b;
    return this;
  }
  limit(n: number) {
    this.to = this.from + n - 1;
    return this;
  }
  maybeSingle() {
    this.singleMode = 'maybe';
    return this;
  }
  single() {
    this.singleMode = 'one';
    return this;
  }
  insert(v: any) {
    this.mode = 'insert';
    this.payload = v;
    return this;
  }
  update(v: any) {
    this.mode = 'update';
    this.payload = v;
    return this;
  }
  delete() {
    this.mode = 'delete';
    return this;
  }
  then<A = any, B = never>(ok?: ((v: any) => A | PromiseLike<A>) | null, ko?: ((e: any) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return Promise.resolve(this.run()).then(ok, ko);
  }
  private run() {
    const rows = table(this.name);
    if (this.mode === 'insert') {
      const list: Row[] = (Array.isArray(this.payload) ? this.payload : [this.payload]).map((r: Row) => ({ id: newId(), created_at: new Date().toISOString(), ...r }));
      if (this.name === 'tasmia_submissions' || this.name === 'review_confirmations') {
        for (const r of list) {
          // The database guards: the obligation's range comes from the plan (never from the browser).
          const plan = buildProgramPlan(table('program_track_segments').filter((s) => s.cycle_id === r.cycle_id) as TrackSegment[]);
          if (this.name === 'tasmia_submissions') {
            r.program_day ??= r.quarter_number;
            const ob = plan.tasmia(r.program_day);
            if (!ob) return err('لا يوجد ورد تسميع لهذا اليوم.', '23514');
            Object.assign(r, { start_seq: ob.startSeq, end_seq: ob.endSeq, unit: ob.unit, quantity: ob.quantity, quarter_number: ob.startSeq === quarterStartSeq(r.program_day) && ob.endSeq === quarterEndSeq(r.program_day) ? r.program_day : null });
            if (table('tasmia_submissions').some((x) => x.cycle_id === r.cycle_id && x.user_id === r.user_id && (x.program_day ?? x.quarter_number) === r.program_day))
              return err('duplicate key value violates unique constraint', '23505');
          } else {
            const ob = plan.revision(r.program_day);
            if (!ob) return err('لا توجد مراجعة مطلوبة لهذا اليوم.', '23514');
            Object.assign(r, { start_seq: ob.startSeq, end_seq: ob.endSeq, unit: ob.unit, mode: ob.mode, chunk_no: ob.chunkNo, repetition_no: ob.repetitionNo, repetitions: ob.repetitions, start_quarter: null, end_quarter: null });
            if (table('review_confirmations').some((x) => x.cycle_id === r.cycle_id && x.user_id === r.user_id && x.program_day === r.program_day))
              return err('duplicate key value violates unique constraint', '23505');
          }
          const day = this.name === 'tasmia_submissions' ? r.program_day : r.program_day;
          if (table('distant_review_assignments').some((a) => a.cycle_id === r.cycle_id && a.review_date === programToday() && a.cancelled_program_day != null && day >= a.cancelled_program_day))
            return err('تحوّل اليوم إلى يوم مراجعة بعيدة، ولا يوجد ورد يومي جديد اليوم. يرجى تحديث الصفحة.', '23514');
        }
      }
      if (this.name === 'tasmia_submissions') for (const r of list) r.submitted_at ||= new Date().toISOString();
      if (this.name === 'review_confirmations') for (const r of list) r.confirmed_at ||= new Date().toISOString();
      rows.push(...list);
      save();
      return { data: list, error: null };
    }
    let out = rows.filter((r) => visible(this.name, r) && this.filters.every((f) => f(r)));
    if (this.mode === 'update') {
      for (const r of out) Object.assign(r, this.payload);
      save();
      return { data: out, error: null };
    }
    if (this.mode === 'delete') {
      world.tables[this.name] = rows.filter((r) => !out.includes(r));
      save();
      return { data: out, error: null };
    }
    for (const [c, asc] of [...this.orders].reverse())
      out = [...out].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (asc ? 1 : -1));
    out = out.slice(this.from, this.to + 1);
    if (this.embed) out = out.map((r) => ({ ...r, [this.embed!]: profile(r.user_id) ?? null }));
    if (this.embedBatch) out = out.map((r) => ({ ...r, [this.embedBatch!]: table('batches').find((b) => b.id === r.batch_id) ?? null }));
    out = JSON.parse(JSON.stringify(out));
    if (this.singleMode === 'one' && out.length !== 1) return err('JSON object requested, multiple (or no) rows returned', 'PGRST116');
    if (this.singleMode) return { data: out[0] ?? null, error: null };
    return { data: out, error: null };
  }
}

function programToday(): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((x) => [x.type, x.value])
  );
  const d = new Date(`${p.year}-${p.month}-${p.day}T00:00:00Z`);
  if (Number(p.hour) < 5) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const rpcs: Record<string, (args: any) => any> = {
  history_member_names: () => ({ data: [], error: null }),
  notifications_mark_seen: ({ p_items }) => {
    for (const it of p_items) {
      const s = table('notification_states').find((x) => x.user_id === uid() && x.notification_key === it.key);
      if (s) s.seen_at ||= new Date().toISOString();
      else table('notification_states').push({ user_id: uid(), notification_key: it.key, kind: it.kind, tone: it.tone, urgent: it.urgent, title: it.title, body: it.body, seen_at: new Date().toISOString(), archived_at: null, updated_at: new Date().toISOString() });
    }
    save();
    return { data: p_items.length, error: null };
  },
  notification_archive: ({ p_item: it }) => {
    const now = new Date().toISOString();
    const s = table('notification_states').find((x) => x.user_id === uid() && x.notification_key === it.key);
    if (s) Object.assign(s, { archived_at: s.archived_at || now, seen_at: s.seen_at || now, title: it.title, body: it.body, kind: it.kind, tone: it.tone, urgent: it.urgent, updated_at: now });
    else table('notification_states').push({ user_id: uid(), notification_key: it.key, kind: it.kind, tone: it.tone, urgent: it.urgent, title: it.title, body: it.body, seen_at: now, archived_at: now, updated_at: now });
    save();
    return { data: now, error: null };
  },
  set_notification_batch_follow: ({ p_batch_id, p_enabled }) => {
    if (!isMaster()) return err('متابعة الدفعات متاحة للمشرفة العامة فقط', '42501');
    const s = table('admin_notification_batch_subscriptions').find((x) => x.admin_user_id === uid() && x.batch_id === p_batch_id);
    if (s) s.enabled = p_enabled;
    else table('admin_notification_batch_subscriptions').push({ admin_user_id: uid(), batch_id: p_batch_id, enabled: p_enabled });
    save();
    return { data: p_enabled, error: null };
  },
  admin_alert_dismiss: ({ p_batch_id, p_member_id, p_member_name, p_summary }) => {
    if (profile(uid())?.role !== 'admin') return err('هذا الإجراء متاح للمشرفات فقط', '42501');
    if (!managedBatchIds().has(p_batch_id)) return err('لا تملكين صلاحية على هذه الدفعة', '42501');
    const now = new Date().toISOString();
    const rows = table('admin_alert_dismissals');
    const d = rows.find((x) => x.admin_user_id === uid() && x.batch_id === p_batch_id && x.member_user_id === p_member_id);
    if (d) Object.assign(d, { member_name: p_member_name, summary: p_summary });
    else rows.push({ admin_user_id: uid(), batch_id: p_batch_id, member_user_id: p_member_id, member_name: p_member_name, summary: p_summary, dismissed_at: now });
    save();
    return { data: d?.dismissed_at ?? now, error: null };
  },
  admin_alert_restore: ({ p_batch_id, p_member_id }) => {
    const before = table('admin_alert_dismissals').length;
    world.tables.admin_alert_dismissals = table('admin_alert_dismissals').filter((x) => !(x.admin_user_id === uid() && x.batch_id === p_batch_id && x.member_user_id === p_member_id));
    world.tables.notification_states = table('notification_states').filter((x) => !(x.user_id === uid() && x.notification_key.startsWith(`alert:${p_batch_id}:${p_member_id}:`)));
    save();
    return { data: table('admin_alert_dismissals').length < before, error: null };
  },
  complete_distant_review: ({ p_assignment_id }) => {
    const a = table('distant_review_assignments').find((x) => x.id === p_assignment_id);
    if (!a) return err('يوم المراجعة البعيدة غير موجود', 'P0002');
    if (a.review_date > programToday()) return err('لم يحن موعد هذه المراجعة البعيدة بعد.', '23514');
    const done = table('distant_review_completions').find((x) => x.assignment_id === a.id && x.user_id === uid());
    if (done) return { data: { ...done, already_recorded: true }, error: null };
    const row = { id: newId(), assignment_id: a.id, user_id: uid(), completed_at: new Date().toISOString(), completed_on: programToday(), member_name_snapshot: profile(uid())?.full_name };
    table('distant_review_completions').push(row);
    save();
    return { data: { ...row, already_recorded: false }, error: null };
  },
};

/** Same rule as public.distant_review_create_today (tests/db.test.ts covers the real function). */
function createToday(body: any, batchId: string, cycle: Row, today: string) {
  if (table('distant_review_assignments').some((a) => a.cycle_id === cycle.id && a.review_date === today))
    return { data: { error: 'يوجد يوم مراجعة بعيدة مجدول في هذا التاريخ بالفعل.' }, error: null };
  const settings = buildProgramSettings(
    cycle as any,
    table('program_pauses').filter((p) => p.cycle_id === cycle.id) as any,
    table('distant_review_assignments').filter((a) => a.cycle_id === cycle.id).map((a) => a.review_date)
  );
  const restDays = table('group_rest_days').filter((r) => r.cycle_id === cycle.id).map((r) => ({ id: r.id, date: r.rest_date, note: '', added_by_admin_id: '', created_at: r.created_at }));
  const day = programDayOfDate(cycle.starts_on, today, restDays, settings);
  const row = { id: newId(), batch_id: batchId, cycle_id: cycle.id, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), created_by_name_snapshot: profile(uid())?.full_name, review_date: today, start_quarter: body.start_quarter, end_quarter: body.end_quarter, note: body.note || null, cancelled_program_day: day };
  table('distant_review_assignments').push(row);
  let voided = 0;
  if (day !== null) {
    const voidedTable = table('voided_daily_records');
    const base = (r: Row, kind: string) => ({ id: newId(), assignment_id: row.id, cycle_id: r.cycle_id, user_id: r.user_id, kind, original_id: r.id, program_day: day, program_date: today, voided_at: new Date().toISOString(), voided_by: uid() });
    world.tables.tasmia_submissions = table('tasmia_submissions').filter((r) => {
      if (r.cycle_id !== cycle.id || (r.program_day ?? r.quarter_number) !== day) return true;
      voidedTable.push({ ...base(r, 'tasmia'), listener_id: r.listener_id, listener_name_snapshot: r.listener_name_snapshot, notes: r.notes, recorded_at: r.submitted_at });
      voided++;
      return false;
    });
    world.tables.review_confirmations = table('review_confirmations').filter((r) => {
      if (r.cycle_id !== cycle.id || r.program_day !== day) return true;
      voidedTable.push({ ...base(r, 'review'), start_quarter: r.start_quarter, end_quarter: r.end_quarter, recorded_at: r.confirmed_at });
      voided++;
      return false;
    });
  }
  save();
  return { data: { success: true, assignment: row, message: voided > 0 ? `تم تحويل اليوم إلى يوم مراجعة بعيدة، وأُلغي احتساب ${voided} من تسجيلات اليوم ضمن الورد اليومي` : 'تم تحويل اليوم إلى يوم مراجعة بعيدة' }, error: null };
}

/** Same rules as public.program_track_settings_save (tests/plan-parity-db.test.ts covers the real one). */
function saveProgramSettings(body: any, batchId: string, today: string) {
  const cycle = table('cycles').find((c) => c.batch_id === batchId && c.status === 'active');
  const segs = table('program_track_segments');
  const settings = buildProgramSettings(cycle as any, table('program_pauses').filter((p) => p.cycle_id === cycle.id) as any, table('distant_review_assignments').filter((a) => a.cycle_id === cycle.id).map((a) => a.review_date));
  const restDays = table('group_rest_days').filter((r) => r.cycle_id === cycle.id).map((r) => ({ id: r.id, date: r.rest_date, note: '', added_by_admin_id: '', created_at: r.created_at }));
  const next = getActiveCycleDates(cycle.starts_on, today, restDays, settings).length + 1;
  const mine = () => segs.filter((s) => s.cycle_id === cycle.id && !s.cancelled_at) as TrackSegment[];
  const plan = buildProgramPlan(mine());
  const from = body.track === 'revision' ? revisionChangeDay(plan, next) : next;
  for (const s of segs) if (s.cycle_id === cycle.id && s.track === body.track && !s.cancelled_at && s.from_program_day >= next) s.cancelled_at = new Date().toISOString();
  const after = buildProgramPlan(mine());
  const mode = body.track === 'tasmia' ? 'sequential' : body.mode;
  const start = mode === 'trailing' ? null : body.track === 'tasmia' ? after.tasmia(from - 1)?.endSeq ?? 8 : (after.revision(from - 1)?.startSeq ?? 8);
  const row = { id: newId(), cycle_id: cycle.id, track: body.track, from_program_day: from, mode, unit: body.unit, quantity: body.quantity, repetitions: mode === 'chunked' ? body.repetitions : null, start_seq: start, effective_from_date: today, created_by_name_snapshot: profile(uid())?.full_name, created_at: new Date().toISOString(), cancelled_at: null };
  segs.push(row);
  save();
  return { data: { success: true, result: { segment: row, from_program_day: from }, message: 'تم حفظ المقدار اليومي، ويسري ابتداءً من يوم البرنامج التالي' }, error: null };
}

/** Same rules as public.auto_elimination_configure (tests/auto-elimination-db.test.ts covers the real one). */
function configureAutoElimination(body: any, today: string) {
  // Request log (in memory, per page): lets a scenario check that one click sent exactly one request.
  (w.__e2e.configureCalls ||= []).push(JSON.parse(JSON.stringify(body)));
  const fail = (error: string) => ({ data: { error }, error: null });
  if (!isMaster()) return fail('هذا الإجراء متاح للمشرفة العامة فقط');
  if (!table('batches').some((b) => b.id === body.batch_id && !b.archived_at)) return fail('الدفعة غير موجودة أو مؤرشفة');
  if (body.threshold != null && !isValidThreshold(body.threshold)) return fail('عدد أيام التقصير يجب أن يكون عددًا صحيحًا من 1 إلى 30');
  const rows = table('auto_elimination_batch_config');
  const old = rows.find((r) => r.batch_id === body.batch_id) || null;
  const enabled = body.enabled ?? old?.enabled ?? false;
  const threshold = body.threshold ?? old?.threshold ?? 3;
  const from = body.effective_from ?? old?.effective_from ?? null;
  if (enabled && !old?.enabled && !body.effective_from) return fail('اختاري تاريخ بدء احتساب التقصير قبل التفعيل');
  if (body.effective_from && body.effective_from !== old?.effective_from && body.effective_from < today) return fail('لا يمكن أن يبدأ احتساب التقصير بتاريخ ماضٍ');
  if (enabled && !old?.enabled && body.effective_from < today) return fail('لا يمكن أن يبدأ احتساب التقصير بتاريخ ماضٍ');
  if (old && old.enabled === enabled && old.effective_from === from && old.threshold === threshold)
    return { data: { success: true, changed: false, config: old, message: 'لا تغيير: هذه هي إعدادات الدفعة الحالية' }, error: null };
  const previous = old ? { ...old } : null; // the state before this change (as the real RPC returns it)
  const row = old ?? { batch_id: body.batch_id };
  Object.assign(row, { enabled, effective_from: from, threshold, updated_at: new Date().toISOString(), updated_by: uid() });
  if (!old) rows.push(row);
  save();
  const message = enabled && !previous?.enabled
    ? 'تم تفعيل الإقصاء المبدئي التلقائي لهذه الدفعة'
    : enabled
    ? 'تم حفظ إعدادات الإقصاء التلقائي لهذه الدفعة، وتُطبَّق من الفحص التالي'
    : previous?.enabled
    ? 'تم إيقاف الإقصاء المبدئي التلقائي لهذه الدفعة؛ لم يُحذف السجل ولم تُعَد أي عضوة'
    : 'تم حفظ الإعدادات؛ الإقصاء التلقائي ما زال متوقفًا لهذه الدفعة';
  return { data: { success: true, changed: true, config: row, previous, message }, error: null };
}

function adminActions(body: any) {
  const batches = managedBatchIds();
  const today = programToday();
  if (body.action === 'auto-elimination-configure') return configureAutoElimination(body, today);
  if (body.action === 'program-settings-save') {
    if (!batches.has(body.batch_id)) return { data: { error: 'لا تملكين صلاحية إدارة هذه الدفعة' }, error: null };
    return saveProgramSettings(body, body.batch_id, today);
  }
  if (body.action === 'program-settings-cancel') {
    const s = table('program_track_segments').find((x) => x.id === body.segment_id);
    if (s) s.cancelled_at = new Date().toISOString();
    save();
    return { data: { success: true, message: 'تم إلغاء التغيير المجدول' }, error: null };
  }
  if (body.action === 'distant-review-create' || body.action === 'distant-review-update') {
    const existing = body.assignment_id ? table('distant_review_assignments').find((x) => x.id === body.assignment_id) : null;
    const batchId = existing ? existing.batch_id : body.batch_id;
    if (!batches.has(batchId)) return { data: { error: 'لا تملكين صلاحية إدارة هذه الدفعة' }, error: null };
    const cycle = table('cycles').find((c) => c.batch_id === batchId && c.status === 'active');
    if (body.action === 'distant-review-create' && body.review_date === today) return createToday(body, batchId, cycle, today);
    if (body.review_date <= today) return { data: { error: 'يجب أن يكون تاريخ المراجعة البعيدة في المستقبل (بعد اليوم).' }, error: null };
    const row = existing ?? { id: newId(), batch_id: batchId, cycle_id: cycle.id, created_at: new Date().toISOString(), created_by_name_snapshot: profile(uid())?.full_name };
    Object.assign(row, { review_date: body.review_date, start_quarter: body.start_quarter, end_quarter: body.end_quarter, note: body.note || null, updated_at: new Date().toISOString() });
    if (!existing) table('distant_review_assignments').push(row);
    save();
    return { data: { success: true, assignment: row, message: existing ? 'تم تعديل يوم المراجعة البعيدة' : `تمت إضافة يوم المراجعة البعيدة (${body.review_date})` }, error: null };
  }
  if (body.action === 'distant-review-delete') {
    const a = table('distant_review_assignments').find((x) => x.id === body.assignment_id);
    if (!a || !batches.has(a.batch_id) || a.review_date <= today) return { data: { error: 'لا يمكن حذف يوم مراجعة بعيدة حلّ موعده أو مضى؛ يبقى محفوظًا في السجل.' }, error: null };
    world.tables.distant_review_assignments = table('distant_review_assignments').filter((x) => x !== a);
    save();
    return { data: { success: true, message: 'تم حذف يوم المراجعة البعيدة، وعاد هذا التاريخ يومًا عاديًا في البرنامج' }, error: null };
  }
  return { data: { error: 'إجراء غير معروف' }, error: null };
}

const authUser = () => (uid() ? { id: uid(), email: `${uid()}@e2e.local` } : null);

export const supabase: any = {
  from: (name: string) => new Query(name),
  rpc: async (name: string, args: any) => (rpcs[name] ? rpcs[name](args) : err(`unknown rpc ${name}`)),
  functions: {
    invoke: async (name: string, { body }: { body: any }) =>
      name === 'admin-actions' ? adminActions(body) : { data: { error: `unsupported function ${name}` }, error: null },
  },
  auth: {
    getUser: async () => ({ data: { user: authUser() }, error: null }),
    getSession: async () => ({ data: { session: uid() ? { user: authUser() } : null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: async () => {
      world.userId = null;
      save();
      return { error: null };
    },
    signInWithPassword: async () => ({ data: { user: null }, error: { message: 'e2e' } }),
  },
};
// Test hook: lets a scenario send a request exactly as the app would (e.g. a refused admin action).
w.__e2e.supabase = supabase;
