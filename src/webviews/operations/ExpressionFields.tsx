import { useRef, useState } from "react";
import { expressionParamsError, expressionPredicateOperators } from "../../shared/expressionAst";
import { createPredicate, operatorRequiresValue } from "../../shared/filterModel";
import type { PredicateOperator } from "../../shared/filterModel";
import { formulaOperatorSymbols } from "../../shared/formulaTerms";
import type {
  ColumnSchema,
  ColumnType,
  ExpressionNode,
  ExpressionParams,
  PredicateFilter
} from "../../shared/protocol";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS, MAX_VIEW_VALUE_TEXT_UTF16_CODE_UNITS } from "../../shared/viewValueLimits";
import { predicateLabels } from "../filters/filterPresentation";
import { Fieldset, moveItem, RowActions } from "./operationFormControls";

type ValueType = "number" | "string" | "boolean";
type ResultType = ExpressionParams["resultType"];
type LiteralNode = Extract<ExpressionNode, { kind: "literal" }>;
type BinaryNode = Extract<ExpressionNode, { kind: "binary" }>;
type CallNode = Extract<ExpressionNode, { kind: "call" }>;
type ConditionNode = Extract<ExpressionNode, { kind: "condition" }>;
type LogicNode = Extract<ExpressionNode, { kind: "logic" }>;
type CaseNode = Extract<ExpressionNode, { kind: "case" }>;
type CallFunction = CallNode["function"];
type LogicOperator = LogicNode["operator"];

const VALUE_COLUMN_TYPES: Readonly<Record<ValueType, readonly ColumnType[]>> = {
  number: ["integer", "float", "decimal"],
  string: ["string"],
  boolean: ["boolean"]
};

const RESULT_VALUE_TYPES: Readonly<Record<ResultType, ValueType>> = {
  float: "number",
  string: "string",
  boolean: "boolean"
};

const LITERAL_DEFAULTS: Readonly<Record<ValueType, string | number | boolean>> = {
  number: 0,
  string: "",
  boolean: false
};

const KIND_LABELS: Readonly<Record<ExpressionNode["kind"], string>> = {
  column: "Column",
  literal: "Value",
  binary: "Arithmetic",
  call: "Function",
  condition: "Condition",
  logic: "Boolean logic",
  case: "CASE WHEN"
};

const KINDS_BY_VALUE_TYPE: Readonly<Record<ValueType, readonly ExpressionNode["kind"][]>> = {
  number: ["column", "literal", "binary", "call", "case"],
  string: ["column", "literal", "call", "case"],
  boolean: ["column", "literal", "condition", "logic", "call", "case"]
};

const CALL_FUNCTIONS_BY_VALUE_TYPE: Readonly<Record<ValueType, readonly [CallFunction, string][]>> = {
  number: [
    ["abs", "Absolute value"],
    ["round", "Round"],
    ["clip", "Clip to range"],
    ["log", "Natural logarithm"],
    ["sqrt", "Square root"],
    ["length", "Text length"],
    ["coalesce", "First present value"]
  ],
  string: [
    ["lower", "Lowercase"],
    ["upper", "Uppercase"],
    ["trim", "Trim whitespace"],
    ["concat", "Concatenate"],
    ["coalesce", "First present value"]
  ],
  boolean: [["coalesce", "First present value"]]
};

const ARGUMENT_VALUE_TYPES: Readonly<Record<CallFunction, ValueType | "caller">> = {
  abs: "number",
  round: "number",
  clip: "number",
  log: "number",
  sqrt: "number",
  length: "string",
  coalesce: "caller",
  lower: "string",
  upper: "string",
  trim: "string",
  concat: "string"
};

function columnLabel(column: ColumnSchema): string {
  return `${column.name} (${column.type})`;
}

function compatibleValueColumns(columns: readonly ColumnSchema[], expected: ValueType): ColumnSchema[] {
  return columns.filter((column) => VALUE_COLUMN_TYPES[expected].includes(column.type));
}

function literalNode(expected: ValueType): LiteralNode {
  return { kind: "literal", value: LITERAL_DEFAULTS[expected] };
}

function valueNode(expected: ValueType, columns: readonly ColumnSchema[]): ExpressionNode {
  const column = compatibleValueColumns(columns, expected)[0];
  if (column) return { kind: "column", column: { id: column.id, name: column.name }, columnType: column.type };
  return literalNode(expected);
}

function conditionNode(columns: readonly ColumnSchema[]): ExpressionNode {
  const column = columns[0];
  if (!column) return { kind: "literal", value: true };
  const operators = expressionPredicateOperators(column.type);
  const operator = operators.includes("isNotNull") ? "isNotNull" : operators[0];
  if (!operator) return { kind: "literal", value: true };
  return {
    kind: "condition",
    column: { id: column.id, name: column.name },
    columnType: column.type,
    predicate: createPredicate(operator, "", "", column.type)
  };
}

function caseNode(expected: ValueType, columns: readonly ColumnSchema[]): CaseNode {
  return {
    kind: "case",
    branches: [{ when: conditionNode(columns), then: valueNode(expected, columns) }],
    otherwise: valueNode(expected, columns)
  };
}

function defaultNodeForKind(
  kind: ExpressionNode["kind"],
  expected: ValueType,
  columns: readonly ColumnSchema[]
): ExpressionNode {
  if (kind === "column") return valueNode(expected, columns);
  if (kind === "literal") return literalNode(expected);
  if (kind === "condition") return conditionNode(columns);
  if (kind === "binary") {
    return { kind: "binary", operator: "add", left: valueNode("number", columns), right: valueNode("number", columns) };
  }
  if (kind === "logic") {
    return {
      kind: "logic",
      operator: "and",
      operands: [conditionNode(columns), conditionNode(columns)]
    };
  }
  if (kind === "case") return caseNode(expected, columns);
  return callNode("coalesce", expected, columns);
}

function callNode(functionName: CallFunction, expected: ValueType, columns: readonly ColumnSchema[]): CallNode {
  const argumentType = ARGUMENT_VALUE_TYPES[functionName] === "caller" ? expected : ARGUMENT_VALUE_TYPES[functionName];
  if (functionName === "round") {
    return {
      kind: "call",
      function: functionName,
      arguments: [valueNode("number", columns), { kind: "literal", value: 0 }]
    };
  }
  if (functionName === "clip") {
    return {
      kind: "call",
      function: functionName,
      arguments: [valueNode("number", columns), { kind: "literal", value: 0 }, { kind: "literal", value: 1 }]
    };
  }
  if (functionName === "coalesce" || functionName === "concat") {
    return {
      kind: "call",
      function: functionName,
      arguments: [valueNode(argumentType, columns), valueNode(argumentType, columns)]
    };
  }
  return { kind: "call", function: functionName, arguments: [valueNode(argumentType, columns)] };
}

function parseFiniteNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "+" || trimmed === ".") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || Object.is(parsed, -0)) return undefined;
  if (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) return undefined;
  return parsed;
}

export function ExpressionFields({ columns, initial }: { columns: ColumnSchema[]; initial?: ExpressionParams }) {
  const initialResultType = initial?.resultType ?? "float";
  const [resultType, setResultType] = useState<ResultType>(initialResultType);
  const [mode, setMode] = useState<"expression" | "case">(initial?.expression.kind === "case" ? "case" : "expression");
  const [root, setRoot] = useState<ExpressionNode>(() => {
    if (initial) return initial.expression;
    return valueNode(RESULT_VALUE_TYPES[initialResultType], columns);
  });
  const expected = RESULT_VALUE_TYPES[resultType];
  const validationError = expressionParamsError({ newColumn: "preview", resultType, expression: root });
  return (
    <>
      <Fieldset legend="Expression output">
        <label className="formField">
          <span>New column name</span>
          <input
            aria-label="New column name"
            name="newColumn"
            type="text"
            defaultValue={initial?.newColumn ?? "expression_result"}
            maxLength={1024}
            required
          />
        </label>
        <label className="formField">
          <span>Result type</span>
          <select
            aria-label="Result type"
            name="resultType"
            value={resultType}
            onChange={(event) => {
              const next = event.target.value;
              if (next !== "float" && next !== "string" && next !== "boolean") return;
              setResultType(next);
              const nextExpected = RESULT_VALUE_TYPES[next];
              setRoot(mode === "case" ? caseNode(nextExpected, columns) : valueNode(nextExpected, columns));
            }}
          >
            <option value="float">Number</option>
            <option value="string">Text</option>
            <option value="boolean">Boolean</option>
          </select>
        </label>
        <label className="formField">
          <span>Expression structure</span>
          <select
            aria-label="Expression structure"
            value={mode}
            onChange={(event) => {
              const next = event.target.value;
              if (next !== "expression" && next !== "case") return;
              setMode(next);
              setRoot(next === "case" ? caseNode(expected, columns) : valueNode(expected, columns));
            }}
          >
            <option value="expression">Expression</option>
            <option value="case">CASE WHEN branches</option>
          </select>
        </label>
        <p>
          Build typed calculations with columns, arithmetic, functions, and multi-branch CASE WHEN conditions. Every
          branch can compare different columns.
        </p>
        <input type="hidden" name="expression" value={JSON.stringify(root)} />
      </Fieldset>
      <Fieldset legend={mode === "case" ? "CASE WHEN branches" : "Expression"}>
        {mode === "case" ? (
          <CaseEditor
            key={`case-${resultType}`}
            node={root.kind === "case" ? root : caseNode(expected, columns)}
            expected={expected}
            columns={columns}
            onChange={setRoot}
            label="CASE WHEN"
          />
        ) : (
          <NodeEditor
            key={`expression-${resultType}`}
            node={root}
            expected={expected}
            columns={columns}
            onChange={setRoot}
            label="Expression"
            allowNull={false}
          />
        )}
        {validationError && (
          <p role="alert" className="operationCompatibilityNote">
            {validationError}
          </p>
        )}
      </Fieldset>
    </>
  );
}

interface NodeEditorProps {
  node: ExpressionNode;
  expected: ValueType;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
  allowNull?: boolean;
}

function NodeEditor({ node, expected, columns, onChange, label, allowNull = true }: NodeEditorProps) {
  const kinds = KINDS_BY_VALUE_TYPE[expected];
  return (
    <fieldset className="expressionNode" tabIndex={-1}>
      <legend>{label}</legend>
      <label className="formField">
        <span>Part type</span>
        <select
          aria-label={`${label} type`}
          value={node.kind}
          onChange={(event) => {
            const kind = event.target.value as ExpressionNode["kind"];
            if (kind === node.kind) return;
            onChange(defaultNodeForKind(kind, expected, columns));
          }}
        >
          {kinds.map((kind) => (
            <option key={kind} value={kind}>
              {KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>
      {node.kind === "column" && (
        <ColumnNodeEditor node={node} expected={expected} columns={columns} onChange={onChange} label={label} />
      )}
      {node.kind === "literal" && (
        <LiteralNodeEditor node={node} expected={expected} onChange={onChange} label={label} allowNull={allowNull} />
      )}
      {node.kind === "binary" && <BinaryNodeEditor node={node} columns={columns} onChange={onChange} label={label} />}
      {node.kind === "call" && (
        <CallNodeEditor node={node} expected={expected} columns={columns} onChange={onChange} label={label} />
      )}
      {node.kind === "condition" && (
        <ConditionNodeEditor node={node} columns={columns} onChange={onChange} label={label} />
      )}
      {node.kind === "logic" && <LogicNodeEditor node={node} columns={columns} onChange={onChange} label={label} />}
      {node.kind === "case" && (
        <CaseEditor node={node} expected={expected} columns={columns} onChange={onChange} label={label} />
      )}
    </fieldset>
  );
}

function ColumnNodeEditor({
  node,
  expected,
  columns,
  onChange,
  label
}: {
  node: Extract<ExpressionNode, { kind: "column" }>;
  expected: ValueType;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const options = compatibleValueColumns(columns, expected);
  const selected = options.find((column) => column.id === node.column.id && column.name === node.column.name);
  return (
    <label className="formField">
      <span>Column</span>
      <select
        aria-label={`${label} column`}
        value={selected ? selected.id : ""}
        onChange={(event) => {
          const column = options.find((candidate) => candidate.id === event.target.value);
          if (column) {
            onChange({ kind: "column", column: { id: column.id, name: column.name }, columnType: column.type });
          }
        }}
      >
        {!selected && <option value="">Choose a column</option>}
        {options.map((column) => (
          <option key={column.id} value={column.id}>
            {columnLabel(column)}
          </option>
        ))}
      </select>
      {options.length === 0 && (
        <small className="operationCompatibilityNote">
          No compatible columns are available. Cast a column first or use a value.
        </small>
      )}
    </label>
  );
}

function LiteralNodeEditor({
  node,
  expected,
  onChange,
  label,
  allowNull
}: {
  node: LiteralNode;
  expected: ValueType;
  onChange(node: ExpressionNode): void;
  label: string;
  allowNull: boolean;
}) {
  const [text, setText] = useState(() =>
    node.value === null ? String(LITERAL_DEFAULTS[expected]) : String(node.value)
  );
  const isNull = node.value === null;
  return (
    <div className="expressionLiteral">
      {allowNull && (
        <label className="formField">
          <span>Missing value</span>
          <select
            aria-label={`${label} missing value`}
            value={isNull ? "null" : "value"}
            onChange={(event) => {
              if (event.target.value === "null") {
                onChange({ kind: "literal", value: null });
                return;
              }
              onChange({ kind: "literal", value: LITERAL_DEFAULTS[expected] });
            }}
          >
            <option value="value">Value</option>
            <option value="null">Null</option>
          </select>
        </label>
      )}
      {!isNull && expected === "number" && (
        <label className="formField">
          <span>Number</span>
          <input
            aria-label={`${label} number`}
            type="text"
            inputMode="decimal"
            value={text}
            onChange={(event) => {
              const raw = event.target.value;
              setText(raw);
              const parsed = parseFiniteNumber(raw);
              if (parsed !== undefined) onChange({ kind: "literal", value: parsed });
            }}
          />
        </label>
      )}
      {!isNull && expected === "string" && (
        <label className="formField">
          <span>Text</span>
          <input
            aria-label={`${label} text`}
            type="text"
            value={text}
            maxLength={MAX_VIEW_VALUE_TEXT_UTF16_CODE_UNITS}
            onChange={(event) => {
              const raw = event.target.value;
              if (Array.from(raw).length > MAX_VIEW_VALUE_TEXT_CHARACTERS) return;
              setText(raw);
              onChange({ kind: "literal", value: raw });
            }}
          />
        </label>
      )}
      {!isNull && expected === "boolean" && (
        <label className="formField">
          <span>Boolean value</span>
          <select
            aria-label={`${label} Boolean value`}
            value={node.value === true ? "true" : "false"}
            onChange={(event) => onChange({ kind: "literal", value: event.target.value === "true" })}
          >
            <option value="true">True</option>
            <option value="false">False</option>
          </select>
        </label>
      )}
    </div>
  );
}

function BinaryNodeEditor({
  node,
  columns,
  onChange,
  label
}: {
  node: BinaryNode;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  return (
    <>
      <label className="formField">
        <span>Operator</span>
        <select
          aria-label={`${label} arithmetic operator`}
          value={node.operator}
          onChange={(event) => {
            const operator = event.target.value as BinaryNode["operator"];
            onChange({ ...node, operator });
          }}
        >
          {Object.entries(formulaOperatorSymbols).map(([operator, symbol]) => (
            <option key={operator} value={operator}>
              {symbol}
            </option>
          ))}
        </select>
      </label>
      <div className="expressionArguments">
        <NodeEditor
          node={node.left}
          expected="number"
          columns={columns}
          onChange={(left) => onChange({ ...node, left })}
          label={`${label} left operand`}
        />
        <NodeEditor
          node={node.right}
          expected="number"
          columns={columns}
          onChange={(right) => onChange({ ...node, right })}
          label={`${label} right operand`}
        />
      </div>
    </>
  );
}

function CallNodeEditor({
  node,
  expected,
  columns,
  onChange,
  label
}: {
  node: CallNode;
  expected: ValueType;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const functions = CALL_FUNCTIONS_BY_VALUE_TYPE[expected];
  const functionName = functions.some(([name]) => name === node.function) ? node.function : functions[0]![0];
  const argumentsList = node.arguments;
  const argumentType = ARGUMENT_VALUE_TYPES[functionName] === "caller" ? expected : ARGUMENT_VALUE_TYPES[functionName];
  return (
    <>
      <label className="formField">
        <span>Function</span>
        <select
          aria-label={`${label} function`}
          value={functionName}
          onChange={(event) => {
            const next = event.target.value as CallFunction;
            if (next !== functionName) onChange(callNode(next, expected, columns));
          }}
        >
          {functions.map(([name, title]) => (
            <option key={name} value={name}>
              {title}
            </option>
          ))}
        </select>
      </label>
      {functionName === "round" ? (
        <RoundArguments node={node} columns={columns} onChange={onChange} label={label} />
      ) : functionName === "clip" ? (
        <ClipArguments node={node} columns={columns} onChange={onChange} label={label} />
      ) : functionName === "coalesce" || functionName === "concat" ? (
        <NodeListEditor
          key={`${label}-${functionName}`}
          nodes={argumentsList}
          expected={argumentType}
          columns={columns}
          onChange={(next) => onChange({ ...node, arguments: next } as CallNode)}
          label={`${label} argument`}
          min={2}
          max={8}
          createNode={() => valueNode(argumentType, columns)}
        />
      ) : (
        <NodeEditor
          key={`${label}-${functionName}`}
          node={argumentsList[0] ?? valueNode(argumentType, columns)}
          expected={argumentType}
          columns={columns}
          onChange={(argument) => onChange({ ...node, arguments: [argument] } as CallNode)}
          label={`${label} argument`}
        />
      )}
    </>
  );
}

function RoundArguments({
  node,
  columns,
  onChange,
  label
}: {
  node: CallNode;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const value = node.arguments[0] ?? valueNode("number", columns);
  const digits =
    node.arguments[1]?.kind === "literal" && typeof node.arguments[1].value === "number" ? node.arguments[1].value : 0;
  return (
    <>
      <NodeEditor
        node={value}
        expected="number"
        columns={columns}
        onChange={(nextValue) =>
          onChange({ kind: "call", function: "round", arguments: [nextValue, { kind: "literal", value: digits }] })
        }
        label={`${label} value`}
      />
      <IntegerLiteralInput
        label={`${label} decimal places`}
        value={digits}
        min={0}
        max={12}
        onChange={(nextDigits) =>
          onChange({ kind: "call", function: "round", arguments: [value, { kind: "literal", value: nextDigits }] })
        }
      />
    </>
  );
}

function ClipArguments({
  node,
  columns,
  onChange,
  label
}: {
  node: CallNode;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const value = node.arguments[0] ?? valueNode("number", columns);
  const minimum =
    node.arguments[1]?.kind === "literal" && typeof node.arguments[1].value === "number" ? node.arguments[1].value : 0;
  const maximum =
    node.arguments[2]?.kind === "literal" && typeof node.arguments[2].value === "number" ? node.arguments[2].value : 1;
  const [minimumText, setMinimumText] = useState(String(minimum));
  const [maximumText, setMaximumText] = useState(String(maximum));
  const [invalid, setInvalid] = useState(false);
  const update = (nextMinimumText: string, nextMaximumText: string) => {
    const nextMinimum = parseFiniteNumber(nextMinimumText);
    const nextMaximum = parseFiniteNumber(nextMaximumText);
    const valid = nextMinimum !== undefined && nextMaximum !== undefined && nextMinimum <= nextMaximum;
    setInvalid(!valid);
    if (!valid || nextMinimum === undefined || nextMaximum === undefined) return;
    onChange({
      kind: "call",
      function: "clip",
      arguments: [value, { kind: "literal", value: nextMinimum }, { kind: "literal", value: nextMaximum }]
    });
  };
  return (
    <>
      <NodeEditor
        node={value}
        expected="number"
        columns={columns}
        onChange={(nextValue) =>
          onChange({
            kind: "call",
            function: "clip",
            arguments: [nextValue, { kind: "literal", value: minimum }, { kind: "literal", value: maximum }]
          })
        }
        label={`${label} value`}
      />
      <label className="formField">
        <span>Minimum</span>
        <input
          aria-label={`${label} minimum`}
          type="text"
          inputMode="decimal"
          value={minimumText}
          onChange={(event) => {
            setMinimumText(event.target.value);
            update(event.target.value, maximumText);
          }}
        />
      </label>
      <label className="formField">
        <span>Maximum</span>
        <input
          aria-label={`${label} maximum`}
          type="text"
          inputMode="decimal"
          value={maximumText}
          onChange={(event) => {
            setMaximumText(event.target.value);
            update(minimumText, event.target.value);
          }}
        />
      </label>
      {invalid && (
        <p role="status" className="operationCompatibilityNote">
          Enter finite numbers with the minimum at most the maximum.
        </p>
      )}
    </>
  );
}

function IntegerLiteralInput({
  label,
  value,
  min,
  max,
  onChange
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange(value: number): void;
}) {
  const [text, setText] = useState(String(value));
  return (
    <label className="formField">
      <span>{label}</span>
      <input
        aria-label={label}
        type="text"
        inputMode="numeric"
        value={text}
        onChange={(event) => {
          const raw = event.target.value;
          setText(raw);
          const parsed = Number(raw);
          if (raw.trim() === "" || !Number.isInteger(parsed) || parsed < min || parsed > max) return;
          onChange(parsed);
        }}
      />
    </label>
  );
}

function NodeListEditor({
  nodes,
  expected,
  columns,
  onChange,
  label,
  min,
  max,
  createNode
}: {
  nodes: readonly ExpressionNode[];
  expected: ValueType;
  columns: readonly ColumnSchema[];
  onChange(nodes: ExpressionNode[]): void;
  label: string;
  min: number;
  max: number;
  createNode(): ExpressionNode;
}) {
  const [ids, setIds] = useState(() => nodes.map((_, index) => `${label}-${index}`));
  const nextId = useRef(nodes.length);
  const replaceNode = (index: number, next: ExpressionNode) => {
    const nextNodes = [...nodes];
    nextNodes[index] = next;
    onChange(nextNodes);
  };
  return (
    <fieldset className="expressionNodeList" tabIndex={-1}>
      <legend>{label}s</legend>
      {nodes.map((item, index) => (
        <div className="expressionArgument" key={ids[index] ?? index}>
          <NodeEditor
            node={item}
            expected={expected}
            columns={columns}
            onChange={(next) => replaceNode(index, next)}
            label={`${label} ${index + 1}`}
          />
          <RowActions
            label={`${label} ${index + 1}`}
            canRemove={nodes.length > min}
            canMoveUp={index > 0}
            canMoveDown={index < nodes.length - 1}
            onRemove={() => {
              onChange(nodes.filter((_, candidate) => candidate !== index));
              setIds((current) => current.filter((_, candidate) => candidate !== index));
            }}
            onMoveUp={() => {
              onChange(moveItem(nodes, index, index - 1));
              setIds((current) => moveItem(current, index, index - 1));
            }}
            onMoveDown={() => {
              onChange(moveItem(nodes, index, index + 1));
              setIds((current) => moveItem(current, index, index + 1));
            }}
          />
        </div>
      ))}
      <button
        type="button"
        className="secondaryButton"
        disabled={nodes.length >= max}
        onClick={() => {
          const id = `${label}-${nextId.current++}`;
          setIds((current) => [...current, id]);
          onChange([...nodes, createNode()]);
        }}
      >
        Add {label}
      </button>
    </fieldset>
  );
}

function LogicNodeEditor({
  node,
  columns,
  onChange,
  label
}: {
  node: LogicNode;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const operands = node.operands;
  if (node.operator === "not") {
    return (
      <>
        <label className="formField">
          <span>Operator</span>
          <select
            aria-label={`${label} boolean operator`}
            value={node.operator}
            onChange={(event) => {
              const operator = event.target.value as LogicOperator;
              if (operator === "not") return;
              onChange({
                ...node,
                operator,
                operands: [...operands, conditionNode(columns)] as LogicNode["operands"]
              });
            }}
          >
            <option value="not">Not</option>
            <option value="and">And</option>
            <option value="or">Or</option>
          </select>
        </label>
        <NodeEditor
          node={operands[0] ?? conditionNode(columns)}
          expected="boolean"
          columns={columns}
          onChange={(operand) => onChange({ ...node, operands: [operand] as LogicNode["operands"] })}
          label={`${label} operand`}
        />
      </>
    );
  }
  return (
    <>
      <label className="formField">
        <span>Operator</span>
        <select
          aria-label={`${label} boolean operator`}
          value={node.operator}
          onChange={(event) => {
            const operator = event.target.value as LogicOperator;
            if (operator === node.operator) return;
            if (operator === "not") {
              onChange({
                kind: "logic",
                operator: "not",
                operands: [operands[0] ?? conditionNode(columns)]
              });
              return;
            }
            onChange({ ...node, operator });
          }}
        >
          <option value="and">And</option>
          <option value="or">Or</option>
          <option value="not">Not</option>
        </select>
      </label>
      <NodeListEditor
        key={`${label}-${node.operator}`}
        nodes={operands}
        expected="boolean"
        columns={columns}
        onChange={(next) => onChange({ ...node, operands: next as LogicNode["operands"] })}
        label={`${label} operand`}
        min={2}
        max={8}
        createNode={() => conditionNode(columns)}
      />
    </>
  );
}

function ConditionNodeEditor({
  node,
  columns,
  onChange,
  label
}: {
  node: ConditionNode;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const column = columns.find(
    (candidate) =>
      candidate.id === node.column.id && candidate.name === node.column.name && candidate.type === node.columnType
  );
  const operators = column ? expressionPredicateOperators(column.type) : [];
  const operator = node.predicate.operator;
  const takesValue = operatorRequiresValue(operator);
  const between = operator === "between";
  const value = node.predicate.value;
  const secondValue = node.predicate.secondValue;
  const updatePredicate = (nextOperator: PredicateOperator, nextValue = value, nextSecond = secondValue) => {
    if (!column) return;
    const next = createPredicate(
      nextOperator,
      nextValue === undefined || nextValue === null ? "" : String(nextValue),
      nextSecond === undefined || nextSecond === null ? "" : String(nextSecond),
      column.type
    );
    onChange({ ...node, predicate: next as PredicateFilter });
  };
  return (
    <>
      <label className="formField">
        <span>Condition column</span>
        <select
          aria-label={`${label} column`}
          value={column ? column.id : ""}
          onChange={(event) => {
            const nextColumn = columns.find((candidate) => candidate.id === event.target.value);
            if (!nextColumn) return;
            const nextOperators = expressionPredicateOperators(nextColumn.type);
            const nextOperator = nextOperators.includes("equals")
              ? "equals"
              : nextOperators.includes("isNull")
                ? "isNull"
                : nextOperators[0];
            if (!nextOperator) return;
            onChange({
              kind: "condition",
              column: { id: nextColumn.id, name: nextColumn.name },
              columnType: nextColumn.type,
              predicate: createPredicate(nextOperator, "", "", nextColumn.type)
            });
          }}
        >
          {!column && <option value="">Choose a column</option>}
          {columns.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {columnLabel(candidate)}
            </option>
          ))}
        </select>
      </label>
      {column && (
        <>
          <label className="formField">
            <span>Operator</span>
            <select
              aria-label={`${label} operator`}
              value={operators.includes(operator) ? operator : ""}
              onChange={(event) => {
                const nextOperator = operators.find((candidate) => candidate === event.target.value);
                if (nextOperator) updatePredicate(nextOperator);
              }}
            >
              {!operators.includes(operator) && <option value="">Choose an operator</option>}
              {operators.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {predicateLabels[candidate]}
                </option>
              ))}
            </select>
          </label>
          <div hidden={!takesValue}>
            {column.type === "boolean" ? (
              <label className="formField">
                <span>Comparison value</span>
                <select
                  aria-label={`${label} comparison value`}
                  value={value === true ? "true" : "false"}
                  onChange={(event) => updatePredicate(operator, event.target.value, secondValue)}
                >
                  <option value="true">True</option>
                  <option value="false">False</option>
                </select>
              </label>
            ) : (
              <label className="formField">
                <span>Comparison value</span>
                <input
                  aria-label={`${label} comparison value`}
                  type="text"
                  maxLength={MAX_VIEW_VALUE_TEXT_UTF16_CODE_UNITS}
                  value={value === undefined || value === null ? "" : String(value)}
                  onChange={(event) => updatePredicate(operator, event.target.value, secondValue)}
                />
              </label>
            )}
          </div>
          <div hidden={!between}>
            <label className="formField">
              <span>Upper comparison value</span>
              <input
                aria-label={`${label} upper comparison value`}
                type="text"
                maxLength={MAX_VIEW_VALUE_TEXT_UTF16_CODE_UNITS}
                value={secondValue === undefined || secondValue === null ? "" : String(secondValue)}
                onChange={(event) => updatePredicate(operator, value, event.target.value)}
              />
            </label>
          </div>
        </>
      )}
      {!column && (
        <p role="status" className="operationCompatibilityNote">
          Choose a column for this condition.
        </p>
      )}
    </>
  );
}

function CaseEditor({
  node,
  expected,
  columns,
  onChange,
  label
}: {
  node: CaseNode;
  expected: ValueType;
  columns: readonly ColumnSchema[];
  onChange(node: ExpressionNode): void;
  label: string;
}) {
  const [ids, setIds] = useState(() => node.branches.map((_, index) => `${label}-branch-${index}`));
  const nextId = useRef(node.branches.length);
  const updateBranch = (index: number, branch: CaseNode["branches"][number]) => {
    const branches = [...node.branches];
    branches[index] = branch;
    onChange({ ...node, branches: branches as CaseNode["branches"] });
  };
  return (
    <>
      <fieldset className="expressionBranches" tabIndex={-1}>
        <legend>Branches</legend>
        {node.branches.map((branch, index) => (
          <fieldset className="expressionBranch" key={ids[index] ?? index} tabIndex={-1}>
            <legend>Branch {index + 1}</legend>
            <NodeEditor
              node={branch.when}
              expected="boolean"
              columns={columns}
              onChange={(when) => updateBranch(index, { ...branch, when })}
              label={`Branch ${index + 1} condition`}
            />
            <NodeEditor
              node={branch.then}
              expected={expected}
              columns={columns}
              onChange={(then) => updateBranch(index, { ...branch, then })}
              label={`Branch ${index + 1} result`}
            />
            <RowActions
              label={`Branch ${index + 1}`}
              canRemove={node.branches.length > 1}
              canMoveUp={index > 0}
              canMoveDown={index < node.branches.length - 1}
              onRemove={() => {
                onChange({
                  ...node,
                  branches: node.branches.filter((_, candidate) => candidate !== index) as CaseNode["branches"]
                });
                setIds((current) => current.filter((_, candidate) => candidate !== index));
              }}
              onMoveUp={() => {
                onChange({ ...node, branches: moveItem(node.branches, index, index - 1) as CaseNode["branches"] });
                setIds((current) => moveItem(current, index, index - 1));
              }}
              onMoveDown={() => {
                onChange({ ...node, branches: moveItem(node.branches, index, index + 1) as CaseNode["branches"] });
                setIds((current) => moveItem(current, index, index + 1));
              }}
            />
          </fieldset>
        ))}
        <button
          type="button"
          className="secondaryButton"
          disabled={node.branches.length >= 16}
          onClick={() => {
            const id = `${label}-branch-${nextId.current++}`;
            setIds((current) => [...current, id]);
            onChange({
              ...node,
              branches: [
                ...node.branches,
                { when: conditionNode(columns), then: valueNode(expected, columns) }
              ] as CaseNode["branches"]
            });
          }}
        >
          Add branch
        </button>
      </fieldset>
      <NodeEditor
        node={node.otherwise}
        expected={expected}
        columns={columns}
        onChange={(otherwise) => onChange({ ...node, otherwise })}
        label="Otherwise result"
      />
    </>
  );
}
