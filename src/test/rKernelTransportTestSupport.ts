import { spawnSync } from "node:child_process";
import type { Jupyter, Kernel, KernelStatus } from "@vscode/jupyter-extension";
import * as vscode from "vscode";
import { vi } from "vitest";
import { type RKernelByExampleStep } from "../extension/r/rRuntimeProtocol";
import { R_KERNEL_TRANSPORT_VERSION, type LegacyRKernelRequest as RKernelRequest } from "./rKernelProtocolTestCompat";
import {
  buildRDependencyCheckFunctionCode,
  buildRDependencySerializationCode
} from "../extension/r/rDependencyRequirements";
import { RKernelSessionTransport } from "../extension/r/rKernelTransport";
import type { RNotebookKernelSelectionBinding } from "../extension/r/rNotebookVariableDiscovery";

export const sessionId = "11111111-1111-4111-8111-111111111111";
export const openRequestId = "22222222-2222-4222-8222-222222222222";
export const pageRequestId = "33333333-3333-4333-8333-333333333333";
export const closeRequestId = "44444444-4444-4444-8444-444444444444";
export const summaryRequestId = "55555555-5555-4555-8555-555555555555";
export const statsRequestId = "66666666-6666-4666-8666-666666666666";
export const valuesRequestId = "77777777-7777-4777-8777-777777777777";
export const previewRequestId = "88888888-8888-4888-8888-888888888888";
export const applyRequestId = "99999999-9999-4999-8999-999999999999";
export const discardRequestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const undoRequestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const inspectRequestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const inspectOutputRequestId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const inspectSecondPageRequestId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
export const exportRequestId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
export const exportChunkRequestId = "12345678-1234-4234-8234-1234567890ab";
export const exportCloseRequestId = "23456789-2345-4345-8345-234567890abc";
export const exportSecondChunkRequestId = "34567890-3456-4456-8456-34567890abcd";
export const exportId = "01234567-89ab-4cde-8fab-0123456789ab";
export const rscript = process.env.RSCRIPT ?? "Rscript";
export const nativeRContracts = process.env.OPEN_WRANGLER_R_CONTRACT_TESTS === "1";

export function testRuntimeFiles(): Readonly<Record<string, string>> {
  return {
    "frame_profiling.R": "openwrangler_r_frame_profiling_attach <- function(envir) invisible(NULL)\n",
    "frame_transforms.R": "openwrangler_r_frame_transforms_attach <- function(envir) invisible(NULL)\n",
    "frame_transforms_reshape.R": "openwrangler_r_frame_transforms_reshape_attach <- function(envir) invisible(NULL)\n",
    "frame_contract_views.R": "openwrangler_r_frame_contract_views_attach <- function(envir) invisible(NULL)\n",
    "frame_contract_operations.R":
      "openwrangler_r_frame_contract_operations_attach <- function(envir) invisible(NULL)\n",
    "frame_export.R": "openwrangler_r_frame_export_attach <- function(envir) invisible(NULL)\n",
    "frame_contract.R": "openwrangler_r_frame_contract <- list()\n",
    "kernel_exports.R": "openwrangler_r_kernel_exports <- list()\n",
    "operation_catalog_generated.R": "openwrangler_r_operation_catalog_attach <- function(envir) invisible(NULL)\n",
    "expression_ir.R": "openwrangler_r_expression_ir_attach <- function(envir) invisible(NULL)\n",
    "kernel_file_io.R": "openwrangler_r_kernel_file_io_attach <- function(envir) invisible(NULL)\n",
    "kernel_codegen_helpers.R": "openwrangler_r_kernel_codegen_helpers_attach <- function(envir) invisible(NULL)\n",
    "kernel_codegen.R": "openwrangler_r_kernel_codegen_attach <- function(envir) invisible(NULL)\n",
    "kernel_by_example.R": "openwrangler_r_kernel_by_example_attach <- function(envir) invisible(NULL)\n",
    "kernel_decode.R": "openwrangler_r_kernel_decode_attach <- function(envir) invisible(NULL)\n",
    "kernel_bind.R": "openwrangler_r_kernel_bind_attach <- function(envir) invisible(NULL)\n",
    "kernel_apply.R": "openwrangler_r_kernel_apply_attach <- function(envir) invisible(NULL)\n",
    "kernel_wire.R": "openwrangler_r_kernel_wire_attach <- function(envir) invisible(NULL)\n",
    "kernel_session.R": "openwrangler_r_kernel_session_attach <- function(envir) invisible(NULL)\n",
    "kernel_agent.R": "openwrangler_r_kernel_agent <- list()\n"
  };
}

export function openRequest(): RKernelRequest & { readonly kind: "openSession" } {
  return {
    transportVersion: R_KERNEL_TRANSPORT_VERSION,
    requestId: openRequestId,
    kind: "openSession",
    payload: { library: "base", sessionId, variableName: "frame", page: pageWindow() }
  };
}

export function pageWindow(sorts: readonly ReturnType<typeof sortRule>[] = []) {
  return {
    rowOffset: 0,
    rowLimit: 100,
    columnOffset: 0,
    columnLimit: 100,
    view: { filters: [], sorts }
  } as const;
}

export function emptyView() {
  return { filters: [], sorts: [] } as const;
}

export function sortRule() {
  return { column: { id: "r:c:0", name: "value" }, direction: "asc", nulls: "last" } as const;
}

export function longDerivedColumnId() {
  const id = `c:step:${"x".repeat(130)}:0`;
  if (Buffer.byteLength(id, "utf8") <= 128) throw new Error("long derived-column fixture is too short");
  return id;
}

export function renameStep() {
  return {
    id: "rename-step",
    kind: "renameColumn",
    params: { column: { id: "r:c:0", name: "value" }, newName: "renamed value" }
  } as const;
}

export function byExampleStep(): RKernelByExampleStep {
  return {
    id: "by-example-step",
    kind: "byExample",
    params: {
      sourceColumns: [{ id: "r:c:0", name: "value" }],
      newColumn: "derived value",
      examples: [
        { inputs: [1], output: 1 },
        { inputs: [2], output: 2 }
      ]
    }
  };
}

export function minimalRenameDiff() {
  return {
    addedRows: 0,
    removedRows: 0,
    addedColumns: [],
    removedColumns: [],
    changedCells: 0,
    cells: [],
    truncated: false
  } as const;
}

export function minimalFramePage() {
  return {
    contractVersion: 7,
    dataframeFlavor: "r.data.frame",
    shape: { rows: 1, columns: 1 },
    frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
    schema: [
      {
        id: "r:c:0",
        name: "value",
        position: 0,
        rawType: "integer",
        type: "integer",
        nullable: false,
        semantics: { kind: "integer", storageMode: "integer", classes: ["integer"] }
      }
    ],
    page: {
      offset: 0,
      limit: 100,
      totalRows: 1,
      columnOffset: 0,
      columnLimit: 100,
      columnIds: ["r:c:0"],
      rows: [
        {
          id: "r:r:0",
          rowNumber: 0,
          values: [{ kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false }]
        }
      ]
    }
  } as const;
}

export function minimalByExampleFramePage() {
  const frame = structuredClone(minimalFramePage()) as unknown as {
    shape: { rows: number; columns: number };
    schema: Array<Record<string, unknown>>;
    page: { columnIds: string[]; rows: Array<{ values: unknown[] }> };
  };
  frame.shape.columns = 2;
  frame.schema.push({
    ...frame.schema[0],
    id: "c:step:by-example-step:0",
    name: "derived value",
    position: 1
  });
  frame.page.columnIds.push("c:step:by-example-step:0");
  frame.page.rows[0]?.values.push({ kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false });
  return frame;
}

export function inspectionWirePage<T extends Readonly<{ schema: unknown }>>(frame: T): Omit<T, "schema"> {
  const { schema: _schema, ...wirePage } = frame;
  return wirePage;
}

export function minimalCloneFramePage() {
  const frame = structuredClone(minimalFramePage()) as unknown as {
    shape: { rows: number; columns: number };
    schema: Array<Record<string, unknown>>;
    page: { columnIds: string[]; rows: Array<{ values: unknown[] }> };
  };
  frame.shape.columns = 2;
  frame.schema.push({
    ...frame.schema[0],
    id: "c:step:clone-step:0",
    name: "value copy",
    position: 1
  });
  frame.page.columnIds.push("c:step:clone-step:0");
  frame.page.rows[0]?.values.push({ kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false });
  return frame;
}

export function minimalTextLengthFramePage() {
  const frame = structuredClone(minimalFramePage()) as unknown as {
    shape: { rows: number; columns: number };
    schema: Array<Record<string, unknown>>;
    page: { columnIds: string[]; rows: Array<{ values: unknown[] }> };
  };
  frame.shape.columns = 2;
  frame.schema.push({
    id: "c:step:text-length-step:0",
    name: "value length",
    position: 1,
    rawType: "integer",
    type: "integer",
    nullable: false,
    semantics: { kind: "integer", storageMode: "integer", classes: ["integer"] }
  });
  frame.page.columnIds.push("c:step:text-length-step:0");
  frame.page.rows[0]?.values.push({ kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false });
  return frame;
}

export function minimalLowerFramePage() {
  return {
    contractVersion: 7,
    dataframeFlavor: "r.data.frame",
    shape: { rows: 1, columns: 1 },
    frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
    schema: [
      {
        id: "r:c:0",
        name: "value",
        position: 0,
        rawType: "character",
        type: "string",
        nullable: false,
        semantics: { kind: "character", storageMode: "character", classes: ["character"] }
      }
    ],
    page: {
      offset: 0,
      limit: 100,
      totalRows: 1,
      columnOffset: 0,
      columnLimit: 100,
      columnIds: ["r:c:0"],
      rows: [
        {
          id: "r:r:0",
          rowNumber: 0,
          values: [{ kind: "string", raw: "mixed", display: "mixed", isNull: false, isNaN: false }]
        }
      ]
    }
  } as const;
}

export function minimalCastFloatFramePage() {
  return {
    contractVersion: 7,
    dataframeFlavor: "r.data.frame",
    shape: { rows: 1, columns: 1 },
    frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
    schema: [
      {
        id: "r:c:0",
        name: "value",
        position: 0,
        rawType: "double",
        type: "float",
        nullable: false,
        semantics: { kind: "double", storageMode: "double", classes: ["numeric"] }
      }
    ],
    page: {
      offset: 0,
      limit: 100,
      totalRows: 1,
      columnOffset: 0,
      columnLimit: 100,
      columnIds: ["r:c:0"],
      rows: [
        {
          id: "r:r:0",
          rowNumber: 0,
          values: [{ kind: "number", raw: "1", display: "1", isNull: false, isNaN: false }]
        }
      ]
    }
  } as const;
}

export function minimalProjectedLowerFramePage() {
  const frame = structuredClone(minimalLowerFramePage()) as unknown as {
    shape: { rows: number; columns: number };
    schema: Array<Record<string, unknown>>;
    page: { columnLimit: number };
  };
  frame.shape.columns = 2;
  frame.schema.push({ ...frame.schema[0], id: "r:c:1", name: "other", position: 1 });
  frame.page.columnLimit = 1;
  return frame;
}

export function minimalSummary() {
  const exact = { kind: "integer", raw: 1, display: "1", isNull: false, isNaN: false } as const;
  return {
    columnId: "r:c:0",
    column: "value",
    type: "integer",
    rawType: "integer",
    totalCount: 1,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 1,
    numeric: { min: 1, max: 1, mean: 1, median: 1, exactMin: exact, exactMax: exact },
    visualization: { kind: "numeric", bins: [{ min: 1, max: 1, count: 1 }] },
    topValues: [{ value: "1", count: 1 }]
  } as const;
}

export function minimalDatasetStats() {
  return {
    missingCells: 0,
    missingRows: 0,
    duplicateRows: 0,
    missingValuesByColumn: [{ column: "value", count: 0 }]
  } as const;
}

export function minimalColumnValue() {
  return {
    value: "1",
    count: 1,
    selectionValue: {
      kind: "typedSelection",
      version: 1,
      columnType: "integer",
      cell: { kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false }
    }
  } as const;
}

export function response(request: RKernelRequest, body: Record<string, unknown>) {
  const exportFormats =
    request.kind === "openSession" && body.kind === "page" ? { library: "base" as const, exportFormats: ["csv"] } : {};
  return { transportVersion: R_KERNEL_TRANSPORT_VERSION, requestId: request.requestId, ...exportFormats, ...body };
}

export function canonicalTestResponse(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if ("protocolVersion" in record && "response" in record) return record;
  const { transportVersion, requestId, ...body } = record;
  return { protocolVersion: transportVersion, requestId, response: body };
}

export function createTransport(
  document: vscode.NotebookDocument,
  ids: readonly string[],
  verifiedSelection?: RNotebookKernelSelectionBinding
): RKernelSessionTransport {
  let index = 0;
  return new RKernelSessionTransport(
    { extensionPath: process.cwd() } as vscode.ExtensionContext,
    document,
    () => {
      const id = ids[index++];
      if (!id) throw new Error("The test exhausted its deterministic IDs.");
      return id;
    },
    "test-owner",
    verifiedSelection
  );
}

export function mappedSessions(transport: RKernelSessionTransport): ReadonlyMap<string, Kernel> {
  return (transport as unknown as { sessionKernels: ReadonlyMap<string, Kernel> }).sessionKernels;
}

export function invalidateCurrentKernel(transport: RKernelSessionTransport): void {
  (transport as unknown as { invalidateKernel(): void }).invalidateKernel();
}

export function cleanupAttempts(
  transport: RKernelSessionTransport,
  kernel: Kernel
): ReadonlyMap<string, Promise<boolean>> | undefined {
  return (
    transport as unknown as {
      cleanupAttempts: WeakMap<Kernel, ReadonlyMap<string, Promise<boolean>>>;
    }
  ).cleanupAttempts.get(kernel);
}

export interface ControlledRKernel {
  readonly kernel: Kernel;
  bootstrapExecutions(): number;
  teardownExecutions(): number;
  dispatchExecutions(): number;
  executionTokens(): readonly vscode.CancellationToken[];
  statusListenerCount(): number;
  setStatus(status: KernelStatus): void;
}

export function controlledRKernel(
  respond: (request: RKernelRequest) => unknown | Promise<unknown>,
  language = "r",
  bootstrapOutput: () => AsyncIterable<unknown> = emptyOutput,
  teardownOutput: () => AsyncIterable<unknown> = emptyOutput
): ControlledRKernel {
  let bootstrapExecutions = 0;
  let teardownExecutions = 0;
  let dispatchExecutions = 0;
  let status: KernelStatus = "idle";
  const listeners = new Set<(status: KernelStatus) => unknown>();
  const tokens: vscode.CancellationToken[] = [];
  const kernel = {
    language,
    get status() {
      return status;
    },
    onDidChangeStatus(listener: (next: KernelStatus) => unknown) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    executeCode(code: string, token: vscode.CancellationToken) {
      tokens.push(token);
      if (!code.includes("__OPEN_WRANGLER_R_START_")) {
        if (code.includes("remove(list = .__ow_binding")) {
          teardownExecutions += 1;
          return teardownOutput();
        }
        bootstrapExecutions += 1;
        return bootstrapOutput();
      }
      dispatchExecutions += 1;
      return rKernelOutput(code, respond);
    }
  } as unknown as Kernel;
  return {
    kernel,
    bootstrapExecutions: () => bootstrapExecutions,
    teardownExecutions: () => teardownExecutions,
    dispatchExecutions: () => dispatchExecutions,
    executionTokens: () => tokens,
    statusListenerCount: () => listeners.size,
    setStatus(next) {
      status = next;
      for (const listener of [...listeners]) listener(next);
    }
  };
}

export async function* emptyOutput(): AsyncIterable<unknown> {}

async function* rKernelOutput(
  code: string,
  respond: (request: RKernelRequest) => unknown | Promise<unknown>
): AsyncIterable<unknown> {
  const marker = code.match(/__OPEN_WRANGLER_R_START_([a-f0-9]{32})__/)?.[1];
  const payload = code.match(/\.__ow_payload <- rawToChar\(jsonlite::base64_dec\("([A-Za-z0-9+/=]+)"\)\)/u)?.[1];
  if (!marker || !payload) throw new Error("The R kernel test could not decode the dispatch frame.");
  const encoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as {
    protocolVersion: number;
    requestId: string;
    request: { kind: string; [key: string]: unknown };
  };
  const { kind, ...requestPayload } = encoded.request;
  const request = {
    transportVersion: encoded.protocolVersion,
    requestId: encoded.requestId,
    kind,
    payload: requestPayload
  } as RKernelRequest;
  const result = await respond(request);
  yield {
    text: [
      `__OPEN_WRANGLER_R_START_${marker}__`,
      JSON.stringify(canonicalTestResponse(result)),
      `__OPEN_WRANGLER_R_END_${marker}__`
    ].join("\n")
  };
}

export function mockKernel(kernel: Kernel, getKernel: () => Promise<Kernel | undefined> = async () => kernel): Jupyter {
  const jupyter = { kernels: { getKernel } } as unknown as Jupyter;
  vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({ activate: async () => jupyter } as never);
  return jupyter;
}

export function selectionBinding(
  document: vscode.NotebookDocument,
  jupyter: Jupyter,
  kernel: Kernel,
  dataframeFlavor: "r.data.frame" | "r.tibble" | "r.data.table" = "r.data.frame",
  isInvalidated: () => boolean = () => false
): RNotebookKernelSelectionBinding {
  return {
    notebook: document,
    jupyter,
    kernel,
    variable: { name: "frame", backend: "r", dataframeFlavor },
    isInvalidated,
    dispose: vi.fn()
  };
}

export function notebookDocument(): vscode.NotebookDocument {
  return { uri: vscode.Uri.file("/workspace/r-notebook.ipynb"), isClosed: false } as vscode.NotebookDocument;
}

export function setOpenNotebookDocuments(...documents: vscode.NotebookDocument[]): void {
  Object.defineProperty(vscode.workspace, "notebookDocuments", { configurable: true, value: documents });
}

export function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

export function cancellationSource(): {
  readonly token: {
    readonly isCancellationRequested: boolean;
    onCancellationRequested(listener: () => void): { dispose(): void };
  };
  cancel(): void;
} {
  let cancelled = false;
  const listeners = new Set<() => void>();
  return {
    token: {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested(listener) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      }
    },
    cancel() {
      cancelled = true;
      for (const listener of listeners) listener();
    }
  };
}

export interface RDependencyCheckInput {
  readonly packageName: "jsonlite" | "rlang";
  readonly minimumVersion: string;
  readonly requiredExports: readonly string[];
  readonly namespaceAvailable: boolean;
  readonly observedVersion?: string;
  readonly exports: readonly string[];
}

export function runRDependencyCheck(input: RDependencyCheckInput) {
  const requiredExports = rCharacterVector(input.requiredExports);
  const exports = rCharacterVector(input.exports);
  const observedVersion = input.observedVersion ? JSON.stringify(input.observedVersion) : "NULL";
  const script = `
${buildRDependencyCheckFunctionCode()}
${buildRDependencySerializationCode()}
base::tryCatch({
  .__ow_validate_native_r_dependency(
    base::list(
      package = ${JSON.stringify(input.packageName)},
      minimum = ${JSON.stringify(input.minimumVersion)},
      exports = ${requiredExports}
    ),
    "the selected R kernel environment (R 4.5.0 at /selected/R)",
    ${input.namespaceAvailable ? "TRUE" : "FALSE"},
    ${observedVersion},
    ${exports}
  )
  base::cat("accepted", sep = "")
}, error = function(.__ow_error) {
  base::cat(base::class(.__ow_error)[[1L]], "\\n", base::conditionMessage(.__ow_error), sep = "")
  base::cat("\\n", .__ow_dependency_requirements_json(.__ow_error$requirements), sep = "")
  base::quit(status = 42L)
})
`;
  return spawnSync(rscript, ["--vanilla", "-"], {
    encoding: "utf8",
    input: script,
    timeout: 30_000,
    maxBuffer: 64 * 1_024
  });
}

export function runRLoadedNamespaceUpgradeCheck() {
  const script = `
${buildRDependencyCheckFunctionCode()}
.__ow_fixture_root <- base::tempfile("ow-r-dependency-")
base::dir.create(.__ow_fixture_root, mode = "0700")
.__ow_source <- base::file.path(.__ow_fixture_root, "owversionfixture")
.__ow_library <- base::file.path(.__ow_fixture_root, "library")
base::dir.create(base::file.path(.__ow_source, "R"), recursive = TRUE)
base::dir.create(.__ow_library)
.__ow_description <- function(.__ow_version) base::c(
  "Package: owversionfixture",
  base::sprintf("Version: %s", .__ow_version),
  "Title: Open Wrangler Version Fixture",
  "Description: Exercises loaded namespace version handling.",
  "Authors@R: person('Open', 'Wrangler', email = 'open@example.invalid', role = c('aut', 'cre'))",
  "License: MIT"
)
base::writeLines(.__ow_description("0.4.4"), base::file.path(.__ow_source, "DESCRIPTION"))
base::writeLines("export(env_binding_are_lazy)", base::file.path(.__ow_source, "NAMESPACE"))
base::writeLines(
  "env_binding_are_lazy <- function(...) TRUE",
  base::file.path(.__ow_source, "R", "fixture.R")
)
.__ow_install <- function() utils::install.packages(
  .__ow_source,
  lib = .__ow_library,
  repos = NULL,
  type = "source",
  quiet = TRUE,
  INSTALL_opts = base::c("--no-byte-compile", "--no-help", "--no-demo")
)
base::tryCatch({
  .__ow_install()
  base::.libPaths(base::c(.__ow_library, base::.libPaths()))
  base::stopifnot(base::requireNamespace("owversionfixture", quietly = TRUE))
  base::writeLines(.__ow_description("0.4.5"), base::file.path(.__ow_source, "DESCRIPTION"))
  .__ow_install()
  base::stopifnot(
    base::identical(base::as.character(base::getNamespaceVersion("owversionfixture")), "0.4.4"),
    base::identical(base::as.character(utils::packageVersion("owversionfixture")), "0.4.5")
  )
  .__ow_check_native_r_dependency(
    base::list(
      package = "owversionfixture",
      minimum = "0.4.5",
      exports = base::c("env_binding_are_lazy")
    ),
    "the selected R kernel environment"
  )
  base::cat("accepted", sep = "")
}, error = function(.__ow_error) {
  base::cat(base::class(.__ow_error)[[1L]], "\\n", base::conditionMessage(.__ow_error), sep = "")
  base::quit(status = 42L)
})
`;
  return spawnSync(rscript, ["--vanilla", "-"], {
    encoding: "utf8",
    input: script,
    timeout: 30_000,
    maxBuffer: 64 * 1_024
  });
}

export function rCharacterVector(values: readonly string[]): string {
  return values.length === 0
    ? "base::character()"
    : `base::c(${values.map((value) => JSON.stringify(value)).join(", ")})`;
}
