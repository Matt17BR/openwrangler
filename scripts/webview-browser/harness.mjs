import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { renderHarnessHtml } from "./harnessHtml.mjs";

const root = resolve(import.meta.dirname, "../..");
const mediaDir = resolve(root, "media");
const require = createRequire(import.meta.url);
const axePath = require.resolve("axe-core/axe.min.js");

if (!existsSync(resolve(mediaDir, "webview.js")) || !existsSync(resolve(mediaDir, "webview.css"))) {
  throw new Error("Built webview assets not found in media/. Run `npm run build:webview` first.");
}

const MIME_TYPES = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".html": "text/html; charset=utf-8"
};

export function startHarnessServer() {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/harness") {
        const theme = url.searchParams.get("theme") ?? "dark";
        const scenario = url.searchParams.get("scenario") ?? "default";
        res.writeHead(200, { "Content-Type": MIME_TYPES[".html"] });
        res.end(renderHarnessHtml(theme, scenario));
        return;
      }
      if (url.pathname.startsWith("/media/")) {
        const assetName = url.pathname.slice("/media/".length);
        if (assetName.includes("..") || assetName.includes("/")) {
          res.writeHead(403).end();
          return;
        }
        const assetPath = resolve(mediaDir, assetName);
        if (!existsSync(assetPath)) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": MIME_TYPES[extname(assetPath)] ?? "application/octet-stream" });
        res.end(readFileSync(assetPath));
        return;
      }
      res.writeHead(404).end();
    });
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectServer(new Error("Could not determine harness server port."));
        return;
      }
      resolveServer({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

export async function runAxeAudit(page, label) {
  await page.addScriptTag({ path: axePath });
  const result = await page.evaluate(async () =>
    globalThis.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }
    })
  );
  if (result.violations.length > 0) {
    const details = result.violations
      .map(
        (v) =>
          `  - [${v.impact ?? "unknown"}] ${v.id}: ${v.help} (${v.nodes.length} node(s))\n` +
          v.nodes
            .slice(0, 3)
            .map((node) => `      ${node.target.join(" ")} :: ${node.html.slice(0, 240)}`)
            .join("\n")
      )
      .join("\n");
    throw new Error(`Accessibility violations in ${label}:\n${details}`);
  }
  console.log(`PASS axe: ${label}`);
}
