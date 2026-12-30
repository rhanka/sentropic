export type StopMarker = 'running' | 'gone' | 'unknown';

const TIMEOUT = 40 * 60 * 1000;
const THINKING = /^[A-Z][a-z]+ing\b|^[A-ZÉ][a-zéèêàç]+(?:tion|sion|ment|ance|ence)s? (?:de|des|du|d['’]|sur|en)\b/;
const TOOL = /^(?:Recherche|Connexion|Utilisation|Analyse|Lecture|Searching|Searched|Connecting|Connected|Using|Reading|Analy[sz]ing)\b/i;

function validJson(text: string): boolean {
  const parses = (value: string) => {
    try { JSON.parse(value); return true; } catch { return false; }
  };
  const lines = text.split('\n').filter((line) => line.trim());
  return parses(text) || (lines.length > 0 && lines.every(parses));
}

function incomplete(text: string): boolean {
  if (!text) return true;
  if (text.length < 200 && !text.includes('\n') && (
    /(?:…|\.\.\.|:)$/.test(text) || (!/[.!?;)\]`]$/.test(text) && THINKING.test(text)) || TOOL.test(text)
  )) return true;

  let fence: { marker: string; json: boolean; lines: string[] } | undefined;
  for (const line of text.split('\n')) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && match) {
      fence = { marker: match[1], json: /^\s*json\b/i.test(match[2]), lines: [] };
    } else if (fence && match && match[1].startsWith(fence.marker) && !match[2].trim()) {
      if (fence.json && !validJson(fence.lines.join('\n'))) return true;
      fence = undefined;
    } else if (fence?.json) fence.lines.push(line);
  }
  return !!fence || (/^[\[{]/.test(text) && !validJson(text));
}

export function answerState(sample: {
  text: string; stop: StopMarker; startedAt: number; changedAt: number; now: number; quietMs: number;
}): 'running' | 'complete' | 'doubtful' {
  if (sample.now - sample.startedAt >= TIMEOUT) return 'doubtful';
  if (sample.stop === 'running' || sample.now - sample.changedAt < sample.quietMs || incomplete(sample.text.trim())) {
    return 'running';
  }
  return sample.stop === 'gone' ? 'complete' : 'doubtful';
}
