# DRAFT — Pages platform request (PS-H6 / PS-K9)

Staged for the k8s conductor to review and carry into `poc-k8s:requests/`.
The deploy workflow produces a digest-pinned dry-run bundle and receipt.
The k8s conductor owns platform provisioning and application of reviewed
manifests. Production promotion, DNS cutover, IdP registration and live edits
require the owner's direct confirmation in the stp-apps session.

| Tier | Target namespace | Site | Artifact page | Raw artifact, release or draft |
| --- | --- | --- | --- | --- |
| Preprod | `sentropic-apps-pages-preprod` | `preprod.pages.sent-tech.ca` | `*.preprod.pages.sent-tech.ca` | `*.preprod.artefacts.sent-tech.ca` |
| Prod | `sentropic-apps-pages-prod` | `pages.sent-tech.ca` | `*.pages.sent-tech.ca` | `*.artefacts.sent-tech.ca` |

## DNS and TLS

Confirm the tier's load balancer, zone ownership and current authoritative DNS
before cutover. The address targets and TXT contents come from the conductor.
The raw apexes are reserved suffixes. Reject A, AAAA and CNAME at both raw
apexes, including aliases that synthesize address answers. Preserve the two
persistent PSL TXT records. The following is the staged DNS record plan.

```yaml
- { name: preprod.pages.sent-tech.ca, type: A }
- { name: '*.preprod.pages.sent-tech.ca', type: A }
- { name: '*.preprod.artefacts.sent-tech.ca', type: A }
- { name: _psl.preprod.artefacts.sent-tech.ca, type: TXT }
- { name: pages.sent-tech.ca, type: A }
- { name: '*.pages.sent-tech.ca', type: A }
- { name: '*.artefacts.sent-tech.ca', type: A }
- { name: _psl.artefacts.sent-tech.ca, type: TXT }
```

Use cert-manager DNS-01 with a tier-scoped solver identity. Check
`letsencrypt-staging` issuance in preprod, including wildcard issuance below
both proposed private suffixes as applicable. Then witness Ready certificates
from `letsencrypt-prod` with browser-trusted chains and the expected SNI/SANs.
Supply the three Secret references in each tier's namespace.

| Secret reference | Consumer |
| --- | --- |
| `pages-site-tls` | Exact site router |
| `pages-artifact-page-tls` | UUID Pages router |
| `pages-raw-artifact-tls` | UUID artefacts router |
| `pages-oidc` | Site API's `pages` client registration |
| `pages-session` | Site and artifact-page session handling in the API |
| `pages-reader-grant-key` | Ed25519 reader grant binding in the content service and API, with signing and verification material scoped to each consumer |

The OIDC registration and API credential bindings are platform inputs. Confirm
the issuer, the exact tier callback at `https://<site>/auth/callback`, and the
final workload references with the API owner. The staged shell serves public
shell assets and holds no session or reader credentials. Record Secret
reference names and versions in the platform receipt.

## Service bindings and verification

- Confirm Traefik v3 CRDs on `websecure`. Bind tier-local ClusterIP Services
  `pages-api:8080` and `pages-content:8080` to the tier's API and dedicated raw
  content workloads. Confirm these bindings, ports, the content image digest,
  the raw base domain and reader configuration with their owners. The staged
  `pages-shell:8080` Service uses the existing Pages Dockerfile build. Confirm
  quota fit for the shell's 50m CPU and 64Mi memory requests plus the content
  workload's separate budget. Step-2 static drafts reuse that content workload.
- Replay the three-family routing matrix after binding Services and TLS.
  Include exact site and wildcard hosts, UUID and non-UUID labels,
  reserved-path 404s, and the raw relay reaching the API with the original
  Host header. Confirm the API allow-list paths and application feature gates
  with PS-D1 and PS-P1/PS-P2 before opening their surfaces. Verify the shell and
  content hosts issue the specified CSP, including the content response's
  single owning artifact-page origin.
- Use a synthetic `code` on a valid artifact page's `/_session/accept` and
  verify its absence from edge logs and traces. Check adjacent ingress,
  proxy and upstream logging for query strings and redirect headers from
  the handoff, including `/_session/mint` responses. If PS-D1 selects the T1
  reader transport, verify path-token redaction before opening those routes.
- With a qualified trunk backend, connect to the exact site's `/trunk/v1`
  using WebSocket over TLS and offer `permessage-deflate`. Require status 101
  without negotiated compression and send at least 32,772 bytes in one
  binary frame. Verify a byte-for-byte receipt and the return direction.
  Check that CLI/node requests carrying Cookie or Origin receive 400 from
  the API. Verify the same path returns 404 on both wildcard host families.
- Record the preprod DNS, certificate, capacity, routing, redaction and trunk
  witnesses with the deployment receipt. The manifest suite checks the staged
  routing and pass-through configuration before the platform smoke tests.
