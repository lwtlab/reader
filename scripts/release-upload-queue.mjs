import assert from "node:assert/strict";

export const defaultUploadConcurrency = 2;
export const maximumUploadConcurrency = 4;

export function uploadConcurrency(value = defaultUploadConcurrency) {
  const concurrency = typeof value === "string" && /^[1-4]$/.test(value) ? Number(value) : value;
  assert.ok(
    Number.isSafeInteger(concurrency) &&
      concurrency >= 1 &&
      concurrency <= maximumUploadConcurrency,
    "Upload concurrency must be an integer from 1 to 4",
  );
  return concurrency;
}

/** A write rejection may still have uploaded bytes. Never infer absence or retry it. */
export class UploadQueueError extends Error {
  constructor(results, cause) {
    super("Upload not confirmed; inspect remote asset state before retrying", { cause });
    this.name = "UploadQueueError";
    this.uploadResults = results;
  }
}

/** Stop taking work after the first rejection, but settle all writes before returning. */
export async function uploadQueue(items, upload, { concurrency = defaultUploadConcurrency } = {}) {
  concurrency = uploadConcurrency(concurrency);
  assert.ok(Array.isArray(items) && items.every((item) => typeof item.name === "string"));
  assert.equal(
    new Set(items.map((item) => item.name)).size,
    items.length,
    "Duplicate upload names",
  );
  const results = items.map(({ name }) => ({ name, status: "NOT_RUN", durationMs: null }));
  let cursor = 0;
  let failed = false;
  let firstError;
  async function worker() {
    while (!failed && cursor < items.length) {
      const index = cursor++;
      const started = Date.now();
      results[index].status = "IN_FLIGHT";
      try {
        await upload(items[index]);
        results[index].status = "UPLOADED";
      } catch (error) {
        results[index].status = "UNCONFIRMED";
        if (!failed) firstError = error;
        failed = true;
      } finally {
        results[index].durationMs = Date.now() - started;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw new UploadQueueError(results, firstError);
  return results;
}
