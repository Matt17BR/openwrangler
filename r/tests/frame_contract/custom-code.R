run_frame_contract_case("custom-code", local({

custom_source_base <- data.frame(
  duplicate = c(10L, 20L, 30L),
  middle = c(1, 2, 3),
  duplicate = c("a", "b", "c"),
  check.names = FALSE,
  row.names = c("source-a", "source-b", "source-c")
)
custom_flavor_cases <- list(
  list(label = "base data.frame", frame = custom_source_base, flavor = "r.data.frame"),
  list(
    label = "tibble",
    frame = tibble::as_tibble(custom_source_base, .name_repair = "minimal"),
    flavor = "r.tibble"
  ),
  list(label = "data.table", frame = data.table::as.data.table(custom_source_base), flavor = "r.data.table"),
  list(label = "collapse qDF", frame = collapse::qDF(custom_source_base), flavor = "r.data.frame"),
  list(label = "collapse qTBL", frame = collapse::qTBL(custom_source_base), flavor = "r.tibble"),
  list(label = "collapse qDT", frame = collapse::qDT(custom_source_base), flavor = "r.data.table")
)
for (case_index in seq_along(custom_flavor_cases)) {
  case <- custom_flavor_cases[[case_index]]
  source <- case$frame
  source_before <- serialize(source, NULL, version = 3L)
  source_capture <- openwrangler_r_frame_contract$capture_frame(source)
  isolated <- openwrangler_r_frame_contract$isolate_custom_code_input(source_capture)
  if (identical(case$flavor, "r.data.table")) {
    data.table::set(isolated, j = 2L, value = c(101, 102, 103))
    output <- data.table::copy(source)[, c(3L, 1L, 2L, 2L), with = FALSE]
  } else {
    isolated[[2L]] <- c(101, 102, 103)
    output <- source[c(3L, 1L, 2L, 2L)]
  }
  names(output) <- c("duplicate", "duplicate", "fresh", "middle")
  output <- if (identical(case$flavor, "r.data.table")) {
    output <- output[2:1]
    data.table::setkeyv(output, "middle")
    output
  } else {
    output[2:1, , drop = FALSE]
  }
  if (!identical(case$flavor, "r.data.table")) {
    attr(output, "row.names") <- c("output-b", "output-a")
  }
  output_names <- c("element-one", "element-two")
  if (identical(case$flavor, "r.data.table")) {
    data.table::setattr(.subset2(output, 1L), "names", output_names)
  } else {
    output_storage <- unclass(output)
    attr(output_storage[[1L]], "names") <- output_names
    attr(output_storage, "class") <- class(output)
    output <- output_storage
  }
  result_capture <- openwrangler_r_frame_contract$capture_custom_code_result(
    output,
    source_capture,
    paste0("custom-lineage-", case_index)
  )
  result_page <- openwrangler_r_frame_contract$materialize_page(
    result_capture,
    row_limit = 2L,
    column_limit = 4L
  )
  expected_ids <- c(
    "r:c:0",
    "r:c:2",
    paste0("c:step:custom-lineage-", case_index, ":0"),
    "r:c:1"
  )
  assert_identical(result_page$dataframeFlavor, case$flavor, paste(case$label, "custom flavor changed"))
  assert_identical(
    vapply(result_page$schema, `[[`, character(1L), "id"),
    expected_ids,
    paste(case$label, "did not use FIFO duplicate-name lineage")
  )
  assert_identical(
    result_page$page$columnIds,
    I(expected_ids),
    paste(case$label, "custom page identities changed")
  )
  assert_identical(
    vapply(result_page$page$rows, `[[`, character(1L), "id"),
    c("r:r:3", "r:r:4"),
    paste(case$label, "did not allocate fresh row identities")
  )
  assert_identical(result_page$shape$rows, 5, paste(case$label, "did not advance the row identity domain"))
  assert_identical(result_page$page$totalRows, 2L, paste(case$label, "reported the wrong physical row count"))
  result_snapshot <- get("snapshot", envir = result_capture, inherits = FALSE)
  assert_identical(
    attr(.subset2(result_snapshot, 1L), "names", exact = TRUE),
    output_names,
    paste(case$label, "custom snapshot changed element names")
  )
  if (identical(case$flavor, "r.data.table")) {
    assert_identical(
      result_page$frameSemantics$keyColumnIds,
      I("r:c:1"),
      paste(case$label, "did not dynamically remap its key identity")
    )
  } else {
    assert_identical(
      attr(result_snapshot, "row.names", exact = TRUE),
      c("output-b", "output-a"),
      paste(case$label, "custom snapshot changed explicit row names")
    )
  }
  assert_identical(
    serialize(source, NULL, version = 3L),
    source_before,
    paste(case$label, "custom capture or isolated mutation changed the source")
  )
}

custom_validation_source <- openwrangler_r_frame_contract$capture_frame(
  data.frame(value = 1:2, check.names = FALSE)
)
local({
  value <- data.frame(id = 1:3, score = c(1, NA_real_, 3),
    day = as.Date(c("2026-01-01", NA, "2026-01-03")),
    label = factor(c("a", NA, "b")),
    wide = bit64::as.integer64(c("9007199254740993", NA, "9007199254740994")))
  frames <- list(value, tibble::as_tibble(value), data.table::as.data.table(value))
  flavors <- c("r.data.frame", "r.tibble", "r.data.table")
  for (source_index in seq_along(frames)) {
    source <- frames[[source_index]]
    before <- serialize(source, NULL, version = 3L)
    source_capture <- openwrangler_r_frame_contract$capture_frame(source)
    for (output_index in seq_along(frames)) {
      output <- frames[[output_index]]
      output_capture <- openwrangler_r_frame_contract$capture_custom_code_result(output, source_capture, "class-transition")
      page <- openwrangler_r_frame_contract$materialize_page(output_capture)
      assert_identical(page$dataframeFlavor, flavors[[output_index]], "Custom Code lost its admitted output flavor")
      assert_identical(page$frameSemantics$classes, I(class(output)), "Custom Code lost output frame classes")
      assert_identical(vapply(page$schema, `[[`, character(1L), "id"), sprintf("r:c:%d", 0:4),
        "a frame-class transition replaced unchanged column identities")
      assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), sprintf("r:r:%d", 3:5),
        "a frame-class transition reused input row identities")
      assert_identical(as.data.frame(output_capture$snapshot), value,
        "a frame-class transition changed native values, missingness or column types")
    }
    assert_identical(serialize(source, NULL, version = 3L), before, "a frame-class transition mutated its source")
  }
})
custom_zero_rows <- openwrangler_r_frame_contract$capture_custom_code_result(
  data.frame(value = integer(), check.names = FALSE),
  custom_validation_source,
  "zero-rows"
)
assert_identical(
  openwrangler_r_frame_contract$materialize_page(
    custom_zero_rows,
    row_limit = 1L,
    column_limit = 1L
  )$page$totalRows,
  0L,
  "Custom Code rejected a zero-row dataframe"
)
custom_table_source <- openwrangler_r_frame_contract$capture_frame(data.table::data.table(value = 1:2))
custom_empty_table <- data.table::data.table(value = 1:2)[0L]
custom_empty_before <- serialize(custom_empty_table, NULL, version = 3L)
custom_empty_capture <- openwrangler_r_frame_contract$capture_custom_code_result(
  custom_empty_table, custom_table_source, "compact-zero"
)
assert_identical(custom_empty_capture$descriptor$shape$rows, 0L, "Custom Code rejected a native empty subset")
assert_identical(serialize(custom_empty_table, NULL, version = 3L), custom_empty_before, "Custom Code capture changed the empty output")
for (custom_invalid_count in list(c(NA_integer_, NA_integer_), c(NA_integer_, 0L))) {
  custom_malformed_table <- data.table::data.table(value = 1:2)
  data.table::setattr(custom_malformed_table, "row.names", custom_invalid_count)
  custom_malformed_before <- serialize(custom_malformed_table, NULL, version = 3L)
  assert_error(
    openwrangler_r_frame_contract$capture_custom_code_result(custom_malformed_table, custom_table_source, "malformed-count"),
    "unsupported-frame"
  )
  assert_identical(serialize(custom_malformed_table, NULL, version = 3L), custom_malformed_before, "rejecting a malformed Custom Code count changed its output")
}
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(1:2, custom_validation_source, "wrong"),
  "invalid-view-query"
)
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(
    data.frame(row.names = 1:2),
    custom_validation_source,
    "zero-columns"
  ),
  "invalid-view-query"
)
custom_subclass_capture <- openwrangler_r_frame_contract$capture_custom_code_result(
  structure(data.frame(value = 1:2), class = c("foreign_frame", "data.frame")),
  custom_validation_source,
  "foreign-subclass"
)
assert_identical(custom_subclass_capture$descriptor$dataframeFlavor, "r.data.frame", "Custom Code kept a foreign dataframe subclass")
private_custom_output <- data.frame(value = 1:2, check.names = FALSE)
names(private_custom_output) <- "__OPEN_WRANGLER_INTERNAL_ROW_ID_FORBIDDEN"
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(
    private_custom_output,
    custom_validation_source,
    "private-name"
  ),
  "reserved-column-name"
)

# Flat Custom Code output has no aggregate size cap, like a source frame, but every string is still validated.
large_custom_rows <- 8388609L
large_custom_output <- data.frame(value = rep.int(0, large_custom_rows), label = rep.int(strrep("x", 6029L), large_custom_rows))
large_custom_capture <- openwrangler_r_frame_contract$capture_custom_code_result(
  large_custom_output,
  custom_validation_source,
  "large-flat-output"
)
assert_identical(large_custom_capture$descriptor$shape$rows, large_custom_rows, "Custom Code refused a large flat output")
large_custom_output$label[[large_custom_rows]] <- rawToChar(as.raw(0xff))
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(large_custom_output, custom_validation_source, "invalid-text"),
  sprintf("custom-code column 2 values %d is not valid UTF-8", large_custom_rows)
)
rm(large_custom_capture, large_custom_output)
# A column identical to its source column may keep text Custom Code could not create, as other steps do.
long_text <- strrep("x", openwrangler_r_frame_contract$limits$textBytes + 1L)
long_text_source <- openwrangler_r_frame_contract$capture_frame(data.frame(label = c("a", long_text)))
long_text_output <- data.frame(twice = 1:2, label = c("a", long_text))
assert_identical(
  openwrangler_r_frame_contract$capture_custom_code_result(long_text_output, long_text_source, "unchanged-text")$descriptor$shape$columns,
  2L,
  "Custom Code rejected text its source column already held"
)
long_text_output$label[[1L]] <- long_text
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(long_text_output, long_text_source, "changed-text"),
  "custom-code column 2 values 1 exceeds"
)
custom_row_name_limit <- data.frame(value = 1:2, row.names = c("a", strrep("n", 1024L)))
assert_identical(
  openwrangler_r_frame_contract$capture_custom_code_result(custom_row_name_limit, custom_validation_source, "row-name-limit")$descriptor$shape$rows,
  2L,
  "Custom Code refused a row name at the byte limit"
)
row.names(custom_row_name_limit) <- c("a", strrep("n", 1025L))
assert_error(
  openwrangler_r_frame_contract$capture_custom_code_result(custom_row_name_limit, custom_validation_source, "long-row-name"),
  "custom-code row names 2 exceeds 1024 UTF-8 bytes"
)
invisible(gc())

named_row_labels <- c("row-a", "row-b", "row-c")
named_atomic_column <- structure(c(3L, 1L, 2L), names = named_row_labels)
named_classed_column <- structure(
  as.Date(c("2026-01-03", "2026-01-01", "2026-01-02")),
  names = named_row_labels
)
named_factor_column <- structure(
  factor(c("high", "low", "high"), levels = c("low", "high")),
  names = named_row_labels
)
named_column_source <- structure(
  list(atomic = named_atomic_column, classed = named_classed_column, category = named_factor_column),
  class = "data.frame",
  row.names = named_row_labels
)
named_column_table <- data.table::as.data.table(named_column_source)
for (position in seq_len(ncol(named_column_table))) {
  data.table::setattr(named_column_table[[position]], "names", named_row_labels)
}
named_column_cases <- list(
  list(label = "base data.frame", frame = named_column_source, expectedNames = named_row_labels),
  list(label = "tibble", frame = tibble::as_tibble(named_column_source), expectedNames = named_row_labels),
  list(label = "data.table", frame = named_column_table, expectedNames = NULL),
  list(label = "collapse qDF", frame = collapse::qDF(named_column_source), expectedNames = named_row_labels),
  list(label = "collapse qTBL", frame = collapse::qTBL(named_column_source), expectedNames = named_row_labels),
  list(label = "collapse qDT", frame = collapse::qDT(named_column_source), expectedNames = NULL)
)
for (case in named_column_cases) {
  capture <- openwrangler_r_frame_contract$capture_frame(case$frame)
  page <- openwrangler_r_frame_contract$materialize_page(capture, row_limit = 3L, column_limit = 3L)
  assert_identical(page$shape, list(rows = 3L, columns = 3L), sprintf("%s named columns changed shape", case$label))
  assert_identical(
    page$page$rows[[1L]]$values[[1L]]$display,
    "3",
    sprintf("%s named atomic column changed values", case$label)
  )
  assert_identical(
    page$page$rows[[1L]]$values[[2L]]$display,
    "2026-01-03",
    sprintf("%s named classed column changed values", case$label)
  )
  snapshot <- get("snapshot", envir = capture, inherits = FALSE)
  assert_identical(
    attr(snapshot[[3L]], "names", exact = TRUE),
    case$expectedNames,
    sprintf("%s snapshot has unexpected aligned names metadata", case$label)
  )
}

}))
