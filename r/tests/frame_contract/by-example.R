run_frame_contract_case("by-example", local({

by_example_source <- data.frame(
  label = c("alpha", NA_character_, "gamma"),
  value = c(1L, 2L, 3L),
  check.names = FALSE,
  row.names = c("example-a", "example-b", "example-c")
)
by_example_table <- data.table::as.data.table(by_example_source)
data.table::setkey(by_example_table, value)
by_example_qdt <- collapse::qDT(by_example_source)
data.table::setkey(by_example_qdt, value)
by_example_cases <- list(
  list(label = "base data.frame", frame = by_example_source),
  list(label = "tibble", frame = tibble::as_tibble(by_example_source, .name_repair = "minimal")),
  list(label = "data.table", frame = by_example_table),
  list(label = "collapse qDF", frame = collapse::qDF(by_example_source)),
  list(label = "collapse qTBL", frame = collapse::qTBL(by_example_source)),
  list(label = "collapse qDT", frame = by_example_qdt)
)
for (case in by_example_cases) {
  source_bytes <- serialize(case$frame, NULL, version = 3L)
  source_capture <- openwrangler_r_frame_contract$capture_frame(case$frame)
  result <- openwrangler_r_frame_contract$by_example_column_at(
    case$frame,
    c(1L, 2L),
    c("label", "value"),
    "example result",
    "character",
    function(columns) {
      columns[[1L]][[1L]] <- "alpha"
      ifelse(
        is.na(columns[[1L]]) | is.na(columns[[2L]]),
        NA_character_,
        paste0(columns[[1L]], ":", columns[[2L]])
      )
    }
  )
  output_ids <- c("r:c:0", "r:c:1", "c:step:by-example:0")
  result_capture <- openwrangler_r_frame_contract$capture_frame(
    result,
    nullability_source = source_capture,
    source_positions = c(1L, 2L, 1L),
    output_ids = output_ids,
    by_example_positions = 3L,
    by_example_kinds = "character"
  )
  assert_identical(class(result), class(case$frame), sprintf("byExample changed %s classes", case$label))
  assert_identical(
    result_capture$descriptor$dataframeFlavor,
    source_capture$descriptor$dataframeFlavor,
    sprintf("byExample changed %s flavor", case$label)
  )
  assert_identical(
    result_capture$descriptor$frameSemantics$rowNames,
    source_capture$descriptor$frameSemantics$rowNames,
    sprintf("byExample changed %s row-name semantics", case$label)
  )
  assert_identical(
    result_capture$descriptor$frameSemantics$keyColumnIds,
    source_capture$descriptor$frameSemantics$keyColumnIds,
    sprintf("byExample changed %s key identities", case$label)
  )
  assert_identical(result[[3L]], c("alpha:1", NA_character_, "gamma:3"), "byExample returned wrong text")
  assert_identical(
    vapply(result_capture$descriptor$schema, `[[`, character(1L), "id"),
    output_ids,
    sprintf("byExample changed %s stable identities", case$label)
  )
  assert_identical(
    result_capture$descriptor$schema[[3L]]$nullable,
    TRUE,
    sprintf("byExample lost %s output nullability", case$label)
  )
  assert_identical(
    serialize(case$frame, NULL, version = 3L),
    source_bytes,
    sprintf("byExample mutated its %s source", case$label)
  )
}

by_example_duration <- data.frame(elapsed = as.difftime(c(1, NA, 3), units = "hours"))
by_example_duration_capture <- openwrangler_r_frame_contract$capture_frame(by_example_duration)
by_example_duration_result <- openwrangler_r_frame_contract$by_example_column_at(
  by_example_duration,
  1L,
  "elapsed",
  "elapsed copy",
  "difftime",
  function(columns) columns[[1L]]
)
by_example_duration_result_capture <- openwrangler_r_frame_contract$capture_frame(
  by_example_duration_result,
  nullability_source = by_example_duration_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:duration:0"),
  by_example_positions = 2L,
  by_example_kinds = "difftime"
)
assert_identical(
  by_example_duration_result_capture$descriptor$schema[[2L]]$semantics$units,
  "hours",
  "byExample changed direct duration units"
)

by_example_factor <- data.frame(
  category = ordered(c("low", NA, "high"), levels = c("low", "high"))
)
by_example_factor_capture <- openwrangler_r_frame_contract$capture_frame(by_example_factor)
by_example_factor_result <- openwrangler_r_frame_contract$by_example_column_at(
  by_example_factor,
  1L,
  "category",
  "category copy",
  "factor",
  function(columns) columns[[1L]]
)
by_example_factor_result_capture <- openwrangler_r_frame_contract$capture_frame(
  by_example_factor_result,
  nullability_source = by_example_factor_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:factor:0"),
  by_example_positions = 2L,
  by_example_kinds = "factor"
)
assert_identical(
  by_example_factor_result[[2L]],
  by_example_factor[[1L]],
  "byExample changed direct factor values or attributes"
)
assert_identical(
  by_example_factor_result_capture$descriptor$schema[[2L]]$semantics,
  by_example_factor_capture$descriptor$schema[[1L]]$semantics,
  "byExample changed direct factor semantics"
)

by_example_nonmissing <- data.frame(value = c(1L, 2L))
by_example_nonmissing_capture <- openwrangler_r_frame_contract$capture_live_frame(
  function() by_example_nonmissing
)
by_example_nonmissing_result <- openwrangler_r_frame_contract$by_example_column_at(
  by_example_nonmissing,
  1L,
  "value",
  "value copy",
  "integer",
  function(columns) columns[[1L]]
)
by_example_nonmissing_result_capture <- openwrangler_r_frame_contract$capture_frame(
  by_example_nonmissing_result,
  nullability_source = by_example_nonmissing_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:nonmissing:0"),
  by_example_positions = 2L,
  by_example_kinds = "integer"
)
assert_identical(
  by_example_nonmissing_result_capture$descriptor$schema[[1L]]$nullable,
  TRUE,
  "a live byExample source lost conservative nullability"
)
assert_identical(
  by_example_nonmissing_result_capture$descriptor$schema[[2L]]$nullable,
  FALSE,
  "byExample did not derive exact output nullability"
)

by_example_chunk_rows <- 2L * 1024L + 3L
by_example_chunk_source <- data.frame(
  label = sprintf("row-%04d", seq_len(by_example_chunk_rows)),
  value = seq_len(by_example_chunk_rows),
  check.names = FALSE
)
by_example_chunk_source_before <- serialize(by_example_chunk_source, NULL, version = 3L)
by_example_chunk_result <- openwrangler_r_frame_contract$by_example_column_at(
  by_example_chunk_source,
  c(1L, 2L),
  c("label", "value"),
  "chunk result",
  "character",
  function(columns) paste0(columns[[1L]], ":", columns[[2L]])
)
assert_identical(
  by_example_chunk_result$`chunk result`,
  sprintf("row-%04d:%d", seq_len(by_example_chunk_rows), seq_len(by_example_chunk_rows)),
  "byExample changed its output rows"
)
assert_identical(
  serialize(by_example_chunk_source, NULL, version = 3L),
  by_example_chunk_source_before,
  "byExample evaluation mutated its source"
)

for (named_table_case in list(
  list(label = "data.table", value = data.table::data.table(value = 1:3)),
  list(label = "collapse qDT", value = collapse::qDT(data.frame(value = 1:3)))
)) {
  named_table_source <- named_table_case$value
  data.table::setattr(.subset2(named_table_source, 1L), "names", c("first", NA_character_, "third"))
  named_table_source_before <- serialize(named_table_source, NULL, version = 3L)
  named_table_result <- openwrangler_r_frame_contract$by_example_column_at(
    named_table_source,
    1L,
    "value",
    "value copy",
    "integer",
    function(columns) columns[[1L]]
  )
  assert_identical(
    attr(.subset2(named_table_result, 2L), "names", exact = TRUE),
    c("first", NA_character_, "third"),
    sprintf("byExample dropped %s output element names", named_table_case$label)
  )
  assert_identical(
    attr(.subset2(named_table_result, 1L), "names", exact = TRUE),
    c("first", NA_character_, "third"),
    sprintf("byExample dropped retained %s element names", named_table_case$label)
  )
  invisible(openwrangler_r_frame_contract$capture_frame(named_table_result))
  assert_identical(
    serialize(named_table_source, NULL, version = 3L),
    named_table_source_before,
    sprintf("byExample mutated the %s source with element names", named_table_case$label)
  )
}

# By Example has no aggregate output cap: a column past the former 64 MiB limit is evaluated in full.
by_example_large_rows <- openwrangler_r_frame_contract$limits$operationOutputBytes %/% 8L + 1L
by_example_large_source <- structure(
  list(value = seq_len(by_example_large_rows)),
  class = "data.frame",
  row.names = .set_row_names(by_example_large_rows)
)
by_example_large_result <- openwrangler_r_frame_contract$by_example_column_at(
  by_example_large_source,
  1L,
  "value",
  "large",
  "character",
  function(columns) rep.int("x", length(columns[[1L]]))
)
assert_identical(unique(by_example_large_result$large), "x", "byExample refused a large text output")
rm(by_example_large_source, by_example_large_result)

assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    c(1L, 1L),
    c("label", "label"),
    "result",
    "character",
    identity
  ),
  "source positions"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    1L,
    "stale",
    "result",
    "character",
    identity
  ),
  "source names"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    1L,
    "label",
    "value",
    "character",
    identity
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    1L,
    "label",
    "result",
    "character",
    function(columns) list(columns[[1L]])
  ),
  "invalid R column"
)
by_example_storage_source <- data.frame(value = c(1L, 2L), check.names = FALSE)
by_example_storage_source_before <- serialize(by_example_storage_source, NULL, version = 3L)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_storage_source,
    1L,
    "value",
    "forged integer64",
    "integer64",
    function(columns) structure(columns[[1L]], class = "integer64")
  ),
  "invalid R column"
)
assert_identical(
  serialize(by_example_storage_source, NULL, version = 3L),
  by_example_storage_source_before,
  "a malformed integer64 byExample result mutated its source"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_storage_source,
    1L,
    "value",
    "forged factor",
    "factor",
    function(columns) structure(c(0L, 2L), levels = "only", class = "factor")
  ),
  "invalid factor codes"
)
assert_identical(
  serialize(by_example_storage_source, NULL, version = 3L),
  by_example_storage_source_before,
  "a malformed factor byExample result mutated its source"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_storage_source,
    1L,
    "value",
    "nested factor metadata",
    "factor",
    function(columns) {
      levels <- structure("only", class = "AsIs")
      attr(levels, "payload") <- raw(openwrangler_r_frame_contract$limits$operationOutputBytes + 1L)
      structure(c(1L, 1L), levels = levels, class = "factor")
    }
  ),
  "unsupported nested attributes"
)
assert_identical(
  serialize(by_example_storage_source, NULL, version = 3L),
  by_example_storage_source_before,
  "oversized nested factor metadata mutated its source"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_storage_source,
    1L,
    "value",
    "bad timezone",
    "datetime",
    function(columns) structure(
      as.double(columns[[1L]]),
      class = c("POSIXct", "POSIXt"),
      tzone = c("UTC", "GMT")
    )
  ),
  "invalid datetime timezone"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_storage_source,
    1L,
    "value",
    "bad duration",
    "difftime",
    function(columns) structure(as.double(columns[[1L]]), class = "difftime", units = "fortnights")
  ),
  "invalid difftime units"
)
assert_identical(
  serialize(by_example_storage_source, NULL, version = 3L),
  by_example_storage_source_before,
  "malformed temporal byExample attributes mutated their source"
)

by_example_attribute_rows <- openwrangler_r_frame_contract$limits$operationOutputBytes %/% 8L
by_example_attribute_source <- structure(
  list(value = seq_len(by_example_attribute_rows)),
  class = "data.frame",
  row.names = .set_row_names(by_example_attribute_rows)
)
for (attribute_case in list(
  list(
    kind = "datetime",
    attribute = "tzone",
    expected = "UTC",
    evaluator = function(columns) structure(as.double(columns[[1L]]), class = c("POSIXct", "POSIXt"), tzone = "UTC")
  ),
  list(
    kind = "difftime",
    attribute = "units",
    expected = "hours",
    evaluator = function(columns) structure(as.double(columns[[1L]]), class = "difftime", units = "hours")
  )
)) {
  attribute_result <- openwrangler_r_frame_contract$by_example_column_at(
    by_example_attribute_source,
    1L,
    "value",
    "temporal",
    attribute_case$kind,
    attribute_case$evaluator
  )
  assert_identical(
    attr(attribute_result$temporal, attribute_case$attribute, exact = TRUE),
    attribute_case$expected,
    sprintf("byExample refused or changed a large %s output", attribute_case$kind)
  )
}
rm(by_example_attribute_source, attribute_result)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    1L,
    "label",
    "result",
    "character",
    function(columns) columns[[1L]][1:2]
  ),
  "invalid R column"
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_source,
    1L,
    "label",
    "result",
    "character",
    function(columns) {
      value <- strrep("x", openwrangler_r_frame_contract$limits$textBytes + 1L)
      rep.int(value, length(columns[[1L]]))
    }
  ),
  "exceeds 8192 UTF-8 bytes"
)
by_example_private_source <- data.frame(
  `__open_wrangler_internal_row_id_hidden` = c("a", "b"),
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$by_example_column_at(
    by_example_private_source,
    1L,
    "__open_wrangler_internal_row_id_hidden",
    "result",
    "character",
    function(columns) columns[[1L]]
  ),
  "reserved-column-name"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    by_example_duration_result,
    nullability_source = by_example_duration_capture,
    source_positions = c(1L, 1L),
    output_ids = c("r:c:0", "c:step:duration:0"),
    by_example_positions = 2L,
    by_example_kinds = "character"
  ),
  "invalid by-example output"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    by_example_duration_result,
    nullability_source = by_example_duration_capture,
    source_positions = c(1L, 1L),
    output_ids = c("r:c:0", "c:step:duration:0"),
    by_example_positions = 2L
  ),
  "positions and semantic kinds"
)

}))
