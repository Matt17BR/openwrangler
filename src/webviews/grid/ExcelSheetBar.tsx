import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

interface ExcelSheetBarProps {
  sheets: readonly string[];
  activeSheet: string | undefined;
  disabled: boolean;
  onSelectSheet: (sheetName: string) => void;
}

export function ExcelSheetBar({ sheets, activeSheet, disabled, onSelectSheet }: ExcelSheetBarProps) {
  const tabRefs = useRef(new Map<number, HTMLButtonElement>());
  if (sheets.length <= 1) return null;
  const resolvedActive = activeSheet && sheets.includes(activeSheet) ? activeSheet : sheets[0];

  const handleKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % sheets.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + sheets.length) % sheets.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = sheets.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    tabRefs.current.get(nextIndex)?.focus();
  };

  return (
    <nav className="excelSheetBar" aria-label="Excel worksheets">
      <div className="excelSheetTabs" role="tablist" aria-label="Worksheets">
        {sheets.map((sheet, index) => {
          const isActive = sheet === resolvedActive;
          return (
            <button
              key={sheet}
              ref={(element) => {
                if (element) tabRefs.current.set(index, element);
                else tabRefs.current.delete(index);
              }}
              type="button"
              role="tab"
              className={`excelSheetTab${isActive ? " active" : ""}`}
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              disabled={disabled || isActive}
              title={isActive ? `Current sheet: ${sheet}` : `Switch to sheet ${sheet}`}
              onKeyDown={(event) => handleKeyDown(index, event)}
              onClick={() => {
                if (!disabled && !isActive) onSelectSheet(sheet);
              }}
            >
              <span className="codicon codicon-table" aria-hidden="true" />
              <span>{sheet}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
