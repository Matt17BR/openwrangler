source("r/tests/kernel_agent_support.R", local = FALSE)
source("r/tests/convert_type_contract.R", local = FALSE)
kernel_agent_cases <- c(
  "numeric-portability",
  "csv-import",
  "lifecycle-and-structure",
  "text-fill-and-cast",
  "rows-and-numeric",
  "formula",
  "datetime-and-categorical",
  "by-example",
  "by-example-isolation",
  "group-pivot-and-export",
  "slice-and-combine",
  "custom-code"
)
selected_kernel_agent_case <- Sys.getenv("OPEN_WRANGLER_R_KERNEL_CASE", unset = NA_character_)
Sys.unsetenv("OPEN_WRANGLER_R_KERNEL_CASE")
if (
  length(selected_kernel_agent_case) != 1L ||
    is.na(selected_kernel_agent_case) ||
    !(selected_kernel_agent_case %in% kernel_agent_cases)
) {
  stop("The Native R kernel-agent case is missing or invalid", call. = FALSE)
}
kernel_agent_case_run_count <- 0L

rename_step <- function(old_name, new_name, kind = "renameColumn") {
  list(
    id = "rename-step",
    kind = kind,
    params = list(column = list(id = "r:c:1", name = old_name), newName = new_name)
  )
}

fill_step <- function(id, column_id, column_name, replacement) {
  list(
    id = id,
    kind = "fillMissingValues",
    params = list(column = list(id = column_id, name = column_name), replacement = replacement)
  )
}

formula_step <- function(
  id,
  operator,
  new_column,
  left_position = 1L,
  left_name = "left",
  right_position = NULL,
  right_name = NULL,
  value = NULL
) {
  params <- list(
    leftColumn = list(id = sprintf("r:c:%d", left_position - 1L), name = left_name),
    operator = operator,
    newColumn = new_column
  )
  if (!is.null(right_position)) {
    params$rightColumn <- list(id = sprintf("r:c:%d", right_position - 1L), name = right_name)
  }
  if (!is.null(value)) params$value <- value
  list(id = id, kind = "formula", params = params)
}

adversarial_reference <- function(position) {
  list(id = sprintf("r:c:%d", position - 1L), name = sprintf("source_%02d", position))
}
adversarial_valid_step <- function(id = "by-example-adversarial-valid", new_column = "valid output") {
  list(
    id = id,
    kind = "byExample",
    params = list(
      sourceColumns = I(list(adversarial_reference(1L))),
      newColumn = new_column,
      examples = I(list(
        list(inputs = I(list("alpha")), output = "fixed"),
        list(inputs = I(list("beta")), output = "fixed")
      ))
    )
  )
}

row_reduction_step <- function(kind, id, columns, mode = NULL) {
  params <- structure(list(), names = character())
  if (!missing(columns)) params$columns <- I(columns)
  if (!is.null(mode)) {
    params[[if (identical(kind, "dropMissingRows")) "how" else "keep"]] <- mode
  }
  list(id = id, kind = kind, params = params)
}

datetime_format_step <- function(id, position, name, format, new_column = NULL) {
  params <- list(
    column = list(id = sprintf("r:c:%d", position - 1L), name = name),
    format = format
  )
  if (!is.null(new_column)) params$newColumn <- new_column
  list(id = id, kind = "formatDatetime", params = params)
}

page_column_position <- function(response, name) {
  match(name, vapply(response$page$schema, `[[`, character(1L), "name", USE.NAMES = FALSE))
}

numeric_page_values <- function(response, name) {
  position <- page_column_position(response, name)
  if (is.na(position)) stop(sprintf("page omitted numeric column %s", name), call. = FALSE)
  vapply(response$page$page$rows, function(row) {
    cell <- row$values[[position]]
    if (identical(cell$kind, "null")) NA_real_ else as.double(cell$raw)
  }, double(1L), USE.NAMES = FALSE)
}

text_page_values <- function(response, name) {
  position <- page_column_position(response, name)
  if (is.na(position)) stop(sprintf("page omitted text column %s", name), call. = FALSE)
  vapply(response$page$page$rows, function(row) {
    cell <- row$values[[position]]
    if (identical(cell$kind, "null")) NA_character_ else as.character(cell$raw)
  }, character(1L), USE.NAMES = FALSE)
}

by_example_assert <- function(condition, message) {
  if (!isTRUE(condition)) stop(message, call. = FALSE)
}

case_sources <- c(
  `numeric-portability` = "r/tests/kernel_agent_numeric_portability.R",
  `csv-import` = "r/tests/kernel_agent/csv-import.R",
  `lifecycle-and-structure` = "r/tests/kernel_agent/lifecycle-and-structure.R",
  `text-fill-and-cast` = "r/tests/kernel_agent/text-fill-and-cast.R",
  `rows-and-numeric` = "r/tests/kernel_agent/rows-and-numeric.R",
  `formula` = "r/tests/kernel_agent/formula.R",
  `datetime-and-categorical` = "r/tests/kernel_agent/datetime-and-categorical.R",
  `by-example` = "r/tests/kernel_agent/by-example.R",
  `by-example-isolation` = "r/tests/kernel_agent/by-example-isolation.R",
  `group-pivot-and-export` = "r/tests/kernel_agent/group-pivot-and-export.R",
  `slice-and-combine` = "r/tests/kernel_agent/slice-and-combine.R",
  `custom-code` = "r/tests/kernel_agent_custom_code.R"
)
kernel_agent_case_run_count <- kernel_agent_case_run_count + 1L
source(unname(case_sources[[selected_kernel_agent_case]]), local = FALSE)
if (selected_kernel_agent_case %in% c("numeric-portability", "custom-code")) agent$dispose()

assert_identical(
  kernel_agent_case_run_count,
  1L,
  "the Native R kernel-agent runner did not execute exactly one named operation owner"
)
cat(sprintf("Native R kernel agent case %s passed.\n", selected_kernel_agent_case))
