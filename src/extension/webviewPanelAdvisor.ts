import { statSync } from "node:fs";
import type { OpenWranglerRequest, SessionMetadata, SessionSource } from "../shared/protocol";
import { getSetting } from "./configuration";
import { automaticBackends } from "./pythonEnvironmentModel";
import {
  DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB,
  DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS,
  engineAdvisorTargetsFor
} from "./webviewPanelHelpers";

export interface EngineAdvisorOffer {
  readonly sessionId: string;
  readonly revision: number;
  readonly current: "pandas";
  readonly engines: readonly ("polars" | "duckdb")[];
  readonly reason: string;
}

export interface EvaluateEngineAdvisorOptions {
  readonly source: SessionSource;
  readonly metadata: SessionMetadata | undefined;
  readonly requestKind: OpenWranglerRequest["kind"];
  readonly startedAt: number;
  readonly alreadyOfferedSessionId: string | undefined;
}

export function evaluateEngineAdvisor({
  source,
  metadata,
  requestKind,
  startedAt,
  alreadyOfferedSessionId
}: EvaluateEngineAdvisorOptions): EngineAdvisorOffer | undefined {
  if (source.kind !== "file" || !metadata || metadata.backend !== "pandas") return undefined;
  if (alreadyOfferedSessionId === metadata.sessionId) return undefined;

  const thresholdValue = getSetting<unknown>("engineAdvisorThresholdMs", DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS);
  const thresholdMs =
    typeof thresholdValue === "number" && Number.isInteger(thresholdValue) && thresholdValue >= 100
      ? Math.min(thresholdValue, 60_000)
      : DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS;
  const minFileValue = getSetting<unknown>("engineAdvisorMinFileMb", DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB);
  const minFileMb =
    typeof minFileValue === "number" && Number.isInteger(minFileValue) && minFileValue >= 1
      ? Math.min(minFileValue, 1_048_576)
      : DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB;

  let fileBytes: number | undefined;
  if (source.path && source.importOptions?.glob === undefined) {
    try {
      const details = statSync(source.path);
      if (details.isFile()) fileBytes = details.size;
    } catch {
      fileBytes = undefined;
    }
  }
  const elapsedMs = Date.now() - startedAt;
  const engines = engineAdvisorTargetsFor({
    backend: metadata.backend,
    requestKind,
    elapsedMs,
    thresholdMs,
    fileBytes,
    minFileMb,
    dataset: source.importOptions?.glob !== undefined,
    available: automaticBackends(source)
  });
  if (engines.length === 0) return undefined;
  const sizeLabel = fileBytes === undefined ? "" : ` (${Math.max(1, Math.round(fileBytes / (1024 * 1024)))} MB)`;
  const reason = `Pandas took ${(elapsedMs / 1000).toFixed(1)} s on this file${sizeLabel}. Polars and DuckDB can replay the confirmed plan with faster streaming execution.`;
  return {
    sessionId: metadata.sessionId,
    revision: metadata.revision,
    current: "pandas",
    engines,
    reason
  };
}
