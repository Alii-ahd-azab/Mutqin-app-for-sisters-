import React, { useState, useMemo, useEffect } from 'react';
import { DistantReviewAssignment, DistantReviewCompletion, RecitationLog, RevisionLog, User, VoidedDailyRecord } from '../types';
import {
  formatArabicDateWithDayName,
  ayahOfSeq,
  quarterOfSeq,
  obligationTitle,
  obligationShort,
  legacyQuarterRange,
  quarterStartSeq,
  repetitionLabel,
  isUnitBoundary,
  END_SEQ,
  type QuranUnit,
} from '../lib/calculations';
import { getQuarterInfo } from '../data/quranData';
import { CheckCircle2, Calendar, MessageSquare, BookMarked, Check, UserCheck, Headphones, Pencil, Clock, BookOpenCheck, Ban } from 'lucide-react';
import { CorrectListenerModal } from './Modals';

// Mirrors the database rule: one listener correction within 12 hours of submitting.
const LISTENER_EDIT_WINDOW_MS = 12 * 60 * 60 * 1000;

interface MemberHistoryViewProps {
  currentUser: User;
  recitations: RecitationLog[];
  revisions: RevisionLog[];
  peerMembers: User[];
  onCorrectListener: (submissionId: string, newListenerId: string) => Promise<void>;
  // «المراجعة البعيدة»: her completed ones (kept permanently) and the ones still owed
  distantHistory?: { assignment: DistantReviewAssignment; completion?: DistantReviewCompletion }[];
  // Her normal submissions of a program day that was cancelled the same day (never counted)
  voidedRecords?: VoidedDailyRecord[];
}

const VOIDED_LABEL = 'أُلغي احتسابه: تحوّل اليوم إلى مراجعة بعيدة';

/** Title, sura and juz of a recorded range (legacy rows: their quarter → «الربع رقم N»). */
function rangeInfo(start: number, end: number, unit: QuranUnit = 'quarter') {
  return {
    title: obligationTitle({ startSeq: start, endSeq: end, unit }),
    short: obligationShort({ startSeq: start, endSeq: end, unit }),
    surah: ayahOfSeq(start).surahName,
    endSurah: ayahOfSeq(Math.min(end, END_SEQ) - 1).surahName,
    juz: Math.max(1, Math.ceil(quarterOfSeq(start) / 8)),
  };
}

function recitationInfo(r: Pick<RecitationLog, 'start_seq' | 'end_seq' | 'unit' | 'quarter_number' | 'program_day'>) {
  const [s, e] = r.start_seq != null && r.end_seq != null ? [r.start_seq, r.end_seq] : legacyQuarterRange(r.quarter_number || r.program_day || 1);
  return rangeInfo(s, e, r.unit ?? 'quarter');
}

/** «مراجعة من الربع X إلى Y» for whole quarters (legacy wording), «مراجعة الصفحات …» otherwise. */
function revisionTitle(r: { start_seq?: number; end_seq?: number; unit?: QuranUnit; review_start_quarter?: number; review_end_quarter?: number; repetition_no?: number; repetitions?: number }) {
  const s = r.start_seq ?? (r.review_start_quarter ? quarterStartSeq(r.review_start_quarter) : undefined);
  const e = r.end_seq ?? (r.review_end_quarter ? quarterStartSeq(r.review_end_quarter + 1) : undefined);
  if (s == null || e == null) return { title: 'مراجعة', surahs: '' };
  const info = rangeInfo(s, e, r.unit ?? 'quarter');
  const wholeQuarters = (r.unit ?? 'quarter') === 'quarter' && isUnitBoundary('quarter', s) && (e === END_SEQ || isUnitBoundary('quarter', e));
  const base = wholeQuarters ? `مراجعة من الربع ${quarterOfSeq(s)} إلى ${quarterOfSeq(e - 1)}` : `مراجعة ${info.title}`;
  const rep = repetitionLabel({ repetitionNo: r.repetition_no ?? null, repetitions: r.repetitions ?? null });
  return { title: rep ? `${base} — ${rep}` : base, surahs: info.surah === info.endSurah ? info.surah : `${info.surah} - ${info.endSurah}` };
}

const VoidedRow: React.FC<{ record: VoidedDailyRecord }> = ({ record: v }) => {
  const qInfo = v.start_seq != null && v.end_seq != null ? rangeInfo(v.start_seq, v.end_seq, v.unit) : rangeInfo(...legacyQuarterRange(v.program_day));
  return (
    <div id={`voided-${v.kind}-${v.program_day}`} className="voided-record py-3 flex items-start justify-between gap-3 text-xs opacity-80">
      <div className="space-y-1">
        <div className="flex items-center gap-2 flex-wrap">
          {v.kind === 'tasmia' ? (
            <>
              <span className="font-bold text-stone-600">{qInfo.title}</span>
              <span className="text-stone-400">
                ({qInfo.surah} - الجزء {qInfo.juz})
              </span>
            </>
          ) : (
            <span className="font-bold text-stone-600">
              {revisionTitle(v).title}
            </span>
          )}
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-stone-100 text-stone-600 border border-stone-300">
            <Ban className="w-3 h-3 text-stone-500" />
            {VOIDED_LABEL}
          </span>
        </div>
        {v.listener_name && (
          <div className="text-[11px] text-stone-500 flex items-center gap-1.5">
            <UserCheck className="w-3 h-3 text-stone-400" />
            <span>الزميل المستمع: {v.listener_name}</span>
          </div>
        )}
        {v.notes && (
          <p className="text-[11px] text-stone-500 flex items-center gap-1">
            <MessageSquare className="w-3 h-3 text-stone-400 shrink-0" />
            <span>{v.notes}</span>
          </p>
        )}
      </div>
      <div className="text-left shrink-0 text-stone-400 text-[11px] flex items-center gap-1">
        <Calendar className="w-3 h-3" />
        <span>{v.date}</span>
      </div>
    </div>
  );
};

export const MemberHistoryView: React.FC<MemberHistoryViewProps> = ({
  currentUser,
  recitations,
  revisions,
  peerMembers,
  onCorrectListener,
  distantHistory = [],
  voidedRecords = [],
}) => {
  const [activeTab, setActiveTab] = useState<'recitations' | 'revisions' | 'distant' | 'listening'>('recitations');
  const [editingRecitation, setEditingRecitation] = useState<RecitationLog | null>(null);
  const [successMsg, setSuccessMsg] = useState('');
  // Re-evaluated every minute so the edit action disappears when the window closes
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!successMsg) return;
    const timer = window.setTimeout(() => setSuccessMsg(''), 4000);
    return () => window.clearTimeout(timer);
  }, [successMsg]);

  const canCorrectListener = (rec: RecitationLog) =>
    !rec.listener_changed_at && now <= new Date(rec.created_at).getTime() + LISTENER_EDIT_WINDOW_MS;

  const handleCorrectListener = async (submissionId: string, newListenerId: string) => {
    await onCorrectListener(submissionId, newListenerId);
    setSuccessMsg('تم تعديل المستمعة بنجاح');
  };

  // Logs of the current user
  const myRecitations = recitations.filter(
    (r) => r.member_id === currentUser.id || r.reciter_id === currentUser.id
  );
  const myRevisions = revisions.filter((r) => r.member_id === currentUser.id);
  const myVoided = voidedRecords.filter((v) => v.member_id === currentUser.id);
  const myVoidedRecitations = myVoided.filter((v) => v.kind === 'tasmia');
  const myVoidedRevisions = myVoided.filter((v) => v.kind === 'review');

  // Recitations where current user was the listening peer for colleagues
  const myListeningSessions = useMemo(() => {
    return recitations
      .filter(
        (r) => r.listener_id === currentUser.id && (r.member_id || r.reciter_id) !== currentUser.id
      )
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [recitations, currentUser.id]);

  return (
    <div className="bg-white rounded-2xl border border-pink-100 shadow-2xs overflow-hidden">
      {/* Tab bar */}
      <div className="grid grid-cols-2 sm:grid-cols-4 border-b border-pink-100 bg-pink-50/40 p-1.5 gap-1 text-xs font-bold">
        <button
          onClick={() => setActiveTab('recitations')}
          className={`flex-1 py-2 px-3 rounded-xl flex items-center justify-center gap-2 transition ${
            activeTab === 'recitations'
              ? 'bg-white text-rose-950 shadow-2xs border border-pink-200'
              : 'text-stone-600 hover:text-stone-900'
          }`}
        >
          <BookMarked className="w-3.5 h-3.5 text-pink-600" />
          <span>سجل التسميع ({myRecitations.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('revisions')}
          className={`flex-1 py-2 px-3 rounded-xl flex items-center justify-center gap-2 transition ${
            activeTab === 'revisions'
              ? 'bg-white text-rose-950 shadow-2xs border border-pink-200'
              : 'text-stone-600 hover:text-stone-900'
          }`}
        >
          <Check className="w-3.5 h-3.5 text-pink-600" />
          <span>سجل المراجعات ({myRevisions.length})</span>
        </button>

        <button
          id="history-tab-distant"
          onClick={() => setActiveTab('distant')}
          className={`flex-1 py-2 px-3 rounded-xl flex items-center justify-center gap-2 transition ${
            activeTab === 'distant'
              ? 'bg-white text-rose-950 shadow-2xs border border-pink-200'
              : 'text-stone-600 hover:text-stone-900'
          }`}
        >
          <BookOpenCheck className="w-3.5 h-3.5 text-pink-600" />
          <span>المراجعة البعيدة ({distantHistory.filter((h) => h.completion).length})</span>
        </button>

        <button
          onClick={() => setActiveTab('listening')}
          className={`flex-1 py-2 px-3 rounded-xl flex items-center justify-center gap-2 transition ${
            activeTab === 'listening'
              ? 'bg-white text-rose-950 shadow-2xs border border-pink-200'
              : 'text-stone-600 hover:text-stone-900'
          }`}
        >
          <Headphones className="w-3.5 h-3.5 text-pink-600" />
          <span>سجل الاستماع ({myListeningSessions.length})</span>
        </button>
      </div>

      {successMsg && (
        <div className="mx-4 mt-3 p-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs font-bold text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Content list */}
      <div className="p-4 divide-y divide-stone-100 max-h-[380px] overflow-y-auto">
        {activeTab === 'listening' ? (
          <div className="space-y-3">
            <div className="p-3 bg-emerald-50/80 border border-emerald-200/80 rounded-xl flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-700 text-white flex items-center justify-center font-bold text-xs shrink-0 shadow-xs font-mono">
                  {myListeningSessions.length}
                </div>
                <div>
                  <span className="font-bold text-emerald-950 block">
                    إجمالي جلسات الاستماع لزميلاتك منذ بداية الدورة
                  </span>
                  <span className="text-[11px] text-emerald-800">
                    شكر الله سعيك في إعانة أخواتك على التسميع والتثبيت
                  </span>
                </div>
              </div>
            </div>

            {myListeningSessions.length === 0 ? (
              <div className="text-center py-8 text-stone-400 text-xs">
                لم تُسَجَّل أي جلسة استماع لزملائك بعد. عندما يختارك زملاؤك كمستمعة لهم عند تسجيل تسميعهم، ستظهر جميع الجلسات هنا.
              </div>
            ) : (
              <div className="divide-y divide-stone-100">
                {myListeningSessions.map((rec) => {
                  const qInfo = recitationInfo(rec);
                  const reciterName = rec.reciter_name || rec.member_name || 'أحد الزملاء';
                  return (
                    <div key={rec.id} className="py-3 flex items-start justify-between gap-3 text-xs">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-stone-900">
                            استمعت للزميل: <strong className="text-emerald-800">{reciterName}</strong>
                          </span>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-stone-100 text-stone-700 border border-stone-200">
                            {qInfo.short} ({qInfo.surah} - الجزء {qInfo.juz})
                          </span>
                        </div>

                        {rec.notes && (
                          <p className="text-[11px] text-stone-500 flex items-center gap-1">
                            <MessageSquare className="w-3 h-3 text-stone-400 shrink-0" />
                            <span>{rec.notes}</span>
                          </p>
                        )}
                      </div>

                      <div className="text-left shrink-0 text-stone-400 text-[11px] flex items-center gap-1 font-mono">
                        <Calendar className="w-3 h-3" />
                        <span>{rec.date}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === 'distant' ? (
          distantHistory.length === 0 ? (
            <div className="text-center py-8 text-stone-400 text-xs">لا توجد أيام مراجعة بعيدة في سجلكِ بعد.</div>
          ) : (
            distantHistory.map(({ assignment: a, completion: c }) => {
              const late = !!c && c.completed_on > a.review_date;
              return (
                <div key={a.id} id={`distant-history-${a.review_date}`} className="py-3 flex items-start justify-between gap-3 text-xs">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-stone-900">المراجعة البعيدة</span>
                      <span className="text-stone-500">
                        من بداية الربع {a.start_quarter} حتى بداية الربع {a.end_quarter} ({getQuarterInfo(a.start_quarter).surahName} - {getQuarterInfo(a.end_quarter).surahName})
                      </span>
                      {c ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                          {late ? 'تم الإنجاز (متأخرًا)' : 'تم الإنجاز'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                          <Clock className="w-3 h-3 text-amber-700" />
                          لم تُنجز بعد
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-stone-600">
                      موعدها: <strong>{formatArabicDateWithDayName(a.review_date)}</strong>
                      {c && late && (
                        <>
                          {' '}• تمت: <strong>{formatArabicDateWithDayName(c.completed_on)}</strong>
                        </>
                      )}
                    </p>
                    {a.note && (
                      <p className="text-stone-500 text-[11px] flex items-center gap-1">
                        <MessageSquare className="w-3 h-3 text-stone-400 shrink-0" />
                        <span>{a.note}</span>
                      </p>
                    )}
                  </div>
                  <div className="text-left shrink-0 text-stone-400 text-[11px] flex items-center gap-1 font-mono">
                    <Calendar className="w-3 h-3" />
                    <span>{a.review_date}</span>
                  </div>
                </div>
              );
            })
          )
        ) : activeTab === 'revisions' ? (
          myRevisions.length === 0 && myVoidedRevisions.length === 0 ? (
            <div className="text-center py-8 text-stone-400 text-xs">
              لم تسجل أي مراجعة بعد.
            </div>
          ) : (
            <>
            {myVoidedRevisions.map((v) => (
              <VoidedRow key={v.id} record={v} />
            ))}
            {myRevisions.map((rev) => {
              const rt = revisionTitle(rev);
              return (
                <div key={rev.id} className="py-3 flex items-start justify-between gap-3 text-xs">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-stone-900">
                        {rt.title}
                      </span>
                      <span className="text-stone-400">
                        ({rt.surahs})
                      </span>
                    </div>
                    {rev.notes && (
                      <p className="text-stone-500 text-[11px] flex items-center gap-1">
                        <MessageSquare className="w-3 h-3 text-stone-400 shrink-0" />
                        <span>{rev.notes}</span>
                      </p>
                    )}
                  </div>
                  <div className="text-left shrink-0 text-stone-400 text-[11px] flex items-center gap-1">
                    <Calendar className="w-3 h-3" />
                    <span>{rev.date}</span>
                  </div>
                </div>
              );
            })}
            </>
          )
        ) : myRecitations.length === 0 && myVoidedRecitations.length === 0 ? (
          <div className="text-center py-8 text-stone-400 text-xs">
            لم تسجل أي تسميع بعد. يمكنك تسجيل تسميع اليوم من اللوحة الرئيسية أعلاه.
          </div>
        ) : (
          <>
          {myVoidedRecitations.map((v) => (
            <VoidedRow key={v.id} record={v} />
          ))}
          {myRecitations.map((rec) => {
            const qInfo = recitationInfo(rec);
            return (
              <div key={rec.id} className="py-3 flex items-start justify-between gap-3 text-xs">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-stone-900">
                      {qInfo.title}
                    </span>
                    <span className="text-stone-500">
                      ({qInfo.surah} - الجزء {qInfo.juz})
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                      <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                      تم الإتمام
                    </span>
                  </div>

                  {rec.listener_name && (
                    <div className="text-[11px] text-stone-600 flex items-center gap-1.5 flex-wrap">
                      <UserCheck className="w-3 h-3 text-stone-400" />
                      <span>الزميل المستمع: <strong>{rec.listener_name}</strong></span>
                      {rec.listener_changed_at ? (
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] bg-stone-100 text-stone-500 border border-stone-200">
                          تم تعديل المستمعة مسبقًا
                        </span>
                      ) : (
                        canCorrectListener(rec) && (
                          <button
                            type="button"
                            onClick={() => setEditingRecitation(rec)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold text-pink-700 bg-pink-50 border border-pink-200 hover:bg-pink-100 transition cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                            تعديل المستمعة
                          </button>
                        )
                      )}
                    </div>
                  )}

                  {rec.notes && (
                    <p className="text-[11px] text-stone-500 flex items-center gap-1">
                      <MessageSquare className="w-3 h-3 text-stone-400 shrink-0" />
                      <span>{rec.notes}</span>
                    </p>
                  )}
                </div>

                <div className="text-left shrink-0 text-stone-400 text-[11px] flex items-center gap-1">
                  <Calendar className="w-3 h-3" />
                  <span>{rec.date}</span>
                </div>
              </div>
            );
          })}
          </>
        )}
      </div>

      <CorrectListenerModal
        recitation={editingRecitation}
        onClose={() => setEditingRecitation(null)}
        onSubmit={handleCorrectListener}
        members={peerMembers}
      />
    </div>
  );
};
