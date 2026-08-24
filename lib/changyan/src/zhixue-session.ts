import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PRIVATE_AUTH_CONFIG, type AuthConfig } from "./auth-config.js";
import type { ZhixueClientOptions, ZhixueSessionData } from "./types.js";
import { ZhixueClient } from "./zhixue-client.js";

export class ZhixueSession implements ZhixueSessionData {
  readonly token: string;
  readonly accountId: string;
  readonly studentId: string;
  readonly studentName?: string;
  readonly classId?: string;
  readonly schoolId?: string;
  readonly gradeCode?: string;
  readonly phaseCode?: string;
  readonly cookies?: Record<string, string>;
  readonly createdAt: string;
  readonly expiresAt: string;

  constructor(input: ZhixueSessionData, readonly authConfig: AuthConfig = PRIVATE_AUTH_CONFIG) {
    if (!input.token || !input.accountId || !input.studentId) {
      throw new Error("ZhixueSession requires token, accountId, and studentId");
    }
    this.token = input.token;
    this.accountId = input.accountId;
    this.studentId = input.studentId;
    this.createdAt = input.createdAt;
    this.expiresAt = input.expiresAt;
    if (input.studentName) this.studentName = input.studentName;
    if (input.classId) this.classId = input.classId;
    if (input.schoolId) this.schoolId = input.schoolId;
    if (input.gradeCode) this.gradeCode = input.gradeCode;
    if (input.phaseCode) this.phaseCode = input.phaseCode;
    if (input.cookies && Object.keys(input.cookies).length) this.cookies = { ...input.cookies };
  }

  get isExpired(): boolean {
    return Date.now() >= Date.parse(this.expiresAt);
  }

  api(options: ZhixueClientOptions = {}): ZhixueClient {
    return new ZhixueClient(this, options);
  }

  toJSON(): ZhixueSessionData {
    return {
      token: this.token,
      accountId: this.accountId,
      studentId: this.studentId,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      ...(this.studentName ? { studentName: this.studentName } : {}),
      ...(this.classId ? { classId: this.classId } : {}),
      ...(this.schoolId ? { schoolId: this.schoolId } : {}),
      ...(this.gradeCode ? { gradeCode: this.gradeCode } : {}),
      ...(this.phaseCode ? { phaseCode: this.phaseCode } : {}),
      ...(this.cookies ? { cookies: { ...this.cookies } } : {}),
    };
  }

  async save(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }

  static from(value: unknown, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): ZhixueSession {
    if (!value || typeof value !== "object") throw new Error("Zhixue session JSON must be an object");
    return new ZhixueSession(value as ZhixueSessionData, authConfig);
  }

  static async load(path: string, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Promise<ZhixueSession> {
    return ZhixueSession.from(JSON.parse(await readFile(path, "utf8")), authConfig);
  }

  static async fromHar(path: string, authConfig: AuthConfig = PRIVATE_AUTH_CONFIG): Promise<ZhixueSession> {
    const har = JSON.parse(await readFile(path, "utf8")) as HarFile;
    const casEntry = har.log.entries.find(
      (entry) => new URL(entry.request.url).pathname === "/container/app/login/casLogin",
    );
    if (!casEntry) throw new Error("HAR does not contain the Zhixue CAS login");
    const cas = parseHarJson(casEntry) as { errorCode?: number; result?: CasLoginResult };
    if (cas.errorCode !== 0 || !cas.result?.token || !cas.result.id) {
      throw new Error("HAR contains an unsuccessful or incomplete Zhixue CAS login");
    }
    return ZhixueSession.fromLogin(cas.result, responseCookies(casEntry.response.headers), authConfig);
  }

  static fromLogin(
    cas: CasLoginResult,
    cookies: Record<string, string> = {},
    authConfig: AuthConfig = PRIVATE_AUTH_CONFIG,
  ): ZhixueSession {
    const children = Array.isArray(cas.childrens) ? cas.childrens : [];
    const child = children.find((item) => item.isChange)
      ?? children[0]
      ?? (cas.role === "student" || cas.roles?.includes("student")
        ? {
          id: cas.id,
          ...(cas.userInfo?.name ? { name: cas.userInfo.name } : {}),
          ...(cas.clazzInfo ? { clazzInfo: cas.clazzInfo } : {}),
        }
        : undefined);
    if (!child) throw new Error("Zhixue CAS response has no student child");
    const times = jwtTimes(cas.token);
    return new ZhixueSession({
      token: cas.token,
      accountId: cas.id,
      studentId: child.id,
      createdAt: times.createdAt,
      expiresAt: times.expiresAt,
      ...(child.name ? { studentName: child.name } : {}),
      ...(child.clazzInfo?.id ? { classId: child.clazzInfo.id } : {}),
      ...(child.clazzInfo?.schoolId ? { schoolId: child.clazzInfo.schoolId } : {}),
      ...(child.clazzInfo?.gradeCode ? { gradeCode: child.clazzInfo.gradeCode } : {}),
      ...(child.clazzInfo?.phase ? { phaseCode: child.clazzInfo.phase } : {}),
      ...(Object.keys(cookies).length ? { cookies } : {}),
    }, authConfig);
  }
}

export interface CasLoginResult {
  token: string;
  id: string;
  role?: string;
  roles?: string[];
  userInfo?: { name?: string; loginName?: string };
  clazzInfo?: { id?: string; schoolId?: string; gradeCode?: string; phase?: string };
  childrens?: Array<{
    id: string;
    name?: string;
    isChange?: boolean;
    clazzInfo?: { id?: string; schoolId?: string; gradeCode?: string; phase?: string };
  }>;
}

function jwtTimes(token: string): { createdAt: string; expiresAt: string } {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) throw new Error("Zhixue CAS token is not a JWT");
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { iat?: number; exp?: number };
  if (!payload.iat || !payload.exp) throw new Error("Zhixue JWT has no iat/exp");
  return {
    createdAt: new Date(payload.iat * 1000).toISOString(),
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  };
}

interface HarFile { log: { entries: HarEntry[] } }
interface HarEntry {
  request: { url: string };
  response: {
    headers?: Array<{ name: string; value: string }>;
    content?: { text?: string; encoding?: string };
  };
}

function parseHarJson(entry: HarEntry): unknown {
  const content = entry.response.content ?? {};
  const text = content.encoding === "base64"
    ? Buffer.from(content.text ?? "", "base64").toString("utf8")
    : content.text ?? "";
  return JSON.parse(text);
}

function responseCookies(headers: Array<{ name: string; value: string }> = []): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const header of headers) {
    if (header.name.toLowerCase() !== "set-cookie") continue;
    const pair = header.value.split(";", 1)[0];
    const separator = pair?.indexOf("=") ?? -1;
    if (pair && separator > 0) cookies[pair.slice(0, separator)] = pair.slice(separator + 1);
  }
  return cookies;
}
