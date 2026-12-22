import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { GridClipboardFormat } from "./gridClipboardFormats";

export interface GridClipboardFormatOption {
  readonly format: GridClipboardFormat;
  readonly label: string;
}

export const gridClipboardFormatOptions: readonly GridClipboardFormatOption[] = [
  { format: "markdown", label: "Copy as Markdown Table" },
  { format: "json", label: "Copy as JSON" },
  { format: "csv", label: "Copy as CSV" },
  { format: "rTribble", label: "Copy as R tribble()" },
  { format: "pythonDict", label: "Copy as Python dict" }
];

export function GridCopyAsMenu({
  disabledReason,
  onCopy
}: {
  disabledReason: string | undefined;
  onCopy(format: GridClipboardFormat): void;
}) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  if (disabledReason !== undefined && open) setOpen(false);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: Event): void => {
      if (event.target instanceof Node && wrapperRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, [open]);

  const close = (restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true });
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const actions = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []
    );
    if (actions.length === 0) return;
    const current = actions.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? actions.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % actions.length
            : (current - 1 + actions.length) % actions.length;
    event.preventDefault();
    event.stopPropagation();
    actions[next]?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={wrapperRef}
      className="gridCopyAs"
      onBlur={(event) => {
        if (!open) return;
        const next = event.relatedTarget;
        if (next instanceof Node && wrapperRef.current?.contains(next)) return;
        setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="gridClipboardButton gridCopyAsButton"
        aria-label="Copy as"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabledReason !== undefined}
        title={disabledReason ?? "Copy selected cells in another format"}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open && disabledReason === undefined) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="codicon codicon-copy" aria-hidden="true" />
        <span className="gridClipboardButtonLabel">Copy as</span>
        <span className="codicon codicon-chevron-down" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          className="gridCopyAsMenu"
          role="menu"
          aria-label="Copy as"
          onKeyDown={onMenuKeyDown}
        >
          {gridClipboardFormatOptions.map(({ format, label }) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              onClick={() => {
                close(true);
                onCopy(format);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
