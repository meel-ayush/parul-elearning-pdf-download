import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { TARGETS as ALL_TARGETS } from "../../scripts/config.mjs";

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
    },
    ...(overrides.chrome || {}),
  };

  if (overrides.noDownloads) {
    delete chromeMock.downloads;
  }

  const context = vm.createContext({
    chrome: chromeMock,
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
    `globalThis.__testExports = { isHostAllowed, resolvePdfCandidate, isSupportedPdf, cleanBaseSlug, computeCleanFilename };\n  if (document.readyState === "loading")`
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

test("all three extensions keep release metadata and icon parity", () => {
  const manifests = ALL_TARGETS.map(t =>
    JSON.parse(fs.readFileSync(path.join(ROOT, "extensions", t, "manifest.json"), "utf8"))
  );
  assert.equal(new Set(manifests.map(m => m.version)).size, 1);
  assert.equal(new Set(manifests.map(m => m.name)).size, 1);
  assert.equal(new Set(manifests.map(m => m.description)).size, 1);
  assert.equal(new Set(manifests.map(m => m.homepage_url)).size, 1);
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
    assert.ok(content.resolvePdfCandidate("https://elearning.paruluniversity.ac.in/files/Unit%201%2Epdf?token=1"));
    assert.equal(content.resolvePdfCandidate("http://edorer-parul-elearning.sgp1.digitaloceanspaces.com/a.pdf"), null);
    assert.equal(content.resolvePdfCandidate("javascript:alert(1)"), null);
    assert.equal(content.resolvePdfCandidate(""), null);
  }

  const parsedSigned = validatePdfUrl(signed);
  assert.ok(parsedSigned);
  assert.equal(parsedSigned.href, signed);

  for (const param of ["file", "pdf", "url", "src"]) {
    const wrapped = `https://elearning.paruluniversity.ac.in/viewer.html?${param}=${encodeURIComponent(signed)}`;
    assert.equal(validatePdfUrl(wrapped)?.href, signed);
  }

  const relWrapped = "https://elearning.paruluniversity.ac.in/viewer?file=%2Fdocs%2Fnotes.pdf";
  assert.equal(validatePdfUrl(relWrapped)?.href, "https://elearning.paruluniversity.ac.in/docs/notes.pdf");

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
  }

  assert.equal(sanitizeFilename("   "), "Document.pdf");
  assert.equal(sanitizeFilename("...---___"), "Document.pdf");
  assert.equal(sanitizeFilename(null), "Document.pdf");

  const longName = "A".repeat(200) + ".pdf";
  const sanitizedLong = sanitizeFilename(longName);
  assert.ok(sanitizedLong.endsWith(".pdf"));
  assert.ok(sanitizedLong.length <= 150);

  for (const target of ALL_TARGETS) {
    const content = loadContentHelpers(target);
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
  }
});

test("mobile bookmarklets validate hosts and resolve nested PDF URLs", () => {
  for (const { file, id } of [
    { file: "docs/android.html", id: "codePreview" },
    { file: "docs/ios.html", id: "safariCode" },
    { file: "docs/ios.html", id: "chromeCode" },
  ]) {
    const html = fs.readFileSync(path.join(ROOT, file), "utf8");
    const m = html.match(new RegExp(`id="${id}"[^>]*>(javascript:[\\s\\S]*?)<\\/div>`));
    assert.ok(m, `Missing bookmarklet #${id}`);
    const body = m[1].slice("javascript:".length);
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
