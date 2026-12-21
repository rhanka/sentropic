import type { McpToolDescriptor } from "../mcp/tools.js";

const string = { type: "string" };
const bool = { type: "boolean" };
const number = { type: "number" };
const index = { type: "integer", minimum: 0 };
const strings = { type: "array", items: string };
const choice = (...values: string[]) => ({ type: "string", enum: values });
const target = { element: string, target: string, ref: string };
const effect = { ...target, filename: string };
const actionTarget = [{ required: ["target"] }, { required: ["ref"] }];

const tools = {
  browser_navigate: ["Navigate the selected tab to a URL.", { url: string, endpoint: string }, ["url"]],
  browser_navigate_back: ["Go back in the selected tab's history.", {}],
  browser_snapshot: ["Get an accessibility snapshot with element references.", { ...effect, depth: index, boxes: bool }],
  browser_click: ["Click a snapshot reference or selector.", { ...target, doubleClick: bool, button: choice("left", "right", "middle"), modifiers: strings }, [], actionTarget],
  browser_type: ["Type into an editable element.", { ...target, text: string, submit: bool, slowly: bool }, ["text"], actionTarget],
  browser_press_key: ["Press a key in the selected tab.", { key: string }, ["key"]],
  browser_fill_form: ["Fill multiple form controls.", { fields: { type: "array", maxItems: 40, items: {
    type: "object", properties: { name: string, ...target, type: choice("textbox", "checkbox", "radio", "combobox", "slider"), value: { type: ["string", "boolean", "number"] } },
    required: ["type", "value"], anyOf: actionTarget, additionalProperties: false
  } } }, ["fields"]],
  browser_select_option: ["Select options in a dropdown.", { ...target, values: strings }, ["values"], actionTarget],
  browser_hover: ["Hover over a snapshot reference or selector.", target, [], actionTarget],
  browser_wait_for: ["Wait for text to appear or disappear, or for a duration.", { time: { type: "number", minimum: 0, maximum: 30 }, text: string, textGone: string }],
  browser_take_screenshot: ["Take a screenshot of the tab or an element.", { ...effect, type: choice("png", "jpeg", "webp"), fullPage: bool, scale: choice("css", "device") }],
  browser_evaluate: ["Evaluate a JavaScript function in the selected page or on an element.", { ...effect, function: string }, ["function"]],
  browser_tabs: ["List, open, select or close tabs in your browser context.", { action: choice("list", "new", "select", "close"), index, url: string, isolatedContext: string, endpoint: string }, ["action"]],
  browser_resize: ["Resize the selected tab's viewport.", { width: number, height: number }, ["width", "height"]],
  browser_close: ["Close all browser contexts held by this attachment.", {}],
  browser_console_messages: ["Read console messages from the selected tab.", { level: choice("debug", "info", "warning", "error"), all: bool, filename: string }],
  browser_network_requests: ["Read network requests from the selected tab.", { static: bool, filter: string, all: bool, filename: string }],
  browser_read_artifact: ["Read a chunk of a browser artifact owned by this attachment.", { handle: string, offset: index }, ["handle"]]
} satisfies Record<string, [string, Record<string, unknown>, required?: string[], alternatives?: { required: string[] }[]]>;

export type BrowserToolName = keyof typeof tools;
export const BROWSER_TOOL_NAMES = Object.keys(tools) as BrowserToolName[];
const names: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES);

export function isBrowserTool(name: string): name is BrowserToolName {
  return names.has(name);
}

export const BROWSER_TOOL_DESCRIPTORS: McpToolDescriptor[] = BROWSER_TOOL_NAMES.map(name => {
  const [description, properties, required, anyOf] = tools[name];
  return {
    name, description, inputSchema: {
      type: "object", properties, additionalProperties: false,
      ...(required?.length ? { required } : {}),
      ...(anyOf ? { anyOf } : {})
    }
  };
});
