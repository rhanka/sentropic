import { canonicalWorkPath, isSystemTempPath } from "./scoped-temp.mjs";

export function isOsTemporaryPath(candidate: string): boolean {
  return isSystemTempPath(candidate) || isSystemTempPath(canonicalWorkPath(candidate));
}
