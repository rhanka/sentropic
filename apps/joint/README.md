# Joint program

`JOINT_FUNCTIONS` is a comma-separated list of `pages` and `remote`.
The production image runs `src/main.ts` on Node 26. Remote defaults to port 8080,
Pages to 8081, and the joint health server to 9091.

The program refuses Games selectors and Games environment variables before
starting. For the standalone service, see [Games](../games/README.md).
