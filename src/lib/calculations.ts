// The program's business logic lives in the shared folder so the Edge
// Functions run the exact same code as the web app.
export * from '../../supabase/functions/_shared/logic/calculations.ts';
export * from '../../supabase/functions/_shared/logic/memberDelayStatus.ts';
export * from '../../supabase/functions/_shared/logic/programState.ts';
// The program date (05:00 Africa/Cairo day boundary): the one definition of "today".
export * from '../../supabase/functions/_shared/logic/programDate.ts';
// Delay status of a whole batch (admin alerts and the peer-tests Edge Function).
export * from '../../supabase/functions/_shared/logic/batchDelays.ts';
// The mandatory peer-test checkpoint (quarters it forbids are never overdue).
export * from '../../supabase/functions/_shared/logic/mandatoryCheckpoint.ts';
// Daily amounts: canonical Qur'an positions, the program plan and its Arabic wording.
export * from '../../supabase/functions/_shared/logic/quranPositions.ts';
export * from '../../supabase/functions/_shared/logic/programPlan.ts';
export * from '../../supabase/functions/_shared/logic/obligationLabels.ts';
// Automatic initial elimination (the dashboards show the same numbers as the scheduled job).
export * from '../../supabase/functions/_shared/logic/autoElimination.ts';
