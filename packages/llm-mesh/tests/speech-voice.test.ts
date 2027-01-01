import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getModelSpeechCapabilities } from '../src/speech/catalog.js';
import { deviceVoice, type SpeechVoiceEvent } from '../src/speech/voice.js';

const local = (lang: string, more = {}) => ({ name: 'local ' + lang, lang, localService: true, default: true, ...more });
const server = local('fr-CA', { name: 'server', localService: false });

/** The speech of a browser. A sentence lasts until `end`. */
function speech(voices: object[] = [server, local('fr-FR'), local('fr_CA', { default: false }), local('en-US')], userAgent = 'Android') {
  const calls: string[] = [];
  const said: any[] = [];
  const told: SpeechVoiceEvent[] = [];
  const speechSynthesis = Object.assign(new EventTarget(), {
    getVoices: () => voices,
    cancel() { calls.push('cancel'); },
    speak(utterance: { text: string }) { calls.push(utterance.text); said.push(utterance); },
  });
  const voice = deviceVoice.open({ speechSynthesis, SpeechSynthesisUtterance: class { constructor(readonly text: string) {} },
    navigator: { languages: ['fr-CA'], userAgent } } as never)!;
  return { calls, said, told, voice, end: () => said.at(-1)!.onend(),
    say: (text: string, tap = false, lang = 'fr') => voice.say({ text, lang }, event => told.push(event), tap),
    setVoices(next: object[]) { voices = next; speechSynthesis.dispatchEvent(new Event('voiceschanged')); } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('speaks in the tap itself, with a voice of the device for the language', () => {
  const f = speech();
  f.say('Le menu est là.', true);
  expect(f.calls).toEqual(['Le menu est là.']);
  f.end();
  f.say('The test is in the list.', false, 'en');
  expect(f.said.map(({ voice }) => voice?.name)).toEqual(['local fr_CA', 'local en-US']);
  expect(f.told).toEqual(['started', 'done', 'started']);
  expect(getModelSpeechCapabilities('device', 'speech-synthesis')).toEqual([deviceVoice.capabilities]);
});

it('ends a sentence whose end is lost, tells nothing after a stop, and tells a refused sound', () => {
  const f = speech();
  f.say('Le menu est là.');
  vi.advanceTimersByTime(60_000);
  expect([f.calls.at(-1), ...f.told]).toEqual(['cancel', 'started', 'done']);
  f.say('La page est prête.');
  f.voice.stop();
  f.end();
  vi.advanceTimersByTime(60_000);
  expect([f.calls.at(-1), ...f.told]).toEqual(['cancel', 'started', 'done', 'started']);
  for (const error of ['not-allowed', 'synthesis-failed']) { f.say('Le reste suit.'); f.said.at(-1)!.onerror({ error }); }
  expect(f.told.slice(3)).toEqual(['started', 'refused', 'started', 'done']);
});

it('never uses a voice of a server', () => {
  const f = speech([server]);
  f.say('Le menu est là.', true);
  vi.advanceTimersByTime(2000);
  expect([f.said.length, ...f.told]).toEqual([0, 'missing']);
  expect(deviceVoice.open({} as never)).toBeUndefined();
});

it('waits for the late voices of Android, two seconds at most and once', () => {
  const f = speech([local('en-US')]);
  f.say('Le menu est prêt.', true);
  f.setVoices([local('en-US'), server]);
  expect(f.told).toEqual([]);
  f.setVoices([local('en-US'), local('fr-FR')]);
  expect(f.said[0]?.voice?.name).toBe('local fr-FR');
  f.end();
  f.setVoices([]);
  f.say('La page est prête.');
  expect(f.told).toEqual(['started', 'done', 'missing']);
  f.say('Le menu est prêt.', true);
  vi.advanceTimersByTime(1999);
  expect(f.told).toEqual(['started', 'done', 'missing']);
  vi.advanceTimersByTime(1);
  f.say('La page est prête.');
  expect(f.told).toEqual(['started', 'done', 'missing', 'missing', 'missing']);
});

it('uses the iPhone device default after a tap until voices are known', () => {
  const f = speech([], 'iPhone');
  f.say('Le menu est là.', true);
  f.end();
  f.say('La page est prête.');
  expect(f.said.map(({ voice }) => voice)).toEqual([null, null]);
  f.setVoices([server]);
  f.say('Le reste suit.');
  expect([f.said.length, f.told.at(-1)]).toEqual([2, 'missing']);
});
