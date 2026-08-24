import assert from "node:assert/strict";
import test from "node:test";
import { Session } from "../src/session.js";

test("会话解析保留签名上下文和浏览器指纹", () => {
  const session = Session.from({
    authorization: "JBY token",
    accesstoken: "access",
    cookie: "sid=value",
    clientSessionId: "session",
    safeCode: "safe-code",
    userAgent: "ua",
    acceptLanguage: "en-US,en;q=0.9",
    secChUa: "brands",
    secChUaMobile: "?0",
    secChUaPlatform: '"Linux"',
  });

  assert.deepEqual(session.toJSON(), {
    token: "token",
    accessToken: "access",
    cookie: "sid=value",
    clientSessionId: "session",
    safeCode: "safe-code",
    userAgent: "ua",
    acceptLanguage: "en-US,en;q=0.9",
    secChUa: "brands",
    secChUaMobile: "?0",
    secChUaPlatform: '"Linux"',
  });
  assert.equal(session.authorization, "JBY token");
});
