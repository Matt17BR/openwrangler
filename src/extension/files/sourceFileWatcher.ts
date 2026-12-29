import { stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

interface FileStatSignature {
  readonly mtimeMs: number;
  readonly size: number;
}

const WATCH_DEBOUNCE_MS = 250;

export class SourceFileWatcher implements vscode.Disposable {
  private readonly watcher: vscode.FileSystemWatcher | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];
  private baseline: FileStatSignature | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly filePath: string,
    private readonly onChangeOnDisk: () => void
  ) {
    void this.refreshBaseline();
    if (
      typeof vscode.workspace?.createFileSystemWatcher !== "function" ||
      typeof vscode.RelativePattern !== "function"
    ) {
      return;
    }
    const pattern = new vscode.RelativePattern(path.dirname(filePath), path.basename(filePath));
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
    const scheduleCheck = (): void => {
      if (this.disposed) return;
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.checkStatChanged();
      }, WATCH_DEBOUNCE_MS);
    };
    this.subscriptions.push(this.watcher.onDidChange(scheduleCheck), this.watcher.onDidCreate(scheduleCheck));
  }

  async refreshBaseline(): Promise<void> {
    const next = await readFileSignature(this.filePath);
    if (!this.disposed) this.baseline = next;
  }

  private async checkStatChanged(): Promise<void> {
    if (this.disposed) return;
    const next = await readFileSignature(this.filePath);
    if (this.disposed || !next) return;
    if (this.baseline && this.baseline.mtimeMs === next.mtimeMs && this.baseline.size === next.size) {
      return;
    }
    this.baseline = next;
    this.onChangeOnDisk();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions.length = 0;
    this.watcher?.dispose();
  }
}

async function readFileSignature(filePath: string): Promise<FileStatSignature | undefined> {
  try {
    const info = await stat(filePath);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}
