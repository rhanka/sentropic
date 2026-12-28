import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { InMemoryAccountTransportCoordinator } from '../../src/account-transports.js';
import { createDirectAccounts, deriveKeyringMasterKey, EncryptedFileKeyring } from '../../src/node/index.js';
import { LocalAccountTransportService } from '../../src/service/local-account-transport-service.js';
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
const reply = { type: 'message', id: 'msg_private', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'private' }],
  usage: { input_tokens: 6, output_tokens: 1 }, stop_reason: 'end_turn' };
const request = { model: 'anthropic:claude-sonnet-5', messages: [{ role: 'user', content: 'test' }] } as const;
const renewed = { ...grant, access_token: 'renewed', refresh_token: 'rotated' };
const callback = (url: string) => 'private-code#' + new URL(url).searchParams.get('state');

async function enrolledAccount(owner = ownerScope, now = Date.now()) {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  vi.useFakeTimers({ toFake: ['Date'], now });
  onTestFinished(() => { vi.useRealTimers(); });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant));
  const opts = { provider, clientId, keyringDir: dir, ownerScope: owner, masterKey, fetch: fetchFn } as const;
  const accounts = createDirectAccounts(opts);
  const { accountId } = await accounts.enroll(async ({ url }) => callback(url));
  const mesh = accounts.mesh(accountId);
  const expire = () => vi.setSystemTime(Date.now() + (grant.expires_in + 1) * 1000);
  return { fetchFn, opts, accountId, mesh, expire };
}

const fakeTTY = (line: () => string | string[]) => {
  const stream = Object.assign(new EventEmitter(), {
    isTTY: true, pause: vi.fn(), async *[Symbol.asyncIterator]() { yield ''; },
    setRawMode: vi.fn((on: boolean) => {
      if (on) queueMicrotask(() => {
        const input = line();
        if (typeof input === 'string') stream.emit('data', Buffer.from(input + '\r'));
        else for (const chunk of input) stream.emit('data', chunk);
      });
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

  it('accepts split bracketed paste and outer whitespace on an encoded TTY', async () => {
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    const writers = captureWriters();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant));
    const stdin = fakeTTY(() => ['\x1b[20', '0~ \t', callback(JSON.parse(writers.outLines[0]).authorizationUrl),
      ' \n\x1b[2', '01~\r']);
    expect(await run(['enroll', ...flags(dir)], { env, writers, fetchFn, stdin })).toBe(EXIT_CODES.ok);
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).code).toBe('private-code');
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(allOutput(writers)).not.toContain('private');
  });

  it('rejects invalid or cancelled input, native client ids and grants missing inference', async () => {
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    const fetchFn = vi.fn<typeof fetch>();
    for (const id of ['', '9d1c250a-e61b-44d9-88ed-5944d1962f5e']) {
      const writers = captureWriters();
      const deps = { writers, fetchFn, env: { ...env, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: id } };
      expect(await run(['enroll', ...flags(dir)], deps)).toBe(EXIT_CODES.usage);
      expect(await run(['list', ...flags(dir)], deps)).toBe(EXIT_CODES.usage);
      expect(writers.outLines).toEqual([]);
    }
    for (const code of ['private-code#wrong', 'private-code', '\u0003', '\x1b[2Kprivate-code#state']) {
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

  it('trims the owner and lists only browser grants for the selected Claude application', async () => {
    const { fetchFn, mesh, opts, accountId } = await enrolledAccount('  ' + ownerScope + '  ');
    fetchFn.mockResolvedValueOnce(Response.json(reply));
    await mesh.generate(request);
    const writers = captureWriters();
    const list = ['list', ...flags(opts.keyringDir)];
    expect(await run(list, { env: { ...env, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: 'other' }, writers })).toBe(EXIT_CODES.ok);
    expect(writers.outLines).toEqual([]);
    expect(await run(list, { env, writers })).toBe(EXIT_CODES.ok);
    expect(JSON.parse(writers.outLines[0])).toEqual({ accountId });
    const ring = new EncryptedFileKeyring(opts.keyringDir, masterKey);
    const key = 'sentropic-llm-mesh:' + accountId + ':public';
    const record = JSON.parse((await ring.getSecret(key))!);
    record.account.metadata.enrollmentMethod = 'import';
    await ring.setSecret(key, JSON.stringify(record));
    expect(await run(list, { env, writers })).toBe(EXIT_CODES.ok);
    expect(writers.outLines).toHaveLength(1);
  });

  it('shares one renewal when a second call arrives during the token request', async () => {
    const { fetchFn, mesh, opts, accountId, expire } = await enrolledAccount();
    expire();
    const started = Promise.withResolvers<void>();
    const renewal = Promise.withResolvers<Response>();
    fetchFn.mockImplementationOnce(() => { started.resolve(); return renewal.promise; })
      .mockImplementation(async () => Response.json(reply));
    const first = mesh.generate(request);
    await started.promise;
    // A different instance must still respect the durable no-replay fence.
    await expect(createDirectAccounts(opts).mesh(accountId).generate(request)).rejects.toThrow(/unavailable/);
    const joined = Promise.withResolvers<void>();
    const acquire = LocalAccountTransportService.prototype.acquireDirect;
    const spy = vi.spyOn(LocalAccountTransportService.prototype, 'acquireDirect')
      .mockImplementationOnce(function (this: LocalAccountTransportService, ...args) {
        const pending = acquire.apply(this, args);
        joined.resolve();
        return pending;
      });
    const calls = Promise.allSettled([first, mesh.generate(request)]);
    await joined.promise;
    spy.mockRestore();
    renewal.resolve(Response.json(renewed));
    expect(await calls).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    expect(fetchFn.mock.calls.slice(1).map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual([null, 'Bearer renewed', 'Bearer renewed']);
  });

  it('reloads a grant renewed by another instance sharing the encrypted keyring', async () => {
    const { fetchFn, mesh, opts, accountId, expire } = await enrolledAccount();
    fetchFn.mockResolvedValueOnce(Response.json(reply)).mockResolvedValueOnce(Response.json(renewed))
      .mockImplementation(async () => Response.json(reply));
    await mesh.generate(request);
    expire();
    await createDirectAccounts(opts).mesh(accountId).generate(request);
    await mesh.generate(request);
    expect(fetchFn.mock.calls.slice(1).map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer private-access', null, 'Bearer renewed', 'Bearer renewed']);
  });

  const archive = process.env.LLM_MESH_TEST_ARCHIVE;
  it.runIf(archive)('keeps an active request reserved across rotation by a separate packed CLI probe process', async () => {
    // Enroll one grant lifetime in the past so the child sees a naturally expired grant.
    const { opts, accountId, fetchFn, mesh } = await enrolledAccount(ownerScope, Date.now() - 3_601_000);
    const sent = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    fetchFn.mockImplementationOnce(() => { sent.resolve(); return response.promise; })
      .mockImplementation(async () => Response.json(reply));
    const remove = vi.spyOn(InMemoryAccountTransportCoordinator.prototype, 'removeAccount');
    onTestFinished(() => { remove.mockRestore(); });
    vi.setSystemTime(Date.now() + 3_599_000);
    const inUse = mesh.generate(request);
    await sent.promise;
    vi.setSystemTime(Date.now() + 2000);
    const { dir, cleanup } = await tempDir();
    onTestFinished(cleanup);
    execFileSync('tar', ['-xzf', archive!, '-C', dir]);
    const fake = join(dir, 'fake-claude.mjs');
    await writeFile(fake, `
      globalThis.fetch = async (endpoint, init) => {
        if (endpoint === 'https://platform.claude.com/v1/oauth/token'
          && JSON.parse(init.body).grant_type === 'refresh_token') return Response.json(${JSON.stringify(renewed)});
        if (endpoint === 'https://api.anthropic.com/v1/messages'
          && init.headers.get('authorization') === 'Bearer renewed') return Response.json(${JSON.stringify(reply)});
        throw Error('Unexpected fake provider request');
      };
    `);
    const probe = spawnSync(process.execPath, ['--import', fake, 'package/dist/node/cli/bin.js',
      'probe', ...flags(opts.keyringDir), '--account', accountId], { cwd: dir, env, encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toMatchObject({ status: 'ok' });
    await mesh.generate(request);
    response.resolve(new Response('private', { status: 401 }));
    await expect(inUse).rejects.toMatchObject({ status: 401 });
    expect(remove).not.toHaveBeenCalledWith(accountId);
    expect(fetchFn.mock.calls.slice(1).map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer private-access', 'Bearer renewed']);
  });

  it.each(['lost response', 'invalid_grant'])('requires reauthentication without replay after %s', async failure => {
    const { fetchFn, mesh, opts, accountId, expire } = await enrolledAccount();
    expire();
    if (failure === 'lost response') fetchFn.mockRejectedValueOnce(new DOMException('private', 'TimeoutError'));
    else fetchFn.mockResolvedValueOnce(Response.json({ error: failure, error_description: 'private' }, { status: 400 }));
    await expect(mesh.generate(request)).rejects.toThrow(/^Account unavailable for the selected owner, provider or application$/);
    for (const client of [mesh, createDirectAccounts(opts).mesh(accountId)]) {
      await expect(client.generate(request)).rejects.toThrow(/^Account unavailable for the selected owner, provider or application$/);
    }
    const ring = new EncryptedFileKeyring(opts.keyringDir, masterKey);
    const raw = await ring.getSecret('sentropic-llm-mesh:' + accountId + ':public');
    expect(JSON.parse(raw!)).toMatchObject({ status: 'reauth_required', account: { status: 'reauth_required' } });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).grant_type).toBe('refresh_token');
  });

  it.each(['renewable', 'revoked'])('checks a %s grant on the next call after a 401 at expiry', async state => {
    const { fetchFn, mesh, opts, accountId } = await enrolledAccount();
    const sent = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    fetchFn.mockImplementationOnce(() => { sent.resolve(); return response.promise; })
      .mockResolvedValueOnce(state === 'renewable' ? Response.json(renewed)
        : Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockImplementation(async () => Response.json(reply));
    const expiry = Date.now() + grant.expires_in * 1000;
    vi.setSystemTime(expiry - 200);
    const pending = mesh.generate(request);
    await sent.promise;
    vi.setSystemTime(expiry);
    response.resolve(new Response('private', { status: 401 }));
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const next = mesh.generate(request);
    if (state === 'renewable') await expect(next).resolves.toMatchObject({ text: 'private' });
    else await expect(next).rejects.toThrow(/unavailable/);
    expect(fetchFn.mock.calls.slice(2).map(([url]) => url)).toEqual([
      'https://platform.claude.com/v1/oauth/token',
      ...(state === 'renewable' ? ['https://api.anthropic.com/v1/messages'] : []),
    ]);
    expect(JSON.parse(String(fetchFn.mock.calls[2][1]?.body)).refresh_token).toBe(grant.refresh_token);
    const writers = captureWriters();
    expect(await run(['list', ...flags(opts.keyringDir)], { env, writers })).toBe(EXIT_CODES.ok);
    if (state === 'renewable') {
      expect(JSON.parse(writers.outLines[0])).toEqual({ accountId });
      expect(new Headers(fetchFn.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer renewed');
      return;
    }
    expect(JSON.parse(writers.outLines[0])).toEqual({ accountId, status: 'reauth_required' });
    for (const client of [mesh, createDirectAccounts(opts).mesh(accountId)]) {
      await expect(client.generate(request)).rejects.toThrow(/unavailable/);
    }
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('renews on the next call even if the local clock still considers the rejected token valid', async () => {
    const { fetchFn, mesh } = await enrolledAccount();
    fetchFn.mockResolvedValueOnce(new Response('private', { status: 401 }))
      .mockResolvedValueOnce(Response.json(renewed)).mockResolvedValueOnce(Response.json(reply));
    await expect(mesh.generate(request)).rejects.toMatchObject({ status: 401 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await mesh.generate(request);
    expect(JSON.parse(String(fetchFn.mock.calls[2][1]?.body)).grant_type).toBe('refresh_token');
    expect(new Headers(fetchFn.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer renewed');
  });

  it('ignores a late 401 for the token replaced by a successful renewal', async () => {
    const { fetchFn, mesh, opts, accountId, expire } = await enrolledAccount();
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    fetchFn.mockImplementationOnce(() => { started.resolve(); return delayed.promise; })
      .mockResolvedValueOnce(Response.json(renewed)).mockImplementation(async () => Response.json(reply));
    const old = mesh.generate(request);
    await started.promise;
    expire();
    await mesh.generate(request);
    delayed.resolve(new Response('private', { status: 401 }));
    await expect(old).rejects.toMatchObject({ status: 401 });
    await createDirectAccounts(opts).mesh(accountId).generate(request);
    expect(new Headers(fetchFn.mock.calls.at(-1)![1]?.headers).get('authorization')).toBe('Bearer renewed');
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
    for (const invalid of [{ ownerScope: 'other' }, { clientId: 'other-app' }]) {
      await expect(createDirectAccounts({ ...opts, ...invalid }).mesh(accountId).generate(request)).rejects.toThrow(/unavailable/);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockResolvedValueOnce(Response.json(renewed))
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
