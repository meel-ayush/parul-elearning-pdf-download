import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TARGETS } from "./config.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const ROOT = path.resolve(path.dirname(SELF_PATH), "..");

export function assertValidSemVer(ver) {
  if (typeof ver !== "string") {
    throw new Error(`Invalid SemVer version: ${ver}`);
  }
  const trimmed = ver.trim();
  const match = trimmed.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  if (!match || match.slice(1).some(part => Number(part) > 65535)) {
    throw new Error(`Invalid SemVer version: ${ver}`);
  }
  return trimmed;
}

export function readVersionFile(rootDir = ROOT) {
  return assertValidSemVer(fs.readFileSync(path.join(rootDir, "VERSION"), "utf8"));
}

export function stampManifestJson(rawJson, version) {
  const manifest = JSON.parse(rawJson);
  manifest.version = assertValidSemVer(version);
  return JSON.stringify(manifest, null, 2) + "\n";
}

export function syncAllVersions(version, rootDir = ROOT) {
  const clean = assertValidSemVer(version);
  fs.writeFileSync(path.join(rootDir, "VERSION"), `${clean}\n`, "utf8");

  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.version = clean;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  }

  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    lock.version = clean;
    if (lock.packages && lock.packages[""]) {
      lock.packages[""].version = clean;
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf8");
  }

  for (const target of TARGETS) {
    const manifestPath = path.join(rootDir, "extensions", target, "manifest.json");
    const raw = fs.readFileSync(manifestPath, "utf8");
    fs.writeFileSync(manifestPath, stampManifestJson(raw, clean), "utf8");
  }

  return clean;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  const arg = process.argv[2];
  const targetVersion = arg ? assertValidSemVer(arg) : readVersionFile();
  syncAllVersions(targetVersion);
  console.log(`Synchronized VERSION, package manifests, and extension manifests to ${targetVersion}.`);
}
