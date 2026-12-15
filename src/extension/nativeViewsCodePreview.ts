import * as path from "path";
import { randomUUID } from "crypto";
import * as vscode from "vscode";
import {
  isCodePreviewWebviewMessage,
  type CodePreviewChange,
  type CodePreviewHostMessage
} from "../shared/codePreviewMessages";
import { canonicalizeCodePreviewText, isCanonicalCodePreviewText } from "../shared/codePreviewLimits";
import { codeDialectLanguageLabel, runtimeIdentityForSessionMetadata } from "../shared/runtimeIdentity";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import type { ActiveSessionSnapshot, SessionCoordinator } from "./sessionCoordinator";
import { createSecureNonce } from "./secureNonce";

export type CodePreviewActionCode =
  | { readonly kind: "available"; readonly snapshot: ActiveSessionSnapshot; readonly code: string }
  | { readonly kind: "missing"; readonly reason?: string }
  | { readonly kind: "invalid" | "unavailable" };

export type CodePreviewActionFailure = Exclude<CodePreviewActionCode, { readonly kind: "available" }>;

interface PendingCodePreviewRequest {
  readonly view: vscode.WebviewView;
  readonly snapshot: ActiveSessionSnapshot;
  readonly bufferId: string;
  readonly bufferVersion: number;
  readonly resolve: (result: CodePreviewActionCode) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

const CODE_PREVIEW_INVALID_PLACEHOLDER =
  "# Generated code is unavailable because it is not valid Unicode or exceeds the 4 MiB Code Preview limit.";
const CODE_PREVIEW_SNAPSHOT_TIMEOUT_MS = 2_000;

export class CodePreviewViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private snapshot: ActiveSessionSnapshot | undefined;
  private readonly subscription: vscode.Disposable;
  private viewMessageSubscription: vscode.Disposable | undefined;
  private viewDisposeSubscription: vscode.Disposable | undefined;
  private readonly pendingCodeRequests = new Map<string, PendingCodePreviewRequest>();
  private hadLiveView = false;
  private viewReady = false;
  private disposed = false;
  private displayedCode = "# Open a dataframe to preview generated code.";
  private sourceInvalid = false;
  private bufferInvalid = false;
  private bufferId = "";
  private bufferVersion = 0;

  constructor(
    private readonly context: Pick<vscode.ExtensionContext, "extensionPath" | "subscriptions">,
    coordinator: SessionCoordinator
  ) {
    this.applySnapshot(coordinator.activeSession());
    this.subscription = coordinator.onDidChangeActiveSession((snapshot) => {
      if (this.applySnapshot(snapshot)) this.render();
    });
  }

  resolveWebviewView(
    view: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    token: vscode.CancellationToken
  ): void {
    if (this.disposed || token.isCancellationRequested) return;
    this.retireView();
    this.view = view;
    this.hadLiveView = true;
    this.viewReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, "media"))]
    };
    view.webview.html = this.html(view.webview);
    this.viewMessageSubscription = view.webview.onDidReceiveMessage((message: unknown) => {
      if (this.disposed || this.view !== view) return;
      if (!isCodePreviewWebviewMessage(message)) return;
      if (message.kind === "ready") {
        this.viewReady = true;
        this.render();
        return;
      }
      if (message.kind === "codeChanged") {
        if (
          message.bufferId !== this.bufferId ||
          message.baseVersion !== this.bufferVersion ||
          !isEditableCodePreview(this.snapshot)
        ) {
          return;
        }
        const code = applyCodePreviewChanges(this.displayedCode, message.changes);
        if (code === undefined) {
          this.markBufferInvalid();
          return;
        }
        this.bufferInvalid = false;
        this.displayedCode = code;
        this.bufferVersion = message.bufferVersion;
        return;
      }
      if (message.kind === "codeChangedInvalid") {
        if (
          message.bufferId !== this.bufferId ||
          message.baseVersion !== this.bufferVersion ||
          !isEditableCodePreview(this.snapshot)
        ) {
          return;
        }
        this.markBufferInvalid();
        return;
      }
      const pending = this.pendingCodeRequests.get(message.requestId);
      if (!pending || pending.view !== view) return;
      if (
        message.bufferId !== pending.bufferId ||
        pending.bufferId !== this.bufferId ||
        message.baseVersion !== pending.bufferVersion
      ) {
        this.settleCodeRequest(message.requestId, { kind: "unavailable" });
        return;
      }
      const currentStillAtRequest = this.bufferVersion === pending.bufferVersion;
      if (message.kind === "codeSnapshotInvalid") {
        if (!currentStillAtRequest) {
          this.settleCodeRequest(message.requestId, { kind: "unavailable" });
          return;
        }
        this.markBufferInvalid();
        this.settleCodeRequest(message.requestId, { kind: "invalid" });
        return;
      }
      const snapshotAdvancesUnchangedRequest = currentStillAtRequest && message.bufferVersion > this.bufferVersion;
      const snapshotAgreesWithCurrent =
        !this.bufferInvalid && message.bufferVersion === this.bufferVersion && message.code === this.displayedCode;
      if (!snapshotAdvancesUnchangedRequest && !snapshotAgreesWithCurrent) {
        this.settleCodeRequest(message.requestId, { kind: "unavailable" });
        return;
      }
      this.bufferInvalid = false;
      this.displayedCode = message.code;
      this.bufferVersion = message.bufferVersion;
      this.settleCodeRequest(message.requestId, {
        kind: "available",
        snapshot: pending.snapshot,
        code: message.code
      });
    });
    this.viewDisposeSubscription = view.onDidDispose?.(() => this.retireView(view));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.retireView();
    this.subscription.dispose();
  }

  async acquireCodeForAction(): Promise<CodePreviewActionCode> {
    const snapshot = this.snapshot;
    if (!snapshot?.code) {
      if (this.sourceInvalid || this.bufferInvalid) return { kind: "invalid" };
      return {
        kind: "missing",
        reason:
          snapshot &&
          (snapshot.metadata.mode === "viewing" || snapshot.metadata.capabilities.supportedOperations?.length === 0)
            ? cleaningUnavailableReason(snapshot.metadata)
            : undefined
      };
    }
    const view = this.view;
    if (view && this.viewReady) return this.requestCurrentCode(view, snapshot, this.bufferId, this.bufferVersion);
    if (this.bufferInvalid) return { kind: "invalid" };
    if (!view) {
      if (this.hadLiveView) return { kind: "unavailable" };
      return { kind: "available", snapshot, code: this.displayedCode };
    }
    return { kind: "unavailable" };
  }

  setCodeForExportForTests(code: string): void {
    this.cancelCodeRequests();
    this.bufferId = randomUUID();
    this.bufferVersion = 0;
    const canonicalCode = canonicalizeCodePreviewText(code);
    if (!isCanonicalCodePreviewText(canonicalCode)) {
      this.displayedCode = CODE_PREVIEW_INVALID_PLACEHOLDER;
      this.sourceInvalid = true;
      this.bufferInvalid = true;
      if (this.snapshot) this.snapshot = { ...this.snapshot, code: "" };
    } else {
      this.displayedCode = canonicalCode;
      this.sourceInvalid = false;
      this.bufferInvalid = false;
      if (this.snapshot) this.snapshot = { ...this.snapshot, code: canonicalCode };
    }
    this.render();
  }

  private render(): void {
    if (!this.view || !this.viewReady) return;
    if (this.bufferInvalid && this.displayedCode !== CODE_PREVIEW_INVALID_PLACEHOLDER) {
      this.cancelCodeRequests();
      this.bufferId = randomUUID();
      this.bufferVersion = 0;
      this.displayedCode = CODE_PREVIEW_INVALID_PLACEHOLDER;
    }
    if (!isCanonicalCodePreviewText(this.displayedCode)) {
      this.cancelCodeRequests();
      this.bufferId = randomUUID();
      this.bufferVersion = 0;
      this.bufferInvalid = true;
      this.displayedCode = CODE_PREVIEW_INVALID_PLACEHOLDER;
    }
    const runtimeIdentity = this.snapshot ? runtimeIdentityForSessionMetadata(this.snapshot.metadata) : null;
    const language = codeDialectLanguageLabel(runtimeIdentity?.codeDialect ?? null);
    const inspection = this.snapshot?.stepInspection;
    const message: CodePreviewHostMessage = {
      kind: "codePreview",
      bufferId: this.bufferId,
      bufferVersion: this.bufferVersion,
      bufferInvalid: this.bufferInvalid,
      code: this.displayedCode,
      editable: isEditableCodePreview(this.snapshot),
      runtimeIdentity,
      inspection:
        language && inspection && this.snapshot?.code && !this.bufferInvalid
          ? { stepIndex: inspection.stepIndex, stepCount: this.snapshot.metadata.steps.length }
          : null
    };
    this.view.description = language;
    void this.view.webview.postMessage(message);
  }

  private applySnapshot(snapshot: ActiveSessionSnapshot | undefined): boolean {
    const rawCode = snapshot?.code ?? "";
    const canonicalCode = canonicalizeCodePreviewText(rawCode);
    const validSource =
      (!this.sourceInvalid && canonicalCode === this.snapshot?.code) || isCanonicalCodePreviewText(canonicalCode);
    const nextGeneratedCode = validSource ? canonicalCode : "";
    const nextSourceInvalid = Boolean(snapshot && !validSource);
    const nextInspectionStepId = snapshot?.stepInspection?.stepId;
    const nextInspectionActive = Boolean(snapshot?.stepInspectionActive);
    const nextRuntimeIdentity = snapshot ? runtimeIdentityForSessionMetadata(snapshot.metadata) : null;
    const previousRuntimeIdentity = this.snapshot ? runtimeIdentityForSessionMetadata(this.snapshot.metadata) : null;
    const nextPlaceholder = safePlaceholderCode(snapshot);
    const identityChanged =
      nextRuntimeIdentity?.runtimeLanguage !== previousRuntimeIdentity?.runtimeLanguage ||
      nextRuntimeIdentity?.dataframeFlavor !== previousRuntimeIdentity?.dataframeFlavor ||
      nextRuntimeIdentity?.codeDialect !== previousRuntimeIdentity?.codeDialect;
    const replace =
      !this.bufferId ||
      snapshot?.sessionId !== this.snapshot?.sessionId ||
      nextGeneratedCode !== this.snapshot?.code ||
      nextSourceInvalid !== this.sourceInvalid ||
      nextInspectionStepId !== this.snapshot?.stepInspection?.stepId ||
      nextInspectionActive !== Boolean(this.snapshot?.stepInspectionActive) ||
      identityChanged ||
      (!nextGeneratedCode && !nextSourceInvalid && nextPlaceholder !== this.displayedCode);

    this.snapshot = snapshot ? { ...snapshot, code: nextGeneratedCode } : undefined;
    this.sourceInvalid = nextSourceInvalid;
    if (replace) {
      this.cancelCodeRequests();
      this.bufferId = randomUUID();
      this.bufferVersion = 0;
      this.bufferInvalid = nextSourceInvalid;
      this.displayedCode = nextSourceInvalid ? CODE_PREVIEW_INVALID_PLACEHOLDER : nextGeneratedCode || nextPlaceholder;
    }
    return replace;
  }

  private requestCurrentCode(
    view: vscode.WebviewView,
    snapshot: ActiveSessionSnapshot,
    bufferId: string,
    bufferVersion: number
  ): Promise<CodePreviewActionCode> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timeout = setTimeout(
        () => this.settleCodeRequest(requestId, { kind: "unavailable" }),
        CODE_PREVIEW_SNAPSHOT_TIMEOUT_MS
      );
      this.pendingCodeRequests.set(requestId, { view, snapshot, bufferId, bufferVersion, resolve, timeout });
      void Promise.resolve(
        view.webview.postMessage({ kind: "codeSnapshotRequest", requestId, bufferId, bufferVersion })
      ).then(
        (delivered) => {
          if (!delivered) this.settleCodeRequest(requestId, { kind: "unavailable" });
        },
        () => this.settleCodeRequest(requestId, { kind: "unavailable" })
      );
    });
  }

  private markBufferInvalid(): void {
    this.bufferInvalid = true;
  }

  private settleCodeRequest(requestId: string, result: CodePreviewActionCode): void {
    const pending = this.pendingCodeRequests.get(requestId);
    if (!pending) return;
    this.pendingCodeRequests.delete(requestId);
    clearTimeout(pending.timeout);
    pending.resolve(result);
  }

  private cancelCodeRequests(view?: vscode.WebviewView): void {
    for (const [requestId, pending] of this.pendingCodeRequests) {
      if (!view || pending.view === view) this.settleCodeRequest(requestId, { kind: "unavailable" });
    }
  }

  private retireView(expected?: vscode.WebviewView): void {
    if (expected && this.view !== expected) return;
    const retired = this.view;
    this.view = undefined;
    this.viewReady = false;
    if (retired) {
      this.cancelCodeRequests(retired);
    }
    const messageSubscription = this.viewMessageSubscription;
    const disposeSubscription = this.viewDisposeSubscription;
    this.viewMessageSubscription = undefined;
    this.viewDisposeSubscription = undefined;
    messageSubscription?.dispose();
    disposeSubscription?.dispose();
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(
      vscode.Uri.file(path.join(this.context.extensionPath, "media", "codePreview.js"))
    );
    const nonce = createSecureNonce();
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{height:100%;margin:0;overflow:hidden;background:var(--vscode-editor-background)}</style></head><body><div id="root"></div><script type="module" nonce="${nonce}" src="${script}"></script></body></html>`;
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
  return "Open Code Preview and try again so Open Wrangler can read the latest editor buffer.";
}

function isEditableCodePreview(snapshot: ActiveSessionSnapshot | undefined): boolean {
  return Boolean(snapshot?.code && runtimeIdentityForSessionMetadata(snapshot.metadata).codeDialect);
}

function applyCodePreviewChanges(base: string, changes: readonly CodePreviewChange[]): string | undefined {
  const pieces: string[] = [];
  let position = 0;
  for (const change of changes) {
    if (change.from < position || change.to > base.length) return undefined;
    pieces.push(base.slice(position, change.from), change.insert);
    position = change.to;
  }
  pieces.push(base.slice(position));
  const code = pieces.join("");
  return isCanonicalCodePreviewText(code) ? code : undefined;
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
