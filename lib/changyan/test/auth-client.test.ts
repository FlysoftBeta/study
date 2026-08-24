import assert from "node:assert/strict";
import test from "node:test";
import { PRIVATE_AUTH_CONFIG } from "../src/auth-config.js";
import { AuthClient } from "../src/auth-client.js";
import { Session } from "../src/session.js";
import { SsoSession } from "../src/sso-session.js";

test("AuthClient reproduces the Changyan SSO forms and returns a shared grant", async () => {
  const calls: Array<{ url: string; form: URLSearchParams; headers: Headers }> = [];
  const responses = [
    { code: "success", data: { captchaConf: JSON.stringify({
      gt: "captcha-id", captchaType: "third", notCheckCaptcha: "false",
    }) } },
    { code: "success", data: { tgt: "tgt", at: "login-at", userId: "user", loginName: "masked" } },
    { code: "success", data: {
      tgt: "tgt", at: "token-at", userId: "user", loginName: "masked",
      token: "api-token", expireIn: 7200,
    } },
  ];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: String(input),
      form: new URLSearchParams(String(init?.body ?? "")),
      headers: new Headers(init?.headers),
    });
    return Response.json(responses.shift());
  };

  const result = await new AuthClient(PRIVATE_AUTH_CONFIG, fetch).login({
    username: "account",
    encryptedPassword: "encrypted",
    captchaSolver: async () => ({
      captchaOutput: "captcha-output",
      genTime: "123",
      lotNumber: "lot-number",
      passToken: "pass-token",
    }),
  });

  assert.equal(calls.every((call) => call.url === "https://open.changyan.com/sso/v1/api"), true);
  assert.equal(calls.every((call) => call.headers.get("content-type") === "application/x-www-form-urlencoded"), true);
  assert.equal(calls.every((call) => call.headers.get("user-agent") === "okhttp/3.14.0"), true);
  assert.deepEqual([...calls[0]!.form.keys()], [
    "method", "ncetAppId", "needCaptchaUrl", "appId", "osType", "client",
    "userAgent", "userProxy", "deviceId", "deviceName", "mac", "networkState",
  ]);
  assert.deepEqual([...calls[1]!.form.keys()], [
    "encode", "method", "captchaType", "userAgent", "userProxy", "deviceId", "deviceName",
    "mac", "networkState", "needToken", "extInfo", "password", "ncetAppId", "encodeType",
    "thirdCaptchaParam", "useAreaExamNo", "appId", "osType", "client", "key", "username",
  ]);
  assert.deepEqual([...calls[2]!.form.keys()], [
    "tgt", "method", "userAgent", "userProxy", "deviceId", "deviceName", "mac",
    "networkState", "extInfo", "ncetAppId", "scope", "appId", "osType", "client",
  ]);
  assert.equal(calls[0]?.form.get("deviceName"), "iFLYTEK,CB-C6-STU,CB-C6-STU");
  assert.equal(calls[1]?.form.get("osType"), "android");
  assert.equal(calls[1]?.form.get("client"), "android");
  assert.equal(calls[1]?.form.get("password"), "encrypted");
  assert.deepEqual(JSON.parse(calls[1]!.form.get("thirdCaptchaParam")!), {
    captcha_output: "captcha-output",
    gen_time: "123",
    lot_number: "lot-number",
    pass_token: "pass-token",
  });
  assert.equal(calls[2]?.form.get("method"), "sso.create.token");
  assert.equal(calls[2]?.headers.get("user-agent"), "okhttp/3.14.0");
  assert.equal(result.sso.tgt, "tgt");
  assert.equal(result.sso.at, "token-at");
  assert.equal(result.changyan.token, "api-token");
  assert.equal("tgt" in result.changyan, false);
});

test("AuthClient renew updates the canonical SSO AT", async () => {
  const fetch = async (): Promise<Response> => Response.json({
    code: "success",
    data: {
      tgt: "saved-tgt", at: "renewed-at", userId: "user", loginName: "masked",
      token: "renewed-api-token", expireIn: 7200,
    },
  });
  const saved = new SsoSession({ tgt: "saved-tgt", at: "saved-at", userId: "user" });

  const result = await new AuthClient(PRIVATE_AUTH_CONFIG, fetch).renew(saved);

  assert.equal(result.sso.tgt, "saved-tgt");
  assert.equal(result.sso.at, "renewed-at");
  assert.equal(result.changyan.token, "renewed-api-token");
});

test("AuthClient extends the same TGT for the Zhixue CAS audience", async () => {
  let form: URLSearchParams | undefined;
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    form = new URLSearchParams(String(init?.body));
    return Response.json({ code: "success", data: {
      tgt: "tgt", at: "zhixue-at", userId: "user", loginName: "masked",
    } });
  };
  const current = new SsoSession({ tgt: "tgt", at: "gateway-at", userId: "user" });

  const result = await new AuthClient(PRIVATE_AUTH_CONFIG, fetch).extendForZhixue(current);

  assert.deepEqual([...form!.keys()], [
    "tgt", "method", "appId", "osType", "client", "userAgent", "userProxy",
    "deviceId", "deviceName", "networkState", "extInfo",
  ]);
  assert.equal(form?.get("method"), "sso.extend.tgt");
  assert.equal(form?.get("appId"), "zhixue_parent");
  assert.equal(form?.get("deviceName"), "iFLYTEK,CB-C6-STU,CB-C6-STU");
  assert.equal(form?.has("mac"), false);
  assert.equal(result.tgt, "tgt");
  assert.equal(result.at, "zhixue-at");
});

test("AuthClient ensureFresh reuses a sufficiently fresh downstream session", async () => {
  let requests = 0;
  const fetch = async (): Promise<Response> => {
    requests += 1;
    throw new Error("unexpected request");
  };
  const sso = new SsoSession({ tgt: "tgt", at: "at", userId: "user" });
  const session = new Session({
    token: "fresh-api-token",
    userId: "user",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  });

  const result = await new AuthClient(PRIVATE_AUTH_CONFIG, fetch).ensureFresh(sso, session);

  assert.equal(result.sso, sso);
  assert.equal(result.changyan, session);
  assert.equal(requests, 0);
});

test("AuthClient ensureFresh renews a token close to expiry", async () => {
  const fetch = async (): Promise<Response> => Response.json({
    code: "success",
    data: { tgt: "tgt", at: "new-at", userId: "user", token: "new-token", expireIn: 3600 },
  });
  const sso = new SsoSession({ tgt: "tgt", at: "at", userId: "user" });
  const session = new Session({
    token: "old-token",
    userId: "user",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  const result = await new AuthClient(PRIVATE_AUTH_CONFIG, fetch).ensureFresh(sso, session);
  assert.equal(result.changyan.token, "new-token");
  assert.equal(result.sso.at, "new-at");
});
