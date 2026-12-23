import { describe, expect, it } from "vitest";
import type { SessionMetadata } from "../shared/protocol";
import {
  decodePersistedSession,
  persistedSessionState,
  persistenceKey,
  serializePersistedSession,
  SESSION_STORAGE_KEY
} from "../extension/sessionPersistence";
import { detectedImportOptionsFromSample } from "../extension/files/importDetection";
import { runtimeIdentityForDataBackend } from "../shared/runtimeIdentity";

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 4,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "/workspace/sample.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 2, columns: 2 },
  filteredShape: { rows: 1, columns: 2 },
  schema: [],
  filterModel: {
    filters: [],
    sort: [{ column: "value", direction: "desc", nulls: "last" }]
  },
  steps: [
    {
      id: "sort",
      kind: "sortRows",
      params: {
        rules: [
          {
            column: { id: "c:source:1", name: "value" },
            direction: "desc",
            nulls: "last"
          }
        ]
      }
    },
    {
      id: "rename",
      kind: "renameColumn",
      params: { column: { id: "c:source:0", name: "old" }, newName: "new" }
    },
    {
      id: "round",
      kind: "roundNumber",
      params: { column: { id: "c:source:1", name: "value" }, decimals: 2 }
    },
    {
      id: "group",
      kind: "groupBy",
      params: {
        keys: [{ id: "c:source:0", name: "new" }],
        aggregations: [
          {
            column: { id: "c:source:1", name: "value" },
            operation: "sum",
            alias: "total"
          }
        ]
      }
    },
    {
      id: "example",
      kind: "byExample",
      params: {
        sourceColumns: [
          { id: "c:source:0", name: "new" },
          { id: "c:step:group:0", name: "total" }
        ],
        newColumn: "combined",
        examples: [
          { inputs: ["a", 1], output: "a1" },
          { inputs: ["b", 2], output: "b2" }
        ],
        program: {
          kind: "concat",
          parts: [
            { kind: "column", column: { id: "c:source:0", name: "new" } },
            { kind: "column", column: { id: "c:step:group:0", name: "total" } }
          ]
        },
        warnings: [],
        candidateCount: 1
      }
    }
  ],
  draftStep: {
    id: "drop",
    kind: "dropColumns",
    params: { columns: [{ id: "c:step:example:0", name: "combined" }] }
  }
};

describe("session persistence", () => {
  it("keeps the legacy Base R key while separating all selected libraries", () => {
    const legacy = persistenceKey(metadata.source, "r");
    expect(persistenceKey(metadata.source, "r", "base")).toBe(legacy);
    expect(JSON.parse(legacy)).not.toHaveProperty("rLibrary");
    const keys = ["base", "dplyr", "data.table", "collapse"].map((library) =>
      persistenceKey(metadata.source, "r", library as NonNullable<SessionMetadata["rLibrary"]>)
    );
    expect(new Set(keys).size).toBe(4);
    const saved = serializePersistedSession(
      persistedSessionState(
        { ...metadata, backend: "r", rLibrary: "collapse" },
        { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
      )
    )!;
    expect(decodePersistedSession(saved)).toMatchObject({ backend: "r", rLibrary: "collapse" });
    const { rLibrary: _library, ...oldR } = saved;
    expect(decodePersistedSession(oldR)).toMatchObject({ backend: "r", rLibrary: "base" });
    expect(decodePersistedSession({ ...saved, backend: "polars" })).toBeUndefined();
    expect(decodePersistedSession({ ...saved, rLibrary: "r.collapse" })).toBeUndefined();
  });
  it("uses the canonical Open Wrangler storage key", () => {
    expect(SESSION_STORAGE_KEY).toBe("openWrangler.persistedSessions.v4");
  });

  it("uses source, backend, and import options as a stable storage key", () => {
    const source = {
      kind: "file" as const,
      label: "sample.csv",
      path: "/workspace/sample.csv",
      importOptions: { delimiter: ";", hasHeader: true }
    };
    expect(persistenceKey(source, "polars")).toBe(persistenceKey({ ...source }, "polars"));
    expect(persistenceKey(source, "polars")).not.toBe(persistenceKey(source, "duckdb"));
    expect(persistenceKey(source, "polars")).not.toBe(
      persistenceKey({ ...source, importOptions: { delimiter: ",", hasHeader: true } }, "polars")
    );
  });

  it("preserves normal reopen keys while separating explicit record intents", () => {
    const source = {
      kind: "file" as const,
      label: "sample.csv",
      path: "/workspace/sample.csv",
      importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const oldKey = persistenceKey(source, "polars");
    for (const ending of ["\n", "\r\n"]) {
      const importOptions = detectedImportOptionsFromSample(
        source.path,
        new TextEncoder().encode(["name;value", "one;1", "two;2"].join(ending))
      );
      expect(persistenceKey({ ...source, importOptions }, "polars")).toBe(oldKey);
    }
    const cr = { ...source, importOptions: { ...source.importOptions, lineEnding: "cr" as const } };
    const lf = { ...source, importOptions: { ...source.importOptions, lineEnding: "lf" as const } };
    expect(new Set([oldKey, persistenceKey(cr, "polars"), persistenceKey(lf, "polars")]).size).toBe(3);
    expect(persistenceKey(JSON.parse(JSON.stringify(cr)), "polars")).toBe(persistenceKey(cr, "polars"));
  });

  it("round-trips only replayable plan and viewing state", () => {
    const draftBaseFilterModel = {
      filters: [],
      sort: [{ column: "value", direction: "asc" as const, nulls: "first" as const }]
    };
    const persisted = persistedSessionState(
      metadata,
      {
        columnWidths: new Map([
          ["__proto__", 180],
          ["列😀", 240]
        ]),
        columnOrder: ["列😀", "__proto__"],
        pinnedColumnIds: ["列😀"],
        selectedColumnId: "列😀",
        viewport: { firstVisibleRow: 41, scrollLeft: 320.5 }
      },
      draftBaseFilterModel
    );
    const serialized = serializePersistedSession(persisted);
    expect(serialized).toBeDefined();
    expect(serialized?.view.columnWidths).toEqual([
      ["__proto__", 180],
      ["列😀", 240]
    ]);
    expect(decodePersistedSession(serialized)).toEqual(persisted);
    expect(persisted).not.toHaveProperty("sessionId");
    expect(persisted).not.toHaveProperty("stats");
    expect(Object.keys(persisted).sort()).toEqual(["backend", "cleaning", "view"]);
    expect(persisted.backend).toBe("polars");
    expect(persisted.cleaning.steps).toEqual(metadata.steps);
    expect(persisted.cleaning.draftBaseFilterModel).toEqual(draftBaseFilterModel);
    expect(persisted.view).toMatchObject({
      filterModel: metadata.filterModel,
      columnWidths: new Map([
        ["__proto__", 180],
        ["列😀", 240]
      ]),
      columnOrder: ["列😀", "__proto__"],
      pinnedColumnIds: ["列😀"],
      selectedColumnId: "列😀",
      viewport: { firstVisibleRow: 41, scrollLeft: 320.5 }
    });
    expect(
      decodePersistedSession({ ...serialized, runtimeIdentity: runtimeIdentityForDataBackend("polars") })
    ).toBeUndefined();
  });

  it("rejects persisted column orders and pins that exceed bounded unique column references", () => {
    const saved = serializePersistedSession(
      persistedSessionState(metadata, {
        columnWidths: new Map(),
        columnOrder: ["c:0"],
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      })
    )!;
    expect(decodePersistedSession(saved)?.view).toBeDefined();
    expect(
      decodePersistedSession({ ...saved, view: { ...saved.view, columnOrder: ["c:0", "c:0"] } })?.view
    ).toBeUndefined();
    expect(
      decodePersistedSession({ ...saved, view: { ...saved.view, pinnedColumnIds: ["c:0", "c:0"] } })?.view
    ).toBeUndefined();
    expect(decodePersistedSession({ ...saved, view: { ...saved.view, pinnedColumnIds: "c:0" } })?.view).toBeUndefined();
  });

  it("rejects PySpark state because the viewing-only backend is excluded from persisted sessions", () => {
    const state = {
      backend: "pyspark",
      cleaning: { steps: [] },
      view: {
        filterModel: { filters: [], sort: [] },
        columnWidths: [],
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      }
    };

    expect(decodePersistedSession(state)).toBeUndefined();
  });

  it("rejects persisted by-example text outside the strict UTF-8 envelope", () => {
    const step = {
      id: "bounded-example",
      kind: "byExample",
      params: {
        sourceColumns: [{ id: "c:source:0", name: "value" }],
        newColumn: "clean",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ],
        program: {
          kind: "case",
          style: "upper",
          input: { kind: "column", column: { id: "c:source:0", name: "value" } }
        }
      }
    };
    const state = { backend: "pandas", cleaning: { steps: [step] } };

    expect(decodePersistedSession(state)).toEqual(state);
    const { program: _program, ...paramsWithoutProgram } = step.params;
    expect(
      decodePersistedSession({
        ...state,
        cleaning: { steps: [{ ...step, params: paramsWithoutProgram }] }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        ...state,
        cleaning: {
          steps: [
            {
              ...step,
              params: {
                ...step.params,
                examples: [
                  { inputs: ["x".repeat(8193)], output: "X" },
                  { inputs: ["b"], output: "B" }
                ]
              }
            }
          ]
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        ...state,
        cleaning: {
          steps: [{ ...step, params: { ...step.params, warnings: ["\ud800"] } }]
        }
      })
    ).toBeUndefined();
  });

  it("decodes valid cleaning independently when the saved view is missing or malformed", () => {
    const cleaning = {
      steps: metadata.steps,
      draftStep: metadata.draftStep
    };
    const expected = { backend: "polars", cleaning };

    expect(decodePersistedSession({ backend: "polars", cleaning })).toEqual(expected);
    expect(decodePersistedSession({ backend: "polars", cleaning, view: {} })).toEqual(expected);
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: { ...cleaning, draftBaseFilterModel: { filters: "invalid", sort: [] } }
      })
    ).toEqual(expected);
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning,
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [["c:value", 79]],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toEqual(expected);
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning,
        view: {
          filterModel: {
            filters: [],
            sort: [
              { column: "value", direction: "asc", nulls: "last" },
              { column: "value", direction: "desc", nulls: "first" }
            ]
          },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toEqual(expected);
  });

  it.each(["committed", "draft"] as const)(
    "retains a historical %s infinity Filter Rows step when its old viewing format is discarded",
    (placement) => {
      const filter = {
        column: "value",
        type: "float",
        predicates: [],
        valueFilter: {
          kind: "values",
          selectedValues: ["inf", "-inf"],
          includeNulls: false,
          includeNaN: false
        }
      };
      const step = {
        id: "historical-filter",
        kind: "filterRows",
        params: {
          filterModel: {
            filters: [{ ...filter, column: { id: "c:source:0", name: "value" } }],
            sort: []
          }
        }
      };
      const cleaning = placement === "committed" ? { steps: [step] } : { steps: [], draftStep: step };

      const decoded = decodePersistedSession({
        backend: "pandas",
        cleaning,
        view: {
          filterModel: { filters: [filter], sort: [] },
          columnWidths: {},
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      });

      expect(decoded).toEqual({ backend: "pandas", cleaning });
      expect(decoded).not.toHaveProperty("view");
    }
  );

  it("rejects malformed and unknown saved operations", () => {
    expect(
      decodePersistedSession({
        backend: "pandas",
        cleaning: {
          steps: [
            {
              id: "legacy-sort",
              kind: "sortRows",
              params: { rules: [{ column: "value", direction: "desc", nulls: "last" }] }
            }
          ]
        },
        view: {
          filterModel: {
            filters: [],
            sort: [{ column: "value", direction: "desc", nulls: "last" }]
          },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: {
          steps: [
            {
              id: "legacy-group",
              kind: "groupBy",
              params: {
                keys: ["value"],
                aggregations: [{ column: "amount", operation: "sum", alias: "total" }]
              }
            }
          ]
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "pandas",
        cleaning: {
          steps: [
            {
              id: "legacy-example",
              kind: "byExample",
              params: {
                sourceColumns: ["value"],
                newColumn: "clean",
                examples: [
                  { inputs: { value: "a" }, output: "A" },
                  { inputs: { value: "b" }, output: "B" }
                ]
              }
            }
          ]
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: { steps: [{ id: "bad", kind: "notAnOperation", params: {} }] },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: { steps: [{ id: "bad", kind: "renameColumn", params: { columns: ["old"] } }] },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: { steps: [{ id: "legacy-value", kind: "oneHotEncode", params: { columns: ["value"] } }] },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: {
          steps: [],
          draftStep: { id: "legacy-draft", kind: "upperText", params: { column: "value" } }
        },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "polars",
        cleaning: { steps: [] },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        },
        unexpected: true
      })
    ).toBeUndefined();
    expect(
      decodePersistedSession({
        backend: "spark",
        cleaning: { steps: [] },
        view: {
          filterModel: { filters: [], sort: [] },
          columnWidths: [],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }
      })
    ).toBeUndefined();
  });

  it("distinguishes persisted DuckDB notebook keys by duckdbConnection", () => {
    const baseSource = {
      kind: "notebookVariable" as const,
      uri: "file:///workspace/analysis.ipynb",
      variableName: "rel",
      label: "rel"
    };
    const keyA = persistenceKey({ ...baseSource, duckdbConnection: { kind: "variable", name: "conn_a" } }, "duckdb");
    const keyB = persistenceKey({ ...baseSource, duckdbConnection: { kind: "variable", name: "conn_b" } }, "duckdb");
    const keyNone = persistenceKey(baseSource, "duckdb");
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyNone);
    expect(JSON.parse(keyNone)).not.toHaveProperty("duckdbConnection");
  });
});
