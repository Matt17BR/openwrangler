import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error The reference generator core intentionally has no TypeScript declaration file.
import { notebookMimeTypeRows } from "../../scripts/generate-reference-core.mjs";

interface CommandContribution {
  command?: string;
  title?: string;
  shortTitle?: string;
  icon?: string | { light?: string; dark?: string };
}

interface MenuContribution {
  command?: string;
  when?: string;
  group?: string;
}

interface WalkthroughStep {
  id?: string;
  title?: string;
  description?: string;
}

const activeOpenWranglerEditor = "activeCustomEditorId =~ /^openWrangler\\.(viewer|textDataViewer)$/";

interface PackageManifest {
  description?: string;
  keywords?: string[];
  activationEvents?: string[];
  contributes?: {
    configuration?: {
      properties?: Record<
        string,
        {
          type?: string;
          default?: unknown;
          minimum?: number;
          maximum?: number;
          description?: string;
          items?: { enum?: string[] };
        }
      >;
    };
    configurationDefaults?: Record<string, unknown>;
    commands?: CommandContribution[];
    views?: Record<string, Array<{ id: string; name: string }>>;
    viewsWelcome?: Array<{ view: string; contents: string }>;
    jupyterVariableViewers?: Array<{
      command?: string;
      dataTypes?: string[];
    }>;
    menus?: Record<string, MenuContribution[]>;
    customEditors?: Array<{
      viewType?: string;
      displayName?: string;
      selector?: Array<{ filenamePattern?: string }>;
      priority?: string;
    }>;
    keybindings?: Array<{ command?: string; when?: string }>;
    notebookRenderer?: Array<{
      id?: string;
      displayName?: string;
      requiresMessaging?: string;
      mimeTypes?: string[];
      entrypoint?: string | { extends?: string; path?: string };
    }>;
    walkthroughs?: Array<{
      id?: string;
      title?: string;
      description?: string;
      steps?: WalkthroughStep[];
    }>;
  };
}

const manifest = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as PackageManifest;
const repositoryMetadata = JSON.parse(
  readFileSync(resolve(process.cwd(), ".github", "repository-metadata.json"), "utf8")
) as { description: string };

describe("Marketplace metadata", () => {
  it("keeps repository metadata and search keywords current", () => {
    expect(manifest.description).toBe(repositoryMetadata.description);
    expect(manifest.keywords).toEqual(
      expect.arrayContaining([
        "dataframe",
        "data preview",
        "data wrangling",
        "python",
        "polars",
        "pandas",
        "duckdb",
        "r",
        "rstats",
        "tidyverse",
        "data.table",
        "quarto",
        "rmarkdown",
        "vscode",
        "cursor"
      ])
    );
  });
});

describe("operation command contributions", () => {
  it("contributes a generic no-argument start-operation entry point", () => {
    expect(manifest.contributes?.commands).toContainEqual(
      expect.objectContaining({
        command: "openWrangler.startOperation",
        title: "Open Wrangler: Add Cleaning Step"
      })
    );
    expect(
      manifest.contributes?.walkthroughs
        ?.flatMap((walkthrough) => walkthrough.steps ?? [])
        .some((step) => step.description?.includes("(command:openWrangler.startOperation)"))
    ).toBe(true);
  });

  it("contributes runnable script export beside generated code export", () => {
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.exportRunnableScript",
      title: "Open Wrangler: Export Runnable Script",
      icon: "$(play)"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.exportRunnableScript",
      when: "resourceScheme == openwrangler-code && openWrangler.canExportRunnableScript",
      group: "navigation@11"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.exportRunnableScript",
      when: "openWrangler.canExportRunnableScript"
    });
  });

  it("contributes saved recipe commands for the workspace palette", () => {
    expect(manifest.contributes?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "openWrangler.saveRecipe",
          title: "Open Wrangler: Save Plan as Recipe"
        }),
        expect.objectContaining({
          command: "openWrangler.applyRecipe",
          title: "Open Wrangler: Apply Recipe"
        }),
        expect.objectContaining({
          command: "openWrangler.renameRecipe",
          title: "Open Wrangler: Rename Recipe"
        }),
        expect.objectContaining({
          command: "openWrangler.deleteRecipe",
          title: "Open Wrangler: Delete Recipe"
        })
      ])
    );
  });

  it("contributes viewing query promotion commands", () => {
    expect(manifest.contributes?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "openWrangler.promoteViewFilters",
          title: "Open Wrangler: Promote View Filters to Cleaning Step"
        }),
        expect.objectContaining({
          command: "openWrangler.promoteViewSort",
          title: "Open Wrangler: Promote View Sort to Cleaning Step"
        })
      ])
    );
    const hidden = manifest.contributes?.menus?.commandPalette ?? [];
    for (const command of ["openWrangler.promoteViewFilters", "openWrangler.promoteViewSort"]) {
      expect(hidden).not.toContainEqual(expect.objectContaining({ command, when: "false" }));
    }
  });

  it("contributes the clipboard table command for the workspace palette", () => {
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.openTableFromClipboard",
      title: "Open Wrangler: Open Table from Clipboard"
    });
    expect(manifest.contributes?.menus?.commandPalette).not.toContainEqual(
      expect.objectContaining({ command: "openWrangler.openTableFromClipboard", when: "false" })
    );
  });

  it("hides step edit and delete actions while plan changes are unavailable", () => {
    expect(manifest.contributes?.menus?.["view/item/context"]).toContainEqual({
      command: "openWrangler.editLatestStep",
      when: "view == openWrangler.cleaningSteps && viewItem == openWrangler.latestCleaningStep && openWrangler.canChangePlan",
      group: "inline@10"
    });
    expect(manifest.contributes?.menus?.["view/item/context"]).toContainEqual({
      command: "openWrangler.editSelectedStep",
      when: "view == openWrangler.cleaningSteps && viewItem == openWrangler.cleaningStep && openWrangler.canChangePlan",
      group: "inline@10"
    });
    expect(manifest.contributes?.menus?.["view/item/context"]).toContainEqual({
      command: "openWrangler.deleteSelectedStep",
      when: "view == openWrangler.cleaningSteps && (viewItem == openWrangler.cleaningStep || viewItem == openWrangler.latestCleaningStep) && openWrangler.canChangePlan",
      group: "inline@11"
    });
  });

  it("keeps sort-priority actions in both inline controls and the row context menu", () => {
    const sortMenus = manifest.contributes?.menus?.["view/item/context"] ?? [];
    const expected = [
      {
        command: "openWrangler.moveViewSortUp",
        when: "view == openWrangler.filters && (viewItem == openWrangler.viewSortMiddle || viewItem == openWrangler.viewSortLast)",
        groups: ["inline@10", "navigation@10"]
      },
      {
        command: "openWrangler.moveViewSortDown",
        when: "view == openWrangler.filters && (viewItem == openWrangler.viewSortFirst || viewItem == openWrangler.viewSortMiddle)",
        groups: ["inline@11", "navigation@11"]
      },
      {
        command: "openWrangler.removeViewSort",
        when: "view == openWrangler.filters && (viewItem == openWrangler.viewSortOnly || viewItem == openWrangler.viewSortFirst || viewItem == openWrangler.viewSortMiddle || viewItem == openWrangler.viewSortLast)",
        groups: ["inline@12", "navigation@12"]
      }
    ];

    for (const { command, when, groups } of expected) {
      for (const group of groups) {
        expect(sortMenus).toContainEqual({ command, when, group });
      }
    }
  });
});

describe("file launch contributions", () => {
  const resourcePredicate =
    "resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls|arrow|feather|rds|rda|rdata|sav|dta|sas7bdat)$/i";

  it("uses compact launch commands for supported data files and R sources", () => {
    expect(manifest.contributes?.configurationDefaults?.["cursor.general.pinnedTitleActions"]).toEqual([
      "openWrangler.openFile",
      "openWrangler.changeImportOptions",
      "openWrangler.openNotebookVariable",
      "openWrangler.runPythonCellAndOpenVariable",
      "openWrangler.openRDataframe"
    ]);
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.openFile",
      title: "Open in Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    });

    expect(manifest.contributes?.menus?.["explorer/context"]).toContainEqual({
      command: "openWrangler.openFile",
      when: `!explorerResourceIsFolder && ${resourcePredicate}`,
      group: "navigation@50"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.openFile",
      when: `${resourcePredicate} && !(${activeOpenWranglerEditor})`,
      group: "navigation@1"
    });
    expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
      command: "openWrangler.openFile",
      when: `${resourcePredicate} && !(${activeOpenWranglerEditor})`,
      group: "navigation@50"
    });
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.changeImportOptions",
      title: "Open Wrangler: Change Import Options",
      shortTitle: "Change Import Options",
      icon: "$(settings-gear)"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.changeImportOptions",
      when: `openWrangler.canChangeImportOptions && (activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor})`,
      group: "navigation@2"
    });
    expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
      command: "openWrangler.changeImportOptions",
      when: `openWrangler.canChangeImportOptions && (activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor})`,
      group: "navigation@51"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.launchDataViewer",
      when: "false"
    });
  });

  it("offers one stable R action and keeps the explicit document command", () => {
    const rSourcePredicate =
      "isWorkspaceTrusted && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/";
    const rTitlePredicate =
      "isWorkspaceTrusted && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/";

    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.openRDataframe",
      title: "Open Wrangler: Open R Dataframe",
      shortTitle: "Open in Open Wrangler",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    });
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.runRDocument",
      title: "Run R Document in Open Wrangler…",
      shortTitle: "Run in Open Wrangler…",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    });
    expect(manifest.contributes?.menus?.["explorer/context"]).toContainEqual({
      command: "openWrangler.runRDocument",
      when: `!explorerResourceIsFolder && ${rSourcePredicate}`,
      group: "navigation@49"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.openRDataframe",
      when: rTitlePredicate,
      group: "navigation@1"
    });
    expect(rSourcePredicate).not.toMatch(/isLinux|isMac|editorLangId|resourceLangId/u);
    expect(rTitlePredicate).not.toMatch(/isLinux|isMac|editorLangId|resourceLangId/u);
    expect(manifest.contributes?.menus?.["editor/title"]).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ when: expect.stringContaining("openWrangler.activeRTerminal") })
      ])
    );
    expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
      command: "openWrangler.runRDocument",
      when: rSourcePredicate,
      group: "navigation@49"
    });
    expect(manifest.contributes?.menus?.commandPalette).not.toContainEqual(
      expect.objectContaining({ command: "openWrangler.runRDocument" })
    );
  });

  it("opens existing dataframes from the official R Workspace without claiming private tree nodes", () => {
    expect(manifest.contributes?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "openWrangler.openRInteractiveVariable",
          title: "Open Wrangler: Open Dataframe from Active R Session…",
          shortTitle: "Open in Open Wrangler"
        }),
        expect.objectContaining({
          command: "openWrangler.refreshRInteractiveVariables",
          title: "Open Wrangler: Refresh R Dataframes",
          shortTitle: "Refresh R Dataframes",
          icon: "$(refresh)"
        }),
        expect.objectContaining({
          command: "openWrangler.openCachedRInteractiveVariable",
          title: "Open Wrangler: Open R Dataframe"
        })
      ])
    );
    const allMenuEntries = Object.values(manifest.contributes?.menus ?? {}).flat();
    expect(allMenuEntries.some((entry) => entry.when?.includes("view == workspaceViewer"))).toBe(false);
    const activeRSourcePredicate =
      "isWorkspaceTrusted && rSessionActive && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/";
    expect(manifest.contributes?.menus?.["editor/title"]).not.toContainEqual(
      expect.objectContaining({ command: "openWrangler.openRInteractiveVariable" })
    );
    expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
      command: "openWrangler.openRInteractiveVariable",
      when: activeRSourcePredicate,
      group: "navigation@48"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.openCachedRInteractiveVariable",
      when: "false"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.openRDataframe",
      when: "isWorkspaceTrusted && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/",
      group: "navigation@1"
    });
  });

  it("spells out R source casing for VS Code menu matching", () => {
    const rMenuWhen = manifest.contributes?.menus?.["editor/title"]?.find(
      (entry) => entry.command === "openWrangler.openRDataframe"
    )?.when;
    expect(rMenuWhen).toBeDefined();
    const matched = rMenuWhen?.match(/resourceExtname =~ \/((?:\\\/|[^/])+)\/([a-z]*)/u);
    expect(matched).toBeTruthy();
    const match = new RegExp(matched![1]!, matched![2] || "u");
    for (const first of ["r", "R", "q", "Q"]) {
      for (const middle of ["m", "M"]) {
        for (const last of ["d", "D"]) {
          expect(match.test(`report.${first}${middle}${last}`)).toBe(true);
        }
      }
    }
    expect(match.test("analysis.R")).toBe(true);
    expect(match.test("analysis.r")).toBe(true);
    expect(match.test("analysis.r.backup")).toBe(false);
    expect(match.test("notes.md")).toBe(false);
  });

  it("keeps the supported extension predicate case-insensitive and closed to unrelated files", () => {
    const openMenuWhen = manifest.contributes?.menus?.["explorer/context"]?.find(
      (entry) => entry.command === "openWrangler.openFile"
    )?.when;
    expect(openMenuWhen).toBeDefined();
    const matched = openMenuWhen?.match(/resourceExtname =~ \/((?:\\\/|[^/])+)\/([a-z]*)/u);
    expect(matched).toBeTruthy();
    const match = new RegExp(matched![1]!, matched![2] ?? "");
    for (const file of [
      "data.csv",
      "DATA.TSV",
      "frame.PARQUET",
      "rows.jsonl",
      "events.NDJSON",
      "book.XLSX",
      "legacy.xls",
      "table.ARROW",
      "frame.FEATHER",
      "values.rds",
      "dataset.RDA",
      "dataset.RData",
      "survey.sav",
      "survey.DTA",
      "survey.sas7bdat"
    ]) {
      expect(match.test(file)).toBe(true);
    }
    expect(match.test("notes.txt")).toBe(false);
    expect(match.test("data.csv.backup")).toBe(false);
    expect(match.test("untrusted.pkl")).toBe(false);
    expect(match.test("untrusted.pickle")).toBe(false);
  });

  it("opens Parquet and Excel files by default and offers text data files as an option", () => {
    const editors = new Map(
      manifest.contributes?.customEditors?.flatMap((editor) =>
        (editor.selector ?? []).map((selector) => [selector.filenamePattern, [editor.viewType, editor.priority]])
      )
    );
    expect(editors).toEqual(
      new Map([
        ["*.parquet", ["openWrangler.viewer", "default"]],
        ["*.xlsx", ["openWrangler.viewer", "default"]],
        ["*.xls", ["openWrangler.viewer", "default"]],
        ["*.arrow", ["openWrangler.viewer", "default"]],
        ["*.feather", ["openWrangler.viewer", "default"]],
        ["*.rds", ["openWrangler.viewer", "default"]],
        ["*.rda", ["openWrangler.viewer", "default"]],
        ["*.rdata", ["openWrangler.viewer", "default"]],
        ["*.RData", ["openWrangler.viewer", "default"]],
        ["*.sav", ["openWrangler.viewer", "default"]],
        ["*.dta", ["openWrangler.viewer", "default"]],
        ["*.sas7bdat", ["openWrangler.viewer", "default"]],
        ["*.csv", ["openWrangler.textDataViewer", "option"]],
        ["*.tsv", ["openWrangler.textDataViewer", "option"]],
        ["*.jsonl", ["openWrangler.textDataViewer", "option"]],
        ["*.ndjson", ["openWrangler.textDataViewer", "option"]]
      ])
    );
    expect(manifest.contributes?.customEditors?.map((editor) => editor.displayName)).toEqual([
      "Open Wrangler",
      "Open Wrangler"
    ]);
    const keybindings = manifest.contributes?.keybindings ?? [];
    const activeOpenWranglerSurface = `activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor}`;
    expect(keybindings).not.toHaveLength(0);
    for (const { when } of keybindings) {
      expect(when === activeOpenWranglerSurface || when?.startsWith(`(${activeOpenWranglerSurface}) && `)).toBe(true);
    }

    const paletteClauses = new Map(
      (manifest.contributes?.menus?.commandPalette ?? []).map((entry) => [entry.command, entry.when])
    );
    const unguardedTitleCounts = new Map<string, string[]>();
    for (const command of manifest.contributes?.commands ?? []) {
      if (!command.command || !command.title) continue;
      if (paletteClauses.has(command.command)) continue;
      const list = unguardedTitleCounts.get(command.title) ?? [];
      list.push(command.command);
      unguardedTitleCounts.set(command.title, list);
    }
    const duplicateUnguarded = [...unguardedTitleCounts.entries()].filter(([, ids]) => ids.length > 1);
    expect(duplicateUnguarded).toEqual([]);
  });

  it("offers .ndjson wherever JSONL files can launch without exposing pickle", () => {
    const patterns = manifest.contributes?.customEditors?.flatMap((editor) =>
      (editor.selector ?? []).map((selector) => selector.filenamePattern)
    );
    expect(patterns).toContain("*.jsonl");
    expect(patterns).toContain("*.ndjson");
    expect(patterns).not.toContain("*.pkl");
    expect(patterns).not.toContain("*.pickle");

    const fileTypes = manifest.contributes?.configuration?.properties?.["openWrangler.enabledFileTypes"];
    expect(fileTypes?.items?.enum).toContain("jsonl");
    expect(fileTypes?.items?.enum).not.toContain("ndjson");
    expect(fileTypes?.items?.enum).not.toContain("pkl");
    expect(fileTypes?.items?.enum).not.toContain("pickle");
    expect(fileTypes?.description).toMatch(/JSONL option includes both \.jsonl and \.ndjson/u);
  });

  it("offers trusted pickle conversion as a separate local-only action", () => {
    const picklePredicate = "resourceScheme == file && resourceExtname =~ /\\.(pkl|pickle)$/i";
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.convertTrustedPickle",
      title: "Convert Trusted Pickle to Parquet…",
      category: "Open Wrangler"
    });
    expect(manifest.contributes?.menus?.["explorer/context"]).toContainEqual({
      command: "openWrangler.convertTrustedPickle",
      when: `!explorerResourceIsFolder && ${picklePredicate}`,
      group: "navigation@51"
    });
    expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
      command: "openWrangler.convertTrustedPickle",
      when: picklePredicate,
      group: "navigation@51"
    });
    expect(
      manifest.contributes?.customEditors
        ?.flatMap((editor) => editor.selector ?? [])
        .map((selector) => selector.filenamePattern)
    ).not.toEqual(expect.arrayContaining(["*.pkl", "*.pickle"]));
  });
});

describe("notebook launch contributions", () => {
  const supportedNotebookContext = "notebookType == 'jupyter-notebook' && isWorkspaceTrusted";
  const editorTitleContext =
    "isWorkspaceTrusted && ((notebookType == 'jupyter-notebook' && " +
    "(config.notebook.globalToolbar != true || openWrangler.forceNotebookEditorTitleAction)) || " +
    "(activeEditor == workbench.editor.interactive && openWrangler.forceNotebookEditorTitleAction))";

  it("keeps the notebook action discoverable without Jupyter-private context keys", () => {
    expect(manifest.activationEvents).toEqual(
      expect.arrayContaining(["onNotebook:jupyter-notebook", "onNotebook:interactive"])
    );
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.openNotebookVariable",
      title: "Open in Open Wrangler",
      shortTitle: "Open in Open Wrangler",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    });
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.openNotebookCellResult",
      title: "Open Executed Dataframe Result in Open Wrangler",
      category: "Open Wrangler"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.openNotebookCellResult",
      when: "false"
    });
    expect(manifest.contributes?.menus?.["notebook/toolbar"]).toContainEqual({
      command: "openWrangler.openNotebookVariable",
      when:
        `${supportedNotebookContext} && config.notebook.globalToolbar == true && ` +
        "!openWrangler.forceNotebookEditorTitleAction",
      group: "navigation@50"
    });
    expect(manifest.contributes?.menus?.["editor/title"]).toContainEqual({
      command: "openWrangler.openNotebookVariable",
      when: editorTitleContext,
      group: "navigation@50"
    });
    expect(manifest.contributes?.menus?.["interactive/toolbar"]).toContainEqual({
      command: "openWrangler.openNotebookVariable",
      when: "isWorkspaceTrusted && !openWrangler.forceNotebookEditorTitleAction",
      group: "navigation@2"
    });
    for (const menu of ["notebook/toolbar", "interactive/toolbar", "editor/title"]) {
      const entries = manifest.contributes?.menus?.[menu]?.filter(
        (candidate) => candidate.command === "openWrangler.openNotebookVariable"
      );
      expect(entries).toHaveLength(1);
      const entry = entries?.[0];
      expect(entry?.when).not.toContain("jupyter.ispythonnotebook");
      expect(entry?.when).not.toContain("jupyter.kernel.isjupyter");
      expect(entry?.when).not.toContain("notebookKernel");
    }
  });

  it("runs the current Python cell before opening a live dataframe and offers an explicit refresh", () => {
    const pythonCellContext =
      "editorFocus && editorLangId == python && !notebookEditorFocused && isWorkspaceTrusted && resourceExtname =~ /\\.py$/i";
    expect(manifest.contributes?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "openWrangler.runPythonCellAndOpenVariable",
          title: "Open in Open Wrangler"
        }),
        expect.objectContaining({
          command: "openWrangler.refreshLiveDataframes",
          title: "Open Wrangler: Refresh Live Dataframes",
          icon: "$(refresh)"
        }),
        expect.objectContaining({
          command: "openWrangler.refreshNotebookVariables",
          title: "Open Wrangler: Refresh Notebook Dataframes",
          icon: "$(refresh)"
        })
      ])
    );
    for (const menu of ["editor/title", "editor/title/context"]) {
      expect(manifest.contributes?.menus?.[menu]).toContainEqual(
        expect.objectContaining({
          command: "openWrangler.runPythonCellAndOpenVariable",
          when: pythonCellContext
        })
      );
      expect(manifest.contributes?.menus?.[menu]).not.toContainEqual(
        expect.objectContaining({ command: "openWrangler.openPythonInteractiveVariable" })
      );
      const entry = manifest.contributes?.menus?.[menu]?.find(
        (candidate) => candidate.command === "openWrangler.runPythonCellAndOpenVariable"
      );
      expect(entry?.when).not.toContain("jupyter.hascodecells");
    }
    expect(manifest.contributes?.views?.openWrangler).toEqual([
      { id: "openWrangler.dataSources", name: "Data sources" },
      { id: "openWrangler.databaseExplorer", name: "Database explorer" },
      { id: "openWrangler.operations", name: "Operations" },
      { id: "openWrangler.summary", name: "Summary" },
      { id: "openWrangler.filters", name: "Filters / Sorts" },
      { id: "openWrangler.cleaningSteps", name: "Cleaning Steps" }
    ]);
    expect(manifest.contributes?.viewsWelcome?.map((entry) => entry.view)).toEqual([
      "openWrangler.dataSources",
      "openWrangler.databaseExplorer"
    ]);
    expect(manifest.contributes?.menus?.["view/title"]).toContainEqual({
      command: "openWrangler.refreshLiveDataframes",
      when: "view == openWrangler.dataSources",
      group: "navigation@1"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.refreshNotebookVariables",
      when: "false"
    });
    expect(manifest.contributes?.menus?.commandPalette).toContainEqual({
      command: "openWrangler.openCachedNotebookVariable",
      when: "false"
    });
  });

  it("selects exactly one notebook action surface for every supported toolbar state", () => {
    const evaluateWhen = (clause: string, context: Record<string, string | boolean | undefined>): boolean => {
      const tokens = clause.match(/&&|\|\||==|!=|[()!]|[A-Za-z0-9_.'-]+/gu) ?? [];
      let index = 0;
      const readAtom = (): string | boolean | undefined => {
        const token = tokens[index++];
        if (token === "true") return true;
        if (token === "false") return false;
        if (token && /^'.*'$/u.test(token)) return token.slice(1, -1);
        if (!token) return undefined;
        return Object.prototype.hasOwnProperty.call(context, token) ? context[token] : token;
      };
      const parsePrimary = (): boolean => {
        const token = tokens[index];
        if (token === "(") {
          index++;
          const value = parseOr();
          expect(tokens[index++]).toBe(")");
          return value;
        }
        if (token === "!") {
          index++;
          return !parsePrimary();
        }
        const left = readAtom();
        const op = tokens[index];
        if (op === "==" || op === "!=") {
          index++;
          const right = readAtom();
          return op === "==" ? left === right : left !== right;
        }
        return Boolean(left);
      };
      const parseAnd = (): boolean => {
        let value = parsePrimary();
        while (tokens[index] === "&&") {
          index++;
          value = parsePrimary() && value;
        }
        return value;
      };
      const parseOr = (): boolean => {
        let value = parseAnd();
        while (tokens[index] === "||") {
          index++;
          value = parseAnd() || value;
        }
        return value;
      };
      const result = parseOr();
      expect(index).toBe(tokens.length);
      return result;
    };

    const whenFor = (menu: "editor/title" | "notebook/toolbar" | "interactive/toolbar"): string => {
      const entry = manifest.contributes?.menus?.[menu]?.find(
        (candidate) => candidate.command === "openWrangler.openNotebookVariable"
      );
      expect(entry?.when).toBeTruthy();
      return entry!.when!;
    };

    const editorTitleWhen = whenFor("editor/title");
    const notebookToolbarWhen = whenFor("notebook/toolbar");
    const interactiveToolbarWhen = whenFor("interactive/toolbar");

    const surfacesFor = (notebookType: string, globalToolbar: boolean | undefined, forceEditorTitle: boolean) => {
      const context = {
        isWorkspaceTrusted: true,
        notebookType,
        activeEditor: notebookType === "interactive" ? "workbench.editor.interactive" : undefined,
        "config.notebook.globalToolbar": globalToolbar,
        "openWrangler.forceNotebookEditorTitleAction": forceEditorTitle
      };
      return {
        notebookToolbar: notebookType === "jupyter-notebook" && evaluateWhen(notebookToolbarWhen, context),
        interactiveToolbar: notebookType === "interactive" && evaluateWhen(interactiveToolbarWhen, context),
        editorTitle: evaluateWhen(editorTitleWhen, context)
      };
    };

    expect(surfacesFor("jupyter-notebook", true, false)).toEqual({
      notebookToolbar: true,
      interactiveToolbar: false,
      editorTitle: false
    });
    expect(surfacesFor("jupyter-notebook", false, false)).toEqual({
      notebookToolbar: false,
      interactiveToolbar: false,
      editorTitle: true
    });
    expect(surfacesFor("jupyter-notebook", undefined, false)).toEqual({
      notebookToolbar: false,
      interactiveToolbar: false,
      editorTitle: true
    });
    expect(surfacesFor("jupyter-notebook", true, true)).toEqual({
      notebookToolbar: false,
      interactiveToolbar: false,
      editorTitle: true
    });
    for (const globalToolbar of [true, false, undefined]) {
      expect(surfacesFor("interactive", globalToolbar, false)).toEqual({
        notebookToolbar: false,
        interactiveToolbar: true,
        editorTitle: false
      });
      expect(surfacesFor("interactive", globalToolbar, true)).toEqual({
        notebookToolbar: false,
        interactiveToolbar: false,
        editorTitle: true
      });
    }
    expect(surfacesFor("quarto-notebook", true, false)).toEqual({
      notebookToolbar: false,
      interactiveToolbar: false,
      editorTitle: false
    });
  });

  it("registers DuckDB native values with the Jupyter Variables view", () => {
    const viewer = manifest.contributes?.jupyterVariableViewers?.find(
      (candidate) => candidate.command === "openWrangler.launchDataViewer"
    );

    expect(viewer?.dataTypes).toEqual(
      expect.arrayContaining(["DuckDBPyRelation", "_duckdb.DuckDBPyRelation", "duckdb.duckdb.DuckDBPyRelation"])
    );
  });
});

describe("grid block configuration", () => {
  it("bounds both fetch dimensions to integers", () => {
    expect(manifest.contributes?.configuration?.properties?.["openWrangler.fetchBlockSize"]).toEqual(
      expect.objectContaining({
        type: "integer",
        default: 200,
        minimum: 25,
        maximum: 2_000
      })
    );
    expect(manifest.contributes?.configuration?.properties?.["openWrangler.fetchColumnBlockSize"]).toEqual(
      expect.objectContaining({
        type: "integer",
        default: 16,
        minimum: 1,
        maximum: 256
      })
    );
  });
});

describe("runtime deadline configuration", () => {
  it("keeps cold session initialization separate from steady-state recovery", () => {
    expect(manifest.contributes?.configuration?.properties?.["openWrangler.sessionOpenTimeoutMs"]).toEqual(
      expect.objectContaining({
        type: "number",
        default: 60_000,
        minimum: 1_000,
        maximum: 600_000
      })
    );
    expect(manifest.contributes?.configuration?.properties?.["openWrangler.requestTimeoutMs"]).toEqual(
      expect.objectContaining({
        type: "number",
        default: 30_000,
        minimum: 1_000,
        maximum: 600_000
      })
    );
  });
});

describe("runtime dependency recovery contributions", () => {
  it("contributes the explicit dependency revalidation command", () => {
    expect(manifest.contributes?.commands).toContainEqual({
      command: "openWrangler.revalidateRuntimeDependencies",
      title: "Open Wrangler: Revalidate Runtime Dependencies"
    });
  });
});

describe("notebook renderer contribution", () => {
  const mimeType = "application/vnd.openwrangler.viewer.v2+json";
  const mimeRenderer = {
    id: "openWrangler.renderer",
    displayName: "Open Wrangler Renderer",
    entrypoint: "./media/notebookRenderer.js",
    requiresMessaging: "optional",
    mimeTypes: [mimeType]
  };
  const htmlExtension = {
    id: "openWrangler.inlineHtmlUpgrade",
    displayName: "Open Wrangler Inline HTML Upgrade",
    entrypoint: {
      extends: "vscode.builtin-renderer",
      path: "./media/notebookRenderer.js"
    },
    requiresMessaging: "always"
  };

  it("keeps static output portable while always activating desktop messaging", () => {
    expect(manifest.activationEvents).toContain("onRenderer:openWrangler.renderer");
    expect(manifest.contributes?.notebookRenderer).toContainEqual(mimeRenderer);
    expect(manifest.contributes?.configuration?.properties).not.toHaveProperty("openWrangler.renderer.enabled");
  });

  it("extends the built-in HTML renderer without replacing ordinary HTML ownership", () => {
    expect(manifest.activationEvents).toContain("onRenderer:openWrangler.inlineHtmlUpgrade");
    expect(manifest.contributes?.notebookRenderer).toContainEqual(htmlExtension);
  });

  it("binds the generated reference to one exact MIME renderer and one exact HTML extension", () => {
    expect(notebookMimeTypeRows(manifest.contributes?.notebookRenderer)).toEqual([`- \`${mimeType}\``]);
  });

  it("rejects stale reference bytes through canonical and aliased executable entrypoints", () => {
    const fixtureRoot = createStaleReferenceFixture();
    const aliasRoot = mkdtempSync(join(tmpdir(), "ow-reference-alias-"));
    try {
      const scriptsAlias = join(aliasRoot, "scripts");
      symlinkSync(join(fixtureRoot, "scripts"), scriptsAlias, process.platform === "win32" ? "junction" : "dir");
      expectReferenceCheckToRejectStale(join(fixtureRoot, "scripts", "generate-reference.mjs"), fixtureRoot);
      const generatorAlias = join(scriptsAlias, "generate-reference.mjs");
      expectReferenceCheckToRejectStale(generatorAlias, fixtureRoot);
    } finally {
      rmSync(aliasRoot, { recursive: true, force: true });
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "rejects stale reference bytes after a proc-self-cwd entrypoint is rebound before evaluation",
    () => {
      const fixtureRoot = createStaleReferenceFixture();
      const replacementRoot = mkdtempSync(join(tmpdir(), "ow-reference-replacement-"));
      try {
        mkdirSync(join(replacementRoot, "scripts"));
        copyFileSync(
          join(fixtureRoot, "scripts", "generate-reference.mjs"),
          join(replacementRoot, "scripts", "generate-reference.mjs")
        );
        const preload = `data:text/javascript,process.chdir(${JSON.stringify(replacementRoot)})`;
        expectReferenceCheckToRejectStale("/proc/self/cwd/scripts/generate-reference.mjs", fixtureRoot, [
          "--import",
          preload
        ]);
      } finally {
        rmSync(replacementRoot, { recursive: true, force: true });
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [
      "the direct renderer identity using the extension shape",
      [
        {
          id: mimeRenderer.id,
          displayName: mimeRenderer.displayName,
          entrypoint: htmlExtension.entrypoint,
          requiresMessaging: mimeRenderer.requiresMessaging
        },
        htmlExtension
      ]
    ],
    ["a direct renderer using the extension identity", [{ ...mimeRenderer, id: htmlExtension.id }, htmlExtension]],
    ["an extension using the direct renderer identity", [mimeRenderer, { ...htmlExtension, id: mimeRenderer.id }]],
    ["a changed direct display name", [{ ...mimeRenderer, displayName: "Open Wrangler" }, htmlExtension]],
    ["a changed extension display name", [mimeRenderer, { ...htmlExtension, displayName: "Open Wrangler HTML" }]],
    ["a changed direct messaging mode", [{ ...mimeRenderer, requiresMessaging: "always" }, htmlExtension]],
    ["a changed extension messaging mode", [mimeRenderer, { ...htmlExtension, requiresMessaging: "optional" }]],
    ["an empty direct entrypoint", [{ ...mimeRenderer, entrypoint: "" }, htmlExtension]],
    [
      "a changed extension entrypoint",
      [mimeRenderer, { ...htmlExtension, entrypoint: { ...htmlExtension.entrypoint, path: "" } }]
    ],
    ["an omitted MIME type", [{ ...mimeRenderer, mimeTypes: [] }, htmlExtension]],
    ["a duplicated MIME type", [{ ...mimeRenderer, mimeTypes: [mimeType, mimeType] }, htmlExtension]],
    ["a MIME claim on the HTML extension", [mimeRenderer, { ...htmlExtension, mimeTypes: [mimeType] }]],
    ["a text/html MIME claim on the HTML extension", [mimeRenderer, { ...htmlExtension, mimeTypes: ["text/html"] }]],
    [
      "a changed built-in renderer extension target",
      [
        mimeRenderer,
        {
          ...htmlExtension,
          entrypoint: { ...htmlExtension.entrypoint, extends: "openWrangler.renderer" }
        }
      ]
    ],
    ["a duplicate direct renderer", [mimeRenderer, mimeRenderer]],
    ["a duplicate HTML extension", [htmlExtension, htmlExtension]],
    ["a missing direct renderer", [htmlExtension]],
    ["a missing HTML extension", [mimeRenderer]],
    ["an unexpected extra contribution", [mimeRenderer, htmlExtension, { ...mimeRenderer, id: "other" }]],
    ["an unexpected direct property", [{ ...mimeRenderer, unexpected: true }, htmlExtension]],
    ["an unexpected extension property", [mimeRenderer, { ...htmlExtension, unexpected: true }]]
  ])("rejects %s", (_name, renderers) => {
    expect(() => notebookMimeTypeRows(renderers)).toThrow(
      "Notebook renderer contributions must contain exactly the canonical MIME-v2 renderer and built-in HTML extension."
    );
  });
});

function createStaleReferenceFixture(): string {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ow-reference-stale-"));
  mkdirSync(join(fixtureRoot, "scripts"));
  mkdirSync(join(fixtureRoot, "protocol"));
  mkdirSync(join(fixtureRoot, "docs"));
  for (const path of [
    "scripts/generate-reference.mjs",
    "scripts/generate-reference-core.mjs",
    "scripts/operation-catalog.mjs",
    "package.json",
    "protocol/openwrangler.v5.schema.json"
  ]) {
    copyFileSync(resolve(process.cwd(), path), join(fixtureRoot, path));
  }
  symlinkSync(
    resolve(process.cwd(), "node_modules"),
    join(fixtureRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir"
  );
  writeFileSync(join(fixtureRoot, "docs", "reference.md"), "stale reference\n", "utf8");
  return fixtureRoot;
}

function expectReferenceCheckToRejectStale(entrypoint: string, cwd: string, nodeArguments: string[] = []): void {
  let diagnostic = "";
  try {
    execFileSync(process.execPath, [...nodeArguments, entrypoint, "--check"], { cwd, stdio: "pipe" });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const stderr = "stderr" in error && Buffer.isBuffer(error.stderr) ? error.stderr.toString("utf8") : "";
    diagnostic = `${error.message}\n${stderr}`;
  }
  expect(diagnostic).toContain("Generated interface reference is stale. Run npm run generate:reference.");
}
