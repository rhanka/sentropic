export interface SessionTurnModelRequest {
  instructions: string;
  task: string;
  view: string;
  tools: readonly { name: string; inputSchema: object }[];
}

export interface SessionTurnShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

export interface SessionTurnPorts {
  model: { generate(request: SessionTurnModelRequest, signal: AbortSignal): Promise<{ answer: string }> };
  memory: { read(signal: AbortSignal): Promise<string> };
  shell: { execute(command: string, timeoutMs: number, signal: AbortSignal): Promise<SessionTurnShellResult> };
  events: { emit(event: { type: 'final'; answer: string }): void | Promise<void> };
}

const instructions = 'Read the snapshot at /repo and write temporary files under /scratch. ' +
  'Read /memory/transcript.json for the Engram view. Use keep/drop selectors to request edits. ' +
  'The host tracks the meter and enforces time, spend and output limits. Use bash for tools. ' +
  'When done, answer with the source path and line.';

export async function runSessionTurn(
  task: string, ports: SessionTurnPorts, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const view = await ports.memory.read(signal);
  signal.throwIfAborted();
  const { answer } = await ports.model.generate({
    instructions, task, view,
    tools: [{ name: 'bash', inputSchema: {
      type: 'object', additionalProperties: false, required: ['command', 'timeout_ms'],
      properties: { command: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1 } },
    } }],
  }, signal);
  signal.throwIfAborted();
  await ports.events.emit({ type: 'final', answer });
  return answer;
}
