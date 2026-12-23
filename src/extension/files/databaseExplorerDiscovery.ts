import * as path from "node:path";
import { buildPythonProcessEnvironment } from "../pythonProcessEnvironment";
import { executePythonMetadataProcess, type PythonMetadataExecutor } from "./pythonMetadataProcess";

const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_DATABASE_OBJECTS = 4_096;
const MAX_NAME_CHARACTERS = 1_024;
const MAX_TOTAL_NAME_BYTES = 65_536;
const MAX_ROW_COUNT = Number.MAX_SAFE_INTEGER;

export interface DatabaseExplorerObject {
  readonly schema: string;
  readonly name: string;
  readonly kind: "table" | "view";
  readonly rowCount: number | null;
}

export interface DatabaseExplorerDiscoveryRequest {
  readonly pythonPath: string;
  readonly extensionPath: string;
  readonly backend: "duckdb" | "sqlite";
  readonly sourcePath: string;
  readonly includeRowCounts: boolean;
  readonly signal?: AbortSignal;
}

export type DatabaseExplorerDiscoveryExecutor = PythonMetadataExecutor;

export async function discoverDatabaseObjects(
  request: DatabaseExplorerDiscoveryRequest,
  execute: DatabaseExplorerDiscoveryExecutor = executePythonMetadataProcess
): Promise<readonly DatabaseExplorerObject[]> {
  const sourceExtension = path.extname(request.sourcePath).toLowerCase();
  if (
    (request.backend === "duckdb" && !(sourceExtension === ".duckdb" || sourceExtension === ".ddb")) ||
    (request.backend === "sqlite" && sourceExtension !== ".sqlite" && sourceExtension !== ".db")
  ) {
    throw new Error(`The selected database does not match the ${request.backend} explorer.`);
  }
  const runtimeRoot = path.join(request.extensionPath, "python");
  const result = await execute(
    request.pythonPath,
    [
      "-s",
      "-m",
      "openwrangler_runtime.database_explorer",
      "--backend",
      request.backend,
      "--source",
      request.sourcePath,
      ...(request.includeRowCounts ? [] : ["--no-row-counts"])
    ],
    {
      cwd: request.extensionPath,
      env: { ...buildPythonProcessEnvironment(), PYTHONPATH: runtimeRoot },
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      shell: false,
      signal: request.signal,
      timeout: 30_000,
      windowsHide: true
    }
  );
  return decodeDatabaseExplorerObjects(result.stdout);
}

export function decodeDatabaseExplorerObjects(value: string): readonly DatabaseExplorerObject[] {
  const invalid = (): never => {
    throw new Error("The Python runtime returned invalid database explorer metadata.");
  };
  if (Buffer.byteLength(value, "utf8") > MAX_OUTPUT_BYTES) return invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return invalid();
  }
  if (!Array.isArray(decoded) || decoded.length > MAX_DATABASE_OBJECTS) return invalid();
  const objects: DatabaseExplorerObject[] = [];
  const seen = new Set<string>();
  let totalNameBytes = 0;
  for (const entry of decoded) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).length !== 4 ||
      !Object.prototype.hasOwnProperty.call(entry, "schema") ||
      !Object.prototype.hasOwnProperty.call(entry, "name") ||
      !Object.prototype.hasOwnProperty.call(entry, "kind") ||
      !Object.prototype.hasOwnProperty.call(entry, "rowCount") ||
      (entry.kind !== "table" && entry.kind !== "view")
    ) {
      return invalid();
    }
    for (const name of [entry.schema, entry.name]) {
      if (typeof name !== "string" || name.length === 0 || name.length > 2_048 || name.includes("\0")) {
        return invalid();
      }
      let characters = 0;
      for (const character of name) {
        const point = character.codePointAt(0)!;
        if (++characters > MAX_NAME_CHARACTERS || (point >= 0xd800 && point <= 0xdfff)) return invalid();
      }
      totalNameBytes += Buffer.byteLength(name, "utf8");
      if (totalNameBytes > MAX_TOTAL_NAME_BYTES) return invalid();
    }
    if (
      entry.rowCount !== null &&
      (typeof entry.rowCount !== "number" ||
        !Number.isSafeInteger(entry.rowCount) ||
        entry.rowCount < 0 ||
        entry.rowCount > MAX_ROW_COUNT)
    ) {
      return invalid();
    }
    const identity = JSON.stringify([entry.schema, entry.name]);
    if (seen.has(identity)) return invalid();
    seen.add(identity);
    objects.push(
      Object.freeze({
        schema: entry.schema,
        name: entry.name,
        kind: entry.kind,
        rowCount: entry.rowCount as number | null
      })
    );
  }
  return Object.freeze(objects);
}
