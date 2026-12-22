import assert from "node:assert/strict";
import { test } from "node:test";
import { createRedactor } from "./redact.js";

test("logs lose tokens and secret host values but keep what helps to diagnose", () => {
  const redact = createRedactor({ REGISTRY_TOKEN: "s3cr3t-value", CI_JOB_REF: "abcd1234efgh5678", NODE_ENV: "production", HOME: "/home/person1/projects" });
  for (const [line, secret] of [
    ["token s3cr3t-value rejected", "s3cr3t-value"],
    ["ref abcd1234efgh5678", "abcd1234efgh5678"],
    ["GET https://user:pass1@registry.example.test/a", "pass1"],
    ["Authorization: Bearer abcdef.ghijkl-mnop", "abcdef.ghijkl-mnop"],
    ["//registry.example.test/:_authToken=zzz999", "zzz999"],
    ['{"password": "hunter two"}', "hunter two"],
    ["ghp_" + "a1".repeat(18), "a1a1a1"],
  ] as const) {
    assert.ok(!redact(line).includes(secret), redact(line));
    assert.match(redact(line), /\[redacted\]/);
  }
  const useful = "src/app.js:12:5 error in production mode at /home/person1/projects/src: Unexpected token }";
  assert.equal(redact(useful), useful);
});
