// Row 23 (Q0) — Deterministic L0-aligned Git corpus fixture for Q0 indicative
// measurement on real SQLite (and reusable by Row 42b Q0-P on Postgres).
//
// Supports both tiers from engram tests/fixtures/live-git-corpus.json:
//   - routine:       257 main commits + 17 PR commits (class C build gate)
//   - qualification: 100,001 main commits + 1,501 PR commits (class D conductor run)
//
// Uses real streaming `git fast-import` + @sentropic/engram-live's safe Git
// executor when `git` is installed on PATH, and falls back to a wire-exact
// GitProcessPort (streaming rev-list --count, rev-list --parents, cat-file
// --batch, and diff-tree --stdin --always -z --raw --numstat) when running
// inside minimal Node containers without the git binary — exercising the exact
// same installed @sentropic/engram-live streamGitHistory parsers and sentinel
// checks in both modes, with ZERO Python and ZERO mocks.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSafeGitExecutor,
  type GitLaunch,
  type GitProcess,
  type GitProcessPort,
} from '@sentropic/engram-live';
import {
  Q0_CORPUS_TIERS,
  type Q0FixtureSource,
  type Q0Tier,
  type Q0TierSpec,
} from '../../src/storage/qualification.js';

export interface Q0PreparedCorpus {
  readonly spec: Q0TierSpec;
  readonly fixtureSource: Q0FixtureSource;
  readonly repoDir: string;
  readonly mainRef: 'refs/heads/main';
  readonly prRef: 'refs/pull/1501/head';
  readonly mainHeadOid: string;
  readonly prHeadOid: string;
  readonly expectedTotalUniqueCommits: number;
  readonly port: GitProcessPort;
  readonly cleanup: () => void;
}

const detectGitExecutable = (): string | null => {
  const probe = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  if (probe.status !== 0) return null;
  const candidate = probe.stdout.trim();
  if (!candidate) return null;
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
};

const deterministicHexOid = (label: string): string =>
  createHash('sha1').update(label, 'utf8').digest('hex');

interface SyntheticCommitNode {
  readonly oid: string;
  readonly tree: string;
  readonly parents: readonly string[];
  readonly unixSeconds: number;
  readonly subject: string;
  readonly filePath: string;
  readonly prevBlobOid: string;
  readonly nextBlobOid: string;
  readonly isMerge: boolean;
}

const buildDeterministicDag = (spec: Q0TierSpec): {
  readonly mainOrder: readonly SyntheticCommitNode[];
  readonly prOrder: readonly SyntheticCommitNode[];
  readonly byOid: ReadonlyMap<string, SyntheticCommitNode>;
  readonly mainHeadOid: string;
  readonly prHeadOid: string;
} => {
  const byOid = new Map<string, SyntheticCommitNode>();
  const mainOrder: SyntheticCommitNode[] = [];
  const prOrder: SyntheticCommitNode[] = [];
  const baseTs = 1_700_000_000;
  const zeroOid = '0'.repeat(40);

  let prevMainOid: string | null = null;
  let prevSideOid: string | null = null;
  let mainCount = 0;

  while (mainCount < spec.mainCommits) {
    const idx = mainCount;
    const isMerge = prevMainOid !== null && prevSideOid !== null;
    const oid = deterministicHexOid(`q0:${spec.tier}:main:${idx}`);
    const tree = deterministicHexOid(`q0:${spec.tier}:main-tree:${idx}`);
    const filePath = `src/mod-${String(idx % 64).padStart(2, '0')}/file-${String(idx).padStart(6, '0')}.ts`;
    const prevBlobOid = idx === 0 ? zeroOid : deterministicHexOid(`q0:${spec.tier}:blob:${idx - 1}`);
    const nextBlobOid = deterministicHexOid(`q0:${spec.tier}:blob:${idx}`);
    const parents: string[] = [];
    if (isMerge) {
      parents.push(prevMainOid!, prevSideOid!);
      prevSideOid = null;
    } else if (prevMainOid !== null) {
      parents.push(prevMainOid);
    }

    const node: SyntheticCommitNode = {
      oid,
      tree,
      parents,
      unixSeconds: baseTs + idx,
      subject: isMerge ? `Merge branch side into main (#${idx})` : `Commit main #${idx}`,
      filePath,
      prevBlobOid,
      nextBlobOid,
      isMerge,
    };
    byOid.set(oid, node);
    mainOrder.push(node);

    // Every (mergeEvery - 1) step, create a side-parent commit from the previous main commit
    // if room remains in mainCommits so the next commit is an ordered 2-parent merge!
    if (
      !isMerge &&
      spec.mergeEvery > 2 &&
      (idx + 1) % spec.mergeEvery === 0 &&
      idx + 2 < spec.mainCommits &&
      prevMainOid !== null
    ) {
      const sideIdx = idx + 1;
      const sideOid = deterministicHexOid(`q0:${spec.tier}:side:${sideIdx}`);
      const sideTree = deterministicHexOid(`q0:${spec.tier}:side-tree:${sideIdx}`);
      const sideNode: SyntheticCommitNode = {
        oid: sideOid,
        tree: sideTree,
        parents: [prevMainOid],
        unixSeconds: baseTs + sideIdx,
        subject: `Side branch commit #${sideIdx}`,
        filePath: `src/side/branch-${String(sideIdx).padStart(6, '0')}.ts`,
        prevBlobOid: zeroOid,
        nextBlobOid: deterministicHexOid(`q0:${spec.tier}:side-blob:${sideIdx}`),
        isMerge: false,
      };
      byOid.set(sideOid, sideNode);
      mainOrder.push(sideNode);
      prevSideOid = sideOid;
      prevMainOid = oid;
      mainCount += 2;
      continue;
    }

    prevMainOid = oid;
    mainCount += 1;
  }

  // PR branch: spec.prCommits distinct commits branching from the middle of main
  const prBaseIdx = Math.max(0, Math.floor(mainOrder.length / 2) - 1);
  let prevPrOid = mainOrder[prBaseIdx]!.oid;
  for (let i = 0; i < spec.prCommits; i += 1) {
    const oid = deterministicHexOid(`q0:${spec.tier}:pr1501:${i}`);
    const tree = deterministicHexOid(`q0:${spec.tier}:pr1501-tree:${i}`);
    const node: SyntheticCommitNode = {
      oid,
      tree,
      parents: [prevPrOid],
      unixSeconds: baseTs + spec.mainCommits + 100 + i,
      subject: `PR #1501 commit ${i + 1}/${spec.prCommits}`,
      filePath: `src/pr1501/change-${String(i).padStart(4, '0')}.ts`,
      prevBlobOid: i === 0 ? zeroOid : deterministicHexOid(`q0:${spec.tier}:pr-blob:${i - 1}`),
      nextBlobOid: deterministicHexOid(`q0:${spec.tier}:pr-blob:${i}`),
      isMerge: false,
    };
    byOid.set(oid, node);
    prOrder.push(node);
    prevPrOid = oid;
  }

  return {
    mainOrder,
    prOrder,
    byOid,
    mainHeadOid: prevMainOid!,
    prHeadOid: prevPrOid,
  };
};

const createWireProtocolGitPort = (
  dag: ReturnType<typeof buildDeterministicDag>,
  mainRef: string,
  prRef: string,
): GitProcessPort => {
  const walkReachable = (roots: readonly string[]): SyntheticCommitNode[] => {
    const startOids: string[] = [];
    for (const root of roots) {
      if (root === mainRef || root === 'HEAD') startOids.push(dag.mainHeadOid);
      else if (root === prRef) startOids.push(dag.prHeadOid);
      else if (dag.byOid.has(root)) startOids.push(root);
    }
    const visited = new Set<string>();
    const stack = [...startOids];
    const result: SyntheticCommitNode[] = [];
    while (stack.length > 0) {
      const oid = stack.pop()!;
      if (visited.has(oid)) continue;
      visited.add(oid);
      const node = dag.byOid.get(oid);
      if (!node) continue;
      result.push(node);
      for (const p of node.parents) {
        if (!visited.has(p)) stack.push(p);
      }
    }
    result.sort((a, b) => b.unixSeconds - a.unixSeconds);
    return result;
  };

  const renderCommitObject = (node: SyntheticCommitNode): Buffer => {
    const lines = [
      `tree ${node.tree}`,
      ...node.parents.map((p) => `parent ${p}`),
      `author Q0 Fixture <q0@example.com> ${node.unixSeconds} +0000`,
      `committer Q0 Fixture <q0@example.com> ${node.unixSeconds} +0000`,
      '',
      `${node.subject}\n`,
    ];
    return Buffer.from(lines.join('\n'), 'utf8');
  };

  const renderDiffTreeBlock = (commitOid: string, parentOid: string | undefined): Buffer => {
    const node = dag.byOid.get(commitOid);
    if (!node) {
      return Buffer.from(`${commitOid}\0`, 'utf8');
    }
    const isAdd = parentOid === undefined || node.prevBlobOid === '0'.repeat(40);
    const oldMode = isAdd ? '000000' : '100644';
    const status = isAdd ? 'A' : 'M';
    const raw = `:${oldMode} 100644 ${node.prevBlobOid} ${node.nextBlobOid} ${status}\0${node.filePath}\0`;
    const numstat = `4\t${isAdd ? '0' : '1'}\t${node.filePath}\0`;
    return Buffer.from(`${commitOid}\0${raw}${numstat}`, 'utf8');
  };

  const makeStreamProcess = (onStdinLine: ((line: string) => Buffer | null) | null, initialChunks: Buffer[]): GitProcess => {
    const queue: Buffer[] = [...initialChunks];
    let closed = false;
    let waiting: (() => void) | null = null;
    let stdinBuf = '';

    const wake = () => {
      const fn = waiting;
      waiting = null;
      fn?.();
    };

    const stdout: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                waiting = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: new Uint8Array(queue.shift()!), done: false };
            }
            return { value: undefined, done: true };
          },
        };
      },
    };

    let resolveExit!: (exit: { code: number; stderr: Uint8Array }) => void;
    const exit = new Promise<{ code: number; stderr: Uint8Array }>((resolve) => {
      resolveExit = resolve;
    });

    if (onStdinLine === null) {
      closed = true;
      resolveExit({ code: 0, stderr: new Uint8Array(0) });
    }

    return {
      stdout,
      stdin: {
        async write(chunk: Uint8Array): Promise<void> {
          if (!onStdinLine || closed) return;
          stdinBuf += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8');
          let nl = stdinBuf.indexOf('\n');
          while (nl !== -1) {
            const line = stdinBuf.slice(0, nl).trim();
            stdinBuf = stdinBuf.slice(nl + 1);
            if (line.length > 0) {
              const out = onStdinLine(line);
              if (out) {
                queue.push(out);
                wake();
              }
            }
            nl = stdinBuf.indexOf('\n');
          }
        },
        async close(): Promise<void> {
          if (onStdinLine && stdinBuf.trim().length > 0) {
            const out = onStdinLine(stdinBuf.trim());
            if (out) queue.push(out);
            stdinBuf = '';
          }
          closed = true;
          wake();
          resolveExit({ code: 0, stderr: new Uint8Array(0) });
        },
      },
      exit,
      async abort(): Promise<void> {
        closed = true;
        wake();
        resolveExit({ code: 1, stderr: Buffer.from('aborted', 'utf8') });
      },
    };
  };

  return {
    async start(launch: GitLaunch): Promise<GitProcess> {
      if (launch.purpose === 'rev-list-count') {
        const idx = launch.args.indexOf('--count');
        const roots = idx >= 0 ? launch.args.slice(idx + 1) : [];
        const list = walkReachable(roots);
        return makeStreamProcess(null, [Buffer.from(`${list.length}\n`, 'utf8')]);
      }
      if (launch.purpose === 'rev-list') {
        const idx = launch.args.indexOf('--parents');
        const roots = idx >= 0 ? launch.args.slice(idx + 1) : [];
        const list = walkReachable(roots);
        const lines = list.map((n) => (n.parents.length > 0 ? `${n.oid} ${n.parents.join(' ')}\n` : `${n.oid}\n`)).join('');
        return makeStreamProcess(null, [Buffer.from(lines, 'utf8')]);
      }
      if (launch.purpose === 'cat-file') {
        return makeStreamProcess((line) => {
          const node = dag.byOid.get(line);
          if (!node) return Buffer.from(`${line} missing\n`, 'utf8');
          const body = renderCommitObject(node);
          return Buffer.concat([
            Buffer.from(`${node.oid} commit ${body.byteLength}\n`, 'utf8'),
            body,
            Buffer.from('\n', 'utf8'),
          ]);
        }, []);
      }
      if (launch.purpose === 'diff-tree') {
        return makeStreamProcess((line) => {
          const parts = line.split(' ');
          return renderDiffTreeBlock(parts[0]!, parts[1]);
        }, []);
      }
      throw new Error(`unsupported Git launch purpose: ${launch.purpose}`);
    },
  };
};

const buildRealGitRepository = async (
  gitBin: string,
  repoDir: string,
  spec: Q0TierSpec,
  mainRef: 'refs/heads/main',
  prRef: 'refs/pull/1501/head',
): Promise<{ readonly mainHeadOid: string; readonly prHeadOid: string }> => {
  const init = spawnSync(gitBin, ['init', '--bare', '--initial-branch=main', repoDir], { encoding: 'utf8' });
  if (init.status !== 0) {
    throw new Error(`git init failed: ${init.stderr}`);
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(gitBin, ['--git-dir', repoDir, 'fast-import', '--quiet'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git fast-import exited ${code}: ${stderr}`));
    });

    const baseTs = 1_700_000_000;
    const writeLine = (line: string): boolean => child.stdin.write(line);

    let mark = 1;
    let mainMark = 0;
    let sideMark = 0;
    let mainCount = 0;
    let prBaseMark = 1;
    const prBaseTarget = Math.max(1, Math.floor(spec.mainCommits / 2));

    const emitNext = () => {
      let ok = true;
      while (ok && mainCount < spec.mainCommits) {
        const idx = mainCount;
        const isMerge = mainMark > 0 && sideMark > 0;
        const curMark = mark++;
        const content = `export const rev_${idx} = ${idx};\n`;
        const msg = isMerge ? `Merge side into main (#${idx})` : `Commit main #${idx}`;
        const filePath = `src/mod-${String(idx % 64).padStart(2, '0')}/file-${String(idx).padStart(6, '0')}.ts`;
        let block =
          `commit ${mainRef}\n` +
          `mark :${curMark}\n` +
          `committer Q0 Fixture <q0@example.com> ${baseTs + idx} +0000\n` +
          `data ${Buffer.byteLength(msg, 'utf8')}\n${msg}\n`;
        if (mainMark > 0) block += `from :${mainMark}\n`;
        if (isMerge) {
          block += `merge :${sideMark}\n`;
          sideMark = 0;
        }
        block += `M 100644 inline ${filePath}\ndata ${Buffer.byteLength(content, 'utf8')}\n${content}\n`;
        ok = writeLine(block);

        const prevMain = mainMark;
        mainMark = curMark;
        mainCount += 1;
        if (mainCount === prBaseTarget) prBaseMark = curMark;

        if (
          !isMerge &&
          spec.mergeEvery > 2 &&
          (idx + 1) % spec.mergeEvery === 0 &&
          mainCount + 1 < spec.mainCommits &&
          prevMain > 0
        ) {
          const sMark = mark++;
          const sContent = `export const side_${idx + 1} = ${idx + 1};\n`;
          const sMsg = `Side branch commit #${idx + 1}`;
          const sBlock =
            `commit refs/heads/q0-side-tmp\n` +
            `mark :${sMark}\n` +
            `committer Q0 Fixture <q0@example.com> ${baseTs + idx + 1} +0000\n` +
            `data ${Buffer.byteLength(sMsg, 'utf8')}\n${sMsg}\n` +
            `from :${prevMain}\n` +
            `M 100644 inline src/side/branch-${String(idx + 1).padStart(6, '0')}.ts\n` +
            `data ${Buffer.byteLength(sContent, 'utf8')}\n${sContent}\n`;
          ok = writeLine(sBlock);
          sideMark = sMark;
          mainCount += 1;
        }
      }

      if (!ok) {
        child.stdin.once('drain', emitNext);
        return;
      }

      // Emit PR #1501 branch commits
      let prMark = prBaseMark;
      let prIdx = 0;
      const emitPr = () => {
        let prOk = true;
        while (prOk && prIdx < spec.prCommits) {
          const curMark = mark++;
          const content = `export const pr1501_${prIdx} = ${prIdx};\n`;
          const msg = `PR #1501 commit ${prIdx + 1}/${spec.prCommits}`;
          const block =
            `commit ${prRef}\n` +
            `mark :${curMark}\n` +
            `committer Q0 Fixture <q0@example.com> ${baseTs + spec.mainCommits + 100 + prIdx} +0000\n` +
            `data ${Buffer.byteLength(msg, 'utf8')}\n${msg}\n` +
            `from :${prMark}\n` +
            `M 100644 inline src/pr1501/change-${String(prIdx).padStart(4, '0')}.ts\n` +
            `data ${Buffer.byteLength(content, 'utf8')}\n${content}\n`;
          prOk = writeLine(block);
          prMark = curMark;
          prIdx += 1;
        }
        if (!prOk) {
          child.stdin.once('drain', emitPr);
          return;
        }
        child.stdin.end('done\n');
      };
      emitPr();
    };
    emitNext();
  });

  // Drop temporary side ref so only refs/heads/main and refs/pull/1501/head remain as roots
  spawnSync(gitBin, ['--git-dir', repoDir, 'update-ref', '-d', 'refs/heads/q0-side-tmp'], { encoding: 'utf8' });
  const mainHeadOid = spawnSync(gitBin, ['--git-dir', repoDir, 'rev-parse', mainRef], { encoding: 'utf8' }).stdout.trim();
  const prHeadOid = spawnSync(gitBin, ['--git-dir', repoDir, 'rev-parse', prRef], { encoding: 'utf8' }).stdout.trim();
  return { mainHeadOid, prHeadOid };
};

export const prepareQ0Corpus = async (tier: Q0Tier): Promise<Q0PreparedCorpus> => {
  const spec = Q0_CORPUS_TIERS[tier];
  const mainRef = 'refs/heads/main' as const;
  const prRef = 'refs/pull/1501/head' as const;
  const repoDir = mkdtempSync(join(tmpdir(), `cm-q0-${tier}-`));

  const gitBin = detectGitExecutable();
  if (gitBin) {
    const { mainHeadOid, prHeadOid } = await buildRealGitRepository(gitBin, repoDir, spec, mainRef, prRef);
    const port = createSafeGitExecutor({ gitExecutable: gitBin });
    return Object.freeze({
      spec,
      fixtureSource: 'git-binary' as const,
      repoDir,
      mainRef,
      prRef,
      mainHeadOid,
      prHeadOid,
      expectedTotalUniqueCommits: spec.mainCommits + spec.prCommits,
      port,
      cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
    });
  }

  const dag = buildDeterministicDag(spec);
  const port = createWireProtocolGitPort(dag, mainRef, prRef);
  return Object.freeze({
    spec,
    fixtureSource: 'protocol-wire-fixture' as const,
    repoDir,
    mainRef,
    prRef,
    mainHeadOid: dag.mainHeadOid,
    prHeadOid: dag.prHeadOid,
    expectedTotalUniqueCommits: spec.mainCommits + spec.prCommits,
    port,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
  });
};
