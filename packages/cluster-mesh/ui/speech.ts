import { speechVoices, type SpeechVoice } from '@sentropic/llm-mesh/speech/voice';

/** Until a server decides for the person: no text leaves the device and nothing is paid. */
const allowed = 'endpoint-native';

/** The voice that reads answers aloud in this page. Undefined when no allowed engine can speak here. */
export function readAloudVoice(win: Window & typeof globalThis, engines = speechVoices): SpeechVoice | undefined {
  for (const engine of engines) {
    const voice = engine.capabilities.binding.placement === allowed ? engine.open(win) : undefined;
    if (voice) return voice;
  }
  return undefined;
}
