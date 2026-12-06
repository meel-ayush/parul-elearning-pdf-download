import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright";
import { SAMPLE_PDF, SAMPLE_PPTX, SHADOW_TEST_HOOK, startLocalConnectProxy, startMockHttpsServer, triggerAndCaptureTabUrl, waitUntil } from "./helpers/portal.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SAFARI_CONTENT_JS = path.join(ROOT, "extensions", "safari", "content.js");

async function runSafariSuiteInContext(browser, proxyPort, label) {
  const pageErrors = [];
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    acceptDownloads: true,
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

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
    });
    const idlePanelState = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return {
        panelHidden: sr.querySelector(".panel")?.hidden,
        emptyText: sr.querySelector(".empty-card")?.textContent || "",
        docDisplay: sr.querySelector(".doc-card")?.style?.display || "",
      };
    });
    assert.equal(idlePanelState.panelHidden, false, `${label}: idle panel failed to open`);
    assert.ok(idlePanelState.emptyText.includes("No PDF active right now"), `${label}: missing empty-card message`);
    assert.equal(idlePanelState.docDisplay, "none", `${label}: doc-card should stay hidden when idle`);
    await page.keyboard.press("Escape");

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
      return {
        toggleText: sr.querySelector(".btn-text").textContent.trim(),
        docTitle: sr.querySelector(".doc-title").textContent.trim(),
        docFilename: sr.querySelector(".doc-filename").textContent.trim(),
      };
    });
    assert.equal(filenameText.toggleText, "Download PDF", `${label}: active toggle text mismatch`);
    assert.ok(filenameText.docTitle.includes("Design of Data Structures"), `${label}: expected course context in doc-title, got ${filenameText.docTitle}`);
    assert.ok(filenameText.docFilename.endsWith(".pdf"), `${label}: expected .pdf filename, got ${filenameText.docFilename}`);
    assert.ok(filenameText.docFilename.includes("Unit 1 Notes"), `${label}: expected Unit 1 Notes in filename, got ${filenameText.docFilename}`);
    assert.ok(!filenameText.docFilename.includes("8f7b3a12"), `${label}: UUID prefix leaked into filename: ${filenameText.docFilename}`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".close-btn").click();
    });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".panel")?.hidden === true;
      });
    }, `${label}: close-btn timeout`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
    });
    await page.mouse.click(10, 10);
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".panel")?.hidden === true;
      });
    }, `${label}: outside-click close timeout`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
    });
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 120);
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".panel")?.hidden === true;
      });
    }, `${label}: scroll close timeout`);

    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
    });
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
    const sponsorInfo = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return {
        open: sr.querySelector(".sponsor-tray").classList.contains("open"),
        upi: sr.querySelector(".upi-chip").textContent.trim(),
      };
    });
    assert.equal(sponsorInfo.open, true, `${label}: sponsor tray toggle failed`);
    assert.equal(sponsorInfo.upi, "ayushmeel@ptyes", `${label}: unexpected UPI chip text`);
    await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".close-btn").click();
      sr.querySelector(".toggle-btn").click();
    });
    const sponsorAfterReopen = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return sr.querySelector(".sponsor-tray").classList.contains("open");
    });
    assert.equal(sponsorAfterReopen, false, `${label}: sponsor tray must reset when panel closes`);

    const pagesBeforeDl = context.pages().length;
    const [dlEvent] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        sr.querySelector(".btn-primary").click();
      }),
    ]);
    assert.equal(context.pages().length, pagesBeforeDl, `${label}: Safari Download PDF must not open a new tab`);
    const dlName = dlEvent.suggestedFilename();
    const dlNorm = dlName.replace(/_/g, " ");
    assert.ok(dlNorm.includes("Unit 1 Notes") && dlNorm.endsWith(".pdf"), `${label}: unexpected Safari suggested filename: ${dlName}`);
    assert.ok(!dlName.includes("8f7b3a12"), `${label}: UUID prefix leaked into Safari download filename: ${dlName}`);
    const dlPath = await dlEvent.path();
    assert.ok(dlPath && fs.readFileSync(dlPath).equals(SAMPLE_PDF), `${label}: Safari downloaded PDF bytes mismatch`);
    const dlStatus = await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        const s = sr?.querySelector(".status")?.textContent || "";
        return s.includes("Downloaded:") ? s : "";
      });
    }, `${label}: Safari download status timeout`);
    assert.ok(dlStatus.includes("Unit 1 Notes"));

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
    const perfFilename = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.ok(perfFilename.includes("Lab Manual") && perfFilename.endsWith(".pdf"), `${label}: expected Lab Manual.pdf, got ${perfFilename}`);
    const perfOpenedUrl = await triggerAndCaptureTabUrl(
      context,
      () =>
        page.evaluate(() => {
          const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
          sr.querySelector(".btn-secondary").click();
        }),
      "Signature=xyz"
    );
    assert.ok(perfOpenedUrl.includes("Signature=xyz"), `${label}: perf Open in Tab lost URL`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c3/embed", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: embed active-state timeout`);
    const embedFilename = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.ok(embedFilename.includes("Syllabus Embed") && embedFilename.endsWith(".pdf"), `${label}: expected Syllabus Embed.pdf, got ${embedFilename}`);
    const embedOpenedUrl = await triggerAndCaptureTabUrl(
      context,
      () =>
        page.evaluate(() => {
          const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
          sr.querySelector(".btn-secondary").click();
        }),
      "Signature=emb1"
    );
    assert.ok(embedOpenedUrl.includes("Signature=emb1"), `${label}: embed Open in Tab lost URL`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c4/object", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: object active-state timeout`);
    const objectFilename = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.ok(objectFilename.includes("Object Guide") && objectFilename.endsWith(".pdf"), `${label}: expected Object Guide.pdf, got ${objectFilename}`);
    const objectOpenedUrl = await triggerAndCaptureTabUrl(
      context,
      () =>
        page.evaluate(() => {
          const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
          sr.querySelector(".btn-secondary").click();
        }),
      "Signature=obj1"
    );
    assert.ok(objectOpenedUrl.includes("Signature=obj1"), `${label}: object Open in Tab lost URL`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c5/anchor", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: anchor active-state timeout`);
    const anchorFilename = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.ok(anchorFilename.includes("Anchor Notes") && anchorFilename.endsWith(".pdf"), `${label}: expected Anchor Notes.pdf, got ${anchorFilename}`);
    const anchorOpenedUrl = await triggerAndCaptureTabUrl(
      context,
      () =>
        page.evaluate(() => {
          const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
          sr.querySelector(".btn-secondary").click();
        }),
      "Signature=anc1"
    );
    assert.ok(anchorOpenedUrl.includes("Signature=anc1"), `${label}: anchor Open in Tab lost URL`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c6/operating", { waitUntil: "domcontentloaded" });
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: operating active-state timeout`);
    const opInfo = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return {
        title: sr.querySelector(".doc-title").textContent.trim(),
        filename: sr.querySelector(".doc-filename").textContent.trim(),
      };
    });
    assert.ok(opInfo.title.includes("Operating Systems"), `${label}: multi-word subject truncated: ${opInfo.title}`);
    assert.ok(opInfo.filename.includes("Operating Systems"), `${label}: expected Operating Systems in filename, got ${opInfo.filename}`);
    const [opDl] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        sr.querySelector(".btn-primary").click();
      }),
    ]);
    assert.ok(opDl.suggestedFilename().replace(/_/g, " ").includes("Operating Systems"), `${label}: unexpected Operating Systems download name: ${opDl.suggestedFilename()}`);
    assert.ok(fs.readFileSync(await opDl.path()).equals(SAMPLE_PDF), `${label}: Operating Systems bytes mismatch`);

    await page.goto("https://elearning.paruluniversity.ac.in/classrooms/c7/react-spa", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => window.__spaReady);
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("active-state");
      });
    }, `${label}: c7 react-spa active-state timeout`);
    const c7PdfInfo = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      sr.querySelector(".toggle-btn").click();
      return {
        toggle: sr.querySelector(".btn-text").textContent.trim(),
        filename: sr.querySelector(".doc-filename").textContent.trim(),
      };
    });
    assert.equal(c7PdfInfo.toggle, "Download PDF", `${label}: c7 PDF toggle text mismatch`);
    assert.equal(c7PdfInfo.filename, "Applied Physics - Unit 1 - Band Structures.pdf", `${label}: c7 PDF filename mismatch`);
    const [c7PdfDl] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        sr.querySelector(".btn-primary").click();
      }),
    ]);
    assert.equal(c7PdfDl.suggestedFilename().replace(/_/g, " "), "Applied Physics - Unit 1 - Band Structures.pdf");
    assert.ok(fs.readFileSync(await c7PdfDl.path()).equals(SAMPLE_PDF), `${label}: c7 PDF bytes mismatch`);

    await page.evaluate(() => window.switchToUnit2Pdf());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".doc-filename")?.textContent?.trim() === "Applied Physics - Unit 2 - Optoelectronics.pdf";
      });
    }, `${label}: c7 Unit 2 PDF sequential transition timeout`);

    await page.evaluate(() => window.switchToPpt());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".btn-text")?.textContent?.trim() === "Download PPT";
      });
    }, `${label}: c7 PPTX active toggle timeout`);
    const c7PptFilename = await page.evaluate(() => {
      const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
      return sr.querySelector(".doc-filename").textContent.trim();
    });
    assert.equal(c7PptFilename, "Applied Physics - Unit 2 Slides.pptx");
    const [c7PptDl] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        sr.querySelector(".btn-primary").click();
      }),
    ]);
    assert.equal(c7PptDl.suggestedFilename().replace(/_/g, " "), "Applied Physics - Unit 2 Slides.pptx");
    assert.ok(fs.readFileSync(await c7PptDl.path()).equals(SAMPLE_PPTX), `${label}: c7 PPTX bytes mismatch`);

    await page.evaluate(() => window.switchToNotes());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("idle-state");
      });
    }, `${label}: c7 Notes idle timeout`);

    await page.evaluate(() => window.switchBackToUnit1Pdf());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".btn-text")?.textContent?.trim() === "Download PDF";
      });
    }, `${label}: c7 cached back-to-PDF recovery timeout`);

    await page.evaluate(() => window.leaveClv2Viewer());
    await waitUntil(async () => {
      return await page.evaluate(() => {
        const sr = window.__getTestShadow(document.getElementById("parul-pdf-helper-root"));
        return sr?.querySelector(".toggle-btn")?.classList.contains("idle-state");
      });
    }, `${label}: c7 viewer leave idle timeout`);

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
    proxyServer.closeAllConnections?.();
    proxyServer.close();
    httpsServer.closeAllConnections?.();
    httpsServer.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
