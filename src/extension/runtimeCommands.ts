import * as vscode from "vscode";
import { registerAtomically } from "./extensionHelpers";
import { PythonBridge } from "./pythonBridge";
import { getSetting, updateSetting } from "./configuration";
import { collectSanitizedDiagnostics } from "./diagnosticsReport";
import type { SessionCoordinator } from "./sessionCoordinator";

function runtimeSettingTarget(): { target: vscode.ConfigurationTarget; scopeLabel: string } {
  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  return hasWorkspace
    ? { target: vscode.ConfigurationTarget.Workspace, scopeLabel: "workspace" }
    : { target: vscode.ConfigurationTarget.Global, scopeLabel: "user" };
}

async function promptPythonRuntimePath(current: string): Promise<string | undefined> {
  if (typeof vscode.window.showQuickPick === "function" && typeof vscode.window.showOpenDialog === "function") {
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: "$(folder-opened) Browse for Python executable…",
          description: "Pick a python or python3 binary from a virtual environment or system installation",
          action: "browse" as const
        },
        {
          label: "$(edit) Enter Python path manually…",
          description: current ? `Current: ${current}` : "Type a path to a Python 3.10 or newer executable",
          action: "manual" as const
        },
        {
          label: "$(clear-all) Use automatic detection",
          description: "Clear the configured Python path override",
          action: "clear" as const
        }
      ],
      {
        title: "Change Open Wrangler Python Runtime",
        placeHolder: "Choose how to select a Python 3.10 or newer interpreter"
      }
    );
    if (!choice) return undefined;
    if (choice.action === "clear") return "";
    if (choice.action === "browse") {
      const picked = await vscode.window.showOpenDialog({
        title: "Select Python 3.10 or Newer Executable",
        canSelectMany: false,
        canSelectFiles: true,
        canSelectFolders: false
      });
      return picked?.[0]?.fsPath;
    }
  }
  return vscode.window.showInputBox({
    title: "Change Open Wrangler Python Runtime",
    prompt: "Enter a Python 3.10 or newer executable path. Leave empty to remove the override.",
    value: current,
    placeHolder: "/path/to/python"
  });
}

export function registerRuntimeCommands(
  context: vscode.ExtensionContext,
  bridge: PythonBridge,
  coordinator?: Pick<SessionCoordinator, "activeSession" | "diagnostics">
): void {
  registerAtomically(context.subscriptions, () => {
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.changeRuntime", async (providedPath?: unknown) => {
        const current = getSetting<string>("pythonPath", "");
        const selected = typeof providedPath === "string" ? providedPath : await promptPythonRuntimePath(current);
        if (selected === undefined) return;
        const { target, scopeLabel } = runtimeSettingTarget();
        await updateSetting("pythonPath", selected.trim() || undefined, target);
        bridge.clearRuntimeSelection();
        void vscode.window.showInformationMessage(`The ${scopeLabel} Python runtime override was updated.`);
        return selected.trim();
      })
    );
    context.subscriptions.push(
      vscode.commands.registerCommand("openWrangler.clearRuntime", async () => {
        const { target, scopeLabel } = runtimeSettingTarget();
        await updateSetting("pythonPath", undefined, target);
        bridge.clearRuntimeSelection();
        void vscode.window.showInformationMessage(
          `The ${scopeLabel} Python runtime override was removed. Other openWrangler.pythonPath settings still apply.`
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
