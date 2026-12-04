import type {
  UserRole,
  User,
  GroupSettings,
  RestDay,
  RecitationLog,
  RevisionLog,
  CycleInfo,
  DistantReviewAssignment,
  DistantReviewCompletion,
  VoidedDailyRecord,
  Obligation,
  TrackSegment,
  QuranUnit,
} from '../supabase/functions/_shared/logic/programTypes.ts';
import type {
  EliminationCheckRow,
  EliminationConfig,
  MemberStatusEventRow,
} from '../supabase/functions/_shared/logic/autoElimination.ts';

// Core program types live in the shared folder so the Edge Functions use the same definitions.
export type {
  UserRole,
  User,
  GroupSettings,
  RestDay,
  RecitationLog,
  RevisionLog,
  CycleInfo,
  DistantReviewAssignment,
  DistantReviewCompletion,
  VoidedDailyRecord,
  Obligation,
  TrackSegment,
  QuranUnit,
  EliminationCheckRow,
  EliminationConfig,
  MemberStatusEventRow,
};

// One row of the admins' member directory (all batches the caller may see; RLS decides).
export interface DirectoryMember {
  user: User;
  batchId: string;
  batchName: string;
  joinedAt: string;
}

// What an admin saves for one track of the daily amounts.
export interface ProgramSettingsInput {
  batch_id: string;
  track: 'tasmia' | 'revision';
  mode?: 'trailing' | 'chunked';
  unit: QuranUnit;
  quantity: number;
  repetitions?: number | null;
  start_seq?: number | null;
}

// «المراجعة البعيدة»: what an admin submits for one day (the TO quarter is the stopping boundary).
export interface DistantReviewInput {
  review_date: string;
  start_quarter: number;
  end_quarter: number;
  note?: string;
}

export type MembershipRole = 'member' | 'admin';

export interface Batch {
  id: string;
  name: string;
  created_at: string;
  archived_at: string | null;
}

export interface BatchMembership {
  id: string;
  batch_id: string;
  user_id: string;
  membership_role: MembershipRole;
  created_at: string;
}

// Admin account as listed for master-admin permission management
export interface AdminAccount {
  user: User;
  is_master_admin: boolean;
  batch_ids: string[];
}

export type AdminType = 'master' | 'batch';

// Changes an admin may request for an existing account.
// Always applied server-side by the admin-users Edge Function.
export interface AdminAccountUpdate {
  name?: string;
  phone?: string;
  password?: string;
  role?: UserRole; // changing member <-> admin is rejected by the server
  is_active?: boolean; // false = exclude, true = reactivate
  reason?: string; // members: recorded with the elimination / restoration event
  is_master_admin?: boolean; // master admins only
  batch_ids?: string[]; // batch-admin assignments, master admins only
}

export interface NewAccountPayload {
  name: string;
  phone: string;
  password: string;
  role: UserRole;
  batch_id?: string; // required when role === 'member'
  is_master_admin?: boolean; // role === 'admin' only (master admins only)
  batch_ids?: string[]; // role === 'admin' && !is_master_admin
}

export interface MemberDailyStatus {
  user: User;
  has_recited: boolean;
  recited_quarter?: number;
  listener_name?: string;
  has_reviewed: boolean;
  revision_notes?: string;
  total_recitations: number;
  total_revisions: number;
  required_quarter: number;
  is_behind: boolean;
  missed_quarters_count: number;
  missed_revision_days_count?: number;
  is_severely_behind?: boolean;
  severe_reasons?: ('recitation' | 'revision')[];
}

export interface BatchBootstrap {
  batch: Batch;
  cycle_id: string;
  cycleInfo: CycleInfo;
  settings: GroupSettings;
  restDays: RestDay[];
  users: User[];
  recitations: RecitationLog[];
  revisions: RevisionLog[];
  todayRecitations: RecitationLog[];
  todayRevisions: RevisionLog[];
  // Peer tests of the cycle (members only receive live ones via RLS)
  peerTests: PeerTest[];
  // Attempts the user may see (members: their own as candidate/examiner)
  peerTestAttempts: PeerTestAttempt[];
  // «المراجعة البعيدة» days of the batch (every cycle) and the completions the user may see
  // (members: their own; admins: their batch's)
  distantReviews: DistantReviewAssignment[];
  distantCompletions: DistantReviewCompletion[];
  // Normal submissions of a cancelled program day (see VoidedDailyRecord), visible through RLS
  voidedRecords: VoidedDailyRecord[];
  // Automatic initial elimination: the rule's settings, each visible member's latest daily check
  // (her allowance) and the elimination / restoration history (RLS: own / managed batches).
  autoEliminationConfig: EliminationConfig | null;
  eliminationChecks: EliminationCheckRow[];
  statusEvents: MemberStatusEventRow[];
}

// ============ PEER TESTING (اختبار الزملاء) ============

export type PeerTestType = 'mandatory' | 'recommended';
export type PeerTestDifficulty = 'any' | 'easy' | 'medium' | 'hard' | 'mixed';
export type PeerTestStatus = 'draft' | 'published' | 'hidden' | 'finished';
export type PeerTestVisibility = 'draft' | 'now' | 'hidden' | 'schedule';

export interface PeerTest {
  id: string;
  cycle_id: string;
  title: string;
  range_start: number;
  range_end: number;
  questions_count: number;
  lines_per_question: number;
  max_errors: number | null;
  test_type: PeerTestType;
  difficulty: PeerTestDifficulty;
  status: PeerTestStatus;
  visible_from: string | null;
  visible_until: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export type PeerTestAttemptStatus = 'in_progress' | 'passed' | 'failed' | 'cancelled';

export interface PeerTestAttempt {
  id: string;
  test_id: string;
  candidate_id: string;
  candidate_name_snapshot: string;
  examiner_id: string | null;
  examiner_name_snapshot: string;
  status: PeerTestAttemptStatus;
  total_errors: number | null;
  max_errors_snapshot: number | null;
  notes: string | null;
  attempt_date: string;
  created_at: string;
  completed_at: string | null;
}

export interface PeerTestAttemptQuestion {
  attempt_id: string;
  question_number: number;
  start_surah: number;
  start_surah_name: string;
  start_ayah: number;
  end_surah: number;
  end_surah_name: string;
  end_ayah: number;
  start_page: number;
  start_line: number;
  end_page: number;
  end_line: number;
  actual_lines: number;
  difficulty_level: 'easy' | 'medium' | 'hard' | null;
  errors_count: number | null;
  notes: string | null;
}

// A question as generated by the server for a live session (with ayah text).
export interface PeerTestQuestion {
  question_number: number;
  start_surah: number;
  start_surah_name: string;
  start_ayah: number;
  start_text: string;
  start_page: number;
  start_line: number;
  end_surah: number;
  end_surah_name: string;
  end_ayah: number;
  end_text: string;
  end_page: number;
  end_line: number;
  target_lines: number;
  actual_lines: number;
  difficulty_level: 'easy' | 'medium' | 'hard';
  difficulty_score: number;
}

export interface PeerTestCandidate {
  id: string;
  name: string;
  is_eligible: boolean;
  reasons: string[];
  has_passed: boolean;
  missing_quarters: number;
  is_eliminable: boolean;
}

export interface PeerTestSaveInput {
  batch_id: string;
  test_id?: string;
  title: string;
  range_start: number;
  range_end: number;
  questions_count: number;
  lines_per_question: number;
  max_errors: number | null;
  test_type: PeerTestType;
  difficulty: PeerTestDifficulty;
  visibility: PeerTestVisibility;
  visible_from: string | null;
  visible_until: string | null;
}
