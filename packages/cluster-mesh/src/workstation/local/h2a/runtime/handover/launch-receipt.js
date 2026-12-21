// Allow-listed launch-receipt facts: raw output never reaches an MCP caller (it can echo the brief or a secret).
const RAW_KEYS = new Set(["output", "capture", "text"]);
const shortString = (value, max = 80) => typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
function launchReason(reason) {
  const process = shortString(reason?.process), code = shortString(reason?.code);
  return process || code ? { ...(process ? { process } : {}), ...(code ? { code } : {}) } : undefined;
}
function processFacts(facts) {
  const process = shortString(facts?.process), signal = shortString(facts?.signal, 20);
  const exitCode = Number.isInteger(facts?.exitCode) && facts.exitCode >= 0 && facts.exitCode <= 255 ? facts.exitCode : undefined;
  return { ...(process ? { process } : {}), ...(signal && /^[A-Z][A-Z0-9]*$/.test(signal) ? { signal } : {}), ...(exitCode !== undefined ? { exitCode } : {}) };
}
function nativeExits(exits) {
  const clean = Array.isArray(exits) ? exits.map(processFacts).filter(facts => Object.keys(facts).length > 0) : [];
  return clean.length ? clean : undefined;
}
function stripRawOutput(value) {
  if (Array.isArray(value)) return value.map(stripRawOutput);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !RAW_KEYS.has(key)).map(([key, entry]) => [key, stripRawOutput(entry)]));
}
export function stoppedReceiptFacts(receipt, fallbackCode = "launch-stopped") {
  const exits = nativeExits(receipt?.nativeExits);
  return { reason: launchReason(receipt?.reason) ?? { process: "launcher", code: fallbackCode }, ...(exits ? { nativeExits: exits } : {}) };
}
// The one constructor for interactive terminal launch receipts.
export function interactiveTerminalReceipt({ state, error, outcome, launchId, receiptReason, nativeExits, launcherExit, fallbackCode }) {
  const clean = outcome && typeof outcome === "object" ? stripRawOutput(outcome) : {};
  const { reason, nativeExits: exits } = stoppedReceiptFacts({ reason: receiptReason, nativeExits }, fallbackCode);
  const exit = processFacts(launcherExit);
  const receipt = { state, error, ...clean, launchId, retrySafe: false, reason,
    ...(exits ? { nativeExits: exits } : {}), ...(Object.keys(exit).length ? { launcherExit: exit } : {}) };
  if (typeof receipt.error === "string") receipt.error = receipt.error.slice(0, 500);
  return receipt;
}
