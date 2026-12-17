// gate-driver.ts identity      creates the node key with h2a, prints its node id
// gate-driver.ts phases        prints one phase per life of the candidate
// gate-driver.ts run <phase>   runs the cases of that phase, appends their results
// gate-driver.ts report        judges the results of every case
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { listenTierHosts } from '../browser-gate/tier-hosts.ts';
import type { Tier } from '../browser-gate/tier.ts';
import { cases } from './cases.ts';
import { createIdentity, Workstation } from './h2a-workstation.ts';
import { judge } from './verdict.ts';
import type { CaseResult, ExpectedFailures } from './verdict.ts';

const directory = join(process.env.REMOTE_JOB_RUN_DIR!, 'gate');
const results = join(directory, 'interop-results.jsonl');
const [command, phase] = process.argv.slice(2);

// The broker refuses every trunk until its predecessor barrier completed.
async function accepting(): Promise<void> {
  for (const started = Date.now(); Date.now() - started < 90_000; await sleep(250)) {
    const state = await fetch('http://127.0.0.1:9090/healthz/control').then(async (response) => await response.json(), () => undefined) as
      { brokerFencePending: boolean; latches: string[] } | undefined;
    if (state?.brokerFencePending !== false) continue;
    assert.deepEqual(state.latches, [], 'the candidate starts without a latch');
    return;
  }
  throw new Error('the candidate never accepted a trunk');
}

async function run(): Promise<void> {
  const tier = JSON.parse(readFileSync(join(directory, 'tier.json'), 'utf8')) as Tier;
  const hosts = listenTierHosts(tier, directory, (t, fields) => { if (t !== 'issuer-approve' && t !== 'issuer-token') console.log(t, fields); });
  await accepting();
  for (const { id, run: exercise } of cases.filter((entry) => entry.phase === phase)) {
    const dialled: Workstation[] = [];
    const result: { id: string; error?: string } = { id };
    try {
      await exercise({
        tier,
        dial: async (lifts, terminal) => {
          const workstation = await Workstation.start(tier, lifts, terminal);
          dialled.push(workstation);
          return workstation;
        },
        stopCandidate: () => { writeFileSync(join(directory, 'stop-requested'), ''); },
      });
    } catch (error) {
      result.error = (error as Error).message;
    }
    for (const workstation of dialled) {
      workstation.stop();
      // A second link while one is live would latch the node key as duplicated.
      for (let wait = 0; workstation.tap.closeCode === undefined && wait < 250; wait += 1) await sleep(20);
      const trace = workstation.tap.events.map(({ from, record }) => `${from === 'broker' ? '<' : '>'}${record.t}`);
      console.log(`${id}: ${trace.join(' ')} [close ${workstation.tap.closeCode}]`);
    }
    await sleep(500);
    appendFileSync(results, JSON.stringify(result) + '\n');
    console.log(result.error === undefined ? `${id}: passed` : `${id}: ${result.error}`);
  }
  hosts.closeAllConnections();
  hosts.close();
}

if (command === 'identity') {
  const { nodeId, publicKeyPem, version } = await createIdentity();
  writeFileSync(join(directory, 'h2a-node.pub'), publicKeyPem);
  writeFileSync(results, '');
  console.error(`the workstation is the published @sentropic/h2a ${version}`);
  console.log(nodeId);
} else if (command === 'phases') {
  console.log([...new Set(cases.map((entry) => entry.phase))].join('\n'));
} else if (command === 'run' && cases.some((entry) => entry.phase === phase)) {
  await run();
} else if (command === 'report') {
  const read = existsSync(results) ? readFileSync(results, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as CaseResult) : [];
  const expected = JSON.parse(readFileSync(new URL('./expected-failures.json', import.meta.url), 'utf8')) as ExpectedFailures;
  const verdict = judge(cases.map((entry) => entry.id), read, expected, process.env.INTEROP_STRICT === '1');
  console.log(verdict.lines.join('\n'));
  process.exitCode = verdict.green ? 0 : 1;
} else {
  throw new Error('usage: gate-driver.ts identity|phases|run <phase>|report');
}
