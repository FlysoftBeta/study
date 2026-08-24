#!/usr/bin/env node
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, stringArg } from "./args.js";

type Schema = string | { [key: string]: Schema } | Schema[];

function primitive(value: unknown): string {
  if (value === null) return "null";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function variants(values: Schema[]): Schema {
  const distinct = new Map(values.map((value) => [JSON.stringify(value), value]));
  if (distinct.size === 0) return "unknown";
  if (distinct.size === 1) return [...distinct.values()][0] ?? "unknown";
  const entries = [...distinct.values()];
  if (entries.every((value) => typeof value === "string")) {
    return [...new Set((entries as string[]).flatMap((value) => value.split("|")))]
      .sort()
      .join("|");
  }
  const arrays = entries.filter((value): value is Schema[] => Array.isArray(value));
  if (arrays.length === entries.length) {
    const items = arrays.flatMap((value) => value);
    return [items.length > 0 ? variants(items) : "unknown"];
  }
  const objects = entries.filter(
    (value): value is { [key: string]: Schema } =>
      typeof value === "object" && value !== null && !Array.isArray(value),
  );
  if (objects.length === entries.length) {
    const keys = new Set(objects.flatMap((value) => Object.keys(value)));
    return Object.fromEntries(
      [...keys].sort().map((key) => [
        key,
        variants(objects.map((value) => value[key] ?? "undefined")),
      ]),
    );
  }
  return { "oneOf[]": entries as Schema[] };
}

function schema(value: unknown, depth = 0): Schema {
  if (depth >= 7 && value && typeof value === "object") return "object";
  if (Array.isArray(value)) return [variants(value.map((item) => schema(item, depth + 1)))];
  if (!value || typeof value !== "object") return primitive(value);
  const entries = Object.entries(value as Record<string, unknown>);
  const numericKeys = entries.filter(([key]) => /^\d{10,}$/.test(key));
  if (entries.length > 3 && numericKeys.length === entries.length) {
    return { "<id>": variants(entries.map(([, child]) => schema(child, depth + 1))) };
  }
  return Object.fromEntries(entries.map(([key, child]) => [key, schema(child, depth + 1)]));
}

interface EndpointSummary {
  method: string;
  path: string;
  request: Schema;
  response: Schema;
}

const args = parseArgs();
const input = resolve(
  stringArg(args, "in") ?? "discoveries/questionbase-packets.md",
);
const output = resolve(
  stringArg(args, "out") ?? "discoveries/questionbase-schema.compact.json",
);
const markdown = await readFile(input, "utf8");
const blocks = [...markdown.matchAll(/```(?:\w+)?\n([\s\S]*?)\n```/g)].map(
  (match) => match[1] ?? "",
);
const endpoints: EndpointSummary[] = [];

for (const block of blocks) {
  const match = block.match(
    /^fetch\("([^"]+)",\s*([\s\S]*?)\n\}\);\s*\n+([\s\S]*)$/,
  );
  if (!match?.[1] || !match[2] || !match[3]) continue;
  const options = JSON.parse(`${match[2]}\n}`) as { method: string; body: string | null };
  const response = JSON.parse(match[3]) as unknown;
  const request = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
  endpoints.push({
    method: options.method,
    path: new URL(match[1]).pathname,
    request: schema(request),
    response: schema(response),
  });
}

const document = {
  format: "xinjiaoyu-packet-schema/v1",
  generatedAt: new Date().toISOString(),
  sourceBytes: Buffer.byteLength(markdown),
  endpointCount: endpoints.length,
  note: "Repeated array items and dynamic question-id maps are structurally merged; headers and values are omitted.",
  endpoints,
};
const temporary = `${output}.${process.pid}.tmp`;
await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`);
await rename(temporary, output);
console.log(`已将 ${document.sourceBytes} bytes 压缩为 ${output}（${endpoints.length} 个端点）。`);
