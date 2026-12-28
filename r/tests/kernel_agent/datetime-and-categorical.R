source_environment$datetime_frame <- data.frame(
  day = as.Date(c("2024-02-29", "2025-01-02", NA)),
  moment = as.POSIXct(
    c("2024-03-31 00:30:00", "2024-03-31 03:30:00", NA),
    tz = "Europe/Berlin"
  ),
  label = c("leap", "new year", "missing"),
  row.names = c("datetime-a", "datetime-b", "datetime-c"),
  check.names = FALSE
)
datetime_before <- unserialize(serialize(source_environment$datetime_frame, NULL, version = 3L))
datetime_open <- dispatch(
  "openSession",
  list(sessionId = datetime_session_id, variableName = "datetime_frame", page = page_window())
)
assert_identical(datetime_open$kind, "page", "the R Format Datetime session did not open")


datetime_fractional_session_id <- "83838383-8383-4383-8383-838383838383"
source_environment$datetime_fractional_frame <- data.frame(
  day = structure(c(0, 0.5, 1), class = "Date"),
  check.names = FALSE
)
datetime_fractional_open <- dispatch(
  "openSession",
  list(
    sessionId = datetime_fractional_session_id,
    variableName = "datetime_fractional_frame",
    page = page_window(row_offset = 0L, row_limit = 1L)
  )
)
assert_identical(datetime_fractional_open$kind, "page", "the bounded fractional Date session did not open")
datetime_fractional <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_fractional_session_id,
    revision = 0L,
    step = datetime_format_step("datetime-fractional", 1L, "day", "%Y-%m-%d", "formatted day"),
    page = page_window(row_offset = 0L, row_limit = 1L)
  )
)
assert_identical(datetime_fractional$kind, "error", "R Format Datetime laundered an unseen fractional Date")
assert_identical(datetime_fractional$code, "unsupported_frame", "the fractional Date diagnostic changed")
invisible(dispatch("closeSession", list(sessionId = datetime_fractional_session_id)))

datetime_discard_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_session_id,
    revision = 0L,
    step = datetime_format_step("datetime-discard", 1L, "day", "%Y/%m/%d", "discarded day"),
    page = page_window()
  )
)
assert_identical(datetime_discard_preview$kind, "stepPreview", "appended R Format Datetime did not preview")
assert_identical(
  datetime_discard_preview$diff$addedColumns,
  list("discarded day"),
  "the appended R Format Datetime diff changed"
)
assert_identical(datetime_discard_preview$diff$changedCells, 0L, "appended R Format Datetime reported changed cells")
datetime_discard_schema <- datetime_discard_preview$page$schema[[4L]]
assert_identical(
  datetime_discard_schema$id,
  "c:step:datetime-discard:0",
  "the appended R Format Datetime identity changed"
)
assert_identical(datetime_discard_schema$rawType, "character", "R Format Datetime did not publish character output")
assert_identical(datetime_discard_schema$type, "string", "R Format Datetime did not publish string output")
assert_identical(datetime_discard_schema$nullable, TRUE, "R Format Datetime did not retain nullability")
assert_identical(
  text_page_values(datetime_discard_preview, "discarded day"),
  c("2024/02/29", "2025/01/02", NA_character_),
  "live Date formatting values changed"
)
datetime_discard <- dispatch(
  "discardDraft",
  list(sessionId = datetime_session_id, revision = datetime_discard_preview$revision, page = page_window())
)
assert_identical(datetime_discard$action, "discard", "the R Format Datetime draft did not discard")
assert_identical(datetime_discard$code, "", "discarding R Format Datetime retained generated code")
assert_identical(source_environment$datetime_frame, datetime_before, "discarding R Format Datetime mutated its source")

datetime_date_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_session_id,
    revision = datetime_discard$revision,
    step = datetime_format_step("datetime-date", 1L, "day", "%Y-%j", "day of year"),
    page = page_window()
  )
)
assert_identical(datetime_date_preview$kind, "stepPreview", "appended Date formatting did not preview")
assert_identical(
  text_page_values(datetime_date_preview, "day of year"),
  c("2024-060", "2025-002", NA_character_),
  "live Date formatting changed leap-year semantics"
)
datetime_revision <- datetime_date_preview$revision
datetime_date_apply <- dispatch(
  "applyDraft",
  list(sessionId = datetime_session_id, revision = datetime_revision, page = page_window())
)
assert_identical(datetime_date_apply$action, "apply", "appended Date formatting did not apply")
datetime_revision <- datetime_date_apply$revision

datetime_moment_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_session_id,
    revision = datetime_revision,
    step = datetime_format_step("datetime-moment", 2L, "moment", "%Y-%m-%d %H:%M %Z"),
    page = page_window()
  )
)
assert_identical(datetime_moment_preview$kind, "stepPreview", "in-place POSIXct formatting did not preview")
assert_identical(datetime_moment_preview$diff$addedColumns, list(), "in-place R Format Datetime reported an added column")
assert_identical(datetime_moment_preview$diff$changedCells, 2L, "in-place R Format Datetime returned the wrong changed-cell count")
assert_identical(
  text_page_values(datetime_moment_preview, "moment"),
  c("2024-03-31 00:30 CET", "2024-03-31 03:30 CEST", NA_character_),
  "live POSIXct formatting changed source-timezone or DST semantics"
)
datetime_moment_schema <- datetime_moment_preview$page$schema[[2L]]
assert_identical(datetime_moment_schema$id, "r:c:1", "in-place R Format Datetime changed its stable identity")
assert_identical(datetime_moment_schema$rawType, "character", "in-place R Format Datetime did not change raw type")
assert_identical(datetime_moment_schema$type, "string", "in-place R Format Datetime did not change public type")
assert_identical(datetime_moment_schema$nullable, TRUE, "in-place R Format Datetime lost nullability")
datetime_revision <- datetime_moment_preview$revision
datetime_moment_apply <- dispatch(
  "applyDraft",
  list(sessionId = datetime_session_id, revision = datetime_revision, page = page_window())
)
assert_identical(datetime_moment_apply$action, "apply", "in-place POSIXct formatting did not apply")
datetime_revision <- datetime_moment_apply$revision

datetime_inspection <- inspect_step(
  datetime_session_id,
  datetime_revision,
  "datetime-moment",
  page_window()
)
assert_identical(datetime_inspection$diff$changedCells, 2L, "R Format Datetime history returned the wrong diff")
assert_identical(
  unlist(datetime_inspection$inputPage$page$columnIds, use.names = FALSE),
  unlist(datetime_inspection$outputPage$page$columnIds, use.names = FALSE),
  "in-place R Format Datetime history changed column identities"
)
assert_schema_less_inspection(datetime_inspection, "R Format Datetime inspection")

assign("datetime_frame", source_environment$datetime_frame, envir = .GlobalEnv)
eval(parse(text = datetime_moment_apply$code), envir = .GlobalEnv)
datetime_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  datetime_generated$`day of year`,
  c("2024-060", "2025-002", NA_character_),
  "generated Date formatting values changed"
)
assert_identical(
  datetime_generated$moment,
  c("2024-03-31 00:30 CET", "2024-03-31 03:30 CEST", NA_character_),
  "generated POSIXct formatting changed timezone semantics"
)
assert_identical(row.names(datetime_generated), row.names(datetime_before), "generated R Format Datetime changed row names")
assert_identical(get("datetime_frame", envir = .GlobalEnv), datetime_before, "generated R Format Datetime mutated its source")
assert_identical(source_environment$datetime_frame, datetime_before, "the R Format Datetime lifecycle mutated its source")
rm("datetime_frame", "open_wrangler_result", envir = .GlobalEnv)

datetime_undo <- dispatch(
  "undoStep",
  list(sessionId = datetime_session_id, revision = datetime_revision, page = page_window())
)
assert_identical(datetime_undo$action, "undo", "in-place R Format Datetime did not undo")
assert_identical(datetime_undo$page$schema[[2L]]$rawType, "POSIXct", "undo did not restore the POSIXct schema")
assert_identical(datetime_undo$page$schema[[2L]]$id, "r:c:1", "undo changed the restored POSIXct identity")
invisible(dispatch("closeSession", list(sessionId = datetime_session_id)))

datetime_toolbox_session_id <- "93939393-9393-4393-8393-939393939393"
source_environment$datetime_toolbox_validation_frame <- local({
  naive <- as.POSIXct(c("2024-01-31 10:30:45", "2024-02-29 12:00:00", NA), tz = "UTC")
  attr(naive, "tzone") <- NULL
  data.frame(
    day = as.Date(c("2024-01-31", "2024-02-29", NA)),
    moment = as.POSIXct(c("2024-01-31 10:30:45", "2024-02-29 12:00:00", NA), tz = "America/New_York"),
    naive = naive,
    count = 1:3,
    check.names = FALSE,
    row.names = c("toolbox-a", "toolbox-b", "toolbox-c")
  )
})
datetime_toolbox_open <- dispatch(
  "openSession",
  list(
    sessionId = datetime_toolbox_session_id,
    variableName = "datetime_toolbox_validation_frame",
    page = page_window()
  )
)
assert_identical(datetime_toolbox_open$kind, "page", "the R datetime toolbox validation session did not open")
datetime_toolbox_reference <- function(position, name) {
  list(id = sprintf("r:c:%d", position - 1L), name = name)
}
datetime_toolbox_error <- function(step, pattern, label) {
  response <- dispatch(
    "previewStep",
    list(sessionId = datetime_toolbox_session_id, revision = 0L, step = step, page = page_window())
  )
  assert_identical(response$kind, "error", sprintf("R datetime toolbox accepted %s", label))
  assert_identical(response$code, "invalid_request", sprintf("R datetime toolbox changed the %s error code", label))
  assert_identical(
    grepl(pattern, response$message, fixed = TRUE),
    TRUE,
    sprintf("R datetime toolbox changed the %s diagnostic: %s", label, response$message)
  )
}
datetime_toolbox_error(
  list(id = "dt-part-bad", kind = "extractDatetimePart", params = list(
    column = datetime_toolbox_reference(1L, "day"), part = "century", newColumn = "part"
  )),
  "not a supported datetime component",
  "an unsupported datetime part"
)
datetime_toolbox_error(
  list(id = "dt-part-type", kind = "extractDatetimePart", params = list(
    column = datetime_toolbox_reference(4L, "count"), part = "year", newColumn = "part"
  )),
  "requires an R Date, POSIXct or clock timestamp column",
  "a numeric datetime part source"
)
datetime_toolbox_error(
  list(id = "dt-truncate-bad", kind = "truncateDatetime", params = list(
    column = datetime_toolbox_reference(1L, "day"), part = "second", newColumn = "floored"
  )),
  "not a supported truncation boundary",
  "an unsupported truncation boundary"
)
datetime_toolbox_error(
  list(id = "dt-add-range", kind = "dateAdd", params = list(
    column = datetime_toolbox_reference(1L, "day"), amount = 1000001, unit = "day", newColumn = "added"
  )),
  "outside its supported range",
  "an out-of-range date addition amount"
)
datetime_toolbox_error(
  list(id = "dt-add-unit", kind = "dateAdd", params = list(
    column = datetime_toolbox_reference(1L, "day"), amount = 1, unit = "decade", newColumn = "added"
  )),
  "supported calendar or clock unit",
  "an unsupported date addition unit"
)
datetime_toolbox_error(
  list(id = "dt-convert-date", kind = "convertTimezone", params = list(
    column = datetime_toolbox_reference(1L, "day"), timezone = "UTC", newColumn = "converted"
  )),
  "requires an R POSIXct or clock timestamp column",
  "a Date timezone conversion"
)
datetime_toolbox_error(
  list(id = "dt-convert-syntax", kind = "convertTimezone", params = list(
    column = datetime_toolbox_reference(2L, "moment"), timezone = "Bad Zone", newColumn = "converted"
  )),
  "bounded IANA timezone name",
  "a malformed timezone name"
)
datetime_toolbox_error(
  list(id = "dt-convert-iana", kind = "convertTimezone", params = list(
    column = datetime_toolbox_reference(2L, "moment"), timezone = "Not/AZone", newColumn = "converted"
  )),
  "not a recognized IANA timezone",
  "an unknown IANA timezone"
)
datetime_toolbox_error(
  list(id = "dt-diff-same", kind = "dateDiff", params = list(
    startColumn = datetime_toolbox_reference(1L, "day"),
    endColumn = datetime_toolbox_reference(1L, "day"),
    unit = "day",
    newColumn = "gap"
  )),
  "distinct columns",
  "a same-column date difference"
)
datetime_toolbox_error(
  list(id = "dt-diff-mixed", kind = "dateDiff", params = list(
    startColumn = datetime_toolbox_reference(2L, "moment"),
    endColumn = datetime_toolbox_reference(3L, "naive"),
    unit = "day",
    newColumn = "gap"
  )),
  "matching timezone awareness",
  "a mixed-awareness date difference"
)
datetime_toolbox_error(
  list(id = "dt-diff-date-aware", kind = "dateDiff", params = list(
    startColumn = datetime_toolbox_reference(1L, "day"),
    endColumn = datetime_toolbox_reference(2L, "moment"),
    unit = "day",
    newColumn = "gap"
  )),
  "matching timezone awareness",
  "a Date and aware datetime difference"
)
datetime_toolbox_error(
  list(id = "dt-diff-collision", kind = "dateDiff", params = list(
    startColumn = datetime_toolbox_reference(1L, "day"),
    endColumn = datetime_toolbox_reference(3L, "naive"),
    unit = "day",
    newColumn = "count"
  )),
  "output column already exists",
  "a colliding date difference output"
)
datetime_toolbox_error(
  list(id = "dt-diff-unit", kind = "dateDiff", params = list(
    startColumn = datetime_toolbox_reference(1L, "day"),
    endColumn = datetime_toolbox_reference(3L, "naive"),
    unit = "minute",
    newColumn = "gap"
  )),
  "day, hour, or second",
  "an unsupported date difference unit"
)
datetime_toolbox_diff_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_toolbox_session_id,
    revision = 0L,
    step = list(id = "dt-diff-valid", kind = "dateDiff", params = list(
      startColumn = datetime_toolbox_reference(1L, "day"),
      endColumn = datetime_toolbox_reference(3L, "naive"),
      unit = "day",
      newColumn = "gap"
    )),
    page = page_window()
  )
)
assert_identical(datetime_toolbox_diff_preview$kind, "stepPreview", "the R valid date difference did not preview")
assert_identical(
  datetime_toolbox_diff_preview$diff$addedColumns,
  list("gap"),
  "the R date difference preview reported the wrong added columns"
)
assert_identical(datetime_toolbox_diff_preview$diff$changedCells, 0L, "the R date difference preview reported changed cells")
assert_identical(
  datetime_toolbox_diff_preview$page$schema[[5L]]$type,
  "float",
  "the R date difference preview published the wrong output type"
)
datetime_toolbox_discard <- dispatch(
  "discardDraft",
  list(
    sessionId = datetime_toolbox_session_id,
    revision = datetime_toolbox_diff_preview$revision,
    page = page_window()
  )
)
assert_identical(datetime_toolbox_discard$action, "discard", "the R date difference draft did not discard")
assert_identical(datetime_toolbox_discard$code, "", "discarding the R date difference retained generated code")
datetime_toolbox_in_place_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_toolbox_session_id,
    revision = datetime_toolbox_discard$revision,
    step = list(id = "dt-part-in-place", kind = "extractDatetimePart", params = list(
      column = datetime_toolbox_reference(1L, "day"), part = "weekday"
    )),
    page = page_window()
  )
)
assert_identical(
  datetime_toolbox_in_place_preview$kind,
  "stepPreview",
  sprintf(
    "the R in-place datetime part did not preview: %s",
    if (is.null(datetime_toolbox_in_place_preview$message)) "no diagnostic" else datetime_toolbox_in_place_preview$message
  )
)
assert_identical(
  datetime_toolbox_in_place_preview$diff$addedColumns,
  list(),
  "the R in-place datetime part reported an added column"
)
assert_identical(
  datetime_toolbox_in_place_preview$page$schema[[1L]]$id,
  "r:c:0",
  "the R in-place datetime part changed its stable identity"
)
assert_identical(
  datetime_toolbox_in_place_preview$page$schema[[1L]]$type,
  "integer",
  "the R in-place datetime part published the wrong output type"
)
assert_identical(
  datetime_toolbox_in_place_preview$diff$changedCells,
  2L,
  "the R in-place datetime part reported the wrong changed-cell count"
)
invisible(dispatch("closeSession", list(sessionId = datetime_toolbox_session_id)))

source_environment$datetime_replay_frame <- data.frame(
  day = as.Date(c("2024-02-29", "2025-01-02", NA)),
  row.names = c("replay-a", "replay-b", "replay-c"),
  check.names = FALSE
)
datetime_replay_before <- unserialize(serialize(
  source_environment$datetime_replay_frame,
  NULL,
  version = 3L
))
datetime_replay_open <- dispatch(
  "openSession",
  list(
    sessionId = datetime_replay_session_id,
    variableName = "datetime_replay_frame",
    page = page_window()
  )
)
assert_identical(datetime_replay_open$kind, "page", "the generated datetime replay-bound session did not open")
datetime_replay_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_replay_session_id,
    revision = 0L,
    step = datetime_format_step("datetime-replay-in-place", 1L, "day", "%Y%m%d"),
    page = page_window()
  )
)
assert_identical(datetime_replay_preview$kind, "stepPreview", "the generated in-place datetime replay did not preview")
datetime_replay_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = datetime_replay_session_id,
    revision = datetime_replay_preview$revision,
    page = page_window()
  )
)
assert_identical(datetime_replay_apply$action, "apply", "the generated in-place datetime replay did not apply")
datetime_replay_step_offset <- regexpr(
  "# Format datetime",
  datetime_replay_apply$code,
  fixed = TRUE
)[[1L]]
assert_identical(
  datetime_replay_step_offset > 0L,
  TRUE,
  "generated R did not emit its in-place Format Datetime step"
)

datetime_replay_parent <- new.env(parent = baseenv())
base::assign(
  "datetime_replay_frame",
  data.frame(day = as.Date("1900-01-01"), check.names = FALSE),
  envir = datetime_replay_parent
)
datetime_replay_environment <- new.env(parent = datetime_replay_parent)
base::assign("datetime_replay_frame", datetime_replay_before, envir = datetime_replay_environment)
base::eval(base::parse(text = datetime_replay_apply$code), envir = datetime_replay_environment)
datetime_replay_generated <- base::get(
  "open_wrangler_result",
  envir = datetime_replay_environment,
  inherits = FALSE
)
assert_identical(
  datetime_replay_generated$day,
  c("20240229", "20250102", NA_character_),
  "generated R Format Datetime used a caller format.Date override"
)
assert_identical(
  base::get("datetime_replay_frame", envir = datetime_replay_environment, inherits = FALSE),
  datetime_replay_before,
  "caller-isolated generated R Format Datetime mutated its exact source"
)

datetime_replay_maximum <- datetime_replay_before[seq_len(2L), , drop = FALSE]
datetime_replay_maximum[paste0("extra_", seq_len(2047L))] <- rep(
  list(c(1L, 2L)),
  2047L
)
datetime_replay_maximum_before <- serialize(datetime_replay_maximum, NULL, version = 3L)
datetime_replay_maximum_environment <- new.env(parent = baseenv())
base::assign(
  "datetime_replay_frame",
  datetime_replay_maximum,
  envir = datetime_replay_maximum_environment
)
base::eval(base::parse(text = datetime_replay_apply$code), envir = datetime_replay_maximum_environment)
datetime_replay_maximum_generated <- base::get(
  "open_wrangler_result",
  envir = datetime_replay_maximum_environment,
  inherits = FALSE
)
assert_identical(
  ncol(datetime_replay_maximum_generated),
  2048L,
  "generated in-place Format Datetime rejected the maximum supported replay width"
)
assert_identical(
  datetime_replay_maximum_generated$day,
  c("20240229", "20250102"),
  "generated in-place Format Datetime changed values at the maximum replay width"
)
assert_identical(
  serialize(
    base::get("datetime_replay_frame", envir = datetime_replay_maximum_environment, inherits = FALSE),
    NULL,
    version = 3L
  ),
  datetime_replay_maximum_before,
  "maximum-width generated in-place Format Datetime mutated its source"
)

datetime_replay_empty_environment <- new.env(parent = baseenv())
base::assign(
  "datetime_replay_frame",
  data.frame(row.names = c("empty-a", "empty-b")),
  envir = datetime_replay_empty_environment
)
datetime_replay_empty_error <- tryCatch(
  {
    base::eval(base::parse(text = datetime_replay_apply$code), envir = datetime_replay_empty_environment)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(datetime_replay_empty_error, "error"),
  TRUE,
  "generated in-place Format Datetime accepted a zero-column replay"
)
assert_identical(
  base::exists("open_wrangler_result", envir = datetime_replay_empty_environment, inherits = FALSE),
  FALSE,
  "a zero-column replay published a generated R result"
)

# Generated Format Datetime does not impose Open Wrangler's UI column-count
# limit or inspect untouched columns; verify the wide replay succeeds without mutating source.
datetime_replay_oversized <- datetime_replay_maximum
datetime_replay_oversized[["extra_2048"]] <- c(1L, 2L)
datetime_replay_oversized_before <- serialize(datetime_replay_oversized, NULL, version = 3L)
datetime_replay_oversized_environment <- new.env(parent = baseenv())
base::assign(
  "datetime_replay_frame",
  datetime_replay_oversized,
  envir = datetime_replay_oversized_environment
)
base::eval(base::parse(text = datetime_replay_apply$code), envir = datetime_replay_oversized_environment)
assert_identical(
  base::get("open_wrangler_result", envir = datetime_replay_oversized_environment, inherits = FALSE)$day,
  c("20240229", "20250102"),
  "generated in-place Format Datetime changed values on a wide replay"
)
assert_identical(
  serialize(
    base::get("datetime_replay_frame", envir = datetime_replay_oversized_environment, inherits = FALSE),
    NULL,
    version = 3L
  ),
  datetime_replay_oversized_before,
  "wide generated replay mutated its source"
)

datetime_replay_zero <- data.frame(day = as.Date(character()), check.names = FALSE)
datetime_replay_zero_before <- serialize(datetime_replay_zero, NULL, version = 3L)
datetime_replay_zero_environment <- new.env(parent = baseenv())
base::assign("datetime_replay_frame", datetime_replay_zero, envir = datetime_replay_zero_environment)
base::eval(base::parse(text = datetime_replay_apply$code), envir = datetime_replay_zero_environment)
datetime_replay_zero_generated <- base::get(
  "open_wrangler_result",
  envir = datetime_replay_zero_environment,
  inherits = FALSE
)
assert_identical(nrow(datetime_replay_zero_generated), 0L, "generated Format Datetime rejected a zero-row frame")
assert_identical(
  datetime_replay_zero_generated$day,
  character(),
  "generated Format Datetime changed a zero-row Date column incorrectly"
)
assert_identical(
  serialize(base::get("datetime_replay_frame", envir = datetime_replay_zero_environment), NULL, version = 3L),
  datetime_replay_zero_before,
  "generated Format Datetime mutated a zero-row source"
)
invisible(dispatch("closeSession", list(sessionId = datetime_replay_session_id)))
rm("datetime_replay_frame", envir = source_environment)

# Format Datetime has no aggregate output cap. The run is past the former 64 MiB limit.
datetime_output_format <- paste(rep("%Y%m%d", 127L), collapse = "")
datetime_output_text_bytes <- nchar(
  format(as.Date("2026-01-01"), format = datetime_output_format),
  type = "bytes"
)
datetime_output_boundary_rows <- 65537L
source_environment$datetime_output_budget_frame <- data.frame(
  day = rep(as.Date("2026-01-01"), datetime_output_boundary_rows),
  check.names = FALSE
)
datetime_output_budget_before <- serialize(
  source_environment$datetime_output_budget_frame,
  NULL,
  version = 3L
)
datetime_output_budget_open <- dispatch(
  "openSession",
  list(
    sessionId = datetime_output_budget_session_id,
    variableName = "datetime_output_budget_frame",
    page = page_window(row_limit = 1L)
  )
)
assert_identical(datetime_output_budget_open$kind, "page", "the large datetime output session did not open")
datetime_output_budget_preview <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_output_budget_session_id,
    revision = 0L,
    step = datetime_format_step(
      "datetime-output-budget",
      1L,
      "day",
      datetime_output_format,
      "formatted"
    ),
    page = page_window(row_limit = 1L)
  )
)
assert_identical(
  datetime_output_budget_preview$kind,
  "stepPreview",
  "live R Format Datetime rejected a large repeated output"
)
assert_identical(
  nchar(text_page_values(datetime_output_budget_preview, "formatted")[[1L]], type = "bytes"),
  datetime_output_text_bytes,
  "live R Format Datetime truncated a large repeated output"
)
datetime_output_budget_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = datetime_output_budget_session_id,
    revision = 1L,
    page = page_window(row_limit = 1L)
  )
)
assert_identical(datetime_output_budget_apply$action, "apply", "the large datetime output draft did not apply")
assert_identical(
  grepl("format_datetime_values(", datetime_output_budget_apply$code, fixed = TRUE),
  TRUE,
  "generated R Format Datetime lost its formatting helper"
)
assign(
  "datetime_output_budget_frame",
  source_environment$datetime_output_budget_frame,
  envir = .GlobalEnv
)
eval(parse(text = datetime_output_budget_apply$code), envir = .GlobalEnv)
datetime_output_budget_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  length(datetime_output_budget_generated$formatted),
  datetime_output_boundary_rows,
  "generated R Format Datetime rejected a large repeated output"
)
assert_identical(
  nchar(datetime_output_budget_generated$formatted[[datetime_output_boundary_rows]], type = "bytes"),
  datetime_output_text_bytes,
  "generated R Format Datetime truncated a large repeated output"
)
assert_identical(
  serialize(get("datetime_output_budget_frame", envir = .GlobalEnv), NULL, version = 3L),
  datetime_output_budget_before,
  "generated large formatting mutated its source"
)
assert_identical(
  serialize(source_environment$datetime_output_budget_frame, NULL, version = 3L),
  datetime_output_budget_before,
  "live large formatting mutated its source"
)
rm("open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = datetime_output_budget_session_id)))

rm("datetime_output_budget_frame", envir = .GlobalEnv)

source_environment$datetime_table <- data.table::data.table(
  key_time = as.POSIXct(c("2024-01-02 12:00:00", "2024-01-01 12:00:00"), tz = "UTC"),
  marker = c("second", "first")
)
data.table::setkey(source_environment$datetime_table, key_time)
datetime_table_before <- data.table::copy(source_environment$datetime_table)
datetime_table_open <- dispatch(
  "openSession",
  list(sessionId = datetime_table_session_id, variableName = "datetime_table", page = page_window())
)
assert_identical(datetime_table_open$kind, "page", "the keyed R Format Datetime session did not open")
datetime_key <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_table_session_id,
    revision = 0L,
    step = datetime_format_step("datetime-key", 1L, "key_time", "%Y-%m-%d"),
    page = page_window()
  )
)
assert_identical(datetime_key$kind, "stepPreview", "R Format Datetime could not replace a data.table key column")
assert_identical(datetime_key$page$frameSemantics$keyColumnIds, list(), "in-place R Format Datetime kept a stale key")
datetime_key_discard <- dispatch(
  "discardDraft",
  list(sessionId = datetime_table_session_id, revision = 1L, page = page_window())
)
assert_identical(datetime_key_discard$action, "discard", "R data.table key Format Datetime did not discard")
datetime_key_copy <- dispatch(
  "previewStep",
  list(
    sessionId = datetime_table_session_id,
    revision = 2L,
    step = datetime_format_step("datetime-key-copy", 1L, "key_time", "%Y-%m-%d", "formatted key"),
    page = page_window()
  )
)
assert_identical(datetime_key_copy$kind, "stepPreview", "R Format Datetime could not read a key into a new column")
assert_identical(datetime_key_copy$page$frameSemantics$keyColumnIds, list("r:c:0"), "derived R Format Datetime lost the key identity")
datetime_key_apply <- dispatch(
  "applyDraft",
  list(sessionId = datetime_table_session_id, revision = 3L, page = page_window())
)
assign("datetime_table", source_environment$datetime_table, envir = .GlobalEnv)
eval(parse(text = datetime_key_apply$code), envir = .GlobalEnv)
datetime_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(class(datetime_table_generated), c("data.table", "data.frame"), "generated datetime key copy changed data.table flavor")
assert_identical(data.table::key(datetime_table_generated), "key_time", "generated datetime key copy lost the data.table key")
assert_identical(datetime_table_generated$`formatted key`, c("2024-01-01", "2024-01-02"), "generated datetime key copy changed values")
assert_identical(datetime_table_generated$marker, datetime_table_before$marker, "generated datetime key copy changed keyed row order")
assert_identical(get("datetime_table", envir = .GlobalEnv), datetime_table_before, "generated datetime key copy mutated its source")
assert_identical(source_environment$datetime_table, datetime_table_before, "live datetime key copy mutated its source")
rm("datetime_table", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = datetime_table_session_id)))

assert_generated_formula_datetime_flavor <- function(case_session_id, variable_name, source) {
  source_bytes_before <- serialize(source, NULL, version = 3L)
  before <- if (inherits(source, "data.table")) {
    data.table::copy(source)
  } else {
    unserialize(serialize(source, NULL, version = 3L))
  }
  is_readr_source <- identical(class(source), c("spec_tbl_df", "tbl_df", "tbl", "data.frame"))
  expected_class <- if (is_readr_source) {
    c("tbl_df", "tbl", "data.frame")
  } else {
    class(source)
  }
  assign(variable_name, source, envir = source_environment)
  opened <- dispatch(
    "openSession",
    list(sessionId = case_session_id, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("%s did not open for Formula/Datetime", variable_name))
  assert_identical(
    opened$page$frameSemantics$classes,
    as.list(expected_class),
    sprintf("live %s did not publish its canonical dataframe flavor", variable_name)
  )
  formula_preview <- dispatch(
    "previewStep",
    list(
      sessionId = case_session_id,
      revision = 0L,
      step = formula_step(
        paste0(variable_name, "-formula"),
        "multiply",
        "product",
        right_position = 2L,
        right_name = "right"
      ),
      page = page_window()
    )
  )
  assert_identical(formula_preview$kind, "stepPreview", sprintf("%s Formula did not preview", variable_name))
  formula_applied <- dispatch(
    "applyDraft",
    list(sessionId = case_session_id, revision = 1L, page = page_window())
  )
  assert_identical(formula_applied$action, "apply", sprintf("%s Formula did not apply", variable_name))
  datetime_preview <- dispatch(
    "previewStep",
    list(
      sessionId = case_session_id,
      revision = 2L,
      step = datetime_format_step(
        paste0(variable_name, "-datetime"),
        3L,
        "when",
        "%Y%m%d",
        "formatted"
      ),
      page = page_window()
    )
  )
  assert_identical(datetime_preview$kind, "stepPreview", sprintf("%s Format Datetime did not preview", variable_name))
  applied <- dispatch(
    "applyDraft",
    list(sessionId = case_session_id, revision = 3L, page = page_window())
  )
  assert_identical(applied$action, "apply", sprintf("%s Format Datetime did not apply", variable_name))
  assert_identical(
    applied$page$frameSemantics$classes,
    as.list(expected_class),
    sprintf("live %s Formula/Datetime changed dataframe flavor", variable_name)
  )
  assign(variable_name, source, envir = .GlobalEnv)
  eval(parse(text = applied$code), envir = .GlobalEnv)
  generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_identical(class(generated), expected_class, sprintf("generated %s changed dataframe flavor", variable_name))
  if (is_readr_source) {
    assert_identical(attr(generated, "spec", exact = TRUE), NULL, "generated readr Formula/Datetime retained parser spec")
    assert_identical(attr(generated, "problems", exact = TRUE), NULL, "generated readr Formula/Datetime retained parser problems")
  }
  assert_identical(
    unname(generated$product),
    c(10, -6, NA_real_),
    sprintf("generated %s Formula changed values", variable_name)
  )
  if (identical(variable_name, "formula_datetime_named")) {
    assert_identical(
      attr(generated$product, "names", exact = TRUE),
      row.names(source),
      "generated named Formula did not preserve aligned value names"
    )
  }
  assert_identical(generated$formatted, c("20240229", "20250102", NA_character_), sprintf("generated %s Format Datetime changed values", variable_name))
  if (inherits(source, "data.table")) {
    assert_identical(data.table::key(generated), data.table::key(source), sprintf("generated %s lost its key", variable_name))
  }
  if (is_readr_source) {
    assert_identical(
      serialize(get(variable_name, envir = .GlobalEnv), NULL, version = 3L),
      source_bytes_before,
      sprintf("generated %s mutated its readr source", variable_name)
    )
    assert_identical(
      serialize(source_environment[[variable_name]], NULL, version = 3L),
      source_bytes_before,
      sprintf("live %s mutated its readr source", variable_name)
    )
  } else {
    assert_identical(get(variable_name, envir = .GlobalEnv), before, sprintf("generated %s mutated its source", variable_name))
    assert_identical(source_environment[[variable_name]], before, sprintf("live %s mutated its source", variable_name))
  }
  rm(list = c(variable_name, "open_wrangler_result"), envir = .GlobalEnv)
  invisible(dispatch("closeSession", list(sessionId = case_session_id)))
  rm(list = variable_name, envir = source_environment)
}

formula_datetime_flavor_source <- data.frame(
  left = c(5, -2, NA_real_),
  right = c(2, 3, 4),
  when = as.Date(c("2024-02-29", "2025-01-02", NA)),
  marker = c("a", "b", "c"),
  check.names = FALSE
)
assert_generated_formula_datetime_flavor(
  formula_datetime_base_session_id,
  "formula_datetime_base",
  formula_datetime_flavor_source
)
formula_datetime_named_rows <- c("named-a", "named-b", "named-c")
formula_datetime_named_source <- structure(
  list(
    left = structure(c(5, -2, NA_real_), names = formula_datetime_named_rows),
    right = structure(c(2, 3, 4), names = formula_datetime_named_rows),
    when = structure(
      as.Date(c("2024-02-29", "2025-01-02", NA)),
      names = formula_datetime_named_rows
    ),
    marker = c("a", "b", "c")
  ),
  class = "data.frame",
  row.names = formula_datetime_named_rows
)
assert_generated_formula_datetime_flavor(
  formula_datetime_named_session_id,
  "formula_datetime_named",
  formula_datetime_named_source
)
formula_datetime_readr_source <- readr::read_csv(
  I(paste0(
    "left,right,when,marker\n",
    "5,2,2024-02-29,a\n",
    "-2,3,2025-01-02,b\n",
    "NA,4,NA,c\n"
  )),
  col_types = readr::cols(
    left = readr::col_double(),
    right = readr::col_double(),
    when = readr::col_date(),
    marker = readr::col_character()
  ),
  na = "NA",
  show_col_types = FALSE
)
assert_identical(
  class(formula_datetime_readr_source),
  c("spec_tbl_df", "tbl_df", "tbl", "data.frame"),
  "the readr Formula/Datetime fixture lost its parser class"
)
assert_identical(
  is.null(attr(formula_datetime_readr_source, "spec", exact = TRUE)),
  FALSE,
  "the readr Formula/Datetime fixture lost its parser spec"
)
assert_generated_formula_datetime_flavor(
  formula_datetime_readr_session_id,
  "formula_datetime_readr",
  formula_datetime_readr_source
)
assert_generated_formula_datetime_flavor(
  formula_datetime_tibble_session_id,
  "formula_datetime_tibble",
  tibble::as_tibble(formula_datetime_flavor_source, .name_repair = "minimal")
)
formula_datetime_table_source <- data.table::as.data.table(formula_datetime_flavor_source)
data.table::setkey(formula_datetime_table_source, marker)
assert_generated_formula_datetime_flavor(
  formula_datetime_table_session_id,
  "formula_datetime_table",
  formula_datetime_table_source
)
assert_generated_formula_datetime_flavor(
  formula_datetime_collapse_frame_session_id,
  "formula_datetime_collapse_frame",
  collapse::qDF(formula_datetime_flavor_source)
)
assert_generated_formula_datetime_flavor(
  formula_datetime_collapse_tibble_session_id,
  "formula_datetime_collapse_tibble",
  collapse::qTBL(formula_datetime_flavor_source)
)
assert_generated_formula_datetime_flavor(
  formula_datetime_collapse_table_session_id,
  "formula_datetime_collapse_table",
  collapse::qDT(formula_datetime_flavor_source)
)

formula_datetime_s3_isolation_child <- function(frame_contract_path, kernel_exports_path, kernel_agent_path) {
  sys.source(frame_contract_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_exports_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_agent_path, envir = .GlobalEnv, keep.source = FALSE)
  if (!requireNamespace("data.table", quietly = TRUE) || !requireNamespace("jsonlite", quietly = TRUE)) {
    stop("the Formula/Datetime S3-isolation child requires data.table and jsonlite", call. = FALSE)
  }

  assert_child <- function(condition, message) {
    if (!isTRUE(condition)) stop(message, call. = FALSE)
  }
  source_environment <- new.env(parent = emptyenv())
  source_environment$formula_base <- data.frame(x = c(1, 2), check.names = FALSE, row.names = c("a", "b"))
  source_environment$datetime_base <- data.frame(
    day = as.Date(c("2026-01-01", NA)),
    check.names = FALSE,
    row.names = c("a", "b")
  )
  source_environment$formula_table <- data.table::data.table(x = c(1, 2))
  source_environment$datetime_table <- data.table::data.table(day = as.Date(c("2026-01-01", NA)))
  source_environment$categorical_table <- data.table::data.table(
    primary_key = c("a", "b", "c"),
    tags = c("x", "x|y", NA_character_)
  )
  source_environment$categorical_numeric <- data.frame(
    number = c(1.5, 2),
    category = factor(c("b", "a")),
    instant = as.POSIXct(c("2026-01-01 00:00:00", "2026-01-01 01:00:00"), tz = "UTC"),
    elapsed = as.difftime(c(1, 2), units = "hours"),
    retained = 1:2,
    check.names = FALSE
  )
  source_environment$categorical_dynamic <- data.frame(
    cat1 = factor(c("a", "b")),
    cat2 = factor(c("x", "y")),
    keep = 1:2,
    check.names = FALSE
  )
  source_environment$categorical_drop <- data.frame(
    drop = 1:2,
    category = c("a", "b"),
    keep = 3:4,
    check.names = FALSE
  )
  data.table::setkey(source_environment$categorical_table, primary_key)
  source_bytes <- lapply(
    c("formula_base", "datetime_base", "formula_table", "datetime_table", "categorical_table", "categorical_numeric", "categorical_dynamic", "categorical_drop"),
    function(variable_name) serialize(source_environment[[variable_name]], NULL, version = 3L)
  )
  names(source_bytes) <- c("formula_base", "datetime_base", "formula_table", "datetime_table", "categorical_table", "categorical_numeric", "categorical_dynamic", "categorical_drop")

  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, source_environment)
  on.exit(agent$dispose(), add = TRUE)
  any_duplicated_method_keys <- c("anyDuplicated.character", "anyDuplicated.integer")
  any_duplicated_calls <- new.env(parent = emptyenv())
  for (method_key in any_duplicated_method_keys) any_duplicated_calls[[method_key]] <- 0L
  poison_any_duplicated <- function(method_key) {
    force(method_key)
    function(...) {
      any_duplicated_calls[[method_key]] <- any_duplicated_calls[[method_key]] + 1L
      stop(sprintf("caller S3 poison dispatched through %s", method_key), call. = FALSE)
    }
  }
  registerS3method(
    "anyDuplicated",
    "character",
    poison_any_duplicated("anyDuplicated.character"),
    envir = .GlobalEnv
  )
  registerS3method(
    "anyDuplicated",
    "integer",
    poison_any_duplicated("anyDuplicated.integer"),
    envir = .GlobalEnv
  )
  assert_no_any_duplicated_calls <- function(label) {
    observed <- vapply(
      any_duplicated_method_keys,
      function(method_key) any_duplicated_calls[[method_key]],
      integer(1L),
      USE.NAMES = TRUE
    )
    if (any(observed != 0L)) {
      dispatched <- observed[observed != 0L]
      stop(
        sprintf(
          "%s dispatched caller anyDuplicated S3 methods: %s",
          label,
          paste(sprintf("%s=%d", names(dispatched), dispatched), collapse = ", ")
        ),
        call. = FALSE
      )
    }
  }
  request_number <- 0L
  page <- list(
    rowOffset = 0L,
    rowLimit = 10L,
    columnOffset = 0L,
    columnLimit = 10L,
    view = list(filters = I(list()), sorts = I(list()))
  )
  dispatch <- function(kind, payload) {
    if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
    request_number <<- request_number + 1L
    encoded <- jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = sprintf("11111111-1111-4111-8111-%012d", request_number),
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE,
      null = "null",
      na = "null"
    )
    jsonlite::fromJSON(agent$dispatch_json(as.character(encoded)), simplifyVector = FALSE)$response
  }
  formula_step <- function(id) {
    list(
      id = id,
      kind = "formula",
      params = list(
        leftColumn = list(id = "r:c:0", name = "x"),
        operator = "add",
        value = 2,
        newColumn = "y"
      )
    )
  }
  datetime_step <- function(id) {
    list(
      id = id,
      kind = "formatDatetime",
      params = list(
        column = list(id = "r:c:0", name = "day"),
        format = "%d/%m/%Y",
        newColumn = "formatted"
      )
    )
  }
  categorical_step <- function(id) {
    list(
      id = id,
      kind = "multiLabelBinarize",
      params = list(
        column = list(id = "r:c:1", name = "tags"),
        delimiter = "|",
        prefix = "tag_"
      )
    )
  }
  categorical_numeric_step <- function(id) {
    list(
      id = id,
      kind = "oneHotEncode",
      params = list(
        columns = I(list(
          list(id = "r:c:0", name = "number"),
          list(id = "r:c:1", name = "category"),
          list(id = "r:c:2", name = "instant"),
          list(id = "r:c:3", name = "elapsed")
        )),
        dropOriginal = FALSE
      )
    )
  }
  categorical_dynamic_step <- function(id, column_id, column_name) {
    list(
      id = id,
      kind = "oneHotEncode",
      params = list(
        columns = I(list(list(id = column_id, name = column_name))),
        dropOriginal = FALSE
      )
    )
  }
  prepare_case <- function(variable_name, session_id, step) {
    opened <- dispatch("openSession", list(sessionId = session_id, variableName = variable_name, page = page))
    assert_child(identical(opened$kind, "page"), sprintf("could not open S3-isolation case %s", variable_name))
    previewed <- dispatch(
      "previewStep",
      list(sessionId = session_id, revision = 0L, step = step, page = page)
    )
    assert_child(
      identical(previewed$kind, "stepPreview"),
      sprintf("could not prepare S3-isolation case %s", variable_name)
    )
    applied <- dispatch(
      "applyDraft",
      list(sessionId = session_id, revision = previewed$revision, page = page)
    )
    assert_child(
      identical(applied$kind, "planUpdated"),
      sprintf("could not compile S3-isolation case %s", variable_name)
    )
    undone <- dispatch(
      "undoStep",
      list(sessionId = session_id, revision = applied$revision, page = page)
    )
    assert_child(
      identical(undone$kind, "planUpdated"),
      sprintf("could not reset S3-isolation case %s", variable_name)
    )
    list(
      variableName = variable_name,
      sessionId = session_id,
      revision = undone$revision,
      step = step,
      code = applied$code,
      outputName = switch(step$kind, formula = "y", formatDatetime = "formatted", multiLabelBinarize = "tag_x")
    )
  }
  cases <- list(
    formula_base = prepare_case(
      "formula_base",
      "11111111-1111-4111-8111-111111111111",
      formula_step("formula-base")
    ),
    datetime_base = prepare_case(
      "datetime_base",
      "22222222-2222-4222-8222-222222222222",
      datetime_step("datetime-base")
    ),
    formula_table = prepare_case(
      "formula_table",
      "33333333-3333-4333-8333-333333333333",
      formula_step("formula-table")
    ),
    datetime_table = prepare_case(
      "datetime_table",
      "44444444-4444-4444-8444-444444444444",
      datetime_step("datetime-table")
    ),
    categorical_table = prepare_case(
      "categorical_table",
      "55555555-5555-4555-8555-555555555555",
      categorical_step("categorical-table")
    )
  )
  categorical_numeric_case <- prepare_case(
    "categorical_numeric",
    "66666666-6666-4666-8666-666666666666",
    categorical_numeric_step("categorical-numeric")
  )
  categorical_dynamic_session_id <- "77777777-7777-4777-8777-777777777777"
  categorical_dynamic_opened <- dispatch(
    "openSession",
    list(
      sessionId = categorical_dynamic_session_id,
      variableName = "categorical_dynamic",
      page = page
    )
  )
  assert_child(
    identical(categorical_dynamic_opened$kind, "page"),
    "could not open the dynamic categorical S3-isolation case"
  )
  categorical_dynamic_first_step <- categorical_dynamic_step(
    "categorical-dynamic-first",
    "r:c:0",
    "cat1"
  )
  categorical_dynamic_first_preview <- dispatch(
    "previewStep",
    list(
      sessionId = categorical_dynamic_session_id,
      revision = 0L,
      step = categorical_dynamic_first_step,
      page = page
    )
  )
  categorical_dynamic_first_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = categorical_dynamic_session_id,
      revision = categorical_dynamic_first_preview$revision,
      page = page
    )
  )
  assert_child(
    identical(categorical_dynamic_first_apply$kind, "planUpdated"),
    "could not apply the first dynamic categorical S3-isolation step"
  )
  categorical_dynamic_second_step <- categorical_dynamic_step(
    "categorical-dynamic-second",
    "r:c:1",
    "cat2"
  )
  categorical_dynamic_second_preview <- dispatch(
    "previewStep",
    list(
      sessionId = categorical_dynamic_session_id,
      revision = categorical_dynamic_first_apply$revision,
      step = categorical_dynamic_second_step,
      page = page
    )
  )
  categorical_dynamic_second_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = categorical_dynamic_session_id,
      revision = categorical_dynamic_second_preview$revision,
      page = page
    )
  )
  assert_child(
    identical(categorical_dynamic_second_apply$kind, "planUpdated"),
    "could not apply the second dynamic categorical S3-isolation step"
  )
  categorical_dynamic_code <- categorical_dynamic_second_apply$code
  assert_no_any_duplicated_calls("live categorical preparation")
  categorical_dynamic_changed <- data.frame(
    cat1 = factor(c("a", "b", "c")),
    cat2 = factor(c("x", "y", "z")),
    keep = 1:3,
    check.names = FALSE
  )
  categorical_dynamic_changed_bytes <- serialize(
    categorical_dynamic_changed,
    NULL,
    version = 3L
  )
  categorical_dynamic_expected_first <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
    categorical_dynamic_changed,
    1L,
    "cat1",
    "_",
    FALSE
  )$value
  categorical_dynamic_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
    categorical_dynamic_expected_first,
    2L,
    "cat2",
    "_",
    FALSE
  )$value
  assert_no_any_duplicated_calls("live changed-cardinality categorical replay")
  categorical_drop_session_id <- "88888888-8888-4888-8888-888888888888"
  categorical_drop_opened <- dispatch(
    "openSession",
    list(
      sessionId = categorical_drop_session_id,
      variableName = "categorical_drop",
      page = page
    )
  )
  assert_child(
    identical(categorical_drop_opened$kind, "page"),
    "could not open the drop-before-categorical S3-isolation case"
  )
  categorical_drop_preview <- dispatch(
    "previewStep",
    list(
      sessionId = categorical_drop_session_id,
      revision = 0L,
      step = list(
        id = "categorical-drop-first",
        kind = "dropColumns",
        params = list(columns = I(list(list(id = "r:c:0", name = "drop"))))
      ),
      page = page
    )
  )
  categorical_drop_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = categorical_drop_session_id,
      revision = categorical_drop_preview$revision,
      page = page
    )
  )
  categorical_drop_one_hot_preview <- dispatch(
    "previewStep",
    list(
      sessionId = categorical_drop_session_id,
      revision = categorical_drop_apply$revision,
      step = categorical_dynamic_step(
        "categorical-after-drop",
        "r:c:1",
        "category"
      ),
      page = page
    )
  )
  categorical_drop_one_hot_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = categorical_drop_session_id,
      revision = categorical_drop_one_hot_preview$revision,
      page = page
    )
  )
  assert_child(
    identical(categorical_drop_one_hot_apply$kind, "planUpdated"),
    "could not compile the drop-before-categorical S3-isolation plan"
  )
  categorical_drop_code <- categorical_drop_one_hot_apply$code
  categorical_drop_expected_first <- openwrangler_r_frame_contract$drop_columns_at(
    source_environment$categorical_drop,
    1L,
    "drop"
  )
  categorical_drop_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
    categorical_drop_expected_first,
    1L,
    "category",
    "_",
    FALSE
  )$value
  assert_no_any_duplicated_calls("live drop-before-categorical replay")
  categorical_numeric_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
    source_environment$categorical_numeric,
    c(1L, 2L, 3L, 4L),
    c("number", "category", "instant", "elapsed"),
    "_",
    FALSE
  )$value
  for (variable_name in names(source_bytes)) {
    assert_child(
      identical(serialize(source_environment[[variable_name]], NULL, version = 3L), source_bytes[[variable_name]]),
      sprintf("preparing %s mutated its source", variable_name)
    )
  }

  predecessor_calls <- new.env(parent = emptyenv())
  predecessor_calls$unique.integer <- 0L
  predecessor_calls$sort.integer <- 0L
  poison_predecessor <- function(method_key) {
    force(method_key)
    function(...) {
      predecessor_calls[[method_key]] <- predecessor_calls[[method_key]] + 1L
      stop(sprintf("caller S3 poison dispatched through %s", method_key), call. = FALSE)
    }
  }
  registerS3method(
    "unique",
    "integer",
    poison_predecessor("unique.integer"),
    envir = .GlobalEnv
  )
  registerS3method(
    "sort",
    "integer",
    poison_predecessor("sort.integer"),
    envir = .GlobalEnv
  )
  categorical_drop_environment <- new.env(parent = baseenv())
  assign(
    "categorical_drop",
    unserialize(source_bytes$categorical_drop),
    envir = categorical_drop_environment
  )
  registerS3method("anyDuplicated", "character", base::anyDuplicated.default, envir = .GlobalEnv)
  eval(parse(text = categorical_drop_code), envir = categorical_drop_environment)
  registerS3method("anyDuplicated", "character", poison_any_duplicated("anyDuplicated.character"), envir = .GlobalEnv)
  categorical_drop_generated <- get(
    "open_wrangler_result",
    envir = categorical_drop_environment,
    inherits = FALSE
  )
  assert_child(
    identical(categorical_drop_generated, categorical_drop_expected),
    "generated drop-before-categorical code changed values under caller S3 poisoning"
  )
  assert_child(
    identical(
      serialize(
        get("categorical_drop", envir = categorical_drop_environment, inherits = FALSE),
        NULL,
        version = 3L
      ),
      source_bytes$categorical_drop
    ),
    "generated drop-before-categorical code mutated its source"
  )
  assert_child(
    identical(predecessor_calls$unique.integer, 0L) &&
      identical(predecessor_calls$sort.integer, 0L),
    "generated drop-before-categorical code dispatched unique.integer or sort.integer"
  )
  assert_no_any_duplicated_calls("generated drop-before-categorical")
  registerS3method(
    "unique",
    "integer",
    function(x, ...) base::unique.default(x, ...),
    envir = .GlobalEnv
  )
  registerS3method(
    "sort",
    "integer",
    function(x, decreasing = FALSE, ...) base::sort.int(x, decreasing = decreasing, ...),
    envir = .GlobalEnv
  )

  method_keys <- c(
    "names.data.frame",
    "names<-.data.frame",
    "length.data.frame",
    "length.Date",
    "is.na.Date",
    "names.data.table",
    "sort.character",
    "names.CallRoutine",
    "[[.CallRoutine",
    "[[.DLLInfo",
    "[[.DLLInfoReference",
    "[[.DLLRegisteredRoutines",
    "[[.NativeRoutineList"
  )
  calls <- new.env(parent = emptyenv())
  for (method_key in method_keys) calls[[method_key]] <- 0L
  poison_method <- function(method_key) {
    force(method_key)
    function(...) {
      calls[[method_key]] <- calls[[method_key]] + 1L
      stop(sprintf("caller S3 poison dispatched through %s", method_key), call. = FALSE)
    }
  }
  registrations <- list(
    c("names", "data.frame", "names.data.frame"),
    c("names<-", "data.frame", "names<-.data.frame"),
    c("length", "data.frame", "length.data.frame"),
    c("length", "Date", "length.Date"),
    c("is.na", "Date", "is.na.Date"),
    c("names", "data.table", "names.data.table"),
    c("names", "CallRoutine", "names.CallRoutine"),
    c("[[", "CallRoutine", "[[.CallRoutine"),
    c("[[", "DLLInfo", "[[.DLLInfo"),
    c("[[", "DLLInfoReference", "[[.DLLInfoReference"),
    c("[[", "DLLRegisteredRoutines", "[[.DLLRegisteredRoutines"),
    c("[[", "NativeRoutineList", "[[.NativeRoutineList")
  )
  for (registration in registrations) {
    registerS3method(
      registration[[1L]],
      registration[[2L]],
      poison_method(registration[[3L]]),
      envir = .GlobalEnv
    )
  }
  reset_calls <- function() {
    for (method_key in method_keys) calls[[method_key]] <- 0L
  }
  assert_no_calls <- function(label) {
    observed <- vapply(method_keys, function(method_key) calls[[method_key]], integer(1L), USE.NAMES = TRUE)
    if (any(observed != 0L)) {
      dispatched <- observed[observed != 0L]
      stop(
        sprintf(
          "%s dispatched caller S3 methods: %s",
          label,
          paste(sprintf("%s=%d", names(dispatched), dispatched), collapse = ", ")
        ),
        call. = FALSE
      )
    }
  }
  live_values <- function(response, output_name, output_kind) {
    position <- match(
      output_name,
      vapply(response$page$schema, function(column) base::.subset2(column, "name"), character(1L))
    )
    assert_child(!is.na(position), sprintf("live S3-isolation page omitted %s", output_name))
    if (identical(output_kind, "formula")) {
      vapply(response$page$page$rows, function(row) {
        cell <- base::.subset2(base::.subset2(row, "values"), position)
        if (identical(base::.subset2(cell, "kind"), "null")) NA_real_ else as.double(base::.subset2(cell, "raw"))
      }, double(1L), USE.NAMES = FALSE)
    } else if (identical(output_kind, "categorical")) {
      vapply(response$page$page$rows, function(row) {
        cell <- base::.subset2(base::.subset2(row, "values"), position)
        if (identical(base::.subset2(cell, "kind"), "null")) NA_integer_ else as.integer(base::.subset2(cell, "raw"))
      }, integer(1L), USE.NAMES = FALSE)
    } else {
      vapply(response$page$page$rows, function(row) {
        cell <- base::.subset2(base::.subset2(row, "values"), position)
        if (identical(base::.subset2(cell, "kind"), "null")) NA_character_ else as.character(base::.subset2(cell, "raw"))
      }, character(1L), USE.NAMES = FALSE)
    }
  }

  reset_calls()
  for (case_name in names(cases)) {
    case <- cases[[case_name]]
    is_formula <- identical(case$step$kind, "formula")
    is_categorical <- identical(case$step$kind, "multiLabelBinarize")
    output_kind <- if (is_formula) "formula" else if (is_categorical) "categorical" else "datetime"
    expected <- if (is_formula) c(3, 4) else if (is_categorical) c(1L, 1L, 0L) else c("01/01/2026", NA_character_)
    if (is_categorical) {
      registerS3method(
        "sort",
        "character",
        poison_method("sort.character"),
        envir = .GlobalEnv
      )
    }
    reset_calls()
    previewed <- dispatch(
      "previewStep",
      list(
        sessionId = case$sessionId,
        revision = case$revision,
        step = case$step,
        page = page
      )
    )
    assert_child(
      identical(previewed$kind, "stepPreview"),
      sprintf("live %s failed under caller S3 poisoning", case_name)
    )
    assert_child(
      identical(live_values(previewed, case$outputName, output_kind), expected),
      sprintf("live %s changed values under caller S3 poisoning", case_name)
    )
    assert_child(
      identical(
        serialize(source_environment[[case$variableName]], NULL, version = 3L),
        source_bytes[[case$variableName]]
      ),
      sprintf("live %s mutated its source under caller S3 poisoning", case_name)
    )
    assert_no_calls(sprintf("live %s", case_name))
  }

  # Generated R code uses idiomatic names(df), ncol(df), and is.na(x) directly.
  # Restore ordinary data.frame / Date S3 methods before evaluating generated code.
  registerS3method("names", "data.frame", function(x) base::attr(x, "names", exact = TRUE), envir = .GlobalEnv)
  registerS3method("names<-", "data.frame", function(x, value) { base::attr(x, "names") <- value; x }, envir = .GlobalEnv)
  registerS3method("length", "data.frame", function(x) base::length(base::unclass(x)), envir = .GlobalEnv)
  registerS3method("length", "Date", function(x) base::length(base::unclass(x)), envir = .GlobalEnv)
  registerS3method("is.na", "Date", function(x) base::is.na(base::unclass(x)), envir = .GlobalEnv)
  registerS3method("names", "data.table", function(x) base::attr(x, "names", exact = TRUE), envir = .GlobalEnv)
  registerS3method("anyDuplicated", "character", base::anyDuplicated.default, envir = .GlobalEnv)
  for (case_name in names(cases)) {
    case <- cases[[case_name]]
    is_formula <- identical(case$step$kind, "formula")
    is_categorical <- identical(case$step$kind, "multiLabelBinarize")
    output_kind <- if (is_formula) "formula" else if (is_categorical) "categorical" else "datetime"
    expected <- if (is_formula) c(3, 4) else if (is_categorical) c(1L, 1L, 0L) else c("01/01/2026", NA_character_)

    reset_calls()
    evaluation_environment <- new.env(parent = baseenv())
    assign(
      case$variableName,
      unserialize(source_bytes[[case$variableName]]),
      envir = evaluation_environment
    )
    eval(parse(text = case$code), envir = evaluation_environment)
    generated <- get("open_wrangler_result", envir = evaluation_environment, inherits = FALSE)
    assert_child(
      identical(unname(base::.subset2(generated, case$outputName)), expected),
      sprintf("generated %s changed values under caller S3 poisoning", case_name)
    )
    assert_child(
      identical(
        serialize(
          get(case$variableName, envir = evaluation_environment, inherits = FALSE),
          NULL,
          version = 3L
        ),
        source_bytes[[case$variableName]]
      ),
      sprintf("generated %s mutated its source under caller S3 poisoning", case_name)
    )
    if (grepl("table", case_name, fixed = TRUE)) {
      assert_child(
        identical(data.table:::selfrefok(generated), 1L),
        sprintf("generated %s retained an invalid data.table self-reference", case_name)
      )
    }
    assert_no_calls(sprintf("generated %s", case_name))
  }

  reset_calls()
  categorical_dynamic_environment <- new.env(parent = baseenv())
  assign(
    "categorical_dynamic",
    unserialize(categorical_dynamic_changed_bytes),
    envir = categorical_dynamic_environment
  )
  eval(parse(text = categorical_dynamic_code), envir = categorical_dynamic_environment)
  categorical_dynamic_generated <- get(
    "open_wrangler_result",
    envir = categorical_dynamic_environment,
    inherits = FALSE
  )
  assert_child(
    identical(categorical_dynamic_generated, categorical_dynamic_expected),
    "generated multi-step categorical code changed values under caller S3 poisoning"
  )
  assert_child(
    identical(
      serialize(
        get("categorical_dynamic", envir = categorical_dynamic_environment, inherits = FALSE),
        NULL,
        version = 3L
      ),
      categorical_dynamic_changed_bytes
    ),
    "generated multi-step categorical code mutated its changed-cardinality source"
  )
  assert_no_calls("generated multi-step categorical")
  assert_no_any_duplicated_calls("generated multi-step categorical")
  reset_calls()
  categorical_numeric_environment <- new.env(parent = baseenv())
  assign(
    "categorical_numeric",
    unserialize(source_bytes$categorical_numeric),
    envir = categorical_numeric_environment
  )
  eval(parse(text = categorical_numeric_case$code), envir = categorical_numeric_environment)
  categorical_numeric_generated <- get(
    "open_wrangler_result",
    envir = categorical_numeric_environment,
    inherits = FALSE
  )
  assert_child(
    identical(categorical_numeric_generated, categorical_numeric_expected),
    "generated categorical code used caller format/unique/duplicated/sort S3 methods"
  )
  assert_child(
    identical(
      serialize(
        get("categorical_numeric", envir = categorical_numeric_environment, inherits = FALSE),
        NULL,
        version = 3L
      ),
      source_bytes$categorical_numeric
    ),
    "generated categorical attributed-level replay mutated its source"
  )
  assert_no_calls("generated categorical attributed factor levels")
  assert_no_any_duplicated_calls("isolated categorical lifecycle")
}

formula_datetime_s3_isolation_script <- tempfile(fileext = ".R")
writeLines(
  c(
    "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
    "invisible(assert_no_warning({",
    "formula_datetime_s3_isolation_child <-",
    deparse(formula_datetime_s3_isolation_child, width.cutoff = 500L),
    paste0(
      "formula_datetime_s3_isolation_child(",
      "commandArgs(trailingOnly = TRUE)[[1L]], ",
      "commandArgs(trailingOnly = TRUE)[[2L]], ",
      "commandArgs(trailingOnly = TRUE)[[3L]])"
    ),
    "}, \"Formula and datetime S3-isolation child\"))"
  ),
  formula_datetime_s3_isolation_script,
  useBytes = TRUE
)
formula_datetime_s3_isolation_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c(
    "--vanilla",
    formula_datetime_s3_isolation_script,
    normalizePath("r/openwrangler_runtime/frame_contract.R"),
    normalizePath("r/openwrangler_runtime/kernel_exports.R"),
    normalizePath("r/openwrangler_runtime/kernel_agent.R")
  ),
  stdout = TRUE,
  stderr = TRUE
)
formula_datetime_s3_isolation_status <- attr(
  formula_datetime_s3_isolation_output,
  "status",
  exact = TRUE
)
if (!is.null(formula_datetime_s3_isolation_status) && formula_datetime_s3_isolation_status != 0L) {
  stop(
    paste(
      c(
        "Formula/Datetime caller-S3-isolation child failed",
        formula_datetime_s3_isolation_output
      ),
      collapse = "\n"
    ),
    call. = FALSE
  )
}
unlink(formula_datetime_s3_isolation_script)

categorical_attributed_metadata_s3_child <- function(frame_contract_path, kernel_exports_path, kernel_agent_path) {
  sys.source(frame_contract_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_exports_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_agent_path, envir = .GlobalEnv, keep.source = FALSE)
  if (!requireNamespace("data.table", quietly = TRUE) || !requireNamespace("jsonlite", quietly = TRUE)) {
    stop("the categorical attributed-metadata child requires data.table and jsonlite", call. = FALSE)
  }

  assert_child <- function(condition, message) {
    if (!isTRUE(condition)) stop(message, call. = FALSE)
  }
  source_environment <- new.env(parent = emptyenv())
  source_environment$categorical_metadata <- data.frame(
    category = factor(c("b", "a")),
    instant = as.POSIXct(c("2026-01-01 00:00:00", "2026-01-01 01:00:00"), tz = "UTC"),
    elapsed = as.difftime(c(1, 2), units = "hours"),
    retained = 1:2,
    check.names = FALSE
  )
  attr(source_environment$categorical_metadata$category, "levels") <- structure(
    attr(source_environment$categorical_metadata$category, "levels", exact = TRUE),
    class = "AsIs"
  )
  attr(source_environment$categorical_metadata$instant, "tzone") <- structure(
    "UTC",
    names = "zone",
    comment = "accepted metadata",
    class = "AsIs"
  )
  attr(source_environment$categorical_metadata$elapsed, "units") <- structure(
    "hours",
    names = "units",
    comment = "accepted metadata",
    class = "AsIs"
  )
  source_environment$categorical_key <- data.table::data.table(
    primary_key = c("a", "b", "c"),
    tags = c("x", "x|y", NA_character_)
  )
  data.table::setkey(source_environment$categorical_key, primary_key)
  categorical_key_attr <- attr(source_environment$categorical_key, "sorted", exact = TRUE)
  data.table::setattr(categorical_key_attr, "class", "AsIs")
  source_environment$clone_names <- data.frame(left = c(1L, 2L), right = c(3L, 4L), check.names = FALSE)
  attr(source_environment$clone_names, "names") <- I(c("left", "right"))
  assert_child(
    identical(attr(source_environment$clone_names, "names", exact = TRUE), I(c("left", "right"))),
    "the caller-S3 clone fixture lost classed frame names before dispatch"
  )
  metadata_source_bytes <- serialize(
    source_environment$categorical_metadata,
    NULL,
    version = 3L
  )
  key_source_bytes <- serialize(
    source_environment$categorical_key,
    NULL,
    version = 3L
  )
  clone_source_bytes <- serialize(source_environment$clone_names, NULL, version = 3L)
  metadata_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
    source_environment$categorical_metadata,
    c(1L, 2L, 3L),
    c("category", "instant", "elapsed"),
    "_",
    FALSE
  )$value
  key_expected <- openwrangler_r_frame_contract$multi_label_binarize_column_at(
    source_environment$categorical_key,
    2L,
    "tags",
    "|",
    "tag_",
    FALSE
  )$value

  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, source_environment)
  on.exit(agent$dispose(), add = TRUE)
  request_number <- 0L
  page <- list(
    rowOffset = 0L,
    rowLimit = 10L,
    columnOffset = 0L,
    columnLimit = 20L,
    view = list(filters = I(list()), sorts = I(list()))
  )
  dispatch <- function(kind, payload) {
    if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
    request_number <<- request_number + 1L
    request <- jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = sprintf("99999999-9999-4999-8999-%012d", request_number),
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE,
      null = "null",
      na = "null"
    )
    jsonlite::fromJSON(agent$dispatch_json(as.character(request)), simplifyVector = FALSE)$response
  }
  compile_case <- function(variable_name, session_id, step) {
    opened <- dispatch(
      "openSession",
      list(sessionId = session_id, variableName = variable_name, page = page)
    )
    assert_child(
      identical(opened$kind, "page"),
      sprintf(
        "could not open %s: %s",
        variable_name,
        if (is.null(opened$message)) "no diagnostic" else opened$message
      )
    )
    previewed <- dispatch(
      "previewStep",
      list(sessionId = session_id, revision = 0L, step = step, page = page)
    )
    assert_child(
      identical(previewed$kind, "stepPreview"),
      sprintf(
        "could not preview %s: %s",
        variable_name,
        if (is.null(previewed$message)) "no diagnostic" else previewed$message
      )
    )
    applied <- dispatch(
      "applyDraft",
      list(sessionId = session_id, revision = previewed$revision, page = page)
    )
    assert_child(
      identical(applied$kind, "planUpdated"),
      sprintf("could not compile %s", variable_name)
    )
    applied$code
  }
  metadata_code <- compile_case(
    "categorical_metadata",
    "99999999-9999-4999-8999-999999999991",
    list(
      id = "attributed-metadata",
      kind = "oneHotEncode",
      params = list(
        columns = I(list(
          list(id = "r:c:0", name = "category"),
          list(id = "r:c:1", name = "instant"),
          list(id = "r:c:2", name = "elapsed")
        )),
        dropOriginal = FALSE
      )
    )
  )
  key_code <- compile_case(
    "categorical_key",
    "99999999-9999-4999-8999-999999999992",
    list(
      id = "attributed-key",
      kind = "multiLabelBinarize",
      params = list(
        column = list(id = "r:c:1", name = "tags"),
        delimiter = "|",
        prefix = "tag_"
      )
    )
  )
  assert_child(
    identical(
      serialize(source_environment$categorical_metadata, NULL, version = 3L),
      metadata_source_bytes
    ) && identical(
      serialize(source_environment$categorical_key, NULL, version = 3L),
      key_source_bytes
    ),
    "preparing attributed categorical cases mutated a source"
  )

  method_keys <- c("[[.AsIs", "anyNA.AsIs", "is.na.AsIs", "length.AsIs", "Ops.AsIs", "c.AsIs")
  calls <- new.env(parent = emptyenv())
  for (method_key in method_keys) calls[[method_key]] <- 0L
  poison_method <- function(method_key) {
    force(method_key)
    function(...) {
      calls[[method_key]] <- calls[[method_key]] + 1L
      stop(sprintf("caller S3 poison dispatched through %s", method_key), call. = FALSE)
    }
  }
  registrations <- list(
    c("[[", "AsIs", "[[.AsIs"),
    c("anyNA", "AsIs", "anyNA.AsIs"),
    c("is.na", "AsIs", "is.na.AsIs"),
    c("length", "AsIs", "length.AsIs"),
    c("Ops", "AsIs", "Ops.AsIs"),
    c("c", "AsIs", "c.AsIs")
  )
  for (registration in registrations) {
    registerS3method(
      base::.subset2(registration, 1L),
      base::.subset2(registration, 2L),
      poison_method(base::.subset2(registration, 3L)),
      envir = .GlobalEnv
    )
  }
  assert_no_calls <- function(label) {
    observed <- vapply(
      method_keys,
      function(method_key) calls[[method_key]],
      integer(1L),
      USE.NAMES = TRUE
    )
    if (any(observed != 0L)) {
      dispatched <- observed[observed != 0L]
      stop(
        sprintf(
          "%s dispatched caller S3 methods: %s",
          label,
          paste(sprintf("%s=%d", names(dispatched), dispatched), collapse = ", ")
        ),
        call. = FALSE
      )
    }
  }

  clone_code <- compile_case(
    "clone_names",
    "99999999-9999-4999-8999-999999999993",
    list(
      id = "classed-frame-name-clone",
      kind = "cloneColumn",
      params = list(column = list(id = "r:c:1", name = "right"), newName = "right copy")
    )
  )
  assert_no_calls("live Clone Column with classed frame names")
  clone_environment <- new.env(parent = .GlobalEnv)
  assign("clone_names", unserialize(clone_source_bytes), envir = clone_environment)
  eval(parse(text = clone_code), envir = clone_environment)
  clone_generated <- get("open_wrangler_result", envir = clone_environment, inherits = FALSE)
  assert_child(
    identical(attr(clone_generated, "names", exact = TRUE), c("left", "right", "right copy")) &&
      identical(base::.subset2(clone_generated, 3L), c(3L, 4L)),
    "generated Clone Column did not canonicalize classed frame names"
  )
  assert_child(
    identical(
      serialize(get("clone_names", envir = clone_environment, inherits = FALSE), NULL, version = 3L),
      clone_source_bytes
    ) && identical(serialize(source_environment$clone_names, NULL, version = 3L), clone_source_bytes),
    "live or generated Clone Column mutated its classed-name source"
  )
  assert_no_calls("generated Clone Column with classed frame names")
  assert_frame_columns <- function(actual, expected, label) {
    actual_count <- base::length(base::unclass(actual))
    expected_count <- base::length(base::unclass(expected))
    assert_child(
      identical(attr(actual, "names", exact = TRUE), attr(expected, "names", exact = TRUE)) &&
        identical(actual_count, expected_count) &&
        all(vapply(seq_len(actual_count), function(column_index) {
          identical(base::.subset2(actual, column_index), base::.subset2(expected, column_index))
        }, logical(1L), USE.NAMES = FALSE)),
      label
    )
  }

  encode_response <- get(
    "encode_response",
    envir = environment(openwrangler_r_kernel_agent$new_agent),
    inherits = FALSE
  )
  beta <- intToUtf8(946L)
  encoded_response <- encode_response(list(
    listPayload = I(list(list(name = beta))),
    characterPayload = I(beta)
  ))
  decoded_response <- jsonlite::fromJSON(encoded_response, simplifyVector = FALSE)
  assert_child(
    identical(base::.subset2(base::.subset2(decoded_response$listPayload, 1L), "name"), beta) &&
      identical(base::.subset2(decoded_response$characterPayload, 1L), beta),
    "ASCII response encoding changed AsIs list or character arrays"
  )
  assert_no_calls("ASCII AsIs response encoding")

  metadata_environment <- new.env(parent = baseenv())
  assign(
    "categorical_metadata",
    unserialize(metadata_source_bytes),
    envir = metadata_environment
  )
  eval(parse(text = metadata_code), envir = metadata_environment)
  metadata_generated <- get("open_wrangler_result", envir = metadata_environment, inherits = FALSE)
  assert_frame_columns(
    metadata_generated,
    metadata_expected,
    "generated categorical code changed attributed semantic metadata values or schema"
  )
  assert_child(
    identical(
      serialize(
        get("categorical_metadata", envir = metadata_environment, inherits = FALSE),
        NULL,
        version = 3L
      ),
      metadata_source_bytes
    ),
    "generated categorical attributed-metadata replay mutated its source"
  )
  assert_no_calls("generated categorical attributed semantic metadata")

  key_environment <- new.env(parent = baseenv())
  assign("categorical_key", unserialize(key_source_bytes), envir = key_environment)
  eval(parse(text = key_code), envir = key_environment)
  key_generated <- get("open_wrangler_result", envir = key_environment, inherits = FALSE)
  assert_frame_columns(
    key_generated,
    key_expected,
    "generated categorical code changed attributed-key values or schema"
  )
  assert_child(
    identical(attr(key_generated, "sorted", exact = TRUE), "primary_key"),
    "generated categorical code did not canonicalize its retained key"
  )
  assert_child(
    identical(data.table:::selfrefok(key_generated), 1L),
    "generated attributed-key categorical replay retained an invalid self-reference"
  )
  assert_child(
    identical(
      serialize(
        get("categorical_key", envir = key_environment, inherits = FALSE),
        NULL,
        version = 3L
      ),
      key_source_bytes
    ),
    "generated attributed-key categorical replay mutated its source"
  )
  assert_no_calls("generated categorical attributed data.table key")
}

categorical_attributed_metadata_s3_script <- tempfile(fileext = ".R")
writeLines(
  c(
    "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
    "invisible(assert_no_warning({",
    "categorical_attributed_metadata_s3_child <-",
    deparse(categorical_attributed_metadata_s3_child, width.cutoff = 500L),
    paste0(
      "categorical_attributed_metadata_s3_child(",
      "commandArgs(trailingOnly = TRUE)[[1L]], ",
      "commandArgs(trailingOnly = TRUE)[[2L]], ",
      "commandArgs(trailingOnly = TRUE)[[3L]])"
    ),
    "}, \"categorical attributed metadata S3-isolation child\"))"
  ),
  categorical_attributed_metadata_s3_script,
  useBytes = TRUE
)
categorical_attributed_metadata_s3_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c(
    "--vanilla",
    categorical_attributed_metadata_s3_script,
    normalizePath("r/openwrangler_runtime/frame_contract.R"),
    normalizePath("r/openwrangler_runtime/kernel_exports.R"),
    normalizePath("r/openwrangler_runtime/kernel_agent.R")
  ),
  stdout = TRUE,
  stderr = TRUE
)
categorical_attributed_metadata_s3_status <- attr(
  categorical_attributed_metadata_s3_output,
  "status",
  exact = TRUE
)
if (!is.null(categorical_attributed_metadata_s3_status) && categorical_attributed_metadata_s3_status != 0L) {
  stop(
    paste(
      c(
        "categorical attributed-metadata S3-isolation child failed",
        categorical_attributed_metadata_s3_output
      ),
      collapse = "\n"
    ),
    call. = FALSE
  )
}
unlink(categorical_attributed_metadata_s3_script)

categorical_ascii_locale_child <- function(frame_contract_path, kernel_exports_path, kernel_agent_path) {
  sys.source(frame_contract_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_exports_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_agent_path, envir = .GlobalEnv, keep.source = FALSE)
  if (!requireNamespace("jsonlite", quietly = TRUE)) {
    stop("the categorical ASCII transport child requires jsonlite", call. = FALSE)
  }
  assert_child <- function(condition, message) {
    if (!isTRUE(condition)) stop(message, call. = FALSE)
  }
  beta <- intToUtf8(946L)
  astral <- intToUtf8(128578L)
  Encoding(beta) <- "UTF-8"
  Encoding(astral) <- "UTF-8"
  literal <- "<U+03B2>"
  control <- paste0("line\nquote\"slash\\", beta, astral)
  Encoding(control) <- "UTF-8"
  text_name <- paste0("text", beta)
  tags_name <- paste0("tags", beta)
  source_environment <- new.env(parent = emptyenv())
  source_environment$locale_frame <- data.frame(
    text = c(beta, literal, control, astral),
    tags = c(beta, literal, control, astral),
    check.names = FALSE,
    stringsAsFactors = FALSE
  )
  names(source_environment$locale_frame) <- c(text_name, tags_name)
  source_before <- serialize(source_environment$locale_frame, NULL, version = 3L)
  expected <- openwrangler_r_frame_contract$multi_label_binarize_column_at(
    source_environment$locale_frame,
    2L,
    tags_name,
    "|",
    "out_",
    FALSE
  )
  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, source_environment)
  on.exit(agent$dispose(), add = TRUE)
  request_number <- 0L
  unicode_name_marker <- "OPEN_WRANGLER_UNICODE_COLUMN_NAME"
  page <- list(
    rowOffset = 0L,
    rowLimit = 10L,
    columnOffset = 0L,
    columnLimit = 20L,
    view = list(filters = I(list()), sorts = I(list()))
  )
  dispatch <- function(kind, payload) {
    if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
    request_number <<- request_number + 1L
    encoded <- as.character(jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = sprintf("11111111-1111-4111-8111-%012d", request_number),
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE,
      null = "null",
      na = "null"
    ))
    encoded <- gsub(unicode_name_marker, "tags\\u03B2", encoded, fixed = TRUE)
    wire <- agent$dispatch_json(encoded)
    assert_child(
      all(as.integer(charToRaw(wire)) <= 127L),
      sprintf("%s emitted non-ASCII JSON under the C locale", kind)
    )
    jsonlite::fromJSON(wire, simplifyVector = FALSE)$response
  }
  session_id <- "11111111-1111-4111-8111-111111111111"
  opened <- dispatch(
    "openSession",
    list(sessionId = session_id, variableName = "locale_frame", page = page)
  )
  assert_child(identical(opened$kind, "page"), "the C-locale categorical session did not open")
  assert_child(
    identical(vapply(opened$page$schema, `[[`, character(1L), "name"), c(text_name, tags_name)),
    "the C-locale response changed a Unicode schema name"
  )
  text_values <- vapply(opened$page$page$rows, function(row) {
    base::.subset2(base::.subset2(row, "values")[[1L]], "raw")
  }, character(1L), USE.NAMES = FALSE)
  assert_child(
    identical(text_values, c(beta, literal, control, astral)),
    "the C-locale response changed scalar, literal, control, or astral text"
  )
  step <- list(
    id = "locale-categorical-step",
    kind = "multiLabelBinarize",
    params = list(
      column = list(id = "r:c:1", name = unicode_name_marker),
      delimiter = "|",
      prefix = "out_"
    )
  )
  previewed <- dispatch(
    "previewStep",
    list(sessionId = session_id, revision = 0L, step = step, page = page)
  )
  assert_child(identical(previewed$kind, "stepPreview"), "C-locale categorical preview failed")
  assert_child(
    identical(previewed$diff$addedColumns, as.list(expected$generatedNames)),
    "the C-locale categorical diff changed Unicode generated names or array shape"
  )
  assert_child(
    paste0("out_", literal) %in% previewed$diff$addedColumns,
    "literal <U+03B2> text was reinterpreted as a Unicode code point"
  )
  assert_child(
    all(expected$generatedNames %in% vapply(previewed$page$schema, `[[`, character(1L), "name")),
    "the C-locale categorical schema omitted generated Unicode names"
  )
  applied <- dispatch(
    "applyDraft",
    list(sessionId = session_id, revision = previewed$revision, page = page)
  )
  assert_child(identical(applied$kind, "planUpdated"), "C-locale categorical apply failed")
  evaluation_environment <- new.env(parent = baseenv())
  assign("locale_frame", unserialize(source_before), envir = evaluation_environment)
  eval(parse(text = applied$code), envir = evaluation_environment)
  generated <- get("open_wrangler_result", envir = evaluation_environment, inherits = FALSE)
  assert_child(
    identical(generated, expected$value),
    "C-locale live and generated categorical results diverged"
  )
  assert_child(
    identical(serialize(source_environment$locale_frame, NULL, version = 3L), source_before),
    "C-locale categorical lifecycle mutated its live source"
  )
  assert_child(
    identical(serialize(get("locale_frame", envir = evaluation_environment), NULL, version = 3L), source_before),
    "C-locale generated categorical code mutated its source"
  )

  malformed <- rawToChar(as.raw(c(195L, 40L)))
  Encoding(malformed) <- "bytes"
  malformed_contract <- openwrangler_r_frame_contract
  real_materialize <- malformed_contract$materialize_view_page
  malformed_contract$materialize_view_page <- function(...) {
    result <- real_materialize(...)
    result$schema[[1L]]$name <- malformed
    result
  }
  malformed_agent <- openwrangler_r_kernel_agent$new_agent(malformed_contract, source_environment)
  on.exit(malformed_agent$dispose(), add = TRUE)
  malformed_request <- jsonlite::toJSON(
    list(
      protocolVersion = openwrangler_r_kernel_agent$protocol_version,
      requestId = "22222222-2222-4222-8222-222222222222",
      priority = "interactive",
      request = list(
        kind = "openSession",
        sessionId = "22222222-2222-4222-8222-222222222222",
        variableName = "locale_frame",
        library = "base",
        page = page
      )
    ),
    auto_unbox = TRUE,
    null = "null",
    na = "null"
  )
  malformed_wire <- malformed_agent$dispatch_json(as.character(malformed_request))
  assert_child(all(as.integer(charToRaw(malformed_wire)) <= 127L), "malformed response text escaped the ASCII transport")
  malformed_response <- jsonlite::fromJSON(malformed_wire, simplifyVector = FALSE)$response
  assert_child(
    identical(malformed_response$kind, "error") && identical(malformed_response$code, "runtime_error"),
    "malformed response bytes did not fail closed"
  )
}

categorical_ascii_locale_script <- tempfile(fileext = ".R")
writeLines(
  c(
    "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
    "invisible(assert_no_warning({",
    "categorical_ascii_locale_child <-",
    deparse(categorical_ascii_locale_child, width.cutoff = 500L),
    paste0(
      "categorical_ascii_locale_child(",
      "commandArgs(trailingOnly = TRUE)[[1L]], ",
      "commandArgs(trailingOnly = TRUE)[[2L]], ",
      "commandArgs(trailingOnly = TRUE)[[3L]])"
    ),
    "}, \"categorical ASCII-locale child\"))"
  ),
  categorical_ascii_locale_script,
  useBytes = TRUE
)
categorical_ascii_locale_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c(
    "--vanilla",
    categorical_ascii_locale_script,
    normalizePath("r/openwrangler_runtime/frame_contract.R"),
    normalizePath("r/openwrangler_runtime/kernel_exports.R"),
    normalizePath("r/openwrangler_runtime/kernel_agent.R")
  ),
  stdout = TRUE,
  stderr = TRUE,
  env = c("LC_ALL=C", "LANG=C", "LANGUAGE=C")
)
categorical_ascii_locale_status <- attr(categorical_ascii_locale_output, "status", exact = TRUE)
if (!is.null(categorical_ascii_locale_status) && categorical_ascii_locale_status != 0L) {
  stop(
    paste(c("categorical ASCII C-locale transport child failed", categorical_ascii_locale_output), collapse = "\n"),
    call. = FALSE
  )
}
unlink(categorical_ascii_locale_script)
