/**
 * Restricted PostgreSQL store for single-use step-up proof consumption.
 *
 * The store's behaviour is unchanged: `consumeOnce` stays the atomic
 * `INSERT … ON CONFLICT DO NOTHING RETURNING jti` that lets exactly one
 * concurrent caller win, and the readiness probe is the same cached
 * `select 1`. What moves is the privilege shape: pruning no longer issues a
 * `DELETE` on `remote.step_up_jti` — the application role holds `SELECT,
 * INSERT` on that table and no `DELETE` — it calls the restricted
 * `SECURITY DEFINER` function `remote.remote_purge_expired_stepup_jtis()`,
 * which deletes only rows past its own retention window.
 *
 * The implementation lives in `src/server/step-up.ts`, next to the SQL constants
 * and the step-up gate it serves; this module is the single import path for the
 * store, so the restriction is visible from the directory that owns the
 * credential discipline.
 */
export {
  PgStepUpJtiStore,
  stepUpJtiConsumeSql,
  stepUpJtiPruneSql,
  stepUpJtiSchemaCheckSql,
} from '../server/step-up.ts';

export type {
  PgStepUpJtiStoreOptions,
  StepUpJtiStore,
  StepUpPool,
} from '../server/step-up.ts';
