import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { centralStateDirectory } from "./mcp-central-discovery.js";

export const JOURNAL_MAX_LINE_BYTES = 4096;
export const JOURNAL_MAX_FILE_BYTES = 1024 * 1024;
export const JOURNAL_MAX_DIR_BYTES = 10 * 1024 * 1024;
export type JournalPopulation = "fleet" | "canary";

const SAFE_TOKEN = /^[a-zA-Z0-9_-]{1,32}$/;
const SENSITIVE_KEYS = new Set(["body", "messagebody", "text", "content", "token", "secret", "password", "authorization", "apikey", "privatekey", "keymaterial"]);

function readProcStartTime(): string {
  try {
    const raw = readFileSync("/proc/self/stat", "utf8");
    const after = raw.slice(raw.lastIndexOf(") ") + 2).split(" ");
    if (after[19] && /^\d+$/.test(after[19])) return after[19];
  } catch { /* fallback below */ }
  return String(Date.now());
}

function stripSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSensitive);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripSensitive(item);
  }
  return out;
}

export function pruneJournalDir(journalDir: string, maxDirBytes = JOURNAL_MAX_DIR_BYTES, keepPath?: string): number {
  let files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const name of readdirSync(journalDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(journalDir, name);
    try {
      const info = statSync(path);
      if (info.isFile()) files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
    } catch { /* vanished concurrently */ }
  }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  if (total <= maxDirBytes) return total;
  files = files.filter((f) => f.path !== keepPath).sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  for (const entry of files) {
    if (total <= maxDirBytes) break;
    try { unlinkSync(entry.path); total -= entry.size; } catch { /* removed concurrently */ }
  }
  return total;
}

export interface ReliabilityJournalOptions {
  stateDir?: string;
  role: string;
  host?: string;
  population?: JournalPopulation;
  pid?: number;
  startTime?: string;
  maxFileBytes?: number;
  maxDirBytes?: number;
}

export interface ReliabilityJournalRecord {
  ts: number;
  role: string;
  host: string;
  population: JournalPopulation;
  truncated: boolean;
  [key: string]: unknown;
}

export function createReliabilityJournal(options: ReliabilityJournalOptions) {
  const { role, population = "fleet", pid = process.pid, startTime = readProcStartTime(), maxFileBytes = JOURNAL_MAX_FILE_BYTES, maxDirBytes = JOURNAL_MAX_DIR_BYTES } = options;
  if (!SAFE_TOKEN.test(role)) throw new Error(`Invalid journal role: ${role}`);
  const host = options.host ?? (role === "central" ? "central" : "");
  if (!SAFE_TOKEN.test(host)) throw new Error(`Invalid journal host: ${host}`);
  if (population !== "fleet" && population !== "canary") throw new Error(`Invalid journal population: ${String(population)}`);
  const journalDir = join(options.stateDir ?? centralStateDirectory(), "reliability");
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const stem = `${role}-${pid}-${startTime}`;
  const filePath = join(journalDir, `${stem}.jsonl`);
  let fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  let bytesWritten = fstatSync(fd).size;
  let seq = 0;

  const rotate = (reserveBytes = 0) => {
    closeSync(fd);
    const archived = join(journalDir, `${stem}-${String(++seq).padStart(6, "0")}.jsonl`);
    if (existsSync(filePath)) renameSync(filePath, archived);
    fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    bytesWritten = 0;
    pruneJournalDir(journalDir, Math.max(0, maxDirBytes - reserveBytes), filePath);
  };

  const append = (fields: Record<string, unknown>): ReliabilityJournalRecord => {
    const base: ReliabilityJournalRecord = { ...(stripSensitive(fields) as Record<string, unknown>), ts: typeof fields.ts === "number" ? fields.ts : Date.now(), role, host, population, truncated: false };
    let line = `${JSON.stringify(base)}\n`;
    let record: ReliabilityJournalRecord = base;
    if (Buffer.byteLength(line, "utf8") > JOURNAL_MAX_LINE_BYTES) {
      record = { ts: base.ts, role, host, population, truncated: true, originalBytes: Buffer.byteLength(line, "utf8"), ...(typeof base.code === "string" ? { code: base.code.slice(0, 64) } : {}), ...(typeof base.criterion === "string" ? { criterion: base.criterion.slice(0, 16) } : {}) };
      line = `${JSON.stringify(record)}\n`;
    }
    const buf = Buffer.from(line, "utf8");
    if (buf.length > maxFileBytes) throw new Error(`Journal record (${buf.length} bytes) exceeds maxFileBytes (${maxFileBytes})`);
    if (bytesWritten > 0 && bytesWritten + buf.length > maxFileBytes) rotate(buf.length);
    writeSync(fd, buf);
    bytesWritten += buf.length;
    return record;
  };

  return { filePath, journalDir, append, close: () => { if (fd >= 0) { closeSync(fd); fd = -1; } } };
}
