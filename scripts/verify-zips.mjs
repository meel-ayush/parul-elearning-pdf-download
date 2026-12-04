import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectExtensionEntries, parsePackagerArgs, readAndVerifyZip } from "./zip.mjs";
import { readVersionFile } from "./version.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = process.env.PARUL_DIST_DIR ? path.resolve(process.env.PARUL_DIST_DIR) : path.join(ROOT, "dist");
const { targets, versionOverride } = parsePackagerArgs(process.argv.slice(2));
const resolvedVersion = versionOverride || readVersionFile(ROOT);

const sumsPath = path.join(DIST, "SHA256SUMS.txt");
assert.ok(fs.existsSync(sumsPath), "Missing dist/SHA256SUMS.txt");
const sumsMap = new Map();
for (const line of fs.readFileSync(sumsPath, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
  const match = line.trim().match(/^([0-9a-f]{64})\s+([^\s]+)$/i);
  assert.ok(match, `Malformed checksum line: ${line}`);
  assert.ok(!sumsMap.has(match[2]), `Duplicate checksum entry: ${match[2]}`);
  sumsMap.set(match[2], match[1].toLowerCase());
}

const distZips = fs.readdirSync(DIST).filter(name => name.endsWith(".zip"));
assert.ok(distZips.length > 0, "No ZIP archives present in dist/");
for (const dz of distZips) {
  assert.ok(sumsMap.has(dz), `Unindexed archive in dist/: ${dz}`);
}

for (const target of targets) {
  const zipName = `parul-elearning-pdf-download-${target}.zip`;
  const zipPath = path.join(DIST, zipName);
  assert.ok(sumsMap.has(zipName), `Missing checksum entry for ${zipName}`);
  assert.ok(fs.existsSync(zipPath), `Missing archive: dist/${zipName}`);

  const zipBuf = fs.readFileSync(zipPath);
  const actualSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
  assert.equal(actualSha, sumsMap.get(zipName), `SHA256 mismatch for ${zipName}`);

  const archived = readAndVerifyZip(zipBuf);
  const expected = collectExtensionEntries(path.join(ROOT, "extensions", target), resolvedVersion);
  assert.equal(archived.size, expected.length, `${zipName}: entry count mismatch`);
  assert.ok(archived.has("manifest.json"), `${zipName}: manifest.json must sit at archive root`);

  for (const { name, data } of expected) {
    assert.ok(archived.has(name), `${zipName}: missing ${name}`);
    assert.ok(archived.get(name).equals(data), `${zipName}: content mismatch for ${name}`);
  }
}

console.log(`Verified ${targets.length} extension archive(s): ${targets.join(", ")}.`);
