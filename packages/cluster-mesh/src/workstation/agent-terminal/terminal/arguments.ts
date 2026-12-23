import { TEXTS } from './texts.js';

export type Request =
  | { readonly do: 'talk'; readonly session: 'offer' | 'last' | 'choose' | { readonly id: string }; readonly conductor?: true }
  | { readonly do: 'answer'; readonly text: string }
  | { readonly do: 'models' | 'seats' | 'help' | 'version' }
  | { readonly do: 'wrong'; readonly why: string };

/** The command line of section 3.1 of the design. */
export function readArguments(argv: readonly string[]): Request {
  if (argv[0] === '--conductor') {
    const request = readArguments(argv.slice(1));
    if (request.do === 'talk' && !request.conductor && request.session !== 'choose') return { ...request, conductor: true };
    return request.do === 'wrong' ? request : { do: 'wrong', why: TEXTS.conductorAlone };
  }
  const [first, second, ...rest] = argv;
  const alone = (request: Request): Request => (second === undefined ? request : { do: 'wrong', why: TEXTS.tooManyWords(second) });
  switch (first) {
    case undefined: return { do: 'talk', session: 'offer' };
    case '-c': case '--continue': return alone({ do: 'talk', session: 'last' });
    case '-r': case '--resume':
      if (rest.length > 0) return { do: 'wrong', why: TEXTS.tooManyWords(rest[0]!) };
      return { do: 'talk', session: second === undefined ? 'choose' : { id: second } };
    case '-p': case '--print':
      if (rest.length > 0) return { do: 'wrong', why: TEXTS.tooManyWords(rest[0]!) };
      return second?.trim() ? { do: 'answer', text: second } : { do: 'wrong', why: TEXTS.printNeedsText };
    case 'models': case 'seats': return alone({ do: first });
    case '-h': case '--help': case 'help': return alone({ do: 'help' });
    case '-v': case '--version': return alone({ do: 'version' });
    default: return { do: 'wrong', why: TEXTS.unknownWord(first) };
  }
}

/** `/send <session> <text>`. A name with spaces is put between quotes. */
export function readSend(rest: string): { readonly to: string; readonly text: string } | null {
  const match = /^\s*(?:"([^"]+)"|(\S+))\s+([\s\S]*\S)\s*$/.exec(rest);
  return match ? { to: (match[1] ?? match[2])!, text: match[3]! } : null;
}
