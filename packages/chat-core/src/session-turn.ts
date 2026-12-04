import { executeSessionTurnShell, type SessionTurnCall, type SessionTurnLimits, type SessionTurnToolResult } from './session-turn-shell.js';
export type { SessionTurnCall, SessionTurnLimits, SessionTurnToolResult } from './session-turn-shell.js';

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

export interface SessionTurnPorts {
  model: { generate(request: SessionTurnModelRequest, signal: AbortSignal): Promise<{ answer: string } | { call: SessionTurnCall }> };
  memory: { read(signal: AbortSignal): Promise<string> };
  shell: { execute(command: string, timeoutMs: number, signal: AbortSignal): Promise<SessionTurnShellResult> };
  events: { emit(event: { type: 'final'; answer: string } | { type: 'shell'; result: SessionTurnToolResult }): void | Promise<void> };
}

const instructions = 'Read the snapshot at /repo and write temporary files under /scratch. ' +
  'Read /memory/transcript.json for the Engram view. Use keep/drop selectors to request edits. ' +
  'The host tracks the meter and enforces time, spend and output limits. Use bash for tools. ' +
  'When done, answer with the source path and line.';

export async function runSessionTurn(
  task: string, ports: SessionTurnPorts, signal: AbortSignal, limits: SessionTurnLimits,
): Promise<string> {
  let toolResult: SessionTurnToolResult | undefined;
  while (true) {
    signal.throwIfAborted();
    const view = await ports.memory.read(signal);
    signal.throwIfAborted();
    const reply = await ports.model.generate({
      instructions, task, view, toolResult,
      tools: [{ name: 'bash', inputSchema: {
        type: 'object', additionalProperties: false, required: ['command', 'timeout_ms'],
        properties: { command: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1 } },
      } }],
    }, signal);
    signal.throwIfAborted();
    if ('answer' in reply) {
      await ports.events.emit({ type: 'final', answer: reply.answer });
      return reply.answer;
    }
    toolResult = await executeSessionTurnShell(reply.call, ports.shell, limits, signal);
    await ports.events.emit({ type: 'shell', result: toolResult });
  }
}
