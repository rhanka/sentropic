// The elements of `@sentropic/design-system-elements/chat-code` as this page uses them. No published
// version gives the lines marked « ask » yet: `elements.ts` draws the thread here until one does.
// An element says nothing by itself: every word comes from the page, in the one language of the page.

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';
/** Ask: the shape of a status. The design system has the dot alone. */
export type Shape = 'dot' | 'close' | 'play' | 'more' | 'pause' | 'loop' | 'circle' | 'point';
type Words = Readonly<Record<string, string>>;

export interface ChatSession {
  /** Grouping keys stay in memory. Labels alone never prove membership. */
  readonly portfolioId?: string;
  readonly portfolioName?: string;
  readonly portfolioOrder?: number;
  /** The repository, when no workspace is verified. Opaque: its label is never an identity. */
  readonly repoId?: string;
  readonly repoOrder?: number;
  /** The person did not share it. */
  readonly unshared?: boolean;
  /** What the person has to know before a tap, in sight at the end of the row. `alone`: it stands for the sign.
   * `shown`: only where the title has room next to it, or never. It is always in the tooltip and in the spoken text. */
  readonly mark?: { readonly text: string; readonly alone: boolean; readonly shown?: 'wide' | 'never' };
  /** Its place in the list of the workstation. A new state does not change it. */
  readonly received?: number;
  readonly parentId?: string;
  readonly role?: string;
  readonly stationId?: string;
  readonly stationName?: string;
  readonly workspaceId?: string;
  readonly workspaceName?: string;
  readonly id: string;
  readonly title: string;
  readonly agent?: string;
  /** Ask: one sign before the title, without a word next to it. `statusLabels` names it for a screen reader and a mouse. */
  readonly status?: string;
  /** Ask: before the agent, what no sign says. */
  readonly note?: string;
  readonly disabled?: boolean;
  /** Ask: after the agent, the model that answers. */
  readonly model?: string;
  /** Ask: next to the model, the one that answered in its place. */
  readonly served?: string;
  /** Ask: then what tells this row from its neighbours: its workspace, its start. */
  readonly detail?: string;
  /** Ask: then figures of the session. Each text stays together as long as it fits on a line. */
  readonly facts?: readonly string[];
  /** After the last line of the conversation, as the page writes it. `labels.progress` says what it is. */
  readonly relativeTime?: string;
  /** Ask: the last line of the conversation, on one line cut by the element. */
  readonly preview?: string;
  /** Ask: something was said since the session was last open. Apart from its state. */
  readonly unread?: boolean;
  /** Ask: how many requests wait for an answer. */
  readonly pendingCount?: number;
}
export interface ChatSessionGroup {
  readonly id: string;
  /** Empty: no heading. */
  readonly label: string;
  readonly sessions: readonly ChatSession[];
  /** Ask: the sessions that the site left out, said under the group. */
  readonly omittedCount?: number;
}
export interface SessionListProperties {
  readonly label: string;
  readonly groups: readonly ChatSessionGroup[];
  readonly activeId: string | undefined;
  readonly controlled: true;
  readonly statusLabels: Words;
  readonly statusTones: Readonly<Record<string, Tone>>;
  /** Ask. */
  readonly statusSigns: Readonly<Record<string, Shape>>;
  readonly locale: string;
  readonly emptyLabel: string;
  /** Ask: under the sessions, what holds for the figures of them all. Empty when no row has any. */
  readonly legend: string;
  /** Ask. */
  readonly labels: { readonly unread: string; readonly progress: string; pending(count: number): string; omitted(count: number): string };
}
/**
 * Ask: a text that a person judges before an answer. It is in pieces when it holds signs that no one sees: each of them is written out in
 * a piece with a `name`. The element draws it on a mark, and a screen reader says its name: the same letters, typed, never look or sound like it.
 */
export type ChatText = string | readonly { readonly text: string; readonly name?: string }[];
/** Ask: a line of a file. `change`: what is done to it. */
export interface ChatLine {
  readonly text: ChatText;
  readonly change?: 'removed' | 'added';
  readonly prompt?: boolean;
  readonly description?: ChatText;
}
/** Ask: an argument of a call, made to be read. A text goes on under itself, never past the side. */
export type ChatArgument = { readonly name?: ChatText } & ({ readonly text: ChatText } | { readonly lines: readonly ChatLine[] });
/** An answer that the person can give with one tap. `description`: under the label, for an option of the agent. */
export interface ChatChoice { readonly value: string; readonly label: ChatText; readonly description?: ChatText }
export type ChatBlock =
  | {
    readonly type: 'text'; readonly id: string; readonly text: string;
    /** Ask: a line under the text: the workstation cut it. */
    readonly notice?: string;
  }
  | {
    readonly type: 'tool-call'; readonly id: string; readonly toolCallId: string; readonly toolName: string;
    readonly status: 'running' | 'completed' | 'failed'; readonly summary?: string; readonly result?: string;
    /** Ask: what an open call asks, one argument after the other. The same list is not drawn again, and what is on screen stays when it grows. */
    readonly args: readonly ChatArgument[];
    readonly question?: { readonly args: readonly ChatArgument[]; readonly instruction: string };
    readonly coveredByQuestion?: boolean;
    readonly truncated: boolean; readonly expanded: boolean; readonly statusLabels: Words;
    readonly labels: { readonly args: string; readonly result: string; readonly truncated: string };
  }
  | {
    /**
     * In the thread as long as it waits for the person. Without a choice it is read here and answered elsewhere. Without a title
     * it is over: only `status` stays, on its own line.
     */
    readonly type: 'permission'; readonly id: string; readonly toolCallId: string; readonly toolName: string;
    /** `disabled`: they stay where they are, and none of them answers. */
    readonly choices: readonly ChatChoice[]; readonly controlled: true; readonly cancelValue: null; readonly disabled: boolean;
    /** Ask: `target` is whole, in fixed width, in a frame of its own: the button stays in reach under it. Empty: no frame. */
    readonly detail: string; readonly target: string;
    /** Ask: with choices, the whole request, one argument after the other. All of it in one frame. */
    readonly args?: readonly ChatArgument[];
    /** Ask: the value that was chosen, and what became of it. */
    readonly chosen?: string; readonly status?: string; readonly expiresAt?: number; readonly outcome?: string;
    /** Ask: a line under both: the workstation cut them. */
    readonly notice?: string;
    /** Read-only guidance for a request that must be answered on the workstation. */
    readonly labels: { readonly title: string; readonly fallbackAction: string; readonly more?: string };
  };
export interface ChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly status: 'processing' | 'completed' | 'failed';
  readonly variant: 'code';
  readonly blocks: readonly ChatBlock[];
  /** Ask: who speaks, for a screen reader. */
  readonly authorLabel: string;
  /** Ask: a line above the message: something is missing just before it. */
  readonly notice?: string;
  /** Ask: a line under the message: why its turn did not end well. */
  readonly outcome?: string;
  readonly files?: readonly import('../chat/files.ts').FileLabel[];
  readonly delivery?: { id: number; label: string; reason?: string; notice?: string; refused: boolean };
}
/** Ask: a place in the reading. `offset`: from the top of the thread to the top of that block. */
export interface ThreadAnchor {
  readonly messageId: string;
  readonly blockId?: string;
  readonly offset: number;
  /** UTF-16 offset of the first visible character in the raw block text. */
  readonly character?: number;
  /** Distance from the top of the thread to the top of that character's line. */
  readonly line?: number;
}
export interface ThreadProperties {
  readonly label: string;
  /** Ask: a message that is the same object is not drawn again. */
  readonly messages: readonly ChatMessage[];
  /** Ask: `latest` while the person reads above the end, `newActivity` once something arrives. */
  readonly labels: { readonly latest: string; readonly newActivity: string; readonly older: string; readonly loadingOlder: string };
  /**
   * Ask: a control above the oldest message. It sends `st-thread-older`, and so does the top of the thread once it is in
   * sight. `undefined` while nobody knows: no control, and the top asks all the same. The place of the control is kept
   * from then on, so that no line moves when it comes or goes.
   */
  readonly hasOlder: boolean | undefined;
  /** Ask: the control waits, and asks for nothing. */
  readonly loadingOlder: boolean;
  /** Ask: said in the place of the control: what came before cannot be read. */
  readonly olderNotice?: string;
}
export interface ThreadMethods {
  /** Ask: at most 3 px from the end, read before an addition. */
  readonly atBottom: boolean;
  /** Ask. */
  captureAnchor(): ThreadAnchor | null;
  /** Ask: false when that message is not there. */
  restoreAnchor(anchor: ThreadAnchor): boolean;
  /** Ask. */
  scrollToLatest(options?: { readonly focus?: boolean }): void;
}

/** The `detail` of each event. The last one is asked for. */
export interface ElementEvents {
  'st-tool-toggle': { readonly toolCallId: string; readonly expanded: boolean };
  /** One tap on a choice of a card in sight. A press that came too early, or that began elsewhere, sends nothing. */
  'st-permission-choice': { readonly toolCallId: string; readonly value: string };
  /** The person goes where the request is answered. */
  'st-permission-fallback': { readonly toolCallId: string };
  /** `byHand`: the person used the control or went up. Otherwise the top was in sight without a gesture. */
  'st-thread-older': { readonly byHand: boolean };
}

/** `assign` sets several properties with one drawing. */
type Drawn<Properties, Methods> = HTMLElement & Methods & { assign(values: Partial<Properties>): void };
export interface Elements {
  'st-chat-thread': Drawn<ThreadProperties, ThreadMethods>;
}

export function element<Tag extends keyof Elements>(parent: HTMLElement, tag: Tag): Elements[Tag] {
  return parent.appendChild(parent.ownerDocument.createElement(tag)) as unknown as Elements[Tag];
}
export function listen<Type extends keyof ElementEvents>(node: Pick<EventTarget, 'addEventListener'>, type: Type, run: (detail: ElementEvents[Type]) => void): void {
  node.addEventListener(type, (event) => run((event as CustomEvent<ElementEvents[Type]>).detail));
}
