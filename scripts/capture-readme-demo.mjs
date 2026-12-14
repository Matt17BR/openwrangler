import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveWebviewBrowserExecutable } from "./webview-browser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mediaDir = resolve(root, "media");
const outputGif = resolve(root, "docs", "images", "readme", "openwrangler-demo.gif");
const pythonBin = process.env.OPEN_WRANGLER_PYTHON ?? "python3";

const WORKER_SCRIPT = String.raw`
import json
import math
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path
import polars as pl
from openwrangler_runtime.session import SessionManager

tmp = Path(tempfile.mkdtemp(prefix="ow-demo-"))
n = 5000
markets = ["Benelux", "Nordics", "Iberia", "DACH", "France", "Italy", "UK & Ireland"]
order_ids = [2400001 + i for i in range(n)]
market_col = [markets[(i * 7 + (i // 13)) % len(markets)] for i in range(n)]
revenues = [
    None if (i % 41 == 5) else round(120.0 + ((i * 7919) % 1000) ** 1.38 / 1.9, 2)
    for i in range(n)
]
units = [1 + ((i * 11 + 3) % 14) for i in range(n)]
fulfilled = [(i % 9) != 2 for i in range(n)]
base_date = date(2026, 1, 1)
order_dates = [base_date + timedelta(days=(i * 17) % 320) for i in range(n)]

df = pl.DataFrame({
    "order_id": pl.Series(order_ids, dtype=pl.Int64),
    "market": pl.Series(market_col, dtype=pl.String),
    "revenue": pl.Series(revenues, dtype=pl.Float64),
    "units": pl.Series(units, dtype=pl.Int64),
    "fulfilled": pl.Series(fulfilled, dtype=pl.Boolean),
    "order_date": pl.Series(order_dates, dtype=pl.Date),
})
parquet_path = tmp / "orders.parquet"
df.write_parquet(parquet_path)

manager = SessionManager()
opened = manager.open_session(
    {"kind": "file", "label": "orders.parquet", "path": str(parquet_path)},
    backend="polars",
    page_size=200,
)
session_id = opened["metadata"]["sessionId"]
opened["metadata"]["stats"] = manager.get_dataset_stats(
    session_id, opened["metadata"]["revision"], {"logic": "and", "filters": [], "sort": []}
)["stats"]
opened["kind"] = "sessionOpened"
opened["offeredViewContextId"] = "snapshot:demo"
print(json.dumps({"kind": "ready", "opened": opened}), flush=True)

current_revision = opened["metadata"]["revision"]
for line in sys.stdin:
    req = json.loads(line)
    req_id = req["rpcId"]
    payload = req["payload"]
    kind = payload["kind"]
    sid = payload.get("sessionId", session_id)
    rev = payload.get("revision", current_revision)
    try:
        if kind == "getPage":
            res = manager.get_page(
                sid,
                rev,
                payload.get("offset", 0),
                payload.get("limit", 200),
                payload.get("filterModel"),
                column_offset=payload.get("columnOffset"),
                column_limit=payload.get("columnLimit"),
            )
            res["kind"] = "page"
            res["revision"] = rev
            res["viewRequestId"] = payload.get("viewRequestId")
        elif kind == "getSummary":
            res = manager.get_summary(
                sid,
                rev,
                payload.get("filterModel"),
                column_ids=payload.get("columnIds"),
            )
            res["kind"] = "summary"
            res["revision"] = rev
            res["viewRequestId"] = payload.get("viewRequestId")
        elif kind == "getDatasetStats":
            res = manager.get_dataset_stats(
                sid,
                rev,
                payload.get("filterModel"),
            )
            res["kind"] = "datasetStats"
            res["revision"] = rev
            res["viewRequestId"] = payload.get("viewRequestId")
        elif kind == "getColumnValues":
            res = manager.get_column_values(
                sid,
                rev,
                payload["column"],
                payload.get("filterModel"),
                payload.get("search"),
                payload.get("limit", 100),
            )
            res["kind"] = "columnValues"
            res["revision"] = rev
            res["viewRequestId"] = payload.get("viewRequestId")
        elif kind == "previewStep":
            res = manager.preview_step(
                sid,
                rev,
                payload["step"],
                payload.get("offset", 0),
                payload.get("limit", 200),
            )
            current_revision = res["metadata"]["revision"]
            res["kind"] = "stepPreview"
        elif kind == "applyDraft":
            res = manager.apply_draft(
                sid,
                rev,
                payload.get("offset", 0),
                payload.get("limit", 200),
            )
            current_revision = res["metadata"]["revision"]
            res["kind"] = "planUpdated"
            res["action"] = "apply"
        elif kind == "discardDraft":
            res = manager.discard_draft(
                sid,
                rev,
                payload.get("offset", 0),
                payload.get("limit", 200),
            )
            current_revision = res["metadata"]["revision"]
            res["kind"] = "planUpdated"
            res["action"] = "discard"
        else:
            res = {"kind": "noop"}
        print(json.dumps({"rpcId": req_id, "ok": True, "result": res}), flush=True)
    except Exception as exc:
        print(json.dumps({"rpcId": req_id, "ok": False, "error": str(exc)}), flush=True)
`;

const DARK_MODERN_TOKENS = `
:root {
  --vscode-font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
  --vscode-editor-font-family: "JetBrains Mono", "Cascadia Code", "Liberation Mono", ui-monospace, monospace;
  --vscode-font-size: 13px;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-editor-background: #1f1f1f;
  --vscode-editorGroupHeader-tabsBackground: #181818;
  --vscode-sideBar-background: #181818;
  --vscode-editorWidget-background: #202020;
  --vscode-editorWidget-border: #3c3c3c;
  --vscode-menu-background: #252526;
  --vscode-menu-border: #454545;
  --vscode-menu-foreground: #cccccc;
  --vscode-menu-selectionBackground: #04395e;
  --vscode-menu-selectionForeground: #ffffff;
  --vscode-panel-border: #2b2b2b;
  --vscode-input-background: #2b2b2b;
  --vscode-input-foreground: #e6e6e6;
  --vscode-input-border: #3c3c3c;
  --vscode-input-placeholderForeground: #858585;
  --vscode-button-background: #0078d4;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #1a86d9;
  --vscode-button-secondaryBackground: #313131;
  --vscode-button-secondaryForeground: #cccccc;
  --vscode-badge-background: #4d4d4d;
  --vscode-badge-foreground: #ffffff;
  --vscode-focusBorder: #0078d4;
  --vscode-toolbar-hoverBackground: rgba(255, 255, 255, 0.08);
  --vscode-toolbar-activeBackground: rgba(255, 255, 255, 0.14);
  --vscode-list-hoverBackground: rgba(255, 255, 255, 0.05);
  --vscode-list-activeSelectionBackground: #04395e;
  --vscode-list-activeSelectionForeground: #ffffff;
  --vscode-list-inactiveSelectionBackground: rgba(255, 255, 255, 0.07);
  --vscode-list-inactiveSelectionForeground: #cccccc;
  --vscode-tab-activeBackground: #1f1f1f;
  --vscode-tab-activeForeground: #ffffff;
  --vscode-tab-inactiveForeground: #9d9d9d;
  --vscode-textLink-foreground: #4daafc;
  --vscode-textLink-activeForeground: #7cc4ff;
  --vscode-charts-blue: #3794ff;
  --vscode-charts-yellow: #ffd166;
  --vscode-terminal-ansiCyan: #20c5bd;
  --vscode-testing-iconPassed: #2ea043;
  --vscode-testing-iconFailed: #f85149;
  --vscode-widget-shadow: rgba(0, 0, 0, 0.45);
}
`;

function renderDemoHtml(opened) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Open Wrangler Demo</title>
  <link rel="stylesheet" href="/media/webview.css" />
  <style>
    ${DARK_MODERN_TOKENS}
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; overflow: hidden; background: var(--vscode-editor-background); }
    .demoShell {
      display: flex;
      flex-direction: column;
      height: 100vh;
      width: 100vw;
      overflow: hidden;
    }
    .demoWorkbench {
      flex: 1 1 auto;
      min-height: 0;
      position: relative;
    }
    .demoWorkbench #root,
    .demoWorkbench .app {
      height: 100% !important;
    }
    .demoCodeDrawer {
      flex: 0 0 auto;
      max-height: 0;
      overflow: hidden;
      background: #16181c;
      border-top: 0 solid #2b2b2b;
      transition: max-height 260ms cubic-bezier(0.22, 1, 0.36, 1), border-top-width 200ms ease;
    }
    .demoCodeDrawer.open {
      max-height: 185px;
      border-top-width: 1px;
    }
    .demoCodeHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 14px;
      background: #1b1e24;
      border-bottom: 1px solid #2b2b2b;
      font-size: 11px;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: #9d9d9d;
    }
    .demoCodeBadge {
      color: #20c5bd;
      font-weight: 600;
      text-transform: none;
      letter-spacing: 0;
      font-size: 12px;
    }
    .demoCodeBody {
      margin: 0;
      padding: 10px 16px 12px;
      font-family: var(--vscode-editor-font-family);
      font-size: 12.5px;
      line-height: 1.5;
      color: #d8dee9;
      white-space: pre;
      overflow: hidden;
    }
    .demoCodeBody .kw { color: #7cc4ff; }
    .demoCodeBody .str { color: #98e0b8; }
    .demoCodeBody .num { color: #ffd166; }
    .demoCodeBody .cmt { color: #7c8798; }
    .demoCursor {
      position: fixed;
      top: 0;
      left: 0;
      width: 22px;
      height: 22px;
      pointer-events: none;
      z-index: 99999;
      transform: translate3d(-100px, -100px, 0);
      transition: transform 340ms cubic-bezier(0.22, 1, 0.36, 1);
      filter: drop-shadow(0 2px 5px rgba(0,0,0,0.6));
    }
    .demoRipple {
      position: fixed;
      width: 28px;
      height: 28px;
      margin: -14px 0 0 -14px;
      border-radius: 999px;
      border: 2px solid #20c5bd;
      background: rgba(32, 197, 189, 0.22);
      pointer-events: none;
      z-index: 99998;
      opacity: 0;
      transform: scale(0.35);
      transition: transform 280ms ease-out, opacity 280ms ease-out;
    }
    .demoRipple.pulse {
      opacity: 1;
      transform: scale(1.2);
    }
  </style>
  <script>
    const initialOpened = ${JSON.stringify(opened)};
    function escapeHtml(text) {
      return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    function highlightPython(code) {
      return escapeHtml(code)
        .replace(/(#[^\\n]*)/g, '<span class="cmt">$1</span>')
        .replace(/('(?:[^'\\\\]|\\\\.)*')/g, '<span class="str">$1</span>')
        .replace(/\\b(def|import|as|return|if|for|in|from|raise)\\b/g, '<span class="kw">$1</span>')
        .replace(/\\b([0-9]+(?:\\.[0-9]+)?)\\b/g, '<span class="num">$1</span>');
    }
    window.__setDemoCode = (code, label) => {
      const drawer = document.getElementById("demo-code-drawer");
      const body = document.getElementById("demo-code-body");
      const badge = document.getElementById("demo-code-badge");
      if (!drawer || !body || !badge) return;
      if (!code) {
        drawer.classList.remove("open");
        return;
      }
      badge.textContent = label || "Python · Polars";
      const lines = code.trim().split("\\n");
      const tail = lines.length > 9 ? ["# ... schema checks omitted ...", ...lines.slice(-8)].join("\\n") : code.trim();
      body.innerHTML = highlightPython(tail);
      drawer.classList.add("open");
    };
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        if (message.kind === "ready") {
          setTimeout(() => {
            window.dispatchEvent(new MessageEvent("message", { data: initialOpened, origin: window.location.origin }));
          }, 25);
          return;
        }
        if (message.kind === "runtimeRequest") {
          fetch("/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(message.request)
          })
            .then((r) => r.json())
            .then((data) => {
              if (data.code) {
                const label = data.kind === "stepPreview" ? "Python · Polars (Draft preview)" : "Python · Polars (Applied)";
                window.__setDemoCode(data.code, label);
              }
              window.dispatchEvent(new MessageEvent("message", { data, origin: window.location.origin }));
            });
        }
      },
      getState() { return undefined; },
      setState() {}
    });
  </script>
</head>
<body data-fetch-block-size="200" data-fetch-column-block-size="16" data-default-column-width="178" data-insights-on-open="true" data-filter-mode="advanced">
  <div class="demoShell">
    <div class="demoWorkbench"><div id="root"></div></div>
    <section id="demo-code-drawer" class="demoCodeDrawer" aria-label="Generated Python code">
      <div class="demoCodeHeader">
        <span>Open Wrangler Code</span>
        <span id="demo-code-badge" class="demoCodeBadge">Python · Polars</span>
      </div>
      <pre id="demo-code-body" class="demoCodeBody"></pre>
    </section>
  </div>
  <svg id="demo-cursor" class="demoCursor" viewBox="0 0 24 24" fill="none">
    <path d="M5 3L19 12.2L12.1 13.7L8.9 20.5L5 3Z" fill="#ffffff" stroke="#0b1734" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>
  <div id="demo-ripple" class="demoRipple"></div>
  <script type="module" src="/media/webview.js"></script>
</body>
</html>`;
}

async function main() {
  const browser = resolveWebviewBrowserExecutable({ chromium, environment: process.env, platform: process.platform });
  const worker = spawn(pythonBin, ["-c", WORKER_SCRIPT], {
    cwd: root,
    stdio: ["pipe", "pipe", "inherit"]
  });
  const rl = createInterface({ input: worker.stdout });
  let nextRpcId = 1;
  const pending = new Map();
  let resolveReady;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.kind === "ready") {
      resolveReady(msg.opened);
      return;
    }
    const waiter = pending.get(msg.rpcId);
    if (waiter) {
      pending.delete(msg.rpcId);
      if (msg.ok) waiter.resolve(msg.result);
      else waiter.reject(new Error(msg.error));
    }
  });
  const opened = await readyPromise;
  const callWorker = (payload) =>
    new Promise((resolveFn, rejectFn) => {
      const rpcId = nextRpcId++;
      pending.set(rpcId, { resolve: resolveFn, reject: rejectFn });
      worker.stdin.write(`${JSON.stringify({ rpcId, payload })}\n`);
    });

  const mimeTypes = {
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".ttf": "font/ttf",
    ".svg": "image/svg+xml"
  };

  const server = createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    if (url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDemoHtml(opened));
      return;
    }
    if (url.startsWith("/media/")) {
      const filePath = resolve(mediaDir, url.slice("/media/".length));
      if (!filePath.startsWith(mediaDir)) {
        res.writeHead(403).end();
        return;
      }
      const data = readFileSync(filePath);
      res.writeHead(200, { "content-type": mimeTypes[extname(filePath)] ?? "application/octet-stream" });
      res.end(data);
      return;
    }
    if (url === "/rpc" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const result = await callWorker(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  const framesDir = mkdtempSync(join(tmpdir(), "ow-demo-frames-"));
  let frameIndex = 0;
  let browserInstance;
  try {
    browserInstance = await chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    const context = await browserInstance.newContext({ viewport: { width: 1200, height: 720 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForSelector(".columnCompletenessFill", { timeout: 15_000 });
    await page.waitForSelector(".numericHistogramBar", { timeout: 15_000 });
    await page.waitForTimeout(350);

    const captureFrame = async (repeat = 1) => {
      const firstPath = join(framesDir, `frame_${String(frameIndex).padStart(4, "0")}.png`);
      await page.screenshot({ path: firstPath });
      const buf = readFileSync(firstPath);
      frameIndex += 1;
      for (let i = 1; i < repeat; i++) {
        const dupPath = join(framesDir, `frame_${String(frameIndex).padStart(4, "0")}.png`);
        const { writeFileSync } = await import("node:fs");
        writeFileSync(dupPath, buf);
        frameIndex += 1;
      }
    };

    const moveCursorTo = async (locator, steps = 4) => {
      const box = await locator.boundingBox();
      if (!box) throw new Error("Missing bounding box for demo target.");
      const tx = box.x + box.width * 0.5;
      const ty = box.y + box.height * 0.5;
      await page.evaluate(
        ([x, y]) => {
          const el = document.getElementById("demo-cursor");
          if (el) el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        },
        [tx, ty]
      );
      for (let i = 0; i < steps; i++) {
        await page.waitForTimeout(95);
        await captureFrame(1);
      }
      return { tx, ty };
    };

    const clickWithRipple = async (locator) => {
      const { tx, ty } = await moveCursorTo(locator, 4);
      await page.evaluate(
        ([x, y]) => {
          const r = document.getElementById("demo-ripple");
          if (r) {
            r.style.left = `${x}px`;
            r.style.top = `${y}px`;
            r.classList.remove("pulse");
            void r.offsetWidth;
            r.classList.add("pulse");
          }
        },
        [tx, ty]
      );
      await captureFrame(2);
      await locator.click();
      await page.waitForTimeout(180);
      await page.evaluate(() => document.getElementById("demo-ripple")?.classList.remove("pulse"));
      await captureFrame(2);
    };

    // Select revenue cell + open Column profiles inspector for Act 1
    await page.locator('td[data-grid-row="0"][data-grid-column="2"]').click();
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: "Column profiles" }).click();
    await page.waitForSelector(".summaryStatGrid", { timeout: 10_000 });
    await page.waitForTimeout(300);

    // Act 1: Explore & Profile (1.8s at 10fps = 18 frames)
    await captureFrame(18);

    // Hover a histogram bin in the inspector to show interactive tooltip
    const histHit = page.locator(".summaryDistributionChart .numericHistogramHitTarget");
    const histBox = await histHit.boundingBox();
    if (histBox) {
      await page.mouse.move(histBox.x + histBox.width * 0.25, histBox.y + histBox.height * 0.5);
      await page.evaluate(
        ([x, y]) => {
          const el = document.getElementById("demo-cursor");
          if (el) el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        },
        [histBox.x + histBox.width * 0.25, histBox.y + histBox.height * 0.5]
      );
      await page.waitForTimeout(200);
      await captureFrame(10);
      await page.mouse.move(histBox.x + histBox.width * 0.55, histBox.y + histBox.height * 0.5);
      await page.evaluate(
        ([x, y]) => {
          const el = document.getElementById("demo-cursor");
          if (el) el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        },
        [histBox.x + histBox.width * 0.55, histBox.y + histBox.height * 0.5]
      );
      await page.waitForTimeout(200);
      await captureFrame(8);
    }

    // Act 2: Click a category bar right in the market column header to filter live
    const nordicsBtn = page.locator('th[data-column="market"] .categoryMiniRow.interactive').first();
    await clickWithRipple(nordicsBtn);
    await page.waitForSelector(".viewFilterBar", { timeout: 10_000 });
    await page.waitForTimeout(350);
    await captureFrame(18);

    // Close the side panel so the grid + added column + code drawer shine cleanly
    await clickWithRipple(page.getByRole("button", { name: "Column profiles" }));
    await page.waitForTimeout(150);

    // Act 3: Add step -> Formula column -> Preview changes
    await clickWithRipple(page.getByRole("button", { name: "Add step" }));
    await page.waitForSelector('[role="dialog"]', { timeout: 10_000 });
    await page.waitForTimeout(200);
    await captureFrame(10);

    const searchOp = page.locator('[role="dialog"] input[type="search"], [role="dialog"] input[placeholder*="Search"]');
    if ((await searchOp.count()) > 0) {
      await searchOp.first().fill("Formula");
      await page.waitForTimeout(180);
      await captureFrame(6);
    }
    const formulaOp = page.locator('[role="dialog"] button', { hasText: /Formula column/i }).first();
    await clickWithRipple(formulaOp);
    await page.waitForTimeout(200);

    // Fill Formula column form: revenue * 1.15 -> projected_revenue
    const selects = page.locator('[role="dialog"] select');
    const selectCount = await selects.count();
    for (let i = 0; i < selectCount; i++) {
      const sel = selects.nth(i);
      const options = await sel.locator("option").allTextContents();
      if (options.some((t) => t.includes("revenue"))) {
        const val = await sel.locator("option", { hasText: "revenue" }).first().getAttribute("value");
        if (val) await sel.selectOption(val);
      } else if (options.some((t) => /multiply|\*/i.test(t))) {
        const val = await sel
          .locator("option", { hasText: /multiply|\*/i })
          .first()
          .getAttribute("value");
        if (val) await sel.selectOption(val);
      }
    }
    const dialogInputs = page.locator(
      '[role="dialog"] input:not([type="search"]):not([type="checkbox"]):not([type="radio"])'
    );
    const inputCount = await dialogInputs.count();
    for (let i = 0; i < inputCount; i++) {
      const inp = dialogInputs.nth(i);
      const label = (
        (await inp.getAttribute("aria-label")) ??
        (await inp.getAttribute("placeholder")) ??
        ""
      ).toLowerCase();
      const id = await inp.getAttribute("id");
      const labelText = id
        ? (
            (await page
              .locator(`label[for="${id}"]`)
              .textContent()
              .catch(() => "")) ?? ""
          ).toLowerCase()
        : "";
      const combined = `${label} ${labelText}`;
      if (combined.includes("new") || combined.includes("output") || combined.includes("column name")) {
        await inp.fill("projected_revenue");
      } else if (combined.includes("value") || combined.includes("number") || combined.includes("right")) {
        await inp.fill("1.15");
      }
    }
    await page.waitForTimeout(200);
    await captureFrame(10);

    const previewBtn = page.getByRole("button", { name: /Preview changes/i });
    await clickWithRipple(previewBtn);
    await page.waitForSelector(".draftReview", { timeout: 10_000 });
    await page.waitForSelector('th[data-column="projected_revenue"] .numericHistogramBar', { timeout: 10_000 });
    await page.waitForTimeout(450);

    // Act 4: Admire live diff + emerald added column + clean generated Polars code (2.8s)
    await captureFrame(28);

    // Act 5: Apply step!
    const applyBtn = page.getByRole("button", { name: "Apply step", exact: true });
    await clickWithRipple(applyBtn);
    await page.waitForSelector(".toolbarPlan", { timeout: 10_000 });
    await page.waitForSelector('th[data-column="projected_revenue"] .numericHistogramBar', { timeout: 10_000 });
    await page.waitForTimeout(400);

    // Move cursor gently off to rest and hold final clean state (2.2s)
    await page.evaluate(() => {
      const el = document.getElementById("demo-cursor");
      if (el) el.style.transform = "translate3d(1250px, 760px, 0)";
    });
    await page.waitForTimeout(250);
    await captureFrame(22);

    // Encode crisp 2-pass GIF with ffmpeg
    mkdirSync(dirname(outputGif), { recursive: true });
    const palette = join(framesDir, "palette.png");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate",
        "10",
        "-i",
        join(framesDir, "frame_%04d.png"),
        "-vf",
        "scale=960:-1:flags=lanczos,palettegen=max_colors=192:stats_mode=diff",
        palette
      ],
      { stdio: "inherit" }
    );
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate",
        "10",
        "-i",
        join(framesDir, "frame_%04d.png"),
        "-i",
        palette,
        "-lavfi",
        "scale=960:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle",
        "-loop",
        "0",
        outputGif
      ],
      { stdio: "inherit" }
    );
    const sizeKb = Math.round(statSync(outputGif).size / 1024);
    console.log(`Captured ${outputGif} (${frameIndex} frames, ${sizeKb} KB)`);
  } finally {
    await browserInstance?.close();
    server.close();
    worker.kill();
    rmSync(framesDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
