import {
  corsHeaders,
  json,
  HttpError,
  isUuid,
  createAdminClient,
  getAdminCaller,
  requireMaster,
  requireManagedBatch,
  errorResponse,
} from '../_shared/auth.ts';
// The program date (the day starts at 05:00 Africa/Cairo).
import { programDate } from '../_shared/logic/programDate.ts';
import { formatArabicDateWithDayName, programDayOfDate } from '../_shared/logic/calculations.ts';
import { buildProgramSettings } from '../_shared/logic/programState.ts';
import type { RestDay } from '../_shared/logic/programTypes.ts';
import {
  arabicDays,
  AUTO_THRESHOLD_MAX,
  AUTO_THRESHOLD_MIN,
  isValidThreshold,
} from '../_shared/logic/autoElimination.ts';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

/*
 * The active program day that turning TODAY into a «المراجعة البعيدة» day cancels, from the shared
 * calendar: null when today is already not a program day (rest day, pause), before the cycle starts,
 * or past the 240 days of a completed program.
 */
async function cancelledProgramDay(
  admin: SupabaseClient,
  batchId: string,
  today: string
): Promise<number | null> {
  const { data: cycle, error } = await admin
    .from('cycles')
    .select('id, starts_on, cycle_number')
    .eq('batch_id', batchId)
    .eq('status', 'active')
    .maybeSingle();

  if (error) {
    throw new HttpError('تعذر قراءة الدورة الحالية', 500);
  }

  if (!cycle || today < cycle.starts_on) {
    return null;
  }

  const [pauses, rest, distant] = await Promise.all([
    admin.from('program_pauses').select('paused_on, resumed_on').eq('cycle_id', cycle.id),
    admin.from('group_rest_days').select('id, rest_date, created_at').eq('cycle_id', cycle.id),
    admin.from('distant_review_assignments').select('review_date').eq('cycle_id', cycle.id),
  ]);

  if (pauses.error || rest.error || distant.error) {
    throw new HttpError('تعذر قراءة تقويم الدورة', 500);
  }

  const restDays: RestDay[] = (rest.data || []).map((r) => ({
    id: r.id,
    date: r.rest_date,
    note: '',
    added_by_admin_id: '',
    created_at: r.created_at,
  }));

  const day = programDayOfDate(
    cycle.starts_on,
    today,
    restDays,
    buildProgramSettings(
      cycle,
      pauses.data || [],
      (distant.data || []).map((r) => r.review_date)
    )
  );

  // No 240 ceiling any more (a page-a-day cycle has up to 604 program days); the database checks this
  // value against its own calendar (app_private.cycle_program_day_of).
  return day;
}

function isIsoDate(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = Date.parse(
    `${value}T00:00:00Z`
  );

  return (
    !Number.isNaN(parsed) &&
    new Date(parsed)
      .toISOString()
      .slice(0, 10) === value
  );
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders,
    });
  }

  if (req.method !== 'POST') {
    return json(
      {
        error:
          'طريقة الطلب غير مسموحة',
      },
      405
    );
  }

  try {
    const admin =
      createAdminClient();

    /*
     * Verifies the session and that the
     * caller is an ACTIVE ADMIN, and loads
     * the batches they manage.
     */
    const caller =
      await getAdminCaller(
        req,
        admin
      );

    const body =
      await req.json();

    const action =
      body?.action;

    /*
     * ====================================
     * FACTORY RESET / START NEW CYCLE
     * ====================================
     *
     * Scoped to ONE batch. Only that
     * batch's active cycle is archived
     * and only its daily thought is
     * unpublished. Nothing is deleted:
     * submissions, confirmations, rest
     * days and pauses stay attached to
     * the archived cycle.
     *
     * The database function runs all
     * steps in a single transaction.
     */
    if (
      action ===
      'factory-reset'
    ) {
      const batch =
        await requireManagedBatch(
          admin,
          caller,
          body.batch_id
        );

      if (
        body.cycle_id !== undefined &&
        body.cycle_id !== null &&
        !isUuid(body.cycle_id)
      ) {
        throw new HttpError(
          'معرف الدورة غير صالح',
          400
        );
      }

      const {
        data,
        error,
      } =
        await admin.rpc(
          'start_next_cycle',
          {
            p_batch_id:
              batch.id,
            p_today:
              programDate(),
            p_actor:
              caller.id,
            p_expected_cycle_id:
              body.cycle_id ?? null,
          }
        );

      if (error || !data) {
        return json(
          {
            error:
              error?.message ||
              'تعذر إنشاء الدورة الجديدة',
          },
          400
        );
      }

      const result = data as {
        previous_cycle_id: string | null;
        previous_cycle_number: number | null;
        cycle: {
          cycle_number: number;
        };
      };

      const nextNumber =
        result.cycle.cycle_number;

      return json({
        success: true,

        previous_cycle_id:
          result.previous_cycle_id,

        previous_cycle_number:
          result.previous_cycle_number,

        cycle:
          result.cycle,

        message:
          result.previous_cycle_number
            ? `تم حفظ الدورة ${result.previous_cycle_number} لـ«${batch.name}» في السجل وبدء الدورة ${nextNumber} من اليوم رقم 1 بنجاح`
            : `تم إنشاء الدورة الأولى لـ«${batch.name}» وبدء اليوم رقم 1 بنجاح`,
      });
    }

    /*
     * ====================================
     * CREATE NEW BATCH (master admin)
     * ====================================
     *
     * Creates the batch AND its Cycle 1
     * in one transaction, so a failure
     * never leaves a batch without a cycle.
     */
    if (
      action ===
      'create-batch'
    ) {
      requireMaster(caller);

      const name =
        String(
          body.name || ''
        ).trim();

      if (!name) {
        throw new HttpError(
          'اسم الدفعة مطلوب',
          400
        );
      }

      if (name.length > 100) {
        throw new HttpError(
          'اسم الدفعة طويل جداً',
          400
        );
      }

      if (
        !isIsoDate(
          body.start_date
        )
      ) {
        throw new HttpError(
          'تاريخ البداية غير صالح',
          400
        );
      }

      const {
        data,
        error,
      } =
        await admin.rpc(
          'create_batch_with_cycle',
          {
            p_name: name,
            p_start_date:
              body.start_date,
            p_actor:
              caller.id,
          }
        );

      if (error || !data) {
        if (
          error?.code ===
          '23505'
        ) {
          return json(
            {
              error:
                'توجد دفعة بهذا الاسم بالفعل',
            },
            409
          );
        }

        return json(
          {
            error:
              error?.message ||
              'تعذر إنشاء الدفعة',
          },
          400
        );
      }

      return json({
        success: true,
        batch: data,
        message:
          `تم إنشاء «${name}» بنجاح`,
      });
    }

    /*
     * ====================================
     * «المراجعة البعيدة» (distant-review days)
     * ====================================
     *
     * One manually chosen date per call (no
     * recurrence, no bulk). Master admin: any
     * batch; batch admin: her assigned batches
     * (checked here, before the service-role
     * database function). The database allows
     * only future dates, keeps past days as
     * history and refuses a rest-day date.
     */
    if (
      action ===
        'distant-review-create' ||
      action ===
        'distant-review-update' ||
      action ===
        'distant-review-delete'
    ) {
      let batchId =
        body.batch_id;
      let assignmentId: string | null =
        null;

      if (
        action !==
        'distant-review-create'
      ) {
        if (
          !isUuid(
            body.assignment_id
          )
        ) {
          throw new HttpError(
            'معرف يوم المراجعة البعيدة غير صالح',
            400
          );
        }

        const {
          data: existing,
          error: existingError,
        } =
          await admin
            .from('distant_review_assignments')
            .select('id, batch_id')
            .eq('id', body.assignment_id)
            .maybeSingle();

        if (existingError) {
          throw new HttpError(
            'تعذر قراءة يوم المراجعة البعيدة',
            500
          );
        }

        if (!existing) {
          throw new HttpError(
            'يوم المراجعة البعيدة غير موجود',
            404
          );
        }

        assignmentId =
          existing.id;
        batchId =
          existing.batch_id;
      }

      const batch =
        await requireManagedBatch(
          admin,
          caller,
          batchId
        );

      // Adding TODAY: the day leaves the calendar and its normal submissions stop counting.
      const isSameDay =
        action ===
          'distant-review-create' &&
        body.review_date ===
          programDate();

      const cancelledDay =
        isSameDay
          ? await cancelledProgramDay(
              admin,
              batch.id,
              body.review_date
            )
          : null;

      const rpc =
        action ===
        'distant-review-delete'
          ? admin.rpc(
              'distant_review_delete',
              {
                p_assignment_id:
                  assignmentId,
                p_batch_id:
                  batch.id,
              }
            )
          : (() => {
              if (
                !isIsoDate(
                  body.review_date
                )
              ) {
                throw new HttpError(
                  'يرجى تحديد تاريخ صحيح للمراجعة البعيدة',
                  400
                );
              }

              const start =
                Number(
                  body.start_quarter
                );
              const end =
                Number(
                  body.end_quarter
                );

              if (
                !Number.isInteger(start) ||
                !Number.isInteger(end) ||
                start < 1 ||
                end > 240 ||
                // «إلى الربع» is the stopping
                // boundary (its beginning).
                start >= end
              ) {
                throw new HttpError(
                  'نطاق الأرباع غير صالح: «إلى الربع» هو موضع التوقف (بداية ذلك الربع)، فيجب أن يكون بعد «من الربع» وضمن 1–240.',
                  400
                );
              }

              const note =
                String(
                  body.note ?? ''
                ).trim();

              if (note.length > 300) {
                throw new HttpError(
                  'الملاحظة طويلة جدًا (300 حرف كحد أقصى).',
                  400
                );
              }

              if (isSameDay) {
                return admin.rpc(
                  'distant_review_create_today',
                  {
                    p_batch_id:
                      batch.id,
                    p_review_date:
                      body.review_date,
                    p_start_quarter:
                      start,
                    p_end_quarter:
                      end,
                    p_note:
                      note || null,
                    p_cancelled_program_day:
                      cancelledDay,
                    p_actor:
                      caller.id,
                  }
                );
              }

              return admin.rpc(
                'distant_review_save',
                {
                  p_assignment_id:
                    assignmentId,
                  p_batch_id:
                    batch.id,
                  p_review_date:
                    body.review_date,
                  p_start_quarter:
                    start,
                  p_end_quarter:
                    end,
                  p_note:
                    note || null,
                  p_actor:
                    caller.id,
                }
              );
            })();

      const {
        data,
        error,
      } = await rpc;

      if (error || !data) {
        // Arabic messages raised by the database function are safe to show.
        const known =
          error?.code === '23514' ||
          error?.code === '23505' ||
          error?.code === 'P0002';

        if (!known) {
          console.error(
            'admin-actions distant-review failed',
            { action, batchId: batch.id, code: error?.code, message: error?.message }
          );
        }

        return json(
          {
            error:
              known && error?.message
                ? error.message
                : 'تعذر حفظ يوم المراجعة البعيدة',
          },
          error?.code === '23505'
            ? 409
            : error?.code === 'P0002'
            ? 404
            : 400
        );
      }

      if (isSameDay) {
        const voided =
          (data.voided_tasmia || 0) +
          (data.voided_reviews || 0);

        return json({
          success: true,
          assignment: data.assignment,
          voided_tasmia: data.voided_tasmia,
          voided_reviews: data.voided_reviews,
          message:
            voided > 0
              ? `تم تحويل اليوم إلى يوم مراجعة بعيدة، وأُلغي احتساب ${voided} من تسجيلات اليوم ضمن الورد اليومي`
              : 'تم تحويل اليوم إلى يوم مراجعة بعيدة',
        });
      }

      return json({
        success: true,
        assignment: data,
        message:
          action ===
          'distant-review-create'
            ? `تمت إضافة يوم المراجعة البعيدة (${body.review_date})`
            : action ===
              'distant-review-update'
            ? 'تم تعديل يوم المراجعة البعيدة'
            : 'تم حذف يوم المراجعة البعيدة، وعاد هذا التاريخ يومًا عاديًا في البرنامج',
      });
    }

    /*
     * ====================================
     * DAILY AMOUNTS (مقادير الورد اليومي)
     * ====================================
     *
     * Batch admins of the batch (or master admins). The database computes the program day the change
     * starts on (the NEXT program day; a chunked revision: its next chunk), the Qur'an position it
     * continues from, and keeps every replaced pending change as history.
     */
    if (
      action === 'program-settings-save' ||
      action === 'program-settings-cancel'
    ) {
      const batch =
        await requireManagedBatch(
          admin,
          caller,
          body.batch_id
        );

      const toInt = (v: unknown) =>
        v === null || v === undefined || v === ''
          ? null
          : Number.isInteger(Number(v))
          ? Number(v)
          : NaN;

      const rpc =
        action === 'program-settings-cancel'
          ? (() => {
              if (!isUuid(body.segment_id)) {
                throw new HttpError('معرف التغيير غير صالح', 400);
              }
              return admin.rpc('program_track_settings_cancel', {
                p_batch_id: batch.id,
                p_segment_id: body.segment_id,
                p_actor: caller.id,
              });
            })()
          : (() => {
              const track = String(body.track || '');
              const quantity = toInt(body.quantity);
              const repetitions = toInt(body.repetitions);
              const startSeq = toInt(body.start_seq);
              if (
                Number.isNaN(quantity) ||
                Number.isNaN(repetitions) ||
                Number.isNaN(startSeq)
              ) {
                throw new HttpError('قيم الإعدادات يجب أن تكون أرقامًا صحيحة', 400);
              }
              return admin.rpc('program_track_settings_save', {
                p_batch_id: batch.id,
                p_track: track,
                p_mode: track === 'tasmia' ? 'sequential' : String(body.mode || ''),
                p_unit: String(body.unit || ''),
                p_quantity: quantity,
                p_repetitions: repetitions,
                p_start_seq: startSeq,
                p_actor: caller.id,
              });
            })();

      const { data, error } = await rpc;

      if (error || !data) {
        const known =
          error?.code === '23514' ||
          error?.code === 'P0002';
        if (!known) {
          console.error('admin-actions program-settings failed', {
            action,
            batchId: batch.id,
            code: error?.code,
            message: error?.message,
          });
        }
        return json(
          {
            error:
              known && error?.message
                ? error.message
                : 'تعذر حفظ إعدادات المقدار اليومي',
          },
          error?.code === 'P0002' ? 404 : 400
        );
      }

      return json({
        success: true,
        result: data,
        message:
          action === 'program-settings-cancel'
            ? 'تم إلغاء التغيير المجدول'
            : data.unchanged
            ? 'هذه هي الإعدادات الحالية بالفعل؛ أُلغي أي تغيير مجدول'
            : 'تم حفظ المقدار اليومي، ويسري ابتداءً من يوم البرنامج التالي',
      });
    }

    /*
     * ====================================
     * AUTOMATIC INITIAL ELIMINATION of ONE batch: on/off, first program date, threshold (master admins only)
     * ====================================
     * Omitted fields keep the batch's saved value; stopping (enabled: false) changes nothing else.
     */
    if (action === 'auto-elimination-configure') {
      requireMaster(caller);

      if (!isUuid(body.batch_id)) {
        throw new HttpError('اختاري الدفعة أولاً', 400);
      }
      if (body.enabled != null && typeof body.enabled !== 'boolean') {
        throw new HttpError('حالة الإقصاء التلقائي غير صالحة', 400);
      }
      if (body.effective_from != null && !isIsoDate(body.effective_from)) {
        throw new HttpError('تاريخ البداية غير صالح', 400);
      }
      if (body.threshold != null && !isValidThreshold(body.threshold)) {
        throw new HttpError(
          `عدد أيام التقصير يجب أن يكون عددًا صحيحًا من ${AUTO_THRESHOLD_MIN} إلى ${AUTO_THRESHOLD_MAX}`,
          400
        );
      }

      const { data, error } = await admin.rpc('auto_elimination_configure', {
        p_batch_id: body.batch_id,
        p_enabled: body.enabled ?? null,
        p_effective_from: body.effective_from ?? null,
        p_threshold: body.threshold ?? null,
        p_actor: caller.id,
      });

      if (error || !data) {
        return json(
          {
            error:
              error?.code === '23514' && error.message
                ? error.message
                : 'تعذر حفظ إعداد الإقصاء التلقائي',
          },
          400
        );
      }

      const cfg = data.config;
      const wasEnabled = !!data.previous?.enabled;
      return json({
        success: true,
        changed: data.changed,
        config: cfg,
        message: !data.changed
          ? 'لا تغيير: هذه هي إعدادات الدفعة الحالية'
          : cfg.enabled && !wasEnabled
          ? `تم تفعيل الإقصاء المبدئي التلقائي لهذه الدفعة ابتداءً من ${formatArabicDateWithDayName(cfg.effective_from)} (الحد: ${arabicDays(cfg.threshold)})`
          : cfg.enabled
          ? `تم حفظ إعدادات الإقصاء التلقائي لهذه الدفعة (الحد: ${arabicDays(cfg.threshold)})، وتُطبَّق من الفحص التالي`
          : wasEnabled
          ? 'تم إيقاف الإقصاء المبدئي التلقائي لهذه الدفعة؛ لم يُحذف السجل ولم تُعَد أي عضوة'
          : `تم حفظ الإعدادات (الحد: ${arabicDays(cfg.threshold)})؛ الإقصاء التلقائي ما زال متوقفًا لهذه الدفعة`,
      });
    }

    /*
     * Unknown action
     */
    return json(
      {
        error:
          'إجراء غير معروف',
      },
      400
    );
  } catch (error) {
    return errorResponse(
      error,
      'admin-actions'
    );
  }
});
