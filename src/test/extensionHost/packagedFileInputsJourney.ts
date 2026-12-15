import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import * as vscode from "vscode";
import { type Frame, type Page } from "playwright-core";
import { IMPORT_DETECTION_SAMPLE_BYTES } from "../../extension/files/importDetection";
import type { ColumnReference, GridPage, LiveGridPage, SessionMetadata, SessionSource } from "../../shared/protocol";
import { exactSessionApp } from "./acknowledgedRenderer";
import { assertExactBytes } from "./acceptanceSourceFixture";
import { findExactCustomEditorTab } from "./customEditorTabs";
import type { TestApi } from "./extensionHostTestApi";

export interface PackagedFileInputsJourneyDependencies {
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly acceptSearchableExcelSheet: (
    page: Page,
    testing: TestApi,
    expectedSource: vscode.Uri,
    existingSessionId: string,
    sheetName: string
  ) => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly exerciseLiveImportReconfiguration: (
    testing: TestApi,
    directory: string,
    config: vscode.WorkspaceConfiguration
  ) => Promise<void>;
  readonly fileSourceIdentity: (source: SessionSource) => Pick<SessionSource, "kind" | "label" | "path" | "uri">;
  readonly gridColumnCells: (page: LiveGridPage, columnId: string) => GridPage["rows"][number]["values"];
  readonly gridColumnDisplays: (page: LiveGridPage, columnId: string) => string[];
  readonly isOpenWranglerSessionTab: (tab: vscode.Tab) => boolean;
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
  readonly withBoundedAcceptancePromise: <T>(
    promise: Thenable<T>,
    timeoutMs: number,
    description: string
  ) => Promise<T>;
}

export function createPackagedFileInputsJourney(deps: PackagedFileInputsJourneyDependencies) {
  const {
    GRID_COLUMN_WINDOW,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    acceptSearchableExcelSheet,
    columnReference,
    connectToEditorWorkbench,
    exerciseLiveImportReconfiguration,
    fileSourceIdentity,
    gridColumnCells,
    gridColumnDisplays,
    isOpenWranglerSessionTab,
    packagedFileOpenDiagnostics,
    recordAcceptanceProgress,
    waitFor,
    waitForOpenWranglerGridTarget,
    withBoundedAcceptancePromise
  } = deps;

  async function exercisePackagedFileInputs(testing: TestApi, workspace: vscode.Uri, python: string): Promise<void> {
    // The outer runner removes these sources after editor and runtime settlement.
    const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-file-inputs-"));
    const config = vscode.workspace.getConfiguration("openWrangler");
    const originalBackend = config.get<"auto" | "polars" | "duckdb" | "pandas">("defaultBackend", "auto");
    try {
      writeFileSync(
        path.join(directory, "sample.csv"),
        readFileSync(vscode.Uri.joinPath(workspace, "fixtures", "sample.csv").fsPath)
      );
      const sampleTsv = readFileSync(vscode.Uri.joinPath(workspace, "fixtures", "sample.tsv").fsPath);
      writeFileSync(path.join(directory, "sample-pandas.tsv"), sampleTsv);
      writeFileSync(path.join(directory, "sample-duckdb.tsv"), sampleTsv);
      const sampleJsonl = readFileSync(vscode.Uri.joinPath(workspace, "fixtures", "sample.jsonl").fsPath);
      writeFileSync(path.join(directory, "sample-polars.jsonl"), sampleJsonl);
      writeFileSync(path.join(directory, "sample-duckdb.jsonl"), sampleJsonl);
      writeFileSync(path.join(directory, "configured.csv"), "name;value\nalpha;1\nbeta;2\n", "utf8");
      writeFileSync(
        path.join(directory, "reconfigure.csv"),
        [
          "name;value;category;status;amount;date;note;flag",
          ...Array.from(
            { length: 80 },
            (_, index) =>
              `row-${index};${index};group-${index % 4};${index % 2 === 0 ? "active" : "paused"};${index * 10};2026-07-${String((index % 28) + 1).padStart(2, "0")};note-${index};${index % 2 === 0}`
          )
        ].join("\n") + "\n",
        "utf8"
      );
      writeFileSync(path.join(directory, "configured.tsv"), "name|value\nalpha|1\nbeta|2\n", "utf8");
      const damagedCsvPrefix = Buffer.from(
        `name,value\n${"a".repeat(IMPORT_DETECTION_SAMPLE_BYTES - Buffer.byteLength("name,value\n", "utf8"))}`,
        "utf8"
      );
      assert.equal(damagedCsvPrefix.length, IMPORT_DETECTION_SAMPLE_BYTES);
      writeFileSync(
        path.join(directory, "damaged.csv"),
        Buffer.concat([damagedCsvPrefix, Buffer.from([0xff]), Buffer.from(",1\n", "utf8")])
      );
      writeFileSync(path.join(directory, "damaged.jsonl"), '{"name":"broken"\n', "utf8");
      writeFileSync(path.join(directory, "damaged.parquet"), "PAR1broken", "utf8");
      writeFileSync(path.join(directory, "damaged.xls"), "not-an-excel-workbook", "utf8");
      writeFileSync(
        path.join(directory, "legacy.xls"),
        gunzipSync(
          Buffer.from(
            readFileSync(vscode.Uri.joinPath(workspace, "fixtures", "legacy.xls.gz.base64").fsPath, "utf8").trim(),
            "base64"
          )
        )
      );
      execFileSync(
        python,
        [
          "-c",
          [
            "import sys",
            "from pathlib import Path",
            "import duckdb",
            "import polars as pl",
            "from openpyxl import Workbook",
            "root = Path(sys.argv[1])",
            "pl.DataFrame({'name': ['alpha', 'beta'], 'value': [1, 2], 'active': [True, False]}).write_parquet(root / 'sample.parquet')",
            "connection = duckdb.connect(config={'autoinstall_known_extensions': False, 'autoload_known_extensions': False})",
            "try:",
            "    connection.execute(\"SET TimeZone = 'Pacific/Auckland'\")",
            "    connection.execute(\"CREATE TABLE rich AS SELECT CAST('123456789012345678901234567890.12345678' AS DECIMAL(38,8)) AS exact_decimal, TIMESTAMPTZ '2026-07-16 14:30:00+02:00' AS zoned, [1, 2, NULL]::INTEGER[] AS items, {'label': 'alpha', 'score': 7} AS record UNION ALL SELECT CAST('-0.00000001' AS DECIMAL(38,8)), TIMESTAMPTZ '2026-01-01 00:15:00-08:00', []::INTEGER[], {'label': 'beta', 'score': NULL}\")",
            "    connection.execute(\"COPY rich TO ? (FORMAT PARQUET)\", [str(root / 'sample-duckdb-rich.parquet')])",
            "finally:",
            "    connection.close()",
            "connection = duckdb.connect(str(root / 'sample.duckdb'), config={'autoinstall_known_extensions': False, 'autoload_known_extensions': False})",
            "try:",
            "    connection.execute('CREATE SCHEMA \"decoy schema\"')",
            "    connection.execute('CREATE SCHEMA \"selected schema\"')",
            '    connection.execute("CREATE VIEW \\"decoy schema\\".\\"$(add)\\" AS SELECT \'decoy\' AS label, 99 AS value")',
            "    connection.execute(\"CREATE TABLE \\\"selected schema\\\".\\\"$(add)\\\" AS SELECT * FROM (VALUES ('selected-one', 7), ('selected-two', 11), ('selected-three', 9)) source(label, value)\")",
            "finally:",
            "    connection.close()",
            "workbook = Workbook()",
            "sheet = workbook.active",
            "sheet.title = 'Overview'",
            "sheet.append(['name', 'value', 'active'])",
            "sheet.append(['ignored-alpha', 11, True])",
            "sheet.append(['ignored-beta', 12, False])",
            "sheet = workbook.create_sheet('Sales')",
            "sheet.append(['name', 'value', 'active'])",
            "sheet.append(['alpha', 1, True])",
            "sheet.append(['beta', 2, False])",
            "workbook.save(root / 'sample.xlsx')"
          ].join("\n"),
          directory
        ],
        { encoding: "utf8" }
      );
      const duckdbRichParquetUri = vscode.Uri.file(path.join(directory, "sample-duckdb-rich.parquet"));
      const duckdbRichParquetSource = readFileSync(duckdbRichParquetUri.fsPath);
      const parquetLaunchUri = vscode.Uri.file(path.join(directory, "sample.parquet"));
      const parquetSource = readFileSync(parquetLaunchUri.fsPath);
      recordAcceptanceProgress("verify:file-inputs:canonical:polars:parquet:open");
      await config.update("defaultBackend", "polars", vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand("openWrangler.openFile", parquetLaunchUri);
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.metadata.source.path === parquetLaunchUri.fsPath &&
            active.metadata.backend === "polars" &&
            active.metadata.shape.rows === 2 &&
            active.metadata.shape.columns === 3
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the editor-menu file URI to open through the canonical launch command",
        () =>
          packagedFileOpenDiagnostics(testing, {
            sourceLabel: path.basename(parquetLaunchUri.fsPath),
            backend: "polars",
            shape: { rows: 2, columns: 3 }
          })
      );
      recordAcceptanceProgress("verify:file-inputs:canonical:polars:parquet:opened");
      assertExactBytes(
        readFileSync(parquetLaunchUri.fsPath),
        parquetSource,
        "Opening a source from an editor menu must not modify it."
      );
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        "the editor-menu file session to dispose"
      );
      recordAcceptanceProgress("verify:file-inputs:canonical:polars:parquet:closed");

      {
        const database = vscode.Uri.file(path.join(directory, "sample.duckdb"));
        const databaseBytes = readFileSync(database.fsPath);
        const workbench = await connectToEditorWorkbench();
        const previousTabs = new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));
        const databaseTabs = () =>
          vscode.window.tabGroups.all
            .flatMap((group) => group.tabs)
            .filter(
              (tab) =>
                !previousTabs.has(tab) &&
                isOpenWranglerSessionTab(tab) &&
                tab.label === 'Open Wrangler: "selected schema"."$(add)" (sample.duckdb) (Python · DuckDB)'
            );
        const picker = workbench.locator(".quick-input-widget:visible").filter({ hasText: "Open DuckDB Table" }).last();
        const failures: unknown[] = [];
        let databaseSessionId: string | undefined;
        recordAcceptanceProgress("verify:file-inputs:duckdb:database:pick");
        const opening = Promise.resolve(vscode.commands.executeCommand("openWrangler.openDuckDBTable")).catch(
          (error: unknown) => {
            failures.push(error);
          }
        );
        try {
          await picker.waitFor({ state: "visible", timeout: 10_000 });
          const fileInput = picker.locator(".quick-input-box input").first();
          await fileInput.fill(path.resolve(database.fsPath), { timeout: 10_000 });
          await fileInput.press("Enter", { timeout: 10_000 });
          // VS Code can reuse this widget for the table picker without hiding its title.
          const tableInput = picker.getByPlaceholder(
            "Search shown names (JSON escapes). Database writers are blocked until the viewer closes.",
            { exact: true }
          );
          await tableInput.waitFor({ state: "visible", timeout: 10_000 });
          await tableInput.fill("add", { timeout: 10_000 });
          const choices = picker.locator(".quick-input-list [role='option']");
          const selectedTable = choices
            .filter({ has: workbench.locator(".label-name").filter({ hasText: /^"\\u0024\(add\)"$/u }) })
            .filter({ hasText: "Table · Schema: selected schema" });
          await selectedTable.waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(
            await choices
              .locator(".label-name")
              .filter({ hasText: /^"\\u0024\(add\)"$/u })
              .count(),
            2
          );
          assert.equal(await choices.filter({ hasText: "View · Schema: decoy schema" }).count(), 1);
          await selectedTable.click({ timeout: 10_000 });
          await withBoundedAcceptancePromise(opening, 10_000, "the DuckDB table command to finish");
          if (failures.length > 0) throw failures[0];
          await waitFor(
            () => testing.activeSession()?.metadata.source.path === database.fsPath,
            SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
            "the selected database table to publish its session"
          );
          const active = testing.activeSession();
          assert.ok(active, "The database command must publish its selected table.");
          databaseSessionId = active.sessionId;
          assert.equal(databaseTabs().length, 1, "The database command must create exactly one owned panel.");
          assert.equal(active.metadata.source.kind, "file");
          assert.equal(active.metadata.source.uri, database.toString());
          assert.equal(active.metadata.source.path, database.fsPath);
          assert.deepEqual(active.metadata.source.importOptions, {
            duckdbSchema: "selected schema",
            duckdbTable: "$(add)"
          });
          assert.equal(active.metadata.backend, "duckdb");
          assert.equal(active.metadata.mode, "viewing");
          assert.equal(active.metadata.capabilities.editable, false);
          assert.deepEqual(active.metadata.steps, []);
          assert.equal(active.metadata.draftStep, undefined);
          assert.deepEqual(active.metadata.shape, { rows: 3, columns: 2 });
          assert.deepEqual(active.viewState.filterModel, { logic: "and", filters: [], sort: [] });
          const target = await waitForOpenWranglerGridTarget(workbench, testing, active.sessionId);
          const app = await exactSessionApp(target.frame, active.sessionId);
          assert.ok(app, "The selected database session must own the rendered grid.");
          const loadedRows = app.getByRole("status", { name: "Loaded rows" });
          await loadedRows.filter({ hasText: /^Rows 1 to 3 of 3$/u }).waitFor({ state: "visible", timeout: 10_000 });
          const displayLabel = '"selected schema"."$(add)" (sample.duckdb)';
          const heading = app.getByText(displayLabel, { exact: true });
          await heading.waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(await heading.getAttribute("title", { timeout: 10_000 }), displayLabel);
          await app
            .getByRole("grid", { name: `Data grid for ${displayLabel}`, exact: true })
            .waitFor({ state: "visible", timeout: 10_000 });
          assert.deepEqual(await app.locator('td[data-grid-column="0"]').allInnerTexts(), [
            "selected-one",
            "selected-two",
            "selected-three"
          ]);
          assert.deepEqual(await app.locator('td[data-grid-column="1"]').allInnerTexts(), ["7", "11", "9"]);
          recordAcceptanceProgress("verify:file-inputs:duckdb:database:filter");
          const toggle = app.getByRole("button", { name: "Column profiles and filters" });
          if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click({ timeout: 10_000 });
          const drawer = app.getByRole("complementary", { name: "Column profiles and filters" });
          await drawer.getByRole("tab", { name: "Filters / Sorts", exact: true }).click({ timeout: 10_000 });
          const filter = drawer.locator(".filterSortPanel").first();
          await filter
            .getByLabel("Filter column", { exact: true })
            .selectOption({ label: "value" }, { timeout: 10_000 });
          await filter.getByLabel("Predicate operator", { exact: true }).selectOption("gt", { timeout: 10_000 });
          await filter.getByLabel("gt predicate value", { exact: true }).fill("8", { timeout: 10_000 });
          await filter.getByRole("button", { name: "Add predicate", exact: true }).click({ timeout: 10_000 });
          await waitFor(
            () => testing.sessionSnapshot(active.sessionId)?.metadata.filteredShape.rows === 2,
            30_000,
            "the native database filter to confirm two rows"
          );
          await loadedRows.filter({ hasText: /^Rows 1 to 2 of 2$/u }).waitFor({ state: "visible", timeout: 10_000 });
          assert.deepEqual(await app.locator('td[data-grid-column="0"]').allInnerTexts(), [
            "selected-two",
            "selected-three"
          ]);
          assert.deepEqual(await app.locator('td[data-grid-column="1"]').allInnerTexts(), ["11", "9"]);
          const filtered = testing.sessionSnapshot(active.sessionId);
          assert.ok(filtered, "Filtering must retain the selected database session.");
          assert.deepEqual(filtered.metadata.steps, []);
          assert.equal(filtered.metadata.draftStep, undefined);
          assert.equal(filtered.metadata.mode, "viewing");
          assert.deepEqual(filtered.metadata.shape, { rows: 3, columns: 2 });
        } catch (error) {
          if (!failures.includes(error)) failures.push(error);
        }
        try {
          if (await picker.isVisible()) {
            await picker.locator(".quick-input-box input").first().press("Escape", { timeout: 10_000 });
          }
          await withBoundedAcceptancePromise(opening, 10_000, "the owned database picker to settle before cleanup");
          const tabs = databaseTabs();
          if (tabs.length > 0) assert.equal(await vscode.window.tabGroups.close(tabs, true), true);
          await waitFor(
            () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
            10_000,
            "the database panel and retained reader to close"
          );
          if (databaseSessionId) assert.equal(testing.sessionSnapshot(databaseSessionId), undefined);
          assert.equal(databaseTabs().length, 0);
          assertExactBytes(
            readFileSync(database.fsPath),
            databaseBytes,
            "Database filtering and close must preserve source bytes."
          );
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, "The database picker check or its cleanup failed.");
        recordAcceptanceProgress("verify:file-inputs:duckdb:database:closed");
      }

      recordAcceptanceProgress("verify:file-inputs:configured");
      await exerciseConfiguredFileImportOptions(testing, directory);
      recordAcceptanceProgress("verify:file-inputs:corrupt");
      await exerciseCorruptFileFailures(testing, directory, config);
      if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
        recordAcceptanceProgress("verify:file-inputs:configured:public-excel");
        await exercisePublicLegacyExcelImportOptions(testing, directory, config);
        recordAcceptanceProgress("verify:file-inputs:reconfigure");
        await exerciseLiveImportReconfiguration(testing, directory, config);
      }

      const fixtures: Array<{
        uri: vscode.Uri;
        backend: "polars" | "duckdb" | "pandas";
        shape: { rows: number; columns: number };
        verify?: () => Promise<void>;
      }> = [
        {
          uri: vscode.Uri.file(path.join(directory, "sample-pandas.tsv")),
          backend: "pandas" as const,
          shape: { rows: 4, columns: 4 }
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample-duckdb.tsv")),
          backend: "duckdb" as const,
          shape: { rows: 4, columns: 4 }
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample-polars.jsonl")),
          backend: "polars" as const,
          shape: { rows: 4, columns: 4 }
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample-duckdb.jsonl")),
          backend: "duckdb" as const,
          shape: { rows: 4, columns: 4 }
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample.csv")),
          backend: "duckdb" as const,
          shape: { rows: 4, columns: 4 }
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample.parquet")),
          backend: "polars" as const,
          shape: { rows: 2, columns: 3 }
        },
        {
          uri: duckdbRichParquetUri,
          backend: "duckdb" as const,
          shape: { rows: 2, columns: 4 },
          verify: () => verifyDuckDBRichParquetPage(testing, duckdbRichParquetUri, duckdbRichParquetSource)
        },
        {
          uri: vscode.Uri.file(path.join(directory, "sample.xlsx")),
          backend: "polars" as const,
          shape: { rows: 2, columns: 3 }
        }
      ];

      for (const fixture of fixtures) {
        const extension = path.extname(fixture.uri.fsPath).slice(1).toLowerCase();
        const checkpoint = `verify:file-inputs:${fixture.backend}:${extension}`;
        // Reopen Editor With offers the text data editor for delimited and JSON Lines files.
        const viewType = ["parquet", "xlsx"].includes(extension)
          ? "openWrangler.viewer"
          : "openWrangler.textDataViewer";
        recordAcceptanceProgress(`${checkpoint}:open`);
        await config.update("defaultBackend", fixture.backend, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand("vscode.openWith", fixture.uri, viewType, vscode.ViewColumn.One);
        await waitFor(
          () => {
            const active = testing.activeSession();
            return (
              active?.metadata.source.path === fixture.uri.fsPath &&
              active.metadata.backend === fixture.backend &&
              active.metadata.shape.rows === fixture.shape.rows &&
              active.metadata.shape.columns === fixture.shape.columns &&
              findExactCustomEditorTab<vscode.Tab>(vscode.window.tabGroups.all, viewType, fixture.uri.toString()) !==
                undefined
            );
          },
          SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
          `${path.basename(fixture.uri.fsPath)} to open through the packaged custom editor`,
          () =>
            packagedFileOpenDiagnostics(testing, {
              sourceLabel: path.basename(fixture.uri.fsPath),
              backend: fixture.backend,
              shape: fixture.shape
            })
        );
        recordAcceptanceProgress(`${checkpoint}:opened`);
        await fixture.verify?.();
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        await waitFor(
          () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
          10_000,
          `${path.basename(fixture.uri.fsPath)} to dispose its session and runtime`
        );
        recordAcceptanceProgress(`${checkpoint}:closed`);
      }
    } finally {
      await config.update("defaultBackend", originalBackend, vscode.ConfigurationTarget.Global);
    }
  }

  async function verifyDuckDBRichParquetPage(
    testing: TestApi,
    source: vscode.Uri,
    originalBytes: Buffer
  ): Promise<void> {
    const active = testing.activeSession();
    assert.ok(active, "The rich DuckDB Parquet fixture must publish an active session.");
    assert.equal(active.metadata.backend, "duckdb");
    assert.equal(active.metadata.source.path, source.fsPath);
    assert.deepEqual(
      active.metadata.schema.map((column) => [column.name, column.type]),
      [
        ["exact_decimal", "decimal"],
        ["zoned", "datetime"],
        ["items", "list"],
        ["record", "struct"]
      ]
    );

    const response = await testing.request(
      {
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "packaged-duckdb-rich-parquet-page",
        sessionId: active.sessionId,
        revision: active.metadata.revision,
        offset: 0,
        limit: 20,
        filterModel: active.metadata.filterModel
      },
      { ephemeralPage: true }
    );
    assert.equal(
      response.kind,
      "page",
      "The rich DuckDB Parquet fixture must return a typed page." +
        (response.kind === "error"
          ? ` ${JSON.stringify({ code: response.code.slice(0, 80), recoverable: response.recoverable })}`
          : "")
    );
    if (response.kind !== "page") return;

    assert.deepEqual(gridColumnCells(response.page, columnReference(response.metadata, "exact_decimal").id)[0], {
      kind: "decimal",
      raw: "123456789012345678901234567890.12345678",
      display: "123456789012345678901234567890.12345678",
      isNull: false,
      isNaN: false
    });
    assert.deepEqual(gridColumnCells(response.page, columnReference(response.metadata, "zoned").id)[0], {
      kind: "datetime",
      raw: "2026-07-16T12:30:00+00:00",
      display: "2026-07-16T12:30:00+00:00",
      isNull: false,
      isNaN: false
    });
    assert.deepEqual(gridColumnCells(response.page, columnReference(response.metadata, "items").id)[0], {
      kind: "list",
      raw: [1, 2, null],
      display: "[1,2,null]",
      isNull: false,
      isNaN: false
    });
    assert.deepEqual(gridColumnCells(response.page, columnReference(response.metadata, "record").id)[0], {
      kind: "struct",
      raw: { label: "alpha", score: 7 },
      display: '{"label":"alpha","score":7}',
      isNull: false,
      isNaN: false
    });
    assertExactBytes(
      readFileSync(source.fsPath),
      originalBytes,
      "Opening rich DuckDB Parquet data must not modify it."
    );

    const replacement = `${source.fsPath}.replacement`;
    writeFileSync(replacement, Buffer.concat([originalBytes, Buffer.from([0])]));
    let replacementCommitted = false;
    await waitFor(
      () => {
        const state = testing.sessionSchedulerState(active.sessionId);
        if (!state?.quiescent) return false;
        // Keep the final scheduler check and source replacement in one
        // extension-host turn. A late webview request cannot start between them.
        renameSync(replacement, source.fsPath);
        replacementCommitted = true;
        return true;
      },
      10_000,
      "the rich DuckDB session scheduler to quiesce before source replacement",
      () =>
        JSON.stringify({
          scheduler: testing.sessionSchedulerState(active.sessionId),
          coordinator: testing.diagnostics()
        })
    );
    assert.equal(replacementCommitted, true, "The rich DuckDB source replacement must commit exactly once.");

    const invalidated = await testing.request({
      kind: "getPage",
      ...GRID_COLUMN_WINDOW,
      viewRequestId: "packaged-duckdb-rich-parquet-source-replaced",
      sessionId: active.sessionId,
      revision: response.revision,
      offset: 0,
      limit: 20,
      filterModel: response.metadata.filterModel
    });
    assert.equal(invalidated.kind, "error", "Replacing the rich DuckDB source must invalidate the live session.");
    if (invalidated.kind !== "error") return;
    assert.equal(invalidated.code, "engine_error");
    assert.equal(invalidated.recoverable, true);
    assert.match(invalidated.message, /source file.*changed or is no longer available.*Reopen the file/iu);
    assert.equal(invalidated.viewRequestId, "packaged-duckdb-rich-parquet-source-replaced");
  }

  async function exerciseConfiguredFileImportOptions(testing: TestApi, directory: string): Promise<void> {
    const csvPath = path.join(directory, "configured.csv");
    const tsvPath = path.join(directory, "configured.tsv");
    const excelPath = path.join(directory, "sample.xlsx");
    const legacyExcelPath = path.join(directory, "legacy.xls");
    const csvBytes = readFileSync(csvPath);
    const tsvBytes = readFileSync(tsvPath);
    const excelBytes = readFileSync(excelPath);
    const legacyExcelBytes = readFileSync(legacyExcelPath);

    const rejected = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: {
        kind: "file",
        label: "configured.csv",
        path: csvPath,
        importOptions: { delimiter: "", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      },
      backend: "polars",
      pageSize: 20,
      mode: "viewing"
    });
    assert.equal(rejected.kind, "error", "Malformed import options must fail before a session is retained.");
    if (rejected.kind === "error") {
      assert.equal(rejected.code, "invalid_request");
      assert.match(rejected.message, /delimiter must contain exactly one Unicode code point/u);
    }
    assert.equal(testing.diagnostics().sessionCount, 0, "An invalid import attempt must not retain a session.");
    await waitFor(
      () => !testing.runtimeRunning(),
      10_000,
      "the invalid import attempt to release its standalone runtime"
    );

    const cases: Array<{
      label: string;
      source: SessionSource;
      backend: "polars" | "pandas";
      expectedColumns: string[];
      expectedFirstColumn: string[];
    }> = [
      {
        label: "non-default CSV delimiter",
        source: {
          kind: "file",
          label: "configured.csv",
          path: csvPath,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        backend: "polars",
        expectedColumns: ["name", "value"],
        expectedFirstColumn: ["alpha", "beta"]
      },
      {
        label: "non-default TSV delimiter",
        source: {
          kind: "file",
          label: "configured.tsv",
          path: tsvPath,
          importOptions: { delimiter: "|", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        backend: "pandas",
        expectedColumns: ["name", "value"],
        expectedFirstColumn: ["alpha", "beta"]
      },
      {
        label: "Excel sheet name",
        source: {
          kind: "file",
          label: "sample.xlsx",
          path: excelPath,
          importOptions: { sheetName: "Sales" }
        },
        backend: "polars",
        expectedColumns: ["name", "value", "active"],
        expectedFirstColumn: ["alpha", "beta"]
      },
      {
        label: "zero-based Excel sheet index",
        source: {
          kind: "file",
          label: "sample.xlsx",
          path: excelPath,
          importOptions: { sheetIndex: 1 }
        },
        backend: "pandas",
        expectedColumns: ["name", "value", "active"],
        expectedFirstColumn: ["alpha", "beta"]
      },
      {
        label: "BIFF Excel sheet index in Polars",
        source: {
          kind: "file",
          label: "legacy.xls",
          path: legacyExcelPath,
          importOptions: { sheetIndex: 1 }
        },
        backend: "polars",
        expectedColumns: ["name", "value", "active"],
        expectedFirstColumn: ["second", "résumé"]
      },
      {
        label: "BIFF Excel sheet index in Pandas",
        source: {
          kind: "file",
          label: "legacy.xls",
          path: legacyExcelPath,
          importOptions: { sheetIndex: 1 }
        },
        backend: "pandas",
        expectedColumns: ["name", "value", "active"],
        expectedFirstColumn: ["second", "résumé"]
      }
    ];
    const openedSessions: Array<{ sessionId: string; revision: number }> = [];
    try {
      for (const candidate of cases) {
        recordAcceptanceProgress(
          `verify:file-inputs:configured:${candidate.backend}:${candidate.label.replaceAll(" ", "-")}:open`
        );
        const opened = await testing.request({
          kind: "openSession",
          ...GRID_COLUMN_WINDOW,
          source: candidate.source,
          backend: candidate.backend,
          pageSize: 20,
          mode: "viewing"
        });
        assert.equal(opened.kind, "sessionOpened", `${candidate.label} must open through ${candidate.backend}.`);
        if (opened.kind !== "sessionOpened") continue;
        openedSessions.push({
          sessionId: opened.metadata.sessionId,
          revision: opened.metadata.revision
        });
        assert.equal(opened.metadata.backend, candidate.backend);
        assert.deepEqual(opened.metadata.source, candidate.source);
        assert.deepEqual(
          opened.metadata.schema.map((column) => column.name),
          candidate.expectedColumns
        );
        const firstColumn = opened.metadata.schema[0];
        assert.ok(firstColumn, `${candidate.label} must expose its first selected column.`);
        assert.deepEqual(gridColumnDisplays(opened.page, firstColumn.id), candidate.expectedFirstColumn);
        recordAcceptanceProgress(
          `verify:file-inputs:configured:${candidate.backend}:${candidate.label.replaceAll(" ", "-")}:opened`
        );
      }
    } finally {
      for (const session of openedSessions.reverse()) {
        const closed = await testing.request({
          kind: "closeSession",
          sessionId: session.sessionId,
          revision: session.revision
        });
        assert.equal(closed.kind, "sessionClosed");
      }
    }
    await waitFor(
      () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
      10_000,
      "the configured import sessions to close without retaining a runtime"
    );
    assertExactBytes(readFileSync(csvPath), csvBytes, "Configured CSV import must not modify its source.");
    assertExactBytes(readFileSync(tsvPath), tsvBytes, "Configured TSV import must not modify its source.");
    assertExactBytes(readFileSync(excelPath), excelBytes, "Excel sheet selection must not modify its workbook.");
    assertExactBytes(
      readFileSync(legacyExcelPath),
      legacyExcelBytes,
      "BIFF Excel sheet selection must not modify its workbook."
    );
  }

  async function exercisePublicLegacyExcelImportOptions(
    testing: TestApi,
    directory: string,
    config: vscode.WorkspaceConfiguration
  ): Promise<void> {
    const page = await connectToEditorWorkbench();
    const source = vscode.Uri.file(path.join(directory, "legacy.xls"));
    const sourceBytes = readFileSync(source.fsPath);

    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await waitFor(
      () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
      10_000,
      "the public BIFF import scenarios to start without a retained session or runtime"
    );

    for (const scenario of [
      {
        backend: "polars" as const
      },
      {
        backend: "pandas" as const
      }
    ] as const) {
      const checkpoint = `verify:file-inputs:configured:public-excel:${scenario.backend}`;
      await config.update("defaultBackend", scenario.backend, vscode.ConfigurationTarget.Global);
      recordAcceptanceProgress(`${checkpoint}:open`);
      await vscode.commands.executeCommand("openWrangler.openFile", source);

      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.metadata.source.path === source.fsPath &&
            active.metadata.backend === scenario.backend &&
            active.metadata.shape.rows === 1 &&
            active.metadata.shape.columns === 3
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        `legacy.xls to open its first worksheet automatically through the public ${scenario.backend} workflow`,
        () =>
          packagedFileOpenDiagnostics(testing, {
            sourceLabel: path.basename(source.fsPath),
            backend: scenario.backend,
            shape: { rows: 1, columns: 3 }
          })
      );

      assert.equal(
        await page.locator(".quick-input-widget:visible").filter({ hasText: "Excel sheet" }).count(),
        0,
        `The public ${scenario.backend} BIFF workflow must open its first worksheet without an import prompt.`
      );
      const initiallyActive = testing.activeSession();
      assert.ok(initiallyActive, `The public ${scenario.backend} BIFF workflow must publish an active session.`);
      const stableSessionId = initiallyActive.sessionId;
      const stableSourceIdentity = fileSourceIdentity(initiallyActive.metadata.source);
      assert.deepEqual(
        initiallyActive.metadata.source.importOptions,
        { sheetIndex: 0 },
        `The public ${scenario.backend} BIFF workflow must record its automatic first-sheet selection.`
      );
      assert.deepEqual(
        initiallyActive.metadata.schema.map((column) => column.name),
        ["name", "value", "active"],
        `The public ${scenario.backend} BIFF workflow must expose the first worksheet schema.`
      );
      const initialFirstColumn = initiallyActive.metadata.schema[0];
      assert.ok(initialFirstColumn, `The public ${scenario.backend} BIFF workflow must expose its first column.`);
      const initialGrid = await testing.request(
        {
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          viewRequestId: `public-biff-${scenario.backend}-initial`,
          sessionId: stableSessionId,
          revision: initiallyActive.metadata.revision,
          offset: 0,
          limit: 20,
          filterModel: initiallyActive.metadata.filterModel
        },
        { ephemeralPage: true }
      );
      assert.equal(
        initialGrid.kind,
        "page",
        initialGrid.kind === "error"
          ? `The public ${scenario.backend} BIFF first-sheet page failed (${initialGrid.code.slice(0, 80)}, recoverable=${initialGrid.recoverable}).`
          : `The public ${scenario.backend} BIFF workflow must return its automatic first-sheet page.`
      );
      if (initialGrid.kind !== "page") {
        throw new Error(`The public ${scenario.backend} BIFF workflow did not return its first-sheet page.`);
      }
      assert.deepEqual(
        gridColumnDisplays(initialGrid.page, initialFirstColumn.id),
        ["first"],
        `The public ${scenario.backend} BIFF workflow must initially read the first worksheet.`
      );
      assertExactBytes(
        readFileSync(source.fsPath),
        sourceBytes,
        `The public ${scenario.backend} automatic BIFF open must not modify its source.`
      );
      recordAcceptanceProgress(`${checkpoint}:opened-first-sheet`);

      recordAcceptanceProgress(`${checkpoint}:change-sheet`);
      const changingSheet = vscode.commands.executeCommand("openWrangler.changeImportOptions");
      await acceptSearchableExcelSheet(page, testing, source, stableSessionId, "second");
      await changingSheet;
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.sessionId === stableSessionId &&
            active.metadata.source.path === source.fsPath &&
            active.metadata.backend === scenario.backend &&
            active.metadata.source.importOptions?.sheetName === "second" &&
            active.metadata.shape.rows === 2 &&
            active.metadata.shape.columns === 3
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        `the public ${scenario.backend} BIFF session to adopt the selected worksheet by name`,
        () =>
          packagedFileOpenDiagnostics(testing, {
            sourceLabel: path.basename(source.fsPath),
            backend: scenario.backend,
            shape: { rows: 2, columns: 3 }
          })
      );

      const active = testing.activeSession();
      assert.ok(active, `The reconfigured public ${scenario.backend} BIFF workflow must remain active.`);
      assert.equal(
        active.sessionId,
        stableSessionId,
        `The public ${scenario.backend} worksheet change must retain the public session identity.`
      );
      assert.deepEqual(
        fileSourceIdentity(active.metadata.source),
        stableSourceIdentity,
        `The public ${scenario.backend} worksheet change must retain the exact source identity.`
      );
      assert.deepEqual(
        active.metadata.source.importOptions,
        { sheetName: "second" },
        `The public ${scenario.backend} BIFF workflow must preserve its selected worksheet name.`
      );
      assert.deepEqual(
        active.metadata.schema.map((column) => column.name),
        ["name", "value", "active"],
        `The public ${scenario.backend} BIFF workflow must expose the selected worksheet schema.`
      );
      assert.equal(
        testing.diagnostics().sessions.filter((session) => session.publicId === stableSessionId).length,
        1,
        `The public ${scenario.backend} worksheet change must retain exactly one private session owner.`
      );
      const firstColumn = active.metadata.schema[0];
      assert.ok(firstColumn, `The public ${scenario.backend} BIFF workflow must expose its first column.`);
      const grid = await testing.request(
        {
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          viewRequestId: `public-biff-${scenario.backend}-second`,
          sessionId: active.sessionId,
          revision: active.metadata.revision,
          offset: 0,
          limit: 20,
          filterModel: active.metadata.filterModel
        },
        { ephemeralPage: true }
      );
      assert.equal(
        grid.kind,
        "page",
        grid.kind === "error"
          ? `The public ${scenario.backend} BIFF selected-sheet page failed (${grid.code.slice(0, 80)}, recoverable=${grid.recoverable}).`
          : `The public ${scenario.backend} BIFF workflow must return a live grid page.`
      );
      if (grid.kind !== "page") {
        throw new Error(`The public ${scenario.backend} BIFF workflow did not return a page.`);
      }
      assert.deepEqual(
        gridColumnDisplays(grid.page, firstColumn.id),
        ["second", "résumé"],
        `The public ${scenario.backend} BIFF workflow must read the selected worksheet.`
      );
      assertExactBytes(
        readFileSync(source.fsPath),
        sourceBytes,
        `The public ${scenario.backend} BIFF workflow must not modify its source.`
      );
      recordAcceptanceProgress(`${checkpoint}:changed-sheet`);

      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        `the public ${scenario.backend} BIFF session and runtime to close`
      );
      assert.equal(
        testing.activeSession(),
        undefined,
        `Closing the public ${scenario.backend} BIFF panel must deactivate it.`
      );
      assertExactBytes(
        readFileSync(source.fsPath),
        sourceBytes,
        `Closing the public ${scenario.backend} BIFF workflow must leave its source byte-identical.`
      );
      recordAcceptanceProgress(`${checkpoint}:closed`);
    }
  }

  async function exerciseCorruptFileFailures(
    testing: TestApi,
    directory: string,
    config: vscode.WorkspaceConfiguration
  ): Promise<void> {
    await config.update("defaultBackend", "auto", vscode.ConfigurationTarget.Global);
    for (const name of ["damaged.csv", "damaged.jsonl", "damaged.parquet", "damaged.xls"]) {
      const uri = vscode.Uri.file(path.join(directory, name));
      const sourceBytes = readFileSync(uri.fsPath);
      const generationBeforeOpen = testing.runtimeGeneration();
      recordAcceptanceProgress(`verify:file-inputs:corrupt:${path.extname(name).slice(1)}:open`);
      await vscode.commands.executeCommand("vscode.openWith", uri, "openWrangler.viewer", vscode.ViewColumn.One);
      await waitFor(
        () =>
          testing.runtimeGeneration() > generationBeforeOpen &&
          testing.diagnostics().sessionCount === 0 &&
          !testing.runtimeRunning(),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        `${name} to fail without retaining a session or runtime`
      );
      assert.equal(testing.activeSession(), undefined, `${name} must not publish an active session.`);
      assertExactBytes(
        readFileSync(uri.fsPath),
        sourceBytes,
        `${name} must remain byte-identical after a failed open.`
      );
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        `${name} failure panel to close without retained runtime state`
      );
      recordAcceptanceProgress(`verify:file-inputs:corrupt:${path.extname(name).slice(1)}:closed`);
    }
  }

  return {
    exercisePackagedFileInputs
  };
}
