import * as vscode from "vscode";
import { canonicalizeCodePreviewText, isCanonicalCodePreviewText } from "../shared/codePreviewLimits";
import { runtimeIdentityForSessionMetadata } from "../shared/runtimeIdentity";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import type { ActiveSessionSnapshot, SessionCoordinator } from "./sessionCoordinator";

export const CODE_PREVIEW_SCHEME = "openwrangler-code";
export const PYTHON_CODE_PREVIEW_URI = vscode.Uri.parse(`${CODE_PREVIEW_SCHEME}:/Generated Code.py`);
export const R_CODE_PREVIEW_URI = vscode.Uri.parse(`${CODE_PREVIEW_SCHEME}:/Generated Code.R`);

export type CodePreviewActionCode =
  | { readonly kind: "available"; readonly snapshot: ActiveSessionSnapshot; readonly code: string }
  | { readonly kind: "missing"; readonly reason?: string }
  | { readonly kind: "invalid" | "unavailable" };

export type CodePreviewActionFailure = Exclude<CodePreviewActionCode, { readonly kind: "available" }>;

const CODE_PREVIEW_INVALID_PLACEHOLDER =
  "# Generated code is unavailable because it is not valid Unicode or exceeds the 4 MiB Code Preview limit.";

export class CodePreviewDocumentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changeEmitter.event;
  private snapshot: ActiveSessionSnapshot | undefined;
  private readonly subscription: vscode.Disposable;
  private disposed = false;
  private displayedCode = "# Open a dataframe to preview generated code.";
  private sourceInvalid = false;

  constructor(coordinator: SessionCoordinator) {
    this.applySnapshot(coordinator.activeSession());
    this.subscription = coordinator.onDidChangeActiveSession((snapshot) => {
      if (this.applySnapshot(snapshot)) this.notifyChange();
    });
  }

  currentUri(): vscode.Uri {
    const identity = this.snapshot ? runtimeIdentityForSessionMetadata(this.snapshot.metadata) : null;
    return identity?.runtimeLanguage === "r" ? R_CODE_PREVIEW_URI : PYTHON_CODE_PREVIEW_URI;
  }

  provideTextDocumentContent(_uri: vscode.Uri): string {
    return this.displayedCode;
  }

  async show(options?: { readonly preserveFocus?: boolean }): Promise<vscode.TextEditor | undefined> {
    if (this.disposed) return undefined;
    const document = await vscode.workspace.openTextDocument(this.currentUri());
    if (this.disposed) return undefined;
    return vscode.window.showTextDocument(document, {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: options?.preserveFocus ?? true,
      preview: true
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscription.dispose();
    this.changeEmitter.dispose();
  }

  async acquireCodeForAction(): Promise<CodePreviewActionCode> {
    const snapshot = this.snapshot;
    if (!snapshot?.code) {
      if (this.sourceInvalid) return { kind: "invalid" };
      return {
        kind: "missing",
        reason:
          snapshot &&
          (snapshot.metadata.mode === "viewing" || snapshot.metadata.capabilities.supportedOperations?.length === 0)
            ? cleaningUnavailableReason(snapshot.metadata)
            : undefined
      };
    }
    return { kind: "available", snapshot, code: this.displayedCode };
  }

  setCodeForExportForTests(code: string): void {
    const canonicalCode = canonicalizeCodePreviewText(code);
    if (!isCanonicalCodePreviewText(canonicalCode)) {
      this.displayedCode = CODE_PREVIEW_INVALID_PLACEHOLDER;
      this.sourceInvalid = true;
      if (this.snapshot) this.snapshot = { ...this.snapshot, code: "" };
    } else {
      this.displayedCode = canonicalCode;
      this.sourceInvalid = false;
      if (this.snapshot) this.snapshot = { ...this.snapshot, code: canonicalCode };
    }
    this.notifyChange();
  }

  private notifyChange(): void {
    if (this.disposed) return;
    this.changeEmitter.fire(PYTHON_CODE_PREVIEW_URI);
    this.changeEmitter.fire(R_CODE_PREVIEW_URI);
  }

  private applySnapshot(snapshot: ActiveSessionSnapshot | undefined): boolean {
    const rawCode = snapshot?.code ?? "";
    const canonicalCode = canonicalizeCodePreviewText(rawCode);
    const validSource =
      (!this.sourceInvalid && canonicalCode === this.snapshot?.code) || isCanonicalCodePreviewText(canonicalCode);
    const nextGeneratedCode = validSource ? canonicalCode : "";
    const nextSourceInvalid = Boolean(snapshot && !validSource);
    const nextPlaceholder = safePlaceholderCode(snapshot);
    const nextDisplayed = nextSourceInvalid ? CODE_PREVIEW_INVALID_PLACEHOLDER : nextGeneratedCode || nextPlaceholder;
    const changed =
      snapshot?.sessionId !== this.snapshot?.sessionId ||
      nextGeneratedCode !== this.snapshot?.code ||
      nextSourceInvalid !== this.sourceInvalid ||
      nextDisplayed !== this.displayedCode;

    this.snapshot = snapshot ? { ...snapshot, code: nextGeneratedCode } : undefined;
    this.sourceInvalid = nextSourceInvalid;
    this.displayedCode = nextDisplayed;
    return changed;
  }
}

export function reportCodePreviewActionFailure(failure: CodePreviewActionFailure, action: string): false {
  const message = codePreviewActionFailureMessage(failure, action);
  if (failure.kind === "missing") void vscode.window.showInformationMessage(message);
  else void vscode.window.showErrorMessage(message);
  return false;
}

export function codePreviewActionFailureMessage(failure: CodePreviewActionFailure, action = "using"): string {
  if (failure.kind === "missing") return failure.reason ?? `Add a cleaning step before ${action} generated code.`;
  if (failure.kind === "invalid") {
    return "Code Preview must contain valid Unicode text no larger than 4 MiB. Fix or reset it before trying again.";
  }
  return "Open Code Preview and try again so Open Wrangler can read the latest generated code.";
}

function placeholderCode(snapshot: ActiveSessionSnapshot | undefined): string {
  if (!snapshot) return "# Open a dataframe to preview generated code.";
  const label = canonicalizeCodePreviewText(snapshot.metadata.source.label).replaceAll("\n", "\n# ");
  if (snapshot.metadata.source.kind === "notebookOutput") {
    return `# ${label}\n# Read-only saved notebook snapshot. Executable cleaning lineage is not embedded in notebook output.`;
  }
  if (snapshot.metadata.mode === "viewing" || snapshot.metadata.capabilities.supportedOperations?.length === 0) {
    return `# ${label}\n# ${cleaningUnavailableReason(snapshot.metadata)}`;
  }
  return `# ${label}\n# Add or select a cleaning step to preview generated code.`;
}

function safePlaceholderCode(snapshot: ActiveSessionSnapshot | undefined): string {
  const placeholder = canonicalizeCodePreviewText(placeholderCode(snapshot));
  return isCanonicalCodePreviewText(placeholder) ? placeholder : CODE_PREVIEW_INVALID_PLACEHOLDER;
}
