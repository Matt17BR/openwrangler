import * as path from "node:path";
import * as vscode from "vscode";
import { datasetGlobExtension } from "../../shared/datasets";
import type { SessionSource } from "../../shared/protocol";
import { isSessionSource } from "../../shared/protocolValidation";
import { FileBackendUnavailableError } from "../dataBridge";
import { RKernelBridge } from "./rKernelBridge";
import { RProcessSessionTransport, supportsRCsvImportOptions, type RProcessFileSource } from "./rProcessTransport";
import { configuredRscriptPath, supportsRFileExecution } from "./rscriptPath";
import { repairRFileDependencies, rEnvironmentWithLibrary } from "./rFileDependencies";

/** Creates a lazy, exact-file native R owner; the coordinator owns opening and replay. */
export function createRFileBridge(context: vscode.ExtensionContext, source: SessionSource): RKernelBridge {
  if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before opening a file with R.");
  if (!supportsRFileExecution())
    throw new FileBackendUnavailableError("Opening files with native R is supported on Linux, macOS and Windows.");
  if (
    !isSessionSource(source) ||
    source.kind !== "file" ||
    !source.path ||
    !path.isAbsolute(source.path) ||
    !source.uri
  ) {
    throw new Error("Native R requires an exact local file source.");
  }
  const uri = vscode.Uri.parse(source.uri, true);
  if (uri.scheme !== "file") throw new FileBackendUnavailableError("Native R requires a local file source.");
  if (path.resolve(uri.fsPath) !== path.resolve(source.path)) {
    throw new Error("Native R requires a matching local file path and URI.");
  }
  const options = source.importOptions ?? {};
  const extension = path.extname(source.path).toLowerCase();
  let fileSource: RProcessFileSource;
  if (options.glob !== undefined) {
    if (Object.keys(options).some((key) => !["glob", "hivePartitioning", "streaming", "memoryLimitMb"].includes(key))) {
      throw new FileBackendUnavailableError(
        "Native R dataset sources require only glob and optional dataset import options."
      );
    }
    const datasetFormat = datasetGlobExtension(options.glob);
    if (!datasetFormat) {
      throw new FileBackendUnavailableError("Native R dataset globs must select .parquet, .csv or .tsv files.");
    }
    fileSource = Object.freeze({
      path: source.path,
      format: "dataset",
      datasetFormat,
      glob: options.glob,
      hivePartitioning: options.hivePartitioning ?? datasetFormat === "parquet"
    });
  } else {
    if (!/\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls)$/iu.test(source.path))
      throw new FileBackendUnavailableError(
        "Native R supports CSV, TSV, Parquet, JSONL, NDJSON, XLSX and XLS file sources."
      );
    if (extension === ".csv" || extension === ".tsv") {
      if (
        Object.keys(options).some(
          (key) => !["delimiter", "encoding", "quoteChar", "hasHeader", "lineEnding"].includes(key)
        )
      ) {
        throw new FileBackendUnavailableError("Native R CSV/TSV requires delimited-text import options.");
      }
      const encoding = (options.encoding ?? "utf-8").toLowerCase();
      // lineEnding is accepted without forwarding because native R parses LF, CRLF, and CR records natively.
      fileSource = Object.freeze({
        path: source.path,
        format: "csv",
        header: options.hasHeader ?? true,
        delimiter: options.delimiter ?? (extension === ".tsv" ? "\t" : ","),
        encoding: encoding === "utf8" ? "utf-8" : encoding,
        quoteChar: options.quoteChar ?? '"'
      });
      if (!supportsRCsvImportOptions(fileSource.delimiter, fileSource.quoteChar, fileSource.encoding)) {
        throw new FileBackendUnavailableError(
          "Native R CSV/TSV requires a supported text encoding and different ASCII delimiter and quote characters."
        );
      }
    } else if (extension === ".xlsx" || extension === ".xls") {
      if (Object.keys(options).some((key) => key !== "sheetName" && key !== "sheetIndex")) {
        throw new FileBackendUnavailableError(
          "Native R Excel requires only an exact worksheet name or zero-based sheet index."
        );
      }
      fileSource = Object.freeze({
        path: source.path,
        format: "excel",
        ...(options.sheetName !== undefined
          ? { sheetName: options.sheetName }
          : { sheetIndex: options.sheetIndex ?? 0 })
      });
    } else {
      if (Object.keys(options).length > 0)
        throw new FileBackendUnavailableError("Native R Parquet and JSONL do not accept import options.");
      fileSource = Object.freeze({ path: source.path, format: extension === ".parquet" ? "parquet" : "jsonl" });
    }
  }
  const pinnedSource: SessionSource = Object.freeze({
    ...source,
    ...(source.importOptions ? { importOptions: Object.freeze({ ...source.importOptions }) } : {})
  });
  const rscriptPath = configuredRscriptPath(uri);
  if (!rscriptPath)
    throw new FileBackendUnavailableError(
      "Open Wrangler could not find Rscript. Set Open Wrangler: Rscript Path to an installed Rscript executable."
    );
  let environment: NodeJS.ProcessEnv = Object.freeze({ ...process.env });
  const runtimeRoot = context.asAbsolutePath("r/openwrangler_runtime");
  const workingDirectory = fileSource.format === "dataset" ? fileSource.path : path.dirname(fileSource.path);
  const cwd = vscode.Uri.file(workingDirectory);
  const create = (): RKernelBridge => {
    if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before opening a file with R.");
    const transport = new RProcessSessionTransport({
      runtimeRoot,
      rscriptPath,
      workingDirectory,
      environment,
      fileSource
    });
    const bridge = new RKernelBridge(
      context,
      transport,
      undefined,
      undefined,
      undefined,
      {},
      async () => create(),
      pinnedSource,
      {
        rscriptPath,
        repair: async (requirements, library, options) => {
          const repaired = await repairRFileDependencies(
            { runtimeRoot, rscriptPath, cwd, environment, format: fileSource.format },
            requirements,
            library,
            options
          );
          if (!repaired) return false;
          if (repaired.libraryPath)
            environment = Object.freeze(rEnvironmentWithLibrary(environment, repaired.libraryPath));
          return true;
        }
      }
    );
    bridge.reportDiagnostic(`R file runtime selected: ${JSON.stringify(rscriptPath)}.`);
    return bridge;
  };
  return create();
}
