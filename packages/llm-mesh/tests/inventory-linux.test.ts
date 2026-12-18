import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/node/index.js';

// Only simulate trusted ancestors above the fixture (shared CI workspaces can be writable).
const audit = vi.hoisted(() => ({
  ancestors: new Set<bigint>(), probes: [] as string[], opens: [] as number[], swap: () => {},
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const protect = (s?: fs.BigIntStats) => {
    if (s && audit.ancestors.has(s.ino)) Object.assign(s, { uid: 0n, mode: s.mode & ~0o022n });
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
      audit.opens.push(flags);
      const fd = actual.openSync(path, flags);
      if (path.endsWith('.json')) audit.swap();
      return fd;
    },
  };
});

const ownerScopeRef = 'cli:example';
const key = randomBytes(32);
const providers = [...Array(3).fill('mistral-vibe'), ...Array(4).fill('claude-code'), 'codex', 'muse', 'cloud-code'];
let home: string, keyringDir: string;
const binding = () => ({ keyringDir, source: 1, ownerScopes: [ownerScopeRef],
  observedAt: '2026-12-18T00:00:00.000Z', required: false });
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
    put(accountId + ':public', { accountId, providerId, status: i ? 'active' : 'disabled',
      account: { transportProviderId: providerId, accountLabel: 'private-label', ownerScopeRef } });
    return accountId;
  }));
}

describe.runIf(process.platform === 'linux')('Linux enrollment inventory', () => {
  beforeEach(() => {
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
    audit.swap = () => {};
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('ten_old_rows_without_manifest', () => {
    seed();
    const result = read()(binding());
    expect(api.ACCOUNT_INVENTORY_VERSION).toBe(1);
    expect(api.readLocalSourceHintsV1('local')).toBeNull();
    expect(result.rows.map(row => row.providerId)).toEqual(providers);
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
    expect(audit.opens.every(flags => !(flags & 3))).toBe(true);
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
});
