type Voice = Pick<SpeechSynthesisVoice, 'name' | 'lang' | 'localService' | 'default'>;
class Utterance {
  voice?: Voice | null;
  onend = () => {};
  onerror = (_event: { error: string }) => {};
  readonly text: string;
  constructor(text: string) { this.text = text; }
}

/** The speech of a browser. A sentence lasts until `end`. */
export function speech(voices: Voice[] = [
  { name: 'server', lang: 'fr-CA', localService: false, default: true },
  { name: 'local fr', lang: 'fr-FR', localService: true, default: true },
  { name: 'local fr-CA', lang: 'fr_CA', localService: true, default: false },
  { name: 'local en', lang: 'en-US', localService: true, default: true },
]) {
  const calls: string[] = [];
  const said: Utterance[] = [];
  const speechSynthesis = Object.assign(new EventTarget(), {
    getVoices: () => voices,
    cancel() { calls.push('cancel'); },
    speak(utterance: Utterance) { calls.push(utterance.text); said.push(utterance); },
  });
  return { calls, said, setVoices(next: Voice[]) { voices = next; speechSynthesis.dispatchEvent(new Event('voiceschanged')); }, end: () => said.at(-1)!.onend(), api: { speechSynthesis, SpeechSynthesisUtterance: Utterance } };
}
