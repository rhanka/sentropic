// SPDX-License-Identifier: Apache-2.0

import { PAGE_SIZE, type Get } from "../../../../conversation/adapters/opencode/messages.js";

export async function getPage(get: Get, path: unknown, id: string, signal: AbortSignal) {
  const base = `/session/${id}`;
  if (typeof path !== "string" || path.length > 4096 ||
      (path !== base && !path.startsWith(base + "/message?")) || /[\x00-\x20#\\]/.test(path)) {
    throw new Error("Capture GET refused");
  }
  if (path !== base) {
    const query = new URLSearchParams(path.slice(base.length + "/message?".length));
    const before = query.get("before");
    if (query.get("limit") !== String(PAGE_SIZE) || [...query].length !== (before === null ? 1 : 2) ||
        (before !== null && !/^[a-zA-Z0-9_+/=-]{1,512}$/.test(before))) throw new Error("Capture GET query refused");
  }
  const response = await get(path, signal);
  if (!response.ok || response.redirected || !response.body) throw new Error("Capture GET unavailable");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw new Error("Capture data exceeds limit");
      chunks.push(value);
    }
    return { body: Buffer.concat(chunks).toString("base64"), cursor: response.headers.get("x-next-cursor") };
  } finally { signal.removeEventListener("abort", cancel); cancel(); reader.releaseLock(); }
}
