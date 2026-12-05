import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectExtensionEntries, createDeterministicZip, parsePackagerArgs } from "./zip.mjs";
import { readVersionFile } from "./version.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = process.env.PARUL_DIST_DIR ? path.resolve(process.env.PARUL_DIST_DIR) : path.join(ROOT, "dist");
const { targets, versionOverride } = parsePackagerArgs(process.argv.slice(2));
const resolvedVersion = versionOverride || readVersionFile(ROOT);

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

const checksumEntries = [];

for (const target of targets) {
  const srcDir = path.join(ROOT, "extensions", target);
  const zipName = `parul-elearning-pdf-download-${target}.zip`;
  const zipPath = path.join(DIST, zipName);
  const entries = collectExtensionEntries(srcDir, resolvedVersion);
  const zipBuf = createDeterministicZip(entries);
  fs.writeFileSync(zipPath, zipBuf);

  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  checksumEntries.push({ zipName, sha256 });
  console.log(`Built ${zipName} (${entries.length} files, ${zipBuf.length} bytes, sha256=${sha256.slice(0, 12)}...)`);
}

checksumEntries.sort((a, b) => (a.zipName < b.zipName ? -1 : a.zipName > b.zipName ? 1 : 0));
const sumsText = checksumEntries.map(e => `${e.sha256}  ${e.zipName}`).join("\n") + "\n";
fs.writeFileSync(path.join(DIST, "SHA256SUMS.txt"), sumsText, "utf8");
