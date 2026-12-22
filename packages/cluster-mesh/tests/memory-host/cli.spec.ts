import { chmodSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMemoryCommand, type MemoryCliDeps } from '../../src/memory-host/cli.js';
import { memoryStatePaths } from '../../src/memory-host/paths.js';
import { readEnrolment } from '../../src/memory-host/registry.js';
import { accepting, CLIS, createHome, DAY, fakeTty, type Home } from './fixture.js';

let h: Home;
beforeEach(() => { h = createHome(); });
afterEach(() => h.remove());

const run = async (argv: readonly string[], deps: Partial<MemoryCliDeps> = {}) => {
  const lines: string[] = [];
  const write = (line: string) => { lines.push(line); };
  const code = await runMemoryCommand(argv, { stateDir: h.stateDir, clock: h.clock, openTty: accepting, out: write, err: write, ...deps });
  return { code, text: lines.join('\n') };
};
const enrol = (...more: string[]) => ['enrol', '--workspace', h.root, '--cli', CLIS.join(','), ...more];

describe('memory commands', () => {
  it('should give access and keep turns for 365 days, and share no text, by default', async () => {
    expect((await run(enrol())).code).toBe(0);
    const workspace = readEnrolment(h.stateDir).workspaces[0]!;
    expect(workspace).toMatchObject({ retentionDays: 365, clients: CLIS.map((cli) => ({ cli, expiresAt: '2027-12-22T14:00:00.000Z' })) });
    expect(workspace.content).toBeUndefined();
    expect((await run(enrol('--days', '90', '--retention-days', '30', '--share-text'))).code).toBe(0);
    expect(readEnrolment(h.stateDir).workspaces[0]).toMatchObject({ retentionDays: 30, clients: CLIS.map((cli) => ({ cli, expiresAt: '2027-03-22T14:00:00.000Z' })),
      content: { readers: [{ cli: 'agy', provider: 'google' }, { cli: 'claude' }, { cli: 'codex' }, { cli: 'muse' }, { cli: 'vibe' }] } });
    // A later CLI joins by its own enrolment; the others keep their access.
    expect((await run(['enrol', '--workspace', h.root, '--cli', 'opencode=mistral', '--share-text'])).code).toBe(0);
    const grown = readEnrolment(h.stateDir).workspaces[0]!;
    expect(grown.clients.map(({ cli }) => cli)).toEqual([...CLIS, 'opencode']);
    expect(grown.content?.readers).toHaveLength(6);
    expect(grown.content?.readers).toContainEqual(expect.objectContaining({ cli: 'opencode', provider: 'mistral' }));
  });

  it('should fail and write nothing on a refusal or on wrong arguments, without repeating them', async () => {
    expect(await run(enrol(), { openTty: () => fakeTty(() => 'NOPE99').tty })).toEqual({ code: 1, text: 'Refused: code-mismatch. Nothing was written.' });
    for (const argv of [[], ['serve'], ['constructor'], ['enrol'], enrol('--days', '9x'), enrol('--token', 'smuggled'), ['revoke'], ['status', 'smuggled'],
      ['enrol', '--workspace', h.root, '--cli', 'a=b=c']]) {
      const { code, text } = await run(argv);
      expect(code, argv.join(' ')).toBe(2);
      expect(text).toBe('Usage: enrol | status | doctor | disable | revoke');
    }
    expect(h.files()).toEqual([]);
  });

  it('should never print a token, whatever the command', async () => {
    const printed = [await run(enrol('--share-text'))];
    const tokens = CLIS.map((cli) => h.token(cli));
    const host = await h.host();
    const callService: MemoryCliDeps['callService'] = (request) => host.handle(request);
    for (const argv of [['status'], ['doctor'], ['revoke', '--cli', 'agy'], ['disable'], ['status']]) printed.push(await run(argv, { callService }));
    expect(printed.map(({ code }) => code)).toEqual([0, 0, 0, 0, 0, 0]);
    const text = printed.map((entry) => entry.text).join('\n');
    for (const token of tokens) expect(text).not.toContain(token);
    expect(text).toContain('claude: active, 0 recorded since the start, receives text');
    expect(text).toContain('agy: revoked');
    expect(text).toContain('recording off');
  }, 60_000);

  it('should say that the service does not answer instead of inventing a position', async () => {
    await h.enrol();
    const callService = async () => { throw new Error('ECONNREFUSED'); };
    expect(await run(['status'], { callService })).toMatchObject({ code: 1, text: expect.stringMatching(/not reached[\s\S]*recording on, position unknown/) });
    expect(await run(['doctor'], { callService })).toMatchObject({ code: 1, text: expect.stringContaining('fail  service: not reached') });
  });

  it('should warn 14 days before a mandate ends, then fail', async () => {
    await h.enrol();
    const callService = async () => ({ pid: 1, startedAt: '', workspaces: [] });
    const doctor = () => run(['doctor'], { callService });
    const start = h.time.now.getTime();
    h.time.now = new Date(start + 351 * DAY);
    expect(await doctor()).toMatchObject({ code: 0, text: expect.stringMatching(/ok {4}\S+ claude: mandate ends in 14 days/) });
    h.time.now = new Date(start + 351 * DAY + 1);
    expect(await doctor()).toMatchObject({ code: 0, text: expect.stringMatching(/warn {2}\S+ claude: mandate ends in 13 days/) });
    h.time.now = new Date(start + 365 * DAY);
    expect(await doctor()).toMatchObject({ code: 1, text: expect.stringMatching(/fail {2}\S+ claude: mandate expired/) });
  });

  it('should report a file that is not private by its rule, without its path', async () => {
    const workspaceId = await h.enrol();
    chmodSync(memoryStatePaths(h.stateDir).tokenFile(workspaceId, 'vibe'), 0o644);
    const { code, text } = await run(['doctor']);
    expect(code).toBe(1);
    expect(text).toContain('vibe: not private (wrong-mode)');
    expect(text).not.toContain(h.home);
    chmodSync(h.stateDir, 0o755);
    expect(await run(['disable'])).toEqual({ code: 1, text: 'Failed: memory-state-unsafe' });
  });

  it('should open the controlling terminal by default, and refuse where there is none', async () => {
    // The test container has no terminal: standard input must not stand in for it.
    const { code, text } = await run(enrol(), { openTty: undefined });
    expect({ code, text }).toEqual({ code: 1, text: 'Refused: no-terminal. Nothing was written.' });
    expect(h.files()).toEqual([]);
  });

  it('should say that the memory is opening, restarting or failing while its process cannot answer', async () => {
    await h.enrol();
    const callService = async () => { throw new Error('timeout'); };
    const states = { starting: 'Memory: opening. Messages sent now are kept and written once it is open.',
      restarting: 'Memory: restarting by itself. A message sent before it is open again may not be kept.',
      degraded: 'Memory: failing, and tried again by itself. A message sent now may not be kept.' };
    for (const command of ['status', 'doctor']) {
      for (const [state, line] of Object.entries(states)) {
        const { code, text } = await run([command], { callService, moduleState: async () => state });
        expect(code, command).toBe(1);
        expect(text).toContain(line);
        expect(text).not.toContain('not reached');
      }
      for (const moduleState of [async () => 'constructor', async () => 'off', async () => undefined, async () => { throw new Error('no control socket'); }]) {
        const stopped = await run([command], { callService, moduleState });
        expect(stopped).toMatchObject({ code: 1, text: expect.stringContaining('not reached') });
        expect(stopped.text).not.toContain('Memory:');
      }
    }
  });
});
