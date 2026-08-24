import assert from "node:assert/strict";
import test from "node:test";
import { encryptPassword, gatewaySignatureWithAppId } from "../src/crypto.js";

test("R2/P produces a 1024-bit lowercase RSA ciphertext", () => {
  assert.match(encryptPassword("demo-password"), /^[0-9a-f]{256}$/);
});

test("gateway signature matches the Android HAR request", () => {
  assert.equal(
    gatewaySignatureWithAppId(
      "9mzUQjwEUeuUs6mVz6aegJRZHiFEDASs",
      "YFil5acT",
      "/futureclass/msgpush/deviceControl/deviceInfoSet",
      "459f90bd-d26d-448f-9288-ba3b2fb40f8d",
      "1787356548651",
    ),
    "BA1p0AEb26va1EZLy3p0sDHhjDX0nQ/btCvBEsorpws=",
  );
});
