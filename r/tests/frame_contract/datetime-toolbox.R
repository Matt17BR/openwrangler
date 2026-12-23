datetime_helpers <- openwrangler_r_frame_contract$datetime_helpers

datetime_utc_instant <- function(text) {
  as.POSIXct(text, tz = "UTC")
}

datetime_zoned_instant <- function(text, timezone) {
  structure(
    as.double(datetime_utc_instant(text)),
    class = c("POSIXct", "POSIXt"),
    tzone = timezone
  )
}

datetime_toolbox_frame <- data.frame(
  day = as.Date(c("2024-01-31", NA, "2024-02-29")),
  moment = structure(
    as.double(datetime_utc_instant(c(
      "2024-03-09 07:30:00.123456",
      NA,
      "2024-11-03 05:30:00.500000"
    ))),
    class = c("POSIXct", "POSIXt"),
    tzone = "America/New_York"
  ),
  naive = structure(
    as.double(datetime_utc_instant(c(
      "2024-01-31 10:30:45.000000",
      NA,
      "2024-02-29 00:00:00.000000"
    ))),
    class = c("POSIXct", "POSIXt"),
    tzone = NULL
  ),
  check.names = FALSE,
  row.names = c("datetime-toolbox-a", "datetime-toolbox-b", "datetime-toolbox-c")
)
datetime_toolbox_before <- unserialize(serialize(datetime_toolbox_frame, NULL, version = 3L))
datetime_toolbox_capture <- openwrangler_r_frame_contract$capture_frame(datetime_toolbox_frame)
datetime_toolbox_ids <- vapply(
  datetime_toolbox_capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE
)

assert_identical(
  datetime_helpers$datetime_part_values(
    as.Date(c("2024-01-01", "2024-01-02", "2024-02-29", "2021-01-01", NA)),
    "weekday"
  ),
  c(1L, 2L, 4L, 5L, NA_integer_),
  "R datetime helpers used non-ISO weekdays"
)
assert_identical(
  datetime_helpers$datetime_part_values(
    as.Date(c("2024-01-01", "2024-02-29", "2021-01-01", NA)),
    "week"
  ),
  c(1L, 9L, 53L, NA_integer_),
  "R datetime helpers used non-ISO weeks"
)
assert_identical(
  datetime_helpers$datetime_part_values(as.Date(c("2024-01-01", "2024-02-29", NA)), "quarter"),
  c(1L, 1L, NA_integer_),
  "R datetime helpers changed quarter values"
)
assert_identical(
  datetime_helpers$datetime_part_values(as.Date("2024-02-29"), "month"),
  2L,
  "R datetime helpers changed month values"
)
assert_identical(
  datetime_helpers$datetime_part_values(as.Date("2024-02-29"), "hour"),
  0L,
  "R datetime helpers did not zero date clock parts"
)
assert_identical(
  datetime_helpers$datetime_part_values(datetime_toolbox_frame$moment, "hour"),
  c(2L, NA_integer_, 1L),
  "R datetime helpers used UTC instead of local wall hours"
)
fall_fold <- datetime_zoned_instant("2024-11-03 05:30:45.000000", "America/New_York")
assert_identical(
  datetime_helpers$datetime_part_values(fall_fold, "hour"),
  1L,
  "R datetime helpers ignored the POSIXct column timezone"
)
clock_moment <- clock::naive_time_parse(
  c("2024-01-31T10:30:45.123456", NA, "2024-03-10T02:30:00"),
  precision = "microsecond"
)
assert_identical(
  datetime_helpers$datetime_part_values(clock_moment, "weekday"),
  c(3L, NA_integer_, 7L),
  "R datetime helpers changed clock weekdays"
)
assert_error(
  datetime_helpers$datetime_part_values(as.Date("2024-01-01"), "century"),
  "unknown part"
)
assert_error(
  datetime_helpers$datetime_part_values(1, "year"),
  "require a Date"
)

truncated_date <- datetime_helpers$truncate_datetime_values(
  as.Date(c("2024-01-31", NA, "2024-02-29")),
  "week"
)
assert_identical(
  truncated_date,
  as.Date(c("2024-01-29", NA, "2024-02-26")),
  "R datetime helpers truncated to the wrong ISO week start"
)
assert_identical(
  datetime_helpers$truncate_datetime_values(as.Date("2024-01-31"), "hour"),
  as.Date("2024-01-31"),
  "R datetime helpers changed a Date when truncating to an hour"
)
truncated_month <- datetime_helpers$truncate_datetime_values(
  as.Date(c("2024-01-31", NA)),
  "year"
)
assert_identical(truncated_month, as.Date(c("2024-01-01", NA)), "R datetime helpers truncated to the wrong year start")

truncated_moment <- datetime_helpers$truncate_datetime_values(datetime_toolbox_frame$moment, "month")
assert_identical(
  as.double(truncated_moment),
  as.double(datetime_utc_instant(c("2024-03-01 05:00:00", NA, "2024-11-01 04:00:00"))),
  "R datetime helpers truncated a zoned month to the wrong instant"
)
assert_identical(attr(truncated_moment, "tzone", exact = TRUE), "America/New_York", "R datetime helpers lost the truncation timezone")
assert_identical(
  as.double(datetime_helpers$truncate_datetime_values(fall_fold, "hour")),
  as.double(datetime_utc_instant("2024-11-03 05:00:00")),
  "R datetime helpers chose the wrong ambiguous hour floor"
)
truncated_clock <- datetime_helpers$truncate_datetime_values(clock_moment, "month")
assert_identical(
  format(truncated_clock),
  c("2024-01-01T00:00:00.000000", NA, "2024-03-01T00:00:00.000000"),
  "R datetime helpers changed clock truncation values"
)
assert_identical(
  attributes(truncated_clock),
  attributes(clock_moment),
  "R datetime helpers changed clock truncation attributes"
)
assert_error(
  datetime_helpers$truncate_datetime_values(as.Date("2024-01-01"), "second"),
  "unknown part"
)

month_end_added <- datetime_helpers$datetime_add_values(as.Date(c("2024-01-31", "2023-01-31")), 1, "month")
assert_identical(month_end_added, as.Date(c("2024-02-29", "2023-02-28")), "R datetime helpers did not clamp month ends")
assert_identical(
  datetime_helpers$datetime_add_values(as.Date("2024-02-29"), 1, "year"),
  as.Date("2025-02-28"),
  "R datetime helpers did not clamp leap-day year addition"
)
assert_identical(
  datetime_helpers$datetime_add_values(as.Date("2024-01-31"), 1, "quarter"),
  as.Date("2024-04-30"),
  "R datetime helpers did not clamp quarter addition"
)
promoted_date <- datetime_helpers$datetime_add_values(as.Date("2024-01-15"), 2, "hour")
assert_identical(class(promoted_date), c("POSIXct", "POSIXt"), "R datetime helpers did not promote a sub-day Date addition")
assert_identical(attr(promoted_date, "tzone", exact = TRUE), NULL, "R datetime helpers added a timezone to a promoted Date")
assert_identical(
  as.double(promoted_date),
  as.double(as.Date("2024-01-15")) * 86400 + 7200,
  "R datetime helpers changed a promoted Date addition value"
)

spring_start <- datetime_zoned_instant("2024-03-09 07:30:00.000000", "America/New_York")
spring_added <- datetime_helpers$datetime_add_values(spring_start, 1, "day")
assert_identical(
  as.double(spring_added),
  as.double(datetime_utc_instant("2024-03-10 07:30:00")),
  "R datetime helpers did not shift a DST gap forward"
)
assert_identical(
  format(spring_added, "%Y-%m-%d %H:%M:%S %Z", tz = "America/New_York"),
  "2024-03-10 03:30:00 EDT",
  "R datetime helpers changed the shifted DST wall time"
)
fall_start <- datetime_zoned_instant("2024-11-02 05:30:00.000000", "America/New_York")
fall_added <- datetime_helpers$datetime_add_values(fall_start, 1, "day")
assert_identical(
  as.double(fall_added),
  as.double(datetime_utc_instant("2024-11-03 05:30:00")),
  "R datetime helpers did not choose the earliest ambiguous fold"
)
clock_added <- datetime_helpers$datetime_add_values(clock_moment, 1, "month")
assert_identical(
  format(clock_added),
  c("2024-02-29T10:30:45.123456", NA, "2024-04-10T02:30:00.000000"),
  "R datetime helpers changed clock month addition"
)
clock_elapsed <- datetime_helpers$datetime_add_values(clock_moment, 2, "hour")
assert_identical(
  format(clock_elapsed),
  c("2024-01-31T12:30:45.123456", NA, "2024-03-10T04:30:00.000000"),
  "R datetime helpers changed clock elapsed addition"
)
assert_error(
  datetime_helpers$datetime_add_values(as.Date("2024-01-01"), 1, "decade"),
  "unknown unit"
)

converted_zone <- datetime_helpers$convert_timezone_values(spring_start, "Asia/Tokyo")
assert_identical(
  as.double(converted_zone),
  as.double(spring_start),
  "R datetime helpers changed a converted instant"
)
assert_identical(class(converted_zone), c("POSIXct", "POSIXt"), "R datetime helpers changed converted classes")
assert_identical(attr(converted_zone, "tzone", exact = TRUE), "Asia/Tokyo", "R datetime helpers lost the target timezone")
assert_identical(
  format(converted_zone, "%Y-%m-%d %H:%M:%S %Z", tz = "Asia/Tokyo"),
  "2024-03-09 16:30:00 JST",
  "R datetime helpers formatted the wrong converted wall time"
)
naive_converted <- datetime_helpers$convert_timezone_values(datetime_toolbox_frame$naive, "Asia/Kolkata")
assert_identical(
  as.double(naive_converted),
  as.double(datetime_toolbox_frame$naive),
  "R datetime helpers did not interpret naive values as UTC"
)
assert_identical(attr(naive_converted, "tzone", exact = TRUE), "Asia/Kolkata", "R datetime helpers lost a naive conversion timezone")
clock_converted <- datetime_helpers$convert_timezone_values(clock_moment, "Europe/Berlin")
assert_true(
  abs(as.double(clock_converted[1L]) - as.double(datetime_utc_instant("2024-01-31 10:30:45")) - 0.123456) < 1e-6,
  "R datetime helpers changed a converted clock instant"
)
assert_identical(attr(clock_converted, "tzone", exact = TRUE), "Europe/Berlin", "R datetime helpers changed a converted clock timezone")
assert_error(datetime_helpers$convert_timezone_values(as.Date("2024-01-01"), "UTC"), "datetime column")

aware_other_zone <- datetime_zoned_instant("2024-03-09 08:30:00.000000", "Europe/Paris")
assert_identical(
  datetime_helpers$datetime_diff_values(spring_start, aware_other_zone, "hour"),
  1,
  "R datetime helpers changed elapsed hours across timezones"
)
assert_identical(
  datetime_helpers$datetime_diff_values(spring_start, aware_other_zone, "second"),
  3600,
  "R datetime helpers changed elapsed seconds across timezones"
)
assert_identical(
  datetime_helpers$datetime_diff_values(as.Date("2024-01-01"), as.Date("2024-01-03"), "day"),
  2,
  "R datetime helpers changed date differences"
)
assert_identical(
  datetime_helpers$datetime_diff_values(
    as.Date(c("2024-01-01", "2024-01-01")),
    as.Date(c("2024-01-02", NA)),
    "day"
  ),
  c(1, NA_real_),
  "R datetime helpers did not propagate missing date differences"
)
assert_error(
  datetime_helpers$datetime_diff_values(spring_start, datetime_toolbox_frame$naive, "day"),
  "matching timezone awareness"
)
assert_error(
  datetime_helpers$datetime_diff_values(spring_start, as.Date("2024-01-01"), "day"),
  "matching timezone awareness"
)
assert_error(
  datetime_helpers$datetime_diff_values(spring_start, aware_other_zone, "minute"),
  "day, hour, or second"
)

part_result <- openwrangler_r_frame_contract$extract_datetime_part_column_at(
  datetime_toolbox_frame, 1L, "day", "month", "month"
)
assert_identical(part_result$month, c(1L, NA_integer_, 2L), "extractDatetimePart returned the wrong live values")
assert_identical(row.names(part_result), row.names(datetime_toolbox_frame), "extractDatetimePart changed row names")
assert_identical(datetime_toolbox_frame, datetime_toolbox_before, "extractDatetimePart mutated its source")
part_derived <- openwrangler_r_frame_contract$capture_frame(
  part_result,
  nullability_source = datetime_toolbox_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c(datetime_toolbox_ids, "c:step:datetime-part:0"),
  datetime_transform_specs = list(list(
    position = 4L,
    operation = "extractDatetimePart",
    sourcePosition = 1L,
    sourcePosition2 = 0L,
    parameter = "month",
    timezone = ""
  ))
)
assert_identical(
  part_derived$descriptor$schema[[4L]]$id,
  "c:step:datetime-part:0",
  "derived extractDatetimePart lost its stable identity"
)
assert_identical(
  part_derived$descriptor$schema[[4L]]$rawType,
  "integer",
  "derived extractDatetimePart published the wrong raw type"
)
assert_error(
  openwrangler_r_frame_contract$extract_datetime_part_column_at(datetime_toolbox_frame, 1L, "day", "month", "naive"),
  "collides with an existing column"
)
assert_error(
  openwrangler_r_frame_contract$extract_datetime_part_column_at(datetime_toolbox_frame, 1L, "stale", "month", "month"),
  "stale-column"
)
assert_error(
  openwrangler_r_frame_contract$extract_datetime_part_column_at(datetime_toolbox_frame, 3L, "naive", "month", "__OPEN_WRANGLER_INTERNAL_ROW_ID_bad"),
  "reserved"
)

truncate_result <- openwrangler_r_frame_contract$truncate_datetime_column_at(
  datetime_toolbox_frame, 1L, "day", "hour", "day floor"
)
assert_identical(truncate_result[["day floor"]], datetime_toolbox_frame$day, "truncateDatetime changed a Date hour truncation")
truncate_derived <- openwrangler_r_frame_contract$capture_frame(
  truncate_result,
  nullability_source = datetime_toolbox_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c(datetime_toolbox_ids, "c:step:datetime-truncate:0"),
  datetime_transform_specs = list(list(
    position = 4L,
    operation = "truncateDatetime",
    sourcePosition = 1L,
    sourcePosition2 = 0L,
    parameter = "hour",
    timezone = ""
  ))
)
assert_identical(
  truncate_derived$descriptor$schema[[4L]]$rawType,
  "Date",
  "derived truncateDatetime published the wrong raw type"
)
assert_error(
  openwrangler_r_frame_contract$truncate_datetime_column_at(datetime_toolbox_frame, 2L, "moment", "second", "floor"),
  "not a supported truncation boundary"
)

add_result <- openwrangler_r_frame_contract$add_to_date_column_at(
  datetime_toolbox_frame, 1L, "day", 2, "hour", "promoted"
)
assert_identical(class(add_result$promoted), c("POSIXct", "POSIXt"), "dateAdd did not promote a sub-day Date result")
assert_identical(attr(add_result$promoted, "tzone", exact = TRUE), NULL, "dateAdd promoted a naive Date with a timezone")
add_derived <- openwrangler_r_frame_contract$capture_frame(
  add_result,
  nullability_source = datetime_toolbox_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c(datetime_toolbox_ids, "c:step:datetime-add:0"),
  datetime_transform_specs = list(list(
    position = 4L,
    operation = "dateAdd",
    sourcePosition = 1L,
    sourcePosition2 = 0L,
    parameter = "hour",
    timezone = ""
  ))
)
assert_identical(
  add_derived$descriptor$schema[[4L]]$type,
  "datetime",
  "derived dateAdd published the wrong public type"
)
assert_error(
  openwrangler_r_frame_contract$add_to_date_column_at(datetime_toolbox_frame, 1L, "day", 1000001, "day", "too far"),
  "amount"
)
assert_error(
  openwrangler_r_frame_contract$add_to_date_column_at(datetime_toolbox_frame, 1L, "day", 1, "decade", "too far"),
  "supported calendar or clock unit"
)

convert_result <- openwrangler_r_frame_contract$convert_timezone_column_at(
  datetime_toolbox_frame, 2L, "moment", "Asia/Tokyo", "tokyo"
)
assert_identical(attr(convert_result$tokyo, "tzone", exact = TRUE), "Asia/Tokyo", "convertTimezone lost its target timezone")
convert_derived <- openwrangler_r_frame_contract$capture_frame(
  convert_result,
  nullability_source = datetime_toolbox_capture,
  source_positions = c(1L, 2L, 3L, 2L),
  output_ids = c(datetime_toolbox_ids, "c:step:datetime-convert:0"),
  datetime_transform_specs = list(list(
    position = 4L,
    operation = "convertTimezone",
    sourcePosition = 2L,
    sourcePosition2 = 0L,
    parameter = "",
    timezone = "Asia/Tokyo"
  ))
)
assert_identical(
  convert_derived$descriptor$schema[[4L]]$rawType,
  "POSIXct",
  "derived convertTimezone published the wrong raw type"
)
assert_error(
  openwrangler_r_frame_contract$convert_timezone_column_at(datetime_toolbox_frame, 1L, "day", "UTC", "converted"),
  "requires a POSIXct or clock timestamp"
)
assert_error(
  openwrangler_r_frame_contract$convert_timezone_column_at(datetime_toolbox_frame, 2L, "moment", "Not/AZone", "converted"),
  "not a recognized IANA timezone"
)
assert_error(
  openwrangler_r_frame_contract$convert_timezone_column_at(datetime_toolbox_frame, 2L, "moment", "Bad Zone", "converted"),
  "bounded IANA timezone"
)

aware_frame <- data.frame(
  start = spring_start,
  end = aware_other_zone,
  check.names = FALSE,
  row.names = "aware-row"
)
aware_capture <- openwrangler_r_frame_contract$capture_frame(aware_frame)
aware_ids <- vapply(aware_capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
diff_result <- openwrangler_r_frame_contract$date_diff_columns_at(
  aware_frame, 1L, "start", 2L, "end", "hour", "gap"
)
assert_identical(diff_result$gap, 1, "dateDiff returned the wrong elapsed hours")
assert_identical(row.names(diff_result), row.names(aware_frame), "dateDiff changed row names")
diff_derived <- openwrangler_r_frame_contract$capture_frame(
  diff_result,
  nullability_source = aware_capture,
  source_positions = c(1L, 2L, 1L),
  output_ids = c(aware_ids, "c:step:date-diff:0"),
  datetime_transform_specs = list(list(
    position = 3L,
    operation = "dateDiff",
    sourcePosition = 1L,
    sourcePosition2 = 2L,
    parameter = "hour",
    timezone = ""
  ))
)
assert_identical(
  diff_derived$descriptor$schema[[3L]]$rawType,
  "double",
  "derived dateDiff published the wrong raw type"
)
assert_error(
  openwrangler_r_frame_contract$date_diff_columns_at(aware_frame, 1L, "start", 1L, "start", "hour", "gap"),
  "distinct columns"
)
assert_error(
  openwrangler_r_frame_contract$date_diff_columns_at(aware_frame, 1L, "start", 2L, "end", "minute", "gap"),
  "day, hour, or second"
)
assert_error(
  openwrangler_r_frame_contract$date_diff_columns_at(aware_frame, 1L, "start", 2L, "end", "hour", "end"),
  "collides with an existing column"
)
mixed_frame <- data.frame(
  aware = spring_start,
  naive = datetime_toolbox_frame$naive[1L],
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$date_diff_columns_at(mixed_frame, 1L, "aware", 2L, "naive", "hour", "gap"),
  "matching timezone awareness"
)

datetime_spec <- function(spec, ...) {
  updates <- list(...)
  for (name in names(updates)) spec[[name]] <- updates[[name]]
  spec
}
bad_part_spec <- function(spec) {
  openwrangler_r_frame_contract$capture_frame(
    part_result,
    nullability_source = datetime_toolbox_capture,
    source_positions = c(1L, 2L, 3L, 1L),
    output_ids = c(datetime_toolbox_ids, "c:step:bad-part:0"),
    datetime_transform_specs = list(spec)
  )
}
base_part_spec <- list(
  position = 4L,
  operation = "extractDatetimePart",
  sourcePosition = 1L,
  sourcePosition2 = 0L,
  parameter = "month",
  timezone = ""
)
assert_error(bad_part_spec(c(base_part_spec, list(extra = TRUE))), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(base_part_spec[names(base_part_spec) != "parameter"]), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, operation = "unknown")), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, parameter = "century")), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, sourcePosition2 = 2L)), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, timezone = "UTC")), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, position = 5L)), "invalid datetime-transform output metadata")
assert_error(bad_part_spec(datetime_spec(base_part_spec, sourcePosition = 4L)), "invalid datetime-transform output metadata")

truncate_spec <- list(
  position = 4L,
  operation = "truncateDatetime",
  sourcePosition = 1L,
  sourcePosition2 = 0L,
  parameter = "hour",
  timezone = ""
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    part_result,
    nullability_source = datetime_toolbox_capture,
    source_positions = c(1L, 2L, 3L, 1L),
    output_ids = c(datetime_toolbox_ids, "c:step:bad-truncate:0"),
    datetime_transform_specs = list(truncate_spec)
  ),
  "invalid datetime-truncation output"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    add_result,
    nullability_source = datetime_toolbox_capture,
    source_positions = c(1L, 2L, 3L, 1L),
    output_ids = c(datetime_toolbox_ids, "c:step:bad-add:0"),
    datetime_transform_specs = list(datetime_spec(list(
      position = 4L,
      operation = "dateAdd",
      sourcePosition = 1L,
      sourcePosition2 = 0L,
      parameter = "hour",
      timezone = ""
    ), parameter = "day"))
  ),
  "invalid date-add output"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    convert_result,
    nullability_source = datetime_toolbox_capture,
    source_positions = c(1L, 2L, 3L, 2L),
    output_ids = c(datetime_toolbox_ids, "c:step:bad-convert:0"),
    datetime_transform_specs = list(list(
      position = 4L,
      operation = "convertTimezone",
      sourcePosition = 2L,
      sourcePosition2 = 0L,
      parameter = "",
      timezone = "Europe/Paris"
    ))
  ),
  "invalid timezone-conversion output"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    diff_result,
    nullability_source = aware_capture,
    source_positions = c(1L, 2L, 1L),
    output_ids = c(aware_ids, "c:step:bad-diff:0"),
    datetime_transform_specs = list(list(
      position = 3L,
      operation = "dateDiff",
      sourcePosition = 1L,
      sourcePosition2 = 1L,
      parameter = "hour",
      timezone = ""
    ))
  ),
  "invalid datetime-transform output metadata"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    part_result,
    nullability_source = datetime_toolbox_capture,
    source_positions = c(1L, 2L, 3L, 1L),
    output_ids = c(datetime_toolbox_ids, "c:step:bad-duplicate:0"),
    datetime_transform_specs = list(base_part_spec, datetime_spec(base_part_spec, position = 4L))
  ),
  "duplicate datetime-transform output positions"
)
