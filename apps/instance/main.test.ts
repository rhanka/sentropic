import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const preload = ['--import', new URL('./preload.mjs', import.meta.url).href];
const main = new URL('./main.ts', import.meta.url);
test('serve requires an explicit readable configuration', () => {
  for (const args of [[], ['worker'], ['serve', '--config', 'absent-secret'], ['serve', '--config', fileURLToPath(main)]]) {
    const result = spawnSync(process.execPath, [...preload, fileURLToPath(main), ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config|JSON/);
    assert.doesNotMatch(result.stderr, /absent-secret/);
  }
});

test('the executable graph excludes the API and migrations, including lazy edges', () => {
  const seen = new Set<string>();
  function visit(url: URL) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const product = /\/packages\/(pages|remote)\//.test(url.pathname);
    assert.doesNotMatch(url.pathname, /\/(api|drizzle)\//);
    if (!product) assert.doesNotMatch(url.pathname, /\/migrations?\//);
    const source = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest);
    function walk(node: ts.Node) {
      let edge;
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) edge = node.moduleSpecifier;
      if (ts.isExportDeclaration(node) && !node.isTypeOnly) edge = node.moduleSpecifier;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) edge = node.arguments[0];
      if (edge) {
        assert.ok(ts.isStringLiteral(edge), 'literal imports only');
        if (edge.text.startsWith('.')) visit(new URL(edge.text.replace(/\.js$/, '.ts'), url));
        else if (!product) assert.match(edge.text, /^(node:.*|@hono\/node-server|hono)$/);
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }
  visit(main);
  assert.ok([...seen].some(path => path.endsWith('/runtime/generation.ts')));
});

for (const outcome of ['slow', 'failed', 'stuck']) test('SIGTERM exit with a ' + outcome + ' module', { timeout: 5000 }, async t => {
  const port = randomInt(26000, 32000);
  const limits = { cpuMilli: 10, memoryMi: 32 };
  const fixture = new URL(randomUUID() + '.json', import.meta.url);
  writeFileSync(fixture, JSON.stringify({
    version: 1, instance: 'fixture', replicas: 1, host: { ...limits, health: port + 1 }, migrations: [],
    modules: [{
      id: 'test', use: 'fake', mode: 'local', hosts: ['example.test'], mount: '/', port,
      options: {}, bindings: {}, limits: { ...limits, oldMi: 16 }
    }]
  }), { flag: 'wx' });
  t.after(() => unlinkSync(fixture));
  const child = spawn(process.execPath, [...preload, '--input-type=module', '-e', `
    import { registry } from './registry.ts'
    import { Hono } from 'hono'
    import { mock } from 'node:test'
    mock.timers.enable({ apis: ['setTimeout'] })
    const outcome = ${JSON.stringify(outcome)}
    registry.set('fake',{namespace:'/gw',bindings:[],parse:()=>({}),load:async()=>async({signal})=>({
      module:{namespace:'/gw',enabled:true,createRouter:()=>new Hono()},
      state:()=>'locked',stop(){},async close(){
        console.log('closing',signal.aborted)
        if (outcome === 'failed') throw Error('private')
        if (outcome === 'stuck') {
          mock.timers.tick(19_999)
          console.log('waiting')
          mock.timers.tick(1)
          return new Promise(() => {})
        }
        setImmediate(() => mock.timers.tick(14_800))
        await new Promise(resolve => setTimeout(resolve, 14_800))
        console.log('flushed')
      }
    })})
    await import('./main.ts')
  `, 'main.ts', 'serve', '--config', fileURLToPath(fixture)], { cwd: new URL('.', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
    if (output.includes('"state":"locked"') && !child.killed) child.kill('SIGTERM');
  });
  assert.deepEqual(await once(child, 'close'), [outcome === 'slow' ? 0 : 1, null]);
  const hash = createHash('sha256').update(readFileSync(fixture)).digest('hex');
  const line = (state: string) => JSON.stringify({ event: 'module', id: 'test', state, hash });
  const tail = outcome === 'stuck' ? ['waiting'] : outcome === 'slow' ? ['flushed', line('stopped')] : [line('stopped')];
  assert.deepEqual(output.trim().split('\n'), [line('starting'), line('locked'), 'closing true', ...tail]);
});
