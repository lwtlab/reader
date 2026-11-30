import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { uploadConcurrency, uploadQueue } from "./release-upload-queue.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("the upload budget is explicit, bounded and validated before work starts", async () => {
  assert.equal(uploadConcurrency(), 2);
  for (const value of [1, 2, 3, 4, "1", "2", "3", "4"])
    assert.equal(uploadConcurrency(value), Number(value));
  for (const value of [0, 5, -1, 1.5, NaN, Infinity, "02", "", "2.0", "all", null])
    assert.throws(() => uploadConcurrency(value));
  await assert.rejects(uploadQueue([{ name: "same" }, { name: "same" }], async () => {}));
});

test("actual asynchronous transfers never exceed the chosen concurrency", async () => {
  for (const concurrency of [1, 2, 4]) {
    const group = Array.from({ length: 8 }, (_, index) => ({ name: `file-${index}` }));
    let running = 0,
      peak = 0;
    const result = await uploadQueue(
      group,
      async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
      },
      { concurrency },
    );
    assert.equal(peak, concurrency);
    assert.equal(running, 0);
    assert.deepEqual(
      result.map((file) => file.name),
      group.map((file) => file.name),
    );
    assert.ok(result.every((file) => file.status === "UPLOADED" && file.durationMs >= 0));
  }
});

test("a failed write stops new dispatch, settles in-flight writes and retains every outcome", async () => {
  const failure = deferred(),
    tail = deferred(),
    bothStarted = deferred();
  const started = [];
  let ended = false;
  const privateError = new Error("synthetic-private-transport-detail");
  const queue = uploadQueue(
    Array.from({ length: 6 }, (_, i) => ({ name: `file-${i}` })),
    async (file) => {
      started.push(file.name);
      if (started.length === 2) bothStarted.resolve();
      if (file.name === "file-0") await failure.promise;
      else await tail.promise;
    },
    { concurrency: 2 },
  ).then(
    () => {
      throw new Error("Unexpected success");
    },
    (error) => {
      ended = true;
      return error;
    },
  );
  await bothStarted.promise;
  failure.reject(privateError);
  await nextTurn();
  assert.equal(
    ended,
    false,
    "The queue must not release staged files while another transfer is live",
  );
  assert.deepEqual(started, ["file-0", "file-1"]);
  tail.resolve();
  const error = await queue;
  assert.equal(error.cause, privateError);
  assert.doesNotMatch(error.message + JSON.stringify(error.uploadResults), /synthetic-private/);
  assert.deepEqual(
    error.uploadResults.map((file) => file.status),
    ["UNCONFIRMED", "UPLOADED", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN"],
  );
  assert.ok(!error.uploadResults.some((file) => file.status === "IN_FLIGHT"));
  assert.deepEqual(
    started,
    ["file-0", "file-1"],
    "A rejected write must never be automatically retried",
  );
});

test("an empty group performs no writes and an unexpected rejection still yields a closed outcome", async () => {
  assert.deepEqual(
    await uploadQueue([], async () => {
      throw new Error("Unreachable");
    }),
    [],
  );
  await assert.rejects(
    uploadQueue([{ name: "file" }], async () => {
      throw undefined;
    }),
    (error) => {
      assert.deepEqual(
        error.uploadResults.map((item) => item.status),
        ["UNCONFIRMED"],
      );
      return true;
    },
  );
});
