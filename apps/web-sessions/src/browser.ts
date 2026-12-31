import type { StoredComment } from './store/comments.js';
import type { DriveState } from './store/drive.js';
import type { SavedFollow } from './worker/follow.js';

export const siteLeaseMs = 30 * 24 * 60 * 60 * 1000;
export type SiteGrant = { origin: string; expiresAt: number };
export type Tab = { id?: number; url?: string; active?: boolean; discarded?: boolean };
export type MessageSender = { id?: string; tab?: Tab; url?: string; origin?: string; frameId?: number; documentId?: string };
export type RuntimePort = {
  name: string; sender?: MessageSender;
  postMessage(value: unknown): void; disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
};
export type SavedRecipe = { source: string; taught: boolean };
type LocalData = {
  p0: SiteGrant; grants: Record<string, number>; recipes: Record<string, SavedRecipe>; comments: StoredComment[]; drive: DriveState;
};
type Teaching = { tabId: number; address: string; documentId: string; id: string; expiresAt: number };
type SessionData = { teaching: Teaching; follows: SavedFollow[]; ruleNotice: string };
type Origins = { origins: string[] };
type ContentScript = { id: string; js: string[]; matches: string[]; allFrames: false; persistAcrossSessions: false };

export const browser = (globalThis as unknown as { chrome: {
  runtime: {
    id: string; getManifest(): { version: string };
    sendMessage<T>(message: object): Promise<T>;
    connect(options: { name: string }): RuntimePort;
    onConnect: { addListener(listener: (port: RuntimePort) => void): void };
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
    local: {
      get<K extends keyof LocalData>(key: K): Promise<Partial<Pick<LocalData, K>>>;
      set(items: Partial<LocalData>): Promise<void>;
      remove(key: keyof LocalData): Promise<void>;
    };
    session: {
      get<K extends keyof SessionData>(key: K): Promise<Partial<Pick<SessionData, K>>>;
      set(items: Partial<SessionData>): Promise<void>;
      remove(key: keyof SessionData): Promise<void>;
    };
    onChanged: { addListener(listener: (changes: Record<string, unknown>, area: string) => void): void };
  };
  tabs: {
    query(query: { currentWindow?: true }): Promise<Tab[]>;
    get(id: number): Promise<Tab>;
    create(options: { url: string; active: boolean }): Promise<Tab>;
    sendMessage<Result>(tabId: number, message: object, options: { documentId: string }): Promise<Result>;
    onActivated: { addListener(listener: () => void): void };
    onUpdated: { addListener(listener: (tabId: number, change: { status?: string }, tab: Tab) => void): void };
    onRemoved: { addListener(listener: (tabId: number) => void): void };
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

