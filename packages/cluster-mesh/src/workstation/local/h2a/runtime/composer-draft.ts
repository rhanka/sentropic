// Mirrored in h2a and h2a-runtime so each package can load independently.
const shortcuts = /^(?:· *)?\? for shortcuts(?: +⏵⏵ auto mode on)?$/i;
const partial = /^(?:(?:muse|gpt|codex|o\d|model|claude)(?=[.\d-]|$| .*·)|shift?(?:\+|$)|(?:· *)?\? fo|⏵⏵|auto mode|bypass permissions|plan mode|\[Pasted (?:text|Content)\b)/i;
const layouts = [
  ["muse", /^ ?❯/, /^muse[\w.-]*(?: [\w.-]+)*(?: · [\w.-]+)* · [~/]\S*$/i],
  ["codex", /^ ?›/, /^(?:gpt[\w.-]*|codex|model|o\d[\w.-]*)(?: [\w.-]+)*(?: · [\w.-]+)* · [~/]\S*$/i],
  ["claude", /^ ?(?:❯|│ *>)/, /^(?:claude · [~/]\S*|(?:⏵⏵ *)?(?:auto mode on|bypass permissions on|plan mode on)(?: \(shift\+tab to cycle\))?)$/i],
  ["agy", /^ ?(?:│ *)?>/, shortcuts],
  ["vibe", /^ ?(?:│ *)?>/, /^shift\+tab to cycle(?: · \? for shortcuts)?(?: · [\w.-]+)?$/i],
] as const;
export type ComposerDraft = "occupied" | "clear" | "unsupported";
export function detectComposerDraft(capture: string | undefined, profile?: string, occupied = false): ComposerDraft {
  if (occupied) return "occupied";
  const eligible = layouts.filter(([host]) => profile === undefined || host === profile);
  if (!eligible.length) return "unsupported";
  const rows = (capture ?? "").trimEnd().split(/\r?\n/).reverse().map(row => row.replace(/ +$/, ""));
  const start = rows.findIndex(row => eligible.some(([, prompt]) => prompt.test(row)));
  const line = rows[start] ?? "", above = rows[start + 1] ?? "";
  const footer = rows[0]?.trimStart() ?? "", bottom = rows[1] ?? "";
  const ruled = /^ *─+$/.test(above);
  if (eligible.some(([host]) => host === "agy") && footer === "(Google AI Ultra)"
    && /^ *\? for shortcuts +auto +· Gemini [\w. -]+ · \w+$/.test(bottom)) {
    return start === 3 && /^ ?>$/.test(line) && ruled && rows[2] === above ? "clear" : "occupied";
  }
  const layout = eligible.find(([host, prompt, status]) =>
    prompt.test(line) && (status.test(footer) || (host !== "muse" && shortcuts.test(footer))));
  if (!layout) {
    // A displaced or clipped status can identify an editor but never prove it empty.
    const hint = rows.slice(0, Math.max(2, start)).some(row =>
      partial.test(row.trimStart()) || eligible.some(([, , status]) => status.test(row.trimStart())));
    const clipped = start >= 0 && (profile || /^ ?│/.test(line) || (start === 0 && line.trim().length > 1));
    return hint || clipped || /^(?:  | *─+$)/.test(rows[start - 1] ?? "") ? "occupied" : "unsupported";
  }
  const [host, prompt, status] = layout;
  if (line.includes("│")) {
    return start === 2 && /^ *│ *> *│$/.test(line) && /^ *╭─+╮$/.test(above) && /^ *╰─+╯$/.test(bottom)
      && line.length === above.length && line.length === bottom.length ? "clear" : "occupied";
  }
  if (line.replace(prompt, "") !== "") return "occupied";
  if (host === "claude" && ruled) return start === 2 && bottom === above ? "clear" : "occupied";
  const prior = rows.slice(start + 1).find(row =>
    prompt.test(row) || /^◆/.test(row) || status.test(row.trimStart()) || shortcuts.test(row.trimStart()));
  if (prior ? prompt.test(prior) : /^  /.test(above)) return "occupied";
  return start === 1 || (start === 2 && rows[1] === "") ? "clear" : "occupied";
}
