import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ContextInvariantError } from "../errors.js";
import type { ModelCall, Run } from "../model/execution.js";
import type { ContextStoreSnapshot } from "./context-store.js";
import { emptyStoreSnapshot } from "./context-store.js";
import {
  InMemoryContextStore,
  validateStoreSnapshot,
} from "./in-memory-context-store.js";

type LegacyRun = Omit<Run, "cancellationReason">;
type LegacyModelCall = Omit<ModelCall, "cancellationReason">;
type LegacyContextStoreSnapshot = Omit<
  ContextStoreSnapshot,
  "schemaVersion" | "runs" | "modelCalls"
> & {
  readonly schemaVersion: 1;
  readonly runs: readonly LegacyRun[];
  readonly modelCalls: readonly LegacyModelCall[];
};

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
  const candidate = value as Partial<
    Record<keyof ContextStoreSnapshot, unknown>
  >;
  if (candidate.schemaVersion !== 1 && candidate.schemaVersion !== 2) {
    throw new ContextInvariantError("Unsupported JSON store schema version.", {
      schemaVersion: candidate.schemaVersion,
    });
  }
  const requiredArrays: readonly (keyof ContextStoreSnapshot)[] = [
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
  if (requiredArrays.some((key) => !Array.isArray(candidate[key]))) {
    throw new ContextInvariantError(
      "JSON store snapshot is missing an entity collection.",
    );
  }
  const snapshot =
    candidate.schemaVersion === 1
      ? migrateVersionOne(candidate as unknown as LegacyContextStoreSnapshot)
      : (candidate as unknown as ContextStoreSnapshot);
  validateStoreSnapshot(snapshot);
  return snapshot;
}

/** Adds explicit cancellation metadata that schemaVersion 1 could not retain. */
function migrateVersionOne(
  snapshot: LegacyContextStoreSnapshot,
): ContextStoreSnapshot {
  return {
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
