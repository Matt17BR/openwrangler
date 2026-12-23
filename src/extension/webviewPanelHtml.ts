import * as path from "path";
import * as vscode from "vscode";
import type { DataBackend, SessionSource } from "../shared/protocol";
import { readWebviewBootstrapSettings } from "./configuration";
import { createSecureNonce } from "./secureNonce";
import { canChangeImportOptions, fetchGridBlockSize, serializeBootstrapAttributes } from "./webviewPanelHelpers";

export interface OpenWranglerWebviewHtmlOptions {
  readonly extensionPath: string;
  readonly backend: DataBackend | undefined;
  readonly source: SessionSource;
  readonly webview: Pick<vscode.Webview, "cspSource">;
  readonly asWebviewUri: (uri: vscode.Uri) => vscode.Uri;
}

export function renderOpenWranglerWebviewHtml({
  extensionPath,
  backend,
  source,
  webview,
  asWebviewUri
}: OpenWranglerWebviewHtmlOptions): string {
  const scriptUri = asWebviewUri(vscode.Uri.file(path.join(extensionPath, "media", "webview.js")));
  const styleUri = asWebviewUri(vscode.Uri.file(path.join(extensionPath, "media", "webview.css")));
  const nonce = createSecureNonce();
  const bootstrapSettings = readWebviewBootstrapSettings();
  const { pageSize: fetchBlockSize, columnLimit: columnBlockSize } = fetchGridBlockSize(backend, bootstrapSettings);
  const bootstrapAttributes = serializeBootstrapAttributes({
    ...bootstrapSettings,
    fetchBlockSize,
    fetchColumnBlockSize: columnBlockSize,
    canChangeImportOptions: canChangeImportOptions(source)
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src ${webview.cspSource} 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>Open Wrangler</title>
</head>
<body ${bootstrapAttributes}>
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
