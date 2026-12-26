import { onTestFinished, vi } from 'vitest';
import * as identity from '../../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';

export function runnerHost(machineId: string) {
  const host = identity.readHostId({ readFile: () => machineId });
  const self = { ...identity.me(), ...host };
  const spy = vi.spyOn(identity, 'me').mockReturnValue(self);
  onTestFinished(() => { spy.mockRestore(); });
}

export const runnerHosts = ['a'.repeat(32), ''] as const;
