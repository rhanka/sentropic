#!/usr/bin/env node
// Guard replays for the computed affected set (Lot 3, owner decision 19/12,
// Track 01MA8VM2627DKA09YTE5T9TDR3). Entry point behind the `changes`
// job guards and script checks whose hand-written dorny filters were retired:
//   --check-version-filters  (scripts/check-ci-version-filters.sh)
//   --check-ai-filters       (scripts/check-ci-ai-filters.sh)
//   --check-script-triggers  (scripts/test-api-image-canonical.sh trigger_coverage)
// All replay the COMPUTED selection over the same path inventories and exit
// nonzero when a path selects no covering lane (fail closed). Node only,
// zero Python, no network.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkVersionFilterCoverage, checkAiFilterCoverage, lanesForFiles } from './ci-affected-set-lanes.mjs';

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
} else if (args.includes('--check-script-triggers')) {
  // Replay of scripts/test-api-image-canonical.sh trigger_coverage and
  // scripts/test-artifact-content-image.sh content_filters: each script must
  // select at least one of the required lanes (default: the lanes that run
  // the canonical-image tests — the api-image-guards job gates on
  // ui || api || global). Any computation error fails closed (lanesForFiles
  // selects every lane on error, so a script can never silently lose its lane).
  const scripts = args.slice(args.indexOf('--scripts') + 1).filter((arg) => !arg.startsWith('--'));
  if (scripts.length === 0) {
    console.error('::error::--check-script-triggers requires --scripts <paths...>');
    process.exit(1);
  }
  const required = (option('lanes', 'global,api,ui') ?? 'global,api,ui').split(',').map((lane) => lane.trim());
  const problems = [];
  for (const script of scripts) {
    const lanes = await lanesForFiles(rootDir, [script]);
    if (!required.some((lane) => lanes[lane] === 'true')) {
      problems.push(`'${script}' selects none of the required lanes (${required.join(', ')})`);
    }
  }
  fail(problems, 'script-only changes trigger the canonical-image tests via the computed selection');
} else {
  console.error('usage: ci-affected-set-guards.mjs --check-version-filters | --check-ai-filters --ai-paths <paths...> | --check-script-triggers --scripts <paths...>');
  process.exit(2);
}
