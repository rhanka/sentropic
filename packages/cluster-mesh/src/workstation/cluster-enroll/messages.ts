import { RemoteProfileError } from '../profile/schema.js';
import { SentropicPublishError } from '../enrolment-client/publish-errors.js';
import { LockTimeoutError } from '../shared/locks.js';
import { SignInAgreementError } from './sign-in.js';

const messages: Record<string, readonly [string, string]> = {
  'terminal-required': ['Enrollment requires an interactive terminal.', 'L’inscription exige un terminal interactif.'],
  'local-directory-required': ['Enrollment requires an absolute home or configuration directory.',
    'L’inscription exige un dossier personnel ou de configuration absolu.'],
  'invalid-site': ['--site requires an HTTPS origin.', '--site exige une origine HTTPS.'],
  'invalid-profile-url': ['--profile requires an HTTPS URL.', '--profile exige une adresse HTTPS.'],
  'invalid-sha256': ['--sha256 requires a 64-character hex digest.', '--sha256 exige une empreinte hexadécimale de 64 caractères.'],
  'incomplete-profile-pin': ['--profile and --sha256 must be supplied together.', '--profile et --sha256 doivent être fournis ensemble.'],
  'invalid-preprod-id': ['--preprod requires a valid cluster identifier.', '--preprod exige un identifiant de cluster valide.'],
  'unknown-option': ['An unknown option was supplied.', 'Une option inconnue a été fournie.'],
  'repeated-option': ['An option was supplied more than once.', 'Une option a été fournie plusieurs fois.'],
  'profile-audience': ['The OAuth audience must belong to the selected site.', 'L’audience OAuth doit appartenir au site sélectionné.'],
  'profile-subject': ['The site profile uses an unsupported OAuth subject.', 'Le profil du site utilise une identité OAuth non prise en charge.'],
  'sign-in-callback-invalid': ['The pasted address does not belong to this sign-in.', 'L’adresse collée ne correspond pas à cette connexion.'],
  'profile-origin': ['The profile must come from the selected site.', 'Le profil doit provenir du site sélectionné.'],
  'replace-required': ['A different enrollment exists. Run again with --replace.',
    'Une autre inscription existe. Relancez la commande avec --replace.'],
  'replace-refused': ['Replacement was refused.', 'Le remplacement a été refusé.'],
  'remote-down-required': ['Run `h2a remote down` before renewing or replacing the enrollment.',
    'Exécutez `h2a remote down` avant de renouveler ou de remplacer l’inscription.'],
  'ceremony-not-enrolled:denied': ['Enrollment was refused on the approval page.', 'L’inscription a été refusée sur la page d’approbation.'],
  'ceremony-not-enrolled:expired': ['Enrollment expired before approval.', 'L’inscription a expiré avant l’approbation.'],
  'ceremony-not-enrolled:unknown': ['The site no longer recognizes the enrollment request.',
    'Le site ne reconnaît plus la demande d’inscription.'],
  'ceremony-fingerprint-mismatch': ['The fingerprints did not match.', 'Les empreintes ne correspondent pas.'],
  'ceremony-approval-origin': ['The site sent an invalid approval address.', 'Le site a renvoyé une adresse d’approbation invalide.'],
  'sign-in-callback-cancelled': ['The sign-in was cancelled.', 'La connexion a été annulée.'],
  'sign-in-expired': ['The sign-in expired.', 'La connexion a expiré.'],
  'local-path-unsafe': ['The configuration directory is unsafe.', 'Le dossier de configuration n’est pas sûr.'],
  'remote-user-required': ['Enrollment requires an unprivileged user.', 'L’inscription exige un compte sans privilèges administratifs.'],
  'ceremony-open-outcome-invalid': ['The site returned an invalid enrollment challenge.',
    'Le site a renvoyé une demande d’inscription invalide.'],
  'ceremony-poll-outcome-invalid': ['The site returned an invalid enrollment status.',
    'Le site a renvoyé un état d’inscription invalide.'],
  'remote-pairing-invalid': ['The current enrollment record is invalid. Remove enrolment-record.json from the configuration directory, then run the command again.',
    'Le dossier d’inscription actuel est invalide. Supprimez enrolment-record.json du dossier de configuration, puis relancez la commande.'],
  'remote-home-required': ['Enrollment requires an absolute home or state directory.',
    'L’inscription exige un dossier personnel ou d’état absolu.'],
  'remote-file-unsafe': ['An existing enrollment file is unsafe.', 'Un fichier d’inscription existant n’est pas sûr.'],
  'enrolment-http-503:issuer-unavailable': [
    'The site could not verify your sign-in because its sign-in service is unavailable. Try again in a few minutes.',
    'Le site n’a pas pu vérifier votre connexion, car son service de connexion est indisponible. Réessayez dans quelques minutes.',
  ],
  'enrolment-http-401:workstation-sign-in-refused': [
    'The site refused this workstation sign-in. Sign in again with the account that owns the site.',
    'Le site a refusé la connexion de ce poste de travail. Reconnectez-vous avec le compte propriétaire du site.',
  ],
  'expired': ['The site profile expired.', 'Le profil du site a expiré.'],
  'untrusted': ['The site profile did not match its trust requirements.', 'Le profil du site ne satisfait pas aux exigences de confiance.'],
};

export function enrollmentFailure(error: unknown, fr: boolean): string {
  const pick = (en: string, french: string) => fr ? french : en;
  const message = error instanceof Error ? error.message : '';
  const knownHttp = message.startsWith('enrolment-http-') && Object.hasOwn(messages, message) ? messages[message] : undefined;
  if (knownHttp) return pick(...knownHttp);
  const http = /(?:^enrolment-http-|\bHTTP )([1-5][0-9]{2})\b/.exec(message);
  if (http) return pick(`The enrollment request received HTTP ${http[1]}.`, `La demande d’inscription a reçu une réponse HTTP ${http[1]}.`);
  if (error instanceof LockTimeoutError) {
    return pick('Another enrollment is running for this workstation.',
      'Une autre inscription est en cours pour ce poste de travail.');
  }
  if (error instanceof SignInAgreementError) {
    const { clientId, resource, issuer } = error.registration;
    return pick(
      `The site and its sign-in service do not agree on this workstation. Call the operator with these values: client ${clientId}, resource ${resource}, sign-in service ${issuer}.`,
      `Le site et son service de connexion ne s’accordent pas sur ce poste de travail. Appelez l’opérateur avec ces valeurs : client ${clientId}, ressource ${resource}, service de connexion ${issuer}.`,
    );
  }
  const key = error instanceof RemoteProfileError ? error.reason : (error as NodeJS.ErrnoException | null)?.code ?? message;
  const known = Object.hasOwn(messages, key) ? messages[key] : undefined;
  if (known) return pick(...known);
  if (error instanceof SentropicPublishError) {
    // Only the loopback receiver running out of time means the person did not finish in time;
    // a slow or unreachable authorization server is a network failure, never an expired sign-in.
    if (error.code === 'timeout') return pick(...messages['sign-in-expired']!);
    if (message.includes('network error')) {
      return pick('The sign-in service could not be reached; check the network and try again.',
        'Le service de connexion est injoignable ; vérifiez le réseau et réessayez.');
    }
    if (error.code === 'discovery' || error.code === 'token') {
      return pick('The sign-in service sent an answer that cannot be used.', 'Le service de connexion a envoyé une réponse inutilisable.');
    }
    return pick('The authorization server refused sign-in.', 'Le serveur d’autorisation a refusé la connexion.');
  }
  if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')) {
    return pick('Enrollment failed because of a network error or timeout.', 'L’inscription a échoué à cause d’une erreur réseau ou d’un délai dépassé.');
  }
  if (error instanceof RemoteProfileError) return pick('The site returned an invalid profile.', 'Le site a renvoyé un profil invalide.');
  return pick('Enrollment failed while checking or saving workstation data.', 'La vérification ou l’enregistrement des données du poste a échoué.');
}
