// The pinned workstation: dials the trunk through the edge, signs with the key
// whose public half is the projected credential, and serves one interactive
// bash per opened terminal on the real wire codec (canonical JCS frames).
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { canonicalBytes, encodeRecord, FrameDecoder, LinkSequence, TRUNK_RECORD_MAX_BYTES } from '../../src/server/jcs-wire.ts';
import type { RecordEvent, Tier } from './tier.ts';
import { storyteller } from '../fixtures/ui/story.ts';
import { tape } from '../fixtures/ui/tape.ts';

type WireRecord = Record<string, unknown>;

interface Channel {
  readonly ch: number;
  readonly sid: string;
  readonly generation: unknown;
  readonly incarnation: unknown;
  readonly shell: ChildProcessWithoutNullStreams;
  outSeq: number;
}

interface Credit { seq: number; bytes: number; limitSeq: number; limitBytes: number; readonly queue: WireRecord[] }

export interface WorkstationOptions {
  readonly tier: Tier;
  readonly privateKey: KeyObject;
  readonly ca: string;
  readonly record: RecordEvent;
  /** What is shared now. Only the id of a workspace leaves the workstation: its name is the one of the authority. */
  readonly sessions: () => readonly { readonly sid: string; readonly name: string; readonly workspaceId: string }[];
  readonly refusesAcquire: () => boolean;
  readonly conversations?: boolean;
  /** What each opened terminal runs; an interactive bash when absent. */
  readonly shell?: readonly [string, ...string[]];
}

const enrolmentRef = 'remote-pinned-node';
const protocolVersions = [1, 2];

/** Resolves once the trunk is active, with the way to share another list; rejects when the link ends before that. */
export function dialWorkstation(options: WorkstationOptions): Promise<() => void> {
  const { tier, record } = options;
  const url = `wss://${new URL(tier.origin).host}/trunk/v1`;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { ca: options.ca });
    const decoder = new FrameDecoder();
    const inbound = new LinkSequence();
    const channels = new Map<number, Channel>();
    const credits = new Map<number, Credit>();
    let linkSeq = 0;
    // The read model wants catSeq to advance by one for the whole link and a new
    // snapId per snapshot.
    let catSeq = 0;
    let snapshots = 0;
    let epoch = 0;

    const send = (frame: WireRecord) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(encodeRecord({ ...frame, v: 1, s: ++linkSeq }, TRUNK_RECORD_MAX_BYTES));
    };
    const creditOf = (ch: number): Credit => {
      const credit = credits.get(ch) ?? { seq: 0, bytes: 0, limitSeq: 0, limitBytes: 0, queue: [] };
      credits.set(ch, credit);
      return credit;
    };
    const flush = (credit: Credit) => {
      while (credit.queue.length > 0) {
        // Remote counts the output itself for a terminal, and the whole frame for the catalogue.
        const { dataB64 } = credit.queue[0];
        const bytes = typeof dataB64 === 'string' ? Buffer.byteLength(dataB64, 'base64') : canonicalBytes(credit.queue[0]).length;
        if (credit.seq >= credit.limitSeq || credit.bytes + bytes > credit.limitBytes) return;
        credit.seq += 1;
        credit.bytes += bytes;
        send(credit.queue.shift()!);
      }
    };
    const sendCredited = (frame: WireRecord) => {
      const credit = creditOf(frame.ch as number);
      credit.queue.push(frame);
      flush(credit);
    };

    const publishCatalogue = () => {
      const snapId = `snap-${++snapshots}`;
      const rows = options.sessions().map(({ sid, name, workspaceId }) => ({
        sid, name, operable: true, generation: 1, incarnation: 'inc-1', workStatus: 'working', cliHost: 'gate-host', workspaceId,
      }));
      sendCredited({ t: 'cat.snapshot.part', ch: 1, catSeq: ++catSeq, nodeId: tier.nodeId, snapId, part: 0, rows });
      sendCredited({
        t: 'cat.snapshot.end', ch: 1, catSeq: ++catSeq, nodeId: tier.nodeId, snapId,
        partCount: 1, totalRows: rows.length, truncatedRows: 0,
      });
    };

    // Keep a separate turn log per share, including across observation-only reopens.
    // Bash still receives the real input. Only its stdout becomes conversation text.
    function conversation(sid: string) {
      const initial = tape('start');
      initial.user('Open the shared session.');
      initial.words('Ready to receive messages.');
      initial.done();
      // Two tabs may read the same share with independent credit windows.
      const readers = new Map<number, ReturnType<typeof storyteller>>();
      let serial = 0;
      return {
        read(watch: Parameters<ReturnType<typeof storyteller>['read']>[0]) {
          if (!readers.has(watch.ch)) readers.set(watch.ch, storyteller(initial.events, frame => send({ ...frame })));
          readers.get(watch.ch)!.read(watch);
        },
        close(ch: number) { readers.delete(ch); },
        append(bytes: Buffer) {
          const turn = tape('output-' + ++serial);
          const text = bytes.toString().replace(/\x1b\[[0-9;]*m/g, '');
          turn.emit('content_delta', { delta: text });
          turn.done();
          initial.events.push(...turn.events);
          for (const reader of readers.values()) reader.tell();
          record('shell-output', { sid, text });
        },
      };
    }
    const stories = new Map<string, ReturnType<typeof conversation>>();
    function storyOf(sid: string) {
      if (!stories.has(sid)) stories.set(sid, conversation(sid));
      return stories.get(sid)!;
    }

    const openTerminal = (frame: WireRecord) => {
      const [program, ...args] = options.shell ?? ['/bin/bash', '--norc', '--noediting', '-i'];
      const shell = spawn(program, args, { stdio: 'pipe' });
      const channel: Channel = {
        ch: frame.ch as number, sid: frame.sid as string, generation: frame.generation, incarnation: frame.incarnation, shell, outSeq: 0,
      };
      channels.set(channel.ch, channel);
      // Pipe-backed bash has no line discipline: CR becomes LF on the way in, LF
      // becomes CRLF on the way out, as a pty does.
      const output = (chunk: Buffer) => {
        const data = Buffer.from(chunk.toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
        channel.outSeq += 1;
        sendCredited({
          t: 'term.out', ch: channel.ch, sid: channel.sid, incarnation: channel.incarnation,
          firstSeq: channel.outSeq, lastSeq: channel.outSeq, seg: 0, segLast: true, dataB64: data.toString('base64'),
        });
      };
      if (options.conversations) {
        record('term-open', { sid: channel.sid, mode: frame.mode });
        shell.stdout.on('data', bytes => storyOf(channel.sid).append(bytes));
      }
      shell.stdout.on('data', output);
      shell.stderr.on('data', output);
      shell.on('error', (error) => { record('shell-error', { message: String(error) }); });
      send({
        t: 'term.opened', ch: channel.ch, sid: channel.sid, generation: channel.generation, incarnation: channel.incarnation,
        ...(frame.shareRevision === undefined ? {} : { shareRevision: frame.shareRevision }),
        status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
      });
    };

    const onTerminal = (channel: Channel, frame: WireRecord) => {
      const { ch, sid, generation, incarnation } = channel;
      if (frame.t === 'term.in') {
        const data = Buffer.from(frame.dataB64 as string, 'base64').map((byte) => byte === 0x0d ? 0x0a : byte);
        record('term-in', { sid, bytes: data.byteLength });
        channel.shell.stdin.write(data);
        send({ t: 'term.in.ack', ch, inSeq: frame.inSeq, result: 'applied' });
      } else if (frame.t === 'term.ctl') {
        const refused = options.refusesAcquire();
        record('term-ctl', { sid, action: frame.action, refused });
        if (frame.action !== 'acquire') return;
        send({
          t: 'term.ctl.state', ch, sid, generation, incarnation,
          ...(refused ? { state: 'refused-recent-human' } : { state: 'granted', epoch: ++epoch }),
        });
      } else if (frame.t === 'term.close') {
        record('term-close', { sid });
        stories.get(sid)?.close(ch);
        channel.shell.stdin.end();
        channels.delete(ch);
      }
    };

    const onRecord = (frame: WireRecord) => {
      switch (frame.t) {
        case 'hello': {
          assert.deepEqual([frame.endpoint, frame.meshId], [url, tier.meshId]);
          const auth = { nodeId: tier.nodeId, enrolmentRef, protocolVersions, clientTime: Date.now() };
          const signed = { ...auth, nonce: frame.nonce, meshId: tier.meshId, endpoint: url, tenantId: tier.tenantId, serverTime: frame.serverTime };
          send({ t: 'auth', ch: 0, ...auth, signature: sign(null, canonicalBytes(signed), options.privateKey).toString('base64') });
          return;
        }
        case 'state.begin': {
          const imageSha256 = createHash('sha256').update(canonicalBytes(frame)).digest('hex');
          send({ t: 'state.applied', ch: 0, syncGeneration: 1, stateRevision: 0, imageSha256 });
          return;
        }
        case 'state.active': resolve(publishCatalogue); return;
        case 'credit': {
          const credit = creditOf(frame.ch as number);
          credit.limitSeq = Math.max(credit.limitSeq, frame.sendLimitSeq as number);
          credit.limitBytes = Math.max(credit.limitBytes, frame.sendLimitBytes as number);
          flush(credit);
          return;
        }
        case 'watch.start': case 'cat.refresh': publishCatalogue(); return;
        case 'ping': send({ t: 'pong', ch: 0, at: frame.at, ...(typeof frame.probeId === 'string' ? { probeId: frame.probeId } : {}) }); return;
        case 'x-phone': {
          const body = frame.body as { op?: string } | undefined;
          if (frame.ch !== 0 || body?.op !== 'check') return;
          const reply = { t: 'x-phone-result', ch: 0, q: frame.q, body: { op: 'check', value: { allowed: false } } };
          send({ ...reply, q: '01234567-89ab-4cde-8123-456789abcdef', body: { op: 'check', code: 'blocked' } });
          send(reply);
          return;
        }
        case 'x-sx-watch': {
          if (options.conversations) {
            const story = storyOf(String(frame.sid));
            story.read(frame as unknown as Parameters<typeof story.read>[0]);
          }
          return;
        }
        case 'term.open': openTerminal(frame); return;
        case 'err': case 'revoked': case 'bye': record('trunk-' + frame.t, { code: frame.code, reason: frame.reason }); return;
        default: {
          const channel = channels.get(frame.ch as number);
          if (channel) onTerminal(channel, frame);
        }
      }
    };

    socket.on('message', (data: RawData) => {
      try {
        for (const frame of decoder.push(new Uint8Array(data as Buffer))) {
          assert.ok(inbound.accept(frame), 'the trunk sequence is contiguous');
          onRecord(frame);
        }
      } catch (error) {
        record('workstation-error', { message: String(error) });
        socket.terminate();
      }
    });
    socket.on('error', reject);
    socket.on('close', (code) => {
      for (const { shell } of channels.values()) shell.stdin.end();
      record('trunk-closed', { code });
      reject(new Error(`trunk closed with ${code}`));
    });
  });
}
