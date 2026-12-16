import type { ColumnSchema } from "../shared/protocol";

export interface ColumnTypePresentation {
  icon: string;
  label: string;
  shortLabel: string;
  tone: "numeric" | "text" | "temporal" | "boolean" | "nested" | "neutral";
}

export function columnTypePresentation(column: Pick<ColumnSchema, "rawType" | "type">): ColumnTypePresentation {
  const rawType = column.rawType.toLowerCase();

  if (/(?:^|[^a-z])(?:category|categorical|enum|factor)(?:$|[^a-z])/u.test(rawType)) {
    return { icon: "codicon-symbol-enum", label: "Category", shortLabel: "cat", tone: "text" };
  }
  if (column.type === "duration" || /(?:duration|timedelta|interval)/u.test(rawType)) {
    return { icon: "codicon-clock", label: "Duration", shortLabel: "dur", tone: "temporal" };
  }
  if (
    column.type === "datetime" &&
    /(?:^|[^a-z])time(?:$|[^a-z])/u.test(rawType) &&
    !/(?:datetime|timestamp)/u.test(rawType)
  ) {
    return { icon: "codicon-clock", label: "Time", shortLabel: "time", tone: "temporal" };
  }

  switch (column.type) {
    case "string":
      return { icon: "codicon-symbol-string", label: "Text", shortLabel: "str", tone: "text" };
    case "integer":
      return {
        icon: "codicon-symbol-numeric",
        label: "Integer",
        shortLabel: /int32|i32/u.test(rawType) ? "i32" : /uint|u\d+/u.test(rawType) ? "u64" : "i64",
        tone: "numeric"
      };
    case "float":
      return {
        icon: "codicon-symbol-numeric",
        label: "Number",
        shortLabel: /float32|f32/u.test(rawType) ? "f32" : "f64",
        tone: "numeric"
      };
    case "decimal":
      return { icon: "codicon-symbol-numeric", label: "Decimal", shortLabel: "dec", tone: "numeric" };
    case "boolean":
      return { icon: "codicon-symbol-boolean", label: "Boolean", shortLabel: "bool", tone: "boolean" };
    case "datetime":
      return { icon: "codicon-calendar", label: "Date and time", shortLabel: "dt", tone: "temporal" };
    case "date":
      return { icon: "codicon-calendar", label: "Date", shortLabel: "date", tone: "temporal" };
    case "binary":
      return { icon: "codicon-file-binary", label: "Binary", shortLabel: "bin", tone: "neutral" };
    case "list":
      return { icon: "codicon-symbol-array", label: "List", shortLabel: "list", tone: "nested" };
    case "struct":
      return { icon: "codicon-symbol-object", label: "Struct", shortLabel: "obj", tone: "nested" };
    case "unknown":
      return { icon: "codicon-question", label: "Unknown", shortLabel: "?", tone: "neutral" };
  }
}
