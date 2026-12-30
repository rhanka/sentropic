export const siteLeaseMs = 30 * 24 * 60 * 60 * 1000;
export type SiteGrant = { origin: string; expiresAt: number };
export type Tab = { id?: number; url?: string; active?: boolean };
export type MessageSender = { id?: string; tab?: Tab; url?: string; origin?: string; frameId?: number; documentId?: string };
type Origins = { origins: string[] };
type ContentScript = { id: string; js: string[]; matches: string[]; allFrames: false; persistAcrossSessions: false };

export const browser = (globalThis as unknown as { chrome: {
  runtime: {
    id: string; getManifest(): { version: string };
    onInstalled: { addListener(listener: () => void): void };
    onStartup: { addListener(listener: () => void): void };
    onMessage: { addListener(listener: (message: unknown, sender: MessageSender, reply: (value: unknown) => void) => true | undefined): void };
  };
  sidePanel: { setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void> };
  permissions: {
    request(query: Origins): Promise<boolean>; contains(query: Origins): Promise<boolean>; remove(query: Origins): Promise<boolean>;
    onRemoved: { addListener(listener: () => void): void };
  };
  storage: {
    local: { get(key: 'p0'): Promise<{ p0?: SiteGrant }>; set(items: { p0: SiteGrant }): Promise<void>; remove(key: 'p0'): Promise<void> };
    onChanged: { addListener(listener: (changes: Record<string, unknown>, area: string) => void): void };
  };
  tabs: {
    query(query: { currentWindow?: true }): Promise<Tab[]>;
    get(id: number): Promise<Tab>;
    create(options: { url: string; active: boolean }): Promise<Tab>;
    sendMessage<Result>(tabId: number, message: object, options: { documentId: string }): Promise<Result>;
    onActivated: { addListener(listener: () => void): void };
    onUpdated: { addListener(listener: () => void): void };
  };
  scripting: {
    executeScript<Args extends unknown[], Result>(injection: {
      target: { tabId: number; frameIds: [0] }; func: (...args: Args) => Result; args: Args;
    }): Promise<{ result?: Result; documentId?: string }[]>;
    executeScript(injection: { target: { tabId: number; documentIds: [string] }; files: string[] }): Promise<unknown>;
    getRegisteredContentScripts(query: { ids: string[] }): Promise<ContentScript[]>;
    registerContentScripts(scripts: ContentScript[]): Promise<void>;
    unregisterContentScripts(query: { ids: string[] }): Promise<void>;
  };
  alarms: {
    create(name: string, info: { when?: number; periodInMinutes?: number }): Promise<void>;
    onAlarm: { addListener(listener: (alarm: { name: string }) => void): void };
  };
} }).chrome;
