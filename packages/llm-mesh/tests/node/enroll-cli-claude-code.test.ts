import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireClaudeConsole } from '../../src/node/claude-console-account.js';
import { deriveKeyringMasterKey, EncryptedFileKeyring } from '../../src/node/index.js';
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
