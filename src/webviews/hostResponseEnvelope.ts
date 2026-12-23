import type { OpenWranglerResponse } from "../shared/protocol";
import { isRecord } from "../shared/runtimeGuards";

const HOST_RESPONSE_KINDS = new Set<OpenWranglerResponse["kind"]>([
  "initialized",
  "sessionOpened",
  "page",
  "datasetStats",
  "summary",
  "columnValues",
  "columnPairAnalysis",
  "dataHealth",
  "cellsFound",
  "lookupFileDescribed",
  "stepPreview",
  "stepInspection",
  "planUpdated",
  "dataExported",
  "sessionClosed",
  "cancelled",
  "error"
]);

const METADATA_RESPONSE_KINDS = new Set<OpenWranglerResponse["kind"]>([
  "sessionOpened",
  "page",
  "stepPreview",
  "planUpdated"
]);

function isNonNegativeInt(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

/**
 * Shallow envelope guard for messages posted from the trusted extension host.
 * Deep schema validation happens at the untrusted runtime boundary in the host.
 */
export function isHostProtocolResponse(value: unknown): value is OpenWranglerResponse {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  const kind = value.kind as OpenWranglerResponse["kind"];
  if (!HOST_RESPONSE_KINDS.has(kind)) return false;
  if (value.sessionId !== undefined && typeof value.sessionId !== "string") return false;
  if (value.revision !== undefined && !isNonNegativeInt(value.revision)) return false;
  if (METADATA_RESPONSE_KINDS.has(kind)) {
    const metadata = value.metadata;
    if (!isRecord(metadata) || typeof metadata.sessionId !== "string" || !isNonNegativeInt(metadata.revision)) {
      return false;
    }
  }
  if (kind === "planUpdated" && typeof value.action !== "string") return false;
  return true;
}
