// The workstation side of the link as cluster-mesh runs it: its trunk client, terminal bridge and
// input module, over a native terminal host that a test can slow down or make fail. Frames travel one
// by one, so what two sides say at the same moment crosses on the way, as it does on a network.
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  createStaticTrunkContractProvider, createTerminalBridge, createTerminalInput, generateNodeKey, TrunkClient,
} from '#cluster-mesh/workstation';
import type { BrokerAudit } from '../../../src/audit/broker.ts';
import type { RemoteBroker } from '../../../src/broker/broker.ts';
import { FrameDecoder } from '../../../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../../../src/server/trunk-v1.ts';
import type { UpgradeSocket } from '../../../src/server/trunk-v1.ts';
import { approvedKey } from '../approved-key.ts';
import { attachment, terminal } from './scenario.ts';
import type { Clock } from './scenario.ts';

type Wire = Record<string, unknown> & { t: string; ch: number };
interface Lease { readonly id: string; readonly generation: string; readonly incarnation: string; readonly epoch: number }

/** One native terminal: a single controller, and an epoch that fences every write of the ones before. */
export class NativeTerminal {
  readonly written: { epoch: number; data: string }[] = [];
  /** Runs before the host treats a request; a test makes it wait or throw. */
  before: (operation: 'acquire' | 'release' | 'write' | 'resize' | 'close') => void | Promise<void> = () => {};
  recentHuman = false;
  epoch = 0;
  holder: number | null = null;
  /** A person types at the workstation: the terminal is theirs until they stop. */
  human = false;

  humanTakes() {
    this.holder = null;
    this.human = true;
    this.epoch++;
  }

  state = () => ({
    id: 'native-1', generation: terminal.generation, incarnation: terminal.incarnation, pid: 1, startedAt: 1,
    status: 'running', cols: 80, rows: 24, latestSeq: 0, exit: null, stopSignal: null,
    controlled: this.holder !== null || this.human,
    holderKind: this.holder !== null ? 'remote' : this.human ? 'human' : 'none', controllerEpoch: this.epoch,
  });

  observer = async () => ({
    attachObserver: async () => ({ ...this.state(), role: 'observer' }),
    state: async () => this.state(),
    readOutput: async () => ({ ...this.state(), chunks: [], gap: null }),
    close() {},
  });

  controller = async () => {
    let mine: number | null = null;
    const end = () => { if (mine !== null && this.holder === mine) this.holder = null; mine = null; };
    return {
      acquire: async (id: string, controllerId: string) => {
        await this.before('acquire');
        const refused = this.recentHuman || this.human ? 'recent-human' : this.holder === null ? null : 'held-by-remote';
        if (refused) return { granted: false, reason: refused, controllerEpoch: this.epoch };
        this.holder = mine = ++this.epoch;
        const { generation, incarnation } = terminal;
        return { granted: true, lease: { role: 'controller', id, generation, incarnation, controllerId, epoch: mine } };
      },
      write: async (lease: Lease, data: string) => {
        await this.before('write');
        if (this.holder !== lease.epoch) throw new Error('write without the lease');
        this.written.push({ epoch: lease.epoch, data });
      },
      resize: async () => { await this.before('resize'); },
      release: async () => { await this.before('release'); end(); },
      state: async () => this.state(),
      stopIfIncarnation: async () => this.state(),
      // The host learns later that the connection is gone.
      close: () => { const wait = this.before('close'); if (wait) void wait.then(end); else end(); },
    };
  };
}
