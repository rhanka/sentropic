import type { ModelRow, PeerSession, SessionRow, Status } from '../types.js';

/** Every text that the owner reads. One object, so that a French one can be added beside it. */
type SeatText = { readonly name: string; readonly state: 'ready' | 'refused' | 'login' | 'none'; readonly accounts: number; readonly tools: boolean; readonly code?: string };
const PROGRAM_REFUSED = 'refused by the provider for this program';
const programRefused = (code: string): string => `${PROGRAM_REFUSED}${code ? ` (${code})` : ''}. A new login does not change that.`;
const LOGIN_UNSURE = 'h2a asks for a new login (expired, or program refused: not known)';
/** Date and time of this workstation. */
const day = (iso: string): string => {
  const date = new Date(iso), two = (value: number): string => String(value).padStart(2, '0');
  return Number.isNaN(date.getTime()) ? iso
    : `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const STATES: Readonly<Record<ModelRow['state'], string>> = { ready: 'Ready', answers: 'Answers only, no tools', login: 'Needs a login', down: 'Cannot serve' };
const seatState = (seat: SeatText): string => ({
  ready: `${seat.tools ? 'ready' : 'ready, answers only'}${seat.accounts > 1 ? `, ${seat.accounts} accounts` : ''}`,
  refused: programRefused(seat.code ?? ''), login: LOGIN_UNSURE, none: 'no account',
}[seat.state]);

export const TEXTS = {
  usage: ['Usage:', '  stp                  talk in this folder', '  stp -c               continue the last session', '  stp -r [id]          list the sessions, or open one',
    '  stp -p "text"        one answer for a script: it reads and searches, it never edits or runs', '  stp models           models and accounts',
    '  stp seats            enrol accounts'].join('\n'),
  commandHelp: ['Commands:', '  /model [name]              change the model, the conversation stays', '  /seats                     enrol accounts',
    '  /memory                    what was recalled, and whether this session is recorded', '  /sessions                  running sessions of all CLIs',
    '  /inbox                     read the messages', '  /send <session> <text>     send a message', '  /compact [subject]         replace the start of the conversation by a summary',
    '  /clear                     start a new conversation', '  /help, /exit', '  Ctrl-C stops the reply or the command; twice at an empty prompt, it leaves.',
    '  A line that ends with \\ continues on the next one.'].join('\n'),
  helpHint: '/help shows the commands.',
  tooManyWords: (word: string) => `Not understood: ${word}`,
  unknownWord: (word: string) => `Not understood: ${word}`,
  printNeedsText: '-p needs a text.',
  needsTerminal: (why: string) => `stp needs your terminal${why ? ` (${why})` : ''}. For a script: stp -p "text".`,
  readOnly: (why: string) => `Read and search only: ${why}. No edit, no command, no memory, no messages. If you are not inside an agent, for example in an old tmux session, remove that variable (unset NAME) and start stp again.`,
  continuationPrompt: '. ',
  interruptAgain: 'Ctrl-C again to leave.',
  stopped: 'Stopped.',
  failed: 'The turn failed.',
  agentMissing: 'stp needs @sentropic/chat-core, which is not installed beside cluster-mesh.',
  commandsRefused: (why: string) => `No command can run: ${why}. Reading and editing work.`,
  compacted: 'The start of the conversation is a summary now.',
  cleared: 'New conversation. The previous one stays in: stp -r',
  unknownCommand: (name: string) => `Unknown command: /${name}. /help shows the commands.`,
  commandFailed: (name: string, why: string) => `/${name} failed: ${why}`,
  notInList: 'Type a number of the list, or Enter to leave.',
  status: ({ folder, branch, model, memory, messages, commands }: Status) => [folder.split('/').at(-1) || folder, branch ?? 'no branch', model, `memory ${memory}`,
    messages === null ? 'messages off' : messages === 1 ? '1 message' : `${messages} messages`, `commands: ${commands}`].join(' | '),

  trustPrompt: (folder: string) => `Trust this folder? stp then reads its instructions (AGENTS.md, CLAUDE.md) and its choice of model.\n${folder}\n[y] yes  [Enter] no > `,
  notTrusted: 'Folder not trusted: its instructions and its settings are not used.',
  instructionsRead: (files: readonly string[]) => `Instructions read: ${files.join(', ')}`,
  instructionsLeft: (files: readonly string[]) => `Not read (missing, too long, or outside the folder): ${files.join(', ')}`,
  continueOffer: (row: SessionRow) => `Last session: "${row.title}" (${day(row.updatedAt)})\n[c] continue  [Enter] new session > `,
  sessionsTitle: 'Sessions of this folder:',
  sessionRow: (index: number, row: SessionRow) => `  ${index}  ${day(row.updatedAt)}  ${row.turns} turns  ${row.model ?? '-'}  ${row.title}`,
  sessionPrompt: 'Number, or Enter to leave > ',
  noSession: 'No session in this folder yet: this is a new one.',
  sessionsBusy: 'The sessions of this folder are open in other terminals: this is a new one.',
  unknownEffect: (name: string) => `${name}: interrupted, effects unknown. It is not run again.`,

  programRefused,
  // h2a gives one state to an expired login and to a refused program: without a call in the log, stp cannot tell them apart.
  loginAsked: `${LOGIN_UNSURE}: /seats`,
  loginNeeded: 'the provider refused the login of the account. /seats enrols it again.',
  noSeat: 'no account for this provider: /seats',
  notOffered: 'the provider does not offer this model to the account',
  answersOnly: 'answers only: its seat refuses tools',
  unknownModel: 'unknown model',
  noModel: 'No account can serve a model.',
  nobodyChooses: 'No usable model is configured, and nobody can choose one here. Start stp in a terminal once.',
  modelRefused: (id: string, why: string) => `${id}: ${why}`,
  modelAnswersOnly: (id: string) => `${id} answers only: it cannot read files, edit or run commands.`,
  severalModels: (ids: readonly string[]) => `Several models have this word: ${ids.join(', ')}`,
  anywayWord: 'anyway',
  anywayHint: (id: string) => `To send one more call all the same: /model ${id} anyway`,
  otherModelHint: '/model changes the model.',
  sayAgain: (id: string) => `The model is now ${id}. Your message was not sent again: the up arrow brings it back.`,
  modelsTitle: 'Models that can serve now:',
  modelRow: (index: string, row: ModelRow) => `  ${index.padStart(2)}  ${row.id}${row.state === 'answers' ? '  (answers only)' : ''}`,
  modelPrompt: 'Number, [s] accounts, or Enter to leave > ',
  keepPrompt: (id: string) => `Start with ${id} every time? [y] yes  [Enter] no > `,
  kept: (id: string) => `Kept: stp starts with ${id}.`,
  modelsPage: (rows: readonly ModelRow[], seats: readonly SeatText[]) => [
    ...(['ready', 'answers', 'login', 'down'] as const).flatMap((state) => {
      const some = rows.filter((row) => row.state === state);
      return some.length === 0 ? [] : [`${STATES[state]}:`, ...some.map((row) => `  ${row.id}${row.note && state !== 'answers' ? `  ${row.note}` : ''}`)];
    }), 'Accounts:', ...seats.map((seat) => `  ${seat.name}: ${seatState(seat)}`)].join('\n'),
  configUnreadable: (file: string) => `Not a readable configuration file: ${file}`,
  configNotWritten: (file: string) => `The choice could not be written in ${file}`,
  repositoryKeysIgnored: (names: readonly string[]) => `The configuration of this repository can only choose a model. Ignored: ${names.join(', ')}`,
  repositoryModel: (id: string) => `Model chosen by this repository: ${id}`,

  seatsTitle: 'Accounts:',
  seatRow: (index: string, seat: SeatText) => `  ${index.padStart(2)}  ${seat.name.padEnd(18)} ${seatState(seat)}`,
  seatsKeys: 'A number starts the login of h2a in this terminal. Plain API keys cannot be enrolled here.',
  seatsPrompt: 'Number to enrol, or Enter to leave > ',
  enrolling: (name: string) => `Login of ${name}, by h2a. Ctrl-C leaves it.`,
  enrolled: (name: string) => `${name}: account enrolled.`,
  notEnrolled: (name: string) => `${name}: no account was enrolled.`,
  sharedGatewayRestart: 'The shared gateway of h2a is running and reads the accounts when it starts. Restart it yourself: h2a llm-mesh restart',
  h2aMissing: 'h2a is not on the PATH: stp uses its accounts and its model gateway.',
  h2aWithoutGateway: 'The installed h2a has no model gateway.',
  accountsUnreadable: 'h2a did not give the list of the accounts.',
  modelsUnreadable: 'The model gateway did not give its list of models.',
  gatewayDidNotStart: (log: string) => `The private model gateway did not start. Its log: ${log}`,
  gatewayRefusesSession: 'The model gateway refused to open a session.',

  memoryPrefix: 'memory:',
  memoryNone: 'No memory in this session.',
  memoryOn: (name: string) => `Memory on, as ${name}: your messages and the final answers are recorded.`,
  memoryOff: (why: string) => `Memory off: ${why}. Nothing is recorded. /memory says how to join.`,
  memoryNoName: 'no name for this provider',
  memoryFolderAbsent: 'this folder is not recorded',
  memoryNameAbsent: (name: string) => `${name} has not joined it`,
  memoryUnreadable: 'its files cannot be read',
  memoryJoin: (command: string) => `To join, type this in your own terminal, then the code that it shows:\n  ${command}\nOne name per provider. With --share-text, that provider receives texts recorded by your other CLIs.`,
  memoryRecalled: 'Recalled in this session, not written by you now:',
  memoryNothing: 'Nothing was recalled in this session yet.',

  messagesNone: 'No messages in this session.',
  messagesWithoutH2a: 'h2a is not on the PATH: no messages.',
  messagesNotStarted: 'the message service did not start',
  messagesEnded: 'the message service ended',
  messagesUnreadable: 'the message service gave an unreadable answer',
  messagesNoIdentity: 'the message service gave no name to this session',
  messagesLate: (ms: number) => `the message service did not answer in ${Math.round(ms / 1000)} seconds`,
  messageWithoutText: (type: string) => `(no text; type ${type || 'unknown'})`,
  unknownSender: 'unknown',
  messageFrom: (from: string, at: string) => `From another agent, ${from}, ${day(at)}:`,
  noMessage: 'No new message.',
  noPeer: 'No other running session.',
  peersTitle: 'Running sessions:',
  peerRow: (peer: PeerSession) => `  ${peer.name}  ${peer.folder ?? ''}`,
  sendUsage: 'Usage: /send <session> <text>. /sessions shows the names.',
  sent: (to: string) => `Sent to ${to}.`,
} as const;
