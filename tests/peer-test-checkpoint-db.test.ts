// The database half of the mandatory checkpoint (real Sisters schema + migrations, PGlite): the guard
// is the condition the shared TypeScript rule (mandatoryCheckpoint.ts) mirrors. Range is inclusive.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PGlite } from '@electric-sql/pglite';
import { applyNewMigrations, createSchemaDb } from './harness.ts';
import { isBlockedByMandatoryTest } from '../supabase/functions/_shared/logic/mandatoryCheckpoint.ts';

let db: PGlite;
const id = {
  m1: crypto.randomUUID(), m2: crypto.randomUUID(), b: crypto.randomUUID(), c: crypto.randomUUID(), t: crypto.randomUUID(),
};

test.before(async () => {
  db = await createSchemaDb();
  await applyNewMigrations(db);
  for (const [k, name, phone] of [['m1', 'عضوة أولى', '0500000001'], ['m2', 'عضوة ثانية', '0500000002']]) {
    await db.query('insert into auth.users(id, email) values ($1, $2)', [id[k as 'm1'], `${k}@t.local`]);
    await db.query("insert into public.profiles(id, full_name, phone, role, is_master_admin, active) values ($1,$2,$3,'member',false,true)", [id[k as 'm1'], name, phone]);
  }
  await db.query("insert into public.batches(id, name) values ($1, 'دفعة')", [id.b]);
  await db.query('insert into public.cycles(id, batch_id, cycle_number, starts_on) values ($1,$2,1, current_date - 9)', [id.c, id.b]);
  for (const u of ['m1', 'm2']) {
    await db.query("insert into public.batch_memberships(batch_id, user_id, membership_role, joined_at) values ($1,$2,'member', now() - interval '20 days')", [id.b, id[u as 'm1']]);
  }
  await db.query(
    "insert into public.peer_tests(id, cycle_id, title, range_start, range_end, questions_count, lines_per_question, test_type, status) values ($1,$2,'اختبار',3,6,3,5,'mandatory','published')",
    [id.t, id.c]
  );
});
test.after(() => db.close());

const recite = (q: number) =>
  db.query('insert into public.tasmia_submissions(cycle_id, user_id, listener_id, quarter_number, listener_name_snapshot) values ($1,$2,$3,$4,$5) returning id', [id.c, id.m1, id.m2, q, 'x']);
const tryRecite = async (q: number) => {
  await db.query('savepoint s');
  try {
    await recite(q);
    await db.query('release savepoint s');
    return 'ok';
  } catch (e) {
    await db.query('rollback to savepoint s');
    return /الاختبار الإلزامي/.test((e as Error).message) ? 'blocked' : `error: ${(e as Error).message}`;
  }
};
const setTest = (sql: string) => db.query(`update public.peer_tests set ${sql} where id = $1`, [id.t]);
const shared = async (nextQuarter: number) => {
  const t = (await db.query<any>('select test_type, status, visible_from::text, visible_until::text, range_end from public.peer_tests where id = $1', [id.t])).rows[0];
  const passed = (await db.query("select 1 from public.peer_test_attempts where test_id = $1 and candidate_id = $2 and status = 'passed'", [id.t, id.m1])).rows.length > 0;
  return isBlockedByMandatoryTest({ test: t, hasPassed: passed, nextQuarter }) ? 'blocked' : 'ok';
};

test('DB guard: quarters up to range_end (inclusive) are allowed; range_end+1 is rejected without a pass; same as the shared rule', async () => {
  await db.query('begin');
  for (const q of [1, 2, 3, 4, 5, 6]) {
    assert.equal(await shared(q), 'ok', `shared rule, quarter ${q}`);
    assert.equal(await tryRecite(q), 'ok', `quarter ${q}`);
  }
  assert.equal(await shared(7), 'blocked');
  assert.equal(await tryRecite(7), 'blocked');

  // recommended / hidden / finished / expired: no block (shared rule agrees)
  for (const sql of ["test_type = 'recommended'", "status = 'hidden'", "status = 'finished'", "visible_until = now() - interval '1 minute'"]) {
    await db.query('savepoint v');
    await setTest(sql);
    assert.equal(await shared(7), 'ok', sql);
    assert.equal(await tryRecite(7), 'ok', sql);
    await db.query('rollback to savepoint v');
  }

  // a failed attempt does not lift it; a passed attempt does
  const attempt = (status: string) =>
    db.query("insert into public.peer_test_attempts(test_id, candidate_id, candidate_name_snapshot, examiner_id, examiner_name_snapshot, status, attempt_date) values ($1,$2,'عضوة أولى',$3,'عضوة ثانية',$4,current_date)", [id.t, id.m1, id.m2, status]);
  await attempt('failed');
  assert.equal(await shared(7), 'blocked');
  assert.equal(await tryRecite(7), 'blocked');
  await attempt('passed');
  assert.equal(await shared(7), 'ok');
  assert.equal(await tryRecite(7), 'ok');
  await db.query('rollback');
});
