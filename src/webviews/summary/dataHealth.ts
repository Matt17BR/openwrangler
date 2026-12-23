import type {
  ColumnReference,
  ColumnSchema,
  ColumnSummary,
  DataHealthFinding,
  DataHealthFindingKind,
  TransformStep
} from "../../shared/protocol";

const supportedPrimaryKeyTypes = new Set<ColumnSchema["type"]>([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration"
]);

export const dataHealthFindingLabels: Readonly<Record<DataHealthFindingKind, string>> = {
  mixedDateFormats: "Mixed date formats",
  leadingTrailingWhitespace: "Leading or trailing whitespace",
  caseInconsistency: "Case inconsistency",
  constantColumn: "Constant column",
  nearAllNull: "Nearly all null",
  extremeOutliers: "Extreme outliers",
  candidatePrimaryKey: "Candidate primary key"
};

function referenceFor(schema: ColumnSchema): ColumnReference {
  return { id: schema.id, name: schema.name };
}

function findingId(kind: DataHealthFindingKind, columnId: string): string {
  const safe = columnId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120) || "column";
  let hash = 2166136261;
  for (const character of `${kind}:${columnId}`) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `health-${kind}-${safe}-${hash.toString(16).padStart(8, "0")}`.slice(0, 256);
}

function boundedExamples(examples: readonly string[]): DataHealthFinding["examples"] {
  const bounded: string[] = [];
  for (const example of examples) {
    const value = example.length <= 1024 ? example : `${example.slice(0, 1023)}…`;
    if (!bounded.includes(value)) bounded.push(value);
    if (bounded.length >= 5) break;
  }
  return bounded as DataHealthFinding["examples"];
}

function draftStep(id: string, kind: TransformStep["kind"], params: Record<string, unknown>): TransformStep {
  return { id, kind, params } as TransformStep;
}

/**
 * Derive the findings that are exact from summaries already loaded for column profiles.
 * Value-pattern checks that need a bounded scan are added by the on-demand server scan.
 */
export function summaryDerivedHealthFindings(
  summaries: readonly ColumnSummary[],
  schemaById: ReadonlyMap<string, ColumnSchema>
): DataHealthFinding[] {
  const findings: DataHealthFinding[] = [];
  for (const summary of summaries) {
    const schema = schemaById.get(summary.columnId);
    if (!schema) continue;
    const reference = referenceFor(schema);
    const missing = summary.nullCount + summary.nanCount;
    const valid = Math.max(0, summary.totalCount - missing);
    const addFinding = (
      kind: DataHealthFindingKind,
      severity: DataHealthFinding["severity"],
      message: string,
      count: number,
      examples: readonly string[],
      suggestedStep: TransformStep
    ) => {
      if (findings.length >= 256) return;
      findings.push({
        id: findingId(kind, schema.id),
        kind,
        severity,
        columnId: schema.id,
        column: schema.name,
        message,
        count: Math.max(0, Math.trunc(count)),
        examples: boundedExamples(examples),
        suggestedStep
      });
    };

    if (valid > 0 && summary.distinctCount === 1) {
      const id = findingId("constantColumn", schema.id);
      addFinding(
        "constantColumn",
        "warning",
        `All ${valid.toLocaleString()} non-missing values in "${schema.name}" are identical.`,
        valid,
        summary.topValues.slice(0, 1).map((value) => value.value),
        draftStep(id, "dropColumns", { columns: [reference] })
      );
    }

    if (summary.totalCount > 0 && missing > 0 && missing / summary.totalCount >= 0.95) {
      const id = findingId("nearAllNull", schema.id);
      const percent = (missing / summary.totalCount) * 100;
      addFinding(
        "nearAllNull",
        "warning",
        `${missing.toLocaleString()} of ${summary.totalCount.toLocaleString()} values (${percent.toFixed(1)}%) in "${schema.name}" are missing.`,
        missing,
        [],
        draftStep(id, "dropColumns", { columns: [reference] })
      );
    }

    if (
      summary.totalCount > 0 &&
      missing === 0 &&
      summary.distinctCount === summary.totalCount &&
      supportedPrimaryKeyTypes.has(schema.type)
    ) {
      const id = findingId("candidatePrimaryKey", schema.id);
      addFinding(
        "candidatePrimaryKey",
        "info",
        `"${schema.name}" has no missing values and all ${summary.totalCount.toLocaleString()} values are distinct; it can identify rows.`,
        summary.totalCount,
        summary.topValues.slice(0, 3).map((value) => value.value),
        draftStep(id, "dropDuplicates", { columns: [reference], keep: "first" })
      );
    }
  }
  return findings;
}
