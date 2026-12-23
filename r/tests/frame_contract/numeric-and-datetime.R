run_frame_contract_case("numeric-and-datetime", local({
# Dense Rank uses exact native ordering and reports only its own missingness.
rank_cases <- list(
  list(values = c(20L, 10L, 20L, NA_integer_), asc = c(2L, 1L, 2L, NA_integer_)),
  list(values = c(Inf, -Inf, NaN, NA_real_, -0, 0, 1), asc = c(4L, 1L, NA_integer_, NA_integer_, 2L, 2L, 3L)),
  list(values = bit64::as.integer64(c("9223372036854775807", "9007199254740993", "9007199254740992", "-9223372036854775807", NA)), asc = c(4L, 3L, 2L, 1L, NA_integer_)),
  list(values = integer(), asc = integer()),
  list(values = c(NA_real_, NaN), asc = c(NA_integer_, NA_integer_))
)
for (rank_case in rank_cases) {
  for (direction in c("asc", "desc")) {
    expected <- rank_case$asc
    if (identical(direction, "desc") && any(!is.na(expected))) expected <- max(expected, na.rm = TRUE) + 1L - expected
    assert_identical(openwrangler_r_frame_contract$dense_rank_values(rank_case$values, direction), expected, "Dense Rank lost exact values or missingness")
  }
}
for (unsupported in list(TRUE, "1", factor("1"), as.Date("2020-01-01"), structure(1, class = "custom_numeric"))) {
  assert_error(openwrangler_r_frame_contract$dense_rank_values(unsupported, "asc"), "numeric")
}
assert_error(openwrangler_r_frame_contract$dense_rank_values(1, "sideways"), "direction")
rank_source <- data.frame(value = c(2, 1, 2))
rank_capture <- openwrangler_r_frame_contract$capture_frame(rank_source)
rank_result <- openwrangler_r_frame_contract$dense_rank_column_at(rank_source, 1L, "value", "rank", "asc")
rank_derived <- function(value, positions = 2L, ids = c("r:c:0", "c:step:rank:0")) {
  openwrangler_r_frame_contract$capture_frame(value, nullability_source = rank_capture,
    source_positions = c(1L, 1L), output_ids = ids, dense_rank_positions = positions)
}
assert_identical(rank_derived(rank_result)$descriptor$schema[[2L]]$nullable, FALSE, "Rank copied conservative source nullability")
rank_bad <- rank_result
rank_bad$rank <- as.double(rank_bad$rank)
assert_error(rank_derived(rank_bad), "invalid dense-rank output")
rank_bad$rank <- c(1L, NA_integer_, 2L)
assert_error(rank_derived(rank_bad), "invalid dense-rank output")
assert_error(rank_derived(rank_result, c(2L, 2L)), "invalid dense-rank output positions")
assert_error(openwrangler_r_frame_contract$dense_rank_column_at(rank_source, 1L, "value", "value", "asc"), "column-name-collision")
assert_error(openwrangler_r_frame_contract$dense_rank_column_at(rank_source, 1L, "stale", "rank", "asc"), "stale-column")

formula_limit_frame <- frame_contract_formula_limit_frame()

scale_frame <- data.frame(
  value = c(-2, 0, 2, NA_real_, NaN, Inf, -Inf),
  constant = c(5, NA_real_, 5, NaN, Inf, -Inf, 5),
  no_finite = c(NA_real_, NaN, Inf, -Inf, NA_real_, NaN, Inf),
  integer_value = c(-10L, 0L, 10L, NA_integer_, 5L, -5L, 2L),
  wide = bit64::as.integer64(c("0", "5", "10", NA, "2", "8", "1")),
  marker = letters[seq_len(7L)],
  check.names = FALSE,
  row.names = paste0("scale-", seq_len(7L))
)
scale_before <- unserialize(serialize(scale_frame, NULL, version = 3L))
scale_capture <- openwrangler_r_frame_contract$capture_frame(scale_frame)
scaled_copy <- openwrangler_r_frame_contract$min_max_scale_column_at(
  scale_frame,
  1L,
  "value",
  "scaled"
)
assert_identical(
  scaled_copy$scaled,
  c(0, 0.5, 1, NA_real_, NA_real_, NA_real_, NA_real_),
  "Min-max scale changed finite or non-finite values"
)
assert_identical(typeof(scaled_copy$scaled), "double", "Min-max scale did not return doubles")
assert_identical(row.names(scaled_copy), row.names(scale_frame), "Min-max scale changed explicit row names")
scaled_copy_capture <- openwrangler_r_frame_contract$capture_frame(
  scaled_copy,
  nullability_source = scale_capture,
  source_positions = c(seq_along(scale_frame), 1L),
  output_ids = c(
    vapply(scale_capture$descriptor$schema, `[[`, character(1L), "id"),
    "c:step:scale-contract:0"
  ),
  min_max_scale_positions = 7L
)
assert_identical(
  scaled_copy_capture$descriptor$schema[[7L]]$id,
  "c:step:scale-contract:0",
  "derived Min-max scale lost its stable identity"
)
assert_identical(
  scaled_copy_capture$descriptor$schema[[7L]]$rawType,
  "double",
  "derived Min-max scale published the wrong type"
)
assert_identical(
  scaled_copy_capture$descriptor$schema[[7L]]$nullable,
  TRUE,
  "derived Min-max scale hid newly introduced nulls"
)

constant_scaled <- withCallingHandlers(
  openwrangler_r_frame_contract$min_max_scale_column_at(scale_frame, 2L, "constant"),
  warning = function(warning) stop("Min-max scaling a constant column emitted a warning", call. = FALSE)
)
assert_identical(
  constant_scaled$constant,
  c(0, NA_real_, 0, NA_real_, NA_real_, NA_real_, 0),
  "Min-max scale did not map a constant finite range to zero"
)
no_finite_scaled <- withCallingHandlers(
  openwrangler_r_frame_contract$min_max_scale_column_at(scale_frame, 3L, "no_finite"),
  warning = function(warning) stop("Min-max scaling an all-non-finite column emitted a warning", call. = FALSE)
)
assert_identical(
  no_finite_scaled$no_finite,
  rep.int(NA_real_, nrow(scale_frame)),
  "Min-max scale did not return typed nulls for a column without finite values"
)
integer_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
  scale_frame,
  4L,
  "integer_value"
)
assert_identical(typeof(integer_scaled$integer_value), "double", "Min-max scale did not widen integer input")
wide_scaled <- withCallingHandlers(
  openwrangler_r_frame_contract$min_max_scale_column_at(scale_frame, 5L, "wide"),
  warning = function(warning) stop("Min-max scaling integer64 emitted a warning", call. = FALSE)
)
assert_identical(
  wide_scaled$wide,
  c(0, 0.5, 1, NA_real_, 0.2, 0.8, 0.1),
  "Min-max scale changed integer64 values"
)
assert_identical(typeof(wide_scaled$wide), "double", "Min-max scale did not widen integer64 input")
wide_adjacent_cases <- list(
  positive = bit64::as.integer64(c("9223372036854775805", "9223372036854775806", "9223372036854775807")),
  negative = bit64::as.integer64(c("-9223372036854775807", "-9223372036854775806", "-9223372036854775805"))
)
for (case_name in names(wide_adjacent_cases)) {
  adjacent_source <- data.frame(value = wide_adjacent_cases[[case_name]], check.names = FALSE)
  adjacent_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
    adjacent_source,
    1L,
    "value"
  )
  assert_identical(
    adjacent_scaled$value,
    c(0, 0.5, 1),
    sprintf("Min-max scale collapsed adjacent %s integer64 values", case_name)
  )
  assert_identical(
    adjacent_source$value,
    wide_adjacent_cases[[case_name]],
    sprintf("Min-max scale mutated adjacent %s integer64 values", case_name)
  )
}
signed_range_source <- data.frame(
  value = bit64::as.integer64(c("-9223372036854775807", "0", "9223372036854775807", NA)),
  check.names = FALSE
)
signed_range_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
  signed_range_source,
  1L,
  "value"
)
assert_identical(signed_range_scaled$value[[1L]], 0, "Min-max scale changed the integer64 lower endpoint")
assert_true(
  abs(signed_range_scaled$value[[2L]] - 0.5) <= .Machine$double.eps,
  "Min-max scale lost the integer64 signed-range midpoint"
)
assert_identical(signed_range_scaled$value[[3L]], 1, "Min-max scale changed the integer64 upper endpoint")
assert_true(is.na(signed_range_scaled$value[[4L]]), "Min-max scale changed an integer64 NA")
signed_quartile_source <- data.frame(
  value = bit64::as.integer64(c(
    "-9223372036854775807",
    "-4611686018427387904",
    "0",
    "4611686018427387904",
    "9223372036854775807",
    NA
  )),
  check.names = FALSE
)
signed_quartile_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
  signed_quartile_source,
  1L,
  "value"
)
assert_true(
  isTRUE(all.equal(
    signed_quartile_scaled$value,
    c(0, 0.25, 0.5, 0.75, 1, NA_real_),
    tolerance = .Machine$double.eps,
    check.attributes = FALSE
  )),
  "Min-max scale lost integer64 full-span quartiles"
)
skewed_signed_source <- data.frame(
  value = bit64::as.integer64(c("-1", "0", "9223372036854775807")),
  check.names = FALSE
)
skewed_signed_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
  skewed_signed_source,
  1L,
  "value"
)
assert_identical(skewed_signed_scaled$value[[1L]], 0, "Min-max scale changed a skewed integer64 lower endpoint")
assert_identical(skewed_signed_scaled$value[[2L]], 2^-63, "Min-max scale collapsed a skewed integer64 interior value")
assert_identical(skewed_signed_scaled$value[[3L]], 1, "Min-max scale changed a skewed integer64 upper endpoint")
monotonic_source <- data.frame(
  value = bit64::as.integer64(c(
    "0",
    "8999999000001999999",
    "8999999000002000000",
    "9223372036854775807"
  )),
  check.names = FALSE
)
monotonic_scaled <- openwrangler_r_frame_contract$min_max_scale_column_at(
  monotonic_source,
  1L,
  "value"
)
assert_true(
  all(diff(monotonic_scaled$value) >= 0),
  "Min-max scale reversed adjacent integer64 values across an internal limb boundary"
)
assert_identical(scale_frame, scale_before, "Min-max scale mutated its source data.frame")

scale_flavors <- list(
  tibble::as_tibble(data.frame(value = c(10, 20, 30), marker = c("a", "b", "c"))),
  collapse::qDF(data.frame(value = c(10, 20, 30), marker = c("a", "b", "c"))),
  collapse::qTBL(data.frame(value = c(10, 20, 30), marker = c("a", "b", "c"))),
  collapse::qDT(data.frame(value = c(10, 20, 30), marker = c("a", "b", "c")))
)
for (scale_source in scale_flavors) {
  scale_source_before <- if (inherits(scale_source, "data.table")) {
    data.table::copy(scale_source)
  } else {
    unserialize(serialize(scale_source, NULL, version = 3L))
  }
  scale_result <- openwrangler_r_frame_contract$min_max_scale_column_at(
    scale_source,
    1L,
    "value",
    "scaled"
  )
  assert_identical(class(scale_result), class(scale_source), "Min-max scale changed R dataframe flavor")
  assert_identical(scale_result$scaled, c(0, 0.5, 1), "Min-max scale changed a flavor-specific result")
  assert_identical(scale_result$marker, scale_source$marker, "Min-max scale changed source row order")
  assert_identical(scale_source, scale_source_before, "Min-max scale mutated a flavor-specific source")
}

finite_scale_source <- data.frame(value = c(10, 20, 30), check.names = FALSE)
finite_scale_capture <- openwrangler_r_frame_contract$capture_frame(finite_scale_source)
finite_scaled_copy <- openwrangler_r_frame_contract$min_max_scale_column_at(
  finite_scale_source,
  1L,
  "value",
  "scaled"
)
finite_scaled_capture <- openwrangler_r_frame_contract$capture_frame(
  finite_scaled_copy,
  nullability_source = finite_scale_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:finite-scale-contract:0"),
  min_max_scale_positions = 2L
)
assert_identical(
  finite_scaled_capture$descriptor$schema[[2L]]$nullable,
  TRUE,
  "Min-max scale did not advertise possible nulls for finite source data"
)

scale_table <- data.table::data.table(primary_key = c(2, 1), marker = c("second", "first"))
data.table::setkey(scale_table, primary_key)
scale_table_before <- data.table::copy(scale_table)
scaled_key_table <- openwrangler_r_frame_contract$min_max_scale_column_at(scale_table, 1L, "primary_key")
assert_identical(scaled_key_table$primary_key, c(0, 1), "in-place Min-max scale did not change a data.table key column")
assert_identical(data.table::key(scaled_key_table), NULL, "in-place Min-max scale kept a stale data.table key")
scaled_table <- openwrangler_r_frame_contract$min_max_scale_column_at(
  scale_table,
  1L,
  "primary_key",
  "scaled key"
)
assert_identical(data.table::key(scaled_table), "primary_key", "derived Min-max scale lost a data.table key")
assert_identical(scaled_table$marker, scale_table_before$marker, "derived Min-max scale changed keyed row order")
assert_identical(scale_table, scale_table_before, "Min-max scale mutated its keyed data.table source")
assert_error(
  openwrangler_r_frame_contract$min_max_scale_column_at(
    data.frame(text = c("1", "2"), check.names = FALSE),
    1L,
    "text"
  ),
  "requires a numeric R column"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    wide_scaled,
    nullability_source = scale_capture,
    source_positions = seq_along(scale_frame),
    output_ids = vapply(scale_capture$descriptor$schema, `[[`, character(1L), "id"),
    numeric_transform_positions = 5L
  ),
  "invalid numeric-transform output"
)

datetime_frame <- data.frame(
  duplicate = as.Date(c("2026-01-02", NA, "2026-07-04")),
  duplicate = as.POSIXct(
    c("2026-01-02 03:04:05", NA, "2026-07-04 15:06:07"),
    tz = "Europe/Berlin"
  ),
  marker = c("winter", "missing", "summer"),
  check.names = FALSE,
  row.names = c("datetime-a", "datetime-b", "datetime-c")
)
datetime_before <- unserialize(serialize(datetime_frame, NULL, version = 3L))
datetime_capture <- openwrangler_r_frame_contract$capture_frame(datetime_frame)
formatted_date <- openwrangler_r_frame_contract$format_datetime_column_at(
  datetime_frame,
  1L,
  "duplicate",
  "%Y/%m/%d",
  "formatted date"
)
assert_identical(
  formatted_date$`formatted date`,
  c("2026/01/02", NA_character_, "2026/07/04"),
  "formatDatetime changed Date formatting or missing values"
)
assert_identical(row.names(formatted_date), row.names(datetime_frame), "formatDatetime changed explicit row names")
formatted_date_capture <- openwrangler_r_frame_contract$capture_frame(
  formatted_date,
  nullability_source = datetime_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c("r:c:0", "r:c:1", "r:c:2", "c:step:format-date-contract:0"),
  datetime_format_positions = 4L
)
assert_identical(
  formatted_date_capture$descriptor$schema[[4L]]$id,
  "c:step:format-date-contract:0",
  "formatDatetime lost its derived stable identity"
)
assert_identical(
  formatted_date_capture$descriptor$schema[[4L]]$rawType,
  "character",
  "formatDatetime published the wrong output type"
)
assert_identical(
  formatted_date_capture$descriptor$schema[[4L]]$nullable,
  TRUE,
  "formatDatetime hid a missing output"
)

formatted_instant <- openwrangler_r_frame_contract$format_datetime_column_at(
  datetime_frame,
  2L,
  "duplicate",
  "%Y-%m-%d %H:%M:%S %z"
)
assert_identical(
  formatted_instant[[2L]],
  c("2026-01-02 03:04:05 +0100", NA_character_, "2026-07-04 15:06:07 +0200"),
  "formatDatetime did not honor the POSIXct column timezone"
)
timezone_free_instant <- as.POSIXct("2026-01-02 03:04:05", tz = "UTC")
attr(timezone_free_instant, "tzone") <- NULL
timezone_free_result <- openwrangler_r_frame_contract$format_datetime_column_at(
  data.frame(instant = timezone_free_instant),
  1L,
  "instant",
  "%Y-%m-%d %H:%M:%S %z"
)
assert_identical(
  timezone_free_result$instant,
  "2026-01-02 03:04:05 +0000",
  "formatDatetime did not use UTC for POSIXct without a declared timezone"
)
formatted_instant_capture <- openwrangler_r_frame_contract$capture_frame(
  formatted_instant,
  nullability_source = datetime_capture,
  source_positions = 1:3,
  output_ids = c("r:c:0", "r:c:1", "r:c:2"),
  datetime_format_positions = 2L
)
assert_identical(
  formatted_instant_capture$descriptor$schema[[2L]]$id,
  "r:c:1",
  "in-place formatDatetime changed stable identity"
)
assert_identical(
  formatted_instant_capture$descriptor$schema[[2L]]$rawType,
  "character",
  "in-place formatDatetime retained datetime metadata"
)
assert_identical(datetime_frame, datetime_before, "formatDatetime mutated its source data.frame")
formatted_date$`formatted date`[[1L]] <- "changed"
assert_identical(datetime_frame, datetime_before, "a formatDatetime result shared storage with its source")

assert_datetime_format_isolated_from_global_methods <- function() {
  method_names <- c("format.Date", "format.POSIXct")
  existing_methods <- lapply(method_names, function(name) {
    if (exists(name, envir = .GlobalEnv, inherits = FALSE)) {
      list(exists = TRUE, value = get(name, envir = .GlobalEnv, inherits = FALSE))
    } else {
      list(exists = FALSE, value = NULL)
    }
  })
  on.exit({
    for (index in seq_along(method_names)) {
      name <- method_names[[index]]
      existing <- existing_methods[[index]]
      if (isTRUE(existing$exists)) {
        assign(name, existing$value, envir = .GlobalEnv)
      } else if (exists(name, envir = .GlobalEnv, inherits = FALSE)) {
        rm(list = name, envir = .GlobalEnv)
      }
    }
  }, add = TRUE)

  calls <- new.env(parent = emptyenv())
  calls$date <- 0L
  calls$datetime <- 0L
  assign(
    "format.Date",
    function(x, format = "", ...) {
      calls$date <- calls$date + 1L
      rep.int(if (identical(format, "%Y-%m-%d")) "2026-01-01" else "HIJACKED-DATE", length(x))
    },
    envir = .GlobalEnv
  )
  assign(
    "format.POSIXct",
    function(x, format = "", ...) {
      calls$datetime <- calls$datetime + 1L
      rep.int(
        if (identical(format, "%Y-%m-%dT%H:%M:%OS6")) {
          "2026-01-01T00:00:00.000000"
        } else {
          "HIJACKED-DATETIME"
        },
        length(x)
      )
    },
    envir = .GlobalEnv
  )

  source <- data.frame(
    day = as.Date(c("2026-01-01", NA)),
    instant = as.POSIXct(c("2026-01-01 02:03:04", NA), tz = "UTC"),
    check.names = FALSE
  )
  source_before <- serialize(source, NULL, version = 3L)
  date_result <- openwrangler_r_frame_contract$format_datetime_column_at(
    source,
    1L,
    "day",
    "%Y%m%d",
    "date text"
  )
  datetime_result <- openwrangler_r_frame_contract$format_datetime_column_at(
    source,
    2L,
    "instant",
    "%Y%m%d-%H%M%S",
    "datetime text"
  )

  assert_identical(
    date_result$`date text`,
    c("20260101", NA_character_),
    "formatDatetime used a caller format.Date override"
  )
  assert_identical(
    datetime_result$`datetime text`,
    c("20260101-020304", NA_character_),
    "formatDatetime used a caller format.POSIXct override"
  )
  assert_identical(calls$date, 0L, "formatDatetime dispatched to a caller format.Date override")
  assert_identical(calls$datetime, 0L, "formatDatetime dispatched to a caller format.POSIXct override")
  assert_identical(
    serialize(source, NULL, version = 3L),
    source_before,
    "caller-isolated formatDatetime mutated its source"
  )
}
assert_datetime_format_isolated_from_global_methods()

# Format Datetime has no aggregate output cap; each value keeps the 8 KiB text limit.
datetime_output_format <- paste(rep("%Y%m%d", 127L), collapse = "")
datetime_output_rows <- 65537L
datetime_output_source <- data.frame(day = rep(as.Date("2026-01-01"), datetime_output_rows), check.names = FALSE)
datetime_output_result <- openwrangler_r_frame_contract$format_datetime_column_at(
  datetime_output_source,
  1L,
  "day",
  datetime_output_format,
  "formatted"
)
assert_identical(
  unique(datetime_output_result$formatted),
  format(as.Date("2026-01-01"), format = datetime_output_format),
  "formatDatetime refused or changed a large repeated output"
)
rm(datetime_output_result, datetime_output_source)

datetime_flavors <- list(
  data.frame(when = as.Date(c("2026-01-01", "2026-01-02")), marker = c("a", "b")),
  tibble::tibble(when = as.Date(c("2026-01-01", "2026-01-02")), marker = c("a", "b")),
  collapse::qDF(data.frame(when = as.Date(c("2026-01-01", "2026-01-02")), marker = c("a", "b"))),
  collapse::qTBL(data.frame(when = as.Date(c("2026-01-01", "2026-01-02")), marker = c("a", "b"))),
  collapse::qDT(data.frame(when = as.Date(c("2026-01-01", "2026-01-02")), marker = c("a", "b")))
)
for (source in datetime_flavors) {
  source_before <- if (inherits(source, "data.table")) data.table::copy(source) else unserialize(serialize(source, NULL, version = 3L))
  result <- openwrangler_r_frame_contract$format_datetime_column_at(
    source,
    1L,
    "when",
    "%Y%m%d",
    "day key"
  )
  assert_identical(class(result), class(source), "formatDatetime changed the R dataframe flavor")
  assert_identical(result$`day key`, c("20260101", "20260102"), "formatDatetime changed a flavor result")
  assert_identical(result$marker, source$marker, "formatDatetime changed flavor-specific row order")
  assert_identical(source, source_before, "formatDatetime mutated a flavor-specific source")
}

datetime_table <- data.table::data.table(
  `primary key` = as.Date(c("2026-01-02", "2026-01-01")),
  instant = as.POSIXct(c("2026-01-02 12:00:00", "2026-01-01 12:00:00"), tz = "UTC"),
  check.names = FALSE
)
data.table::setkeyv(datetime_table, "primary key")
datetime_table_before <- data.table::copy(datetime_table)
datetime_table_key <- openwrangler_r_frame_contract$format_datetime_column_at(datetime_table, 1L, "primary key", "%Y%m%d")
assert_identical(datetime_table_key$`primary key`, c("20260101", "20260102"), "in-place formatDatetime did not change a key column")
assert_identical(data.table::key(datetime_table_key), NULL, "in-place formatDatetime kept a stale data.table key")
datetime_table_derived <- openwrangler_r_frame_contract$format_datetime_column_at(
  datetime_table,
  1L,
  "primary key",
  "%Y%m%d",
  "formatted key"
)
datetime_table_in_place <- openwrangler_r_frame_contract$format_datetime_column_at(
  datetime_table,
  2L,
  "instant",
  "%H:%M"
)
assert_identical(data.table::key(datetime_table_derived), "primary key", "derived formatDatetime lost a data.table key")
assert_identical(data.table::key(datetime_table_in_place), "primary key", "formatDatetime changed an unaffected data.table key")
assert_identical(datetime_table, datetime_table_before, "formatDatetime mutated its keyed data.table source")

assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    data.frame(value = 1), 1L, "value", "%Y"
  ),
  "Date, POSIXct or clock timestamp"
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    data.frame(value = as.Date("2026-01-01")), 1L, "value", ""
  ),
  "non-empty string"
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    datetime_frame, 1L, "duplicate", "%Y", "marker"
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    datetime_frame,
    1L,
    "duplicate",
    "%Y",
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_datetime"
  ),
  "reserved-column-name"
)
datetime_limit_frame <- formula_limit_frame
datetime_limit_frame[[1L]] <- as.Date("2026-01-01")
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    datetime_limit_frame, 1L, "column 1", "%Y", "overflow column"
  ),
  "column limit"
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    data.frame(value = as.Date("2026-01-01")),
    1L,
    "value",
    strrep("%Y", 2050L),
    "oversized"
  ),
  "could not apply"
)
nonfinite_datetime <- data.frame(
  value = structure(Inf, class = c("POSIXct", "POSIXt"), tzone = "UTC"),
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    nonfinite_datetime, 1L, "value", "%Y"
  ),
  "non-finite"
)
fractional_datetime_date <- data.frame(
  value = structure(c(0, 0.5), class = "Date"),
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    fractional_datetime_date, 1L, "value", "%Y-%m-%d", "formatted"
  ),
  "fractional Date"
)
out_of_range_datetime_date <- data.frame(
  value = structure(c(0, 1e7), class = "Date"),
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$format_datetime_column_at(
    out_of_range_datetime_date, 1L, "value", "%Y-%m-%d", "formatted"
  ),
  "supported ISO date range"
)
invalid_datetime_capture <- datetime_frame
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    invalid_datetime_capture,
    nullability_source = datetime_capture,
    source_positions = 1:3,
    output_ids = c("r:c:0", "r:c:1", "r:c:2"),
    datetime_format_positions = 2L
  ),
  "invalid datetime-format output"
)

source("r/tests/frame_contract/datetime-toolbox.R", local = TRUE)

}))
