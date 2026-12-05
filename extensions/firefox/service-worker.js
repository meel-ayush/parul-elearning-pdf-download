"use strict";

const PORTAL_ORIGIN = "https://elearning.paruluniversity.ac.in";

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
      for (const key of ["file", "pdf", "url", "src"]) {
        const val = urlObj.searchParams.get(key);
        if (val) return val;
      }
      if (urlObj.hash) {
        const qi = urlObj.hash.indexOf("?");
        const qs = qi !== -1 ? urlObj.hash.slice(qi) : urlObj.hash.slice(1);
        const hp = new URLSearchParams(qs);
        for (const key of ["file", "pdf", "url", "src"]) {
          const val = hp.get(key);
          if (val) return val;
        }
      }
      return "";
    };

    const fileParam = extractWrapper(url);
    if (fileParam) {
      try {
        const inner = new URL(fileParam, url.origin);
        if (inner.protocol === "https:" && isHostAllowed(inner.hostname)) {
          url = inner;
        }
      } catch {}
    }

    if (url.protocol !== "https:") return null;
    if (!isHostAllowed(url.hostname)) return null;
    if (url.port && url.port !== "443") return null;
    if (url.username || url.password) return null;

    let p = url.pathname.toLowerCase();
    let s = url.search.toLowerCase();
    try { p = decodeURIComponent(p); } catch {}
    try { s = decodeURIComponent(s); } catch {}
    if (!p.includes(".pdf") && !s.includes(".pdf") && !url.hostname.includes("digitaloceanspaces.com")) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function sanitizeFilename(text) {
  if (typeof text !== "string") return "Document.pdf";
  let cleaned = text
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
    .trim();
  cleaned = cleaned
    .replace(/\.pdf$/i, "")
    .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
    .trim();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    cleaned = cleaned + "_doc";
  }
  if (cleaned.length > 150) {
    cleaned = cleaned.slice(0, 146).replace(/^[._\-\s]+|[._\-\s]+$/g, "").trim();
  }
  return (cleaned || "Document") + ".pdf";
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
        finish(null, { id: targetId, ok: false, error: "Server returned an HTML page instead of a PDF." });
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
        sendResponse({ ok: false, error: "Unsupported or unverified PDF URL." });
        return;
      }

      if (!chrome.downloads || typeof chrome.downloads.download !== "function") {
        sendResponse({ ok: false, unsupported: true });
        return;
      }

      let chosenName = message.filename;
      if (!chosenName) {
        try {
          const dispMatch = validUrl.search.match(/filename[*]?=(?:UTF-8'')?["']?([^"';&]+)["']?/i);
          if (dispMatch && dispMatch[1]) {
            chosenName = decodeURIComponent(dispMatch[1]);
          } else {
            const rawEnd = decodeURIComponent(validUrl.pathname.split("/").pop() || "Document.pdf");
            chosenName = rawEnd.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[._\-\s]*/i, "");
          }
        } catch {
          chosenName = "Document.pdf";
        }
      }

      const finalName = sanitizeFilename(chosenName);
      const subfolderPath = `Parul eLearning PDFs/${finalName}`;
      const baseOptions = {
        url: validUrl.href,
        conflictAction: "uniquify",
        saveAs: false
      };
      if (typeof browser !== "undefined" && sender.tab && sender.tab.incognito === true) {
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

