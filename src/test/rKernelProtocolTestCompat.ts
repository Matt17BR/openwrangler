import { PROTOCOL_VERSION } from "../shared/protocol";
import {
  decodeRKernelResponseJson as decodeCanonicalRKernelResponseJson,
  encodeRKernelRequest as encodeCanonicalRKernelRequest,
  type RKernelRequest as CanonicalRKernelRequest,
  type RKernelResponse,
  type RKernelResponseDecodeContext
} from "../extension/r/rRuntimeProtocol";

export const R_KERNEL_TRANSPORT_VERSION = PROTOCOL_VERSION;

export interface LegacyRKernelRequest {
  readonly transportVersion?: unknown;
  readonly protocolVersion?: unknown;
  readonly requestId: string;
  readonly kind: string;
  readonly request?: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly payload?: any;
  readonly [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalRequest(request: unknown): unknown {
  if (!isRecord(request)) return request;
  if ("protocolVersion" in request && "request" in request) return request;
  if (!("transportVersion" in request) && !("payload" in request)) return request;
  const { transportVersion, requestId, kind, payload, ...rest } = request;
  const body = isRecord(payload) ? { kind, ...payload } : payload;
  return {
    protocolVersion: transportVersion,
    requestId,
    priority: "interactive",
    request: body,
    ...rest
  };
}

export function encodeTestRKernelRequest(request: unknown): string {
  return encodeCanonicalRKernelRequest(canonicalRequest(request) as CanonicalRKernelRequest);
}

export function legacyParsedRequest(request: unknown): LegacyRKernelRequest {
  const encoded = JSON.parse(encodeTestRKernelRequest(request)) as Record<string, unknown>;
  if (!isRecord(request) || !("transportVersion" in request)) return encoded as unknown as LegacyRKernelRequest;
  const canonicalBody = encoded.request;
  if (!isRecord(canonicalBody)) return encoded as unknown as LegacyRKernelRequest;
  const { kind, ...payload } = canonicalBody;
  return {
    transportVersion: encoded.protocolVersion,
    requestId: encoded.requestId as string,
    kind: kind as string,
    payload
  };
}

export function decodeTestRKernelResponseJson(
  payload: string,
  expectedRequestId: string,
  context: RKernelResponseDecodeContext = {}
): RKernelResponse & { readonly transportVersion: number; readonly requestId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return decodeCanonicalRKernelResponseJson(payload, expectedRequestId, context) as never;
  }
  let canonicalPayload = payload;
  if (isRecord(parsed) && !("protocolVersion" in parsed && "response" in parsed)) {
    const { transportVersion, requestId, ...body } = parsed;
    canonicalPayload = JSON.stringify({
      protocolVersion: transportVersion,
      requestId,
      response: body
    });
  }
  const decoded = decodeCanonicalRKernelResponseJson(canonicalPayload, expectedRequestId, context);
  return Object.freeze({
    transportVersion: R_KERNEL_TRANSPORT_VERSION,
    requestId: expectedRequestId,
    ...decoded
  }) as RKernelResponse & { readonly transportVersion: number; readonly requestId: string };
}
