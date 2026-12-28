import { it, expect, onTestFinished, vi } from 'vitest';
import { createDirectAccounts, deriveKeyringMasterKey } from '../../src/node/index.js';
import { run } from '../../src/node/cli/enroll-cli.js';
import { EXIT_CODES } from '../../src/node/cli/enroll-args.js';
import { allOutput, captureWriters, KEY_ENV, PASSPHRASE, tempDir } from './enroll-cli-testkit.js';

it('binds Vibe browser PKCE to the owner and serves the same account over direct HTTP after restart', async () => {
  const { dir, cleanup } = await tempDir();
  onTestFinished(cleanup);
  const url = 'https://console.mistral.ai/api/vibe/sign-in';
  const reply = { id: 'msg', choices: [{ message: { content: 'private reply' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ process_id: 'test', sign_in_url: url + '/consent', poll_url: url + '/poll' }))
    .mockResolvedValueOnce(Response.json({ status: 'completed', exchange_token: 'private-exchange' }))
    .mockResolvedValueOnce(Response.json({ api_key: 'private-key' }))
    .mockResolvedValueOnce(Response.json(reply)).mockResolvedValueOnce(Response.json(reply));
  const writers = captureWriters();
  const ownerScope = 'tenant:vibe';
  const flags = ['--provider', 'mistral-vibe', '--owner-scope', ownerScope, '--keyring-dir', dir, '--keyring-key-env', KEY_ENV];
  const deps = { fetchFn, writers, env: { [KEY_ENV]: PASSPHRASE, SENTROPIC_CLAUDE_OAUTH_CLIENT_ID: 'other-client' } };
  expect(await run(['enroll', ...flags], deps)).toBe(EXIT_CODES.ok);
  expect(JSON.parse(writers.outLines[0]).authorizationUrl).toBe(url + '/consent');
  const { accountId } = JSON.parse(writers.outLines[1]);
  expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({ code_challenge_method: 'S256' });
  expect(JSON.parse(String(fetchFn.mock.calls[2][1]?.body))).toMatchObject({
    exchange_token: 'private-exchange', code_verifier: expect.any(String),
  });
  const probe = ['probe', ...flags, '--account', accountId];
  expect(await run(probe.map(x => x === 'mistral-vibe' ? 'claude-code' : x), deps)).toBe(EXIT_CODES.accountNotFound);
  expect(await run(probe.map(x => x === ownerScope ? 'other' : x), deps)).toBe(EXIT_CODES.accountNotFound);
  expect(await run(probe, deps)).toBe(EXIT_CODES.ok);
  expect(JSON.parse(writers.outLines[2])).toMatchObject({ status: 'ok', modelId: 'mistral-small-2603', usage: { totalTokens: 5 } });
  expect(allOutput(writers)).not.toContain('private');
  const accounts = createDirectAccounts({ provider: 'mistral-vibe', ownerScope, keyringDir: dir,
    masterKey: deriveKeyringMasterKey(PASSPHRASE), fetch: fetchFn });
  expect((await accounts.mesh(accountId).generate({ model: 'mistral:mistral-small-2603',
    messages: [{ role: 'user', content: 'prompt' }] })).text).toBe('private reply');
  expect(fetchFn.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    url, url + '/poll', url + '/test/exchange', ...Array(2).fill('https://api.mistral.ai/v1/chat/completions'),
  ]);
  for (const [, init] of fetchFn.mock.calls) {
    expect(new Headers(init?.headers).get('user-agent')).toBe('@sentropic/llm-mesh');
    expect(init?.redirect).toBe('error');
  }
  expect(new Headers(fetchFn.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer private-key');
});
