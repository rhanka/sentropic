// One-time Alpine Chromium extraction for `make test-pages` (wiring helper).
// Browser tests call browserOptions() per launch, which re-downloads the
// pinned headless shell every time. This helper extracts it once and prints
// shell exports (PAGES_TEST_CHROMIUM and library paths) for `eval`.
// No-op when PAGES_TEST_CHROMIUM is already set or the image is not Alpine.
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const alpine = await access('/etc/alpine-release').then(() => true, () => false);
if (process.env.PAGES_TEST_CHROMIUM || !alpine) process.exit(0);

async function download(url, directory) {
  let last;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetch(url);
      if (!response.ok || !response.body) throw new Error(`download failed (${response.status})`);
      const path = join(directory, basename(url));
      await pipeline(Readable.fromWeb(response.body), createWriteStream(path));
      return path;
    } catch (cause) { last = cause; await new Promise((r) => setTimeout(r, 200 * 2 ** attempt)); }
  }
  throw last;
}

const directory = await mkdtemp(join(tmpdir(), 'pages-chromium-'));
const root = join(directory, 'root');
await mkdir(root);
const { stdout } = await exec('apk', ['--no-cache', 'fetch', '--recursive', '--url', '--simulate',
  'chromium-headless-shell=149.0.7827.53-r0', 'font-dejavu=2.37-r6'], { cwd: directory });
const urls = stdout.trim().split('\n').filter((u) => u && !/\/(?:python3|pyc)-/.test(u));
const packages = [];
for (let i = 0; i < urls.length; i += 10) packages.push(...await Promise.all(urls.slice(i, i + 10).map((u) => download(u, directory))));
await exec('apk', ['extract', '--no-chown', '--destination', root, ...packages]);
const fonts = join(directory, 'fonts.conf');
await writeFile(fonts, `<?xml version="1.0"?><fontconfig><dir>${root}/usr/share/fonts</dir><cachedir>${directory}/font-cache</cachedir></fontconfig>`);
const lib = [join(root, 'usr/lib'), join(root, 'lib'), join(root, 'usr/lib/chromium'), join(root, 'usr/lib/pulseaudio')].join(':');
const q = (v) => `'${v.replaceAll("'", "'\\''")}'`;
process.stdout.write([
  `export PAGES_TEST_CHROMIUM=${q(join(root, 'usr/lib/chromium/chromium-headless-shell'))}`,
  `export LD_LIBRARY_PATH=${q(process.env.LD_LIBRARY_PATH ? `${lib}:${process.env.LD_LIBRARY_PATH}` : lib)}`,
  `export FONTCONFIG_FILE=${q(fonts)}`,
  `export XKB_CONFIG_ROOT=${q(join(root, 'usr/share/X11/xkb'))}`,
].join('\n') + '\n');
