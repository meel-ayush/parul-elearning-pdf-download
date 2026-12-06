import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PORTAL_URL, REPO_HOMEPAGE } from "./config.mjs";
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

const BOOKMARKLET_ID_RE = /\bid="(codePreview|safariCode|chromeCode)"[^>]*>(javascript:[\s\S]*?)(?:<\/div>|$)/;

function extractChangedBookmarklets(patch) {
  const before = new Map();
  const after = new Map();
  for (const rawLine of String(patch || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith("---") || rawLine.startsWith("+++") || rawLine.startsWith("@@")) {
      continue;
    }
    const sign = rawLine[0];
    if (sign !== "-" && sign !== "+") continue;
    const match = rawLine.slice(1).match(BOOKMARKLET_ID_RE);
    if (!match) continue;
    const map = sign === "-" ? before : after;
    const existing = map.get(match[1]) || [];
    existing.push(match[2].trim());
    map.set(match[1], existing);
  }
  const ids = new Set([...before.keys(), ...after.keys()]);
  for (const id of ids) {
    const prevList = before.get(id) || [];
    const nextList = after.get(id) || [];
    if (prevList.length !== nextList.length || nextList.some((v, i) => v !== prevList[i])) {
      return true;
    }
  }
  return false;
}

export function isReleasePrFilesRelevant(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  for (const f of files) {
    const names = [f?.filename, f?.previous_filename]
      .filter(Boolean)
      .map(p => String(p).replace(/\\/g, "/"));
    if (names.some(n => n.startsWith("extensions/"))) {
      return true;
    }
    if (
      f?.status !== "added" &&
      names.some(n => n === "docs/android.html" || n === "docs/ios.html") &&
      extractChangedBookmarklets(f.patch)
    ) {
      return true;
    }
  }
  return false;
}

const isSyncChangelogLine = line => /^[*-]\s+Sync manifest versions\b/i.test(line);
const isBotChangelogLine = line => /^[*-]\s+.*\bby\s+@[a-z0-9-]+\[bot\](?=\s+in\s+https?:\/\/|\s*$)/i.test(line);

export function filterReleaseChangelog({ changelog = "", repo = "", ghToken = "", execFn = execFileSync } = {}) {
  if (!changelog || !repo || !ghToken) return changelog;
  const relevanceCache = new Map();
  const lines = String(changelog).split(/\r?\n/);
  const kept = [];
  let inNewContributors = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+New Contributors\b/i.test(trimmed)) {
      inNewContributors = true;
      continue;
    }
    if (/^##\s+/.test(trimmed) || /^\*\*Full Changelog\*\*\s*:/i.test(trimmed)) {
      inNewContributors = false;
    }
    if (inNewContributors || isSyncChangelogLine(trimmed) || isBotChangelogLine(trimmed)) {
      continue;
    }
    const prMatch = line.match(/^\s*[*-]\s+.*\bin\s+https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\s*$/i);
    if (!prMatch) {
      kept.push(line);
      continue;
    }
    const prNum = prMatch[1];
    if (!relevanceCache.has(prNum)) {
      let relevant = true;
      try {
        const raw = execFn(
          "gh",
          ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${prNum}/files?per_page=100`],
          { encoding: "utf8", env: { ...process.env, GH_TOKEN: ghToken }, stdio: ["ignore", "pipe", "pipe"] }
        );
        const pages = JSON.parse(raw || "[]");
        const files = Array.isArray(pages) ? pages.flat() : [];
        relevant = isReleasePrFilesRelevant(files);
      } catch {
        relevant = true;
      }
      relevanceCache.set(prNum, relevant);
    }
    if (relevanceCache.get(prNum)) {
      kept.push(line);
    }
  }
  return kept.join("\n");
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
    lines.push(
      `Preview build \`v${version}\`${shortSha ? ` from \`${shortSha}\`` : ""} — **[Setup Portal →](${PORTAL_URL})**`
    );
  } else {
    lines.push(
      `**[Setup Portal →](${PORTAL_URL})** — Step-by-step guides for Desktop, Android, and iOS.`
    );
  }
  lines.push("");
  lines.push("## Downloads");
  lines.push("| Platform | Download / Guide |");
  lines.push("| --- | --- |");
  lines.push(`| Chrome, Edge, Brave, Opera | [\`parul-elearning-pdf-download-chrome.zip\`](${REPO_HOMEPAGE}/releases/download/${tag}/parul-elearning-pdf-download-chrome.zip) |`);
  lines.push(`| Firefox | [\`parul-elearning-pdf-download-firefox.zip\`](${REPO_HOMEPAGE}/releases/download/${tag}/parul-elearning-pdf-download-firefox.zip) |`);
  lines.push(`| Safari (macOS) | [\`parul-elearning-pdf-download-safari.zip\`](${REPO_HOMEPAGE}/releases/download/${tag}/parul-elearning-pdf-download-safari.zip) |`);
  lines.push(`| Android & iOS | [Setup Portal](${PORTAL_URL}) |`);
  lines.push("");

  const rawLines = String(changelog || "").trim().split(/\r?\n/);
  const bulletLines = [];
  let fullChangelogLine = "";
  let inNewContributors = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^##\s+What's Changed\b/i.test(trimmed)) {
      inNewContributors = false;
      continue;
    }
    if (/^##\s+New Contributors\b/i.test(trimmed)) {
      inNewContributors = true;
      continue;
    }
    if (/^\*\*Full Changelog\*\*\s*:/i.test(trimmed)) {
      inNewContributors = false;
      fullChangelogLine = trimmed.replace(/^\*\*Full Changelog\*\*\s*:\s*/i, "**Full Changelog:** ");
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      inNewContributors = false;
      continue;
    }
    if (inNewContributors) {
      continue;
    }
    if (/^<!--[\s\S]*-->$/.test(trimmed)) {
      continue;
    }
    if (isSyncChangelogLine(trimmed) || isBotChangelogLine(trimmed)) {
      continue;
    }
    bulletLines.push(trimmed);
  }

  lines.push(`## Changes${baseRef ? ` since ${baseRef}` : ""}`);
  if (bulletLines.length > 0) {
    lines.push(...bulletLines);
  } else if (mode === "nightly") {
    lines.push(`Preview build from ${shortSha || "main"}.`);
  } else if (!baseRef) {
    lines.push(`Initial release \`${tag}\` for Chrome, Edge, Brave, Opera, Firefox, Safari, Android, and iOS.`);
  } else {
    lines.push(`Release \`${tag}\`.`);
  }

  if (!fullChangelogLine && baseRef) {
    fullChangelogLine = `**Full Changelog:** ${REPO_HOMEPAGE}/compare/${baseRef}...${tag}`;
  }
  if (fullChangelogLine) {
    lines.push("");
    lines.push(fullChangelogLine);
  }

  const cleanSums = String(checksums || "").trim();
  if (cleanSums) {
    lines.push("");
    lines.push("## SHA-256 Checksums");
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
    const repo = payload.repo || process.env.GITHUB_REPOSITORY || "";
    const ghToken = process.env.GH_TOKEN || "";
    if (payload.mode === "stable" && payload.changelog && repo && ghToken) {
      payload.changelog = filterReleaseChangelog({ changelog: payload.changelog, repo, ghToken });
    }
    process.stdout.write(buildReleaseNotes(payload));
  }
}
