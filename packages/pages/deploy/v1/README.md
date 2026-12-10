# Pages v1

v1 target, not applied, see PLAN.md

## Comments runtime (v1 overlays)

Both `k8s/overlays/preprod` and `k8s/overlays/prod` patch the `pages-shell`
Deployment with `PAGES_COMMENTS=on`, and `COMMENTS_CURSOR_KEY` read from the
`pages-comments` Secret (key `COMMENTS_CURSOR_KEY`). The Secret is referenced
by name only; no secret value ever lives in this repository. The comments mount
additionally requires `DATABASE_URL`; without it `PAGES_COMMENTS` stays inert
(`pagesCommentsConfigured` in `server/comments/comments.ts`).

### Secret creation

Generate 32 random bytes with `node:crypto` and encode them base64url (43
characters):

    node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

    kubectl create secret generic pages-comments \
      --from-literal=COMMENTS_CURSOR_KEY=<generated value> \
      -n sentropic-apps-pages-preprod    # or sentropic-apps-pages-prod

Accepted encodings of the 32 bytes (see `cursorSecret` in
`server/comments/comments.ts`): 64 hex characters, 43-character base64url, or
44-character base64 with its trailing `=`.

### Rotation

1. Generate a new value as above.
2. Replace the key in place:

       kubectl create secret generic pages-comments \
         --from-literal=COMMENTS_CURSOR_KEY=<new value> \
         --dry-run=client -o yaml | kubectl apply -f - -n <namespace>

3. Roll the pod so the process reads the new value at startup (environment
   variables are read once at boot; with `strategy: RollingUpdate` the new
   pod becomes ready before the old one is removed, so the restart no longer
   drops traffic):

       kubectl rollout restart deployment/pages-shell -n <namespace>

Cursors signed with the previous key stop validating. They are short-lived
pagination cursors, so readers simply restart their listing; no data is lost.
Rotate one tier at a time (preprod first) and check that a comments request on
a published page answers before moving to prod.
