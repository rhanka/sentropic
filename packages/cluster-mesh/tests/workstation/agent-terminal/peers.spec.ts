// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { satisfiesRange } from '../../../src/modules/semver.js';
import { lackingPeers, peersMessage } from '../../../src/workstation/agent-terminal/peers.js';

const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
const wanted: Record<string, string> = { ...manifest.stpPeers, '@sentropic/bash': manifest.peerDependencies['@sentropic/bash'] };
const names = ['@sentropic/chat-core', '@sentropic/llm-mesh', '@sentropic/llm-gateway', '@sentropic/bash'];

it('keeps the packages of stp optional and its versions inside the peer ranges', () => {
  expect(Object.keys(wanted)).toEqual(names);
  for (const name of names) {
    expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true });
    expect(manifest.dependencies[name]).toBeUndefined();
  }
  for (const [name, version] of Object.entries(manifest.stpPeers)) {
    expect(satisfiesRange(version, manifest.peerDependencies[name]), name).toBe(true);
  }
});

it('names every missing or too old package once, with one exact command', () => {
  const found: Record<string, string> = { '@sentropic/chat-core': wanted['@sentropic/chat-core']!, '@sentropic/llm-mesh': '0.38.0' };
  const lacking = lackingPeers(undefined, (name) => found[name] ?? null);
  const [, mesh, gateway, bash] = names.map((name) => `${name}@${wanted[name]}`);
  expect(lacking.map(({ name, optional }) => [name, optional])).toEqual([[names[1], false], [names[2], false], [names[3], true]]);
  expect(peersMessage(lacking, '/src/package.json').split('\n')).toEqual([
    'stp needs 3 packages beside cluster-mesh:',
    `  @sentropic/llm-mesh ^${wanted[names[1]!]} (0.38.0 is installed)`,
    `  @sentropic/llm-gateway ^${wanted[names[2]!]} (not installed)`,
    `  @sentropic/bash ${wanted[names[3]!]} (not installed)`,
    `Install: npm install ${mesh} ${gateway} ${bash}`,
  ]);
  expect(lackingPeers(undefined, (name) => wanted[name]!)).toEqual([]);
  expect(lackingPeers([names[0]!], () => null)).toHaveLength(1);
});

it('installs beside a global cluster-mesh with the global option', () => {
  const base = mkdtempSync(join(tmpdir(), 'stp-peers-'));
  try {
    const path = join(base, 'node_modules/@sentropic/cluster-mesh/package.json');
    mkdirSync(join(base, 'node_modules'));
    const lacking = lackingPeers([names[0]!], () => null);
    expect(peersMessage(lacking, path)).toContain('npm install -g @sentropic/chat-core@');
    writeFileSync(join(base, 'package.json'), '{}');
    expect(peersMessage(lacking, path)).toContain('npm install @sentropic/chat-core@');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
