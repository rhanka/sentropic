#!/usr/bin/env node
// Guard replays for the computed affected set (Lot 3, owner decision 19/12,
// Track 01MA8VM2627DKA09YTE5T9TDR3). Entry point behind the two `changes`
// job guards whose hand-written dorny filters were retired:
//   --check-version-filters  (scripts/check-ci-version-filters.sh)
//   --check-ai-filters       (scripts/check-ci-ai-filters.sh)
// Both replay the COMPUTED selection over the same path inventories and exit
// nonzero when a path selects no covering lane (fail closed). Node only,
// zero Python, no network.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkVersionFilterCoverage, checkAiFilterCoverage } from './ci-affected-set-lanes.mjs';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

// Hash inputs, extracted exactly like the retired bash guard did.
function versionInputs() {
  const makefile = fs.readFileSync(path.join(rootDir, 'Makefile'), 'utf8');
  const extract = (variable) => {
    const match = makefile.match(new RegExp(`^export ${variable}.*echo "([^"]*)"`, 'm'));
    if (!match) throw new Error(`could not read ${variable} hash inputs from the Makefile`);
    return match[1].split(' ').filter(Boolean);
  };
  const ui = execFileSync('bash', [path.join(rootDir, 'scripts/ci/ui-image-version.sh'), '--paths'],
    { encoding: 'utf8', cwd: rootDir }).trim().split('\n').filter(Boolean);
  return { API_VERSION: extract('API_VERSION'), E2E_VERSION: extract('E2E_VERSION'), UI_VERSION: ui };
}

const fail = (problems, okMessage) => {
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    console.error(`❌ ${problems.length} computed-selection coverage problem(s).`);
    process.exit(1);
  }
  console.log(`✅ ${okMessage}`);
};

if (args.includes('--check-version-filters')) {
  const problems = await checkVersionFilterCoverage(rootDir, versionInputs());
  fail(problems, 'computed selection covers API/UI/E2E image hash inputs and image receipt guards.');
} else if (args.includes('--check-ai-filters')) {
  const aiPaths = args.slice(args.indexOf('--ai-paths') + 1).filter((arg) => !arg.startsWith('--'));
  if (aiPaths.length === 0) {
    console.error('::error::--check-ai-filters requires --ai-paths <paths...>');
    process.exit(1);
  }
  const problems = await checkAiFilterCoverage(rootDir, aiPaths);
  fail(problems, 'computed selection covers every AI service path.');
} else {
  console.error('usage: ci-affected-set-guards.mjs --check-version-filters | --check-ai-filters --ai-paths <paths...>');
  process.exit(2);
}
