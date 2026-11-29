import assert from "node:assert/strict";
import test from "node:test";
import { detachAuditMount } from "../release-privacy.mjs";

test("transient audit unmount failures retry only ordinary detach of the same owned mount", async () => {
  const calls = [],
    waits = [];
  await detachAuditMount("/authored/audit-mount", {
    run(binary, args) {
      calls.push([binary, args]);
      return { status: calls.length < 3 ? 16 : 0 };
    },
    wait: async (ms) => waits.push(ms),
  });
  assert.deepEqual(
    calls,
    Array.from({ length: 3 }, () => ["hdiutil", ["detach", "/authored/audit-mount"]]),
  );
  assert.deepEqual(waits, [1000, 1000]);
});

test("persistent audit detach failure stays incomplete after a bounded number of attempts", async () => {
  let attempts = 0,
    waits = 0;
  await assert.rejects(
    detachAuditMount("/authored/audit-mount", {
      run(binary, args) {
        assert.equal(binary, "hdiutil");
        assert.deepEqual(args, ["detach", "/authored/audit-mount"]);
        attempts++;
        return { status: 16 };
      },
      wait: async (ms) => {
        assert.equal(ms, 1000);
        waits++;
      },
    }),
    /DMG cleanup failed; mounted audit workspace retained/,
  );
  assert.equal(attempts, 5);
  assert.equal(waits, 4);
});

test("an unavailable audit detach tool remains a failure without retry or force fallback", async () => {
  const failure = Error("Authored tool failure");
  let attempts = 0;
  await assert.rejects(
    detachAuditMount("/authored/audit-mount", {
      run: () => {
        attempts++;
        throw failure;
      },
      wait: async () => assert.fail("No retry for a tool exception"),
    }),
    (error) => error === failure,
  );
  assert.equal(attempts, 1);
});
