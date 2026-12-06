import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { TARGETS as ALL_TARGETS } from "../../scripts/config.mjs";
import { readBookmarkletSource } from "../../scripts/lint.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function loadServiceWorker(target = "chrome", overrides = {}) {
  const swPath = path.join(ROOT, "extensions", target, "service-worker.js");
  const code = fs.readFileSync(swPath, "utf8");
  let messageListener = null;

  const chromeMock = {
    runtime: {
      id: "test-extension-id",
      lastError: null,
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
    },
    downloads: {
      download: overrides.download || ((opts, cb) => cb(101)),
      ...(overrides.onChanged ? { onChanged: overrides.onChanged } : {}),
      ...(overrides.cancel ? { cancel: overrides.cancel } : {}),
    },
    ...(overrides.chrome || {}),
  };

  if (overrides.noDownloads) {
    delete chromeMock.downloads;
  }

  const context = vm.createContext({
    chrome: chromeMock,
    ...(overrides.browser !== undefined ? { browser: overrides.browser } : {}),
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
  });

  vm.runInContext(code, context, { filename: swPath });
  return { context, chromeMock, messageListener };
}

function loadContentHelpers(target = "chrome", runtimeMock = undefined) {
  const contentPath = path.join(ROOT, "extensions", target, "content.js");
  const raw = fs.readFileSync(contentPath, "utf8");
  const injected = raw.replace(
    /if\s*\(\s*document\.readyState\s*===\s*"loading"\s*\)/,
    `globalThis.__testExports = { isHostAllowed, resolvePdfCandidate, isSupportedPdf, cleanBaseSlug, cleanCourseName, computeCleanFilename, isBackControlEl };\n  if (document.readyState === "loading")`
  );
  assert.notEqual(injected, raw, `Failed to hook ${target}/content.js test exports`);

  const context = vm.createContext({
    chrome: runtimeMock,
    location: {
      origin: "https://elearning.paruluniversity.ac.in",
      href: "https://elearning.paruluniversity.ac.in/classrooms/1/student",
      pathname: "/classrooms/1/student",
    },
    document: {
      readyState: "loading",
      getElementById: () => null,
      addEventListener: () => {},
    },
    window: { addEventListener: () => {} },
    URL,
    URLSearchParams,
    Date,
    console,
  });

  vm.runInContext(injected, context, { filename: contentPath });
  return context.__testExports;
}

function invokeSwMessage(listener, message, sender) {
  return new Promise(resolve => {
    let settled = false;
    let asyncFlag;
    asyncFlag = listener(message, sender, resp => {
      if (!settled) {
        settled = true;
        queueMicrotask(() => {
          resolve({
            async: asyncFlag,
            response: resp === undefined ? undefined : JSON.parse(JSON.stringify(resp)),
          });
        });
      }
    });
    if (asyncFlag === false && !settled) {
      settled = true;
      resolve({ async: false, response: undefined });
    }
  });
}

test("all three extensions keep release metadata, incognito settings, and shared script parity", () => {
  const manifests = Object.fromEntries(
    ALL_TARGETS.map(t => [t, JSON.parse(fs.readFileSync(path.join(ROOT, "extensions", t, "manifest.json"), "utf8"))])
  );
  assert.equal(new Set(ALL_TARGETS.map(t => manifests[t].version)).size, 1);
  assert.equal(new Set(ALL_TARGETS.map(t => manifests[t].name)).size, 1);
  assert.equal(new Set(ALL_TARGETS.map(t => manifests[t].description)).size, 1);
  assert.equal(new Set(ALL_TARGETS.map(t => manifests[t].homepage_url)).size, 1);
  assert.equal(manifests.chrome.incognito, "split");
  assert.equal(manifests.firefox.incognito, "spanning");

  const norm = s => s.replace(/\r\n/g, "\n");
  const baseContent = norm(fs.readFileSync(path.join(ROOT, "extensions/chrome/content.js"), "utf8"));
  for (const t of ["firefox", "safari"]) {
    assert.equal(norm(fs.readFileSync(path.join(ROOT, "extensions", t, "content.js"), "utf8")), baseContent);
  }
  assert.equal(
    norm(fs.readFileSync(path.join(ROOT, "extensions/chrome/service-worker.js"), "utf8")),
    norm(fs.readFileSync(path.join(ROOT, "extensions/firefox/service-worker.js"), "utf8"))
  );
});

test("isHostAllowed across Chrome, Firefox, and Safari allows official domains and rejects lookalikes", () => {
  for (const target of ALL_TARGETS) {
    const content = loadContentHelpers(target);
    assert.equal(content.isHostAllowed("elearning.paruluniversity.ac.in"), true);
    assert.equal(content.isHostAllowed("ELEARNING.PARULUNIVERSITY.AC.IN"), true);
    assert.equal(content.isHostAllowed("cdn.paruluniversity.ac.in"), true);
    assert.equal(content.isHostAllowed("edorer-parul-elearning.sgp1.digitaloceanspaces.com"), true);
    assert.equal(content.isHostAllowed("bucket.nyc3.digitaloceanspaces.com"), true);
    assert.equal(content.isHostAllowed("edorer.com"), true);
    assert.equal(content.isHostAllowed("uploads.edorer.com"), true);

    assert.equal(content.isHostAllowed("digitaloceanspaces.com.evil.com"), false);
    assert.equal(content.isHostAllowed("evil-edorer.com"), false);
    assert.equal(content.isHostAllowed("paruluniversity.ac.in.attacker.tld"), false);
    assert.equal(content.isHostAllowed("localhost"), false);
    assert.equal(content.isHostAllowed("127.0.0.1"), false);
    assert.equal(content.isHostAllowed(""), false);
    assert.equal(content.isHostAllowed(null), false);
    assert.equal(content.isHostAllowed(123), false);
  }

  for (const target of ["chrome", "firefox"]) {
    const { context } = loadServiceWorker(target);
    assert.equal(context.isHostAllowed("elearning.paruluniversity.ac.in"), true);
    assert.equal(context.isHostAllowed("digitaloceanspaces.com.evil.com"), false);
  }
});

test("validatePdfUrl and resolvePdfCandidate across all three extensions handle signed params, wrappers, and security boundaries", () => {
  const { context } = loadServiceWorker("chrome");
  const { validatePdfUrl } = context;

  const signed =
    "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/lectures/8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Unit_1_Notes.pdf?AWSAccessKeyId=AKIA123&Expires=1893456000&Signature=abc%2Bdef%3D";

  for (const target of ALL_TARGETS) {
    const content = loadContentHelpers(target);
    assert.equal(content.resolvePdfCandidate(signed), signed);
    for (const param of ["file", "pdf", "url", "src"]) {
      const wrapped = `https://elearning.paruluniversity.ac.in/viewer.html?${param}=${encodeURIComponent(signed)}`;
      assert.equal(content.resolvePdfCandidate(wrapped), signed);
    }
    assert.equal(
      content.resolvePdfCandidate("https://elearning.paruluniversity.ac.in/viewer?file=%2Fdocs%2Fnotes.pdf"),
      "https://elearning.paruluniversity.ac.in/docs/notes.pdf"
    );
    assert.equal(
      content.resolvePdfCandidate(`https://elearning.paruluniversity.ac.in/#viewer?file=${encodeURIComponent(signed)}`),
      signed
    );
    assert.ok(content.resolvePdfCandidate("https://elearning.paruluniversity.ac.in/files/Unit%201%2Epdf?token=1"));
    assert.ok(content.resolvePdfCandidate("https://elearning.paruluniversity.ac.in/files/LECTURE_05.PDF?token=1"));
    const signedPptx =
      "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/2104459e-52a2-4c36-bdfd-bc1bed9ec606-unit-2-optoelectronics.pptx?Signature=ppt1";
    assert.equal(content.resolvePdfCandidate(signedPptx), signedPptx);
    assert.equal(
      content.resolvePdfCandidate(`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(signedPptx)}`),
      signedPptx
    );
    assert.ok(content.resolvePdfCandidate("https://uploads.edorer.com/slides/Deck.ppt?dl=1"));
    assert.equal(content.resolvePdfCandidate("https://uploads.edorer.com/docs/Syllabus.docx?dl=1"), null);
    assert.equal(
      content.resolvePdfCandidate("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/item123?response-content-disposition=" + encodeURIComponent('attachment; filename="Syllabus.docx"')),
      null
    );
    assert.ok(
      content.resolvePdfCandidate("https://uploads.edorer.com/dl?response-content-disposition=" + encodeURIComponent('attachment; filename="Deck.pptx"'))
    );
    assert.equal(content.resolvePdfCandidate("https://uploads.edorer.com/sheets/Marks.xlsx"), null);
    assert.equal(
      content.resolvePdfCandidate("https://edorer-elearning-parul-c5bfac.sgp1.cdn.digitaloceanspaces.com/branding/parul-logo.png"),
      null
    );
    assert.equal(
      content.resolvePdfCandidate("https://edorer-elearning-parul-c5bfac.sgp1.cdn.digitaloceanspaces.com/uploads/2ad929958246d775.png"),
      null
    );
    assert.ok(content.resolvePdfCandidate("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com:443/a.pdf"));
    assert.equal(content.resolvePdfCandidate("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com:8443/a.pdf"), null);
    assert.equal(content.resolvePdfCandidate("https://user:pass@edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
    assert.equal(content.resolvePdfCandidate("http://edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
    assert.equal(content.resolvePdfCandidate("javascript:alert(1)"), null);
    assert.equal(content.resolvePdfCandidate(""), null);
  }

  assert.equal(validatePdfUrl("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/item123?response-content-disposition=" + encodeURIComponent('attachment; filename="Assignment.docx"')), null);
  assert.ok(validatePdfUrl("https://uploads.edorer.com/dl?response-content-disposition=" + encodeURIComponent('attachment; filename="Slides.pptx"')));

  const parsedSigned = validatePdfUrl(signed);
  assert.ok(parsedSigned);
  assert.equal(parsedSigned.href, signed);

  for (const param of ["file", "pdf", "url", "src"]) {
    const wrapped = `https://elearning.paruluniversity.ac.in/viewer.html?${param}=${encodeURIComponent(signed)}`;
    assert.equal(validatePdfUrl(wrapped)?.href, signed);
  }

  const relWrapped = "https://elearning.paruluniversity.ac.in/viewer?file=%2Fdocs%2Fnotes.pdf";
  assert.equal(validatePdfUrl(relWrapped)?.href, "https://elearning.paruluniversity.ac.in/docs/notes.pdf");

  const officeWrappedPptx =
    "https://view.officeapps.live.com/op/embed.aspx?src=" +
    encodeURIComponent("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/unit-2.pptx?Signature=s1");
  assert.equal(
    validatePdfUrl(officeWrappedPptx)?.href,
    "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/unit-2.pptx?Signature=s1"
  );
  assert.ok(validatePdfUrl("https://uploads.edorer.com/files/Lecture_1.ppt"));
  assert.equal(validatePdfUrl("https://uploads.edorer.com/files/Lab_Manual.docx"), null);
  assert.equal(
    validatePdfUrl("https://edorer-elearning-parul-c5bfac.sgp1.cdn.digitaloceanspaces.com/branding/parul-logo.png"),
    null
  );

  const badPct = "https://elearning.paruluniversity.ac.in/files/Unit%ZZ.pdf";
  assert.ok(validatePdfUrl(badPct));

  const explicit443 = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com:443/a.pdf";
  assert.ok(validatePdfUrl(explicit443));

  assert.equal(validatePdfUrl("http://edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
  assert.equal(validatePdfUrl("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com:8443/a.pdf"), null);
  assert.equal(validatePdfUrl("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com:80/a.pdf"), null);
  assert.equal(validatePdfUrl("https://[::1]/a.pdf"), null);
  assert.equal(validatePdfUrl("https://user:pass@edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
  assert.equal(validatePdfUrl("https://user@edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
  assert.equal(validatePdfUrl("javascript:alert(1)"), null);
  assert.equal(validatePdfUrl("data:application/pdf;base64,JVBERi0="), null);
  assert.equal(validatePdfUrl("blob:https://elearning.paruluniversity.ac.in/1234"), null);
  assert.equal(validatePdfUrl("https://evil.example.com/a.pdf"), null);
  assert.equal(validatePdfUrl("https://evil.example.com/viewer?file=https%3A%2F%2Fother-evil.example.com%2Fa.pdf"), null);
  assert.equal(validatePdfUrl("https://elearning.paruluniversity.ac.in/dashboard"), null);
  assert.equal(validatePdfUrl("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/" + "a".repeat(8200) + ".pdf"), null);
  assert.equal(validatePdfUrl(null), null);
});

test("sanitizeFilename, cleanBaseSlug, and computeCleanFilename handle UUIDs, invalid chars, reserved names, and length", () => {
  const { context } = loadServiceWorker("chrome");
  const { sanitizeFilename } = context;

  assert.equal(sanitizeFilename('Unit<1>: "Intro"/Notes.pdf'), "Unit 1 Intro Notes.pdf");
  assert.equal(sanitizeFilename("../../../etc/passwd.pdf"), "etc passwd.pdf");
  assert.equal(sanitizeFilename("..\\..\\secret.pdf"), "secret.pdf");

  for (const reserved of ["CON", "prn", "Aux", "nul", "COM1", "com9", "LPT1", "lpt9"]) {
    assert.equal(sanitizeFilename(reserved), `${reserved}_doc.pdf`);
    assert.equal(sanitizeFilename(`${reserved}.pdf`), `${reserved}_doc.pdf`);
    assert.equal(sanitizeFilename(`${reserved} .pdf`), `${reserved}_doc.pdf`);
    assert.equal(sanitizeFilename(`${reserved}.pptx`), `${reserved}_doc.pptx`);
  }

  assert.equal(sanitizeFilename("Unit 1..pdf"), "Unit 1.pdf");
  assert.equal(sanitizeFilename("Unit 2 Slides.pptx"), "Unit 2 Slides.pptx");
  assert.equal(sanitizeFilename("Syllabus.ppt"), "Syllabus.ppt");
  assert.equal(sanitizeFilename("Notes - .pdf"), "Notes.pdf");
  assert.equal(sanitizeFilename("   "), "Document.pdf");
  assert.equal(sanitizeFilename("...---___"), "Document.pdf");
  assert.equal(sanitizeFilename(null), "Document.pdf");

  const longName = "A".repeat(200) + ".pdf";
  const sanitizedLong = sanitizeFilename(longName);
  assert.ok(sanitizedLong.endsWith(".pdf"));
  assert.ok(sanitizedLong.length <= 150);

  for (const target of ALL_TARGETS) {
    const content = loadContentHelpers(target);
    assert.equal(content.cleanCourseName("303105201 Design of Data Structures 4"), "Design of Data Structures");
    assert.equal(content.cleanCourseName("303105201 Operating Systems"), "Operating Systems");
    assert.equal(content.cleanCourseName("CS-301: Computer Networks (3)"), "Computer Networks");
    assert.equal(content.cleanCourseName("DBMS"), "DBMS");

    assert.equal(content.isBackControlEl({ textContent: "← Back", getAttribute: () => null }), true);
    assert.equal(content.isBackControlEl({ textContent: "Back to Course", getAttribute: () => null }), true);
    assert.equal(content.isBackControlEl({ textContent: "Feedback", getAttribute: () => null }), false);
    assert.equal(content.isBackControlEl({ textContent: "Playback", getAttribute: () => null }), false);

    assert.equal(
      content.cleanBaseSlug("8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Unit_1_Notes.pdf"),
      "Unit 1 Notes"
    );
    assert.equal(
      content.cleanBaseSlug("0123456789abcdef01234567-Data_Structures.pdf"),
      "Data Structures"
    );
    assert.equal(
      content.cleanBaseSlug("1700000000000_Operating_Systems_Ch1.pdf"),
      "Operating Systems Ch1"
    );
    assert.equal(
      content.cleanBaseSlug("Lecture_Notes_abcd1234.pdf"),
      "Lecture Notes"
    );
    assert.equal(
      content.computeCleanFilename("Data Structures", "Data Structures", "fallback"),
      "Data Structures.pdf"
    );
    assert.equal(
      content.computeCleanFilename("Course Document", "Unit 1", "fallback"),
      "Unit 1.pdf"
    );
    assert.equal(
      content.computeCleanFilename("Data Structures", "Unit 1", "fallback"),
      "Data Structures - Unit 1.pdf"
    );
    assert.equal(
      content.computeCleanFilename("Applied Physics", "Unit 2 Slides", "fallback", "pptx"),
      "Applied Physics - Unit 2 Slides.pptx"
    );
    assert.equal(
      content.cleanBaseSlug("2104459e-52a2-4c36-bdfd-bc1bed9ec606-unit-2-optoelectronics.pptx"),
      "unit-2-optoelectronics"
    );
    assert.equal(content.computeCleanFilename("Unit 1.", "", "fallback"), "Unit 1.pdf");
    assert.ok(content.computeCleanFilename("A".repeat(200), "", "fallback").length <= 150);
    assert.equal(
      content.computeCleanFilename("", "", content.cleanBaseSlug("Lecture_Slides.pdf")),
      "Lecture Slides.pdf"
    );
    assert.equal(content.computeCleanFilename("", "", ""), "Document.pdf");
    assert.equal(content.computeCleanFilename('Data: "Structs"?', "Intro*Notes|1", "fallback"), "Data Structs - Intro Notes 1.pdf");
  }
});

test("isPortalSender validates extension ID and portal origin across Chrome and Firefox", () => {
  for (const target of ["chrome", "firefox"]) {
    const { context } = loadServiceWorker(target);
    const { isPortalSender } = context;

    assert.equal(isPortalSender({ id: "test-extension-id", origin: "https://elearning.paruluniversity.ac.in" }), true);
    assert.equal(isPortalSender({ id: "test-extension-id", url: "https://elearning.paruluniversity.ac.in/classrooms/1/student" }), true);
    assert.equal(isPortalSender({ id: "test-extension-id", url: "HTTPS://ELEARNING.PARULUNIVERSITY.AC.IN/classrooms/1/student" }), true);
    assert.equal(isPortalSender({ id: "test-extension-id", tab: { url: "https://elearning.paruluniversity.ac.in/" } }), true);
    assert.equal(isPortalSender({ id: "test-extension-id", tab: { id: 1 } }), true);

    assert.equal(isPortalSender(null), false);
    assert.equal(isPortalSender({ id: "wrong-id", origin: "https://elearning.paruluniversity.ac.in" }), false);
    assert.equal(isPortalSender({ id: "test-extension-id", origin: "https://evil.example.com" }), false);
    assert.equal(isPortalSender({ id: "test-extension-id", origin: "http://elearning.paruluniversity.ac.in" }), false);
    assert.equal(isPortalSender({ id: "test-extension-id", origin: "https://evil.elearning.paruluniversity.ac.in" }), false);
    assert.equal(isPortalSender({ id: "test-extension-id", url: "not-a-url" }), false);
    assert.equal(isPortalSender({ id: "test-extension-id", tab: { url: "https://evil.example.com/" } }), false);
    assert.equal(isPortalSender({ id: "test-extension-id" }), false);
  }
});

test("service-worker message handler covers downloads, fallbacks, errors, and target parity", async () => {
  for (const target of ["chrome", "firefox"]) {
    const calls = [];
    const { messageListener } = loadServiceWorker(target, {
      download(opts, cb) {
        calls.push(opts);
        cb(42);
      },
    });

    const validSender = { id: "test-extension-id", origin: "https://elearning.paruluniversity.ac.in", tab: { id: 1 } };
    const pdfUrl = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Notes.pdf";

    const okRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl, filename: "DBMS - Unit 1.pdf" },
      validSender
    );
    assert.equal(okRes.async, true);
    assert.deepEqual(okRes.response, { ok: true, downloadId: 42, filename: "DBMS - Unit 1.pdf" });
    assert.equal(calls[0].filename, "Parul eLearning PDFs/DBMS - Unit 1.pdf");
    assert.equal(calls[0].conflictAction, "uniquify");
    assert.equal(calls[0].saveAs, false);

    const legacyRes = await invokeSwMessage(
      messageListener,
      { type: "PPH_DOWNLOAD_PDF", url: `${pdfUrl}?filename=Custom%20Doc.pdf` },
      validSender
    );
    assert.equal(legacyRes.response.ok, true);
    assert.equal(legacyRes.response.filename, "Custom Doc.pdf");

    const s3DispRes = await invokeSwMessage(
      messageListener,
      {
        type: "DOWNLOAD_PARUL_PDF",
        url: `${pdfUrl.replace(".pdf", "")}?response-content-disposition=${encodeURIComponent('attachment; filename="Encoded_Slides.pptx"')}`,
      },
      validSender
    );
    assert.equal(s3DispRes.response.ok, true);
    assert.equal(s3DispRes.response.filename, "Encoded_Slides.pptx");

    const derivedRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.equal(derivedRes.response.ok, true);
    assert.equal(derivedRes.response.filename, "Notes.pdf");

    const retryCalls = [];
    const retrySw = loadServiceWorker(target, {
      download(opts, cb) {
        retryCalls.push(opts);
        if (opts.filename.includes("/")) {
          retrySw.chromeMock.runtime.lastError = { message: "Invalid path" };
          cb(undefined);
          retrySw.chromeMock.runtime.lastError = null;
        } else {
          cb(99);
        }
      },
    });
    const fallbackRes = await invokeSwMessage(
      retrySw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl, filename: "DBMS - Unit 1.pdf" },
      validSender
    );
    assert.deepEqual(fallbackRes.response, { ok: true, downloadId: 99, filename: "DBMS - Unit 1.pdf" });
    assert.equal(retryCalls.length, 2);
    assert.equal(retryCalls[1].filename, "DBMS - Unit 1.pdf");

    const failSw = loadServiceWorker(target, {
      download(_opts, cb) {
        failSw.chromeMock.runtime.lastError = { message: "Disk full" };
        cb(undefined);
        failSw.chromeMock.runtime.lastError = null;
      },
    });
    const failRes = await invokeSwMessage(
      failSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl, filename: "Fail.pdf" },
      validSender
    );
    assert.equal(failRes.response.ok, false);
    assert.match(failRes.response.error, /Disk full/);

    const throwSw = loadServiceWorker(target, {
      download() {
        throw new Error("Sync boom");
      },
    });
    const throwRes = await invokeSwMessage(
      throwSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.equal(throwRes.response.ok, false);
    assert.match(throwRes.response.error, /Sync boom/);

    const badIdSw = loadServiceWorker(target, {
      download(_opts, cb) {
        cb(null);
      },
    });
    const badIdRes = await invokeSwMessage(
      badIdSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.equal(badIdRes.response.ok, false);

    const swPptxRes = await invokeSwMessage(
      messageListener,
      {
        type: "DOWNLOAD_PARUL_PDF",
        url: "https://view.officeapps.live.com/op/embed.aspx?src=" + encodeURIComponent("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/2104459e-52a2-4c36-bdfd-bc1bed9ec606-unit-2-optoelectronics.pptx"),
        filename: "Applied Physics - Unit 2 Slides.pptx",
      },
      validSender
    );
    assert.equal(swPptxRes.response.ok, true);
    assert.equal(swPptxRes.response.filename, "Applied Physics - Unit 2 Slides.pptx");

    const unauthRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      { id: "test-extension-id", origin: "https://attacker.example" }
    );
    assert.equal(unauthRes.response.ok, false);

    const badUrlRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: "https://attacker.example/evil.pdf" },
      validSender
    );
    assert.equal(badUrlRes.response.ok, false);

    assert.equal((await invokeSwMessage(messageListener, { type: "OTHER" }, validSender)).async, false);
    assert.equal((await invokeSwMessage(messageListener, null, validSender)).async, false);

    const noDlSw = loadServiceWorker(target, { noDownloads: true });
    const unsupportedRes = await invokeSwMessage(
      noDlSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.deepEqual(unsupportedRes.response, { ok: false, unsupported: true });

    let onChgListener = null;
    const dlForbiddenSw = loadServiceWorker(target, {
      download(_opts, cb) {
        cb(77);
        queueMicrotask(() => {
          onChgListener?.({ id: 77, state: { current: "interrupted" }, error: { current: "SERVER_FORBIDDEN" } });
        });
      },
      onChanged: {
        addListener(fn) { onChgListener = fn; },
        removeListener() { onChgListener = null; },
      },
    });
    const forbiddenRes = await invokeSwMessage(
      dlForbiddenSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.equal(forbiddenRes.response.ok, false);
    assert.equal(forbiddenRes.response.error, "SERVER_FORBIDDEN");

    let mimeListener = null;
    let cancelledId = null;
    const mimeHtmlSw = loadServiceWorker(target, {
      download(_opts, cb) {
        cb(88);
        queueMicrotask(() => {
          mimeListener?.({ id: 88, mime: { current: "text/html" } });
        });
      },
      cancel(id) { cancelledId = id; },
      onChanged: {
        addListener(fn) { mimeListener = fn; },
        removeListener() { mimeListener = null; },
      },
    });
    const mimeHtmlRes = await invokeSwMessage(
      mimeHtmlSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl },
      validSender
    );
    assert.equal(mimeHtmlRes.response.ok, false);
    assert.match(mimeHtmlRes.response.error, /HTML page/);
    assert.equal(cancelledId, 88);

    const docxDisRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/item123?response-content-disposition=" + encodeURIComponent('attachment; filename="Assignment.docx"') },
      validSender
    );
    assert.equal(docxDisRes.response.ok, false);
    const pptxDisRes = await invokeSwMessage(
      messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: "https://uploads.edorer.com/dl?response-content-disposition=" + encodeURIComponent('attachment; filename="Slides.pptx"') },
      validSender
    );
    assert.equal(pptxDisRes.response.ok, true);
    assert.equal(pptxDisRes.response.filename, "Slides.pptx");

    const privCalls = [];
    const privSw = loadServiceWorker(target, {
      browser: target === "firefox" ? { runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) } } : undefined,
      download(opts, cb) {
        privCalls.push(opts);
        cb(55);
      },
    });
    await invokeSwMessage(
      privSw.messageListener,
      { type: "DOWNLOAD_PARUL_PDF", url: pdfUrl, filename: "Secret.pdf" },
      { id: "test-extension-id", origin: "https://elearning.paruluniversity.ac.in", tab: { id: 2, incognito: true } }
    );
    assert.equal(privCalls[0].incognito, target === "firefox" ? true : undefined);
  }
});

test("mobile bookmarklets validate hosts and resolve nested PDF URLs", () => {
  for (const { file, id } of [
    { file: "docs/android.html", id: "codePreview" },
    { file: "docs/ios.html", id: "safariCode" },
    { file: "docs/ios.html", id: "chromeCode" },
  ]) {
    const html = fs.readFileSync(path.join(ROOT, file), "utf8");
    const body = readBookmarkletSource(html, id, file);
    const fnMatch = body.match(/function isAllowed\(u\)\{.*?\}(?=function resolve)/);
    const resMatch = body.match(/function resolve\(r\)\{.*?\}(?=var url=)/);
    assert.ok(fnMatch && resMatch, `Could not isolate helpers in ${file}#${id}`);

    const ctx = vm.createContext({
      URL,
      URLSearchParams,
      location: { href: "https://elearning.paruluniversity.ac.in/classrooms/1/student" },
    });
    vm.runInContext(`${fnMatch[0]}; ${resMatch[0]}; globalThis.isAllowed = isAllowed; globalThis.resolve = resolve;`, ctx);

    const spacesPdf = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/a/b.pdf?Signature=1&Expires=9";
    assert.equal(ctx.isAllowed(spacesPdf), true);
    assert.equal(ctx.isAllowed("http://edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), false);
    assert.equal(ctx.isAllowed("https://digitaloceanspaces.com.evil.com/a.pdf"), false);
    assert.equal(ctx.isAllowed("https://paruluniversity.ac.in.attacker.tld/a.pdf"), false);
    assert.equal(ctx.isAllowed("https://user:pass@edorer.com/a.pdf"), false);
    assert.equal(ctx.isAllowed("javascript:alert(1)"), false);
    assert.equal(ctx.isAllowed("file:///etc/passwd"), false);

    assert.equal(ctx.resolve(`https://elearning.paruluniversity.ac.in/v?file=${encodeURIComponent(spacesPdf)}`), spacesPdf);
    assert.equal(ctx.resolve(`https://elearning.paruluniversity.ac.in/#viewer?src=${encodeURIComponent(spacesPdf)}`), spacesPdf);
    assert.equal(ctx.resolve(spacesPdf), spacesPdf);
    assert.equal(ctx.resolve("https://evil.example.com/a.pdf"), "");
    assert.equal(ctx.resolve("ftp://elearning.paruluniversity.ac.in/a.pdf"), "");
  }
});

function buildDomMock(tagMap = {}, urlHref = "https://elearning.paruluniversity.ac.in/classrooms/1/student") {
  const created = [];
  const makeEl = (tag, attrs = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      attributes: new Map(Object.entries(attrs)),
      ...attrs,
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        this[k] = String(v);
      },
      getAttribute(k) {
        return this.attributes.has(k) ? this.attributes.get(k) : null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      click() {
        this.clicked = true;
      },
      remove() {
        this.removed = true;
      },
    };
    return el;
  };
  const body = makeEl("body");
  const documentMock = {
    body,
    documentElement: body,
    createElement(tag) {
      const el = makeEl(tag);
      created.push(el);
      return el;
    },
    getElementsByTagName(tag) {
      return tagMap[tag.toLowerCase()] || [];
    },
  };
  return { documentMock, created, location: { href: urlHref }, makeEl };
}

test("full mobile bookmarklet IIFEs execute cleanly across DOM sources, alerts, and fetches", async () => {
  const androidHtml = fs.readFileSync(path.join(ROOT, "docs/android.html"), "utf8");
  const iosHtml = fs.readFileSync(path.join(ROOT, "docs/ios.html"), "utf8");
  const extractBody = (html, id) => readBookmarkletSource(html, id);

  const androidBody = extractBody(androidHtml, "codePreview");
  const iosBodies = [extractBody(iosHtml, "safariCode"), extractBody(iosHtml, "chromeCode")];

  const samplePdf = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/lectures/8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Android_Notes.pdf?Signature=1";
  const wrappedUrl = `https://elearning.paruluniversity.ac.in/viewer?file=${encodeURIComponent(samplePdf)}`;

  const domEmpty = buildDomMock();
  const alerts = [];
  const runBody = (body, extraCtx) => {
    const ctx = vm.createContext({
      URL,
      URLSearchParams,
      setTimeout: fn => {
        if (extraCtx.runTimersImmediate) fn();
      },
      performance: { getEntriesByType: () => [] },
      alert: msg => alerts.push(msg),
      document: extraCtx.documentMock,
      location: extraCtx.location,
      fetch: extraCtx.fetch,
      window: extraCtx.window || {},
    });
    vm.runInContext(body, ctx);
  };

  runBody(androidBody, { documentMock: domEmpty.documentMock, location: domEmpty.location, fetch: async () => ({ ok: true, blob: async () => "B" }) });
  assert.equal(alerts.length, 1);

  const fetchCalls = [];
  const revokedUrls = [];
  class MockUrl extends URL {
    static createObjectURL() {
      return "blob:mock/pdf";
    }
    static revokeObjectURL(u) {
      revokedUrls.push(u);
    }
  }
  const domNgx = buildDomMock();
  const ngxEl = domNgx.makeEl("ngx-extended-pdf-viewer", { src: wrappedUrl });
  const domNgxWithTag = buildDomMock({ "ngx-extended-pdf-viewer": [ngxEl] });
  const androidCtx = vm.createContext({
    URL: MockUrl,
    URLSearchParams,
    setTimeout: fn => fn(),
    performance: { getEntriesByType: () => [] },
    alert: msg => alerts.push(msg),
    document: domNgxWithTag.documentMock,
    location: domNgxWithTag.location,
    fetch: async u => {
      fetchCalls.push(u);
      return { ok: true, blob: async () => ({ size: 10 }) };
    },
  });
  vm.runInContext(androidBody, androidCtx);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(fetchCalls, [samplePdf]);
  assert.equal(domNgxWithTag.created[0].download, "Android_Notes.pdf");
  assert.equal(domNgxWithTag.created[0].clicked, true);
  assert.deepEqual(revokedUrls, ["blob:mock/pdf"]);

  for (const iosBody of iosBodies) {
    const domObj = buildDomMock();
    const objEl = domObj.makeEl("object", { data: samplePdf });
    const domObjWithTag = buildDomMock({ object: [objEl] });
    runBody(iosBody, { documentMock: domObjWithTag.documentMock, location: domObjWithTag.location, runTimersImmediate: true });
    assert.equal(domObjWithTag.created[0].href, samplePdf);
    assert.equal(domObjWithTag.created[0].target, "_blank");
    assert.equal(domObjWithTag.created[0].rel, "noopener noreferrer");
    assert.equal(domObjWithTag.created[0].clicked, true);
  }
});

test("mobile bookmarklets accept uppercase extensions and never save HTML or empty responses as a PDF", async () => {
  const androidBody = readBookmarkletSource(fs.readFileSync(path.join(ROOT, "docs/android.html"), "utf8"), "codePreview", "docs/android.html");
  const iosHtml = fs.readFileSync(path.join(ROOT, "docs/ios.html"), "utf8");
  const iosBodies = ["safariCode", "chromeCode"].map(id => readBookmarkletSource(iosHtml, id, "docs/ios.html"));

  const spaces = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com";
  const upperPdf = `${spaces}/lectures/8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Unit_1.PDF?Signature=1`;

  class MockUrl extends URL {
    static createObjectURL() {
      return "blob:mock/pdf";
    }
    static revokeObjectURL() {}
  }

  const runAndroid = async ({ iframeSrc, response, href }) => {
    const dom = buildDomMock({}, href);
    const iframeEl = dom.makeEl("iframe", { src: iframeSrc });
    const withFrame = buildDomMock({ iframe: [iframeEl] }, href);
    const alerts = [];
    const fetchCalls = [];
    const ctx = vm.createContext({
      URL: MockUrl,
      URLSearchParams,
      setTimeout: fn => fn(),
      performance: { getEntriesByType: () => [] },
      alert: msg => alerts.push(msg),
      document: withFrame.documentMock,
      location: withFrame.location,
      fetch: async u => {
        fetchCalls.push(u);
        return response;
      },
    });
    vm.runInContext(androidBody, ctx);
    await new Promise(r => setTimeout(r, 20));
    return { alerts, fetchCalls, created: withFrame.created };
  };
  const pdfResponse = { ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 10 }) };

  // Uppercase ".PDF" is detected and keeps its real file name (the desktop extension already does this).
  const upper = await runAndroid({ iframeSrc: upperPdf, response: pdfResponse });
  assert.deepEqual(upper.alerts, []);
  assert.deepEqual(upper.fetchCalls, [upperPdf]);
  const saved = upper.created.find(el => el.download);
  assert.equal(saved.download, "Unit_1.PDF");
  assert.equal(saved.clicked, true);

  // A server that answers 200 with an HTML page must not be saved as a .pdf; fall back to opening the tab.
  const html = await runAndroid({
    iframeSrc: upperPdf,
    response: { ok: true, headers: { get: () => "text/html; charset=utf-8" }, blob: async () => ({ size: 5000 }) },
  });
  assert.equal(html.created.some(el => el.download), false, "HTML response must not be saved as a PDF");
  const htmlFallback = html.created.find(el => el.target === "_blank");
  assert.equal(htmlFallback.href, upperPdf);
  assert.equal(htmlFallback.clicked, true);

  // An empty body must not be saved either.
  const empty = await runAndroid({ iframeSrc: upperPdf, response: { ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 0 }) } });
  assert.equal(empty.created.some(el => el.download), false, "empty response must not be saved as a PDF");
  assert.equal(empty.created.find(el => el.target === "_blank").href, upperPdf);

  // iOS bookmarklets (open in tab) also recognise the uppercase extension from the DOM and from resource timing.
  for (const iosBody of iosBodies) {
    const objEl = buildDomMock().makeEl("object", { data: upperPdf });
    const dom = buildDomMock({ object: [objEl] });
    vm.runInContext(
      iosBody,
      vm.createContext({
        URL,
        URLSearchParams,
        setTimeout: fn => fn(),
        performance: { getEntriesByType: () => [] },
        alert: () => assert.fail("uppercase .PDF should be detected"),
        document: dom.documentMock,
        location: dom.location,
        window: {},
      })
    );
    assert.equal(dom.created[0].href, upperPdf);
    assert.equal(dom.created[0].clicked, true);

    const perfDom = buildDomMock();
    vm.runInContext(
      iosBody,
      vm.createContext({
        URL,
        URLSearchParams,
        setTimeout: fn => fn(),
        performance: { getEntriesByType: () => [{ name: `${spaces}/lectures/Notes.PDF` }] },
        alert: () => assert.fail("uppercase .PDF should be detected via resource timing"),
        document: perfDom.documentMock,
        location: perfDom.location,
        window: {},
      })
    );
    assert.equal(perfDom.created[0].href, `${spaces}/lectures/Notes.PDF`);
  }
});

test("content script handles Downloads, Safari Blob mode, SPA context updates, and non-Node scroll guards", async () => {
  for (const target of ALL_TARGETS) {
    const contentPath = path.join(ROOT, "extensions", target, "content.js");
    const raw = fs.readFileSync(contentPath, "utf8");
    const hooked = raw.replace(
      /if\s*\(\s*document\.readyState\s*===\s*"loading"\s*\)/,
      `globalThis.__uiTest = { downloadCurrentPdf, updateActivePdf, handleScrollClose, setPanelVisibility, getState: () => ({ activePdf, isDownloading }), getUi: () => ({ statusEl, downloadBtn, hostButton, sponsorPillBtn, sponsorTray }) };\n  if (document.readyState === "loading")`
    );
    assert.notEqual(hooked, raw);

    let mockHeadingText = "Operating Systems - Unit 1";
    const makeMockDom = () => {
      const elements = [];
      const makeNode = tag => {
        const node = {
          tagName: tag.toUpperCase(),
          className: "",
          textContent: "",
          innerHTML: "",
          hidden: false,
          disabled: false,
          style: {},
          attributes: {},
          listeners: {},
          contains: () => false,
          focus() {},
          setAttribute(k, v) {
            this.attributes[k] = String(v);
          },
          getAttribute(k) {
            return this.attributes[k] || null;
          },
          addEventListener(type, fn) {
            this.listeners[type] = fn;
          },
          append(...kids) {
            elements.push(...kids);
          },
          appendChild(kid) {
            elements.push(kid);
            return kid;
          },
          click() {
            this.clicked = true;
          },
          remove() {},
          classList: (() => {
            const set = new Set();
            return {
              toggle(c) {
                if (set.has(c)) { set.delete(c); return false; }
                set.add(c);
                return true;
              },
              add(c) { set.add(c); },
              remove(c) { set.delete(c); },
              contains(c) { return set.has(c); },
            };
          })(),
          attachShadow() {
            return makeNode("shadow");
          },
          querySelectorAll: sel => (sel === "h1, h2, h3, h4, strong" ? [{ textContent: mockHeadingText }] : []),
          querySelector: () => null,
        };
        return node;
      };
      const rootNode = makeNode("html");
      return {
        elements,
        document: {
          readyState: "complete",
          documentElement: rootNode,
          body: rootNode,
          getElementById: () => null,
          createElement: makeNode,
          querySelectorAll: sel => (sel === "h1, h2, h3, h4, strong" ? [{ textContent: mockHeadingText }] : []),
          querySelector: () => null,
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      };
    };

    class MockBlobUrl extends URL {
      static createObjectURL() {
        return "blob:mock/doc";
      }
      static revokeObjectURL() {}
    }

    const dom1 = makeMockDom();
    const sent = [];
    let pendingCb = null;
    const chromeSuccess =
      target === "safari"
        ? { runtime: { getManifest: () => ({ manifest_version: 3 }) } }
        : {
            runtime: {
              getManifest: () => ({ manifest_version: 3, background: {} }),
              lastError: null,
              sendMessage(msg, cb) {
                sent.push(msg);
                pendingCb = cb;
              },
            },
          };
    const directFetches = [];
    const ctx1 = vm.createContext({
      chrome: chromeSuccess,
      location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/1/student", pathname: "/classrooms/1/student" },
      document: dom1.document,
      window: { addEventListener: () => {}, removeEventListener: () => {} },
      performance: { getEntriesByType: () => [] },
      MutationObserver: class { observe() {} },
      PerformanceObserver: class { observe() {} },
      URL: MockBlobUrl,
      URLSearchParams,
      Date,
      fetch: async (u, opts) => {
        directFetches.push({ url: u, opts });
        return { ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 128 }) };
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      console,
    });
    vm.runInContext(hooked, ctx1);

    const samplePdf = "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/Notes_1.pdf";
    assert.equal(ctx1.__uiTest.updateActivePdf(samplePdf), true);
    assert.equal(ctx1.__uiTest.getState().activePdf.filename, "Operating Systems - Unit 1.pdf");

    mockHeadingText = "Operating Systems - Unit 2";
    assert.equal(ctx1.__uiTest.updateActivePdf(samplePdf), true, `${target}: delayed SPA title change must update activePdf.filename`);
    assert.equal(ctx1.__uiTest.getState().activePdf.filename, "Operating Systems - Unit 2.pdf");

    ctx1.__uiTest.downloadCurrentPdf();
    ctx1.__uiTest.downloadCurrentPdf();

    if (target === "safari") {
      await new Promise(r => setTimeout(r, 20));
      assert.equal(sent.length, 0, "Safari without background must route directly to Blob download");
      assert.equal(directFetches.length, 1);
      assert.equal(directFetches[0].opts.credentials, "omit");
      const safariAnchor = dom1.elements.find(el => el.tagName === "A" && el.clicked);
      assert.ok(safariAnchor);
      assert.equal(safariAnchor.href, "blob:mock/doc");
      assert.equal(safariAnchor.download, "Operating Systems - Unit 2.pdf");
      assert.equal(safariAnchor.target, undefined, "Download anchor must never set _blank");
      assert.match(ctx1.__uiTest.getUi().statusEl.textContent, /Downloaded: Operating Systems - Unit 2\.pdf/);
    } else {
      assert.equal(sent.length, 1, `${target}: concurrent clicks while downloading must be ignored`);
      pendingCb({ ok: true, filename: "Operating Systems - Unit 2.pdf" });
      assert.equal(ctx1.__uiTest.getState().isDownloading, false);
      assert.match(ctx1.__uiTest.getUi().statusEl.textContent, /Saved: Parul eLearning PDFs\/Operating Systems - Unit 2\.pdf/);
    }

    const ui1 = ctx1.__uiTest.getUi();
    assert.equal(ui1.hostButton.getAttribute("title"), "Download PDF: Operating Systems - Unit 2.pdf");
    ctx1.__uiTest.setPanelVisibility(true);
    assert.equal(ui1.hostButton.getAttribute("title"), "Parul eLearning PDF Download");
    ui1.sponsorPillBtn.listeners.click();
    assert.equal(ui1.sponsorTray.classList.contains("open"), true);
    assert.equal(ui1.sponsorPillBtn.getAttribute("aria-expanded"), "true");
    ctx1.__uiTest.setPanelVisibility(false);
    assert.equal(ui1.sponsorTray.classList.contains("open"), false, `${target}: closing panel must collapse sponsor tray`);
    assert.equal(ui1.sponsorPillBtn.getAttribute("aria-expanded"), "false");
    ctx1.__uiTest.setPanelVisibility(true);
    ctx1.__uiTest.handleScrollClose({ target: globalThis, composedPath: () => [] });

    if (target !== "safari") {

      const dom2 = makeMockDom();
      const fallbackFetches = [];
      const chromeFail = {
        runtime: {
          getManifest: () => ({ manifest_version: 3, background: {} }),
          lastError: { message: "Extension context invalidated." },
          sendMessage(_msg, cb) {
            cb(undefined);
          },
        },
      };
      const ctx2 = vm.createContext({
        chrome: chromeFail,
        location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/1/student", pathname: "/classrooms/1/student" },
        document: dom2.document,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        performance: { getEntriesByType: () => [] },
        MutationObserver: class { observe() {} },
        PerformanceObserver: class { observe() {} },
        URL: MockBlobUrl,
        URLSearchParams,
        Date,
        fetch: async (u, opts) => {
          fallbackFetches.push({ url: u, opts });
          return { ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 128 }) };
        },
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        console,
      });
      vm.runInContext(hooked, ctx2);
      ctx2.__uiTest.updateActivePdf("https://elearning.paruluniversity.ac.in/docs/SameOrigin.pdf");
      ctx2.__uiTest.downloadCurrentPdf();
      await new Promise(r => setTimeout(r, 20));
      assert.equal(fallbackFetches.length, 1);
      assert.equal(fallbackFetches[0].opts.credentials, "include");
      const anchorFallback = dom2.elements.find(el => el.tagName === "A" && el.clicked);
      assert.ok(anchorFallback, `${target}: lastError should trigger Blob anchor fallback`);
      assert.equal(anchorFallback.href, "blob:mock/doc");
      assert.equal(anchorFallback.target, undefined);
      assert.equal(ctx2.__uiTest.getState().isDownloading, false);
      assert.match(ctx2.__uiTest.getUi().statusEl.textContent, /Downloaded:/);
    } else {
      const domSafariManual = makeMockDom();
      const revokedManual = [];
      class MockSafariManualUrl extends URL {
        static createObjectURL() {
          return "blob:mock/manual";
        }
        static revokeObjectURL(u) {
          revokedManual.push(u);
        }
      }
      const ctxManual = vm.createContext({
        chrome: { runtime: { getManifest: () => ({ manifest_version: 3 }) } },
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
          userActivation: { isActive: false },
        },
        location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/1/student", pathname: "/classrooms/1/student" },
        document: domSafariManual.document,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        performance: { getEntriesByType: () => [] },
        MutationObserver: class { observe() {} },
        PerformanceObserver: class { observe() {} },
        URL: MockSafariManualUrl,
        URLSearchParams,
        Date,
        fetch: async () => ({ ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 128 }) }),
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        console,
      });
      vm.runInContext(hooked, ctxManual);
      ctxManual.__uiTest.updateActivePdf("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/Manual_Notes.pdf");
      ctxManual.__uiTest.downloadCurrentPdf();
      await new Promise(r => setTimeout(r, 20));
      const statusNode = ctxManual.__uiTest.getUi().statusEl;
      assert.equal(statusNode.textContent, "Download ready: ");
      const manualLink = domSafariManual.elements.find(el => el.tagName === "A" && el.textContent.startsWith("Save "));
      assert.ok(manualLink, "Safari expired userActivation must expose clickable manual Save link");
      assert.equal(manualLink.href, "blob:mock/manual");
      ctxManual.__uiTest.updateActivePdf("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/Next_Notes.pdf");
      assert.ok(revokedManual.includes("blob:mock/manual"), "Changing doc must revoke prior manual blob URL");
    }

    const domClv2 = makeMockDom();
    const clv2Root = domClv2.document.createElement("div");
    const clv2Viewer = domClv2.document.createElement("div");
    const viewerTitleEl = { textContent: "Unit 2 Slides" };
    const viewerKindEl = { textContent: "Slides" };
    const officeIfrEl = {
      tagName: "IFRAME",
      isConnected: true,
      hidden: false,
      offsetWidth: 400,
      offsetHeight: 300,
      attributes: { src: `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/2104459e-52a2-4c36-bdfd-bc1bed9ec606-unit-2-slides.pptx")}` },
      getAttribute(k) { return this.attributes[k] || null; },
    };
    const crumbEls = [
      { textContent: "Subjects" },
      { textContent: "303105202 Applied Physics" },
      { textContent: "Unit 2" },
    ];
    clv2Viewer.isConnected = true;
    clv2Viewer.offsetWidth = 800;
    clv2Viewer.offsetHeight = 600;
    clv2Viewer.querySelector = sel => {
      if (sel === ".clv2__viewer-title") return viewerTitleEl;
      if (sel === ".clv2__viewer-kind") return viewerKindEl;
      if (sel === ".clv2__viewer-body--doc, .clv2__viewer-body--link, .clv2__viewer-body--embed") return { isConnected: true, hidden: false, offsetWidth: 800, offsetHeight: 400, getAttribute: () => null };
      return null;
    };
    clv2Viewer.querySelectorAll = () => [officeIfrEl];
    clv2Root.querySelector = sel => {
      if (sel === ".clv2__viewer") return clv2Viewer;
      if (sel === ".clv2__viewer-title") return viewerTitleEl;
      return null;
    };
    clv2Root.querySelectorAll = sel => (sel === ".clv2__crumbs .clv2__crumb" ? crumbEls : []);
    domClv2.document.querySelector = sel => {
      if (sel === ".clv2") return clv2Root;
      if (sel === ".clv2__viewer-kind") return viewerKindEl;
      return null;
    };
    domClv2.document.querySelectorAll = () => [];
    const ctxClv2 = vm.createContext({
      chrome: chromeSuccess,
      location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/c7/student", pathname: "/classrooms/c7/student" },
      document: domClv2.document,
      window: { addEventListener: () => {}, removeEventListener: () => {} },
      performance: { now: () => 500, getEntriesByType: () => [], setResourceTimingBufferSize: () => {}, addEventListener: () => {} },
      MutationObserver: class { observe() {} },
      PerformanceObserver: class { observe() {} },
      URL: MockBlobUrl,
      URLSearchParams,
      Date,
      fetch: async () => ({ ok: true, headers: { get: () => "application/vnd.openxmlformats-officedocument.presentationml.presentation" }, blob: async () => ({ size: 64 }) }),
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      console,
    });
    vm.runInContext(hooked, ctxClv2);
    const clv2State = ctxClv2.__uiTest.getState().activePdf;
    assert.ok(clv2State, `${target}: .clv2 Office iframe PPTX must activate widget`);
    assert.equal(clv2State.ext, "pptx");
    assert.equal(clv2State.filename, "Applied Physics - Unit 2 Slides.pptx");
    assert.equal(ctxClv2.__uiTest.getUi().downloadBtn.textContent, "⬇ Download PPT");

    const domLink = makeMockDom();
    const linkRoot = domLink.document.createElement("div");
    const linkViewer = domLink.document.createElement("div");
    const linkBtn = {
      tagName: "A",
      isConnected: true,
      hidden: false,
      offsetWidth: 160,
      offsetHeight: 36,
      attributes: { href: "https://uploads.edorer.com/slides/9876543210-Guest_Lecture.ppt?token=t1" },
      getAttribute(k) { return this.attributes[k] || null; },
    };
    linkViewer.isConnected = true;
    linkViewer.offsetWidth = 800;
    linkViewer.offsetHeight = 600;
    const linkTitleEl = { textContent: "Guest Lecture" };
    linkViewer.querySelector = sel => {
      if (sel === ".clv2__viewer-title") return linkTitleEl;
      if (sel === ".clv2__viewer-kind") return { textContent: "Presentation" };
      if (sel === ".clv2__viewer-body--doc, .clv2__viewer-body--link, .clv2__viewer-body--embed") return { isConnected: true, hidden: false, offsetWidth: 800, offsetHeight: 400, getAttribute: () => null };
      return null;
    };
    linkViewer.querySelectorAll = () => [linkBtn];
    linkRoot.querySelector = sel => {
      if (sel === ".clv2__viewer") return linkViewer;
      if (sel === ".clv2__viewer-title") return linkTitleEl;
      return null;
    };
    linkRoot.querySelectorAll = () => [{ textContent: "Subjects" }, { textContent: "Computer Networks" }];
    domLink.document.querySelector = sel => (sel === ".clv2" ? linkRoot : null);
    domLink.document.querySelectorAll = () => [];
    const ctxLink = vm.createContext({
      chrome: chromeSuccess,
      location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/c8/student", pathname: "/classrooms/c8/student" },
      document: domLink.document,
      window: { addEventListener: () => {}, removeEventListener: () => {} },
      performance: { now: () => 500, getEntriesByType: () => [], setResourceTimingBufferSize: () => {}, addEventListener: () => {} },
      MutationObserver: class { observe() {} },
      PerformanceObserver: class { observe() {} },
      URL: MockBlobUrl,
      URLSearchParams,
      Date,
      fetch: async () => ({ ok: true, headers: { get: () => "application/vnd.ms-powerpoint" }, blob: async () => ({ size: 64 }) }),
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      console,
    });
    vm.runInContext(hooked, ctxLink);
    const linkState = ctxLink.__uiTest.getState().activePdf;
    assert.ok(linkState, `${target}: .clv2__viewer-body--link .ppt must activate widget`);
    assert.equal(linkState.ext, "ppt");
    assert.equal(linkState.filename, "Computer Networks - Guest Lecture.ppt");
    assert.equal(ctxLink.__uiTest.getUi().downloadBtn.textContent, "⬇ Download PPT");

    if (target !== "safari") {
      const domRace = makeMockDom();
      const swCbs = [];
      const ctxRace = vm.createContext({
        chrome: {
          runtime: {
            getManifest: () => ({ manifest_version: 3, background: {} }),
            lastError: null,
            sendMessage(_msg, cb) { swCbs.push(cb); },
          },
        },
        location: { origin: "https://elearning.paruluniversity.ac.in", href: "https://elearning.paruluniversity.ac.in/classrooms/1/student", pathname: "/classrooms/1/student" },
        document: domRace.document,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        performance: { getEntriesByType: () => [] },
        MutationObserver: class { observe() {} },
        PerformanceObserver: class { observe() {} },
        URL: MockBlobUrl,
        URLSearchParams,
        Date,
        fetch: async () => ({ ok: true, headers: { get: () => "application/pdf" }, blob: async () => ({ size: 128 }) }),
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        console,
      });
      vm.runInContext(hooked, ctxRace);
      ctxRace.__uiTest.updateActivePdf("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/Doc1.pdf");
      ctxRace.__uiTest.downloadCurrentPdf();
      assert.equal(ctxRace.__uiTest.getState().isDownloading, true);
      ctxRace.__uiTest.updateActivePdf("https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/Doc2.pdf");
      assert.equal(ctxRace.__uiTest.getState().isDownloading, false, `${target}: switching document directly must unlock download button`);
      assert.equal(ctxRace.__uiTest.getUi().statusEl.textContent, "");
      ctxRace.__uiTest.downloadCurrentPdf();
      assert.equal(swCbs.length, 2);
      swCbs[0]({ ok: true, filename: "Doc1.pdf" });
      assert.equal(ctxRace.__uiTest.getState().isDownloading, true, `${target}: stale callback #1 must not clear active download #2`);
      assert.equal(ctxRace.__uiTest.getUi().statusEl.textContent, "Starting download...");
      swCbs[1]({ ok: true, filename: "Doc2.pdf" });
      assert.equal(ctxRace.__uiTest.getState().isDownloading, false);
      assert.match(ctxRace.__uiTest.getUi().statusEl.textContent, /Doc2\.pdf/);
    }
  }
});
