# Published HTML comment fixtures

Each page exercises the same four actions at 1440 px with a mouse and at
390 px with touch. The [gesture driver](gestures.ts) posts a comment,
reloads the reader and checks the saved outline against the original target
with a tolerance of less than four CSS pixels for x, y, width and height.

## Script order

The first browser comparison at `8ec1d27dc7` used a test copy for early
execution. Both that revision's server and the server at `cd5a7b1dcf`
emitted `defer`. The subject of merge `f99f34588e` described that behavior
incorrectly. Moving a deferred tag ahead of a policy meta still lets an
inline author script register capture listeners first.

The integrated server at `5611f3f5ee` runs both tools synchronously before
the author listener in [intercept.html](intercept.html). That listener
cancels gestures and records any selection port it sees. Check both the
mark after reload and the absence of `data-received-port`. A successful
agent handshake on its own proves neither.

## Running the checks

[The matrix](../../any-page.test.ts) uses the v1 raw router with a counted
store. [The reader fixture](reader.ts) supplies access and stores validated
comment revisions in memory. It leaves the raw router's HTML intact.
[The fallback tests](../../any-page-fallback.test.ts) distinguish a request
that stays pending before the body exists from a failed request that allows
the frame to load and start its handshake.

For a server integration run, use [the Pages stack](../v0/reader-stack.ts)
with an isolated PostgreSQL database and [the browser helper](../v0/browser.ts).
Publish each source through the upload route. Let Chromium fetch the
publication and both scripts directly. Check one annotation, one thread and
one comment revision per gesture, including after reload.
