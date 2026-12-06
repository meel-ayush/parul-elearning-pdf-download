import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TARGETS } from "./config.mjs";
import { readVersionFile, syncAllVersions } from "./version.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const ROOT = path.resolve(path.dirname(SELF_PATH), "..");

export function isManifestSyncNeeded(rootDir = ROOT) {
  const version = readVersionFile(rootDir);
  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath) && JSON.parse(fs.readFileSync(pkgPath, "utf8")).version !== version) {
    return true;
  }
  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (lock.version !== version || (lock.packages?.[""] && lock.packages[""].version !== version)) {
      return true;
    }
  }
  for (const target of TARGETS) {
    const mPath = path.join(rootDir, "extensions", target, "manifest.json");
    if (JSON.parse(fs.readFileSync(mPath, "utf8")).version !== version) {
      return true;
    }
  }
  return false;
}

export function getLastVersionChangeCommit(rootDir = ROOT, execFn = execFileSync) {
  const raw = execFn("git", ["log", "-n", "1", "--format=%H|%ct", "--first-parent", "--", "VERSION"], {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
  const [sha = "", ts = "0"] = raw.split("|");
  return { sha: sha.trim(), commitTimeSec: Number(ts) || 0 };
}

export function findVersionUpdatePr({ repo, sha, ghToken, execFn = execFileSync }) {
  if (!repo || !sha || !ghToken) return null;
  try {
    const raw = execFn("gh", ["api", `repos/${repo}/commits/${sha}/pulls`], {
      encoding: "utf8",
      env: { ...process.env, GH_TOKEN: ghToken },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pulls = JSON.parse(raw || "[]");
    if (!Array.isArray(pulls) || pulls.length === 0) return null;
    const merged = pulls.find(p => p.merged_at);
    return (merged || pulls[0]).number || null;
  } catch {
    return null;
  }
}

export function buildFailureComment({ version, reason, runUrl, workflowUrl }) {
  return [
    `Manifest sync for \`v${version}\` could not be completed after automatic hourly retry.`,
    "",
    `Reason: ${reason}`,
    "",
    "Once `REPO_SYNC_TOKEN` is updated in **Settings -> Environments -> production**, click below and choose **Run workflow** to sync manifests cleanly:",
    `- **Run manifest sync:** ${workflowUrl}`,
    `- **Latest failed run:** ${runUrl}`,
  ].join("\n");
}

export function postSyncFailureComment({ repo, prNumber, body, version, ghToken, execFn = execFileSync }) {
  if (!repo || !prNumber || !ghToken) return false;
  const env = { ...process.env, GH_TOKEN: ghToken };
  try {
    const existingRaw = execFn(
      "gh",
      ["pr", "view", String(prNumber), "--repo", repo, "--json", "comments", "--jq", ".comments[].body"],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }
    );
    if (existingRaw.includes(`Manifest sync for \`v${version}\``)) {
      return false;
    }
  } catch {
  }
  execFn("gh", ["pr", "comment", String(prNumber), "--repo", repo, "--body", body], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return true;
}

function buildBasicHeader(token) {
  const b64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::add-mask::${b64}`);
  }
  return `AUTHORIZATION: basic ${b64}`;
}

async function mergeOrEnableAutoMerge({ targetPr, repo, env, execFn, retryDelayMs = 2000 }) {
  try {
    const viewRaw = execFn(
      "gh",
      ["pr", "view", targetPr, "--repo", repo, "--json", "mergeStateStatus"],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    if (viewRaw && JSON.parse(viewRaw).mergeStateStatus === "CLEAN") {
      execFn("gh", ["pr", "merge", targetPr, "--repo", repo, "--squash", "--delete-branch"], {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return "merged";
    }
  } catch {
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      execFn("gh", ["pr", "merge", targetPr, "--repo", repo, "--auto", "--squash", "--delete-branch"], {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return "queued";
    } catch (err) {
      const msg = `${err?.stderr || ""} ${err?.message || ""}`.toLowerCase();
      if (msg.includes("clean status")) {
        try {
          execFn("gh", ["pr", "merge", targetPr, "--repo", repo, "--squash", "--delete-branch"], {
            encoding: "utf8",
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          return "merged";
        } catch {
        }
      }
      if (attempt < 2 && retryDelayMs > 0) {
        await new Promise(r => setTimeout(r, retryDelayMs));
      }
    }
  }
  return "pending";
}

export function getLastStableReleaseTimeSec({ repo, ghToken, rootDir = ROOT, execFn = execFileSync }) {
  if (repo && ghToken) {
    try {
      const raw = execFn(
        "gh",
        ["run", "list", "--repo", repo, "--workflow", "release.yml", "--branch", "main", "--limit", "10", "--json", "event,updatedAt"],
        { encoding: "utf8", env: { ...process.env, GH_TOKEN: ghToken }, stdio: ["ignore", "pipe", "pipe"] }
      );
      const runs = JSON.parse(raw || "[]");
      const match = Array.isArray(runs)
        ? runs.find(r => !r.event || r.event === "push" || r.event === "workflow_dispatch")
        : null;
      const tsMs = match?.updatedAt ? Date.parse(match.updatedAt) : NaN;
      if (Number.isFinite(tsMs)) {
        return Math.floor(tsMs / 1000);
      }
    } catch {
    }
  }
  return getLastVersionChangeCommit(rootDir, execFn).commitTimeSec;
}

export async function attemptManifestSync({
  rootDir = ROOT,
  version = readVersionFile(rootDir),
  syncToken = "",
  ghToken = "",
  repo = "",
  baseSha = "",
  attempts = 2,
  retryDelayMs = 15000,
  execFn = execFileSync,
} = {}) {
  if (!isManifestSyncNeeded(rootDir)) {
    return { status: "already_synced", note: `All manifests already match v${version}.` };
  }

  const tag = `v${version}`;
  if (syncToken) {
    const syncBranch = "sync-manifest-versions";
    const ghSyncEnv = { ...process.env, GH_TOKEN: syncToken };
    let existingPr = "";
    let existingPrVersion = "";
    try {
      existingPr = repo
        ? execFn(
            "gh",
            ["pr", "list", "--repo", repo, "--head", syncBranch, "--base", "main", "--state", "open", "--json", "number", "--jq", ".[0].number // empty"],
            { encoding: "utf8", env: ghSyncEnv, stdio: ["ignore", "pipe", "pipe"] }
          ).trim()
        : "";
      if (existingPr) {
        try {
          const pkgContent = execFn(
            "gh",
            ["api", `repos/${repo}/contents/package.json?ref=${syncBranch}`, "--jq", ".content"],
            { encoding: "utf8", env: ghSyncEnv, stdio: ["ignore", "pipe", "pipe"] }
          ).trim();
          if (pkgContent) {
            existingPrVersion = JSON.parse(Buffer.from(pkgContent, "base64").toString("utf8")).version || "";
          }
        } catch {
        }
        if (existingPrVersion === version) {
          let prHealthy = true;
          try {
            const prStateRaw = execFn(
              "gh",
              ["pr", "view", existingPr, "--repo", repo, "--json", "mergeable,mergeStateStatus,statusCheckRollup"],
              { encoding: "utf8", env: ghSyncEnv, stdio: ["ignore", "pipe", "pipe"] }
            ).trim();
            if (prStateRaw) {
              const prState = JSON.parse(prStateRaw);
              const badStates = new Set(["DIRTY", "BEHIND"]);
              const failedConclusions = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
              const hasFailingCheck = Array.isArray(prState.statusCheckRollup) &&
                prState.statusCheckRollup.some(c => failedConclusions.has(c.conclusion) || c.state === "FAILURE" || c.state === "ERROR");
              if (prState.mergeable === "CONFLICTING" || badStates.has(prState.mergeStateStatus) || hasFailingCheck) {
                prHealthy = false;
              }
            }
          } catch {
          }
          if (prHealthy) {
            const mergeState = await mergeOrEnableAutoMerge({
              targetPr: existingPr,
              repo,
              env: ghSyncEnv,
              execFn,
              retryDelayMs: Math.min(retryDelayMs, 2000),
            });
            return {
              status: mergeState === "merged" ? "pr_merged" : "pr_opened",
              branch: syncBranch,
              prNumber: existingPr,
              note:
                mergeState === "merged"
                  ? `Merged open sync PR #${existingPr} (${syncBranch}) for v${version}.`
                  : mergeState === "queued"
                    ? `Sync PR #${existingPr} (${syncBranch}) already matches v${version} and is queued for auto-merge.`
                    : `Sync PR #${existingPr} (${syncBranch}) already matches v${version} and is open on main.`,
            };
          }
        }
      }
    } catch {
    }

    syncAllVersions(version, rootDir);
    const trackedFiles = ["VERSION", "package.json", "package-lock.json", ...TARGETS.map(t => `extensions/${t}/manifest.json`)]
      .filter(rel => fs.existsSync(path.join(rootDir, rel)));
    execFn("git", ["add", ...trackedFiles], {
      cwd: rootDir,
      stdio: "pipe",
    });

    execFn("git", ["checkout", "-B", syncBranch], { cwd: rootDir, stdio: "pipe" });
    execFn("git", ["commit", "-m", `Sync manifest versions for ${tag}`], { cwd: rootDir, stdio: "pipe" });

    let lastReason = "Failed to push sync branch or create pull request.";
    for (let i = 1; i <= attempts; i++) {
      try {
        const authHeader = buildBasicHeader(syncToken);
        execFn(
          "git",
          ["-c", `http.https://github.com/.extraheader=${authHeader}`, "push", "-f", "origin", `HEAD:refs/heads/${syncBranch}`],
          { cwd: rootDir, stdio: "pipe" }
        );
        const existingAfterPush =
          existingPr ||
          execFn(
            "gh",
            ["pr", "list", "--repo", repo, "--head", syncBranch, "--base", "main", "--state", "open", "--json", "number", "--jq", ".[0].number // empty"],
            { encoding: "utf8", env: ghSyncEnv, stdio: ["ignore", "pipe", "pipe"] }
          ).trim();
        const prTitle = `Sync manifest versions to ${tag}`;
        const prBody = `Update package metadata and extension manifests to match VERSION for ${tag}.`;
        let targetPr = existingAfterPush;
        if (existingAfterPush) {
          execFn("gh", ["pr", "edit", existingAfterPush, "--repo", repo, "--title", prTitle, "--body", prBody], {
            encoding: "utf8",
            env: ghSyncEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          const updateNote = existingPrVersion && existingPrVersion !== version
            ? `Updated this sync PR from \`v${existingPrVersion}\` to \`${tag}\` after the newer release landed on main.`
            : `Refreshed this sync PR to \`${tag}\` on the latest main branch.`;
          execFn("gh", ["pr", "comment", existingAfterPush, "--repo", repo, "--body", updateNote], {
            encoding: "utf8",
            env: ghSyncEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } else {
          const createdUrl = execFn(
            "gh",
            ["pr", "create", "--repo", repo, "--base", "main", "--head", syncBranch, "--title", prTitle, "--body", prBody],
            { encoding: "utf8", env: ghSyncEnv, stdio: ["ignore", "pipe", "pipe"] }
          ).trim();
          const urlMatch = createdUrl.match(/\/pull\/(\d+)/);
          if (urlMatch) {
            targetPr = urlMatch[1];
          }
        }
        const mergeState = await mergeOrEnableAutoMerge({
          targetPr: targetPr || syncBranch,
          repo,
          env: ghSyncEnv,
          execFn,
          retryDelayMs: Math.min(retryDelayMs, 2000),
        });
        if (baseSha) {
          execFn("git", ["checkout", baseSha], { cwd: rootDir, stdio: "pipe" });
        }
        return {
          status: mergeState === "merged" ? "pr_merged" : "pr_opened",
          branch: syncBranch,
          prNumber: targetPr || undefined,
          note:
            mergeState === "merged"
              ? `Merged sync PR${targetPr ? ` #${targetPr}` : ""} to update main manifests to ${tag}.`
              : existingAfterPush
                ? `Updated open sync PR #${existingAfterPush} to ${tag}${mergeState === "queued" ? " and queued auto-merge" : ""}.`
                : `Opened sync PR${targetPr ? ` #${targetPr}` : ""} from \`${syncBranch}\` to update main manifests${mergeState === "queued" ? " once CI passes" : ""}.`,
        };
      } catch (err) {
        const stderrText = err?.stderr ? String(err.stderr).trim() : "";
        const rawFirstLine = (stderrText || String(err?.message || lastReason)).split(/\r?\n/)[0];
        lastReason = rawFirstLine.includes("extraheader") ? "Git push failed (check REPO_SYNC_TOKEN permissions)." : rawFirstLine;
        if (i < attempts && retryDelayMs > 0) {
          await new Promise(r => setTimeout(r, retryDelayMs));
        }
      }
    }
    if (baseSha) {
      execFn("git", ["checkout", baseSha], { cwd: rootDir, stdio: "pipe" });
    }
    return { status: "failed", reason: lastReason };
  }

  syncAllVersions(version, rootDir);
  const trackedFiles = ["VERSION", "package.json", "package-lock.json", ...TARGETS.map(t => `extensions/${t}/manifest.json`)]
    .filter(rel => fs.existsSync(path.join(rootDir, rel)));
  execFn("git", ["add", ...trackedFiles], {
    cwd: rootDir,
    stdio: "pipe",
  });

  if (ghToken) {
    try {
      execFn("git", ["commit", "-m", `Sync manifests for ${tag} [skip ci]`], { cwd: rootDir, stdio: "pipe" });
      const ghHeader = buildBasicHeader(ghToken);
      execFn("git", ["-c", `http.https://github.com/.extraheader=${ghHeader}`, "push", "origin", "HEAD:main"], {
        cwd: rootDir,
        stdio: "pipe",
      });
      const newSha = execFn("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
      return { status: "pushed_main", releaseTarget: newSha, note: `Updated main manifests to v${version}.` };
    } catch {
      if (baseSha) {
        execFn("git", ["reset", "--hard", baseSha], { cwd: rootDir, stdio: "pipe" });
      }
    }
  }

  if (baseSha) {
    execFn("git", ["reset", "--hard", baseSha], { cwd: rootDir, stdio: "pipe" });
  }
  return {
    status: "failed",
    reason: "REPO_SYNC_TOKEN is not configured in the production environment and main blocks direct pushes.",
  };
}

export function resolveSyncCommitAuthor({ rootDir = ROOT, repo = "", syncToken = "", ghToken = "", execFn = execFileSync } = {}) {
  const isHumanAuthor = (name, email) => {
    const combined = `${name || ""} ${email || ""}`;
    return (
      Boolean(name && email) &&
      !/\[bot\]|\bgithub-actions\b/i.test(combined) &&
      !/^(?:noreply|action)@github\.com$/i.test(email)
    );
  };

  const findGitAuthor = logArgs => {
    try {
      const out = execFn("git", logArgs, { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      for (const line of out.split(/\r?\n/)) {
        const sep = line.indexOf("|");
        if (sep === -1) continue;
        const name = line.slice(0, sep).trim();
        const email = line.slice(sep + 1).trim();
        if (isHumanAuthor(name, email)) {
          return { name, email };
        }
      }
    } catch {
    }
    return null;
  };

  const versionAuthor = findGitAuthor(["log", "-n", "1", "--format=%an|%ae", "--first-parent", "--", "VERSION"]);
  if (versionAuthor) {
    return versionAuthor;
  }

  const owner = repo ? String(repo).split("/")[0].trim() : "";
  const apiLookups = [];
  if (syncToken) apiLookups.push(["user", syncToken]);
  if (owner && (ghToken || syncToken)) apiLookups.push([`users/${owner}`, ghToken || syncToken]);
  for (const [endpoint, token] of apiLookups) {
    try {
      const raw = execFn("gh", ["api", endpoint], {
        encoding: "utf8",
        env: { ...process.env, GH_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const user = JSON.parse(raw || "{}");
      if (user.login && (!user.type || user.type === "User")) {
        const name = String(user.name || user.login).trim();
        const email = user.email
          ? String(user.email).trim()
          : user.id
            ? `${user.id}+${user.login}@users.noreply.github.com`
            : `${user.login}@users.noreply.github.com`;
        if (isHumanAuthor(user.login, email) && isHumanAuthor(name, email)) {
          return { name, email };
        }
      }
    } catch {
    }
  }

  const repoAuthor = findGitAuthor(["log", "-n", "5", "--format=%an|%ae", "--first-parent"]);
  if (repoAuthor) {
    return repoAuthor;
  }

  const fallbackName = owner || "maintainer";
  return { name: fallbackName, email: `${fallbackName}@users.noreply.github.com` };
}

function toggleRetryWorkflow(repo, ghToken, enable) {
  if (!repo || !ghToken) return;
  try {
    execFileSync("gh", ["workflow", enable ? "enable" : "disable", "sync-retry.yml", "--repo", repo], {
      env: { ...process.env, GH_TOKEN: ghToken },
      stdio: "pipe",
    });
  } catch {
  }
}

async function runCli() {
  const modeArg = process.argv.find(a => a.startsWith("--mode=")) || "--mode=release";
  const mode = modeArg.slice("--mode=".length);
  const versionArg = process.argv.find(a => a.startsWith("--version="));
  const version = versionArg ? versionArg.slice("--version=".length) : readVersionFile(ROOT);
  const targetFileArg = process.argv.find(a => a.startsWith("--target-file="));
  const targetFile = targetFileArg ? path.resolve(ROOT, targetFileArg.slice("--target-file=".length)) : "";

  const repo = process.env.GITHUB_REPOSITORY || "";
  const ghToken = process.env.GH_TOKEN || "";
  const syncToken = process.env.SYNC_TOKEN || "";
  const baseSha = process.env.GITHUB_SHA || execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
  const runId = process.env.GITHUB_RUN_ID || "";
  const summaryPath = process.env.GITHUB_STEP_SUMMARY || "";
  const writeSummary = text => {
    if (summaryPath) fs.appendFileSync(summaryPath, `${text}\n`, "utf8");
  };

  if (!isManifestSyncNeeded(ROOT)) {
    toggleRetryWorkflow(repo, ghToken, false);
    const note = `All manifests already match v${version}${mode === "retry" ? "; disabled hourly retry workflow" : ""}.`;
    console.log(note);
    writeSummary(mode === "retry" ? note : `> **Manifest Sync:** ${note}`);
    return;
  }

  if (mode === "retry" && eventName === "schedule") {
    const releaseTimeSec = getLastStableReleaseTimeSec({ repo, ghToken, rootDir: ROOT });
    const ageSec = Math.floor(Date.now() / 1000) - releaseTimeSec;
    if (releaseTimeSec > 0 && ageSec < 45 * 60) {
      console.log(`Waiting ~1 hour after release workflow before retrying (${Math.round(ageSec / 60)}m elapsed).`);
      return;
    }
  }

  const commitAuthor = resolveSyncCommitAuthor({ rootDir: ROOT, repo, syncToken, ghToken });
  execFileSync("git", ["config", "user.name", commitAuthor.name], { cwd: ROOT, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", commitAuthor.email], { cwd: ROOT, stdio: "pipe" });

  const result = await attemptManifestSync({
    rootDir: ROOT,
    version,
    syncToken,
    ghToken,
    repo,
    baseSha,
    attempts: mode === "release" || Boolean(syncToken) ? 2 : 1,
    retryDelayMs: mode === "release" || Boolean(syncToken) ? 15000 : 0,
  });

  if (result.status !== "failed") {
    toggleRetryWorkflow(repo, ghToken, false);
    console.log(result.note);
    if (targetFile && result.releaseTarget) {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, `${result.releaseTarget}\n`, "utf8");
    }
    writeSummary(`> **Manifest Sync:** ${result.note}`);
    return;
  }

  if (mode === "release") {
    toggleRetryWorkflow(repo, ghToken, true);
    const note = `Release ZIPs are stamped at v${version}. Automatic manifest sync could not complete yet (${result.reason}); scheduled an hourly retry.`;
    console.log(note);
    writeSummary(`> **Note:** ${note}`);
    return;
  }

  const { sha: versionSha } = getLastVersionChangeCommit(ROOT);
  const prNumber = findVersionUpdatePr({ repo, sha: versionSha, ghToken });
  const workflowUrl = `${serverUrl}/${repo}/actions/workflows/manifest-sync.yml`;
  const runUrl = runId ? `${serverUrl}/${repo}/actions/runs/${runId}` : workflowUrl;
  const body = buildFailureComment({ version, reason: result.reason, runUrl, workflowUrl });
  const commented = postSyncFailureComment({ repo, prNumber, body, version, ghToken });

  if (mode === "retry") {
    toggleRetryWorkflow(repo, ghToken, false);
  }
  writeSummary(`> **Manifest Sync Failed:** ${result.reason}${commented ? ` (commented on PR #${prNumber})` : ""}`);
  console.error(`Manifest sync failed: ${result.reason}`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  runCli().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
