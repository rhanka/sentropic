#!/bin/sh
# Puts in <directory> the sources of the published Remote image that <Dockerfile> pins, so that
# the image meets the browser gate it was published with. Called by apps/joint/image.mk:
#   remote-source.sh <Dockerfile> <directory>
# The commit stands above the digest. The CI of main publishes each image under its full commit,
# and never moves that tag: the registry says whether the two belong together.
set -eu

dockerfile=$1
directory=$2
image=ghcr.io/rhanka/sentropic-apps-remote
refuse() { echo "joint pin: $1" >&2; exit 1; }

commit=$(sed -nE 's/^# Published by the CI of main ([0-9a-f]{40})\..*/\1/p' "$dockerfile")
digest=$(sed -nE "s#^FROM $image@(sha256:[0-9a-f]{64})( .*)?\$#\1#p" "$dockerfile")
[ "${#commit}" = 40 ] || refuse 'the Dockerfile must name one full commit: "# Published by the CI of main <commit>."'
[ "${#digest}" = 71 ] || refuse 'the Dockerfile must pin one published Remote image by digest'
published=$(docker buildx imagetools inspect "$image:$commit") ||
  refuse "the registry gives no Remote image for main $commit"
published=$(echo "$published" | sed -nE 's/^Digest:\s+(sha256:[0-9a-f]{64})$/\1/p')
[ "$published" = "$digest" ] || refuse "main $commit published $published, not the pinned $digest: change both together"

# Its own repository: the checkout that runs the gate keeps its history and its credentials.
git init -q "$directory"
git -C "$directory" fetch -q --depth=1 --no-tags https://github.com/rhanka/sentropic.git "$commit" ||
  refuse "cannot fetch main $commit, the source of the pinned Remote image"
git -C "$directory" checkout -q --detach "$commit"
[ -z "$(git -C "$directory" status --porcelain)" ] || refuse "$directory does not hold main $commit as it was published"
echo "joint pin: main $commit published $digest"
