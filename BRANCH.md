# Feature: Decision dossiers of the ontology and of the UI module

## Objective
- [x] Keep in the repository the two dossiers decided on 29 December 2026, with their answers.

## Scope / Guardrails
- [x] Two documents, and the CI rule that recognises them as documents: no product code, no migration.
- [x] Each `dossier.html` is built by the h2a Focus tool from the `dossier.json` next to it.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `spec/decision/ecosystem-ontology-0.0.1/**`
  - [x] `spec/decision/pages-ui-module/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: `scripts/ci/compatibility-classifier*.mjs`, so that a decision dossier counts as documentation.

## Feedback Loop
- [x] None.

## AI Flaky tests
- [x] Not applicable: no AI test.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: two documents.

## UAT Management (in orchestration context)
- [x] The owner read both pages and answered.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Ontology 0.0.1**
- [x] **Lot 2 — UI module of Pages and Remote**
- [x] **Lot 3 — CI recognises the three files of a decision dossier**
