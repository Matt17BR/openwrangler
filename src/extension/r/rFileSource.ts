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
  if (options.remoteFormat !== undefined || options.remoteTimeoutMs !== undefined) {
    throw new FileBackendUnavailableError(
      "Native R does not support remote URL sources. Choose the Polars or DuckDB backend."
    );
  }
  if (options.lakehouse !== undefined) {
    throw new FileBackendUnavailableError(
      "Native R does not support local Delta Lake or Apache Iceberg tables. Choose the Polars or DuckDB backend."
    );
  }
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
  } else if (options.sqliteTable !== undefined) {
    if (Object.keys(options).some((key) => key !== "sqliteTable")) {
      throw new FileBackendUnavailableError("Native R SQLite tables accept only sqliteTable import options.");
    }
    if (extension !== ".sqlite" && extension !== ".db") {
      throw new FileBackendUnavailableError("Native R SQLite tables require a .sqlite or .db database file.");
    }
    if (typeof options.sqliteTable !== "string" || !options.sqliteTable) {
      throw new FileBackendUnavailableError("Native R SQLite tables require an exact table or view name.");
    }
    fileSource = Object.freeze({ path: source.path, format: "sqlite", sqliteTable: options.sqliteTable });
  } else if (extension === ".sqlite" || extension === ".db") {
    throw new FileBackendUnavailableError(
      "SQLite databases require an exact table selection. Use Open SQLite Table to choose a table."
    );
  } else if (extension === ".arrow" || extension === ".feather" || extension === ".ipc") {
    throw new FileBackendUnavailableError(
      "Native R does not support Arrow IPC or Feather files. Choose the Polars or Pandas backend."
    );
  } else if (extension === ".rds" || extension === ".rda" || extension === ".rdata") {
    if (Object.keys(options).length > 0) {
      throw new FileBackendUnavailableError("Native R RDS and RData files do not accept import options.");
    }
    fileSource = Object.freeze({
      path: source.path,
      format: extension === ".rds" ? "rds" : "rdata"
    });
  } else if (extension === ".sav" || extension === ".dta" || extension === ".sas7bdat") {
    if (Object.keys(options).length > 0) {
      throw new FileBackendUnavailableError("Native R SPSS, Stata and SAS files do not accept import options.");
    }
    fileSource = Object.freeze({
      path: source.path,
      format: "haven",
      havenFormat: extension.slice(1) as "sav" | "dta" | "sas7bdat"
    });
  } else {
    if (!/\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls)$/iu.test(source.path))
      throw new FileBackendUnavailableError(
        "Native R supports CSV, TSV, Parquet, JSONL, NDJSON, XLSX, XLS, RDS, RData, SPSS, Stata, SAS and SQLite table sources."
      );
    if (extension === ".csv" || extension === ".tsv") {
      const allowedCsvKeys = [
        "delimiter",
        "encoding",
        "quoteChar",
        "hasHeader",
        "lineEnding",
        "skipRows",
        "decimalSeparator",
        "naValues",
        "commentPrefix",
        "rowLimit"
      ];
      if (Object.keys(options).some((key) => !allowedCsvKeys.includes(key))) {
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
        quoteChar: options.quoteChar ?? '"',
        ...(options.skipRows !== undefined && options.skipRows > 0 ? { skipRows: options.skipRows } : {}),
        ...(options.decimalSeparator !== undefined && options.decimalSeparator !== "."
          ? { decimalSeparator: options.decimalSeparator }
          : {}),
        ...(options.naValues !== undefined ? { naValues: [...options.naValues] } : {}),
        ...(options.commentPrefix !== undefined ? { commentPrefix: options.commentPrefix } : {}),
        ...(options.rowLimit !== undefined ? { rowLimit: options.rowLimit } : {})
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
