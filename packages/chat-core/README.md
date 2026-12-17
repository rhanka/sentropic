# @sentropic/chat-core

Sentropic owns the orchestration core and client runtime. The root entry exports the existing
server orchestration contracts, history projection and in-memory adapters. Client state, transport,
replay and local tools are exported only through `@sentropic/chat-core/runtime` and its explicit
subpaths. Importing the root does not initialize the client runtime.

## Plain Node

Use `createAgentSession` from `@sentropic/chat-core/agent` for bounded Messages turns. The scoped
transport posts the supplied JSON body with its abort signal and returns a Fetch Response.
Read committed events with `events(afterSequence)`. Provide `journal` for durable turns and `effect`
for intent and outcome records. Tools require a validator and approval via `authorize(name, args, signal, callId)`.
Supply `shell` for Bash and `execute` for other tools. Set `limits.contextWindow` from verified metadata.
Inject `countTokens` to use the gateway counter. `compact(focus)` and `/compact [focus]` store the
recounted view through `checkpoints.save`. Checkpoints default to session memory.
To enable SSE, supply `stream: () => import("@sentropic/llm-gateway")` from the host pinned to
0.26.4. The entry uses its `parseNativeSseStream` only for streaming requests. `mapMessages`
validates the complete response before exposing any tool calls.

Import the agent loop from the package root. No Svelte installation, browser globals or
`@sentropic/chat-ui` peer are required.

```ts
import {
  ChatRuntime, runSessionTurn, consumePendingSteerMessages, writeContextBudgetStatus,
  type AgentRuntime, type SessionTurnPorts, type ToolRegistry,
} from '@sentropic/chat-core';
```

Supply model, memory, shell and event ports to `runSessionTurn`. For chat sessions,
`ChatRuntime.consumeToolCalls` dispatches tools and `applyContextBudgetGate` uses the host's
`compactContextIfNeeded` callback. Import `@sentropic/chat-core/runtime/stores/localTools`
directly for local tools. Set the host adapter before the first subscription or execution.
The store synchronously delivers the current state and supports `subscribe`, `set` and `update`.

## Export boundaries

The root is Node-pure. The `/runtime` barrel is browser-bound. The table lists every
other export relative to `@sentropic/chat-core/runtime/`. Browser-bound includes paths
whose public types depend on DOM or chat-ui contracts, even when the JS alone can load in Node.

| Group | Node-pure | Browser-bound |
| --- | --- | --- |
| checkpoints | checkpoints, checkpoints/checkpointState, checkpoints/classifier, checkpoints/index | — |
| client/ | — | chat-core-host, replay, streamHistory, streamHub, streamTypes, transport |
| comments | — | comments, comments/host, comments/state, comments/utils |
| context | context, context/context-entry, context/module | — |
| conversation | — | conversation |
| documents | — | documents, documents/attachmentState, documents/generatedFileCards |
| hosts/ | types | createWebHost |
| state/ | chat-context, chatProjection, chatSessionHydration, sessionList | agentsViewMarkers, chatAttachments, chatDraft, chatLoopController, chatSessionRuntime, conversationRuntime |
| stores/ | localTools | — |
| utils/ | chat-run-projection, chat-steer, chat-tool-scope, localToolStreamSync | model-selection |

## Client runtime

```ts
import { createConversationRuntime } from '@sentropic/chat-core/runtime';
import { createDefaultTransport } from '@sentropic/chat-core/runtime/client/transport';
import { createStreamHub } from '@sentropic/chat-core/runtime/client/streamHub';

const transport = createDefaultTransport('https://api.example.test/api/v1');
const streamClient = createStreamHub({
  getBaseUrl: () => 'https://api.example.test/api/v1',
  getAuthState: () => true,
});
const runtime = createConversationRuntime(sessionId, { host: { ...transport, streamClient } });
await runtime.initialize();
// Inject snapshots and runtime.commands into ChatConversation.
// On session release: runtime.dispose(); streamClient.reset();
```

Hosts own the runtime lifetime independently of view mounts. The visual package receives snapshots
and injected commands and imports runtime contracts as types only. Runtime and local-tool execution
remain in Sentropic, outside the Design System. This packaging change leaves P0 and all acceptance gates intact.

Svelte hosts supply the optional package peers Svelte 5 and `@sentropic/chat-ui` 0.34.1 or 1.x.
The latter provides neutral model utilities and normalized types; runtime loads no visual component.
Server consumers of the root entry do not need either peer.

The runtime subpaths include `conversation` (injected view contracts), `hosts/types` (local tools),
`client/*` (transport, replay and streams), `state/*` (session/controller/projection), `checkpoints`,
`comments`, `documents`, `context`, `stores/localTools` and `utils/*`. The export map lists each public entry.
Hosts inject auth-aware transport, context, document I/O, checkpoints, payloads and tool authorization.
Comments receive pure visual label helpers through `createCommentRuntime`.

Tool execution requires explicit host authorization. The missing-adapter predicate remains `() => false`.
Pending decisions expire; missing approval, denial and timeout execute no tool. Replay deduplicates execution
and result posting. Runtime disposal cancels pending grants.

## Validation and release

`make typecheck-chat-core test-pkg-chat-core pack-chat-core ENV=test-chat-p1` builds, tests and guards the
compiled artifact. CI qualifies the exact packed archive in a clean consumer against published peers.
Version 0.2.0 adds the runtime subpaths to the existing package; its established OIDC publisher handles
publication after merge. There is no standalone runtime package, alias or bootstrap requirement.
Owner U0, visual transfer approval and downstream parity gates remain required in their existing sequence.
