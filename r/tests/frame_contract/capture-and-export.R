run_frame_contract_case("capture-and-export", local({

# Exact clock timestamps retain their native records, including a present INT64_MIN.
local({
  require_package("clock")
  require_package("arrow")
  fc <- openwrangler_r_frame_contract
  text <- c("1677-09-21T00:12:43.145224192", "1969-12-31T23:59:59.999999999",
    "2026-03-29T02:30:00.000000000", "2026-03-29T02:30:00.000000001", NA_character_,
    "2026-03-29T02:30:00.000000000", "2262-04-11T23:47:16.854775807")
  ticks <- c("-9223372036854775808", "-1", "1774751400000000000", "1774751400000000001",
    NA_character_, "1774751400000000000", "9223372036854775807")
  civil <- clock::naive_time_parse(text, precision = "nanosecond")
  frame <- data.frame(id = seq_along(text), civil = civil, instant = clock::as_sys_time(civil),
    score = seq_along(text), check.names = FALSE, row.names = paste0("clock-", seq_along(text)))
  before <- serialize(frame, NULL, version = 3L)
  for (flavor in c("data.frame", "tibble")) {
    source <- if (flavor == "tibble") tibble::as_tibble(frame) else frame
    source_before <- serialize(source, NULL, version = 3L)
    capture <- fc$capture_frame(source)
    page <- fc$materialize_page(capture)
    assert_identical(page$shape$rows, 7L, "clock records were counted as two rows")
    assert_identical(page$schema[[2L]]$semantics, list(kind = "clock_datetime", storageMode = "list",
      classes = I(class(civil)), clock = "naive", precision = "nanosecond"), "clock metadata changed")
    assert_identical(page$schema[[2L]]$rawType, "clock_naive_time[ns]", "civil timestamp lost its raw type")
    assert_identical(page$schema[[3L]]$rawType, "clock_sys_time[ns]", "instant lost its raw type")
    for (row in seq_along(text)) {
      if (is.na(text[[row]])) {
        assert_true(page$page$rows[[row]]$values[[2L]]$isNull, "clock missing value became present")
      } else {
        assert_identical(page$page$rows[[row]]$values[[2L]]$raw, ticks[[row]], "clock tick identity changed")
        display <- sub("\\.000000000$", "", text[[row]])
        assert_identical(page$page$rows[[row]]$values[[2L]]$display, display, "civil display changed precision or timezone")
        assert_identical(page$page$rows[[row]]$values[[3L]]$display, paste0(display, "+00:00"), "instant display omitted UTC")
      }
    }
    reference <- list(id = "r:c:1", name = "civil")
    query <- list(filters = list(), sorts = list(list(column = reference, direction = "desc", nulls = "last")))
    for (library in c("base", "dplyr", "data.table", "collapse")) {
      sorted <- fc$transform_rows(capture, query, library)$frame
      assert_identical(sorted$id, c(7L, 4L, 3L, 6L, 2L, 1L, 5L), "clock order lost adjacent ticks, sign, nulls or stable ties")
      cloned <- fc$clone_column_at(source, 2L, "civil", "copy", library)
      renamed <- fc$rename_column_at(cloned, 5L, "copy", "renamed", library)
      selected <- fc$select_columns_at(renamed, c(5L, 1L, 3L), c("renamed", "id", "instant"), library)
      assert_identical(selected[[1L]], civil, "clock clone/select/rename changed its record")
      dropped <- fc$drop_columns_at(source, 4L, "score", library)
      assert_identical(dropped$civil, civil, "dropping a sibling changed clock values")
      assert_identical(fc$drop_missing_rows_at(source, 2L, "civil", library = library)$frame$id,
        c(1L, 2L, 3L, 4L, 6L, 7L), "clock missingness used internal list fields")
      assert_identical(fc$drop_duplicate_rows_at(source, 2L, "civil", library = library)$frame$id,
        c(1L, 2L, 3L, 4L, 5L, 7L), "clock duplicate keys merged adjacent ticks")
      marked <- fc$mark_duplicate_rows_at(source, 2L, "civil", "duplicate", library)
      assert_identical(marked$duplicate, c(FALSE, FALSE, TRUE, FALSE, FALSE, TRUE, FALSE), "clock duplicate marking changed exact equality")
      sibling <- fc$rename_column_at(source, 4L, "score", "amount", library)
      assert_identical(sibling$civil, civil, "an ordinary sibling edit changed clock metadata")
      calculated <- fc$formula_column_at(source, 4L, "score", "add", "total", right_value = 1L, library = library)
      assert_identical(calculated$civil, civil, "an ordinary Formula changed clock values or metadata")
      assert_identical(calculated$total, seq_along(text) + 1L, "an ordinary Formula beside clocks changed its result")
    }
    predicate_query <- function(value) list(filters = list(list(column = reference, type = "datetime",
      predicates = list(list(kind = "predicate", operator = "equals", value = value)))), sorts = list())
    filtered <- fc$materialize_view_page(capture, predicate_query(text[[4L]]))
    assert_identical(vapply(filtered$page$rows, `[[`, character(1L), "id"), "r:r:3", "clock equality lost a nanosecond")
    for (suffix in c("Z", "+01:00", "-0100")) {
      assert_error(fc$materialize_view_page(capture, predicate_query(paste0(text[[4L]], suffix))), "invalid-view-value")
    }
    values <- fc$materialize_column_values(capture, reference)
    selected_value <- Filter(function(value) identical(value$selectionValue$cell$raw, ticks[[4L]]), values$values)[[1L]]
    assert_identical(fc$materialize_view_page(capture, predicate_query(selected_value$selectionValue))$page$totalRows,
      1L, "typed clock selection lost its exact ticks")
    stale <- selected_value$selectionValue
    stale$cell$display <- paste0(stale$cell$display, "Z")
    assert_error(fc$materialize_view_page(capture, predicate_query(stale)), "invalid-view-value")
    summary <- fc$materialize_summaries(capture, list(reference))[[1L]]
    assert_identical(summary$distinctCount, 5L, "clock distinct counts merged nanoseconds or INT64_MIN")
    assert_identical(summary$nullCount, 1L, "clock INT64_MIN became a missing value")
    assert_identical(summary$visualization, list(kind = "datetime", min = text[[1L]], max = text[[7L]]), "clock extrema lost exact ordering")
    assert_identical(serialize(source, NULL, version = 3L), source_before, "clock operations mutated their source")
    assert_identical(unname(fc$cast_column_at(source, 2L, "civil", "string")$civil), text, "clock text lost digits at the int64 limits")
    assert_identical(unname(fc$cast_column_at(source, 3L, "instant", "string")$instant), ifelse(is.na(text), NA_character_, paste0(text, "Z")),
      "instant text omitted UTC")
    assert_identical(unname(fc$cast_column_at(source, 2L, "civil", "date")$civil), as.Date(substr(text, 1L, 10L)),
      "clock dates did not floor at the int64 limits")
    assert_identical(unname(fc$format_datetime_column_at(source, 2L, "civil", "%Y-%m-%d %H:%M:%S|%OS9", "formatted")$formatted),
      ifelse(is.na(text), NA_character_, paste0(sub("T", " ", substr(text, 1L, 19L)), "|", substr(text, 18L, 29L))),
      "clock formatting rounded seconds or truncated fractions")
    assert_identical(format(fc$fill_missing_directional_at(source, 2L, "civil", 1L, "id", "asc", "last", "forward")$civil),
      replace(text, 5L, text[[4L]]), "forward fill changed a clock timestamp")
  }
  changing <- frame
  live <- fc$capture_live_frame(function() changing)
  invisible(fc$materialize_page(live))
  changing$civil <- clock::time_point_cast(changing$civil, "microsecond")
  assert_error(fc$materialize_page(live), "source-changed")
  for (precision in c("millisecond", "microsecond", "nanosecond")) {
    for (meaning in c("naive", "sys")) {
      digits <- switch(precision, millisecond = 3L, microsecond = 6L, nanosecond = 9L)
      value <- clock::naive_time_parse(c(paste0("1969-12-31T23:59:59.", strrep("9", digits)),
        substr(text[[4L]], 1L, 20L + digits), NA_character_), precision = precision)
      if (meaning == "sys") value <- clock::as_sys_time(value)
      expected_ticks <- switch(precision, millisecond = c("-1", "1774751400000", NA_character_),
        microsecond = c("-1", "1774751400000000", NA_character_), nanosecond = ticks[c(2L, 4L, 5L)])
      input <- data.frame(stamp = value)
      capture <- fc$capture_frame(input)
      path <- tempfile(fileext = ".parquet")
      fc$write_parquet(capture, path)
      returned <- arrow::read_parquet(path, as_data_frame = FALSE)
      assert_identical(returned[[1L]]$cast(arrow::int64())$cast(arrow::utf8())$as_vector(), expected_ticks, "Parquet changed clock ticks")
      unit <- switch(precision, millisecond = "ms", microsecond = "us", nanosecond = "ns")
      assert_identical(returned[[1L]]$type$ToString(), paste0("timestamp[", unit, if (meaning == "sys") ", tz=UTC" else "", "]"), "Parquet changed timestamp meaning or precision")
      unlink(path)
      for (rows in list(integer(), c(3L, 3L))) {
        empty <- fc$capture_frame(input[rows, , drop = FALSE])
        assert_identical(empty$descriptor$shape$rows, length(rows), "empty or all-missing clock frame changed shape")
      }
    }
  }
  for (precision in c("millisecond", "microsecond")) {
    digits <- if (precision == "millisecond") 3L else 6L
    limits <- clock::naive_time_parse(c("0000-01-01T00:00:00",
      paste0("9999-12-31T23:59:59.", strrep("9", digits))), precision = precision)
    invisible(fc$capture_frame(data.frame(stamp = limits)))
    delta <- if (precision == "millisecond") clock::duration_milliseconds(c(-1L, 1L)) else clock::duration_microseconds(c(-1L, 1L))
    for (value in list(limits + delta, clock::as_sys_time(limits + delta))) {
      assert_error(fc$capture_frame(data.frame(stamp = value)), "outside supported ISO years")
    }
  }
  capture <- fc$capture_frame(frame)
  path <- tempfile(fileext = ".csv")
  fc$write_csv(capture, path)
  csv <- readLines(path)
  assert_true(grepl(paste0('"', text[[4L]], '"'), csv[[5L]], fixed = TRUE) &&
    grepl(paste0('"', text[[4L]], 'Z"'), csv[[5L]], fixed = TRUE), "CSV lost civil or instant nanoseconds")
  unlink(path)
  named <- frame[c(2L, 3L, 1L, 4L)]
  names(named) <- c("schema", "metadata", "", "schema")
  path <- tempfile(fileext = ".parquet")
  fc$write_parquet(fc$capture_frame(named), path)
  returned <- arrow::read_parquet(path, as_data_frame = FALSE)
  assert_identical(returned$ColumnNames(), names(named), "Parquet reinterpreted reserved, duplicate or empty headers")
  assert_identical(returned[[1L]]$cast(arrow::int64())$cast(arrow::utf8())$as_vector(), ticks, "Parquet lost present INT64_MIN")
  unlink(path)
  for (change in list(
    function(value) { attr(value, "precision") <- 7L; value },
    function(value) { attr(value, "clock") <- 0L; value },
    function(value) { attr(value, "class") <- c("unknown", class(value)); value },
    function(value) { attr(value, "hidden") <- new.env(); value },
    function(value) { fields <- unclass(value); fields[[1L]][[1L]] <- 0.5; attributes(fields) <- attributes(value); fields },
    function(value) { fields <- unclass(value); fields[[1L]][[1L]] <- NA_real_; attributes(fields) <- attributes(value); fields }
  )) {
    bad <- structure(list(stamp = change(civil)), names = "stamp", row.names = seq_along(civil), class = "data.frame")
    assert_error(fc$capture_frame(bad), "clock timestamp")
  }
  nested <- data.frame(id = 1L); nested$items <- list(civil)
  assert_error(fc$capture_frame(nested), "atomic")
  local({
    column <- rep(civil[3L], 65536L)
    wide <- structure(setNames(rep(list(column), 65L), paste0("stamp_", seq_len(65L))),
      class = "data.frame", row.names = c(NA_integer_, -65536L))
    before <- serialize(wide, NULL, version = 3L)
    captured <- fc$capture_frame(wide)
    assert_identical(captured$descriptor$shape$rows, 65536L, "scalar clock source inherited a nested-copy size limit")
    assert_identical(captured$snapshot, wide, "large scalar clock capture changed its values or metadata")
    assert_identical(serialize(wide, NULL, version = 3L), before, "large scalar clock capture changed its source")
  })
  assert_identical(serialize(frame, NULL, version = 3L), before, "clock export or validation mutated its source")
})

# Ordinary flat containers stay native while scalar siblings remain pageable.
local({
  source <- data.frame(id = 1:4)
  source$items <- list(c(1L, NA_integer_), integer(), NULL, 3L)
  source$record <- list(list(code = "a", count = 1L), NULL,
    list(code = "", count = NA_integer_), list(code = "d", count = 4L))
  for (flavor in c("base", "tibble", "data.table")) {
    frame <- switch(flavor, base = source, tibble = tibble::as_tibble(source),
      data.table = data.table::as.data.table(source))
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    page <- openwrangler_r_frame_contract$materialize_page(capture,
      row_offset = 1L, row_limit = 2L, column_offset = 0L, column_limit = 3L)
    assert_identical(vapply(page$schema, `[[`, character(1L), "type"), c("integer", "list", "struct"),
      paste(flavor, "did not expose the flat container types"))
    assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), c("r:r:1", "r:r:2"),
      paste(flavor, "changed paged source identities"))
    assert_identical(page$page$rows[[1L]]$values[[2L]]$kind, "list", "an empty sequence became a missing cell")
    assert_identical(page$page$rows[[1L]]$values[[2L]]$isNull, FALSE, "an empty sequence became null")
    assert_identical(page$page$rows[[2L]]$values[[2L]]$isNull, TRUE, "a NULL sequence was not missing")
    assert_identical(page$page$rows[[1L]]$values[[3L]]$isNull, TRUE, "a NULL record was not missing")
    profiles <- openwrangler_r_frame_contract$materialize_summaries(capture,
      list(list(id = "r:c:1", name = "items"), list(id = "r:c:2", name = "record")))
    assert_identical(vapply(profiles, `[[`, integer(1L), "nullCount"), c(1L, 1L),
      "flat-container profiles confused outer NULL and inner NA")
    scalar_view <- openwrangler_r_frame_contract$materialize_view_page(capture, list(
      filters = list(list(column = list(id = "r:c:0", name = "id"), type = "integer",
        predicates = list(list(kind = "predicate", operator = "gt", value = 1L)))),
      sorts = list(list(column = list(id = "r:c:0", name = "id"), direction = "desc", nulls = "last"))))
    assert_identical(vapply(scalar_view$page$rows, `[[`, character(1L), "id"),
      c("r:r:3", "r:r:2", "r:r:1"), paste(flavor, "nested siblings changed scalar filtering or sorting"))
    missing_view <- openwrangler_r_frame_contract$materialize_view_page(capture, list(
      filters = list(list(column = list(id = "r:c:1", name = "items"), type = "list",
        predicates = list(list(kind = "predicate", operator = "isNull")))), sorts = list()))
    assert_identical(vapply(missing_view$page$rows, `[[`, character(1L), "id"),
      "r:r:2", paste(flavor, "nested null filtering confused empty and missing cells"))
    assert_identical(serialize(frame, NULL, version = 3L), before, paste(flavor, "container viewing mutated source"))
  }
})

local({
  nested_frame <- function(values) {
    frame <- data.frame(id = seq_along(values))
    frame$value <- values
    frame
  }
  view <- function(values) {
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() nested_frame(values))
    openwrangler_r_frame_contract$materialize_page(capture, row_limit = 10L, column_limit = 2L)
  }
  assert_error(view(list(integer(), character())), "mixes atomic list element types")
  assert_error(view(list(1L, 1)), "mixes atomic list element types")
  untyped <- view(list(NULL, list(), structure(list(), names = character())))
  assert_identical(untyped$schema[[2L]]$semantics$element, NULL, "untyped empty cells invented a prototype")
  assert_identical(untyped$page$rows[[2L]]$values[[2L]]$raw, I(list()), "an untyped empty cell was not present")
  named <- view(list(c(left = 1L, right = NA_integer_), integer()))
  assert_identical(named$page$rows[[1L]]$values[[2L]]$names, I(c("left", "right")), "atomic element names were lost")
  reordered <- view(list(list(first = 1L, second = "x"), list(second = "y", first = NA_integer_)))
  assert_identical(reordered$page$rows[[2L]]$values[[2L]]$raw[[1L]]$isNull, TRUE, "record fields followed incidental order")
  assert_identical(reordered$page$rows[[2L]]$values[[2L]]$raw[[2L]]$raw, "y", "record fields were not aligned by captured names")
  for (bad in list(list(first = 1L), list(first = 1L, second = "x", extra = FALSE), list(first = NULL, second = "x"))) {
    assert_error(view(list(list(first = 1L, second = "x"), bad)), "unsupported-column")
  }
  for (bad in list(list(list(deeper = 1L)), new.env())) {
    assert_error(view(list(bad)), "unsupported-column")
  }
  for (bad in list(structure(1L, hidden = new.env()), structure(1L, names = structure("hidden", reference = new.env())))) {
    assert_error(view(list(bad)), "unsupported-column-attributes")
  }
  exact_cases <- list(
    list(values = list(c(-0, NaN, Inf, -Inf), numeric()), kind = "double"),
    list(values = list(bit64::as.integer64(c("9223372036854775807", NA)), bit64::as.integer64(character())), kind = "integer64"),
    list(values = list(as.Date(c("2026-01-01", NA)), as.Date(character())), kind = "date"),
    list(values = list(factor(c("a", NA), levels = c("b", "a")), factor(character(), levels = c("b", "a"))), kind = "factor")
  )
  for (case in exact_cases) {
    page <- view(case$values)
    assert_identical(page$schema[[2L]]$semantics$element$kind, case$kind, "a typed empty leaf lost native semantics")
    assert_identical(page$page$rows[[2L]]$values[[2L]]$raw, I(list()), "typed empty became missing")
  }
  special <- view(exact_cases[[1L]]$values)$page$rows[[1L]]$values[[2L]]$raw
  assert_identical(vapply(special, `[[`, character(1L), "kind"), c("number", "nan", "infinity", "infinity"), "nested special numeric identities were flattened")
  assert_identical(special[[1L]]$raw, "-0", "nested negative zero lost its sign")
  wide <- view(exact_cases[[2L]]$values)$page$rows[[1L]]$values[[2L]]$raw
  assert_identical(wide[[1L]]$raw, "9223372036854775807", "nested integer64 rounded through double")
  assert_identical(wide[[2L]]$isNull, TRUE, "nested integer64 sentinel became a value")

  frame <- nested_frame(list(1L, 2L, 3L))
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  openwrangler_r_frame_contract$materialize_page(capture, row_limit = 1L, column_limit = 1L)
  # Reading only a scalar sibling must not revisit any nested source cell.
  original_prototype <- get("nested_cell_prototype", contract_environment)
  assign("nested_cell_prototype", function(...) stop("unprojected nested cell was inspected"), contract_environment)
  on.exit(assign("nested_cell_prototype", original_prototype, contract_environment), add = TRUE)
  scalar_page <- openwrangler_r_frame_contract$materialize_page(capture, row_offset = 1L, row_limit = 1L, column_limit = 1L)
  assert_identical(scalar_page$page$rows[[1L]]$values[[1L]]$raw, "2", "later projected page lost the scalar sibling")
  summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, list(list(id = "r:c:1", name = "value")))
  assert_identical(summaries[[1L]]$nullCount, 0L, "outer-only profiling inspected native leaf prototypes")
  assign("nested_cell_prototype", original_prototype, contract_environment)
  frame$value[[3L]] <- new.env()
  assert_error(openwrangler_r_frame_contract$materialize_page(capture, row_offset = 2L, row_limit = 1L, column_offset = 1L, column_limit = 1L), "unsupported-column")
  typed_source <- nested_frame(list(1L, 2L))
  typed_capture <- openwrangler_r_frame_contract$capture_live_frame(function() typed_source)
  openwrangler_r_frame_contract$materialize_page(typed_capture, row_limit = 1L, column_limit = 1L)
  typed_source$value <- list("a", "b")
  assert_identical(openwrangler_r_frame_contract$materialize_summaries(typed_capture,
    list(list(id = "r:c:1", name = "value")))[[1L]]$nullCount, 0L, "outer-only profile depended on changed leaf values")
  assert_error(openwrangler_r_frame_contract$materialize_page(typed_capture, row_offset = 1L, row_limit = 1L, column_offset = 1L, column_limit = 1L), "mixes atomic list element types")
  original_snapshot <- get("isolated_snapshot", contract_environment)
  assign("isolated_snapshot", function(...) stop("copy ran before nested validation"), contract_environment)
  on.exit(assign("isolated_snapshot", original_snapshot, contract_environment), add = TRUE)
  assert_error(openwrangler_r_frame_contract$isolate_capture(capture), "unsupported-column")
  assert_error(openwrangler_r_frame_contract$isolate_custom_code_input(capture), "unsupported-column")
  assert_error(openwrangler_r_frame_contract$isolate_capture(typed_capture), "mixes atomic list element types")
  assert_error(openwrangler_r_frame_contract$isolate_custom_code_input(typed_capture), "mixes atomic list element types")

  # Reused native metadata must still validate each cell's values and reject
  # different attributes before an isolation copy can run.
  guarded_cells <- list(
    list(first = factor("a", levels = c("a", "b")), bad = structure(3L, levels = c("a", "b"), class = "factor"), error = "invalid-factor"),
    list(first = as.Date("2026-01-01"), bad = structure(Inf, class = "Date"), error = "non-finite classed"),
    list(first = as.Date("2026-01-01"), bad = structure(1.5, class = "Date"), error = "fractional Date"),
    list(first = factor("a", levels = c("a", "b")), bad = factor("a", levels = c("b", "a")), error = "mixes atomic list element types"),
    list(first = 1L, bad = structure(2L, names = structure("x", hidden = new.env())), error = "unsupported-column-attributes"),
    list(first = 1L, bad = matrix(2L, 1L, 1L), error = "unsupported-column-attributes")
  )
  for (guard in guarded_cells) {
    guarded <- nested_frame(list(guard$first, guard$first))
    guarded_capture <- openwrangler_r_frame_contract$capture_live_frame(function() guarded)
    openwrangler_r_frame_contract$materialize_page(guarded_capture, row_limit = 1L, column_limit = 1L)
    guarded$value[[2L]] <- guard$bad
    assert_error(openwrangler_r_frame_contract$isolate_capture(guarded_capture), guard$error)
    assert_error(openwrangler_r_frame_contract$isolate_custom_code_input(guarded_capture), guard$error)
  }
  # Shared children count once per occurrence when a copy would serialize them.
  shared <- rep(1, 1000000L)
  large <- nested_frame(rep(list(shared), 9L))
  large_capture <- openwrangler_r_frame_contract$capture_live_frame(function() large)
  scalar <- openwrangler_r_frame_contract$materialize_page(large_capture, row_limit = 1L, column_limit = 1L)
  assert_identical(scalar$page$rows[[1L]]$values[[1L]]$raw, "1", "large child prevented scalar-only viewing")
  assert_error(openwrangler_r_frame_contract$materialize_page(large_capture, row_limit = 1L, column_offset = 1L, column_limit = 1L), "text-too-large")
  assert_error(openwrangler_r_frame_contract$isolate_capture(large_capture), "operation-output-too-large")
  assert_error(openwrangler_r_frame_contract$isolate_custom_code_input(large_capture), "operation-output-too-large")
  assign("isolated_snapshot", original_snapshot, contract_environment)

  null_source <- nested_frame(rep(list(NULL), 1000000L))
  null_capture <- openwrangler_r_frame_contract$capture_live_frame(function() null_source)
  null_isolated <- openwrangler_r_frame_contract$isolate_capture(null_capture)
  assert_identical(null_isolated$snapshot, null_source, "NULL-list pointers were charged as encoded cell envelopes")
  rm(null_isolated, null_capture, null_source)
  typed_source <- nested_frame(list(1L, NULL, integer()))
  typed_capture <- openwrangler_r_frame_contract$capture_frame(typed_source)
  for (positions in list(2L, 3L, integer())) {
    result <- openwrangler_r_frame_contract$capture_frame(typed_source[positions, , drop = FALSE],
      nullability_source = typed_capture, source_row_positions = positions)
    assert_identical(result$descriptor$schema[[2L]]$semantics, typed_capture$descriptor$schema[[2L]]$semantics,
      "a derived all-NULL or empty list column lost its captured prototype")
  }
  for (flavor in c("base", "tibble", "data.table")) {
    source <- nested_frame(list(c(left = 1L), NULL, integer()))
    source <- switch(flavor, base = source, tibble = tibble::as_tibble(source), data.table = data.table::as.data.table(source))
    if (flavor == "data.table") data.table::setkey(source, id)
    before <- serialize(source, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() source)
    isolated <- openwrangler_r_frame_contract$isolate_custom_code_input(capture)
    assert_identical(names(isolated$value[[1L]]), "left", "native copy stripped atomic child names")
    isolated$value[[1L]][[1L]] <- 99L
    assert_identical(serialize(source, NULL, version = 3L), before, "native child edit mutated source")
    stats <- openwrangler_r_frame_contract$materialize_dataset_stats(capture)
    assert_identical(stats$stats$missingCells, 1, "dataset profile counted empty or inner missing as outer NULL")
    assert_identical(stats$stats$duplicateRows, NULL, "nested dataset profile invented duplicate counts")
    target <- tempfile(fileext = ".csv")
    assert_error(openwrangler_r_frame_contract$write_csv(capture, target), "Extract or explode")
    assert_identical(file.exists(target), FALSE, "nested CSV refusal left an artifact")
  }
})

local({
  transform <- openwrangler_r_frame_contract$nested_operation_frame
  owner <- environment(transform)
  flatten <- get("flatten_native_cells", owner)
  assign("flatten_native_cells", function(...) stop("expanded output allocated before preflight"), owner)
  on.exit(assign("flatten_native_cells", flatten, owner), add = TRUE)
  text <- data.frame(id = 1:2, text = rep(strrep("x", 8192L), 2L))
  text$items <- list(seq_len(10000L), integer())
  capture <- openwrangler_r_frame_contract$capture_frame(text)
  assert_error(transform(text, capture$descriptor$schema, 3L), "operation-output-too-large")
  nested <- data.frame(id = 1:2)
  nested$items <- list(seq_len(128L), integer())
  nested$sibling <- list(rep(1, 65536L), numeric())
  capture <- openwrangler_r_frame_contract$capture_frame(nested)
  assert_error(transform(nested, capture$descriptor$schema, 2L), "operation-output-too-large")
  small <- data.frame(id = 1L); small$items <- list(1:2)
  capture <- openwrangler_r_frame_contract$capture_frame(small)
  assert_error(transform(small, capture$descriptor$schema, 2L, identity_domain = 2147483646), "row-identity range")
  untyped <- data.frame(id = 1:2); untyped$items <- list(NULL, list())
  capture <- openwrangler_r_frame_contract$capture_frame(untyped)
  assert_error(transform(untyped, capture$descriptor$schema, 2L), "captured atomic element type")
  assign("flatten_native_cells", flatten, owner)
  # Named scalar leaves preserve names; reordered record keys still align.
  records <- data.frame(id = 1:3)
  records$record <- list(list(at = structure(1, class = "Date", names = "first"), flag = TRUE), NULL,
    list(flag = NA, at = structure(NA_real_, class = "Date", names = NA_character_)))
  capture <- openwrangler_r_frame_contract$capture_frame(records)
  extracted <- transform(records, capture$descriptor$schema, 2L, "at", "day")
  assert_identical(extracted$day, structure(c(1, NA_real_, NA_real_), class = "Date", names = c("first", "", NA_character_)), "record extraction lost exact named scalar attributes")
  assert_identical(extracted$record, records$record, "record extraction changed the parent")
  assert_error(transform(records, capture$descriptor$schema, 2L, "missing", "day"), "captured fields")
  assert_error(transform(records, capture$descriptor$schema, 2L, "at", "id"), "unique new names")
})


base_frame <- data.frame(
  duplicate = c(TRUE, NA, FALSE),
  duplicate = c(1L, NA_integer_, -2L),
  `non syntactic` = c(1.5, NaN, Inf),
  strings = c("alpha", NA_character_, "café"),
  category = factor(c("high", NA, "low"), levels = c("low", "high")),
  ordered = ordered(c("small", "large", NA), levels = c("small", "large")),
  date = as.Date(c("2026-01-01", NA, "2026-01-03")),
  instant = as.POSIXct(c("2026-01-01 12:00:00", NA, "2026-01-03 12:00:00"), tz = "Europe/Berlin"),
  elapsed = as.difftime(c(1, NA, 3), units = "hours"),
  wide = bit64::as.integer64(c("9223372036854775806", NA, "-9223372036854775807")),
  check.names = FALSE
)

for (malformed_row_names in list(
  rep("duplicate", nrow(base_frame)),
  c(paste0("row-", seq_len(nrow(base_frame) - 1L)), NA_character_),
  c(NA_integer_, NA_integer_),
  c(NA_integer_, 0L)
)) {
  malformed <- base_frame
  attr(malformed, "row.names") <- malformed_row_names
  before <- serialize(malformed, NULL, version = 3L)
  assert_error(openwrangler_r_frame_contract$capture_frame(malformed), "unsupported-frame")
  assert_identical(
    serialize(malformed, NULL, version = 3L),
    before,
    "rejecting malformed row names changed the source frame"
  )
}

unequal_columns <- structure(
  list(valid = 1:2, short = 1L),
  names = c("valid", "short"),
  class = "data.frame",
  row.names = c("row-a", "row-b")
)
unequal_columns_before <- serialize(unequal_columns, NULL, version = 3L)
assert_error(openwrangler_r_frame_contract$capture_frame(unequal_columns), "unsupported-frame")
assert_identical(
  serialize(unequal_columns, NULL, version = 3L),
  unequal_columns_before,
  "rejecting unequal dataframe columns changed the source frame"
)

compact_zero_frame <- data.table::data.table(value = 1:3)[0L]
compact_zero_before <- serialize(compact_zero_frame, NULL, version = 3L)
assert_identical(.row_names_info(compact_zero_frame, 0L), c(NA_integer_, 0L), "the native empty subset lost its compact row count")
compact_zero_capture <- openwrangler_r_frame_contract$capture_frame(compact_zero_frame)
compact_zero_page <- openwrangler_r_frame_contract$materialize_page(compact_zero_capture, row_limit = 1L, column_limit = 1L)
assert_identical(compact_zero_page$page$totalRows, 0L, "compact zero row names changed the empty height")
assert_identical(compact_zero_page$page$rows, I(list()), "an empty table published row values")
assert_identical(compact_zero_page$frameSemantics$rowNames, "positional", "compact zero row names became explicit labels")
assert_identical(serialize(compact_zero_frame, NULL, version = 3L), compact_zero_before, "capturing an empty native subset changed its source")

explicit_integer_rows <- data.frame(value = 1:2, row.names = 1:2)
explicit_integer_capture <- openwrangler_r_frame_contract$capture_frame(explicit_integer_rows)
assert_identical(
  explicit_integer_capture$descriptor$frameSemantics$rowNames,
  "explicit",
  "valid explicit integer row names were rejected"
)

explicit_empty_row <- data.frame(value = 1L, row.names = "")
explicit_empty_capture <- openwrangler_r_frame_contract$capture_frame(explicit_empty_row)
assert_identical(
  explicit_empty_capture$descriptor$shape$rows,
  1L,
  "a valid explicit empty row name was rejected"
)

base_capture <- openwrangler_r_frame_contract$capture_frame(base_frame)
base_page <- openwrangler_r_frame_contract$materialize_page(
  base_capture,
  row_offset = 0L,
  row_limit = 3L,
  column_offset = 0L,
  column_limit = 20L
)
assert_identical(base_page$dataframeFlavor, "r.data.frame", "base data.frame flavor changed")
assert_identical(base_page$contractVersion, 7L, "R frame contract version changed")
assert_identical(base_page$shape, list(rows = 3L, columns = 10L), "base frame shape changed")
assert_identical(base_page$frameSemantics$rowNames, "positional", "automatic row names were not positional")
assert_true(is.null(base_page$page$rows[[1L]]$rowLabel), "automatic row names leaked into the page")
assert_identical(vapply(base_page$schema, `[[`, character(1L), "id"), sprintf("r:c:%d", 0:9), "IDs are positional")
assert_identical(
  vapply(base_page$schema, `[[`, character(1L), "name"),
  c("duplicate", "duplicate", "non syntactic", "strings", "category", "ordered", "date", "instant", "elapsed", "wide"),
  "duplicate and non-syntactic names were not preserved"
)
assert_identical(base_page$schema[[5L]]$semantics$levels, I(c("low", "high")), "factor levels changed")
assert_identical(base_page$schema[[6L]]$semantics$ordered, TRUE, "ordered-factor metadata changed")
assert_identical(base_page$schema[[8L]]$semantics$timezone, "Europe/Berlin", "POSIXct timezone changed")
assert_identical(base_page$schema[[9L]]$semantics$units, "hours", "difftime units changed")
assert_identical(base_page$page$rows[[1L]]$values[[10L]]$raw, "9223372036854775806", "integer64 lost precision")
assert_identical(base_page$page$rows[[2L]]$values[[3L]]$kind, "nan", "NaN was not distinguished from NA")
assert_identical(base_page$page$rows[[2L]]$values[[2L]]$kind, "null", "NA was not represented as null")
assert_identical(base_page$page$rows[[3L]]$values[[3L]]$kind, "infinity", "infinity was not typed")
assert_identical(base_page$page$rows[[3L]]$values[[3L]]$sign, 1L, "infinity sign changed")
assert_true(jsonlite::validate(openwrangler_r_frame_contract$encode_page(base_capture, row_limit = 3L)), "JSON is invalid")

date_page_s3_script <- tempfile(fileext = ".R")
writeLines(c(
  "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
  "invisible(assert_no_warning({",
  "local({",
  "  source(commandArgs(trailingOnly = TRUE)[[1L]], local = FALSE)",
  "  calls <- 0L",
  "  registerS3method(\"is.na\", \"Date\", function(x) { calls <<- calls + 1L; base::is.na(base::unclass(x)) }, envir = .GlobalEnv)",
  "  source_frame <- data.frame(day = as.Date(c(\"2026-01-01\", NA)), check.names = FALSE)",
  "  source_before <- serialize(source_frame, NULL, version = 3L)",
  "  capture <- openwrangler_r_frame_contract$capture_frame(source_frame)",
  "  page <- openwrangler_r_frame_contract$materialize_page(capture, row_offset = 0L, row_limit = 2L, column_offset = 0L, column_limit = 1L)",
  "  if (!identical(calls, 0L)) stop(\"Date page encoding dispatched to a caller is.na.Date method\", call. = FALSE)",
  "  if (!identical(page$page$rows[[1L]]$values[[1L]]$display, \"2026-01-01\") || !identical(page$page$rows[[2L]]$values[[1L]]$kind, \"null\")) stop(\"Date page encoding changed under S3 isolation\", call. = FALSE)",
  "  if (!identical(serialize(source_frame, NULL, version = 3L), source_before)) stop(\"Date page encoding mutated its source\", call. = FALSE)",
  "})",
  "}, \"Date page S3-isolation child\"))"
), date_page_s3_script, useBytes = TRUE)
date_page_s3_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c("--vanilla", date_page_s3_script, normalizePath("r/openwrangler_runtime/frame_contract.R")),
  stdout = TRUE,
  stderr = TRUE
)
date_page_s3_status <- attr(date_page_s3_output, "status", exact = TRUE)
if (!is.null(date_page_s3_status) && date_page_s3_status != 0L) {
  stop(paste(c("Date page S3-isolation child failed", date_page_s3_output), collapse = "\n"), call. = FALSE)
}
unlink(date_page_s3_script)

integer64_capture_s3_script <- tempfile(fileext = ".R")
writeLines(c(
  "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
  "invisible(assert_no_warning({",
  "local({",
  "  source(commandArgs(trailingOnly = TRUE)[[1L]], local = FALSE)",
  "  requireNamespace(\"bit64\", quietly = TRUE)",
  "  source_frame <- data.frame(value = bit64::as.integer64(c(4, 5)), check.names = FALSE)",
  "  source_before <- serialize(source_frame, NULL, version = 3L)",
  "  source_capture <- openwrangler_r_frame_contract$capture_frame(source_frame)",
  "  registerS3method(\"length\", \"integer64\", function(x) stop(\"length.integer64 was dispatched\", call. = FALSE), envir = .GlobalEnv)",
  "  registerS3method(\"anyNA\", \"integer64\", function(x, recursive = FALSE) stop(\"anyNA.integer64 was dispatched\", call. = FALSE), envir = .GlobalEnv)",
  "  result <- openwrangler_r_frame_contract$formula_column_at(source_frame, 1L, \"value\", \"add\", \"sum\", right_value = 1L)",
  "  capture <- openwrangler_r_frame_contract$capture_frame(result, nullability_source = source_capture, source_positions = c(1L, 1L), output_ids = c(\"r:c:0\", \"c:step:f:0\"), formula_positions = 2L)",
  "  page <- openwrangler_r_frame_contract$materialize_page(capture, row_offset = 0L, row_limit = 2L, column_offset = 0L, column_limit = 2L)",
  "  if (!identical(capture$descriptor$schema[[2L]]$nullable, FALSE)) stop(\"integer64 Formula nullability changed under S3 isolation\", call. = FALSE)",
  "  raw <- vapply(page$page$rows, function(row) row$values[[2L]]$raw, character(1L))",
  "  if (!identical(raw, c(\"5\", \"6\"))) stop(\"integer64 Formula page changed under S3 isolation\", call. = FALSE)",
  "  if (!identical(serialize(source_frame, NULL, version = 3L), source_before)) stop(\"integer64 Formula capture mutated its source\", call. = FALSE)",
  "})",
  "}, \"integer64 Formula capture S3-isolation child\"))"
), integer64_capture_s3_script, useBytes = TRUE)
integer64_capture_s3_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c("--vanilla", integer64_capture_s3_script, normalizePath("r/openwrangler_runtime/frame_contract.R")),
  stdout = TRUE,
  stderr = TRUE
)
integer64_capture_s3_status <- attr(integer64_capture_s3_output, "status", exact = TRUE)
if (!is.null(integer64_capture_s3_status) && integer64_capture_s3_status != 0L) {
  stop(paste(c("integer64 Formula capture S3-isolation child failed", integer64_capture_s3_output), collapse = "\n"), call. = FALSE)
}
unlink(integer64_capture_s3_script)

assert_true(openwrangler_r_frame_contract$parquet_export_available(), "Arrow was not detected")
expected_export_formats <- c(
  "csv",
  if (openwrangler_r_frame_contract$parquet_export_available()) "parquet",
  "jsonl",
  if (openwrangler_r_frame_contract$parquet_export_available()) "feather",
  if (requireNamespace("writexl", quietly = TRUE)) "xlsx",
  "rds"
)
assert_identical(
  openwrangler_r_frame_contract$export_formats(),
  expected_export_formats,
  "the R export format probe changed"
)

configured_csv_target <- tempfile(fileext = ".csv")
configured_csv_details <- openwrangler_r_frame_contract$write_csv(
  openwrangler_r_frame_contract$capture_frame(data.frame(city = c("café§Nord", "Berlin"), value = c(1L, 2L))),
  configured_csv_target,
  list(format = "csv", delimiter = "§", quoteChar = "\"", encoding = "utf-8", header = FALSE)
)
assert_identical(configured_csv_details$rows, 2L, "configured CSV export changed the row count")
assert_identical(configured_csv_details$columns, 2L, "configured CSV export changed the column count")
assert_identical(
  enc2utf8(readLines(configured_csv_target, encoding = "UTF-8", warn = FALSE)),
  c("\"café§Nord\"§1", "\"Berlin\"§2"),
  "configured CSV export changed the exact UTF-8 dialect output"
)
unlink(configured_csv_target)

rds_target <- tempfile(fileext = ".rds")
rds_source <- data.frame(
  city = factor(c("Milan", "Rome")),
  value = c(10L, 20L),
  stringsAsFactors = FALSE
)
rds_details <- openwrangler_r_frame_contract$write_rds(
  openwrangler_r_frame_contract$capture_frame(rds_source),
  rds_target,
  list(format = "rds")
)
assert_identical(rds_details$rows, 2L, "RDS export changed the row count")
assert_identical(rds_details$columns, 2L, "RDS export changed the column count")
assert_identical(readRDS(rds_target), rds_source, "RDS export did not round-trip identically via readRDS")
unlink(rds_target)


local({
  original_locale <- Sys.getlocale("LC_CTYPE")
  on.exit(Sys.setlocale("LC_CTYPE", original_locale))
  utf8 <- rawToChar(as.raw(c(0xc3, 0xa9)))
  Encoding(utf8) <- "UTF-8"
  latin1 <- rawToChar(as.raw(0xe9))
  Encoding(latin1) <- "latin1"
  unmarked <- rawToChar(as.raw(c(0xc3, 0xa9)))
  source <- data.frame(
    text = c(utf8, latin1, unmarked, NA_character_, "a\"\nb"),
    category = structure(c(1L, NA_integer_, 1L, 2L, 3L),
      levels = c(latin1, "", "a\"\nb", "unused"), class = "factor"),
    value = 1:5,
    check.names = FALSE
  )
  names(source)[1L] <- "é\"name"
  expected <- charToRaw(paste0(
    "\"é\"\"name\"§\"category\"§\"value\"\n",
    "\"é\"§\"é\"§1\n\"é\"§§2\n\"é\"§\"é\"§3\n§\"\"§4\n",
    "\"a\"\"\nb\"§\"a\"\"\nb\"§5\n"
  ))
  sources <- list(source, tibble::as_tibble(source), data.table::as.data.table(source))
  write_bytes <- function(value, options = NULL) {
    before <- serialize(value, NULL, version = 3L)
    target <- tempfile(fileext = ".csv")
    on.exit(if (file.exists(target)) unlink(target))
    result <- openwrangler_r_frame_contract$write_csv(
      openwrangler_r_frame_contract$capture_frame(value), target, options
    )
    bytes <- readBin(target, "raw", n = result$bytes)
    assert_identical(serialize(value, NULL, version = 3L), before, "CSV preparation changed source storage or encoding")
    bytes
  }
  assert_identical(Sys.setlocale("LC_CTYPE", "C"), "C", "CSV encoding test could not select the C locale")
  for (value in sources) {
    assert_identical(
      write_bytes(value, list(format = "csv", delimiter = "§", quoteChar = "\"", encoding = "utf-8", header = TRUE)),
      expected,
      "CSV export changed Unicode, quoting, factor labels, native numbers or LF bytes in the C locale"
    )
  }
  assert_identical(write_bytes(data.frame(text = character())), charToRaw("\"text\"\n"), "empty CSV schema changed")
  assert_identical(write_bytes(data.frame(text = c(NA_character_, NA_character_))), charToRaw("\"text\"\n\n\n"), "CSV missing values changed")
  local({
    options_for <- function(delimiter) {
      list(format = "csv", delimiter = delimiter, quoteChar = "\"", encoding = "utf-8", header = TRUE)
    }
    restricted <- list(
      list(value = 2L, delimiters = "-0123456789"),
      list(value = 1.25, delimiters = ".0123456789e+-Inf"),
      list(value = FALSE, delimiters = "TRUEFALSE")
    )
    target <- tempfile(fileext = ".csv")
    on.exit(if (file.exists(target)) unlink(target))
    for (case in restricted) {
      frame <- data.frame(value = case$value)
      before <- serialize(frame, NULL, version = 3L)
      capture <- openwrangler_r_frame_contract$capture_frame(frame)
      for (delimiter in unique(strsplit(case$delimiters, "", fixed = TRUE)[[1L]])) {
        assert_error(openwrangler_r_frame_contract$write_csv(capture, target, options_for(delimiter)), "export-write-failed")
        assert_true(!file.exists(target), "a restricted CSV delimiter created an artifact")
        assert_identical(write_bytes(frame[FALSE, , drop = FALSE], options_for(delimiter)), charToRaw("\"value\"\n"),
          "a restricted delimiter prevented an empty CSV export")
        missing <- frame[NA_integer_, , drop = FALSE]
        assert_identical(write_bytes(missing, options_for(delimiter)), charToRaw("\"value\"\n\n"),
          "a restricted delimiter prevented an all-missing CSV export")
      }
      assert_identical(serialize(frame, NULL, version = 3L), before, "CSV delimiter refusal changed the source")
    }
    assert_identical(write_bytes(data.frame(value = c(NA_real_, NaN)), options_for(".")),
      charToRaw("\"value\"\n\n\n"), "plain numeric NaN changed its existing CSV missing representation")
    later_value <- data.frame(value = c(rep(NA_real_, 65536L), 1.25))
    capture <- openwrangler_r_frame_contract$capture_frame(later_value)
    assert_error(openwrangler_r_frame_contract$write_csv(capture, target, options_for(".")), "export-write-failed")
    assert_true(!file.exists(target), "CSV delimiter validation missed a value beyond the first presence slice")
    for (delimiter in c(",", "\t", ";", "|", "§", ":", "N")) {
      assert_identical(write_bytes(data.frame(value = c(1.25, NA_real_, NaN)), options_for(delimiter)),
        charToRaw("\"value\"\n1.25\n\n\n"), "a safe custom delimiter changed native numeric CSV values")
    }
    for (delimiter in c(".", ":", "0")) {
      assert_identical(
        write_bytes(data.frame(value = structure(c(1.25, NA_real_), class = "difftime", units = "hours")), options_for(delimiter)),
        charToRaw("\"value\"\n\"1:15:00\"\n\n"),
        "a delimiter inside duration text was not quoted"
      )
    }
  })
  local({
    original_options <- options(OutDec = ",")
    on.exit(options(original_options))
    units <- c("secs", "mins", "hours", "days", "weeks")
    durations <- as.data.frame(setNames(lapply(units, function(unit) {
      structure(c(0.25, -1.5, 0, NA_real_), class = "difftime", units = unit)
    }), units))
    durations$number <- c(0.25, -1.5, 0, NA_real_)
    expected_fields <- list(
      c("\"0:00:00.250000\"", "\"0:00:15\"", "\"0:15:00\"", "\"6:00:00\"", "\"1 day, 18:00:00\"", "0.25"),
      c(
        "\"-1 day, 23:59:58.500000\"", "\"-1 day, 23:58:30\"", "\"-1 day, 22:30:00\"", "\"-2 days, 12:00:00\"",
        "\"-11 days, 12:00:00\"", "-1.5"
      ),
      c(rep("\"0:00:00\"", 5L), "0"),
      rep("", 6L)
    )
    expected_rows <- function(delimiter) {
      paste0(vapply(expected_fields, paste, character(1L), collapse = delimiter), "\n", collapse = "")
    }
    expected <- charToRaw(paste0("\"secs\",\"mins\",\"hours\",\"days\",\"weeks\",\"number\"\n", expected_rows(",")))
    for (value in list(durations, tibble::as_tibble(durations), data.table::as.data.table(durations))) {
      assert_identical(write_bytes(value), expected, "CSV durations changed their timedelta text under OutDec")
    }
    assert_identical(
      write_bytes(durations, list(format = "csv", delimiter = "§", quoteChar = "\"", encoding = "utf-8", header = FALSE)),
      charToRaw(expected_rows("§")),
      "headerless CSV duration export changed the configured delimiter"
    )
    assert_identical(write_bytes(durations[FALSE, , drop = FALSE]),
      charToRaw("\"secs\",\"mins\",\"hours\",\"days\",\"weeks\",\"number\"\n"),
      "empty CSV duration columns changed")
    assert_identical(write_bytes(durations[4L, , drop = FALSE]),
      charToRaw("\"secs\",\"mins\",\"hours\",\"days\",\"weeks\",\"number\"\n,,,,,\n"),
      "all-missing CSV duration columns changed")
    assert_identical(
      write_bytes(data.frame(duration = structure(c(NA_real_, NA_real_), class = "difftime", units = "hours"))),
      charToRaw("\"duration\"\n\n\n"),
      "CSV missing durations changed"
    )
    invalid_duration <- data.frame(duration = structure(c(rep(0.25, 65536L), NaN), class = "difftime", units = "hours"))
    before <- serialize(invalid_duration, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_frame(invalid_duration)
    invisible(openwrangler_r_frame_contract$materialize_page(capture, row_limit = 1L))
    assert_error(openwrangler_r_frame_contract$materialize_page(capture, row_offset = 65536L, row_limit = 1L), "unsupported-cell")
    target <- tempfile(fileext = ".csv")
    on.exit(if (file.exists(target)) unlink(target), add = TRUE)
    assert_error(openwrangler_r_frame_contract$write_csv(capture, target), "export-write-failed")
    assert_true(!file.exists(target), "off-page duration NaN created a CSV artifact")
    assert_identical(serialize(invalid_duration, NULL, version = 3L), before, "refused CSV duration export changed its source")
    for (value in c(Inf, -Inf, 2^50, -2^50)) {
      unshowable <- openwrangler_r_frame_contract$capture_frame(
        data.frame(duration = structure(c(0.25, value), class = "difftime", units = "hours"))
      )
      assert_error(openwrangler_r_frame_contract$materialize_page(unshowable, row_limit = 2L), "unsupported-cell")
      assert_error(openwrangler_r_frame_contract$write_csv(unshowable, target), "export-write-failed")
      assert_true(!file.exists(target), "an infinite or too long duration created a CSV artifact")
    }
  })
  local({
    # Every engine shows and exports a duration as the text in the shared contract, whatever its R units.
    contract <- jsonlite::fromJSON("fixtures/duration-text-contract.json", simplifyVector = FALSE)$durations
    nanoseconds <- vapply(contract, function(case) if (is.null(case$nanoseconds)) NA_real_ else as.double(case$nanoseconds), double(1L))
    texts <- vapply(contract, `[[`, character(1L), "text")
    unit_seconds <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)
    for (unit in names(unit_seconds)) {
      source <- data.frame(elapsed = structure(nanoseconds / 1e9 / unit_seconds[[unit]], class = "difftime", units = unit))
      # One quoted field per line; strsplit drops the empty text after the final line break.
      exported <- sub("^\"(.*)\"$", "\\1", strsplit(rawToChar(write_bytes(source)), "\n", fixed = TRUE)[[1L]][-1L])
      assert_identical(exported, texts, sprintf("CSV durations in %s differ from the shared duration text", unit))
      page <- openwrangler_r_frame_contract$materialize_page(
        openwrangler_r_frame_contract$capture_frame(source), row_limit = length(texts)
      )
      shown <- vapply(page$page$rows, function(row) row$values[[1L]]$display, character(1L))
      present <- !is.na(nanoseconds)
      assert_identical(shown[present], texts[present], sprintf("grid durations in %s differ from the shared duration text", unit))
    }
  })
  local({
    original_options <- options(OutDec = ",", digits.secs = 3L)
    original_timezone <- Sys.getenv("TZ", unset = NA_character_)
    on.exit({
      options(original_options)
      if (is.na(original_timezone)) Sys.unsetenv("TZ") else Sys.setenv(TZ = original_timezone)
    })
    Sys.setenv(TZ = "America/New_York")
    expected_options <- options()
    cases <- list(
      list(value = 59.9999998, timezone = "UTC", expected = "1970-01-01 00:01:00"),
      list(value = -0.0000001, timezone = "UTC", expected = "1970-01-01"),
      list(value = 1767225600 - 2^-22, timezone = "UTC", expected = "2026-01-01"),
      list(value = as.double(as.POSIXct("2026-03-29 01:00:00", tz = "UTC")) - 2^-22,
        timezone = "Europe/Berlin", expected = "2026-03-29 03:00:00"),
      list(value = as.double(as.POSIXct("2026-10-25 01:00:00", tz = "UTC")) - 2^-22,
        timezone = "Europe/Berlin", expected = "2026-10-25 02:00:00"),
      list(value = as.double(as.POSIXct("1930-01-01 01:00:00", tz = "Europe/Amsterdam")) - 2^-22,
        timezone = "Europe/Amsterdam", expected = "1930-01-01 01:00:00"),
      list(value = -0.0000001, timezone = NULL, expected = "1969-12-31 19:00:00"),
      list(value = -0.0000001, timezone = "", expected = "1969-12-31 19:00:00")
    )
    for (case in cases) {
      column <- structure(c(case$value, 1.123456789, NA_real_),
        class = c("POSIXct", "POSIXt"), tzone = case$timezone, names = c("carry", "ordinary", "missing"))
      frame <- structure(list(at = column), class = "data.frame", row.names = 1:3)
      assert_identical(names(frame[[1L]]), c("carry", "ordinary", "missing"), "the timestamp fixture lost its column names")
      expected <- charToRaw(paste0("\"at\"\n\"", case$expected, "\"\n\"", as.character(column)[[2L]], "\"\n\n"))
      assert_identical(write_bytes(frame), expected, "CSV timestamp rounding did not carry into the correct local date/time")
      assert_identical(options(), expected_options, "CSV timestamp formatting changed caller options")
    }
    named_frame <- structure(list(at = structure(c(59.9999998, 1, NA_real_),
      class = c("POSIXct", "POSIXt"), tzone = "UTC", names = c("carry", "ordinary", "missing"))),
      class = "data.frame", row.names = 1:3)
    expected <- charToRaw("\"at\"\n\"1970-01-01 00:01:00\"\n\"1970-01-01 00:00:01\"\n\n")
    for (frame in list(named_frame, tibble::as_tibble(named_frame), data.table::as.data.table(named_frame))) {
      assert_identical(write_bytes(frame), expected, "timestamp carry changed a supported frame flavor")
    }
    for (values in list(numeric(), c(NA_real_, NA_real_), c(Inf, -Inf, NaN, NA_real_), c(59.99999949, 1.9999999))) {
      column <- structure(values, class = c("POSIXct", "POSIXt"), tzone = "UTC")
      assert_identical(write_bytes(data.frame(at = column)), write_bytes(data.frame(at = as.character(column))),
        "CSV timestamp carry changed an unaffected native timestamp field")
    }
    late_frame <- data.frame(at = structure(c(rep(1, 65536L), 59.9999998, NA_real_),
      class = c("POSIXct", "POSIXt"), tzone = "UTC"), control = "keep")
    expected <- charToRaw(paste0(strrep("\"1970-01-01 00:00:01\":\"keep\"\n", 65536L),
      "\"1970-01-01 00:01:00\":\"keep\"\n:\"keep\"\n"))
    assert_identical(write_bytes(late_frame,
      list(format = "csv", delimiter = ":", quoteChar = "\"", encoding = "utf-8", header = FALSE)),
      expected, "CSV timestamp carry missed a later slice or changed quoted custom-delimiter output")
    local({
      capture <- openwrangler_r_frame_contract$capture_frame(named_frame)
      before <- serialize(named_frame, NULL, version = 3L)
      methods <- get(".__S3MethodsTable__.", envir = asNamespace("base"))
      previous <- get0("as.character.POSIXct", envir = methods, inherits = FALSE)
      on.exit({
        if (is.null(previous)) rm("as.character.POSIXct", envir = methods) else assign("as.character.POSIXct", previous, envir = methods)
      })
      registerS3method("as.character", "POSIXct", function(...) stop("native timestamp formatter failure", call. = FALSE),
        envir = asNamespace("base"))
      target <- tempfile(fileext = ".csv")
      on.exit(if (file.exists(target)) unlink(target), add = TRUE)
      assert_error(openwrangler_r_frame_contract$write_csv(capture, target), "export-write-failed")
      assert_true(!file.exists(target), "a failed timestamp formatter left a CSV artifact")
      assert_identical(serialize(named_frame, NULL, version = 3L), before, "failed timestamp formatting changed its source")
    })
    assert_identical(write_bytes(named_frame), charToRaw("\"at\"\n\"1970-01-01 00:01:00\"\n\"1970-01-01 00:00:01\"\n\n"),
      "CSV export did not recover after a native timestamp formatter failure")
  })
  long_text <- strrep("x", 9000L)
  long_source <- data.frame(text = c("safe", long_text))
  long_capture <- openwrangler_r_frame_contract$capture_frame(long_source)
  invisible(openwrangler_r_frame_contract$materialize_page(long_capture, row_limit = 1L))
  assert_error(openwrangler_r_frame_contract$materialize_page(long_capture, row_offset = 1L, row_limit = 1L), "text-too-large")
  assert_identical(write_bytes(long_source), charToRaw(paste0("\"text\"\n\"safe\"\n\"", long_text, "\"\n")), "CSV incorrectly applied the page cell size limit")
  for (encoding in c("UTF-8", "bytes")) {
    invalid <- rawToChar(as.raw(0xff))
    Encoding(invalid) <- encoding
    capture <- openwrangler_r_frame_contract$capture_frame(data.frame(text = c("safe", invalid)))
    invisible(openwrangler_r_frame_contract$materialize_page(capture, row_limit = 1L))
    target <- tempfile(fileext = ".csv")
    on.exit(if (file.exists(target)) unlink(target), add = TRUE)
    assert_error(openwrangler_r_frame_contract$write_csv(capture, target), "invalid-text")
    assert_true(!file.exists(target), "invalid off-page CSV text left an artifact")
  }
  failing_writer <- openwrangler_r_frame_contract$write_csv
  failure_scope <- new.env(parent = environment(failing_writer))
  failure_scope$flush <- function(...) stop("owned CSV flush failure", call. = FALSE)
  environment(failing_writer) <- failure_scope
  target <- tempfile(fileext = ".csv")
  on.exit(if (file.exists(target)) unlink(target), add = TRUE)
  assert_error(failing_writer(openwrangler_r_frame_contract$capture_frame(source), target), "export-write-failed")
  assert_true(!file.exists(target), "failed CSV writer left an artifact")
})

for (invalid_options in list(
  list(format = "csv", delimiter = ";", quoteChar = "'", encoding = "utf-8", header = TRUE),
  list(format = "csv", delimiter = ";", quoteChar = "\"", encoding = "latin-1", header = TRUE),
  list(format = "csv", delimiter = "", quoteChar = "\"", encoding = "utf-8", header = TRUE),
  list(format = "csv", delimiter = "\n", quoteChar = "\"", encoding = "utf-8", header = TRUE),
  list(format = "csv", delimiter = "\"", quoteChar = "\"", encoding = "utf-8", header = TRUE),
  list(format = "csv", delimiter = ";", quoteChar = "\"", encoding = "utf-8", header = 1L)
)) {
  rejected_csv_target <- tempfile(fileext = ".csv")
  assert_error(
    openwrangler_r_frame_contract$write_csv(base_capture, rejected_csv_target, invalid_options),
    "invalid-export-options"
  )
  assert_true(!file.exists(rejected_csv_target), "invalid CSV options created an artifact")
}

rejected_parquet_target <- tempfile(fileext = ".parquet")
assert_error(
  openwrangler_r_frame_contract$write_parquet(
    base_capture,
    rejected_parquet_target,
    list(format = "parquet", delimiter = ",")
  ),
  "invalid-export-options"
)
assert_true(!file.exists(rejected_parquet_target), "CSV-only Parquet options created an artifact")

parquet_target <- tempfile(fileext = ".parquet")
parquet_details <- openwrangler_r_frame_contract$write_parquet(base_capture, parquet_target)
assert_identical(parquet_details$rows, 3L, "Parquet export changed the row count")
assert_identical(parquet_details$columns, 10L, "Parquet export changed the column count")
assert_true(parquet_details$bytes >= 8, "Parquet export reported an invalid byte count")
parquet_connection <- file(parquet_target, open = "rb")
parquet_prefix <- readBin(parquet_connection, what = "raw", n = 4L)
seek(parquet_connection, where = -4L, origin = "end", rw = "read")
parquet_suffix <- readBin(parquet_connection, what = "raw", n = 4L)
close(parquet_connection)
assert_identical(parquet_prefix, charToRaw("PAR1"), "Parquet export has an invalid header")
assert_identical(parquet_suffix, charToRaw("PAR1"), "Parquet export has an invalid footer")
parquet_frame <- nanoparquet::read_parquet(
  parquet_target,
  options = nanoparquet::parquet_options(class = "data.frame", read_int64_type = "integer64")
)
assert_identical(names(parquet_frame), names(base_frame), "Parquet export changed duplicate or non-syntactic names")
assert_identical(parquet_frame[[1L]], base_frame[[1L]], "Parquet export changed logical values")
assert_identical(parquet_frame[[2L]], base_frame[[2L]], "Parquet export changed integer values")
assert_identical(parquet_frame[[3L]], base_frame[[3L]], "Parquet export changed double, NaN, or infinity values")
assert_identical(parquet_frame[[4L]], base_frame[[4L]], "Parquet export changed UTF-8 text")
assert_identical(as.character(parquet_frame[[5L]]), as.character(base_frame[[5L]]), "Parquet export changed factor values")
assert_identical(levels(parquet_frame[[5L]]), levels(base_frame[[5L]]), "Parquet export changed factor levels")
assert_identical(as.character(parquet_frame[[6L]]), as.character(base_frame[[6L]]), "Parquet export changed ordered values")
assert_identical(as.numeric(parquet_frame[[7L]]), as.numeric(base_frame[[7L]]), "Parquet export changed Date values")
assert_identical(as.numeric(parquet_frame[[8L]]), as.numeric(base_frame[[8L]]), "Parquet export changed POSIXct instants")
assert_identical(as.numeric(parquet_frame[[9L]], units = "secs"), as.numeric(base_frame[[9L]], units = "secs"), "Parquet export changed difftime values")
assert_identical(arrow::read_parquet(parquet_target, as_data_frame = FALSE)[[10L]]$cast(arrow::utf8())$as_vector(),
  as.character(base_frame[[10L]]), "Parquet export lost integer64 precision")
unlink(parquet_target)

local({
  compression_frame <- data.frame(
    id = c(2L, 1L),
    label = c("beta", "alpha"),
    value = c(2.5, NA_real_),
    flag = c(TRUE, FALSE),
    when = as.POSIXct(c("2026-01-02 03:04:05", NA_character_), tz = "UTC"),
    check.names = FALSE
  )
  compression_capture <- openwrangler_r_frame_contract$capture_frame(compression_frame)
  for (codec in c("snappy", "zstd", "gzip")) {
    target <- tempfile(fileext = ".parquet")
    details <- openwrangler_r_frame_contract$write_parquet(
      compression_capture,
      target,
      list(format = "parquet", compression = codec)
    )
    assert_identical(details$rows, 2L, "compressed Parquet export changed the row count")
    metadata <- nanoparquet::read_parquet_metadata(target)
    assert_identical(
      unique(as.character(metadata$column_chunks$codec)),
      toupper(codec),
      paste("Parquet export did not use the requested", codec, "compression")
    )
    loaded <- arrow::read_parquet(target)
    assert_identical(loaded$id, compression_frame$id, "compressed Parquet export changed integer values")
    assert_identical(loaded$label, compression_frame$label, "compressed Parquet export changed text values")
    assert_identical(loaded$value, compression_frame$value, "compressed Parquet export changed double values")
    unlink(target)
  }
  for (invalid_compression in list("lz4", "", 1L, NA_character_)) {
    rejected_target <- tempfile(fileext = ".parquet")
    assert_error(
      openwrangler_r_frame_contract$write_parquet(
        compression_capture,
        rejected_target,
        list(format = "parquet", compression = invalid_compression)
      ),
      "invalid-export-options"
    )
    assert_true(!file.exists(rejected_target), "invalid Parquet compression created an artifact")
  }
  jsonl_target <- tempfile(fileext = ".jsonl")
  jsonl_details <- openwrangler_r_frame_contract$write_jsonl(compression_capture, jsonl_target)
  assert_identical(jsonl_details$rows, 2L, "JSON Lines export changed the row count")
  assert_identical(jsonl_details$columns, 5L, "JSON Lines export changed the column count")
  jsonl_lines <- readLines(jsonl_target, warn = FALSE, encoding = "UTF-8")
  assert_identical(length(jsonl_lines), 2L, "JSON Lines export did not write one object per row")
  jsonl_records <- jsonlite::fromJSON(paste0("[", paste(jsonl_lines, collapse = ","), "]"), simplifyVector = FALSE)
  assert_identical(jsonl_records[[1L]]$id, 2L, "JSON Lines export changed an integer value")
  assert_identical(jsonl_records[[1L]]$label, "beta", "JSON Lines export changed a text value")
  assert_identical(jsonl_records[[1L]]$value, 2.5, "JSON Lines export changed a double value")
  assert_identical(jsonl_records[[1L]]$flag, TRUE, "JSON Lines export changed a logical value")
  assert_identical(jsonl_records[[1L]]$when, "2026-01-02T03:04:05Z", "JSON Lines export changed a timestamp")
  assert_true(is.null(jsonl_records[[2L]]$value), "JSON Lines export changed a missing double value")
  assert_true(is.null(jsonl_records[[2L]]$when), "JSON Lines export changed a missing timestamp")
  unlink(jsonl_target)
  for (invalid_options in list(
    list(format = "jsonl", delimiter = ","),
    list(format = "xlsx", compression = "gzip"),
    list(format = "feather", encoding = "utf-8")
  )) {
    rejected_target <- tempfile()
    writer <- get(paste0("write_", invalid_options$format), envir = environment(openwrangler_r_frame_contract$write_jsonl))
    assert_error(writer(compression_capture, rejected_target, invalid_options), "invalid-export-options")
    assert_true(!file.exists(rejected_target), "cross-format options created an artifact")
  }
  feather_target <- tempfile(fileext = ".feather")
  feather_details <- openwrangler_r_frame_contract$write_feather(compression_capture, feather_target)
  assert_identical(feather_details$rows, 2L, "Feather export changed the row count")
  assert_identical(feather_details$columns, 5L, "Feather export changed the column count")
  feather_frame <- arrow::read_ipc_file(feather_target)
  assert_identical(names(feather_frame), names(compression_frame), "Feather export changed column names")
  assert_identical(feather_frame$id, compression_frame$id, "Feather export changed integer values")
  assert_identical(feather_frame$label, compression_frame$label, "Feather export changed text values")
  assert_identical(feather_frame$value, compression_frame$value, "Feather export changed double values")
  assert_identical(feather_frame$flag, compression_frame$flag, "Feather export changed logical values")
  unlink(feather_target)
  xlsx_target <- tempfile(fileext = ".xlsx")
  if (requireNamespace("writexl", quietly = TRUE) && requireNamespace("readxl", quietly = TRUE)) {
    xlsx_details <- openwrangler_r_frame_contract$write_xlsx(compression_capture, xlsx_target)
    assert_identical(xlsx_details$rows, 2L, "Excel export changed the row count")
    assert_identical(xlsx_details$columns, 5L, "Excel export changed the column count")
    xlsx_frame <- readxl::read_excel(xlsx_target)
    assert_identical(names(xlsx_frame), names(compression_frame), "Excel export changed column names")
    assert_identical(as.integer(xlsx_frame$id), compression_frame$id, "Excel export changed integer values")
    assert_identical(xlsx_frame$label, compression_frame$label, "Excel export changed text values")
    assert_identical(xlsx_frame$flag, compression_frame$flag, "Excel export changed logical values")
  } else {
    assert_error(
      openwrangler_r_frame_contract$write_xlsx(compression_capture, xlsx_target),
      "missing-package"
    )
    assert_true(!file.exists(xlsx_target), "unavailable Excel export created an artifact")
  }
  unlink(xlsx_target)
})

local({
  for (value in c(1e-7, -1e-7, 1767225600 + 2^-22, 21 / 1000 / 1000, NaN, Inf, -Inf, 2^63 / 1e6, -2^63 / 1e6 - 1)) {
    source <- data.frame(at = structure(value, class = c("POSIXct", "POSIXt"), tzone = "UTC"))
    before <- serialize(source, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_frame(source)
    target <- tempfile(fileext = ".parquet")
    on.exit(unlink(target), add = TRUE)
    assert_error(
      openwrangler_r_frame_contract$write_parquet(capture, target),
      "exactly as Parquet microsecond timestamps"
    )
    assert_true(!file.exists(target), "a refused timestamp export retained an artifact")
    assert_identical(serialize(source, NULL, version = 3L), before, "timestamp refusal changed the source")
  }

  fixtures <- list(
    ordinary = c(0.25, 1e-6, -11676096000, 16725225600, NA_real_),
    reader_rounding = c(9e-6, 21e-6, NA_real_),
    empty = numeric(),
    missing = c(NA_real_, NA_real_)
  )
  for (name in names(fixtures)) {
    source <- data.frame(at = structure(fixtures[[name]], class = c("POSIXct", "POSIXt"), tzone = "UTC"))
    before <- serialize(source, NULL, version = 3L)
    target <- tempfile(fileext = ".parquet")
    on.exit(unlink(target), add = TRUE)
    details <- openwrangler_r_frame_contract$write_parquet(openwrangler_r_frame_contract$capture_frame(source), target)
    physical <- arrow::read_parquet(target, as_data_frame = FALSE)[[1L]]
    assert_identical(physical$type$ToString(), "timestamp[us, tz=UTC]", "timestamp export changed its physical precision")
    expected_ticks <- format(trunc(fixtures[[name]] * 1e6), scientific = FALSE, trim = TRUE, digits = 22L)
    expected_ticks[is.na(fixtures[[name]])] <- NA_character_
    assert_identical(
      physical$cast(arrow::int64())$cast(arrow::utf8())$as_vector(),
      expected_ticks,
      "timestamp validation changed an exact native microsecond encoding"
    )
    result <- nanoparquet::read_parquet(target, options = nanoparquet::parquet_options(class = "data.frame"))
    assert_identical(class(result$at), c("POSIXct", "POSIXt"), "timestamp export changed the native type")
    assert_identical(is.na(result$at), is.na(source$at), "timestamp export changed missing values")
    # Native readback divides twice; 9/21 microseconds can round differently despite correct stored ticks.
    if (name != "reader_rounding") {
      assert_identical(as.numeric(result$at), fixtures[[name]], "timestamp export changed exact native instants")
    }
    assert_identical(serialize(source, NULL, version = 3L), before, "timestamp validation changed the source")
    unlink(target)
  }
})

local({
  unit_seconds <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)
  fixtures <- list(ordinary = c(0.25, -1.25, 0, NA_real_), empty = numeric(), missing = c(NA_real_, NA_real_))
  for (unit in names(unit_seconds)) {
    unit_fixtures <- fixtures
    if (unit == "secs") unit_fixtures$nanoseconds <- c(1e-9, -1e-9, NA_real_)
    for (name in names(unit_fixtures)) {
      values <- unit_fixtures[[name]]
      source <- data.frame(elapsed = structure(values, class = "difftime", units = unit))
      before <- serialize(source, NULL, version = 3L)
      target <- tempfile(fileext = ".parquet")
      on.exit(unlink(target), add = TRUE)
      openwrangler_r_frame_contract$write_parquet(openwrangler_r_frame_contract$capture_frame(source), target)
      physical <- arrow::read_parquet(target, as_data_frame = FALSE)[[1L]]
      assert_identical(physical$type$ToString(), "duration[ns]", "duration export changed its physical precision")
      expected_ticks <- format(values * unit_seconds[[unit]] * 1e9, scientific = FALSE, trim = TRUE, digits = 22L)
      expected_ticks[is.na(values)] <- NA_character_
      assert_identical(physical$cast(arrow::int64())$cast(arrow::utf8())$as_vector(), expected_ticks,
        "duration export changed exact nanosecond ticks or missing values")
      assert_identical(as.double(physical$as_vector(), units = "secs"), values * unit_seconds[[unit]],
        "duration export changed fractional native seconds")
      assert_identical(serialize(source, NULL, version = 3L), before, "duration export changed source units or values")
      unlink(target)
    }
  }
  invalid <- lapply(c(1e-10, -1e-10, NaN, Inf, -Inf, 2^63 / 1e9, -2^63 / 1e9 - 1), as.difftime, units = "secs")
  # This seconds/nanoseconds conversion is exact, but returning to minutes changes the stored magnitude.
  invalid[[length(invalid) + 1L]] <- as.difftime(2.5e-8, units = "mins")
  for (duration in invalid) {
    source <- data.frame(elapsed = duration)
    before <- serialize(source, NULL, version = 3L)
    target <- tempfile(fileext = ".parquet")
    on.exit(unlink(target), add = TRUE)
    assert_error(openwrangler_r_frame_contract$write_parquet(openwrangler_r_frame_contract$capture_frame(source), target),
      "exactly as Parquet nanosecond durations")
    assert_true(!file.exists(target), "a refused duration export retained an artifact")
    assert_identical(serialize(source, NULL, version = 3L), before, "duration refusal changed its source")
  }
  source <- data.frame(elapsed = as.difftime(c(rep(0.25, 65536L), 1e-10), units = "secs"))
  before <- serialize(source, NULL, version = 3L)
  target <- tempfile(fileext = ".parquet")
  on.exit(unlink(target), add = TRUE)
  assert_error(openwrangler_r_frame_contract$write_parquet(openwrangler_r_frame_contract$capture_frame(source), target),
    "exactly as Parquet nanosecond durations")
  assert_true(!file.exists(target), "an off-page invalid duration created a Parquet artifact")
  assert_identical(serialize(source, NULL, version = 3L), before, "off-page duration refusal changed its source")
})

zero_column_frame <- data.frame(row.names = seq_len(3L))
zero_column_capture <- openwrangler_r_frame_contract$capture_frame(zero_column_frame)
zero_column_target <- tempfile(fileext = ".parquet")
zero_column_details <- openwrangler_r_frame_contract$write_parquet(zero_column_capture, zero_column_target)
zero_column_result <- nanoparquet::read_parquet(
  zero_column_target,
  options = nanoparquet::parquet_options(class = "data.frame")
)
assert_identical(zero_column_details$rows, 3L, "zero-column Parquet export changed the row count")
assert_identical(dim(zero_column_result), c(3L, 0L), "zero-column Parquet export did not round-trip")
unlink(zero_column_target)

existing_parquet_target <- tempfile(fileext = ".parquet")
writeBin(charToRaw("do not replace"), existing_parquet_target)
assert_error(
  openwrangler_r_frame_contract$write_parquet(base_capture, existing_parquet_target),
  "export-target-changed"
)
assert_identical(
  readBin(existing_parquet_target, what = "raw", n = file.info(existing_parquet_target)$size),
  charToRaw("do not replace"),
  "a rejected Parquet export changed an existing target"
)
unlink(existing_parquet_target)

ambient_frame <- data.frame(
  amount = 1234.5,
  instant = structure(0.25, class = c("POSIXct", "POSIXt")),
  empty_timezone_instant = structure(0.25, class = c("POSIXct", "POSIXt"), tzone = "")
)
ambient_capture <- openwrangler_r_frame_contract$capture_frame(ambient_frame)
original_out_dec <- getOption("OutDec")
original_tz <- Sys.getenv("TZ", unset = NA_character_)
options(OutDec = ",")
Sys.setenv(TZ = "America/New_York")
ambient_page_new_york <- openwrangler_r_frame_contract$materialize_page(
  ambient_capture,
  row_limit = 1L,
  column_limit = 3L
)
options(OutDec = ".")
Sys.setenv(TZ = "Asia/Tokyo")
ambient_page_tokyo <- openwrangler_r_frame_contract$materialize_page(
  ambient_capture,
  row_limit = 1L,
  column_limit = 3L
)
options(OutDec = original_out_dec)
if (is.na(original_tz)) {
  Sys.unsetenv("TZ")
} else {
  Sys.setenv(TZ = original_tz)
}
assert_identical(
  ambient_page_new_york$page$rows[[1L]]$values,
  ambient_page_tokyo$page$rows[[1L]]$values,
  "R cell display changed with ambient OutDec or TZ"
)
assert_identical(
  ambient_page_new_york$page$rows[[1L]]$values[[1L]]$display,
  "1234.5",
  "double display did not retain a JSON-safe decimal point"
)
assert_identical(
  ambient_page_new_york$page$rows[[1L]]$values[[2L]]$display,
  "1970-01-01T00:00:00.250000+00:00",
  "a timezone-less POSIXct value was not displayed in UTC"
)
assert_identical(
  ambient_page_new_york$schema[[3L]]$semantics$timezone,
  "",
  "an explicit empty POSIXct timezone was not retained in metadata"
)
assert_identical(
  ambient_page_new_york$page$rows[[1L]]$values[[3L]]$display,
  "1970-01-01T00:00:00.250000+00:00",
  "an empty-string POSIXct timezone was not displayed in UTC"
)

base_snapshot <- get("snapshot", envir = base_capture, inherits = FALSE)
base_snapshot[[1L]][1L] <- FALSE
assert_identical(base_frame[[1L]][1L], TRUE, "base snapshot mutation reached the source frame")

tibble_frame <- tibble::as_tibble(base_frame, .name_repair = "minimal")
tibble_capture <- openwrangler_r_frame_contract$capture_frame(tibble_frame)
tibble_page <- openwrangler_r_frame_contract$materialize_page(tibble_capture, row_limit = 1L, column_limit = 2L)
assert_identical(tibble_page$dataframeFlavor, "r.tibble", "tibble flavor changed")
assert_identical(tibble_page$frameSemantics$classes, I(c("tbl_df", "tbl", "data.frame")), "tibble classes changed")
tibble_snapshot <- get("snapshot", envir = tibble_capture, inherits = FALSE)
tibble_snapshot[[2L]][1L] <- 99L
assert_identical(tibble_frame[[2L]][1L], 1L, "tibble snapshot mutation reached the source frame")

table_frame <- data.table::data.table(primary_key = c(2L, 1L), value = c("b", "a"))
data.table::setkey(table_frame, primary_key)
table_before <- data.table::copy(table_frame)
table_capture <- openwrangler_r_frame_contract$capture_frame(table_frame)
table_page <- openwrangler_r_frame_contract$materialize_page(table_capture, row_limit = 2L, column_limit = 2L)
assert_identical(table_page$dataframeFlavor, "r.data.table", "data.table flavor changed")
assert_identical(table_page$frameSemantics$keyColumnIds, I("r:c:0"), "data.table key identity changed")
table_snapshot <- get("snapshot", envir = table_capture, inherits = FALSE)
table_snapshot[, value := "changed"]
assert_true(identical(table_frame, table_before), "data.table snapshot mutation reached the source frame")

collapse_source <- data.frame(
  row_id = 1:3,
  group = c("a", "a", "b"),
  value = c(3.5, 1.5, 2.5),
  stringsAsFactors = FALSE
)
collapse_cases <- list(
  list(frame = collapse::qDF(collapse_source), flavor = "r.data.frame", classes = "data.frame"),
  list(frame = collapse::qTBL(collapse_source), flavor = "r.tibble", classes = c("tbl_df", "tbl", "data.frame")),
  list(frame = collapse::qDT(collapse_source), flavor = "r.data.table", classes = c("data.table", "data.frame"))
)
for (case in collapse_cases) {
  assert_identical(class(case$frame), case$classes, "collapse quick conversion returned unexpected classes")
  capture <- openwrangler_r_frame_contract$capture_frame(case$frame)
  page <- openwrangler_r_frame_contract$materialize_page(capture, row_limit = 3L, column_limit = 3L)
  assert_identical(page$dataframeFlavor, case$flavor, "collapse quick conversion used the wrong dataframe flavor")
  assert_identical(page$shape, list(rows = 3L, columns = 3L), "collapse quick conversion changed shape")
  assert_identical(
    vapply(page$schema, `[[`, character(1L), "name"),
    c("row_id", "group", "value"),
    "collapse quick conversion changed column names"
  )
}

named_live_table_cases <- list(
  list(
    label = "data.table",
    frame = data.table::data.table(id = 1:2, value = c(10L, 20L))
  ),
  list(
    label = "collapse qDT",
    frame = collapse::qDT(data.frame(id = 1:2, value = c(10L, 20L)))
  )
)
for (case in named_live_table_cases) {
  expected_element_names <- c("left", "right")
  data.table::setattr(.subset2(case$frame, 2L), "names", expected_element_names)
  source_before <- serialize(case$frame, NULL, version = 3L)
  source_reader <- local({
    source <- case$frame
    function() source
  })
  live_capture <- openwrangler_r_frame_contract$capture_live_frame(source_reader)
  isolated_capture <- openwrangler_r_frame_contract$isolate_capture(live_capture)
  isolated_frame <- get("snapshot", envir = isolated_capture, inherits = FALSE)
  assert_identical(
    attr(.subset2(isolated_frame, 2L), "names", exact = TRUE),
    expected_element_names,
    paste(case$label, "editing isolation stripped data.table element names")
  )
  custom_input <- openwrangler_r_frame_contract$isolate_custom_code_input(isolated_capture)
  assert_identical(
    attr(.subset2(custom_input, 2L), "names", exact = TRUE),
    expected_element_names,
    paste(case$label, "Custom Code input isolation stripped data.table element names")
  )
  data.table::set(custom_input, j = 2L, value = c(101L, 102L))
  data.table::setattr(.subset2(custom_input, 2L), "names", c("changed-left", "changed-right"))
  assert_identical(
    serialize(case$frame, NULL, version = 3L),
    source_before,
    paste(case$label, "isolated Custom Code mutation reached the live source")
  )
}

}))
