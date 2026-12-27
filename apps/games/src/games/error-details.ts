// SPDX-License-Identifier: Apache-2.0

export function gamesErrorDetails(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const type = error.constructor.name;
  const { code } = error as NodeJS.ErrnoException;
  const identifier = /^[A-Za-z0-9_]{1,64}$/u;
  return [
    identifier.test(type) ? type : 'Error',
    typeof code === 'string' && identifier.test(code) ? code : '',
  ].filter(Boolean).join(' ');
}
