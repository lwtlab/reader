import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isRuntimeCacheChecksum, scanReleasePrivacy } from "../release-privacy.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function identity() {
  const inputIdentity = {
    inputs: { "native/authored.cpp": hash("Authored native recipe identity") },
    upstream: "a".repeat(40),
    platform: process.platform,
    arch: process.arch,
    backend: process.platform === "darwin" ? "metal" : "cpu",
  };
  const canonical = (value) =>
    JSON.stringify(value, (_key, entry) =>
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((key) => [key, entry[key]]),
          )
        : entry,
    );
  const inputKey = hash(canonical(inputIdentity)),
    toolchain = hash("Authored compiler identity");
  return {
    inputKey,
    inputIdentity,
    toolchain,
    key: hash(JSON.stringify({ schemaVersion: 1, inputKey, toolchain })),
  };
}
function fixtures(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "reader-cache-privacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name, data, compact = false) => {
    const text = JSON.stringify(data, null, compact ? undefined : 2) + "\n",
      file = path.join(dir, name);
    writeFileSync(file, text);
    const line = text.split("\n").findIndex((s) => /^\s+"key":/.test(s)) + 1;
    return {
      file,
      row: {
        RuleID: "generic-api-key",
        Secret: data.key ?? data.identity?.key,
        StartLine: line,
        EndLine: line,
      },
    };
  };
}

test("production scanner accepts only recomputable public checksums in the four real metadata formats", async (t) => {
  const write = fixtures(t),
    id = identity();
  const records = [
    [`${id.key}.json`, { schemaVersion: 1, kind: "reader-engine-cache", status: "HIT", ...id }],
    ["native-runtime.json", { schemaVersion: 1, kind: "reader-native-runtime-kit", ...id }],
    [
      "native-runtime-cache.json",
      {
        schemaVersion: 1,
        kind: "reader-native-runtime-cache",
        identity: id,
        archive: id,
        producer: { key: id.key },
      },
    ],
    [
      "native-runtime-receipt.json",
      { schemaVersion: 1, kind: "reader-native-runtime-cache-receipt", ...id },
    ],
  ];
  for (const [name, data] of records) {
    const { file, row } = write(name, data);
    assert.equal(isRuntimeCacheChecksum(file, row), true, name);
    const result = await scanReleasePrivacy(file, {
      profile: "desktop",
      plainFile: true,
    });
    assert.equal(result.status, "PASS", JSON.stringify(result.findings));
    assert(result.filesScanned > 0);
    assert.equal(result.artifactSha256, hash(JSON.stringify(data, null, 2) + "\n"));
  }
});

test("changed checksum, unknown namespace, compact text, wrong field or match span are never classified", async (t) => {
  const write = fixtures(t),
    id = identity();
  const valid = { schemaVersion: 1, kind: "reader-native-runtime-kit", ...id };
  for (const [name, value, compact] of [
    ["native-runtime.json", { ...valid, key: hash("Authored unmatched opaque key") }, false],
    ["native-runtime.json", { ...valid, inputIdentity: undefined }, false],
    [
      "native-runtime.json",
      {
        ...valid,
        inputIdentity: {
          ...valid.inputIdentity,
          inputs: { "native/changed.cpp": hash("Changed authored source") },
        },
      },
      false,
    ],
    ["other.json", valid, false],
    ["native-runtime.json", { ...valid, kind: "unrelated-user-content" }, false],
    ["native-runtime.json", valid, true],
  ]) {
    const { file, row } = write(name, value, compact);
    assert.equal(isRuntimeCacheChecksum(file, row), false);
  }
  const { file, row } = write("native-runtime.json", {
    ...valid,
    apiKey: id.key,
  });
  assert.equal(isRuntimeCacheChecksum(file, { ...row, RuleID: "private-key" }), false);
  assert.equal(
    isRuntimeCacheChecksum(file, {
      ...row,
      StartLine: row.StartLine + 1,
      EndLine: row.EndLine + 1,
    }),
    false,
  );
  assert.equal(isRuntimeCacheChecksum(file, { ...row, EndLine: row.EndLine + 1 }), false);
  assert.equal(
    isRuntimeCacheChecksum(file, {
      ...row,
      Secret: hash("Authored different checksum"),
    }),
    false,
  );
});

test("real credentials in otherwise valid cache metadata remain blocking", async (t) => {
  const write = fixtures(t),
    id = identity();
  const token = ["ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  const { file } = write("native-runtime.json", {
    schemaVersion: 1,
    kind: "reader-native-runtime-kit",
    ...id,
    apiToken: token,
  });
  const result = await scanReleasePrivacy(file, {
    profile: "desktop",
    plainFile: true,
  });
  assert.equal(result.status, "FAIL");
  assert(result.findings.length > 0);
  assert(!JSON.stringify(result).includes(token));
});
