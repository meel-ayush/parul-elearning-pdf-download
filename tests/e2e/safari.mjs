import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright";
import { SHADOW_TEST_HOOK, startLocalConnectProxy, startMockHttpsServer, triggerAndCaptureTabUrl, waitUntil } from "./helpers/portal.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAFARI_CONTENT_JS = path.join(ROOT, "extensions", "safari", "content.js");

async function runSafariSuiteInContext(browser, proxyPort, label) {
  const pageErrors = [];
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    ignoreHTTPSErrors: true,
    proxy: { server: `http://127.0.0.1:${proxyPort}` },
  });

  try {
    await context.addInitScript(SHADOW_TEST_HOOK);
    await context.addInitScript({ path: SAFARI_CONTENT_JS });

    const page = await context.newPage();
    page.on("pageerror", err => pageErrors.push(err.message));

    await page.goto("https://edorer.com/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.locator("#parul-pdf-helper-root").count(), 0, `${label}: HUD must not inject on non-portal site`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms", { waitUntil: "domcontentloaded" });
    await page.locator("#parul-pdf-helper-root").waitFor({ state: "attached", timeout: 5000 });
    assert.equal(await page.evaluate(() => document.getElementById("parul-pdf-helper-root")?.shadowRoot), null, `${label}: Shadow root must remain closed`);

    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("idle-state");
      });
    }, `${label}: idle-state timeout`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c1/student", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: active-state timeout`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
    });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".panel")?.hidden === false;
      });
    }, `${label}: panel open timeout`);

    const filenameText = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.ok(filenameText.endsWith(".pdf"), `${label}: expected .pdf filename, got ${filenameText}`);

    await page.keyboard.press("Escape");
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".panel")?.hidden === true;
      });
    }, `${label}: Escape close timeout`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      sr.querySelector(".pill-sponsor").click();
    });
    const sponsorOpen = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return sr.querySelector(".sponsor-tray").classList.contains("open");
    });
    assert.equal(sponsorOpen, true, `${label}: sponsor tray toggle failed`);

    const openedUrl = await triggerAndCaptureTabUrl(
      context,
      () =>
        page.evaluate(() => {
          const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
          sr.querySelector(".btn-secondary").click();
        }),
      "Signature=abc%2Bdef%3D"
    );
    assert.ok(openedUrl.includes("Signature=abc%2Bdef%3D"), `${label}: Open in Tab lost signed params: ${openedUrl}`);

    await page.evaluate(() => window.leaveViewer());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("idle-state");
      });
    }, `${label}: SPA leave idle-state timeout`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c2/perf", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: PerformanceObserver active-state timeout`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c3/embed", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: embed active-state timeout`);

    assert.equal(pageErrors.length, 0, `${label}: unexpected WebKit page errors: ${pageErrors.join("; ")}`);
  } finally {
    await context.close();
  }
}

async function main() {
  const { server: httpsServer, port: httpsPort } = await startMockHttpsServer();
  const { proxy: proxyServer, port: proxyPort } = await startLocalConnectProxy(httpsPort);
  let browser;
  try {
    browser = await webkit.launch({ headless: true });
    await runSafariSuiteInContext(browser, proxyPort, "safari-regular");
    await runSafariSuiteInContext(browser, proxyPort, "safari-ephemeral-private");
    console.log("Safari WebKit regular and private-context E2E tests passed.");
  } finally {
    if (browser) await browser.close();
    proxyServer.close();
    httpsServer.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
