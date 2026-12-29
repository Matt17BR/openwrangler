import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { FilterModel } from "../../shared/filterModel";
import { hasActiveViewQuery } from "../../shared/filterModel";
import type {
  ColumnSchema,
  ColumnSummary,
  LiveGridPage,
  OperationKind,
  SessionMetadata,
  TransformStep
} from "../../shared/protocol";
import {
  operationGroups,
  operationByKind,
  supportedOperationCatalog,
  supportsOperation
} from "../../shared/operations";
import { OperationFields } from "./OperationFields";
import type { ByExampleSampleRow } from "./byExampleModel";
import { buildParams } from "./operationParams";
import { savedStepEditError } from "./savedStepEditValidation";

interface OperationBuilderProps {
  metadata: SessionMetadata;
  filterModel: FilterModel;
  initialKind?: OperationKind;
  initialStep?: TransformStep;
  initialParams?: Record<string, unknown>;
  allowedKinds?: readonly OperationKind[];
  editInputSchema?: readonly ColumnSchema[];
  samplePage?: LiveGridPage;
  sampleRows?: readonly ByExampleSampleRow[];
  summaries?: readonly ColumnSummary[];
  busy?: boolean;
  previewError?: { kind: OperationKind; message: string };
  onOperationChange?(): void;
  onClose(): void;
  onPreview(step: TransformStep, replaceStepId?: string): void;
}

const dialogFocusableSelector = [
  "button:not(:disabled)",
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

function dialogFocusableElements(container: Element): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(dialogFocusableSelector))
    .filter((element) => element.getAttribute("aria-hidden") !== "true")
    .sort((left, right) =>
      left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : left === right ? 0 : 1
    );
}

function trapDialogFocus(event: ReactKeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  const focusable = dialogFocusableElements(dialog);
  if (focusable.length === 0) {
    event.preventDefault();
    dialog.focus();
    return;
  }

  const first = focusable[0];
  const last = focusable.at(-1) ?? first;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || active === dialog || !dialog.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

export function OperationBuilder({
  metadata,
  filterModel,
  initialKind,
  initialStep,
  initialParams,
  allowedKinds,
  editInputSchema,
  samplePage,
  sampleRows,
  summaries,
  busy = false,
  previewError,
  onOperationChange,
  onClose,
  onPreview
}: OperationBuilderProps) {
  const requestedInitialKind = initialKind ?? initialStep?.kind;
  const [selectedKind, setSelectedKind] = useState<OperationKind | undefined>(() =>
    requestedInitialKind &&
    supportsOperation(metadata.capabilities, requestedInitialKind) &&
    (allowedKinds === undefined || allowedKinds.includes(requestedInitialKind))
      ? requestedInitialKind
      : undefined
  );
  const [catalogVisible, setCatalogVisible] = useState(() => selectedKind === undefined);
  const [search, setSearch] = useState("");
  const [formError, setFormError] = useState<string>();
  const [fieldsValidity, setFieldsValidity] = useState<{ kind: OperationKind; valid: boolean }>();
  const fieldsValid =
    fieldsValidity !== undefined && fieldsValidity.kind === selectedKind ? fieldsValidity.valid : true;
  const handleFieldsValidityChange = useCallback(
    (valid: boolean) => {
      if (selectedKind) setFieldsValidity({ kind: selectedKind, valid });
    },
    [selectedKind]
  );
  const visibleFormError =
    formError ?? (previewError && previewError.kind === selectedKind ? previewError.message : undefined);
  const dialogRef = useRef<HTMLElement | null>(null);
  const previewButtonRef = useRef<HTMLButtonElement | null>(null);
  const initialFocusHandled = useRef(false);
  const availableCatalog = useMemo(
    () =>
      supportedOperationCatalog(metadata.capabilities).filter(
        (operation) => allowedKinds === undefined || allowedKinds.includes(operation.kind)
      ),
    [allowedKinds, metadata.capabilities]
  );
  const filteredCatalog = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query
      ? availableCatalog.filter(
          (operation) =>
            operation.title.toLowerCase().includes(query) || operation.description.toLowerCase().includes(query)
        )
      : availableCatalog;
  }, [availableCatalog, search]);
  const activeInitial = initialStep?.kind === selectedKind ? initialStep : undefined;
  const activeInitialParams =
    initialStep === undefined &&
    selectedKind !== undefined &&
    initialParams !== undefined &&
    (selectedKind === initialKind || (initialKind === undefined && allowedKinds?.includes(selectedKind)))
      ? initialParams
      : undefined;
  const availableColumns = useMemo(
    () => (initialStep ? [...(editInputSchema ?? metadata.latestStepInputSchema ?? [])] : metadata.schema),
    [editInputSchema, initialStep, metadata.latestStepInputSchema, metadata.schema]
  );
  const editPreflightError = initialStep
    ? savedStepEditError(initialStep, editInputSchema ?? metadata.latestStepInputSchema)
    : undefined;
  const savedFilterModel = activeInitial?.kind === "filterRows" ? activeInitial.params.filterModel : undefined;
  const selectedFilterQueryIsEmpty =
    selectedKind === "filterRows" &&
    (savedFilterModel ? !hasActiveViewQuery(savedFilterModel) : !hasActiveViewQuery(filterModel));

  useLayoutEffect(() => {
    if (initialFocusHandled.current) return;
    initialFocusHandled.current = true;
    if (!requestedInitialKind || !document.hasFocus()) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const settings = dialog.querySelector(".operationForm");
    const control =
      !busy && selectedKind && settings
        ? dialogFocusableElements(settings).find(
            (element) => !(element instanceof HTMLButtonElement && element.type === "submit")
          )
        : undefined;
    (control ?? dialog).focus();
  }, [busy, requestedInitialKind, selectedKind]);

  useEffect(() => {
    if (!busy) return;
    if (!document.hasFocus()) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (!dialog || (active instanceof HTMLElement && dialog.contains(active) && !active.matches(":disabled"))) return;
    dialog?.focus();
  }, [busy]);

  const submitOperation = useCallback(
    (formElement: HTMLFormElement) => {
      if (
        busy ||
        !fieldsValid ||
        !selectedKind ||
        editPreflightError ||
        !supportsOperation(metadata.capabilities, selectedKind)
      )
        return;
      try {
        const form = new FormData(formElement);
        const params = buildParams(selectedKind, form, filterModel, availableColumns, savedFilterModel);
        const step = {
          id: initialStep?.id ?? `${selectedKind}-${Date.now().toString(36)}`,
          kind: selectedKind,
          params
        } as TransformStep;
        setFormError(undefined);
        onPreview(step, initialStep?.id);
      } catch (error) {
        setFormError(error instanceof Error ? error.message : String(error));
      }
    },
    [
      availableColumns,
      busy,
      editPreflightError,
      fieldsValid,
      filterModel,
      initialStep,
      metadata.capabilities,
      onPreview,
      savedFilterModel,
      selectedKind
    ]
  );

  const submitValidatedOperation = useCallback(
    (formElement: HTMLFormElement, onValidated: () => void) => {
      if (!formElement.reportValidity()) return;
      onValidated();
      submitOperation(formElement);
    },
    [submitOperation]
  );

  const submit = (event: FormEvent<HTMLFormElement>) => {
    submitValidatedOperation(event.currentTarget, () => event.preventDefault());
  };

  useLayoutEffect(() => {
    const previewButton = previewButtonRef.current;
    if (!previewButton) return;
    const preview = (event: MouseEvent) => {
      const formElement = previewButton.form;
      if (!formElement || previewButton.matches(":disabled")) return;
      submitValidatedOperation(formElement, () => event.preventDefault());
    };
    previewButton.addEventListener("click", preview);
    return () => previewButton.removeEventListener("click", preview);
  }, [submitValidatedOperation]);

  return (
    <div
      className="operationDialogBackdrop"
      role="presentation"
      onMouseDown={(event) => !busy && event.target === event.currentTarget && onClose()}
    >
      <section
        ref={dialogRef}
        className="operationDialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="operation-dialog-title"
        aria-busy={busy}
        tabIndex={-1}
        onKeyDown={trapDialogFocus}
      >
        <header className="operationDialogHeader">
          <div>
            <strong id="operation-dialog-title">{initialStep ? "Edit cleaning step" : "Add cleaning step"}</strong>
            <span role="status" aria-live="polite">
              {busy ? "Previewing changes…" : "Every step is previewed before it changes the cleaning plan."}
            </span>
          </div>
          <button
            type="button"
            className="secondaryButton operationCatalogToggle"
            aria-expanded={catalogVisible}
            aria-controls="operation-catalog"
            disabled={busy}
            onClick={() => setCatalogVisible((visible) => !visible)}
          >
            Choose operation
          </button>
          <button
            type="button"
            className="iconButton codicon codicon-close"
            aria-label="Close operation picker"
            disabled={busy}
            onClick={onClose}
          />
        </header>
        <div className={`operationDialogBody${catalogVisible ? "" : " operationCatalogCollapsed"}`}>
          <nav
            id="operation-catalog"
            className="operationCatalog"
            aria-label="Operation catalog"
            hidden={!catalogVisible}
            tabIndex={busy && catalogVisible ? 0 : undefined}
          >
            <fieldset className="operationControls" disabled={busy || !catalogVisible}>
              <label className="operationSearch">
                <span className="codicon codicon-search" aria-hidden="true" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  aria-label="Search operations"
                  placeholder="Search operations"
                  autoFocus={!requestedInitialKind}
                />
              </label>
              {operationGroups.map((group) => {
                const operations = filteredCatalog.filter((operation) => operation.group === group);
                if (!operations.length) return null;
                return (
                  <section key={group} className="operationGroup">
                    <h3>{group}</h3>
                    {operations.map((operation) => (
                      <button
                        type="button"
                        key={operation.kind}
                        className={`operationChoice${selectedKind === operation.kind ? " selected" : ""}`}
                        aria-pressed={selectedKind === operation.kind}
                        onClick={() => {
                          if (operation.kind !== selectedKind) {
                            setFormError(undefined);
                            onOperationChange?.();
                          }
                          setSelectedKind(operation.kind);
                        }}
                      >
                        <span className={`codicon codicon-${operation.icon}`} aria-hidden="true" />
                        <span>
                          <strong>{operation.title}</strong>
                          <small>{operation.description}</small>
                        </span>
                      </button>
                    ))}
                  </section>
                );
              })}
              {filteredCatalog.length === 0 && <p className="mutedText">No operations match “{search}”.</p>}
            </fieldset>
          </nav>
          <form
            className="operationForm"
            key={selectedKind ?? "none"}
            onSubmit={submit}
            aria-label="Operation settings"
          >
            <div
              className="operationFormContent"
              role="group"
              aria-label="Operation settings content"
              tabIndex={busy ? 0 : undefined}
            >
              <fieldset className="operationControls" disabled={busy}>
                {selectedKind ? (
                  <>
                    <div className="operationFormTitle">
                      <span className={`codicon codicon-${operationByKind(selectedKind).icon}`} aria-hidden="true" />
                      <div>
                        <h2>{operationByKind(selectedKind).title}</h2>
                        <p>{operationByKind(selectedKind).description}</p>
                      </div>
                    </div>
                    {editPreflightError ? (
                      <p className="operationFormError" role="alert">
                        {editPreflightError}
                      </p>
                    ) : (
                      <>
                        <Suspense fallback={null}>
                          <OperationFields
                            kind={selectedKind}
                            metadata={metadata}
                            columns={availableColumns}
                            filterModel={filterModel}
                            initialStep={activeInitial}
                            initialParams={activeInitialParams}
                            samplePage={initialStep === undefined ? samplePage : undefined}
                            sampleRows={initialStep === undefined ? sampleRows : undefined}
                            summaries={summaries}
                            onValidityChange={handleFieldsValidityChange}
                          />
                        </Suspense>
                        {visibleFormError && (
                          <p className="operationFormError" role="alert">
                            {visibleFormError}
                          </p>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <div className="operationPrompt">
                    <span className="codicon codicon-wand" aria-hidden="true" />
                    <h2>Choose an operation</h2>
                    <p>Search or browse the catalog. Your source dataframe remains unchanged.</p>
                  </div>
                )}
              </fieldset>
            </div>
            {selectedKind && (
              <fieldset className="operationControls" disabled={busy}>
                <footer className="operationFormActions">
                  <button type="button" className="secondaryButton" onClick={onClose}>
                    Cancel
                  </button>
                  <button
                    ref={previewButtonRef}
                    type="submit"
                    disabled={editPreflightError !== undefined || selectedFilterQueryIsEmpty || !fieldsValid}
                  >
                    Preview changes
                  </button>
                </footer>
              </fieldset>
            )}
          </form>
        </div>
      </section>
    </div>
  );
}
