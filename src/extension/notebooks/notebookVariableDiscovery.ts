import { randomUUID } from "node:crypto";
import type { Jupyter, Kernel } from "@vscode/jupyter-extension";
import * as vscode from "vscode";
import type { DataBackend } from "../../shared/protocol";
import { hasExactKeys } from "../../shared/runtimeGuards";
import { DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS } from "../configuration";
import { buildNotebookExecutionCode } from "./notebookExecutionScope";
import { KernelGenerationBinding, withKernelTimeout } from "./kernelLifecycle";
import { isSoleOpenNotebookDocument } from "./notebookProvenance";
import { captureSessionSourceFiles } from "../sessionOrigin";
import type { SessionSourceProtection } from "../files/safeFileExport";
const DISCOVERY_PROTOCOL_VERSION = 1;
const MAX_DISCOVERY_VARIABLES = 256;
const MAX_DISCOVERY_SCANNED_VARIABLES = 4_096;
const MAX_DISCOVERY_NAME_CHARACTERS = 128;
const MAX_DISCOVERY_OUTPUT_BYTES = 64 * 1024;
const MAX_DISCOVERY_OUTPUTS = 128;
const MAX_DISCOVERY_OUTPUT_ITEMS = 256;

const NOTEBOOK_VARIABLE_TYPES = {
  "pandas.DataFrame": { backend: "pandas", family: "Pandas", kind: "DataFrame" },
  "pandas.Series": { backend: "pandas", family: "Pandas", kind: "Series" },
  "pandas.core.frame.DataFrame": { backend: "pandas", family: "Pandas", kind: "DataFrame" },
  "pandas.core.series.Series": { backend: "pandas", family: "Pandas", kind: "Series" },
  "polars.dataframe.frame.DataFrame": { backend: "polars", family: "Polars", kind: "DataFrame" },
  "polars.lazyframe.frame.LazyFrame": { backend: "polars", family: "Polars", kind: "LazyFrame" },
  "polars.series.series.Series": { backend: "polars", family: "Polars", kind: "Series" },
  "_duckdb.DuckDBPyRelation": { backend: "duckdb", family: "DuckDB", kind: "DuckDBPyRelation" },
  "duckdb.duckdb.DuckDBPyRelation": { backend: "duckdb", family: "DuckDB", kind: "DuckDBPyRelation" }
} as const satisfies Record<string, { backend: DataBackend; family: string; kind: string }>;

export type NotebookVariableType = keyof typeof NOTEBOOK_VARIABLE_TYPES;

export interface NotebookVariableDescriptor {
  readonly name: string;
  readonly type: NotebookVariableType;
  readonly backend: DataBackend;
}

export interface NotebookVariableDiscovery {
  readonly variables: readonly NotebookVariableDescriptor[];
  readonly truncated: boolean;
}

interface NotebookDiscoveryOrigin {
  readonly sourceProtection: SessionSourceProtection;
  readonly notebook: vscode.NotebookDocument;
  readonly api: Jupyter;
  readonly binding: KernelGenerationBinding<Kernel>;
}

const discoveryOrigins = new WeakMap<object, NotebookDiscoveryOrigin>();

export function notebookDiscoverySourceProtection(discovery: object): SessionSourceProtection {
  return discoveryOrigins.get(discovery)?.sourceProtection ?? Object.freeze({ available: false });
}

export function disposeNotebookVariableDiscovery(discovery: object): void {
  discoveryOrigins.get(discovery)?.binding.dispose();
  discoveryOrigins.delete(discovery);
}

export async function bindDiscoveredNotebookVariable(
  notebook: vscode.NotebookDocument,
  discovery: NotebookVariableDiscovery,
  variable: NotebookVariableDescriptor
): Promise<KernelGenerationBinding<Kernel>> {
  const origin = discoveryOrigins.get(discovery);
  if (!origin || origin.notebook !== notebook || !discovery.variables.includes(variable)) {
    throw new NotebookVariableDiscoveryError(
      "The selected dataframe no longer belongs to this variable list. Refresh it and try again."
    );
  }
  await assertDiscoveryKernelCurrent(origin);
  // The open owns its own subscription, so retiring a picker or cache cannot retire its session.
  const binding = new KernelGenerationBinding(origin.binding.kernel);
  if (!origin.binding.isValid() || !binding.isValid()) {
    binding.dispose();
    throw changedDiscoveryKernel();
  }
  return binding;
}

async function assertDiscoveryKernelCurrent(origin: NotebookDiscoveryOrigin): Promise<void> {
  assertNotebookProvenance(origin.notebook);
  if (!origin.binding.isValid()) throw changedDiscoveryKernel();
  const selected = await revalidateAfter(origin.api.kernels.getKernel(origin.notebook.uri), origin.notebook);
  if (!origin.binding.isValid() || selected !== origin.binding.kernel) throw changedDiscoveryKernel();
}

function changedDiscoveryKernel(): NotebookVariableDiscoveryError {
  return new NotebookVariableDiscoveryError(
    "The selected Python notebook kernel changed after its variables were discovered. Refresh the list and try again."
  );
}

export interface DuckDBNotebookConnections {
  readonly isDuckDB: boolean;
  readonly names: readonly string[];
  readonly truncated: boolean;
}

export async function discoverDuckDBNotebookConnections(
  kernel: Kernel,
  notebook: vscode.NotebookDocument,
  variableName: string
): Promise<DuckDBNotebookConnections> {
  const marker = randomUUID().replaceAll("-", "");
  const tokenSource = new vscode.CancellationTokenSource();
  try {
    assertNotebookProvenance(notebook);
    const output = kernel.executeCode(buildDuckDBConnectionDiscoveryCode(marker, variableName), tokenSource.token);
    const text = await collectBoundedKernelText(
      output,
      notebook,
      "Open Wrangler could not inspect DuckDB connection names in the selected notebook kernel."
    );
    return parseDuckDBConnectionDiscoveryOutput(text, marker);
  } finally {
    tokenSource.dispose();
  }
}

export function buildDuckDBConnectionDiscoveryCode(marker: string, variableName: string): string {
  if (!/^[a-f0-9]{32}$/.test(marker) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variableName)) {
    throw new Error("DuckDB connection discovery requires a marker and a Python variable name.");
  }
  return buildNotebookExecutionCode(`
import json as __ow_json
import sys as __ow_sys
from openwrangler_runtime.session_source import resolve_notebook_variable as __ow_resolve
__ow_value = __ow_resolve({"variableName": ${JSON.stringify(variableName)}})
__ow_duckdb = __ow_sys.modules.get("duckdb")
__ow_relation_type = None if __ow_duckdb is None else __ow_duckdb.__dict__.get("DuckDBPyRelation")
__ow_connection_type = None if __ow_duckdb is None else __ow_duckdb.__dict__.get("DuckDBPyConnection")
__ow_is_duckdb = isinstance(__ow_relation_type, type) and isinstance(__ow_value, __ow_relation_type)
__ow_names = []
__ow_truncated = False
if __ow_is_duckdb and isinstance(__ow_connection_type, type):
    for __ow_index, (__ow_name, __ow_candidate) in enumerate(__ow_user_ns.items()):
        if __ow_index >= ${MAX_DISCOVERY_SCANNED_VARIABLES}:
            __ow_truncated = True
            break
        if (
            isinstance(__ow_name, str)
            and 0 < len(__ow_name) <= ${MAX_DISCOVERY_NAME_CHARACTERS}
            and __ow_name.isascii() and __ow_name.isidentifier()
            and isinstance(__ow_candidate, __ow_connection_type)
        ):
            if len(__ow_names) >= ${MAX_DISCOVERY_VARIABLES}:
                __ow_truncated = True
                break
            __ow_names.append(__ow_name)
print("__OPEN_WRANGLER_DUCKDB_CONNECTIONS_START_${marker}__")
print(__ow_json.dumps({"isDuckDB": __ow_is_duckdb, "names": sorted(__ow_names), "truncated": __ow_truncated},
    ensure_ascii=True, allow_nan=False, separators=(",", ":")))
print("__OPEN_WRANGLER_DUCKDB_CONNECTIONS_END_${marker}__")
`);
}

export function parseDuckDBConnectionDiscoveryOutput(output: string, marker: string): DuckDBNotebookConnections {
  if (!/^[a-f0-9]{32}$/.test(marker) || Buffer.byteLength(output, "utf8") > MAX_DISCOVERY_OUTPUT_BYTES) {
    throw oversizedDiscoveryResponse();
  }
  const start = `__OPEN_WRANGLER_DUCKDB_CONNECTIONS_START_${marker}__`;
  const end = `__OPEN_WRANGLER_DUCKDB_CONNECTIONS_END_${marker}__`;
  const startIndex = output.indexOf(start);
  const endIndex = output.indexOf(end);
  if (
    startIndex < 0 ||
    endIndex <= startIndex ||
    output.indexOf(start, startIndex + start.length) >= 0 ||
    output.indexOf(end, endIndex + end.length) >= 0
  )
    throw malformedDiscoveryResponse();
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(startIndex + start.length, endIndex).trim());
  } catch {
    throw malformedDiscoveryResponse();
  }
  if (
    !isPlainRecord(parsed) ||
    !hasExactKeys(parsed, ["isDuckDB", "names", "truncated"]) ||
    typeof parsed.isDuckDB !== "boolean" ||
    typeof parsed.truncated !== "boolean" ||
    !Array.isArray(parsed.names) ||
    parsed.names.length > MAX_DISCOVERY_VARIABLES ||
    (!parsed.isDuckDB && (parsed.names.length > 0 || parsed.truncated))
  )
    throw malformedDiscoveryResponse();
  const names: string[] = [];
  for (const name of parsed.names) {
    if (
      typeof name !== "string" ||
      name.length > MAX_DISCOVERY_NAME_CHARACTERS ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      (names.length > 0 && name <= names[names.length - 1]!)
    ) {
      throw malformedDiscoveryResponse();
    }
    names.push(name);
  }
  return { isDuckDB: parsed.isDuckDB, names, truncated: parsed.truncated };
}

export class NotebookVariableDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotebookVariableDiscoveryError";
  }
}

export async function discoverNotebookVariables(
  notebook: vscode.NotebookDocument,
  sourceProtection?: Promise<SessionSourceProtection>
): Promise<NotebookVariableDiscovery> {
  let origin: NotebookDiscoveryOrigin | undefined;
  try {
    const retained = await (sourceProtection ??
      captureSessionSourceFiles({ kind: "notebookVariable", label: "notebook", uri: notebook.uri.toString() }));
    origin = await resolvePythonNotebookDiscoveryOrigin(notebook, retained);
    await assertDiscoveryKernelCurrent(origin);
    const discovery = await revalidateAfter(executeDiscovery(origin.binding.kernel, notebook), notebook);
    await assertDiscoveryKernelCurrent(origin);
    discoveryOrigins.set(discovery, origin);
    return discovery;
  } catch (error) {
    origin?.binding.dispose();
    if (error instanceof NotebookVariableDiscoveryError) throw error;
    throw new NotebookVariableDiscoveryError(
      "Open Wrangler could not inspect dataframe variables in the selected notebook kernel."
    );
  }
}

export function notebookVariablePresentation(type: NotebookVariableType): {
  readonly backend: DataBackend;
  readonly family: string;
  readonly kind: string;
} {
  return NOTEBOOK_VARIABLE_TYPES[type];
}

async function executeDiscovery(kernel: Kernel, notebook: vscode.NotebookDocument): Promise<NotebookVariableDiscovery> {
  const marker = randomUUID().replaceAll("-", "");
  const tokenSource = new vscode.CancellationTokenSource();
  const completion = (async () => {
    // Jupyter implements token cancellation by interrupting the Python kernel,
    // which can disturb unrelated work. Discovery therefore uses a never-cancel
    // token and validates notebook provenance between every output item instead
    // of interrupting execution.
    const output = kernel.executeCode(buildNotebookVariableDiscoveryCode(marker), tokenSource.token);
    const text = await revalidateAfter(
      collectBoundedKernelText(
        output,
        notebook,
        "Open Wrangler could not inspect dataframe variables in the selected notebook kernel."
      ),
      notebook
    );
    return parseNotebookVariableDiscoveryOutput(text, marker);
  })().finally(() => {
    tokenSource.dispose();
  });
  void completion.catch(() => undefined);
  // This deadline bounds only the command's wait. The exact discovery
  // execution continues with its never-cancel token and its late output is
  // discarded after provenance validation.
  return withKernelTimeout(completion, DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS, () => undefined);
}

async function collectBoundedKernelText(
  output: ReturnType<Kernel["executeCode"]>,
  notebook: vscode.NotebookDocument,
  kernelErrorMessage: string
): Promise<string> {
  const chunks: string[] = [];
  let bytes = 0;
  let outputCount = 0;
  let itemCount = 0;
  let firstFailure: { readonly error: unknown } | undefined;
  const iterator = output[Symbol.asyncIterator]();
  while (true) {
    let next: IteratorResult<unknown>;
    try {
      next = await iterator.next();
    } catch (error) {
      firstFailure ??= { error };
      break;
    }

    if (!firstFailure) {
      try {
        // Validate the exact captured document after every await, including
        // the terminal iterator result. Once validation fails, keep draining
        // the dispatched iterator but never inspect or retain later output.
        assertNotebookProvenance(notebook);
        if (!next.done) {
          outputCount += 1;
          if (outputCount > MAX_DISCOVERY_OUTPUTS) {
            throw oversizedDiscoveryResponse();
          }
          if (!isKernelOutput(next.value)) {
            throw malformedDiscoveryResponse();
          }
          itemCount += next.value.items.length;
          if (next.value.items.length > MAX_DISCOVERY_OUTPUT_ITEMS || itemCount > MAX_DISCOVERY_OUTPUT_ITEMS) {
            throw oversizedDiscoveryResponse();
          }
          for (const item of next.value.items) {
            if (!isKernelOutputItem(item)) {
              throw malformedDiscoveryResponse();
            }
            if (item.mime === "application/vnd.code.notebook.error") {
              throw new NotebookVariableDiscoveryError(kernelErrorMessage);
            }
            if (!isKernelTextMime(item.mime)) continue;
            if (item.data.byteLength > MAX_DISCOVERY_OUTPUT_BYTES - bytes) {
              throw oversizedDiscoveryResponse();
            }
            const text = Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength).toString("utf8");
            bytes += Buffer.byteLength(text, "utf8");
            if (bytes > MAX_DISCOVERY_OUTPUT_BYTES) {
              throw oversizedDiscoveryResponse();
            }
            chunks.push(text);
          }
        }
      } catch (error) {
        firstFailure = { error };
        chunks.length = 0;
      }
    }

    if (next.done) break;
  }
  if (firstFailure) throw firstFailure.error;
  return chunks.join("");
}

export function parseNotebookVariableDiscoveryOutput(output: string, marker: string): NotebookVariableDiscovery {
  if (!/^[a-f0-9]{32}$/.test(marker) || Buffer.byteLength(output, "utf8") > MAX_DISCOVERY_OUTPUT_BYTES) {
    throw oversizedDiscoveryResponse();
  }

  const start = `__OPEN_WRANGLER_VARIABLES_START_${marker}__`;
  const end = `__OPEN_WRANGLER_VARIABLES_END_${marker}__`;
  const startIndex = output.indexOf(start);
  const endIndex = output.indexOf(end);
  if (
    startIndex < 0 ||
    endIndex <= startIndex ||
    output.indexOf(start, startIndex + start.length) >= 0 ||
    output.indexOf(end, endIndex + end.length) >= 0
  ) {
    throw malformedDiscoveryResponse();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(startIndex + start.length, endIndex).trim());
  } catch {
    throw malformedDiscoveryResponse();
  }
  if (
    !isPlainRecord(parsed) ||
    !hasExactKeys(parsed, ["protocolVersion", "truncated", "variables"]) ||
    parsed.protocolVersion !== DISCOVERY_PROTOCOL_VERSION ||
    typeof parsed.truncated !== "boolean" ||
    !Array.isArray(parsed.variables) ||
    parsed.variables.length > MAX_DISCOVERY_VARIABLES
  ) {
    throw malformedDiscoveryResponse();
  }

  const names = new Set<string>();
  let previousName: string | undefined;
  const variables = parsed.variables.map((value): NotebookVariableDescriptor => {
    if (
      !isPlainRecord(value) ||
      !hasExactKeys(value, ["backend", "name", "type"]) ||
      typeof value.name !== "string" ||
      value.name.length < 1 ||
      value.name.length > MAX_DISCOVERY_NAME_CHARACTERS ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.name) ||
      typeof value.type !== "string" ||
      !isNotebookVariableType(value.type) ||
      typeof value.backend !== "string" ||
      NOTEBOOK_VARIABLE_TYPES[value.type].backend !== value.backend ||
      (previousName !== undefined && value.name <= previousName) ||
      names.has(value.name)
    ) {
      throw malformedDiscoveryResponse();
    }
    names.add(value.name);
    previousName = value.name;
    return {
      name: value.name,
      type: value.type,
      backend: NOTEBOOK_VARIABLE_TYPES[value.type].backend
    };
  });
  return { variables, truncated: parsed.truncated };
}

export function buildNotebookVariableDiscoveryCode(marker: string): string {
  if (!/^[a-f0-9]{32}$/.test(marker)) {
    throw new Error("Notebook variable discovery marker must be 32 lowercase hexadecimal characters.");
  }
  return buildNotebookExecutionCode(`
def __ow_discover_variables_v1():
    import json as __ow_json
    import sys as __ow_sys
    __ow_specs = {
        ("pandas", "DataFrame"): ("pandas.DataFrame", "pandas"),
        ("pandas", "Series"): ("pandas.Series", "pandas"),
        ("pandas.core.frame", "DataFrame"): ("pandas.core.frame.DataFrame", "pandas"),
        ("pandas.core.series", "Series"): ("pandas.core.series.Series", "pandas"),
        ("polars.dataframe.frame", "DataFrame"): ("polars.dataframe.frame.DataFrame", "polars"),
        ("polars.lazyframe.frame", "LazyFrame"): ("polars.lazyframe.frame.LazyFrame", "polars"),
        ("polars.series.series", "Series"): ("polars.series.series.Series", "polars"),
        ("_duckdb", "DuckDBPyRelation"): ("_duckdb.DuckDBPyRelation", "duckdb"),
        ("duckdb.duckdb", "DuckDBPyRelation"): ("duckdb.duckdb.DuckDBPyRelation", "duckdb"),
    }
    __ow_variables = []
    __ow_truncated = False
    __ow_scanned = 0
    for __ow_name, __ow_value in __ow_user_ns.items():
        __ow_scanned += 1
        if __ow_scanned > ${MAX_DISCOVERY_SCANNED_VARIABLES}:
            __ow_truncated = True
            break
        if (
            not isinstance(__ow_name, str)
            or len(__ow_name) < 1
            or len(__ow_name) > ${MAX_DISCOVERY_NAME_CHARACTERS}
            or not __ow_name.isascii()
            or not __ow_name.isidentifier()
            or __ow_name.startswith("_")
        ):
            continue
        # A subclass is listed as the first supported class it inherits from.
        __ow_spec = None
        __ow_classes = getattr(type(__ow_value), "__mro__", None)
        for __ow_class in __ow_classes if isinstance(__ow_classes, tuple) else ():
            __ow_module_name = getattr(__ow_class, "__module__", None)
            __ow_type_name = getattr(__ow_class, "__name__", None)
            if not isinstance(__ow_module_name, str) or not isinstance(__ow_type_name, str):
                continue
            __ow_candidate = __ow_specs.get((__ow_module_name, __ow_type_name))
            __ow_module = __ow_sys.modules.get(__ow_module_name)
            __ow_module_namespace = getattr(__ow_module, "__dict__", None)
            if (
                __ow_candidate is not None
                and isinstance(__ow_module_namespace, dict)
                and __ow_module_namespace.get(__ow_type_name) is __ow_class
            ):
                __ow_spec = __ow_candidate
                break
        if __ow_spec is None:
            continue
        if len(__ow_variables) >= ${MAX_DISCOVERY_VARIABLES}:
            __ow_truncated = True
            break
        __ow_variables.append({"name": __ow_name, "type": __ow_spec[0], "backend": __ow_spec[1]})
    __ow_variables.sort(key=lambda __ow_item: __ow_item["name"])
    return __ow_json.dumps(
        {
            "protocolVersion": ${DISCOVERY_PROTOCOL_VERSION},
            "truncated": __ow_truncated,
            "variables": __ow_variables,
        },
        ensure_ascii=True,
        allow_nan=False,
        separators=(",", ":"),
        sort_keys=True,
    )

__ow_discovery_result_v1 = __ow_discover_variables_v1()
print("__OPEN_WRANGLER_VARIABLES_START_${marker}__")
print(__ow_discovery_result_v1)
print("__OPEN_WRANGLER_VARIABLES_END_${marker}__")
del __ow_discovery_result_v1
del __ow_discover_variables_v1
`);
}

async function resolvePythonNotebookDiscoveryOrigin(
  notebook: vscode.NotebookDocument,
  sourceProtection: SessionSourceProtection
): Promise<NotebookDiscoveryOrigin> {
  assertNotebookProvenance(notebook);
  if (!vscode.workspace.isTrusted) {
    throw new NotebookVariableDiscoveryError("Trust this workspace before Open Wrangler inspects a notebook kernel.");
  }

  const extension = vscode.extensions.getExtension<Jupyter>("ms-toolsai.jupyter");
  if (!extension) {
    throw new NotebookVariableDiscoveryError(
      "Install or enable the VS Code Jupyter extension to inspect live notebook dataframes."
    );
  }

  const api = await revalidateAfter(extension.activate(), notebook);
  if (!isJupyterApi(api)) {
    throw new NotebookVariableDiscoveryError("Open Wrangler could not access the public Jupyter kernel API.");
  }
  const kernel = await revalidateAfter(api.kernels.getKernel(notebook.uri), notebook);
  if (!isKernel(kernel)) {
    throw new NotebookVariableDiscoveryError(
      "Open Wrangler could not access the selected Jupyter kernel for this notebook."
    );
  }
  if (kernel.language.toLowerCase() !== "python") {
    throw new NotebookVariableDiscoveryError(
      `Open Wrangler requires a Python notebook kernel; the selected kernel uses ${kernel.language}.`
    );
  }
  return { notebook, api, binding: new KernelGenerationBinding(kernel), sourceProtection };
}

function assertNotebookProvenance(notebook: vscode.NotebookDocument): void {
  if (!isSoleOpenNotebookDocument(notebook)) {
    throw new NotebookVariableDiscoveryError("The originating notebook is no longer open. Reopen it and try again.");
  }
}

async function revalidateAfter<T>(value: PromiseLike<T>, notebook: vscode.NotebookDocument): Promise<T> {
  const result = await value;
  assertNotebookProvenance(notebook);
  return result;
}

function isJupyterApi(value: unknown): value is Jupyter {
  if (typeof value !== "object" || value === null) return false;
  const kernels = (value as { kernels?: unknown }).kernels;
  return (
    typeof kernels === "object" &&
    kernels !== null &&
    typeof (kernels as { getKernel?: unknown }).getKernel === "function"
  );
}

function isKernel(value: unknown): value is Kernel {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    executeCode?: unknown;
    language?: unknown;
    status?: unknown;
    onDidChangeStatus?: unknown;
  };
  return (
    typeof candidate.executeCode === "function" &&
    typeof candidate.language === "string" &&
    typeof candidate.status === "string" &&
    typeof candidate.onDidChangeStatus === "function"
  );
}

function isKernelOutput(value: unknown): value is { items: unknown[] } {
  return typeof value === "object" && value !== null && Array.isArray((value as { items?: unknown }).items);
}

function isKernelOutputItem(value: unknown): value is {
  mime: string;
  data: Uint8Array;
} {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { mime?: unknown; data?: unknown };
  return typeof candidate.mime === "string" && ArrayBuffer.isView(candidate.data);
}

function isKernelTextMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/x.notebook.stream.stdout" ||
    mime === "application/x.notebook.stream.stderr" ||
    mime === "application/vnd.code.notebook.stdout" ||
    mime === "application/vnd.code.notebook.stderr"
  );
}

function isNotebookVariableType(value: string): value is NotebookVariableType {
  return Object.hasOwn(NOTEBOOK_VARIABLE_TYPES, value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformedDiscoveryResponse(): NotebookVariableDiscoveryError {
  return new NotebookVariableDiscoveryError("Open Wrangler received a malformed notebook variable discovery response.");
}

function oversizedDiscoveryResponse(): NotebookVariableDiscoveryError {
  return new NotebookVariableDiscoveryError(
    "Open Wrangler rejected an oversized notebook variable discovery response."
  );
}
