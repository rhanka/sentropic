# Changelog

## 0.19.8

- Add `readSessionForRestriction` for access-restricting actions that must remain available during revocation-store outages.
- Let site-login consumers persist logout revocations across restarts with an injectable session revocation store and a PostgreSQL adapter. Store failures refuse session access and surface as a retryable logout failure.
- With a revocation store configured, `isStepUpAuthorized` stays synchronous and returns `false`; such hosts must await `checkStepUpAuthorized`.

## 0.19.7

- Relicense the package under Apache-2.0 and include the release notice.

## 0.19.6

- Make site-login compatible with erasable TypeScript syntax and current Web Crypto types. Session and cookie behavior is unchanged.
