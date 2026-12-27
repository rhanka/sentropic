# Joint Remote and Pages release

The joint overlays render one installation with Deployments `remote` and `pages`.
Both use the same image digest. Each has one replica, `Recreate`, its own Service
and readiness, a separate network namespace, and its own credentials. Combined
limits are 1500m CPU and 1280Mi. Pages can reach its database, DNS, OIDC and object
storage under its existing egress rules. Direct traffic between the pods is
blocked. Traefik can reach Remote on 8080 and Pages on 8081. Public routes remain
reachable through Traefik, and the health ports are local to each pod for checks.

## Before the roll

Use Bash from the sentropic checkout and the operator setup in [MOVE.md](https://github.com/rhanka/sentropic-apps/blob/main/apps/pages/deploy/MOVE.md).
Start with Pages serving from the new namespace and the old Pages Deployment
scaled to zero. Leave the old home intact. Line C requires a separate owner
decision. Its `new_in_use`, `check_home` and `public_mode` proofs still apply.
Add the Pages `/functions` check on 9092 and verify that the old Deployment is
at zero with no pods. After the joint roll, keep it stopped and skip line W.

Use these steps for the first roll, renewals and Remote activation updates.
`joint-prod` is for rendering and qualification until the owner opens Remote
in production and the tier has sufficient quota.

Create a private release directory (mode 0700) per attempt. The examples use
`$HOME/remote-preprod-joint`. Set `JOINT_RELEASE_DIR` to its absolute path if
using another directory. Keep the directory and the bundle directories printed
by Make with the release receipt. Save these trusted Bash files inside it:

- `move.sh` contains MOVE's preprod setup block with the two checkout paths.
  Set `WORK=$(mktemp -d "$JOINT_STATE/move.XXXXXXXX")` in the saved block.
- `release.env` sets `IMAGE_JOINT` to the qualified receipt's digest and
  `LIVE_PAGES_IMAGE` to the full current image reference. Set
  `LIVE_PAGES_REVISION=label` to use the image's source revision, or give the
  expected short or full commit to verify it explicitly.
- `activation.env` sets `REMOTE_OWNER_USER_ID` and `REMOTE_PINNED_NODE_ID`
  from the activation receipt, with optional `REMOTE_V1_EXPIRES_AT`.

For the recorded 27 December standalone Pages image use
`ghcr.io/rhanka/sentropic-apps-pages@sha256:84b4849dc48eb9e5f1313dff7e3bff0bd9796708038c72bc6846deca64933d25`
and `21fef8969c`. This exact unlabeled digest is mapped to its CI source.
Every other digest needs a unanimous live source label. Both MOVE line 2
(Pages alone on 9091) and this release (Pages on 9092) use a joint image and
set `JOINT_FUNCTIONS=pages`. The candidate must have a unanimous
`ca.sent-tech.pages.live-source` image config label with a full sentropic-apps
commit. Git must resolve both commits and prove the candidate contains the
live revision.

```bash
source packages/remote/deploy/k8s/joint/release.sh
setup_joint "${JOINT_RELEASE_DIR:-$HOME/remote-preprod-joint}" forward || exit 1
kubectl -n "$NEW_NS" get deployment remote pages -o jsonpath='{range .items[*]}{.metadata.name} {.spec.selector.matchLabels} {.spec.template.spec.containers[0].image} [{.spec.template.spec.containers[0].env[?(@.name=="JOINT_FUNCTIONS")].value}]{"\n"}{end}'
kubectl -n "$NEW_NS" get resourcequota,limitrange
kubectl -n "$NEW_NS" get networkpolicy -o yaml
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
```

Check these before proceeding.

- Each live Deployment selector is exactly `app.kubernetes.io/name` with its
  own name. The first roll updates both in place.
- Preprod quota is at least 4 CPU, 3Gi limits memory, 1280Mi requests memory
  and seven pods (K1, item 7). The LimitRange must allow Pages limit-to-request
  ratios of 20 for CPU and 7 for memory.
- `pages-db` has `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID` and
  `PAGES_V0_IMPORT_DIGEST`. PostgreSQL admits Remote and the current Pages
  installation can reach it. The joint bundle adds `joint-pages-to-postgres`
  on 5432. Check other NetworkPolicies selecting either application pod.
- On the first roll `Service/pages` uses named target `pages` and the live
  `pages-traefik-ingress` allows both 8080 and 8081 from Traefik.

## Roll and check

```bash
prepare_joint_release
```

Check the server dry-run YAML for one replica, `Recreate`, one container per
Deployment, both images pinned to the receipt, and the intended probes and
credential references. The inspection marks live explicit env names absent
from the render. Client-side apply can preserve these imperative overrides.
Confirm the intended fallback before removing an override, then wait for the
affected Deployment and rerun preparation. The inspection shows references
and conceals existing literal values.

Preparation saves the working plain Remote and Pages image pair once at
`$HOME/remote-preprod-before-joint.images`, or the prior shared joint image at
`previous-joint.image` in the release directory for a renewal. Keep the first
pair for standalone recovery. If it is missing at renewal, recover it from
the first roll's handoff. Use a new release directory for each renewal.

Pause standalone releases to this namespace, run outside the backup window
and confirm no Pages copy is running. The joint release takes over
`Deployment/pages`, `Service/pages`, `ConfigMap/pages-v0` (including its
hash), `pages-egress` and `pages-traefik-ingress`. The platform retains
`pages-site`, `pages-content`, their TLS Secrets and
`pages-content-permissions`. The existing Pages Secrets remain inputs.
Kubernetes garbage-collects the old ReplicaSet as normal.

```bash
apply_joint_release
```

This repeats the source and env checks, applies and waits for the migration,
then checks the source again. The first rollout apply preserves the existing
Pages ingress during `Recreate`. Tightening to 8081 requires rollout success,
exactly one ready Pages pod on the candidate image, and a serving Pages
function. If any of those checks fail, the ingress stays as it was. Keep
standalone releases paused and use the saved-image recovery below if the roll
cannot finish. On an expiry-only renewal with the same digest, only Remote
rolls.

```bash
check_joint_release
```

Expect each function alone, `serving` without restarts, and every home check
`yes`. An owner must unlock Remote if it reports `locked`. Public Remote
returns 302 to `https://preprod.remote.sent-tech.ca/auth/login` and public Pages
returns 401. If Pages stalls, inspect
`kubectl -n "$NEW_NS" describe pod -l app.kubernetes.io/name=pages` and
`kubectl -n "$NEW_NS" logs deployment/pages --tail=100`. Correct any missing
keys and restart only Pages if its environment must be reloaded. Use
`remote_public` to check Remote's public address independently. Sample Pages
RSS and restarts during preprod uploads with
`kubectl -n "$NEW_NS" top pod -l app.kubernetes.io/name=pages --containers`.

Remote's 384Mi container limit with a 256 MB worker heap is unmeasured. Under
representative preprod peak Remote traffic, record the container cgroup's
`memory.peak` and `memory.events` alongside supervisor memory cuts and pod
restart/termination reasons. Qualify the settings only if the observed peak
leaves headroom below 384Mi with no OOM kills or memory-related restarts or
supervisor cuts under that load. Otherwise revisit the budget before promotion.

## Rehearsal: Pages stopped on purpose, Remote still answers

Use a preprod maintenance window and keep the undo command ready. Wait until
there are no Pages pods, then check that the Pages public address is unavailable
and Remote still returns the same 302. Run the undo even if a check fails.

```bash
kubectl -n "$NEW_NS" scale deployment/pages --replicas=0 &&
  kubectl -n "$NEW_NS" wait --for=delete pod -l app.kubernetes.io/name=pages --timeout=180s
kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages
public_mode
remote_public
```

Undo the stop, then repeat the checks.

```bash
kubectl -n "$NEW_NS" scale deployment/pages --replicas=1 &&
  kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s
check_function pages 9092
check_home "$NEW_NS" pages on remote
public_mode
remote_public
```

## Way back

Keep the current database, files and routes and leave the old namespace's
Pages stopped. Resolve a failed migration before any rollout. Save fresh
activation values in `rollback-activation.env` in the failed release's
private directory. Use the commands below from a fresh Bash, with the same
`JOINT_RELEASE_DIR` if it was set. The setup reloads MOVE and the activation
without needing variables from the forward terminal.

```bash
source packages/remote/deploy/k8s/joint/release.sh
setup_joint "${JOINT_RELEASE_DIR:-$HOME/remote-preprod-joint}" rollback || exit 1
```

### Previous joint release

After a failed renewal, use its saved shared image. The helper renders a
fresh activation, inspects the env, and uses the same Pages rollout and
ingress sequence. It leaves the migration and the saved forward bundle in
place. Use only the saved image for rollback.

```bash
restore_joint_release && check_joint_release
```

### Standalone releases

After a first roll, partial apply, or renewal, use the first roll's saved
image pair. Restore Pages independently, then Remote. MOVE's `start_pages`
waits for the existing Pages pod to disappear before applying the saved
image with its corresponding overlay and ingress. This also covers Pages
that was using the MOVE line 2 image. The Remote rollback verifies the saved
image's command before rendering the plain tier.

```bash
restore_previous_pages
```

```bash
restore_plain_remote
```

Return ownership of the five Pages objects once both checks pass. Keep
`joint-pages-to-postgres` until the platform's `postgres-ingress` independently
admits the restored Pages pod on TCP 5432. The helper proves a same-namespace
selector and port. If the proof fails, keep the policy until the platform
owner supplies matching evidence. If checks fail after removal, the helper
reapplies the policy from the saved forward bundle.

```bash
retire_joint_postgres_policy
```
