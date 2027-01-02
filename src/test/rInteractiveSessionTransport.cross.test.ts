import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import type * as vscode from "vscode";
import { describe, expect, it } from "vitest";
import type { RKernelPageWindow } from "../extension/r/rRuntimeProtocol";
import { RInteractiveSessionTransport } from "../extension/r/rInteractiveSessionTransport";
import { rStringExpression } from "../extension/r/rCode";
import { buildRInteractiveDispatchCode } from "../extension/r/rInteractiveRuntime";
import { rCsvExportOptions, rParquetExportOptions } from "./rExportTestOptions";

const enabled = process.env.OPEN_WRANGLER_R_CONTRACT_TESTS === "1";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const rExecutable = process.env.R ?? "R";

describe.skipIf(!enabled)("official R extension interactive transport", () => {
  it("preserves escaped long paths as exact literals in one R expression", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "ow-r-terminal-literals-"));
    try {
      const cases = ["x".repeat(768), "\u2028😀", "\u0001😀", 'é漢😀\\"\n\r\t\u0001\u2028\u2029'.repeat(100)].map(
        (component) => {
          const source = resolve(directory, `${component}'); assign('injected', TRUE); #`);
          const requestId = randomUUID();
          const context = {
            runtimeRoot: source,
            ownerToken: "terminal-literal-regression",
            bundleId: "1234567890abcdef",
            requestPath: resolve(source, "requests", `${requestId}.json`),
            responsePath: resolve(source, "responses", `${requestId}.json`),
            notificationPath: resolve(source, "notification.json"),
            notificationSentinelPath: resolve(source, "sentinel.json"),
            notificationRequestId: randomUUID(),
            attachmentPath: resolve(source, "attachment.json"),
            attachmentNonce: randomUUID(),
            expectedProcessId: 1,
            bootstrapDispatcher: true
          };
          return {
            code: buildRInteractiveDispatchCode(context),
            expected: [
              resolve(source, "openwrangler_runtime", "interactive_agent.R"),
              resolve(source, "openwrangler_runtime"),
              dirname(context.requestPath),
              dirname(context.responsePath),
              context.responsePath,
              context.notificationPath,
              context.notificationSentinelPath,
              context.attachmentPath
            ]
          };
        }
      );
      const longText = "\u0001😀".repeat(5_001);
      cases.push({ code: rStringExpression(longText), expected: [longText] });
      const fixturePath = resolve(directory, "literals.json");
      await writeFile(fixturePath, JSON.stringify(cases));
      const result = spawnSync(
        rExecutable,
        [
          "--vanilla",
          "--slave",
          "-e",
          `
cases <- jsonlite::fromJSON(${JSON.stringify(fixturePath)}, simplifyVector = FALSE)
is_literal <- function(node) {
  if (is.character(node)) return(length(node) == 1L)
  if (!is.call(node)) return(FALSE)
  if (identical(node[[1L]], quote(base::paste0))) {
    return(all(vapply(as.list(node)[-1L], is_literal, logical(1L))))
  }
  if (length(node) != 2L || !identical(node[[1L]], quote(base::intToUtf8)) ||
      !is.call(node[[2L]]) || !identical(node[[2L]][[1L]], quote(base::c))) return(FALSE)
  all(vapply(as.list(node[[2L]])[-1L], function(point) is.numeric(point) && length(point) == 1L, logical(1L)))
}
literal_values <- function(node) {
  if (is_literal(node)) return(eval(node, envir = baseenv()))
  if (is.recursive(node)) return(unlist(lapply(as.list(node), literal_values), use.names = FALSE))
  character()
}
for (case in cases) {
  expression <- parse(text = case$code, keep.source = FALSE)
  stopifnot(length(expression) == 1L)
  observed <- enc2utf8(literal_values(expression))
  stopifnot(all(enc2utf8(unlist(case$expected)) %in% observed))
}
stopifnot(!exists("injected", envir = .GlobalEnv, inherits = FALSE))
cat("exact-literals:ok")
`
        ],
        { encoding: "utf8", timeout: 10_000, maxBuffer: 4096, windowsHide: true }
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("exact-literals:ok");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux").each([false, true])(
    "evaluates one correlated request through a real PTY (ready=%s)",
    async (ready) => {
      const directory = await mkdtemp(resolve(tmpdir(), "ow-r-terminal-startup-"));
      const requestId = randomUUID();
      const responsePath = resolve(directory, "responses", `${requestId}.json`);
      const notificationPath = resolve(directory, "notification.json");
      const notificationSentinelPath = resolve(directory, "sentinel.json");
      const attachmentPath = resolve(directory, "attachment.json");
      try {
        await mkdir(resolve(directory, "requests"));
        await mkdir(resolve(directory, "responses"));
        await Promise.all(
          [notificationPath, notificationSentinelPath, attachmentPath].map((file) => writeFile(file, ""))
        );
        await writeFile(
          resolve(directory, "requests", `${requestId}.json`),
          JSON.stringify({
            protocolVersion: 5,
            requestId,
            kind: "evaluateAndDiscoverInteractiveVariables",
            code: "startup_orders <- data.frame(value = 1:3)",
            workingDirectory: directory
          })
        );
        const result = await runTerminalStartupProbe(responsePath, ready, (pid) =>
          buildRInteractiveDispatchCode({
            runtimeRoot: resolve(repositoryRoot, "r"),
            ownerToken: "terminal-startup-regression",
            bundleId: "1234567890abcdef",
            requestPath: resolve(directory, "requests", `${requestId}.json`),
            responsePath,
            notificationPath,
            notificationSentinelPath,
            notificationRequestId: randomUUID(),
            attachmentPath,
            attachmentNonce: randomUUID(),
            expectedProcessId: pid,
            bootstrapDispatcher: true
          })
        );
        expect(result).toMatchObject({ canonical: !ready, response: true });
        const response = JSON.parse(await readFile(responsePath, "utf8"));
        expect(response).toMatchObject({
          protocolVersion: 5,
          requestId,
          status: "ready",
          variables: [{ name: "startup_orders", dataframeFlavor: "r.data.frame" }]
        });
        const attachment = JSON.parse(await readFile(attachmentPath, "utf8"));
        expect(attachment.processId).toBe(result.pid);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it("publishes one workspace scan to two transports without echoing Open Wrangler requests", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-change-test-"));
    const interactive = startInteractiveR();
    const first = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    const second = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    const firstDiscoveries: string[][] = [];
    const secondDiscoveries: string[][] = [];
    const firstSubscription = first.onDidChangeVariables((value) => {
      firstDiscoveries.push(value.variables.map((variable) => variable.name));
    });
    const secondSubscription = second.onDidChangeVariables((value) => {
      secondDiscoveries.push(value.variables.map((variable) => variable.name));
    });
    try {
      await first.discoverVariables({ timeoutMs: 10_000 });
      await second.discoverVariables({ timeoutMs: 10_000 });
      await delay(100);
      expect(firstDiscoveries).toEqual([]);
      expect(secondDiscoveries).toEqual([]);

      await writeR(
        interactive,
        'automatic_orders <- data.frame(id = 1:3, callback_count = sum(grepl("^openwrangler\\\\.workspace\\\\.", getTaskCallbackNames())))'
      );
      await waitUntil(
        () =>
          firstDiscoveries.some((names) => names.includes("automatic_orders")) &&
          secondDiscoveries.some((names) => names.includes("automatic_orders")),
        "The active R workspace descriptors were not published to both transports."
      );

      const sessionId = randomUUID();
      const opened = await first.open("automatic_orders", pageWindow(), {
        requestedSessionId: sessionId,
        timeoutMs: 10_000
      });
      expect(Number(opened.page.page.rows[0]?.values[1]?.raw)).toBe(1);
      await first.close(sessionId, { timeoutMs: 10_000 });

      const afterUserChange = [firstDiscoveries.length, secondDiscoveries.length];
      await first.discoverVariables({ timeoutMs: 10_000 });
      await second.discoverVariables({ timeoutMs: 10_000 });
      await delay(100);
      expect([firstDiscoveries.length, secondDiscoveries.length]).toEqual(afterUserChange);
    } finally {
      firstSubscription.dispose();
      secondSubscription.dispose();
      await first.dispose();
      await second.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 20_000);

  it("discovers and opens a real readr tibble from one persistent R session", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-test-"));
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    try {
      await writeR(
        interactive,
        `orders <- readr::read_csv(I("id,label\n1, ALPHA \n2,BETA\n3,NA"), na = "NA", show_col_types = FALSE); grouped_orders <- dplyr::group_by(orders, id)`
      );
      const discovery = await transport.discoverVariables({ timeoutMs: 10_000 });
      expect(discovery).toEqual({
        variables: [
          { name: "grouped_orders", backend: "r", dataframeFlavor: "r.tibble" },
          { name: "orders", backend: "r", dataframeFlavor: "r.tibble" }
        ],
        truncated: false
      });

      const sessionId = randomUUID();
      const opened = await transport.open("orders", pageWindow(), { requestedSessionId: sessionId, timeoutMs: 10_000 });
      expect(opened.page).toMatchObject({
        dataframeFlavor: "r.tibble",
        shape: { rows: 3, columns: 2 },
        schema: [
          { id: "r:c:0", name: "id", type: "float" },
          { id: "r:c:1", name: "label", type: "string" }
        ]
      });
      expect(opened.page.page.rows.map((row) => row.values[1]?.raw)).toEqual(["ALPHA", "BETA", null]);

      const preview = await transport.previewStep(
        sessionId,
        0,
        {
          id: "lower-label",
          kind: "lowerText",
          params: { column: { id: "r:c:1", name: "label" } }
        },
        pageWindow(),
        opened.page.schema,
        undefined,
        { timeoutMs: 10_000 }
      );
      expect(preview.page.page.rows.map((row) => row.values[1]?.raw)).toEqual(["alpha", "beta", null]);
      await transport.discardDraft(sessionId, preview.revision, pageWindow(), { timeoutMs: 10_000 });

      await writeR(
        interactive,
        `source_untouched <- data.frame(ok = identical(class(orders), c("spec_tbl_df", "tbl_df", "tbl", "data.frame")) && !is.null(attr(orders, "spec")))`
      );
      const sourceCheckId = randomUUID();
      const sourceCheck = await transport.open("source_untouched", pageWindow(), {
        requestedSessionId: sourceCheckId,
        timeoutMs: 10_000
      });
      expect(sourceCheck.page.page.rows[0]?.values[0]?.raw).toBe(true);
      await transport.close(sourceCheckId, { timeoutMs: 10_000 });
      await transport.close(sessionId, { timeoutMs: 10_000 });
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 30_000);

  it("streams committed active-terminal CSV and Parquet bytes and leaves the live source unchanged", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-export-test-"));
    const parquetPath = resolve(temporaryParent, "active-orders.parquet");
    const verificationPath = resolve(temporaryParent, "active-orders-verification.txt");
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    const sessionId = randomUUID();
    try {
      await writeR(
        interactive,
        'active_orders <- data.frame(order_id = c(3400001L, 3400002L), label = c("ALPHA", "BETA"), check.names = FALSE)'
      );
      const opened = await transport.open("active_orders", pageWindow(), {
        requestedSessionId: sessionId,
        timeoutMs: 10_000
      });
      expect(opened.exportFormats).toEqual(["csv", "parquet", "jsonl", "feather", "rds"]);
      const preview = await transport.previewStep(
        sessionId,
        0,
        {
          id: "lower-active-label",
          kind: "lowerText",
          params: { column: { id: "r:c:1", name: "label" } }
        },
        pageWindow(),
        opened.page.schema,
        undefined,
        { timeoutMs: 10_000 }
      );
      const applied = await transport.applyDraft(sessionId, preview.revision, pageWindow(), { timeoutMs: 10_000 });

      const csvChunks: Uint8Array[] = [];
      await expect(
        transport.exportData(
          sessionId,
          applied.revision,
          rCsvExportOptions,
          async (chunk) => {
            csvChunks.push(Uint8Array.from(chunk));
          },
          { timeoutMs: 10_000 }
        )
      ).resolves.toEqual({ sessionId, revision: applied.revision, format: "csv", rows: 2, columns: 2 });
      const csv = Buffer.concat(csvChunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
      expect(csv).toMatch(/order_id.*label/u);
      expect(csv).toMatch(/3400001.*alpha/u);
      expect(csv).toMatch(/3400002.*beta/u);
      expect(csv).not.toMatch(/ALPHA|BETA/u);

      const parquetChunks: Uint8Array[] = [];
      await expect(
        transport.exportData(
          sessionId,
          applied.revision,
          rParquetExportOptions,
          async (chunk) => {
            parquetChunks.push(Uint8Array.from(chunk));
          },
          { timeoutMs: 10_000 }
        )
      ).resolves.toEqual({ sessionId, revision: applied.revision, format: "parquet", rows: 2, columns: 2 });
      const parquet = Buffer.concat(parquetChunks.map((chunk) => Buffer.from(chunk)));
      expect(parquet.subarray(0, 4).toString("ascii")).toBe("PAR1");
      expect(parquet.subarray(-4).toString("ascii")).toBe("PAR1");
      await writeFile(parquetPath, parquet);
      await writeR(
        interactive,
        `base::local({${[
          `candidate <- as.data.frame(arrow::read_parquet(${JSON.stringify(parquetPath)}))`,
          "stopifnot(identical(candidate$order_id, c(3400001L, 3400002L)))",
          'stopifnot(identical(as.character(candidate$label), c("alpha", "beta")))',
          'stopifnot(identical(active_orders$label, c("ALPHA", "BETA")))',
          `writeLines("verified", ${JSON.stringify(verificationPath)})`
        ].join("; ")}})`
      );
      await waitForFileText(verificationPath, "verified");
      await unlink(verificationPath);
      await unlink(parquetPath);
      await transport.close(sessionId, { timeoutMs: 10_000 });
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 30_000);

  it("evaluates a literate chunk from its document directory and restores the terminal directory", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-working-directory-test-"));
    const documentDirectory = resolve(temporaryParent, "document");
    const resultPath = resolve(temporaryParent, "working-directory-restored.txt");
    await mkdir(documentDirectory);
    await writeFile(resolve(documentDirectory, "orders.csv"), "id,label\n1,alpha\n2,beta\n", "utf8");
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    try {
      await writeR(interactive, "original_directory <- getwd()");
      const discovery = await transport.evaluateAndDiscoverVariables(
        'relative_orders <- utils::read.csv("orders.csv", check.names = FALSE, stringsAsFactors = FALSE)',
        { workingDirectory: documentDirectory, timeoutMs: 10_000 }
      );
      expect(discovery.variables).toContainEqual({
        name: "relative_orders",
        backend: "r",
        dataframeFlavor: "r.data.frame"
      });
      await writeR(
        interactive,
        `writeLines(as.character(identical(getwd(), original_directory)), ${JSON.stringify(resultPath)})`
      );
      await waitForFileText(resultPath, "TRUE");
      await unlink(resultPath);

      await expect(
        transport.evaluateAndDiscoverVariables('stop("expected chunk failure")', {
          workingDirectory: documentDirectory,
          timeoutMs: 10_000
        })
      ).rejects.toThrow("expected chunk failure");
      await writeR(
        interactive,
        `writeLines(as.character(identical(getwd(), original_directory)), ${JSON.stringify(resultPath)})`
      );
      await waitForFileText(resultPath, "TRUE");
      await unlink(resultPath);
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual(["document"]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves the exact R .Last.value across initial and later discovery", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-last-value-test-"));
    const resultPath = resolve(temporaryParent, "last-value.txt");
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    try {
      await writeR(interactive, "first_marker <- new.env(); first_marker");
      await transport.discoverVariables({ timeoutMs: 10_000 });
      await writeR(
        interactive,
        `writeLines(as.character(identical(.Last.value, first_marker)), ${JSON.stringify(resultPath)})`
      );
      await waitForFileText(resultPath, "TRUE");
      await unlink(resultPath);

      await writeR(interactive, "second_marker <- new.env(); second_marker");
      await transport.discoverVariables({ timeoutMs: 10_000 });
      await writeR(
        interactive,
        `writeLines(as.character(identical(.Last.value, second_marker)), ${JSON.stringify(resultPath)})`
      );
      await waitForFileText(resultPath, "TRUE");
      await unlink(resultPath);
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 20_000);

  it("returns a direct dependency diagnostic when jsonlite is unavailable", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-no-jsonlite-test-"));
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    try {
      await writeR(interactive, ".libPaths(tempdir())");
      const startedAt = Date.now();
      await expect(transport.discoverVariables({ timeoutMs: 5_000 })).rejects.toThrow(
        "Install it with install.packages('jsonlite')"
      );
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 15_000);

  it("truncates long variable discovery before the host response limit", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-discovery-budget-test-"));
    const interactive = startInteractiveR();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => writeR(interactive, code)
    });
    try {
      await writeR(
        interactive,
        'for (index in seq_len(256L)) assign(paste0("frame_", sprintf("%03d", index), "_", paste(rep("x", 900L), collapse = "")), data.frame(value = index), envir = .GlobalEnv)'
      );
      const discovery = await transport.discoverVariables({ timeoutMs: 10_000 });
      expect(discovery.truncated).toBe(true);
      expect(discovery.variables.length).toBeGreaterThan(0);
      expect(discovery.variables.length).toBeLessThan(256);
    } finally {
      await transport.dispose();
      await stopInteractiveR(interactive);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  }, 30_000);

  it("silently expires its callback after host cleanup when terminal teardown fails", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-expiry-test-"));
    const callbackPath = resolve(temporaryParent, "callback-count.txt");
    const stderr: string[] = [];
    const interactive = startInteractiveR(stderr);
    let rejectTeardown = false;
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      testProcessId: interactive.pid!,
      runSelection: async (code) => {
        const requestPath = resolveMailboxRequestPath(code);
        const request = JSON.parse(await readFile(requestPath, "utf8")) as { kind: string };
        if (rejectTeardown && request.kind === "teardownInteractiveRuntime") {
          throw new Error("simulated terminal teardown failure");
        }
        await writeR(interactive, code);
      }
    });
    await transport.discoverVariables({ timeoutMs: 10_000 });
    rejectTeardown = true;
    await expect(transport.dispose()).rejects.toThrow("simulated terminal teardown failure");
    expect(await readdir(temporaryParent)).toEqual([]);

    await writeR(interactive, "cleanup_probe <- 1L");
    await writeR(
      interactive,
      `writeLines(as.character(sum(grepl("^openwrangler\\\\.workspace\\\\.", getTaskCallbackNames()))), ${JSON.stringify(callbackPath)})`
    );
    await waitForFileText(callbackPath, "0");
    await unlink(callbackPath);
    await stopInteractiveR(interactive);
    expect(stderr.join("")).not.toMatch(/warning/i);
    await rm(temporaryParent, { recursive: true, force: true });
  }, 20_000);

  it.each(["remove", "replace"] as const)(
    "expires its callback when the private binding is %s",
    async (mode) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-interactive-dispatcher-failure-test-"));
      const callbackPath = resolve(temporaryParent, "callback-count.txt");
      const stderr: string[] = [];
      const interactive = startInteractiveR(stderr);
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        testProcessId: interactive.pid!,
        runSelection: async (code) => writeR(interactive, code),
        disposalSettlementMs: 2_000
      });
      let changeCount = 0;
      const subscription = transport.onDidChangeVariables(() => {
        changeCount += 1;
      });
      let disposed = false;
      try {
        await expect(transport.discoverVariables({ timeoutMs: 5_000 })).resolves.toMatchObject({ truncated: false });
        await writeR(
          interactive,
          `base::local({${[
            'ow_binding <- ls(envir = .GlobalEnv, all.names = TRUE, pattern = "^\\\\.openwrangler_r_request_[a-f0-9]{16}$")',
            "stopifnot(length(ow_binding) == 1L)",
            mode === "remove"
              ? "remove(list = ow_binding, envir = .GlobalEnv)"
              : 'assign(ow_binding, function(...) stop("replaced dispatcher"), envir = .GlobalEnv)'
          ].join("; ")}})`
        );
        await delay(100);
        expect(changeCount).toBe(0);
        const startedAt = Date.now();
        await expect(transport.discoverVariables({ timeoutMs: 5_000 })).rejects.toThrow(
          "interactive R dispatcher is unavailable"
        );
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        await writeR(
          interactive,
          `writeLines(as.character(sum(grepl("^openwrangler\\\\.workspace\\\\.", getTaskCallbackNames()))), ${JSON.stringify(callbackPath)})`
        );
        await waitForFileText(callbackPath, "0");
        await unlink(callbackPath);
        expect(stderr.join("")).not.toMatch(/warning/i);
        await expect(transport.dispose()).rejects.toThrow("interactive R dispatcher is unavailable");
        disposed = true;
        expect(await readdir(temporaryParent)).toEqual([]);
      } finally {
        subscription.dispose();
        if (!disposed) await transport.dispose().catch(() => undefined);
        await stopInteractiveR(interactive);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    },
    20_000
  );
});

function pageWindow(): RKernelPageWindow {
  return {
    rowOffset: 0,
    rowLimit: 20,
    columnOffset: 0,
    columnLimit: 20,
    view: { filters: [], sorts: [] }
  };
}

async function runTerminalStartupProbe(
  responsePath: string,
  ready: boolean,
  buildCode: (pid: number) => string
): Promise<{ pid: number; canonical: boolean; response: boolean }> {
  const python = process.env.OPEN_WRANGLER_TEST_PYTHON ?? process.env.OPEN_WRANGLER_PYTHON ?? "python3";
  const child = spawn(
    python,
    [
      "-I",
      "-S",
      "-u",
      "-c",
      `
import json, os, pty, select, signal, sys, termios, time
gate_read, gate_write = os.pipe()
pid, terminal = pty.fork()
if pid == 0:
    os.close(gate_write)
    os.read(gate_read, 1)
    os.close(gate_read)
    os.execvp(sys.argv[1], [sys.argv[1], "--no-save", "--no-restore", "--quiet"])
os.close(gate_read)
def interrupted(signum, frame):
    raise SystemExit(1)
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
try:
    print(json.dumps({"pid": pid}), flush=True)
    request = json.loads(sys.stdin.readline())
    os.write(gate_write, b"1")
    os.close(gate_write)
    tail = b""
    count = 0
    deadline = time.monotonic() + 5
    if request["ready"]:
        while not tail.endswith(b"> "):
            if time.monotonic() >= deadline:
                raise TimeoutError()
            if select.select([terminal], [], [], .02)[0]:
                data = os.read(terminal, 65536)
                count += len(data)
                tail = (tail + data)[-64:]
                if count > 262144:
                    raise OverflowError()
    canonical = bool(termios.tcgetattr(terminal)[3] & termios.ICANON)
    text = request["code"].replace("\\n", "\\r") + "\\r"
    os.write(terminal, text.encode("utf8"))
    deadline = time.monotonic() + 5
    while not os.path.isfile(sys.argv[2]) and time.monotonic() < deadline:
        if select.select([terminal], [], [], .02)[0]:
            count += len(os.read(terminal, 65536))
            if count > 262144:
                raise OverflowError()
    print(json.dumps({"pid": pid, "canonical": canonical, "response": os.path.isfile(sys.argv[2])}), flush=True)
finally:
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    os.close(terminal)
`,
      rExecutable,
      responsePath
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  const output = createInterface({ input: child.stdout });
  let result: { pid: number; canonical: boolean; response: boolean } | undefined;
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
  });
  const completion = new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  const timeout = setTimeout(() => child.kill("SIGTERM"), 12_000);
  try {
    for await (const line of output) {
      expect(Buffer.byteLength(line)).toBeLessThan(1024);
      const value = JSON.parse(line) as { pid: number; canonical?: boolean; response?: boolean };
      expect(Number.isSafeInteger(value.pid) && value.pid > 0).toBe(true);
      if (value.response === undefined) child.stdin.end(JSON.stringify({ ready, code: buildCode(value.pid) }) + "\n");
      else result = value as typeof result;
    }
    expect(await completion).toBe(0);
    expect(stderrBytes).toBe(0);
    expect(result).toBeDefined();
    return result!;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await completion;
    output.close();
  }
}

function resolveMailboxRequestPath(code: string): string {
  const encodedResponse = /\.__ow_response_path <- ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  if (!encodedResponse) throw new Error("The R dispatcher did not contain its correlated response path.");
  const responsePath = JSON.parse(encodedResponse) as string;
  return resolve(dirname(dirname(responsePath)), "requests", basename(responsePath));
}

function startInteractiveR(stderrOutput?: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(rExecutable, ["--vanilla", "--slave"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", (chunk: Buffer) => {
    stderrOutput?.push(chunk.toString("utf8"));
  });
  return child;
}

async function writeR(child: ChildProcessWithoutNullStreams, code: string): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    child.stdin.write(`${code}\n`, (error) => {
      if (error) rejectWrite(error);
      else resolveWrite();
    });
  });
}

async function stopInteractiveR(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolveClose) => child.once("exit", () => resolveClose()));
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
  timer.unref();
  await closed;
  clearTimeout(timer);
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function waitUntil(predicate: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(20);
  }
}

async function waitForFileText(filePath: string, expected: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const actual = await readFile(filePath, "utf8").catch(() => "");
    if (actual.trim() === expected) return;
    if (Date.now() >= deadline) throw new Error(`R did not write ${expected} to ${filePath}.`);
    await delay(20);
  }
}
