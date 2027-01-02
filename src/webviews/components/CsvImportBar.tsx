import { useState } from "react";
import type { SessionSource } from "../../shared/protocol";

export type DelimitedImportOptions = Pick<
  NonNullable<SessionSource["importOptions"]>,
  | "delimiter"
  | "encoding"
  | "quoteChar"
  | "hasHeader"
  | "lineEnding"
  | "skipRows"
  | "decimalSeparator"
  | "naValues"
  | "commentPrefix"
  | "rowLimit"
>;

interface CsvImportBarProps {
  readonly source: SessionSource;
  readonly busy: boolean;
  readonly onApply: (importOptions: DelimitedImportOptions) => void;
  readonly onClose: () => void;
}

const DELIMITER_PRESETS = [
  { label: "Comma (,)", value: "," },
  { label: "Semicolon (;)", value: ";" },
  { label: "Tab (\\t)", value: "\t" },
  { label: "Pipe (|)", value: "|" }
] as const;

const ENCODINGS = ["utf-8", "utf8-lossy", "utf-16le", "utf-16be", "iso-8859-1", "windows-1252"] as const;

export function isDelimitedFileSource(source: SessionSource | undefined): boolean {
  if (!source || source.kind !== "file") return false;
  const location = source.path ?? source.uri ?? source.label ?? "";
  return /\.(?:csv|tsv)(?:\.(?:gz|zst))?$/iu.test(location);
}

function defaultDelimiterFor(source: SessionSource): string {
  const location = source.path ?? source.uri ?? source.label ?? "";
  return /\.tsv(?:\.(?:gz|zst))?$/iu.test(location) ? "\t" : ",";
}

export function CsvImportBar({ source, busy, onApply, onClose }: CsvImportBarProps) {
  const current = source.importOptions;
  const fallbackDelimiter = defaultDelimiterFor(source);
  const initialDelimiter = current?.delimiter ?? fallbackDelimiter;
  const isPresetDelimiter = DELIMITER_PRESETS.some((preset) => preset.value === initialDelimiter);

  const [delimiterMode, setDelimiterMode] = useState<string>(isPresetDelimiter ? initialDelimiter : "custom");
  const [customDelimiter, setCustomDelimiter] = useState<string>(isPresetDelimiter ? "," : initialDelimiter);
  const [encoding, setEncoding] = useState<string>(current?.encoding ?? "utf-8");
  const [hasHeader, setHasHeader] = useState<boolean>(current?.hasHeader ?? true);
  const [quoteChar, setQuoteChar] = useState<string>(current?.quoteChar ?? '"');
  const [decimalSeparator, setDecimalSeparator] = useState<"." | ",">(current?.decimalSeparator ?? ".");
  const [skipRowsText, setSkipRowsText] = useState<string>(String(current?.skipRows ?? 0));
  const [commentPrefix, setCommentPrefix] = useState<string>(current?.commentPrefix ?? "");
  const [naValuesText, setNaValuesText] = useState<string>((current?.naValues ?? []).join(", "));
  const [rowLimitText, setRowLimitText] = useState<string>(
    current?.rowLimit !== undefined ? String(current.rowLimit) : ""
  );
  const [error, setError] = useState<string | undefined>();

  const submit = (): void => {
    const delimiter = delimiterMode === "custom" ? customDelimiter : delimiterMode;
    if ([...delimiter].length !== 1) {
      setError("Delimiter must be exactly one character.");
      return;
    }
    if ([...quoteChar].length !== 1) {
      setError("Quote character must be exactly one character.");
      return;
    }
    if (delimiter === quoteChar) {
      setError("Delimiter and quote character must differ.");
      return;
    }
    if (delimiter === decimalSeparator) {
      setError("Delimiter and decimal separator must differ.");
      return;
    }
    const skipRows = Number(skipRowsText.trim() || "0");
    if (!Number.isSafeInteger(skipRows) || skipRows < 0 || skipRows > 1_000_000) {
      setError("Skip rows must be an integer between 0 and 1,000,000.");
      return;
    }
    if (commentPrefix.length > 0 && [...commentPrefix].length !== 1) {
      setError("Comment prefix must be empty or a single character.");
      return;
    }
    const trimmedLimit = rowLimitText.trim();
    let rowLimit: number | undefined;
    if (trimmedLimit.length > 0) {
      const parsed = Number(trimmedLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10_000_000) {
        setError("Row limit must be an integer between 1 and 10,000,000.");
        return;
      }
      rowLimit = parsed;
    }
    const trimmedNa = naValuesText.trim();
    const naValues =
      trimmedNa.length > 0
        ? trimmedNa
            .split(",")
            .map((token) => token.trim())
            .filter((token) => token.length > 0)
            .slice(0, 32)
        : undefined;

    setError(undefined);
    onApply({
      delimiter,
      encoding,
      quoteChar,
      hasHeader,
      ...(current?.lineEnding ? { lineEnding: current.lineEnding } : {}),
      ...(skipRows > 0 ? { skipRows } : {}),
      ...(decimalSeparator !== "." ? { decimalSeparator } : {}),
      ...(naValues && naValues.length > 0 ? { naValues } : {}),
      ...(commentPrefix.length === 1 ? { commentPrefix } : {}),
      ...(rowLimit !== undefined ? { rowLimit } : {})
    });
  };

  const resetDefaults = (): void => {
    setDelimiterMode(fallbackDelimiter);
    setCustomDelimiter(",");
    setEncoding("utf-8");
    setHasHeader(true);
    setQuoteChar('"');
    setDecimalSeparator(".");
    setSkipRowsText("0");
    setCommentPrefix("");
    setNaValuesText("");
    setRowLimitText("");
    setError(undefined);
    onApply({
      delimiter: fallbackDelimiter,
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
  };

  return (
    <form
      className="csvImportBar"
      aria-label="CSV import options"
      data-testid="csv-import-bar"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="csvImportFields">
        <label className="csvImportField">
          <span>Delimiter</span>
          <select
            aria-label="Delimiter"
            value={delimiterMode}
            disabled={busy}
            onChange={(event) => setDelimiterMode(event.target.value)}
          >
            {DELIMITER_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
            <option value="custom">Custom…</option>
          </select>
        </label>
        {delimiterMode === "custom" && (
          <label className="csvImportField csvImportFieldCompact">
            <span>Char</span>
            <input
              type="text"
              aria-label="Custom delimiter"
              maxLength={2}
              value={customDelimiter}
              disabled={busy}
              onChange={(event) => setCustomDelimiter(event.target.value)}
            />
          </label>
        )}
        <label className="csvImportField">
          <span>Encoding</span>
          <select
            aria-label="Encoding"
            value={encoding}
            disabled={busy}
            onChange={(event) => setEncoding(event.target.value)}
          >
            {ENCODINGS.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label className="csvImportField csvImportFieldCompact">
          <span>Decimal</span>
          <select
            aria-label="Decimal separator"
            value={decimalSeparator}
            disabled={busy}
            onChange={(event) => setDecimalSeparator(event.target.value === "," ? "," : ".")}
          >
            <option value=".">Dot (.)</option>
            <option value=",">Comma (,)</option>
          </select>
        </label>
        <label className="csvImportField csvImportFieldCompact">
          <span>Quote</span>
          <input
            type="text"
            aria-label="Quote character"
            maxLength={2}
            value={quoteChar}
            disabled={busy}
            onChange={(event) => setQuoteChar(event.target.value)}
          />
        </label>
        <label className="csvImportField csvImportFieldCompact">
          <span>Skip rows</span>
          <input
            type="number"
            aria-label="Skip rows"
            min={0}
            max={1_000_000}
            value={skipRowsText}
            disabled={busy}
            onChange={(event) => setSkipRowsText(event.target.value)}
          />
        </label>
        <label className="csvImportField csvImportFieldCompact">
          <span>Comment</span>
          <input
            type="text"
            aria-label="Comment prefix"
            placeholder="#"
            maxLength={2}
            value={commentPrefix}
            disabled={busy}
            onChange={(event) => setCommentPrefix(event.target.value)}
          />
        </label>
        <label className="csvImportField">
          <span>NA tokens</span>
          <input
            type="text"
            aria-label="Custom NA tokens"
            placeholder="NA, N/A, -"
            value={naValuesText}
            disabled={busy}
            onChange={(event) => setNaValuesText(event.target.value)}
          />
        </label>
        <label className="csvImportField csvImportFieldCompact">
          <span>Row limit</span>
          <input
            type="number"
            aria-label="Row limit"
            placeholder="All"
            min={1}
            max={10_000_000}
            value={rowLimitText}
            disabled={busy}
            onChange={(event) => setRowLimitText(event.target.value)}
          />
        </label>
        <label className="csvImportCheckbox">
          <input
            type="checkbox"
            aria-label="First row is header"
            checked={hasHeader}
            disabled={busy}
            onChange={(event) => setHasHeader(event.target.checked)}
          />
          <span>Header</span>
        </label>
      </div>
      <div className="csvImportActions">
        <button type="submit" className="toolbarPrimaryButton" disabled={busy}>
          Apply &amp; Reload
        </button>
        <button type="button" className="toolbarButton" disabled={busy} onClick={resetDefaults}>
          Reset
        </button>
        <button type="button" className="toolbarButton" disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
      {error && (
        <div className="csvImportError" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
