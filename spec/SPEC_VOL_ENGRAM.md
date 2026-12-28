# SPEC_VOL — @sentropic/engram

Study branch: BR23. Intention to be confirmed before SPEC_EVOL translation.

## Intention

Fusionner le package npm `@sentropic/engram@0.7.10` (existant, maintenu par l'utilisateur — "AI coding assistant skill cross-CLI : Claude Code, Codex, Gemini CLI, Kimi Code, GitHub Copilot CLI, Aider, OpenCode, OpenClaw — turn any folder of code/docs/papers/images/audio-video transcripts into a queryable knowledge graph") sous le namespace `@sentropic/engram`. Conserve le binaire CLI `engram`, l'export ESM + CJS, et la skill format compatible cross-CLI. Consommé directement par `@sentropic/harness` (commande `harness graph`) et invocable en standalone par tout dev/CLI. Stratégie de fusion à arbitrer en BR-engram : transfert npm registry vs nouvelle publication parallèle avec deprecate de `@sentropic/engram`.

## Non-goal

Pas de réinvention from scratch des features @sentropic/engram (clustering, god-nodes, BFS/DFS query, HTML+JSON+audit publication). Pas d'absorption dans `@sentropic/harness` (engram reste consommable en standalone). Pas d'extension du scope engram aux usages chat-core / flow runtime (reste un outil dev/exploration).
