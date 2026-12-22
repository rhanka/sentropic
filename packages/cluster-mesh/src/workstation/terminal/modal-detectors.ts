/**
 * Pure modal and blocking-activity detectors extracted from h2a's
 * `packages/h2a-runtime/src/onboarding-core.ts` (zero Node built-ins:
 * no `node:child_process`, `node:fs`, `node:os`, or `node:async_hooks`).
 */
export type HostModalCode =
  | 'agy-auth-required'
  | 'cli-auth-required'
  | 'cli-workspace-not-trusted'
  | 'cli-first-run-wizard'
  | 'cli-hooks-review-required'
  | 'cli-permission-prompt-required'
  | 'cli-update-modal-blocking'
  | 'cli-account-mismatch';

export type HostModal = {
  readonly code?: HostModalCode;
  readonly reason: string;
  readonly hint: string;
};

export const CLAUDE_LONG_CONTEXT_CONFIRM =
  /this session is\s+\d+(?:d|h)(?:\s+\d+(?:h|m))?\s+old and\s+\d+(?:\.\d+)?[kmg]?\s+tokens\.[\s\S]*?resuming the full session will consume a substantial portion of your usage limits\.\s+we recommend resuming from a summary\.[\s\S]*?❯\s*1\.\s*resume from summary\s*\(recommended\)[\s\S]*?2\.\s*resume full session as-is[\s\S]*?3\.\s*don't ask me again[\s\S]*?enter to confirm/i;
export const CLAUDE_LONG_CONTEXT_CONFIRM_REASON =
  'Claude is waiting for the exact stale-session summary confirmation';

export const AGY_LOGIN_MENU =
  /Select\s+login\s+method:\s*(?:[>›❯]\s*)?1\.\s+Google\s+OAuth[\s\S]{0,160}2\.\s+Use\s+a\s+Google\s+Cloud\s+project[\s\S]{0,160}↑\/↓\s+Navigate\s*·\s*enter\s+Select/i;

export const VIBE_SIGNIN_DEPRECATION_DIALOG =
  /Switch\s+to\s+Mistral\s+account\s+sign-?in[\s\S]{0,1200}Personal\s+Vibe\s+API\s+keys?\s+are\s+being\s+deprecated[\s\S]{0,1200}(?:\besc\b[^\n]{0,40}\b(?:later|dismiss|skip|close)\b|\b(?:later|dismiss)\b[^\n]{0,20}\besc\b)/i;

export const MODAL_CHOICE = /(^|\n)\s*[›>❯]?\s*1\.\s+\S/;
export const MODAL_CONFIRM = /(?:press\s+)?(?:enter|return)(?:\s+to\s+(?:continue|confirm|select)|\s+(?:continue|confirm))/i;
const VIBE_DIALOG_CONTROL = /(?:←\s*\/?\s*→\s*(?:to\s+)?navigate|\besc\b(?:\s*(?:=|to|:))?\s+(?:cancel|back|exit|quit|later|dismiss|close))/i;
const VIBE_DIALOG_CONFIRM = /(?:press\s+)?(?:enter|return)(?:\s+to)?\s+(?:continue|confirm|select)/i;
export const BLOCKING_ACTIVITY =
  /\b(?:compacting conversation|summarizing conversation|generating summary)\b|\besc to interrupt\b|\bctrl\+c to cancel\b|press up to edit queued messages/i;

function captureTailLines(text: string, lineCount = 35): string {
  return text.split(/\r?\n/).slice(-lineCount).join('\n');
}

function hasBottomComposerWithoutModalFooter(
  tail: string,
  promptLineRe: RegExp,
  options: { readonly allowBarePrompt?: boolean; readonly requireChrome?: RegExp } = {},
): boolean {
  const lines = tail.split(/\r?\n/);
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (promptLineRe.test(lines[i]!)) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return false;
  const fromPromptDown = lines.slice(lastIdx).join('\n');
  if (
    MODAL_CONFIRM.test(fromPromptDown) ||
    /(?:^|\n)\s*[›>❯]?\s*\d+\.\s+\S/.test(fromPromptDown) ||
    /↑\/↓\s*Navigate|\bNo,\s*exit\b|\besc\s+(?:to\s+)?(?:cancel|back)\b/i.test(fromPromptDown)
  ) {
    return false;
  }
  if (options.requireChrome && !options.requireChrome.test(fromPromptDown)) {
    if (!options.allowBarePrompt) return false;
    return /^[❯›>]\s*(?:Ready)?\s*$/.test(lines[lastIdx]!.trim());
  }
  return true;
}

function activeComposerAfterMatch(capture: string, matchEndIndex: number, profile?: string): boolean {
  const after = capture.slice(matchEndIndex);
  if (after.trim().length === 0) return false;
  const tail = captureTailLines(after, 12);
  if (profile === 'agy') {
    return (
      hasBottomComposerWithoutModalFooter(tail, /^\s*(?:│\s*)?>/, { requireChrome: /\?\s*for\s+shortcuts/i }) ||
      hasBottomComposerWithoutModalFooter(tail, /^\s*❯\s*Ready\s*$/)
    );
  }
  if (profile === 'codex') {
    return hasBottomComposerWithoutModalFooter(tail, /^\s*›(?:\s+(?!\d+\.)|\s*$)/, {
      requireChrome: /(?:·\s*(?:~|\/)|\?\s*for\s+shortcuts)/i,
    });
  }
  if (profile === 'muse') {
    return hasBottomComposerWithoutModalFooter(tail, /^\s*❯(?:\s+(?!\d+\.)|\s*$)/, { requireChrome: /·\s*(?:~|\/)/ });
  }
  if (profile === 'vibe') {
    return hasBottomComposerWithoutModalFooter(tail, /^\s*(?:│\s*)?>/, {
      requireChrome: /(?:shift\+tab|\?\s*for\s+shortcuts|ctrl\+[a-z]|(?:^|\s)\/(?:help|model|config)\b)/i,
    });
  }
  if (hasBottomComposerWithoutModalFooter(tail, /^\s*(?:│\s*)?>/, { requireChrome: /\?\s*for\s+shortcuts/i })) return true;
  if (hasBottomComposerWithoutModalFooter(tail, /^\s*›(?:\s+(?!\d+\.)|\s*$)/, {
    requireChrome: /(?:·\s*(?:~|\/)|\?\s*for\s+shortcuts)/i,
  })) return true;
  return hasBottomComposerWithoutModalFooter(tail, /^\s*❯(?:\s+(?!\d+\.)|\s*$)/, {
    allowBarePrompt: true,
    requireChrome: /(?:·\s*(?:~|\/)|auto mode on|shift\+tab|\?\s*for\s+shortcuts|bypass\s+permissions|plan\s+mode|claude\s*·)/i,
  });
}

function testNamedModal(capture: string, pattern: RegExp, profile?: string): boolean {
  const re = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
  const match = re.exec(capture);
  if (!match) return false;
  return !activeComposerAfterMatch(capture, match.index + match[0].length, profile);
}

export function isClaudeLongContextConfirm(capture: string): boolean {
  return CLAUDE_LONG_CONTEXT_CONFIRM.test(capture);
}

export function isVibeSignInDeprecationDialog(capture: string): boolean {
  const activeRegion = capture.length > 4096 ? captureTailLines(capture, 50) : capture;
  return testNamedModal(activeRegion, VIBE_SIGNIN_DEPRECATION_DIALOG, 'vibe');
}

export const NAMED_HOST_MODALS: ReadonlyArray<{
  readonly match: RegExp;
  readonly profiles?: readonly string[];
  readonly exclude?: RegExp;
  readonly modal: HostModal;
}> = [
  {
    profiles: ['claude'],
    match: /This session belongs to another account[\s\S]{0,480}(?:Change login|Copy to)/i,
    modal: {
      code: 'cli-account-mismatch',
      reason: 'Claude is showing its account-mismatch prompt on resume',
      hint: 'cursor is on Exit — choose in person; h2a will not send a key',
    },
  },
  {
    profiles: ['claude'],
    match: CLAUDE_LONG_CONTEXT_CONFIRM,
    modal: {
      reason: CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
      hint: 'answer the summary confirmation once interactively (or let Claude resume from summary), then relaunch',
    },
  },
  {
    profiles: ['agy'],
    match: AGY_LOGIN_MENU,
    modal: { code: 'agy-auth-required', reason: 'AGY requires authentication', hint: 'run agy interactively to sign in, then relaunch' },
  },
  {
    match: /(?:Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+project\?[\s\S]{0,360}Yes,\s*I\s+trust\s+this\s+folder[\s\S]{0,200}(?:No,\s*exit|↑\/↓\s+Navigate\s*·\s*enter\s+Confirm)|Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+directory\?[\s\S]{0,240}(?:1\.\s+|Yes,\s*)[\s\S]{0,160}(?:enter\s+to\s+confirm|confirm))/i,
    modal: {
      code: 'cli-workspace-not-trusted',
      reason: 'AGY is waiting on its project-trust prompt (directory-trust)',
      hint: 'approve this directory once in an owner terminal via `h2a trust agy <dir>` (never inside an agent session), then relaunch',
    },
  },
  {
    profiles: ['agy'],
    match: /(?:Welcome\s+to\s+(?:the\s+)?Antigravity\s+CLI[\s\S]{0,240}Choose\s+(?:a\s+|your\s+)?color\s+(?:scheme|theme)[\s\S]{0,1600}(?:\[Next\]|enter\s+(?:Confirm|to\s+continue))|Terms\s+of\s+Service\s*&\s*Data\s+Use[\s\S]{0,900}(?:\[Done\]|enter\s+Confirm))/i,
    modal: {
      code: 'cli-first-run-wizard',
      reason: 'AGY is waiting on its first-run onboarding wizard',
      hint: 'complete first-run onboarding once in an interactive owner terminal, then relaunch',
    },
  },
  {
    profiles: ['muse'],
    match: /Do\s+you\s+trust\s+this\s+workspace\?[\s\S]{0,320}Trust\s+and\s+continue/i,
    modal: {
      code: 'cli-workspace-not-trusted',
      reason: 'Muse is waiting on its workspace-trust prompt (directory-trust)',
      hint: 'approve this directory once in an interactive Muse session, then relaunch',
    },
  },
  {
    match: /(?:Folder\s+access[\s\S]{0,300}(?:Trust\s+this\s+(?:folder|directory)\?[\s\S]{0,320}Trust\s+and\s+continue|You\s+are\s+running\s+Codex[\s\S]{0,200}1\.\s+Yes,\s*continue)[\s\S]{0,200}(?:enter\s+(?:to\s+)?(?:continue|confirm)|Back\s+to\s+Agent\s+Command\s+Center)|Trust\s+this\s+(?:folder|directory)\?[\s\S]{0,320}(?:›\s*1\.|1\.)?\s*Trust\s+and\s+continue[\s\S]{0,200}(?:enter\s+continue|Back\s+to\s+Agent\s+Command\s+Center)|Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+directory\?[\s\S]{0,200}(?:[›>❯]?\s*1\.\s*Yes,\s*continue)[\s\S]{0,160}Press\s+(?:enter|return)\s+to\s+continue)/i,
    modal: {
      code: 'cli-workspace-not-trusted',
      reason: 'Codex is waiting on its directory-trust prompt',
      hint: 'approve this directory once in an interactive Codex session, then relaunch',
    },
  },
  {
    match: /(?:Quick\s+safety\s+check:\s*Is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust\?|Do\s+you\s+trust\s+the\s+files\s+in\s+this\s+folder\?)[\s\S]{0,260}(?:[›>❯]?\s*1\.|Yes,\s*(?:proceed|I\s+trust\s+this\s+folder|continue))[\s\S]{0,160}(?:(?:Enter|Return)\s+to\s+(?:confirm|continue)|Esc\s+to\s+(?:cancel|exit)|No,\s*exit)/i,
    modal: {
      code: 'cli-workspace-not-trusted',
      reason: 'Claude Code is waiting on its directory-trust prompt',
      hint: 'approve this directory once in an interactive Claude Code session, then relaunch',
    },
  },
  {
    profiles: ['gemini'],
    match: /(?:Folder\s+access[\s\S]{0,240}(?:1\.|Yes)|Do\s+you\s+trust\s+this\s+(?:folder|directory)\?)[\s\S]{0,240}(?:1\.|Yes,\s*trust)[\s\S]{0,160}(?:enter|return|confirm|continue|esc)/i,
    modal: { code: 'cli-workspace-not-trusted', reason: 'the host is waiting on its directory-trust prompt', hint: 'approve this directory once interactively, then relaunch' },
  },
  {
    profiles: ['claude', 'codex', 'gemini', 'muse'],
    match: /(?:hooks?\s+(?:need\s+review|are\s+new\s+or\s+changed|require\s+review)|hook\s+is\s+new\s+or\s+changed|new\s+or\s+changed\s+hooks?|Review\s+(?:plugin|project)\s+hooks?)[\s\S]{0,360}(?:[›>❯]?\s*1\.\s*(?:Review\s+hooks|Approve|Trust)|Continue\s+without\s+trusting)/i,
    modal: {
      code: 'cli-hooks-review-required',
      reason: 'the host is waiting on its hook-review prompt',
      hint: "review and approve hooks once interactively in this workspace (on Codex, an interactive session can also choose '3. Continue without trusting (hooks won't run)' for this session (persistence not verified)), then relaunch",
    },
  },
  {
    profiles: ['claude'],
    match: /(?:Welcome\s+to\s+Claude\s+Code[\s\S]{0,240}(?:Choose\s+the\s+text\s+style|Let's\s+get\s+started|Select\s+login\s+method)[\s\S]{0,240}(?:1\.|Dark\s+mode|Press\s+Enter|Enter\s+to\s+continue)|Choose\s+the\s+text\s+style\s+that\s+looks\s+best[\s\S]{0,240}(?:Press\s+Enter|Enter\s+to\s+continue|1\.))/i,
    modal: { code: 'cli-first-run-wizard', reason: 'Claude Code is waiting on its first-run onboarding wizard', hint: 'complete first-run onboarding once in an interactive owner terminal, then relaunch' },
  },
  {
    profiles: ['codex', 'gemini', 'muse'],
    match: /(?:Welcome\s+to\s+(?:Gemini\s+CLI|Mistral\s+Vibe)[\s\S]{0,240}(?:1\.|Theme|Login|Enter|Continue)|Get\s+started[\s\S]{0,180}(?:Login|Theme)[\s\S]{0,180}(?:1\.|Enter|Continue)|(?:Select|Choose)\s+(?:a\s+)?(?:color\s+)?theme[\s\S]{0,240}(?:1\.|Enter\s+to\s+(?:continue|confirm)|Apply))/i,
    modal: { code: 'cli-first-run-wizard', reason: 'the host is waiting on its first-run onboarding wizard', hint: 'complete first-run onboarding once in an interactive owner terminal, then relaunch' },
  },
  {
    profiles: ['claude', 'codex', 'gemini', 'muse', 'agy'],
    match: /(?:WARNING:\s*Claude\s+Code\s+running\s+in\s+Bypass\s+Permissions\s+mode[\s\S]{0,240}Yes,\s*I\s+accept|(?:[›>❯]?\s*1\.\s+Yes\b[\s\S]{0,120}(?:No,\s*reject|Esc\s+to\s+cancel)|Allow\s+once[\s\S]{0,120}(?:Allow\s+always|No,\s*reject|Deny|Esc\s+to\s+cancel))|(?:Do\s+you\s+want\s+to\s+proceed\?|Allow\s+this\s+(?:tool|command)\?)[\s\S]{0,160}(?:1\.|Yes|Allow)[\s\S]{0,120}(?:Enter\s+to|Esc|Deny|\b2\.\s*No))/i,
    modal: { code: 'cli-permission-prompt-required', reason: 'the host is waiting on an interactive permission prompt', hint: 'answer or configure the permission prompt interactively, then relaunch' },
  },
  {
    profiles: ['vibe'],
    match: VIBE_SIGNIN_DEPRECATION_DIALOG,
    modal: {
      code: 'cli-auth-required',
      reason: 'Vibe is showing its "Switch to Mistral account sign-in" deprecation dialog (Personal Vibe API keys are being deprecated)',
      hint: 'dismiss the dialog with Esc (later) or complete Mistral account sign-in interactively, then relaunch',
    },
  },
  {
    profiles: ['vibe'],
    match: /A\s+new\s+Vibe\s+release\s+is\s+available[\s\S]{0,480}(?:Update\s+now|Continue\s+with\s+current\s+version)/i,
    modal: {
      code: 'cli-update-modal-blocking',
      reason: 'Vibe is waiting on its "A new Vibe release is available" modal (Update now / Continue with current version), drawn before the composer',
      hint:
        'cluster-mesh does not answer this modal. Either update Vibe yourself (`vibe update`), or turn its update check off as Vibe documents: ' +
        '`enable_update_checks = false` in ~/.vibe/config.toml (or VIBE_ENABLE_UPDATE_CHECKS=false in the launch environment), then relaunch',
    },
  },
  {
    profiles: ['claude', 'codex', 'gemini', 'muse', 'agy'],
    match: /update\s+available[\s\S]{0,240}(?:\b1\.\s+\S[\s\S]{0,120}(?:Enter|Return|esc)|Press\s+(?:Enter|Return)\s+to\s+(?:update|continue|confirm)|Enter\s+to\s+(?:update|continue|confirm)|\[y\/N\])/i,
    modal: { code: 'cli-update-modal-blocking', reason: 'the host is waiting on its update prompt', hint: 'answer the host update prompt once in an interactive session, then relaunch' },
  },
  {
    profiles: ['claude', 'codex', 'gemini', 'muse'],
    match: /(?:Sign\s+in\s+with[\s\S]{0,200}(?:\b1\.|Browser|API\s+key)[\s\S]{0,120}(?:Enter|Return|Select|Continue)|Please\s+authenticate\s+to\s+continue[\s\S]{0,160}(?:Enter|Browser|key)|Enter\s+your\s+(?:Anthropic|OpenAI|Google|Mistral)\s+API\s+key\s*:?|Choose\s+login\s+method:[\s\S]{0,200}(?:1\.[\s\S]{0,120}Enter))/i,
    exclude: /Google\s+OAuth[\s\S]{0,120}Google\s+Cloud\s+project/i,
    modal: { code: 'cli-auth-required', reason: 'the host is waiting on authentication', hint: 'run the CLI interactively in an owner terminal to authenticate, then relaunch' },
  },
];

export function detectNamedHostModal(capture: string, profile?: string): HostModal | undefined {
  const activeRegion = capture.length > 4096 ? captureTailLines(capture, 50) : capture;
  for (const entry of NAMED_HOST_MODALS) {
    if (entry.profiles && profile !== undefined && !entry.profiles.includes(profile)) continue;
    if (entry.exclude?.test(activeRegion)) continue;
    if (testNamedModal(activeRegion, entry.match, profile)) return entry.modal;
  }
  return undefined;
}

export function detectHostModal(capture: string, profile?: string): HostModal | undefined {
  const named = detectNamedHostModal(capture, profile);
  if (named !== undefined) return named;
  const activeRegion = captureTailLines(capture.length > 4096 ? captureTailLines(capture, 50) : capture, 25);
  let choiceMatch = MODAL_CHOICE.exec(activeRegion);
  let confirmMatch = choiceMatch ? MODAL_CONFIRM.exec(activeRegion) : null;
  if ((!choiceMatch || !confirmMatch) && (profile === 'vibe' || profile === undefined)) {
    choiceMatch = VIBE_DIALOG_CONTROL.exec(activeRegion);
    confirmMatch = choiceMatch ? VIBE_DIALOG_CONFIRM.exec(activeRegion) : null;
  }
  if (!choiceMatch || !confirmMatch) return undefined;
  const matchEnd = Math.max(choiceMatch.index + choiceMatch[0].length, confirmMatch.index + confirmMatch[0].length);
  if (activeComposerAfterMatch(activeRegion, matchEnd, profile)) return undefined;
  return {
    reason: 'the host is waiting on a modal choice prompt',
    hint: 'answer the host prompt once in an interactive session, then relaunch',
  };
}

export function agyPaneHasComposer(capture: string): boolean {
  const hasComposer =
    /(?:^|\n)\s*(?:│\s*)?>\s*(?:[^│\n]*│\s*)?$/m.test(capture) ||
    /(?:─+|╭─+╮)[\s\S]{0,400}(?:^|\n)\s*(?:│\s*)?>/m.test(capture);
  return hasComposer && /\?\s*for shortcuts/i.test(capture);
}

export function paneHasDrawnUi(capture: string): boolean {
  const lines = capture.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  if (lines.length >= 2) return true;
  return capture.trimEnd().length >= 8 || /[❯›>]/.test(capture);
}

export function paneHasBlockingActivity(capture: string): boolean {
  const recentLines = capture.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).slice(-12).join('\n');
  return (
    BLOCKING_ACTIVITY.test(recentLines) ||
    /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:compacting|working|thinking|running|loading)/i.test(recentLines)
  );
}
