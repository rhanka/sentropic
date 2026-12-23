// The elements of `@sentropic/design-system-elements/chat-code` as this page uses them. A line
// marked « ask » is absent from 0.26.0: `shell/main.ts` refuses to build without it. An element
// says nothing by itself: every word comes from the page, in the one language of the page.

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';
type Words = Readonly<Record<string, string>>;

export interface ChatSession {
  readonly id: string;
  readonly title: string;
  readonly agent?: string;
  readonly status?: string;
  readonly disabled?: boolean;
  /** Ask: after the agent, what tells this row from its neighbours: workspace, workstation, start. */
  readonly detail?: string;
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
  readonly locale: string;
  readonly emptyLabel: string;
  /** Ask. */
  readonly labels: { readonly unread: string; pending(count: number): string; omitted(count: number): string };
}
/** Ask: the focus follows its row, also when the row goes to another group. */
export interface SessionListMethods {
  /** Ask: this row, else the open one, else the first one. False when there is none. */
  focusSession(id?: string): boolean;
}

/** The `detail` of each event. */
export interface ElementEvents {
  'st-session-select': { readonly id: string };
}

/** `assign` sets several properties with one drawing. */
type Drawn<Properties, Methods> = HTMLElement & Methods & { assign(values: Partial<Properties>): void };
export interface Elements {
  'st-chat-session-list': Drawn<SessionListProperties, SessionListMethods>;
}

export function element<Tag extends keyof Elements>(parent: HTMLElement, tag: Tag): Elements[Tag] {
  return parent.appendChild(parent.ownerDocument.createElement(tag)) as unknown as Elements[Tag];
}
export function listen<Type extends keyof ElementEvents>(node: Pick<EventTarget, 'addEventListener'>, type: Type, run: (detail: ElementEvents[Type]) => void): void {
  node.addEventListener(type, (event) => run((event as CustomEvent<ElementEvents[Type]>).detail));
}
