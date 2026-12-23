export type EngineAdvisorTarget = "polars" | "duckdb";

export interface EngineAdvisorNotice {
  readonly sessionId: string;
  readonly revision: number;
  readonly current: "pandas";
  readonly engines: readonly EngineAdvisorTarget[];
  readonly reason: string;
}

export interface HostEngineAdvisorMessage {
  readonly kind: "engineAdvisor";
  readonly advisor: EngineAdvisorNotice | null;
}

export function decodeEngineAdvisorNotice(value: unknown): EngineAdvisorNotice | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0 ||
    record.current !== "pandas" ||
    !Array.isArray(record.engines) ||
    record.engines.length === 0 ||
    record.engines.some((engine) => engine !== "polars" && engine !== "duckdb") ||
    typeof record.reason !== "string" ||
    record.reason.length === 0 ||
    record.reason.length > 320
  ) {
    return undefined;
  }
  return {
    sessionId: record.sessionId,
    revision: record.revision,
    current: "pandas",
    engines: [...new Set(record.engines as EngineAdvisorTarget[])],
    reason: record.reason
  };
}
