import { randomUUID } from "node:crypto";
import { PRIVATE_AUTH_CONFIG, type AuthConfig } from "./auth-config.js";
import { encryptPassword } from "./crypto.js";
import { ChangyanAuthError, ChangyanError } from "./errors.js";
import { Session } from "./session.js";
import { SsoSession } from "./sso-session.js";
import type { CaptchaChallenge, CaptchaSeccode, LoginOptions } from "./types.js";

const SSO_BASE_URL = "https://open.changyan.com";
const CAPTCHA_BASE_URL = "https://captcha.changyan.com";

export interface ChangyanAuthResult {
  sso: SsoSession;
  changyan: Session;
}

interface SsoGrant {
  tgt: string;
  at: string;
  userId: string;
  loginName?: string;
}

interface TokenGrant extends SsoGrant {
  token: string;
  expireIn: number | string;
}

export class AuthClient {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(
    readonly authConfig: AuthConfig = PRIVATE_AUTH_CONFIG,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {
    this.fetchImpl = fetchImpl;
  }

  async login(options: LoginOptions): Promise<ChangyanAuthResult> {
    if (!options.username) throw new Error("Changyan username must not be empty");
    if (!options.password && !options.encryptedPassword) {
      throw new Error("Changyan password or encryptedPassword is required");
    }
    const policy = await this.captchaPolicy();
    let seccode: CaptchaSeccode | undefined;
    if (!policy.notCheckCaptcha) {
      if (!options.captchaSolver) {
        throw new ChangyanAuthError("本次登录需要极验；请传入 captchaSolver。", "captcha_required");
      }
      const challenge = randomUUID();
      const input: CaptchaChallenge = {
        captchaId: policy.captchaId,
        challenge,
        loadUrl: `${CAPTCHA_BASE_URL}/captcha/api/load`,
        verifyUrl: `${CAPTCHA_BASE_URL}/captcha/api/verify`,
        apiServers: policy.apiServers,
        staticServers: policy.staticServers,
      };
      seccode = await options.captchaSolver(input);
    }

    const password = options.encryptedPassword ?? encryptPassword(options.password!);
    const login = await this.sso<SsoGrant>({
      encode: "true",
      method: "sso.login.account.v2",
      captchaType: policy.captchaType,
      ...this.clientIdentity(),
      ...this.networkIdentity({ mac: true }),
      needToken: "false",
      ...this.extendedDeviceIdentity(),
      password,
      ncetAppId: "",
      encodeType: "R2/P",
      ...(seccode ? { thirdCaptchaParam: compactJson({
        captcha_output: seccode.captchaOutput,
        gen_time: seccode.genTime,
        lot_number: seccode.lotNumber,
        pass_token: seccode.passToken,
      }) } : {}),
      useAreaExamNo: "false",
      ...this.platformIdentity(),
      key: "auto",
      username: options.username,
    });
    return this.tokenResult(await this.createToken(login.tgt), login);
  }

  async renew(sso: SsoSession): Promise<ChangyanAuthResult> {
    return this.tokenResult(await this.createToken(sso.tgt), sso);
  }

  ensureFresh(
    sso: SsoSession,
    session: Session,
    minimumValidityMs = 5 * 60_000,
  ): Promise<ChangyanAuthResult> {
    if (session.expiresAt && Date.parse(session.expiresAt) - Date.now() > minimumValidityMs) {
      return Promise.resolve({ sso, changyan: session });
    }
    return this.renew(sso);
  }

  /** Refresh the canonical grant for the Zhixue CAS audience. */
  async extendForZhixue(sso: SsoSession): Promise<SsoSession> {
    const grant = await this.sso<SsoGrant>({
      tgt: sso.tgt,
      method: "sso.extend.tgt",
      ...this.platformIdentity(this.authConfig.zhixue.ssoAppId),
      ...this.clientIdentity(),
      ...this.networkIdentity(),
      ...this.extendedDeviceIdentity(),
    });
    return toSsoSession(grant, sso);
  }

  private createToken(tgt: string): Promise<TokenGrant> {
    return this.sso<TokenGrant>({
      tgt,
      method: "sso.create.token",
      ...this.clientIdentity(),
      ...this.networkIdentity({ mac: true }),
      ...this.extendedDeviceIdentity(),
      ncetAppId: "",
      scope: "openapi apigateway",
      ...this.platformIdentity(),
    });
  }

  private tokenResult(token: TokenGrant, fallback: SsoGrant | SsoSession): ChangyanAuthResult {
    const now = Date.now();
    const expiresIn = Number(token.expireIn);
    if (!Number.isFinite(expiresIn)) throw new ChangyanError("SSO token response has invalid expireIn");
    return {
      sso: toSsoSession(token, fallback),
      changyan: new Session({
        token: token.token,
        userId: token.userId || fallback.userId,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + expiresIn * 1000).toISOString(),
      }, this.authConfig),
    };
  }

  private async captchaPolicy(): Promise<{
    captchaId: string;
    captchaType: string;
    notCheckCaptcha: boolean;
    apiServers: string[];
    staticServers: string[];
  }> {
    const data = await this.sso<{ captchaConf: string }>({
      method: "sso.get.captcha.type",
      ncetAppId: "",
      needCaptchaUrl: "false",
      ...this.platformIdentity(),
      ...this.clientIdentity(),
      ...this.networkIdentity({ mac: true }),
    });
    const conf = JSON.parse(data.captchaConf) as {
      gt: string;
      captchaType: string;
      notCheckCaptcha: string | boolean;
      apiServers?: string[];
      staticServers?: string[];
    };
    return {
      captchaId: conf.gt,
      captchaType: conf.captchaType,
      notCheckCaptcha: String(conf.notCheckCaptcha) === "true",
      apiServers: conf.apiServers ?? ["captcha.changyan.com/captcha/api"],
      staticServers: conf.staticServers ?? ["captcha.changyan.com/captcha/static"],
    };
  }

  private async sso<T>(form: Record<string, string>): Promise<T> {
    const response = await this.fetchImpl(`${SSO_BASE_URL}/sso/v1/api`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": this.authConfig.sso.httpUserAgent,
      },
      body: new URLSearchParams(form),
    });
    const envelope = await response.json() as { code?: string; data?: T; message?: string };
    if (!response.ok || envelope.code !== "success" || envelope.data === undefined) {
      throw new ChangyanError(envelope.message || "SSO request failed", envelope.code, response.status);
    }
    return envelope.data;
  }

  private clientIdentity(): Record<string, string> {
    return {
      userAgent: this.authConfig.sso.userAgent,
      userProxy: "false",
      deviceId: this.authConfig.device.id,
      deviceName: this.authConfig.sso.deviceName,
    };
  }

  private networkIdentity(options: { mac?: boolean } = {}): Record<string, string> {
    return {
      ...(options.mac ? { mac: this.authConfig.device.mac } : {}),
      networkState: this.authConfig.device.network,
    };
  }

  private extendedDeviceIdentity(): Record<string, string> {
    return { extInfo: compactJson({ deviceId: this.authConfig.device.id }) };
  }

  private platformIdentity(appId = this.authConfig.sso.id): Record<string, string> {
    return { appId, osType: "android", client: "android" };
  }
}

function toSsoSession(grant: SsoGrant, fallback: SsoGrant | SsoSession): SsoSession {
  return new SsoSession({
    tgt: grant.tgt || fallback.tgt,
    at: grant.at || fallback.at,
    userId: grant.userId || fallback.userId,
    ...(grant.loginName || fallback.loginName ? { loginName: grant.loginName || fallback.loginName } : {}),
  });
}

function compactJson(value: object): string {
  return JSON.stringify(value);
}
