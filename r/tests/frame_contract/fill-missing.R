run_frame_contract_case("fill-missing", local({

local({
  tiny <- 2^-1074
  midpoint_cases <- list(
    positive_tie = c(tiny, 2 * tiny, 2 * tiny),
    negative_tie = c(-2 * tiny, -tiny, -2 * tiny),
    positive_zero = c(-tiny, 2 * tiny, 0),
    negative_zero = c(-2 * tiny, tiny, -0.0),
    normal_boundary = c(.Machine$double.xmin - tiny, .Machine$double.xmin, .Machine$double.xmin),
    cancellation = c(-.Machine$double.xmax, .Machine$double.xmax, 0),
    large = c(2^1022, 2^1023, 3 * 2^1021),
    ordinary = c(1, 3, 2),
    equal_negative_zero = c(-0.0, -0.0, -0.0),
    equal_positive_infinity = c(Inf, Inf, Inf),
    unequal_infinity = c(1, Inf, Inf)
  )
  for (label in names(midpoint_cases)) {
    case <- midpoint_cases[[label]]
    actual <- openwrangler_r_frame_contract$safe_float_midpoint(case[[1L]], case[[2L]])
    assert_identical(sprintf("%a", actual), sprintf("%a", case[[3L]]), paste(label, "midpoint lost binary precision"))
  }
  assert_true(
    is.nan(openwrangler_r_frame_contract$safe_float_midpoint(-Inf, Inf)),
    "opposite infinite midpoint stopped being unresolved"
  )

  had_mean_method <- exists("mean.numeric", envir = .GlobalEnv, inherits = FALSE)
  previous_mean_method <- if (had_mean_method) get("mean.numeric", envir = .GlobalEnv, inherits = FALSE) else NULL
  on.exit({
    if (had_mean_method) assign("mean.numeric", previous_mean_method, envir = .GlobalEnv)
    else rm("mean.numeric", envir = .GlobalEnv)
  }, add = TRUE)
  assign("mean.numeric", function(...) 999, envir = .GlobalEnv)
  assert_identical(base::mean(c(1, 3)), 999, "the midpoint S3 countercontrol did not dispatch")
  assert_identical(
    openwrangler_r_frame_contract$safe_float_midpoint(1, 3), 2,
    "a user mean.numeric method changed the numeric midpoint"
  )
})

fill_frame <- data.frame(
  duplicate = c(1L, NA_integer_, 3L),
  duplicate = c(1, NaN, NA_real_),
  label = ordered(c("high", NA, "low"), levels = c("low", "high")),
  enabled = c(TRUE, NA, FALSE),
  date = as.Date(c("2026-01-01", NA, "2026-01-03")),
  instant = as.POSIXct(c("2026-01-01 12:00:00", NA, "2026-01-03 12:00:00"), tz = "Europe/Berlin"),
  wide = bit64::as.integer64(c("9007199254740993", NA, "9007199254740995")),
  check.names = FALSE,
  row.names = c("row-a", "row-b", "row-c")
)
fill_before <- unserialize(serialize(fill_frame, NULL, version = 3L))
fill_capture <- openwrangler_r_frame_contract$capture_frame(fill_frame)
fill_cases <- list(
  list(position = 1L, name = "duplicate", replacement = list(kind = "median"), expected = c(1L, 2L, 3L)),
  list(position = 2L, name = "duplicate", replacement = list(kind = "float", value = "2.5"), expected = c(1, 2.5, 2.5)),
  list(
    position = 3L,
    name = "label",
    replacement = list(kind = "string", value = "unknown"),
    expected = ordered(c("high", "unknown", "low"), levels = c("low", "high", "unknown"))
  ),
  list(position = 4L, name = "enabled", replacement = list(kind = "boolean", value = TRUE), expected = c(TRUE, TRUE, FALSE)),
  list(
    position = 5L,
    name = "date",
    replacement = list(kind = "date", value = "2026-02-04"),
    expected = as.Date(c("2026-01-01", "2026-02-04", "2026-01-03"))
  ),
  list(
    position = 6L,
    name = "instant",
    replacement = list(kind = "datetime", value = "2026-02-04T05:06:07Z"),
    expected = as.POSIXct(c("2026-01-01 12:00:00", "2026-02-04 06:06:07", "2026-01-03 12:00:00"), tz = "Europe/Berlin")
  ),
  list(
    position = 7L,
    name = "wide",
    replacement = list(kind = "median"),
    expected = bit64::as.integer64(c("9007199254740993", "9007199254740994", "9007199254740995"))
  )
)
for (case in fill_cases) {
  result <- openwrangler_r_frame_contract$fill_missing_column_at(
    fill_frame,
    case$position,
    case$name,
    case$replacement
  )
  result_capture <- openwrangler_r_frame_contract$capture_frame(
    result,
    nullability_source = fill_capture,
    source_positions = seq_along(fill_capture$descriptor$schema),
    fill_missing_positions = case$position
  )
  assert_identical(result[[case$position]], case$expected, sprintf("Fill Missing Values returned the wrong %s values", case$name))
  assert_identical(result_capture$descriptor$schema[[case$position]]$nullable, FALSE, "a filled R column stayed nullable")
  assert_identical(result_capture$descriptor$schema[[case$position]]$id, sprintf("r:c:%d", case$position - 1L), "Fill Missing Values changed column identity")
  assert_identical(row.names(result), row.names(fill_frame), "Fill Missing Values changed explicit row names")
}
assert_identical(fill_frame, fill_before, "Fill Missing Values mutated its source data.frame")

for (replacement_value in c(1 + .Machine$double.eps, 2^100, .Machine$double.xmin, .Machine$double.xmax, -0)) {
  source <- data.frame(value = c(1, NA_real_, NaN))
  before <- source
  filled <- openwrangler_r_frame_contract$fill_missing_column_at(
    source, 1L, "value", list(kind = "float", value = replacement_value)
  )
  assert_identical(filled$value, c(1, replacement_value, replacement_value), "numeric Fill rounded its native replacement")
  if (replacement_value == 0) {
    assert_identical(1 / filled$value[2:3], rep(1 / replacement_value, 2L), "numeric Fill changed zero's sign")
  }
  assert_identical(source, before, "numeric Fill changed its source")
}

most_frequent_frame <- data.frame(
  text = c("ready", NA, "ready", "later"),
  label = ordered(c("high", NA, "high", "low"), levels = c("low", "high")),
  enabled = c(TRUE, NA, TRUE, FALSE),
  check.names = FALSE
)
most_frequent_before <- unserialize(serialize(most_frequent_frame, NULL, version = 3L))
most_frequent_cases <- list(
  list(position = 1L, expected = c("ready", "ready", "ready", "later")),
  list(position = 2L, expected = ordered(c("high", "high", "high", "low"), levels = c("low", "high"))),
  list(position = 3L, expected = c(TRUE, TRUE, TRUE, FALSE))
)
for (case in most_frequent_cases) {
  result <- openwrangler_r_frame_contract$fill_missing_column_at(
    most_frequent_frame,
    case$position,
    names(most_frequent_frame)[[case$position]],
    list(kind = "mostFrequent")
  )
  assert_identical(
    result[[case$position]],
    case$expected,
    sprintf("Most common value returned the wrong %s values", names(most_frequent_frame)[[case$position]])
  )
}
assert_identical(
  most_frequent_frame,
  most_frequent_before,
  "Most common value mutated its source data.frame"
)

complete_factor <- data.frame(
  label = ordered(c("high", "low"), levels = c("low", "high"))
)
complete_factor_result <- openwrangler_r_frame_contract$fill_missing_column_at(
  complete_factor,
  1L,
  "label",
  list(kind = "string", value = "unused")
)
assert_identical(
  complete_factor_result,
  complete_factor,
  "Fill Missing Values added an unused level to a complete factor"
)
complete_factor_most_frequent <- openwrangler_r_frame_contract$fill_missing_column_at(
  complete_factor,
  1L,
  "label",
  list(kind = "mostFrequent")
)
assert_identical(
  complete_factor_most_frequent,
  complete_factor,
  "Most common value changed a complete factor or rejected its unused tie"
)

assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c("alpha", "beta", NA_character_)),
    1L,
    "value",
    list(kind = "mostFrequent")
  ),
  "2 values are tied"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c(NA_character_, NA_character_)),
    1L,
    "value",
    list(kind = "mostFrequent")
  ),
  "no non-missing values"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c("ready", NA_character_)),
    1L,
    "value",
    list(kind = "mostFrequent", value = "ready")
  ),
  "may not contain a value"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c(1, NA_real_)),
    1L,
    "value",
    list(kind = "mostFrequent")
  ),
  "incompatible"
)

fill_tibble <- tibble::tibble(value = c(NA_character_, "ready"))
fill_tibble_result <- openwrangler_r_frame_contract$fill_missing_column_at(
  fill_tibble,
  1L,
  "value",
  list(kind = "string", value = "missing")
)
assert_identical(class(fill_tibble_result), c("tbl_df", "tbl", "data.frame"), "Fill Missing Values changed tibble class")
assert_identical(fill_tibble_result$value, c("missing", "ready"), "Fill Missing Values returned the wrong tibble values")

fill_table <- data.table::data.table(primary_key = c(1L, 2L), payload = c(NA_character_, "ready"))
data.table::setkey(fill_table, primary_key)
fill_table_before <- data.table::copy(fill_table)
fill_table_result <- openwrangler_r_frame_contract$fill_missing_column_at(
  fill_table,
  2L,
  "payload",
  list(kind = "string", value = "missing")
)
assert_identical(class(fill_table_result), c("data.table", "data.frame"), "Fill Missing Values changed data.table class")
assert_identical(data.table::key(fill_table_result), "primary_key", "Fill Missing Values dropped an unaffected data.table key")
assert_identical(fill_table_result$payload, c("missing", "ready"), "Fill Missing Values returned the wrong data.table values")
fill_table_key <- openwrangler_r_frame_contract$fill_missing_column_at(
  fill_table,
  1L,
  "primary_key",
  list(kind = "integer", value = "0")
)
assert_identical(data.table::key(fill_table_key), NULL, "Fill Missing Values kept a stale data.table key")
assert_identical(fill_table, fill_table_before, "Fill Missing Values mutated its source data.table")

two_key_table <- data.table::data.table(first = c(1L, 1L, 2L), second = c(NA_character_, "b", "a"), value = 1:3)
data.table::setkey(two_key_table, first, second)
two_key_table_before <- data.table::copy(two_key_table)
for (library in c("base", "dplyr", "data.table", "collapse")) {
  second_filled <- openwrangler_r_frame_contract$fill_missing_column_at(
    two_key_table, 2L, "second", list(kind = "string", value = "none"), library = library
  )
  assert_identical(second_filled$second, c("none", "b", "a"), paste(library, "Fill Missing Values changed a key column wrongly"))
  assert_identical(data.table::key(second_filled), "first", paste(library, "did not keep the key columns before a filled key"))
  first_filled <- openwrangler_r_frame_contract$fill_missing_column_at(
    two_key_table, 1L, "first", list(kind = "integer", value = "0"), library = library
  )
  assert_identical(data.table::key(first_filled), NULL, paste(library, "kept a key after filling its first column"))
}
assert_identical(two_key_table, two_key_table_before, "Fill Missing Values mutated a two-column-key source")

assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c(1L, NA_integer_, 2L)),
    1L,
    "value",
    list(kind = "median")
  ),
  "not an integer"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c(NA_real_, NaN)),
    1L,
    "value",
    list(kind = "median")
  ),
  "no present values"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = c(NA_character_, "ready")),
    1L,
    "value",
    list(kind = "decimal", value = "1.0")
  ),
  "incompatible"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_column_at(
    data.frame(value = as.Date(c(NA, "2026-01-01"))),
    1L,
    "value",
    list(kind = "date", value = "2026-02-30")
  ),
  "valid date"
)
empty_fill <- data.frame(value = character())
assert_identical(
  openwrangler_r_frame_contract$fill_missing_column_at(
    empty_fill,
    1L,
    "value",
    list(kind = "string", value = "unused")
  ),
  empty_fill,
  "Fill Missing Values changed an empty compatible frame"
)

fallback_fill_frame <- data.frame(
  target = ordered(c(NA, "high", NA, NA), levels = c("low", "high")),
  first = factor(c("medium", "ignored", "low", NA), levels = c("medium", "ignored", "low")),
  second = c("late", "ignored", "unused", NA),
  check.names = FALSE,
  row.names = paste0("fallback-", 1:4)
)
fallback_fill_before <- unserialize(serialize(fallback_fill_frame, NULL, version = 3L))
fallback_fill_capture <- openwrangler_r_frame_contract$capture_frame(fallback_fill_frame)
fallback_fill_result <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_fill_frame,
  1L,
  "target",
  c(2L, 3L),
  c("first", "second")
)
assert_identical(
  fallback_fill_result$target,
  ordered(c("medium", "high", "low", NA), levels = c("low", "high", "medium")),
  "fallback columns lost their priority or changed ordered factor semantics"
)
assert_identical(
  row.names(fallback_fill_result),
  row.names(fallback_fill_frame),
  "fallback columns changed explicit row names"
)
fallback_fill_result_capture <- openwrangler_r_frame_contract$capture_frame(
  fallback_fill_result,
  nullability_source = fallback_fill_capture,
  source_positions = seq_along(fallback_fill_capture$descriptor$schema),
  fallback_fill_positions = 1L
)
assert_identical(
  fallback_fill_result_capture$descriptor$schema[[1L]]$nullable,
  TRUE,
  "an unresolved fallback fill was published as non-nullable"
)
fallback_fill_complete <- fallback_fill_frame
fallback_fill_complete$second[[4L]] <- "last"
fallback_fill_complete_result <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_fill_complete,
  1L,
  "target",
  c(2L, 3L),
  c("first", "second")
)
fallback_fill_complete_capture <- openwrangler_r_frame_contract$capture_frame(
  fallback_fill_complete_result,
  nullability_source = openwrangler_r_frame_contract$capture_frame(fallback_fill_complete),
  source_positions = 1:3,
  fallback_fill_positions = 1L
)
assert_identical(
  fallback_fill_complete_capture$descriptor$schema[[1L]]$nullable,
  FALSE,
  "a complete fallback fill stayed nullable"
)
assert_identical(
  levels(fallback_fill_complete_result$target),
  c("low", "high", "medium", "last"),
  "fallback factor levels were not appended in first-use order"
)
assert_identical(fallback_fill_frame, fallback_fill_before, "fallback columns mutated their source data.frame")

fallback_tibble <- tibble::tibble(target = c(NA_character_, "ready"), fallback = c("backup", "unused"))
fallback_tibble_before <- unserialize(serialize(fallback_tibble, NULL, version = 3L))
fallback_tibble_result <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_tibble,
  1L,
  "target",
  2L,
  "fallback"
)
assert_identical(
  class(fallback_tibble_result),
  c("tbl_df", "tbl", "data.frame"),
  "fallback columns changed tibble class"
)
assert_identical(fallback_tibble_result$target, c("backup", "ready"), "fallback columns changed tibble values")
assert_identical(fallback_tibble, fallback_tibble_before, "fallback columns mutated their source tibble")

fallback_numeric <- data.frame(
  integer = c(NA_integer_, 2L, NA_integer_),
  wide = bit64::as.integer64(c("7", NA, "9")),
  wide_source = bit64::as.integer64(c("4", "5", NA)),
  integer_source = c(1L, 6L, 3L),
  number = c(NaN, 2, NA_real_),
  number_source = c(1, NaN, NA_real_)
)
fallback_integer <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_numeric,
  1L,
  "integer",
  3L,
  "wide_source"
)
assert_identical(fallback_integer$integer, c(4L, 2L, NA_integer_), "integer fallback conversion changed exact values")
fallback_wide <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_numeric,
  2L,
  "wide",
  4L,
  "integer_source"
)
assert_identical(
  fallback_wide$wide,
  bit64::as.integer64(c("7", "6", "9")),
  "integer64 fallback conversion lost exact values"
)
fallback_number <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_numeric,
  5L,
  "number",
  6L,
  "number_source"
)
assert_identical(
  fallback_number$number,
  c(1, 2, NA_real_),
  "fallback columns did not treat NA and NaN as missing in priority order"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
    data.frame(target = NA_integer_, fallback = bit64::as.integer64("2147483648")),
    1L,
    "target",
    2L,
    "fallback"
  ),
  "outside the R integer range"
)

fallback_temporal <- data.frame(
  date = as.Date(c(NA, "2026-01-02")),
  date_source = as.Date(c("2026-01-01", "2026-01-03")),
  instant = as.POSIXct(c(NA, "2026-01-02 12:00:00"), tz = "Europe/Berlin"),
  instant_source = as.POSIXct(c("2026-01-01 11:00:00", "2026-01-03 11:00:00"), tz = "UTC")
)
fallback_temporal <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_temporal,
  1L,
  "date",
  2L,
  "date_source"
)
fallback_temporal <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_temporal,
  3L,
  "instant",
  4L,
  "instant_source"
)
assert_identical(fallback_temporal$date, as.Date(c("2026-01-01", "2026-01-02")), "date fallback changed class")
assert_identical(attr(fallback_temporal$instant, "tzone"), "Europe/Berlin", "datetime fallback changed target timezone")
assert_identical(
  as.double(fallback_temporal$instant[[1L]]),
  as.double(as.POSIXct("2026-01-01 11:00:00", tz = "UTC")),
  "datetime fallback changed the represented instant"
)

fallback_table <- data.table::data.table(key_value = c("b", "a"), target = c(NA_character_, "ready"))
data.table::setkey(fallback_table, key_value)
fallback_table_before <- data.table::copy(fallback_table)
fallback_table_result <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_table,
  2L,
  "target",
  1L,
  "key_value"
)
assert_identical(data.table::key(fallback_table_result), "key_value", "fallback fill dropped a data.table key")
assert_identical(fallback_table_result$target, c("ready", "b"), "a keyed fallback column was not usable")
fallback_key_result <- openwrangler_r_frame_contract$fill_missing_from_fallback_columns_at(
  fallback_table,
  1L,
  "key_value",
  2L,
  "target"
)
assert_identical(data.table::key(fallback_key_result), NULL, "fallback fill kept a stale data.table key")
assert_identical(fallback_table, fallback_table_before, "fallback fill mutated its source data.table")

directional_frame <- data.frame(
  sequence = c(4L, 1L, 3L, 2L, 6L, 5L),
  target = ordered(c(NA, "start", NA, NA, NA, "end"), levels = c("start", "end")),
  row.names = paste0("directional-", 1:6),
  check.names = FALSE
)
directional_before <- unserialize(serialize(directional_frame, NULL, version = 3L))
directional_forward <- openwrangler_r_frame_contract$fill_missing_directional_at(
  directional_frame,
  2L,
  "target",
  1L,
  "sequence",
  "asc",
  "last",
  "forward"
)
assert_identical(
  directional_forward$target,
  ordered(c("start", "start", "start", "start", "end", "end"), levels = c("start", "end")),
  "forward directional fill ignored explicit order or failed to restore source row order"
)
assert_identical(
  row.names(directional_forward),
  row.names(directional_frame),
  "directional fill changed explicit row names"
)
assert_identical(levels(directional_forward$target), levels(directional_frame$target), "directional fill changed factor levels")

directional_limited <- openwrangler_r_frame_contract$fill_missing_directional_at(
  directional_frame,
  2L,
  "target",
  1L,
  "sequence",
  "asc",
  "last",
  "forward",
  2L
)
assert_identical(
  directional_limited$target,
  ordered(c(NA, "start", NA, NA, "end", "end"), levels = c("start", "end")),
  "max_gap partially filled a missing run that exceeded the whole-run threshold"
)

directional_boundaries <- data.frame(
  sequence = c(3L, 1L, 5L, 2L, 4L),
  target = c("middle", NA_character_, NA_character_, NA_character_, NA_character_),
  check.names = FALSE
)
directional_backward <- openwrangler_r_frame_contract$fill_missing_directional_at(
  directional_boundaries,
  2L,
  "target",
  1L,
  "sequence",
  "asc",
  "last",
  "backward",
  2L
)
assert_identical(
  directional_backward$target,
  c("middle", "middle", NA_character_, "middle", NA_character_),
  "backward directional fill did not fill the leading boundary or incorrectly filled the trailing boundary"
)

directional_table <- data.table::data.table(
  sequence = c(2L, 1L, 3L),
  target = as.POSIXct(c(NA, "2026-01-01 12:00:00", NA), tz = "Europe/Berlin")
)
data.table::setkey(directional_table, sequence)
directional_table_before <- data.table::copy(directional_table)
directional_table_result <- openwrangler_r_frame_contract$fill_missing_directional_at(
  directional_table,
  2L,
  "target",
  1L,
  "sequence",
  "asc",
  "last",
  "forward"
)
assert_identical(class(directional_table_result), c("data.table", "data.frame"), "directional fill changed data.table class")
assert_identical(data.table::key(directional_table_result), "sequence", "directional fill dropped an unaffected data.table key")
assert_identical(attr(directional_table_result$target, "tzone"), "Europe/Berlin", "directional fill changed timezone")
assert_true(!anyNA(directional_table_result$target), "directional fill did not fill ordered datetime gaps")
assert_identical(directional_table, directional_table_before, "directional fill mutated its source data.table")

directional_collapse <- collapse::qTBL(data.frame(sequence = 1:3, target = c(1L, NA_integer_, 3L)))
directional_collapse_result <- openwrangler_r_frame_contract$fill_missing_directional_at(
  directional_collapse,
  2L,
  "target",
  1L,
  "sequence",
  "asc",
  "last",
  "forward"
)
assert_identical(
  class(directional_collapse_result),
  c("tbl_df", "tbl", "data.frame"),
  "directional fill changed collapse tibble flavor"
)
assert_identical(directional_collapse_result$target, c(1L, 1L, 3L), "directional fill changed integer dtype")
assert_identical(directional_frame, directional_before, "directional fill mutated its source data.frame")

assert_error(
  openwrangler_r_frame_contract$fill_missing_directional_at(
    directional_frame,
    2L,
    "target",
    2L,
    "target",
    "asc",
    "last",
    "forward"
  ),
  "directional ordering selection"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_directional_at(
    directional_frame,
    2L,
    "target",
    1L,
    "sequence",
    "asc",
    "last",
    "forward",
    0L
  ),
  "max_gap must be positive"
)

interpolation_frame <- data.frame(
  coordinate = c(12, 0, 5, 20, 8, 30, 3),
  target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_),
  row.names = paste0("interpolation-", 1:7),
  check.names = FALSE
)
interpolation_before <- unserialize(serialize(interpolation_frame, NULL, version = 3L))
interpolation_result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  interpolation_frame,
  2L,
  "target",
  1L,
  "coordinate"
)
assert_identical(
  interpolation_result$target,
  c(NA_real_, 0, 50, Inf, 80, NA_real_, 30),
  "linear interpolation did not use coordinate distance or preserve unresolved gaps"
)
assert_identical(
  row.names(interpolation_result),
  row.names(interpolation_frame),
  "linear interpolation changed source row order or row names"
)
assert_identical(interpolation_frame, interpolation_before, "linear interpolation mutated its source data.frame")

empty_interpolation_frame <- data.frame(coordinate = integer(), target = double(), check.names = FALSE)
empty_interpolation_before <- unserialize(serialize(empty_interpolation_frame, NULL, version = 3L))
empty_interpolation_result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  empty_interpolation_frame,
  2L,
  "target",
  1L,
  "coordinate"
)
empty_interpolation_capture <- openwrangler_r_frame_contract$capture_frame(empty_interpolation_result)
assert_identical(class(empty_interpolation_result), "data.frame", "empty interpolation changed the base frame flavor")
assert_identical(typeof(empty_interpolation_result$target), "double", "empty interpolation changed target storage")
assert_identical(
  empty_interpolation_capture$descriptor$schema[[2L]]$type,
  "float",
  "empty interpolation published the wrong target type"
)
assert_identical(
  empty_interpolation_capture$descriptor$schema[[2L]]$rawType,
  "double",
  "empty interpolation published the wrong raw target type"
)
assert_identical(
  empty_interpolation_capture$descriptor$schema[[2L]]$semantics$kind,
  "double",
  "empty interpolation published the wrong target semantics"
)
assert_identical(empty_interpolation_frame, empty_interpolation_before, "empty interpolation mutated its source")

interpolation_limited <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  interpolation_frame,
  2L,
  "target",
  1L,
  "coordinate",
  1L
)
assert_identical(
  interpolation_limited$target,
  interpolation_frame$target,
  "max_gap partially interpolated a run that exceeded the whole-run threshold"
)

interpolation_huge <- data.frame(
  coordinate = c(-.Machine$double.xmax, 0, .Machine$double.xmax),
  target = c(.Machine$double.xmax, NA_real_, -.Machine$double.xmax)
)
interpolation_huge_result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  interpolation_huge,
  2L,
  "target",
  1L,
  "coordinate"
)
assert_identical(
  interpolation_huge_result$target,
  c(.Machine$double.xmax, 0, -.Machine$double.xmax),
  "linear interpolation overflowed finite opposite-sign endpoints"
)

local({
  tiny <- 2^-1074
  largest <- .Machine$double.xmin - tiny
  cases <- list(
    quarter = list(values = c(-2 * tiny, 2 * tiny), coordinate = c(0, 1, 4), expected = "-0x0.0000000000001p-1022"),
    reversed_quarter = list(values = c(2 * tiny, -2 * tiny), coordinate = c(0, 1, 4), expected = "0x0.0000000000001p-1022"),
    tiny_weight = list(values = c(0, -largest), coordinate = c(0, tiny, 1), expected = "-0x0p+0"),
    equal_zero = list(values = c(-abs(0), -abs(0)), coordinate = c(0, 1, 4), expected = "0x0p+0"),
    normal_boundary = list(values = c(-largest, .Machine$double.xmin), coordinate = c(0, 1, 4), expected = "-0x0.7ffffffffffffp-1022"),
    huge_nonmidpoint = list(values = c(-.Machine$double.xmax, .Machine$double.xmax), coordinate = c(0, 1, 4), expected = "-0x1.ffffffffffffep+1022")
  )
  for (name in names(cases)) {
    case <- cases[[name]]
    frame <- data.frame(coordinate = case$coordinate,
      target = c(case$values[[1L]], NA_real_, case$values[[2L]]), row.names = c("left", "gap", "right"))
    before <- serialize(frame, NULL, version = 3L)
    result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(frame, 2L, "target", 1L, "coordinate")
    expected <- frame$target
    expected[[2L]] <- as.double(case$expected)
    assert_identical(writeBin(result$target, raw(), size = 8L), writeBin(expected, raw(), size = 8L),
      paste(name, "interpolation changed the expected binary64 values"))
    assert_identical(result$coordinate, frame$coordinate, paste(name, "interpolation changed coordinates"))
    assert_identical(row.names(result), row.names(frame), paste(name, "interpolation changed row names"))
    assert_identical(serialize(frame, NULL, version = 3L), before, paste(name, "interpolation changed source"))
  }
})

interpolation_date <- data.frame(
  coordinate = as.Date(c("2026-01-01", "2026-01-03", "2026-01-11")),
  target = c(0, NA_real_, 100)
)
interpolation_date_result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  interpolation_date,
  2L,
  "target",
  1L,
  "coordinate"
)
assert_identical(
  interpolation_date_result$target,
  c(0, 20, 100),
  "Date interpolation did not use elapsed days"
)

interpolation_instant <- data.frame(
  coordinate = as.POSIXct(
    c("2026-03-29 00:00:00", "2026-03-29 03:00:00", "2026-03-29 04:00:00"),
    tz = "Europe/Berlin"
  ),
  target = c(0, NA_real_, 30)
)
interpolation_instant_result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
  interpolation_instant,
  2L,
  "target",
  1L,
  "coordinate"
)
assert_identical(
  interpolation_instant_result$target,
  c(0, 20, 30),
  "POSIXct interpolation did not use elapsed instants across DST"
)

interpolation_flavors <- list(
  list(frame = tibble::tibble(coordinate = c(0, 2, 4), target = c(0, NA_real_, 8))),
  list(frame = data.table::data.table(coordinate = c(0, 2, 4), target = c(0, NA_real_, 8))),
  list(frame = collapse::qDF(data.frame(coordinate = c(0, 2, 4), target = c(0, NA_real_, 8)))),
  list(frame = collapse::qTBL(data.frame(coordinate = c(0, 2, 4), target = c(0, NA_real_, 8)))),
  list(frame = collapse::qDT(data.frame(coordinate = c(0, 2, 4), target = c(0, NA_real_, 8))))
)
for (case in interpolation_flavors) {
  frame <- case$frame
  if (inherits(frame, "data.table")) data.table::setkey(frame, coordinate)
  before <- if (inherits(frame, "data.table")) data.table::copy(frame) else unserialize(serialize(frame, NULL, version = 3L))
  result <- openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
    frame,
    2L,
    "target",
    1L,
    "coordinate"
  )
  assert_identical(class(result), class(frame), "linear interpolation changed the R dataframe flavor")
  assert_identical(result$target, c(0, 4, 8), "linear interpolation changed floating-point target dtype")
  assert_identical(typeof(result$target), "double", "linear interpolation changed target storage")
  if (inherits(frame, "data.table")) {
    assert_identical(data.table::key(result), "coordinate", "linear interpolation dropped an unaffected data.table key")
  }
  assert_identical(frame, before, "linear interpolation mutated an R dataframe flavor source")
}

invalid_interpolation_coordinates <- list(
  data.frame(coordinate = c(0, NA_real_, 2), target = c(0, NA_real_, 2)),
  data.frame(coordinate = c(0, Inf, 2), target = c(0, NA_real_, 2)),
  data.frame(coordinate = c(0, 0, 2), target = c(0, NA_real_, 2)),
  data.frame(coordinate = c("a", "b", "c"), target = c(0, NA_real_, 2)),
  data.frame(coordinate = bit64::as.integer64(c(0, 1, 2)), target = c(0, NA_real_, 2))
)
for (invalid_frame in invalid_interpolation_coordinates) {
  assert_error(
    openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
      invalid_frame,
      2L,
      "target",
      1L,
      "coordinate"
    ),
    "interpolation"
  )
}
assert_error(
  openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
    data.frame(coordinate = c(0, 1, 2), target = c(0L, NA_integer_, 2L)),
    2L,
    "target",
    1L,
    "coordinate"
  ),
  "floating-point"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_linear_interpolation_at(
    interpolation_frame,
    2L,
    "target",
    2L,
    "target"
  ),
  "fill target"
)

grouped_mean_frame <- data.frame(
  group = c(NA_real_, NaN, 1, 1, 2, 2, 3, 3, 3),
  day = as.Date(rep("2026-01-01", 9L)),
  target = c(2, NA, 4, NaN, Inf, NA, Inf, -Inf, NA),
  row.names = paste0("grouped-", 1:9),
  check.names = FALSE
)
grouped_mean_before <- unserialize(serialize(grouped_mean_frame, NULL, version = 3L))
grouped_mean_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_mean_frame,
  3L,
  "target",
  c(1L, 2L),
  c("group", "day"),
  "mean"
)
assert_identical(
  grouped_mean_result$target,
  c(2, 2, 4, 4, Inf, Inf, Inf, -Inf, NA),
  "grouped mean did not fill a target NaN, normalize NA/NaN keys, or preserve an unresolved null gap"
)
assert_identical(row.names(grouped_mean_result), row.names(grouped_mean_frame), "grouped mean changed row names")
assert_identical(grouped_mean_frame, grouped_mean_before, "grouped mean mutated its source data.frame")

smallest_positive_double <- 2^-1074
grouped_float_median <- data.frame(
  group = c("odd", "odd", "even", "even", "even"),
  target = c(
    smallest_positive_double,
    NA_real_,
    .Machine$double.xmax / 2,
    .Machine$double.xmax,
    NA_real_
  )
)
grouped_float_median_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_float_median,
  2L,
  "target",
  1L,
  "group",
  "median"
)
assert_identical(
  grouped_float_median_result$target[[2L]],
  smallest_positive_double,
  "an odd grouped float median underflowed instead of returning its exact middle value"
)
assert_identical(
  grouped_float_median_result$target[[5L]],
  (.Machine$double.xmax / 2) + ((.Machine$double.xmax - (.Machine$double.xmax / 2)) / 2),
  "an even grouped float median did not use the safe same-sign midpoint"
)

grouped_integer <- data.frame(group = c("a", "a", "a", "b", "b"), target = c(1L, 3L, NA_integer_, NA_integer_, NA_integer_))
grouped_integer_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_integer,
  2L,
  "target",
  1L,
  "group",
  "median"
)
assert_identical(
  grouped_integer_result$target,
  c(1L, 3L, 2L, NA_integer_, NA_integer_),
  "grouped integer median did not fill exact groups or leave all-missing groups unresolved"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
    data.frame(group = c("a", "a", "a"), target = c(1L, 2L, NA_integer_)),
    2L,
    "target",
    1L,
    "group",
    "median"
  ),
  "grouped integer median is not an integer"
)

grouped_wide <- data.frame(
  group = c("a", "a", "a"),
  target = bit64::as.integer64(c("9007199254740993", "9007199254740995", NA)),
  check.names = FALSE
)
grouped_wide_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_wide,
  2L,
  "target",
  1L,
  "group",
  "median"
)
assert_identical(
  as.character(grouped_wide_result$target),
  c("9007199254740993", "9007199254740995", "9007199254740994"),
  "grouped integer64 median lost precision"
)
assert_error(
  openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
    data.frame(group = c("a", "a", "a"), target = bit64::as.integer64(c("1", "2", NA))),
    2L,
    "target",
    1L,
    "group",
    "median"
  ),
  "integer64 median is not an integer"
)

grouped_wide_keys <- data.frame(
  group = bit64::as.integer64(c(
    "9007199254740993", "9007199254740993", "9007199254740994", "9007199254740994"
  )),
  target = c(10, NA, 20, NA),
  check.names = FALSE
)
grouped_wide_keys_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_wide_keys,
  2L,
  "target",
  1L,
  "group",
  "mean"
)
assert_identical(
  grouped_wide_keys_result$target,
  c(10, 10, 20, 20),
  "grouped fill collapsed distinct integer64 keys"
)

grouped_mode <- data.frame(
  group = c("a", "a", "a", "b", "b", "b", "c"),
  target = factor(c("x", "x", NA, "x", "y", NA, NA), levels = c("x", "y", "unused")),
  check.names = FALSE
)
grouped_mode_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_mode,
  2L,
  "target",
  1L,
  "group",
  "mostFrequent"
)
assert_identical(
  as.character(grouped_mode_result$target),
  c("x", "x", "x", "x", "y", NA_character_, NA_character_),
  "grouped mode filled a tied or all-missing group"
)
assert_identical(levels(grouped_mode_result$target), levels(grouped_mode$target), "grouped mode changed factor levels")

grouped_table <- data.table::data.table(group = c("a", "a", "b"), target = c(1, NA, NA))
data.table::setkey(grouped_table, group)
grouped_table_before <- data.table::copy(grouped_table)
grouped_table_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_table,
  2L,
  "target",
  1L,
  "group",
  "mean"
)
assert_identical(class(grouped_table_result), c("data.table", "data.frame"), "grouped fill changed data.table flavor")
assert_identical(data.table::key(grouped_table_result), "group", "grouped fill dropped a compatible data.table key")
assert_identical(grouped_table_result$target, c(1, 1, NA_real_), "grouped fill changed keyed data.table values")
assert_identical(grouped_table, grouped_table_before, "grouped fill mutated its source data.table")

grouped_collapse <- collapse::qTBL(data.frame(group = c("a", "a", "b"), target = c(TRUE, NA, NA)))
grouped_collapse_result <- openwrangler_r_frame_contract$fill_missing_grouped_statistic_at(
  grouped_collapse,
  2L,
  "target",
  1L,
  "group",
  "mostFrequent"
)
assert_identical(class(grouped_collapse_result), class(grouped_collapse), "grouped fill changed collapse frame flavor")
assert_identical(grouped_collapse_result$target, c(TRUE, TRUE, NA), "grouped fill changed collapse values")

}))
