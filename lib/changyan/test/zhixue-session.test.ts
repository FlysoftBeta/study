import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { ZhixueSession } from "../src/zhixue-session.js";

test("ZhixueSession recovers the independent CAS session and student context from HAR", async () => {
  const session = await ZhixueSession.fromHar(resolve("discoveries/zhixue/zhixue.har"));
  assert.equal(session.accountId, "1500000100354143441");
  assert.equal(session.studentId, "1500000100279797865");
  assert.equal(session.classId, "1500000100276648033");
  assert.equal(session.schoolId, "2300000001000008902");
  assert.equal(session.gradeCode, "12");
  assert.equal(session.phaseCode, "05");
  assert.equal(session.token.split(".").length, 3);
  assert.equal(Date.parse(session.expiresAt) - Date.parse(session.createdAt), 86_400_000);
});
