import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const local = new Set(['packages/pages/Dockerfile', 'packages/remote/Dockerfile', 'apps/joint/Dockerfile']);
const product = /(?:^|[^a-z0-9])(?:pages|remote|joint)(?:[^a-z0-9]|$)/i;
function forbidden(path, source) {
  if (local.has(path)) return false;
  const code = source.replace(/^\s*#.*$/gm, '').replace(/\\\r?\n/g, ' ');
  if (path.startsWith('.github/workflows/')) {
    return code.split(/^\s*-\s+(?=name:|uses:|run:)/m).some(step =>
      /(?:build|publish|push)[-_](?:pages|remote|joint)[-_]image\b/i.test(step) ||
      /(?:pages|remote|joint)[-_]image[-_](?:build|publish|push)\b/i.test(step) ||
      (product.test(step) && /(?:docker|podman|buildah)\s+(?:buildx\s+)?(?:build|push|tag)\b|docker\/build-push-action|buildctl\s+build/i.test(step)));
  }
  // The shared image bundles every module, but never takes one's identity or command.
  const instructions = path === 'api/Dockerfile' ? 'CMD|ENTRYPOINT|FROM|LABEL|WORKDIR' : 'CMD|ENTRYPOINT|FROM|LABEL|RUN|WORKDIR';
  return product.test(path.split('/').slice(-2).join('/')) ||
    new RegExp('^(?:' + instructions + ')\\s+.*\\b(?:pages|remote|joint)\\b', 'im').test(code);
}

test('recognize product recipes, actions and direct builds with exact local exceptions', () => {
  const workflow = '.github/workflows/example.yml';
  for (const step of ['run: make build-pages-image', 'run: node publish-remote-image.mjs',
    'uses: docker/build-push-action@v6\n  with:\n    file: packages/pages/Dockerfile',
    'run: docker push ghcr.io/org/sentropic-remote:dev'])
    assert.ok(forbidden(workflow, step));
  assert.ok(!forbidden(workflow, 'run: make test-pages'));
  assert.ok(!forbidden('packages/pages/Dockerfile', 'CMD ["pages"]'));
  assert.ok(forbidden('other/pages/Dockerfile', 'FROM scratch'));
  assert.ok(!forbidden('api/Dockerfile', 'RUN node packages/pages/build.mjs'));
  assert.ok(forbidden('api/Dockerfile', 'CMD ["node","/app/remote/main.js"]'));
  assert.ok(forbidden('other/Dockerfile', 'RUN node packages/pages/build.mjs'));
  assert.ok(forbidden('other/Dockerfile', 'CMD ["node","/app/remote/main.js"]'));
});

test('only the shared server image may be built or published', () => {
  const files = globSync(['.github/workflows/*.{yml,yaml}', '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/*.dockerfile'],
    { cwd: root, exclude: ['**/node_modules/**', 'tmp/**', '**/*.dockerignore'] });
  assert.deepEqual(files.filter(path => forbidden(path, readFileSync(root + path, 'utf8'))), []);
});
