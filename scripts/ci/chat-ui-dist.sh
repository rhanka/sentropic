#!/bin/sh
# Shared by build-chat-ui and the API image. Cache the locked tools separately
# from the package sources, and keep them out of the pane's module resolution.
set -eu
tools=/tmp/chat-ui-tools
case "$1" in
  tools)
    here=$(dirname "$0")
    exec node "$here/locked-tools.mjs" --prefix "$tools" --no-save --no-audit --no-fund \
      @sveltejs/package@2.3.9 svelte-preprocess@6.0.3 svelte@5.55.7 typescript@5.4.5 @types/node @sentropic/chat-core@0.3.0
    ;;
  build) ;;
  *) echo "Expected tools or build" >&2; exit 1 ;;
esac

cp svelte.config.js "$tools/svelte.config.orig.js"
trap 'cp "$tools/svelte.config.orig.js" svelte.config.js; rm -rf node_modules' EXIT
mkdir -p node_modules/@sveltejs node_modules/@sentropic
for module in svelte @sveltejs/package svelte-preprocess @sentropic/chat-core; do
  ln -sfn "$tools/node_modules/$module" "node_modules/$module"
done
ln -sfn "$PWD" "$tools/node_modules/@sentropic/chat-ui"
cat > svelte.config.js <<'EOF'
import sveltePreprocess from 'svelte-preprocess';
export default { preprocess: sveltePreprocess({ typescript: true }) };
EOF
"$tools/node_modules/.bin/svelte-package" -i src -o dist
find dist -name '*.svelte' -exec sed -i 's/<script lang=.ts.>/<script>/g' {} +
test -f dist/index.js
if grep -l 'lang="ts"' dist/components/*.svelte; then
  echo 'Unprocessed TypeScript in chat-ui components' >&2
  exit 1
fi
