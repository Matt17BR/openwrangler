run_frame_contract_case("column-operations", local({
# Structural operations share the input's column vectors, so no library may change them through the result.
local({
  plain <- data.frame(id = 1:3, label = c("a", "b", NA), stringsAsFactors = FALSE)
  named <- data.frame(id = 1:3, label = c("a", "b", NA), stringsAsFactors = FALSE)
  data.table::setattr(.subset2(named, 2L), "names", c("first", "second", "third"))
  lookup <- data.frame(label = c("a", "b"), rank = c(1L, 2L), stringsAsFactors = FALSE)
  for (source in list(plain, named, tibble::as_tibble(plain))) {
    before <- serialize(source, NULL, version = 3L)
    for (library in c("base", "dplyr", "data.table", "collapse")) {
      openwrangler_r_frame_contract$rename_column_at(source, 2L, "label", "text", library)
      openwrangler_r_frame_contract$clone_column_at(source, 2L, "label", "copy", library)
      openwrangler_r_frame_contract$drop_columns_at(source, 1L, "id", library)
      openwrangler_r_frame_contract$select_columns_at(source, c(2L, 1L), c("label", "id"), library)
      openwrangler_r_frame_contract$lookup_columns_at(source, 2L, "label", lookup, "label", "rank", "rank", library)
      assert_identical(serialize(source, NULL, version = 3L), before,
        sprintf("%s structural operations changed a shared input column", library))
    }
  }
})

# Conditional output metadata is declared independently of the predicate column.
conditional_source <- data.frame(value = c(1, 2, NA_real_, NaN), row.names = letters[1:4])
conditional_before <- serialize(conditional_source, NULL, version = 3L)
conditional_capture <- openwrangler_r_frame_contract$capture_frame(conditional_source)
conditional_condition <- list(column = list(id = "r:c:0", name = "value"), type = "float",
  predicates = list(list(kind = "predicate", operator = "gte", value = 2)))
conditional_arms <- list(missingValue = NULL, falseValue = "", trueValue = "yes")
conditional_result <- openwrangler_r_frame_contract$conditional_column(
  conditional_capture, conditional_condition, "label", "string", conditional_arms)
assert_identical(conditional_result$frame$label, c("", "yes", NA_character_, NA_character_), "Conditional arms lost ordering or typed missing values")
conditional_derived <- function(value, kind = "character", nullable = TRUE, position = 2L) {
  openwrangler_r_frame_contract$capture_frame(value, nullability_source = conditional_capture,
    source_positions = c(1L, 1L), output_ids = c("r:c:0", "c:step:condition:0"),
    conditional_output = list(position = position, kind = kind, nullable = nullable))
}
assert_identical(conditional_derived(conditional_result$frame)$descriptor$schema[[2L]]$nullable, TRUE, "Conditional capture lost declared nullability")
assert_error(conditional_derived(conditional_result$frame, kind = "logical"), "invalid conditional output")
assert_error(conditional_derived(conditional_result$frame, nullable = FALSE), "invalid conditional output")
assert_error(conditional_derived(conditional_result$frame, position = 0L), "invalid conditional output metadata")
assert_error(openwrangler_r_frame_contract$conditional_column(conditional_capture, conditional_condition,
  "value", "string", conditional_arms), "column-name-collision")
stale_condition <- conditional_condition; stale_condition$type <- "integer"
assert_error(openwrangler_r_frame_contract$conditional_column(conditional_capture, stale_condition,
  "label", "string", conditional_arms), "does not match")
empty_conditional <- openwrangler_r_frame_contract$capture_frame(conditional_source[integer(), , drop = FALSE])
nullary_condition <- conditional_condition
nullary_condition$predicates <- list(list(kind = "predicate", operator = "isNull"))
assert_error(openwrangler_r_frame_contract$conditional_column(empty_conditional, nullary_condition,
  "label", "boolean", list(trueValue = TRUE, falseValue = FALSE, missingValue = "unused")), "Boolean arms")
assert_error(openwrangler_r_frame_contract$conditional_column(empty_conditional, nullary_condition,
  "label", "string", list(trueValue = "", falseValue = NULL, missingValue = strrep("é", 4097L))), "text-too-large")
large_conditional <- openwrangler_r_frame_contract$capture_frame(data.frame(value = rep(2, 9000L)))
large_conditional <- openwrangler_r_frame_contract$conditional_column(large_conditional, conditional_condition,
  "label", "string", list(trueValue = strrep("x", 8192L), falseValue = "", missingValue = NULL))
assert_identical(unique(large_conditional$frame$label), strrep("x", 8192L), "Conditional Column refused long repeated text")
assert_identical(serialize(conditional_source, NULL, version = 3L), conditional_before, "Conditional append mutated source")

# Mark Duplicates owns a present logical capture, not a cloned key type.
mark_source <- data.frame(value = c(1L, 1L, 2L), row.names = letters[1:3])
mark_before <- serialize(mark_source, NULL, version = 3L)
mark_capture <- openwrangler_r_frame_contract$capture_frame(mark_source)
mark_result <- openwrangler_r_frame_contract$mark_duplicate_rows_at(mark_source, 1L, "value", "flag")
mark_derived <- function(value, positions = 2L, ids = c("r:c:0", "c:step:mark:0")) {
  openwrangler_r_frame_contract$capture_frame(value, nullability_source = mark_capture,
    source_positions = c(1L, 1L), output_ids = ids, mark_duplicate_positions = positions)
}
assert_identical(mark_result$flag, c(TRUE, TRUE, FALSE), "Mark Duplicates lost repeated members")
assert_identical(mark_derived(mark_result)$descriptor$schema[[2L]]$nullable, FALSE, "Duplicate flags copied key missingness")
for (invalid_flags in list(c(1L, 1L, 0L), c(TRUE, NA, FALSE), structure(c(TRUE, TRUE, FALSE), names = letters[1:3]))) {
  invalid_mark <- unclass(mark_result)
  invalid_mark[[2L]] <- invalid_flags
  attributes(invalid_mark) <- attributes(mark_result)
  assert_error(mark_derived(invalid_mark), "invalid mark-duplicate output")
}
assert_error(mark_derived(mark_result, c(2L, 2L)), "invalid mark-duplicate output positions")
assert_error(mark_derived(mark_result, ids = c("r:c:0", "r:c:0")), "identities")
assert_error(openwrangler_r_frame_contract$mark_duplicate_rows_at(mark_source, integer(), character(), "flag"), "non-empty")
assert_error(openwrangler_r_frame_contract$mark_duplicate_rows_at(mark_source, 1L, "stale", "flag"), "stale-column")
assert_error(openwrangler_r_frame_contract$mark_duplicate_rows_at(mark_source, 1L, "value", "value"), "column-name-collision")
assert_identical(serialize(mark_source, NULL, version = 3L), mark_before, "Duplicate append mutated its source")

rename_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  `non syntactic` = as.Date(c("2026-01-01", "2026-01-02")),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
rename_before <- unserialize(serialize(rename_frame, NULL, version = 3L))
renamed_frame <- openwrangler_r_frame_contract$rename_column_at(
  rename_frame,
  3L,
  "non syntactic",
  "event date"
)
renamed_capture <- openwrangler_r_frame_contract$capture_frame(renamed_frame)
assert_identical(class(renamed_frame), "data.frame", "renaming changed the base data.frame class")
assert_identical(
  names(renamed_frame),
  c("duplicate", "duplicate", "event date"),
  "renaming did not target the exact non-syntactic column position"
)
assert_identical(row.names(renamed_frame), row.names(rename_frame), "renaming changed explicit row names")
assert_identical(
  attributes(renamed_frame[[3L]]),
  attributes(rename_frame[[3L]]),
  "renaming changed column attributes"
)
assert_identical(
  renamed_capture$descriptor$schema[[3L]]$id,
  "r:c:2",
  "renaming changed the stable column identity"
)
assert_identical(rename_frame, rename_before, "renaming mutated the source data.frame")
renamed_frame[[1L]][[1L]] <- 99L
assert_identical(rename_frame[[1L]][[1L]], 1L, "the renamed data.frame shared column storage with its source")

rename_tibble <- tibble::as_tibble(rename_frame, .name_repair = "minimal")
rename_tibble_before <- unserialize(serialize(rename_tibble, NULL, version = 3L))
renamed_tibble <- openwrangler_r_frame_contract$rename_column_at(
  rename_tibble,
  2L,
  "duplicate",
  "second duplicate"
)
assert_identical(
  class(renamed_tibble),
  c("tbl_df", "tbl", "data.frame"),
  "renaming changed the tibble class"
)
assert_identical(
  names(renamed_tibble),
  c("duplicate", "second duplicate", "non syntactic"),
  "tibble renaming did not resolve a duplicate name by stable position"
)
assert_identical(rename_tibble, rename_tibble_before, "renaming mutated the source tibble")

rename_table <- data.table::data.table(
  `primary key` = c(2L, 1L),
  occurred = as.Date(c("2026-01-02", "2026-01-01")),
  check.names = FALSE
)
data.table::setkeyv(rename_table, "primary key")
rename_table_before <- data.table::copy(rename_table)
renamed_table <- openwrangler_r_frame_contract$rename_column_at(
  rename_table,
  1L,
  "primary key",
  "order key"
)
renamed_table_capture <- openwrangler_r_frame_contract$capture_frame(renamed_table)
assert_identical(
  class(renamed_table),
  c("data.table", "data.frame"),
  "renaming changed the data.table class"
)
assert_identical(data.table::key(renamed_table), "order key", "renaming did not preserve the data.table key")
assert_identical(
  renamed_table_capture$descriptor$frameSemantics$keyColumnIds,
  I("r:c:0"),
  "renaming changed the stable data.table key identity"
)
assert_identical(
  attributes(renamed_table$occurred),
  attributes(rename_table$occurred),
  "renaming changed data.table column attributes"
)
assert_true(identical(rename_table, rename_table_before), "renaming mutated the source data.table")
assert_true(
  !identical(data.table::address(renamed_table), data.table::address(rename_table)),
  "renaming reused the source data.table container"
)
assert_true(
  identical(data.table::address(renamed_table$occurred), data.table::address(rename_table$occurred)),
  "renaming deep-copied an unmodified data.table column"
)
renamed_table[, occurred := as.Date(c("2030-01-01", "2030-01-02"))]
renamed_table[, extra := 1L]
assert_true(identical(rename_table, rename_table_before), "replacing or adding columns on renamed data.table mutated its source")
isolated_custom <- openwrangler_r_frame_contract$isolate_custom_code_input(renamed_table_capture)
isolated_custom[, occurred := as.Date("2031-01-01")]
assert_true(identical(rename_table, rename_table_before), "custom code isolation shared column storage with its source")

clone_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, NA_integer_),
  `non syntactic` = as.Date(c("2026-05-01", "2026-05-02")),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
clone_element_names <- c("clone-row-a", "clone-row-b")
data.table::setattr(.subset2(clone_frame, 2L), "names", clone_element_names)
assert_identical(
  attr(.subset2(clone_frame, 2L), "names", exact = TRUE),
  clone_element_names,
  "the base clone fixture lost element names before execution"
)
clone_before <- unserialize(serialize(clone_frame, NULL, version = 3L))
clone_capture <- openwrangler_r_frame_contract$capture_frame(clone_frame)
cloned_frame <- openwrangler_r_frame_contract$clone_column_at(
  clone_frame,
  2L,
  "duplicate",
  "duplicate copy"
)
clone_source_positions <- c(1L, 2L, 3L, 2L)
clone_output_ids <- c("r:c:0", "r:c:1", "r:c:2", "c:step:clone-step:0")
cloned_capture <- openwrangler_r_frame_contract$capture_frame(
  cloned_frame,
  nullability_source = clone_capture,
  source_positions = clone_source_positions,
  output_ids = clone_output_ids
)
assert_identical(class(cloned_frame), "data.frame", "cloning changed the base data.frame class")
assert_identical(
  names(cloned_frame),
  c("duplicate", "duplicate", "non syntactic", "duplicate copy"),
  "cloning repaired duplicate names or appended the copy in the wrong position"
)
assert_identical(row.names(cloned_frame), row.names(clone_frame), "cloning changed explicit row names")
assert_identical(cloned_frame[[4L]], clone_frame[[2L]], "cloning copied the wrong duplicate column")
assert_identical(
  attributes(cloned_frame[[4L]]),
  attributes(clone_frame[[2L]]),
  "cloning changed the source column attributes"
)
assert_identical(
  vapply(cloned_capture$descriptor$schema, `[[`, character(1L), "id"),
  clone_output_ids,
  "cloning did not publish the explicit derived identity"
)
assert_identical(
  vapply(cloned_capture$descriptor$schema, `[[`, integer(1L), "position"),
  0:3,
  "cloning did not keep contiguous public positions"
)
assert_identical(
  vapply(cloned_capture$descriptor$schema, `[[`, logical(1L), "nullable"),
  vapply(clone_capture$descriptor$schema[clone_source_positions], `[[`, logical(1L), "nullable"),
  "cloning changed source or derived nullability"
)
grammar_derived_id <- "c:step:clone:\nwith:colons:0"
grammar_capture <- openwrangler_r_frame_contract$capture_frame(
  cloned_frame,
  nullability_source = clone_capture,
  source_positions = clone_source_positions,
  output_ids = c("r:c:0", "r:c:1", "r:c:2", grammar_derived_id)
)
assert_identical(
  grammar_capture$descriptor$schema[[4L]]$id,
  grammar_derived_id,
  "the R producer rejected a valid colon/newline derived identity"
)
assert_identical(clone_frame, clone_before, "cloning mutated the source data.frame")
cloned_frame[[4L]][1L] <- 99L
assert_identical(clone_frame, clone_before, "the cloned data.frame shared storage with its source")

poison_clone_frame <- data.frame(left = c(1L, 2L), right = c(3L, 4L), check.names = FALSE)
attr(poison_clone_frame, "names") <- I(c("left", "right"))
assert_identical(
  attr(poison_clone_frame, "names", exact = TRUE),
  I(c("left", "right")),
  "the caller-S3 clone fixture lost classed frame names before execution"
)
poison_clone_before <- serialize(poison_clone_frame, NULL, version = 3L)
poison_cloned_frame <- local({
  method_names <- c("[[.AsIs", "Ops.AsIs", "c.AsIs")
  for (method_name in method_names) {
    assign(method_name, local({
      label <- method_name
      function(...) stop(sprintf("caller S3 poison dispatched through %s while cloning", label), call. = FALSE)
    }), envir = .GlobalEnv)
  }
  on.exit(rm(list = method_names, envir = .GlobalEnv), add = TRUE)
  openwrangler_r_frame_contract$clone_column_at(
    poison_clone_frame,
    2L,
    "right",
    "right copy"
  )
})
assert_identical(
  attr(poison_cloned_frame, "names", exact = TRUE),
  c("left", "right", "right copy"),
  "cloning did not canonicalize classed frame names"
)
assert_identical(.subset2(poison_cloned_frame, 3L), c(3L, 4L), "caller-S3 clone copied the wrong column")
assert_identical(
  serialize(poison_clone_frame, NULL, version = 3L),
  poison_clone_before,
  "caller-S3 clone mutated its source"
)

clone_tibble <- tibble::as_tibble(clone_frame, .name_repair = "minimal")
clone_tibble_before <- unserialize(serialize(clone_tibble, NULL, version = 3L))
cloned_tibble <- openwrangler_r_frame_contract$clone_column_at(
  clone_tibble,
  3L,
  "non syntactic",
  "date copy"
)
assert_identical(
  class(cloned_tibble),
  c("tbl_df", "tbl", "data.frame"),
  "cloning changed the tibble class"
)
assert_identical(names(cloned_tibble)[[4L]], "date copy", "tibble cloning changed the requested output name")
assert_identical(cloned_tibble[[4L]], clone_tibble[[3L]], "tibble cloning copied the wrong column")
assert_identical(clone_tibble, clone_tibble_before, "cloning mutated the source tibble")

clone_table <- data.table::data.table(primary_key = c(2L, 1L), value = c("b", "a"))
data.table::setkey(clone_table, primary_key)
clone_table_element_names <- c("table-row-one", "table-row-two")
data.table::setattr(.subset2(clone_table, 2L), "names", clone_table_element_names)
assert_identical(
  attr(.subset2(clone_table, 2L), "names", exact = TRUE),
  clone_table_element_names,
  "the data.table clone fixture lost element names before execution"
)
clone_table_before <- data.table::copy(clone_table)
data.table::setattr(.subset2(clone_table_before, 2L), "names", clone_table_element_names)
clone_table_capture <- openwrangler_r_frame_contract$capture_frame(clone_table)
cloned_table <- openwrangler_r_frame_contract$clone_column_at(
  clone_table,
  2L,
  "value",
  "value copy"
)
cloned_table_capture <- openwrangler_r_frame_contract$capture_frame(
  cloned_table,
  nullability_source = clone_table_capture,
  source_positions = c(1L, 2L, 2L),
  output_ids = c("r:c:0", "r:c:1", "c:step:table-clone:0")
)
assert_identical(class(cloned_table), c("data.table", "data.frame"), "cloning changed the data.table class")
assert_identical(data.table::key(cloned_table), "primary_key", "cloning changed the data.table key")
assert_identical(
  cloned_table_capture$descriptor$frameSemantics$keyColumnIds,
  I("r:c:0"),
  "cloning changed the stable data.table key identity"
)
assert_identical(cloned_table[[3L]], clone_table[[2L]], "data.table cloning copied the wrong column")
assert_identical(
  attr(.subset2(cloned_table, 3L), "names", exact = TRUE),
  clone_table_element_names,
  "data.table cloning lost copied element names"
)
assert_identical(
  attr(.subset2(cloned_table, 2L), "names", exact = TRUE),
  clone_table_element_names,
  "data.table cloning lost source-column element names"
)
assert_identical(clone_table, clone_table_before, "cloning mutated the source data.table")
cloned_table[, `value copy` := "changed"]
assert_identical(clone_table, clone_table_before, "the cloned data.table shared storage with its source")

assert_error(
  openwrangler_r_frame_contract$clone_column_at(
    clone_frame,
    2L,
    "duplicate",
    "duplicate"
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$clone_column_at(clone_frame, 2L, "duplicate", ""),
  "invalid-column-name"
)
assert_error(
  openwrangler_r_frame_contract$clone_column_at(
    clone_frame,
    2L,
    "duplicate",
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_clone"
  ),
  "reserved-column-name"
)
assert_error(
  openwrangler_r_frame_contract$clone_column_at(
    clone_frame,
    2L,
    "wrong",
    "copy"
  ),
  "stale-column"
)
private_clone_frame <- data.frame(
  `__open_wrangler_internal_row_id_source` = 1L,
  public = 2L,
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$clone_column_at(
    private_clone_frame,
    1L,
    "__open_wrangler_internal_row_id_source",
    "copy"
  ),
  "reserved-column-name"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions
  ),
  "invalid source-column mapping"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions,
    output_ids = c("r:c:1", "r:c:0", "r:c:2", "c:step:clone-step:0")
  ),
  "remapped an existing column identity"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions,
    output_ids = c("c:step:forged-retained:0", "r:c:1", "r:c:2", "c:step:clone-step:0")
  ),
  "replaced a retained source identity"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions,
    output_ids = c("r:c:0", "c:step:forged-copy-a:0", "r:c:2", "c:step:forged-copy-b:0")
  ),
  "replaced a retained source identity"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions,
    output_ids = c("r:c:0", "c:step:forged-first-copy:0", "r:c:2", "r:c:1")
  ),
  "replaced a retained source identity"
)
for (invalid_output_id in c(
  "not-a-stable-id",
  "c:step::0",
  "c:step:clone:00",
  "c:step:clone:2048",
  paste0("c:step:", strrep("x", 1025L), ":0")
)) {
  assert_error(
    openwrangler_r_frame_contract$capture_frame(
      cloned_frame,
      nullability_source = clone_capture,
      source_positions = clone_source_positions,
      output_ids = c("r:c:0", "r:c:1", "r:c:2", invalid_output_id)
    ),
    "invalid explicit output identities"
  )
}
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    cloned_frame,
    nullability_source = clone_capture,
    source_positions = clone_source_positions,
    output_ids = c("r:c:0", "r:c:1", "r:c:2", paste0("c:step:", strrep("x", 2048L), ":0"))
  ),
  "exceeds 2048 UTF-8 bytes"
)
assert_identical(clone_frame, clone_before, "a failed clone mutated its source")


# The chosen library is independent of the admitted frame class. Positional
# aliases must stay private even when user columns have empty/repeated names.
for (library in c("dplyr", "data.table", "collapse")) {
  openwrangler_r_frame_contract$require_r_library(library)
  for (flavor in c("data.frame", "tibble", "data.table")) {
    selected_source <- data.frame(id = 1:3, first = c(2L, NA_integer_, 4L), second = c("a", "b", "c"),
      wide = bit64::as.integer64(c("9223372036854775807", NA, "-9223372036854775807")),
      row.names = c("source-a", "source-b", "source-c"))
    if (flavor == "tibble") selected_source <- tibble::as_tibble(selected_source)
    if (flavor == "data.table") {
      data.table::setDT(selected_source)
      data.table::setkeyv(selected_source, "id")
      data.table::setnames(selected_source, c("id", "", "same", "same"))
    } else names(selected_source) <- c("id", "", "same", "same")
    source_bytes <- serialize(selected_source, NULL, version = 3L)
    renamed <- openwrangler_r_frame_contract$rename_column_at(selected_source, 2L, "", "renamed", library)
    cloned <- openwrangler_r_frame_contract$clone_column_at(renamed, 4L, "same", "exact copy", library)
    assert_identical(names(cloned), c("id", "renamed", "same", "same", "exact copy"), "a selected library exposed aliases or repaired public names")
    assert_identical(cloned[[5L]], selected_source[[4L]], "a selected library clone changed integer64 values or metadata")
    assert_identical(class(cloned), class(selected_source), "library choice changed frame class")
    assert_identical(.row_names_info(cloned, 0L), .row_names_info(selected_source, 0L), "column editing changed row labels")
    filtered <- openwrangler_r_frame_contract$drop_missing_rows_at(selected_source, 2L, "", library = library)$frame
    expected <- if (flavor == "data.table") selected_source[c(1L, 3L)] else selected_source[c(1L, 3L), , drop = FALSE]
    assert_identical(.row_names_info(filtered, 0L), .row_names_info(expected, 0L), "selected row filtering changed frame-flavor row labels")
    assert_identical(filtered[[4L]], expected[[4L]], "selected row filtering changed integer64 values")
    if (flavor == "data.table") {
      assert_identical(data.table::key(cloned), "id", "selected column editing lost a retained key")
      assert_identical(data.table::key(filtered), "id", "selected row filtering lost a retained key")
    }
    assert_identical(serialize(selected_source, NULL, version = 3L), source_bytes, "selected library editing mutated its source")

    # Filtering reads the source directly, then capture isolates only its result.
    # Named columns and nested cells must not turn that read into a mutation.
    for (threshold in c(0L, 1L, 3L)) {
      readonly_source <- selected_source
      readonly_source[["nested"]] <- I(list(c(a = 1L), c(b = 2L), c(c = 3L)))
      attr(readonly_source[[2L]], "names") <- c("first", "second", "third")
      readonly_before <- serialize(readonly_source, NULL, version = 3L)
      readonly_capture <- openwrangler_r_frame_contract$capture_live_frame(function() readonly_source)
      query <- list(filters = list(list(column = list(id = "r:c:0", name = "id"), type = "integer",
        predicates = list(list(kind = "predicate", operator = "gt", value = threshold)))), sorts = list())
      selected <- openwrangler_r_frame_contract$transform_rows(readonly_capture, query, library)
      expected_rows <- which(readonly_source[[1L]] > threshold)
      assert_identical(selected$sourcePositions, expected_rows, "selected filtering changed source row positions")
      assert_identical(selected$frame[[2L]], readonly_source[[2L]][expected_rows], "selected filtering lost element names")
      assert_identical(names(selected$frame), names(readonly_source), "selected filtering repaired public names")
      assert_identical(serialize(readonly_source, NULL, version = 3L), readonly_before, "selected filtering mutated a borrowed source column")
      isolated <- openwrangler_r_frame_contract$capture_frame(selected$frame)
      isolated_before <- serialize(isolated$snapshot, NULL, version = 3L)
      data.table::setattr(readonly_source[[5L]][[2L]], "names", "changed after capture")
      assert_identical(serialize(isolated$snapshot, NULL, version = 3L), isolated_before, "selected filtering retained a mutable source child")
    }
  }
}

}))
