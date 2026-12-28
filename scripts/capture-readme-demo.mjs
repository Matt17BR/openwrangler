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
const GIF_WIDTH = VIEWPORT_WIDTH;
const GIF_FPS = 10;

mkdirSync(tmpDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const datasetPath = resolve(tmpDir, "orders.csv");
writeSyntheticOrdersCsv(datasetPath);

function writeSyntheticOrdersCsv(path) {
  const markets = ["Benelux", "Nordics", "Iberia", "DACH", "France", "Italy", "UK & Ireland"];
  const marketCodes = {
    Benelux: "BEN",
    Nordics: "NOR",
    Iberia: "IBE",
    "UK & Ireland": "UKI",
    DACH: "DAC",
    France: "FRA",
    Italy: "ITA"
  };
  const marketWeights = [0.22, 0.18, 0.15, 0.14, 0.12, 0.11, 0.08];
  const segments = ["Enterprise", "Mid-Market", "Growth", "Self-Serve"];
  const segmentCodes = {
    Enterprise: "ENT",
    "Mid-Market": "MID",
    Growth: "GRO",
    "Self-Serve": "SELF"
  };
  const rows = ["order_id,account_code,market,segment,revenue,margin_pct,active"];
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
    const segment = i === 0 ? "Enterprise" : i === 1 ? "Mid-Market" : segments[Math.floor(rand() * segments.length)];
    const accountCode = `${marketCodes[market]}-${segmentCodes[segment]}-${orderId}`;
    const accountCell = i >= 6 && i % 47 === 0 ? `"  ${accountCode}  "` : accountCode;
    // Right-skewed revenue distribution so linear vs log histogram scale looks compelling.
    const rawRev = Math.exp(6.1 + rand() * 3.1);
    const revenueNumber = Math.round(rawRev * 100) / 100;
    const revenue = rand() < 0.11 ? "" : revenueNumber.toFixed(2);
    const marginValue = revenue
      ? Math.max(5, Math.min(65, 70 - 4.5 * Math.log(revenueNumber) + (rand() - 0.5) * 12))
      : 14 + rand() * 44;
    const margin = (Math.round(marginValue * 10) / 10).toFixed(1);
    const active = rand() < 0.81 ? "true" : "false";
    rows.push(`${orderId},${accountCell},${market},${segment},${revenue},${margin},${active}`);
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
  html, body {
    height: 100%;
    margin: 0;
    overflow: hidden;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
  }
  #ow-demo-shell {
    display: flex;
    width: 100%;
    height: 100%;
    background: #1e1e1e;
  }
  #ow-demo-workbench {
    flex: 1 1 auto;
    min-width: 0;
    height: 100%;
    overflow: hidden;
  }
  #ow-demo-workbench #root,
  #ow-demo-workbench .app {
    height: 100%;
    margin: 0;
    overflow: hidden;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
  }
  #ow-demo-editor {
    flex: 0 0 430px;
    width: 430px;
    min-width: 0;
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-left: 1px solid #2b2b2b;
    background: #1e1e1e;
    transition: flex-basis 220ms cubic-bezier(0.22, 1, 0.36, 1), width 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease-out;
  }
  #ow-demo-editor > * {
    width: 430px;
    min-width: 430px;
  }
  #ow-demo-shell.code-hidden #ow-demo-editor {
    flex-basis: 0;
    width: 0;
    opacity: 0;
    border-left: 0;
    pointer-events: none;
  }
  .demo-editor-tabbar {
    height: 35px;
    flex: 0 0 35px;
    display: flex;
    align-items: stretch;
    background: #252526;
    border-bottom: 1px solid #1c1c1c;
  }
  .demo-editor-tab {
    display: flex;
    align-items: center;
    gap: 7px;
    height: 35px;
    padding: 0 10px 0 12px;
    background: #1e1e1e;
    border-top: 1px solid #007fd4;
    color: #ffffff;
    font: 12px/1.2 "Liberation Sans", Arial, sans-serif;
    max-width: 260px;
  }
  .demo-editor-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    border-radius: 2px;
    background: #3572a5;
    color: #ffffff;
    font: 700 8.5px/1 "Liberation Sans", Arial, sans-serif;
    letter-spacing: 0.02em;
  }
  .demo-editor-tab-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .demo-editor-tab-close {
    margin-left: auto;
    color: #c5c5c5;
    font-size: 14px;
    line-height: 1;
  }
  .demo-editor-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    padding: 0 10px;
    color: #969696;
    font: 14px/1 "Liberation Sans", Arial, sans-serif;
  }
  .demo-editor-breadcrumbs {
    flex: 0 0 22px;
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 0 14px;
    color: #a9a9a9;
    font: 11px/1 "Liberation Sans", Arial, sans-serif;
    background: #1e1e1e;
  }
  .demo-breadcrumb-sep { color: #6f6f6f; }
  .demo-editor-body {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    background: #1e1e1e;
  }
  .demo-code {
    height: 100%;
    padding: 8px 54px 14px 0;
    overflow: hidden;
    font: 11.5px/1.62 "Liberation Mono", "DejaVu Sans Mono", monospace;
    color: #d4d4d4;
    tab-size: 4;
  }
  .demo-code-line {
    display: flex;
    align-items: flex-start;
  }
  .demo-line-no {
    flex: 0 0 40px;
    padding-right: 12px;
    text-align: right;
    color: #858585;
    user-select: none;
  }
  .demo-line-text {
    flex: 1 1 auto;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .tok-keyword { color: #569cd6; }
  .tok-string { color: #ce9178; }
  .tok-comment { color: #6a9955; }
  .tok-number { color: #b5cea8; }
  .tok-function { color: #dcdcaa; }
  .tok-type { color: #9cdcfe; }
  .demo-minimap {
    position: absolute;
    top: 8px;
    right: 5px;
    bottom: 8px;
    width: 42px;
    display: flex;
    flex-direction: column;
    gap: 1px;
    overflow: hidden;
    opacity: 0.72;
    pointer-events: none;
  }
  .demo-minimap-line {
    height: 2px;
    flex: 0 0 2px;
    background: #5a5a5a;
    border-radius: 1px;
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
  #ow-demo-cursor.pressed { transform: translate(-9px, -9px) scale(0.72); background: rgba(55, 148, 255, 0.62); }`;
}

function writeHarnessFiles() {
  const mainHtml = resolve(tmpDir, "demo.html");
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
    window.__owEscapeCode = function(value) {
      return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    };
    window.__owHighlightCodeLine = function(line, filename) {
      const isR = /\\.R$/i.test(filename);
      const keywordPattern = isR
        ? /^(?:function|if|else|return|library|require|for|while|in|next|break|TRUE|FALSE|NULL|NA|Inf|NaN)\\b/
        : /^(?:def|return|if|elif|else|for|while|in|import|from|as|and|or|not|is|None|True|False|lambda|with|try|except|finally|raise|pass|continue|break|yield|class|async|await)\\b/;
      const modulePattern = /^(?:pl|pd|df|duckdb|dplyr)\\b/;
      let output = "";
      let index = 0;
      while (index < line.length) {
        const remainder = line.slice(index);
        const character = line[index];
        if (character === "#") {
          output += '<span class="tok-comment">' + window.__owEscapeCode(remainder) + "</span>";
          break;
        }
        if (character === '"' || character === "'") {
          const quote = character;
          let cursor = index + 1;
          while (cursor < line.length) {
            if (line[cursor] === "\\\\") {
              cursor += 2;
              continue;
            }
            if (line[cursor] === quote) {
              cursor += 1;
              break;
            }
            cursor += 1;
          }
          output += '<span class="tok-string">' + window.__owEscapeCode(line.slice(index, cursor)) + "</span>";
          index = cursor;
          continue;
        }
        if (isR && remainder.startsWith("<-")) {
          output += '<span class="tok-keyword">&lt;-</span>';
          index += 2;
          continue;
        }
        const numberMatch = /^\\d+(?:\\.\\d+)?/.exec(remainder);
        if (numberMatch) {
          output += '<span class="tok-number">' + numberMatch[0] + "</span>";
          index += numberMatch[0].length;
          continue;
        }
        const wordMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(remainder);
        if (wordMatch) {
          const word = wordMatch[0];
          const after = remainder.slice(word.length);
          let className = "";
          if (keywordPattern.test(word)) className = "tok-keyword";
          else if (modulePattern.test(word)) className = "tok-type";
          else if (/^\\s*\\(/.test(after)) className = "tok-function";
          const escaped = window.__owEscapeCode(word);
          output += className ? '<span class="' + className + '">' + escaped + "</span>" : escaped;
          index += word.length;
          continue;
        }
        output += window.__owEscapeCode(character);
        index += 1;
      }
      return output;
    };
    window.__owSetGeneratedCode = function(code, filename) {
      const title = filename || "Generated Code.py";
      const titleNode = document.getElementById("ow-demo-code-tab-title");
      const iconNode = document.getElementById("ow-demo-code-icon");
      if (titleNode) titleNode.textContent = title;
      if (iconNode) iconNode.textContent = /\\.R$/i.test(title) ? "R" : "Py";
      const lines = String(code || "").split(/\\r?\\n/);
      const container = document.getElementById("ow-demo-code");
      const minimap = document.getElementById("ow-demo-minimap");
      if (container) {
        container.innerHTML = lines
          .map(function(line, index) {
            return (
              '<div class="demo-code-line"><span class="demo-line-no">' +
              String(index + 1) +
              '</span><span class="demo-line-text">' +
              window.__owHighlightCodeLine(line, title) +
              "</span></div>"
            );
          })
          .join("");
      }
      if (minimap) {
        minimap.innerHTML = lines
          .map(function(line) {
            const width = Math.max(10, Math.min(100, line.trim().length * 1.8));
            return '<div class="demo-minimap-line" style="width:' + width.toFixed(1) + '%"></div>';
          })
          .join("");
      }
    };
    window.__owShowCodePane = function() {
      document.getElementById("ow-demo-shell")?.classList.remove("code-hidden");
    };
    window.__owHideCodePane = function() {
      document.getElementById("ow-demo-shell")?.classList.add("code-hidden");
    };
  </script>
</head>
<body data-fetch-block-size="200" data-insights-on-open="true" data-default-column-width="155">
  <div id="ow-demo-shell" class="code-hidden">
    <div id="ow-demo-workbench">
      <div id="root"></div>
    </div>
    <aside id="ow-demo-editor" aria-label="Generated code preview">
      <div class="demo-editor-tabbar">
        <div class="demo-editor-tab active">
          <span class="demo-editor-icon" id="ow-demo-code-icon">Py</span>
          <span class="demo-editor-tab-label" id="ow-demo-code-tab-title">Generated Code.py</span>
          <span class="demo-editor-tab-close" aria-hidden="true">&times;</span>
        </div>
        <div class="demo-editor-actions" aria-hidden="true">...</div>
      </div>
      <div class="demo-editor-breadcrumbs">
        <span>orders.csv</span><span class="demo-breadcrumb-sep">&rsaquo;</span><span>clean_data</span>
      </div>
      <div class="demo-editor-body">
        <div id="ow-demo-code" class="demo-code"></div>
        <div id="ow-demo-minimap" class="demo-minimap" aria-hidden="true"></div>
      </div>
    </aside>
  </div>
  <div id="ow-demo-cursor"></div>
  <script type="module" src="../../media/webview.js"></script>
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

  async moveAndClick(locator, { moveSteps = 7, holdAfter = 12 } = {}) {
    const box = await locator.boundingBox();
    if (!box) throw new Error("Target locator has no bounding box.");
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await this.moveCursorTo(cx, cy, moveSteps);
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.add("pressed"));
    await this.snap(2);
    await locator.click();
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.remove("pressed"));
    await this.page.waitForTimeout(180);
    await this.snap(holdAfter);
  }

  async typeInto(
    locator,
    text,
    { moveSteps = 6, holdBefore = 3, charsPerSnap = 1, charHold = 1, holdAfter = 10 } = {}
  ) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) throw new Error("Target input has no bounding box.");
    await this.moveCursorTo(box.x + Math.min(box.width * 0.5, 80), box.y + box.height / 2, moveSteps);
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.add("pressed"));
    await this.snap(1);
    await locator.click();
    await this.page.evaluate(() => document.getElementById("ow-demo-cursor")?.classList.remove("pressed"));
    await locator.fill("");
    if (holdBefore > 0) await this.snap(holdBefore);
    for (let i = 0; i < text.length; i += charsPerSnap) {
      const chunk = text.slice(i, i + charsPerSnap);
      await locator.pressSequentially(chunk, { delay: 0 });
      await this.snap(charHold);
    }
    if (holdAfter > 0) await this.snap(holdAfter);
  }

  encodeGif(outputPath) {
    const palettePath = resolve(this.dir, "palette.png");
    const inputPattern = resolve(this.dir, "frame-%04d.png");
    const baseFilter =
      GIF_WIDTH === VIEWPORT_WIDTH ? `fps=${GIF_FPS}` : `fps=${GIF_FPS},scale=${GIF_WIDTH}:-1:flags=lanczos`;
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
        `${baseFilter},palettegen=max_colors=192:stats_mode=diff`,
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
        `${baseFilter}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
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

async function openSessionPage(browser, mainHtml, runtime, options = {}) {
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
        if (typeof result.code === "string" && result.code.trim()) {
          await page.evaluate((code) => {
            window.__owSetGeneratedCode?.(code, "Generated Code.py");
          }, result.code);
          if (options.revealCodeOnPreview && message.request.kind === "previewStep") {
            await page.evaluate(() => window.__owShowCodePane?.());
          }
        }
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
    await recorder.snap(16);

    // 2. Select revenue in Schema Rail -> subtle inline value bars appear
    await recorder.moveAndClick(page.locator(".schemaRailItem", { hasText: "revenue" }), {
      moveSteps: 7,
      holdAfter: 12
    });

    // 3. Pin revenue left from the Schema Rail row actions
    const revenueRow = page.locator(".schemaRailRow", { hasText: "revenue" });
    await revenueRow.hover();
    await page.waitForTimeout(90);
    await recorder.moveAndClick(revenueRow.locator('button[aria-label="Pin revenue left"]'), {
      moveSteps: 6,
      holdAfter: 14
    });

    // 4. Open Inspector
    await recorder.moveAndClick(page.getByRole("button", { name: /Inspector/i }).first(), {
      moveSteps: 7,
      holdAfter: 14
    });
    await page.locator("#openwrangler-insights-panel").waitFor();

    // 5. Compare two numeric columns on demand
    const compareTab = page.locator('button[data-summary-view="compare"]');
    await compareTab.waitFor();
    await recorder.moveAndClick(compareTab, { moveSteps: 6, holdAfter: 4 });
    const firstSelect = page.locator('select[aria-label="First comparison column"]');
    const secondSelect = page.locator('select[aria-label="Second comparison column"]');
    await firstSelect.waitFor();
    await page.waitForFunction(
      () => {
        const select = document.querySelector('select[aria-label="First comparison column"]');
        return select !== null && !select.disabled;
      },
      null,
      { timeout: 8000 }
    );
    await firstSelect.selectOption({ label: "revenue" });
    await page.waitForTimeout(160);
    await page.waitForFunction(
      () => {
        const select = document.querySelector('select[aria-label="Second comparison column"]');
        return select !== null && !select.disabled;
      },
      null,
      { timeout: 8000 }
    );
    await secondSelect.selectOption({ label: "margin_pct" });
    await page.locator(".pairScatterChart").waitFor({ timeout: 8000 });
    await page.waitForTimeout(220);
    const chartBox = await page.locator(".pairScatterChart").boundingBox();
    if (chartBox) {
      await recorder.moveCursorTo(chartBox.x + chartBox.width * 0.52, chartBox.y + chartBox.height * 0.52, 7);
    }
    await recorder.snap(24);

    // 6. Open Data Health findings
    const healthTab = page.locator('button[data-summary-view="health"]');
    await recorder.moveAndClick(healthTab, { moveSteps: 6, holdAfter: 4 });
    await page.locator(".healthFindingCard").first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(220);
    await recorder.snap(22);

    // 7. Return to Column, toggle histogram Log scale
    const columnTab = page.locator('button[data-summary-view="column"]');
    await recorder.moveAndClick(columnTab, { moveSteps: 6, holdAfter: 4 });
    const logButton = page.locator(".numericHistogramScaleToggle button", { hasText: "Log" });
    await logButton.waitFor();
    await recorder.moveAndClick(logButton, { moveSteps: 6, holdAfter: 16 });

    // 8. Click Benelux category in market header to filter live
    const benelux = page.locator("button.categoryMiniRow", { hasText: "Benelux" }).first();
    await benelux.scrollIntoViewIfNeeded();
    await recorder.moveAndClick(benelux, { moveSteps: 7, holdAfter: 4 });
    await page.waitForTimeout(480);
    await recorder.snap(24);

    recorder.encodeGif(resolve(outDir, "workbench-explore.gif"));
  } finally {
    await page.close();
    runtime.close();
  }
}

async function recordCleanGif(browser, mainHtml) {
  const runtime = startPythonRuntime();
  const { page } = await openSessionPage(browser, mainHtml, runtime, { revealCodeOnPreview: true });
  const recorder = new FrameRecorder(page, resolve(tmpDir, "frames-clean"));
  try {
    // 1. Start from the resting workbench
    await recorder.snap(16);

    // 2. Open Add step and choose Transform by example
    await recorder.moveAndClick(page.getByRole("button", { name: "Add step", exact: true }).first(), {
      moveSteps: 7,
      holdAfter: 10
    });
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const choice = dialog.locator("#operation-catalog .operationChoice", { hasText: "Transform by example" });
    await choice.waitFor();
    await recorder.moveAndClick(choice, { moveSteps: 7, holdAfter: 12 });

    // 3. Keep account_code as the single source column and type examples character-by-character
    const orderColumnCheckbox = dialog.getByRole("checkbox", { name: "order_id", exact: true });
    if (await orderColumnCheckbox.isChecked()) {
      await orderColumnCheckbox.uncheck();
    }
    const accountColumnCheckbox = dialog.getByRole("checkbox", { name: "account_code", exact: true });
    await recorder.moveAndClick(accountColumnCheckbox, { moveSteps: 6, holdAfter: 10 });
    const newColumn = dialog.getByLabel("New column", { exact: true });
    const input1 = dialog.locator('input[aria-label="Example 1 input account_code"]');
    const input2 = dialog.locator('input[aria-label="Example 2 input account_code"]');
    await input1.waitFor();
    await input2.waitFor();
    const firstCode = (await page.locator('td[data-grid-row="0"][data-grid-column="1"]').innerText()).trim();
    const secondCode = (await page.locator('td[data-grid-row="1"][data-grid-column="1"]').innerText()).trim();
    const firstOutput = firstCode.split("-")[1] ?? "ENT";
    const secondOutput = secondCode.split("-")[1] ?? "MID";

    await recorder.typeInto(newColumn, "segment_code", { charsPerSnap: 2, charHold: 1, holdAfter: 10 });

    if ((await input1.inputValue()).trim() !== firstCode) {
      await recorder.typeInto(input1, firstCode, { charsPerSnap: 3, charHold: 1, holdAfter: 6 });
    }
    if ((await input2.inputValue()).trim() !== secondCode) {
      await recorder.typeInto(input2, secondCode, { charsPerSnap: 3, charHold: 1, holdAfter: 6 });
    }

    const output1 = dialog.locator('input[aria-label="Example 1 output"]');
    const output2 = dialog.locator('input[aria-label="Example 2 output"]');
    await recorder.typeInto(output1, firstOutput, { charsPerSnap: 1, charHold: 2, holdAfter: 10 });
    await recorder.typeInto(output2, secondOutput, { charsPerSnap: 1, charHold: 2, holdAfter: 12 });

    // Two 3-letter codes match both slice and split; click the suggested distinguishing row to narrow it down
    const disambiguateButton = dialog.locator(".byExampleDisambiguateButton");
    await disambiguateButton.waitFor({ timeout: 5000 });
    await disambiguateButton.scrollIntoViewIfNeeded();
    await recorder.moveAndClick(disambiguateButton, { moveSteps: 6, holdAfter: 8 });
    const input3 = dialog.locator('input[aria-label="Example 3 input account_code"]');
    const output3 = dialog.locator('input[aria-label="Example 3 output"]');
    await input3.waitFor();
    const thirdCode = (await input3.inputValue()).trim();
    const thirdOutput = thirdCode.split("-")[1] ?? "SELF";
    await recorder.typeInto(output3, thirdOutput, { charsPerSnap: 1, charHold: 2, holdAfter: 10 });

    // Scroll the live column + generated code preview inside the dialog into view so viewers see instant feedback
    const livePreview = dialog.locator(".byExampleLivePreview");
    await livePreview.waitFor({ timeout: 5000 });
    await livePreview.scrollIntoViewIfNeeded();
    await page.waitForTimeout(180);
    await recorder.snap(24);

    // 4. Preview changes -> native Generated Code.py split tab opens with draft dock and +NEW column
    const previewButton = dialog.getByRole("button", { name: "Preview changes", exact: true });
    await recorder.moveAndClick(previewButton, { moveSteps: 7, holdAfter: 4 });
    await page.locator(".draftReviewFloatingDock").waitFor();
    await page.waitForFunction(
      () => {
        const shell = document.getElementById("ow-demo-shell");
        return shell !== null && !shell.classList.contains("code-hidden");
      },
      null,
      { timeout: 5000 }
    );
    await page.waitForTimeout(480);
    await page
      .waitForFunction(() => !document.body.textContent?.includes("Profiling\u2026"), null, { timeout: 8000 })
      .catch(() => {});
    // Click the +NEW segment_code item in the Schema Rail so the new green column scrolls right into view beside Generated Code.py
    const newColItem = page.locator(".schemaRailItem", { hasText: "segment_code" }).first();
    if (await newColItem.isVisible().catch(() => false)) {
      await recorder.moveAndClick(newColItem, { moveSteps: 6, holdAfter: 18 });
    } else {
      await recorder.snap(24);
    }

    // 5. Apply step and keep generated Polars code visible
    await recorder.moveAndClick(page.getByRole("button", { name: "Apply step", exact: true }), {
      moveSteps: 7,
      holdAfter: 4
    });
    await page
      .waitForFunction(() => document.querySelector(".draftReviewFloatingDock") === null, null, { timeout: 8000 })
      .catch(() => {});
    await page.waitForTimeout(380);
    await recorder.snap(28);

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
