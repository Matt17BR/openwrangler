import { describe, expect, it } from "vitest";
import type { ByExampleProgram, ByExampleTransformStep, ColumnReference } from "../shared/protocol";
import {
  byExampleProgramSummary,
  byExampleProgramSummaryTokens,
  byExampleStepSummary
} from "../shared/byExampleSummary";

const column = (name: string): ColumnReference => ({ id: `c:${name}`, name });
const columnProgram = (name: string): ByExampleProgram => ({ kind: "column", column: column(name) });

describe("byExampleProgramSummary", () => {
  it("describes columns and scalar literals", () => {
    expect(byExampleProgramSummary(columnProgram("region"))).toBe("region");
    expect(byExampleProgramSummary({ kind: "literal", value: null })).toBe("null");
    expect(byExampleProgramSummary({ kind: "literal", value: true })).toBe("true");
    expect(byExampleProgramSummary({ kind: "literal", value: 42 })).toBe("42");
    expect(byExampleProgramSummary({ kind: "literal", value: 1.5 })).toBe("1.5");
    expect(byExampleProgramSummary({ kind: "literal", value: "DE" })).toBe('"DE"');
  });

  it("describes slicing with explicit and open-ended bounds", () => {
    expect(byExampleProgramSummary({ kind: "slice", input: columnProgram("code"), start: 0, stop: 3 })).toBe(
      "characters 1 to 3 of code"
    );
    expect(byExampleProgramSummary({ kind: "slice", input: columnProgram("code"), start: 2, stop: null })).toBe(
      "characters from position 3 to the end of code"
    );
    expect(byExampleProgramSummary({ kind: "slice", input: columnProgram("code"), start: 0 })).toBe(
      "all characters of code"
    );
    expect(byExampleProgramSummary({ kind: "slice", input: columnProgram("code"), start: 2, stop: 2 })).toBe(
      "no characters from code"
    );
  });

  it("describes splitting, concatenation, regex, casing, datetime formatting, and arithmetic", () => {
    expect(byExampleProgramSummary({ kind: "split", input: columnProgram("code"), delimiter: "-", index: 1 })).toBe(
      'split code on "-" and take part 2'
    );
    expect(
      byExampleProgramSummary({
        kind: "concat",
        parts: [columnProgram("first"), { kind: "literal", value: "-" }, columnProgram("last")]
      })
    ).toBe('combine first, "-", and last');
    expect(
      byExampleProgramSummary({
        kind: "regexExtract",
        input: columnProgram("raw"),
        pattern: "(\\d+)",
        group: 1
      })
    ).toBe('extract group 1 from raw with regex "(\\\\d+)"');
    expect(
      byExampleProgramSummary({
        kind: "regexReplace",
        input: columnProgram("raw"),
        pattern: "x",
        replacement: "y"
      })
    ).toBe('replace regex "x" with "y" in raw');
    expect(byExampleProgramSummary({ kind: "case", style: "lower", input: columnProgram("name") })).toBe(
      "lowercase name"
    );
    expect(byExampleProgramSummary({ kind: "case", style: "upper", input: columnProgram("name") })).toBe(
      "uppercase name"
    );
    expect(byExampleProgramSummary({ kind: "case", style: "capitalize", input: columnProgram("name") })).toBe(
      "capitalize name"
    );
    expect(
      byExampleProgramSummary({
        kind: "datetimeFormat",
        input: columnProgram("date"),
        inputFormat: "%Y-%m-%d",
        outputFormat: "%d/%m/%Y"
      })
    ).toBe('reformat date from "%Y-%m-%d" to "%d/%m/%Y"');
    expect(
      byExampleProgramSummary({
        kind: "arithmetic",
        left: {
          kind: "arithmetic",
          left: columnProgram("price"),
          operator: "add",
          right: columnProgram("shipping")
        },
        operator: "multiply",
        right: { kind: "literal", value: 1.2 }
      })
    ).toBe("(price + shipping) * 1.2");
  });

  it("returns structured column tokens without markdown delimiters", () => {
    expect(byExampleProgramSummaryTokens(columnProgram("region"))).toEqual([{ kind: "column", name: "region" }]);
    expect(
      byExampleProgramSummaryTokens({ kind: "split", input: columnProgram("code"), delimiter: "-", index: 1 })
    ).toEqual([
      { kind: "text", text: "split " },
      { kind: "column", name: "code" },
      { kind: "text", text: ' on "-" and take part 2' }
    ]);
  });

  it("returns undefined for saved by-example steps without a normalized program", () => {
    const step = {
      id: "step-1",
      kind: "byExample",
      params: {
        sourceColumns: [column("code")],
        newColumn: "result",
        examples: [
          { inputs: ["a-b"], output: "b" },
          { inputs: ["c-d"], output: "d" }
        ]
      }
    } satisfies ByExampleTransformStep;
    expect(byExampleStepSummary(step)).toBeUndefined();
    const normalized = {
      ...step,
      params: {
        ...step.params,
        program: { kind: "split", input: columnProgram("code"), delimiter: "-", index: 1 }
      }
    } satisfies ByExampleTransformStep;
    expect(byExampleStepSummary(normalized)).toBe('split code on "-" and take part 2');
  });
});
