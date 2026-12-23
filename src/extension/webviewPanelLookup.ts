import * as vscode from "vscode";
import type { LookupFile, OpenWranglerResponse, SessionSource } from "../shared/protocol";
import {
  isLookupFilePath,
  LOOKUP_FILE_EXTENSIONS,
  lookupFileFormat,
  MAX_LOOKUP_FAILURE_MESSAGE_CHARACTERS,
  type LookupFileState
} from "../shared/lookupColumns";
import type { OpenWranglerBridge } from "./dataBridge";
import { fileSourceUri } from "./webviewPanelHelpers";

export interface LookupFilePanelHost {
  readonly bridge: OpenWranglerBridge;
  readonly source: () => SessionSource;
  readonly session: () => { readonly sessionId: string; readonly revision: number } | undefined;
  readonly isDisposed: () => boolean;
  readonly postRendererMessage: (message: unknown) => Promise<boolean>;
}

export async function describeLookupFile(
  host: LookupFilePanelHost,
  requestId: string,
  requested: LookupFile | undefined
): Promise<void> {
  const reply = (state: LookupFileState) => host.postRendererMessage({ kind: "lookupFileState", requestId, ...state });
  const fail = (message: string) =>
    reply({
      status: "failed",
      message: Array.from(message).slice(0, MAX_LOOKUP_FAILURE_MESSAGE_CHARACTERS).join("")
    });
  if (!vscode.workspace.isTrusted) {
    await fail("Trust this workspace before looking up columns from another file.");
    return;
  }
  let file = requested;
  if (!file) {
    const sourceUri = fileSourceUri(host.source());
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: "Choose a Lookup File",
      openLabel: "Use Lookup File",
      filters: {
        "Lookup files": Object.values(LOOKUP_FILE_EXTENSIONS).flatMap((extensions) =>
          extensions.map((extension) => extension.slice(1))
        )
      },
      ...(sourceUri ? { defaultUri: vscode.Uri.joinPath(sourceUri, "..") } : {})
    });
    if (host.isDisposed()) return;
    const uri = picked?.[0];
    if (!uri) {
      await reply({ status: "cancelled" });
      return;
    }
    const format = lookupFileFormat(uri.fsPath);
    if ((uri.scheme !== "file" && uri.scheme !== "vscode-remote") || !format || !isLookupFilePath(uri.fsPath, format)) {
      await fail("Choose a saved CSV, TSV, Parquet or JSON Lines file.");
      return;
    }
    file = { path: uri.fsPath, format };
  }
  const session = host.session();
  if (!session) {
    await fail("Wait for the data to open before choosing a lookup file.");
    return;
  }
  let response: OpenWranglerResponse;
  try {
    response = await host.bridge.request({
      kind: "describeLookupFile",
      sessionId: session.sessionId,
      revision: session.revision,
      file
    });
  } catch (error) {
    if (!host.isDisposed()) await fail(error instanceof Error ? error.message : String(error));
    return;
  }
  if (host.isDisposed()) return;
  if (response.kind === "lookupFileDescribed") {
    await reply({ status: "described", file, columns: response.columns, rowCount: response.rowCount });
  } else {
    await fail(
      response.kind === "error" ? response.message : "Open Wrangler stopped reading the lookup file before it finished."
    );
  }
}
