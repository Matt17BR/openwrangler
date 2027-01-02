import { describe, expect, it } from "vitest";
import type { SessionSource } from "../shared/protocol";
import {
  automaticBackends,
  backendImportCapabilityFailure,
  isSupportedPythonVersion,
  requiredDependencies,
  trustedPickleConversionDependencies
} from "../extension/pythonEnvironmentModel";

describe("Python environment requirements", () => {
  it("uses only DuckDB admission for a selected table regardless of the database filename", () => {
    const source: SessionSource = {
      kind: "file",
      label: "database.xlsx",
      path: "/tmp/database.xlsx",
      importOptions: { duckdbSchema: "main", duckdbTable: "orders" }
    };
    expect(automaticBackends(source)).toEqual(["duckdb"]);
    expect(backendImportCapabilityFailure("pandas", source)).toMatchObject({ option: "duckdbTable" });
    expect(backendImportCapabilityFailure("polars", source)).toMatchObject({ option: "duckdbTable" });
    expect(backendImportCapabilityFailure("duckdb", source)).toBeUndefined();
    const discoverySource = { ...source, importOptions: undefined };
    expect(backendImportCapabilityFailure("duckdb", discoverySource)).toBeUndefined();
    const modules = ["duckdb", "pytz"];
    expect(requiredDependencies("duckdb", source).map((item) => item.importModule)).toEqual(modules);
    expect(requiredDependencies("duckdb", discoverySource).map((item) => item.importModule)).toEqual(modules);
  });
  it("accepts exactly the supported Python minor range", () => {
    expect(isSupportedPythonVersion(3, 10)).toBe(true);
    expect(isSupportedPythonVersion(3, 14)).toBe(true);
    expect(isSupportedPythonVersion(3, 9)).toBe(false);
    expect(isSupportedPythonVersion(3, 15)).toBe(false);
    expect(isSupportedPythonVersion(2, 14)).toBe(false);
  });

  it("probes only modules required by the selected engine and format", () => {
    const parquet: SessionSource = { kind: "file", label: "data.parquet", path: "/tmp/data.parquet" };
    const xlsx: SessionSource = { kind: "file", label: "data.xlsx", path: "/tmp/data.xlsx" };
    const xls: SessionSource = { kind: "file", label: "legacy.xls", path: "/tmp/legacy.xls" };

    expect(requiredDependencies("polars", parquet).map((item) => item.installSpec)).toEqual([
      "polars>=1.35.2,!=1.44.0,<2"
    ]);
    expect(requiredDependencies("duckdb", parquet)).toEqual([
      {
        importModule: "duckdb",
        distribution: "duckdb",
        installSpec: "duckdb>=1.5.4,<3",
        minimumVersion: "1.5.4",
        maximumVersionExclusive: "3"
      },
      {
        importModule: "pytz",
        distribution: "pytz",
        installSpec: "pytz>=2026.3.post1,<2027",
        minimumVersion: "2026.3.post1",
        maximumVersionExclusive: "2027"
      }
    ]);
    expect(requiredDependencies("pandas", parquet).map((item) => item.installSpec)).toEqual([
      "pandas>=2.3.3,<4",
      "pyarrow>=26.0.1,<27"
    ]);
    expect(requiredDependencies("pandas", xlsx)).toEqual([
      {
        importModule: "pandas",
        distribution: "pandas",
        installSpec: "pandas>=2.3.3,<4",
        minimumVersion: "2.3.3",
        maximumVersionExclusive: "4"
      },
      {
        importModule: "openpyxl",
        distribution: "openpyxl",
        installSpec: "openpyxl>=3.1.5,<4",
        minimumVersion: "3.1.5",
        maximumVersionExclusive: "4"
      }
    ]);
    expect(requiredDependencies("pandas", xls)).toEqual([
      {
        importModule: "pandas",
        distribution: "pandas",
        installSpec: "pandas>=2.3.3,<4",
        minimumVersion: "2.3.3",
        maximumVersionExclusive: "4"
      },
      {
        importModule: "xlrd",
        distribution: "xlrd",
        installSpec: "xlrd>=2.0.2,<3",
        minimumVersion: "2.0.2",
        maximumVersionExclusive: "3"
      }
    ]);
    expect(requiredDependencies("polars", xlsx).map((item) => item.installSpec)).toEqual([
      "polars>=1.35.2,!=1.44.0,<2",
      "fastexcel>=0.20.2,<1"
    ]);
    expect(requiredDependencies("polars", xls).map((item) => item.installSpec)).toEqual([
      "polars>=1.35.2,!=1.44.0,<2",
      "fastexcel>=0.20.2,<1"
    ]);
  });

  it("requires Pandas and PyArrow for trusted pickle conversion", () => {
    expect(trustedPickleConversionDependencies()).toEqual([
      {
        importModule: "pandas",
        distribution: "pandas",
        installSpec: "pandas>=2.3.3,<4",
        minimumVersion: "2.3.3",
        maximumVersionExclusive: "4"
      },
      {
        importModule: "pyarrow",
        distribution: "pyarrow",
        installSpec: "pyarrow>=26.0.1,<27",
        minimumVersion: "26.0.1",
        maximumVersionExclusive: "27"
      }
    ]);
  });

  it("prefers native engines deterministically without offering unsupported DuckDB inputs", () => {
    const parquet: SessionSource = { kind: "file", label: "data.parquet", path: "/tmp/data.parquet" };
    const excel: SessionSource = { kind: "file", label: "data.xlsx", path: "/tmp/data.xlsx" };
    const legacyExcel: SessionSource = { kind: "file", label: "data.xls", path: "/tmp/data.xls" };
    const latin1: SessionSource = {
      kind: "file",
      label: "legacy.csv",
      path: "/tmp/legacy.csv",
      importOptions: { encoding: "latin-1" }
    };
    const lossyUtf8: SessionSource = {
      kind: "file",
      label: "damaged.csv",
      path: "/tmp/damaged.csv",
      importOptions: { encoding: "utf8-lossy" }
    };
    const utf16Le: SessionSource = {
      kind: "file",
      label: "little-endian.csv",
      path: "/tmp/little-endian.csv",
      importOptions: { encoding: "utf-16le" }
    };
    const utf16Be: SessionSource = {
      kind: "file",
      label: "big-endian.tsv",
      path: "/tmp/big-endian.tsv",
      importOptions: { encoding: "utf-16be" }
    };

    expect(automaticBackends(parquet)).toEqual(["polars", "duckdb", "pandas"]);
    expect(automaticBackends(excel)).toEqual(["polars", "pandas"]);
    expect(automaticBackends(legacyExcel)).toEqual(["polars", "pandas"]);
    expect(automaticBackends(latin1)).toEqual(["pandas"]);
    expect(automaticBackends(lossyUtf8)).toEqual(["pandas"]);
    expect(automaticBackends(utf16Le)).toEqual(["pandas"]);
    expect(automaticBackends(utf16Be)).toEqual(["pandas"]);
    expect(requiredDependencies(automaticBackends(lossyUtf8)[0], lossyUtf8).map((item) => item.installSpec)).toEqual([
      "pandas>=2.3.3,<4"
    ]);
  });

  it("routes multibyte CSV controls only through engines that accept them", () => {
    const multibyteDelimiter: SessionSource = {
      kind: "file",
      label: "localized.csv",
      path: "/tmp/localized.csv",
      importOptions: { delimiter: "§" }
    };
    const multibyteQuote: SessionSource = {
      kind: "file",
      label: "quoted.tsv",
      path: "/tmp/quoted.tsv",
      importOptions: { quoteChar: "“" }
    };
    const both: SessionSource = {
      ...multibyteDelimiter,
      importOptions: { delimiter: "§", quoteChar: "“" }
    };

    expect(automaticBackends(multibyteDelimiter)).toEqual(["duckdb", "pandas"]);
    expect(automaticBackends(multibyteQuote)).toEqual(["pandas"]);
    expect(automaticBackends(both)).toEqual(["pandas"]);
  });

  it("routes new local and ecosystem sources through only compatible engines", () => {
    const remote: SessionSource = {
      kind: "file",
      label: "Remote Parquet source",
      path: "https://example.test/orders.parquet?sig=secret",
      importOptions: { remoteFormat: "parquet", remoteTimeoutMs: 30_000 }
    };
    const lakehouse: SessionSource = {
      kind: "file",
      label: "events",
      path: "/workspace/events",
      uri: "file:///workspace/events",
      importOptions: { lakehouse: "delta" }
    };
    const sqlite: SessionSource = {
      kind: "file",
      label: "orders.sqlite",
      path: "/workspace/orders.sqlite",
      importOptions: { sqliteTable: "orders" }
    };
    const arrow: SessionSource = { kind: "file", label: "frames.arrow", path: "/workspace/frames.arrow" };
    const feather: SessionSource = { kind: "file", label: "frames.feather", path: "/workspace/frames.feather" };
    const rOnly = ["rds", "rda", "rdata", "sav", "dta", "sas7bdat"].map(
      (extension) =>
        ({
          kind: "file",
          label: `data.${extension}`,
          path: `/workspace/data.${extension}`
        }) satisfies SessionSource
    );
    const tablelessSqlite: SessionSource = {
      kind: "file",
      label: "orders.sqlite",
      path: "/workspace/orders.sqlite"
    };

    expect(automaticBackends(remote)).toEqual(["polars", "duckdb"]);
    expect(backendImportCapabilityFailure("pandas", remote)).toMatchObject({ option: "remote" });
    expect(backendImportCapabilityFailure("polars", remote)).toBeUndefined();
    expect(backendImportCapabilityFailure("duckdb", remote)).toBeUndefined();
    expect(automaticBackends(lakehouse)).toEqual(["polars", "duckdb"]);
    expect(backendImportCapabilityFailure("pandas", lakehouse)).toMatchObject({ option: "lakehouse" });
    expect(backendImportCapabilityFailure("polars", lakehouse)).toBeUndefined();
    expect(automaticBackends(sqlite)).toEqual(["pandas", "duckdb"]);
    expect(backendImportCapabilityFailure("polars", sqlite)).toMatchObject({ option: "sqliteTable" });
    expect(backendImportCapabilityFailure("pandas", sqlite)).toBeUndefined();
    expect(backendImportCapabilityFailure("duckdb", sqlite)).toBeUndefined();
    expect(automaticBackends(arrow)).toEqual(["polars", "pandas"]);
    expect(automaticBackends(feather)).toEqual(["polars", "pandas"]);
    expect(backendImportCapabilityFailure("duckdb", arrow)).toMatchObject({ option: "arrow" });
    expect(backendImportCapabilityFailure("duckdb", feather)).toMatchObject({ option: "arrow" });
    expect(backendImportCapabilityFailure("polars", arrow)).toBeUndefined();
    expect(backendImportCapabilityFailure("pandas", arrow)).toBeUndefined();
    for (const source of rOnly) {
      expect(automaticBackends(source)).toEqual([]);
      for (const backend of ["pandas", "polars", "duckdb"] as const) {
        expect(backendImportCapabilityFailure(backend, source)).toMatchObject({ option: "rOnly" });
      }
    }
    expect(automaticBackends(tablelessSqlite)).toEqual([]);
    for (const backend of ["pandas", "polars", "duckdb"] as const) {
      expect(backendImportCapabilityFailure(backend, tablelessSqlite)).toMatchObject({ option: "sqlite" });
    }
  });

  it("adds PyArrow for Pandas Arrow IPC and Feather input without extra Python packages for remote or SQLite tables", () => {
    const arrow: SessionSource = { kind: "file", label: "frames.arrow", path: "/workspace/frames.arrow" };
    const feather: SessionSource = { kind: "file", label: "frames.feather", path: "/workspace/frames.feather" };
    const sqlite: SessionSource = {
      kind: "file",
      label: "orders.sqlite",
      path: "/workspace/orders.sqlite",
      importOptions: { sqliteTable: "orders" }
    };
    const remote: SessionSource = {
      kind: "file",
      label: "Remote CSV source",
      path: "https://example.test/orders.csv?sig=secret",
      importOptions: { remoteFormat: "csv" }
    };
    expect(requiredDependencies("pandas", arrow).map((item) => item.importModule)).toEqual(["pandas", "pyarrow"]);
    expect(requiredDependencies("pandas", feather).map((item) => item.importModule)).toEqual(["pandas", "pyarrow"]);
    expect(requiredDependencies("polars", arrow).map((item) => item.importModule)).toEqual(["polars"]);
    expect(requiredDependencies("pandas", sqlite).map((item) => item.importModule)).toEqual(["pandas"]);
    expect(requiredDependencies("duckdb", sqlite).map((item) => item.importModule)).toEqual(["duckdb", "pytz"]);
    expect(requiredDependencies("polars", remote).map((item) => item.importModule)).toEqual(["polars"]);
    expect(requiredDependencies("duckdb", remote).map((item) => item.importModule)).toEqual(["duckdb", "pytz"]);
  });
});
