import {
  EntityNotFoundError,
  ObservationMismatchError,
  ToolProtocolError,
} from "../errors.js";
import type { ToolCallBlock } from "../model/block.js";
import type { Clock, IdGenerator, ObservationId } from "../model/ids.js";
import type {
  NewToolObservation,
  ToolObservation,
} from "../model/tool-observation.js";
import type { ContextStore, ContextStoreView } from "../store/context-store.js";
import { requestFingerprint } from "./request-fingerprint.js";

/** Creates reusable observations and verifies compatibility before call binding. */
export class ObservationService {
  public constructor(
    private readonly store: ContextStore,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  /** Persists an immutable Observation using a canonical request fingerprint. */
  public async record(input: NewToolObservation): Promise<ToolObservation> {
    const observation: ToolObservation = {
      id: this.ids.next("observation"),
      requestFingerprint: requestFingerprint(input),
      content: structuredClone(input.content),
      resultKind: input.resultKind,
      provenance: structuredClone(input.provenance),
      createdAt: this.clock.now(),
    };
    return this.store.transaction(async (tx) => {
      tx.insertObservation(observation);
      return observation;
    });
  }

  /** Reads an Observation or throws ENTITY_NOT_FOUND. */
  public async get(id: ObservationId): Promise<ToolObservation> {
    return this.store.read(async (view) => {
      const observation = view.getObservation(id);
      if (observation === undefined)
        throw new EntityNotFoundError("observation", id);
      return observation;
    });
  }

  /** Rejects non-synthetic Observations whose request fingerprint differs. */
  public assertCompatible(
    view: ContextStoreView,
    call: ToolCallBlock,
    observationId: ObservationId,
  ): void {
    const observation = view.getObservation(observationId);
    if (observation === undefined)
      throw new EntityNotFoundError("observation", observationId);
    if (
      observation.provenance.kind === "synthetic" ||
      observation.provenance.kind === "context-control"
    ) {
      return;
    }
    const expected = requestFingerprint({
      toolName: call.toolName,
      arguments: call.arguments,
      toolRevision: call.toolRevision,
      ...(call.environmentIdentity === undefined
        ? {}
        : { environmentIdentity: call.environmentIdentity }),
    });
    if (observation.requestFingerprint !== expected) {
      throw new ObservationMismatchError(
        call.callId,
        expected,
        observation.requestFingerprint,
      );
    }
  }

  /** Resolves one Tool Call from a Revision or throws TOOL_PROTOCOL_ERROR. */
  public findCall(
    view: ContextStoreView,
    revisionId: string,
    callId: string,
  ): ToolCallBlock {
    const revision = view.getRevision(revisionId);
    const call = revision?.blockIds
      .map((id) => view.getBlock(id))
      .find(
        (block): block is ToolCallBlock =>
          block?.kind === "tool-call" && block.callId === callId,
      );
    if (call === undefined) {
      throw new ToolProtocolError(
        "Tool Call is absent from the branch Context.",
        {
          revisionId,
          callId,
        },
      );
    }
    return call;
  }
}

/** Resolves a Tool Call that was produced by a Model Call of this Run. */
export function findToolCallInRun(
  view: ContextStoreView,
  runId: string,
  callId: string,
): ToolCallBlock | undefined {
  if (view.getRun(runId) === undefined) return undefined;
  for (const modelCall of view.listModelCallsByRun(runId)) {
    for (const blockId of modelCall.outputBlockIds) {
      const block = view.getBlock(blockId);
      if (block?.kind === "tool-call" && block.callId === callId) {
        return block;
      }
    }
  }
  return undefined;
}
