import * as assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { type Locator, type Page } from "playwright-core";
import { insertGeneratedNotebookCell } from "../../extension/notebooks/notebookInsertion";
import { OPEN_WRANGLER_MIME_V2, type NotebookOutputPayload } from "../../shared/notebookOutput";
import type {
  ColumnReference,
  GridPage,
  LiveGridPage,
  OpenWranglerResponse,
  SessionMetadata,
  TransformStep
} from "../../shared/protocol";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import { notebookTab } from "./rendererProvenance";
import type { TestApi } from "./extensionHostTestApi";
import { exercisePandasIndexFidelityJourney, pandasIndexFixtureSetupCode } from "./pandasIndexFidelityJourney";

export interface PackagedNotebookFakeJupyterApi {
  testing: {
    execute(uri: vscode.Uri, code: string): Promise<string>;
    restart(uri: vscode.Uri, setupCode?: string): Promise<number>;
    setDenied(value: boolean): void;
    denialCalls(): number;
    stats(uri: vscode.Uri): { generation: number; executions: number } | undefined;
    lookupCalls(uri: vscode.Uri): number;
  };
}

type SavedNotebookPayload = Omit<NotebookOutputPayload, "metadata"> & {
  metadata: Omit<SessionMetadata, "protocolVersion"> & {
    protocolVersion: 2;
  };
};

export interface PackagedNotebookFlowsDependencies {
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly columnReferenceAt: (metadata: SessionMetadata, position: number) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly disposePackagedSessionPanel: (testing: TestApi, sessionId: string, description: string) => Promise<void>;
  readonly exercisePackagedLinkedRendererLiveOpen: (
    testing: TestApi,
    jupyter: PackagedNotebookFakeJupyterApi,
    directory: string
  ) => Promise<void>;
  readonly exercisePackagedRendererProvenance: (
    testing: TestApi,
    jupyter: PackagedNotebookFakeJupyterApi,
    originNotebook: vscode.NotebookDocument,
    payloadTemplate: SavedNotebookPayload,
    directory: string
  ) => Promise<void>;
  readonly exercisePackagedSameGroupRendererSwitch: (
    jupyter: PackagedNotebookFakeJupyterApi,
    originNotebook: vscode.NotebookDocument,
    payloadTemplate: SavedNotebookPayload,
    directory: string
  ) => Promise<void>;
  readonly gridColumnCells: (page: LiveGridPage, columnId: string) => GridPage["rows"][number]["values"];
  readonly gridColumnDisplays: (page: LiveGridPage, columnId: string) => string[];
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly synchronizedSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    context: string,
    timeoutMs?: number
  ) => Promise<Locator>;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
}

type FakeJupyterApi = PackagedNotebookFakeJupyterApi;

export function createPackagedNotebookFlows(deps: PackagedNotebookFlowsDependencies) {
  const {
    GRID_COLUMN_WINDOW,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    columnReference,
    columnReferenceAt,
    connectToEditorWorkbench,
    disposePackagedSessionPanel,
    exercisePackagedLinkedRendererLiveOpen,
    exercisePackagedRendererProvenance,
    exercisePackagedSameGroupRendererSwitch,
    gridColumnCells,
    gridColumnDisplays,
    recordAcceptanceProgress,
    synchronizedSessionApp,
    waitFor
  } = deps;

  async function exercisePackagedNotebookFlows(testing: TestApi): Promise<void> {
    recordAcceptanceProgress("verify:notebook:fixture");
    const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-notebook-"));
    const notebookPath = path.join(directory, "notebook-acceptance.ipynb");
    const configuration = vscode.workspace.getConfiguration("openWrangler");
    const originalMode = configuration.get<"viewing" | "editing">("notebookStartMode", "viewing");
    const originalWorkspacePreviewProvider = configuration.inspect<
      "ask" | "openWrangler" | "dataWrangler" | "disabled"
    >("notebookPreviewProvider")?.workspaceValue;
    let previewProviderOverridden = false;
    const page: GridPage = {
      offset: 0,
      limit: 1,
      totalRows: 1,
      columnIds: ["c:0"],
      rows: [
        {
          id: "r:0",
          rowNumber: 0,
          values: [{ kind: "integer", raw: 1, display: "1", isNull: false, isNaN: false }]
        }
      ]
    };
    const schema: SessionMetadata["schema"] = [
      { id: "c:0", name: "value", position: 0, rawType: "Int64", type: "integer", nullable: false }
    ];
    const currentPayload: Omit<NotebookOutputPayload, "metadata"> & {
      metadata: Omit<NotebookOutputPayload["metadata"], "protocolVersion"> & { protocolVersion: 2 };
    } = {
      mimeVersion: 2,
      metadata: {
        protocolVersion: 2,
        sessionId: "snapshot",
        revision: 0,
        backend: "polars",
        mode: "viewing",
        source: {
          kind: "notebookOutput",
          label: "renderer provenance A",
          variableName: "renderer_frame"
        },
        capabilities: {
          editable: false,
          lazy: false,
          cancel: false,
          exportCsv: false,
          exportParquet: false,
          notebookInsert: false
        },
        shape: { rows: 1, columns: 1 },
        filteredShape: { rows: 1, columns: 1 },
        schema,
        filterModel: { filters: [], sort: [] },
        steps: []
      },
      page,
      summaries: []
    };
    writeFileSync(
      notebookPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            execution_count: 1,
            metadata: {},
            outputs: [
              {
                output_type: "display_data",
                metadata: {},
                data: {
                  "text/plain": ["Open Wrangler saved output"],
                  [OPEN_WRANGLER_MIME_V2]: currentPayload
                }
              }
            ],
            source: ["value = 1"]
          }
        ],
        metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
        nbformat: 4,
        nbformat_minor: 5
      })
    );

    try {
      recordAcceptanceProgress("verify:notebook:document-open");
      await configuration.update("notebookStartMode", "editing", vscode.ConfigurationTarget.Workspace);
      const notebook = await vscode.workspace.openNotebookDocument(vscode.Uri.file(notebookPath));
      await vscode.window.showNotebookDocument(notebook);
      const outputMimes = notebook.cellAt(0).outputs.flatMap((output) => output.items.map((item) => item.mime));
      assert.ok(outputMimes.includes(OPEN_WRANGLER_MIME_V2), "MIME v2 output must be registered in a real notebook.");

      recordAcceptanceProgress("verify:notebook:direct-insertion");
      const inserted = await insertGeneratedNotebookCell(notebook, 1, "def clean_data(df):\n    return df\n", {
        source: "df",
        backend: "polars",
        languageId: "python"
      });
      assert.deepEqual(inserted, { status: "applied" });
      assert.equal(notebook.cellCount, 2);
      assert.equal(notebook.cellAt(1).document.getText(), "def clean_data(df):\n    return df\n");
      assert.deepEqual(notebook.cellAt(1).metadata.openWrangler, {
        source: "df",
        backend: "polars",
        languageId: "python",
        generated: true,
        insertionId: notebook.cellAt(1).metadata.openWrangler.insertionId
      });
      assert.equal(typeof notebook.cellAt(1).metadata.openWrangler.insertionId, "string");

      recordAcceptanceProgress("verify:notebook:jupyter-activate");
      const jupyterExtension = vscode.extensions.getExtension<FakeJupyterApi>("ms-toolsai.jupyter");
      assert.ok(jupyterExtension, "The stable Jupyter API acceptance extension must be available.");
      const jupyter = await jupyterExtension.activate();
      const setupCode = [
        "import pandas as pd",
        "import polars as pl",
        "pandas_frame = pd.DataFrame({'value': [1, 2], 'label': ['a', 'b']})",
        "duplicate_frame = pd.DataFrame([[2, 10.26, 'a', 'red', 'x', '2024-01-02', '2020-05-06'], [1, 20.74, 'b', 'blue', 'y', '2024-02-03', '2021-06-07'], [2, 10.26, 'c', 'red', 'z', '2024-03-04', '2022-07-08'], [2, None, 'd', 'green', 'x', '2024-04-05', '2023-08-09']], columns=['duplicate', 'duplicate', 7, 'category', 'category', 'when', 'when'])",
        "duplicate_frame_source = duplicate_frame.copy(deep=True)",
        "structural_frame = duplicate_frame.copy(deep=True)",
        "structural_frame_source = structural_frame.copy(deep=True)",
        "identity_frame = duplicate_frame.copy(deep=True)",
        "identity_frame.iloc[:, 2] = ['alpha', 'bravo', 'charlie', 'delta']",
        "identity_frame_source = identity_frame.copy(deep=True)",
        ...pandasIndexFixtureSetupCode(),
        "polars_frame = pl.DataFrame({'value': [3, 4], 'label': ['c', 'd']})",
        "renderer_frame = pl.DataFrame({'value': [101]})"
      ].join("\n");
      recordAcceptanceProgress("verify:notebook:kernel-setup");
      await jupyter.testing.execute(notebook.uri, setupCode);

      recordAcceptanceProgress("verify:notebook:pandas-basic:open");
      const pandasOpenResponse = testing.observeNextNotebookPanelOpen({
        uri: notebook.uri.toString(),
        variableName: "pandas_frame"
      });
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "pandas_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => {
          const response = pandasOpenResponse();
          if (response?.kind === "error") {
            throw new Error(
              `The packaged Pandas notebook variable session failed: ${JSON.stringify({
                kind: response.kind,
                code: response.code.slice(0, 80),
                recoverable: response.recoverable
              })}.`
            );
          }
          const session = testing.activeSession();
          return (
            response?.kind === "sessionOpened" &&
            session?.sessionId === response.metadata.sessionId &&
            session?.metadata.source.kind === "notebookVariable" &&
            session.metadata.source.uri === notebook.uri.toString() &&
            session.metadata.source.variableName === "pandas_frame"
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the packaged Pandas notebook variable session",
        () => {
          const response = pandasOpenResponse();
          return JSON.stringify(
            response?.kind === "error"
              ? { kind: response.kind, code: response.code.slice(0, 80), recoverable: response.recoverable }
              : { kind: response?.kind ?? null }
          );
        }
      );
      let active = testing.activeSession();
      assert.equal(active?.metadata.backend, "pandas");
      assert.equal(active?.metadata.capabilities.notebookInsert, true);
      if (!active) throw new Error("Pandas notebook session did not become active.");
      recordAcceptanceProgress("verify:notebook:pandas-basic:page");
      const pandasPage = await testing.request(
        {
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          viewRequestId: "notebook-pandas-page",
          sessionId: active.sessionId,
          revision: active.metadata.revision,
          offset: 0,
          limit: 10,
          filterModel: active.metadata.filterModel
        },
        { ephemeralPage: true }
      );
      assert.equal(
        pandasPage.kind,
        "page",
        pandasPage.kind === "error"
          ? `Pandas notebook page failed (${pandasPage.code.slice(0, 80)}, recoverable=${pandasPage.recoverable}).`
          : "Pandas notebook page must resolve."
      );
      if (pandasPage.kind !== "page") throw new Error("Pandas notebook page did not resolve.");
      assert.equal(pandasPage.page.rows[1]?.values[0]?.display, "2");
      recordAcceptanceProgress("verify:notebook:pandas-basic:preview");
      const preview = await testing.request({
        kind: "previewStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: active.sessionId,
        revision: pandasPage.revision,
        step: {
          id: "notebook-score",
          kind: "formula",
          params: {
            leftColumn: columnReference(active.metadata, "value"),
            operator: "multiply",
            value: 2,
            newColumn: "score"
          }
        },
        offset: 0,
        limit: 10
      });
      assert.equal(preview.kind, "stepPreview");
      if (preview.kind !== "stepPreview") throw new Error("Pandas notebook step did not preview.");
      recordAcceptanceProgress("verify:notebook:pandas-basic:apply");
      const applied = await testing.request({
        kind: "applyDraft",
        ...GRID_COLUMN_WINDOW,
        sessionId: active.sessionId,
        revision: preview.revision,
        offset: 0,
        limit: 10
      });
      assert.equal(applied.kind, "planUpdated");
      if (applied.kind !== "planUpdated") throw new Error("Pandas notebook step did not apply.");
      const editedNotebookCode = "# edited notebook export\ndef clean_data(df):\n    return df\n";
      testing.setCodeForExport(editedNotebookCode);
      const insertionIndex = notebook.cellCount;
      recordAcceptanceProgress("verify:notebook:pandas-basic:insert");
      await vscode.commands.executeCommand("openWrangler.insertNotebookCode");
      await waitFor(
        () => notebook.cellCount === insertionIndex + 1,
        10_000,
        "the notebook export command to insert a cell"
      );
      assert.equal(notebook.cellAt(insertionIndex).document.getText(), editedNotebookCode);
      const pandasInsertionMetadata = notebook.cellAt(insertionIndex).metadata.openWrangler;
      assert.deepEqual(pandasInsertionMetadata, {
        source: "pandas_frame",
        backend: "pandas",
        languageId: "python",
        generated: true,
        insertionId: pandasInsertionMetadata.insertionId
      });
      assert.equal(typeof pandasInsertionMetadata.insertionId, "string");
      recordAcceptanceProgress("verify:notebook:pandas-basic:close");
      await disposePackagedSessionPanel(testing, active.sessionId, "the Pandas notebook session");
      await waitFor(() => testing.diagnostics().sessionCount === 0, 10_000, "the Pandas notebook session to close");

      if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
        const workbench = await connectToEditorWorkbench();
        await exercisePandasIndexFidelityJourney({
          testing,
          notebookUri: notebook.uri,
          executeNotebook: (code) => jupyter.testing.execute(notebook.uri, code),
          workbench,
          sessionApp: (sessionId, description) =>
            synchronizedSessionApp(
              workbench,
              testing,
              sessionId,
              `${description} must render its confirmed shared-webview state.`
            ),
          disposeSession: disposePackagedSessionPanel,
          createTemporaryDirectory: () => mkdtempSync(path.join(tmpdir(), "openwrangler-pandas-index-")),
          cleanupTemporaryDirectory: cleanupAcceptanceTemporaryDirectory,
          recordProgress: recordAcceptanceProgress,
          waitFor,
          sessionOpenTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
        });
      }

      recordAcceptanceProgress("verify:notebook:pandas-duplicates:open");
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "duplicate_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => testing.activeSession()?.metadata.source.variableName === "duplicate_frame",
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the packaged duplicate-column Pandas notebook variable session"
      );
      active = testing.activeSession();
      assert.equal(active?.metadata.backend, "pandas");
      if (!active) throw new Error("Duplicate-column Pandas notebook session did not become active.");
      assert.deepEqual(
        active.metadata.schema.map((column) => column.name),
        ["duplicate", "duplicate", "7", "category", "category", "when", "when"]
      );
      const firstDuplicate = columnReferenceAt(active.metadata, 0);
      const secondDuplicate = columnReferenceAt(active.metadata, 1);
      const integerLabel = columnReferenceAt(active.metadata, 2);
      const firstCategory = columnReferenceAt(active.metadata, 3);
      const secondCategory = columnReferenceAt(active.metadata, 4);
      const firstDatetime = columnReferenceAt(active.metadata, 5);
      const secondDatetime = columnReferenceAt(active.metadata, 6);
      assert.notEqual(
        firstDuplicate.id,
        secondDuplicate.id,
        "Duplicate labels must retain distinct stable identities."
      );
      assert.notEqual(
        firstCategory.id,
        secondCategory.id,
        "Duplicate category labels must retain distinct identities."
      );
      assert.notEqual(
        firstDatetime.id,
        secondDatetime.id,
        "Duplicate datetime labels must retain distinct identities."
      );
      assert.equal(integerLabel.name, "7");

      recordAcceptanceProgress("verify:notebook:pandas-duplicates:profiles");
      const duplicateProfiles = await testing.request({
        kind: "getSummary",
        sessionId: active.sessionId,
        revision: active.metadata.revision,
        viewRequestId: "notebook-pandas-duplicate-profiles",
        filterModel: active.metadata.filterModel,
        columnIds: [firstDuplicate.id, secondDuplicate.id]
      });
      assert.equal(duplicateProfiles.kind, "summary", "Duplicate-label profiles must resolve by stable ID.");
      if (duplicateProfiles.kind !== "summary") throw new Error("Duplicate-label profiles did not resolve.");
      assert.deepEqual(
        duplicateProfiles.summaries.map((summary) => [summary.columnId, summary.column]),
        [
          [firstDuplicate.id, "duplicate"],
          [secondDuplicate.id, "duplicate"]
        ]
      );
      assert.deepEqual(
        duplicateProfiles.summaries.map((summary) => [summary.numeric?.min, summary.numeric?.max]),
        [
          [1, 2],
          [10.26, 20.74]
        ],
        "Same-name numeric columns must retain their own statistics."
      );

      const assertGeneratedPandasPreview = async (
        preview: Pick<Extract<OpenWranglerResponse, { kind: "stepPreview" }>, "code" | "metadata" | "page">,
        sourceName: "duplicate_frame" | "structural_frame" | "identity_frame",
        integerLabelId: string,
        rowPositions: readonly number[] | null = null
      ): Promise<void> => {
        const contract = JSON.stringify({
          code: preview.code,
          schema: preview.metadata.schema,
          page: preview.page,
          integerLabelId,
          rowPositions
        });
        const verification = [
          "import pandas as pd",
          "from openwrangler_runtime.engines.pandas_engine import PandasEngine",
          "namespace = {}",
          "exec(contract['code'], namespace, namespace)",
          "input_frame = source.copy(deep=True)",
          "result = namespace['clean_data'](input_frame)",
          "pd.testing.assert_frame_equal(input_frame, snapshot, check_exact=True)",
          "pd.testing.assert_frame_equal(source, snapshot, check_exact=True)",
          "schema, page = contract['schema'], contract['page']",
          "labels = [7 if column['id'] == contract['integerLabelId'] else column['name'] for column in schema]",
          "assert [(type(label), label) for label in result.columns] == [(type(label), label) for label in labels]",
          "pd.testing.assert_index_equal(result.columns, pd.Index(labels, name=snapshot.columns.name), exact=True)",
          "positions = contract['rowPositions']",
          "expected_index = snapshot.index if positions is None else pd.Index(snapshot.index.to_numpy()[positions], name=snapshot.index.name)",
          "pd.testing.assert_index_equal(result.index, expected_index, exact=True)",
          "assert page['offset'] == 0 and len(page['rows']) == page['totalRows'] == len(expected_index)",
          "assert page['columnIds'] == [column['id'] for column in schema]",
          "assert result.shape == (len(expected_index), len(schema))",
          "engine = PandasEngine()",
          "assert [{key: value for key, value in column.items() if key != 'id'} for column in engine.schema(result)] == [{key: value for key, value in column.items() if key != 'id'} for column in schema]",
          "projection = tuple((position, column['id']) for position, column in enumerate(schema))",
          "generated_page = engine.page(result, 0, 10, column_projection=projection)",
          "assert [row['values'] for row in generated_page['rows']] == [row['values'] for row in page['rows']]",
          "print('PANDAS_DUPLICATE_GENERATED_OK')"
        ].join("\n");
        const output = await jupyter.testing.execute(
          notebook.uri,
          `exec(${JSON.stringify(verification)}, {'contract': __import__('json').loads(${JSON.stringify(contract)}), 'source': ${sourceName}, 'snapshot': ${sourceName}_source})`
        );
        assert.equal(
          output.trim(),
          "PANDAS_DUPLICATE_GENERATED_OK",
          "The complete emitted Pandas plan must match its live result."
        );
      };

      let duplicateRevision = active.metadata.revision;
      const valueSteps: TransformStep[] = [
        {
          id: "duplicate-one-hot-second-category",
          kind: "oneHotEncode",
          params: { columns: [secondCategory], prefixSeparator: "__", dropOriginal: false }
        },
        {
          id: "integer-label-uppercase",
          kind: "upperText",
          params: { column: integerLabel }
        },
        {
          id: "duplicate-round-second",
          kind: "roundNumber",
          params: { column: secondDuplicate, decimals: 1 }
        },
        {
          id: "duplicate-format-second-datetime",
          kind: "formatDatetime",
          params: { column: secondDatetime, format: "%Y" }
        }
      ];
      for (const [index, step] of valueSteps.entries()) {
        recordAcceptanceProgress(`verify:notebook:pandas-duplicates:value:${step.kind}:preview`);
        const valuePreview = await testing.request({
          kind: "previewStep",
          ...GRID_COLUMN_WINDOW,
          sessionId: active.sessionId,
          revision: duplicateRevision,
          step,
          offset: 0,
          limit: 10
        });
        assert.equal(valuePreview.kind, "stepPreview", `Packaged ${step.kind} must preview duplicate labels.`);
        if (valuePreview.kind !== "stepPreview") {
          throw new Error(`Packaged ${step.kind} duplicate-label preview did not resolve.`);
        }
        await assertGeneratedPandasPreview(valuePreview, "duplicate_frame", integerLabel.id);
        assert.doesNotMatch(
          JSON.stringify(valuePreview.metadata.draftStep),
          /"position"\s*:/u,
          "Private bound positions must not leak into public value-operation drafts."
        );

        if (step.kind === "oneHotEncode") {
          const encodedX = columnReference(valuePreview.metadata, "category__x");
          const encodedY = columnReference(valuePreview.metadata, "category__y");
          const encodedZ = columnReference(valuePreview.metadata, "category__z");
          assert.deepEqual(gridColumnDisplays(valuePreview.page, encodedX.id), ["1", "0", "0", "1"]);
          assert.deepEqual(gridColumnDisplays(valuePreview.page, encodedY.id), ["0", "1", "0", "0"]);
          assert.deepEqual(gridColumnDisplays(valuePreview.page, encodedZ.id), ["0", "0", "1", "0"]);
          assert.equal(
            valuePreview.metadata.schema.some((column) => column.name === "category__red"),
            false,
            "One-hot encoding must use the selected second duplicate, not its same-named neighbor."
          );
        } else if (step.kind === "upperText") {
          assert.deepEqual(gridColumnDisplays(valuePreview.page, integerLabel.id), ["A", "B", "C", "D"]);
        } else if (step.kind === "roundNumber") {
          assert.deepEqual(gridColumnDisplays(valuePreview.page, secondDuplicate.id).slice(0, 3), [
            "10.3",
            "20.7",
            "10.3"
          ]);
          assert.deepEqual(gridColumnDisplays(valuePreview.page, firstDuplicate.id), ["2", "1", "2", "2"]);
        } else if (step.kind === "formatDatetime") {
          assert.deepEqual(gridColumnDisplays(valuePreview.page, secondDatetime.id), ["2020", "2021", "2022", "2023"]);
          assert.deepEqual(gridColumnDisplays(valuePreview.page, firstDatetime.id), [
            "2024-01-02",
            "2024-02-03",
            "2024-03-04",
            "2024-04-05"
          ]);
        }

        recordAcceptanceProgress(`verify:notebook:pandas-duplicates:value:${step.kind}:apply`);
        const valueApplied = await testing.request({
          kind: "applyDraft",
          ...GRID_COLUMN_WINDOW,
          sessionId: active.sessionId,
          revision: valuePreview.revision,
          offset: 0,
          limit: 10
        });
        assert.equal(valueApplied.kind, "planUpdated", `Packaged ${step.kind} must apply duplicate labels.`);
        if (valueApplied.kind !== "planUpdated") {
          throw new Error(`Packaged ${step.kind} duplicate-label apply did not resolve.`);
        }
        assert.equal(valueApplied.metadata.steps.length, index + 1);
        assert.doesNotMatch(
          JSON.stringify(valueApplied.metadata.steps),
          /"position"\s*:/u,
          "Private bound positions must not leak into persisted value-operation steps."
        );
        duplicateRevision = valueApplied.revision;
      }

      const duplicateSteps: TransformStep[] = [
        {
          id: "duplicate-sort-second",
          kind: "sortRows",
          params: {
            rules: [
              { column: secondDuplicate, direction: "desc", nulls: "last" },
              { column: integerLabel, direction: "desc", nulls: "last" }
            ]
          }
        },
        {
          id: "duplicate-filter-first",
          kind: "filterRows",
          params: {
            filterModel: {
              logic: "and",
              filters: [
                {
                  column: firstDuplicate,
                  type: "integer",
                  predicates: [{ kind: "predicate", operator: "equals", value: 2 }]
                }
              ],
              sort: []
            }
          }
        },
        {
          id: "duplicate-drop-missing-second",
          kind: "dropMissingRows",
          params: { columns: [secondDuplicate], how: "any" }
        },
        {
          id: "duplicate-drop-duplicates-pair",
          kind: "dropDuplicates",
          params: { columns: [firstDuplicate, secondDuplicate], keep: "first" }
        }
      ];
      const expectedThirdColumnAfterStep = [["B", "C", "A", "D"], ["C", "A", "D"], ["C", "A"], ["C"]];
      const expectedSourceRowsAfterStep = [[1, 2, 0, 3], [2, 0, 3], [2, 0], [2]] as const;

      for (const [index, step] of duplicateSteps.entries()) {
        recordAcceptanceProgress(`verify:notebook:pandas-duplicates:rows:${step.kind}:preview`);
        const duplicatePreview = await testing.request({
          kind: "previewStep",
          ...GRID_COLUMN_WINDOW,
          sessionId: active.sessionId,
          revision: duplicateRevision,
          step,
          offset: 0,
          limit: 10
        });
        assert.equal(duplicatePreview.kind, "stepPreview", `Packaged ${step.kind} must preview duplicate labels.`);
        if (duplicatePreview.kind !== "stepPreview") {
          throw new Error(`Packaged ${step.kind} duplicate-label preview did not resolve.`);
        }
        await assertGeneratedPandasPreview(
          duplicatePreview,
          "duplicate_frame",
          integerLabel.id,
          expectedSourceRowsAfterStep[index]
        );
        assert.doesNotMatch(
          JSON.stringify(duplicatePreview.metadata.draftStep),
          /"position"\s*:/u,
          "Private bound positions must not leak into the public draft step."
        );
        assert.deepEqual(
          duplicatePreview.page.rows.map((row) => row.values[2]?.display),
          expectedThirdColumnAfterStep[index],
          `${step.kind} must target the selected duplicate or integer-labelled column before apply.`
        );
        recordAcceptanceProgress(`verify:notebook:pandas-duplicates:rows:${step.kind}:apply`);
        const duplicateApplied = await testing.request({
          kind: "applyDraft",
          ...GRID_COLUMN_WINDOW,
          sessionId: active.sessionId,
          revision: duplicatePreview.revision,
          offset: 0,
          limit: 10
        });
        assert.equal(duplicateApplied.kind, "planUpdated", `Packaged ${step.kind} must apply duplicate labels.`);
        if (duplicateApplied.kind !== "planUpdated") {
          throw new Error(`Packaged ${step.kind} duplicate-label apply did not resolve.`);
        }
        assert.equal(duplicateApplied.metadata.steps.length, valueSteps.length + index + 1);
        assert.doesNotMatch(
          JSON.stringify(duplicateApplied.metadata.steps),
          /"position"\s*:/u,
          "Private bound positions must not leak into persisted cleaning steps."
        );
        duplicateRevision = duplicateApplied.revision;
      }

      const duplicateSourceBeforeRestart = await jupyter.testing.execute(
        notebook.uri,
        "print(duplicate_frame.equals(duplicate_frame_source))"
      );
      assert.match(
        duplicateSourceBeforeRestart,
        /\bTrue\b/u,
        "Cleaning steps must not mutate the originating notebook dataframe before kernel recovery."
      );

      recordAcceptanceProgress("verify:notebook:pandas-duplicates:replay");
      const duplicateGeneration = jupyter.testing.stats(notebook.uri)?.generation ?? 0;
      const duplicateReplacementGeneration = await jupyter.testing.restart(notebook.uri, setupCode);
      assert.ok(duplicateReplacementGeneration > duplicateGeneration);
      const duplicateReplayed = await testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "notebook-pandas-duplicate-row-operations-replay",
        sessionId: active.sessionId,
        revision: duplicateRevision,
        offset: 0,
        limit: 10,
        filterModel: active.metadata.filterModel
      });
      assert.equal(duplicateReplayed.kind, "page", "Duplicate/non-string row operations must replay after restart.");
      if (duplicateReplayed.kind !== "page") throw new Error("Duplicate/non-string row-operation replay failed.");
      assert.equal(jupyter.testing.stats(notebook.uri)?.generation, duplicateReplacementGeneration);
      assert.equal(duplicateReplayed.page.totalRows, 1);
      assert.equal(duplicateReplayed.metadata.steps.length, valueSteps.length + duplicateSteps.length);
      recordAcceptanceProgress("verify:notebook:pandas-duplicates:profiles-replayed");
      const replayedDuplicateProfiles = await testing.request({
        kind: "getSummary",
        sessionId: active.sessionId,
        revision: duplicateRevision,
        viewRequestId: "notebook-pandas-duplicate-profiles-replayed",
        filterModel: active.metadata.filterModel,
        columnIds: [firstDuplicate.id, secondDuplicate.id]
      });
      assert.equal(replayedDuplicateProfiles.kind, "summary", "Duplicate-label profiles must replay by stable ID.");
      if (replayedDuplicateProfiles.kind !== "summary") {
        throw new Error("Replayed duplicate-label profiles did not resolve.");
      }
      assert.deepEqual(
        replayedDuplicateProfiles.summaries.map((summary) => [summary.columnId, summary.column]),
        [
          [firstDuplicate.id, "duplicate"],
          [secondDuplicate.id, "duplicate"]
        ]
      );
      assert.deepEqual(
        replayedDuplicateProfiles.summaries.map((summary) => [summary.numeric?.min, summary.numeric?.max]),
        [
          [2, 2],
          [10.3, 10.3]
        ],
        "Kernel replay must not collapse same-name profiles."
      );
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, firstDuplicate.id), ["2"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, secondDuplicate.id), ["10.3"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, integerLabel.id), ["C"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, firstCategory.id), ["red"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, secondCategory.id), ["z"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, firstDatetime.id), ["2024-03-04"]);
      assert.deepEqual(gridColumnDisplays(duplicateReplayed.page, secondDatetime.id), ["2022"]);
      assert.deepEqual(gridColumnCells(duplicateReplayed.page, secondDuplicate.id), [
        { kind: "number", raw: 10.3, display: "10.3", isNull: false, isNaN: false }
      ]);
      assert.deepEqual(gridColumnCells(duplicateReplayed.page, integerLabel.id), [
        { kind: "string", raw: "C", display: "C", isNull: false, isNaN: false }
      ]);
      assert.deepEqual(gridColumnCells(duplicateReplayed.page, secondDatetime.id), [
        { kind: "string", raw: "2022", display: "2022", isNull: false, isNaN: false }
      ]);
      for (const [name, expected] of [
        ["category__x", "0"],
        ["category__y", "0"],
        ["category__z", "1"]
      ] as const) {
        assert.deepEqual(
          gridColumnDisplays(duplicateReplayed.page, columnReference(duplicateReplayed.metadata, name).id),
          [expected]
        );
        assert.deepEqual(
          gridColumnCells(duplicateReplayed.page, columnReference(duplicateReplayed.metadata, name).id),
          [{ kind: "integer", raw: Number(expected), display: expected, isNull: false, isNaN: false }]
        );
      }
      assert.deepEqual(
        duplicateReplayed.metadata.schema.slice(0, 7).map((column) => column.name),
        ["duplicate", "duplicate", "7", "category", "category", "when", "when"]
      );
      assert.doesNotMatch(
        JSON.stringify(duplicateReplayed.metadata.steps),
        /"position"\s*:/u,
        "Kernel replay must retain position-free public references."
      );
      recordAcceptanceProgress("verify:notebook:pandas-duplicates:close");
      await disposePackagedSessionPanel(testing, active.sessionId, "the duplicate-column Pandas notebook session");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0,
        10_000,
        "the duplicate-column Pandas notebook session to close"
      );
      assert.deepEqual(testing.diagnostics().sessions, [], "Duplicate/non-string acceptance must retain no session.");
      const duplicateSourceState = await jupyter.testing.execute(
        notebook.uri,
        "print(duplicate_frame.equals(duplicate_frame_source))"
      );
      assert.match(
        duplicateSourceState,
        /\bTrue\b/u,
        "Cleaning steps must not mutate the originating notebook dataframe."
      );

      recordAcceptanceProgress("verify:notebook:pandas-structural:open");
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "structural_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => testing.activeSession()?.metadata.source.variableName === "structural_frame",
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the packaged structural duplicate-column Pandas notebook variable session"
      );
      active = testing.activeSession();
      assert.equal(active?.metadata.backend, "pandas");
      if (!active) throw new Error("Structural duplicate-column Pandas session did not become active.");
      const structuralSessionId = active.sessionId;
      const structuralFirstDuplicate = columnReferenceAt(active.metadata, 0);
      const structuralSecondDuplicate = columnReferenceAt(active.metadata, 1);
      const structuralIntegerLabel = columnReferenceAt(active.metadata, 2);
      const structuralFirstCategory = columnReferenceAt(active.metadata, 3);
      const structuralSecondCategory = columnReferenceAt(active.metadata, 4);
      const structuralFirstDatetime = columnReferenceAt(active.metadata, 5);
      const structuralSecondDatetime = columnReferenceAt(active.metadata, 6);
      assert.equal(structuralFirstDuplicate.name, "duplicate");
      assert.equal(structuralSecondDuplicate.name, "duplicate");
      assert.notEqual(
        structuralFirstDuplicate.id,
        structuralSecondDuplicate.id,
        "Structural acceptance requires independently addressable duplicate labels."
      );
      assert.equal(structuralIntegerLabel.name, "7");

      const structuralRenamedFirst = {
        id: structuralFirstDuplicate.id,
        name: "renamed_first"
      } as const;
      const structuralSteps: TransformStep[] = [
        {
          id: "structural-select-reordered",
          kind: "selectColumns",
          params: {
            columns: [
              structuralSecondDuplicate,
              structuralIntegerLabel,
              structuralFirstDuplicate,
              structuralSecondCategory,
              structuralFirstCategory,
              structuralSecondDatetime,
              structuralFirstDatetime
            ]
          }
        },
        {
          id: "structural-clone-second",
          kind: "cloneColumn",
          params: { column: structuralSecondDuplicate, newName: "second_copy" }
        },
        {
          id: "structural-drop-second-duplicate",
          kind: "dropColumns",
          params: { columns: [structuralSecondDuplicate] }
        },
        {
          id: "structural-rename-first-duplicate",
          kind: "renameColumn",
          params: { column: structuralFirstDuplicate, newName: structuralRenamedFirst.name }
        }
      ];
      const secondDuplicateCells = [
        { kind: "number", raw: 10.26, display: "10.26", isNull: false, isNaN: false },
        { kind: "number", raw: 20.74, display: "20.74", isNull: false, isNaN: false },
        { kind: "number", raw: 10.26, display: "10.26", isNull: false, isNaN: false },
        { kind: "nan", raw: null, display: "NaN", isNull: false, isNaN: true }
      ] as const;
      const firstDuplicateCells = [
        { kind: "integer", raw: 2, display: "2", isNull: false, isNaN: false },
        { kind: "integer", raw: 1, display: "1", isNull: false, isNaN: false },
        { kind: "integer", raw: 2, display: "2", isNull: false, isNaN: false },
        { kind: "integer", raw: 2, display: "2", isNull: false, isNaN: false }
      ] as const;
      const integerLabelCells = ["a", "b", "c", "d"].map((value) => ({
        kind: "string" as const,
        raw: value,
        display: value,
        isNull: false,
        isNaN: false
      }));

      let structuralRevision = active.metadata.revision;
      let structuralMetadata = active.metadata;
      let structuralPage: LiveGridPage | undefined;
      let structuralClone: ColumnReference | undefined;
      for (const [index, step] of structuralSteps.entries()) {
        recordAcceptanceProgress(`verify:notebook:pandas-structural:${step.kind}:preview`);
        const structuralPreview = await testing.request({
          kind: "previewStep",
          ...GRID_COLUMN_WINDOW,
          sessionId: structuralSessionId,
          revision: structuralRevision,
          step,
          offset: 0,
          limit: 10
        });
        assert.equal(structuralPreview.kind, "stepPreview", `Packaged ${step.kind} must preview structural labels.`);
        if (structuralPreview.kind !== "stepPreview") {
          throw new Error(`Packaged ${step.kind} structural preview did not resolve.`);
        }
        if (index === structuralSteps.length - 1) {
          await assertGeneratedPandasPreview(structuralPreview, "structural_frame", structuralIntegerLabel.id);
        }
        assert.doesNotMatch(
          structuralPreview.code,
          /df\[['"]duplicate['"]\]/u,
          `${step.kind} generated code must not fall back to an ambiguous duplicate label.`
        );
        assert.doesNotMatch(
          JSON.stringify(structuralPreview.metadata.draftStep),
          /"position"\s*:/u,
          "Private structural bindings must not leak into the public draft."
        );
        assert.deepEqual(
          structuralPreview.metadata.draftStep,
          step,
          "Structural previews must preserve the submitted public stable references verbatim."
        );

        if (step.kind === "selectColumns") {
          assert.deepEqual(
            structuralPreview.metadata.schema.map(({ id, name, position }) => ({ id, name, position })),
            [
              { ...structuralSecondDuplicate, position: 0 },
              { ...structuralIntegerLabel, position: 1 },
              { ...structuralFirstDuplicate, position: 2 },
              { ...structuralSecondCategory, position: 3 },
              { ...structuralFirstCategory, position: 4 },
              { ...structuralSecondDatetime, position: 5 },
              { ...structuralFirstDatetime, position: 6 }
            ],
            "Select Columns must reorder duplicate and non-string identities before later operations bind them."
          );
          assert.deepEqual(gridColumnCells(structuralPreview.page, structuralSecondDuplicate.id), secondDuplicateCells);
          assert.deepEqual(gridColumnCells(structuralPreview.page, structuralIntegerLabel.id), integerLabelCells);
        } else if (step.kind === "cloneColumn") {
          const clone = columnReference(structuralPreview.metadata, "second_copy");
          assert.equal(clone.id, `c:step:${step.id}:0`);
          assert.deepEqual(gridColumnCells(structuralPreview.page, clone.id), secondDuplicateCells);
          assert.equal(structuralPreview.metadata.schema.at(-1)?.id, clone.id);
        } else if (step.kind === "dropColumns") {
          assert.equal(
            structuralPreview.metadata.schema.some((column) => column.id === structuralSecondDuplicate.id),
            false,
            "Drop Columns must remove only the exact reordered second duplicate identity."
          );
          assert.ok(
            structuralPreview.metadata.schema.some((column) => column.id === structuralFirstDuplicate.id),
            "Drop Columns must retain the same-named first duplicate."
          );
        } else if (step.kind === "renameColumn") {
          const renamed = structuralPreview.metadata.schema.find((column) => column.id === structuralFirstDuplicate.id);
          assert.ok(renamed, "Rename Column must preserve the surviving duplicate identity.");
          assert.equal(renamed.name, structuralRenamedFirst.name);
          assert.equal(renamed.position, 1, "Rename Column must bind after select and drop shifted the input twice.");
        }

        recordAcceptanceProgress(`verify:notebook:pandas-structural:${step.kind}:apply`);
        const structuralApplied = await testing.request({
          kind: "applyDraft",
          ...GRID_COLUMN_WINDOW,
          sessionId: structuralSessionId,
          revision: structuralPreview.revision,
          offset: 0,
          limit: 10
        });
        assert.equal(structuralApplied.kind, "planUpdated", `Packaged ${step.kind} must apply structural labels.`);
        if (structuralApplied.kind !== "planUpdated") {
          throw new Error(`Packaged ${step.kind} structural apply did not resolve.`);
        }
        assert.equal(structuralApplied.metadata.steps.length, index + 1);
        assert.deepEqual(
          structuralApplied.metadata.steps,
          structuralSteps.slice(0, index + 1),
          "Applied structural plans must preserve every submitted public stable reference verbatim."
        );
        assert.deepEqual(
          structuralApplied.metadata.schema,
          structuralPreview.metadata.schema,
          "Applying a structural preview must publish the exact previewed schema atomically."
        );
        assert.deepEqual(
          structuralApplied.page,
          structuralPreview.page,
          "Applying a structural preview must publish the exact previewed typed page atomically."
        );
        assert.doesNotMatch(
          JSON.stringify(structuralApplied.metadata.steps),
          /"position"\s*:/u,
          "Applied structural steps must remain position-free at the public boundary."
        );
        structuralRevision = structuralApplied.revision;
        structuralMetadata = structuralApplied.metadata;
        structuralPage = structuralApplied.page;
        if (step.kind === "cloneColumn") {
          structuralClone = columnReference(structuralApplied.metadata, "second_copy");
        }
      }

      assert.ok(structuralPage, "The structural plan must publish its final typed page.");
      assert.ok(structuralClone, "Clone Column must publish deterministic output lineage.");
      assert.deepEqual(
        structuralMetadata.schema.map(({ id, name, position }) => ({ id, name, position })),
        [
          { ...structuralIntegerLabel, position: 0 },
          { ...structuralRenamedFirst, position: 1 },
          { ...structuralSecondCategory, position: 2 },
          { ...structuralFirstCategory, position: 3 },
          { ...structuralSecondDatetime, position: 4 },
          { ...structuralFirstDatetime, position: 5 },
          { ...structuralClone, position: 6 }
        ]
      );
      assert.deepEqual(gridColumnCells(structuralPage, structuralIntegerLabel.id), integerLabelCells);
      assert.deepEqual(gridColumnCells(structuralPage, structuralRenamedFirst.id), firstDuplicateCells);
      assert.deepEqual(gridColumnCells(structuralPage, structuralClone.id), secondDuplicateCells);
      const structuralSourceBeforeRestart = await jupyter.testing.execute(
        notebook.uri,
        "print(structural_frame.equals(structural_frame_source))"
      );
      assert.match(
        structuralSourceBeforeRestart,
        /\bTrue\b/u,
        "Structural operations must not mutate the originating duplicate-column dataframe."
      );

      recordAcceptanceProgress("verify:notebook:pandas-structural:replay");
      const structuralGeneration = jupyter.testing.stats(notebook.uri)?.generation ?? 0;
      const structuralReplacementGeneration = await jupyter.testing.restart(notebook.uri, setupCode);
      assert.ok(structuralReplacementGeneration > structuralGeneration);
      const structuralReplayed = await testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "notebook-pandas-structural-duplicate-replay",
        sessionId: structuralSessionId,
        revision: structuralRevision,
        offset: 0,
        limit: 10,
        filterModel: structuralMetadata.filterModel
      });
      assert.equal(structuralReplayed.kind, "page", "Structural duplicate/non-string operations must replay.");
      if (structuralReplayed.kind !== "page") {
        throw new Error("Structural duplicate/non-string replay failed.");
      }
      assert.equal(jupyter.testing.stats(notebook.uri)?.generation, structuralReplacementGeneration);
      assert.equal(structuralReplayed.metadata.steps.length, structuralSteps.length);
      assert.deepEqual(
        structuralReplayed.metadata.steps,
        structuralSteps,
        "Kernel replay must preserve the exact public structural plan."
      );
      assert.deepEqual(
        structuralReplayed.metadata.schema,
        structuralMetadata.schema,
        "Kernel replay must restore the complete validated structural schema."
      );
      assert.deepEqual(
        { ...structuralReplayed.page, rows: structuralReplayed.page.rows.map(({ id: _id, ...row }) => row) },
        { ...structuralPage, rows: structuralPage.rows.map(({ id: _id, ...row }) => row) },
        "Kernel replay must restore every structural page field except session-scoped row IDs."
      );
      assert.doesNotMatch(
        JSON.stringify(structuralReplayed.metadata.steps),
        /"position"\s*:/u,
        "Kernel replay must retain position-free public structural references."
      );
      const structuralSourceAfterRestart = await jupyter.testing.execute(
        notebook.uri,
        "print(structural_frame.equals(structural_frame_source))"
      );
      assert.match(
        structuralSourceAfterRestart,
        /\bTrue\b/u,
        "Structural replay must leave the recreated notebook dataframe immutable."
      );
      recordAcceptanceProgress("verify:notebook:pandas-structural:close");
      await disposePackagedSessionPanel(
        testing,
        structuralSessionId,
        "the structural duplicate-column Pandas notebook session"
      );
      await waitFor(
        () => testing.diagnostics().sessionCount === 0,
        10_000,
        "the structural duplicate-column Pandas notebook session to close"
      );
      assert.deepEqual(testing.diagnostics().sessions, [], "Structural acceptance must retain no session.");

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:open");
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "identity_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => testing.activeSession()?.metadata.source.variableName === "identity_frame",
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the packaged group-by/by-example duplicate-column Pandas notebook session"
      );
      active = testing.activeSession();
      assert.equal(active?.metadata.backend, "pandas");
      if (!active) throw new Error("Group-by/by-example duplicate-column Pandas session did not become active.");
      const identitySessionId = active.sessionId;
      const identityFirstDuplicate = columnReferenceAt(active.metadata, 0);
      const identitySecondDuplicate = columnReferenceAt(active.metadata, 1);
      const identityIntegerLabel = columnReferenceAt(active.metadata, 2);
      assert.notEqual(
        identityFirstDuplicate.id,
        identitySecondDuplicate.id,
        "Group-by/by-example acceptance requires independently addressable duplicate labels."
      );
      assert.equal(identityIntegerLabel.name, "7");

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:by-example-preview");
      const identityExamplePreview = await testing.request({
        kind: "previewStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: active.metadata.revision,
        step: {
          id: "duplicate-by-example-stable-references",
          kind: "byExample",
          params: {
            sourceColumns: [identityIntegerLabel],
            newColumn: "upper_integer_label",
            examples: [
              { inputs: ["alpha"], output: "ALPHA" },
              { inputs: ["bravo"], output: "BRAVO" }
            ]
          }
        },
        offset: 0,
        limit: 10
      });
      assert.equal(
        identityExamplePreview.kind,
        "stepPreview",
        `Stable-reference by-example must preview: ${JSON.stringify(identityExamplePreview)}`
      );
      if (identityExamplePreview.kind !== "stepPreview") {
        throw new Error(
          `Stable-reference by-example preview did not resolve: ${JSON.stringify(identityExamplePreview)}`
        );
      }
      await assertGeneratedPandasPreview(identityExamplePreview, "identity_frame", identityIntegerLabel.id);
      assert.deepEqual(
        gridColumnDisplays(
          identityExamplePreview.page,
          columnReference(identityExamplePreview.metadata, "upper_integer_label").id
        ),
        ["ALPHA", "BRAVO", "CHARLIE", "DELTA"]
      );
      assert.equal(identityExamplePreview.metadata.draftStep?.kind, "byExample");
      if (identityExamplePreview.metadata.draftStep?.kind === "byExample") {
        assert.deepEqual(identityExamplePreview.metadata.draftStep.params.sourceColumns, [identityIntegerLabel]);
        assert.equal(identityExamplePreview.metadata.draftStep.params.program?.kind, "case");
        assert.match(
          JSON.stringify(identityExamplePreview.metadata.draftStep.params.program),
          new RegExp(identityIntegerLabel.id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u")
        );
      }
      assert.doesNotMatch(
        JSON.stringify(identityExamplePreview.metadata.draftStep),
        /"position"\s*:/u,
        "Private by-example positions must not leak into public draft metadata."
      );

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:by-example-apply");
      const identityExampleApplied = await testing.request({
        kind: "applyDraft",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: identityExamplePreview.revision,
        offset: 0,
        limit: 10
      });
      assert.equal(identityExampleApplied.kind, "planUpdated", "Stable-reference by-example must apply.");
      if (identityExampleApplied.kind !== "planUpdated") {
        throw new Error("Stable-reference by-example apply did not resolve.");
      }

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:by-example-redo");
      const identityExampleUndone = await testing.request({
        kind: "undoStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: identityExampleApplied.revision,
        offset: 0,
        limit: 10
      });
      assert.equal(identityExampleUndone.kind, "planUpdated");
      if (identityExampleUndone.kind !== "planUpdated")
        throw new Error("Stable-reference by-example Undo did not resolve.");
      assert.equal(identityExampleUndone.revision, identityExampleApplied.revision + 1);
      assert.equal(identityExampleUndone.metadata.steps.length, 0);
      assert.equal(identityExampleUndone.metadata.draftStep, undefined);
      assert.equal(identityExampleUndone.metadata.canRedo, true);
      const identityExampleRedone = await testing.request({
        kind: "redoStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: identityExampleUndone.revision,
        viewRequestId: "notebook-pandas-by-example-redo",
        offset: 0,
        limit: 10
      });
      assert.equal(identityExampleRedone.kind, "planUpdated");
      if (identityExampleRedone.kind !== "planUpdated")
        throw new Error("Stable-reference by-example Redo did not resolve.");
      assert.equal(identityExampleRedone.action, "redo");
      assert.equal(identityExampleRedone.viewRequestId, "notebook-pandas-by-example-redo");
      assert.equal(identityExampleRedone.revision, identityExampleUndone.revision + 1);
      assert.equal(identityExampleRedone.metadata.canRedo, false);
      assert.equal(identityExampleRedone.metadata.draftStep, undefined);
      assert.deepEqual(identityExampleRedone.metadata.steps, identityExampleApplied.metadata.steps);
      assert.deepEqual(identityExampleRedone.metadata.schema, identityExampleApplied.metadata.schema);
      assert.deepEqual(identityExampleRedone.metadata.source, identityExampleApplied.metadata.source);
      assert.deepEqual(identityExampleRedone.page, identityExampleApplied.page);
      assert.equal(identityExampleRedone.code, identityExampleApplied.code);
      await assertGeneratedPandasPreview(identityExampleRedone, "identity_frame", identityIntegerLabel.id);

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:group-preview");
      const identityGroupPreview = await testing.request({
        kind: "previewStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: identityExampleRedone.revision,
        step: {
          id: "duplicate-group-stable-references",
          kind: "groupBy",
          params: {
            keys: [identityIntegerLabel],
            aggregations: [{ column: identitySecondDuplicate, operation: "sum", alias: "second_duplicate_total" }]
          }
        },
        offset: 0,
        limit: 10
      });
      assert.equal(
        identityGroupPreview.kind,
        "stepPreview",
        `Stable-reference group-by must preview: ${JSON.stringify(identityGroupPreview)}`
      );
      if (identityGroupPreview.kind !== "stepPreview") {
        throw new Error(`Stable-reference group-by preview did not resolve: ${JSON.stringify(identityGroupPreview)}`);
      }
      await assertGeneratedPandasPreview(identityGroupPreview, "identity_frame", identityIntegerLabel.id);
      assert.doesNotMatch(
        identityGroupPreview.code,
        /df\[['"]duplicate['"]\]/u,
        "Group-by generated code must not fall back to an ambiguous duplicate label."
      );
      assert.equal(identityGroupPreview.metadata.draftStep?.kind, "groupBy");
      if (identityGroupPreview.metadata.draftStep?.kind === "groupBy") {
        assert.deepEqual(identityGroupPreview.metadata.draftStep.params.keys, [identityIntegerLabel]);
        assert.deepEqual(identityGroupPreview.metadata.draftStep.params.aggregations, [
          { column: identitySecondDuplicate, operation: "sum", alias: "second_duplicate_total" }
        ]);
      }
      assert.doesNotMatch(
        JSON.stringify(identityGroupPreview.metadata.draftStep),
        /"position"\s*:/u,
        "Private group-by positions must not leak into public draft metadata."
      );

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:group-apply");
      const identityGroupApplied = await testing.request({
        kind: "applyDraft",
        ...GRID_COLUMN_WINDOW,
        sessionId: identitySessionId,
        revision: identityGroupPreview.revision,
        offset: 0,
        limit: 10
      });
      assert.equal(identityGroupApplied.kind, "planUpdated", "Stable-reference group-by must apply.");
      if (identityGroupApplied.kind !== "planUpdated") {
        throw new Error("Stable-reference group-by apply did not resolve.");
      }
      assert.equal(identityGroupApplied.metadata.steps.length, 2);
      assert.doesNotMatch(
        JSON.stringify(identityGroupApplied.metadata.steps),
        /"position"\s*:/u,
        "Private group-by/by-example positions must not leak into persisted public steps."
      );
      const identitySourceBeforeRestart = await jupyter.testing.execute(
        notebook.uri,
        "print(identity_frame.equals(identity_frame_source))"
      );
      assert.match(
        identitySourceBeforeRestart,
        /\bTrue\b/u,
        "Group-by/by-example steps must not mutate the notebook source before recovery."
      );

      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:replay");
      const identityGeneration = jupyter.testing.stats(notebook.uri)?.generation ?? 0;
      const identityReplacementGeneration = await jupyter.testing.restart(notebook.uri, setupCode);
      assert.ok(identityReplacementGeneration > identityGeneration);
      const identityReplayed = await testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "notebook-pandas-group-by-example-stable-reference-replay",
        sessionId: identitySessionId,
        revision: identityGroupApplied.revision,
        offset: 0,
        limit: 10,
        filterModel: identityGroupApplied.metadata.filterModel
      });
      assert.equal(identityReplayed.kind, "page", "Stable-reference group-by/by-example plan must replay.");
      if (identityReplayed.kind !== "page") {
        throw new Error("Stable-reference group-by/by-example replay failed.");
      }
      assert.equal(jupyter.testing.stats(notebook.uri)?.generation, identityReplacementGeneration);
      assert.equal(identityReplayed.page.totalRows, 4);
      assert.equal(identityReplayed.metadata.steps.length, 2);
      assert.deepEqual(gridColumnDisplays(identityReplayed.page, columnReference(identityReplayed.metadata, "7").id), [
        "alpha",
        "bravo",
        "charlie",
        "delta"
      ]);
      assert.deepEqual(
        gridColumnDisplays(
          identityReplayed.page,
          columnReference(identityReplayed.metadata, "second_duplicate_total").id
        ).slice(0, 3),
        ["10.26", "20.74", "10.26"]
      );
      assert.doesNotMatch(
        JSON.stringify(identityReplayed.metadata.steps),
        /"position"\s*:/u,
        "Kernel replay must retain position-free public group-by/by-example references."
      );
      recordAcceptanceProgress("verify:notebook:pandas-by-example-group:close");
      await disposePackagedSessionPanel(
        testing,
        identitySessionId,
        "the stable-reference group-by/by-example notebook session"
      );
      await waitFor(
        () => testing.diagnostics().sessionCount === 0,
        10_000,
        "the stable-reference group-by/by-example notebook session to close"
      );
      assert.deepEqual(
        testing.diagnostics().sessions,
        [],
        "Stable-reference group-by/by-example acceptance must retain no session."
      );
      const identitySourceAfterReplay = await jupyter.testing.execute(
        notebook.uri,
        "print(identity_frame.equals(identity_frame_source))"
      );
      assert.match(
        identitySourceAfterReplay,
        /\bTrue\b/u,
        "Recovered group-by/by-example steps must leave the notebook source immutable."
      );

      recordAcceptanceProgress("verify:notebook:polars:open");
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "polars_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => testing.activeSession()?.metadata.source.variableName === "polars_frame",
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the packaged Polars notebook variable session"
      );
      active = testing.activeSession();
      assert.equal(active?.metadata.backend, "polars");
      if (!active) throw new Error("Polars notebook session did not become active.");
      recordAcceptanceProgress("verify:notebook:polars:replay");
      const generation = jupyter.testing.stats(notebook.uri)?.generation ?? 0;
      const replacementGeneration = await jupyter.testing.restart(notebook.uri, setupCode);
      assert.ok(replacementGeneration > generation);
      const recovered = await testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "notebook-polars-recovery-page",
        sessionId: active.sessionId,
        revision: active.metadata.revision,
        offset: 0,
        limit: 10,
        filterModel: active.metadata.filterModel
      });
      assert.equal(recovered.kind, "page", "The Polars notebook session must replay after kernel replacement.");
      if (recovered.kind !== "page") throw new Error("Polars notebook recovery did not return a page.");
      assert.equal(recovered.page.rows[0]?.values[0]?.display, "3");
      recordAcceptanceProgress("verify:notebook:polars:close");
      await disposePackagedSessionPanel(testing, active.sessionId, "the Polars notebook session");
      await waitFor(() => testing.diagnostics().sessionCount === 0, 10_000, "the Polars notebook session to close");

      if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
        await configuration.update("notebookPreviewProvider", "disabled", vscode.ConfigurationTarget.Workspace);
        previewProviderOverridden = true;
        recordAcceptanceProgress("verify:notebook-renderer-provenance");
        await exercisePackagedRendererProvenance(testing, jupyter, notebook, currentPayload, directory);
        recordAcceptanceProgress("verify:notebook-renderer-same-group-switch");
        await exercisePackagedSameGroupRendererSwitch(jupyter, notebook, currentPayload, directory);
      }

      recordAcceptanceProgress("verify:notebook:permission-denial");
      const denialCalls = jupyter.testing.denialCalls();
      jupyter.testing.setDenied(true);
      await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        variableName: "pandas_frame",
        fileName: notebook.uri
      });
      await waitFor(
        () => jupyter.testing.denialCalls() > denialCalls,
        10_000,
        "the packaged Jupyter permission denial"
      );
      assert.equal(testing.diagnostics().sessionCount, 0);
      jupyter.testing.setDenied(false);
      const deniedPanelTabs = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .filter((tab) => tab.label === "Open Wrangler: pandas_frame");
      if (deniedPanelTabs.length > 0) assert.equal(await vscode.window.tabGroups.close(deniedPanelTabs, true), true);
      assert.equal(await notebook.save(), true);
      const originTab = notebookTab(notebook.uri);
      assert.ok(originTab, "The originating notebook tab must still be open after the permission-denial scenario.");
      assert.equal(await vscode.window.tabGroups.close(originTab, true), true);
      await waitFor(
        () =>
          !notebookTab(notebook.uri) &&
          !vscode.window.visibleNotebookEditors.some(
            (editor) => editor.notebook.uri.toString() === notebook.uri.toString()
          ),
        10_000,
        "the originating notebook renderer to dispose before the isolated saved-output scenario"
      );

      if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
        recordAcceptanceProgress("verify:notebook-renderer-linked-live");
        await exercisePackagedLinkedRendererLiveOpen(testing, jupyter, directory);
      }
      recordAcceptanceProgress("verify:notebook:complete");
    } finally {
      try {
        if (previewProviderOverridden) {
          await configuration.update(
            "notebookPreviewProvider",
            originalWorkspacePreviewProvider,
            vscode.ConfigurationTarget.Workspace
          );
        }
      } finally {
        try {
          await configuration.update("notebookStartMode", originalMode, vscode.ConfigurationTarget.Workspace);
        } finally {
          cleanupAcceptanceTemporaryDirectory(directory);
        }
      }
    }
  }

  return {
    exercisePackagedNotebookFlows
  };
}
