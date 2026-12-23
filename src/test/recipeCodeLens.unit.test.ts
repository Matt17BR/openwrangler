import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ActiveSessionSnapshot, SessionCoordinator } from "../extension/sessionCoordinator";
import type { ColumnSchema, TransformStep } from "../shared/protocol";
import type { PortableRecipeFile } from "../shared/portableRecipe";
import { RecipeCodeLinkStore } from "../extension/recipes/recipeCodeLinks";
import {
  EDIT_RECOGNIZED_CODE_BLOCK_COMMAND,
  RecipeCodeBlockEditor,
  RecipeCodeLensProvider,
  registerRecipeCodeLens
} from "../extension/recipes/recipeCodeLens";

type Listener = (snapshot: ActiveSessionSnapshot | undefined) => unknown;
type CommandHandler = (...args: unknown[]) => unknown;

const mocks = vi.hoisted(() => ({
  codeLensSelector: undefined as unknown,
  commands: new Map<string, CommandHandler>(),
  listeners: new Set<Listener>(),
  files: new Map<string, Uint8Array>(),
  trusted: true,
  showWarningMessage: vi.fn(async () => undefined),
  showInformationMessage: vi.fn(async () => undefined),
  showErrorMessage: vi.fn(async () => undefined),
  showInputBox: vi.fn(async () => undefined as string | undefined),
  applyEdit: vi.fn(async (_edit: unknown) => true),
  openTextDocument: vi.fn(async () => undefined as unknown)
}));

vi.mock("vscode", () => {
  class Uri {
    readonly authority: string;
    readonly path: string;
    private constructor(
      readonly scheme: string,
      readonly fsPath: string,
      authority = ""
    ) {
      this.authority = authority;
      this.path = fsPath;
    }
    static file(filePath: string): Uri {
      return new Uri("file", filePath);
    }
    static parse(value: string): Uri {
      const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)/u.exec(value);
      if (!match) throw new Error(`Invalid URI: ${value}`);
      return new Uri(match[1] ?? "file", match[3] ?? value, match[2] ?? "");
    }
    static joinPath(base: Uri, ...parts: string[]): Uri {
      const segments: string[] = [];
      for (const segment of [base.fsPath, ...parts].join("/").split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") segments.pop();
        else segments.push(segment);
      }
      return new Uri(base.scheme, `/${segments.join("/")}`, base.authority);
    }
    toString(): string {
      return `${this.scheme}://${this.authority}${this.fsPath}`;
    }
  }
  class Range {
    readonly start: { line: number; character: number; offset?: number };
    readonly end: { line: number; character: number; offset?: number };
    constructor(
      start: number | { line: number; character: number; offset?: number },
      second: number | { line: number; character: number; offset?: number },
      endLine?: number,
      endCharacter?: number
    ) {
      if (typeof start === "number" && typeof second === "number") {
        this.start = { line: start, character: second };
        this.end = { line: endLine ?? start, character: endCharacter ?? second };
      } else {
        this.start = start as { line: number; character: number; offset?: number };
        this.end = second as { line: number; character: number; offset?: number };
      }
    }
  }
  class CodeLens {
    constructor(
      readonly range: Range,
      public command?: unknown
    ) {}
  }
  class WorkspaceEdit {
    readonly replacements: Array<{ uri: Uri; range: Range; text: string }> = [];
    replace(uri: Uri, range: Range, text: string): void {
      this.replacements.push({ uri, range, text });
    }
  }
  class EventEmitter<T> {
    private readonly listeners = new Set<(value: T) => unknown>();
    readonly event = (listener: (value: T) => unknown) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value: T): void {
      for (const listener of this.listeners) listener(value);
    }
    dispose(): void {
      this.listeners.clear();
    }
  }
  return {
    Uri,
    Range,
    CodeLens,
    WorkspaceEdit,
    EventEmitter,
    workspace: {
      get isTrusted() {
        return mocks.trusted;
      },
      textDocuments: [] as unknown[],
      notebookDocuments: [] as unknown[],
      workspaceFolders: [{ uri: Uri.file("/workspace") }],
      fs: {
        stat: vi.fn(async (uri: Uri) => {
          const bytes = mocks.files.get(uri.toString());
          if (!bytes) throw new Error("not found");
          return { type: 1, size: bytes.byteLength, ctime: 0, mtime: 0 };
        }),
        readFile: vi.fn(async (uri: Uri) => {
          const bytes = mocks.files.get(uri.toString());
          if (!bytes) throw new Error("not found");
          return bytes;
        })
      },
      openTextDocument: mocks.openTextDocument,
      applyEdit: mocks.applyEdit
    },
    window: {
      showWarningMessage: mocks.showWarningMessage,
      showInformationMessage: mocks.showInformationMessage,
      showErrorMessage: mocks.showErrorMessage,
      showInputBox: mocks.showInputBox
    },
    languages: {
      registerCodeLensProvider: (selector: unknown) => {
        mocks.codeLensSelector = selector;
        return { dispose: () => undefined };
      }
    },
    commands: {
      registerCommand: (id: string, handler: CommandHandler) => {
        mocks.commands.set(id, handler);
        return { dispose: () => mocks.commands.delete(id) };
      }
    }
  };
});

const schema: ColumnSchema[] = [
  { id: "c:region", name: "region", position: 0, rawType: "String", type: "string", nullable: true },
  { id: "c:amount", name: "amount", position: 1, rawType: "Float64", type: "float", nullable: true }
];

const steps: TransformStep[] = [
  { id: "lower", kind: "lowerText", params: { columns: [{ id: "c:region", name: "region" }] } }
];
const plan = { backend: "polars" as const, sourceSchema: schema, steps };
const initialCode = [
  "def clean_data(df):",
  "    df = df.copy()",
  '    df["region"] = df["region"].str.lower()',
  "    return df",
  ""
].join("\n");

function makeDocument(
  path: string,
  text: string,
  options?: { languageId?: string; scheme?: string; version?: number }
) {
  const uri = options?.scheme ? vscode.Uri.parse(`${options.scheme}:/${path}`) : vscode.Uri.file(path);
  const document = {
    uri,
    languageId: options?.languageId ?? "python",
    version: options?.version ?? 1,
    isClosed: false,
    text,
    getText: () => document.text,
    positionAt: (offset: number) => {
      const before = document.text.slice(0, offset);
      const lines = before.split("\n");
      return { line: lines.length - 1, character: lines.at(-1)!.length, offset };
    },
    lineAt: (line: number) => ({ text: document.text.split("\n")[line] ?? "" }),
    get lineCount() {
      return document.text.split("\n").length;
    }
  };
  return document;
}

function snapshotFor(planSteps: TransformStep[], code: string): ActiveSessionSnapshot {
  return {
    sessionId: "session-1",
    code,
    metadata: {
      protocolVersion: 5,
      sessionId: "session-1",
      revision: 3,
      backend: "polars",
      mode: "editing",
      source: { kind: "file", label: "orders.csv", path: "/workspace/orders.csv", uri: "file:///workspace/orders.csv" },
      capabilities: {
        editable: true,
        lazy: true,
        cancel: true,
        exportCsv: true,
        exportParquet: true,
        notebookInsert: false
      },
      shape: { rows: 10, columns: 2 },
      filteredShape: { rows: 10, columns: 2 },
      schema,
      filterModel: { filters: [], sort: [] },
      steps: planSteps
    },
    viewState: {
      filterModel: { filters: [], sort: [] },
      columnWidths: new Map(),
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    }
  };
}

function createCoordinator(initial: ActiveSessionSnapshot) {
  let active: ActiveSessionSnapshot | undefined = initial;
  const coordinator = {
    activeSession: () => active,
    sessionSnapshot: () => active,
    onDidChangeActiveSession: (listener: Listener) => {
      mocks.listeners.add(listener);
      return { dispose: () => mocks.listeners.delete(listener) };
    }
  } as unknown as SessionCoordinator;
  return {
    coordinator,
    emit(snapshot: ActiveSessionSnapshot | undefined) {
      active = snapshot;
      for (const listener of [...mocks.listeners]) listener(snapshot);
    }
  };
}

function createContext() {
  return { subscriptions: [] as Array<{ dispose(): void }> } as unknown as vscode.ExtensionContext;
}

beforeEach(() => {
  mocks.codeLensSelector = undefined;
  mocks.commands.clear();
  mocks.listeners.clear();
  mocks.files.clear();
  mocks.trusted = true;
  mocks.showWarningMessage.mockReset().mockResolvedValue(undefined);
  mocks.showInformationMessage.mockReset().mockResolvedValue(undefined);
  mocks.showErrorMessage.mockReset().mockResolvedValue(undefined);
  mocks.showInputBox.mockReset().mockResolvedValue(undefined);
  mocks.applyEdit.mockReset().mockResolvedValue(true);
  mocks.openTextDocument.mockReset().mockResolvedValue(undefined);
  (vscode.workspace.textDocuments as unknown[]).length = 0;
  (vscode.workspace.notebookDocuments as unknown[]).length = 0;
});

describe("recipe CodeLens provider", () => {
  it("shows Edit in Open Wrangler for a tracked clean_data block without changing the code", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    await store.record({ code: initialCode, plan, language: "python", recordedAt: "2026-12-23T12:00:00.000Z" });
    const provider = new RecipeCodeLensProvider(store);
    const document = makeDocument("/workspace/orders.py", `import pandas as pd\n\n${initialCode}`);
    const lenses = await provider.provideCodeLenses(document as never);

    expect(lenses).toHaveLength(1);
    expect(lenses[0]!.range).toMatchObject({ start: { line: 2, character: 0 } });
    expect(lenses[0]!.command).toMatchObject({
      title: "Edit in Open Wrangler",
      command: EDIT_RECOGNIZED_CODE_BLOCK_COMMAND,
      arguments: [expect.objectContaining({ kind: "trackedPlan", language: "python", startLine: 2 })]
    });
    expect(document.text).toBe(`import pandas as pd\n\n${initialCode}`);
    expect(document.text).not.toContain("openwrangler:");
  });

  it("shows a lens for a linked workspace .owplan.json comment and rejects unsafe or missing links", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    const provider = new RecipeCodeLensProvider(store);
    const portable: PortableRecipeFile = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [],
      steps
    };
    mocks.files.set(
      "file:///workspace/recipes/orders.owplan.json",
      new TextEncoder().encode(`${JSON.stringify(portable, null, 2)}\n`)
    );
    const linked = makeDocument(
      "/workspace/orders.py",
      "# openwrangler:recipe=recipes/orders.owplan.json\n" + initialCode
    );
    const lenses = await provider.provideCodeLenses(linked as never);
    expect(lenses).toHaveLength(1);
    expect(lenses[0]!.command).toMatchObject({
      title: "Edit in Open Wrangler",
      arguments: [
        expect.objectContaining({ kind: "recipeFile", recipeUri: "file:///workspace/recipes/orders.owplan.json" })
      ]
    });

    const missing = makeDocument(
      "/workspace/orders.py",
      "# openwrangler:recipe=recipes/missing.owplan.json\n" + initialCode
    );
    expect(await provider.provideCodeLenses(missing as never)).toEqual([]);
    const unsafe = makeDocument("/workspace/orders.py", "# openwrangler:recipe=../outside.owplan.json\n" + initialCode);
    expect(await provider.provideCodeLenses(unsafe as never)).toEqual([]);
    const outsideWorkspace = makeDocument(
      "/other/orders.py",
      "# openwrangler:recipe=recipes/orders.owplan.json\n" + initialCode
    );
    expect(await provider.provideCodeLenses(outsideWorkspace as never)).toEqual([]);
  });

  it("supports .R scripts and .ipynb notebook cells", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    const rCode = "clean_data <- function(df) {\n  df$amount <- floor(df$amount)\n  df\n}\n";
    const rSteps: TransformStep[] = [
      { id: "floor", kind: "floorNumber", params: { column: { id: "c:amount", name: "amount" } } }
    ];
    const rPlan = { backend: "r" as const, rLibrary: "base" as const, sourceSchema: schema, steps: rSteps };
    await store.record({ code: rCode, plan: rPlan, language: "r", recordedAt: "2026-12-23T12:00:00.000Z" });
    const provider = new RecipeCodeLensProvider(store);
    expect(
      await provider.provideCodeLenses(makeDocument("/workspace/clean.R", rCode, { languageId: "r" }) as never)
    ).toHaveLength(1);
    expect(
      await provider.provideCodeLenses(
        makeDocument("/workspace/report.ipynb", rCode, { languageId: "r", scheme: "vscode-notebook-cell" }) as never
      )
    ).toHaveLength(1);
    expect(
      await provider.provideCodeLenses(
        makeDocument("/workspace/report.ipynb", initialCode, {
          languageId: "python",
          scheme: "vscode-notebook-cell"
        }) as never
      )
    ).toHaveLength(0);
    expect(
      await provider.provideCodeLenses(makeDocument("/workspace/report.qmd", rCode, { languageId: "r" }) as never)
    ).toHaveLength(0);
    expect(
      await provider.provideCodeLenses(makeDocument("/workspace/report.Rmd", rCode, { languageId: "r" }) as never)
    ).toHaveLength(0);
  });

  it("registers the CodeLens provider for Python, R, and notebook cells", () => {
    const store = new RecipeCodeLinkStore(undefined);
    const snapshot = snapshotFor(steps, initialCode);
    const { coordinator } = createCoordinator(snapshot);
    const context = createContext();
    const registered = registerRecipeCodeLens(context, {
      store,
      coordinator,
      applyPlan: vi.fn(async () => true)
    });
    expect(registered.provider).toBeInstanceOf(RecipeCodeLensProvider);
    expect(mocks.codeLensSelector).toEqual(
      expect.arrayContaining([
        { language: "python" },
        { language: "r" },
        { language: "python", notebookType: "jupyter-notebook" },
        { language: "r", notebookType: "interactive" }
      ])
    );
    expect(mocks.commands.has(EDIT_RECOGNIZED_CODE_BLOCK_COMMAND)).toBe(true);
  });
});

describe("bi-directional recognized code block editing", () => {
  it("reopens the visual plan and updates the recognized block in place safely on edit", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    await store.record({ code: initialCode, plan, language: "python", recordedAt: "2026-12-23T12:00:00.000Z" });
    const initialSnapshot = snapshotFor(steps, initialCode);
    const { coordinator, emit } = createCoordinator(initialSnapshot);
    const document = makeDocument("/workspace/orders.py", `import pandas as pd\n\n${initialCode}\nprint("keep me")\n`);
    (vscode.workspace.textDocuments as unknown[]).push(document);
    mocks.applyEdit.mockImplementation(async (edit: unknown) => {
      const workspaceEdit = edit as {
        replacements: Array<{ range: { start: { offset: number }; end: { offset: number } }; text: string }>;
      };
      for (const replacement of workspaceEdit.replacements) {
        document.text =
          document.text.slice(0, replacement.range.start.offset!) +
          replacement.text +
          document.text.slice(replacement.range.end.offset!);
        document.version += 1;
      }
      return true;
    });
    const applyPlan = vi.fn(async () => {
      emit(initialSnapshot);
      return true;
    });
    const editor = new RecipeCodeBlockEditor(store, coordinator, applyPlan);
    const lens = (await new RecipeCodeLensProvider(store).provideCodeLenses(document as never))[0]!;
    const argument = (lens.command as { arguments: unknown[] }).arguments[0];
    await expect(editor.editRecognizedBlock(argument)).resolves.toBe(true);
    expect(applyPlan).toHaveBeenCalledWith(plan, { title: "Edit Recognized Code Block" });

    const updatedCode = ["def clean_data(df):", "    df = df.copy()", "    return df.head(2)", ""].join("\n");
    const updatedSteps: TransformStep[] = [
      ...steps,
      { id: "head", kind: "sliceRows", params: { mode: "first", count: 2 } }
    ];
    emit(snapshotFor(updatedSteps, updatedCode));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.text).toBe(`import pandas as pd\n\n${updatedCode}\nprint("keep me")\n`);
    const updatedHash = store.all().find((entry) => entry.hash !== store.all()[0]?.hash)?.hash;
    expect(store.all().some((entry) => entry.plan.steps.some((step) => step.id === "head"))).toBe(true);
    expect(updatedHash).toBeDefined();
    editor.dispose();
  });

  it("refuses to rewrite a manually edited block and leaves the document untouched", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    await store.record({ code: initialCode, plan, language: "python", recordedAt: "2026-12-23T12:00:00.000Z" });
    const initialSnapshot = snapshotFor(steps, initialCode);
    const { coordinator, emit } = createCoordinator(initialSnapshot);
    const document = makeDocument("/workspace/orders.py", initialCode);
    (vscode.workspace.textDocuments as unknown[]).push(document);
    const applyPlan = vi.fn(async () => {
      emit(initialSnapshot);
      return true;
    });
    const editor = new RecipeCodeBlockEditor(store, coordinator, applyPlan);
    const lens = (await new RecipeCodeLensProvider(store).provideCodeLenses(document as never))[0]!;
    await expect(editor.editRecognizedBlock((lens.command as { arguments: unknown[] }).arguments[0])).resolves.toBe(
      true
    );

    document.text = initialCode.replace("return df", "return df.dropna()");
    document.version += 1;
    emit(
      snapshotFor(
        [...steps, { id: "head", kind: "sliceRows", params: { mode: "first", count: 2 } }],
        "def clean_data(df):\n    return df.head(2)\n"
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.applyEdit).not.toHaveBeenCalled();
    expect(document.text).toBe(initialCode.replace("return df", "return df.dropna()"));
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("did not update it"));
    editor.dispose();
  });

  it("prompts for linked .owplan.json parameters before opening the plan", async () => {
    const store = new RecipeCodeLinkStore(undefined);
    const portable: PortableRecipeFile = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [{ name: "region", type: "string", default: "emea" }],
      steps: [
        {
          id: "filter",
          kind: "filterRows",
          params: {
            filterModel: {
              filters: [
                {
                  column: { id: "c:region", name: "region" },
                  type: "string",
                  predicates: [{ kind: "predicate", operator: "equals", value: { $parameter: "region" } }]
                }
              ],
              sort: []
            }
          }
        }
      ]
    };
    mocks.files.set(
      "file:///workspace/recipes/orders.owplan.json",
      new TextEncoder().encode(`${JSON.stringify(portable, null, 2)}\n`)
    );
    mocks.showInputBox.mockResolvedValueOnce("apac");
    const document = makeDocument(
      "/workspace/orders.py",
      "# openwrangler:recipe=recipes/orders.owplan.json\n" + initialCode
    );
    (vscode.workspace.textDocuments as unknown[]).push(document);
    const filteredSteps: TransformStep[] = [
      {
        id: "filter",
        kind: "filterRows",
        params: {
          filterModel: {
            filters: [
              {
                column: { id: "c:region", name: "region" },
                type: "string",
                predicates: [{ kind: "predicate", operator: "equals", value: "apac" }]
              }
            ],
            sort: []
          }
        }
      }
    ];
    const boundSnapshot = snapshotFor(filteredSteps, initialCode);
    const { coordinator, emit } = createCoordinator(boundSnapshot);
    const applyPlan = vi.fn(async (boundPlan: typeof plan) => {
      expect(JSON.stringify(boundPlan.steps)).toContain("apac");
      emit(boundSnapshot);
      return true;
    });
    const editor = new RecipeCodeBlockEditor(store, coordinator, applyPlan as never);
    const lens = (await new RecipeCodeLensProvider(store).provideCodeLenses(document as never))[0]!;
    await expect(editor.editRecognizedBlock((lens.command as { arguments: unknown[] }).arguments[0])).resolves.toBe(
      true
    );
    expect(mocks.showInputBox).toHaveBeenCalledWith(
      expect.objectContaining({ value: "emea", title: "Open Wrangler Recipe Parameters" })
    );
    expect(applyPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: "polars",
        steps: [expect.objectContaining({ id: "filter" })]
      }),
      { title: "Edit Recognized Code Block" }
    );
    editor.dispose();
  });
});
