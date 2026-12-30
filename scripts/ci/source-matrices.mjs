import { qualificationProblems } from './tested-tree.mjs';

// Keep the measured API shard order. Module tests run directly from source,
// even when the API toolbox producer is skipped.
export function sourceMatrices(changes = {}) {
  const api = changes.api === 'true' || changes.global === 'true';
  const remote = changes.remote === 'true' || changes.global === 'true';
  const pages = changes.pages === 'true' || remote; // Joint exercises both products.
  const suites = (...names) => names.map(suite => ({ suite }));
  return {
    'api-static': [
      ...(api ? [{ lane: 'typecheck' }, { lane: 'lint' }] : []),
      ...(remote ? [{ lane: 'remote' }] : []),
      ...(pages ? [{ lane: 'pages' }] : []),
    ],
    'test-api-unit-integration': [
      ...(remote ? suites('remote-browser', 'remote-migration', 'remote-heartbeat', 'remote-locks', 'remote-packed') : []),
      ...(pages ? suites('pages-postgres-frame', 'pages-postgres', 'pages-joint') : []),
      ...(api ? [
        ...[1, 2].map(app_shard => ({ suite: 'app-cluster-mesh', app_shard })),
        ...[8, 2, 3, 4, 6, 5, 1, 7].map(endpoints_shard => ({ suite: 'endpoints', endpoints_shard })),
        ...[1, 2, 3, 4].map(unit_shard => ({ suite: 'unit', unit_shard })),
        ...suites('queue', 'security', 'artifact-store', 'object-registry', 'outbox', 'contracts'),
      ] : []),
    ],
  };
}

export const sourceOutputs = { 'api-static': 'static_matrix', 'test-api-unit-integration': 'test_matrix' };
export const sourceName = (job, row) => `${job} (${Object.values(row).join(', ')})`;

// A successful aggregate cannot prove that a member was dispatched. Rebuild
// the obligations from the original flags at both publication and final join.
export function sourceProblems(changes, manifest, jobs) {
  const problems = [];
  if (manifest.matrices && ['api', 'global', 'remote', 'pages'].some(key => !['true', 'false'].includes(changes[key]))) {
    problems.push('missing source selection');
  }
  for (const [id, rows] of Object.entries(sourceMatrices(changes))) {
    const output = changes[sourceOutputs[id]];
    if (rows.length && output !== JSON.stringify({ include: rows })) problems.push(id + ': incomplete dispatch');
    for (const row of rows) {
      const name = sourceName(id, row);
      const expected = manifest.expected.find(item => item.job === name);
      const results = jobs.filter(job => job.name === name);
      if (results.length > 1 || results.some(job => job.conclusion !== 'success')) {
        problems.push(name + ': ambiguous or unsuccessful result');
      }
      if (!expected?.required) problems.push(name + ': missing obligation');
      if (changes.tested_tree === 'true') {
        const proof = manifest.qualification;
        if (proof?.mode !== 'tested-tree' || !proof.runId || expected?.satisfiedBy !== proof.runId
          || !proof.satisfied?.some(item => item.job === name)) problems.push(name + ': missing tree evidence');
      } else if (!expected?.selected || !results.length) {
        problems.push(name + ': missing success');
      }
    }
  }
  return problems;
}

// Publication is irreversible and precedes the final join, so it verifies the
// manifest's run, commit, attempt and tree evidence itself.
export function publicationProblems(changes, manifest, jobs, run) {
  const { identity = {}, matrices, qualification } = manifest;
  const problems = [];
  if (!matrices) problems.push('missing source matrices');
  if (!run.runId || String(identity.runId) !== String(run.runId)) problems.push('manifest from another run');
  if (!run.headSha || identity.headSha !== run.headSha) problems.push('manifest from another commit');
  if (!(Number(identity.attempt) > 0 && Number(identity.attempt) <= Number(run.attempt))) problems.push('manifest from another attempt');
  problems.push(...qualificationProblems(qualification, { runId: run.runId, sha: run.headSha, tree: identity.tree }));
  return [...problems, ...sourceProblems(changes, { ...manifest, matrices: matrices ?? {} }, jobs)];
}
