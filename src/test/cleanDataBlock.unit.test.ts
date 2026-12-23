import { describe, expect, it } from "vitest";
import {
  canonicalCleanDataLines,
  extractCleanDataBlock,
  replaceCleanDataBlock,
  scanCleanDataBlocks
} from "../shared/cleanDataBlock";

const pythonCode = [
  "def clean_data(df):",
  "    # Filter rows",
  '    df = df[df["amount"] > 0]',
  "",
  "    return df",
  ""
].join("\n");

const rStandalone = ["clean_data <- function(df) {", "  df <- df[!is.na(df$amount), , drop = FALSE]", "  df", "}"].join(
  "\n"
);

const rWrapped = [
  "base::evalq({",
  "  clean_data <- function(df) {",
  "    df <- df[!is.na(df$amount), , drop = FALSE]",
  "    df",
  "  }",
  "",
  "  result_df <- clean_data(source_df)",
  "}, envir = caller_env)",
  ""
].join("\n");

describe("clean_data block recognition", () => {
  it("extracts Python and R clean_data functions without adding comments", () => {
    const python = extractCleanDataBlock(pythonCode, "python");
    expect(python).toMatchObject({
      language: "python",
      startLine: 0,
      endLine: 5,
      indentation: ""
    });
    expect(python?.canonicalText).toBe(pythonCode);
    const r = extractCleanDataBlock(rStandalone);
    expect(r).toMatchObject({
      language: "r",
      startLine: 0,
      endLine: 4,
      indentation: ""
    });
    expect(r?.canonicalText).toBe(`${rStandalone}\n`);
  });

  it("canonicalizes generated R wrapper indentation to the same standalone block", () => {
    const standalone = extractCleanDataBlock(rStandalone, "r")!;
    const wrappedBlocks = scanCleanDataBlocks(rWrapped, "r");
    expect(wrappedBlocks).toHaveLength(1);
    expect(wrappedBlocks[0]).toMatchObject({ startLine: 1, endLine: 5, indentation: "  " });
    expect(wrappedBlocks[0]!.canonicalText).toBe(standalone.canonicalText);
    expect(canonicalCleanDataLines(rStandalone)).toEqual(canonicalCleanDataLines(wrappedBlocks[0]!.text));
  });

  it("recognizes an explicit relative recipe comment immediately above a block", () => {
    const source = [
      "# openwrangler:recipe=recipes/orders.owplan.json",
      "def clean_data(df):",
      "    return df",
      ""
    ].join("\n");
    const [block] = scanCleanDataBlocks(source, "python");
    expect(block).toMatchObject({
      startLine: 1,
      endLine: 3,
      recipeReference: { relativePath: "recipes/orders.owplan.json", line: 0 }
    });
  });

  it.each([
    "# openwrangler:recipe=/absolute.owplan.json",
    "# openwrangler:recipe=../escape.owplan.json",
    "# openwrangler:recipe=recipes\\orders.owplan.json",
    "# openwrangler:recipe=recipes/orders.json",
    "# openwrangler:recipe=recipes/./orders.owplan.json"
  ])("ignores an unsafe or non-recipe comment %s", (comment) => {
    const source = [comment, "def clean_data(df):", "    return df", ""].join("\n");
    const [block] = scanCleanDataBlocks(source, "python");
    expect(block?.recipeReference).toBeUndefined();
  });

  it("handles braces, strings, comments, and nested functions in R", () => {
    const source = [
      "clean_data <- function(df) {",
      "  # } comment does not close the function",
      '  text <- "}"',
      "  if (nrow(df) > 0) {",
      "    df <- df[1, , drop = FALSE]",
      "  }",
      "  df",
      "}",
      "",
      "print('outside')"
    ].join("\n");
    const [block] = scanCleanDataBlocks(source, "r");
    expect(block).toMatchObject({ startLine: 0, endLine: 8 });
    expect(block?.text).not.toContain("print('outside')");
  });

  it("ignores unclosed generated functions and multiple blocks for extraction", () => {
    expect(scanCleanDataBlocks("def clean_data(df):\n    return df\n", "r")).toEqual([]);
    expect(extractCleanDataBlock(`${pythonCode}\n${pythonCode}`, "python")).toBeUndefined();
  });
});

describe("safe clean_data block replacement", () => {
  it("updates a Python block in place and preserves surrounding code and line endings", () => {
    const source = `import pandas as pd\r\n\r\n${pythonCode.replaceAll("\n", "\r\n")}\r\nprint("done")\r\n`;
    const block = scanCleanDataBlocks(source, "python")[0]!;
    const replacement = [
      "def clean_data(df):",
      "    # Filter rows",
      '    df = df[df["amount"] > 10]',
      "    return df",
      ""
    ].join("\n");
    const result = replaceCleanDataBlock(source, block, replacement, "python");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toContain('print("done")\r\n');
    expect(result.text).toContain("import pandas as pd\r\n");
    expect(result.text).toContain('df = df[df["amount"] > 10]\r\n');
    expect(result.text.replaceAll("\r\n", "")).not.toContain("\n");
    expect(result.replacementBlockText.endsWith("\r\n")).toBe(true);
  });

  it("updates an indented R wrapper block and preserves wrapper indentation", () => {
    const block = scanCleanDataBlocks(rWrapped, "r")[0]!;
    const replacement = `${rStandalone.replace("!is.na(df$amount)", "df$amount > 5")}\n`;
    const result = replaceCleanDataBlock(rWrapped, block, replacement, "r");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.replacementBlockText).toContain("  clean_data <- function(df) {");
    expect(result.replacementBlockText).toContain("    df <- df[df$amount > 5, , drop = FALSE]");
    expect(result.replacementBlockText).toContain("  }");
    expect(result.text).toContain("  result_df <- clean_data(source_df)");
    expect(result.text.startsWith("base::evalq({\n")).toBe(true);
  });

  it("fails closed when the expected block changed, disappeared, or is ambiguous", () => {
    const source = `const before = 1;\n${pythonCode}`;
    const block = scanCleanDataBlocks(source, "python")[0]!;
    const edited = source.replace("return df", "return df.head(1)");
    expect(replaceCleanDataBlock(edited, block, "def clean_data(df):\n    return df\n", "python")).toEqual({
      ok: false,
      reason: "missing"
    });
    expect(replaceCleanDataBlock("print('other')\n", block, "def clean_data(df):\n    return df\n", "python")).toEqual({
      ok: false,
      reason: "missing"
    });
    const duplicated = `${pythonCode}\n${pythonCode}`;
    const duplicateBlock = scanCleanDataBlocks(duplicated, "python")[0]!;
    expect(replaceCleanDataBlock(duplicated, duplicateBlock, "def clean_data(df):\n    return df\n", "python")).toEqual(
      {
        ok: false,
        reason: "ambiguous"
      }
    );
    expect(replaceCleanDataBlock(source, block, "", "python")).toEqual({
      ok: false,
      reason: "invalid-replacement"
    });
  });

  it("updates a block even after unrelated lines shift its line number", () => {
    const source = `# header\n\n${pythonCode}`;
    const block = scanCleanDataBlocks(source, "python")[0]!;
    const shifted = `# extra header\n\n${source}`;
    const result = replaceCleanDataBlock(shifted, block, "def clean_data(df):\n    return df.dropna()\n", "python");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe(`# extra header\n\n# header\n\ndef clean_data(df):\n    return df.dropna()\n`);
  });
});
