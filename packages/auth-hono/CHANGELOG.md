# Changelog

## 0.19.4

- Let site-login consumers persist logout revocations across restarts with an injectable session revocation store and a PostgreSQL adapter. Store failures refuse session access and surface as a retryable logout failure.
- With a revocation store configured, `isStepUpAuthorized` stays synchronous and returns `false`; such hosts must await `checkStepUpAuthorized`.
