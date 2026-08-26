# Night Batch Status

## Current phase

Context binding-effect / cross-compaction audit / terminal-scope invariant batch is complete; final acceptance gates passed.

## Baseline

- Working tree at `6f23d4b` (`feat(agent): context control plane`) was clean.
- Recoverable checkpoint: `checkpoint/context-binding-effect-baseline`.
- Initial quality gates: format check, ESLint, typecheck, 25 test files / 192 tests, and production build all passed.

## Completed

- Modeled `ToolBindingEffect` on `ToolResultBlock.origin` rather than a separate Binding Record: evidence belongs to one Call→Observation attachment, survives Compaction because Blocks are immutable, and matches the existing Revision/Block audit model with a smaller schema change.
- Kept `ToolObservation.provenance` as “where this reusable result first came from”. Binding effect is “whether this Call executed a handler”.
- Wired every Tool Result binding entry: `ToolExecutor` writes `executed` / `policy-blocked` / `unknown`; Exploration control writes `context-control`; `branchWithToolObservation` writes `replayed`; public `commitToolObservation` defaults to `unknown` and never infers from Observation provenance.
- Replaced visible-suffix squash audit with lineage traversal from checkpoint to source head (`collectIntroducedBlocksBetween`). Compaction cannot erase earlier Tool Result evidence. Historical summaries are not effect proof.
- Replay of an `executed + idempotent` Observation on another Trace does not enter the current handler and can squash when the replayed binding is complete; the original execution remains unsafe in its own Scope.
- `RunExecutor.completeBranch` / `failBranch` atomically reject active Scopes with `ACTIVE_EXPLORATION_SCOPE_PREVENTS_BRANCH_COMPLETION` / `ACTIVE_EXPLORATION_SCOPE_PREVENTS_BRANCH_FAILURE`. AgentRuntime still auto-keeps on final output. Store snapshots reject terminal Branch + active Scope and do not forge Closures.
- JSON schema version is 6. v5 Tool Result bindings migrate to `unknown` (`legacy-schema-v5-binding-has-no-effect-evidence`). v1–v4 still reach v6 through the existing chain. Observation optional effect classification is preserved.

## Quality gates

- Binding-effect batch: format check, lint, typecheck, 25 test files / 201 tests, production build, and `git diff --check` all passed.

## Public API changes

- Added `ToolBindingEffect` and required `ToolResultBlock.origin.effect`.
- `commitToolObservation` accepts optional trusted `bindingEffect`; omitted commits persist `unknown`.
- Added `ActiveExplorationScopePreventsBranchTerminalError` with stable completion/failure codes.
- Added lineage helpers `collectIntroducedBlocksBetween`, `revisionOperationTouchedBlockIds`, and `findToolCallOnRevisionLineage`.
- Exported `LEGACY_V5_TOOL_BINDING_EFFECT_REASON` and `UNSPECIFIED_COMMIT_TOOL_BINDING_EFFECT_REASON`.

## Schema version

Current snapshots use schema version 6. v5→v6 adds binding effect as `unknown` without guessing executed/replayed from Observation provenance. v4→v5 remains additive Observation provenance/actors without inventing a read-only classification. v1→v2 cancellation, v2→v3 Prefix Squash, and v3→v4 Context-control migrations still compose through v6.

## Deferred scope

- Continuation Contract / invariant dependency tracking.
- Current State source refresh.
- Nested Exploration Scopes.
- Active Scope inheritance/copying across manual Observation branches.
- External Tool side-effect rollback.
- Removing overlapping Observation `replayed` provenance in a later dedicated migration.
- Provider-specific exact tokenizers unless injected by the caller.
- Context garbage collection or deletion of source traces.
