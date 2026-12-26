export type Passage = { from: number; to: number };

const clients: Record<string, string> = {
  curl: 'u', wget: 'u', httpie: 'u', mysql: 'p', psql: 'p', sshpass: 'p', 'redis-cli': 'a',
};
const NETRC = /\bmachine\s+\S+\s+login\s+\S+\s+password\s+/gi;
const CLIENT = /\b(curl|wget|httpie|mysql|psql|sshpass|redis-cli)\b|[;&|\n]|(?:^|[ \t])-(?:[upa]|-(?:password|token)\b)/gi;
const COOKIE = /(?:^|\n)[ \t]*(?:set-)?cookie:(?:[ \t]*\r?\n[ \t]+)?[^\n]*/gi;
const PAIR = /[:;]\s*([^=:;\s]+)[ \t]*=[ \t]*/g;
const BASIC = /\bbasic[ \t]+((?=[a-z\d+/=]{8})[a-z\d+/]+={0,2})/gi;

/** A shell word can contain several quoted parts and escaped spaces. */
export function wordEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && (text[i + 1] === '\n' || text.startsWith('\r\n', i + 1))) {
      i += text[i + 1] === '\r' ? 2 : 1;
      while (text[i + 1] === ' ' || text[i + 1] === '\t') i++;
    } else if (c === '\\' && quote !== "'") i++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (/[\s;|&]/.test(c)) return i;
  }
  return text.length;
}

export function* argumentsToMask(text: string, live = false): Generator<Passage> {
  for (const match of text.matchAll(BASIC)) {
    const to = match.index! + match[0].length;
    yield { from: to - match[1]!.length, to };
  }
  for (const match of text.matchAll(COOKIE)) {
    const header = match[0];
    for (const pair of header.matchAll(PAIR)) {
      if (!/(?:session|sid|token|auth)/i.test(pair[1]!)) continue;
      const start = pair.index! + pair[0].length;
      const end = header.indexOf(';', start);
      yield { from: match.index! + start, to: match.index! + (end < 0 ? header.length : end) };
    }
  }
  const netrc = new RegExp(NETRC);
  while (netrc.exec(text)) {
    const from = netrc.lastIndex;
    const to = wordEnd(text, from);
    yield { from, to };
    netrc.lastIndex = to;
  }
  const command = new RegExp(CLIENT);
  let flag: string | undefined;
  for (let match; (match = command.exec(text));) {
    if (match[1]) { flag = clients[match[1].toLowerCase()]; continue; }
    const option = match[0].trim();
    if (!option.startsWith('-')) {
      const before = text[match.index - 1] === '\r' ? match.index - 2 : match.index - 1;
      if (text[before] !== '\\') flag = undefined;
      continue;
    }
    if (option.startsWith('--') ? !/\s/.test(text[command.lastIndex] ?? '') : option !== '-' + flag) continue;
    let from = command.lastIndex;
    while (from < text.length && /[ \t]/.test(text[from]!)) from++;
    const to = wordEnd(text, from);
    const word = text.slice(from, to);
    if (!word || (option === '-u' && !word.includes(':') && !(live && to === text.length))) continue;
    yield { from, to };
    command.lastIndex = to;
  }
}
