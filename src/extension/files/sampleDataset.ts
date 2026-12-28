import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionSource } from "../../shared/protocol";

export interface SampleDatasetScratch {
  readonly source: SessionSource;
  readonly filePath: string;
  readonly directoryPath: string;
  cleanup(): Promise<void>;
}

/**
 * Built-in sample dataset designed for first-run exploration: includes numeric,
 * categorical, date, boolean, missing values, whitespace, and case variation so
 * column profiles, Compare charts, Data Health checks, and cleaning previews
 * all have immediate signal without needing an external file.
 */
export const BUILTIN_SAMPLE_DATASET_CSV =
  [
    "city,region,year,quarter,sales,margin,active",
    "Milan,South,2024,Q1,10.50,0.24,true",
    "Rome,South,2024,Q1,8.25,0.19,true",
    "Berlin,North,2023,Q4,12.00,0.28,false",
    "Paris,West,2022,Q3,,0.21,true",
    "Madrid,South,2024,Q2,9.80,0.22,true",
    "Lyon,West,2024,Q2,7.40,0.18,true",
    "Munich,North,2024,Q1,15.60,0.31,true",
    "Hamburg,North,2023,Q3,11.20,0.25,true",
    "Vienna,Central,2024,Q2,13.45,0.29,true",
    "Zurich,Central,2024,Q1,18.90,0.35,true",
    " Milan ,south,2023,Q4,9.95,0.23,true",
    "Prague,Central,2023,Q2,,0.20,false"
  ].join("\n") + "\n";

/** Creates a private CSV copy of the built-in sample dataset inside extension storage. */
export async function createSampleDatasetScratch(
  context: Pick<vscode.ExtensionContext, "storageUri" | "globalStorageUri">
): Promise<SampleDatasetScratch> {
  const root = context.storageUri?.fsPath ?? context.globalStorageUri?.fsPath;
  if (!root) throw new Error("Open Wrangler workspace storage is unavailable.");
  return createSampleDatasetScratchIn(root);
}

/** Creates a private sample dataset copy below an explicit storage root without replacing an existing path. */
export async function createSampleDatasetScratchIn(rootPath: string): Promise<SampleDatasetScratch> {
  const scratchRoot = path.join(rootPath, "workspace-temp", "sample-datasets");
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const directoryPath = await mkdtemp(path.join(scratchRoot, "sample-"));
  const filePath = path.join(directoryPath, "sample_sales.csv");
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    try {
      await rm(directoryPath, { recursive: true, force: true });
    } catch {
      // A host cleanup failure must not interrupt editor disposal.
    }
  };
  try {
    await writeFile(filePath, BUILTIN_SAMPLE_DATASET_CSV, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    await cleanup();
    throw error;
  }
  const source: SessionSource = {
    kind: "file",
    label: "Sample Dataset (sample_sales.csv)",
    path: filePath,
    uri: vscode.Uri.file(filePath).toString(),
    importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
  };
  return { source, filePath, directoryPath, cleanup };
}
