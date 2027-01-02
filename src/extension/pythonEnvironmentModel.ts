import { Buffer } from "node:buffer";
import type { DataBackend, SessionSource } from "../shared/protocol";
import { isDuckDBTableSource, isLakehouseSource, isRemoteSource, isSQLiteTableSource } from "../shared/protocol";

export type FileDataBackend = Extract<DataBackend, "pandas" | "polars" | "duckdb">;

export interface PythonDependency {
  importModule: string;
  distribution: string;
  installSpec: string;
  exactVersion?: string;
  minimumVersion?: string;
  maximumVersionExclusive?: string;
}

// BEGIN GENERATED PYTHON RUNTIME DEPENDENCIES
type PythonRuntimeDependencyId =
  "polars" | "duckdb" | "pytz" | "pandas" | "pyarrow" | "openpyxl" | "xlrd" | "fastexcel";

const PYTHON_RUNTIME_DEPENDENCIES: Readonly<Record<PythonRuntimeDependencyId, Readonly<PythonDependency>>> =
  Object.freeze({
    polars: Object.freeze({
      importModule: "polars",
      distribution: "polars",
      installSpec: "polars>=1.35.2,!=1.44.0,<2",
      minimumVersion: "1.35.2",
      maximumVersionExclusive: "2"
    }),
    duckdb: Object.freeze({
      importModule: "duckdb",
      distribution: "duckdb",
      installSpec: "duckdb>=1.5.4,<3",
      minimumVersion: "1.5.4",
      maximumVersionExclusive: "3"
    }),
    pytz: Object.freeze({
      importModule: "pytz",
      distribution: "pytz",
      installSpec: "pytz>=2026.3.post1,<2027",
      minimumVersion: "2026.3.post1",
      maximumVersionExclusive: "2027"
    }),
    pandas: Object.freeze({
      importModule: "pandas",
      distribution: "pandas",
      installSpec: "pandas>=2.3.3,<4",
      minimumVersion: "2.3.3",
      maximumVersionExclusive: "4"
    }),
    pyarrow: Object.freeze({
      importModule: "pyarrow",
      distribution: "pyarrow",
      installSpec: "pyarrow>=26.0.1,<27",
      minimumVersion: "26.0.1",
      maximumVersionExclusive: "27"
    }),
    openpyxl: Object.freeze({
      importModule: "openpyxl",
      distribution: "openpyxl",
      installSpec: "openpyxl>=3.1.5,<4",
      minimumVersion: "3.1.5",
      maximumVersionExclusive: "4"
    }),
    xlrd: Object.freeze({
      importModule: "xlrd",
      distribution: "xlrd",
      installSpec: "xlrd>=2.0.2,<3",
      minimumVersion: "2.0.2",
      maximumVersionExclusive: "3"
    }),
    fastexcel: Object.freeze({
      importModule: "fastexcel",
      distribution: "fastexcel",
      installSpec: "fastexcel>=0.20.2,<1",
      minimumVersion: "0.20.2",
      maximumVersionExclusive: "1"
    })
  });
// END GENERATED PYTHON RUNTIME DEPENDENCIES

export interface BackendImportCapabilityFailure {
  option:
    | "delimiter"
    | "encoding"
    | "quoteChar"
    | "duckdbTable"
    | "glob"
    | "remote"
    | "lakehouse"
    | "sqliteTable"
    | "arrow"
    | "rOnly"
    | "sqlite";
  message: string;
  detail: string;
}

export function isFileDataBackend(backend: DataBackend): backend is FileDataBackend {
  return backend === "polars" || backend === "duckdb" || backend === "pandas";
}

export function automaticBackends(source: SessionSource): FileDataBackend[] {
  if (isDuckDBTableSource(source)) return ["duckdb"];
  if (isRemoteSource(source)) return ["polars", "duckdb"];
  if (isLakehouseSource(source)) return ["polars", "duckdb"];
  if (isSQLiteTableSource(source)) return ["pandas", "duckdb"];
  if (source.kind === "file" && isROnlyFormatSource(source)) return [];
  if (source.importOptions?.glob !== undefined) return ["polars", "duckdb"];
  const extension = sourceExtension(source);
  if (extension === "sqlite" || extension === "db") return [];
  if (extension === "arrow" || extension === "feather") return ["polars", "pandas"];
  const encoding = source.importOptions?.encoding?.toLowerCase();
  if (encoding === "utf8-lossy") return ["pandas"];
  const nativeUtf8 = !encoding || ["utf-8", "utf8"].includes(encoding);
  if (!nativeUtf8) return ["pandas"];
  if (extension === "xlsx" || extension === "xls") return ["polars", "pandas"];
  return (["polars", "duckdb", "pandas"] as const).filter(
    (backend) => backendImportCapabilityFailure(backend, source) === undefined
  );
}

export function backendImportCapabilityFailure(
  backend: FileDataBackend,
  source: SessionSource
): BackendImportCapabilityFailure | undefined {
  if (isDuckDBTableSource(source) && backend !== "duckdb")
    return {
      option: "duckdbTable",
      message: "A selected DuckDB database table requires the DuckDB backend.",
      detail: "Use Open Wrangler: Open DuckDB Table to choose a database table for viewing."
    };
  if (isRemoteSource(source) && backend === "pandas")
    return {
      option: "remote",
      message: "Pandas does not support remote URL sources natively.",
      detail: "Choose the Polars or DuckDB backend for remote Parquet, CSV, or TSV sources."
    };
  if (isLakehouseSource(source) && backend === "pandas")
    return {
      option: "lakehouse",
      message: "Pandas does not support local Delta Lake or Apache Iceberg tables.",
      detail: "Choose the Polars or DuckDB backend, or enable the required DuckDB extension."
    };
  if (isSQLiteTableSource(source) && backend === "polars")
    return {
      option: "sqliteTable",
      message: "Polars cannot read SQLite databases natively.",
      detail: "Choose the Pandas or DuckDB backend, or open the SQLite table with native R."
    };
  const extension = sourceExtension(source);
  if (
    source.kind === "file" &&
    (extension === "sqlite" || extension === "db") &&
    !isSQLiteTableSource(source) &&
    !isRemoteSource(source) &&
    !isLakehouseSource(source)
  ) {
    return {
      option: "sqlite",
      message: "SQLite databases require selecting one exact table or view first.",
      detail: "Use Open Wrangler: Open SQLite Table to choose a table."
    };
  }
  if (source.kind === "file" && isROnlyFormatSource(source))
    return {
      option: "rOnly",
      message: `${backendLabel(backend)} cannot open R ecosystem files (.rds, .rda, .RData, or SPSS, Stata, and SAS data).`,
      detail: "Use the native R backend to read these files, or convert the data to Parquet or CSV."
    };
  if (source.kind === "file" && (extension === "arrow" || extension === "feather") && backend === "duckdb")
    return {
      option: "arrow",
      message: "DuckDB does not read Arrow IPC or Feather files natively.",
      detail: "Choose the Polars or Pandas backend for Arrow IPC and Feather input."
    };
  if (source.importOptions?.glob !== undefined) {
    if (backend === "pandas") {
      return {
        option: "glob",
        message: "Pandas cannot read folder or glob datasets.",
        detail: "Choose the Polars or DuckDB backend for a dataset, or open one data file with Pandas."
      };
    }
    return undefined;
  }
  if (!isDelimitedFile(source)) return undefined;
  const encoding = source.importOptions?.encoding?.toLowerCase();
  if ((encoding === "utf-16le" || encoding === "utf-16be") && backend !== "pandas") {
    const displayEncoding = encoding === "utf-16le" ? "UTF-16LE" : "UTF-16BE";
    return {
      option: "encoding",
      message: `${backendLabel(backend)} cannot open CSV or TSV files with ${displayEncoding} input.`,
      detail: `Choose the Pandas backend for ${displayEncoding} input, or select another text encoding.`
    };
  }
  const quoteChar = source.importOptions?.quoteChar;
  if (quoteChar && isMultibyteCodePoint(quoteChar) && backend !== "pandas") {
    return {
      option: "quoteChar",
      message: `${backendLabel(backend)} cannot open CSV or TSV files with a multibyte UTF-8 quote character.`,
      detail: `Choose the Pandas backend for quote character ${JSON.stringify(quoteChar)}, or select a one-byte quote character.`
    };
  }
  const delimiter = source.importOptions?.delimiter;
  if (delimiter && isMultibyteCodePoint(delimiter) && backend === "polars") {
    return {
      option: "delimiter",
      message: "Polars cannot open CSV or TSV files with a multibyte UTF-8 delimiter.",
      detail: `Choose the DuckDB or Pandas backend for delimiter ${JSON.stringify(delimiter)}, or select a one-byte delimiter.`
    };
  }
  return undefined;
}

export function requiredDependencies(backend: FileDataBackend, source: SessionSource): PythonDependency[] {
  const extension = sourceExtension(source);
  const dependencies = new Map<string, PythonDependency>();
  const add = (dependency: PythonDependency): void => {
    dependencies.set(dependency.importModule, dependency);
  };
  if (backend === "duckdb") {
    add(runtimeDependency("duckdb"));
    add(runtimeDependency("pytz"));
  } else {
    add(runtimeDependency(backend));
  }
  if ((extension === "parquet" || extension === "arrow" || extension === "feather") && backend === "pandas") {
    add(runtimeDependency("pyarrow"));
  }
  if (extension === "xlsx" && backend === "pandas") {
    add(runtimeDependency("openpyxl"));
  }
  if (extension === "xls" && backend === "pandas") {
    add(runtimeDependency("xlrd"));
  }
  if ((extension === "xlsx" || extension === "xls") && backend === "polars") {
    add(runtimeDependency("fastexcel"));
  }
  return [...dependencies.values()];
}

export function trustedPickleConversionDependencies(): PythonDependency[] {
  return [runtimeDependency("pandas"), runtimeDependency("pyarrow")];
}

export function isSupportedPythonVersion(major: number, minor: number): boolean {
  return major === 3 && minor >= 10 && minor <= 14;
}

const R_ONLY_FORMAT_EXTENSIONS = new Set(["rds", "rda", "rdata", "sav", "dta", "sas7bdat"]);

function sourceExtension(source: SessionSource): string | undefined {
  const path = source.path;
  if (typeof path !== "string" || path.length === 0) return undefined;
  const lastSlash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const baseName = path.slice(lastSlash + 1);
  const dot = baseName.lastIndexOf(".");
  return dot > 0 ? baseName.slice(dot + 1).toLowerCase() : undefined;
}

function isROnlyFormatSource(source: SessionSource): boolean {
  const extension = sourceExtension(source);
  return extension !== undefined && R_ONLY_FORMAT_EXTENSIONS.has(extension);
}

function isDelimitedFile(source: SessionSource): boolean {
  if (source.kind !== "file") return false;
  const extension = sourceExtension(source);
  return extension === "csv" || extension === "tsv";
}

function runtimeDependency(identifier: PythonRuntimeDependencyId): PythonDependency {
  return { ...PYTHON_RUNTIME_DEPENDENCIES[identifier] };
}

function isMultibyteCodePoint(value: string): boolean {
  return [...value].length === 1 && Buffer.byteLength(value, "utf8") > 1;
}

function backendLabel(backend: FileDataBackend): string {
  if (backend === "duckdb") return "DuckDB";
  if (backend === "polars") return "Polars";
  return "Pandas";
}
