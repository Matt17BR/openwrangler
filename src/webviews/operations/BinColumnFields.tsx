import { useId, useMemo, useState } from "react";
import type { ColumnSchema, ColumnSummary, TransformStep } from "../../shared/protocol";
import { columnTypePresentation } from "../columnTypes";
import { NumericHistogram, histogramEdgeFormatter } from "../visualizations/NumericHistogram";
import { binningCutLines, type BinningMethod } from "./binningPreview";
import { compatibleColumns, operationColumnTypes } from "./operationFieldCompatibility";
import { ColumnReferenceSelect, SelectField, TextField } from "./operationFormControls";

export function BinColumnFields({
  columns,
  summaries,
  initial
}: {
  columns: ColumnSchema[];
  summaries?: readonly ColumnSummary[];
  initial?: TransformStep;
}) {
  const initialParams = initial?.kind === "binColumn" ? initial.params : undefined;
  const numericColumns = compatibleColumns(columns, operationColumnTypes("binColumn"));
  const savedColumnId = initialParams?.column.id;
  const [columnId, setColumnId] = useState(() =>
    savedColumnId && numericColumns.some((column) => column.id === savedColumnId)
      ? savedColumnId
      : (numericColumns[0]?.id ?? "")
  );
  const selectedColumn = numericColumns.find((column) => column.id === columnId) ?? numericColumns[0];
  const [method, setMethod] = useState<BinningMethod>(initialParams?.method ?? "equalWidth");
  const [binCount, setBinCount] = useState(String(initialParams?.binCount ?? 4));
  const [quantile, setQuantile] = useState<"quartiles" | "deciles">(initialParams?.quantile ?? "quartiles");
  const [thresholds, setThresholds] = useState(
    initialParams?.thresholds === undefined ? "" : initialParams.thresholds.join(", ")
  );
  const summary = summaries?.find((candidate) => candidate.columnId === selectedColumn?.id);
  const visualization = summary?.visualization?.kind === "numeric" ? summary.visualization : undefined;
  const methodHelpId = useId();
  const cutLines = useMemo(
    () =>
      binningCutLines({
        method,
        binCount: Number(binCount),
        quantile,
        thresholds,
        summary
      }),
    [binCount, method, quantile, summary, thresholds]
  );
  const formatEdge = useMemo(() => histogramEdgeFormatter(summary?.numeric), [summary]);
  return (
    <>
      <ColumnReferenceSelect
        name="column"
        label="Numeric column"
        columns={numericColumns}
        value={selectedColumn?.id ?? ""}
        onChange={setColumnId}
        emptyMessage="No numeric columns are available. Cast a column to a numeric type first."
      />
      <SelectField
        name="method"
        label="Binning method"
        defaultValue={method}
        value={method}
        onChange={(value) => setMethod(value as BinningMethod)}
        options={[
          ["equalWidth", "Equal-width bins"],
          ["quantile", "Quantile bins"],
          ["custom", "Custom thresholds"]
        ]}
      />
      {method === "equalWidth" ? (
        <TextField
          name="binCount"
          label="Number of bins"
          type="number"
          min={2}
          max={64}
          step={1}
          inputMode="numeric"
          defaultValue={binCount}
          value={binCount}
          onChange={setBinCount}
          required
          description="Uses the finite minimum and maximum. Values equal to a cut stay in the lower bin."
        />
      ) : method === "quantile" ? (
        <SelectField
          name="quantile"
          label="Quantile groups"
          defaultValue={quantile}
          value={quantile}
          onChange={(value) => setQuantile(value as "quartiles" | "deciles")}
          options={[
            ["quartiles", "Quartiles (4 bins)"],
            ["deciles", "Deciles (10 bins)"]
          ]}
        />
      ) : (
        <TextField
          name="thresholds"
          label="Thresholds (ascending)"
          defaultValue={thresholds}
          value={thresholds}
          onChange={setThresholds}
          required
          description="Enter 1 to 64 finite comma or space separated cut values in strictly ascending order."
        />
      )}
      <TextField name="newColumn" label="New column" defaultValue={initialParams?.newColumn ?? "value_bin"} required />
      {selectedColumn && visualization && (
        <div className="binHistogramPreview">
          <p className="panelNote" id={methodHelpId}>
            Live cut lines on {columnTypePresentation(selectedColumn).label.toLowerCase()} column{" "}
            <strong>{selectedColumn.name}</strong>. Cut positions use the current profile summary.
          </p>
          <NumericHistogram
            visualization={visualization}
            summary={summary?.numeric}
            cutLines={cutLines}
            ariaDescribedBy={methodHelpId}
          />
          {cutLines.length === 0 && (
            <p className="panelNote">Enter valid cuts or choose a numeric column with finite values to preview bins.</p>
          )}
          {cutLines.length > 0 && (
            <p className="panelNote binCutLineSummary">
              Cut lines: {cutLines.map((value) => formatEdge(value)).join(", ")}
            </p>
          )}
        </div>
      )}
    </>
  );
}
