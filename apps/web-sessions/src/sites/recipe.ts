const PROVIDERS = ['copilot-web', 'chatgpt-web', 'gemini-web', 'claude-web', 'vibe-web'] as const;
const REQUIRED_SELECTORS = ['composer', 'send', 'stop', 'user', 'assistant'] as const;
const OPTIONAL_SELECTORS = ['text', 'final', 'notice'] as const;
const NOTICES = ['blocked', 'signin', 'limit'] as const;
const MAX_BYTES = 8 * 1024;
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
const ADDRESS = /(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|javascript|data|file|mailto):|\burl\s*\()/i;

export type RecipeNotice = (typeof NOTICES)[number];
export interface Recipe {
  v: 1;
  provider: (typeof PROVIDERS)[number];
  revision: number;
  path: string;
  selectors: Record<(typeof REQUIRED_SELECTORS)[number], string>
    & Partial<Record<(typeof OPTIONAL_SELECTORS)[number], string>>;
  labels: Partial<Record<RecipeNotice, readonly string[]>>;
  quietMs: number;
  maxChars: number;
}

function invalid(): never { throw new Error('invalid_recipe'); }

function objectWith(value: unknown, required: readonly string[], extra: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  const keys = Object.keys(value);
  if (keys.some((key) => !required.includes(key) && !extra.includes(key))
    || required.some((key) => !keys.includes(key))) return invalid();
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function pathParts(path: string): string[] {
  return path === '/' ? [] : path.slice(1).split('/');
}

function balancedSelector(selector: string): boolean {
  const closers: string[] = [];
  let quote = '';
  for (const char of selector) {
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '(') closers.push(char === '[' ? ']' : ')');
    else if ((char === ']' || char === ')') && closers.pop() !== char) return false;
  }
  return !quote && closers.length === 0;
}

export function matchesRecipePath(recipe: Pick<Recipe, 'path'>, pathname: string): boolean {
  if (!pathname.startsWith('/')) return false;
  const actual = pathParts(pathname);
  const expected = pathParts(recipe.path);
  return actual.length === expected.length && expected.every((part, index) => {
    if (part === '<id>') return SEGMENT.test(actual[index]);
    if (part === '<n>') return /^\d+$/.test(actual[index]);
    return part === actual[index];
  });
}

export function parseRecipe(source: string, document?: Document): Recipe {
  if (source.length > MAX_BYTES || new TextEncoder().encode(source).length > MAX_BYTES) return invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { return invalid(); }
  const recipe = objectWith(parsed, ['v', 'provider', 'revision', 'path', 'selectors', 'labels', 'quietMs', 'maxChars']);
  if (recipe.v !== 1 || !PROVIDERS.some((id) => id === recipe.provider)
    || !integer(recipe.revision, 1, Number.MAX_SAFE_INTEGER)
    || !integer(recipe.quietMs, 1, 120_000) || !integer(recipe.maxChars, 1, 200_000)) return invalid();
  if (typeof recipe.path !== 'string' || !recipe.path.startsWith('/')
    || !pathParts(recipe.path).every((part) => part === '<id>' || part === '<n>' || SEGMENT.test(part))) return invalid();

  const selectors = objectWith(recipe.selectors, REQUIRED_SELECTORS, OPTIONAL_SELECTORS);
  const seen = new Set<string>();
  for (const selector of Object.values(selectors)) {
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 320 || !balancedSelector(selector)
      || ADDRESS.test(selector) || /[\\{};\u0000-\u001f]|\/\*|\[\s*(?:href|src|action|srcdoc|formaction)\b/i.test(selector)) {
      return invalid();
    }
    const key = selector.trim();
    if (seen.has(key)) return invalid();
    seen.add(key);
    try { document?.createDocumentFragment().querySelector(selector); } catch { return invalid(); }
  }
  const labels = objectWith(recipe.labels, [], NOTICES);
  for (const list of Object.values(labels)) {
    if (!Array.isArray(list) || list.length > 12 || list.some((label) => typeof label !== 'string'
      || !label.trim() || label.length > 120 || ADDRESS.test(label) || /[\u0000-\u001f]/.test(label))) return invalid();
  }
  return recipe as unknown as Recipe;
}

export async function inspectRecipe(source: string, document?: Document) {
  const recipe = parseRecipe(source, document);
  const bytes = new TextEncoder().encode(source);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const fingerprint = Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { recipe, fingerprint };
}

export function noticeReason(recipe: Recipe, visibleNotices: readonly string[], exactSignin = false): RecipeNotice | undefined {
  const fold = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const notices = visibleNotices.map(fold);
  return NOTICES.find(kind => recipe.labels[kind]?.some(label =>
    notices.some(notice => kind === 'signin' && exactSignin ? notice === fold(label) : notice.includes(fold(label)))));
}
