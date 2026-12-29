# Deploy the independent Pages domain

The deployment repository provisions routes and supplies a monitored reporting mailbox. The instance image supplies the tier-specific Pages configuration. Apply host and option changes together because release validation compares the host arrays exactly.

| Tier | Existing site and reader hosts | New Pages hosts in `modules[id=site].hosts` | `PAGES_PUBLIC_BASE` |
|---|---|---|---|
| Preproduction | `preprod.pages.sent-tech.ca`, `{uuid}.preprod.pages.sent-tech.ca` | `preprod.pages-sent-tech.ca`, `{uuid}.preprod.pages-sent-tech.ca` | `preprod.pages-sent-tech.ca` |
| Production (A14) | `pages.sent-tech.ca`, `{uuid}.pages.sent-tech.ca` | `pages-sent-tech.ca`, `{uuid}.pages-sent-tech.ca` | `pages-sent-tech.ca` |

Keep the existing entries first. In `sentropic-apps`, update the tier's hosts in `deploy/ci/apps-release/instances/pages-remote.mjs` and allow the `PAGES_PUBLIC_BASE` and `PAGES_REPORT_CONTACT` string options for `site`. Include `PAGES_REPORT_CONTACT` in the tier's `settings().values` and in the production check's renderer inputs. Use the address approved by the owner and monitored for reports. `render.mjs --values` replaces the example address and fails a live render if the address is missing, malformed, or a placeholder. Keep `PAGES_UPLOAD_ATTEMPTS_PER_HOUR` at `"120"` in the updated tier. When A12 lands, the deployment validator must also support the separate `options.protection` object.

## Platform

Activate the Cloudflare zone for `pages-sent-tech.ca`, delegate its assigned name servers, and scope the cert-manager Cloudflare DNS-01 token and the `letsencrypt-prod` solver to that zone. Point DNS-only records for the exact and wildcard names below to the platform ingress.

| Namespace | `pages-public-root` | `pages-public-content` | Certificate SANs |
|---|---|---|---|
| `sentropic-apps-remote-preprod` | Exact `preprod.pages-sent-tech.ca` | Wildcard `*.preprod.pages-sent-tech.ca` | `preprod.pages-sent-tech.ca`, `*.preprod.pages-sent-tech.ca` |
| `sentropic-apps-remote-prod` | Exact `pages-sent-tech.ca` | Wildcard `*.pages-sent-tech.ca` | `pages-sent-tech.ca`, `*.pages-sent-tech.ca` |

In each namespace, issue a certificate with both SANs into `pages-public-tls` and reference that Secret from both Traefik HTTPS `IngressRoute` resources. Each route matches all paths and preserves the original Host header. Send traffic directly to service `pages` on port `8081`, priority `1000`. Keep the existing `pages-site` and `pages-content` routes. List the two new routes in the deployment repository's checks for the active tier. Leave sign-in middleware and nginx out of these two routes.

## Release and rollback

1. Confirm the owner-approved reporting mailbox. Verify the preproduction DNS, TLS trust and routes before releasing the tier with Delivery 1 protections.
2. Use test accounts to verify the root's reporting link, GET and HEAD for a public page, the old-address redirect, the shared 404 for closed and unknown pages, cookie isolation and service worker refusal. Review about twenty real pages with the owner.
3. Once commit P of `PUBLIC.md` is live and a person monitors the mailbox, merge the production deployment change with A14 and release. Open a page, read it anonymously, report it, refuse it, then close it.
4. To stop production public content immediately, remove `pages-public-content`. For a rollback release, remove `PAGES_PUBLIC_BASE`, `PAGES_REPORT_CONTACT` and the new host pair from the instance configuration and matching deployment checks. Keep the site and reader hosts. Remove the public routes after rollback.
