import {
  CLIENT,
  createClientSession,
  createHandshakeEncrypt,
  createRequestEncrypt,
  decryptSafeCode,
} from "./crypto.js";
import { XinjiaoyuAuthError, XinjiaoyuError } from "./errors.js";
import { DEFAULT_RATE_LIMIT, RateLimiter, sleep } from "./rate-limiter.js";
import { SubjectsResource } from "./resources.js";
import type { Session } from "./session.js";
import type { APIClientOptions, RateLimitOptions } from "./types.js";

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

interface ApiEnvelope<T> {
  code: number;
  data: T;
  msg: string | null;
}

export class APIClient {
  readonly baseUrl: string;
  readonly stageId: string;
  readonly rateLimit: RateLimitOptions;
  readonly userId: string | undefined;
  readonly schoolId: string | undefined;

  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly limiter: RateLimiter;
  private readonly clientSessionId: string;
  private safeCodePromise: Promise<string> | undefined;
  private subjectsResource: SubjectsResource | undefined;

  constructor(
    private readonly session: Session,
    options: APIClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? "https://www.xinjiaoyu.com").replace(/\/$/, "");
    this.stageId = options.stageId ?? "10000";
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.rateLimit = { ...DEFAULT_RATE_LIMIT, ...options.rateLimit };
    this.limiter = new RateLimiter(this.rateLimit);
    this.clientSessionId = session.clientSessionId ?? createClientSession();
    if (session.safeCode) this.safeCodePromise = Promise.resolve(session.safeCode);
    const identity = decodeIdentity(session.token);
    this.userId = identity.userId;
    this.schoolId = identity.schoolId;
  }

  /** Lazily exposes subjects; no request is made until a child getter/method is awaited. */
  get subjects(): SubjectsResource {
    this.subjectsResource ??= new SubjectsResource(this);
    return this.subjectsResource;
  }

  async get<T>(path: string, query?: Record<string, unknown>): Promise<T> {
    return this.request<T>("GET", path, query);
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
  ): Promise<T> {
    const safeCode = await this.getSafeCode();
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.rateLimit.maxRetries; attempt += 1) {
      try {
        const response = await this.limiter.schedule(async () => {
          const timestamp = Date.now();
          const url = new URL(path, this.baseUrl);
          if (method === "GET" && payload && typeof payload === "object") {
            for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
              if (value !== undefined && value !== null) {
                url.searchParams.set(key, String(value));
              }
            }
          }

          return this.fetchImpl(url, {
            method,
            headers: this.headers(timestamp, safeCode, method === "POST"),
            ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
          });
        });

        if (RETRYABLE_STATUS.has(response.status)) {
          throw new RetryableError(`HTTP ${response.status}`, response.status);
        }

        const envelope = (await response.json()) as ApiEnvelope<T>;
        if (envelope.code === 416 || envelope.code === 401) {
          throw new XinjiaoyuAuthError(envelope.msg ?? undefined, envelope.code);
        }
        if (envelope.code === 429 || envelope.code >= 500) {
          throw new RetryableError(envelope.msg ?? `API ${envelope.code}`, response.status);
        }
        if (!response.ok || envelope.code !== 200) {
          throw new XinjiaoyuError(
            envelope.msg ?? `新教育 API 请求失败 (${envelope.code})`,
            envelope.code,
            response.status,
          );
        }
        return envelope.data;
      } catch (error) {
        if (error instanceof XinjiaoyuAuthError || error instanceof XinjiaoyuError) throw error;
        lastError = error;
        if (attempt >= this.rateLimit.maxRetries) break;
        const delay = this.rateLimit.retryBaseMs * 2 ** attempt + Math.floor(Math.random() * 500);
        await sleep(delay);
      }
    }

    throw new XinjiaoyuError(
      `请求在 ${this.rateLimit.maxRetries + 1} 次尝试后失败: ${String(lastError)}`,
    );
  }

  private headers(timestamp: number, safeCode: string, json: boolean): Record<string, string> {
    return {
      accept: "application/json, text/plain, */*",
      ...(this.session.acceptLanguage ? { "accept-language": this.session.acceptLanguage } : {}),
      ...(json ? { "content-type": "application/json" } : {}),
      authorization: this.session.authorization,
      accesstoken: this.session.accessToken,
      ...(this.session.cookie ? { cookie: this.session.cookie } : {}),
      client: CLIENT,
      clientsession: this.clientSessionId,
      device: "pc",
      devicetype: "Chrome",
      platformtype: "1",
      referer: `${this.baseUrl}/teacher/question_base_paper/selectNew`,
      ...(this.session.secChUa ? { "sec-ch-ua": this.session.secChUa } : {}),
      ...(this.session.secChUaMobile ? { "sec-ch-ua-mobile": this.session.secChUaMobile } : {}),
      ...(this.session.secChUaPlatform ? { "sec-ch-ua-platform": this.session.secChUaPlatform } : {}),
      t: String(timestamp),
      encrypt: createRequestEncrypt(safeCode, this.clientSessionId, timestamp),
      ...(this.session.userAgent ? { "user-agent": this.session.userAgent } : {}),
    };
  }

  private getSafeCode(): Promise<string> {
    this.safeCodePromise ??= this.fetchSafeCode();
    return this.safeCodePromise;
  }

  private async fetchSafeCode(): Promise<string> {
    return this.limiter.schedule(async () => {
      const timestamp = Date.now();
      const url = new URL("/api/v3/server_system/system/code", this.baseUrl);
      url.search = new URLSearchParams({
        clientSessionId: this.clientSessionId,
        t: String(timestamp),
        client: CLIENT,
        encrypt: createHandshakeEncrypt(this.clientSessionId, timestamp),
      }).toString();
      const response = await this.fetchImpl(url, {
        headers: {
          accept: "application/json, text/plain, */*",
          client: CLIENT,
          clientsession: this.clientSessionId,
          device: "pc",
          devicetype: "Chrome",
          platformtype: "1",
        },
      });
      const envelope = (await response.json()) as ApiEnvelope<string>;
      if (!response.ok || envelope.code !== 200 || typeof envelope.data !== "string") {
        throw new XinjiaoyuError(
          envelope.msg ?? "无法建立新教育签名会话",
          envelope.code,
          response.status,
        );
      }
      return decryptSafeCode(envelope.data);
    });
  }
}

function decodeIdentity(token: string): { userId?: string; schoolId?: string } {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
      sub?: string;
    };
    const subject = JSON.parse(payload.sub ?? "{}") as {
      id?: string | number;
      school?: { schoolId?: string | number };
    };
    return {
      ...(subject.id !== undefined ? { userId: String(subject.id) } : {}),
      ...(subject.school?.schoolId !== undefined
        ? { schoolId: String(subject.school.schoolId) }
        : {}),
    };
  } catch {
    return {};
  }
}

class RetryableError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}
