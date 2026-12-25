// Own the listening server in a separate process. The test keeps the browser,
// workstation, keys and PostgreSQL outside its SIGKILL boundary.
import type { TestContext } from 'node:test';
import pg from 'pg';
import { PgControlStateStore, controlStateRestrictSql } from '../../../src/server/control-state-store.ts';
import { liveRuntime, siteKeys } from './runtime.ts';
import { systemClock } from '../../../src/broker/protocol.ts';

const keys = siteKeys();
// Hold only the database reply. PostgreSQL has already committed and a
// separate connection in the parent can observe that fact before SIGKILL.
const pool = new pg.Pool({ connectionString: process.env.CRASH_APP });
const controlStateStore = new PgControlStateStore({ pool: {
  query: (async (sql: string, args: unknown[]) => {
    const result = await pool.query(sql, args);
    if (sql === controlStateRestrictSql && process.env.CRASH_HOLD_REPLY === 'yes') await new Promise(() => {});
    return result;
  }) as typeof pool.query,
} });
const site = await liveRuntime({ after() {} } as unknown as TestContext, {}, {
  app: process.env.CRASH_APP!, writer: process.env.CRASH_WRITER!,
}, { clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, controlStateStore },
  keys);
process.send!({
  sessionKey: keys.sessionKey, publicPort: site.publicPort, healthPort: site.healthPort, headers: site.headers(),
  privateKey: site.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  nodeId: site.config.nodeId, enrollmentRef: site.config.enrollmentRef,
  tenantId: site.config.tenantId, ownerUserId: site.config.ownerUserId,
});
