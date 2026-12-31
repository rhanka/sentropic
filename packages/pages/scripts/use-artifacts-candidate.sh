#!/usr/bin/env bash
# Prepare the workspace copy of the standalone Pages lock for GitHub qualification.
set -euo pipefail

make pack-artifacts PACK_DESTINATION=packages/pages/.qualification ENV=test-ci-artifacts
lock=packages/pages/package-lock.json
package='node_modules/@sentropic/artifacts'
version=$(jq -er --arg package "$package" '.packages[$package].version' "$lock")
archive=".qualification/sentropic-artifacts-$version.tgz"
integrity=sha512-$(openssl dgst -sha512 -binary "packages/pages/$archive" | openssl base64 -A)
echo "Artifacts $version candidate integrity $integrity"
expected=$(jq -r --arg package "$package" '.packages[$package].integrity // empty' "$lock")
test -z "$expected" || test "$expected" = "$integrity"
jq --arg package "$package" --arg url "file:$archive" --arg integrity "$integrity" '
  .packages[$package].resolved = $url | .packages[$package].integrity = $integrity
' "$lock" > "$lock.candidate"
mv "$lock.candidate" "$lock"
