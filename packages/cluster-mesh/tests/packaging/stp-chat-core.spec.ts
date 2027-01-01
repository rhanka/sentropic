// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, nodeJson, read, ROOT, trainVersion } from './helpers.js';

const LOAD = `import { loadAgent } from '@sentropic/cluster-mesh/workstation/agent-terminal';
  console.log(JSON.stringify(await loadAgent().then((create) => ({ loaded: typeof create }), (error) => ({ refused: error.message }))));`;
const { stpPeers, peerDependencies } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as
  Record<'stpPeers' | 'peerDependencies', Record<string, string>>;
const CHAT = stpPeers['@sentropic/chat-core'];
const TOO_OLD = `@sentropic/chat-core ^${CHAT} (0.3.5 is installed)`;
const installed = (fixture: string): string =>
  JSON.parse(read(join(fixtureDir(fixture), 'node_modules/@sentropic/chat-core/package.json'))).version as string;

describe.skipIf(!enabled)('stp and the installed chat-core', () => {
  it('should refuse to start with the published 0.3.5, which the peer range admits', () => {
    const archive = readFileSync(join(ROOT, 'sentropic-chat-core-0.3.5.tgz'));
    expect(createHash('sha512').update(archive).digest('base64'))
      .toBe('qx3Icr2xn9kdOB42KpLhGIjNItekCb36gxpAriBfnqyRboQwAm1z6VM+VYe7yIa/6vuWetol1jvn6NgCk5e/Dg==');
    const dir = fixtureDir('stp-old-chat-core');
    expect(installed('stp-old-chat-core')).toBe('0.3.5');
    expect(nodeJson(dir, LOAD)).toEqual({ refused: `stp needs a package beside cluster-mesh:\n  ${TOO_OLD}\nInstall: npm install @sentropic/chat-core@${CHAT}` });
    // The folder of stp ends at the first `.git` above it: here, this fixture.
    mkdirSync(join(dir, '.git'), { recursive: true });
    const home = mkdtempSync(join(ROOT, 'stp-home-'));
    const run = spawnSync(process.execPath, [join(dir, 'node_modules/.bin/cluster-mesh-stp'), '-p', 'hello'],
      { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
    // This consumer has none of the other packages: one message names them all, with one command.
    expect(run.stderr).toContain(TOO_OLD);
    const all = Object.entries({ ...stpPeers, '@sentropic/bash': peerDependencies['@sentropic/bash'] });
    for (const [name] of all.slice(1)) expect(run.stderr).toMatch(new RegExp(`${name} .*\\(not installed\\)`));
    expect(run.stderr).toContain(`npm install ${all.map(([name, version]) => `${name}@${version}`).join(' ')}`);
    expect(run.stderr.match(/stp needs/g)).toHaveLength(1);
    expect(run).toMatchObject({ status: 1, stdout: '' });
  });

  it('should load the chat-core of this repository', () => {
    expect(installed('selected')).toBe(trainVersion('chat-core'));
    expect(nodeJson(fixtureDir('selected'), LOAD)).toEqual({ loaded: 'function' });
  });
});
