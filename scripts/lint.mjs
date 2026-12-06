import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { REPO_HOMEPAGE, TARGETS } from "./config.mjs";
import { compareSemVer, parseSemVer } from "./release.mjs";
import { readVersionFile } from "./version.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const ROOT = path.resolve(path.dirname(SELF_PATH), "..");
const VALID_FLAGS = new Set([
  "--all",
  "--extensions",
  ...TARGETS.map(t => `--${t}`),
  "--parity",
  "--scripts",
  "--docs",
]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ALLOWED_PERMISSIONS = new Set(["downloads"]);
const BANNED_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini", ".env"]);
const BANNED_EXTS = new Set([".pem", ".key", ".crx", ".xpi", ".zip"]);
const OVERBROAD_HOST_PATTERNS = new Set(["<all_urls>", "*://*/*", "https://*/*", "http://*/*", "http://*"]);
const COMMON_FORBIDDEN_MANIFEST_KEYS = ["browser_action", "page_action", "externally_connectable"];
const GH_RELEASE_LIST_FIELDS = new Set(["createdAt", "isDraft", "isImmutable", "isLatest", "isPrerelease", "name", "publishedAt", "tagName"]);
const GH_RUN_LIST_FIELDS = new Set([
  "attempt",
  "conclusion",
  "createdAt",
  "databaseId",
  "displayTitle",
  "event",
  "headBranch",
  "headSha",
  "name",
  "number",
  "startedAt",
  "status",
  "updatedAt",
  "url",
  "workflowDatabaseId",
  "workflowName",
]);

const MANIFEST_COMPAT = {
  chrome: {
    allowedIncognito: new Set(["spanning", "split"]),
    forbiddenTopLevelKeys: ["browser_specific_settings", "applications"],
    forbiddenBackgroundKeys: ["scripts", "page", "persistent"],
    requiresDownloads: true,
    backgroundMode: "service_worker",
  },
  firefox: {
    allowedIncognito: new Set(["spanning"]),
    forbiddenTopLevelKeys: ["minimum_chrome_version", "update_url", "key", "offline_enabled", "sandbox"],
    forbiddenBackgroundKeys: ["service_worker", "page", "persistent"],
    requiresDownloads: true,
    backgroundMode: "scripts",
  },
  safari: {
    allowedIncognito: new Set(["spanning"]),
    forbiddenTopLevelKeys: ["minimum_chrome_version", "update_url", "key", "offline_enabled"],
    forbiddenBackgroundKeys: ["page", "persistent"],
    requiresDownloads: false,
    backgroundMode: "optional",
  },
};

const UNSAFE_JS_PATTERNS = [
  { re: /\beval\s*\(/, label: "eval()" },
  { re: /\bnew\s+Function\s*\(/, label: "new Function()" },
  { re: /\b(?:setTimeout|setInterval)\s*\(\s*["'`]/, label: "string-argument timer" },
  { re: /\bdocument\.write(?:ln)?\s*\(/, label: "document.write()" },
  { re: /\bdocument\.execCommand\s*\(/, label: "deprecated document.execCommand()" },
  { re: /\.outerHTML\s*=/, label: "outerHTML assignment" },
  { re: /\.insertAdjacentHTML\s*\(/, label: "insertAdjacentHTML()" },
  { re: /\bchrome\.extension\./, label: "deprecated MV2 chrome.extension API" },
  { re: /\b__proto__\b/, label: "unsafe __proto__ reference" },
  { re: /(?:window\.open\s*\(\s*|location(?:\.href)?\s*=\s*)["']javascript:/i, label: "javascript: navigation sink" },
  { re: /http:\/\/(?!127\.0\.0\.1|localhost)/i, label: "insecure http:// URL" },
  { re: /ws:\/\/(?!127\.0\.0\.1|localhost)/i, label: "insecure ws:// URL" },
];

const WORKER_DOM_PATTERNS = [
  { re: /\b(?:window|document|localStorage|sessionStorage|alert|confirm|prompt)\s*[.(]/, label: "DOM/WebStorage API unavailable in MV3 background" },
  { re: /\bnew\s+XMLHttpRequest\b/, label: "XMLHttpRequest unavailable in MV3 background" },
];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `PNG file too short: ${filePath}`);
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `Missing IHDR chunk: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "releases") continue;
    assert.ok(!entry.isSymbolicLink(), `Symlinks are disallowed: ${path.join(dir, entry.name)}`);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function stripJsComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let lastWordOrPunct = "";
  let prevChar = "";
  const regexPrevKeywords = new Set(["return", "throw", "case", "delete", "void", "typeof", "in", "instanceof", "new", "await", "yield", "else", "do", "export", "default"]);

  const scanTemplate = () => {
    out += "`";
    i++;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        out += src.slice(i, i + 2);
        i += 2;
      } else if (ch === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        scanCode(1);
        out += "}";
      } else if (ch === "`") {
        out += "`";
        i++;
        lastWordOrPunct = "`";
        prevChar = "`";
        return;
      } else {
        out += ch;
        i++;
      }
    }
  };

  const scanCode = (stopBraceDepth = 0) => {
    let braceDepth = stopBraceDepth;
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];

      if (stopBraceDepth > 0 && ch === "}") {
        braceDepth--;
        if (braceDepth === 0) {
          i++;
          return;
        }
        out += ch;
        lastWordOrPunct = "}";
        prevChar = "}";
        i++;
        continue;
      }

      if (ch === "{") {
        if (stopBraceDepth > 0) braceDepth++;
        out += ch;
        lastWordOrPunct = "{";
        prevChar = "{";
        i++;
        continue;
      }

      if (ch === "'" || ch === '"') {
        const q = ch;
        out += ch;
        i++;
        while (i < n) {
          const c = src[i];
          if (c === "\\") {
            out += src.slice(i, i + 2);
            i += 2;
          } else if (c === q) {
            out += c;
            i++;
            break;
          } else {
            out += c;
            i++;
          }
        }
        lastWordOrPunct = q;
        prevChar = q;
        continue;
      }

      if (ch === "`") {
        scanTemplate();
        continue;
      }

      if (ch === "/" && next === "/") {
        i += 2;
        while (i < n && src[i] !== "\n" && src[i] !== "\r") i++;
        out += " ";
        continue;
      }

      if (ch === "/" && next === "*") {
        i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
          out += src[i] === "\n" ? "\n" : " ";
          i++;
        }
        out += " ";
        i += 2;
        continue;
      }

      if (ch === "/") {
        const isRegexStart =
          prevChar === "" ||
          "([{:;,?=!&|^~+-*/%<>}".includes(prevChar) ||
          regexPrevKeywords.has(lastWordOrPunct);
        if (isRegexStart) {
          out += ch;
          i++;
          let inClass = false;
          while (i < n) {
            const c = src[i];
            if (c === "\\") {
              out += src.slice(i, i + 2);
              i += 2;
            } else if (c === "[") {
              inClass = true;
              out += c;
              i++;
            } else if (c === "]") {
              inClass = false;
              out += c;
              i++;
            } else if (c === "/" && !inClass) {
              out += c;
              i++;
              while (i < n && /[a-z]/i.test(src[i])) {
                out += src[i];
                i++;
              }
              break;
            } else if (c === "\n" || c === "\r") {
              break;
            } else {
              out += c;
              i++;
            }
          }
          lastWordOrPunct = "/";
          prevChar = ")";
          continue;
        }
      }

      if (/[a-zA-Z0-9_$]/.test(ch)) {
        let word = "";
        while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) {
          word += src[i];
          out += src[i];
          i++;
        }
        lastWordOrPunct = word;
        prevChar = word[word.length - 1];
        continue;
      }

      out += ch;
      if (!/\s/.test(ch)) {
        lastWordOrPunct = ch;
        prevChar = ch;
      }
      i++;
    }
  };

  scanCode(0);
  return out;
}

function checkJsSyntax(filePath) {
  execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
}

function assertSafeMatchPattern(pattern, target, label) {
  assert.ok(typeof pattern === "string", `${target}: ${label} must be a string`);
  assert.ok(
    !OVERBROAD_HOST_PATTERNS.has(pattern) &&
      !/^https?:\/\/\*(?:\.(?:com|net|org|edu|gov|io|co|ac|in|uk|us|de|fr)){1,2}\/\*$/i.test(pattern),
    `${target}: overly broad ${label} (${pattern})`
  );
  assert.ok(pattern.startsWith("https://"), `${target}: ${label} must use https:// (${pattern})`);
  assert.match(
    pattern,
    /^https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/.*$/i,
    `${target}: invalid ${label} (${pattern})`
  );
}

function assertSafeRelativeAsset(extDir, relPath, target, label) {
  assert.ok(typeof relPath === "string" && relPath.trim().length > 0, `${target}: empty ${label} path`);
  assert.ok(!path.isAbsolute(relPath) && !relPath.includes("\\"), `${target}: invalid relative ${label} path (${relPath})`);
  const resolved = path.resolve(extDir, relPath);
  const rel = path.relative(extDir, resolved);
  assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `${target}: path traversal in ${label} (${relPath})`);
  assert.ok(fs.existsSync(resolved), `${target}: missing ${label} file ${relPath}`);
  return resolved;
}

function validateManifestSecurity(target, manifest, compat) {
  for (const key of [...COMMON_FORBIDDEN_MANIFEST_KEYS, ...compat.forbiddenTopLevelKeys]) {
    assert.ok(!(key in manifest), `${target}: unsupported or disallowed manifest key "${key}"`);
  }

  if ("incognito" in manifest) {
    assert.ok(
      typeof manifest.incognito === "string" && compat.allowedIncognito.has(manifest.incognito),
      `${target}: unsupported incognito mode "${manifest.incognito}" (allowed: ${[...compat.allowedIncognito].join(", ")})`
    );
  }

  if (manifest.background !== undefined) {
    assert.ok(manifest.background && typeof manifest.background === "object" && !Array.isArray(manifest.background), `${target}: background must be an object`);
    for (const bgKey of compat.forbiddenBackgroundKeys) {
      assert.ok(!(bgKey in manifest.background), `${target}: unsupported background.${bgKey}`);
    }
  }

  if (manifest.action !== undefined) {
    assert.ok(manifest.action && typeof manifest.action === "object" && !Array.isArray(manifest.action), `${target}: action must be an object`);
  }

  if ("content_security_policy" in manifest) {
    assert.ok(
      manifest.content_security_policy && typeof manifest.content_security_policy === "object" && !Array.isArray(manifest.content_security_policy),
      `${target}: MV3 content_security_policy must be an object`
    );
    const pagesPolicy = String(manifest.content_security_policy.extension_pages || "");
    assert.ok(!/unsafe-eval|unsafe-inline/i.test(pagesPolicy), `${target}: unsafe CSP directive in extension_pages`);
    assert.ok(!/http:\/\/(?!127\.0\.0\.1|localhost)/i.test(pagesPolicy), `${target}: insecure http:// source in CSP`);
  }

  if ("web_accessible_resources" in manifest) {
    assert.ok(Array.isArray(manifest.web_accessible_resources), `${target}: web_accessible_resources must be an array`);
    for (const entry of manifest.web_accessible_resources) {
      assert.ok(entry && typeof entry === "object" && !Array.isArray(entry), `${target}: MV3 web_accessible_resources entries must be objects`);
      for (const m of entry.matches || []) {
        assertSafeMatchPattern(m, target, "web_accessible_resources.matches");
      }
    }
  }
}

export function validateExtensionTarget(target, rootDir = ROOT) {
  const compat = MANIFEST_COMPAT[target];
  assert.ok(compat, `Unknown extension target: ${target}`);

  const extDir = path.join(rootDir, "extensions", target);
  const manifestPath = path.join(extDir, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), `Missing manifest: ${manifestPath}`);

  const allFiles = collectFiles(extDir);
  for (const f of allFiles) {
    const base = path.basename(f).toLowerCase();
    const ext = path.extname(base);
    assert.ok(!BANNED_FILES.has(base), `${target}: disallowed file ${path.relative(rootDir, f)}`);
    assert.ok(!BANNED_EXTS.has(ext), `${target}: disallowed binary/secret artifact ${path.relative(rootDir, f)}`);
  }

  const manifest = readJson(manifestPath);
  assert.equal(manifest.manifest_version, 3, `${target}: manifest_version must be 3`);
  assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/, `${target}: invalid SemVer version`);
  assert.ok(typeof manifest.name === "string" && manifest.name.trim().length > 0, `${target}: missing name`);
  assert.ok(typeof manifest.description === "string" && manifest.description.trim().length > 0, `${target}: missing description`);
  assert.ok(typeof manifest.homepage_url === "string" && manifest.homepage_url.startsWith("https://"), `${target}: invalid homepage_url`);

  validateManifestSecurity(target, manifest, compat);

  assert.ok(Array.isArray(manifest.permissions), `${target}: permissions must be an array`);
  for (const perm of manifest.permissions) {
    assert.ok(ALLOWED_PERMISSIONS.has(perm), `${target}: unexpected permission "${perm}"`);
  }

  for (const host of manifest.host_permissions || []) {
    assertSafeMatchPattern(host, target, "host_permission");
  }

  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0, `${target}: missing content_scripts`);
  for (const cs of manifest.content_scripts) {
    assert.ok(Array.isArray(cs.matches) && cs.matches.includes("https://elearning.paruluniversity.ac.in/*"), `${target}: missing portal match pattern`);
    for (const m of cs.matches) {
      assertSafeMatchPattern(m, target, "content_scripts.matches");
    }
    assert.ok(Array.isArray(cs.js) && cs.js.length > 0, `${target}: content_scripts missing js`);
    for (const jsRel of cs.js) {
      assertSafeRelativeAsset(extDir, jsRel, target, "content_script");
    }
  }

  assert.ok(manifest.icons && typeof manifest.icons === "object", `${target}: missing icons`);
  for (const size of ["16", "32", "48", "128"]) {
    const iconRel = manifest.icons[size];
    assert.ok(iconRel, `${target}: missing icon size ${size}`);
    const iconPath = assertSafeRelativeAsset(extDir, iconRel, target, `icon.${size}`);
    const dims = readPngDimensions(iconPath);
    const expected = Number(size);
    assert.deepEqual(dims, { width: expected, height: expected }, `${target}: icon ${iconRel} expected ${expected}x${expected}, got ${dims.width}x${dims.height}`);
  }

  if (compat.requiresDownloads) {
    assert.ok(manifest.permissions.includes("downloads"), `${target}: missing downloads permission`);
    assert.ok(manifest.host_permissions?.includes("https://elearning.paruluniversity.ac.in/*"), `${target}: missing portal host_permission`);
  }

  const backgroundFiles = new Set();
  if (compat.backgroundMode === "service_worker") {
    assert.ok(manifest.background?.service_worker, `${target}: missing background.service_worker`);
    const swPath = assertSafeRelativeAsset(extDir, manifest.background.service_worker, target, "background.service_worker");
    backgroundFiles.add(path.resolve(swPath));
  } else if (compat.backgroundMode === "scripts") {
    assert.ok(Array.isArray(manifest.background?.scripts) && manifest.background.scripts.length > 0, `${target}: missing background.scripts`);
    for (const bg of manifest.background.scripts) {
      const bgPath = assertSafeRelativeAsset(extDir, bg, target, "background.scripts");
      backgroundFiles.add(path.resolve(bgPath));
    }
    assert.ok(manifest.browser_specific_settings?.gecko?.id, `${target}: missing gecko.id`);
    assert.ok(manifest.browser_specific_settings?.gecko?.strict_min_version, `${target}: missing gecko.strict_min_version`);
  } else {
    if (manifest.background?.service_worker) {
      const swPath = assertSafeRelativeAsset(extDir, manifest.background.service_worker, target, "background.service_worker");
      backgroundFiles.add(path.resolve(swPath));
    }
    for (const bg of manifest.background?.scripts || []) {
      const bgPath = assertSafeRelativeAsset(extDir, bg, target, "background.scripts");
      backgroundFiles.add(path.resolve(bgPath));
    }
  }

  const hasDownloadsPerm = manifest.permissions.includes("downloads");
  for (const file of allFiles.filter(f => f.endsWith(".js") || f.endsWith(".mjs"))) {
    checkJsSyntax(file);
    const rawSrc = fs.readFileSync(file, "utf8");
    const src = stripJsComments(rawSrc);
    const rel = path.relative(rootDir, file);

    for (const { re, label } of UNSAFE_JS_PATTERNS) {
      assert.ok(!re.test(src), `Forbidden ${label} in ${rel}`);
    }

    for (const m of src.matchAll(/\.innerHTML\s*(?:\+=|=(?!=))\s*([^\r\n]+)/g)) {
      const rhs = m[1].trim().replace(/;\s*$/, "").trim();
      const isStatic =
        rhs === "SVG_ICON" ||
        /^"(?:[^"\\]|\\.)*"$/.test(rhs) ||
        /^'(?:[^'\\]|\\.)*'$/.test(rhs) ||
        /^`(?:[^`\\$]|\\.|\$(?!\{))*`$/.test(rhs);
      assert.ok(isStatic, `Dynamic innerHTML assignment disallowed in ${rel}: ${rhs.slice(0, 60)}`);
    }

    if (backgroundFiles.has(path.resolve(file))) {
      for (const { re, label } of WORKER_DOM_PATTERNS) {
        assert.ok(!re.test(src), `${label} in ${rel}`);
      }
    }

    if (!hasDownloadsPerm) {
      assert.ok(!/\b(?:chrome|browser)\.downloads\b/.test(src), `Undeclared downloads API usage in ${rel}`);
    }
  }
}

export function validateReleaseMetadataParity(rootDir = ROOT) {
  const version = readVersionFile(rootDir);

  const manifests = Object.fromEntries(
    TARGETS.map(t => [t, readJson(path.join(rootDir, "extensions", t, "manifest.json"))])
  );

  for (const field of ["version", "name", "description", "homepage_url"]) {
    const vals = new Set(TARGETS.map(t => manifests[t][field]));
    assert.equal(vals.size, 1, `Extension manifest.${field} drifted across ${TARGETS.join(", ")}`);
  }

  assert.ok(
    compareSemVer(version, manifests.chrome.version) >= 0,
    `VERSION (${version}) must not lag behind extension manifests (${manifests.chrome.version})`
  );

  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = readJson(pkgPath);
    assert.equal(
      pkg.version,
      manifests.chrome.version,
      `package.json version (${pkg.version}) must match extension manifest version (${manifests.chrome.version})`
    );
  }

  for (const size of ["16", "32", "48", "128"]) {
    const chromeIcon = fs.readFileSync(path.join(rootDir, "extensions/chrome", manifests.chrome.icons[size]));
    for (const target of TARGETS.slice(1)) {
      const targetIcon = fs.readFileSync(path.join(rootDir, "extensions", target, manifests[target].icons[size]));
      assert.ok(targetIcon.equals(chromeIcon), `extensions/${target} icon ${size}px drifted from chrome`);
    }
  }
}

export function validateWorkflowAndTooling(rootDir = ROOT) {
  const version = readVersionFile(rootDir);

  const pkgPath = path.join(rootDir, "package.json");
  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = readJson(pkgPath);
    assert.ok(parseSemVer(pkg.version), `Invalid package.json version: ${pkg.version}`);
    assert.ok(
      compareSemVer(version, pkg.version) >= 0,
      `VERSION (${version}) must not be lower than package.json version (${pkg.version})`
    );
    if (fs.existsSync(lockPath)) {
      const lock = readJson(lockPath);
      assert.equal(lock.version, pkg.version, `package-lock.json version (${lock.version}) != package.json (${pkg.version})`);
      if (lock.packages && lock.packages[""]) {
        assert.equal(lock.packages[""].version, pkg.version, `package-lock.json root package version != package.json (${pkg.version})`);
      }
    }
  }

  const ghDir = path.join(rootDir, ".github");
  if (fs.existsSync(ghDir)) {
    for (const ymlFile of collectFiles(ghDir).filter(f => /\.ya?ml$/i.test(f))) {
      const rel = path.relative(rootDir, ymlFile).replace(/\\/g, "/");
      const raw = fs.readFileSync(ymlFile, "utf8");
      assert.ok(!/\t/.test(raw), `Tab indentation disallowed in ${rel}`);
      const nonCommentYaml = raw
        .split(/\r?\n/)
        .filter(l => !/^\s*#/.test(l))
        .join("\n");
      assert.ok(
        !/uses:\s*actions\/(?:checkout|setup-node|cache|upload-artifact|download-artifact)@v[1-4]\b/.test(nonCommentYaml),
        `Deprecated Node 20 GitHub Action tag in ${rel}`
      );
      for (const m of nonCommentYaml.matchAll(/\bgh\s+release\s+list\b[^\r\n]*--json\s+([a-zA-Z0-9_,]+)/g)) {
        for (const field of m[1].split(",").filter(Boolean)) {
          assert.ok(GH_RELEASE_LIST_FIELDS.has(field), `Invalid gh release list --json field "${field}" in ${rel}`);
        }
      }
      for (const m of nonCommentYaml.matchAll(/\bgh\s+run\s+list\b[^\r\n]*--json\s+([a-zA-Z0-9_,]+)/g)) {
        for (const field of m[1].split(",").filter(Boolean)) {
          assert.ok(GH_RUN_LIST_FIELDS.has(field), `Invalid gh run list --json field "${field}" in ${rel}`);
        }
      }
      const isWorkflow = rel.startsWith(".github/workflows/");
      if (isWorkflow && /\bpull_request_target\b/.test(nonCommentYaml)) {
        assert.ok(
          !/actions\/checkout/.test(nonCommentYaml),
          `Security violation: pull_request_target workflow ${rel} must not use actions/checkout`
        );
      }
      if (isWorkflow) {
        assert.match(nonCommentYaml, /^permissions:\s*\{\s*\}/m, `Workflow ${rel} must restrict top-level permissions to {}`);
        const jobsIdx = nonCommentYaml.search(/^jobs:\s*$/m);
        if (jobsIdx !== -1) {
          const jobsPart = nonCommentYaml.slice(jobsIdx);
          const jobMatches = [...jobsPart.matchAll(/^  ([a-zA-Z0-9_-]+):\s*(?:#.*)?$/gm)];
          for (let j = 0; j < jobMatches.length; j++) {
            const start = jobMatches[j].index;
            const end = j + 1 < jobMatches.length ? jobMatches[j + 1].index : jobsPart.length;
            const block = jobsPart.slice(start, end);
            assert.match(block, /^\s{4}timeout-minutes:\s*\d+/m, `Workflow job ${rel}:${jobMatches[j][1]} must define timeout-minutes`);
          }
        }
      }

      const lines = raw.split(/\r?\n/);
      let runBlockIndent = null;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const indent = line.match(/^ */)[0].length;
        if (runBlockIndent !== null) {
          if (indent <= runBlockIndent) {
            runBlockIndent = null;
          } else {
            assert.ok(
              !/\$\{\{\s*(?:inputs\.|github\.event\.|github\.head_ref\b|github\.base_ref\b|github\.ref_name\b|needs\.|steps\.)/.test(line),
              `Unsafe expression interpolation inside run block at ${rel}:${i + 1}; pass via env:`
            );
            continue;
          }
        }
        const singleRun = line.match(/^(\s*(?:-\s+)?)run:\s*(.+)$/);
        if (singleRun) {
          const val = singleRun[2].trim();
          const indicator = val.replace(/\s+#.*$/, "").trim();
          if (/^[|>](?:[+-]\d*|\d+[+-]?)?$/.test(indicator)) {
            runBlockIndent = singleRun[1].length;
          } else {
            assert.ok(
              !/\$\{\{\s*(?:inputs\.|github\.event\.|github\.head_ref\b|github\.base_ref\b|github\.ref_name\b|needs\.|steps\.)/.test(val),
              `Unsafe inline expression inside run command at ${rel}:${i + 1}; pass via env:`
            );
          }
        }
      }
    }
  }
}

function validateRepoScriptsSyntax() {
  for (const dir of ["scripts", "tests"]) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const file of collectFiles(absDir).filter(f => f.endsWith(".js") || f.endsWith(".mjs"))) {
      checkJsSyntax(file);
    }
  }
  validateWorkflowAndTooling(ROOT);
}

const BOOKMARKLET_ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

/**
 * Reads a bookmarklet that is embedded as text inside an HTML element and returns the JavaScript
 * the user actually gets when the page is rendered and copied (the decoded text, without the
 * "javascript:" prefix).
 *
 * The source must be HTML-escaped. A raw "<" followed by a letter (e.g. `i<ifrs.length`) is parsed
 * by browsers as the start of a tag, which silently truncates the displayed/copied code, even
 * though the raw file text is still valid JavaScript.
 */
export function readBookmarkletSource(html, id, label = "html") {
  const m = html.match(new RegExp(`id="${id}"[^>]*>(javascript:[\\s\\S]*?)<\\/div>`));
  assert.ok(m, `Missing bookmarklet #${id} in ${label}`);
  const raw = m[1];
  assert.ok(
    !/[<>]/.test(raw),
    `${label}#${id}: bookmarklet contains a raw "<" or ">". Browsers parse these as HTML and truncate the copied code; escape them as &lt; and &gt;.`
  );
  assert.ok(
    !/&(?!(?:amp|lt|gt);)/.test(raw),
    `${label}#${id}: bookmarklet contains a bare "&". Escape it as &amp; so browsers do not decode it as a character reference.`
  );
  return raw.replace(/&(?:amp|lt|gt);/g, entity => BOOKMARKLET_ENTITIES[entity]).slice("javascript:".length);
}

export function validateDocsAndBookmarklets(rootDir = ROOT) {
  const docsDir = path.join(rootDir, "docs");
  const requiredPages = ["index.html", "desktop.html", "android.html", "ios.html", "privacy.html"];
  for (const page of requiredPages) {
    assert.ok(fs.existsSync(path.join(docsDir, page)), `Missing docs page: docs/${page}`);
  }
  const htmlPages = fs.readdirSync(docsDir).filter(f => f.endsWith(".html"));

  for (const page of htmlPages) {
    const pagePath = path.join(docsDir, page);
    const html = fs.readFileSync(pagePath, "utf8");

    assert.ok(/<!doctype html>/i.test(html), `Missing DOCTYPE in docs/${page}`);
    const vpMatch = html.match(/<meta[^>]+name="viewport"[^>]*>/i);
    assert.ok(vpMatch && /width=device-width/i.test(vpMatch[0]), `Missing width=device-width viewport meta in docs/${page}`);
    assert.ok(/<title>[^<]+<\/title>/i.test(html), `Missing title in docs/${page}`);

    const attrRegex = /\b(?:href|src)=(["'])([^"']+)\1/g;
    let match;
    while ((match = attrRegex.exec(html)) !== null) {
      const ref = match[2].trim();
      assert.ok(!/^http:\/\/(?!127\.0\.0\.1|localhost)/i.test(ref), `Insecure http:// URL in docs/${page}: ${ref}`);
      if (
        !ref ||
        ref.startsWith("#") ||
        ref.startsWith("https://") ||
        ref.startsWith("http://") ||
        ref.startsWith("upi:") ||
        ref.startsWith("mailto:") ||
        ref.startsWith("javascript:")
      ) {
        continue;
      }
      const cleanRef = ref.split(/[?#]/)[0];
      const resolved = path.resolve(docsDir, cleanRef);
      const relAsset = path.relative(docsDir, resolved);
      assert.ok(!relAsset.startsWith("..") && !path.isAbsolute(relAsset), `Path escapes docs root in docs/${page}: ${ref}`);
      assert.ok(fs.existsSync(resolved), `Broken local asset reference in docs/${page}: ${ref}`);
    }

    const blankLinks = html.matchAll(/<a\b[^>]*\btarget=(["'])_blank\1[^>]*>/gi);
    for (const m of blankLinks) {
      const relMatch = m[0].match(/\brel=(["'])([^"']+)\1/i);
      const relTokens = new Set((relMatch ? relMatch[2] : "").toLowerCase().split(/\s+/).filter(Boolean));
      assert.ok(
        relTokens.has("noopener") && relTokens.has("noreferrer"),
        `External target="_blank" link missing rel="noopener noreferrer" in docs/${page}: ${m[0].slice(0, 100)}`
      );
    }

    const scriptRegex = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let scriptMatch;
    while ((scriptMatch = scriptRegex.exec(html)) !== null) {
      new vm.Script(scriptMatch[1], { filename: `docs/${page}#inline-script` });
    }
  }

  const escapedHomepage = REPO_HOMEPAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const desktopHtml = fs.readFileSync(path.join(docsDir, "desktop.html"), "utf8");
  for (const target of TARGETS) {
    const releasePattern = new RegExp(`${escapedHomepage}/releases/[^"']+parul-elearning-pdf-download-${target}\\.zip`);
    assert.match(desktopHtml, releasePattern, `docs/desktop.html is missing GitHub release link for ${target}`);
  }

  const bookmarkletSources = [
    { file: "docs/android.html", id: "codePreview" },
    { file: "docs/ios.html", id: "safariCode" },
    { file: "docs/ios.html", id: "chromeCode" },
  ];

  for (const { file, id } of bookmarkletSources) {
    const html = fs.readFileSync(path.join(rootDir, file), "utf8");
    const jsBody = readBookmarkletSource(html, id, file);
    new vm.Script(jsBody, { filename: `${file}#${id}` });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  const rawArgs = process.argv.slice(2);
  for (const flag of rawArgs) {
    assert.ok(VALID_FLAGS.has(flag), `Unknown CLI flag: ${flag}`);
  }

  const args = new Set(rawArgs);
  const runAll = args.size === 0 || args.has("--all");
  const ran = [];

  for (const target of TARGETS) {
    if (runAll || args.has(`--${target}`) || args.has("--extensions")) {
      validateExtensionTarget(target);
      ran.push(target);
    }
  }
  if (runAll || args.has("--parity") || args.has("--extensions")) {
    validateReleaseMetadataParity();
    ran.push("parity");
  }
  if (runAll || args.has("--scripts")) {
    validateRepoScriptsSyntax();
    ran.push("scripts");
  }
  if (runAll || args.has("--docs")) {
    validateDocsAndBookmarklets();
    ran.push("docs");
  }

  assert.ok(ran.length > 0, "No lint scope selected");
  console.log(`Static checks passed for scopes: ${ran.join(", ")}.`);
}
