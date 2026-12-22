import { describe, expect, it } from "vitest";
import { isRLibrary, rLibraries, rLibraryLabel, type DataBackend, type RLibrary } from "../shared/protocol";
import {
  CODE_PREVIEW_MAX_UTF8_BYTES,
  canonicalizeCodePreviewText,
  isCanonicalCodePreviewText,
  isValidCodePreviewText
} from "../shared/codePreviewLimits";
import {
  codeDialectLanguageLabel,
  isRuntimeIdentity,
  runtimeIdentityForDataBackend,
  runtimeIdentityForSessionMetadata,
  type RuntimeIdentity
} from "../shared/runtimeIdentity";

type PythonDataBackend = Exclude<DataBackend, "r">;

const identities: Readonly<Record<PythonDataBackend, RuntimeIdentity>> = {
  polars: { runtimeLanguage: "python", dataframeFlavor: "polars", codeDialect: "python.polars" },
  duckdb: { runtimeLanguage: "python", dataframeFlavor: "duckdb", codeDialect: "python.duckdb" },
  pandas: { runtimeLanguage: "python", dataframeFlavor: "pandas", codeDialect: "python.pandas" },
  pyspark: { runtimeLanguage: "python", dataframeFlavor: "pyspark", codeDialect: null }
};

describe("host runtime identity", () => {
  it.each(Object.entries(identities) as Array<[PythonDataBackend, RuntimeIdentity]>)(
    "maps the confirmed %s backend without changing its engine identity",
    (backend, expected) => {
      const actual = runtimeIdentityForDataBackend(backend);

      expect(actual).toEqual(expected);
      expect(isRuntimeIdentity(actual)).toBe(true);
      expect(Object.isFrozen(actual)).toBe(true);
    }
  );

  it.each(
    rLibraries.flatMap((rLibrary) =>
      (["r.data.frame", "r.tibble", "r.data.table"] as const).map(
        (rDataframeFlavor) => [rLibrary, rDataframeFlavor] as const
      )
    )
  )("keeps the %s library separate from native %s frames", (rLibrary, rDataframeFlavor) => {
    const actual = runtimeIdentityForSessionMetadata({ backend: "r", rDataframeFlavor, rLibrary });
    expect(actual).toEqual({ runtimeLanguage: "r", dataframeFlavor: rDataframeFlavor, codeDialect: `r.${rLibrary}` });
    expect(isRuntimeIdentity(actual)).toBe(true);
    expect(codeDialectLanguageLabel(actual.codeDialect)).toBe("R");
  });

  it("labels only the canonical R cleaning libraries", () => {
    expect(rLibraries.map(rLibraryLabel)).toEqual(["base", "dplyr", "data.table", "collapse"]);
    for (const library of rLibraries) expect(isRLibrary(library)).toBe(true);
    for (const invalid of [undefined, null, "", "R", "r.base", "tidyverse", "data.frame", "DPLYR", 0]) {
      expect(isRLibrary(invalid)).toBe(false);
    }
  });

  it("rejects R metadata without an exact dataframe flavor", () => {
    expect(() => runtimeIdentityForSessionMetadata({ backend: "r" })).toThrow(
      "An R session must identify its native dataframe flavor"
    );
  });

  it.each([undefined, null, "", "r.base", "tidyverse", "data.frame", "DPLYR"])(
    "rejects R metadata without a confirmed cleaning library: %j",
    (rLibrary) => {
      expect(() =>
        runtimeIdentityForSessionMetadata({
          backend: "r",
          rDataframeFlavor: "r.tibble",
          rLibrary: rLibrary as RLibrary
        })
      ).toThrow("An R session must identify its confirmed cleaning library");
    }
  );

  it("does not derive an identity from an unresolved automatic backend", () => {
    expect(() => runtimeIdentityForDataBackend("auto" as PythonDataBackend)).toThrow(
      "Unsupported confirmed dataframe backend: auto"
    );
  });

  it("derives one user-facing language label from each generated-code dialect", () => {
    expect(codeDialectLanguageLabel("python.pandas")).toBe("Python");
    expect(codeDialectLanguageLabel("python.polars")).toBe("Python");
    expect(codeDialectLanguageLabel("python.duckdb")).toBe("Python");
    expect(codeDialectLanguageLabel("r.base")).toBe("R");
    expect(codeDialectLanguageLabel(null)).toBeUndefined();
  });

  it.each([
    null,
    {},
    { runtimeLanguage: "python", dataframeFlavor: "polars", codeDialect: "python.polars", extra: true },
    { runtimeLanguage: "python", dataframeFlavor: "polars", codeDialect: "python.pandas" },
    { runtimeLanguage: "python", dataframeFlavor: "pyspark", codeDialect: "python.polars" },
    { runtimeLanguage: "python", dataframeFlavor: "pandas", codeDialect: null },
    { runtimeLanguage: "r", dataframeFlavor: "r.tibble", codeDialect: null },
    { runtimeLanguage: "r", dataframeFlavor: "r.data.frame", codeDialect: "python.pandas" },
    { runtimeLanguage: "r", dataframeFlavor: "r.data.frame", codeDialect: "r.tidyverse" },
    { runtimeLanguage: "r", dataframeFlavor: "r.data.frame", codeDialect: "r.data.frame" },
    { runtimeLanguage: "python", dataframeFlavor: "pandas", codeDialect: "r.dplyr" },
    { runtimeLanguage: "python", dataframeFlavor: "r.data.table", codeDialect: "r.base" },
    { runtimeLanguage: "python", dataframeFlavor: "auto", codeDialect: "python.pandas" }
  ])("rejects a malformed or inconsistent identity: %j", (candidate) => {
    expect(isRuntimeIdentity(candidate)).toBe(false);
  });
});

describe("Code Preview text limits", () => {
  it.each([
    ["ASCII at limit", "abcd", 4, true],
    ["ASCII over limit", "abcde", 4, false],
    ["two-byte text at limit", "éé", 4, true],
    ["two-byte text over limit", "ééa", 4, false],
    ["three-byte text at limit", "€", 3, true],
    ["three-byte text over limit", "€a", 3, false],
    ["astral text at limit", "🧪", 4, true],
    ["astral text over limit", "🧪a", 4, false],
    ["mixed text at limit", "aé€🧪", 10, true],
    ["mixed text over limit", "aé€🧪a", 10, false],
    ["terminal high surrogate", "\ud800", 4, false],
    ["lone low surrogate", "\udc00", 4, false],
    ["interrupted surrogate pair", "before\ud800after", 64, false]
  ])("validates %s", (_label, code, maximumUtf8Bytes, expected) => {
    expect(isValidCodePreviewText(code, maximumUtf8Bytes)).toBe(expected);
  });

  it.each([
    ["CRLF", "first\r\nsecond\r\n", "first\nsecond\n"],
    ["bare CR", "first\rsecond\r", "first\nsecond\n"]
  ])("canonicalizes %s Code Preview text", (_label, source, expected) => {
    expect(canonicalizeCodePreviewText(source)).toBe(expected);
    expect(isCanonicalCodePreviewText(source)).toBe(false);
    expect(isCanonicalCodePreviewText(expected)).toBe(true);
  });

  it("enforces the generated-code ceiling", () => {
    expect(isCanonicalCodePreviewText("a".repeat(CODE_PREVIEW_MAX_UTF8_BYTES + 1))).toBe(false);
  });
});
