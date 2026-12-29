import { domainToASCII } from 'node:url';

// No relative import here: the instance host loads this file in plain Node, so both apply one rule.
const PART = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A lower-case host name of two parts or more, with no final dot. The last part starts with a letter: an address is not one. */
export const isDomainName = (value: string): boolean => {
  const parts = value.split('.');
  return value.length <= 253 && parts.length > 1 && parts.every((part) => PART.test(part)) && /^[a-z]/.test(parts[parts.length - 1]!);
};

/** Cleans capitals and one final dot, and converts accents (`xn--`). Null for all that is not a host name. */
export const cleanDomainName = (value: unknown): string | null => {
  // The URL rules drop or decode these characters: refuse them before the conversion.
  if (typeof value !== 'string' || value.length > 255 || /[\s\x00-\x20%/\\?#@:*[\]]/.test(value)) return null;
  const name = domainToASCII(value).replace(/\.$/, '');
  return isDomainName(name) ? name : null;
};

/** Is the name one of these names, or below one of them? */
export const isDomainWithin = (name: string, names: readonly string[]): boolean =>
  names.some((parent) => name === parent || name.endsWith(`.${parent}`));
