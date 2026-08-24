import { randomUUID } from "node:crypto";
import { gatewaySignatureWithAppId } from "./crypto.js";
import { ChangyanAuthError, ChangyanError } from "./errors.js";
import type { Session } from "./session.js";
import { StudyClient } from "./study-client.js";
import type { APIClientOptions } from "./types.js";

const GATEWAY_BASE_URL = "https://xktptapi.changyan.com";

export interface GatewayRequest {
  method?: "GET" | "POST";
  path: string;
  groupId: string;
  query?: Record<string, string | number | undefined>;
  form?: Record<string, string | number | undefined>;
}

export class APIClient {
  readonly gatewayUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly nonce: () => string;
  private studyClient?: StudyClient;

  constructor(readonly session: Session, options: APIClientOptions = {}) {
    this.gatewayUrl = (options.gatewayUrl ?? GATEWAY_BASE_URL).replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.now = options.now ?? Date.now;
    this.nonce = options.nonce ?? randomUUID;
  }

  get study(): StudyClient {
    this.studyClient ??= new StudyClient(this);
    return this.studyClient;
  }

  async gateway<T>(request: GatewayRequest): Promise<T> {
    const method = request.method ?? "GET";
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) query.append(key, String(value));
    }
    const pathWithQuery = query.size ? `${request.path}?${query}` : request.path;
    const timestamp = String(this.now());
    const nonce = this.nonce();
    const { gateway, device } = this.session.authConfig;
    const headers: Record<string, string> = {
      "User-Agent": gateway.userAgent,
      "S-Auth-Version": "1",
      "S-SDK-Version": gateway.sdkVersion,
      "S-Auth-Stage": gateway.stage,
      "S-Auth-AppId": gateway.appId,
      "S-Auth-Timestamp": timestamp,
      "S-Auth-Nonce": nonce,
      "S-Auth-GroupId": request.groupId,
      "S-Auth-Token": this.session.token,
      "S-Token-UserId": this.session.userId,
      "S-Auth-DeviceId": device.id,
      "S-Auth-ClientType": "android",
      "S-Auth-Mac": device.mac,
      "sucUserToken": this.session.token,
      "sucClientType": "android",
      "sucOriginAppKey": gateway.appId,
      "sucAccessIp": device.accessIp,
      "sucAccessDeviceId": device.id,
      "kt-platform": "2",
      "kt-sn": device.serialNumber,
      "S-Auth-Signature": gatewaySignatureWithAppId(
        gateway.secret, gateway.appId, pathWithQuery, nonce, timestamp,
      ),
    };
    let body: URLSearchParams | undefined;
    if (method === "POST" && request.form) {
      body = new URLSearchParams();
      for (const [key, value] of Object.entries(request.form)) {
        if (value !== undefined) body.append(key, String(value));
      }
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    const response = await this.fetchImpl(`${this.gatewayUrl}${pathWithQuery}`, {
      method,
      headers,
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let envelope: { code?: number | string; message?: string; data?: T };
    try {
      envelope = JSON.parse(text) as typeof envelope;
    } catch {
      throw new ChangyanError(`Gateway returned non-JSON: ${text.slice(0, 200)}`, undefined, response.status);
    }
    if (envelope.code === 401 || envelope.code === "401") {
      throw new ChangyanAuthError(envelope.message, envelope.code);
    }
    if (!response.ok || Number(envelope.code) !== 200) {
      throw new ChangyanError(envelope.message ?? "Gateway request failed", envelope.code, response.status);
    }
    return envelope.data as T;
  }

  fetch(url: string | URL, init?: RequestInit): Promise<Response> {
    return this.fetchImpl(url, init);
  }
}
