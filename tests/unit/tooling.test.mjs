import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TARGETS as ALL_TARGETS } from "../../scripts/config.mjs";
import { classifyChangedFiles } from "../../scripts/changes.mjs";
import {
  readBookmarkletSource,
  validateDocsAndBookmarklets,
  validateExtensionTarget,
  validateReleaseMetadataParity,
  validateWorkflowAndTooling,
} from "../../scripts/lint.mjs";
import {
  buildReleaseNotes,
  bumpSemVer,
  compareSemVer,
  computeNextPreReleaseVersion,
  computeRetentionCleanup,
  filterReleaseChangelog,
  hasMeaningfulReleaseChanges,
  isReleasePrFilesRelevant,
  resolveStableReleaseTarget,
} from "../../scripts/release.mjs";
import { assertValidSemVer, stampManifestJson, syncAllVersions } from "../../scripts/version.mjs";
import {
  attemptManifestSync,
  buildFailureComment,
  findVersionUpdatePr,
  getLastStableReleaseTimeSec,
  isManifestSyncNeeded,
  postSyncFailureComment,
  resolveSyncCommitAuthor,
} from "../../scripts/sync-manifests.mjs";
import {
  collectExtensionEntries,
  createDeterministicZip,
  parsePackagerArgs,
  readAndVerifyZip,
} from "../../scripts/zip.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("zip builder produces deterministic archives and rejects corruption or traversal", () => {
  const entries = [
    { name: "b\\empty.txt", data: Buffer.alloc(0) },
    { name: "a/hello.txt", data: Buffer.from("hello world", "utf8") },
    { name: "c/large.txt", data: Buffer.from("Parul eLearning PDF ".repeat(200), "utf8") },
  ];

  const zip1 = createDeterministicZip(entries);
  const zip2 = createDeterministicZip([...entries].reverse());
  assert.ok(zip1.equals(zip2));

  const parsed = readAndVerifyZip(zip1);
  assert.equal(parsed.size, 3);
  assert.ok(parsed.has("b/empty.txt"));
  for (const e of entries) {
    assert.ok(parsed.get(e.name.replace(/\\/g, "/")).equals(e.data));
  }

  const corrupted = Buffer.from(zip1);
  corrupted[45] ^= 0xff;
  assert.throws(() => readAndVerifyZip(corrupted));
  assert.throws(() => readAndVerifyZip(Buffer.concat([zip1, Buffer.from([0x00])])));
  assert.throws(() => createDeterministicZip([{ name: "../escape.txt", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "sub/../escape.txt", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "./dot.txt", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "a//b.txt", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "trailing/", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "C:/abs.txt", data: Buffer.from("x") }]));
  assert.throws(() => createDeterministicZip([{ name: "/abs.txt", data: Buffer.from("x") }]));
  const doubleDotZip = createDeterministicZip([{ name: "foo..bar.js", data: Buffer.from("ok") }]);
  assert.equal(readAndVerifyZip(doubleDotZip).get("foo..bar.js").toString("utf8"), "ok");

  const polyglotZip = createDeterministicZip([{ name: "safe.txt", data: Buffer.from("hello") }]);
  const tamperedPolyglot = Buffer.from(polyglotZip);
  const localIdx = tamperedPolyglot.indexOf("safe.txt");
  tamperedPolyglot.write("evil.txt", localIdx, "utf8");
  assert.throws(() => readAndVerifyZip(tamperedPolyglot), /Local filename mismatch/);

  const badDiskZip = Buffer.from(polyglotZip);
  badDiskZip.writeUInt16LE(1, badDiskZip.length - 18);
  assert.throws(() => readAndVerifyZip(badDiskZip), /multi-disk/);

  const ctrlZip = createDeterministicZip([{ name: "x.txt", data: Buffer.from("a") }]);
  const badDriveZip = Buffer.from(ctrlZip);
  for (const offset of [badDriveZip.indexOf("x.txt"), badDriveZip.lastIndexOf("x.txt")]) {
    badDriveZip.write("C:", offset, "utf8");
  }
  assert.throws(() => readAndVerifyZip(badDriveZip), /Unsafe ZIP entry path/);

  assert.throws(() =>
    createDeterministicZip([
      { name: "dup.txt", data: Buffer.from("1") },
      { name: "dup.txt", data: Buffer.from("2") },
    ])
  );
  assert.throws(() => readAndVerifyZip(Buffer.from("not a zip")));
  assert.throws(() => readAndVerifyZip(Buffer.alloc(10)));

  assert.deepEqual(parsePackagerArgs([]), { targets: ALL_TARGETS, versionOverride: null });
  assert.deepEqual(parsePackagerArgs(["--targets=firefox,chrome,chrome"]), {
    targets: ["firefox", "chrome"],
    versionOverride: null,
  });
  assert.deepEqual(parsePackagerArgs(["--targets=safari", "--version=1.0.1"]), {
    targets: ["safari"],
    versionOverride: "1.0.1",
  });
  assert.throws(() => parsePackagerArgs(["--targets=chrome,edge"]));
  assert.throws(() => parsePackagerArgs(["--targets="]));
  assert.throws(() => parsePackagerArgs(["--version=1.0.0-beta"]));
  assert.throws(() => parsePackagerArgs(["--unknown"]));

  const stamped = collectExtensionEntries(path.join(ROOT, "extensions/chrome"), "2.0.0");
  const stampedManifest = JSON.parse(stamped.find(e => e.name === "manifest.json").data.toString("utf8"));
  assert.equal(stampedManifest.version, "2.0.0");
});

test("release versioning enforces next-patch pre-release, monotonic stable tags, and 3-release retention", () => {
  assert.equal(compareSemVer("v1.10.0", "v1.9.0"), 1);
  assert.equal(compareSemVer("2.0.0", "1.9.9"), 1);
  assert.equal(bumpSemVer("1.0.0", "patch"), "1.0.1");
  assert.equal(bumpSemVer("1.0.0", "minor"), "1.1.0");
  assert.equal(bumpSemVer("1.0.0", "major"), "2.0.0");

  const running = [
    { tagName: "v1.0.0", isPrerelease: false, isDraft: false },
    { tagName: "v0.9.0", isPrerelease: false, isDraft: false },
    { tagName: "v1.0.1-pre", isPrerelease: true, isDraft: false },
  ];

  assert.deepEqual(computeNextPreReleaseVersion(running, "1.0.0"), {
    baseStableTag: "v1.0.0",
    nextVersion: "1.0.1",
    preTag: "v1.0.1-pre",
  });
  assert.deepEqual(
    computeNextPreReleaseVersion([{ tagName: "v9.9.9", isPrerelease: false, isDraft: true }], "1.0.0"),
    {
      baseStableTag: "",
      nextVersion: "1.0.1",
      preTag: "v1.0.1-pre",
    }
  );
  assert.deepEqual(computeNextPreReleaseVersion(running, "1.2.0"), {
    baseStableTag: "v1.0.0",
    nextVersion: "1.2.1",
    preTag: "v1.2.1-pre",
  });

  assert.deepEqual(resolveStableReleaseTarget(running, "1.0.1"), {
    targetVersion: "1.0.1",
    targetTag: "v1.0.1",
    baseTag: "v1.0.0",
  });
  assert.deepEqual(resolveStableReleaseTarget(running, " V2.0.0 "), {
    targetVersion: "2.0.0",
    targetTag: "v2.0.0",
    baseTag: "v1.0.0",
  });
  assert.deepEqual(resolveStableReleaseTarget([], "1.0.0"), {
    targetVersion: "1.0.0",
    targetTag: "v1.0.0",
    baseTag: "",
  });
  assert.throws(() => resolveStableReleaseTarget(running, "1.0.0"));
  assert.throws(() => resolveStableReleaseTarget(running, "0.9.9"));
  assert.throws(() => resolveStableReleaseTarget(running, "2.0-invalid"));
  assert.throws(() => resolveStableReleaseTarget(running, "01.0.0"));
  assert.throws(() => resolveStableReleaseTarget(running, "70000.0.0"));

  assert.deepEqual(
    computeRetentionCleanup(
      [
        ...running,
        { tagName: "v0.8.0", isPrerelease: false, isDraft: false },
        { tagName: "v1.0.0-pre", isPrerelease: true, isDraft: false },
        { tagName: "v9.9.9", isPrerelease: false, isDraft: true },
      ],
      "nightly",
      "v1.0.1-pre"
    ),
    {
      deleteStable: ["v0.8.0"],
      deletePre: ["v1.0.0-pre"],
      keptStable: ["v1.0.0", "v0.9.0"],
      keptPre: ["v1.0.1-pre"],
    }
  );

  assert.deepEqual(
    computeRetentionCleanup(running, "stable", "v2.0.0"),
    {
      deleteStable: ["v0.9.0"],
      deletePre: ["v1.0.1-pre"],
      keptStable: ["v2.0.0", "v1.0.0"],
      keptPre: [],
    }
  );

  const releaseCliOut = JSON.parse(
    execFileSync(process.execPath, [path.join(ROOT, "scripts/release.mjs"), "resolve-stable", "-", "1.2.0"], {
      input: JSON.stringify(running),
      encoding: "utf8",
    })
  );
  assert.deepEqual(releaseCliOut, { targetVersion: "1.2.0", targetTag: "v1.2.0", baseTag: "v1.0.0" });

  const preCliOut = JSON.parse(
    execFileSync(process.execPath, [path.join(ROOT, "scripts/release.mjs"), "next-pre", "-", "1.0.0"], {
      input: JSON.stringify(running),
      encoding: "utf8",
    })
  );
  assert.deepEqual(preCliOut, { baseStableTag: "v1.0.0", nextVersion: "1.0.1", preTag: "v1.0.1-pre" });

  const stableNotes = buildReleaseNotes({
    mode: "stable",
    version: "1.1.0",
    tag: "v1.1.0",
    baseRef: "v1.0.0",
    sha: "abcdef1234567",
    changelog:
      "## What's Changed\n<!-- Release notes generated using configuration -->\n* Sync manifest versions to v1.0.0 by @meel-ayush in https://github.com/o/r/pull/6\n* Bump actions/checkout by @dependabot[bot] in https://github.com/o/r/pull/5\n* Fix PR by @fake in title by @meel-ayush in https://github.com/o/r/pull/3\n* Fix incognito download by @meel-ayush in https://github.com/o/r/pull/2\n* Add mobile portal by @shuvam-joshi in https://github.com/o/r/pull/1\n\n## New Contributors\n* @meel-ayush made their first contribution in https://github.com/o/r/pull/2\n\n**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.1.0",
    checksums: "deadbeef  parul-elearning-pdf-download-chrome.zip",
  });
  assert.match(stableNotes, /^\*\*\[Setup Portal →\]\(https:\/\/meel-ayush\.github\.io\/parul-elearning-pdf-download\/\)\*\*/);
  assert.match(stableNotes, /## Downloads/);
  assert.match(stableNotes, /releases\/download\/v1\.1\.0\/parul-elearning-pdf-download-chrome\.zip/);
  assert.match(stableNotes, /Android & iOS \| \[Setup Portal\]/);
  assert.match(stableNotes, /## Changes since v1\.0\.0/);
  assert.match(stableNotes, /Fix incognito download/);
  assert.doesNotMatch(stableNotes, /## Contributors|New Contributors|made their first contribution|## What's Changed|Sync manifest versions|dependabot|<!--/);

  assert.equal(isReleasePrFilesRelevant([{ filename: "extensions/chrome/content.js", status: "modified" }]), true);
  assert.equal(isReleasePrFilesRelevant([{ filename: "docs/desktop.html", status: "modified" }, { filename: ".github/workflows/ci.yml", status: "modified" }]), false);
  assert.equal(isReleasePrFilesRelevant([{ filename: "VERSION", status: "modified" }]), false);
  assert.equal(isReleasePrFilesRelevant([{ filename: "docs/android.html", status: "added", patch: '+<div id="codePreview">javascript:alert(1)</div>' }]), false);
  assert.equal(
    isReleasePrFilesRelevant([{ filename: "docs/android.html", status: "modified", patch: '-<div id="codePreview" class="a">javascript:old()</div>\n+<div id="codePreview" class="b">javascript:old()</div>' }]),
    false
  );
  assert.equal(
    isReleasePrFilesRelevant([{ filename: "docs/ios.html", status: "modified", patch: '-<div id="safariCode" class="c">javascript:old()</div>\n+<div id="safariCode" class="c">javascript:new()</div>' }]),
    true
  );

  const seenPrApiCalls = [];
  const filteredLog = filterReleaseChangelog({
    changelog: [
      "## What's Changed",
      "* Add setup portal by @shuvam-joshi in https://github.com/o/r/pull/1",
      "* Fix downloads and portal tracking by @meel-ayush in https://github.com/o/r/pull/8",
      "* Bump version to 1.1.0 by @meel-ayush in https://github.com/o/r/pull/9",
      "* Update mobile bookmarklet by @meel-ayush in https://github.com/o/r/pull/10",
      "* Sync manifest versions to v1.1.0 by @meel-ayush in https://github.com/o/r/pull/11",
      "* Bump deps by @dependabot[bot] in https://github.com/o/r/pull/99",
      "## New Contributors",
      "* @shuvam-joshi made their first contribution in https://github.com/o/r/pull/50",
      "**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.1.0",
    ].join("\n"),
    repo: "o/r",
    ghToken: "tok",
    execFn: (_cmd, args) => {
      const apiPath = args[args.length - 1];
      const numMatch = apiPath.match(/\/pulls\/(\d+)\//);
      if (numMatch) seenPrApiCalls.push(numMatch[1]);
      if (apiPath.includes("/pulls/1/")) return JSON.stringify([[{ filename: "docs/android.html", status: "added" }, { filename: "README.md", status: "added" }]]);
      if (apiPath.includes("/pulls/8/")) return JSON.stringify([[{ filename: "extensions/chrome/content.js", status: "modified" }, { filename: "docs/desktop.html", status: "modified" }]]);
      if (apiPath.includes("/pulls/9/")) return JSON.stringify([[{ filename: "VERSION", status: "modified" }]]);
      if (apiPath.includes("/pulls/10/")) return JSON.stringify([[{ filename: "docs/android.html", status: "modified", patch: '-<div id="codePreview">javascript:a()</div>\n+<div id="codePreview">javascript:b()</div>' }]]);
      throw new Error("boom");
    },
  });
  assert.deepEqual(seenPrApiCalls, ["1", "8", "9", "10"]);
  assert.match(filteredLog, /Fix downloads and portal tracking/);
  assert.match(filteredLog, /Update mobile bookmarklet/);
  assert.match(filteredLog, /\*\*Full Changelog\*\*/);
  assert.doesNotMatch(filteredLog, /Add setup portal|Bump version to 1\.1\.0|Sync manifest versions|dependabot|pull\/50/);

  const baselineNotes = buildReleaseNotes({
    mode: "stable",
    version: "1.0.0",
    tag: "v1.0.0",
    baseRef: "",
    sha: "31f6fe5",
    changelog: "",
    checksums: "deadbeef  parul-elearning-pdf-download-chrome.zip",
  });
  assert.match(baselineNotes, /Initial release `v1\.0\.0`/);

  const nightlyNotes = execFileSync(process.execPath, [path.join(ROOT, "scripts/release.mjs"), "format-notes"], {
    input: JSON.stringify({
      mode: "nightly",
      version: "1.0.1",
      tag: "v1.0.1-pre",
      baseRef: "v1.0.0",
      sha: "abcdef1234567",
      buildDate: "2026-12-05 23:55 IST",
      changelog: "- Fix fallback (abcdef1)",
      checksums: "deadbeef  parul-elearning-pdf-download-firefox.zip",
    }),
    encoding: "utf8",
  });
  assert.match(nightlyNotes, /Preview build `v1\.0\.1` from `abcdef1`/);
  assert.match(nightlyNotes, /compare\/v1\.0\.0\.\.\.v1\.0\.1-pre/);
  assert.match(nightlyNotes, /https:\/\/meel-ayush\.github\.io\/parul-elearning-pdf-download\//);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parul-ver-"));
  try {
    fs.writeFileSync(path.join(tmp, "VERSION"), "1.0.0\n");
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: "1.0.0", packages: { "": { version: "1.0.0" } } }));
    for (const t of ALL_TARGETS) {
      fs.mkdirSync(path.join(tmp, "extensions", t), { recursive: true });
      fs.writeFileSync(path.join(tmp, "extensions", t, "manifest.json"), JSON.stringify({ manifest_version: 3, version: "1.0.0" }));
    }
    syncAllVersions("2.0.0", tmp);
    assert.equal(fs.readFileSync(path.join(tmp, "VERSION"), "utf8").trim(), "2.0.0");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "package.json"), "utf8")).version, "2.0.0");
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "package-lock.json"), "utf8")).packages[""].version, "2.0.0");
    for (const t of ALL_TARGETS) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "extensions", t, "manifest.json"), "utf8")).version, "2.0.0");
    }
    assert.throws(() => assertValidSemVer("2.0"));
    assert.throws(() => assertValidSemVer("01.0.0"));
    assert.throws(() => assertValidSemVer("70000.0.0"));
    assert.match(stampManifestJson('{"version":"1.0.0"}', "2.1.0"), /"version": "2.1.0"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("selective CI classifier isolates docs, browser targets, helpers, scripts, and tooling", () => {
  assert.deepEqual(classifyChangedFiles([]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: false,
    unit: false,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["README.md", "screenshots/a.png"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: false,
    unit: false,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["docs/desktop.html"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: true,
    scripts: false,
    unit: true,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: true,
  });

  assert.deepEqual(classifyChangedFiles(["extensions/safari/manifest.json"]), {
    chrome: false,
    firefox: false,
    safari: true,
    extensions_any: true,
    parity: true,
    website: false,
    scripts: false,
    unit: true,
    packaging_targets: "safari",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: true,
    safari_xcode: true,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["extensions/firefox/service-worker.js"]), {
    chrome: false,
    firefox: true,
    safari: false,
    extensions_any: true,
    parity: true,
    website: false,
    scripts: false,
    unit: true,
    packaging_targets: "firefox",
    e2e_chrome: false,
    e2e_firefox: true,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["extensions/chrome/content.js"]), {
    chrome: true,
    firefox: false,
    safari: false,
    extensions_any: true,
    parity: true,
    website: false,
    scripts: false,
    unit: true,
    packaging_targets: "chrome",
    e2e_chrome: true,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["tests/unit/extension.test.mjs"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: true,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["tests/e2e/helpers/portal.mjs"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: false,
    packaging_targets: "",
    e2e_chrome: true,
    e2e_firefox: true,
    e2e_safari: true,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["tests/e2e/safari.mjs"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: false,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: true,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.deepEqual(classifyChangedFiles(["tests/website/smoke.mjs"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: false,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: true,
  });

  assert.deepEqual(classifyChangedFiles(["scripts/lint.mjs"]), {
    chrome: true,
    firefox: true,
    safari: true,
    extensions_any: true,
    parity: true,
    website: true,
    scripts: true,
    unit: true,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });

  assert.equal(classifyChangedFiles([".github/workflows/release.yml"]).packaging_targets, "chrome,firefox,safari");
  assert.equal(classifyChangedFiles([".github/workflows/release-guard.yml"]).packaging_targets, "chrome,firefox,safari");
  assert.equal(classifyChangedFiles([".github/workflows/release-guard.yml"]).scripts, true);
  assert.equal(classifyChangedFiles([".github/workflows/sync-retry.yml"]).scripts, true);
  assert.equal(classifyChangedFiles([".github/workflows/manifest-sync.yml"]).unit, true);
  assert.equal(classifyChangedFiles(["scripts/sync-manifests.mjs"]).packaging_targets, "chrome,firefox,safari");
  assert.deepEqual(classifyChangedFiles(["scripts/release.mjs"]), {
    chrome: true,
    firefox: true,
    safari: true,
    extensions_any: true,
    parity: true,
    website: false,
    scripts: true,
    unit: true,
    packaging_targets: "chrome,firefox,safari",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });
  assert.equal(classifyChangedFiles(["scripts/build-zips.mjs"]).packaging_targets, "chrome,firefox,safari");
  assert.equal(classifyChangedFiles(["VERSION"]).packaging_targets, "chrome,firefox,safari");
  assert.equal(classifyChangedFiles(["VERSION"]).e2e_chrome, false);
  assert.equal(classifyChangedFiles(["scripts/config.mjs"]).safari_xcode, false);
  assert.equal(classifyChangedFiles(["scripts/config.mjs"]).website, true);
  assert.equal(classifyChangedFiles(["scripts/config.mjs"]).e2e_website, true);
  assert.equal(classifyChangedFiles([".github/workflows/ci.yml"]).safari_xcode, true);
  assert.equal(classifyChangedFiles([".github/workflows/ci.yml"]).e2e_chrome, true);
  assert.deepEqual(classifyChangedFiles(["extensions/chrome/content.js", "docs/ios.html"]), {
    chrome: true,
    firefox: false,
    safari: false,
    extensions_any: true,
    parity: true,
    website: true,
    scripts: false,
    unit: true,
    packaging_targets: "chrome",
    e2e_chrome: true,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: true,
  });
  assert.deepEqual(classifyChangedFiles([".github/actions/setup-playwright/action.yml"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: true,
    packaging_targets: "",
    e2e_chrome: true,
    e2e_firefox: true,
    e2e_safari: true,
    safari_xcode: false,
    e2e_website: true,
  });
  assert.deepEqual(classifyChangedFiles([".github/workflows/pr-guard.yml", ".github/CODEOWNERS"]), {
    chrome: false,
    firefox: false,
    safari: false,
    extensions_any: false,
    parity: false,
    website: false,
    scripts: true,
    unit: true,
    packaging_targets: "",
    e2e_chrome: false,
    e2e_firefox: false,
    e2e_safari: false,
    safari_xcode: false,
    e2e_website: false,
  });
  assert.equal(classifyChangedFiles([".gitattributes"]).packaging_targets, "chrome,firefox,safari");
  assert.equal(classifyChangedFiles([".gitattributes"]).safari_xcode, false);
  assert.equal(classifyChangedFiles([".gitattributes"]).e2e_safari, false);

  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "parul-git-changes-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpGit, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmpGit, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmpGit, stdio: "pipe" });
    fs.mkdirSync(path.join(tmpGit, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmpGit, "README.md"), "v1\n");
    execFileSync("git", ["add", "."], { cwd: tmpGit, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpGit, stdio: "pipe" });
    const c1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpGit, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(tmpGit, "docs/index.html"), "<h1>hi</h1>\n");
    execFileSync("git", ["add", "."], { cwd: tmpGit, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "docs change"], { cwd: tmpGit, stdio: "pipe" });

    const ghOut = path.join(tmpGit, "gh_output.txt");
    execFileSync(process.execPath, [path.join(ROOT, "scripts/changes.mjs")], {
      cwd: tmpGit,
      env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_BEFORE_SHA: c1, GITHUB_OUTPUT: ghOut },
      stdio: "pipe",
    });
    const outText = fs.readFileSync(ghOut, "utf8");
    assert.match(outText, /^website=true$/m);
    assert.match(outText, /^e2e_website=true$/m);
    assert.match(outText, /^e2e_chrome=false$/m);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
});

test("CI and Release workflows keep valid change outputs, status gates, and owner protections", () => {
  const ciYml = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const releaseYml = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  const releaseGuardYml = fs.readFileSync(path.join(ROOT, ".github/workflows/release-guard.yml"), "utf8");
  const syncRetryYml = fs.readFileSync(path.join(ROOT, ".github/workflows/sync-retry.yml"), "utf8");
  const manifestSyncYml = fs.readFileSync(path.join(ROOT, ".github/workflows/manifest-sync.yml"), "utf8");
  const syncManifestsJs = fs.readFileSync(path.join(ROOT, "scripts/sync-manifests.mjs"), "utf8");
  const prGuardYml = fs.readFileSync(path.join(ROOT, ".github/workflows/pr-guard.yml"), "utf8");
  const codeowners = fs.readFileSync(path.join(ROOT, ".github/CODEOWNERS"), "utf8");
  const actionYml = fs.readFileSync(path.join(ROOT, ".github/actions/setup-playwright/action.yml"), "utf8");

  const validKeys = new Set(Object.keys(classifyChangedFiles([])));
  for (const match of ciYml.matchAll(/needs\.changes\.outputs\.([a-z0-9_]+)/g)) {
    assert.ok(validKeys.has(match[1]), `ci.yml references unknown changes output key: ${match[1]}`);
  }

  const jobsSection = ciYml.slice(ciYml.indexOf("\njobs:\n"));
  const needsMatch = jobsSection.match(/ci-status:[\s\S]*?needs:\s*\[([^\]]+)\]/);
  assert.ok(needsMatch, "ci-status job missing needs list");
  const gatedJobs = new Set(needsMatch[1].split(",").map(s => s.trim()));
  for (const jobMatch of jobsSection.matchAll(/^  ([a-z0-9-]+):\s*$/gm)) {
    const jobName = jobMatch[1];
    if (jobName !== "ci-status") {
      assert.ok(gatedJobs.has(jobName), `Job "${jobName}" is not gated by ci-status`);
    }
  }

  for (const job of ["unit-tests", "package-verify"]) {
    const blockMatch = jobsSection.match(new RegExp(`^  ${job}:[\\s\\S]*?(?=^  [a-z0-9-]+:|(?![\\s\\S]))`, "m"));
    assert.ok(blockMatch, `Missing ${job} block`);
    assert.match(blockMatch[0], /needs:\s*\[changes,\s*static-checks\]/, `${job} must fail fast on static-checks`);
    assert.match(blockMatch[0], /needs\.static-checks\.result\s*!=\s*'failure'/);
  }

  for (const heavyJob of ["e2e-chrome", "e2e-firefox", "e2e-safari", "safari-xcode", "website-verify"]) {
    const blockMatch = jobsSection.match(new RegExp(`^  ${heavyJob}:[\\s\\S]*?(?=^  [a-z0-9-]+:|(?![\\s\\S]))`, "m"));
    assert.ok(blockMatch, `Missing ${heavyJob} block`);
    assert.match(
      blockMatch[0],
      /needs:\s*\[changes,\s*static-checks,\s*unit-tests,\s*package-verify\]/,
      `${heavyJob} must fail fast on static-checks, unit-tests, and package-verify`
    );
    assert.match(blockMatch[0], /needs\.changes\.result\s*==\s*'success'/);
    assert.match(blockMatch[0], /needs\.static-checks\.result\s*!=\s*'failure'/);
    assert.match(blockMatch[0], /needs\.static-checks\.result\s*!=\s*'cancelled'/);
    assert.match(blockMatch[0], /needs\.unit-tests\.result\s*!=\s*'failure'/);
    assert.match(blockMatch[0], /needs\.unit-tests\.result\s*!=\s*'cancelled'/);
    assert.match(blockMatch[0], /needs\.package-verify\.result\s*!=\s*'failure'/);
    assert.match(blockMatch[0], /needs\.package-verify\.result\s*!=\s*'cancelled'/);
  }

  validateWorkflowAndTooling(ROOT);

  assert.match(ciYml, /^permissions:\s*\{\s*\}/m);
  assert.match(releaseYml, /^permissions:\s*\{\s*\}/m);
  assert.match(releaseYml, /github\.ref\s*==\s*'refs\/heads\/main'/);
  assert.match(releaseYml, /\$\{GITHUB_ACTOR,,\}"\s*!=\s*"\$\{GITHUB_REPOSITORY_OWNER,,\}"/);
  assert.match(releaseYml, /environment:\s*\r?\n\s*name:\s*production/);
  assert.match(actionYml, /--no-shell/);
  assert.match(ciYml, /CONFIGURATION_BUILD_DIR="\$BUILD_DIR"/);
  assert.doesNotMatch(prGuardYml, /\bpull_request_target\b/);
  assert.match(prGuardYml, /\bpull_request:/);
  assert.match(prGuardYml, /branches:\s*\[main\]/);
  assert.match(prGuardYml, /pull-requests:\s*read/);
  assert.match(prGuardYml, /^permissions:\s*\{\s*\}/m);
  assert.doesNotMatch(prGuardYml, /actions\/checkout/);
  assert.match(prGuardYml, /gh api --paginate/);
  assert.match(prGuardYml, /readFileSync\(0,\s*"utf8"\)/);
  assert.match(prGuardYml, /previous_filename/);
  assert.match(prGuardYml, /exit 1/);
  assert.match(prGuardYml, /concurrency:/);
  assert.doesNotMatch(releaseYml, /custom_version|next-patch|input_mode/i);
  assert.match(releaseYml, /refs\/tags\/\$\{TARGET_TAG\}\^\{commit\}/);
  assert.match(releaseYml, /x\.tagName===t/);
  assert.match(releaseYml, /gh release delete "\$old_tag" --yes --cleanup-tag <\/dev\/null/);
  assert.match(releaseYml, /REPO_SYNC_TOKEN/);
  assert.match(releaseYml, /sync-manifests\.mjs --mode=release/);
  assert.match(syncRetryYml, /^permissions:\s*\{\s*\}/m);
  assert.match(syncRetryYml, /cron:/);
  assert.match(syncRetryYml, /sync-manifests\.mjs --mode=retry/);
  assert.match(manifestSyncYml, /^permissions:\s*\{\s*\}/m);
  assert.match(manifestSyncYml, /workflow_dispatch:/);
  assert.match(manifestSyncYml, /sync-manifests\.mjs --mode=manual/);
  assert.match(syncManifestsJs, /"--auto",\s*"--squash",\s*"--delete-branch"/);
  assert.match(releaseYml, /has-changes/);
  assert.match(releaseYml, /STABLE_PENDING/);
  assert.doesNotMatch(releaseYml, /BEFORE_HAS_VERSION/);
  assert.match(releaseYml, /repair_stable/);
  assert.match(releaseYml, /--invert-grep/);
  assert.match(releaseYml, /format-notes/);
  assert.doesNotMatch(releaseYml, /targetCommitish/);
  assert.match(releaseGuardYml, /^permissions:\s*\{\s*\}/m);
  assert.match(releaseGuardYml, /types:\s*\[published,\s*prereleased,\s*released\]/);
  assert.match(releaseGuardYml, /github\.event\.release\.author\.login != 'github-actions\[bot\]'/);
  assert.match(releaseGuardYml, /gh release delete "\$RELEASE_TAG" --repo "\$REPO" --yes --cleanup-tag/);
  assert.match(releaseGuardYml, /gh workflow run release\.yml/);
  assert.match(releaseGuardYml, /-f repair_stable=true/);
  for (const protectedFile of ["version", ".github/workflows/pr-guard.yml", ".github/codeowners"]) {
    assert.ok(prGuardYml.includes(`"${protectedFile}"`), `pr-guard.yml must protect ${protectedFile}`);
  }
  assert.ok(!prGuardYml.includes('".github/workflows/release.yml"'), "contributors may propose release.yml upgrades");
  assert.match(codeowners, /@meel-ayush/);
});

test("lint validates browser compatibility matrix, unsafe code patterns, and metadata parity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parul-lint-"));
  try {
    for (const t of ALL_TARGETS) {
      fs.cpSync(path.join(ROOT, "extensions", t), path.join(tmp, "extensions", t), { recursive: true });
      validateExtensionTarget(t, tmp);
    }
    const readM = t => JSON.parse(fs.readFileSync(path.join(tmp, "extensions", t, "manifest.json"), "utf8"));
    const writeM = (t, data) => fs.writeFileSync(path.join(tmp, "extensions", t, "manifest.json"), JSON.stringify(data, null, 2));
    const curVer = readM("chrome").version;
    const nextVer = bumpSemVer(curVer, "minor");
    fs.writeFileSync(path.join(tmp, "VERSION"), `${curVer}\n`);
    validateReleaseMetadataParity(tmp);

    const originals = Object.fromEntries(ALL_TARGETS.map(t => [t, fs.readFileSync(path.join(tmp, "extensions", t, "manifest.json"), "utf8")]));
    const restoreManifests = () => {
      for (const t of ALL_TARGETS) {
        fs.writeFileSync(path.join(tmp, "extensions", t, "manifest.json"), originals[t], "utf8");
      }
    };

    const chromeValidSplit = readM("chrome");
    chromeValidSplit.incognito = "split";
    const firefoxValidSpanning = readM("firefox");
    firefoxValidSpanning.incognito = "spanning";
    writeM("chrome", chromeValidSplit);
    writeM("firefox", firefoxValidSpanning);
    validateExtensionTarget("chrome", tmp);
    validateExtensionTarget("firefox", tmp);
    validateReleaseMetadataParity(tmp);

    const origChromeContent = fs.readFileSync(path.join(tmp, "extensions/chrome/content.js"), "utf8");
    fs.writeFileSync(
      path.join(tmp, "extensions/chrome/content.js"),
      origChromeContent +
        '\n// contributor note: do not use eval() or http://legacy.example\n/* never call document.write() */\nconst div = {}; div.innerHTML = "<span style=\\"color:red;\\">&amp;</span>";\nconst sameHtml = div.innerHTML === "";\nconst safeRegex = /eval\\(/;\n'
    );
    validateExtensionTarget("chrome", tmp);
    validateReleaseMetadataParity(tmp);
    fs.writeFileSync(path.join(tmp, "extensions/chrome/content.js"), origChromeContent);

    const badManifestCases = [
      { target: "firefox", mutate: m => { m.incognito = "split"; }, re: /unsupported incognito mode/ },
      { target: "safari", mutate: m => { m.incognito = "split"; }, re: /unsupported incognito mode/ },
      { target: "chrome", mutate: m => { m.incognito = "not_allowed"; }, re: /unsupported incognito mode/ },
      { target: "chrome", mutate: m => { m.background.scripts = ["bg.js"]; }, re: /unsupported background\.scripts/ },
      { target: "firefox", mutate: m => { m.background.service_worker = "sw.js"; }, re: /unsupported background\.service_worker/ },
      { target: "safari", mutate: m => { m.background = { scripts: ["bg.js"], persistent: true }; }, re: /unsupported background\.persistent/ },
      { target: "firefox", mutate: m => { m.update_url = "https://example.com/u.xml"; }, re: /unsupported or disallowed manifest key "update_url"/ },
      { target: "safari", mutate: m => { m.minimum_chrome_version = "121"; }, re: /unsupported or disallowed manifest key "minimum_chrome_version"/ },
      { target: "chrome", mutate: m => { m.browser_action = {}; }, re: /disallowed manifest key "browser_action"/ },
      { target: "chrome", mutate: m => { m.content_security_policy = { extension_pages: "script-src 'self' 'unsafe-eval'" }; }, re: /unsafe CSP directive/ },
      { target: "chrome", mutate: m => { m.host_permissions.push("<all_urls>"); }, re: /overly broad host_permission/ },
      { target: "chrome", mutate: m => { m.host_permissions.push("https://*.com/*"); }, re: /overly broad host_permission/ },
      { target: "chrome", mutate: m => { m.host_permissions.push("https://*.co.uk/*"); }, re: /overly broad host_permission/ },
      { target: "chrome", mutate: m => { m.host_permissions.push("https://u:p@elearning.paruluniversity.ac.in/*"); }, re: /invalid host_permission/ },
      { target: "chrome", mutate: m => { m.icons["16"] = "../secret.png"; }, re: /path traversal/ },
      { target: "chrome", mutate: m => { m.content_security_policy = []; }, re: /must be an object/ },
      { target: "firefox", mutate: m => { m.host_permissions.push("http://elearning.paruluniversity.ac.in/*"); }, re: /must use https:\/\// },
    ];

    for (const tc of badManifestCases) {
      restoreManifests();
      const m = readM(tc.target);
      tc.mutate(m);
      writeM(tc.target, m);
      assert.throws(() => validateExtensionTarget(tc.target, tmp), tc.re, `Expected lint rejection on ${tc.target}`);
    }
    restoreManifests();

    const scriptTests = [
      { target: "chrome", file: "content.js", append: '\nsetTimeout("alert(1)", 10);\n', re: /string-argument timer/ },
      { target: "chrome", file: "content.js", append: "\neval('1+1');\n", re: /eval\(\)/ },
      { target: "chrome", file: "content.js", append: "\nnew Function('return 1')();\n", re: /new Function\(\)/ },
      { target: "chrome", file: "content.js", append: "\nel.outerHTML = 'x';\n", re: /outerHTML assignment/ },
      { target: "chrome", file: "content.js", append: "\ndocument.execCommand('copy');\n", re: /document\.execCommand/ },
      { target: "chrome", file: "content.js", append: "\nchrome.extension.getURL('a');\n", re: /chrome\.extension API/ },
      { target: "chrome", file: "content.js", append: "\nconst o = {}; o.__proto__ = null;\n", re: /__proto__/ },
      { target: "chrome", file: "content.js", append: '\nlocation.href = "javascript:alert(1)";\n', re: /javascript: navigation sink/ },
      { target: "chrome", file: "content.js", append: '\nconst u = "http://evil.example.com/a.pdf";\n', re: /insecure http:\/\/ URL/ },
      { target: "chrome", file: "content.js", append: '\nconst payload = "x"; document.body.innerHTML = payload;\n', re: /Dynamic innerHTML/ },
      { target: "chrome", file: "content.js", append: '\nconst payload = "x"; document.body.innerHTML += payload;\n', re: /Dynamic innerHTML/ },
      { target: "chrome", file: "service-worker.js", append: "\nwindow.foo = 1;\n", re: /unavailable in MV3 background/ },
      { target: "chrome", file: "service-worker.js", append: "\nconst x = new XMLHttpRequest();\n", re: /XMLHttpRequest unavailable in MV3 background/ },
      { target: "safari", file: "content.js", append: "\nchrome.downloads.download({});\n", re: /Undeclared downloads API/ },
    ];

    for (const sc of scriptTests) {
      const fp = path.join(tmp, "extensions", sc.target, sc.file);
      const orig = fs.readFileSync(fp, "utf8");
      try {
        fs.writeFileSync(fp, orig + sc.append);
        assert.throws(() => validateExtensionTarget(sc.target, tmp), sc.re, `Expected JS rejection on ${sc.target}/${sc.file}`);
      } finally {
        fs.writeFileSync(fp, orig);
      }
    }

    const driftChrome = readM("chrome");
    driftChrome.version = bumpSemVer(curVer, "patch");
    writeM("chrome", driftChrome);
    assert.throws(() => validateReleaseMetadataParity(tmp), /manifest\.version drifted/);

    restoreManifests();
    const driftDesc = readM("chrome");
    driftDesc.description = "Different description";
    writeM("chrome", driftDesc);
    assert.throws(() => validateReleaseMetadataParity(tmp), /manifest\.description drifted/);

    restoreManifests();
    const safariM = readM("safari");
    const safariIcon48 = path.join(tmp, "extensions/safari", safariM.icons["48"]);
    const origIconBytes = fs.readFileSync(safariIcon48);
    const mutatedBytes = Buffer.from(origIconBytes);
    mutatedBytes[mutatedBytes.length - 1] ^= 0x01;
    fs.writeFileSync(safariIcon48, mutatedBytes);
    assert.throws(() => validateReleaseMetadataParity(tmp), /icon 48px drifted/);
    fs.writeFileSync(safariIcon48, origIconBytes);

    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: curVer }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: curVer, packages: { "": { version: curVer } } }));
    fs.mkdirSync(path.join(tmp, ".github/workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "# Contributor comment mentioning actions/checkout@v4 and pull_request_target\npermissions: {}\nsteps:\n  - uses: actions/checkout@v7\n  - run: echo ok\n"
    );
    validateWorkflowAndTooling(tmp);

    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\njobs:\n  build_app:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n"
    );
    assert.throws(() => validateWorkflowAndTooling(tmp), /must define timeout-minutes/);

    fs.mkdirSync(path.join(tmp, ".github/actions/workflows-helper"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".github/actions/workflows-helper/action.yml"),
      "name: Helper\nruns:\n  using: composite\n  steps:\n    - run: echo ok\n"
    );
    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\njobs:\n  build_app:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: |2\n          echo ${{ inputs.bad }}\n"
    );
    assert.throws(() => validateWorkflowAndTooling(tmp), /Unsafe expression interpolation/);
    fs.rmSync(path.join(tmp, ".github/actions/workflows-helper"), { recursive: true, force: true });

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "steps:\n  - uses: actions/checkout@v7\n");
    assert.throws(() => validateWorkflowAndTooling(tmp), /must restrict top-level permissions/);

    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\non: pull_request_target\nsteps:\n  - uses: actions/checkout@v7\n"
    );
    assert.throws(() => validateWorkflowAndTooling(tmp), /must not use actions\/checkout/);

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "permissions: {}\nsteps:\n  - uses: actions/checkout@v4\n");
    assert.throws(() => validateWorkflowAndTooling(tmp), /Deprecated Node 20 GitHub Action/);

    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\nsteps:\n  - run: |\n      echo ${{ inputs.bad }}\n"
    );
    assert.throws(() => validateWorkflowAndTooling(tmp), /Unsafe expression interpolation/);

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "permissions: {}\nsteps:\n  - run: echo ${{ github.head_ref }}\n");
    assert.throws(() => validateWorkflowAndTooling(tmp), /Unsafe inline expression/);

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "permissions: {}\nsteps:\n  - run: gh release list --json tagName,targetCommitish\n");
    assert.throws(() => validateWorkflowAndTooling(tmp), /Invalid gh release list --json field/);

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "permissions: {}\nsteps:\n  - run: gh run list --json status,bogusRunField\n");
    assert.throws(() => validateWorkflowAndTooling(tmp), /Invalid gh run list --json field/);

    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\nsteps:\n  - run: | # note\n      echo ${{ inputs.bad }}\n"
    );
    assert.throws(() => validateWorkflowAndTooling(tmp), /Unsafe expression interpolation/);

    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "permissions: {}\nsteps:\n  - uses: actions/checkout@v7\n");
    fs.writeFileSync(path.join(tmp, "VERSION"), `${nextVer}\n`);
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: curVer }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: curVer, packages: { "": { version: curVer } } }));
    validateReleaseMetadataParity(tmp);
    validateWorkflowAndTooling(tmp);

    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: nextVer }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: nextVer, packages: { "": { version: nextVer } } }));
    assert.throws(() => validateReleaseMetadataParity(tmp), /must match extension manifest version/);

    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: curVer }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: curVer, packages: { "": { version: curVer } } }));
    fs.writeFileSync(
      path.join(tmp, ".github/workflows/ci.yml"),
      "permissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 3\n    steps:\n      - run: |\n          echo \"$MSG\"\n        env:\n          MSG: ${{ github.event.pull_request.title }}\n"
    );
    validateWorkflowAndTooling(tmp);

    fs.writeFileSync(path.join(tmp, "VERSION"), "0.9.0\n");
    assert.throws(() => validateReleaseMetadataParity(tmp), /must not lag behind/);
    assert.throws(() => validateWorkflowAndTooling(tmp), /must not be lower than/);

    fs.writeFileSync(path.join(tmp, "VERSION"), `${curVer}\n`);
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "p", version: curVer }));
    fs.writeFileSync(path.join(tmp, "package-lock.json"), JSON.stringify({ name: "p", version: "9.9.9", packages: { "": { version: "9.9.9" } } }));
    assert.throws(() => validateWorkflowAndTooling(tmp), /package-lock\.json version/);

    fs.mkdirSync(path.join(tmp, "docs/icons"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs/icons/icon-128.png"), "png");
    const bmStub = "javascript:(function(){function isAllowed(u){return u;}function resolve(r){return r;}var url=resolve('');})();";
    const mkDoc = extra => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>T</title><link rel="icon" href="icons/icon-128.png"></head><body>${extra}</body></html>`;
    fs.writeFileSync(path.join(tmp, "docs/index.html"), mkDoc('<a href="privacy.html">Privacy</a>'));
    fs.writeFileSync(
      path.join(tmp, "docs/desktop.html"),
      mkDoc(
        ALL_TARGETS.map(
          t => `<a href="https://github.com/meel-ayush/parul-elearning-pdf-download/releases/latest/download/parul-elearning-pdf-download-${t}.zip">d</a>`
        ).join("")
      )
    );
    fs.writeFileSync(path.join(tmp, "docs/android.html"), mkDoc(`<div id="codePreview">${bmStub}</div>`));
    fs.writeFileSync(path.join(tmp, "docs/ios.html"), mkDoc(`<div id="safariCode">${bmStub}</div><div id="chromeCode">${bmStub}</div>`));
    fs.writeFileSync(path.join(tmp, "docs/privacy.html"), mkDoc("ok"));
    validateDocsAndBookmarklets(tmp);
    fs.writeFileSync(path.join(tmp, "docs/privacy.html"), mkDoc('<a href="https://example.com" target="_blank">ext</a>'));
    assert.throws(() => validateDocsAndBookmarklets(tmp), /rel="noopener noreferrer"/);
    fs.writeFileSync(path.join(tmp, "docs/privacy.html"), mkDoc("ok"));
    fs.writeFileSync(path.join(tmp, "README.md"), "root\n");
    const indexHtml = fs.readFileSync(path.join(tmp, "docs/index.html"), "utf8");
    fs.writeFileSync(path.join(tmp, "docs/index.html"), indexHtml.replace("privacy.html", "../README.md"));
    assert.throws(() => validateDocsAndBookmarklets(tmp), /Path escapes docs root/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bookmarklet reader decodes escaped HTML and rejects markup that browsers would truncate", () => {
  const wrap = body => `<div id="demo" class="code-preview">javascript:${body}</div>`;
  const escape = js => js.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const js = 'for(var i=0;i<n&&n>0;i++){var s="&lt;";}';
  assert.equal(readBookmarkletSource(wrap(escape(js)), "demo"), js, "escaped source must round-trip without double decoding");

  // A raw "<" before a letter starts an HTML tag, so the copied code is silently truncated even
  // though the raw file text is still valid JavaScript.
  assert.throws(() => readBookmarkletSource(wrap("for(var i=0;i<ifrs.length;i++){}"), "demo"), /raw "<" or ">"/);
  assert.throws(() => readBookmarkletSource(wrap("if(a.length>0){}"), "demo"), /raw "<" or ">"/);
  assert.throws(() => readBookmarkletSource(wrap("if(a&&b){}"), "demo"), /bare "&"/);
  assert.throws(() => readBookmarkletSource("<div></div>", "demo", "page.html"), /Missing bookmarklet #demo in page\.html/);
});

test("packager and lint CLIs reject tampering and unknown flags", () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "parul-dist-"));
  const env = { ...process.env, PARUL_DIST_DIR: tmpDist };
  try {
    execFileSync(process.execPath, [path.join(ROOT, "scripts/build-zips.mjs"), "--targets=chrome,firefox"], { env, stdio: "pipe" });
    execFileSync(process.execPath, [path.join(ROOT, "scripts/verify-zips.mjs"), "--targets=chrome,firefox"], { env, stdio: "pipe" });
    execFileSync(process.execPath, [path.join(ROOT, "scripts/verify-zips.mjs"), "--targets=chrome"], { env, stdio: "pipe" });

    const chromeZipPath = path.join(tmpDist, "parul-elearning-pdf-download-chrome.zip");
    const origZip = fs.readFileSync(chromeZipPath);
    const badZip = Buffer.from(origZip);
    badZip[badZip.length - 10] ^= 0xff;
    fs.writeFileSync(chromeZipPath, badZip);
    assert.throws(() =>
      execFileSync(process.execPath, [path.join(ROOT, "scripts/verify-zips.mjs"), "--targets=chrome"], { env, stdio: "pipe" })
    );

    fs.writeFileSync(chromeZipPath, origZip);
    const sumsFile = path.join(tmpDist, "SHA256SUMS.txt");
    const sumsRaw = fs.readFileSync(sumsFile, "utf8");
    fs.writeFileSync(sumsFile, sumsRaw + sumsRaw);
    assert.throws(() =>
      execFileSync(process.execPath, [path.join(ROOT, "scripts/verify-zips.mjs"), "--targets=chrome"], { env, stdio: "pipe" })
    );
    fs.writeFileSync(sumsFile, sumsRaw);

    fs.writeFileSync(path.join(tmpDist, "extra-unindexed.zip"), origZip);
    assert.throws(() =>
      execFileSync(process.execPath, [path.join(ROOT, "scripts/verify-zips.mjs"), "--targets=chrome"], { env, stdio: "pipe" })
    );
    fs.rmSync(path.join(tmpDist, "extra-unindexed.zip"));

    assert.throws(() =>
      execFileSync(process.execPath, [path.join(ROOT, "scripts/lint.mjs"), "--unknown-flag"], { stdio: "pipe" })
    );
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("manifest sync script handles drift detection, retries, PR lookup, and deduplicated comments", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "parul-sync-"));
  try {
    fs.writeFileSync(path.join(tmpRepo, "VERSION"), "1.1.0\n");
    fs.writeFileSync(path.join(tmpRepo, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
    fs.writeFileSync(path.join(tmpRepo, "package-lock.json"), JSON.stringify({ name: "p", version: "1.0.0", packages: { "": { version: "1.0.0" } } }));
    for (const t of ALL_TARGETS) {
      fs.mkdirSync(path.join(tmpRepo, "extensions", t), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, "extensions", t, "manifest.json"), JSON.stringify({ manifest_version: 3, version: "1.0.0" }));
    }

    assert.equal(isManifestSyncNeeded(tmpRepo), true);

    execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "pipe" });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim();

    let prCreateCalls = 0;
    let mergeCalls = 0;
    const mockExecSuccessOnRetry = (cmd, args, opts) => {
      if (cmd === "git") return execFileSync(cmd, args, opts);
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return "";
      if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
        prCreateCalls++;
        if (prCreateCalls === 1) throw new Error("Transient 502 error");
        return "https://github.com/o/r/pull/9";
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
        mergeCalls++;
        return "";
      }
      return "";
    };

    const okRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "pat_123",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      attempts: 2,
      retryDelayMs: 0,
      execFn: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("push")) return "";
        return mockExecSuccessOnRetry(cmd, args, opts);
      },
    });
    assert.equal(okRes.status, "pr_opened");
    assert.equal(okRes.branch, "sync-manifest-versions");
    assert.equal(okRes.prNumber, "9");
    assert.equal(prCreateCalls, 2);
    assert.equal(mergeCalls, 1);

    let pushCountOnSameOpenPr = 0;
    const sameOpenPrMergeArgs = [];
    const sameOpenPrRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "pat_123",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      retryDelayMs: 0,
      execFn: (cmd, args) => {
        if (cmd === "git" && args.includes("push")) {
          pushCountOnSameOpenPr++;
          return "";
        }
        if (cmd === "gh" && args[1] === "list") return "12";
        if (cmd === "gh" && args[0] === "api") {
          return Buffer.from(JSON.stringify({ version: "1.1.0" })).toString("base64");
        }
        if (cmd === "gh" && args[1] === "view") {
          return JSON.stringify({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [] });
        }
        if (cmd === "gh" && args[1] === "merge") {
          sameOpenPrMergeArgs.push(args);
          return "";
        }
        return "";
      },
    });
    assert.equal(sameOpenPrRes.status, "pr_merged");
    assert.equal(pushCountOnSameOpenPr, 0);
    assert.ok(!sameOpenPrMergeArgs[0].includes("--auto"), "Already-clean sync PR must merge directly without --auto");

    let pendingOpenPrMergeArgs = [];
    const pendingOpenPrRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "pat_123",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      retryDelayMs: 0,
      execFn: (cmd, args) => {
        if (cmd === "gh" && args[1] === "list") return "12";
        if (cmd === "gh" && args[0] === "api") {
          return Buffer.from(JSON.stringify({ version: "1.1.0" })).toString("base64");
        }
        if (cmd === "gh" && args[1] === "view") {
          return JSON.stringify({ mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: [] });
        }
        if (cmd === "gh" && args[1] === "merge") {
          pendingOpenPrMergeArgs.push(args);
          if (pendingOpenPrMergeArgs.length === 1) {
            throw new Error("Pull request is in clean status");
          }
          return "";
        }
        return "";
      },
    });
    assert.equal(pendingOpenPrRes.status, "pr_merged");
    assert.equal(pendingOpenPrMergeArgs.length, 2);
    assert.ok(pendingOpenPrMergeArgs[0].includes("--auto"));
    assert.ok(!pendingOpenPrMergeArgs[1].includes("--auto"));

    let pushCountOnConflict = 0;
    let conflictComment = "";
    const conflictedPrRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "pat_123",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      execFn: (cmd, args, opts) => {
        if (cmd === "git") {
          if (args.includes("push")) {
            pushCountOnConflict++;
            return "";
          }
          return execFileSync(cmd, args, opts);
        }
        if (cmd === "gh" && args[1] === "list") return "12";
        if (cmd === "gh" && args[0] === "api") {
          return Buffer.from(JSON.stringify({ version: "1.1.0" })).toString("base64");
        }
        if (cmd === "gh" && args[1] === "view") {
          return JSON.stringify({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", statusCheckRollup: [] });
        }
        if (cmd === "gh" && args[1] === "comment") {
          conflictComment = args[args.indexOf("--body") + 1];
          return "";
        }
        return "";
      },
    });
    assert.equal(conflictedPrRes.status, "pr_opened");
    assert.equal(pushCountOnConflict, 1);
    assert.match(conflictComment, /Refreshed this sync PR/);

    execFileSync("git", ["reset", "--hard", baseSha], { cwd: tmpRepo, stdio: "pipe" });

    let editedTitle = "";
    let commentedUpdate = "";
    let pushCountOnSupersede = 0;
    const supersededPrRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "pat_123",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      execFn: (cmd, args, opts) => {
        if (cmd === "git") {
          if (args.includes("push")) {
            pushCountOnSupersede++;
            return "";
          }
          return execFileSync(cmd, args, opts);
        }
        if (cmd === "gh" && args[1] === "list") return "12";
        if (cmd === "gh" && args[0] === "api") {
          return Buffer.from(JSON.stringify({ version: "1.0.1" })).toString("base64");
        }
        if (cmd === "gh" && args[1] === "edit") {
          editedTitle = args[args.indexOf("--title") + 1];
          return "";
        }
        if (cmd === "gh" && args[1] === "comment") {
          commentedUpdate = args[args.indexOf("--body") + 1];
          return "";
        }
        return "";
      },
    });
    assert.equal(supersededPrRes.status, "pr_opened");
    assert.equal(supersededPrRes.prNumber, "12");
    assert.equal(pushCountOnSupersede, 1);
    assert.equal(editedTitle, "Sync manifest versions to v1.1.0");
    assert.match(commentedUpdate, /v1\.0\.1.*v1\.1\.0/);

    const apiReleaseTime = getLastStableReleaseTimeSec({
      repo: "o/r",
      ghToken: "tok",
      rootDir: tmpRepo,
      execFn: () =>
        JSON.stringify([
          { event: "schedule", updatedAt: "2026-12-05T12:00:00Z" },
          { event: "workflow_dispatch", updatedAt: "2026-12-05T10:00:00Z" },
        ]),
    });
    assert.equal(apiReleaseTime, Math.floor(Date.parse("2026-12-05T10:00:00Z") / 1000));
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim(), baseSha);
    const branchPkg = JSON.parse(execFileSync("git", ["show", "sync-manifest-versions:package.json"], { cwd: tmpRepo, encoding: "utf8" }));
    assert.equal(branchPkg.version, "1.1.0");
    const branchChromeManifest = JSON.parse(
      execFileSync("git", ["show", "sync-manifest-versions:extensions/chrome/manifest.json"], { cwd: tmpRepo, encoding: "utf8" })
    );
    assert.equal(branchChromeManifest.version, "1.1.0");
    assert.equal(isManifestSyncNeeded(tmpRepo), true);

    execFileSync("git", ["reset", "--hard", baseSha], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(isManifestSyncNeeded(tmpRepo), true);
    const failNoToken = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "",
      ghToken: "",
      repo: "o/r",
      baseSha,
      execFn: execFileSync,
    });
    assert.equal(failNoToken.status, "failed");
    assert.match(failNoToken.reason, /REPO_SYNC_TOKEN/);
    assert.equal(isManifestSyncNeeded(tmpRepo), true);

    const failWithPat = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "secret_pat_value",
      ghToken: "gh_123",
      repo: "o/r",
      baseSha,
      attempts: 1,
      retryDelayMs: 0,
      execFn: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("push")) {
          const e = new Error("Command failed: git -c http.https://github.com/.extraheader=AUTHORIZATION: basic xxx push");
          e.stderr = Buffer.from("remote: Permission denied to repo\n");
          throw e;
        }
        return execFileSync(cmd, args, opts);
      },
    });
    assert.equal(failWithPat.status, "failed");
    assert.equal(failWithPat.reason, "remote: Permission denied to repo");
    assert.doesNotMatch(failWithPat.reason, /extraheader|secret_pat_value/);

    execFileSync("git", ["reset", "--hard", baseSha], { cwd: tmpRepo, stdio: "pipe" });
    syncAllVersions("1.1.0", tmpRepo);
    const alreadyRes = await attemptManifestSync({
      rootDir: tmpRepo,
      version: "1.1.0",
      syncToken: "",
      ghToken: "",
      repo: "o/r",
      baseSha,
      execFn: execFileSync,
    });
    assert.equal(alreadyRes.status, "already_synced");

    const prNum = findVersionUpdatePr({
      repo: "o/r",
      sha: baseSha,
      ghToken: "tok",
      execFn: () => JSON.stringify([{ number: 7, merged_at: null }, { number: 8, merged_at: "2026-12-05T00:00:00Z" }]),
    });
    assert.equal(prNum, 8);

    const commentBody = buildFailureComment({
      version: "1.1.0",
      reason: "Token expired",
      runUrl: "https://github.com/o/r/actions/runs/999",
      workflowUrl: "https://github.com/o/r/actions/workflows/manifest-sync.yml",
    });
    assert.match(commentBody, /actions\/workflows\/manifest-sync\.yml/);
    assert.match(commentBody, /actions\/runs\/999/);

    const postedComments = [];
    const mockCommentExec = (cmd, args) => {
      if (cmd === "gh" && args[1] === "view") return postedComments.join("\n");
      if (cmd === "gh" && args[1] === "comment") {
        postedComments.push(args[args.indexOf("--body") + 1]);
        return "";
      }
      return "";
    };
    assert.equal(
      postSyncFailureComment({ repo: "o/r", prNumber: 8, body: commentBody, version: "1.1.0", ghToken: "tok", execFn: mockCommentExec }),
      true
    );
    assert.equal(
      postSyncFailureComment({ repo: "o/r", prNumber: 8, body: commentBody, version: "1.1.0", ghToken: "tok", execFn: mockCommentExec }),
      false
    );
    assert.equal(postedComments.length, 1);

    execFileSync("git", ["reset", "--hard", baseSha], { cwd: tmpRepo, stdio: "pipe" });
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "docs update\n");
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Update README"], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: baseSha }), false);

    fs.mkdirSync(path.join(tmpRepo, "tests/unit"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "tests/unit/dummy.test.mjs"), "export const x = 1;\n");
    fs.mkdirSync(path.join(tmpRepo, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "scripts/lint.mjs"), "export const y = 1;\n");
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Update lint and unit tests only"], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: baseSha }), false);

    syncAllVersions("1.1.0", tmpRepo);
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Sync manifest versions to v1.1.0 (#15)"], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: baseSha }), false);

    fs.writeFileSync(path.join(tmpRepo, "scripts/zip.mjs"), "export const z = 1;\n");
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Update zip packager"], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: baseSha }), true);

    const manifestAfterSync = JSON.parse(fs.readFileSync(path.join(tmpRepo, "extensions/chrome/manifest.json"), "utf8"));
    manifestAfterSync.incognito = "split";
    fs.writeFileSync(path.join(tmpRepo, "extensions/chrome/manifest.json"), JSON.stringify(manifestAfterSync, null, 2));
    execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "Enable Chrome split incognito mode"], { cwd: tmpRepo, stdio: "pipe" });
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: baseSha }), true);
    const futureHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim();
    assert.equal(hasMeaningfulReleaseChanges({ rootDir: tmpRepo, diffBase: futureHead, headRef: baseSha }), false);

    assert.deepEqual(
      resolveSyncCommitAuthor({ rootDir: tmpRepo, repo: "meel-ayush/parul-elearning-pdf-download" }),
      { name: "CI", email: "ci@example.com" }
    );
    const botSkipAuthor = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "",
      ghToken: "",
      execFn: (cmd, args) => {
        if (cmd === "git" && args.includes("VERSION")) return "";
        if (cmd === "git") return "github-actions[bot]|41898282+github-actions[bot]@users.noreply.github.com\nAyush Meel|ayushmeel.dev@gmail.com\n";
        throw new Error("should not hit API when offline fallback has human author");
      },
    });
    assert.deepEqual(botSkipAuthor, { name: "Ayush Meel", email: "ayushmeel.dev@gmail.com" });

    const apiAuthor = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "pat",
      execFn: (cmd, args) => {
        if (cmd === "git") return "github-actions[bot]|41898282+github-actions[bot]@users.noreply.github.com\n";
        if (cmd === "gh" && args[1] === "user") {
          return JSON.stringify({ id: 278634967, login: "meel-ayush", name: "Ayush Meel", email: null });
        }
        throw new Error("unexpected");
      },
    });
    assert.deepEqual(apiAuthor, { name: "Ayush Meel", email: "278634967+meel-ayush@users.noreply.github.com" });

    const expiredPatRetryAuthor = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "expired_pat",
      ghToken: "valid_gh",
      execFn: (cmd, args) => {
        if (cmd === "git") return "";
        if (cmd === "gh" && args[1] === "user") throw new Error("401 Bad credentials");
        if (cmd === "gh" && args[1] === "users/meel-ayush") {
          return JSON.stringify({ id: 278634967, login: "meel-ayush", name: "Ayush Meel", email: null });
        }
        throw new Error("unexpected");
      },
    });
    assert.deepEqual(expiredPatRetryAuthor, { name: "Ayush Meel", email: "278634967+meel-ayush@users.noreply.github.com" });

    const shallowContributorFallsBackToOwnerApi = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "",
      ghToken: "valid_gh",
      execFn: (cmd, args) => {
        if (cmd === "git" && args.includes("VERSION")) return "";
        if (cmd === "git") return "External Contributor|contrib@example.com\n";
        if (cmd === "gh" && args[1] === "users/meel-ayush") {
          return JSON.stringify({ id: 278634967, login: "meel-ayush", name: "Ayush Meel", email: "ayushmeel.dev@gmail.com", type: "User" });
        }
        throw new Error("unexpected");
      },
    });
    assert.deepEqual(shallowContributorFallsBackToOwnerApi, { name: "Ayush Meel", email: "ayushmeel.dev@gmail.com" });

    const botApiTokenSkipped = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "bot_pat",
      ghToken: "valid_gh",
      execFn: (cmd, args) => {
        if (cmd === "git") return "";
        if (cmd === "gh" && args[1] === "user") {
          return JSON.stringify({ id: 99, login: "custom-app[bot]", name: "Custom App", email: null, type: "Bot" });
        }
        if (cmd === "gh" && args[1] === "users/meel-ayush") {
          return JSON.stringify({ id: 278634967, login: "meel-ayush", name: "Ayush Meel", email: "ayushmeel.dev@gmail.com", type: "User" });
        }
        throw new Error("unexpected");
      },
    });
    assert.deepEqual(botApiTokenSkipped, { name: "Ayush Meel", email: "ayushmeel.dev@gmail.com" });

    const offlineFallbackAuthor = resolveSyncCommitAuthor({
      rootDir: tmpRepo,
      repo: "meel-ayush/parul-elearning-pdf-download",
      syncToken: "",
      ghToken: "",
      execFn: () => {
        throw new Error("no git or gh");
      },
    });
    assert.equal(offlineFallbackAuthor.name, "meel-ayush");
    assert.doesNotMatch(`${offlineFallbackAuthor.name} ${offlineFallbackAuthor.email}`, /\[bot\]/i);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
