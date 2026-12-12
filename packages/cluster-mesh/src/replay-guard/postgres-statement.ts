import { ReplayGuardConfigError } from './contract.js';

const transactionCommands = new Set([
  'BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'ABORT', 'END', 'SAVEPOINT', 'RELEASE', 'PREPARE',
]);

// Recognize PostgreSQL lexical units before translating dialect-neutral bind
// markers. The extended query protocol also enforces a single statement.
const token = /(?:[ \t\n\r\f\v]+|--[^\r\n]*|\/\*|[eE]'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(?:[a-zA-Z_\x80-\uffff][a-zA-Z_0-9\x80-\uffff]*)?\$|[a-zA-Z_\x80-\uffff][a-zA-Z_0-9$\x80-\uffff]*|[;?]|[^'"\s])/y;

const blockCommentEnd = (sql: string, start: number): number => {
  let depth = 1;
  let cursor = start;
  while (cursor < sql.length && depth > 0) {
    const pair = sql.slice(cursor, cursor + 2);
    if (pair === '/*') depth += 1;
    else if (pair === '*/') depth -= 1;
    cursor += pair === '/*' || pair === '*/' ? 2 : 1;
  }
  if (depth > 0) throw new ReplayGuardConfigError('unclosed PostgreSQL block comment');
  return cursor;
};

export const replayStatement = (sql: string): string => {
  let cursor = 0;
  let firstToken = true;
  let terminated = false;
  let parameter = 0;
  let text = '';
  while (cursor < sql.length) {
    token.lastIndex = cursor;
    const match = token.exec(sql);
    if (!match) throw new ReplayGuardConfigError('invalid quoting in PostgreSQL statement');
    const [part] = match;
    let end = token.lastIndex;
    if (part === '/*') end = blockCommentEnd(sql, end);
    const trivia = part === '/*' || part.startsWith('--') || part.trim() === '';
    if (!trivia) {
      if (terminated || (firstToken && part === ';')) {
        throw new ReplayGuardConfigError('the replay transaction session requires one PostgreSQL statement');
      }
      if (firstToken && transactionCommands.has(part.toUpperCase())) {
        throw new ReplayGuardConfigError('transaction control is reserved for the replay guard');
      }
      firstToken = false;
      terminated = part === ';';
      if (part.startsWith('$') && part.endsWith('$') && part.length > 1) {
        const closing = sql.indexOf(part, end);
        if (closing < 0) throw new ReplayGuardConfigError('unclosed PostgreSQL dollar quote');
        end = closing + part.length;
      }
    }
    text += part === '?' ? '$' + (++parameter) : sql.slice(cursor, end);
    cursor = end;
  }
  if (firstToken) throw new ReplayGuardConfigError('the replay transaction session requires a PostgreSQL statement');
  return text;
};
