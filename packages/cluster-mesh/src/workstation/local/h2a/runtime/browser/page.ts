import { runInNewContext } from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserError, type CdpData, type CdpEvent } from "./cdp.js";

type Command = (method: string, params?: CdpData) => Promise<CdpData>;
type NetworkEntry = { requestId: string; url: string; method: string; type: string; status?: number; failed?: boolean; document: number };
type ConsoleEntry = { level: string; text: string; document: number };
type Rect = { x: number; y: number; width: number; height: number };
type AxNode = {
  nodeId: string; childIds?: string[]; backendDOMNodeId?: number; ignored?: boolean;
  role?: { value: string }; name?: { value: string }; value?: { value: string }; properties?: Array<{ name: string; value: { value: unknown } }>;
};

let nextRef = 0;
const navigation = (message: string) => new BrowserError("browser_navigation_failed", message);
const missing = () => new BrowserError("browser_element_unavailable", "Element is missing, ambiguous or stale. Take a fresh snapshot.");
const interactiveRoles = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox",
  "option", "slider", "spinbutton", "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem"]);
const staticResourceTypes = new Set(["Script", "Stylesheet", "Image", "Font", "Media"]);
const modifierMask: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const virtualKeys: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, " ": 32, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123
};

export function pageUrl(value: string): string {
  if (value === "about:blank") return value;
  let url: URL;
  try { url = new URL(value); } catch { throw navigation("Use an absolute HTTP or HTTPS URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw navigation("Use an HTTP or HTTPS URL without embedded credentials.");
  return url.href;
}

function remember<T>(entries: T[], entry: T): void {
  entries.push(entry);
  if (entries.length > 200) entries.shift();
}

export class BrowserPage {
  url = "about:blank";
  title = "";
  private frameId?: string;
  private generation = 0;
  private readonly refs = new Map<string, number>();
  private readonly refsByNode = new Map<number, string>();
  private readonly network: NetworkEntry[] = [];
  private readonly console: ConsoleEntry[] = [];

  constructor(readonly command: Command, readonly onNavigation: (action: string, url: string) => void) {}

  async start(): Promise<void> {
    await this.command("Page.enable");
    const { frameTree } = await this.command("Page.getFrameTree");
    this.frameId = frameTree.frame.id;
    this.url = frameTree.frame.url || "about:blank";
    await this.command("Runtime.enable");
    await this.command("Network.enable", { maxPostDataSize: 0 });
  }

  private newDocument(): void {
    this.generation++;
    this.refs.clear();
    this.refsByNode.clear();
  }

  event({ method, params }: CdpEvent): void {
    if (method === "Page.frameNavigated" && !params.frame.parentId) {
      this.frameId = params.frame.id;
      this.url = params.frame.url;
      this.newDocument();
      this.onNavigation("navigation_commit", this.url);
    } else if (method === "Page.navigatedWithinDocument" && params.frameId === this.frameId) {
      this.url = params.url;
      this.onNavigation("navigation_same_document", this.url);
    } else if (method === "Runtime.consoleAPICalled") {
      remember(this.console, {
        level: params.type === "warn" ? "warning" : params.type,
        text: params.args.map((value: CdpData) => String(value.value ?? value.description ?? value.type).slice(0, 500)).join(" ").slice(0, 1000),
        document: this.generation
      });
    } else if (method === "Runtime.exceptionThrown") {
      remember(this.console, { level: "error", text: String(params.exceptionDetails.text).slice(0, 1000), document: this.generation });
    } else if (method === "Network.requestWillBeSent") {
      if (params.type === "Document" && params.frameId === this.frameId && params.redirectResponse) {
        this.onNavigation("navigation_redirect", params.request.url);
      }
      remember(this.network, { requestId: params.requestId, url: params.request.url.slice(0, 2000), method: params.request.method,
        type: params.type, document: this.generation + (params.type === "Document" && params.frameId === this.frameId ? 1 : 0) });
    } else if (method === "Network.responseReceived" || method === "Network.loadingFailed") {
      const entry = [...this.network].reverse().find(row => row.requestId === params.requestId);
      if (entry && method === "Network.responseReceived") entry.status = params.response.status;
      if (entry && method === "Network.loadingFailed") {
        entry.failed = true;
        if (entry.type === "Document" && entry.document > this.generation) this.onNavigation("navigation_failed", entry.url);
      }
    }
  }

  private async until<T>(attempt: () => Promise<T | undefined>, failure: () => Error, ms = 4000): Promise<T> {
    const deadline = performance.now() + ms;
    do {
      const result = await attempt();
      if (result !== undefined) return result;
      if (performance.now() >= deadline) break;
      await delay(50);
    } while (true);
    throw failure();
  }

  private async runtime(expression: string): Promise<unknown> {
    const { result, exceptionDetails } = await this.command("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true, timeout: 3500, userGesture: true
    });
    if (exceptionDetails) throw new BrowserError("browser_evaluation_failed", "JavaScript evaluation failed in the selected tab.");
    return result.value;
  }

  async navigate(url: string): Promise<void> {
    const { loaderId, errorText, isDownload } = await this.command("Page.navigate", { url: pageUrl(url) });
    if (errorText || isDownload) throw navigation("Chromium could not navigate the selected tab.");
    if (loaderId) await this.ready(loaderId);
  }

  async back(): Promise<void> {
    const { entries, currentIndex } = await this.command("Page.getNavigationHistory");
    if (currentIndex <= 0) return;
    const entry = entries[currentIndex - 1];
    await this.command("Page.navigateToHistoryEntry", { entryId: entry.id });
    await this.until(async () => {
      const current = await this.command("Page.getNavigationHistory");
      return current.entries[current.currentIndex]?.id === entry.id ? true : undefined;
    }, () => navigation("Timed out waiting for the history entry."));
    await this.ready();
  }

  private async ready(loaderId?: string): Promise<void> {
    await this.until(async () => {
      if (loaderId && (await this.command("Page.getFrameTree")).frameTree.frame.loaderId !== loaderId) return undefined;
      try {
        return await this.runtime("document.readyState !== 'loading'") === true ? true : undefined;
      } catch (error) {
        if (error instanceof BrowserError && error.code === "browser_command_failed") return undefined;
        throw error;
      }
    }, () => navigation("Timed out waiting for the document."));
  }

  async refresh(): Promise<void> {
    const [url, title] = await this.runtime("[location.href.slice(0, 2000), document.title.slice(0, 500)]") as [string, string];
    this.url = url;
    this.title = title;
  }

  private async element(value: string): Promise<string> {
    if (/^e\d+$/.test(value)) {
      const backendNodeId = this.refs.get(value);
      if (backendNodeId === undefined) throw missing();
      const { object } = await this.command("DOM.resolveNode", { backendNodeId }).catch(error => {
        if (error instanceof BrowserError && error.code === "browser_command_failed") throw missing();
        throw error;
      });
      if (!object.objectId) throw missing();
      return object.objectId;
    }
    const { result } = await this.command("Runtime.evaluate", {
      expression: `(() => { const nodes = document.querySelectorAll(${JSON.stringify(value)}); return nodes.length === 1 ? nodes[0] : null; })()`,
      timeout: 3500
    });
    if (!result?.objectId) throw missing();
    return result.objectId;
  }

  private async onElement(value: string, fn: string, args: unknown[] = [], wait = false): Promise<any> {
    const attempt = async () => {
      let objectId: string;
      try {
        objectId = await this.element(value);
      } catch (error) {
        if (wait && !/^e\d+$/.test(value) && error instanceof BrowserError && error.code === "browser_element_unavailable") return undefined;
        throw error;
      }
      try {
        const { result, exceptionDetails } = await this.command("Runtime.callFunctionOn", {
          objectId, functionDeclaration: fn, arguments: args.map(arg => ({ value: arg })),
          returnByValue: true, awaitPromise: true, userGesture: true
        });
        if (exceptionDetails) throw new BrowserError("browser_evaluation_failed", "The element operation failed in the selected tab.");
        return result.value;
      } finally {
        await this.command("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    };
    return wait ? this.until(attempt, missing) : attempt();
  }

  private ref(backendNodeId: number): string | undefined {
    let ref = this.refsByNode.get(backendNodeId);
    if (ref || this.refs.size >= 1200) return ref;
    ref = `e${++nextRef}`;
    this.refs.set(ref, backendNodeId);
    this.refsByNode.set(backendNodeId, ref);
    return ref;
  }

  async snapshot(target?: string, maxDepth = 20, boxes = false): Promise<string> {
    const generation = this.generation;
    const { nodes } = await this.command("Accessibility.getFullAXTree", { depth: Math.min(maxDepth + 2, 32), frameId: this.frameId }) as { nodes: AxNode[] };
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    let root: AxNode | undefined = nodes[0];
    if (target) {
      const objectId = await this.element(target);
      try {
        const { node } = await this.command("DOM.describeNode", { objectId });
        root = nodes.find(candidate => candidate.backendDOMNodeId === node.backendNodeId);
        if (!root) throw missing();
      } finally {
        await this.command("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    }
    const lines: string[] = [];
    const visit = async (node: AxNode, depth: number): Promise<void> => {
      if (depth > maxDepth || lines.length >= 240 || generation !== this.generation) return;
      const role = node.role?.value ?? "generic";
      const name = node.name?.value;
      const show = !node.ignored && (name || !["generic", "InlineTextBox", "none"].includes(role));
      if (show) {
        const id = node.backendDOMNodeId;
        const ref = id && interactiveRoles.has(role) ? this.ref(id) : undefined;
        let box = "";
        if (boxes && ref && lines.length < 60) {
          const { model } = await this.command("DOM.getBoxModel", { backendNodeId: id }).catch(() => ({} as CdpData));
          if (model) box = ` [box=${[model.border[0], model.border[1], model.width, model.height].map(Math.round).join(",")}]`;
        }
        const states = node.properties?.filter(property =>
          ["checked", "disabled", "expanded", "focused", "level", "selected"].includes(property.name) && property.value.value !== false
        ).map(property => ` [${property.name}=${property.value.value}]`).join("") ?? "";
        const value = node.value?.value;
        lines.push(`${"  ".repeat(depth)}- ${role === "StaticText" ? "text" : role}${name ? " " + JSON.stringify(name.slice(0, 240)) : ""}${ref ? ` [ref=${ref}]` : ""}${states}${box}${value && value !== name ? ": " + String(value).slice(0, 240) : ""}`);
      }
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (child) await visit(child, depth + (show ? 1 : 0));
      }
    };
    if (root) await visit(root, 0);
    if (generation !== this.generation) throw missing();
    return lines.join("\n");
  }

  async evaluate(source: string, target?: string): Promise<unknown> {
    const body = (value: string) => `const value = await (${source})(${value}); const json = JSON.stringify(value ?? null); return json?.length <= 60000 ? json : null;`;
    const json = target
      ? await this.onElement(target, `async function () { ${body("this")} }`)
      : await this.runtime(`(async () => { ${body("")} })()`);
    if (typeof json !== "string") throw new BrowserError("browser_result_too_large", "JavaScript result exceeded the browser response limit.");
    return JSON.parse(json);
  }

  async press(key: string): Promise<void> {
    const parts = key.split("+");
    const last = parts.pop()!;
    const name = last === "Space" ? " " : last;
    const modifiers = this.modifiers(parts);
    const printable = [...name].length === 1;
    const virtual = Object.hasOwn(virtualKeys, name) ? virtualKeys[name] : undefined;
    if (!printable && virtual === undefined) throw new BrowserError("browser_invalid_key", "Unknown keyboard key.");
    const windowsVirtualKeyCode = virtual ?? name.toUpperCase().charCodeAt(0);
    const text = modifiers & 7 ? undefined : name === "Enter" ? "\r" : printable ? name : undefined;
    const params = { key: name, modifiers, windowsVirtualKeyCode };
    await this.command("Input.dispatchKeyEvent", { ...params, type: text === undefined ? "rawKeyDown" : "keyDown", text });
    await this.command("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  }

  private modifiers(modifiers: string[]): number {
    let mask = 0;
    for (const key of modifiers) {
      const name = key === "ControlOrMeta" ? "Control" : key;
      if (!Object.hasOwn(modifierMask, name)) throw new BrowserError("browser_invalid_key", "Unknown keyboard modifier.");
      mask |= modifierMask[name];
    }
    return mask;
  }

  async pointer(target: string, click?: { button: string; count: number; modifiers: string[] }): Promise<void> {
    const { x, y } = await this.onElement(target, `function () {
      if (!this.isConnected || (arguments[0] && this.matches(":disabled"))) return;
      this.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
      const rect = this.getBoundingClientRect();
      const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
      const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
      if (rect.width && rect.height && this.contains(document.elementFromPoint(x, y))) return {x, y};
    }`, [Boolean(click)], true);
    await this.command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    if (!click) return;
    const modifiers = this.modifiers(click.modifiers);
    for (let clickCount = 1; clickCount <= click.count; clickCount++) {
      const params = { button: click.button, x, y, clickCount, modifiers };
      await this.command("Input.dispatchMouseEvent", { ...params, type: "mousePressed" });
      await this.command("Input.dispatchMouseEvent", { ...params, type: "mouseReleased" });
    }
  }

  async type(target: string, text: string, slowly = false, submit = false): Promise<void> {
    await this.onElement(target, `function () {
      if (!this.isConnected || this.matches(":disabled, [readonly]") ||
          !(this.matches("input, textarea") || this.isContentEditable) || !this.getClientRects().length) return;
      this.focus();
      if (typeof this.select === "function") this.select();
      else if (this.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(this);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }
      return true;
    }`, [], true);
    if (text === "") await this.press("Backspace");
    else if (slowly) {
      for (const char of text) await this.press(char);
    } else await this.command("Input.insertText", { text });
    if (submit) await this.press("Enter");
  }

  async select(target: string, values: string[], by: "value" | "label" = "value"): Promise<void> {
    await this.onElement(target, `function (values, by) {
      if (!(this instanceof HTMLSelectElement) || this.disabled || (!this.multiple && values.length > 1)) return;
      const options = [...this.options].filter(option => !option.matches(":disabled"));
      if (!values.every(value => options.some(option => option[by] === value))) return;
      const selected = options.filter(option => values.includes(option[by]));
      if (this.multiple) {
        for (const option of this.options) option.selected = selected.includes(option);
      } else {
        this.selectedIndex = selected[0]?.index ?? -1;
      }
      for (const type of ["input", "change"]) this.dispatchEvent(new Event(type, {bubbles: true}));
      return true;
    }`, [values, by], true);
  }

  async fill(target: string, type: string, value: string | boolean | number): Promise<void> {
    if (type === "textbox") return this.type(target, String(value));
    if (type === "combobox") return this.select(target, [String(value)], "label");
    await this.onElement(target, `function (type, value) {
      if (!(this instanceof HTMLInputElement) || this.disabled) return;
      if (type === "slider") {
        if (this.type !== "range") return;
        this.value = value;
      } else {
        if (this.type !== type) return;
        this.checked = value === true || value === "true";
      }
      for (const event of ["input", "change"]) this.dispatchEvent(new Event(event, {bubbles: true}));
      return true;
    }`, [type, value], true);
  }

  async waitFor(time: number | undefined, text?: string, textGone?: string): Promise<void> {
    if (text === undefined && textGone === undefined) {
      if (time === undefined) throw new BrowserError("browser_invalid_arguments", "Provide time, text or textGone.");
      const end = performance.now() + time * 1000;
      while (performance.now() < end) {
        await delay(Math.min(250, end - performance.now()));
        // The driver fences every command, including while a time-only wait is pending.
        await this.command("Page.getFrameTree");
      }
      return;
    }
    const expression = `(() => { const text = document.body?.innerText ?? ""; return ${[
      text !== undefined ? `text.includes(${JSON.stringify(text)})` : undefined,
      textGone !== undefined ? `!text.includes(${JSON.stringify(textGone)})` : undefined
    ].filter(Boolean).join(" || ")}; })()`;
    await this.until(async () => await this.runtime(expression) === true ? true : undefined,
      () => new BrowserError("browser_wait_timeout", "Timed out waiting for the requested text."), time === undefined ? 4000 : time * 1000);
  }

  async resize(width: number, height: number): Promise<void> {
    if (![width, height].every(value => Number.isInteger(value) && value >= 1 && value <= 4096)) {
      throw new BrowserError("browser_invalid_arguments", "Viewport dimensions must be integers between 1 and 4096.");
    }
    await this.command("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async screenshot(format: string, fullPage: boolean, target?: string, scale: "css" | "device" = "css"): Promise<Buffer> {
    if (target && fullPage) throw new BrowserError("browser_invalid_arguments", "Choose either an element or a full-page screenshot.");
    const { contentSize, cssContentSize, cssVisualViewport } = await this.command("Page.getLayoutMetrics");
    const clip: Rect = target ? await this.onElement(target, `function () {
      const {x, y, width, height} = this.getBoundingClientRect();
      if (width && height) return {x: x + scrollX, y: y + scrollY, width, height};
    }`, [], true) : fullPage ? cssContentSize : {
      x: cssVisualViewport.pageX, y: cssVisualViewport.pageY, width: cssVisualViewport.clientWidth, height: cssVisualViewport.clientHeight
    };
    const deviceScaleFactor = contentSize.width / cssContentSize.width || 1;
    const pixelScale = scale === "device" ? deviceScaleFactor : 1;
    const width = clip.width * pixelScale;
    const height = clip.height * pixelScale;
    if (clip.x < 0 || clip.y < 0 || width * height > 8_000_000 || width > 4096 || height > 4096) {
      throw new BrowserError("browser_capture_limit", "Screenshot area exceeds the capture limit.");
    }
    const { data } = await this.command("Page.captureScreenshot", {
      format, captureBeyondViewport: !!target || fullPage, clip: { ...clip, scale: pixelScale / deviceScaleFactor }
    });
    return Buffer.from(data, "base64");
  }

  consoleMessages(all: boolean, level: string): string {
    const levels = ["debug", "info", "warning", "error"];
    return this.console.filter(entry => (all || entry.document === this.generation) &&
      (levels.includes(entry.level) ? levels.indexOf(entry.level) : 1) >= levels.indexOf(level))
      .map(entry => `[${entry.level}] ${entry.text}`).join("\n");
  }

  networkRequests(all: boolean, includeStatic: boolean, filter?: string): string {
    let entries = this.network.filter(entry => (all || entry.document === this.generation) &&
      (includeStatic || !staticResourceTypes.has(entry.type) || entry.failed || (entry.status ?? 0) >= 400));
    if (filter !== undefined) {
      try {
        entries = runInNewContext("const pattern = new RegExp(source); entries.filter(entry => pattern.test(entry.url))",
          { source: filter, entries }, { timeout: 75 }) as NetworkEntry[];
      } catch {
        throw new BrowserError("browser_invalid_arguments", "Invalid or excessively expensive network filter.");
      }
    }
    return entries.map((entry, i) => `${i + 1}. [${entry.method}] ${entry.url} => ${entry.failed ? "failed" : entry.status ?? "pending"}`).join("\n");
  }
}
