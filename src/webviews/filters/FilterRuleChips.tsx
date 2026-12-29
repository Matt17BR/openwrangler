import type { ColumnFilter } from "../../shared/filterModel";
import {
  activeFilterValueChoiceCount,
  filterValueLabel,
  predicateLabel,
  selectionValueKey
} from "./filterPresentation";

interface FilterRuleChipsProps {
  filter: ColumnFilter;
  columnLabel: string;
  disabled: boolean;
  valueGroupClassName: string;
  valueLogicClassName: string;
  chipClassName?: string;
  chipDataAttribute?: boolean;
  onRemoveSelectedValue(value: unknown, trigger: HTMLButtonElement): void;
  onRemoveValueFlag(flag: "includeNulls" | "includeNaN", trigger: HTMLButtonElement): void;
  onRemovePredicate(index: number, trigger: HTMLButtonElement): void;
}

export function FilterRuleChips({
  filter,
  columnLabel,
  disabled,
  valueGroupClassName,
  valueLogicClassName,
  chipClassName = "rulePill rulePillButton",
  chipDataAttribute = false,
  onRemoveSelectedValue,
  onRemoveValueFlag,
  onRemovePredicate
}: FilterRuleChipsProps) {
  const valueChoiceCount = activeFilterValueChoiceCount(filter);
  return (
    <>
      {valueChoiceCount > 0 && (
        <div className={valueGroupClassName} role="group" aria-label={`${columnLabel}: match any selected value`}>
          {valueChoiceCount > 1 && (
            <small className={valueLogicClassName} title="Match any selected value, null, or NaN">
              Any value
            </small>
          )}
          {(filter.valueFilter?.selectedValues ?? []).map((value) => (
            <FilterChipButton
              key={`value:${selectionValueKey(value)}`}
              className={chipClassName}
              dataAttribute={chipDataAttribute}
              columnLabel={columnLabel}
              summary={`equals ${filterValueLabel(value)}`}
              disabled={disabled}
              onRemove={(trigger) => onRemoveSelectedValue(value, trigger)}
            />
          ))}
          {filter.valueFilter?.includeNulls && (
            <FilterChipButton
              className={chipClassName}
              dataAttribute={chipDataAttribute}
              columnLabel={columnLabel}
              summary="is null"
              disabled={disabled}
              onRemove={(trigger) => onRemoveValueFlag("includeNulls", trigger)}
            />
          )}
          {filter.valueFilter?.includeNaN && (
            <FilterChipButton
              className={chipClassName}
              dataAttribute={chipDataAttribute}
              columnLabel={columnLabel}
              summary="is NaN"
              disabled={disabled}
              onRemove={(trigger) => onRemoveValueFlag("includeNaN", trigger)}
            />
          )}
        </div>
      )}
      {filter.predicates.map((predicate, index) => (
        <FilterChipButton
          key={`predicate:${predicate.operator}:${index}`}
          className={chipClassName}
          dataAttribute={chipDataAttribute}
          columnLabel={columnLabel}
          summary={predicateLabel(predicate)}
          disabled={disabled}
          onRemove={(trigger) => onRemovePredicate(index, trigger)}
        />
      ))}
    </>
  );
}

function FilterChipButton({
  className,
  dataAttribute,
  columnLabel,
  summary,
  disabled,
  onRemove
}: {
  className: string;
  dataAttribute: boolean;
  columnLabel: string;
  summary: string;
  disabled: boolean;
  onRemove(trigger: HTMLButtonElement): void;
}) {
  return (
    <button
      type="button"
      className={className}
      data-view-filter-rule={dataAttribute ? "" : undefined}
      disabled={disabled}
      aria-label={`Remove ${summary} filter from ${columnLabel}`}
      title={`Remove ${summary} filter from ${columnLabel}`}
      onClick={(event) => onRemove(event.currentTarget)}
    >
      <span>{summary}</span>
      <span className="codicon codicon-close" aria-hidden="true" />
    </button>
  );
}
