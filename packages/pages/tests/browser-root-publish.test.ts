import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureBrowserRootAt, filterPackageUrls, publishBrowserRootAt, touchStagingDir } from './fixtures/static-page/browser.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(child.pid && child.pid > 0, 'child process must report a pid');
  const pid = child.pid;
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return pid;
}

async function withLiveChild(run: (pid: number) => Promise<void>): Promise<void> {
  // End the child by closing stdin rather than sending SIGTERM: some restricted
  // container profiles allow kill(pid, 0) probing while denying SIGTERM with EACCES.
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  assert.ok(child.pid && child.pid > 0, 'child process must report a pid');
  try {
    await run(child.pid);
  } finally {
    child.stdin.end();
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
  }
}

test('concurrent calls in one process trigger exactly one extraction', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-singleflight-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  let extractCalls = 0;
  const entered = deferred();
  const release = deferred();

  const callers = Array.from({ length: 5 }, () =>
    ensureBrowserRootAt({
      cacheDir,
      extract: async (_staging, stagedRoot) => {
        extractCalls += 1;
        entered.resolve();
        await release.promise;
        await writeFile(join(stagedRoot, 'owner'), 'single\n');
      },
    }),
  );

  await entered.promise;
  release.resolve();
  const roots = await Promise.all(callers);

  assert.equal(extractCalls, 1);
  assert.equal(new Set(roots).size, 1);
  assert.equal(roots[0], join(cacheDir, 'root-v1'));
  assert.equal(await readFile(join(roots[0], 'owner'), 'utf8'), 'single\n');
  assert.equal(await readFile(join(roots[0], '.ready'), 'utf8'), 'ok\n');
  assert.deepEqual(await readdir(cacheDir), ['root-v1']);
});

test('a failed extraction does not poison later calls', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-retry-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  let extractCalls = 0;
  const entered = deferred();
  const release = deferred();

  const first = ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      extractCalls += 1;
      entered.resolve();
      await release.promise;
      throw new Error('transient extract failure');
    },
  });
  const second = ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      extractCalls += 1;
    },
  });

  await entered.promise;
  release.resolve();
  await assert.rejects(first, /transient extract failure/);
  await assert.rejects(second, /transient extract failure/);
  assert.equal(extractCalls, 1);
  assert.deepEqual(await readdir(cacheDir), []);

  const recoveredRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      extractCalls += 1;
      await writeFile(join(stagedRoot, 'owner'), 'recovered\n');
    },
  });
  assert.equal(extractCalls, 2);
  assert.equal(recoveredRoot, join(cacheDir, 'root-v1'));
  assert.equal(await readFile(join(recoveredRoot, 'owner'), 'utf8'), 'recovered\n');
  assert.equal(await readFile(join(recoveredRoot, '.ready'), 'utf8'), 'ok\n');
});

test('two concurrent publishers share one root and never delete it', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-publish-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const firstEntered = deferred();
  const secondEntered = deferred();
  const releaseFirst = deferred();
  const releaseSecond = deferred();

  const first = publishBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'first\n');
      firstEntered.resolve();
      await releaseFirst.promise;
    },
  });

  const second = publishBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'second\n');
      secondEntered.resolve();
      await releaseSecond.promise;
    },
  });

  await Promise.all([firstEntered.promise, secondEntered.promise]);

  // Let the first publisher win and observe the published root before the second finishes.
  releaseFirst.resolve();
  const firstRoot = await first;
  const winnerStat = await stat(firstRoot);
  assert.equal(await readFile(join(firstRoot, 'owner'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(firstRoot, '.ready'), 'utf8'), 'ok\n');

  // Let the second publisher finish into the already-published root.
  releaseSecond.resolve();
  const secondRoot = await second;
  assert.equal(secondRoot, firstRoot);

  const afterStat = await stat(firstRoot);
  assert.equal(afterStat.ino, winnerStat.ino, 'published root must never be deleted or replaced');
  assert.equal(await readFile(join(firstRoot, 'owner'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(firstRoot, '.ready'), 'utf8'), 'ok\n');
  assert.deepEqual(await readdir(cacheDir), ['root-v1']);

  // A subsequent caller hits the fast path without extracting again.
  let thirdExtractCalls = 0;
  const thirdRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      thirdExtractCalls += 1;
    },
  });
  assert.equal(thirdRoot, firstRoot);
  assert.equal(thirdExtractCalls, 0);
});

test('a failing publisher cleans up its own staging dir without affecting the winner', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-fail-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const failEntered = deferred();
  const releaseFail = deferred();

  const failing = publishBrowserRootAt({
    cacheDir,
    extract: async (staging) => {
      await writeFile(join(staging, 'partial'), 'incomplete\n');
      failEntered.resolve();
      await releaseFail.promise;
      throw new Error('simulated extract failure');
    },
  });

  await failEntered.promise;
  const winnerRoot = await publishBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'winner\n');
    },
  });
  const winnerStat = await stat(winnerRoot);

  releaseFail.resolve();
  await assert.rejects(failing, /simulated extract failure/);

  const afterStat = await stat(winnerRoot);
  assert.equal(afterStat.ino, winnerStat.ino);
  assert.equal(await readFile(join(winnerRoot, 'owner'), 'utf8'), 'winner\n');
  assert.deepEqual(await readdir(cacheDir), ['root-v1']);
});

test('dead-PID staging dirs are swept on both cold start and fast path', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-sweep-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const deadPidCold = await getDeadPid();
  const coldStale = join(cacheDir, `staging-${deadPidCold}-cold01`);
  const liveSibling = join(cacheDir, `staging-${process.pid}-live01`);
  await mkdir(coldStale, { recursive: true });
  await writeFile(join(coldStale, 'leftover'), 'dead\n');
  await mkdir(liveSibling, { recursive: true });

  const root = await ensureBrowserRootAt({
    cacheDir,
    extract: async (_staging, stagedRoot) => {
      await writeFile(join(stagedRoot, 'owner'), 'ok\n');
    },
  });

  const afterCold = (await readdir(cacheDir)).sort();
  assert.deepEqual(afterCold, ['root-v1', `staging-${process.pid}-live01`]);

  // Fast path also sweeps a dead loser's staging dir.
  const deadPidFast = await getDeadPid();
  const fastStale = join(cacheDir, `staging-${deadPidFast}-fast01`);
  await mkdir(fastStale, { recursive: true });
  await writeFile(join(fastStale, 'leftover'), 'dead\n');

  let extractCalls = 0;
  const secondRoot = await ensureBrowserRootAt({
    cacheDir,
    extract: async () => {
      extractCalls += 1;
    },
  });
  assert.equal(secondRoot, root);
  assert.equal(extractCalls, 0);
  const afterFast = (await readdir(cacheDir)).sort();
  assert.deepEqual(afterFast, ['root-v1', `staging-${process.pid}-live01`]);
});

test('expired staging dirs are swept even when their PID is alive', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-age-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  await withLiveChild(async (livePid) => {
    assert.equal(process.kill(livePid, 0), true, 'child PID must be alive during sweep');
    const expiredDir = join(cacheDir, `staging-${livePid}-old001`);
    const freshDir = join(cacheDir, `staging-${livePid}-new001`);
    await mkdir(expiredDir, { recursive: true });
    await writeFile(join(expiredDir, 'leftover'), 'reused-pid\n');
    const oldTime = new Date(Date.now() - 31 * 60 * 1000);
    await utimes(expiredDir, oldTime, oldTime);

    await mkdir(freshDir, { recursive: true });
    await writeFile(join(freshDir, 'active'), 'in-progress\n');

    await ensureBrowserRootAt({
      cacheDir,
      extract: async (_staging, stagedRoot) => {
        await writeFile(join(stagedRoot, 'owner'), 'ok\n');
      },
    });

    assert.deepEqual((await readdir(cacheDir)).sort(), ['root-v1', `staging-${livePid}-new001`]);
  });
});

test('a live staging dir refreshed by touchStagingDir survives while dead and stale recycled-PID dirs are swept', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-touch-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const deadPid = await getDeadPid();
  await withLiveChild(async (livePid) => {
    assert.equal(process.kill(livePid, 0), true, 'child PID must be alive during sweep');
    const oldTime = new Date(Date.now() - 31 * 60 * 1000);

    // Created long ago, but refreshed by activity -> must NOT be swept.
    const touchedLiveDir = join(cacheDir, `staging-${livePid}-touched`);
    await mkdir(touchedLiveDir, { recursive: true });
    await writeFile(join(touchedLiveDir, 'active'), 'downloading\n');
    await utimes(touchedLiveDir, oldTime, oldTime);
    await touchStagingDir(touchedLiveDir);

    // Created long ago with a live (recycled) PID and never refreshed -> MUST be swept.
    const staleRecycledDir = join(cacheDir, `staging-${livePid}-stale00`);
    await mkdir(staleRecycledDir, { recursive: true });
    await writeFile(join(staleRecycledDir, 'leftover'), 'recycled-pid\n');
    await utimes(staleRecycledDir, oldTime, oldTime);

    // Stale dir with a dead PID (even if freshly touched) -> MUST be swept.
    const deadDir = join(cacheDir, `staging-${deadPid}-dead000`);
    await mkdir(deadDir, { recursive: true });
    await writeFile(join(deadDir, 'leftover'), 'dead-pid\n');
    await utimes(deadDir, oldTime, oldTime);
    await touchStagingDir(deadDir);

    await ensureBrowserRootAt({
      cacheDir,
      extract: async (_staging, stagedRoot) => {
        await writeFile(join(stagedRoot, 'owner'), 'ok\n');
      },
    });

    assert.deepEqual((await readdir(cacheDir)).sort(), ['root-v1', `staging-${livePid}-touched`]);
  });
});

test('non-empty root without .ready fails explicitly without deleting it', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pages-browser-corrupt-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  const root = join(cacheDir, 'root-v1');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'foreign'), 'keep-me\n');

  await assert.rejects(
    ensureBrowserRootAt({
      cacheDir,
      extract: async (_staging, stagedRoot) => {
        await writeFile(join(stagedRoot, 'owner'), 'new\n');
      },
    }),
    (cause: unknown) => {
      assert.ok(cause instanceof Error);
      assert.ok(cause.message.includes(root), `error must name ${root}, got: ${cause.message}`);
      assert.match(cause.message, /\.ready/);
      assert.match(cause.message, /Remove/);
      return true;
    },
  );

  assert.equal(await readFile(join(root, 'foreign'), 'utf8'), 'keep-me\n');
  assert.deepEqual(await readdir(cacheDir), ['root-v1']);
});

test('apk fetch --simulate output keeps only non-empty https:// lines', () => {
  // Interior blank lines and warning lines must be dropped: they would
  // otherwise reach fetch() and throw `TypeError: Failed to parse URL from ''`.
  assert.deepEqual(
    filterPackageUrls('https://dl-cdn.alpinelinux.org/a.apk\n\nWARNING: untrusted signature\nhttps://dl-cdn.alpinelinux.org/b.apk\n   \nhttps://dl-cdn.alpinelinux.org/python3-foo.apk\n'),
    ['https://dl-cdn.alpinelinux.org/a.apk', 'https://dl-cdn.alpinelinux.org/b.apk'],
  );
  assert.deepEqual(filterPackageUrls(''), []);
  assert.deepEqual(filterPackageUrls('\n\n'), []);
  assert.deepEqual(filterPackageUrls('  https://x/a.apk  \n'), ['https://x/a.apk']);
});
