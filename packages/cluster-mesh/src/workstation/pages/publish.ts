// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { field, PagesError, record, type PagesClient } from './client.js';

// The Pages artifact profile is the final authority for admissible assets.
const MIME = new Map([
  ['.html', 'text/html'], ['.css', 'text/css'], ['.js', 'text/javascript'], ['.mjs', 'text/javascript'],
  ['.json', 'application/json'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
]);
const RESERVED = new Set(['api', '__artifacts', '__reader', 'livez', 'health', '_reader']);
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

interface SiteFile {
  source: string;
  path: string;
  stat: Stats;
  mimeType: string;
}

async function siteFiles(path: string): Promise<SiteFile[]> {
  const root = resolve(path);
  if (await realpath(path) !== root) throw new PagesError('Bundle paths must not contain symbolic links.');
  const files: SiteFile[] = [];
  let total = 0;
  async function visit(source: string, path: string): Promise<void> {
    if (path && (/[\\%?#:\u0000-\u001f\u007f]/u.test(path) || Buffer.byteLength(path) > 1024 ||
        RESERVED.has(path.split('/')[0]!))) throw new PagesError('Bundle contains a path outside the Pages profile.');
    const stat = await lstat(source);
    if (await realpath(source) !== source) throw new PagesError('Bundle paths must not contain symbolic links.');
    if (stat.isDirectory()) {
      const names = (await readdir(source, { encoding: 'buffer' })).map((bytes) => {
        const name = bytes.toString('utf8');
        if (!Buffer.from(name).equals(bytes)) throw new PagesError('Bundle names must be valid UTF-8.');
        return name;
      });
      for (const name of names.sort()) await visit(join(source, name), path ? `${path}/${name}` : name);
      if (!sameFile(stat, await lstat(source))) throw new PagesError('A bundle directory changed during traversal.');
      return;
    }
    if (!stat.isFile()) throw new PagesError('Supply regular files and directories only.');
    const mimeType = MIME.get(extname(source).toLowerCase());
    if (!mimeType || stat.size === 0) throw new PagesError('Every file must be nonempty and use a Pages asset type.');
    total += stat.size;
    if (files.length === 120 || stat.size > 32 * 1024 ** 2 || total > 64 * 1024 ** 2) {
      throw new PagesError('Bundle exceeds the Pages limit of 120 files, 32 MiB per file or 64 MiB total.');
    }
    files.push({ source, path, stat, mimeType });
  }
  await visit(root, (await lstat(root)).isDirectory() ? '' : 'index.html');
  if (!files.some((file) => file.path === 'index.html' && file.mimeType === 'text/html')) {
    throw new PagesError('Supply an HTML file or a directory containing index.html.');
  }
  return files;
}

function sameFile(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function identifier(input: Record<string, unknown>, name: string): string {
  const id = field(input, name);
  if (!ID.test(id)) throw new PagesError('Invalid Pages identifier.');
  return id;
}

function responseUrl(client: PagesClient, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PagesError('Invalid URL in Pages response.');
  }
  if (url.username || url.password || url.href.includes('#') ||
      (url.protocol !== 'https:' && !client.allowsInsecureLocalUrl(url))) {
    throw new PagesError('Unsafe URL in Pages response.');
  }
  return url;
}

async function stage(client: PagesClient, artifactId: string, { source, path, mimeType, stat }: SiteFile) {
  const { size } = stat;
  if (await realpath(source) !== source) throw new PagesError('A bundle path changed before upload.');
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !sameFile(stat, opened)) throw new PagesError('A bundle file changed before upload.');
    const session = await client.tool('artifacts_create_upload', { artifactId, mimeType, maxSize: size });
    const uploadId = identifier(session, 'uploadId');
    const url = responseUrl(client, field(session, 'uploadUrl'));
    const headers = record(session.requiredHeaders);
    if (session.method !== 'PUT' || session.maxSize !== size || !url.searchParams.get('X-Amz-Signature') ||
        headers['content-length'] !== String(size) || headers['content-type'] !== mimeType ||
        Object.keys(headers).length !== 2) {
      throw new PagesError('Invalid Pages signed upload session.');
    }

    const hash = createHash('sha256');
    let sent = 0;
    const stream = file.createReadStream({ autoClose: false, start: 0, end: size - 1 });
    async function* body() {
      for await (const chunk of stream) {
        hash.update(chunk);
        sent += chunk.length;
        yield chunk;
      }
    }
    try {
      const options: RequestInit & { duplex: 'half' } = {
        method: 'PUT', headers: { 'content-type': mimeType, 'content-length': String(size) }, duplex: 'half',
        redirect: 'error', signal: AbortSignal.timeout(120_000),
        body: body() as unknown as NonNullable<RequestInit['body']>,
      };
      const response = await fetch(url, options);
      await response.body?.cancel();
      if (!response.ok) throw new PagesError(`Pages upload returned HTTP ${response.status}.`);
      if (sent !== size || !sameFile(stat, await file.stat())) throw new PagesError('A bundle file changed during upload.');
    } finally {
      stream.destroy();
    }
    const manifestEntry = { artifactId, uploadId, path, size, mimeType, digest: `sha256:${hash.digest('hex')}` };
    const committed = await client.tool('artifacts_commit_upload', { ...manifestEntry, idempotencyKey: randomUUID() });
    if (committed.state !== 'staged' || Object.entries(manifestEntry).some(([key, value]) => committed[key] !== value)) {
      throw new PagesError('Pages returned a different staged file.');
    }
    return { path, uploadId };
  } finally {
    await file.close();
  }
}

async function verifyRestricted(client: PagesClient, artifactId: string): Promise<void> {
  const access = await client.tool('artifacts_list_access', { artifactId });
  if (access.artifactId !== artifactId || access.accessMode !== 'restricted' || access.canManage !== true ||
      !Array.isArray(access.grants) || access.grants.length !== 0) {
    throw new PagesError(`Artifact ${artifactId} did not pass the restricted, no-grants access check.`);
  }
}

export async function publishPrivate(client: PagesClient, source: string) {
  const files = await siteFiles(source);
  const key = randomUUID();
  const title = (basename(resolve(source)) || 'Local site').slice(0, 160);
  const artifact = await client.tool('artifacts_ensure', { bindingName: `local/${key}`, idempotencyKey: key, title });
  const artifactId = identifier(artifact, 'artifactId');
  if (artifact.created !== true || artifact.currentReleaseId !== null || artifact.isPublic !== false) {
    throw new PagesError('Pages did not create a new private, unpublished artifact.');
  }
  await verifyRestricted(client, artifactId);

  const assets = [];
  for (const file of files) assets.push(await stage(client, artifactId, file));
  await verifyRestricted(client, artifactId);
  const release = await client.tool('artifacts_publish_bundle', {
    artifactId, assets, expectedCurrentReleaseId: null, idempotencyKey: randomUUID(),
  });
  if (release.artifactId !== artifactId) throw new PagesError('Pages returned a release for a different artifact.');
  const releaseId = identifier(release, 'releaseId');
  try {
    await verifyRestricted(client, artifactId);
  } catch {
    throw new PagesError(`Pages created release ${releaseId} for artifact ${artifactId}, but its restricted access could not be verified.`);
  }
  const url = responseUrl(client, field(release, 'stableUrl'));
  if (url.href.includes('?')) throw new PagesError('Pages returned an invalid stable publication URL.');
  return { artifactId, releaseId, url: url.href,
    accessMode: 'restricted', grants: 0 };
}
