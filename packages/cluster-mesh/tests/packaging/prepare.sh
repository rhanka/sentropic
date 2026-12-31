#!/bin/sh
# Prepare B3 packed-qualification fixtures in container scratch space.
# Invoked by packaging.mk inside the Node image (npm only); never on the host.
# REFRESH_LOCK=1 regenerates the frozen `selected` lockfile instead of `npm ci`.
# CLUSTER_MESH_PREPARE_ONLY=artifacts prepares only the artifacts-candidate consumers
# (selected, latest, artifacts-consumer); the packaging qualification keeps the default full run.
# CLUSTER_MESH_SIBLING_RECEIPTS=<receipts.json> (release train): same-PR sibling archives validated by
# scripts/ci loadSiblings (sha256, packed identity and guard, head sha CLUSTER_MESH_HEAD_SHA, no unlisted
# archive) replace the registry for exactly the name@version they carry; every other
# package (and every version without a receipt) comes from the registry. Each fixture records its
# sources in sources.txt.
set -eu
source_root=$(cd ../.. && pwd)
work="$1"
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" = activation ]; then
  mkdir -p "$work/tools" "$work/artifacts-consumer"
  npm view @sentropic/artifacts version
  node "$source_root/scripts/ci/locked-tools.mjs" --prefix "$work/tools" --no-audit --no-fund vitest@4.1.5 typescript@5.9.3 @types/node@22 >/dev/null
  (cd ../artifacts && npm pack --silent --pack-destination "$work" >/dev/null)
  printf '{"type":"module","private":true}\n' > "$work/artifacts-consumer/package.json"
  (cd "$work/artifacts-consumer" && node "$source_root/scripts/ci/locked-consumer.mjs" --no-audit --no-fund "$work"/sentropic-artifacts-*.tgz pg@8.22.0 @types/pg@8.20.0 >/dev/null)
  exit 0
fi
here="$(pwd)/tests/packaging"
fixtures="$here/fixtures"
# Workspace manifests keep new same-PR siblings selectable while refreshing the old lock.
train_version() {
  node -e 'const name = process.argv[1]; const { version } = require("../" + name + "/package.json");
    if (typeof version !== "string" || !version.trim()) throw new Error("Missing workspace version for " + name);
    process.stdout.write(version);' "$1"
}
MESH="$(train_version llm-mesh)"
GATEWAY="$(train_version llm-gateway)"
AHONO="$(train_version auth-hono)"
COMMENTS="$(train_version comments)"
MPLATFORM="$(train_version mcp-platform)"
ARTIFACTS="$(train_version artifacts)"
AUTH_UI="$(train_version auth-ui)"
EVENTS="$(train_version events)"
MCP_AUTH="$(train_version mcp-auth)"
OAUTH_VERIFY="$(train_version oauth-verify)"
rm -rf "$work"
mkdir -p "$work/tools" "$work/src"
CM_ARTIFACTS_COMPAT="$(node --input-type=module -e '
  import fs from "node:fs";
  import { satisfiesRange } from "./src/modules/semver.ts";
  const platform = JSON.parse(fs.readFileSync("../mcp-platform/package.json")).version;
  const range = JSON.parse(fs.readFileSync("../artifacts/package.json")).peerDependencies?.["@sentropic/mcp-platform"];
  process.stdout.write(satisfiesRange(platform, range) ? "1" : "0");
')"
export CM_ARTIFACTS_COMPAT
printf '{"compatible":%s}\n' "$([ "$CM_ARTIFACTS_COMPAT" = 1 ] && echo true || echo false)" > "$work/artifacts-compatibility.json"
quiet="--no-audit --no-fund --loglevel=error"
siblings="$work/siblings"

# Qualification tools, isolated from every fixture tree (semver: the pinned guard semver of loadSiblings).
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
node "$source_root/scripts/ci/locked-tools.mjs" --prefix "$work/tools" $quiet vitest@4.1.5 typescript@5.9.3 @types/node@22 esbuild@0.25.12 semver@7.7.2 >/dev/null
fi
if [ -n "${CLUSTER_MESH_SIBLING_RECEIPTS:-}" ]; then
  MANIFEST_GUARD_TOOL_DIR="$work/tools" node "$here/siblings.mjs" verify "$CLUSTER_MESH_SIBLING_RECEIPTS" "$siblings"
fi

# Release candidates are verified as a complete source/tool closure before any install.
if [ -n "${CLUSTER_MESH_CANDIDATES:-}" ]; then
  export CANDIDATE_NPM_VERSION="$(npm --version)"
  (cd ../..; MANIFEST_GUARD_TOOL_DIR="$work/tools" node scripts/ci/package-candidate.mjs verify "$CLUSTER_MESH_CANDIDATES" cluster-mesh)
fi
candidate_archive() {
  slug="$1"; destination="$2"
  if [ -n "${CLUSTER_MESH_CANDIDATES:-}" ]; then
    node --input-type=module -e '
      import fs from "node:fs"; import path from "node:path";
      const [dir, slug, destination] = process.argv.slice(1);
      const receipt = JSON.parse(fs.readFileSync(path.join(dir, "candidates.json"))).receipts.find(r => r.slug === slug);
      if (!receipt) throw new Error("Missing selected candidate " + slug);
      fs.copyFileSync(path.join(dir, receipt.file), path.join(destination, path.basename(receipt.file)));
    ' "$CLUSTER_MESH_CANDIDATES" "$slug" "$destination"
  else
    (cd "../$slug" && npm pack --silent --pack-destination "$destination" >/dev/null)
  fi
}

# Candidate tarball, packed exactly as published (files/exports/sideEffects). A verified receipt for
# cluster-mesh itself replaces it: the qualified bytes are then exactly the bytes that will be published.
candidate_archive cluster-mesh "$work"
tgz="$(ls "$work"/sentropic-cluster-mesh-*.tgz)"
candidate_version="$(node -p "require('./package.json').version")"
receipt="$(node "$here/siblings.mjs" candidate "$siblings" @sentropic/cluster-mesh "$candidate_version")"
if [ -n "$receipt" ]; then
  echo "[candidate] local pack sha256 $(sha256sum "$tgz" | cut -d' ' -f1); qualifying the receipt archive sha256 $(sha256sum "$receipt" | cut -d' ' -f1)"
  cp "$receipt" "$tgz"
fi

# Selected tuple: use its locally packed stable or development tarball when
# present; fetch a frozen published pin only when the selected file is absent.
frozen_pin="$(grep -o 'sentropic-cluster-mesh-[0-9][0-9A-Za-z.-]*\.tgz' tests/packaging/fixtures/selected/package.json | head -n 1)"
if [ ! -f "$work/$frozen_pin" ]; then
  frozen_version="${frozen_pin%.tgz}"; frozen_version="${frozen_version#sentropic-cluster-mesh-}"
  npm pack --silent --pack-destination "$work" "@sentropic/cluster-mesh@$frozen_version" >/dev/null
fi

# Artifacts is an unpublished candidate, also exercised by the dedicated consumer below.
# Reuse these exact bytes in every consumer that selects it, preferring a verified receipt.
candidate_archive artifacts "$work/src"
artifacts_tgz="$(ls "$work"/src/sentropic-artifacts-*.tgz)"
receipt="$(node "$here/siblings.mjs" candidate "$siblings" @sentropic/artifacts "$ARTIFACTS")"
if [ -n "$receipt" ]; then cp "$receipt" "$artifacts_tgz"; fi
echo "[artifacts candidate] sha256 $(sha256sum "$artifacts_tgz" | cut -d' ' -f1)"

# The embedded dependency must also resolve for bare and global consumers before publication.
candidate_archive mcp-platform "$work/src"
platform_tgz="$(ls "$work"/src/sentropic-mcp-platform-*.tgz)"
receipt="$(node "$here/siblings.mjs" candidate "$siblings" @sentropic/mcp-platform "$MPLATFORM")"
if [ -n "$receipt" ]; then cp "$receipt" "$platform_tgz"; fi

# Qualify the optional UI peer in both selected and latest consumers. A changed
# auth-ui package carries a guarded sibling receipt whose exact bytes must win.
candidate_archive auth-ui "$work/src"
auth_ui_tgz="$(ls "$work"/src/sentropic-auth-ui-*.tgz)"
receipt="$(node "$here/siblings.mjs" candidate "$siblings" @sentropic/auth-ui "$AUTH_UI")"
if [ -n "$receipt" ]; then cp "$receipt" "$auth_ui_tgz"; fi

# The candidate's @sentropic/contracts floor is a same-PR release, so no committed lock carries its
# metadata yet. Authorize the packed contracts archive for every fixture that installs the candidate,
# and prove which release the installed mesh resolves (tests/packaging/remote-consumer.spec.ts and
# tests/packaging/pages-consumer.spec.ts).
# Prefer a verified sibling receipt or candidate closure archive before requiring a local build.
receipt="$(node "$here/siblings.mjs" candidate "$siblings" @sentropic/contracts "$(train_version contracts)")"
if [ -n "${CLUSTER_MESH_CANDIDATES:-}" ] || [ -z "$receipt" ]; then
  if [ -z "${CLUSTER_MESH_CANDIDATES:-}" ] && [ -z "$receipt" ] && [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
    [ -f ../contracts/dist/index.js ] || { echo 'ERROR: pack the contracts release first (make pack-contracts): the candidate requires its same-PR @sentropic/contracts' >&2; exit 1; }
  fi
  candidate_archive contracts "$work"
  contracts_tgz="$(ls "$work"/sentropic-contracts-*.tgz)"
  if [ -n "$receipt" ]; then cp "$receipt" "$contracts_tgz"; fi
else
  contracts_tgz="$work/$(basename "$receipt")"
  cp "$receipt" "$contracts_tgz"
fi
echo "[contracts candidate] sha256 $(sha256sum "$contracts_tgz" | cut -d' ' -f1)"
contracts_spec="file:$contracts_tgz"

# Release-train specs for workspace packages that may be ahead of the registry
# (pre-publication gate, e.g. before their publish jobs run): pack each one exactly as
# published (dist built by the packaging.mk prerequisites), then resolve through the verified
# sibling mechanism with a registry-presence probe. A verified sibling receipt wins; otherwise
# the registry version when published, else the local tarball. A registry lookup failure that
# is not a definitive 404 fails the gate instead of silently substituting.
train_spec() {
  name="$1"; slug="$2"; version="$3"
  candidate_archive "$slug" "$work/src"
  tgz="$(ls "$work"/src/sentropic-"$slug"-*.tgz)"
  published=0
  probe_err="$(mktemp)"
  for probe_attempt in 1 2 3; do
    if npm view --registry=https://registry.npmjs.org "$name@$version" version >/dev/null 2>"$probe_err"; then
      published=1
      break
    elif grep -q -E "E404|404 Not Found" "$probe_err"; then
      break
    elif [ "$probe_attempt" = 3 ]; then
      echo "registry lookup for $name@$version failed without a definitive 404:" >&2
      cat "$probe_err" >&2
      exit 1
    fi
    sleep 2
  done
  rm -f "$probe_err"
  node "$here/siblings.mjs" train-spec "$siblings" "$name" "$version" "$tgz" "$published"
}

mesh_spec="$(train_spec @sentropic/llm-mesh llm-mesh "$MESH")"
gateway_spec="$(train_spec @sentropic/llm-gateway llm-gateway "$GATEWAY")"
comments_pin="$(node --input-type=module -e '
  import fs from "node:fs";
  import { satisfiesRange } from "./src/modules/semver.ts";
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const name = "@sentropic/comments";
  const lock = read("./tests/packaging/fixtures/selected/package-lock.json").packages;
  const frozenMesh = lock["node_modules/@sentropic/cluster-mesh"];
  const currentMesh = read("./package.json");
  if (!satisfiesRange(process.argv[1], frozenMesh.peerDependencies[name]) ||
      !satisfiesRange(process.argv[1], currentMesh.peerDependencies[name])) {
    const pin = lock[""].dependencies[name];
    if (!satisfiesRange(pin, frozenMesh.peerDependencies[name]) ||
        !satisfiesRange(pin, currentMesh.peerDependencies[name])) throw new Error("Incompatible selected comments pin");
    const index = process.argv[2] + "/index.json";
    if (fs.existsSync(index)) {
      fs.writeFileSync(index, JSON.stringify(read(index).filter(sibling => sibling.name !== name)));
    }
    process.stdout.write(pin);
  }
' "$COMMENTS" "$siblings")"
if [ -n "$comments_pin" ]; then
  comments_spec="$comments_pin"
else
  comments_spec="$(train_spec @sentropic/comments comments "$COMMENTS")"
fi
echo "[train] mesh=$mesh_spec gateway=$gateway_spec comments=$comments_spec"
# src NAME VERSION: a verified sibling archive (`file:`) for exactly NAME@VERSION, else the registry version.
src() {
  node "$here/siblings.mjs" spec "$siblings" "$1" "$2"
}

oauth_verify_spec="$(src @sentropic/oauth-verify "$OAUTH_VERIFY")"
export CM_OAUTH_VERIFY_SPEC="$oauth_verify_spec"
selected_oauth_verify=""
case "$oauth_verify_spec" in file:*) selected_oauth_verify="@sentropic/oauth-verify=$oauth_verify_spec" ;; esac
events_spec="$(src @sentropic/events "$EVENTS")"
selected_events=""
case "$events_spec" in file:*) selected_events="@sentropic/events=$events_spec" ;; esac
export CM_EVENTS_SPEC="$events_spec"
export CM_CONTRACTS_SPEC="$contracts_spec"
# Archive manifests authorize transitive workspace/sibling candidates for every frozen install.
node --input-type=module -e '
  import fs from "node:fs";
  const overrides = { "@sentropic/mcp-platform": "file:" + process.argv[2] };
  if (process.argv[3].startsWith("file:")) overrides["@sentropic/oauth-verify"] = process.argv[3];
  if (process.env.CM_EVENTS_SPEC.startsWith("file:")) overrides["@sentropic/events"] = process.env.CM_EVENTS_SPEC;
  if (process.env.CM_CONTRACTS_SPEC.startsWith("file:")) overrides["@sentropic/contracts"] = process.env.CM_CONTRACTS_SPEC;
  for (const dir of [process.argv[1], process.argv[1] + "/src"]) {
    fs.writeFileSync(dir + "/package.json", JSON.stringify({ private: true, overrides }));
  }
' "$work" "$platform_tgz" "$oauth_verify_spec"

# consumer DIR NAME=SPEC...: write DIR/package.json; every `file:` sibling spec is repeated as an override
# (npm requires the identical spec for a direct dependency), so nested edges resolve to the same archive.
consumer() {
  dir="$1"
  shift
  mkdir -p "$dir"
  node -e 'const fs = require("fs"); const [dir, platformArchive, ...pairs] = process.argv.slice(1);
    const path = dir + "/package.json";
    const pkg = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : { private: true, type: "module" };
    pkg.name = pkg.name ?? "fixture-" + dir.split("/").pop();
    pkg.dependencies = { ...pkg.dependencies };
    for (const pair of pairs) { const at = pair.indexOf("="); pkg.dependencies[pair.slice(0, at)] = pair.slice(at + 1); }
    if (process.env.CM_ARTIFACTS_COMPAT !== "1") delete pkg.dependencies["@sentropic/artifacts"];
    const platform = "@sentropic/mcp-platform", platformSpec = "file:" + platformArchive;
    if (pkg.dependencies[platform]) pkg.dependencies[platform] = platformSpec;
    const overrides = { ...pkg.overrides, ...Object.fromEntries(Object.entries(pkg.dependencies)
      .filter(([name, spec]) => name !== "@sentropic/cluster-mesh" && spec.startsWith("file:/"))),
      [platform]: platformSpec };
    if ((process.env.CM_OAUTH_VERIFY_SPEC ?? "").startsWith("file:")) {
      overrides["@sentropic/oauth-verify"] = process.env.CM_OAUTH_VERIFY_SPEC;
    }
    if (process.env.CM_EVENTS_SPEC.startsWith("file:")) {
      overrides["@sentropic/events"] = process.env.CM_EVENTS_SPEC;
    }
    if (process.env.CM_CONTRACTS_SPEC.startsWith("file:")) {
      overrides["@sentropic/contracts"] = process.env.CM_CONTRACTS_SPEC;
    }
    if (Object.keys(overrides).length) pkg.overrides = overrides; else delete pkg.overrides;
    fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");' "$dir" "$platform_tgz" "$@"
}

# sources DIR: record where each train package of DIR/package.json comes from.
sources() {
  node -e 'const fs = require("fs"); const dir = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(dir + "/package.json", "utf8"));
    const lines = Object.entries(pkg.dependencies ?? {}).filter(([name]) => /^@sentropic\/llm-(mesh|gateway)$/u.test(name))
      .map(([name, spec]) => name + " " + (spec.startsWith("file:") ? "sibling " + spec.slice(5) : "registry " + spec));
    fs.writeFileSync(dir + "/sources.txt", lines.join("\n") + "\n");' "$1"
}

fixture() {
  dir="$work/$1"
  mkdir -p "$dir"
  printf '{ "name": "fixture-%s", "private": true, "type": "module" }\n' "$1" > "$dir/package.json"
}

tuple() {
  node -e 'const fs = require("node:fs"); const dir = process.argv[1];
    const names = ["@sentropic/cluster-mesh", "@sentropic/llm-mesh", "@sentropic/llm-gateway", "@sentropic/mcp-auth",
      "@sentropic/oauth-verify", "@sentropic/auth-hono", "@sentropic/mcp-platform", "@sentropic/artifacts", "jose", "hono"];
    const lines = names.map((name) => {
      let version = "absent";
      try { version = JSON.parse(fs.readFileSync(dir + "/node_modules/" + name + "/package.json", "utf8")).version; } catch {}
      return name + "@" + version;
    });
    fs.writeFileSync(dir + "/tuple.txt", lines.join("\n") + "\n");' "$work/$1"
  echo "[$1]"; cat "$work/$1/tuple.txt"
  [ ! -f "$work/$1/sources.txt" ] || cat "$work/$1/sources.txt"
}

# Stage a committed fixture package (substituting the candidate and train specs) and pack it.
stage() {
  dst="$work/src/$1"
  mkdir -p "$dst"
  cp -R "$fixtures/$1/." "$dst/"
  if [ -f "$dst/package.json.in" ]; then
    sed -e "s#__CANDIDATE__#$tgz#g" -e "s#__CONTRACTS__#$contracts_spec#g" -e "s#__LLM_MESH__#$mesh_spec#g" \
      -e "s#__LLM_GATEWAY__#$gateway_spec#g" "$dst/package.json.in" > "$dst/package.json"
    rm "$dst/package.json.in"
    consumer "$dst"
    sources "$dst"
  fi
  (cd "$dst" && npm pack --silent --pack-destination "$work/src" >/dev/null)
}

# Bare consumer: the candidate only; optional peers stay absent.
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
fixture bare
(cd "$work/bare" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet "$tgz" "$contracts_tgz" >/dev/null)

# Isolated candidate consumer: the packed candidate plus the packed contracts release, nothing else.
# Proves the contracts release the installed mesh resolves, the public compose/remote and hono seam
# subpaths and their runtime exports (remote-consumer.spec.ts).
consumer "$work/remote-consumer" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec"
(cd "$work/remote-consumer" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
tuple remote-consumer
# Proves the contracts release the installed mesh resolves, the public compose/pages subpath and its
# runtime export (pages-consumer.spec.ts).
consumer "$work/pages-consumer" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec"
(cd "$work/pages-consumer" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
tuple pages-consumer
fi

# Selected consumer: start from E8's committed lock, substituting the local artifacts candidate.
# Candidate/sibling installs are provisional (`npm install`); the committed lock is not rewritten.
# Train siblings retain committed registry URL/sha512 checks; artifacts verifies its installed candidate bytes.
# The fixture pins the registry version of the candidate's same-PR contracts floor, so the packed
# archive (a verified sibling receipt when CI exports one) is substituted here, exactly like a sibling.
mkdir -p "$work/selected"
cp "$fixtures/selected/package.json" "$work/selected/"
cp "$fixtures/selected/package-lock.json" "$work/selected/committed-lock.json"
cp "$fixtures/selected/package-lock.json" "$work/selected/package-lock.json"
artifacts_spec="file:$artifacts_tgz"
auth_ui_spec="file:$auth_ui_tgz"
# Lock refresh retains the registry/verified-sibling contract of check-lock-integrity.mjs.
if [ "${REFRESH_LOCK:-}" = 1 ]; then
  artifacts_spec="$(src @sentropic/artifacts "$ARTIFACTS")"
  auth_ui_spec="$(src @sentropic/auth-ui "$AUTH_UI")"
fi
consumer "$work/selected" "@sentropic/llm-mesh=$mesh_spec" \
  "@sentropic/llm-gateway=$gateway_spec" \
  "@sentropic/contracts=$contracts_spec" \
  "@sentropic/auth-hono=$(src @sentropic/auth-hono "$AHONO")" \
  "@sentropic/auth-ui=$auth_ui_spec" \
  "@sentropic/comments=$comments_spec" \
  "@sentropic/mcp-auth=$(src @sentropic/mcp-auth "$MCP_AUTH")" \
  $selected_events \
  $selected_oauth_verify \
  "@sentropic/mcp-platform=$(src @sentropic/mcp-platform "$MPLATFORM")" \
  "@sentropic/artifacts=$artifacts_spec"
sources "$work/selected"
if grep -q ' sibling ' "$work/selected/sources.txt" || [ "$artifacts_spec" = "file:$artifacts_tgz" ]; then
  (cd "$work/selected" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
elif [ "${REFRESH_LOCK:-}" = 1 ]; then
  (cd "$work/selected" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
else
  (cd "$work/selected" && npm ci $quiet >/dev/null)
fi
if [ "${REFRESH_LOCK:-}" = 1 ]; then
  # The candidate's integrity changes with every build; the public tuple stays pinned.
  node "$here/check-lock-integrity.mjs" refresh "$work/selected/package-lock.json" "$fixtures/selected/package-lock.json" \
    "$fixtures/selected/package.json" "$siblings"
  cp "$fixtures/selected/package-lock.json" "$work/selected/committed-lock.json"
elif [ -f "$siblings/index.json" ]; then
  node "$here/check-lock-integrity.mjs" siblings "$work/selected/committed-lock.json" "$siblings" "$work/selected/package-lock.json"
fi
tuple selected

# Session mode: the public auth-hono tarball at llm-gateway's declared peer range.
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
consumer "$work/selected-session" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec" \
  "@sentropic/llm-mesh=$mesh_spec" "@sentropic/llm-gateway=$gateway_spec" "@sentropic/auth-hono=0.15.0" "hono=4.13.17"
sources "$work/selected-session"
(cd "$work/selected-session" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
tuple selected-session
fi

# MCP consumer: only mesh and its contracts release are declared; platform and SDK resolve transitively.
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
consumer "$work/mcp-consumer" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec"
(cd "$work/mcp-consumer" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
tuple mcp-consumer
fi

# Web-pages consumer: the MCP consumer tuple plus the locally-packed artifacts sibling
# (dist built by the packaging.mk prerequisite). The leaf must
# load only when selected; the installed artifacts version must satisfy the declared range.
if [ "$CM_ARTIFACTS_COMPAT" = 1 ]; then
  consumer "$work/artifacts-consumer" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec" \
    "@sentropic/artifacts=file:$artifacts_tgz"
  sources "$work/artifacts-consumer"
  (cd "$work/artifacts-consumer" && node "$source_root/scripts/ci/locked-consumer.mjs" $quiet >/dev/null)
  tuple artifacts-consumer
else
  echo '[artifacts] optional tuple refused: declared platform peer excludes candidate'
fi

# installed DIR: installed versions of the candidate and both train packages in DIR.
installed() {
  for name in @sentropic/cluster-mesh @sentropic/llm-mesh @sentropic/llm-gateway; do
    printf '%s@%s ' "$name" "$(node -p "require('$1/node_modules/$name/package.json').version" 2>/dev/null || echo absent)"
  done | sed 's/ *$//'
}
# attempt DIR LABEL NPM-ARGS...: one npm install with warnings kept; appends LABEL-exit, LABEL-eresolve (an
# ERESOLVE line on stderr, full stderr in npm-LABEL.stderr) and LABEL-installed to DIR/npm-install-detail.
attempt() {
  dir="$1"
  label="$2"
  shift 2
  if (cd "$dir" && node "$source_root/scripts/ci/locked-consumer.mjs" --no-audit --no-fund --loglevel=warn "$@" >/dev/null 2>"$dir/npm-$label.stderr"); then code=0; else code=$?; fi
  if grep -q ERESOLVE "$dir/npm-$label.stderr"; then eresolve=yes; else eresolve=no; fi
  printf '%s-exit=%s\n%s-eresolve=%s\n%s-installed=%s\n' "$label" "$code" "$label" "$eresolve" "$label" "$(installed "$dir")" \
    >> "$dir/npm-install-detail"
}
# Latest within every declared peer range (both auth modes), resolved by npm at run time; a train package
# with a sibling archive is the candidate of its range.
fixture latest
node -e 'const fs = require("fs"); const cm = JSON.parse(fs.readFileSync(process.argv[1] + "/package.json", "utf8"));
  const dir = process.argv[2]; const pkg = JSON.parse(fs.readFileSync(dir + "/package.json", "utf8"));
  pkg.dependencies = { "@sentropic/cluster-mesh": "file:" + process.argv[3], ...cm.peerDependencies, hono: cm.dependencies.hono };
  // TEMPORARY (BRP5-EX2, GHSA-wp8c-jm64-5g84): engram 0.38.0 pins parse5 7.3.0, no longer served by the frozen registry.
  // Remove once engram publishes a release on parse5 >= 8.1.1; real consumers still resolve 7.3.0 until then.
  pkg.overrides = { "@sentropic/engram": { parse5: "8.1.1" } };
  fs.writeFileSync(dir + "/package.json", JSON.stringify(pkg, null, 2));' "$(pwd)" "$work/latest" "$tgz"
latest_overrides=""
for sib in llm-mesh llm-gateway auth-hono comments mcp-platform mcp-auth oauth-verify contracts events artifacts; do
  sib_ver="$(train_version "$sib")"
  case "$sib" in
    llm-mesh) sib_spec="$mesh_spec" ;;
    llm-gateway) sib_spec="$gateway_spec" ;;
    comments) sib_spec="$comments_spec" ;;
    contracts) sib_spec="$contracts_spec" ;;
    *) sib_spec="$(src @sentropic/"$sib" "$sib_ver")" ;;
  esac
  case "$sib_spec" in file:*) latest_overrides="$latest_overrides @sentropic/$sib=$sib_spec" ;; esac
done
consumer "$work/latest" $latest_overrides "@sentropic/artifacts=file:$artifacts_tgz" "@sentropic/auth-ui=file:$auth_ui_tgz"
sources "$work/latest"
: > "$work/latest/npm-install-detail"
attempt "$work/latest" plain
tuple latest

# Real global topology: runtime installed separately in the global prefix, then the consumer.
if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
stage separate-runtime
stage global-consumer
stage global-consumer-pinned
node "$source_root/scripts/ci/locked-consumer.mjs" -g --prefix "$work/global" $quiet "$work/src/fixture-separate-runtime-1.0.0.tgz" >/dev/null
node "$source_root/scripts/ci/locked-consumer.mjs" -g --prefix "$work/global" $quiet "$work/src/fixture-global-consumer-1.0.0.tgz" >/dev/null
node "$source_root/scripts/ci/locked-consumer.mjs" -g --prefix "$work/global-pinned" $quiet "$work/src/fixture-separate-runtime-1.0.0.tgz" >/dev/null
node "$source_root/scripts/ci/locked-consumer.mjs" -g --prefix "$work/global-pinned" $quiet "$work/src/fixture-global-consumer-pinned-1.0.0.tgz" >/dev/null
fi

old_installed="@sentropic/llm-mesh@0.21.2 @sentropic/llm-gateway@0.18.0"

if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
# Old tuple (llm-mesh 0.21.2, llm-gateway 0.18.0) from the registry, with the candidate's own
# contracts release beside it: npm must refuse the out-of-range optional peers. npm 11 either fails
# with ERESOLVE or exits 0 after dropping the conflicting root requests
# ("ERESOLVE overriding peer dependency"); both leave the old tuple uninstalled and count as refused.
# The skewed tree for the runtime refusal is built by --force, else by --legacy-peer-deps; which one works
# depends on npm and on the registry state (--force dropped the old pair before the train was published and
# builds it since), so the outcome is recorded here and only its invariants are asserted (skew-invariants.ts).
fixture old-tuple
: > "$work/old-tuple/npm-install-detail"
attempt "$work/old-tuple" plain "$tgz" "$contracts_tgz" $old_installed
case "$code $(installed "$work/old-tuple")" in
  "0 @sentropic/cluster-mesh@"*" $old_installed") echo accepted > "$work/old-tuple/npm-install-outcome"; skew=none ;;
  *) echo refused > "$work/old-tuple/npm-install-outcome"
    skew=force
    attempt "$work/old-tuple" force --force "$tgz" "$contracts_tgz" $old_installed
    case "$(installed "$work/old-tuple")" in
      *" $old_installed") ;;
      *) skew=legacy-peer-deps; attempt "$work/old-tuple" legacy-peer-deps --legacy-peer-deps "$tgz" "$contracts_tgz" $old_installed ;;
    esac ;;
esac
echo "skew-build=$skew" >> "$work/old-tuple/npm-install-detail"
echo "[old-tuple] outcome $(cat "$work/old-tuple/npm-install-outcome")"; cat "$work/old-tuple/npm-install-detail"
tuple old-tuple
fi

if [ "${CLUSTER_MESH_PREPARE_ONLY:-}" != artifacts ]; then
# Partial bump: the consumer moves cluster-mesh to the candidate but keeps its own direct llm-mesh ^0.21.2 and
# llm-gateway ^0.18.0 (registry). What npm does is recorded as is; unless the plain install already built the
# skewed tree (an invariant violation asserted by the spec) it is rebuilt with --legacy-peer-deps so the runtime
# refusal is asserted on the skewed tree.
consumer "$work/partial-bump" "@sentropic/cluster-mesh=file:$tgz" "@sentropic/contracts=$contracts_spec" \
  "@sentropic/llm-mesh=^0.21.2" "@sentropic/llm-gateway=^0.18.0"
: > "$work/partial-bump/npm-install-detail"
attempt "$work/partial-bump" plain
skew=none
case "$(installed "$work/partial-bump")" in
  "@sentropic/cluster-mesh@$candidate_version @sentropic/llm-mesh@0.21."*" @sentropic/llm-gateway@0.18."*) ;;
  *) skew=legacy-peer-deps; attempt "$work/partial-bump" legacy-peer-deps --legacy-peer-deps ;;
esac
echo "skew-build=$skew" >> "$work/partial-bump/npm-install-detail"
echo "[partial-bump]"; cat "$work/partial-bump/npm-install-detail"
tuple partial-bump
fi
