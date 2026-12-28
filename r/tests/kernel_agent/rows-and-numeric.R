source("r/tests/kernel_agent_rows.R", local = FALSE)

numeric_step <- function(id, kind, position, name, decimals = NULL, new_column = NULL) {
  params <- list(column = list(id = sprintf("r:c:%d", position - 1L), name = name))
  if (!is.null(decimals)) params$decimals <- decimals
  if (!is.null(new_column)) params$newColumn <- new_column
  list(id = id, kind = kind, params = params)
}
source_environment$numeric_frame <- data.frame(
  rounded = c(15, 25, -15, -25, NA_real_, NaN, Inf, -Inf),
  floored = c(1.9, -1.1, NA_real_, NaN, Inf, -Inf, 2, -2),
  ceiled = c(1.1, -1.9, NA_real_, NaN, Inf, -Inf, 2, -2),
  integer_value = c(1L, -2L, NA_integer_, 3L, 4L, 5L, 6L, 7L),
  text = rep("not numeric", 8L),
  row.names = sprintf("numeric-%d", seq_len(8L)),
  check.names = FALSE
)
numeric_before <- unserialize(serialize(source_environment$numeric_frame, NULL, version = 3L))
numeric_open <- dispatch(
  "openSession",
  list(sessionId = numeric_session_id, variableName = "numeric_frame", page = page_window())
)
assert_identical(numeric_open$kind, "page", "the R numeric-transform session did not open")
numeric_fractional_decimals <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 0L,
    step = numeric_step("fractional-round", "roundNumber", 1L, "rounded", 0.5),
    page = page_window()
  )
)
assert_identical(numeric_fractional_decimals$kind, "error", "R Round accepted fractional decimal places")
assert_identical(numeric_fractional_decimals$code, "invalid_request", "the R Round precision diagnostic changed")
numeric_text_error <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 0L,
    step = numeric_step("text-round", "roundNumber", 5L, "text", 0L),
    page = page_window()
  )
)
assert_identical(numeric_text_error$kind, "error", "R Round accepted a text column")
assert_identical(numeric_text_error$code, "invalid_request", "the R Round type diagnostic changed")

numeric_round_preview <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 0L,
    step = numeric_step("round-ties", "roundNumber", 1L, "rounded", -1L),
    page = page_window(column_offset = 0L, column_limit = 1L)
  )
)
assert_identical(numeric_round_preview$kind, "stepPreview", "R Round did not preview")
assert_identical(numeric_round_preview$page$page$columnIds, list("r:c:0"), "in-place R Round changed lineage")
assert_identical(numeric_round_preview$diff$changedCells, 4L, "R Round returned an inexact cell diff")
assert_identical(
  vapply(numeric_round_preview$diff$cells, function(cell) as.character(cell$after$raw), character(1L)),
  c("20", "20", "-20", "-20"),
  "R Round did not use ties-to-even semantics"
)
numeric_round_apply <- dispatch(
  "applyDraft",
  list(sessionId = numeric_session_id, revision = 1L, page = page_window())
)
assert_identical(numeric_round_apply$action, "apply", "R Round did not apply")

numeric_floor_preview <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 2L,
    step = numeric_step("floor-copy", "floorNumber", 2L, "floored", new_column = "floor result"),
    page = page_window(column_offset = 5L, column_limit = 1L)
  )
)
assert_identical(numeric_floor_preview$kind, "stepPreview", "derived R Floor did not preview")
assert_identical(
  numeric_floor_preview$page$page$columnIds,
  list("c:step:floor-copy:0"),
  "derived R Floor lost its stable output identity"
)
assert_identical(numeric_floor_preview$diff$addedColumns, list("floor result"), "derived R Floor lost its diff")
numeric_floor_page <- dispatch(
  "getPage",
  list(sessionId = numeric_session_id, page = page_window(column_offset = 5L, column_limit = 1L))
)
assert_identical(numeric_floor_page$kind, "page", "the active R Floor draft could not page its derived column")
assert_identical(
  vapply(
    numeric_floor_page$page$page$rows[seq_len(2L)],
    function(row) as.character(row$values[[1L]]$raw),
    character(1L),
    USE.NAMES = FALSE
  ),
  c("1", "-2"),
  "the active R Floor draft returned the wrong derived values"
)
numeric_floor_apply <- dispatch(
  "applyDraft",
  list(sessionId = numeric_session_id, revision = 3L, page = page_window())
)
assert_identical(numeric_floor_apply$action, "apply", "derived R Floor did not apply")

numeric_ceil_preview <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 4L,
    step = numeric_step("ceil-in-place", "ceilNumber", 3L, "ceiled"),
    page = page_window(column_offset = 2L, column_limit = 1L)
  )
)
assert_identical(numeric_ceil_preview$kind, "stepPreview", "in-place R Ceiling did not preview")
assert_identical(numeric_ceil_preview$diff$changedCells, 2L, "R Ceiling returned an inexact cell diff")
numeric_ceil_apply <- dispatch(
  "applyDraft",
  list(sessionId = numeric_session_id, revision = 5L, page = page_window())
)
assert_identical(numeric_ceil_apply$action, "apply", "in-place R Ceiling did not apply")

numeric_integer_preview <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_session_id,
    revision = 6L,
    step = numeric_step("floor-integer", "floorNumber", 4L, "integer_value", new_column = "integer floor"),
    page = page_window(column_offset = 6L, column_limit = 1L)
  )
)
assert_identical(numeric_integer_preview$kind, "stepPreview", "R Floor did not accept an integer column")
assert_identical(
  numeric_integer_preview$page$schema[[7L]]$rawType,
  "double",
  "R Floor did not expose the base-R numeric result type"
)
numeric_integer_apply <- dispatch(
  "applyDraft",
  list(sessionId = numeric_session_id, revision = 7L, page = page_window())
)
assert_identical(numeric_integer_apply$action, "apply", "R integer Floor did not apply")
if (
  !grepl("round(", numeric_integer_apply$code, fixed = TRUE) ||
    !grepl("floor(", numeric_integer_apply$code, fixed = TRUE) ||
    !grepl("ceiling(", numeric_integer_apply$code, fixed = TRUE)
) {
  stop("generated R numeric code lost its native rounding expressions", call. = FALSE)
}
assign("numeric_frame", source_environment$numeric_frame, envir = .GlobalEnv)
eval(parse(text = numeric_integer_apply$code), envir = .GlobalEnv)
numeric_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(numeric_generated$rounded, c(20, 20, -20, -20, NA_real_, NaN, Inf, -Inf), "generated R Round changed values")
assert_identical(numeric_generated$`floor result`, c(1, -2, NA_real_, NaN, Inf, -Inf, 2, -2), "generated R Floor changed values")
assert_identical(numeric_generated$ceiled, c(2, -1, NA_real_, NaN, Inf, -Inf, 2, -2), "generated R Ceiling changed values")
assert_identical(
  numeric_generated$`integer floor`,
  c(1, -2, NA_real_, 3, 4, 5, 6, 7),
  "generated R Floor changed integer values"
)
assert_identical(row.names(numeric_generated), row.names(numeric_before), "generated R numeric tools changed row names")
assert_identical(get("numeric_frame", envir = .GlobalEnv), numeric_before, "generated R numeric code mutated its source")
assert_identical(source_environment$numeric_frame, numeric_before, "the R numeric lifecycle mutated its source")
rm("numeric_frame", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = numeric_session_id)))

source_environment$numeric_table <- data.table::data.table(
  primary_key = c(1.5, 2.5),
  payload = c(1.1, -1.1),
  row_marker = c("first", "second")
)
data.table::setkey(source_environment$numeric_table, primary_key)
numeric_table_before <- data.table::copy(source_environment$numeric_table)
numeric_table_open <- dispatch(
  "openSession",
  list(sessionId = numeric_table_session_id, variableName = "numeric_table", page = page_window())
)
assert_identical(numeric_table_open$kind, "page", "the R numeric data.table session did not open")
numeric_key <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_table_session_id,
    revision = 0L,
    step = numeric_step("round-key", "roundNumber", 1L, "primary_key", 0L),
    page = page_window()
  )
)
assert_identical(numeric_key$kind, "stepPreview", "R Round could not replace a data.table key column")
assert_identical(numeric_key$page$frameSemantics$keyColumnIds, list(), "in-place R Round kept a stale data.table key")
numeric_key_discard <- dispatch(
  "discardDraft",
  list(sessionId = numeric_table_session_id, revision = 1L, page = page_window())
)
assert_identical(numeric_key_discard$action, "discard", "R data.table key Round did not discard")
numeric_key_copy <- dispatch(
  "previewStep",
  list(
    sessionId = numeric_table_session_id,
    revision = 2L,
    step = numeric_step("round-key-copy", "roundNumber", 1L, "primary_key", 0L, "rounded key"),
    page = page_window()
  )
)
assert_identical(numeric_key_copy$kind, "stepPreview", "derived R Round could not read a data.table key")
assert_identical(numeric_key_copy$page$frameSemantics$keyColumnIds, list("r:c:0"), "derived R Round lost the key")
numeric_table_apply <- dispatch(
  "applyDraft",
  list(sessionId = numeric_table_session_id, revision = 3L, page = page_window())
)
assign("numeric_table", source_environment$numeric_table, envir = .GlobalEnv)
eval(parse(text = numeric_table_apply$code), envir = .GlobalEnv)
numeric_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(data.table::key(numeric_table_generated), "primary_key", "generated R Round lost the data.table key")
assert_identical(numeric_table_generated$`rounded key`, c(2, 2), "generated R Round changed key-copy values")
assert_identical(numeric_table_generated$row_marker, numeric_table_before$row_marker, "generated R Round changed keyed row order")
assert_identical(get("numeric_table", envir = .GlobalEnv), numeric_table_before, "generated R Round mutated its data.table source")
rm("numeric_table", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = numeric_table_session_id)))

if (requireNamespace("bit64", quietly = TRUE)) {
  source_environment$numeric_integer64 <- data.frame(
    big = bit64::as.integer64(c("9007199254740993", "15", "25", "-15", "-25", NA)),
    extreme = bit64::as.integer64(c("9223372036854775807", "1", "2", "3", "4", NA)),
    check.names = FALSE
  )
  numeric_integer64_before <- unserialize(serialize(source_environment$numeric_integer64, NULL, version = 3L))
  numeric_integer64_open <- dispatch(
    "openSession",
    list(sessionId = numeric_integer64_session_id, variableName = "numeric_integer64", page = page_window())
  )
  assert_identical(numeric_integer64_open$kind, "page", "the R integer64 numeric session did not open")
  numeric_integer64_overflow <- dispatch(
    "previewStep",
    list(
      sessionId = numeric_integer64_session_id,
      revision = 0L,
      step = numeric_step("round-integer64-overflow", "roundNumber", 2L, "extreme", -1L),
      page = page_window()
    )
  )
  assert_identical(numeric_integer64_overflow$kind, "error", "R Round silently overflowed integer64")
  assert_identical(numeric_integer64_overflow$code, "invalid_request", "the R integer64 overflow diagnostic changed")
  numeric_integer64_preview <- dispatch(
    "previewStep",
    list(
      sessionId = numeric_integer64_session_id,
      revision = 0L,
      step = numeric_step("round-integer64", "roundNumber", 1L, "big", -1L),
      page = page_window(column_offset = 0L, column_limit = 1L)
    )
  )
  assert_identical(numeric_integer64_preview$kind, "stepPreview", "R Round did not preview integer64")
  assert_identical(numeric_integer64_preview$page$schema[[1L]]$rawType, "integer64", "R Round narrowed integer64")
  assert_identical(
    vapply(
      numeric_integer64_preview$page$page$rows[seq_len(5L)],
      function(row) as.character(row$values[[1L]]$raw),
      character(1L),
      USE.NAMES = FALSE
    ),
    c("9007199254740990", "20", "20", "-20", "-20"),
    "live R Round lost integer64 precision or ties-to-even semantics"
  )
  assert_identical(
    numeric_integer64_preview$page$page$rows[[6L]]$values[[1L]]$kind,
    "null",
    "live R Round did not preserve integer64 NA"
  )
  numeric_integer64_apply <- dispatch(
    "applyDraft",
    list(sessionId = numeric_integer64_session_id, revision = 1L, page = page_window())
  )
  if (!grepl("round_integer64", numeric_integer64_apply$code, fixed = TRUE)) {
    stop("generated R Round lost its exact integer64 helper", call. = FALSE)
  }
  assign("numeric_integer64", source_environment$numeric_integer64, envir = .GlobalEnv)
  eval(parse(text = numeric_integer64_apply$code), envir = .GlobalEnv)
  numeric_integer64_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_identical(
    as.character(numeric_integer64_generated$big),
    c("9007199254740990", "20", "20", "-20", "-20", NA_character_),
    "generated R Round lost integer64 precision or ties-to-even semantics"
  )
  assert_identical(get("numeric_integer64", envir = .GlobalEnv), numeric_integer64_before, "generated R Round mutated its integer64 source")
  assert_identical(source_environment$numeric_integer64, numeric_integer64_before, "R Round mutated its integer64 source")
  rm("numeric_integer64", "open_wrangler_result", envir = .GlobalEnv)
  invisible(dispatch("closeSession", list(sessionId = numeric_integer64_session_id)))
}

assert_generated_scale_flavor <- function(session_id, variable_name, source, expected = c(0, 0.5, 1)) {
  source_before <- if (inherits(source, "data.table")) {
    data.table::copy(source)
  } else {
    unserialize(serialize(source, NULL, version = 3L))
  }
  assign(variable_name, source, envir = source_environment)
  opened <- dispatch(
    "openSession",
    list(sessionId = session_id, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("%s did not open for R Min-max scale", variable_name))
  preview <- dispatch(
    "previewStep",
    list(
      sessionId = session_id,
      revision = 0L,
      step = numeric_step(paste0(variable_name, "-scale"), "minMaxScale", 1L, "value", new_column = "scaled"),
      page = page_window()
    )
  )
  assert_identical(preview$kind, "stepPreview", sprintf("%s did not preview R Min-max scale", variable_name))
  assert_identical(preview$page$schema[[3L]]$rawType, "double", "live R Min-max did not return doubles")
  assert_identical(preview$page$schema[[3L]]$type, "float", "live R Min-max returned the wrong column type")
  assert_identical(preview$page$schema[[3L]]$nullable, TRUE, "live R Min-max lost possible missing values")
  scaled_cells <- lapply(preview$page$page$rows, function(row) row$values[[3L]])
  assert_identical(
    vapply(scaled_cells, `[[`, character(1L), "kind", USE.NAMES = FALSE),
    ifelse(is.na(expected), "null", "number"),
    sprintf("live %s Min-max changed typed values", variable_name)
  )
  assert_identical(
    vapply(scaled_cells, function(cell) {
      if (identical(cell$kind, "null")) NA_real_ else as.numeric(cell$raw)
    }, numeric(1L), USE.NAMES = FALSE),
    expected,
    sprintf("live %s Min-max changed values", variable_name)
  )
  applied <- dispatch(
    "applyDraft",
    list(sessionId = session_id, revision = 1L, page = page_window())
  )
  assign(variable_name, source, envir = .GlobalEnv)
  eval(parse(text = applied$code), envir = .GlobalEnv)
  generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_identical(class(generated), class(source), sprintf("generated %s Min-max changed dataframe flavor", variable_name))
  assert_identical(generated$scaled, expected, sprintf("generated %s Min-max changed values", variable_name))
  assert_identical(generated$marker, source_before$marker, sprintf("generated %s Min-max changed row order", variable_name))
  assert_identical(get(variable_name, envir = .GlobalEnv), source_before, sprintf("generated %s Min-max mutated source", variable_name))
  assert_identical(get(variable_name, envir = source_environment), source_before, sprintf("live %s Min-max mutated source", variable_name))
  rm(list = c(variable_name, "open_wrangler_result"), envir = .GlobalEnv)
  invisible(dispatch("closeSession", list(sessionId = session_id)))
  invisible(applied$code)
}

scale_flavor_source <- data.frame(value = c(10, 20, 30), marker = c("a", "b", "c"), check.names = FALSE)
scale_generated_integer64_code <- assert_generated_scale_flavor(
  scale_session_id,
  "scale_generated_integer64",
  tibble::tibble(
    value = bit64::as.integer64(c("9007199254740992", "9007199254740993", "9007199254740994", NA_character_)),
    marker = c("a", "b", "c", "d")
  ),
  expected = c(0, 0.5, 1, NA_real_)
)
assert_generated_scale_flavor(
  scale_tibble_session_id,
  "scale_tibble",
  tibble::as_tibble(scale_flavor_source, .name_repair = "minimal")
)
assert_generated_scale_flavor(
  scale_collapse_frame_session_id,
  "scale_collapse_frame",
  collapse::qDF(scale_flavor_source)
)
assert_generated_scale_flavor(
  scale_collapse_tibble_session_id,
  "scale_collapse_tibble",
  collapse::qTBL(scale_flavor_source)
)
assert_generated_scale_flavor(
  scale_collapse_table_session_id,
  "scale_collapse_table",
  collapse::qDT(scale_flavor_source)
)

generated_integer64_cases <- list(
  list(
    label = "adjacent negative integer64 values",
    values = c("-9223372036854775807", "-9223372036854775806", "-9223372036854775805"),
    expected = c(0, 0.5, 1)
  ),
  list(
    label = "the full supported signed integer64 range",
    values = c("-9223372036854775807", "0", "9223372036854775807"),
    expected = c(0, 0.5, 1)
  )
)
for (generated_case in generated_integer64_cases) {
  generated_source <- tibble::tibble(
    value = bit64::as.integer64(generated_case$values),
    marker = seq_along(generated_case$values)
  )
  generated_source_before <- serialize(generated_source, NULL, version = 3L)
  assign("scale_generated_integer64", generated_source, envir = .GlobalEnv)
  eval(parse(text = scale_generated_integer64_code), envir = .GlobalEnv)
  generated_result <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  if (!isTRUE(all.equal(
    generated_result$scaled,
    generated_case$expected,
    tolerance = .Machine$double.eps,
    check.attributes = FALSE
  ))) {
    stop(sprintf("generated R Min-max changed %s", generated_case$label), call. = FALSE)
  }
  assert_identical(
    serialize(get("scale_generated_integer64", envir = .GlobalEnv), NULL, version = 3L),
    generated_source_before,
    sprintf("generated R Min-max mutated %s", generated_case$label)
  )
  rm("scale_generated_integer64", "open_wrangler_result", envir = .GlobalEnv)
}

monotonic_generated_source <- tibble::tibble(
  value = bit64::as.integer64(c(
    "0",
    "8999999000001999999",
    "8999999000002000000",
    "9223372036854775807"
  )),
  marker = seq_len(4L)
)
monotonic_generated_before <- serialize(monotonic_generated_source, NULL, version = 3L)
assign("scale_generated_integer64", monotonic_generated_source, envir = .GlobalEnv)
eval(parse(text = scale_generated_integer64_code), envir = .GlobalEnv)
monotonic_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)$scaled
if (!all(diff(monotonic_generated) >= 0)) {
  stop("generated R Min-max reversed adjacent integer64 values across an internal limb boundary", call. = FALSE)
}
assert_identical(
  serialize(get("scale_generated_integer64", envir = .GlobalEnv), NULL, version = 3L),
  monotonic_generated_before,
  "generated R Min-max mutated its monotonicity source"
)
rm("scale_generated_integer64", "open_wrangler_result", envir = .GlobalEnv)
