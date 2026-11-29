import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const projectDir = process.env.PRIVACY_TEST_TOOLS || path.resolve("apps/reader");
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "privacy-public-constant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payload = path.join(root, "payload");
  mkdirSync(payload);
  return {
    root,
    payload,
    write(name, body) {
      const file = path.join(payload, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
      return file;
    },
  };
}

test("public dependency material requires the exact value, whole source file, rule and location", async (t) => {
  const f = fixture(t);
  const scripts = path.join(f.root, "owned-scanner/scripts");
  mkdirSync(path.join(scripts, "release"), { recursive: true });
  for (const name of [
    "release-privacy.mjs",
    "release/privacy-gitleaks.toml",
    "release/hermes-strings.mjs",
  ])
    writeFileSync(path.join(scripts, name), readFileSync(new URL("../" + name, import.meta.url)));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const seed = hash("authored synthetic public SDK material");
  const jwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ iss: "authored synthetic client", exp: 0 })).toString("base64url"),
    Buffer.from(seed).toString("base64url"),
  ].join(".");
  const values = [
    ["generic-api-key", seed],
    ["gcp-api-key", "AIza" + Buffer.from(seed).toString("base64url").slice(0, 35)],
    ["aws-access-token", "AKIA" + seed.toUpperCase().slice(0, 16)],
    ["jwt", jwt],
    ["provider-token", "sk-" + seed.slice(0, 40)],
  ];
  const records = values.map(([rule, value]) => {
    const suffix = `authored-sdk/${rule}.py`;
    const body = `${rule === "generic-api-key" ? "api_key" : "public_marker"} = '${value}'\n`;
    return { rule, value, suffix, body };
  });
  const policy = {
    schemaVersion: 1,
    files: [],
    matches: records.map((row) => ({
      id: "authored-" + row.rule,
      format: "public-dependency-constant",
      rule: row.rule,
      suffix: row.suffix,
      sha256: hash(row.value),
      fileSha256: hash(row.body),
      source: "https://example.invalid/authored-sdk",
      reason: "Authored synthetic test material, never an account credential",
    })),
  };
  const policyFile = path.join(scripts, "release/privacy-public-data.json");
  const aws = policy.matches.find((row) => row.rule === "aws-access-token");
  policy.matches.push({ ...aws, id: "authored-aws-byte-rule", rule: "provider-token" });
  writeFileSync(policyFile, JSON.stringify(policy));
  for (const row of records) f.write(row.suffix, row.body);
  const scan = () => {
    const run = spawnSync(
      process.execPath,
      [
        path.join(scripts, "release-privacy.mjs"),
        f.payload,
        "--profile",
        "desktop",
        "--project-dir",
        projectDir,
      ],
      { encoding: "utf8" },
    );
    assert.ok([0, 1].includes(run.status), "Owned scanner must finish completely");
    return JSON.parse(run.stdout);
  };
  const initial = scan();
  assert.equal(initial.status, "PASS", JSON.stringify(initial.findings));
  assert(initial.notices.length >= values.length);
  for (const row of records) {
    f.write(row.suffix, row.body + "# changed source\n");
    assert.equal(scan().status, "FAIL", row.rule + " whole-file identity");
    f.write(row.suffix, row.body);
    const other = f.write("elsewhere/" + row.rule + ".py", row.body);
    assert.equal(scan().status, "FAIL", row.rule + " location");
    rmSync(other);
  }
  f.write("account.txt", "ghp_" + seed.slice(0, 36));
  assert.equal(scan().status, "FAIL", "Other credentials still block");
  rmSync(path.join(f.payload, "account.txt"));
  delete policy.matches[0].fileSha256;
  writeFileSync(policyFile, JSON.stringify(policy));
  assert.equal(scan().status, "FAIL", "Whole-file proof is mandatory");
});
