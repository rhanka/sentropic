// SPDX-License-Identifier: Apache-2.0
import { BASH_TIMEOUT_MS } from './bash.js';
import { unlocked, type Lock } from './lock.js';
import type { ClosedSpace } from './closed-space.js';
import { Refusal } from './folder.js';
import { defineHand, result } from './hand.js';
import { runProcess, type ProcessEnd } from './process.js';

export function createCommandHand(root: string, closedSpace: ClosedSpace, path: string | undefined, lock: Lock = unlocked) {
  return defineHand({
    name: 'run', verb: 'run', asks: 'command',
    description: 'Runs a real shell command in the repository sandbox, with no network. Set outside to true only when the task requires host access. Use create, edit or bash to write files.',
    properties: { command: { type: 'string' }, outside: { type: 'boolean', description: 'Run on the host, outside the sandbox.' } },
    required: ['command'],
    preview({ command, outside }) {
      const target = String(command);
      if (!target.trim() || target.includes('\0') || Buffer.byteLength(target) > 8192) {
        throw new Refusal('the command must hold 1 to 8192 bytes of shell text');
      }
      return outside === true
        ? { target, detail: 'Outside the sandbox, with host filesystem and network access', space: 'host', asks: 'external', network: true, gitWrite: true }
        : { target, detail: 'Repository sandbox, with write access inside the repository' };
    },
    async run({ command, outside }, verdict, signal) {
      const shell = '/bin/bash', args = ['--noprofile', '--norc', '-c', String(command)];
      const timeoutMs = BASH_TIMEOUT_MS;
      if ((outside === true) !== (verdict.space === 'host')) throw new Refusal('command approval does not match its requested sandbox');
      const end: ProcessEnd & { readonly notes?: readonly string[] } = await lock(() => outside === true
        ? runProcess({ file: shell, args, cwd: root, env: { PATH: path ?? '/usr/bin:/bin' }, timeoutMs, signal, host: true })
        : closedSpace.run({ argv: [shell, ...args], network: false, gitWrite: false, timeoutMs, signal }), signal);
      const unknown = end.left === 'unknown' ? ' Remaining host processes: unknown.' : '';
      if (end.how === 'stopped') return result('interrupted', 'Command stopped.' + unknown);
      if (end.how === 'timeout') return result('error', 'The command time limit expired.' + unknown);
      if (!end.entered) return result('error', `The command could not start.\n${end.output}`);
      if (typeof end.left === 'number' && end.left > 0) return result('error', `${end.left} command processes did not exit.\n${end.output}`);
      const output = [end.output, ...(end.notes ?? []), unknown.trim()].filter(Boolean).join('\n');
      return end.code === 0 ? result('ok', output) : result('error', `Command exited with code ${end.code}.\n${output}`);
    },
  });
}
