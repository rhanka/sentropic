# Changelog

## 0.3.7

- `createAgentSession` accepts `limits.maxRounds` and `limits.maxTokens`: the rounds of one turn and the size of one answer. Without them, nothing changes.

## 0.3.6

- Relicense the package under Apache-2.0 and include the release notice.

## 0.3.5

- Add `createAgentSession` and `mapMessages` under `@sentropic/chat-core/agent`. Node hosts can run bounded text turns, supply a streaming transport and replay committed events by sequence.
- Share the assistant round loop with the hosted API. Validate the complete Messages response before dispatching tools and preserve tool calls and results as groups across turns.
- Require validation, approval and an effect journal for local tools and shell commands. Keep call identities across interruptions so retries cannot repeat an attempted effect.
- Count the full model input, reserve output space and defer tools whose projected results exceed the context budget. Fall back to a UTF-8 estimate when counting is unavailable and propagate authentication failures.
- Support automatic compaction and `/compact [focus]`. Trim retained results and summarize complete rounds using the hosted retention policy. Save the recounted view and summary together while preserving the full journal.
