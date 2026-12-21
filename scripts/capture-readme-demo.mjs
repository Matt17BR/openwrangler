import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { resolveAndPreflightAcceptancePython } from "./packaged-python-preflight.mjs";
import { PUBLIC_MEDIA_MAX_FILE_BYTES } from "./public-media-contract.mjs";
import { createWebviewBrowserIsolation, resolveWebviewBrowserExecutable } from "./webview-browser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = resolve(root, "tmp", "readme-demo");
const outDir = resolve(root, "docs", "images", "readme");
const python = resolveAndPreflightAcceptancePython({
  profile: "visual",
  repositoryRoot: root,
  environment: process.env,
  platform: process.platform
});
const browserExecutable = resolveWebviewBrowserExecutable({ chromium });
const browserIsolation = createWebviewBrowserIsolation({
  workspaceTmp: resolve(root, "tmp"),
  rootPrefix: "readme-demo-browser-",
  aliasPrefix: "ow-demo-"
});

const VIEWPORT_WIDTH = 1360;
const VIEWPORT_HEIGHT = 720;
const GIF_WIDTH = 960;
const GIF_FPS = 10;

mkdirSync(tmpDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const datasetPath = resolve(tmpDir, "orders.csv");
writeSyntheticOrdersCsv(datasetPath);

function writeSyntheticOrdersCsv(path) {
  const markets = ["Benelux", "Nordics", "Iberia", "DACH", "France", "Italy", "UK & Ireland"];
  const marketWeights = [0.22, 0.18, 0.15, 0.14, 0.12, 0.11, 0.08];
  const segments = ["Enterprise", "Mid-Market", "Growth", "Self-Serve"];
  const rows = ["order_id,market,segment,revenue,margin_pct,active"];
  let seed = 42071;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const pickWeighted = (items, weights) => {
    const target = rand();
    let total = 0;
    for (let i = 0; i < items.length; i += 1) {
      total += weights[i];
      if (target <= total) return items[i];
    }
    return items[items.length - 1];
  };
  for (let i = 0; i < 240; i += 1) {
    const orderId = 2400001 + i;
    const market = pickWeighted(markets, marketWeights);
    const segment = segments[Math.floor(rand() * segments.length)];
    // Right-skewed revenue distribution so linear vs log histogram scale looks compelling.
    const rawRev = Math.exp(6.1 + rand() * 3.1);
    const revenue = rand() < 0.11 ? "" : (Math.round(rawRev * 100) / 100).toFixed(2);
    const margin = (Math.round((14 + rand() * 44) * 10) / 10).toFixed(1);
    const active = rand() < 0.81 ? "true" : "false";
    rows.push(`${orderId},${market},${segment},${revenue},${margin},${active}`);
  }
  writeFileSync(path, `${rows.join("\n")}\n`, "utf8");
}

function startPythonRuntime() {
  const serverScript = [
    "import json, sys",
    "from openwrangler_runtime.session import SessionManager",
    "from openwrangler_runtime.server import dispatch",
    "manager = SessionManager()",
    "for line in sys.stdin:",
    "    msg = json.loads(line)",
    "    req_id = msg.get('id')",
    "    try:",
    "        result = dispatch(manager, msg['request'])",
    "        sys.stdout.write(json.dumps({'id': req_id, 'ok': True, 'result': result}) + '\\n')",
    "    except Exception as exc:",
    "        sys.stdout.write(json.dumps({'id': req_id, 'ok': False, 'error': str(exc)}) + '\\n')",
    "    sys.stdout.flush()"
  ].join("\n");
  const child = spawn(python, ["-u", "-c", serverScript], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PYTHONPATH: resolve(root, "python") }
  });
  let nextId = 1;
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const parsed = JSON.parse(line);
    const entry = pending.get(parsed.id);
    if (!entry) return;
    pending.delete(parsed.id);
    if (parsed.ok) entry.resolve(parsed.result);
    else entry.reject(new Error(parsed.error));
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    if (text.trim()) process.stderr.write(`[runtime] ${text}`);
  });
  return {
    request(request) {
      return new Promise((resolveReq, rejectReq) => {
        const id = nextId++;
        pending.set(id, { resolve: resolveReq, reject: rejectReq });
        child.stdin.write(`${JSON.stringify({ id, request })}\n`);
      });
    },
    close() {
      child.kill();
    }
  };
}

function themeCss() {
  return `:root {
    --vscode-foreground: #d4d4d4;
    --vscode-descriptionForeground: #a8a8a8;
    --vscode-editor-background: #1e1e1e;
    --vscode-editorGroupHeader-tabsBackground: #252526;
    --vscode-sideBar-background: #181818;
    --vscode-panel-border: #3c3c3c;
    --vscode-input-background: #313131;
    --vscode-input-foreground: #f0f0f0;
    --vscode-button-background: #0e639c;
    --vscode-button-foreground: #ffffff;
    --vscode-button-hoverBackground: #1177bb;
    --vscode-badge-background: #4d4d4d;
    --vscode-badge-foreground: #ffffff;
    --vscode-focusBorder: #007fd4;
    --vscode-scrollbarSlider-background: #79797966;
    --vscode-scrollbarSlider-hoverBackground: #646464b3;
    --vscode-scrollbarSlider-activeBackground: #bfbfbf66;
    --vscode-list-activeSelectionBackground: #04395e;
    --vscode-list-activeSelectionForeground: #ffffff;
    --vscode-notifications-background: #252526;
    --vscode-notifications-border: #3c3c3c;
    --vscode-inputOption-activeBackground: #007fd466;
    --vscode-inputOption-activeBorder: #007fd4;
    --vscode-editor-findMatchBackground: #515c6a;
    --vscode-editor-findMatchBorder: #74879f;
    --vscode-editor-findMatchHighlightBackground: #ea5c0055;
    --vscode-editor-findMatchHighlightBorder: transparent;
    --vscode-font-family: "Liberation Sans", Arial, sans-serif;
    --vscode-editor-font-family: "Liberation Mono", monospace;
    font-kerning: none;
    font-optical-sizing: none;
    font-variant-ligatures: none;
    font-synthesis: none;
  }
  html, body, #root, .app {
    height: 100%;
    margin: 0;
    overflow: hidden;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
  }
  #ow-demo-cursor {
    position: fixed;
    left: 0;
    top: 0;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: rgba(55, 148, 255, 0.28);
    border: 2px solid rgba(55, 148, 255, 0.92);
    box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.35);
    pointer-events: none;
    transform: translate(-9px, -9px) scale(1);
    opacity: 0;
    transition: transform 90ms ease-out, opacity 120ms ease-out;
    z-index: 99999;
  }
  #ow-demo-cursor.visible { opacity: 1; }
  #ow-demo-cursor.pressed { transform: translate(-9px, -9px) scale(0.72); background: rgba(55, 148, 255, 0.62); }
  #ow-demo-code-drawer {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 240px;
    border-top: 1px solid #3c3c3c;
    background: #1e1e1e;
    display: flex;
    flex-direction: column;
    transform: translateY(100%);
    transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    z-index: 40;
    box-shadow: 0 -8px 28px rgba(0, 0, 0, 0.45);
  }
  #ow-demo-code-drawer.open { transform: translateY(0); }
  #ow-demo-code-header {
    height: 28px;
    padding: 0 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: "Liberation Sans", Arial, sans-serif;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #cccccc;
    background: #252526;
    border-bottom: 1px solid #3c3c3c;
  }
  #ow-demo-code-header .badge {
    margin-left: auto;
    color: #3794ff;
    font-weight: 600;
    text-transform: none;
    letter-spacing: 0;
  }
  #ow-demo-code-frame {
    flex: 1 1 auto;
    border: 0;
    width: 100%;
    height: 100%;
    background: #1e1e1e;
  }`;
}

function writeHarnessFiles() {
  const mainHtml = resolve(tmpDir, "demo.html");
  const codeHtml = resolve(tmpDir, "code-preview.html");
  writeFileSync(
    mainHtml,
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Open Wrangler Demo</title>
  <link rel="stylesheet" href="../../media/webview.css" />
  <style>${themeCss()}</style>
  <script>
    window.openWranglerMessages = [];
    window.openWranglerDispatchHost = (payload) => {
      window.dispatchEvent(new MessageEvent("message", { data: payload, origin: window.location.origin }));
    };
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        window.openWranglerMessages.push(message);
        if (window.__owBridge) {
          void window.__owBridge(message);
        }
      },
      getState() { return undefined; },
      setState() {}
    });
  </script>
</head>
<body data-fetch-block-size="200" data-insights-on-open="true" data-default-column-width="155">
  <div id="root"></div>
  <div id="ow-demo-code-drawer" aria-hidden="true">
    <div id="ow-demo-code-header">
      <span>Open Wrangler Code</span>
      <span class="badge">Python · Polars</span>
    </div>
    <iframe id="ow-demo-code-frame" src="./code-preview.html" title="Generated code preview"></iframe>
  </div>
  <div id="ow-demo-cursor"></div>
  <script type="module" src="../../media/webview.js"></script>
</body>
</html>`,
    "utf8"
  );
  writeFileSync(
    codeHtml,
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Code preview</title>
  <style>
    ${themeCss()}
    .cm-editor { font-size: 12px; }
  </style>
  <script>
    window.__owCodePending = null;
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        if (message.kind === "ready" && window.__owCodePending) {
          const payload = window.__owCodePending;
          window.__owCodePending = null;
          window.dispatchEvent(new MessageEvent("message", { data: payload, origin: window.location.origin }));
        }
      }
    });
    window.addEventListener("message", (event) => {
      if (event.data && event.data.kind === "setDemoCode") {
        const payload = {
          kind: "codePreview",
          inspection: null,
          bufferId: "00000000-0000-4000-8000-000000000001",
          bufferVersion: 1,
          bufferInvalid: false,
          code: event.data.code,
          editable: false,
          runtimeIdentity: {
            runtimeLanguage: "python",
            dataframeFlavor: "polars",
            codeDialect: "python.polars"
          }
        };
        const scrollToTransform = () => {
          const scroller = document.querySelector(".cm-scroller");
          if (scroller) {
            scroller.scrollTop = scroller.scrollHeight;
          }
        };
        if (document.querySelector(".cm-content")) {
          window.dispatchEvent(new MessageEvent("message", { data: payload, origin: window.location.origin }));
          setTimeout(scrollToTransform, 120);
          setTimeout(scrollToTransform, 360);
        } else {
          window.__owCodePending = payload;
          setTimeout(scrollToTransform, 240);
          setTimeout(scrollToTransform, 480);
        }
      }
    });
  </script>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="../../media/codePreview.js"></script>
</body>
</html>`,
    "utf8"
  );
  return mainHtml;
}

class FrameRecorder {
  constructor(page, dir) {
    this.page = page;
    this.dir = dir;
    this.index = 0;
    this.cursor = { x: VIEWPORT_WIDTH / 2, y: VIEWPORT_HEIGHT / 2 };
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }

  async snap(count = 1) {
    const file = resolve(this.dir, `frame-${String(this.index).padStart(4, "0")}.png`);
    await this.page.screenshot({ path: file, type: "png", animations: "allow" });
    this.index += 1;
    for (let i = 1; i < count; i += 1) {
      const dup = resolve(this.dir, `frame-${String(this.index).padStart(4, "0")}.png`);
      writeFileSync(dup, readFileSync(file));
      this.index += 1;
    }
  }

  async moveCursorTo(targetX, targetY, steps = 5) {
    await this.page.evaluate(() => {
      document.getElementById("ow-demo-cursor")?.classList.add("visible");
    });
    const startX = this.cursor.x;
    const startY = this.cursor.y;
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const eased = 1 - (1 - t) ** 3;
      const x = startX + (targetX - startX) * eased;
      const y = startY + (targetY - startY) * eased;
      await this.page.mouse.move(x, y);
      await this.page.evaluate(
        ([cx, cy]) => {
          const el = document.getElementById("ow-demo-cursor");
          if (el) {
            el.style.left = `${cx}px`;
            el.style.top = `${cy}px`;
          }
        },
        [x, y]
      );
      await this.snap(1);
    }
    this.cursor = { x: targetX, y: targetY };
  }

  async moveAndClick(locator, { moveSteps = 5, holdAfter = 8 } = {}) {
    const box = await locator.boundingBox();
    if (!box) throw new Error("Target locator has no bounding box.");
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await this.moveCursorTo(cx, cy, moveSteps);
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.add("pressed"));
    await this.snap(1);
    await locator.click();
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.remove("pressed"));
    await this.page.waitForTimeout(180);
    await this.snap(holdAfter);
  }

  encodeGif(outputPath) {
    const palettePath = resolve(this.dir, "palette.png");
    const inputPattern = resolve(this.dir, "frame-%04d.png");
    const baseFilter = `fps=${GIF_FPS},scale=${GIF_WIDTH}:-1:flags=lanczos`;
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-framerate",
        String(GIF_FPS),
        "-i",
        inputPattern,
        "-vf",
        `${baseFilter},palettegen=max_colors=128:stats_mode=diff`,
        palettePath
      ],
      { stdio: "inherit" }
    );
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-framerate",
        String(GIF_FPS),
        "-i",
        inputPattern,
        "-i",
        palettePath,
        "-lavfi",
        `${baseFilter}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
        "-loop",
        "0",
        outputPath
      ],
      { stdio: "inherit" }
    );
    const bytes = statSync(outputPath).size;
    console.log(`Encoded ${outputPath} (${(bytes / 1024).toFixed(1)} KB, ${this.index} frames)`);
    if (bytes > PUBLIC_MEDIA_MAX_FILE_BYTES) {
      throw new Error(`${outputPath} exceeded ${PUBLIC_MEDIA_MAX_FILE_BYTES} bytes (${bytes} bytes).`);
    }
  }
}

async function openSessionPage(browser, mainHtml, runtime) {
  const page = await browser.newPage();
  await page.setViewportSize({ width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT });
  let latestCode = "";
  let sessionId = "";
  let revision = 0;
  let initialOpenSent = false;

  await page.exposeFunction("__owBridge", async (message) => {
    if (message.kind === "ready" && !initialOpenSent) {
      initialOpenSent = true;
      const opened = await runtime.request({
        kind: "openSession",
        source: { kind: "file", label: "orders.csv", path: datasetPath },
        backend: "polars",
        pageSize: 200,
        mode: "editing",
        columnOffset: 0,
        columnLimit: 16
      });
      sessionId = opened.metadata.sessionId;
      revision = opened.metadata.revision;
      opened.offeredViewContextId = "snapshot:demo-initial";
      await page.evaluate((payload) => window.openWranglerDispatchHost(payload), opened);
      return;
    }
    if (message.kind === "runtimeRequest") {
      try {
        const forwarded = {
          ...message.request,
          ...(sessionId && message.request.sessionId === undefined ? { sessionId } : {}),
          ...(message.request.revision === undefined ? { revision } : {})
        };
        const result = await runtime.request(forwarded);
        if (typeof result.revision === "number") {
          revision = result.revision;
        }
        if (typeof result.code === "string" && result.code.trim()) {
          latestCode = result.code;
        }
        await page.evaluate((payload) => window.openWranglerDispatchHost(payload), result);
      } catch (error) {
        const errPayload = {
          kind: "error",
          code: "demo_runtime_error",
          message: error instanceof Error ? error.message : String(error),
          ...(sessionId ? { sessionId } : {})
        };
        await page.evaluate((payload) => window.openWranglerDispatchHost(payload), errPayload);
      }
    }
  });

  await page.goto(pathToFileURL(mainHtml).href, { waitUntil: "load" });
  await page.locator('[role="grid"]').waitFor();
  await page.locator(".schemaRailItem").first().waitFor();
  await page.locator(".numericHistogram").first().waitFor();
  await page.locator(".schemaHealthTrack").first().waitFor();
  await page.waitForTimeout(450);

  return { page, getLatestCode: () => latestCode };
}

async function recordExploreGif(browser, mainHtml) {
  const runtime = startPythonRuntime();
  const { page } = await openSessionPage(browser, mainHtml, runtime);
  const recorder = new FrameRecorder(page, resolve(tmpDir, "frames-explore"));
  try {
    // 1. Resting workbench hero view
    await recorder.snap(10);

    // 2. Select revenue in Schema Rail -> subtle inline value bars appear
    await recorder.moveAndClick(page.locator(".schemaRailItem", { hasText: "revenue" }), {
      moveSteps: 6,
      holdAfter: 9
    });

    // 3. Resize header profile categories vertically from 2 -> 5 rows
    const slider = page.locator(".headerProfileResizeHandle").first();
    const sBox = await slider.boundingBox();
    if (!sBox) throw new Error("Header profile resize handle not found.");
    await recorder.moveCursorTo(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2, 5);
    await page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.add("pressed"));
    await page.mouse.down();
    for (const dy of [24, 48, 72]) {
      await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2 + dy);
      await page.evaluate(
        ([cx, cy]) => {
          const el = document.getElementById("ow-demo-cursor");
          if (el) {
            el.style.left = `${cx}px`;
            el.style.top = `${cy}px`;
          }
        },
        [sBox.x + sBox.width / 2, sBox.y + sBox.height / 2 + dy]
      );
      await page.waitForTimeout(100);
      await recorder.snap(2);
    }
    await page.mouse.up();
    await page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.remove("pressed"));
    await page.waitForTimeout(200);
    await recorder.snap(10);

    // 4. Open Actionable Right Inspector (Column profiles)
    await recorder.moveAndClick(page.getByRole("button", { name: /Column profiles/i }), {
      moveSteps: 5,
      holdAfter: 9
    });

    // 5. Toggle histogram scale Linear -> Log inside right inspector
    await recorder.moveAndClick(page.locator(".numericHistogramScaleToggle button", { hasText: "Log" }), {
      moveSteps: 5,
      holdAfter: 10
    });

    // 6. Click Benelux category in market header to filter live
    await recorder.moveAndClick(page.locator("button.categoryMiniRow", { hasText: "Benelux" }).first(), {
      moveSteps: 6,
      holdAfter: 4
    });
    await page.waitForTimeout(450);
    await recorder.snap(12);

    recorder.encodeGif(resolve(outDir, "workbench-explore.gif"));
  } finally {
    await page.close();
    runtime.close();
  }
}

async function recordCleanGif(browser, mainHtml) {
  const runtime = startPythonRuntime();
  const { page, getLatestCode } = await openSessionPage(browser, mainHtml, runtime);
  const recorder = new FrameRecorder(page, resolve(tmpDir, "frames-clean"));
  try {
    // Prepare state: select revenue and open Actionable Right Inspector showing Quick Transforms
    await page.locator(".schemaRailItem", { hasText: "revenue" }).click();
    await page.getByRole("button", { name: /Column profiles/i }).click();
    await page.locator(".summaryQuickTransforms").waitFor();
    await page.waitForTimeout(350);

    // 1. Start showing revenue completeness + 1-click Quick Transforms
    await recorder.snap(10);

    // 2. Click Formula column Quick Transform
    await recorder.moveAndClick(page.locator(".quickTransformButton", { hasText: "Formula column" }), {
      moveSteps: 6,
      holdAfter: 7
    });

    // 3. Configure Formula column: projected_revenue = revenue * 1.15
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const leftSelect = dialog.getByRole("combobox", { name: "Left column" });
    if ((await leftSelect.count()) > 0) {
      const options = await leftSelect
        .locator("option")
        .evaluateAll((els) => els.map((el) => ({ value: el.value, text: el.textContent?.trim() ?? "" })));
      const revenueOpt = options.find((opt) => /revenue/i.test(opt.text));
      if (revenueOpt) {
        await leftSelect.selectOption(revenueOpt.value);
      }
    }
    const opSelect = dialog.getByRole("combobox", { name: "Operator" });
    await opSelect.selectOption("multiply");
    const valInput = dialog.getByRole("spinbutton", { name: "Numeric value" });
    await valInput.fill("1.15");
    const newColInput = dialog.getByRole("textbox", { name: "New column" });
    await newColInput.fill("projected_revenue");
    await recorder.snap(4);

    // 4. Preview changes -> close right inspector so Schema Rail +NEW and Floating Draft Action Dock share the canvas cleanly
    await recorder.moveAndClick(dialog.getByRole("button", { name: "Preview changes", exact: true }), {
      moveSteps: 5,
      holdAfter: 3
    });
    await page.locator(".draftReviewFloatingDock").waitFor();
    const closePanel = page.getByRole("button", { name: "Close panel" });
    if (await closePanel.isVisible().catch(() => false)) {
      await closePanel.click();
      await page.waitForTimeout(220);
    }
    const schemaToggle = page.getByRole("button", { name: "Toggle schema rail", exact: true });
    if ((await schemaToggle.count()) > 0 && (await schemaToggle.getAttribute("aria-expanded")) === "false") {
      await schemaToggle.click();
      await page.waitForTimeout(220);
    }
    await page
      .waitForFunction(() => !document.body.textContent?.includes("Profiling\u2026"), null, { timeout: 6000 })
      .catch(() => {});
    await page.waitForTimeout(250);
    await recorder.snap(16);

    // 5. Apply step
    await recorder.moveAndClick(page.getByRole("button", { name: "Apply step", exact: true }), {
      moveSteps: 5,
      holdAfter: 2
    });
    await page
      .waitForFunction(() => !document.body.textContent?.includes("Profiling\u2026"), null, { timeout: 6000 })
      .catch(() => {});
    await page.waitForTimeout(250);
    await recorder.snap(8);

    // 6. Reveal generated readable Polars Python code in split code-preview pane
    const generatedCode = getLatestCode();
    if (!generatedCode.trim()) throw new Error("Expected generated Polars code after Apply step.");
    await page.evaluate((code) => {
      const iframe = document.getElementById("ow-demo-code-frame");
      iframe?.contentWindow?.postMessage({ kind: "setDemoCode", code }, window.location.origin);
      document.getElementById("ow-demo-code-drawer")?.classList.add("open");
    }, generatedCode);
    await page.waitForTimeout(700);
    await recorder.snap(20);

    recorder.encodeGif(resolve(outDir, "workbench-clean.gif"));
  } finally {
    await page.close();
    runtime.close();
  }
}

const mainHtml = writeHarnessFiles();
const browser = await chromium.launchPersistentContext(browserIsolation.createProfile("readme-demo"), {
  ...(browserExecutable.explicitOverride ? { executablePath: browserExecutable.executablePath } : {}),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--allow-file-access-from-files"],
  env: browserIsolation.childEnvironment,
  timeout: 30_000
});

try {
  await recordExploreGif(browser, mainHtml);
  await recordCleanGif(browser, mainHtml);
} finally {
  try {
    await browser.close();
  } finally {
    browserIsolation.cleanup();
  }
}
