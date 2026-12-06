import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// The text the browser renders (and the Copy button copies) must still be complete, valid JavaScript.
// Raw "<" in the HTML source gets parsed as a tag and silently truncates it.
function assertRenderedBookmarkletIsValid(code, label) {
  assert.ok(code.startsWith("javascript:"), `${label} must start with javascript:`);
  assert.doesNotThrow(() => new vm.Script(code.slice("javascript:".length)), `${label} rendered text is not valid JavaScript`);
  assert.ok(code.includes("performance.getEntriesByType"), `${label} rendered text is truncated`);
}
const DOCS_DIR = path.join(ROOT, "docs");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".json": "application/json; charset=utf-8",
};

const VIEWPORTS = [
  { name: "desktop-1440", width: 1440, height: 900 },
  { name: "laptop-1024", width: 1024, height: 768 },
  { name: "tablet-640", width: 640, height: 900 },
  { name: "mobile-375", width: 375, height: 812 },
  { name: "narrow-320", width: 320, height: 568 },
];

const PAGES = ["index.html", "desktop.html", "android.html", "ios.html", "privacy.html"];

function startDocsServer() {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const resolved = path.resolve(DOCS_DIR, rel);
    const relFromRoot = path.relative(DOCS_DIR, resolved);
    if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const stat = fs.statSync(resolved);
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    if (req.headers.range && ext === ".mp4") {
      const m = req.headers.range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : Math.min(start + 65535, stat.size - 1);
        res.writeHead(206, {
          "Content-Type": contentType,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
        });
        fs.createReadStream(resolved, { start, end }).pipe(res);
        return;
      }
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(resolved).pipe(res);
  });

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function assertResponsiveHealth(page, label) {
  const audit = await page.evaluate(() => {
    const vw = window.innerWidth;
    const docScrollWidth = document.documentElement.scrollWidth;
    const bodyScrollWidth = document.body.scrollWidth;
    const clipped = [];
    const tinyControls = [];
    const tinyFonts = [];
    const brokenImages = [];
    const missingAltImages = [];
    const brokenHashLinks = [];
    const siblingOverlaps = [];

    const unlabeledButtons = [];

    const isVisible = el => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const describeEl = el => `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${el.className ? "." + String(el.className).trim().split(/\s+/).join(".") : ""}`;

    for (const el of document.querySelectorAll("h1,h2,h3,h4,h5,p,li,a,button,code,video,.device-card,.download-card,.decision-card,.icloud-install-card,.script-box-card,.code-preview,.step-card,.upkeep-card,.creator-card,.policy-card,.toggle-btn,.nav-btn,.pill-btn,.tip-card,.alert-banner,.permission-callout")) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.left < -2 || r.right > vw + 2) {
        clipped.push({ el: describeEl(el), left: Math.round(r.left), right: Math.round(r.right), vw });
      }
      if (el.tagName === "BUTTON" || el.classList.contains("btn") || el.classList.contains("toggle-btn")) {
        if (r.width < 28 || r.height < 28) {
          tinyControls.push({ el: describeEl(el), w: Math.round(r.width), h: Math.round(r.height) });
        }
        if (el.tagName === "BUTTON") {
          const labelText = (el.getAttribute("aria-label") || el.textContent || "").trim();
          if (!labelText) unlabeledButtons.push(describeEl(el));
        }
      }
      if (el.tagName === "P" || el.tagName === "LI") {
        const fsPx = parseFloat(getComputedStyle(el).fontSize);
        if (fsPx < 12) {
          tinyFonts.push({ el: describeEl(el), fontSize: fsPx });
        }
      }
    }

    for (const selector of [".device-card", ".download-card", ".decision-card", ".toggle-btn", ".nav-btn", ".pill-btn"]) {
      const group = [...document.querySelectorAll(selector)].filter(isVisible).map(el => ({
        el: describeEl(el),
        rect: el.getBoundingClientRect(),
      }));
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i].rect;
          const b = group[j].rect;
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 2 && overlapY > 2) {
            siblingOverlaps.push(`${group[i].el} <-> ${group[j].el}`);
          }
        }
      }
    }

    for (const img of document.querySelectorAll("img")) {
      const alt = img.getAttribute("alt");
      if (!alt || alt.trim().length === 0) {
        missingAltImages.push(img.getAttribute("src") || "(inline)");
      }
      if (img.loading === "lazy") continue;
      const src = img.getAttribute("src") || "";
      if (!src.startsWith("http") && (!img.complete || img.naturalWidth === 0)) {
        brokenImages.push(src);
      }
    }

    for (const link of document.querySelectorAll('a[href^="#"]')) {
      const targetId = link.getAttribute("href").slice(1);
      if (targetId && !document.getElementById(targetId)) {
        brokenHashLinks.push(`#${targetId}`);
      }
    }

    const videoSources = [...document.querySelectorAll("video source[src]")].map(s => s.getAttribute("src"));

    return {
      vw,
      docScrollWidth,
      bodyScrollWidth,
      clipped,
      tinyControls,
      unlabeledButtons,
      tinyFonts,
      siblingOverlaps,
      brokenImages,
      missingAltImages,
      brokenHashLinks,
      videoSources,
    };
  });

  assert.ok(audit.docScrollWidth <= audit.vw + 1, `${label}: doc overflow ${audit.docScrollWidth} > ${audit.vw}`);
  assert.ok(audit.bodyScrollWidth <= audit.vw + 1, `${label}: body overflow ${audit.bodyScrollWidth} > ${audit.vw}`);
  assert.deepEqual(audit.clipped, [], `${label}: clipped elements`);
  assert.deepEqual(audit.tinyControls, [], `${label}: undersized controls (<28px)`);
  assert.deepEqual(audit.unlabeledButtons, [], `${label}: unlabeled buttons`);
  assert.deepEqual(audit.tinyFonts, [], `${label}: illegible body font (<12px)`);
  assert.deepEqual(audit.siblingOverlaps, [], `${label}: overlapping elements`);
  assert.deepEqual(audit.brokenImages, [], `${label}: broken images`);
  assert.deepEqual(audit.missingAltImages, [], `${label}: missing alt attributes`);
  assert.deepEqual(audit.brokenHashLinks, [], `${label}: broken hash anchor targets`);
  return audit;
}

async function exerciseInteractiveFlows(page, baseUrl, viewportLabel, checkMethod2Layout) {
  await page.goto(`${baseUrl}/index.html`, { waitUntil: "load" });
  const navHrefs = await page.locator("a[href]").evaluateAll(els => els.map(a => a.getAttribute("href")));
  assert.ok(navHrefs.includes("android.html"), `${viewportLabel}: index.html missing android.html link`);
  assert.ok(navHrefs.includes("ios.html"), `${viewportLabel}: index.html missing ios.html link`);
  assert.ok(navHrefs.includes("desktop.html"), `${viewportLabel}: index.html missing desktop.html link`);
  assert.ok(navHrefs.includes("privacy.html"), `${viewportLabel}: index.html missing privacy.html link`);
  await page.locator(".upi-copy-button").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "ayushmeel@ptyes");

  await page.goto(`${baseUrl}/desktop.html`, { waitUntil: "load" });
  const releaseHrefs = await page.locator("a[href]").evaluateAll(els => els.map(a => a.getAttribute("href")));
  for (const target of ["chrome", "firefox", "safari"]) {
    assert.ok(
      releaseHrefs.some(h => h && h.includes(`meel-ayush/parul-elearning-pdf-download/releases/`) && h.includes(`parul-elearning-pdf-download-${target}.zip`)),
      `${viewportLabel}: desktop.html missing rendered release link for ${target}`
    );
  }
  await page.locator("#btnFirefox").click();
  assert.ok(await page.locator("#panelFirefox").evaluate(el => el.classList.contains("active")));
  assert.ok(!(await page.locator("#panelChromium").evaluate(el => el.classList.contains("active"))));
  await assertResponsiveHealth(page, `desktop.html#firefox (${viewportLabel})`);

  await page.locator("#btnSafari").click();
  assert.ok(await page.locator("#panelSafari").evaluate(el => el.classList.contains("active")));
  await assertResponsiveHealth(page, `desktop.html#safari (${viewportLabel})`);

  await page.locator("#btnChromium").click();
  assert.ok(await page.locator("#panelChromium").evaluate(el => el.classList.contains("active")));
  await assertResponsiveHealth(page, `desktop.html#chromium (${viewportLabel})`);

  await page.locator(".upi-copy-button").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "ayushmeel@ptyes");

  await page.goto(`${baseUrl}/android.html`, { waitUntil: "load" });
  const androidCode = await page.locator("#codePreview").innerText();
  assertRenderedBookmarkletIsValid(androidCode, "android.html#codePreview");
  const copyBtnOrig = await page.locator("#copyBtn").innerText();
  await page.locator("#copyBtn").click();
  await page.locator("#copyBtn").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), androidCode);
  assert.match(await page.locator("#copyBtn").innerText(), /Copied/);
  if (viewportLabel === "desktop-1440") {
    await page.waitForFunction(
      expected => document.getElementById("copyBtn")?.innerText.trim() === expected,
      copyBtnOrig.trim(),
      { timeout: 4000 }
    );
  }
  const upiOrig = await page.locator(".upi-copy-button").innerText();
  await page.locator(".upi-copy-button").click();
  await page.locator(".upi-copy-button").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "ayushmeel@ptyes");
  if (viewportLabel === "desktop-1440") {
    await page.waitForFunction(
      expected => document.querySelector(".upi-copy-button")?.innerText.trim() === expected,
      upiOrig.trim(),
      { timeout: 3500 }
    );
  }
  await assertResponsiveHealth(page, `android.html#copied (${viewportLabel})`);

  await page.goto(`${baseUrl}/ios.html`, { waitUntil: "load" });
  assert.ok(await page.locator("#methodView1").evaluate(el => el.classList.contains("active")));
  assert.equal(await page.locator("#cardMethod1").getAttribute("aria-pressed"), "true");
  await page.locator("#cardMethod2").focus();
  await page.keyboard.press("Enter");
  assert.ok(await page.locator("#methodView2").evaluate(el => el.classList.contains("active")));
  assert.equal(await page.locator("#cardMethod2").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#cardMethod1").getAttribute("aria-pressed"), "false");
  assert.ok(await page.locator("#panelSafari").evaluate(el => el.classList.contains("active")));
  if (checkMethod2Layout) {
    await assertResponsiveHealth(page, `ios.html#method2-safari (${viewportLabel})`);
  }

  const safariCode = await page.locator("#safariCode").innerText();
  assertRenderedBookmarkletIsValid(safariCode, "ios.html#safariCode");
  const safariCopyOrig = await page.locator("#copySafariBtn").innerText();
  await page.locator("#copySafariBtn").click();
  await page.locator("#copySafariBtn").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), safariCode);
  if (viewportLabel === "desktop-1440") {
    await page.waitForFunction(
      expected => document.getElementById("copySafariBtn")?.innerText.trim() === expected,
      safariCopyOrig.trim(),
      { timeout: 4000 }
    );
  }

  await page.locator("#btnChrome").click();
  assert.ok(await page.locator("#panelChrome").evaluate(el => el.classList.contains("active")));
  assert.equal(await page.locator("#btnChrome").getAttribute("aria-pressed"), "true");
  if (checkMethod2Layout) {
    await assertResponsiveHealth(page, `ios.html#method2-chrome (${viewportLabel})`);
  }
  const chromeIosCode = await page.locator("#chromeCode").innerText();
  assertRenderedBookmarkletIsValid(chromeIosCode, "ios.html#chromeCode");
  await page.locator("#copyChromeBtn").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), chromeIosCode);

  await page.locator("#cardMethod1").focus();
  await page.keyboard.press(" ");
  assert.ok(await page.locator("#methodView1").evaluate(el => el.classList.contains("active")));
  assert.equal(await page.locator("#cardMethod1").getAttribute("aria-pressed"), "true");
  await page.locator(".upi-copy-button").click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "ayushmeel@ptyes");
  await assertResponsiveHealth(page, `ios.html#method1 (${viewportLabel})`);

  await page.goto(`${baseUrl}/privacy.html`, { waitUntil: "load" });
  assert.ok((await page.locator("a.btn-back[href='index.html']").count()) > 0);
}

async function withPageGuards(page, baseUrl, label, fn) {
  const pageErrors = [];
  const consoleErrors = [];
  const localFailures = [];
  const onPageError = err => pageErrors.push(err.message);
  const onConsole = msg => {
    if (msg.type() === "error" && !/ERR_FAILED|net::ERR_BLOCKED/i.test(msg.text())) {
      consoleErrors.push(msg.text());
    }
  };
  const isHarmlessAbort = req =>
    req.failure()?.errorText === "net::ERR_ABORTED" &&
    (req.resourceType() === "media" || (req.resourceType() === "other" && /\/icons\/icon-128\.png(?:\?|#|$)/i.test(req.url())));
  const onRequestFailed = req => {
    if (req.url().startsWith(baseUrl) && !isHarmlessAbort(req)) {
      localFailures.push(`REQUEST_FAILED ${req.url()} (${req.failure()?.errorText || "unknown"})`);
    }
  };
  const onResponse = res => {
    if (res.url().startsWith(baseUrl) && res.status() >= 400) {
      localFailures.push(`${res.status()} ${res.url()}`);
    }
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);

  try {
    await fn();
    assert.equal(pageErrors.length, 0, `${label}: pageerror: ${pageErrors.join("; ")}`);
    assert.equal(consoleErrors.length, 0, `${label}: console errors: ${consoleErrors.join("; ")}`);
    assert.equal(localFailures.length, 0, `${label}: local HTTP errors: ${localFailures.join("; ")}`);
  } finally {
    page.off("pageerror", onPageError);
    page.off("console", onConsole);
    page.off("requestfailed", onRequestFailed);
    page.off("response", onResponse);
  }
}

async function main() {
  const { server, port } = await startDocsServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  let browser;

  try {
    browser = await chromium.launch({
      channel: "chromium",
      headless: true,
      args: ["--headless=new", "--no-sandbox"],
    });

    const context = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"],
    });
    await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.abort());
    const page = await context.newPage();

    const gridMetrics = {};
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });

      for (const file of PAGES) {
        await withPageGuards(page, baseUrl, `${file} (${vp.name})`, async () => {
          const resp = await page.goto(`${baseUrl}/${file}`, { waitUntil: "load" });
          assert.ok(resp && resp.status() === 200, `${file} (${vp.name}): unexpected status ${resp?.status()}`);

          const audit = await assertResponsiveHealth(page, `${file} (${vp.name})`);

          const iconHref = await page.locator('link[rel="icon"]').getAttribute("href");
          if (iconHref && vp.name === "desktop-1440") {
            const iconResp = await context.request.head(`${baseUrl}/${iconHref.replace(/^\/+/, "")}`);
            assert.equal(iconResp.status(), 200, `${file}: missing favicon ${iconHref}`);
          }

          if (file === "index.html") {
            gridMetrics[vp.name] = await page.evaluate(() =>
              [...document.querySelectorAll(".device-card")].map(el => {
                const r = el.getBoundingClientRect();
                return { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom) };
              })
            );
          }

          if (vp.name === "desktop-1440") {
            for (const vSrc of audit.videoSources) {
              const videoUrl = `${baseUrl}/${vSrc.replace(/^\/+/, "")}`;
              const headResp = await context.request.head(videoUrl);
              assert.equal(headResp.status(), 200, `${file}: missing video asset ${vSrc}`);
              const rangeResp = await context.request.get(videoUrl, { headers: { Range: "bytes=0-1023" } });
              assert.equal(rangeResp.status(), 206, `${file}: range request failed for ${vSrc}`);
            }
          }
        });
      }
    }

    assert.ok(
      gridMetrics["desktop-1440"].length >= 2 && gridMetrics["desktop-1440"][1].left > gridMetrics["desktop-1440"][0].left,
      "index.html: desktop cards should lay out horizontally"
    );
    assert.ok(
      gridMetrics["narrow-320"].length >= 2 && gridMetrics["narrow-320"][1].top >= gridMetrics["narrow-320"][0].bottom - 2,
      "index.html: narrow mobile cards should stack vertically"
    );

    for (const interactiveVp of VIEWPORTS.filter(v => v.name === "desktop-1440" || v.name === "tablet-640" || v.name === "narrow-320")) {
      await page.setViewportSize({ width: interactiveVp.width, height: interactiveVp.height });
      await withPageGuards(page, baseUrl, `interactive (${interactiveVp.name})`, () =>
        exerciseInteractiveFlows(page, baseUrl, interactiveVp.name, true)
      );
    }

    console.log("Website responsive breakpoints, layout containment, media, and interactive checks passed.");
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
