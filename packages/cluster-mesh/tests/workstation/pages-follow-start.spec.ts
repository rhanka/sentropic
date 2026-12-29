import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { establishWriterControl, updateWriterControl } from '../../src/workstation/local/h2a/runtime/handover/mutation.js';
import { identityKeyPaths } from '../../src/workstation/local/h2a/runtime/identity/live.js';
import { inboxDir } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { H2A_STORE_SCHEMA_FILE } from '../../src/workstation/local/h2a/runtime/local-files/schema.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { followPublicKey } from '../../src/workstation/pages-follow/question.js';
import { checkFollowStart, FollowStartError } from '../../src/workstation/pages-follow/start.js';

const SCRATCH = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const INSTANCE = 'claude:pages-demo:0123456789ab';
const ARTIFACT = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const ORIGIN = 'https://pages.sent-tech.ca';
let root = '';

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  };
}

function setup() {
  root = mkdtempSync(join(SCRATCH, 'pages-follow-start-'));
  const store = createLocalStore({ root });
  const keys = keypair();
  store.registerInstance({
    id: INSTANCE, instance: INSTANCE, agentUuid: '11111111-1111-4111-8111-111111111111',
    roles: ['AGENTS'], scopes: ['scope:default'], capabilities: [], endpoints: [], acceptedPolicies: [],
    createdAt: new Date().toISOString(), publicKeys: [keys.publicKeyPem]
  } as never);
  const paths = identityKeyPaths(root, INSTANCE);
  mkdirSync(join(root, 'keys'), { recursive: true });
  writeFileSync(paths.privateKeyPath, keys.privateKeyPem, { mode: 0o600 });
  writeFileSync(paths.publicKeyPath, keys.publicKeyPem, { mode: 0o600 });
  const start = (patch: { root?: string; instance?: string; env?: { H2A_ROOT?: string; HOME?: string } } = {}) =>
    checkFollowStart({ env: {}, root, instance: INSTANCE, origin: ORIGIN, artifactId: ARTIFACT, ...patch });
  return { store, keys, paths, start };
}

function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`])
    .sort();
}

const refused = (code: string) => (error: unknown) =>
  error instanceof FollowStartError && error.code === code && error.message === code;

afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

describe('the follow start checks', () => {
  it('passes on a ready store, returns the public key and creates no file', () => {
    const { keys, start } = setup();
    const before = filesUnder(root);
    const started = start();
    expect(started.publicKey).toBe(followPublicKey(keys.privateKeyPem));
    expect(started.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.signer.instance).toBe(INSTANCE);
    expect(filesUnder(root)).toEqual(before);
  });

  it('refuses a relative folder, from the argument and from H2A_ROOT, and creates nothing', () => {
    const { start } = setup();
    expect(() => start({ root: 'relative/store' }))
      .toThrow(expect.objectContaining({ code: 'follow-root-relative', name: 'FollowStartError' }));
    expect(() => checkFollowStart({ env: { H2A_ROOT: 'relative', HOME: root }, instance: INSTANCE, origin: ORIGIN, artifactId: ARTIFACT }))
      .toThrow(expect.objectContaining({ code: 'follow-root-relative', name: 'FollowStartError' }));
    expect(existsSync(join(root, 'relative'))).toBe(false);
  });

  it('refuses a wrong folder without filling it', () => {
    const { start } = setup();
    const absent = join(root, 'absent');
    expect(() => start({ root: absent }))
      .toThrow(expect.objectContaining({ code: 'follow-store-missing', name: 'FollowStartError' }));
    expect(existsSync(absent)).toBe(false);
  });

  it('refuses an unknown instance', () => {
    const { start } = setup();
    expect(() => start({ instance: 'claude:other:222222222222' }))
      .toThrow(expect.objectContaining({ code: 'follow-instance-unknown', name: 'FollowStartError' }));
  });

  it('refuses a private key that cannot be read', () => {
    const { paths, start } = setup();
    rmSync(paths.privateKeyPath);
    expect(() => start())
      .toThrow(expect.objectContaining({ code: 'follow-key-unreadable', name: 'FollowStartError' }));
  });

  it('refuses a public half that is not an active key, without printing any key', () => {
    const { paths, start } = setup();
    const other = keypair();
    writeFileSync(paths.privateKeyPath, other.privateKeyPem, { mode: 0o600 });
    let caught: unknown;
    try { start(); } catch (error) { caught = error; }
    expect(refused('follow-key-not-active')(caught)).toBe(true);
    expect(String((caught as Error).message)).not.toContain(followPublicKey(other.privateKeyPem));
  });

  it('refuses an inbox folder that cannot be written', () => {
    const { store, start } = setup();
    const inbox = inboxDir(store.paths, INSTANCE);
    mkdirSync(join(root, 'inbox'), { recursive: true });
    writeFileSync(inbox, 'not a folder');
    expect(() => start())
      .toThrow(expect.objectContaining({ code: 'follow-inbox-unwritable', name: 'FollowStartError' }));
  });

  it('refuses with follow-store-unreadable when the schema sentinel is corrupt', () => {
    const { start } = setup();
    writeFileSync(join(root, H2A_STORE_SCHEMA_FILE), 'not json');
    expect(() => start())
      .toThrow(expect.objectContaining({ code: 'follow-store-unreadable', name: 'FollowStartError' }));
  });

  it('refuses with follow-send-unready when presence cannot be read', () => {
    const { store, start } = setup();
    rmSync(store.paths.presence, { recursive: true, force: true });
    writeFileSync(store.paths.presence, 'not a folder');
    expect(() => start())
      .toThrow(expect.objectContaining({ code: 'follow-send-unready', name: 'FollowStartError' }));
  });

  it('refuses with follow-writer-closed when the writer gate is closed', () => {
    const { start } = setup();
    // No other process holds this lock. The flock of BusyBox, in the test image, has no --timeout.
    establishWriterControl(root, join(root, 'state'), { nonBlocking: true });
    expect(start().publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    updateWriterControl(root, { gate: 'CLOSED' }, { nonBlocking: true });
    expect(() => start())
      .toThrow(expect.objectContaining({ code: 'follow-writer-closed', name: 'FollowStartError' }));
  });
});
