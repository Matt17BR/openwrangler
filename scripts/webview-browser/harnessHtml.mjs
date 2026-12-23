import { buildFixture } from "./harnessFixture.mjs";

const THEME_PALETTES = {
  dark: {
    bodyClass: "vscode-dark",
    foreground: "#cccccc",
    description: "#9d9d9d",
    editor: "#1e1e1e",
    header: "#252526",
    sidebar: "#252526",
    border: "#3c3c3c",
    input: "#3c3c3c",
    inputForeground: "#cccccc",
    button: "#0e639c",
    buttonForeground: "#ffffff",
    badge: "#4d4d4d",
    badgeForeground: "#ffffff",
    focus: "#007fd4",
    selection: "#04395e",
    selectionForeground: "#ffffff"
  },
  light: {
    bodyClass: "vscode-light",
    foreground: "#333333",
    description: "#616161",
    editor: "#ffffff",
    header: "#f3f3f3",
    sidebar: "#f8f8f8",
    border: "#d4d4d4",
    input: "#ffffff",
    inputForeground: "#333333",
    button: "#007acc",
    buttonForeground: "#ffffff",
    badge: "#c4c4c4",
    badgeForeground: "#333333",
    focus: "#0090f1",
    selection: "#0060c0",
    selectionForeground: "#ffffff"
  },
  highContrast: {
    bodyClass: "vscode-high-contrast",
    foreground: "#ffffff",
    description: "#ffffff",
    editor: "#000000",
    header: "#000000",
    sidebar: "#000000",
    border: "#ffffff",
    input: "#000000",
    inputForeground: "#ffffff",
    button: "#000000",
    buttonForeground: "#ffffff",
    badge: "#000000",
    badgeForeground: "#ffffff",
    focus: "#ffff00",
    selection: "#000000",
    selectionForeground: "#ffffff"
  }
};

export function renderHarnessHtml(themeName, scenario) {
  const palette = THEME_PALETTES[themeName] ?? THEME_PALETTES.dark;
  const fixture = buildFixture(scenario);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Open Wrangler Browser Harness</title>
  <style>
    :root {
      --vscode-foreground: ${palette.foreground};
      --vscode-descriptionForeground: ${palette.description};
      --vscode-editor-background: ${palette.editor};
      --vscode-editorGroupHeader-tabsBackground: ${palette.header};
      --vscode-sideBar-background: ${palette.sidebar};
      --vscode-panel-border: ${palette.border};
      --vscode-input-background: ${palette.input};
      --vscode-input-foreground: ${palette.inputForeground};
      --vscode-button-background: ${palette.button};
      --vscode-button-foreground: ${palette.buttonForeground};
      --vscode-badge-background: ${palette.badge};
      --vscode-badge-foreground: ${palette.badgeForeground};
      --vscode-focusBorder: ${palette.focus};
      --vscode-list-activeSelectionBackground: ${palette.selection};
      --vscode-list-activeSelectionForeground: ${palette.selectionForeground};
      --vscode-font-family: "Liberation Sans", Arial, sans-serif;
      --vscode-editor-font-family: "Liberation Mono", monospace;
    }
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--vscode-editor-background); color: var(--vscode-foreground); }
  </style>
  <link rel="stylesheet" href="/media/webview.css" />
</head>
<body class="${palette.bodyClass}" data-fetch-block-size="200" data-fetch-column-block-size="16" data-default-column-width="190" data-insights-on-open="true" data-filter-mode="basic" data-can-change-import-options="true">
  <div id="root"></div>
  <script>
    const FIXTURE = ${JSON.stringify(fixture)};
    const posted = [];
    window.__OW_POSTED__ = posted;
    const stepResponses = [];
    window.__OW_STEP_RESPONSES__ = stepResponses;
    const emptyPromotionDiff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    };
    let currentMetadata = FIXTURE.metadata;
    let pendingPromotionStep = null;
    let pendingPromotionCode = "";
    function withoutDraftStep(metadata) {
      const next = { ...metadata };
      delete next.draftStep;
      return next;
    }
    function generatedPromotionCode(step) {
      const newline = String.fromCharCode(10);
      if (step.kind === "expression") {
        return [
          "def clean_data(df):",
          "    import polars as pl",
          "",
          "    # Expression column",
          "    df = df.with_columns(pl.lit(None).alias(" + JSON.stringify(step.params.newColumn) + "))",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "formula") {
        const symbols = { add: "+", subtract: "-", multiply: "*", divide: "/", modulo: "%", power: "**" };
        const terms = step.params.terms || [{
          operator: step.params.operator,
          ...(step.params.rightColumn ? { rightColumn: step.params.rightColumn } : { value: step.params.value })
        }];
        let expression = "pl.col(" + JSON.stringify(step.params.leftColumn.name) + ")";
        for (const term of terms) {
          const right = term.rightColumn
            ? "pl.col(" + JSON.stringify(term.rightColumn.name) + ")"
            : "pl.lit(" + JSON.stringify(term.value) + ")";
          expression = "(" + expression + " " + symbols[term.operator] + " " + right + ")";
        }
        return [
          "def clean_data(df):",
          "    import polars as pl",
          "",
          "    # Formula column",
          "    df = df.with_columns(" + expression + ".alias(" + JSON.stringify(step.params.newColumn) + "))",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "extractStructFields") {
        const fields = step.params.fields.map((field) => JSON.stringify(field.field)).join(", ");
        return [
          "def clean_data(df):",
          "    # Extract Struct Fields",
          "    df = df.with_columns([" + fields + "])",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "explodeList") {
        return [
          "def clean_data(df):",
          "    # Explode List",
          "    df = df.explode(" + JSON.stringify(step.params.column.name) + ")",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "selectColumns") {
        const names = step.params.columns.map((column) => JSON.stringify(column.name)).join(", ");
        return [
          "def clean_data(df):",
          "    # Select columns",
          "    df = df.select([" + names + "])",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "sqlQuery") {
        return [
          "def clean_data(df, *, connection):",
          "    # SQL query",
          "    df = run_sql_query(connection, df, " + JSON.stringify(step.params.query) + ")",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "dropColumns") {
        return [
          "def clean_data(df):",
          "    # Drop columns",
          "    df = df.drop([" + step.params.columns.map((column) => JSON.stringify(column.name)).join(", ") + "])",
          "",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "lowerText") {
        return [
          "def clean_data(df):",
          "    # Lowercase text",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "findReplace") {
        return [
          "def clean_data(df):",
          "    # Find and replace",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "splitTextColumns") {
        return [
          "def clean_data(df):",
          "    # Split text into columns",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "byExample") {
        return [
          "def clean_data(df):",
          "    # Transform by example",
          "    return df"
        ].join(newline);
      }
      if (step.kind === "filterRows") {
        const conditions = step.params.filterModel.filters.map((filter) => {
          const predicate = filter.predicates[0];
          return (
            "pl.col(" +
            JSON.stringify(filter.column.name) +
            ").str.contains(" +
            JSON.stringify(String(predicate.value)) +
            ").fill_null(False)"
          );
        });
        return [
          "def clean_data(df):",
          "    import polars as pl",
          "",
          "    # Filter rows",
          "    df = df.filter(" + conditions.join(" & ") + ")",
          "",
          "    return df"
        ].join(newline);
      }
      const rules = step.params.rules;
      const names = rules.map((rule) => JSON.stringify(rule.column.name)).join(", ");
      const descending = rules.map((rule) => String(rule.direction === "desc")).join(", ");
      const nullsLast = rules.map((rule) => String(rule.nulls === "last")).join(", ");
      return [
        "def clean_data(df):",
        "    # Sort rows",
        "    df = df.sort([" + names + "],",
        "        descending=[" + descending + "],",
        "        nulls_last=[" + nullsLast + "],",
        "        maintain_order=True)",
        "",
        "    return df"
      ].join(newline);
    }
    function slicePage(offset = 0, limit = 200, columnOffset = 0, columnLimit = 16) {
      const schema = FIXTURE.metadata.schema;
      const colStart = Math.max(0, Math.min(columnOffset, schema.length));
      const colEnd = Math.max(colStart, Math.min(colStart + columnLimit, schema.length));
      const columnIds = schema.slice(colStart, colEnd).map((c) => c.id);
      const rows = FIXTURE.rows.slice(offset, offset + limit).map((row) => ({
        ...row,
        values: row.values.slice(colStart, colEnd)
      }));
      return { offset, limit, totalRows: FIXTURE.rows.length, columnOffset: colStart, columnLimit, totalColumns: schema.length, columnIds, rows };
    }
    window.acquireVsCodeApi = () => ({
      getState: () => undefined,
      setState: () => undefined,
      postMessage(message) {
        posted.push(message);
        const reply = (payload, delayMs = 0) =>
          setTimeout(
            () => window.dispatchEvent(new MessageEvent("message", { data: payload, origin: window.location.origin })),
            delayMs
          );
        if (message.kind === "ready") {
          reply(
            {
              kind: "sessionOpened",
              offeredViewContextId: "snapshot:browser-1",
              metadata: currentMetadata,
              page: slicePage(0, 200, 0, 16)
            },
            10
          );
          if (FIXTURE.draftStep) {
            reply(
              {
                kind: "stepPreview",
                revision: 1,
                metadata: { ...FIXTURE.metadata, revision: 1, draftStep: FIXTURE.draftStep },
                page: slicePage(0, 200, 0, 16),
                diff: {
                  addedRows: 0,
                  removedRows: 0,
                  addedColumns: [],
                  removedColumns: [],
                  changedCells: 1,
                  cells: [
                    {
                      rowId: "r:0",
                      columnId: "c:1",
                      before: { kind: "number", raw: 13.5, display: "13.5", isNull: false, isNaN: false },
                      after: { kind: "number", raw: 14.85, display: "14.85", isNull: false, isNaN: false }
                    }
                  ],
                  truncated: false
                },
                code: "df = df.with_columns((pl.col('sales') * 1.1).alias('adjusted_sales'))"
              },
              40
            );
          }
          return;
        }
        const req = message.kind === "runtimeRequest" ? message.request : message;
        if (!req || typeof req !== "object") return;
        if (req.kind === "getPage") {
          if (req.filterModel) currentMetadata = { ...currentMetadata, filterModel: req.filterModel };
          reply({ kind: "page", viewRequestId: req.viewRequestId, metadata: currentMetadata, page: slicePage(req.offset, req.limit, req.columnOffset, req.columnLimit) });
        } else if (
          req.kind === "previewStep" &&
          req.step &&
          (req.step.kind === "filterRows" ||
            req.step.kind === "sortRows" ||
            req.step.kind === "selectColumns" ||
            req.step.kind === "dropColumns" ||
            req.step.kind === "lowerText" ||
            req.step.kind === "findReplace" ||
            req.step.kind === "splitTextColumns" ||
            req.step.kind === "byExample" ||
            req.step.kind === "formula" ||
            req.step.kind === "expression" ||
            req.step.kind === "extractStructFields" ||
            req.step.kind === "explodeList" ||
            req.step.kind === "sqlQuery")
        ) {
          pendingPromotionStep = req.step;
          pendingPromotionCode = generatedPromotionCode(req.step);
          currentMetadata = { ...currentMetadata, revision: currentMetadata.revision + 1, draftStep: req.step };
          const payload = {
            kind: "stepPreview",
            revision: currentMetadata.revision,
            metadata: currentMetadata,
            page: slicePage(req.offset, req.limit, req.columnOffset, req.columnLimit),
            diff: emptyPromotionDiff,
            code: pendingPromotionCode
          };
          stepResponses.push(payload);
          reply(payload);
        } else if (req.kind === "applyDraft" && pendingPromotionStep) {
          const appliedStep = pendingPromotionStep;
          const appliedCode = pendingPromotionCode;
          pendingPromotionStep = null;
          pendingPromotionCode = "";
          const base = withoutDraftStep(currentMetadata);
          currentMetadata = {
            ...base,
            revision: base.revision + 1,
            steps: [...base.steps, appliedStep],
            latestStepInputSchema: base.schema
          };
          const payload = {
            kind: "planUpdated",
            action: "apply",
            revision: currentMetadata.revision,
            metadata: currentMetadata,
            page: slicePage(req.offset, req.limit, req.columnOffset, req.columnLimit),
            code: appliedCode
          };
          stepResponses.push(payload);
          reply(payload);
        } else if (req.kind === "discardDraft" && currentMetadata.draftStep) {
          pendingPromotionStep = null;
          pendingPromotionCode = "";
          const base = withoutDraftStep(currentMetadata);
          currentMetadata = { ...base, revision: base.revision + 1 };
          const payload = {
            kind: "planUpdated",
            action: "discard",
            revision: currentMetadata.revision,
            metadata: currentMetadata,
            page: slicePage(req.offset, req.limit, req.columnOffset, req.columnLimit),
            code: "# discarded draft"
          };
          stepResponses.push(payload);
          reply(payload);
        } else if (req.kind === "getSummary") {
          const ids = req.columnIds ? new Set(req.columnIds) : undefined;
          const summaries = ids ? FIXTURE.summaries.filter((s) => ids.has(s.columnId)) : FIXTURE.summaries;
          reply({ kind: "summary", viewRequestId: req.viewRequestId, sessionId: currentMetadata.sessionId, revision: currentMetadata.revision, summaries });
        } else if (req.kind === "getDatasetStats") {
          reply({ kind: "datasetStats", viewRequestId: req.viewRequestId, sessionId: currentMetadata.sessionId, revision: currentMetadata.revision, stats: currentMetadata.stats });
        } else if (req.kind === "getColumnValues") {
          reply({
            kind: "columnValues",
            viewRequestId: req.viewRequestId,
            sessionId: currentMetadata.sessionId,
            revision: currentMetadata.revision,
            column: req.column,
            columnId: req.columnId,
            values: [
              { value: "Milan", count: 2 },
              { value: "Berlin", count: 2 },
              { value: "Paris", count: 1 }
            ],
            totalDistinct: 3,
            hasMore: false
          });
        } else if (req.kind === "getColumnPairAnalysis") {
          const schema = FIXTURE.metadata.schema;
          const rowCount = FIXTURE.rows.length;
          const [leftId, rightId] = req.columnIds;
          const byId = new Map(schema.map((column) => [column.id, column]));
          const left = byId.get(leftId);
          const right = byId.get(rightId);
          const numeric = (column) => column && ["integer", "float", "decimal"].includes(column.type);
          let analysis;
          if (numeric(left) && numeric(right)) {
            analysis = {
              kind: "numericNumeric",
              x: { columnId: left.id, column: left.name, min: 12.5, max: 500, validCount: rowCount - 1 },
              y: { columnId: right.id, column: right.name, min: 12.5, max: 75, validCount: rowCount - 1 },
              gridBins: 12,
              cells: [
                { x: 0, y: 0, count: 2 },
                { x: 4, y: 5, count: 2 },
                { x: 11, y: 11, count: 1 }
              ],
              pairCount: rowCount - 1,
              pearson: 0.92,
              spearman: 0.87,
              sampled: false,
              sampleSize: rowCount
            };
          } else if (numeric(left) || numeric(right)) {
            const category = numeric(left) ? right : left;
            const measure = numeric(left) ? left : right;
            analysis = {
              kind: "categoricalNumeric",
              category: {
                columnId: category.id,
                column: category.name,
                categories: [
                  { value: "Milan", count: 2 },
                  { value: "Berlin", count: 2 },
                  { value: "Paris", count: 1 }
                ],
                otherCount: 0,
                missingCount: 1
              },
              numeric: { columnId: measure.id, column: measure.name, min: 12.5, max: 75, validCount: 5 },
              groups: [
                { value: "Milan", count: 2, min: 13.5, q1: 20, median: 32.5, q3: 45, max: 51, mean: 32.25 },
                { value: "Berlin", count: 2, min: 26, q1: 32, median: 42, q3: 52, max: 63.5, mean: 44.75 },
                { value: "Paris", count: 1, min: 38.5, q1: 38.5, median: 38.5, q3: 38.5, max: 38.5, mean: 38.5 }
              ],
              otherCount: 0,
              missingCount: 1,
              sampled: false,
              sampleSize: rowCount
            };
          } else {
            analysis = {
              kind: "categoricalCategorical",
              x: {
                columnId: left.id,
                column: left.name,
                categories: [{ value: "Milan", count: 2 }, { value: "Berlin", count: 2 }],
                otherCount: 1,
                missingCount: 0
              },
              y: {
                columnId: right.id,
                column: right.name,
                categories: [{ value: "EMEA", count: 4 }, { value: "APAC", count: 1 }],
                otherCount: 0,
                missingCount: 0
              },
              cells: [
                { x: 0, y: 0, count: 2 },
                { x: 1, y: 0, count: 2 }
              ],
              otherCount: 1,
              missingCount: 0,
              sampled: false,
              sampleSize: rowCount
            };
          }
          reply({
            kind: "columnPairAnalysis",
            revision: currentMetadata.revision,
            viewRequestId: req.viewRequestId,
            columnIds: req.columnIds,
            analysis
          });
        } else if (req.kind === "scanDataHealth") {
          const rowCount = FIXTURE.rows.length;
          reply({
            kind: "dataHealth",
            revision: currentMetadata.revision,
            viewRequestId: req.viewRequestId,
            findings: [
              {
                id: "health-case-city",
                kind: "caseInconsistency",
                severity: "warning",
                columnId: "c:0",
                column: "city",
                message: 'Column "city" contains values that differ only by letter case.',
                count: 2,
                examples: ["Milan", "milan"],
                suggestedStep: {
                  id: "health-case-city",
                  kind: "lowerText",
                  params: { columns: [{ id: "c:0", name: "city" }] }
                }
              },
              {
                id: "health-const-region",
                kind: "constantColumn",
                severity: "warning",
                columnId: "c:2",
                column: "region",
                message: 'All 6 non-missing values in "region" are identical.',
                count: 6,
                examples: ["EMEA"],
                suggestedStep: {
                  id: "health-const-region",
                  kind: "dropColumns",
                  params: { columns: [{ id: "c:2", name: "region" }] }
                }
              }
            ],
            scannedRows: rowCount,
            sampled: false
          });
        } else if (req.kind === "inspectStep") {
          const schema = FIXTURE.metadata.schema;
          const rowCount = FIXTURE.rows.length;
          const step = currentMetadata.steps.find((candidate) => candidate.id === req.stepId) ?? currentMetadata.steps[0];
          const stepIndex = currentMetadata.steps.findIndex((candidate) => candidate.id === step.id);
          const pageSlice = slicePage(req.offset ?? 0, req.limit ?? 200, req.columnOffset ?? 0, req.columnLimit ?? 16);
          reply({
            kind: "stepInspectionResult",
            stepId: req.stepId,
            offset: req.offset,
            limit: req.limit,
            columnOffset: req.columnOffset,
            columnLimit: req.columnLimit,
            response: {
              kind: "stepInspection",
              revision: currentMetadata.revision,
              stepId: step.id,
              stepIndex,
              inputPage: pageSlice,
              outputPage: pageSlice,
              inputSchema: schema,
              outputSchema: schema,
              inputRowAxis: { kind: "positional", levelNames: [] },
              outputRowAxis: { kind: "positional", levelNames: [] },
              diff: { ...emptyPromotionDiff, changedCells: 1 },
              code: "df = df.with_columns(pl.col('sales').fill_null(0))",
              pipeline: {
                sourceRows: rowCount,
                steps: [
                  { stepId: "filter-step", stepIndex: 0, kind: "filterRows", inputRows: rowCount, outputRows: rowCount - 1 },
                  { stepId: "fill-step", stepIndex: 1, kind: "fillMissingValues", inputRows: rowCount - 1, outputRows: rowCount - 1 }
                ]
              },
              shifts: [
                {
                  columnId: "c:1",
                  column: "sales",
                  type: "float",
                  inputCount: rowCount - 1,
                  outputCount: rowCount - 1,
                  inputNullRate: 0.2,
                  outputNullRate: 0,
                  nullRateDelta: -0.2,
                  inputDistribution: { kind: "numeric", bins: [{ min: 12.5, max: 50, count: 3 }, { min: 50, max: 75, count: 2 }] },
                  outputDistribution: { kind: "numeric", bins: [{ min: 12.5, max: 50, count: 4 }, { min: 50, max: 500, count: 1 }] }
                }
              ]
            }
          });
        } else if (req.kind === "findCells") {
          reply({
            kind: "cellsFound",
            viewRequestId: req.viewRequestId,
            sessionId: currentMetadata.sessionId,
            revision: currentMetadata.revision,
            matches: [{ rowNumber: 0, columnId: "c:0", columnName: "city" }],
            totalMatches: 1,
            activeIndex: 0
          });
        }
      }
    });
  </script>
  <script type="module" src="/media/webview.js"></script>
</body>
</html>`;
}
