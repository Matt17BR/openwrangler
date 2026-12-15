if (!requireNamespace("nanoparquet", quietly = TRUE)) {
  stop("The R kernel agent test requires nanoparquet", call. = FALSE)
}
source("r/tests/kernel_exports.R", local = FALSE)
source("r/tests/kernel_agent_group_by.R", local = FALSE)
source("r/tests/kernel_agent_pivot_longer.R", local = FALSE)
source("r/tests/kernel_agent_pivot_wider.R", local = FALSE)

source_environment$export_frame <- data.frame(
  "order id" = c(3L, 1L, 2L),
  duplicate = factor(c("gamma", "alpha", "beta")),
  duplicate = c("third", "first", "second"),
  when = as.Date(c("2026-01-03", "2026-01-01", "2026-01-02")),
  at = as.POSIXct(c("2026-01-03 12:00:00", "2026-01-01 10:00:00", "2026-01-02 11:00:00"), tz = "UTC"),
  value = c(NA_real_, NaN, Inf),
  check.names = FALSE
)
export_source_before <- unserialize(serialize(source_environment$export_frame, NULL, version = 3L))
export_open <- dispatch(
  "openSession",
  list(sessionId = export_session_id, variableName = "export_frame", page = page_window())
)
assert_identical(export_open$kind, "page", "the R export session did not open")
export_preview <- dispatch(
  "previewStep",
  list(
    sessionId = export_session_id,
    revision = 0L,
    step = list(
      id = "export-rename",
      kind = "renameColumn",
      params = list(column = list(id = "r:c:0", name = "order id"), newName = "order_id")
    ),
    page = page_window()
  )
)
export_apply <- dispatch(
  "applyDraft",
  list(sessionId = export_session_id, revision = export_preview$revision, page = page_window())
)
export_pending <- dispatch(
  "previewStep",
  list(
    sessionId = export_session_id,
    revision = export_apply$revision,
    step = list(
      id = "pending-export-rename",
      kind = "renameColumn",
      params = list(column = list(id = "r:c:1", name = "duplicate"), newName = "pending")
    ),
    page = page_window()
  )
)
blocked_export <- dispatch(
  "exportData",
  list(sessionId = export_session_id, revision = export_pending$revision, exportId = export_id, options = csv_export_options)
)
assert_identical(blocked_export$kind, "error", "the R agent exported a pending draft")
export_discard <- dispatch(
  "discardDraft",
  list(sessionId = export_session_id, revision = export_pending$revision, page = page_window())
)
stale_export <- dispatch(
  "exportData",
  list(sessionId = export_session_id, revision = export_pending$revision, exportId = export_id, options = csv_export_options)
)
assert_identical(stale_export$kind, "error", "the R agent accepted a stale export revision")
assert_identical(stale_export$code, "stale_revision", "the stale export diagnostic changed")

invisible(dispatch(
  "getPage",
  list(
    sessionId = export_session_id,
    page = page_window(
      filters = list(list(
        column = list(id = "r:c:0", name = "order_id"),
        type = "integer",
        predicates = I(list(list(kind = "predicate", operator = "gt", value = 2L)))
      )),
      sorts = list(list(
        column = list(id = "r:c:0", name = "order_id"),
        direction = "asc",
        nulls = "last"
      ))
    )
  )
))
export_ready <- dispatch(
  "exportData",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = export_id, options = csv_export_options)
)
assert_identical(export_ready$kind, "dataExported", "the R agent did not prepare a CSV export")
assert_identical(export_ready$rows, 3L, "viewing state changed the exported row count")
assert_identical(export_ready$columns, 6L, "the R export returned the wrong width")

first_chunk <- dispatch(
  "readDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = export_id, offset = 0L, limit = 11L)
)
repeated_first_chunk <- dispatch(
  "readDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = export_id, offset = 0L, limit = 11L)
)
assert_identical(first_chunk$data, repeated_first_chunk$data, "an offset-addressed export chunk was not idempotent")
canonical_chunk <- dispatch(
  "readDataExport",
  list(
    sessionId = export_session_id,
    revision = export_discard$revision,
    exportId = export_id,
    offset = 0L,
    limit = min(1024L, as.integer(export_ready$bytes))
  )
)
decoded_canonical_chunk <- jsonlite::base64_dec(canonical_chunk$data)
expected_canonical_chunk <- gsub(
  "\r",
  "",
  gsub("\n", "", jsonlite::base64_enc(decoded_canonical_chunk), fixed = TRUE),
  fixed = TRUE
)
assert_identical(grepl("[\r\n]", canonical_chunk$data), FALSE, "an R export chunk contained wrapped base64")
assert_identical(nchar(canonical_chunk$data) %% 4L, 0L, "an R export chunk had an invalid base64 length")
assert_identical(canonical_chunk$data, expected_canonical_chunk, "an R export chunk was not canonical base64")
assert_identical(length(decoded_canonical_chunk), canonical_chunk$bytes, "the canonical R export chunk changed length")
csv_bytes <- raw()
offset <- 0L
while (offset < export_ready$bytes) {
  chunk <- dispatch(
    "readDataExport",
    list(
      sessionId = export_session_id,
      revision = export_discard$revision,
      exportId = export_id,
      offset = offset,
      limit = 11L
    )
  )
  assert_identical(chunk$offset, offset, "the R export chunk changed its requested offset")
  decoded <- jsonlite::base64_dec(chunk$data)
  assert_identical(length(decoded), chunk$bytes, "the R export chunk byte count changed")
  csv_bytes <- c(csv_bytes, decoded)
  offset <- offset + chunk$bytes
}
assert_identical(length(csv_bytes), export_ready$bytes, "the R export stream was truncated")
csv_frame <- utils::read.csv(
  text = rawToChar(csv_bytes),
  check.names = FALSE,
  stringsAsFactors = FALSE,
  na.strings = ""
)
assert_identical(names(csv_frame), c("order_id", "duplicate", "duplicate", "when", "at", "value"), "CSV export changed column names")
assert_identical(csv_frame[[1L]], c(3L, 1L, 2L), "viewing filters or sorts changed the committed CSV")
assert_identical(csv_frame[[2L]], c("gamma", "alpha", "beta"), "CSV export changed factor labels")
assert_identical(source_environment$export_frame, export_source_before, "CSV export mutated its R source")
export_closed <- dispatch(
  "closeDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = export_id)
)
assert_identical(export_closed$kind, "dataExportClosed", "the R export artifact did not close")
export_closed_again <- dispatch(
  "closeDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = export_id)
)
assert_identical(export_closed_again$kind, "dataExportClosed", "closing an R export was not idempotent")


local({
  original_locale <- Sys.getlocale("LC_CTYPE")
  on.exit(Sys.setlocale("LC_CTYPE", original_locale))
  csv_session <- "91919191-9191-4191-8191-919191919191"
  csv_export <- "92929292-9292-4292-8292-929292929292"
  utf8 <- rawToChar(as.raw(c(0xc3, 0xa9)))
  Encoding(utf8) <- "UTF-8"
  original_options <- options(OutDec = ",")
  on.exit(options(original_options), add = TRUE)
  source_environment$csv_unicode <- structure(list(
    text = c(utf8, NA_character_),
    duration = structure(c(0.25, NA_real_), class = "difftime", units = "hours"),
    at = structure(c(59.9999998, NA_real_), class = c("POSIXct", "POSIXt"), tzone = "UTC", names = c("carry", "missing"))
  ), class = "data.frame", row.names = 1:2)
  assert_identical(names(source_environment$csv_unicode$at), c("carry", "missing"), "the public timestamp fixture lost its names")
  assert_identical(Sys.setlocale("LC_CTYPE", "C"), "C", "public CSV test could not select the C locale")
  source_before <- serialize(source_environment$csv_unicode, NULL, version = 3L)
  opened <- dispatch("openSession", list(sessionId = csv_session, variableName = "csv_unicode", page = page_window()))
  assert_identical(opened$kind, "page", "Unicode CSV session did not open")
  on.exit({
    dispatch("closeDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export))
    dispatch("closeSession", list(sessionId = csv_session))
    rm("csv_unicode", envir = source_environment)
  }, add = TRUE)
  exported <- dispatch("exportData", list(sessionId = csv_session, revision = 0L, exportId = csv_export, options = csv_export_options))
  assert_identical(exported$kind, "dataExported", "Unicode CSV export did not complete")
  chunk <- dispatch("readDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export, offset = 0L, limit = 1024L))
  expected <- c(charToRaw("\"text\",\"duration\",\"at\"\n\""), as.raw(c(0xc3, 0xa9)),
    charToRaw("\",\"0:15:00\",\"1970-01-01 00:01:00\"\n,,\n"))
  assert_identical(jsonlite::base64_dec(chunk$data), expected, "public CSV export changed UTF-8 text, duration text or timestamp carry under the caller locale/options")
  assert_identical(exported$bytes, length(expected), "public CSV export reported the wrong UTF-8 byte count")
  assert_identical(serialize(source_environment$csv_unicode, NULL, version = 3L), source_before, "public CSV export mutated source text")
  current <- dispatch("getPage", list(sessionId = csv_session, page = page_window()))
  assert_identical(current$page$page, opened$page$page, "CSV export changed the confirmed page")
  closed <- dispatch("closeDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export))
  assert_identical(closed$kind, "dataExportClosed", "public duration CSV artifact did not close")
})

local({
  csv_session <- "96969696-9696-4696-8696-969696969696"
  csv_export <- "97979797-9797-4797-8797-979797979797"
  failure_request <- "98989898-9898-4898-8898-989898989898"
  source_environment$csv_invalid_duration <- data.frame(
    duration = structure(c(0.25, NaN), class = "difftime", units = "hours")
  )
  before <- serialize(source_environment$csv_invalid_duration, NULL, version = 3L)
  opened <- dispatch("openSession", list(sessionId = csv_session, variableName = "csv_invalid_duration", page = page_window(row_limit = 1L)))
  assert_identical(opened$kind, "page", "the duration export session did not open")
  on.exit({
    dispatch("closeDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export))
    dispatch("closeSession", list(sessionId = csv_session))
    rm("csv_invalid_duration", envir = source_environment)
  })
  failed <- dispatch("exportData", list(
    sessionId = csv_session, revision = 0L, exportId = csv_export, options = csv_export_options
  ), id = failure_request)
  assert_identical(failed$kind, "error", "CSV export accepted duration NaN outside the requested page")
  assert_identical(failed$requestId, failure_request, "duration CSV refusal lost request correlation")
  assert_identical(failed$code, "runtime_error", "duration CSV refusal changed the runtime error boundary")
  assert_identical(failed$recoverable, TRUE, "duration CSV refusal was not recoverable")
  assert_identical(grepl("duration NaN", failed$message, fixed = TRUE), TRUE, "CSV export hid its duration NaN diagnostic")
  unreadable <- dispatch("readDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export, offset = 0L, limit = 1L))
  assert_identical(unreadable$kind, "error", "a refused duration CSV export published readable bytes")
  current <- dispatch("getPage", list(sessionId = csv_session, page = page_window(row_limit = 1L)))
  assert_identical(current$page$page, opened$page$page, "duration CSV refusal changed the confirmed page")
  assert_identical(serialize(source_environment$csv_invalid_duration, NULL, version = 3L), before, "refused duration CSV export changed the source")
})

local({
  csv_session <- "abababab-abab-4bab-8bab-abababababab"
  csv_export <- "bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc"
  cases <- list(
    list(value = structure(c(1767225600.25, NA_real_), class = c("POSIXct", "POSIXt"), tzone = "UTC"),
      delimiter = ":", expected = "2026-01-01 00:00:00.25", refused = FALSE),
    list(value = as.Date(c("2026-01-01", NA_character_)), delimiter = "-", expected = "2026-01-01", refused = FALSE),
    list(value = bit64::as.integer64(c("9223372036854775807", NA_character_)),
      delimiter = "7", expected = "9223372036854775807", refused = FALSE),
    list(value = c(1.5, NA_real_), delimiter = ".", expected = "1.5", refused = TRUE),
    list(value = c(12L, NA_integer_), delimiter = "1", expected = "12", refused = TRUE),
    list(value = c(TRUE, NA), delimiter = "T", expected = "TRUE", refused = TRUE),
    list(value = structure(c(1.5, NA_real_), class = "difftime", units = "secs"),
      delimiter = ".", expected = "0:00:01.500000", refused = FALSE)
  )
  on.exit({
    dispatch("closeDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export))
    dispatch("closeSession", list(sessionId = csv_session))
    rm("csv_delimiter_frame", envir = source_environment)
  })
  for (case in cases) {
    source_environment$csv_delimiter_frame <- data.frame(value = case$value, control = c("a,\"b\"\né", NA_character_))
    before <- serialize(source_environment$csv_delimiter_frame, NULL, version = 3L)
    opened <- dispatch("openSession", list(sessionId = csv_session, variableName = "csv_delimiter_frame", page = page_window()))
    assert_identical(opened$kind, "page", "the custom-delimiter session did not open")
    options <- csv_export_options
    options$delimiter <- case$delimiter
    exported <- dispatch("exportData", list(sessionId = csv_session, revision = 0L, exportId = csv_export, options = options))
    if (case$refused) {
      assert_identical(exported$kind, "error", "a numeric or logical custom delimiter published malformed CSV")
      assert_identical(exported$requestId, request_id, "CSV delimiter refusal lost request correlation")
      assert_identical(exported$code, "runtime_error", "CSV delimiter refusal changed the runtime error boundary")
      assert_identical(exported$recoverable, TRUE, "CSV delimiter refusal was not recoverable")
      unreadable <- dispatch("readDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export, offset = 0L, limit = 1L))
      assert_identical(unreadable$kind, "error", "a refused custom-delimiter export published readable bytes")
      options$delimiter <- ","
      exported <- dispatch("exportData", list(sessionId = csv_session, revision = 0L, exportId = csv_export, options = options))
    }
    assert_identical(exported$kind, "dataExported", "a safe custom-delimiter export or correction did not complete")
    assert_identical(exported$rows, 2L, "custom CSV export changed the row count")
    assert_identical(exported$columns, 2L, "custom CSV export changed the column count")
    chunk <- dispatch("readDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export, offset = 0L, limit = 1024L))
    bytes <- jsonlite::base64_dec(chunk$data)
    assert_identical(length(bytes), exported$bytes, "custom CSV export reported the wrong byte count")
    decoded <- utils::read.table(text = rawToChar(bytes), sep = options$delimiter, header = TRUE,
      quote = "\"", colClasses = "character", na.strings = "", comment.char = "", check.names = FALSE)
    assert_identical(decoded, data.frame(value = c(case$expected, NA_character_), control = c("a,\"b\"\né", NA_character_)),
      "custom CSV export changed decoded field boundaries or values")
    current <- dispatch("getPage", list(sessionId = csv_session, page = page_window()))
    assert_identical(current$page$page, opened$page$page, "CSV delimiter handling changed the confirmed page")
    assert_identical(serialize(source_environment$csv_delimiter_frame, NULL, version = 3L), before,
      "CSV delimiter handling changed the source")
    assert_identical(dispatch("closeDataExport", list(sessionId = csv_session, revision = 0L, exportId = csv_export))$kind,
      "dataExportClosed", "the custom CSV artifact did not close")
    assert_identical(dispatch("closeSession", list(sessionId = csv_session))$kind, "closed", "the custom CSV session did not close")
  }
})

parquet_ready <- dispatch(
  "exportData",
  list(
    sessionId = export_session_id,
    revision = export_discard$revision,
    exportId = parquet_export_id,
    options = parquet_export_options
  )
)
assert_identical(parquet_ready$kind, "dataExported", "the R agent did not prepare a Parquet export")
assert_identical(parquet_ready$format, "parquet", "the R agent changed the Parquet export format")
assert_identical(parquet_ready$rows, 3L, "viewing state changed the Parquet export row count")
assert_identical(parquet_ready$columns, 6L, "the Parquet export returned the wrong width")
parquet_bytes <- raw()
offset <- 0L
while (offset < parquet_ready$bytes) {
  chunk <- dispatch(
    "readDataExport",
    list(
      sessionId = export_session_id,
      revision = export_discard$revision,
      exportId = parquet_export_id,
      offset = offset,
      limit = 13L
    )
  )
  decoded <- jsonlite::base64_dec(chunk$data)
  assert_identical(length(decoded), chunk$bytes, "the R Parquet export chunk byte count changed")
  parquet_bytes <- c(parquet_bytes, decoded)
  offset <- offset + chunk$bytes
}
assert_identical(length(parquet_bytes), parquet_ready$bytes, "the R Parquet export stream was truncated")
assert_identical(parquet_bytes[seq_len(4L)], charToRaw("PAR1"), "the R Parquet export has an invalid header")
assert_identical(tail(parquet_bytes, 4L), charToRaw("PAR1"), "the R Parquet export has an invalid footer")
parquet_target <- tempfile(fileext = ".parquet")
writeBin(parquet_bytes, parquet_target)
parquet_frame <- nanoparquet::read_parquet(
  parquet_target,
  options = nanoparquet::parquet_options(class = "data.frame")
)
unlink(parquet_target)
assert_identical(
  names(parquet_frame),
  c("order_id", "duplicate", "duplicate", "when", "at", "value"),
  "Parquet export changed duplicate or renamed columns"
)
assert_identical(parquet_frame[[1L]], c(3L, 1L, 2L), "viewing filters or sorts changed the committed Parquet data")
assert_identical(as.character(parquet_frame[[2L]]), c("gamma", "alpha", "beta"), "Parquet export changed factor labels")
assert_identical(
  as.numeric(parquet_frame[[4L]]),
  as.numeric(source_environment$export_frame[[4L]]),
  "Parquet export changed Date values"
)
assert_identical(
  as.numeric(parquet_frame[[5L]]),
  as.numeric(source_environment$export_frame[[5L]]),
  "Parquet export changed POSIXct instants"
)
assert_identical(source_environment$export_frame, export_source_before, "Parquet export mutated its R source")
parquet_closed <- dispatch(
  "closeDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = parquet_export_id)
)
assert_identical(parquet_closed$kind, "dataExportClosed", "the R Parquet export artifact did not close")

local({
  timestamp_session <- "93939393-9393-4393-8393-939393939393"
  timestamp_export <- "94949494-9494-4494-8494-949494949494"
  failure_request <- "95959595-9595-4595-8595-959595959595"
  source_environment$timestamp_export <- data.frame(
    at = structure(c(rep(0.25, 65536L), 1e-7), class = c("POSIXct", "POSIXt"), tzone = "UTC"),
    keep = seq_len(65537L)
  )
  before <- serialize(source_environment$timestamp_export, NULL, version = 3L)
  opened <- dispatch("openSession", list(sessionId = timestamp_session, variableName = "timestamp_export", page = page_window(row_limit = 1L)))
  assert_identical(opened$kind, "page", "the timestamp export session did not open")
  on.exit({
    dispatch("closeSession", list(sessionId = timestamp_session))
    rm("timestamp_export", envir = source_environment)
  })
  failed <- dispatch(
    "exportData",
    list(sessionId = timestamp_session, revision = 0L, exportId = timestamp_export, options = parquet_export_options),
    id = failure_request
  )
  assert_identical(failed$kind, "error", "Parquet export accepted a lossy timestamp beyond the first validation slice")
  assert_identical(failed$requestId, failure_request, "timestamp export refusal lost request correlation")
  assert_identical(failed$code, "runtime_error", "timestamp export refusal changed the runtime error boundary")
  assert_identical(failed$recoverable, TRUE, "timestamp export refusal was not recoverable")
  assert_identical(grepl("exactly as Parquet microsecond timestamps", failed$message, fixed = TRUE), TRUE, "timestamp export hid its precision diagnostic")
  unreadable <- dispatch("readDataExport", list(sessionId = timestamp_session, revision = 0L, exportId = timestamp_export, offset = 0L, limit = 1L))
  assert_identical(unreadable$kind, "error", "a refused timestamp export published readable bytes")
  current <- dispatch("getPage", list(sessionId = timestamp_session, page = page_window(row_limit = 1L)))
  assert_identical(current$page$page, opened$page$page, "timestamp refusal changed the confirmed page")
  preview <- dispatch("previewStep", list(
    sessionId = timestamp_session, revision = 0L,
    step = list(id = "drop-lossy-timestamp", kind = "dropColumns", params = list(columns = I(list(list(id = "r:c:0", name = "at"))))),
    page = page_window(row_limit = 1L)
  ))
  assert_identical(preview$kind, "stepPreview", "a refused export prevented correction of the cleaning plan")
  scope <- new.env(parent = baseenv())
  scope$timestamp_export <- source_environment$timestamp_export
  eval(parse(text = preview$code), envir = scope)
  assert_identical(scope$open_wrangler_result, source_environment$timestamp_export["keep"], "generated timestamp correction changed retained data")
  applied <- dispatch("applyDraft", list(sessionId = timestamp_session, revision = 1L, page = page_window(row_limit = 1L)))
  assert_identical(applied$revision, 2L, "timestamp correction did not apply")
  exported <- dispatch("exportData", list(sessionId = timestamp_session, revision = 2L, exportId = timestamp_export, options = parquet_export_options))
  assert_identical(exported$kind, "dataExported", "a corrected result could not reuse the refused export identity")
  chunk <- dispatch("readDataExport", list(sessionId = timestamp_session, revision = 2L, exportId = timestamp_export, offset = 0L, limit = 1048576L))
  bytes <- jsonlite::base64_dec(chunk$data)
  assert_identical(length(bytes), exported$bytes, "the corrected timestamp export was incomplete")
  target <- tempfile(fileext = ".parquet")
  on.exit(unlink(target), add = TRUE)
  writeBin(bytes, target)
  result <- nanoparquet::read_parquet(target, options = nanoparquet::parquet_options(class = "data.frame"))
  assert_identical(result, source_environment$timestamp_export["keep"], "the corrected export changed retained native values")
  undone <- dispatch("undoStep", list(sessionId = timestamp_session, revision = 2L, page = page_window(row_limit = 1L)))
  assert_identical(undone$page$page, opened$page$page, "timestamp export correction did not undo")
  assert_identical(serialize(source_environment$timestamp_export, NULL, version = 3L), before, "timestamp export or correction changed the source")
})

cleanup_ready <- dispatch(
  "exportData",
  list(
    sessionId = export_session_id,
    revision = export_discard$revision,
    exportId = cleanup_export_id,
    options = csv_export_options
  )
)
assert_identical(cleanup_ready$kind, "dataExported", "the cleanup export was not prepared")
export_session_closed <- dispatch("closeSession", list(sessionId = export_session_id))
assert_identical(export_session_closed$kind, "closed", "closing the R session with an export failed")
cleanup_read <- dispatch(
  "readDataExport",
  list(sessionId = export_session_id, revision = export_discard$revision, exportId = cleanup_export_id, offset = 0L, limit = 1L)
)
assert_identical(cleanup_read$kind, "error", "closing the R session retained its export artifact")

unavailable_write_count <- 0L
unavailable_parquet_contract <- openwrangler_r_frame_contract
unavailable_parquet_contract$export_formats <- function() "csv"
unavailable_parquet_contract$write_parquet <- function(...) {
  unavailable_write_count <<- unavailable_write_count + 1L
  stop("unexpected unavailable Parquet writer", call. = FALSE)
}
unavailable_parquet_agent <- openwrangler_r_kernel_agent$new_agent(
  unavailable_parquet_contract,
  source_environment
)
unavailable_open <- dispatch_with(
  unavailable_parquet_agent,
  "openSession",
  list(sessionId = unavailable_export_session_id, variableName = "export_frame", page = page_window())
)
assert_identical(unavailable_open$kind, "page", "the CSV-only R export session did not open")
assert_identical(unavailable_open$exportFormats, list("csv"), "the CSV-only R session advertised Parquet")
unavailable_parquet <- dispatch_with(
  unavailable_parquet_agent,
  "exportData",
  list(
    sessionId = unavailable_export_session_id,
    revision = 0L,
    exportId = parquet_export_id,
    options = parquet_export_options
  )
)
assert_identical(unavailable_parquet$kind, "error", "the R agent accepted unavailable Parquet export")
assert_identical(unavailable_parquet$code, "missing_package", "the unavailable Parquet diagnostic changed")
assert_identical(unavailable_parquet$recoverable, TRUE, "the unavailable Parquet diagnostic was not recoverable")
assert_identical(unavailable_write_count, 0L, "the R agent called an unavailable Parquet writer")
invisible(dispatch_with(
  unavailable_parquet_agent,
  "closeSession",
  list(sessionId = unavailable_export_session_id)
))
unavailable_parquet_agent$dispose()

configured_write_count <- 0L
configured_write_options <- NULL
configured_export_contract <- openwrangler_r_frame_contract
configured_export_contract$write_csv <- function(capture, target_path, options) {
  configured_write_count <<- configured_write_count + 1L
  configured_write_options <<- options
  writeBin(charToRaw("configured-r-export"), target_path)
  list(
    rows = capture$descriptor$shape$rows,
    columns = capture$descriptor$shape$columns,
    bytes = as.double(file.info(target_path)$size[[1L]])
  )
}
configured_export_agent <- openwrangler_r_kernel_agent$new_agent(
  configured_export_contract,
  source_environment
)
configured_open <- dispatch_with(
  configured_export_agent,
  "openSession",
  list(sessionId = unavailable_export_session_id, variableName = "export_frame", page = page_window())
)
assert_identical(configured_open$kind, "page", "the configurable-export R session did not open")
invalid_configured_export <- dispatch_with(
  configured_export_agent,
  "exportData",
  list(
    sessionId = unavailable_export_session_id,
    revision = 0L,
    exportId = cleanup_export_id,
    options = list(format = "csv", delimiter = ";", quoteChar = "'", encoding = "utf-8", header = TRUE)
  )
)
assert_identical(invalid_configured_export$kind, "error", "the R agent accepted unsupported CSV options")
assert_identical(invalid_configured_export$code, "invalid_request", "unsupported R CSV options changed diagnostic")
assert_identical(configured_write_count, 0L, "unsupported R CSV options reached the writer")
configured_options <- list(format = "csv", delimiter = "§", quoteChar = "\"", encoding = "utf-8", header = FALSE)
configured_export <- dispatch_with(
  configured_export_agent,
  "exportData",
  list(
    sessionId = unavailable_export_session_id,
    revision = 0L,
    exportId = cleanup_export_id,
    options = configured_options
  )
)
assert_identical(configured_export$kind, "dataExported", "the R agent rejected supported CSV options")
assert_identical(configured_write_count, 1L, "the R agent did not call the configured writer exactly once")
assert_identical(configured_write_options, configured_options, "the R agent changed canonical export options")
invisible(dispatch_with(
  configured_export_agent,
  "closeDataExport",
  list(sessionId = unavailable_export_session_id, revision = 0L, exportId = cleanup_export_id)
))
invisible(dispatch_with(
  configured_export_agent,
  "closeSession",
  list(sessionId = unavailable_export_session_id)
))
configured_export_agent$dispose()
agent$dispose()
