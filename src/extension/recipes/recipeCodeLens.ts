import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import {
  replaceCleanDataBlock,
  scanCleanDataBlocks,
  type CleanDataBlockLanguage,
  type ScannedCleanDataBlock
} from "../../shared/cleanDataBlock";
import { bindPortableRecipe, type PortableRecipeFile } from "../../shared/portableRecipe";
import { decodeRecipePlan, type RecipePlan } from "../../shared/recipes";
import type { ActiveSessionSnapshot, SessionCoordinator } from "../sessionCoordinator";
import type { ApplyPlanHandler } from "./productionPipelineCommands";
import { readPortableRecipeUri } from "./productionPipelineCommands";
import { promptRecipeParameters } from "./recipeParameterPrompts";
import { hashGeneratedCleanDataCode, sha256CleanDataBlock, type RecipeCodeLinkStore } from "./recipeCodeLinks";

const MAX_CODE_LENS_DOCUMENT_CHARACTERS = 2 * 1024 * 1024;
const MAX_URI_LENGTH = 4_096;
const SESSION_ATTACH_TIMEOUT_MS = 15_000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
export const EDIT_RECOGNIZED_CODE_BLOCK_COMMAND = "openWrangler.editRecognizedCodeBlock";

interface RecognizedBlockArgument {
  readonly uri: string;
  readonly startLine: number;
  readonly language: CleanDataBlockLanguage;
  readonly kind: "recipeFile" | "trackedPlan";
  readonly recipeUri?: string;
  readonly hash?: string;
}

type ExpectedBlock = Pick<ScannedCleanDataBlock, "text" | "canonicalText">;

interface ActiveCodeBlockEditing {
  readonly sessionId: string;
  readonly documentUri: string;
  readonly language: CleanDataBlockLanguage;
  expectedBlock: ExpectedBlock;
  expectedHash: string;
  plan: RecipePlan;
  sourceUri?: string;
  sourcePath?: string;
}

/** Lightweight CodeLens provider for recognized clean_data blocks in .py, .R, and notebook cells. */
export class RecipeCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly storeSubscription: { dispose(): void };
  private disposed = false;

  readonly onDidChangeCodeLenses = this.changeEmitter.event;

  constructor(private readonly store: RecipeCodeLinkStore) {
    this.storeSubscription = store.onDidChange(() => {
      if (!this.disposed) this.changeEmitter.fire();
    });
  }

  async provideCodeLenses(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (this.disposed) return [];
    const language = codeDocumentLanguage(document);
    if (!language) return [];
    let text: string;
    try {
      text = document.getText();
    } catch {
      return [];
    }
    if (text.length > MAX_CODE_LENS_DOCUMENT_CHARACTERS) return [];
    const blocks = scanCleanDataBlocks(text, language);
    if (blocks.length === 0) return [];
    const lenses: vscode.CodeLens[] = [];
    for (const block of blocks) {
      if (token?.isCancellationRequested) return [];
      const linked = await linkedWorkspaceRecipe(document.uri, block);
      if (token?.isCancellationRequested) return [];
      if (linked) {
        const argument: RecognizedBlockArgument = {
          uri: document.uri.toString(),
          startLine: block.startLine,
          language: block.language,
          kind: "recipeFile",
          recipeUri: linked.uri.toString()
        };
        lenses.push(recognizedCodeLens(block, argument));
        continue;
      }
      const hash = sha256CleanDataBlock(block);
      if (!this.store.lookup(hash)) continue;
      const argument: RecognizedBlockArgument = {
        uri: document.uri.toString(),
        startLine: block.startLine,
        language: block.language,
        kind: "trackedPlan",
        hash
      };
      lenses.push(recognizedCodeLens(block, argument));
    }
    return lenses;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.storeSubscription.dispose();
    this.changeEmitter.dispose();
  }
}

/** Opens a recognized block for editing and safely updates it when the editing session changes. */
export class RecipeCodeBlockEditor implements vscode.Disposable {
  private editing: ActiveCodeBlockEditing | undefined;
  private updateTail: Promise<void> = Promise.resolve();
  private readonly subscription: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly store: RecipeCodeLinkStore,
    private readonly coordinator: SessionCoordinator,
    private readonly applyPlan: ApplyPlanHandler
  ) {
    this.subscription = coordinator.onDidChangeActiveSession((snapshot) => {
      if (snapshot) this.queueSnapshot(snapshot);
    });
  }

  async editRecognizedBlock(rawArgument: unknown): Promise<boolean> {
    if (this.disposed) return false;
    const argument = decodeRecognizedBlockArgument(rawArgument);
    if (!argument) {
      void vscode.window.showInformationMessage("Open a recognized clean_data block and choose Edit in Open Wrangler.");
      return false;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("Trust this workspace before editing a recognized clean_data block.");
      return false;
    }
    const uri = parseUri(argument.uri);
    if (!uri) return false;
    let document = findOpenDocument(argument.uri);
    if (!document && (uri.scheme === "file" || uri.scheme === "vscode-remote")) {
      try {
        document = await vscode.workspace.openTextDocument(uri);
      } catch {
        document = undefined;
      }
    }
    if (!document) {
      void vscode.window.showWarningMessage(
        "Reopen the document containing this clean_data block before editing it in Open Wrangler."
      );
      return false;
    }
    const language = codeDocumentLanguage(document);
    if (!language || language !== argument.language) {
      void vscode.window.showWarningMessage("This clean_data block changed and is no longer recognized.");
      return false;
    }
    const block = scanCleanDataBlocks(document.getText(), language).find(
      (candidate) => candidate.startLine === argument.startLine
    );
    if (!block) {
      void vscode.window.showWarningMessage(
        "The recognized clean_data block moved or changed. Click Edit in Open Wrangler again."
      );
      return false;
    }
    let plan: RecipePlan;
    let preferredSourceUri: string | undefined;
    let sourceUri: string | undefined;
    let sourcePath: string | undefined;
    if (argument.kind === "recipeFile") {
      const recipe = await linkedWorkspaceRecipe(document.uri, block);
      if (!recipe) {
        void vscode.window.showWarningMessage(
          "The linked .owplan.json recipe file is missing or invalid. Fix the comment or recipe file, then try again."
        );
        return false;
      }
      const values = await promptRecipeParameters(recipe.recipe.parameters);
      if (!values) return false;
      const bound = bindPortableRecipe(recipe.recipe, values);
      if (!bound.ok) {
        void vscode.window.showWarningMessage(`Could not bind recipe parameters: ${bound.message}`);
        return false;
      }
      this.store.rememberPortableRecipe(bound.plan, recipe.recipe.parameters, values);
      plan = bound.plan;
    } else {
      const hash = sha256CleanDataBlock(block);
      if (argument.hash !== undefined && argument.hash !== hash) {
        void vscode.window.showWarningMessage(
          "This clean_data block changed since the CodeLens was shown. Click Edit in Open Wrangler again."
        );
        return false;
      }
      const tracked = this.store.lookup(hash);
      if (!tracked) {
        void vscode.window.showWarningMessage(
          "This clean_data block is not linked to a validated plan. Reopen the session or link a .owplan.json file."
        );
        return false;
      }
      plan = tracked.plan;
      preferredSourceUri = tracked.sourceUri ?? (tracked.sourcePath ? fileUriFromPath(tracked.sourcePath) : undefined);
      sourceUri = tracked.sourceUri;
      sourcePath = tracked.sourcePath;
    }
    return this.beginEditing(plan, document, block, {
      ...(preferredSourceUri ? { preferredSourceUri } : {}),
      ...(sourceUri ? { sourceUri } : {}),
      ...(sourcePath ? { sourcePath } : {})
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.editing = undefined;
    this.subscription.dispose();
  }

  private async beginEditing(
    plan: RecipePlan,
    document: vscode.TextDocument,
    block: ScannedCleanDataBlock,
    source: { readonly preferredSourceUri?: string; readonly sourceUri?: string; readonly sourcePath?: string }
  ): Promise<boolean> {
    this.editing = undefined;
    let settled = false;
    let resolveSession: (sessionId: string | undefined) => void = () => undefined;
    const sessionPromise = new Promise<string | undefined>((resolve) => {
      resolveSession = resolve;
    });
    const finish = (sessionId: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription.dispose();
      resolveSession(sessionId);
    };
    const subscription = this.coordinator.onDidChangeActiveSession((snapshot) => {
      if (snapshot && sessionMatchesPlan(snapshot, plan)) finish(snapshot.sessionId);
    });
    const timer = setTimeout(() => finish(undefined), SESSION_ATTACH_TIMEOUT_MS);
    let opened = false;
    try {
      opened = await this.applyPlan(plan, {
        title: "Edit Recognized Code Block",
        ...(source.preferredSourceUri ? { preferredSourceUri: source.preferredSourceUri } : {})
      });
    } catch {
      opened = false;
    }
    if (!opened) {
      finish(undefined);
      return false;
    }
    const active = this.coordinator.activeSession();
    if (active && sessionMatchesPlan(active, plan)) finish(active.sessionId);
    const sessionId = await sessionPromise;
    if (!sessionId) {
      void vscode.window.showWarningMessage(
        "Open Wrangler could not attach to the opened editing session. Reopen the code block after the file finishes opening."
      );
      return false;
    }
    if (this.disposed) return false;
    const expectedBlock: ExpectedBlock = { text: block.text, canonicalText: block.canonicalText };
    const activePlan = this.activePlanForSession(sessionId);
    const snapshot = this.coordinator.sessionSnapshot?.(sessionId) ?? this.coordinator.activeSession();
    const targetSource = snapshot?.sessionId === sessionId ? snapshot.metadata.source : undefined;
    const sourceUri = targetSource?.kind === "file" && targetSource.uri ? targetSource.uri : source.sourceUri;
    const sourcePath = targetSource?.kind === "file" && targetSource.path ? targetSource.path : source.sourcePath;
    this.editing = {
      sessionId,
      documentUri: document.uri.toString(),
      language: block.language,
      expectedBlock,
      expectedHash: sha256CleanDataBlock(expectedBlock),
      plan: activePlan ?? plan,
      ...(sourceUri ? { sourceUri } : {}),
      ...(sourcePath ? { sourcePath } : {})
    };
    if (snapshot?.sessionId === sessionId) this.queueSnapshot(snapshot);
    return true;
  }

  private activePlanForSession(sessionId: string): RecipePlan | undefined {
    if (this.coordinator.activeSession()?.sessionId !== sessionId) return undefined;
    const plan = this.coordinator.activeRecipePlan?.({ allowCopiedPlan: true });
    return plan && !("kind" in plan) ? plan : undefined;
  }

  private queueSnapshot(snapshot: ActiveSessionSnapshot): void {
    if (this.disposed) return;
    const editing = this.editing;
    if (!editing || snapshot.sessionId !== editing.sessionId) return;
    this.updateTail = this.updateTail
      .catch(() => undefined)
      .then(() => this.applySnapshot(snapshot))
      .catch(() => undefined);
  }

  private async applySnapshot(snapshot: ActiveSessionSnapshot): Promise<void> {
    const editing = this.editing;
    if (this.disposed || !editing || snapshot.sessionId !== editing.sessionId) return;
    if (
      snapshot.metadata.mode !== "editing" ||
      !snapshot.metadata.capabilities.editable ||
      snapshot.metadata.steps.length === 0 ||
      !snapshot.code.trim()
    ) {
      return;
    }
    const currentPlan =
      this.activePlanForSession(snapshot.sessionId) ??
      decodeRecipePlan({
        backend: editing.plan.backend,
        ...(editing.plan.backend === "r" ? { rLibrary: editing.plan.rLibrary ?? "base" } : {}),
        sourceSchema: editing.plan.sourceSchema,
        steps: snapshot.metadata.steps
      });
    if (!currentPlan) return;
    editing.plan = currentPlan;
    if (snapshot.metadata.source.kind === "file") {
      if (snapshot.metadata.source.uri) editing.sourceUri = snapshot.metadata.source.uri;
      if (snapshot.metadata.source.path) editing.sourcePath = snapshot.metadata.source.path;
    }
    const generated = hashGeneratedCleanDataCode(snapshot.code, editing.language);
    if (!generated) return;
    await this.store.record({
      code: snapshot.code,
      language: editing.language,
      plan: currentPlan,
      ...(editing.sourceUri ? { sourceUri: editing.sourceUri } : {}),
      ...(editing.sourcePath ? { sourcePath: editing.sourcePath } : {})
    });
    if (generated.hash === editing.expectedHash) return;
    const document = findOpenDocument(editing.documentUri);
    if (!document) {
      void vscode.window.showWarningMessage(
        "The document containing the recognized clean_data block closed before Open Wrangler could update it."
      );
      this.editing = undefined;
      return;
    }
    const beforeText = document.getText();
    const beforeVersion = document.version;
    const replacement = replaceCleanDataBlock(
      beforeText,
      editing.expectedBlock,
      generated.block.canonicalText,
      editing.language
    );
    if (!replacement.ok) {
      void vscode.window.showWarningMessage(
        "The recognized clean_data block changed or is no longer unique, so Open Wrangler did not update it. Click Edit in Open Wrangler again."
      );
      this.editing = undefined;
      return;
    }
    let edit: vscode.WorkspaceEdit;
    try {
      edit = new vscode.WorkspaceEdit();
      edit.replace(
        document.uri,
        new vscode.Range(document.positionAt(replacement.startOffset), document.positionAt(replacement.endOffset)),
        replacement.replacementBlockText
      );
    } catch {
      void vscode.window.showWarningMessage("VS Code could not update the recognized clean_data block.");
      return;
    }
    if (
      findOpenDocument(editing.documentUri) !== document ||
      document.version !== beforeVersion ||
      document.getText() !== beforeText
    ) {
      return;
    }
    let applied = false;
    try {
      applied = await vscode.workspace.applyEdit(edit);
    } catch {
      applied = false;
    }
    if (!applied) {
      void vscode.window.showWarningMessage("VS Code could not update the recognized clean_data block.");
      return;
    }
    const newBlock = scanCleanDataBlocks(replacement.text, editing.language).find(
      (candidate) =>
        candidate.startOffset === replacement.startOffset && candidate.canonicalText === generated.block.canonicalText
    ) ?? { text: replacement.replacementBlockText, canonicalText: generated.block.canonicalText };
    editing.expectedBlock = newBlock;
    editing.expectedHash = generated.hash;
  }
}

export function registerRecipeCodeLens(
  context: vscode.ExtensionContext,
  dependencies: {
    readonly store: RecipeCodeLinkStore;
    readonly coordinator: SessionCoordinator;
    readonly applyPlan: ApplyPlanHandler;
  }
): { readonly provider: RecipeCodeLensProvider; readonly editor: RecipeCodeBlockEditor } {
  const provider = new RecipeCodeLensProvider(dependencies.store);
  const editor = new RecipeCodeBlockEditor(dependencies.store, dependencies.coordinator, dependencies.applyPlan);
  context.subscriptions.push(
    provider,
    editor,
    vscode.languages.registerCodeLensProvider(
      [
        { language: "python" },
        { language: "r" },
        { language: "python", notebookType: "jupyter-notebook" },
        { language: "python", notebookType: "interactive" },
        { language: "r", notebookType: "jupyter-notebook" },
        { language: "r", notebookType: "interactive" }
      ],
      provider
    ),
    vscode.commands.registerCommand(EDIT_RECOGNIZED_CODE_BLOCK_COMMAND, (argument?: unknown) =>
      editor.editRecognizedBlock(argument)
    )
  );
  return { provider, editor };
}

function recognizedCodeLens(block: ScannedCleanDataBlock, argument: RecognizedBlockArgument): vscode.CodeLens {
  return new vscode.CodeLens(new vscode.Range(block.startLine, 0, block.startLine, 0), {
    title: "Edit in Open Wrangler",
    command: EDIT_RECOGNIZED_CODE_BLOCK_COMMAND,
    arguments: [argument]
  });
}

function decodeRecognizedBlockArgument(value: unknown): RecognizedBlockArgument | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.uri !== "string" ||
    candidate.uri.length === 0 ||
    candidate.uri.length > MAX_URI_LENGTH ||
    typeof candidate.startLine !== "number" ||
    !Number.isSafeInteger(candidate.startLine) ||
    candidate.startLine < 0 ||
    (candidate.language !== "python" && candidate.language !== "r") ||
    (candidate.kind !== "recipeFile" && candidate.kind !== "trackedPlan")
  ) {
    return undefined;
  }
  if (
    candidate.kind === "recipeFile" &&
    (typeof candidate.recipeUri !== "string" ||
      candidate.recipeUri.length > MAX_URI_LENGTH ||
      candidate.recipeUri.length === 0)
  ) {
    return undefined;
  }
  if (candidate.kind === "trackedPlan" && (typeof candidate.hash !== "string" || !SHA256_HEX.test(candidate.hash))) {
    return undefined;
  }
  return {
    uri: candidate.uri,
    startLine: candidate.startLine,
    language: candidate.language,
    kind: candidate.kind,
    ...(typeof candidate.recipeUri === "string" ? { recipeUri: candidate.recipeUri } : {}),
    ...(typeof candidate.hash === "string" ? { hash: candidate.hash } : {})
  };
}

function sessionMatchesPlan(snapshot: ActiveSessionSnapshot, plan: RecipePlan): boolean {
  return (
    snapshot.metadata.mode === "editing" &&
    snapshot.metadata.draftStep === undefined &&
    snapshot.metadata.backend === plan.backend &&
    (plan.backend !== "r" || (snapshot.metadata.rLibrary ?? "base") === (plan.rLibrary ?? "base")) &&
    isDeepStrictEqual(snapshot.metadata.steps, plan.steps)
  );
}

function codeDocumentLanguage(document: vscode.TextDocument): CleanDataBlockLanguage | undefined {
  const languageId = typeof document.languageId === "string" ? document.languageId.toLowerCase() : "";
  if (languageId !== "python" && languageId !== "r") return undefined;
  const scheme = document.uri.scheme;
  if (scheme === "vscode-notebook-cell") return languageId;
  if (scheme !== "file" && scheme !== "vscode-remote") return undefined;
  const documentPath = (document.uri.path || document.uri.fsPath || "").toLowerCase();
  if (languageId === "python" && documentPath.endsWith(".py")) return "python";
  if (languageId === "r" && documentPath.endsWith(".r")) return "r";
  return undefined;
}

function findOpenDocument(uriString: string): vscode.TextDocument | undefined {
  const documents = vscode.workspace.textDocuments;
  if (Array.isArray(documents)) {
    const match = documents.find((document) => !document.isClosed && document.uri.toString() === uriString);
    if (match) return match;
  }
  const notebooks = vscode.workspace.notebookDocuments;
  if (Array.isArray(notebooks)) {
    for (const notebook of notebooks) {
      if (notebook.isClosed) continue;
      try {
        for (const cell of notebook.getCells()) {
          if (!cell.document.isClosed && cell.document.uri.toString() === uriString) return cell.document;
        }
      } catch {
        // Ignore notebooks that are mid-update.
      }
    }
  }
  return undefined;
}

async function linkedWorkspaceRecipe(
  documentUri: vscode.Uri,
  block: ScannedCleanDataBlock
): Promise<{ readonly uri: vscode.Uri; readonly recipe: PortableRecipeFile } | undefined> {
  const reference = block.recipeReference;
  if (!reference) return undefined;
  const uri = resolveWorkspaceRecipeFile(documentUri, reference.relativePath);
  if (!uri) return undefined;
  const loaded = await readPortableRecipeUri(uri);
  return loaded.ok ? { uri, recipe: loaded.recipe } : undefined;
}

function resolveWorkspaceRecipeFile(documentUri: vscode.Uri, relativePath: string): vscode.Uri | undefined {
  if (!isSafeRelativeRecipePath(relativePath)) return undefined;
  const folders = vscode.workspace.workspaceFolders;
  if (!Array.isArray(folders) || folders.length === 0) return undefined;
  const documentPath = documentUri.path || documentUri.fsPath || "";
  let folder: vscode.WorkspaceFolder | undefined;
  for (const candidate of folders) {
    if (documentUri.scheme !== "vscode-notebook-cell" && candidate.uri.scheme !== documentUri.scheme) {
      continue;
    }
    const root = candidate.uri.path.replace(/\/+$/u, "") || "/";
    if (documentPath === root || documentPath.startsWith(root === "/" ? "/" : `${root}/`)) {
      if (!folder || root.length > (folder.uri.path.replace(/\/+$/u, "") || "/").length) folder = candidate;
    }
  }
  if (!folder) return undefined;
  try {
    const target = vscode.Uri.joinPath(folder.uri, ...relativePath.split("/"));
    const root = folder.uri.path.replace(/\/+$/u, "") || "/";
    if (root !== "/" && !target.path.startsWith(`${root}/`)) return undefined;
    if (target.path === root) return undefined;
    return target;
  } catch {
    return undefined;
  }
}

function isSafeRelativeRecipePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/u.test(value) &&
    value.toLowerCase().endsWith(".owplan.json") &&
    value
      .split("/")
      .every(
        (segment) =>
          segment.length > 0 &&
          segment !== "." &&
          segment !== ".." &&
          segment.trim().length > 0 &&
          !segment.endsWith(".")
      )
  );
}

function parseUri(value: string): vscode.Uri | undefined {
  try {
    return vscode.Uri.parse(value, true);
  } catch {
    return undefined;
  }
}

function fileUriFromPath(filePath: string): string | undefined {
  try {
    return vscode.Uri.file(filePath).toString();
  } catch {
    return undefined;
  }
}
