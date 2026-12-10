# Pages v0 platform request

The k8s conductor provisions and applies the reviewed bundle. The
`sentropic-apps` deploy workflow renders manifests and records a receipt.

| Tier | Existing namespace | Deployment, Service and site Ingress | Site | Raw wildcard | Site TLS | Raw TLS |
| --- | --- | --- | --- | --- | --- | --- |
| Preprod | `sentropic-preprod` | New `pages` | `preprod.pages.sent-tech.ca` | `*.preprod.pages.sent-tech.ca` | `pages-preprod-site-tls` | `pages-preprod-content-tls` |
| Prod | `sentropic` | Reuse `pages-static` | `pages.sent-tech.ca` | `*.pages.sent-tech.ca` | `pages-static-tls` | `pages-content-tls` |

## Workload and routing

- Replace nginx in `sentropic/pages-static` in place. Preserve the Deployment
  selector, pod labels and Service selector `app.kubernetes.io/name: pages-static`.
  Switch to `Recreate`. Keep Service port 80 and set targetPort 8080. Keep the
  production site Ingress on Traefik `websecure` with TLS, path `/` (Prefix),
  backend `pages-static:80`, and the existing issuer and TLS Secret.
- Preprod routes site and raw requests through `pages:8080`. Each tier has one
  pod with no volumes, requests of 25m CPU and 64Mi memory, and limits of 200m
  and 192Mi. Check the production quota at cutover. The probes send the tier's
  site Host to `/healthz` and `/readyz`.
- Point each content wildcard DNS record and the preprod site at the
  corresponding tier's Traefik load balancer. Keep the production site
  record. Use the existing Cloudflare DNS-01 solver on `letsencrypt-prod`
  for both explicit wildcard Certificates. Verify Ready status, wildcard
  SANs and browser-trusted TLS.
- Keep `allowCrossNamespace=false`. The raw IngressRoute binds its Service and
  `pages-content-permissions` Middleware in its own namespace and forwards the
  original Host. The content route uses `websecure` and matches a single
  UUID-shaped label directly under the site host. Allow TCP 8080 from
  the `traefik` namespace. Verify that edge and app logs redact OIDC `code`,
  `state`, `Cookie` and `Set-Cookie`.

## Storage and Secrets

Provision a private OVH S3 bucket and four IAM identities, one writer and one
reader per tier. Scope each writer to GET, HEAD, PUT and DELETE under its
`preprod/` or `prod/` prefix, with `ListBucket` conditioned on `s3:prefix` for
`ListObjectsV2`. Each reader gets only `GetObject` on
`<prefix>/pages/*/releases/*/files/*`. Confirm OIDC and S3 reachability from both
namespaces.

| Secret in each tier | Keys |
| --- | --- |
| `pages-session` | `SESSION_ENCRYPTION_KEY`, `READER_TICKET_HMAC_KEY` (independent 32-byte keys per tier) |
| `pages-s3-writer` | `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_WRITER_ACCESS_KEY`, `S3_WRITER_SECRET_KEY` |
| `pages-s3-reader` | `S3_READER_ACCESS_KEY`, `S3_READER_SECRET_KEY` |
| `pages-admin` | `ADMIN_EMAILS` (verified account addresses, comma-separated) |

The tier ConfigMap supplies `PUBLIC_URL`, `PAGES_RAW_BASE`, `OIDC_ISSUER`,
`S3_PREFIX`, `OIDC_CLIENT_ID=pages` and `SESSION_TTL_HOURS=168`.
`PAGES_RAW_BASE` is the hostname in `PUBLIC_URL`. The shell's `frame-src`
permits the page's exact UUID origin, and the content's `frame-ancestors`
permits the tier's exact site origin. Pages session and reader cookies use
the `__Host-` prefix and stay scoped to the host that sets them.

## Identity request

After owner GO, the sentropic conductor registers the public `pages` client
on `https://auth.sent-tech.ca` using [the production example](../oauth-client.env.example).
Use authorization code with PKCE S256, token authentication `none`, scopes
`openid profile email` and `require_tenant=false`. Register exactly
`https://pages.sent-tech.ca/auth/oauth/callback` and
`https://pages.sent-tech.ca/auth/logout/done`.

For preprod, add `pages.sent-tech.ca` to the prod-to-preprod identity sync job's preprod host map
and `pages` to `ALLOWED_CLIENTS`. The job creates the public client on
`https://preprod.auth.sent-tech.ca` with
`https://preprod.pages.sent-tech.ca/auth/oauth/callback` and
`https://preprod.pages.sent-tech.ca/auth/logout/done`.

## Rollout gates

1. Merge Wave 0 and completed v0 to `main` via owner-approved PRs. Dispatch
   `deploy.yml` on `main` with `app=pages`, `env=preprod` and the CI-tested
   image digest for the merged commit. Verify `rendered: true`, the image
   and source commit in `receipt.json`. Hand that receipt, `manifests.yaml`
   and this request to k8s. k8s applies after provisioning and identity sync.
2. Record the five preprod smoke results with the run ID. Verify SSO with
   an active sentropic session, HTML and ZIP publishing and validation,
   consent and raw grant handling on mobile, literal comments and owner
   authorization, and admin takedown plus logout. Follow the
   [full smoke checklist](../../../../PLAN-pages-v0.md#rollout-gates).
3. Require a green preprod receipt, deployment of the owner's mitigation
   for `Domain=sent-tech.ca` cookie tossing, and direct owner GO. Dispatch
   prod with the same digest and source commit plus `preprod_run_id`.
   After owner approval in the `pages-prod` GitHub Environment, hand the
   reviewed bundle to k8s for in-place replacement.
