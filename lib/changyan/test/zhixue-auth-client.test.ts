import assert from "node:assert/strict";
import test from "node:test";
import { SsoSession } from "../src/sso-session.js";
import { ZhixueAuthClient } from "../src/zhixue-auth-client.js";

function jwt(iat: number, exp: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ typ: "JWT", alg: "HS256" })}.${encode({ uid: "student", iat, exp })}.signature`;
}

test("ZhixueAuthClient uses the canonical AT and reproduces CAS headers", async () => {
  let call: { form: URLSearchParams; headers: Headers } | undefined;
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    call = {
      form: new URLSearchParams(String(init?.body)),
      headers: new Headers(init?.headers),
    };
    return new Response(JSON.stringify({
      errorCode: 0,
      result: {
        token: jwt(100, 86_500),
        id: "student",
        role: "student",
        roles: ["student"],
        userInfo: { name: "Student" },
        clazzInfo: { id: "class", schoolId: "school", gradeCode: "12", phase: "05" },
      },
    }), { headers: { "content-type": "application/json", "set-cookie": "aliyungf_tc=cookie; Path=/" } });
  };
  const auth = new ZhixueAuthClient(undefined, {
    fetch,
    now: () => 123,
    uuid: (() => {
      const values = ["auth-guid", "ax-request-id"];
      return () => values.shift()!;
    })(),
    randomHex: () => "0123456789abcdef0123456789abcdef",
  });

  const session = await auth.login(new SsoSession({ tgt: "tgt", at: "shared-at", userId: "student" }));

  assert.equal(call?.form.get("at"), "shared-at");
  assert.equal(call?.form.get("userId"), "student");
  assert.equal(call?.headers.get("user-agent"), "okhttp/3.12.12");
  assert.equal(call?.headers.get("deviceType"), "iFLYTEK AIPad");
  assert.equal(call?.headers.get("deviceName"), encodeURIComponent("CB-C6-STU"));
  assert.equal(call?.headers.get("authguid"), "auth-guid");
  assert.equal(call?.headers.get("authtimestamp"), "123");
  assert.equal(call?.headers.get("AX-RID"), "axrequestid");
  assert.equal(call?.headers.get("sucOriginAppKey"), "YFil5acT");
  assert.equal(session.studentId, "student");
  assert.equal(session.cookies?.aliyungf_tc, "cookie");
  assert.equal("tgt" in session, false);
  assert.equal("accessTicket" in session, false);
});
