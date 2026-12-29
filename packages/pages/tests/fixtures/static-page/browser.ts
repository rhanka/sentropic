import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright-core';

const exec = promisify(execFile);
const browserPackages = ['chromium-headless-shell=149.0.7827.53-r0', 'font-dejavu=2.37-r6'] as const;
const rootFormatVersion = 1;
const rootDirName = `root-v${rootFormatVersion}`;
// Extractions normally finish in ~15-20 s (and DB tests time out at 240 s), so
// a staging directory whose mtime is older than 30 min without activity cannot
// belong to a live installer. Live installers touch their staging dir during
// download/extract progress (and on a periodic heartbeat) so mtime reflects
// activity rather than creation time.
const defaultMaxStagingAgeMs = 30 * 60 * 1000;
const defaultStagingTouchIntervalMs = 5 * 60 * 1000;
const inFlightRoots = new Map<string, Promise<string>>();

export async function touchStagingDir(staging: string): Promise<void> {
  const now = new Date();
  await utimes(staging, now, now).catch(() => {});
}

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

async function isReady(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function isExpired(path: string, now: number, maxAgeMs: number): Promise<boolean> {
  try {
    const info = await stat(path);
    return now - info.mtimeMs >= maxAgeMs;
  } catch {
    return false;
  }
}

// Reclaim staging dirs left behind if a previous installer died (e.g. SIGKILL/OOM)
// before its finally block ran. Because each dir carries its creator PID and a
// unique mkdtemp suffix, removing a dir whose PID returns ESRCH never races with
// a live installer (even after PID reuse, which allocates a new suffix). To avoid
// pinning an orphaned dir indefinitely after PID reuse, also reclaim staging dirs
// older than maxStagingAgeMs regardless of the PID check.
async function sweepDeadStagingDirs(cacheDir: string, maxStagingAgeMs: number): Promise<void> {
  let entries;
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^staging-(\d+)-/.exec(entry.name);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    if (pid === process.pid) continue;
    const entryPath = join(cacheDir, entry.name);
    if (isProcessAlive(pid) && !await isExpired(entryPath, now, maxStagingAgeMs)) continue;
    await rm(entryPath, { recursive: true, force: true }).catch(() => {});
  }
}

// Keep only non-empty https:// lines from `apk fetch --simulate` stdout:
// interior blank lines or warning lines would otherwise reach fetch() and
// throw `TypeError: Failed to parse URL from ''`.
export function filterPackageUrls(stdout: string): string[] {
  return stdout.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('https://') && !/\/(?:python3|pyc)-/.test(line));
}

async function extractBrowserPackages(
  staging: string,
  stagedRoot: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const packagesDir = join(staging, 'packages');
  await mkdir(packagesDir);
  const { stdout } = await exec('apk', [
    '--no-cache', 'fetch', '--recursive', '--url', '--simulate',
    ...browserPackages,
  ], { cwd: packagesDir, signal });
  await touchStagingDir(staging);
  const urls = filterPackageUrls(stdout);
  const packages = [];
  for (let start = 0; start < urls.length; start += 10) {
    packages.push(...await Promise.all(urls.slice(start, start + 10).map((url) => downloadPackage(url, packagesDir, signal))));
    await touchStagingDir(staging);
  }
  await exec('apk', ['extract', '--no-chown', '--destination', stagedRoot, ...packages], { signal });
  await rm(packagesDir, { recursive: true, force: true });
}

export interface EnsureBrowserRootOptions {
  cacheDir: string;
  extract: (staging: string, stagedRoot: string, signal: AbortSignal | undefined) => Promise<void>;
  signal?: AbortSignal;
}

// Lock-free cross-process publish: every installer that finds no ready root
// extracts into its own PID-tagged staging directory under cacheDir, writes
// `.ready` inside the staged root, and atomically publishes via
// rename(stagedRoot, root). Because a published root is versioned (root-v1),
// non-empty, and never deleted, a racing loser's rename fails with
// EEXIST/ENOTEMPTY; the loser discards only its own staging dir and uses the
// existing published root (or fails explicitly if root has no `.ready`).
export async function publishBrowserRootAt({ cacheDir, extract, signal }: EnsureBrowserRootOptions): Promise<string> {
  const root = join(cacheDir, rootDirName);
  const readyFile = join(root, '.ready');

  await sweepDeadStagingDirs(cacheDir, defaultMaxStagingAgeMs);
  if (await isReady(readyFile)) return root;
  if (signal?.aborted) throw signal.reason ?? new Error('Browser setup aborted');

  await mkdir(cacheDir, { recursive: true });
  const staging = await mkdtemp(join(cacheDir, `staging-${process.pid}-`));
  const heartbeat = setInterval(() => {
    void touchStagingDir(staging);
  }, defaultStagingTouchIntervalMs);
  heartbeat.unref?.();
  try {
    const stagedRoot = join(staging, 'root');
    await mkdir(stagedRoot);
    await extract(staging, stagedRoot, signal);
    await writeFile(join(stagedRoot, '.ready'), 'ok\n');
    try {
      await rename(stagedRoot, root);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY') {
        if (await isReady(readyFile)) return root;
        throw new Error(
          `Browser cache root "${root}" already exists and is non-empty without "${readyFile}". ` +
          `Remove "${root}" manually (or clear "${cacheDir}") and retry.`,
          { cause },
        );
      }
      throw cause;
    }
    return root;
  } finally {
    clearInterval(heartbeat);
    await rm(staging, { recursive: true, force: true });
  }
}

// In-process single-flight around publishBrowserRootAt: all callers targeting
// the same versioned root in one process await a single extraction, bounding
// cold-start tmpfs duplication to the worker process count. The map entry is
// cleared in finally so a failure never poisons later calls and settled callers
// still sweep dead staging dirs on the fast path.
export async function ensureBrowserRootAt(options: EnsureBrowserRootOptions): Promise<string> {
  const rootKey = resolve(options.cacheDir, rootDirName);
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('Browser setup aborted');
  const existing = inFlightRoots.get(rootKey);
  if (existing) return existing;
  const pending = publishBrowserRootAt(options).finally(() => {
    if (inFlightRoots.get(rootKey) === pending) {
      inFlightRoots.delete(rootKey);
    }
  });
  inFlightRoots.set(rootKey, pending);
  return pending;
}

async function ensureBrowserRoot(signal: AbortSignal | undefined): Promise<string> {
  const cacheKey = createHash('sha256').update(browserPackages.join('\n')).digest('hex').slice(0, 12);
  const uid = process.getuid?.() ?? 'user';
  const cacheDir = join(tmpdir(), `pages-browser-${uid}-${cacheKey}`);
  return ensureBrowserRootAt({ cacheDir, extract: extractBrowserPackages, signal });
}

export async function browserOptions(t: TestContext): Promise<LaunchOptions> {
  // Pages opens in the language of the browser: the suites expect French unless they choose.
  const args = ['--accept-lang=fr-FR'];
  if (process.env.PAGES_TEST_CHROMIUM) return { executablePath: process.env.PAGES_TEST_CHROMIUM, args };
  if (process.platform !== 'linux' || !await access('/etc/alpine-release').then(() => true, () => false)) return { args };

  // The Wave 0 runner is an unprivileged Alpine container whose TMPDIR is a
  // RAM-backed tmpfs under the container memory cap. Unpack the pinned browser
  // once per container and share it read-only across calls and workers instead
  // of keeping a separate ~880 MiB copy (plus .apk archives) per launch.
  const root = await ensureBrowserRoot(t.signal);
  const fontDir = await mkdtemp(join(tmpdir(), 'pages-font-cache-'));
  t.after(() => rm(fontDir, { recursive: true, force: true }));
  const fonts = join(fontDir, 'fonts.conf');
  await writeFile(fonts, `<?xml version="1.0"?><fontconfig><dir>${root}/usr/share/fonts</dir><cachedir>${fontDir}/cache</cachedir></fontconfig>`);
  return {
    executablePath: join(root, 'usr/lib/chromium/chromium-headless-shell'),
    args,
    env: {
      ...process.env,
      LD_LIBRARY_PATH: ['lib', 'usr/lib', 'usr/lib/chromium', 'usr/lib/pulseaudio']
        .map((path) => join(root, path)).join(':'),
      FONTCONFIG_FILE: fonts,
      XKB_CONFIG_ROOT: join(root, 'usr/share/X11/xkb'),
    },
  };
}
