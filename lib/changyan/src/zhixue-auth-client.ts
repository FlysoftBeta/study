import { randomBytes, randomUUID } from "node:crypto";
import { PRIVATE_AUTH_CONFIG, type AuthConfig } from "./auth-config.js";
import { ChangyanError } from "./errors.js";
import type { SsoSession } from "./sso-session.js";
import { type CasLoginResult, ZhixueSession } from "./zhixue-session.js";

const ZHIXUE_BASE_URL = "https://www.zhixue.com";

export interface ZhixueAuthOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  uuid?: () => string;
  randomHex?: () => string;
}

export class ZhixueAuthClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly randomHex: () => string;

  constructor(
    readonly authConfig: AuthConfig = PRIVATE_AUTH_CONFIG,
    options: ZhixueAuthOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.uuid = options.uuid ?? randomUUID;
    this.randomHex = options.randomHex ?? (() => randomBytes(16).toString("hex"));
  }

  /** Exchange the canonical shared AT directly for a Zhixue CAS JWT. */
  async login(sso: SsoSession, previous?: ZhixueSession): Promise<ZhixueSession> {
    const { result, cookies } = await this.casLogin(sso.at, sso.userId, previous);
    return ZhixueSession.fromLogin(result, cookies, this.authConfig);
  }

  renew(sso: SsoSession, session: ZhixueSession): Promise<ZhixueSession> {
    return this.login(sso, session);
  }

  ensureFresh(
    sso: SsoSession,
    session: ZhixueSession,
    minimumValidityMs = 5 * 60_000,
  ): Promise<ZhixueSession> {
    if (Date.parse(session.expiresAt) - Date.now() > minimumValidityMs) return Promise.resolve(session);
    return this.renew(sso, session);
  }

  private async casLogin(
    accessTicket: string,
    userId: string,
    previous?: ZhixueSession,
  ): Promise<{ result: CasLoginResult; cookies: Record<string, string> }> {
    const timestamp = String(this.now());
    const authGuid = this.uuid();
    const axRequestId = this.uuid().replaceAll("-", "");
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": this.authConfig.zhixue.httpUserAgent,
      deviceId: Buffer.from(this.authConfig.device.zhixueInstallationId).toString("base64"),
      browserVersion: `Android_${this.authConfig.zhixue.version}`,
      channelId: `Android_${this.authConfig.zhixue.channel}`,
      deviceMac: Buffer.from(this.authConfig.device.zhixueDeviceMac).toString("base64"),
      appName: this.authConfig.zhixue.packageName,
      channel: this.authConfig.zhixue.channel,
      resolution: this.authConfig.zhixue.resolution,
      authbizcode: this.authConfig.zhixue.authBizCode,
      authguid: authGuid,
      authtimestamp: timestamp,
      authtoken: this.randomHex(),
      userId: this.authConfig.device.zhixueUserId,
      deviceType: this.authConfig.zhixue.deviceType,
      deviceName: this.authConfig.zhixue.deviceName,
      sucUserToken: previous?.token ?? "",
      sucAccessDeviceId: this.authConfig.device.id,
      sucOriginAppKey: this.authConfig.sso.id,
      "AX-BID": this.authConfig.zhixue.axBusinessId,
      "AX-CTS": timestamp,
      "AX-RID": axRequestId,
      "AX-SIGN": this.randomHex(),
      ...cookieHeader(previous?.cookies),
    };
    const response = await this.fetchImpl(`${ZHIXUE_BASE_URL}/container/app/login/casLogin`, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        at: accessTicket,
        loginType: "",
        tokenTimeout: "0",
        userId,
        autoLogin: "true",
      }),
    });
    const envelope = await response.json() as {
      errorCode?: number;
      errorInfo?: string;
      result?: CasLoginResult;
    };
    if (!response.ok || envelope.errorCode !== 0 || !envelope.result?.token) {
      throw new ChangyanError(envelope.errorInfo ?? "Zhixue CAS login failed", envelope.errorCode, response.status);
    }
    return {
      result: envelope.result,
      cookies: { ...(previous?.cookies ?? {}), ...responseCookies(response.headers) },
    };
  }
}

function cookieHeader(cookies?: Record<string, string>): Record<string, string> {
  if (!cookies || !Object.keys(cookies).length) return {};
  return { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ") };
}

function responseCookies(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  const values = headers.getSetCookie();
  for (const value of values) {
    const pair = value.split(";", 1)[0];
    const separator = pair?.indexOf("=") ?? -1;
    if (pair && separator > 0) result[pair.slice(0, separator)] = pair.slice(separator + 1);
  }
  return result;
}
