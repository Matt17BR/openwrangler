import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { ExtensionContext } from "vscode";
import type { ActiveSessionSnapshot, SessionCoordinator } from "../extension/sessionCoordinator";
import type { RecipePlan } from "../shared/recipes";
import { bindPortableRecipe, decodePortableRecipeText, type PortableRecipeFile } from "../shared/portableRecipe";
import { validateIpynbReport, validateQmdReport } from "../shared/pipelineReport";
import { RecipeCodeLinkStore } from "../extension/recipes/recipeCodeLinks";
import {
  readPortableRecipeUri,
  registerProductionPipelineCommands,
  type ApplyPlanOptions
} from "../extension/recipes/productionPipelineCommands";
type CommandHandler = (...args: unknown[]) => unknown;

const mocks = vi.hoisted(() => ({
  commands: new Map<string, CommandHandler>(),
  trusted: true,
  files: new Map<string, Uint8Array>(),
  showWarningMessage: vi.fn(async () => undefined),
  showInformationMessage: vi.fn(async () => undefined),
  showErrorMessage: vi.fn(async () => undefined),
  showSaveDialog: vi.fn(async () => undefined as unknown),
  showOpenDialog: vi.fn(async () => undefined as unknown),
  showQuickPick: vi.fn(async (items: readonly unknown[]) => items[0]),
  showInputBox: vi.fn(async () => undefined as string | undefined),
  exportScriptFile: vi.fn(async () => undefined),
  captureExportSourceProtection: vi.fn(async () => ({ available: true as const, anchors: [] }))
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
  return {
    Uri,
    workspace: {
      get isTrusted() {
        return mocks.trusted;
      },
      fs: {
        stat: vi.fn(async (uri: { toString(): string }) => {
          const bytes = mocks.files.get(uri.toString());
          if (!bytes) throw new Error("not found");
          return { type: 1, size: bytes.byteLength, ctime: 0, mtime: 0 };
        }),
        readFile: vi.fn(async (uri: { toString(): string }) => {
          const bytes = mocks.files.get(uri.toString());
          if (!bytes) throw new Error("not found");
          return bytes;
        })
      },
      workspaceFolders: [{ uri: Uri.file("/workspace") }]
    },
    window: {
      showWarningMessage: mocks.showWarningMessage,
      showInformationMessage: mocks.showInformationMessage,
      showErrorMessage: mocks.showErrorMessage,
      showSaveDialog: mocks.showSaveDialog,
      showOpenDialog: mocks.showOpenDialog,
      showQuickPick: mocks.showQuickPick,
      showInputBox: mocks.showInputBox
    },
    commands: {
      registerCommand: (id: string, handler: CommandHandler) => {
        mocks.commands.set(id, handler);
        return { dispose: () => mocks.commands.delete(id) };
      }
    }
  };
});

vi.mock("../extension/nativeViewsRunnableScript", () => ({
  exportScriptFile: mocks.exportScriptFile
}));
vi.mock("../extension/files/safeFileExport", () => ({
  captureExportSourceProtection: mocks.captureExportSourceProtection
}));
vi.mock("../extension/sessionOrigin", () => ({
  sessionSourceFileUris: () => []
}));

const schema = [
  { id: "c:date", name: "order_date", position: 0, rawType: "Date", type: "date" as const, nullable: true },
  { id: "c:region", name: "region", position: 1, rawType: "String", type: "string" as const, nullable: true },
  { id: "c:amount", name: "amount", position: 2, rawType: "Float64", type: "float" as const, nullable: true }
];

const portable: PortableRecipeFile = {
  version: 1,
  backend: "polars",
  sourceSchema: schema,
  parameters: [
    { name: "min_date", type: "date", default: "2026-01-01" },
    { name: "region", type: "string" },
    { name: "threshold", type: "number", default: 100 }
  ],
  steps: [
    {
      id: "filter-date",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: { id: "c:date", name: "order_date" },
              type: "date",
              predicates: [{ kind: "predicate", operator: "gte", value: { $parameter: "min_date" } }]
            }
          ],
          sort: []
        }
      }
    },
    {
      id: "filter-region",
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
    },
    {
      id: "adjust",
      kind: "formula",
      params: {
        leftColumn: { id: "c:amount", name: "amount" },
        operator: "add",
        value: { $parameter: "threshold" },
        newColumn: "adjusted"
      }
    }
  ]
};

function concretePlan(): RecipePlan {
  const bound = bindPortableRecipe(portable, { region: "emea" });
  if (!bound.ok) throw new Error(bound.message);
  return bound.plan;
}

function snapshot(): ActiveSessionSnapshot {
  const plan = concretePlan();
  return {
    sessionId: "session-1",
    code: 'def clean_data(df):\n    df = df.copy()\n    df["amount"] = df["amount"] + 100\n    return df\n',
    metadata: {
      protocolVersion: 5,
      sessionId: "session-1",
      revision: 4,
      backend: "polars",
      mode: "editing",
      source: {
        kind: "file",
        label: "orders.csv",
        path: "/workspace/orders.csv",
        uri: "file:///workspace/orders.csv"
      },
      capabilities: {
        editable: true,
        lazy: true,
        cancel: true,
        exportCsv: true,
        exportParquet: true,
        notebookInsert: false
      },
      shape: { rows: 1234, columns: 3 },
      filteredShape: { rows: 1234, columns: 3 },
      schema,
      filterModel: { filters: [], sort: [] },
      steps: [...plan.steps] as ActiveSessionSnapshot["metadata"]["steps"],
      stats: {
        missingCells: 2,
        missingRows: 1,
        duplicateRows: 0,
        missingValuesByColumn: [{ column: "region", count: 2 }]
      }
    },
    sourceProtection: { available: true, anchors: [] },
    viewState: {
      filterModel: { filters: [], sort: [] },
      columnWidths: new Map(),
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    }
  };
}

function createCoordinator(options?: { plan?: RecipePlan; session?: ActiveSessionSnapshot | undefined }) {
  let current: ActiveSessionSnapshot | undefined = options?.session ?? snapshot();
  const plan = options?.plan ?? concretePlan();
  const coordinator = {
    activeSession: () => current,
    activeRecipePlan: () => plan,
    sessionSnapshot: () => current,
    onDidChangeActiveSession: () => ({ dispose: () => undefined })
  } as unknown as SessionCoordinator;
  return {
    coordinator,
    replaceSession(next: ActiveSessionSnapshot | undefined) {
      current = next;
    }
  };
}

function register(coordinator: SessionCoordinator, store: RecipeCodeLinkStore) {
  const applyPlan = vi.fn(async (_plan: RecipePlan, _options?: ApplyPlanOptions) => true);
  const context = { subscriptions: [] } as unknown as ExtensionContext;
  registerProductionPipelineCommands(context, {
    coordinator,
    recipeCodeLinks: store,
    applyPlan
  });
  return { applyPlan };
}

function command(id: string): CommandHandler {
  const handler = mocks.commands.get(id);
  if (!handler) throw new Error(`Missing command ${id}`);
  return handler;
}

beforeEach(() => {
  mocks.commands.clear();
  mocks.trusted = true;
  mocks.files.clear();
  mocks.showWarningMessage.mockReset().mockResolvedValue(undefined);
  mocks.showInformationMessage.mockReset().mockResolvedValue(undefined);
  mocks.showErrorMessage.mockReset().mockResolvedValue(undefined);
  mocks.showSaveDialog.mockReset().mockResolvedValue(undefined);
  mocks.showOpenDialog.mockReset().mockResolvedValue(undefined);
  mocks.showQuickPick.mockReset().mockImplementation(async (items) => items[0]);
  mocks.showInputBox.mockReset().mockResolvedValue(undefined);
  mocks.exportScriptFile.mockReset().mockResolvedValue(undefined);
  mocks.captureExportSourceProtection.mockReset().mockResolvedValue({ available: true, anchors: [] });
});

describe("production pipeline commands", () => {
  it("opens a strict .owplan.json file, prompts typed parameters, and applies the bound plan", async () => {
    const { coordinator } = createCoordinator();
    const store = new RecipeCodeLinkStore(undefined);
    const { applyPlan } = register(coordinator, store);
    const serialized = `${JSON.stringify(portable, null, 2)}\n`;
    const recipeUri = vscode.Uri.parse("file:///workspace/recipes/orders.owplan.json");
    mocks.files.set(recipeUri.toString(), new TextEncoder().encode(serialized));
    mocks.showInputBox.mockResolvedValueOnce("2026-03-01").mockResolvedValueOnce("apac").mockResolvedValueOnce("42.5");

    await expect(command("openWrangler.openRecipeFile")(recipeUri)).resolves.toBe(true);

    expect(applyPlan).toHaveBeenCalledOnce();
    const [boundPlan, options] = applyPlan.mock.calls[0]!;
    expect(options).toEqual({ title: "Open Recipe File" });
    expect(boundPlan.steps).toEqual(expect.arrayContaining([expect.objectContaining({ id: "filter-region" })]));
    expect(JSON.stringify(boundPlan.steps)).toContain("apac");
    expect(JSON.stringify(boundPlan.steps)).toContain("42.5");
    expect(JSON.stringify(boundPlan.steps)).toContain("2026-03-01");
    expect(mocks.showInputBox).toHaveBeenCalledTimes(3);
    const recorded = await store.record({
      code: snapshot().code,
      plan: boundPlan,
      language: "python",
      recordedAt: "2026-12-23T12:00:00.000Z"
    });
    expect(recorded?.parameters?.values).toEqual({
      min_date: "2026-03-01",
      region: "apac",
      threshold: 42.5
    });
  });

  it("rejects untrusted, invalid, oversized, or cancelled recipe files before applying", async () => {
    const { coordinator } = createCoordinator();
    const store = new RecipeCodeLinkStore(undefined);
    const { applyPlan } = register(coordinator, store);
    const recipeUri = vscode.Uri.parse("file:///workspace/orders.owplan.json");

    mocks.trusted = false;
    await expect(command("openWrangler.openRecipeFile")(recipeUri)).resolves.toBe(false);
    expect(mocks.showWarningMessage).toHaveBeenCalledWith("Trust this workspace before opening a recipe file.");
    mocks.trusted = true;

    await expect(
      command("openWrangler.openRecipeFile")(vscode.Uri.parse("file:///workspace/orders.json"))
    ).resolves.toBe(false);
    expect(mocks.showWarningMessage).toHaveBeenCalledWith("Choose a .owplan.json recipe file.");

    mocks.files.set(recipeUri.toString(), new TextEncoder().encode("{not json"));
    await expect(command("openWrangler.openRecipeFile")(recipeUri)).resolves.toBe(false);
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("Could not open the recipe file"));

    const regionOnly = {
      ...portable,
      parameters: [{ name: "region", type: "string" }],
      steps: [portable.steps[1]]
    };
    mocks.files.set(recipeUri.toString(), new TextEncoder().encode(JSON.stringify(regionOnly)));
    mocks.showInputBox.mockResolvedValueOnce(undefined);
    await expect(command("openWrangler.openRecipeFile")(recipeUri)).resolves.toBe(false);
    expect(mocks.showInputBox).toHaveBeenCalledOnce();

    const huge = new Uint8Array(512 * 1024 + 1);
    mocks.files.set(recipeUri.toString(), huge);
    await expect(readPortableRecipeUri(recipeUri)).resolves.toEqual({
      ok: false,
      message: "The recipe file exceeds the 512 KiB recipe limit."
    });
    expect(applyPlan).not.toHaveBeenCalled();
  });

  it("exports the active plan as a strictly re-validating .owplan.json file", async () => {
    const { coordinator } = createCoordinator();
    const store = new RecipeCodeLinkStore(undefined);
    register(coordinator, store);
    const destination = vscode.Uri.file("/workspace/orders.owplan.json");
    mocks.showSaveDialog.mockResolvedValueOnce(destination);

    await expect(command("openWrangler.exportRecipeFile")()).resolves.toBe(true);

    expect(mocks.exportScriptFile).toHaveBeenCalledOnce();
    const [, contents] = mocks.exportScriptFile.mock.calls[0] as unknown as [unknown, string];
    const decoded = decodePortableRecipeText(contents);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.recipe.backend).toBe("polars");
      expect(decoded.recipe.parameters).toEqual([]);
      expect(decoded.recipe.steps).toEqual(concretePlan().steps);
    }
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "Exported Open Wrangler recipe file to /workspace/orders.owplan.json."
    );
  });

  it("validates the .owplan.json suffix and handles unavailable or cancelled recipe export", async () => {
    const { coordinator, replaceSession } = createCoordinator();
    const store = new RecipeCodeLinkStore(undefined);
    register(coordinator, store);

    mocks.showSaveDialog.mockResolvedValueOnce(vscode.Uri.file("/workspace/orders.json"));
    await expect(command("openWrangler.exportRecipeFile")()).resolves.toBe(false);
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(
      "Save Open Wrangler recipe files with the .owplan.json suffix."
    );
    expect(mocks.exportScriptFile).not.toHaveBeenCalled();

    mocks.trusted = false;
    await expect(command("openWrangler.exportRecipeFile")()).resolves.toBe(false);
    mocks.trusted = true;

    replaceSession(undefined);
    await expect(command("openWrangler.exportRecipeFile")()).resolves.toBe(false);
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("Open a dataframe with confirmed built-in cleaning steps")
    );
  });

  it("exports valid parameterized Quarto reports with tracked recipe parameters", async () => {
    const session = snapshot();
    const { coordinator } = createCoordinator({ session });
    const store = new RecipeCodeLinkStore(undefined);
    const plan = concretePlan();
    store.rememberPortableRecipe(plan, portable.parameters, {
      min_date: "2026-03-01",
      region: "apac",
      threshold: 42.5
    });
    register(coordinator, store);
    const destination = vscode.Uri.file("/workspace/orders.qmd");
    mocks.showQuickPick.mockResolvedValueOnce({
      label: "Quarto Document (.qmd)",
      format: "qmd"
    });
    mocks.showSaveDialog.mockResolvedValueOnce(destination);

    await expect(command("openWrangler.exportReport")()).resolves.toBe(true);

    const [, contents] = mocks.exportScriptFile.mock.calls[0] as unknown as [unknown, string];
    expect(validateQmdReport(contents)).toBeUndefined();
    expect(contents).toContain('  min_date: "2026-03-01"');
    expect(contents).toContain('  region: "apac"');
    expect(contents).toContain("  threshold: 42.5");
    expect(contents).toContain("```{python}");
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "Exported Open Wrangler report to /workspace/orders.qmd."
    );
  });

  it("exports valid Jupyter reports and stops on cancellation, invalid state, or stale revisions", async () => {
    const session = snapshot();
    const { coordinator, replaceSession } = createCoordinator({ session });
    const store = new RecipeCodeLinkStore(undefined);
    register(coordinator, store);
    const destination = vscode.Uri.file("/workspace/orders.ipynb");
    mocks.showQuickPick.mockResolvedValueOnce({
      label: "Jupyter Notebook (.ipynb)",
      format: "ipynb"
    });
    mocks.showSaveDialog.mockResolvedValueOnce(destination);

    await expect(command("openWrangler.exportReport")()).resolves.toBe(true);
    const [, contents] = mocks.exportScriptFile.mock.calls[0] as unknown as [unknown, string];
    expect(validateIpynbReport(contents)).toBeUndefined();
    expect(contents).toContain('"tags"');
    expect(contents).toContain("Cleaning report for orders.csv");

    mocks.showQuickPick.mockResolvedValueOnce(undefined);
    await expect(command("openWrangler.exportReport")()).resolves.toBe(false);

    mocks.showQuickPick.mockResolvedValueOnce({ format: "qmd" });
    mocks.showSaveDialog.mockImplementationOnce(async () => {
      replaceSession({
        ...session,
        metadata: { ...session.metadata, revision: 5 }
      });
      return vscode.Uri.file("/workspace/orders.qmd");
    });
    await expect(command("openWrangler.exportReport")()).resolves.toBe(false);
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(
      "The dataframe changed before the cleaning report could be exported. Try again."
    );

    replaceSession({ ...session, code: "" });
    await expect(command("openWrangler.exportReport")()).resolves.toBe(false);
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "Open a dataframe with at least one applied cleaning step before exporting a report."
    );
  });
});
