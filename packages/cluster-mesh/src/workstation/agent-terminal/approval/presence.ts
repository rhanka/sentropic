// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

/** Variables that another CLI sets for the programs it starts. */
const MARKS = ['CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CODEX_CI', 'GEMINI_CLI', 'STP_COMMAND_ID'] as const;
const AGENTS = new Set(['claude', 'codex', 'gemini', 'agy', 'vibe', 'opencode']);

export interface PresenceFacts {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly inputIsTerminal: boolean;
  readonly outputIsTerminal: boolean;
  /** Names of the programs above this one, the closest first. */
  readonly parents: readonly string[];
}

/** Null when the owner can answer. Otherwise the reason why stp only reads and searches. */
export function ownerAbsent(facts: PresenceFacts): string | null {
  if (!facts.inputIsTerminal || !facts.outputIsTerminal) return 'no terminal';
  const mark = MARKS.find((name) => facts.env[name]);
  if (mark) return `started inside another agent (${mark} is set)`;
  const agent = facts.parents.find((name) => AGENTS.has(name));
  return agent ? `started inside another agent (${agent})` : null;
}

/** Programs above a process, read from `/proc`. Both the name and the first words of the command line are looked at. */
export function parentsOf(pid: number = process.pid): string[] {
  const found: string[] = [];
  for (let current = pid, steps = 0; steps < 64; steps += 1) {
    let stat: string, words: string[];
    try {
      stat = readFileSync(`/proc/${current}/stat`, 'utf8');
      words = readFileSync(`/proc/${current}/cmdline`, 'utf8').split('\0').slice(0, 2);
    } catch { break; }
    if (current !== pid) found.push(stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), ...words.filter(Boolean).map((word) => basename(word).replace(/\.[cm]?js$/, '')));
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (!(parent > 1)) break;
    current = parent;
  }
  return found;
}

export const presenceFacts = (): PresenceFacts => ({ env: process.env, inputIsTerminal: process.stdin.isTTY === true,
  outputIsTerminal: process.stdout.isTTY === true, parents: parentsOf() });
