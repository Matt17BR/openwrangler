import { expect, it, vi } from "vitest";
import { CODE_PREVIEW_MAX_UTF8_BYTES } from "../shared/codePreviewLimits";
import {
  appliedStep,
  command,
  nativeMocks,
  noDraftSnapshot,
  register,
  resetNativeViewMocks,
  rNotebookSnapshot
} from "./nativeViews.testFixtures";
import { PYTHON_CODE_PREVIEW_URI, R_CODE_PREVIEW_URI } from "../extension/nativeViewsCodePreview";
import * as safeFileExport from "../extension/files/safeFileExport";

it("canonicalizes CRLF and bare-CR code, fires document updates, and exports canonical code", async () => {
  resetNativeViewMocks();
  const exportFileSafely = vi.spyOn(safeFileExport, "exportFileSafely").mockResolvedValue(undefined);
  try {
    const initial = noDraftSnapshot();
    initial.code = "def clean_data(df):\r\n    return df\r\n";
    const registered = register(initial);
    const provider = nativeMocks.textDocumentContentProviders.get("openwrangler-code");
    if (!provider) throw new Error("Expected the Code Preview document provider to be registered.");

    const changedUris: string[] = [];
    const listener = provider.onDidChange?.((uri: { toString(): string }) => changedUris.push(uri.toString()));

    expect(provider.provideTextDocumentContent(PYTHON_CODE_PREVIEW_URI)).toBe("def clean_data(df):\n    return df\n");
    await expect(command("openWrangler.copyCode")()).resolves.toBe("def clean_data(df):\n    return df\n");

    const updated = { ...initial, code: "def clean_data(df):\r    return df.drop_nulls()\r" };
    registered.setActiveSession(updated);
    expect(changedUris).toContain(PYTHON_CODE_PREVIEW_URI.toString());
    expect(provider.provideTextDocumentContent(PYTHON_CODE_PREVIEW_URI)).toBe(
      "def clean_data(df):\n    return df.drop_nulls()\n"
    );

    const destination = { scheme: "file", fsPath: "/tmp/cleaned.py", toString: () => "file:///tmp/cleaned.py" };
    nativeMocks.showSaveDialog.mockResolvedValueOnce(destination);
    await expect(command("openWrangler.exportCode")()).resolves.toBe(true);
    expect(exportFileSafely).toHaveBeenCalledWith(
      expect.objectContaining({
        destination,
        contents: Buffer.from("def clean_data(df):\n    return df.drop_nulls()\n", "utf8")
      })
    );
    listener?.dispose();
  } finally {
    exportFileSafely.mockRestore();
  }
});

it("opens Python and R preview tabs beside the workbench with native file extensions", async () => {
  resetNativeViewMocks();
  const pythonSnapshot = noDraftSnapshot();
  pythonSnapshot.metadata.steps.push(appliedStep);
  const registered = register(pythonSnapshot);

  await command("openWrangler.showCodePreview")({ preserveFocus: true });
  expect(nativeMocks.openTextDocument).toHaveBeenLastCalledWith(PYTHON_CODE_PREVIEW_URI);
  expect(nativeMocks.showTextDocument).toHaveBeenLastCalledWith(
    expect.objectContaining({ uri: PYTHON_CODE_PREVIEW_URI }),
    expect.objectContaining({ preserveFocus: true, preview: true })
  );

  const rSnapshot = rNotebookSnapshot();
  rSnapshot.code = "clean_data <- function(df) df\n";
  registered.setActiveSession(rSnapshot);
  await command("openWrangler.showCodePreview")({ preserveFocus: false });
  expect(nativeMocks.openTextDocument).toHaveBeenLastCalledWith(R_CODE_PREVIEW_URI);
  expect(nativeMocks.showTextDocument).toHaveBeenLastCalledWith(
    expect.objectContaining({ uri: R_CODE_PREVIEW_URI }),
    expect.objectContaining({ preserveFocus: false, preview: true })
  );
});

it("refuses invalid Unicode and oversized generated code safely", async () => {
  resetNativeViewMocks();
  const initial = noDraftSnapshot();
  const registered = register(initial);
  const provider = nativeMocks.textDocumentContentProviders.get("openwrangler-code");
  if (!provider) throw new Error("Expected the Code Preview document provider to be registered.");

  registered.setActiveSession({ ...initial, code: "\ud800" });
  expect(provider.provideTextDocumentContent(PYTHON_CODE_PREVIEW_URI)).toContain("unavailable");
  await expect(command("openWrangler.copyCode")()).resolves.toBe(false);

  registered.setActiveSession({ ...initial, code: "x".repeat(CODE_PREVIEW_MAX_UTF8_BYTES + 1) });
  expect(provider.provideTextDocumentContent(PYTHON_CODE_PREVIEW_URI)).toContain("4 MiB");
  await expect(command("openWrangler.copyCode")()).resolves.toBe(false);
});
