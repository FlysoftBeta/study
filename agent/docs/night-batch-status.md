# Night Batch Status

## Current phase

All planned stages A-D are complete; final acceptance gates passed.

## Completed

- Read the Context Engine, invariants, examples, Agent Runtime, Prefix Squash domain/service, facade, runtime, store adapters, and Prefix Squash tests.
- Verified Prefix Squash v1 supports checkpoint creation, discard and summary retention, durable checkpoint/squash audit records, explicit source supersession, Prefix-derived result Branches, JSON reopen, and v2-to-v3 migration.
- Stage A complete: immutable Exploration Scope/Closure records, durable request ledger, manual keep/squash/abandon API, active-Scope derivation, tx-aware Prefix Squash composition, JSON migration, and rollback-safe persistence.
- Stage B complete: provider-visible control definitions, exact argument validation, model-input candidate Prefixes, atomic control Tool execution, Runtime Branch ownership transfer, reserved namespace enforcement, and control lifecycle events.
- Stage C complete: stable UTF-8 sizing, Policy validation, deterministic protected-range planning, append-only Maintenance Attempt/Completion audit, two-stage summary commit/fail, pre-provider hard gate, and Runtime automatic maintenance budgets/events.
- Stage D complete: safe Revision inspection, shared Block authority mapping, ancestry-aware one-splice diff, Branch audit explanation with derived warnings, stable content-free text rendering, and JSON reopen coverage.
- Updated Context Engine, invariants, examples, Agent Runtime, Exploration Control, Capacity, and Diagnostics documentation with complete keep/squash/automatic-maintenance sequences.

## Quality gates

- Initial baseline: typecheck passed, build passed, 19 test files / 106 tests passed.
- Initial `format:check`: failed on eight unformatted Prefix Squash files.
- Initial `lint`: failed on four unsafe Vitest matcher assignments in `test/prefix-squash.test.ts`.
- Repaired the baseline formatter/linter issues before Stage A.
- Stage A: format check, lint, typecheck, 20 test files / 120 tests, and production build all passed.
- Stage B: format check, lint, typecheck, 21 test files / 135 tests, and production build all passed.
- Stage C: format check, lint, typecheck, 23 test files / 160 tests, and production build all passed.
- Stage D/final: format check, lint, typecheck, 24 test files / 168 tests, and production build all passed.

## Public API changes

- Added `openExplorationScope`, `closeExplorationScope`, `getExplorationScope`, `getExplorationClosure`, and `getActiveExplorationScope`.
- Added immutable `ExplorationScope`, `ExplorationClosure`, their branded IDs, checkpoint provenance, and durable operation-request types.
- Added a tx-aware Prefix Squash service entry point for atomic higher-level composition.
- Extended `ModelProviderRequest` with optional Tool definitions and `ToolDefinition` with optional provider metadata; disabled-by-default Runtime behavior remains unchanged.
- Added `executeExplorationControl`, `ExplorationControlResult`, Context control definitions/validators, control events, and `branch-handoff-conflict`.
- Added transferable in-process Runtime Branch leases and optional `AgentRuntimeOptions.contextControl`.
- Added `ContextSizer`, `Utf8ContextSizer`, `ContextCapacityPolicy`, `planContextCompaction`, Maintenance models/services, and the three `begin/commit/failContextMaintenance` facade methods.
- Added scripted and dedicated-model `CompactionSummaryGenerator` implementations.
- Added optional `AgentRuntimeOptions.contextMaintenance`, `maxMaintenanceCalls`, capacity/maintenance events, `context-capacity-blocked`, and completed-result `maintenanceCalls`.
- Added `inspectContextRevision`, `diffContextRevisions`, and `explainExecutionBranch` to `ContextEngine`.
- Added `ContextRevisionInspection`, `ContextSequenceDiff`, `ExecutionBranchExplanation`, warning types, shared `ContextBlockAuthority`, and `renderBranchExplanationText`.
- Extended the read-only Store view with stable audit list operations used by Diagnostics; no diagnostic write path was added.

## Schema version

The original batch upgraded schema version 3 to version 4. The semantic-hardening batch now uses version 5 for additive Tool effect provenance and Runtime policy actors. The v4→v5 migration preserves legacy records without inventing a read-only classification; the existing v1→v2 cancellation, v2→v3 Prefix Squash, and v3→v4 Context-control migrations compose through v5.

## Deferred scope

- Continuation Contract / invariant dependency tracking.
- Current State source refresh.
- Model recovery decisions for dependency drift.
- Nested Exploration Scopes.
- Active Scope inheritance/copying across manual Observation branches.
- External Tool side-effect rollback.
- Provider-specific exact tokenizers unless injected by the caller.
- Context garbage collection or deletion of source traces.

## Decision log

- The working tree already contains uncommitted Prefix Squash v1 implementation changes. They are treated as the existing base and preserved.
- Prefix Squash uses schema version 3 and a dedicated request ID on its audit record. The new batch will reuse its tx-aware editor path and generalize durable request idempotency only where needed; it will not replace Prefix Squash with a second implementation.
- The initial formatter/linter failures are mechanical incompleteness in the otherwise passing Prefix Squash baseline, not missing domain behavior or failing tests. They are repaired before Stage A work begins.
- Legacy schema v3 Prefix Checkpoints imply manual provenance when the optional provenance field is absent. Newly created manual checkpoints persist explicit provenance; this avoids rewriting old entities during migration.
- Autonomous Scope squash uses an internal Prefix Squash request ID and the public close request remains bound to the Exploration Closure. Both records commit atomically and remain independently auditable.
- Candidate Prefix Checkpoints are created in the same transaction as the started ModelCall and point to the exact post-intervention input Revision. They are created only when exploration control is enabled.
- Context control Observations use a dedicated `context-control` provenance with protocol revision `1` and environment identity `context-engine`; no business Tool handler is invoked.
- A control Tool must be the sole Tool Call in its batch. Mixed batches are closed with a durable control error so a partial protocol batch cannot be mistaken for a stable Exploration boundary.
- UTF-8 sizing uses integer formula `12 + ceil(wire UTF-8 bytes / 3)` per rendered message and calls the result estimator `units`, not tokens.
- The Planner shares exact Tool protocol boundary analysis with Context validation, protects all authority/intervention Blocks and the configured recent-user tail, and selects maximum units with earlier-range tie breaking.
- Maintenance summary generation is outside Store transactions. Commit revalidates exact source Revision and ordered source Block IDs, then atomically writes Compaction, after-compaction interventions, SafePoint, Branch cursor, and Completion.
- An unfinished planned Attempt remains explicit and recoverable through `failContextMaintenance`; reopen never guesses whether an external generator completed.
- Diagnostics use only Store reads, derive warnings without repair, cap explicit text previews at 200 Unicode code points, summarize Tool payload structure without values, and keep the stable debug renderer content-free.
- Revision diff is documented as a common-prefix/common-suffix sequence splice explanation, not a minimum edit script; operation lineage is returned only when parent links prove ancestry.
