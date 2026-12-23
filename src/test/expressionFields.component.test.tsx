import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ColumnSchema } from "../shared/protocol";
import { ExpressionFields } from "../webviews/operations/ExpressionFields";

const columns: ColumnSchema[] = [
  { id: "c:customer", name: "customer", position: 0, rawType: "String", type: "string", nullable: true },
  { id: "c:price", name: "price", position: 1, rawType: "Float64", type: "float", nullable: true },
  { id: "c:flag", name: "flag", position: 2, rawType: "Boolean", type: "boolean", nullable: true },
  { id: "c:day", name: "day", position: 3, rawType: "Date", type: "date", nullable: true }
];

function hiddenExpression(container: HTMLElement): unknown {
  const input = container.querySelector('input[name="expression"]') as HTMLInputElement | null;
  if (!input) throw new Error("missing hidden expression field");
  return JSON.parse(input.value);
}

describe("ExpressionFields", () => {
  it("adds, reorders, and removes CASE WHEN branches across different columns", () => {
    const { container } = render(<ExpressionFields columns={columns} />);
    expect(hiddenExpression(container)).toEqual({
      kind: "column",
      column: { id: "c:price", name: "price" },
      columnType: "float"
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression structure" }), {
      target: { value: "case" }
    });
    expect(hiddenExpression(container)).toMatchObject({
      kind: "case",
      branches: [
        {
          when: {
            kind: "condition",
            column: { id: "c:customer", name: "customer" },
            columnType: "string",
            predicate: { kind: "predicate", operator: "isNotNull" }
          },
          then: { kind: "column", column: { id: "c:price", name: "price" }, columnType: "float" }
        }
      ],
      otherwise: { kind: "column", column: { id: "c:price", name: "price" }, columnType: "float" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Add branch" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Branch 2 condition operator" }), {
      target: { value: "equals" }
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch 2 condition comparison value" }), {
      target: { value: "B" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Move Branch 2 up" }));
    expect(hiddenExpression(container)).toMatchObject({
      kind: "case",
      branches: [
        {
          when: {
            column: { id: "c:customer", name: "customer" },
            predicate: { kind: "predicate", operator: "equals", value: "B" }
          }
        },
        { when: { predicate: { kind: "predicate", operator: "isNotNull" } } }
      ]
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove Branch 2" }));
    const remaining = hiddenExpression(container) as { branches: unknown[] };
    expect(remaining.branches).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Remove Branch 1" })).toBeDisabled();
  });

  it("switches typed nodes between columns, literals, arithmetic, and calls", () => {
    const { container } = render(<ExpressionFields columns={columns} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Result type" }), { target: { value: "string" } });
    expect(hiddenExpression(container)).toEqual({
      kind: "column",
      column: { id: "c:customer", name: "customer" },
      columnType: "string"
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression type" }), { target: { value: "literal" } });
    expect(hiddenExpression(container)).toEqual({ kind: "literal", value: "" });
    fireEvent.change(screen.getByRole("textbox", { name: "Expression text" }), { target: { value: "  hi  " } });
    expect(hiddenExpression(container)).toEqual({ kind: "literal", value: "  hi  " });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression type" }), { target: { value: "call" } });
    expect(hiddenExpression(container)).toMatchObject({ kind: "call", function: "coalesce" });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression function" }), { target: { value: "trim" } });
    expect(hiddenExpression(container)).toEqual({
      kind: "call",
      function: "trim",
      arguments: [{ kind: "column", column: { id: "c:customer", name: "customer" }, columnType: "string" }]
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression type" }), { target: { value: "column" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Result type" }), { target: { value: "float" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression type" }), { target: { value: "binary" } });
    expect(hiddenExpression(container)).toEqual({
      kind: "binary",
      operator: "add",
      left: { kind: "column", column: { id: "c:price", name: "price" }, columnType: "float" },
      right: { kind: "column", column: { id: "c:price", name: "price" }, columnType: "float" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression arithmetic operator" }), {
      target: { value: "multiply" }
    });
    expect(hiddenExpression(container)).toMatchObject({ kind: "binary", operator: "multiply" });
    fireEvent.change(screen.getByRole("combobox", { name: "Result type" }), { target: { value: "boolean" } });
    expect(hiddenExpression(container)).toEqual({
      kind: "column",
      column: { id: "c:flag", name: "flag" },
      columnType: "boolean"
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression type" }), { target: { value: "condition" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression column" }), {
      target: { value: "c:day" }
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Expression operator" }), {
      target: { value: "between" }
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Expression comparison value" }), {
      target: { value: "2026-01-01" }
    });
    expect(screen.getByRole("textbox", { name: "Expression upper comparison value" })).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Expression upper comparison value" }), {
      target: { value: "2026-12-31" }
    });
    expect(hiddenExpression(container)).toEqual({
      kind: "condition",
      column: { id: "c:day", name: "day" },
      columnType: "date",
      predicate: {
        kind: "predicate",
        operator: "between",
        value: "2026-01-01",
        secondValue: "2026-12-31"
      }
    });
  });
});
