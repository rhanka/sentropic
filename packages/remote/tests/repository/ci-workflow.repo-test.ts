import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

// Repository-dependent contract: it reads files above this package, so it
// cannot run in the standalone or packed installation. The `.repo-test.ts`
// suffix keeps it out of the package test glob; `make test-remote-pipeline`
// runs it with the checkout mounted and named by REMOTE_REPOSITORY_ROOT.
const repository = process.env.REMOTE_REPOSITORY_ROOT;
assert.ok(repository, 'REMOTE_REPOSITORY_ROOT must name the mounted repository checkout');

type Step = { name?: string; run?: string; uses?: string };
type Job = { steps?: Step[] };
const workflow = parse(readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8')) as { jobs?: Record<string, Job> };

test('the repository ci.yml parses and runs the Remote package gates', () => {
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, 'ci.yml must define jobs');
  assert.ok(workflow.jobs['validate-remote'], 'ci.yml must define the validate-remote job');
});
