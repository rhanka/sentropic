import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright-core';

const exec = promisify(execFile);

// Transient Alpine CDN failures (`TypeError: fetch failed`) flake the single
// browser download that every Chromium test depends on. Retry the package
// fetch on network errors and retryable HTTP statuses with capped backoff,
// aborting immediately when the test signal fires.
async function downloadPackage(url: string, directory: string, signal: AbortSignal | undefined): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error(`Browser package download aborted for ${url}`);
    try {
      const response = await fetch(url, { signal });
      if (!response.ok || !response.body) {
        const status = response.status;
        if (status === 429 || status >= 500) {
          lastError = new Error(`Browser package download failed (${status}) for ${url}`);
        } else {
          throw new Error(`Browser package download failed (${status}) for ${url}`);
        }
      } else {
        const path = join(directory, basename(url));
        await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(path), {
          signal,
        });
        return path;
      }
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      // Non-transient download failures (e.g. a 404 for a mis-pinned
      // version) throw above and must not be retried.
      if (cause instanceof Error && /^Browser package download failed \((?!429|5)/.test(cause.message)) throw cause;
      lastError = cause;
    }
    if (attempt < 3) {
      await delay(200 * 2 ** attempt, undefined, { signal }).catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Browser package download failed for ${url}`);
}

export async function browserOptions(t: TestContext): Promise<LaunchOptions> {
  if (process.env.PAGES_TEST_CHROMIUM) return { executablePath: process.env.PAGES_TEST_CHROMIUM };
  if (process.platform !== 'linux' || !await access('/etc/alpine-release').then(() => true, () => false)) return {};

  // The Wave 0 runner is an unprivileged Alpine container. Verify and unpack
  // its native browser in a private test directory, without changing the image.
  const directory = await mkdtemp(join(tmpdir(), 'pages-browser-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root');
  await mkdir(root);
  const { stdout } = await exec('apk', [
    '--no-cache', 'fetch', '--recursive', '--url', '--simulate',
    'chromium-headless-shell=149.0.7827.53-r0', 'font-dejavu=2.37-r6',
  ], { cwd: directory, signal: t.signal });
  const urls = stdout.trim().split('\n').filter((url) => !/\/(?:python3|pyc)-/.test(url));
  const packages = [];
  for (let start = 0; start < urls.length; start += 10) {
    packages.push(...await Promise.all(urls.slice(start, start + 10).map((url) => downloadPackage(url, directory, t.signal))));
  }
  await exec('apk', ['extract', '--no-chown', '--destination', root, ...packages], { signal: t.signal });
  const fonts = join(directory, 'fonts.conf');
  await writeFile(fonts, `<?xml version="1.0"?><fontconfig><dir>${root}/usr/share/fonts</dir><cachedir>${directory}/font-cache</cachedir></fontconfig>`);
  return {
    executablePath: join(root, 'usr/lib/chromium/chromium-headless-shell'),
    env: {
      ...process.env,
      LD_LIBRARY_PATH: ['lib', 'usr/lib', 'usr/lib/chromium', 'usr/lib/pulseaudio']
        .map((path) => join(root, path)).join(':'),
      FONTCONFIG_FILE: fonts,
      XKB_CONFIG_ROOT: join(root, 'usr/share/X11/xkb'),
    },
  };
}
