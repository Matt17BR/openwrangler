run_frame_contract_case("interactive", local({

table_frame <- data.table::data.table(primary_key = c(2L, 1L), value = c("b", "a"))
data.table::setkey(table_frame, primary_key)
table_before <- data.table::copy(table_frame)
table_capture <- openwrangler_r_frame_contract$capture_frame(table_frame)

sort_rule <- function(id, name, direction = "asc", nulls = "last") {
  list(column = list(id = id, name = name), direction = direction, nulls = nulls)
}

view_query <- function(filters = list(), sorts = list(), logic = NULL) {
  query <- list(filters = filters, sorts = sorts)
  if (!is.null(logic)) query$logic <- logic
  query
}

predicate <- function(operator, value = NULL, second_value = NULL) {
  result <- list(kind = "predicate", operator = operator)
  if (!is.null(value)) result$value <- value
  if (!is.null(second_value)) result$secondValue <- second_value
  result
}

column_filter <- function(id, name, type, predicates = list(), value_filter = NULL, logic = NULL) {
  result <- list(column = list(id = id, name = name), type = type, predicates = predicates)
  if (!is.null(value_filter)) result$valueFilter <- value_filter
  if (!is.null(logic)) result$logic <- logic
  result
}

filter_frame <- data.frame(
  text = c("Alpha", "beta", "Alpha", "CAFÉ", "alpha", NA_character_),
  amount = c(NA_real_, NaN, Inf, -Inf, 5.5, 5.5),
  wide = bit64::as.integer64(c(
    "-9223372036854775807", "0", "9223372036854775806", "10", "-10", "9007199254740993"
  )),
  date = as.Date(c("2026-01-01", "2026-01-02", "2026-01-03", NA, "2026-01-05", "2026-01-06")),
  when = as.POSIXct(
    c("2026-01-01 00:00:00", "2026-01-02 01:00:00", "2026-01-03 02:00:00", NA,
      "2026-01-05 04:00:00", "2026-01-06 05:00:00"),
    tz = "UTC"
  ),
  elapsed = as.difftime(c(1, 2, 3, NA, 5, 6), units = "hours"),
  flag = c(TRUE, FALSE, NA, TRUE, FALSE, TRUE),
  row.names = paste0("label-", seq_len(6L)),
  stringsAsFactors = FALSE
)
filter_before <- unserialize(serialize(filter_frame, NULL, version = 3L))
filter_capture <- openwrangler_r_frame_contract$capture_frame(filter_frame)

text_contains <- view_query(filters = list(column_filter(
  "r:c:0", "text", "string", list(predicate("contains", "ALP"))
)))
text_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  text_contains,
  row_limit = 10L,
  column_limit = 7L
)
assert_identical(text_page$page$totalRows, 3L, "ASCII-folded text filtering returned the wrong row count")
assert_identical(
  vapply(text_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:0", "r:r:2", "r:r:4"),
  "filtered pages lost stable source row identities"
)
assert_identical(
  vapply(text_page$page$rows, `[[`, character(1L), "rowLabel"),
  c("label-1", "label-3", "label-5"),
  "filtered pages lost explicit source row labels"
)
assert_identical(
  vapply(text_page$page$rows, `[[`, integer(1L), "rowNumber"),
  0:2,
  "filtered pages did not use logical row numbers"
)

local({
  runtime <- environment(openwrangler_r_frame_contract$materialize_view_page)
  folded_strings <- 0L
  assign("chartr", function(old, new, x) {
    folded_strings <<- folded_strings + length(x)
    base::chartr(old, new, x)
  }, runtime)
  on.exit(rm("chartr", envir = runtime), add = TRUE)
  values <- rep(c("ALpHa", "beta", "CAF\u00c9", "aLPHa"), length.out = 65541L)
  values[c(2L, 65537L)] <- NA_character_
  names(values) <- c("first", rep("", length(values) - 2L), "last")
  expected <- rep(c("alpha", "beta", "caf\u00c9", "alpha"), length.out = length(values))
  expected[c(2L, 65537L)] <- NA_character_
  names(expected) <- names(values)
  before <- serialize(values, NULL, version = 3L)
  fold <- get("ascii_fold", runtime, inherits = FALSE)
  assert_identical(fold(values), expected, "batched ASCII folding changed repeated values, names or missing positions")
  assert_identical(serialize(values, NULL, version = 3L), before, "ASCII folding changed its input")
  assert_true(folded_strings <= 10L, "ASCII folding repeated conversion for every occurrence of a value")

  frame <- data.frame(text = unname(values))
  source_before <- serialize(frame, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  positions <- seq_along(values)
  expected_rows <- positions[(positions - 1L) %% 4L %in% c(0L, 3L) & !is.na(values)]
  folded_strings <- 0L
  page <- openwrangler_r_frame_contract$materialize_view_page(capture,
    view_query(filters = list(column_filter("r:c:0", "text", "string", list(predicate("contains", "ALP"))))),
    row_offset = length(expected_rows) - 5L, row_limit = 5L)
  assert_identical(page$page$totalRows, length(expected_rows), "repeated-text filtering changed its full population")
  assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", tail(expected_rows, 5L) - 1L),
    "repeated-text filtering lost source row IDs across its batch boundary")
  assert_true(folded_strings <= 9L, "contains repeated case conversion for every present source row")
  assert_identical(serialize(frame, NULL, version = 3L), source_before, "repeated-text filtering changed its source")
})

local({
  runtime <- environment(openwrangler_r_frame_contract$materialize_view_page)
  native_missing_masks <- get("profile_missing_masks", runtime, inherits = FALSE)
  masked_rows <- 0L
  assign("profile_missing_masks", function(column, ...) {
    masked_rows <<- masked_rows + length(column)
    native_missing_masks(column, ...)
  }, runtime)
  on.exit(assign("profile_missing_masks", native_missing_masks, runtime), add = TRUE)
  selected <- list(kind = "values", selectedValues = list("Alpha"), includeNulls = TRUE, includeNaN = FALSE)
  inactive <- list(kind = "values", selectedValues = list(), includeNulls = FALSE, includeNaN = FALSE)
  cases <- list(
    list(predicates = list(predicate("contains", "ALP")), values = NULL, rows = c(0L, 2L, 4L), maxPasses = 1L),
    list(predicates = list(), values = NULL, rows = 0:5, maxPasses = 0L),
    list(predicates = list(), values = inactive, rows = 0:5, maxPasses = 0L),
    list(predicates = list(), values = selected, rows = c(0L, 2L, 5L), maxPasses = 1L),
    list(predicates = list(predicate("contains", "ALP")), values = selected, rows = c(0L, 2L), maxPasses = 2L),
    list(predicates = list(predicate("isNull")), values = NULL, rows = 5L, maxPasses = 1L)
  )
  for (case in cases) {
    masked_rows <- 0L
    page <- openwrangler_r_frame_contract$materialize_view_page(filter_capture,
      view_query(filters = list(column_filter("r:c:0", "text", "string", case$predicates, case$values))),
      row_limit = 10L, column_limit = 1L)
    assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", case$rows),
      "missing-mask ownership changed filtered source row identities")
    assert_identical(masked_rows <= nrow(filter_frame) * case$maxPasses, TRUE,
      "filtering repeated a full-column missing-mask calculation")
  }
})

local({
  latin1 <- rawToChar(as.raw(c(67, 65, 70, 201)))
  Encoding(latin1) <- "latin1"
  values <- c(NA_character_, latin1, "CAF\u00c9", "xCAF\u00c9", "CAF\u00c9x", "", "drop")
  frame <- data.frame(text = values, category = factor(values))
  before <- serialize(frame, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  cases <- list(
    list(column = 1L, operator = "contains", value = "af\u00c9", rows = 2:5),
    list(column = 2L, operator = "startsWith", value = "CAF\u00c9", rows = c(2L, 3L, 5L)),
    list(column = 2L, operator = "endsWith", value = "CAF\u00c9", rows = 2:4)
  )
  for (case in cases) {
    schema <- capture$descriptor$schema[[case$column]]
    query <- view_query(filters = list(column_filter(schema$id, schema$name, "string",
      list(predicate(case$operator, case$value)))))
    page <- openwrangler_r_frame_contract$materialize_view_page(capture, query)
    assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", case$rows - 1L),
      "text filtering changed normalized character or factor matches")
  }
  assert_identical(serialize(frame, NULL, version = 3L), before, "text filtering changed source encodings or levels")

  malformed <- rawToChar(as.raw(255)); Encoding(malformed) <- "UTF-8"
  bytes <- rawToChar(as.raw(255)); Encoding(bytes) <- "bytes"
  for (case in list(list(value = malformed, code = "invalid-text"), list(value = bytes, code = "invalid-text"),
      list(value = strrep("x", 8193L), code = "text-too-large"))) {
    frame <- data.frame(text = c("keep", NA_character_, case$value))
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    query <- view_query(filters = list(column_filter("r:c:0", "text", "string", list(predicate("contains", "keep")))))
    assert_error(openwrangler_r_frame_contract$materialize_view_page(capture, query, row_limit = 1L), case$code)
    decisive_frame <- data.frame(gate = c(TRUE, TRUE), text = frame$text[c(1L, 3L)])
    decisive_before <- serialize(decisive_frame, NULL, version = 3L)
    decisive_capture <- openwrangler_r_frame_contract$capture_live_frame(function() decisive_frame)
    for (logic in c("and", "or")) {
      decisive <- predicate(if (logic == "and") "isNull" else "isNotNull")
      queries <- list(
        view_query(filters = list(column_filter("r:c:1", "text", "string",
          list(decisive, predicate("contains", "keep")), logic = logic))),
        view_query(filters = list(
          column_filter("r:c:0", "gate", "boolean", list(decisive)),
          column_filter("r:c:1", "text", "string", list(predicate("contains", "keep")))
        ), logic = logic)
      )
      for (query in queries) {
        assert_error(openwrangler_r_frame_contract$materialize_view_page(decisive_capture, query, row_limit = 1L), case$code)
      }
    }
    assert_identical(serialize(decisive_frame, NULL, version = 3L), decisive_before,
      "a failed compound filter changed its source")
  }
})


local({
  previous_locale <- Sys.getlocale("LC_CTYPE")
  previous_collation <- Sys.getlocale("LC_COLLATE")
  on.exit(Sys.setlocale("LC_CTYPE", previous_locale), add = TRUE)
  on.exit(Sys.setlocale("LC_COLLATE", previous_collation), add = TRUE)
  assert_identical(Sys.setlocale("LC_CTYPE", "C"), "C", "factor comparisons could not select the C locale")
  assert_identical(Sys.setlocale("LC_COLLATE", "C"), "C", "factor comparisons could not select C collation")
  unmarked <- "CAF\u00c9"; Encoding(unmarked) <- "unknown"
  latin1 <- rawToChar(as.raw(c(67, 65, 70, 201, 120))); Encoding(latin1) <- "latin1"
  unused <- paste0("unused-", unmarked); Encoding(unused) <- "unknown"
  for (ordered in c(FALSE, TRUE)) {
    category <- structure(c(1L, 2L, NA_integer_, 1L, 3L),
      levels = c(unmarked, latin1, "drop", unused), class = if (ordered) c("ordered", "factor") else "factor")
    frame <- data.frame(category = category)
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    cases <- list(
      list(predicates = list(predicate("equals", "CAF\u00c9")), rows = c(1L, 4L)),
      list(predicates = list(predicate("contains", "af\u00c9")), rows = c(1L, 2L, 4L)),
      list(predicates = list(predicate("startsWith", "CAF\u00c9")), rows = c(1L, 2L, 4L)),
      list(predicates = list(predicate("endsWith", "F\u00c9")), rows = c(1L, 4L)),
      list(predicates = list(predicate("gt", "Z")), rows = 5L),
      list(predicates = list(predicate("isNull")), rows = 3L),
      list(predicates = list(), values = list(kind = "values", selectedValues = list("CAF\u00c9"),
        includeNulls = TRUE, includeNaN = FALSE), rows = c(1L, 3L, 4L))
    )
    for (case in cases) {
      page <- openwrangler_r_frame_contract$materialize_view_page(capture, view_query(filters = list(
        column_filter("r:c:0", "category", "string", case$predicates, case$values))))
      assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", case$rows - 1L),
        "factor comparison lost locale-normalized source rows")
    }
    assert_identical(serialize(frame, NULL, version = 3L), before, "factor comparison changed source encodings or codes")
    for (codes in list(integer(), c(NA_integer_, NA_integer_))) {
      frame <- data.frame(category = structure(codes, levels = levels(category), class = class(category)))
      capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
      for (operator in c("contains", "isNull")) {
        query <- view_query(filters = list(column_filter("r:c:0", "category", "string",
          list(if (operator == "contains") predicate(operator, "af\u00c9") else predicate(operator)))))
        page <- openwrangler_r_frame_contract$materialize_view_page(capture, query)
        assert_identical(page$page$totalRows, if (operator == "isNull") length(codes) else 0L,
          "empty or all-missing factor comparison changed null semantics")
      }
    }
    frame <- data.frame(category = category)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    invisible(openwrangler_r_frame_contract$materialize_view_page(capture, row_limit = 0L))
    for (invalid_code in c(0L, -1L, 5L)) {
      frame$category <- structure(c(invalid_code, 2L, NA_integer_, 1L, 3L), levels = levels(category), class = class(category))
      assert_error(openwrangler_r_frame_contract$materialize_view_page(capture, view_query(filters = list(
        column_filter("r:c:0", "category", "string", list(predicate("equals", "CAF\u00c9")))))), "malformed factor")
    }
  }
})

null_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter("r:c:1", "amount", "float", list(predicate("isNull"))))),
  column_limit = 7L
)
nan_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter("r:c:1", "amount", "float", list(predicate("isNaN"))))),
  column_limit = 7L
)
assert_identical(null_page$page$rows[[1L]]$id, "r:r:0", "float NA was not filtered as null")
assert_identical(nan_page$page$rows[[1L]]$id, "r:r:1", "float NaN was not filtered separately from NA")

or_value_filter <- list(
  kind = "values",
  selectedValues = list(5.5),
  includeNulls = FALSE,
  includeNaN = FALSE
)
or_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:1",
    "amount",
    "float",
    predicates = list(predicate("isNaN")),
    value_filter = or_value_filter,
    logic = "or"
  ))),
  column_limit = 7L
)
assert_identical(
  vapply(or_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:1", "r:r:4", "r:r:5"),
  "OR logic within one R column filter changed"
)

outer_or_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(
    filters = list(
      column_filter("r:c:0", "text", "string", list(predicate("equals", "beta"))),
      column_filter("r:c:6", "flag", "boolean", list(predicate("equals", TRUE))),
      column_filter("r:c:1", "amount", "float", value_filter = list(
        kind = "values", selectedValues = list(), includeNulls = FALSE, includeNaN = FALSE
      ))
    ),
    logic = "or"
  ),
  column_limit = 7L
)
assert_identical(
  vapply(outer_or_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:0", "r:r:1", "r:r:3", "r:r:5"),
  "OR logic across R column filters changed"
)

wide_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:2", "wide", "integer", list(predicate("gt", "9007199254740992"))
  ))),
  column_limit = 7L
)
assert_identical(
  vapply(wide_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:2", "r:r:5"),
  "integer64 filtering lost precision"
)

local({
  runtime <- environment(openwrangler_r_frame_contract$materialize_view_page)
  native_keys <- get("profile_value_keys", runtime, inherits = FALSE)
  formatted_rows <- 0L
  assign("profile_value_keys", function(column, semantics, indices, ...) {
    if (semantics$kind %in% c("integer", "date")) formatted_rows <<- formatted_rows + length(indices)
    native_keys(column, semantics, indices, ...)
  }, runtime)
  on.exit(assign("profile_value_keys", native_keys, runtime), add = TRUE)
  cases <- list(
    list(operator = "equals", rows = 5L),
    list(operator = "notEquals", rows = c(1:4, 6:7)),
    list(operator = "gt", rows = 6:7),
    list(operator = "gte", rows = 5:7),
    list(operator = "lt", rows = 1:4),
    list(operator = "lte", rows = 1:5),
    list(operator = "between", rows = 3:5),
    list(operator = "isNull", rows = 8L),
    list(operator = "isNotNull", rows = 1:7)
  )
  for (type in c("integer", "date")) {
    values <- if (type == "integer") c(-.Machine$integer.max, -10L, -1L, 0L, 2L, 10L, .Machine$integer.max, NA_integer_) else {
      as.Date(c(-366, -10, -1, 0, 2, 10, 366, NA_real_), origin = "1970-01-01")
    }
    frame <- data.frame(value = values)
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    for (case in cases) {
      bound <- if (case$operator %in% c("isNull", "isNotNull")) predicate(case$operator) else if (case$operator == "between") {
        predicate("between", if (type == "integer") "-1" else "1969-12-31",
          if (type == "integer") "2" else "1970-01-03")
      } else predicate(case$operator, if (type == "integer") "2" else "1970-01-03")
      formatted_rows <- 0L
      page <- openwrangler_r_frame_contract$materialize_view_page(capture,
        view_query(filters = list(column_filter("r:c:0", "value", type, list(bound)))), row_limit = 2L)
      assert_identical(page$page$totalRows, length(case$rows), "integer or Date filtering changed numeric membership")
      assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", head(case$rows, 2L) - 1L),
        "integer or Date filtering changed stable source row identities")
      assert_true(formatted_rows <= 2L, "integer or Date filtering formatted source keys beyond the bounded page")
    }
    assert_identical(serialize(frame, NULL, version = 3L), before, "numeric predicates changed their source")
  }
})

datetime_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:4", "when", "datetime", list(predicate("gte", "2026-01-03T02:00:00Z"))
  ))),
  column_limit = 7L
)
assert_identical(
  vapply(datetime_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:2", "r:r:4", "r:r:5"),
  "POSIXct filtering changed absolute timestamps"
)
datetime_offset_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:4", "when", "datetime", list(predicate("equals", "2026-01-03T04:00+02:00"))
  ))),
  column_limit = 7L
)
assert_identical(
  datetime_offset_page$page$rows[[1L]]$id,
  "r:r:2",
  "POSIXct filtering did not normalize an offset datetime without seconds"
)

duration_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:5", "elapsed", "duration", list(predicate("between", "7200", "18000"))
  ))),
  column_limit = 7L
)
assert_identical(
  vapply(duration_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:1", "r:r:2", "r:r:4"),
  "difftime filtering did not interpret public values as seconds"
)

literal_contract <- jsonlite::fromJSON("fixtures/view-literal-contract.json", simplifyVector = FALSE)
literal_frame <- data.frame(
  date = as.Date("2024-01-01"),
  datetime = as.POSIXct("2024-01-01 00:00:00", tz = "UTC"),
  duration = as.difftime(0, units = "secs"),
  number = 0
)
literal_capture <- openwrangler_r_frame_contract$capture_frame(literal_frame)
literal_columns <- list(
  date = list(id = "r:c:0", name = "date"),
  datetime = list(id = "r:c:1", name = "datetime"),
  duration = list(id = "r:c:2", name = "duration"),
  float = list(id = "r:c:3", name = "number")
)
materialize_literal <- function(case) {
  column <- literal_columns[[case$type]]
  openwrangler_r_frame_contract$materialize_view_page(
    literal_capture,
    view_query(filters = list(column_filter(
      column$id,
      column$name,
      case$type,
      list(predicate("gte", case$value))
    ))),
    row_limit = 1L,
    column_limit = 4L
  )
}
for (case in literal_contract$accepted) {
  if (case$type %in% names(literal_columns)) {
    materialize_literal(case)
  }
}
for (case in literal_contract$rejected) {
  if (case$type %in% names(literal_columns)) {
    assert_error(materialize_literal(case), "invalid-view-value")
  }
}

for (case in list(
  list(values = c(-1/Inf, 0, 1), type = "float", display = "0.0", raw = 0),
  list(values = structure(c(-1/Inf, 0, 1, NA_real_), class = "Date"),
    type = "date", display = "1970-01-01", raw = "1970-01-01")
)) {
  signed_zero_source <- data.frame(value = case$values)
  signed_zero_before <- serialize(signed_zero_source, NULL, version = 3L)
  assert_identical(1/as.double(signed_zero_source$value)[1:2], c(-Inf, Inf), "signed-zero fixture lost its source bits")
  signed_zero_capture <- openwrangler_r_frame_contract$capture_frame(signed_zero_source)
  for (search in list(NULL, case$display)) {
    signed_zero_values <- openwrangler_r_frame_contract$materialize_column_values(
      signed_zero_capture,
      list(id = "r:c:0", name = "value"),
      search = search,
      limit = 10L
    )
    zero_value_index <- match(case$display, vapply(signed_zero_values$values, `[[`, character(1L), "value"))
    assert_true(!is.na(zero_value_index), "column values omitted the grouped zero value")
    zero_value <- signed_zero_values$values[[zero_value_index]]
    assert_identical(zero_value$count, 2L, "column values did not group signed zero")
    assert_identical(zero_value$selectionValue$cell$raw, case$raw, "the grouped zero token retained a negative sign")
    signed_zero_page <- openwrangler_r_frame_contract$materialize_view_page(
      signed_zero_capture,
      view_query(filters = list(column_filter(
        "r:c:0",
        "value",
        case$type,
        value_filter = list(
          kind = "values",
          selectedValues = list(zero_value$selectionValue),
          includeNulls = FALSE,
          includeNaN = FALSE
        )
      ))),
      column_limit = 1L
    )
    assert_identical(
      vapply(signed_zero_page$page$rows, `[[`, character(1L), "id"),
      c("r:r:0", "r:r:1"),
      "the grouped zero token did not select both signed zeros"
    )
  }
  assert_identical(serialize(signed_zero_source, NULL, version = 3L), signed_zero_before,
    "signed-zero value selection changed source bits")
  assert_identical(serialize(signed_zero_capture$snapshot, NULL, version = 3L), signed_zero_before,
    "signed-zero value selection changed captured bits")
}

local({
  # Every engine displays doubles as Python's float repr, temporal values as ISO text with padded years and
  # durations as Python's timedelta text.
  values <- c(0.1, 0.1 + 0.2, 1/3, 100, -0, 1e16, 1e-5, 1e-4, 123456789.125, 2^53 + 2, 5e-324,
    1.7976931348623157e308, 1e15, 1234567890123456.7, 2.2250738585072014e-308, 60000000000000008, 1e23,
    -0x1.a48900157abb9p+19)
  expected <- c("0.1", "0.30000000000000004", "0.3333333333333333", "100.0", "-0.0", "1e+16", "1e-05", "0.0001",
    "123456789.125", "9007199254740994.0", "5e-324", "1.7976931348623157e+308", "1000000000000000.0",
    "1234567890123456.8", "2.2250738585072014e-308", "6.000000000000001e+16", "1e+23", "-861256.002622")
  frame <- data.frame(
    value = values,
    day = as.Date("0999-12-31") + seq_along(values) - 2L,
    at = structure(-30610310400 + seq_along(values), class = c("POSIXct", "POSIXt"), tzone = "UTC"),
    elapsed = as.difftime(c(90, 1e-6, 1.5, -0, -5, rep(1, length(values) - 5L)), units = "secs")
  )
  page <- openwrangler_r_frame_contract$materialize_page(
    openwrangler_r_frame_contract$capture_frame(frame), row_limit = length(values)
  )
  displays <- function(column) vapply(page$page$rows, function(row) row$values[[column]]$display, character(1L))
  assert_identical(displays(1L), expected, "double displays differ from Python's float repr")
  assert_identical(displays(2L)[1:3], c("0999-12-30", "0999-12-31", "1000-01-01"), "dates before 1000 lost padded years")
  assert_identical(displays(3L)[1:2], c("0999-12-31T00:00:01+00:00", "0999-12-31T00:00:02+00:00"),
    "datetimes before 1000 lost padded years or their offset")
  assert_identical(displays(4L)[1:5], c("0:01:30", "0:00:00.000001", "0:00:01.500000", "0:00:00", "-1 day, 23:59:55"),
    "durations differ from Python's timedelta text")
  longest <- openwrangler_r_frame_contract$materialize_page(openwrangler_r_frame_contract$capture_frame(
    data.frame(elapsed = as.difftime(c(2^53 - 1, 1 - 2^53), units = "secs"))
  ))
  assert_identical(vapply(longest$page$rows, function(row) row$values[[1L]]$display, character(1L)),
    c("104249991374 days, 7:36:31", "-104249991375 days, 16:23:29"), "the longest exact durations lost their clock")
  summary <- openwrangler_r_frame_contract$materialize_summaries(
    openwrangler_r_frame_contract$capture_frame(data.frame(value = c(-0, 0, 1))),
    list(list(id = "r:c:0", name = "value"))
  )[[1L]]
  assert_identical(summary$topValues[[1L]]$value, "0.0", "top values labeled signed zeros by their first sign")
})

numeric_value_capture <- openwrangler_r_frame_contract$capture_frame(data.frame(score = c(1200, 8, 7)))
numeric_values <- openwrangler_r_frame_contract$materialize_column_values(
  numeric_value_capture,
  list(id = "r:c:0", name = "score"),
  search = "1200",
  limit = 10L
)
assert_identical(length(numeric_values$values), 1L, "numeric column-value search returned the wrong result count")
numeric_selection <- numeric_values$values[[1L]]$selectionValue
assert_identical(
  numeric_selection$cell$raw,
  1200,
  "finite numeric selections did not use a JSON-compatible numeric raw value"
)
numeric_selection_page <- openwrangler_r_frame_contract$materialize_view_page(
  numeric_value_capture,
  view_query(filters = list(column_filter(
    "r:c:0",
    "score",
    "float",
    value_filter = list(
      kind = "values",
      selectedValues = list(numeric_selection),
      includeNulls = FALSE,
      includeNaN = FALSE
    )
  ))),
  column_limit = 1L
)
assert_identical(
  vapply(numeric_selection_page$page$rows, `[[`, character(1L), "id"),
  "r:r:0",
  "finite numeric selections did not round-trip through a view filter"
)

precise_query_frames <- list(
  float = data.frame(value = c(
    1, 1 + .Machine$double.eps, 1.2345678901234567, 2^53, 2^53 + 2, 2^100,
    0x1.1ccf385ebc89cp+1023, 0x1.1ccf385ebc89dp+1023, 0x1.1ccf385ebc8a0p+1023,
    -0x0.0000000000001p-1022,
    .Machine$double.xmin, .Machine$double.xmax, 0, -0, NA_real_, NaN, Inf, -Inf
  )),
  datetime = data.frame(value = as.POSIXct(c(2^30, 2^30 + 2^-20, NA_real_), origin = "1970-01-01", tz = "UTC")),
  duration = data.frame(value = as.difftime(c(1, 1 + .Machine$double.eps, NA_real_), units = "secs"))
)
for (type in names(precise_query_frames)) {
  source <- precise_query_frames[[type]]
  before <- source
  captured <- openwrangler_r_frame_contract$capture_frame(source)
  values <- openwrangler_r_frame_contract$materialize_column_values(
    captured, list(id = "r:c:0", name = "value"), limit = 100L
  )$values
  token_values <- vapply(values, function(entry) {
    cell <- entry$selectionValue$cell
    if (identical(cell$kind, "infinity")) cell$sign * Inf else as.double(cell$raw)
  }, double(1L))
  assert_identical(
    sort(token_values), sort(unique(as.double(source$value[!is.na(source$value)]))),
    "numeric picker tokens lost or changed a distinct source value"
  )
  for (entry in values) {
    token <- entry$selectionValue
    selected <- if (identical(token$cell$kind, "infinity")) token$cell$sign * Inf else as.double(token$cell$raw)
    expected <- paste0("r:r:", which(!is.na(source$value) & as.double(source$value) == selected) - 1L)
    page <- openwrangler_r_frame_contract$materialize_view_page(captured, view_query(filters = list(column_filter(
      "r:c:0", "value", type,
      value_filter = list(kind = "values", selectedValues = list(token), includeNulls = FALSE, includeNaN = FALSE)
    ))))
    assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), expected, "an own numeric token changed its value")
    if (identical(type, "float") && is.finite(selected)) {
      for (operand in list(selected, sprintf("%.17g", selected))) {
        page <- openwrangler_r_frame_contract$materialize_view_page(captured, view_query(filters = list(column_filter(
          "r:c:0", "value", type, predicates = list(predicate("equals", operand))
        ))))
        assert_identical(vapply(page$page$rows, `[[`, character(1L), "id"), expected, "a native or text numeric predicate lost precision")
      }
    }
  }
  assert_identical(source, before, "precise numeric queries changed their source")
}

# Distinct native doubles must remain ordered without reparsing their decimal keys.
adjacent_values <- c(0x1.0c6f7a0b5ed8ep-20, 0, 1, 0x1.0c6f7a0b5ed8dp-20, NA_real_, NA_real_)
for (adjacent_case in list(
  list(type = "float", values = c(0x1.1ccf385ebc89dp+1023, 0.5, 0x1.1ccf385ebc8a0p+1023,
    0x1.1ccf385ebc89cp+1023, NA_real_, NaN)),
  list(type = "datetime", values = structure(adjacent_values, class = c("POSIXct", "POSIXt"), tzone = "Europe/Berlin"),
    manual = "1970-01-01T01:00:00.000001"),
  list(type = "duration", values = structure(adjacent_values, class = "difftime", units = "hours"), manual = "0.0036")
)) {
  adjacent_source <- data.frame(value = adjacent_case$values)
  adjacent_before <- serialize(adjacent_source, NULL, version = 3L)
  adjacent_capture <- openwrangler_r_frame_contract$capture_frame(adjacent_source)
  adjacent_page <- openwrangler_r_frame_contract$materialize_page(adjacent_capture)
  adjacent_operands <- if (identical(adjacent_case$type, "float")) as.list(adjacent_source$value) else lapply(
    adjacent_page$page$rows, function(row) list(kind = "typedSelection", version = 1L, columnType = adjacent_case$type, cell = row$values[[1L]]))
  for (comparison in list(
    list(operator = "lt", value = adjacent_operands[[1L]], expected = c(2L, 4L)),
    list(operator = "gt", value = adjacent_operands[[4L]], expected = c(1L, 3L)),
    list(operator = "between", value = adjacent_operands[[4L]], second = adjacent_operands[[1L]], expected = c(1L, 4L))
  )) {
    adjacent_page <- openwrangler_r_frame_contract$materialize_view_page(adjacent_capture, view_query(filters = list(column_filter(
      "r:c:0", "value", adjacent_case$type, list(predicate(comparison$operator, comparison$value, comparison$second))
    ))))
    assert_identical(vapply(adjacent_page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", comparison$expected - 1L),
      "a native floating comparison collapsed adjacent source values")
  }
  if (!is.null(adjacent_case$manual)) {
    adjacent_manual <- openwrangler_r_frame_contract$materialize_view_page(adjacent_capture, view_query(filters = list(column_filter(
      "r:c:0", "value", adjacent_case$type, list(predicate("equals", adjacent_case$manual))
    ))))
    assert_identical(vapply(adjacent_manual$page$rows, `[[`, character(1L), "id"), "r:r:3",
      "manual temporal input changed its timezone or seconds-to-native-unit meaning")
  }
  assert_identical(serialize(adjacent_source, NULL, version = 3L), adjacent_before, "adjacent predicates changed their source")
}

parse_number <- get("parse_finite_number", contract_environment, inherits = FALSE)
for (invalid_number in list(TRUE, 1 + 0i, numeric(), c(1, 2), NA_real_, NaN, Inf, -Inf)) {
  assert_error(parse_number(invalid_number, "number"), "invalid-view-value")
}
assert_identical(parse_number(structure(1.25, class = "AsIs"), "number"), 1.25, "classed numeric handling changed")
assert_identical(parse_number("Infinity", "number", allow_infinity = TRUE), Inf, "explicit Infinity was rejected")
assert_error(parse_number("Infinity", "number"), "invalid-view-value")
integer_float_token <- list(
  kind = "typedSelection", version = 1L, columnType = "float",
  cell = list(kind = "integer", raw = "9007199254740993", display = "9007199254740993", isNull = FALSE, isNaN = FALSE)
)
assert_error(openwrangler_r_frame_contract$materialize_view_page(
  openwrangler_r_frame_contract$capture_frame(precise_query_frames$float),
  view_query(filters = list(column_filter("r:c:0", "value", "float", value_filter = list(
    kind = "values", selectedValues = list(integer_float_token), includeNulls = FALSE, includeNaN = FALSE
  ))))
), "invalid-view-value")

amount_values <- openwrangler_r_frame_contract$materialize_column_values(
  filter_capture,
  list(id = "r:c:1", name = "amount"),
  limit = 10L
)
assert_identical(
  vapply(amount_values$values, `[[`, character(1L), "value"),
  c("5.5", "-Inf", "Inf"),
  "column values were not deterministically ordered by count and display"
)
assert_identical(
  vapply(amount_values$values, `[[`, integer(1L), "count"),
  c(2L, 1L, 1L),
  "column-value counts changed"
)
limited_amount_values <- openwrangler_r_frame_contract$materialize_column_values(
  filter_capture,
  list(id = "r:c:1", name = "amount"),
  limit = 2L
)
assert_identical(limited_amount_values$hasMore, TRUE, "bounded column values did not report truncation")
positive_infinity <- amount_values$values[[3L]]$selectionValue
infinity_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  view_query(filters = list(column_filter(
    "r:c:1",
    "amount",
    "float",
    value_filter = list(
      kind = "values",
      selectedValues = list(positive_infinity),
      includeNulls = FALSE,
      includeNaN = FALSE
    )
  ))),
  column_limit = 7L
)
assert_identical(infinity_page$page$rows[[1L]]$id, "r:r:2", "typed Infinity selection did not round-trip")

assert_typed_selection_round_trip <- function(column_id, column_name, column_type, display, expected_row_id) {
  values <- openwrangler_r_frame_contract$materialize_column_values(
    filter_capture,
    list(id = column_id, name = column_name),
    limit = 10L
  )
  match_index <- match(display, vapply(values$values, `[[`, character(1L), "value"))
  assert_true(!is.na(match_index), sprintf("column values did not contain %s", display))
  page <- openwrangler_r_frame_contract$materialize_view_page(
    filter_capture,
    view_query(filters = list(column_filter(
      column_id,
      column_name,
      column_type,
      value_filter = list(
        kind = "values",
        selectedValues = list(values$values[[match_index]]$selectionValue),
        includeNulls = FALSE,
        includeNaN = FALSE
      )
    ))),
    column_limit = 7L
  )
  assert_identical(
    vapply(page$page$rows, `[[`, character(1L), "id"),
    expected_row_id,
    sprintf("typed %s selection did not round-trip", column_type)
  )
}

assert_typed_selection_round_trip("r:c:2", "wide", "integer", "9223372036854775806", "r:r:2")
assert_typed_selection_round_trip("r:c:3", "date", "date", "2026-01-03", "r:r:2")
assert_typed_selection_round_trip(
  "r:c:4",
  "when",
  "datetime",
  "2026-01-03T02:00:00+00:00",
  "r:r:2"
)
assert_typed_selection_round_trip("r:c:5", "elapsed", "duration", "3:00:00", "r:r:2")

searched_values <- openwrangler_r_frame_contract$materialize_column_values(
  filter_capture,
  list(id = "r:c:0", name = "text"),
  search = "ALP",
  limit = 2L
)
assert_identical(
  vapply(searched_values$values, `[[`, character(1L), "value"),
  c("Alpha", "alpha"),
  "column-value search did not use portable ASCII folding"
)
assert_identical(searched_values$hasMore, FALSE, "column-value search reported a false truncation")

combined_view <- view_query(
  filters = list(
    column_filter("r:c:0", "text", "string", list(predicate("contains", "alp"))),
    column_filter("r:c:6", "flag", "boolean", list(predicate("equals", TRUE)))
  ),
  sorts = list(sort_rule("r:c:2", "wide", "desc", "last"))
)
combined_page <- openwrangler_r_frame_contract$materialize_view_page(
  filter_capture,
  combined_view,
  row_limit = 10L,
  column_limit = 7L
)
assert_identical(
  vapply(combined_page$page$rows, `[[`, character(1L), "id"),
  "r:r:0",
  "compound filtering or post-filter sorting changed the visible rows"
)
filtered_summary <- openwrangler_r_frame_contract$materialize_summaries(
  filter_capture,
  list(profile_reference(filter_capture, 1L)),
  text_contains
)[[1L]]
assert_identical(filtered_summary$totalCount, 3L, "column profiles ignored the current filter")
filtered_stats_result <- openwrangler_r_frame_contract$materialize_dataset_stats(filter_capture, text_contains)
assert_identical(filtered_stats_result$totalRows, 3, "filtered dataset statistics lost their view row count")
filtered_stats <- filtered_stats_result$stats
assert_identical(filtered_stats$missingCells, 2, "dataset statistics ignored filtered rows")
assert_identical(filtered_stats$missingRows, 2L, "filtered missing-row counts changed")
assert_identical(filter_frame, filter_before, "native R viewing filters mutated the source dataframe")

local({
  contract <- openwrangler_r_frame_contract
  state <- contract$begin_dataset_stats(filter_capture, text_contains)
  assert_identical(contract$advance_dataset_stats(state, 1L), NULL, "filtered stats did not yield")
  invisible(contract$materialize_view_page(filter_capture, view_query(), row_limit = 2L, column_limit = 2L))
  repeat {
    result <- contract$advance_dataset_stats(state, 1L)
    if (!is.null(result)) break
  }
  assert_identical(result, filtered_stats_result, "a later page replaced pending dataset filter membership")
})

table_filter_page <- openwrangler_r_frame_contract$materialize_view_page(
  table_capture,
  view_query(filters = list(column_filter(
    "r:c:0", "primary_key", "integer", list(predicate("gt", 1L))
  ))),
  column_limit = 2L
)
assert_identical(table_filter_page$page$rows[[1L]]$id, "r:r:1", "data.table filtering lost its source row ID")
assert_true(identical(table_frame, table_before), "view filtering mutated the source data.table")

sort_frame <- data.frame(
  group = c("b", "a", "a", "b", NA, "a", "a"),
  score = c(2, 1, 1, 1, 9, NA, NaN),
  marker = seq_len(7L),
  stringsAsFactors = FALSE
)
sort_capture <- openwrangler_r_frame_contract$capture_frame(sort_frame)
sort_page <- openwrangler_r_frame_contract$materialize_view_page(
  sort_capture,
  view_query = view_query(sorts = list(
      sort_rule("r:c:0", "group", "asc", "last"),
      sort_rule("r:c:1", "score", "desc", "first")
    )),
  row_limit = 7L,
  column_limit = 3L
)
assert_identical(
  vapply(sort_page$page$rows, `[[`, integer(1L), "rowNumber"),
  0:6,
  "sorted row numbers did not describe the logical view order"
)
assert_identical(
  vapply(sort_page$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(5L, 6L, 1L, 2L, 0L, 3L, 4L)),
  "sorted pages did not preserve source row identities"
)
assert_identical(sort_frame$marker, seq_len(7L), "view sorting mutated the source frame")

duplicate_sort_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c("z", "a"),
  check.names = FALSE
)
duplicate_sort_capture <- openwrangler_r_frame_contract$capture_frame(duplicate_sort_frame)
duplicate_sort_page <- openwrangler_r_frame_contract$materialize_view_page(
  duplicate_sort_capture,
  view_query(sorts = list(sort_rule("r:c:1", "duplicate"))),
  row_limit = 2L,
  column_limit = 2L
)
assert_identical(
  vapply(duplicate_sort_page$page$rows, `[[`, integer(1L), "rowNumber"),
  0:1,
  "duplicate-name sorting did not retain logical row numbers"
)
assert_identical(
  vapply(duplicate_sort_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:1", "r:r:0"),
  "a duplicate column name was not resolved by positional ID"
)

committed_row_frame <- data.frame(
  duplicate = c("b", "a", "a", "b", NA, "a", "a"),
  duplicate = c(2, 1, 1, 1, 9, NA, NaN),
  `non syntactic` = seq_len(7L),
  check.names = FALSE,
  stringsAsFactors = FALSE
)
committed_row_before <- unserialize(serialize(committed_row_frame, NULL, version = 3L))
committed_row_capture <- openwrangler_r_frame_contract$capture_frame(committed_row_frame)
committed_sort <- openwrangler_r_frame_contract$transform_rows(
  committed_row_capture,
  view_query(sorts = list(
    sort_rule("r:c:0", "duplicate", "asc", "last"),
    sort_rule("r:c:1", "duplicate", "desc", "first")
  ))
)
assert_identical(
  committed_sort$sourcePositions,
  c(6L, 7L, 2L, 3L, 1L, 4L, 5L),
  "committed multi-sort changed priority, missing placement, or stable ties"
)
assert_identical(
  committed_sort$frame[[3L]],
  c(6L, 7L, 2L, 3L, 1L, 4L, 5L),
  "committed multi-sort returned the wrong rows"
)
assert_identical(
  names(committed_sort$frame),
  c("duplicate", "duplicate", "non syntactic"),
  "committed sorting repaired duplicate or non-syntactic names"
)
committed_sort_capture <- openwrangler_r_frame_contract$capture_frame(
  committed_sort$frame,
  nullability_source = committed_row_capture,
  source_row_positions = committed_sort$sourcePositions
)
committed_sort_page <- openwrangler_r_frame_contract$materialize_page(
  committed_sort_capture,
  row_limit = 7L,
  column_limit = 3L
)
assert_identical(
  vapply(committed_sort_page$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(5L, 6L, 1L, 2L, 0L, 3L, 4L)),
  "committed sorting regenerated row identities from output positions"
)
assert_identical(
  committed_sort_capture$descriptor$shape$rows,
  7L,
  "committed sorting changed the source row-identity domain"
)
assert_identical(committed_row_frame, committed_row_before, "committed sorting mutated its source dataframe")

committed_filter_model <- view_query(filters = list(column_filter(
  "r:c:0",
  "duplicate",
  "string",
  value_filter = list(
    kind = "values",
    selectedValues = list("a"),
    includeNulls = FALSE,
    includeNaN = FALSE
  )
)))
committed_filter <- openwrangler_r_frame_contract$transform_rows(
  committed_row_capture,
  committed_filter_model
)
assert_identical(
  committed_filter$sourcePositions,
  c(2L, 3L, 6L, 7L),
  "committed filtering changed non-float includeNaN=FALSE semantics"
)
committed_filter_capture <- openwrangler_r_frame_contract$capture_frame(
  committed_filter$frame,
  nullability_source = committed_row_capture,
  source_row_positions = committed_filter$sourcePositions
)
committed_filter_page <- openwrangler_r_frame_contract$materialize_page(
  committed_filter_capture,
  row_limit = 4L,
  column_limit = 3L
)
assert_identical(
  vapply(committed_filter_page$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(1L, 2L, 5L, 6L)),
  "committed filtering regenerated surviving row identities"
)

empty_named_frame <- data.frame(value = 1:2, row.names = c("named-a", "named-b"))
empty_named_capture <- openwrangler_r_frame_contract$capture_frame(empty_named_frame)
empty_named_filter <- openwrangler_r_frame_contract$transform_rows(
  empty_named_capture,
  view_query(filters = list(column_filter(
    "r:c:0", "value", "integer", list(predicate("gt", 99L))
  )))
)
assert_identical(empty_named_filter$sourcePositions, integer(), "the empty R filter retained source rows")
empty_named_derived <- openwrangler_r_frame_contract$capture_frame(
  empty_named_filter$frame,
  nullability_source = empty_named_capture,
  source_row_positions = empty_named_filter$sourcePositions
)
assert_identical(
  empty_named_derived$descriptor$frameSemantics$rowNames,
  "explicit",
  "an empty derived frame lost the source explicit-row-name contract"
)
empty_named_page <- openwrangler_r_frame_contract$materialize_page(
  empty_named_derived,
  row_limit = 2L,
  column_limit = 1L
)
assert_identical(empty_named_page$page$totalRows, 0L, "the empty derived frame reported source rows")
assert_identical(empty_named_page$page$rows, I(list()), "the empty derived frame returned row payloads")
nonempty_automatic_rows <- data.frame(value = 1:2)
nonempty_mismatched_capture <- openwrangler_r_frame_contract$capture_frame(
  nonempty_automatic_rows,
  nullability_source = empty_named_capture,
  source_row_positions = 1:2
)
assert_identical(
  nonempty_mismatched_capture$descriptor$frameSemantics$rowNames,
  "positional",
  "derived row-name preservation was incorrectly extended to a non-empty frame"
)

committed_null <- openwrangler_r_frame_contract$transform_rows(
  committed_row_capture,
  view_query(filters = list(column_filter(
    "r:c:1", "duplicate", "float", list(predicate("isNull"))
  )))
)
committed_nan <- openwrangler_r_frame_contract$transform_rows(
  committed_row_capture,
  view_query(filters = list(column_filter(
    "r:c:1", "duplicate", "float", list(predicate("isNaN"))
  )))
)
assert_identical(committed_null$sourcePositions, 6L, "committed filtering did not keep float NA separate")
assert_identical(committed_nan$sourcePositions, 7L, "committed filtering did not keep float NaN separate")

committed_tibble <- tibble::as_tibble(committed_row_frame, .name_repair = "minimal")
committed_tibble_before <- unserialize(serialize(committed_tibble, NULL, version = 3L))
committed_tibble_filter <- openwrangler_r_frame_contract$transform_rows(
  openwrangler_r_frame_contract$capture_frame(committed_tibble),
  committed_filter_model
)
assert_identical(
  class(committed_tibble_filter$frame),
  c("tbl_df", "tbl", "data.frame"),
  "committed filtering changed the tibble class"
)
assert_identical(committed_tibble, committed_tibble_before, "committed filtering mutated its source tibble")

committed_table <- data.table::data.table(
  primary_key = c(1L, 1L, 2L, 2L),
  secondary_key = c(1L, 2L, 1L, 2L),
  score = c(2, NA, 3, 1)
)
data.table::setkey(committed_table, primary_key, secondary_key)
committed_table_before <- data.table::copy(committed_table)
committed_table_capture <- openwrangler_r_frame_contract$capture_frame(committed_table)
committed_table_filter <- openwrangler_r_frame_contract$transform_rows(
  committed_table_capture,
  view_query(filters = list(column_filter(
    "r:c:0", "primary_key", "integer", list(predicate("equals", 1L))
  )))
)
assert_identical(
  data.table::key(committed_table_filter$frame),
  c("primary_key", "secondary_key"),
  "committed filtering discarded a still-valid data.table key"
)
committed_table_sort <- openwrangler_r_frame_contract$transform_rows(
  committed_table_capture,
  view_query(sorts = list(sort_rule("r:c:2", "score", "desc", "last")))
)
assert_identical(data.table::key(committed_table_sort$frame), NULL, "committed sorting retained a stale data.table key")
assert_identical(
  committed_table_sort$sourcePositions,
  c(3L, 1L, 4L, 2L),
  "committed data.table sorting changed row order or missing placement"
)
assert_true(identical(committed_table, committed_table_before), "committed row operations mutated the source data.table")

for (library in c("base", "dplyr", "data.table", "collapse")) {
  openwrangler_r_frame_contract$require_r_library(library)
  nested_duplicates <- data.frame(id = 1:2, cells = I(list(c(1L, 2L), c(1L, 2L))))
  assert_error(openwrangler_r_frame_contract$drop_duplicate_rows_at(nested_duplicates, 2L, "cells", library = library),
    "Duplicate comparison requires scalar columns")
  assert_error(openwrangler_r_frame_contract$mark_duplicate_rows_at(nested_duplicates, 2L, "cells", "duplicate", library),
    "Duplicate comparison requires scalar columns")
}

# Physical columns with repeated labels remain separate comparison keys.
duplicate_label_frame <- data.table::data.table(rep(1L, 3L), factor(c("same", "same", "different")))
data.table::setnames(duplicate_label_frame, c("same label", "same label"))
duplicate_label_before <- serialize(duplicate_label_frame, NULL, version = 3L)
for (library in c("base", "dplyr", "data.table", "collapse")) for (duplicate_label_mode in c("first", "last", "none")) {
  duplicate_label_result <- openwrangler_r_frame_contract$drop_duplicate_rows_at(duplicate_label_frame, 1:2, c("same label", "same label"), duplicate_label_mode, library)
  duplicate_label_expected <- switch(duplicate_label_mode, first = c(1L, 3L), last = c(2L, 3L), none = 3L)
  assert_identical(duplicate_label_result$sourcePositions, duplicate_label_expected, "Duplicate labels hid a selected physical column")
  assert_identical(names(duplicate_label_result$frame), names(duplicate_label_frame), "Comparison labels escaped into the result")
  assert_identical(duplicate_label_result$frame[[2L]], duplicate_label_frame[[2L]][duplicate_label_expected], "Duplicate comparison changed factor values or metadata")
}
assert_identical(serialize(duplicate_label_frame, NULL, version = 3L), duplicate_label_before, "Duplicate-label comparison changed its source")

# A full signed range must not collapse to one data.table comparison group.
wide_extrema_text <- c("-9223372036854775807", "9223372036854775807")
wide_extrema_frame <- data.table::data.table(value = bit64::as.integer64(wide_extrema_text))
wide_extrema_before <- serialize(wide_extrema_frame, NULL, version = 3L)
for (library in c("base", "dplyr", "data.table", "collapse")) for (wide_extrema_mode in c("first", "last", "none")) {
  wide_extrema_result <- openwrangler_r_frame_contract$drop_duplicate_rows_at(wide_extrema_frame, 1L, "value", wide_extrema_mode, library)
  assert_identical(wide_extrema_result$sourcePositions, 1:2, "Distinct integer64 extrema became duplicates")
  assert_identical(as.character(wide_extrema_result$frame$value), wide_extrema_text, "Duplicate comparison changed retained extrema")
  assert_identical(class(wide_extrema_result$frame$value), "integer64", "Duplicate comparison changed native integer64 storage")
}
assert_identical(serialize(wide_extrema_frame, NULL, version = 3L), wide_extrema_before, "Extrema comparison changed its source")

# Comparison-only integer64 keys retain the ordinary NA/NaN distinction.
wide_missing_frame <- data.frame(
  key = bit64::as.integer64(rep("9223372036854775807", 5L)),
  key = c(NA_real_, NaN, NA_real_, NaN, 1),
  check.names = FALSE,
  row.names = letters[1:5]
)
wide_missing_before <- serialize(wide_missing_frame, NULL, version = 3L)
wide_missing_expected <- list(first = c(1L, 2L, 5L), last = c(3L, 4L, 5L), none = 5L)
for (library in c("base", "dplyr", "data.table", "collapse")) for (wide_missing_mode in names(wide_missing_expected)) {
  wide_missing_result <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
    wide_missing_frame, 1:2, c("key", "key"), wide_missing_mode, library
  )
  assert_identical(wide_missing_result$sourcePositions, wide_missing_expected[[wide_missing_mode]], "Integer64 duplicate keys collapsed NA and NaN")
  assert_identical(row.names(wide_missing_result$frame), letters[wide_missing_expected[[wide_missing_mode]]], "Integer64 comparison changed row labels")
}
assert_identical(serialize(wide_missing_frame, NULL, version = 3L), wide_missing_before, "Integer64 duplicate comparison mutated source values")
for (wide_missing_count in c(0L, 3L)) {
  wide_all_missing <- data.frame(key = bit64::as.integer64(rep(NA_character_, wide_missing_count)))
  for (wide_missing_mode in c("first", "last", "none")) {
    wide_missing_result <- openwrangler_r_frame_contract$drop_duplicate_rows_at(wide_all_missing, 1L, "key", wide_missing_mode)
    wide_expected <- if (wide_missing_count == 0L || identical(wide_missing_mode, "none")) integer() else if (identical(wide_missing_mode, "first")) 1L else wide_missing_count
    assert_identical(wide_missing_result$sourcePositions, wide_expected, "Empty or all-missing integer64 duplicates changed")
    assert_identical(class(wide_missing_result$frame[[1L]]), "integer64", "Empty duplicate output lost integer64 storage")
  }
}

# Sorting remains exact even when the selected data.table duplicate policy uses
# numeric rounding. Restore the caller's setting before the next operation.
local({
  previous_rounding <- data.table::getNumericRounding()
  on.exit(data.table::setNumericRounding(previous_rounding), add = TRUE)
  data.table::setNumericRounding(2L)
  source <- data.frame(value = c(1 + .Machine$double.eps, 1), row = 1:2)
  source_bytes <- serialize(source, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_frame(source)
  for (library in c("dplyr", "data.table", "collapse")) {
    openwrangler_r_frame_contract$require_r_library(library)
    sorted <- openwrangler_r_frame_contract$transform_rows(capture,
      view_query(sorts = list(sort_rule("r:c:0", "value", "asc", "last"))), library)
    assert_identical(sorted$sourcePositions, c(2L, 1L), "selected sorting rounded neighboring doubles")
    assert_identical(data.table::getNumericRounding(), 2L, "selected sorting changed global numeric rounding")
    distinct <- openwrangler_r_frame_contract$drop_duplicate_rows_at(source, 1L, "value", "first", library)
    assert_identical(distinct$sourcePositions, if (library == "data.table") 1L else 1:2,
      "selected duplicate comparison did not retain its library policy")
  }
  assert_identical(serialize(source, NULL, version = 3L), source_bytes, "selected sorting or duplicate comparison changed source values")
})

# data.table retains its own comparison policy for ordinary companion columns.
invisible(local({
  previous_rounding <- data.table::getNumericRounding()
  on.exit(data.table::setNumericRounding(previous_rounding), add = TRUE)
  for (rounding in c(0L, 2L)) {
    data.table::setNumericRounding(rounding)
    rounded_keys <- data.table::data.table(
      wide = bit64::as.integer64(rep("9223372036854775807", 2L)),
      amount = c(1, 1 + 1e-15)
    )
    rounded_before <- serialize(rounded_keys, NULL, version = 3L)
    rounded_result <- openwrangler_r_frame_contract$drop_duplicate_rows_at(rounded_keys, 1:2, c("wide", "amount"), "none")
    assert_identical(rounded_result$sourcePositions, if (rounding == 0L) 1:2 else integer(), "Integer64 comparison replaced data.table numeric-rounding semantics")
    assert_identical(data.table::getNumericRounding(), rounding, "Duplicate comparison changed global numeric rounding")
    assert_identical(serialize(rounded_keys, NULL, version = 3L), rounded_before, "Rounded comparison changed its source")
  }
}))

row_reduction_frame <- data.frame(
  duplicate = c("a", "a", "b", "b", "c", NA, NA, "z"),
  duplicate = c(1, 1, NA, NA, 3, NA, NaN, Inf),
  `non syntactic` = seq_len(8L),
  row.names = paste0("source-", seq_len(8L)),
  check.names = FALSE,
  stringsAsFactors = FALSE
)
row_reduction_before <- unserialize(serialize(row_reduction_frame, NULL, version = 3L))
row_reduction_positions <- c(1L, 2L)
row_reduction_names <- c("duplicate", "duplicate")
drop_missing_any <- openwrangler_r_frame_contract$drop_missing_rows_at(
  row_reduction_frame,
  row_reduction_positions,
  row_reduction_names,
  "any"
)
assert_identical(
  drop_missing_any$sourcePositions,
  c(1L, 2L, 5L, 8L),
  "Drop Missing Rows any mode did not treat both NA and NaN as missing"
)
assert_identical(
  row.names(drop_missing_any$frame),
  paste0("source-", c(1L, 2L, 5L, 8L)),
  "Drop Missing Rows changed explicit row names"
)
assert_identical(
  names(drop_missing_any$frame),
  c("duplicate", "duplicate", "non syntactic"),
  "Drop Missing Rows repaired duplicate or non-syntactic names"
)
drop_missing_all <- openwrangler_r_frame_contract$drop_missing_rows_at(
  row_reduction_frame,
  row_reduction_positions,
  row_reduction_names,
  "all"
)
assert_identical(
  drop_missing_all$sourcePositions,
  c(1L, 2L, 3L, 4L, 5L, 8L),
  "Drop Missing Rows all mode did not require every selected value to be missing"
)

drop_duplicate_first <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  row_reduction_frame,
  row_reduction_positions,
  row_reduction_names,
  "first"
)
drop_duplicate_last <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  row_reduction_frame,
  row_reduction_positions,
  row_reduction_names,
  "last"
)
drop_duplicate_none <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  row_reduction_frame,
  row_reduction_positions,
  row_reduction_names,
  "none"
)
assert_identical(
  drop_duplicate_first$sourcePositions,
  c(1L, 3L, 5L, 6L, 7L, 8L),
  "Drop Duplicates first mode changed native NA/NaN equality or source order"
)
assert_identical(
  drop_duplicate_last$sourcePositions,
  c(2L, 4L, 5L, 6L, 7L, 8L),
  "Drop Duplicates last mode changed native NA/NaN equality or source order"
)
assert_identical(
  drop_duplicate_none$sourcePositions,
  c(5L, 6L, 7L, 8L),
  "Drop Duplicates none mode retained a repeated row"
)
assert_identical(row_reduction_frame, row_reduction_before, "R row reduction mutated its source dataframe")

drop_duplicate_capture <- openwrangler_r_frame_contract$capture_frame(
  drop_duplicate_first$frame,
  nullability_source = openwrangler_r_frame_contract$capture_frame(row_reduction_frame),
  source_row_positions = drop_duplicate_first$sourcePositions
)
drop_duplicate_page <- openwrangler_r_frame_contract$materialize_page(
  drop_duplicate_capture,
  row_limit = 8L,
  column_limit = 3L
)
assert_identical(
  vapply(drop_duplicate_page$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", drop_duplicate_first$sourcePositions - 1L),
  "Drop Duplicates regenerated stable source-row identities"
)

row_reduction_tibble <- tibble::as_tibble(row_reduction_frame, .name_repair = "minimal")
row_reduction_tibble_before <- unserialize(serialize(row_reduction_tibble, NULL, version = 3L))
tibble_missing <- openwrangler_r_frame_contract$drop_missing_rows_at(
  row_reduction_tibble,
  row_reduction_positions,
  row_reduction_names,
  "any"
)
tibble_duplicates <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  row_reduction_tibble,
  row_reduction_positions,
  row_reduction_names,
  "none"
)
assert_identical(class(tibble_missing$frame), c("tbl_df", "tbl", "data.frame"), "Drop Missing Rows changed tibble class")
assert_identical(class(tibble_duplicates$frame), c("tbl_df", "tbl", "data.frame"), "Drop Duplicates changed tibble class")
assert_identical(row_reduction_tibble, row_reduction_tibble_before, "R row reduction mutated its source tibble")

row_reduction_table <- data.table::data.table(
  primary_key = c(1L, 1L, 2L, 2L, 3L),
  payload = c("a", "a", NA, NA, "z")
)
data.table::setkey(row_reduction_table, primary_key)
row_reduction_table_before <- data.table::copy(row_reduction_table)
table_missing <- openwrangler_r_frame_contract$drop_missing_rows_at(
  row_reduction_table,
  2L,
  "payload",
  "any"
)
table_duplicates <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  row_reduction_table,
  c(1L, 2L),
  c("primary_key", "payload"),
  "first"
)
assert_identical(data.table::key(table_missing$frame), "primary_key", "Drop Missing Rows discarded a compatible data.table key")
assert_identical(data.table::key(table_duplicates$frame), "primary_key", "Drop Duplicates discarded a compatible data.table key")
assert_identical(table_duplicates$sourcePositions, c(1L, 3L, 5L), "Drop Duplicates changed keyed data.table order")
assert_true(identical(row_reduction_table, row_reduction_table_before), "R row reduction mutated its source data.table")

zero_column_rows <- structure(list(), row.names = c(NA_integer_, -3L), class = "data.frame")
names(zero_column_rows) <- character()
zero_column_missing <- openwrangler_r_frame_contract$drop_missing_rows_at(
  zero_column_rows,
  integer(),
  character(),
  "any"
)
zero_column_duplicates <- openwrangler_r_frame_contract$drop_duplicate_rows_at(
  zero_column_rows,
  integer(),
  character(),
  "first"
)
assert_identical(zero_column_missing$sourcePositions, 1:3, "Drop Missing Rows changed a zero-column frame")
assert_identical(zero_column_duplicates$sourcePositions, 1:3, "Drop Duplicates changed a zero-column frame")

empty_named_reduction <- data.frame(value = c(NA_real_, NaN), row.names = c("missing", "nan"))
empty_named_reduction_capture <- openwrangler_r_frame_contract$capture_frame(empty_named_reduction)
empty_named_reduction_result <- openwrangler_r_frame_contract$drop_missing_rows_at(
  empty_named_reduction,
  1L,
  "value",
  "any"
)
empty_named_reduction_derived <- openwrangler_r_frame_contract$capture_frame(
  empty_named_reduction_result$frame,
  nullability_source = empty_named_reduction_capture,
  source_row_positions = empty_named_reduction_result$sourcePositions
)
assert_identical(
  empty_named_reduction_derived$descriptor$frameSemantics$rowNames,
  "explicit",
  "an empty row-reduction result lost explicit row-name semantics"
)
assert_error(
  openwrangler_r_frame_contract$drop_missing_rows_at(row_reduction_frame, 2L, "wrong", "any"),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$drop_duplicate_rows_at(row_reduction_frame, 2L, "duplicate", "invalid"),
  "invalid-view-query"
)

sort_window <- openwrangler_r_frame_contract$materialize_view_page(
  sort_capture,
  view_query = view_query(sorts = list(sort_rule("r:c:0", "group"))),
  row_offset = 1L,
  row_limit = 3L,
  column_offset = 2L,
  column_limit = 1L
)
assert_identical(sort_window$page$offset, 1, "sorted page offset changed")
assert_identical(sort_window$page$columnIds, I("r:c:2"), "sorted page projection changed")
assert_identical(
  vapply(sort_window$page$rows, `[[`, integer(1L), "rowNumber"),
  1:3,
  "sorted pagination did not number the logical page window"
)
assert_identical(
  vapply(sort_window$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(2L, 5L, 6L)),
  "sorted pagination did not slice the logical order"
)

large_row_count <- 250000L
large_source <- new.env(parent = emptyenv())
large_source$frame <- data.frame(
  order_key = rev(seq_len(large_row_count)),
  payload = seq_len(large_row_count),
  bucket = seq_len(large_row_count) %% 17L
)
large_capture <- openwrangler_r_frame_contract$capture_live_frame(function() large_source$frame)
large_open_metrics <- openwrangler_r_frame_contract$capture_metrics(large_capture)
assert_true(is.null(large_capture$snapshot), "a live capture retained an isolated dataframe snapshot")
assert_identical(
  large_capture$rowOriginKind,
  "sequential",
  "a live capture did not use implicit positional row identities"
)
assert_identical(
  large_capture$rowOrigins,
  numeric(),
  "a live capture allocated one row-origin value per source row"
)
assert_identical(large_capture$rowOriginOffset, 0L, "a live capture shifted its source row identities")
assert_true(
  !any(c("guard", "validated", "rowOriginsValidated") %in% ls(envir = large_capture, all.names = TRUE)),
  "a live capture exposed a transferable validation capability"
)
assert_identical(large_open_metrics$nullableScans, 0, "live capture scanned columns for missing values")
assert_true(
  all(vapply(large_capture$descriptor$schema, `[[`, logical(1L), "nullable")),
  "live capture metadata was not conservatively nullable"
)

clone_capture <- function(capture, replacements = list(), additions = list()) {
  result <- new.env(parent = emptyenv())
  for (field in ls(envir = capture, all.names = TRUE)) {
    assign(field, get(field, envir = capture, inherits = FALSE), envir = result)
  }
  for (field in names(replacements)) assign(field, replacements[[field]], envir = result)
  for (field in names(additions)) assign(field, additions[[field]], envir = result)
  class(result) <- "openwrangler_r_frame_capture"
  lockEnvironment(result, bindings = TRUE)
  result
}

forged_extra_capability_capture <- clone_capture(
  large_capture,
  additions = list(guard = new.env(parent = emptyenv()))
)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    forged_extra_capability_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

active_mode_called <- FALSE
active_mode_capture <- new.env(parent = emptyenv())
for (field in setdiff(ls(envir = large_capture, all.names = TRUE), "mode")) {
  assign(field, get(field, envir = large_capture, inherits = FALSE), envir = active_mode_capture)
}
makeActiveBinding("mode", function(value) {
  active_mode_called <<- TRUE
  "live"
}, active_mode_capture)
class(active_mode_capture) <- "openwrangler_r_frame_capture"
lockEnvironment(active_mode_capture, bindings = TRUE)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    active_mode_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)
assert_true(!active_mode_called, "capture validation evaluated an attacker-controlled active binding")

active_source_reader_called <- FALSE
active_source_reader_capture <- new.env(parent = emptyenv())
for (field in setdiff(ls(envir = large_capture, all.names = TRUE), "sourceReader")) {
  assign(field, get(field, envir = large_capture, inherits = FALSE), envir = active_source_reader_capture)
}
makeActiveBinding("sourceReader", function(value) {
  active_source_reader_called <<- TRUE
  function() large_source$frame
}, active_source_reader_capture)
class(active_source_reader_capture) <- "openwrangler_r_frame_capture"
lockEnvironment(active_source_reader_capture, bindings = TRUE)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    active_source_reader_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)
assert_true(
  !active_source_reader_called,
  "capture validation evaluated an attacker-controlled source-reader binding"
)

replace_capture_binding <- function(capture, field, value) {
  unlockBinding(field, capture)
  assign(field, value, envir = capture)
  lockBinding(field, capture)
  invisible(NULL)
}

origin_attack_frame <- data.frame(value = 1:3)
origin_attack_reads <- 0L
origin_attack_capture <- NULL
origin_attack_reader <- function() {
  origin_attack_reads <<- origin_attack_reads + 1L
  if (origin_attack_reads == 2L) {
    replace_capture_binding(origin_attack_capture, "rowOriginKind", "mapped")
    replace_capture_binding(origin_attack_capture, "rowOrigins", c(1L, 1L, 3L))
  }
  origin_attack_frame
}
origin_attack_capture <- openwrangler_r_frame_contract$capture_live_frame(origin_attack_reader)
invisible(openwrangler_r_frame_contract$materialize_page(origin_attack_capture, row_limit = 1L, column_limit = 1L))
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    origin_attack_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

descriptor_attack_initial_frame <- data.frame(value = 1:3)
descriptor_attack_replacement_frame <- data.frame(value = 1:2)
descriptor_attack_replacement_capture <- openwrangler_r_frame_contract$capture_live_frame(
  function() descriptor_attack_replacement_frame
)
descriptor_attack_reads <- 0L
descriptor_attack_capture <- NULL
descriptor_attack_reader <- function() {
  descriptor_attack_reads <<- descriptor_attack_reads + 1L
  if (descriptor_attack_reads == 2L) {
    replace_capture_binding(
      descriptor_attack_capture,
      "descriptor",
      descriptor_attack_replacement_capture$descriptor
    )
    replace_capture_binding(descriptor_attack_capture, "rowIdentityDomain", 2L)
    return(descriptor_attack_replacement_frame)
  }
  descriptor_attack_initial_frame
}
descriptor_attack_capture <- openwrangler_r_frame_contract$capture_live_frame(descriptor_attack_reader)
invisible(openwrangler_r_frame_contract$materialize_page(descriptor_attack_capture, row_limit = 1L, column_limit = 1L))
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    descriptor_attack_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

reader_attack_frame <- data.frame(value = 1:3)
reader_attack_reads <- 0L
reader_attack_capture <- NULL
reader_attack_reader <- function() {
  reader_attack_reads <<- reader_attack_reads + 1L
  if (reader_attack_reads == 2L) {
    replace_capture_binding(reader_attack_capture, "sourceReader", function() reader_attack_frame)
  }
  reader_attack_frame
}
reader_attack_capture <- openwrangler_r_frame_contract$capture_live_frame(reader_attack_reader)
invisible(openwrangler_r_frame_contract$materialize_page(reader_attack_capture, row_limit = 1L, column_limit = 1L))
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    reader_attack_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

for (sort_cache_attack_kind in c("rowPositions", "columns")) {
  sort_cache_attack_frame <- data.frame(value = bit64::as.integer64(c(
    "9223372036854775807", "9223372036854775806", "0"
  )))
  sort_cache_attack_reads <- 0L
  sort_cache_attack_capture <- NULL
  sort_cache_attack_reader <- function() {
    sort_cache_attack_reads <<- sort_cache_attack_reads + 1L
    if (sort_cache_attack_reads == 2L) {
      sort_cache <- sort_cache_attack_capture$sortCache
      if (identical(sort_cache_attack_kind, "rowPositions")) {
        sort_cache$rowPositions <- c(2L, 2L, 1L)
      } else {
        sort_cache_attack_frame$value <<- bit64::as.integer64(c(
          "9223372036854775806", "9223372036854775807", "0"
        ))
        sort_cache$columns <- list(sort_cache_attack_frame$value[])
      }
    }
    sort_cache_attack_frame
  }
  sort_cache_attack_capture <- openwrangler_r_frame_contract$capture_live_frame(sort_cache_attack_reader)
  sort_cache_attack_view <- view_query(sorts = list(sort_rule("r:c:0", "value", "asc", "last")))
  invisible(openwrangler_r_frame_contract$materialize_view_page(
    sort_cache_attack_capture,
    sort_cache_attack_view,
    row_limit = 3L,
    column_limit = 1L
  ))
  assert_error(
    openwrangler_r_frame_contract$materialize_view_page(
      sort_cache_attack_capture,
      sort_cache_attack_view,
      row_limit = 3L,
      column_limit = 1L
    ),
    "invalid-capture"
  )
}

live_state_attack_frame <- data.frame(value = 1:3)
live_state_attack_replacement <- data.frame(value = c(99L, 99L, 99L))
live_state_attack_reads <- 0L
live_state_attack_capture <- NULL
live_state_attack_reader <- function() {
  live_state_attack_reads <<- live_state_attack_reads + 1L
  if (live_state_attack_reads == 2L) {
    live_state <- live_state_attack_capture$liveState
    live_state$hasInitialFrame <- TRUE
    live_state$initialFrame <- live_state_attack_replacement
  }
  live_state_attack_frame
}
live_state_attack_capture <- openwrangler_r_frame_contract$capture_live_frame(live_state_attack_reader)
invisible(openwrangler_r_frame_contract$materialize_page(
  live_state_attack_capture,
  row_limit = 3L,
  column_limit = 1L
))
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    live_state_attack_capture,
    row_limit = 3L,
    column_limit = 1L
  ),
  "invalid-capture"
)

unlocked_large_capture <- openwrangler_r_frame_contract$capture_live_frame(function() large_source$frame)
unlockBinding("rowOrigins", unlocked_large_capture)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    unlocked_large_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

mapped_identity_source <- data.frame(value = c(40L, 20L, 30L, 10L), label = letters[1:4])
mapped_identity_source_capture <- openwrangler_r_frame_contract$capture_frame(mapped_identity_source)
mapped_identity_result <- openwrangler_r_frame_contract$transform_rows(
  mapped_identity_source_capture,
  view_query(sorts = list(sort_rule("r:c:0", "value", "asc", "last")))
)
mapped_identity_capture <- openwrangler_r_frame_contract$capture_frame(
  mapped_identity_result$frame,
  nullability_source = mapped_identity_source_capture,
  source_row_positions = mapped_identity_result$sourcePositions
)
assert_identical(mapped_identity_capture$rowOriginKind, "mapped", "a reordered capture lost its row mapping")
# Base R selects rows exactly as `[.data.frame` does, including row names and the order of attributes.
for (row_names in list(c(NA_integer_, -4L), c("w", "x", "y", "z"))) {
  selected_source <- structure(
    list(value = c(40L, 20L, 30L, 10L), label = letters[1:4], items = list(1:2, NULL, 3L, integer())),
    class = "data.frame",
    row.names = row_names
  )
  selected_capture <- openwrangler_r_frame_contract$capture_frame(selected_source)
  selected_result <- openwrangler_r_frame_contract$transform_rows(
    selected_capture,
    view_query(sorts = list(sort_rule("r:c:0", "value", "asc", "last")))
  )
  assert_true(
    identical(selected_result$frame, selected_capture$snapshot[c(4L, 2L, 3L, 1L), , drop = FALSE],
      attrib.as.set = FALSE),
    "base R row selection differed from `[.data.frame`"
  )
}
assert_identical(
  mapped_identity_capture$rowOrigins,
  c(4L, 2L, 3L, 1L),
  "a reordered capture changed its stable row identities"
)
mapped_identity_page <- openwrangler_r_frame_contract$materialize_page(
  mapped_identity_capture,
  row_limit = 4L,
  column_limit = 2L
)
assert_identical(
  vapply(mapped_identity_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:3", "r:r:1", "r:r:2", "r:r:0"),
  "a reordered capture published the wrong stable row identities"
)

forged_row_origins <- list(
  c(4L, 2L, 2L, 1L), c(4, 2, 2, 1), c(4L, 2L, NA, 1L), c(4, 2, NaN, 1), c(4, 2, 2.5, 1), c(4, 2, Inf, 1),
  c(4L, 2L, 0L, 1L), c(4L, 2L, 5L, 1L)
)
for (forged_origins in forged_row_origins) {
  assert_error(
    openwrangler_r_frame_contract$materialize_page(
      clone_capture(mapped_identity_capture, replacements = list(rowOrigins = forged_origins)),
      row_limit = 1L,
      column_limit = 1L
    ),
    "invalid-capture"
  )
}
assert_identical(
  openwrangler_r_frame_contract$materialize_page(
    clone_capture(mapped_identity_capture, replacements = list(rowOrigins = c(4, 2, 3, 1))),
    row_limit = 4L,
    column_limit = 2L
  ),
  mapped_identity_page,
  "whole-number double row identities changed a mapped page"
)

inconsistent_sequential_capture <- clone_capture(
  mapped_identity_capture,
  replacements = list(
    rowOriginKind = large_capture$rowOriginKind,
    rowOriginOffset = large_capture$rowOriginOffset
  )
)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    inconsistent_sequential_capture,
    row_limit = 1L,
    column_limit = 1L
  ),
  "invalid-capture"
)

row_origin_equivalence_frame <- data.frame(
  number = c(NA_real_, NaN, -Inf, -0, 0, 1.5, Inf),
  day = as.Date(c("2024-01-01", NA, "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-06", "2024-01-07")),
  instant = as.POSIXct(
    c("2024-01-01 00:00:00", NA, "2024-01-03 02:00:00", "2024-01-04 03:00:00", "2024-01-05 04:00:00", "2024-01-06 05:00:00", "2024-01-07 06:00:00"),
    tz = "UTC"
  ),
  category = factor(c("b", "a", NA, "b", "", "a", "b"), levels = c("", "a", "b")),
  wide = bit64::as.integer64(c("9007199254740993", "2", NA, "-2", "0", "5", "9007199254740994")),
  check.names = FALSE
)
row_origin_sequential_capture <- openwrangler_r_frame_contract$capture_frame(row_origin_equivalence_frame)
row_origin_materialized_capture <- clone_capture(
  row_origin_sequential_capture,
  replacements = list(
    rowOriginKind = "mapped",
    rowOriginOffset = 0,
    rowOrigins = seq_len(nrow(row_origin_equivalence_frame))
  )
)
assert_identical(
  openwrangler_r_frame_contract$encode_page(
    row_origin_sequential_capture,
    row_limit = 7L,
    column_limit = 5L
  ),
  openwrangler_r_frame_contract$encode_page(
    row_origin_materialized_capture,
    row_limit = 7L,
    column_limit = 5L
  ),
  "implicit row identities changed numeric or temporal page bytes"
)
row_origin_equivalence_references <- lapply(
  seq_along(row_origin_equivalence_frame),
  function(position) list(
    id = sprintf("r:c:%d", position - 1L),
    name = names(row_origin_equivalence_frame)[[position]]
  )
)
assert_identical(
  openwrangler_r_frame_contract$materialize_summaries(
    row_origin_sequential_capture,
    row_origin_equivalence_references,
    view_query()
  ),
  openwrangler_r_frame_contract$materialize_summaries(
    row_origin_materialized_capture,
    row_origin_equivalence_references,
    view_query()
  ),
  "implicit row identities changed numeric or temporal profile structure"
)
assert_identical(
  openwrangler_r_frame_contract$materialize_dataset_stats(
    row_origin_sequential_capture,
    view_query()
  ),
  openwrangler_r_frame_contract$materialize_dataset_stats(
    row_origin_materialized_capture,
    view_query()
  ),
  "implicit row identities changed dataset statistics"
)
assert_identical(
  openwrangler_r_frame_contract$materialize_column_values(
    row_origin_sequential_capture,
    list(id = "r:c:0", name = "number"),
    view_query(),
    NULL,
    10L
  ),
  openwrangler_r_frame_contract$materialize_column_values(
    row_origin_materialized_capture,
    list(id = "r:c:0", name = "number"),
    view_query(),
    NULL,
    10L
  ),
  "implicit row identities changed numeric value counts"
)

large_direct_page <- openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  row_offset = large_row_count - 5L,
  row_limit = 5L,
  column_offset = 1L,
  column_limit = 2L
)
assert_identical(
  vapply(large_direct_page$page$rows, `[[`, integer(1L), "rowNumber"),
  (large_row_count - 5L):(large_row_count - 1L),
  "a large unsorted page did not slice the requested source rows directly"
)
large_direct_metrics <- openwrangler_r_frame_contract$capture_metrics(large_capture)
assert_identical(large_direct_metrics$directPageSlices, 1, "the unsorted page did not use the direct path")
assert_identical(large_direct_metrics$directRowPositions, 5, "the unsorted page built more than its five rows")
assert_identical(large_direct_metrics$sortOrderBuilds, 0, "the unsorted page built a full row order")
assert_identical(large_direct_metrics$cachedSortRows, 0L, "the unsorted page retained a full row order")

large_sort_ascending <- view_query(sorts = list(sort_rule("r:c:0", "order_key", "asc", "last")))
invisible(openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  large_sort_ascending,
  row_limit = 4L,
  column_offset = 0L,
  column_limit = 1L
))
invisible(openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  large_sort_ascending,
  row_limit = 4L,
  column_offset = 1L,
  column_limit = 1L
))
large_cached_metrics <- openwrangler_r_frame_contract$capture_metrics(large_capture)
assert_identical(large_cached_metrics$sortOrderBuilds, 1, "repeated column blocks rebuilt the same sort order")
assert_identical(
  large_cached_metrics$sortOrderRows,
  as.double(large_row_count),
  "the sorted path did not account for exactly one full order"
)
assert_identical(
  large_cached_metrics$cachedSortRows,
  large_row_count,
  "the sorted session did not retain exactly one complete order"
)
assert_identical(large_cached_metrics$cachedSortColumns, 1L, "the live sort cache retained the wrong columns")
assert_identical(large_cached_metrics$sortColumnSnapshots, 1, "the cacheable sort copied its key more than once")
assert_true(
  large_cached_metrics$cachedSortBytes <= openwrangler_r_frame_contract$limits$sortCacheBytes,
  "the live sort cache exceeded its byte limit"
)

cache_key_count <- openwrangler_r_frame_contract$limits$cachedSortColumns + 1L
bounded_cache_source <- new.env(parent = emptyenv())
bounded_cache_source$frame <- as.data.frame(setNames(
  lapply(seq_len(cache_key_count), function(index) rev(seq_len(32L)) + index),
  sprintf("key_%d", seq_len(cache_key_count))
))
bounded_cache_capture <- openwrangler_r_frame_contract$capture_live_frame(function() bounded_cache_source$frame)
bounded_cache_rules <- lapply(seq_len(cache_key_count), function(index) {
  sort_rule(sprintf("r:c:%d", index - 1L), sprintf("key_%d", index), "asc", "last")
})
invisible(openwrangler_r_frame_contract$materialize_view_page(
  bounded_cache_capture,
  view_query(sorts = bounded_cache_rules),
  row_limit = 1L,
  column_limit = 1L
))
bounded_cache_first <- openwrangler_r_frame_contract$capture_metrics(bounded_cache_capture)
assert_identical(bounded_cache_first$cachedSortRows, 0L, "too many sort keys were retained in the cache")
assert_identical(bounded_cache_first$cachedSortColumns, 0L, "an over-limit sort retained key columns")
assert_identical(bounded_cache_first$cachedSortBytes, 0, "an over-limit sort retained cache bytes")
assert_identical(
  bounded_cache_first$sortColumnSnapshots,
  0,
  "an over-limit sort copied key columns before rejecting the cache"
)
invisible(openwrangler_r_frame_contract$materialize_view_page(
  bounded_cache_capture,
  view_query(sorts = bounded_cache_rules),
  row_limit = 1L,
  column_limit = 1L
))
assert_identical(
  openwrangler_r_frame_contract$capture_metrics(bounded_cache_capture)$sortOrderBuilds,
  2,
  "an uncached sort reused a stale order"
)

invisible(openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  view_query(sorts = list(sort_rule("r:c:0", "order_key", "desc", "last"))),
  row_limit = 1L,
  column_limit = 1L
))
invisible(openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  large_sort_ascending,
  row_limit = 1L,
  column_limit = 1L
))
large_replaced_metrics <- openwrangler_r_frame_contract$capture_metrics(large_capture)
assert_identical(large_replaced_metrics$sortOrderBuilds, 3, "a changed sort model did not replace the cached order")
assert_identical(large_replaced_metrics$nullableScans, 0, "live pages scanned columns for missing values")
assert_identical(
  large_replaced_metrics$cachedSortRows,
  large_row_count,
  "changing sort priority retained more than the current order"
)

# Viewing sorts one combined radix order; it must match each library's own ordering in the committed sort step.
ordering_rows <- 210L
ordering_frame <- data.frame(
  id = seq_len(ordering_rows),
  group = factor(rep_len(c("b", "a", NA, "c"), ordering_rows), levels = c("c", "a", "b")),
  small = bit64::as.integer64(rep_len(c(3, -2, NA, 7, 0), ordering_rows)),
  medium = bit64::as.integer64(rep_len(c(3e9, -3e9, NA, 2^52), ordering_rows)),
  wide = bit64::as.integer64(rep_len(c("9007199254740993", "9007199254740992", "-9223372036854775807", NA, "-1",
    "9223372036854775807"), ordering_rows)),
  real = rep_len(c(1.5, NaN, -Inf, NA, 1.5, Inf, 0), ordering_rows),
  text = rep_len(c("b", NA, "B", "a", "", "\u00e9"), ordering_rows),
  flag = rep_len(c(TRUE, NA, FALSE), ordering_rows),
  civil = clock::naive_time_parse(rep_len(c("2026-03-29T02:30:00.000000000", NA, "1677-09-21T00:12:43.145224192",
    "2026-03-29T02:30:00.000000001", "2262-04-11T23:47:16.854775807", "2026-03-29T02:30:01.000000000",
    "1970-01-01T00:00:00.000000000", "1969-12-31T23:59:59.999999999"), ordering_rows), precision = "nanosecond")
)
ordering_capture <- openwrangler_r_frame_contract$capture_frame(ordering_frame)
ordering_rule <- function(name, direction, nulls) {
  sort_rule(sprintf("r:c:%d", match(name, names(ordering_frame)) - 1L), name, direction, nulls)
}
for (rules in list(
  list(ordering_rule("group", "asc", "first"), ordering_rule("wide", "desc", "last")),
  list(ordering_rule("medium", "desc", "first"), ordering_rule("real", "asc", "last"), ordering_rule("text", "desc", "first")),
  list(ordering_rule("small", "asc", "last"), ordering_rule("civil", "desc", "first"), ordering_rule("flag", "asc", "last")),
  list(ordering_rule("wide", "asc", "first")),
  list(ordering_rule("civil", "asc", "last"), ordering_rule("medium", "asc", "last")),
  list(ordering_rule("text", "asc", "last"), ordering_rule("real", "desc", "first"))
)) {
  ordering_query <- view_query(sorts = rules)
  viewed <- openwrangler_r_frame_contract$materialize_view_page(ordering_capture, ordering_query, row_limit = ordering_rows)
  for (library in c("dplyr", "data.table", "collapse")) {
    committed <- openwrangler_r_frame_contract$transform_rows(ordering_capture, ordering_query, library)$frame$id
    assert_identical(
      vapply(viewed$page$rows, `[[`, character(1L), "id"),
      sprintf("r:r:%d", committed - 1L),
      sprintf("viewing order differs from the %s sort step for %s", library,
        paste(vapply(rules, function(rule) rule$column$name, ""), collapse = ", "))
    )
  }
}

# A sorted capture keeps its source schema, and a clock column that differs from the source's selected rows is still
# validated.
ordering_sort <- view_query(sorts = list(ordering_rule("civil", "desc", "first")))
for (library in c("base", "dplyr", "data.table", "collapse")) {
  sorted <- openwrangler_r_frame_contract$transform_rows(ordering_capture, ordering_sort, library)
  capture_sorted <- function(frame) {
    openwrangler_r_frame_contract$capture_frame(frame, nullability_source = ordering_capture,
      source_positions = seq_along(ordering_frame), source_row_positions = sorted$sourcePositions)
  }
  assert_identical(
    capture_sorted(sorted$frame)$descriptor$schema,
    ordering_capture$descriptor$schema,
    sprintf("a %s sort changed the captured schema", library)
  )
  forged_civil <- unclass(sorted$frame$civil)
  forged_civil$upper[[ordering_rows]] <- NA_real_
  forged_sorted <- sorted$frame
  forged_sorted$civil <- structure(forged_civil, class = class(sorted$frame$civil))
  assert_error(capture_sorted(forged_sorted), "invalid clock timestamp storage")
}

names(large_source$frame)[1L] <- "renamed_order_key"
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(large_capture, row_limit = 1L, column_limit = 1L),
  "source-changed"
)
names(large_source$frame)[1L] <- "order_key"
invisible(openwrangler_r_frame_contract$materialize_view_page(
  large_capture,
  row_limit = 1L,
  column_limit = 1L
))
large_source$frame <- large_source$frame[, c("order_key", "payload"), drop = FALSE]
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(large_capture, row_limit = 1L, column_limit = 1L),
  "source-changed"
)

mutable_source <- new.env(parent = emptyenv())
mutable_source$frame <- data.frame(order_key = c(3L, 1L, 2L), payload = letters[1:3])
mutable_capture <- openwrangler_r_frame_contract$capture_live_frame(function() mutable_source$frame)
mutable_rule <- view_query(sorts = list(sort_rule("r:c:0", "order_key", "asc", "last")))
mutable_first <- openwrangler_r_frame_contract$materialize_view_page(
  mutable_capture,
  mutable_rule,
  row_limit = 3L,
  column_limit = 1L
)
assert_identical(
  vapply(mutable_first$page$rows, function(row) row$values[[1L]]$display, character(1L)),
  c("1", "2", "3"),
  "the initial live sort order was incorrect"
)
mutable_source$frame$order_key <- c(0L, 10L, 5L)
mutable_second <- openwrangler_r_frame_contract$materialize_view_page(
  mutable_capture,
  mutable_rule,
  row_limit = 3L,
  column_limit = 1L
)
assert_identical(
  vapply(mutable_second$page$rows, function(row) row$values[[1L]]$display, character(1L)),
  c("0", "5", "10"),
  "a same-schema source mutation reused a stale sort order"
)
assert_identical(
  openwrangler_r_frame_contract$capture_metrics(mutable_capture)$sortOrderBuilds,
  2,
  "a changed live sort column did not rebuild its cached order"
)
invisible(openwrangler_r_frame_contract$materialize_view_page(
  mutable_capture,
  row_limit = 1L,
  column_limit = 1L
))
assert_identical(
  openwrangler_r_frame_contract$capture_metrics(mutable_capture)$cachedSortRows,
  0L,
  "clearing the live sort retained its row-order cache"
)

mutable_table_source <- new.env(parent = emptyenv())
mutable_table_source$frame <- data.table::data.table(
  order_key = bit64::as.integer64(c("9223372036854775807", "9223372036854775806", "0", NA_character_)),
  payload = letters[1:4]
)
mutable_table_capture <- openwrangler_r_frame_contract$capture_live_frame(function() mutable_table_source$frame)
assert_mutable_table_sort <- function(expected_ids, expected_builds, context) {
  source_before <- serialize(mutable_table_source$frame, NULL, version = 3L)
  page <- openwrangler_r_frame_contract$materialize_view_page(
    mutable_table_capture,
    mutable_rule,
    row_limit = 4L,
    column_limit = 1L
  )
  assert_identical(
    vapply(page$page$rows, function(row) row$id, character(1L)),
    expected_ids,
    paste(context, "returned stale source row IDs")
  )
  assert_identical(
    openwrangler_r_frame_contract$capture_metrics(mutable_table_capture)$sortOrderBuilds,
    expected_builds,
    paste(context, "did not reuse or rebuild its cached order correctly")
  )
  assert_identical(
    serialize(mutable_table_source$frame, NULL, version = 3L),
    source_before,
    paste(context, "changed its source")
  )
}
assert_mutable_table_sort(c("r:r:2", "r:r:1", "r:r:0", "r:r:3"), 1, "the initial live integer64 sort")
assert_mutable_table_sort(c("r:r:2", "r:r:1", "r:r:0", "r:r:3"), 1, "an unchanged live integer64 sort")
data.table::set(
  mutable_table_source$frame,
  i = 1:2,
  j = "order_key",
  value = bit64::as.integer64(c("9223372036854775806", "9223372036854775807"))
)
assert_mutable_table_sort(c("r:r:2", "r:r:0", "r:r:1", "r:r:3"), 2, "a by-reference integer64 extrema swap")
data.table::set(
  mutable_table_source$frame,
  i = 3:4,
  j = "order_key",
  value = bit64::as.integer64(c(NA_character_, "0"))
)
assert_mutable_table_sort(c("r:r:3", "r:r:0", "r:r:1", "r:r:2"), 3, "a by-reference integer64 zero/missing swap")

wide_sort_frame <- data.frame(
  wide = bit64::as.integer64(c(
    "9223372036854775807",
    "-9223372036854775807",
    "0",
    "-10",
    "10",
    "9223372036854775807",
    NA,
    "9007199254740993",
    "9007199254740992",
    "-9007199254740992",
    "-9007199254740993"
  ))
)
wide_sort_capture <- openwrangler_r_frame_contract$capture_frame(wide_sort_frame)
wide_sort_ascending <- openwrangler_r_frame_contract$materialize_view_page(
  wide_sort_capture,
  view_query(sorts = list(sort_rule("r:c:0", "wide", "asc", "last"))),
  row_limit = nrow(wide_sort_frame),
  column_limit = 1L
)
assert_identical(
  vapply(wide_sort_ascending$page$rows, `[[`, integer(1L), "rowNumber"),
  0:10,
  "integer64 ascending rows were not numbered in logical order"
)
assert_identical(
  vapply(wide_sort_ascending$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(1L, 10L, 9L, 3L, 2L, 4L, 8L, 7L, 0L, 5L, 6L)),
  "integer64 ascending order lost precision or stability"
)
wide_sort_descending <- openwrangler_r_frame_contract$materialize_view_page(
  wide_sort_capture,
  view_query(sorts = list(sort_rule("r:c:0", "wide", "desc", "first"))),
  row_limit = nrow(wide_sort_frame),
  column_limit = 1L
)
assert_identical(
  vapply(wide_sort_descending$page$rows, `[[`, integer(1L), "rowNumber"),
  0:10,
  "integer64 descending rows were not numbered in logical order"
)
assert_identical(
  vapply(wide_sort_descending$page$rows, `[[`, character(1L), "id"),
  sprintf("r:r:%d", c(6L, 0L, 5L, 7L, 8L, 4L, 2L, 3L, 9L, 10L, 1L)),
  "integer64 descending order lost precision, null placement, or stability"
)

assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = list(sort_rule("r:c:0", "stale name")))
  ),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = list(sort_rule("r:c:7", "group")))
  ),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = list(sort_rule("r:c:0", "group"), sort_rule("r:c:0", "group", "desc")))
  ),
  "each column only once"
)
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = list(sort_rule("r:c:0", "group", "sideways")))
  ),
  "must be one of"
)
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = list(c(sort_rule("r:c:0", "group"), list(extra = TRUE))))
  ),
  "missing or unknown fields"
)
assert_error(
  openwrangler_r_frame_contract$materialize_view_page(
    sort_capture,
    view_query(sorts = setNames(list(sort_rule("r:c:0", "group")), "named"))
  ),
  "unnamed list"
)

explicit_names <- data.frame(value = c(2L, 1L, 3L), row.names = c("left", "right", "tail"))
explicit_names_capture <- openwrangler_r_frame_contract$capture_frame(explicit_names)
assert_identical(
  explicit_names_capture$descriptor$frameSemantics$rowNames,
  "explicit",
  "explicit row names were not advertised"
)
explicit_names_page <- openwrangler_r_frame_contract$materialize_view_page(
  explicit_names_capture,
  view_query(sorts = list(sort_rule("r:c:0", "value", "asc", "last"))),
  row_offset = 1L,
  row_limit = 2L,
  column_limit = 1L
)
assert_identical(
  vapply(explicit_names_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:0", "r:r:2"),
  "sorted explicit names lost their source row identities"
)
assert_identical(
  vapply(explicit_names_page$page$rows, `[[`, integer(1L), "rowNumber"),
  1:2,
  "sorted explicit names did not use logical row numbers"
)
assert_identical(
  vapply(explicit_names_page$page$rows, `[[`, character(1L), "rowLabel"),
  c("left", "tail"),
  "sorted explicit row labels did not follow their source rows"
)
stopifnot(identical(explicit_names_capture$snapshot$value, c(2L, 1L, 3L)))
numeric_explicit_names <- data.frame(value = 1:2, row.names = c("1", "2"))
numeric_explicit_names_capture <- openwrangler_r_frame_contract$capture_frame(numeric_explicit_names)
assert_identical(
  numeric_explicit_names_capture$descriptor$frameSemantics$rowNames,
  "explicit",
  "numeric-looking explicit row names were mistaken for automatic names"
)
numeric_explicit_names_page <- openwrangler_r_frame_contract$materialize_page(
  numeric_explicit_names_capture,
  row_limit = 2L,
  column_limit = 1L
)
assert_identical(
  vapply(numeric_explicit_names_page$page$rows, `[[`, character(1L), "rowLabel"),
  c("1", "2"),
  "numeric-looking explicit row labels changed"
)

oversized_row_name <- paste(rep("x", openwrangler_r_frame_contract$limits$nameBytes + 1L), collapse = "")
bounded_row_names <- data.frame(value = 1:2, row.names = c("small", oversized_row_name))
bounded_row_names_capture <- openwrangler_r_frame_contract$capture_frame(bounded_row_names)
bounded_row_names_first_page <- openwrangler_r_frame_contract$materialize_page(
  bounded_row_names_capture,
  row_limit = 1L,
  column_limit = 1L
)
assert_identical(
  bounded_row_names_first_page$page$rows[[1L]]$rowLabel,
  "small",
  "an unrequested row label affected a bounded page"
)
assert_error(
  openwrangler_r_frame_contract$materialize_page(
    bounded_row_names_capture,
    row_offset = 1L,
    row_limit = 1L,
    column_limit = 1L
  ),
  "text-too-large"
)

}))
