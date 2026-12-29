import { expect, it } from 'vitest';
import type { Cli } from '../../../src/workstation/conversation/adapters/contract.js';
import { provenHere } from '../../../src/workstation/conversation/adapters/qualified.js';

const binding = (cli: Cli, version: string) => ({ cli, version, pid: 24, start: '120', cwd: '/fixture', nativeId: 'thread', sourceKey: 'key',
  root: { sid: 'share', identity: 'instance', pid: 22, start: '100', uid: 10 } });

it.each([['codex', '0.177.1'], ['vibe', '3.2.7'], ['muse', '1.5.5-R11585.1']] as const)('takes %s in its tested version only', (cli, version) => {
  expect(provenHere(binding(cli, version))).toBe(true);
  expect(provenHere(binding(cli, `${version}.1`))).toBe(false);
});

it.each([['agy', '1.6.4'], ['gemini', '0.71.1'], ['opencode', '1.17.15']] as const)('leaves %s to the evidence of its launcher', (cli, version) => {
  expect(provenHere(binding(cli, version))).toBe(false);
});
