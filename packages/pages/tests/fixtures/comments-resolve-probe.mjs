export function resolveFromHere(specifier) {
  return import.meta.resolve(specifier);
}
