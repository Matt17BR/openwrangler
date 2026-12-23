import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { LookupFileState } from "../../shared/lookupColumns";
import { validatePivotLongerOutputName } from "../../shared/pivotLonger";
import type { AppendFileParams } from "../../shared/protocol";
import { requestLookupFile, subscribeLookupFileState } from "./lookupFileChannel";

type DescribedLookupFile = Extract<LookupFileState, { status: "described" }>;
type AppendSource = "file" | "variable";

export function AppendFileFields({
  initial,
  onValidityChange
}: {
  initial?: AppendFileParams;
  onValidityChange?: (valid: boolean) => void;
}) {
  const [source, setSource] = useState<AppendSource>(initial?.variable !== undefined ? "variable" : "file");
  const [described, setDescribed] = useState<DescribedLookupFile>();
  const [pending, setPending] = useState<"choosing" | "reading" | undefined>(initial?.file ? "reading" : undefined);
  const [error, setError] = useState<string>();
  const [variable, setVariable] = useState(initial?.variable ?? "");
  const requestId = useRef<string | undefined>(undefined);
  const initialFile = useRef(initial?.file);

  const settle = useEffectEvent((id: string, state: LookupFileState) => {
    if (id !== requestId.current) return;
    requestId.current = undefined;
    setPending(undefined);
    if (state.status === "cancelled") return;
    if (state.status === "failed") {
      setError(state.message);
      return;
    }
    setError(undefined);
    setDescribed(state);
  });

  useEffect(() => {
    const unsubscribe = subscribeLookupFileState(settle);
    const saved = initialFile.current;
    if (saved) requestId.current = requestLookupFile(saved);
    return unsubscribe;
  }, []);

  useEffect(() => {
    let valid = false;
    if (source === "variable") {
      try {
        validatePivotLongerOutputName(variable, "Live dataframe variable");
        valid = true;
      } catch {
        valid = false;
      }
    } else {
      valid = described !== undefined && pending === undefined && error === undefined;
    }
    onValidityChange?.(valid);
  }, [described, error, onValidityChange, pending, source, variable]);

  const choose = () => {
    setSource("file");
    setError(undefined);
    setPending("choosing");
    requestId.current = requestLookupFile();
  };

  const status =
    pending === "choosing"
      ? "Choose a file in the dialog."
      : pending === "reading"
        ? "Reading the file to append..."
        : source === "file" && described
          ? `${described.rowCount.toLocaleString()} ${described.rowCount === 1 ? "row" : "rows"} in ${described.file.path}`
          : undefined;

  return (
    <>
      <input type="hidden" name="appendFilePath" value={described?.file.path ?? ""} />
      <input type="hidden" name="appendFileFormat" value={described?.file.format ?? ""} />
      <fieldset className="formFieldset appendSourceChoice">
        <legend>Append from</legend>
        <label className="inlineChoice">
          <input
            type="radio"
            name="appendSource"
            value="file"
            checked={source === "file"}
            onChange={() => setSource("file")}
          />
          <span>File</span>
        </label>
        <label className="inlineChoice">
          <input
            type="radio"
            name="appendSource"
            value="variable"
            checked={source === "variable"}
            onChange={() => setSource("variable")}
          />
          <span>Live dataframe</span>
        </label>
      </fieldset>
      {source === "file" ? (
        <>
          <div className="formField">
            <span>File to append</span>
            <div className="compoundRow">
              <strong className="lookupFileName" title={described?.file.path}>
                {described ? fileName(described.file.path) : "No file chosen"}
              </strong>
              <button type="button" className="secondaryButton" disabled={pending !== undefined} onClick={choose}>
                {described ? "Choose another file" : "Choose file"}
              </button>
            </div>
            <small role="status" aria-live="polite">
              {status ?? "CSV, TSV, Parquet or JSON Lines. CSV and TSV files need a header row."}
            </small>
          </div>
          {error && (
            <p className="operationFormError" role="alert">
              {error}
            </p>
          )}
          <p className="panelNote">
            Rows are added after the current rows. Columns match by exact name, absent columns get typed missing values,
            and shared columns must have equal types or combine integer with float.
          </p>
        </>
      ) : (
        <label className="formField">
          <span>Live dataframe variable</span>
          <input
            aria-label="Live dataframe variable"
            name="appendVariable"
            value={variable}
            maxLength={1024}
            required
            spellCheck={false}
            placeholder="other_df"
            onChange={(event) => setVariable(event.target.value)}
          />
          <small>
            Name another dataframe in this notebook, R session, or DuckDB session. Generated code still reads the
            variable from the notebook and fails in standalone runnable scripts.
          </small>
        </label>
      )}
    </>
  );
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/u);
  return parts[parts.length - 1] || path;
}
