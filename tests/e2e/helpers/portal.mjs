import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { generateSelfSignedCert } from "./cert.mjs";

export const SAMPLE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n",
  "utf8"
);

export const SAMPLE_PPTX = Buffer.from("PK\x03\x04MockParulPptxSlidesPayload", "binary");
const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALLOWED_PROXY_HOSTS = new Set([
  "elearning.paruluniversity.ac.in:443",
  "edorer-parul-elearning.sgp1.digitaloceanspaces.com:443",
  "edorer.com:443",
]);

export const SHADOW_TEST_HOOK = `(() => {
  const map = new WeakMap();
  const orig = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(init) {
    const sr = orig.call(this, init);
    map.set(this, sr);
    return sr;
  };
  window.__getTestShadow = el => map.get(el) || null;
})();`;

export function startMockHttpsServer() {
  const { keyPem, certPem } = generateSelfSignedCert([
    "elearning.paruluniversity.ac.in",
    "edorer-parul-elearning.sgp1.digitaloceanspaces.com",
    "edorer.com",
  ]);

  const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    const host = (req.headers.host || "").split(":")[0].toLowerCase();
    const url = new URL(req.url, `https://${host}`);

    if (host === "edorer.com") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1>External Non-Portal Site</h1></body></html>");
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && (url.pathname === "/classrooms" || url.pathname === "/dashboard")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>My Classrooms</title></head>
<body>
  <h1>My Classrooms</h1>
  <div id="classroom-list">Select a classroom</div>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c1/student") {
      const signedPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/8f7b3a12-9c4e-4f81-b5d2-0123456789ab-Unit_1_Notes.pdf?AWSAccessKeyId=TEST&Expires=1893456000&Signature=abc%2Bdef%3D";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <nav class="breadcrumb" aria-label="Breadcrumb">
    <span>Subjects > 303105201 Design of Data Structures 4 > Assignments</span>
  </nav>
  <div id="viewer-area">
    <header>
      <button type="button" aria-label="Back">← Back</button>
      <h2>Unit 1 Notes</h2>
      <span>Pdf</span>
    </header>
    <canvas width="400" height="500"></canvas>
    <iframe src="https://elearning.paruluniversity.ac.in/viewer.html?file=${encodeURIComponent(signedPdf)}"></iframe>
  </div>
  <script>
    window.leaveViewer = function() {
      history.pushState({}, "", "/classrooms");
      document.getElementById("viewer-area").remove();
      window.dispatchEvent(new PopStateEvent("popstate"));
    };
  </script>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c2/perf") {
      const perfPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/99887766-1122-3344-5566-77889900aabb-Lab_Manual.pdf?AWSAccessKeyId=TEST2&Expires=1893456000&Signature=xyz";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <div id="viewer-area">
    <header>
      <button type="button" aria-label="Back">← Back</button>
      <h2>Lab Manual</h2>
      <span>Pdf</span>
    </header>
    <canvas width="400" height="500"></canvas>
  </div>
  <script>
    setTimeout(() => {
      fetch(${JSON.stringify(perfPdf)}).then(r => r.arrayBuffer()).catch(() => {});
    }, 100);
  </script>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c3/embed") {
      const embedPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/11223344-5566-7788-99aa-bbccddeeff00-Syllabus_Embed.pdf?Signature=emb1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <div id="viewer-area">
    <embed src="${embedPdf}" type="application/pdf" width="400" height="300"></embed>
  </div>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c4/object") {
      const objPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/44556677-8899-aabb-ccdd-eeff00112233-Object_Guide.pdf?Signature=obj1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <div id="viewer-area">
    <header>
      <button type="button" aria-label="Back">← Back</button>
      <h2>Object Guide</h2>
      <span>Pdf</span>
    </header>
    <object data="${objPdf}" type="application/pdf" width="400" height="300"></object>
  </div>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c5/anchor") {
      const anchorPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/55667788-99aa-bbcc-ddee-ff0011223344-Anchor_Notes.pdf?Signature=anc1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <div id="viewer-area">
    <header>
      <button type="button" aria-label="Back">← Back</button>
      <h2>Anchor Notes</h2>
      <span>Pdf</span>
    </header>
    <canvas width="400" height="500"></canvas>
    <a href="${anchorPdf}">Open Lecture PDF</a>
  </div>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c6/operating") {
      const upperPdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/uploads/66778899-aabb-ccdd-eeff-001122334455-Lecture_5.PDF?Signature=op1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <nav class="breadcrumb" aria-label="Breadcrumb">
    <span>Subjects > 303105201 Operating Systems > Memory Management</span>
  </nav>
  <button type="button" id="feedback-btn" aria-label="Send Feedback">Feedback</button>
  <div id="viewer-area">
    <header>
      <button type="button" aria-label="Back">← Back</button>
      <h2>Virtual Memory Slides</h2>
      <span>Pdf</span>
    </header>
    <canvas width="400" height="500"></canvas>
    <a href="${upperPdf}">Lecture PDF</a>
  </div>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/classrooms/c7/react-spa") {
      const unit1Pdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/3db74cdf-c386-47b3-b78c-427734377e1d-unit-1-band-structures.pdf?Signature=spa1";
      const unit2Pdf =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/4ff606ce-344d-47ea-85e4-28651bdc9eb7-unit-2-optoelectronics.pdf?Signature=spa1b";
      const unit2Pptx =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/important/2104459e-52a2-4c36-bdfd-bc1bed9ec606-unit-2-optoelectronics.pptx?Signature=spa2";
      const logoPng =
        "https://edorer-parul-elearning.sgp1.digitaloceanspaces.com/branding/parul-logo.png";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Elearning Parul University</title></head>
<body>
  <div class="cstu-page">
    <header class="cstu-page__bar">
      <button type="button" class="back-btn" aria-label="Back">Back</button>
      <span class="cstu-page__name">Sem 2 Physics Classroom</span>
    </header>
    <div class="cstu-page__body">
      <div class="clv2">
        <main class="clv2__main">
          <div class="clv2__toolbar">
            <button type="button" class="clv2__back" aria-label="Back to Unit 1">Back</button>
            <nav class="clv2__crumbs" aria-label="Breadcrumb">
              <button type="button" class="clv2__crumb">Subjects</button>
              <button type="button" class="clv2__crumb">303105202 Applied Physics</button>
              <span class="clv2__crumb is-current" aria-current="page">Unit 1</span>
            </nav>
          </div>
          <img src="${logoPng}" alt="Parul Logo" width="24" height="24" />
          <div id="viewer-slot">
            <div class="clv2__viewer">
              <header class="clv2__viewer-head">
                <button type="button" class="clv2__viewer-back" aria-label="Back to topic">← Back</button>
                <h2 class="clv2__viewer-title">Unit 1 - Band Structures</h2>
                <span class="clv2__viewer-kind">PDF</span>
              </header>
              <div class="clv2__viewer-body clv2__viewer-body--pdf">
                <div class="fpv"><canvas width="400" height="500"></canvas></div>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  </div>
  <script>
    window.__spaReady = (async () => {
      for (let i = 0; i < 270; i++) {
        await fetch("/api/ping?i=" + i);
      }
      await fetch(${JSON.stringify(unit1Pdf)}).then(r => r.arrayBuffer());
      return true;
    })();
    window.switchToUnit2Pdf = async function() {
      document.getElementById("viewer-slot").innerHTML = \`
        <div class="clv2__viewer">
          <header class="clv2__viewer-head">
            <button type="button" class="clv2__viewer-back" aria-label="Back to topic">← Back</button>
            <h2 class="clv2__viewer-title">Unit 2 - Optoelectronics</h2>
            <span class="clv2__viewer-kind">PDF</span>
            <span class="clv2__viewer-count">2 / 4</span>
          </header>
          <div class="clv2__viewer-body clv2__viewer-body--pdf">
            <div class="fpv"><canvas width="400" height="500"></canvas></div>
          </div>
        </div>\`;
      await fetch(${JSON.stringify(unit2Pdf)}).then(r => r.arrayBuffer());
    };
    window.switchToPpt = function() {
      document.getElementById("viewer-slot").innerHTML = \`
        <div class="clv2__viewer">
          <header class="clv2__viewer-head">
            <button type="button" class="clv2__viewer-back" aria-label="Back to topic">← Back</button>
            <h2 class="clv2__viewer-title">Unit 2 Slides</h2>
            <span class="clv2__viewer-kind">Slides</span>
          </header>
          <div class="clv2__viewer-body clv2__viewer-body--doc">
            <iframe src="https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(unit2Pptx)}" title="Unit 2 Slides"></iframe>
          </div>
        </div>\`;
    };
    window.switchToNotes = function() {
      document.getElementById("viewer-slot").innerHTML = \`
        <div class="clv2__viewer">
          <header class="clv2__viewer-head">
            <button type="button" class="clv2__viewer-back" aria-label="Back to topic">← Back</button>
            <h2 class="clv2__viewer-title">Lecture Summary</h2>
            <span class="clv2__viewer-kind">Notes</span>
          </header>
          <div class="clv2__viewer-body clv2__viewer-body--text">
            <p>Read textbook chapter 2.</p>
          </div>
        </div>\`;
    };
    window.switchBackToUnit1Pdf = function() {
      document.getElementById("viewer-slot").innerHTML = \`
        <div class="clv2__viewer">
          <header class="clv2__viewer-head">
            <button type="button" class="clv2__viewer-back" aria-label="Back to topic">← Back</button>
            <h2 class="clv2__viewer-title">Unit 1 - Band Structures</h2>
            <span class="clv2__viewer-kind">PDF</span>
          </header>
          <div class="clv2__viewer-body clv2__viewer-body--pdf">
            <div class="fpv"><canvas width="400" height="500"></canvas></div>
          </div>
        </div>\`;
    };
    window.leaveClv2Viewer = function() {
      document.getElementById("viewer-slot").innerHTML = '<div class="clv2__cards"><article class="clv2__content">Unit 1</article></div>';
    };
  </script>
</body>
</html>`);
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/api/ping") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (host === "elearning.paruluniversity.ac.in" && url.pathname === "/viewer.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>Viewer Frame</body></html>");
      return;
    }

    if (host === "edorer-parul-elearning.sgp1.digitaloceanspaces.com" && url.pathname.toLowerCase().endsWith(".pdf")) {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": SAMPLE_PDF.length,
        "Access-Control-Allow-Origin": "*",
      });
      res.end(SAMPLE_PDF);
      return;
    }

    if (host === "edorer-parul-elearning.sgp1.digitaloceanspaces.com" && url.pathname.toLowerCase().endsWith(".pptx")) {
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "Content-Length": SAMPLE_PPTX.length,
        "Access-Control-Allow-Origin": "*",
      });
      res.end(SAMPLE_PPTX);
      return;
    }

    if (host === "edorer-parul-elearning.sgp1.digitaloceanspaces.com" && url.pathname.toLowerCase().endsWith(".png")) {
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": SAMPLE_PNG.length,
        "Access-Control-Allow-Origin": "*",
      });
      res.end(SAMPLE_PNG);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

export function startLocalConnectProxy(targetHttpsPort) {
  const proxy = http.createServer((_req, res) => {
    res.writeHead(403);
    res.end("Proxy only handles CONNECT");
  });

  proxy.on("connect", (req, clientSocket, head) => {
    const reqTarget = String(req.url || "").toLowerCase();
    if (!ALLOWED_PROXY_HOSTS.has(reqTarget)) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(targetHttpsPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  return new Promise(resolve => {
    proxy.listen(0, "127.0.0.1", () => resolve({ proxy, port: proxy.address().port }));
  });
}

export async function waitUntil(pred, message, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(message);
}

export async function triggerAndCaptureTabUrl(context, actionFn, expectedSubstring, timeoutMs = 5000) {
  const seenUrls = [];
  const onRequest = req => seenUrls.push(req.url());
  context.on("request", onRequest);

  try {
    const [newTab] = await Promise.all([
      context.waitForEvent("page", { timeout: timeoutMs }),
      actionFn(),
    ]);

    await Promise.race([
      newTab.waitForURL(u => u.href.includes(expectedSubstring), { timeout: 3000 }).catch(() => {}),
      waitUntil(() => seenUrls.find(u => u.includes(expectedSubstring)), "Timed out waiting for tab URL", 3000).catch(() => {}),
    ]);

    const matched = seenUrls.find(u => u.includes(expectedSubstring)) || newTab.url();
    if (!newTab.isClosed()) {
      await newTab.close().catch(() => {});
    }
    return matched;
  } finally {
    context.off("request", onRequest);
  }
}

export function collectDiskFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectDiskFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
