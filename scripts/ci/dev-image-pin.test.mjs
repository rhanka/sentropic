import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The canonical production artifact is pinned through API_IMAGE_REF, which the
// Makefile exports from the recorded receipt. The production digest ships
// without npm, so any dev-stack command that resolves it fails with
// `sh: npm: not found`. The dev overlay must therefore pin the development
// tag explicitly (ignoring API_IMAGE_REF), while base and CI overlays keep
// the pin for SUT lanes (BR81-EX5).
const root = new URL('../../', import.meta.url);
const read = (name) => readFileSync(new URL(name, root), 'utf8');

const serviceImageLines = (text, service) => {
  const lines = text.split('\n');
  const header = lines.findIndex((line) => line === `  ${service}:`);
  assert.notEqual(header, -1, `service ${service} exists`);
  const images = [];
  for (let i = header + 1; i < lines.length; i++) {
    if (/^  \S/.test(lines[i])) break;
    if (/^    image:/.test(lines[i])) images.push(lines[i].trim());
  }
  return images;
};

test('dev overlay resolves the api service to the development tag', () => {
  const images = serviceImageLines(read('docker-compose.dev.yml'), 'api');
  assert.equal(images.length, 1, 'dev overlay declares exactly one api image');
  assert.doesNotMatch(images[0], /API_IMAGE_REF/, 'dev api image ignores the production pin');
  assert.match(images[0], /\$\{REGISTRY\}\/\$\{API_IMAGE_NAME:-sentropic-api\}:dev-\$\{API_VERSION:-latest\}/,
    'dev api image carries the development tag, never the production tag');
});

// One image name carrying every target is what makes a local development build
// read as the shipped artifact: `TARGET=development` built last owns the
// production tag. The dev compose path must therefore stamp `dev-<version>`
// whatever the production tag is (TEST-img L1).
const PRODUCTION = { 'sentropic-api': 'api-version', 'sentropic-ui': 'ui-version' };
const devEnv = {
  REGISTRY: 'ghcr.io/rhanka',
  API_IMAGE_NAME: 'sentropic-api',
  UI_IMAGE_NAME: 'sentropic-ui',
  API_VERSION: PRODUCTION['sentropic-api'],
  UI_VERSION: PRODUCTION['sentropic-ui'],
  TARGET: 'development',
};

const interpolate = (text, env) =>
  text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => env[name] ?? fallback ?? '');

const serviceBlock = (text, service) => {
  const lines = text.split('\n');
  const header = lines.findIndex((line) => line === `  ${service}:`);
  if (header === -1) return [];
  const block = [];
  for (let i = header + 1; i < lines.length && !/^  \S/.test(lines[i]); i++) block.push(lines[i]);
  return block;
};

const declaredServices = (text) => text.split('\n')
  .filter((line) => /^  [A-Za-z0-9_-]+:$/.test(line))
  .map((line) => line.slice(2, -1));

// Compose merge: a scalar declared by a later file replaces the earlier value.
const declaredValue = (files, service, pattern) => files
  .map((text) => serviceBlock(text, service).filter((line) => pattern.test(line)).at(-1))
  .filter(Boolean)
  .at(-1)
  ?.replace(pattern, '')
  .trim();

const splitTag = (image) => {
  const index = image.lastIndexOf(':');
  return index === -1 ? { repo: image, tag: 'latest' } : { repo: image.slice(0, index), tag: image.slice(index + 1) };
};

test('development targets in the dev compose path never answer to a production tag', () => {
  const files = [read('docker-compose.yml'), read('docker-compose.dev.yml')];
  const offenders = [];
  for (const service of new Set(files.flatMap(declaredServices))) {
    const image = declaredValue(files, service, /^    image:\s*/);
    if (!image || interpolate(declaredValue(files, service, /^      target:\s*/) ?? '', devEnv) !== 'development') continue;
    const { repo, tag } = splitTag(interpolate(image, devEnv));
    const productionTag = PRODUCTION[repo.split('/').pop()];
    if (!productionTag) continue;
    if (tag === productionTag) offenders.push(`${service} builds development under the production tag ${tag}`);
    else if (!tag.startsWith('dev-')) offenders.push(`${service} development tag ${tag} is not dev-prefixed`);
  }
  assert.deepEqual(offenders, [], `a development build must not masquerade as production:\n${offenders.join('\n')}`);
});

test('base and CI overlays retain the production pin for SUT lanes', () => {
  const pinned = [
    ['docker-compose.yml', 'api'],
    ['docker-compose.ci.yml', 'api-sut'],
  ];
  for (const [file, service] of pinned) {
    const images = serviceImageLines(read(file), service);
    assert.ok(images.length > 0, `${file} declares a ${service} image`);
    for (const image of images) {
      assert.match(image, /API_IMAGE_REF/, `${file}: ${image} keeps the production pin`);
    }
  }
});
