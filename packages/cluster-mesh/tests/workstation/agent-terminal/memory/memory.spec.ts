// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createMemory, type Memory } from '../../../../src/workstation/agent-terminal/memory/index.js';
import { createWorkstation, putPrivate, withBlock, type Workstation } from '../../../memory-host/hook/support.js';

let station: Workstation, provider: string, notices: string[];
/** The owner accepted this name with a code. */
function ownerAccepts(cli: string): void {
  const file = join(station.stateDir, 'enrolment.json'), registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.workspaces[0].clients.push({ ...registry.workspaces[0].clients[0], cli, kid: cli, tokenSha256: createHash('sha256').update(`token-of-${cli}`).digest('hex') });
  writeFileSync(file, JSON.stringify(registry));
  putPrivate(join(station.stateDir, 'workspaces', 'ws-test', 'tokens', cli), `token-of-${cli}`);
}
const make = (folder = station.enrolled): Memory => createMemory({ folder, provider: () => provider, notice: (text) => notices.push(text), env: {}, host: { stateDir: station.stateDir, call: station.call } });
beforeEach(() => { station = createWorkstation(); provider = 'mistral'; notices = []; });
afterEach(() => station.remove());

it('records nothing and recalls nothing before the owner joined it', async () => {
  const memory = make();
  expect(await memory.start('s1')).toBeNull();
  expect(await memory.said('s1', 'owner', 'hello')).toBeNull();
  await memory.end('s1');
  expect(station.sent).toEqual([]);
  expect(memory.state()).toMatchObject({ on: false, cli: 'stp-mistral' });
  expect(make(station.other).state()).toMatchObject({ on: false, why: expect.stringContaining('folder') });
  expect(memory.joinCommand()).toBe(`cluster-mesh memory enrol --workspace ${station.enrolled} --cli stp-mistral=mistral --share-text`);
  provider = 'gemini';
  expect(memory.joinCommand()).toContain('--cli stp-google=google --share-text');
});

it('sends the four moments under the name of the present provider', async () => {
  ownerAccepts('stp-mistral');
  const memory = make();
  expect(memory.state()).toMatchObject({ on: false, cli: 'stp-mistral' });
  expect(await memory.start('s1')).toContain('Data recalled.');
  expect(memory.recalled()).toContain('Data recalled.');
  await memory.said('s1', 'owner', 'hello');
  expect(memory.state()).toEqual({ on: true, cli: 'stp-mistral' });
  const answer = station.answer;
  station.answer = async () => { throw new Error('service unavailable'); };
  await memory.said('s1', 'final', 'not recorded');
  expect(memory.state()).toMatchObject({ on: false, why: 'recording has not been confirmed' });
  station.answer = answer;
  await memory.said('s1', 'final', 'done');
  expect(memory.state()).toMatchObject({ on: true });
  await memory.end('s1');
  expect(station.moments()).toEqual(['start', 'owner-text', 'final-answer', 'final-answer', 'end']);
  expect(new Set(station.sent.map(({ token }) => token))).toEqual(new Set(['token-of-stp-mistral']));
});

it('gives no text to a provider that the owner did not accept', async () => {
  ownerAccepts('stp-mistral');
  const memory = make();
  await memory.start('s1');
  provider = 'gemini';
  expect(await memory.said('s1', 'owner', 'for the other one')).toBeNull();
  expect(memory.state()).toMatchObject({ on: false, cli: 'stp-google' });
  provider = 'somebody-new';
  expect(memory.state()).toMatchObject({ on: false, cli: null });
  expect(station.sent).toHaveLength(1);
});

it('gives the block that comes with a text of the owner', async () => {
  ownerAccepts('stp-mistral');
  station.answer = async () => withBlock('About heron.');
  expect(await make().said('s1', 'owner', 'heron?')).toContain('About heron.');
});

it('continues when the service is down, and says it once', async () => {
  ownerAccepts('stp-mistral');
  const answer = station.answer;
  station.state = 'stopped';
  station.answer = async () => { throw new Error('no'); };
  const memory = make();
  expect(await memory.start('s1')).toContain('Do not conclude that it is empty');
  await memory.start('s1');
  expect(notices).toEqual([expect.stringMatching(/^Memory off: /)]);
  expect(memory.state()).toMatchObject({ on: false, cli: 'stp-mistral' });
  expect(memory.recalled()).toBeNull();
  // The texts still leave: the service can be back.
  station.answer = answer;
  expect(await memory.said('s1', 'owner', 'hello')).toContain('Data recalled.');
  expect(memory.state()).toMatchObject({ on: true });
});
