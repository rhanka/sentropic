// SPDX-License-Identifier: Apache-2.0
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { satisfiesRange } from '../../../src/modules/semver.js';
import { lackingPeers, installedVersion, peersMessage, reinstallCommand } from '../../../src/workstation/agent-terminal/peers.js';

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

it('accepts the exact prerelease of Bash, its release and newer releases, never a ^ before it', () => {
  const bash = wanted['@sentropic/bash']!;
  expect(bash).toContain('-');
  const core = wanted['@sentropic/chat-core']!;
  for (const found of [bash, '0.1.0', '0.2.0']) {
    expect(lackingPeers(['@sentropic/bash'], () => found)).toEqual([]);
  }
  for (const found of ['0.1.0-rc.1', '0.0.9', '1.0.0-rc.0']) {
    expect(lackingPeers(['@sentropic/bash'], () => found).map(({ name }) => name)).toEqual(['@sentropic/bash']);
  }
  const lacking = lackingPeers(['@sentropic/bash'], () => '0.0.9');
  const message = peersMessage(lacking, '/src/package.json');
  expect(message).toContain(`  @sentropic/bash ${bash} (0.0.9 is installed)`);
  expect(message).not.toContain('^');
  expect(message.split('\n').at(-1)).toBe(`Install: npm install @sentropic/bash@${bash}`);
  expect(lackingPeers(['@sentropic/chat-core'], () => core)).toEqual([]);
  expect(lackingPeers(['@sentropic/chat-core'], () => '0.3.6').map(({ name }) => name)).toEqual(['@sentropic/chat-core']);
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

it('splits Windows paths, names a global folder, and starts with pnpm add under .pnpm', () => {
  const lacking = lackingPeers([names[0]!], () => null);
  const base = mkdtempSync(join(tmpdir(), 'stp-peers-'));
  try {
    // Windows global: no manifest above the first node_modules.
    const windows = join(base, 'node_modules/@sentropic/cluster-mesh/package.json').replaceAll('/', '\\');
    expect(peersMessage(lacking, windows).split('\n').at(-1)).toBe(`Install: npm install -g @sentropic/chat-core@${wanted[names[0]!]}`);
    // A part named global above the first node_modules is global even with a manifest.
    const global = join(base, 'global/node_modules/@sentropic/cluster-mesh/package.json');
    mkdirSync(join(base, 'global/node_modules'), { recursive: true });
    writeFileSync(join(base, 'global/package.json'), '{}');
    expect(peersMessage(lacking, global).split('\n').at(-1)).toBe(`Install: npm install -g @sentropic/chat-core@${wanted[names[0]!]}`);
    // pnpm global: .pnpm above the first node_modules, and a global part.
    const pnpm = join(base, 'global/.pnpm/node_modules/@sentropic/cluster-mesh/package.json');
    mkdirSync(join(base, 'global/.pnpm/node_modules'), { recursive: true });
    expect(peersMessage(lacking, pnpm).split('\n').at(-1)).toBe(`Install: pnpm add -g @sentropic/chat-core@${wanted[names[0]!]}`);
    // A plain project: a manifest above node_modules, no global part, no .pnpm.
    const project = join(base, 'project/node_modules/@sentropic/cluster-mesh/package.json');
    mkdirSync(join(base, 'project/node_modules'), { recursive: true });
    writeFileSync(join(base, 'project/package.json'), '{}');
    expect(peersMessage(lacking, project).split('\n').at(-1)).toBe(`Install: npm install @sentropic/chat-core@${wanted[names[0]!]}`);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it('reports an unreadable manifest as unreadable, not as not installed', () => {
  const base = mkdtempSync(join(tmpdir(), 'stp-peers-'));
  try {
    const folder = join(base, 'node_modules/@sentropic/chat-core');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'package.json');
    writeFileSync(path, '{}');
    chmodSync(path, 0o000);
    expect(installedVersion('@sentropic/chat-core', join(base, 'index.js'))).toBe('unreadable');
    const lacking = lackingPeers(['@sentropic/chat-core'], () => installedVersion('@sentropic/chat-core', join(base, 'index.js')));
    expect(lacking).toEqual([{ name: '@sentropic/chat-core', version: wanted['@sentropic/chat-core'], found: 'unreadable', optional: false }]);
    expect(peersMessage(lacking, '/src/package.json')).toContain('(unreadable)');
    expect(peersMessage(lacking, '/src/package.json')).not.toContain('undefined');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it('gives the command that reinstalls one package at the version the manifest requires', () => {
  expect(reinstallCommand('@sentropic/bash', '/src/package.json'))
    .toBe(`Install: npm install @sentropic/bash@${wanted['@sentropic/bash']}`);
});
