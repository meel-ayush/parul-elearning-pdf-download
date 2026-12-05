import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { firefox } from "playwright";
import {
  SAMPLE_PDF,
  SAMPLE_PPTX,
  collectDiskFiles,
  startLocalConnectProxy,
  startMockHttpsServer,
  triggerAndCaptureTabUrl,
  waitUntil,
} from "./helpers/portal.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_DIR = path.join(ROOT, "extensions", "firefox");

async function getFreePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function connectRdpWithRetry(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await new Promise((resolve, reject) => {
        const s = net.connect({ port, host: "127.0.0.1" });
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      });
    } catch {
      await new Promise(r => setTimeout(r, 150));
    }
  }
  throw new Error(`Timed out connecting to Firefox RDP on port ${port}`);
}

async function installFirefoxAddon(port, addonPath) {
  const sock = await connectRdpWithRetry(port);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Timed out installing Firefox temporary add-on via RDP port ${port}`));
      }
    }, 15000);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.end();
      fn(val);
    };
    let buf = Buffer.alloc(0);
    const send = obj => {
      const raw = Buffer.from(JSON.stringify(obj), "utf8");
      sock.write(Buffer.concat([Buffer.from(`${raw.length}:`, "ascii"), raw]));
    };
    let rootRequested = false;
    sock.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const colon = buf.indexOf(0x3a);
        if (colon === -1) break;
        const len = Number(buf.subarray(0, colon).toString("ascii"));
        if (!Number.isFinite(len) || buf.length < colon + 1 + len) break;
        const msg = JSON.parse(buf.subarray(colon + 1, colon + 1 + len).toString("utf8"));
        buf = buf.subarray(colon + 1 + len);
        if (msg.applicationType && !rootRequested) {
          rootRequested = true;
          send({ to: "root", type: "getRoot" });
        } else if (msg.addonsActor) {
          send({ to: msg.addonsActor, type: "installTemporaryAddon", addonPath });
        } else if (msg.addon) {
          finish(resolve, msg.addon);
          return;
        } else if (msg.error) {
          finish(reject, new Error(`${msg.error}: ${msg.message || ""}`));
          return;
        }
      }
    });
    sock.once("error", err => finish(reject, err));
  });
}

async function openTabViaPanel(context, page, expectedSubstring) {
  const url = await waitUntil(async () => {
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+Tab");
    try {
      return await triggerAndCaptureTabUrl(
        context,
        () => page.keyboard.press("Enter"),
        expectedSubstring,
        1500
      );
    } catch {
      await page.keyboard.press("Escape").catch(() => {});
      return "";
    }
  }, `Firefox panel did not open expected URL (${expectedSubstring})`, 10000);
  assert.ok(url.includes(expectedSubstring), `Firefox Open in Tab lost expected URL part: ${url}`);
  return url;
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "parul-firefox-e2e-"));
  const profileDir = path.join(tempRoot, "profile");
  const downloadsDir = path.join(tempRoot, "downloads");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  const { server: httpsServer, port: httpsPort } = await startMockHttpsServer();
  const { proxy: proxyServer, port: proxyPort } = await startLocalConnectProxy(httpsPort);
  const rdpPort = await getFreePort();

  const pageErrors = [];
  let context;
  try {
    context = await firefox.launchPersistentContext(profileDir, {
      headless: true,
      viewport: { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
      proxy: { server: `http://127.0.0.1:${proxyPort}` },
      args: ["-start-debugger-server", String(rdpPort)],
      firefoxUserPrefs: {
        "devtools.debugger.remote-enabled": true,
        "devtools.debugger.prompt-connection": false,
        "xpinstall.signatures.required": false,
        "browser.download.folderList": 2,
        "browser.download.dir": downloadsDir,
        "browser.download.useDownloadDir": true,
      },
    });

    const addon = await installFirefoxAddon(rdpPort, EXT_DIR);
    assert.equal(addon.id, "parul-elearning-pdf-download@meel-ayush.github.io");

    const page = await context.newPage();
    page.on("pageerror", err => pageErrors.push(err.message));

    await page.goto("https://edorer.com/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.locator("#parul-pdf-helper-root").count(), 0, "Firefox HUD must not inject outside portal origin");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms", { waitUntil: "domcontentloaded" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c1/student", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    assert.equal(await page.evaluate(() => document.getElementById("parul-pdf-helper-root")?.shadowRoot), null);
    await page.locator("#viewer-area iframe").waitFor({ state: "attached", timeout: 5000 });

    await page.mouse.click(1280 - 42, 720 - 42);
    await page.mouse.click(10, 10);

    await openTabViaPanel(context, page, "Signature=abc%2Bdef%3D");

    await page.bringToFront();
    const pagesBeforeDownload = context.pages().length;
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");

    const savedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox extension download did not write PDF to disk", 8000);

    assert.equal(context.pages().length, pagesBeforeDownload, "Firefox Download must not open an extra tab");
    assert.ok(savedPdf.includes("Parul eLearning PDFs"), `Expected Parul eLearning PDFs subfolder in Firefox download path: ${savedPdf}`);
    assert.ok(path.basename(savedPdf).includes("Unit 1 Notes"), `Expected cleaned disk basename in Firefox, got: ${savedPdf}`);
    assert.ok(!path.basename(savedPdf).includes("8f7b3a12"), `UUID prefix leaked into Firefox disk filename: ${savedPdf}`);
    assert.ok(fs.readFileSync(savedPdf).equals(SAMPLE_PDF), "Firefox downloaded PDF bytes mismatch");

    await page.evaluate(() => window.leaveViewer());
    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c2/perf", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await openTabViaPanel(context, page, "Signature=xyz");

    await page.bringToFront();
    const pagesBeforePerfDownload = context.pages().length;
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const perfSavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Lab Manual") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c2/perf download did not write Lab Manual PDF to disk", 8000);
    assert.equal(context.pages().length, pagesBeforePerfDownload, "Firefox c2/perf Download must not open an extra tab");
    assert.ok(fs.readFileSync(perfSavedPdf).equals(SAMPLE_PDF), "Firefox c2/perf downloaded PDF bytes mismatch");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c3/embed", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await openTabViaPanel(context, page, "Signature=emb1");

    await page.bringToFront();
    const pagesBeforeEmbedDownload = context.pages().length;
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const embedSavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Syllabus Embed") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c3/embed download did not write Syllabus Embed PDF to disk", 8000);
    assert.equal(context.pages().length, pagesBeforeEmbedDownload, "Firefox c3/embed Download must not open an extra tab");
    assert.ok(fs.readFileSync(embedSavedPdf).equals(SAMPLE_PDF), "Firefox c3/embed downloaded PDF bytes mismatch");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c4/object", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await openTabViaPanel(context, page, "Signature=obj1");

    await page.bringToFront();
    const pagesBeforeObjDownload = context.pages().length;
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const objSavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Object Guide") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c4/object download did not write Object Guide PDF to disk", 8000);
    assert.equal(context.pages().length, pagesBeforeObjDownload, "Firefox c4/object Download must not open an extra tab");
    assert.ok(fs.readFileSync(objSavedPdf).equals(SAMPLE_PDF), "Firefox c4/object downloaded PDF bytes mismatch");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c5/anchor", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await openTabViaPanel(context, page, "Signature=anc1");

    await page.bringToFront();
    const pagesBeforeAnchorDownload = context.pages().length;
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const anchorSavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Anchor Notes") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c5/anchor download did not write Anchor Notes PDF to disk", 8000);
    assert.equal(context.pages().length, pagesBeforeAnchorDownload, "Firefox c5/anchor Download must not open an extra tab");
    assert.ok(fs.readFileSync(anchorSavedPdf).equals(SAMPLE_PDF), "Firefox c5/anchor downloaded PDF bytes mismatch");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c6/operating", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const opSavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Operating Systems") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c6/operating download did not write Operating Systems PDF to disk", 8000);
    assert.ok(fs.readFileSync(opSavedPdf).equals(SAMPLE_PDF), "Firefox c6/operating downloaded PDF bytes mismatch");

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c7/react-spa", { waitUntil: "load" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    await page.evaluate(() => window.__spaReady);
    await new Promise(r => setTimeout(r, 300));
    await page.keyboard.press("Escape");
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const c7SavedPdf = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pdf") && f.includes("Band Structures") && fs.statSync(f).size === SAMPLE_PDF.length) || null;
    }, "Firefox c7/react-spa download did not write Band Structures PDF to disk", 8000);
    assert.ok(fs.readFileSync(c7SavedPdf).equals(SAMPLE_PDF), "Firefox c7/react-spa PDF bytes mismatch");

    await page.keyboard.press("Escape");
    await page.evaluate(() => window.switchToPpt());
    await new Promise(r => setTimeout(r, 300));
    await page.mouse.click(1280 - 42, 720 - 42);
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const c7SavedPptx = await waitUntil(() => {
      const files = collectDiskFiles(downloadsDir);
      return files.find(f => f.endsWith(".pptx") && f.includes("Unit 2 Slides") && fs.statSync(f).size === SAMPLE_PPTX.length) || null;
    }, "Firefox c7/react-spa download did not write Unit 2 Slides PPTX to disk", 8000);
    assert.ok(fs.readFileSync(c7SavedPptx).equals(SAMPLE_PPTX), "Firefox c7/react-spa PPTX bytes mismatch");

    assert.equal(pageErrors.length, 0, `Unexpected Firefox page errors: ${pageErrors.join("; ")}`);
    console.log("Firefox extension E2E tests passed.");
  } finally {
    if (context) await context.close();
    proxyServer.closeAllConnections?.();
    proxyServer.close();
    httpsServer.closeAllConnections?.();
    httpsServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
