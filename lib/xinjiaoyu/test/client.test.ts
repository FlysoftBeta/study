import assert from "node:assert/strict";
import test from "node:test";
import { encryptLoginField } from "../src/crypto.js";
import { Session } from "../src/session.js";

test("subjects getter 保持惰性并在请求时带认证头", async () => {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, ...(init ? { init } : {}) });
    if (url.pathname.endsWith("/system/code")) {
      return Response.json({ code: 200, data: encryptLoginField("safe-code"), msg: null });
    }
    return Response.json({
      code: 200,
      data: {
        unints: [
          {
            auditGroups: [
              {
                courseId: "10002",
                course: "语文",
                phaseId: "10000",
                phase: "高中",
              },
            ],
          },
        ],
      },
      msg: null,
    });
  };
  const client = new Session({
    token: "token",
    accessToken: "access",
    cookie: "sid=browser-cookie",
  }).api({
    fetch: fakeFetch,
    rateLimit: { minIntervalMs: 0, jitterMs: 0, maxRetries: 0 },
  });

  const resource = client.subjects;
  assert.equal(calls.length, 0);
  assert.deepEqual(await resource.all, [
    {
      id: "10002",
      name: "语文",
      stage: "高中",
    },
  ]);
  assert.equal(calls.length, 2);
  const headers = new Headers(calls[1]?.init?.headers);
  assert.equal(headers.get("authorization"), "JBY token");
  assert.equal(headers.get("accesstoken"), "access");
  assert.equal(headers.get("cookie"), "sid=browser-cookie");
  assert.match(headers.get("encrypt") ?? "", /^[a-f0-9]{32}$/);
});
