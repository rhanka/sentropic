import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ACCOUNT_INDEX_KEY, ownerClaimJson } from './cli/cloud-code-record.js';
import { ClaudeConsoleError, runAnt, type AntProfile } from './claude-console-ant.js';
import { EncryptedFileKeyring } from './keyring/encrypted-file-keyring.js';

export interface ClaudeConsoleOptions {
  keyringDir: string;
  masterKey: Uint8Array;
  ownerScope: string;
  workspaceId: string;
  acceptWorkspaceBilling: true;
}

const bindingError = () => new ClaudeConsoleError('binding');
const accountContext = (options: ClaudeConsoleOptions, accountId: string) => {
  const { ownerScope, workspaceId, keyringDir, masterKey } = options;
  if (!keyringDir?.trim() || !ownerScope?.trim() || !/^wrkspc_[a-zA-Z0-9]+$/.test(workspaceId)
    || !/^acct_claude_console_[a-f0-9]{32}$/.test(accountId)
    || options.acceptWorkspaceBilling !== true || masterKey?.length !== 32) throw bindingError();
  // The encrypted keyring holds a binding only. The separate private
  // directory belongs to ant and must never be backed up as keyring data.
  const root = resolve(keyringDir);
  const directory = join(root + '.ant', accountId);
  return { ring: new EncryptedFileKeyring(root, Buffer.from(masterKey)),
    ant: { directory, profile: accountId, workspaceId },
    prefix: 'sentropic-llm-mesh:' + accountId, owner: ownerClaimJson(accountId, ownerScope) };
};

async function privateDirectory(path: string) {
  const dir = await lstat(path);
  if (!dir.isDirectory() || (dir.mode & 0o777) !== 0o700
    || (process.getuid && dir.uid !== process.getuid())) throw bindingError();
}

/** Read only the documented non-secret configs file. Never inspect credentials. */
async function profileDigest({ directory, profile, workspaceId }: AntProfile) {
  await privateDirectory(directory);
  const configs = join(directory, 'configs');
  const path = join(configs, profile + '.json');
  if (!(await lstat(configs)).isDirectory()) throw bindingError();
  const file = await lstat(path);
  if (!file.isFile() || file.size > 16_384) throw bindingError();
  const raw = await readFile(path, 'utf8');
  const config = JSON.parse(raw);
  if (config?.authentication?.type !== 'user_oauth' || config.workspace_id !== workspaceId
    || typeof config.organization_id !== 'string' || !config.organization_id.trim()
    || (config.base_url !== undefined && config.base_url !== 'https://api.anthropic.com')
    || config.console_url !== undefined) throw bindingError();
  return createHash('sha256').update(raw).digest('hex');
}

export async function enrollClaudeConsole(options: ClaudeConsoleOptions, signal?: AbortSignal) {
  const accountId = 'acct_claude_console_' + randomBytes(16).toString('hex');
  const { ring, ant, prefix, owner } = accountContext(options, accountId);
  let created = false;
  try {
    const before = await ring.getSecret(ACCOUNT_INDEX_KEY);
    const ids: unknown = JSON.parse(before ?? '[]');
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new ClaudeConsoleError('store');
    const root = resolve(options.keyringDir) + '.ant';
    await mkdir(root, { recursive: true, mode: 0o700 });
    await privateDirectory(root);
    await mkdir(ant.directory, { mode: 0o700 });
    created = true;
    await runAnt('login', ant, signal);
    const digest = await profileDigest(ant);
    const now = new Date().toISOString();
    const record = {
      accountId, providerId: 'claude-console', status: 'active', createdAt: now, updatedAt: now,
      account: {
        accountId, ownerScopeRef: options.ownerScope, targetProviderId: 'anthropic',
        transportProviderId: 'claude-console', status: 'active',
        metadata: { workspaceId: ant.workspaceId, profileDigest: digest },
      },
    };
    if (!await ring.compareAndSetSecrets([
      { key: prefix + ':owner', secret: owner, expected: null },
      { key: prefix + ':public', secret: JSON.stringify(record), expected: null },
      { key: ACCOUNT_INDEX_KEY, secret: JSON.stringify([...ids, accountId]), expected: before },
    ], [{ key: prefix + ':removed', expected: null }])) throw new ClaudeConsoleError('store');
    return { accountId, providerId: record.providerId };
  } catch (error) {
    if (created) await rm(ant.directory, { recursive: true, force: true }).catch(() => {});
    if (error instanceof ClaudeConsoleError || signal?.aborted) throw error;
    throw new ClaudeConsoleError('store');
  }
}

/** Revalidate both the durable owner and the ant profile before each renewal. */
export async function acquireClaudeConsole(options: ClaudeConsoleOptions, accountId: string, signal?: AbortSignal) {
  const { ring, ant, prefix, owner } = accountContext(options, accountId);
  try {
    const validate = async () => {
      const record = JSON.parse(await ring.getSecret(prefix + ':public') ?? 'null');
      const account = record?.account;
      if (record?.providerId !== 'claude-console' || record.accountId !== accountId || record.status !== 'active'
        || account?.accountId !== accountId || account.ownerScopeRef !== options.ownerScope || account.status !== 'active'
        || account.targetProviderId !== 'anthropic' || account.transportProviderId !== 'claude-console'
        || account.metadata?.workspaceId !== ant.workspaceId || await ring.getSecret(prefix + ':owner') !== owner
        || await ring.getSecret(prefix + ':removed') !== null) throw bindingError();
      await privateDirectory(resolve(options.keyringDir) + '.ant');
      if (await profileDigest(ant) !== account.metadata.profileDigest) throw bindingError();
    };
    await validate();
    const accessToken = await runAnt('renew', ant, signal);
    await validate();
    return { type: 'account-transport', provider: 'claude-console', accountId, accessToken } as const;
  } catch (error) {
    if (error instanceof ClaudeConsoleError || signal?.aborted) throw error;
    throw bindingError();
  }
}
