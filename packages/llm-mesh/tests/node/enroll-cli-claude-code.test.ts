import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireClaudeConsole } from '../../src/node/claude-console-account.js';
import { createClaudeConsoleMesh, deriveKeyringMasterKey, EncryptedFileKeyring } from '../../src/node/index.js';
import { EXIT_CODES } from '../../src/node/cli/enroll-args.js';
import { run } from '../../src/node/cli/enroll-cli.js';
import { allOutput, captureWriters, KEY_ENV, PASSPHRASE, tempDir } from './enroll-cli-testkit.js';

const ownerScope = 'local:owner';
const workspaceId = 'wrkspc_Test';
const masterKey = deriveKeyringMasterKey(PASSPHRASE);
const env = { [KEY_ENV]: PASSPHRASE };
const fetchFn = vi.fn<typeof fetch>();
let dir: string;
let keyringDir: string;
let cleanup: () => Promise<void>;
const options = () => ({ keyringDir, masterKey, ownerScope, workspaceId, acceptWorkspaceBilling: true as const });
const flags = () => ['--provider', 'claude-console', '--keyring-dir', keyringDir, '--keyring-key-env', KEY_ENV,
  '--owner-scope', ownerScope, '--workspace-id', workspaceId];
const consent = '--accept-workspace-billing';
const configPath = (id: string) => join(keyringDir + '.ant', id, 'configs', id + '.json');

beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
  keyringDir = join(dir, 'keyring');
  fetchFn.mockReset();
  vi.stubEnv('PATH', dir);
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_PROFILE', 'ANTHROPIC_BASE_URL', 'HTTPS_PROXY', KEY_ENV]) {
    vi.stubEnv(key, 'ambient-secret');
  }
  // Run a local executable through the actual child boundary. No credential files.
  await writeFile(join(dir, 'ant'), [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const assert = require('node:assert/strict');",
    "assert(!Object.values(process.env).includes('ambient-secret'));",
    "const profile = process.argv.at(-1);",
    "assert.equal(process.env.ANTHROPIC_CONFIG_DIR, process.cwd());",
    "assert(process.cwd().endsWith('/' + profile));",
    "console.error('private-stderr');",
    "const args = process.argv.slice(2, -1);",
    "if (args[1] === 'login') {",
    "  assert.deepEqual(args, ['auth','login','--workspace-id','wrkspc_Test','--profile']);",
    "  console.log('private-login');",
    "  fs.mkdirSync('configs');",
    "  fs.writeFileSync('configs/' + profile + '.json', JSON.stringify({authentication:{type:'user_oauth'},",
    "    workspace_id: args[3], organization_id: 'example-org'}));",
    "} else {",
    "  assert.deepEqual(args, ['auth','print-credentials','--access-token','--profile']);",
    "  const n = fs.existsSync('renewed') ? 2 : 1;",
    "  fs.writeFileSync('renewed', String(n));",
    "  console.log('test-bearer' + n);",
    "}",
  ].join('\n'), { mode: 0o700 });
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanup(); });

async function enroll() {
  const writers = captureWriters();
  expect(await run(['enroll', ...flags(), consent], { fetchFn, writers, env })).toBe(EXIT_CODES.ok);
  expect(writers.outLines).toHaveLength(1);
  expect(allOutput(writers)).not.toMatch(/private-|ambient-|test-bearer/);
  const { accountId } = JSON.parse(writers.outLines[0]);
  expect(accountId).toMatch(/^acct_claude_console_[a-f0-9]{32}$/);
  return accountId as string;
}

describe('Claude Console browser login', () => {
  it('persists only the encrypted binding and discovers the id after restart', async () => {
    const id = await enroll();
    const ring = new EncryptedFileKeyring(keyringDir, masterKey);
    const prefix = 'sentropic-llm-mesh:' + id;
    expect(await ring.getSecret(prefix + ':envelope')).toBeNull();
    const record = JSON.parse((await ring.getSecret(prefix + ':public'))!);
    expect(record.account.metadata.workspaceId).toBe(workspaceId);
    for (const file of await readdir(keyringDir)) {
      expect(await readFile(join(keyringDir, file), 'utf8')).not.toMatch(/local:owner|wrkspc_|test-bearer/);
    }
    const writers = captureWriters();
    expect(await run(['list', ...flags()], { env, writers })).toBe(0);
    expect(await run(['list', ...flags().slice(2, 6)], { env, writers })).toBe(0);
    expect(await run(['list', ...flags().map(x => x === ownerScope ? 'other' : x)], { env, writers })).toBe(0);
    expect(writers.outLines).toEqual([JSON.stringify({ accountId: id })]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('requires explicit workspace billing, owner and key before login', async () => {
    for (const argv of [flags(), [...flags(), consent, '--credential-stdin'], [...flags(), consent, 'false'],
      [...flags().slice(0, -2), consent], [...flags().slice(0, -4), consent]]) {
      expect(await run(['enroll', ...argv], { env, writers: captureWriters() })).toBe(EXIT_CODES.usage);
    }
    expect(await run(['enroll', ...flags(), consent], { env: {}, writers: captureWriters() })).toBe(EXIT_CODES.keyringKey);
    expect(await readdir(dir)).toEqual(['ant']);
  });

  it('fails before renewal when the public profile changes', async () => {
    const id = await enroll();
    const path = configPath(id);
    const config = JSON.parse(await readFile(path, 'utf8'));
    for (const mutation of [{ organization_id: 'other' }, { workspace_id: 'wrkspc_New' },
      { base_url: 'https://other.invalid' }, { authentication: { type: 'oidc_federation' } }]) {
      await writeFile(path, JSON.stringify({ ...config, ...mutation }));
      await expect(acquireClaudeConsole(options(), id)).rejects.toMatchObject({ reason: 'binding' });
    }
    expect(await readdir(join(keyringDir + '.ant', id))).toEqual(['configs']);
  });
});

const probe = (id: string) => ['probe', ...flags(), consent, '--account', id];
const reply = {
  type: 'message', role: 'assistant', model: 'claude-sonnet-5', id: 'msg_private',
  content: [{ type: 'text', text: 'private response' }], stop_reason: 'end_turn',
  usage: { input_tokens: 7, output_tokens: 1, unknown: 'private' },
};

describe('pinned Claude Console probe and SDK', () => {
  it('reopens the encrypted account and requests fresh access for every direct call', async () => {
    const id = await enroll();
    fetchFn.mockResolvedValueOnce(Response.json(reply));
    const writers = captureWriters();
    expect(await run(probe(id), { fetchFn, writers, env })).toBe(EXIT_CODES.ok);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages');
    expect(fetchFn.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer test-bearer1' });
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({
      model: 'claude-sonnet-5', max_tokens: 16, stream: false,
    });
    expect(JSON.parse(writers.outLines[0])).toEqual({
      status: 'ok', modelId: 'claude-sonnet-5', effort: 'low', latencyMs: expect.any(Number),
      finishReason: 'stop', usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8 },
    });
    expect(allOutput(writers)).not.toMatch(/private|test-bearer|ambient|local:owner/);
    const sdk = createClaudeConsoleMesh({ ...options(), accountId: id, fetch: fetchFn });
    const frames = [
      { type: 'message_start', message: { ...reply, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: reply.content[0] },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    fetchFn.mockResolvedValueOnce(new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
    const events = [];
    for await (const event of await sdk.stream({
      model: 'anthropic:claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }],
    })) events.push(event);
    expect(events).toMatchObject([{ type: 'content_delta', data: { delta: 'private response' } },
      { type: 'done', data: { usage: { totalTokens: 9 } } }]);
    expect(fetchFn.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer test-bearer2' });
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).stream).toBe(true);
    await expect(sdk.generate({ model: 'anthropic:claude-sonnet-5', messages: [],
      auth: { type: 'direct-token', token: 'key' } })).rejects.toThrow(/override/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('rejects foreign, removed and mismatched accounts before calling ant or Messages', async () => {
    const id = await enroll();
    const writers = captureWriters();
    for (const argv of [probe('acct_claude_foreign'), probe(id).map(x => x === ownerScope ? 'other' : x),
      probe(id).map(x => x === workspaceId ? 'wrkspc_Other' : x)]) {
      expect(await run(argv, { fetchFn, writers, env })).toBe(EXIT_CODES.accountNotFound);
    }
    const ring = new EncryptedFileKeyring(keyringDir, masterKey);
    const key = 'sentropic-llm-mesh:' + id;
    const raw = (await ring.getSecret(key + ':public'))!;
    await ring.setSecret(key + ':public', JSON.stringify({ ...JSON.parse(raw), providerId: 'muse' }));
    expect(await run(probe(id), { fetchFn, writers, env })).toBe(EXIT_CODES.accountNotFound);
    await ring.setSecret(key + ':public', raw);
    await ring.setSecret(key + ':removed', '{}');
    expect(await run(probe(id), { fetchFn, writers, env })).toBe(EXIT_CODES.accountNotFound);
    expect(await readdir(join(keyringDir + '.ant', id))).toEqual(['configs']);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reports missing ant and revoked access without disclosing output or retrying', async () => {
    const id = await enroll();
    const writers = captureWriters();
    fetchFn.mockResolvedValueOnce(new Response('private', { status: 401 }));
    expect(await run(probe(id), { fetchFn, writers, env })).toBe(EXIT_CODES.probeFailed);
    expect(allOutput(writers)).toContain('401');
    vi.stubEnv('PATH', join(dir, 'no-cli'));
    expect(await run(probe(id), { fetchFn, writers, env })).toBe(EXIT_CODES.probeFailed);
    expect(allOutput(writers)).toContain('Install the official Anthropic CLI');
    expect(allOutput(writers)).not.toMatch(/private|test-bearer|ambient/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
