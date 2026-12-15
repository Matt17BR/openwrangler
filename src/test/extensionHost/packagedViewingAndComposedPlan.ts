import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { type Frame, type Page } from "playwright-core";
import type {
  ColumnReference,
  FilterModel,
  SessionMetadata,
  SessionSource,
  TransformStep
} from "../../shared/protocol";
import { exactSessionApp } from "./acknowledgedRenderer";
import { assertExactBytes } from "./acceptanceSourceFixture";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import type { TestApi } from "./extensionHostTestApi";

export interface PackagedViewingAndComposedPlanDependencies {
  readonly DUCKDB_FOREIGN_ENGINE_CONVERSION: RegExp;
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly csvSource: (uri: vscode.Uri) => SessionSource;
  readonly disposePackagedSessionPanel: (testing: TestApi, sessionId: string, description: string) => Promise<void>;
  readonly exerciseRealScriptSaveDialog: (
    page: Page,
    hostileDestination: vscode.Uri,
    destination: string,
    options?: Readonly<{ language: "Python" | "R"; defaultSuffix: ".clean.py" | ".clean.R" }>
  ) => Promise<void>;
  readonly packagedFileOpenDiagnostics: (
    testing: TestApi,
    expected: {
      sourceLabel: string;
      backend: "polars" | "duckdb" | "pandas";
      shape: { rows: number; columns: number };
    }
  ) => string;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
  readonly waitForOpenWranglerGridTarget: (
    workbench: Page,
    testing: TestApi,
    expectedSessionId: string,
    expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
  ) => Promise<{ page: Page; frame: Frame }>;
}

export function createPackagedViewingAndComposedPlan(deps: PackagedViewingAndComposedPlanDependencies) {
  const {
    DUCKDB_FOREIGN_ENGINE_CONVERSION,
    GRID_COLUMN_WINDOW,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    columnReference,
    connectToEditorWorkbench,
    csvSource,
    disposePackagedSessionPanel,
    exerciseRealScriptSaveDialog,
    packagedFileOpenDiagnostics,
    recordAcceptanceProgress,
    waitFor,
    waitForOpenWranglerGridTarget
  } = deps;

  async function exercisePackagedViewingQueries(testing: TestApi, sourceFixture: vscode.Uri): Promise<void> {
    const original = readFileSync(sourceFixture.fsPath);
    const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-viewing-queries-"));
    const fixture = vscode.Uri.file(path.join(directory, "sample.csv"));
    try {
      writeFileSync(fixture.fsPath, original, { flag: "wx" });
      const filterModel: FilterModel = {
        logic: "or",
        filters: [
          {
            column: "city",
            type: "string",
            predicates: [{ kind: "predicate", operator: "startsWith", value: "M" }]
          },
          {
            column: "sales",
            type: "float",
            predicates: [{ kind: "predicate", operator: "gt", value: 11 }]
          }
        ],
        sort: [
          { column: "active", direction: "asc", nulls: "last" },
          { column: "sales", direction: "desc", nulls: "last" }
        ]
      };

      for (const backend of ["pandas", "polars", "duckdb"] as const) {
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:openSession:start`);
        const opened = await testing.request({
          kind: "openSession",
          ...GRID_COLUMN_WINDOW,
          source: csvSource(fixture),
          backend,
          pageSize: 2,
          mode: "viewing"
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:openSession:complete`);
        assert.equal(opened.kind, "sessionOpened", `${backend} viewing session must open.`);
        if (opened.kind !== "sessionOpened") continue;

        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getPage:start`);
        const page = await testing.request({
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          viewRequestId: `${backend}-filter-page`,
          sessionId: opened.metadata.sessionId,
          revision: opened.metadata.revision,
          offset: 0,
          limit: 2,
          filterModel
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getPage:complete`);
        assert.equal(page.kind, "page", `${backend} advanced filter and multi-sort must return a page.`);
        if (page.kind !== "page") continue;
        assert.equal(page.page.totalRows, 2);
        assert.deepEqual(
          page.page.rows.map((row) => row.values[0]?.display),
          ["Berlin", "Milan"]
        );
        assert.equal(page.metadata.steps.length, 0, "Viewing queries must not become cleaning steps.");
        assert.deepEqual(page.metadata.filterModel, filterModel);

        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getSummary:start`);
        const summary = await testing.request({
          kind: "getSummary",
          viewRequestId: `${backend}-filter-summary`,
          sessionId: opened.metadata.sessionId,
          revision: page.revision,
          filterModel
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getSummary:complete`);
        assert.equal(summary.kind, "summary", `${backend} progressive summary must resolve.`);
        if (summary.kind === "summary") {
          assert.equal(summary.summaries.length, 4);
          assert.ok(summary.summaries.every((column) => column.totalCount === 2));
          assert.equal(summary.summaries.find((column) => column.column === "sales")?.numeric?.max, 12);
        }

        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getDatasetStats:start`);
        const stats = await testing.request({
          kind: "getDatasetStats",
          viewRequestId: `${backend}-filter-stats`,
          sessionId: opened.metadata.sessionId,
          revision: page.revision,
          filterModel
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getDatasetStats:complete`);
        assert.equal(stats.kind, "datasetStats", `${backend} exact dataset stats must resolve.`);
        if (stats.kind === "datasetStats") {
          assert.equal(stats.stats.missingCells, 0);
          assert.equal(stats.stats.missingRows, 0);
          assert.equal(stats.stats.duplicateRows, 0);
        }

        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getColumnValues:start`);
        const values = await testing.request({
          kind: "getColumnValues",
          viewRequestId: `${backend}-filter-values`,
          sessionId: opened.metadata.sessionId,
          revision: page.revision,
          column: "city",
          filterModel,
          search: "il",
          limit: 10
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:getColumnValues:complete`);
        assert.equal(values.kind, "columnValues", `${backend} searchable column values must resolve.`);
        if (values.kind === "columnValues") {
          assert.deepEqual(values.values, [
            {
              value: "Milan",
              count: 1,
              selectionValue: {
                kind: "typedSelection",
                version: 1,
                columnType: "string",
                cell: { kind: "string", raw: "Milan", display: "Milan", isNull: false, isNaN: false }
              }
            }
          ]);
          assert.equal(values.hasMore, false);
        }

        assert.equal(testing.activeSession()?.metadata.steps.length, 0);
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:closeSession:start`);
        const closed = await testing.request({
          kind: "closeSession",
          sessionId: opened.metadata.sessionId,
          revision: page.revision
        });
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:closeSession:complete`);
        assert.equal(closed.kind, "sessionClosed");
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:idle:start`);
        await waitFor(
          () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
          10_000,
          `${backend} viewing-query session to dispose`
        );
        recordAcceptanceProgress(`verify:viewing-queries:${backend}:idle:complete`);
      }

      assertExactBytes(readFileSync(fixture.fsPath), original, "Viewing queries must not alter the source.");
    } finally {
      cleanupAcceptanceTemporaryDirectory(directory);
    }
  }

  async function exerciseWideColumnProjection(testing: TestApi): Promise<void> {
    const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-wide-projection-"));
    const sourcePath = path.join(directory, "wide.csv");
    const columnCount = 417;
    const farColumnOffset = columnCount - 12;
    const names = Array.from({ length: columnCount }, (_, column) => `column_${column.toString().padStart(3, "0")}`);
    const values = (row: number) => names.map((_name, column) => String(row * 1_000 + column));
    const source = [names, values(0), values(1)].map((row) => row.join(",")).join("\n") + "\n";
    writeFileSync(sourcePath, source);

    try {
      for (const backend of ["pandas", "polars", "duckdb"] as const) {
        const opened = await testing.request({
          kind: "openSession",
          source: { kind: "file", label: "wide.csv", path: sourcePath },
          backend,
          pageSize: 2,
          columnOffset: 0,
          columnLimit: 16,
          mode: "viewing"
        });
        assert.equal(opened.kind, "sessionOpened", `${backend} wide projection must open.`);
        if (opened.kind !== "sessionOpened") continue;
        assert.equal(opened.metadata.shape.columns, columnCount);
        assert.deepEqual(
          opened.page.columnIds,
          opened.metadata.schema.slice(0, 16).map((column) => column.id),
          `${backend} initial transport must stay column bounded.`
        );
        assert.ok(opened.page.rows.every((row) => row.values.length === 16));

        const projected = await testing.request({
          kind: "getPage",
          sessionId: opened.metadata.sessionId,
          revision: opened.metadata.revision,
          viewRequestId: `${backend}-wide-far-columns`,
          offset: 0,
          limit: 2,
          columnOffset: farColumnOffset,
          columnLimit: 12,
          filterModel: {
            logic: "and",
            filters: [
              {
                column: "column_000",
                type: "integer",
                predicates: [{ kind: "predicate", operator: "gt", value: 0 }]
              }
            ],
            sort: [{ column: "column_001", direction: "desc", nulls: "last" }]
          }
        });
        assert.equal(projected.kind, "page", `${backend} far-column block must resolve.`);
        if (projected.kind !== "page") continue;
        assert.equal(projected.page.totalRows, 1, `${backend} must filter on an untransported column.`);
        assert.deepEqual(
          projected.page.columnIds,
          projected.metadata.schema.slice(farColumnOffset, columnCount).map((column) => column.id)
        );
        assert.equal(projected.page.rows[0]?.values[0]?.display, String(1_000 + farColumnOffset));
        assert.equal(projected.page.rows[0]?.values[11]?.display, String(1_000 + columnCount - 1));
        assert.ok(projected.page.rows.every((row) => row.values.length === 12));

        const closed = await testing.request({
          kind: "closeSession",
          sessionId: opened.metadata.sessionId,
          revision: projected.revision
        });
        assert.equal(closed.kind, "sessionClosed");
      }

      if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
        const sourceUri = vscode.Uri.file(sourcePath);
        const originalBackend = vscode.workspace
          .getConfiguration("openWrangler")
          .get<"auto" | "polars" | "pandas" | "duckdb">("defaultBackend", "auto");
        await vscode.workspace
          .getConfiguration("openWrangler")
          .update("defaultBackend", "polars", vscode.ConfigurationTarget.Global);
        try {
          recordAcceptanceProgress("verify:wide-projection:picker:open");
          await vscode.commands.executeCommand("openWrangler.openFile", sourceUri);
          await waitFor(
            () => {
              const active = testing.activeSession();
              // Uri.fsPath intentionally lower-cases Windows drive letters, while
              // the raw os.tmpdir() spelling used to create sourcePath need not.
              return (
                active?.metadata.source.uri === sourceUri.toString() &&
                active.metadata.backend === "polars" &&
                active.metadata.shape.rows === 2 &&
                active.metadata.shape.columns === columnCount
              );
            },
            SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
            "the public wide-schema file workflow to open every column",
            () =>
              packagedFileOpenDiagnostics(testing, {
                sourceLabel: path.basename(sourceUri.fsPath),
                backend: "polars",
                shape: { rows: 2, columns: columnCount }
              })
          );

          const active = testing.activeSession();
          assert.ok(active, "The wide-schema picker journey requires its exact active session.");
          assert.equal(
            active.metadata.source.path,
            sourceUri.fsPath,
            "The public file command must retain VS Code's canonical filesystem spelling."
          );
          const sessionId = active.sessionId;
          const finalColumn = active.metadata.schema[columnCount - 1];
          assert.ok(finalColumn, "The wide-schema picker journey requires its final column.");
          const workbench = await connectToEditorWorkbench();
          const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
          const app = await exactSessionApp(target.frame, sessionId);
          assert.ok(app, "The wide-schema picker journey requires its exact visible application.");
          const columnSearch = app.getByRole("combobox", { name: "Column", exact: true });

          recordAcceptanceProgress("verify:wide-projection:picker:all-columns");
          await columnSearch.focus();
          const listbox = app.getByRole("listbox", { name: "Matching columns", exact: true });
          await listbox.waitFor({ state: "visible", timeout: 10_000 });
          const firstOption = listbox.getByRole("option").first();
          assert.equal(
            await firstOption.getAttribute("aria-setsize"),
            String(columnCount),
            "The real column picker must expose the complete schema instead of a 100-result subset."
          );
          assert.equal(
            await app.getByText(/Showing 100 of/u).count(),
            0,
            "The real column picker must not retain the old 100-result cap."
          );

          await columnSearch.press("End");
          const finalOption = listbox.locator(`[role="option"][aria-posinset="${columnCount}"]`);
          await finalOption.waitFor({ state: "visible", timeout: 10_000 });
          assert.match(
            (await finalOption.getAttribute("aria-label")) ?? "",
            /^column_416, /u,
            "End must reach the final column in a 417-column schema."
          );
          assert.equal(
            await finalOption.getAttribute("aria-setsize"),
            String(columnCount),
            "The final virtualized option must retain the complete result count."
          );
          assert.ok(
            (await listbox.getByRole("option").count()) < 30,
            "The complete column picker must remain DOM-bounded while exposing all results."
          );

          await columnSearch.press("Enter");
          await waitFor(
            () => testing.activeSession()?.viewState.selectedColumnId === finalColumn.id,
            10_000,
            "the real column picker to select its final schema column"
          );
          await app.locator('th[data-column="column_416"]').first().waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(
            await app.locator('th[data-column="column_416"]').first().getAttribute("aria-colindex"),
            String(columnCount + 1),
            "The selected far-right grid header must keep its full-schema ARIA coordinate."
          );

          await disposePackagedSessionPanel(testing, sessionId, "the real wide-schema picker session");
          recordAcceptanceProgress("verify:wide-projection:picker:complete");
        } finally {
          await vscode.workspace
            .getConfiguration("openWrangler")
            .update("defaultBackend", originalBackend, vscode.ConfigurationTarget.Global);
        }
      }

      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        "wide projected sessions to close"
      );
      assertExactBytes(
        readFileSync(sourcePath),
        Buffer.from(source, "utf8"),
        "Wide projection must not mutate the source."
      );
    } finally {
      cleanupAcceptanceTemporaryDirectory(directory);
    }
  }

  async function exercisePackagedComposedPlan(testing: TestApi, sourceFixture: vscode.Uri): Promise<void> {
    const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-composed-plan-"));
    const sourcePath = path.join(directory, "operations.csv");
    const original = readFileSync(sourceFixture.fsPath, "utf8");
    writeFileSync(sourcePath, original);

    try {
      for (const backend of ["pandas", "polars", "duckdb"] as const) {
        const opened = await testing.request({
          kind: "openSession",
          ...GRID_COLUMN_WINDOW,
          source: csvSource(vscode.Uri.file(sourcePath)),
          backend,
          pageSize: 20,
          mode: "editing"
        });
        assert.equal(opened.kind, "sessionOpened", `${backend} composed-plan session must open.`);
        if (opened.kind !== "sessionOpened") continue;

        let revision = opened.metadata.revision;
        let stepCount = 0;
        const steps: TransformStep[] = [
          {
            id: `${backend}-formula`,
            kind: "formula",
            params: {
              leftColumn: columnReference(opened.metadata, "sales"),
              operator: "multiply",
              value: 2,
              newColumn: "score"
            }
          },
          {
            id: `${backend}-custom`,
            kind: "customCode",
            params: {
              code:
                backend === "pandas"
                  ? 'result = df.assign(custom=df["score"] + 1)'
                  : backend === "polars"
                    ? 'result = df.with_columns((pl.col("score") + 1).alias("custom"))'
                    : 'result = df.project("*, score + 1 AS custom")'
            }
          }
        ];

        for (const step of steps) {
          const preview = await testing.request({
            kind: "previewStep",
            ...GRID_COLUMN_WINDOW,
            sessionId: opened.metadata.sessionId,
            revision,
            step,
            offset: 0,
            limit: 20
          });
          assert.equal(preview.kind, "stepPreview", `${backend} ${step.kind} must preview.`);
          if (preview.kind !== "stepPreview") break;
          assert.equal(preview.metadata.draftStep?.kind, step.kind);
          const requiresConnection =
            backend === "duckdb" && steps.slice(0, stepCount + 1).some((operation) => operation.kind === "customCode");
          const expectedDeclaration = requiresConnection ? "def clean_data(df, *, connection):" : "def clean_data(df):";
          assert.equal(
            preview.code.startsWith(`${expectedDeclaration}\n`),
            true,
            `${backend} ${step.kind} preview must declare ${expectedDeclaration}`
          );
          assert.equal(preview.diff.truncated, false);
          if (backend === "polars") assert.doesNotMatch(preview.code, /to_pandas|import pandas/);
          if (backend === "duckdb") {
            assert.doesNotMatch(preview.code, DUCKDB_FOREIGN_ENGINE_CONVERSION);
          }
          assert.deepEqual(preview.metadata.draftStep, step);

          revision = preview.revision;
          const applied = await testing.request({
            kind: "applyDraft",
            ...GRID_COLUMN_WINDOW,
            sessionId: opened.metadata.sessionId,
            revision,
            offset: 0,
            limit: 20
          });
          assert.equal(applied.kind, "planUpdated", `${backend} ${step.kind} must apply.`);
          if (applied.kind !== "planUpdated") break;
          stepCount += 1;
          revision = applied.revision;
          assert.equal(applied.metadata.steps.length, stepCount);
          assert.deepEqual(applied.metadata.steps.at(-1), step);
          assert.deepEqual(applied.page, preview.page);
          assert.equal(applied.code, preview.code);

          if (step.kind === "customCode") {
            const generation = testing.runtimeGeneration();
            testing.restartRuntime(`${backend} custom-code replay acceptance`);
            const replayed = await testing.request({
              kind: "getPage",
              ...GRID_COLUMN_WINDOW,
              viewRequestId: `${backend}-${step.kind}-replay-page`,
              sessionId: opened.metadata.sessionId,
              revision,
              offset: 0,
              limit: 20,
              filterModel: applied.metadata.filterModel
            });
            assert.equal(replayed.kind, "page", `${backend} custom-code plan must replay after restart.`);
            assert.equal(testing.runtimeGeneration(), generation + 1);
            if (replayed.kind === "page") {
              revision = replayed.revision;
              assert.deepEqual(replayed.metadata.steps, applied.metadata.steps);
              assert.deepEqual(replayed.metadata.schema, applied.metadata.schema);
              assert.deepEqual(
                { ...replayed.page, rows: replayed.page.rows.map(({ id: _id, ...row }) => row) },
                { ...applied.page, rows: applied.page.rows.map(({ id: _id, ...row }) => row) }
              );
              assert.equal(testing.activeSession()?.code, applied.code);
            }
          }
        }

        assert.equal(stepCount, steps.length, `${backend} must apply both steps of the composed plan.`);
        const active = testing.activeSession();
        assert.equal(active?.metadata.steps.length, steps.length);
        assert.deepEqual(
          active?.metadata.schema.map((column) => column.name),
          [...opened.metadata.schema.map((column) => column.name), "score", "custom"]
        );
        assert.match(active?.code ?? "", /def clean_data/u, `${backend} must retain executable generated code.`);
        if (backend === "duckdb") {
          assert.doesNotMatch(active?.code ?? "", DUCKDB_FOREIGN_ENGINE_CONVERSION);
        }

        const editedCode = `# edited ${backend} code preview\ndef clean_data(df):\n    return df\n`;
        const priorClipboard = await vscode.env.clipboard.readText();
        testing.setCodeForExport(editedCode);
        const copiedCode = await vscode.commands.executeCommand<string>("openWrangler.copyCode");
        assert.equal(copiedCode, editedCode, `${backend} must copy the edited code buffer.`);
        if ((await vscode.env.clipboard.readText()) === editedCode) {
          await vscode.env.clipboard.writeText(priorClipboard);
        }
        const scriptPath = path.join(directory, `${backend}.clean.py`);
        await assert.rejects(
          testing.exportCodeTo(vscode.Uri.file(sourcePath)),
          /never overwrites the active source/u,
          `${backend} deterministic export must reject the active source.`
        );
        if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT && backend === "pandas") {
          const page = await connectToEditorWorkbench();
          await exerciseRealScriptSaveDialog(page, vscode.Uri.file(sourcePath), scriptPath);
        } else {
          await testing.exportCodeTo(vscode.Uri.file(scriptPath));
        }
        assert.equal(readFileSync(scriptPath, "utf8"), editedCode, `${backend} must export the edited code buffer.`);
        assert.deepEqual(
          readdirSync(directory).filter((name) => name.startsWith(".openwrangler-") && name.endsWith(".tmp")),
          [],
          `${backend} script export must not retain sibling temporary files.`
        );

        const closed = await testing.request({
          kind: "closeSession",
          sessionId: opened.metadata.sessionId,
          revision
        });
        assert.equal(closed.kind, "sessionClosed");
        await waitFor(
          () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
          10_000,
          `${backend} composed-plan session to dispose`
        );
      }

      assertExactBytes(
        readFileSync(sourcePath),
        Buffer.from(original, "utf8"),
        "Operation previews and applies must not alter the source."
      );
    } finally {
      cleanupAcceptanceTemporaryDirectory(directory);
    }
  }

  return {
    exercisePackagedViewingQueries,
    exerciseWideColumnProjection,
    exercisePackagedComposedPlan
  };
}
