import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { createWebviewBrowserIsolation, resolveWebviewBrowserExecutable } from "./webview-browser.mjs";

const root = resolve(import.meta.dirname, "..");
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

function buildFixture(scenario) {
  const wide = scenario === "wide";
  const nested = scenario === "nested";
  const sql = scenario === "sql";
  const analytics = scenario === "analytics";
  const inspection = scenario === "inspection";
  const columnCount = wide ? 36 : nested ? 6 : analytics ? 5 : 4;
  const rowCount = wide ? 40 : 6;
  const schema = wide
    ? Array.from({ length: columnCount }, (_, index) => ({
        id: `c:${index}`,
        name: index === 0 ? "city" : `metric_${index}`,
        position: index,
        rawType: index === 0 ? "String" : "Float64",
        type: index === 0 ? "string" : "float",
        nullable: true
      }))
    : [
        { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
        { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true },
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: false },
        { id: "c:3", name: "active", position: 3, rawType: "Boolean", type: "boolean", nullable: false },
        ...(analytics
          ? [{ id: "c:4", name: "profit", position: 4, rawType: "Float64", type: "float", nullable: true }]
          : []),
        ...(nested
          ? [
              {
                id: "c:4",
                name: "profile",
                position: 4,
                rawType: "Struct",
                type: "struct",
                nullable: true
              },
              {
                id: "c:5",
                name: "tags",
                position: 5,
                rawType: "List(String)",
                type: "list",
                nullable: true
              }
            ]
          : [])
      ];

  const cities = ["Milan", "Berlin", "Paris", "Tokyo", "Madrid", "Oslo"];
  const regions = ["EMEA", "EMEA", "EMEA", "APAC", "EMEA", "EMEA"];
  const rows = Array.from({ length: rowCount }, (_, rowIndex) => ({
    id: `r:${rowIndex}`,
    rowNumber: rowIndex,
    values: schema.map((column, colIndex) => {
      if (colIndex === 0) {
        const value = rowIndex === 0 && scenario === "clipboard" ? "=SUM(A1:A2)" : cities[rowIndex % cities.length];
        return { kind: "string", raw: value, display: value, isNull: false, isNaN: false };
      }
      if (!wide && colIndex === 2) {
        const value = regions[rowIndex % regions.length];
        return { kind: "string", raw: value, display: value, isNull: false, isNaN: false };
      }
      if (!wide && colIndex === 3) {
        const value = rowIndex % 2 === 0;
        return { kind: "boolean", raw: value, display: String(value), isNull: false, isNaN: false };
      }
      if (nested && colIndex === 4) {
        const raw = {
          city: cities[rowIndex % cities.length],
          metadata: {
            region: regions[rowIndex % regions.length],
            score: Number(((rowIndex + 1) * 12.5).toFixed(1))
          },
          active: rowIndex % 2 === 0
        };
        return { kind: "struct", raw, display: "{3 fields}", isNull: false, isNaN: false };
      }
      if (nested && colIndex === 5) {
        const raw = [cities[rowIndex % cities.length], `tier-${rowIndex + 1}`];
        return { kind: "list", raw, display: "2 items", isNull: false, isNaN: false };
      }
      if (rowIndex === 2 && colIndex === 1) {
        return { kind: "null", raw: null, display: "", isNull: true, isNaN: false };
      }
      const value =
        analytics && rowIndex === rowCount - 1 && colIndex === 1
          ? 500.0
          : Number(((rowIndex + 1) * 12.5 + colIndex).toFixed(1));
      return { kind: "number", raw: value, display: String(value), isNull: false, isNaN: false };
    })
  }));

  const summaries = schema.map((column) =>
    column.type === "float"
      ? {
          column: column.name,
          columnId: column.id,
          type: "float",
          rawType: "Float64",
          totalCount: rowCount,
          nullCount: 1,
          nanCount: 0,
          distinctCount: rowCount - 1,
          numeric: analytics
            ? { min: 12.5, max: 500.0, mean: 114.6, std: 187.2, q1: 23.4, q3: 46.9 }
            : { min: 12.5, max: 75.0, mean: 43.8, std: 21.4, q1: 25.0, q3: 62.5 },
          topValues: []
        }
      : {
          column: column.name,
          columnId: column.id,
          type: column.type,
          rawType: column.rawType,
          totalCount: rowCount,
          nullCount: 0,
          nanCount: 0,
          distinctCount: column.type === "boolean" ? 2 : Math.min(rowCount, 6),
          ...(column.type === "string" ? { text: { emptyCount: 0, minLength: 4, maxLength: 6, meanLength: 5 } } : {}),
          topValues:
            column.type === "boolean"
              ? [
                  { value: "true", count: Math.ceil(rowCount / 2) },
                  { value: "false", count: Math.floor(rowCount / 2) }
                ]
              : column.type === "string"
                ? [
                    { value: "Milan", count: 2 },
                    { value: "Berlin", count: 2 },
                    { value: "Paris", count: 1 }
                  ]
                : []
        }
  );

  const metadata = {
    protocolVersion: 5,
    sessionId: "browser-session",
    revision: 0,
    backend: sql ? "duckdb" : "polars",
    mode: "editing",
    source: { kind: "file", label: "sample.csv", path: "/workspace/sample.csv" },
    capabilities: {
      editable: true,
      lazy: true,
      cancel: true,
      exportCsv: true,
      exportParquet: true,
      notebookInsert: false,
      ...(analytics || inspection ? { pairAnalysis: true, dataHealth: true } : {}),
      ...(nested ? { supportedOperations: ["extractStructFields", "explodeList"] } : {}),
      ...(sql ? { supportedOperations: ["sqlQuery"] } : {})
    },
    shape: { rows: rowCount, columns: columnCount },
    filteredShape: { rows: rowCount, columns: columnCount },
    filterModel:
      scenario === "promotion"
        ? {
            logic: "and",
            filters: [
              {
                column: "city",
                type: "string",
                logic: "and",
                predicates: [{ kind: "predicate", operator: "contains", value: "a" }]
              }
            ],
            sort: [{ column: "sales", direction: "desc", nulls: "last" }]
          }
        : { filters: [], sort: [] },
    steps: inspection
      ? [
          {
            id: "filter-step",
            kind: "filterRows",
            params: {
              filterModel: {
                filters: [
                  {
                    column: { id: "c:0", name: "city" },
                    type: "string",
                    logic: "and",
                    predicates: [{ kind: "predicate", operator: "notEquals", value: "Paris" }]
                  }
                ],
                sort: []
              }
            }
          },
          {
            id: "fill-step",
            kind: "fillMissingValues",
            params: { column: { id: "c:1", name: "sales" }, replacement: { kind: "float", value: "0" } }
          }
        ]
      : [],
    schema,
    stats: {
      totalRows: rowCount,
      filteredRows: rowCount,
      totalColumns: columnCount,
      missingCells: 1,
      duplicateRows: 0
    }
  };

  return {
    metadata,
    rows,
    summaries,
    draftStep:
      scenario === "draft"
        ? {
            id: "draft-formula",
            kind: "formula",
            params: {
              leftColumn: { id: "c:1", name: "sales" },
              operator: "multiply",
              value: 1.1,
              newColumn: "adjusted_sales"
            }
          }
        : scenario === "byExampleDraft"
          ? {
              id: "draft-by-example",
              kind: "byExample",
              params: {
                sourceColumns: [{ id: "c:0", name: "city" }],
                newColumn: "region",
                examples: [
                  { inputs: ["DACH-DE-00482"], output: "DE" },
                  { inputs: ["NORDICS-SE-01940"], output: "SE" }
                ],
                program: {
                  kind: "split",
                  input: { kind: "column", column: { id: "c:0", name: "city" } },
                  delimiter: "-",
                  index: 1
                },
                candidateCount: 1
              }
            }
          : undefined
  };
}

function renderHarnessHtml(themeName, scenario) {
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

function startHarnessServer() {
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

async function runAxeAudit(page, label) {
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

  // 1. Accessibility across themes, viewports, and states
  const auditMatrix = [
    { label: "default grid (dark, 1280x760)", theme: "dark", scenario: "default", width: 1280, height: 760 },
    { label: "default grid (light, 1280x760)", theme: "light", scenario: "default", width: 1280, height: 760 },
    {
      label: "default grid (high contrast, 1280x760)",
      theme: "highContrast",
      scenario: "default",
      width: 1280,
      height: 760
    },
    { label: "compact grid (dark, 800x760)", theme: "dark", scenario: "default", width: 800, height: 760 },
    { label: "narrow pane (dark, 360x640)", theme: "dark", scenario: "default", width: 360, height: 640 },
    { label: "draft preview (dark, 1280x760)", theme: "dark", scenario: "draft", width: 1280, height: 760 },
    {
      label: "by-example draft preview (dark, 1280x760)",
      theme: "dark",
      scenario: "byExampleDraft",
      width: 1280,
      height: 760
    },
    { label: "wide 36-column grid (dark, 1280x760)", theme: "dark", scenario: "wide", width: 1280, height: 760 }
  ];

  for (const entry of auditMatrix) {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in ${entry.label}: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: entry.width, height: entry.height });
    await page.goto(`${baseUrl}/harness?theme=${entry.theme}&scenario=${entry.scenario}`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await runAxeAudit(page, entry.label);
    await page.close();
  }

  // 1b. Inferred by-example rule uses code chips instead of literal markdown backticks
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example draft rule: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=byExampleDraft`, { waitUntil: "networkidle" });
    const rule = page.locator("[data-by-example-rule]");
    await rule.waitFor();
    assert.equal(await rule.locator("code").textContent(), "city");
    assert.equal((await rule.textContent()).includes(String.fromCharCode(96)), false);
    await page.close();
  }

  // 1c. Nested struct/list explorer tree keyboard, accessibility, and operation intents
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in nested explorer: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=nested`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    const structTrigger = page.getByRole("button", { name: "Explore struct fields in profile at row 1" });
    await structTrigger.click();
    const structDrawer = page.getByRole("dialog", { name: "Explore struct fields in profile" });
    await structDrawer.waitFor();
    const structTree = structDrawer.getByRole("tree", { name: "profile nested values" });
    await structTree.waitFor();
    assert.equal(await structTree.locator('[role="treeitem"]').count(), 5);
    await runAxeAudit(page, "nested struct explorer open (dark, 1280x760)");

    const cityField = structTree.getByRole("treeitem", { name: 'city "Milan" Extract field' });
    await cityField.focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await structTree
        .getByRole("treeitem", { name: /^metadata / })
        .evaluate((element) => element === document.activeElement),
      true
    );
    await page.keyboard.press("Home");
    assert.equal(await cityField.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press("Enter");
    const extractDialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await extractDialog.waitFor();
    assert.equal(await extractDialog.getByRole("heading", { name: "Extract Struct Fields" }).isVisible(), true);
    await extractDialog.getByRole("button", { name: "Close operation picker" }).click();
    await extractDialog.waitFor({ state: "detached" });

    const listTrigger = page.getByRole("button", { name: "Explore list items in tags at row 1" });
    await listTrigger.click();
    const listDrawer = page.getByRole("dialog", { name: "Explore list items in tags" });
    await listDrawer.waitFor();
    const listTree = listDrawer.getByRole("tree", { name: "tags nested values" });
    const firstItem = listTree.getByRole("treeitem", { name: '[0] "Milan" Explode list' });
    await firstItem.focus();
    await page.keyboard.press("Space");
    const explodeDialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await explodeDialog.waitFor();
    assert.equal(await explodeDialog.getByRole("heading", { name: "Explode List" }).isVisible(), true);
    await runAxeAudit(page, "nested explorer explode intent dialog (dark, 1280x760)");
    await explodeDialog.getByRole("button", { name: "Close operation picker" }).click();
    await explodeDialog.waitFor({ state: "detached" });
    await page.close();
    console.log("PASS browser nested explorer: keyboard tree, accessibility, and struct/list intents");
  }

  // 2. Interactive filter panel, find bar, keyboard navigation, and clipboard copy
  {
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.addInitScript(() => {
      window.__OW_COPIED__ = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__OW_COPIED__.push(text);
          }
        }
      });
    });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=clipboard`, { waitUntil: "networkidle" });
    const firstCell = page.locator('td[data-grid-row="0"][data-grid-column="0"]');
    await firstCell.waitFor();
    assert.equal(await firstCell.textContent(), "=SUM(A1:A2)");

    // Copy cell and verify formula-injection prefixing on spreadsheet copy
    await firstCell.click();
    await page.keyboard.press("Control+C");
    await page.waitForFunction(() => window.__OW_COPIED__.length === 1);
    const copiedCell = await page.evaluate(() => window.__OW_COPIED__[0]);
    assert.equal(copiedCell, "'=SUM(A1:A2)", "Spreadsheet formula cell must be escaped on copy.");

    // Select a 2x2 range and copy it through the Copy as menu in every rich format
    const secondCell = page.locator('td[data-grid-row="1"][data-grid-column="1"]');
    await secondCell.click({ modifiers: ["Shift"] });
    assert.equal(
      await page.getByRole("status", { name: "Grid selection" }).textContent(),
      "2 rows by 2 columns selected"
    );
    const richCopyExpected = [
      {
        label: "Copy as Markdown Table",
        expected: ["| city | sales |", "| --- | --- |", "| =SUM(A1:A2) | 13.5 |", "| Berlin | 26 |"].join("\n")
      },
      {
        label: "Copy as JSON",
        expected: [
          "[",
          "  {",
          '    "city": "=SUM(A1:A2)",',
          '    "sales": 13.5',
          "  },",
          "  {",
          '    "city": "Berlin",',
          '    "sales": 26',
          "  }",
          "]"
        ].join("\n")
      },
      {
        label: "Copy as CSV",
        expected: ["city,sales", "'=SUM(A1:A2),13.5", "Berlin,26"].join("\n")
      },
      {
        label: "Copy as R tribble()",
        expected: ["tribble(", "  ~city, ~sales,", '  "=SUM(A1:A2)", 13.5,', '  "Berlin", 26', ")"].join("\n")
      },
      {
        label: "Copy as Python dict",
        expected: ["{", '    "city": ["=SUM(A1:A2)", "Berlin"],', '    "sales": [13.5, 26],', "}"].join("\n")
      }
    ];
    const copyAsButton = page.getByRole("button", { name: "Copy as", exact: true });
    for (const [index, entry] of richCopyExpected.entries()) {
      const before = await page.evaluate(() => window.__OW_COPIED__.length);
      if (index === 0) {
        await copyAsButton.focus();
        await page.keyboard.press("Enter");
      } else {
        await copyAsButton.click();
      }
      const copyAsMenu = page.getByRole("menu", { name: "Copy as", exact: true });
      await copyAsMenu.waitFor();
      if (index === 0) {
        assert.equal(
          await copyAsMenu
            .locator('[role="menuitem"]')
            .first()
            .evaluate((element) => element === document.activeElement),
          true
        );
        await runAxeAudit(page, "Copy as menu open (dark, 1280x760)");
      }
      await copyAsMenu.getByRole("menuitem", { name: entry.label, exact: true }).click();
      await page.waitForFunction((count) => window.__OW_COPIED__.length === count, before + 1);
      const copied = await page.evaluate(() => window.__OW_COPIED__.at(-1));
      assert.equal(copied, entry.expected, `Rich copy format ${entry.label}`);
      await copyAsMenu.waitFor({ state: "detached" });
      assert.equal(await copyAsButton.evaluate((element) => element === document.activeElement), true);
    }
    await copyAsButton.click();
    const openCopyAsMenu = page.getByRole("menu", { name: "Copy as", exact: true });
    await openCopyAsMenu.waitFor();
    await page.keyboard.press("Escape");
    await openCopyAsMenu.waitFor({ state: "detached" });
    assert.equal(await copyAsButton.evaluate((element) => element === document.activeElement), true);

    // Open Find bar via keyboard and dismiss with Escape
    await page.keyboard.press("Control+F");
    const findInput = page.getByRole("textbox", { name: /find/i }).first();
    await findInput.waitFor();
    await runAxeAudit(page, "find bar open (dark, 1280x760)");
    await page.keyboard.press("Escape");

    // Open Insights drawer, switch to Filters tab, and audit accessibility
    const drawerToggle = page.getByRole("button", { name: /Column profiles/i }).first();
    if ((await drawerToggle.getAttribute("aria-expanded")) !== "true") {
      await drawerToggle.click();
    }
    await page
      .getByRole("tab", { name: /Filter/i })
      .first()
      .click();
    await page.getByRole("checkbox").first().waitFor();
    await runAxeAudit(page, "filter panel open (dark, 1280x760)");

    // Open the Operation Builder dialog and audit accessibility
    await page
      .getByRole("button", { name: /Add step|Clean|Operation/i })
      .first()
      .click();
    await page.getByRole("dialog").first().waitFor();
    await runAxeAudit(page, "operation builder open (dark, 1280x760)");
    await page.close();
    console.log("PASS browser interactions: clipboard escaping, find bar, filter panel, operation builder");
  }

  // 3. Transform by Example table: keyboard editing, validation, nulls, and row controls
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    const table = dialog.getByRole("table", { name: "Examples in source-column order" });
    await table.waitFor();
    assert.equal(await dialog.getByRole("combobox", { name: "Output type" }).inputValue(), "text");
    assert.equal(await dialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Berlin");
    assert.equal(await dialog.getByLabel("Example 2 output", { exact: true }).inputValue(), "");
    await runAxeAudit(page, "by-example table (dark, 1280x760)");

    await dialog.getByRole("checkbox", { name: "sales" }).check();
    await dialog.getByRole("alert").waitFor();
    assert.match(
      await dialog.getByRole("alert").textContent(),
      /Example 1 input sales: Enter a number or mark it null\./
    );
    await page.waitForFunction(() => document.querySelector('button[type="submit"]')?.disabled === true);
    assert.equal(await dialog.getByRole("button", { name: "Preview changes" }).isDisabled(), true);
    await runAxeAudit(page, "by-example table with validation errors (dark, 1280x760)");

    const firstSales = dialog.getByLabel("Example 1 input sales", { exact: true });
    await firstSales.focus();
    await page.keyboard.type("12.5");
    await dialog.getByLabel("Example 2 input sales", { exact: true }).fill("25.5");
    await dialog.getByRole("alert").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('button[type="submit"]')?.disabled === false);
    assert.equal(await dialog.getByRole("button", { name: "Preview changes" }).isEnabled(), true);

    const cityNull = dialog.getByRole("checkbox", { name: "Example 2 input city is null" });
    await cityNull.focus();
    await page.keyboard.press("Space");
    assert.equal(await cityNull.isChecked(), true);
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).isDisabled(), true);

    await dialog.getByRole("combobox", { name: "Output type" }).selectOption("number");
    await dialog.getByRole("alert").waitFor();
    await dialog.getByLabel("Example 1 output", { exact: true }).fill("1");
    await dialog.getByLabel("Example 2 output", { exact: true }).fill("2");
    await dialog.getByRole("alert").waitFor({ state: "detached" });

    const addExample = dialog.getByRole("button", { name: "Add example" });
    await addExample.focus();
    await page.keyboard.press("Enter");
    await dialog.getByLabel("Example 3 input city", { exact: true }).waitFor();
    await dialog.getByRole("alert").waitFor();
    await dialog.getByLabel("Example 3 input city", { exact: true }).fill("Paris");
    await dialog.getByLabel("Example 3 input sales", { exact: true }).fill("7.5");
    await dialog.getByLabel("Example 3 output", { exact: true }).fill("3");
    await dialog.getByRole("alert").waitFor({ state: "detached" });

    const moveUp = dialog.getByRole("button", { name: "Move example 3 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="Example 2 input city"]')?.value === "Paris"
    );
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 3 input city", { exact: true }).isDisabled(), true);
    assert.equal(
      await dialog.getByRole("group", { name: "Examples" }).evaluate((element) => element === document.activeElement),
      true
    );

    const removeExample = dialog.getByRole("button", { name: "Remove example 2" });
    await removeExample.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("table.byExampleTable tbody tr").length === 2);
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole("button", { name: "Remove example 1" }).isDisabled(), true);
    assert.equal(
      await dialog.getByRole("group", { name: "Examples" }).evaluate((element) => element === document.activeElement),
      true
    );
    await runAxeAudit(page, "by-example table edited (dark, 1280x760)");

    await dialog.getByRole("button", { name: "Preview changes" }).click();
    const previewHandle = await page.waitForFunction(() => {
      const message = window.__OW_POSTED__.find((candidate) => candidate.request?.kind === "previewStep");
      return message ?? false;
    });
    const previewMessage = await previewHandle.jsonValue();
    assert.equal(previewMessage.request.step.kind, "byExample");
    assert.deepEqual(previewMessage.request.step.params, {
      sourceColumns: [
        { id: "c:0", name: "city" },
        { id: "c:1", name: "sales" }
      ],
      newColumn: "example_result",
      examples: [
        { inputs: ["Milan", 12.5], output: 1 },
        { inputs: [null, 25.5], output: 2 }
      ]
    });
    await page.close();
    console.log("PASS browser by-example authoring: typed cells, validation, null toggle, row controls, preview");
  }

  // 4. Transform by Example row picker: choose current rows, edit output, preview
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example row picker: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    await dialog.getByRole("table", { name: "Examples in source-column order" }).waitFor();
    await dialog.getByRole("checkbox", { name: "sales" }).check();
    await dialog.getByRole("alert").waitFor();

    const useRow = dialog.getByRole("button", { name: "Use row as example for example 1" });
    await useRow.focus();
    await page.keyboard.press("Enter");
    const picker = dialog.getByRole("region", { name: "Current rows for example 1" });
    await picker.waitFor();
    await runAxeAudit(page, "by-example row picker (dark, 1280x760)");
    await picker.getByRole("button", { name: 'Row 1 city: "Milan", sales: 13.5' }).click();
    assert.equal(await dialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
    assert.equal(await dialog.getByLabel("Example 1 input sales", { exact: true }).inputValue(), "13.5");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Example 1 output");
    await page.keyboard.press("Control+A");
    await page.keyboard.type("MILAN");

    await dialog.getByRole("button", { name: "Use row as example for example 2" }).click();
    await dialog.getByRole("button", { name: 'Row 3 city: "Paris", sales: null' }).click();
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 2 input sales", { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", { name: "Example 2 input sales is null" }).isChecked(), true);
    await dialog.getByRole("alert").waitFor({ state: "detached" });
    await runAxeAudit(page, "by-example row picker applied (dark, 1280x760)");

    await dialog.getByRole("button", { name: "Preview changes" }).click();
    const previewHandle = await page.waitForFunction(() => {
      const message = window.__OW_POSTED__.find((candidate) => candidate.request?.kind === "previewStep");
      return message ?? false;
    });
    const previewMessage = await previewHandle.jsonValue();
    assert.equal(previewMessage.request.step.kind, "byExample");
    assert.deepEqual(previewMessage.request.step.params, {
      sourceColumns: [
        { id: "c:0", name: "city" },
        { id: "c:1", name: "sales" }
      ],
      newColumn: "example_result",
      examples: [
        { inputs: ["Milan", 13.5], output: "MILAN" },
        { inputs: ["Paris", null], output: "" }
      ]
    });
    await page.close();
    console.log("PASS browser by-example row picker: current row, null cell, output focus, preview");
  }
  // 5. Transform by Example JSON editor: collapsible, synchronized, and keyboard accessible
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example JSON editor: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    await dialog.getByRole("table", { name: "Examples in source-column order" }).waitFor();

    const jsonToggle = dialog.getByRole("button", { name: "Edit as JSON" });
    assert.equal(await jsonToggle.getAttribute("aria-expanded"), "false");
    await jsonToggle.focus();
    await page.keyboard.press("Enter");
    assert.equal(await jsonToggle.getAttribute("aria-expanded"), "true");
    const jsonInput = dialog.getByLabel("Examples JSON");
    await jsonInput.waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await jsonInput.evaluate((element) => element === document.activeElement), true);
    assert.deepEqual(JSON.parse(await jsonInput.inputValue()), [
      { inputs: ["Milan"], output: "" },
      { inputs: ["Berlin"], output: "" }
    ]);
    await runAxeAudit(page, "by-example JSON editor open (dark, 1280x760)");

    await jsonInput.fill(
      JSON.stringify([
        { inputs: ["Milan"], output: "M" },
        { inputs: ["Paris"], output: "P" },
        { inputs: ["Oslo"], output: "O" }
      ])
    );
    await dialog.getByLabel("Example 3 input city", { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 3 output", { exact: true }).inputValue(), "O");

    await dialog.getByLabel("Example 2 output", { exact: true }).fill("PARIS");
    await page.waitForFunction(
      () => JSON.parse(document.querySelector("textarea.byExampleJsonInput")?.value ?? "[]")[1]?.output === "PARIS"
    );

    await jsonInput.fill("{");
    await dialog.getByText("Examples JSON must be valid JSON.").waitFor();
    assert.equal(await dialog.getByLabel("Example 2 output", { exact: true }).inputValue(), "PARIS");
    await jsonToggle.click();
    assert.equal(await dialog.getByLabel("Examples JSON").count(), 0);
    await page.close();
    console.log("PASS browser by-example JSON editor: collapsible, keyboard accessible, table sync, validation");
  }
  // 6. Promote active viewing filters and sorts into draft steps and clear only the applied view rule
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in viewing query promotion: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=promotion`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    const bar = page.getByRole("region", { name: "Viewing filters" });
    await bar.waitFor();
    assert.match(await bar.locator("[data-view-filter-rule]").textContent(), /contains "a"/);
    assert.equal(await bar.locator("[data-view-sort-rule]").textContent(), "1. sales: descending, nulls last");
    assert.equal(await bar.getByRole("button", { name: "Promote filters" }).isEnabled(), true);
    assert.equal(await bar.getByRole("button", { name: "Promote sort" }).isEnabled(), true);
    await runAxeAudit(page, "viewing query promotion actions (dark, 1280x760)");

    await bar.getByRole("button", { name: "Promote filters" }).click();
    await page.waitForFunction(() => window.__OW_POSTED__.some((message) => message.request?.kind === "previewStep"));
    const filterPreview = await page.evaluate(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").at(-1).request
    );
    assert.equal(filterPreview.step.kind, "filterRows");
    assert.match(filterPreview.step.id, /^filterRows-/u);
    assert.deepEqual(filterPreview.step.params, {
      filterModel: {
        logic: "and",
        filters: [
          {
            column: { id: "c:0", name: "city" },
            type: "string",
            logic: "and",
            predicates: [{ kind: "predicate", operator: "contains", value: "a" }]
          }
        ],
        sort: []
      }
    });
    const draftReview = page.getByRole("region", { name: "Draft review" });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Filter rows/);
    const filterPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(filterPreviewResponse.code, /pl\.col\("city"\)\.str\.contains\("a"\)/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() => {
      const posted = window.__OW_POSTED__;
      const applyIndex = posted.findIndex((message) => message.request?.kind === "applyDraft");
      return (
        applyIndex >= 0 &&
        posted
          .slice(applyIndex + 1)
          .some((message) => message.request?.kind === "getPage" && message.request.filterModel?.filters?.length === 0)
      );
    });
    const clearedFilterPage = await page.evaluate(() => {
      const posted = window.__OW_POSTED__;
      const applyIndex = posted.findIndex((message) => message.request?.kind === "applyDraft");
      return posted
        .slice(applyIndex + 1)
        .filter((message) => message.request?.kind === "getPage")
        .at(-1).request;
    });
    assert.deepEqual(clearedFilterPage.filterModel, {
      logic: "and",
      filters: [],
      sort: [{ column: "sales", direction: "desc", nulls: "last" }]
    });
    await page.getByText("No active filters").waitFor();
    assert.equal(await page.locator("[data-view-sort-rule]").textContent(), "1. sales: descending, nulls last");
    const filterApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "planUpdated").at(-1)
    );
    assert.equal(filterApplied.action, "apply");
    assert.equal(filterApplied.code, filterPreviewResponse.code);
    assert.equal(filterApplied.metadata.steps.at(-1).kind, "filterRows");

    await page.getByRole("button", { name: "Promote sort" }).click();
    await page.waitForFunction(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").length >= 2
    );
    const sortPreview = await page.evaluate(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").at(-1).request
    );
    assert.equal(sortPreview.step.kind, "sortRows");
    assert.match(sortPreview.step.id, /^sortRows-/u);
    assert.deepEqual(sortPreview.step.params, {
      rules: [{ column: { id: "c:1", name: "sales" }, direction: "desc", nulls: "last" }]
    });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Sort rows/);
    const sortPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(sortPreviewResponse.code, /df\.sort\(\["sales"\]/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() => {
      const posted = window.__OW_POSTED__;
      const applyCount = posted.filter((message) => message.request?.kind === "applyDraft").length;
      if (applyCount < 2) return false;
      const lastApplyIndex = posted.map((message) => message.request?.kind).lastIndexOf("applyDraft");
      return posted
        .slice(lastApplyIndex + 1)
        .some((message) => message.request?.kind === "getPage" && message.request.filterModel?.sort?.length === 0);
    });
    const clearedSortPage = await page.evaluate(() => {
      const posted = window.__OW_POSTED__;
      const lastApplyIndex = posted.map((message) => message.request?.kind).lastIndexOf("applyDraft");
      return posted
        .slice(lastApplyIndex + 1)
        .filter((message) => message.request?.kind === "getPage")
        .at(-1).request;
    });
    assert.deepEqual(clearedSortPage.filterModel, { logic: "and", filters: [], sort: [] });
    const sortApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "planUpdated").at(-1)
    );
    assert.equal(sortApplied.action, "apply");
    assert.equal(sortApplied.code, sortPreviewResponse.code);
    assert.deepEqual(
      sortApplied.metadata.steps.map((step) => step.kind),
      ["filterRows", "sortRows"]
    );
    await bar.waitFor({ state: "detached" });
    await page.close();
    console.log("PASS browser viewing query promotion: filters and sort draft, apply, view clearing, generated code");
  }
  // 7. Pin columns, reorder columns, keep pinned columns sticky while scrolling, and commit the order as a step
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in column layout: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=wide`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    await page.locator('th[data-column="metric_2"] summary').click();
    await page.locator("details.columnMenu[open] .columnMenuContent").getByRole("button", { name: "Pin left" }).click();
    assert.equal(await page.locator('th[data-column="metric_2"]').getAttribute("data-pinned"), "true");
    assert.equal(await page.locator('th[data-column="metric_2"]').getAttribute("data-grid-column"), "0");
    assert.equal(await page.locator('th[data-column="metric_2"]').evaluate((el) => el.style.left), "58px");

    const schemaRail = page.locator(".schemaRail");
    if ((await schemaRail.count()) === 0) {
      await page.getByRole("button", { name: "Toggle schema rail" }).click();
    }
    const metricFiveRow = schemaRail
      .locator(".schemaRailRow")
      .filter({ has: page.locator(".schemaColumnName", { hasText: /^metric_5$/u }) });
    await metricFiveRow.getByRole("button", { name: "Pin metric_5 left" }).click();
    assert.equal(await page.locator('th[data-column="metric_5"]').getAttribute("data-pinned"), "true");
    assert.equal(await page.locator('th[data-column="metric_5"]').getAttribute("data-grid-column"), "1");
    assert.equal(await page.locator('th[data-column="metric_5"]').evaluate((el) => el.style.left), "248px");
    assert.equal(await page.locator('th[data-pinned="true"]').count(), 2);
    assert.equal(await page.locator('td[data-grid-row="0"][data-pinned="true"]').count(), 2);
    assert.equal(await page.locator('td[data-grid-row="0"][data-pinned="true"]').first().textContent(), "14.5");
    assert.equal(
      await page
        .locator('td[data-grid-row="0"][data-pinned="true"]')
        .first()
        .evaluate((el) => getComputedStyle(el).getPropertyValue("--ow-pinned-left").trim()),
      "58px"
    );

    const cityRailItem = schemaRail
      .locator(".schemaRailRow")
      .filter({ has: page.locator(".schemaColumnName", { hasText: /^city$/u }) })
      .locator(".schemaRailItem");
    await cityRailItem.focus();
    await page.keyboard.press("Alt+ArrowRight");
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll("th[data-column]"))
          .map((header) => header.dataset.column)
          .slice(0, 4)
          .join(",") === "metric_2,metric_5,metric_1,city"
    );

    const scroller = page.locator('[data-testid="data-grid-scroller"]');
    const beforeScroll = await page.evaluate(() => {
      const scrollerBounds = document.querySelector('[data-testid="data-grid-scroller"]').getBoundingClientRect();
      const headerBounds = document.querySelector('th[data-column="metric_2"]').getBoundingClientRect();
      const cellBounds = document.querySelector('td[data-grid-row="0"][data-pinned="true"]').getBoundingClientRect();
      return {
        headerLeft: headerBounds.left - scrollerBounds.left,
        cellLeft: cellBounds.left - scrollerBounds.left
      };
    });
    await scroller.evaluate((element) => {
      element.scrollLeft = 1_200;
      element.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const element = document.querySelector('[data-testid="data-grid-scroller"]');
      return (
        element &&
        element.scrollLeft > 1_000 &&
        document.querySelector('th[data-column="metric_7"]') &&
        !document.querySelector('th[data-column="city"]')
      );
    });
    const scrollState = await page.evaluate(() => {
      const scrollerElement = document.querySelector('[data-testid="data-grid-scroller"]');
      const scrollerBounds = scrollerElement.getBoundingClientRect();
      const pinnedHeader = document.querySelector('th[data-column="metric_2"]');
      const pinnedSecond = document.querySelector('th[data-column="metric_5"]');
      const pinnedCell = document.querySelector('td[data-grid-row="0"][data-pinned="true"]');
      const headerBounds = pinnedHeader.getBoundingClientRect();
      const secondBounds = pinnedSecond.getBoundingClientRect();
      const cellBounds = pinnedCell.getBoundingClientRect();
      return {
        scrollLeft: scrollerElement.scrollLeft,
        headerLeft: headerBounds.left - scrollerBounds.left,
        cellLeft: cellBounds.left - scrollerBounds.left,
        cellStyleLeft: Number.parseFloat(getComputedStyle(pinnedCell).left),
        secondLeft: secondBounds.left - scrollerBounds.left,
        headerVisible:
          headerBounds.left >= scrollerBounds.left &&
          headerBounds.right <= scrollerBounds.right &&
          headerBounds.top >= scrollerBounds.top &&
          headerBounds.bottom <= scrollerBounds.bottom,
        cellVisible:
          cellBounds.left >= scrollerBounds.left &&
          cellBounds.right <= scrollerBounds.right &&
          cellBounds.top >= scrollerBounds.top &&
          cellBounds.bottom <= scrollerBounds.bottom,
        cityRendered: Boolean(document.querySelector('th[data-column="city"]'))
      };
    });
    assert.ok(scrollState.scrollLeft > 1_000);
    assert.ok(Math.abs(scrollState.headerLeft - beforeScroll.headerLeft) < 1);
    assert.ok(Math.abs(scrollState.cellLeft - beforeScroll.cellLeft) < 1);
    assert.ok(Math.abs(scrollState.cellStyleLeft - scrollState.cellLeft) <= 1);
    assert.ok(scrollState.headerVisible);
    assert.ok(scrollState.cellVisible);
    assert.equal(scrollState.secondLeft > scrollState.headerLeft, true);
    assert.equal(scrollState.cityRendered, false);
    await runAxeAudit(page, "pinned columns horizontally scrolled (dark, 1280x760)");

    const commitButton = schemaRail.getByRole("button", { name: "Commit order as step" });
    await commitButton.click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "selectColumns"
      )
    );
    const orderPreview = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter(
            (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "selectColumns"
          )
          .at(-1).request
    );
    assert.match(orderPreview.step.id, /^selectColumns-/u);
    const expectedIds = [
      "c:2",
      "c:5",
      "c:1",
      "c:0",
      "c:3",
      "c:4",
      ...Array.from({ length: 30 }, (_, index) => `c:${index + 6}`)
    ];
    assert.deepEqual(
      orderPreview.step.params.columns.map((column) => column.id),
      expectedIds
    );
    const draftReview = page.getByRole("region", { name: "Draft review" });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Select columns/);
    const orderPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(orderPreviewResponse.code, /df\.select\(\["metric_2", "metric_5", "metric_1", "city"/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() =>
      window.__OW_STEP_RESPONSES__.some(
        (response) =>
          response.kind === "planUpdated" &&
          response.action === "apply" &&
          response.metadata.steps.at(-1)?.kind === "selectColumns"
      )
    );
    const orderApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__
        .filter((response) => response.kind === "planUpdated" && response.action === "apply")
        .at(-1)
    );
    assert.equal(orderApplied.code, orderPreviewResponse.code);
    await page.close();
    console.log(
      "PASS browser column layout: sticky pinned columns during horizontal scroll, keyboard reorder, commit selectColumns step, axe"
    );
  }
  // 6. Chained Formula Builder: ordered terms, live preview, keyboard controls, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in chained formula authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Search operations" }).fill("Formula");
    await dialog.getByRole("button", { name: /Formula column/ }).click();
    const preview = dialog.getByLabel("Formula preview");
    assert.equal(await dialog.getByLabel("Left column").inputValue(), "c:1");
    assert.equal(await dialog.getByLabel("Operator").inputValue(), "add");
    await dialog.getByLabel("Operator").selectOption("multiply");
    await dialog.getByLabel("Numeric value").fill("2");
    await dialog.getByLabel("New column").fill("projected_sales");
    assert.equal(await preview.textContent(), "projected_sales = (sales * 2)");
    await dialog.getByRole("button", { name: "Add term" }).click();
    await dialog.getByLabel("Operator 2").selectOption("subtract");
    await dialog.getByLabel("Right operand 2").selectOption("column");
    await dialog.getByLabel("Right column 2").selectOption("c:1");
    assert.equal(await preview.textContent(), "projected_sales = ((sales * 2) - sales)");
    await runAxeAudit(page, "chained formula builder (dark, 1280x760)");
    const moveUp = dialog.getByRole("button", { name: "Move formula term 2 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    assert.equal(await preview.textContent(), "projected_sales = ((sales - sales) * 2)");
    await dialog.getByRole("button", { name: "Move formula term 1 down" }).click();
    assert.equal(await preview.textContent(), "projected_sales = ((sales * 2) - sales)");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "formula"
      )
    );
    const formulaRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "formula")
          .at(-1).request
    );
    assert.equal(formulaRequest.step.params.operator, undefined);
    assert.equal(formulaRequest.step.params.rightColumn, undefined);
    assert.equal(formulaRequest.step.params.value, undefined);
    assert.deepEqual(formulaRequest.step.params.leftColumn, { id: "c:1", name: "sales" });
    assert.equal(formulaRequest.step.params.newColumn, "projected_sales");
    assert.deepEqual(formulaRequest.step.params.terms, [
      { operator: "multiply", value: 2 },
      { operator: "subtract", rightColumn: { id: "c:1", name: "sales" } }
    ]);
    await page.waitForFunction(() => window.__OW_STEP_RESPONSES__.some((response) => response.kind === "stepPreview"));
    const formulaResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(formulaResponse.code, /\(\(pl\.col\("sales"\) \* pl\.lit\(2\)\) - pl\.col\("sales"\)\)/);
    await page.close();
    console.log(
      "PASS browser chained formula: ordered terms, live preview, keyboard move controls, exact wire shape, axe"
    );
  }

  // 7. Expression Builder: multi-branch CASE WHEN, keyboard reordering, exact wire shape, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in expression authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Search operations" }).fill("Expression");
    await dialog.getByRole("button", { name: /Expression column/ }).click();
    assert.equal(await dialog.getByRole("combobox", { name: "Result type" }).inputValue(), "float");
    assert.equal(await dialog.getByRole("combobox", { name: "Expression structure" }).inputValue(), "expression");
    assert.equal(await dialog.getByRole("combobox", { name: "Expression column" }).inputValue(), "c:1");
    await dialog.getByRole("combobox", { name: "Expression structure" }).selectOption("case");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition column" }).inputValue(), "c:0");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).inputValue(), "isNotNull");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 result column" }).inputValue(), "c:1");
    await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).selectOption("contains");
    await dialog.getByRole("textbox", { name: "Branch 1 condition comparison value" }).fill("Mil");
    await dialog.getByRole("textbox", { name: "New column name" }).fill("expression_result");
    await dialog.getByRole("button", { name: "Add branch" }).click();
    await dialog.getByRole("combobox", { name: "Branch 2 condition operator" }).selectOption("isNull");
    await dialog.getByRole("combobox", { name: "Branch 2 result type" }).selectOption("literal");
    await dialog.getByRole("textbox", { name: "Branch 2 result number" }).fill("5");
    await runAxeAudit(page, "expression builder (dark, 1280x760)");
    const moveUp = dialog.getByRole("button", { name: "Move Branch 2 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).inputValue(), "isNull");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 2 condition operator" }).inputValue(), "contains");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "expression"
      )
    );
    const expressionRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "expression")
          .at(-1).request
    );
    assert.deepEqual(expressionRequest.step.params, {
      newColumn: "expression_result",
      resultType: "float",
      expression: {
        kind: "case",
        branches: [
          {
            when: {
              kind: "condition",
              column: { id: "c:0", name: "city" },
              columnType: "string",
              predicate: { kind: "predicate", operator: "isNull" }
            },
            then: { kind: "literal", value: 5 }
          },
          {
            when: {
              kind: "condition",
              column: { id: "c:0", name: "city" },
              columnType: "string",
              predicate: { kind: "predicate", operator: "contains", value: "Mil" }
            },
            then: { kind: "column", column: { id: "c:1", name: "sales" }, columnType: "float" }
          }
        ],
        otherwise: { kind: "column", column: { id: "c:1", name: "sales" }, columnType: "float" }
      }
    });
    await page.waitForFunction(() => window.__OW_STEP_RESPONSES__.some((response) => response.kind === "stepPreview"));
    const expressionResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(expressionResponse.code, /expression_result/);
    await page.close();
    console.log(
      "PASS browser expression builder: multi-branch CASE WHEN, keyboard move controls, exact wire shape, axe"
    );
  }

  // 8. SQL query scratchpad: toolbar entry, schema-aware completion, read-only validation, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in SQL workbench: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=sql`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "SQL", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("heading", { name: "SQL query" }).isVisible(), true);
    const query = dialog.getByRole("combobox", { name: "SQL query" });
    assert.equal(await query.inputValue(), "SELECT * FROM df");
    await runAxeAudit(page, "SQL query scratchpad (dark, 1280x760)");

    await query.fill("SELECT * FROM df.s");
    const listbox = dialog.getByRole("listbox", { name: "SQL completions" });
    await listbox.waitFor();
    assert.deepEqual(await listbox.getByRole("option").allTextContents(), ["salesdf column · float"]);
    await runAxeAudit(page, "SQL query completions (dark, 1280x760)");
    await query.press("Enter");
    assert.equal(await query.inputValue(), "SELECT * FROM df.sales");

    await query.fill("PRAGMA show_tables");
    assert.equal(await query.getAttribute("aria-invalid"), "true");
    assert.equal(
      await dialog.getByRole("alert").textContent(),
      "SQL query is read-only; PRAGMA statements are blocked."
    );
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    assert.equal(
      await page.evaluate(() =>
        window.__OW_POSTED__.some(
          (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery"
        )
      ),
      false
    );

    await query.fill("SELECT city, sales FROM df WHERE sales > 20");
    assert.equal(await query.getAttribute("aria-invalid"), "false");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery"
      )
    );
    const sqlRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery")
          .at(-1).request
    );
    assert.deepEqual(sqlRequest.step.params, { query: "SELECT city, sales FROM df WHERE sales > 20" });
    await page.waitForFunction(() =>
      window.__OW_STEP_RESPONSES__.some(
        (response) => response.kind === "stepPreview" && response.metadata.draftStep?.kind === "sqlQuery"
      )
    );
    const sqlPreview = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__
        .filter((response) => response.kind === "stepPreview" && response.metadata.draftStep?.kind === "sqlQuery")
        .at(-1)
    );
    assert.match(sqlPreview.code, /run_sql_query\(connection, df, "SELECT city, sales FROM df WHERE sales > 20"\)/);
    await page.close();
    console.log(
      "PASS browser SQL workbench: toolbar entry, schema-aware completion, read-only validation, exact wire shape, axe"
    );
  }
  // 9. Visual analytics, data health, conditional formatting, direct cell actions, and waterfall debugger
  {
    for (const theme of ["dark", "light"]) {
      const page = await browser.newPage();
      page.on("pageerror", (error) => {
        throw new Error(`Uncaught page error in analytics ${theme}: ${error.message}`);
      });
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width: 1280, height: 760 });
      await page.goto(`${baseUrl}/harness?theme=${theme}&scenario=analytics`, { waitUntil: "networkidle" });
      await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
      const drawerToggle = page.getByRole("button", { name: /Column profiles/i }).first();
      if ((await drawerToggle.getAttribute("aria-expanded")) !== "true") {
        await drawerToggle.click();
      }

      await page.getByRole("tab", { name: "Compare" }).click();
      const boxplot = page.getByRole("img", { name: /Grouped boxplot/ });
      await boxplot.waitFor();
      assert.equal(await page.getByRole("table", { name: /Grouped numeric summary/ }).isVisible(), true);
      await runAxeAudit(page, `compare categorical boxplot (${theme}, 1280x760)`);
      await page.getByLabel("First comparison column").selectOption("c:1");
      await page.getByLabel("Second comparison column").selectOption("c:4");
      const scatter = page.getByRole("img", { name: /Binned scatter/ });
      await scatter.waitFor();
      assert.match(await page.locator(".compareView").textContent(), /Pearson r/);
      assert.match(await page.locator(".compareView").textContent(), /0\.920/);
      await runAxeAudit(page, `compare numeric scatter (${theme}, 1280x760)`);

      await page.getByRole("tab", { name: "Health" }).click();
      await page.getByRole("heading", { name: "Data health" }).waitFor();
      await page.getByText(/contains values that differ only by letter case/).waitFor();
      await runAxeAudit(page, `data health view (${theme}, 1280x760)`);
      await page
        .locator('article[data-health-kind="caseInconsistency"]')
        .getByRole("button", { name: "Stage draft step" })
        .click();
      await page.waitForFunction(() =>
        window.__OW_POSTED__.some(
          (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "lowerText"
        )
      );
      await page.locator("[data-cleaning-plan-draft-action]").filter({ hasText: "Discard" }).click();
      await page.waitForFunction(() =>
        window.__OW_POSTED__.some((message) => message.request?.kind === "discardDraft")
      );
      await page.locator("[data-cleaning-plan-draft-action]").filter({ hasText: "Discard" }).waitFor({
        state: "detached"
      });

      // Conditional formatting toggles on a numeric column
      const salesMenu = page.locator('th[data-column="sales"] details.columnMenu');
      await salesMenu.locator("summary").click();
      await salesMenu.getByRole("button", { name: "Numeric heatmap" }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('td[data-grid-column="1"][data-heatmap="true"]').length > 0
      );
      const heatedIntensity = await page
        .locator('td[data-grid-row="5"][data-grid-column="1"]')
        .evaluate((element) => getComputedStyle(element).getPropertyValue("--ow-heat-intensity"));
      assert.notEqual(heatedIntensity.trim(), "");
      await salesMenu.locator("summary").click();
      await salesMenu.getByRole("button", { name: "Highlight outliers" }).click();
      assert.equal(
        await page.locator('td[data-grid-row="5"][data-grid-column="1"]').getAttribute("data-outlier"),
        "true"
      );
      assert.equal(
        await page.locator('td[data-grid-row="0"][data-grid-column="1"]').getAttribute("data-outlier"),
        null
      );
      await runAxeAudit(page, `conditional formatting (${theme}, 1280x760)`);

      // Direct cell actions in the cell context menu
      const cityCell = page.locator('td[data-grid-row="0"][data-grid-column="0"]');
      await cityCell.click({ button: "right" });
      const cellMenu = page.getByRole("menu", { name: "Filter city by this cell" });
      await cellMenu.waitFor();
      for (const label of [
        "Filter to value",
        "Exclude value",
        "Replace all occurrences",
        "Split column on delimiter",
        "Use value in Transform by Example"
      ]) {
        assert.equal(await cellMenu.getByRole("menuitem", { name: label, exact: true }).isEnabled(), true);
      }
      await runAxeAudit(page, `cell actions menu (${theme}, 1280x760)`);
      await cellMenu.getByRole("menuitem", { name: "Use value in Transform by Example" }).click();
      const byExampleDialog = page.getByRole("dialog", { name: "Add cleaning step" });
      await byExampleDialog.waitFor();
      assert.equal(await byExampleDialog.getByRole("heading", { name: "Transform by example" }).isVisible(), true);
      assert.equal(await byExampleDialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
      await runAxeAudit(page, `cell by-example dialog (${theme}, 1280x760)`);
      await byExampleDialog.getByRole("button", { name: "Close operation picker" }).click();
      await byExampleDialog.waitFor({ state: "detached" });
      await page.close();
      console.log(`PASS browser analytics: compare, health, formatting, direct actions (${theme})`);
    }
  }

  // 10. Pipeline waterfall and distribution shift debugger in step inspection
  {
    for (const theme of ["dark", "light"]) {
      const page = await browser.newPage();
      page.on("pageerror", (error) => {
        throw new Error(`Uncaught page error in inspection ${theme}: ${error.message}`);
      });
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width: 1280, height: 760 });
      await page.goto(`${baseUrl}/harness?theme=${theme}&scenario=inspection`, { waitUntil: "networkidle" });
      await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
      await page.evaluate(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              kind: "editorAction",
              action: "selectStep",
              stepId: "fill-step"
            },
            origin: window.location.origin
          })
        );
      });
      await page.getByRole("heading", { name: "Pipeline row-count waterfall" }).waitFor();
      await page.getByText("20.0% → 0%", { exact: true }).waitFor();
      await page.getByText("-20 pp", { exact: true }).waitFor();
      assert.equal(await page.getByRole("img", { name: /Before and after distribution of sales/ }).isVisible(), true);
      await runAxeAudit(page, `step inspection waterfall (${theme}, 1280x760)`);
      await page.close();
      console.log(`PASS browser inspection: waterfall, null-rate shifts, overlaid histograms (${theme})`);
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    server.close();
    browserIsolation.cleanup();
  }
}
