run_frame_contract_case("cast-and-structure", local({

cast_cases <- list(
  list(
    dtype = "string",
    input = factor(c("BETA", NA, "ALPHA"), levels = c("ALPHA", "BETA")),
    expected = c("BETA", NA_character_, "ALPHA")
  ),
  list(
    dtype = "integer",
    input = c("1", " -2 ", "2147483648", "1.9", "bad"),
    expected = c(1L, -2L, NA_integer_, NA_integer_, NA_integer_)
  ),
  list(
    dtype = "float",
    input = c("1.5", "Inf", "NaN", "bad"),
    expected = c(1.5, NA_real_, NA_real_, NA_real_)
  ),
  list(
    dtype = "boolean",
    input = factor(c("TRUE", "false", "T", "not-a-bool")),
    expected = c(TRUE, FALSE, NA, NA)
  ),
  list(
    dtype = "date",
    input = c("2026-01-02", "2026/01/03", "2026-02-30", NA_character_),
    expected = as.Date(c("2026-01-02", NA, NA, NA))
  ),
  list(
    dtype = "datetime",
    input = c("2026-01-02", "2026-01-02 03:04:05.125", "bad", NA_character_),
    expected = as.POSIXct(
      c("2026-01-02 00:00:00", "2026-01-02 03:04:05.125", NA, NA),
      tz = "UTC"
    )
  ),
  list(
    dtype = "datetime", inputFormat = "DD/MM/YYYY",
    input = c("29/02/2024", "31/12/2026", "02/03/2026", "29/02/2023", "31/04/2026", "01/13/2026", "2/03/2026", "02/03/0000", "02/03/2026\n", "", NA_character_, "０2/03/2026"),
    expected = as.POSIXct(c(1709164800, 1798675200, 1772409600, rep(NA_real_, 9L)), origin = "1970-01-01", tz = "UTC")
  ),
  list(
    dtype = "datetime", inputFormat = "MM/DD/YYYY",
    input = c("02/29/2024", "12/31/2026", "02/03/2026", "02/29/2023", "04/31/2026", "13/01/2026", "2/03/2026", "02/03/0000", "02/03/2026\n", "", NA_character_, "０2/03/2026"),
    expected = as.POSIXct(c(1709164800, 1798675200, 1770076800, rep(NA_real_, 9L)), origin = "1970-01-01", tz = "UTC")
  ),
  list(
    dtype = "datetime", inputFormat = "YYYY-MM-DD",
    input = c("2024-02-29", "2026-12-31", "2026-03-02", "2023-02-29", "2026-04-31", "2026-13-01", "2026-3-02", "0000-03-02", "2026-03-02\n", "", NA_character_, "2026-03-０2"),
    expected = as.POSIXct(c(1709164800, 1798675200, 1772409600, rep(NA_real_, 9L)), origin = "1970-01-01", tz = "UTC")
  ),
  list(
    dtype = "datetime", inputFormat = "DD/MM/YYYY", input = character(),
    expected = as.POSIXct(numeric(), origin = "1970-01-01", tz = "UTC")
  ),
  list(
    dtype = "datetime", inputFormat = "DD/MM/YYYY", input = c(NA_character_, NA_character_),
    expected = as.POSIXct(c(NA_real_, NA_real_), origin = "1970-01-01", tz = "UTC")
  )
)

for (case in cast_cases) {
  source <- data.frame(value = case$input, check.names = FALSE)
  source_before <- unserialize(serialize(source, NULL, version = 3L))
  source_capture <- openwrangler_r_frame_contract$capture_frame(source)
  result <- openwrangler_r_frame_contract$cast_column_at(
    source,
    1L,
    "value",
    case$dtype,
    case$inputFormat
  )
  result_capture <- openwrangler_r_frame_contract$capture_frame(
    result,
    nullability_source = source_capture,
    source_positions = 1L,
    cast_positions = 1L,
    cast_dtypes = case$dtype
  )
  assert_identical(result[[1L]], case$expected, sprintf("castColumn returned the wrong %s values", case$dtype))
  assert_identical(
    result_capture$descriptor$schema[[1L]]$id,
    "r:c:0",
    sprintf("castColumn changed the stable %s identity", case$dtype)
  )
  assert_identical(
    result_capture$descriptor$schema[[1L]]$nullable,
    source_capture$descriptor$schema[[1L]]$nullable || anyNA(case$expected),
    sprintf("castColumn returned the wrong %s nullability", case$dtype)
  )
  assert_identical(source, source_before, sprintf("castColumn mutated its %s source", case$dtype))
}

for (input in list(integer(), c(NA_integer_, NA_integer_), factor(character()), factor(c(NA, NA)),
  as.Date(character()), as.POSIXct(c(NA_real_, NA_real_), origin = "1970-01-01", tz = "UTC"))) {
  assert_error(openwrangler_r_frame_contract$cast_column_at(
    data.frame(value = input), 1L, "value", "datetime", "DD/MM/YYYY"
  ), "character source")
}
for (bad_format in list("%d/%m/%Y", "", NA_character_, c("DD/MM/YYYY", "MM/DD/YYYY"))) {
  assert_error(openwrangler_r_frame_contract$cast_column_at(
    data.frame(value = "29/02/2024"), 1L, "value", "datetime", bad_format
  ), "inputFormat")
}
assert_error(openwrangler_r_frame_contract$cast_column_at(
  data.frame(value = "29/02/2024"), 1L, "value", "date", "DD/MM/YYYY"
), "inputFormat")
assert_error(openwrangler_r_frame_contract$cast_column_at(
  data.frame(value = paste(rep("x", 8193L), collapse = "")), 1L, "value", "datetime", "DD/MM/YYYY"
), "exceeds")

fixed_table <- data.table::data.table(primary_key = c(2L, 1L), value = c("31/12/2026", "29/02/2024"))
data.table::setkey(fixed_table, primary_key)
fixed_before <- data.table::copy(fixed_table)
fixed_result <- openwrangler_r_frame_contract$cast_column_at(fixed_table, 2L, "value", "datetime", "DD/MM/YYYY")
assert_identical(data.table::key(fixed_result), "primary_key", "fixed-layout Cast lost the retained key")
assert_identical(fixed_result$primary_key, fixed_before$primary_key, "fixed-layout Cast changed row order")
assert_identical(as.double(fixed_result$value), c(1709164800, 1798675200), "fixed-layout Cast changed keyed-frame values")
assert_identical(fixed_table, fixed_before, "fixed-layout Cast mutated its source")
fixed_keyed <- data.table::copy(fixed_table)
data.table::setkeyv(fixed_keyed, c("primary_key", "value"))
fixed_keyed_before <- data.table::copy(fixed_keyed)
fixed_keyed_result <- openwrangler_r_frame_contract$cast_column_at(fixed_keyed, 2L, "value", "datetime", "DD/MM/YYYY")
assert_identical(as.double(fixed_keyed_result$value), c(1709164800, 1798675200), "Cast changed a key column wrongly")
assert_identical(data.table::key(fixed_keyed_result), "primary_key", "Cast did not keep the key columns before the cast key")
assert_identical(fixed_keyed, fixed_keyed_before, "fixed-layout Cast mutated its keyed source")

cast_nonnullable_source <- data.frame(value = c("1", "2"), check.names = FALSE)
cast_nonnullable_capture <- openwrangler_r_frame_contract$capture_frame(cast_nonnullable_source)
cast_nonnullable_result <- openwrangler_r_frame_contract$cast_column_at(
  cast_nonnullable_source,
  1L,
  "value",
  "integer"
)
cast_nonnullable_result_capture <- openwrangler_r_frame_contract$capture_frame(
  cast_nonnullable_result,
  nullability_source = cast_nonnullable_capture,
  source_positions = 1L,
  cast_positions = 1L,
  cast_dtypes = "integer"
)
assert_identical(
  cast_nonnullable_result_capture$descriptor$schema[[1L]]$nullable,
  FALSE,
  "a valid non-nullable cast became nullable"
)
cast_nonnullable_result$value[[1L]] <- 99L
assert_identical(cast_nonnullable_source$value[[1L]], "1", "a cast result shared storage with its source")

local({
  seconds <- c(
    (2^51 - 1) / 1e6, -(2^51 - 1) / 1e6,
    -5.000000000000001e-7, -5e-7, -4.999999999999999e-7,
    -0.0000001, 59.9999998, 1704067199.9999998, NA_real_
  )
  expected <- c(
    "2041-05-10T11:56:53.685247+00:00", "1898-08-23T12:03:06.314753+00:00",
    "1969-12-31T23:59:59.999999+00:00", "1970-01-01T00:00:00+00:00",
    "1970-01-01T00:00:00+00:00", "1970-01-01T00:00:00+00:00",
    "1970-01-01T00:01:00+00:00", "2024-01-01T00:00:00+00:00", NA_character_
  )
  cast_expected <- c(
    "2041-05-10T11:56:53.685247Z", "1898-08-23T12:03:06.314753Z",
    "1969-12-31T23:59:59.999999Z", "1970-01-01T00:00:00.000000Z",
    "1970-01-01T00:00:00.000000Z", "1970-01-01T00:00:00.000000Z",
    "1970-01-01T00:01:00.000000Z", "2024-01-01T00:00:00.000000Z", NA_character_
  )
  frame <- data.frame(instant = structure(seconds, class = c("POSIXct", "POSIXt"), tzone = "UTC"))
  before <- serialize(frame, NULL, version = 3L)
  old_options <- options(OutDec = ",", digits.secs = 2L)
  on.exit(options(old_options), add = TRUE)
  capture <- openwrangler_r_frame_contract$capture_frame(frame)
  page <- openwrangler_r_frame_contract$materialize_page(capture)
  actual <- vapply(page$page$rows, function(row) {
    if (row$values[[1L]]$isNull) NA_character_ else row$values[[1L]]$display
  }, character(1L))
  assert_identical(actual, expected, "default POSIXct text truncated instead of rounding to microseconds")
  raw <- vapply(page$page$rows, function(row) {
    if (row$values[[1L]]$isNull) NA_real_ else as.double(row$values[[1L]]$raw)
  }, double(1L))
  assert_identical(raw, seconds, "datetime display rounding changed raw selection values")
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(list(id = "r:c:0", name = "instant")))[[1L]]
  assert_identical(summary$visualization$min, expected[[2L]], "datetime profile minimum did not use rounded text")
  assert_identical(summary$visualization$max, expected[[1L]], "datetime profile maximum did not use rounded text")
  text <- openwrangler_r_frame_contract$cast_column_at(frame, 1L, "instant", "string")$instant
  assert_identical(text, cast_expected, "datetime Cast did not use rounded UTC text")
  empty <- openwrangler_r_frame_contract$cast_column_at(frame[FALSE, , drop = FALSE], 1L, "instant", "string")
  assert_identical(empty$instant, character(), "empty datetime Cast changed its output type")
  nonfinite <- data.frame(instant = structure(c(Inf, -Inf, NaN, NA_real_), class = c("POSIXct", "POSIXt"), tzone = "UTC"))
  assert_identical(openwrangler_r_frame_contract$cast_column_at(nonfinite, 1L, "instant", "string")$instant,
    c("Inf", "-Inf", "NaN", NA_character_), "datetime Cast changed native nonfinite string tokens")
  assert_identical(serialize(frame, NULL, version = 3L), before, "datetime formatting changed source storage or metadata")

  zones <- list(
    list(timezone = "Europe/Berlin", seconds = c(1711846799.9999998, 1729990799.9999998),
      expected = c("2024-03-31T03:00:00+02:00", "2024-10-27T02:00:00+01:00")),
    list(timezone = "Europe/Paris", seconds = -2208988800 + 0.123456,
      expected = "1900-01-01T00:09:21.123456+00:09:21"),
    list(timezone = "", seconds = 59.9999998, expected = "1970-01-01T00:01:00+00:00"),
    list(timezone = NULL, seconds = 59.9999998, expected = "1970-01-01T00:01:00+00:00")
  )
  for (case in zones) {
    instant <- structure(case$seconds, class = c("POSIXct", "POSIXt"))
    attr(instant, "tzone") <- case$timezone
    page <- openwrangler_r_frame_contract$materialize_page(openwrangler_r_frame_contract$capture_frame(data.frame(instant = instant)))
    assert_identical(vapply(page$page$rows, function(row) row$values[[1L]]$display, character(1L)),
      case$expected, "rounded datetime display lost timezone carry or UTC fallback")
  }
  explicit <- openwrangler_r_frame_contract$format_datetime_column_at(frame, 1L, "instant", "%OS6")
  assert_identical(explicit$instant, base::format.POSIXct(frame$instant, "%OS6", tz = "UTC"),
    "explicit datetime formats no longer follow native R formatting")
})

cast_datetime_source <- data.frame(
  instant = as.POSIXct(c("2026-01-02 03:04:05", NA), tz = "Europe/Berlin"),
  check.names = FALSE
)
cast_datetime_string <- openwrangler_r_frame_contract$cast_column_at(
  cast_datetime_source,
  1L,
  "instant",
  "string"
)
assert_identical(
  cast_datetime_string$instant,
  c("2026-01-02T02:04:05.000000Z", NA_character_),
  "castColumn did not format POSIXct values as explicit UTC ISO text"
)

cast_ancient_text <- data.frame(
  date = c("2024-02-29", "0001-01-01", "0000-01-01"),
  datetime = c("2024-02-29T12:00:00Z", "0001-01-01T00:00:00Z", "0000-01-01T00:00:00Z"),
  check.names = FALSE
)
cast_ancient_date <- openwrangler_r_frame_contract$cast_column_at(
  cast_ancient_text,
  1L,
  "date",
  "date"
)
cast_ancient_datetime <- openwrangler_r_frame_contract$cast_column_at(
  cast_ancient_text,
  2L,
  "datetime",
  "datetime"
)
cast_ancient_date_expected <- as.Date(c("2024-02-29", "0001-01-01", NA))
cast_ancient_datetime_expected <- as.POSIXct(c("2024-02-29 12:00:00", "0001-01-01 00:00:00", NA), tz = "UTC")
assert_identical(
  cast_ancient_date$date,
  cast_ancient_date_expected,
  "castColumn created a Date that the page contract cannot encode"
)
assert_identical(
  cast_ancient_datetime$datetime,
  cast_ancient_datetime_expected,
  "castColumn created a POSIXct value that the page contract cannot encode"
)
invisible(openwrangler_r_frame_contract$capture_frame(cast_ancient_date))
invisible(openwrangler_r_frame_contract$capture_frame(cast_ancient_datetime))

cast_fixed_ancient <- openwrangler_r_frame_contract$cast_column_at(
  cast_ancient_text, 1L, "date", "datetime", "YYYY-MM-DD"
)
cast_fixed_ancient_expected <- as.POSIXct(cast_ancient_date_expected, tz = "UTC")
assert_identical(cast_fixed_ancient$date, cast_fixed_ancient_expected, "fixed-layout Cast bypassed native temporal capacity")
invisible(openwrangler_r_frame_contract$capture_frame(cast_fixed_ancient))

cast_ancient_posix <- data.frame(
  instant = as.POSIXct(c("2024-02-29 12:00:00", "0001-01-01 00:00:00"), tz = "UTC"),
  check.names = FALSE
)
cast_ancient_posix_date <- openwrangler_r_frame_contract$cast_column_at(
  cast_ancient_posix,
  1L,
  "instant",
  "date"
)
cast_ancient_posix_date_expected <- as.Date(cast_ancient_posix$instant, tz = "UTC")
assert_identical(
  cast_ancient_posix_date$instant,
  cast_ancient_posix_date_expected,
  "POSIXct-to-Date cast created a value that the page contract cannot encode"
)
invisible(openwrangler_r_frame_contract$capture_frame(cast_ancient_posix_date))

cast_wide <- data.frame(
  wide = bit64::as.integer64(c("9223372036854775806", "-9223372036854775807", NA)),
  check.names = FALSE
)
cast_wide_before <- unserialize(serialize(cast_wide, NULL, version = 3L))
cast_wide_integer <- openwrangler_r_frame_contract$cast_column_at(
  cast_wide,
  1L,
  "wide",
  "integer"
)
cast_wide_string <- openwrangler_r_frame_contract$cast_column_at(
  cast_wide,
  1L,
  "wide",
  "string"
)
assert_identical(cast_wide_integer$wide, cast_wide$wide, "integer64 cast to integer lost precision")
assert_identical(
  cast_wide_string$wide,
  c("9223372036854775806", "-9223372036854775807", NA_character_),
  "integer64 cast to string lost precision"
)
assert_identical(
  openwrangler_r_frame_contract$cast_column_at(cast_wide, 1L, "wide", "float")$wide,
  c(9223372036854775806, -9223372036854775807, NA_real_),
  "integer64 cast to float changed values"
)
assert_identical(
  openwrangler_r_frame_contract$cast_column_at(cast_wide, 1L, "wide", "boolean")$wide,
  c(TRUE, TRUE, NA),
  "integer64 cast to boolean changed values"
)
for (dtype in c("date", "datetime")) {
  assert_error(
    openwrangler_r_frame_contract$cast_column_at(cast_wide, 1L, "wide", dtype),
    "Convert type cannot turn Integer values into"
  )
}
assert_identical(cast_wide, cast_wide_before, "integer64 casts mutated their source")

for (case in convert_type_r_cases) {
  expected <- convert_type_values(case$expected, case$target)
  for (input in convert_type_r_inputs(case)) {
    assert_identical(
      openwrangler_r_frame_contract$cast_column_at(data.frame(value = input), 1L, "value", case$target)$value,
      expected,
      sprintf("%s %s to %s broke the shared Convert Type contract", class(input)[[1L]], case$source, case$target)
    )
  }
}

cast_matrix_sources <- list(
  logical = c(TRUE, FALSE, NA),
  integer = c(1L, 0L, NA_integer_),
  double = c(1.5, 0, NA_real_),
  character = c("1", "TRUE", "2026-01-02"),
  factor = factor(c("1", "TRUE", "2026-01-02")),
  date = as.Date(c("2026-01-01", "2026-01-02", NA)),
  datetime = as.POSIXct(c("2026-01-01", "2026-01-02", NA), tz = "Europe/Berlin"),
  difftime = as.difftime(c(1, 0, NA), units = "hours"),
  integer64 = bit64::as.integer64(c("1", "0", NA))
)
cast_matrix_types <- c(
  logical = "boolean", integer = "integer", double = "float", character = "string", factor = "string",
  date = "date", datetime = "datetime", difftime = "duration", integer64 = "integer"
)
for (dtype in names(convert_type_contract$targets)) {
  for (source_kind in names(cast_matrix_sources)) {
    source <- data.frame(value = cast_matrix_sources[[source_kind]], check.names = FALSE)
    expression <- quote(openwrangler_r_frame_contract$cast_column_at(
      source,
      1L,
      "value",
      dtype
    ))
    if (cast_matrix_types[[source_kind]] %in% unlist(convert_type_contract$targets[[dtype]])) {
      result <- eval(expression)
      assert_true(is.data.frame(result), sprintf("%s to %s cast did not return a dataframe", source_kind, dtype))
    } else {
      assert_error(eval(expression), "Convert type cannot turn")
    }
  }
}

cast_tibble <- tibble::tibble(id = 1:3, value = factor(c("7", "bad", NA)))
cast_tibble_before <- unserialize(serialize(cast_tibble, NULL, version = 3L))
cast_tibble_result <- openwrangler_r_frame_contract$cast_column_at(
  cast_tibble,
  2L,
  "value",
  "integer"
)
assert_identical(class(cast_tibble_result), c("tbl_df", "tbl", "data.frame"), "castColumn changed tibble class")
assert_identical(cast_tibble_result$value, c(7L, NA_integer_, NA_integer_), "tibble cast used factor codes")
assert_identical(cast_tibble, cast_tibble_before, "castColumn mutated its source tibble")

cast_table <- data.table::data.table(
  primary_key = c(2L, 1L),
  value = c("2", "bad"),
  row_marker = c("row-b", "row-a")
)
data.table::setkey(cast_table, primary_key)
cast_table_before <- data.table::copy(cast_table)
cast_table_result <- openwrangler_r_frame_contract$cast_column_at(
  cast_table,
  2L,
  "value",
  "integer"
)
assert_identical(data.table::key(cast_table_result), "primary_key", "castColumn changed a retained data.table key")
assert_identical(cast_table_result$row_marker, cast_table_before$row_marker, "castColumn changed data.table row order")
assert_identical(cast_table_result$value, c(NA_integer_, 2L), "castColumn changed non-key data.table values")
for (library in c("base", "dplyr", "data.table", "collapse")) {
  cast_key_result <- openwrangler_r_frame_contract$cast_column_at(cast_table, 1L, "primary_key", "string", library = library)
  assert_identical(cast_key_result$primary_key, c("1", "2"), paste(library, "castColumn did not convert a key column"))
  assert_identical(data.table::key(cast_key_result), NULL, paste(library, "castColumn kept a stale data.table key"))
}
assert_identical(cast_table, cast_table_before, "castColumn mutated its source data.table")

assert_error(
  openwrangler_r_frame_contract$cast_column_at(
    data.frame(value = 1L),
    1L,
    "value",
    "decimal"
  ),
  "dtype must be one of"
)
assert_error(
  openwrangler_r_frame_contract$cast_column_at(
    data.frame(value = 1L),
    1L,
    "wrong",
    "float"
  ),
  "stale-column"
)

drop_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  `non syntactic` = as.Date(c("2026-02-01", "2026-02-02")),
  keep = c("alpha", NA_character_),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
drop_before <- unserialize(serialize(drop_frame, NULL, version = 3L))
drop_capture <- openwrangler_r_frame_contract$capture_frame(drop_frame)
dropped_frame <- openwrangler_r_frame_contract$drop_columns_at(
  drop_frame,
  2L,
  "duplicate"
)
dropped_capture <- openwrangler_r_frame_contract$capture_frame(
  dropped_frame,
  nullability_source = drop_capture,
  source_positions = c(1L, 3L, 4L)
)
assert_identical(class(dropped_frame), "data.frame", "dropping changed the base data.frame class")
assert_identical(
  names(dropped_frame),
  c("duplicate", "non syntactic", "keep"),
  "dropping did not target the exact duplicate column"
)
assert_identical(row.names(dropped_frame), row.names(drop_frame), "dropping changed explicit row names")
assert_identical(
  attributes(dropped_frame[[2L]]),
  attributes(drop_frame[[3L]]),
  "dropping changed retained column attributes"
)
assert_identical(
  vapply(dropped_capture$descriptor$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:2", "r:c:3"),
  "dropping renumbered retained column identities"
)
assert_identical(
  vapply(dropped_capture$descriptor$schema, `[[`, integer(1L), "position"),
  0:2,
  "dropping did not reindex public column positions"
)
assert_identical(
  vapply(dropped_capture$descriptor$schema, `[[`, logical(1L), "nullable"),
  vapply(drop_capture$descriptor$schema[c(1L, 3L, 4L)], `[[`, logical(1L), "nullable"),
  "dropping changed retained nullability"
)
assert_identical(drop_frame, drop_before, "dropping mutated the source data.frame")
dropped_frame[[1L]][1L] <- 99L
assert_identical(drop_frame[[1L]][1L], 1L, "the dropped data.frame shared column storage with its source")

kept_duplicates <- openwrangler_r_frame_contract$drop_columns_at(
  drop_frame,
  3L,
  "non syntactic"
)
assert_identical(
  names(kept_duplicates),
  c("duplicate", "duplicate", "keep"),
  "dropping repaired surviving duplicate names"
)

drop_tibble <- tibble::as_tibble(drop_frame, .name_repair = "minimal")
drop_tibble_before <- unserialize(serialize(drop_tibble, NULL, version = 3L))
dropped_tibble <- openwrangler_r_frame_contract$drop_columns_at(
  drop_tibble,
  2L,
  "duplicate"
)
assert_identical(
  class(dropped_tibble),
  c("tbl_df", "tbl", "data.frame"),
  "dropping changed the tibble class"
)
assert_identical(
  names(dropped_tibble),
  c("duplicate", "non syntactic", "keep"),
  "tibble dropping did not target the exact duplicate column"
)
assert_identical(drop_tibble, drop_tibble_before, "dropping mutated the source tibble")

drop_table <- data.table::data.table(k1 = c(1L, 1L), k2 = c(1L, 2L), value = c("a", "b"), other = 3:4)
data.table::setkey(drop_table, k1, k2)
drop_table_before <- data.table::copy(drop_table)
drop_table_capture <- openwrangler_r_frame_contract$capture_frame(drop_table)
drop_table_non_key <- openwrangler_r_frame_contract$drop_columns_at(
  drop_table,
  4L,
  "other"
)
drop_table_non_key_capture <- openwrangler_r_frame_contract$capture_frame(
  drop_table_non_key,
  nullability_source = drop_table_capture,
  source_positions = c(1L, 2L, 3L)
)
assert_identical(data.table::key(drop_table_non_key), c("k1", "k2"), "dropping a non-key changed the data.table key")
assert_identical(
  drop_table_non_key_capture$descriptor$frameSemantics$keyColumnIds,
  I(c("r:c:0", "r:c:1")),
  "dropping a non-key changed stable data.table key identities"
)
drop_table_trailing_key <- openwrangler_r_frame_contract$drop_columns_at(
  drop_table,
  2L,
  "k2"
)
drop_table_trailing_capture <- openwrangler_r_frame_contract$capture_frame(
  drop_table_trailing_key,
  nullability_source = drop_table_capture,
  source_positions = c(1L, 3L, 4L)
)
assert_identical(data.table::key(drop_table_trailing_key), "k1", "dropping a trailing key did not retain its key prefix")
assert_identical(
  drop_table_trailing_capture$descriptor$frameSemantics$keyColumnIds,
  I("r:c:0"),
  "dropping a trailing key changed the retained key identity"
)
drop_table_leading_key <- openwrangler_r_frame_contract$drop_columns_at(
  drop_table,
  1L,
  "k1"
)
assert_identical(data.table::key(drop_table_leading_key), NULL, "dropping the first key did not clear the data.table key")
assert_true(identical(drop_table, drop_table_before), "dropping mutated the source data.table")

assert_error(
  openwrangler_r_frame_contract$drop_columns_at(
    drop_frame,
    c(2L, 2L),
    c("duplicate", "duplicate")
  ),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$drop_columns_at(drop_frame, 1L, "wrong"),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$drop_columns_at(
    drop_frame,
    seq_len(ncol(drop_frame)),
    names(drop_frame)
  ),
  "dropColumns must leave at least one visible column"
)
assert_identical(drop_frame, drop_before, "a failed drop mutated its source")

select_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  `non syntactic` = as.Date(c("2026-04-01", "2026-04-02")),
  keep = c("alpha", NA_character_),
  remove = c(TRUE, FALSE),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
select_before <- unserialize(serialize(select_frame, NULL, version = 3L))
select_capture <- openwrangler_r_frame_contract$capture_frame(select_frame)
select_positions <- c(4L, 2L, 1L, 3L)
select_names <- c("keep", "duplicate", "duplicate", "non syntactic")
selected_frame <- openwrangler_r_frame_contract$select_columns_at(select_frame, select_positions, select_names)
selected_capture <- openwrangler_r_frame_contract$capture_frame(
  selected_frame,
  nullability_source = select_capture,
  source_positions = c(4L, 2L, 1L, 3L)
)
assert_identical(class(selected_frame), "data.frame", "selecting changed the base data.frame class")
assert_identical(
  names(selected_frame),
  c("keep", "duplicate", "duplicate", "non syntactic"),
  "selecting did not retain user order and exact names"
)
assert_identical(row.names(selected_frame), row.names(select_frame), "selecting changed explicit row names")
assert_identical(
  attributes(selected_frame[[4L]]),
  attributes(select_frame[[3L]]),
  "selecting changed retained column attributes"
)
assert_identical(
  vapply(selected_capture$descriptor$schema, `[[`, character(1L), "id"),
  c("r:c:3", "r:c:1", "r:c:0", "r:c:2"),
  "selecting renumbered retained column identities"
)
assert_identical(
  vapply(selected_capture$descriptor$schema, `[[`, integer(1L), "position"),
  0:3,
  "selecting did not reindex public column positions"
)
assert_identical(
  vapply(selected_capture$descriptor$schema, `[[`, logical(1L), "nullable"),
  vapply(select_capture$descriptor$schema[c(4L, 2L, 1L, 3L)], `[[`, logical(1L), "nullable"),
  "selecting changed retained nullability"
)
assert_identical(select_frame, select_before, "selecting mutated the source data.frame")
selected_frame[[1L]][1L] <- "changed"
assert_identical(select_frame, select_before, "the selected data.frame shared storage with its source")

select_tibble <- tibble::as_tibble(select_frame, .name_repair = "minimal")
select_tibble_before <- unserialize(serialize(select_tibble, NULL, version = 3L))
selected_tibble <- openwrangler_r_frame_contract$select_columns_at(select_tibble, select_positions, select_names)
assert_identical(
  class(selected_tibble),
  c("tbl_df", "tbl", "data.frame"),
  "selecting changed the tibble class"
)
assert_identical(
  names(selected_tibble),
  c("keep", "duplicate", "duplicate", "non syntactic"),
  "tibble selection repaired duplicate or non-syntactic names"
)
assert_identical(select_tibble, select_tibble_before, "selecting mutated the source tibble")

select_table <- data.table::data.table(k1 = c(1L, 1L), k2 = c(1L, 2L), value = c("a", "b"), other = 3:4)
data.table::setkey(select_table, k1, k2)
select_table_before <- data.table::copy(select_table)
select_table_capture <- openwrangler_r_frame_contract$capture_frame(select_table)
select_table_full_key <- openwrangler_r_frame_contract$select_columns_at(
  select_table,
  c(4L, 2L, 1L),
  c("other", "k2", "k1")
)
select_table_full_capture <- openwrangler_r_frame_contract$capture_frame(
  select_table_full_key,
  nullability_source = select_table_capture,
  source_positions = c(4L, 2L, 1L)
)
assert_identical(names(select_table_full_key), c("other", "k2", "k1"), "data.table selection lost user order")
assert_identical(
  data.table::key(select_table_full_key),
  c("k1", "k2"),
  "selecting both key columns did not retain the data.table key"
)
assert_identical(
  select_table_full_capture$descriptor$frameSemantics$keyColumnIds,
  I(c("r:c:0", "r:c:1")),
  "selecting reordered columns changed stable data.table key identities"
)
select_table_prefix <- openwrangler_r_frame_contract$select_columns_at(
  select_table,
  c(4L, 1L),
  c("other", "k1")
)
assert_identical(data.table::key(select_table_prefix), "k1", "selecting a key prefix did not retain it")
select_table_without_prefix <- openwrangler_r_frame_contract$select_columns_at(
  select_table,
  c(2L, 4L),
  c("k2", "other")
)
assert_identical(data.table::key(select_table_without_prefix), NULL, "selecting without the first key retained a stale key")
assert_identical(select_table, select_table_before, "selecting mutated the source data.table")
select_table_full_key[, other := 99L]
assert_identical(select_table, select_table_before, "the selected data.table shared storage with its source")

assert_error(
  openwrangler_r_frame_contract$select_columns_at(
    select_frame,
    c(1L, 1L),
    c("duplicate", "duplicate")
  ),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$select_columns_at(select_frame, 1L, "wrong"),
  "stale-column"
)
private_select_frame <- data.frame(
  `__OPEN_WRANGLER_INTERNAL_ROW_ID_user` = 1L,
  public = 2L,
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$select_columns_at(
    private_select_frame,
    1L,
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_user"
  ),
  "reserved-column-name"
)
assert_error(
  openwrangler_r_frame_contract$drop_columns_at(
    private_select_frame,
    1L,
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_user"
  ),
  "reserved-column-name"
)
assert_identical(select_frame, select_before, "a failed selection mutated its source")

collision_frame <- data.frame(first = 1L, second = 2L)
assert_error(
  openwrangler_r_frame_contract$rename_column_at(
    collision_frame,
    1L,
    "first",
    "second"
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$rename_column_at(
    collision_frame,
    1L,
    "first",
    ""
  ),
  "invalid-column-name"
)
assert_error(
  openwrangler_r_frame_contract$rename_column_at(
    collision_frame,
    1L,
    "second",
    "renamed"
  ),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$rename_column_at(
    collision_frame,
    1L,
    "first",
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_user"
  ),
  "reserved-column-name"
)
private_frame <- data.frame(
  `__open_wrangler_internal_row_id_source` = 1L,
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$rename_column_at(
    private_frame,
    1L,
    "__open_wrangler_internal_row_id_source",
    "public"
  ),
  "reserved-column-name"
)
assert_identical(collision_frame, data.frame(first = 1L, second = 2L), "a failed rename mutated its source")

}))
