import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { APIClient } from "./api-client.js";
import { PRIVATE_AUTH_CONFIG, type AuthConfig } from "./auth-config.js";
import type { APIClientOptions, SessionData } from "./types.js";

export class Session implements SessionData {
  readonly token: string;
  readonly userId: string;
  readonly expiresAt?: string;
  readonly createdAt?: string;

  constructor(input: SessionData, readonly authConfig: AuthConfig = PRIVATE_AUTH_CONFIG) {
    if (!input.token || !input.userId) throw new Error("Session requires token and userId");
    this.token = input.token;
    this.userId = input.userId;
    if (input.expiresAt) this.expiresAt = input.expiresAt;
    if (input.createdAt) this.createdAt = input.createdAt;
  }

  get isExpired(): boolean {
    return this.expiresAt ? Date.now() >= Date.parse(this.expiresAt) : false;
  }

  api(options: APIClientOptions = {}): APIClient {
    return new APIClient(this, options);
  }

  toJSON(): SessionData {
    return {
      token: this.token,
      userId: this.userId,
      ...(this.expiresAt ? { expiresAt: this.expiresAt } : {}),
      ...(this.createdAt ? { createdAt: this.createdAt } : {}),
    };
  }

  async save(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }

  static from(value: unknown, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Session {
    if (!value || typeof value !== "object") throw new Error("Session JSON must be an object");
    return new Session(value as SessionData, authConfig);
  }

  static async load(path: string, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Promise<Session> {
    return Session.from(JSON.parse(await readFile(path, "utf8")), authConfig);
  }

  /** Recover a short-lived API session from a private Charles/Chrome HAR capture. */
  static async fromHar(path: string, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Promise<Session> {
    const har = JSON.parse(await readFile(path, "utf8")) as HarFile;
    let login: HarEntry | undefined;
    let token: HarEntry | undefined;
    for (const entry of har.log.entries) {
      const method = new URLSearchParams(entry.request.postData?.text ?? "").get("method");
      if (method === "sso.login.account.v2") login = entry;
      if (method === "sso.create.token") token = entry;
    }
    if (!token) throw new Error("HAR does not contain sso.create.token");
    const tokenBody = parseHarJson(token) as {
      data?: { token?: string; expireIn?: number };
    };
    const loginBody = login ? parseHarJson(login) as { data?: { userId?: string } } : undefined;
    const apiToken = tokenBody.data?.token;
    const userId = loginBody?.data?.userId;
    if (!userId) throw new Error("HAR login response has no userId");
    if (!apiToken) throw new Error("HAR create-token response has no token");
    const createdAt = token.startedDateTime;
    const expiresAt = tokenBody.data?.expireIn
      ? new Date(Date.parse(createdAt) + tokenBody.data.expireIn * 1000).toISOString()
      : undefined;
    return new Session({
      token: apiToken,
      userId,
      createdAt,
      ...(expiresAt ? { expiresAt } : {}),
    }, authConfig);
  }
}

interface HarFile { log: { entries: HarEntry[] } }
interface HarEntry {
  startedDateTime: string;
  request: { postData?: { text?: string } };
  response: { content?: { text?: string; encoding?: string } };
}

function parseHarJson(entry: HarEntry): unknown {
  const content = entry.response.content ?? {};
  const text = content.encoding === "base64"
    ? Buffer.from(content.text ?? "", "base64").toString("utf8")
    : content.text ?? "";
  return JSON.parse(text);
}
