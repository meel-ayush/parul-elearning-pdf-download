import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));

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
  const base = stable.length > 0 ? stable[0].tagName.replace(/^v/, "") : fallbackVersion;
  const nextVer = bumpSemVer(base, "patch");
  return {
    baseStableTag: stable.length > 0 ? stable[0].tagName : "",
    nextVersion: nextVer,
    preTag: `v${nextVer}-pre`,
  };
}

export function resolveStableReleaseTarget(releases, inputMode, customVersion, fileVersion) {
  const stable = getSortedStableReleases(releases);
  const currentBase = stable.length > 0 ? stable[0].tagName.replace(/^v/, "") : "0.0.0";

  let targetVersion;
  if (inputMode === "custom") {
    const cleanCustom = String(customVersion || "").trim();
    if (!parseSemVer(cleanCustom)) {
      throw new Error(`Invalid custom version: "${customVersion}". Expected X.Y.Z.`);
    }
    targetVersion = cleanCustom.replace(/^v/i, "");
  } else if (inputMode === "next-patch" || inputMode === "minor" || inputMode === "major") {
    const base = stable.length > 0 ? currentBase : fileVersion;
    targetVersion = stable.length > 0 ? bumpSemVer(base, inputMode) : fileVersion;
  } else {
    targetVersion = fileVersion;
  }

  if (stable.some(r => compareSemVer(r.tagName, targetVersion) === 0)) {
    throw new Error(`Stable release v${targetVersion} already exists.`);
  }
  if (stable.length > 0 && compareSemVer(targetVersion, currentBase) <= 0) {
    throw new Error(`Target stable version v${targetVersion} must be greater than current v${currentBase}.`);
  }

  return {
    targetVersion,
    targetTag: `v${targetVersion}`,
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

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  const mode = process.argv[2] || "retention";
  if (mode === "next-pre") {
    const releases = JSON.parse(process.argv[3] || "[]");
    const fallback = process.argv[4] || "1.0.0";
    process.stdout.write(JSON.stringify(computeNextPreReleaseVersion(releases, fallback)));
  } else if (mode === "resolve-stable") {
    const releases = JSON.parse(process.argv[3] || "[]");
    const kind = process.argv[4] || "next-patch";
    const custom = process.argv[5] || "";
    const fileVer = process.argv[6] || "1.0.0";
    process.stdout.write(JSON.stringify(resolveStableReleaseTarget(releases, kind, custom, fileVer)));
  } else if (mode === "cleanup") {
    const releases = JSON.parse(process.argv[3] || "[]");
    const publishedMode = process.argv[4];
    const publishedTag = process.argv[5];
    process.stdout.write(JSON.stringify(computeRetentionCleanup(releases, publishedMode, publishedTag)));
  }
}
