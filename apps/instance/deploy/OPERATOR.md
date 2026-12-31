# Deploy the independent Pages domain

The deployment repository provisions routes and supplies a monitored reporting mailbox. The instance image supplies the tier-specific Pages configuration. Apply host and option changes together because release validation compares the host arrays exactly.

| Tier | Existing site and reader hosts | New Pages hosts in `modules[id=site].hosts` | `PAGES_PUBLIC_BASE` |
|---|---|---|---|
| Preproduction | `preprod.pages.sent-tech.ca`, `{uuid}.preprod.pages.sent-tech.ca` | `preprod.pages-sent-tech.ca`, `{uuid}.preprod.pages-sent-tech.ca` | `preprod.pages-sent-tech.ca` |
| Production (A14) | `pages.sent-tech.ca`, `{uuid}.pages.sent-tech.ca` | `pages-sent-tech.ca`, `{uuid}.pages-sent-tech.ca` | `pages-sent-tech.ca` |

Keep the existing entries first. In `sentropic-apps`, update the tier's hosts in `deploy/ci/apps-release/instances/pages-remote.mjs` and allow the `PAGES_PUBLIC_BASE` and `PAGES_REPORT_CONTACT` string options for `site`. Include `PAGES_REPORT_CONTACT` in the tier's `settings().values` and in the production check's renderer inputs. Use the address approved by the owner and monitored for reports. `render.mjs --values` replaces the example address and fails a live render if the address is missing, malformed, or a placeholder. Keep `PAGES_UPLOAD_ATTEMPTS_PER_HOUR` at `"120"` in the updated tier. When A12 lands, the deployment validator must also support the separate `options.protection` object.

## Platform

For own domains, set `PAGES_OWN_DOMAINS=pages-domains-preprod` in the preproduction render values. Use
`pages-domains-prod` in production after the preproduction trial. The renderer adds `{domain}` to the existing
Pages host array and sets `refusedDomains` to `["sent-tech.ca"]` in both tiers. The slot must have
`PAGES_PUBLIC_BASE` with its tier's value above. Update the deployment validator to accept these fields
together. Omit the option to keep own domains disabled.
The renderer adds the domain register to the Pages database migration and projects a one-hour token and the
Kubernetes CA into the Pages worker. The deployment validator must accept this exact volume and mount for the
worker when own domains are enabled. Keep automatic service account token mounting disabled.

Before enabling the option, provision the route namespace and quota, the Pages service alias, the
`own-domains` issuer, and the admission guard. Grant the `remote` service account list, create and delete
on Ingresses in that namespace after the guard is in place. Allow Pages to reach the Kubernetes API.
Names of the platform are refused. Check one preproduction route with the staging issuer before using the
live issuer. Verify wildcard DNS below the Pages site host. The DNS target for an own name is the label
returned by the tool under that tier's site host.

Activate the Cloudflare zone for `pages-sent-tech.ca`, delegate its assigned name servers, and scope the cert-manager Cloudflare DNS-01 token and the `letsencrypt-prod` solver to that zone. Point DNS-only records for the exact and wildcard names below to the platform ingress.

| Namespace | `pages-public-root` | `pages-public-content` | Certificate SANs |
|---|---|---|---|
| `sentropic-apps-remote-preprod` | Exact `preprod.pages-sent-tech.ca` | Wildcard `*.preprod.pages-sent-tech.ca` | `preprod.pages-sent-tech.ca`, `*.preprod.pages-sent-tech.ca` |
| `sentropic-apps-remote-prod` | Exact `pages-sent-tech.ca` | Wildcard `*.pages-sent-tech.ca` | `pages-sent-tech.ca`, `*.pages-sent-tech.ca` |

In each namespace, issue a certificate with both SANs into `pages-public-tls` and reference that Secret from both Traefik HTTPS `IngressRoute` resources. Each route matches all paths and preserves the original Host header. Send traffic directly to service `pages` on port `8081`, priority `1000`. Keep the existing `pages-site` and `pages-content` routes. List the two new routes in the deployment repository's checks for the active tier. Leave sign-in middleware and nginx out of these two routes.

## Public read policy

For each tier, reconcile the existing `pages-public-content` route with the corresponding manifest in `public-reads/`. Preserve its platform metadata and TLS. The renderer puts the reviewed `pages-public-content.v1.json` into the hashed instance configuration for both tiers. Add `PAGES_PUBLIC_READS_JSON` to the `site` string option allowlist in the Stp apps tier validator at `deploy/ci/apps-release/instances/pages-remote.mjs`. A missing or invalid policy fails rendering. At startup, the wildcard refuses reads when a valid policy is unavailable. Keep one instance replica until the budgets can be coordinated across replicas.

Keep `addressSource: "off"` until Stp apps and the cluster team prove exclusive reachability of port 8081 from the intended Traefik pods and verify that Traefik sends exactly one trusted `X-Real-IP`. Probe direct access, two independent sources, repeated requests, injected and duplicate forwarding values, and loss of the trusted path. Verify the union of the NetworkPolicies, using an approved namespace and pod selector in the same ingress peer if narrowing is needed. Preserve the control port's rule. A balancer-only PROXY v2 listener or an HTTP-terminating balancer that overwrites forwarding headers can establish provenance when Traefik trusts only the balancer peers and discards unverified values. Keep insecure modes off. In verified mode, alert on unexpected null visitors and return to `off` if provenance is lost.

Collect the instance and nginx `pages.read` JSON from stdout in the restricted collector. Audit access by named operations and security responders. Delete raw events across nodes, collectors and indexes after seven days and exclude them from backups. Retain only per-page daily counts for up to 30 days, subject to privacy review. Alert on sustained rate refusals, public 404s, 5xx and aborts, full key maps, log loss and missed scheduled checks.

## Release and rollback

1. Confirm the owner-approved reporting mailbox. Verify the preproduction DNS, TLS trust and routes before releasing the tier with Delivery 1 protections.
2. Use test accounts to verify the root's reporting link, GET and HEAD for a public page, the old-address redirect, the shared 404 for closed and unknown pages, cookie isolation and service worker refusal. Review about twenty real pages with the owner.
3. Verify public and private log fields, a HEAD, a range, an aborted transfer, a burst of 60 files, rate and busy responses, and one log per response. Confirm zero worker requests for early refusals. Promote the checked image and matching policy to production once these checks pass and the reporting mailbox is monitored.
4. For an immediate stop, withdraw `pages-public-content` and render `paused: true` for a durable stop. Keep the reporting root available. For rollback, disable verified address use first and restore the last compatible image, policy and route together. Apply the whole former `rollout.yaml`, never the image alone: an image that does not know `PAGES_PUBLIC_READS_JSON` refuses to start with it. Keep the wildcard withdrawn while a protected release is unavailable.
5. `PAGES_FOLLOW_SENDING=off` stops what Pages sends to the listening agents. Only the exact value `off` stops it: any other value leaves it on. The deployment repository must accept the name before a tier sets it. An image that does not know this name refuses to start with it, so a rollback also applies the whole former `rollout.yaml`.
6. A click on a link of a page opens it at once. `PAGES_CONFIRM_LINKS=on` makes the reader ask first, for the other pages and for the other sites alike. Only the exact value `on` does it. The deployment repository must accept the name before a tier sets it, and an image that does not know it refuses to start with it.
