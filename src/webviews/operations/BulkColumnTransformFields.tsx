import { useState } from "react";
import type { ColumnReference, ColumnSchema, OperationKind, TransformStep } from "../../shared/protocol";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import { compatibleColumns, operationColumnTypes } from "./operationFieldCompatibility";
import { ColumnReferencesSelect, TextField } from "./operationFormControls";

const TEXT_KINDS = new Set<OperationKind>(["stripText", "capitalizeText", "lowerText", "upperText"]);

export function BulkColumnTransformFields({
  kind,
  columns,
  initial
}: {
  kind: Extract<OperationKind, "stripText" | "capitalizeText" | "lowerText" | "upperText" | "roundNumber">;
  columns: ColumnSchema[];
  initial?: TransformStep;
}) {
  const compatible = compatibleColumns(columns, operationColumnTypes(kind));
  const initialParams =
    initial?.kind === kind
      ? (initial.params as {
          readonly column?: ColumnReference;
          readonly columns?: readonly ColumnReference[];
          readonly newColumn?: unknown;
          readonly characters?: unknown;
          readonly decimals?: unknown;
        })
      : undefined;
  const initialIds = initialParams
    ? operationColumnReferences(initialParams)
        .map((reference) => reference.id)
        .filter((id) => compatible.some((column) => column.id === id))
    : [];
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialIds.length > 0 ? initialIds : compatible[0] ? [compatible[0].id] : []
  );
  const selected = selectedIds
    .map((id) => compatible.find((column) => column.id === id))
    .filter((column): column is ColumnSchema => column !== undefined);
  const text = TEXT_KINDS.has(kind);
  const newColumnDefault =
    initialParams && "newColumn" in initialParams && typeof initialParams.newColumn === "string"
      ? initialParams.newColumn
      : "";
  const charactersDefault =
    initialParams && "characters" in initialParams && typeof initialParams.characters === "string"
      ? initialParams.characters
      : "";
  const decimalsDefault =
    initialParams && "decimals" in initialParams && typeof initialParams.decimals === "number"
      ? String(initialParams.decimals)
      : "0";
  return (
    <>
      <ColumnReferencesSelect
        name="columns"
        label={text ? "Text columns" : "Numeric columns"}
        searchLabel={text ? "Search text columns" : "Search numeric columns"}
        columns={compatible}
        defaultValue={selectedIds}
        value={selectedIds}
        onChange={setSelectedIds}
      />
      {compatible.length === 0 && (
        <p className="operationCompatibilityNote">
          {text
            ? "No text columns are available. Cast a column to text first."
            : "No numeric columns are available. Cast a column to a numeric type first."}
        </p>
      )}
      {kind === "stripText" && (
        <TextField name="characters" label="Characters (blank means whitespace)" defaultValue={charactersDefault} />
      )}
      {kind === "roundNumber" && (
        <TextField
          name="decimals"
          label="Decimal places"
          type="number"
          step={1}
          defaultValue={decimalsDefault}
          required
        />
      )}
      {selected.length === 1 && (
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={newColumnDefault} />
      )}
      {selected.length > 1 && (
        <p className="panelNote">
          Each selected column is updated in place. Leave the selection at one column to write a separate output column.
        </p>
      )}
    </>
  );
}
