#!/usr/bin/env bash
# Assert that the computed CI lane selection covers every AI-relevant service
# path (Lot 3, owner decision 19/12, Track 01MA8VM2627DKA09YTE5T9TDR3).
#
# The AI test shards (test-api-ai) run only when the computed `ai` lane (or
# `global`) is true, but ci-gate still requires every selected AI shard to be
# green. A false negative means: an AI service change skips the AI shards
# while moving AI behavior -> silent regression.
#
# The hand-written dorny `ai` filter was replaced by the computed selection
# (AI_PATTERNS in scripts/ci/ci-affected-set-lanes.mjs); this guard replays
# the computed selection over the same AI path inventory and fails when a
# path selects neither `ai` nor `global`.
#
# When adding a new AI service, prompt config, or provider-routing path, add
# it to AI_PATTERNS in ci-affected-set-lanes.mjs AND to AI_PATHS below; this
# script fails until both agree.

set -euo pipefail

cd "$(dirname "$0")/.."

# Every path the AI shards exercise: shard specs, service backends, prompt
# configs, routes, and provider routing. Representative files stand in for
# their `/**` subtree; prompt configs and sibling backends are listed file by
# file so a hand-list regression fails here instead of skipping CI.
AI_PATHS="
api/tests/ai/initiative-generation-async.test.ts
api/tests/ai/executive-summary-sync.test.ts
api/src/services/tools.ts
api/src/services/tool-service.ts
api/src/services/context-initiative.ts
api/src/services/executive-summary.ts
api/src/services/queue-manager.ts
api/src/services/chat-service.ts
api/src/services/chat/postgres-chat-session-store.ts
api/src/services/comments/instance.ts
api/src/services/comments/comment-summary-mapper.ts
api/src/services/context-comments.ts
api/src/services/context-document-source.ts
api/src/services/document-text.ts
api/src/services/business/initiatives.ts
api/src/services/business/organizations.ts
api/src/services/business/folders.ts
api/src/services/llm-runtime/index.ts
api/src/services/llm-identity/directory.ts
api/src/services/llm-metering/index.ts
api/src/services/llm-account-transports.ts
api/src/services/provider-runtime.ts
api/src/routes/namespaces/business/initiatives.ts
api/src/routes/namespaces/workflows-queue.ts
api/src/routes/namespaces/config-product-ai.ts
api/src/config/default-org-aware-prompts.ts
api/src/config/default-chat-system.ts
api/src/config/default-agents-ai-priorities.ts
api/src/config/default-agents-shared.ts
api/src/config/default-matrix.ts
api/src/config/default-matrix-opportunity.ts
packages/llm-mesh/src/index.ts
packages/llm-gateway/src/index.ts
"

node scripts/ci/ci-affected-set-guards.mjs --check-ai-filters --ai-paths $AI_PATHS
