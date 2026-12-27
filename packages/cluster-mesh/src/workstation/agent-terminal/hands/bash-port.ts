// SPDX-License-Identifier: Apache-2.0

type FileEncoding = string | { encoding?: string | null };
type FileData = string | Uint8Array;
type Recursive = { recursive?: boolean };
type FileKind = { isDirectory: boolean; isFile: boolean; isSymbolicLink: boolean };
type FileStat = FileKind & { mode: number; size: number; mtime: Date };

/** The filesystem operations used across the optional Bash engine boundary. */
export interface IFileSystem {
  readFile(path: string, options?: FileEncoding): Promise<string>;
  readFileBytes(path: string): Promise<string>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: FileData, options?: FileEncoding): Promise<void>;
  appendFile(path: string, data: FileData, options?: FileEncoding): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FileStat>;
  lstat(path: string): Promise<FileStat>;
  mkdir(path: string, options?: Recursive): Promise<void>;
  createExclusive?(path: string, options: { directory?: boolean; content?: FileData; mode?: number }): Promise<void>;
  readdir(path: string): Promise<string[]>;
  readdirWithFileTypes(path: string): Promise<(FileKind & { name: string })[]>;
  rm(path: string, options?: Recursive & { force?: boolean }): Promise<void>;
  cp(source: string, destination: string, options?: Recursive): Promise<void>;
  mv(source: string, destination: string): Promise<void>;
  resolvePath(base: string, path: string): string;
  getAllPaths(): string[];
  chmod(path: string, mode: number): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  link(existing: string, path: string): Promise<void>;
  readlink(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
}

export interface OverlayFsOptions {
  root: string;
  mountPoint: string;
  allowSymlinks: false;
  maxMemoryBytes: number;
  maxFileReadSize: number;
}

export interface BashOptions {
  fs: IFileSystem;
  cwd: string;
  env: Record<string, string>;
  executionLimitProfile: 'contain';
  executionLimits: { maxOutputSize: number };
  fetch?: never;
  network?: never;
  customCommands?: never;
}

export interface ExecOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

interface BashPackage {
  Bash: new (options: BashOptions) => {
    exec(script: string, options: ExecOptions): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  OverlayFs: new (options: OverlayFsOptions) => IFileSystem;
}

const engine = '@sentropic/bash';
export async function loadBash(): Promise<BashPackage> {
  const pkg = await import(engine) as Partial<BashPackage>;
  if (typeof pkg.Bash !== 'function' || typeof pkg.OverlayFs !== 'function') {
    throw new Error('The Bash engine does not expose Bash and OverlayFs');
  }
  return { Bash: pkg.Bash, OverlayFs: pkg.OverlayFs };
}
