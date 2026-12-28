# Joint program

`JOINT_FUNCTIONS` is a comma-separated list of `pages`, `remote`, and `games`.
The production image runs `src/main.ts` on Node 26. Remote defaults to port 8080,
Pages to 8081, and the joint health server to 9091.

CI runs the joint typecheck, lint and tests in `validate-pages`. The local
`test-joint` target also runs `remote-real.test.ts`, which needs the pinned
Remote image. Image checks remain available locally. CI no longer builds or
publishes either product image. No new fix for Pages or Remote can be
published until the generic cluster-mesh image exists.

## Games

Add `games` to `JOINT_FUNCTIONS` to run the Games API and site-login on port
8082. `JOINT_GAMES_PORT` overrides that port. `/healthz` is independent of the
database and erasure bucket. `/readyz` requires both, a loaded catalog and completed mark replay.
See the Remote database runbook for role and migration order.

### Games is not ready for public traffic

- Verify that erasing a Games account durably revokes every Games session for
  its subject, including sessions on other devices and sessions created before
  age was declared. Verify that central issuer account disablement also revokes
  existing Games sessions. Both must hold across worker restarts and replicas.
- Limit anonymous sign-in, callback and public reads per client at the trusted
  ingress. Verify that the ingress derives the client identity from its trusted
  connection or proxy chain, rejects spoofed forwarding headers and protects
  the Games listener from direct public access.
- Bound erasure mark growth with retention tied to the last restorable backup
  or with compaction that preserves all still-required erasures. Measure a
  full replay at the maximum supported mark count in preprod and verify it
  meets an agreed recovery time for account operations, including erasure.

Games runs in a separate Linux process group. The supervisor explicitly supplies
its environment and Node flags. Its V8 old generation is limited to 128 MiB,
and the supervisor kills its group if the sum of its members' sampled `/proc`
RSS exceeds 256 MiB, including during shutdown. RSS includes native allocations
and Buffers. A sample can miss a transient peak.
The process shares the pod's memory limit, filesystem and user with the host.

Games appears in `/functions` with its state and RSS. Pod startup and readiness
depend only on the selected Pages and Remote functions. The restart delays are
1, 5, 30, and 30 seconds, then 10 minutes after the fifth consecutive failure
and each failure thereafter. `nextRetryAt` gives the scheduled retry during
this cooldown. A minute of continuous service resets the failure count.

Shutdown allows Games 15 seconds to handle the same IPC stop message used for
threads. The supervisor ends the entire process group on timeout or leader exit,
and before the joint program's 25-second shutdown deadline exits the host. The
Games process closes its connections if the host disconnects.
