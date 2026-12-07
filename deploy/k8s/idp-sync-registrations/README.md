# IdP sync registration platform lane (reference copy)

This directory is the public, neutral **reference copy** of the sync-side
registration reader RBAC for the prod-to-preprod identity-sync registration
mechanism (design: app registrations in a dedicated namespace). It contains
**no app-specific data**: no client identifiers, no hosts, no owner names, no
credential references.

These manifests are applied **only by the platform Kubernetes owner, from the
platform's own private copy** through the platform administration lane — never
from this repository, which must not be built or applied as-is. App CI and the
identity-sync workflow never apply it, and the ordinary preprod sync bundle
owns no cross-namespace RBAC.

## What the owner provisions (platform-side, private copy)

1. Namespace `sentropic-idp-sync-registrations`, holding app-owned registration
   ConfigMaps and the platform-owned authorization policy (plus, from the later
   credentials cut, a dedicated credentials namespace).
2. The reader Role/RoleBinding in [reader-rbac.yaml](reader-rbac.yaml)
   (reference copy): Role `idp-registration-reader` grants the sync service
   account `sentropic-idp-sync` (namespace `sentropic-preprod`) `get`/`list` on
   ConfigMaps in the registrations namespace only, bound by
   `idp-registration-reader`.
3. Pre-create one empty registration ConfigMap per participating app:
   `idp-registration-<owner-id>` in `sentropic-idp-sync-registrations`, with the
   discovery label `sentropic.io/idp-client-map: "true"`, annotations
   `sentropic.io/registration-owner: "<owner-id>"` and
   `sentropic.io/registration-version: "1"`, and the mandatory `client-map.csv`
   key (header only until the app registers rows). Kubernetes cannot
   name-restrict `create`, so app CI gets no create permission.
4. Grant each app CI identity a separate Role in the registrations namespace —
   `get`/`update` on `configmaps` with `resourceNames:
   ["idp-registration-<owner-id>"]` — bound to that app's existing CI identity
   in its own namespace. These per-app writer manifests are deployment-specific,
   stay outside this public repository, and are granted by the platform **only
   after the authority below is enforced and seeded** (the collector enforces it
   from this change on); the grant itself remains a platform decision requiring
   an owner GO.
5. Maintain the platform-owned `registration-authority` ConfigMap in the
   registrations namespace, key `client-map-authority.csv` with the exact
   header `owner_id,prod_client_id,preprod_client_id` — one row per exact
   authorized (owner, prod client, preprod target) triple. The authority is
   platform-written and lives in the deployment environment, never in this
   repository; any addition to it needs an owner GO. The collector reads it
   (it is excluded from the registration selector) and fails the whole
   collection closed with `registration_unauthorized` on a missing or invalid
   authority, an unknown owner, or any registration row outside the authority —
   no partial client map is ever produced.
6. Bootstrap acceptance must verify effective permissions, including any
   pre-existing broader RoleBindings or ClusterRoleBindings: each app can
   update only its own registration and cannot touch another registration, the
   authority, or unrelated Secrets.

## Registration contract (client map, v1)

Each registration ConfigMap carries `client-map.csv` with the exact header
`prod_client_id,preprod_client_id`. Identifiers match
`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`; UTF-8, LF or CRLF, no BOM, no quoting, no
padding. Prod IDs and preprod targets are unique across **all** sources
(identical duplicate rows are errors). Limits: 64 registrations, 1,024 map
rows, 32 KiB per source, 512 KiB combined. Violations fail the sync run closed
with typed errors (`registration_source_invalid`, `client_map_invalid`,
`client_map_duplicate`, `registration_unauthorized`,
`registration_limit_exceeded`, `registration_source_unavailable`,
`registration_integrity_failed`).

A header-only map is a valid empty state: the sync succeeds with zero consent
mutations. An absent source or failed discovery is never read as an empty map.

## Withdrawal

Removing a registration row stops its synchronization on subsequent runs; it
does not delete clients or consents (those require the existing authorized
revocation procedures). For security-sensitive withdrawal, pause and drain
running imports before removing authorization. Permanent deregistration:
empty the registration, drain affected runs, then remove the authorization
and the per-app RBAC.

## App-side contract

Each participating repository maintains its own registration through its CI
identity (see the operational contract in
`deploy/ci/idp-identity-sync/README.md`): validate and replace its provisioned
ConfigMap, using the existing object's `resourceVersion` for optimistic
concurrency, never force-recreating objects. Adding a previously authorized row
needs only app CI; adding a new client identity requires platform
authorization first.
