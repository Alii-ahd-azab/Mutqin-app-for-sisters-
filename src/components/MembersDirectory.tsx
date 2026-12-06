import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  ArrowLeftRight,
  Clock,
  Crown,
  History,
  Layers,
  Pencil,
  RotateCcw,
  Search,
  Shield,
  Trash2,
  UserCheck,
  UserMinus,
  UserX,
  X,
} from 'lucide-react';
import type { Batch, DirectoryMember, EliminationCheckRow, EliminationConfig, MemberStatusEventRow, User } from '../types';
import { api } from '../api/client';
import { AUTO_THRESHOLD_DEFAULT, currentNewMisses, eliminationConfigState, formatArabicDateWithDayName, missedTasmiaLabel } from '../lib/calculations';
import { ALL_SECTIONS, compareNames, matchesQuery, nameKey, type NameKey } from '../lib/arabicNames';
import { ACTION_ICON, ACTION_TONE } from './actionButtonStyles';
import { AlphabetRail } from './AlphabetRail';

/*
 * «إدارة الأعضاء»: one alphabetical list with a scope selector, an Arabic-aware search and a vertical
 * alphabet rail. Scope:
 *   • the selected batch (full status: delays, «مؤهل للإقصاء», automatic-elimination counter);
 *   • another batch → switches the dashboard to it (so its full status is available);
 *   • «كل المجموعات» (master admins) / «كل دفعاتي» (an admin of several batches): every member the
 *     account may see, with her batch badge — ONE request (api.getMemberDirectory); Row Level Security
 *     returns only permitted batches, so the selector is a filter, never a permission.
 */

export interface MemberStatusInfo {
  missedQuartersCount: number;
  missedRevisionDaysCount: number;
  isSeverelyBehindRecitation: boolean;
  isSeverelyBehindRevision: boolean;
  isSeverelyBehind: boolean;
  distantOverdueCount: number;
  totalTimesListened: number;
}

interface Row {
  id: string;
  user: User;
  name: string;
  batchId: string;
  batchName: string;
  key: NameKey;
}

interface MembersDirectoryProps {
  currentUser: User;
  isMasterAdmin: boolean;
  batch: Batch;
  accessibleBatches: Batch[];
  // The selected batch's accounts (members, its admins, master admins) from the dashboard data.
  users: User[];
  statusById: Map<string, MemberStatusInfo>;
  // The cycle's plan is the legacy one: «أرباع فائتة» wording.
  legacyWording: boolean;
  eliminationChecks: EliminationCheckRow[];
  statusEvents: MemberStatusEventRow[];
  autoEliminationConfig: EliminationConfig | null;
  todayDate: string;
  dataVersion: number;
  subTab: 'active' | 'excluded';
  onSubTab: (tab: 'active' | 'excluded') => void;
  flashMemberId: string | null;
  canMoveMembers: boolean;
  onSelectBatch?: (batchId: string) => void;
  onEdit: (u: User) => void;
  onMove: (u: User) => void;
  onExclude: (u: User) => void;
  onReactivate: (u: User) => void;
  onDeleteCompletely: (u: User) => void;
  renderAdminActions?: (u: User) => React.ReactNode;
}

const ALL_SCOPE = '__all__';

export const MembersDirectory: React.FC<MembersDirectoryProps> = ({
  currentUser,
  isMasterAdmin,
  batch,
  accessibleBatches,
  users,
  statusById,
  legacyWording,
  eliminationChecks,
  statusEvents,
  autoEliminationConfig,
  todayDate,
  dataVersion,
  subTab,
  onSubTab,
  flashMemberId,
  canMoveMembers,
  onSelectBatch,
  onEdit,
  onMove,
  onExclude,
  onReactivate,
  onDeleteCompletely,
  renderAdminActions,
}) => {
  const canSeeAll = isMasterAdmin || accessibleBatches.length > 1;
  const [scope, setScope] = useState<string>(batch.id);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [directory, setDirectory] = useState<DirectoryMember[] | null>(null);
  const [directoryError, setDirectoryError] = useState('');
  const [historyFor, setHistoryFor] = useState<User | null>(null);

  // The selected batch changed elsewhere (batch selector): follow it unless «all» is chosen.
  useEffect(() => {
    setScope((s) => (s === ALL_SCOPE ? s : batch.id));
  }, [batch.id]);

  const isAll = scope === ALL_SCOPE;

  // All-batches scope: one RLS-scoped request (batch names embedded), refreshed with the dashboard.
  useEffect(() => {
    if (!isAll) return;
    let cancelled = false;
    setDirectoryError('');
    api.getMemberDirectory().then(
      (rows) => !cancelled && setDirectory(rows),
      (err) => !cancelled && setDirectoryError(err?.message || 'تعذر تحميل قائمة الأعضاء')
    );
    return () => {
      cancelled = true;
    };
  }, [isAll, dataVersion]);

  const rows: Row[] = useMemo(() => {
    const list: Row[] = isAll
      ? (directory || []).map((d) => ({ id: d.user.id, user: d.user, name: d.user.name, batchId: d.batchId, batchName: d.batchName, key: nameKey(d.user.name, d.user.phone) }))
      : users
          .filter((u) => (subTab === 'active' ? u.role === 'admin' || u.is_active : u.role === 'member' && !u.is_active))
          .map((u) => ({ id: u.id, user: u, name: u.name, batchId: batch.id, batchName: batch.name, key: nameKey(u.name, u.phone) }));
    return list
      .filter((r) => !isAll || (subTab === 'active' ? r.user.is_active : !r.user.is_active))
      .sort(compareNames);
  }, [isAll, directory, users, subTab, batch.id, batch.name]);

  // Admin phones stay hidden (as before) and are never searchable.
  const phoneVisible = useCallback(
    (u: User) => !(u.role === 'admin' && !(isMasterAdmin && !u.is_master_admin)),
    [isMasterAdmin]
  );

  const filtered = useMemo(
    () => rows.filter((r) => matchesQuery(r.key, deferredQuery, phoneVisible(r.user))),
    [rows, deferredQuery, phoneVisible]
  );

  // Only sections that have members are rendered; the rail shows all letters (empty ones disabled).
  const sections = useMemo(() => {
    const map = new Map<string, Row[]>();
    for (const r of filtered) {
      const list = map.get(r.key.section) || [];
      list.push(r);
      map.set(r.key.section, list);
    }
    return ALL_SECTIONS.filter((s) => map.has(s)).map((s) => ({ section: s, rows: map.get(s)! }));
  }, [filtered]);
  const available = useMemo(() => new Set(sections.map((s) => s.section)), [sections]);

  // Active letter: the last section header that has scrolled under the sticky top area.
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // After a rail jump the chosen letter stays highlighted while the jump's own scrolling settles (and
  // when the page cannot scroll further, e.g. the last sections).
  const jumpLockUntil = useRef(0);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      if (Date.now() < jumpLockUntil.current) return;
      const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
      if (atBottom && jumpLockUntil.current > 0) return;
      const headers = listRef.current?.querySelectorAll<HTMLElement>('[data-members-section]') || [];
      let current: string | null = headers.length ? headers[0].dataset.membersSection || null : null;
      for (const h of headers) {
        if (h.getBoundingClientRect().top <= 140) current = h.dataset.membersSection || current;
      }
      setActiveSection(current);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [sections]);

  const jumpTo = (section: string, smooth: boolean) => {
    jumpLockUntil.current = Date.now() + (smooth ? 900 : 250);
    // Scroll the <section>, not its sticky heading: a heading whose section is already above the viewport
    // is rendered pinned at the END of its section, so aligning the heading landed on the section's last
    // member when moving upward. The section's box always starts at its heading.
    const heading = document.getElementById(`members-section-${ALL_SECTIONS.indexOf(section)}`);
    heading?.closest('section')?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    setActiveSection(section);
  };

  const latestEvent = useMemo(() => {
    const map = new Map<string, MemberStatusEventRow>();
    for (const e of statusEvents) if (!map.has(e.user_id)) map.set(e.user_id, e);
    return map;
  }, [statusEvents]);
  const checksById = useMemo(() => new Map(eliminationChecks.map((c) => [c.user_id, c])), [eliminationChecks]);
  // The viewed batch's own rule (progress is only shown for that batch's members).
  const autoActive = eliminationConfigState(autoEliminationConfig, todayDate) === 'active';
  const threshold = autoActive ? autoEliminationConfig!.threshold : AUTO_THRESHOLD_DEFAULT;

  const activeCount = isAll
    ? (directory || []).filter((d) => d.user.is_active).length
    : users.filter((u) => u.role === 'admin' || u.is_active).length;
  const excludedCount = isAll
    ? (directory || []).filter((d) => !d.user.is_active).length
    : users.filter((u) => u.role === 'member' && !u.is_active).length;

  const scopeOptions = [
    ...(canSeeAll ? [{ id: ALL_SCOPE, label: isMasterAdmin ? 'كل المجموعات' : 'كل دفعاتي' }] : []),
    ...accessibleBatches.map((b) => ({ id: b.id, label: b.name })),
  ];

  return (
    <div className="space-y-3">
      {/* Scope + search */}
      <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
        {scopeOptions.length > 1 && (
          <label className="flex items-center gap-2 text-xs font-bold text-stone-700 shrink-0">
            <Layers className="w-4 h-4 text-emerald-700" />
            <span>نطاق البحث:</span>
            <select
              id="members-scope"
              value={scope}
              onChange={(e) => {
                const next = e.target.value;
                if (next === ALL_SCOPE || next === batch.id) setScope(next);
                else if (onSelectBatch) {
                  setScope(next);
                  onSelectBatch(next);
                }
              }}
              className="px-3 py-2 rounded-xl border border-stone-200 bg-white text-xs font-bold focus:border-emerald-600 outline-hidden"
            >
              {scopeOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="relative flex-1">
          <input
            id="members-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isAll ? 'ابحثي بالاسم أو رقم الهاتف في كل الدفعات المتاحة...' : `ابحثي بالاسم أو رقم الهاتف في «${batch.name}»...`}
            className="w-full pl-9 pr-3.5 py-2.5 rounded-xl border border-stone-200 bg-white focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 outline-hidden text-xs"
          />
          {query ? (
            <button type="button" onClick={() => setQuery('')} aria-label="مسح البحث" className="absolute left-2.5 top-2.5 text-stone-400 hover:text-stone-700">
              <X className="w-4 h-4" />
            </button>
          ) : (
            <Search className="w-4 h-4 text-stone-400 absolute left-2.5 top-2.5 pointer-events-none" />
          )}
        </div>
      </div>

      {/* Active / eliminated */}
      <div className="flex items-center gap-2 border-b border-stone-200 pb-2 flex-wrap">
        <button
          onClick={() => onSubTab('active')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 ${subTab === 'active' ? 'bg-emerald-700 text-white shadow-xs' : 'bg-stone-100 text-stone-600 hover:bg-stone-200'}`}
        >
          <UserCheck className="w-4 h-4" />
          <span>الأعضاء النشطون ({activeCount})</span>
        </button>
        <button
          onClick={() => onSubTab('excluded')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 ${subTab === 'excluded' ? 'bg-rose-700 text-white shadow-xs' : 'bg-stone-100 text-stone-600 hover:bg-stone-200'}`}
        >
          <UserX className="w-4 h-4" />
          <span>الأعضاء المُقصَون</span>
          {excludedCount > 0 && (
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono font-bold ${subTab === 'excluded' ? 'bg-rose-900 text-rose-100' : 'bg-rose-100 text-rose-700'}`}>{excludedCount}</span>
          )}
        </button>
        <span id="members-result-count" className="text-[11px] text-stone-500 ms-auto">
          {deferredQuery ? `${filtered.length} نتيجة` : `${filtered.length} اسمًا`}
        </span>
      </div>

      {isAll && directory === null && !directoryError && <div className="py-10 text-center text-xs text-stone-500">جاري تحميل الأعضاء...</div>}
      {directoryError && <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">{directoryError}</div>}

      {/* List + rail (the rail is the first flex item: on the RIGHT in RTL) */}
      <div className="flex gap-2 items-start">
        {sections.length > 0 && <AlphabetRail sections={ALL_SECTIONS} available={available} active={activeSection} onJump={jumpTo} />}

        <div ref={listRef} id="members-list" className="flex-1 min-w-0 space-y-3">
          {sections.length === 0 && (directory !== null || !isAll) && (
            <div className="rounded-2xl bg-stone-50 border border-stone-200 p-6 text-center text-xs text-stone-500">
              {deferredQuery ? 'لا توجد أسماء مطابقة للبحث.' : subTab === 'active' ? 'لا يوجد أعضاء نشطون.' : 'لا يوجد أعضاء مُقصَون.'}
            </div>
          )}

          {sections.map(({ section, rows: sectionRows }) => (
            <section key={section} aria-label={`الأسماء التي تبدأ بـ ${section}`} className="scroll-mt-24">
              <h4
                id={`members-section-${ALL_SECTIONS.indexOf(section)}`}
                data-members-section={section}
                className="sticky top-16 z-[5] px-3 py-1 rounded-lg bg-stone-100/95 backdrop-blur-xs border border-stone-200 text-xs font-bold text-emerald-900"
              >
                {section}
                <span className="text-stone-400 font-normal ms-2">({sectionRows.length})</span>
              </h4>
              <ul className="mt-1.5 bg-white rounded-2xl border border-stone-200 divide-y divide-stone-100 overflow-hidden">
                {sectionRows.map((r) => {
                  const u = r.user;
                  const status = r.batchId === batch.id ? statusById.get(u.id) : undefined;
                  const check = r.batchId === batch.id ? checksById.get(u.id) : undefined;
                  const newMisses = autoActive && status ? currentNewMisses(status, check) : null;
                  const event = r.batchId === batch.id ? latestEvent.get(u.id) : undefined;
                  return (
                    <li
                      key={`${r.batchId}:${u.id}`}
                      id={`member-row-${u.id}`}
                      className={`${flashMemberId === u.id ? 'notification-focus-row ' : ''}p-3 sm:px-4 grid grid-cols-1 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_auto] gap-2 sm:gap-4 sm:items-center text-xs hover:bg-stone-50/60 transition`}
                    >
                      {/* Name, badges */}
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-bold text-stone-900 text-sm">{u.name}</span>
                          {u.role === 'admin' ? (
                            u.is_master_admin ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold text-[10px] bg-amber-50 text-amber-900 border border-amber-200">
                                <Crown className="w-3 h-3 text-amber-600" />
                                مشرفة عامة
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold text-[10px] bg-rose-50 text-rose-800 border border-rose-200">
                                <Shield className="w-3 h-3 text-rose-600" />
                                مشرفة الدفعة
                              </span>
                            )
                          ) : null}
                          {isAll && (
                            <span className="member-batch-badge inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold text-[10px] bg-pink-50 text-pink-800 border border-pink-200">
                              <Layers className="w-3 h-3" />
                              {r.batchName}
                            </span>
                          )}
                        </div>
                        {phoneVisible(u) && <div className="font-mono text-stone-500 text-[11px]">{u.phone}</div>}
                        {status?.isSeverelyBehind && (
                          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-300">
                            <AlertOctagon className="w-3 h-3 text-rose-600 shrink-0" />
                            <span>
                              {status.isSeverelyBehindRecitation && status.isSeverelyBehindRevision
                                ? `مؤهل للإقصاء (${missedTasmiaLabel(status.missedQuartersCount, legacyWording).replace(' فائتة', '')} + ${status.missedRevisionDaysCount} مراجعة)`
                                : status.isSeverelyBehindRecitation
                                ? `مؤهل للإقصاء (${missedTasmiaLabel(status.missedQuartersCount, legacyWording)})`
                                : `مؤهل للإقصاء (${status.missedRevisionDaysCount} مراجعات فائتة)`}
                            </span>
                          </div>
                        )}
                        {newMisses && (newMisses.tasmia > 0 || newMisses.revision > 0) && (
                          <div className="auto-elimination-progress text-[10px] font-bold text-rose-700">
                            الإقصاء التلقائي: التسميع {newMisses.tasmia}/{threshold} — المراجعة {newMisses.revision}/{threshold}
                          </div>
                        )}
                      </div>

                      {/* Status */}
                      <div className="space-y-0.5 text-[10px]">
                        {u.is_active ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">
                            <UserCheck className="w-3.5 h-3.5" />
                            نشط
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-700">
                            <UserX className="w-3.5 h-3.5" />
                            مُقصاة (غير نشطة)
                          </span>
                        )}
                        {status && u.role === 'member' && (
                          <>
                            <div className={status.isSeverelyBehindRecitation ? 'text-rose-700 font-bold' : status.missedQuartersCount > 0 ? 'text-amber-700' : 'text-stone-400'}>
                              {legacyWording ? 'الأرباع الفائتة' : 'أيام التسميع الفائتة'}: {status.missedQuartersCount}
                            </div>
                            <div className={status.isSeverelyBehindRevision ? 'text-rose-700 font-bold' : status.missedRevisionDaysCount > 0 ? 'text-amber-700' : 'text-stone-400'}>
                              المراجعات الفائتة: {status.missedRevisionDaysCount}
                            </div>
                            <div className={status.distantOverdueCount > 0 ? 'text-amber-700' : 'text-stone-400'}>مراجعات بعيدة متأخرة: {status.distantOverdueCount}</div>
                          </>
                        )}
                        {!u.is_active && event?.event_type === 'eliminated' && (
                          <div className="member-elimination-source text-rose-800 font-semibold leading-relaxed">
                            {event.source === 'automatic' ? 'إقصاء مبدئي تلقائي' : `إقصاء يدوي${event.actor_name_snapshot ? ` — ${event.actor_name_snapshot}` : ''}`} — {formatArabicDateWithDayName(event.program_date)}
                            {event.reason_text ? <div className="font-normal text-rose-700">{event.reason_text}</div> : null}
                          </div>
                        )}
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-1.5 flex-wrap sm:justify-end">
                        {u.role === 'member' && (
                          <button onClick={() => onEdit(u)} className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${ACTION_TONE.edit} flex items-center gap-1 transition cursor-pointer`} title="تعديل الاسم ورقم الهاتف وكلمة المرور">
                            <Pencil className={`w-3.5 h-3.5 ${ACTION_ICON.edit}`} />
                            <span>تعديل</span>
                          </button>
                        )}
                        {u.role === 'member' && u.is_active && canMoveMembers && (
                          <button onClick={() => onMove(u)} className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${ACTION_TONE.move} flex items-center gap-1 transition cursor-pointer whitespace-nowrap`} title="نقل العضوة إلى دفعة أخرى مع الاحتفاظ بسجلها">
                            <ArrowLeftRight className={`w-3.5 h-3.5 ${ACTION_ICON.move}`} />
                            <span>نقل</span>
                          </button>
                        )}
                        {u.id !== currentUser.id && u.role === 'member' && u.is_active && (
                          <button onClick={() => onExclude(u)} className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${ACTION_TONE.exclude} flex items-center gap-1 transition cursor-pointer`} title="إقصاء مبدئي (قابل للتراجع)">
                            <UserMinus className={`w-3.5 h-3.5 ${ACTION_ICON.exclude}`} />
                            <span>إقصاء</span>
                          </button>
                        )}
                        {u.role === 'member' && !u.is_active && (
                          <>
                            <button onClick={() => onReactivate(u)} className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${ACTION_TONE.reactivate} flex items-center gap-1 transition cursor-pointer`}>
                              <RotateCcw className={`w-3.5 h-3.5 ${ACTION_ICON.reactivate}`} />
                              <span>إعادة تفعيل</span>
                            </button>
                            <button onClick={() => onDeleteCompletely(u)} className={`px-2.5 py-1 rounded-lg text-[11px] font-bold ${ACTION_TONE.delete} flex items-center gap-1 transition cursor-pointer`}>
                              <Trash2 className={`w-3.5 h-3.5 ${ACTION_ICON.delete}`} />
                              <span>حذف نهائي</span>
                            </button>
                          </>
                        )}
                        {u.role === 'member' && (
                          <button onClick={() => setHistoryFor(u)} className="px-2 py-1 rounded-lg text-[11px] font-bold bg-stone-50 hover:bg-stone-100 text-stone-700 border border-stone-200 flex items-center gap-1 transition cursor-pointer" title="سجل الإقصاء وإعادة التفعيل">
                            <History className="w-3.5 h-3.5 text-stone-500" />
                            <span className="sr-only sm:not-sr-only">السجل</span>
                          </button>
                        )}
                        {u.role === 'admin' && renderAdminActions?.(u)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>

      {historyFor && <EliminationHistoryModal user={historyFor} onClose={() => setHistoryFor(null)} />}
    </div>
  );
};

/** A member's elimination / restoration history (automatic vs manual, when, why, by whom). */
const EliminationHistoryModal: React.FC<{ user: User; onClose: () => void }> = ({ user, onClose }) => {
  const [events, setEvents] = useState<MemberStatusEventRow[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.getMemberStatusEvents(user.id).then(
      (rows) => !cancelled && setEvents(rows),
      () => !cancelled && setEvents([])
    );
    return () => {
      cancelled = true;
    };
  }, [user.id]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/60" role="dialog" aria-modal="true" aria-labelledby="elimination-history-title">
      <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-stone-200 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-stone-100 flex items-center justify-between bg-stone-50">
          <h3 id="elimination-history-title" className="font-bold text-sm text-stone-900 flex items-center gap-2">
            <History className="w-4 h-4 text-emerald-700" />
            سجل الإقصاء — {user.name}
          </h3>
          <button onClick={onClose} aria-label="إغلاق" className="p-1 text-stone-400 hover:text-stone-700 rounded-lg">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div id="elimination-history-list" className="p-4 max-h-[60vh] overflow-y-auto text-xs">
          {events === null ? (
            <div className="text-center text-stone-500 py-6">جاري التحميل...</div>
          ) : events.length === 0 ? (
            <div className="text-center text-stone-500 py-6">لا يوجد إقصاء أو إعادة تفعيل مسجّل لهذه العضوة.</div>
          ) : (
            <ol className="space-y-2.5">
              {events.map((e) => (
                <li key={e.id} className={`p-3 rounded-xl border ${e.event_type === 'eliminated' ? 'bg-rose-50/60 border-rose-200' : 'bg-emerald-50/60 border-emerald-200'}`}>
                  <div className="flex items-center gap-1.5 flex-wrap font-bold">
                    <span className={e.event_type === 'eliminated' ? 'text-rose-900' : 'text-emerald-900'}>{e.event_type === 'eliminated' ? 'إقصاء مبدئي' : 'إعادة تفعيل'}</span>
                    <span className={`px-1.5 py-0.5 rounded-md text-[10px] border ${e.source === 'automatic' ? 'bg-rose-100 text-rose-800 border-rose-300' : 'bg-stone-100 text-stone-700 border-stone-300'}`}>
                      {e.source === 'automatic' ? 'تلقائي' : 'يدوي'}
                    </span>
                  </div>
                  <div className="mt-1 text-stone-600 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {formatArabicDateWithDayName(e.program_date)} — {new Date(e.created_at).toLocaleTimeString('ar-EG', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' })} (القاهرة)
                    {e.actor_name_snapshot ? ` — ${e.actor_name_snapshot}` : ''}
                  </div>
                  {e.reason_text && <div className="mt-1 text-stone-800">{e.reason_text}</div>}
                  {e.event_type === 'restored' && e.details?.tasmia_debt != null && (
                    <div className="mt-1 text-[11px] text-stone-500">
                      بداية جديدة للإقصاء التلقائي: لا يُحتسب ما فات قبل إعادة التفعيل ({e.details.tasmia_debt} تسميع، {e.details.revision_debt} مراجعة) — تُحتسب الأيام الفائتة الجديدة فقط.
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
};
