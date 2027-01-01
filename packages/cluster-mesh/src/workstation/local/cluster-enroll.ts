import { mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { TIER_SPECS } from '../../remote/tiers.js';
import { createKeyboard } from '../agent-terminal/terminal/keyboard.js';
import { CLUSTER_ENROLL_MESSAGES, CLUSTER_ENROLL_USAGE, parseClusterEnrollArgs } from '../consent/enroll-cli.js';
import { runEnrolmentCeremony, type RunCeremonyOptions } from '../enrolment-client/ceremony.js';
import { resolveNodeKeyDir } from '../enrolment-client/node-key.js';
import { fetchAndVerifyRemoteProfile } from '../profile/fetcher.js';
import { RemoteProfileError } from '../profile/schema.js';
import { withLock } from '../shared/locks.js';
import type { LocalCliDeps } from './cli.js';
import { signIn } from './cluster-enroll-login.js';
import { enrollmentFailure } from './cluster-enroll-messages.js';
import { runnerMayBeRunning } from './h2a/runtime/remote-agent/runner-control.js';
import { assertPrivateDirectory } from './paths.js';
import { readActiveRemoteEnrolment } from './remote-enrolment.js';
import { privateJson, readRemoteSetting, userId } from './remote-setting.js';

export interface EnrollmentInteraction {
  readonly interactive: boolean;
  readonly ask: (message: string) => Promise<string>;
  readonly readPhoneCallback?: (prompt: string, signal: AbortSignal) => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: RunCeremonyOptions['sleepImpl'];
}

const terminal: EnrollmentInteraction = {
  get interactive() { return process.stdin.isTTY === true && process.stdout.isTTY === true; },
  async readPhoneCallback(message, signal) {
    const keyboard = createKeyboard({ input: process.stdin, output: process.stdout });
    const typed = await keyboard.readSecret!(message + '\n', signal);
    if (typed.kind !== 'line') throw new Error('sign-in-callback-cancelled');
    return typed.text;
  },
  async ask(message) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return await prompt.question(message); } finally { prompt.close(); }
  },
};

export async function runClusterEnroll(argv: readonly string[], deps: LocalCliDeps): Promise<number> {
  const { env, uid, out, err, enrollment = terminal } = deps;
  const fr = /^fr(?:[_.-]|$)/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || '');
  const say = (en: string, french: string) => out(fr ? french : en);
  const parsed = parseClusterEnrollArgs(argv);
  if (!parsed.ok) {
    err(fr ? enrollmentFailure(new Error(parsed.reason), true) : parsed.message);
    return 2;
  }
  const { help, site, profileUrl, expectedSha256Hex, replace, preprodClusterId } = parsed.options;
  if (help) {
    out(fr ? CLUSTER_ENROLL_USAGE.replace('Usage:', 'Utilisation :') : CLUSTER_ENROLL_USAGE);
    return 0;
  }
  try {
    if (!enrollment.interactive) throw new Error('terminal-required');
    userId();
    const configDir = resolveNodeKeyDir({ env });
    if (!isAbsolute(configDir)) throw new Error('local-directory-required');
    const profileOrigin = profileUrl && URL.canParse(profileUrl) ? new URL(profileUrl).origin : undefined;
    const origin = site ?? profileOrigin ?? TIER_SPECS.prod.publicOrigin;
    if (profileUrl && origin !== profileOrigin) throw new Error('profile-origin');
    const fetchImpl = enrollment.fetchImpl ?? globalThis.fetch;
    const { profile } = await fetchAndVerifyRemoteProfile({
      profileUrl: profileUrl ?? origin + '/enrolment/v1/profile', siteOrigin: origin, expectedSha256Hex,
      preprodClusterId, fetchImpl,
    });
    if (profile.subjectClaim !== 'sub') throw new Error('profile-subject');
    if (new URL(profile.audience).origin !== origin) throw new Error('profile-audience');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    assertPrivateDirectory(configDir, uid);
    if (realpathSync(configDir) !== configDir) throw new Error('local-path-unsafe');
    await withLock(join(configDir, 'enrolment-record.lock'), async () => {
      const active = readActiveRemoteEnrolment(configDir);
      const others = active ? [active] : readdirSync(configDir)
        .filter(name => /^enrolment-record\.[a-f0-9]{16}\.json$/.test(name))
        .map(name => privateJson(join(configDir, name)));
      if (others.some(old => old.publicOrigin !== origin || old.clusterId !== profile.clusterId ||
          old.meshId !== profile.meshId || old.tenantId !== profile.tenantId)) {
        if (!replace) throw new Error('replace-required');
        const answer = await enrollment.ask(fr ? 'Tapez replace pour changer de site : ' : 'Type replace to change sites: ');
        if (answer !== 'replace') throw new Error('replace-refused');
      }
      if (readRemoteSetting(env) || runnerMayBeRunning({ configDir, env })) {
        throw new Error('remote-down-required');
      }
      const login = (fresh = false) => signIn(profile, configDir, fetchImpl, address => say(
        'Open this sign-in address in your browser or on your phone: ' + address,
        'Ouvrez cette adresse de connexion dans votre navigateur ou sur votre téléphone : ' + address,
      ), {
        fresh,
        readPhoneCallback: enrollment.readPhoneCallback && (signal => enrollment.readPhoneCallback!(
          fr ? 'Sur un téléphone, copiez l’adresse de la page après la connexion et collez-la ici.' :
            'On a phone, copy the address of the page after sign-in and paste it here.',
          signal,
        )),
      });
      const session = await login();
      const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
      const run = (identity: typeof session) => runEnrolmentCeremony({
        ...identity, profile, stateRootDir: configDir, activeRecord: true,
        deviceName: env.SENTROPIC_WORKSTATION_NAME || hostname(), fetchImpl, sleepImpl: enrollment.sleepImpl,
        clientMeta: { clientVersion: 'cluster-mesh/' + version, platform: process.platform, arch: process.arch },
        onApprovalReady({ code, fingerprint, approvalUrl }) {
          say(CLUSTER_ENROLL_MESSAGES.viewAndControlWarning,
            'L’approbation autorise la consultation et le contrôle des sessions que vous acceptez de partager.');
          say('Code: ' + code, 'Code : ' + code);
          say('Fingerprint: ' + fingerprint, 'Empreinte : ' + fingerprint);
          say('Open ' + approvalUrl + ' on your phone, enter the code, verify the fingerprint, and approve with a passkey.',
            'Ouvrez ' + approvalUrl + ' sur votre téléphone, saisissez le code, vérifiez l’empreinte et approuvez avec une clé d’accès.');
        },
      });
      try { await run(session); }
      catch (error) {
        if (!session.cached || !(error instanceof Error) || error.message !== 'enrolment-http-401') throw error;
        await run(await login(true));
      }
    });
    say('Workstation enrolled.', 'Poste de travail inscrit.');
    say('To connect now, run `h2a remote up --confirm up` at this terminal.',
      'Pour vous connecter maintenant, exécutez `h2a remote up --confirm up` dans ce terminal.');
    say('To allow automatic start, run `h2a remote autostart --confirm autostart`, then `cluster-mesh remote run` if the service is stopped.',
      'Pour autoriser le démarrage automatique, exécutez `h2a remote autostart --confirm autostart`, puis `cluster-mesh remote run` si le service est arrêté.');
    return 0;
  } catch (error) {
    err(enrollmentFailure(error, fr));
    return error instanceof RemoteProfileError && error.reason.endsWith('url') ? 2 : 1;
  }
}
