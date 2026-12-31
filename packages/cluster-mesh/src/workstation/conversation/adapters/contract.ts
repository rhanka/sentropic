// SPDX-License-Identifier: Apache-2.0

import type { SxData, SxDelivery, SxPermission } from '../../../trunk/index.js'

const cliHosts = ['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'] as const
export type Cli = typeof cliHosts[number]

export function cliHost(value: unknown): Cli | null {
  return cliHosts.find(host => host === value) ?? null
}

export type Root = { sid: string; identity: string; pid: number; start: string; uid: number }

export type Binding = {
  root: Root
  cli: Cli
  pid: number
  start: string
  cwd: string
  nativeId: string
  sourceKey: string
  version: string
}

/** alone: exactly one conversation is loaded in the tool. Absent: this reader does not know it. */
export type Probe = { state: 'bound'; binding: Binding; alone?: boolean } |
  { state: 'absent' | 'ambiguous' | 'refused' | 'ended' | 'changed' | 'unsupported' }

export type Caps = {
  history: boolean
  follow: boolean
  pieces: boolean
  waits: boolean
  context: boolean
  reply: boolean
  typed: boolean
}

export type Item = { key: string; turn: string } & (
  | { kind: 'user' | 'text'; text: string }
  | { kind: 'prefix'; attempt: string; block: string; text: string }
  | { kind: 'call'; call: string; name: string; args: string }
  | { kind: 'result'; call: string; output: string; error: boolean }
  | { kind: 'wait'; request: string; call: string; name: string; args: string
      target: string; scope: string; expiresAt: number; choices: ('allow' | 'deny')[] }
  | { kind: 'resolved'; request: string; outcome: 'allow' | 'deny' | 'expired' | 'cancelled' }
  | { kind: 'end'; reason: SxData['done']['finishReason'] }
  | { kind: 'error' | 'gap' }
)

export type Page = { items: Item[]; cursor: string; before?: string; partial: boolean }

export interface Adapter {
  cli: Cli
  probe(root: Root, prior: Binding | null, signal: AbortSignal): Promise<Probe>
  open(binding: Binding, signal: AbortSignal): Promise<Source>
  /**
   * The same reader for the pages and the summaries, which ask all the time: what it reads of the
   * other processes can be two seconds old. This adapter itself reads afresh, as before typing.
   */
  polled?: Adapter
}

export interface Source {
  caps(): Caps
  summary(): Promise<{ title?: string; line?: string; state: 'busy' | 'idle' | 'waiting' | 'unknown' }>
  snapshot(before?: string): Promise<Page>
  poll(cursor: string): Promise<Page>
  answer?(request: string, decision: SxPermission, signal: AbortSignal): Promise<SxDelivery>
  close(): Promise<void>
}
