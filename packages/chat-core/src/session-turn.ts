import { executeSessionTurnShell, type SessionTurnCall, type SessionTurnLimits, type SessionTurnToolResult } from './session-turn-shell.js';
import { createSessionTurnMeter, type SessionTurnMeter, type SessionTurnUsage } from './session-turn-meter.js';
export type { SessionTurnCall, SessionTurnLimits, SessionTurnToolResult } from './session-turn-shell.js';
export type { SessionTurnMeter, SessionTurnUsage } from './session-turn-meter.js';

export interface SessionTurnModelRequest {
  instructions: string;
  task: string;
  view: string;
  tools: readonly { name: string; inputSchema: object }[];
  toolResult?: SessionTurnToolResult;
}

export interface SessionTurnShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

export type SessionTurnRunLimits = SessionTurnLimits & { budgetMicros: number };
export type SessionTurnEvent = { meter: SessionTurnMeter } & (
  { type: 'terminal'; reason: 'final' | 'cancelled' | 'exhausted'; answer?: string }
  | { type: 'shell'; result: SessionTurnToolResult });

export interface SessionTurnPorts {
  model: { generate(request: SessionTurnModelRequest, signal: AbortSignal, record: (usage: SessionTurnUsage) => void):
    Promise<{ answer: string } | { call: SessionTurnCall } | { exhausted: true }> };
  memory: { read(signal: AbortSignal): Promise<string> };
  shell: { execute(command: string, timeoutMs: number, signal: AbortSignal): Promise<SessionTurnShellResult> };
  events: { emit(event: SessionTurnEvent): void | Promise<void> };
}

const instructions = 'Read the snapshot at /repo and write temporary files under /scratch. ' +
  'Read /memory/transcript.json for the Engram view. Use keep/drop selectors to request edits. ' +
  'The host tracks the meter and enforces time, spend and output limits. Use bash for tools. ' +
  'When done, answer with the source path and line.';

export async function runSessionTurn(
  task: string, ports: SessionTurnPorts, signal: AbortSignal, limits: SessionTurnRunLimits,
): Promise<string | undefined> {
  const now = limits.now ?? Date.now;
  const meter = createSessionTurnMeter(limits.budgetMicros, now);
  const answer = await generate(task, ports, signal, limits, meter).catch(error => {
    if (signal.aborted || now() >= limits.deadlineAt) return undefined;
    throw error;
  });
  const reason = signal.aborted ? 'cancelled' : answer === undefined ? 'exhausted' : 'final';
  await ports.events.emit({ type: 'terminal', reason, meter: meter.read(), ...(reason === 'final' && { answer }) });
  return reason === 'final' ? answer : undefined;
}

async function generate(task: string, ports: SessionTurnPorts, signal: AbortSignal,
  limits: SessionTurnLimits, meter: ReturnType<typeof createSessionTurnMeter>): Promise<string | undefined> {
  const now = limits.now ?? Date.now;
  let toolResult: SessionTurnToolResult | undefined;
  while (now() < limits.deadlineAt && meter.read().remainingBudgetMicros > 0) {
    signal.throwIfAborted();
    const view = await ports.memory.read(signal);
    signal.throwIfAborted();
    if (now() >= limits.deadlineAt) return;
    const reply = await ports.model.generate({
      instructions, task, view, toolResult,
      tools: [{ name: 'bash', inputSchema: {
        type: 'object', additionalProperties: false, required: ['command', 'timeout_ms'],
        properties: { command: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1 } },
      } }],
    }, signal, meter.record);
    signal.throwIfAborted();
    if ('exhausted' in reply || now() >= limits.deadlineAt) return;
    if ('answer' in reply) return reply.answer;
    toolResult = await executeSessionTurnShell(reply.call, ports.shell, limits, signal);
    await ports.events.emit({ type: 'shell', result: toolResult, meter: meter.read() });
  }
}
