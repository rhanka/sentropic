import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolveRemoteControlEnabled } from '../consent/env.js';
import { openPosixControllingTty } from '../consent/tty-posix.js';
import { SiteEnrolmentError, enrolOnSite, type SiteEnrolmentOptions } from './site-enrolment.js';

const [ENROLLED, FAILED, USAGE] = [0, 1, 2];
const ANSWER_MS = 120_000;

export const SITE_ENROLMENT_USAGE = `Usage: cluster-mesh enroll --mesh <id> --site <https-origin> --node <node-id>
         --fingerprint <XXXX-XXXX-XXXX-XXXX> --subject-file <path>
  Enrols this workstation with the node key it already has. You approve on the site with your passkey.
  The subject file holds your user identifier at the site, and only you may read it (mode 0600).`;

const ENDINGS = {
  cancelled: 'Cancelled. Nothing was sent.',
  denied: 'Denied on the site. This workstation is not enrolled.',
  expired: 'Expired after 10 minutes without a decision. Run the command again.',
} as const;

const HINTS: Readonly<Record<string, string>> = {
  'site-mesh-mismatch': 'this mesh does not belong to this site',
  'node-id-differs': 'the node key of this workstation has another node id',
  'fingerprint-differs': 'the node key of this workstation has another fingerprint',
  'node-key-missing': 'this workstation has no node key; this command never creates one',
  'node-key-invalid': 'the node key file is damaged; stop here and do not edit it',
  'node-key-not-migrated': 'the node key is still in the old format; start `h2a remote up` once on the current site, then run this command again',
  'subject-file-unsafe': 'the subject file must be a regular file of yours with mode 0600',
  'subject-invalid': 'the subject file must hold one identifier on one line, without spaces',
  'terminal-required': 'run the command yourself in a terminal',
  'enrolment-http-400:invalid-request': 'the site does not accept this owner; check the subject file with its operator',
  'enrolment-http-400:browser-refused': 'a proxy adds browser headers to the request; run the command without this proxy',
  'enrolment-http-403:binding-mismatch': 'the site is set up for another mesh, address or tenant; its operator must check it',
  'enrolment-http-429:ceremony_busy': 'too many requests are waiting; wait 10 minutes and run the command again',
  'site-unreachable': 'no usable answer; if you had already approved, run the command again and approve again',
  'ceremony-unknown': 'the site no longer knows this request; run the command again and approve again',
};
const explain = (code: string): string => (HINTS[code] ? `${code}: ${HINTS[code]}` : code);

/** The subject identifies a person: it comes from a private file, not from the command line, which others can list. */
export function readSubjectFile(path: string, uid: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.uid === uid && (stat.mode & 0o777) === 0o600 && stat.size <= 1_024) {
      return readFileSync(fd, 'utf8').trim();
    }
  } catch {
    // Same answer: the path is private too.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  throw new SiteEnrolmentError('subject-file-unsafe');
}

async function askOnTerminal(question: string): Promise<string | null> {
  let tty;
  try {
    tty = openPosixControllingTty();
  } catch {
    throw new SiteEnrolmentError('terminal-required');
  }
  try {
    await tty.flushTypeAhead();
    await tty.write(question);
    return await tty.readLine(ANSWER_MS);
  } finally {
    await tty.close?.();
  }
}

function ownVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

export interface SiteEnrolmentCliDeps extends Partial<Pick<SiteEnrolmentOptions, 'ask' | 'fetchImpl' | 'sleepImpl' | 'deadline'>> {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly uid: number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export async function runSiteEnrolment(argv: readonly string[], deps: SiteEnrolmentCliDeps): Promise<number> {
  const { env, uid, out, err, ask = askOnTerminal, ...ports } = deps;
  const text = { type: 'string' } as const;
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { mesh: text, site: text, node: text, fingerprint: text, 'subject-file': text } }));
  } catch {
    values = undefined;
  }
  if (!values?.mesh || !values.site || !values.node || !values.fingerprint || !values['subject-file']) {
    err(SITE_ENROLMENT_USAGE);
    return USAGE;
  }
  if (!resolveRemoteControlEnabled(env)) {
    err('Remote control is off on this workstation (H2A_REMOTE_CONTROL, H2A_REMOTE_OFF). Nothing was sent.');
    return FAILED;
  }
  try {
    const result = await enrolOnSite({
      ...ports, ask, out, env, meshId: values.mesh, publicOrigin: values.site, nodeId: values.node, fingerprint: values.fingerprint,
      userId: readSubjectFile(values['subject-file'], uid), clientVersion: ownVersion(),
    });
    if (result.status === 'enrolled') {
      out('');
      out(`Enrolled. Reference ${result.enrolmentRef}. Settings for \`h2a remote up\`:`);
      for (const [name, value] of Object.entries(result.settings)) out(`export ${name}=${value}`);
      out(`The site accepts this link until about ${result.linkUntil}. After that, run this command again and approve again.`);
      return ENROLLED;
    }
    err(result.status === 'refused' ? `Not enrolled. ${explain(result.reason)}` : ENDINGS[result.status]);
  } catch (error) {
    if (!(error instanceof SiteEnrolmentError)) throw error;
    err(`Nothing was sent. ${explain(error.code)}`);
  }
  return FAILED;
}
