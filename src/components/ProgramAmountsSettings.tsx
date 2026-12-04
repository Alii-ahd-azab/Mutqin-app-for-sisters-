import React, { useEffect, useMemo, useState } from 'react';
import { BookOpen, BookmarkCheck, CalendarClock, History, ShieldAlert, X } from 'lucide-react';
import type { Batch, CycleInfo, EliminationConfig, GroupSettings, RestDay, TrackSegment } from '../types';
import { api } from '../api/client';
import {
  dailyAmountLabel,
  dateOfProgramDay,
  formatArabicDateWithDayName,
  getActiveCycleDates,
  obligationTitle,
  pageStartSeq,
  programPlanOf,
  quarterStartSeq,
  revisionChangeDay,
} from '../lib/calculations';

/*
 * «مقادير الورد اليومي»: the batch's current daily amounts per track, a form to change them, the pending
 * change (cancellable) and the history. A change saved today starts on the NEXT program day (a chunked
 * revision: after the running chunk's last repetition) and never changes a day that has begun. The date
 * shown for a pending change is DERIVED from its program day with the current calendar, so a rest day,
 * pause or «المراجعة البعيدة» day added later moves it (the program day is what the database keeps).
 */

interface Props {
  batch: Batch;
  settings: GroupSettings;
  restDays: RestDay[];
  cycleInfo: CycleInfo;
  isMasterAdmin: boolean;
  autoEliminationConfig: EliminationConfig | null;
  onSaved: () => void;
}

const MODE_LABEL = { sequential: 'تسميع متتابع', trailing: 'مراجعة آخر ما سُمِّع (نافذة متحركة)', chunked: 'مراجعة مقاطع متتابعة مع تكرار' } as const;

function describe(s: TrackSegment): string {
  const amount = dailyAmountLabel(s.quantity, s.unit);
  if (s.track === 'tasmia') return `التسميع: ${amount}`;
  if (s.mode === 'trailing') return `المراجعة: آخر ${amount.replace(' يوميًا', '')} مما سُمِّع`;
  return `المراجعة: ${amount}، يتكرر المقطع ${s.repetitions} ${s.repetitions === 1 ? 'مرة' : 'مرات'} قبل الانتقال`;
}

export const ProgramAmountsSettings: React.FC<Props> = ({ batch, settings, restDays, cycleInfo, isMasterAdmin, autoEliminationConfig, onSaved }) => {
  const plan = programPlanOf(settings);
  const elapsed = useMemo(
    () => (cycleInfo.has_started ? getActiveCycleDates(settings.start_date, cycleInfo.today_date, restDays, settings).length : 0),
    [cycleInfo.has_started, cycleInfo.today_date, settings, restDays]
  );
  const nextDay = elapsed + 1;
  const segments = settings.track_segments || [];
  const currentOf = (track: 'tasmia' | 'revision') =>
    (track === 'tasmia' ? plan.tasmiaSegments : plan.revisionSegments).filter((s) => s.from_program_day <= Math.max(1, elapsed)).slice(-1)[0];
  const pending = segments.filter((s) => !s.cancelled_at && s.from_program_day > elapsed && s.from_program_day > 1);
  const curT = currentOf('tasmia');
  const curR = currentOf('revision');

  const [tUnit, setTUnit] = useState<'quarter' | 'page'>(curT?.unit || 'quarter');
  const [tQty, setTQty] = useState(curT?.quantity || 1);
  const [tStart, setTStart] = useState<number | ''>('');
  const [rMode, setRMode] = useState<'trailing' | 'chunked'>((curR?.mode as 'trailing' | 'chunked') || 'trailing');
  const [rUnit, setRUnit] = useState<'quarter' | 'page'>(curR?.unit || 'quarter');
  const [rQty, setRQty] = useState(curR?.quantity || 8);
  const [rReps, setRReps] = useState(curR?.repetitions || 3);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    setTUnit(curT?.unit || 'quarter');
    setTQty(curT?.quantity || 1);
    setRMode((curR?.mode as 'trailing' | 'chunked') || 'trailing');
    setRUnit(curR?.unit || 'quarter');
    setRQty(curR?.quantity || 8);
    setRReps(curR?.repetitions || 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch.id, settings]);

  const revisionFrom = revisionChangeDay(plan, nextDay);
  const dateLabel = (day: number) => {
    const d = dateOfProgramDay(settings, restDays, day);
    return d ? formatArabicDateWithDayName(d) : '—';
  };

  const save = async (track: 'tasmia' | 'revision') => {
    setBusy(track);
    setMsg(null);
    try {
      const startSeq =
        track === 'tasmia' && !cycleInfo.has_started && tStart !== ''
          ? tUnit === 'page'
            ? pageStartSeq(Number(tStart))
            : quarterStartSeq(Number(tStart))
          : null;
      const res = await api.adminSaveProgramSettings(
        track === 'tasmia'
          ? { batch_id: batch.id, track, unit: tUnit, quantity: tQty, start_seq: startSeq }
          : { batch_id: batch.id, track, mode: rMode, unit: rUnit, quantity: rQty, repetitions: rMode === 'chunked' ? rReps : null }
      );
      setMsg({ ok: true, text: res.message });
      onSaved();
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || 'تعذر الحفظ' });
    } finally {
      setBusy(null);
    }
  };

  const cancel = async (s: TrackSegment) => {
    if (!s.id) return;
    setBusy(s.id);
    setMsg(null);
    try {
      const res = await api.adminCancelProgramSettings(batch.id, s.id);
      setMsg({ ok: true, text: res.message });
      onSaved();
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || 'تعذر الإلغاء' });
    } finally {
      setBusy(null);
    }
  };

  const numberInput = (value: number, set: (n: number) => void, max: number, id: string, label: string) => (
    <label className="flex flex-col gap-1 text-[11px] font-bold text-stone-600">
      <span>{label}</span>
      <input
        id={id}
        type="number"
        min={1}
        max={max}
        value={value}
        onChange={(e) => set(Math.max(1, Math.min(max, Number(e.target.value) || 1)))}
        className="w-full px-3 py-2 rounded-xl border border-stone-200 bg-white text-sm font-bold text-stone-900 focus:border-emerald-600 outline-hidden"
      />
    </label>
  );
  const unitSelect = (value: 'quarter' | 'page', set: (u: 'quarter' | 'page') => void, id: string) => (
    <label className="flex flex-col gap-1 text-[11px] font-bold text-stone-600">
      <span>الوحدة</span>
      <select id={id} value={value} onChange={(e) => set(e.target.value as 'quarter' | 'page')} className="w-full px-3 py-2 rounded-xl border border-stone-200 bg-white text-sm font-bold focus:border-emerald-600 outline-hidden">
        <option value="page">صفحة (مصحف المدينة)</option>
        <option value="quarter">ربع حزب</option>
      </select>
    </label>
  );

  return (
    <div id="program-amounts-settings" className="bg-white rounded-3xl border border-stone-200 shadow-xs p-5 sm:p-6 space-y-5">
      <div className="space-y-1">
        <h3 className="font-bold text-base text-stone-900 flex items-center gap-2">
          <CalendarClock className="w-5 h-5 text-emerald-700" />
          مقادير الورد اليومي — «{batch.name}»
        </h3>
        <p className="text-xs text-stone-500 leading-relaxed">
          أي تغيير يسري ابتداءً من <strong>يوم البرنامج التالي</strong> ولا يغيّر ورد اليوم أو ما مضى. أيام الراحة والإيقاف والمراجعة البعيدة لا تستهلك يومًا ولا تكرارًا. ويُكمل التسميع من حيث انتهى بلا تكرار ولا تخطٍّ عند تغيير الوحدة.
        </p>
      </div>

      {msg && (
        <div id="program-settings-message" className={`p-3 rounded-xl text-xs font-semibold border ${msg.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-rose-50 border-rose-200 text-rose-800'}`}>
          {msg.text}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Tasmi'a */}
        <div className="p-4 rounded-2xl bg-pink-50/40 border border-pink-100 space-y-3">
          <div className="flex items-center gap-2 font-bold text-sm text-stone-900">
            <BookOpen className="w-4 h-4 text-pink-600" />
            التسميع
          </div>
          {curT && <div id="current-tasmia-setting" className="text-xs text-stone-700">الحالي: <strong>{dailyAmountLabel(curT.quantity, curT.unit)}</strong></div>}
          <div className="grid grid-cols-2 gap-2">
            {unitSelect(tUnit, setTUnit, 'tasmia-unit')}
            {numberInput(tQty, setTQty, tUnit === 'page' ? 60 : 40, 'tasmia-quantity', 'المقدار اليومي')}
          </div>
          {!cycleInfo.has_started && (
            <label className="flex flex-col gap-1 text-[11px] font-bold text-stone-600">
              <span>موضع البداية ({tUnit === 'page' ? 'رقم الصفحة' : 'رقم الربع'}) — اختياري، قبل انطلاق الدورة فقط</span>
              <input
                id="tasmia-start"
                type="number"
                min={1}
                max={tUnit === 'page' ? 604 : 240}
                value={tStart}
                placeholder={tUnit === 'page' ? '2 (سورة البقرة)' : '1 (سورة البقرة)'}
                onChange={(e) => setTStart(e.target.value === '' ? '' : Math.max(1, Math.min(tUnit === 'page' ? 604 : 240, Number(e.target.value) || 1)))}
                className="w-full px-3 py-2 rounded-xl border border-stone-200 bg-white text-sm focus:border-emerald-600 outline-hidden"
              />
            </label>
          )}
          <div className="text-[11px] text-stone-500">يسري من يوم البرنامج {nextDay} — {dateLabel(nextDay)}</div>
          <button id="save-tasmia-settings" disabled={!!busy} onClick={() => save('tasmia')} className="w-full py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold disabled:opacity-50 cursor-pointer">
            {busy === 'tasmia' ? 'جاري الحفظ...' : 'حفظ مقدار التسميع'}
          </button>
        </div>

        {/* Self-revision */}
        <div className="p-4 rounded-2xl bg-amber-50/40 border border-amber-100 space-y-3">
          <div className="flex items-center gap-2 font-bold text-sm text-stone-900">
            <BookmarkCheck className="w-4 h-4 text-amber-700" />
            المراجعة الذاتية
          </div>
          {curR && <div id="current-revision-setting" className="text-xs text-stone-700">الحالي: <strong>{describe(curR).replace('المراجعة: ', '')}</strong></div>}
          <label className="flex flex-col gap-1 text-[11px] font-bold text-stone-600">
            <span>طريقة المراجعة</span>
            <select id="revision-mode" value={rMode} onChange={(e) => setRMode(e.target.value as 'trailing' | 'chunked')} className="w-full px-3 py-2 rounded-xl border border-stone-200 bg-white text-sm font-bold focus:border-emerald-600 outline-hidden">
              <option value="trailing">{MODE_LABEL.trailing}</option>
              <option value="chunked">{MODE_LABEL.chunked}</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-2">
            {unitSelect(rUnit, setRUnit, 'revision-unit')}
            {numberInput(rQty, setRQty, rUnit === 'page' ? 60 : 40, 'revision-quantity', rMode === 'trailing' ? 'مقدار النافذة' : 'المقدار اليومي')}
          </div>
          {rMode === 'chunked' && numberInput(rReps, setRReps, 30, 'revision-repetitions', 'عدد مرات التكرار قبل الانتقال إلى المقطع التالي')}
          <div className="text-[11px] text-stone-500 leading-relaxed">
            {rMode === 'chunked'
              ? 'كل يوم برنامج يُحتسب تكرارًا واحدًا للمقطع (تأكيد واحد فقط لكل يوم)، وبعد اكتمال التكرارات تنتقل المراجعة إلى المقطع التالي للجميع.'
              : 'كل يوم تُراجَع آخر الكمية المحددة مما سُمِّع حتى ورد ذلك اليوم.'}
          </div>
          <div className="text-[11px] text-stone-500">
            يسري من يوم البرنامج {revisionFrom} — {dateLabel(revisionFrom)}
            {revisionFrom > nextDay && ' (بعد اكتمال تكرارات المقطع الحالي)'}
          </div>
          <button id="save-revision-settings" disabled={!!busy} onClick={() => save('revision')} className="w-full py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold disabled:opacity-50 cursor-pointer">
            {busy === 'revision' ? 'جاري الحفظ...' : 'حفظ إعداد المراجعة'}
          </button>
        </div>
      </div>

      {pending.length > 0 && (
        <div id="pending-program-settings" className="p-3 rounded-2xl bg-sky-50 border border-sky-200 space-y-2 text-xs">
          <div className="font-bold text-sky-900">تغييرات مجدولة:</div>
          {pending.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-sky-900">
                {describe(s)} — من يوم البرنامج {s.from_program_day} (<span className="pending-setting-date">{dateLabel(s.from_program_day)}</span>)
              </span>
              <button disabled={!!busy} onClick={() => cancel(s)} className="px-2 py-1 rounded-lg bg-white border border-sky-300 text-sky-800 font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50">
                <X className="w-3 h-3" />
                إلغاء التغيير
              </button>
            </div>
          ))}
        </div>
      )}

      <div>
        <button onClick={() => setShowHistory((v) => !v)} className="text-xs font-bold text-stone-600 flex items-center gap-1.5 cursor-pointer">
          <History className="w-4 h-4" />
          {showHistory ? 'إخفاء سجل التغييرات' : 'عرض سجل تغييرات المقادير'}
        </button>
        {showHistory && (
          <ol id="program-settings-history" className="mt-2 space-y-1 text-[11px] text-stone-600">
            {[...segments].sort((a, b) => a.from_program_day - b.from_program_day || String(a.created_at).localeCompare(String(b.created_at))).map((s) => (
              <li key={s.id} className={s.cancelled_at ? 'line-through opacity-60' : ''}>
                يوم البرنامج {s.from_program_day} ({dateLabel(s.from_program_day)}): {describe(s)}
                {s.created_by_name ? ` — ${s.created_by_name}` : ''}
                {s.cancelled_at ? ' — أُلغي' : ''}
              </li>
            ))}
          </ol>
        )}
      </div>

      {cycleInfo.tasmia_today && (
        <div className="text-[11px] text-stone-500">ورد التسميع لليوم: <strong>{obligationTitle(cycleInfo.tasmia_today)}</strong> — مدة الدورة بالإعدادات الحالية: {plan.totalDays} يوم برنامج</div>
      )}

      <AutoEliminationCard isMasterAdmin={isMasterAdmin} config={autoEliminationConfig} today={cycleInfo.today_date} onSaved={onSaved} />
    </div>
  );
};

/** Automatic initial elimination: status for every admin; on/off and first date for master admins. */
const AutoEliminationCard: React.FC<{ isMasterAdmin: boolean; config: EliminationConfig | null; today: string; onSaved: () => void }> = ({ isMasterAdmin, config, today, onSaved }) => {
  const [from, setFrom] = useState(config?.effective_from && config.effective_from > today ? config.effective_from : today);
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof api.getAutoEliminationRuns>>>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.getAutoEliminationRuns(3).then((r) => !cancelled && setRuns(r));
    return () => {
      cancelled = true;
    };
  }, [config?.enabled, config?.effective_from]);

  const set = async (enabled: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.adminConfigureAutoElimination(enabled, enabled ? from : null);
      setMsg({ ok: true, text: res.message });
      onSaved();
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || 'تعذر الحفظ' });
    } finally {
      setBusy(false);
    }
  };

  const active = !!config?.enabled && !!config.effective_from;
  return (
    <div id="auto-elimination-settings" className="p-4 rounded-2xl bg-rose-50/50 border border-rose-200 space-y-2 text-xs">
      <div className="font-bold text-sm text-rose-950 flex items-center gap-2">
        <ShieldAlert className="w-4 h-4 text-rose-700" />
        الإقصاء المبدئي التلقائي
      </div>
      <p className="text-rose-900/90 leading-relaxed">
        يُقصى العضو مبدئيًا (إقصاء قابل للتراجع، دون حذف) عند بلوغه {config?.threshold ?? 3} أيام فائتة <strong>جديدة</strong> في التسميع أو في المراجعة الذاتية. ما فات قبل بدء العمل بالقاعدة — أو قبل إعادة التفعيل — لا يُحتسب. يعمل الفحص تلقائيًا كل صباح بعد الساعة 5:00 بتوقيت القاهرة دون حاجة لفتح الموقع.
      </p>
      <div id="auto-elimination-status" className="font-bold text-rose-950">
        الحالة: {active ? `مفعّل منذ ${formatArabicDateWithDayName(config!.effective_from!)}` : 'غير مفعّل'}
      </div>
      {runs[0] && (
        <div className="text-[11px] text-stone-600">
          آخر فحص تلقائي: {new Date(runs[0].started_at).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })} — {runs[0].status === 'ok' ? 'تم' : runs[0].status === 'disabled' ? 'القاعدة غير مفعّلة' : runs[0].status}
          {runs[0].eliminated > 0 ? ` — أُقصي ${runs[0].eliminated}` : ''}
        </div>
      )}
      {isMasterAdmin && (
        <div className="flex items-end gap-2 flex-wrap pt-1">
          {!active && (
            <label className="flex flex-col gap-1 text-[11px] font-bold text-stone-600">
              <span>يبدأ احتساب الأيام الفائتة من</span>
              <input id="auto-elimination-from" type="date" min={today} value={from} onChange={(e) => setFrom(e.target.value)} className="px-3 py-2 rounded-xl border border-stone-200 bg-white" />
            </label>
          )}
          <button
            id={active ? 'auto-elimination-disable' : 'auto-elimination-enable'}
            disabled={busy}
            onClick={() => set(!active)}
            className={`px-4 py-2 rounded-xl font-bold text-white disabled:opacity-50 cursor-pointer ${active ? 'bg-stone-600 hover:bg-stone-700' : 'bg-rose-700 hover:bg-rose-800'}`}
          >
            {active ? 'إيقاف الإقصاء التلقائي' : 'تفعيل الإقصاء التلقائي'}
          </button>
        </div>
      )}
      {msg && <div className={`text-[11px] font-semibold ${msg.ok ? 'text-emerald-800' : 'text-rose-800'}`}>{msg.text}</div>}
    </div>
  );
};
