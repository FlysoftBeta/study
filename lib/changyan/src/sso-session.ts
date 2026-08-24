import { readFile } from "node:fs/promises";
import type { SsoSessionData } from "./types.js";

export class SsoSession implements SsoSessionData {
  readonly tgt: string;
  readonly at: string;
  readonly userId: string;
  readonly loginName?: string;

  constructor(input: SsoSessionData) {
    if (!input.tgt || !input.at || !input.userId) {
      throw new Error("SsoSession requires TGT, AT, and userId");
    }
    this.tgt = input.tgt;
    this.at = input.at;
    this.userId = input.userId;
    if (input.loginName) this.loginName = input.loginName;
  }

  toJSON(): SsoSessionData {
    return {
      tgt: this.tgt,
      at: this.at,
      userId: this.userId,
      ...(this.loginName ? { loginName: this.loginName } : {}),
    };
  }

  static from(value: unknown): SsoSession {
    if (!value || typeof value !== "object") throw new Error("SSO session JSON must be an object");
    return new SsoSession(value as SsoSessionData);
  }

  static async fromHar(path: string): Promise<SsoSession> {
    const har = JSON.parse(await readFile(path, "utf8")) as HarFile;
    for (const entry of [...har.log.entries].reverse()) {
      if (new URL(entry.request.url).pathname !== "/sso/v1/api") continue;
      const envelope = parseHarJson(entry) as { code?: string; data?: Partial<SsoSessionData> };
      if (envelope.code === "success" && envelope.data?.tgt && envelope.data.at && envelope.data.userId) {
        return new SsoSession({
          tgt: envelope.data.tgt,
          at: envelope.data.at,
          userId: envelope.data.userId,
          ...(envelope.data.loginName ? { loginName: envelope.data.loginName } : {}),
        });
      }
    }
    throw new Error("HAR does not contain a complete successful SSO response");
  }
}

interface HarFile { log: { entries: HarEntry[] } }
interface HarEntry {
  request: { url: string };
  response: { content?: { text?: string; encoding?: string } };
}

function parseHarJson(entry: HarEntry): unknown {
  const content = entry.response.content ?? {};
  const text = content.encoding === "base64"
    ? Buffer.from(content.text ?? "", "base64").toString("utf8")
    : content.text ?? "";
  return JSON.parse(text);
}
