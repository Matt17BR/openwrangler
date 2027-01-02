import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import * as vscode from "vscode";
import type { SessionSource } from "../../shared/protocol";
import { formatQuickPickName } from "../quickPickName";
import { fileCompressionSuffix, normalizedFileExtension } from "./fileExtensions";
import { detectedImportOptionsFromSample, IMPORT_DETECTION_READ_BYTES } from "./importDetection";

type ImportOptions = NonNullable<SessionSource["importOptions"]>;

interface ValuePick<T> extends vscode.QuickPickItem {
  readonly value: T;
}

interface DelimiterPick extends ValuePick<string> {
  readonly custom?: boolean;
}

type ExcelSheetMode = "name" | "index";

type ExcelSheetModePick = ValuePick<ExcelSheetMode>;

type ExcelSheetPick = ValuePick<string>;

export function defaultImportOptions(uri: vscode.Uri): ImportOptions | undefined {
  const extension = normalizedFileExtension(uri.fsPath);
  if (extension === ".csv" || extension === ".tsv") {
    return {
      delimiter: extension === ".tsv" ? "\t" : ",",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    };
  }
  if (extension === ".xlsx" || extension === ".xls") return { sheetIndex: 0 };
  return undefined;
}

async function readGzipSample(filePath: string, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let collected = 0;
    let settled = false;
    const fileStream = createReadStream(filePath);
    const gunzip = createGunzip();
    const finish = (buffer: Buffer): void => {
      if (settled) return;
      settled = true;
      fileStream.destroy();
      gunzip.destroy();
      resolve(buffer);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      fileStream.destroy();
      gunzip.destroy();
      reject(error);
    };
    gunzip.on("data", (chunk: Buffer) => {
      const remaining = maxBytes - collected;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      collected += slice.length;
      if (collected >= maxBytes) finish(Buffer.concat(chunks, collected));
    });
    gunzip.on("end", () => finish(Buffer.concat(chunks, collected)));
    gunzip.on("error", fail);
    fileStream.on("error", fail);
    fileStream.pipe(gunzip);
  });
}

export async function detectImportOptions(uri: vscode.Uri): Promise<ImportOptions | undefined> {
  const defaults = defaultImportOptions(uri);
  if (!defaults || (uri.scheme !== "file" && uri.scheme !== "vscode-remote")) return defaults;
  const extension = normalizedFileExtension(uri.fsPath);
  if (extension !== ".csv" && extension !== ".tsv") return defaults;
  const compression = fileCompressionSuffix(uri.fsPath);
  if (compression === ".zst") return defaults;
  if (compression === ".gz") {
    try {
      const sample = await readGzipSample(uri.fsPath, IMPORT_DETECTION_READ_BYTES);
      return detectedImportOptionsFromSample(uri.fsPath.slice(0, -3), sample);
    } catch {
      return defaults;
    }
  }

  let handle;
  try {
    handle = await open(uri.fsPath, "r");
    const sample = Buffer.allocUnsafe(IMPORT_DETECTION_READ_BYTES);
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
    return detectedImportOptionsFromSample(uri.fsPath, sample.subarray(0, bytesRead));
  } catch {
    return defaults;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function promptImportOptions(
  uri: vscode.Uri,
  currentImportOptions?: ImportOptions,
  cancellation?: vscode.CancellationToken,
  sheetNames?: readonly string[]
): Promise<ImportOptions | undefined> {
  ensureNotCancelled(cancellation);
  const defaults = defaultImportOptions(uri);
  if (!defaults) return undefined;
  const extension = normalizedFileExtension(uri.fsPath);
  await focusActiveEditorGroupBeforeImportPrompt();
  ensureNotCancelled(cancellation);
  const prompts = new ImportPrompts(cancellation);
  try {
    if (extension === ".xlsx" || extension === ".xls") {
      const result = await promptExcelImportOptions(prompts, currentImportOptions, cancellation, sheetNames);
      prompts.ensureNotCancelled();
      return result;
    }

    const currentDelimiter = validCharacter(currentImportOptions?.delimiter) ?? defaults.delimiter ?? ",";
    const delimiterChoice = await prompts.pick(delimiterChoices(currentDelimiter), {
      title: "Delimiter",
      placeHolder: "Choose the field delimiter",
      ignoreFocusOut: true
    });
    ensureNotCancelled(cancellation);
    if (!delimiterChoice) throw new ImportCancelledError();
    const delimiter =
      delimiterChoice.custom === true
        ? await prompts.input({
            title: "Custom delimiter",
            prompt: "Enter exactly one character.",
            value: currentDelimiter,
            validateInput: validateCharacter,
            ignoreFocusOut: true
          })
        : delimiterChoice.value;
    ensureNotCancelled(cancellation);
    if (delimiter === undefined) throw new ImportCancelledError();
    if (validateCharacter(delimiter)) throw new Error("Expected a one-character delimiter.");

    const currentEncoding = nonBlank(currentImportOptions?.encoding) ?? nonBlank(defaults.encoding) ?? "utf-8";
    const encodingChoice = await prompts.pick(
      valueChoices(
        ["utf-8", "utf8-lossy", "utf-16le", "utf-16be", "iso-8859-1", "windows-1252"],
        currentEncoding,
        (value) => value
      ),
      {
        title: "Text encoding",
        placeHolder: "Choose the source encoding",
        ignoreFocusOut: true
      }
    );
    ensureNotCancelled(cancellation);
    if (!encodingChoice) throw new ImportCancelledError();

    const currentHasHeader = currentImportOptions?.hasHeader ?? defaults.hasHeader ?? true;
    const header = await prompts.pick(
      valueChoices(
        [
          { label: "First row contains column names", value: true },
          { label: "Generate column names", value: false }
        ],
        currentHasHeader
      ),
      { title: "Header row", ignoreFocusOut: true }
    );
    ensureNotCancelled(cancellation);
    if (!header) throw new ImportCancelledError();

    const currentQuoteChar = validCharacter(currentImportOptions?.quoteChar) ?? defaults.quoteChar ?? '"';
    const quoteChar = await prompts.input({
      title: "Quote character",
      value: currentQuoteChar,
      validateInput: validateCharacter,
      ignoreFocusOut: true
    });
    ensureNotCancelled(cancellation);
    if (quoteChar === undefined) throw new ImportCancelledError();
    if (validateCharacter(quoteChar)) throw new Error("Expected a one-character quote character.");
    const currentLineEnding = currentImportOptions?.lineEnding;
    const lineEnding = await prompts.pick(
      valueChoices(
        [
          { label: "LF or CRLF", value: "lf" as const },
          { label: "CR", value: "cr" as const }
        ],
        currentLineEnding ?? "lf"
      ),
      { title: "Line ending", ignoreFocusOut: true }
    );
    ensureNotCancelled(cancellation);
    if (!lineEnding) throw new ImportCancelledError();
    prompts.ensureNotCancelled();
    return {
      delimiter,
      encoding: encodingChoice.value,
      quoteChar,
      hasHeader: header.value,
      ...(currentLineEnding !== undefined || lineEnding.value === "cr" ? { lineEnding: lineEnding.value } : {}),
      ...(currentImportOptions?.skipRows !== undefined ? { skipRows: currentImportOptions.skipRows } : {}),
      ...(currentImportOptions?.decimalSeparator !== undefined && currentImportOptions.decimalSeparator !== delimiter
        ? { decimalSeparator: currentImportOptions.decimalSeparator }
        : {}),
      ...(currentImportOptions?.naValues !== undefined ? { naValues: [...currentImportOptions.naValues] } : {}),
      ...(currentImportOptions?.commentPrefix !== undefined
        ? { commentPrefix: currentImportOptions.commentPrefix }
        : {}),
      ...(currentImportOptions?.rowLimit !== undefined ? { rowLimit: currentImportOptions.rowLimit } : {})
    };
  } finally {
    prompts.dispose();
  }
}

export class ImportCancelledError extends Error {}

async function promptExcelImportOptions(
  prompts: ImportPrompts,
  currentImportOptions?: ImportOptions,
  cancellation?: vscode.CancellationToken,
  sheetNames?: readonly string[]
): Promise<ImportOptions> {
  const availableSheets = validExcelSheetNames(sheetNames);
  if (availableSheets) {
    const currentSheetName = currentImportOptions?.sheetName || undefined;
    const currentIndex = validSheetIndex(currentImportOptions?.sheetIndex) ? currentImportOptions.sheetIndex : 0;
    const current =
      (currentSheetName !== undefined && availableSheets.includes(currentSheetName)
        ? currentSheetName
        : availableSheets[currentIndex]) ?? availableSheets[0]!;
    const sheet = await prompts.pick(excelSheetChoices(availableSheets, current), {
      title: "Excel sheet",
      placeHolder: "Choose a worksheet. Search shown names (special names use JSON escapes).",
      ignoreFocusOut: true
    });
    ensureNotCancelled(cancellation);
    if (!sheet) throw new ImportCancelledError();
    return { sheetName: sheet.value };
  }

  const currentSheetName = currentImportOptions?.sheetName || undefined;
  const currentSheetIndex = validSheetIndex(currentImportOptions?.sheetIndex) ? currentImportOptions.sheetIndex : 0;
  const currentMode: ExcelSheetMode = currentSheetName === undefined ? "index" : "name";
  const mode = await prompts.pick(excelSheetModeChoices(currentMode, currentSheetName, currentSheetIndex), {
    title: "Excel sheet",
    placeHolder: "Choose how to identify the worksheet (special names use JSON escapes).",
    ignoreFocusOut: true
  });
  ensureNotCancelled(cancellation);
  if (!mode) throw new ImportCancelledError();

  if (mode.value === "name") {
    const sheetName = await prompts.input({
      title: "Excel sheet name",
      prompt: "Enter the exact worksheet name. Numeric names remain names.",
      value: currentMode === "name" ? currentSheetName : "",
      validateInput: validateSheetName,
      ignoreFocusOut: true
    });
    ensureNotCancelled(cancellation);
    if (sheetName === undefined) throw new ImportCancelledError();
    if (validateSheetName(sheetName)) throw new Error("Expected a non-empty Excel sheet name.");
    return { sheetName };
  }

  const sheetIndex = await prompts.input({
    title: "Excel sheet index",
    prompt: "Enter a zero-based worksheet index.",
    value: currentMode === "index" ? String(currentSheetIndex) : "0",
    validateInput: validateSheetIndex,
    ignoreFocusOut: true
  });
  ensureNotCancelled(cancellation);
  if (sheetIndex === undefined) throw new ImportCancelledError();
  if (validateSheetIndex(sheetIndex)) throw new Error("Expected a non-negative, zero-based Excel sheet index.");
  return { sheetIndex: Number(sheetIndex) };
}

class ImportPrompts {
  private current: vscode.Disposable | undefined;
  private cancelled = false;

  constructor(private readonly cancellation?: vscode.CancellationToken) {}

  ensureNotCancelled(): void {
    ensureNotCancelled(this.cancellation);
    if (this.cancelled) throw new ImportCancelledError();
  }

  pick<T extends vscode.QuickPickItem>(items: readonly T[], options: vscode.QuickPickOptions): Promise<T> {
    this.ensureNotCancelled();
    const input = vscode.window.createQuickPick<T>();
    return this.show<T>(input, (accept) => {
      input.items = items;
      input.title = options.title;
      input.placeholder = options.placeHolder;
      input.ignoreFocusOut = options.ignoreFocusOut ?? false;
      return [
        input.onDidAccept(() => {
          const selected = input.selectedItems[0];
          if (selected) accept(selected);
        }),
        input.onDidChangeSelection((items) => {
          const selected = items[0];
          if (selected) accept(selected);
        })
      ];
    });
  }

  input(
    options: Omit<vscode.InputBoxOptions, "validateInput"> & { validateInput: (value: string) => string | undefined }
  ): Promise<string> {
    this.ensureNotCancelled();
    const input = vscode.window.createInputBox();
    const validate = (value: string) => {
      input.validationMessage = options.validateInput(value);
      return input.validationMessage === undefined;
    };
    return this.show<string>(input, (accept) => {
      input.title = options.title;
      input.prompt = options.prompt;
      input.value = options.value ?? "";
      input.ignoreFocusOut = options.ignoreFocusOut ?? false;
      return [
        input.onDidChangeValue(validate),
        input.onDidAccept(() => {
          const value = input.value;
          if (validate(value)) accept(value);
        })
      ];
    });
  }

  dispose(): void {
    const current = this.current;
    this.current = undefined;
    current?.dispose();
  }

  private show<T>(
    input: vscode.QuickInput,
    subscribe: (accept: (value: T) => void) => vscode.Disposable[]
  ): Promise<T> {
    const previous = this.current;
    const listeners: vscode.Disposable[] = [];
    const current = {
      dispose: () => {
        for (const listener of listeners) listener.dispose();
        input.dispose();
      }
    };
    this.current = current;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cancel = () => {
        if (this.current !== current) return;
        this.cancelled = true;
        if (!settled) {
          settled = true;
          reject(new ImportCancelledError());
        }
      };
      try {
        listeners.push(input.onDidHide(cancel));
        if (this.cancellation) listeners.push(this.cancellation.onCancellationRequested(cancel));
        listeners.push(
          ...subscribe((value) => {
            if (settled || this.current !== current) return;
            settled = true;
            resolve(value);
          })
        );
        this.ensureNotCancelled();
        // Switching the native controller keeps Quick Input visible. Disposing
        // the previous input first would restore focus to its launching editor.
        input.show();
      } catch (error) {
        reject(error);
      } finally {
        previous?.dispose();
      }
    });
  }
}

async function focusActiveEditorGroupBeforeImportPrompt(): Promise<void> {
  try {
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  } catch {
    // Experimental forks may not expose this workbench command. Their native
    // active-editor focus behavior remains the fallback.
  }
}

function excelSheetChoices(sheetNames: readonly string[], current: string): ExcelSheetPick[] {
  const choices = sheetNames.map((sheetName, index): ExcelSheetPick => ({
    label: formatQuickPickName(sheetName),
    description: sheetName === current ? "Current" : undefined,
    detail: `Worksheet ${index + 1} of ${sheetNames.length}`,
    value: sheetName
  }));
  return promoteCurrent(choices, current);
}

function excelSheetModeChoices(
  currentMode: ExcelSheetMode,
  currentSheetName: string | undefined,
  currentSheetIndex: number
): ExcelSheetModePick[] {
  const choices: ExcelSheetModePick[] = [
    {
      label: "Sheet name",
      description: "Exact worksheet name",
      detail:
        currentMode === "name" && currentSheetName !== undefined
          ? `Current: ${formatQuickPickName(currentSheetName)}`
          : undefined,
      value: "name"
    },
    {
      label: "Sheet index",
      description: "Zero-based worksheet position",
      detail: currentMode === "index" ? `Current: ${currentSheetIndex}` : undefined,
      value: "index"
    }
  ];
  return promoteCurrent(choices, currentMode);
}

function delimiterChoices(current: string): DelimiterPick[] {
  const known: DelimiterPick[] = [
    { label: "Comma", value: "," },
    { label: "Tab", value: "\t" },
    { label: "Semicolon", value: ";" },
    { label: "Pipe", value: "|" }
  ];
  const currentKnown = known.find((choice) => choice.value === current);
  const currentChoice: DelimiterPick = currentKnown
    ? { ...currentKnown, description: "Current" }
    : {
        label: `Current: ${displayCharacter(current)}`,
        description: "Custom delimiter",
        value: current
      };
  return [
    currentChoice,
    ...known.filter((choice) => choice.value !== current),
    { label: "Custom…", value: current, custom: true }
  ];
}

function valueChoices<T>(
  choices: readonly ValuePick<T>[] | readonly T[],
  current: T,
  label: (value: T) => string = String
): ValuePick<T>[] {
  const normalized: ValuePick<T>[] = choices.map((choice) =>
    typeof choice === "object" && choice !== null && "value" in choice
      ? (choice as ValuePick<T>)
      : { label: label(choice as T), value: choice as T }
  );
  const existing = normalized.find((choice) => Object.is(choice.value, current));
  const currentChoice: ValuePick<T> = existing
    ? { ...existing, description: "Current" }
    : { label: label(current), description: "Current", value: current };
  return [currentChoice, ...normalized.filter((choice) => !Object.is(choice.value, current))];
}

function promoteCurrent<T>(choices: readonly ValuePick<T>[], current: T): ValuePick<T>[] {
  const selected = choices.find((choice) => Object.is(choice.value, current));
  if (!selected) return [...choices];
  return [selected, ...choices.filter((choice) => choice !== selected)];
}

function validateSheetName(value: string): string | undefined {
  return value.length > 0 ? undefined : "Enter a non-empty sheet name.";
}

function validateSheetIndex(value: string): string | undefined {
  if (!/^(0|[1-9]\d*)$/.test(value)) return "Enter a non-negative whole number.";
  return Number.isSafeInteger(Number(value)) ? undefined : "Enter a smaller sheet index.";
}

function validateCharacter(value: string): string | undefined {
  return Array.from(value).length === 1 ? undefined : "Enter one character.";
}

function validCharacter(value: string | undefined): string | undefined {
  return value !== undefined && validateCharacter(value) === undefined ? value : undefined;
}

function validSheetIndex(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validExcelSheetNames(values: readonly string[] | undefined): readonly string[] | undefined {
  if (!values || values.length < 1 || values.length > 4_096) return undefined;
  const seen = new Set<string>();
  for (const value of values) {
    if (value.length === 0 || seen.has(value)) return undefined;
    seen.add(value);
  }
  return values;
}

function nonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function displayCharacter(value: string): string {
  if (value === "\t") return "Tab";
  if (value === " ") return "Space";
  return value;
}

function ensureNotCancelled(cancellation?: vscode.CancellationToken): void {
  if (cancellation?.isCancellationRequested) throw new ImportCancelledError();
}
