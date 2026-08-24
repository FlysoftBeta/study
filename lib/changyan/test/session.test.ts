import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { Session } from "../src/session.js";

test("Session can recover the captured create-token response without hardcoding it", async () => {
  const session = await Session.fromHar(resolve("discoveries/classstudy/classstudy.har"));
  assert.equal(session.userId, "1500000100279797865");
  assert.ok(session.token.length > 20);
  assert.equal(session.createdAt, "2026-08-21T23:55:48.507Z");
  assert.ok(session.expiresAt);
  assert.equal(session.toJSON().token, session.token);
});
