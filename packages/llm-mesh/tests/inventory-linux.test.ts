import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/node/index.js';

// Simulate trusted ancestors above the fixture (shared CI workspaces can be writable).
const audit = vi.hoisted(() => ({
  ancestors: new Set<bigint>(), probes: [] as string[], opens: [] as number[], swap: () => {}, denied: '',
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const protect = (s?: fs.BigIntStats) => {
    if (s && audit.ancestors.has(s.ino)) Object.assign(s, { uid: 0n, size: 0n, ctimeNs: 0n, mode: s.mode & ~0o022n });
    else if (s && s.uid === 0n) Object.assign(s, { uid: 1000n });
    return s;
  };
  return {
    ...actual,
    lstatSync(path: string, options: { bigint: true }) {
      audit.probes.push(basename(path));
      return protect(actual.lstatSync(path, options));
    },
    fstatSync: (fd: number) => protect(actual.fstatSync(fd, { bigint: true })),
    openSync(path: string, flags: number) {
      if (audit.denied && basename(path) === audit.denied) {
        throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
      }
      audit.opens.push(flags);
      const fd = actual.openSync(path, flags);
      if (path.endsWith('.json')) audit.swap();
      return fd;
    },
  };
});

const ownerScopeRef = 'cli:example';
const dates = { createdAt: '2026-12-01T00:00:00.123Z', updatedAt: '2026-12-17T00:00:00.456Z' };
const key = randomBytes(32);
const providers = [...Array(3).fill('mistral-vibe'), ...Array(4).fill('claude-code'), 'codex', 'muse', 'cloud-code'];
let home: string, keyringDir: string;
const binding = () => ({ keyringDir, source: 1, ownerScopes: [ownerScopeRef],
  observedAt: Date.UTC(2026, 11, 18), required: false });
const read = () => api.readEnrollmentMetadataV1('local');
const file = (name: string) => createHash('sha256').update('sentropic-llm-mesh:' + name).digest('hex') + '.json';
function put(name: string, value: unknown, raw = JSON.stringify(value)) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('sentropic-llm-mesh:' + name));
  const data = Buffer.concat([cipher.update(raw), cipher.final()]).toString('base64');
  fs.writeFileSync(join(keyringDir, file(name)), JSON.stringify({
    v: 1, iv: iv.toString('base64'), data, tag: cipher.getAuthTag().toString('base64'),
  }), { mode: 0o600 });
}
function seed(list = providers, explicit = false) {
  if (!explicit) fs.writeFileSync(join(keyringDir, '.key'), key, { mode: 0o600 });
  put('accounts:index', list.map((providerId, i) => {
    const accountId = 'private-' + i;
    put(accountId + ':public', { accountId, providerId, ...dates, status: i ? 'active' : 'disabled',
      account: { transportProviderId: providerId, accountLabel: 'private-label', ownerScopeRef } });
    return accountId;
  }));
}

describe.runIf(process.platform === 'linux')('Linux enrollment inventory', () => {
  beforeEach(() => {
    if (!process.getuid!()) {
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
      vi.spyOn(process, 'geteuid').mockReturnValue(1000);
    }
    home = fs.mkdtempSync(join(tmpdir(), 'inventory-'));
    vi.stubEnv('HOME', home);
    keyringDir = join(home, '.sentropic', 'llm-mesh-keyring');
    fs.mkdirSync(keyringDir, { recursive: true, mode: 0o700 });
    for (let path = dirname(home); ; path = dirname(path)) {
      audit.ancestors.add(fs.statSync(path, { bigint: true }).ino);
      if (path === '/') break;
    }
    audit.opens.length = audit.probes.length = 0;
  });
  afterEach(() => {
    audit.denied = '';
    audit.swap = () => {};
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('ten_old_rows_without_manifest', () => {
    seed();
    const result = read()(binding());
    expect(api.ACCOUNT_INVENTORY_VERSION).toBe(1);
    expect(api.readLocalSourceHintsV1('local')).toBeNull();
    expect(result.rows.map(row => row.providerId)).toEqual(providers);
    for (const row of result.rows) {
      expect(row).toMatchObject({
        enrolledAt: Date.parse(dates.createdAt), updatedAt: Date.parse(dates.updatedAt),
        observedAt: binding().observedAt, origins: [{ observedAt: binding().observedAt }],
      });
    }
    expect(new Set(result.rows.map(row => row.accountRef)).size).toBe(10);
    expect(result.codes).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('explicit_secondary_without_dot_key', () => {
    seed(providers.slice(7), true);
    vi.stubEnv('DEMO_SECOND_KEY', key.toString('hex'));
    const input = { ...binding(), source: 2, required: true, keyringKeyEnv: 'DEMO_SECOND_KEY' };
    expect(read()(input).rows.map(row => row.providerId)).toEqual(providers.slice(7));
    vi.stubEnv('DEMO_SECOND_KEY', randomBytes(32).toString('hex'));
    expect(read()(input).codes).toEqual(['key_unavailable']);
    expect(audit.probes).not.toContain('.key');
  });

  it('only_four_logical_reads_no_writes', () => {
    seed(['muse']);
    const before = fs.statSync(keyringDir, { bigint: true }).ctimeNs;
    expect(read()(binding()).rows).toHaveLength(1);
    expect(new Set(audit.probes.filter(p => p.endsWith('.json')))).toEqual(new Set(
      ['accounts:index', 'private-0:public', 'private-0:owner', 'private-0:removed'].map(file)));
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_NOFOLLOW } = fs.constants;
    const writes = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;
    expect(audit.opens.every(flags => !(flags & writes) && (flags & O_NOFOLLOW))).toBe(true);
    expect(fs.statSync(keyringDir, { bigint: true }).ctimeNs).toBe(before);
  });

  it('swapped_or_insecure_leaf_refused', () => {
    seed(['codex']);
    const index = join(keyringDir, file('accounts:index'));
    fs.chmodSync(index, 0o644);
    expect(read()(binding()).disposition).toBe('failed');
    fs.chmodSync(index, 0o600);
    audit.swap = () => fs.renameSync(index, index + '.old');
    expect(read()(binding()).codes).toEqual(['revision_changed']);
  });

  it.each(['insecure public', 'symlinked public', 'unreadable owner', 'oversized removed'])(
    'fails the whole store for %s metadata', fault => {
      seed(['muse', 'codex']);
      const pub = join(keyringDir, file('private-1:public'));
      if (fault === 'insecure public') fs.chmodSync(pub, 0o644);
      if (fault === 'symlinked public') {
        fs.renameSync(pub, pub + '.real');
        fs.symlinkSync(pub + '.real', pub);
      }
      if (fault === 'unreadable owner') {
        put('private-1:owner', { v: 1, accountId: 'private-1', ownerScopeRef });
        audit.denied = file('private-1:owner');
      }
      if (fault === 'oversized removed') {
        fs.truncateSync(pub, 0); // A decode failure must not mask a later store failure.
        put('private-1:removed', {});
        fs.truncateSync(join(keyringDir, file('private-1:removed')), 1048577);
      }
      expect(read()(binding())).toEqual({ disposition: 'failed', rows: [], codes: ['store_unreadable'] });
    },
  );

  it('uses the file key when the optional reference is undefined', () => {
    seed(['codex']);
    expect(read()({ ...binding(), keyringKeyEnv: undefined }).rows).toHaveLength(1);
  });

  it('distinguishes missing, clean, unindexed and authenticated empty stores before unlock', () => {
    const missing = { ...binding(), keyringDir: join(home, 'never', 'created') };
    expect(read()(missing).disposition).toBe('empty');
    expect(read()({ ...missing, required: true }).codes).toEqual(['store_missing']);
    expect(read()(binding()).disposition).toBe('empty');
    expect(read()({ ...binding(), required: true }).codes).toEqual(['index_missing']);
    fs.writeFileSync(join(keyringDir, 'artifact'), '');
    expect(read()(binding()).codes).toEqual(['index_missing']);
    expect(audit.probes).not.toContain('.key');
    seed([]);
    expect(read()(binding())).toEqual({ disposition: 'answered', codes: [], rows: [] });
    put('accounts:index', null, '{');
    expect(read()(binding()).codes).toEqual(['index_invalid']);
  });

  it('rejects invalid explicit bindings without testing a working file key', () => {
    seed(['codex']);
    vi.stubEnv('DEMO_KEY', key.toString('hex'));
    vi.stubEnv('DEMO_UNSET', undefined);
    for (const keyringKeyEnv of [' DEMO_KEY', 'DEMO KEY', '', 'DEMO_UNSET']) {
      expect(read()({ ...binding(), keyringKeyEnv }).codes).toEqual(['key_unavailable']);
    }
    expect(read()({ ...binding(), keyringKeyEnv: 'DEMO_KEY' }).rows).toHaveLength(1);
    expect(audit.probes).not.toContain('.key');
    fs.unlinkSync(join(keyringDir, '.key'));
    expect(read()(binding()).codes).toEqual(['key_reference_missing']);
  });

  it('isolates corrupt records, rejects logical substitution and tracks physical stores once per call', () => {
    seed(['muse', 'codex', 'claude-code']);
    put('accounts:index', ['private-0', 'private-0', 'private-1', 4, 'private-2']);
    fs.copyFileSync(join(keyringDir, file('private-1:public')), join(keyringDir, file('private-0:public')));
    put('private-1:removed', null, '{');
    const collect = read();
    const result = collect(binding());
    expect(result.codes).toEqual(['index_invalid', 'record_invalid', 'tombstone_invalid']);
    expect(result.rows.map(row => row.label)).toEqual(['S1/1']);
    expect(collect({ ...binding(), keyringKeyEnv: 'DEMO_UNSET' }).codes).toEqual(['binding_conflict']);
    keyringDir = join(home, 'other');
    fs.mkdirSync(keyringDir, { mode: 0o700 });
    seed(['muse']);
    expect(collect({ ...binding(), source: 2 }).rows[0].label).toBe('S2/1');
  });

  it('retains only primary active-owner writer IDs outside returned rows', () => {
    const approved = 'acct_claude_' + randomBytes(32).toString('base64url');
    const ids = new WeakMap();
    const input = { ...binding(), ownerScopes: [ownerScopeRef, 'previous'] };
    const values = [approved, approved + '-suffix', 'acct_muse_0123456789ab', 'seat-claude-code-demo',
      'acct_codex_m0abcd12_abc123', 'acct_cc_m0abcd12_abc123'];
    seed([]);
    put('accounts:index', values);
    values.forEach((accountId, i) => {
      const providerId = i === 2 ? 'muse' : i === 4 ? 'codex' : 'claude-code';
      put(accountId + ':public', { accountId, providerId, ...dates, status: 'active',
        account: { transportProviderId: providerId, ownerScopeRef: i === 4 ? 'previous' : ownerScopeRef } });
    });
    const collect = () => api.readEnrollmentMetadataV1('local', { owner: ownerScopeRef, ids });
    const result = collect()(input);
    expect(result.rows.map(row => ids.get(row))).toEqual([approved, ...Array(5).fill(undefined)]);
    expect(JSON.stringify(result)).not.toContain(approved);
    expect(collect()({ ...input, source: 2 }).rows.some(row => ids.has(row))).toBe(false);
  });

  it('rejects links, oversized ciphertext, unsafe ancestors, traversal and changed parents', () => {
    seed(['codex']);
    const index = join(keyringDir, file('accounts:index'));
    fs.linkSync(index, index + '.link');
    expect(read()(binding()).codes).toEqual(['store_unreadable']);
    fs.unlinkSync(index + '.link');
    fs.renameSync(index, index + '.real');
    fs.symlinkSync(index + '.real', index);
    expect(read()(binding()).codes).toEqual(['store_unreadable']);
    fs.unlinkSync(index);
    fs.renameSync(index + '.real', index);
    expect(read()({ ...binding(), keyringDir: home + '/../' + basename(home) }).codes).toEqual(['store_unreadable']);
    fs.chmodSync(home, 0o770);
    expect(read()(binding()).codes).toEqual(['store_unreadable']);
    fs.chmodSync(home, 0o700);
    fs.truncateSync(index, 1048577);
    expect(read()(binding()).codes).toEqual(['store_unreadable']);
    seed([]);
    audit.swap = () => fs.renameSync(keyringDir, keyringDir + '-old');
    expect(read()(binding()).codes).toEqual(['revision_changed']);
  });

  it('protects the fixed hints file and rejects nonlocal or elevated contexts before probing', () => {
    const hints = () => api.readLocalSourceHintsV1('local');
    expect(api.readEnrollmentMetadataV1('lane' as 'local')(binding()).codes).toEqual(['denied']);
    const mismatch = vi.spyOn(process, 'geteuid').mockReturnValue(0);
    expect(hints()).toBe('denied');
    expect(audit.probes).toEqual([]);
    mismatch.mockReturnValue(process.getuid!());
    const path = join(home, '.sentropic', 'llm-mesh-sources.v1.json');
    fs.writeFileSync(path, '{"version":1}', { mode: 0o600 });
    expect(hints()).toEqual({ document: { version: 1 } });
    fs.writeFileSync(path, Buffer.from([0x22, 0xff, 0x22]));
    expect(hints()).toBe('manifest_invalid');
    fs.writeFileSync(path, '{');
    expect(hints()).toBe('manifest_invalid');
    fs.truncateSync(path, 65537);
    expect(hints()).toBe('manifest_untrusted');
    fs.chmodSync(path, 0o644);
    fs.writeFileSync(path, '{}');
    expect(hints()).toBe('manifest_untrusted');
  });

  it('refuses an unsupported platform before filesystem access', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      expect(read()(binding()).codes).toEqual(['unsupported_platform']);
      expect(api.readLocalSourceHintsV1('local')).toBe('unsupported_platform');
      expect(audit.probes).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
