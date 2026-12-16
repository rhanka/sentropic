// The published h2a workstation client, from the installation the package lock
// in `h2a-client/` pins. Its production wiring runs as `h2a remote up` builds it
// (runner, catalogue, terminal bridge, static contract, WebSocket connector);
// only the socket under the connector is tapped.
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tier } from '../browser-gate/tier.ts';
import type { LiftName } from './wire-tap.ts';
import { WireTap } from './wire-tap.ts';

const installation = process.env.REMOTE_H2A_CLIENT_DIR!;
const packageDirectory = join(installation, 'node_modules/@sentropic/h2a');
const identityDirectory = join(installation, 'identity');
const load = async (name: string) => await import(join(packageDirectory, 'dist/runtime/remote-agent', `${name}.js`));

export interface LinkStatus { readonly state: string; readonly reason?: string }

/** Creates the node key with h2a's own keyring; returns the half a broker is given. */
export async function createIdentity(): Promise<{ readonly nodeId: string; readonly publicKeyPem: string; readonly version: string }> {
  const { generateNodeKey } = await load('node-key');
  const key = generateNodeKey({ configDir: identityDirectory, env: {} });
  if (key.state !== 'present') throw new Error(`h2a created no node key: ${key.state}`);
  writeFileSync(join(installation, 'node.key'), key.privateKeyPem, { mode: 0o600 });
  return { nodeId: key.nodeId, publicKeyPem: key.publicKeyPem, version: JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')).version };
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
  static async start(tier: Tier, lifts: readonly LiftName[]): Promise<Workstation> {
    const [cli, websocket] = [await load('cli-up-runner'), await load('trunk-websocket')];
    const home = mkdtempSync(join(tmpdir(), 'h2a-workstation-'));
    const [root, configDir] = [join(home, 'root'), join(home, 'config')];
    cpSync(identityDirectory, configDir, { recursive: true });
    const tap = new WireTap(lifts, readFileSync(join(installation, 'node.key'), 'utf8'));
    const env = {
      HOME: home, H2A_REMOTE_CONTROL: '1', H2A_REMOTE_MESH_ID: tier.meshId, H2A_REMOTE_TENANT_ID: tier.tenantId,
      H2A_REMOTE_ENDPOINT: `wss://${new URL(tier.origin).host}/trunk/v1`, H2A_REMOTE_ENROLMENT_REF: 'remote-pinned-node',
    };
    const started = cli.startRemoteUpRunnerForCli({
      root, configDir, env, ...cli.productionUpWiring({ root, configDir, env }),
      connector: websocket.createWebSocketTrunkConnector({ createSocket: tap.createSocket }),
    });
    if (!started.ok) throw new Error(`h2a remote up refused to start: ${started.reason}`);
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
