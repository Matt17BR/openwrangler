import { useRef, useState } from "react";
import { formatFormulaLiteral, MAX_FORMULA_TERMS } from "../../shared/formulaLiteral";
import {
  formulaOperators,
  formulaOperatorSymbols,
  formulaParamsTerms,
  isFormulaOperator
} from "../../shared/formulaTerms";
import type { ColumnSchema, FormulaOperator, FormulaParams, FormulaTerm } from "../../shared/protocol";
import { ColumnReferenceSelect, Fieldset, moveItem, RowActions } from "./operationFormControls";
import { columnReferenceId } from "./operationParams";

interface FormulaTermRow {
  rowId: string;
  operator: FormulaOperator;
  mode: "value" | "column";
  value: string;
  columnId: string;
}

function initialTerms(initial: FormulaParams | undefined, columns: readonly ColumnSchema[]): FormulaTermRow[] {
  const terms: FormulaTerm[] = initial ? formulaParamsTerms(initial) : [];
  if (terms.length === 0) {
    return [
      {
        rowId: "formula-term-0",
        operator: "add",
        mode: "value",
        value: "0",
        columnId: columns[0]?.id ?? ""
      }
    ];
  }
  return terms.map((term, index) => {
    const operator = isFormulaOperator(term.operator) ? term.operator : "add";
    if ("rightColumn" in term) {
      return {
        rowId: `formula-term-${index}`,
        operator,
        mode: "column",
        value: "",
        columnId: term.rightColumn.id
      };
    }
    return {
      rowId: `formula-term-${index}`,
      operator,
      mode: "value",
      value: formatFormulaLiteral(term.value),
      columnId: columns[0]?.id ?? ""
    };
  });
}

export function FormulaFields({ columns, initial }: { columns: ColumnSchema[]; initial?: FormulaParams }) {
  const [leftColumnId, setLeftColumnId] = useState(() => {
    const selected = initial ? columnReferenceId(initial.leftColumn) : undefined;
    return selected && columns.some((column) => column.id === selected) ? selected : (columns[0]?.id ?? "");
  });
  const [terms, setTerms] = useState(() => initialTerms(initial, columns));
  const [newColumn, setNewColumn] = useState(() => (initial ? initial.newColumn : ""));
  const nextRowId = useRef(terms.length);
  const columnName = (id: string) => columns.find((column) => column.id === id)?.name ?? "column";
  const operandText = (term: FormulaTermRow) =>
    term.mode === "column" ? columnName(term.columnId) : term.value.trim() || "?";
  let expression = columnName(leftColumnId);
  for (const term of terms) {
    expression = `(${expression} ${formulaOperatorSymbols[term.operator]} ${operandText(term)})`;
  }
  const preview = newColumn.trim() ? `${newColumn.trim()} = ${expression}` : expression;
  const updateTerm = (rowId: string, update: Partial<FormulaTermRow>) => {
    setTerms((current) => current.map((term) => (term.rowId === rowId ? { ...term, ...update } : term)));
  };
  const addTerm = () => {
    if (terms.length >= MAX_FORMULA_TERMS) return;
    const rowId = `formula-term-${nextRowId.current++}`;
    setTerms((current) => [
      ...current,
      { rowId, operator: "add", mode: "value", value: "0", columnId: columns[0]?.id ?? "" }
    ]);
  };

  return (
    <>
      <ColumnReferenceSelect
        name="leftColumn"
        label="Left column"
        columns={columns}
        value={leftColumnId}
        onChange={setLeftColumnId}
        emptyMessage="No numeric columns are available. Cast a column to a numeric type first."
      />
      {terms.map((term, index) => {
        const position = index + 1;
        const suffix = index === 0 ? "" : ` ${position}`;
        const label = `formula term ${position}`;
        return (
          <Fieldset key={term.rowId} legend={`Term ${position}`}>
            <div className="compoundRow operationInputRow formulaTermRow">
              <label className="formField">
                <span>{`Operator${suffix}`}</span>
                <select
                  aria-label={`Operator${suffix}`}
                  name="formulaTermOperator"
                  value={term.operator}
                  onChange={(event) => updateTerm(term.rowId, { operator: event.target.value as FormulaOperator })}
                >
                  {formulaOperators.map((operator) => (
                    <option key={operator} value={operator}>
                      {operator}
                    </option>
                  ))}
                </select>
              </label>
              <label className="formField">
                <span>{`Right operand${suffix}`}</span>
                <select
                  aria-label={`Right operand${suffix}`}
                  name="formulaTermMode"
                  value={term.mode}
                  onChange={(event) =>
                    updateTerm(term.rowId, { mode: event.target.value === "column" ? "column" : "value" })
                  }
                >
                  <option value="value">Numeric value</option>
                  <option value="column">Column</option>
                </select>
              </label>
              {term.mode === "value" ? (
                <>
                  <label className="formField">
                    <span>{`Numeric value${suffix}`}</span>
                    <input
                      aria-label={`Numeric value${suffix}`}
                      name="formulaTermValue"
                      type="number"
                      step="any"
                      value={term.value}
                      required
                      onChange={(event) => updateTerm(term.rowId, { value: event.target.value })}
                    />
                  </label>
                  <input type="hidden" name="formulaTermColumn" value="" />
                </>
              ) : (
                <>
                  <input type="hidden" name="formulaTermValue" value="" />
                  <ColumnReferenceSelect
                    name="formulaTermColumn"
                    label={`Right column${suffix}`}
                    columns={columns}
                    value={term.columnId}
                    onChange={(columnId) => updateTerm(term.rowId, { columnId })}
                    emptyMessage="No numeric columns are available. Cast a column to a numeric type first."
                  />
                </>
              )}
              <RowActions
                label={label}
                canRemove={terms.length > 1}
                canMoveUp={index > 0}
                canMoveDown={index < terms.length - 1}
                onRemove={() => setTerms((current) => current.filter((candidate) => candidate.rowId !== term.rowId))}
                onMoveUp={() => setTerms((current) => moveItem(current, index, index - 1))}
                onMoveDown={() => setTerms((current) => moveItem(current, index, index + 1))}
              />
            </div>
          </Fieldset>
        );
      })}
      <div className="formulaAddRow">
        <button
          type="button"
          className="secondaryButton"
          disabled={terms.length >= MAX_FORMULA_TERMS}
          onClick={addTerm}
        >
          Add term
        </button>
        <small>
          {terms.length} of {MAX_FORMULA_TERMS} terms. Terms evaluate from left to right with explicit parentheses.
        </small>
      </div>
      <label className="formField">
        <span>New column</span>
        <input
          aria-label="New column"
          name="newColumn"
          value={newColumn}
          required
          onChange={(event) => setNewColumn(event.target.value)}
        />
      </label>
      <div className="formulaPreviewRow">
        <span>Expression preview</span>
        <output className="formulaPreview" aria-label="Formula preview" aria-live="polite">
          {preview}
        </output>
      </div>
    </>
  );
}
