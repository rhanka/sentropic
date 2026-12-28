import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDirectAccounts, deriveKeyringMasterKey, EncryptedFileKeyring } from '../../src/node/index.js';
import { run } from '../../src/node/cli/enroll-cli.js';
import { EXIT_CODES } from '../../src/node/cli/enroll-args.js';
import { allOutput, captureWriters, KEY_ENV, PASSPHRASE, tempDir } from './enroll-cli-testkit.js';

const provider = 'claude-code';
const clientId = 'test-registered-app';
const ownerScope = 'tenant:one';
const env = { [KEY_ENV]: PASSPHRASE, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: clientId };
const masterKey = deriveKeyringMasterKey(PASSPHRASE);
const flags = (dir: string) => ['--provider', provider, '--owner-scope', ownerScope, '--keyring-dir', dir, '--keyring-key-env', KEY_ENV];
const grant = { access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600, scope: 'user:inference' };
const reply = { type: 'message', id: 'msg_private', role: 'assistant', content: [{ type: 'text', text: 'private' }],
  usage: { input_tokens: 6, output_tokens: 1 }, stop_reason: 'end_turn' };
const callback = (url: string) => 'private-code#' + new URL(url).searchParams.get('state');
const fakeTTY = (line: () => string) => {
  const stream = Object.assign(new EventEmitter(), {
    isTTY: true, pause: vi.fn(), async *[Symbol.asyncIterator]() { yield ''; },
    setRawMode: vi.fn((on: boolean) => {
      if (on) queueMicrotask(() => stream.emit('data', Buffer.from(line() + '\r')));
    }),
  });
  return stream;
};

describe('direct Claude PKCE', () => {
  it('masks the manual code, stores an encrypted grant and probes the same account after restart', async () => {
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    const writers = captureWriters();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json(reply));
    const stdin = fakeTTY(() => callback(JSON.parse(writers.outLines[0]).authorizationUrl));
    const deps = { env, writers, fetchFn, stdin };
    expect(await run(['enroll', ...flags(dir)], deps)).toBe(EXIT_CODES.ok);
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    const { accountId } = JSON.parse(writers.outLines[1]);
    const auth = new URL(JSON.parse(writers.outLines[0]).authorizationUrl);
    expect(auth.searchParams.get('client_id')).toBe(clientId);
    expect(auth.searchParams.get('scope')).toBe('user:inference');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({
      code: 'private-code', code_verifier: expect.any(String), client_id: clientId, grant_type: 'authorization_code',
    });
    for (const file of await readdir(dir)) expect(await readFile(join(dir, file), 'utf8')).not.toContain('private');
    expect(await run(['list', ...flags(dir)], deps)).toBe(EXIT_CODES.ok);
    expect(JSON.parse(writers.outLines[2])).toEqual({ accountId });
    expect(await run(['probe', ...flags(dir), '--account', accountId], deps)).toBe(EXIT_CODES.ok);
    expect(JSON.parse(writers.outLines[3])).toMatchObject({ status: 'ok', modelId: 'claude-sonnet-5',
      usage: { totalTokens: 7 } });
    expect(allOutput(writers)).not.toContain('private');
    expect(fetchFn.mock.calls[1][0]).toBe('https://api.anthropic.com/v1/messages');
    expect(new Headers(fetchFn.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer private-access');
  });
});
