import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DomainRouteError, type Domain } from '@sentropic/cluster-mesh/domains';
import { reconcileOwnDomains } from '../server/v1/own-domain-loop.ts';

const retained = 'moved.example.com', orphan = 'removed.example.com', denied = 'refused.example.com', waiting = 'new.example.com';
const live = { id: 'live', name: retained, state: 'active' } as Domain;
const pending = (name: string) => ({ id: name, name, state: 'waiting_certificate' } as Domain);

function fixture(failure?: 'routes' | 'table' | 'records' | 'due' | 'targets', heldReads?: Domain[][], ended: string[] = []) {
  const trace: string[] = [];
  const logs: string[] = [];
  const register = {
    async held() {
      trace.push('held');
      if (failure === 'table') throw Error('unavailable');
      return heldReads ? heldReads.shift() ?? [] : [live, pending(denied), pending(waiting)];
    },
    async due() {
      trace.push('due');
      if (failure === 'due') throw Error('unavailable');
      return failure === 'records' ? [pending(denied), live] : [live];
    },
    async check(id: string) {
      trace.push('check ' + id);
      if (id === denied) throw Error('unavailable');
      return live;
    },
    async endTarget(target: string) { trace.push('end ' + target); return []; },
  };
  const routes = {
    async list() {
      trace.push('routes');
      if (failure === 'routes') throw Error('unavailable');
      return [retained, orphan];
    },
    async create(name: string) {
      trace.push('create ' + name);
      if (name === denied) throw new DomainRouteError(403);
      return 'changed' as const;
    },
    async delete(name: string) { trace.push('delete ' + name); return 'changed' as const; },
  };
  const run = () => reconcileOwnDomains({ register, routes,
    certificate: async (domain) => {
      trace.push('certificate ' + domain.name);
      if (failure === 'records' && domain.name === waiting) throw Error('unavailable');
      return { ...domain, state: 'active' };
    },
    endedRoutes: async (names) => { trace.push('ended routes'); return names.filter(name => ended.includes(name)); },
    deletedTargets: async () => {
      trace.push('deleted pages');
      if (failure === 'targets') throw Error('unavailable');
      return ['page:deleted'];
    },
    refresh: async () => { trace.push('refresh'); },
  }, (line) => logs.push(line));
  return { trace, logs, run };
}

test('reconciliation keeps a moved name, continues past a refused route, and ends deleted pages last', async () => {
  const { trace, logs, run } = fixture();
  await run();
  assert.deepEqual(trace, ['routes', 'held', 'create ' + denied, 'create ' + waiting, 'delete ' + orphan,
    'certificate ' + waiting, 'refresh', 'due', 'check live', 'certificate ' + retained, 'deleted pages', 'end page:deleted', 'refresh']);
  assert.deepEqual(logs, [`Pages could not create domain route for ${denied} (403)`]);
});

test('empty reads remove only routes backed by an ended claim in the same scope', async () => {
  for (const [second, ended, deleted] of [
    [[live], [orphan], []], [[], [], []], [[], [orphan], ['delete ' + orphan]],
  ] as const) {
    const { trace, logs, run } = fixture(undefined, [[], [...second]], [...ended]);
    await run();
    assert.deepEqual(trace.slice(0, 4), ['routes', 'held', 'ended routes', 'held']);
    assert.deepEqual(trace.filter(step => step.startsWith('delete ')), deleted);
    assert.deepEqual(logs, ['Pages found routes with no held domains']);
  }
});

test('a spent work budget skips further work and refreshes the directory', async (t) => {
  const { trace, run } = fixture();
  t.mock.method(performance, 'now', () => trace.includes('held') ? 50_000 : 0);
  await run();
  assert.deepEqual(trace, ['routes', 'held', 'refresh']);
});

test('reconciliation makes no changes if routes or the register cannot be read', async () => {
  for (const failure of ['routes', 'table'] as const) {
    const { trace, logs, run } = fixture(failure);
    await run();
    assert.deepEqual(trace, failure === 'routes' ? ['routes', 'refresh'] : ['routes', 'held', 'refresh']);
    assert.equal(logs.length, 1);
  }
});

test('failed DNS and certificate checks leave later records eligible', async () => {
  const { trace, logs, run } = fixture('records');
  await run();
  assert.deepEqual(trace.slice(-8), ['certificate ' + waiting, 'due', 'check ' + denied, 'check live',
    'certificate ' + retained, 'deleted pages', 'end page:deleted', 'refresh']);
  assert.equal(logs.length, 3);
});

test('failed work lists still allow the final directory refresh', async () => {
  for (const failure of ['due', 'targets'] as const) {
    const { trace, logs, run } = fixture(failure);
    await run();
    assert.ok(trace.includes('deleted pages'));
    assert.equal(trace.at(-1), 'refresh');
    assert.equal(logs.length, 2);
  }
});
