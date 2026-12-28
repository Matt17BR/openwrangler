import type { ColumnSchema, DataBackend } from "../../shared/protocol";
import { compatibleColumns, operationColumnTypes } from "./operationFieldCompatibility";
import { ColumnReferenceSelect, SelectField, TextField } from "./operationFormControls";
import { columnReferenceId } from "./operationParams";

export type DatetimeOperationKind =
  "extractDatetimePart" | "truncateDatetime" | "dateDiff" | "dateAdd" | "convertTimezone" | "formatDatetime";

export function DatetimeFields({
  kind,
  backend,
  columns,
  params
}: {
  kind: DatetimeOperationKind;
  backend: DataBackend;
  columns: ColumnSchema[];
  params: Record<string, unknown>;
}) {
  const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
  const param = (name: string, fallback = "") => String(params[name] ?? fallback);
  const initialRef = (name: string) => columnReferenceId(params[name]) ?? datetimeColumns[0]?.id;

  if (kind === "extractDatetimePart") {
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialRef("column")}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="part"
          label="Datetime part"
          defaultValue={param("part", "year")}
          options={[
            ["year", "Year"],
            ["quarter", "Quarter"],
            ["month", "Month"],
            ["week", "ISO week"],
            ["day", "Day of month"],
            ["weekday", "ISO weekday (Monday is 1)"],
            ["hour", "Hour"],
            ["minute", "Minute"],
            ["second", "Second"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "truncateDatetime") {
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialRef("column")}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="part"
          label="Truncate to"
          defaultValue={param("part", "day")}
          options={[
            ["year", "Year"],
            ["month", "Month"],
            ["week", "ISO week (Monday)"],
            ["day", "Day"],
            ["hour", "Hour"],
            ["minute", "Minute"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "dateDiff") {
    return (
      <>
        <ColumnReferenceSelect
          name="startColumn"
          label="Start column"
          columns={datetimeColumns}
          defaultValue={initialRef("startColumn")}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <ColumnReferenceSelect
          name="endColumn"
          label="End column"
          columns={datetimeColumns}
          defaultValue={initialRef("endColumn")}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="unit"
          label="Difference unit"
          defaultValue={param("unit", "day")}
          options={[
            ["day", "Days"],
            ["hour", "Hours"],
            ["second", "Seconds"]
          ]}
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "date_difference")} required />
      </>
    );
  }
  if (kind === "dateAdd") {
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialRef("column")}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <TextField
          name="amount"
          label="Amount"
          type="number"
          step={1}
          min={-1_000_000}
          max={1_000_000}
          defaultValue={param("amount", "1")}
          required
        />
        <SelectField
          name="unit"
          label="Unit"
          defaultValue={param("unit", "day")}
          options={[
            ["year", "Years"],
            ["quarter", "Quarters"],
            ["month", "Months"],
            ["week", "Weeks"],
            ["day", "Days"],
            ["hour", "Hours"],
            ["minute", "Minutes"],
            ["second", "Seconds"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "convertTimezone") {
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Datetime column"
          columns={datetimeColumns}
          defaultValue={initialRef("column")}
          emptyMessage="No datetime columns are available. Cast a column to Datetime first."
        />
        <TextField
          name="timezone"
          label="Timezone"
          defaultValue={param("timezone", "UTC")}
          required
          maxLength={255}
          description="Enter an IANA timezone such as UTC, Europe/Paris, or America/New_York."
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  return (
    <>
      <ColumnReferenceSelect
        name="column"
        label="Date or datetime column"
        columns={datetimeColumns}
        defaultValue={initialRef("column")}
        emptyMessage="No date or datetime columns are available. Cast a column first."
      />
      <TextField
        name="format"
        label="strftime format"
        defaultValue={param("format", "%Y-%m-%d")}
        required
        maxUtf8Bytes={backend === "r" ? 8_192 : undefined}
        description={backend === "r" ? "Native R datetime formats can use up to 8,192 UTF-8 bytes." : undefined}
      />
      <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
    </>
  );
}
