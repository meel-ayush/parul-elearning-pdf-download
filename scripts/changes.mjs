import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TARGETS } from "./config.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

export function classifyChangedFiles(files) {
  const list = files.map(f => f.replace(/\\/g, "/")).filter(Boolean);
  const matches = patterns => list.some(file => patterns.some(re => re.test(file)));

  const perTarget = Object.fromEntries(
    TARGETS.map(t => [t, matches([new RegExp(`^extensions/${t}/`)])])
  );
  const extensionsAny = TARGETS.some(t => perTarget[t]);

  const website = matches([/^docs\//]);
  const lintScript = matches([/^scripts\/lint\.mjs$/]);
  const zipScripts = matches([/^scripts\/(zip|build-zips|verify-zips)\.mjs$/]);
  const configScript = matches([/^scripts\/config\.mjs$/]);
  const releaseScripts = matches([/^scripts\/(version|release|sync-manifests)\.mjs$/, /^VERSION$/]) || configScript;
  const changesScript = matches([/^scripts\/changes\.mjs$/]);
  const unitTests = matches([/^tests\/unit\//]);
  const e2eHelpers = matches([/^tests\/e2e\/helpers\//]);
  const perTargetE2eTests = Object.fromEntries(
    TARGETS.map(t => [t, matches([new RegExp(`^tests/e2e/${t}\\.mjs$`)])])
  );
  const e2eAnyTests = e2eHelpers || TARGETS.some(t => perTargetE2eTests[t]);
  const websiteTests = matches([/^tests\/website\//]);
  const pkg = matches([/^package(-lock)?\.json$/, /^\.gitattributes$/]);
  const gitattributes = matches([/^\.gitattributes$/]);
  const ciWorkflow = matches([/^\.github\/workflows\/ci\.yml$/]);
  const setupAction = matches([/^\.github\/actions\//]);
  const releaseWorkflow = matches([/^\.github\/workflows\/(?:release|sync-retry|manifest-sync)\.yml$/]);
  const guardGovernance = matches([/^\.github\/workflows\/pr-guard\.yml$/, /^\.github\/CODEOWNERS$/]);
  const ciCore = pkg || ciWorkflow || changesScript;

  const out = {};
  for (const t of TARGETS) {
    out[t] = perTarget[t] || lintScript || releaseScripts || ciCore;
  }
  out.extensions_any = extensionsAny || releaseScripts || ciCore;
  out.parity = extensionsAny || lintScript || releaseScripts || ciCore;
  out.website = website || lintScript || configScript || ciCore;
  out.scripts = lintScript || zipScripts || releaseScripts || changesScript || releaseWorkflow || setupAction || guardGovernance || unitTests || e2eAnyTests || websiteTests || ciCore;
  out.unit = extensionsAny || website || lintScript || zipScripts || releaseScripts || changesScript || releaseWorkflow || setupAction || guardGovernance || unitTests || ciCore;
  out.packaging_targets = TARGETS.filter(t => perTarget[t] || zipScripts || releaseScripts || releaseWorkflow || ciCore).join(",");
  for (const t of TARGETS) {
    out[`e2e_${t}`] = perTarget[t] || e2eHelpers || perTargetE2eTests[t] || setupAction || ciCore;
  }
  out.safari_xcode = perTarget.safari || ciWorkflow || gitattributes;
  out.e2e_website = website || websiteTests || setupAction || configScript || ciCore;
  return out;
}

function resolveChangedFiles() {
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  if (eventName === "workflow_dispatch") {
    return null;
  }

  let base = process.env.GITHUB_BASE_SHA || "";
  if (!base && process.env.GITHUB_BEFORE_SHA && !/^0+$/.test(process.env.GITHUB_BEFORE_SHA)) {
    base = process.env.GITHUB_BEFORE_SHA;
  }

  try {
    if (base) {
      git(["cat-file", "-e", `${base}^{commit}`]);
      const range = eventName === "pull_request" ? `${base}...HEAD` : `${base}..HEAD`;
      const out = git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", range]);
      return out ? out.split(/\r?\n/) : [];
    }
    const out = git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "HEAD~1", "HEAD"]);
    return out ? out.split(/\r?\n/) : [];
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  const files = resolveChangedFiles();
  const full = {
    ...Object.fromEntries(TARGETS.map(t => [t, true])),
    extensions_any: true,
    parity: true,
    website: true,
    scripts: true,
    unit: true,
    packaging_targets: TARGETS.join(","),
    ...Object.fromEntries(TARGETS.map(t => [`e2e_${t}`, true])),
    safari_xcode: true,
    e2e_website: true,
  };
  const result = files === null ? full : classifyChangedFiles(files);

  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(result).map(([k, v]) => `${k}=${v}`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n", "utf8");
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const fileList = files === null ? "*full baseline run*" : files.length === 0 ? "*none*" : files.map(f => `\`${f}\``).join(", ");
    const rows = Object.entries(result)
      .map(([k, v]) => `| \`${k}\` | \`${String(v || "none")}\` |`)
      .join("\n");
    const summary = `### Selective CI Matrix\n\nChanged files: ${fileList}\n\n| Scope | Selected |\n| --- | --- |\n${rows}\n`;
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, "utf8");
  }
  console.log("Changed files:", files === null ? "<all>" : files);
  console.log("Selective check plan:", result);
}
