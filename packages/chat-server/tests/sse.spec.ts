import { expect, it } from 'vitest';
import {
  createChatServer,
  createInMemoryChatServerDeps,
  encodeChatServerSseEvent,
} from '../src/index';

const event = {
  streamId: 'turn', eventType: 'content_delta', sequence: 2,
  data: { delta: 'hé 🌐\nnext' }, messageId: 'omit',
};
const data = 'data: {"streamId":"turn","sequence":2,"data":{"delta":"hé 🌐\\nnext"}}\n\n';

it('retains legacy bytes and changes only the id line for a session cursor', () => {
  expect(encodeChatServerSseEvent(event)).toBe('event: content_delta\nid: turn:2\n' + data);
  expect(encodeChatServerSseEvent(event, 'sealed_-9')).toBe('event: content_delta\nid: sealed_-9\n' + data);
});

it('rejects empty fields, injected lines and NUL in IDs and names', () => {
  for (const field of ['', 'a\rb', 'x\nevent: done', 'null\0byte']) {
    expect(() => encodeChatServerSseEvent(event, field)).toThrow(TypeError);
    expect(() => encodeChatServerSseEvent({ ...event, eventType: field })).toThrow(TypeError);
  }
  expect(() => encodeChatServerSseEvent({ ...event, streamId: 'turn\nid: fake' })).toThrow(TypeError);
});

it('serves an empty body or consecutive default IDs without leaking array indexes', async () => {
  const deps = createInMemoryChatServerDeps();
  const app = createChatServer(deps, { routes: 'canonical' });
  const read = async () => (await app.request('/chat/sessions/s/stream')).text();
  expect(await read()).toBe('');
  deps.stream.readSessionEvents = async () => [event, { ...event, sequence: 3 }];
  expect(await read()).toBe('event: content_delta\nid: turn:2\n' + data +
    'event: content_delta\nid: turn:3\n' + data.replace('"sequence":2', '"sequence":3'));
});
