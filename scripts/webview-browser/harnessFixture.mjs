export function buildFixture(scenario) {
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
