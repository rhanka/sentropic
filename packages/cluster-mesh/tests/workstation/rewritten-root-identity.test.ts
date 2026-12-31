/**
 * A rewritten history must keep the same durable `ws:` identity: a root commit
 * (or a shallow boundary commit) whose message ends with exactly one valid
 * `Rewritten-From: <old full commit id>` trailer contributes the OLD id instead
 * of its own. Any other trailer content (none, several, wrong form, uppercase)
 * keeps the own id, so repositories without the trailer stay byte-identical.
 * Expected ids and raw `git log` outputs live in
 * `fixtures/rewritten-root-identity.json` (deterministic repositories: fixed
 * dates and messages) so h2a and Track can copy the same fixture. Repositories
 * are built in a temporary folder inside this test's own directory.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeDurableWorkspaceId, parseRootCommits, ROOT_COMMITS_LOG_ARGS } from "../../src/workstation/enrolment-client/durable-workspace-id.js";
import { resolveLocalWorkspaceId } from "../../src/workstation/enrolment-client/workspace-binding.js";
import { clearDurableWorkspaceIdState, durableWorkspaceId, durableWorkspaceIdAsync } from "../../src/workstation/local/h2a/runtime/identity/workspace-id.js";
import { resolveLocalRepoBinding } from "../../src/workstation/local/h2a/runtime/onboarding-core.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(testDir, "fixtures", "rewritten-root-identity.json"), "utf8")) as {
  rule: { command: string[] };
  scenarios: Record<string, { rawLogOutput: string; effectiveRoots: string[]; worktreeName: string; expectedWorkspaceId: string }>;
};
const EPOCH = 1577836800; // 2020-01-01T00:00:00Z — fixed dates keep commit ids stable.

function git(cwd: string, args: string[], ts?: number): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Root Identity Test", GIT_AUTHOR_EMAIL: "root-identity@example.invalid", GIT_COMMITTER_NAME: "Root Identity Test", GIT_COMMITTER_EMAIL: "root-identity@example.invalid", ...(ts !== undefined ? { GIT_AUTHOR_DATE: `${ts} +0000`, GIT_COMMITTER_DATE: `${ts} +0000` } : {}) } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout;
}
const commit = (dir: string, msg: string, offset: number) => git(dir, ["commit", "-q", "--allow-empty", "-m", msg], EPOCH + offset);
const amend = (dir: string, msg: string, offset: number) => git(dir, ["commit", "-q", "--allow-empty", "--amend", "-m", msg], EPOCH + offset);
const head = (dir: string) => git(dir, ["rev-parse", "HEAD"]).trim();
const trailer = (old: string) => `Rewritten-From: ${old}`;

let base = "";
beforeAll(() => { base = mkdtempSync(join(testDir, ".tmp-rewritten-root-identity-")); });
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

function newRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}
/** Root commit, then (when message is given) an amend rewriting only the message. */
function simpleRepo(name: string, message: ((old: string) => string) | null, configure?: (dir: string) => void): string {
  const dir = newRepo(name);
  configure?.(dir);
  commit(dir, "root commit", 0);
  if (message) amend(dir, message(head(dir)), 1);
  return dir;
}
function sha256Repo(name: string, rewritten: boolean): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main", "--object-format=sha256"]);
  commit(dir, "root commit", 0);
  if (rewritten) amend(dir, `root commit\n\n${trailer(head(dir))}`, 1);
  return dir;
}
const builders: Record<string, (name: string) => string> = {
  "no-line": (n) => simpleRepo(n, null),
  "sha256-root-no-trailer": (n) => sha256Repo(n, false),
  "sha256-root-rewritten": (n) => sha256Repo(n, true),
  "trailer-separators-config": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}`, (d) => git(d, ["config", "trailer.separators", "="])),
  "one-valid-one-empty": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}\nRewritten-From:`),
  "utf16-log-output-config": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}`, (d) => git(d, ["config", "i18n.logOutputEncoding", "UTF-16"])),
  "one-rewritten-root": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}`),
  "body-not-trailer": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}\n\nClosing prose paragraph without trailer syntax.`),
  "two-trailer-lines": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}\n${trailer("2".repeat(40))}`),
  "wrong-form": (n) => simpleRepo(n, () => "root commit\n\nRewritten-From: not-a-commit-id"),
  uppercase: (n) => simpleRepo(n, (o) => `root commit\n\nRewritten-From: ${o.toUpperCase()}`),
  "show-signature-config": (n) => simpleRepo(n, (o) => `root commit\n\n${trailer(o)}`, (d) => git(d, ["config", "log.showSignature", "true"])),
  "two-roots-one-rewritten": (n) => {
    const dir = newRepo(n);
    commit(dir, "root one", 0);
    amend(dir, `root one\n\n${trailer(head(dir))}`, 1);
    git(dir, ["checkout", "-q", "--orphan", "second"], EPOCH + 2);
    commit(dir, "root two", 2);
    git(dir, ["merge", "-q", "--allow-unrelated-histories", "-m", "merge roots", "main"], EPOCH + 3);
    return dir;
  },
  "shallow-boundary": (n) => {
    const src = newRepo(`${n}-src`);
    commit(src, "root commit", 0);
    commit(src, "middle commit", 1);
    amend(src, `middle commit\n\n${trailer(head(src))}`, 2);
    commit(src, "tip commit", 3);
    const dest = join(base, "shallow-clone");
    git(base, ["clone", "-q", "--depth", "2", `file://${src}`, dest]);
    return dest;
  },
  "linked-worktree": (n) => {
    const dir = newRepo(`${n}-src`);
    commit(dir, "root commit", 0);
    amend(dir, `root commit\n\n${trailer(head(dir))}`, 1);
    const linked = join(base, "linked-wt");
    git(dir, ["worktree", "add", "-q", "-b", "linked-branch", linked]);
    return linked;
  },
};
const sortedLines = (raw: string) => raw.split("\n").filter((l) => l.length > 0).sort();

describe.skipIf(spawnSync("git", ["--version"]).status !== 0)("rewritten roots keep the durable identity", () => {
  it("the shared git command is the pinned rule command", () => {
    expect(["git", ...ROOT_COMMITS_LOG_ARGS]).toEqual(fixture.rule.command);
  });
  it.each(Object.keys(builders))("%s: raw output, parser and all three computations match the fixture", async (name) => {
    const expected = fixture.scenarios[name]!;
    const dir = builders[name]!(name);
    const raw = git(dir, [...ROOT_COMMITS_LOG_ARGS]);
    // Line order is git's traversal order; the identity sorts, so compare as a set of lines.
    expect(sortedLines(raw)).toEqual(sortedLines(expected.rawLogOutput));
    expect(parseRootCommits(raw)).toBe(expected.effectiveRoots.join(","));
    expect(computeDurableWorkspaceId(expected.effectiveRoots.join(","), expected.worktreeName)).toBe(expected.expectedWorkspaceId);
    expect(resolveLocalWorkspaceId(dir)).toBe(expected.expectedWorkspaceId);
    expect(durableWorkspaceId(dir)).toBe(expected.expectedWorkspaceId);
    clearDurableWorkspaceIdState();
    await expect(durableWorkspaceIdAsync(dir)).resolves.toBe(expected.expectedWorkspaceId);
    expect(resolveLocalRepoBinding(dir, "test-machine")?.workspaceId).toBe(expected.expectedWorkspaceId);
  });
  it("a rewritten root yields byte-identically the pre-rewrite identity", () => {
    expect(fixture.scenarios["one-rewritten-root"]!.expectedWorkspaceId).toBe(fixture.scenarios["no-line"]!.expectedWorkspaceId);
    expect(fixture.scenarios["no-line"]!.expectedWorkspaceId).toBe("ws:8547026f3b10faa514e1ebc57a4a30ddf0eaaafd1265f7e5026bb1e1b695189e");
  });
});

describe("parseRootCommits", () => {
  const own = "a".repeat(40), old = "b".repeat(40);
  it("replaces first, then removes duplicates, sorts and joins", () => {
    expect(parseRootCommits(`${own} ${old}\n${"c".repeat(40)} ${old}\n`)).toBe(old);
    expect(parseRootCommits(`${"c".repeat(40)}\n${own} ${old}\n`)).toBe([old, "c".repeat(40)].sort().join(","));
  });
  it("keeps the own id for none, several, wrong-form or uppercase values", () => {
    expect(parseRootCommits(`${own} \n`)).toBe(own);
    expect(parseRootCommits(`${own}\n`)).toBe(own);
    expect(parseRootCommits(`${own} ${old},${"d".repeat(40)}\n`)).toBe(own);
    expect(parseRootCommits(`${own} ${old},${old}\n`)).toBe(own);
    expect(parseRootCommits(`${own} ${old},\n`)).toBe(own);
    expect(parseRootCommits(`${own} not-a-commit-id\n`)).toBe(own);
    expect(parseRootCommits(`${own} ${"b".repeat(39)}\n`)).toBe(own);
    expect(parseRootCommits(`${own} ${old.toUpperCase()}\n`)).toBe(own);
  });
  it("keeps a 64-hex own id whole and accepts a 40- or 64-hex trailer value", () => {
    const own64 = "a".repeat(64), old64 = "b".repeat(64);
    expect(parseRootCommits(`${own64} \n`)).toBe(own64);
    expect(parseRootCommits(`${own64}\n`)).toBe(own64);
    expect(parseRootCommits(`${own64} ${old64}\n`)).toBe(old64);
    expect(parseRootCommits(`${own64} ${old}\n`)).toBe(old);
    expect(parseRootCommits(`${own} ${old64}\n`)).toBe(old64);
    expect(parseRootCommits(`${own64} ${"b".repeat(65)}\n`)).toBe(own64);
    expect(parseRootCommits(`${own64} ${old64.toUpperCase()}\n`)).toBe(own64);
  });
  it("tolerates blank lines and CRLF, and parses empty output to an empty string", () => {
    expect(parseRootCommits(`\r\n${own} ${old}\r\n\r\n`)).toBe(old);
    expect(parseRootCommits("")).toBe("");
    expect(parseRootCommits("  \n")).toBe("");
    expect(parseRootCommits("not a commit line\n")).toBe("");
  });
});
