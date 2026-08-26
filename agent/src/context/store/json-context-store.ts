import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ContextInvariantError } from "../errors.js";
import type { ExecutionBranch, ModelCall, Run } from "../model/execution.js";
import { legacyV5ToolBindingEffect } from "../model/tool-binding.js";
import type { ContextStoreSnapshot } from "./context-store.js";
import { emptyStoreSnapshot } from "./context-store.js";
import {
  InMemoryContextStore,
  validateStoreSnapshot,
} from "./in-memory-context-store.js";

type LegacyBranch = Omit<ExecutionBranch, "disposition">;
type VersionFiveContextStoreSnapshot = Omit<
  ContextStoreSnapshot,
  "schemaVersion"
> & {
  readonly schemaVersion: 5;
};
type VersionFourContextStoreSnapshot = Omit<
  VersionFiveContextStoreSnapshot,
  "schemaVersion"
> & {
  readonly schemaVersion: 4;
};
type VersionThreeContextStoreSnapshot = Omit<
  VersionFourContextStoreSnapshot,
  | "schemaVersion"
  | "explorationScopes"
  | "explorationClosures"
  | "operationRequests"
  | "contextMaintenanceAttempts"
  | "contextMaintenanceCompletions"
> & {
  readonly schemaVersion: 3;
};
type VersionTwoContextStoreSnapshot = Omit<
  VersionThreeContextStoreSnapshot,
  "schemaVersion" | "branches" | "prefixCheckpoints" | "prefixSquashes"
> & {
  readonly schemaVersion: 2;
  readonly branches: readonly LegacyBranch[];
};
type VersionOneContextStoreSnapshot = Omit<
  VersionTwoContextStoreSnapshot,
  "schemaVersion" | "runs" | "modelCalls"
> & {
  readonly schemaVersion: 1;
  readonly runs: readonly Omit<Run, "cancellationReason">[];
  readonly modelCalls: readonly Omit<ModelCall, "cancellationReason">[];
};

type ParsedCollections = {
  readonly [K in Exclude<keyof ContextStoreSnapshot, "schemaVersion">]: unknown;
} & {
  readonly schemaVersion: unknown;
};

const CORE_ARRAYS: readonly (keyof VersionTwoContextStoreSnapshot)[] = [
  "conversations",
  "turns",
  "blocks",
  "revisions",
  "runs",
  "branches",
  "modelCalls",
  "observations",
  "reminders",
  "reminderDeliveries",
  "steers",
  "safePoints",
  "selectionEvents",
];

const LEGACY_CANCELLATION_REASON =
  "Cancellation reason unavailable in schemaVersion 1 snapshot.";

function parseSnapshot(value: unknown): ContextStoreSnapshot {
  if (
    typeof value !== "object" ||
    value === null ||
    !("schemaVersion" in value)
  ) {
    throw new ContextInvariantError(
      "JSON store does not contain a Context Engine snapshot.",
    );
  }
  const candidate = value as Partial<ParsedCollections>;
  if (
    candidate.schemaVersion !== 1 &&
    candidate.schemaVersion !== 2 &&
    candidate.schemaVersion !== 3 &&
    candidate.schemaVersion !== 4 &&
    candidate.schemaVersion !== 5 &&
    candidate.schemaVersion !== 6
  ) {
    throw new ContextInvariantError("Unsupported JSON store schema version.", {
      schemaVersion: candidate.schemaVersion,
    });
  }
  if (CORE_ARRAYS.some((key) => !Array.isArray(candidate[key]))) {
    throw new ContextInvariantError(
      "JSON store snapshot is missing an entity collection.",
    );
  }
  let snapshot: ContextStoreSnapshot;
  if (candidate.schemaVersion === 1) {
    snapshot = migrateVersionOne(
      candidate as unknown as VersionOneContextStoreSnapshot,
    );
  } else if (candidate.schemaVersion === 2) {
    snapshot = migrateVersionFive(
      migrateVersionFour(
        migrateVersionThree(
          migrateVersionTwo(
            candidate as unknown as VersionTwoContextStoreSnapshot,
          ),
        ),
      ),
    );
  } else if (candidate.schemaVersion === 3) {
    if (
      !Array.isArray(candidate.prefixCheckpoints) ||
      !Array.isArray(candidate.prefixSquashes) ||
      !hasExplicitBranchDispositions(candidate.branches)
    ) {
      throw new ContextInvariantError(
        "JSON store schemaVersion 3 is missing Prefix Squash collections or Branch dispositions.",
      );
    }
    snapshot = migrateVersionFive(
      migrateVersionFour(
        migrateVersionThree(
          candidate as unknown as VersionThreeContextStoreSnapshot,
        ),
      ),
    );
  } else if (candidate.schemaVersion === 4) {
    if (
      !Array.isArray(candidate.prefixCheckpoints) ||
      !Array.isArray(candidate.prefixSquashes) ||
      !Array.isArray(candidate.explorationScopes) ||
      !Array.isArray(candidate.explorationClosures) ||
      !Array.isArray(candidate.operationRequests) ||
      !Array.isArray(candidate.contextMaintenanceAttempts) ||
      !Array.isArray(candidate.contextMaintenanceCompletions) ||
      !hasExplicitBranchDispositions(candidate.branches)
    ) {
      throw new ContextInvariantError(
        "JSON store schemaVersion 4 is missing Context control collections or Branch dispositions.",
      );
    }
    snapshot = migrateVersionFive(
      migrateVersionFour(
        candidate as unknown as VersionFourContextStoreSnapshot,
      ),
    );
  } else if (candidate.schemaVersion === 5) {
    if (
      !Array.isArray(candidate.prefixCheckpoints) ||
      !Array.isArray(candidate.prefixSquashes) ||
      !Array.isArray(candidate.explorationScopes) ||
      !Array.isArray(candidate.explorationClosures) ||
      !Array.isArray(candidate.operationRequests) ||
      !Array.isArray(candidate.contextMaintenanceAttempts) ||
      !Array.isArray(candidate.contextMaintenanceCompletions) ||
      !hasExplicitBranchDispositions(candidate.branches)
    ) {
      throw new ContextInvariantError(
        "JSON store schemaVersion 5 is missing Context control collections or Branch dispositions.",
      );
    }
    snapshot = migrateVersionFive(
      candidate as unknown as VersionFiveContextStoreSnapshot,
    );
  } else {
    if (
      !Array.isArray(candidate.prefixCheckpoints) ||
      !Array.isArray(candidate.prefixSquashes) ||
      !Array.isArray(candidate.explorationScopes) ||
      !Array.isArray(candidate.explorationClosures) ||
      !Array.isArray(candidate.operationRequests) ||
      !Array.isArray(candidate.contextMaintenanceAttempts) ||
      !Array.isArray(candidate.contextMaintenanceCompletions) ||
      !hasExplicitBranchDispositions(candidate.branches)
    ) {
      throw new ContextInvariantError(
        "JSON store schemaVersion 6 is missing Context control collections or Branch dispositions.",
      );
    }
    snapshot = candidate as unknown as ContextStoreSnapshot;
  }
  validateStoreSnapshot(snapshot);
  return snapshot;
}

/** Adds explicit cancellation metadata that schemaVersion 1 could not retain. */
function migrateVersionOne(
  snapshot: VersionOneContextStoreSnapshot,
): ContextStoreSnapshot {
  const versionTwo: VersionTwoContextStoreSnapshot = {
    ...snapshot,
    schemaVersion: 2,
    runs: snapshot.runs.map((run): Run => ({
      ...run,
      cancellationReason:
        run.status === "cancelled" ? LEGACY_CANCELLATION_REASON : null,
    })),
    modelCalls: snapshot.modelCalls.map((call): ModelCall => ({
      ...call,
      cancellationReason:
        call.status === "cancelled" ? LEGACY_CANCELLATION_REASON : null,
    })),
  };
  return migrateVersionFive(
    migrateVersionFour(migrateVersionThree(migrateVersionTwo(versionTwo))),
  );
}

/** Adds Prefix Squash collections and explicit active Branch dispositions. */
function migrateVersionTwo(
  snapshot: VersionTwoContextStoreSnapshot,
): VersionThreeContextStoreSnapshot {
  return {
    ...snapshot,
    schemaVersion: 3,
    branches: snapshot.branches.map((branch): ExecutionBranch => ({
      ...branch,
      disposition: { kind: "active" },
    })),
    prefixCheckpoints: [],
    prefixSquashes: [],
  };
}

/** Adds append-only Context control entities without rewriting legacy facts. */
function migrateVersionThree(
  snapshot: VersionThreeContextStoreSnapshot,
): VersionFourContextStoreSnapshot {
  return {
    ...snapshot,
    schemaVersion: 4,
    explorationScopes: [],
    explorationClosures: [],
    operationRequests: [],
    contextMaintenanceAttempts: [],
    contextMaintenanceCompletions: [],
  };
}

/**
 * Adopts additive Observation effect provenance and Runtime policy actors.
 * Legacy executed observations remain unclassified so safety checks can fail closed.
 */
function migrateVersionFour(
  snapshot: VersionFourContextStoreSnapshot,
): VersionFiveContextStoreSnapshot {
  return { ...snapshot, schemaVersion: 5 };
}

/**
 * Promotes Tool Result bindings to explicit effect evidence. v5 bindings had no
 * binding-level proof, so they become `unknown` rather than inheriting Observation
 * provenance.
 */
function migrateVersionFive(
  snapshot: VersionFiveContextStoreSnapshot,
): ContextStoreSnapshot {
  return {
    ...snapshot,
    schemaVersion: 6,
    blocks: snapshot.blocks.map((block) => {
      if (block.kind !== "tool-result") return block;
      return {
        ...block,
        origin: {
          kind: "tool-binding",
          branchId: block.origin.branchId,
          effect: legacyV5ToolBindingEffect(),
        },
      };
    }),
  };
}

function hasExplicitBranchDispositions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((branch) => {
    if (typeof branch !== "object" || branch === null) return false;
    const disposition = (branch as { readonly disposition?: unknown })
      .disposition;
    if (typeof disposition !== "object" || disposition === null) return false;
    const kind = (disposition as { readonly kind?: unknown }).kind;
    if (kind === "active") return true;
    if (kind !== "superseded-by-squash") return false;
    const superseded = disposition as {
      readonly squashId?: unknown;
      readonly resultBranchId?: unknown;
    };
    return (
      typeof superseded.squashId === "string" &&
      typeof superseded.resultBranchId === "string"
    );
  });
}

/** Single-process JSON adapter using temp-file plus atomic rename commits. */
export class JsonContextStore extends InMemoryContextStore {
  private constructor(
    private readonly filePath: string,
    initial: ContextStoreSnapshot,
  ) {
    super(initial);
  }

  /** Opens an existing snapshot or creates an empty store when the file is absent. */
  public static async open(filePath: string): Promise<JsonContextStore> {
    let snapshot = emptyStoreSnapshot();
    try {
      snapshot = parseSnapshot(
        JSON.parse(await readFile(filePath, "utf8")) as unknown,
      );
    } catch (error) {
      if (!isFileMissing(error)) {
        throw error;
      }
    }
    return new JsonContextStore(filePath, snapshot);
  }

  protected override async persistBeforeCommit(
    snapshot: ContextStoreSnapshot,
  ): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(
        temporaryPath,
        `${JSON.stringify(snapshot, null, 2)}\n`,
        "utf8",
      );
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

function isFileMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}
