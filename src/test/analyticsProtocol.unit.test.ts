import { describe, expect, it } from "vitest";
import type { ColumnSchema, ColumnSummary, SessionMetadata } from "../shared/protocol";
import { supportsAnalyticsCapability } from "../shared/protocol";
import { isOpenWranglerResponse } from "../shared/protocolValidation";
import { summaryDerivedHealthFindings } from "../webviews/summary/dataHealth";
import { directCellActions } from "../webviews/grid/cellOperations";

const pairNumericNumeric = {
  kind: "columnPairAnalysis",
  revision: 0,
  viewRequestId: "view-1",
  columnIds: ["c:0", "c:1"],
  analysis: {
    kind: "numericNumeric",
    x: { columnId: "c:0", column: "sales", min: 0, max: 10, validCount: 10 },
    y: { columnId: "c:1", column: "profit", min: 0, max: 20, validCount: 10 },
    gridBins: 12,
    cells: [
      { x: 0, y: 0, count: 2 },
      { x: 11, y: 11, count: 1 }
    ],
    pairCount: 10,
    pearson: 0.9,
    spearman: 0.8,
    sampled: false,
    sampleSize: 10
  }
};

const pairCategoricalNumeric = {
  kind: "columnPairAnalysis",
  revision: 0,
  viewRequestId: "view-2",
  columnIds: ["c:1", "c:2"],
  analysis: {
    kind: "categoricalNumeric",
    category: {
      columnId: "c:2",
      column: "city",
      categories: [{ value: "Milan", count: 2 }],
      otherCount: 0,
      missingCount: 1
    },
    numeric: { columnId: "c:1", column: "profit", min: 1, max: 2, validCount: 2 },
    groups: [{ value: "Milan", count: 2, min: 1, q1: 1.25, median: 1.5, q3: 1.75, max: 2, mean: 1.5 }],
    otherCount: 0,
    missingCount: 1,
    sampled: false,
    sampleSize: 10
  }
};

const pairCategoricalCategorical = {
  kind: "columnPairAnalysis",
  revision: 0,
  viewRequestId: "view-3",
  columnIds: ["c:2", "c:3"],
  analysis: {
    kind: "categoricalCategorical",
    x: {
      columnId: "c:2",
      column: "city",
      categories: [{ value: "Milan", count: 2 }],
      otherCount: 0,
      missingCount: 0
    },
    y: {
      columnId: "c:3",
      column: "region",
      categories: [{ value: "EMEA", count: 2 }],
      otherCount: 0,
      missingCount: 0
    },
    cells: [{ x: 0, y: 0, count: 2 }],
    otherCount: 0,
    missingCount: 0,
    sampled: false,
    sampleSize: 10
  }
};

describe("analytics protocol validation", () => {
  it("accepts bounded pair-analysis responses and rejects duplicate or out-of-range cells", () => {
    expect(isOpenWranglerResponse(pairNumericNumeric)).toBe(true);
    expect(isOpenWranglerResponse(pairCategoricalNumeric)).toBe(true);
    expect(isOpenWranglerResponse(pairCategoricalCategorical)).toBe(true);
    expect(
      isOpenWranglerResponse({
        ...pairNumericNumeric,
        analysis: {
          ...pairNumericNumeric.analysis,
          cells: [
            { x: 1, y: 1, count: 1 },
            { x: 1, y: 1, count: 2 }
          ]
        }
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...pairNumericNumeric,
        analysis: {
          ...pairNumericNumeric.analysis,
          cells: [{ x: 12, y: 0, count: 1 }]
        }
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...pairNumericNumeric,
        analysis: { ...pairNumericNumeric.analysis, pairCount: 11, sampleSize: 10 }
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...pairNumericNumeric,
        analysis: { ...pairNumericNumeric.analysis, sampled: "yes" }
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...pairCategoricalNumeric,
        analysis: { ...pairCategoricalNumeric.analysis, missingCount: 11, sampleSize: 10 }
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...pairCategoricalNumeric,
        analysis: {
          ...pairCategoricalNumeric.analysis,
          category: { ...pairCategoricalNumeric.analysis.category, columnId: "c:1" }
        }
      })
    ).toBe(false);
  });

  it("accepts data-health responses and rejects unbounded findings", () => {
    const finding = {
      id: "health-case-1",
      kind: "caseInconsistency",
      severity: "warning",
      columnId: "c:2",
      column: "city",
      message: 'Column "city" contains values that differ only by letter case.',
      count: 2,
      examples: ["USA", "usa"],
      suggestedStep: {
        id: "health-case-1",
        kind: "lowerText",
        params: { columns: [{ id: "c:2", name: "city" }] }
      }
    };
    const response = {
      kind: "dataHealth",
      revision: 0,
      viewRequestId: "view-health",
      findings: [finding],
      scannedRows: 10,
      sampled: false
    };
    expect(isOpenWranglerResponse(response)).toBe(true);
    expect(
      isOpenWranglerResponse({
        ...response,
        findings: [{ ...finding, examples: ["1", "2", "3", "4", "5", "6"] }]
      })
    ).toBe(false);
    expect(isOpenWranglerResponse({ ...response, findings: [{ ...finding, kind: "unknownCheck" }] })).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...response,
        findings: [{ ...finding, count: -1 }]
      })
    ).toBe(false);
  });

  it("requires explicit analytics capabilities", () => {
    const capabilities = {
      editable: true,
      lazy: true,
      cancel: false,
      exportCsv: true,
      exportParquet: true,
      notebookInsert: false
    };
    expect(supportsAnalyticsCapability(undefined, "pairAnalysis")).toBe(false);
    expect(supportsAnalyticsCapability(capabilities, "pairAnalysis")).toBe(false);
    expect(supportsAnalyticsCapability({ ...capabilities, pairAnalysis: false }, "pairAnalysis")).toBe(false);
    expect(supportsAnalyticsCapability({ ...capabilities, pairAnalysis: true }, "pairAnalysis")).toBe(true);
    expect(supportsAnalyticsCapability({ ...capabilities, dataHealth: true }, "dataHealth")).toBe(true);
  });
});

const schema: ColumnSchema[] = [
  { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
  { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true }
];

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: false,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 10, columns: 2 },
  filteredShape: { rows: 10, columns: 2 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema
};

describe("analytics webview helpers", () => {
  it("derives summary-only health findings without a table scan", () => {
    const summaries: ColumnSummary[] = [
      {
        columnId: "c:0",
        column: "city",
        type: "string",
        rawType: "String",
        totalCount: 10,
        nullCount: 0,
        nanCount: 0,
        distinctCount: 1,
        topValues: [{ value: "Milan", count: 10 }]
      },
      {
        columnId: "c:1",
        column: "sales",
        type: "float",
        rawType: "Float64",
        totalCount: 10,
        nullCount: 10,
        nanCount: 0,
        distinctCount: 0,
        topValues: []
      }
    ];
    const findings = summaryDerivedHealthFindings(summaries, new Map(schema.map((column) => [column.id, column])));
    expect(findings.map((finding) => finding.kind)).toEqual(["constantColumn", "nearAllNull"]);
    expect(findings[0].suggestedStep).toMatchObject({
      kind: "dropColumns",
      params: { columns: [{ id: "c:0", name: "city" }] }
    });
    const primaryKeySummary: ColumnSummary = {
      ...summaries[0],
      distinctCount: 10,
      topValues: [{ value: "1", count: 1 }]
    };
    expect(
      summaryDerivedHealthFindings([primaryKeySummary], new Map(schema.map((column) => [column.id, column])))
    ).toEqual([
      expect.objectContaining({
        kind: "candidatePrimaryKey",
        suggestedStep: expect.objectContaining({ kind: "dropDuplicates" })
      })
    ]);
  });

  it("builds direct cell action intents with bounded initial parameters", () => {
    const cell = { kind: "string" as const, raw: "Milan, IT", display: "Milan, IT", isNull: false, isNaN: false };
    const actions = directCellActions(metadata, schema[0], cell, new Set(["city", "sales"]));
    expect(actions.replace.intent).toEqual({
      action: "open",
      operationKind: "findReplace",
      initialParams: {
        column: { id: "c:0", name: "city" },
        find: "Milan, IT",
        replacement: "",
        regex: false
      }
    });
    expect(actions.splitColumn.intent).toEqual({
      action: "open",
      operationKind: "splitTextColumns",
      initialParams: {
        column: { id: "c:0", name: "city" },
        delimiter: ",",
        newColumns: ["city_part_1", "city_part_2"]
      }
    });
    expect(actions.useInByExample.intent).toEqual(
      expect.objectContaining({
        action: "open",
        operationKind: "byExample",
        initialParams: expect.objectContaining({
          sourceColumns: [{ id: "c:0", name: "city" }],
          newColumn: "city_example",
          examples: [
            { inputs: ["Milan, IT"], output: "" },
            { inputs: [""], output: "" }
          ]
        })
      })
    );
    const nonTextActions = directCellActions(
      metadata,
      schema[1],
      { kind: "number", raw: 12.5, display: "12.5", isNull: false, isNaN: false },
      new Set(["city", "sales"])
    );
    expect(nonTextActions.splitColumn.disabledReason).toMatch(/text columns/i);
    expect(nonTextActions.replace.intent).toEqual(
      expect.objectContaining({
        operationKind: "replaceMatches",
        initialParams: expect.objectContaining({
          columns: [{ id: "c:1", name: "sales" }],
          find: "12.5",
          matchCase: true,
          wholeCell: true
        })
      })
    );
    // Editable file sources in Viewing mode keep direct cell actions enabled so the UI can promote to Editing in one click.
    const switchableViewingActions = directCellActions(
      { ...metadata, mode: "viewing" },
      schema[0],
      cell,
      new Set(["city", "sales"])
    );
    expect(switchableViewingActions.replace.disabledReason).toBeUndefined();
    expect(switchableViewingActions.replace.intent).toEqual(
      expect.objectContaining({ action: "open", operationKind: "findReplace" })
    );

    // Permanently read-only sources explain why cleaning steps are unavailable.
    const readOnlyViewingActions = directCellActions(
      {
        ...metadata,
        mode: "viewing",
        source: { kind: "notebookOutput", label: "Saved snapshot" },
        capabilities: { ...metadata.capabilities, notebookInsert: false, supportedOperations: [] }
      },
      schema[0],
      cell,
      new Set(["city", "sales"])
    );
    expect(readOnlyViewingActions.replace.disabledReason).toMatch(/viewing only/i);
  });
});
