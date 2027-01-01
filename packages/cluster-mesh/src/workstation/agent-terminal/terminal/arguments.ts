// SPDX-License-Identifier: Apache-2.0
import { TEXTS } from './texts.js';

export type ApprovalMode = 'auto' | 'ask' | 'yolo';

export type Request =
  | { readonly do: 'talk'; readonly session: 'offer' | 'last' | 'choose' | { readonly id: string }; readonly conductor?: true; readonly approval?: ApprovalMode }
  | { readonly do: 'answer'; readonly text: string }
  | { readonly do: 'models' | 'key' | 'login' | 'logout' | 'help' | 'version' }
  | { readonly do: 'wrong'; readonly why: string };

/** The command line of section 3.1 of the design. */
export function readArguments(argv: readonly string[]): Request {
  // Only leading flags are options here. A resume ID or print prompt may be literal flag text.
  const [mode, ...restOfArgs] = argv;
  if (mode === '--ask' || mode === '--yolo') {
    const request = readArguments(restOfArgs);
    if (request.do === 'wrong') return request;
    if (request.do !== 'talk' || request.conductor || request.approval) {
      return { do: 'wrong', why: 'Use either --ask or --yolo before an interactive session option.' };
    }
    return { ...request, approval: mode === '--ask' ? 'ask' : 'yolo' };
  }
  const conductor = argv.indexOf('--conductor');
  const literalPrint = argv.length === 2 && (argv[0] === '-p' || argv[0] === '--print');
  if (conductor !== -1 && !literalPrint) {
    if (argv.lastIndexOf('--conductor') !== conductor) return { do: 'wrong', why: TEXTS.conductorAlone };
    const request = readArguments(argv.filter((_, index) => index !== conductor));
    if (request.do === 'talk' && request.session !== 'choose' && !request.approval) return { ...request, conductor: true };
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
    case 'models': return alone({ do: first });
    case 'login': case 'logout': return second === undefined ? { do: first } : { do: 'wrong', why: TEXTS.connectionTakesNoArgs };
    case 'key': return second === undefined ? { do: 'key' } : { do: 'wrong', why: TEXTS.keyTakesNoArgs };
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
