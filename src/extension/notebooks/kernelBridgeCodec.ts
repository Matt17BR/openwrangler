import { createHash, randomUUID } from "node:crypto";
import type { Kernel } from "@vscode/jupyter-extension";
import type {
  OpenSessionRequest,
  OpenWranglerRequest,
  OpenWranglerResponse,
  RuntimeRequestEnvelope
} from "../../shared/protocol";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import {
  NOTEBOOK_OUTPUT_DEFAULT_CAPTURE_ROWS,
  NOTEBOOK_OUTPUT_LIMITS,
  normalizeNotebookOutputPayload,
  type NotebookOutputPayload
} from "../../shared/notebookOutput";
import { isRuntimeResponseEnvelope } from "../../shared/protocolValidation";
import { PYTHON_STDOUT_MAX_FRAME_BYTES } from "../pythonStdoutLineFramer";
import type { BridgeRequestOptions } from "../dataBridge";
import { buildNotebookExecutionCode } from "./notebookExecutionScope";

export const NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION = 1;
export const NOTEBOOK_CELL_RESULT_TEXT_LIMIT = 256;

export class KernelOutputLimitError extends Error {}

export interface CapturedNotebookCellResult {
  readonly backend: "pandas" | "polars" | "duckdb";
  readonly label: string;
  readonly variableName: string;
  readonly payload?: NotebookOutputPayload;
}

export interface FramedKernelRequest {
  requestId: string;
  marker: string;
  code: string;
}

export function requestPriority(
  request: OpenWranglerRequest,
  options: BridgeRequestOptions
): RuntimeRequestEnvelope["priority"] {
  return (
    options.priority ??
    (request.kind === "getSummary" ||
    request.kind === "getDatasetStats" ||
    request.kind === "getColumnPairAnalysis" ||
    request.kind === "scanDataHealth"
      ? "background"
      : "interactive")
  );
}

export function frameKernelRequest(
  request: OpenWranglerRequest,
  priority: RuntimeRequestEnvelope["priority"],
  confirmedView?: RuntimeRequestEnvelope["confirmedView"]
): FramedKernelRequest {
  const requestId = randomUUID();
  const envelope: RuntimeRequestEnvelope = {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    priority,
    request,
    ...(confirmedView === undefined ? {} : { confirmedView })
  };
  const marker = requestId.replace(/-/g, "");
  const payload = Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
  return {
    requestId,
    marker,
    code: buildNotebookExecutionCode(`
import base64 as __ow_base64
import openwrangler_runtime.kernel_agent as __ow_kernel_agent
__ow_payload = __ow_base64.b64decode("${payload}").decode("utf-8")
__ow_response = __ow_kernel_agent.dispatch_json(__ow_payload)
print("__OPEN_WRANGLER_START_${marker}__")
print(__ow_response)
print("__OPEN_WRANGLER_END_${marker}__")
`)
  };
}

export function isIdempotentKernelReadRequest(request: OpenWranglerRequest): boolean {
  return (
    request.kind === "getPage" ||
    request.kind === "getSummary" ||
    request.kind === "getDatasetStats" ||
    request.kind === "getColumnValues" ||
    request.kind === "getColumnPairAnalysis" ||
    request.kind === "scanDataHealth" ||
    request.kind === "findCells" ||
    request.kind === "describeLookupFile"
  );
}

export function withKernelSessionIdentity(
  request: OpenWranglerRequest,
  createId: () => string = randomUUID
): KernelIdentifiedRequest {
  if (request.kind !== "openSession") return request;
  if (request.requestedSessionId) return { ...request, requestedSessionId: request.requestedSessionId };
  return { ...request, requestedSessionId: createId() };
}

export type KernelIdentifiedRequest =
  Exclude<OpenWranglerRequest, OpenSessionRequest> | (OpenSessionRequest & { requestedSessionId: string });

/** Retains only this request's frame, but consumes output until the kernel execution settles. */
export async function kernelOutputsToFramedText(
  output: ReturnType<Kernel["executeCode"]>,
  marker: string
): Promise<string> {
  const start = `__OPEN_WRANGLER_START_${marker}__`;
  const end = `__OPEN_WRANGLER_END_${marker}__`;
  const chunks: string[] = [];
  let state: "before" | "body" | "after" = "before";
  let carry = "";
  let bytes = 0;
  let bodyStarted = false;
  let failure: Error | undefined;
  const fail = (message: string) => {
    failure ??= new Error(message);
    chunks.length = 0;
    carry = "";
  };
  const append = (text: string) => {
    if (text.length === 0) return;
    if (!bodyStarted) {
      bodyStarted = true;
      // START's print adds one LF outside the response. The response's own
      // terminating LF remains inside the native publisher's frame ceiling.
      if (text.startsWith("\n")) text = text.slice(1);
    }
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > PYTHON_STDOUT_MAX_FRAME_BYTES) {
      fail("Open Wrangler kernel response exceeds the byte limit.");
    } else if (text.length > 0) {
      chunks.push(text);
    }
  };

  try {
    for await (const item of output) {
      // Returning this iterator early leaves Jupyter's execution listener
      // queuing output. Discard after failure, without decoding or interrupting.
      if (failure) continue;
      let text: string;
      try {
        text = carry + outputItemToText(item);
      } catch {
        fail("Open Wrangler kernel execution failed while reading its response.");
        continue;
      }
      carry = "";
      while (text.length > 0 && !failure) {
        const startIndex = text.indexOf(start);
        const endIndex = text.indexOf(end);
        const index = startIndex < 0 ? endIndex : endIndex < 0 ? startIndex : Math.min(startIndex, endIndex);
        if (index < 0) {
          // Only ASCII marker prefixes need lookbehind. Keep a trailing high
          // surrogate too, so a split Unicode scalar is counted once in UTF-8.
          for (let length = Math.min(text.length, start.length - 1); length > 0; length -= 1) {
            const suffix = text.slice(-length);
            if (start.startsWith(suffix) || end.startsWith(suffix)) {
              carry = start.startsWith(suffix) ? start.slice(0, length) : end.slice(0, length);
              break;
            }
          }
          const last = text.charCodeAt(text.length - 1);
          if (state === "body" && carry.length === 0 && last >= 0xd800 && last <= 0xdbff) {
            carry = String.fromCharCode(last);
          }
          if (state === "body") append(text.slice(0, text.length - carry.length));
          break;
        }
        if (state === "body") append(text.slice(0, index));
        if (failure) break;
        if (index === startIndex && state === "before") {
          state = "body";
        } else if (index === endIndex && state === "body") {
          state = "after";
        } else {
          fail("Open Wrangler kernel response contained duplicate or misplaced markers.");
        }
        text = text.slice(index + (index === startIndex ? start.length : end.length));
      }
    }
  } catch (error) {
    if (!failure) throw error;
  }
  if (failure) throw failure;
  if (state !== "after") throw new Error("Open Wrangler could not parse the kernel response.");
  return `${start}\n${chunks.join("")}${end}`;
}

export async function kernelOutputsToText(
  output: ReturnType<Kernel["executeCode"]>,
  maximumBytes = Number.POSITIVE_INFINITY
): Promise<string> {
  const chunks: string[] = [];
  let bytes = 0;
  let failure: { error: unknown } | undefined;
  try {
    for await (const item of output) {
      // Jupyter retains its output listener until execution settles. Ending this
      // iterator early can leave later output queued; drain it without retaining
      // or decoding more data, and never interrupt the user's kernel.
      if (failure) continue;
      try {
        const chunk = outputItemToText(item);
        bytes += Buffer.byteLength(chunk, "utf8");
        if (bytes > maximumBytes) {
          throw new KernelOutputLimitError("Open Wrangler kernel output exceeds the byte limit.");
        }
        if (chunk) chunks.push(chunk);
      } catch (error) {
        failure = {
          error:
            error instanceof Error && Buffer.byteLength(error.message, "utf8") > maximumBytes
              ? new KernelOutputLimitError("Open Wrangler kernel output exceeds the byte limit.")
              : error
        };
        chunks.length = 0;
      }
    }
  } catch (error) {
    if (!failure) throw error;
  }
  if (failure) throw failure.error;
  return chunks.join("");
}

function outputItemToText(item: unknown): string {
  if (typeof item === "string") return item;
  if (typeof item !== "object" || item === null) return "";
  const output = item as {
    text?: unknown;
    data?: Record<string, unknown>;
    items?: Array<{ mime?: string; data?: unknown }>;
  };
  if (output.text) return normalizeText(output.text);
  if (output.data?.["text/plain"]) return normalizeText(output.data["text/plain"]);
  const executionError = output.items?.find((candidate) => candidate.mime === "application/vnd.code.notebook.error");
  if (executionError) throw new Error(kernelExecutionError(executionError.data));
  return (
    output.items
      ?.filter((candidate) => typeof candidate.mime === "string" && isKernelTextMime(candidate.mime))
      .map((candidate) => normalizeText(candidate.data))
      .join("") ?? ""
  );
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

function kernelExecutionError(value: unknown): string {
  const encoded = normalizeText(value);
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (typeof parsed === "object" && parsed !== null) {
      const error = parsed as { name?: unknown; message?: unknown };
      const name = typeof error.name === "string" ? error.name : "KernelError";
      const message = typeof error.message === "string" ? error.message : encoded;
      return `Open Wrangler kernel execution failed (${name}): ${message}`;
    }
  } catch {
    // Preserve the raw kernel error when it is not JSON encoded.
  }
  return `Open Wrangler kernel execution failed: ${encoded || "unknown kernel error"}`;
}

function normalizeText(value: unknown): string {
  if (Array.isArray(value)) return value.map(normalizeText).join("");
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  }
  return typeof value === "string" ? value : "";
}

function parseMarkedJson(output: string, marker: string): string {
  const start = `__OPEN_WRANGLER_START_${marker}__`;
  const end = `__OPEN_WRANGLER_END_${marker}__`;
  const startIndex = output.indexOf(start);
  const endIndex = output.indexOf(end);
  if (startIndex < 0 || endIndex <= startIndex) {
    throw new Error("Open Wrangler could not parse the kernel response.");
  }
  return output.slice(startIndex + start.length, endIndex).trim();
}

export function fingerprintNotebookCellSource(source: string): string {
  return createHash("sha256").update(source.replace(/\r\n?/g, "\n").replace(/\n+$/g, ""), "utf8").digest("hex");
}

export function buildNotebookCellResultProbeCode(
  marker: string,
  executionOrder: number,
  sourceFingerprint: string
): string {
  if (!/^[a-f0-9]{32}$/.test(marker)) {
    throw new Error("Notebook cell result marker must be 32 lowercase hexadecimal characters.");
  }
  if (!Number.isSafeInteger(executionOrder) || executionOrder < 1) {
    throw new Error("Notebook cell result execution order must be a positive safe integer.");
  }
  if (!/^[a-f0-9]{64}$/.test(sourceFingerprint)) {
    throw new Error("Notebook cell result source fingerprint must be 64 lowercase hexadecimal characters.");
  }
  const probe = `
import hashlib as __ow_cell_probe_hashlib
import json as __ow_cell_probe_json
import sys as __ow_cell_probe_sys
__ow_cell_probe_shell = __ow_get_ipython()
__ow_cell_probe_namespace = getattr(__ow_cell_probe_shell, "user_ns", None)
__ow_cell_probe_history = __ow_cell_probe_namespace.get("Out") if isinstance(__ow_cell_probe_namespace, dict) else None
__ow_cell_probe_history_manager = getattr(__ow_cell_probe_shell, "history_manager", None)
__ow_cell_probe_inputs = getattr(__ow_cell_probe_history_manager, "input_hist_raw", None)
__ow_cell_probe_source = None
if isinstance(__ow_cell_probe_inputs, list) and len(__ow_cell_probe_inputs) > ${executionOrder}:
    __ow_cell_probe_source = __ow_cell_probe_inputs[${executionOrder}]
__ow_cell_probe_source_hash = None
if isinstance(__ow_cell_probe_source, str):
    __ow_cell_probe_source = __ow_cell_probe_source.replace("\\r\\n", "\\n").replace("\\r", "\\n").rstrip("\\n")
    __ow_cell_probe_source_hash = __ow_cell_probe_hashlib.sha256(__ow_cell_probe_source.encode("utf-8")).hexdigest()
def __ow_cell_probe_isinstance(value, module_name, type_names):
    module = __ow_cell_probe_sys.modules.get(module_name)
    if module is None:
        return False
    candidate_types = tuple(
        candidate_type
        for candidate_type in (getattr(module, name, None) for name in type_names)
        if isinstance(candidate_type, type)
    )
    return bool(candidate_types) and isinstance(value, candidate_types)
if __ow_cell_probe_source_hash != "${sourceFingerprint}":
    __ow_cell_probe_result = {"ok": False, "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION}, "reason": "stale"}
elif not isinstance(__ow_cell_probe_history, dict) or ${executionOrder} not in __ow_cell_probe_history:
    __ow_cell_probe_result = {"ok": False, "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION}, "reason": "missing"}
else:
    __ow_cell_probe_value = __ow_cell_probe_history[${executionOrder}]
    __ow_cell_probe_backend = None
    if __ow_cell_probe_isinstance(__ow_cell_probe_value, "pandas", ("DataFrame", "Series")):
        __ow_cell_probe_backend = "pandas"
    elif __ow_cell_probe_isinstance(__ow_cell_probe_value, "polars", ("DataFrame", "LazyFrame", "Series")):
        __ow_cell_probe_backend = "polars"
    elif __ow_cell_probe_isinstance(__ow_cell_probe_value, "duckdb", ("DuckDBPyRelation",)):
        __ow_cell_probe_backend = "duckdb"
    __ow_cell_probe_result = {
        "ok": __ow_cell_probe_backend is not None,
        "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION},
        "backend": __ow_cell_probe_backend,
        "reason": None if __ow_cell_probe_backend is not None else "unsupported",
    }
print("__OPEN_WRANGLER_CELL_PROBE_START_${marker}__")
print(__ow_cell_probe_json.dumps(__ow_cell_probe_result, ensure_ascii=True, allow_nan=False, separators=(",", ":"), sort_keys=True))
print("__OPEN_WRANGLER_CELL_PROBE_END_${marker}__")
`;
  return `exec(${JSON.stringify(probe)}, {"__builtins__": __builtins__, "__ow_get_ipython": get_ipython})`;
}

export function parseNotebookCellResultProbe(
  output: string,
  marker: string
): CapturedNotebookCellResult["backend"] | undefined {
  const start = `__OPEN_WRANGLER_CELL_PROBE_START_${marker}__`;
  const end = `__OPEN_WRANGLER_CELL_PROBE_END_${marker}__`;
  const startIndex = output.indexOf(start);
  const endIndex = output.indexOf(end);
  if (startIndex < 0 || endIndex <= startIndex || output.indexOf(start, startIndex + start.length) >= 0) {
    throw new Error("Open Wrangler could not inspect the executed notebook cell result.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(startIndex + start.length, endIndex).trim());
  } catch {
    throw new Error("Open Wrangler received a malformed notebook result inspection.");
  }
  if (!isPlainRecord(parsed) || parsed.protocolVersion !== NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION) {
    throw new Error("Open Wrangler received an incompatible notebook result inspection.");
  }
  if (parsed.ok === false) return undefined;
  if (
    parsed.ok !== true ||
    (parsed.backend !== "pandas" && parsed.backend !== "polars" && parsed.backend !== "duckdb")
  ) {
    throw new Error("Open Wrangler received a malformed notebook result inspection.");
  }
  return parsed.backend;
}

export function buildNotebookCellResultCode(
  marker: string,
  executionOrder: number,
  sourceFingerprint: string,
  maxColumns?: number
): string {
  if (
    maxColumns !== undefined &&
    (!Number.isSafeInteger(maxColumns) || maxColumns < 1 || maxColumns > NOTEBOOK_OUTPUT_LIMITS.columns)
  ) {
    throw new Error("Notebook snapshot column limit is invalid.");
  }
  if (!/^[a-f0-9]{32}$/.test(marker)) {
    throw new Error("Notebook cell result marker must be 32 lowercase hexadecimal characters.");
  }
  if (!Number.isSafeInteger(executionOrder) || executionOrder < 1) {
    throw new Error("Notebook cell result execution order must be a positive safe integer.");
  }
  if (!/^[a-f0-9]{64}$/.test(sourceFingerprint)) {
    throw new Error("Notebook cell result source fingerprint must be 64 lowercase hexadecimal characters.");
  }
  return buildNotebookExecutionCode(`
import hashlib as __ow_cell_hashlib
import json as __ow_cell_json
import openwrangler_runtime.notebook as __ow_cell_notebook
__ow_cell_shell = get_ipython()
__ow_cell_namespace = getattr(__ow_cell_shell, "user_ns", None)
__ow_cell_history = __ow_cell_namespace.get("Out") if isinstance(__ow_cell_namespace, dict) else None
__ow_cell_history_manager = getattr(__ow_cell_shell, "history_manager", None)
__ow_cell_inputs = getattr(__ow_cell_history_manager, "input_hist_raw", None)
__ow_cell_source = None
if isinstance(__ow_cell_inputs, list) and len(__ow_cell_inputs) > ${executionOrder}:
    __ow_cell_source = __ow_cell_inputs[${executionOrder}]
__ow_cell_source_hash = None
if isinstance(__ow_cell_source, str):
    __ow_cell_source = __ow_cell_source.replace("\\r\\n", "\\n").replace("\\r", "\\n").rstrip("\\n")
    __ow_cell_source_hash = __ow_cell_hashlib.sha256(__ow_cell_source.encode("utf-8")).hexdigest()
if __ow_cell_source_hash != "${sourceFingerprint}":
    __ow_cell_result = {
        "ok": False,
        "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION},
        "reason": "stale",
    }
elif not isinstance(__ow_cell_history, dict) or ${executionOrder} not in __ow_cell_history:
    __ow_cell_result = {
        "ok": False,
        "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION},
        "reason": "missing",
    }
else:
    try:
        __ow_cell_value = __ow_cell_history[${executionOrder}]
        __ow_cell_link = __ow_cell_notebook.link_live_result(
            __ow_cell_value,
            __ow_cell_shell,
        )
        __ow_cell_result = {
            "ok": True,
            **__ow_cell_link,
        }
${
  maxColumns === undefined
    ? ""
    : `        __ow_cell_result["payload"] = __ow_cell_notebook.build_payload(
            __ow_cell_value,
            label=__ow_cell_link["label"], backend=__ow_cell_link["backend"],
            page_size=${NOTEBOOK_OUTPUT_DEFAULT_CAPTURE_ROWS},
            variable_name=__ow_cell_link["variableName"], max_columns=${maxColumns},
        )`
}
    except Exception:
        __ow_cell_result = {
            "ok": False,
            "protocolVersion": ${NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION},
            "reason": "unsupported",
        }
print("__OPEN_WRANGLER_CELL_RESULT_START_${marker}__")
print(__ow_cell_json.dumps(__ow_cell_result, ensure_ascii=${maxColumns === undefined ? "True" : "False"}, allow_nan=False, separators=(",", ":"), sort_keys=True))
print("__OPEN_WRANGLER_CELL_RESULT_END_${marker}__")
del __ow_cell_result
`);
}

export function parseNotebookCellResult(output: string, marker: string): CapturedNotebookCellResult {
  const start = `__OPEN_WRANGLER_CELL_RESULT_START_${marker}__`;
  const end = `__OPEN_WRANGLER_CELL_RESULT_END_${marker}__`;
  const startIndex = output.indexOf(start);
  const endIndex = output.indexOf(end);
  if (startIndex < 0 || endIndex <= startIndex || output.indexOf(start, startIndex + start.length) >= 0) {
    throw new Error("Open Wrangler could not read the executed notebook cell result.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(startIndex + start.length, endIndex).trim());
  } catch {
    throw new Error("Open Wrangler received a malformed executed notebook cell result.");
  }
  if (!isPlainRecord(parsed) || parsed.protocolVersion !== NOTEBOOK_CELL_RESULT_PROTOCOL_VERSION) {
    throw new Error("Open Wrangler received an incompatible executed notebook cell result.");
  }
  if (parsed.ok === false) {
    if (parsed.reason === "stale") {
      throw new Error("This cell result does not belong to the currently selected kernel.");
    }
    if (parsed.reason === "missing") {
      throw new Error("This cell's executed result is no longer available in the selected kernel.");
    }
    throw new Error("This cell did not return a supported Pandas, Polars, or DuckDB dataframe.");
  }
  if (
    parsed.ok !== true ||
    (parsed.backend !== "pandas" && parsed.backend !== "polars" && parsed.backend !== "duckdb") ||
    !isBoundedText(parsed.label) ||
    !isBoundedText(parsed.variableName) ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(parsed.variableName)
  ) {
    throw new Error("Open Wrangler received a malformed live notebook result link.");
  }
  const payload = parsed.payload === undefined ? undefined : normalizeNotebookOutputPayload(parsed.payload);
  if (
    parsed.payload !== undefined &&
    (!payload ||
      payload.metadata.backend !== parsed.backend ||
      payload.metadata.source.variableName !== parsed.variableName ||
      payload.metadata.source.label !== parsed.label)
  ) {
    throw new Error("Open Wrangler received a malformed notebook snapshot.");
  }
  return {
    backend: parsed.backend,
    label: parsed.label,
    variableName: parsed.variableName,
    ...(payload ? { payload } : {})
  };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isBoundedText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= NOTEBOOK_CELL_RESULT_TEXT_LIMIT;
}

export function parseKernelResponse(output: string, marker: string, requestId: string): OpenWranglerResponse {
  const encoded = parseMarkedJson(output, marker);
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new Error("Open Wrangler kernel agent returned an invalid or stale protocol response.");
  }
  if (
    isPlainRecord(parsed) &&
    typeof parsed.protocolVersion === "number" &&
    parsed.protocolVersion >= 2 &&
    parsed.protocolVersion < PROTOCOL_VERSION &&
    parsed.requestId === requestId
  ) {
    throw new Error(
      "This kernel returned an older Open Wrangler protocol. Restart the kernel and rerun the cells that create your dataframe before reopening it in Open Wrangler."
    );
  }
  if (!isRuntimeResponseEnvelope(parsed) || parsed.requestId !== requestId) {
    throw new Error("Open Wrangler kernel agent returned an invalid or stale protocol response.");
  }
  return parsed.response;
}
