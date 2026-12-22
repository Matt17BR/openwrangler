import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activate, deactivate, isCursorAppName } from "../extension/activate";

function createContext(): vscode.ExtensionContext {
  const workspaceStateStore = new Map<string, unknown>();
  return {
    subscriptions: [],
    extensionUri: vscode.Uri.file("/tmp/openwrangler-test"),
    extensionPath: "/tmp/openwrangler-test",
    globalStorageUri: vscode.Uri.file("/tmp/openwrangler-test-storage"),
    extension: { packageJSON: { version: "2.8.0" } },
    workspaceState: {
      get: <T>(key: string, fallback?: T) =>
        workspaceStateStore.has(key) ? (workspaceStateStore.get(key) as T) : fallback,
      update: vi.fn(async (key: string, value: unknown) => {
        workspaceStateStore.set(key, value);
      }),
      keys: () => [...workspaceStateStore.keys()]
    }
  } as unknown as vscode.ExtensionContext;
}

describe("extension activation boundary", () => {
  const originalTestEnv = process.env.OPEN_WRANGLER_EXTENSION_TESTS;

  beforeEach(async () => {
    delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    await deactivate();
    (vscode.env as { appName: string }).appName = "Visual Studio Code";
  });

  afterEach(async () => {
    if (originalTestEnv === undefined) delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    else process.env.OPEN_WRANGLER_EXTENSION_TESTS = originalTestEnv;
    await deactivate();
    vi.restoreAllMocks();
  });

  it("publishes the Cursor editor-title context and registers extension owners", async () => {
    (vscode.env as { appName: string }).appName = "Cursor Nightly";
    const executeCommand = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const context = createContext();

    const api = await activate(context);

    expect(api).toBeUndefined();
    expect(executeCommand).toHaveBeenCalledWith("setContext", "openWrangler.forceNotebookEditorTitleAction", true);
    expect(context.subscriptions.length).toBeGreaterThan(0);
  });

  it("exposes getTestingApi only when OPEN_WRANGLER_EXTENSION_TESTS=1", async () => {
    process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";
    vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);

    const api = await activate(createContext());
    expect(api).toBeDefined();
    const testing = await api!.getTestingApi();
    expect(typeof testing.request).toBe("function");
    expect(typeof testing.activeSession).toBe("function");
    expect(testing.runtimeRunning()).toBe(false);
  });

  it("cleans up initialized owners when setContext fails during activation", async () => {
    const failure = new Error("setContext unavailable");
    const spy = vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (_command, key) => {
      if (key === "openWrangler.forceNotebookEditorTitleAction") {
        spy.mockResolvedValue(undefined);
        throw failure;
      }
      return undefined;
    });

    await expect(activate(createContext())).rejects.toBe(failure);
    await expect(activate(createContext())).resolves.toBeUndefined();
  });

  it("rejects concurrent activation while an activation is in flight", async () => {
    let releaseContext!: () => void;
    vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (_command, key) => {
      if (key === "openWrangler.forceNotebookEditorTitleAction") {
        await new Promise<void>((resolve) => (releaseContext = resolve));
      }
      return undefined;
    });

    const first = activate(createContext());
    await expect(activate(createContext())).rejects.toThrow("already active or activating");

    releaseContext();
    await first;
  });

  it("cancels activation if deactivate is called before setContext resolves", async () => {
    let releaseContext!: () => void;
    vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (_command, key) => {
      if (key === "openWrangler.forceNotebookEditorTitleAction") {
        await new Promise<void>((resolve) => (releaseContext = resolve));
      }
      return undefined;
    });

    const activation = activate(createContext());
    const shutdown = deactivate();
    releaseContext();

    await expect(activation).rejects.toThrow("activation was cancelled");
    await shutdown;
  });

  it("deactivates cleanly and idempotently", async () => {
    vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    await activate(createContext());

    await deactivate();
    await deactivate();
  });

  it.each([
    ["Cursor", true],
    ["Cursor Nightly", true],
    [" cursor insiders ", true],
    ["Visual Studio Code", false],
    ["VSCodium", false],
    ["", false]
  ])("classifies the editor host name %j without broad fork guessing", (appName, expected) => {
    expect(isCursorAppName(appName)).toBe(expected);
  });
});
