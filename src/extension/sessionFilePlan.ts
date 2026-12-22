import type { ColumnSchema, TransformStep } from "../shared/protocol";
import { translatePlanColumns } from "../shared/transformStepReferences";
import type { CancellationTokenLike, FilePlanColumnMappingChooser } from "./dataBridge";
import { RuntimeStateRestoreError } from "./sessionRuntimeStateRestorer";

/** The user declined to match the copied plan's columns. */
export class FilePlanMappingDeclined extends Error {}

export interface PlannedFileSteps {
  readonly sourceSchema: readonly ColumnSchema[];
  readonly steps: readonly TransformStep[];
  readonly chooseColumnMapping: FilePlanColumnMappingChooser;
  readonly matchRawType?: boolean;
}

function sameColumnType(left: ColumnSchema, right: ColumnSchema, matchRawType: boolean): boolean {
  return left.type === right.type && (!matchRawType || left.rawType === right.rawType);
}

function quotedColumnList(columns: readonly ColumnSchema[]): string {
  return columns.map((column) => `“${column.name}”`).join(", ");
}

/** Resolve recipe or copied-plan steps onto the target input schema, asking for unmatched columns. */
export async function initialFilePlanSteps(
  plan: PlannedFileSteps,
  schema: readonly ColumnSchema[],
  assertCurrent: () => void,
  cancellation: CancellationTokenLike | undefined
): Promise<TransformStep[]> {
  const matchRawType = plan.matchRawType !== false;
  if (
    schema.length === plan.sourceSchema.length &&
    schema.every((column, index) => {
      const original = plan.sourceSchema[index];
      return (
        column.id === original.id &&
        column.name === original.name &&
        column.position === original.position &&
        sameColumnType(column, original, matchRawType)
      );
    })
  )
    return structuredClone([...plan.steps]);

  const byName = new Map(schema.map((column) => [column.name, column]));
  if (byName.size !== schema.length || byName.has(""))
    throw new RuntimeStateRestoreError(
      "The selected file has duplicate or empty column names, so its columns cannot be matched to the plan."
    );
  if (schema.length !== plan.sourceSchema.length)
    throw new RuntimeStateRestoreError(
      `The selected file has ${schema.length} columns, but the plan's original input has ${plan.sourceSchema.length}.`
    );

  const targets = new Map<string, ColumnSchema>();
  for (const original of plan.sourceSchema) {
    const target = byName.get(original.name);
    if (target && sameColumnType(target, original, matchRawType)) targets.set(original.id, target);
  }
  const unmatched = plan.sourceSchema.filter((original) => !targets.has(original.id));
  if (unmatched.length > 0) {
    const matched = new Set([...targets.values()].map((column) => column.id));
    const candidates = schema.filter((column) => !matched.has(column.id));
    // Type equality partitions both sides, so equal per-type counts guarantee that any sequence of choices completes.
    const incompatible = unmatched.filter(
      (original) =>
        unmatched.filter((other) => sameColumnType(other, original, matchRawType)).length >
        candidates.filter((column) => sameColumnType(column, original, matchRawType)).length
    );
    if (incompatible.length > 0)
      throw new RuntimeStateRestoreError(
        `The selected file has no remaining column with the same type as ${quotedColumnList(incompatible)}.`
      );
    const chosen = await plan.chooseColumnMapping(
      { unmatched: structuredClone(unmatched), candidates: structuredClone(candidates) },
      cancellation
    );
    assertCurrent();
    if (!chosen) throw new FilePlanMappingDeclined();
    const used = new Set<string>();
    for (const original of unmatched) {
      const target = candidates.find((column) => column.id === chosen.get(original.id));
      if (!target || used.has(target.id) || !sameColumnType(target, original, matchRawType))
        throw new RuntimeStateRestoreError("The chosen columns do not match the plan's original input.");
      used.add(target.id);
      targets.set(original.id, target);
    }
    if (chosen.size !== unmatched.length)
      throw new RuntimeStateRestoreError("The chosen columns do not match the plan's original input.");
  }

  const translated = translatePlanColumns(plan.steps, plan.sourceSchema, targets);
  if (typeof translated === "string") throw new RuntimeStateRestoreError(translated);
  return translated;
}
