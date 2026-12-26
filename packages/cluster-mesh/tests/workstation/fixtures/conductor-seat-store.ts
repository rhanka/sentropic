/** A managed h2a store with real keys, repositories and presences, for conductor seat specs. */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { H2ASession } from '../../../src/workstation/local/h2a/session.js';
import { observeProcess } from '../../../src/workstation/local/h2a/runtime/handover/admission.js';
import { establishWriterControl, writerDirectory } from '../../../src/workstation/local/h2a/runtime/handover/mutation.js';
import { durableWorkspaceId } from '../../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { writePresence } from '../../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createLocalStore } from '../../../src/workstation/local/h2a/runtime/local-files/store.js';
import {
  handleConductorGrantAsync,
  handleConductorRevokeAsync,
} from '../../../src/workstation/local/h2a/runtime/mcp/handlers.js';

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

// A root commit without depending on any configured git identity.
export function fixtureCommit(cwd: string, message = 'fixture'): void {
  const git = (args: string[], input?: string): string =>
    execFileSync('git', args, {
      cwd,
      input,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: cwd },
    }).trim();
  git(['init', '-q']);
  const person = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  const commit = git(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${git(['write-tree'])}\nauthor ${person}\ncommitter ${person}\n\n${message}\n`,
  );
  git(['update-ref', 'HEAD', commit]);
}

/** Independent copies of one history, with registered keys and no live sessions yet. */
export function conductorSeatActors(scratch: string, seats: number) {
  const dir = mkdtempSync(join(scratch, 'case-'));
  const root = join(dir, 'store');
  const store = createLocalStore({ root });
  const register = (instance: string, digit: string, roles: string[], scopes: string[]) => {
    const agent = { instance, ...keypair() };
    store.registerInstance({
      id: instance,
      instance,
      agentUuid: `${digit.repeat(8)}-1111-4111-8111-111111111111`,
      roles,
      scopes,
      capabilities: [],
      endpoints: [],
      publicKeys: [agent.publicKeyPem],
      acceptedPolicies: [],
      createdAt: new Date().toISOString(),
    } as never);
    return agent;
  };
  const repos = Array.from({ length: seats }, (_, index) => {
    const path = join(dir, `repo-${index}`);
    mkdirSync(path);
    fixtureCommit(path);
    return { path, id: durableWorkspaceId(path)! };
  });
  const grantor = register('claude:swarm:111111111111', '1', ['CONTROL'], repos.map((repo) => repo.id));
  const agents = repos.map((repo, index) => {
    const digit = String(index + 2);
    return register(`claude:pine${digit}:${digit.repeat(12)}`, digit, ['AGENTS'], [repo.id]);
  });
  return { dir, root, grantor, repos, agents };
}

/** A managed store with one grantor and one live grantee per repository. */
export function conductorSeatStore(scratch: string, seats: number) {
  const { dir, root, grantor, repos, agents } = conductorSeatActors(scratch, seats);
  const grantees = repos.map((repo, index) => {
    const agent = agents[index]!;
    const now = new Date().toISOString();
    writePresence(root, {
      instance: agent.instance,
      sessionId: `sess:${index + 2}`,
      state: 'live',
      startedAt: now,
      heartbeatAt: now,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      pid: process.pid,
      startTime: observeProcess(process.pid).startTime,
      workspace: { id: repo.id, path: repo.path, host: 'claude', label: 'fixture' },
    } as unknown as H2ASession);
    return { instance: agent.instance, workspacePath: repo.path };
  });
  establishWriterControl(root, join(dir, 'state'));
  const options = { grantor, env: {} } as never;
  const journal = join(root, 'governance', 'conductor-claims.jsonl');
  return {
    lockDirectory: writerDirectory(root),
    grantees,
    grant: (index: number) =>
      handleConductorGrantAsync(root, { ...grantees[index]!, reason: 'contention' }, options),
    revoke: (grantId: string) =>
      handleConductorRevokeAsync(root, { grantId, reason: 'contention' }, options),
    rows: (type: string) =>
      (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n') : [])
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; grantee?: { instance: string } })
        .filter((row) => row.type === type),
  };
}
