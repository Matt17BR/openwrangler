import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ColumnSchema, TransformStep } from "../../shared/protocol";
import { sqlQueryCompletions, sqlQueryError, type SqlCompletionSuggestion } from "../../shared/sqlQuery";

interface SqlQueryFieldsProps {
  backend: string;
  columns: readonly ColumnSchema[];
  initial?: Extract<TransformStep, { kind: "sqlQuery" }>["params"];
}

export function SqlQueryFields({ backend, columns, initial }: SqlQueryFieldsProps) {
  const [query, setQuery] = useState(initial?.query ?? "SELECT * FROM df");
  const [cursor, setCursor] = useState(query.length);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingCursor = useRef<number | undefined>(undefined);
  const listId = useId();
  const hintId = useId();

  const completion = open ? sqlQueryCompletions(query, cursor, columns) : undefined;
  const suggestions = completion?.suggestions ?? [];
  const activeSuggestion = suggestions.length > 0 ? Math.min(activeIndex, suggestions.length - 1) : 0;
  const optionId = (index: number) => `${listId}-option-${index}`;
  const engineLabel = backend === "duckdb" ? "DuckDB SQL" : "Polars SQL";
  const queryError = sqlQueryError(query);

  useEffect(() => {
    if (pendingCursor.current === undefined) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const position = pendingCursor.current;
    pendingCursor.current = undefined;
    textarea.focus();
    textarea.setSelectionRange(position, position);
  }, [query]);

  const updateCursor = (element: HTMLTextAreaElement) => {
    const nextCursor = element.selectionStart ?? element.value.length;
    setCursor(nextCursor);
    return nextCursor;
  };

  const accept = (suggestion: SqlCompletionSuggestion) => {
    if (!completion) return;
    const nextQuery = `${query.slice(0, completion.start)}${suggestion.insertText}${query.slice(completion.end)}`;
    const nextCursor = completion.start + suggestion.insertText.length;
    pendingCursor.current = nextCursor;
    setQuery(nextQuery);
    setCursor(nextCursor);
    setOpen(false);
    setActiveIndex(0);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || suggestions.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((activeSuggestion + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((activeSuggestion - 1 + suggestions.length) % suggestions.length);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    } else if (
      (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) ||
      (event.key === "Tab" && !event.shiftKey)
    ) {
      event.preventDefault();
      const suggestion = suggestions[activeSuggestion];
      if (suggestion) accept(suggestion);
    }
  };

  return (
    <label className="formField codeField sqlQueryField">
      <span>{engineLabel} query</span>
      <textarea
        ref={textareaRef}
        aria-label="SQL query"
        role="combobox"
        aria-haspopup="listbox"
        name="query"
        rows={12}
        required
        value={query}
        spellCheck={false}
        aria-autocomplete="list"
        aria-expanded={suggestions.length > 0}
        aria-controls={suggestions.length > 0 ? listId : undefined}
        aria-activedescendant={suggestions.length > 0 ? optionId(activeSuggestion) : undefined}
        aria-invalid={queryError !== undefined}
        aria-describedby={hintId}
        onChange={(event) => {
          const nextQuery = event.target.value;
          const nextCursor = event.target.selectionStart ?? nextQuery.length;
          setQuery(nextQuery);
          setCursor(nextCursor);
          setActiveIndex(0);
          setOpen(sqlQueryCompletions(nextQuery, nextCursor, columns) !== undefined);
        }}
        onSelect={(event) => updateCursor(event.currentTarget)}
        onClick={(event) => {
          const nextCursor = updateCursor(event.currentTarget);
          setOpen(sqlQueryCompletions(query, nextCursor, columns) !== undefined);
        }}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.parentElement?.contains(next)) setOpen(false);
        }}
        onKeyDown={handleKeyDown}
      />
      {suggestions.length > 0 && (
        <ul id={listId} className="sqlCompletionList" role="listbox" aria-label="SQL completions">
          {suggestions.map((suggestion, index) => (
            <li
              key={`${suggestion.kind}:${suggestion.insertText}`}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeSuggestion}
              className={index === activeSuggestion ? "selected" : undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => accept(suggestion)}
            >
              <strong>{suggestion.label}</strong>
              <small>{suggestion.detail}</small>
            </li>
          ))}
        </ul>
      )}
      {queryError && (
        <small className="sqlQueryError" role="alert">
          {queryError}
        </small>
      )}
      <small id={hintId}>
        Write one read-only <code>SELECT</code> or <code>WITH</code> statement. The current dataframe is available as{" "}
        <code>df</code>; type <code>df.</code> to complete column names. Queries run only in a trusted workspace, and
        write or administrative statements are blocked.
      </small>
    </label>
  );
}
