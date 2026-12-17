// The published h2a workstation client, from the installation the package lock
// in `h2a-client/` pins. Its production wiring runs as `h2a remote up` builds it
// (runner, catalogue, terminal bridge, static contract, WebSocket connector);
// the B1 cases use a deterministic native observer underneath the real bridge.
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalBytes } from '../../src/server/jcs-wire.ts';
import type { Tier } from '../browser-gate/tier.ts';
import type { LiftName } from './wire-tap.ts';
import { WireTap } from './wire-tap.ts';

const installation = process.env.REMOTE_H2A_CLIENT_DIR!;
const packageDirectory = join(installation, 'node_modules/@sentropic/h2a');
const identityDirectory = join(installation, 'identity');
const clientVersion = () => JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')).version as string;
const load = async (name: string) => await import(join(packageDirectory, 'dist/runtime/remote-agent', `${name}.js`));

export interface LinkStatus { readonly state: string; readonly reason?: string }
export type Terminal = 'available' | 'unavailable';

// 0.98.12 strips the identity from the projected row (H1b). Restore only
// those fields from the actual projection, before the client accounts bytes
// against its credit. A synthetic snapshot on the socket breaks that ledger.
// No substitution in strict mode or once the pin moves.
type SnapshotRequest = { rows: Record<string, unknown>[] };
type Prepared = { record: { t: string; rows?: Record<string, unknown>[] }; encodedBytes: number };
function catalogueContract(contract: { prepareNextCatalogueRecord(request: SnapshotRequest): Prepared | null }) {
  return {
    ...contract,
    prepareNextCatalogueRecord(request: SnapshotRequest) {
      const next = contract.prepareNextCatalogueRecord(request);
      if (next?.record.t !== 'cat.snapshot.part') return next;
      const rows = next.record.rows!.map((row) => {
        const source = request.rows.find((entry) => entry.sessionId === row.sid);
        if (!source?.generation || !source.incarnation || !source.shareRevision) throw new Error('missing projected identity');
        const { generation, incarnation, shareRevision } = source;
        return { generation, incarnation, shareRevision, ...row };
      });
      const record = { ...next.record, rows };
      return { ...next, record, encodedBytes: canonicalBytes(record).length };
    },
  };
}

/** Creates the node key with h2a's own keyring; returns the half a broker is given. */
export async function createIdentity(): Promise<{ readonly nodeId: string; readonly publicKeyPem: string; readonly version: string }> {
  const { generateNodeKey } = await load('node-key');
  const key = generateNodeKey({ configDir: identityDirectory, env: {} });
  if (key.state !== 'present') throw new Error(`h2a created no node key: ${key.state}`);
  writeFileSync(join(installation, 'node.key'), key.privateKeyPem, { mode: 0o600 });
  return { nodeId: key.nodeId, publicKeyPem: key.publicKeyPem, version: clientVersion() };
}

export class Workstation {
  readonly tap: WireTap;
  readonly #root: string;
  readonly #stop: (reason: string) => boolean;

  private constructor(tap: WireTap, root: string, stop: (reason: string) => boolean) {
    this.tap = tap;
    this.#root = root;
    this.#stop = stop;
  }

  /** A fresh store per link: a kill is durable on the workstation. */
  static async start(tier: Tier, lifts: readonly LiftName[], terminal?: Terminal): Promise<Workstation> {
    const [cli, websocket] = [await load('cli-up-runner'), await load('trunk-websocket')];
    const home = mkdtempSync(join(tmpdir(), 'h2a-workstation-'));
    const [root, configDir] = [join(home, 'root'), join(home, 'config')];
    cpSync(identityDirectory, configDir, { recursive: true });
    // Never translate a conforming release back to decimal ids or epoch-ms expiry.
    const legacy = clientVersion() === '0.98.12' && process.env.INTEROP_STRICT !== '1';
    const activeLifts = legacy ? lifts : lifts.filter((lift) => lift === 'deadline-slack');
    const tap = new WireTap(activeLifts, readFileSync(join(installation, 'node.key'), 'utf8'));
    const env = {
      HOME: home, H2A_REMOTE_CONTROL: '1', H2A_REMOTE_MESH_ID: tier.meshId, H2A_REMOTE_TENANT_ID: tier.tenantId,
      H2A_REMOTE_ENDPOINT: `wss://${new URL(tier.origin).host}/trunk/v1`, H2A_REMOTE_ENROLMENT_REF: 'remote-pinned-node',
    };
    const wiring = cli.productionUpWiring({ root, configDir, env });
    const session = {
      id: 'gate-terminal', generation: randomUUID(), incarnation: randomUUID(), socketPath: join(home, 'pty.sock'),
      status: 'running', cols: 80, rows: 24, holderKind: 'none', controllerEpoch: 0, latestSeq: 0,
      exit: null, stopSignal: null, controlled: false,
    };
    let share: (() => void) | undefined;
    if (terminal) {
      const { createCatalogueProjector } = await load('catalogue-watch');
      const { nativeCatalogueSid } = await load('catalogue');
      const { setShareOptIn } = await load('share-allowlist');
      const catalogue = createCatalogueProjector({
        root, configDir, env, readPresences: () => [],
        readNativeInventory: async () => ({ complete: true, sessions: [session] }),
      });
      wiring.catalogue = wiring.catalogueSource = catalogue;
      if (legacy) wiring.contract = catalogueContract(wiring.contract);
      wiring.bridge = {
        async connectNativeClient() {
          if (terminal === 'unavailable') throw new Error('native host went away after discovery');
          return {
            attachObserver: async () => ({ ...session, role: 'observer' }),
            state: async () => session,
            readOutput: async () => ({ ...session, chunks: [], gap: null }),
            close() {},
          };
        },
      };
      // A fresh up revokes previous shares. Opt in after startup, before watch.start.
      share = () => {
        const result = setShareOptIn({
          configDir, env, sid: nativeCatalogueSid(session.id), hostGeneration: session.generation, incarnation: session.incarnation,
        });
        if (!result.ok) throw new Error(`h2a refused the test share: ${result.reason}`);
      };
    }
    const started = cli.startRemoteUpRunnerForCli({
      root, configDir, env, ...wiring,
      connector: websocket.createWebSocketTrunkConnector({ createSocket: tap.createSocket }),
    });
    if (!started.ok) throw new Error(`h2a remote up refused to start: ${started.reason}`);
    try { share?.(); } catch (error) { cli.stopRemoteUpRunnerForCli('down'); throw error; }
    return new Workstation(tap, root, cli.stopRemoteUpRunnerForCli);
  }

  /** The link status `h2a remote status` prints; the client writes none before its first transition. */
  status(): LinkStatus {
    const file = join(this.#root, 'remote-control/link-status.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as LinkStatus : { state: 'idle' };
  }

  /** What `h2a remote down` does to the runner. */
  stop(): void { this.#stop('down'); }
}
