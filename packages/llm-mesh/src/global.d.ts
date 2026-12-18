declare module 'crypto' {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): {
      digest(): Buffer;
    };
  };
  export function randomBytes(size: number): Buffer;
  export function randomUUID(): string;
}

declare module 'node:crypto' {
  interface CipherGCM {
    setAAD(data: Uint8Array): void;
    update(data: Uint8Array): Buffer;
    final(): Buffer;
    getAuthTag(): Buffer;
  }

  interface DecipherGCM {
    setAAD(data: Uint8Array): void;
    setAuthTag(tag: Uint8Array): void;
    update(data: Uint8Array): Buffer;
    final(): Buffer;
  }

  export function createCipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
  ): CipherGCM;
  export function createDecipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
  ): DecipherGCM;
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): {
      digest(encoding: 'hex'): string;
    };
  };
  export function randomBytes(size: number): Buffer;
}

declare module 'node:fs/promises' {
  export interface Stats {
    mode: number;
    size: number;
    mtimeMs: number;
    uid: number;
    ino: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isSocket(): boolean;
  }
  export function chmod(path: string, mode: number): Promise<void>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function lstat(path: string): Promise<Stats>;
  export function link(existingPath: string, newPath: string): Promise<void>;
  export function mkdir(
    path: string,
    options: { recursive: true; mode?: number },
  ): Promise<string | undefined>;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string): Promise<Buffer>;
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function rm(path: string, options: { recursive?: boolean; force?: boolean }): Promise<void>;
  export function stat(path: string): Promise<Stats>;
  export function unlink(path: string): Promise<void>;
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options: { flag?: string; mode?: number },
  ): Promise<void>;
}

declare module 'node:os' {
  export function homedir(): string;
  export function hostname(): string;
  export function tmpdir(): string;
}

declare module 'node:string_decoder' {
  export class StringDecoder {
    constructor(encoding: string);
    write(chunk: Buffer): string;
    end(): string;
  }
}

declare module 'node:path' {
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...paths: string[]): string;
  export const sep: string;
}

declare module 'node:child_process' {
  export type ChildProcessStdio =
    | 'ignore' | 'pipe' | 'inherit'
    | readonly ['ignore' | 'pipe' | 'inherit', 'ignore' | 'pipe' | 'inherit', 'ignore' | 'pipe' | 'inherit'];
  export interface ChildProcessReadable {
    on(event: 'data', listener: (chunk: Buffer) => void): void;
    destroy(): void;
    [Symbol.asyncIterator](): AsyncIterator<Buffer>;
  }
  export interface ChildProcessWritable {
    write(data: string, callback: (error?: Error) => void): void;
    end(): void;
    destroy(): void;
    once(event: 'error' | 'close', listener: () => void): void;
  }
  export interface ChildProcess {
    readonly stdin: ChildProcessWritable | null;
    readonly stdout: ChildProcessReadable | null;
    readonly stderr: ChildProcessReadable | null;
    readonly exitCode: number | null;
    readonly signalCode: string | null;
    readonly pid?: number;
    kill(signal: string): boolean;
    once(event: 'exit', listener: (code: number | null) => void): void;
    once(event: 'close', listener: (code: number | null) => void): void;
    once(event: 'error', listener: (error: unknown) => void): void;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options: {
      env?: Record<string, string | undefined>;
      stdio?: ChildProcessStdio;
      cwd?: string;
      detached?: boolean;
    },
  ): ChildProcess;
}

declare module 'http' {
  export interface IncomingMessage {
    url?: string;
  }
  export interface ServerResponse {
    headersSent?: boolean;
    writeHead(statusCode: number, headers?: Record<string, string>): void;
    end(data?: string): void;
  }
  export interface Server {
    address(): { port: number } | null | string;
    listen(port: number, host: string, callback?: () => void): void;
    close(callback?: () => void): void;
  }
  export function createServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;
}

declare interface Buffer extends Uint8Array {
  readonly length: number;
  toString(encoding?: string): string;
}

declare const Buffer: {
  from(data: string | Uint8Array, encoding?: string): Buffer;
  concat(list: readonly Uint8Array[]): Buffer;
};

declare const process: {
  env: Record<string, string | undefined>;
  platform: string;
  kill(pid: number, signal?: string): void;
  getuid?: () => number;
  geteuid?: () => number;
};

declare module 'node:fs' {
  type Entry = Record<'dev' | 'ino' | 'mode' | 'uid' | 'nlink' | 'size' | 'ctimeNs', bigint>;
  export const constants: { O_DIRECTORY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
  export function lstatSync(path: string, options: { bigint: true; throwIfNoEntry: false }): Entry | undefined;
  export function fstatSync(fd: number, options: { bigint: true }): Entry;
  export function openSync(path: string, flags: number): number;
  export function closeSync(fd: number): void;
  export function readSync(fd: number, data: Uint8Array): number;
  export function opendirSync(path: string): { readSync(): unknown; closeSync(): void };
}
