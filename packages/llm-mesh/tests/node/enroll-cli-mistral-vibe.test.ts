import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import { createDirectAccounts, deriveKeyringMasterKey, EncryptedFileKeyring } from '../../src/node/index.js';
import { run } from '../../src/node/cli/enroll-cli.js';
import { EXIT_CODES } from '../../src/node/cli/enroll-args.js';
import { allOutput, captureWriters, KEY_ENV, PASSPHRASE, tempDir } from './enroll-cli-testkit.js';

const url = 'https://console.mistral.ai/api/vibe/sign-in';
const start = { process_id: 'test', sign_in_url: url + '/consent', poll_url: url + '/poll' };
const reply = { id: 'msg', choices: [{ message: { content: 'private reply' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
const ownerScope = 'tenant:vibe';
const masterKey = deriveKeyringMasterKey(PASSPHRASE);
const request = { model: 'mistral:mistral-small-2603', messages: [{ role: 'user', content: 'prompt' }] } as const;
const flagsFor = (dir: string) => ['--provider', 'mistral-vibe', '--owner-scope', ownerScope, '--keyring-dir', dir, '--keyring-key-env', KEY_ENV];

it('binds Vibe browser PKCE to the owner and serves the same account over direct HTTP after restart', async () => {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(start))
    .mockResolvedValueOnce(Response.json({ status: 'pending' }))
    .mockResolvedValueOnce(Response.json({ status: 'completed', exchange_token: 'private-exchange' }))
    .mockResolvedValueOnce(Response.json({ api_key: 'private-key' }))
    .mockResolvedValueOnce(Response.json(reply)).mockResolvedValueOnce(Response.json(reply))
    .mockResolvedValueOnce(new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hi' },
      finish_reason: 'stop' }], usage: reply.usage }) + '\n\ndata: [DONE]\n\n'));
  const writers = captureWriters();
  const flags = flagsFor(dir);
  const deps = { fetchFn, writers, env: { [KEY_ENV]: PASSPHRASE, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: 'other-client' } };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const enrolled = run(['enroll', ...flags], deps);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await enrolled).toBe(EXIT_CODES.ok);
  } finally { vi.useRealTimers(); }
  expect(JSON.parse(writers.outLines[0]).authorizationUrl).toBe(url + '/consent');
  const { accountId } = JSON.parse(writers.outLines[1]);
  expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({ code_challenge_method: 'S256' });
  const exchange = JSON.parse(String(fetchFn.mock.calls[3][1]?.body));
  expect(exchange).toMatchObject({
    exchange_token: 'private-exchange', code_verifier: expect.any(String),
  });
  const files = await readdir(dir);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const raw = await readFile(join(dir, file), 'utf8');
    expect(raw).not.toContain('private');
    expect(raw).not.toContain(exchange.code_verifier);
  }
  expect(await run(['list', ...flags.map(x => x === ownerScope ? 'other' : x)], deps)).toBe(EXIT_CODES.ok);
  expect(writers.outLines).toHaveLength(2);
  expect(await run(['list', ...flags], deps)).toBe(EXIT_CODES.ok);
  expect(JSON.parse(writers.outLines[2])).toEqual({ accountId });
  const probe = ['probe', ...flags, '--account', accountId];
  expect(await run(probe.map(x => x === 'mistral-vibe' ? 'claude-code' : x), deps)).toBe(EXIT_CODES.accountNotFound);
  expect(await run(probe.map(x => x === ownerScope ? 'other' : x), deps)).toBe(EXIT_CODES.accountNotFound);
  expect(await run(probe, deps)).toBe(EXIT_CODES.ok);
  expect(JSON.parse(writers.outLines[3])).toMatchObject({ status: 'ok', modelId: 'mistral-small-2603', usage: { totalTokens: 5 } });
  expect(allOutput(writers)).not.toContain('private');
  const accounts = createDirectAccounts({ provider: 'mistral-vibe', ownerScope, keyringDir: dir, masterKey, fetch: fetchFn });
  expect((await accounts.mesh(accountId).generate(request)).text).toBe('private reply');
  const events = await Array.fromAsync(await accounts.mesh(accountId).stream(request));
  expect(events).toMatchObject([{ type: 'content_delta', data: { delta: 'Hi' } },
    { type: 'done', data: { finishReason: 'stop', usage: { totalTokens: 5 } } }]);
  expect(JSON.parse(String(fetchFn.mock.calls.at(-1)![1]?.body)).stream).toBe(true);
  expect(fetchFn.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    url, url + '/poll', url + '/poll', url + '/test/exchange', ...Array(3).fill('https://api.mistral.ai/v1/chat/completions'),
  ]);
  for (const [, init] of fetchFn.mock.calls) {
    expect(new Headers(init?.headers).get('user-agent')).toBe('@sentropic/llm-mesh');
    expect(init?.redirect).toBe('error');
  }
  expect(new Headers(fetchFn.mock.calls[4][1]?.headers).get('authorization')).toBe('Bearer private-key');

  const ring = new EncryptedFileKeyring(dir, masterKey);
  const key = 'sentropic-llm-mesh:' + accountId + ':public';
  const record = JSON.parse((await ring.getSecret(key))!);
  record.account.metadata = { seatExternalAuthority: { seatRef: 'external' } };
  await ring.setSecret(key, JSON.stringify(record));
  expect(await run(['list', ...flags], deps)).toBe(EXIT_CODES.ok);
  expect(writers.outLines).toHaveLength(4);
  await expect(accounts.mesh(accountId).generate(request)).rejects.toThrow(/unavailable/);
});

it.each(['denied', 'expired'])('does not exchange or save credentials after Vibe consent is %s', async status => {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  const writers = captureWriters();
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(start))
    .mockResolvedValueOnce(Response.json({ status, message: 'private' }));
  expect(await run(['enroll', ...flagsFor(dir)], { env: { [KEY_ENV]: PASSPHRASE }, fetchFn, writers }))
    .toBe(EXIT_CODES.enrollmentFailed);
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(allOutput(writers)).not.toContain('private');
  expect(await readdir(dir)).toEqual([]);
});

it('marks a revoked Vibe key after a streaming 401 and refuses further requests after restart', async () => {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(start))
    .mockResolvedValueOnce(Response.json({ status: 'completed', exchange_token: 'private' }))
    .mockResolvedValueOnce(Response.json({ api_key: 'private-key' }))
    .mockResolvedValueOnce(new Response('private', { status: 401 }));
  const opts = { provider: 'mistral-vibe', ownerScope: ' ' + ownerScope + ' ', keyringDir: dir, masterKey, fetch: fetchFn } as const;
  const accounts = createDirectAccounts(opts);
  const { accountId } = await accounts.enroll(async () => {});
  await expect(Array.fromAsync(await accounts.mesh(accountId).stream(request))).rejects.toMatchObject({ status: 401 });
  const writers = captureWriters();
  expect(await run(['list', ...flagsFor(dir)], { env: { [KEY_ENV]: PASSPHRASE }, writers })).toBe(EXIT_CODES.ok);
  expect(JSON.parse(writers.outLines[0])).toEqual({ accountId, status: 'reauth_required' });
  await expect(createDirectAccounts(opts).mesh(accountId).generate(request)).rejects.toThrow(/unavailable/);
  expect(fetchFn).toHaveBeenCalledTimes(4);
});

// Opt in with the trusted archive produced by make pack-llm-mesh. Run the README verbatim.
const archive = process.env.LLM_MESH_TEST_ARCHIVE;
it.runIf(archive)('enrolls, lists and probes Vibe using the packed README and CLI', async () => {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  await copyFile(archive!, join(dir, basename(archive!)));
  const readme = execFileSync('tar', ['-xOzf', archive!, 'package/README.md'], { encoding: 'utf8' });
  const script = readme.split('### Try Vibe from the packed archive')[1]?.split('```sh\n')[1]?.split('```')[0];
  expect(script).toBeTruthy();
  const fake = join(dir, 'fake-vibe.mjs');
  await writeFile(fake, `
    globalThis.fetch = async (endpoint, init) => {
      if (!/^[a-f0-9]{64}$/.test(process.env.MESH_KEY) || process.argv.includes(process.env.MESH_KEY)) throw Error();
      if (endpoint === '${url}') return Response.json(${JSON.stringify(start)});
      if (endpoint === '${start.poll_url}') return Response.json({ status: 'completed', exchange_token: 'private' });
      if (endpoint === '${url}/test/exchange') return Response.json({ api_key: 'private-key' });
      if (endpoint === 'https://api.mistral.ai/v1/chat/completions'
        && init.headers.get('authorization') === 'Bearer private-key') return Response.json(${JSON.stringify(reply)});
      throw Error('Unexpected fake provider request');
    };
  `);
  const options = { cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_OPTIONS: '--import=' + fake } } as const;
  const files = await readdir(dir);
  const result = spawnSync('sh', ['-c', script!], options);
  expect(result.status).toBe(0);
  expect(result.stderr.trim()).toBe(start.sign_in_url);
  expect(result.stdout).not.toMatch(/private|[a-f0-9]{64}/);
  expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([
    { accountId: expect.stringMatching(/^acct_mistral_vibe_/) },
    expect.objectContaining({ status: 'ok', modelId: 'mistral-small-2603', usage: expect.objectContaining({ totalTokens: 5 }) }),
  ]);
  expect(await readdir(dir)).toEqual(files);

  // Run the packed setup in its own shell so $$ targets only that shell.
  const setup = script!.split('  tar -xzf')[0].replace(/^\s*\(/, '');
  for (const [signal, code] of [['INT', 130], ['TERM', 143]] as const) {
    const interrupted = spawnSync('sh', ['-c', setup + '\nkill -s ' + signal + ' "$$"\nexit 1'], options);
    expect(interrupted.status).toBe(code);
    expect(await readdir(dir)).toEqual(files);
  }
});
