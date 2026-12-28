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

  it('rejects invalid or cancelled input, native client ids and grants missing inference', async () => {
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    const fetchFn = vi.fn<typeof fetch>();
    for (const id of ['', '9d1c250a-e61b-44d9-88ed-5944d1962f5e']) {
      const writers = captureWriters();
      expect(await run(['enroll', ...flags(dir)], {
        writers, fetchFn, env: { ...env, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: id },
      })).toBe(EXIT_CODES.usage);
      expect(writers.outLines).toEqual([]);
    }
    for (const code of ['private-code#wrong', 'private-code', '\u0003']) {
      const writers = captureWriters();
      const stdin = fakeTTY(() => code);
      expect(await run(['enroll', ...flags(dir)], { env, writers, fetchFn, stdin })).toBe(EXIT_CODES.enrollmentFailed);
      expect(allOutput(writers)).not.toContain('private');
      expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    }
    expect(fetchFn).not.toHaveBeenCalled();
    fetchFn.mockResolvedValueOnce(Response.json({ ...grant, scope: 'openid' }));
    const accounts = createDirectAccounts({ provider, clientId, keyringDir: dir, ownerScope, masterKey, fetch: fetchFn });
    await expect(accounts.enroll(async ({ url }) => callback(url))).rejects.toThrow(/enrollment failed/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('renews only a matching expired grant and never retries a rejected prompt', async () => {
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant));
    const opts = { provider, clientId, keyringDir: dir, ownerScope, masterKey, fetch: fetchFn } as const;
    const { accountId } = await createDirectAccounts(opts).enroll(async ({ url }) => callback(url));
    const ring = new EncryptedFileKeyring(dir, masterKey);
    const key = 'sentropic-llm-mesh:' + accountId + ':envelope';
    const stored = JSON.parse((await ring.getSecret(key))!);
    await ring.setSecret(key, JSON.stringify({ ...stored, expiresAt: '2001-01-01T00:00:00Z' }));
    const request = { model: 'anthropic:claude-sonnet-5', messages: [{ role: 'user', content: 'test' }] } as const;
    for (const invalid of [{ ownerScope: 'other' }, { clientId: 'other-app' }]) {
      await expect(createDirectAccounts({ ...opts, ...invalid }).mesh(accountId).generate(request)).rejects.toThrow(/unavailable/);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockResolvedValueOnce(Response.json({ ...grant, access_token: 'renewed', refresh_token: 'rotated' }))
      .mockResolvedValueOnce(new Response('private', { status: 403 }));
    const writers = captureWriters();
    expect(await run(['probe', ...flags(dir), '--account', accountId], { env, writers, fetchFn })).toBe(EXIT_CODES.probeFailed);
    expect(allOutput(writers)).toContain('403');
    expect(allOutput(writers)).not.toMatch(/private|renewed|rotated/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body))).toMatchObject({
      grant_type: 'refresh_token', client_id: clientId, refresh_token: grant.refresh_token,
    });
    expect(new Headers(fetchFn.mock.calls[2][1]?.headers).get('authorization')).toBe('Bearer renewed');
    expect(JSON.parse((await ring.getSecret(key))!).refreshToken).toBe('rotated');
  });
});
