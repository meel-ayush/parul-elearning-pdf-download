(() => {
  "use strict";

  const PORTAL_ORIGIN = "https://elearning.paruluniversity.ac.in";
  if (location.origin !== PORTAL_ORIGIN) return;
  if (document.getElementById("parul-pdf-helper-root")) return;

  const DOC_EXT_RE = /\.(pdf|pptx?)(?:$|[?#&/"';\s])/i;
  const DOC_EXT_TRAILING_RE = /\.(pdf|pptx?)$/i;
  const NON_DOC_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|cur|bmp|avif|heic|tiff?|mp4|webm|mov|m4v|ogg|ogv|mp3|wav|m4a|aac|flac|woff2?|ttf|otf|eot|css|m?js|json|map|html?|xml|txt|vtt|srt|wasm|bin|docx?|xlsx?|csv|rtf|odt)(?:$|[?#])/i;
  const EXT_LABELS = {
    pdf: "PDF",
    ppt: "PPT",
    pptx: "PPT"
  };

  let activePdf = null;
  let panelOpen = false;
  let debounceTimer = null;
  let latestObservedPdfUrl = null;
  let isDownloading = false;
  let activeDownloadSeq = 0;
  let resourceBufferCap = 2000;
  let resourceCapApplied = false;
  let lastIngestedPerfCount = 0;
  let lastIngestedEntryName = "";
  let lastIngestedEntryStart = -1;
  const seenDocResources = [];
  const titleToDocUrl = new Map();
  let lastViewerKey = "";
  let prevActivePdfStartTime = -1;
  let lastIdleOrNonPdfTime = -1;
  let transitionBaselineTime = -1;
  let activeManualBlobUrl = null;

  let rootNode = null;
  let hostButton = null;
  let btnIcon = null;
  let btnText = null;
  let panel = null;
  let docTitleEl = null;
  let docSubEl = null;
  let downloadBtn = null;
  let openBtn = null;
  let statusEl = null;
  let docCardEl = null;
  let emptyCardEl = null;
  let sponsorPillBtn = null;
  let sponsorTray = null;

  const SVG_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    }
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  function isBackControlEl(el) {
    if (!el) return false;
    const txt = (el.textContent || "").trim().toLowerCase().replace(/\s+/g, " ");
    const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
    const title = (el.getAttribute("title") || "").trim().toLowerCase();
    const hasIcon = el.querySelector && el.querySelector("[class*='arrow-left' i], [class*='arrow_back' i], [class*='chevron-left' i]");
    const matchesBackText = /^(?:←\s*)?back(?:\s+to\b.*)?$/.test(txt);
    const matchesBackAttr = /\bback\b/.test(aria) || /\bback\b/.test(title);
    return matchesBackText || matchesBackAttr || !!hasIcon;
  }

  function findPortalBackBtn() {
    if (typeof document.querySelectorAll !== "function") return null;
    const primary = document.querySelectorAll("button[aria-label*='back' i], a[aria-label*='back' i], button.btn-back, button.back-btn, .back-button");
    for (const el of primary) {
      const cls = typeof el.className === "string" ? el.className : "";
      if ((isBackControlEl(el) || /\b(?:btn-back|back-btn|back-button)\b/i.test(cls)) && isElementVisible(el)) {
        return el;
      }
    }

    const candidates = document.querySelectorAll("header button, header a, nav button, nav a, .toolbar button, .top-bar button, .header button, button, a, [role='button']");
    for (const el of candidates) {
      if (isBackControlEl(el) && isElementVisible(el)) {
        return el;
      }
    }
    return null;
  }

  function getClv2ViewerState() {
    if (typeof document.querySelector !== "function") return null;
    const clv2 = document.querySelector(".clv2");
    if (!clv2) return null;
    const viewer = clv2.querySelector(".clv2__viewer");
    const nowTime =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : 0;
    if (!viewer || !isElementVisible(viewer)) {
      if (lastViewerKey !== "") {
        lastIdleOrNonPdfTime = Math.max(lastIdleOrNonPdfTime, nowTime);
        lastViewerKey = "";
      }
      return { inClv2: true, active: false, mode: "none", viewer: null, stateKey: "", kindText: "" };
    }
    const titleEl = viewer.querySelector(".clv2__viewer-title");
    const kindEl = viewer.querySelector(".clv2__viewer-kind");
    const countEl = viewer.querySelector(".clv2__viewer-count");
    const titleText = (titleEl && titleEl.textContent ? titleEl.textContent : "").trim().replace(/\s+/g, " ");
    const kindText = (kindEl && kindEl.textContent ? kindEl.textContent : "").trim().replace(/\s+/g, " ");
    const countText = (countEl && countEl.textContent ? countEl.textContent : "").trim().replace(/\s+/g, " ");
    const crumbs = typeof clv2.querySelectorAll === "function"
      ? Array.from(clv2.querySelectorAll(".clv2__crumbs .clv2__crumb"))
          .map(c => (c.textContent || "").trim().replace(/\s+/g, " "))
          .filter(t => t && !/^subjects$/i.test(t))
      : [];
    const titleKey = [crumbs[0] || "", crumbs[1] || "", titleText].filter(Boolean).join("|").toLowerCase();
    const stateKey = `${titleKey}|${kindText}|${countText}`.toLowerCase();
    if (stateKey !== lastViewerKey) {
      if (lastViewerKey !== "" || lastIdleOrNonPdfTime >= 0) {
        transitionBaselineTime = Math.max(prevActivePdfStartTime, lastIdleOrNonPdfTime);
      }
      lastViewerKey = stateKey;
    }
    const bodyDoc = viewer.querySelector(".clv2__viewer-body--doc, .clv2__viewer-body--link, .clv2__viewer-body--embed");
    if (bodyDoc && isElementVisible(bodyDoc)) {
      return { inClv2: true, active: true, mode: "dom", viewer, stateKey, kindText };
    }
    const bodyPdf = viewer.querySelector(".clv2__viewer-body--pdf");
    if (bodyPdf && isElementVisible(bodyPdf)) {
      return { inClv2: true, active: true, mode: "pdf", viewer, stateKey, kindText };
    }
    const bodyNonDoc = viewer.querySelector(".clv2__viewer-body--text, .clv2__viewer-body--img, .clv2__viewer-body--video");
    if (bodyNonDoc && isElementVisible(bodyNonDoc)) {
      lastIdleOrNonPdfTime = Math.max(lastIdleOrNonPdfTime, nowTime);
      return { inClv2: true, active: false, mode: "non-doc", viewer, stateKey, kindText };
    }
    return { inClv2: true, active: true, mode: "dom", viewer, stateKey, kindText };
  }

  function isViewerActive() {
    const clv2State = getClv2ViewerState();
    if (clv2State) {
      return clv2State.active;
    }

    const path = location.pathname.toLowerCase();
    if (
      path === "/" ||
      path === "/classrooms" ||
      path === "/classrooms/" ||
      path === "/dashboard" ||
      path === "/dashboard/" ||
      path === "/analytics" ||
      path === "/grades" ||
      path === "/profile" ||
      path === "/settings"
    ) {
      return false;
    }

    const frame = document.querySelector(
      "iframe[src*='.pdf' i], iframe[src*='.ppt' i], iframe[src*='officeapps' i], iframe[src*='file=' i], iframe[src*='viewer' i], embed[src*='.pdf' i], embed[src*='.ppt' i], object[data*='.pdf' i], object[data*='.ppt' i], object[type='application/pdf'], iframe[src*='digitaloceanspaces' i]"
    );
    if (frame && isElementVisible(frame)) return true;

    const ngViewer = document.querySelector("ngx-extended-pdf-viewer, pdf-viewer, [class*='pdf-viewer'], [id*='pdf-viewer'], [class*='document-viewer']");
    if (ngViewer && isElementVisible(ngViewer)) return true;

    const canvases = document.querySelectorAll("canvas");
    let hasVisibleCanvas = false;
    for (const c of canvases) {
      if (isElementVisible(c)) {
        hasVisibleCanvas = true;
        break;
      }
    }

    const backBtn = findPortalBackBtn();

    if (hasVisibleCanvas && backBtn) return true;

    if (backBtn) {
      const headerContainer = backBtn.closest("header, nav, [class*='header' i], [class*='toolbar' i], [class*='topbar' i], [class*='navbar' i]") ||
        (backBtn.parentElement && backBtn.parentElement.parentElement) ||
        backBtn.parentElement;
      if (headerContainer) {
        const nearby = headerContainer.querySelectorAll("span, div, badge, [class*='badge'], [class*='tag']");
        for (const b of nearby) {
          const t = (b.textContent || "").trim().toLowerCase();
          if ((t === "pdf" || t === "ppt" || t === "pptx" || t === "slides") && isElementVisible(b)) return true;
        }
      }
    }

    return false;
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

  function isAllowedPdfUrlObj(urlObj) {
    if (!urlObj || urlObj.protocol !== "https:") return false;
    if (!isHostAllowed(urlObj.hostname)) return false;
    if (urlObj.port && urlObj.port !== "443") return false;
    if (urlObj.username || urlObj.password) return false;
    let p = urlObj.pathname.toLowerCase();
    let s = urlObj.search.toLowerCase();
    try { p = decodeURIComponent(p); } catch {}
    try { s = decodeURIComponent(s); } catch {}
    const dispName = extractFilenameParamFromUrl(urlObj);
    const hasDocExt =
      DOC_EXT_RE.test(p) ||
      DOC_EXT_RE.test(s) ||
      (!!dispName && (DOC_EXT_TRAILING_RE.test(dispName) || DOC_EXT_RE.test(dispName)));
    if (NON_DOC_EXT_RE.test(p)) return false;
    if (!hasDocExt && (NON_DOC_EXT_RE.test(s) || (dispName && NON_DOC_EXT_RE.test(dispName)))) return false;
    return hasDocExt || urlObj.hostname.includes("digitaloceanspaces.com");
  }

  function extractWrapperParam(urlObj) {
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
  }

  function resolvePdfCandidate(raw) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 8192) return null;
    try {
      let current = new URL(raw.trim(), location.href);
      if (current.protocol !== "https:") return null;

      for (let hop = 0; hop < 2; hop++) {
        const fileParam = extractWrapperParam(current);
        if (!fileParam) break;
        try {
          const innerUrl = new URL(fileParam, current.origin);
          if (innerUrl.protocol === "https:") {
            current = innerUrl;
            continue;
          }
        } catch {}
        break;
      }

      if (isAllowedPdfUrlObj(current)) {
        return current.href;
      }
      return null;
    } catch {
      return null;
    }
  }

  function isSupportedPdf(raw) {
    return !!resolvePdfCandidate(raw);
  }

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

  function getDocExtension(rawUrl, viewerKind = "") {
    if (typeof rawUrl === "string" && rawUrl) {
      let decoded = rawUrl.trim();
      try {
        const parsed = new URL(decoded);
        const paramName = extractFilenameParamFromUrl(parsed);
        if (paramName) {
          const pMatch = paramName.match(DOC_EXT_TRAILING_RE) || paramName.match(DOC_EXT_RE);
          if (pMatch) return pMatch[1].toLowerCase();
        }
      } catch {}
      try {
        const disp = decoded.match(/filename[*]?=(?:UTF-8'')?["']?([^"';&]+)["']?/i);
        if (disp && disp[1]) {
          const dispExt = decodeURIComponent(disp[1]).match(DOC_EXT_RE);
          if (dispExt) return dispExt[1].toLowerCase();
        }
      } catch {}
      try { decoded = decodeURIComponent(decoded); } catch {}
      const pathPart = decoded.split(/[?#]/)[0];
      const match = pathPart.match(DOC_EXT_TRAILING_RE) || decoded.match(DOC_EXT_RE);
      if (match) return match[1].toLowerCase();
    }
    if (viewerKind) {
      if (/\b(?:slides|presentation|ppt)\b/i.test(viewerKind)) return "pptx";
    }
    return "pdf";
  }

  function getDocLabel(ext) {
    return EXT_LABELS[String(ext || "pdf").toLowerCase()] || "PDF";
  }

  function cleanBaseSlug(rawSlug) {
    let name = rawSlug.replace(DOC_EXT_TRAILING_RE, "");
    name = name.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[._\-\s]*/i, "");
    name = name.replace(/^[0-9a-f]{24,64}[._\-\s]*/i, "");
    name = name.replace(/^[0-9]{10,13}[._\-\s]*/g, "");
    name = name.replace(/[._\-\s]+[0-9a-f]{8,}$/i, "");
    name = name.replace(/^[._\-\s]+|[._\-\s]+$/g, "");
    name = name.replace(/_/g, " ").replace(/\s+/g, " ").trim();
    return name || "Document";
  }

  function cleanCourseName(raw) {
    return String(raw || "")
      .replace(/^(?:[A-Za-z]*\d+[A-Za-z0-9_.\-()\[\]]*|[A-Z]{2,8}-?\d+)[.\s\-:–—]+/, "")
      .replace(/\s+\(?\d{1,3}\)?$/, "")
      .replace(/_/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function extractPageContext() {
    let subject = "";
    let topic = "";

    const clv2 = typeof document.querySelector === "function" ? document.querySelector(".clv2") : null;
    if (clv2) {
      const crumbEls = typeof clv2.querySelectorAll === "function"
        ? Array.from(clv2.querySelectorAll(".clv2__crumbs .clv2__crumb"))
        : [];
      const crumbTexts = crumbEls
        .map(el => (el.textContent || "").trim().replace(/\s+/g, " "))
        .filter(t => t && !/^subjects$/i.test(t) && t.length < 100);
      if (crumbTexts.length >= 1) {
        subject = cleanCourseName(crumbTexts[0]);
      }
      const viewerTitleEl = clv2.querySelector(".clv2__viewer-title");
      const viewerTitle = (viewerTitleEl && viewerTitleEl.textContent ? viewerTitleEl.textContent : "")
        .trim()
        .replace(/_/g, " ")
        .replace(/\s+/g, " ");
      if (viewerTitle) {
        topic = viewerTitle;
      } else if (crumbTexts.length >= 2) {
        topic = crumbTexts[1].replace(/_/g, " ").trim();
      }
      if (!subject) {
        const barName = document.querySelector(".cstu-page__name");
        if (barName && barName.textContent) {
          subject = cleanCourseName(barName.textContent);
        }
      }
      if (subject || topic) {
        return { subject, topic };
      }
    }

    const backBtn = findPortalBackBtn();
    if (backBtn) {
      const headerContainer = backBtn.closest("header, nav, [class*='header' i], [class*='toolbar' i], [class*='topbar' i], [class*='navbar' i]") ||
        (backBtn.parentElement && backBtn.parentElement.parentElement) ||
        backBtn.parentElement;
      if (headerContainer) {
        const texts = Array.from(headerContainer.querySelectorAll("h1, h2, h3, h4, span, div, strong"))
          .map(el => (el.textContent || "").trim().replace(/\s+/g, " "))
          .filter(
            t =>
              t &&
              !/^(?:←\s*)?back$/i.test(t) &&
              !/^(?:pdf|slides|document|file\s*·\s*download|download|print|‹\s*prev|next\s*›|\d+\s*\/\s*\d+)$/i.test(t) &&
              t.length < 100
          );
        if (texts.length > 0) {
          topic = texts[0].replace(/_/g, " ").trim();
        }
      }
    }

    const bcContainer = document.querySelector("[class*='breadcrumb'], nav[aria-label*='breadcrumb' i], ol.breadcrumb, ul.breadcrumb");
    if (bcContainer) {
      const fullText = (bcContainer.textContent || "").trim();
      if (fullText.includes("Subjects >") || fullText.includes(" > ")) {
        const parts = fullText.split(">").map(s => s.trim());
        if (parts.length >= 2) {
          subject = cleanCourseName(parts[1]);
        }
        if (parts.length >= 3 && !topic) {
          topic = parts[2].replace(/_/g, " ").trim();
        }
      } else {
        const items = Array.from(bcContainer.querySelectorAll("li, a, span, button"))
          .map(el => (el.textContent || "").trim().replace(/\s+/g, " "))
          .filter(t => t && t.length > 2 && t.length < 80 && !t.toLowerCase().includes("home") && !t.toLowerCase().includes("dashboard") && !/^subjects$/i.test(t));
        if (items.length >= 1) {
          subject = cleanCourseName(items[0]);
        }
        if (items.length >= 2 && !topic) {
          topic = items[1].replace(/_/g, " ").trim();
        }
      }
    }

    if (!subject) {
      const breadcrumbs = document.querySelectorAll("[class*='breadcrumb'] *, nav *, header *, h1, h2, h3, a, span");
      for (const el of breadcrumbs) {
        const text = (el.textContent || "").trim();
        if (text.includes("Subjects >") || text.includes(" > ")) {
          const parts = text.split(">").map(s => s.trim());
          if (parts.length >= 2) {
            subject = cleanCourseName(parts[1]);
          }
          if (parts.length >= 3 && !topic) {
            topic = parts[2].replace(/_/g, " ").trim();
          }
          if (subject) break;
        }
      }
    }

    if (!subject) {
      const headings = document.querySelectorAll("h1, h2, h3, h4, strong");
      for (const h of headings) {
        const t = (h.textContent || "").trim().replace(/\s+/g, " ");
        if (t.length > 3 && t.length < 80 && !t.toLowerCase().includes("student preview") && !t.toLowerCase().includes("pinned") && !t.toLowerCase().includes("my classrooms")) {
          subject = t.replace(/_/g, " ").trim();
          break;
        }
      }
    }

    return { subject, topic };
  }

  function computeCleanFilename(subject, topic, cleanSlug, ext = "pdf") {
    const safeExt = /^(?:pdf|pptx?)$/i.test(ext) ? ext.toLowerCase() : "pdf";
    const parts = [];
    if (subject && subject !== "Course Document") parts.push(subject);
    if (topic && topic.toLowerCase() !== (subject || "").toLowerCase()) parts.push(topic);
    if (!parts.length && cleanSlug) parts.push(cleanSlug);
    let combined = parts.join(" - ")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
      .trim();
    combined = combined
      .replace(DOC_EXT_TRAILING_RE, "")
      .replace(/^[._\-\s]+|[._\-\s]+$/g, "")
      .trim();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(combined)) {
      combined = combined + "_doc";
    }
    const maxBaseLen = 150 - safeExt.length - 1;
    if (combined.length > maxBaseLen) {
      combined = combined.slice(0, maxBaseLen).replace(/^[._\-\s]+|[._\-\s]+$/g, "").trim();
    }
    const base = combined || cleanSlug || "Document";
    return `${base}.${safeExt}`;
  }

  function revokeManualBlobUrl() {
    if (activeManualBlobUrl) {
      try { URL.revokeObjectURL(activeManualBlobUrl); } catch {}
      activeManualBlobUrl = null;
    }
  }

  function setStatus(msg) {
    if (!statusEl) return;
    revokeManualBlobUrl();
    if (!msg) {
      statusEl.textContent = "";
      statusEl.style.display = "none";
    } else {
      statusEl.textContent = msg;
      statusEl.style.display = "block";
    }
  }

  function resetDownloadState(seq) {
    if (seq !== undefined && seq !== activeDownloadSeq) return;
    isDownloading = false;
    if (downloadBtn) {
      downloadBtn.disabled = false;
      const label = activePdf ? getDocLabel(activePdf.ext) : "PDF";
      downloadBtn.textContent = `⬇ Download ${label}`;
    }
  }

  async function triggerBlobDownload(url, filename) {
    if (!url || typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return { ok: false, error: "In-page download is unavailable in this browser." };
    }
    let timer = null;
    let timedOutPhase = "";
    try {
      const parsed = new URL(url);
      const creds = parsed.origin === location.origin ? "include" : "omit";
      const fetchOpts = { credentials: creds };
      let controller = null;
      if (typeof AbortController === "function") {
        controller = new AbortController();
        fetchOpts.signal = controller.signal;
        timer = setTimeout(() => {
          timedOutPhase = "headers";
          try { controller.abort(); } catch {}
        }, 15000);
      }
      const response = await fetch(url, fetchOpts);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!response || !response.ok) {
        return { ok: false, error: response ? `Server returned HTTP ${response.status}.` : "Network error." };
      }
      const contentType = response.headers && typeof response.headers.get === "function"
        ? String(response.headers.get("content-type") || "").toLowerCase()
        : "";
      if (contentType.includes("text/html")) {
        return { ok: false, error: "Server returned an HTML page instead of the requested document." };
      }
      if (controller) {
        timer = setTimeout(() => {
          timedOutPhase = "body";
          try { controller.abort(); } catch {}
        }, 120000);
      }
      const blob = await response.blob();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!blob || blob.size === 0) {
        return { ok: false, error: "Downloaded file was empty." };
      }
      const blobUrl = URL.createObjectURL(blob);
      const isPureSafari =
        typeof navigator !== "undefined" &&
        /Safari/i.test(navigator.userAgent || "") &&
        !/Chrome|Chromium|Edg|OPR|CriOS|FxiOS|Firefox/i.test(navigator.userAgent || "");
      const activationExpired =
        isPureSafari &&
        typeof navigator.userActivation === "object" &&
        navigator.userActivation !== null &&
        navigator.userActivation.isActive === false;
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename || "Document.pdf";
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => {
        try { a.remove(); } catch {}
      }, 300);
      if (activationExpired) {
        setTimeout(() => {
          if (activeManualBlobUrl === blobUrl) {
            try { URL.revokeObjectURL(blobUrl); } catch {}
            activeManualBlobUrl = null;
          }
        }, 300000);
        return { ok: true, filename: filename || "Document.pdf", manualBlobUrl: blobUrl };
      }
      setTimeout(() => {
        try { URL.revokeObjectURL(blobUrl); } catch {}
      }, 30000);
      return { ok: true, filename: filename || "Document.pdf" };
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === "AbortError") {
        return {
          ok: false,
          error: timedOutPhase === "body" ? "Download timed out while receiving file." : "Download timed out after 15s.",
        };
      }
      return { ok: false, error: err && err.message ? err.message : "Failed to fetch file." };
    }
  }

  function ensureResourceTimingHeadroom() {
    try {
      if (typeof performance === "undefined" || typeof performance.setResourceTimingBufferSize !== "function") return;
      const len = typeof performance.getEntriesByType === "function" ? performance.getEntriesByType("resource").length : 0;
      if (!resourceCapApplied || len >= resourceBufferCap - 250) {
        if (len >= resourceBufferCap - 250) {
          resourceBufferCap = Math.max(resourceBufferCap + 2000, len + 2000);
        }
        performance.setResourceTimingBufferSize(resourceBufferCap);
        resourceCapApplied = true;
      }
    } catch {}
  }

  function recordSeenDocResource(rawUrl, startTime) {
    const resolved = resolvePdfCandidate(rawUrl);
    if (!resolved) return null;
    const t = typeof startTime === "number" && Number.isFinite(startTime) ? startTime : 0;
    const idx = seenDocResources.findIndex(item => item.url === resolved);
    if (idx !== -1) {
      if (t >= seenDocResources[idx].startTime) {
        seenDocResources.splice(idx, 1);
        seenDocResources.push({ url: resolved, startTime: t });
      }
    } else {
      seenDocResources.push({ url: resolved, startTime: t });
      if (seenDocResources.length > 200) {
        seenDocResources.shift();
      }
    }
    return resolved;
  }

  function ingestPerfEntries() {
    ensureResourceTimingHeadroom();
    try {
      if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return;
      const entries = performance.getEntriesByType("resource");
      const canResume =
        lastIngestedPerfCount > 0 &&
        entries.length >= lastIngestedPerfCount &&
        entries[lastIngestedPerfCount - 1] &&
        entries[lastIngestedPerfCount - 1].name === lastIngestedEntryName &&
        entries[lastIngestedPerfCount - 1].startTime === lastIngestedEntryStart;
      const startIdx = canResume ? lastIngestedPerfCount : 0;
      for (let i = startIdx; i < entries.length; i++) {
        const entry = entries[i];
        const lower = String(entry && entry.name ? entry.name : "").toLowerCase();
        if (
          DOC_EXT_RE.test(lower) ||
          lower.includes("file=") ||
          lower.includes("src=") ||
          lower.includes("digitaloceanspaces")
        ) {
          recordSeenDocResource(entry.name, entry.startTime);
        }
      }
      if (entries.length >= 8000 && typeof performance.clearResourceTimings === "function") {
        performance.clearResourceTimings();
        lastIngestedPerfCount = 0;
        lastIngestedEntryName = "";
        lastIngestedEntryStart = -1;
      } else {
        lastIngestedPerfCount = entries.length;
        const tail = entries.length > 0 ? entries[entries.length - 1] : null;
        lastIngestedEntryName = tail && tail.name ? String(tail.name) : "";
        lastIngestedEntryStart = tail && typeof tail.startTime === "number" ? tail.startTime : -1;
      }
    } catch {}
  }

  function clearActiveDocument() {
    if (activePdf !== null) {
      activeDownloadSeq++;
      activePdf = null;
      latestObservedPdfUrl = null;
      resetDownloadState();
      if (panelOpen) {
        setPanelVisibility(false);
      }
      setStatus("");
      render();
    }
  }

  function updateActivePdf(rawUrl, kindHint = "") {
    const directUrl = resolvePdfCandidate(rawUrl);
    if (!directUrl) return false;

    const clv2KindEl = !kindHint && typeof document.querySelector === "function"
      ? document.querySelector(".clv2__viewer-kind")
      : null;
    const effectiveKind = kindHint || (clv2KindEl && clv2KindEl.textContent ? clv2KindEl.textContent.trim() : "");
    const ext = getDocExtension(directUrl, effectiveKind);
    let rawSlug = `Document.${ext}`;
    try {
      const urlObj = new URL(directUrl);
      const dispName = extractFilenameParamFromUrl(urlObj);
      if (dispName) {
        rawSlug = dispName;
      } else {
        const dispMatch = urlObj.search.match(/filename[*]?=(?:UTF-8'')?["']?([^"';&]+)["']?/i);
        if (dispMatch && dispMatch[1]) {
          rawSlug = decodeURIComponent(dispMatch[1]);
        } else {
          const rawEnd = decodeURIComponent(urlObj.pathname.split("/").pop() || `Document.${ext}`);
          rawSlug = rawEnd.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[._\-\s]*/i, "");
        }
      }
    } catch {}

    const cleanSlug = cleanBaseSlug(rawSlug);
    const { subject, topic } = extractPageContext();
    const downloadFilename = computeCleanFilename(subject, topic, cleanSlug, ext);

    if (
      activePdf &&
      activePdf.url === directUrl &&
      activePdf.filename === downloadFilename &&
      activePdf.ext === ext
    ) {
      return false;
    }

    if (activePdf && activePdf.url !== directUrl) {
      activeDownloadSeq++;
      resetDownloadState();
      setStatus("");
    }

    activePdf = {
      url: directUrl,
      ext: ext,
      rawSlug: rawSlug,
      cleanSlug: cleanSlug,
      subject: subject || "Course Document",
      topic: topic || "",
      filename: downloadFilename,
      updatedAt: Date.now()
    };

    render();
    return true;
  }

  function extractCandidateFromEl(el) {
    const src =
      el.getAttribute("src") ||
      el.getAttribute("data") ||
      el.getAttribute("href") ||
      el.getAttribute("data-pdf-url") ||
      el.getAttribute("data-file") ||
      el.getAttribute("data-url");
    return resolvePdfCandidate(src);
  }

  function findDomCandidateInRoot(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return null;
    const domDocs = Array.from(
      rootEl.querySelectorAll(
        "iframe[src*='file=' i], iframe[src*='src=' i], iframe[src*='viewer' i], iframe, embed, object, a.clv2__viewer-link-btn[href], a[download][href], [data-pdf-url], [data-file], [data-url], a[href*='.pdf' i], a[href*='.ppt' i], a[href*='file=' i]"
      )
    );
    const ordered = [
      ...domDocs.filter(el => isElementVisible(el)),
      ...domDocs.filter(el => !isElementVisible(el)),
    ];
    for (const el of ordered) {
      const resolved = extractCandidateFromEl(el);
      if (resolved) return resolved;
      if (el.tagName === "IFRAME") {
        try {
          const innerDoc = el.contentDocument;
          if (innerDoc) {
            const innerEls = innerDoc.querySelectorAll("embed, object, iframe, a[href*='.pdf' i], a[href*='.ppt' i]");
            for (const sub of innerEls) {
              const innerResolved = extractCandidateFromEl(sub);
              if (innerResolved) return innerResolved;
            }
          }
          if (el.contentWindow && el.contentWindow.performance) {
            const subPerf = el.contentWindow.performance.getEntriesByType("resource");
            for (let i = subPerf.length - 1; i >= 0; i--) {
              const resolvedSub = resolvePdfCandidate(subPerf[i].name);
              if (resolvedSub) return resolvedSub;
            }
          }
        } catch {}
      }
    }
    return null;
  }

  function scanResources() {
    ingestPerfEntries();
    const clv2State = getClv2ViewerState();

    if (clv2State && clv2State.inClv2) {
      if (!clv2State.active) {
        clearActiveDocument();
        return;
      }

      let candidateUrl = findDomCandidateInRoot(clv2State.viewer);
      if (!candidateUrl && clv2State.mode === "dom") {
        clearActiveDocument();
        return;
      }

      if (!candidateUrl && clv2State.mode === "pdf") {
        let matchedEntry = null;
        for (let i = seenDocResources.length - 1; i >= 0; i--) {
          if (seenDocResources[i].startTime > transitionBaselineTime) {
            matchedEntry = seenDocResources[i];
            break;
          }
        }
        if (matchedEntry) {
          candidateUrl = matchedEntry.url;
          prevActivePdfStartTime = Math.max(prevActivePdfStartTime, matchedEntry.startTime);
          if (clv2State.stateKey) {
            titleToDocUrl.set(clv2State.stateKey, candidateUrl);
            if (titleToDocUrl.size > 100) {
              const oldestKey = titleToDocUrl.keys().next().value;
              titleToDocUrl.delete(oldestKey);
            }
          }
        }
        if (!candidateUrl && clv2State.stateKey && titleToDocUrl.has(clv2State.stateKey)) {
          candidateUrl = titleToDocUrl.get(clv2State.stateKey);
        }
        if (!candidateUrl && titleToDocUrl.size === 0 && seenDocResources.length > 0) {
          const fallbackEntry = seenDocResources[seenDocResources.length - 1];
          candidateUrl = fallbackEntry.url;
          prevActivePdfStartTime = Math.max(prevActivePdfStartTime, fallbackEntry.startTime);
          if (candidateUrl && clv2State.stateKey) {
            titleToDocUrl.set(clv2State.stateKey, candidateUrl);
          }
        }
        if (!candidateUrl) {
          clearActiveDocument();
          return;
        }
      }

      if (candidateUrl) {
        latestObservedPdfUrl = candidateUrl;
        updateActivePdf(candidateUrl, clv2State.kindText);
      }
      return;
    }

    let candidateUrl = findDomCandidateInRoot(document);
    if (!candidateUrl && seenDocResources.length > 0) {
      candidateUrl = seenDocResources[seenDocResources.length - 1].url;
    }
    if (!candidateUrl && latestObservedPdfUrl) {
      candidateUrl = resolvePdfCandidate(latestObservedPdfUrl);
    }

    if (candidateUrl) {
      latestObservedPdfUrl = candidateUrl;
      updateActivePdf(candidateUrl);
    }
  }

  function checkViewerLifecycle() {
    const active = isViewerActive();
    if (!active) {
      clearActiveDocument();
      return;
    }

    scanResources();
  }

  function scheduleLifecycleCheck() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkViewerLifecycle();
    }, 180);
  }

  function openCurrentPdf() {
    if (!activePdf) return;
    activeDownloadSeq++;
    resetDownloadState();
    window.open(activePdf.url, "_blank", "noopener,noreferrer");
    setStatus("↗ Opened document in new tab.");
    setTimeout(() => {
      if (statusEl && statusEl.textContent === "↗ Opened document in new tab.") {
        setStatus("");
      }
    }, 4000);
  }

  function finishDownloadStatus(targetUrl, message, seq) {
    if (seq !== undefined && seq !== activeDownloadSeq) return;
    if (!activePdf || activePdf.url === targetUrl) {
      setStatus(message);
    } else if (statusEl && statusEl.textContent === "Starting download...") {
      setStatus("");
    }
  }

  async function completeBlobFallback(targetUrl, targetFilename, priorError = "", downloadSeq) {
    const blobRes = await triggerBlobDownload(targetUrl, targetFilename);
    resetDownloadState(downloadSeq);
    if (downloadSeq !== undefined && downloadSeq !== activeDownloadSeq) {
      if (blobRes.manualBlobUrl) {
        try { URL.revokeObjectURL(blobRes.manualBlobUrl); } catch {}
      }
      return;
    }
    if (blobRes.ok) {
      if (blobRes.manualBlobUrl) {
        if (!activePdf || activePdf.url === targetUrl) {
          setStatus("Download ready: ");
          activeManualBlobUrl = blobRes.manualBlobUrl;
          const saveLink = document.createElement("a");
          saveLink.href = blobRes.manualBlobUrl;
          saveLink.download = blobRes.filename || targetFilename;
          saveLink.rel = "noopener noreferrer";
          saveLink.textContent = `Save ${blobRes.filename || targetFilename}`;
          saveLink.style.color = "inherit";
          saveLink.style.fontWeight = "700";
          saveLink.style.textDecoration = "underline";
          if (statusEl) statusEl.appendChild(saveLink);
        } else {
          try { URL.revokeObjectURL(blobRes.manualBlobUrl); } catch {}
        }
        return;
      }
      finishDownloadStatus(targetUrl, `✓ Downloaded: ${blobRes.filename || targetFilename}`, downloadSeq);
      return;
    }
    const reason = priorError || blobRes.error || "Download failed.";
    finishDownloadStatus(targetUrl, `${reason} Try 'Open in Tab'.`, downloadSeq);
  }

  function downloadCurrentPdf() {
    if (!activePdf || isDownloading) return;
    const downloadSeq = ++activeDownloadSeq;
    isDownloading = true;
    if (downloadBtn) {
      downloadBtn.disabled = true;
      downloadBtn.textContent = "⏳ Downloading...";
    }
    setStatus("Starting download...");

    const targetUrl = activePdf.url;
    const targetFilename = activePdf.filename;
    const manifest =
      typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getManifest === "function"
        ? chrome.runtime.getManifest()
        : null;
    const hasBackgroundBridge =
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      typeof chrome.runtime.sendMessage === "function" &&
      (!manifest || Boolean(manifest.background));

    if (!hasBackgroundBridge) {
      completeBlobFallback(targetUrl, targetFilename, "", downloadSeq);
      return;
    }

    let settled = false;
    const watchdogTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (downloadSeq !== activeDownloadSeq) return;
      completeBlobFallback(targetUrl, targetFilename, "Background download timed out.", downloadSeq);
    }, 12000);

    try {
      chrome.runtime.sendMessage(
        {
          type: "DOWNLOAD_PARUL_PDF",
          url: targetUrl,
          filename: targetFilename
        },
        response => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdogTimer);
          if (downloadSeq !== activeDownloadSeq) return;

          const error = chrome.runtime.lastError;
          if (error || !response || !response.ok) {
            const msg = (response && response.error) || (error && error.message) || "";
            completeBlobFallback(targetUrl, targetFilename, msg, downloadSeq);
            return;
          }

          resetDownloadState(downloadSeq);
          finishDownloadStatus(targetUrl, `✓ Saved: Parul eLearning PDFs/${response.filename || targetFilename}`, downloadSeq);
        }
      );
    } catch (sendErr) {
      if (settled) return;
      settled = true;
      clearTimeout(watchdogTimer);
      if (downloadSeq !== activeDownloadSeq) return;
      completeBlobFallback(targetUrl, targetFilename, sendErr && sendErr.message ? sendErr.message : "", downloadSeq);
    }
  }

  function handleOutsideInteraction(event) {
    if (!panelOpen || !rootNode) return;
    const path = event.composedPath ? event.composedPath() : [];
    const isInside =
      event.target === rootNode ||
      (typeof Node !== "undefined" && event.target instanceof Node && rootNode.contains(event.target)) ||
      path.includes(rootNode);
    if (!isInside) {
      setPanelVisibility(false);
    }
  }

  function handleScrollClose(event) {
    if (!panelOpen || !rootNode) return;
    if (event && event.target) {
      const path = event.composedPath ? event.composedPath() : [];
      if (
        event.target === rootNode ||
        (typeof Node !== "undefined" && event.target instanceof Node && rootNode.contains(event.target)) ||
        path.includes(rootNode)
      ) {
        return;
      }
    }
    setPanelVisibility(false);
  }

  function handleEscapeKey(event) {
    if (event.key === "Escape" && panelOpen) {
      setPanelVisibility(false);
      if (hostButton) hostButton.focus();
    }
  }

  function setPanelVisibility(open) {
    panelOpen = open;
    if (panel) {
      panel.hidden = !open;
      if (open) {
        panel.classList.remove("hidden");
        hostButton.setAttribute("aria-expanded", "true");
        checkViewerLifecycle();

        window.addEventListener("pointerdown", handleOutsideInteraction, true);
        window.addEventListener("scroll", handleScrollClose, { capture: true, passive: true });
        window.addEventListener("wheel", handleScrollClose, { capture: true, passive: true });
        window.addEventListener("touchmove", handleScrollClose, { capture: true, passive: true });
        document.addEventListener("keydown", handleEscapeKey);
      } else {
        panel.classList.add("hidden");
        hostButton.setAttribute("aria-expanded", "false");
        if (sponsorTray) sponsorTray.classList.remove("open");
        if (sponsorPillBtn) sponsorPillBtn.setAttribute("aria-expanded", "false");

        window.removeEventListener("pointerdown", handleOutsideInteraction, true);
        window.removeEventListener("scroll", handleScrollClose, { capture: true, passive: true });
        window.removeEventListener("wheel", handleScrollClose, { capture: true, passive: true });
        window.removeEventListener("touchmove", handleScrollClose, { capture: true, passive: true });
        document.removeEventListener("keydown", handleEscapeKey);
      }
    }
  }

  function render() {
    if (!hostButton) return;

    if (activePdf) {
      const label = getDocLabel(activePdf.ext);
      hostButton.className = "toggle-btn active-state";
      hostButton.setAttribute("title", `Download ${label}: ${activePdf.filename}`);
      btnText.textContent = `Download ${label}`;
      btnText.style.display = "inline";
      if (downloadBtn && !isDownloading) {
        downloadBtn.textContent = `⬇ Download ${label}`;
      }

      if (emptyCardEl) emptyCardEl.style.display = "none";
      if (docCardEl) docCardEl.style.display = "block";

      if (docTitleEl) {
        if (activePdf.subject === "Course Document" && activePdf.topic) {
          docTitleEl.textContent = activePdf.topic;
        } else if (activePdf.topic && activePdf.topic.toLowerCase() !== activePdf.subject.toLowerCase()) {
          docTitleEl.textContent = `${activePdf.subject} • ${activePdf.topic}`;
        } else {
          docTitleEl.textContent = activePdf.subject;
        }
      }
      if (docSubEl) {
        docSubEl.textContent = activePdf.filename;
        docSubEl.setAttribute("title", activePdf.filename);
      }
    } else {
      resetDownloadState();
      hostButton.className = "toggle-btn idle-state";
      hostButton.setAttribute("title", "Parul eLearning PDF Download");
      btnText.textContent = "";
      btnText.style.display = "none";

      if (docCardEl) docCardEl.style.display = "none";
      if (emptyCardEl) emptyCardEl.style.display = "block";
    }
  }

  function createUi() {
    rootNode = document.createElement("div");
    rootNode.id = "parul-pdf-helper-root";
    const shadow = rootNode.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host{all:initial;contain:layout style;color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.4;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
      *{box-sizing:border-box;margin:0;padding:0}
      .wrapper{position:fixed;right:20px;bottom:20px;z-index:2147483647;contain:layout style;display:flex;flex-direction:column;align-items:flex-end;gap:10px}
      .toggle-btn{display:inline-flex;align-items:center;border:none;color:#ffffff;cursor:pointer;transition:transform 160ms cubic-bezier(0.4,0,0.2,1),box-shadow 160ms cubic-bezier(0.4,0,0.2,1),background 160ms cubic-bezier(0.4,0,0.2,1);outline:none;user-select:none;-webkit-user-select:none;will-change:transform}
      .toggle-btn.idle-state{width:46px;height:46px;border-radius:50%;justify-content:center;background:#1e293b;border:1px solid rgba(255,255,255,0.15);box-shadow:0 4px 14px rgba(0,0,0,0.25)}
      .toggle-btn.idle-state:hover{background:#334155;transform:scale(1.06)}
      .toggle-btn.idle-state:active{transform:scale(0.96)}
      .toggle-btn.active-state{height:44px;padding:0 18px 0 14px;border-radius:100px;gap:8px;background:#2563eb;box-shadow:0 6px 20px rgba(37,99,235,0.45);font-size:13px;font-weight:700}
      .toggle-btn.active-state:hover{background:#1d4ed8;transform:translateY(-2px);box-shadow:0 8px 24px rgba(37,99,235,0.55)}
      .toggle-btn.active-state:active{transform:scale(0.97)}
      .toggle-btn:focus-visible{outline:3px solid #38bdf8;outline-offset:3px}
      .btn-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;line-height:1}
      .panel{width:min(380px,calc(100vw - 32px));display:flex;flex-direction:column;background:#0f172a;color:#f8fafc;border:1px solid rgba(255,255,255,0.12);border-radius:18px;box-shadow:0 20px 50px -10px rgba(0,0,0,0.5);overflow:hidden;backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);will-change:transform,opacity}
      .panel[hidden],.panel.hidden{display:none !important}
      @media(prefers-color-scheme:light){.panel{background:#ffffff;color:#0f172a;border:1px solid #e2e8f0;box-shadow:0 16px 40px -10px rgba(15,23,42,0.16)}}
      .header{display:flex;align-items:center;justify-content:space-between;padding:13px 16px;border-bottom:1px solid rgba(255,255,255,0.08)}
      @media(prefers-color-scheme:light){.header{border-bottom:1px solid #f1f5f9}}
      .brand-title{font-size:14px;font-weight:800;letter-spacing:-0.02em}
      .brand-author{font-size:11px;color:#94a3b8;font-weight:500;display:flex;align-items:center;gap:4px;margin-top:2px}
      .brand-author a,.insta-author-link{display:inline-flex;align-items:center;gap:4px;text-decoration:none;transition:transform 120ms ease,filter 120ms ease}
      .insta-author-link span{background:linear-gradient(45deg,#f09433,#e6683c,#dc2743,#cc2366,#bc1888);-webkit-background-clip:text;background-clip:text;display:inline-block;-webkit-text-fill-color:transparent;font-weight:750}
      .insta-author-link:hover{transform:scale(1.04);filter:brightness(1.15)}
      .insta-icon-svg{width:12px;height:12px;display:inline-block;vertical-align:middle;flex-shrink:0}
      .close-btn{width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:50%;background:rgba(255,255,255,0.08);color:inherit;font-size:16px;cursor:pointer;transition:background 120ms ease}
      @media(prefers-color-scheme:light){.close-btn{background:#f1f5f9;color:#0f172a}}
      .close-btn:hover{background:rgba(255,255,255,0.18)}
      .privacy-note{padding:8px 16px;background:rgba(37,99,235,0.1);color:#38bdf8;font-size:11px;line-height:1.4;border-bottom:1px solid rgba(255,255,255,0.06)}
      @media(prefers-color-scheme:light){.privacy-note{background:#eff6ff;color:#1d4ed8;border-bottom:1px solid #dbeafe}}
      .body-wrap{padding:14px 16px}
      .doc-card{padding:12px;border-radius:12px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);margin-bottom:0}
      @media(prefers-color-scheme:light){.doc-card{background:#f8fafc;border:1px solid #e2e8f0}}
      .doc-title{font-size:13px;font-weight:700;color:inherit;margin-bottom:4px;overflow-wrap:anywhere}
      .doc-filename{font-size:11px;color:#94a3b8;overflow-wrap:anywhere;margin-bottom:12px}
      @media(prefers-color-scheme:light){.doc-filename{color:#64748b}}
      .action-row{display:flex;gap:8px}
      .btn{flex:1;height:34px;border:none;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;transition:all 120ms ease;display:inline-flex;align-items:center;justify-content:center;gap:6px}
      .btn-primary{background:#2563eb;color:#ffffff}
      .btn-primary:hover{background:#1d4ed8;transform:translateY(-1px)}
      .btn-primary:disabled{opacity:0.6;cursor:not-allowed;transform:none}
      .btn-secondary{background:rgba(255,255,255,0.08);color:inherit}
      @media(prefers-color-scheme:light){.btn-secondary{background:#e2e8f0;color:#0f172a}}
      .btn-secondary:hover{background:rgba(255,255,255,0.16)}
      .empty-card{padding:20px 10px;text-align:center;color:#94a3b8;font-size:12px;line-height:1.5}
      .status{padding:8px 16px;font-size:11px;color:#38bdf8;background:rgba(56,189,248,0.08);border-top:1px solid rgba(255,255,255,0.06);overflow-wrap:anywhere;display:none}
      @media print{:host{display:none !important}}
      @media(prefers-color-scheme:light){.status{background:#eff6ff;color:#1d4ed8;border-top:1px solid #f1f5f9}}
      .creator-box{padding:12px 16px 14px;border-top:1px solid rgba(255,255,255,0.08);background:rgba(0,0,0,0.12)}
      @media(prefers-color-scheme:light){.creator-box{background:#f8fafc;border-top:1px solid #f1f5f9}}
      .creator-heading{font-size:11px;color:#94a3b8;margin-bottom:6px;display:flex;align-items:center;gap:5px}
      .creator-heading strong{color:inherit}
      .creator-pills{display:flex;gap:6px;flex-wrap:wrap}
      .pill{flex:1;min-width:70px;display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:6px 10px;border-radius:100px;text-decoration:none;font-size:11px;font-weight:700;color:#ffffff;transition:transform 120ms ease;border:none;cursor:pointer}
      .pill:hover{transform:translateY(-1px)}
      .pill-sponsor{background:linear-gradient(135deg,#e11d48,#be123c);box-shadow:0 2px 8px rgba(225,29,72,0.35)}
      .pill-linkedin{background:#0077b5}
      .pill-github{background:#24292f}
      .pill-instagram{background:linear-gradient(45deg,#f09433,#e6683c,#dc2743,#cc2366,#bc1888)}
      .sponsor-tray{margin-top:10px;padding:12px;border-radius:12px;background:rgba(255,255,255,0.04);border:1px solid rgba(225,29,72,0.3);display:none}
      .sponsor-tray.open{display:block}
      @media(prefers-color-scheme:light){.sponsor-tray{background:#ffffff;border:1px solid rgba(225,29,72,0.35);box-shadow:0 4px 14px rgba(0,0,0,0.06)}}
      .tray-title{font-size:11px;font-weight:800;color:#f43f5e;margin-bottom:3px;display:flex;align-items:center;gap:5px}
      .tray-desc{font-size:10px;color:#94a3b8;line-height:1.4;margin-bottom:9px}
      @media(prefers-color-scheme:light){.tray-desc{color:#64748b}}
      .upi-row{display:flex;align-items:center;gap:6px;margin-bottom:8px}
      .upi-chip{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.1);padding:5px 9px;border-radius:8px;font-size:11px;font-family:ui-monospace,monospace;font-weight:700;color:#38bdf8;user-select:all}
      @media(prefers-color-scheme:light){.upi-chip{background:#f1f5f9;border-color:#cbd5e1;color:#0284c7}}
      .tray-btn{height:28px;padding:0 10px;border-radius:7px;border:none;font-size:10px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px;text-decoration:none;transition:all 120ms ease}
      .tray-btn-copy{background:rgba(255,255,255,0.12);color:inherit}
      .tray-btn-copy:hover{background:rgba(255,255,255,0.22)}
      @media(prefers-color-scheme:light){.tray-btn-copy{background:#e2e8f0;color:#0f172a}}
      .tray-btn-upi{width:100%;background:#2563eb;color:#fff;margin-bottom:8px}
      .tray-btn-upi:hover{background:#1d4ed8}
      .tray-links-row{display:flex;gap:6px}
      .tray-link{flex:1;height:28px;display:inline-flex;align-items:center;justify-content:center;gap:4px;border-radius:7px;font-size:10px;font-weight:700;text-decoration:none;color:#fff;transition:transform 120ms ease}
      .tray-link:hover{transform:translateY(-1px)}
      .tray-gh{background:#24292f}
      .tray-patreon{background:#ff424d}
    `;

    const wrapper = document.createElement("div");
    wrapper.className = "wrapper";

    hostButton = document.createElement("button");
    hostButton.type = "button";
    hostButton.className = "toggle-btn idle-state";
    hostButton.setAttribute("aria-expanded", "false");
    hostButton.setAttribute("aria-label", "Parul eLearning PDF Download");
    hostButton.setAttribute("title", "Parul eLearning PDF Download");

    btnIcon = document.createElement("span");
    btnIcon.className = "btn-icon";
    btnIcon.innerHTML = SVG_ICON;

    btnText = document.createElement("span");
    btnText.className = "btn-text";
    btnText.style.display = "none";

    hostButton.append(btnIcon, btnText);
    hostButton.addEventListener("click", () => {
      setPanelVisibility(!panelOpen);
    });

    panel = document.createElement("section");
    panel.className = "panel hidden";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Parul PDF helper window");

    const header = document.createElement("div");
    header.className = "header";

    const titleWrap = document.createElement("div");
    const brandTitle = document.createElement("div");
    brandTitle.className = "brand-title";
    brandTitle.textContent = "Parul eLearning PDF Download";
    const brandAuthor = document.createElement("div");
    brandAuthor.className = "brand-author";
    brandAuthor.append("Crafted by ");
    const authorLink = document.createElement("a");
    authorLink.className = "insta-author-link";
    authorLink.href = "https://www.instagram.com/meel_ayush";
    authorLink.target = "_blank";
    authorLink.rel = "noopener noreferrer";
    authorLink.title = "Ayush Meel on Instagram (@meel_ayush)";
    authorLink.innerHTML = `<svg class="insta-icon-svg" viewBox="0 0 24 24" fill="none" stroke="url(#instaGrad)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><defs><linearGradient id="instaGrad" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#f09433"/><stop offset="25%" stop-color="#e6683c"/><stop offset="50%" stop-color="#dc2743"/><stop offset="75%" stop-color="#cc2366"/><stop offset="100%" stop-color="#bc1888"/></linearGradient></defs><rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path><line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line></svg><span>Ayush Meel</span>`;
    brandAuthor.append(authorLink);
    titleWrap.append(brandTitle, brandAuthor);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.addEventListener("click", () => {
      setPanelVisibility(false);
    });

    header.append(titleWrap, closeBtn);

    const privacy = document.createElement("div");
    privacy.className = "privacy-note";
    privacy.textContent = "🔒 100% Client-Side. No passwords, cookies, or student tokens are collected.";

    const bodyWrap = document.createElement("div");
    bodyWrap.className = "body-wrap";

    docCardEl = document.createElement("div");
    docCardEl.className = "doc-card";
    docCardEl.style.display = "none";

    docTitleEl = document.createElement("div");
    docTitleEl.className = "doc-title";

    docSubEl = document.createElement("div");
    docSubEl.className = "doc-filename";

    const actionRow = document.createElement("div");
    actionRow.className = "action-row";

    downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "btn btn-primary";
    downloadBtn.textContent = "⬇ Download PDF";
    downloadBtn.addEventListener("click", downloadCurrentPdf);

    openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-secondary";
    openBtn.textContent = "↗ Open in Tab";
    openBtn.addEventListener("click", openCurrentPdf);

    actionRow.append(downloadBtn, openBtn);
    docCardEl.append(docTitleEl, docSubEl, actionRow);

    emptyCardEl = document.createElement("div");
    emptyCardEl.className = "empty-card";
    emptyCardEl.textContent = "No PDF active right now. Open any course PDF or PPT on the portal to download it.";

    bodyWrap.append(docCardEl, emptyCardEl);

    statusEl = document.createElement("div");
    statusEl.className = "status";

    const creatorBox = document.createElement("div");
    creatorBox.className = "creator-box";

    const creatorHeading = document.createElement("div");
    creatorHeading.className = "creator-heading";
    creatorHeading.innerHTML = "⚡ <strong>Saved your study time?</strong> Support Ayush:";

    const creatorPills = document.createElement("div");
    creatorPills.className = "creator-pills";

    function makePill(label, href, bgClass) {
      const a = document.createElement("a");
      a.className = `pill ${bgClass}`;
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = label;
      return a;
    }

    sponsorPillBtn = document.createElement("button");
    sponsorPillBtn.className = "pill pill-sponsor";
    sponsorPillBtn.type = "button";
    sponsorPillBtn.setAttribute("aria-expanded", "false");
    sponsorPillBtn.setAttribute("aria-label", "Toggle Sponsor Options");
    sponsorPillBtn.innerHTML = "❤️ Sponsor";

    creatorPills.append(
      sponsorPillBtn,
      makePill("GitHub ⭐", "https://github.com/meel-ayush/parul-elearning-pdf-download", "pill-github"),
      makePill("LinkedIn ↗", "https://www.linkedin.com/in/ayushmeel", "pill-linkedin")
    );

    sponsorTray = document.createElement("div");
    sponsorTray.className = "sponsor-tray";

    const trayTitle = document.createElement("div");
    trayTitle.className = "tray-title";
    trayTitle.innerHTML = "<span>💖</span> Support the Upkeep";

    const trayDesc = document.createElement("div");
    trayDesc.className = "tray-desc";
    trayDesc.textContent = "Tired of calling classmates or digging through network logs just to get lecture slides? 100% free, client-side & ad-free. Whenever university updates break downloads, I spend late nights fixing them. If this saved you from chasing people for notes before exams, drop a small tip to keep updates coming:";

    const upiRow = document.createElement("div");
    upiRow.className = "upi-row";

    const upiChip = document.createElement("div");
    upiChip.className = "upi-chip";
    upiChip.textContent = "ayushmeel@ptyes";

    const copyBtn = document.createElement("button");
    copyBtn.className = "tray-btn tray-btn-copy";
    copyBtn.type = "button";
    copyBtn.textContent = "Copy UPI";
    let copyTimer = null;
    copyBtn.addEventListener("click", () => {
      const id = "ayushmeel@ptyes";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(id).then(() => {
          clearTimeout(copyTimer);
          copyBtn.textContent = "Copied! ✨";
          copyTimer = setTimeout(() => { copyBtn.textContent = "Copy UPI"; }, 2000);
        }).catch(() => {
          prompt("Copy UPI ID:", id);
        });
      } else {
        prompt("Copy UPI ID:", id);
      }
    });

    upiRow.append(upiChip, copyBtn);

    const upiIntentA = document.createElement("a");
    upiIntentA.className = "tray-btn tray-btn-upi";
    upiIntentA.href = "upi://pay?pa=ayushmeel@ptyes&pn=Ayush%20Meel&cu=INR&tn=Parul%20eLearning%20PDF%20Download%20Support";
    upiIntentA.textContent = "⚡ Open in any UPI App ↗";

    const trayLinksRow = document.createElement("div");
    trayLinksRow.className = "tray-links-row";

    const ghLink = document.createElement("a");
    ghLink.className = "tray-link tray-gh";
    ghLink.href = "https://github.com/sponsors/meel-ayush";
    ghLink.target = "_blank";
    ghLink.rel = "noopener noreferrer";
    ghLink.textContent = "GitHub Sponsors";

    const patreonLink = document.createElement("a");
    patreonLink.className = "tray-link tray-patreon";
    patreonLink.href = "https://patreon.com/meel_ayush";
    patreonLink.target = "_blank";
    patreonLink.rel = "noopener noreferrer";
    patreonLink.textContent = "Patreon";

    trayLinksRow.append(ghLink, patreonLink);
    sponsorTray.append(trayTitle, trayDesc, upiRow, upiIntentA, trayLinksRow);

    sponsorPillBtn.addEventListener("click", () => {
      const isOpen = sponsorTray.classList.toggle("open");
      sponsorPillBtn.setAttribute("aria-expanded", String(isOpen));
    });

    creatorBox.append(creatorHeading, creatorPills, sponsorTray);

    panel.append(header, privacy, bodyWrap, statusEl, creatorBox);
    wrapper.append(panel, hostButton);
    shadow.append(style, wrapper);
    document.documentElement.appendChild(rootNode);

    render();
  }

  function init() {
    ensureResourceTimingHeadroom();
    createUi();
    checkViewerLifecycle();

    setInterval(checkViewerLifecycle, 1500);

    const observer = new MutationObserver(scheduleLifecycleCheck);
    observer.observe(document.documentElement, { childList: true, subtree: true });

    document.addEventListener("click", event => {
      const target = event.target;
      if (!target) return;
      const backEl = target.closest ? target.closest("button, .btn, a, [role='button']") : null;
      if (isBackControlEl(backEl)) {
        setTimeout(checkViewerLifecycle, 30);
        setTimeout(checkViewerLifecycle, 150);
        setTimeout(checkViewerLifecycle, 400);
      }
    }, true);

    window.addEventListener("popstate", checkViewerLifecycle);
    window.addEventListener("hashchange", checkViewerLifecycle);

    try {
      if (typeof performance !== "undefined" && typeof performance.addEventListener === "function") {
        performance.addEventListener("resourcetimingbufferfull", () => {
          ingestPerfEntries();
          if (resourceBufferCap < 8000) {
            resourceBufferCap += 2000;
            ensureResourceTimingHeadroom();
          }
        });
      }
    } catch {}

    try {
      const perfObs = new PerformanceObserver(list => {
        ensureResourceTimingHeadroom();
        let latest = null;
        for (const entry of list.getEntries()) {
          const resolved = recordSeenDocResource(entry.name, entry.startTime);
          if (resolved) {
            latest = resolved;
          }
        }
        if (latest) {
          latestObservedPdfUrl = latest;
          if (isViewerActive()) {
            scheduleLifecycleCheck();
            scanResources();
          }
        }
      });
      perfObs.observe({ type: "resource", buffered: true });
    } catch {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
