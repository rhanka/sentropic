// The published h2a workstation client, from the installation the package lock
// in `h2a-client/` pins. Its production wiring runs as `h2a remote up` builds it
// (runner, catalogue, terminal bridge, static contract, WebSocket connector);
// the cases with a terminal put `SharedTerminal` underneath the real bridge.
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tier } from '../browser-gate/tier.ts';
import { WireTap } from './wire-tap.ts';

function client(meshVersion?: string) {
  const installation = meshVersion ? join(process.cwd(), '.desk-' + meshVersion) : process.env.REMOTE_H2A_CLIENT_DIR!;
  const directory = join(installation, meshVersion ? 'package' : 'node_modules/@sentropic/h2a');
  const dist = join(directory, meshVersion ? 'dist/workstation/local/h2a' : 'dist');
  return {
    identityDirectory: join(installation, 'identity'),
    version: JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version as string,
    load: (name: string) => import(join(dist, 'runtime/remote-agent', `${name}.js`)),
  };
}

type Drain = (reason: string) => Promise<{ drained: boolean; byeFlushed: boolean } | null>;
export interface LinkStatus { readonly state: string; readonly reason?: string }
export interface WorkstationOptions {
  readonly meshVersion?: string;
  readonly socketUrl?: string;
  readonly terminal?: 'available' | 'unavailable';
  readonly noticeFirst?: boolean;
  /** The error bound of the machine clock. h2a reads it from chrony, which the gate container lacks; without it, h2a refuses control. */
  readonly clockErrorMs?: number;
}

/** Creates the node key with h2a's own keyring; returns the half a broker is given. */
export async function createIdentity(meshVersion?: string): Promise<{ readonly nodeId: string; readonly publicKeyPem: string; readonly version: string }> {
  const { load, identityDirectory, version } = client(meshVersion);
  const { generateNodeKey } = await load('node-key');
  const key = generateNodeKey({ configDir: identityDirectory, env: {} });
  if (key.state !== 'present') throw new Error(`h2a created no node key: ${key.state}`);
  return { nodeId: key.nodeId, publicKeyPem: key.publicKeyPem, version };
}

// The native terminal below the published h2a client: it keeps everything written
// to it, holds one controller lease as the native host does, and answers each line.
interface Lease { readonly id: string; readonly generation: string; readonly incarnation: string; readonly epoch: number }

class SharedTerminal {
  /** Every write h2a attempted, in order, whether or not it held the lease. */
  readonly writes: string[] = [];
  /** How many times h2a asked for the lease. */
  acquired = 0;
  readonly #chunks: { readonly seq: number; readonly data: string }[] = [];
  readonly #identity = { id: 'gate-terminal', generation: randomUUID(), incarnation: randomUUID() };
  readonly #socketPath: string;
  #epoch = 0;
  #held = false;
  #line = '';

  constructor(socketPath: string) { this.#socketPath = socketPath; }

  get held(): boolean { return this.#held; }

  state() {
    return {
      ...this.#identity, socketPath: this.#socketPath, status: 'running', cols: 80, rows: 24,
      holderKind: this.#held ? 'remote' : 'none', controllerEpoch: this.#epoch, latestSeq: this.#chunks.length,
      exit: null, stopSignal: null, controlled: this.#held,
    };
  }

  /** The connection h2a reads the output from. */
  observer() {
    return {
      attachObserver: async () => ({ ...this.state(), role: 'observer' }),
      state: async () => this.state(),
      readOutput: async (_id: string, afterSeq: number) => ({
        ...this.state(), chunks: this.#chunks.filter(({ seq }) => seq > afterSeq), gap: null,
      }),
      close() {},
    };
  }

  /** The connection h2a controls the terminal through; closing it ends the lease. */
  controller() {
    return {
      acquire: async () => {
        this.acquired += 1;
        if (this.#held) return { granted: false, reason: 'held' };
        this.#held = true;
        return { granted: true, lease: { ...this.#identity, epoch: ++this.#epoch } };
      },
      write: async (lease: Lease, data: string) => {
        this.writes.push(data);
        if (!this.#held || lease.epoch !== this.#epoch) throw new Error('write without the lease');
        this.#read(data);
      },
      resize: async () => {},
      release: async () => { this.#held = false; },
      state: async () => this.state(),
      stopIfIncarnation: async () => { throw new Error('the gate never stops the terminal'); },
      close: () => { this.#held = false; },
    };
  }

  #read(data: string): void {
    const lines = (this.#line + data).split('\r');
    this.#line = lines.pop()!;
    for (const line of lines) this.#chunks.push({ seq: this.#chunks.length + 1, data: `\r\nheard: ${line}\r\n` });
  }
}

export class Workstation {
  readonly tap: WireTap;
  readonly terminal: SharedTerminal;
  readonly #root: string;
  readonly #drain: Drain;
  readonly #stop: (reason: string) => boolean;

  private constructor(tap: WireTap, terminal: SharedTerminal, root: string, stop: (reason: string) => boolean, drain: Drain) {
    this.tap = tap;
    this.terminal = terminal;
    this.#root = root;
    this.#stop = stop;
    this.#drain = drain;
  }

  /** A fresh store per link: a kill is durable on the workstation. */
  static async start(tier: Pick<Tier, 'meshId' | 'tenantId' | 'origin'>,
    { terminal, noticeFirst, clockErrorMs, meshVersion, socketUrl }: WorkstationOptions = {}): Promise<Workstation> {
    const { load, identityDirectory } = client(meshVersion);
    const [cli, websocket] = [await load('cli-up-runner'), await load('trunk-websocket')];
    const home = mkdtempSync(join(tmpdir(), 'h2a-workstation-'));
    const [root, configDir] = [join(home, 'root'), join(home, 'config')];
    cpSync(identityDirectory, configDir, { recursive: true });
    const tap = new WireTap();
    const env = {
      HOME: home, H2A_REMOTE_CONTROL: '1', H2A_REMOTE_MESH_ID: tier.meshId, H2A_REMOTE_TENANT_ID: tier.tenantId,
      H2A_REMOTE_ENDPOINT: `wss://${new URL(tier.origin).host}/trunk/v1`, H2A_REMOTE_ENROLMENT_REF: 'remote-pinned-node',
    };
    const wiring = cli.productionUpWiring({ root, configDir, env });
    const shared = new SharedTerminal(join(home, 'pty.sock'));
    let share: (() => void) | undefined;
    if (terminal) {
      const { createCatalogueProjector } = await load('catalogue-watch');
      const { nativeCatalogueSid } = await load('catalogue');
      const { setShareOptIn } = await load('share-allowlist');
      const catalogue = createCatalogueProjector({
        root, configDir, env, readPresences: () => [],
        readNativeInventory: async () => ({ complete: true, sessions: [shared.state()] }),
      });
      wiring.catalogue = wiring.catalogueSource = catalogue;
      wiring.bridge = {
        async connectNativeClient() {
          if (terminal === 'unavailable') throw new Error('native host went away after discovery');
          return shared.observer();
        },
      };
      wiring.input = { connectControlPort: async () => shared.controller() };
      // A fresh up revokes previous shares. Opt in after startup, before watch.start.
      share = () => {
        const { id, generation, incarnation } = shared.state();
        const result = setShareOptIn({
          configDir, env, sid: nativeCatalogueSid(id), hostGeneration: generation, incarnation,
        });
        if (!result.ok) throw new Error(`h2a refused the test share: ${result.reason}`);
      };
    }
    const started = cli.startRemoteUpRunnerForCli({
      root, configDir, env, ...wiring,
      ...(clockErrorMs === undefined ? {} : { qualifiedClockSources: { utcErrorBoundMs: () => clockErrorMs } }),
      // Exercise the broker's expiry notice before the local expiry timer in one
      // run. Both deadlines on the wire stay unchanged.
      ...(noticeFirst ? { clock: {
        now: Date.now,
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms + 1_000),
        clearTimeout,
      } } : {}),
      connector: websocket.createWebSocketTrunkConnector({ createSocket: (url: string) => tap.createSocket(socketUrl ?? url) }),
    });
    if (!started.ok) throw new Error(`h2a remote up refused to start: ${started.reason}`);
    try { share?.(); } catch (error) { cli.stopRemoteUpRunnerForCli('down'); throw error; }
    return new Workstation(tap, shared, root, cli.stopRemoteUpRunnerForCli, cli.drainRemoteUpRunnerForCli);
  }

  killed(): boolean { return existsSync(join(this.#root, 'remote-control/kill')); }

  /** The link status `h2a remote status` prints; the client writes none before its first transition. */
  status(): LinkStatus {
    const file = join(this.#root, 'remote-control/link-status.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as LinkStatus : { state: 'idle' };
  }

  /** Ordered shutdown through the worker's control path. */
  drain() { return this.#drain('down'); }

  /** Synchronous cleanup after each case. */
  stop(): void { this.#stop('down'); }
}
