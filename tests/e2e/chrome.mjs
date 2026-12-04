import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { SAMPLE_PDF, startLocalConnectProxy, startMockHttpsServer, waitUntil } from "./helpers/portal.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_DIR = path.join(ROOT, "extensions", "chrome");

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "parul-chrome-e2e-"));
  const userDataDir = path.join(tempRoot, "profile");
  const downloadsDir = path.join(tempRoot, "downloads");
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, "Default", "Preferences"),
    JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false } })
  );

  const { server: httpsServer, port: httpsPort } = await startMockHttpsServer();
  const { proxy: proxyServer, port: proxyPort } = await startLocalConnectProxy(httpsPort);

  const pageErrors = [];
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      permissions: ["clipboard-read", "clipboard-write"],
      ignoreHTTPSErrors: true,
      args: [
        "--headless=new",
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
        `--proxy-server=127.0.0.1:${proxyPort}`,
        "--ignore-certificate-errors",
        "--no-sandbox",
      ],
    });

    const page = await context.newPage();
    page.on("pageerror", err => pageErrors.push(err.message));

    await page.goto("https://edorer.com/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.locator("#parul-pdf-helper-root").count(), 0, "HUD must not inject outside portal origin");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms", { waitUntil: "domcontentloaded" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    assert.equal(await page.locator("#parul-pdf-helper-root").count(), 1);
    const closedShadowCheck = await page.evaluate(() => document.getElementById("parul-pdf-helper-root")?.shadowRoot);
    assert.equal(closedShadowCheck, null, "Shadow root must be closed");

    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "default",
    });

    const idleClasses = await getToggleClass(cdp);
    assert.ok(idleClasses.includes("idle-state"), `Expected idle-state on /classrooms, got: ${idleClasses}`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c1/student", { waitUntil: "domcontentloaded" });
    await waitForToggleClass(cdp, "active-state");

    await clickShadowNode(cdp, n => hasClass(n, "active-state"));
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === false, "Panel open timeout");

    const filenameText = await getShadowNodeText(cdp, n => hasClass(n, "doc-filename"));
    assert.ok(filenameText.endsWith(".pdf"), `Expected PDF filename, got: ${filenameText}`);

    await page.keyboard.press("Escape");
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === true, "Escape close timeout");

    await clickShadowNode(cdp, n => hasClass(n, "active-state"));
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === false, "Panel reopen timeout");
    await page.mouse.click(10, 10);
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === true, "Outside-click close timeout");

    await clickShadowNode(cdp, n => hasClass(n, "active-state"));
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === false, "Panel open for sponsor timeout");

    await clickShadowNode(cdp, n => hasClass(n, "pill-sponsor"));
    await waitUntil(async () => await hasClassAsync(cdp, n => hasClass(n, "sponsor-tray"), "open"), "Sponsor tray open timeout");
    await clickShadowNode(cdp, n => hasClass(n, "tray-btn-copy"));
    await waitUntil(async () => (await page.evaluate(() => navigator.clipboard.readText())) === "ayushmeel@ptyes", "UPI clipboard copy timeout");

    await clickShadowNode(cdp, n => n.nodeName === "BUTTON" && hasClass(n, "btn-primary"));

    const statusText = await waitUntil(async () => {
      const s = await getShadowNodeText(cdp, n => hasClass(n, "status"));
      return s.includes("Downloaded") ? s : false;
    }, "Expected Downloaded status", 8000);
    assert.ok(statusText.includes("Downloaded"));

    const sw =
      context.serviceWorkers().find(w => w.url().endsWith("/service-worker.js")) ||
      (await context.waitForEvent("serviceworker", {
        predicate: w => w.url().endsWith("/service-worker.js"),
        timeout: 5000,
      }));

    const dlItem = await waitUntil(async () => {
      const items = await sw.evaluate(() => new Promise(r => chrome.downloads.search({}, r)));
      return items.find(it => it.state === "complete");
    }, "Expected completed download item in chrome.downloads", 6000);
    assert.ok(dlItem.filename && fs.existsSync(dlItem.filename), `Downloaded file missing on disk: ${dlItem?.filename}`);
    assert.ok(
      path.resolve(dlItem.filename).startsWith(path.resolve(downloadsDir)),
      `Downloaded file landed outside isolated downloadsDir: ${dlItem.filename}`
    );
    assert.ok(dlItem.filename.includes("Parul eLearning PDFs"), `Expected Parul eLearning PDFs subfolder in: ${dlItem.filename}`);
    assert.ok(fs.readFileSync(dlItem.filename).equals(SAMPLE_PDF), "Downloaded PDF contents mismatch");

    const [newPage] = await Promise.all([
      context.waitForEvent("page", { timeout: 5000 }),
      clickShadowNode(cdp, n => n.nodeName === "BUTTON" && hasClass(n, "btn-secondary")),
    ]);
    assert.ok(newPage.url().includes("Signature=abc%2Bdef%3D"), `Expected preserved signed params in new tab, got: ${newPage.url()}`);
    await newPage.close();

    await page.evaluate(() => window.leaveViewer());
    await waitForToggleClass(cdp, "idle-state");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c2/perf", { waitUntil: "domcontentloaded" });
    await waitForToggleClass(cdp, "active-state");
    await clickShadowNode(cdp, n => hasClass(n, "active-state"));
    await waitUntil(async () => (await hasAttribute(cdp, n => hasClass(n, "panel"), "hidden")) === false, "Perf panel open timeout");
    const perfFilename = await getShadowNodeText(cdp, n => hasClass(n, "doc-filename"));
    assert.ok(perfFilename.endsWith(".pdf"), `Expected PDF filename via PerformanceObserver, got: ${perfFilename}`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c3/embed", { waitUntil: "domcontentloaded" });
    await waitForToggleClass(cdp, "active-state");

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
    console.log("Chrome extension E2E tests passed.");
  } finally {
    if (context) await context.close();
    proxyServer.close();
    httpsServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function findNode(node, pred) {
  if (!node) return null;
  if (pred(node)) return node;
  if (node.children) {
    for (const c of node.children) {
      const r = findNode(c, pred);
      if (r) return r;
    }
  }
  if (node.shadowRoots) {
    for (const sr of node.shadowRoots) {
      const r = findNode(sr, pred);
      if (r) return r;
    }
  }
  return null;
}

function hasClass(node, cls) {
  if (!node?.attributes) return false;
  const idx = node.attributes.indexOf("class");
  return idx !== -1 && String(node.attributes[idx + 1] || "").split(/\s+/).includes(cls);
}

async function hasClassAsync(cdp, pred, cls) {
  const sr = await getShadowRoot(cdp);
  const node = findNode(sr, pred);
  return hasClass(node, cls);
}

async function hasAttribute(cdp, pred, attrName) {
  const sr = await getShadowRoot(cdp);
  const node = findNode(sr, pred);
  if (!node?.attributes) return false;
  return node.attributes.includes(attrName);
}

function getNodeText(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.nodeValue || "";
  let out = "";
  if (node.children) for (const c of node.children) out += getNodeText(c);
  return out;
}

async function getShadowRoot(cdp) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const host = findNode(root, n => {
    if (!n.attributes) return false;
    const idx = n.attributes.indexOf("id");
    return idx !== -1 && n.attributes[idx + 1] === "parul-pdf-helper-root";
  });
  return host?.shadowRoots?.[0] || null;
}

async function getToggleClass(cdp) {
  const sr = await getShadowRoot(cdp);
  if (!sr) return "";
  const btn = findNode(sr, n => hasClass(n, "toggle-btn"));
  if (!btn?.attributes) return "";
  const idx = btn.attributes.indexOf("class");
  return idx !== -1 ? btn.attributes[idx + 1] : "";
}

async function waitForToggleClass(cdp, expectedClass) {
  await waitUntil(async () => {
    const cls = await getToggleClass(cdp);
    return cls.split(/\s+/).includes(expectedClass);
  }, `Timed out waiting for toggle class: ${expectedClass}`);
}

async function getShadowNodeText(cdp, pred) {
  const sr = await getShadowRoot(cdp);
  const node = findNode(sr, pred);
  return getNodeText(node).trim();
}

async function clickShadowNode(cdp, pred) {
  const sr = await getShadowRoot(cdp);
  const node = findNode(sr, pred);
  assert.ok(node, "Target shadow DOM node not found");
  const { model } = await cdp.send("DOM.getBoxModel", { nodeId: node.nodeId });
  const q = model.content;
  const x = (q[0] + q[2] + q[4] + q[6]) / 4;
  const y = (q[1] + q[3] + q[5] + q[7]) / 4;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
