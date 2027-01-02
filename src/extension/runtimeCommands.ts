import * as vscode from "vscode";
import { registerAtomically } from "./extensionHelpers";
import { PythonBridge } from "./pythonBridge";
import { getSetting, updateSetting } from "./configuration";
import { collectSanitizedDiagnostics } from "./diagnosticsReport";
import type { SessionCoordinator } from "./sessionCoordinator";

export function registerRuntimeCommands(
  context: vscode.ExtensionContext,
  bridge: PythonBridge,
  coordinator?: Pick<SessionCoordinator, "activeSession" | "diagnostics">
): void {
  registerAtomically(context.subscriptions, () => {
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.changeRuntime", async (providedPath?: unknown) => {
        const current = getSetting<string>("pythonPath", "");
        const selected =
          typeof providedPath === "string"
            ? providedPath
            : await vscode.window.showInputBox({
                title: "Change Open Wrangler Python Runtime",
                prompt:
                  "Enter a Python 3.10 or newer executable path for this workspace. Leave empty to remove the workspace override.",
                value: current,
                placeHolder: "/path/to/python"
              });
        if (selected === undefined) return;
        await updateSetting("pythonPath", selected.trim() || undefined, vscode.ConfigurationTarget.Workspace);
        bridge.clearRuntimeSelection();
        void vscode.window.showInformationMessage("The workspace Python runtime override was updated.");
        return selected.trim();
      })
    );
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.clearRuntime", async () => {
        await updateSetting("pythonPath", undefined, vscode.ConfigurationTarget.Workspace);
        bridge.clearRuntimeSelection();
        void vscode.window.showInformationMessage(
          "The workspace Python runtime override was removed. Other openWrangler.pythonPath settings still apply."
        );
        return true;
      })
    );
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.installRuntimeDependencies", () =>
        bridge.installMissingDependencies()
      )
    );
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.revalidateRuntimeDependencies", () =>
        bridge.revalidateRuntimeDependencies()
      )
    );
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.copyDiagnostics", async () => {
        const report = collectSanitizedDiagnostics(context, bridge, coordinator);
        await vscode.env.clipboard.writeText(report);
        void vscode.window.showInformationMessage("Copied sanitized Open Wrangler diagnostics to the clipboard.");
        return report;
      })
    );
  });
}
