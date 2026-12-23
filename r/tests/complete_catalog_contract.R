source("r/openwrangler_runtime/frame_contract.R", local = FALSE)
source("r/openwrangler_runtime/kernel_exports.R", local = FALSE)
source("r/openwrangler_runtime/kernel_agent.R", local = FALSE)

for (package in c("bit64", "collapse", "data.table", "dplyr", "jsonlite", "tibble")) {
  if (!requireNamespace(package, quietly = TRUE)) {
    stop(sprintf("The complete native-R catalog contract requires %s", package), call. = FALSE)
  }
}

assert_identical <- function(actual, expected, message) {
  if (!identical(actual, expected)) {
    stop(
      sprintf("%s\nExpected: %s\nActual: %s", message, deparse(expected), deparse(actual)),
      call. = FALSE
    )
  }
}

assert_true <- function(condition, message) {
  if (!isTRUE(condition)) stop(message, call. = FALSE)
}

assert_identical(
  openwrangler_r_kernel_agent$operation_kinds,
  vapply(openwrangler_r_kernel_agent$operation_catalog, `[[`, character(1L), "kind", USE.NAMES = FALSE),
  "the canonical R operation catalog kinds are unique and ordered"
)
assert_identical(
  openwrangler_r_kernel_agent$operation_catalog$formula$columnTypes,
  c("integer", "float", "decimal"),
  "the canonical R operation catalog publishes generated column types"
)
openwrangler_r_formula_ir_fixture <- openwrangler_r_kernel_agent$expression_ir$formula(list(
  leftColumn = list(id = "c:source:0", name = "amount"),
  newColumn = "total",
  terms = list(
    list(operator = "add", rightColumn = list(id = "c:source:1", name = "tax")),
    list(operator = "multiply", value = 3)
  )
))
assert_identical(
  openwrangler_r_formula_ir_fixture,
  list(
    kind = "formula",
    version = 1L,
    left = list(kind = "column", reference = list(id = "c:source:0", name = "amount")),
    steps = list(
      list(
        kind = "binary",
        operator = "add",
        right = list(kind = "column", reference = list(id = "c:source:1", name = "tax"))
      ),
      list(kind = "binary", operator = "multiply", right = list(kind = "literal", value = 3))
    )
  ),
  "the R shared expression IR lowers chained formulas"
)
assert_identical(
  openwrangler_r_kernel_agent$expression_ir$predicate(list(kind = "predicate", operator = "between", value = 1, secondValue = 3)),
  list(kind = "predicate", operator = "between", value = 1, secondValue = 3),
  "the R shared expression IR normalizes predicates"
)
assert_identical(
  openwrangler_r_kernel_agent$expression_ir$datetime("extractDatetimePart", list(
    column = list(id = "c:source:0", name = "ordered_at"),
    part = "month",
    newColumn = "month"
  )),
  list(
    kind = "datetime",
    version = 1L,
    operation = "extractDatetimePart",
    input = list(kind = "column", reference = list(id = "c:source:0", name = "ordered_at")),
    part = "month",
    output = "month"
  ),
  "the R shared expression IR changed datetime clause outputs"
)
assert_identical(
  openwrangler_r_kernel_agent$expression_ir$datetime("dateDiff", list(
    startColumn = list(id = "c:source:0", name = "ordered_at"),
    endColumn = list(id = "c:source:1", name = "shipped_at"),
    unit = "hour",
    newColumn = "gap"
  )),
  list(
    kind = "datetime",
    version = 1L,
    operation = "dateDiff",
    input = list(kind = "column", reference = list(id = "c:source:0", name = "ordered_at")),
    endInput = list(kind = "column", reference = list(id = "c:source:1", name = "shipped_at")),
    unit = "hour",
    output = "gap"
  ),
  "the R shared expression IR changed dateDiff clause inputs"
)
openwrangler_r_expression_ir_fixture <- openwrangler_r_kernel_agent$expression_ir$expression(list(
  newColumn = "score",
  resultType = "float",
  expression = list(
    kind = "case",
    branches = list(list(
      when = list(
        kind = "condition",
        column = list(id = "c:source:0", name = "amount"),
        columnType = "float",
        predicate = list(kind = "predicate", operator = "gte", value = 10)
      ),
      then = list(
        kind = "call",
        `function` = "round",
        arguments = list(
          list(kind = "literal", value = 1),
          list(kind = "literal", value = 2.0)
        )
      )
    )),
    otherwise = list(kind = "literal", value = 0)
  )
))
assert_identical(openwrangler_r_expression_ir_fixture$kind, "expression", "R expression IR kind changed")
assert_identical(openwrangler_r_expression_ir_fixture$output, "score", "R expression IR output changed")
assert_identical(openwrangler_r_expression_ir_fixture$resultType, "float", "R expression IR result type changed")
assert_identical(
  openwrangler_r_expression_ir_fixture$expression$branches[[1L]]$then$arguments[[2L]]$value,
  2L,
  "R expression IR did not normalize round digits"
)
r_expression_rejected <- function(params, pattern, label) {
  error <- tryCatch(
    {
      openwrangler_r_kernel_agent$expression_ir$expression(params)
      NULL
    },
    error = function(condition) condition
  )
  assert_true(inherits(error, "error"), sprintf("R expression IR accepted %s", label))
  assert_true(
    grepl(pattern, conditionMessage(error), fixed = TRUE),
    sprintf("R expression IR %s diagnostic changed: %s", label, conditionMessage(error))
  )
}
r_expression_base <- list(
  newColumn = "score",
  resultType = "float",
  expression = list(kind = "literal", value = 1)
)
r_expression_rejected(
  c(r_expression_base, list(extra = TRUE)),
  "invalid fields",
  "an extra parameter"
)
r_expression_rejected(
  r_expression_base[c("newColumn", "expression")],
  "invalid fields",
  "a missing result type"
)
r_expression_rejected(
  list(newColumn = "", resultType = "float", expression = list(kind = "literal", value = 1)),
  "must not be empty",
  "an empty output name"
)
r_expression_rejected(
  list(newColumn = "score", resultType = "boolean", expression = list(kind = "literal", value = 1)),
  "does not match resultType",
  "a mismatched result type"
)
r_expression_rejected(
  list(
    newColumn = "score",
    resultType = "float",
    expression = list(kind = "column", column = list(id = "c:source:1", name = "day"), columnType = "date")
  ),
  "must be numeric, text, or Boolean",
  "a date value column"
)
r_expression_rejected(
  list(
    newColumn = "score",
    resultType = "float",
    expression = list(
      kind = "call",
      `function` = "round",
      arguments = list(list(kind = "literal", value = 1), list(kind = "literal", value = 13))
    )
  ),
  "whole number from 0 to 12",
  "round digits above the limit"
)
r_expression_rejected(
  list(
    newColumn = "score",
    resultType = "float",
    expression = list(
      kind = "call",
      `function` = "clip",
      arguments = list(
        list(kind = "literal", value = 1),
        list(kind = "literal", value = 5),
        list(kind = "literal", value = 2)
      )
    )
  ),
  "minimum must not exceed its maximum",
  "an inverted clip range"
)
r_expression_rejected(
  list(
    newColumn = "flag",
    resultType = "boolean",
    expression = list(
      kind = "logic",
      operator = "and",
      operands = list(list(kind = "literal", value = TRUE))
    )
  ),
  "at least two operands",
  "a one-operand and"
)
r_expression_rejected(
  list(
    newColumn = "score",
    resultType = "float",
    expression = list(
      kind = "case",
      branches = list(list(
        when = list(kind = "literal", value = 1),
        then = list(kind = "literal", value = 1)
      )),
      otherwise = list(kind = "literal", value = 0)
    )
  ),
  "must be Boolean",
  "a numeric CASE condition"
)
r_expression_rejected(
  list(
    newColumn = "flag",
    resultType = "boolean",
    expression = list(
      kind = "condition",
      column = list(id = "c:source:0", name = "amount"),
      columnType = "float",
      predicate = list(kind = "predicate", operator = "isNull", value = 1)
    )
  ),
  "must not contain values",
  "a nullary predicate with a value"
)
r_wide_branches <- lapply(seq_len(16L), function(index) {
  list(
    when = list(kind = "literal", value = TRUE),
    then = list(
      kind = "call",
      `function` = "coalesce",
      arguments = list(list(kind = "literal", value = 1), list(kind = "literal", value = 2))
    )
  )
})
r_expression_rejected(
  list(
    newColumn = "score",
    resultType = "float",
    expression = list(kind = "case", branches = r_wide_branches, otherwise = list(kind = "literal", value = 0))
  ),
  "at most 64 nodes",
  "too many nodes"
)
r_deep <- list(kind = "literal", value = 1)
for (r_index in seq_len(17L)) {
  r_deep <- list(
    kind = "binary",
    operator = "add",
    left = r_deep,
    right = list(kind = "literal", value = 1)
  )
}
r_expression_rejected(
  list(newColumn = "score", resultType = "float", expression = r_deep),
  "at most 16 levels deep",
  "too much depth"
)

openwrangler_r_window_ir_fixture <- openwrangler_r_kernel_agent$expression_ir$window(list(
  `function` = "rolling_mean",
  partitionBy = list(list(id = "c:source:0", name = "amount")),
  orderBy = list(),
  newColumn = "rolling"
))
assert_identical(
  openwrangler_r_window_ir_fixture$kind,
  "window",
  "the R shared expression IR builds window clauses"
)
assert_identical(
  openwrangler_r_window_ir_fixture$output,
  "rolling",
  "the R shared expression IR changed window clause outputs"
)

page_window <- function(
  row_offset = 0L,
  row_limit = 100L,
  column_offset = 0L,
  column_limit = 100L,
  filters = list(),
  sorts = list(),
  logic = NULL
) {
  view <- list(filters = I(filters), sorts = I(sorts))
  if (!is.null(logic)) view$logic <- logic
  list(
    rowOffset = row_offset,
    rowLimit = row_limit,
    columnOffset = column_offset,
    columnLimit = column_limit,
    view = view
  )
}

request_id <- "f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f0f0"
source_environment <- new.env(parent = baseenv())
latest_capture <- NULL
editing_capture <- NULL

# The agent accepts a frame-contract implementation. Record each immutable
# operation result so this owner compares the real live dataframe with the
# standalone generated result, including attributes omitted from grid cells.
record_capture <- function(capture) {
  if (!is.environment(capture) || !inherits(capture, "openwrangler_r_frame_capture")) {
    stop("the complete catalog recorder received an invalid capture", call. = FALSE)
  }
  latest_capture <<- capture
  capture
}

recording_contract <- openwrangler_r_frame_contract
real_capture_frame <- recording_contract$capture_frame
real_capture_categorical_result <- recording_contract$capture_categorical_result
real_capture_group_result <- recording_contract$capture_group_result
real_capture_nested_result <- recording_contract$capture_nested_result
recording_contract$capture_nested_result <- function(...) record_capture(real_capture_nested_result(...))
real_capture_custom_code_result <- recording_contract$capture_custom_code_result
recording_contract$capture_frame <- function(...) record_capture(real_capture_frame(...))
recording_contract$capture_categorical_result <- function(...) {
  record_capture(real_capture_categorical_result(...))
}
recording_contract$capture_group_result <- function(...) record_capture(real_capture_group_result(...))
recording_contract$capture_custom_code_result <- function(...) {
  record_capture(real_capture_custom_code_result(...))
}
real_capture_pivot_longer_at <- recording_contract$capture_pivot_longer_at
recording_contract$capture_pivot_longer_at <- function(...) {
  record_capture(real_capture_pivot_longer_at(...))
}
# Step results may share unchanged columns with the private frame a session starts editing, so record that frame.
real_isolate_capture <- recording_contract$isolate_capture
recording_contract$isolate_capture <- function(...) {
  editing_capture <<- real_isolate_capture(...)
  editing_capture
}
real_capture_pivot_wider_at <- recording_contract$capture_pivot_wider_at
recording_contract$capture_pivot_wider_at <- function(...) {
  record_capture(real_capture_pivot_wider_at(...))
}
real_capture_join_result <- recording_contract$capture_join_result
recording_contract$capture_join_result <- function(...) record_capture(real_capture_join_result(...))

agent <- openwrangler_r_kernel_agent$new_agent(recording_contract, source_environment)

dispatch <- function(kind, payload) {
  if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
  encoded <- jsonlite::toJSON(
    list(
      protocolVersion = openwrangler_r_kernel_agent$protocol_version,
      requestId = request_id,
      priority = "interactive",
      request = c(list(kind = kind), payload)
    ),
    auto_unbox = TRUE,
    digits = 17L,
    null = "null",
    na = "null"
  )
  envelope <- jsonlite::fromJSON(agent$dispatch_json(as.character(encoded)), simplifyVector = FALSE)
  assert_identical(envelope$requestId, request_id, "R complete-catalog response changed request correlation")
  envelope$response
}

session_id <- function(index, replay = FALSE) {
  suffix <- if (isTRUE(replay)) index + 1000L else index
  sprintf("%08d-0000-4000-8000-%012d", suffix, suffix)
}

snapshot_from_latest_capture <- function(label) {
  if (is.null(latest_capture)) {
    stop(sprintf("%s did not publish an observable live capture", label), call. = FALSE)
  }
  snapshot <- get("snapshot", envir = latest_capture, inherits = FALSE)
  if (!is.data.frame(snapshot)) {
    stop(sprintf("%s published a capture without a dataframe snapshot", label), call. = FALSE)
  }
  unserialize(serialize(snapshot, NULL, version = 3L))
}

canonical_frame <- function(frame) {
  canonical <- unserialize(serialize(frame, NULL, version = 3L))
  if (inherits(canonical, "data.table")) attr(canonical, ".internal.selfref") <- NULL
  canonical
}

frame_bytes <- function(frame) serialize(canonical_frame(frame), NULL, version = 3L)

same_character_encodings <- function(actual, expected) {
  if (is.character(actual) && !identical(Encoding(actual), Encoding(expected))) return(FALSE)
  if (is.list(actual) && !all(vapply(seq_len(length(unclass(actual))), function(index) {
    same_character_encodings(.subset2(actual, index), .subset2(expected, index))
  }, logical(1L)))) return(FALSE)
  metadata <- attributes(actual)
  if (is.null(metadata)) return(TRUE)
  other_metadata <- attributes(expected)
  identical(Encoding(names(metadata)), Encoding(names(other_metadata))) &&
    all(vapply(seq_along(metadata), function(index) {
      same_character_encodings(metadata[[index]], other_metadata[[index]])
    }, logical(1L)))
}

assert_frame_identical <- function(actual, expected, message) {
  actual <- canonical_frame(actual)
  expected <- canonical_frame(expected)
  # Serialized vector growability records spare capacity, not dataframe data.
  # Keep numeric bits, attribute order and text encodings exact independently.
  if (!identical(actual, expected, num.eq = FALSE, single.NA = FALSE, attrib.as.set = FALSE) ||
      !same_character_encodings(actual, expected)) {
    comparison <- all.equal(actual, expected, check.attributes = TRUE)
    detail <- if (isTRUE(comparison)) "Exact numeric bits, attribute order or text encodings differ" else paste(comparison, collapse = "\n")
    stop(sprintf("%s\n%s", message, detail), call. = FALSE)
  }
}

column_reference <- function(frame, name) {
  position <- match(name, names(frame))
  if (is.na(position)) stop(sprintf("fixture has no column named %s", name), call. = FALSE)
  list(id = sprintf("r:c:%d", position - 1L), name = name)
}

set_column_element_names <- function(frame, position, element_names, label) {
  if (length(element_names) != nrow(frame)) {
    stop(sprintf("%s element-name fixture has the wrong length", label), call. = FALSE)
  }
  data.table::setattr(.subset2(frame, position), "names", element_names)
  if (!identical(attr(.subset2(frame, position), "names", exact = TRUE), element_names)) {
    stop(sprintf("%s element-name fixture was stripped", label), call. = FALSE)
  }
  frame
}

schema_ids <- function(response) {
  vapply(response$page$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
}

catalog_source <- function() {
  category <- ordered(
    c("zeta", "alpha", "alpha", NA_character_, "zeta", "beta"),
    levels = c("alpha", "beta", "zeta", "unused")
  )
  frame <- data.frame(
    group = c("b", "a", "a", "b", "c", "c"),
    text = c(" Alpha-1 ", "BETA-2", "gamma-3", NA_character_, " Delta-4 ", "beta-2"),
    tags = c("red|blue", "blue", "red|green", "", NA_character_, "green|blue"),
    number = c(1.25, 2.75, 2.75, NA_real_, -1.2, 5.5),
    whole = c(1L, 2L, 2L, NA_integer_, 4L, 5L),
    fallback = c(9L, 8L, 7L, 6L, 5L, 4L),
    day = as.Date("2026-01-01") + 0:5,
    moment = as.POSIXct("2026-01-01 12:00:00", tz = "UTC") + (0:5 * 3600),
    elapsed = as.difftime(1:6, units = "hours"),
    wide = bit64::as.integer64(c("9007199254740993", "2", "2", NA, "4", "5")),
    flag = c(TRUE, FALSE, TRUE, NA, FALSE, TRUE),
    duplicate = c("u", "v", "v", "w", "x", "x"),
    word = c("aLPHA", "bETA", "gAMMA", NA_character_, "dELTA", "ePSILON"),
    category = category,
    check.names = FALSE,
    stringsAsFactors = FALSE,
    row.names = paste0("catalog-row-", 1:6)
  )
  frame <- set_column_element_names(frame, 5L, paste0("whole-element-", 1:6), "catalog whole")
  frame <- set_column_element_names(frame, 10L, paste0("wide-element-", 1:6), "catalog wide")
  frame <- set_column_element_names(frame, 14L, paste0("factor-element-", 1:6), "catalog factor")
  frame
}

step_with <- function(id, kind, params) list(id = id, kind = kind, params = params)

catalog_lookup_file <- tempfile("openwrangler-catalog-lookup-", fileext = ".csv")
writeLines(c("group,label,rank", "a,Alpha,1", "b,Beta,2"), catalog_lookup_file)

text_step <- function(frame, id, kind, new_column = NULL, ...) {
  params <- list(column = column_reference(frame, "word"), ...)
  if (!is.null(new_column)) params$newColumn <- new_column
  step_with(id, kind, params)
}

catalog_kinds <- c(
  "sortRows", "filterRows", "dropMissingRows", "fillMissingValues", "dropDuplicates", "markDuplicates",
  "selectColumns", "dropColumns", "renameColumn", "cloneColumn", "extractStructFields", "explodeList", "castColumn", "formula", "conditionalColumn",
  "expression", "textLength", "oneHotEncode", "multiLabelBinarize", "findReplace", "replaceMatches", "stripText", "splitText", "splitTextColumns",
  "extractRegexGroup", "capitalizeText", "lowerText", "upperText", "denseRank", "minMaxScale", "roundNumber", "floorNumber",
  "ceilNumber", "formatDatetime", "pivotLonger", "pivotWider", "lookupColumns", "groupBy", "byExample", "customCode",
  "sliceRows", "combineColumns", "appendFile", "joinTables",
  "extractDatetimePart", "truncateDatetime", "dateDiff", "dateAdd", "convertTimezone",
  "windowFunction",
  "binColumn"
)

catalog_cases <- list(
  sortRows = list(
    source = function() data.frame(
      wide = bit64::as.integer64(c(
        "9223372036854775807", "-9223372036854775807", "9007199254740993",
        "9007199254740992", "0", "9223372036854775807", NA,
        "-9007199254740993", "-9007199254740992"
      )),
      ordinal = 1:9,
      row.names = paste0("sort-row-", 1:9)
    ),
    step = function(frame, id) step_with(id, "sortRows", list(rules = I(list(list(
      column = column_reference(frame, "wide"), direction = "desc", nulls = "last"
    ))))),
    verify = function(output, input) {
      positions <- c(1L, 6L, 3L, 4L, 5L, 9L, 8L, 2L, 7L)
      assert_identical(output$ordinal, positions, "Sort Rows returned the wrong exact stable order")
      assert_frame_identical(output$wide, input$wide[positions], "Sort Rows changed integer64 values or storage")
      assert_identical(row.names(output), row.names(input)[positions], "Sort Rows changed source row names")
    }
  ),
  filterRows = list(
    source = function() {
      latin1 <- rawToChar(as.raw(c(99, 97, 102, 233)))
      Encoding(latin1) <- "latin1"
      data.frame(
        group = c(rep("a", 6L), "b", rep("a", 4L)),
        text = c(latin1, "caf\u00e9", "drop", "caf\u00e9", "caf\u00e9", NA_character_, rep("caf\u00e9", 5L)),
        category = factor(c("keep-end", "keep-end", "keep-end", "other-end", "keep-other", NA_character_, rep("keep-end", 5L))),
        day = structure(c(-1/Inf, rep(0, 6L), 1, NA_real_, 0, 0), class = "Date"),
        whole = c(10L, .Machine$integer.max, rep(10L, 7L), 2L, 10L),
        predicate_day = as.Date(c(-1, 2, rep(0, 8L), -2), origin = "1970-01-01"),
        ordinal = 1:11
      )
    },
    step = function(frame, id) step_with(id, "filterRows", list(filterModel = list(
      logic = "and",
      filters = I(list(
        list(column = column_reference(frame, "group"), type = "string",
          predicates = I(list(list(kind = "predicate", operator = "equals", value = "a")))),
        list(column = column_reference(frame, "text"), type = "string",
          predicates = I(list(list(kind = "predicate", operator = "contains", value = "AF\u00e9")))),
        list(column = column_reference(frame, "category"), type = "string",
          predicates = I(list(list(kind = "predicate", operator = "startsWith", value = "keep"),
            list(kind = "predicate", operator = "endsWith", value = "end")))),
        list(column = column_reference(frame, "day"), type = "date",
          predicates = I(list()), valueFilter = list(kind = "values",
            selectedValues = I(list("1970-01-01")), includeNulls = FALSE, includeNaN = FALSE)),
        list(column = column_reference(frame, "whole"), type = "integer",
          predicates = I(list(list(kind = "predicate", operator = "gte", value = "10")))),
        list(column = column_reference(frame, "predicate_day"), type = "date",
          predicates = I(list(list(kind = "predicate", operator = "between",
            value = "1969-12-31", secondValue = "1970-01-03"))))
      )),
      sort = I(list())
    ))),
    verify = function(output, input) {
      assert_identical(output$group, c("a", "a"), "Filter Rows returned the wrong groups")
      assert_identical(output$ordinal, 1:2, "Filter Rows changed normalized text or factor matches")
      assert_frame_identical(data.frame(day = output$day), data.frame(day = input$day[1:2]),
        "Filter Rows changed selected Date bits")
    }
  ),
  dropMissingRows = list(
    step = function(frame, id) step_with(id, "dropMissingRows", list(
      columns = I(list(column_reference(frame, "number"))), how = "any"
    )),
    verify = function(output, input) assert_true(
      !anyNA(output$number) && nrow(output) == 5L, "Drop Missing Rows retained a missing value"
    )
  ),
  fillMissingValues = list(
    step = function(frame, id) step_with(id, "fillMissingValues", list(
      column = column_reference(frame, "whole"), replacement = list(kind = "integer", value = "99")
    )),
    verify = function(output, input) assert_identical(
      unname(output$whole), c(1L, 2L, 2L, 99L, 4L, 5L), "Fill Missing Values changed values"
    )
  ),
  dropDuplicates = list(
    step = function(frame, id) step_with(id, "dropDuplicates", list(
      columns = I(list(column_reference(frame, "wide"))), keep = "first"
    )),
    verify = function(output, input) {
      assert_identical(unname(as.character(output$wide)), c("9007199254740993", "2", NA_character_, "4", "5"),
        "Drop Duplicates lost exact integer64 keys")
      assert_identical(row.names(output), row.names(input)[c(1L, 2L, 4L, 5L, 6L)],
        "Drop Duplicates kept the wrong source rows")
    }
  ),
  markDuplicates = list(
    step = function(frame, id) step_with(id, "markDuplicates", list(
      columns = I(list(column_reference(frame, "duplicate"))), newColumn = "is_duplicate"
    )),
    verify = function(output, input) assert_identical(output$is_duplicate,
      c(FALSE, TRUE, TRUE, FALSE, TRUE, TRUE), "Mark Duplicates did not mark every repeated member")
  ),
  selectColumns = list(
    step = function(frame, id) step_with(id, "selectColumns", list(columns = I(list(
      column_reference(frame, "moment"), column_reference(frame, "category")
    )))),
    verify = function(output, input) assert_identical(
      names(output), c("moment", "category"), "Select Columns changed its requested order"
    )
  ),
  dropColumns = list(
    step = function(frame, id) step_with(id, "dropColumns", list(
      columns = I(list(column_reference(frame, "tags")))
    )),
    verify = function(output, input) assert_true(
      !"tags" %in% names(output) && ncol(output) == ncol(input) - 1L, "Drop Columns retained its target"
    )
  ),
  renameColumn = list(
    step = function(frame, id) step_with(id, "renameColumn", list(
      column = column_reference(frame, "text"), newName = "renamed text"
    )),
    verify = function(output, input) assert_identical(
      names(output)[[2L]], "renamed text", "Rename Column lost its new name"
    )
  ),
  cloneColumn = list(
    step = function(frame, id) step_with(id, "cloneColumn", list(
      column = column_reference(frame, "category"), newName = "category copy"
    )),
    verify = function(output, input) assert_identical(
      output[["category copy"]], input$category, "Clone Column lost factor values or attributes"
    )
  ),
  extractStructFields = list(
    source = function() {
      frame <- data.frame(id = 1:3)
      frame$record <- list(list(value = 1L, label = "a"), NULL, list(label = "b", value = NA_integer_))
      frame
    },
    step = function(frame, id) step_with(id, "extractStructFields", list(column = column_reference(frame, "record"), fields = I(list(list(field = "value", newColumn = "extracted"))))),
    verify = function(output, input) assert_identical(output$extracted, c(1L, NA_integer_, NA_integer_), "Extract Struct Fields lost typed missing values")
  ),
  explodeList = list(
    source = function() {
      frame <- data.table::data.table(id = 1:3)
      frame$items <- list(c(1L, NA_integer_), integer(), NULL)
      data.table::setkey(frame, id)
      frame
    },
    step = function(frame, id) step_with(id, "explodeList", list(column = column_reference(frame, "items"))),
    verify = function(output, input) {
      assert_identical(output$items, c(1L, NA_integer_, NA_integer_, NA_integer_), "Explode List lost typed empty or NULL placeholders")
      assert_identical(output$id, c(1L, 1L, 2L, 3L), "Explode List did not repeat scalar siblings in source order")
      assert_identical(names(output), c("id", "items"), "Explode List leaked private library aliases")
      assert_identical(data.table::key(output), "id", "Explode List discarded its still-valid data.table key")
    }
  ),
  castColumn = list(
    step = function(frame, id) step_with(id, "castColumn", list(
      column = column_reference(frame, "whole"), dtype = "float"
    )),
    verify = function(output, input) {
      assert_true(is.double(output$whole), "Convert Type did not create double storage")
      assert_identical(unname(output$whole), as.double(unname(input$whole)), "Convert Type changed numeric values")
    }
  ),
  formula = list(
    step = function(frame, id) step_with(id, "formula", list(
      leftColumn = column_reference(frame, "number"), operator = "add",
      newColumn = "number plus two", value = 2L
    )),
    verify = function(output, input) assert_identical(
      unname(output[["number plus two"]]), unname(input$number) + 2, "Formula returned the wrong values"
    )
  ),
  conditionalColumn = list(
    step = function(frame, id) step_with(id, "conditionalColumn", list(
      column = column_reference(frame, "number"), columnType = "float",
      predicate = list(kind = "predicate", operator = "gte", value = 2.75), newColumn = "label",
      resultType = "string", trueValue = "high", falseValue = "", missingValue = NULL
    )),
    verify = function(output, input) assert_identical(output$label,
      c("", "high", "high", NA_character_, "", "high"), "Conditional Column changed branch results")
  ),
  expression = list(
    step = function(frame, id) step_with(id, "expression", list(
      newColumn = "expression score",
      resultType = "float",
      expression = list(
        kind = "case",
        branches = I(list(
          list(
            when = list(
              kind = "condition", column = column_reference(frame, "number"), columnType = "float",
              predicate = list(kind = "predicate", operator = "isNull")
            ),
            then = list(kind = "literal", value = NULL)
          ),
          list(
            when = list(
              kind = "logic", operator = "and",
              operands = I(list(
                list(
                  kind = "condition", column = column_reference(frame, "text"), columnType = "string",
                  predicate = list(kind = "predicate", operator = "equals", value = "BETA-2")
                ),
                list(
                  kind = "condition", column = column_reference(frame, "number"), columnType = "float",
                  predicate = list(kind = "predicate", operator = "gte", value = 2.75)
                )
              ))
            ),
            then = list(
              kind = "call", `function` = "round",
              arguments = I(list(
                list(
                  kind = "call", `function` = "sqrt",
                  arguments = I(list(list(
                    kind = "call", `function` = "abs",
                    arguments = I(list(list(
                      kind = "binary", operator = "add",
                      left = list(kind = "column", column = column_reference(frame, "number"), columnType = "float"),
                      right = list(kind = "literal", value = 2)
                    )))
                  )))
                ),
                list(kind = "literal", value = 2)
              ))
            )
          ),
          list(
            when = list(
              kind = "condition", column = column_reference(frame, "flag"), columnType = "boolean",
              predicate = list(kind = "predicate", operator = "equals", value = TRUE)
            ),
            then = list(
              kind = "call", `function` = "clip",
              arguments = I(list(
                list(
                  kind = "binary", operator = "divide",
                  left = list(kind = "literal", value = 10),
                  right = list(
                    kind = "call", `function` = "log",
                    arguments = I(list(list(kind = "column", column = column_reference(frame, "number"), columnType = "float")))
                  )
                ),
                list(kind = "literal", value = -10),
                list(kind = "literal", value = 5)
              ))
            )
          )
        )),
        otherwise = list(
          kind = "call", `function` = "coalesce",
          arguments = I(list(
            list(kind = "column", column = column_reference(frame, "number"), columnType = "float"),
            list(kind = "literal", value = 0)
          ))
        )
      )
    )),
    verify = function(output, input) assert_identical(
      output[["expression score"]], c(5, 2.18, 5, NA_real_, -1.2, 5),
      "Expression column changed branch results"
    )
  ),
  textLength = list(
    step = function(frame, id) step_with(id, "textLength", list(
      column = column_reference(frame, "word"), newColumn = "word length"
    )),
    verify = function(output, input) assert_identical(
      output[["word length"]], c(5L, 4L, 5L, NA_integer_, 5L, 7L), "Text Length changed counts"
    )
  ),
  oneHotEncode = list(
    step = function(frame, id) step_with(id, "oneHotEncode", list(
      columns = I(list(column_reference(frame, "group"))), prefixSeparator = "_", dropOriginal = FALSE
    )),
    verify = function(output, input) {
      assert_true(all(c("group_a", "group_b", "group_c") %in% names(output)), "One-hot Encode omitted indicators")
      assert_identical(output$group_a, c(0L, 1L, 1L, 0L, 0L, 0L), "One-hot Encode changed values")
    }
  ),
  multiLabelBinarize = list(
    step = function(frame, id) step_with(id, "multiLabelBinarize", list(
      column = column_reference(frame, "tags"), delimiter = "|", prefix = "tag_", dropOriginal = FALSE
    )),
    verify = function(output, input) {
      assert_true(all(c("tag_blue", "tag_green", "tag_red") %in% names(output)), "Multi-label Binarize omitted indicators")
      assert_identical(output$tag_red, c(1L, 0L, 1L, 0L, 0L, 0L), "Multi-label Binarize changed tokens")
    }
  ),
  findReplace = list(
    step = function(frame, id) step_with(id, "findReplace", list(
      column = column_reference(frame, "text"), find = "-", replacement = ":", regex = FALSE,
      newColumn = "replaced text"
    )),
    verify = function(output, input) assert_identical(
      output[["replaced text"]][[1L]], " Alpha:1 ", "Find and Replace changed literal semantics"
    )
  ),
  replaceMatches = list(
    step = function(frame, id) step_with(id, "replaceMatches", list(
      columns = I(list(column_reference(frame, "text"), column_reference(frame, "word"))),
      find = "a", replacement = "@", matchCase = FALSE, wholeCell = FALSE, spelling = "portable"
    )),
    verify = function(output, input) {
      assert_identical(output$text, c(" @lph@-1 ", "BET@-2", "g@mm@-3", NA, " Delt@-4 ", "bet@-2"), "Replace changed text cells wrongly")
      assert_identical(output$word, c("@LPH@", "bET@", "g@MM@", NA, "dELT@", "ePSILON"), "Replace changed a second column wrongly")
      assert_identical(output$category, input$category, "Replace touched a column it wasn't given")
    }
  ),
  stripText = list(
    step = function(frame, id) step_with(id, "stripText", list(
      column = column_reference(frame, "text"), newColumn = "stripped text"
    )),
    verify = function(output, input) assert_identical(
      output[["stripped text"]][c(1L, 5L)], c("Alpha-1", "Delta-4"), "Strip Text changed trimming"
    )
  ),
  splitText = list(
    step = function(frame, id) step_with(id, "splitText", list(
      column = column_reference(frame, "text"), delimiter = "-", index = 1L, newColumn = "text suffix"
    )),
    verify = function(output, input) assert_identical(
      output[["text suffix"]][c(2L, 3L, 6L)], c("2", "3", "2"), "Split Text changed zero-based parts"
    )
  ),
  splitTextColumns = list(
    step = function(frame, id) step_with(id, "splitTextColumns", list(
      column = column_reference(frame, "text"), delimiter = "-", newColumns = list("text first", "text second")
    )),
    verify = function(output, input) {
      assert_identical(output[["text first"]][c(1L, 4L)], c(" Alpha", NA_character_), "Split Text into Columns changed first parts")
      assert_identical(output[["text second"]][c(2L, 3L, 6L)], c("2", "3", "2"), "Split Text into Columns changed second parts")
    }
  ),
  extractRegexGroup = list(
    step = function(frame, id) step_with(id, "extractRegexGroup", list(
      column = column_reference(frame, "text"), pattern = "([A-Za-z]+)-([0-9]{1})", group = 1L,
      newColumn = "regex word"
    )),
    verify = function(output, input) assert_identical(
      output[["regex word"]], c("Alpha", "BETA", "gamma", NA_character_, "Delta", "beta"),
      "Regex extraction changed first-match capture or null semantics"
    )
  ),
  capitalizeText = list(
    step = function(frame, id) text_step(frame, id, "capitalizeText", "capitalized word"),
    verify = function(output, input) assert_identical(
      output[["capitalized word"]][1:3], c("Alpha", "Beta", "Gamma"), "Capitalize changed values"
    )
  ),
  lowerText = list(
    step = function(frame, id) text_step(frame, id, "lowerText", "lower word"),
    verify = function(output, input) assert_identical(
      output[["lower word"]][1:3], c("alpha", "beta", "gamma"), "Lowercase changed values"
    )
  ),
  upperText = list(
    step = function(frame, id) text_step(frame, id, "upperText", "upper word"),
    verify = function(output, input) assert_identical(
      output[["upper word"]][1:3], c("ALPHA", "BETA", "GAMMA"), "Uppercase changed values"
    )
  ),
  denseRank = list(
    step = function(frame, id) step_with(id, "denseRank", list(
      column = column_reference(frame, "number"), direction = "desc", newColumn = "rank"
    )),
    verify = function(output, input) assert_identical(output$rank, c(3L, 2L, 2L, NA_integer_, 4L, 1L), "Dense Rank changed distinct-value order")
  ),
  minMaxScale = list(
    step = function(frame, id) step_with(id, "minMaxScale", list(
      column = column_reference(frame, "number"), newColumn = "scaled number"
    )),
    verify = function(output, input) assert_identical(
      range(output[["scaled number"]], na.rm = TRUE), c(0, 1), "Min-max Scale returned the wrong range"
    )
  ),
  roundNumber = list(
    source = function() set_column_element_names(catalog_source(), 4L, paste0("number-", 1:6), "round"),
    step = function(frame, id) step_with(id, "roundNumber", list(
      column = column_reference(frame, "number"), decimals = 1L, newColumn = "rounded number"
    )),
    verify = function(output, input) {
      assert_identical(output[["rounded number"]], round(unname(input$number), 1L),
        "Round changed values or retained data.frame output element names")
    }
  ),
  floorNumber = list(
    step = function(frame, id) step_with(id, "floorNumber", list(
      column = column_reference(frame, "number"), newColumn = "floored number"
    )),
    verify = function(output, input) assert_identical(
      unname(output[["floored number"]]), floor(unname(input$number)), "Floor changed values"
    )
  ),
  ceilNumber = list(
    step = function(frame, id) step_with(id, "ceilNumber", list(
      column = column_reference(frame, "number"), newColumn = "ceiling number"
    )),
    verify = function(output, input) assert_identical(
      unname(output[["ceiling number"]]), ceiling(unname(input$number)), "Ceiling changed values"
    )
  ),
  formatDatetime = list(
    step = function(frame, id) step_with(id, "formatDatetime", list(
      column = column_reference(frame, "day"), format = "%d/%m/%Y", newColumn = "formatted day"
    )),
    verify = function(output, input) assert_identical(
      output[["formatted day"]], format(input$day, "%d/%m/%Y"), "Format Datetime changed values"
    )
  ),
  pivotLonger = list(
    step = function(frame, id) step_with(id, "pivotLonger", list(
      columns = I(list(column_reference(frame, "whole"), column_reference(frame, "fallback"))),
      labelColumn = "measure",
      valueColumn = "reading"
    )),
    verify = function(output, input) {
      assert_identical(names(output), c(setdiff(names(input), c("whole", "fallback")), "measure", "reading"), "Pivot longer returned the wrong schema")
      assert_identical(output$measure, rep(c("whole", "fallback"), each = nrow(input)), "Pivot longer changed selected-column-major order")
      assert_identical(output$reading, unname(c(input$whole, input$fallback)), "Pivot longer changed scalar values")
      assert_identical(.row_names_info(output, type = 1L), -nrow(output), "Pivot longer did not publish positional row names")
    }
  ),
  pivotWider = list(
    step = function(frame, id) step_with(id, "pivotWider", list(
      namesFrom = column_reference(frame, "duplicate"),
      valuesFrom = column_reference(frame, "whole"),
      outputs = I(lapply(c("u", "v", "w", "x"), function(key) list(
        key = list(
          kind = "typedSelection",
          version = 1L,
          columnType = "string",
          cell = list(kind = "string", raw = key, display = key, isNull = FALSE, isNaN = FALSE)
        ),
        name = paste0("value ", key)
      )))
    )),
    verify = function(output, input) {
      assert_identical(
        names(output),
        c(setdiff(names(input), c("duplicate", "whole")), "value u", "value v", "value w", "value x"),
        "Pivot wider returned the wrong fixed schema"
      )
      assert_identical(nrow(output), 6L, "Pivot wider changed the identifier groups")
      expected_values <- list(
        c(1L, NA_integer_, NA_integer_, NA_integer_, NA_integer_, NA_integer_),
        c(NA_integer_, 2L, 2L, NA_integer_, NA_integer_, NA_integer_),
        rep.int(NA_integer_, 6L),
        c(NA_integer_, NA_integer_, NA_integer_, NA_integer_, 4L, 5L)
      )
      for (index in seq_along(expected_values)) {
        assert_identical(unname(output[[paste0("value ", c("u", "v", "w", "x")[[index]])]]),
          expected_values[[index]], "Pivot wider changed values or typed missing combinations")
      }
      assert_identical(.row_names_info(output, type = 1L), -nrow(output), "Pivot wider did not publish positional row names")
    }
  ),
  lookupColumns = list(
    step = function(frame, id) step_with(id, "lookupColumns", list(
      file = list(path = catalog_lookup_file, format = "csv"),
      keys = I(list(list(column = column_reference(frame, "group"), lookupColumn = "group"))),
      columns = I(list(list(lookupColumn = "label", newColumn = "group label"), list(lookupColumn = "rank", newColumn = "group rank")))
    )),
    verify = function(output, input) {
      assert_identical(names(output), c(names(input), "group label", "group rank"), "Look up columns didn't append its columns")
      assert_identical(output[["group label"]], c("Beta", "Alpha", "Alpha", "Beta", NA, NA), "Look up columns matched the wrong rows")
      assert_identical(output[["group rank"]], c(2L, 1L, 1L, 2L, NA, NA), "Look up columns changed integer values")
    }
  ),
  groupBy = list(
    step = function(frame, id) step_with(id, "groupBy", list(
      keys = I(list(column_reference(frame, "group"))),
      aggregations = I(list(list(
        column = column_reference(frame, "number"), operation = "sum", alias = "number sum"
      )))
    )),
    verify = function(output, input) {
      assert_identical(names(output), c("group", "number sum"), "Group By returned the wrong schema")
      assert_identical(sort(output$group), c("a", "b", "c"), "Group By returned the wrong groups")
    }
  ),
  byExample = list(
    step = function(frame, id) step_with(id, "byExample", list(
      sourceColumns = I(list(column_reference(frame, "whole"))),
      newColumn = "whole plus ten",
      examples = I(list(
        list(inputs = I(list(1L)), output = 11L),
        list(inputs = I(list(2L)), output = 12L)
      ))
    )),
    verify = function(output, input) assert_identical(
      as.double(output[["whole plus ten"]]), as.double(input$whole) + 10,
      "Transform by Example changed arithmetic values"
    )
  ),
  customCode = list(
    step = function(frame, id) step_with(id, "customCode", list(code = paste(
      "result <- df[df$group != \"c\", c(\"group\", \"whole\", \"category\"), drop = FALSE]",
      "result$custom_value <- result$whole * 3L",
      sep = "\n"
    ))),
    verify = function(output, input) {
      assert_identical(names(output), c("group", "whole", "category", "custom_value"), "Custom Code returned the wrong schema")
      assert_identical(nrow(output), 4L, "Custom Code returned the wrong row count")
      assert_identical(unname(output$custom_value), c(3L, 6L, 6L, NA_integer_), "Custom Code changed values")
    }
  ),
  sliceRows = list(
    step = function(frame, id) step_with(id, "sliceRows", list(mode = "last", count = 3L)),
    verify = function(output, input) {
      assert_identical(nrow(output), 3L, "Slice rows returned the wrong row count")
      assert_identical(row.names(output), row.names(input)[4:6], "Slice rows changed source row names")
      assert_identical(output$group, input$group[4:6], "Slice rows kept the wrong rows")
    }
  ),
  combineColumns = list(
    step = function(frame, id) step_with(id, "combineColumns", list(
      columns = I(list(column_reference(frame, "text"), column_reference(frame, "word"))),
      delimiter = " / ",
      nullHandling = "skipNulls",
      newColumn = "text word"
    )),
    verify = function(output, input) {
      assert_identical(names(output), c(names(input), "text word"), "Combine columns returned the wrong schema")
      assert_identical(
        output[["text word"]],
        c(" Alpha-1  / aLPHA", "BETA-2 / bETA", "gamma-3 / gAMMA", "", " Delta-4  / dELTA", "beta-2 / ePSILON"),
        "Combine columns joined the wrong values"
      )
    }
  ),
  appendFile = list(
    step = function(frame, id) step_with(id, "appendFile", list(
      file = list(path = catalog_lookup_file, format = "csv")
    )),
    verify = function(output, input) {
      assert_identical(names(output), c(names(input), "label", "rank"), "Append rows returned the wrong schema")
      assert_identical(nrow(output), 8L, "Append rows returned the wrong row count")
      assert_identical(output$group, c(input$group, "a", "b"), "Append rows changed the left rows or row order")
      assert_identical(output$label, c(rep.int(NA_character_, 6L), "Alpha", "Beta"), "Append rows filled or matched the wrong labels")
      assert_identical(output$rank, c(rep.int(NA_integer_, 6L), 1L, 2L), "Append rows filled or matched the wrong ranks")
    }
  ),
  joinTables = list(
    step = function(frame, id) step_with(id, "joinTables", list(
      joinType = "left",
      file = list(path = catalog_lookup_file, format = "csv"),
      keys = I(list(list(column = column_reference(frame, "group"), rightColumn = "group"))),
      columns = I(list(
        list(rightColumn = "label", newColumn = "group label"),
        list(rightColumn = "rank", newColumn = "group rank")
      ))
    )),
    verify = function(output, input) {
      assert_identical(names(output), c(names(input), "group label", "group rank"), "Join tables returned the wrong schema")
      assert_identical(nrow(output), 6L, "Join tables returned the wrong row count")
      assert_identical(output[["group label"]], c("Beta", "Alpha", "Alpha", "Beta", NA, NA), "Join tables matched the wrong rows")
      assert_identical(output[["group rank"]], c(2L, 1L, 1L, 2L, NA, NA), "Join tables changed integer values")
    }
  ),
  extractDatetimePart = list(
    step = function(frame, id) step_with(id, "extractDatetimePart", list(
      column = column_reference(frame, "day"), part = "week", newColumn = "iso week"
    )),
    verify = function(output, input) {
      assert_identical(unname(output[["iso week"]]), c(1L, 1L, 1L, 1L, 2L, 2L), "Extract datetime part changed ISO weeks")
      assert_identical(names(output), c(names(input), "iso week"), "Extract datetime part returned the wrong schema")
    }
  ),
  truncateDatetime = list(
    step = function(frame, id) step_with(id, "truncateDatetime", list(
      column = column_reference(frame, "moment"), part = "month", newColumn = "month start"
    )),
    verify = function(output, input) {
      assert_identical(
        format(output[["month start"]], "%Y-%m-%d %H:%M:%S", tz = "UTC"),
        rep("2026-01-01 00:00:00", nrow(input)),
        "Truncate datetime changed monthly boundaries"
      )
      assert_identical(attr(output[["month start"]], "tzone", exact = TRUE), "UTC", "Truncate datetime lost the timezone")
    }
  ),
  dateDiff = list(
    source = function() {
      frame <- catalog_source()
      frame$later <- frame$day + 1L
      frame
    },
    step = function(frame, id) step_with(id, "dateDiff", list(
      startColumn = column_reference(frame, "day"),
      endColumn = column_reference(frame, "later"),
      unit = "hour",
      newColumn = "hours later"
    )),
    verify = function(output, input) {
      assert_identical(unname(output[["hours later"]]), rep(24, nrow(input)), "Date difference changed elapsed hours")
      assert_identical(names(output), c(names(input), "hours later"), "Date difference returned the wrong schema")
    }
  ),
  dateAdd = list(
    step = function(frame, id) step_with(id, "dateAdd", list(
      column = column_reference(frame, "moment"), amount = 1L, unit = "month", newColumn = "next month"
    )),
    verify = function(output, input) {
      expected <- as.POSIXct("2026-02-01 12:00:00", tz = "UTC") + (0:5 * 3600)
      assert_identical(format(output[["next month"]], "%Y-%m-%d %H:%M:%S", tz = "UTC"),
        format(expected, "%Y-%m-%d %H:%M:%S", tz = "UTC"), "Add to date changed calendar months")
      assert_identical(attr(output[["next month"]], "tzone", exact = TRUE), "UTC", "Add to date lost the timezone")
    }
  ),
  convertTimezone = list(
    step = function(frame, id) step_with(id, "convertTimezone", list(
      column = column_reference(frame, "moment"), timezone = "Asia/Kolkata", newColumn = "kolkata"
    )),
    verify = function(output, input) {
      assert_identical(
        format(output$kolkata, "%Y-%m-%d %H:%M:%S", tz = "Asia/Kolkata"),
        c(
          "2026-01-01 17:30:00", "2026-01-01 18:30:00", "2026-01-01 19:30:00",
          "2026-01-01 20:30:00", "2026-01-01 21:30:00", "2026-01-01 22:30:00"
        ),
        "Convert timezone changed target wall times"
      )
      assert_identical(attr(output$kolkata, "tzone", exact = TRUE), "Asia/Kolkata", "Convert timezone lost the target timezone")
    }
  ),
  windowFunction = list(
    step = function(frame, id) step_with(id, "windowFunction", list(
      `function` = "rolling_mean",
      partitionBy = I(list(column_reference(frame, "group"))),
      orderBy = I(list(list(
        column = column_reference(frame, "whole"), direction = "asc", nulls = "last"
      ))),
      column = column_reference(frame, "number"),
      window = 2L,
      newColumn = "rolling number"
    )),
    verify = function(output, input) {
      assert_identical(
        names(output),
        c(names(input), "rolling number"),
        "Window function returned the wrong schema"
      )
      expected <- c(1.25, 2.75, 2.75, 1.25, -1.2, 2.15)
      actual <- unname(output[["rolling number"]])
      assert_true(
        is.double(actual) && length(actual) == length(expected) &&
          all(is.finite(actual)) && max(abs(actual - expected)) < 1e-12,
        "Window function changed partitioned rolling means or missing handling"
      )
    }
  ),
  binColumn = list(
    source = function() data.frame(
      amount = c(1.5, 2.5, 3.5, NA_real_, 5.5, 10.5),
      row.names = paste0("bin-row-", 1:6)
    ),
    step = function(frame, id) step_with(id, "binColumn", list(
      column = column_reference(frame, "amount"),
      method = "custom",
      thresholds = I(list(2.5, 5.5)),
      newColumn = "amount_bin"
    )),
    verify = function(output, input) {
      assert_identical(
        output$amount_bin,
        c(1L, 1L, 2L, NA_integer_, 2L, 3L),
        "Bin values changed custom threshold boundaries or missing handling"
      )
      assert_identical(output$amount, input$amount, "Bin values changed its input column")
    }
  )
)

assert_identical(names(catalog_cases), catalog_kinds, "the complete R catalog owner is not in canonical order")
assert_identical(length(catalog_cases), length(catalog_kinds), "the complete R catalog owner has an incomplete operation count")
assert_identical(
  setdiff(openwrangler_r_kernel_agent$operation_kinds, catalog_kinds),
  "sqlQuery",
  "the native R runtime should exclude only the shared catalog's SQL query operation"
)

catalog_generated_code <- setNames(vector("list", length(catalog_cases)), names(catalog_cases))

run_catalog_case <- function(case, kind, index, library = "base") {
  variable_name <- "catalog_frame"
  input <- if (is.null(case$source)) catalog_source() else case$source()
  assign(variable_name, input, envir = source_environment)
  source_before <- serialize(get(variable_name, envir = source_environment), NULL, version = 3L)
  step <- case$step(input, paste0("complete-catalog-", kind))
  assert_identical(step$kind, kind, sprintf("the %s case constructed the wrong operation", kind))

  original_session <- session_id(index)
  opened <- dispatch("openSession", list(
    sessionId = original_session, variableName = variable_name, page = page_window(), library = library
  ))
  assert_identical(opened$kind, "page", sprintf("%s %s did not open: %s", library, kind, if (is.null(opened$message)) "no diagnostic" else opened$message))
  assert_identical(opened$library, library, "open did not confirm the selected library")
  latest_capture <<- NULL
  editing_capture <<- NULL
  preview <- dispatch("previewStep", list(
    sessionId = original_session, revision = 0L, step = step, page = page_window()
  ))
  assert_identical(
    preview$kind,
    "stepPreview",
    sprintf("%s did not preview: %s", kind, if (is.null(preview$message)) "no diagnostic" else preview$message)
  )
  assert_true(!is.null(editing_capture), sprintf("%s %s did not start editing from a private frame", library, kind))
  committed_capture <- editing_capture
  assert_frame_identical(
    get("snapshot", envir = committed_capture, inherits = FALSE),
    unserialize(source_before),
    sprintf("%s %s preview changed the frame it started from", library, kind)
  )
  assert_true(is.character(preview$code) && length(preview$code) == 1L, sprintf("%s omitted generated code", kind))
  assert_true(length(parse(text = preview$code, keep.source = FALSE)) > 0L, sprintf("%s emitted unparsable code", kind))
  live_output <- snapshot_from_latest_capture(paste(kind, "preview"))
  case$verify(live_output, input)
  applied <- if (!identical(library, "base")) preview else dispatch("applyDraft", list(
    sessionId = original_session, revision = preview$revision, page = page_window()
  ))
  if (identical(library, "base")) assert_identical(applied$action, "apply", sprintf("%s did not apply", kind))
  assert_identical(applied$code, preview$code, sprintf("%s changed generated code at apply", kind))
  assert_frame_identical(
    get("snapshot", envir = committed_capture, inherits = FALSE),
    unserialize(source_before),
    sprintf("%s %s apply changed the frame its step started from", library, kind)
  )
  assert_identical(
    serialize(get(variable_name, envir = source_environment), NULL, version = 3L),
    source_before,
    sprintf("live %s mutated its immutable source", kind)
  )
  saved_step <- if (identical(kind, "byExample")) preview$retainedStep else step
  assert_true(!is.null(saved_step), sprintf("%s did not retain a replayable step", kind))
  assert_identical(dispatch("closeSession", list(sessionId = original_session))$kind, "closed", sprintf("%s did not close", kind))

  # The composed lifecycle below owns replay and history for every library.
  # By Example also replays its returned command, which differs from the submitted examples.
  if (identical(library, "base") && identical(kind, "byExample")) {
    replay_session <- session_id(index, replay = TRUE)
    replay_open <- dispatch("openSession", list(
      sessionId = replay_session, variableName = variable_name, page = page_window()
    ))
    assert_identical(replay_open$kind, "page", sprintf("saved %s did not reopen", kind))
    latest_capture <<- NULL
    replay_preview <- dispatch("previewStep", list(
      sessionId = replay_session, revision = 0L, step = saved_step, page = page_window()
    ))
    assert_identical(
      replay_preview$kind,
      "stepPreview",
      sprintf("saved %s did not replay: %s", kind, if (is.null(replay_preview$message)) "no diagnostic" else replay_preview$message)
    )
    replay_output <- snapshot_from_latest_capture(paste("saved", kind, "replay"))
    replay_applied <- dispatch("applyDraft", list(
      sessionId = replay_session, revision = replay_preview$revision, page = page_window()
    ))
    assert_identical(replay_applied$action, "apply", sprintf("saved %s did not reapply", kind))
    assert_frame_identical(replay_output, live_output, sprintf("saved %s replay changed the live frame", kind))
    assert_identical(replay_applied$page, applied$page, sprintf("saved %s replay changed schema or row identities", kind))
    assert_identical(replay_applied$code, applied$code, sprintf("saved %s replay changed generated code", kind))
    assert_identical(
      serialize(get(variable_name, envir = source_environment), NULL, version = 3L),
      source_before,
      sprintf("saved live %s replay mutated its source", kind)
    )
    assert_identical(dispatch("closeSession", list(sessionId = replay_session))$kind, "closed", sprintf("saved %s did not close", kind))
  }

  generated_environment <- new.env(parent = baseenv())
  assign(variable_name, unserialize(source_before), envir = generated_environment)
  generated_source_before <- serialize(get(variable_name, envir = generated_environment), NULL, version = 3L)
  eval(parse(text = applied$code, keep.source = FALSE), envir = generated_environment)
  assert_true(
    exists("open_wrangler_result", envir = generated_environment, inherits = FALSE),
    sprintf("generated %s did not publish a result", kind)
  )
  generated_output <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_frame_identical(generated_output, live_output, sprintf("generated %s diverged from live output", kind))
  case$verify(generated_output, input)
  assert_identical(
    serialize(get(variable_name, envir = generated_environment), NULL, version = 3L),
    generated_source_before,
    sprintf("generated %s mutated its immutable source", kind)
  )
  if (identical(library, "base")) catalog_generated_code[[kind]] <<- applied$code
  remove(list = variable_name, envir = source_environment)
}

for (index in seq_along(catalog_cases)) {
  kind <- names(catalog_cases)[[index]]
  tryCatch(
    run_catalog_case(catalog_cases[[index]], kind, index),
    error = function(error) {
      stop(sprintf("the %s complete-catalog case failed: %s", kind, conditionMessage(error)), call. = FALSE)
    }
  )
}

# Reuse the small catalog fixtures and expected-value assertions across libraries.
for (library in c("dplyr", "data.table", "collapse")) {
  for (index in seq_along(catalog_cases)) {
    kind <- names(catalog_cases)[[index]]
    tryCatch(run_catalog_case(catalog_cases[[index]], kind, index, library),
      error = function(error) stop(sprintf("the %s %s catalog case failed: %s", library, kind, conditionMessage(error)), call. = FALSE))
  }
}

# Every operation carries an untouched nanosecond timestamp column through each
# library exactly as base does, including as a Pivot wider identifier.
precise_passenger_outputs <- list()
retained_generated_code <- catalog_generated_code
for (library in c("base", "dplyr", "data.table", "collapse")) {
  for (index in seq_along(catalog_cases)) {
    kind <- names(catalog_cases)[[index]]
    if (identical(kind, "explodeList")) next
    case <- catalog_cases[[index]]
    original_source <- case$source
    case$source <- function() {
      frame <- if (is.null(original_source)) catalog_source() else original_source()
      frame$precise <- clock::naive_time_parse(sprintf("2026-03-29 02:30:00.%09d", seq_len(nrow(frame))),
        format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond")
      frame
    }
    output <- tryCatch({
      run_catalog_case(case, kind, 7000L + index, library)
      snapshot_from_latest_capture(paste(library, kind, "with a precise timestamp"))
    }, error = function(error) stop(sprintf("the %s %s case with a precise timestamp failed: %s", library, kind, conditionMessage(error)), call. = FALSE))
    if (identical(library, "base")) {
      precise_passenger_outputs[[kind]] <- output
    } else {
      assert_true(identical(canonical_frame(output), canonical_frame(precise_passenger_outputs[[kind]])),
        sprintf("%s %s changed a precise timestamp column differently from base", library, kind))
    }
  }
}
catalog_generated_code <- retained_generated_code

# Nanosecond timestamps are the operated column in every operation Python admits
# for datetimes. Each case checks exact values, live-versus-generated identity and
# the same result in every library.
local({
  parse_precise <- function(text) clock::naive_time_parse(text, format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond")
  precise_source <- function() {
    frame <- data.frame(group = c("a", "a", "b", "b"), key = c("u", "v", "u", "v"), weight = c(1, NA, 3, 4))
    frame$precise <- parse_precise(c("2026-03-29 02:30:00.000000001", NA, "2026-03-29 02:30:01.999999999", "2026-03-30 00:00:00"))
    frame$backup <- parse_precise(c("2027-01-01 00:00:00.25", "2027-01-01 00:00:01.000000007", NA, "2027-01-02 00:00:00"))
    frame$stamp <- parse_precise(c("2026-01-01 00:00:00", "2026-01-01 00:00:00.000000001", "2026-01-01 00:00:00.000000004", "2026-01-01 00:00:01"))
    frame$slot <- parse_precise(c("2026-01-01 00:00:00.000000001", "2026-01-01 00:00:00.000000001", "2026-01-02 00:00:00", "2026-01-02 00:00:00"))
    frame
  }
  precise_text <- c("2026-03-29T02:30:00.000000001", NA, "2026-03-29T02:30:01.999999999", "2026-03-30T00:00:00.000000000")
  fill_step <- function(replacement) function(frame, id) {
    built <- replacement(frame)
    target <- if (built$kind %in% c("groupedStatistic", "linearInterpolation")) "weight" else "precise"
    step_with(id, "fillMissingValues", list(column = column_reference(frame, target), replacement = built))
  }
  wider_output <- function(key) list(
    key = list(kind = "typedSelection", version = 1L, columnType = "string",
      cell = list(kind = "string", raw = key, display = key, isNull = FALSE, isNaN = FALSE)),
    name = paste0("at ", key)
  )
  cases <- list(
    formatDatetime = list(
      step = function(frame, id) step_with(id, "formatDatetime", list(
        column = column_reference(frame, "precise"), format = "%Y-%m-%d %H:%M:%S|%OS3|%OS9|%%", newColumn = "formatted")),
      verify = function(output, input) assert_identical(unname(output$formatted),
        c("2026-03-29 02:30:00|00.000|00.000000001|%", NA, "2026-03-29 02:30:01|01.999|01.999999999|%", "2026-03-30 00:00:00|00.000|00.000000000|%"),
        "Format Datetime rounded or truncated a nanosecond timestamp")
    ),
    castString = list(
      step = function(frame, id) step_with(id, "castColumn", list(column = column_reference(frame, "precise"), dtype = "string")),
      verify = function(output, input) assert_identical(unname(output$precise), precise_text, "Convert Type to text lost timestamp digits")
    ),
    castDate = list(
      step = function(frame, id) step_with(id, "castColumn", list(column = column_reference(frame, "precise"), dtype = "date")),
      verify = function(output, input) assert_identical(unname(output$precise), as.Date(c("2026-03-29", NA, "2026-03-29", "2026-03-30")),
        "Convert Type to date did not floor timestamps to their day")
    ),
    castDatetime = list(
      step = function(frame, id) step_with(id, "castColumn", list(column = column_reference(frame, "precise"), dtype = "datetime")),
      verify = function(output, input) assert_identical(output$precise, input$precise, "Convert Type to datetime changed a nanosecond timestamp")
    ),
    fillLiteral = list(
      step = fill_step(function(frame) list(kind = "datetime", value = "2026-01-01T00:00:00.123456789")),
      verify = function(output, input) assert_identical(format(output$precise),
        replace(precise_text, 2L, "2026-01-01T00:00:00.123456789"), "Fill Missing Values changed a nanosecond literal")
    ),
    fillFallback = list(
      step = fill_step(function(frame) list(kind = "fallbackColumns", columns = I(list(column_reference(frame, "backup"))))),
      verify = function(output, input) assert_identical(format(output$precise),
        replace(precise_text, 2L, "2027-01-01T00:00:01.000000007"), "Fill Missing Values changed a nanosecond fallback")
    ),
    fillForward = list(
      step = fill_step(function(frame) list(kind = "directional", direction = "forward",
        orderBy = I(list(list(column = column_reference(frame, "stamp"), direction = "asc", nulls = "last"))))),
      verify = function(output, input) assert_identical(format(output$precise),
        replace(precise_text, 2L, precise_text[[1L]]), "Fill Missing Values did not carry a nanosecond timestamp forward")
    ),
    fillGroupedByTimestamp = list(
      step = fill_step(function(frame) list(kind = "groupedStatistic", statistic = "median", keys = I(list(column_reference(frame, "slot"))))),
      verify = function(output, input) assert_identical(output$weight, c(1, 1, 3, 4), "Fill Missing Values did not group by exact timestamps")
    ),
    fillInterpolateByTimestamp = list(
      step = fill_step(function(frame) list(kind = "linearInterpolation", coordinate = column_reference(frame, "stamp"))),
      verify = function(output, input) assert_identical(output$weight, c(1, 1.5, 3, 4), "Linear interpolation lost nanosecond coordinate spacing")
    ),
    groupByTimestamp = list(
      step = function(frame, id) step_with(id, "groupBy", list(keys = I(list(column_reference(frame, "slot"))),
        aggregations = I(list(list(column = column_reference(frame, "weight"), operation = "max", alias = "heaviest"))))),
      verify = function(output, input) {
        assert_identical(format(output$slot), c("2026-01-01T00:00:00.000000001", "2026-01-02T00:00:00.000000000"), "Group By changed exact timestamp keys")
        assert_identical(unname(output$heaviest), c(1, 4), "Group By by timestamp returned the wrong aggregate")
      }
    ),
    groupTimestamps = list(
      step = function(frame, id) step_with(id, "groupBy", list(keys = I(list(column_reference(frame, "group"))),
        aggregations = I(lapply(c("min", "max", "nUnique"), function(operation) list(
          column = column_reference(frame, "precise"), operation = operation, alias = paste("precise", operation)))))),
      verify = function(output, input) {
        assert_identical(format(output[["precise min"]]), precise_text[c(1L, 3L)], "Group By min changed a nanosecond timestamp")
        assert_identical(format(output[["precise max"]]), precise_text[c(1L, 4L)], "Group By max changed a nanosecond timestamp")
        assert_identical(as.double(output[["precise nUnique"]]), c(1, 2), "Group By counted nanosecond timestamps inexactly")
      }
    ),
    pivotLonger = list(
      step = function(frame, id) step_with(id, "pivotLonger", list(
        columns = I(list(column_reference(frame, "precise"), column_reference(frame, "backup"))), labelColumn = "which", valueColumn = "when")),
      verify = function(output, input) assert_identical(format(output$when), c(precise_text, format(input$backup)),
        "Pivot longer changed stacked nanosecond timestamps")
    ),
    pivotWider = list(
      source = function() precise_source()[c("group", "key", "precise", "slot")],
      step = function(frame, id) step_with(id, "pivotWider", list(
        namesFrom = column_reference(frame, "key"), valuesFrom = column_reference(frame, "precise"),
        outputs = I(lapply(c("u", "v"), wider_output)))),
      verify = function(output, input) {
        assert_identical(format(output$slot), c("2026-01-01T00:00:00.000000001", "2026-01-02T00:00:00.000000000"),
          "Pivot wider changed exact timestamp identifiers")
        assert_identical(format(output[["at u"]]), precise_text[c(1L, 3L)], "Pivot wider changed nanosecond values")
        assert_identical(format(output[["at v"]]), precise_text[c(2L, 4L)], "Pivot wider changed nanosecond values")
      }
    ),
    byExample = list(
      step = function(frame, id) step_with(id, "byExample", list(
        sourceColumns = I(list(column_reference(frame, "group"), column_reference(frame, "precise"))),
        newColumn = "copied",
        examples = I(list(
          list(inputs = I(list("a", precise_text[[1L]])), output = precise_text[[1L]]),
          list(inputs = I(list("b", precise_text[[3L]])), output = precise_text[[3L]])
        ))
      )),
      verify = function(output, input) assert_identical(output$copied, input$precise, "By Example changed a copied nanosecond timestamp")
    )
  )
  retained_code <- catalog_generated_code
  outputs <- list()
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) {
      name <- names(cases)[[index]]
      case <- cases[[index]]
      if (is.null(case$source)) case$source <- precise_source
      kind <- case$step(case$source(), "probe")$kind
      output <- tryCatch({
        run_catalog_case(case, kind, 7100L + index, library)
        snapshot_from_latest_capture(paste(library, name, "on a precise timestamp"))
      }, error = function(error) stop(sprintf("the %s precise %s case failed: %s", library, name, conditionMessage(error)), call. = FALSE))
      if (identical(library, "base")) {
        outputs[[name]] <- output
      } else {
        assert_true(identical(canonical_frame(output), canonical_frame(outputs[[name]])),
          sprintf("%s %s on a precise timestamp differs from base", library, name))
      }
    }
    for (refusal in list(
      list(step = step_with("precise-mean", "groupBy", list(keys = I(list(list(id = "r:c:0", name = "group"))),
        aggregations = I(list(list(column = list(id = "r:c:3", name = "precise"), operation = "mean", alias = "average"))))),
        message = "R datetime columns do not support the mean aggregation"),
      list(step = step_with("precise-mean-fill", "fillMissingValues", list(column = list(id = "r:c:3", name = "precise"),
        replacement = list(kind = "mean"))), message = "The replacement is incompatible with the selected R column")
    )) {
      assign("catalog_frame", precise_source(), envir = source_environment)
      opened <- dispatch("openSession", list(sessionId = session_id(7190L), variableName = "catalog_frame", page = page_window(), library = library))
      assert_identical(opened$kind, "page", sprintf("%s precise refusal source did not open", library))
      refused <- dispatch("previewStep", list(sessionId = session_id(7190L), revision = 0L, step = refusal$step, page = page_window()))
      assert_identical(refused$message, refusal$message, sprintf("%s admitted %s on a precise timestamp", library, refusal$step$id))
      assert_identical(dispatch("closeSession", list(sessionId = session_id(7190L)))$kind, "closed", "precise refusal did not close")
      remove("catalog_frame", envir = source_environment)
    }
  }
  catalog_generated_code <<- retained_code
})


local({
  cases <- list(
    integer = list(
      source = function() data.frame(value = c(-.Machine$integer.max, -10L, -1L, 0L, 2L, 10L, .Machine$integer.max, NA_integer_)),
      step = function(frame, id) step_with(id, "conditionalColumn", list(
        column = column_reference(frame, "value"), columnType = "integer",
        predicate = list(kind = "predicate", operator = "gte", value = "10"), newColumn = "matches",
        resultType = "boolean", trueValue = TRUE, falseValue = FALSE, missingValue = NULL)),
      verify = function(output, input) assert_identical(output$matches,
        c(FALSE, FALSE, FALSE, FALSE, FALSE, TRUE, TRUE, NA), "integer Conditional Column compared decimal keys lexically")
    ),
    date = list(
      source = function() data.frame(value = as.Date(c(-366, -10, -1, 0, 2, 10, 366, NA_real_), origin = "1970-01-01")),
      step = function(frame, id) step_with(id, "conditionalColumn", list(
        column = column_reference(frame, "value"), columnType = "date",
        predicate = list(kind = "predicate", operator = "between", value = "1969-12-31", secondValue = "1970-01-03"),
        newColumn = "matches", resultType = "boolean", trueValue = TRUE, falseValue = FALSE, missingValue = NULL)),
      verify = function(output, input) assert_identical(output$matches,
        c(FALSE, FALSE, TRUE, TRUE, TRUE, FALSE, FALSE, NA), "Date Conditional Column changed inclusive epoch bounds")
    )
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) run_catalog_case(cases[[index]], "conditionalColumn", 6200L + index, library)
  }
})

# Replace edits each supported R type through its displayed text and parses the result back.
local({
  replace_step <- function(frame, id, names, find, replacement, match_case = FALSE, whole_cell = FALSE,
                           spelling = "portable", row = NULL) {
    params <- list(
      columns = I(lapply(names, function(name) column_reference(frame, name))),
      find = find, replacement = replacement, matchCase = match_case, wholeCell = whole_cell, spelling = spelling
    )
    if (!is.null(row)) params$row <- row
    step_with(id, "replaceMatches", params)
  }
  precise_source <- function() data.frame(
    precise = clock::naive_time_parse(sprintf("2026-03-29 02:30:00.%09d", 1:3), format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond"),
    instant = clock::as_sys_time(clock::naive_time_parse(sprintf("2026-03-29 02:30:00.%09d", 1:3), format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond"))
  )
  cases <- list(
    integer = list(
      step = function(frame, id) replace_step(frame, id, "whole", "2", "20", whole_cell = TRUE),
      verify = function(output, input) assert_identical(unname(output$whole), c(1L, 20L, 20L, NA_integer_, 4L, 5L), "Replace changed integer cells wrongly")
    ),
    columns = list(
      step = function(frame, id) replace_step(frame, id, c("whole", "fallback"), "5", "50", whole_cell = TRUE),
      verify = function(output, input) {
        assert_identical(unname(output$whole), c(1L, 2L, 2L, NA_integer_, 4L, 50L), "Replace missed the first column")
        assert_identical(unname(output$fallback), c(9L, 8L, 7L, 6L, 50L, 4L), "Replace missed the second column")
      }
    ),
    signedZero = list(
      step = function(frame, id) replace_step(frame, id, "number", "2.75", "-0", whole_cell = TRUE),
      verify = function(output, input) {
        assert_identical(output$number, c(1.25, 0, 0, NA, -1.2, 5.5), "Replace changed float cells wrongly")
        assert_identical(1 / output$number[2:3], c(-Inf, -Inf), "Replace lost a negative zero")
      }
    ),
    floatText = list(
      step = function(frame, id) replace_step(frame, id, "number", ".", ""),
      verify = function(output, input) assert_identical(output$number, c(125, 275, 275, NA, -12, 55), "Replace changed float text wrongly")
    ),
    boolean = list(
      step = function(frame, id) replace_step(frame, id, "flag", "true", "false", whole_cell = TRUE),
      verify = function(output, input) assert_identical(output$flag, c(FALSE, FALSE, FALSE, NA, FALSE, FALSE), "Replace changed booleans wrongly")
    ),
    date = list(
      step = function(frame, id) replace_step(frame, id, "day", "2026-01-0", "2027-02-1"),
      verify = function(output, input) assert_identical(output$day, as.Date("2027-02-11") + 0:5, "Replace changed dates wrongly")
    ),
    datetime = list(
      step = function(frame, id) replace_step(frame, id, "moment", "t12", "T00", spelling = "r"),
      verify = function(output, input) {
        expected <- input$moment
        expected[[1L]] <- as.POSIXct("2026-01-01 00:00:00", tz = "UTC")
        assert_identical(output$moment, expected, "Replace changed datetimes or their time zone wrongly")
      }
    ),
    ordered = list(
      step = function(frame, id) replace_step(frame, id, "category", "alpha", "beta", whole_cell = TRUE),
      verify = function(output, input) assert_identical(output$category, factor(
        c("zeta", "beta", "beta", NA, "zeta", "beta"), levels = levels(input$category), ordered = TRUE
      ), "Replace changed an ordered factor wrongly")
    ),
    factor = list(
      source = function() data.frame(value = factor(c("x", "y", NA, "x"))),
      step = function(frame, id) replace_step(frame, id, "value", "x", "z", whole_cell = TRUE),
      verify = function(output, input) assert_identical(output$value, factor(c("z", "y", NA, "z"), levels = c("x", "y", "z")),
        "Replace didn't add a level to an unordered factor")
    ),
    integer64 = list(
      step = function(frame, id) replace_step(frame, id, "wide", "9007199254740993", "-9223372036854775807", whole_cell = TRUE),
      verify = function(output, input) assert_identical(unname(output$wide),
        bit64::as.integer64(c("-9223372036854775807", "2", "2", NA, "4", "5")), "Replace changed integer64 cells wrongly")
    ),
    cell = list(
      step = function(frame, id) replace_step(frame, id, "text", "a", "A", row = 2L),
      verify = function(output, input) {
        expected <- input$text
        expected[[3L]] <- "gAmmA-3"
        assert_identical(output$text, expected, "Replace edited cells other than its row")
      }
    ),
    unicode = list(
      source = function() data.frame(value = c("Stra\u00dfe", "\u00c9COLE", "\u00e9cole", NA, "\u00e9t\u00e9")),
      step = function(frame, id) replace_step(frame, id, "value", "\u00e9", "e"),
      verify = function(output, input) assert_identical(output$value, c("Stra\u00dfe", "\u00c9COLE", "ecole", NA, "ete"),
        "Replace folded a non-ASCII letter")
    ),
    trailingNewline = list(
      source = function() data.frame(value = c("abc", "abc\n", "\n", NA)),
      step = function(frame, id) replace_step(frame, id, "value", "abc", "x", whole_cell = TRUE),
      verify = function(output, input) assert_identical(output$value, c("x", "abc\n", "\n", NA),
        "Whole-cell Replace matched a cell that ends with a newline")
    ),
    keyedTable = list(
      source = function() {
        value <- data.table::data.table(first = c(1L, 1L, 2L), second = c("a", "b", "a"), value = 1:3)
        data.table::setkey(value, first, second)
        value
      },
      step = function(frame, id) replace_step(frame, id, "second", "a", "z", whole_cell = TRUE),
      verify = function(output, input) {
        assert_identical(output$second, c("z", "b", "z"), "Replace changed a data.table key column wrongly")
        assert_identical(data.table::key(output), "first", "Replace did not keep the key columns before the replaced key")
      }
    ),
    precise = list(
      source = precise_source,
      step = function(frame, id) replace_step(frame, id, c("precise", "instant"), ".000000002", ".000000009", spelling = "r"),
      verify = function(output, input) {
        expected <- clock::naive_time_parse(sprintf("2026-03-29 02:30:00.%09d", c(1L, 9L, 3L)), format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond")
        assert_identical(output$precise, expected, "Replace changed a nanosecond naive time wrongly")
        assert_identical(output$instant, clock::as_sys_time(expected), "Replace changed a nanosecond instant wrongly")
      }
    )
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) {
      tryCatch(run_catalog_case(cases[[index]], "replaceMatches", 6250L + index, library),
        error = function(error) stop(sprintf("the %s %s Replace case failed: %s", library, names(cases)[[index]], conditionMessage(error)), call. = FALSE))
    }
  }

  refusals <- list(
    list(step = function(frame) replace_step(frame, "refuse", "whole", "2", "two", whole_cell = TRUE), message = "gives 'two', which isn't"),
    list(step = function(frame) replace_step(frame, "refuse", "category", "alpha", "omega", whole_cell = TRUE), message = "one of the column's categories"),
    list(step = function(frame) replace_step(frame, "refuse", "elapsed", "1", "2"), message = "Replace can't write text back into duration column 'elapsed'."),
    list(step = function(frame) replace_step(frame, "refuse", "moment", "12", "13"), message = "Python and R show 'moment' differently"),
    list(step = function(frame) replace_step(frame, "refuse", "text", "a", "b", spelling = "python"), message = "Replay it with a Python library"),
    list(step = function(frame) replace_step(frame, "refuse", "text", "a", "b", row = 6L), message = "Replace targets row 7, but the dataframe has 6 rows.")
  )
  assign("catalog_frame", catalog_source(), envir = source_environment)
  for (index in seq_along(refusals)) {
    current <- session_id(6280L + index)
    opened <- dispatch("openSession", list(sessionId = current, variableName = "catalog_frame", page = page_window()))
    assert_identical(opened$kind, "page", "the Replace refusal source did not open")
    refused <- dispatch("previewStep", list(
      sessionId = current, revision = 0L, step = refusals[[index]]$step(catalog_source()), page = page_window()
    ))
    assert_identical(refused$kind, "error", sprintf("Replace accepted a step that must fail with %s", refusals[[index]]$message))
    assert_true(grepl(refusals[[index]]$message, refused$message, fixed = TRUE),
      sprintf("Replace failed with %s instead of %s", refused$message, refusals[[index]]$message))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "the Replace refusal session did not close")
  }

  # The webview and the Python runtime read the same portability cases; R has no decimal columns.
  portability <- jsonlite::fromJSON("fixtures/replace-portability-contract.json", simplifyVector = FALSE)$cases
  portability_columns <- c(string = "text", integer = "whole", date = "day", float = "number", boolean = "flag", datetime = "moment")
  for (index in seq_along(portability)) {
    case <- portability[[index]]
    if (identical(case$type, "decimal")) next
    current <- session_id(6400L + index)
    opened <- dispatch("openSession", list(sessionId = current, variableName = "catalog_frame", page = page_window()))
    assert_identical(opened$kind, "page", "the Replace portability source did not open")
    step <- replace_step(catalog_source(), "portability", portability_columns[[case$type]], case$find, case$find,
      match_case = case$matchCase, whole_cell = case$wholeCell)
    previewed <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    label <- sprintf("the %s Replace of '%s'", case$type, case$find)
    if (isTRUE(case$portable)) {
      assert_identical(previewed$kind, "stepPreview", sprintf("%s wasn't portable in R: %s", label, paste(previewed$message, collapse = "")))
    } else {
      assert_identical(previewed$kind, "error", sprintf("%s was portable in R", label))
      assert_true(grepl("Python and R show", previewed$message, fixed = TRUE),
        sprintf("%s failed with %s instead of the portability refusal", label, previewed$message))
    }
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "the Replace portability session did not close")
  }
  remove(list = "catalog_frame", envir = source_environment)
})

# Look up columns matches every key type in every lookup format and refuses what Python refuses, with the same words.
local({
  directory <- tempfile("openwrangler-lookup-")
  dir.create(directory)
  on.exit(unlink(directory, recursive = TRUE), add = TRUE)
  write_text <- function(name, lines) {
    path <- file.path(directory, name)
    writeLines(lines, path, useBytes = TRUE)
    path
  }
  lookup_step <- function(frame, id, file, keys, columns) step_with(id, "lookupColumns", list(
    file = file,
    keys = I(lapply(names(keys), function(name) list(column = column_reference(frame, name), lookupColumn = keys[[name]]))),
    columns = I(lapply(names(columns), function(name) list(lookupColumn = name, newColumn = columns[[name]])))
  ))
  parquet <- file.path(directory, "moments.parquet")
  arrow::write_parquet(data.frame(
    day = as.Date(c("2026-01-02", "2026-01-05", "2026-01-03", "2026-01-06")),
    flag = c(FALSE, FALSE, TRUE, NA),
    wide = c(2L, 4L, 2L, 5L),
    note = c("second", "fifth", "third", "never"),
    amount = c(NaN, 5.5, 3.25, 6)
  ), parquet)
  tsv <- write_text("categories.tsv", c("category\tmeaning", "alpha\tfirst letter", "zeta\tlast letter"))
  jsonl <- write_text("words.jsonl", c('{"text": "BETA-2", "hit": 1}', '{"text": "beta-2", "hit": 2}', '{"text": " Alpha-1", "hit": 3}'))
  eight <- local({
    rows <- 300L
    multipliers <- c(1L, 7L, 11L, 13L, 17L, 19L, 23L, 29L)
    parts <- lapply(multipliers, function(multiplier) as.integer(((seq_len(rows) - 1L) * multiplier) %% rows))
    names(parts) <- paste0("k", 0:7)
    frame <- as.data.frame(parts)
    lines <- c(paste(c(names(frame), "row"), collapse = ","), vapply(seq_len(rows), function(row) {
      paste(c(unlist(frame[row, ], use.names = FALSE), row - 1L), collapse = ",")
    }, character(1L)))
    list(frame = frame[rev(seq_len(rows)), , drop = FALSE], file = write_text("eight.csv", lines))
  })
  cases <- list(
    composite = list(
      step = function(frame, id) lookup_step(frame, id, list(path = parquet, format = "parquet"),
        c(day = "day", flag = "flag", wide = "wide"), c(note = "day note", amount = "day amount")),
      verify = function(output, input) {
        assert_identical(output[["day note"]], c(NA, "second", "third", NA, "fifth", NA), "Look up columns matched composite keys wrongly")
        assert_identical(output[["day amount"]], c(NA, NaN, 3.25, NA, 5.5, NA), "Look up columns lost a NaN or a missing value")
      }
    ),
    factor = list(
      step = function(frame, id) lookup_step(frame, id, list(path = tsv, format = "tsv"), c(category = "category"), c(meaning = "meaning")),
      verify = function(output, input) assert_identical(output$meaning,
        c("last letter", "first letter", "first letter", NA, "last letter", NA), "Look up columns matched factor labels wrongly")
    ),
    exactText = list(
      step = function(frame, id) lookup_step(frame, id, list(path = jsonl, format = "jsonl"), c(text = "text"), c(hit = "hit")),
      verify = function(output, input) assert_identical(output$hit, c(NA, 1L, NA, NA, NA, 2L), "Look up columns matched text inexactly")
    ),
    eightParts = list(
      source = function() eight$frame,
      step = function(frame, id) lookup_step(frame, id, list(path = eight$file, format = "csv"),
        stats::setNames(paste0("k", 0:7), paste0("k", 0:7)), c(row = "row")),
      verify = function(output, input) assert_identical(output$row, rev(seq_len(300L)) - 1L, "Look up columns mismatched an eight-part key")
    )
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) {
      tryCatch(run_catalog_case(cases[[index]], "lookupColumns", 6400L + index, library),
        error = function(error) stop(sprintf("the %s %s lookup case failed: %s", library, names(cases)[[index]], conditionMessage(error)), call. = FALSE))
    }
  }

  repeated <- write_text("repeated.csv", c("group,label", "a,first", "b,other", "a,second"))
  nested <- write_text("nested.jsonl", c('{"group": "a", "tags": [1, 2]}'))
  groups <- list(path = catalog_lookup_file, format = "csv")
  refusals <- list(
    list(step = function(frame) lookup_step(frame, "refuse", list(path = repeated, format = "csv"), c(group = "group"), c(label = "label")),
      message = "The lookup file has more than one row where group = \"a\". Each key must match at most one row."),
    list(step = function(frame) lookup_step(frame, "refuse", groups, c(group = "missing"), c(label = "label")),
      message = "The lookup file has no column named 'missing'."),
    list(step = function(frame) lookup_step(frame, "refuse", groups, c(whole = "group"), c(label = "label")),
      message = "Can't match 'whole' (integer) with lookup column 'group' (text). Key columns must have the same type."),
    list(step = function(frame) lookup_step(frame, "refuse", groups, c(number = "group"), c(label = "label")),
      message = "Look up columns can match text, integer, Boolean or date keys, not float column 'number'."),
    list(step = function(frame) lookup_step(frame, "refuse", groups, c(group = "group"), c(label = "TEXT")),
      message = "Look up columns would add 'TEXT', but the data already has a column named 'text'."),
    list(step = function(frame) lookup_step(frame, "refuse", groups, c(group = "group"), c(label = "text")),
      message = "lookupColumns.columns[0].newColumn collides with an existing column: text"),
    # Native R readers take only flat scalar files, so nested lookup columns never reach the step.
    list(step = function(frame) lookup_step(frame, "refuse", list(path = nested, format = "jsonl"), c(group = "group"), c(tags = "tag list")),
      message = sprintf("Couldn't read the lookup file '%s': JSONL line 1 contains nested values", nested)),
    list(step = function(frame) lookup_step(frame, "refuse", list(path = file.path(directory, "gone.csv"), format = "csv"), c(group = "group"), c(label = "label")),
      message = sprintf("Couldn't read the lookup file '%1$s': cannot open file '%1$s': No such file or directory", file.path(directory, "gone.csv")))
  )
  assign("catalog_frame", catalog_source(), envir = source_environment)
  for (index in seq_along(refusals)) {
    current <- session_id(6420L + index)
    opened <- dispatch("openSession", list(sessionId = current, variableName = "catalog_frame", page = page_window()))
    assert_identical(opened$kind, "page", "the lookup refusal source did not open")
    refused <- dispatch("previewStep", list(
      sessionId = current, revision = 0L, step = refusals[[index]]$step(catalog_source()), page = page_window()
    ))
    assert_identical(refused$kind, "error", sprintf("Look up columns accepted a step that must fail with %s", refusals[[index]]$message))
    assert_true(startsWith(refused$message, refusals[[index]]$message),
      sprintf("Look up columns failed with %s instead of %s", refused$message, refusals[[index]]$message))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "the lookup refusal session did not close")
  }

  current <- session_id(6440L)
  opened <- dispatch("openSession", list(sessionId = current, variableName = "catalog_frame", page = page_window()))
  assert_identical(opened$kind, "page", "the lookup description source did not open")
  described <- dispatch("describeLookupFile", list(sessionId = current, file = list(path = parquet, format = "parquet")))
  assert_identical(described$kind, "lookupFileDescribed", "the lookup file was not described")
  assert_identical(described$rowCount, 4L, "the lookup description miscounted rows")
  assert_identical(
    vapply(described$columns, function(column) paste(column$name, column$rawType, column$type), character(1L)),
    c("day Date date", "flag logical boolean", "wide integer integer", "note character string", "amount double float"),
    "the lookup description changed names or types"
  )
  malformed <- dispatch("describeLookupFile", list(sessionId = current, file = list(path = "relative.csv", format = "csv")))
  assert_identical(malformed$message, "request.payload.file.path must be absolute.", "a relative lookup path was described")
  wide_lookup <- write_text("wide.csv", c(paste0("c", seq_len(2049L), collapse = ","), paste(seq_len(2049L), collapse = ",")))
  wide <- dispatch("describeLookupFile", list(sessionId = current, file = list(path = wide_lookup, format = "csv")))
  assert_true(
    endsWith(wide$message, "wide.csv': The file has 2,049 columns, more than the 2,048 that Open Wrangler reads in R."),
    sprintf("a lookup file wider than the column limit failed with %s", wide$message)
  )

  # A changed lookup file is read again rather than served from the session's copy.
  changing <- write_text("changing.csv", c("group,label", "a,before"))
  step <- lookup_step(catalog_source(), "changing", list(path = changing, format = "csv"), c(group = "group"), c(label = "label"))
  revision <- 0L
  labels <- function() {
    latest_capture <<- NULL
    preview <- dispatch("previewStep", list(sessionId = current, revision = revision, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", "the changing lookup did not preview")
    output <- snapshot_from_latest_capture("changing lookup")
    discarded <- dispatch("discardDraft", list(sessionId = current, revision = preview$revision, page = page_window()))
    assert_identical(discarded$action, "discard", "the changing lookup draft did not discard")
    revision <<- discarded$revision
    output$label
  }
  assert_identical(labels()[2:3], c("before", "before"), "the first lookup read was wrong")
  writeLines(c("group,label", "a,after the change"), changing)
  assert_identical(labels()[2:3], c("after the change", "after the change"), "a changed lookup file was served from the old copy")
  assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "the lookup description session did not close")
  remove(list = "catalog_frame", envir = source_environment)
})

local({
  verify_bound_result <- function(output, expected) {
    assert_frame_identical(names(output), names(expected), "integer64 bound changed column names or encodings")
    assert_frame_identical(class(output), class(expected), "integer64 bound changed dataframe classes")
    assert_frame_identical(.row_names_info(output, 0L), .row_names_info(expected, 0L), "integer64 bound changed row names")
    assert_frame_identical(sort(names(attributes(output))), sort(names(attributes(expected))),
      "integer64 bound changed dataframe attribute names")
    for (index in seq_along(expected)) assert_frame_identical(output[[index]], expected[[index]],
      "integer64 bound changed values, exact bits or column metadata")
  }
  source <- function() data.frame(key = 1:8, value = bit64::as.integer64(c(
    "-9223372036854775807", "-9223372036854775806", "-1", "0", "1",
    "9223372036854775806", "9223372036854775807", NA_character_)))
  cases <- list(
    filterRows = list(source = source,
      step = function(frame, id) step_with(id, "filterRows", list(filterModel = list(filters = I(list(
        list(column = column_reference(frame, "value"), type = "integer", predicates = I(list(
          list(kind = "predicate", operator = "between", value = "-9223372036854775808", secondValue = "9223372036854775807"))))
      )), sort = I(list())))),
      verify = function(output, input) verify_bound_result(output, input[1:7, , drop = FALSE])),
    conditionalColumn = list(source = source,
      step = function(frame, id) step_with(id, "conditionalColumn", list(
        column = column_reference(frame, "value"), columnType = "integer",
        predicate = list(kind = "predicate", operator = "gt", value = "-9223372036854775808"), newColumn = "matches",
        resultType = "boolean", trueValue = TRUE, falseValue = FALSE, missingValue = NULL)),
      verify = function(output, input) {
        expected <- input; expected$matches <- c(rep(TRUE, 7L), NA)
        verify_bound_result(output, expected)
      })
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) run_catalog_case(cases[[index]], names(cases)[[index]], 6300L + index, library)
  }
})

local({
  previous_locale <- Sys.getlocale("LC_CTYPE")
  on.exit(Sys.setlocale("LC_CTYPE", previous_locale), add = TRUE)
  assert_identical(Sys.setlocale("LC_CTYPE", "C"), "C", "comparison catalog could not select the C locale")
  unmarked <- "CAF\u00c9"; Encoding(unmarked) <- "unknown"
  unused <- paste0("unused-", unmarked); Encoding(unused) <- "unknown"
  comparison_source <- function() {
    category <- structure(c(1L, 2L, NA_integer_, 1L, 3L),
      levels = c(unmarked, "drop", "Alpha", unused), class = "factor")
    ordinal <- category; class(ordinal) <- c("ordered", "factor")
    data.table::data.table(category = category, ordinal = ordinal, text = as.character(category), row_id = 1:5)
  }
  verify_comparison_result <- function(output, expected) {
    assert_identical(class(output), class(expected), "comparison changed dataframe classes")
    assert_identical(names(output), names(expected), "comparison changed column names")
    assert_identical(row.names(output), row.names(expected), "comparison changed row names")
    for (name in names(expected)) assert_frame_identical(output[[name]], expected[[name]],
      "comparison changed values, factor classes, codes or encodings")
  }
  cases <- list(
    character_values = list(source = comparison_source,
      step = function(frame, id) step_with(id, "filterRows", list(filterModel = list(filters = I(list(
        list(column = column_reference(frame, "text"), type = "string", predicates = I(list()),
          valueFilter = list(kind = "values", selectedValues = I(list("CAF\u00c9")), includeNulls = TRUE, includeNaN = FALSE))
      )), sort = I(list())))),
      verify = function(output, input) verify_comparison_result(output, input[c(1L, 3L, 4L)])),
    predicates = list(source = comparison_source,
      step = function(frame, id) step_with(id, "filterRows", list(filterModel = list(filters = I(list(
        list(column = column_reference(frame, "category"), type = "string", predicates = I(list(
          list(kind = "predicate", operator = "contains", value = "af\u00c9")))),
        list(column = column_reference(frame, "ordinal"), type = "string", predicates = I(list()),
          valueFilter = list(kind = "values", selectedValues = I(list("CAF\u00c9")), includeNulls = TRUE, includeNaN = FALSE))
      )), sort = I(list())))),
      verify = function(output, input) verify_comparison_result(output, input[c(1L, 4L)])),
    conditional = list(source = comparison_source,
      step = function(frame, id) step_with(id, "conditionalColumn", list(
        column = column_reference(frame, "ordinal"), columnType = "string",
        predicate = list(kind = "predicate", operator = "equals", value = "CAF\u00c9"), newColumn = "matches",
        resultType = "boolean", trueValue = TRUE, falseValue = FALSE, missingValue = NULL)),
      verify = function(output, input) {
        expected <- data.table::copy(input); expected$matches <- c(TRUE, FALSE, NA, TRUE, FALSE)
        verify_comparison_result(output, expected)
      })
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    for (index in seq_along(cases)) {
      kind <- if (names(cases)[[index]] == "conditional") "conditionalColumn" else "filterRows"
      run_catalog_case(cases[[index]], kind, 6000L + index, library)
      if (library == "base") for (empty in c(FALSE, TRUE)) {
        replay <- new.env(parent = baseenv())
        replay$catalog_frame <- comparison_source()
        if (empty) replay$catalog_frame <- replay$catalog_frame[0L] else {
          replay$catalog_frame$category[] <- NA
          replay$catalog_frame$ordinal[] <- NA
          replay$catalog_frame$text[] <- NA_character_
        }
        before <- frame_bytes(replay$catalog_frame)
        expected <- if (kind == "conditionalColumn") data.table::copy(replay$catalog_frame) else {
          replay$catalog_frame[if (names(cases)[[index]] == "predicates") integer() else seq_len(nrow(replay$catalog_frame))]
        }
        if (kind == "conditionalColumn") expected$matches <- rep(NA, nrow(expected))
        eval(parse(text = catalog_generated_code[[kind]]), replay)
        assert_frame_identical(replay$open_wrangler_result, expected,
          "generated empty or all-missing comparisons changed results or factor metadata")
        assert_identical(frame_bytes(replay$catalog_frame), before,
          "generated empty or all-missing comparison changed source encodings")
      }
    }
  }
})

# Exercise each fill-mode compiler branch across selected libraries.
selected_fill_cases <- list(
  fallback = list(
    step = function(frame, id) step_with(id, "fillMissingValues", list(
      column = column_reference(frame, "whole"), replacement = list(
        kind = "fallbackColumns", columns = I(list(column_reference(frame, "fallback")))
      )
    )),
    verify = function(output, input) assert_identical(output$whole,
      c(1L, 2L, 2L, 6L, 4L, 5L), "selected fallback fill changed values or retained data.frame output element names")
  ),
  directional = list(
    step = function(frame, id) step_with(id, "fillMissingValues", list(
      column = column_reference(frame, "whole"), replacement = list(
        kind = "directional", direction = "forward", orderBy = I(list(list(
          column = column_reference(frame, "wide"), direction = "asc", nulls = "last"
        )))
      )
    )),
    verify = function(output, input) assert_identical(unname(output$whole),
      c(1L, 2L, 2L, 1L, 4L, 5L), "selected directional fill lost integer64 ordering")
  ),
  grouped = list(
    source = function() {
      frame <- catalog_source()
      frame$wide <- bit64::as.integer64(c("9007199254740993", "2", "2", "2", "4", "5"))
      frame
    },
    step = function(frame, id) step_with(id, "fillMissingValues", list(
      column = column_reference(frame, "number"), replacement = list(
        kind = "groupedStatistic", statistic = "mean", keys = I(list(column_reference(frame, "wide")))
      )
    )),
    verify = function(output, input) assert_identical(output$number,
      c(1.25, 2.75, 2.75, 2.75, -1.2, 5.5), "selected grouped fill lost integer64 groups")
  ),
  interpolation = list(
    source = function() {
      frame <- catalog_source()
      frame$number <- c(0, 2, NA_real_, 6, 8, 10)
      frame
    },
    step = function(frame, id) step_with(id, "fillMissingValues", list(
      column = column_reference(frame, "number"), replacement = list(
        kind = "linearInterpolation", coordinate = column_reference(frame, "fallback")
      )
    )),
    verify = function(output, input) assert_identical(output$number,
      c(0, 2, 4, 6, 8, 10), "selected interpolation changed ordered coordinate values")
  )
)
for (library in c("dplyr", "data.table", "collapse")) {
  for (index in seq_along(selected_fill_cases)) {
    tryCatch(run_catalog_case(selected_fill_cases[[index]], "fillMissingValues", index, library),
      error = function(error) stop(sprintf("the %s %s fill case failed: %s", library,
        names(selected_fill_cases)[[index]], conditionMessage(error)), call. = FALSE))
  }
}

assert_true(
  all(vapply(catalog_generated_code, function(code) {
    is.character(code) && length(code) == 1L && nchar(code, type = "bytes") > 0L
  }, logical(1L))),
  "one or more catalog operations lacked executable generated code"
)

scale_edge_cases <- list(
  overflowing = list(values = c(-1e308, 0, 1e308), expected = c(0, 0.5, 1)),
  asymmetric = list(
    values = c(-.Machine$double.xmax / 2, 0, .Machine$double.xmax),
    expected = c(0, 1 / 3, 1)
  ),
  same_sign = list(values = c(-1e308, -7.5e307, -5e307), expected = c(0, 0.5, 1)),
  subnormal = list(values = c(0, 2^-1074, 2^-1073), expected = c(0, 0.5, 1)),
  constant = list(values = rep(.Machine$double.xmax, 3), expected = c(0, 0, 0))
)
for (case_name in names(scale_edge_cases)) {
  case <- scale_edge_cases[[case_name]]
  input <- catalog_source()
  input$number <- c(case$values, NA_real_, NaN, Inf)
  before <- frame_bytes(input)
  live <- openwrangler_r_frame_contract$min_max_scale_column_at(input, 4L, "number", "scaled number")
  expected <- c(case$expected, NA_real_, NA_real_, NA_real_)
  assert_true(
    isTRUE(all.equal(live[["scaled number"]], expected, tolerance = .Machine$double.eps)),
    sprintf("live Min-max Scale lost %s values", case_name)
  )
  generated_environment <- new.env(parent = baseenv())
  generated_environment$catalog_frame <- unserialize(before)
  eval(parse(text = catalog_generated_code$minMaxScale), envir = generated_environment)
  assert_frame_identical(
    generated_environment$open_wrangler_result, live,
    sprintf("generated Min-max Scale diverged for %s values", case_name)
  )
  assert_identical(frame_bytes(input), before, "live Min-max Scale mutated its numeric source")
  assert_identical(
    frame_bytes(generated_environment$catalog_frame), before,
    "generated Min-max Scale mutated its numeric source"
  )
}

local({
previous_options <- options(scipen = -9, digits = 3)
on.exit(options(previous_options), add = TRUE)
round_special_values <- c(0, -0, 2^-1074, -2^-1074, NA_real_, NaN, Inf, -Inf)
# Hexadecimal inputs pin midpoint neighbors independently of native decimal parsing.
round_edge_cases <- list(
  overflow = list(
    digits = -308,
    values = c(0x1.ab36d48e1acefp+1023, 0x1.ab36d48e1acf0p+1023, 0x1.ab36d48e1acf1p+1023,
      .Machine$double.xmax, -.Machine$double.xmax),
    expected = c(1e308, Inf, Inf, Inf, -Inf)
  ),
  midpoint_neighbors = list(
    digits = -23,
    values = c(0x1.52d02c7e14af6p+75, 0x1.52d02c7e14af7p+75,
      -0x1.52d02c7e14af6p+75, -0x1.52d02c7e14af7p+75),
    expected = c(0, 1e23, -0, -1e23)
  ),
  coarse_midpoint = list(digits = -100,
    values = c(0x1.249ad2594c37dp+331, -0x1.249ad2594c37dp+331), expected = c(1e100, -1e100)),
  wide_quotient = list(digits = -23, values = 0x1.52d02c7e14af7p+129, expected = 9.007199254740993e38),
  coarse_masks = list(digits = -100, values = round_special_values,
    expected = c(0, -0, 0, -0, NA_real_, NaN, Inf, -Inf)),
  zero_endpoint = list(digits = -309, values = c(.Machine$double.xmax, -.Machine$double.xmax), expected = c(0, -0)),
  large_positive = list(digits = 2^32, values = c(2.675, round_special_values), expected = c(2.675, round_special_values)),
  large_negative = list(digits = -2^32, values = round_special_values,
    expected = c(0, -0, 0, -0, NA_real_, NaN, Inf, -Inf)),
  integer_values = list(digits = -23, values = c(-1L, 0L, 1L, NA_integer_), expected = c(-0, 0, 0, NA_real_)),
  integer_empty = list(digits = -23, values = integer(), expected = numeric()),
  integer_missing = list(digits = -23, values = c(NA_integer_, NA_integer_), expected = c(NA_real_, NA_real_)),
  integer64_positive = list(digits = 2^32,
    values = bit64::as.integer64(c("9223372036854775807", "-9007199254740993", NA)),
    expected = bit64::as.integer64(c("9223372036854775807", "-9007199254740993", NA))),
  integer64_negative = list(digits = -2^32,
    values = bit64::as.integer64(c("9223372036854775807", "-9007199254740993", NA)),
    expected = bit64::as.integer64(c("0", "0", NA)))
)
for (index in seq_along(round_edge_cases)) {
  case_name <- names(round_edge_cases)[[index]]
  case <- round_edge_cases[[index]]
  input <- data.frame(value = case$values, marker = seq_along(case$values))
  before <- frame_bytes(input)
  output_name <- if (index %% 2L) "rounded" else "value"
  source_environment$round_edge_frame <- input
  current_session <- session_id(2000L + index)
  assert_identical(dispatch("openSession", list(
    sessionId = current_session, variableName = "round_edge_frame", page = page_window()
  ))$kind, "page", paste("Round did not open", case_name))
  latest_capture <<- NULL
  preview <- dispatch("previewStep", list(
    sessionId = current_session, revision = 0L,
    step = step_with(paste0("round-", case_name), "roundNumber", list(
      column = column_reference(input, "value"), decimals = case$digits, newColumn = output_name
    )), page = page_window()
  ))
  assert_identical(preview$kind, "stepPreview", paste("Round did not preview", case_name, preview$message))
  live <- snapshot_from_latest_capture(paste("Round", case_name))
  assert_identical(unname(live[[output_name]]), case$expected, paste("Round changed", case_name))
  if (!inherits(case$expected, "integer64")) {
    zeros <- !is.na(case$expected) & case$expected == 0
    assert_identical(1 / unname(live[[output_name]])[zeros], 1 / case$expected[zeros], paste("Round lost zero signs for", case_name))
  }
  assert_identical(live$marker, input$marker, "Round changed an unrelated column")
  generated_environment <- new.env(parent = baseenv())
  generated_environment$round_edge_frame <- unserialize(before)
  eval(parse(text = preview$code), envir = generated_environment)
  assert_frame_identical(generated_environment$open_wrangler_result, live, paste("generated Round diverged for", case_name))
  assert_identical(frame_bytes(source_environment$round_edge_frame), before, "live Round mutated its source")
  assert_identical(frame_bytes(generated_environment$round_edge_frame), before, "generated Round mutated its source")
  assert_identical(dispatch("closeSession", list(sessionId = current_session))$kind, "closed", "Round did not close")
}
remove("round_edge_frame", envir = source_environment)
})

assert_true(
  grepl("intToUtf8(c(", catalog_generated_code$stripText, fixed = TRUE) &&
    grepl("multiple = FALSE", catalog_generated_code$stripText, fixed = TRUE),
  "generated default Strip Text did not use its parse-safe Unicode-scalar representation"
)

# R rejects one source literal that mixes octal/hex escapes with Unicode
# escapes. Prove the same scalar-vector representation for an explicit set
# spanning a C0 separator and Unicode next-line, not only the default set.
mixed_strip_characters <- intToUtf8(c(0x1cL, 0x85L))
source_environment$complete_mixed_strip <- data.frame(
  text = c(
    paste0(mixed_strip_characters, "alpha", mixed_strip_characters),
    paste0("beta", intToUtf8(0x1cL)),
    NA_character_
  ),
  check.names = FALSE,
  row.names = c("mixed-a", "mixed-b", "mixed-c")
)
mixed_strip_before <- serialize(source_environment$complete_mixed_strip, NULL, version = 3L)
mixed_strip_session <- "00001999-1999-4199-8199-000000001999"
invisible(dispatch("openSession", list(
  sessionId = mixed_strip_session,
  variableName = "complete_mixed_strip",
  page = page_window()
)))
latest_capture <- NULL
mixed_strip_preview <- dispatch("previewStep", list(
  sessionId = mixed_strip_session,
  revision = 0L,
  step = step_with("complete-mixed-strip", "stripText", list(
    column = list(id = "r:c:0", name = "text"),
    characters = mixed_strip_characters,
    newColumn = "stripped"
  )),
  page = page_window()
))
assert_identical(mixed_strip_preview$kind, "stepPreview", "explicit mixed-control Strip Text did not preview")
mixed_strip_live <- snapshot_from_latest_capture("explicit mixed-control Strip Text")
assert_identical(
  mixed_strip_live$stripped,
  c("alpha", "beta", NA_character_),
  "live explicit mixed-control Strip Text changed code-point semantics"
)
mixed_strip_apply <- dispatch("applyDraft", list(
  sessionId = mixed_strip_session,
  revision = mixed_strip_preview$revision,
  page = page_window()
))
assert_true(
  grepl("intToUtf8(c(28L, 133L), multiple = FALSE)", mixed_strip_apply$code, fixed = TRUE),
  "generated explicit mixed-control Strip Text did not emit exact code points"
)
mixed_strip_generated_environment <- new.env(parent = baseenv())
mixed_strip_generated_environment$complete_mixed_strip <- unserialize(mixed_strip_before)
eval(parse(text = mixed_strip_apply$code, keep.source = FALSE), envir = mixed_strip_generated_environment)
assert_frame_identical(
  mixed_strip_generated_environment$open_wrangler_result,
  mixed_strip_live,
  "generated explicit mixed-control Strip Text diverged from live"
)
assert_identical(
  serialize(source_environment$complete_mixed_strip, NULL, version = 3L),
  mixed_strip_before,
  "live explicit mixed-control Strip Text mutated source"
)
assert_identical(
  serialize(mixed_strip_generated_environment$complete_mixed_strip, NULL, version = 3L),
  mixed_strip_before,
  "generated explicit mixed-control Strip Text mutated source"
)
assert_identical(
  dispatch("closeSession", list(sessionId = mixed_strip_session))$kind,
  "closed",
  "the explicit mixed-control Strip Text session did not close"
)
remove("complete_mixed_strip", envir = source_environment)

# Six canonical dataframe families, supported column attributes, explicit row
# names, data.table keys, and per-element names must survive both execution
# paths. collapse q* constructors intentionally canonicalize to the same three
# public flavors, so exact classes also guard family normalization.
flavor_base <- function() {
  value <- data.frame(
    id = c(2L, 1L, 3L),
    value = c(20L, 10L, 30L),
    category = ordered(c("high", "low", "high"), levels = c("low", "high", "unused")),
    day = as.Date(c("2026-04-02", "2026-04-01", "2026-04-03")),
    moment = as.POSIXct(
      c("2026-04-02 12:00:00", "2026-04-01 12:00:00", "2026-04-03 12:00:00"),
      tz = "UTC"
    ),
    elapsed = as.difftime(c(2, 1, 3), units = "hours"),
    wide = bit64::as.integer64(c("9007199254740993", "1", "3")),
    check.names = FALSE,
    row.names = c("flavor-two", "flavor-one", "flavor-three")
  )
  value <- set_column_element_names(
    value, 2L, c("value-two", "value-one", "value-three"), "base flavor value"
  )
  value <- set_column_element_names(
    value, 3L, c("category-two", "category-one", "category-three"), "base flavor category"
  )
  value
}

base_flavor_source <- flavor_base()
tibble_flavor_source <- tibble::as_tibble(flavor_base(), .name_repair = "minimal")
tibble_flavor_source <- set_column_element_names(
  tibble_flavor_source, 2L, c("value-two", "value-one", "value-three"), "tibble flavor value"
)
tibble_flavor_source <- set_column_element_names(
  tibble_flavor_source, 3L, c("category-two", "category-one", "category-three"), "tibble flavor category"
)
table_flavor_source <- data.table::as.data.table(flavor_base())
data.table::setkey(table_flavor_source, id)
table_flavor_source <- set_column_element_names(
  table_flavor_source, 2L, c("value-one", "value-two", "value-three"), "data.table flavor value"
)
table_flavor_source <- set_column_element_names(
  table_flavor_source, 3L, c("category-one", "category-two", "category-three"), "data.table flavor category"
)
qdf_flavor_source <- collapse::qDF(flavor_base())
qdf_flavor_source <- set_column_element_names(
  qdf_flavor_source, 2L, c("value-two", "value-one", "value-three"), "qDF flavor value"
)
qdf_flavor_source <- set_column_element_names(
  qdf_flavor_source, 3L, c("category-two", "category-one", "category-three"), "qDF flavor category"
)
qtbl_flavor_source <- collapse::qTBL(flavor_base())
qtbl_flavor_source <- set_column_element_names(
  qtbl_flavor_source, 2L, c("value-two", "value-one", "value-three"), "qTBL flavor value"
)
qtbl_flavor_source <- set_column_element_names(
  qtbl_flavor_source, 3L, c("category-two", "category-one", "category-three"), "qTBL flavor category"
)
qdt_flavor_source <- collapse::qDT(flavor_base())
data.table::setkey(qdt_flavor_source, id)
qdt_flavor_source <- set_column_element_names(
  qdt_flavor_source, 2L, c("value-one", "value-two", "value-three"), "qDT flavor value"
)
qdt_flavor_source <- set_column_element_names(
  qdt_flavor_source, 3L, c("category-one", "category-two", "category-three"), "qDT flavor category"
)

flavor_cases <- list(
  list(label = "base data.frame", value = base_flavor_source, flavor = "r.data.frame", row_names = "explicit"),
  list(label = "tibble", value = tibble_flavor_source, flavor = "r.tibble", row_names = "positional"),
  list(label = "data.table", value = table_flavor_source, flavor = "r.data.table", row_names = "positional"),
  list(label = "collapse qDF", value = qdf_flavor_source, flavor = "r.data.frame", row_names = "explicit"),
  list(label = "collapse qTBL", value = qtbl_flavor_source, flavor = "r.tibble", row_names = "positional"),
  list(label = "collapse qDT", value = qdt_flavor_source, flavor = "r.data.table", row_names = "positional")
)

for (index in seq_along(flavor_cases)) {
  case <- flavor_cases[[index]]
  variable_name <- paste0("complete_flavor_", index)
  current_session <- sprintf("%08d-1111-4111-8111-%012d", index, index)
  if (identical(case$flavor, "r.data.table")) {
    expected_ids <- c(1L, 2L, 3L)
    expected_names <- c("value-one", "value-two", "value-three")
    expected_category_names <- c("category-one", "category-two", "category-three")
  } else {
    expected_ids <- c(2L, 1L, 3L)
    expected_names <- c("value-two", "value-one", "value-three")
    expected_category_names <- c("category-two", "category-one", "category-three")
  }
  assert_identical(case$value$id, expected_ids, paste(case$label, "fixture changed row order before dispatch"))
  assert_identical(
    attr(.subset2(case$value, 2L), "names", exact = TRUE),
    expected_names,
    paste(case$label, "value fixture lost exact element names before dispatch")
  )
  assert_identical(
    attr(.subset2(case$value, 3L), "names", exact = TRUE),
    expected_category_names,
    paste(case$label, "category fixture lost exact element names before dispatch")
  )
  assign(variable_name, case$value, envir = source_environment)
  source_before <- serialize(case$value, NULL, version = 3L)
  opened <- dispatch("openSession", list(
    sessionId = current_session,
    variableName = variable_name,
    page = page_window()
  ))
  assert_identical(opened$page$dataframeFlavor, case$flavor, paste(case$label, "opened with the wrong flavor"))
  assert_identical(opened$page$frameSemantics$rowNames, case$row_names, paste(case$label, "changed row-name semantics"))
  expected_names_code <- paste(deparse(expected_names), collapse = "")
  expected_category_names_code <- paste(deparse(expected_category_names), collapse = "")
  code <- paste(
    ".ow_input_names <- base::attr(base::.subset2(df, 2L), \"names\", exact = TRUE)",
    ".ow_category_names <- base::attr(base::.subset2(df, 3L), \"names\", exact = TRUE)",
    sprintf("if (!base::identical(.ow_input_names, %s)) base::stop(\"live flavor input lost element names\")", expected_names_code),
    sprintf(
      "if (!base::identical(.ow_category_names, %s)) base::stop(\"live flavor input lost category element names\")",
      expected_category_names_code
    ),
    "result <- df",
    "result$value_plus_one <- result$value + 1L",
    "if (base::inherits(result, \"data.table\")) data.table::setattr(base::.subset2(result, 2L), \"names\", .ow_input_names)",
    "if (base::inherits(result, \"data.table\")) data.table::setattr(base::.subset2(result, 3L), \"names\", .ow_category_names)",
    sep = "\n"
  )
  step <- step_with(paste0("complete-flavor-step-", index), "customCode", list(code = code))
  latest_capture <- NULL
  preview <- dispatch("previewStep", list(
    sessionId = current_session,
    revision = 0L,
    step = step,
    page = page_window()
  ))
  assert_identical(
    preview$kind,
    "stepPreview",
    paste(case$label, "Custom Code did not preview:", if (is.null(preview$message)) "no diagnostic" else preview$message)
  )
  live_output <- snapshot_from_latest_capture(paste(case$label, "Custom Code"))
  assert_identical(class(live_output), class(case$value), paste(case$label, "changed its canonical classes"))
  assert_identical(
    attr(.subset2(live_output, 2L), "names", exact = TRUE),
    expected_names,
    paste(case$label, "lost live element names")
  )
  assert_identical(class(live_output$category), c("ordered", "factor"), paste(case$label, "lost factor classes"))
  assert_identical(
    attr(live_output$category, "levels", exact = TRUE),
    c("low", "high", "unused"),
    paste(case$label, "lost factor levels")
  )
  assert_identical(
    attr(.subset2(live_output, 3L), "names", exact = TRUE),
    expected_category_names,
    paste(case$label, "lost category element names")
  )
  assert_identical(attr(live_output$moment, "tzone", exact = TRUE), "UTC", paste(case$label, "lost timezone metadata"))
  assert_identical(attr(live_output$elapsed, "units", exact = TRUE), "hours", paste(case$label, "lost duration units"))
  assert_identical(class(live_output$wide), "integer64", paste(case$label, "lost integer64 semantics"))
  if (identical(case$flavor, "r.data.table")) {
    assert_identical(data.table::key(live_output), "id", paste(case$label, "lost its data.table key"))
    assert_identical(preview$page$frameSemantics$keyColumnIds, list("r:c:0"), paste(case$label, "changed its key identity"))
  }
  applied <- dispatch("applyDraft", list(
    sessionId = current_session,
    revision = preview$revision,
    page = page_window()
  ))
  generated_environment <- new.env(parent = baseenv())
  assign(variable_name, unserialize(source_before), envir = generated_environment)
  generated_before <- serialize(get(variable_name, envir = generated_environment), NULL, version = 3L)
  eval(parse(text = applied$code, keep.source = FALSE), envir = generated_environment)
  generated_output <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_frame_identical(generated_output, live_output, paste(case$label, "generated output diverged"))
  assert_identical(
    serialize(get(variable_name, envir = source_environment), NULL, version = 3L),
    source_before,
    paste(case$label, "live execution mutated its source")
  )
  assert_identical(
    serialize(get(variable_name, envir = generated_environment), NULL, version = 3L),
    generated_before,
    paste(case$label, "generated execution mutated its source")
  )
  assert_identical(
    dispatch("closeSession", list(sessionId = current_session))$kind,
    "closed",
    paste(case$label, "did not close")
  )
  remove(list = variable_name, envir = source_environment)
}

# Ordinary data.table transformations follow native copy semantics for column
# element names. Clone and Custom Code explicitly preserve that inert metadata.
run_metadata_plan <- function(input, steps, label, index, library = "base") {
  variable_name <- "metadata_frame"
  current_session <- session_id(3000L + index)
  source_before <- frame_bytes(input)
  assign(variable_name, input, envir = source_environment)
  opened <- dispatch("openSession", list(
    sessionId = current_session, variableName = variable_name, library = library, page = page_window()
  ))
  assert_identical(opened$kind, "page", paste(label, "did not open"))
  revision <- 0L
  for (step in steps) {
    latest_capture <<- NULL
    preview <- dispatch("previewStep", list(
      sessionId = current_session, revision = revision, step = step, page = page_window()
    ))
    assert_identical(preview$kind, "stepPreview", paste(label, "did not preview", preview$message))
    live_output <- snapshot_from_latest_capture(label)
    generated_environment <- new.env(parent = baseenv())
    assign(variable_name, unserialize(source_before), envir = generated_environment)
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated_environment)
    assert_frame_identical(
      generated_environment$open_wrangler_result, live_output,
      paste(label, step$kind, "generated metadata diverged from live")
    )
    assert_identical(
      frame_bytes(get(variable_name, envir = source_environment)), source_before,
      paste(label, "live execution mutated source")
    )
    assert_identical(
      frame_bytes(get(variable_name, envir = generated_environment)), source_before,
      paste(label, "generated execution mutated source")
    )
    applied <- dispatch("applyDraft", list(
      sessionId = current_session, revision = preview$revision, page = page_window()
    ))
    assert_identical(applied$action, "apply", paste(label, "did not apply"))
    revision <- applied$revision
  }
  assert_identical(
    dispatch("closeSession", list(sessionId = current_session))$kind, "closed", paste(label, "did not close")
  )
  remove(list = variable_name, envir = source_environment)
  live_output
}

metadata_index <- 0L
metadata_catalog_input <- data.table::as.data.table(catalog_source())
for (position in seq_len(ncol(metadata_catalog_input))) {
  metadata_catalog_input <- set_column_element_names(
    metadata_catalog_input, position, paste0("element-", seq_len(nrow(metadata_catalog_input))), "catalog metadata"
  )
}
# Valid inert names may exceed By Example's derived-name bound. Ordinary
# operations must retain their native behavior on this accepted source.
metadata_catalog_input <- set_column_element_names(
  metadata_catalog_input, 5L, rep.int(strrep("x", 8193L), nrow(metadata_catalog_input)), "long inert names"
)
for (kind in names(catalog_cases)) {
  metadata_index <- metadata_index + 1L
  case <- catalog_cases[[kind]]
  input <- metadata_catalog_input
  if (!is.null(case$source)) {
    input <- data.table::as.data.table(case$source())
    for (position in seq_len(ncol(input))) {
      input <- set_column_element_names(
        input, position, paste0("element-", seq_len(nrow(input))), "nested catalog metadata"
      )
    }
  }
  step <- case$step(input, paste0("metadata-", kind))
  invisible(run_metadata_plan(input, list(step), paste("data.table", kind), metadata_index))
}

numeric_metadata_kinds <- c("roundNumber", "floorNumber", "ceilNumber", "minMaxScale")
for (case in flavor_cases[vapply(flavor_cases, function(case) {
  case$label %in% c("base data.frame", "tibble", "data.table", "collapse qDT")
}, logical(1L))]) {
  input <- unserialize(serialize(case$value, NULL, version = 3L))
  if (inherits(input, "data.table")) {
    data.table::set(input, j = "value", value = c(2.5, -1.25, NA_real_))
  } else {
    input$value <- c(2.5, -1.25, NA_real_)
  }
  input <- set_column_element_names(input, 2L, c("first", "second", "missing"), case$label)
  for (kind in numeric_metadata_kinds) {
    expected <- switch(kind,
      roundNumber = c(2, -1, NA_real_),
      floorNumber = c(2, -2, NA_real_),
      ceilNumber = c(3, -1, NA_real_),
      minMaxScale = c(1, 0, NA_real_)
    )
    for (in_place in c(FALSE, TRUE)) {
      metadata_index <- metadata_index + 1L
      output_name <- if (in_place) "value" else "numeric result"
      params <- list(column = column_reference(input, "value"))
      if (identical(kind, "roundNumber")) params$decimals <- 0L
      if (!in_place) params$newColumn <- output_name
      label <- paste(case$label, kind, if (in_place) "in place" else "appended")
      output <- run_metadata_plan(
        input, list(step_with("metadata-numeric", kind, params)), label, metadata_index
      )
      assert_identical(unname(output[[output_name]]), expected, paste(label, "changed numeric values"))
      assert_identical(class(output), class(input), paste(label, "changed dataframe class"))
      assert_identical(row.names(output), row.names(input), paste(label, "changed row names"))
      if (identical(case$flavor, "r.data.table")) {
        assert_identical(data.table::key(output), "id", paste(label, "changed its key"))
        assert_true(
          all(vapply(output, function(column) is.null(attr(column, "names", exact = TRUE)), logical(1L))),
          paste(label, "did not follow native copy metadata semantics")
        )
      } else {
        assert_identical(output$category, input$category, paste(label, "changed unrelated factor metadata"))
      }
    }
  }
}

# Logical duplicate append retains the names and keys its comparison does not own.
for (case in flavor_cases[1:3]) {
  metadata_index <- metadata_index + 1L
  mark_metadata <- step_with("metadata-mark", "markDuplicates", list(
    columns = I(list(column_reference(case$value, "category"))), newColumn = "duplicate flag"
  ))
  output <- run_metadata_plan(case$value, list(mark_metadata), paste(case$label, "duplicate metadata"), metadata_index)
  for (position in seq_along(case$value)) {
    assert_identical(output[[position]], case$value[[position]], paste(case$label, "mark changed retained values/element metadata"))
  }
  assert_identical(output[["duplicate flag"]], if (inherits(case$value, "data.table")) c(FALSE, TRUE, TRUE) else c(TRUE, FALSE, TRUE), paste(case$label, "mark changed factor groups"))
  assert_identical(row.names(output), row.names(case$value), "Mark changed row labels")
  if (inherits(case$value, "data.table")) assert_identical(data.table::key(output), data.table::key(case$value), "Mark changed key metadata")
}

metadata_clone <- step_with("metadata-clone", "cloneColumn", list(
  column = column_reference(table_flavor_source, "value"), newName = "value copy"
))
metadata_round <- step_with("metadata-round", "roundNumber", list(
  column = column_reference(table_flavor_source, "value"), decimals = 0L, newColumn = "rounded"
))
metadata_custom <- step_with("metadata-custom", "customCode", list(code = "result <- df"))
metadata_count <- step_with("metadata-count", "customCode", list(code = paste(
  "result <- df",
  "result$marker_names <- rep.int(length(attr(df$category, 'names', exact = TRUE)), nrow(df))",
  sep = "\n"
)))
for (steps in list(
  list(metadata_clone, metadata_round),
  list(metadata_round, metadata_clone),
  list(metadata_custom, metadata_round),
  list(metadata_round, metadata_count)
)) {
  metadata_index <- metadata_index + 1L
  output <- run_metadata_plan(table_flavor_source, steps, "mixed metadata plan", metadata_index)
  if ("marker_names" %in% names(output)) {
    assert_identical(output$marker_names, rep.int(0L, nrow(output)), "Custom Code observed stale element names after Round")
  }
}

# Zero-row frames are editing inputs as long as one column remains. The
# generated program must preserve the complete empty schema.
zero_lower_step <- step_with("complete-zero-lower", "lowerText", list(
  column = list(id = "r:c:0", name = "text"), newColumn = "lower text"
))
zero_cases <- list(
  list(
    label = "base empty input",
    input = data.frame(text = character(), value = integer(), check.names = FALSE, row.names = character()),
    step = zero_lower_step, columns = 3L
  ),
  list(
    label = "native empty subset input",
    input = data.table::data.table(text = "Text", value = 1L)[0L],
    step = zero_lower_step, columns = 3L
  ),
  list(
    label = "Drop Missing Rows empty output",
    input = data.table::data.table(text = c("a", "b"), value = c(NA_integer_, NA_integer_)),
    step = step_with("empty-reduction", "dropMissingRows", list(
      columns = I(list(list(id = "r:c:1", name = "value"))), how = "any"
    )), columns = 2L
  ),
  list(
    label = "Custom Code native empty output",
    input = data.table::data.table(text = c("a", "b"), value = 1:2),
    step = step_with("empty-custom", "customCode", list(code = "result <- df[0L]")), columns = 2L
  ),
  list(
    label = "Custom Code compact zero count",
    input = data.table::data.table(text = character(), value = integer()),
    step = step_with("compact-custom", "customCode", list(
      code = "result <- df; data.table::setattr(result, 'row.names', c(NA_integer_, 0L))"
    )), columns = 2L
  )
)
for (zero_index in seq_along(zero_cases)) {
  case <- zero_cases[[zero_index]]
  source_environment$complete_zero <- case$input
  zero_before <- serialize(case$input, NULL, version = 3L)
  zero_session <- session_id(2100L + zero_index)
  opened <- dispatch("openSession", list(
    sessionId = zero_session, variableName = "complete_zero", page = page_window()
  ))
  assert_identical(opened$kind, "page", paste(case$label, "did not open", opened$message))
  latest_capture <- NULL
  zero_preview <- dispatch("previewStep", list(
    sessionId = zero_session, revision = 0L, step = case$step, page = page_window()
  ))
  assert_identical(zero_preview$kind, "stepPreview", paste(case$label, "did not preview", zero_preview$message))
  zero_live <- snapshot_from_latest_capture(case$label)
  assert_identical(c(nrow(zero_live), ncol(zero_live)), c(0L, case$columns), paste(case$label, "changed shape"))
  zero_apply <- dispatch("applyDraft", list(
    sessionId = zero_session, revision = zero_preview$revision, page = page_window()
  ))
  assert_identical(zero_apply$action, "apply", paste(case$label, "did not apply"))
  zero_generated_environment <- new.env(parent = baseenv())
  zero_generated_environment$complete_zero <- unserialize(zero_before)
  eval(parse(text = zero_apply$code, keep.source = FALSE), envir = zero_generated_environment)
  assert_frame_identical(zero_generated_environment$open_wrangler_result, zero_live, paste(case$label, "generated output diverged from live"))
  assert_identical(serialize(source_environment$complete_zero, NULL, version = 3L), zero_before, paste(case$label, "live execution mutated source"))
  assert_identical(serialize(zero_generated_environment$complete_zero, NULL, version = 3L), zero_before, paste(case$label, "generated execution mutated source"))
  assert_identical(dispatch("closeSession", list(sessionId = zero_session))$kind, "closed", paste(case$label, "did not close"))
}

# A compact zero count does not excuse nonempty column storage, at either
# generated boundary. The same program is valid above for an empty table.
for (invalid_source in c(FALSE, TRUE)) {
  malformed_environment <- new.env(parent = baseenv())
  malformed_environment$complete_zero <- data.table::data.table(text = c("a", "b"), value = 1:2)
  if (invalid_source) data.table::setattr(malformed_environment$complete_zero, "row.names", c(NA_integer_, 0L))
  malformed_before <- serialize(malformed_environment$complete_zero, NULL, version = 3L)
  malformed_error <- tryCatch({
    eval(parse(text = zero_apply$code, keep.source = FALSE), envir = malformed_environment)
    NULL
  }, error = identity)
  expected_message <- "Open Wrangler Custom Code returned a column with the wrong row count"
  assert_true(inherits(malformed_error, "error"), "generated code accepted a false compact zero count")
  assert_identical(conditionMessage(malformed_error), expected_message, "generated code rejected a false zero count at the wrong boundary")
  assert_identical(exists("open_wrangler_result", envir = malformed_environment, inherits = FALSE), FALSE, "invalid row counts published a generated result")
  assert_identical(serialize(malformed_environment$complete_zero, NULL, version = 3L), malformed_before, "invalid row counts changed the source")
}
remove("complete_zero", envir = source_environment)

# A 1,025-row direct by-example program crosses the production 1,024-row
# chunk/page boundary. It must preserve attributed factor elements on both
# sides and publish the second page under stable row IDs.
chunk_count <- 1025L
chunk_factor <- ordered(
  rep(c("alpha", "beta"), length.out = chunk_count),
  levels = c("alpha", "beta", "unused")
)
source_environment$complete_chunk <- data.frame(
  token = chunk_factor,
  value = seq_len(chunk_count),
  check.names = FALSE,
  row.names = paste0("chunk-row-", seq_len(chunk_count))
)
source_environment$complete_chunk <- set_column_element_names(
  source_environment$complete_chunk,
  1L,
  paste0("chunk-element-", seq_len(chunk_count)),
  "chunk token"
)
assert_identical(
  attr(.subset2(source_environment$complete_chunk, 1L), "names", exact = TRUE),
  paste0("chunk-element-", seq_len(chunk_count)),
  "the chunk fixture lost element names before dispatch"
)
assert_identical(
  attr(.subset2(source_environment$complete_chunk, 1L), "names", exact = TRUE)[c(1024L, 1025L)],
  c("chunk-element-1024", "chunk-element-1025"),
  "the chunk fixture lost boundary element names before dispatch"
)
chunk_before <- serialize(source_environment$complete_chunk, NULL, version = 3L)
chunk_session <- "00002002-2002-4202-8202-000000002002"
chunk_open <- dispatch("openSession", list(
  sessionId = chunk_session,
  variableName = "complete_chunk",
  page = page_window(row_limit = 1000L, column_limit = 3L)
))
assert_identical(
  chunk_open$kind,
  "page",
  paste("the chunk session failed to open:", if (is.null(chunk_open$message)) "no diagnostic" else chunk_open$message)
)
chunk_step <- step_with("complete-chunk-by-example", "byExample", list(
  sourceColumns = I(list(list(id = "r:c:0", name = "token"))),
  newColumn = "token copy",
  examples = I(list(
    list(inputs = I(list("alpha")), output = "alpha"),
    list(inputs = I(list("beta")), output = "beta")
  ))
))
latest_capture <- NULL
chunk_preview <- dispatch("previewStep", list(
  sessionId = chunk_session,
  revision = 0L,
  step = chunk_step,
  page = page_window(row_limit = 1000L, column_limit = 3L)
))
assert_identical(
  chunk_preview$kind,
  "stepPreview",
  paste("the chunked preview failed:", if (is.null(chunk_preview$message)) "no diagnostic" else chunk_preview$message)
)
assert_identical(chunk_preview$page$page$totalRows, chunk_count, "the chunked preview changed total rows")
assert_identical(length(chunk_preview$page$page$rows), 1000L, "the first page did not contain 1,000 rows")
chunk_live <- snapshot_from_latest_capture("chunked by-example")
assert_identical(chunk_live[["token copy"]], chunk_live$token, "live chunked by-example lost factor attributes")
chunk_apply <- dispatch("applyDraft", list(
  sessionId = chunk_session,
  revision = chunk_preview$revision,
  page = page_window(row_limit = 1000L, column_limit = 3L)
))
chunk_tail <- dispatch("getPage", list(
  sessionId = chunk_session,
  page = page_window(row_offset = 1000L, row_limit = 25L, column_limit = 3L)
))
assert_identical(length(chunk_tail$page$page$rows), 25L, "the chunked tail page did not contain 25 rows")
assert_identical(chunk_tail$page$page$rows[[1L]]$id, "r:r:1000", "the chunked tail start identity changed")
assert_identical(chunk_tail$page$page$rows[[25L]]$id, "r:r:1024", "the chunked tail end identity changed")
assert_identical(chunk_tail$page$page$rows[[25L]]$rowLabel, "chunk-row-1025", "the chunked tail row name changed")
chunk_generated_environment <- new.env(parent = baseenv())
chunk_generated_environment$complete_chunk <- unserialize(chunk_before)
eval(parse(text = chunk_apply$code, keep.source = FALSE), envir = chunk_generated_environment)
chunk_generated <- chunk_generated_environment$open_wrangler_result
assert_frame_identical(chunk_generated, chunk_live, "generated >1024-row output diverged from live")
assert_identical(
  attr(chunk_generated[["token copy"]], "names", exact = TRUE)[c(1024L, 1025L)],
  c("chunk-element-1024", "chunk-element-1025"),
  "generated chunking lost boundary element names"
)
assert_identical(serialize(source_environment$complete_chunk, NULL, version = 3L), chunk_before, "live chunking mutated source")
assert_identical(
  serialize(chunk_generated_environment$complete_chunk, NULL, version = 3L),
  chunk_before,
  "generated chunking mutated source"
)
assert_identical(dispatch("closeSession", list(sessionId = chunk_session))$kind, "closed", "the chunk session did not close")
remove("complete_chunk", envir = source_environment)

# A saved multi-step plan with two distinct cardinality changes proves dynamic
# schema binding, prefix inspection, full-plan replay, generated composition,
# and undo against the immutable original.
for (library in c("base", "dplyr", "data.table", "collapse")) {
  composition_rows <- 12L
  source_environment$complete_composition <- data.frame(
    group = rep(c("keep-a", "keep-b", "drop"), each = 4L),
    value = seq_len(composition_rows),
    label = ordered(
      rep(c("low", "high"), length.out = composition_rows),
      levels = c("low", "high")
    ),
    check.names = FALSE,
    row.names = paste0("composition-row-", seq_len(composition_rows))
  )
  source_environment$complete_composition <- set_column_element_names(
    source_environment$complete_composition,
    3L,
    paste0("composition-element-", seq_len(composition_rows)),
    "composition label"
  )
  assert_identical(
    attr(.subset2(source_environment$complete_composition, 3L), "names", exact = TRUE),
    paste0("composition-element-", seq_len(composition_rows)),
    "the composition fixture lost element names before dispatch"
  )
  composition_before <- serialize(source_environment$complete_composition, NULL, version = 3L)
  composition_session <- "00002003-2003-4203-8203-000000002003"
  invisible(dispatch("openSession", list(
    sessionId = composition_session,
    variableName = "complete_composition",
    library = library,
    page = page_window()
  )))
  composition_steps <- list(
    step_with("complete-compose-filter", "filterRows", list(filterModel = list(
      logic = "and",
      filters = I(list(list(
        column = list(id = "r:c:0", name = "group"),
        type = "string",
        predicates = I(list(list(kind = "predicate", operator = "notEquals", value = "drop")))
      ))),
      sort = I(list())
    ))),
    step_with("complete-compose-group", "groupBy", list(
      keys = I(list(list(id = "r:c:0", name = "group"))),
      aggregations = I(list(list(
        column = list(id = "r:c:1", name = "value"),
        operation = "sum",
        alias = "total"
      )))
    )),
    step_with("complete-compose-formula", "formula", list(
      leftColumn = list(id = "c:step:complete-compose-group:0", name = "total"),
      operator = "add",
      newColumn = "total plus one",
      value = 1L
    ))
  )

  composition_revision <- 0L
  composition_responses <- vector("list", length(composition_steps))
  composition_outputs <- vector("list", length(composition_steps))
  for (index in seq_along(composition_steps)) {
    latest_capture <- NULL
    preview <- dispatch("previewStep", list(
      sessionId = composition_session,
      revision = composition_revision,
      step = composition_steps[[index]],
      page = page_window()
    ))
    assert_identical(preview$kind, "stepPreview", sprintf("composition step %d did not preview", index))
    composition_outputs[[index]] <- snapshot_from_latest_capture(sprintf("composition step %d", index))
    applied <- dispatch("applyDraft", list(
      sessionId = composition_session,
      revision = preview$revision,
      page = page_window()
    ))
    assert_identical(applied$action, "apply", sprintf("composition step %d did not apply", index))
    composition_revision <- applied$revision
    composition_responses[[index]] <- applied
  }
  assert_identical(nrow(composition_outputs[[1L]]), 8L, "the composition filter changed cardinality incorrectly")
  assert_identical(
    attr(.subset2(composition_outputs[[1L]], 3L), "names", exact = TRUE),
    paste0("composition-element-", 1:8),
    "the composition filter lost surviving element names"
  )
  assert_identical(nrow(composition_outputs[[2L]]), 2L, "the composition group changed cardinality incorrectly")
  assert_identical(
    names(composition_outputs[[3L]]),
    c("group", "total", "total plus one"),
    "the composition lost dynamic schema"
  )
  assert_identical(
    schema_ids(composition_responses[[3L]]),
    c("r:c:0", "c:step:complete-compose-group:0", "c:step:complete-compose-formula:0"),
    "the composition returned unstable derived identities"
  )

  inspection_info <- dispatch("inspectStepInfo", list(
    sessionId = composition_session,
    revision = composition_revision,
    stepId = "complete-compose-group"
  ))
  inspection_input <- dispatch("inspectStepPage", list(
    sessionId = composition_session,
    revision = composition_revision,
    stepId = "complete-compose-group",
    side = "input",
    page = page_window()
  ))
  inspection_output <- dispatch("inspectStepPage", list(
    sessionId = composition_session,
    revision = composition_revision,
    stepId = "complete-compose-group",
    side = "output",
    page = page_window()
  ))
  assert_identical(inspection_info$kind, "stepInspectionInfo", "the composition step was not inspectable")
  assert_identical(inspection_info$stepIndex, 1L, "inspection returned the wrong composition prefix")
  assert_identical(inspection_input$page$page$totalRows, 8L, "inspection returned the wrong group input")
  assert_identical(inspection_output$page$page$totalRows, 2L, "inspection returned the wrong group output")
  assert_identical(inspection_input$page$schema, NULL, "inspection duplicated the input schema")
  assert_identical(inspection_output$page$schema, NULL, "inspection duplicated the output schema")
  assert_true(
    grepl("# Group and aggregate", inspection_info$code, fixed = TRUE) &&
      !grepl("# Formula column", inspection_info$code, fixed = TRUE),
    "inspection code omitted the selected plan prefix"
  )

  composition_generated_environment <- new.env(parent = baseenv())
  composition_generated_environment$complete_composition <- unserialize(composition_before)
  final_composition_code <- composition_responses[[3L]]$code
  eval(parse(text = final_composition_code, keep.source = FALSE), envir = composition_generated_environment)
  assert_frame_identical(
    composition_generated_environment$open_wrangler_result,
    composition_outputs[[3L]],
    "generated cardinality-changing composition diverged from live"
  )
  assert_identical(
    serialize(composition_generated_environment$complete_composition, NULL, version = 3L),
    composition_before,
    "generated cardinality-changing composition mutated source"
  )

  composition_replay_session <- "00002004-2004-4204-8204-000000002004"
  invisible(dispatch("openSession", list(
    sessionId = composition_replay_session,
    variableName = "complete_composition",
    library = library,
    page = page_window()
  )))
  replay_revision <- 0L
  replay_final <- NULL
  replay_applied <- NULL
  for (index in seq_along(composition_steps)) {
    latest_capture <- NULL
    replay_preview <- dispatch("previewStep", list(
      sessionId = composition_replay_session,
      revision = replay_revision,
      step = composition_steps[[index]],
      page = page_window()
    ))
    assert_identical(replay_preview$kind, "stepPreview", sprintf("saved composition step %d did not replay", index))
    replay_final <- snapshot_from_latest_capture(sprintf("saved composition step %d", index))
    replay_applied <- dispatch("applyDraft", list(
      sessionId = composition_replay_session,
      revision = replay_preview$revision,
      page = page_window()
    ))
    replay_revision <- replay_applied$revision
  }
  assert_frame_identical(replay_final, composition_outputs[[3L]], "saved full-plan replay changed composition output")
  assert_identical(replay_applied$page, composition_responses[[3L]]$page, "saved full-plan replay changed identities")
  assert_identical(replay_applied$code, final_composition_code, "saved full-plan replay changed generated code")
  assert_identical(
    dispatch("closeSession", list(sessionId = composition_replay_session))$kind,
    "closed",
    "the composition replay session did not close"
  )

  latest_capture <- NULL
  undo_formula <- dispatch("undoStep", list(
    sessionId = composition_session,
    revision = composition_revision,
    page = page_window()
  ))
  assert_identical(undo_formula$action, "undo", "the composition formula did not undo")
  assert_identical(undo_formula$page$page$totalRows, 2L, "undoing formula changed grouped cardinality")
  assert_identical(
    schema_ids(undo_formula),
    c("r:c:0", "c:step:complete-compose-group:0"),
    "undoing formula changed grouped schema"
  )
  undo_group <- dispatch("undoStep", list(
    sessionId = composition_session,
    revision = undo_formula$revision,
    page = page_window()
  ))
  assert_identical(undo_group$action, "undo", "the composition group did not undo")
  assert_identical(undo_group$page$page$totalRows, 8L, "undoing group did not restore filtered rows")
  assert_identical(schema_ids(undo_group), paste0("r:c:", 0:2), "undoing group did not restore source schema")
  redo_group <- dispatch("redoStep", list(sessionId = composition_session,
    revision = undo_group$revision, expectedStepId = "complete-compose-group", page = page_window()))
  assert_identical(redo_group$action, "redo", "the composition group did not redo")
  redo_formula <- dispatch("redoStep", list(sessionId = composition_session,
    revision = redo_group$revision, expectedStepId = "complete-compose-formula", page = page_window()))
  assert_identical(redo_formula$action, "redo", "the composition formula did not redo")
  assert_identical(redo_formula$page, composition_responses[[3L]]$page, "redo changed the confirmed final page")
  assert_identical(redo_formula$code, final_composition_code, "redo changed the selected generated library")
  assert_identical(
    serialize(source_environment$complete_composition, NULL, version = 3L),
    composition_before,
    "live replay, inspection, or undo mutated the composition source"
  )
  assert_identical(
    dispatch("closeSession", list(sessionId = composition_session))$kind,
    "closed",
    "the composition session did not close"
  )
  remove("complete_composition", envir = source_environment)
}

source_environment$legacy_infinity_frame <- data.frame(value = c(-Inf, 0, Inf, NA_real_, NaN))
legacy_infinity_before <- serialize(source_environment$legacy_infinity_frame, NULL, version = 3L)
for (index in seq_along(c("inf", "-inf"))) {
  selected <- c("inf", "-inf")[[index]]
  expected <- if (identical(selected, "inf")) Inf else -Inf
  infinity_session <- session_id(2000L + index)
  opened <- dispatch("openSession", list(
    sessionId = infinity_session, variableName = "legacy_infinity_frame", page = page_window()
  ))
  assert_identical(opened$kind, "page", "legacy infinity source did not open")
  step <- step_with("legacy-infinity", "filterRows", list(filterModel = list(
    logic = "and", sort = I(list()), filters = I(list(list(
      column = list(id = "r:c:0", name = "value"), type = "float", predicates = I(list()),
      valueFilter = list(kind = "values", selectedValues = I(list(selected)), includeNulls = FALSE, includeNaN = FALSE)
    )))
  )))
  preview <- dispatch("previewStep", list(
    sessionId = infinity_session, revision = 0L, step = step, page = page_window()
  ))
  assert_identical(preview$kind, "stepPreview", "legacy infinity Filter Rows did not preview")
  live_output <- snapshot_from_latest_capture("legacy infinity filter")
  assert_identical(live_output$value, expected, "legacy infinity filter selected the wrong values")
  generated_environment <- new.env(parent = baseenv())
  assign("legacy_infinity_frame", unserialize(legacy_infinity_before), envir = generated_environment)
  eval(parse(text = preview$code, keep.source = FALSE), envir = generated_environment)
  assert_frame_identical(
    generated_environment$open_wrangler_result, live_output, "generated legacy infinity filter diverged"
  )
  assert_identical(
    serialize(source_environment$legacy_infinity_frame, NULL, version = 3L), legacy_infinity_before,
    "legacy infinity filter changed its source"
  )
  assert_identical(
    dispatch("closeSession", list(sessionId = infinity_session))$kind, "closed", "legacy infinity session did not close"
  )
}
remove("legacy_infinity_frame", envir = source_environment)

precise_filter_inputs <- list(
  float = c(
    1, 1 + .Machine$double.eps, 2^53, 2^53 + 2, 2^100, .Machine$double.xmin,
    .Machine$double.xmax, 0, -0, NA_real_, NaN, Inf, -Inf
  ),
  datetime = as.POSIXct(c(2^30, 2^30 + 2^-20, NA_real_), origin = "1970-01-01", tz = "UTC"),
  duration = as.difftime(c(1, 1 + .Machine$double.eps, NA_real_), units = "secs")
)
for (type in names(precise_filter_inputs)) {
  input <- data.frame(value = precise_filter_inputs[[type]], row = seq_along(precise_filter_inputs[[type]]))
  source_environment$precise_filter_frame <- input
  before <- serialize(input, NULL, version = 3L)
  current_session <- session_id(3000L + match(type, names(precise_filter_inputs)))
  opened <- dispatch("openSession", list(
    sessionId = current_session, variableName = "precise_filter_frame", page = page_window()
  ))
  assert_identical(opened$kind, "page", "precise numeric source did not open")
  current_revision <- 0L
  preview <- NULL
  values <- dispatch("getColumnValues", list(
    sessionId = current_session, column = list(id = "r:c:0", name = "value"),
    view = list(filters = I(list()), sorts = I(list())), search = NULL, limit = 100L
  ))
  assert_identical(values$kind, "columnValues", "precise numeric values did not load")
  token_values <- vapply(values$values, function(entry) {
    cell <- entry$selectionValue$cell
    if (identical(cell$kind, "infinity")) cell$sign * Inf else as.double(cell$raw)
  }, double(1L))
  assert_identical(
    sort(token_values), sort(unique(as.double(input$value[!is.na(input$value)]))),
    "public numeric picker tokens lost or changed a distinct source value"
  )
  for (entry in values$values) {
    token <- entry$selectionValue
    selected <- if (identical(token$cell$kind, "infinity")) token$cell$sign * Inf else as.double(token$cell$raw)
    include_missing <- is.finite(selected) && selected == 1 + .Machine$double.eps
    expected_rows <- which(
      (!is.na(input$value) & as.double(input$value) == selected) | (include_missing & is.na(input$value))
    )
    filters <- list(list(
      column = list(id = "r:c:0", name = "value"), type = type, predicates = I(list()),
      valueFilter = list(
        kind = "values", selectedValues = I(list(token)), includeNulls = include_missing, includeNaN = include_missing
      )
    ))
    if (identical(type, "float") && is.finite(selected)) {
      filters[[2L]] <- list(
        column = list(id = "r:c:0", name = "value"), type = type,
        predicates = I(list(list(kind = "predicate", operator = "equals", value = selected)))
      )
    }
    for (filter in filters) {
      expected <- if (is.null(filter$valueFilter)) {
        which(!is.na(input$value) & as.double(input$value) == selected)
      } else expected_rows
      step <- step_with("precise-filter", "filterRows", list(filterModel = list(
        filters = I(list(filter)), sort = I(list())
      )))
      if (!is.null(preview)) {
        discarded <- dispatch("discardDraft", list(
          sessionId = current_session, revision = current_revision, page = page_window()
        ))
        assert_identical(discarded$action, "discard", "the previous numeric filter draft did not discard")
        current_revision <- discarded$revision
      }
      preview <- dispatch("previewStep", list(
        sessionId = current_session, revision = current_revision, step = step, page = page_window()
      ))
      assert_identical(preview$kind, "stepPreview", paste("a precise numeric filter did not preview:", preview$message))
      current_revision <- preview$revision
      live <- snapshot_from_latest_capture("precise numeric filter")
      assert_identical(live$row, as.integer(expected), "a numeric filter selected a neighboring value")
      generated <- new.env(parent = baseenv())
      assign("precise_filter_frame", unserialize(before), envir = generated)
      eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
      assert_frame_identical(generated$open_wrangler_result, live, "generated numeric filtering changed its target")
    }
  }
  invalid_step <- step_with("invalid-number", "filterRows", list(filterModel = list(
    filters = I(list(list(
      column = list(id = "r:c:0", name = "value"), type = type,
      predicates = I(list(list(kind = "predicate", operator = "equals", value = "NaN")))
    ))), sort = I(list())
  )))
  applied <- dispatch("applyDraft", list(sessionId = current_session, revision = preview$revision, page = page_window()))
  assert_identical(applied$action, "apply", "the precise numeric filter did not apply")
  confirmed <- dispatch("getPage", list(sessionId = current_session, page = page_window()))
  invalid <- dispatch("previewStep", list(
    sessionId = current_session, revision = applied$revision, step = invalid_step, page = page_window()
  ))
  assert_identical(invalid$kind, "error", "a nonfinite numeric predicate was accepted")
  if (identical(type, "float")) {
    integer_step <- step_with("invalid-integer-token", "filterRows", list(filterModel = list(
      filters = I(list(list(
        column = list(id = "r:c:0", name = "value"), type = type, predicates = I(list()),
        valueFilter = list(kind = "values", includeNulls = FALSE, includeNaN = FALSE, selectedValues = I(list(list(
          kind = "typedSelection", version = 1L, columnType = "float",
          cell = list(kind = "integer", raw = "9007199254740993", display = "9007199254740993", isNull = FALSE, isNaN = FALSE)
        ))))
      ))), sort = I(list())
    )))
    invalid_integer <- dispatch("previewStep", list(
      sessionId = current_session, revision = applied$revision, step = integer_step, page = page_window()
    ))
    assert_identical(invalid_integer$kind, "error", "the native R float receiver accepted an integer token")
  }
  unchanged <- dispatch("getPage", list(sessionId = current_session, page = page_window()))
  assert_identical(unchanged, confirmed, "failed numeric filtering changed confirmed values or state")
  assert_identical(
    serialize(source_environment$precise_filter_frame, NULL, version = 3L), before, "numeric filtering changed its source"
  )
  assert_identical(
    dispatch("closeSession", list(sessionId = current_session))$kind, "closed", "precise numeric session did not close"
  )
}
remove("precise_filter_frame", envir = source_environment)

source_environment$precise_fill_frame <- data.frame(value = c(1, NA_real_, NaN))
precise_fill_before <- serialize(source_environment$precise_fill_frame, NULL, version = 3L)
precise_fill_session <- session_id(3010L)
opened_fill <- dispatch("openSession", list(
  sessionId = precise_fill_session, variableName = "precise_fill_frame", page = page_window()
))
assert_identical(opened_fill$kind, "page", "the precise Fill source did not open")
fill_step <- step_with("precise-fill", "fillMissingValues", list(
  column = list(id = "r:c:0", name = "value"), replacement = list(kind = "float", value = 2^100)
))
invalid_fill <- dispatch("previewStep", list(
  sessionId = precise_fill_session, revision = 0L, step = fill_step, page = page_window()
))
assert_identical(invalid_fill$kind, "error", "the public Fill contract started accepting numeric replacement payloads")
fill_step$params$replacement$value <- sprintf("%.17g", 2^100)
filled <- dispatch("previewStep", list(
  sessionId = precise_fill_session, revision = 0L, step = fill_step, page = page_window()
))
assert_identical(filled$kind, "stepPreview", "exact-text numeric Fill did not preview")
filled_live <- snapshot_from_latest_capture("precise Fill")
assert_identical(filled_live$value, c(1, 2^100, 2^100), "exact-text numeric Fill changed its value")
filled_generated <- new.env(parent = baseenv())
filled_generated$precise_fill_frame <- unserialize(precise_fill_before)
eval(parse(text = filled$code, keep.source = FALSE), envir = filled_generated)
assert_frame_identical(filled_generated$open_wrangler_result, filled_live, "generated exact-text Fill changed its value")
assert_identical(
  serialize(source_environment$precise_fill_frame, NULL, version = 3L), precise_fill_before, "Fill changed its source"
)
assert_identical(dispatch("closeSession", list(sessionId = precise_fill_session))$kind, "closed", "precise Fill did not close")
remove("precise_fill_frame", envir = source_environment)

# Append rows matches live and generated execution for live variables, empty typed files and type refusals.
local({
  directory <- tempfile("openwrangler-append-")
  dir.create(directory)
  on.exit(unlink(directory, recursive = TRUE), add = TRUE)
  source_environment$append_left <- catalog_source()
  source_environment$append_right <- data.frame(
    extra = c(TRUE, NA),
    group = c("zeta", "alpha"),
    whole = c(7L, 8L),
    number = c(1L, 2L),
    stringsAsFactors = FALSE
  )
  on.exit(remove(list = intersect(c("append_left", "append_right"), ls(source_environment, all.names = TRUE)), envir = source_environment), add = TRUE)
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    current <- session_id(6500L + match(library, c("base", "dplyr", "data.table", "collapse")))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "append_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s append source did not open", library))
    step <- step_with("append-live-variable", "appendFile", list(variable = "append_right"))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("%s variable append did not preview: %s", library, preview$message))
    live <- snapshot_from_latest_capture(paste(library, "variable append"))
    assert_identical(nrow(live), 8L, sprintf("%s variable append returned the wrong row count", library))
    assert_identical(names(live), c(names(catalog_source()), "extra"), sprintf("%s variable append returned the wrong columns", library))
    assert_identical(tail(live$group, 2L), c("zeta", "alpha"), sprintf("%s variable append changed the right row order", library))
    assert_identical(tail(live$extra, 2L), c(TRUE, NA), sprintf("%s variable append lost an appended value", library))
    generated <- new.env(parent = baseenv())
    generated$append_left <- catalog_source()
    generated$append_right <- source_environment$append_right
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live, sprintf("%s generated variable append diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "variable append session did not close")
  }

  parquet <- file.path(directory, "empty-append.parquet")
  arrow::write_parquet(data.frame(
    group = character(0), whole = integer(0), number = numeric(0), stringsAsFactors = FALSE
  ), parquet)
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    current <- session_id(6520L + match(library, c("base", "dplyr", "data.table", "collapse")))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "append_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s empty-append source did not open", library))
    step <- step_with("append-empty-file", "appendFile", list(file = list(path = parquet, format = "parquet")))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("%s empty append did not preview: %s", library, preview$message))
    live <- snapshot_from_latest_capture(paste(library, "empty append"))
    assert_frame_identical(live, catalog_source(), sprintf("%s empty append changed the left rows", library))
    generated <- new.env(parent = baseenv())
    generated$append_left <- catalog_source()
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live, sprintf("%s generated empty append diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "empty append session did not close")
  }

  extra_parquet <- file.path(directory, "empty-extra.parquet")
  arrow::write_parquet(data.frame(
    extra = integer(0), group = character(0), whole = numeric(0), number = integer(0), stringsAsFactors = FALSE
  ), extra_parquet)
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    current <- session_id(6560L + match(library, c("base", "dplyr", "data.table", "collapse")))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "append_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s empty-extra source did not open", library))
    step <- step_with("append-empty-extra", "appendFile", list(file = list(path = extra_parquet, format = "parquet")))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("%s empty-extra append did not preview: %s", library, preview$message))
    live <- snapshot_from_latest_capture(paste(library, "empty extra append"))
    assert_identical(names(live), c(names(catalog_source()), "extra"),
      sprintf("%s empty-extra append returned the wrong schema", library))
    assert_identical(nrow(live), nrow(catalog_source()), sprintf("%s empty-extra append changed the row count", library))
    assert_true(all(is.na(live$extra)), sprintf("%s empty-extra append lost a missing right-only value", library))
    assert_true(is.integer(live$whole), sprintf("%s empty-extra append changed the left whole type", library))
    assert_identical(unname(live$whole), unname(catalog_source()$whole),
      sprintf("%s empty-extra append changed the left whole values", library))
    assert_identical(attr(live, "row.names", exact = TRUE), attr(catalog_source(), "row.names", exact = TRUE),
      sprintf("%s empty-extra append changed the left row names", library))
    generated <- new.env(parent = baseenv())
    generated$append_left <- catalog_source()
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live,
      sprintf("%s generated empty-extra append diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
      "empty-extra append session did not close")
  }

  header_only <- file.path(directory, "empty-extra.csv")
  writeLines("group,extra,whole", header_only, useBytes = TRUE)
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    current <- session_id(6580L + match(library, c("base", "dplyr", "data.table", "collapse")))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "append_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s header-only source did not open", library))
    step <- step_with("append-header-only", "appendFile", list(file = list(path = header_only, format = "csv")))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview",
      sprintf("%s header-only append did not preview: %s", library, preview$message))
    live <- snapshot_from_latest_capture(paste(library, "header-only append"))
    assert_identical(names(live), c(names(catalog_source()), "extra"),
      sprintf("%s header-only append returned the wrong schema", library))
    assert_identical(nrow(live), nrow(catalog_source()), sprintf("%s header-only append changed the row count", library))
    assert_true(all(is.na(live$extra)), sprintf("%s header-only append lost a missing right-only value", library))
    assert_true(is.integer(live$whole), sprintf("%s header-only append changed the left whole type", library))
    assert_identical(attr(live, "row.names", exact = TRUE), attr(catalog_source(), "row.names", exact = TRUE),
      sprintf("%s header-only append changed the left row names", library))
    generated <- new.env(parent = baseenv())
    generated$append_left <- catalog_source()
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live,
      sprintf("%s generated header-only append diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
      "header-only append session did not close")
  }

  incompatible <- file.path(directory, "incompatible.csv")
  writeLines(c("group,whole", "a,not-an-integer"), incompatible, useBytes = TRUE)
  current <- session_id(6540L)
  opened <- dispatch("openSession", list(sessionId = current, variableName = "append_left", page = page_window()))
  assert_identical(opened$kind, "page", "the append refusal source did not open")
  refused <- dispatch("previewStep", list(
    sessionId = current, revision = 0L,
    step = step_with("append-refuse", "appendFile", list(file = list(path = incompatible, format = "csv"))),
    page = page_window()
  ))
  assert_identical(refused$kind, "error", "append accepted incompatible column types")
  assert_true(grepl("incompatible types", refused$message, fixed = TRUE),
    sprintf("append type refusal did not explain the mismatch: %s", refused$message))
  assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "append refusal session did not close")
})


# Join tables matches live and generated execution for all six join types, key types, output types,
# diagnostics, guard rails, and empty lookup files across all four libraries.
local({
  directory <- tempfile("openwrangler-join-")
  dir.create(directory)
  on.exit({
    unlink(directory, recursive = TRUE)
    remove(list = intersect(c("join_left", "join_right", "join_header_file"), ls(source_environment, all.names = TRUE)),
      envir = source_environment)
  }, add = TRUE)
  libraries <- c("base", "dplyr", "data.table", "collapse")
  source_environment$join_left <- data.frame(
    id = 1:5,
    key = c("a", "b", "b", NA_character_, "c"),
    value = c(10L, 20L, 30L, 40L, 50L),
    note = c("l1", "l2", "l3", "l4", "l5"),
    stringsAsFactors = FALSE
  )
  source_environment$join_right <- data.frame(
    key = c("a", "b", "b", "d", NA_character_, "c"),
    amount = c(7L, 8L, 9L, 11L, 12L, 13L),
    tag = c("ra", "rb1", "rb2", "rd", "r-null", "rc"),
    stringsAsFactors = FALSE
  )
  expected <- list(
    inner = list(
      id = c(1L, 2L, 2L, 3L, 3L, 5L),
      key = c("a", "b", "b", "b", "b", "c"),
      value = c(10L, 20L, 20L, 30L, 30L, 50L),
      note = c("l1", "l2", "l2", "l3", "l3", "l5"),
      right_amount = c(7L, 8L, 9L, 8L, 9L, 13L),
      right_tag = c("ra", "rb1", "rb2", "rb1", "rb2", "rc")
    ),
    left = list(
      id = c(1L, 2L, 2L, 3L, 3L, 4L, 5L),
      key = c("a", "b", "b", "b", "b", NA_character_, "c"),
      value = c(10L, 20L, 20L, 30L, 30L, 40L, 50L),
      note = c("l1", "l2", "l2", "l3", "l3", "l4", "l5"),
      right_amount = c(7L, 8L, 9L, 8L, 9L, NA_integer_, 13L),
      right_tag = c("ra", "rb1", "rb2", "rb1", "rb2", NA_character_, "rc")
    ),
    right = list(
      id = c(1L, 2L, 2L, 3L, 3L, 5L, NA_integer_, NA_integer_),
      key = c("a", "b", "b", "b", "b", "c", "d", NA_character_),
      value = c(10L, 20L, 20L, 30L, 30L, 50L, NA_integer_, NA_integer_),
      note = c("l1", "l2", "l2", "l3", "l3", "l5", NA_character_, NA_character_),
      right_amount = c(7L, 8L, 9L, 8L, 9L, 13L, 11L, 12L),
      right_tag = c("ra", "rb1", "rb2", "rb1", "rb2", "rc", "rd", "r-null")
    ),
    full = list(
      id = c(1L, 2L, 2L, 3L, 3L, 4L, 5L, NA_integer_, NA_integer_),
      key = c("a", "b", "b", "b", "b", NA_character_, "c", "d", NA_character_),
      value = c(10L, 20L, 20L, 30L, 30L, 40L, 50L, NA_integer_, NA_integer_),
      note = c("l1", "l2", "l2", "l3", "l3", "l4", "l5", NA_character_, NA_character_),
      right_amount = c(7L, 8L, 9L, 8L, 9L, NA_integer_, 13L, 11L, 12L),
      right_tag = c("ra", "rb1", "rb2", "rb1", "rb2", NA_character_, "rc", "rd", "r-null")
    ),
    semi = list(
      id = c(1L, 2L, 3L, 5L),
      key = c("a", "b", "b", "c"),
      value = c(10L, 20L, 30L, 50L),
      note = c("l1", "l2", "l3", "l5")
    ),
    anti = list(
      id = 4L,
      key = NA_character_,
      value = 40L,
      note = "l4"
    )
  )
  for (library in libraries) {
    for (join_type in names(expected)) {
      current <- session_id(6600L + match(library, libraries) * 10L + match(join_type, names(expected)))
      opened <- dispatch("openSession", list(
        sessionId = current, variableName = "join_left", library = library, page = page_window()
      ))
      assert_identical(opened$kind, "page", sprintf("the %s join source did not open", library))
      outputs <- if (join_type %in% c("semi", "anti")) list() else list(
        list(rightColumn = "amount", newColumn = "right_amount"),
        list(rightColumn = "tag", newColumn = "right_tag")
      )
      step <- step_with("join-live", "joinTables", list(
        joinType = join_type,
        variable = "join_right",
        keys = I(list(list(column = column_reference(source_environment$join_left, "key"), rightColumn = "key"))),
        columns = I(outputs)
      ))
      preview <- dispatch("previewStep", list(
        sessionId = current, revision = 0L, step = step, page = page_window()
      ))
      assert_identical(
        preview$kind, "stepPreview",
        sprintf("%s %s join did not preview: %s", library, join_type,
          if (is.null(preview$message)) "no diagnostic" else preview$message)
      )
      assert_true(length(preview$warnings) == 1L, sprintf("%s %s join omitted its preview diagnostic", library, join_type))
      if (identical(join_type, "left")) {
        assert_identical(
          as.character(preview$warnings[[1L]]),
          paste0(
            "Join preview: match rate 80.0% (4 of 5 left rows matched), unmatched left 1, ",
            "unmatched right 2, fan-out 1.50x, duplicate right key rows 33.3%, output 7 rows."
          ),
          sprintf("%s join preview diagnostic changed", library)
        )
      }
      live <- snapshot_from_latest_capture(sprintf("%s %s join", library, join_type))
      assert_identical(names(live), names(expected[[join_type]]), sprintf("%s %s join returned the wrong schema", library, join_type))
      assert_identical(nrow(live), length(expected[[join_type]]$id), sprintf("%s %s join returned the wrong row count", library, join_type))
      for (name in names(expected[[join_type]])) {
        assert_identical(
          unname(live[[name]]), expected[[join_type]][[name]],
          sprintf("%s %s join changed column %s", library, join_type, name)
        )
      }
      generated <- new.env(parent = baseenv())
      generated$join_left <- source_environment$join_left
      generated$join_right <- source_environment$join_right
      eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
      assert_frame_identical(
        generated$open_wrangler_result, live,
        sprintf("%s generated %s join diverged from live", library, join_type)
      )
      assert_identical(
        unname(source_environment$join_left$key), c("a", "b", "b", NA_character_, "c"),
        sprintf("%s %s join mutated its source", library, join_type)
      )
      assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
        sprintf("%s %s join session did not close", library, join_type))
    }
  }

  # All portable key families and output types stay typed, including null keys.
  key_cases <- list(
    string = list(
      left = data.frame(key = c("A", "a", "e"), id = 1:3, stringsAsFactors = FALSE),
      right = data.frame(key = c("a"), hit = "lower a", stringsAsFactors = FALSE),
      expected = c(NA_character_, "lower a", NA_character_)
    ),
    integer = list(
      left = data.frame(key = c(1L, 7L, NA_integer_), id = 1:3, stringsAsFactors = FALSE),
      right = data.frame(key = 7L, hit = "seven", stringsAsFactors = FALSE),
      expected = c(NA_character_, "seven", NA_character_)
    ),
    boolean = list(
      left = data.frame(key = c(TRUE, FALSE, NA), id = 1:3, stringsAsFactors = FALSE),
      right = data.frame(key = FALSE, hit = "no", stringsAsFactors = FALSE),
      expected = c(NA_character_, "no", NA_character_)
    ),
    date = list(
      left = data.frame(key = as.Date(c("2026-01-03", "2026-01-02", NA)), id = 1:3, stringsAsFactors = FALSE),
      right = data.frame(key = as.Date("2026-01-02"), hit = "second", stringsAsFactors = FALSE),
      expected = c(NA_character_, "second", NA_character_)
    )
  )
  for (library in libraries) {
    for (case_name in names(key_cases)) {
      case <- key_cases[[case_name]]
      right_name <- paste0("join_key_right_", case_name)
      left_name <- paste0("join_key_left_", case_name)
      assign(right_name, case$right, envir = source_environment)
      assign(left_name, case$left, envir = source_environment)
      current <- session_id(6700L + match(library, libraries) * 10L + match(case_name, names(key_cases)))
      opened <- dispatch("openSession", list(
        sessionId = current, variableName = left_name, library = library, page = page_window()
      ))
      assert_identical(opened$kind, "page", sprintf("the %s %s join key source did not open", library, case_name))
      step <- step_with("join-key", "joinTables", list(
        joinType = "left",
        variable = right_name,
        keys = I(list(list(column = column_reference(case$left, "key"), rightColumn = "key"))),
        columns = I(list(list(rightColumn = "hit", newColumn = "hit")))
      ))
      preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
      assert_identical(preview$kind, "stepPreview", sprintf("%s %s join key did not preview: %s",
        library, case_name, if (is.null(preview$message)) "no diagnostic" else preview$message))
      live <- snapshot_from_latest_capture(sprintf("%s %s join key", library, case_name))
      assert_identical(unname(live$hit), case$expected, sprintf("%s %s join key matched wrongly", library, case_name))
      assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
        sprintf("%s %s join key session did not close", library, case_name))
      rm(list = c(right_name, left_name), envir = source_environment)
    }
  }

  source_environment$join_types_left <- data.frame(key = c("a", "b"), id = 1:2, stringsAsFactors = FALSE)
  source_environment$join_types_right <- data.frame(
    key = c("a", "b"),
    label = c("one", "two"),
    count = c(10L, 20L),
    ratio = c(1.5, NaN),
    flag = c(TRUE, FALSE),
    day = as.Date(c("2026-01-02", "2026-01-03")),
    at = as.POSIXct(c("2026-01-02 03:04:05", "2026-01-03 03:04:05"), tz = "UTC"),
    elapsed = as.difftime(c(5, 6), units = "secs"),
    stringsAsFactors = FALSE
  )
  on.exit(remove(list = c("join_types_left", "join_types_right"), envir = source_environment), add = TRUE)
  for (library in libraries) {
    current <- session_id(6800L + match(library, libraries))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "join_types_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s join output-type source did not open", library))
    outputs <- lapply(c("label", "count", "ratio", "flag", "day", "at", "elapsed"), function(name) {
      list(rightColumn = name, newColumn = name)
    })
    step <- step_with("join-types", "joinTables", list(
      joinType = "left",
      variable = "join_types_right",
      keys = I(list(list(column = column_reference(source_environment$join_types_left, "key"), rightColumn = "key"))),
      columns = I(outputs)
    ))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("%s join output types did not preview: %s",
      library, if (is.null(preview$message)) "no diagnostic" else preview$message))
    live <- snapshot_from_latest_capture(sprintf("%s join output types", library))
    assert_identical(names(live), c("key", "id", "label", "count", "ratio", "flag", "day", "at", "elapsed"),
      sprintf("%s join output types returned the wrong schema", library))
    assert_identical(unname(live$label), c("one", "two"), sprintf("%s join output text changed", library))
    assert_identical(unname(live$count), c(10L, 20L), sprintf("%s join output integer changed", library))
    assert_identical(unname(live$ratio), c(1.5, NaN), sprintf("%s join output float changed", library))
    assert_identical(unname(live$flag), c(TRUE, FALSE), sprintf("%s join output Boolean changed", library))
    assert_identical(unname(live$day), as.Date(c("2026-01-02", "2026-01-03")), sprintf("%s join output date changed", library))
    assert_identical(as.double(unname(live$at)), as.double(as.POSIXct(c("2026-01-02 03:04:05", "2026-01-03 03:04:05"), tz = "UTC")),
      sprintf("%s join output datetime changed", library))
    assert_identical(as.double(unname(live$elapsed), units = "secs"), c(5, 6), sprintf("%s join output duration changed", library))
    generated <- new.env(parent = baseenv())
    generated$join_types_left <- source_environment$join_types_left
    generated$join_types_right <- source_environment$join_types_right
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live, sprintf("%s generated join output types diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
      sprintf("%s join output-type session did not close", library))
  }

  # Empty right tables keep the left schema; header-only CSV files behave like empty typed inputs.
  header_only <- file.path(directory, "header-only.csv")
  writeLines("key,amount,tag", header_only, useBytes = TRUE)
  for (library in libraries) {
    current <- session_id(6850L + match(library, libraries))
    opened <- dispatch("openSession", list(
      sessionId = current, variableName = "join_left", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("the %s empty join source did not open", library))
    step <- step_with("join-header", "joinTables", list(
      joinType = "left",
      file = list(path = header_only, format = "csv"),
      keys = I(list(list(column = column_reference(source_environment$join_left, "key"), rightColumn = "key"))),
      columns = I(list(
        list(rightColumn = "amount", newColumn = "right_amount"),
        list(rightColumn = "tag", newColumn = "right_tag")
      ))
    ))
    preview <- dispatch("previewStep", list(sessionId = current, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("%s header-only join did not preview: %s",
      library, if (is.null(preview$message)) "no diagnostic" else preview$message))
    live <- snapshot_from_latest_capture(sprintf("%s header-only join", library))
    assert_identical(names(live), c("id", "key", "value", "note", "right_amount", "right_tag"),
      sprintf("%s header-only join returned the wrong schema", library))
    assert_identical(nrow(live), 5L, sprintf("%s header-only join changed the left row count", library))
    assert_true(all(is.na(live$right_amount)) && all(is.na(live$right_tag)),
      sprintf("%s header-only join did not fill missing right values", library))
    generated <- new.env(parent = baseenv())
    generated$join_left <- source_environment$join_left
    eval(parse(text = preview$code, keep.source = FALSE), envir = generated)
    assert_frame_identical(generated$open_wrangler_result, live,
      sprintf("%s generated header-only join diverged", library))
    assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed",
      sprintf("%s header-only join session did not close", library))
  }

  # Type mismatches, collisions, and oversized predictions refuse with actionable messages.
  source_environment$join_bad_key <- data.frame(key = 1:2, amount = c(7L, 8L), stringsAsFactors = FALSE)
  on.exit(remove(list = "join_bad_key", envir = source_environment), add = TRUE)
  current <- session_id(6890L)
  opened <- dispatch("openSession", list(sessionId = current, variableName = "join_left", page = page_window()))
  assert_identical(opened$kind, "page", "the join refusal source did not open")
  mismatch <- dispatch("previewStep", list(
    sessionId = current, revision = 0L,
    step = step_with("join-mismatch", "joinTables", list(
      joinType = "left",
      variable = "join_bad_key",
      keys = I(list(list(column = column_reference(source_environment$join_left, "key"), rightColumn = "key"))),
      columns = I(list())
    )),
    page = page_window()
  ))
  assert_identical(mismatch$kind, "error", "Join tables accepted mismatched key types")
  assert_true(grepl("Key columns must have the same type", mismatch$message, fixed = TRUE),
    sprintf("join key mismatch did not explain itself: %s", mismatch$message))
  collision <- dispatch("previewStep", list(
    sessionId = current, revision = 0L,
    step = step_with("join-collision", "joinTables", list(
      joinType = "left",
      variable = "join_right",
      keys = I(list(list(column = column_reference(source_environment$join_left, "key"), rightColumn = "key"))),
      columns = I(list(list(rightColumn = "amount", newColumn = "note")))
    )),
    page = page_window()
  ))
  assert_identical(collision$kind, "error", "Join tables accepted a colliding output name")
  assert_true(grepl("collides with an existing column", collision$message, fixed = TRUE),
    sprintf("join output collision did not explain itself: %s", collision$message))
  source_environment$join_oom_left <- data.frame(key = rep.int("k", 2500L), stringsAsFactors = FALSE)
  source_environment$join_oom_right <- data.frame(
    key = rep.int("k", 2001L), amount = rep.int(1L, 2001L), stringsAsFactors = FALSE
  )
  on.exit(remove(list = c("join_oom_left", "join_oom_right"), envir = source_environment), add = TRUE)
  current_oom <- session_id(6891L)
  opened_oom <- dispatch("openSession", list(
    sessionId = current_oom, variableName = "join_oom_left", page = page_window()
  ))
  assert_identical(opened_oom$kind, "page", "the join OOM source did not open")
  oversized <- dispatch("previewStep", list(
    sessionId = current_oom, revision = 0L,
    step = step_with("join-oom", "joinTables", list(
      joinType = "inner",
      variable = "join_oom_right",
      keys = I(list(list(column = column_reference(source_environment$join_oom_left, "key"), rightColumn = "key"))),
      columns = I(list(list(rightColumn = "amount", newColumn = "right_amount")))
    )),
    page = page_window()
  ))
  assert_identical(oversized$kind, "error", "Join tables accepted an oversized predicted output")
  assert_true(grepl("exceeding the limit of 5,000,000", oversized$message, fixed = TRUE),
    sprintf("join OOM guard did not explain itself: %s", oversized$message))
  assert_identical(dispatch("closeSession", list(sessionId = current))$kind, "closed", "join refusal session did not close")
  assert_identical(dispatch("closeSession", list(sessionId = current_oom))$kind, "closed", "join OOM session did not close")
})

# Window functions: all functions, deterministic ties and null ordering, type
# preservation, integer64/factor/date/datetime/duration ordering, and clock values.
local({
  window_step <- function(id, name, partition, order, new_column, column = NULL, offset = NULL, window = NULL) {
    params <- list(
      `function` = name,
      partitionBy = I(partition),
      orderBy = I(order),
      newColumn = new_column
    )
    if (!is.null(column)) params$column <- column
    if (!is.null(offset)) params$offset <- offset
    if (!is.null(window)) params$window <- window
    step_with(id, "windowFunction", params)
  }
  sort_rule <- function(frame, name, direction = "asc", nulls = "last") {
    list(column = column_reference(frame, name), direction = direction, nulls = nulls)
  }
  window_input <- data.frame(
    part = c("A", "A", "A", "A", "B", "B", "B"),
    ord = c(1, 2, 2, NA, 1, 3, NA),
    value = c(2, NaN, 4, 6, 1, NA, 3),
    label = c("a1", "a2", "a3", "a4", "b1", "b2", "b3"),
    stringsAsFactors = FALSE
  )
  part <- list(column_reference(window_input, "part"))
  asc_order <- list(sort_rule(window_input, "ord"))
  desc_order <- list(sort_rule(window_input, "ord", "desc", "first"))
  value_ref <- column_reference(window_input, "value")
  label_ref <- column_reference(window_input, "label")
  steps <- list(
    window_step("win-rn", "row_number", part, asc_order, "rn"),
    window_step("win-rank", "rank", part, asc_order, "rk"),
    window_step("win-dense", "dense_rank", part, asc_order, "dr"),
    window_step("win-rn-desc", "row_number", part, desc_order, "rn_desc"),
    window_step("win-rank-desc", "rank", part, desc_order, "rk_desc"),
    window_step("win-dense-desc", "dense_rank", part, desc_order, "dr_desc"),
    window_step("win-lag", "lag", part, asc_order, "lag1", label_ref),
    window_step("win-lead", "lead", part, asc_order, "lead2", label_ref, offset = 2L),
    window_step("win-cumsum", "cumsum", part, asc_order, "cs", value_ref),
    window_step("win-cummean", "cummean", part, asc_order, "cm", value_ref),
    window_step("win-cummin", "cummin", part, asc_order, "cmin", value_ref),
    window_step("win-cummax", "cummax", part, asc_order, "cmax", value_ref),
    window_step("win-rolling-mean", "rolling_mean", part, asc_order, "rmean", value_ref, window = 2L),
    window_step("win-rolling-sum", "rolling_sum", part, asc_order, "rsum", value_ref, window = 2L),
    window_step("win-pct", "pct_change", part, asc_order, "pct", value_ref),
    window_step("win-share", "percent_of_group", part, list(), "share", value_ref)
  )
  expected <- list(
    rn = c(1L, 2L, 3L, 4L, 1L, 2L, 3L),
    rk = c(1L, 2L, 2L, 4L, 1L, 2L, 3L),
    dr = c(1L, 2L, 2L, 3L, 1L, 2L, 3L),
    rn_desc = c(4L, 2L, 3L, 1L, 3L, 2L, 1L),
    rk_desc = c(4L, 2L, 2L, 1L, 3L, 2L, 1L),
    dr_desc = c(3L, 2L, 2L, 1L, 3L, 2L, 1L),
    lag1 = c(NA_character_, "a1", "a2", "a3", NA_character_, "b1", "b2"),
    lead2 = c("a3", "a4", NA_character_, NA_character_, "b3", NA_character_, NA_character_),
    cs = c(2, NA, 6, 12, 1, NA, 4),
    cm = c(2, NA, 3, 4, 1, NA, 2),
    cmin = c(2, NA, 2, 2, 1, NA, 1),
    cmax = c(2, NA, 4, 6, 1, NA, 3),
    rmean = c(2, 2, 4, 5, 1, 1, 3),
    rsum = c(2, 2, 4, 10, 1, 1, 3),
    pct = c(NA, NA, NA, 0.5, NA, NA, NA),
    share = c(100 * 2 / 12, NA, 100 * 4 / 12, 100 * 6 / 12, 25, NA, 75)
  )
  index <- 0L
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    index <- index + 1L
    label <- paste("window functions", library)
    output <- run_metadata_plan(window_input, steps, label, 8000L + index, library = library)
    for (column in names(expected)) {
      actual <- unname(output[[column]])
      wanted <- expected[[column]]
      if (is.double(wanted)) {
        assert_identical(is.na(actual), is.na(wanted), sprintf("%s %s missing mask changed", label, column))
        keep <- !is.na(wanted)
        assert_true(
          max(abs(actual[keep] - wanted[keep])) < 1e-12,
          sprintf("%s %s changed numeric values", label, column)
        )
      } else {
        assert_identical(actual, wanted, sprintf("%s %s changed values", label, column))
      }
    }
    assert_identical(output$part, window_input$part, paste(label, "changed partition column"))
    assert_identical(output$label, window_input$label, paste(label, "changed label column"))
  }

  typed_input <- data.frame(
    part = c("a", "a", "a", "b", "b"),
    ord = c(1L, 2L, 3L, 1L, 2L),
    count = c(5L, NA_integer_, 2L, 4L, 7L),
    wide = bit64::as.integer64(c("9007199254740993", NA, "-5", "2", "10")),
    label = c("x", NA_character_, "y", "z", NA_character_),
    category = factor(c("b", "a", NA, "b", "a"), levels = c("b", "a")),
    flag = c(TRUE, NA, FALSE, TRUE, FALSE),
    day = as.Date(c("2024-01-02", NA, "2024-01-04", "2024-02-03", "2024-02-04")),
    moment = as.POSIXct(c(
      "2024-01-02 03:04:05", NA, "2024-01-04 05:06:07",
      "2024-02-03 07:08:09", "2024-02-04 09:10:11"
    ), tz = "UTC"),
    elapsed = as.difftime(c(5, NA, 2, 4, 7), units = "secs"),
    stringsAsFactors = FALSE
  )
  typed_part <- list(column_reference(typed_input, "part"))
  typed_order <- list(sort_rule(typed_input, "ord"))
  typed_steps <- list(
    window_step("typed-lag-count", "lag", typed_part, typed_order, "count_lag", column_reference(typed_input, "count")),
    window_step("typed-lead-count", "lead", typed_part, typed_order, "count_lead", column_reference(typed_input, "count")),
    window_step("typed-lag-wide", "lag", typed_part, typed_order, "wide_lag", column_reference(typed_input, "wide")),
    window_step("typed-lag-label", "lag", typed_part, typed_order, "label_lag", column_reference(typed_input, "label")),
    window_step("typed-lag-category", "lag", typed_part, typed_order, "category_lag", column_reference(typed_input, "category")),
    window_step("typed-lag-flag", "lag", typed_part, typed_order, "flag_lag", column_reference(typed_input, "flag")),
    window_step("typed-lag-day", "lag", typed_part, typed_order, "day_lag", column_reference(typed_input, "day")),
    window_step("typed-lead-moment", "lead", typed_part, typed_order, "moment_lead", column_reference(typed_input, "moment")),
    window_step("typed-lag-elapsed", "lag", typed_part, typed_order, "elapsed_lag", column_reference(typed_input, "elapsed")),
    window_step(
      "typed-rank-wide", "rank", typed_part, list(sort_rule(typed_input, "wide")), "wide_rank"
    ),
    window_step(
      "typed-rank-category", "rank", typed_part, list(sort_rule(typed_input, "category")), "category_rank"
    ),
    window_step(
      "typed-rank-day", "rank", typed_part, list(sort_rule(typed_input, "day")), "day_rank"
    )
  )
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    index <- index + 1L
    label <- paste("typed window functions", library)
    output <- run_metadata_plan(typed_input, typed_steps, label, 8000L + index, library = library)
    assert_identical(unname(output$count_lag), c(NA_integer_, 5L, NA_integer_, NA_integer_, 4L), paste(label, "integer lag"))
    assert_identical(unname(output$count_lead), c(NA_integer_, 2L, NA_integer_, 7L, NA_integer_), paste(label, "integer lead"))
    assert_identical(class(output$wide_lag), "integer64", paste(label, "lost integer64 class"))
    assert_identical(
      unname(as.character(output$wide_lag)),
      c(NA_character_, "9007199254740993", NA_character_, NA_character_, "2"),
      paste(label, "integer64 lag")
    )
    assert_identical(unname(output$label_lag), c(NA_character_, "x", NA_character_, NA_character_, "z"), paste(label, "character lag"))
    assert_identical(output$category_lag, factor(c(NA, "b", "a", NA, "b"), levels = c("b", "a")), paste(label, "factor lag"))
    assert_identical(unname(output$flag_lag), c(NA, TRUE, NA, NA, TRUE), paste(label, "logical lag"))
    assert_identical(
      unname(output$day_lag),
      as.Date(c(NA, "2024-01-02", NA, NA, "2024-02-03")),
      paste(label, "date lag")
    )
    assert_identical(
      as.double(unname(output$moment_lead), tz = "UTC"),
      as.double(as.POSIXct(c(
        NA, "2024-01-04 05:06:07", NA, "2024-02-04 09:10:11", NA
      ), tz = "UTC")),
      paste(label, "datetime lead")
    )
    assert_identical(
      as.double(unname(output$elapsed_lag), units = "secs"),
      c(NA, 5, NA, NA, 4),
      paste(label, "duration lag")
    )
    assert_identical(unname(output$wide_rank), c(2L, 3L, 1L, 1L, 2L), paste(label, "integer64 ordering"))
    assert_identical(unname(output$category_rank), c(1L, 2L, 3L, 1L, 2L), paste(label, "factor ordering"))
    assert_identical(unname(output$day_rank), c(1L, 3L, 2L, 1L, 2L), paste(label, "date ordering"))
  }

  clock_input <- data.frame(part = c("a", "a", "b"), ord = c(1L, 2L, 1L))
  clock_input$precise <- clock::naive_time_parse(
    c("2026-03-29 02:30:00.000000001", "2026-03-29 02:30:01.999999999", NA),
    format = "%Y-%m-%d %H:%M:%S",
    precision = "nanosecond"
  )
  clock_part <- list(column_reference(clock_input, "part"))
  clock_order <- list(sort_rule(clock_input, "ord"))
  clock_steps <- list(
    window_step("clock-rank", "rank", list(), list(sort_rule(clock_input, "precise")), "precise_rank"),
    window_step("clock-lag", "lag", clock_part, clock_order, "precise_lag", column_reference(clock_input, "precise")),
    window_step("clock-lead", "lead", clock_part, clock_order, "precise_lead", column_reference(clock_input, "precise"))
  )
  clock_output <- run_metadata_plan(clock_input, clock_steps, "clock window functions", 8100L, library = "base")
  assert_identical(unname(clock_output$precise_rank), c(1L, 2L, 3L), "clock ordering rank changed")
  assert_identical(
    format(clock_output$precise_lag),
    c(NA, "2026-03-29T02:30:00.000000001", NA),
    "clock lag changed exact timestamps"
  )
  assert_identical(
    format(clock_output$precise_lead),
    c("2026-03-29T02:30:01.999999999", NA, NA),
    "clock lead changed exact timestamps"
  )
  assert_true(inherits(clock_output$precise_lag, "clock_time_point"), "clock lag lost its clock class")
})

# Multi-column bulk transformations and equal-width, quantile, and custom binning.
local({
  bulk_input <- data.frame(
    low = c(1, 2, NA_real_, 4),
    high = c(10, NA_real_, 30, 40),
    first = c(" a ", "B ", NA_character_, "d"),
    second = c(" X", "y ", "Z", NA_character_),
    stringsAsFactors = FALSE,
    row.names = paste0("bulk-row-", 1:4)
  )
  low <- column_reference(bulk_input, "low")
  high <- column_reference(bulk_input, "high")
  first <- column_reference(bulk_input, "first")
  second <- column_reference(bulk_input, "second")
  steps <- list(
    step_with("bulk-bin-equal", "binColumn", list(
      column = low, method = "equalWidth", binCount = 2L, newColumn = "low_equal"
    )),
    step_with("bulk-bin-quantile", "binColumn", list(
      column = high, method = "quantile", quantile = "quartiles", newColumn = "high_quartile"
    )),
    step_with("bulk-bin-custom", "binColumn", list(
      column = low, method = "custom", thresholds = I(list(1.5, 3)), newColumn = "low_custom"
    )),
    step_with("bulk-strip", "stripText", list(columns = I(list(first, second)))),
    step_with("bulk-capitalize", "capitalizeText", list(columns = I(list(first, second)))),
    step_with("bulk-single-upper", "upperText", list(
      columns = I(list(first)), newColumn = "first_upper"
    )),
    step_with("bulk-fill", "fillMissingValues", list(
      columns = I(list(low, high)),
      replacement = list(kind = "float", value = "0")
    )),
    step_with("bulk-round", "roundNumber", list(
      columns = I(list(low, high)), decimals = 0L
    )),
    step_with("bulk-cast", "castColumn", list(
      columns = I(list(low, high)), dtype = "integer"
    ))
  )
  index <- 0L
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    index <- index + 1L
    label <- paste("bulk transformations", library)
    output <- run_metadata_plan(bulk_input, steps, label, 8200L + index, library = library)
    assert_identical(unname(output$low_equal), c(1L, 1L, NA_integer_, 2L), paste(label, "equal-width bins"))
    assert_identical(unname(output$high_quartile), c(1L, NA_integer_, 2L, 4L), paste(label, "quantile bins"))
    assert_identical(unname(output$low_custom), c(1L, 2L, NA_integer_, 3L), paste(label, "custom bins"))
    assert_identical(output$first, c("A", "B", NA_character_, "D"), paste(label, "first text column"))
    assert_identical(output$second, c("X", "Y", "Z", NA_character_), paste(label, "second text column"))
    assert_identical(output$first_upper, c("A", "B", NA_character_, "D"), paste(label, "single-column output"))
    assert_identical(unname(output$low), c(1L, 2L, 0L, 4L), paste(label, "first numeric column"))
    assert_identical(unname(output$high), c(10L, 0L, 30L, 40L), paste(label, "second numeric column"))
    assert_identical(
      unname(output$low), as.integer(c(1, 2, 0, 4)),
      paste(label, "did not convert the rounded fill values to integer")
    )
  }
})

unsupported_sql_session <- session_id(9800L)
assign("unsupported_sql_frame", data.frame(value = 1L), envir = source_environment)
unsupported_sql_opened <- dispatch("openSession", list(
  sessionId = unsupported_sql_session,
  variableName = "unsupported_sql_frame",
  page = page_window()
))
assert_identical(unsupported_sql_opened$kind, "page", "the R SQL refusal session did not open")
unsupported_sql_preview <- dispatch("previewStep", list(
  sessionId = unsupported_sql_session,
  revision = 0L,
  step = step_with("unsupported-sql", "sqlQuery", list(query = "SELECT * FROM df")),
  page = page_window()
))
assert_identical(unsupported_sql_preview$kind, "error", "the native R runtime accepted a SQL query step")
assert_identical(
  unsupported_sql_preview$code,
  "unsupported_operation",
  "the native R runtime did not reject SQL query as unsupported_operation"
)
unsupported_sql_closed <- dispatch("closeSession", list(sessionId = unsupported_sql_session))
assert_identical(unsupported_sql_closed$kind, "closed", "the R SQL refusal session did not close")
remove("unsupported_sql_frame", envir = source_environment)

agent$dispose()
cat(paste0(
  "complete native-R catalog contract passed: ", length(catalog_cases), " operations across four libraries; ",
  "inspection, undo, flavors, attributes, zero-row, >1024 chunk, and cardinality composition\n"
))
