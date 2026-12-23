import { describe, expect, it } from "vitest";
import { droppedLookupFiles } from "../webviews/grid/gridFileDrop";

function transfer(entries: Record<string, string>, files: Array<{ path?: string }> = []) {
  return {
    files,
    getData: (type: string) => entries[type] ?? ""
  };
}

describe("grid file drop parsing", () => {
  it("reads local files from URI lists, Windows URIs, and File paths", () => {
    expect(
      droppedLookupFiles(
        transfer({
          "text/uri-list": "file:///tmp/orders.csv\n# comment\nfile:///tmp/notes.txt\n",
          "text/plain": "C:\\data\\extra rows.jsonl"
        })
      )
    ).toEqual([
      { path: "/tmp/orders.csv", format: "csv" },
      { path: "C:\\data\\extra rows.jsonl", format: "jsonl" }
    ]);
    expect(
      droppedLookupFiles(transfer({ "text/uri-list": "file:///C:/Data/extra.parquet" }, [{ path: "/tmp/second.tsv" }]))
    ).toEqual([
      { path: "C:/Data/extra.parquet", format: "parquet" },
      { path: "/tmp/second.tsv", format: "tsv" }
    ]);
  });

  it("accepts JSON URI lists and ignores relative, duplicate, and unsupported paths", () => {
    expect(
      droppedLookupFiles(
        transfer({
          "application/vnd.code.uri-list": JSON.stringify([
            { uri: "file:///tmp/data.ndjson" },
            { uri: "file:///tmp/data.ndjson" },
            { uri: "relative/file.csv" }
          ])
        })
      )
    ).toEqual([{ path: "/tmp/data.ndjson", format: "jsonl" }]);
    expect(droppedLookupFiles(null)).toEqual([]);
  });
});
