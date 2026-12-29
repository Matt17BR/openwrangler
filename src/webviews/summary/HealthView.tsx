import type {
  ColumnSchema,
  ColumnSummary,
  DataHealthFinding,
  DataHealthResponse,
  SessionMetadata,
  TransformStep
} from "../../shared/protocol";
import { operationByKind, supportsOperation } from "../../shared/operations";
import { dataHealthFindingLabels, summaryDerivedHealthFindings } from "./dataHealth";

interface HealthViewProps {
  metadata: SessionMetadata | undefined;
  schema: readonly ColumnSchema[];
  summaries: readonly ColumnSummary[];
  dataHealth?: DataHealthResponse;
  pending: boolean;
  error?: string;
  stagingDisabledReason?: string;
  onRescan(): void;
  onStageStep(step: TransformStep): void;
}

export function HealthView({
  metadata,
  schema,
  summaries,
  dataHealth,
  pending,
  error,
  stagingDisabledReason,
  onRescan,
  onStageStep
}: HealthViewProps) {
  const schemaById = new Map(schema.map((column) => [column.id, column]));
  const summaryFindings = summaryDerivedHealthFindings(summaries, schemaById);
  const findings = dataHealth?.findings ?? summaryFindings;
  const warningCount = findings.filter((finding) => finding.severity === "warning").length;
  const infoCount = findings.length - warningCount;
  const missingSummaryCount = schema.filter(
    (column) => !summaries.some((summary) => summary.columnId === column.id)
  ).length;

  return (
    <div className="summaryViewContent healthView">
      <header className="summaryDatasetHeader healthHeader">
        <div>
          <span className="summaryEyebrow">Automated checks</span>
          <h2>Data health</h2>
        </div>
        <button type="button" className="secondaryButton" disabled={pending || !metadata} onClick={() => onRescan()}>
          {pending ? "Scanning..." : dataHealth ? "Rescan" : "Scan value patterns"}
        </button>
      </header>

      <div className="healthSummary" role="status" aria-live="polite">
        {dataHealth ? (
          <>
            <span>
              {findings.length.toLocaleString()} {findings.length === 1 ? "finding" : "findings"} across{" "}
              {dataHealth.scannedRows.toLocaleString()} rows
            </span>
            <span className="healthCounts">
              {warningCount} warning{warningCount === 1 ? "" : "s"} · {infoCount} info
            </span>
          </>
        ) : (
          <span>
            {pending
              ? `Checking ${schema.length} columns for value patterns...`
              : `${findings.length} summary finding${findings.length === 1 ? "" : "s"} ready; scan to inspect value patterns.`}
          </span>
        )}
      </div>
      {pending && dataHealth && (
        <p className="mutedText" role="status" aria-live="polite">
          Rescanning value patterns...
        </p>
      )}
      {!dataHealth && missingSummaryCount > 0 && (
        <p className="mutedText" role="status">
          Waiting for {missingSummaryCount} column {missingSummaryCount === 1 ? "summary" : "summaries"}...
        </p>
      )}
      {dataHealth?.sampled && (
        <p className="mutedText">Value-pattern checks sample up to 10,000 non-missing values per column.</p>
      )}
      {error && !pending && (
        <div className="compareError" role="alert">
          <span>{error}</span>
          <button type="button" className="secondaryButton" onClick={() => onRescan()}>
            Retry scan
          </button>
        </div>
      )}

      {findings.length === 0 ? (
        <p className="summaryPlaceholder">
          {pending ? "Profiling data health..." : "No data health findings for the current view."}
        </p>
      ) : (
        <div className="healthFindingList">
          {findings.map((finding) => (
            <HealthFindingCard
              key={finding.id}
              finding={finding}
              stagingDisabledReason={
                stagingDisabledReason ??
                (finding.suggestedStep &&
                metadata &&
                !supportsOperation(metadata.capabilities, finding.suggestedStep.kind)
                  ? "That cleaning operation is not available for this dataframe."
                  : undefined)
              }
              onStageStep={onStageStep}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function HealthFindingCard({
  finding,
  stagingDisabledReason,
  onStageStep
}: {
  finding: DataHealthFinding;
  stagingDisabledReason?: string;
  onStageStep(step: TransformStep): void;
}) {
  const suggestion = finding.suggestedStep;
  return (
    <article
      className={`healthFindingCard severity-${finding.severity}`}
      aria-labelledby={`health-finding-${finding.id}`}
      data-health-kind={finding.kind}
    >
      <header className="healthFindingHeader">
        <div>
          <span className={`healthSeverityBadge ${finding.severity}`}>
            {finding.severity === "warning" ? "Warning" : "Info"}
          </span>
          <h3 id={`health-finding-${finding.id}`}>{dataHealthFindingLabels[finding.kind]}</h3>
        </div>
        <span className="healthFindingColumn" title={finding.column}>
          {finding.column}
        </span>
      </header>
      <p className="healthFindingMessage">{finding.message}</p>
      {finding.examples.length > 0 && (
        <div className="healthFindingExamples">
          <span className="healthFindingExamplesLabel">Examples</span>
          <ul>
            {finding.examples.map((example, index) => (
              <li key={`${example}-${index}`} title={example}>
                <code>{example}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="healthFindingFooter">
        <span className="healthFindingCount">{finding.count.toLocaleString()} affected</span>
        {suggestion && (
          <button
            type="button"
            className="secondaryButton healthStageButton"
            disabled={stagingDisabledReason !== undefined}
            title={
              stagingDisabledReason ??
              `Preview ${operationByKind(suggestion.kind)?.title ?? suggestion.kind} for ${finding.column}`
            }
            onClick={() => onStageStep(suggestion)}
          >
            Stage draft step
          </button>
        )}
      </div>
    </article>
  );
}
