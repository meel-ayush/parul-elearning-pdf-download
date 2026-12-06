"use strict";

const PORTAL_ORIGIN = "https://elearning.paruluniversity.ac.in";
const DOC_EXT_RE = /\.(pdf|pptx?)(?:$|[?#&/"';\s])/i;
const DOC_EXT_TRAILING_RE = /\.(pdf|pptx?)$/i;
const NON_DOC_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|cur|bmp|avif|heic|tiff?|mp4|webm|mov|m4v|ogg|ogv|mp3|wav|m4a|aac|flac|woff2?|ttf|otf|eot|css|m?js|json|map|html?|xml|txt|vtt|srt|wasm|bin|docx?|xlsx?|csv|rtf|odt)(?:$|[?#])/i;

function extractFilenameParamFromUrl(urlObj) {
  if (!urlObj || !urlObj.searchParams) return "";
  const byKey = new Map();
  for (const [k, v] of urlObj.searchParams) {
    const lowerKey = k.toLowerCase();
    if (!byKey.has(lowerKey) && v) byKey.set(lowerKey, v);
  }
  for (const key of ["response-content-disposition", "content-disposition", "filename", "filename*"]) {
    const val = byKey.get(key);
    if (!val) continue;
    if (key === "filename" || key === "filename*") {
      const cleaned = val.replace(/^UTF-8''/i, "").trim();
      try { return decodeURIComponent(cleaned); } catch { return cleaned; }
    }
    const m = val.match(/filename\s*\*?\s*=\s*(?:UTF-8'')?["']?([^"';]+)["']?/i);
    if (m && m[1]) {
      try { return decodeURIComponent(m[1].trim()); } catch { return m[1].trim(); }
    }
  }
  return "";
}

function getDocExtension(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  try {
    const u = new URL(s);
    const paramName = extractFilenameParamFromUrl(u);
    if (paramName) {
      const mParam = paramName.match(DOC_EXT_TRAILING_RE) || paramName.match(DOC_EXT_RE);
      if (mParam) return mParam[1].toLowerCase();
    }
  } catch {}
  try {
    const disp = s.match(/filename[*]?=(?:UTF-8'')?["']?([^"';&]+)["']?/i);
    if (disp && disp[1]) {
      const mDisp = decodeURIComponent(disp[1]).match(DOC_EXT_RE);
      if (mDisp) return mDisp[1].toLowerCase();
    }
  } catch {}
  try { s = decodeURIComponent(s); } catch {}
  const m = s.split(/[?#]/)[0].match(DOC_EXT_TRAILING_RE) || s.match(DOC_EXT_RE);
  return m ? m[1].toLowerCase() : "";
}

function isHostAllowed(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  const h = hostname.toLowerCase();
  return (
    h === "edorer-parul-elearning.sgp1.digitaloceanspaces.com" ||
    h.endsWith(".digitaloceanspaces.com") ||
    h === "elearning.paruluniversity.ac.in" ||
    h.endsWith(".paruluniversity.ac.in") ||
    h === "edorer.com" ||
    h.endsWith(".edorer.com")
  );
}

function isPortalSender(sender) {
  if (!sender) return false;
  if (sender.id !== chrome.runtime.id) return false;

  if (typeof sender.origin === "string" && sender.origin.length > 0) {
    return sender.origin === PORTAL_ORIGIN;
  }

  if (typeof sender.url === "string" && sender.url.length > 0) {
    try {
      const page = new URL(sender.url);
      return page.origin === PORTAL_ORIGIN && page.protocol === "https:";
    } catch {
      return false;
    }
  }

  if (sender.tab && typeof sender.tab.url === "string" && sender.tab.url.length > 0) {
    try {
      const page = new URL(sender.tab.url);
      return page.origin === PORTAL_ORIGIN && page.protocol === "https:";
    } catch {
      return false;
    }
  }

  return !!sender.tab;
}

function validatePdfUrl(raw) {
  if (typeof raw !== "string" || raw.length > 8192) {
    return null;
  }
  try {
    let url = new URL(raw.trim());

    const extractWrapper = urlObj => {
      for (const key of ["file", "pdf", "url", "src", "doc", "document", "path"]) {
        const val = urlObj.searchParams.get(key);
        if (val) return val;
      }
      if (urlObj.hash) {
        const qi = urlObj.hash.indexOf("?");
        const qs = qi !== -1 ? urlObj.hash.slice(qi) : urlObj.hash.slice(1);
        const hp = new URLSearchParams(qs);
        for (const key of ["file", "pdf", "url", "src", "doc", "document", "path"]) {
          const val = hp.get(key);
          if (val) return val;
        }
      }
      return "";
    };

    for (let hop = 0; hop < 2; hop++) {
      const fileParam = extractWrapper(url);
      if (!fileParam) break;
      try {
        const inner = new URL(fileParam, url.origin);
        if (inner.protocol === "https:") {
          url = inner;
          continue;
        }
      } catch {}
      break;
    }

    if (url.protocol !== "https:") return null;
    if (!isHostAllowed(url.hostname)) return null;
    if (url.port && url.port !== "443") return null;
    if (url.username || url.password) return null;

    let p = url.pathname.toLowerCase();
    let s = url.search.toLowerCase();
    try { p = decodeURIComponent(p); } catch {}
    try { s = decodeURIComponent(s); } catch {}
    const dispName = extractFilenameParamFromUrl(url);
    const hasDocExt =
      DOC_EXT_RE.test(p) ||
      DOC_EXT_RE.test(s) ||
      (!!dispName && (DOC_EXT_TRAILING_RE.test(dispName) || DOC_EXT_RE.test(dispName)));
    if (NON_DOC_EXT_RE.test(p)) {
      return null;
    }
    if (!hasDocExt && (NON_DOC_EXT_RE.test(s) || (dispName && NON_DOC_EXT_RE.test(dispName)))) {
      return null;
    }
    if (!hasDocExt && !url.hostname.includes("digitaloceanspaces.com")) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function sanitizeFilename(text, fallbackExt = "pdf") {
  const safeExt = /^(?:pdf|pptx?)$/i.test(fallbackExt) ? fallbackExt.toLowerCase() : "pdf";
  if (typeof text !== "string") return `Document.${safeExt}`;
  let cleaned = text
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
    .trim();
  const extMatch = cleaned.match(DOC_EXT_TRAILING_RE);
  const ext = extMatch ? extMatch[1].toLowerCase() : safeExt;
  cleaned = cleaned
    .replace(DOC_EXT_TRAILING_RE, "")
    .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
    .trim();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    cleaned = cleaned + "_doc";
  }
  const maxBaseLen = 150 - ext.length - 1;
  if (cleaned.length > maxBaseLen) {
    cleaned = cleaned.slice(0, maxBaseLen).replace(/^[._\-\s]+|[._\-\s]+$/g, "").trim();
  }
  return `${cleaned || "Document"}.${ext}`;
}

function triggerDownload(options) {
  return new Promise((resolve, reject) => {
    try {
      chrome.downloads.download(options, downloadId => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
        } else if (typeof downloadId !== "number") {
          reject(new Error("Chrome failed to create download item."));
        } else {
          resolve(downloadId);
        }
      });
    } catch (e) {
      reject(e);
    }
  });
}

function startAndWatchDownload(options, timeoutMs = 2500) {
  const onChanged = chrome.downloads && chrome.downloads.onChanged;
  if (!onChanged || typeof onChanged.addListener !== "function") {
    return triggerDownload(options).then(id => ({ id, ok: true }));
  }
  return new Promise((resolve, reject) => {
    let targetId = null;
    let settled = false;
    let timer = null;
    const buffered = [];
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        onChanged.removeListener(listener);
      } catch {}
      if (err) reject(err);
      else resolve(res);
    };
    const inspectDelta = delta => {
      if (!delta || delta.id !== targetId) return;
      if (delta.mime && String(delta.mime.current || "").toLowerCase().includes("text/html")) {
        try {
          if (typeof chrome.downloads.cancel === "function") {
            chrome.downloads.cancel(targetId);
          }
        } catch {}
        finish(null, { id: targetId, ok: false, error: "Server returned an HTML page instead of the requested file." });
        return;
      }
      if (delta.state && delta.state.current === "interrupted") {
        finish(null, {
          id: targetId,
          ok: false,
          error: (delta.error && delta.error.current) || "Download interrupted."
        });
        return;
      }
      if (
        (delta.state && delta.state.current === "complete") ||
        (delta.fileSize && Number(delta.fileSize.current) > 0) ||
        (delta.totalBytes && Number(delta.totalBytes.current) > 0) ||
        (delta.bytesReceived && Number(delta.bytesReceived.current) > 0)
      ) {
        finish(null, { id: targetId, ok: true });
      }
    };
    const listener = delta => {
      if (targetId === null) {
        buffered.push(delta);
        return;
      }
      inspectDelta(delta);
    };
    onChanged.addListener(listener);
    triggerDownload(options).then(
      id => {
        targetId = id;
        for (const d of buffered) inspectDelta(d);
        if (!settled) {
          timer = setTimeout(() => finish(null, { id: targetId, ok: true }), timeoutMs);
        }
      },
      err => finish(err)
    );
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || (message.type !== "DOWNLOAD_PARUL_PDF" && message.type !== "PPH_DOWNLOAD_PDF")) {
    return false;
  }

  (async () => {
    try {
      if (!isPortalSender(sender)) {
        sendResponse({ ok: false, error: "Unauthorized sender origin." });
        return;
      }

      const validUrl = validatePdfUrl(message.url);
      if (!validUrl) {
        sendResponse({ ok: false, error: "Unsupported or unverified document URL." });
        return;
      }

      if (!chrome.downloads || typeof chrome.downloads.download !== "function") {
        sendResponse({ ok: false, unsupported: true });
        return;
      }

      const urlExt = getDocExtension(validUrl.href) || "pdf";
      let chosenName = message.filename;
      if (!chosenName) {
        try {
          const dispName = extractFilenameParamFromUrl(validUrl);
          if (dispName) {
            chosenName = dispName;
          } else {
            const rawEnd = decodeURIComponent(validUrl.pathname.split("/").pop() || `Document.${urlExt}`);
            chosenName = rawEnd.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[._\-\s]*/i, "");
          }
        } catch {
          chosenName = `Document.${urlExt}`;
        }
      }

      const finalName = sanitizeFilename(chosenName, urlExt);
      const subfolderPath = `Parul eLearning PDFs/${finalName}`;
      const baseOptions = {
        url: validUrl.href,
        conflictAction: "uniquify",
        saveAs: false
      };
      const isFirefoxRuntime =
        typeof browser !== "undefined" &&
        ((browser.runtime && typeof browser.runtime.getBrowserInfo === "function") ||
          (typeof navigator !== "undefined" && /Firefox\//i.test(navigator.userAgent || "")));
      if (isFirefoxRuntime && sender.tab && sender.tab.incognito === true) {
        baseOptions.incognito = true;
      }

      let verdict = null;
      let startError = null;
      try {
        verdict = await startAndWatchDownload({ ...baseOptions, filename: subfolderPath });
      } catch (subfolderErr) {
        try {
          verdict = await startAndWatchDownload({ ...baseOptions, filename: finalName });
        } catch (fallbackErr) {
          startError = fallbackErr && fallbackErr.message
            ? fallbackErr.message
            : (subfolderErr && subfolderErr.message ? subfolderErr.message : "Download failed.");
        }
      }

      if (startError || !verdict || typeof verdict.id !== "number") {
        sendResponse({ ok: false, error: startError || "Download failed." });
        return;
      }

      if (!verdict.ok) {
        sendResponse({ ok: false, error: verdict.error || "Download interrupted." });
        return;
      }

      sendResponse({ ok: true, downloadId: verdict.id, filename: finalName });
    } catch (unexpected) {
      sendResponse({
        ok: false,
        error: unexpected && unexpected.message ? unexpected.message : "Unexpected internal error."
      });
    }
  })();

  return true;
});

