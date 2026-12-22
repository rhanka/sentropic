import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrivateFile, memoryStatePaths, readPrivateFile, removePrivateFile, writePrivateFile } from '../../src/memory-host/paths.js';
import { TEMPORARY } from './fixture.js';

let home: string;
let stateDir: string;
beforeEach(() => { home = mkdtempSync(join(TEMPORARY, 'mem-host-paths-')); stateDir = join(home, 'state', 'memory'); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Set the scene without a disk sync. */
const place = (file: string, text: string): void => { ensurePrivateFile(stateDir, file); writeFileSync(file, text); };
const mode = (path: string): number => statSync(path).mode & 0o777;
const refusal = (run: () => unknown): unknown => {
  try { run(); } catch (error) { return (error as { refusal?: unknown }).refusal ?? error; }
  return 'accepted';
};

describe('private state of the memory host', () => {
  it('should create folders 0700 and files 0600 whatever the umask is', () => {
    const paths = memoryStatePaths(stateDir);
    const file = paths.tokenFile('sentropic-0a1b2c3d', 'claude');
    const previous = process.umask(0);
    try { writePrivateFile(stateDir, file, 'one'); ensurePrivateFile(stateDir, paths.databaseFile('sentropic-0a1b2c3d')); } finally { process.umask(previous); }
    for (let folder = dirname(file); folder.startsWith(stateDir); folder = dirname(folder)) expect(mode(folder)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(mode(paths.databaseFile('sentropic-0a1b2c3d'))).toBe(0o600);
    writePrivateFile(stateDir, file, 'two');
    expect(readPrivateFile(stateDir, file)).toBe('two');
    expect(readdirSync(dirname(file)), 'no temporary file stays').toEqual(['claude']);
  });

  it('should create nothing when it only reads or removes', () => {
    const { enrolmentFile } = memoryStatePaths(stateDir);
    expect(readPrivateFile(stateDir, enrolmentFile)).toBeNull();
    removePrivateFile(stateDir, enrolmentFile);
    expect(existsSync(stateDir)).toBe(false);
  });

  it('should refuse a file that others can read, a link and a hard link, on read and on write', () => {
    const { enrolmentFile: file } = memoryStatePaths(stateDir);
    place(file, 'kept');
    const both = () => [refusal(() => readPrivateFile(stateDir, file)), refusal(() => writePrivateFile(stateDir, file, 'x')),
      refusal(() => ensurePrivateFile(stateDir, file))];
    chmodSync(file, 0o640);
    expect(both()).toEqual(['wrong-mode', 'wrong-mode', 'wrong-mode']);
    chmodSync(file, 0o600);
    linkSync(file, join(home, 'alias'));
    expect(both()).toEqual(['hard-link', 'hard-link', 'hard-link']);
    rmSync(file);
    symlinkSync(join(home, 'alias'), file);
    expect(both()).toEqual(['symbolic-link', 'symbolic-link', 'symbolic-link']);
    expect(lstatSync(file).isSymbolicLink(), 'the link is left as it was').toBe(true);
    rmSync(file);
    mkdirSync(file, { mode: 0o700 });
    expect(refusal(() => readPrivateFile(stateDir, file))).toBe('wrong-type');
  });

  it('should refuse an open or linked folder anywhere below the state folder', () => {
    const file = memoryStatePaths(stateDir).tokenFile('w', 'claude');
    place(file, 'kept');
    chmodSync(join(stateDir, 'workspaces'), 0o750);
    expect(refusal(() => readPrivateFile(stateDir, file))).toBe('wrong-mode');
    rmSync(join(stateDir, 'workspaces'), { recursive: true });
    mkdirSync(join(home, 'elsewhere'), { mode: 0o700 });
    symlinkSync(join(home, 'elsewhere'), join(stateDir, 'workspaces'));
    expect(refusal(() => writePrivateFile(stateDir, file, 'x'))).toBe('symbolic-link');
    expect(readdirSync(join(home, 'elsewhere'))).toEqual([]);
  });

  it('should refuse a foreign owner', () => {
    const { enrolmentFile } = memoryStatePaths(stateDir);
    place(enrolmentFile, 'kept');
    const real = process.geteuid!;
    process.geteuid = () => real() + 1;
    try { expect(refusal(() => readPrivateFile(stateDir, enrolmentFile))).toBe('foreign-owner'); } finally { process.geteuid = real; }
  });

  it('should refuse a relative state folder and any name that leaves it', () => {
    expect(refusal(() => memoryStatePaths('state'))).toBe('not-absolute');
    const paths = memoryStatePaths(stateDir);
    for (const name of ['..', 'a/b', '', '.hidden', 'A']) {
      expect(refusal(() => paths.tokenFile('w', name))).toBe('outside-state');
      expect(refusal(() => paths.databaseFile(name))).toBe('outside-state');
    }
    writeFileSync(join(home, 'outside'), 'x', { mode: 0o600 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    expect(refusal(() => readPrivateFile(stateDir, join(home, 'outside')))).toBe('outside-state');
  });
});
