import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32, createZipReader } from '../server/adapters/zip.ts';
import {
  createPageStore,
  createReleaseReader,
  createS3Clients,
  createS3ClientsFromEnv,
  releaseFileKey,
  signS3Request,
  userKeyFor,
  type S3Config,
} from '../server/adapters/s3.ts';
import type { PageMetadata, ReleaseFile, SiteActor } from '../server/ports.ts';
import { seedV0Page } from './fixtures/v0/page.ts';
import { FakeS3Store, createFakeS3Fetch } from './fixtures/v0/s3.ts';

const encoder = new TextEncoder();

const ENDPOINT = 'https://s3.test';
const REGION = 'fr-test-1';
const BUCKET = 'test-bucket';
const PREFIX = 'preprod';
const WRITER_KEY = 'WRITERKEY';
const READER_KEY = 'READERKEY';

const baseConfig: S3Config = {
  endpoint: ENDPOINT,
  region: REGION,
  bucket: BUCKET,
  prefix: PREFIX,
  writer: { accessKey: WRITER_KEY, secretKey: 'writer-secret' },
  reader: { accessKey: READER_KEY, secretKey: 'reader-secret' },
};

const setup = () => {
  const fake = new FakeS3Store();
  const fetchFn = createFakeS3Fetch(fake, {
    endpoint: ENDPOINT,
    bucket: BUCKET,
    writerKey: WRITER_KEY,
    readerKey: READER_KEY,
  });
  const clients = createS3Clients(baseConfig, fetchFn);
  const pages = createPageStore(clients.writer, { prefix: PREFIX, maxPagesPerUser: 50 });
  return { fake, fetchFn, clients, pages };
};

const actor = (overrides: Partial<SiteActor> = {}): SiteActor => ({
  iss: 'https://auth.test',
  sub: 'user-1',
  email: 'user@example.com',
  emailVerified: true,
  name: 'User One',
  exp: 9_999_999_999,
  admin: false,
  ...overrides,
});

const PAGE_ID = '11111111-1111-4111-8111-111111111111';
const RELEASE_ID = '22222222-2222-4222-8222-222222222222';

const releaseFile = (path: string, text: string): ReleaseFile => ({
  path,
  mime: path.endsWith('.html') ? 'text/html' : 'text/css',
  size: encoder.encode(text).length,
  bytes: encoder.encode(text),
});

const pageMeta = (overrides: Partial<PageMetadata> = {}): PageMetadata => ({
  id: PAGE_ID,
  title: 'Dossier',
  createdAt: '2026-11-30T10:00:00.000Z',
  ownerIss: 'https://auth.test',
  ownerSub: 'user-1',
  ownerEmail: 'user@example.com',
  ownerName: 'User One',
  releaseId: RELEASE_ID,
  files: [{ path: 'index.html', mime: 'text/html', size: 12 }],
  ...overrides,
});

test('v0-s3 signs requests like the repo reference SigV4 signer', () => {
  // Golden signatures verified byte-for-byte against the `Fk` signer in
  // deploy/keynote-feedbacks/server.mjs. Unlike the terse AWS doc example,
  // both signers always cover `x-amz-content-sha256`.
  const put = signS3Request({
    method: 'PUT',
    url: 'https://s3.test/test-bucket/preprod/pages/p/meta.json',
    region: 'fr-test-1',
    accessKey: 'WAK',
    secretKey: 'wsecret',
    payload: encoder.encode('{}'),
    amzDate: '20261130T101500Z',
  });
  assert.equal(
    put.authorization,
    'AWS4-HMAC-SHA256 Credential=WAK/20261130/fr-test-1/s3/aws4_request, ' +
    'SignedHeaders=host;x-amz-content-sha256;x-amz-date, ' +
    'Signature=95e57c91b7b8385627971346a671b5220172cbe4d2ac774fdd6648c8f9fb16a8',
  );
  const get = signS3Request({
    method: 'GET',
    url: 'http://examplebucket.s3.amazonaws.com/',
    query: [['location', '']],
    region: 'us-east-1',
    accessKey: 'AKIDEXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    headers: { Range: 'bytes=0-9' },
    amzDate: '20130524T000000Z',
  });
  assert.equal(
    get.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
    'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
    'Signature=ced313228e287d65307d53797ccda6843bc13d398193a9d2a4fea25224d0a517',
  );
});

test('v0-s3 derives user keys as sha256(iss + NUL + sub) hex', () => {
  const expected = createHash('sha256')
    .update('https://auth.test', 'utf8')
    .update(String.fromCharCode(0))
    .update('user-1', 'utf8')
    .digest('hex');
  assert.equal(userKeyFor('https://auth.test', 'user-1'), expected);
  assert.match(userKeyFor('https://auth.test', 'user-1'), /^[0-9a-f]{64}$/);
  assert.notEqual(userKeyFor('https://auth.test', 'user-1'), userKeyFor('https://auth.test', 'user-2'));
});

test('v0-s3 raw reads use the reader key only', async () => {
  const { clients, fetchFn, fake } = setup();
  await fake.put(releaseFileKey(PREFIX, PAGE_ID, RELEASE_ID, 'index.html'), {
    contentType: 'text/html',
    bytes: encoder.encode('<h1>hi</h1>'),
  });
  const file = await clients.reader.getFile(PAGE_ID, RELEASE_ID, 'index.html');
  assert.equal(new TextDecoder().decode(file?.bytes), '<h1>hi</h1>');
  const gets = fetchFn.requests.filter((request) => request.op === 'GET');
  assert.equal(gets.length, 1);
  assert.equal(gets[0].accessKey, READER_KEY);
  assert.equal(gets[0].key, `${PREFIX}/pages/${PAGE_ID}/releases/${RELEASE_ID}/files/index.html`);
});

test('v0-s3 lists only keys under the tier and the given nonempty prefix', async () => {
  const { clients, fake } = setup();
  await fake.put(`${PREFIX}/pages/a/meta.json`, { contentType: 'application/json', bytes: encoder.encode('{}') });
  await fake.put(`${PREFIX}/other/x`, { contentType: 'text/plain', bytes: encoder.encode('x') });
  assert.deepEqual(await clients.writer.list('pages/'), [`${PREFIX}/pages/a/meta.json`]);
  await assert.rejects(() => clients.writer.list(''), /nonempty/);
});

test('v0-s3 head reports sizes and null on missing keys', async () => {
  const { clients, fake } = setup();
  await fake.put(`${PREFIX}/pages/a/meta.json`, { contentType: 'application/json', bytes: encoder.encode('{}') });
  assert.equal((await clients.writer.head(`${PREFIX}/pages/a/meta.json`))?.size, 2);
  assert.equal(await clients.writer.head(`${PREFIX}/pages/missing.json`), null);
  assert.equal(await clients.writer.get(`${PREFIX}/pages/missing.json`), null);
});

test('v0-s3 lists only the caller pages, admins list everything', async () => {
  const { pages, fake } = setup();
  await seedV0Page(fake, PREFIX, pageMeta(), [releaseFile('index.html', '<h1>a</h1>')]);
  await seedV0Page(fake, PREFIX,
    pageMeta({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Other', ownerSub: 'user-9', ownerEmail: 'nine@example.com' }),
    [releaseFile('index.html', '<h1>nine</h1>')],
  );
  assert.deepEqual((await pages.listPages(actor())).map((row) => row.id), [PAGE_ID]);
  await assert.rejects(() => pages.listAllPages(actor()), /Admin/);
  const all = await pages.listAllPages(actor({ admin: true }));
  assert.deepEqual(all.map((row) => row.id).sort(), [PAGE_ID, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'].sort());
});

test('v0-s3 lists the newest publication first and reads one summary per page', async () => {
  const { pages, fake } = setup();
  const ids = [1, 2, 3].map((n) => `${n}`.repeat(8) + '-1111-4111-8111-111111111111');
  // Page 2 was stored before the field existed: it counts from its creation date.
  for (const [id, createdAt, lastPublishedAt] of [
    [ids[0], '2026-11-01T10:00:00.000Z', '2026-12-20T10:00:00.000Z'],
    [ids[1], '2026-12-10T10:00:00.000Z', undefined],
    [ids[2], '2026-11-05T10:00:00.000Z', '2026-11-06T10:00:00.000Z'],
  ] as const) {
    await pages.publishPage(pageMeta({ id, createdAt, ...(lastPublishedAt && { lastPublishedAt }) }), [releaseFile('index.html', '<h1>a</h1>')]);
  }
  fake.ops.length = 0;
  const rows = await pages.listPages(actor());
  assert.deepEqual(rows.map((row) => [row.id, row.lastPublishedAt]),
    [[ids[0], '2026-12-20T10:00:00.000Z'], [ids[1], undefined], [ids[2], '2026-11-06T10:00:00.000Z']]);
  assert.deepEqual(fake.ops.map(({ op }) => op).sort(), ['get', 'get', 'get', 'list']);
});

test('v0-s3 getFile validates ids and paths', async () => {
  const { clients } = setup();
  assert.equal(await clients.reader.getFile(PAGE_ID, RELEASE_ID, 'index.html'), null);
  await assert.rejects(() => clients.reader.getFile(PAGE_ID, RELEASE_ID, '../escape.html'), /outside/);
  await assert.rejects(() => clients.reader.getFile(PAGE_ID, RELEASE_ID, 'a\\escape.html'), /outside/);
  await assert.rejects(() => clients.reader.getFile('', RELEASE_ID, 'index.html'), /outside/);
  const direct = createReleaseReader({
    endpoint: ENDPOINT,
    region: REGION,
    bucket: BUCKET,
    prefix: PREFIX,
    accessKey: READER_KEY,
    secretKey: 'reader-secret',
    fetchFn: createFakeS3Fetch(new FakeS3Store(), {
      endpoint: ENDPOINT,
      bucket: BUCKET,
      writerKey: WRITER_KEY,
      readerKey: READER_KEY,
    }),
  });
  assert.equal(await direct.getFile(PAGE_ID, RELEASE_ID, 'index.html'), null);
});

test('v0-s3 scrubs injected secrets from the environment after building clients', () => {
  const names = [
    'S3_ENDPOINT',
    'S3_REGION',
    'S3_BUCKET',
    'S3_PREFIX',
    'S3_WRITER_ACCESS_KEY',
    'S3_WRITER_SECRET_KEY',
    'S3_READER_ACCESS_KEY',
    'S3_READER_SECRET_KEY',
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const name of names) saved.set(name, process.env[name]);
  const { fetchFn } = setup();
  try {
    process.env.S3_ENDPOINT = ENDPOINT;
    process.env.S3_REGION = REGION;
    process.env.S3_BUCKET = BUCKET;
    process.env.S3_PREFIX = PREFIX;
    process.env.S3_WRITER_ACCESS_KEY = WRITER_KEY;
    process.env.S3_WRITER_SECRET_KEY = 'writer-secret';
    process.env.S3_READER_ACCESS_KEY = READER_KEY;
    process.env.S3_READER_SECRET_KEY = 'reader-secret';
    const clients = createS3ClientsFromEnv(process.env, fetchFn);
    assert.equal(clients.prefix, PREFIX);
    assert.equal(process.env.S3_WRITER_SECRET_KEY, undefined);
    assert.equal(process.env.S3_READER_SECRET_KEY, undefined);
    assert.equal(process.env.S3_ENDPOINT, ENDPOINT);
  } finally {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.throws(() => createS3ClientsFromEnv({}), /Missing S3 configuration/);
});

// --- Hardened ZIP unpack ---

type BuildEntry = {
  name: string;
  data: Uint8Array;
  method?: 0 | 8 | 12;
  unixMode?: number;
  encrypted?: boolean;
  descriptor?: boolean;
  badCrc?: boolean;
  badLocalMethod?: boolean;
  /** Override the central directory (and descriptor) unpacked size with a lie. */
  lieSize?: number;
};

const le16 = (value: number): Uint8Array => {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
};

const le32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
};

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const buildZip = (entries: BuildEntry[]): Uint8Array => {
  const files: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const directory = entry.name.endsWith('/');
    const name = encoder.encode(entry.name);
    const method = entry.method ?? 0;
    const plain = entry.data;
    const comp = method === 8 ? deflateRawSync(plain) : plain;
    const crc = entry.badCrc ? crc32(plain) ^ 0xffffffff : crc32(plain);
    const uncompSize = entry.lieSize ?? plain.length;
    const unixMode = entry.unixMode ?? (directory ? 0o040755 : 0o100644);
    let flags = 0x800;
    if (entry.encrypted) flags |= 0x01;
    if (entry.descriptor) flags |= 0x08;
    const localMethod = entry.badLocalMethod ? (method === 0 ? 8 : 0) : method;
    const local = concatBytes(
      le32(0x04034b50),
      le16(20),
      le16(flags),
      le16(localMethod),
      le16(0),
      le16(0x23),
      le32(entry.descriptor ? 0 : crc),
      le32(entry.descriptor ? 0 : comp.length),
      le32(entry.descriptor ? 0 : uncompSize),
      le16(name.length),
      le16(0),
      name,
      comp,
      ...(entry.descriptor
        ? [le32(0x08074b50), le32(crc), le32(comp.length), le32(uncompSize)]
        : []),
    );
    centrals.push(concatBytes(
      le32(0x02014b50),
      le16(0x031e),
      le16(20),
      le16(flags),
      le16(method),
      le16(0),
      le16(0x23),
      le32(crc),
      le32(comp.length),
      le32(uncompSize),
      le16(name.length),
      le16(0),
      le16(0),
      le16(0),
      le16(0),
      le32(unixMode << 16),
      le32(offset),
      name,
    ));
    files.push(local);
    offset += local.length;
  }
  const cd = concatBytes(...centrals);
  return concatBytes(
    ...files,
    cd,
    le32(0x06054b50),
    le16(0),
    le16(0),
    le16(entries.length),
    le16(entries.length),
    le32(cd.length),
    le32(offset),
    le16(0),
  );
};

const zipReader = createZipReader();

const htmlFile = (name: string, text: string): BuildEntry => ({
  name,
  data: encoder.encode(text),
  method: 0,
});

test('v0-zip unpacks stored and deflated entries with directories', async () => {
  const archive = buildZip([
    htmlFile('index.html', '<h1>hi</h1>'),
    { name: 'assets/', data: new Uint8Array(0), method: 0 },
    { name: 'assets/app.js', data: encoder.encode('console.log(1)'), method: 8 },
  ]);
  const files = await zipReader.read(archive);
  assert.deepEqual(files.map((file) => file.path), ['index.html', 'assets/app.js']);
  assert.equal(files[0].mime, 'text/html');
  assert.equal(files[1].mime, 'text/javascript');
  assert.equal(new TextDecoder().decode(files[0].bytes), '<h1>hi</h1>');
  assert.equal(new TextDecoder().decode(files[1].bytes), 'console.log(1)');
  assert.equal(files[0].size, files[0].bytes.length);
});

test('v0-zip round-trips entries behind a data descriptor', async () => {
  const archive = buildZip([
    htmlFile('index.html', '<h1>hi</h1>'),
    { name: 'assets/a.css', data: encoder.encode('h1{}'), method: 8, descriptor: true },
  ]);
  const files = await zipReader.read(archive);
  assert.equal(new TextDecoder().decode(files[1].bytes), 'h1{}');
});

test('v0-zip reports a truncated signed data descriptor as a validation error', async () => {
  const archive = buildZip([{ ...htmlFile('index.html', 'x'), descriptor: true }]);
  const end = archive.length - 22;
  const central = new DataView(archive.buffer).getUint32(end + 16, true);
  const truncated = concatBytes(archive.subarray(0, central - 4), archive.subarray(central));
  new DataView(truncated.buffer).setUint32(end - 4 + 16, central - 4, true);
  await assert.rejects(zipReader.read(truncated), /truncated data descriptor/);
});

test('v0-zip rejects a declared central-directory size that differs from its entries', async () => {
  const archive = buildZip([htmlFile('index.html', 'x')]);
  const view = new DataView(archive.buffer);
  const sizeOffset = archive.length - 22 + 12;
  view.setUint32(sizeOffset, view.getUint32(sizeOffset, true) - 1, true);
  await assert.rejects(zipReader.read(archive), /central directory size/);
});

test('v0-zip detects overlapping descriptors even when both files are empty', async () => {
  const empty = { name: 'empty.css', data: new Uint8Array(), descriptor: true };
  const archive = buildZip([htmlFile('index.html', 'x'), empty, empty]);
  const view = new DataView(archive.buffer);
  const central = view.getUint32(archive.length - 22 + 16, true);
  const firstEmpty = central + 46 + 'index.html'.length;
  const secondEmpty = firstEmpty + 46 + empty.name.length;
  view.setUint32(secondEmpty + 42, view.getUint32(firstEmpty + 42, true), true);
  await assert.rejects(zipReader.read(archive), /entries overlap/);
});

test('v0-zip requires directory entries to be empty and stored', async () => {
  for (const directory of [
    { name: 'assets/', data: encoder.encode('unexpected'), lieSize: 0 },
    { name: 'assets/', data: new Uint8Array(), method: 12 as const },
  ]) {
    await assert.rejects(zipReader.read(buildZip([htmlFile('index.html', 'x'), directory])), /directory.*empty and stored/);
  }
});

test('v0-zip requires a root index.html', async () => {
  await assert.rejects(() => zipReader.read(buildZip([htmlFile('nested/index.html', 'x')])), /index\.html/);
  await assert.rejects(() => zipReader.read(buildZip([])), /index\.html/);
});

test('v0-zip rejects zip-slip, absolute and backslash paths', async () => {
  for (const name of ['../escape.html', '/escape.html', 'a\\escape.html', 'a/../x.html']) {
    await assert.rejects(() => zipReader.read(buildZip([htmlFile('index.html', 'x'), htmlFile(name, 'x')])), /outside/, name);
  }
});

test('v0-zip rejects symlinks, special files and encrypted entries', async () => {
  await assert.rejects(
    () => zipReader.read(buildZip([htmlFile('index.html', 'x'), { ...htmlFile('link.html', 'x'), unixMode: 0o120777 }])),
    /regular files/,
  );
  await assert.rejects(
    () => zipReader.read(buildZip([{ ...htmlFile('index.html', 'x'), encrypted: true }])),
    /Encrypted/,
  );
});

test('v0-zip rejects unsupported methods and duplicate paths', async () => {
  await assert.rejects(
    () => zipReader.read(buildZip([htmlFile('index.html', 'x'), {
      name: 'assets/a.js',
      data: encoder.encode('x'),
      method: 12,
    }])),
    /method 12/,
  );
  await assert.rejects(
    () => zipReader.read(buildZip([htmlFile('index.html', 'x'), htmlFile('index.html', 'y')])),
    /unique/,
  );
});

test('v0-zip rejects bad CRCs, truncation and header mismatches', async () => {
  const good = buildZip([htmlFile('index.html', '<h1>hi</h1>')]);
  await assert.rejects(
    () => zipReader.read(buildZip([{ ...htmlFile('index.html', '<h1>hi</h1>'), badCrc: true }])),
    /CRC-32/,
  );
  await assert.rejects(() => zipReader.read(good.subarray(0, good.length - 10)), /truncat|signature|central/);
  await assert.rejects(
    () => zipReader.read(buildZip([{ ...htmlFile('index.html', 'x'), badLocalMethod: true }])),
    /disagree/,
  );
  await assert.rejects(() => zipReader.read(new Uint8Array([1, 2, 3])), /Not a ZIP/);
  await assert.rejects(() => zipReader.read(new Uint8Array(0)), /Not a ZIP/);
});

test('v0-zip caps real inflated bytes, never trusting header sizes', async () => {
  const bomb = buildZip([
    htmlFile('index.html', '<h1>hi</h1>'),
    {
      name: 'bomb.css',
      data: new Uint8Array(33 * 1024 * 1024),
      method: 8,
      descriptor: true,
      lieSize: 64,
    },
  ]);
  assert.ok(bomb.length < 1024 * 1024);
  await assert.rejects(() => zipReader.read(bomb), /budget/);
});

test('v0-zip enforces file, release and request caps', async () => {
  const big = buildZip([htmlFile('index.html', 'x'), {
    name: 'assets/big.css',
    data: new Uint8Array(32 * 1024 * 1024 + 1),
    method: 0,
  }]);
  await assert.rejects(() => zipReader.read(big), /32 MiB|budget/);
  const entries: BuildEntry[] = [htmlFile('index.html', 'x')];
  for (let i = 0; i < 5; i += 1) {
    entries.push({ name: `assets/${i}.css`, data: new Uint8Array(14 * 1024 * 1024), method: 0 });
  }
  await assert.rejects(() => zipReader.read(buildZip(entries)), /64 MiB/);
  await assert.rejects(() => zipReader.read(new Uint8Array(64 * 1024 * 1024 + 1)), /exceeds 64 MiB/);
});
