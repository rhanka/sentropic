import type { ChatEvent, Fields } from './reader.ts';

export type Tool = {
  type: 'tool-call'; toolCallId: string; toolName: string; args: string;
  status: 'running' | 'completed' | 'failed'; result?: string; truncated?: boolean;
};
export type Permission = {
  type: 'permission'; displayId: string; approvalId?: string; toolCallId: string; toolName: string;
  detail: string; target: string; scope: string; expiresAt: number; argsDigest: string; value?: string;
};
export type Block = Tool | Permission | { type: 'text'; text: string; truncated?: boolean };
export type Message = { role: 'user' | 'assistant'; blocks: Block[]; status?: string };
export interface Projection {
  messages: Map<string, Message>;
  pending: Map<string, Permission>;
  capabilities?: Fields;
  gap: boolean;
  invalidate(): void;
  apply(event: ChatEvent): boolean;
}

export function projection(): Projection {
  const messages = new Map<string, Message>();
  const pending = new Map<string, Permission>();
  const positions = new Map<string, number>();
  const seen = new Map<string, string>();
  let bytes = 0;

  const model: Projection = {
    messages, pending, gap: false,
    invalidate() {
      for (const permission of pending.values()) delete permission.approvalId;
    },
    apply(event) {
      const { type, streamId, sequence, data } = event;
      if (!streamId || !Number.isSafeInteger(sequence) || sequence <= 0 || !data) throw Error('Invalid frame');
      const key = JSON.stringify([streamId, sequence]);
      const payload = JSON.stringify([type, data]);
      if (seen.get(key) === payload) return false;
      if (positions.has(streamId) && sequence !== positions.get(streamId)! + 1) throw Error('Sequence gap');
      const size = new TextEncoder().encode(payload + key).length;
      if (size > 65536) throw Error('Oversized event');
      if (seen.size >= 512 || bytes + size > 1048576) {
        // Drop whole turns at the memory boundary. Never leave an actionable partial card.
        messages.clear();
        seen.clear();
        positions.clear();
        model.invalidate();
        pending.clear();
        bytes = 0;
        model.gap = true;
      }
      if (sequence !== 1 && !positions.has(streamId)) model.gap = true;
      bytes += size;
      seen.set(key, payload);
      positions.set(streamId, sequence);
      if (type === 'status') {
        if (data.state === 'capabilities') {
          if (model.capabilities?.revision !== data.revision || data.permissionResponse !== 'installed-qualified' ||
              data.structuredDeltas !== 'installed-qualified' || data.completePermissionContext !== 'installed-qualified') {
            model.invalidate();
          }
          model.capabilities = data;
          return true;
        }
        if (data.state === 'delivery') return true;
        if (data.state === 'gap') throw Error('Source gap');
        if (data.state === 'user_message') {
          const message = data.message as Fields;
          messages.set('user:' + message.id, {
            role: 'user', blocks: [{ type: 'text', text: String(message.content), truncated: !!data.truncated }],
          });
          return true;
        }
        if (data.state === 'approval_resolved') {
          const card = pending.get(String(data.displayId));
          if (card) { card.value = String(data.outcome); delete card.approvalId; pending.delete(card.displayId); }
          return true;
        }
      }
      const id = 'assistant:' + streamId;
      const message: Message = messages.get(id) ?? { role: 'assistant', blocks: [] };
      const blocks = message.blocks;
      if (type === 'status' && data.state === 'approval_required') {
        const card = { ...data, type: 'permission' } as Permission;
        const old = pending.get(card.displayId);
        if (old) delete old.approvalId;
        if (pending.size >= 128 && !old) throw Error('Too many requests');
        pending.set(card.displayId, card);
        blocks.push(card);
      } else if (type === 'content_delta') {
        const last = blocks.at(-1);
        if (last?.type === 'text') { last.text += data.delta; last.truncated ||= !!data.truncated; }
        else blocks.push({ type: 'text', text: String(data.delta), truncated: !!data.truncated });
      } else if (type.startsWith('tool_call_')) {
        let tool = blocks.find((b): b is Tool => b.type === 'tool-call' && b.toolCallId === data.tool_call_id);
        if (!tool) {
          tool = { type: 'tool-call', toolCallId: String(data.tool_call_id), toolName: '', args: '', status: 'running' };
          blocks.push(tool);
        }
        if (type === 'tool_call_start') {
          tool.toolName = String(data.name);
          tool.args = String(data.args ?? '');
        } else if (type === 'tool_call_delta') tool.args += data.delta;
        else if (type === 'tool_call_result' && tool.status === 'running') {
          const result = data.result as Fields;
          tool.status = result.status === 'completed' ? 'completed' : 'failed';
          tool.result = String(result.output);
        }
        tool.truncated ||= !!data.truncated;
      } else if (type === 'done' || type === 'error') {
        message.status = String(data.finishReason ?? data.code);
        for (const b of blocks) if (b.type === 'permission') {
          delete b.approvalId;
          if (pending.get(b.displayId) === b) pending.delete(b.displayId);
        }
      } else if (type !== 'status' || data.state !== 'started') return true;
      messages.set(id, message);
      return true;
    },
  };
  return model;
}
