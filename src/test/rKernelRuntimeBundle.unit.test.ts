import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  R_KERNEL_TRANSPORT_VERSION,
  decodeTestRKernelResponseJson as decodeRKernelResponseJson,
  encodeTestRKernelRequest as encodeRKernelRequest,
  legacyParsedRequest,
  type LegacyRKernelRequest as RKernelRequest
} from "./rKernelProtocolTestCompat";
import { buildRDependencySerializationCode } from "../extension/r/rDependencyRequirements";
import {
  R_KERNEL_RUNTIME_BINDING,
  buildRKernelBootstrapCode,
  buildRKernelTeardownCode
} from "../extension/r/rKernelRuntimeBundle";
import {
  exportId,
  minimalSummary,
  nativeRContracts,
  pageRequestId,
  pageWindow,
  previewRequestId,
  rscript,
  runRDependencyCheck,
  runRLoadedNamespaceUpgradeCheck,
  sessionId,
  summaryRequestId,
  testRuntimeFiles,
  setOpenNotebookDocuments
} from "./rKernelTransportTestSupport";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setOpenNotebookDocuments();
});

describe("native R kernel runtime bundle", () => {
  it.each(["Summary", "DatasetStats"] as const)("validates exact managed %s continuation receipts", (operation) => {
    const idKey = operation === "Summary" ? "summaryId" : "statsId";
    const resultKind = operation === "Summary" ? "summary" : "datasetStats";
    const identity = { sessionId, [idKey]: exportId };
    const begin: RKernelRequest = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      ...(operation === "Summary"
        ? {
            kind: "beginSummary",
            payload: {
              sessionId,
              summaryId: exportId,
              columns: [{ id: "r:c:0", name: "value" }],
              view: pageWindow().view
            }
          }
        : { kind: "beginDatasetStats", payload: { sessionId, statsId: exportId, view: pageWindow().view } })
    };
    expect(legacyParsedRequest(begin)).toEqual(begin);
    if (operation === "Summary") {
      expect(() =>
        encodeRKernelRequest({
          ...begin,
          payload: {
            ...begin.payload,
            columns: [
              { id: "r:c:0", name: "value" },
              { id: "r:c:1", name: "other" }
            ]
          }
        } as RKernelRequest)
      ).toThrow("summary columns exceed");
    }

    for (const verb of ["continue", "close"] as const) {
      const request = {
        ...begin,
        kind: `${verb}${operation}`,
        payload: { ...identity, ...(verb === "continue" ? { revision: 3 } : {}) }
      } as RKernelRequest;
      expect(legacyParsedRequest(request)).toEqual(request);
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, unexpected: true }
        } as unknown as RKernelRequest)
      ).toThrow("invalid fields");
    }
    const base = { transportVersion: R_KERNEL_TRANSPORT_VERSION, requestId: summaryRequestId, ...identity };
    const completePayload =
      operation === "Summary"
        ? { summaries: [minimalSummary()] }
        : {
            totalRows: 1,
            stats: { missingCells: 0, missingRows: 0, duplicateRows: 0, missingValuesByColumn: [] }
          };
    for (const suffix of ["Pending", "Complete", "Closed"] as const) {
      const receipt = {
        ...base,
        kind: `${resultKind}${suffix}`,
        ...(suffix === "Closed" ? {} : { revision: 3 }),
        ...(suffix === "Complete" ? completePayload : {})
      };
      expect(decodeRKernelResponseJson(JSON.stringify(receipt), summaryRequestId)).toEqual(receipt);
      expect(() => decodeRKernelResponseJson(JSON.stringify(receipt), pageRequestId)).toThrow("mis-correlated");
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...receipt, [idKey]: "wrong" }), summaryRequestId)
      ).toThrow();
      expect(() => decodeRKernelResponseJson(JSON.stringify({ ...receipt, extra: 1 }), summaryRequestId)).toThrow(
        "invalid fields"
      );
      if (suffix !== "Closed")
        expect(() =>
          decodeRKernelResponseJson(JSON.stringify({ ...receipt, revision: -1 }), summaryRequestId)
        ).toThrow();
    }
  });

  it("correlates bounded Excel worksheet metadata without accepting a caller-supplied path", () => {
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "listExcelSheets",
      payload: { sessionId }
    } as const;
    expect(legacyParsedRequest(request)).toEqual(request);
    expect(() =>
      encodeRKernelRequest({ ...request, payload: { sessionId, path: "/other.xlsx" } } as unknown as RKernelRequest)
    ).toThrow("invalid fields");
    const response = { ...request, kind: "excelSheets", sessionId, sheets: [" Overview ", "销售", "2024"] };
    const { payload: _payload, ...envelope } = response;
    expect(decodeRKernelResponseJson(JSON.stringify(envelope), summaryRequestId)).toMatchObject({
      kind: "excelSheets",
      sessionId,
      sheets: [" Overview ", "销售", "2024"]
    });
    expect(() => decodeRKernelResponseJson(JSON.stringify(envelope), pageRequestId)).toThrow("mis-correlated");
    for (const sheets of [
      [],
      ["same", "same"],
      ["x".repeat(1025)],
      Array.from({ length: 4097 }, (_, index) => String(index))
    ]) {
      expect(() => decodeRKernelResponseJson(JSON.stringify({ ...envelope, sheets }), summaryRequestId)).toThrow();
    }
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify({ ...envelope, path: "/other.xlsx" }), summaryRequestId)
    ).toThrow("invalid fields");
  });

  it("retains explicit conditional null arms and refuses malformed or oversized unused arms", () => {
    const step = {
      id: "condition",
      kind: "conditionalColumn",
      params: {
        column: { id: "r:c:0", name: "value" },
        columnType: "float",
        predicate: { kind: "predicate", operator: "isNull" },
        newColumn: "flag",
        resultType: "boolean",
        trueValue: true,
        falseValue: false,
        missingValue: null
      }
    } as const;
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    } as const;
    expect(legacyParsedRequest(request).payload.step).toEqual(step);
    for (const arm of ["trueValue", "falseValue", "missingValue"] as const) {
      const absent: Record<string, unknown> = { ...step.params };
      delete absent[arm];
      for (const params of [absent, { ...step.params, [arm]: "not a Boolean" }]) {
        expect(() =>
          encodeRKernelRequest({
            ...request,
            payload: { ...request.payload, step: { ...step, params } }
          } as unknown as RKernelRequest)
        ).toThrow();
      }
    }
    const textStep = {
      ...step,
      params: {
        ...step.params,
        resultType: "string" as const,
        trueValue: "",
        falseValue: null,
        missingValue: "é".repeat(4096)
      }
    };
    expect(legacyParsedRequest({ ...request, payload: { ...request.payload, step: textStep } }).payload.step).toEqual(
      textStep
    );
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: {
          ...request.payload,
          step: { ...textStep, params: { ...textStep.params, missingValue: "é".repeat(4097) } }
        }
      })
    ).toThrow();
  });
  it("retains nested expression requests and rejects malformed or oversized nodes", () => {
    const step = {
      id: "expression",
      kind: "expression",
      params: {
        newColumn: "score",
        resultType: "float",
        expression: {
          kind: "case",
          branches: [
            {
              when: {
                kind: "condition",
                column: { id: "r:c:0", name: "value" },
                columnType: "float",
                predicate: { kind: "predicate", operator: "gte", value: 1 }
              },
              then: {
                kind: "call",
                function: "round",
                arguments: [
                  { kind: "column", column: { id: "r:c:0", name: "value" }, columnType: "float" },
                  { kind: "literal", value: 2 }
                ]
              }
            }
          ],
          otherwise: { kind: "literal", value: 0 }
        }
      }
    } as const;
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    } as const;
    expect(legacyParsedRequest(request).payload.step).toEqual(step);
    const oversized = "é".repeat(4097);
    const invalidSteps = [
      { ...step, params: { ...step.params, newColumn: "x".repeat(1025) } },
      { ...step, params: { ...step.params, resultType: "string", expression: { kind: "literal", value: oversized } } },
      {
        ...step,
        params: {
          ...step.params,
          expression: {
            ...step.params.expression,
            branches: [
              {
                ...step.params.expression.branches[0],
                when: {
                  kind: "condition",
                  column: { id: "r:c:2", name: "group" },
                  columnType: "string",
                  predicate: { kind: "predicate", operator: "equals", value: oversized }
                }
              }
            ]
          }
        }
      },
      {
        ...step,
        params: {
          ...step.params,
          expression: {
            ...step.params.expression,
            extra: true
          }
        }
      },
      {
        ...step,
        params: {
          ...step.params,
          expression: {
            ...step.params.expression,
            otherwise: { kind: "literal", value: Number.MAX_SAFE_INTEGER + 1 }
          }
        }
      }
    ];
    for (const invalid of invalidSteps) {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: invalid }
        } as unknown as RKernelRequest)
      ).toThrow();
    }
  });
  it("admits only explicit nonempty duplicate comparisons and a fresh-name field", () => {
    const step = {
      id: "mark",
      kind: "markDuplicates",
      params: { columns: [{ id: "r:c:0", name: "value" }], newColumn: "flag" }
    } as const;
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    } as const;
    expect(legacyParsedRequest(request).payload.step).toEqual(step);
    for (const params of [
      { newColumn: "flag" },
      { ...step.params, columns: [] },
      { ...step.params, columns: [...step.params.columns, ...step.params.columns] },
      { ...step.params, newColumn: "" },
      { ...step.params, keep: "first" }
    ]) {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: { ...step, params } }
        } as unknown as RKernelRequest)
      ).toThrow();
    }
  });
  it("admits only closed Dense Rank payloads with an explicit direction and output", () => {
    const step = {
      id: "rank",
      kind: "denseRank",
      params: { column: { id: "r:c:0", name: "value" }, direction: "asc", newColumn: "rank" }
    } as const;
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    } as const;
    expect(legacyParsedRequest(request).payload.step).toEqual(step);
    for (const params of [
      { column: step.params.column, newColumn: "rank" },
      { ...step.params, direction: "sideways" },
      { ...step.params, newColumn: "" },
      { ...step.params, partition: [] }
    ]) {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: { ...step, params } }
        } as unknown as RKernelRequest)
      ).toThrow();
    }
  });
  it("admits only bounded native R Window function payloads", () => {
    const step = {
      id: "window",
      kind: "windowFunction",
      params: {
        function: "rolling_mean",
        partitionBy: [{ id: "r:c:0", name: "value" }],
        orderBy: [{ column: { id: "r:c:1", name: "count" }, direction: "asc", nulls: "last" }],
        column: { id: "r:c:0", name: "value" },
        window: 3,
        newColumn: "rolling"
      }
    } as const;
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    } as const;
    expect(legacyParsedRequest(request).payload.step).toEqual(step);
    for (const params of [
      { ...step.params, function: "median" },
      { ...step.params, column: "value" },
      { ...step.params, column: undefined },
      { ...step.params, offset: 1 },
      { ...step.params, window: 0 },
      { ...step.params, window: undefined },
      { ...step.params, newColumn: "" },
      { ...step.params, extra: true }
    ]) {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: { ...step, params } }
        } as unknown as RKernelRequest)
      ).toThrow();
    }
    const ranking = {
      id: "rank",
      kind: "windowFunction",
      params: { function: "row_number", partitionBy: [], orderBy: [], newColumn: "rn" }
    } as const;
    expect(legacyParsedRequest({ ...request, payload: { ...request.payload, step: ranking } }).payload.step).toEqual(
      ranking
    );
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: {
          ...request.payload,
          step: { ...ranking, params: { ...ranking.params, column: { id: "r:c:0", name: "value" } } }
        }
      } as unknown as RKernelRequest)
    ).toThrow();
  });
  it("embeds the pure-R runtime without referencing the extension filesystem", () => {
    const files = testRuntimeFiles();
    const code = buildRKernelBootstrapCode(files, "transport-owner-a");
    const teardown = buildRKernelTeardownCode(files, "transport-owner-a");

    expect(code).toContain(R_KERNEL_RUNTIME_BINDING);
    expect(code).toContain("jsonlite::base64_dec");
    expect(code).toContain('package = "jsonlite"');
    expect(code).toContain('minimum = "1.0"');
    expect(code).toContain('exports = base::c("toJSON", "fromJSON", "base64_enc", "base64_dec")');
    expect(code).toContain("base::memDecompress");
    expect(code).toContain('type = "gzip"');
    expect(code).not.toContain(Buffer.from(files["frame_contract.R"]!, "utf8").toString("base64"));
    expect(code).not.toContain("openwrangler_r_frame_contract <- list()");
    expect(code).not.toContain("extensionPath");
    const dependencyCheck = code.lastIndexOf(".__ow_check_native_r_dependency(");
    expect(dependencyCheck).toBeGreaterThanOrEqual(0);
    expect(code.indexOf(".__ow_binding <-")).toBeGreaterThan(dependencyCheck);
    expect(code.indexOf("jsonlite::base64_dec")).toBeGreaterThan(dependencyCheck);
    expect(teardown).toContain(R_KERNEL_RUNTIME_BINDING);
    expect(teardown).toContain('exists("transport-owner-a", envir = .__ow_existing$transportOwners');
    expect(teardown).toContain("identical(.__ow_existing$bundleId");
    expect(teardown).toContain(".__ow_existing$agent$dispose()");
    expect(teardown).toContain("remove(list = .__ow_binding");
  });

  it("rejects incomplete and unexpected R runtime bundles", () => {
    expect(() => buildRKernelBootstrapCode({ "frame_contract.R": "" })).toThrow("incomplete");
    expect(() =>
      buildRKernelBootstrapCode({
        "frame_contract.R": "",
        "kernel_agent.R": ""
      })
    ).toThrow("incomplete");
    expect(() =>
      buildRKernelBootstrapCode({
        "frame_contract.R": "",
        "kernel_exports.R": "",
        "kernel_agent.R": "",
        "../escape.R": ""
      })
    ).toThrow("incomplete");
  });

  it("rejects an owner token that could alter generated R code", () => {
    expect(() => buildRKernelBootstrapCode(testRuntimeFiles(), 'owner"; rm(list = ls()); #')).toThrow(
      "owner token is invalid"
    );
    expect(() => buildRKernelTeardownCode(testRuntimeFiles(), "")).toThrow("owner token is invalid");
  });

  it.runIf(nativeRContracts)("reports a missing dependency with its environment and exact repair", () => {
    const result = runRDependencyCheck({
      packageName: "jsonlite",
      minimumVersion: "1.0",
      requiredExports: ["toJSON", "fromJSON", "base64_enc", "base64_dec"],
      namespaceAvailable: false,
      exports: []
    });

    expect(result.status, result.stderr).toBe(42);
    expect(result.stdout).toContain("openwrangler_native_r_dependency_error");
    expect(result.stdout).toContain("jsonlite is not installed");
    expect(result.stdout).toContain("jsonlite >= 1.0");
    expect(result.stdout).toContain("selected R kernel environment (R 4.5.0 at /selected/R)");
    expect(result.stdout).toContain("Install it with install.packages('jsonlite')");
    expect(JSON.parse(result.stdout.split("\n").at(-1)!)).toEqual([
      { packageName: "jsonlite", minimumVersion: "1.0", namespaceAvailable: false }
    ]);
  });

  it.runIf(nativeRContracts)("rejects an old dependency with missing public capabilities", () => {
    const result = runRDependencyCheck({
      packageName: "jsonlite",
      minimumVersion: "1.0",
      requiredExports: ["toJSON", "fromJSON", "base64_enc", "base64_dec"],
      namespaceAvailable: true,
      observedVersion: "0.9.22",
      exports: ["toJSON", "fromJSON"]
    });

    expect(result.status, result.stderr).toBe(42);
    expect(result.stdout).toContain("installed but incompatible");
    expect(result.stdout).toContain("Observed version: 0.9.22");
    expect(result.stdout).toContain("jsonlite >= 1.0");
    expect(result.stdout).toContain("Missing exported: base64_enc, base64_dec");
    expect(result.stdout).toContain("Install it with install.packages('jsonlite')");
    expect(JSON.parse(result.stdout.split("\n").at(-1)!)).toEqual([
      {
        packageName: "jsonlite",
        minimumVersion: "1.0",
        observedVersion: "0.9.22",
        namespaceAvailable: true,
        missingExports: ["base64_enc", "base64_dec"]
      }
    ]);
  });

  it.runIf(nativeRContracts)("serializes dependency probe strings as JSON without optional packages", () => {
    const codePoints = [...Array.from({ length: 31 }, (_, index) => index + 1), 34, 92, 233, 0x2028, 0x1f600];
    const result = spawnSync(rscript, ["--vanilla", "-"], {
      encoding: "utf8",
      input: `${buildRDependencySerializationCode()}
base::cat(.__ow_dependency_json_string(base::intToUtf8(base::c(${codePoints.join(",")}))), "\\n", sep = "")
base::cat(.__ow_dependency_json_string(""), "\\n", sep = "")
base::cat(.__ow_dependency_requirements_json(base::list()), "\\n", sep = "")
base::cat(.__ow_dependency_requirements_json(base::list(base::list(packageName = "clock", namespaceAvailable = FALSE))))
`,
      timeout: 30_000,
      maxBuffer: 64 * 1_024
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split("\n").map((line) => JSON.parse(line))).toEqual([
      String.fromCodePoint(...codePoints),
      "",
      [],
      [{ packageName: "clock", namespaceAvailable: false }]
    ]);
  });

  it.runIf(nativeRContracts)("accepts each dependency at its exact version floor", () => {
    const jsonlite = runRDependencyCheck({
      packageName: "jsonlite",
      minimumVersion: "1.0",
      requiredExports: ["toJSON", "fromJSON", "base64_enc", "base64_dec"],
      namespaceAvailable: true,
      observedVersion: "1.0",
      exports: ["toJSON", "fromJSON", "base64_enc", "base64_dec"]
    });
    const rlang = runRDependencyCheck({
      packageName: "rlang",
      minimumVersion: "0.4.5",
      requiredExports: ["env_binding_are_lazy"],
      namespaceAvailable: true,
      observedVersion: "0.4.5",
      exports: ["env_binding_are_lazy"]
    });

    expect(jsonlite.status, jsonlite.stderr).toBe(0);
    expect(jsonlite.stdout).toBe("accepted");
    expect(rlang.status, rlang.stderr).toBe(0);
    expect(rlang.stdout).toBe("accepted");
  });

  it.runIf(nativeRContracts)("checks the loaded namespace version after an in-place upgrade", () => {
    const result = runRLoadedNamespaceUpgradeCheck();

    expect(result.status, result.stderr).toBe(42);
    expect(result.stdout).toContain("installed but incompatible");
    expect(result.stdout).toContain("Observed version: 0.4.4");
    expect(result.stdout).toContain("owversionfixture >= 0.4.5");
  });
});
