import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const bridge = resolve(here, "bridge.mjs");

async function runBridge(libRoot, service, action, input = {}) {
  const child = spawn(process.execPath, [bridge], {
    env: {
      ...process.env,
      STUDYHUB_LIB_ROOT: libRoot,
      STUDYHUB_BROWSER: "/usr/bin/true",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ service, action, input: { sessionPath: "/unused", ...input } }));
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  assert.equal(exitCode, 0, stderr);
  const response = JSON.parse(stdout);
  assert.equal(response.ok, true, response.error?.message);
  return response.result;
}

async function mockLibrary() {
  const root = await mkdtemp(resolve(tmpdir(), "studyhub-bridge-"));
  const dist = resolve(root, "changyan/dist");
  await mkdir(dist, { recursive: true });
  await writeFile(resolve(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(resolve(dist, "fixture.js"), `
const expiresAt = "2099-01-01T00:00:00.000Z";
export const sso = { tgt: "shared-tgt", at: "shared-at", userId: "user-1", loginName: "student@example" };
export const changyan = {
  isExpired: false,
  expiresAt,
  toJSON: () => ({ token: "changyan-token", userId: "user-1", createdAt: "2026-01-01T00:00:00.000Z", expiresAt }),
};
export const zhixue = {
  isExpired: false,
  expiresAt,
  toJSON: () => ({ token: "zhixue-token", accountId: "account-1", studentId: "student-1", studentName: "学生", createdAt: "2026-01-01T00:00:00.000Z", expiresAt }),
};
export class Account {
  constructor(currentSso = sso, currentChangyan = changyan, currentZhixue = zhixue) {
    this.sso = currentSso;
    this.changyan = currentChangyan;
    this.zhixue = currentZhixue;
  }
  withSso(value) { return new Account(value, this.changyan, this.zhixue); }
  withChangyan(value) { return new Account(this.sso, value, this.zhixue); }
  withZhixue(value) { return new Account(this.sso, this.changyan, value); }
  async save() {}
}
`);
  await writeFile(resolve(dist, "account-session.js"), `
import { Account } from "./fixture.js";
export class AccountSession {
  static load() { return Promise.resolve(new Account()); }
  static update(_path, update) { return Promise.resolve(update(new Account())); }
  static create(sso, changyan, zhixue) {
    if (!sso?.tgt || !changyan?.toJSON || !zhixue?.toJSON) throw new Error("new AccountSession.create signature was not used");
    return new Account(sso, changyan, zhixue);
  }
}
`);
  await writeFile(resolve(dist, "auth-client.js"), `
import { changyan } from "./fixture.js";
export class AuthClient {
  login(options) {
    if (options.username !== "user" || options.password !== "password") throw new Error("invalid login options");
    return Promise.resolve({ sso: { tgt: "login-tgt", at: "login-at", userId: "user-1", loginName: "student@example" }, changyan });
  }
  renew(sso) {
    if (sso?.tgt !== "shared-tgt") throw new Error("renew did not receive the shared SSO session");
    return Promise.resolve({ sso: { ...sso, at: "renewed-at" }, changyan });
  }
  ensureFresh(sso, session) {
    if (!sso?.tgt || !session?.toJSON) throw new Error("ensureFresh did not receive SSO and Changyan sessions");
    return Promise.resolve({ sso, changyan: session });
  }
  extendForZhixue(sso) {
    if (!sso?.tgt) throw new Error("extendForZhixue did not receive the shared SSO session");
    return Promise.resolve({ ...sso, at: "zhixue-at" });
  }
}
`);
  await writeFile(resolve(dist, "zhixue-auth-client.js"), `
import { zhixue } from "./fixture.js";
export class ZhixueAuthClient {
  login(sso) {
    if (sso?.at !== "zhixue-at") throw new Error("login did not receive the Zhixue SSO grant");
    return Promise.resolve(zhixue);
  }
  renew(sso, session) {
    if (sso?.at !== "zhixue-at" || !session?.toJSON) throw new Error("renew did not receive SSO and Zhixue sessions");
    return Promise.resolve(zhixue);
  }
  ensureFresh(sso, session) { return this.renew(sso, session); }
}
`);
  return root;
}

test("bridge uses one shared SSO session for status, login, and refresh", async (t) => {
  const libRoot = await mockLibrary();
  t.after(() => rm(libRoot, { recursive: true, force: true }));

  const status = await runBridge(libRoot, "changyan", "session.statusAll");
  assert.equal(status.changyan.loginName, "student@example");
  assert.equal(status.zhixue.loginName, "student@example");
  assert.equal(status.changyan.renewable, true);
  assert.equal(status.zhixue.renewable, true);
  assert.equal("accountName" in status.zhixue, false);

  const login = await runBridge(libRoot, "changyan", "session.login", {
    username: "user",
    password: "password",
    captchaProfileDir: "/unused-captcha-profile",
  });
  assert.equal(login.changyan.renewable, true);
  assert.equal(login.zhixue.renewable, true);

  const changyanRefresh = await runBridge(libRoot, "changyan", "session.refresh");
  assert.equal(changyanRefresh.loginName, "student@example");
  assert.equal(changyanRefresh.renewable, true);

  const zhixueRefresh = await runBridge(libRoot, "zhixue", "session.refresh");
  assert.equal(zhixueRefresh.loginName, "student@example");
  assert.equal(zhixueRefresh.renewable, true);
});
