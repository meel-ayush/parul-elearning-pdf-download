import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PORTAL_URL } from "./config.mjs";
import { assertValidSemVer } from "./version.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
export const RELEASE_WATCH_PATHS = [
  "VERSION",
  "extensions/",
  "scripts/config.mjs",
  "scripts/version.mjs",
  "scripts/zip.mjs",
  "scripts/build-zips.mjs",
  "scripts/verify-zips.mjs",
  ".gitattributes",
];
const SYNC_FILE_RE = /^(?:package(?:-lock)?\.json|extensions\/[^/]+\/manifest\.json)$/;

export function parseSemVer(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/i);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function compareSemVer(a, b) {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) throw new Error(`Cannot compare invalid SemVer values: ${a}, ${b}`);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

export function bumpSemVer(ver, kind = "patch") {
  const p = parseSemVer(ver);
  if (!p) throw new Error(`Invalid SemVer base version: ${ver}`);
  if (kind === "major") return `${p.major + 1}.0.0`;
  if (kind === "minor") return `${p.major}.${p.minor + 1}.0`;
  if (kind === "patch" || kind === "next-patch") return `${p.major}.${p.minor}.${p.patch + 1}`;
  throw new Error(`Unsupported SemVer bump kind: ${kind}`);
}

export function getSortedStableReleases(releases) {
  return releases
    .filter(r => !r.isDraft && !r.isPrerelease && parseSemVer(r.tagName))
    .sort((a, b) => compareSemVer(b.tagName, a.tagName));
}

export function getPreReleases(releases) {
  return releases.filter(r => !r.isDraft && r.isPrerelease);
}

export function computeNextPreReleaseVersion(releases, fallbackVersion = "1.0.0") {
  const stable = getSortedStableReleases(releases);
  const stableBase = stable.length > 0 ? stable[0].tagName.replace(/^v/i, "") : "";
  const cleanFile = parseSemVer(fallbackVersion) ? fallbackVersion.trim().replace(/^v/i, "") : "1.0.0";
  const base = stableBase && compareSemVer(stableBase, cleanFile) >= 0 ? stableBase : cleanFile;
  const nextVer = bumpSemVer(base, "patch");
  return {
    baseStableTag: stable.length > 0 ? stable[0].tagName : "",
    nextVersion: nextVer,
    preTag: `v${nextVer}-pre`,
  };
}

export function resolveStableReleaseTarget(releases, fileVersion) {
  const cleanFile = String(fileVersion || "").trim().replace(/^v/i, "");
  assertValidSemVer(cleanFile);

  const stable = getSortedStableReleases(releases);
  const currentBase = stable.length > 0 ? stable[0].tagName.replace(/^v/i, "") : "0.0.0";

  if (stable.some(r => compareSemVer(r.tagName, cleanFile) === 0)) {
    throw new Error(`Stable release v${cleanFile} already exists.`);
  }
  if (stable.length > 0 && compareSemVer(cleanFile, currentBase) <= 0) {
    throw new Error(`VERSION v${cleanFile} must be greater than latest stable release v${currentBase}.`);
  }

  return {
    targetVersion: cleanFile,
    targetTag: `v${cleanFile}`,
    baseTag: stable.length > 0 ? stable[0].tagName : "",
  };
}

export function computeRetentionCleanup(releases, publishedMode, publishedTag) {
  const stable = getSortedStableReleases(releases);
  const pre = getPreReleases(releases);

  if (publishedMode === "stable") {
    const keepStable = stable.filter(r => r.tagName !== publishedTag).slice(0, 1);
    const keepSet = new Set([publishedTag, ...keepStable.map(r => r.tagName)]);
    const deleteStable = stable.filter(r => !keepSet.has(r.tagName)).map(r => r.tagName);
    const deletePre = pre.map(r => r.tagName);
    return {
      deleteStable,
      deletePre,
      keptStable: [publishedTag, ...keepStable.map(r => r.tagName)],
      keptPre: [],
    };
  }

  const keepStable = stable.slice(0, 2);
  const keepSet = new Set(keepStable.map(r => r.tagName));
  const deleteStable = stable.filter(r => !keepSet.has(r.tagName)).map(r => r.tagName);
  const deletePre = pre.filter(r => r.tagName !== publishedTag).map(r => r.tagName);
  return {
    deleteStable,
    deletePre,
    keptStable: keepStable.map(r => r.tagName),
    keptPre: [publishedTag],
  };
}

export function hasMeaningfulReleaseChanges({ rootDir = process.cwd(), diffBase = "", headRef = "HEAD", execFn = execFileSync } = {}) {
  if (!diffBase) return true;
  try {
    execFn("git", ["rev-parse", "-q", "--verify", `${diffBase}^{commit}`], { cwd: rootDir, stdio: "pipe" });
  } catch {
    return true;
  }
  try {
    execFn("git", ["merge-base", "--is-ancestor", headRef, diffBase], { cwd: rootDir, stdio: "pipe" });
    return false;
  } catch {
  }
  const diffOut = execFn(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", diffBase, headRef, "--", ...RELEASE_WATCH_PATHS],
    { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
  const changed = diffOut ? diffOut.split(/\r?\n/).map(s => s.replace(/\\/g, "/")).filter(Boolean) : [];
  if (changed.length === 0) return false;
  if (changed.some(file => !SYNC_FILE_RE.test(file))) return true;
  const logOut = execFn(
    "git",
    ["log", "--no-merges", "--format=%s", `${diffBase}..${headRef}`, "--", ...changed],
    { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
  const subjects = logOut ? logOut.split(/\r?\n/).filter(Boolean) : [];
  return subjects.some(subject => !subject.startsWith("Sync manifest versions"));
}

export function buildReleaseNotes({
  mode = "stable",
  version,
  tag,
  baseRef = "",
  sha = "",
  buildDate = "",
  changelog = "",
  checksums = "",
}) {
  const shortSha = sha ? sha.slice(0, 7) : "";
  const lines = [];
  if (mode === "nightly") {
    lines.push(`# Parul eLearning PDF Download ${tag}`);
    lines.push("");
    lines.push(
      `Preview build \`v${version}\`${buildDate ? ` (${buildDate})` : ""}${shortSha ? ` from commit \`${shortSha}\`` : ""}.`
    );
  } else {
    lines.push(`# Parul eLearning PDF Download ${tag}`);
    lines.push("");
    lines.push(
      `Release \`${tag}\` for Chrome, Edge, Brave, Opera, Firefox, Safari, Android, and iOS.`
    );
  }
  lines.push("");
  lines.push(`**Live Setup Portal:** ${PORTAL_URL}`);
  lines.push("");
  lines.push("### Downloads");
  lines.push("- `parul-elearning-pdf-download-chrome.zip` — Chrome, Edge, Brave, Opera");
  lines.push("- `parul-elearning-pdf-download-firefox.zip` — Firefox");
  lines.push("- `parul-elearning-pdf-download-safari.zip` — Safari (macOS)");
  lines.push("");
  lines.push(`### What Changed${baseRef ? ` since ${baseRef}` : ""}`);
  const cleanChanges = String(changelog || "")
    .trim()
    .replace(/^##\s+What's Changed\s*\r?\n+/i, "")
    .split(/\r?\n/)
    .filter(line => !/^[*-]\s+Sync manifest versions\b/i.test(line.trim()))
    .join("\n")
    .trim();
  if (cleanChanges) {
    lines.push(cleanChanges);
  } else {
    lines.push(mode === "nightly" ? `Preview build from ${shortSha || "main"}.` : `Release ${tag}.`);
  }
  const cleanSums = String(checksums || "").trim();
  if (cleanSums) {
    lines.push("");
    lines.push("### SHA-256 Checksums");
    lines.push("```text");
    lines.push(cleanSums);
    lines.push("```");
  }
  return lines.join("\n") + "\n";
}

function readReleasesArg(raw) {
  if (raw === "-") {
    return JSON.parse(fs.readFileSync(0, "utf8") || "[]");
  }
  return JSON.parse(raw || "[]");
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  const mode = process.argv[2] || "retention";
  if (mode === "next-pre") {
    const releases = readReleasesArg(process.argv[3]);
    const fallback = process.argv[4] || "1.0.0";
    process.stdout.write(JSON.stringify(computeNextPreReleaseVersion(releases, fallback)));
  } else if (mode === "resolve-stable") {
    const releases = readReleasesArg(process.argv[3]);
    const fileVer = process.argv[4] || "1.0.0";
    process.stdout.write(JSON.stringify(resolveStableReleaseTarget(releases, fileVer)));
  } else if (mode === "cleanup") {
    const releases = readReleasesArg(process.argv[3]);
    const publishedMode = process.argv[4];
    const publishedTag = process.argv[5];
    process.stdout.write(JSON.stringify(computeRetentionCleanup(releases, publishedMode, publishedTag)));
  } else if (mode === "has-changes") {
    const diffBase = process.argv[3] || "";
    const headRef = process.argv[4] || "HEAD";
    process.stdout.write(hasMeaningfulReleaseChanges({ diffBase, headRef }) ? "true" : "false");
  } else if (mode === "format-notes") {
    const payload = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    process.stdout.write(buildReleaseNotes(payload));
  }
}
