import { speechCapabilityNames, type SpeechCapabilities } from './capabilities.js';

/** One sentence and its language (BCP 47). */
export interface SpeechLine { readonly text: string; readonly lang: string }

/** `started` at most once, then one of the others: the sentence is over, has no voice, or no sound is allowed now. */
export type SpeechVoiceEvent = 'started' | 'done' | 'missing' | 'refused';

/** Text in, sound out, one sentence at a time. The caller never learns which engine speaks. */
export interface SpeechVoice {
  /** In a tap, call it before anything asynchronous: a phone refuses the first sound otherwise. */
  readonly say: (line: SpeechLine, tell: (event: SpeechVoiceEvent) => void, tap: boolean, first?: boolean) => void;
  /** Silence at once. Nothing more is told about the sentence. */
  readonly stop: () => void;
  readonly close: () => void;
}

/** An engine that a page can open. `open` returns nothing where it cannot speak. */
export interface SpeechVoiceEngine {
  readonly capabilities: SpeechCapabilities;
  open(win: Window & typeof globalThis): SpeechVoice | undefined;
}

/** The voices installed on the device: no text leaves it, and nothing is paid. */
export const deviceVoice: SpeechVoiceEngine = {
  capabilities: {
    binding: { providerId: 'device', modelId: 'speech-synthesis', modelRevision: 'os-managed',
      adapterId: 'web-speech', adapterRevision: '1', placement: 'endpoint-native' },
    features: Object.fromEntries(speechCapabilityNames.map(name =>
      [name, name === 'tts' ? 'supported' : 'unsupported'])) as SpeechCapabilities['features'],
    inputFormats: [], outputFormats: [], usageUnits: [],
  },
  open(win) {
    const synth = win.speechSynthesis;
    if (!synth || !win.SpeechSynthesisUtterance) return undefined;
    let voices = synth.getVoices();
    const android = /Android/u.test(win.navigator.userAgent);
    const ios = /iPhone|iPad|iPod/u.test(win.navigator.userAgent) ||
      (win.navigator.platform === 'MacIntel' && win.navigator.maxTouchPoints > 1);
    // Chrome forgets the end of a sentence that nothing holds.
    let utterance: SpeechSynthesisUtterance | undefined;
    let useDefault = false;
    let hasSentence = false;
    let ready: (() => void) | undefined;
    let turn = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function voiceFor(lang: string) {
      const tag = (value: string) => value.replace('_', '-').toLowerCase();
      const mine = win.navigator.languages.map(tag);
      const rank = (voice: SpeechSynthesisVoice) => (mine.includes(tag(voice.lang)) ? 2 : 0) + (voice.default ? 1 : 0);
      // Any other voice would send the answer to a server.
      return voices.filter(voice => voice.localService && tag(voice.lang).split('-')[0] === tag(lang).split('-')[0])
        .sort((a, b) => rank(b) - rank(a))[0];
    }
    function voicesChanged() {
      voices = synth.getVoices();
      if (voices.length) { useDefault = false; ready?.(); }
    }
    function free() {
      turn++;
      clearTimeout(timer);
      ready = utterance = undefined;
    }
    synth.addEventListener('voiceschanged', voicesChanged);
    return {
      say({ text, lang }, tell, tap, first = tap || !hasSentence) {
        free();
        hasSentence = true;
        const own = turn;
        const end = (event: SpeechVoiceEvent) => { if (own === turn) { free(); tell(event); } };
        if (tap) {
          voices = synth.getVoices();
          useDefault = ios && !voices.length;
        }
        const speak = () => {
          clearTimeout(timer);
          ready = undefined;
          const voice = voiceFor(lang);
          if (!voice && !useDefault) return end('missing');
          utterance = Object.assign(new win.SpeechSynthesisUtterance(text), { voice: voice ?? null, lang: voice?.lang ?? lang });
          utterance.onend = () => end('done');
          utterance.onerror = ({ error }) => end(['not-allowed', 'interrupted', 'canceled'].includes(error) ? 'refused' : 'done');
          // iPhone can lose the end of a sentence: the next ones then wait for `cancel`.
          timer = setTimeout(() => { free(); synth.cancel(); tell('done'); }, 4000 + text.length * 150);
          tell('started');
          if (own === turn && utterance) synth.speak(utterance);
        };
        if (ios || !first || (android ? voiceFor(lang) : voices.length)) return speak();
        // Android hands its voices over late.
        ready = () => { if (voiceFor(lang)) speak(); };
        timer = setTimeout(speak, 2000);
      },
      stop() { free(); synth.cancel(); },
      close() { const busy = !!utterance; free(); if (busy) synth.cancel(); synth.removeEventListener('voiceschanged', voicesChanged); },
    };
  },
};

/** Every engine that a page can open. Cluster Mesh chooses; a screen never does. */
export const speechVoices: readonly SpeechVoiceEngine[] = [deviceVoice];
