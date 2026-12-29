import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LookupFileState } from "../shared/lookupColumns";
import type { JsonScalar, SessionMetadata, TransformStep } from "../shared/protocol";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS } from "../shared/viewValueLimits";
import { operationCatalog } from "../shared/operations";
import { OperationBuilder } from "../webviews/operations/OperationBuilder";
import type { ByExampleSampleRow } from "../webviews/operations/byExampleModel";
import { publishLookupFileState } from "../webviews/operations/lookupFileChannel";
import { vscode } from "../webviews/vscodeApi";

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false,
    supportedOperations: operationCatalog.map(({ kind }) => kind)
  },
  shape: { rows: 2, columns: 2 },
  filteredShape: { rows: 2, columns: 2 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [
    { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
    { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true }
  ]
};

describe("OperationBuilder", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["new", "saved"] as const)("retains settings and catalog state while disclosing a %s operation", (entry) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const initialStep: TransformStep = {
      id: "rename-city",
      kind: "renameColumn",
      params: { column: { id: "c:0", name: "city" }, newName: "location" }
    };
    const props = {
      metadata,
      filterModel: metadata.filterModel,
      ...(entry === "saved"
        ? { initialStep, editInputSchema: metadata.schema }
        : { initialKind: "renameColumn" as const }),
      onClose: vi.fn(),
      onPreview: vi.fn(),
      onOperationChange: vi.fn()
    };
    const { rerender } = render(<OperationBuilder {...props} />);

    expect(screen.getByRole("combobox", { name: "Column" })).toHaveFocus();
    const name = screen.getByRole("textbox", { name: "New name" });
    name.focus();
    fireEvent.change(name, { target: { value: "retained name" } });
    rerender(<OperationBuilder {...props} previewError={{ kind: "renameColumn", message: "Preview failed" }} />);
    expect(name).toHaveFocus();
    expect(name).toHaveValue("retained name");

    const form = screen.getByRole("form", { name: "Operation settings" });
    const toggle = screen.getByRole("button", { name: "Choose operation" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const catalog = document.getElementById(toggle.getAttribute("aria-controls") ?? "")!;
    expect(catalog).not.toBeVisible();
    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(catalog).toBeVisible();
    const search = screen.getByRole("textbox", { name: "Search operations" });
    fireEvent.change(search, { target: { value: "column" } });
    catalog.scrollTop = 80;
    fireEvent.click(toggle);
    expect(catalog).not.toBeVisible();
    expect(search).toBeDisabled();
    expect(screen.getByRole("form", { name: "Operation settings" })).toBe(form);
    expect(name).toHaveValue("retained name");
    expect(screen.getByRole("alert")).toHaveTextContent("Preview failed");
    rerender(<OperationBuilder {...props} busy={true} />);
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(catalog).not.toHaveAttribute("tabindex");
    rerender(<OperationBuilder {...props} previewError={{ kind: "renameColumn", message: "Preview failed" }} />);
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveFocus();
    expect(search).toHaveValue("column");
    expect(catalog.scrollTop).toBe(80);
    expect(screen.getByRole("textbox", { name: "New name" })).toBe(name);
    expect(props.onOperationChange).not.toHaveBeenCalled();
    expect(props.onPreview).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: "" } });

    const sort = screen.getByRole("button", { name: /Sort rows/ });
    sort.focus();
    fireEvent.click(sort);
    expect(sort).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(props.onOperationChange).toHaveBeenCalledTimes(1);
    expect(props.onPreview).not.toHaveBeenCalled();
  });

  it("does not claim host focus when a preselected operation mounts or later becomes active", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const props = {
      metadata,
      filterModel: metadata.filterModel,
      initialKind: "renameColumn" as const,
      onClose: vi.fn(),
      onPreview: vi.fn()
    };
    const { rerender } = render(<OperationBuilder {...props} />);
    expect(focus).not.toHaveBeenCalled();
    hasFocus.mockReturnValue(true);
    rerender(<OperationBuilder {...props} previewError={{ kind: "renameColumn", message: "Preview failed" }} />);
    expect(focus).not.toHaveBeenCalled();
  });

  it("extracts ordered literal fields with the existing add, move and remove controls", () => {
    const onPreview = vi.fn();
    const struct = {
      id: "c:struct",
      name: "address",
      position: 2,
      rawType: "Struct",
      type: "struct",
      nullable: true
    } as const;
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: [...metadata.schema, struct] }}
        filterModel={metadata.filterModel}
        initialKind="extractStructFields"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const parent = screen.getByRole("combobox", { name: "Struct column" });
    expect(
      within(parent)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["address"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Field 1" }), { target: { value: "^a.*$" } });
    fireEvent.change(screen.getByRole("textbox", { name: "New column 1" }), { target: { value: " removed " } });
    fireEvent.click(screen.getByRole("button", { name: "Add field" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Field 2" }), { target: { value: "*" } });
    fireEvent.change(screen.getByRole("textbox", { name: "New column 2" }), { target: { value: " 城市 " } });
    const moveUp = screen.getByRole("button", { name: "Move field 2 up" });
    moveUp.focus();
    fireEvent.click(moveUp, { detail: 0 });
    const fields = screen.getByRole("group", { name: "Fields to extract" });
    expect(fields).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Field 1" })).toHaveValue("*");
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue(" 城市 ");
    expect(screen.getByRole("button", { name: "Move field 1 up" })).toBeDisabled();
    const moveDown = screen.getByRole("button", { name: "Move field 1 down" });
    moveDown.focus();
    fireEvent.click(moveDown, { detail: 0 });
    expect(fields).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Field 2" })).toHaveValue("*");
    expect(screen.getByRole("textbox", { name: "New column 2" })).toHaveValue(" 城市 ");
    expect(screen.getByRole("button", { name: "Move field 2 down" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove field 1" }));
    expect(screen.getByRole("button", { name: "Remove field 1" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add field" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Field 2" }), { target: { value: " literal.name " } });
    fireEvent.change(screen.getByRole("textbox", { name: "New column 2" }), { target: { value: "second" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "extractStructFields",
        params: {
          column: { id: struct.id, name: struct.name },
          fields: [
            { field: "*", newColumn: " 城市 " },
            { field: " literal.name ", newColumn: "second" }
          ]
        }
      },
      undefined
    );
  });

  it("keeps a date layout while editing and omits it for another target type", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="castColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.queryByRole("combobox", { name: "Input date format" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Target type" }), { target: { value: "datetime" } });
    const layout = screen.getByRole("combobox", { name: "Input date format" });
    expect(layout).toHaveValue("");
    fireEvent.change(layout, { target: { value: "DD/MM/YYYY" } });
    expect(layout).toHaveAccessibleDescription(/Invalid or out-of-range dates become missing/);
    const castColumns = () => within(screen.getByRole("group", { name: "Columns" }));
    fireEvent.click(castColumns().getByRole("checkbox", { name: "city" }));
    fireEvent.click(castColumns().getByRole("checkbox", { name: "sales" }));
    expect(screen.queryByRole("combobox", { name: "Input date format" })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("combobox", { name: "Target type" }))
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["Text", "Integer", "Float", "Boolean"]);
    fireEvent.click(castColumns().getByRole("checkbox", { name: "sales" }));
    fireEvent.click(castColumns().getByRole("checkbox", { name: "city" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Target type" }), { target: { value: "datetime" } });
    expect(screen.getByRole("combobox", { name: "Input date format" })).toHaveValue("DD/MM/YYYY");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "castColumn",
        params: { columns: [{ id: "c:0", name: "city" }], dtype: "datetime", inputFormat: "DD/MM/YYYY" }
      },
      undefined
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Target type" }), { target: { value: "date" } });
    expect(screen.queryByRole("combobox", { name: "Input date format" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      { id: expect.any(String), kind: "castColumn", params: { columns: [{ id: "c:0", name: "city" }], dtype: "date" } },
      undefined
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Target type" }), { target: { value: "datetime" } });
    expect(screen.getByRole("combobox", { name: "Input date format" })).toHaveValue("DD/MM/YYYY");
  });

  it("applies bulk text transforms across multiple columns in one step", () => {
    const onPreview = vi.fn();
    const bulkMetadata: SessionMetadata = {
      ...metadata,
      shape: { rows: 2, columns: 3 },
      filteredShape: { rows: 2, columns: 3 },
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true }
      ]
    };
    render(
      <OperationBuilder
        metadata={bulkMetadata}
        filterModel={metadata.filterModel}
        initialKind="lowerText"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const textColumns = () => within(screen.getByRole("group", { name: "Text columns" }));
    expect(textColumns().getByRole("checkbox", { name: "city" })).toBeChecked();
    expect(screen.getByLabelText("Output column (blank replaces in place)")).toBeInTheDocument();
    fireEvent.click(textColumns().getByRole("checkbox", { name: "region" }));
    expect(screen.queryByLabelText("Output column (blank replaces in place)")).not.toBeInTheDocument();
    expect(screen.getByText(/Each selected column is updated in place/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "lowerText",
        params: {
          columns: [
            { id: "c:0", name: "city" },
            { id: "c:2", name: "region" }
          ]
        }
      },
      undefined
    );

    fireEvent.click(textColumns().getByRole("checkbox", { name: "region" }));
    const output = screen.getByLabelText("Output column (blank replaces in place)");
    fireEvent.change(output, { target: { value: "city_lower" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "lowerText",
        params: { columns: [{ id: "c:0", name: "city" }], newColumn: "city_lower" }
      },
      undefined
    );
  });

  it("rounds multiple numeric columns in place in one step", () => {
    const onPreview = vi.fn();
    const numericMetadata: SessionMetadata = {
      ...metadata,
      shape: { rows: 2, columns: 3 },
      filteredShape: { rows: 2, columns: 3 },
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "units", position: 2, rawType: "Int64", type: "integer", nullable: true }
      ]
    };
    render(
      <OperationBuilder
        metadata={numericMetadata}
        filterModel={metadata.filterModel}
        initialKind="roundNumber"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const numericColumns = () => within(screen.getByRole("group", { name: "Numeric columns" }));
    fireEvent.click(numericColumns().getByRole("checkbox", { name: "units" }));
    fireEvent.change(screen.getByLabelText("Decimal places"), { target: { value: "2" } });
    expect(screen.queryByLabelText("Output column (blank replaces in place)")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "roundNumber",
        params: {
          columns: [
            { id: "c:1", name: "sales" },
            { id: "c:2", name: "units" }
          ],
          decimals: 2
        }
      },
      undefined
    );
  });

  it("restores a saved date layout against the step's text input schema", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "saved-date",
      kind: "castColumn",
      params: { columns: [{ id: "c:0", name: "city" }], dtype: "datetime", inputFormat: "MM/DD/YYYY" }
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: metadata.schema.map((column) =>
            column.id === "c:0" ? { ...column, type: "datetime", rawType: "Datetime" } : column
          )
        }}
        filterModel={metadata.filterModel}
        initialStep={initialStep}
        editInputSchema={metadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByRole("combobox", { name: "Target type" })).toHaveValue("datetime");
    expect(screen.getByRole("combobox", { name: "Input date format" })).toHaveValue("MM/DD/YYYY");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(initialStep, "saved-date");
  });

  it("exposes the complete deterministic operation catalog", () => {
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    for (const operation of operationCatalog) {
      expect(screen.getByText(operation.title, { selector: "strong" })).toBeInTheDocument();
    }

    expect(screen.getByRole("button", { name: "Choose operation" })).toHaveAttribute("aria-expanded", "true");
    const search = screen.getByRole("textbox", { name: "Search operations" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "formula" } });
    expect(screen.getByRole("textbox", { name: "Search operations" })).toHaveValue("formula");
    expect(search).toHaveFocus();
    expect(screen.getByText("Formula column", { selector: "strong" })).toBeInTheDocument();
    expect(screen.queryByText("Rename column", { selector: "strong" })).not.toBeInTheDocument();
  });

  it.each(["asc", "desc"] as const)("submits %s dense ranks from the exact selected numeric column", (direction) => {
    const onPreview = vi.fn();
    const columns = [
      metadata.schema[0],
      { ...metadata.schema[1], name: "value", type: "integer", rawType: "Int64" },
      { ...metadata.schema[1], id: "c:2", name: "value", position: 2 },
      { ...metadata.schema[1], id: "c:3", name: "exact", position: 3, type: "decimal", rawType: "Decimal" },
      { ...metadata.schema[1], id: "c:4", name: "flag", position: 4, type: "boolean", rawType: "Boolean" }
    ] satisfies SessionMetadata["schema"];
    const filterModel = {
      filters: [
        {
          column: "city",
          type: "string" as const,
          predicates: [{ kind: "predicate" as const, operator: "equals" as const, value: "Milan" }]
        }
      ],
      sort: [{ column: "city", direction: "desc" as const, nulls: "last" as const }]
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: columns,
          shape: { rows: 2, columns: columns.length },
          filteredShape: { rows: 1, columns: columns.length },
          filterModel
        }}
        filterModel={filterModel}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Search operations" }), { target: { value: "dense rank" } });
    fireEvent.click(screen.getByRole("button", { name: /Dense rank/ }));
    const column = screen.getByRole("combobox", { name: "Numeric column" }) as HTMLSelectElement;
    expect(Array.from(column.options, (option) => option.value)).toEqual(["c:1", "c:2", "c:3"]);
    expect(Array.from(column.options, (option) => option.text)).toEqual([
      "value, column 2",
      "value, column 3",
      "exact"
    ]);
    fireEvent.change(column, { target: { value: "c:2" } });
    expect(screen.getByRole("combobox", { name: "Direction" })).toHaveValue("asc");
    if (direction === "desc") fireEvent.change(screen.getByLabelText("Direction"), { target: { value: direction } });
    const output = screen.getByRole("textbox", { name: "New column" });
    expect(output).toHaveValue("rank");
    fireEvent.change(output, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(output, { target: { value: `rank_${direction}` } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "denseRank",
        params: { column: { id: "c:2", name: "value" }, direction, newColumn: `rank_${direction}` }
      },
      undefined
    );
  });

  it("previews and edits conditional text with an exact source and explicit missing result", () => {
    const onPreview = vi.fn();
    const duplicate = { ...metadata.schema[1], id: "c:2", name: "sales", position: 2, type: "integer" as const };
    const inputSchema = [metadata.schema[0], { ...metadata.schema[1], name: "sales" }, duplicate];
    const props = {
      metadata: { ...metadata, schema: inputSchema },
      filterModel: metadata.filterModel,
      initialKind: "conditionalColumn" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    expect(screen.getByRole("group", { name: "Condition" })).toBeVisible();
    expect(screen.getByRole("group", { name: "New column" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Results" })).toBeVisible();
    const column = screen.getByRole("combobox", { name: "Condition column" });
    column.focus();
    expect(column).toHaveFocus();
    fireEvent.change(column, { target: { value: "c:2" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Operator" }), { target: { value: "gte" } });
    const operand = screen.getByRole("textbox", { name: "Comparison value" });
    operand.focus();
    expect(operand).toHaveFocus();
    fireEvent.change(operand, { target: { value: "9007199254740993" } });
    fireEvent.change(screen.getByRole("textbox", { name: "New column name" }), { target: { value: "decision" } });
    fireEvent.change(screen.getByRole("textbox", { name: "When condition matches: text" }), {
      target: { value: "  high  " }
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    const expected = {
      column: { id: "c:2", name: "sales" },
      columnType: "integer",
      predicate: { kind: "predicate", operator: "gte", value: "9007199254740993" },
      newColumn: "decision",
      resultType: "string",
      trueValue: "  high  ",
      falseValue: "",
      missingValue: null
    };
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      { id: expect.any(String), kind: "conditionalColumn", params: expected },
      undefined
    );
    const saved: TransformStep = onPreview.mock.calls[0][0];
    view.unmount();
    onPreview.mockClear();
    render(<OperationBuilder {...props} initialStep={saved} editInputSchema={inputSchema} />);
    expect(screen.getByRole("textbox", { name: "When condition matches: text" })).toHaveValue("  high  ");
    expect(screen.getByRole("textbox", { name: "When condition does not match: text" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "When input is missing" })).toHaveValue("null");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(saved, saved.id);
    fireEvent.change(screen.getByRole("combobox", { name: "Operator" }), { target: { value: "between" } });
    const upper = screen.getByRole("textbox", { name: "Upper comparison value" });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    fireEvent.change(upper, { target: { value: "9007199254740994" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        ...saved,
        params: {
          ...expected,
          predicate: {
            kind: "predicate",
            operator: "between",
            value: "9007199254740993",
            secondValue: "9007199254740994"
          }
        }
      },
      saved.id
    );
  });

  it("does not resubmit a saved conditional result with its line breaks removed", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "multiline-result",
      kind: "conditionalColumn",
      params: {
        column: { id: metadata.schema[0].id, name: metadata.schema[0].name },
        columnType: metadata.schema[0].type,
        predicate: { kind: "predicate", operator: "equals", value: "" },
        newColumn: "label",
        resultType: "string",
        trueValue: "a\r\nb",
        falseValue: "",
        missingValue: null
      }
    };
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialStep={initialStep}
        editInputSchema={metadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("cannot preserve");
    expect(initialStep.params.trueValue).toBe("a\r\nb");
  });

  it("requires explicit conditional results after type changes and keeps the unused missing arm", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="conditionalColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "New column name" }), { target: { value: "flag" } });
    fireEvent.change(screen.getByRole("textbox", { name: "When condition matches: text" }), {
      target: { value: "  kept  " }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Result type" }), { target: { value: "boolean" } });
    const matching = screen.getByRole("combobox", { name: "When condition matches" });
    expect(matching).toHaveAttribute("aria-invalid", "true");
    expect(matching).toHaveAccessibleDescription(/previous value has not been converted/);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(matching, { target: { value: "false" } });
    fireEvent.change(screen.getByRole("combobox", { name: "When condition does not match" }), {
      target: { value: "true" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Operator" }), { target: { value: "isNull" } });
    const missing = screen.getByRole("combobox", { name: "When input is missing" });
    expect(missing).toHaveAccessibleDescription(/missing-input result is not used/);
    expect(screen.queryByRole("textbox", { name: "Comparison value" })).not.toBeInTheDocument();
    fireEvent.change(missing, { target: { value: "false" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        params: {
          column: { id: "c:0", name: "city" },
          columnType: "string",
          predicate: { kind: "predicate", operator: "isNull" },
          newColumn: "flag",
          resultType: "boolean",
          trueValue: false,
          falseValue: true,
          missingValue: false
        }
      }),
      undefined
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Result type" }), { target: { value: "string" } });
    expect(matching).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(matching, { target: { value: "string" } });
    expect(screen.getByRole("textbox", { name: "When condition matches: text" })).toHaveValue("  kept  ");
  });

  it("bounds conditional text by code points without blocking an explicit null result", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="conditionalColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "New column name" }), { target: { value: "label" } });
    const matching = screen.getByRole("textbox", { name: "When condition matches: text" }) as HTMLInputElement;
    fireEvent.input(matching, { target: { value: "😀".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS) } });
    expect(matching.checkValidity()).toBe(true);
    fireEvent.input(matching, { target: { value: matching.value + "😀" } });
    expect(matching.checkValidity()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("combobox", { name: "When condition matches" }), { target: { value: "null" } });
    expect(matching).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview.mock.calls[0][0].params).toMatchObject({
      predicate: { kind: "predicate", operator: "equals", value: "" },
      trueValue: null,
      falseValue: "",
      missingValue: null
    });
    fireEvent.change(screen.getByRole("combobox", { name: "When condition matches" }), { target: { value: "string" } });
    expect(matching.value.length).toBe((MAX_VIEW_VALUE_TEXT_CHARACTERS + 1) * 2);
    expect(matching.checkValidity()).toBe(false);
  });

  it("requires a new conditional column choice when its semantic type changes", () => {
    const onPreview = vi.fn();
    const props = {
      metadata,
      filterModel: metadata.filterModel,
      initialKind: "conditionalColumn" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    fireEvent.change(screen.getByRole("textbox", { name: "New column name" }), { target: { value: "label" } });
    const changed = { ...metadata.schema[0], type: "integer" as const, rawType: "Int64" };
    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [changed, metadata.schema[1]] }} />);
    expect(screen.getByRole("combobox", { name: "Condition column" })).toHaveValue("");
    expect(within(screen.getByRole("group", { name: "Condition" })).getByRole("status")).toHaveTextContent(
      "column type changed"
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("combobox", { name: "Condition column" }), { target: { value: "c:0" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Comparison value" }), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview.mock.calls[0][0].params.columnType).toBe("integer");
  });

  it("refuses a dense rank preview when no numeric input is available", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: [metadata.schema[0]],
          shape: { rows: 2, columns: 1 },
          filteredShape: { rows: 2, columns: 1 }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="denseRank"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByRole("combobox", { name: "Numeric column" })).toBeDisabled();
    expect(screen.getByText("No numeric columns are available. Cast a column to a numeric type first.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.getByRole("alert")).toHaveTextContent("The selected column is no longer available.");
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("requires repair of a single numeric choice after its type changes and restores the same eligible ID", () => {
    const onPreview = vi.fn();
    const alternate = { ...metadata.schema[1], id: "c:2", name: "alternate", position: 2 };
    const columns = [...metadata.schema, alternate];
    const props = {
      metadata: { ...metadata, schema: columns },
      filterModel: metadata.filterModel,
      initialKind: "formula" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    const picker = screen.getByRole("combobox", { name: "Left column" });
    fireEvent.change(picker, { target: { value: "c:1" } });
    fireEvent.change(screen.getByRole("textbox", { name: "New column" }), {
      target: { value: "chosen_output" }
    });
    const changed = { ...metadata.schema[1], type: "string" as const, rawType: "String" };
    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [columns[0], changed, alternate] }} />);
    expect(picker).toHaveValue("");
    expect(picker).toHaveDisplayValue("Selected column is no longer available");
    expect(picker).toBeInvalid();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();

    const restored = { ...metadata.schema[1], name: "revenue", position: 2 };
    view.rerender(
      <OperationBuilder
        {...props}
        metadata={{ ...metadata, schema: [columns[0], { ...alternate, position: 1 }, restored] }}
      />
    );
    expect(picker).toHaveValue("c:1");
    expect(picker).toHaveDisplayValue("revenue");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "formula",
        params: { leftColumn: { id: "c:1", name: "revenue" }, operator: "add", value: 0, newColumn: "chosen_output" }
      },
      undefined
    );

    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [columns[0], changed, alternate] }} />);
    fireEvent.change(picker, { target: { value: alternate.id } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "formula",
        params: {
          leftColumn: { id: alternate.id, name: alternate.name },
          operator: "add",
          value: 0,
          newColumn: "chosen_output"
        }
      },
      undefined
    );
  });

  it("initializes a single numeric default when columns first become available and retains that choice", () => {
    const onPreview = vi.fn();
    const props = {
      metadata: { ...metadata, schema: [metadata.schema[0]] },
      filterModel: metadata.filterModel,
      initialKind: "denseRank" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    const picker = screen.getByRole("combobox", { name: "Numeric column" });
    expect(picker).toBeDisabled();
    view.rerender(<OperationBuilder {...props} metadata={metadata} />);
    expect(picker).toBeEnabled();
    expect(picker).toHaveValue("c:1");
    const alternate = { ...metadata.schema[1], id: "c:2", name: "alternate" };
    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [metadata.schema[0], alternate] }} />);
    expect(picker).toHaveValue("");
    expect(picker).toBeInvalid();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: alternate.id } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "denseRank",
        params: { column: { id: alternate.id, name: alternate.name }, direction: "asc", newColumn: "rank" }
      },
      undefined
    );
  });

  it("requires an explicit single choice when a controlled aggregation starts without compatible columns", () => {
    const onPreview = vi.fn();
    const props = {
      metadata: { ...metadata, schema: [metadata.schema[0]] },
      filterModel: metadata.filterModel,
      initialKind: "groupBy" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    const picker = screen.getByRole("combobox", { name: "Value 1" });
    expect(picker).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "city" }));
    view.rerender(<OperationBuilder {...props} metadata={metadata} />);
    expect(picker).toBeEnabled();
    expect(picker).toHaveValue("");
    expect(picker).toHaveDisplayValue("Choose a column");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: "c:1" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "groupBy",
        params: {
          keys: [{ id: "c:0", name: "city" }],
          aggregations: [{ column: { id: "c:1", name: "sales" }, operation: "sum", alias: "value_1" }]
        }
      },
      undefined
    );
  });

  it("shows only operations advertised by the active dataframe", () => {
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          capabilities: { ...metadata.capabilities, supportedOperations: ["renameColumn"] }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="customCode"
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    expect(screen.getByText("Rename column", { selector: "strong" })).toBeInTheDocument();
    expect(screen.queryByText("Custom code", { selector: "strong" })).toBeNull();
    expect(screen.queryByText("Sort rows", { selector: "strong" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Choose an operation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose operation" })).toHaveAttribute("aria-expanded", "true");
  });

  it("uses native R syntax and labeling for R custom code", () => {
    const onPreview = vi.fn();
    const customCode = "result <- df[df$row_id > 1L, , drop = FALSE]";
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          backend: "r",
          rDataframeFlavor: "r.data.frame",
          rLibrary: "base",
          capabilities: { ...metadata.capabilities, supportedOperations: ["customCode"] }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="customCode"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const code = screen.getByRole("textbox", { name: /Engine-native R/u });
    expect(code).toHaveValue("result <- df");
    expect(screen.getByText(/Assign an R data frame/u)).toBeInTheDocument();
    fireEvent.change(code, { target: { value: customCode } });
    const preview = screen.getByRole("button", { name: "Preview changes" });
    expect(preview).toHaveAttribute("type", "submit");
    expect(fireEvent.click(preview)).toBe(false);
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it.each([
    ["pandas", "result = df.copy()"],
    ["polars", "result = df"],
    ["duckdb", "result = df"]
  ] as const)("preserves the engine-native Python label and %s default", (backend, defaultCode) => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          backend,
          capabilities: { ...metadata.capabilities, supportedOperations: ["customCode"] }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="customCode"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const code = screen.getByRole("textbox", { name: /Engine-native Python/u });
    expect(code).toHaveValue(defaultCode);
    expect(screen.getByText(/Assign an engine-native dataframe or relation/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("dispatches pointer and implicit-form previews exactly once through the same validated routine", () => {
    const onPreview = vi.fn();
    const view = render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="renameColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "city_name" } });
    const preview = screen.getByRole("button", { name: "Preview changes" });
    const form = preview.closest("form") as HTMLFormElement;
    expect(preview).toHaveAttribute("type", "submit");
    expect(form).toBeValid();

    view.rerender(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="renameColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(preview);
    expect(onPreview).toHaveBeenCalledOnce();

    onPreview.mockClear();
    expect(fireEvent.submit(form)).toBe(false);
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("submits edited rename fields for preview", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="renameColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.change(screen.getByLabelText("Column"), { target: { value: "c:1" } });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "revenue" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));

    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "renameColumn",
        params: { column: { id: "c:1", name: "sales" }, newName: "revenue" }
      },
      undefined
    );
  });

  it("exposes preview progress and disables every dialog control while busy", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onClose = vi.fn();
    const onPreview = vi.fn();
    const props = {
      metadata,
      filterModel: { filters: [], sort: [] },
      initialKind: "selectColumns" as const,
      onClose,
      onPreview
    };
    const { rerender } = render(<OperationBuilder {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose operation" }));
    rerender(<OperationBuilder {...props} busy={true} />);

    expect(screen.getByRole("dialog", { name: "Add cleaning step" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("dialog", { name: "Add cleaning step" })).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Previewing changes…");
    expect(screen.getByRole("navigation", { name: "Operation catalog" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("form", { name: "Operation settings" })).not.toHaveAttribute("tabindex");
    expect(screen.getByRole("group", { name: "Operation settings content" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("button", { name: "Close operation picker" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choose operation" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choose operation" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("textbox", { name: "Search operations" })).toBeDisabled();
    expect(screen.getByText("Select columns", { selector: "strong" }).closest("button")).toBeDisabled();
    expect(screen.getByRole("searchbox", { name: "Search columns to keep" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "city" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Close operation picker" }));
    fireEvent.submit(screen.getByRole("button", { name: "Preview changes" }).closest("form") as HTMLFormElement);
    expect(onClose).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("does not reclaim host focus when a pending preview disables the active control", () => {
    const props = {
      metadata,
      filterModel: { filters: [], sort: [] },
      initialKind: "renameColumn" as const,
      busy: false,
      onClose: () => undefined,
      onPreview: () => undefined
    };
    const { rerender } = render(<OperationBuilder {...props} />);
    const name = screen.getByLabelText("New name");
    name.focus();
    expect(name).toHaveFocus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    focus.mockClear();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    rerender(<OperationBuilder {...props} busy={true} />);

    expect(focus).not.toHaveBeenCalled();
    focus.mockRestore();
    hasFocus.mockRestore();
    rerender(<OperationBuilder {...props} />);
    expect(document.getElementById("operation-catalog")).not.toHaveAttribute("tabindex");
    expect(screen.getByRole("form", { name: "Operation settings" })).not.toHaveAttribute("tabindex");
    expect(screen.getByRole("group", { name: "Operation settings content" })).not.toHaveAttribute("tabindex");
  });

  it("contains keyboard focus within the modal operation picker", () => {
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="renameColumn"
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    const toggle = screen.getByRole("button", { name: "Choose operation" });
    const preview = screen.getByRole("button", { name: "Preview changes" });
    toggle.focus();
    fireEvent.keyDown(toggle, { key: "Tab", shiftKey: true });
    expect(preview).toHaveFocus();
    fireEvent.keyDown(preview, { key: "Tab" });
    expect(toggle).toHaveFocus();
  });

  it("copies viewing filters only through an explicit filter step", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onPreview = vi.fn();
    const filterModel = {
      logic: "and" as const,
      filters: [
        {
          column: "city",
          type: "string" as const,
          predicates: [{ kind: "predicate" as const, operator: "equals" as const, value: "Milan" }]
        }
      ],
      sort: [{ column: "sales", direction: "desc" as const, nulls: "first" as const }]
    };
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={filterModel}
        initialKind="filterRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("keeps Filter rows unavailable for a structurally present but effective-empty viewing query", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{
          logic: "or",
          filters: [
            {
              column: "city",
              type: "string",
              logic: "or",
              valueFilter: {
                kind: "values",
                selectedValues: [],
                includeNulls: false,
                includeNaN: false,
                search: "stale search text"
              },
              predicates: []
            }
          ],
          sort: []
        }}
        initialKind="filterRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByText("0 filters")).toBeInTheDocument();
    expect(screen.getByText("0 sorts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("edits a saved stable filter step independently from an empty current view", () => {
    const onPreview = vi.fn();
    const duplicateColumns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 }
    ];
    const initialStep = {
      id: "filter-first-sort-second",
      kind: "filterRows" as const,
      params: {
        filterModel: {
          logic: "and" as const,
          filters: [
            {
              column: { id: "c:0", name: "value" },
              type: "string" as const,
              predicates: [{ kind: "predicate" as const, operator: "equals" as const, value: "Milan" }]
            }
          ],
          sort: [{ column: { id: "c:1", name: "value" }, direction: "desc" as const, nulls: "first" as const }]
        }
      }
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: duplicateColumns,
          latestStepInputSchema: duplicateColumns,
          steps: [initialStep]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("group", { name: "Saved cleaning query" })).toBeInTheDocument();
    expect(screen.getByText("1 filters")).toBeInTheDocument();
    expect(screen.getByText("1 sorts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("replaces a saved filter step with the current viewing query only when explicitly selected", () => {
    const onPreview = vi.fn();
    const initialStep = {
      id: "saved-filter",
      kind: "filterRows" as const,
      params: {
        filterModel: {
          filters: [
            {
              column: { id: "c:0", name: "city" },
              type: "string" as const,
              predicates: [{ kind: "predicate" as const, operator: "equals" as const, value: "Milan" }]
            }
          ],
          sort: []
        }
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{
          filters: [],
          sort: [{ column: "sales", direction: "desc", nulls: "last" }]
        }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.click(screen.getByRole("radio", { name: /Replace it with the current viewing query/u }));
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));

    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("surfaces parameter validation failures without previewing", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{
          filters: [
            {
              column: "missing",
              type: "string",
              predicates: [{ kind: "predicate", operator: "equals", value: "selected" }]
            }
          ],
          sort: []
        }}
        initialKind="filterRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Viewing query column");
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("retires local validation errors when changing operations without reviving them on return", () => {
    const onPreview = vi.fn();
    const onOperationChange = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="markDuplicates"
        onClose={() => undefined}
        onPreview={onPreview}
        onOperationChange={onOperationChange}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Mark duplicates requires at least one compatible column.");
    expect(onPreview).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Choose operation" }));
    fireEvent.click(screen.getByRole("button", { name: /^Rename column/ }));
    expect(screen.getByRole("heading", { name: "Rename column" })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Mark duplicates/ }));
    expect(screen.getByRole("heading", { name: "Mark duplicates" })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onOperationChange).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: /^Drop columns/ }));
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Drop columns requires at least one compatible column.");
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      { id: expect.any(String), kind: "dropColumns", params: { columns: [{ id: "c:1", name: "sales" }] } },
      undefined
    );
  });

  it("retains the current operation's local error and fields through catalog search and same-kind selection", () => {
    const onPreview = vi.fn();
    const onOperationChange = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="markDuplicates"
        onClose={() => undefined}
        onPreview={onPreview}
        onOperationChange={onOperationChange}
      />
    );

    fireEvent.change(screen.getByRole("textbox", { name: "New column" }), { target: { value: "duplicate_flag" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose operation" }));
    const search = screen.getByRole("textbox", { name: "Search operations" });
    fireEvent.change(search, { target: { value: "rename" } });
    expect(screen.queryByRole("button", { name: /^Mark duplicates/ })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Mark duplicates" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Mark duplicates requires at least one compatible column.");
    expect(screen.getByRole("textbox", { name: "New column" })).toHaveValue("duplicate_flag");

    fireEvent.change(search, { target: { value: "mark" } });
    fireEvent.click(screen.getByRole("button", { name: /^Mark duplicates/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("Mark duplicates requires at least one compatible column.");
    expect(screen.getByRole("textbox", { name: "New column" })).toHaveValue("duplicate_flag");
    expect(onOperationChange).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("uses stable duplicate-safe references when adding and editing row sorts", () => {
    const onPreview = vi.fn();
    const duplicateColumns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 }
    ];
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: duplicateColumns,
          latestStepInputSchema: duplicateColumns,
          steps: [
            {
              id: "sort-second",
              kind: "sortRows",
              params: { rules: [{ column: { id: "c:1", name: "value" }, direction: "desc", nulls: "first" }] }
            }
          ]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={{
          id: "sort-second",
          kind: "sortRows",
          params: { rules: [{ column: { id: "c:1", name: "value" }, direction: "desc", nulls: "first" }] }
        }}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("option", { name: "value, column 1" })).toHaveValue("c:0");
    expect((screen.getByRole("option", { name: "value, column 2" }) as HTMLOptionElement).selected).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("reorders and removes individual sort rows without losing the retained values", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="sortRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("button", { name: "Remove sort rule 1" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove sort rule 1" }));
    expect(screen.getByLabelText("Column 1")).toBeInTheDocument();
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add sort column" }));
    fireEvent.change(screen.getByLabelText("Column 2"), { target: { value: "c:1" } });
    fireEvent.change(screen.getAllByLabelText("Direction")[1], { target: { value: "desc" } });
    fireEvent.click(screen.getByRole("button", { name: "Move sort rule 2 up" }));
    expect(screen.getByLabelText("Column 1")).toHaveValue("c:1");
    expect(screen.getByLabelText("Column 2")).toHaveValue("c:0");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledTimes(1);

    const remove = screen.getByRole("button", { name: "Remove sort rule 2" });
    remove.focus();
    expect(remove).toHaveFocus();
    fireEvent.click(remove);
    const group = screen.getByRole("group", { name: "Sort rules" });
    expect(group).toHaveFocus();
    expect(group).toHaveAttribute("tabindex", "-1");
    expect(screen.queryByLabelText("Column 2")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Column 1")).toHaveValue("c:1");
    expect(screen.getByLabelText("Direction")).toHaveValue("desc");
    expect(onPreview).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  it.each(["surviving control", "host"])("does not reclaim %s focus when sort rows move or are removed", (owner) => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="sortRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Add sort column" }));
    const survivor = screen.getByLabelText("Column 1");
    // Model the host losing focus without replacing the currently active DOM control.
    vi.spyOn(document, "hasFocus").mockReturnValue(owner !== "host");
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const group = screen.getByRole("group", { name: "Sort rules" });
    for (const label of ["Move sort rule 2 up", "Move sort rule 1 down"]) {
      const action = screen.getByRole("button", { name: label });
      (owner === "host" ? action : survivor).focus();
      focus.mockClear();
      fireEvent.click(action);
      // React can restore the existing focused node after moving it; the row action must not claim the group.
      expect(focus.mock.contexts).not.toContain(group);
    }
    const remove = screen.getByRole("button", { name: "Remove sort rule 2" });
    (owner === "host" ? remove : survivor).focus();
    focus.mockClear();
    fireEvent.click(remove);
    expect(focus).not.toHaveBeenCalled();
    if (owner === "surviving control") expect(survivor).toHaveFocus();
    expect(screen.queryByLabelText("Column 2")).not.toBeInTheDocument();
    expect(survivor).toHaveValue("c:0");
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("allocates unique split output defaults after removing and reordering rows", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="splitTextColumns"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Add output column" }));
    expect(screen.getByLabelText("Output column 3")).toHaveValue("split_part_3");
    fireEvent.click(screen.getByRole("button", { name: "Remove output column 2" }));
    expect(screen.getByLabelText("Output column 2")).toHaveValue("split_part_3");
    fireEvent.click(screen.getByRole("button", { name: "Add output column" }));
    expect(screen.getByLabelText("Output column 3")).toHaveValue("split_part_4");
    fireEvent.click(screen.getByRole("button", { name: "Move output column 3 up" }));
    expect(screen.getByLabelText("Output column 2")).toHaveValue("split_part_4");
    expect(screen.getByLabelText("Output column 3")).toHaveValue("split_part_3");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "splitTextColumns",
        params: expect.objectContaining({
          delimiter: ",",
          newColumns: ["split_part_1", "split_part_4", "split_part_3"]
        })
      }),
      undefined
    );
  });

  it("hydrates and submits Pivot longer with exact selected-column order", () => {
    const onPreview = vi.fn();
    const profit = {
      ...metadata.schema[1],
      id: "c:2",
      name: "profit",
      position: 2
    };
    const numericMetadata = {
      ...metadata,
      shape: { rows: 2, columns: 3 },
      filteredShape: { rows: 2, columns: 3 },
      schema: [...metadata.schema, profit]
    };
    const initialStep: TransformStep = {
      id: "pivot-metrics",
      kind: "pivotLonger",
      params: {
        columns: [
          { id: "c:2", name: "profit" },
          { id: "c:1", name: "sales" }
        ],
        labelColumn: "metric",
        valueColumn: "reading"
      }
    };
    render(
      <OperationBuilder
        metadata={{
          ...numericMetadata,
          latestStepInputSchema: numericMetadata.schema,
          steps: [initialStep]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("heading", { name: "Pivot longer" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "profit" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "sales" })).toBeChecked();
    expect(screen.getByText("Selected order: profit → sales")).toBeInTheDocument();
    expect(screen.getByLabelText("Label column")).toHaveValue("metric");
    expect(screen.getByLabelText("Value column")).toHaveValue("reading");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(initialStep, initialStep.id);
  });

  it("hydrates, reorders, and submits Pivot wider fixed outputs", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "pivot-cities",
      kind: "pivotWider",
      params: {
        namesFrom: { id: "c:0", name: "city" },
        valuesFrom: { id: "c:1", name: "sales" },
        outputs: [
          {
            key: {
              kind: "typedSelection",
              version: 1,
              columnType: "string",
              cell: { kind: "string", raw: "Milan", display: "Milan", isNull: false, isNaN: false }
            },
            name: "milan_sales"
          },
          {
            key: {
              kind: "typedSelection",
              version: 1,
              columnType: "string",
              cell: { kind: "string", raw: "Paris", display: "Paris", isNull: false, isNaN: false }
            },
            name: "paris_sales"
          }
        ]
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("heading", { name: "Pivot wider" })).toBeInTheDocument();
    expect(screen.getByLabelText("Names from")).toHaveValue("c:0");
    expect(screen.getByLabelText("Values from")).toHaveValue("c:1");
    expect(screen.getByLabelText("Key 1")).toHaveValue("Milan");
    expect(screen.getByLabelText("Output column 1")).toHaveValue("milan_sales");
    fireEvent.click(screen.getByRole("button", { name: "Move pivot output 2 up" }));
    expect(screen.getByLabelText("Key 1")).toHaveValue("Paris");
    expect(screen.getByLabelText("Output column 1")).toHaveValue("paris_sales");
    fireEvent.click(screen.getByRole("button", { name: "Add output" }));
    expect(screen.getByLabelText("Key 3")).toHaveValue("key_3");
    expect(screen.getByLabelText("Output column 3")).toHaveValue("value_3");
    fireEvent.click(screen.getByRole("button", { name: "Remove pivot output 3" }));

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        id: initialStep.id,
        kind: "pivotWider",
        params: expect.objectContaining({
          namesFrom: { id: "c:0", name: "city" },
          valuesFrom: { id: "c:1", name: "sales" },
          outputs: [
            expect.objectContaining({
              name: "paris_sales",
              key: expect.objectContaining({ cell: expect.objectContaining({ raw: "Paris" }) })
            }),
            expect.objectContaining({
              name: "milan_sales",
              key: expect.objectContaining({ cell: expect.objectContaining({ raw: "Milan" }) })
            })
          ]
        })
      }),
      initialStep.id
    );
  });

  it("hydrates and submits public regex extraction separately from literal split", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "regex-city",
      kind: "extractRegexGroup",
      params: {
        column: { id: "c:0", name: "city" },
        pattern: "([A-Za-z]{4})?-([0-9]{2})",
        group: 1,
        newColumn: "city_prefix"
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("heading", { name: "Extract regex group" })).toBeInTheDocument();
    expect(screen.getByLabelText("Text column")).toHaveValue("c:0");
    expect(screen.getByLabelText("Portable regex pattern")).toHaveValue("([A-Za-z]{4})?-([0-9]{2})");
    expect(screen.getByLabelText("Capture group (0 is the full match)")).toHaveValue(1);
    expect(screen.getByLabelText("New column")).toHaveValue("city_prefix");
    expect(screen.getByText("Use a single-line column name (up to 1,024 bytes).")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(initialStep, initialStep.id);

    fireEvent.change(screen.getByLabelText("Portable regex pattern"), {
      target: { value: "a{0,20}b{0,20}" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(screen.getByRole("alert")).toHaveTextContent("variable-width quantifier");
    expect(onPreview).toHaveBeenCalledTimes(1);
  });

  it("counts portable regex patterns by Unicode scalar rather than UTF-16 code unit", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="extractRegexGroup"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const pattern = screen.getByLabelText("Portable regex pattern") as HTMLInputElement;
    expect(pattern).not.toHaveAttribute("maxlength");
    fireEvent.change(screen.getByLabelText("Capture group (0 is the full match)"), { target: { value: "0" } });
    fireEvent.input(pattern, { target: { value: `[A${"😀".repeat(4_093)}]` } });
    expect(pattern.checkValidity()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();

    fireEvent.input(pattern, { target: { value: `[A${"😀".repeat(4_094)}]` } });
    expect(pattern.checkValidity()).toBe(false);
    expect(pattern.validationMessage).toContain("4,096 characters");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("fails closed before hydrating a saved multiline regex pattern into a single-line control", () => {
    const onPreview = vi.fn();
    const invalidStep = {
      id: "regex-multiline",
      kind: "extractRegexGroup",
      params: {
        column: { id: "c:0", name: "city" },
        pattern: "first\nsecond",
        group: 0,
        newColumn: "match"
      }
    } as TransformStep;
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [invalidStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={invalidStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("alert")).toHaveTextContent("saved regex-extraction step is not portable");
    expect(screen.getByRole("alert")).toHaveTextContent("single-line text");
    expect(screen.queryByLabelText("Portable regex pattern")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("fails closed before hydrating a saved multiline regex output name into a single-line control", () => {
    const onPreview = vi.fn();
    const invalidStep = {
      id: "regex-multiline-output",
      kind: "extractRegexGroup",
      params: {
        column: { id: "c:0", name: "city" },
        pattern: "([A-Za-z]+)",
        group: 1,
        newColumn: "first\nsecond"
      }
    } as TransformStep;
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [invalidStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={invalidStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("alert")).toHaveTextContent("saved regex-extraction step is not portable");
    expect(screen.getByRole("alert")).toHaveTextContent("single-line Unicode scalar text");
    expect(screen.queryByLabelText("New column")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("marks exact selected columns without narrowing native key types or copying viewing filters", () => {
    const onPreview = vi.fn();
    const columns = [
      { ...metadata.schema[0], name: "value", type: "unknown", rawType: "Null" },
      { ...metadata.schema[1], name: "value" },
      { ...metadata.schema[0], id: "c:2", name: "nested", position: 2, type: "list", rawType: "List(String)" },
      { ...metadata.schema[0], id: "c:3", name: "flag", position: 3, type: "boolean", rawType: "Boolean" }
    ] satisfies SessionMetadata["schema"];
    const filterModel = {
      filters: [],
      sort: [{ column: "value", direction: "desc" as const, nulls: "last" as const }]
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: columns,
          shape: { rows: 2, columns: 4 },
          filteredShape: { rows: 2, columns: 4 },
          filterModel
        }}
        filterModel={filterModel}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Search operations" }), {
      target: { value: "mark duplicates" }
    });
    fireEvent.click(screen.getByRole("button", { name: /Mark duplicates/ }));
    expect(screen.getByRole("group", { name: "Compare columns" })).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox").map((input) => (input as HTMLInputElement).value)).toEqual([
      "c:0",
      "c:1",
      "c:2",
      "c:3"
    ]);
    expect(screen.queryByRole("combobox", { name: "Keep" })).not.toBeInTheDocument();
    const output = screen.getByRole("textbox", { name: "New column" });
    expect(output).toHaveValue("is_duplicate");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Mark duplicates requires at least one compatible column.");
    const search = screen.getByRole("searchbox", { name: "Search compared columns" });
    fireEvent.change(search, { target: { value: "column 2" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "value, column 2" }));
    fireEvent.change(search, { target: { value: "nested" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "nested" }));
    fireEvent.change(search, { target: { value: "no matching column" } });
    fireEvent.change(output, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.change(output, { target: { value: "duplicate_group" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      {
        id: expect.any(String),
        kind: "markDuplicates",
        params: {
          columns: [
            { id: "c:1", name: "value" },
            { id: "c:2", name: "nested" }
          ],
          newColumn: "duplicate_group"
        }
      },
      undefined
    );
  });

  it("uses stable duplicate-safe references for drop-duplicates columns", () => {
    const onPreview = vi.fn();
    const duplicateColumns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: duplicateColumns }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="dropDuplicates"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const search = screen.getByRole("searchbox", { name: "Search compared columns" });
    fireEvent.change(search, { target: { value: "column 2" } });
    expect(screen.queryByRole("checkbox", { name: "value, column 1" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "value, column 2" }));
    expect(screen.getByRole("checkbox", { name: "value, column 2" })).toBeChecked();
    fireEvent.change(search, { target: { value: "column 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "dropDuplicates",
        params: { columns: [{ id: "c:1", name: "value" }], keep: "first" }
      }),
      undefined
    );
  });

  it.each([
    ["dropMissingRows", "Search columns", { how: "any" }],
    ["dropDuplicates", "Search compared columns", { keep: "first" }]
  ] as const)("keeps the full-schema default and hidden choices while searching %s", (kind, searchLabel, defaults) => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind={kind}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const search = screen.getByRole("searchbox", { name: searchLabel });
    fireEvent.change(search, { target: { value: "sales" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ kind, params: defaults }), undefined);
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.change(search, { target: { value: "city" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind, params: { ...defaults, columns: [{ id: "c:1", name: "sales" }] } }),
      undefined
    );
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  it("edits structural steps against their original input schema", () => {
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: [metadata.schema[1]],
          latestStepInputSchema: metadata.schema,
          steps: [{ id: "drop-city", kind: "dropColumns", params: { columns: [{ id: "c:0", name: "city" }] } }]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={{
          id: "drop-city",
          kind: "dropColumns",
          params: { columns: [{ id: "c:0", name: "city" }] }
        }}
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    expect(screen.getByRole("checkbox", { name: "city" })).toBeChecked();
  });

  it("fails closed when a saved step has no recorded input schema while leaving cancel usable", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onClose = vi.fn();
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "rename-city",
      kind: "renameColumn",
      params: { column: { id: "c:0", name: "city" }, newName: "location" }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={onClose}
        onPreview={onPreview}
      />
    );

    expect(screen.getByRole("alert")).toHaveTextContent("recorded input schema is unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent("Cancel editing, then reload the session");
    const preview = screen.getByRole("button", { name: "Preview changes" });
    expect(preview).toBeDisabled();
    fireEvent.submit(preview.closest("form") as HTMLFormElement);
    expect(onPreview).not.toHaveBeenCalled();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps unique labels plain while disambiguating duplicates, empty labels, and display collisions", () => {
    const onPreview = vi.fn();
    const duplicateColumns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 },
      { ...metadata.schema[0], id: "c:2", name: "", position: 2 },
      { ...metadata.schema[0], id: "c:3", name: "(empty name)", position: 3 },
      { ...metadata.schema[0], id: "c:4", name: "value, column 1", position: 4 }
    ];
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: duplicateColumns,
          latestStepInputSchema: duplicateColumns,
          steps: [
            {
              id: "rename-second",
              kind: "renameColumn",
              params: { column: { id: "c:1", name: "value" }, newName: "second_value" }
            }
          ]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={{
          id: "rename-second",
          kind: "renameColumn",
          params: { column: { id: "c:1", name: "value" }, newName: "second_value" }
        }}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const first = screen.getByRole("option", { name: "value, source column 1" }) as HTMLOptionElement;
    const second = screen.getByRole("option", { name: "value, column 2" }) as HTMLOptionElement;
    expect(first).toHaveValue("c:0");
    expect(second).toHaveValue("c:1");
    expect(first.selected).toBe(false);
    expect(second.selected).toBe(true);
    expect(screen.getByRole("option", { name: "(empty name), column 3" })).toHaveValue("c:2");
    expect(screen.getByRole("option", { name: "(empty name)" })).toHaveValue("c:3");
    expect(screen.getByRole("option", { name: "value, column 1" })).toHaveValue("c:4");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: "rename-second",
        kind: "renameColumn",
        params: { column: { id: "c:1", name: "value" }, newName: "second_value" }
      },
      "rename-second"
    );
  });

  it("keeps every visible label unique when source names imitate positional fallbacks", () => {
    const onPreview = vi.fn();
    const columns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 },
      { ...metadata.schema[0], id: "c:2", name: "a b", position: 2 },
      { ...metadata.schema[0], id: "c:3", name: "a  b", position: 3 },
      { ...metadata.schema[0], id: "c:4", name: "value,\tcolumn 1", position: 4 },
      { ...metadata.schema[0], id: "c:5", name: "value, column 1, column 5", position: 5 },
      { ...metadata.schema[0], id: "c:6", name: "value,\nsource column 1", position: 6 },
      { ...metadata.schema[0], id: "c:7", name: "value, source column 1 (2)\r ", position: 7 },
      { ...metadata.schema[0], id: "c:8", name: "\r a\t\n\f\rb \r", position: 8 },
      { ...metadata.schema[0], id: "c:9", name: " ", position: 9 },
      { ...metadata.schema[0], id: "c:10", name: "\t", position: 10 },
      { ...metadata.schema[0], id: "c:11", name: "(whitespace name),\tcolumn 10", position: 11 },
      { ...metadata.schema[0], id: "c:12", name: "a\u00a0b", position: 12 },
      { ...metadata.schema[0], id: "c:13", name: " lone  name ", position: 13 },
      { ...metadata.schema[0], id: "c:14", name: "a\nb", position: 14 }
    ];
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: columns,
          shape: { rows: 2, columns: columns.length },
          filteredShape: { rows: 2, columns: columns.length }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="renameColumn"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const options = screen.getAllByRole<HTMLOptionElement>("option");
    const visibleLabels = options.map((option) => option.label);
    expect(new Set(visibleLabels).size).toBe(visibleLabels.length);
    expect(options[0]!.label).toBe("value, source column 1 (3)");
    expect(options[4]!.label).toBe("value, column 1");
    expect(options[5]!.label).toBe("value, column 1, column 5");
    expect(options[6]!.label).toBe("value, source column 1");
    expect(options[7]!.label).toBe("value, source column 1 (2)");
    expect(options.map((option) => option.value)).toEqual(columns.map((column) => column.id));
    expect(options[8]!.label).toBe("a b , column 9");
    expect(options[9]!.label).toBe("(whitespace name), source column 10");
    expect(options[10]!.label).toBe("(whitespace name), column 11");
    for (const position of [4, 5, 6, 7, 11, 12, 13]) {
      expect(options[position]!.textContent).toBe(columns[position]!.name);
    }
    fireEvent.change(screen.getByLabelText("Column"), { target: { value: "c:14" } });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "renameColumn",
        params: { column: { id: "c:14", name: "a\nb" }, newName: "renamed" }
      }),
      undefined
    );
  });

  it("switches Formula between scalar and column operand controls", () => {
    const onPreview = vi.fn();
    const numericMetadata = {
      ...metadata,
      schema: [{ ...metadata.schema[0], name: "units", rawType: "Int64", type: "integer" as const }, metadata.schema[1]]
    };
    render(
      <OperationBuilder
        metadata={numericMetadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formula"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const numericValue = screen.getByLabelText("Numeric value");
    expect(numericValue).toHaveAttribute("step", "any");
    fireEvent.change(screen.getByLabelText("Left column"), { target: { value: "c:1" } });
    fireEvent.change(numericValue, { target: { value: "1.1" } });
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "projected_sales" } });
    expect(numericValue).toBeValid();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();

    onPreview.mockClear();
    fireEvent.change(screen.getByLabelText("Right operand"), { target: { value: "column" } });
    expect(screen.queryByLabelText("Numeric value")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Right column"), { target: { value: "c:0" } });
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "ratio" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("authors, reorders, and previews chained Formula terms", () => {
    const onPreview = vi.fn();
    const numericMetadata = {
      ...metadata,
      schema: [
        { ...metadata.schema[0], id: "c:0", name: "units", rawType: "Int64", type: "integer" as const },
        { ...metadata.schema[1], id: "c:1", name: "sales", rawType: "Float64", type: "float" as const }
      ]
    };
    render(
      <OperationBuilder
        metadata={numericMetadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formula"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByLabelText("Left column")).toHaveValue("c:0");
    expect(screen.getByLabelText("Operator")).toHaveValue("add");
    expect(screen.getByLabelText("Formula preview")).toHaveTextContent("(units + 0)");
    expect(screen.getByRole("button", { name: "Remove formula term 1" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Operator"), { target: { value: "multiply" } });
    fireEvent.change(screen.getByLabelText("Numeric value"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "score" } });
    expect(screen.getByLabelText("Formula preview")).toHaveTextContent("score = (units * 2)");

    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    expect(screen.getByLabelText("Operator 2")).toHaveValue("add");
    expect(screen.getByLabelText("Numeric value 2")).toHaveValue(0);
    fireEvent.change(screen.getByLabelText("Operator 2"), { target: { value: "subtract" } });
    fireEvent.change(screen.getByLabelText("Right operand 2"), { target: { value: "column" } });
    expect(screen.queryByLabelText("Numeric value 2")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Right column 2"), { target: { value: "c:1" } });
    expect(screen.getByLabelText("Formula preview")).toHaveTextContent("score = ((units * 2) - sales)");

    fireEvent.click(screen.getByRole("button", { name: "Move formula term 2 up" }));
    expect(screen.getByLabelText("Formula preview")).toHaveTextContent("score = ((units - sales) * 2)");
    expect(screen.getByLabelText("Operator")).toHaveValue("subtract");
    expect(screen.getByLabelText("Right column")).toHaveValue("c:1");
    expect(screen.getByLabelText("Operator 2")).toHaveValue("multiply");
    expect(screen.getByLabelText("Numeric value 2")).toHaveValue(2);
    fireEvent.click(screen.getByRole("button", { name: "Move formula term 1 down" }));
    expect(screen.getByLabelText("Formula preview")).toHaveTextContent("score = ((units * 2) - sales)");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "formula",
        params: {
          leftColumn: { id: "c:0", name: "units" },
          newColumn: "score",
          terms: [
            { operator: "multiply", value: 2 },
            { operator: "subtract", rightColumn: { id: "c:1", name: "sales" } }
          ]
        }
      }),
      undefined
    );
  });

  it("bounds chained Formula terms to eight and returns to the legacy shape when one remains", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formula"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    for (let index = 0; index < 7; index += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    }
    expect(screen.getByLabelText("Operator 8")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add term" })).toBeDisabled();
    for (let index = 8; index > 1; index -= 1) {
      fireEvent.click(screen.getByRole("button", { name: `Remove formula term ${index}` }));
    }
    expect(screen.queryByLabelText("Operator 2")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Operator"), { target: { value: "divide" } });
    fireEvent.change(screen.getByLabelText("Numeric value"), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "ratio" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "formula",
        params: {
          leftColumn: { id: "c:1", name: "sales" },
          operator: "divide",
          newColumn: "ratio",
          value: 4
        }
      }),
      undefined
    );
  });

  it.each([
    ["9007199254740993", "9007199254740993", "9007199254740993"],
    [2 ** 60, "1152921504606846976", "1152921504606846976"],
    [2 ** 53, "9007199254740992", "9007199254740992"],
    [1e30, "1e+30", 1e30],
    [2.5, "2.5", 2.5]
  ])("restores and submits the actual saved Formula literal %s", (value, displayed, expected) => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "saved-formula",
      kind: "formula",
      params: { leftColumn: { id: "c:1", name: "sales" }, operator: "add", newColumn: "calculated", value }
    };
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formula"
        initialStep={initialStep}
        editInputSchema={metadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect((screen.getByLabelText("Numeric value") as HTMLInputElement).value).toBe(displayed);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      {
        ...initialStep,
        params: { ...initialStep.params, value: expected }
      },
      "saved-formula"
    );
  });

  it("rejects an empty or non-finite Formula scalar before preview", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formula"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const value = screen.getByLabelText("Numeric value");
    expect(value).toBeRequired();
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "formula_result" } });
    fireEvent.change(value, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();

    fireEvent.change(value, { target: { value: "1e309" } });
    expect(fireEvent.click(screen.getByRole("button", { name: "Preview changes" }))).toBe(true);
    expect(onPreview).not.toHaveBeenCalled();
    expect(value).toBeInvalid();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows and enforces the native R datetime-format limit before preview", () => {
    const onPreview = vi.fn();
    const dateColumn = {
      ...metadata.schema[0],
      id: "c:date",
      name: "event_date",
      type: "date" as const,
      rawType: "Date"
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          backend: "r",
          rDataframeFlavor: "r.data.frame",
          rLibrary: "base",
          schema: [dateColumn]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="formatDatetime"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const format = screen.getByLabelText("strftime format");
    expect(format).toHaveAccessibleDescription("Native R datetime formats can use up to 8,192 UTF-8 bytes.");
    fireEvent.input(format, { target: { value: "🙂".repeat(3_000) } });
    expect(format).toBeInvalid();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();

    fireEvent.input(format, { target: { value: "%Y-%m-%d" } });
    expect(format).toBeValid();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it.each([
    ["selectColumns", "Columns to keep", "Search columns to keep"],
    ["dropColumns", "Columns to drop", "Search columns to drop"]
  ] as const)("emits searched reference lists for %s", (kind, label, searchLabel) => {
    const structuralPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: [
            ...metadata.schema,
            { ...metadata.schema[0], id: "c:2", name: "a b", position: 2 },
            { ...metadata.schema[0], id: "c:3", name: "a  b", position: 3 }
          ],
          shape: { rows: 4, columns: 4 },
          filteredShape: { rows: 4, columns: 4 }
        }}
        filterModel={{ filters: [], sort: [] }}
        initialKind={kind}
        onClose={() => undefined}
        onPreview={structuralPreview}
      />
    );

    const structuralSelection = screen.getByRole("group", { name: label });
    const search = within(structuralSelection).getByRole("searchbox", { name: searchLabel });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(structuralPreview).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: "city" } });
    fireEvent.click(within(structuralSelection).getByRole("checkbox", { name: "city" }));
    fireEvent.change(search, { target: { value: "sales" } });
    fireEvent.click(within(structuralSelection).getByRole("checkbox", { name: "sales" }));
    fireEvent.change(search, { target: { value: "no-such-column" } });
    expect(within(structuralSelection).getByText("No matching columns.")).toBeVisible();
    expect(within(structuralSelection).queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(within(structuralSelection).getByRole("checkbox", { name: "city" })).toBeChecked();
    expect(within(structuralSelection).getByRole("checkbox", { name: "sales" })).toBeChecked();
    fireEvent.click(within(structuralSelection).getByRole("checkbox", { name: "city" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(structuralPreview).toHaveBeenCalledOnce();
    expect(structuralPreview).toHaveBeenCalledWith(
      expect.objectContaining({ kind, params: { columns: [{ id: "c:1", name: "sales" }] } }),
      undefined
    );
    fireEvent.change(search, { target: { value: "a  b" } });
    const exactWhitespaceChoice = within(structuralSelection).getByRole("checkbox");
    expect(exactWhitespaceChoice).toHaveAttribute("value", "c:3");
    fireEvent.click(exactWhitespaceChoice);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(structuralPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind,
        params: {
          columns: [
            { id: "c:1", name: "sales" },
            { id: "c:3", name: "a  b" }
          ]
        }
      }),
      undefined
    );
  });

  it("keeps a nonempty column search editable after the schema shrinks", () => {
    const onPreview = vi.fn();
    const props = {
      metadata,
      filterModel: { filters: [], sort: [] },
      initialKind: "selectColumns" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search columns to keep" }), {
      target: { value: "city" }
    });
    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [metadata.schema[1]] }} />);
    expect(screen.getByText("No matching columns.")).toBeVisible();
    const search = screen.getByRole("searchbox", { name: "Search columns to keep" });
    expect(search).toHaveValue("city");
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: { columns: [{ id: "c:1", name: "sales" }] } }),
      undefined
    );
  });

  it.each([
    ["dropMissingRows", { how: "any" }],
    ["dropDuplicates", { keep: "first" }]
  ] as const)("requires explicit repair of unavailable selections in %s", (kind, defaults) => {
    const onPreview = vi.fn();
    const props = {
      metadata,
      filterModel: { filters: [], sort: [] },
      initialKind: kind,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "city" }));
    const survivor = screen.getByRole("checkbox", { name: "sales" });
    survivor.focus();
    view.rerender(<OperationBuilder {...props} metadata={{ ...metadata, schema: [metadata.schema[1]] }} />);
    expect(survivor).toHaveFocus();
    const preview = screen.getByRole("button", { name: "Preview changes" });
    fireEvent.click(preview);
    expect(onPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("The selected column is no longer available.");
    expect(screen.getByText(/Clearing them will use all columns/u)).toBeVisible();

    // Choosing another column must not silently discard the unavailable dependency.
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.click(preview);
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear unavailable selections" }));
    expect(survivor).toHaveFocus();
    fireEvent.click(preview);
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind, params: { ...defaults, columns: [{ id: "c:1", name: "sales" }] } }),
      undefined
    );

    // Empty still means all when the user deliberately clears the remaining selection.
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.click(preview);
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ kind, params: defaults }), undefined);
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  it("preserves valid selection order and renamed IDs when repairing a removed column", () => {
    const onPreview = vi.fn();
    const extra = { ...metadata.schema[0], id: "c:2", name: "region", position: 2 };
    const props = {
      metadata: { ...metadata, schema: [...metadata.schema, extra] },
      filterModel: { filters: [], sort: [] },
      initialKind: "selectColumns" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    for (const name of ["region", "city", "sales"]) fireEvent.click(screen.getByRole("checkbox", { name }));
    const next = {
      ...metadata,
      schema: [
        { ...metadata.schema[1], name: "revenue", position: 0 },
        { ...extra, position: 1 }
      ]
    };
    view.rerender(<OperationBuilder {...props} metadata={next} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear unavailable selections" }));
    expect(screen.getByText("Selected order: region → revenue")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        params: {
          columns: [
            { id: "c:2", name: "region" },
            { id: "c:1", name: "revenue" }
          ]
        }
      }),
      undefined
    );
  });

  it("preserves an existing select-columns order when previewed unchanged", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          latestStepInputSchema: metadata.schema,
          steps: [
            {
              id: "reverse-columns",
              kind: "selectColumns",
              params: {
                columns: [
                  { id: "c:1", name: "sales" },
                  { id: "c:0", name: "city" }
                ]
              }
            }
          ]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={{
          id: "reverse-columns",
          kind: "selectColumns",
          params: {
            columns: [
              { id: "c:1", name: "sales" },
              { id: "c:0", name: "city" }
            ]
          }
        }}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByText("Selected order: sales → city")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Columns to keep" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search columns to keep" }), { target: { value: "city" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: "reverse-columns",
        kind: "selectColumns",
        params: {
          columns: [
            { id: "c:1", name: "sales" },
            { id: "c:0", name: "city" }
          ]
        }
      },
      "reverse-columns"
    );
  });

  it("records select-columns choices in interaction order", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="selectColumns"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const selection = screen.getByRole("group", { name: "Columns to keep" });
    const search = within(selection).getByRole("searchbox", { name: "Search columns to keep" });
    fireEvent.change(search, { target: { value: "sales" } });
    fireEvent.click(within(selection).getByRole("checkbox", { name: "sales" }));
    fireEvent.change(search, { target: { value: "city" } });
    fireEvent.click(within(selection).getByRole("checkbox", { name: "city" }));
    expect(screen.getByText("Selected order: sales → city")).toBeInTheDocument();
    expect(selection).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "selectColumns",
        params: {
          columns: [
            { id: "c:1", name: "sales" },
            { id: "c:0", name: "city" }
          ]
        }
      }),
      undefined
    );
  });

  it("edits a categorical reference list by stable ID when labels are duplicated", () => {
    const categoricalPreview = vi.fn();
    const duplicateColumns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 }
    ];
    const initialStep: TransformStep = {
      id: "encode-second-value",
      kind: "oneHotEncode",
      params: {
        columns: [{ id: "c:1", name: "value" }],
        prefixSeparator: "",
        dropOriginal: true
      }
    };
    render(
      <OperationBuilder
        metadata={{
          ...metadata,
          schema: duplicateColumns,
          latestStepInputSchema: duplicateColumns,
          steps: [initialStep]
        }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={categoricalPreview}
      />
    );
    const categoricalSelection = screen.getByRole("group", { name: "Categorical columns" });
    expect(within(categoricalSelection).getByRole("checkbox", { name: "value, column 1" })).not.toBeChecked();
    expect(within(categoricalSelection).getByRole("checkbox", { name: "value, column 2" })).toBeChecked();
    fireEvent.change(within(categoricalSelection).getByRole("searchbox", { name: "Search categorical columns" }), {
      target: { value: "column 1" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(categoricalPreview).toHaveBeenCalledOnce();
    expect(categoricalPreview).toHaveBeenCalledWith(initialStep, initialStep.id);
  });

  it("authors one-hot encoding with an intentionally empty prefix separator", () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="oneHotEncode"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "city" }));
    fireEvent.change(screen.getByLabelText("Prefix separator"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));

    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("round-trips an intentionally empty multi-label output prefix", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "labels-without-prefix",
      kind: "multiLabelBinarize",
      params: {
        column: { id: "c:0", name: "city" },
        delimiter: ",",
        prefix: "",
        dropOriginal: false
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByLabelText("Output prefix mode")).toHaveValue("custom");
    expect(screen.getByLabelText("Custom output prefix")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it("authors and edits a find/replace step with an empty find pattern", () => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: "replace-empty-boundaries",
      kind: "findReplace",
      params: {
        column: { id: "c:0", name: "city" },
        find: "",
        replacement: "-",
        regex: false
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByLabelText("Find (blank matches empty boundaries)")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it.each([
    ["omitted", undefined],
    ["null", null]
  ] as const)("preserves default whitespace stripping when characters is %s", (_caseName, characters) => {
    const onPreview = vi.fn();
    const initialStep: TransformStep = {
      id: `strip-${_caseName}`,
      kind: "stripText",
      params: {
        column: { id: "c:0", name: "city" },
        ...(characters === null ? { characters } : {})
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, latestStepInputSchema: metadata.schema, steps: [initialStep] }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={initialStep}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(screen.getByLabelText("Characters (blank means whitespace)")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "Labels column",
      step: {
        id: "labels",
        kind: "multiLabelBinarize",
        params: { column: { id: "c:1", name: "value" }, delimiter: ",", dropOriginal: false }
      }
    },
    {
      label: "Text column",
      step: {
        id: "replace",
        kind: "findReplace",
        params: {
          column: { id: "c:1", name: "value" },
          find: "before",
          replacement: "after",
          regex: false
        }
      }
    },
    {
      label: "Text column",
      step: {
        id: "strip",
        kind: "stripText",
        params: { columns: [{ id: "c:1", name: "value" }] }
      }
    },
    {
      label: "Text column",
      step: {
        id: "split",
        kind: "splitText",
        params: { column: { id: "c:1", name: "value" }, delimiter: ",", index: 0, newColumn: "part" }
      }
    },
    {
      label: "Text column",
      step: {
        id: "split-columns",
        kind: "splitTextColumns",
        params: {
          column: { id: "c:1", name: "value" },
          delimiter: ",",
          newColumns: ["first", "second"]
        }
      }
    },
    ...(["capitalizeText", "lowerText", "upperText"] as const).map((kind) => ({
      label: "Text column",
      step: {
        id: kind,
        kind,
        params: { columns: [{ id: "c:1", name: "value" }], newColumn: `${kind}_result` }
      } as TransformStep
    })),
    ...(["minMaxScale", "floorNumber", "ceilNumber"] as const).map((kind) => ({
      label: "Numeric column",
      step: {
        id: kind,
        kind,
        params: { column: { id: "c:1", name: "value" }, newColumn: `${kind}_result` }
      }
    })),
    {
      label: "Numeric column",
      step: {
        id: "rank",
        kind: "denseRank",
        params: { column: { id: "c:1", name: "value" }, direction: "desc", newColumn: "ranked" }
      }
    },
    {
      label: "Numeric column",
      step: {
        id: "round",
        kind: "roundNumber",
        params: { columns: [{ id: "c:1", name: "value" }], decimals: 2, newColumn: "rounded" }
      }
    },
    {
      label: "Date or datetime column",
      step: {
        id: "format",
        kind: "formatDatetime",
        params: { column: { id: "c:1", name: "value" }, format: "%Y-%m-%d", newColumn: "formatted" }
      }
    }
  ] satisfies { label: string; step: TransformStep }[])(
    "edits $step.kind by saved column ID instead of a duplicate label",
    ({ label, step }) => {
      const onPreview = vi.fn();
      const columnType =
        step.kind === "formatDatetime"
          ? ("datetime" as const)
          : [
                "multiLabelBinarize",
                "findReplace",
                "stripText",
                "splitText",
                "splitTextColumns",
                "capitalizeText",
                "lowerText",
                "upperText"
              ].includes(step.kind)
            ? ("string" as const)
            : ("float" as const);
      const duplicateColumns = [
        { ...metadata.schema[0], id: "c:0", name: "value", position: 0, type: columnType },
        { ...metadata.schema[1], id: "c:1", name: "value", position: 1, type: columnType }
      ];
      render(
        <OperationBuilder
          metadata={{
            ...metadata,
            schema: duplicateColumns,
            latestStepInputSchema: duplicateColumns,
            steps: [step]
          }}
          filterModel={{ filters: [], sort: [] }}
          initialStep={step}
          onClose={() => undefined}
          onPreview={onPreview}
        />
      );

      if (["stripText", "capitalizeText", "lowerText", "upperText", "roundNumber"].includes(step.kind)) {
        const group = screen.getByRole("group", {
          name: ["stripText", "capitalizeText", "lowerText", "upperText"].includes(step.kind)
            ? "Text columns"
            : "Numeric columns"
        });
        const selection = within(group);
        expect(selection.getByRole("checkbox", { name: "value, column 2" })).toBeChecked();
        expect(selection.getByRole("checkbox", { name: "value, column 1" })).not.toBeChecked();
        expect(selection.queryByRole("combobox")).not.toBeInTheDocument();
      } else {
        const columnSelect = screen.getByLabelText(label) as HTMLSelectElement;
        expect(columnSelect.value).toBe("c:1");
        expect(Array.from(columnSelect.options, (option) => option.text)).toEqual([
          "value, column 1",
          "value, column 2"
        ]);
      }
      fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
      expect(onPreview).toHaveBeenCalledOnce();
      expect(onPreview).toHaveBeenCalledWith({ ...step, params: expect.objectContaining(step.params) }, step.id);
    }
  );

  it("shows a typed by-example table and blocks preview until every cell is valid", async () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(await screen.findByRole("combobox", { name: "Output type" })).toHaveValue("text");
    const table = screen.getByRole("table", { name: "Examples in source-column order" });
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["city", "Output", "Actions"]);
    expect(screen.getByLabelText("Example 1 input city")).toHaveValue("DACH-DE-00482");
    expect(screen.getByLabelText("Example 1 output")).toHaveValue("DE");
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("NORDICS-SE-01940");
    expect(screen.getByLabelText("Example 2 output")).toHaveValue("SE");

    const sources = screen.getByRole("group", { name: "Source columns" });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "sales" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Example 1 input sales: Enter a number or mark it null.");
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();

    const firstSales = screen.getByLabelText("Example 1 input sales");
    fireEvent.change(firstSales, { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Example 2 input sales"), { target: { value: "2.5" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeEnabled();

    fireEvent.change(firstSales, { target: { value: "-0" } });
    expect(firstSales).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Negative zero is not supported.");
    fireEvent.change(firstSales, { target: { value: "9007199254740992" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Use an integer within JavaScript's safe range.");
    fireEvent.change(firstSales, { target: { value: "1.5" } });

    fireEvent.change(screen.getByRole("combobox", { name: "Output type" }), { target: { value: "number" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Example 1 output: Enter a valid JSON number.");
    fireEvent.change(screen.getByLabelText("Example 1 output"), { target: { value: "42" } });
    fireEvent.change(screen.getByLabelText("Example 2 output"), { target: { value: "7.5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Example 2 output is null" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "byExample",
        params: {
          sourceColumns: [
            { id: "c:0", name: "city" },
            { id: "c:1", name: "sales" }
          ],
          newColumn: "example_result",
          examples: [
            { inputs: ["DACH-DE-00482", 1.5], output: 42 },
            { inputs: ["NORDICS-SE-01940", 2.5], output: null }
          ]
        }
      }),
      undefined
    );
  });

  it("edits boolean inputs, distinguishes empty text from null, and labels every table control", async () => {
    const onPreview = vi.fn();
    const columns = [
      metadata.schema[0],
      { id: "c:2", name: "active", position: 2, rawType: "Boolean", type: "boolean" as const, nullable: true }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns, shape: { rows: 2, columns: columns.length } }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const sources = await screen.findByRole("group", { name: "Source columns" });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "active" }));
    const table = screen.getByRole("table", { name: "Examples in source-column order" });
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["city", "active", "Output", "Actions"]);
    const firstActive = screen.getByRole("combobox", { name: "Example 1 input active" });
    expect(firstActive).toHaveValue("true");
    fireEvent.change(screen.getByRole("combobox", { name: "Example 2 input active" }), {
      target: { value: "false" }
    });
    fireEvent.change(screen.getByLabelText("Example 1 input city"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Example 2 input city is null" }));
    expect(screen.getByLabelText("Example 2 input city")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Example 2 output is null" }));
    expect(screen.getByLabelText("Example 2 output")).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "byExample",
        params: {
          sourceColumns: [
            { id: "c:0", name: "city" },
            { id: "c:2", name: "active" }
          ],
          newColumn: "example_result",
          examples: [
            { inputs: ["", true], output: "DE" },
            { inputs: [null, false], output: null }
          ]
        }
      }),
      undefined
    );
  });

  it("adds, reorders, clears, and removes by-example rows while keeping focus in the table group", async () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const group = await screen.findByRole("group", { name: "Examples" });
    expect(screen.getByRole("button", { name: "Remove example 1" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move example 1 up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move example 2 down" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add example" }));
    fireEvent.change(screen.getByLabelText("Example 3 input city"), { target: { value: "Paris" } });
    fireEvent.change(screen.getByLabelText("Example 3 output"), { target: { value: "FR" } });

    const moveUp = screen.getByRole("button", { name: "Move example 3 up" });
    moveUp.focus();
    fireEvent.click(moveUp, { detail: 0 });
    expect(group).toHaveFocus();
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("Paris");
    expect(screen.getByLabelText("Example 3 input city")).toHaveValue("NORDICS-SE-01940");

    fireEvent.click(screen.getByRole("checkbox", { name: "Example 2 input city is null" }));
    expect(screen.getByRole("checkbox", { name: "Example 2 input city is null" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Clear example 2" }));
    expect(screen.getByRole("checkbox", { name: "Example 2 input city is null" })).not.toBeChecked();
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("");
    expect(screen.getByLabelText("Example 2 output")).toHaveValue("");

    const remove = screen.getByRole("button", { name: "Remove example 3" });
    remove.focus();
    fireEvent.click(remove, { detail: 0 });
    expect(group).toHaveFocus();
    expect(screen.queryByLabelText("Example 3 input city")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove example 1" })).toBeDisabled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("fills examples from current page rows and focuses the output for editing", async () => {
    const onPreview = vi.fn();
    const sampleRows: ByExampleSampleRow[] = [
      {
        id: "r:0",
        rowNumber: 0,
        values: new Map<string, JsonScalar>([
          ["c:0", "Milan"],
          ["c:1", 13.5]
        ])
      },
      {
        id: "r:1",
        rowNumber: 1,
        rowLabel: "second",
        values: new Map<string, JsonScalar>([
          ["c:0", "Berlin"],
          ["c:1", 26]
        ])
      }
    ];
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        sampleRows={sampleRows}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    expect(await screen.findByLabelText("Example 1 input city")).toHaveValue("Milan");
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("Berlin");
    expect(screen.getByLabelText("Example 1 output")).toHaveValue("");

    const sources = screen.getByRole("group", { name: "Source columns" });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "sales" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a number or mark it null.");

    fireEvent.click(screen.getByRole("button", { name: "Use row as example for example 1" }));
    const picker = screen.getByRole("region", { name: "Current rows for example 1" });
    expect(within(picker).getByRole("button", { name: 'Row 1 city: "Milan", sales: 13.5' })).toBeInTheDocument();
    fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("region", { name: "Current rows for example 1" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use row as example for example 1" })).toHaveFocus();
    expect(screen.getByLabelText("Example 1 input sales")).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "Use row as example for example 1" }));
    fireEvent.click(screen.getByRole("button", { name: 'Row 1 city: "Milan", sales: 13.5' }));
    expect(screen.getByLabelText("Example 1 input city")).toHaveValue("Milan");
    expect(screen.getByLabelText("Example 1 input sales")).toHaveValue("13.5");
    expect(screen.getByLabelText("Example 1 output")).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Use row as example for example 2" }));
    fireEvent.click(screen.getByRole("button", { name: 'second (row 2) city: "Berlin", sales: 26' }));
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("Berlin");
    expect(screen.getByLabelText("Example 2 input sales")).toHaveValue("26");
    expect(screen.getByLabelText("Example 2 output")).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add example" }));
    fireEvent.click(screen.getByRole("button", { name: "Use row as example for example 3" }));
    fireEvent.click(screen.getByRole("button", { name: 'Row 1 city: "Milan", sales: 13.5' }));
    expect(screen.getByLabelText("Example 3 input city")).toHaveValue("Milan");
    expect(screen.getByLabelText("Example 3 input sales")).toHaveValue("13.5");
    expect(screen.getByLabelText("Example 3 output")).toHaveFocus();
    fireEvent.change(screen.getByLabelText("Example 3 output"), { target: { value: "keep" } });

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "byExample",
        params: {
          sourceColumns: [
            { id: "c:0", name: "city" },
            { id: "c:1", name: "sales" }
          ],
          newColumn: "example_result",
          examples: [
            { inputs: ["Milan", 13.5], output: "" },
            { inputs: ["Berlin", 26], output: "" },
            { inputs: ["Milan", 13.5], output: "keep" }
          ]
        }
      }),
      undefined
    );
  });

  it("edits examples as synchronized JSON and keeps table state on invalid JSON", async () => {
    const onPreview = vi.fn();
    const sampleRows: ByExampleSampleRow[] = [
      {
        id: "r:0",
        rowNumber: 0,
        values: new Map<string, JsonScalar>([["c:0", "Milan"]])
      },
      {
        id: "r:1",
        rowNumber: 1,
        values: new Map<string, JsonScalar>([["c:0", "Berlin"]])
      }
    ];
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        sampleRows={sampleRows}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const toggle = await screen.findByRole("button", { name: "Edit as JSON" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Examples JSON")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const initialJson = JSON.parse((screen.getByLabelText("Examples JSON") as HTMLTextAreaElement).value);
    expect(initialJson).toEqual([
      { inputs: ["Milan"], output: "" },
      { inputs: ["Berlin"], output: "" }
    ]);

    fireEvent.change(screen.getByLabelText("Examples JSON"), {
      target: {
        value: JSON.stringify([
          { inputs: ["Milan"], output: "M" },
          { inputs: ["Paris"], output: "P" },
          { inputs: ["Oslo"], output: "O" }
        ])
      }
    });
    expect(screen.getByLabelText("Example 1 input city")).toHaveValue("Milan");
    expect(screen.getByLabelText("Example 2 input city")).toHaveValue("Paris");
    expect(screen.getByLabelText("Example 3 output")).toHaveValue("O");
    expect(screen.queryByText("Examples JSON must be valid JSON.")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Example 2 output"), { target: { value: "PARIS" } });
    expect(JSON.parse((screen.getByLabelText("Examples JSON") as HTMLTextAreaElement).value)[1].output).toBe("PARIS");

    fireEvent.change(screen.getByLabelText("Examples JSON"), { target: { value: "{" } });
    expect(screen.getByText("Examples JSON must be valid JSON.")).toBeInTheDocument();
    expect(screen.getByLabelText("Example 2 output")).toHaveValue("PARIS");

    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Examples JSON")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(JSON.parse((screen.getByLabelText("Examples JSON") as HTMLTextAreaElement).value)[1].output).toBe("PARIS");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "byExample",
        params: {
          sourceColumns: [{ id: "c:0", name: "city" }],
          newColumn: "example_result",
          examples: [
            { inputs: ["Milan"], output: "M" },
            { inputs: ["Paris"], output: "PARIS" },
            { inputs: ["Oslo"], output: "O" }
          ]
        }
      }),
      undefined
    );
  });

  it("explains when current page rows do not include selected by-example source columns", async () => {
    const sampleRows: ByExampleSampleRow[] = [
      {
        id: "r:0",
        rowNumber: 0,
        values: new Map<string, JsonScalar>([["c:0", "Milan"]])
      }
    ];
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        sampleRows={sampleRows}
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    expect(await screen.findByRole("button", { name: "Use row as example for example 1" })).toBeEnabled();
    const sources = screen.getByRole("group", { name: "Source columns" });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "sales" }));
    const note = screen.getByText(/Current rows do not include sales/);
    expect(note).toHaveTextContent(
      "Current rows do not include sales. Scroll the grid to load that column before using current rows."
    );
    const useRow = screen.getByRole("button", { name: "Use row as example for example 1" });
    expect(useRow).toBeDisabled();
    expect(useRow).toHaveAttribute("aria-describedby", note.id);

    fireEvent.click(within(sources).getByRole("checkbox", { name: "sales" }));
    expect(screen.getByRole("button", { name: "Use row as example for example 1" })).toBeEnabled();
    expect(screen.queryByText(/Current rows do not include/)).not.toBeInTheDocument();
  });

  it("builds group keys and repeated aggregation values from stable duplicate-safe identities", () => {
    const onPreview = vi.fn();
    const columns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 },
      { ...metadata.schema[0], id: "c:2", name: "", position: 2 },
      { ...metadata.schema[1], id: "c:3", name: "7", position: 3 }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="groupBy"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const keys = screen.getByRole("group", { name: "Group keys" });
    for (const label of ["value, column 1", "value, column 2", "(empty name), column 3", "7"]) {
      expect(within(keys).getByRole("checkbox", { name: label })).toBeInTheDocument();
    }
    const search = within(keys).getByRole("searchbox", { name: "Search group keys" });
    fireEvent.change(search, { target: { value: "column 2" } });
    fireEvent.click(within(keys).getByRole("checkbox", { name: "value, column 2" }));
    fireEvent.change(search, { target: { value: "empty name" } });
    fireEvent.click(within(keys).getByRole("checkbox", { name: "(empty name), column 3" }));
    const value = screen.getByLabelText("Value 1") as HTMLSelectElement;
    fireEvent.change(value, { target: { value: "c:3" } });
    fireEvent.change(screen.getByLabelText("Output name"), { target: { value: "total" } });
    fireEvent.click(screen.getByRole("button", { name: "Add aggregation" }));
    fireEvent.change(screen.getByLabelText("Value 2"), { target: { value: "c:3" } });
    const aliases = screen.getAllByLabelText("Output name") as HTMLInputElement[];
    fireEvent.change(aliases[1], { target: { value: "average" } });
    fireEvent.change(screen.getByLabelText("Calculation 2"), { target: { value: "mean" } });
    expect(screen.getByLabelText("Value 1")).toHaveValue("c:3");
    expect(screen.getByLabelText("Value 2")).toHaveValue("c:3");
    expect(screen.getByLabelText("Calculation 1")).toHaveValue("sum");
    expect(screen.getByLabelText("Calculation 2")).toHaveValue("mean");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "groupBy",
        params: {
          keys: [
            { id: "c:1", name: "value" },
            { id: "c:2", name: "" }
          ],
          aggregations: [
            { column: { id: "c:3", name: "7" }, operation: "sum", alias: "total" },
            { column: { id: "c:3", name: "7" }, operation: "mean", alias: "average" }
          ]
        }
      }),
      undefined
    );
  });

  it("filters group inputs by portable type and keeps aggregation rows removable and reorderable", () => {
    const onPreview = vi.fn();
    const columns = [
      metadata.schema[0],
      metadata.schema[1],
      {
        id: "c:2",
        name: "when",
        position: 2,
        rawType: "Datetime",
        type: "datetime" as const,
        nullable: false
      },
      {
        id: "c:3",
        name: "items",
        position: 3,
        rawType: "List(String)",
        type: "list" as const,
        nullable: true
      }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns, shape: { rows: 2, columns: columns.length } }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="groupBy"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const keys = screen.getByRole("group", { name: "Group keys" });
    expect(within(keys).getByRole("checkbox", { name: "city" })).toBeInTheDocument();
    expect(within(keys).queryByRole("checkbox", { name: "items" })).not.toBeInTheDocument();
    fireEvent.click(within(keys).getByRole("checkbox", { name: "city" }));
    const search = within(keys).getByRole("searchbox", { name: "Search group keys" });
    fireEvent.change(search, { target: { value: "items" } });
    expect(within(keys).getByText("No matching columns.")).toBeVisible();
    expect(within(keys).queryByRole("checkbox")).not.toBeInTheDocument();

    expect(
      Array.from((screen.getByLabelText("Value 1") as HTMLSelectElement).options, (option) => option.value)
    ).toEqual(["c:1"]);
    fireEvent.change(screen.getByLabelText("Calculation 1"), { target: { value: "count" } });
    expect(
      Array.from((screen.getByLabelText("Value 1") as HTMLSelectElement).options, (option) => option.value)
    ).toEqual(["c:0", "c:1", "c:2"]);
    fireEvent.change(screen.getByLabelText("Value 1"), { target: { value: "c:0" } });
    fireEvent.change(screen.getByLabelText("Output name"), { target: { value: "city_count" } });

    fireEvent.click(screen.getByRole("button", { name: "Add aggregation" }));
    fireEvent.change(screen.getAllByLabelText("Output name")[1], { target: { value: "sales_sum" } });
    fireEvent.click(screen.getByRole("button", { name: "Move aggregation 2 up" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove aggregation 2" }));
    expect(screen.getByLabelText("Value 1")).toHaveValue("c:1");
    expect(screen.getByLabelText("Calculation 1")).toHaveValue("sum");
    expect(screen.getByLabelText("Output name")).toHaveValue("sales_sum");
    expect(screen.getByRole("button", { name: "Remove aggregation 1" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "groupBy",
        params: {
          keys: [{ id: "c:0", name: "city" }],
          aggregations: [{ column: { id: "c:1", name: "sales" }, operation: "sum", alias: "sales_sum" }]
        }
      }),
      undefined
    );
  });

  it.each([
    ["formula", "Left column", ["c:1"]],
    ["textLength", "Text column", ["c:0"]],
    ["upperText", "Text column", ["c:0"]],
    ["denseRank", "Numeric column", ["c:1"]],
    ["roundNumber", "Numeric column", ["c:1"]],
    ["formatDatetime", "Date or datetime column", ["c:2"]],
    ["extractDatetimePart", "Date or datetime column", ["c:2"]],
    ["truncateDatetime", "Date or datetime column", ["c:2"]],
    ["dateDiff", "Start column", ["c:2"]],
    ["dateAdd", "Date or datetime column", ["c:2"]],
    ["convertTimezone", "Datetime column", ["c:2"]]
  ] as const)("shows only compatible columns for %s", (kind, label, expectedIds) => {
    const columns = [
      metadata.schema[0],
      metadata.schema[1],
      {
        id: "c:2",
        name: "when",
        position: 2,
        rawType: "Datetime",
        type: "datetime" as const,
        nullable: false
      },
      {
        id: "c:3",
        name: "items",
        position: 3,
        rawType: "List(String)",
        type: "list" as const,
        nullable: true
      }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns, shape: { rows: 2, columns: columns.length } }}
        filterModel={{ filters: [], sort: [] }}
        initialKind={kind}
        onClose={() => undefined}
        onPreview={() => undefined}
      />
    );

    if (kind === "upperText" || kind === "roundNumber") {
      const group = screen.getByRole("group", { name: kind === "upperText" ? "Text columns" : "Numeric columns" });
      const checkboxes = within(group).getAllByRole("checkbox") as HTMLInputElement[];
      expect(checkboxes.map((checkbox) => checkbox.value)).toEqual(expectedIds);
      expect(checkboxes.filter((checkbox) => checkbox.checked).map((checkbox) => checkbox.value)).toEqual(expectedIds);
    } else {
      const select = screen.getByLabelText(label) as HTMLSelectElement;
      expect(Array.from(select.options, (option) => option.value)).toEqual(expectedIds);
    }
  });

  it.each([
    {
      kind: "extractDatetimePart",
      fields: [
        ["Datetime part", "week"],
        ["Output column (blank replaces in place)", "week"]
      ],
      expected: {
        column: { id: "c:2", name: "start" },
        part: "week",
        newColumn: "week"
      }
    },
    {
      kind: "truncateDatetime",
      fields: [
        ["Truncate to", "month"],
        ["Output column (blank replaces in place)", "month_start"]
      ],
      expected: {
        column: { id: "c:2", name: "start" },
        part: "month",
        newColumn: "month_start"
      }
    },
    {
      kind: "dateDiff",
      fields: [
        ["Start column", "c:2"],
        ["End column", "c:4"],
        ["Difference unit", "hour"],
        ["New column", "gap"]
      ],
      expected: {
        startColumn: { id: "c:2", name: "start" },
        endColumn: { id: "c:4", name: "end" },
        unit: "hour",
        newColumn: "gap"
      }
    },
    {
      kind: "dateAdd",
      fields: [
        ["Amount", "2"],
        ["Unit", "month"],
        ["Output column (blank replaces in place)", "shifted"]
      ],
      expected: {
        column: { id: "c:2", name: "start" },
        amount: 2,
        unit: "month",
        newColumn: "shifted"
      }
    },
    {
      kind: "convertTimezone",
      fields: [
        ["Timezone", "Asia/Tokyo"],
        ["Output column (blank replaces in place)", "tokyo"]
      ],
      expected: {
        column: { id: "c:2", name: "start" },
        timezone: "Asia/Tokyo",
        newColumn: "tokyo"
      }
    }
  ] as const)("collects $kind fields and previews them", ({ kind, fields, expected }) => {
    const onPreview = vi.fn();
    const columns = [
      metadata.schema[0],
      metadata.schema[1],
      {
        id: "c:2",
        name: "start",
        position: 2,
        rawType: "Datetime",
        type: "datetime" as const,
        nullable: false
      },
      {
        id: "c:4",
        name: "end",
        position: 3,
        rawType: "Datetime",
        type: "datetime" as const,
        nullable: false
      }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns, shape: { rows: 2, columns: columns.length } }}
        filterModel={{ filters: [], sort: [] }}
        initialKind={kind}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    for (const [label, value] of fields) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({ kind, params: expected }), undefined);
  });

  it("preserves by-example source interaction order and aligned scalar arrays", async () => {
    const onPreview = vi.fn();
    const columns = [
      { ...metadata.schema[0], id: "c:0", name: "value", position: 0 },
      { ...metadata.schema[1], id: "c:1", name: "value", position: 1 },
      { ...metadata.schema[0], id: "c:2", name: "", position: 2 },
      { ...metadata.schema[1], id: "c:3", name: "7", position: 3 }
    ];
    render(
      <OperationBuilder
        metadata={{ ...metadata, schema: columns }}
        filterModel={{ filters: [], sort: [] }}
        initialKind="byExample"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );

    const sources = await screen.findByRole("group", { name: "Source columns" });
    expect(within(sources).getByRole("checkbox", { name: "value, column 1" })).toBeChecked();
    const search = within(sources).getByRole("searchbox", { name: "Search source columns" });
    fireEvent.change(search, { target: { value: "7" } });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "7" }));
    expect(screen.getByText("Selected order: value, column 1 → 7")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "column 1" } });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "value, column 1" }));
    fireEvent.change(search, { target: { value: "column 2" } });
    fireEvent.click(within(sources).getByRole("checkbox", { name: "value, column 2" }));
    expect(screen.getByText("Selected order: 7 → value, column 2")).toBeInTheDocument();

    const examples = [
      { inputs: [1, 10], output: "a1" },
      { inputs: [2, 20], output: "b2" }
    ];
    fireEvent.change(screen.getByLabelText("Example 1 input 7"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Example 1 input value, column 2"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Example 1 output"), { target: { value: "a1" } });
    fireEvent.change(screen.getByLabelText("Example 2 input 7"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Example 2 input value, column 2"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Example 2 output"), { target: { value: "b2" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "byExample",
        params: {
          sourceColumns: [
            { id: "c:3", name: "7" },
            { id: "c:1", name: "value" }
          ],
          newColumn: "example_result",
          examples
        }
      }),
      undefined
    );
  });

  it("requests a lookup file, suggests keys and non-colliding names, and previews the chosen columns", () => {
    const post = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined);
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="lookupColumns"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const choose = screen.getByRole("button", { name: "Choose file" });
    fireEvent.click(choose);
    expect(choose).toBeDisabled();
    expect(screen.getByText("Choose a file in the dialog.")).toBeInTheDocument();
    const request = post.mock.lastCall?.[0] as { kind: string; requestId: string };
    expect(request).toEqual({ kind: "lookupFile", requestId: expect.any(String) });

    act(() => publishLookupFileState(request.requestId, { status: "failed", message: "The file is unreadable." }));
    expect(screen.getByRole("alert")).toHaveTextContent("The file is unreadable.");
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    const retry = post.mock.lastCall?.[0] as { requestId: string };
    const file = { path: "/data/cities.csv", format: "csv" } as const;
    act(() =>
      publishLookupFileState(retry.requestId, {
        status: "described",
        file,
        columns: [
          { name: "City", rawType: "String", type: "string" },
          { name: "sales", rawType: "Int64", type: "integer" },
          { name: "region", rawType: "String", type: "string" }
        ],
        rowCount: 3
      })
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("3 rows in /data/cities.csv")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Key 1" })).toHaveValue("c:0");
    expect(screen.getByRole("combobox", { name: "Lookup key 1" })).toHaveValue("City");
    expect(screen.getByRole("combobox", { name: "Lookup column 1" })).toHaveValue("sales");
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("sales_lookup");
    expect(screen.getByRole("textbox", { name: "New column 2" })).toHaveValue("region");

    fireEvent.change(screen.getByRole("combobox", { name: "Lookup column 2" }), { target: { value: "City" } });
    expect(screen.getByRole("textbox", { name: "New column 2" })).toHaveValue("City_lookup");
    fireEvent.change(screen.getByRole("textbox", { name: "New column 1" }), { target: { value: "lookup sales" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Lookup column 1" }), { target: { value: "region" } });
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("lookup sales");

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "lookupColumns",
        params: {
          file,
          keys: [{ column: { id: "c:0", name: "city" }, lookupColumn: "City" }],
          columns: [
            { lookupColumn: "region", newColumn: "lookup sales" },
            { lookupColumn: "City", newColumn: "City_lookup" }
          ]
        }
      }),
      undefined
    );
  });

  it("renders accessible slice row controls and submits random sampling settings", () => {
    const onPreview = vi.fn();
    const sliceMetadata: SessionMetadata = {
      ...metadata,
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true }
      ]
    };
    render(
      <OperationBuilder
        metadata={sliceMetadata}
        filterModel={metadata.filterModel}
        initialKind="sliceRows"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByRole("combobox", { name: "Mode" })).toHaveValue("first");
    expect(screen.getByRole("spinbutton", { name: "Rows to keep" })).toHaveValue(10);
    expect(screen.queryByRole("spinbutton", { name: "Percentage of rows" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Stratify column (optional)" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "Mode" }), { target: { value: "random" } });
    expect(screen.getByRole("combobox", { name: "Sample size by" })).toHaveValue("count");
    expect(screen.getByRole("spinbutton", { name: "Rows to sample" })).toHaveValue(10);
    expect(screen.getByRole("spinbutton", { name: "Random seed" })).toHaveValue(42);
    const stratify = screen.getByRole("combobox", { name: "Stratify column (optional)" });
    expect(stratify).toHaveValue("");
    expect(
      within(stratify)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["Do not stratify", "city", "sales", "region"]);

    fireEvent.change(screen.getByRole("combobox", { name: "Sample size by" }), {
      target: { value: "percentage" }
    });
    expect(screen.queryByRole("spinbutton", { name: "Rows to sample" })).not.toBeInTheDocument();
    const percentage = screen.getByRole("spinbutton", { name: "Percentage of rows" });
    expect(percentage).toHaveValue(10);
    fireEvent.change(percentage, { target: { value: "25" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Random seed" }), { target: { value: "9" } });
    fireEvent.change(stratify, { target: { value: "c:0" } });
    expect(screen.getByRole("form", { name: "Operation settings" })).toBeValid();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "sliceRows",
        params: { mode: "random", percentage: 25, seed: 9, stratifyColumn: { id: "c:0", name: "city" } }
      },
      undefined
    );
  });

  it("renders accessible combine column controls with ordered text-only selection", () => {
    const onPreview = vi.fn();
    const combineMetadata: SessionMetadata = {
      ...metadata,
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true }
      ]
    };
    render(
      <OperationBuilder
        metadata={combineMetadata}
        filterModel={metadata.filterModel}
        initialKind="combineColumns"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const selection = screen.getByRole("group", { name: "Text columns to combine (in order)" });
    expect(selection).toHaveAccessibleDescription(expect.stringContaining("Check columns in the order"));
    expect(within(selection).getByRole("searchbox", { name: "Search text columns" })).toBeInTheDocument();
    expect(within(selection).getByRole("checkbox", { name: "city" })).toBeInTheDocument();
    expect(within(selection).getByRole("checkbox", { name: "region" })).toBeInTheDocument();
    expect(within(selection).queryByRole("checkbox", { name: "sales" })).not.toBeInTheDocument();

    fireEvent.click(within(selection).getByRole("checkbox", { name: "region" }));
    fireEvent.click(within(selection).getByRole("checkbox", { name: "city" }));
    expect(within(selection).getByText("Selected order: region → city")).toBeInTheDocument();
    const delimiter = screen.getByRole("textbox", { name: "Delimiter" });
    expect(delimiter).toHaveValue(", ");
    fireEvent.change(delimiter, { target: { value: " | " } });
    fireEvent.change(screen.getByRole("combobox", { name: "Missing values" }), {
      target: { value: "propagateNull" }
    });
    const output = screen.getByRole("textbox", { name: "New column" });
    expect(output).toHaveValue("combined");
    fireEvent.change(output, { target: { value: "joined" } });
    expect(screen.getByRole("form", { name: "Operation settings" })).toBeValid();

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledWith(
      {
        id: expect.any(String),
        kind: "combineColumns",
        params: {
          columns: [
            { id: "c:2", name: "region" },
            { id: "c:0", name: "city" }
          ],
          delimiter: " | ",
          nullHandling: "propagateNull",
          newColumn: "joined"
        }
      },
      undefined
    );
  });

  it("restores saved slice and combine settings when editing", () => {
    const onPreview = vi.fn();
    const editMetadata: SessionMetadata = {
      ...metadata,
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true }
      ]
    };
    const sliceStep: TransformStep = {
      id: "saved-slice",
      kind: "sliceRows",
      params: { mode: "random", percentage: 30, seed: 5, stratifyColumn: { id: "c:2", name: "region" } }
    };
    const view = render(
      <OperationBuilder
        metadata={editMetadata}
        filterModel={metadata.filterModel}
        initialStep={sliceStep}
        editInputSchema={editMetadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByRole("combobox", { name: "Mode" })).toHaveValue("random");
    expect(screen.getByRole("combobox", { name: "Sample size by" })).toHaveValue("percentage");
    expect(screen.getByRole("spinbutton", { name: "Percentage of rows" })).toHaveValue(30);
    expect(screen.getByRole("spinbutton", { name: "Random seed" })).toHaveValue(5);
    expect(screen.getByRole("combobox", { name: "Stratify column (optional)" })).toHaveValue("c:2");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(sliceStep, "saved-slice");

    const combineStep: TransformStep = {
      id: "saved-combine",
      kind: "combineColumns",
      params: {
        columns: [
          { id: "c:0", name: "city" },
          { id: "c:2", name: "region" }
        ],
        delimiter: ";",
        nullHandling: "emptyString",
        newColumn: "joined"
      }
    };
    view.unmount();
    render(
      <OperationBuilder
        metadata={editMetadata}
        filterModel={metadata.filterModel}
        initialStep={combineStep}
        editInputSchema={editMetadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const selection = screen.getByRole("group", { name: "Text columns to combine (in order)" });
    expect(within(selection).getByRole("checkbox", { name: "city" })).toBeChecked();
    expect(within(selection).getByRole("checkbox", { name: "region" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Delimiter" })).toHaveValue(";");
    expect(screen.getByRole("combobox", { name: "Missing values" })).toHaveValue("emptyString");
    expect(screen.getByRole("textbox", { name: "New column" })).toHaveValue("joined");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(combineStep, "saved-combine");
  });

  it("appends rows from a chosen file, a dragged-in initial file, or a live dataframe variable", () => {
    const post = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined);
    const onPreview = vi.fn();
    const file = { path: "/data/extra rows.parquet", format: "parquet" } as const;
    const described: LookupFileState = {
      status: "described",
      file,
      columns: [{ name: "city", rawType: "large_string", type: "string" }],
      rowCount: 2
    };
    const first = render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="appendFile"
        initialParams={{ file }}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const request = post.mock.lastCall?.[0] as { kind: string; requestId: string; file?: unknown };
    expect(request).toEqual({ kind: "lookupFile", requestId: expect.any(String), file });
    expect(screen.getByText("Reading the file to append...")).toBeInTheDocument();
    act(() => publishLookupFileState(request.requestId, described));
    expect(screen.getByText("2 rows in /data/extra rows.parquet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      { id: expect.any(String), kind: "appendFile", params: { file } },
      undefined
    );

    first.unmount();
    post.mockClear();
    const view = render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="appendFile"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(screen.getByRole("radio", { name: "Live dataframe" }));
    const variable = screen.getByRole("textbox", { name: "Live dataframe variable" });
    fireEvent.change(variable, { target: { value: "other_df" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      { id: expect.any(String), kind: "appendFile", params: { variable: "other_df" } },
      undefined
    );

    view.unmount();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="appendFile"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    const chosen = post.mock.lastCall?.[0] as { requestId: string };
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
    act(() => publishLookupFileState(chosen.requestId, described));
    expect(screen.getByText("2 rows in /data/extra rows.parquet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview changes" })).toBeEnabled();
  });

  it("configures join tables from a chosen file, suggests portable names, and supports filtering joins", async () => {
    const post = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined);
    const onPreview = vi.fn();
    const joinMetadata: SessionMetadata = {
      ...metadata,
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true },
        { id: "c:3", name: "units", position: 3, rawType: "Int64", type: "integer", nullable: true }
      ]
    };
    render(
      <OperationBuilder
        metadata={joinMetadata}
        filterModel={metadata.filterModel}
        initialKind="joinTables"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(await screen.findByRole("button", { name: "Choose file" }));
    const request = post.mock.lastCall?.[0] as { kind: string; requestId: string };
    expect(request).toEqual({ kind: "lookupFile", requestId: expect.any(String) });
    const file = { path: "/data/regions.parquet", format: "parquet" } as const;
    const described: LookupFileState = {
      status: "described",
      file,
      columns: [
        { name: "region", rawType: "String", type: "string" },
        { name: "sales", rawType: "Float64", type: "float" },
        { name: "label", rawType: "String", type: "string" }
      ],
      rowCount: 3
    };
    act(() => publishLookupFileState(request.requestId, described));
    expect(screen.getByRole("combobox", { name: "Key 1" })).toHaveValue("c:2");
    expect(screen.getByRole("combobox", { name: "Right key 1" })).toHaveValue("region");
    expect(screen.getByRole("combobox", { name: "Right column 1" })).toHaveValue("sales");
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("sales_right");
    expect(screen.getByRole("combobox", { name: "Right column 2" })).toHaveValue("label");
    expect(screen.getByRole("textbox", { name: "New column 2" })).toHaveValue("label");
    fireEvent.change(screen.getByRole("combobox", { name: "Join type" }), { target: { value: "full" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "joinTables",
        params: {
          joinType: "full",
          file,
          keys: [{ column: { id: "c:2", name: "region" }, rightColumn: "region" }],
          columns: [
            { rightColumn: "sales", newColumn: "sales_right" },
            { rightColumn: "label", newColumn: "label" }
          ]
        }
      },
      undefined
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Join type" }), { target: { value: "semi" } });
    expect(screen.queryByRole("group", { name: "Columns to add" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "joinTables",
        params: {
          joinType: "semi",
          file,
          keys: [{ column: { id: "c:2", name: "region" }, rightColumn: "region" }],
          columns: []
        }
      },
      undefined
    );
  });

  it("configures join tables from a live dataframe variable", async () => {
    const onPreview = vi.fn();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialKind="joinTables"
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Live dataframe" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Live dataframe variable" }), {
      target: { value: "other_df" }
    });
    expect(screen.getByRole("combobox", { name: "Key 1" })).toHaveValue("c:0");
    fireEvent.change(screen.getByRole("textbox", { name: "Right key 1" }), { target: { value: "region_id" } });
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Right column 1" }), { target: { value: "region_label" } });
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("region_label");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(
      {
        id: expect.any(String),
        kind: "joinTables",
        params: {
          joinType: "inner",
          variable: "other_df",
          keys: [{ column: { id: "c:0", name: "city" }, rightColumn: "region_id" }],
          columns: [{ rightColumn: "region_label", newColumn: "region_label" }]
        }
      },
      undefined
    );
  });

  it("restores a saved join step after its lookup file columns load", async () => {
    const post = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined);
    const onPreview = vi.fn();
    const joinMetadata: SessionMetadata = {
      ...metadata,
      schema: [
        ...metadata.schema,
        { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: true }
      ]
    };
    const file = { path: "/data/regions.parquet", format: "parquet" } as const;
    const initialStep: TransformStep = {
      id: "saved-join",
      kind: "joinTables",
      params: {
        joinType: "left",
        file,
        keys: [{ column: { id: "c:2", name: "region" }, rightColumn: "code" }],
        columns: [{ rightColumn: "label", newColumn: "region_label" }]
      }
    };
    render(
      <OperationBuilder
        metadata={joinMetadata}
        filterModel={metadata.filterModel}
        initialStep={initialStep}
        editInputSchema={joinMetadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    await screen.findByRole("combobox", { name: "Join type" });
    const request = post.mock.lastCall?.[0] as { kind: string; requestId: string; file: unknown };
    expect(request).toEqual({ kind: "lookupFile", requestId: expect.any(String), file });
    const described: LookupFileState = {
      status: "described",
      file,
      columns: [
        { name: "code", rawType: "String", type: "string" },
        { name: "label", rawType: "String", type: "string" }
      ],
      rowCount: 2
    };
    act(() => publishLookupFileState("another-request", described));
    expect(screen.queryByRole("combobox", { name: "Key 1" })).not.toBeInTheDocument();
    act(() => publishLookupFileState(request.requestId, described));
    expect(screen.getByRole("combobox", { name: "Key 1" })).toHaveValue("c:2");
    expect(screen.getByRole("combobox", { name: "Right key 1" })).toHaveValue("code");
    expect(screen.getByRole("combobox", { name: "Right column 1" })).toHaveValue("label");
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("region_label");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenLastCalledWith(initialStep, "saved-join");
  });

  it("rereads a saved lookup step's file and restores its rows only from the matching reply", () => {
    const post = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined);
    const file = { path: "/data/cities.parquet", format: "parquet" } as const;
    const initialStep: TransformStep = {
      id: "lookup-city",
      kind: "lookupColumns",
      params: {
        file,
        keys: [{ column: { id: "c:0", name: "city" }, lookupColumn: "code" }],
        columns: [{ lookupColumn: "region", newColumn: "area" }]
      }
    };
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialStep={initialStep}
        editInputSchema={metadata.schema}
        onClose={() => undefined}
        onPreview={vi.fn()}
      />
    );
    const request = post.mock.lastCall?.[0] as { requestId: string };
    expect(request).toEqual({ kind: "lookupFile", requestId: expect.any(String), file });
    expect(screen.getByText("Reading the lookup file's columns…")).toBeInTheDocument();
    const described: LookupFileState = {
      status: "described",
      file,
      columns: [
        { name: "code", rawType: "large_string", type: "string" },
        { name: "region", rawType: "large_string", type: "string" }
      ],
      rowCount: 1
    };
    act(() => publishLookupFileState("another-request", described));
    expect(screen.queryByRole("combobox", { name: "Key 1" })).not.toBeInTheDocument();

    act(() => publishLookupFileState(request.requestId, described));
    expect(screen.getByText("1 row in /data/cities.parquet")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Lookup key 1" })).toHaveValue("code");
    expect(screen.getByRole("combobox", { name: "Lookup column 1" })).toHaveValue("region");
    expect(screen.getByRole("textbox", { name: "New column 1" })).toHaveValue("area");
  });

  it("builds and restores a multi-branch expression with cross-column predicates", async () => {
    const onPreview = vi.fn();
    const props = {
      metadata,
      filterModel: metadata.filterModel,
      initialKind: "expression" as const,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "New column name" }), { target: { value: "score" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression structure" }), {
      target: { value: "case" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 1 condition operator" }), {
      target: { value: "contains" }
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch 1 condition comparison value" }), {
      target: { value: "M" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 1 condition column" }), {
      target: { value: "c:0" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 1 condition operator" }), {
      target: { value: "contains" }
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch 1 condition comparison value" }), {
      target: { value: "Mil" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Add branch" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 2 condition operator" }), {
      target: { value: "isNull" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 2 result type" }), {
      target: { value: "literal" }
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch 2 result number" }), {
      target: { value: "12.5" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    const sales = { id: "c:1", name: "sales" };
    const city = { id: "c:0", name: "city" };
    const expected = {
      newColumn: "score",
      resultType: "float",
      expression: {
        kind: "case",
        branches: [
          {
            when: {
              kind: "condition",
              column: city,
              columnType: "string",
              predicate: { kind: "predicate", operator: "contains", value: "Mil" }
            },
            then: { kind: "column", column: sales, columnType: "float" }
          },
          {
            when: {
              kind: "condition",
              column: city,
              columnType: "string",
              predicate: { kind: "predicate", operator: "isNull" }
            },
            then: { kind: "literal", value: 12.5 }
          }
        ],
        otherwise: { kind: "column", column: sales, columnType: "float" }
      }
    };
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      { id: expect.any(String), kind: "expression", params: expected },
      undefined
    );
    const saved = onPreview.mock.calls[0]?.[0] as TransformStep;
    view.unmount();
    onPreview.mockClear();
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={metadata.filterModel}
        initialStep={saved}
        editInputSchema={metadata.schema}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByRole("combobox", { name: "Branch 2 condition operator" })).toHaveValue("isNull");
    expect(screen.getByRole("textbox", { name: "Branch 2 result number" })).toHaveValue("12.5");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(saved, saved.id);
  });

  it("builds ordered window function steps with compatible references and round-trips saved parameters", () => {
    const onPreview = vi.fn();
    const columns = [
      metadata.schema[0]!,
      metadata.schema[1]!,
      {
        id: "c:2",
        name: "when",
        position: 2,
        rawType: "Datetime",
        type: "datetime" as const,
        nullable: false
      },
      {
        id: "c:3",
        name: "items",
        position: 3,
        rawType: "List(String)",
        type: "list" as const,
        nullable: true
      }
    ];
    const props = {
      metadata: { ...metadata, schema: columns, shape: { rows: 2, columns: columns.length } },
      filterModel: metadata.filterModel,
      onClose: () => undefined,
      onPreview
    };
    const view = render(<OperationBuilder {...props} initialKind="windowFunction" />);

    expect(screen.getByRole("combobox", { name: "Window function" })).toHaveValue("row_number");
    expect(screen.queryByRole("combobox", { name: "Value column" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Row offset")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Rolling window rows")).not.toBeInTheDocument();
    const partitions = screen.getByRole("group", { name: "Partition by (optional)" });
    expect(within(partitions).getByRole("checkbox", { name: "city" })).toBeInTheDocument();
    expect(within(partitions).getByRole("checkbox", { name: "sales" })).toBeInTheDocument();
    expect(within(partitions).getByRole("checkbox", { name: "when" })).toBeInTheDocument();
    expect(within(partitions).queryByRole("checkbox", { name: "items" })).not.toBeInTheDocument();
    fireEvent.click(within(partitions).getByRole("checkbox", { name: "city" }));

    fireEvent.change(screen.getByRole("combobox", { name: "Window function" }), { target: { value: "lag" } });
    expect(screen.getByLabelText("Row offset")).toHaveValue(1);
    const lagValues = screen.getByRole("combobox", { name: "Value column" }) as HTMLSelectElement;
    expect(Array.from(lagValues.options, (option) => option.value)).toEqual(["c:0", "c:1", "c:2"]);
    fireEvent.change(lagValues, { target: { value: "c:0" } });

    fireEvent.change(screen.getByRole("combobox", { name: "Window function" }), {
      target: { value: "rolling_mean" }
    });
    expect(screen.queryByLabelText("Row offset")).not.toBeInTheDocument();
    const rollingValues = screen.getByRole("combobox", { name: "Value column" }) as HTMLSelectElement;
    expect(Array.from(rollingValues.options, (option) => option.value)).toEqual(["c:1"]);
    expect(rollingValues).toHaveValue("c:1");
    fireEvent.change(screen.getByLabelText("Rolling window rows"), { target: { value: "2" } });

    fireEvent.click(screen.getByRole("button", { name: "Add order column" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Order column 1" }), { target: { value: "c:2" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Direction 1" }), { target: { value: "desc" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Missing 1" }), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Add order column" }));
    expect(screen.getByRole("combobox", { name: "Order column 2" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove order column 2" }));
    expect(screen.queryByRole("combobox", { name: "Order column 2" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "New column" }), { target: { value: "rolling_sales" } });

    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    const expected = {
      function: "rolling_mean",
      partitionBy: [{ id: "c:0", name: "city" }],
      orderBy: [{ column: { id: "c:2", name: "when" }, direction: "desc", nulls: "first" }],
      column: { id: "c:1", name: "sales" },
      window: 2,
      newColumn: "rolling_sales"
    };
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      { id: expect.any(String), kind: "windowFunction", params: expected },
      undefined
    );
    const saved = onPreview.mock.calls[0]?.[0] as TransformStep;
    view.unmount();
    onPreview.mockClear();
    render(<OperationBuilder {...props} initialStep={saved} editInputSchema={columns} />);
    expect(screen.getByRole("combobox", { name: "Window function" })).toHaveValue("rolling_mean");
    expect(screen.getByRole("combobox", { name: "Order column 1" })).toHaveValue("c:2");
    expect(screen.getByRole("combobox", { name: "Direction 1" })).toHaveValue("desc");
    expect(screen.getByRole("combobox", { name: "Missing 1" })).toHaveValue("first");
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(saved, saved.id);
  });
});
