import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import { isRecord } from "../../shared/runtimeGuards";
import { rStringExpression } from "./rCode";
import {
  buildRDependencyPreflightCode,
  buildRDependencySerializationCode,
  decodeRDependencyRequirements,
  R_DEPENDENCY_FAILURE_CLASS,
  RDependencyError
} from "./rDependencyRequirements";
import { R_KERNEL_MAX_REQUEST_BYTES, R_KERNEL_MAX_RESPONSE_BYTES } from "./rRuntimeProtocol";
import {
  decodeRTransportDiscoveryVariables,
  delayRTransportUnref as delay,
  isRTransportBoundedText as isBoundedText,
  type RTransportVariableDescriptor
} from "./rTransportSessionClient";

export const PROCESS_PROTOCOL_VERSION = PROTOCOL_VERSION;
export const MAX_READY_BYTES = 64 * 1_024;
export const MAX_DISCOVERY_VARIABLES = 256;
export const MAX_VARIABLE_NAME_BYTES = 1_024;

const R_PROCESS_RECORD_SEPARATOR = 0x1e;
const R_PROCESS_READY_PREFIX = "OPENWRANGLER_R_PROCESS_READY:";
const GRACEFUL_STOP_MS = 2_000;
const TERMINATION_STOP_MS = 1_000;
const FORCED_STOP_MS = 2_000;
const PROCESS_GROUP_POLL_MS = 25;

export interface ProcessResponseWaiter {
  readonly requestId: string;
  readonly resolve: (payload: string) => void;
  readonly reject: (error: Error) => void;
}

export interface ProcessClose {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface OwnedProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly root: string;
  readonly exportRoot: string;
  readonly closed: Promise<ProcessClose>;
  readonly stdoutReader: RProcessStdoutReader;
  responseWaiter?: ProcessResponseWaiter;
  stopPromise?: Promise<void>;
  spawnError?: Error;
  rootCleanupSafe: boolean;
  closeState?: ProcessClose;
}

export function buildRProcessBootstrapCode(processAgent: string, readyMarker: string): string {
  const payloadPrefix = `{"protocolVersion":${PROCESS_PROTOCOL_VERSION},"status":"error","message":`;
  const readyHeader = `\x1e${R_PROCESS_READY_PREFIX}${readyMarker}\x1e`;
  return `
base::local({
  base::tryCatch({
${buildRDependencyPreflightCode("selected Rscript")}
    base::sys.source(${rStringExpression(processAgent)}, envir = base::globalenv(), keep.source = FALSE)
  }, error = function(.__ow_error) {
    if (!base::inherits(.__ow_error, ${rStringExpression(R_DEPENDENCY_FAILURE_CLASS)})) base::stop(.__ow_error)
${buildRDependencySerializationCode()}
    .__ow_payload <- base::paste0(
      ${rStringExpression(payloadPrefix)},
      .__ow_dependency_json_string(base::conditionMessage(.__ow_error)),
      ',"requirements":', .__ow_dependency_requirements_json(.__ow_error$requirements),
      "}"
    )
    base::cat(${rStringExpression(readyHeader)}, .__ow_payload, "\\x1e", sep = "")
    base::flush(base::stdout())
    base::quit(save = "no", status = 1L, runLast = FALSE)
  })
})
`;
}

export function createOwnedProcess(
  child: ChildProcessWithoutNullStreams,
  root: string,
  exportRoot: string,
  readyMarker: string,
  onUnexpectedClose: (error: Error) => void
): OwnedProcess {
  let resolveClosed!: (value: ProcessClose) => void;
  const closed = new Promise<ProcessClose>((resolve) => {
    resolveClosed = resolve;
  });
  class OwnedProcessImpl implements OwnedProcess {
    readonly child = child;
    readonly root = root;
    readonly exportRoot = exportRoot;
    readonly closed = closed;
    readonly stdoutReader: RProcessStdoutReader;
    responseWaiter?: ProcessResponseWaiter;
    stopPromise?: Promise<void>;
    spawnError?: Error;
    rootCleanupSafe = true;
    closeState?: ProcessClose;

    constructor() {
      this.stdoutReader = new RProcessStdoutReader(
        readyMarker,
        MAX_READY_BYTES + 1,
        R_KERNEL_MAX_RESPONSE_BYTES + 1,
        (frame) => {
          const waiter = this.responseWaiter;
          if (!waiter) return;
          this.responseWaiter = undefined;
          waiter.resolve(frame);
        },
        (error) => {
          const waiter = this.responseWaiter;
          if (!waiter) return;
          this.responseWaiter = undefined;
          waiter.reject(error);
        }
      );
    }
  }
  const owned = new OwnedProcessImpl();
  void owned.stdoutReader.readyPromise.catch(() => undefined);
  child.stdout.on("data", (chunk: Buffer | Uint8Array | string) => {
    owned.stdoutReader.accept(chunk);
  });
  child.stdout.on("error", () => undefined);
  child.stderr.on("data", () => undefined);
  child.stderr.on("error", () => undefined);
  // Write callbacks settle writes; queued stream errors can outlive shutdown.
  child.stdin.on("error", () => undefined);
  child.on("error", (error) => {
    owned.spawnError = error;
    if (child.pid === undefined && !owned.closeState) {
      const state = Object.freeze({ code: null, signal: null });
      owned.closeState = state;
      owned.stdoutReader.fail(processClosedError(owned));
      resolveClosed(state);
      onUnexpectedClose(processClosedError(owned));
    }
  });
  let exitedState: ProcessClose | undefined;
  let stdoutEnded = false;
  const finalizeClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (owned.closeState) return;
    const state = Object.freeze({ code, signal });
    owned.closeState = state;
    owned.stdoutReader.fail(processClosedError(owned));
    resolveClosed(state);
    child.stdout.destroy();
    child.stderr.destroy();
    onUnexpectedClose(processClosedError(owned));
  };
  child.stdout.once("end", () => {
    stdoutEnded = true;
    if (exitedState) finalizeClose(exitedState.code, exitedState.signal);
  });
  child.once("exit", (code, signal) => {
    exitedState = Object.freeze({ code, signal });
    if (stdoutEnded) finalizeClose(code, signal);
  });
  child.once("close", (code, signal) => {
    finalizeClose(exitedState?.code ?? code, exitedState?.signal ?? signal);
  });
  return owned;
}

export class RProcessStdoutReader {
  private readonly readyMarkerBuffer: Buffer;
  private readonly startupBuffer: Buffer[] = [];
  private startupLength = 0;
  private startupMarkerSeen = false;
  private startupPayloadSeen = false;
  private buffered = Buffer.alloc(0);
  private bufferedLength = 0;
  failure?: Error;
  private settled = false;
  private resolveReady!: (payload: string) => void;
  private rejectReady!: (error: Error) => void;
  readonly readyPromise = new Promise<string>((resolve, reject) => {
    this.resolveReady = resolve;
    this.rejectReady = reject;
  });

  constructor(
    readyMarker: string,
    private readonly maximumReadyBytes: number,
    private readonly maximumFrameBytes: number,
    private readonly onFrame: (payload: string) => void,
    private readonly onFailure: (error: Error) => void
  ) {
    this.readyMarkerBuffer = Buffer.concat([
      Buffer.from([R_PROCESS_RECORD_SEPARATOR]),
      Buffer.from(`${R_PROCESS_READY_PREFIX}${readyMarker}`, "utf8"),
      Buffer.from([R_PROCESS_RECORD_SEPARATOR])
    ]);
  }

  accept(chunk: Buffer | Uint8Array | string): void {
    if (this.failure) return;
    let bytes: Buffer;
    if (Buffer.isBuffer(chunk)) bytes = chunk;
    else if (typeof chunk === "string") bytes = Buffer.from(chunk, "utf8");
    else bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!this.startupMarkerSeen) {
      if (bytes.length === 0) return;
      this.startupBuffer.push(bytes);
      this.startupLength += bytes.length;
      const combined = Buffer.concat(this.startupBuffer, this.startupLength);
      const marker = combined.indexOf(this.readyMarkerBuffer);
      if (marker !== -1) {
        this.startupMarkerSeen = true;
        this.startupBuffer.length = 0;
        this.startupLength = 0;
        const remainder = combined.subarray(marker + this.readyMarkerBuffer.length);
        if (remainder.length > 0) this.acceptFrames(remainder);
        return;
      }
      const retain = this.readyMarkerBuffer.length - 1;
      if (combined.length > retain) {
        const kept = combined.subarray(combined.length - retain);
        this.startupBuffer.length = 0;
        this.startupBuffer.push(Buffer.from(kept));
        this.startupLength = kept.length;
      }
      return;
    }
    this.acceptFrames(bytes);
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    if (!this.settled) {
      this.settled = true;
      this.rejectReady(error);
    }
    this.onFailure(error);
  }

  private currentLimit(): number {
    return this.startupPayloadSeen ? this.maximumFrameBytes : this.maximumReadyBytes;
  }

  private dispatchFrame(payload: string): void {
    if (!this.startupPayloadSeen) {
      this.startupPayloadSeen = true;
      if (!this.settled) {
        this.settled = true;
        this.resolveReady(payload);
      }
      return;
    }
    if (payload.length > 0) this.onFrame(payload);
  }

  private acceptFrames(bytes: Buffer): void {
    let offset = 0;
    while (offset < bytes.length) {
      const limit = this.currentLimit();
      const separator = bytes.indexOf(R_PROCESS_RECORD_SEPARATOR, offset);
      if (this.bufferedLength === 0) {
        if (separator === -1) {
          const remainder = bytes.length - offset;
          if (remainder >= limit) {
            this.fail(new Error("The R process response frame exceeded its byte limit."));
            return;
          }
          this.append(bytes.subarray(offset), limit);
          return;
        }
        const frameLength = separator - offset + 1;
        if (frameLength > limit) {
          this.fail(new Error("The R process response frame exceeded its byte limit."));
          return;
        }
        const payload = this.decodeFrame(bytes.subarray(offset, separator));
        if (payload === undefined) return;
        offset = separator + 1;
        this.dispatchFrame(payload);
        continue;
      }
      if (separator !== -1) {
        const take = separator - offset;
        const frameLength = this.bufferedLength + take + 1;
        if (frameLength > limit) {
          this.fail(new Error("The R process response frame exceeded its byte limit."));
          return;
        }
        this.append(bytes.subarray(offset, separator), limit);
        const frameBytes = this.buffered.subarray(0, this.bufferedLength);
        const payload = this.decodeFrame(frameBytes);
        if (payload === undefined) return;
        this.bufferedLength = 0;
        offset = separator + 1;
        this.dispatchFrame(payload);
        continue;
      }
      const remainder = bytes.length - offset;
      if (this.bufferedLength + remainder >= limit) {
        this.fail(new Error("The R process response frame exceeded its byte limit."));
        return;
      }
      this.append(bytes.subarray(offset), limit);
      return;
    }
  }

  private decodeFrame(frameBytes: Buffer): string | undefined {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(frameBytes);
    } catch {
      this.fail(new Error("The R process response frame was not valid UTF-8."));
      return undefined;
    }
  }

  private append(bytes: Buffer, limit: number): void {
    if (bytes.length === 0) return;
    const required = this.bufferedLength + bytes.length;
    if (required > this.buffered.length) {
      let capacity = Math.max(16_384, this.buffered.length);
      while (capacity < required) {
        capacity = Math.min(limit, Math.max(required, capacity * 2));
      }
      if (capacity < required) capacity = required;
      const replacement = Buffer.allocUnsafe(capacity);
      this.buffered.copy(replacement, 0, 0, this.bufferedLength);
      this.buffered = replacement;
    }
    bytes.copy(this.buffered, this.bufferedLength);
    this.bufferedLength = required;
  }
}

export function waitForProcessResponse(owned: OwnedProcess, requestId: string): Promise<string> {
  if (owned.closeState) return Promise.reject(processClosedError(owned));
  if (owned.stdoutReader.failure) return Promise.reject(owned.stdoutReader.failure);
  if (owned.responseWaiter) {
    return Promise.reject(new Error("The R process already has a pending response."));
  }
  return new Promise<string>((resolve, reject) => {
    const waiter: ProcessResponseWaiter = { requestId, resolve, reject };
    owned.responseWaiter = waiter;
    void owned.closed.then(() => {
      if (owned.responseWaiter !== waiter) return;
      owned.responseWaiter = undefined;
      reject(processClosedError(owned));
    });
  });
}

export async function writeRequestFrame(child: ChildProcessWithoutNullStreams, payload: string): Promise<void> {
  const payloadBytes = Buffer.from(payload, "utf8");
  if (payloadBytes.byteLength > R_KERNEL_MAX_REQUEST_BYTES) {
    throw new RangeError("The R process request frame exceeds the byte limit.");
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payloadBytes.byteLength, 0);
  const frame = Buffer.concat([header, payloadBytes]);
  await new Promise<void>((resolve, reject) => {
    child.stdin.write(frame, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function decodeReadyPayload(
  payload: string
): Readonly<{ variables: readonly RTransportVariableDescriptor[]; truncated: boolean }> {
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  if (!isRecord(value) || value.protocolVersion !== PROCESS_PROTOCOL_VERSION || typeof value.status !== "string") {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  if (value.status === "error") {
    if (
      Object.keys(value).some((key) => !["protocolVersion", "status", "message", "requirements"].includes(key)) ||
      !isBoundedText(value.message, 4_096)
    ) {
      throw new Error("Open Wrangler received malformed R process startup data.");
    }
    if (Object.hasOwn(value, "requirements")) {
      throw new RDependencyError(value.message, decodeRDependencyRequirements(value.requirements));
    }
    throw new Error(value.message);
  }
  if (
    value.status !== "ready" ||
    Object.keys(value).length !== 4 ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.variables) ||
    value.variables.length > MAX_DISCOVERY_VARIABLES
  ) {
    throw new Error("Open Wrangler received malformed R process startup data.");
  }
  const variables = decodeRTransportDiscoveryVariables(
    value.variables,
    MAX_VARIABLE_NAME_BYTES,
    "Open Wrangler received malformed R process variable data."
  );
  return Object.freeze({ variables, truncated: value.truncated });
}

export async function stopOwnedProcess(owned: OwnedProcess): Promise<void> {
  owned.stopPromise ??= stopOwnedProcessOnce(owned);
  return owned.stopPromise;
}

async function stopOwnedProcessOnce(owned: OwnedProcess): Promise<void> {
  try {
    if (!owned.child.stdin.destroyed && owned.child.stdin.writable) owned.child.stdin.end();
  } catch {
    // Forced termination below still targets only this exact ChildProcess.
  }
  if (process.platform !== "win32") {
    await stopOwnedPosixProcessGroup(owned);
    return;
  }
  if (owned.spawnError && owned.child.pid === undefined) return;
  if (owned.closeState || (await waitForClose(owned, GRACEFUL_STOP_MS))) return;
  const pid = owned.child.pid;
  if (Number.isSafeInteger(pid) && pid && pid > 0) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
  }
  if (!owned.closeState) {
    try {
      owned.child.kill("SIGKILL");
    } catch {
      // Final exit check below confirms termination.
    }
  }
  if (!(await waitForClose(owned, FORCED_STOP_MS))) {
    owned.rootCleanupSafe = false;
    owned.child.stdout.destroy();
    owned.child.stderr.destroy();
    throw new Error("Open Wrangler could not confirm that its Windows R process exited.");
  }
}

async function stopOwnedPosixProcessGroup(owned: OwnedProcess): Promise<void> {
  const pid = owned.child.pid;
  if (!Number.isSafeInteger(pid) || !pid || pid <= 0) {
    if (owned.closeState) return;
    throw new Error("The R process did not expose its owned POSIX process group.");
  }
  if (await waitForProcessGroupExit(pid, GRACEFUL_STOP_MS)) return confirmOwnedMainExit(owned);
  signalProcessGroup(pid, "SIGTERM");
  if (await waitForProcessGroupExit(pid, TERMINATION_STOP_MS)) return confirmOwnedMainExit(owned);
  signalProcessGroup(pid, "SIGKILL");
  if (await waitForProcessGroupExit(pid, FORCED_STOP_MS)) return confirmOwnedMainExit(owned);
  throw new Error("Open Wrangler could not confirm that its R process group exited.");
}

async function confirmOwnedMainExit(owned: OwnedProcess): Promise<void> {
  if (await waitForClose(owned, FORCED_STOP_MS)) return;
  throw new Error("Open Wrangler could not confirm that its owned Rscript process exited.");
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isNoSuchProcess(error);
  }
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (processGroupExists(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(Math.min(PROCESS_GROUP_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return true;
}

async function waitForClose(owned: OwnedProcess, timeoutMs: number): Promise<boolean> {
  if (owned.closeState) return true;
  await Promise.race([owned.closed, delay(timeoutMs)]);
  return owned.closeState !== undefined;
}

export function processClosedError(owned: OwnedProcess): Error {
  if (owned.spawnError) return new Error(`Open Wrangler could not start Rscript: ${owned.spawnError.message}`);
  const detail = owned.closeState?.signal
    ? `signal ${owned.closeState.signal}`
    : `exit ${owned.closeState?.code ?? "unknown"}`;
  return new Error(`The Open Wrangler R process stopped unexpectedly (${detail}).`);
}

function isNoSuchProcess(error: unknown): boolean {
  return isRecord(error) && error.code === "ESRCH";
}
