import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DomainRouteError, type Domain, type DomainRegister } from '@sentropic/cluster-mesh/domains';
import { reconcileOwnDomains } from '../server/v1/own-domain-loop.ts';

const retained = 'moved.example.com', orphan = 'removed.example.com', denied = 'refused.example.com', waiting = 'new.example.com';
const live = { id: 'live', name: retained, state: 'active' } as Domain;
const pending = (name: string) => ({ id: name, name, state: 'waiting_certificate' } as Domain);

function fixture(failure?: 'routes' | 'table') {
  const trace: string[] = [];
  const logs: string[] = [];
  const register = {
    async held() {
      trace.push('held');
      if (failure === 'table') throw Error('unavailable');
      return [live, pending(denied), pending(waiting)];
    },
    async due() { trace.push('due'); return [live]; },
    async check(id: string) { trace.push('check ' + id); return live; },
    async endTarget(target: string) { trace.push('end ' + target); return []; },
  } as DomainRegister;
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
    certificate: async (domain) => { trace.push('certificate ' + domain.name); return { ...domain, state: 'active' }; },
    deletedTargets: async () => { trace.push('deleted pages'); return ['page:deleted']; },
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

test('reconciliation makes no changes if routes or the register cannot be read', async () => {
  for (const failure of ['routes', 'table'] as const) {
    const { trace, logs, run } = fixture(failure);
    await run();
    assert.deepEqual(trace, failure === 'routes' ? ['routes'] : ['routes', 'held']);
    assert.equal(logs.length, 1);
  }
});
