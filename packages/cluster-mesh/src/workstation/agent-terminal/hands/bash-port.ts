// SPDX-License-Identifier: Apache-2.0

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

type FileEncoding = string | { encoding?: string | null };
type FileData = string | Uint8Array;
type Recursive = { recursive?: boolean };
type FileKind = { isDirectory: boolean; isFile: boolean; isSymbolicLink: boolean };
type FileStat = FileKind & { mode: number; size: number; mtime: Date; dev?: number; ino?: number; identity?: string };

/** The filesystem operations used across the optional Bash engine boundary. */
export interface IFileSystem {
  readFile(path: string, options?: FileEncoding): Promise<string>;
  readFileBytes?(path: string): Promise<string>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: FileData, options?: FileEncoding): Promise<void>;
  appendFile(path: string, data: FileData, options?: FileEncoding): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FileStat>;
  lstat(path: string): Promise<FileStat>;
  mkdir(path: string, options?: Recursive): Promise<void>;
  createExclusive?(path: string, options: { mode: number; directory?: boolean }): Promise<void>;
  readdir(path: string): Promise<string[]>;
  readdirWithFileTypes?(path: string): Promise<(FileKind & { name: string })[]>;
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
  readOnly?: boolean;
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
  python?: false;
  javascript?: false;
}

export interface ExecOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

export interface BashPackage {
  decodeBytesToUtf8(bytes: string): string;
  Bash: new (options: BashOptions) => {
    exec(script: string, options: ExecOptions): Promise<{ stdout: string; stderr: string; exitCode: number; env: Record<string, string>; stdoutKind?: 'text' | 'bytes' }>;
  };
  OverlayFs: new (options: OverlayFsOptions) => IFileSystem;
}

const resolve = createRequire(import.meta.url).resolve;
export async function loadBash(): Promise<BashPackage> {
  const engine = pathToFileURL(resolve('@sentropic/bash')).href;
  const pkg = await import(engine) as Partial<BashPackage>;
  if (typeof pkg.Bash !== 'function' || typeof pkg.OverlayFs !== 'function' || typeof pkg.decodeBytesToUtf8 !== 'function') {
    throw new Error('The Bash engine does not expose its shell, overlay and byte decoder');
  }
  return { Bash: pkg.Bash, OverlayFs: pkg.OverlayFs, decodeBytesToUtf8: pkg.decodeBytesToUtf8 };
}
