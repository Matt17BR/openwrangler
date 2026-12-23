export interface RequestProgressNotice {
  readonly stage: string;
  readonly message: string;
  readonly completed?: number;
  readonly total?: number;
}

export interface HostRequestProgressMessage {
  readonly kind: "requestProgress";
  readonly progress: RequestProgressNotice | null;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function decodeRequestProgressNotice(value: unknown): RequestProgressNotice | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.stage !== "string" ||
    record.stage.length === 0 ||
    record.stage.length > 64 ||
    typeof record.message !== "string" ||
    record.message.length === 0 ||
    record.message.length > 512 ||
    (record.completed !== undefined && !isNonNegativeSafeInteger(record.completed)) ||
    (record.total !== undefined && !isNonNegativeSafeInteger(record.total))
  ) {
    return undefined;
  }
  return {
    stage: record.stage,
    message: record.message,
    ...(record.completed === undefined ? {} : { completed: record.completed }),
    ...(record.total === undefined ? {} : { total: record.total })
  };
}

export function requestProgressPercent(progress: RequestProgressNotice): number | undefined {
  if (progress.completed === undefined || progress.total === undefined || progress.total <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.floor((progress.completed / progress.total) * 100)));
}

export function requestProgressDetail(progress: RequestProgressNotice): string | undefined {
  const percent = requestProgressPercent(progress);
  if (percent !== undefined) return `${percent}%`;
  if (progress.completed !== undefined) return `${progress.completed.toLocaleString("en-US")} processed`;
  return undefined;
}
