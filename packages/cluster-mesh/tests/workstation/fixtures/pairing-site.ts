import { createPrivateKey, createPublicKey } from 'node:crypto';
import { saveEnrolmentRecord } from '../../../src/workstation/enrolment-client/enrolment-record.js';
import { expect, onTestFinished, vi } from 'vitest';
import { createEnrolmentRouter } from '../../../src/node-enrolment/http.js';
import { ENROLMENT_WIRE_ROUTES as routes, rawPublicKeyBase64 } from '../../../src/node-enrolment/wire.js';
import { loadNodeKey } from '../../../src/workstation/enrolment-client/node-key.js';
import { BINDING, enrolNode, makeAuthority, makeStore } from '../../remote/enrolment-testkit.js';
import { createRemoteAgentSandbox } from './remote-agent-sandbox.js';
import { querySite } from './query-site.js';
import { epoch } from './rolling-link.js';

export const hour = 3_600_000;
export const day = 24 * hour;
export const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const publicOrigin = BINDING.endpoint.replace('wss:', 'https:').replace('/trunk/v1', '');

export async function pairingSite(options: {
  skew?: number;
  offline?: number;
  clientVersion?: string;
  interval?: number;
  legacy?: boolean;
  runningVersion?: string;
  oldRecord?: boolean;
  noHttps?: boolean;
  failFirstDial?: boolean;
  terminalConsumer?: NonNullable<Parameters<typeof querySite>[0]>['terminalConsumer'];
} = {}) {
  const box = createRemoteAgentSandbox();
  const node = loadNodeKey(box);
  if (node.state !== 'present') throw new Error('fixture key unavailable');
  const key = { privateKey: createPrivateKey(node.privateKeyPem), publicKey: rawPublicKeyBase64(createPublicKey(node.publicKeyPem)) };
  const sharedStore = await makeStore();
  const config = { refreshIntervalHours: options.interval ?? 24 };
  let site = await makeAuthority({ sharedStore, config });
  onTestFinished(() => { vi.unstubAllGlobals(); site.close(); });
  site.clock.set(new Date(epoch - (options.offline ?? 0)).toISOString());
  const clientVersion = options.clientVersion ?? '0.51.0';
  const { approved } = await enrolNode(site, {
    key, nodeId: node.nodeId, clientMeta: { clientVersion, platform: process.platform, arch: process.arch },
  });
  site.clock.advanceMs(options.offline ?? 0);
  const { enrolmentRef, tenantId } = approved.enrolment;
  const binding = { ...BINDING, enrolmentRef, tenantId, nodeId: node.nodeId };
  const { hardExpiresAt, refreshExpiresAt, approvedAt } = approved.enrolment;
  saveEnrolmentRecord(box.configDir, {
    version: 1, clusterId: 'test-cluster', meshId: binding.meshId, publicOrigin, nodeId: node.nodeId,
    enrolmentRef, tenantId, fingerprint: node.fingerprint, hardExpiresAt, refreshExpiresAt,
    enrolledAt: approvedAt, ...(!options.oldRecord && { clientVersion }),
  });
  const mount = () => createEnrolmentRouter({ authority: site.authority, publicOrigin });
  let router = mount();
  const requests: Request[] = [];
  const handle = (request: Request) => Promise.resolve(router.fetch(request));
  const transport = vi.fn(handle);
  if (options.noHttps) transport.mockImplementation(async () => new Response('no route', { status: 404 }));
  const fetchImpl: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    requests.push(request.clone());
    return transport(request);
  };
  vi.stubGlobal('fetch', fetchImpl);
  const link = querySite({ box, enrolment: binding, skew: options.skew, failFirstDial: options.failFirstDial,
    legacy: options.legacy, clientVersion: options.runningVersion, terminalConsumer: options.terminalConsumer });
  function advance(ms: number, run = true) {
    site.clock.advanceMs(ms);
    link.advance(ms, run);
  }
  async function tick(ms = 0) {
    advance(ms);
    await settle();
    advance(0);
  }
  async function restartSite() {
    const previous = site.clock.nowIso();
    site = await makeAuthority({ sharedStore, config });
    site.clock.set(previous);
    router = mount();
  }
  await tick();
  const lease = () => sharedStore.store.findEnrolment(enrolmentRef);
  const posts = () => requests.filter(request => request.url === publicOrigin + routes.refresh);
  function admit(cutoff: number) {
    const socket = link.sockets.at(-1)!;
    socket.admit(true, cutoff, options.legacy, epoch + cutoff - Date.parse(site.clock.nowIso()));
    expect(link.client.getState()).toBe('ready');
    return socket;
  }
  return { ...link, advance, tick, admit, requests, posts, transport, handle, lease, restartSite,
    binding, node, site, sharedStore, fetchImpl };
}
