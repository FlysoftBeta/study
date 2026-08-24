import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { APIClient } from "./client.js";
import type { APIClientOptions, SessionData, SessionInit } from "./types.js";

/** Authentication state shared by browser login and direct API usage. */
export class Session implements SessionData {
  readonly token: string;
  readonly accessToken: string;
  readonly cookie?: string;
  readonly clientSessionId?: string;
  readonly safeCode?: string;
  readonly userAgent?: string;
  readonly acceptLanguage?: string;
  readonly secChUa?: string;
  readonly secChUaMobile?: string;
  readonly secChUaPlatform?: string;
  readonly capturedAt?: string;

  constructor(input: SessionInit) {
    this.token = String(input.token ?? input.authorization ?? "").replace(/^JBY\s+/i, "");
    this.accessToken = String(input.accessToken ?? input.accesstoken ?? "");
    if (!this.token || !this.accessToken) {
      throw new Error("Session requires authorization/token and accessToken");
    }
    const optional = (key: keyof SessionInit): string | undefined => {
      const value = input[key];
      return typeof value === "string" && value ? value : undefined;
    };
    const cookie = optional("cookie");
    const clientSessionId = optional("clientSessionId");
    const safeCode = optional("safeCode");
    const userAgent = optional("userAgent");
    const acceptLanguage = optional("acceptLanguage");
    const secChUa = optional("secChUa");
    const secChUaMobile = optional("secChUaMobile");
    const secChUaPlatform = optional("secChUaPlatform");
    const capturedAt = optional("capturedAt");
    if (cookie) this.cookie = cookie;
    if (clientSessionId) this.clientSessionId = clientSessionId;
    if (safeCode) this.safeCode = safeCode;
    if (userAgent) this.userAgent = userAgent;
    if (acceptLanguage) this.acceptLanguage = acceptLanguage;
    if (secChUa) this.secChUa = secChUa;
    if (secChUaMobile) this.secChUaMobile = secChUaMobile;
    if (secChUaPlatform) this.secChUaPlatform = secChUaPlatform;
    if (capturedAt) this.capturedAt = capturedAt;
  }

  get authorization(): string {
    return `JBY ${this.token}`;
  }

  /** Create an API client bound to this session. */
  api(options: APIClientOptions = {}): APIClient {
    return new APIClient(this, options);
  }

  toJSON(): SessionData {
    return {
      token: this.token,
      accessToken: this.accessToken,
      ...(this.cookie ? { cookie: this.cookie } : {}),
      ...(this.clientSessionId ? { clientSessionId: this.clientSessionId } : {}),
      ...(this.safeCode ? { safeCode: this.safeCode } : {}),
      ...(this.userAgent ? { userAgent: this.userAgent } : {}),
      ...(this.acceptLanguage ? { acceptLanguage: this.acceptLanguage } : {}),
      ...(this.secChUa ? { secChUa: this.secChUa } : {}),
      ...(this.secChUaMobile ? { secChUaMobile: this.secChUaMobile } : {}),
      ...(this.secChUaPlatform ? { secChUaPlatform: this.secChUaPlatform } : {}),
      ...(this.capturedAt ? { capturedAt: this.capturedAt } : {}),
    };
  }

  async save(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }

  static from(value: unknown): Session {
    if (!value || typeof value !== "object") throw new Error("Session JSON must be an object");
    return new Session(value as SessionInit);
  }

  static async load(path: string): Promise<Session> {
    return Session.from(JSON.parse(await readFile(path, "utf8")));
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): Session | undefined {
    const token = env.XINJIAOYU_TOKEN;
    const accessToken = env.XINJIAOYU_ACCESS_TOKEN;
    return token && accessToken ? new Session({
      token,
      accessToken,
      ...(env.XINJIAOYU_COOKIE ? { cookie: env.XINJIAOYU_COOKIE } : {}),
      ...(env.XINJIAOYU_CLIENT_SESSION_ID
        ? { clientSessionId: env.XINJIAOYU_CLIENT_SESSION_ID }
        : {}),
      ...(env.XINJIAOYU_SAFE_CODE ? { safeCode: env.XINJIAOYU_SAFE_CODE } : {}),
      ...(env.XINJIAOYU_USER_AGENT ? { userAgent: env.XINJIAOYU_USER_AGENT } : {}),
      ...(env.XINJIAOYU_ACCEPT_LANGUAGE
        ? { acceptLanguage: env.XINJIAOYU_ACCEPT_LANGUAGE }
        : {}),
      ...(env.XINJIAOYU_SEC_CH_UA ? { secChUa: env.XINJIAOYU_SEC_CH_UA } : {}),
      ...(env.XINJIAOYU_SEC_CH_UA_MOBILE
        ? { secChUaMobile: env.XINJIAOYU_SEC_CH_UA_MOBILE }
        : {}),
      ...(env.XINJIAOYU_SEC_CH_UA_PLATFORM
        ? { secChUaPlatform: env.XINJIAOYU_SEC_CH_UA_PLATFORM }
        : {}),
    }) : undefined;
  }
}
