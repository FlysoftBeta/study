import assert from "node:assert/strict";
import test from "node:test";
import {
  createClientSession,
  createHandshakeEncrypt,
  createRequestEncrypt,
  decryptSafeCode,
  encryptLoginField,
} from "../src/crypto.js";

test("签名算法与 AES-ECB 握手可复现", () => {
  assert.equal(createHandshakeEncrypt("session", 123), "c5fa75cc69ce004e0ceb18deac9fe3db");
  assert.equal(
    createRequestEncrypt("safe-code", "session", 123),
    "e950f4083b9a585593fe1076546ac7e7",
  );
  assert.equal(decryptSafeCode(encryptLoginField("safe-code")), "safe-code");
  assert.match(createClientSession(123), /^123[A-Za-z0-9]{10}$/);
});
