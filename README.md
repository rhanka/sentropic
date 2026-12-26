# Sentropic

Container images are public at `ghcr.io/rhanka/sentropic-api`,
`ghcr.io/rhanka/sentropic-ui`, and `ghcr.io/rhanka/sentropic-e2e`.
See [Kubernetes delivery and the manual prod approval step](deploy/k8s/README.md).

Public site: https://sentropic.sent-tech.ca

French editorial reference: [README.fr.md](README.fr.md)

Transition plan: [TRANSITION.md](TRANSITION.md)

Sentropic is an open-source foundation for building software where AI is not bolted on after the fact, but becomes a structural part of the experience: chat interfaces, agentic workflows, multi-model runtimes, UI templates, and business applications generated or assisted by AI.

The project starts from a simple conviction: as agent-assisted development accelerates, organizations will be able to reclaim a growing share of their software systems. Instead of stacking closed SaaS products, they will be able to assemble, adapt, and maintain tools that are closer to their real processes.

Sentropic explores that direction pragmatically: by building a real product first, then progressively extracting the generic building blocks that make it possible.

## Why this name

The name Sentropic first points to Shannon entropy: information, uncertainty, compression, probability distributions. This is the mathematical vocabulary language models operate in, long before the brands and interfaces that commercialize them.

It also carries a deliberate nod to Anthropic. Where the large labs concentrate models, platforms, and access, Sentropic is interested in the opposite movement: redistributing building blocks, making usage composable, documenting interfaces, and letting others adapt them.

Finally, the name echoes the "SaaSpocalypse": the idea that many business software categories will be recomposed by smaller, better-tooled teams that can produce specific systems instead of buying generic and constraining tools.

## Direction

We start from TypeScript and JavaScript because they are currently the closest languages to the convergence point between interface, server, extension, automation, and distribution. This is a practical choice before it is an ideological one: it lets us connect a runtime, a UI, a browser extension, an IDE extension, and publishable libraries quickly.

The project aims to progressively replace selected pieces of the commercial AI ecosystem: chat SDKs, multi-LLM runtimes, agentic workflows, coding tools, document connectors, interface templates, and collaborative surfaces around AI-generated objects.

The business applications built on top may be specific, commercial, or internal, but the core must remain inspectable, reusable, and adaptable.

## Commitment

The Sentropic foundation remains, and will remain, open source and free to use. It aims to provide a set of functions that lets people avoid the "god nodes" and lock-in that for-profit SaaS tends to produce by design. The non-profit purpose is explicit, and so is the non-growth posture of the project.

## Current state

The first application ground is consulting: Top AI Ideas for identifying and evaluating AI use cases, followed by opportunity, qualification, proposal, and bid-management workflows.

These applications are not the project itself. They are used to test the foundation in real cases, with business objects, documents, workflows, users, permissions, exports, and operational constraints.

## What already exists

Sentropic is not only an architectural intention. This repository already contains a usable product and several foundation pieces that are starting to detach from the initial business case.

### Chat UI

The chat interface already exists in the web application and acts as the common surface for interactions with models, tools, business contexts, and workflows. It handles sessions, history, streaming, tool calls, permissions, and multiple work contexts.

Two extensions extend that surface:

- a Chrome extension that exposes the chat in a side panel and allows controlled actions on the current tab;
- a VSCode extension that embeds the same assistance logic in the development environment, with local tools and a permission layer.

BR-14a extracts this surface into a publishable library, `@sentropic/chat-ui`, so the chat is no longer only a Top AI Ideas component but a reusable building block.

### Agentic Workflow

The project already has a workflow runtime: configurable agents, workflow definitions, ordered tasks, execution state, steering TODOs, and steering mechanisms. The historical AI-idea generation workflows have been generalized into a multi-workflow model by workspace type.

The trajectory is to move from business orchestration that is still partly tied to the first use cases toward a more generic engine: task graphs, explicit transitions, fanout/join, checkpoints, resumability, and human interventions.

This layer prefigures `@sentropic/flow`.

### LLM Mesh

The LLM runtime already supports several providers: OpenAI, Gemini, Claude, Mistral, and Cohere across the delivered branches. It handles model selection, global or user keys, streaming, quotas, retries, and capability differences between providers.

This piece now becomes the priority in the BR-14 sequence: before extracting the chat, Sentropic should publish a first npm library centered on model access, `@sentropic/llm-mesh`. The goal is an open equivalent to the Vercel AI SDK for LLM access: stable contracts on the application side, interchangeable providers on the execution side, explicit capabilities per model.

BR-14c owns that extraction: OpenAI, Anthropic/Claude, Google/Gemini, Mistral, and Cohere; token-based or Codex-account-based usage; and later preparation for Gemini Code Assist and Claude Code accounts. BR-14b becomes the internal refactor that migrates the application runtime onto this abstraction.

### UI Templates

Sentropic already contains a view-template system. Screens are no longer only hard-coded components: some business objects can be rendered through view descriptors, with layouts, widgets, fields, actions, and variants by workspace type.

This logic is central to what comes next. AI-generated or AI-enriched objects are not just text blocks: they are structured, editable, comparable, exportable, and sometimes collaborative artifacts. UI templates should make it possible to render these objects without rebuilding a specific interface for every new business case.

### Business Cases

Top AI Ideas is the first business case: identifying, generating, evaluating, and prioritizing AI use cases for an organization. It is the initial testbed for chat, the LLM runtime, evaluation matrices, folders, organizations, exports, and generation workflows.

The second axis is opportunity management: qualification, solutions, products, proposals, bids, and maturity gates. This moves Sentropic beyond "AI ideas" and verifies that the foundation can support more generic business processes.

## Global governance contract

Sentropic, h2a, Engram and Design System share a federated governance contract. Each consequential act has one accountable owner under an explicit mandate; each repository retains its code, release and data authorities.

Sentropic owns the shared-services frame: API exposure, agent workflows, the logical catalogue and synchronous MCP registry, security and observability, model and artifact storage, and integration between instances and external providers. It owns annotation anchors, threads, resolution and persistence; it also supplies the `@sentropic/harness` kernel. Its accountable capabilities are **C08** discovery and distribution, **C10** artifacts and data lifecycle, **C11** annotated feedback, **C12** identity and access, and **C13** AI/device execution. Principal clauses: **C-01, C-02, C-04, C-07, C-10, C-12 and C-15**.

**Owner decisions — 2026-10-19:** **G1**, a federated contract per act; **G2**, profiles/schemas/fixtures/migrations at Engram and the generic executor/layout/rendering at Design System; **G3**, annotate presentation at Design System and the single annotation model at Sentropic. Design System receives opaque anchors and emits proposals; Sentropic resolves and persists them. Diagram anchors reference Engram profiles. **H1** requires both subdomain and separate-domain artifact hosting for each Sentropic app.

The capability map C01–C14 remains provisional pending the owner's map. Accepted governance decisions and source, publication, installation and runtime qualification are separate evidence states.

[Read the contract and rebuild instructions](docs/governance/README.md) · [Decision register and owner evidence](docs/governance/decisions.md) · [Study: clauses, capabilities and migration](docs/governance/study.md) · [Interactive dossier — download and open locally](docs/governance/governance-r11-portable.html)

The overview is collapsed. Expand any frame below for its static detail; the interactive dossier also supports French/English and individual frame controls. The images use the same precomputed geometry and support light/dark themes.

![Global governance — collapsed overview](docs/governance/images/overview-en.svg)

<details>
<summary>h2a — Responsible AI Organization</summary>

![h2a — Responsible AI Organization](docs/governance/images/frame-h2a-en.svg)

</details>

<details>
<summary>Access surfaces — CLI, Cowork, 3rd-party and Sentropic apps and AI providers</summary>

![Access surfaces — CLI, Cowork, 3rd-party and Sentropic apps and AI providers](docs/governance/images/frame-surfaces-en.svg)

</details>

<details>
<summary>Sentropic — Agentic Platform</summary>

![Sentropic — Agentic Platform](docs/governance/images/frame-cluster-mesh-en.svg)

</details>

<details>
<summary>Sentropic — Catalogs</summary>

![Sentropic — Catalogs](docs/governance/images/frame-cm-catalog-en.svg)

</details>

<details>
<summary>Sentropic — MCP providers and tools</summary>

![Sentropic — MCP providers and tools](docs/governance/images/frame-cat-mcp-en.svg)

</details>

<details>
<summary>Sentropic — Security and observability</summary>

![Sentropic — Security and observability](docs/governance/images/frame-cm-security-en.svg)

</details>

<details>
<summary>Sentropic — Model and artifact storage</summary>

![Sentropic — Model and artifact storage](docs/governance/images/frame-cm-storage-en.svg)

</details>

<details>
<summary>Sentropic — Integration</summary>

![Sentropic — Integration](docs/governance/images/frame-cm-cluster-en.svg)

</details>

<details>
<summary>Engram — Curated Knowledge</summary>

![Engram — Curated Knowledge](docs/governance/images/frame-engram-en.svg)

</details>

<details>
<summary>Design System — Collaborative Human–AI Views</summary>

![Design System — Collaborative Human–AI Views](docs/governance/images/frame-design-system-en.svg)

</details>

## Current Overview

```mermaid
flowchart TB
    subgraph Surfaces["User surfaces"]
        Web["Web app<br/>Top AI Ideas + Opportunities"]
        Chrome["Chrome extension<br/>side panel + tab actions"]
        VSCode["VSCode extension<br/>chat + local tools"]
    end

    subgraph Core["Current Sentropic foundation"]
        Chat["Chat UI<br/>sessions · streaming · tools · permissions"]
        Workflow["Workflow runtime<br/>agents · tasks · steering · TODO"]
        LLM["Application LLM mesh<br/>OpenAI · Gemini · Claude · Mistral · Cohere"]
        Templates["UI templates<br/>views · widgets · actions · business objects"]
    end

    subgraph Business["Business applications"]
        Ideas["Top AI Ideas<br/>AI use cases · scoring · folders"]
        Opps["Opportunities<br/>qualification · solutions · bids"]
    end

    Web --> Chat
    Chrome --> Chat
    VSCode --> Chat

    Chat --> Workflow
    Chat --> LLM
    Workflow --> LLM
    Templates --> Web

    Ideas --> Templates
    Opps --> Templates
    Ideas --> Workflow
    Opps --> Workflow
```

## Target Architecture

The trajectory is to extract generic building blocks from the current product without losing contact with real usage.

The repository layout follows that same principle. The application roots remain `api/` and `ui/`; reusable Node libraries live under `packages/*` and are consumed through the root workspace. The first real activation of this foundation is `@sentropic/llm-mesh`: BR-14c must prove that `api/` can import the package from the workspace before the runtime and chat extractions build on it.

```mermaid
flowchart TB
    subgraph Apps["Applications built on Sentropic"]
        TopAI["Top AI Ideas"]
        Opportunity["Opportunity management"]
        Future["Other business applications"]
    end

    subgraph Packages["Sentropic packages"]
        SentropicMesh["@sentropic/llm-mesh<br/>providers · account/token auth · streaming"]
        SentropicChat["@sentropic/chat-ui<br/>chat UI · transport · auth bridge · tools"]
        SentropicFlow["@sentropic/flow<br/>agentic workflows · graphs · checkpoints"]
        SentropicUI["@sentropic/ui<br/>templates · artifacts · collaboration"]
    end

    subgraph Providers["Providers and environments"]
        Models["LLM models<br/>OpenAI · Anthropic · Google · Mistral · Cohere"]
        CodeAssist["Code-assistant accounts<br/>Codex · Gemini Code Assist · Claude Code"]
        Docs["Documents<br/>Drive · SharePoint · files"]
        DevTools["Environments<br/>Web · Chrome · VSCode · CLI"]
    end

    Apps --> SentropicChat
    Apps --> SentropicUI
    SentropicChat --> SentropicFlow
    SentropicChat --> SentropicMesh
    SentropicFlow --> SentropicMesh
    SentropicUI --> SentropicFlow
    SentropicMesh --> Models
    SentropicMesh --> CodeAssist
    SentropicFlow --> Docs
    SentropicChat --> DevTools
```

## Next Extractions

- **BR-14c**: extract the LLM mesh first as `@sentropic/llm-mesh`, published as an npm library, with OpenAI, Claude, Gemini, Mistral, Cohere, token or Codex-account usage, and preparation for Gemini Code Assist / Claude Code accounts.
- **BR-14b**: refactor the application LLM runtime so it consumes this provider-agnostic abstraction instead of remaining a monolithic internal runtime.
- **BR-14a**: extract the chat surface into `@sentropic/chat-ui`, publishable and reusable outside Top AI Ideas, built on the LLM mesh contract rather than the details of the application runtime.
- **BR-16a**: connect Google Drive while keeping documents in situ, with chunk indexing and embeddings stored by Sentropic.
- **BR-07 / BR-07b**: prepare npm publication and move the workflow runtime toward a standalone building block comparable in spirit to LangGraph or Temporal, but adapted to this project.

The important point is that each extraction must remain connected to concrete usage. Sentropic is not trying to accumulate abstractions for their own sake: every building block is first tested in a real application, then made reusable.

## License

Sentropic is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for copyright information. Vendored material retains its upstream terms.
