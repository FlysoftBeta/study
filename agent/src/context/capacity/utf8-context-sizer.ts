import type { ProviderMessage } from "../provider/provider-message.js";
import { canonicalJson } from "../tool/request-fingerprint.js";
import type { ContextSizer, ContextMeasurement } from "./context-sizer.js";

const MESSAGE_OVERHEAD_UNITS = 12;
const UTF8_BYTES_PER_UNIT = 3;

/**
 * Conservative deterministic estimator: every message costs 12 fixed units,
 * plus one unit per started group of three UTF-8 bytes in its wire payload.
 */
export class Utf8ContextSizer implements ContextSizer {
  public readonly id = "utf8-bytes-v1";

  public async measure(
    input: Parameters<ContextSizer["measure"]>[0],
  ): Promise<ContextMeasurement> {
    const byBlock = new Map(input.blocks.map((block) => [block.id, 0]));
    let totalUnits = 0;
    for (const message of input.messages) {
      const units =
        MESSAGE_OVERHEAD_UNITS +
        Math.ceil(utf8Bytes(messagePayload(message)) / UTF8_BYTES_PER_UNIT);
      totalUnits += units;
      const first = message.sourceBlockIds[0];
      if (first !== undefined)
        byBlock.set(first, (byBlock.get(first) ?? 0) + units);
    }
    return {
      sizerId: this.id,
      totalUnits,
      blockUnits: input.blocks.map((block) => ({
        blockId: block.id,
        units: byBlock.get(block.id) ?? 0,
      })),
    };
  }
}

function messagePayload(message: ProviderMessage): string {
  switch (message.role) {
    case "system":
    case "developer":
    case "user":
      return `${message.role}:${message.content}`;
    case "assistant":
      return "content" in message
        ? `assistant:${message.content}`
        : `assistant-tool:${canonicalJson(message.toolCall)}`;
    case "tool":
      return `tool:${message.callId}:${message.resultKind}:${canonicalJson(
        message.content,
      )}`;
  }
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
