import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error The reference generator core intentionally has no TypeScript declaration file.
import { notebookMimeTypeRows } from "../../scripts/generate-reference-core.mjs";

interface CommandContribution {
  command?: string;
  title?: string;
  shortTitle?: string;
  category?: string;
  icon?: string | { light?: string; dark?: string };
}

interface MenuContribution {
  command?: string;
  when?: string;
  group?: string;
}

interface PackageManifest {
  activationEvents?: string[];
  contributes?: {
    configuration?: {
      properties?: Record<string, { items?: { enum?: string[] }; description?: string }>;
    };
    commands?: CommandContribution[];
    jupyterVariableViewers?: Array<{ command?: string; dataTypes?: string[] }>;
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
  };
}

const activeOpenWranglerEditor = "activeCustomEditorId =~ /^openWrangler\\.(viewer|textDataViewer)$/";
const manifest = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as PackageManifest;

function menuEntries(menu: string): MenuContribution[] {
  return manifest.contributes?.menus?.[menu] ?? [];
}

function menuEntry(menu: string, command: string): MenuContribution | undefined {
  return menuEntries(menu).find((entry) => entry.command === command);
}

describe("command palette and context gating", () => {
  it("keeps command palette free of duplicate unguarded titles and hides internal commands", () => {
    const paletteClauses = new Map(menuEntries("commandPalette").map((entry) => [entry.command, entry.when]));
    const unguardedTitleCounts = new Map<string, string[]>();
    for (const command of manifest.contributes?.commands ?? []) {
      if (!command.command || !command.title || paletteClauses.has(command.command)) continue;
      const ids = unguardedTitleCounts.get(command.title) ?? [];
      ids.push(command.command);
      unguardedTitleCounts.set(command.title, ids);
    }
    expect([...unguardedTitleCounts.entries()].filter(([, ids]) => ids.length > 1)).toEqual([]);

    for (const internalCommand of [
      "openWrangler.launchDataViewer",
      "openWrangler.openNotebookCellResult",
      "openWrangler.openCachedNotebookVariable",
      "openWrangler.refreshNotebookVariables",
      "openWrangler.openCachedRInteractiveVariable"
    ]) {
      expect(paletteClauses.get(internalCommand)).toBe("false");
    }
  });

  it("standardizes every command on the Open Wrangler category and gates session-only commands", () => {
    for (const command of manifest.contributes?.commands ?? []) {
      expect(command.category, command.command).toBe("Open Wrangler");
      expect(command.title?.startsWith("Open Wrangler:"), command.command).toBe(false);
    }

    const paletteClauses = new Map(menuEntries("commandPalette").map((entry) => [entry.command, entry.when]));
    for (const sessionCommand of [
      "openWrangler.startOperation",
      "openWrangler.selectStep",
      "openWrangler.goToRow",
      "openWrangler.find",
      "openWrangler.replace",
      "openWrangler.openViewSort",
      "openWrangler.promoteViewFilters",
      "openWrangler.promoteViewSort",
      "openWrangler.showCodePreview",
      "openWrangler.copyCode",
      "openWrangler.exportCode",
      "openWrangler.exportRecipeFile",
      "openWrangler.exportReport",
      "openWrangler.exportData",
      "openWrangler.openSourceFile",
      "openWrangler.openFileWithPlan",
      "openWrangler.saveRecipe",
      "openWrangler.applyRecipe"
    ]) {
      expect(paletteClauses.get(sessionCommand), sessionCommand).toContain("openWrangler.hasActiveSession");
    }
  });

  it("hides step edit and delete actions while plan changes are unavailable", () => {
    for (const command of [
      "openWrangler.editLatestStep",
      "openWrangler.editSelectedStep",
      "openWrangler.deleteSelectedStep"
    ]) {
      const entry = menuEntry("view/item/context", command);
      expect(entry?.when).toContain("openWrangler.canChangePlan");
    }
  });

  it("keeps sort-priority actions in both inline controls and the row context menu", () => {
    const sortMenus = menuEntries("view/item/context");
    for (const [command, inlineGroup, menuGroup] of [
      ["openWrangler.moveViewSortUp", "inline@10", "navigation@10"],
      ["openWrangler.moveViewSortDown", "inline@11", "navigation@11"],
      ["openWrangler.removeViewSort", "inline@12", "navigation@12"]
    ] as const) {
      const matching = sortMenus.filter((entry) => entry.command === command);
      expect(matching.map((entry) => entry.group)).toEqual(expect.arrayContaining([inlineGroup, menuGroup]));
      expect(matching.every((entry) => entry.when?.includes("view == openWrangler.filters"))).toBe(true);
    }
  });

  it("scopes all keybindings to active Open Wrangler surfaces", () => {
    const keybindings = manifest.contributes?.keybindings ?? [];
    const activeSurface = `activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor}`;
    expect(keybindings.length).toBeGreaterThan(0);
    for (const { when } of keybindings) {
      expect(when === activeSurface || when?.startsWith(`(${activeSurface}) && `)).toBe(true);
    }
  });
});

describe("file and R launch contracts", () => {
  it("keeps the supported extension predicate case-insensitive and closed to unrelated or pickle files", () => {
    const openMenuWhen = menuEntry("explorer/context", "openWrangler.openFile")?.when;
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
    for (const rejected of ["notes.txt", "data.csv.backup", "untrusted.pkl", "untrusted.pickle"]) {
      expect(match.test(rejected)).toBe(false);
    }
  });

  it("opens binary data formats by default and text formats as an option without exposing pickle", () => {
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
        ["*.RDS", ["openWrangler.viewer", "default"]],
        ["*.rda", ["openWrangler.viewer", "default"]],
        ["*.RDA", ["openWrangler.viewer", "default"]],
        ["*.rdata", ["openWrangler.viewer", "default"]],
        ["*.RData", ["openWrangler.viewer", "default"]],
        ["*.sav", ["openWrangler.viewer", "default"]],
        ["*.dta", ["openWrangler.viewer", "default"]],
        ["*.sas7bdat", ["openWrangler.viewer", "default"]],
        ["*.csv", ["openWrangler.textDataViewer", "option"]],
        ["*.tsv", ["openWrangler.textDataViewer", "option"]],
        ["*.jsonl", ["openWrangler.textDataViewer", "option"]],
        ["*.ndjson", ["openWrangler.textDataViewer", "option"]],
        ["*.json", ["openWrangler.textDataViewer", "option"]],
        ["*.csv.gz", ["openWrangler.textDataViewer", "option"]],
        ["*.tsv.gz", ["openWrangler.textDataViewer", "option"]],
        ["*.jsonl.gz", ["openWrangler.textDataViewer", "option"]],
        ["*.ndjson.gz", ["openWrangler.textDataViewer", "option"]],
        ["*.csv.zst", ["openWrangler.textDataViewer", "option"]],
        ["*.tsv.zst", ["openWrangler.textDataViewer", "option"]],
        ["*.jsonl.zst", ["openWrangler.textDataViewer", "option"]],
        ["*.ndjson.zst", ["openWrangler.textDataViewer", "option"]]
      ])
    );

    // Plain *.json must never be registered as a default customEditor or spam editor/title.
    expect(editors.get("*.json")).toEqual(["openWrangler.textDataViewer", "option"]);
    expect(menuEntry("editor/title", "openWrangler.openFile")?.when).not.toContain("\\.json");
    expect(menuEntry("explorer/context", "openWrangler.openFile")?.when).toContain("\\.owplan\\.json");

    const fileTypes = manifest.contributes?.configuration?.properties?.["openWrangler.enabledFileTypes"];
    expect(fileTypes?.items?.enum).toContain("jsonl");
    expect(fileTypes?.items?.enum).toContain("json");
    expect(fileTypes?.items?.enum).not.toEqual(expect.arrayContaining(["ndjson", "pkl", "pickle"]));
    expect(fileTypes?.description).toMatch(/\.jsonl includes \.ndjson/u);
  });

  it("keeps trusted pickle conversion local-only and excluded from custom editors", () => {
    for (const menu of ["explorer/context", "editor/title/context"]) {
      const entry = menuEntry(menu, "openWrangler.convertTrustedPickle");
      expect(entry?.when).toContain("resourceScheme == file");
      expect(entry?.when).toMatch(/\\\.\(pkl\|pickle\)\$/u);
    }
    const patterns = manifest.contributes?.customEditors?.flatMap((editor) =>
      (editor.selector ?? []).map((selector) => selector.filenamePattern)
    );
    expect(patterns).not.toContain("*.pkl");
    expect(patterns).not.toContain("*.pickle");
  });

  it("gates R source actions on Workspace Trust, matches all R/Rmd/Qmd casings, and avoids private tree nodes", () => {
    const rTitleWhen = menuEntry("editor/title", "openWrangler.openRDataframe")?.when;
    expect(rTitleWhen).toContain("isWorkspaceTrusted");
    expect(rTitleWhen).not.toMatch(/isLinux|isMac|editorLangId|resourceLangId|openWrangler\.activeRTerminal/u);

    const matched = rTitleWhen?.match(/resourceExtname =~ \/((?:\\\/|[^/])+)\/([a-z]*)/u);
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

    const allMenuEntries = Object.values(manifest.contributes?.menus ?? {}).flat();
    expect(allMenuEntries.some((entry) => entry.when?.includes("view == workspaceViewer"))).toBe(false);
    expect(menuEntry("editor/title", "openWrangler.openRInteractiveVariable")).toBeUndefined();
    expect(menuEntry("editor/title/context", "openWrangler.openRInteractiveVariable")?.when).toContain(
      "isWorkspaceTrusted && rSessionActive"
    );
  });
});

describe("notebook launch contracts", () => {
  it("keeps notebook and Python cell actions gated on Workspace Trust without Jupyter-private context keys", () => {
    expect(manifest.activationEvents).toEqual(
      expect.arrayContaining(["onNotebook:jupyter-notebook", "onNotebook:interactive"])
    );
    for (const menu of ["notebook/toolbar", "interactive/toolbar", "editor/title"]) {
      const entries = menuEntries(menu).filter(
        (candidate) => candidate.command === "openWrangler.openNotebookVariable"
      );
      expect(entries).toHaveLength(1);
      const when = entries[0]?.when ?? "";
      expect(when).toContain("isWorkspaceTrusted");
      expect(when).not.toMatch(/jupyter\.ispythonnotebook|jupyter\.kernel\.isjupyter|notebookKernel/u);
    }
    for (const menu of ["editor/title", "editor/title/context"]) {
      const entry = menuEntry(menu, "openWrangler.runPythonCellAndOpenVariable");
      expect(entry?.when).toContain("isWorkspaceTrusted");
      expect(entry?.when).not.toContain("jupyter.hascodecells");
    }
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
      const entry = menuEntry(menu, "openWrangler.openNotebookVariable");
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
    entrypoint: { extends: "vscode.builtin-renderer", path: "./media/notebookRenderer.js" },
    requiresMessaging: "always"
  };

  it("registers the canonical MIME renderer and built-in HTML extension", () => {
    expect(manifest.activationEvents).toEqual(
      expect.arrayContaining(["onRenderer:openWrangler.renderer", "onRenderer:openWrangler.inlineHtmlUpgrade"])
    );
    expect(manifest.contributes?.notebookRenderer).toEqual([mimeRenderer, htmlExtension]);
    expect(manifest.contributes?.configuration?.properties).not.toHaveProperty("openWrangler.renderer.enabled");
    expect(notebookMimeTypeRows(manifest.contributes?.notebookRenderer)).toEqual([`- \`${mimeType}\``]);
  });

  it.each([
    ["missing HTML extension", [mimeRenderer]],
    ["duplicate renderer", [mimeRenderer, mimeRenderer]],
    ["MIME claim on HTML extension", [mimeRenderer, { ...htmlExtension, mimeTypes: ["text/html"] }]],
    [
      "wrong extension target",
      [mimeRenderer, { ...htmlExtension, entrypoint: { ...htmlExtension.entrypoint, extends: "other" } }]
    ],
    ["unexpected extra property", [{ ...mimeRenderer, extra: true }, htmlExtension]]
  ])("rejects malformed renderer contributions (%s)", (_label, renderers) => {
    expect(() => notebookMimeTypeRows(renderers)).toThrow(
      "Notebook renderer contributions must contain exactly the canonical MIME-v2 renderer and built-in HTML extension."
    );
  });
});
