# Live Git Indexing — Indicative Module Storage Qualification (Q0)

**Scope:** Row 23 (`Q0`, SQLite) and placeholder for Row 42b (`Q0-P`, Postgres) under `SPEC_L3A §16.3–16.4` and `plan/09-BRANCH_LIVE_GIT_INDEXING.md` (Commissioning Order rows 23 and 42b).

## 1. Status & Indicative Rule

- **Q0 is indicative only (`status: indicative-no-verdict`, `verdict: none`).**
- Passing Q0 does **not** satisfy the fixed-threshold numerical gate `Q` (Row 45, Step 6) and gates neither Step 3 nor Step 4.
- **Full-corpus class D run status:** **`unverified`** (not executed in class C build; awaiting conductor class D disk floor `>= 140 GiB`).

## 2. Memory Accounting Rule (SPEC_L3A §16.4)

Until the conductor records an alternative accounting rule in this file before the first full-corpus sample:

- **Active baseline:** `literal-rss-baseline` (`VmRSS` from `/proc/<pid>/status` on Linux, `process.memoryUsage().rss` for the runner).
- **Process scope:** Aggregate resident memory includes:
  1. `collector-runner` (Node process executing `@sentropic/engram-live` + `@sentropic/cluster-mesh/engram-live`)
  2. `sqlite-owner` (isolated SQLite owner child process) or `postgres-server` (dedicated Postgres backend processes for Q0-P)
  3. `git-child` processes spawned during streaming extraction (`includesGitChildren: true`)
- Any future PSS/cgroup interpretation must be recorded alongside (never silently replacing) the literal RSS baseline.

## 3. Fixture Tiers & Execution Protocol

Defined in `packages/cluster-mesh/src/storage/qualification.ts` (`Q0_CORPUS_TIERS`) and generated deterministically without Python by `packages/cluster-mesh/tests/storage/qualification-fixture.ts`:

| Tier | `refs/heads/main` | `refs/pull/1501/head` | Total Unique Commits | Disk Class | Execution Role |
|---|---|---|---|---|---|
| `routine` | 257 commits (with 2-parent merges) | 17 commits | 274 | C | Build gate verification (`CM_Q0_TIER` unset) |
| `qualification` | 100,001 commits (with 2-parent merges) | 1,501 commits | 101,502 | D (`>= 140 GiB`) | Conductor full-corpus run (`CM_Q0_TIER=qualification`) |

**Case timeouts (GL4-FIX1 F4):** the routine tier keeps the shipped `60_000` ms per-case budget unchanged. The qualification tier is **explicit opt-in only** (`CM_Q0_TIER=qualification`), because its 101,502-commit corpus is ~370× the routine corpus: at ~2.5 s of routine ingest per case, a qualification case needs tens of minutes, so the shipped 60 s budget could never finish (it failed on timeout, not on a threshold). Qualification cases therefore carry an explicit `3_600_000` ms (1 h) execution budget via `q0CaseTimeoutMs` in `src/storage/qualification.ts`, covering corpus preparation, ingest, and the full-corpus run. This is an execution budget only — Q0 remains indicative with `verdict: none`.

**Conductor command (class D host, once free disk >= 140 GiB):**

```bash
CM_Q0_TIER=qualification make test-cluster-mesh SCOPE=tests/storage/qualification-q0.spec.ts ENV=test-q0-run
```

## 4. Harness Build Evidence (SQLite — Routine Tier, Class C)

- **Harness files:**
  - `packages/cluster-mesh/src/storage/qualification.ts` (backend-neutral, engram-neutral measurement & process inventory runner)
  - `packages/cluster-mesh/tests/storage/qualification-fixture.ts` (deterministic L0-aligned `routine` and `qualification` corpus generator)
  - `packages/cluster-mesh/tests/storage/qualification-q0.spec.ts` (both named plan/09 Q0 cases)
- **Producer package:** `@sentropic/engram-live@0.2.0-pre.1` (pinned in `package-lock.json` and `scripts/ci/tool-locks.json`)
- **Runtime:** `node:24-bookworm-slim` (`Node v24.24.0`, `node:sqlite` `SQLite 3.54.1`)
- **Named cases (zero skip, routine tier):**
  - `the 100001-commit history and the 1501-commit PR complete on real SQLite through the installed prerelease producer without truncation` — verified on routine tier (`257 + 17 = 274` commits, `truncated = false`); full `100,001 + 1,501` run `unverified` (pending conductor class D run).
  - `stage seal publication read and recovery measures are recorded with a process inventory and no threshold verdict` — verified (`status = indicative-no-verdict`, `verdict = none`, `queueOccupancy.maxConcurrentActive = 1`, `memory.rule = literal-rss-baseline`, process inventory includes `collector-runner` and `sqlite-owner`).

## 5. Full-Corpus Class D Records

### SQLite (Row 23 — Q0)

- **Status:** `unverified` (awaiting conductor execution under class D disk floor `>= 140 GiB`).

### Postgres (Row 42b — Q0-P)

- **Status:** `unverified` (reserved for Row 42b after L3a-L3 and L3b-P-Core).
