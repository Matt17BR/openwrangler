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
  private baselineReady: Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly filePath: string,
    private readonly onChangeOnDisk: () => void
  ) {
    this.baselineReady = this.refreshBaseline();
    if (
      typeof vscode.workspace?.createFileSystemWatcher !== "function" ||
      typeof vscode.RelativePattern !== "function"
    ) {
      return;
    }
    const escapedBaseName = escapeGlobPattern(path.basename(filePath));
    const pattern = new vscode.RelativePattern(path.dirname(filePath), escapedBaseName);
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, false);
    const scheduleCheck = (): void => {
      if (this.disposed) return;
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.checkStatChanged();
      }, WATCH_DEBOUNCE_MS);
    };
    this.subscriptions.push(
      this.watcher.onDidChange(scheduleCheck),
      this.watcher.onDidCreate(scheduleCheck),
      this.watcher.onDidDelete(scheduleCheck)
    );
  }

  async refreshBaseline(): Promise<void> {
    const task = readFileSignature(this.filePath).then((next) => {
      if (!this.disposed) this.baseline = next;
    });
    this.baselineReady = task;
    await task;
  }

  private async checkStatChanged(): Promise<void> {
    await this.baselineReady;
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

function escapeGlobPattern(segment: string): string {
  return segment.replaceAll(/[[\]*?{}]/gu, (char) => `[${char}]`);
}

async function readFileSignature(filePath: string): Promise<FileStatSignature | undefined> {
  try {
    const info = await stat(filePath);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}
