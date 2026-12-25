// Own the listening server in a separate process. The test keeps the browser,
// workstation, keys and PostgreSQL outside its SIGKILL boundary.
import type { TestContext } from 'node:test';
import { liveRuntime, siteKeys } from './runtime.ts';
import { systemClock } from '../../../src/broker/protocol.ts';

const keys = siteKeys();
const site = await liveRuntime({ after() {} } as unknown as TestContext, {}, {
  app: process.env.CRASH_APP!, writer: process.env.CRASH_WRITER!,
}, { clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, controlStateStore: undefined },
  keys);
process.send!({
  sessionKey: keys.sessionKey, publicPort: site.publicPort, healthPort: site.healthPort, headers: site.headers(),
  privateKey: site.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  nodeId: site.config.nodeId, enrollmentRef: site.config.enrollmentRef,
  tenantId: site.config.tenantId, ownerUserId: site.config.ownerUserId,
});
