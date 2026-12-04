import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import {
  corsHeaders,
  json,
  HttpError,
  isUuid,
  createAdminClient,
  getAdminCaller,
  canManageBatch,
  canChangeAccountPassword,
  requireMaster,
  requireManagedBatch,
  getMemberBatchId,
  errorResponse,
  type AdminCaller,
} from '../_shared/auth.ts';
import { computeBatchDelays, loadBatchProgram } from '../_shared/logic/batchDelays.ts';

type ProfileRow = {
  id: string;
  full_name: string;
  phone: string;
  role: 'member' | 'admin';
  active: boolean;
  created_at: string;
  is_master_admin: boolean;
};

const PROFILE_COLUMNS =
  'id, full_name, phone, role, active, created_at, is_master_admin';

function normalizePhone(phone: string) {
  return String(phone || '')
    .replace(/\s+/g, '')
    .trim();
}

function phoneToEmail(phone: string) {
  return `${normalizePhone(phone)}@members.mutqin.local`;
}

function mapProfile(profile: ProfileRow) {
  return {
    id: profile.id,
    name: profile.full_name,
    phone: profile.phone,
    role: profile.role,
    is_active: profile.active,
    created_at: profile.created_at,
    auth_uid: profile.id,
    is_master_admin: !!profile.is_master_admin,
  };
}

/*
 * Validates a list of batch IDs sent by a
 * master admin: all must be UUIDs of
 * existing, non-archived batches.
 */
async function validateBatchIds(
  admin: SupabaseClient,
  value: unknown,
): Promise<string[]> {
  if (!Array.isArray(value)) {
    throw new HttpError(
      'قائمة الدفعات غير صالحة',
      400,
    );
  }

  const ids = Array.from(new Set(value));

  if (ids.length === 0) {
    throw new HttpError(
      'يرجى اختيار دفعة واحدة على الأقل',
      400,
    );
  }

  if (!ids.every(isUuid)) {
    throw new HttpError(
      'معرف دفعة غير صالح',
      400,
    );
  }

  const { data, error } = await admin
    .from('batches')
    .select('id')
    .in('id', ids)
    .is('archived_at', null);

  if (error) {
    throw new HttpError(error.message, 500);
  }

  if ((data || []).length !== ids.length) {
    throw new HttpError(
      'إحدى الدفعات المختارة غير موجودة',
      400,
    );
  }

  return ids as string[];
}

async function loadProfile(
  admin: SupabaseClient,
  userId: string,
): Promise<ProfileRow> {
  const { data, error } = await admin
    .from('profiles')
    .select(PROFILE_COLUMNS)
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    throw new HttpError(error.message, 500);
  }

  if (!data) {
    throw new HttpError(
      'العضو غير موجود',
      404,
    );
  }

  return data as ProfileRow;
}

/*
 * Initial elimination / restoration of a MEMBER (إقصاء مبدئي / إعادة تفعيل): one transaction in
 * public.member_set_active, which records the event (manual, actor, reason, date). The member's current
 * debt is stored with it: on a restoration it becomes her new allowance, so the misses that led to the
 * elimination can never eliminate her again automatically (only 3 NEW misses can). The snapshot is taken
 * under the batch's program-state token; if anything changed meanwhile the database refuses and we
 * recompute (a few times) instead of storing a stale baseline.
 */
async function setMemberActive(
  admin: SupabaseClient,
  callerId: string,
  userId: string,
  active: boolean,
  reason: string | null,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let snapshot: Record<string, unknown> = {};
    let version: number | null = null;
    const batchId = await getMemberBatchId(admin, userId);
    if (batchId) {
      const { data: token, error: tokenError } = await admin.rpc('program_state_token', { p_batch_id: batchId });
      if (tokenError || !token) throw new HttpError(tokenError?.message || 'program state', 500);
      const { data: cycle } = await admin
        .from('cycles')
        .select('id, batch_id, cycle_number, starts_on')
        .eq('batch_id', batchId)
        .eq('status', 'active')
        .maybeSingle();
      if (cycle) {
        const program = await loadBatchProgram(admin, cycle, { includeMemberIds: [userId] });
        const delay = computeBatchDelays(program, String(token.program_date)).delayById.get(userId);
        if (delay) {
          snapshot = {
            tasmia_debt: delay.missedQuartersCount,
            revision_debt: delay.missedRevisionDaysCount,
            snapshot_program_date: token.program_date,
          };
        }
      }
      version = Number(token.version);
    }

    const { data, error } = await admin.rpc('member_set_active', {
      p_user_id: userId,
      p_active: active,
      p_actor: callerId,
      p_reason: reason,
      p_snapshot: snapshot,
      p_expected_version: version,
    });
    if (error && error.code === '40001') continue;
    if (error) throw new HttpError(error.message, 400);
    return data;
  }
  throw new HttpError('تغيّرت بيانات الدفعة أثناء الحفظ؛ أعيدي المحاولة.', 409);
}

/*
 * Who may manage an existing account:
 * - members: master admins, or admins of
 *   the member's batch
 * - admins: master admins only (an admin
 *   may also edit their own basic data)
 */
async function requireCanManageAccount(
  admin: SupabaseClient,
  caller: AdminCaller,
  target: ProfileRow,
) {
  if (target.role === 'admin') {
    if (
      !caller.isMaster &&
      target.id !== caller.id
    ) {
      throw new HttpError(
        'ليس لديكِ صلاحية لتعديل هذا الحساب',
        403,
      );
    }

    return;
  }

  if (caller.isMaster) {
    return;
  }

  const batchId =
    await getMemberBatchId(admin, target.id);

  if (
    !batchId ||
    !canManageBatch(caller, batchId)
  ) {
    throw new HttpError(
      'لا تملكين صلاحية إدارة هذه العضوة',
      403,
    );
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders,
    });
  }

  if (req.method !== 'POST') {
    return json(
      { error: 'Method not allowed' },
      405,
    );
  }

  try {
    const admin = createAdminClient();

    /*
     * Verify the caller's session and that
     * they are an ACTIVE ADMIN.
     */
    const caller =
      await getAdminCaller(req, admin);

    const body =
      await req.json();

    const action =
      body?.action;

    /*
     * =================================
     * CREATE MEMBER / ADMIN
     * =================================
     */
    if (action === 'create') {
      const name =
        String(body.name || '').trim();

      const phone =
        normalizePhone(body.phone);

      const password =
        String(body.password || '');

      const role =
        body.role === 'admin'
          ? 'admin'
          : 'member';

      if (!name) {
        return json(
          {
            error:
              'الاسم مطلوب',
          },
          400,
        );
      }

      if (!phone) {
        return json(
          {
            error:
              'رقم الهاتف مطلوب',
          },
          400,
        );
      }

      if (password.length < 6) {
        return json(
          {
            error:
              'كلمة المرور يجب أن تكون 6 أحرف أو أكثر',
          },
          400,
        );
      }

      /*
       * Resolve and authorize the batch
       * assignment BEFORE creating anything.
       */
      let memberBatchId: string | null = null;
      let isMasterAdmin = false;
      let adminBatchIds: string[] = [];

      if (role === 'member') {
        const batch =
          await requireManagedBatch(
            admin,
            caller,
            body.batch_id,
          );

        memberBatchId = batch.id;
      } else {
        /*
         * Only a master admin may create
         * admin accounts of any type.
         */
        requireMaster(caller);

        isMasterAdmin =
          body.is_master_admin === true;

        if (!isMasterAdmin) {
          adminBatchIds =
            await validateBatchIds(
              admin,
              body.batch_ids,
            );
        }
      }

      const email =
        phoneToEmail(phone);

      /*
       * Create Supabase Auth user.
       */
      const {
        data: createdAuth,
        error: createAuthError,
      } =
        await admin.auth.admin
          .createUser({
            email,
            password,
            email_confirm: true,
          });

      if (
        createAuthError ||
        !createdAuth.user
      ) {
        const message =
          createAuthError?.message ||
          'تعذر إنشاء الحساب';

        if (
          message
            .toLowerCase()
            .includes('already')
        ) {
          return json(
            {
              error:
                'يوجد حساب بهذا الرقم بالفعل',
            },
            409,
          );
        }

        return json(
          { error: message },
          400,
        );
      }

      const newUserId =
        createdAuth.user.id;

      /*
       * Create the profile and its batch
       * membership(s) in ONE database
       * transaction.
       */
      const {
        error: profileError,
      } =
        await admin.rpc(
          'create_profile_with_membership',
          {
            p_id: newUserId,
            p_full_name: name,
            p_phone: phone,
            p_role: role,
            p_is_master_admin: isMasterAdmin,
            p_member_batch_id: memberBatchId,
            p_admin_batch_ids: adminBatchIds,
            p_actor: caller.id,
          },
        );

      let profile: ProfileRow | null = null;

      if (!profileError) {
        const {
          data: created,
        } = await admin
          .from('profiles')
          .select(PROFILE_COLUMNS)
          .eq('id', newUserId)
          .maybeSingle();

        profile = (created as ProfileRow) || null;
      }

      if (
        profileError ||
        !profile
      ) {
        /*
         * Roll back the Auth user so no
         * orphan login is left behind.
         */
        const {
          error: rollbackError,
        } =
          await admin.auth.admin
            .deleteUser(newUserId);

        if (rollbackError) {
          console.error(
            'admin-users rollback failed:',
            newUserId,
            rollbackError,
          );
        }

        return json(
          {
            error:
              profileError?.message ||
              'تعذر إنشاء ملف العضو',
          },
          400,
        );
      }

      return json({
        user: mapProfile(profile),
        message:
          role === 'admin'
            ? 'تمت إضافة المشرفة بنجاح'
            : 'تمت إضافة العضوة بنجاح',
      });
    }

    /*
     * =================================
     * UPDATE MEMBER / ADMIN
     * =================================
     */
    if (action === 'update') {
      const userId =
        String(
          body.user_id || '',
        );

      if (!isUuid(userId)) {
        return json(
          {
            error:
              'معرف العضو مطلوب',
          },
          400,
        );
      }

      const existingProfile =
        await loadProfile(admin, userId);

      await requireCanManageAccount(
        admin,
        caller,
        existingProfile,
      );

      /*
       * Master admins may reset a BATCH admin's
       * password; nobody may reset a master's
       * (or their own) password here.
       */
      if (
        body.password !== undefined &&
        body.password !== '' &&
        !canChangeAccountPassword(
          caller,
          existingProfile,
        )
      ) {
        return json(
          {
            error:
              'لا يمكنكِ تغيير كلمة مرور هذا الحساب',
          },
          403,
        );
      }

      /*
       * Changing an account between member
       * and admin would break its batch
       * memberships, so it is not supported.
       */
      if (
        body.role !== undefined &&
        body.role !== existingProfile.role
      ) {
        return json(
          {
            error:
              'تغيير نوع الحساب غير مدعوم حالياً',
          },
          400,
        );
      }

      const profileUpdate:
        Record<string, unknown> = {};

      // A member's elimination / restoration (recorded with its event).
      let memberActiveChange:
        boolean | undefined;

      const authUpdate:
        Record<string, unknown> = {};

      if (
        body.name !== undefined
      ) {
        const name =
          String(
            body.name,
          ).trim();

        if (!name) {
          return json(
            {
              error:
                'الاسم غير صالح',
            },
            400,
          );
        }

        profileUpdate.full_name =
          name;
      }

      if (
        body.phone !== undefined
      ) {
        const phone =
          normalizePhone(
            body.phone,
          );

        if (!phone) {
          return json(
            {
              error:
                'رقم الهاتف غير صالح',
            },
            400,
          );
        }

        /*
         * Only touch the login when the phone
         * actually changes. The Auth user is
         * updated in place (same UUID), so the
         * member keeps her account, batch and
         * history.
         */
        if (phone !== existingProfile.phone) {
          const {
            data: phoneOwner,
            error: phoneCheckError,
          } = await admin
            .from('profiles')
            .select('id')
            .eq('phone', phone)
            .neq('id', userId)
            .maybeSingle();

          if (phoneCheckError) {
            throw new HttpError(
              phoneCheckError.message,
              500,
            );
          }

          if (phoneOwner) {
            return json(
              {
                error:
                  'يوجد حساب آخر بهذا الرقم',
              },
              409,
            );
          }

          profileUpdate.phone =
            phone;

          authUpdate.email =
            phoneToEmail(phone);

          authUpdate.email_confirm =
            true;
        }
      }

      if (
        body.password !== undefined &&
        body.password !== ''
      ) {
        const password =
          String(body.password);

        if (password.length < 6) {
          return json(
            {
              error:
                'كلمة المرور يجب أن تكون 6 أحرف أو أكثر',
            },
            400,
          );
        }

        authUpdate.password =
          password;
      }

      /*
       * Exclusion / reactivation only flips
       * the account flags. The batch
       * membership is kept untouched, so a
       * reactivated member returns to the
       * SAME batch with all history intact.
       */
      if (
        body.is_active !==
        undefined
      ) {
        const active =
          Boolean(
            body.is_active,
          );

        if (
          userId === caller.id &&
          active === false
        ) {
          return json(
            {
              error:
                'لا يمكنك إيقاف حسابك الحالي',
            },
            400,
          );
        }

        if (existingProfile.role === 'member') {
          // Recorded as a member status event (see setMemberActive), after the other fields.
          memberActiveChange = active;
        } else {
          profileUpdate.active =
            active;

          profileUpdate.deactivated_at =
            active
              ? null
              : new Date()
                  .toISOString();
        }
      }

      /*
       * Admin permissions: master admin flag
       * and batch assignments. Only a master
       * admin may change these, so a batch
       * admin can never promote anyone (or
       * themselves) to master admin.
       */
      const wantsMasterChange =
        body.is_master_admin !== undefined &&
        Boolean(body.is_master_admin) !==
          existingProfile.is_master_admin;

      const wantsBatchChange =
        body.batch_ids !== undefined;

      let nextIsMaster =
        existingProfile.is_master_admin;

      let adminBatchIds: string[] | null =
        null;

      if (
        wantsMasterChange ||
        wantsBatchChange
      ) {
        requireMaster(caller);

        if (existingProfile.role !== 'admin') {
          return json(
            {
              error:
                'صلاحيات المشرفات متاحة لحسابات المشرفات فقط',
            },
            400,
          );
        }
      }

      if (wantsMasterChange) {
        nextIsMaster =
          Boolean(body.is_master_admin);

        if (!nextIsMaster) {
          if (userId === caller.id) {
            return json(
              {
                error:
                  'لا يمكنك إزالة صلاحية المشرفة العامة من حسابك الحالي',
              },
              400,
            );
          }

          const {
            count: otherMasters,
            error: mastersError,
          } = await admin
            .from('profiles')
            .select('id', {
              count: 'exact',
              head: true,
            })
            .eq('role', 'admin')
            .eq('is_master_admin', true)
            .eq('active', true)
            .neq('id', userId);

          if (mastersError) {
            throw new HttpError(
              mastersError.message,
              500,
            );
          }

          if (!otherMasters) {
            return json(
              {
                error:
                  'يجب أن تبقى مشرفة عامة نشطة واحدة على الأقل',
              },
              400,
            );
          }

          /*
           * A batch admin must manage at
           * least one batch.
           */
          if (!wantsBatchChange) {
            return json(
              {
                error:
                  'يرجى اختيار الدفعات التي ستديرها المشرفة',
              },
              400,
            );
          }
        }

        /*
         * Promotion to master removes the
         * now-redundant batch assignments
         * (handled by a database trigger).
         */
        profileUpdate.is_master_admin =
          nextIsMaster;
      }

      if (wantsBatchChange) {
        if (nextIsMaster) {
          return json(
            {
              error:
                'المشرفة العامة تدير جميع الدفعات ولا تحتاج إلى تعيين دفعات',
            },
            400,
          );
        }

        adminBatchIds =
          await validateBatchIds(
            admin,
            body.batch_ids,
          );
      }

      /*
       * Update Auth email/password if
       * needed.
       */
      if (
        Object.keys(authUpdate)
          .length > 0
      ) {
        const {
          error: authUpdateError,
        } =
          await admin.auth.admin
            .updateUserById(
              userId,
              authUpdate,
            );

        if (authUpdateError) {
          const code =
            (authUpdateError as { code?: string }).code;

          console.error(
            'admin-users update auth failed',
            {
              userId,
              status: authUpdateError.status,
              code,
              message: authUpdateError.message,
            },
          );

          const lowered =
            authUpdateError.message.toLowerCase();

          if (
            code === 'email_exists' ||
            lowered.includes('already')
          ) {
            return json(
              {
                error:
                  'يوجد حساب آخر بهذا الرقم',
              },
              409,
            );
          }

          if (
            code === 'weak_password' ||
            lowered.includes('password')
          ) {
            return json(
              {
                error:
                  'كلمة المرور غير مقبولة، اختاري كلمة مرور أقوى (6 أحرف على الأقل)',
              },
              400,
            );
          }

          return json(
            {
              error:
                'تعذر تحديث بيانات الدخول. حاول مرة أخرى.',
            },
            500,
          );
        }
      }

      if (
        Object.keys(profileUpdate)
          .length > 0
      ) {
        const {
          error: profileUpdateError,
        } =
          await admin
            .from('profiles')
            .update(
              profileUpdate,
            )
            .eq('id', userId);

        if (
          profileUpdateError
        ) {
          console.error(
            'admin-users update profile failed',
            {
              userId,
              code: profileUpdateError.code,
              message: profileUpdateError.message,
              details: profileUpdateError.details,
            },
          );

          /*
           * Keep the login consistent with the
           * profile: point the Auth email back
           * at the old phone. (A changed password
           * cannot be restored; it is logged.)
           */
          if (authUpdate.email) {
            const {
              error: revertError,
            } =
              await admin.auth.admin
                .updateUserById(userId, {
                  email: phoneToEmail(
                    existingProfile.phone,
                  ),
                  email_confirm: true,
                });

            if (revertError) {
              console.error(
                'admin-users update: login email revert failed',
                { userId, message: revertError.message },
              );
            }
          }

          if (authUpdate.password) {
            console.error(
              'admin-users update: password was changed but profile update failed',
              { userId },
            );
          }

          if (profileUpdateError.code === '23505') {
            return json(
              {
                error:
                  'يوجد حساب آخر بهذا الرقم',
              },
              409,
            );
          }

          return json(
            {
              error:
                'تعذر تحديث بيانات العضوة. حاول مرة أخرى.',
            },
            500,
          );
        }
      }

      if (
        memberActiveChange !== undefined &&
        memberActiveChange !== existingProfile.active
      ) {
        const reason =
          body.reason == null
            ? null
            : String(body.reason).trim().slice(0, 500) || null;

        await setMemberActive(
          admin,
          caller.id,
          userId,
          memberActiveChange,
          reason,
        );
      }

      if (adminBatchIds) {
        const {
          error: setBatchesError,
        } =
          await admin.rpc(
            'set_admin_batches',
            {
              p_user_id: userId,
              p_batch_ids: adminBatchIds,
              p_actor: caller.id,
            },
          );

        if (setBatchesError) {
          /*
           * Undo a demotion so the account is
           * never left as a batch admin with
           * no batches.
           */
          if (
            wantsMasterChange &&
            !nextIsMaster
          ) {
            await admin
              .from('profiles')
              .update({
                is_master_admin: true,
              })
              .eq('id', userId);
          }

          return json(
            {
              error:
                setBatchesError.message,
            },
            400,
          );
        }
      }

      const updatedProfile =
        await loadProfile(admin, userId);

      return json({
        user:
          mapProfile(
            updatedProfile,
          ),

        message:
          'تم تحديث الحساب بنجاح',
      });
    }

    /*
     * =================================
     * DELETE MEMBER COMPLETELY
     * =================================
     */
    if (action === 'delete') {
      const userId =
        String(
          body.user_id || '',
        );

      if (!isUuid(userId)) {
        return json(
          {
            error:
              'معرف العضو مطلوب',
          },
          400,
        );
      }

      if (
        userId === caller.id
      ) {
        return json(
          {
            error:
              'لا يمكنك حذف حسابك الحالي',
          },
          400,
        );
      }

      const target =
        await loadProfile(admin, userId);

      await requireCanManageAccount(
        admin,
        caller,
        target,
      );

      /*
       * Master admin accounts are never
       * deleted from here (only members and
       * batch admins), so the master-admin
       * safeguards cannot be bypassed.
       */
      if (
        target.role === 'admin' &&
        target.is_master_admin
      ) {
        return json(
          {
            error:
              'لا يمكن حذف حساب مشرفة عامة',
          },
          403,
        );
      }

      /*
       * ONE atomic database statement:
       * deleting the Auth user cascades to
       * profiles, and from there to the
       * member's batch memberships, own
       * recitations and own revisions.
       * Recitations where she was only the
       * LISTENER are kept (listener_id is set
       * to NULL; listener_name_snapshot keeps
       * her name). Either everything is
       * deleted or nothing is.
       */
      const {
        error: deleteError,
      } =
        await admin.auth.admin
          .deleteUser(userId);

      if (deleteError) {
        /*
         * Supabase Auth hides the underlying
         * Postgres error (constraint name etc.)
         * from API callers; it appears in
         * Dashboard → Logs → Auth. Log what we
         * have here for correlation, and never
         * show technical text to the admin.
         */
        console.error(
          'admin-users delete failed',
          {
            userId,
            name: deleteError.name,
            status: deleteError.status,
            code: (deleteError as { code?: string }).code,
            message: deleteError.message,
          },
        );

        return json(
          {
            error:
              'تعذر حذف الحساب نهائياً. يرجى المحاولة لاحقاً أو التواصل مع الدعم الفني.',
          },
          500,
        );
      }

      return json({
        success: true,
        message:
          'تم حذف الحساب نهائياً',
      });
    }

    /*
     * =================================
     * MOVE MEMBER TO ANOTHER BATCH
     * =================================
     *
     * Same Auth user / profile / UUID.
     * Only the CURRENT membership moves;
     * old recitations and revisions stay
     * on the old batch's cycles.
     */
    if (action === 'move-member-batch') {
      const userId =
        String(
          body.user_id || '',
        );

      if (!isUuid(userId)) {
        return json(
          {
            error:
              'معرف العضو مطلوب',
          },
          400,
        );
      }

      const target =
        await loadProfile(admin, userId);

      if (target.role !== 'member') {
        return json(
          {
            error:
              'يمكن نقل حسابات العضوات فقط',
          },
          400,
        );
      }

      /*
       * The source batch always comes from
       * the database, never from the client.
       */
      const sourceBatchId =
        await getMemberBatchId(admin, userId);

      if (!sourceBatchId) {
        console.error(
          'admin-users move: member has no batch membership',
          { userId },
        );

        return json(
          {
            error:
              'العضوة غير مرتبطة بأي دفعة. يرجى التواصل مع الدعم الفني.',
          },
          409,
        );
      }

      if (!canManageBatch(caller, sourceBatchId)) {
        return json(
          {
            error:
              'لا تملكين صلاحية إدارة دفعة هذه العضوة',
          },
          403,
        );
      }

      /*
       * Destination: must exist, be active,
       * and be managed by the caller.
       */
      const destination =
        await requireManagedBatch(
          admin,
          caller,
          body.destination_batch_id,
        );

      if (destination.id === sourceBatchId) {
        return json(
          {
            error:
              'العضوة موجودة بالفعل في هذه الدفعة',
          },
          400,
        );
      }

      const {
        error: moveError,
      } =
        await admin.rpc(
          'move_member_batch',
          {
            p_user_id: userId,
            p_destination_batch_id: destination.id,
            p_expected_source_batch_id: sourceBatchId,
            p_actor: caller.id,
          },
        );

      if (moveError) {
        console.error(
          'admin-users move failed',
          {
            userId,
            sourceBatchId,
            destinationBatchId: destination.id,
            code: moveError.code,
            message: moveError.message,
            details: moveError.details,
          },
        );

        // Messages raised by move_member_batch are Arabic and safe to show.
        const isOurMessage =
          moveError.code === 'P0002' ||
          moveError.code === '23514';

        return json(
          {
            error: isOurMessage
              ? moveError.message
              : 'تعذر نقل العضوة. حاول مرة أخرى.',
          },
          isOurMessage ? 400 : 500,
        );
      }

      return json({
        success: true,
        message:
          `تم نقل العضوة «${target.full_name}» إلى «${destination.name}» بنجاح`,
      });
    }

    /*
     * =================================
     * SET BATCH ADMIN ASSIGNMENTS
     * (master admin only)
     * =================================
     */
    if (action === 'set-admin-batches') {
      requireMaster(caller);

      const userId =
        String(
          body.user_id || '',
        );

      if (!isUuid(userId)) {
        return json(
          {
            error:
              'معرف المشرفة مطلوب',
          },
          400,
        );
      }

      const target =
        await loadProfile(admin, userId);

      if (
        target.role !== 'admin' ||
        target.is_master_admin
      ) {
        return json(
          {
            error:
              'يمكن تعيين الدفعات لمشرفات الدفعات فقط',
          },
          400,
        );
      }

      const batchIds =
        await validateBatchIds(
          admin,
          body.batch_ids,
        );

      const {
        error: setError,
      } =
        await admin.rpc(
          'set_admin_batches',
          {
            p_user_id: userId,
            p_batch_ids: batchIds,
            p_actor: caller.id,
          },
        );

      if (setError) {
        return json(
          {
            error:
              setError.message,
          },
          400,
        );
      }

      return json({
        success: true,
        message:
          'تم تحديث دفعات المشرفة بنجاح',
      });
    }

    return json(
      {
        error:
          'إجراء غير معروف',
      },
      400,
    );
  } catch (error) {
    return errorResponse(
      error,
      'admin-users',
    );
  }
});
