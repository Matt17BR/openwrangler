import type { BigIntStats } from "node:fs";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import { isRecord } from "../../shared/runtimeGuards";
import type { RProcessVariableDiscovery } from "./rProcessTransport";
import { decodeRKernelResponseJson } from "./rRuntimeProtocol";
import { decodeRTransportDiscoveryVariables, RKernelDiagnosticError } from "./rTransportSessionClient";

export const INTERACTIVE_PROTOCOL_VERSION = PROTOCOL_VERSION;
const MAX_DISCOVERY_VARIABLES = 256;
const MAX_VARIABLE_NAME_BYTES = 1_024;

export function captureRSelectionTarget(
  mode: "active" | "activeOrCreate",
  expectedTerminal?: vscode.Terminal
): Readonly<{ terminal?: vscode.Terminal; ambiguous: boolean }> {
  const candidates = vscode.window.terminals.filter(isOfficialRTerminal);
  if (expectedTerminal) {
    if (!candidates.includes(expectedTerminal)) {
      throw new Error("The selected R terminal changed before Open Wrangler could connect to it.");
    }
    return Object.freeze({ terminal: expectedTerminal, ambiguous: false });
  }
  const active = vscode.window.activeTerminal;
  if (active && candidates.includes(active)) return Object.freeze({ terminal: active, ambiguous: false });
  if (mode === "active") return Object.freeze({ ambiguous: false });
  if (candidates.length === 1) return Object.freeze({ terminal: candidates[0], ambiguous: false });
  return Object.freeze({ ambiguous: candidates.length > 1 });
}

export function isOfficialRTerminal(terminal: vscode.Terminal): boolean {
  return terminal.name === "R" || terminal.name === "R Interactive";
}

export async function terminalProcessId(terminal: vscode.Terminal): Promise<number> {
  const processId = await terminal.processId;
  if (!Number.isSafeInteger(processId) || (processId ?? 0) < 1) {
    throw new Error("Open Wrangler could not verify the selected R terminal process.");
  }
  return processId!;
}

export function decodeDiscoveryResponse(payload: string, requestId: string): RProcessVariableDiscovery {
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    throw new Error("Open Wrangler received malformed interactive R discovery data.");
  }
  if (isRecord(value) && isRecord(value.response) && value.response.kind === "error") {
    const diagnostic = decodeRKernelResponseJson(payload, requestId);
    if (diagnostic.kind === "error") throw new RKernelDiagnosticError(diagnostic);
  }
  if (
    !isRecord(value) ||
    value.protocolVersion !== INTERACTIVE_PROTOCOL_VERSION ||
    value.requestId !== requestId ||
    value.status !== "ready" ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.variables) ||
    value.variables.length > MAX_DISCOVERY_VARIABLES ||
    Object.keys(value).length !== 5
  ) {
    throw new Error("Open Wrangler received malformed interactive R discovery data.");
  }
  const variables = decodeRTransportDiscoveryVariables(
    value.variables,
    MAX_VARIABLE_NAME_BYTES,
    "Open Wrangler received malformed interactive R variable data."
  );
  return Object.freeze({ variables, truncated: value.truncated });
}

export function decodeAttachmentResponse(
  payload: string,
  expectedNonce: string,
  expectedBundleId: string,
  expectedProcessId: number
): void {
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    throw new Error("Open Wrangler received malformed R terminal attachment data.");
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 4 ||
    value.protocolVersion !== INTERACTIVE_PROTOCOL_VERSION ||
    value.nonce !== expectedNonce ||
    value.bundleId !== expectedBundleId ||
    value.processId !== expectedProcessId
  ) {
    throw new Error("Open Wrangler could not verify the selected R terminal process.");
  }
}

export function decodeTeardownResponse(payload: string, requestId: string): void {
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    throw new Error("Open Wrangler received malformed interactive R teardown data.");
  }
  if (isRecord(value) && isRecord(value.response) && value.response.kind === "error") {
    const diagnostic = decodeRKernelResponseJson(payload, requestId);
    if (diagnostic.kind === "error") throw new RKernelDiagnosticError(diagnostic);
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    value.protocolVersion !== INTERACTIVE_PROTOCOL_VERSION ||
    value.requestId !== requestId ||
    value.status !== "closed"
  ) {
    throw new Error("Open Wrangler received malformed interactive R teardown data.");
  }
}

export function validatePrivateDirectory(metadata: BigIntStats, label: string): BigIntStats {
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.nlink < 1n) {
    throw new Error(`Open Wrangler rejected an invalid ${label}.`);
  }
  return metadata;
}

export function sameDirectoryIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.gid === right.gid
  );
}
