import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { createWebviewBrowserIsolation, resolveWebviewBrowserExecutable } from "./webview-browser.mjs";
import { runAccessibilityScenarios } from "./webview-browser/accessibility.mjs";
import { runAnalyticsScenarios } from "./webview-browser/analytics.mjs";
import { runByExampleScenarios } from "./webview-browser/byExample.mjs";
import { runFormulaExpressionScenarios } from "./webview-browser/formulaExpression.mjs";
import { runInspectionScenarios } from "./webview-browser/inspection.mjs";
import { runInteractionScenarios } from "./webview-browser/interactions.mjs";
import { runLayoutScenarios } from "./webview-browser/layout.mjs";
import { runPromotionScenarios } from "./webview-browser/promotion.mjs";
import { runSqlWorkbenchScenarios } from "./webview-browser/sqlWorkbench.mjs";
import { startHarnessServer } from "./webview-browser/harness.mjs";

const root = resolve(import.meta.dirname, "..");

const scenarios = [
  runAccessibilityScenarios,
  runInteractionScenarios,
  runByExampleScenarios,
  runPromotionScenarios,
  runLayoutScenarios,
  runFormulaExpressionScenarios,
  runSqlWorkbenchScenarios,
  runAnalyticsScenarios,
  runInspectionScenarios
];

const { server, baseUrl } = await startHarnessServer();
const browserIsolation = createWebviewBrowserIsolation({
  workspaceTmp: resolve(root, "tmp"),
  rootPrefix: "webview-browser-",
  aliasPrefix: "ow-browser-"
});
const browserExecutable = resolveWebviewBrowserExecutable({ chromium });
let browser;

try {
  browser = await chromium.launchPersistentContext(browserIsolation.createProfile("browser"), {
    ...(browserExecutable.explicitOverride ? { executablePath: browserExecutable.executablePath } : {}),
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    env: browserIsolation.childEnvironment,
    timeout: 30_000
  });

  for (const runScenarios of scenarios) {
    await runScenarios({ browser, baseUrl });
  }
} finally {
  try {
    await browser?.close();
  } finally {
    server.close();
    browserIsolation.cleanup();
  }
}
