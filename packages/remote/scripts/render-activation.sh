#!/bin/sh
# render-activation.sh <tier> <values file> <output file>
# Renders one activation of a tier: its overlay plus the values the platform
# receipt issues for this deployment (deploy/README.md, "Configuration issued at
# activation"). Reissuing any of them renames the ConfigMap and the reference of
# the Deployment together. Nothing is applied here.
set -eu

tier=$1
values=$2
output=$3
overlay=$(cd "$(dirname "$0")/.." && pwd -P)/deploy/k8s/overlays/$tier
issued='REMOTE_AUTH_ALLOWED_USER_IDS REMOTE_OWNER_USER_ID REMOTE_PINNED_NODE_ID REMOTE_UTC_ERROR_BOUND_MS'

refuse() { echo "render-activation: $1" >&2; exit 2; }
# joint-<tier> is the same tier with Pages in the pod: same namespace, same values.
case "$tier" in preprod|prod|joint-preprod|joint-prod) ;; *) refuse "unknown tier" ;; esac
[ -f "$overlay/kustomization.yaml" ] || refuse "unknown tier '$tier'"
[ -f "$values" ] || refuse "no values file '$values'"
# Every issued value is given and nothing else: a forgotten one would deploy the
# staged placeholder, another one would bypass the reviewed overlay. Only the end
# of the site may be left out: the site then has none.
# Reject bare keys that Kustomize would read from the process environment.
if LC_ALL=C grep -Ev '^(#.*|[A-Z0-9_]+=[^[:space:]]+)?$' "$values" >/dev/null; then
  refuse "invalid activation assignment"
fi
given=$(sed -n 's/^\([A-Z0-9_]*\)=..*$/\1/p' "$values" | LC_ALL=C sort | tr '\n' ' ')
[ "$given" = "$issued " ] || [ "$given" = "$issued REMOTE_V1_EXPIRES_AT " ] ||
  refuse "the values must be exactly: $issued, and REMOTE_V1_EXPIRES_AT for a site with an end (got: $given)"

if [ "${tier#joint-}" = preprod ]; then
  grep -qx 'REMOTE_UTC_ERROR_BOUND_MS=100' "$values" || refuse "preprod requires the approved 100 ms bound"
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$values" "$work/activation.env"
cat > "$work/kustomization.yaml" <<KUSTOMIZATION
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: sentropic-apps-remote-${tier#joint-}
resources:
  - $(realpath --relative-to="$(cd "$work" && pwd -P)" "$overlay")
configMapGenerator:
  - name: remote-config
    behavior: merge
    envs: [activation.env]
    # A merge drops the option of the overlay unless it is stated again.
    options:
      immutable: true
KUSTOMIZATION
mkdir -p "$(dirname "$output")"
${KUSTOMIZE:-kubectl kustomize} "$work" > "$output.partial"
mv "$output.partial" "$output"
echo "rendered the $tier activation to $output"
