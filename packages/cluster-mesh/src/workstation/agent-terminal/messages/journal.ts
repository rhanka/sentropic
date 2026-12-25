import type { MailKey } from '../types.js';

export const mailKey = ({ box, from, id }: MailKey): string => JSON.stringify([box, from, id]);
