export function endpoint(name: string, value: string, kind: 's3' | 'mcp') {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//.test(value) || url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && kind === 'mcp' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error(name);
  }
}

export function databaseUrl(name: string, value: string) {
  const url = URL.parse(value);
  if (!url || !/^postgres(?:ql)?:\/\//i.test(value) || (!url.hostname && url.pathname.length <= 1)) throw new Error(name);
  try {
    decodeURIComponent(value);
  } catch {
    throw new Error(name);
  }
  return value;
}

export function limit(name: string, value: string | undefined, fallback: number) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(name);
  return number;
}
