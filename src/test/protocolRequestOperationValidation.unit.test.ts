import { describe, expect, it } from "vitest";
import { operationCatalog } from "../shared/operationCatalog.generated";
import { columnTypes } from "../shared/protocol.generated";
import { MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES } from "../shared/protocolLimits.generated";
import { isOpenWranglerRequest, isRuntimeRequestEnvelope, isTransformStep } from "../shared/protocolValidation";
import {
  hasAtMostViewValueTextCodePoints,
  MAX_VIEW_VALUE_TEXT_CHARACTERS,
  truncateViewValueTextToCodePoints
} from "../shared/viewValueLimits";
import { otherReference, requests, validateTransportSchema, valueReference } from "./protocolValidation.fixtures";

describe("protocol-v5 operation request validation", () => {
  it("admits exactly one literal List column reference", () => {
    const column = { id: "c:list", name: " ^a.*$ 城市 " };
    for (const [params, expected] of [
      [{ column }, true],
      [{}, false],
      [{ column: "items" }, false],
      [{ column: { id: "", name: "items" } }, false],
      [{ column, newColumn: "other" }, false],
      [{ column: { ...column, position: 0 } }, false]
    ] as const) {
      const step = { id: "explode", kind: "explodeList", params };
      const request = {
        kind: "previewStep",
        sessionId: "s",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1,
        step
      };
      expect(isTransformStep(step)).toBe(expected);
      expect(isOpenWranglerRequest(request)).toBe(expected);
      expect(
        validateTransportSchema({ protocolVersion: 5, requestId: "explode", priority: "interactive", request })
      ).toBe(expected);
    }
  });

  it("admits bounded literal Struct field pairs without normalizing names", () => {
    const step = {
      id: "fields",
      kind: "extractStructFields",
      params: {
        column: valueReference,
        fields: [
          { field: " ^a.*$ ", newColumn: "城市" },
          { field: "*", newColumn: " literal.name " }
        ]
      }
    };
    expect(isTransformStep(step)).toBe(true);
    expect(
      isOpenWranglerRequest({
        kind: "previewStep",
        sessionId: "s",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1,
        step
      })
    ).toBe(true);
    const withFields = (fields: unknown) => ({ ...step, params: { ...step.params, fields } });
    const schemaAdmission = (step: unknown) =>
      validateTransportSchema({
        protocolVersion: 5,
        requestId: "fields",
        priority: "interactive",
        request: {
          kind: "previewStep",
          sessionId: "s",
          revision: 0,
          offset: 0,
          limit: 1,
          columnOffset: 0,
          columnLimit: 1,
          step
        }
      });
    expect(schemaAdmission(step)).toBe(true);
    expect(
      isTransformStep(
        withFields(Array.from({ length: 64 }, (_, index) => ({ field: `f${index}`, newColumn: `o${index}` })))
      )
    ).toBe(true);
    for (const fields of [
      [],
      Array.from({ length: 65 }, (_, index) => ({ field: `f${index}`, newColumn: `o${index}` })),
      [{ field: "a", newColumn: "a", extra: true }],
      [{ field: "a" }],
      [
        { field: "a", newColumn: "x" },
        { field: "a", newColumn: "y" }
      ],
      [
        { field: "a", newColumn: "x" },
        { field: "b", newColumn: "x" }
      ]
    ]) {
      expect(isTransformStep(withFields(fields))).toBe(false);
    }
    for (const name of ["", "a\r", "a\n", "a\u0000", "\ud800", "😀".repeat(256) + "x"]) {
      expect(isTransformStep(withFields([{ field: name, newColumn: "out" }]))).toBe(false);
      expect(isTransformStep(withFields([{ field: "in", newColumn: name }]))).toBe(false);
      expect(schemaAdmission(withFields([{ field: name, newColumn: "out" }]))).toBe(false);
    }
    expect(isTransformStep(withFields([{ field: "😀".repeat(256), newColumn: " " }]))).toBe(true);
    expect(schemaAdmission(withFields([{ field: "😀".repeat(256), newColumn: " " }]))).toBe(true);
    expect(isTransformStep({ ...step, params: { ...step.params, extra: true } })).toBe(false);
  });

  it("accepts fixed input date formats only for Datetime conversion", () => {
    const admission = (params: unknown) => {
      const step = { id: "cast", kind: "castColumn", params };
      const envelope = {
        protocolVersion: 5,
        requestId: "date-preview",
        priority: "interactive",
        request: {
          kind: "previewStep",
          sessionId: "session",
          revision: 0,
          offset: 0,
          limit: 1,
          columnOffset: 0,
          columnLimit: 1,
          step
        }
      };
      return [isRuntimeRequestEnvelope(envelope), validateTransportSchema(envelope)];
    };
    const params = { column: valueReference, dtype: "datetime" };
    expect(admission(params)).toEqual([true, true]);
    for (const inputFormat of ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"]) {
      expect(admission({ ...params, inputFormat })).toEqual([true, true]);
      expect(admission({ ...params, dtype: "date", inputFormat })).toEqual([false, false]);
      expect(admission({ ...params, dtype: "string", inputFormat })).toEqual([false, false]);
    }
    for (const inputFormat of ["", "%d/%m/%Y", "DD/MM/YYYY ", null, 1, [], {}]) {
      expect(admission({ ...params, inputFormat })).toEqual([false, false]);
    }
  });

  it("preserves explicit conditional results and rejects incompatible or omitted arms", () => {
    const params = {
      column: valueReference,
      columnType: "integer",
      predicate: { kind: "predicate", operator: "isNull" },
      newColumn: "label",
      resultType: "string",
      trueValue: "",
      falseValue: "  ",
      missingValue: null
    };
    const admission = (value: unknown) => {
      const step = { id: "conditional", kind: "conditionalColumn", params: value };
      const envelope = {
        protocolVersion: 5,
        requestId: "conditional-preview",
        priority: "interactive",
        request: {
          kind: "previewStep",
          sessionId: "session",
          revision: 0,
          offset: 0,
          limit: 1,
          columnOffset: 0,
          columnLimit: 1,
          step
        }
      };
      return [isRuntimeRequestEnvelope(envelope), validateTransportSchema(envelope)];
    };
    expect(admission(params)).toEqual([true, true]);
    expect(admission({ ...params, resultType: "boolean", trueValue: false, falseValue: true })).toEqual([true, true]);
    const exact = "😀".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS);
    expect(admission({ ...params, missingValue: exact })).toEqual([true, true]);
    expect(admission({ ...params, missingValue: exact + "x" })).toEqual([false, false]);
    for (const key of ["trueValue", "falseValue", "missingValue"] as const) {
      const omitted: Record<string, unknown> = { ...params };
      delete omitted[key];
      expect(admission(omitted)).toEqual([false, false]);
      for (const invalid of [false, 1, [], {}]) {
        expect(admission({ ...params, [key]: invalid })).toEqual([false, false]);
      }
      expect(
        admission({ ...params, resultType: "boolean", trueValue: true, falseValue: false, [key]: "false" })
      ).toEqual([false, false]);
    }
    for (const override of [
      { resultType: "integer" },
      { columnType: [] },
      { column: "value" },
      { newColumn: "" },
      { expression: "value > 1" },
      { predicate: { kind: "predicate", operator: "unknown" } }
    ]) {
      expect(admission({ ...params, ...override })).toEqual([false, false]);
    }
  });

  it("admits only the closed Mark Duplicates column-list and output contract", () => {
    const valid = { columns: [valueReference, otherReference], newColumn: "is_duplicate" };
    const admission = (params: unknown) => {
      const step = { id: "mark", kind: "markDuplicates", params };
      const request = {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 4,
        columnOffset: 0,
        columnLimit: 8,
        step
      };
      const envelope = { protocolVersion: 5, requestId: "mark-preview", priority: "interactive", request };
      return [
        isTransformStep(step),
        isOpenWranglerRequest(request),
        isRuntimeRequestEnvelope(envelope),
        validateTransportSchema(envelope)
      ];
    };
    expect(admission(valid)).toEqual([true, true, true, true]);
    expect(admission({ ...valid, columns: [{ id: "empty-name", name: "" }] })).toEqual([true, true, true, true]);
    for (const params of [
      null,
      [],
      {},
      { columns: valid.columns },
      { newColumn: "is_duplicate" },
      { ...valid, columns: [] },
      { ...valid, columns: null },
      { ...valid, columns: [valueReference, valueReference] },
      { ...valid, columns: ["value"] },
      { ...valid, columns: [{ id: "", name: "value" }] },
      { ...valid, columns: [{ ...valueReference, position: 0 }] },
      { ...valid, newColumn: "" },
      { ...valid, newColumn: null },
      { ...valid, keep: "first" },
      { ...valid, mode: "all" },
      { ...valid, filterModel: { filters: [], sort: [] } }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([false, false, false, false]);
    }
    // JSON Schema checks duplicate objects; the decoder also rejects repeated identities with different names.
    expect(admission({ ...valid, columns: [valueReference, { ...valueReference, name: "other" }] })).toEqual([
      false,
      false,
      false,
      true
    ]);
  });

  it("admits only the closed Dense Rank reference, direction and output contract", () => {
    const valid = { column: valueReference, direction: "asc", newColumn: "rank" };
    const admission = (params: unknown) => {
      const step = { id: "rank", kind: "denseRank", params };
      const request = {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 4,
        columnOffset: 0,
        columnLimit: 8,
        step
      };
      const envelope = { protocolVersion: 5, requestId: "rank-preview", priority: "interactive", request };
      return [
        isTransformStep(step),
        isOpenWranglerRequest(request),
        isRuntimeRequestEnvelope(envelope),
        validateTransportSchema(envelope)
      ];
    };
    for (const direction of ["asc", "desc"]) {
      expect(admission({ ...valid, direction })).toEqual([true, true, true, true]);
      expect(admission({ ...valid, direction, column: { id: "column:2", name: "" } })).toEqual([
        true,
        true,
        true,
        true
      ]);
    }
    for (const params of [
      null,
      [],
      {},
      { direction: "asc", newColumn: "rank" },
      { column: valueReference, newColumn: "rank" },
      { column: valueReference, direction: "asc" },
      { ...valid, direction: "ascending" },
      { ...valid, direction: "ASC" },
      { ...valid, direction: true },
      { ...valid, newColumn: "" },
      { ...valid, newColumn: null },
      { ...valid, column: "value" },
      { ...valid, column: { id: "", name: "value" } },
      { ...valid, column: { ...valueReference, position: 0 } },
      { ...valid, partitionBy: [] },
      { ...valid, filterModel: { filters: [], sort: [] } }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([false, false, false, false]);
    }
  });

  it("admits only the closed Window Function reference, ordering, bounds, and output contract", () => {
    const valid = {
      function: "rolling_mean",
      partitionBy: [valueReference],
      orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
      column: valueReference,
      window: 3,
      newColumn: "rolling"
    };
    const admission = (params: unknown) => {
      const step = { id: "window", kind: "windowFunction", params };
      const request = {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 4,
        columnOffset: 0,
        columnLimit: 8,
        step
      };
      const envelope = { protocolVersion: 5, requestId: "window-preview", priority: "interactive", request };
      return [
        isTransformStep(step),
        isOpenWranglerRequest(request),
        isRuntimeRequestEnvelope(envelope),
        validateTransportSchema(envelope)
      ];
    };
    expect(admission(valid)).toEqual([true, true, true, true]);
    const eightColumns = Array.from({ length: 8 }, (_, index) => ({ id: `column:${index}`, name: `c${index}` }));
    for (const params of [
      { function: "row_number", partitionBy: [], orderBy: [], newColumn: "rn" },
      {
        function: "rank",
        partitionBy: [],
        orderBy: [{ column: valueReference, direction: "desc", nulls: "first" }],
        newColumn: "rk"
      },
      { function: "dense_rank", partitionBy: [valueReference], orderBy: [], newColumn: "dr" },
      { function: "lag", partitionBy: [], orderBy: [], column: valueReference, offset: 1, newColumn: "prev" },
      {
        function: "lead",
        partitionBy: [],
        orderBy: [],
        column: valueReference,
        offset: 1_000_000,
        newColumn: "next"
      },
      { function: "cumsum", partitionBy: [], orderBy: [], column: valueReference, newColumn: "total" },
      {
        function: "rolling_sum",
        partitionBy: [],
        orderBy: [],
        column: valueReference,
        window: 1_000_000,
        newColumn: "sum"
      },
      {
        function: "percent_of_group",
        partitionBy: eightColumns,
        orderBy: eightColumns.map((column) => ({ column, direction: "asc", nulls: "last" })),
        column: valueReference,
        newColumn: "share"
      }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([true, true, true, true]);
    }
    for (const params of [
      null,
      [],
      {},
      { ...valid, function: "median" },
      { function: "lag", partitionBy: [], orderBy: [], newColumn: "x" },
      { function: "row_number", partitionBy: [], orderBy: [], column: valueReference, newColumn: "x" },
      { ...valid, offset: 1 },
      { ...valid, window: 0 },
      { ...valid, window: 1_000_001 },
      { ...valid, window: 1.5 },
      { ...valid, window: true },
      { function: "rolling_mean", partitionBy: [], orderBy: [], column: valueReference, newColumn: "x" },
      { function: "lag", partitionBy: [], orderBy: [], column: valueReference, offset: 0, newColumn: "x" },
      { function: "lag", partitionBy: [], orderBy: [], column: valueReference, offset: 1_000_001, newColumn: "x" },
      { function: "lag", partitionBy: [], orderBy: [], column: valueReference, window: 2, newColumn: "x" },
      { ...valid, partitionBy: [...eightColumns, { id: "column:8", name: "c8" }] },
      {
        ...valid,
        orderBy: [...eightColumns, { id: "column:8", name: "c8" }].map((column) => ({
          column,
          direction: "asc",
          nulls: "last"
        }))
      },
      { ...valid, newColumn: "" },
      { ...valid, newColumn: null },
      { ...valid, extra: true }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([false, false, false, false]);
    }
    // JSON Schema checks duplicate objects; the decoder also rejects repeated identities with different names.
    for (const params of [
      {
        ...valid,
        partitionBy: [valueReference, { ...valueReference, name: "renamed" }]
      },
      {
        ...valid,
        orderBy: [
          { column: otherReference, direction: "asc", nulls: "last" },
          { column: { ...otherReference, name: "renamed" }, direction: "desc", nulls: "first" }
        ]
      }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([false, false, false, true]);
    }
  });

  it("accepts bounded canonical Formula integers without changing legacy numeric values", () => {
    const step = (value: unknown) => ({
      id: "literal",
      kind: "formula",
      params: { leftColumn: valueReference, operator: "add", newColumn: "result", value }
    });
    const envelope = (value: unknown) => ({
      protocolVersion: 5,
      requestId: "formula-literal",
      priority: "interactive",
      request: {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1,
        step: step(value)
      }
    });
    for (const value of ["0", "9007199254740993", "-9007199254740993", `1${"0".repeat(308)}`, 2 ** 60, 2.5, 1e30]) {
      expect(isTransformStep(step(value)), String(value)).toBe(true);
      expect(validateTransportSchema(envelope(value)), String(value)).toBe(true);
    }
    for (const value of [
      "",
      "-0",
      "+1",
      "01",
      "1.0",
      "1e3",
      "0x10",
      " 1",
      "1 ",
      "1\n",
      "1\r\n",
      "١",
      "NaN",
      "Infinity",
      "-Infinity",
      `1${"0".repeat(309)}`,
      true,
      null,
      {},
      []
    ]) {
      expect(isTransformStep(step(value)), String(value)).toBe(false);
      expect(validateTransportSchema(envelope(value)), String(value)).toBe(false);
    }
    // Shape alone cannot express the prior finite-Number ceiling for integer text.
    for (const value of ["9".repeat(309), Infinity, -Infinity, NaN]) {
      expect(isTransformStep(step(value)), String(value)).toBe(false);
    }
  });

  it("validates bounded ordered Formula term chains without mixing legacy fields", () => {
    const terms = [
      { operator: "subtract", value: 4 },
      { operator: "multiply", rightColumn: otherReference },
      { operator: "add", value: "9007199254740993" }
    ];
    const step = (params: unknown) => ({
      id: "chain",
      kind: "formula",
      params
    });
    const envelope = (params: unknown) => ({
      protocolVersion: 5,
      requestId: "formula-chain",
      priority: "interactive",
      request: {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1,
        step: step(params)
      }
    });
    const base = { leftColumn: valueReference, newColumn: "result" };
    const admission = (params: unknown) => [isTransformStep(step(params)), validateTransportSchema(envelope(params))];

    expect(admission({ ...base, terms })).toEqual([true, true]);
    expect(
      admission({ ...base, terms: Array.from({ length: 8 }, (_, index) => ({ operator: "add", value: index })) })
    ).toEqual([true, true]);
    expect(admission({ ...base, operator: "divide", terms: [{ operator: "add", value: 1 }] })).toEqual([false, false]);
    for (const params of [
      { ...base, terms: [] },
      { ...base, terms: Array.from({ length: 9 }, () => ({ operator: "add", value: 1 })) },
      { ...base, terms: [{ value: 1 }] },
      { ...base, terms: [{ operator: "log", value: 1 }] },
      { ...base, terms: [{ operator: "add" }] },
      { ...base, terms: [{ operator: "add", value: 1, rightColumn: otherReference }] },
      { ...base, terms: [{ operator: "add", value: 1, extra: true }] },
      { ...base, terms: [{ operator: "add", value: "01" }] },
      { ...base, terms: [{ operator: "add", rightColumn: { id: "", name: "other" } }] },
      { ...base, operator: "add", value: 2, terms: [{ operator: "add", value: 1 }] },
      { ...base, rightColumn: otherReference, terms: [{ operator: "add", value: 1 }] },
      { ...base, value: 2, terms: [{ operator: "add", value: 1 }] }
    ]) {
      expect(admission(params), JSON.stringify(params)).toEqual([false, false]);
    }
  });

  it("enforces the schema-owned Python Custom Code UTF-8 byte limit", () => {
    const preview = requests.find((candidate) => candidate.kind === "previewStep");
    expect(preview?.kind).toBe("previewStep");
    if (preview?.kind !== "previewStep") return;
    const envelope = (code: string) => ({
      protocolVersion: 5,
      requestId: "custom-code-byte-limit",
      priority: "interactive",
      request: {
        ...preview,
        step: { id: "custom-code", kind: "customCode", params: { code } }
      }
    });
    const exactAscii = "x".repeat(MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES);
    const exactMultibyte = "é".repeat(MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES / 2);
    const oneByteOverMultibyte = `${exactMultibyte}x`;

    for (const code of [exactAscii, exactMultibyte]) {
      expect(validateTransportSchema(envelope(code))).toBe(true);
      expect(isRuntimeRequestEnvelope(envelope(code))).toBe(true);
    }
    for (const code of [`${exactAscii}x`, oneByteOverMultibyte, "result = df\uD800", "result = df\uDFFF"]) {
      expect(validateTransportSchema(envelope(code))).toBe(false);
      expect(isRuntimeRequestEnvelope(envelope(code))).toBe(false);
    }
  });

  it("admits one read-only SQL query and rejects write statements at the transport boundary", () => {
    const preview = requests.find((candidate) => candidate.kind === "previewStep");
    expect(preview?.kind).toBe("previewStep");
    if (preview?.kind !== "previewStep") return;
    const envelope = (query: unknown) => ({
      protocolVersion: 5,
      requestId: "sql-query",
      priority: "interactive",
      request: {
        ...preview,
        step: { id: "sql-query", kind: "sqlQuery", params: { query } }
      }
    });
    for (const query of [
      "SELECT city, sales FROM df ORDER BY sales DESC",
      "WITH totals AS (SELECT city, sum(sales) AS total FROM df GROUP BY city) SELECT * FROM totals;",
      "-- PRAGMA in a comment\nSELECT 'DELETE FROM df' AS note FROM df"
    ]) {
      expect(validateTransportSchema(envelope(query))).toBe(true);
      expect(isRuntimeRequestEnvelope(envelope(query))).toBe(true);
    }
    for (const query of [
      "PRAGMA show_tables",
      "COPY df TO 'result.csv'",
      "DELETE FROM df",
      "SELECT 1; SELECT 2",
      "SELECT 'unterminated"
    ]) {
      expect(isRuntimeRequestEnvelope(envelope(query))).toBe(false);
    }
    for (const query of ["", "x".repeat(65_537), "é".repeat(40_000), 42]) {
      expect(validateTransportSchema(envelope(query))).toBe(false);
      expect(isRuntimeRequestEnvelope(envelope(query))).toBe(false);
    }
  });

  it("accepts every generated column type at viewing and transform filter boundaries", () => {
    const getPage = requests.find((candidate) => candidate.kind === "getPage");
    expect(getPage?.kind).toBe("getPage");
    if (getPage?.kind !== "getPage") return;

    const viewingRequest = (type: unknown) => ({
      ...getPage,
      filterModel: { filters: [{ column: "value", type, predicates: [] }], sort: [] }
    });
    const transformStep = (type: unknown) => ({
      id: "generated-column-type",
      kind: "filterRows",
      params: {
        filterModel: { filters: [{ column: valueReference, type, predicates: [] }], sort: [] }
      }
    });

    for (const type of columnTypes) {
      expect(isOpenWranglerRequest(viewingRequest(type)), type).toBe(true);
      expect(isTransformStep(transformStep(type)), type).toBe(true);
    }

    const unknownMember = "__unknown_protocol_value__";
    expect(isOpenWranglerRequest(viewingRequest(unknownMember))).toBe(false);
    expect(isTransformStep(transformStep(unknownMember))).toBe(false);
  });

  it("makes the canonical schema reject terminal CR/LF in public regex fields", () => {
    const preview = requests.find((candidate) => candidate.kind === "previewStep");
    expect(preview?.kind).toBe("previewStep");
    if (preview?.kind !== "previewStep") return;
    const step = {
      id: "regex-schema-single-line",
      kind: "extractRegexGroup",
      params: { column: valueReference, pattern: "([A-Za-z]+)", group: 1, newColumn: "word" }
    };
    const envelope = (candidateStep: typeof step) => ({
      protocolVersion: 5,
      requestId: "regex-schema-single-line",
      priority: "interactive",
      request: { ...preview, step: candidateStep }
    });
    expect(validateTransportSchema(envelope(step))).toBe(true);
    for (const pattern of ["([A-Za-z]+)\n", "([A-Za-z]+)\r\n"]) {
      expect(validateTransportSchema(envelope({ ...step, params: { ...step.params, pattern } }))).toBe(false);
    }
    for (const newColumn of ["word\n", "word\r\n"]) {
      expect(validateTransportSchema(envelope({ ...step, params: { ...step.params, newColumn } }))).toBe(false);
    }
  });

  it("accepts only unique, non-empty stable IDs in summary projections", () => {
    const request = requests.find((candidate) => candidate.kind === "getSummary");
    expect(request?.kind).toBe("getSummary");
    if (request?.kind !== "getSummary") return;

    expect(isOpenWranglerRequest({ ...request, columnIds: ["column:0", "column:1"] })).toBe(true);
    expect(isOpenWranglerRequest({ ...request, columnIds: [] })).toBe(false);
    expect(isOpenWranglerRequest({ ...request, columnIds: ["column:0", "column:0"] })).toBe(false);
    expect(isOpenWranglerRequest({ ...request, columnIds: [""] })).toBe(false);
    expect(isOpenWranglerRequest({ ...request, columns: ["value"] })).toBe(false);
  });

  it.each(["getPage", "getSummary", "getDatasetStats", "getColumnValues"] as const)(
    "rejects duplicate viewing sort columns in %s requests",
    (kind) => {
      const request = requests.find((candidate) => candidate.kind === kind);
      expect(request?.kind).toBe(kind);
      if (!request || !("filterModel" in request)) return;

      expect(
        isOpenWranglerRequest({
          ...request,
          filterModel: {
            filters: [],
            sort: [
              { column: "value", direction: "asc", nulls: "last" },
              { column: "value", direction: "desc", nulls: "first" }
            ]
          }
        })
      ).toBe(false);
    }
  );

  it("validates aggregate, same-row, directional, and typed fill-missing replacements", () => {
    const fillStep = (replacement: unknown) => ({
      id: "fill-value",
      kind: "fillMissingValues",
      params: { column: valueReference, replacement }
    });
    const previewEnvelope = (replacement: unknown) => ({
      protocolVersion: 5,
      requestId: "preview-fill",
      priority: "interactive",
      request: {
        kind: "previewStep",
        sessionId: "session-1",
        revision: 0,
        step: fillStep(replacement),
        offset: 0,
        limit: 200,
        columnOffset: 0,
        columnLimit: 64
      }
    });
    const validReplacements = [
      { kind: "median" },
      { kind: "mean" },
      { kind: "mostFrequent" },
      {
        kind: "fallbackColumns",
        columns: [otherReference, { id: "column:2", name: "third" }]
      },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [
          { column: otherReference, direction: "asc", nulls: "last" },
          { column: { id: "column:2", name: "third" }, direction: "desc", nulls: "first" }
        ],
        maxGap: 1_000_000
      },
      {
        kind: "directional",
        direction: "backward",
        orderBy: [{ column: otherReference, direction: "desc", nulls: "first" }]
      },
      { kind: "groupedStatistic", statistic: "median", keys: [otherReference] },
      {
        kind: "groupedStatistic",
        statistic: "mean",
        keys: [otherReference, { id: "column:2", name: "third" }]
      },
      { kind: "groupedStatistic", statistic: "mostFrequent", keys: [otherReference] },
      { kind: "linearInterpolation", coordinate: otherReference },
      { kind: "linearInterpolation", coordinate: otherReference, maxGap: 1_000_000 },
      { kind: "string", value: "" },
      { kind: "integer", value: "99999999999999999999999999999999999999" },
      { kind: "float", value: "-1.25e+3" },
      { kind: "decimal", value: "0.00000000000000000000000000000000000001" },
      { kind: "boolean", value: true },
      { kind: "date", value: "2024-02-29" },
      { kind: "datetime", value: "2026-08-05T18:20:00+02:00" }
    ];

    for (const replacement of validReplacements) {
      expect(isTransformStep(fillStep(replacement)), replacement.kind).toBe(true);
      expect(validateTransportSchema(previewEnvelope(replacement)), replacement.kind).toBe(true);
    }

    for (const replacement of [
      { kind: "median", value: 1 },
      { kind: "mean", value: 1 },
      { kind: "mostFrequent", value: "x" },
      { kind: "integer", value: "01" },
      { kind: "integer", value: "100000000000000000000000000000000000000" },
      { kind: "float", value: "NaN" },
      { kind: "decimal", value: "999999999999999999999999999999999999999" },
      { kind: "boolean", value: "true" },
      { kind: "date", value: "2023-02-29" },
      { kind: "datetime", value: "2026-08-05T25:00" },
      { kind: "future", value: "x" },
      { kind: "string", value: "x", extra: true },
      { kind: "fallbackColumns", columns: [] },
      { kind: "fallbackColumns", columns: ["other"] },
      { kind: "fallbackColumns", columns: [otherReference], extra: true },
      { kind: "directional", direction: "sideways", orderBy: [] },
      { kind: "directional", direction: "forward", orderBy: [] },
      { kind: "directional", direction: "forward", orderBy: [otherReference] },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
        maxGap: 0
      },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
        maxGap: 1.5
      },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
        maxGap: 1_000_001
      },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
        extra: true
      },
      { kind: "groupedStatistic", statistic: "median", keys: [] },
      { kind: "groupedStatistic", statistic: "sum", keys: [otherReference] },
      { kind: "groupedStatistic", statistic: "mean", keys: ["other"] },
      { kind: "groupedStatistic", statistic: "mostFrequent", keys: [otherReference], extra: true },
      { kind: "linearInterpolation" },
      { kind: "linearInterpolation", coordinate: "other" },
      { kind: "linearInterpolation", coordinate: otherReference, maxGap: 0 },
      { kind: "linearInterpolation", coordinate: otherReference, maxGap: 1.5 },
      { kind: "linearInterpolation", coordinate: otherReference, maxGap: 1_000_001 },
      { kind: "linearInterpolation", coordinate: otherReference, extra: true }
    ]) {
      expect(isTransformStep(fillStep(replacement)), JSON.stringify(replacement)).toBe(false);
    }

    const duplicateFallback = { kind: "fallbackColumns", columns: [otherReference, otherReference] };
    expect(isTransformStep(fillStep(duplicateFallback))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(duplicateFallback))).toBe(false);

    expect(
      isTransformStep(
        fillStep({
          kind: "fallbackColumns",
          columns: [otherReference, { id: otherReference.id, name: "renamed-other" }]
        })
      )
    ).toBe(false);
    expect(isTransformStep(fillStep({ kind: "fallbackColumns", columns: [valueReference] }))).toBe(false);

    const duplicateGroupKeys = { kind: "groupedStatistic", statistic: "mean", keys: [otherReference, otherReference] };
    expect(isTransformStep(fillStep(duplicateGroupKeys))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(duplicateGroupKeys))).toBe(false);
    const targetGroupKey = { kind: "groupedStatistic", statistic: "median", keys: [valueReference] };
    expect(isTransformStep(fillStep(targetGroupKey))).toBe(false);
    expect(isRuntimeRequestEnvelope(previewEnvelope(targetGroupKey))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(targetGroupKey))).toBe(true);

    const targetInterpolationCoordinate = { kind: "linearInterpolation", coordinate: valueReference };
    expect(isTransformStep(fillStep(targetInterpolationCoordinate))).toBe(false);
    expect(isRuntimeRequestEnvelope(previewEnvelope(targetInterpolationCoordinate))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(targetInterpolationCoordinate))).toBe(true);

    const repeatedOrderColumn = {
      kind: "directional",
      direction: "forward",
      orderBy: [
        { column: otherReference, direction: "asc", nulls: "last" },
        { column: otherReference, direction: "desc", nulls: "first" }
      ]
    };
    expect(isTransformStep(fillStep(repeatedOrderColumn))).toBe(false);
    expect(isRuntimeRequestEnvelope(previewEnvelope(repeatedOrderColumn))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(repeatedOrderColumn))).toBe(true);
    const targetOrderColumn = {
      kind: "directional",
      direction: "backward",
      orderBy: [{ column: valueReference, direction: "asc", nulls: "last" }]
    };
    expect(isTransformStep(fillStep(targetOrderColumn))).toBe(false);
    expect(isRuntimeRequestEnvelope(previewEnvelope(targetOrderColumn))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(targetOrderColumn))).toBe(true);

    const tooManyFallbacks = {
      kind: "fallbackColumns",
      columns: Array.from({ length: 65 }, (_, index) => ({ id: `column:${index + 1}`, name: `fallback_${index}` }))
    };
    expect(isTransformStep(fillStep(tooManyFallbacks))).toBe(false);
    expect(validateTransportSchema(previewEnvelope(tooManyFallbacks))).toBe(false);

    for (const replacement of [null, [], { kind: "string" }]) {
      expect(isTransformStep(fillStep(replacement))).toBe(false);
      expect(validateTransportSchema(previewEnvelope(replacement))).toBe(false);
    }
  });

  it("bounds viewing and transform scalar text by Unicode code points across TypeScript and JSON Schema", () => {
    const request = requests.find((candidate) => candidate.kind === "getPage");
    expect(request?.kind).toBe("getPage");
    if (request?.kind !== "getPage") return;

    const filterModel = (value: string, secondValue: string, selectedValue: string) => ({
      filters: [
        {
          column: "value",
          type: "decimal" as const,
          valueFilter: {
            kind: "values" as const,
            selectedValues: [selectedValue],
            includeNulls: false,
            includeNaN: false
          },
          predicates: [{ kind: "predicate" as const, operator: "between" as const, value, secondValue }]
        }
      ],
      sort: []
    });

    const transformStep = (value: string, secondValue: string, selectedValue: string) => ({
      id: "filter-bounded",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: valueReference,
              type: "decimal",
              valueFilter: {
                kind: "values",
                selectedValues: [selectedValue],
                includeNulls: false,
                includeNaN: false
              },
              predicates: [{ kind: "predicate", operator: "between", value, secondValue }]
            }
          ],
          sort: []
        }
      }
    });
    const transportEnvelope = (requestValue: unknown) => ({
      protocolVersion: 5,
      requestId: "bounded-filter",
      priority: "interactive",
      request: requestValue
    });
    const previewRequest = (value: string, secondValue: string, selectedValue: string) => ({
      kind: "previewStep",
      sessionId: "session-1",
      revision: 0,
      step: transformStep(value, secondValue, selectedValue),
      offset: 0,
      limit: 200,
      columnOffset: 0,
      columnLimit: 64
    });
    const cases = [
      {
        label: "BMP",
        atLimit: `1e${"9".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS - 2)}`,
        overLimit: `1e${"9".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS - 1)}`
      },
      {
        label: "non-BMP",
        atLimit: "😀".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS),
        overLimit: "😀".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)
      }
    ];

    for (const { label, atLimit, overLimit } of cases) {
      const validModel = filterModel(atLimit, atLimit, atLimit);
      expect(isOpenWranglerRequest({ ...request, filterModel: validModel }), label).toBe(true);
      expect(validateTransportSchema(transportEnvelope({ ...request, filterModel: validModel })), label).toBe(true);
      expect(isOpenWranglerRequest({ ...request, filterModel: filterModel(overLimit, atLimit, atLimit) }), label).toBe(
        false
      );
      expect(
        validateTransportSchema(
          transportEnvelope({ ...request, filterModel: filterModel(overLimit, atLimit, atLimit) })
        ),
        label
      ).toBe(false);
      expect(isOpenWranglerRequest({ ...request, filterModel: filterModel(atLimit, overLimit, atLimit) }), label).toBe(
        false
      );
      expect(
        validateTransportSchema(
          transportEnvelope({ ...request, filterModel: filterModel(atLimit, overLimit, atLimit) })
        ),
        label
      ).toBe(false);
      expect(isOpenWranglerRequest({ ...request, filterModel: filterModel(atLimit, atLimit, overLimit) }), label).toBe(
        false
      );
      expect(
        validateTransportSchema(
          transportEnvelope({ ...request, filterModel: filterModel(atLimit, atLimit, overLimit) })
        ),
        label
      ).toBe(false);

      const validStep = transformStep(atLimit, atLimit, atLimit);
      expect(isTransformStep(validStep), label).toBe(true);
      expect(validateTransportSchema(transportEnvelope(previewRequest(atLimit, atLimit, atLimit))), label).toBe(true);
      for (const invalidValues of [
        [overLimit, atLimit, atLimit],
        [atLimit, overLimit, atLimit],
        [atLimit, atLimit, overLimit]
      ] as const) {
        expect(isTransformStep(transformStep(...invalidValues)), label).toBe(false);
        expect(validateTransportSchema(transportEnvelope(previewRequest(...invalidValues))), label).toBe(false);
      }
    }
  });

  it("counts and truncates view-value limits without splitting Unicode code points", () => {
    const astralAtLimit = "😀".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS);
    const astralOverLimit = `${astralAtLimit}😀`;
    const bmpAtLimit = "x".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS);
    const bmpOverLimit = `${bmpAtLimit}x`;

    expect(hasAtMostViewValueTextCodePoints(bmpAtLimit)).toBe(true);
    expect(hasAtMostViewValueTextCodePoints(bmpOverLimit)).toBe(false);
    expect(hasAtMostViewValueTextCodePoints(astralAtLimit)).toBe(true);
    expect(hasAtMostViewValueTextCodePoints(astralOverLimit)).toBe(false);
    expect(truncateViewValueTextToCodePoints(bmpOverLimit)).toBe(bmpAtLimit);
    expect(truncateViewValueTextToCodePoints(astralOverLimit)).toBe(astralAtLimit);
  });

  it("accepts exact import options with one-code-point Unicode delimiters and explicit Excel selectors", () => {
    const requestWithOptions = (importOptions: unknown, fileName = "fixture.csv"): unknown => ({
      kind: "openSession",
      source: {
        kind: "file",
        label: fileName,
        path: `/tmp/${fileName}`,
        importOptions
      },
      pageSize: 200,
      columnOffset: 0,
      columnLimit: 16
    });

    expect(
      isOpenWranglerRequest(
        requestWithOptions({
          delimiter: "💠",
          encoding: " utf-8 ",
          quoteChar: "“",
          hasHeader: true
        })
      )
    ).toBe(true);
    expect(isOpenWranglerRequest(requestWithOptions({}))).toBe(true);
    for (const [sheetName, expected] of [
      [" résumé ", true],
      [" ", true],
      [" \n ", true],
      ["\uFEFF", true],
      ["", false],
      [1, false]
    ] as const) {
      const request = requestWithOptions({ sheetName }, "fixture.xlsx");
      expect(
        [
          isOpenWranglerRequest(request),
          validateTransportSchema({ protocolVersion: 5, requestId: "sheet", priority: "interactive", request })
        ],
        JSON.stringify(sheetName)
      ).toEqual([expected, expected]);
    }
    expect(isOpenWranglerRequest(requestWithOptions({ sheetIndex: 0 }, "fixture.xls"))).toBe(true);
  });

  it("admits line-ending intent only as a delimited file option in both validators", () => {
    const admission = (source: Record<string, unknown>) => {
      const request = {
        kind: "openSession",
        source,
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16,
        ...(source.kind === "rInteractiveVariable" ? { backend: "r" } : {})
      };
      const envelope = { protocolVersion: 5, requestId: "line-ending", priority: "interactive", request };
      return [isOpenWranglerRequest(request), isRuntimeRequestEnvelope(envelope), validateTransportSchema(envelope)];
    };
    const source = { kind: "file", label: "records.csv", path: "/tmp/records.csv" };
    expect(admission(source)).toEqual([true, true, true]);
    for (const lineEnding of ["lf", "cr"]) {
      for (const suffix of ["csv", "tsv"]) {
        expect(admission({ ...source, path: `/tmp/records.${suffix}`, importOptions: { lineEnding } })).toEqual([
          true,
          true,
          true
        ]);
      }
    }
    for (const lineEnding of [null, "", "CR", "crlf", "\r", 1, {}, ["cr"]]) {
      expect(admission({ ...source, importOptions: { lineEnding } }), JSON.stringify(lineEnding)).toEqual([
        false,
        false,
        false
      ]);
    }
    for (const suffix of ["xlsx", "xls", "parquet", "jsonl", "ndjson"]) {
      expect(admission({ ...source, path: `/tmp/records.${suffix}`, importOptions: { lineEnding: "cr" } })).toEqual([
        false,
        false,
        false
      ]);
    }
    for (const nonfile of [
      { kind: "notebookVariable", label: "frame.csv", variableName: "frame" },
      { kind: "notebookOutput", label: "frame.csv" },
      { kind: "documentVariable", label: "frame.csv", uri: "file:///tmp/source.R", variableName: "frame" },
      { kind: "rInteractiveVariable", label: "frame.csv", variableName: "frame" }
    ]) {
      expect(admission(nonfile)).toEqual([true, true, true]);
      expect(admission({ ...nonfile, importOptions: { lineEnding: "cr" } })).toEqual([false, false, false]);
    }
    for (const selector of [{ sheetName: "Sheet1" }, { sheetIndex: 0 }]) {
      expect(admission({ ...source, importOptions: { ...selector, lineEnding: "cr" } })).toEqual([false, false, false]);
    }
  });

  it.each([
    [
      "a literal fragment marker in a raw path",
      {
        kind: "file",
        label: "fallback.parquet",
        path: "/tmp/data#1.csv",
        uri: "file:///tmp/fallback.xlsx?download=1",
        importOptions: { delimiter: ";" }
      }
    ],
    [
      "a literal query marker in a raw path",
      {
        kind: "file",
        label: "fallback.csv",
        path: "/tmp/data?1.xlsx",
        uri: "file:///tmp/fallback.csv?download=1",
        importOptions: { sheetIndex: 0 }
      }
    ],
    [
      "a literal fragment marker in a raw label",
      { kind: "file", label: "data#1.csv", importOptions: { encoding: "utf-8" } }
    ],
    [
      "a literal query marker in a raw label",
      { kind: "file", label: "data?1.xlsx", importOptions: { sheetName: "Sheet1" } }
    ],
    [
      "a query and fragment after a delimited URI path",
      {
        kind: "file",
        label: "fallback.xlsx",
        uri: "file:///tmp/data.csv?download=1#section",
        importOptions: { quoteChar: '"' }
      }
    ],
    [
      "a query and fragment after an Excel URI path",
      {
        kind: "file",
        label: "fallback.csv",
        path: "",
        uri: "file:///tmp/data.XLSX#section?download=1",
        importOptions: { sheetName: "Sheet1" }
      }
    ]
  ])("accepts import options resolved from %s", (_description, source) => {
    expect(
      isOpenWranglerRequest({
        kind: "openSession",
        source,
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16
      })
    ).toBe(true);
  });

  it.each([
    [
      "a raw path whose apparent extension is only before a literal query marker",
      {
        kind: "file",
        label: "fallback.csv",
        path: "/tmp/data.csv?download=1",
        uri: "file:///tmp/fallback.csv",
        importOptions: { delimiter: "," }
      }
    ],
    [
      "a URI whose extension occurs only inside its query",
      {
        kind: "file",
        label: "fallback.csv",
        uri: "file:///tmp/download?name=data.csv",
        importOptions: { delimiter: "," }
      }
    ],
    [
      "a lower-precedence compatible URI when the path is incompatible",
      {
        kind: "file",
        label: "fallback.xlsx",
        path: "/tmp/data.parquet",
        uri: "file:///tmp/data.xlsx",
        importOptions: { sheetIndex: 0 }
      }
    ],
    [
      "a hidden filename made only of an apparent extension",
      {
        kind: "file",
        label: ".csv",
        importOptions: { delimiter: "," }
      }
    ]
  ])("rejects import options resolved from %s", (_description, source) => {
    expect(
      isOpenWranglerRequest({
        kind: "openSession",
        source,
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16
      })
    ).toBe(false);
  });

  it("allows empty import options on non-file sources but rejects configured file imports there", () => {
    const requestWithOptions = (importOptions: unknown): unknown => ({
      kind: "openSession",
      source: {
        kind: "notebookVariable",
        label: "frame.csv",
        variableName: "frame",
        importOptions
      },
      pageSize: 200,
      columnOffset: 0,
      columnLimit: 16
    });

    expect(isOpenWranglerRequest(requestWithOptions({}))).toBe(true);
    expect(isOpenWranglerRequest(requestWithOptions({ delimiter: "," }))).toBe(false);
  });

  it.each([
    ["Excel selectors on a delimited source", "fixture.csv", { sheetName: "Sheet1" }],
    ["delimited controls on an Excel source", "fixture.xlsx", { delimiter: "," }],
    ["import values on a non-configurable source", "fixture.parquet", { encoding: "utf-8" }]
  ])("rejects %s", (_description, fileName, importOptions) => {
    expect(
      isOpenWranglerRequest({
        kind: "openSession",
        source: {
          kind: "file",
          label: fileName,
          path: `/tmp/${fileName}`,
          importOptions
        },
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16
      })
    ).toBe(false);
  });

  it.each([
    ["non-object options", null],
    ["array options", []],
    ["an unknown option", { delimiter: ",", extra: true }],
    ["the legacy ambiguous sheet option", { sheet: 0 }, "fixture.xlsx"],
    ["a non-string delimiter", { delimiter: 1 }],
    ["an empty delimiter", { delimiter: "" }],
    ["a multi-code-point delimiter", { delimiter: "||" }],
    ["a lone high-surrogate delimiter", { delimiter: "\uD800" }],
    ["a lone low-surrogate delimiter", { delimiter: "\uDFFF" }],
    ["a non-string quote character", { quoteChar: 1 }],
    ["an empty quote character", { quoteChar: "" }],
    ["a multi-code-point quote character", { quoteChar: '""' }],
    ["a lone high-surrogate quote character", { quoteChar: "\uD800" }],
    ["a lone low-surrogate quote character", { quoteChar: "\uDFFF" }],
    ["a non-string encoding", { encoding: 1 }],
    ["a blank encoding", { encoding: " \t " }],
    ["a byte-order-mark-only encoding", { encoding: "\uFEFF" }],
    ["a non-boolean header flag", { hasHeader: "yes" }],
    ["a non-string sheet name", { sheetName: 1 }, "fixture.xlsx"],
    ["an empty sheet name", { sheetName: "" }, "fixture.xlsx"],
    ["a negative sheet index", { sheetIndex: -1 }, "fixture.xlsx"],
    ["a fractional sheet index", { sheetIndex: 1.5 }, "fixture.xlsx"],
    ["a boolean sheet index", { sheetIndex: true }, "fixture.xlsx"],
    ["an unsafe sheet index", { sheetIndex: Number.MAX_SAFE_INTEGER + 1 }, "fixture.xlsx"],
    ["both Excel selectors", { sheetName: "Sheet1", sheetIndex: 0 }, "fixture.xlsx"],
    ["a sheet name mixed with a delimiter", { sheetName: "Sheet1", delimiter: "," }, "fixture.xlsx"],
    ["a sheet index mixed with an encoding", { sheetIndex: 0, encoding: "utf-8" }, "fixture.xlsx"],
    ["a sheet name mixed with a quote character", { sheetName: "Sheet1", quoteChar: '"' }, "fixture.xlsx"],
    ["a sheet index mixed with a header flag", { sheetIndex: 0, hasHeader: true }, "fixture.xlsx"]
  ])("rejects import options containing %s", (_description, importOptions, fileName = "fixture.csv") => {
    expect(
      isOpenWranglerRequest({
        kind: "openSession",
        source: {
          kind: "file",
          label: fileName,
          path: `/tmp/${fileName}`,
          importOptions
        },
        pageSize: 200,
        columnOffset: 0,
        columnLimit: 16
      })
    ).toBe(false);
  });

  it("admits exclusive legacy or multi-column bulk shapes and strict binning methods", () => {
    const admission = (step: unknown) => {
      const request = {
        kind: "previewStep",
        sessionId: "session",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1,
        step
      };
      return [
        isTransformStep(step),
        isOpenWranglerRequest(request),
        validateTransportSchema({
          protocolVersion: 5,
          requestId: "bulk",
          priority: "interactive",
          request
        })
      ];
    };
    const step = (kind: string, params: unknown) => ({ id: "bulk-step", kind, params });
    const columns = [valueReference, otherReference];
    for (const params of [{ column: valueReference }, { columns }, { columns: [valueReference] }]) {
      expect(admission(step("stripText", params))).toEqual([true, true, true]);
      expect(admission(step("roundNumber", { ...params, decimals: 2 }))).toEqual([true, true, true]);
      expect(admission(step("castColumn", { ...params, dtype: "float" }))).toEqual([true, true, true]);
      expect(admission(step("fillMissingValues", { ...params, replacement: { kind: "median" } }))).toEqual([
        true,
        true,
        true
      ]);
    }
    for (const kind of ["stripText", "capitalizeText", "lowerText", "upperText", "roundNumber"]) {
      const base = kind === "roundNumber" ? { decimals: 1 } : {};
      expect(admission(step(kind, { ...base, columns: [valueReference], newColumn: "out" }))).toEqual([
        true,
        true,
        true
      ]);
      expect(admission(step(kind, { ...base, columns, newColumn: "out" }))).toEqual([false, false, false]);
    }
    for (const params of [
      {},
      { column: valueReference, columns },
      { columns: [] },
      { columns: [valueReference, valueReference] },
      { columns: Array.from({ length: 65 }, (_, index) => ({ id: `column:${index}`, name: `c${index}` })) },
      { column: { id: "", name: "value" } }
    ]) {
      expect(admission(step("castColumn", { ...params, dtype: "float" }))).toEqual([false, false, false]);
      expect(admission(step("fillMissingValues", { ...params, replacement: { kind: "median" } }))).toEqual([
        false,
        false,
        false
      ]);
    }
    const bin = (params: unknown) => step("binColumn", params);
    expect(admission(bin({ column: valueReference, method: "equalWidth", binCount: 4, newColumn: "bucket" }))).toEqual([
      true,
      true,
      true
    ]);
    expect(
      admission(bin({ column: valueReference, method: "quantile", quantile: "deciles", newColumn: "bucket" }))
    ).toEqual([true, true, true]);
    expect(
      admission(bin({ column: valueReference, method: "custom", thresholds: [-2, 0.5, 4], newColumn: "bucket" }))
    ).toEqual([true, true, true]);
    for (const params of [
      { column: valueReference, method: "equalWidth", newColumn: "bucket" },
      { column: valueReference, method: "equalWidth", binCount: 1, newColumn: "bucket" },
      { column: valueReference, method: "equalWidth", binCount: 65, newColumn: "bucket" },
      { column: valueReference, method: "equalWidth", binCount: 2.5, newColumn: "bucket" },
      { column: valueReference, method: "equalWidth", binCount: 2, quantile: "quartiles", newColumn: "bucket" },
      { column: valueReference, method: "quantile", quantile: "terciles", newColumn: "bucket" },
      { column: valueReference, method: "quantile", newColumn: "bucket" },
      { column: valueReference, method: "custom", thresholds: [], newColumn: "bucket" },
      { column: valueReference, method: "custom", thresholds: [1], binCount: 2, newColumn: "bucket" },
      { column: valueReference, method: "unknown", newColumn: "bucket" },
      { column: valueReference, method: "equalWidth", binCount: 2, newColumn: "" },
      { columns, method: "equalWidth", binCount: 2, newColumn: "bucket" }
    ]) {
      expect(admission(bin(params)), JSON.stringify(params)).toEqual([false, false, false]);
    }
    for (const thresholds of [[1, 1], [2, 1], [Number.NaN]]) {
      const params = { column: valueReference, method: "custom", thresholds, newColumn: "bucket" };
      expect(isTransformStep(bin(params))).toBe(false);
      expect(
        isOpenWranglerRequest({
          kind: "previewStep",
          sessionId: "session",
          revision: 0,
          offset: 0,
          limit: 1,
          columnOffset: 0,
          columnLimit: 1,
          step: bin(params)
        })
      ).toBe(false);
    }
  });

  it("uses generated operation shapes to reject missing and unknown top-level parameters", () => {
    const steps = [
      { id: "rename", kind: "renameColumn", params: { column: valueReference, newName: "amount" } },
      { id: "drop-missing", kind: "dropMissingRows", params: { columns: [valueReference], how: "any" } },
      {
        id: "formula",
        kind: "formula",
        params: { leftColumn: valueReference, operator: "multiply", value: 2, newColumn: "doubled" }
      },
      { id: "lower", kind: "lowerText", params: { column: valueReference, newColumn: "lower" } },
      { id: "rank", kind: "denseRank", params: { column: valueReference, direction: "desc", newColumn: "rank" } },
      {
        id: "example",
        kind: "byExample",
        params: {
          sourceColumns: [valueReference],
          newColumn: "clean",
          examples: [
            { inputs: ["a"], output: "A" },
            { inputs: ["b"], output: "B" }
          ],
          warnings: [],
          candidateCount: 1
        }
      }
    ] as const;
    const definitions = new Map(operationCatalog.map((definition) => [definition.kind, definition]));

    for (const step of steps) {
      const definition = definitions.get(step.kind);
      expect(definition).toBeDefined();
      if (definition === undefined) continue;
      expect(isTransformStep(step), step.kind).toBe(true);
      expect(isTransformStep({ ...step, params: { ...step.params, unexpected: true } }), step.kind).toBe(false);
      for (const required of definition.required) {
        const params: Record<string, unknown> = { ...step.params };
        delete params[required];
        expect(isTransformStep({ ...step, params }), `${step.kind}.${required}`).toBe(false);
      }
    }
  });

  it("admits only strict slice row and combine column parameter combinations", () => {
    const slice = (params: unknown) => ({ id: "slice", kind: "sliceRows", params });
    const combine = (params: unknown) => ({ id: "combine", kind: "combineColumns", params });
    for (const params of [
      { mode: "first", count: 0 },
      { mode: "last", count: 9007199254740991 },
      { mode: "random", count: 5, seed: 0 },
      { mode: "random", percentage: 62.5, seed: 2147483647, stratifyColumn: valueReference }
    ]) {
      expect(isTransformStep(slice(params))).toBe(true);
    }
    for (const params of [
      { mode: "middle", count: 1 },
      { mode: "first" },
      { mode: "first", count: -1 },
      { mode: "first", count: 1.5 },
      { mode: "first", count: 9007199254740992 },
      { mode: "first", count: 1, percentage: 50 },
      { mode: "first", count: 1, seed: 1 },
      { mode: "first", count: 1, stratifyColumn: valueReference },
      { mode: "random", count: 1 },
      { mode: "random", seed: 1 },
      { mode: "random", count: 1, percentage: 50, seed: 1 },
      { mode: "random", count: 1, seed: -1 },
      { mode: "random", count: 1, seed: 2147483648 },
      { mode: "random", count: 1, seed: 1.5 },
      { mode: "random", percentage: 0, seed: 1 },
      { mode: "random", percentage: 100.1, seed: 1 },
      { mode: "random", count: 1, seed: 1, stratifyColumn: { id: "column:0" } },
      { mode: "first", count: 1, extra: true }
    ]) {
      expect(isTransformStep(slice(params)), JSON.stringify(params)).toBe(false);
    }

    const columns = [valueReference, otherReference];
    expect(
      isTransformStep(combine({ columns, delimiter: " | ", nullHandling: "skipNulls", newColumn: "joined" }))
    ).toBe(true);
    expect(
      isTransformStep(
        combine({
          columns: Array.from({ length: 16 }, (_, index) => ({ id: `column:${index}`, name: `c${index}` })),
          delimiter: "\t",
          nullHandling: "emptyString",
          newColumn: "joined"
        })
      )
    ).toBe(true);
    for (const params of [
      { columns: [valueReference], delimiter: ",", nullHandling: "skipNulls", newColumn: "joined" },
      {
        columns: Array.from({ length: 17 }, (_, index) => ({ id: `column:${index}`, name: `c${index}` })),
        delimiter: ",",
        nullHandling: "skipNulls",
        newColumn: "joined"
      },
      { columns: [valueReference, valueReference], delimiter: ",", nullHandling: "skipNulls", newColumn: "joined" },
      { columns, delimiter: "", nullHandling: "skipNulls", newColumn: "joined" },
      { columns, delimiter: ",", nullHandling: "other", newColumn: "joined" },
      { columns, delimiter: ",", nullHandling: "skipNulls", newColumn: "" },
      { columns, delimiter: ",", nullHandling: "skipNulls", newColumn: "joined", extra: true }
    ]) {
      expect(isTransformStep(combine(params)), JSON.stringify(params)).toBe(false);
    }
  });

  it("admits exactly one append source with a supported lookup file or variable name", () => {
    const append = (params: unknown) => ({ id: "append", kind: "appendFile", params });
    const file = { path: "/data/extra rows.parquet", format: "parquet" };
    expect(isTransformStep(append({ file }))).toBe(true);
    expect(isTransformStep(append({ variable: "other_df" }))).toBe(true);
    expect(isTransformStep(append({ variable: "  city 城市 " }))).toBe(true);
    for (const params of [
      {},
      { file, variable: "other_df" },
      { file: { path: "relative.csv", format: "csv" } },
      { file: { path: "/data/extra.csv", format: "parquet" } },
      { file: { path: "/data/extra.csv", format: "csv", delimiter: "," } },
      { variable: "" },
      { variable: "line\nbreak" },
      { variable: "x".repeat(1025) },
      { variable: "é".repeat(513) },
      { variable: "other_df", extra: true }
    ]) {
      expect(isTransformStep(append(params)), JSON.stringify(params)).toBe(false);
    }
  });

  it("admits join tables with one source, typed key pairs, and portable outputs", () => {
    const join = (params: Record<string, unknown>) => ({ id: "join", kind: "joinTables", params });
    const file = { path: "/data/regions.parquet", format: "parquet" };
    const key = { column: valueReference, rightColumn: "region" };
    const output = { rightColumn: "label", newColumn: "region_label" };
    expect(isTransformStep(join({ joinType: "inner", file, keys: [key], columns: [] }))).toBe(true);
    expect(isTransformStep(join({ joinType: "left", variable: "other_df", keys: [key], columns: [output] }))).toBe(
      true
    );
    expect(isTransformStep(join({ joinType: "semi", file, keys: [key], columns: [] }))).toBe(true);
    expect(isTransformStep(join({ joinType: "anti", variable: "other_df", keys: [key], columns: [] }))).toBe(true);
    expect(
      isTransformStep(
        join({
          joinType: "full",
          file,
          keys: [key, { column: otherReference, rightColumn: "day" }],
          columns: [output, { rightColumn: "day", newColumn: "day_copy" }]
        })
      )
    ).toBe(true);
    const invalid = [
      { joinType: "cross", file, keys: [key], columns: [] },
      { joinType: "inner", keys: [key], columns: [] },
      { joinType: "inner", file, variable: "other_df", keys: [key], columns: [] },
      { joinType: "inner", file: { path: "regions.parquet", format: "parquet" }, keys: [key], columns: [] },
      { joinType: "inner", file: { path: "/data/regions.parquet", format: "csv" }, keys: [key], columns: [] },
      { joinType: "inner", file, keys: [], columns: [] },
      { joinType: "inner", file, keys: Array.from({ length: 9 }, () => key), columns: [] },
      { joinType: "inner", file, keys: [key, { ...key, rightColumn: "other" }], columns: [] },
      { joinType: "inner", file, keys: [key, key], columns: [] },
      { joinType: "inner", file, keys: [{ ...key, rightColumn: "" }], columns: [] },
      { joinType: "inner", file, keys: [{ ...key, rightColumn: "line\nbreak" }], columns: [] },
      { joinType: "inner", file, keys: [key], columns: [output, output] },
      { joinType: "semi", file, keys: [key], columns: [output] },
      { joinType: "anti", variable: "other_df", keys: [key], columns: [output] },
      {
        joinType: "inner",
        file,
        keys: [key],
        columns: [
          { rightColumn: "a", newColumn: "Name" },
          { rightColumn: "b", newColumn: "name" }
        ]
      },
      {
        joinType: "inner",
        file,
        keys: [key],
        columns: Array.from({ length: 65 }, (_, index) => ({ rightColumn: `c${index}`, newColumn: `n${index}` }))
      },
      { joinType: "inner", file, keys: [key], columns: [], extra: true },
      { joinType: "inner", file, keys: [key], columns: [{ ...output, extra: true }] },
      { joinType: "inner", file, keys: [{ ...key, extra: true }], columns: [] }
    ];
    for (const params of invalid) {
      expect(isTransformStep(join(params)), JSON.stringify(params)).toBe(false);
    }
  });

  it.each([
    {
      id: "sort-rows",
      kind: "sortRows",
      params: { rules: [{ column: valueReference, direction: "asc", nulls: "last" }] }
    },
    {
      id: "filter-rows",
      kind: "filterRows",
      params: {
        filterModel: {
          logic: "and",
          filters: [
            {
              column: valueReference,
              type: "integer",
              predicates: [{ kind: "predicate", operator: "gte", value: 1 }]
            }
          ],
          sort: [{ column: valueReference, direction: "desc", nulls: "first" }]
        }
      }
    },
    { id: "drop-missing", kind: "dropMissingRows", params: { columns: [], how: "any" } },
    { id: "drop-duplicates", kind: "dropDuplicates", params: { columns: [valueReference], keep: "first" } },
    { id: "select", kind: "selectColumns", params: { columns: [valueReference, otherReference] } },
    { id: "drop", kind: "dropColumns", params: { columns: [valueReference] } },
    { id: "rename", kind: "renameColumn", params: { column: valueReference, newName: "amount" } },
    { id: "clone", kind: "cloneColumn", params: { column: valueReference, newName: "value_copy" } },
    { id: "cast", kind: "castColumn", params: { column: valueReference, dtype: "float" } },
    {
      id: "formula-value",
      kind: "formula",
      params: { leftColumn: valueReference, operator: "multiply", value: 2, newColumn: "doubled" }
    },
    {
      id: "formula-column",
      kind: "formula",
      params: { leftColumn: valueReference, operator: "add", rightColumn: otherReference, newColumn: "total" }
    },
    { id: "length", kind: "textLength", params: { column: { id: "column:2", name: "" }, newColumn: "length" } },
    {
      id: "one-hot",
      kind: "oneHotEncode",
      params: {
        columns: [valueReference, { id: "column:2", name: "value" }],
        prefixSeparator: "",
        dropOriginal: true
      }
    },
    {
      id: "multi-label",
      kind: "multiLabelBinarize",
      params: { column: valueReference, delimiter: ",", prefix: "label", dropOriginal: false }
    },
    {
      id: "find-replace",
      kind: "findReplace",
      params: { column: valueReference, find: "old", replacement: "new", regex: false }
    },
    { id: "strip-null", kind: "stripText", params: { column: valueReference, characters: null } },
    { id: "strip-omitted", kind: "stripText", params: { column: valueReference } },
    {
      id: "split",
      kind: "splitText",
      params: { column: valueReference, delimiter: ",", index: 0, newColumn: "first" }
    },
    {
      id: "split-columns",
      kind: "splitTextColumns",
      params: { column: valueReference, delimiter: ",", newColumns: ["first", "second"] }
    },
    {
      id: "regex-extraction",
      kind: "extractRegexGroup",
      params: {
        column: valueReference,
        pattern: "([A-Za-z]+)",
        group: 1,
        newColumn: "word"
      }
    },
    {
      id: "pivot-longer",
      kind: "pivotLonger",
      params: {
        columns: [valueReference, otherReference],
        labelColumn: "metric",
        valueColumn: "reading"
      }
    },
    { id: "capitalize", kind: "capitalizeText", params: { column: valueReference } },
    { id: "lower", kind: "lowerText", params: { column: valueReference, newColumn: "lower" } },
    { id: "upper", kind: "upperText", params: { column: valueReference } },
    { id: "scale", kind: "minMaxScale", params: { column: valueReference } },
    { id: "round", kind: "roundNumber", params: { column: valueReference, decimals: 2 } },
    { id: "floor", kind: "floorNumber", params: { column: valueReference } },
    { id: "ceil", kind: "ceilNumber", params: { column: valueReference } },
    { id: "format", kind: "formatDatetime", params: { column: valueReference, format: "%Y-%m-%d" } },
    {
      id: "extract-part",
      kind: "extractDatetimePart",
      params: { column: valueReference, part: "week", newColumn: "week" }
    },
    {
      id: "truncate",
      kind: "truncateDatetime",
      params: { column: valueReference, part: "month", newColumn: "month_start" }
    },
    {
      id: "date-diff",
      kind: "dateDiff",
      params: { startColumn: valueReference, endColumn: otherReference, unit: "hour", newColumn: "gap" }
    },
    {
      id: "date-add",
      kind: "dateAdd",
      params: { column: valueReference, amount: -12, unit: "month", newColumn: "shifted" }
    },
    {
      id: "convert-zone",
      kind: "convertTimezone",
      params: { column: valueReference, timezone: "Asia/Tokyo", newColumn: "tokyo" }
    },
    {
      id: "window",
      kind: "windowFunction",
      params: {
        function: "rolling_mean",
        partitionBy: [valueReference],
        orderBy: [{ column: otherReference, direction: "asc", nulls: "last" }],
        column: valueReference,
        window: 3,
        newColumn: "rolling"
      }
    },
    {
      id: "group",
      kind: "groupBy",
      params: {
        keys: [valueReference],
        aggregations: [
          { column: otherReference, operation: "sum", alias: "total" },
          { column: otherReference, operation: "mean", alias: "average" }
        ]
      }
    },
    {
      id: "example",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference, otherReference],
        newColumn: "combined",
        examples: [
          { inputs: ["a", 1], output: "a1" },
          { inputs: ["b", 2], output: "b2" }
        ],
        program: {
          kind: "concat",
          parts: [
            { kind: "column", column: valueReference },
            { kind: "column", column: otherReference }
          ]
        },
        warnings: [],
        candidateCount: 1
      }
    }
  ])("accepts canonical column references for $kind", (step) => {
    expect(isTransformStep(step)).toBe(true);
  });

  it.each([
    {
      id: "sort-legacy-name",
      kind: "sortRows",
      params: { rules: [{ column: "value", direction: "asc", nulls: "last" }] }
    },
    {
      id: "filter-legacy-name",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [{ column: "value", type: "integer", predicates: [] }],
          sort: []
        }
      }
    },
    { id: "drop-missing-legacy", kind: "dropMissingRows", params: { columns: ["value"] } },
    { id: "drop-duplicates-empty", kind: "dropDuplicates", params: { columns: [] } },
    { id: "drop-duplicates-legacy", kind: "dropDuplicates", params: { columns: ["value"] } },
    { id: "select-string", kind: "selectColumns", params: { columns: ["value"] } },
    { id: "drop-empty", kind: "dropColumns", params: { columns: [] } },
    { id: "rename-string", kind: "renameColumn", params: { column: "value", newName: "amount" } },
    { id: "clone-name-only", kind: "cloneColumn", params: { column: { name: "value" }, newName: "copy" } },
    { id: "cast-id-only", kind: "castColumn", params: { column: { id: "column:0" }, dtype: "float" } },
    {
      id: "formula-string",
      kind: "formula",
      params: { leftColumn: "value", operator: "add", rightColumn: "other", newColumn: "total" }
    },
    {
      id: "length-extra",
      kind: "textLength",
      params: { column: { ...valueReference, position: 0 }, newColumn: "length" }
    },
    { id: "length-empty-id", kind: "textLength", params: { column: { id: "", name: "value" }, newColumn: "length" } },
    {
      id: "length-non-string-name",
      kind: "textLength",
      params: { column: { id: "column:0", name: 42 }, newColumn: "length" }
    },
    {
      id: "rename-name-field",
      kind: "renameColumn",
      params: { columnName: "value", newName: "amount" }
    },
    { id: "one-hot-string", kind: "oneHotEncode", params: { columns: ["value"] } },
    {
      id: "one-hot-duplicate-id",
      kind: "oneHotEncode",
      params: { columns: [valueReference, { id: valueReference.id, name: "renamed" }] }
    },
    {
      id: "sort-duplicate-id",
      kind: "sortRows",
      params: {
        rules: [
          { column: valueReference, direction: "asc", nulls: "last" },
          { column: { id: valueReference.id, name: "renamed" }, direction: "desc", nulls: "first" }
        ]
      }
    },
    {
      id: "filter-duplicate-id",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            { column: valueReference, type: "integer", predicates: [] },
            { column: { id: valueReference.id, name: "renamed" }, type: "integer", predicates: [] }
          ],
          sort: []
        }
      }
    },
    {
      id: "filter-sort-duplicate-id",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [],
          sort: [
            { column: valueReference, direction: "asc", nulls: "last" },
            { column: { id: valueReference.id, name: "renamed" }, direction: "desc", nulls: "first" }
          ]
        }
      }
    },
    { id: "multi-label-string", kind: "multiLabelBinarize", params: { column: "value", delimiter: "," } },
    {
      id: "find-replace-string",
      kind: "findReplace",
      params: { column: "value", find: "old", replacement: "new" }
    },
    { id: "strip-string", kind: "stripText", params: { column: "value" } },
    { id: "strip-empty-characters", kind: "stripText", params: { column: valueReference, characters: "" } },
    {
      id: "split-string",
      kind: "splitText",
      params: { column: "value", delimiter: ",", index: 0, newColumn: "first" }
    },
    {
      id: "split-columns-too-few",
      kind: "splitTextColumns",
      params: { column: valueReference, delimiter: ",", newColumns: ["first"] }
    },
    {
      id: "split-columns-duplicate",
      kind: "splitTextColumns",
      params: { column: valueReference, delimiter: ",", newColumns: ["same", "same"] }
    },
    {
      id: "regex-extraction-legacy-column",
      kind: "extractRegexGroup",
      params: { column: "value", pattern: "([A-Za-z]+)", group: 1, newColumn: "word" }
    },
    {
      id: "regex-extraction-nonportable",
      kind: "extractRegexGroup",
      params: { column: valueReference, pattern: "a{0,20}b{0,20}", group: 0, newColumn: "word" }
    },
    {
      id: "regex-extraction-multiline-pattern",
      kind: "extractRegexGroup",
      params: { column: valueReference, pattern: "first\nsecond", group: 0, newColumn: "word" }
    },
    {
      id: "regex-extraction-multiline-output",
      kind: "extractRegexGroup",
      params: { column: valueReference, pattern: "([A-Za-z]+)", group: 1, newColumn: "first\nsecond" }
    },
    {
      id: "pivot-longer-too-few",
      kind: "pivotLonger",
      params: { columns: [valueReference], labelColumn: "metric", valueColumn: "reading" }
    },
    {
      id: "pivot-longer-folded-output-collision",
      kind: "pivotLonger",
      params: {
        columns: [valueReference, otherReference],
        labelColumn: "Straße",
        valueColumn: "STRASSE"
      }
    },
    { id: "capitalize-string", kind: "capitalizeText", params: { column: "value" } },
    { id: "lower-string", kind: "lowerText", params: { column: "value" } },
    { id: "upper-string", kind: "upperText", params: { column: "value" } },
    { id: "scale-string", kind: "minMaxScale", params: { column: "value" } },
    { id: "round-string", kind: "roundNumber", params: { column: "value" } },
    { id: "floor-string", kind: "floorNumber", params: { column: "value" } },
    { id: "ceil-string", kind: "ceilNumber", params: { column: "value" } },
    { id: "format-string", kind: "formatDatetime", params: { column: "value", format: "%Y" } },
    {
      id: "extract-part-unsupported",
      kind: "extractDatetimePart",
      params: { column: valueReference, part: "century" }
    },
    {
      id: "truncate-unsupported",
      kind: "truncateDatetime",
      params: { column: valueReference, part: "second" }
    },
    {
      id: "date-diff-same-column",
      kind: "dateDiff",
      params: { startColumn: valueReference, endColumn: valueReference, unit: "day", newColumn: "gap" }
    },
    {
      id: "date-diff-unit",
      kind: "dateDiff",
      params: { startColumn: valueReference, endColumn: otherReference, unit: "minute", newColumn: "gap" }
    },
    {
      id: "date-diff-legacy",
      kind: "dateDiff",
      params: { startColumn: "value", endColumn: otherReference, unit: "day", newColumn: "gap" }
    },
    {
      id: "date-add-range",
      kind: "dateAdd",
      params: { column: valueReference, amount: 1_000_001, unit: "day", newColumn: "shifted" }
    },
    {
      id: "date-add-fraction",
      kind: "dateAdd",
      params: { column: valueReference, amount: 1.5, unit: "day", newColumn: "shifted" }
    },
    {
      id: "date-add-boolean",
      kind: "dateAdd",
      params: { column: valueReference, amount: true, unit: "day", newColumn: "shifted" }
    },
    {
      id: "date-add-unit",
      kind: "dateAdd",
      params: { column: valueReference, amount: 1, unit: "decade", newColumn: "shifted" }
    },
    {
      id: "convert-zone-syntax",
      kind: "convertTimezone",
      params: { column: valueReference, timezone: "Bad Zone", newColumn: "converted" }
    },
    {
      id: "convert-zone-offset",
      kind: "convertTimezone",
      params: { column: valueReference, timezone: "+02:00", newColumn: "converted" }
    },
    {
      id: "convert-zone-long",
      kind: "convertTimezone",
      params: { column: valueReference, timezone: `A${"a".repeat(255)}`, newColumn: "converted" }
    },
    {
      id: "convert-zone-legacy",
      kind: "convertTimezone",
      params: { column: "value", timezone: "UTC" }
    },
    {
      id: "window-ranking-column",
      kind: "windowFunction",
      params: {
        function: "row_number",
        partitionBy: [],
        orderBy: [],
        column: valueReference,
        newColumn: "rn"
      }
    },
    {
      id: "window-missing-column",
      kind: "windowFunction",
      params: { function: "lag", partitionBy: [], orderBy: [], newColumn: "prev" }
    },
    {
      id: "window-window-required",
      kind: "windowFunction",
      params: {
        function: "rolling_mean",
        partitionBy: [],
        orderBy: [],
        column: valueReference,
        newColumn: "rolling"
      }
    },
    {
      id: "window-offset-invalid",
      kind: "windowFunction",
      params: {
        function: "lag",
        partitionBy: [],
        orderBy: [],
        column: valueReference,
        offset: 0,
        newColumn: "prev"
      }
    },
    {
      id: "window-duplicate-partition",
      kind: "windowFunction",
      params: {
        function: "row_number",
        partitionBy: [valueReference, valueReference],
        orderBy: [],
        newColumn: "rn"
      }
    },
    {
      id: "window-duplicate-order",
      kind: "windowFunction",
      params: {
        function: "row_number",
        partitionBy: [],
        orderBy: [
          { column: valueReference, direction: "asc", nulls: "last" },
          { column: valueReference, direction: "desc", nulls: "first" }
        ],
        newColumn: "rn"
      }
    },
    {
      id: "window-legacy-reference",
      kind: "windowFunction",
      params: { function: "row_number", partitionBy: ["value"], orderBy: [], newColumn: "rn" }
    },
    {
      id: "group-legacy",
      kind: "groupBy",
      params: { keys: ["value"], aggregations: [{ column: "other", operation: "sum", alias: "total" }] }
    },
    {
      id: "group-position",
      kind: "groupBy",
      params: {
        keys: [{ ...valueReference, position: 0 }],
        aggregations: [{ column: otherReference, operation: "sum", alias: "total" }]
      }
    },
    {
      id: "group-duplicate-key",
      kind: "groupBy",
      params: {
        keys: [valueReference, valueReference],
        aggregations: [{ column: otherReference, operation: "sum", alias: "total" }]
      }
    },
    {
      id: "group-alias-key",
      kind: "groupBy",
      params: {
        keys: [valueReference],
        aggregations: [{ column: otherReference, operation: "sum", alias: "value" }]
      }
    },
    {
      id: "example-legacy",
      kind: "byExample",
      params: {
        sourceColumns: ["value"],
        newColumn: "clean",
        examples: [
          { inputs: { value: "a" }, output: "A" },
          { inputs: { value: "b" }, output: "B" }
        ]
      }
    },
    {
      id: "example-duplicate-source",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference, valueReference],
        newColumn: "clean",
        examples: [
          { inputs: ["a", "a"], output: "A" },
          { inputs: ["b", "b"], output: "B" }
        ]
      }
    },
    {
      id: "example-wrong-arity",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference, otherReference],
        newColumn: "clean",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ]
      }
    },
    {
      id: "example-outside-source",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference],
        newColumn: "clean",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ],
        program: { kind: "column", column: otherReference }
      }
    },
    {
      id: "example-negative-slice",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference],
        newColumn: "clean",
        examples: [
          { inputs: ["a"], output: "a" },
          { inputs: ["b"], output: "b" }
        ],
        program: { kind: "slice", input: { kind: "column", column: valueReference }, start: -1 }
      }
    },
    {
      id: "example-negative-split",
      kind: "byExample",
      params: {
        sourceColumns: [valueReference],
        newColumn: "clean",
        examples: [
          { inputs: ["a"], output: "a" },
          { inputs: ["b"], output: "b" }
        ],
        program: { kind: "split", input: { kind: "column", column: valueReference }, delimiter: ",", index: -1 }
      }
    }
  ])("rejects legacy or malformed column references for $kind", (step) => {
    expect(isTransformStep(step)).toBe(false);
  });
});
