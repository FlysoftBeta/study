import {
  ContextInvariantError,
  ContextNotFoundError,
  EntityNotFoundError,
  StoreConflictError,
  UnsupportedOperationError,
} from "../errors.js";
import {
  ContextMaintenanceService,
  type ContextMaintenanceDecision,
} from "../capacity/context-maintenance-service.js";
import { ContextInspector } from "../diagnostics/context-inspector.js";
import { RevisionDiffService } from "../diagnostics/revision-diff.js";
import { BranchExplainer } from "../diagnostics/branch-explainer.js";
import type {
  ContextRevisionInspection,
  ContextSequenceDiff,
  ExecutionBranchExplanation,
} from "../diagnostics/diagnostic-types.js";
import type { ContextCapacityPolicy } from "../capacity/context-capacity-policy.js";
import type { ContextSizer } from "../capacity/context-sizer.js";
import { Utf8ContextSizer } from "../capacity/utf8-context-sizer.js";
import type {
  ContextMaintenanceAttempt,
  ContextMaintenanceCancellationReason,
  ContextMaintenanceCompletion,
} from "../model/context-maintenance.js";
import {
  ExplorationControlService,
  type ExecuteExplorationControlInput,
  type ExplorationControlResult,
} from "../exploration/exploration-control-service.js";
import {
  ExplorationService,
  type CloseExplorationScopeInput,
  type OpenExplorationScopeInput,
} from "../exploration/exploration-service.js";
import type { ContextBlock } from "../model/block.js";
import type {
  ContextRange,
  ContextRevision,
} from "../model/context-revision.js";
import type { Conversation, Turn } from "../model/conversation.js";
import type {
  ExecutionBranch,
  Run,
  RunGraphView,
  SelectionAuditEvent,
  SerializedError,
} from "../model/execution.js";
import type {
  ExplorationClosure,
  ExplorationScope,
} from "../model/exploration.js";
import {
  SystemClock,
  UuidIdGenerator,
  type Clock,
  type ContextMaintenanceAttemptId,
  type ContextRevisionId,
  type ExecutionBranchId,
  type ExplorationScopeId,
  type IdGenerator,
  type ModelCallId,
  type ObservationId,
  type PrefixCheckpointId,
  type PrefixSquashId,
  type RunId,
  type TurnId,
} from "../model/ids.js";
import type { Reminder, ScheduleReminderInput } from "../model/reminder.js";
import type {
  PrefixCheckpoint,
  PrefixSquashRecord,
  PrefixSquashResult,
} from "../model/prefix-squash.js";
import type { Steer } from "../model/steer.js";
import type { ToolBindingEffect } from "../model/tool-binding.js";
import type {
  NewToolObservation,
  ToolObservation,
} from "../model/tool-observation.js";
import { GenericContextRenderer } from "../provider/generic-context-renderer.js";
import type { ModelProvider } from "../provider/model-provider.js";
import type {
  ModelOutput,
  PreparedModelCall,
  ProviderMessage,
  ProviderToolDefinition,
} from "../provider/provider-message.js";
import { ScriptedModelProvider } from "../provider/scripted-model-provider.js";
import { ContextEditor } from "../revision/context-editor.js";
import { isRevisionAncestor } from "../revision/revision-lineage.js";
import { PromiseTailBranchOperationCoordinator } from "../runtime/branch-operation-coordinator.js";
import {
  type CompactBranchResult,
  type CommitModelOutputResult,
  type RecoveryReport,
  RunExecutor,
  type PrepareModelCallOptions,
} from "../runtime/run-executor.js";
import type { ContextStore, ContextStoreView } from "../store/context-store.js";
import { InMemoryContextStore } from "../store/in-memory-context-store.js";
import {
  PrefixSquashService,
  type SquashToPrefixInput,
} from "../squash/prefix-squash-service.js";
import { ObservationService } from "../tool/observation-service.js";

/** Replaceable adapters used to embed a ContextEngine. */
export interface ContextEngineOptions {
  readonly store?: ContextStore;
  readonly provider?: ModelProvider;
  readonly idGenerator?: IdGenerator;
  readonly clock?: Clock;
  readonly contextSizer?: ContextSizer;
}

/**
 * Main Context Engine API. It coordinates transactions and delegates revision,
 * validation, scheduling, rendering, and execution semantics to focused services.
 */
export class ContextEngine {
  private readonly store: ContextStore;
  public readonly provider: ModelProvider;
  private readonly ids: IdGenerator;
  private readonly clock: Clock;
  private readonly editor: ContextEditor;
  private readonly renderer: GenericContextRenderer;
  private readonly observations: ObservationService;
  private readonly executor: RunExecutor;
  private readonly prefixSquashes: PrefixSquashService;
  private readonly explorations: ExplorationService;
  private readonly explorationControls: ExplorationControlService;
  private readonly contextMaintenance: ContextMaintenanceService;
  private readonly contextInspector: ContextInspector;
  private readonly revisionDiffs: RevisionDiffService;
  private readonly branchExplainer: BranchExplainer;

  public constructor(options: ContextEngineOptions = {}) {
    this.store = options.store ?? new InMemoryContextStore();
    this.provider = options.provider ?? new ScriptedModelProvider();
    this.ids = options.idGenerator ?? new UuidIdGenerator();
    this.clock = options.clock ?? new SystemClock();
    this.editor = new ContextEditor(this.store, this.ids, this.clock);
    this.renderer = new GenericContextRenderer(this.store);
    this.observations = new ObservationService(
      this.store,
      this.ids,
      this.clock,
    );
    const branchCoordinator = new PromiseTailBranchOperationCoordinator();
    const contextSizer = options.contextSizer ?? new Utf8ContextSizer();
    this.prefixSquashes = new PrefixSquashService(
      this.store,
      this.editor,
      this.ids,
      this.clock,
      branchCoordinator,
    );
    this.explorations = new ExplorationService(
      this.store,
      this.prefixSquashes,
      this.ids,
      this.clock,
      branchCoordinator,
    );
    this.explorationControls = new ExplorationControlService(
      this.store,
      this.editor,
      this.explorations,
      this.ids,
      this.clock,
      branchCoordinator,
    );
    this.contextMaintenance = new ContextMaintenanceService(
      this.store,
      this.editor,
      this.renderer,
      contextSizer,
      this.ids,
      this.clock,
      branchCoordinator,
    );
    this.contextInspector = new ContextInspector(this.store);
    this.revisionDiffs = new RevisionDiffService(this.store);
    this.branchExplainer = new BranchExplainer(this.store);
    this.executor = new RunExecutor(
      this.store,
      this.editor,
      this.renderer,
      this.observations,
      this.provider,
      this.ids,
      this.clock,
      branchCoordinator,
      this.prefixSquashes,
      contextSizer,
    );
  }

  /** Creates the immutable initial instruction Context and its Conversation container. */
  public async createConversation(input: {
    readonly mode: "interactive" | "autonomous";
    readonly systemInstructions: readonly string[];
    readonly developerInstructions?: readonly string[];
  }): Promise<Conversation> {
    const initial = await this.editor.createInitial({
      blocks: [
        ...input.systemInstructions.map((content) => ({
          kind: "system-instruction" as const,
          content,
          origin: { kind: "configuration" as const, revision: "initial" },
        })),
        ...(input.developerInstructions ?? []).map((content) => ({
          kind: "developer-instruction" as const,
          content,
          origin: { kind: "configuration" as const, revision: "initial" },
        })),
      ],
    });
    const conversation: Conversation = {
      id: this.ids.next("conversation"),
      mode: input.mode,
      rootTurnId: null,
      initialContextRevisionId: initial.id,
      createdAt: this.clock.now(),
    };
    return this.store.transaction(async (tx) => {
      tx.insertConversation(conversation);
      return conversation;
    });
  }

  /** Adds an immutable node to the user-visible Turn tree; no Run is implied. */
  public async createTurn(input: {
    readonly conversationId: string;
    readonly parentTurnId: TurnId | null;
    readonly userContent: string;
  }): Promise<Turn> {
    return this.store.transaction(async (tx) => {
      const conversation = requireEntity(
        tx.getConversation(input.conversationId),
        "conversation",
        input.conversationId,
      );
      if (input.parentTurnId === null && conversation.rootTurnId !== null) {
        throw new ContextInvariantError(
          "A Conversation can have only one root Turn.",
          {
            conversationId: conversation.id,
          },
        );
      }
      if (input.parentTurnId !== null) {
        const parent = requireEntity(
          tx.getTurn(input.parentTurnId),
          "turn",
          input.parentTurnId,
        );
        if (parent.conversationId !== conversation.id) {
          throw new ContextInvariantError(
            "Parent Turn belongs to another Conversation.",
            input,
          );
        }
      }
      const turnId = this.ids.next("turn");
      const block: ContextBlock = {
        id: this.ids.next("block"),
        kind: "user-message",
        content: input.userContent,
        origin: { kind: "turn-input", turnId },
        createdAt: this.clock.now(),
      };
      const turn: Turn = {
        id: turnId,
        conversationId: conversation.id,
        parentTurnId: input.parentTurnId,
        inputBlockIds: [block.id],
        selectedRunId: null,
        createdAt: this.clock.now(),
      };
      tx.insertBlock(block);
      tx.insertTurn(turn);
      if (conversation.rootTurnId === null) {
        tx.updateConversation({ ...conversation, rootTurnId: turn.id });
      }
      return turn;
    });
  }

  /** Resolves the explicit parent selection, appends Turn input, and creates a root Branch. */
  public async startRun(input: {
    readonly turnId: TurnId;
    readonly baseContextRevisionId?: ContextRevisionId;
  }): Promise<{ readonly run: Run; readonly rootBranch: ExecutionBranch }> {
    const resolved = await this.store.read(async (view) => {
      const turn = requireEntity(
        view.getTurn(input.turnId),
        "turn",
        input.turnId,
      );
      const conversation = requireEntity(
        view.getConversation(turn.conversationId),
        "conversation",
        turn.conversationId,
      );
      let baseRevisionId: string;
      if (input.baseContextRevisionId !== undefined) {
        this.assertRevisionBelongsToConversation(
          view,
          input.baseContextRevisionId,
          conversation.initialContextRevisionId,
        );
        baseRevisionId = input.baseContextRevisionId;
      } else if (turn.parentTurnId === null) {
        baseRevisionId = conversation.initialContextRevisionId;
      } else {
        const parent = requireEntity(
          view.getTurn(turn.parentTurnId),
          "turn",
          turn.parentTurnId,
        );
        if (parent.selectedRunId === null) {
          throw new ContextInvariantError(
            "Parent Turn has no explicitly selected Run.",
            {
              parentTurnId: parent.id,
            },
          );
        }
        const parentRun = requireEntity(
          view.getRun(parent.selectedRunId),
          "run",
          parent.selectedRunId,
        );
        if (parentRun.selectedBranchId === null) {
          throw new ContextInvariantError(
            "Parent Run has no explicitly selected Execution Branch.",
            {
              runId: parentRun.id,
            },
          );
        }
        const parentBranch = requireEntity(
          view.getBranch(parentRun.selectedBranchId),
          "branch",
          parentRun.selectedBranchId,
        );
        baseRevisionId = parentBranch.contextRevisionId;
      }
      return { turn, baseRevisionId };
    });
    const rootContext = await this.editor.appendExisting({
      baseRevisionId: resolved.baseRevisionId,
      blockIds: resolved.turn.inputBlockIds,
    });
    const runId = this.ids.next("run");
    const branchId = this.ids.next("branch");
    const run: Run = {
      id: runId,
      turnId: resolved.turn.id,
      rootContextRevisionId: rootContext.id,
      status: "running",
      selectedBranchId: null,
      cancellationReason: null,
      createdAt: this.clock.now(),
      completedAt: null,
    };
    const rootBranch: ExecutionBranch = {
      id: branchId,
      runId,
      contextRevisionId: rootContext.id,
      state: { kind: "ready-for-model" },
      disposition: { kind: "active" },
      parentBranchId: null,
      forkReason: "run-root",
      createdAt: this.clock.now(),
    };
    return this.store.transaction(async (tx) => {
      tx.insertRun(run);
      tx.insertBranch(rootBranch);
      return { run, rootBranch };
    });
  }

  /** Schedules supported trigger/lifetime combinations without injecting immediately. */
  public async scheduleReminder(
    input: ScheduleReminderInput,
  ): Promise<Reminder> {
    if (input.trigger.kind === "every-model-calls") {
      throw new UnsupportedOperationError("reminder trigger every-model-calls");
    }
    if (
      input.lifetime.kind !== "one-model-call" &&
      input.lifetime.kind !== "sticky"
    ) {
      throw new UnsupportedOperationError(
        `reminder lifetime ${input.lifetime.kind}`,
      );
    }
    return this.store.transaction(async (tx) => {
      requireEntity(tx.getRun(input.runId), "run", input.runId);
      const reminder: Reminder = {
        ...structuredClone(input),
        id: this.ids.next("reminder"),
        status: "scheduled",
        deliveryCount: 0,
        createdAt: this.clock.now(),
      };
      tx.insertReminder(reminder);
      return reminder;
    });
  }

  /** Persists a Steer queue entry; Context changes only at a Safe Point. */
  public async queueSteer(input: {
    readonly runId: RunId;
    readonly branchId: ExecutionBranchId;
    readonly content: string;
  }): Promise<Steer> {
    return this.executor.queueSteer(input);
  }

  /** Materializes input and advances the Branch to model-streaming. */
  public async prepareModelCall(
    branchId: ExecutionBranchId,
    options: PrepareModelCallOptions = {},
  ): Promise<PreparedModelCall> {
    return this.executor.prepareModelCall(branchId, options);
  }

  /** Runs the injected provider and commits its complete output. */
  public async runModelCall(
    branchId: ExecutionBranchId,
    signal?: AbortSignal,
  ): Promise<CommitModelOutputResult> {
    return this.executor.completeNextModelCall(branchId, signal);
  }

  /** Executes a Model Call already persisted by prepareModelCall, retaining Engine-owned recovery. */
  public async runPreparedModelCall(
    modelCallId: ModelCallId,
    signal?: AbortSignal,
    tools?: readonly ProviderToolDefinition[],
  ): Promise<CommitModelOutputResult> {
    return this.executor.completePreparedModelCall(modelCallId, signal, tools);
  }

  /** Commits a complete Model Output; identical retries are idempotent. */
  public async commitModelOutput(input: {
    readonly modelCallId: ModelCallId;
    readonly output: ModelOutput;
  }): Promise<CommitModelOutputResult> {
    return this.executor.commitModelOutput(input);
  }

  /** Fails an active Model Call without moving its Context cursor. */
  public async failModelCall(input: {
    readonly modelCallId: ModelCallId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    return this.executor.failModelCall(input);
  }

  /** Cancels an active Model Call without committing provider output. */
  public async cancelModelCall(input: {
    readonly modelCallId: ModelCallId;
    readonly reason: string;
  }): Promise<ExecutionBranch> {
    return this.executor.cancelModelCall(input);
  }

  /** Explicitly repairs persisted streaming attempts interrupted by restart. */
  public async recoverInterruptedExecutions(): Promise<RecoveryReport> {
    return this.executor.recoverInterruptedExecutions();
  }

  /** Records a reusable Tool Observation without binding it to a Branch. */
  public async recordToolObservation(
    input: NewToolObservation,
  ): Promise<ToolObservation> {
    return this.observations.record(input);
  }

  /** Creates a child Execution Branch with one compatible Tool Result binding. */
  public async branchWithToolObservation(input: {
    readonly sourceBranchId: ExecutionBranchId;
    readonly callId: string;
    readonly observationId: ObservationId;
  }): Promise<ExecutionBranch> {
    return this.executor.branchWithToolObservation(input);
  }

  /** Advances one chosen pending Tool Call to tool-running without changing Context. */
  public async startTool(
    branchId: ExecutionBranchId,
    callId: string,
  ): Promise<ExecutionBranch> {
    return this.executor.startTool(branchId, callId);
  }

  /** Binds a Tool Observation on the same Branch and processes queued Steers. */
  public async commitToolObservation(input: {
    readonly branchId: ExecutionBranchId;
    readonly callId: string;
    readonly observationId: ObservationId;
    readonly bindingEffect?: ToolBindingEffect;
  }): Promise<ExecutionBranch> {
    return this.executor.commitToolObservation(input);
  }

  /** Creates a Compaction Revision and advances only the target Branch. */
  public async compactBranch(input: {
    readonly branchId: ExecutionBranchId;
    readonly range: ContextRange;
    readonly summary: {
      readonly content: string;
      readonly generatorModelCallId?: ModelCallId;
    };
  }): Promise<CompactBranchResult> {
    return this.executor.compactBranch(input);
  }

  /** Captures an immutable, closed stable Prefix on an active Branch. */
  public async createPrefixCheckpoint(input: {
    readonly branchId: ExecutionBranchId;
  }): Promise<PrefixCheckpoint> {
    return this.prefixSquashes.createPrefixCheckpoint(input);
  }

  /** Creates a new result Branch logically parented by a retained Prefix Revision. */
  public async squashToPrefix(
    input: SquashToPrefixInput,
  ): Promise<PrefixSquashResult> {
    return this.prefixSquashes.squashToPrefix(input);
  }

  /** Opens an auditable manual Exploration Scope at a stable Prefix. */
  public async openExplorationScope(
    input: OpenExplorationScopeInput,
  ): Promise<ExplorationScope> {
    return this.explorations.openExplorationScope(input);
  }

  /** Resolves a manual Exploration Scope with keep, squash, or abandon. */
  public async closeExplorationScope(
    input: CloseExplorationScopeInput,
  ): Promise<ExplorationClosure> {
    return this.explorations.closeExplorationScope(input);
  }

  /** Losslessly closes a final-output Scope under an explicit Runtime policy actor. */
  public async keepExplorationScopeForFinalOutput(input: {
    readonly scopeId: ExplorationScopeId;
    readonly sourceBranchId: ExecutionBranchId;
    readonly requestId: string;
  }): Promise<ExplorationClosure> {
    return this.explorations.keepForFinalOutput(input);
  }

  /** Marks a closed Branch completed without selecting it. */
  public async completeBranch(
    branchId: ExecutionBranchId,
  ): Promise<ExecutionBranch> {
    return this.executor.completeBranch(branchId);
  }

  /** Marks a closed Branch failed with a structured terminal error. */
  public async failBranch(input: {
    readonly branchId: ExecutionBranchId;
    readonly error: SerializedError;
  }): Promise<ExecutionBranch> {
    return this.executor.failBranch(input);
  }

  /** Cancels a Run and any currently streaming Model Calls. */
  public async cancelRun(input: {
    readonly runId: RunId;
    readonly reason: string;
  }): Promise<Run> {
    return this.executor.cancelRun(input);
  }

  /** Explicitly selects one retained computation branch and appends an audit event. */
  public async selectExecutionBranch(input: {
    readonly runId: RunId;
    readonly branchId: ExecutionBranchId;
  }): Promise<void> {
    await this.store.transaction(async (tx) => {
      const run = requireEntity(tx.getRun(input.runId), "run", input.runId);
      const branch = requireEntity(
        tx.getBranch(input.branchId),
        "branch",
        input.branchId,
      );
      if (branch.runId !== run.id) {
        throw new ContextInvariantError(
          "Selected Branch does not belong to the Run.",
          input,
        );
      }
      const terminal =
        run.status === "completed" ||
        run.status === "failed" ||
        run.status === "cancelled";
      if (terminal) {
        if (run.selectedBranchId === branch.id) return;
        throw new StoreConflictError(
          "run",
          run.id,
          `selectedBranchId is immutable while status is ${run.status}`,
        );
      }
      if (run.status !== "running" && run.status !== "paused") {
        throw new StoreConflictError(
          "run",
          run.id,
          `Branch selection is unavailable while status is ${run.status}`,
        );
      }
      const terminalStatus =
        branch.state.kind === "completed"
          ? "completed"
          : branch.state.kind === "failed"
            ? "failed"
            : null;
      const next: Run = {
        ...run,
        selectedBranchId: branch.id,
        ...(terminalStatus === null
          ? {}
          : { status: terminalStatus, completedAt: this.clock.now() }),
      };
      if (
        run.selectedBranchId === next.selectedBranchId &&
        run.status === next.status
      ) {
        return;
      }
      tx.updateRun(next);
      tx.insertSelectionEvent(
        this.selectionEvent(
          "branch-selected",
          run.id,
          branch.id,
          run.selectedBranchId,
        ),
      );
    });
  }

  /** Explicitly selects one retained Run for future child-Turn inheritance. */
  public async selectRun(input: {
    readonly turnId: TurnId;
    readonly runId: RunId;
  }): Promise<void> {
    await this.store.transaction(async (tx) => {
      const turn = requireEntity(
        tx.getTurn(input.turnId),
        "turn",
        input.turnId,
      );
      const run = requireEntity(tx.getRun(input.runId), "run", input.runId);
      if (run.turnId !== turn.id) {
        throw new ContextInvariantError(
          "Selected Run does not belong to the Turn.",
          input,
        );
      }
      tx.updateTurn({ ...turn, selectedRunId: run.id });
      tx.insertSelectionEvent(
        this.selectionEvent(
          "run-selected",
          turn.id,
          run.id,
          turn.selectedRunId,
        ),
      );
    });
  }

  /** Reads an immutable Context Revision or throws CONTEXT_NOT_FOUND. */
  public async getContextRevision(
    id: ContextRevisionId,
  ): Promise<ContextRevision> {
    return this.store.read(async (view) => {
      const revision = view.getRevision(id);
      if (revision === undefined) throw new ContextNotFoundError(id);
      return revision;
    });
  }

  /** Returns validated provider-neutral messages for one Revision. */
  public async getMaterializedContext(
    id: ContextRevisionId,
  ): Promise<readonly ProviderMessage[]> {
    return this.renderer.materialize(id);
  }

  /** Returns retained execution and selection audit details for a Run. */
  public async getRunGraph(runId: RunId): Promise<RunGraphView> {
    return this.store.read(async (view) => ({
      run: requireEntity(view.getRun(runId), "run", runId),
      branches: view.listBranchesByRun(runId),
      modelCalls: view.listModelCallsByRun(runId),
      safePoints: view
        .listBranchesByRun(runId)
        .flatMap((branch) => view.listSafePointsByBranch(branch.id)),
      selectionEvents: view.listSelectionEvents(runId),
    }));
  }

  /** Reads a Conversation or throws ENTITY_NOT_FOUND. */
  public async getConversation(id: string): Promise<Conversation> {
    return this.store.read(async (view) =>
      requireEntity(view.getConversation(id), "conversation", id),
    );
  }
  /** Reads a Turn or throws ENTITY_NOT_FOUND. */
  public async getTurn(id: string): Promise<Turn> {
    return this.store.read(async (view) =>
      requireEntity(view.getTurn(id), "turn", id),
    );
  }
  /** Reads an Execution Branch or throws ENTITY_NOT_FOUND. */
  public async getBranch(id: string): Promise<ExecutionBranch> {
    return this.store.read(async (view) =>
      requireEntity(view.getBranch(id), "branch", id),
    );
  }
  /** Reads a Reminder or throws ENTITY_NOT_FOUND. */
  public async getReminder(id: string): Promise<Reminder> {
    return this.store.read(async (view) =>
      requireEntity(view.getReminder(id), "reminder", id),
    );
  }
  /** Reads a Steer or throws ENTITY_NOT_FOUND. */
  public async getSteer(id: string): Promise<Steer> {
    return this.store.read(async (view) =>
      requireEntity(view.getSteer(id), "steer", id),
    );
  }
  /** Reads a Tool Observation or throws ENTITY_NOT_FOUND. */
  public async getObservation(id: string): Promise<ToolObservation> {
    return this.observations.get(id);
  }
  /** Reads an immutable Context Block or throws ENTITY_NOT_FOUND. */
  public async getBlock(id: string): Promise<ContextBlock> {
    return this.store.read(async (view) =>
      requireEntity(view.getBlock(id), "block", id),
    );
  }

  /** Reads an immutable Prefix Checkpoint. */
  public async getPrefixCheckpoint(
    id: PrefixCheckpointId,
  ): Promise<PrefixCheckpoint> {
    return this.prefixSquashes.getPrefixCheckpoint(id);
  }

  /** Reads an immutable Prefix Squash audit record. */
  public async getPrefixSquash(
    id: PrefixSquashId,
  ): Promise<PrefixSquashRecord> {
    return this.prefixSquashes.getPrefixSquash(id);
  }

  /** Lists retained Prefix Squash audits for one Run. */
  public async listPrefixSquashesByRun(
    runId: RunId,
  ): Promise<readonly PrefixSquashRecord[]> {
    return this.prefixSquashes.listPrefixSquashesByRun(runId);
  }

  /** Reads one immutable Exploration Scope opening. */
  public async getExplorationScope(
    id: ExplorationScopeId,
  ): Promise<ExplorationScope> {
    return this.explorations.getExplorationScope(id);
  }

  /** Reads the immutable Closure for a Scope, or null while active. */
  public async getExplorationClosure(
    scopeId: ExplorationScopeId,
  ): Promise<ExplorationClosure | null> {
    return this.explorations.getExplorationClosure(scopeId);
  }

  /** Derives the active Exploration Scope for one Branch. */
  public async getActiveExplorationScope(
    branchId: ExecutionBranchId,
  ): Promise<ExplorationScope | null> {
    return this.explorations.getActiveExplorationScope(branchId);
  }

  /** Atomically executes one Runtime-owned exploration control Tool Call. */
  public async executeExplorationControl(
    input: ExecuteExplorationControlInput,
  ): Promise<ExplorationControlResult> {
    return this.explorationControls.execute(input);
  }

  /** Measures and persists one exact automatic maintenance decision. */
  public async beginContextMaintenance(input: {
    readonly branchId: ExecutionBranchId;
    readonly policy: ContextCapacityPolicy;
    readonly requestId: string;
  }): Promise<ContextMaintenanceDecision> {
    return this.contextMaintenance.begin(input);
  }

  /** Optimistically commits a generated summary and its Compaction. */
  public async commitContextMaintenance(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly summary: string;
    readonly generatorIdentity: string;
  }): Promise<CompactBranchResult> {
    return this.contextMaintenance.commit(input);
  }

  /** Seals a failed/cancelled summary generation without changing Context. */
  public async failContextMaintenance(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly error: SerializedError;
  }): Promise<void> {
    return this.contextMaintenance.fail(input);
  }

  /** Explicitly seals a planned Attempt that will not invoke its generator. */
  public async cancelContextMaintenance(input: {
    readonly attemptId: ContextMaintenanceAttemptId;
    readonly reason: ContextMaintenanceCancellationReason;
  }): Promise<void> {
    return this.contextMaintenance.cancel(input);
  }

  /** Reads one append-only Maintenance Attempt. */
  public async getContextMaintenanceAttempt(
    id: ContextMaintenanceAttemptId,
  ): Promise<ContextMaintenanceAttempt> {
    return this.store.read(async (view) =>
      requireEntity(
        view.getContextMaintenanceAttempt(id),
        "context maintenance attempt",
        id,
      ),
    );
  }

  /** Reads the sole Completion for an Attempt, or null while generation is external. */
  public async getContextMaintenanceCompletion(
    id: ContextMaintenanceAttemptId,
  ): Promise<ContextMaintenanceCompletion | null> {
    return this.store.read(
      async (view) => view.getContextMaintenanceCompletion(id) ?? null,
    );
  }

  /** Inspects one immutable Revision without exposing content by default. */
  public async inspectContextRevision(input: {
    readonly revisionId: ContextRevisionId;
    readonly includeContent?: boolean;
  }): Promise<ContextRevisionInspection> {
    return this.contextInspector.inspect(input);
  }

  /** Explains two complete Block sequences as one deterministic splice. */
  public async diffContextRevisions(input: {
    readonly fromRevisionId: ContextRevisionId;
    readonly toRevisionId: ContextRevisionId;
  }): Promise<ContextSequenceDiff> {
    return this.revisionDiffs.diff(input);
  }

  /** Aggregates retained execution, intervention, exploration, and maintenance audit. */
  public async explainExecutionBranch(
    branchId: ExecutionBranchId,
  ): Promise<ExecutionBranchExplanation> {
    return this.branchExplainer.explain(branchId);
  }

  private assertRevisionBelongsToConversation(
    view: ContextStoreView,
    revisionId: string,
    initialRevisionId: string,
  ): void {
    if (!isRevisionAncestor(view, initialRevisionId, revisionId)) {
      throw new ContextInvariantError(
        "Explicit base Context belongs to another Conversation.",
        {
          revisionId,
        },
      );
    }
  }

  private selectionEvent(
    kind: SelectionAuditEvent["kind"],
    ownerId: string,
    selectedId: string,
    previousSelectedId: string | null,
  ): SelectionAuditEvent {
    return {
      id: this.ids.next("audit"),
      kind,
      ownerId,
      selectedId,
      previousSelectedId,
      createdAt: this.clock.now(),
    };
  }
}

function requireEntity<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new EntityNotFoundError(entity, id);
  return value;
}
