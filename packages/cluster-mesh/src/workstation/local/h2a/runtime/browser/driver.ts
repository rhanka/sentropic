import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { Ajv2020 } from "ajv/dist/2020.js";
import { BrowserConnection, BrowserError, type CdpData, type CdpEvent } from "./cdp.js";
import { BrowserPage, pageUrl } from "./page.js";
import { BROWSER_TOOL_DESCRIPTORS, type BrowserToolName } from "./tools.js";

type Args = Record<string, any>;
type Text = { type: "text"; text: string };
type Image = { type: "image"; mimeType: string; data: string };
export type BrowserResult = { content: Array<Text | Image>; isError?: boolean };
export type BrowserPrincipal = { agent: string; session: string; workspace: string; scope: string };
type Endpoint = { alias: string; url: URL; scopes?: string[]; proxy?: string };
type PoolEntry = { connection: Promise<BrowserConnection>; contexts: Map<string, Context>; pages: Map<string, BrowserPage> };
type Context = { id: string; endpoint: Endpoint; pool: PoolEntry; connection: BrowserConnection; lease: Lease };
type Tab = { index: number; id: string; context: Context; page?: BrowserPage; sessionId?: string; url?: string; title?: string };
type Artifact = { data: Buffer; mimeType: string; filename?: string };
type Lease = {
  principal: BrowserPrincipal;
  contexts: Map<string, Context>;
  tabs: Map<number, Tab>;
  artifacts: Map<string, Artifact>;
  selected?: number;
  nextIndex: number;
  queue: Promise<unknown>;
  pending: number;
  released: boolean;
  auditHealthy: boolean;
  guard?: () => void;
};

const text = (value: string): BrowserResult => ({ content: [{ type: "text", text: value }] });
const denied = () => new BrowserError("browser_lease_unavailable", "This call needs a live authenticated h2a attachment and an approved browser scope.");
const tabMissing = () => new BrowserError("browser_tab_unavailable", "The requested tab is unavailable. List your tabs or open a new one.");
const invalid = (message: string) => new BrowserError("browser_invalid_arguments", message);
const targetOf = (args: Args) => args.target ?? args.ref;
const maxArtifactBytes = 8 * 1024 * 1024;
const maxTextBytes = 64 * 1024;
const maxTabs = 16;
const maxContexts = 8;

export function browserFailure(error: unknown): BrowserResult {
  const failure = error instanceof BrowserError ? error : new BrowserError("browser_unavailable", "The browser driver could not complete this call.");
  return { ...text(JSON.stringify({ code: failure.code, message: failure.message })), isError: true };
}

export function browserDisabled(): BrowserResult {
  return browserFailure(new BrowserError("browser_disabled", "The central browser driver is unavailable for this connection."));
}

export async function readBrowserEndpoints(path: string): Promise<Endpoint[]> {
  let settings: { enabled?: unknown; endpoints?: Record<string, { url: string; scopes?: string[]; proxy?: string }> } | undefined;
  try {
    const config = JSON.parse(await readFile(path, "utf8"));
    settings = config?.h2a?.browser;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (settings?.enabled !== true) return [];
  const entries = Object.entries(settings.endpoints ?? {});
  if (entries.length < 1 || entries.length > 8) throw new Error("h2a.browser.endpoints must contain between one and eight entries");
  const endpoints = entries.map(([alias, value]) => {
    const url = new URL(value.url);
    if (!/^[\w-]{1,48}$/.test(alias) || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        !url.port || url.pathname !== "/" || url.search || url.hash || url.username || url.password ||
        (value.scopes !== undefined && (!Array.isArray(value.scopes) || !value.scopes.every(scope => typeof scope === "string"))) ||
        (value.proxy !== undefined && !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+$/.test(value.proxy))) {
      throw new Error("invalid h2a.browser endpoint or egress proxy");
    }
    return { alias, url, scopes: value.scopes, proxy: value.proxy };
  });
  if (new Set(endpoints.map(endpoint => endpoint.url.href)).size !== endpoints.length) {
    throw new Error("h2a.browser endpoints must have distinct addresses");
  }
  return endpoints;
}

export interface BrowserAttachment {
  readonly hasLease: boolean;
  call(name: BrowserToolName, args: Args, authenticated: () => boolean): Promise<BrowserResult>;
  release(): Promise<void>;
  sweep(): void;
}

export class BrowserDriver {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly schemas: Map<string, ReturnType<Ajv2020["compile"]>>;
  private closed = false;
  private auditTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly endpoints: Endpoint[], private readonly stateRoot: string, private readonly centralEndpoint: () => string) {
    const { Ajv2020 } = createRequire(import.meta.url)("ajv/dist/2020.js") as typeof import("ajv/dist/2020.js");
    const validator = new Ajv2020({ strict: false });
    this.schemas = new Map(BROWSER_TOOL_DESCRIPTORS.map(tool => [tool.name, validator.compile(tool.inputSchema)]));
  }

  private record(lease: Lease, action: string, url: string): Promise<void> {
    let origin: string | null = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") origin = parsed.origin;
    } catch { /* Non-web URLs have no audit origin. */ }
    const { agent, scope } = lease.principal;
    const row = JSON.stringify({ time: new Date().toISOString(), agent, scope, origin, action }) + "\n";
    const write = this.auditTail.then(async () => {
      const path = join(this.stateRoot, "browser-audit.jsonl");
      const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const file = await open(path, flags, 0o600);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error("invalid audit file");
        if (stat.size + Buffer.byteLength(row) <= 5 * 1024 * 1024) {
          await file.appendFile(row, "utf8");
          return;
        }
        await rename(path, path + ".1");
      } finally {
        await file.close();
      }
      const fresh = await open(path, flags | constants.O_EXCL, 0o600);
      try { await fresh.appendFile(row, "utf8"); }
      finally { await fresh.close(); }
    });
    this.auditTail = write.catch(() => { lease.auditHealthy = false; });
    return write.catch(() => { throw new BrowserError("browser_audit_unavailable", "The browser audit log is unavailable."); });
  }

  private event(pool: PoolEntry, event: CdpEvent): void {
    if (event.sessionId) {
      pool.pages.get(event.sessionId)?.event(event);
      return;
    }
    const { method, params } = event;
    if (method === "Target.targetDestroyed") {
      for (const context of pool.contexts.values()) {
        const tab = [...context.lease.tabs.values()].find(candidate => candidate.context === context && candidate.id === params.targetId);
        if (tab) this.removeTab(tab);
      }
      return;
    }
    if (method !== "Target.targetCreated" && method !== "Target.targetInfoChanged") return;
    const info = params.targetInfo;
    const context = pool.contexts.get(info.browserContextId);
    if (!context || context.lease.released || info.type !== "page") return;
    const lease = context.lease;
    if (method === "Target.targetInfoChanged") {
      const tab = [...lease.tabs.values()].find(candidate => candidate.context === context && candidate.id === info.targetId);
      if (tab) {
        if (!tab.sessionId && info.url && tab.url !== info.url) void this.record(lease, "navigation_commit", info.url).catch(() => {});
        tab.url = info.url;
        tab.title = info.title;
      }
      return;
    }
    if (!info.openerId) return;
    if (![...lease.tabs.values()].some(tab => tab.id === info.openerId && tab.context === context)) return;
    if (lease.tabs.size >= maxTabs) {
      void context.connection.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
      return;
    }
    const tab = { index: lease.nextIndex++, id: info.targetId, context, url: info.url, title: info.title };
    lease.tabs.set(tab.index, tab);
    void this.record(lease, "navigation_popup", info.url).catch(() => {});
  }

  private async pool(endpoint: Endpoint): Promise<PoolEntry> {
    if (this.closed) throw denied();
    let pool = this.pools.get(endpoint.url.href);
    if (!pool) {
      const entry: PoolEntry = { contexts: new Map(), pages: new Map(), connection: undefined! };
      const forget = () => {
        if (this.pools.get(endpoint.url.href) === entry) this.pools.delete(endpoint.url.href);
        for (const context of entry.contexts.values()) this.forgetContext(context);
        entry.pages.clear();
      };
      entry.connection = BrowserConnection.open(endpoint.url, event => this.event(entry, event), forget).then(async connection => {
        try {
          if (this.closed) throw denied();
          // Discover only pages. Foreign targets are discarded without attachment.
          await connection.send("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }, { exclude: true }] });
          return connection;
        } catch (error) {
          connection.close();
          throw error;
        }
      }).catch(error => { forget(); throw error; });
      this.pools.set(endpoint.url.href, entry);
      pool = entry;
    }
    await pool.connection;
    return pool;
  }

  private removeTab(tab: Tab): void {
    const lease = tab.context.lease;
    lease.tabs.delete(tab.index);
    if (tab.sessionId) tab.context.pool.pages.delete(tab.sessionId);
    if (lease.selected === tab.index) lease.selected = lease.tabs.keys().next().value;
  }

  private forgetContext(context: Context): void {
    for (const tab of context.lease.tabs.values()) if (tab.context === context) this.removeTab(tab);
    for (const [key, owned] of context.lease.contexts) if (owned === context) context.lease.contexts.delete(key);
    context.pool.contexts.delete(context.id);
  }

  private async dispose(context: Context): Promise<void> {
    this.forgetContext(context);
    const { connection, id } = context;
    for (let attempt = 0; attempt < 2 && !connection.disconnected; attempt++) {
      try {
        await connection.send("Target.disposeBrowserContext", { browserContextId: id });
        return;
      } catch {
        // Chromium may already have completed disposal when its reply was lost.
        const response = await connection.send("Target.getBrowserContexts").catch(() => undefined);
        if (response && !response.browserContextIds.includes(id)) return;
      }
    }
    // Chromium can reap an unconfirmed disposal on detach. Keep the shared
    // connection open so a failed cleanup cannot dispose another lease.
  }

  private async resetLease(lease: Lease): Promise<void> {
    lease.artifacts.clear();
    await Promise.all([...lease.contexts.values()].map(context => this.dispose(context)));
  }

  bind(principal: () => BrowserPrincipal | undefined, maxFrameBytes: number): BrowserAttachment {
    let lease: Lease | undefined;
    const release = async () => {
      const previous = lease;
      lease = undefined;
      if (!previous) return;
      previous.released = true;
      await this.resetLease(previous);
    };
    const samePrincipal = (value: BrowserPrincipal, current?: BrowserPrincipal) =>
      current && value.agent === current.agent && value.session === current.session &&
      value.scope === current.scope && value.workspace === current.workspace;
    return {
      get hasLease() { return lease !== undefined; },
      release,
      sweep() {
        if (lease && !samePrincipal(lease.principal, principal())) void release().catch(() => {});
      },
      call: async (name, args, authenticated) => {
        try {
          if (!authenticated() || this.closed) throw denied();
          const owner = principal();
          if (!owner) throw denied();
          if (lease && !samePrincipal(lease.principal, owner)) await release();
          const current: Lease = lease ??= {
            principal: owner, contexts: new Map(), tabs: new Map(), artifacts: new Map(),
            nextIndex: 0, queue: Promise.resolve(), pending: 0, released: false, auditHealthy: true
          };
          if (current.pending >= 16) throw new BrowserError("browser_queue_full", "Too many pending browser calls.");
          const check = () => {
            if (current.released || this.closed || !authenticated() || !samePrincipal(owner, principal())) throw denied();
            if (!current.auditHealthy) throw new BrowserError("browser_audit_unavailable", "The browser audit log is unavailable.");
          };
          current.pending++;
          const run = current.queue.then(async () => {
            check();
            this.validate(name, args);
            const tabAction = name === "browser_tabs" ? args.action : undefined;
            const index = tabAction === "select" ? args.index : tabAction === "close" ? args.index ?? current.selected : current.selected;
            const tab = index === undefined ? undefined : current.tabs.get(index);
            const url = name === "browser_navigate" || tabAction === "new" ? args.url : tab?.page?.url ?? tab?.url;
            await this.record(current, tabAction ? `${name}_${tabAction}` : name, url ?? "");
            check();
            current.guard = check;
            try {
              const result = await this.dispatch(current, name, args, tab, maxFrameBytes, check);
              check();
              return result;
            } finally {
              current.guard = undefined;
            }
          });
          current.queue = run.catch(() => {});
          try { return await run; } finally { current.pending--; }
        } catch (error) {
          return browserFailure(error);
        }
      }
    };
  }

  private protectedPorts(): Set<string> {
    return new Set([...this.endpoints.map(endpoint => endpoint.url.port), new URL(this.centralEndpoint()).port]);
  }

  private navigationUrl(url: string): string {
    const destination = pageUrl(url);
    if (this.protectedPorts().has(new URL(destination).port)) {
      throw new BrowserError("browser_navigation_failed", "The destination uses a protected browser infrastructure port.");
    }
    return destination;
  }

  private validate(name: BrowserToolName, args: Args): void {
    if (Buffer.byteLength(JSON.stringify(args), "utf8") > maxTextBytes || !this.schemas.get(name)!(args)) throw invalid("Invalid browser tool arguments.");
    if (args.filename !== undefined && (!/^[\w][\w.-]{0,120}$/.test(args.filename) || args.filename.includes(".."))) {
      throw invalid("Use a simple filename for browser artifacts.");
    }
    if (name === "browser_type" && args.slowly && [...args.text].length > 500) throw invalid("Slow typing accepts at most 500 characters.");
    if (name === "browser_network_requests" && args.filter?.length > 256) throw invalid("Network filter is too long.");
  }

  private async newTab(lease: Lease, args: Args, check: () => void, fallbackEndpoint?: Endpoint): Promise<Tab> {
    const eligible = this.endpoints.filter(endpoint => !endpoint.scopes || endpoint.scopes.includes(lease.principal.scope));
    const endpoint = args.endpoint ? eligible.find(candidate => candidate.alias === args.endpoint) : fallbackEndpoint ?? eligible[0];
    if (!endpoint || !eligible.includes(endpoint)) throw new BrowserError("browser_endpoint_unavailable", "No approved browser endpoint matches this scope.");
    if (lease.tabs.size >= maxTabs) throw new BrowserError("browser_tab_limit", "Too many tabs in this attachment.");
    const contextKey = JSON.stringify([endpoint.alias, args.isolatedContext || "default"]);
    let context = lease.contexts.get(contextKey);
    if (!context) {
      if (lease.contexts.size >= maxContexts) throw new BrowserError("browser_context_limit", "Too many browser contexts in this attachment.");
      const pool = await this.pool(endpoint);
      const connection = await pool.connection;
      check();
      const { browserContextId: id } = await connection.send("Target.createBrowserContext", {
        disposeOnDetach: true,
        ...(endpoint.proxy ? { proxyServer: endpoint.proxy, proxyBypassList: "<-loopback>" } : {})
      });
      context = { id, endpoint, pool, connection, lease };
      pool.contexts.set(id, context);
      lease.contexts.set(contextKey, context);
      try {
        check();
        await connection.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId: id });
        check();
      } catch (error) {
        await this.dispose(context);
        throw error;
      }
    }
    try {
      check();
      const { targetId } = await context.connection.send("Target.createTarget", { url: "about:blank", browserContextId: context.id, background: true });
      check();
      const tab: Tab = { index: lease.nextIndex++, id: targetId, context };
      lease.tabs.set(tab.index, tab);
      lease.selected = tab.index;
      return tab;
    } catch (error) {
      // An unknown target allocation in this context must leave no orphan tab.
      await this.dispose(context);
      throw error;
    }
  }

  private async readyTab(tab: Tab, check: () => void): Promise<BrowserPage> {
    if (tab.page) return tab.page;
    const { connection, pool, lease } = tab.context;
    check();
    try {
      const { sessionId } = await connection.send("Target.attachToTarget", { targetId: tab.id, flatten: true });
      tab.sessionId = sessionId;
      const page = new BrowserPage((method: string, params?: CdpData) => {
        // Page helpers only execute within the target's serialized lease queue.
        if (!lease.guard) throw denied();
        lease.guard();
        return connection.send(method, params, sessionId);
      }, (action, url) => { void this.record(lease, action, url).catch(() => {}); });
      pool.pages.set(sessionId, page);
      check();
      await page.start();
      // Defense in depth in the renderer. Enrolled endpoints still need isolated egress.
      await page.command("Network.setBlockedURLs", {
        urls: [...this.protectedPorts()].map(port => `*://*:${port}/*`)
      });
      check();
      tab.page = page;
      return page;
    } catch (error) {
      await this.closeTab(tab).catch(() => {});
      throw error;
    }
  }

  private async closeTab(tab: Tab): Promise<void> {
    const { connection } = tab.context;
    this.removeTab(tab);
    try {
      await connection.send("Target.closeTarget", { targetId: tab.id });
    } catch (error) {
      if (error instanceof BrowserError && error.code === "browser_outcome_unknown") await this.dispose(tab.context);
      throw error;
    }
  }

  private output(lease: Lease, data: Buffer, mimeType: string, maxFrameBytes: number, filename?: string): BrowserResult {
    if (!filename && mimeType.startsWith("image/") && data.length * 1.4 < Math.min(maxFrameBytes / 2, 2_000_000)) {
      return { content: [{ type: "image", mimeType, data: data.toString("base64") }] };
    }
    if (!filename && mimeType === "text/plain" && data.length <= Math.min(maxTextBytes, maxFrameBytes / 8)) return text(data.toString("utf8"));
    if (data.length > maxArtifactBytes) throw new BrowserError("browser_result_too_large", "Browser artifact exceeds the per-attachment limit.");
    while (lease.artifacts.size >= 8 || [...lease.artifacts.values()].reduce((sum, artifact) => sum + artifact.data.length, data.length) > maxArtifactBytes) {
      lease.artifacts.delete(lease.artifacts.keys().next().value!);
    }
    const handle = randomUUID();
    lease.artifacts.set(handle, { data, mimeType, filename });
    return text(JSON.stringify({ handle, mimeType, filename, bytes: data.length }));
  }

  private async dispatch(lease: Lease, name: BrowserToolName, args: Args, tab: Tab | undefined, maxFrameBytes: number, check: () => void): Promise<BrowserResult> {
    const out = (value: string) => this.output(lease, Buffer.from(value), "text/plain", maxFrameBytes, args.filename);
    if (name === "browser_read_artifact") {
      const artifact = lease.artifacts.get(args.handle);
      const offset = args.offset ?? 0;
      if (!artifact || offset > artifact.data.length) throw new BrowserError("browser_artifact_unavailable", "The browser artifact is unavailable.");
      const end = Math.min(offset + Math.min(32_768, Math.floor(maxFrameBytes / 8)), artifact.data.length);
      return text(JSON.stringify({ data: artifact.data.subarray(offset, end).toString("base64"), mimeType: artifact.mimeType,
        filename: artifact.filename, ...(end < artifact.data.length ? { nextOffset: end } : {}) }));
    }
    if (name === "browser_close") {
      await this.resetLease(lease);
      return text("Browser contexts closed.");
    }
    if (tab && !lease.tabs.has(tab.index)) tab = undefined;
    const tabs = () => text("### Tabs\n" + [...lease.tabs.values()].map(entry =>
      `${entry.index}: ${entry.index === lease.selected ? "(current) " : ""}[${entry.page?.title ?? entry.title ?? ""}](${entry.page?.url ?? entry.url ?? "about:blank"})`).join("\n"));
    if (name === "browser_tabs") {
      if (args.action === "list") return tabs();
      if (args.action === "new") {
        if (args.url !== undefined) this.navigationUrl(args.url);
        const created = await this.newTab(lease, args, check, tab?.context.endpoint);
        const page = await this.readyTab(created, check);
        if (args.url) await page.navigate(args.url);
        await page.refresh();
        return tabs();
      }
      if (!tab) throw tabMissing();
      if (args.action === "close") await this.closeTab(tab);
      else {
        lease.selected = tab.index;
        const page = await this.readyTab(tab, check);
        await page.refresh();
      }
      return tabs();
    }
    if (name === "browser_navigate") {
      this.navigationUrl(args.url);
      if (!tab || (args.endpoint && args.endpoint !== tab.context.endpoint.alias)) {
        tab = await this.newTab(lease, args, check);
      }
    }
    if (!tab) throw tabMissing();
    const page = await this.readyTab(tab, check);
    const snapshot = async () => {
      await page.refresh();
      const tree = await page.snapshot(name === "browser_snapshot" ? targetOf(args) : undefined, args.depth, args.boxes);
      return out(`### Page\n- Page URL: ${page.url}\n- Page Title: ${page.title}\n### Snapshot\n\`\`\`yaml\n${tree}\n\`\`\``);
    };
    switch (name) {
      case "browser_navigate": await page.navigate(args.url); break;
      case "browser_navigate_back": await page.back(); break;
      case "browser_snapshot": return snapshot();
      case "browser_click": await page.pointer(targetOf(args), { button: args.button ?? "left", count: args.doubleClick ? 2 : 1, modifiers: args.modifiers ?? [] }); break;
      case "browser_hover": await page.pointer(targetOf(args)); break;
      case "browser_type": await page.type(targetOf(args), args.text, args.slowly, args.submit); break;
      case "browser_press_key": await page.press(args.key); break;
      case "browser_fill_form": {
        for (const field of args.fields) {
          check();
          await page.fill(targetOf(field), field.type, field.value);
        }
        break;
      }
      case "browser_select_option": await page.select(targetOf(args), args.values); break;
      case "browser_wait_for": await page.waitFor(args.time, args.text, args.textGone); break;
      case "browser_resize": await page.resize(args.width, args.height); break;
      case "browser_evaluate": return out("### Result\n" + JSON.stringify(await page.evaluate(args.function, targetOf(args))));
      case "browser_take_screenshot": {
        const extension = args.filename?.split(".").at(-1)?.toLowerCase();
        const format = args.type ?? (extension === "jpg" || extension === "jpeg" ? "jpeg" : extension === "webp" ? "webp" : "png");
        return this.output(lease, await page.screenshot(format, Boolean(args.fullPage), targetOf(args), args.scale), `image/${format}`, maxFrameBytes, args.filename);
      }
      case "browser_console_messages": return out(page.consoleMessages(Boolean(args.all), args.level ?? "info"));
      case "browser_network_requests": return out(page.networkRequests(Boolean(args.all), Boolean(args.static), args.filter));
    }
    return snapshot();
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.pools.values()];
    await Promise.all(entries.map(async pool => { (await pool.connection.catch(() => undefined))?.close(); }));
    await this.auditTail;
  }
}
