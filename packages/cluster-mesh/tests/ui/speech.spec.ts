import { expect, it } from 'vitest';
import { readAloudVoice } from '../../ui/speech.js';

const engine = (placement: string, voice?: object) => ({ capabilities: { binding: { placement } }, open: () => voice });

it('takes the first engine that can speak here, never one that sends the text away', () => {
  const voice = {};
  const sends = engine('cloud-relay', {});
  const choose = (...engines: object[]) => readAloudVoice({} as never, engines as never);
  expect(choose(sends, engine('endpoint-native'), engine('endpoint-native', voice))).toBe(voice);
  expect(choose(sends)).toBeUndefined();
  expect(readAloudVoice({} as never), 'a browser without speech').toBeUndefined();
});
