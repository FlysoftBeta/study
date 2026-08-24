import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountSession } from "../src/account-session.js";
import { Session } from "../src/session.js";
import { SsoSession } from "../src/sso-session.js";
import { ZhixueSession } from "../src/zhixue-session.js";

function sso(tgt = "tgt", at = "at"): SsoSession {
  return new SsoSession({ tgt, at, userId: "student", loginName: "masked" });
}

function changyan(token = "changyan-token"): Session {
  return new Session({ token, userId: "student" });
}

function zhixue(token = "header.payload.signature"): ZhixueSession {
  return new ZhixueSession({
    token,
    accountId: "student",
    studentId: "student",
    createdAt: "2026-08-23T00:00:00.000Z",
    expiresAt: "2026-08-24T00:00:00.000Z",
  });
}

test("AccountSession persists one canonical SSO TGT and AT", async () => {
  const directory = await mkdtemp(join(tmpdir(), "changyan-account-session-"));
  const path = join(directory, "account.json");
  const account = AccountSession.create(sso(), changyan(), zhixue());

  await account.save(path);
  const json = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const loaded = await AccountSession.load(path);

  assert.deepEqual(json.sso, { tgt: "tgt", at: "at", userId: "student", loginName: "masked" });
  assert.equal("tgt" in (json.changyan as object), false);
  assert.equal("at" in (json.changyan as object), false);
  assert.equal("tgt" in (json.zhixue as object), false);
  assert.equal("at" in (json.zhixue as object), false);
  assert.equal(loaded.sso.tgt, "tgt");
  assert.equal(loaded.sso.at, "at");
});

test("AccountSession updates the shared grant independently of downstream tokens", () => {
  const account = AccountSession.create(sso(), changyan(), zhixue());
  const renewed = account.withSso(sso("rotated-tgt", "rotated-at"));

  assert.equal(renewed.sso.tgt, "rotated-tgt");
  assert.equal(renewed.sso.at, "rotated-at");
  assert.equal(renewed.changyan.token, "changyan-token");
  assert.equal(renewed.zhixue.token, "header.payload.signature");
});

test("AccountSession serializes concurrent branch updates without losing either token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "changyan-account-session-"));
  const path = join(directory, "account.json");
  await AccountSession.create(sso(), changyan(), zhixue()).save(path);

  await Promise.all([
    AccountSession.update(path, async (current) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return current.withChangyan(changyan("renewed-changyan-token"));
    }),
    AccountSession.update(path, (current) => current.withZhixue(zhixue("renewed-zhixue-token"))),
  ]);

  const loaded = await AccountSession.load(path);
  assert.equal(loaded.changyan.token, "renewed-changyan-token");
  assert.equal(loaded.zhixue.token, "renewed-zhixue-token");
  assert.equal(loaded.sso.tgt, "tgt");
  assert.equal(loaded.sso.at, "at");
});
