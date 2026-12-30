export const siteLeaseMs = 30 * 24 * 60 * 60 * 1000;
export type SiteGrant = { origin: string; expiresAt: number };
export type Tab = { id?: number; url?: string; active?: boolean };
type Origins = { origins: string[] };

export const browser = (globalThis as unknown as { chrome: {
  runtime: { getManifest(): { version: string }; onInstalled: { addListener(listener: () => void): void } };
  sidePanel: { setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void> };
  permissions: { request(query: Origins): Promise<boolean>; contains(query: Origins): Promise<boolean>; remove(query: Origins): Promise<boolean> };
  storage: { local: { get(key: 'p0'): Promise<{ p0?: SiteGrant }>; set(items: { p0: SiteGrant }): Promise<void>; remove(key: 'p0'): Promise<void> } };
  tabs: {
    query(query: { currentWindow: true }): Promise<Tab[]>;
    onActivated: { addListener(listener: () => void): void };
    onUpdated: { addListener(listener: () => void): void };
  };
  scripting: { executeScript<Args extends unknown[], Result>(injection: {
    target: { tabId: number; frameIds: [0] }; func: (...args: Args) => Result; args: Args;
  }): Promise<{ result?: Result }[]> };
  alarms: { create(name: string, info: { when: number }): Promise<void>; onAlarm: { addListener(listener: (alarm: { name: string }) => void): void } };
} }).chrome;
