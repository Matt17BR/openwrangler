
# Managed file profiles own their identity, bounded capacity and replay exclusion.
local({
  contract <- openwrangler_r_frame_contract
  native_advance_summary <- contract$advance_summary
  native_advance_stats <- contract$advance_dataset_stats
  contract$advance_summary <- function(state, ...) native_advance_summary(state, maximum_chunks = 1L)
  contract$advance_dataset_stats <- function(state, ...) native_advance_stats(state, maximum_chunks = 1L)
  sources <- new.env(parent = baseenv())
  sources$.ow_csv_source <- data.frame(value = rep(c(1L, NA_integer_, 3L), length.out = 131073L))
  path <- tempfile(fileext = ".csv")
  writeLines("value\n1", path)
  on.exit(unlink(path), add = TRUE)
  file_agent <- openwrangler_r_kernel_agent$new_agent(contract, sources,
    file_source = list(path = path, format = "csv", header = TRUE, delimiter = ",", encoding = "utf-8", quoteChar = "\""))
  on.exit(file_agent$dispose(), add = TRUE)
  send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
  reference <- I(list(list(id = "r:c:0", name = "value")))
  summary_payload <- function(id, session = session_id) list(sessionId = session, summaryId = id, columns = reference, view = empty_view())
  stats_payload <- function(id, session = session_id) list(sessionId = session, statsId = id, view = empty_view())
  summary_id <- "01234567-0123-4123-8123-012345678901"
  stats_id <- "01234567-0123-4123-8123-012345678902"
  extra_id <- "01234567-0123-4123-8123-012345678903"
  other_id <- "01234567-0123-4123-8123-012345678904"
  closing_id <- "01234567-0123-4123-8123-012345678905"
  disposed_id <- "01234567-0123-4123-8123-012345678906"
  assert_identical(send("beginSummary", summary_payload(summary_id))$code, "unknown_session", "unknown session admitted a profile")
  for (session in c(session_id, second_session_id, third_session_id)) {
    assert_identical(send("openSession", list(sessionId = session, variableName = ".ow_csv_source", page = page_window(row_limit = 2L)))$kind,
      "page", "managed profile source did not open")
  }
  sources$replays <- 0L
  custom <- list(id = "profile-custom", kind = "customCode", params = list(code = "replays <<- replays + 1L; result <- df"))
  custom_preview <- send("previewStep", list(sessionId = third_session_id, revision = 0L, step = custom, page = page_window(row_limit = 2L)))
  assert_identical(custom_preview$kind, "stepPreview", "custom replay fixture did not preview")
  applied <- send("applyDraft", list(sessionId = third_session_id, revision = custom_preview$revision, page = page_window(row_limit = 2L)))
  rename <- list(id = "profile-rename", kind = "renameColumn", params = list(column = reference[[1L]], newName = "renamed"))
  renamed <- send("previewStep", list(sessionId = third_session_id, revision = applied$revision, step = rename, page = page_window(row_limit = 2L)))
  applied <- send("applyDraft", list(sessionId = third_session_id, revision = renamed$revision, page = page_window(row_limit = 2L)))
  draft <- send("previewStep", list(sessionId = second_session_id, revision = 0L, step = custom, page = page_window(row_limit = 2L)))
  assert_identical(draft$kind, "stepPreview", "draft fixture did not preview")
  replay_count <- sources$replays
  pending <- send("beginSummary", summary_payload(summary_id))
  assert_identical(pending$kind, "summaryPending", "large file summary did not yield")
  assert_identical(pending$revision, 0L, "begin did not capture the source revision")
  assert_identical(send("beginDatasetStats", stats_payload(stats_id))$kind, "datasetStatsPending", "dataset stats did not yield")
  assert_identical(send("beginSummary", summary_payload(extra_id))$code, "read_in_progress", "session profile capacity was unbounded")
  assert_identical(send("beginSummary", summary_payload(summary_id))$code, "invalid_request", "duplicate profile replaced its owner")
  assert_identical(send("beginSummary", summary_payload(other_id, second_session_id))$kind, "summaryPending", "shared file sessions were incorrectly capped globally")
  assert_identical(send("closeSummary", list(sessionId = second_session_id, summaryId = summary_id))$code,
    "invalid_request", "wrong session closed another profile")
  assert_identical(send("continueSummary", list(sessionId = session_id, summaryId = summary_id, revision = 1L))$code,
    "stale_revision", "mismatched revision advanced a profile")
  assert_identical(send("continueSummary", list(sessionId = session_id, summaryId = summary_id, revision = 0L))$kind,
    "summaryPending", "rejected duplicate or receipt removed the valid profile")
  assert_identical(send("getPage", list(sessionId = session_id, page = page_window(row_offset = 3L, row_limit = 2L)))$kind,
    "page", "pending profiles blocked an ordinary page")
  guarded <- list(
    previewStep = list(sessionId = third_session_id, revision = applied$revision, step = custom, page = page_window(row_limit = 2L)),
    redoStep = list(sessionId = third_session_id, revision = applied$revision, expectedStepId = rename$id, page = page_window(row_limit = 2L)),
    undoStep = list(sessionId = third_session_id, revision = applied$revision, page = page_window(row_limit = 2L)),
    inspectStepPage = list(sessionId = third_session_id, revision = applied$revision, stepId = custom$id, side = "output", page = page_window(row_limit = 2L)),
    applyDraft = list(sessionId = second_session_id, revision = draft$revision, page = page_window(row_limit = 2L)),
    discardDraft = list(sessionId = second_session_id, revision = draft$revision, page = page_window(row_limit = 2L))
  )
  for (kind in names(guarded)) {
    assert_identical(send(kind, guarded[[kind]])$code,
      "read_in_progress", paste(kind, "was not excluded across shared sessions"))
  }
  assert_identical(sources$replays, replay_count, "pending profiles allowed cross-session Custom Code replay")
  assert_identical(send("closeSummary", list(sessionId = second_session_id, summaryId = other_id))$kind,
    "summaryClosed", "pair-owned close required an unavailable begin receipt")

  # A failed pending-response encoding retires only the owner admitted by that dispatch.
  runtime <- environment(openwrangler_r_kernel_agent$new_agent)
  encode <- get("encode_response", runtime, inherits = FALSE)
  assign("encode_response", function(response) {
    if (identical(response$response$kind, "summaryPending")) stop("injected pending encoding failure", call. = FALSE)
    encode(response)
  }, runtime)
  on.exit(assign("encode_response", encode, runtime), add = TRUE)
  assert_identical(send("beginSummary", summary_payload(extra_id, second_session_id))$kind, "error", "encoding fault did not fail begin")
  assign("encode_response", encode, runtime)
  assert_identical(send("continueSummary", list(sessionId = second_session_id, summaryId = extra_id, revision = draft$revision))$code,
    "unknown_profile", "failed begin encoding retained its owner")
  expected <- send("getSummary", list(sessionId = session_id, columns = reference, view = empty_view()))$summaries
  repeat {
    complete <- send("continueSummary", list(sessionId = session_id, summaryId = summary_id, revision = 0L))
    if (!identical(complete$kind, "summaryPending")) break
  }
  assert_identical(complete$kind, "summaryComplete", "continued summary failed to finish")
  assert_identical(complete$summaries, expected, "continued summary differs from the synchronous contract")
  assert_identical(send("continueSummary", list(sessionId = session_id, summaryId = summary_id, revision = 0L))$code,
    "unknown_profile", "completed summary retained its native owner")
  assert_identical(send("closeSummary", list(sessionId = session_id, summaryId = summary_id))$kind,
    "summaryClosed", "completed close was not idempotent")
  assert_identical(send("continueDatasetStats", list(sessionId = session_id, statsId = stats_id, revision = 0L))$kind,
    "datasetStatsPending", "failed summary encoding removed the independent stats owner")
  assert_identical(send("beginSummary", summary_payload(closing_id, second_session_id))$kind, "summaryPending", "cancelled capacity was not released")
  assert_identical(send("closeSession", list(sessionId = second_session_id))$kind, "closed", "session close failed with pending work")
  assert_identical(send("closeSummary", list(sessionId = second_session_id, summaryId = closing_id))$kind, "summaryClosed", "closed-session cleanup was not idempotent")
  repeat {
    complete <- send("continueDatasetStats", list(sessionId = session_id, statsId = stats_id, revision = 0L))
    if (!identical(complete$kind, "datasetStatsPending")) break
  }
  assert_identical(complete$kind, "datasetStatsComplete", "closing another session removed the stats owner")
  expected_stats <- send("getDatasetStats", list(sessionId = session_id, view = empty_view()))
  assert_identical(complete$stats, expected_stats$stats, "continued dataset statistics changed")
  assert_identical(send("undoStep", guarded$undoStep)$kind, "planUpdated", "closed and completed reads still blocked mutation")
  assert_identical(sources$replays, replay_count + 1L, "the replay control did not execute after read cleanup")
  assert_identical(send("beginSummary", summary_payload(disposed_id))$kind, "summaryPending", "completed work did not release capacity")
  file_agent$dispose()
  assert_identical(send("continueSummary", list(sessionId = session_id, summaryId = disposed_id, revision = 0L))$code,
    "runtime_error", "disposed agent accepted dispatch after disposal")

  # Constructor provenance, not the caller's request shape, controls eligibility.
  live <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, sources)
  on.exit(live$dispose(), add = TRUE)
  assert_identical(dispatch_with(live, "beginSummary", summary_payload(summary_id))$code,
    "invalid_request", "a live source admitted borrowed continuation state")
})

# Dependency facts come from the same native checks used by live and generated readers.
local({
  contract <- openwrangler_r_frame_contract
  stopifnot(!isNamespaceLoaded("arrow"), !isNamespaceLoaded("clock"))
  contract$require_arrow(load_namespace = FALSE)
  assert_identical(isNamespaceLoaded("arrow"), FALSE, "Parquet availability eagerly loaded Arrow")
  original_paths <- .libPaths()
  on.exit(.libPaths(original_paths), add = TRUE)
  .libPaths(.Library, include.site = FALSE)
  error_for <- function(check, package, minimum = NULL) {
    error <- tryCatch({ check(); NULL }, error = identity)
    stopifnot(inherits(error, "openwrangler_native_r_dependency_error"),
      inherits(error, "openwrangler_r_frame_error"))
    wanted <- list(packageName = package)
    if (!is.null(minimum)) wanted$minimumVersion <- minimum
    wanted$namespaceAvailable <- FALSE
    assert_identical(error$requirements, list(wanted), paste(package, "missing requirement facts changed"))
    assert_identical(error$code, "missing-package", "a native dependency lost its recoverable frame code")
    error
  }
  arrow_error <- error_for(contract$require_arrow, "arrow", "23.0.1.1")
  error_for(contract$require_nanoparquet, "nanoparquet", "0.5.1")
  error_for(contract$clock_helpers$clock_require, "clock", "0.7.4")
  for (library in c("dplyr", "data.table", "collapse")) {
    minimum <- switch(library, dplyr = "1.2.1", data.table = "1.18.2.1", collapse = "2.1.7")
    error_for(function() contract$require_r_library(library), library, minimum)
  }
  reader_error <- error_for(function() openwrangler_r_kernel_agent$load_file_source(
    list(path = tempfile("unread-parquet-input-"), format = "parquet"), contract$limits$columns), "arrow", "23.0.1.1")
  assert_identical(conditionMessage(reader_error), conditionMessage(arrow_error), "the reader replaced dependency guidance")
  error_for(function() openwrangler_r_kernel_agent$load_file_source(
    list(path = tempfile("unread-excel-input-"), format = "excel", sheetIndex = 0L), contract$limits$columns), "readxl", "1.4.5")
  .libPaths(original_paths)
  outdated <- tryCatch(contract$require_package("arrow", "999.0", "Arrow is incompatible"), error = identity)
  assert_identical(outdated$requirements, list(list(packageName = "arrow", minimumVersion = "999.0",
    observedVersion = as.character(getNamespaceVersion("arrow")), namespaceAvailable = TRUE)),
    "an incompatible installed package lost its loaded version")
  assert_identical(isNamespaceLoaded("clock"), FALSE, "ordinary Parquet requirements loaded clock")
})

# The existing nested operations use native vectors and repeat ordinary siblings.
local({
  special <- paste0(intToUtf8(c(1L, 0x0378L, 0x1f600L)), "\"\\u0378")
  record_name <- paste0("record-", special)
  field_name <- paste0("field-", special)
  for (flavor in c("base", "tibble", "data.table")) {
    sources <- new.env(parent = baseenv())
    source <- data.frame(id = 1:4, sibling = c("a", "b", "c", "d"))
    source$items <- list(c(1L, NA_integer_), integer(), NULL, 3L)
    source$record <- list(list(code = "a", count = 1L), NULL,
      list(code = "", count = NA_integer_), list(code = "d", count = 4L))
    for (index in c(1L, 3L, 4L)) names(source$record[[index]])[[1L]] <- field_name
    names(source)[[4L]] <- record_name
    sources$frame <- switch(flavor, base = source, tibble = tibble::as_tibble(source),
      data.table = data.table::as.data.table(source))
    if (flavor == "data.table") data.table::setkeyv(sources$frame, "id")
    before <- serialize(sources$frame, NULL, version = 3L)
    nested_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, sources)
    session <- "01234567-0123-4123-8123-012345678901"
    opened <- dispatch_with(nested_agent, "openSession", list(
      sessionId = session, variableName = "frame", page = page_window()))
    assert_identical(opened$kind, "page", paste(flavor, "flat container source did not open"))
    steps <- list(
      list(id = "native-extract", kind = "extractStructFields", params = list(
        column = list(id = "r:c:3", name = record_name), fields = I(list(
          list(field = field_name, newColumn = "code"), list(field = "count", newColumn = "count"))))),
      list(id = "native-explode", kind = "explodeList", params = list(column = list(id = "r:c:2", name = "items")))
    )
    revision <- 0L
    for (step in steps) {
      preview <- dispatch_with(nested_agent, "previewStep", list(
        sessionId = session, revision = revision, step = step, page = page_window()))
      assert_identical(preview$kind, "stepPreview", paste(flavor, step$kind, "did not preview"))
      expected <- source
      if (step$kind == "extractStructFields") {
        expected$code <- c("a", NA_character_, "", "d")
        expected$count <- c(1L, NA_integer_, NA_integer_, 4L)
        assert_identical(vapply(preview$page$page$rows, `[[`, character(1L), "id"), paste0("r:r:", 0:3),
          "Extract Struct Fields replaced source row identities")
      } else {
        expected <- source[c(1L, 1L, 2L, 3L, 4L), , drop = FALSE]
        row.names(expected) <- NULL
        expected$items <- c(1L, NA_integer_, NA_integer_, NA_integer_, 3L)
        assert_identical(preview$diff$addedRows, 5L, "Explode List reported the wrong added rows")
        assert_identical(preview$diff$removedRows, 4L, "Explode List reported the wrong removed rows")
        assert_identical(any(vapply(preview$page$page$rows, `[[`, character(1L), "id") %in% paste0("r:r:", 0:3)),
          FALSE, "Explode List reused source row identities")
      }
      generated <- new.env(parent = baseenv())
      generated$frame <- unserialize(before)
      eval(parse(text = preview$code), envir = generated)
      assert_identical(as.data.frame(generated$open_wrangler_result), expected,
        paste(flavor, step$kind, "generated native values differ"))
      if (flavor == "data.table") assert_identical(data.table::key(generated$open_wrangler_result), "id",
        paste(step$kind, "lost a valid sibling data.table key"))
      assert_identical(serialize(generated$frame, NULL, version = 3L), before,
        paste(step$kind, "generated execution mutated source"))
      discarded <- dispatch_with(nested_agent, "discardDraft", list(
        sessionId = session, revision = revision + 1L, page = page_window()))
      assert_identical(discarded$page, opened$page, paste(step$kind, "discard did not restore source"))
      revision <- revision + 2L
      repeated <- dispatch_with(nested_agent, "previewStep", list(sessionId = session, revision = revision, step = step, page = page_window()))
      applied <- dispatch_with(nested_agent, "applyDraft", list(sessionId = session, revision = repeated$revision, page = page_window()))
      assert_identical(applied$page, preview$page, paste(step$kind, "Apply changed its preview"))
      info <- dispatch_with(nested_agent, "inspectStepInfo", list(sessionId = session, revision = applied$revision, stepId = step$id))
      inspected <- dispatch_with(nested_agent, "inspectStepPage", list(sessionId = session, revision = applied$revision, stepId = step$id, side = "output", page = page_window()))
      assert_identical(info$kind, "stepInspectionInfo", paste(step$kind, "inspection metadata failed"))
      expected_inspection <- preview$page; expected_inspection$schema <- NULL
      assert_identical(info$code, preview$code, paste(step$kind, "inspection changed generated code"))
      assert_identical(inspected$page, expected_inspection, paste(step$kind, "inspection changed output metadata or identities"))
      undone <- dispatch_with(nested_agent, "undoStep", list(sessionId = session, revision = applied$revision, page = page_window()))
      assert_identical(undone$page, opened$page, paste(step$kind, "Undo lost source prototypes"))
      redone <- dispatch_with(nested_agent, "redoStep", list(sessionId = session, revision = undone$revision, expectedStepId = step$id, page = page_window()))
      assert_identical(redone$page, applied$page, paste(step$kind, "Redo changed output"))
      assert_identical(redone$code, applied$code, paste(step$kind, "Redo changed generated code"))
      # Removing retained containers leaves ordinary scalar CSV output.
      removed <- if (step$kind == "extractStructFields") list(list(id = "r:c:2", name = "items"), list(id = "r:c:3", name = record_name)) else list(list(id = "r:c:3", name = record_name))
      drop <- list(id = paste0(step$id, "-drop"), kind = "dropColumns", params = list(columns = I(removed)))
      drop_preview <- dispatch_with(nested_agent, "previewStep", list(sessionId = session, revision = redone$revision, step = drop, page = page_window()))
      drop_applied <- dispatch_with(nested_agent, "applyDraft", list(sessionId = session, revision = drop_preview$revision, page = page_window()))
      exported <- dispatch_with(nested_agent, "exportData", list(sessionId = session, revision = drop_applied$revision, exportId = export_id, options = csv_export_options))
      assert_identical(exported$kind, "dataExported", paste(step$kind, "scalar CSV export failed", exported$message))
      chunk <- dispatch_with(nested_agent, "readDataExport", list(sessionId = session, revision = drop_applied$revision, exportId = export_id, offset = 0L, limit = exported$bytes))
      dispatch_with(nested_agent, "closeDataExport", list(sessionId = session, revision = drop_applied$revision, exportId = export_id))
      csv <- read.csv(text = rawToChar(jsonlite::base64_dec(chunk$data)), check.names = FALSE)
      expected_csv <- expected[setdiff(names(expected), vapply(removed, `[[`, character(1L), "name"))]
      # read.csv reads an unquoted missing character field as empty text. The
      # native/generated assertions retain the distinction; check its CSV form.
      expected_read <- expected_csv
      if (step$kind == "extractStructFields") {
        csv_text <- rawToChar(jsonlite::base64_dec(chunk$data))
        assert_identical(grepl('2,"b",,', csv_text, fixed = TRUE), TRUE, "CSV did not encode the missing record field")
        assert_identical(grepl('3,"c","",', csv_text, fixed = TRUE), TRUE, "CSV did not quote the present empty text")
        expected_read$code[is.na(expected_read$code)] <- ""
      }
      assert_identical(csv, expected_read, paste(step$kind, "CSV export changed scalar values"))
      exported_generated <- new.env(parent = baseenv()); exported_generated$frame <- unserialize(before)
      eval(parse(text = drop_applied$code), exported_generated)
      assert_identical(as.data.frame(exported_generated$open_wrangler_result), expected_csv, paste(step$kind, "generated Extract/Explode + Drop changed values"))
      drop_undone <- dispatch_with(nested_agent, "undoStep", list(sessionId = session, revision = drop_applied$revision, page = page_window()))
      source_undone <- dispatch_with(nested_agent, "undoStep", list(sessionId = session, revision = drop_undone$revision, page = page_window()))
      assert_identical(source_undone$page, opened$page, paste(step$kind, "history did not restore nested source"))
      revision <- source_undone$revision
    }
    assert_identical(serialize(sources$frame, NULL, version = 3L), before, "native nested operation mutated source")
    nested_agent$dispose()
  }
})
local({
  special <- paste0(intToUtf8(c(1L, 0x0378L, 0x1f600L)), "\"\\u0378")
  leaves <- list(
    wide = bit64::as.integer64(c("9223372036854775807", NA)),
    category = ordered(c(special, NA), levels = c("b", special)),
    empty_category = factor(NA_character_, levels = character()),
    day = as.Date(c("2026-01-01", NA)),
    at = as.POSIXct(c("2026-01-01 12:00:00", NA), tz = "America/New_York"),
    at_no_timezone = structure(c(1767225600, NA_real_), class = c("POSIXct", "POSIXt")),
    elapsed = structure(c(90, NA_real_), class = "difftime", units = "mins"),
    number = c(-0, NaN, Inf, -Inf),
    text = c("__proto__", "", NA_character_),
    flag = c(TRUE, FALSE, NA)
  )
  for (name in names(leaves)) {
    leaf <- leaves[[name]]
    names(leaf) <- c("__proto__", rep(NA_character_, length(leaf) - 1L))
    source <- data.frame(id = 1:4)
    empty <- leaf[integer()]
    source$items <- list(leaf, empty, NULL, list())
    source$sibling <- I(list(list(), NULL, list(), NULL))
    before <- serialize(source, NULL, version = 3L)
    sources <- new.env(parent = baseenv()); sources$frame <- source
    latest <- NULL
    contract <- openwrangler_r_frame_contract
    capture_nested <- contract$capture_nested_result
    contract$capture_nested_result <- function(...) { latest <<- capture_nested(...); latest }
    leaf_agent <- openwrangler_r_kernel_agent$new_agent(contract, sources)
    session <- "01234567-0123-4123-8123-012345678901"
    opened <- dispatch_with(leaf_agent, "openSession", list(sessionId = session, variableName = "frame", page = page_window()))
    assert_identical(opened$kind, "page", paste(name, "list did not open"))
    step <- list(id = paste0("explode-", name), kind = "explodeList", params = list(column = list(id = "r:c:1", name = "items")))
    preview <- dispatch_with(leaf_agent, "previewStep", list(sessionId = session, revision = 0L, step = step, page = page_window()))
    assert_identical(preview$kind, "stepPreview", paste(name, "list did not explode", preview$message))
    generated <- new.env(parent = baseenv()); generated$frame <- unserialize(before)
    eval(parse(text = preview$code), generated)
    assert_identical(generated$open_wrangler_result, latest$snapshot, paste(name, "live/generated exact leaf metadata differs"))
    output <- generated$open_wrangler_result$items
    expected <- leaf[c(seq_along(leaf), NA_integer_, NA_integer_, NA_integer_)]
    names(expected) <- c(names(leaf), "", "", "")
    assert_identical(output, expected, paste(name, "flattening lost names, type, or missingness"))
    assert_identical(generated$open_wrangler_result$sibling,
      source$sibling[c(rep.int(1L, length(leaf)), 2L, 3L, 4L)],
      paste(name, "flattening lost the untyped AsIs sibling"))
    if (name == "number") assert_identical(1 / output[[1L]], -Inf, "Explode lost signed zero")
    if (name == "wide") assert_identical(as.character(output[[1L]]), "9223372036854775807", "Explode rounded integer64")
    assert_identical(serialize(sources$frame, NULL, version = 3L), before, "leaf expansion mutated the native source")
    assert_identical(serialize(generated$frame, NULL, version = 3L), before, "generated leaf expansion mutated the source")
    leaf_agent$dispose()
  }
})

local({
  # Synthetic cross-writer Parquet and openpyxl homogeneous sheets, with explicit cached formula cells.
  root <- tempfile("ow-file-loaders-")
  dir.create(root)
  on.exit(unlink(root, recursive = TRUE), add = TRUE)
  load_file <- openwrangler_r_kernel_agent$load_file_source
  maximum_columns <- openwrangler_r_frame_contract$limits$columns
  stopifnot(is.function(load_file), requireNamespace("readxl", quietly = TRUE), requireNamespace("nanoparquet", quietly = TRUE),
    requireNamespace("arrow", quietly = TRUE), requireNamespace("clock", quietly = TRUE))
  check_file <- function(descriptor, expected, library = "base", text_sibling = FALSE) {
    bytes <- readBin(descriptor$path, "raw", file.size(descriptor$path))
    connections <- getAllConnections()
    loaded <- load_file(descriptor, maximum_columns = maximum_columns)
    assert_identical(loaded, expected, "Native file reader lost source values, types, names or nulls")
    environment <- new.env(parent = baseenv())
    environment$.ow_csv_source <- loaded
    file_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, environment, file_source = descriptor)
    on.exit(file_agent$dispose(), add = TRUE)
    opened <- dispatch_with(file_agent, "openSession", list(sessionId = session_id, variableName = ".ow_csv_source", page = page_window(), library = library))
    assert_identical(opened$kind, "page", "Native file session failed to open")
    sheets <- dispatch_with(file_agent, "listExcelSheets", list(sessionId = session_id))
    if (identical(descriptor$format, "excel")) {
      assert_identical(sheets$kind, "excelSheets", "Native Excel metadata failed")
      assert_identical(sheets$sessionId, session_id, "Excel metadata changed session ownership")
      assert_identical(unlist(sheets$sheets, use.names = FALSE), readxl::excel_sheets(descriptor$path), "Native Excel metadata changed exact sheet names")
      unavailable <- dispatch_with(file_agent, "listExcelSheets", list(sessionId = rename_session_id))
      assert_identical(unavailable$code, "unknown_session", "Excel metadata accepted a different session")
    } else {
      assert_identical(sheets$code, "invalid_source", "Excel metadata accepted a non-Excel file")
    }
    preview <- dispatch_with(file_agent, "previewStep", list(
      sessionId = session_id, revision = 0L, page = page_window(),
      step = list(id = "file-clone", kind = "cloneColumn", params = list(column = list(id = "r:c:0", name = names(expected)[[1L]]), newName = "copied"))
    ))
    assert_identical(preview$kind, "stepPreview", "Native file cleaning failed to preview")
    applied <- dispatch_with(file_agent, "applyDraft", list(sessionId = session_id, revision = preview$revision, page = page_window()))
    assert_identical(applied$action, "apply", "Native file cleaning failed to apply")
    expected$copied <- expected[[1L]]
    if (text_sibling) {
      preview <- dispatch_with(file_agent, "previewStep", list(
        sessionId = session_id, revision = applied$revision, page = page_window(),
        step = list(id = "file-sibling", kind = "textLength", params = list(column = list(id = "r:c:3", name = "text"), newColumn = "text_length"))
      ))
      assert_identical(preview$kind, "stepPreview", "An ordinary sibling operation rejected precise timestamps")
      applied <- dispatch_with(file_agent, "applyDraft", list(sessionId = session_id, revision = preview$revision, page = page_window()))
      expected$text_length <- nchar(expected$text)
    }
    generated <- new.env(parent = baseenv())
    eval(parse(text = applied$code), envir = generated)
    assert_identical(generated$open_wrangler_result, expected, "Generated file load/cleaning differs from expected native output")
    assert_identical(grep("^\\.ow_", ls(generated, all.names = TRUE), value = TRUE), character(), "Generated file program leaked private bindings")
    exported <- dispatch_with(file_agent, "exportData", list(sessionId = session_id, revision = applied$revision, exportId = export_id, options = parquet_export_options))
    assert_identical(exported$kind, "dataExported", "Native file result failed to export")
    chunk <- dispatch_with(file_agent, "readDataExport", list(sessionId = session_id, revision = applied$revision, exportId = export_id, offset = 0L, limit = 65536L))
    assert_identical(chunk$bytes, exported$bytes, "Tiny native file export was truncated")
    output <- file.path(root, "export.parquet")
    writeBin(jsonlite::base64_dec(chunk$data), output)
    assert_identical(load_file(list(path = output, format = "parquet"), maximum_columns = maximum_columns), expected, "Export/reopen differs from generated file cleaning")
    assert_identical(environment$.ow_csv_source, loaded, "Native file cleaning mutated its captured source")
    assert_identical(readBin(descriptor$path, "raw", length(bytes) + 1L), bytes, "Native/generated file cleaning modified source bytes")
    file_agent$dispose()
    on.exit(NULL)
    assert_identical(getAllConnections(), connections, "Native file workflow retained a connection")
    invisible(applied$code)
  }
  csv_path <- file.path(root, "options.csv")
  writeBin(iconv("1;'  é  '\r2;'two\r\nlines'\r", from = "UTF-8", to = "UTF-16BE", toRaw = TRUE)[[1L]], csv_path)
  check_file(list(path = csv_path, format = "csv", header = FALSE, delimiter = ";", encoding = "utf-16be", quoteChar = "'"),
    data.frame(V1 = 1:2, V2 = c("  é  ", "two\r\nlines")))
  writeBin(c(charToRaw("id,label\n1,"), as.raw(255L), charToRaw("\n2,text\n")), csv_path)
  check_file(list(path = csv_path, format = "csv", header = TRUE, delimiter = ",", encoding = "utf8-lossy", quoteChar = "\""),
    data.frame(id = 1:2, label = c("\ufffd", "text")))
  json_path <- file.path(root, "sample.ndjson")
  writeLines(c('{"id":1,"text":"  é  ","flag":true,"amount":1.5}', '', '{"id":2,"text":"","flag":false}', '{"id":3,"text":null,"amount":2.5}'), json_path, useBytes = TRUE)
  check_file(list(path = json_path, format = "jsonl"), data.frame(id = 1:3, text = c("  é  ", "", NA), flag = c(TRUE, FALSE, NA), amount = c(1.5, NA, 2.5)))
  parquet_path <- normalizePath("fixtures/r-file-input.parquet")
  check_file(list(path = parquet_path, format = "parquet"), data.frame(
    id = bit64::as.integer64(c("1", NA, "9007199254740991")), text = c("  é  ", "", NA), flag = c(TRUE, FALSE, NA), amount = c(2.5, NaN, NA),
    at = structure(c(1789569600.123456, (2^51 - 1) / 1e6, NA), class = c("POSIXct", "POSIXt"), tzone = "Europe/Rome"), date = as.Date(c("2026-09-16", NA, "2000-01-01")),
    unsigned32 = c(0L, .Machine$integer.max, NA_integer_), unsigned64 = bit64::as.integer64(c("0", "9223372036854775807", NA)),
    # PyArrow timestamp("ns") arrays from int64 ticks 1774751400000000000, +1, null.
    civil_ns = clock::naive_time_parse(c("2026-03-29 02:30:00.000000000", "2026-03-29 02:30:00.000000001", NA_character_), format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond"),
    utc_ns = clock::as_sys_time(clock::naive_time_parse(c("2026-03-29 02:30:00.000000000", "2026-03-29 02:30:00.000000001", NA_character_), format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond"))
  ))
  local({
    clock_capture <- NULL
    clock_contract <- openwrangler_r_frame_contract
    clock_contract$capture_frame <- function(value, ...) {
      clock_capture <<- openwrangler_r_frame_contract$capture_frame(value, ...)
      clock_capture
    }
    previous_tz <- Sys.getenv("TZ", unset = NA_character_)
    on.exit(if (is.na(previous_tz)) Sys.unsetenv("TZ") else Sys.setenv(TZ = previous_tz), add = TRUE)
    Sys.setenv(TZ = "America/New_York")
    ticks <- c("-9223372036854775808", "-1", "1774751400000000000", "1774751400000000001", NA_character_, "1792895400123456789", "9223372036854775807")
    text <- c("1677-09-21 00:12:43.145224192", "1969-12-31 23:59:59.999999999", "2026-03-29 02:30:00.000000000",
      "2026-03-29 02:30:00.000000001", NA_character_, "2026-10-25 02:30:00.123456789", "2262-04-11 23:47:16.854775807")
    local <- clock::naive_time_parse(text, format = "%Y-%m-%d %H:%M:%S", precision = "nanosecond")
    stopifnot(identical(format(clock::as_duration(local)), ticks), !is.na(local[[1L]]))
    precise_path <- file.path(root, "precise.parquet")
    array <- arrow::Array$create(ticks)$cast(arrow::int64())
    arrow::write_parquet(arrow::Table$create(
      local = array$cast(arrow::timestamp("ns")), utc = array$cast(arrow::timestamp("ns", "Europe/Berlin")),
      amount = seq_along(ticks), text = c("alpha", "beta", "gamma", "delta", NA_character_, "x", "y")
    ), precise_path, use_dictionary = TRUE, chunk_size = 2L)
    assert_identical(arrow::read_parquet(precise_path, as_data_frame = FALSE)$utc$type$timezone(), "Europe/Berlin",
      "the precise timestamp fixture did not restore its named Arrow timezone")
    expected <- data.frame(local = local, utc = clock::as_sys_time(local), amount = seq_along(ticks), text = c("alpha", "beta", "gamma", "delta", NA_character_, "x", "y"))
    for (library in c("base", "dplyr", "data.table", "collapse")) {
      code <- check_file(list(path = precise_path, format = "parquet"), expected, library = library, text_sibling = TRUE)
      exported <- arrow::read_parquet(file.path(root, "export.parquet"), as_data_frame = FALSE)
      for (name in c("local", "utc", "copied")) assert_identical(exported[[name]]$cast(arrow::int64())$cast(arrow::utf8())$as_vector(), ticks,
        "Precise Parquet export changed a tick or null")
      assert_identical(exported$local$type$ToString(), "timestamp[ns]", "Parquet civil timestamp acquired a timezone")
      assert_identical(exported$utc$type$ToString(), "timestamp[ns, tz=UTC]", "Parquet instant lost UTC semantics")
      bytes <- readBin(precise_path, "raw", file.size(precise_path))
      # Cloning a column does not depend on its family; changing a datetime
      # column's timezone stops steps that depend on that datetime column (verified below).
      writeBin(bytes, precise_path)
      reference <- list(id = "r:c:0", name = "local")
      for (case in list(
        list(
          step = list(id = "precise-sort", kind = "sortRows", params = list(
            rules = I(list(list(column = reference, direction = "desc", nulls = "last")))
          )),
          rows = c(7L, 6L, 4L, 3L, 2L, 1L, 5L)
        ),
        list(
          step = list(id = "precise-filter", kind = "filterRows", params = list(filterModel = list(
            filters = I(list(list(column = reference, type = "datetime", predicates = I(list(
              list(kind = "predicate", operator = "gte", value = "2026-03-29T02:30:00.000000001")
            ))))),
            sort = I(list())
          ))),
          rows = c(4L, 6L, 7L)
        ),
        list(
          step = list(id = "precise-missing", kind = "dropMissingRows", params = list(
            columns = I(list(reference)), how = "any"
          )),
          rows = c(1L, 2L, 3L, 4L, 6L, 7L)
        ),
        list(
          step = list(id = "precise-duplicates", kind = "dropDuplicates", params = list(
            columns = I(list(reference)), keep = "first"
          )),
          sourceRows = c(1:7, 3L), rows = 1:7
        )
      )) {
        source <- if (is.null(case$sourceRows)) expected else expected[case$sourceRows, , drop = FALSE]
        environment <- new.env(parent = baseenv()); environment$frame <- source
        row_agent <- openwrangler_r_kernel_agent$new_agent(clock_contract, environment)
        opened <- dispatch_with(row_agent, "openSession", list(sessionId = session_id, variableName = "frame", page = page_window(), library = library))
        assert_identical(opened$kind, "page", "Precise row workflow failed to open")
        formatted <- dispatch_with(row_agent, "previewStep", list(sessionId = session_id, revision = 0L, page = page_window(),
          step = list(id = "precise-format", kind = "formatDatetime", params = list(column = reference, format = "%Y-%m-%d %H:%M:%OS9", newColumn = "formatted"))))
        assert_identical(formatted$kind, "stepPreview", "Format Datetime refused a precise timestamp")
        assert_identical(unname(get("snapshot", envir = clock_capture, inherits = FALSE)$formatted),
          if (is.null(case$sourceRows)) text else text[case$sourceRows], "Format Datetime changed a precise timestamp at the int64 limits")
        discarded <- dispatch_with(row_agent, "discardDraft", list(sessionId = session_id, revision = formatted$revision, page = page_window()))
        current <- dispatch_with(row_agent, "getPage", list(sessionId = session_id, page = page_window()))
        assert_identical(current$page, opened$page, "A discarded precise Format Datetime changed the published frame")
        preview <- dispatch_with(row_agent, "previewStep", list(sessionId = session_id, revision = discarded$revision, page = page_window(), step = case$step))
        assert_identical(preview$kind, "stepPreview", "Precise row operation failed to preview")
        result <- get("snapshot", envir = clock_capture, inherits = FALSE)
        assert_identical(result$amount, expected$amount[case$rows], "Precise row operation selected or ordered the wrong values")
        applied <- dispatch_with(row_agent, "applyDraft", list(sessionId = session_id, revision = preview$revision, page = page_window()))
        generated <- new.env(parent = baseenv()); generated$frame <- source
        eval(parse(text = applied$code), generated)
        assert_identical(generated$open_wrangler_result, result, "Generated precise row operation differs from live output")
        assert_identical(environment$frame, source, "Precise row operation changed its source")
        assert_identical(generated$frame, source, "Generated precise row operation changed its source")
        row_agent$dispose()
      }
    }
    for (unit in c("ms", "us")) {
      scale <- if (unit == "ms") 1000 else 1000000
      raw <- c(-1, 1774751400 * scale, NA_real_)
      typed <- arrow::Array$create(bit64::as.integer64(raw))$cast(arrow::timestamp(unit))
      path <- file.path(root, paste0("civil-", unit, ".parquet"))
      arrow::write_parquet(arrow::Table$create(local = typed), path)
      loaded <- load_file(list(path = path, format = "parquet"), maximum_columns = maximum_columns)
      assert_identical(format(clock::as_duration(loaded$local)), as.character(bit64::as.integer64(raw)), "Civil Parquet unit or pre-epoch tick changed")
      assert_identical(clock::time_point_precision(loaded$local), if (unit == "ms") "millisecond" else "microsecond", "Civil Parquet precision changed")
    }
    wide_path <- file.path(root, "wide-utc-microseconds.parquet")
    arrow::write_parquet(arrow::Table$create(at = arrow::Array$create(c("16725225600000000", "16725225600000001", NA_character_))$cast(arrow::int64())$cast(arrow::timestamp("us", "UTC"))), wide_path)
    check_file(list(path = wide_path, format = "parquet"), data.frame(at = clock::as_sys_time(clock::naive_time_parse(
      c("2500-01-01 00:00:00.000000", "2500-01-01 00:00:00.000001", NA_character_), format = "%Y-%m-%d %H:%M:%S", precision = "microsecond"))))
    for (library in c("data.table", "collapse")) {
      environment <- new.env(parent = baseenv()); environment$.ow_csv_source <- load_file(list(path = precise_path, format = "parquet"), maximum_columns = maximum_columns)
      viewer <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, environment, file_source = list(path = precise_path, format = "parquet"))
      opened <- dispatch_with(viewer, "openSession", list(sessionId = session_id, variableName = ".ow_csv_source", page = page_window(), library = library))
      assert_identical(opened$kind, "page", "A library could not open exact timestamps")
      assert_identical(opened$library, library, "Opening exact timestamps changed the selected library")
      reference <- list(id = "r:c:0", name = "local")
      page <- page_window(
        sorts = list(list(column = reference, direction = "desc", nulls = "last")),
        filters = list(list(column = reference, type = "datetime", predicates = I(list(list(
          kind = "predicate", operator = "gte", value = "2026-03-29T02:30:00.000000001"
        )))))
      )
      viewed <- dispatch_with(viewer, "getPage", list(sessionId = session_id, page = page))
      assert_identical(viewed$kind, "page", "A viewing library rejected exact timestamp filters or sorting")
      assert_identical(vapply(viewed$page$page$rows, `[[`, character(1L), "id"), c("r:r:6", "r:r:5", "r:r:3"), "Viewing rounded timestamp comparisons")
      profile <- dispatch_with(viewer, "getSummary", list(sessionId = session_id, columns = I(list(reference)), view = page$view))
      assert_identical(profile$kind, "summary", "A viewing library could not profile exact timestamps")
      assert_identical(profile$summaries[[1L]]$totalCount, 3L, "Exact timestamp profile ignored the view filter")
      renamed <- expected; names(renamed)[[1L]] <- "renamed"
      summed <- expected; summed$sum <- expected$amount + 1L
      revision <- 0L
      for (case in list(
        list(step = list(id = "precise-rename", kind = "renameColumn", params = list(column = reference, newName = "renamed")), result = renamed),
        list(step = formula_step("precise-formula", "add", "sum", left_position = 3L, left_name = "amount", value = 1), result = summed),
        list(step = list(id = "precise-custom", kind = "customCode", params = list(code = "result <- df")), result = expected)
      )) {
        preview <- dispatch_with(viewer, "previewStep", list(sessionId = session_id, revision = revision, page = page_window(), step = case$step))
        assert_identical(preview$kind, "stepPreview", paste(library, case$step$kind, "rejected a frame with exact timestamps"))
        generated <- new.env(parent = baseenv())
        eval(parse(text = preview$code), generated)
        assert_identical(generated$open_wrangler_result, case$result, paste(library, case$step$kind, "changed exact timestamps"))
        discarded <- dispatch_with(viewer, "discardDraft", list(sessionId = session_id, revision = preview$revision, page = page_window()))
        assert_identical(discarded$page, opened$page, paste(library, case$step$kind, "discard did not restore the source"))
        revision <- preview$revision + 1L
      }
      exported <- dispatch_with(viewer, "exportData", list(sessionId = session_id, revision = revision, exportId = export_id, options = parquet_export_options))
      assert_identical(exported$kind, "dataExported", "A library could not export exact timestamps")
      chunk <- dispatch_with(viewer, "readDataExport", list(sessionId = session_id, revision = revision, exportId = export_id, offset = 0L, limit = 65536L))
      output <- file.path(root, "view-only-export.parquet"); writeBin(jsonlite::base64_dec(chunk$data), output)
      exported <- arrow::read_parquet(output, as_data_frame = FALSE)
      assert_identical(exported$local$cast(arrow::int64())$cast(arrow::utf8())$as_vector(), ticks, "Export changed exact civil timestamp ticks")
      assert_identical(exported$utc$type$ToString(), "timestamp[ns, tz=UTC]", "Export changed timestamp meaning")
      assert_identical(environment$.ow_csv_source, expected, "Viewing, cleaning or export changed the original source")
      viewer$dispose()
    }
  })
  # Every data.frame opens, cleans and generates code as its plain flavor in every library.
  local({
    plain <- data.frame(id = 1:3, group = c("b", "a", "a"), value = c(3L, 1L, 2L))
    tibble_plain <- tibble::as_tibble(plain)
    table_plain <- data.table::as.data.table(plain)
    auto_indexed <- data.table::copy(table_plain)
    invisible(auto_indexed[value == 2L])
    stopifnot("index" %in% names(attributes(auto_indexed)))
    cases <- list(
      list(source = structure(plain, class = c("tbl", "data.frame")), plain = plain),
      list(source = structure(plain, class = c("foreign_frame", "data.frame"), origin = "test"), plain = plain),
      list(source = dplyr::group_by(tibble_plain, group), plain = tibble_plain),
      list(source = dplyr::rowwise(tibble_plain), plain = tibble_plain),
      list(source = collapse::findex_by(plain, group, id), plain = plain),
      list(source = auto_indexed, plain = table_plain)
    )
    step <- list(id = "subclass-sort", kind = "sortRows", params = list(
      rules = I(list(list(column = list(id = "r:c:2", name = "value"), direction = "desc", nulls = "last")))
    ))
    run <- function(source, library) {
      environment <- new.env(parent = baseenv()); environment$frame <- source
      agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, environment)
      on.exit(agent$dispose())
      opened <- dispatch_with(agent, "openSession", list(sessionId = session_id, variableName = "frame", page = page_window(), library = library))
      assert_identical(opened$kind, "page", paste(library, "could not open", paste(class(source), collapse = "/")))
      preview <- dispatch_with(agent, "previewStep", list(sessionId = session_id, revision = 0L, page = page_window(), step = step))
      applied <- dispatch_with(agent, "applyDraft", list(sessionId = session_id, revision = preview$revision, page = page_window()))
      generated <- new.env(parent = baseenv()); generated$frame <- source
      eval(parse(text = applied$code), generated)
      assert_identical(environment$frame, source, "Opening a dataframe subclass changed its source")
      assert_identical(generated$frame, source, "Generated code changed a dataframe subclass source")
      list(page = applied$page, result = generated$open_wrangler_result)
    }
    for (library in c("base", "dplyr", "data.table", "collapse")) for (case in cases) {
      label <- paste(library, paste(class(case$source), collapse = "/"))
      expected <- run(case$plain, library)
      actual <- run(case$source, library)
      assert_identical(actual$page, expected$page, paste(label, "showed a different page than its plain flavor"))
      assert_identical(actual$result, expected$result, paste(label, "generated a different result than its plain flavor"))
    }
  })
  # DuckDB 1.5.5 fixtures use COPY (<query>) TO '<fixture>' (FORMAT PARQUET).
  # r-file-legacy-integers.parquet:
  # SELECT signed8::TINYINT AS signed8,signed16::SMALLINT AS signed16,
  #   signed32::INTEGER AS signed32,signed64::BIGINT AS signed64,
  #   unsigned8::UTINYINT AS unsigned8,unsigned16::USMALLINT AS unsigned16,
  #   unsigned32::UINTEGER AS unsigned32,unsigned64::UBIGINT AS unsigned64 FROM (VALUES
  #   (-128,-32768,-2147483647,9007199254740993,0,0,0,0),
  #   (127,32767,2147483647,9223372036854775807,255,65535,2147483647,9007199254740991),
  #   (NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL))
  #   t(signed8,signed16,signed32,signed64,unsigned8,unsigned16,unsigned32,unsigned64)
  legacy_path <- file.path(root, "legacy.parquet")
  file.copy("fixtures/r-file-legacy-integers.parquet", legacy_path)
  legacy_metadata <- nanoparquet::read_parquet_metadata(legacy_path)
  stopifnot(all(vapply(legacy_metadata$schema$logical_type[-1L], is.null, logical(1L))))
  assert_identical(legacy_metadata$schema$converted_type[-1L],
    c("INT_8", "INT_16", "INT_32", "INT_64", "UINT_8", "UINT_16", "UINT_32", "UINT_64"),
    "External writer fixture no longer exercises legacy integer annotations")
  legacy_code <- check_file(list(path = legacy_path, format = "parquet"), data.frame(
    signed8 = c(-128L, 127L, NA_integer_), signed16 = c(-32768L, 32767L, NA_integer_),
    signed32 = c(-2147483647L, 2147483647L, NA_integer_),
    signed64 = bit64::as.integer64(c("9007199254740993", "9223372036854775807", NA)),
    unsigned8 = c(0L, 255L, NA_integer_), unsigned16 = c(0L, 65535L, NA_integer_),
    unsigned32 = c(0L, 2147483647L, NA_integer_),
    unsigned64 = bit64::as.integer64(c("0", "9007199254740991", NA))
  ))
  check_file(list(path = normalizePath("fixtures/r-file-legacy-local-timestamp.parquet"), format = "parquet"),
    data.frame(first_column = clock::naive_time_parse(c("2026-09-17 10:00:00", NA_character_), format = "%Y-%m-%d %H:%M:%S", precision = "microsecond")))
  check_file(list(path = normalizePath("fixtures/r-file-legacy-uint64-inexact.parquet"), format = "parquet"),
    data.frame(first_column = bit64::as.integer64(c("9007199254740993", NA_character_))))
  check_parquet_refusal <- function(expected) {
    bytes <- readBin(legacy_path, "raw", file.size(legacy_path))
    connections <- getAllConnections()
    error <- tryCatch(load_file(list(path = legacy_path, format = "parquet"), maximum_columns = maximum_columns), error = identity)
    stopifnot(inherits(error, "error"))
    for (text in c(expected, "Select a compatible Python engine, or explicitly convert this field before opening it in R.")) {
      if (!grepl(text, conditionMessage(error), fixed = TRUE)) stop("Missing refusal detail: ", text, "; actual: ", conditionMessage(error))
    }
    stopifnot(nchar(conditionMessage(error), type = "bytes") < 2048L,
      !grepl("\n", conditionMessage(error), fixed = TRUE),
      !grepl(strrep("x", 130L), conditionMessage(error), fixed = TRUE))
    generated <- new.env(parent = baseenv())
    generated_error <- tryCatch(eval(parse(text = legacy_code), envir = generated), error = identity)
    stopifnot(inherits(generated_error, "error"), !exists("open_wrangler_result", envir = generated, inherits = FALSE))
    assert_identical(conditionMessage(generated_error), conditionMessage(error), "Generated Parquet refusal differs from live loading")
    assert_identical(readBin(legacy_path, "raw", length(bytes) + 1L), bytes, "Refused Parquet modified source bytes")
    assert_identical(getAllConnections(), connections, "Refused Parquet retained a connection")
  }
  # Refusal queries, with first_column as the selected field:
  # uint32-overflow: SELECT value::UINTEGER AS first_column FROM (VALUES (4294967295), (NULL)) t(value)
  # int64-sentinel: SELECT value::BIGINT AS first_column FROM (VALUES (-9223372036854775808), (NULL)) t(value)
  for (fixture in list(
    list(name = "uint32-overflow", physical = "INT32", converted = "UINT_32", reason = "integer values exceed the native signed integer range"),
    list(name = "int64-sentinel", physical = "INT64", converted = "INT_64", reason = "native integer missing sentinels are present source values")
  )) {
    file.copy(file.path("fixtures", paste0("r-file-legacy-", fixture$name, ".parquet")), legacy_path, overwrite = TRUE)
    check_parquet_refusal(c('column 1 "first_column"', paste0("physical=", fixture$physical),
      paste0("converted=", fixture$converted), fixture$reason,
      "logical=none"))
  }
  # PyArrow 25.0.1 write_table(timestamp("us") values 1500-01-01, 2500-01-01,
  # 2026-03-29 02:30, null; use_deprecated_int96_timestamps=True). Default native
  # Arrow nanosecond decoding wraps the first two values into different centuries.
  writeBin(memDecompress(jsonlite::base64_dec(paste0(
    "H4sIAAAAAAAC/0VRPU8CQRB9t5B1QyQhxr3cJlcQAxdJ+BANjcFiDhEUjUhCbL0gAQsFD5T4I0ysLPkF9v4GC/+Rhbt3F33FzOzM",
    "e282u30a1GVadmXzXHKJLaAAZC3xs97JZo6Bz/ou8Pb9UhPA12sREnJbOmUpZE7zuQsgU2A6pjZYqgCZVuUGHL4YTcf3gWSQvMgc",
    "FixhC+Uq14MruWqA55TpSmYLe23Z75Z344lSWd8ERgTtztAsceUxrs0NR3hC86BcZ5MGg8vrw3iH82HVDA4mpHFFMXpEK/IndEI0",
    "oVY0It8nujBFi+g0avxnjbYJw6QaGp3Wd41P5OsnztTuRUx/9SeKYaz86W186CT6TjJsJfkITn4ehI9P42VlNJ9XgjCcrfLP43Bx",
    "N3vI7zeqe9W6cs2rnllAX3/OL2LL5wehAQAA"
  )), type = "gzip"), legacy_path)
  check_parquet_refusal(c('column 1 "at"', "physical=INT96", "unannotated physical type is not supported"))
  # Metadata admission must reject mismatched carriers and invalid widths before native reading.
  file.copy("fixtures/r-file-legacy-integers.parquet", legacy_path, overwrite = TRUE)
  local({
    namespace <- asNamespace("nanoparquet")
    original <- get("read_parquet_metadata", envir = namespace)
    on.exit({
      unlockBinding("read_parquet_metadata", namespace)
      assign("read_parquet_metadata", original, envir = namespace)
      lockBinding("read_parquet_metadata", namespace)
    }, add = TRUE)
    for (case in list(
      list(physical = "INT64", logical = NULL, reason = "integer bit width 8 requires physical INT32"),
      list(physical = "INT32", logical = list(type = "INT", bit_width = 64L, is_signed = TRUE), reason = "integer bit width 64 requires physical INT64"),
      list(physical = "INT32", logical = list(type = "INT", bit_width = 7L, is_signed = TRUE), reason = "integer annotation requires bit width")
    )) {
      changed <- legacy_metadata
      changed$schema$type[[2L]] <- case$physical
      changed$schema$logical_type[2L] <- list(case$logical)
      changed$schema$name[[2L]] <- paste0("quoted\"\n", strrep("x", 200L))
      unlockBinding("read_parquet_metadata", namespace)
      assign("read_parquet_metadata", function(...) changed, envir = namespace)
      lockBinding("read_parquet_metadata", namespace)
      check_parquet_refusal(c('column 1 "quoted\\\"\\n', paste0("physical=", case$physical), "converted=INT_8", case$reason))
    }
    for (adjusted in c(FALSE, TRUE)) {
      ticks <- arrow::Array$create(c("0", NA_character_))$cast(arrow::int64())
      arrow::write_parquet(arrow::Table$create(first_column = ticks$cast(arrow::timestamp("ns", if (adjusted) "UTC" else ""))), legacy_path)
      changed <- original(legacy_path)
      changed$schema$logical_type[[2L]]$is_adjusted_to_utc <- !adjusted
      unlockBinding("read_parquet_metadata", namespace)
      assign("read_parquet_metadata", function(...) changed, envir = namespace)
      lockBinding("read_parquet_metadata", namespace)
      check_parquet_refusal(c('column 1 "first_column"', "physical=INT64", paste0("isAdjustedToUTC=", !adjusted),
        "Arrow timestamp metadata disagrees with the Parquet annotation"))
    }
  })
  excel_path <- normalizePath("fixtures/r-file-input.xlsx")
  excel <- structure(list(c(1, 2, 3), c("  é  ", "NA", NA), c(TRUE, FALSE, NA), c(2.5, NA, -0.5),
    structure(c(1789561800.123, NA, 946684800), class = c("POSIXct", "POSIXt"), tzone = "UTC"),
    c(1, 4, 7), c(2, 5, 8), c(3, 6, 9)), names = c("id", "text", "flag", "amount", "at", "same", "same", ""), class = "data.frame", row.names = .set_row_names(3L))
  check_file(list(path = excel_path, format = "excel", sheetName = " values é "), excel)
  assert_identical(load_file(list(path = excel_path, format = "excel", sheetIndex = 0L), maximum_columns = maximum_columns), excel, "Excel zero-based sheet index changed the selected source")
  # Metadata reads the retained file afresh without replacing the already captured dataframe.
  metadata_path <- file.path(root, "metadata.xlsx")
  file.copy(excel_path, metadata_path)
  metadata_environment <- new.env(parent = baseenv())
  metadata_environment$.ow_csv_source <- excel
  metadata_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, metadata_environment,
    file_source = list(path = metadata_path, format = "excel", sheetIndex = 0L))
  on.exit(metadata_agent$dispose(), add = TRUE)
  stopifnot(identical(dispatch_with(metadata_agent, "openSession", list(sessionId = session_id, variableName = ".ow_csv_source", page = page_window()))$kind, "page"))
  unlink(metadata_path)
  unavailable <- dispatch_with(metadata_agent, "listExcelSheets", list(sessionId = session_id))
  assert_identical(unavailable$code, "runtime_error", "Unavailable Excel metadata lost its native diagnostic")
  assert_identical(unavailable$recoverable, TRUE, "Ordinary Excel metadata failure disabled manual selection")
  assert_identical(dispatch_with(metadata_agent, "getPage", list(sessionId = session_id, page = page_window()))$kind, "page", "Metadata failure replaced the captured frame")
  file.copy(excel_path, metadata_path)
  assert_identical(unlist(dispatch_with(metadata_agent, "listExcelSheets", list(sessionId = session_id))$sheets, use.names = FALSE), c(" values é ", "mixed", "cached"), "Excel metadata did not read the current retained file")
  dispatch_with(metadata_agent, "closeSession", list(sessionId = session_id))
  assert_identical(dispatch_with(metadata_agent, "listExcelSheets", list(sessionId = session_id))$code, "unknown_session", "Excel metadata outlived its session")
  legacy_path <- file.path(root, "legacy.xls")
  writeBin(memDecompress(jsonlite::base64_dec(paste(readLines("fixtures/legacy.xls.gz.base64"), collapse = "")), type = "gzip"), legacy_path)
  check_file(list(path = legacy_path, format = "excel", sheetName = "second"), data.frame(name = c("second", "résumé"), value = c(2, 3), active = c(FALSE, TRUE)))
  cached <- load_file(list(path = excel_path, format = "excel", sheetName = "cached"), maximum_columns = maximum_columns)
  assert_identical(cached, data.frame(true_zero = 0, cached_zero = 0, cached_three = 3, uncached = NA, error = NA, whitespace = NA), "Excel cached values, zero, errors or blank semantics changed")
  for (sheet in list(list(sheetName = "mixed"), list(sheetName = "missing"), list(sheetIndex = 99L))) {
    error <- tryCatch(load_file(c(list(path = excel_path, format = "excel"), sheet), maximum_columns = maximum_columns), error = identity)
    stopifnot(inherits(error, "error"))
  }
  check_file(list(path = normalizePath("fixtures/r-file-int64-boundary.parquet"), format = "parquet"),
    data.frame(id = bit64::as.integer64(c("9007199254740992", "9007199254740993", NA_character_))))
  check_file(list(path = normalizePath("fixtures/r-file-timestamp-boundary.parquet"), format = "parquet"),
    data.frame(at = clock::as_sys_time(clock::naive_time_parse(c("2041-05-10 11:56:53.685248", "2041-05-10 11:56:53.685249", "1898-08-23 12:03:06.314752"),
      format = "%Y-%m-%d %H:%M:%S", precision = "microsecond"))))
  for (name in c("r-file-int32-sentinel.parquet", "r-file-uint32-overflow.parquet", "r-file-uint64-overflow.parquet")) {
    path <- normalizePath(file.path("fixtures", name))
    bytes <- readBin(path, "raw", file.size(path))
    error <- tryCatch(load_file(list(path = path, format = "parquet"), maximum_columns = maximum_columns), error = identity)
    stopifnot(inherits(error, "error"))
    assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "Refused Parquet changed source bytes")
  }
  for (text in c('{"x":9007199254740993}\n{"x":null}', '{"x":-0}\n{"x":-0.0}', '{"x":"\\ud800\\udc00"}\n{"x":"literal\\\\u0000"}', '{"":1}\n{}')) {
    writeLines(text, json_path, useBytes = TRUE)
    value <- load_file(list(path = json_path, format = "jsonl"), maximum_columns = maximum_columns)
    if (startsWith(text, '{"x":9007')) assert_identical(as.character(value$x), c("9007199254740993", NA), "JSONL rounded an exact integer64")
    if (startsWith(text, '{"x":-0}')) assert_identical(1 / value$x, c(-Inf, -Inf), "JSONL lost negative zero")
    if (startsWith(text, '{"x":"')) assert_identical(value$x, c("𐀀", "literal\\u0000"), "JSONL changed valid Unicode or literal escape text")
    if (startsWith(text, '{"":')) assert_identical(value[[1L]], c(1L, NA_integer_), "JSONL lost an empty field name or absent field")
  }
  for (text in c('{"x":1e309}', '{"x":1e-999}', '{"x":-9223372036854775808}', '{"x":9007199254740993}\n{"x":1.5}', '{"x":9007199254740993}\n{"x":-0}', '{"x":1}\n{"x":"1"}', '{"x":[1]}', '{"x":{}}', '{"x":1,"x":2}', '{"x":"\\u0000"}', '{"x":"\\ud800"}', '{"x":"\\udc00"}', '[1]', '{"x":1} trailing')) {
    writeLines(text, json_path, useBytes = TRUE)
    connections <- getAllConnections()
    error <- tryCatch(load_file(list(path = json_path, format = "jsonl"), maximum_columns = maximum_columns), error = identity)
    stopifnot(inherits(error, "error"))
    assert_identical(getAllConnections(), connections, "Refused JSONL retained a connection")
  }
  duration_path <- file.path(root, "duration.parquet")
  duration <- data.frame(id = 1:3, elapsed = as.difftime(c(3600, NA, 7200), units = "secs"), label = factor(c("b", NA, "a"), levels = c("a", "b", "unused")))
  nanoparquet::write_parquet(duration, duration_path)
  check_file(list(path = duration_path, format = "parquet"), duration)
  for (ticks in list(c(-(2^51 - 1), NA, 2^51 - 1), c(-(2^51), NA, 2^51), c(2^51 + 1, NA, 2^51 + 2))) {
    frame <- data.frame(elapsed = as.difftime(ticks / 1e9, units = "secs"))
    nanoparquet::write_parquet(frame, duration_path)
    actual <- tryCatch(load_file(list(path = duration_path, format = "parquet"), maximum_columns = maximum_columns), error = identity)
    if (all(abs(ticks) < 2^51, na.rm = TRUE)) assert_identical(actual, frame, "Exact duration tick boundary lost precision") else stopifnot(inherits(actual, "error"))
  }
  writeLines(c('{"id":1,"label":"a","all":null}', sprintf('{"id":%d}', 2:1024), '{"new":3,"id":1025,"label":"b"}', '{}'), json_path)
  assert_identical(load_file(list(path = json_path, format = "jsonl"), maximum_columns = maximum_columns), data.frame(id = c(1:1025, NA_integer_), label = c("a", rep(NA_character_, 1023L), "b", NA_character_), all = rep(NA, 1026L), new = c(rep(NA_integer_, 1024L), 3L, NA_integer_)), "JSONL batch boundaries changed first-seen fields, reordered keys or missing values")
  for (last in c('{"x":-0}', '{"x":"text"}')) {
    writeLines(c('{"x":9007199254740993}', rep('{}', 1023L), last), json_path)
    stopifnot(inherits(tryCatch(load_file(list(path = json_path, format = "jsonl"), maximum_columns = maximum_columns), error = identity), "error"))
  }
  # Native writer controls protect empty/all-null input and R-export factor metadata without extra binary fixtures.
  for (frame in list(data.frame(id = integer(), label = character()), data.frame(id = c(NA_integer_, NA_integer_), label = c(NA_character_, NA_character_)), data.frame(id = 1:3, label = factor(c("b", NA, "a"), levels = c("a", "b", "unused"))))) {
    path <- file.path(root, "native.parquet")
    nanoparquet::write_parquet(frame, path)
    assert_identical(load_file(list(path = path, format = "parquet"), maximum_columns = maximum_columns), frame, "Native Parquet empty/null/factor metadata changed")
  }
  # A 70,000-row group makes low-cardinality text load through dictionary codes; stored dictionaries still load as factors.
  rows <- 70000L
  labels <- rep_len(c("caf\u00e9", "", "plain", NA), rows)
  identifiers <- sprintf("id-%06d", seq_len(rows))
  category <- factor(rep_len(c("y", "x"), rows), levels = c("x", "y"))
  dictionary_path <- file.path(root, "dictionary-text.parquet")
  arrow::write_parquet(arrow::Table$create(label = labels, identifier = identifiers, category = arrow::Array$create(category)), dictionary_path, chunk_size = rows)
  altrep <- options(arrow.use_altrep = TRUE)
  loaded <- load_file(list(path = dictionary_path, format = "parquet"), maximum_columns = maximum_columns)
  assert_identical(getOption("arrow.use_altrep"), TRUE, "Parquet loading did not restore the caller's Arrow conversion option")
  options(altrep)
  assert_identical(loaded, data.frame(label = labels, identifier = identifiers, category = category), "Dictionary-coded Parquet text changed values, missing cells or column types")
  assert_identical(Encoding(loaded$label[[1L]]), "UTF-8", "Dictionary-coded Parquet text lost its UTF-8 marking")
})

source("r/tests/kernel_agent_viewing.R", local = FALSE)
rename_preview <- dispatch(
  "previewStep",
  list(
    sessionId = rename_session_id,
    revision = 0L,
    step = rename_step("duplicate", "second duplicate"),
    page = page_window(row_limit = 1L, column_offset = 1L, column_limit = 1L)
  )
)
assert_identical(rename_preview$kind, "stepPreview", "the R rename did not preview")
assert_identical(isolated_capture_count, 1L, "the first mutation did not create exactly one isolated snapshot")
assert_identical(full_capture_count, 1L, "the first rename did not capture exactly one draft result")
assert_identical(rename_preview$revision, 1L, "the R preview revision changed")
assert_identical(
  rename_preview$page$page$columnIds,
  list("r:c:1"),
  "the R preview did not preserve its projected column identity"
)
assert_identical(
  rename_preview$page$schema[[2L]]$name,
  "second duplicate",
  "the R preview did not publish the renamed schema"
)
assert_identical(
  vapply(rename_preview$page$schema, `[[`, logical(1L), "nullable"),
  rename_nullability,
  "the R preview narrowed the conservative live-session nullability contract"
)
assert_identical(rename_preview$diff$changedCells, 0L, "renaming reported changed cell values")
assert_identical(rename_preview$diff$cells, list(), "the bounded rename diff returned cell payloads")

stale_apply <- dispatch(
  "applyDraft",
  list(sessionId = rename_session_id, revision = 0L, page = page_window())
)
assert_identical(stale_apply$kind, "error", "a stale R draft apply was accepted")
assert_identical(stale_apply$code, "stale_revision", "the stale R revision diagnostic changed")
rename_discard <- dispatch(
  "discardDraft",
  list(sessionId = rename_session_id, revision = 1L, page = page_window())
)
assert_identical(rename_discard$action, "discard", "the R draft did not discard")
assert_identical(rename_discard$revision, 2L, "discard did not advance the R session revision")
assert_identical(rename_discard$page$schema[[2L]]$name, "duplicate", "discard kept the draft schema")
assert_identical(
  vapply(rename_discard$page$schema, `[[`, logical(1L), "nullable"),
  rename_nullability,
  "discard changed the live-session nullability contract"
)
assert_identical(rename_discard$code, "", "discarding the first R draft emitted a cleaning program")

rename_preview <- dispatch(
  "previewStep",
  list(
    sessionId = rename_session_id,
    revision = 2L,
    step = rename_step("duplicate", "second duplicate"),
    page = page_window(column_offset = 1L, column_limit = 1L)
  )
)
rename_apply <- dispatch(
  "applyDraft",
  list(sessionId = rename_session_id, revision = 3L, page = page_window(column_offset = 1L, column_limit = 1L))
)
assert_identical(rename_apply$action, "apply", "the R rename draft did not apply")
assert_identical(rename_apply$revision, 4L, "apply did not advance the R session revision")
assert_identical(rename_apply$page$schema[[2L]]$name, "second duplicate", "apply lost the renamed schema")
assert_identical(
  vapply(rename_apply$page$schema, `[[`, logical(1L), "nullable"),
  rename_nullability,
  "apply changed the live-session nullability contract"
)
if (!grepl("data.table::copy", rename_apply$code, fixed = TRUE)) {
  stop("generated R cleaning code did not isolate data.table input", call. = FALSE)
}

rename_inspection <- inspect_step(
  rename_session_id,
  4L,
  "rename-step",
  page_window(row_limit = 1L, column_offset = 1L, column_limit = 1L)
)
assert_identical(rename_inspection$kind, "stepInspection", "the applied R rename could not be inspected")
assert_identical(rename_inspection$revision, 4L, "inspection changed the R session revision")
assert_identical(rename_inspection$stepIndex, 0L, "inspection reported the wrong applied-step index")
assert_schema_less_inspection(rename_inspection, "R rename inspection")
assert_identical(
  rename_inspection$inputPage$page$columnIds,
  list("r:c:1"),
  "inspection ignored the input projection"
)
assert_identical(rename_inspection$diff$changedCells, 0L, "inspection reported renamed cells as changed")
if (!grepl("second duplicate", rename_inspection$code, fixed = TRUE)) {
  stop("inspection did not return code for the selected R plan prefix", call. = FALSE)
}

assign("rename_frame", source_environment$rename_frame, envir = .GlobalEnv)
eval(parse(text = rename_apply$code), envir = .GlobalEnv)
generated_result <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(names(generated_result)[[2L]], "second duplicate", "generated R code did not execute the rename")
assert_identical(
  get("rename_frame", envir = .GlobalEnv, inherits = FALSE),
  rename_source_before,
  "generated R code mutated its source dataframe"
)
rm("rename_frame", "open_wrangler_result", envir = .GlobalEnv)

edited_preview <- dispatch(
  "previewStep",
  list(
    sessionId = rename_session_id,
    revision = 4L,
    step = rename_step("duplicate", "updated duplicate"),
    replaceStepId = "rename-step",
    page = page_window()
  )
)
assert_identical(edited_preview$revision, 5L, "editing the latest R step did not advance the revision")
assert_identical(
  vapply(edited_preview$page$schema, `[[`, logical(1L), "nullable"),
  rename_nullability,
  "editing the latest R step changed the nullability contract"
)
edited_apply <- dispatch(
  "applyDraft",
  list(sessionId = rename_session_id, revision = 5L, page = page_window())
)
assert_identical(edited_apply$page$schema[[2L]]$name, "updated duplicate", "the edited R step did not apply")
rename_undo <- dispatch(
  "undoStep",
  list(sessionId = rename_session_id, revision = 6L, page = page_window())
)
assert_identical(rename_undo$action, "undo", "the latest R step did not undo")
assert_identical(rename_undo$revision, 7L, "undo did not advance the R session revision")
assert_identical(rename_undo$page$schema[[2L]]$name, "duplicate", "undo did not replay the immutable original")
assert_identical(
  vapply(rename_undo$page$schema, `[[`, logical(1L), "nullable"),
  rename_nullability,
  "undo changed the live-session nullability contract"
)
assert_identical(rename_undo$code, "", "undoing the final R step emitted a cleaning program")

unsupported_step <- dispatch(
  "previewStep",
  list(
    sessionId = rename_session_id,
    revision = 7L,
    step = list(
      id = "unsupported-step",
      kind = "oneHotEncode",
      params = list(
        column = list(id = "r:c:1", name = "duplicate"),
        prefix = "ignored"
      )
    ),
    page = page_window()
  )
)
assert_identical(unsupported_step$kind, "error", "malformed R one-hot parameters were accepted")
assert_identical(unsupported_step$code, "invalid_request", "the malformed one-hot diagnostic changed")
assert_identical(source_environment$rename_frame, rename_source_before, "the R editing lifecycle mutated its source")
source("r/tests/kernel_agent_earlier_step.R", local = FALSE)

source_environment$categorical_frame <- data.frame(
  zeta = factor(c("b", "a", NA, ""), levels = c("a", "b", "", "unused")),
  alpha = c("y", "x", NA_character_, ""),
  value = 1:4,
  check.names = FALSE,
  row.names = paste0("categorical-", 1:4)
)
categorical_source_before <- unserialize(serialize(source_environment$categorical_frame, NULL, version = 3L))
one_hot_step <- list(
  id = "one-hot-step",
  kind = "oneHotEncode",
  params = list(columns = I(list(
    list(id = "r:c:0", name = "zeta"),
    list(id = "r:c:1", name = "alpha")
  )))
)
one_hot_open <- dispatch(
  "openSession",
  list(sessionId = one_hot_session_id, variableName = "categorical_frame", page = page_window())
)
assert_identical(one_hot_open$kind, "page", "the R one-hot session did not open")
one_hot_preview <- dispatch(
  "previewStep",
  list(
    sessionId = one_hot_session_id,
    revision = 0L,
    step = one_hot_step,
    page = page_window()
  )
)
assert_identical(one_hot_preview$kind, "stepPreview", "R one-hot encoding did not preview")
assert_identical(
  vapply(one_hot_preview$page$schema, `[[`, character(1L), "name"),
  c("value", "alpha_x", "alpha_y", "zeta_a", "zeta_b"),
  "R one-hot encoding did not globally order generated UTF-8 names"
)
assert_identical(
  vapply(one_hot_preview$page$schema, `[[`, character(1L), "id"),
  c("r:c:2", paste0("c:step:one-hot-step:", 0:3)),
  "R one-hot encoding assigned unstable generated identities"
)
assert_identical(one_hot_preview$diff$addedColumns, as.list(c("alpha_x", "alpha_y", "zeta_a", "zeta_b")), "R one-hot encoding lost added-column diff names")
assert_identical(one_hot_preview$diff$removedColumns, as.list(c("zeta", "alpha")), "R one-hot encoding lost selected input-order removals")
assert_identical(
  vapply(one_hot_preview$page$schema[-1L], `[[`, logical(1L), "nullable"),
  rep(FALSE, 4L),
  "R one-hot indicators were nullable"
)
one_hot_discard <- dispatch(
  "discardDraft",
  list(sessionId = one_hot_session_id, revision = 1L, page = page_window())
)
assert_identical(one_hot_discard$action, "discard", "the R one-hot draft did not discard")
one_hot_preview <- dispatch(
  "previewStep",
  list(sessionId = one_hot_session_id, revision = 2L, step = one_hot_step, page = page_window())
)
one_hot_apply <- dispatch(
  "applyDraft",
  list(sessionId = one_hot_session_id, revision = 3L, page = page_window())
)
assert_identical(one_hot_apply$action, "apply", "the R one-hot draft did not apply")
one_hot_inspection <- inspect_step(one_hot_session_id, 4L, "one-hot-step", page_window())
assert_identical(one_hot_inspection$kind, "stepInspection", "the applied R one-hot step was not inspectable")
assert_schema_less_inspection(one_hot_inspection, "R one-hot inspection")
assign("categorical_frame", source_environment$categorical_frame, envir = .GlobalEnv)
eval(parse(text = one_hot_apply$code), envir = .GlobalEnv)
one_hot_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  names(one_hot_generated),
  c("value", "alpha_x", "alpha_y", "zeta_a", "zeta_b"),
  "generated R one-hot code returned the wrong schema"
)
assert_identical(one_hot_generated$alpha_x, c(0L, 1L, 0L, 0L), "generated R one-hot code encoded the wrong rows")
assert_identical(one_hot_generated$zeta_b, c(1L, 0L, 0L, 0L), "generated R one-hot code encoded factor levels instead of observed values")
assert_identical(get("categorical_frame", envir = .GlobalEnv), categorical_source_before, "generated R one-hot code mutated its source")
rm("categorical_frame", "open_wrangler_result", envir = .GlobalEnv)
one_hot_undo <- dispatch(
  "undoStep",
  list(sessionId = one_hot_session_id, revision = 4L, page = page_window())
)
assert_identical(one_hot_undo$action, "undo", "the applied R one-hot step did not undo")
assert_identical(one_hot_undo$page$shape$columns, 3L, "undo retained R one-hot outputs")
assert_identical(dispatch("closeSession", list(sessionId = one_hot_session_id))$kind, "closed", "the R one-hot session did not close")

source_environment$categorical_reversed_frame <- data.frame(
  first = c("a", "b"),
  duplicate = c("x", "x"),
  duplicate = c("y", "y"),
  value = 1:2,
  check.names = FALSE
)
categorical_reversed_session_id <- "adadadad-adad-4dad-8dad-adadadadadad"
assert_identical(
  dispatch("openSession", list(sessionId = categorical_reversed_session_id, variableName = "categorical_reversed_frame", page = page_window()))$kind,
  "page",
  "the reversed categorical-reference session did not open"
)
categorical_reversed_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_reversed_session_id,
    revision = 0L,
    step = list(
      id = "categorical-reversed-step",
      kind = "oneHotEncode",
      params = list(columns = I(list(
        list(id = "r:c:2", name = "duplicate"),
        list(id = "r:c:0", name = "first"),
        list(id = "r:c:1", name = "duplicate")
      )))
    ),
    page = page_window()
  )
)
assert_identical(categorical_reversed_preview$kind, "stepPreview", "reversed R one-hot references did not preview")
assert_identical(
  categorical_reversed_preview$diff$removedColumns,
  as.list(c("first", "duplicate", "duplicate")),
  "R one-hot removed-column diffs did not follow source-schema order with duplicate names"
)
assert_identical(
  dispatch("closeSession", list(sessionId = categorical_reversed_session_id))$kind,
  "closed",
  "the reversed categorical-reference session did not close"
)

source_environment$multi_label_frame <- data.frame(
  tags = factor(c(NA, "", "red|β", "red||blue|red"), levels = c("", "red|β", "red||blue|red", "unused")),
  value = 1:4,
  check.names = FALSE
)
multi_label_source_before <- unserialize(serialize(source_environment$multi_label_frame, NULL, version = 3L))
multi_label_step <- list(
  id = "multi-label-step",
  kind = "multiLabelBinarize",
  params = list(
    column = list(id = "r:c:0", name = "tags"),
    delimiter = "|",
    prefix = ""
  )
)
assert_identical(
  dispatch("openSession", list(sessionId = multi_label_session_id, variableName = "multi_label_frame", page = page_window()))$kind,
  "page",
  "the R multi-label session did not open"
)
multi_label_preview <- dispatch(
  "previewStep",
  list(sessionId = multi_label_session_id, revision = 0L, step = multi_label_step, page = page_window())
)
assert_identical(multi_label_preview$kind, "stepPreview", "R multi-label binarization did not preview")
assert_identical(
  vapply(multi_label_preview$page$schema, `[[`, character(1L), "name"),
  c("tags", "value", "blue", "red", "β"),
  "R multi-label binarization trimmed, dropped, or misordered literal tokens"
)
assert_identical(multi_label_preview$diff$removedColumns, list(), "R multi-label default unexpectedly dropped its source")
assert_identical(multi_label_preview$diff$addedColumns, as.list(c("blue", "red", "β")), "R multi-label diff lost generated names")
multi_label_apply <- dispatch(
  "applyDraft",
  list(sessionId = multi_label_session_id, revision = 1L, page = page_window())
)
multi_label_inspection <- inspect_step(multi_label_session_id, 2L, "multi-label-step", page_window())
assert_identical(multi_label_inspection$kind, "stepInspection", "the applied R multi-label step was not inspectable")
assign("multi_label_frame", source_environment$multi_label_frame, envir = .GlobalEnv)
eval(parse(text = multi_label_apply$code), envir = .GlobalEnv)
multi_label_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(names(multi_label_generated), c("tags", "value", "blue", "red", "β"), "generated R multi-label code returned the wrong schema")
assert_identical(multi_label_generated$blue, c(0L, 0L, 0L, 1L), "generated R multi-label code changed literal split semantics")
assert_identical(multi_label_generated$red, c(0L, 0L, 1L, 1L), "generated R multi-label code lost repeated tokens")
assert_identical(get("multi_label_frame", envir = .GlobalEnv), multi_label_source_before, "generated R multi-label code mutated its source")
rm("multi_label_frame", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(dispatch("undoStep", list(sessionId = multi_label_session_id, revision = 2L, page = page_window()))$action, "undo", "the applied R multi-label step did not undo")
assert_identical(dispatch("closeSession", list(sessionId = multi_label_session_id))$kind, "closed", "the R multi-label session did not close")

categorical_oversized_text <- paste0(rep.int("a|", 4097L), collapse = "")
categorical_oversized_text_frame <- data.frame(
  tags = factor(categorical_oversized_text),
  value = 1L,
  check.names = FALSE
)
categorical_oversized_text_environment <- new.env(parent = baseenv())
assign("multi_label_frame", categorical_oversized_text_frame, envir = categorical_oversized_text_environment)
categorical_oversized_text_error <- tryCatch(
  {
    eval(parse(text = multi_label_apply$code), envir = categorical_oversized_text_environment)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_oversized_text_error, "error"),
  TRUE,
  "generated R multi-label code split an oversized source value"
)
categorical_generated_helper <- get(
  "generated_categorical_encode",
  envir = environment(openwrangler_r_kernel_agent$new_agent),
  inherits = FALSE
)
categorical_generated_helper_environment <- new.env(parent = environment(categorical_generated_helper))
categorical_generated_helper_environment$.ow_storage_length <- base::length
categorical_generated_helper_environment$.ow_library <- "base"
environment(categorical_generated_helper) <- categorical_generated_helper_environment
categorical_helper_oversized_error <- tryCatch(
  {
    categorical_generated_helper(
      categorical_oversized_text_frame,
      "multiLabelBinarize",
      list(list(id = "r:c:0", position = 1L, name = "tags", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
      NULL,
      "|",
      "",
      FALSE,
      2048L,
      512L,
      8192L,
      16 * 1024 * 1024,
      8L,
      1024L,
      512L,
      c("r:c:0", "r:c:1"),
      "test"
    )
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_helper_oversized_error, "error") && grepl("bounded valid UTF-8 text", conditionMessage(categorical_helper_oversized_error), fixed = TRUE),
  TRUE,
  "the generated categorical helper did not reject oversized UTF-8 before token expansion"
)

categorical_metadata_level_lengths <- rep.int(8191L, 2047L)
categorical_metadata_level_lengths[seq_len(1500L)] <- 8192L
categorical_metadata_levels <- vapply(seq_len(2047L), function(index) {
  paste0(sprintf("%04d", index), strrep("x", categorical_metadata_level_lengths[[index]] - 4L))
}, character(1L), USE.NAMES = FALSE)
categorical_metadata_frame <- data.frame(
  retained = factor(NA_integer_, levels = categorical_metadata_levels),
  category = factor("a"),
  check.names = FALSE
)
categorical_metadata_error <- tryCatch(
  {
    categorical_generated_helper(
      categorical_metadata_frame,
      "oneHotEncode",
      list(list(id = "r:c:1", position = 2L, name = "category", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
      "_",
      NULL,
      NULL,
      FALSE,
      2048L,
      512L,
      8192L,
      16 * 1024 * 1024,
      8L,
      1024L,
      512L,
      c("r:c:0", "r:c:1"),
      "metadata"
    )
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_metadata_error, "error") && grepl("metadata is too large", conditionMessage(categorical_metadata_error), fixed = TRUE),
  TRUE,
  "generated R one-hot code ignored full resulting-frame metadata"
)
categorical_identity_levels <- categorical_metadata_levels
categorical_identity_levels[1461:1500] <- substring(
  categorical_identity_levels[1461:1500],
  1L,
  8191L
)
categorical_identity_frame <- data.frame(
  retained = factor(NA_integer_, levels = categorical_identity_levels),
  category = factor("a"),
  check.names = FALSE
)
categorical_identity_error <- tryCatch(
  {
    categorical_generated_helper(
      categorical_identity_frame,
      "oneHotEncode",
      list(list(id = "r:c:1", position = 2L, name = "category", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
      "_",
      NULL,
      NULL,
      FALSE,
      2048L,
      512L,
      8192L,
      16 * 1024 * 1024,
      8L,
      1024L,
      512L,
      c("r:c:0", "r:c:1"),
      "metadata"
    )
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_identity_error, "error") && grepl("metadata is too large", conditionMessage(categorical_identity_error), fixed = TRUE),
  TRUE,
  "generated R one-hot code ignored the global derived-identity metadata delta"
)
categorical_metadata_drop_frame <- categorical_metadata_frame
categorical_metadata_drop_frame$retained <- factor(
  "a",
  levels = c("a", categorical_metadata_levels[-1L])
)
categorical_metadata_drop_generated <- categorical_generated_helper(
  categorical_metadata_drop_frame,
  "oneHotEncode",
  list(list(id = "r:c:0", position = 1L, name = "retained", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
  "_",
  NULL,
  NULL,
  TRUE,
  2048L,
  512L,
  8192L,
  16 * 1024 * 1024,
  8L,
  1024L,
  512L,
  c("r:c:0", "r:c:1"),
  "metadata-drop"
)
categorical_metadata_drop_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_metadata_drop_frame,
  1L,
  "retained",
  "_",
  TRUE
)$value
assert_identical(
  categorical_metadata_drop_generated$value,
  categorical_metadata_drop_expected,
  "generated R one-hot metadata accounting did not subtract a dropped near-cap factor"
)
categorical_semantic_metadata_timezone <- strrep("z", 1024L)
categorical_semantic_metadata_frame <- data.frame(
  retained = structure(
    0,
    class = c("POSIXct", "POSIXt"),
    tzone = structure(
      categorical_semantic_metadata_timezone,
      names = "zone",
      class = "AsIs"
    )
  ),
  category = factor("a"),
  check.names = FALSE
)
categorical_semantic_metadata_retain_error <- tryCatch(
  {
    categorical_generated_helper(
      categorical_semantic_metadata_frame,
      "oneHotEncode",
      list(list(
        id = "r:c:1",
        position = 2L,
        name = "category",
        kind = "factor",
        storageMode = "integer",
        classes = "factor",
        timezone = NULL,
        units = NULL
      )),
      "_",
      NULL,
      NULL,
      FALSE,
      2048L,
      1024L,
      8192L,
      3600L,
      8L,
      1024L,
      512L,
      c("r:c:0", "r:c:1"),
      "semantic-metadata-retain"
    )
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_semantic_metadata_retain_error, "error") &&
    grepl("metadata is too large", conditionMessage(categorical_semantic_metadata_retain_error), fixed = TRUE),
  TRUE,
  "generated categorical result metadata ignored a retained timezone"
)
categorical_semantic_metadata_drop <- categorical_generated_helper(
  categorical_semantic_metadata_frame,
  "oneHotEncode",
  list(list(
    id = "r:c:0",
    position = 1L,
    name = "retained",
    kind = "datetime",
    storageMode = "double",
    classes = c("POSIXct", "POSIXt"),
    timezone = categorical_semantic_metadata_timezone,
    units = NULL
  )),
  "_",
  NULL,
  NULL,
  TRUE,
  2048L,
  1024L,
  8192L,
  3600L,
  8L,
  1024L,
  512L,
  c("r:c:0", "r:c:1"),
  "semantic-metadata-drop"
)
categorical_semantic_metadata_drop_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_semantic_metadata_frame,
  1L,
  "retained",
  "_",
  TRUE
)$value
assert_identical(
  categorical_semantic_metadata_drop$value,
  categorical_semantic_metadata_drop_expected,
  "generated categorical result metadata failed to subtract a dropped timezone"
)
categorical_source_metadata_name <- strrep("n", 600L)
source_environment$categorical_source_metadata_frame <- data.frame(
  selected = factor("", levels = ""),
  keep = 1L,
  check.names = FALSE
)
names(source_environment$categorical_source_metadata_frame)[[1L]] <- categorical_source_metadata_name
categorical_source_metadata_session_id <- "afafafaf-afaf-4faf-8faf-afafafafafaf"
assert_identical(
  dispatch("openSession", list(sessionId = categorical_source_metadata_session_id, variableName = "categorical_source_metadata_frame", page = page_window()))$kind,
  "page",
  "the source-metadata categorical session did not open"
)
categorical_source_metadata_step <- list(
  id = "categorical-source-metadata",
  kind = "oneHotEncode",
  params = list(
    columns = I(list(list(id = "r:c:0", name = categorical_source_metadata_name))),
    prefixSeparator = "",
    dropOriginal = TRUE
  )
)
categorical_source_metadata_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_source_metadata_session_id,
    revision = 0L,
    step = categorical_source_metadata_step,
    page = page_window()
  )
)
categorical_source_metadata_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_source_metadata_session_id,
    revision = categorical_source_metadata_preview$revision,
    page = page_window()
  )
)
categorical_oversized_source <- data.frame(
  selected = factor("", levels = c(categorical_metadata_levels, "")),
  keep = 1L,
  check.names = FALSE
)
names(categorical_oversized_source)[[1L]] <- categorical_source_metadata_name
categorical_oversized_source_before <- serialize(categorical_oversized_source, NULL, version = 3L)
categorical_oversized_live_error <- tryCatch(
  {
    openwrangler_r_frame_contract$capture_frame(categorical_oversized_source)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_oversized_live_error, "error"),
  TRUE,
  "the source-metadata regression fixture did not exceed the live payload budget"
)
categorical_source_metadata_environment <- new.env(parent = baseenv())
assign("categorical_source_metadata_frame", categorical_oversized_source, envir = categorical_source_metadata_environment)
categorical_oversized_generated_error <- tryCatch(
  {
    eval(parse(text = categorical_source_metadata_apply$code), envir = categorical_source_metadata_environment)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_oversized_generated_error, "error"),
  TRUE,
  "generated categorical code erased oversized source metadata before validation"
)
assert_identical(
  serialize(get("categorical_source_metadata_frame", envir = categorical_source_metadata_environment), NULL, version = 3L),
  categorical_oversized_source_before,
  "generated categorical source-metadata validation mutated its source"
)
assert_identical(
  dispatch("closeSession", list(sessionId = categorical_source_metadata_session_id))$kind,
  "closed",
  "the source-metadata categorical session did not close"
)

categorical_timezone_metadata_value <- strrep("z", 1024L)
categorical_timezone_metadata_columns <- setNames(
  lapply(seq_len(2047L), function(index) {
    structure(
      0,
      class = c("POSIXct", "POSIXt"),
      tzone = categorical_timezone_metadata_value
    )
  }),
  sprintf("t%04d", seq_len(2047L))
)
source_environment$categorical_timezone_metadata_frame <- structure(
  c(list(f = factor("a")), categorical_timezone_metadata_columns),
  class = "data.frame",
  row.names = .set_row_names(1L)
)
categorical_timezone_metadata_session_id <- "a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5"
assert_identical(
  dispatch(
    "openSession",
    list(
      sessionId = categorical_timezone_metadata_session_id,
      variableName = "categorical_timezone_metadata_frame",
      page = page_window(column_limit = 1L)
    )
  )$kind,
  "page",
  "the timezone-metadata categorical session did not open"
)
categorical_timezone_metadata_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_timezone_metadata_session_id,
    revision = 0L,
    step = list(
      id = "categorical-timezone-metadata",
      kind = "oneHotEncode",
      params = list(
        columns = I(list(list(id = "r:c:1", name = "t0001"))),
        prefixSeparator = "_",
        dropOriginal = TRUE
      )
    ),
    page = page_window(column_limit = 1L)
  )
)
categorical_timezone_metadata_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_timezone_metadata_session_id,
    revision = categorical_timezone_metadata_preview$revision,
    page = page_window(column_limit = 1L)
  )
)
assert_identical(
  categorical_timezone_metadata_apply$kind,
  "planUpdated",
  "the timezone-metadata categorical plan did not compile"
)
categorical_timezone_metadata_levels <- vapply(seq_len(1657L), function(index) {
  paste0(sprintf("%04d", index), strrep("x", 8186L))
}, character(1L), USE.NAMES = FALSE)
categorical_timezone_metadata_near <- source_environment$categorical_timezone_metadata_frame
categorical_timezone_metadata_near[[1L]] <- factor(
  categorical_timezone_metadata_levels[[1L]],
  levels = categorical_timezone_metadata_levels[seq_len(1656L)]
)
categorical_timezone_metadata_near_before <- serialize(
  categorical_timezone_metadata_near,
  NULL,
  version = 3L
)
categorical_timezone_metadata_near_capture <- openwrangler_r_frame_contract$capture_frame(
  categorical_timezone_metadata_near
)
assert_identical(
  categorical_timezone_metadata_near_capture$metadataBytes,
  16770677,
  "the timezone-metadata boundary fixture no longer sits 6539 bytes below the payload cap"
)
categorical_timezone_metadata_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_timezone_metadata_near,
  2L,
  "t0001",
  "_",
  TRUE
)$value
categorical_timezone_metadata_environment <- new.env(parent = baseenv())
assign(
  "categorical_timezone_metadata_frame",
  categorical_timezone_metadata_near,
  envir = categorical_timezone_metadata_environment
)
eval(
  parse(text = categorical_timezone_metadata_apply$code),
  envir = categorical_timezone_metadata_environment
)
categorical_timezone_metadata_generated <- get(
  "open_wrangler_result",
  envir = categorical_timezone_metadata_environment,
  inherits = FALSE
)
assert_identical(
  categorical_timezone_metadata_generated,
  categorical_timezone_metadata_expected,
  "generated categorical code rejected or changed an in-budget timezone-metadata boundary"
)
assert_identical(
  serialize(
    get(
      "categorical_timezone_metadata_frame",
      envir = categorical_timezone_metadata_environment,
      inherits = FALSE
    ),
    NULL,
    version = 3L
  ),
  categorical_timezone_metadata_near_before,
  "generated in-budget timezone-metadata replay mutated its source"
)
categorical_timezone_metadata_oversize <- source_environment$categorical_timezone_metadata_frame
categorical_timezone_metadata_oversize[[1L]] <- factor(
  categorical_timezone_metadata_levels[[1L]],
  levels = categorical_timezone_metadata_levels
)
categorical_timezone_metadata_oversize_before <- serialize(
  categorical_timezone_metadata_oversize,
  NULL,
  version = 3L
)
categorical_timezone_metadata_live_error <- tryCatch(
  {
    openwrangler_r_frame_contract$capture_frame(categorical_timezone_metadata_oversize)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_timezone_metadata_live_error, "error"),
  TRUE,
  "the timezone-metadata oversize fixture remained live-capturable"
)
assign(
  "categorical_timezone_metadata_frame",
  categorical_timezone_metadata_oversize,
  envir = categorical_timezone_metadata_environment
)
categorical_timezone_metadata_generated_error <- tryCatch(
  {
    eval(
      parse(text = categorical_timezone_metadata_apply$code),
      envir = categorical_timezone_metadata_environment
    )
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_timezone_metadata_generated_error, "error"),
  TRUE,
  "generated categorical code ignored oversized timezone metadata"
)
assert_identical(
  serialize(
    get(
      "categorical_timezone_metadata_frame",
      envir = categorical_timezone_metadata_environment,
      inherits = FALSE
    ),
    NULL,
    version = 3L
  ),
  categorical_timezone_metadata_oversize_before,
  "failed generated timezone-metadata validation mutated its source"
)
assert_identical(
  dispatch("closeSession", list(sessionId = categorical_timezone_metadata_session_id))$kind,
  "closed",
  "the timezone-metadata categorical session did not close"
)
rm(list = "categorical_timezone_metadata_frame", envir = source_environment)
rm(
  categorical_metadata_levels,
  categorical_metadata_frame,
  categorical_metadata_drop_frame,
  categorical_identity_levels,
  categorical_identity_frame,
  categorical_oversized_source,
  categorical_oversized_source_before,
  categorical_timezone_metadata_columns,
  categorical_timezone_metadata_environment,
  categorical_timezone_metadata_expected,
  categorical_timezone_metadata_generated,
  categorical_timezone_metadata_levels,
  categorical_timezone_metadata_near,
  categorical_timezone_metadata_near_capture,
  categorical_timezone_metadata_oversize,
  categorical_timezone_metadata_value,
  categorical_semantic_metadata_drop,
  categorical_semantic_metadata_drop_expected,
  categorical_semantic_metadata_frame,
  categorical_semantic_metadata_retain_error,
  categorical_semantic_metadata_timezone,
  categorical_metadata_drop_generated,
  categorical_metadata_drop_expected
)

source_environment$categorical_dynamic_frame <- data.frame(
  cat1 = factor(c("a", "b")),
  cat2 = factor(c("x", "y")),
  keep = 1:2,
  check.names = FALSE
)
categorical_dynamic_session_id <- "aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae"
assert_identical(
  dispatch("openSession", list(sessionId = categorical_dynamic_session_id, variableName = "categorical_dynamic_frame", page = page_window()))$kind,
  "page",
  "the dynamic multi-step categorical session did not open"
)
categorical_dynamic_first_step <- list(
  id = "categorical-dynamic-first",
  kind = "oneHotEncode",
  params = list(
    columns = I(list(list(id = "r:c:0", name = "cat1"))),
    dropOriginal = FALSE
  )
)
categorical_dynamic_first_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_dynamic_session_id,
    revision = 0L,
    step = categorical_dynamic_first_step,
    page = page_window()
  )
)
categorical_dynamic_first_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_dynamic_session_id,
    revision = categorical_dynamic_first_preview$revision,
    page = page_window()
  )
)
categorical_dynamic_second_step <- list(
  id = "categorical-dynamic-second",
  kind = "oneHotEncode",
  params = list(
    columns = I(list(list(id = "r:c:1", name = "cat2"))),
    dropOriginal = FALSE
  )
)
categorical_dynamic_second_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_dynamic_session_id,
    revision = categorical_dynamic_first_apply$revision,
    step = categorical_dynamic_second_step,
    page = page_window()
  )
)
categorical_dynamic_second_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_dynamic_session_id,
    revision = categorical_dynamic_second_preview$revision,
    page = page_window()
  )
)
categorical_dynamic_changed <- data.frame(
  cat1 = factor(c("a", "b", "c")),
  cat2 = factor(c("x", "y", "z")),
  keep = 1:3,
  check.names = FALSE
)
categorical_dynamic_source_before <- serialize(categorical_dynamic_changed, NULL, version = 3L)
categorical_dynamic_live_first <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_dynamic_changed,
  1L,
  "cat1",
  "_",
  FALSE
)$value
categorical_dynamic_live_second <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_dynamic_live_first,
  2L,
  "cat2",
  "_",
  FALSE
)$value
categorical_dynamic_environment <- new.env(parent = baseenv())
assign("categorical_dynamic_frame", categorical_dynamic_changed, envir = categorical_dynamic_environment)
eval(parse(text = categorical_dynamic_second_apply$code), envir = categorical_dynamic_environment)
categorical_dynamic_generated <- get("open_wrangler_result", envir = categorical_dynamic_environment, inherits = FALSE)
assert_identical(
  categorical_dynamic_generated,
  categorical_dynamic_live_second,
  "generated multi-step categorical replay did not follow changed dynamic cardinality"
)
assert_identical(
  serialize(get("categorical_dynamic_frame", envir = categorical_dynamic_environment), NULL, version = 3L),
  categorical_dynamic_source_before,
  "generated multi-step categorical replay mutated its changed source"
)
categorical_dynamic_bundle_first <- categorical_generated_helper(
  categorical_dynamic_changed,
  "oneHotEncode",
  list(list(id = "r:c:0", position = 1L, name = "cat1", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
  "_",
  NULL,
  NULL,
  FALSE,
  2048L,
  512L,
  8192L,
  16 * 1024 * 1024,
  8L,
  1024L,
  512L,
  c("r:c:0", "r:c:1", "r:c:2"),
  "categorical-dynamic-first"
)
categorical_dynamic_bundle_second <- categorical_generated_helper(
  categorical_dynamic_bundle_first$value,
  "oneHotEncode",
  list(list(id = "r:c:1", position = 2L, name = "cat2", kind = "factor", storageMode = "integer", classes = "factor", timezone = NULL, units = NULL)),
  "_",
  NULL,
  NULL,
  FALSE,
  2048L,
  512L,
  8192L,
  16 * 1024 * 1024,
  8L,
  1024L,
  512L,
  categorical_dynamic_bundle_first$outputIds,
  "categorical-dynamic-second"
)
categorical_dynamic_expected_ids <- c(
  "r:c:0",
  "r:c:1",
  "r:c:2",
  paste0("c:step:categorical-dynamic-first:", 0:2),
  paste0("c:step:categorical-dynamic-second:", 0:2)
)
assert_identical(
  categorical_dynamic_bundle_second$outputIds,
  categorical_dynamic_expected_ids,
  "generated multi-step categorical replay lost dynamically flowing output identities"
)
assert_identical(
  categorical_dynamic_bundle_second$value,
  categorical_dynamic_live_second,
  "generated multi-step categorical helper values diverged from live replay"
)
assert_identical(
  dispatch("closeSession", list(sessionId = categorical_dynamic_session_id))$kind,
  "closed",
  "the dynamic multi-step categorical session did not close"
)

source_environment$categorical_lineage_frame <- data.frame(
  cat = c("a", "b"),
  number = c(10, 20),
  check.names = FALSE
)
categorical_lineage_source_before <- serialize(
  source_environment$categorical_lineage_frame,
  NULL,
  version = 3L
)
categorical_lineage_session_id <- "a4a4a4a4-a4a4-44a4-84a4-a4a4a4a4a4a4"
assert_identical(
  dispatch(
    "openSession",
    list(
      sessionId = categorical_lineage_session_id,
      variableName = "categorical_lineage_frame",
      page = page_window()
    )
  )$kind,
  "page",
  "the derived-lineage categorical session did not open"
)
categorical_lineage_first_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_lineage_session_id,
    revision = 0L,
    step = list(
      id = "lineage-category-first",
      kind = "oneHotEncode",
      params = list(
        columns = I(list(list(id = "r:c:0", name = "cat"))),
        prefixSeparator = "_",
        dropOriginal = FALSE
      )
    ),
    page = page_window()
  )
)
categorical_lineage_first_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_lineage_session_id,
    revision = categorical_lineage_first_preview$revision,
    page = page_window()
  )
)
categorical_lineage_formula_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_lineage_session_id,
    revision = categorical_lineage_first_apply$revision,
    step = list(
      id = "make-calc",
      kind = "formula",
      params = list(
        leftColumn = list(id = "r:c:1", name = "number"),
        operator = "add",
        value = 1,
        newColumn = "calc"
      )
    ),
    page = page_window()
  )
)
categorical_lineage_formula_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_lineage_session_id,
    revision = categorical_lineage_formula_preview$revision,
    page = page_window()
  )
)
categorical_lineage_final_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_lineage_session_id,
    revision = categorical_lineage_formula_apply$revision,
    step = list(
      id = "lineage-category-final",
      kind = "oneHotEncode",
      params = list(
        columns = I(list(list(id = "c:step:make-calc:0", name = "calc"))),
        prefixSeparator = "_",
        dropOriginal = FALSE
      )
    ),
    page = page_window()
  )
)
categorical_lineage_final_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = categorical_lineage_session_id,
    revision = categorical_lineage_final_preview$revision,
    page = page_window()
  )
)
assert_identical(
  categorical_lineage_final_apply$kind,
  "planUpdated",
  "the derived-lineage categorical plan did not apply"
)
categorical_lineage_changed <- data.frame(
  cat = c("a", "b", "c"),
  number = c(10, 20, 30),
  check.names = FALSE
)
categorical_lineage_changed_before <- serialize(
  categorical_lineage_changed,
  NULL,
  version = 3L
)
categorical_lineage_live_first <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_lineage_changed,
  1L,
  "cat",
  "_",
  FALSE
)$value
categorical_lineage_live_formula <- openwrangler_r_frame_contract$formula_column_at(
  categorical_lineage_live_first,
  2L,
  "number",
  "add",
  "calc",
  right_value = 1
)
categorical_lineage_live_final <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  categorical_lineage_live_formula,
  length(unclass(categorical_lineage_live_formula)),
  "calc",
  "_",
  FALSE
)$value
categorical_lineage_environment <- new.env(parent = baseenv())
assign(
  "categorical_lineage_frame",
  categorical_lineage_changed,
  envir = categorical_lineage_environment
)
eval(
  parse(text = categorical_lineage_final_apply$code),
  envir = categorical_lineage_environment
)
categorical_lineage_generated <- get(
  "open_wrangler_result",
  envir = categorical_lineage_environment,
  inherits = FALSE
)
assert_identical(
  categorical_lineage_generated,
  categorical_lineage_live_final,
  "generated categorical code lost a shifted noncategorical derived-column identity"
)
assert_identical(
  names(categorical_lineage_generated),
  c("cat", "number", "cat_a", "cat_b", "cat_c", "calc", "calc_11", "calc_21", "calc_31"),
  "generated categorical code returned the wrong shifted derived-column schema"
)
assert_identical(
  serialize(
    get("categorical_lineage_frame", envir = categorical_lineage_environment, inherits = FALSE),
    NULL,
    version = 3L
  ),
  categorical_lineage_changed_before,
  "generated shifted-lineage categorical code mutated its source"
)
assert_identical(
  serialize(source_environment$categorical_lineage_frame, NULL, version = 3L),
  categorical_lineage_source_before,
  "the live derived-lineage categorical plan mutated its source"
)
assert_identical(
  dispatch("closeSession", list(sessionId = categorical_lineage_session_id))$kind,
  "closed",
  "the derived-lineage categorical session did not close"
)

# Generated multi-label code has no aggregate output cap: 100 long tokens repeated past the former 64 MiB limit.
categorical_budget_tokens <- sprintf("token-%03d-%s", seq_len(100L), strrep("x", 55L))
categorical_budget_cell <- paste(categorical_budget_tokens, collapse = "|")
categorical_budget_rows <- 90000L
categorical_budget_frame <- data.frame(
  tags = factor(rep.int(categorical_budget_cell, categorical_budget_rows), levels = categorical_budget_cell),
  value = seq_len(categorical_budget_rows),
  check.names = FALSE
)
categorical_budget_environment <- new.env(parent = baseenv())
assign("multi_label_frame", categorical_budget_frame, envir = categorical_budget_environment)
eval(parse(text = multi_label_apply$code), envir = categorical_budget_environment)
categorical_budget_generated <- get("open_wrangler_result", envir = categorical_budget_environment, inherits = FALSE)
assert_identical(
  dim(categorical_budget_generated),
  c(categorical_budget_rows, 102L),
  "generated R multi-label code refused a large token output"
)
assert_identical(
  unique(categorical_budget_generated[[3L]]),
  1L,
  "generated R multi-label code lost a repeated token"
)
rm("open_wrangler_result", envir = categorical_budget_environment)

categorical_many_tokens <- vapply(0:2048, function(offset) intToUtf8(256L + offset), character(1L))
categorical_high_cardinality_frame <- data.frame(
  tags = factor(paste(categorical_many_tokens, collapse = "|")),
  value = 1L,
  check.names = FALSE
)
assign("multi_label_frame", categorical_high_cardinality_frame, envir = categorical_budget_environment)
categorical_high_cardinality_error <- tryCatch(
  {
    eval(parse(text = multi_label_apply$code), envir = categorical_budget_environment)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_high_cardinality_error, "error") && grepl("output is too large", conditionMessage(categorical_high_cardinality_error), fixed = TRUE),
  TRUE,
  "generated R multi-label code materialized a changed-schema high-cardinality replay"
)
rm(list = "multi_label_frame", envir = categorical_budget_environment)

source_environment$categorical_table <- data.table::data.table(
  primary_key = c("b", "a", "b"),
  tags = c("x|y", "x", NA_character_),
  value = 1:3
)
data.table::setkey(source_environment$categorical_table, primary_key)
categorical_table_before <- data.table::copy(source_environment$categorical_table)
assert_identical(
  dispatch("openSession", list(sessionId = categorical_table_session_id, variableName = "categorical_table", page = page_window()))$kind,
  "page",
  "the R categorical data.table session did not open"
)
categorical_table_step <- list(
  id = "categorical-table-step",
  kind = "multiLabelBinarize",
  params = list(column = list(id = "r:c:1", name = "tags"), delimiter = "|", prefix = "")
)
categorical_table_preview <- dispatch(
  "previewStep",
  list(sessionId = categorical_table_session_id, revision = 0L, step = categorical_table_step, page = page_window())
)
assert_identical(categorical_table_preview$page$frameSemantics$keyColumnIds, list("r:c:0"), "R multi-label preview changed a retained data.table key")
categorical_table_apply <- dispatch(
  "applyDraft",
  list(sessionId = categorical_table_session_id, revision = 1L, page = page_window())
)
assign("categorical_table", source_environment$categorical_table, envir = .GlobalEnv)
eval(parse(text = categorical_table_apply$code), envir = .GlobalEnv)
categorical_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(class(categorical_table_generated), c("data.table", "data.frame"), "generated R categorical code changed data.table class")
assert_identical(data.table::key(categorical_table_generated), "primary_key", "generated R categorical code changed a retained data.table key")
assert_identical(source_environment$categorical_table, categorical_table_before, "R categorical data.table execution mutated its source")
assert_identical(get("categorical_table", envir = .GlobalEnv), categorical_table_before, "generated R categorical data.table code mutated its source")
rm("categorical_table", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(dispatch("closeSession", list(sessionId = categorical_table_session_id))$kind, "closed", "the R categorical data.table session did not close")

for (categorical_row_names in list(c(NA_integer_, -3L), c("first", "second", "third"))) {
  for (categorical_kind in c("oneHotEncode", "multiLabelBinarize")) {
    categorical_one_hot <- identical(categorical_kind, "oneHotEncode")
    source_environment$categorical_single <- data.table::data.table(
      category = if (categorical_one_hot) c("a", "b", "a") else c("a|b", "b", "a")
    )
    data.table::setattr(source_environment$categorical_single, "row.names", categorical_row_names)
    categorical_single_before <- serialize(source_environment$categorical_single, NULL, version = 3L)
    categorical_single_opened <- dispatch("openSession", list(
      sessionId = categorical_table_session_id, variableName = "categorical_single", page = page_window()
    ))
    assert_identical(categorical_single_opened$kind, "page", "a single-column categorical data.table did not open")
    categorical_single_reference <- list(id = "r:c:0", name = "category")
    categorical_single_params <- if (categorical_one_hot) {
      list(columns = I(list(categorical_single_reference)), dropOriginal = TRUE)
    } else {
      list(column = categorical_single_reference, delimiter = "|", prefix = "category_", dropOriginal = TRUE)
    }
    categorical_single_preview <- dispatch("previewStep", list(
      sessionId = categorical_table_session_id, revision = 0L,
      step = list(id = "categorical-single", kind = categorical_kind, params = categorical_single_params),
      page = page_window()
    ))
    assert_identical(categorical_single_preview$kind, "stepPreview", "categorical encoding lost all data.table rows after dropping its last input column")
    assert_identical(categorical_single_preview$page$frameSemantics$rowNames, categorical_single_opened$page$frameSemantics$rowNames, "categorical encoding changed the live row-name mode")
    assert_identical(
      lapply(categorical_single_preview$page$page$rows, function(row) row[c("id", "rowLabel")]),
      lapply(categorical_single_opened$page$page$rows, function(row) row[c("id", "rowLabel")]),
      "categorical encoding changed live row identities or labels"
    )
    categorical_single_environment <- new.env(parent = baseenv())
    categorical_single_environment$categorical_single <- unserialize(categorical_single_before)
    eval(parse(text = categorical_single_preview$code), envir = categorical_single_environment)
    categorical_single_generated <- categorical_single_environment$open_wrangler_result
    assert_identical(class(categorical_single_generated), c("data.table", "data.frame"), "categorical encoding changed data.table class")
    assert_identical(.row_names_info(categorical_single_generated, type = 0L), categorical_row_names, "categorical encoding changed canonical row names")
    assert_identical(names(categorical_single_generated), c("category_a", "category_b"), "categorical encoding changed its output columns")
    assert_identical(categorical_single_generated$category_a, c(1L, 0L, 1L), "categorical encoding changed the first indicator")
    assert_identical(categorical_single_generated$category_b, if (categorical_one_hot) c(0L, 1L, 0L) else c(1L, 1L, 0L), "categorical encoding changed the second indicator")
    categorical_single_generated_page <- jsonlite::fromJSON(
      openwrangler_r_frame_contract$encode_page(openwrangler_r_frame_contract$capture_frame(categorical_single_generated)),
      simplifyVector = FALSE
    )
    assert_identical(
      lapply(categorical_single_preview$page$page$rows, `[[`, "values"),
      lapply(categorical_single_generated_page$page$rows, `[[`, "values"),
      "single-column data.table generated categorical code disagrees with Preview"
    )
    assert_identical(serialize(source_environment$categorical_single, NULL, version = 3L), categorical_single_before, "categorical Preview mutated its source")
    assert_identical(serialize(categorical_single_environment$categorical_single, NULL, version = 3L), categorical_single_before, "generated categorical code mutated its source")
    assert_identical(dispatch("closeSession", list(sessionId = categorical_table_session_id))$kind, "closed", "the single-column categorical data.table session did not close")
  }
}

categorical_family_values <- list(
  tibble::as_tibble(data.frame(category = c("b", "a"), value = 1:2), .name_repair = "minimal"),
  collapse::qDF(data.frame(category = c("b", "a"), value = 1:2)),
  collapse::qTBL(data.frame(category = c("b", "a"), value = 1:2))
)
categorical_family_classes <- lapply(categorical_family_values, class)
for (family_index in seq_along(categorical_family_values)) {
  variable_name <- paste0("categorical_family_", family_index)
  source_environment[[variable_name]] <- categorical_family_values[[family_index]]
  session <- categorical_family_session_ids[[family_index]]
  assert_identical(dispatch("openSession", list(sessionId = session, variableName = variable_name, page = page_window()))$kind, "page", "an R categorical family session did not open")
  family_step <- list(
    id = paste0("categorical-family-step-", family_index),
    kind = "oneHotEncode",
    params = list(columns = I(list(list(id = "r:c:0", name = "category"))), dropOriginal = FALSE)
  )
  family_preview <- dispatch("previewStep", list(sessionId = session, revision = 0L, step = family_step, page = page_window()))
  family_apply <- dispatch("applyDraft", list(sessionId = session, revision = 1L, page = page_window()))
  assign(variable_name, source_environment[[variable_name]], envir = .GlobalEnv)
  eval(parse(text = family_apply$code), envir = .GlobalEnv)
  family_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_identical(class(family_generated), categorical_family_classes[[family_index]], "generated R categorical code changed dataframe family")
  assert_identical(names(family_generated), c("category", "value", "category_a", "category_b"), "generated R categorical code changed a family schema")
  rm(list = c(variable_name, "open_wrangler_result"), envir = .GlobalEnv)
  assert_identical(dispatch("closeSession", list(sessionId = session))$kind, "closed", "an R categorical family session did not close")
}

source_environment$categorical_scalar_frame <- data.frame(
  flag = c(TRUE, FALSE, NA, TRUE, FALSE),
  whole = c(2L, 1L, NA_integer_, -3L, 2L),
  number = c(1.5, NaN, NA_real_, Inf, -Inf),
  text = c("β", "", NA_character_, "alpha", "β"),
  category = factor(c("used", "", NA, "used", "other"), levels = c("unused", "used", "", "other")),
  day = as.Date(c("2024-01-02", "2024-01-03", NA, "2024-01-02", "2024-01-03")),
  instant = structure(c(1.00000075, 1.00000125, NA, 1.00000075, NA),
    class = c("POSIXct", "POSIXt"), tzone = "UTC"),
  elapsed = as.difftime(c(1, NA, 2, 1, 2), units = "hours"),
  wide = bit64::as.integer64(c("9007199254740993", "-2", NA, "9007199254740993", "-2")),
  check.names = FALSE,
  row.names = paste0("categorical-scalar-", 1:5)
)
attr(source_environment$categorical_scalar_frame$instant, "tzone") <- structure(
  "UTC",
  names = "named-tzone",
  comment = "incidental timezone metadata",
  class = "AsIs"
)
attr(source_environment$categorical_scalar_frame$elapsed, "units") <- structure(
  "hours",
  names = "named-units",
  comment = "incidental units metadata",
  class = "AsIs"
)
categorical_scalar_before <- unserialize(serialize(source_environment$categorical_scalar_frame, NULL, version = 3L))
categorical_scalar_expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(
  source_environment$categorical_scalar_frame,
  seq_len(ncol(source_environment$categorical_scalar_frame)),
  names(source_environment$categorical_scalar_frame),
  prefix_separator = "_",
  drop_original = FALSE
)$value
assert_identical(
  names(categorical_scalar_expected)[startsWith(names(categorical_scalar_expected), "instant_")],
  c("instant_1970-01-01T00:00:01.000000", "instant_1970-01-01T00:00:01.000001"),
  "One Hot changed persistent datetime column names to rounded display labels"
)
assert_identical(
  dispatch("openSession", list(sessionId = categorical_scalar_session_id, variableName = "categorical_scalar_frame", page = page_window()))$kind,
  "page",
  "the scalar R one-hot session did not open"
)
categorical_scalar_step <- list(
  id = "categorical-scalar-step",
  kind = "oneHotEncode",
  params = list(
    columns = I(lapply(seq_len(ncol(source_environment$categorical_scalar_frame)), function(index) {
      list(id = paste0("r:c:", index - 1L), name = names(source_environment$categorical_scalar_frame)[[index]])
    })),
    prefixSeparator = "_",
    dropOriginal = FALSE
  )
)
categorical_scalar_preview <- dispatch(
  "previewStep",
  list(sessionId = categorical_scalar_session_id, revision = 0L, step = categorical_scalar_step, page = page_window())
)
assert_identical(categorical_scalar_preview$kind, "stepPreview", "scalar R one-hot encoding did not preview")
assert_identical(
  vapply(categorical_scalar_preview$page$schema, `[[`, character(1L), "name"),
  names(categorical_scalar_expected),
  "scalar R one-hot preview diverged from the frame contract"
)
categorical_scalar_apply <- dispatch(
  "applyDraft",
  list(sessionId = categorical_scalar_session_id, revision = 1L, page = page_window())
)
assert_identical(
  intersect(
    all.names(parse(text = categorical_scalar_apply$code)),
    paste0(".ow_integer64_", c("from_integer", "to_double", "missing_mask", "binary", "missing", "force_missing"))
  ),
  character(),
  "generated scalar R one-hot code included unused integer64 arithmetic helpers"
)
assign("categorical_scalar_frame", source_environment$categorical_scalar_frame, envir = .GlobalEnv)
eval(parse(text = categorical_scalar_apply$code), envir = .GlobalEnv)
categorical_scalar_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(categorical_scalar_generated, categorical_scalar_expected, "generated R one-hot code diverged across supported scalar kinds")
assert_identical(get("categorical_scalar_frame", envir = .GlobalEnv), categorical_scalar_before, "generated scalar R one-hot code mutated its source")
local({
  namespace <- asNamespace("bit64")
  original_plus <- get("C_plus_integer64", envir = namespace, inherits = FALSE)
  invalid_plus <- original_plus
  invalid_plus$numParameters <- invalid_plus$numParameters + 1L
  on.exit({
    unlockBinding("C_plus_integer64", namespace)
    assign("C_plus_integer64", original_plus, envir = namespace)
    lockBinding("C_plus_integer64", namespace)
  }, add = TRUE)
  # Scalar one-hot code only binds the integer64 routines it actually
  # uses (is_na and as_character), not unused addition primitives.
  assert_identical(
    grepl("C_plus_integer64", categorical_scalar_apply$code, fixed = TRUE),
    FALSE,
    "generated scalar R one-hot code bound unused addition primitive"
  )
})
categorical_formula_preview <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_scalar_session_id,
    revision = 2L,
    step = list(
      id = "categorical-right-integer64-formula",
      kind = "formula",
      params = list(
        leftColumn = list(id = "r:c:1", name = "whole"),
        rightColumn = list(id = "r:c:8", name = "wide"),
        operator = "add",
        newColumn = "mixed wide sum"
      )
    ),
    page = page_window()
  )
)
assert_identical(categorical_formula_preview$kind, "stepPreview", "R categorical then right-integer64 Formula did not preview")
categorical_formula_apply <- dispatch(
  "applyDraft",
  list(sessionId = categorical_scalar_session_id, revision = 3L, page = page_window())
)
assert_identical(categorical_formula_apply$kind, "planUpdated", "R categorical then right-integer64 Formula did not apply")
eval(parse(text = categorical_formula_apply$code), envir = .GlobalEnv)
categorical_formula_expected <- categorical_scalar_expected
categorical_formula_expected[["mixed wide sum"]] <- bit64::as.integer64(c("9007199254740995", "-1", NA, "9007199254740990", "0"))
categorical_formula_expected_page <- jsonlite::fromJSON(
  openwrangler_r_frame_contract$encode_page(openwrangler_r_frame_contract$capture_frame(categorical_formula_expected)),
  simplifyVector = FALSE
)
assert_identical(
  lapply(categorical_formula_apply$page$page$rows, `[[`, "values"),
  lapply(categorical_formula_expected_page$page$rows, `[[`, "values"),
  "live R categorical then right-integer64 Formula changed exact values"
)
assert_identical(
  get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE),
  categorical_formula_expected,
  "generated R categorical then right-integer64 Formula changed exact values or frame metadata"
)
assert_identical(get("categorical_scalar_frame", envir = .GlobalEnv), categorical_scalar_before, "generated mixed R categorical Formula mutated its source")
assert_generated_categorical_type_drift <- function(changed, label) {
  changed_bytes <- serialize(changed, NULL, version = 3L)
  assign("categorical_scalar_frame", changed, envir = .GlobalEnv)
  if (exists("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)) {
    rm("open_wrangler_result", envir = .GlobalEnv)
  }
  generated_error <- tryCatch(
    {
      eval(parse(text = categorical_scalar_apply$code), envir = .GlobalEnv)
      NULL
    },
    error = identity
  )
  assert_identical(
    inherits(generated_error, "error") &&
      grepl("type or semantics is stale", conditionMessage(generated_error), fixed = TRUE),
    TRUE,
    sprintf("generated R categorical code accepted %s", label)
  )
  assert_identical(
    serialize(get("categorical_scalar_frame", envir = .GlobalEnv), NULL, version = 3L),
    changed_bytes,
    sprintf("failed generated R categorical %s validation mutated its source", label)
  )
}
categorical_date_to_double <- source_environment$categorical_scalar_frame
categorical_date_to_double$day <- as.double(categorical_date_to_double$day)
assert_generated_categorical_type_drift(categorical_date_to_double, "Date-to-double type drift")
categorical_character_to_factor <- source_environment$categorical_scalar_frame
categorical_character_to_factor$text <- factor(categorical_character_to_factor$text)
assert_generated_categorical_type_drift(categorical_character_to_factor, "character-to-factor type drift")
categorical_factor_to_ordered <- source_environment$categorical_scalar_frame
categorical_factor_to_ordered$category <- ordered(
  categorical_factor_to_ordered$category,
  levels = levels(categorical_factor_to_ordered$category)
)
assert_generated_categorical_type_drift(categorical_factor_to_ordered, "factor-class drift")
categorical_datetime_to_double <- source_environment$categorical_scalar_frame
categorical_datetime_to_double$instant <- as.double(categorical_datetime_to_double$instant)
assert_generated_categorical_type_drift(categorical_datetime_to_double, "POSIXct-to-double type drift")
categorical_timezone_drift <- source_environment$categorical_scalar_frame
attr(categorical_timezone_drift$instant, "tzone") <- "Europe/Berlin"
assert_generated_categorical_type_drift(categorical_timezone_drift, "POSIXct timezone drift")
categorical_units_drift <- source_environment$categorical_scalar_frame
attr(categorical_units_drift$elapsed, "units") <- "mins"
assert_generated_categorical_type_drift(categorical_units_drift, "difftime units drift")
categorical_invalid_date_frame <- source_environment$categorical_scalar_frame
categorical_invalid_date_frame$day <- structure(c(1e15, rep.int(NA_real_, 4L)), class = "Date")
assign("categorical_scalar_frame", categorical_invalid_date_frame, envir = .GlobalEnv)
if (exists("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)) {
  rm("open_wrangler_result", envir = .GlobalEnv)
}
categorical_invalid_date_error <- tryCatch(
  {
    eval(parse(text = categorical_scalar_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_invalid_date_error, "error") && grepl("supported ISO range", conditionMessage(categorical_invalid_date_error), fixed = TRUE),
  TRUE,
  "generated R one-hot code accepted an out-of-range Date display"
)
categorical_invalid_datetime_frame <- source_environment$categorical_scalar_frame
categorical_invalid_datetime_frame$instant <- structure(
  c(1e20, rep.int(NA_real_, 4L)),
  class = c("POSIXct", "POSIXt"),
  tzone = "UTC"
)
assign("categorical_scalar_frame", categorical_invalid_datetime_frame, envir = .GlobalEnv)
categorical_invalid_datetime_error <- tryCatch(
  {
    eval(parse(text = categorical_scalar_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_invalid_datetime_error, "error") && grepl("supported range", conditionMessage(categorical_invalid_datetime_error), fixed = TRUE),
  TRUE,
  "generated R one-hot code accepted an out-of-range POSIXct display"
)
local({
  source <- categorical_scalar_before
  source$instant <- structure(c(1.0000001, 1.0000002, NA, 1.0000001, NA),
    class = c("POSIXct", "POSIXt"), tzone = "UTC")
  before <- serialize(source, NULL, version = 3L)
  live_error <- tryCatch(openwrangler_r_frame_contract$one_hot_encode_columns_at(
    source, 7L, "instant", drop_original = FALSE), error = identity)
  replay <- new.env(parent = baseenv())
  replay$categorical_scalar_frame <- source
  generated_error <- tryCatch(eval(parse(text = categorical_scalar_apply$code), replay), error = identity)
  assert_identical(inherits(live_error, "openwrangler_r_frame_error") && identical(live_error$code, "column-name-collision") &&
    inherits(generated_error, "error") && grepl("would create duplicate column names", conditionMessage(generated_error), fixed = TRUE), TRUE,
    "One Hot stopped refusing datetime categories with colliding native labels")
  assert_identical(exists("open_wrangler_result", replay, inherits = FALSE), FALSE,
    "One Hot published after a saved plan encountered colliding datetime labels")
  assert_identical(serialize(replay$categorical_scalar_frame, NULL, version = 3L), before,
    "failed datetime One Hot replay mutated its source")
})
categorical_oversized_character_frame <- source_environment$categorical_scalar_frame
categorical_oversized_character_frame$text[[1L]] <- strrep("a", 8193L)
assign("categorical_scalar_frame", categorical_oversized_character_frame, envir = .GlobalEnv)
categorical_oversized_character_error <- tryCatch(
  {
    eval(parse(text = categorical_scalar_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = identity
)
assert_identical(
  inherits(categorical_oversized_character_error, "error"),
  TRUE,
  "generated R one-hot code accepted an oversized character category"
)
rm("categorical_scalar_frame", envir = .GlobalEnv)
assert_identical(dispatch("closeSession", list(sessionId = categorical_scalar_session_id))$kind, "closed", "the scalar R one-hot session did not close")

source_environment$categorical_error_frame <- data.frame(
  group = "a",
  group_a = 7L,
  check.names = FALSE
)
categorical_error_before <- source_environment$categorical_error_frame
assert_identical(
  dispatch("openSession", list(sessionId = categorical_error_session_id, variableName = "categorical_error_frame", page = page_window()))$kind,
  "page",
  "the categorical error-guard session did not open"
)
categorical_collision <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_error_session_id,
    revision = 0L,
    step = list(
      id = "categorical-collision",
      kind = "oneHotEncode",
      params = list(
        columns = I(list(list(id = "r:c:0", name = "group"))),
        dropOriginal = FALSE
      )
    ),
    page = page_window()
  )
)
assert_identical(categorical_collision$kind, "error", "R one-hot encoding accepted a generated-name collision")
assert_identical(categorical_collision$code, "invalid_request", "R one-hot collision returned the wrong diagnostic")
categorical_stale <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_error_session_id,
    revision = 0L,
    step = list(
      id = "categorical-stale",
      kind = "multiLabelBinarize",
      params = list(column = list(id = "r:c:9", name = "group"), delimiter = "|")
    ),
    page = page_window()
  )
)
assert_identical(categorical_stale$kind, "error", "R multi-label binarization accepted a stale column identity")
assert_identical(categorical_stale$code, "stale_column", "R multi-label stale reference returned the wrong diagnostic")
assert_identical(source_environment$categorical_error_frame, categorical_error_before, "failed R categorical previews mutated their source")
assert_identical(dispatch("closeSession", list(sessionId = categorical_error_session_id))$kind, "closed", "the categorical error-guard session did not close")

source_environment$categorical_empty_frame <- data.frame(tags = character(), check.names = FALSE)
assert_identical(
  dispatch("openSession", list(sessionId = categorical_empty_session_id, variableName = "categorical_empty_frame", page = page_window()))$kind,
  "page",
  "the empty categorical guard session did not open"
)
categorical_empty <- dispatch(
  "previewStep",
  list(
    sessionId = categorical_empty_session_id,
    revision = 0L,
    step = list(
      id = "categorical-empty",
      kind = "multiLabelBinarize",
      params = list(
        column = list(id = "r:c:0", name = "tags"),
        delimiter = "|",
        dropOriginal = TRUE
      )
    ),
    page = page_window()
  )
)
assert_identical(categorical_empty$kind, "error", "R multi-label binarization accepted a dynamically empty output schema")
assert_identical(categorical_empty$code, "invalid_request", "the dynamically empty categorical diagnostic changed")
assert_identical(dispatch("closeSession", list(sessionId = categorical_empty_session_id))$kind, "closed", "the empty categorical guard session did not close")

categorical_retained_empty_cases <- list(
  list(
    label = "one-hot positive rows retained originals",
    sessionId = "d1d1d1d1-d1d1-41d1-81d1-d1d1d1d1d1d1",
    kind = "oneHotEncode",
    dropOriginal = FALSE,
    source = data.frame(input = c(NA_character_, ""), keep = 1:2, check.names = FALSE)
  ),
  list(
    label = "one-hot positive rows dropped original",
    sessionId = "d2d2d2d2-d2d2-42d2-82d2-d2d2d2d2d2d2",
    kind = "oneHotEncode",
    dropOriginal = TRUE,
    source = data.frame(input = c(NA_character_, ""), keep = 1:2, check.names = FALSE)
  ),
  list(
    label = "one-hot zero rows retained originals",
    sessionId = "d3d3d3d3-d3d3-43d3-83d3-d3d3d3d3d3d3",
    kind = "oneHotEncode",
    dropOriginal = FALSE,
    source = data.frame(input = character(), keep = integer(), check.names = FALSE)
  ),
  list(
    label = "one-hot zero rows dropped original",
    sessionId = "d4d4d4d4-d4d4-44d4-84d4-d4d4d4d4d4d4",
    kind = "oneHotEncode",
    dropOriginal = TRUE,
    source = data.frame(input = character(), keep = integer(), check.names = FALSE)
  ),
  list(
    label = "multi-label positive rows retained originals",
    sessionId = "d5d5d5d5-d5d5-45d5-85d5-d5d5d5d5d5d5",
    kind = "multiLabelBinarize",
    dropOriginal = FALSE,
    source = data.frame(input = c(NA_character_, ""), keep = 1:2, check.names = FALSE)
  ),
  list(
    label = "multi-label positive rows dropped original",
    sessionId = "d6d6d6d6-d6d6-46d6-86d6-d6d6d6d6d6d6",
    kind = "multiLabelBinarize",
    dropOriginal = TRUE,
    source = data.frame(input = c(NA_character_, ""), keep = 1:2, check.names = FALSE)
  ),
  list(
    label = "multi-label zero rows retained originals",
    sessionId = "d7d7d7d7-d7d7-47d7-87d7-d7d7d7d7d7d7",
    kind = "multiLabelBinarize",
    dropOriginal = FALSE,
    source = data.frame(input = character(), keep = integer(), check.names = FALSE)
  ),
  list(
    label = "multi-label zero rows dropped original",
    sessionId = "d8d8d8d8-d8d8-48d8-88d8-d8d8d8d8d8d8",
    kind = "multiLabelBinarize",
    dropOriginal = TRUE,
    source = data.frame(input = character(), keep = integer(), check.names = FALSE)
  )
)
categorical_empty_step <- function(kind, id, drop_original) {
  if (identical(kind, "oneHotEncode")) {
    list(
      id = id,
      kind = kind,
      params = list(
        columns = I(list(list(id = "r:c:0", name = "input"))),
        dropOriginal = drop_original
      )
    )
  } else {
    list(
      id = id,
      kind = kind,
      params = list(
        column = list(id = "r:c:0", name = "input"),
        delimiter = "|",
        prefix = "tag_",
        dropOriginal = drop_original
      )
    )
  }
}
for (duration_values in list(numeric(), c(NA_real_, NA_real_))) {
  for (drop_original in c(FALSE, TRUE)) {
    index <- length(categorical_retained_empty_cases) + 1L
    categorical_retained_empty_cases[[index]] <- list(
      label = sprintf("one-hot duration rows=%d dropOriginal=%s", length(duration_values), drop_original),
      sessionId = sprintf("f1f1f1f1-f1f1-41f1-81f1-%012d", index),
      kind = "oneHotEncode",
      dropOriginal = drop_original,
      source = data.frame(input = as.difftime(duration_values, units = "hours"), keep = seq_along(duration_values))
    )
  }
}
for (case_index in seq_along(categorical_retained_empty_cases)) {
  case <- categorical_retained_empty_cases[[case_index]]
  variable_name <- sprintf("categorical_retained_empty_%d", case_index)
  source_environment[[variable_name]] <- case$source
  source_bytes <- serialize(case$source, NULL, version = 3L)
  opened <- dispatch(
    "openSession",
    list(sessionId = case$sessionId, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("the %s session did not open", case$label))
  previewed <- dispatch(
    "previewStep",
    list(
      sessionId = case$sessionId,
      revision = 0L,
      step = categorical_empty_step(case$kind, sprintf("categorical-empty-live-%d", case_index), case$dropOriginal),
      page = page_window()
    )
  )
  assert_identical(previewed$kind, "error", sprintf("%s accepted zero generated columns", case$label))
  assert_identical(previewed$code, "invalid_request", sprintf("%s returned the wrong error", case$label))
  recovered <- dispatch("getPage", list(sessionId = case$sessionId, page = page_window()))
  assert_identical(recovered$kind, "page", sprintf("%s could not read the confirmed page", case$label))
  assert_identical(recovered$page, opened$page, sprintf("%s changed the confirmed page", case$label))
  assert_identical(
    serialize(source_environment[[variable_name]], NULL, version = 3L),
    source_bytes,
    sprintf("%s mutated its source", case$label)
  )
  assert_identical(
    dispatch("closeSession", list(sessionId = case$sessionId))$kind,
    "closed",
    sprintf("the %s session did not close", case$label)
  )
  rm(list = variable_name, envir = source_environment)
}

categorical_generated_empty_cases <- list(
  list(kind = "oneHotEncode", dropOriginal = FALSE, sessionId = "e1e1e1e1-e1e1-41e1-81e1-e1e1e1e1e1e1"),
  list(kind = "oneHotEncode", dropOriginal = TRUE, sessionId = "e2e2e2e2-e2e2-42e2-82e2-e2e2e2e2e2e2"),
  list(kind = "multiLabelBinarize", dropOriginal = FALSE, sessionId = "e3e3e3e3-e3e3-43e3-83e3-e3e3e3e3e3e3"),
  list(kind = "multiLabelBinarize", dropOriginal = TRUE, sessionId = "e4e4e4e4-e4e4-44e4-84e4-e4e4e4e4e4e4")
)
for (drop_original in c(FALSE, TRUE)) {
  index <- length(categorical_generated_empty_cases) + 1L
  categorical_generated_empty_cases[[index]] <- list(
    kind = "oneHotEncode",
    dropOriginal = drop_original,
    sessionId = sprintf("f2f2f2f2-f2f2-42f2-82f2-%012d", index),
    source = data.frame(input = as.difftime(c(1.5, NA_real_), units = "hours"), keep = 1:2),
    changed = list(
      data.frame(input = as.difftime(c(NA_real_, NA_real_), units = "hours"), keep = 1:2),
      data.frame(input = as.difftime(numeric(), units = "hours"), keep = integer())
    )
  )
}
for (case_index in seq_along(categorical_generated_empty_cases)) {
  case <- categorical_generated_empty_cases[[case_index]]
  variable_name <- sprintf("categorical_generated_empty_%d", case_index)
  original <- data.frame(input = c("a", "b"), keep = 1:2, check.names = FALSE)
  if (!is.null(case$source)) original <- case$source
  source_environment[[variable_name]] <- original
  opened <- dispatch(
    "openSession",
    list(sessionId = case$sessionId, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", "a generated-empty categorical source did not open")
  previewed <- dispatch(
    "previewStep",
    list(
      sessionId = case$sessionId,
      revision = 0L,
      step = categorical_empty_step(case$kind, sprintf("categorical-empty-generated-%d", case_index), case$dropOriginal),
      page = page_window()
    )
  )
  assert_identical(previewed$kind, "stepPreview", "a generated-empty categorical source did not preview")
  applied <- dispatch(
    "applyDraft",
    list(sessionId = case$sessionId, revision = previewed$revision, page = page_window())
  )
  assert_identical(applied$kind, "planUpdated", "a generated-empty categorical source did not compile")
  changed_sources <- list(
    data.frame(input = c(NA_character_, ""), keep = 1:2, check.names = FALSE),
    data.frame(input = character(), keep = integer(), check.names = FALSE)
  )
  if (!is.null(case$changed)) changed_sources <- case$changed
  for (changed in changed_sources) {
    changed_bytes <- serialize(changed, NULL, version = 3L)
    evaluation_environment <- new.env(parent = baseenv())
    evaluation_environment$open_wrangler_result <- "prior result"
    assign(variable_name, changed, envir = evaluation_environment)
    generated_error <- tryCatch(
      {
        eval(parse(text = applied$code), envir = evaluation_environment)
        NULL
      },
      error = identity
    )
    assert_identical(
      inherits(generated_error, "error") &&
        grepl("generate at least one column", conditionMessage(generated_error), fixed = TRUE),
      TRUE,
      "generated categorical code accepted zero generated columns"
    )
    assert_identical(
      serialize(get(variable_name, envir = evaluation_environment, inherits = FALSE), NULL, version = 3L),
      changed_bytes,
      "failed generated categorical code mutated its source"
    )
    assert_identical(evaluation_environment$open_wrangler_result, "prior result", "failed categorical code replaced prior output")
  }
  assert_identical(
    dispatch("closeSession", list(sessionId = case$sessionId))$kind,
    "closed",
    "a generated-empty categorical session did not close"
  )
  rm(list = variable_name, envir = source_environment)
}

duration_mixed_id <- "f3f3f3f3-f3f3-43f3-83f3-f3f3f3f3f3f3"
source_environment$duration_mixed <- data.frame(
  duration = as.difftime(c(NA_real_, NA_real_), units = "hours"), tags = c("a", NA_character_)
)
duration_mixed_bytes <- serialize(source_environment$duration_mixed, NULL, version = 3L)
duration_mixed_open <- dispatch("openSession", list(sessionId = duration_mixed_id, variableName = "duration_mixed", page = page_window()))
duration_mixed_preview <- dispatch("previewStep", list(
  sessionId = duration_mixed_id,
  revision = 0L,
  step = list(id = "duration-mixed", kind = "oneHotEncode", params = list(
    columns = I(list(list(id = "r:c:0", name = "duration"), list(id = "r:c:1", name = "tags"))),
    dropOriginal = FALSE
  )),
  page = page_window()
))
assert_identical(duration_mixed_preview$kind, "stepPreview", "an empty duration domain prevented a valid category")
assert_identical(vapply(duration_mixed_preview$page$schema, `[[`, character(1L), "name"), c("duration", "tags", "tags_a"), "duration encoding added a phantom category")
assert_identical(duration_mixed_preview$page$page$columnIds, list("r:c:0", "r:c:1", "c:step:duration-mixed:0"), "duration encoding changed column identities")
assert_identical(vapply(duration_mixed_preview$page$page$rows, function(row) row$values[[3L]]$raw, character(1L)), c("1", "0"), "duration encoding changed visible indicator values")
duration_mixed_apply <- dispatch("applyDraft", list(sessionId = duration_mixed_id, revision = 1L, page = page_window()))
assert_identical(duration_mixed_apply$page, duration_mixed_preview$page, "applying mixed duration encoding changed its page")
duration_mixed_scope <- new.env(parent = baseenv())
duration_mixed_scope$duration_mixed <- source_environment$duration_mixed
eval(parse(text = duration_mixed_apply$code), envir = duration_mixed_scope)
duration_mixed_expected <- source_environment$duration_mixed
duration_mixed_expected$tags_a <- c(1L, 0L)
assert_identical(duration_mixed_scope$open_wrangler_result, duration_mixed_expected, "generated mixed duration output changed native values or types")
assert_identical(serialize(duration_mixed_scope$duration_mixed, NULL, version = 3L), duration_mixed_bytes, "generated duration encoding mutated its source")
duration_mixed_undo <- dispatch("undoStep", list(sessionId = duration_mixed_id, revision = 2L, page = page_window()))
assert_identical(duration_mixed_undo$page, duration_mixed_open$page, "duration encoding Undo changed its original page")
assert_identical(duration_mixed_undo$code, "", "duration encoding Undo retained a plan")
assert_identical(serialize(source_environment$duration_mixed, NULL, version = 3L), duration_mixed_bytes, "public duration encoding mutated its source")
assert_identical(dispatch("closeSession", list(sessionId = duration_mixed_id))$kind, "closed", "mixed duration session did not close")
rm("duration_mixed", envir = source_environment)

categorical_locale_before <- Sys.getlocale("LC_CTYPE")
(function() {
  on.exit(Sys.setlocale("LC_CTYPE", categorical_locale_before), add = TRUE)
  assert_identical(Sys.setlocale("LC_CTYPE", "C"), "C", "the categorical locale control could not select C")
  utf8 <- intToUtf8(233L)
  Encoding(utf8) <- "UTF-8"
  latin1 <- rawToChar(as.raw(233L))
  Encoding(latin1) <- "latin1"
  unmarked <- rawToChar(as.raw(c(195L, 169L)))
  Encoding(unmarked) <- "unknown"
  inputs <- new.env(parent = emptyenv())
  local_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, inputs)
  on.exit(local_agent$dispose(), add = TRUE)
  id <- "f4f4f4f4-f4f4-44f4-84f4-f4f4f4f4f4f4"
  signed_zeros <- 1 / c(Inf, -Inf)
  for (negative_first in c(FALSE, TRUE)) {
    inputs$encoded_categories <- data.frame(
      text = c(if (negative_first) unmarked else utf8, latin1, if (negative_first) utf8 else unmarked, "plain", NA_character_),
      duration = as.difftime(c(if (negative_first) rev(signed_zeros) else signed_zeros, 1.5, NA_real_, 1.5), units = "hours"),
      tags = c("a|b", "b|b", NA_character_, "", "a")
    )
    if (negative_first) inputs$encoded_categories$tags <- factor(inputs$encoded_categories$tags, levels = c("unused", "a|b", "b|b", "", "a"))
    original <- inputs$encoded_categories
    source_bytes <- serialize(original, NULL, version = 3L)
    expected <- openwrangler_r_frame_contract$one_hot_encode_columns_at(original, c(1L, 2L), c("text", "duration"), "_", FALSE)$value
    zero_name <- "duration_0:00:00"
    assert_identical(expected[[zero_name]], c(1L, 1L, 0L, 0L, 0L), "One-hot changed the signed-zero duration indicator")
    assert_identical(expected[[paste0("text_", utf8)]], c(1L, 1L, 1L, 0L, 0L), "One-hot split equivalent encoded categories")
    opened <- dispatch_with(local_agent, "openSession", list(sessionId = id, variableName = "encoded_categories", page = page_window()))
    assert_identical(opened$kind, "page", "encoded categorical input did not open")
    hot <- list(id = "encoded-hot", kind = "oneHotEncode", params = list(
      columns = I(list(list(id = "r:c:0", name = "text"), list(id = "r:c:1", name = "duration"))), dropOriginal = FALSE
    ))
    preview <- dispatch_with(local_agent, "previewStep", list(sessionId = id, revision = 0L, step = hot, page = page_window()))
    assert_identical(preview$kind, "stepPreview", "encoded categorical input did not preview")
    assert_identical(vapply(preview$page$schema, `[[`, character(1L), "name"), names(expected), "encoded categorical preview changed output names")
    applied <- dispatch_with(local_agent, "applyDraft", list(sessionId = id, revision = preview$revision, page = page_window()))
    scope <- new.env(parent = baseenv())
    scope$encoded_categories <- original
    eval(parse(text = applied$code), envir = scope)
    assert_identical(scope$open_wrangler_result, expected, "generated One-hot changed encoding, signed zero, native types or values")
    multilabel <- list(id = "encoded-labels", kind = "multiLabelBinarize", params = list(
      column = list(id = "r:c:2", name = "tags"), delimiter = "|", prefix = "tag_", dropOriginal = FALSE
    ))
    preview <- dispatch_with(local_agent, "previewStep", list(sessionId = id, revision = applied$revision, step = multilabel, page = page_window()))
    assert_identical(preview$kind, "stepPreview", "Multi-label after encoded One-hot did not preview")
    expected <- openwrangler_r_frame_contract$multi_label_binarize_column_at(expected, 3L, "tags", "|", "tag_", FALSE)$value
    assert_identical(vapply(preview$page$schema, `[[`, character(1L), "name"), names(expected), "mixed categorical output names changed")
    eval(parse(text = preview$code), envir = scope)
    assert_identical(scope$open_wrangler_result, expected, "complete One-hot and Multi-label code diverged from native output")
    assert_identical(serialize(scope$encoded_categories, NULL, version = 3L), source_bytes, "mixed generated categorical code changed source storage")
    assert_identical(serialize(inputs$encoded_categories, NULL, version = 3L), source_bytes, "mixed public categorical code changed its source")
    assert_identical(dispatch_with(local_agent, "closeSession", list(sessionId = id))$kind, "closed", "encoded categorical session did not close")
  }
})()
assert_identical(Sys.getlocale("LC_CTYPE"), categorical_locale_before, "categorical controls did not restore locale")

cleanup_preview <- dispatch(
  "previewStep",
  list(
    sessionId = rename_session_id,
    revision = 7L,
    step = rename_step("duplicate", "cleanup draft"),
    page = page_window()
  )
)
assert_identical(cleanup_preview$revision, 8L, "the cleanup draft did not preview")
rename_closed <- dispatch("closeSession", list(sessionId = rename_session_id))
assert_identical(rename_closed$kind, "closed", "a session with an R draft did not close")
closed_rename_page <- dispatch("getPage", list(sessionId = rename_session_id, page = page_window()))
assert_identical(closed_rename_page$code, "unknown_session", "R draft cleanup retained a closed session")

source_environment$drop_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  `non syntactic` = as.Date(c("2026-03-01", "2026-03-02")),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
drop_source_before <- unserialize(serialize(source_environment$drop_frame, NULL, version = 3L))
drop_step <- function(id = "drop-step", column_id = "r:c:1", column_name = "duplicate") {
  list(
    id = id,
    kind = "dropColumns",
    params = list(columns = I(list(list(id = column_id, name = column_name))))
  )
}
drop_open <- dispatch(
  "openSession",
  list(sessionId = drop_session_id, variableName = "drop_frame", page = page_window())
)
assert_identical(drop_open$kind, "page", "the R drop session did not open")
drop_nullability <- vapply(drop_open$page$schema, `[[`, logical(1L), "nullable")
drop_preview <- dispatch(
  "previewStep",
  list(
    sessionId = drop_session_id,
    revision = 0L,
    step = drop_step(),
    page = page_window(column_offset = 3L, column_limit = 1L)
  )
)
assert_identical(drop_preview$kind, "stepPreview", "the R drop did not preview")
assert_identical(drop_preview$page$shape$columns, 2L, "the R drop preview kept the old width")
assert_identical(
  vapply(drop_preview$page$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:2"),
  "the R drop preview renumbered retained identities"
)
assert_identical(
  vapply(drop_preview$page$schema, `[[`, integer(1L), "position"),
  0:1,
  "the R drop preview did not reindex output positions"
)
assert_identical(
  vapply(drop_preview$page$schema, `[[`, logical(1L), "nullable"),
  drop_nullability[c(1L, 3L)],
  "the R drop preview changed retained nullability"
)
assert_identical(drop_preview$page$page$columnOffset, 2L, "the R drop did not resolve an obsolete viewport")
assert_identical(drop_preview$page$page$columnIds, list(), "an obsolete viewport returned unrelated R columns")
assert_identical(drop_preview$diff$removedColumns, list("duplicate"), "the R drop diff lost the removed column")
assert_identical(drop_preview$diff$addedColumns, list(), "the R drop diff reported added columns")
assert_identical(drop_preview$diff$changedCells, 0L, "the R drop diff reported changed cells")
drop_discard <- dispatch(
  "discardDraft",
  list(sessionId = drop_session_id, revision = 1L, page = page_window())
)
assert_identical(drop_discard$action, "discard", "the R drop draft did not discard")
assert_identical(drop_discard$page$shape$columns, 3L, "discarding the R drop kept its narrow schema")

drop_preview <- dispatch(
  "previewStep",
  list(sessionId = drop_session_id, revision = 2L, step = drop_step(), page = page_window())
)
drop_apply <- dispatch(
  "applyDraft",
  list(sessionId = drop_session_id, revision = 3L, page = page_window())
)
assert_identical(drop_apply$action, "apply", "the R drop draft did not apply")
assert_identical(
  vapply(drop_apply$page$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:2"),
  "applying the R drop changed retained identities"
)
drop_inspection <- inspect_step(
  drop_session_id,
  4L,
  "drop-step",
  page_window()
)
assert_identical(drop_inspection$kind, "stepInspection", "the applied R drop could not be inspected")
assert_schema_less_inspection(drop_inspection, "R drop inspection")
assert_identical(drop_inspection$outputPage$shape$columns, 2L, "R drop inspection returned the wrong output width")

assign("drop_frame", source_environment$drop_frame, envir = .GlobalEnv)
eval(parse(text = drop_apply$code), envir = .GlobalEnv)
drop_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(names(drop_generated), c("duplicate", "non syntactic"), "generated R code dropped the wrong column")
assert_identical(
  get("drop_frame", envir = .GlobalEnv, inherits = FALSE),
  drop_source_before,
  "generated R drop code mutated its source dataframe"
)
rm("drop_frame", "open_wrangler_result", envir = .GlobalEnv)

drop_edit_preview <- dispatch(
  "previewStep",
  list(
    sessionId = drop_session_id,
    revision = 4L,
    step = drop_step(column_id = "r:c:2", column_name = "non syntactic"),
    replaceStepId = "drop-step",
    page = page_window()
  )
)
assert_identical(
  vapply(drop_edit_preview$page$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:1"),
  "editing the R drop did not replay its original input"
)
drop_edit_apply <- dispatch(
  "applyDraft",
  list(sessionId = drop_session_id, revision = 5L, page = page_window())
)
assert_identical(drop_edit_apply$page$shape$columns, 2L, "the edited R drop did not apply")
drop_undo <- dispatch(
  "undoStep",
  list(sessionId = drop_session_id, revision = 6L, page = page_window())
)
assert_identical(drop_undo$action, "undo", "the R drop did not undo")
assert_identical(drop_undo$page$shape$columns, 3L, "undoing the R drop did not restore the original schema")
assert_identical(source_environment$drop_frame, drop_source_before, "the R drop lifecycle mutated its source")

named_drop_columns <- dispatch(
  "previewStep",
  list(
    sessionId = drop_session_id,
    revision = 7L,
    step = list(
      id = "named-drop-columns",
      kind = "dropColumns",
      params = list(columns = list(named = list(id = "r:c:0", name = "duplicate")))
    ),
    page = page_window()
  )
)
assert_identical(named_drop_columns$kind, "error", "an object-shaped R drop column list was accepted")
assert_identical(named_drop_columns$code, "invalid_request", "the object-shaped R drop diagnostic changed")
drop_retry <- dispatch(
  "previewStep",
  list(sessionId = drop_session_id, revision = 7L, step = drop_step("drop-retry"), page = page_window())
)
assert_identical(drop_retry$kind, "stepPreview", "a malformed R drop request changed the session revision")
drop_retry_discard <- dispatch(
  "discardDraft",
  list(sessionId = drop_session_id, revision = 8L, page = page_window())
)
assert_identical(drop_retry_discard$action, "discard", "the R drop retry could not be discarded")
drop_closed <- dispatch("closeSession", list(sessionId = drop_session_id))
assert_identical(drop_closed$kind, "closed", "the R drop session did not close")

source_environment$select_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  `non syntactic` = as.Date(c("2026-04-01", "2026-04-02")),
  remove = c("a", "b"),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
select_source_before <- unserialize(serialize(source_environment$select_frame, NULL, version = 3L))
select_step <- function(
  id = "select-step",
  columns = list(
    list(id = "r:c:2", name = "non syntactic"),
    list(id = "r:c:0", name = "duplicate")
  )
) {
  list(id = id, kind = "selectColumns", params = list(columns = I(columns)))
}
select_open <- dispatch(
  "openSession",
  list(sessionId = select_session_id, variableName = "select_frame", page = page_window())
)
assert_identical(select_open$kind, "page", "the R Select Columns session did not open")
select_nullability <- vapply(select_open$page$schema, `[[`, logical(1L), "nullable")
select_preview <- dispatch(
  "previewStep",
  list(
    sessionId = select_session_id,
    revision = 0L,
    step = select_step(),
    page = page_window(column_offset = 2L, column_limit = 1L)
  )
)
assert_identical(select_preview$kind, "stepPreview", "the R Select Columns step did not preview")
assert_identical(
  vapply(select_preview$page$schema, `[[`, character(1L), "id"),
  c("r:c:2", "r:c:0"),
  "the R selection did not retain user order and stable identities"
)
assert_identical(
  vapply(select_preview$page$schema, `[[`, integer(1L), "position"),
  0:1,
  "the R selection did not reindex public positions"
)
assert_identical(
  vapply(select_preview$page$schema, `[[`, logical(1L), "nullable"),
  select_nullability[c(3L, 1L)],
  "the R selection changed retained nullability"
)
assert_identical(select_preview$page$page$columnOffset, 2L, "the R selection did not resolve an obsolete viewport")
assert_identical(select_preview$page$page$columnIds, list(), "an obsolete selection viewport returned columns")
assert_identical(
  select_preview$diff$removedColumns,
  list("duplicate", "remove"),
  "the R selection diff did not report omitted columns in input order"
)
assert_identical(select_preview$diff$addedColumns, list(), "the R selection diff reported added columns")
assert_identical(select_preview$diff$changedCells, 0L, "the R selection diff reported changed cells")
select_discard <- dispatch(
  "discardDraft",
  list(sessionId = select_session_id, revision = 1L, page = page_window())
)
assert_identical(select_discard$action, "discard", "the R selection draft did not discard")
assert_identical(select_discard$page$shape$columns, 4L, "discarding the R selection kept its projection")

select_preview <- dispatch(
  "previewStep",
  list(sessionId = select_session_id, revision = 2L, step = select_step(), page = page_window())
)
select_apply <- dispatch(
  "applyDraft",
  list(sessionId = select_session_id, revision = 3L, page = page_window())
)
assert_identical(select_apply$action, "apply", "the R selection draft did not apply")
assert_identical(
  vapply(select_apply$page$schema, `[[`, character(1L), "id"),
  c("r:c:2", "r:c:0"),
  "applying the R selection changed stable identities"
)
select_inspection <- inspect_step(
  select_session_id,
  4L,
  "select-step",
  page_window()
)
assert_identical(select_inspection$kind, "stepInspection", "the applied R selection could not be inspected")
assert_schema_less_inspection(select_inspection, "R selection inspection")
assert_identical(select_inspection$outputPage$shape$columns, 2L, "R selection inspection returned the wrong width")

select_rename_step <- list(
  id = "select-rename-step",
  kind = "renameColumn",
  params = list(column = list(id = "r:c:0", name = "duplicate"), newName = "retained duplicate")
)
select_rename_preview <- dispatch(
  "previewStep",
  list(
    sessionId = select_session_id,
    revision = 4L,
    step = select_rename_step,
    page = page_window()
  )
)
assert_identical(select_rename_preview$kind, "stepPreview", "a rename could not follow the R selection")
select_rename_apply <- dispatch(
  "applyDraft",
  list(sessionId = select_session_id, revision = 5L, page = page_window())
)
assert_identical(
  vapply(select_rename_apply$page$schema, `[[`, character(1L), "name"),
  c("non syntactic", "retained duplicate"),
  "the mixed R selection/rename plan replayed the wrong schema"
)
select_after_mixed_inspection <- inspect_step(
  select_session_id,
  6L,
  "select-step",
  page_window()
)
assert_identical(
  select_after_mixed_inspection$outputPage$page$columnIds,
  list("r:c:2", "r:c:0"),
  "mixed replay changed the R selection inspection"
)
assign("select_frame", source_environment$select_frame, envir = .GlobalEnv)
eval(parse(text = select_rename_apply$code), envir = .GlobalEnv)
select_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  names(select_generated),
  c("non syntactic", "retained duplicate"),
  "generated R selection/rename code returned the wrong columns"
)
assert_identical(
  get("select_frame", envir = .GlobalEnv, inherits = FALSE),
  select_source_before,
  "generated R selection code mutated its source dataframe"
)
rm("select_frame", "open_wrangler_result", envir = .GlobalEnv)

select_rename_undo <- dispatch(
  "undoStep",
  list(sessionId = select_session_id, revision = 6L, page = page_window())
)
assert_identical(select_rename_undo$action, "undo", "the mixed R rename did not undo")
select_edit_preview <- dispatch(
  "previewStep",
  list(
    sessionId = select_session_id,
    revision = 7L,
    step = select_step(
      columns = list(
        list(id = "r:c:1", name = "duplicate"),
        list(id = "r:c:3", name = "remove")
      )
    ),
    replaceStepId = "select-step",
    page = page_window()
  )
)
assert_identical(
  vapply(select_edit_preview$page$schema, `[[`, character(1L), "id"),
  c("r:c:1", "r:c:3"),
  "editing the R selection did not replay its original input"
)
select_edit_apply <- dispatch(
  "applyDraft",
  list(sessionId = select_session_id, revision = 8L, page = page_window())
)
assert_identical(select_edit_apply$page$shape$columns, 2L, "the edited R selection did not apply")
select_undo <- dispatch(
  "undoStep",
  list(sessionId = select_session_id, revision = 9L, page = page_window())
)
assert_identical(select_undo$action, "undo", "the R selection did not undo")
assert_identical(select_undo$page$shape$columns, 4L, "undoing the R selection did not restore the source schema")

invalid_select_steps <- list(
  list(
    id = "named-select-columns",
    kind = "selectColumns",
    params = list(columns = list(named = list(id = "r:c:0", name = "duplicate")))
  ),
  select_step("empty-select-columns", list()),
  select_step(
    "repeated-select-columns",
    list(list(id = "r:c:0", name = "duplicate"), list(id = "r:c:0", name = "duplicate"))
  )
)
for (invalid_step in invalid_select_steps) {
  invalid_select <- dispatch(
    "previewStep",
    list(
      sessionId = select_session_id,
      revision = 10L,
      step = invalid_step,
      page = page_window()
    )
  )
  assert_identical(invalid_select$kind, "error", "a malformed R selection was accepted")
  assert_identical(invalid_select$code, "invalid_request", "the malformed R selection diagnostic changed")
}
for (stale_step in list(
  select_step("stale-select-columns", list(list(id = "r:c:99", name = "duplicate"))),
  select_step("misnamed-select-columns", list(list(id = "r:c:0", name = "wrong")))
)) {
  stale_select <- dispatch(
    "previewStep",
    list(
      sessionId = select_session_id,
      revision = 10L,
      step = stale_step,
      page = page_window()
    )
  )
  assert_identical(stale_select$kind, "error", "a stale R selection was accepted")
  assert_identical(stale_select$code, "stale_column", "the stale R selection diagnostic changed")
}
source_environment$private_select_frame <- data.frame(
  `__OPEN_WRANGLER_INTERNAL_ROW_ID_user` = 1L,
  public = 2L,
  check.names = FALSE
)
private_select_session_id <- "11111111-1111-4111-8111-111111111119"
private_select_open <- dispatch(
  "openSession",
  list(sessionId = private_select_session_id, variableName = "private_select_frame", page = page_window())
)
assert_identical(private_select_open$kind, "page", "the reserved-name R selection session did not open")
private_select <- dispatch(
  "previewStep",
  list(
    sessionId = private_select_session_id,
    revision = 0L,
    step = select_step(
      "private-select-columns",
      list(list(id = "r:c:0", name = "__OPEN_WRANGLER_INTERNAL_ROW_ID_user"))
    ),
    page = page_window()
  )
)
assert_identical(private_select$kind, "error", "a reserved private R column was selectable")
assert_identical(private_select$code, "invalid_request", "the reserved R selection diagnostic changed")
private_select_closed <- dispatch("closeSession", list(sessionId = private_select_session_id))
assert_identical(private_select_closed$kind, "closed", "the reserved-name R selection session did not close")
assert_identical(source_environment$select_frame, select_source_before, "the R selection lifecycle mutated its source")
select_closed <- dispatch("closeSession", list(sessionId = select_session_id))
assert_identical(select_closed$kind, "closed", "the R Select Columns session did not close")

source_environment$select_table <- data.table::data.table(
  k1 = c(1L, 1L),
  k2 = c(1L, 2L),
  value = c("a", "b"),
  other = 3:4
)
data.table::setkey(source_environment$select_table, k1, k2)
select_table_before <- data.table::copy(source_environment$select_table)
select_table_open <- dispatch(
  "openSession",
  list(sessionId = select_table_session_id, variableName = "select_table", page = page_window())
)
assert_identical(select_table_open$kind, "page", "the R data.table selection session did not open")
select_table_preview <- dispatch(
  "previewStep",
  list(
    sessionId = select_table_session_id,
    revision = 0L,
    step = select_step(
      "select-table-step",
      list(
        list(id = "r:c:3", name = "other"),
        list(id = "r:c:1", name = "k2"),
        list(id = "r:c:0", name = "k1")
      )
    ),
    page = page_window()
  )
)
assert_identical(
  select_table_preview$page$frameSemantics$keyColumnIds,
  list("r:c:0", "r:c:1"),
  "the R data.table selection changed its stable key prefix"
)
select_table_apply <- dispatch(
  "applyDraft",
  list(sessionId = select_table_session_id, revision = 1L, page = page_window())
)
assign("select_table", source_environment$select_table, envir = .GlobalEnv)
eval(parse(text = select_table_apply$code), envir = .GlobalEnv)
select_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(class(select_table_generated), c("data.table", "data.frame"), "generated selection lost data.table class")
assert_identical(names(select_table_generated), c("other", "k2", "k1"), "generated data.table selection lost user order")
assert_identical(data.table::key(select_table_generated), c("k1", "k2"), "generated selection lost data.table key")
assert_identical(
  get("select_table", envir = .GlobalEnv, inherits = FALSE),
  select_table_before,
  "generated R data.table selection mutated its source"
)
rm("select_table", "open_wrangler_result", envir = .GlobalEnv)
select_table_closed <- dispatch("closeSession", list(sessionId = select_table_session_id))
assert_identical(select_table_closed$kind, "closed", "the R data.table selection session did not close")

source_environment$clone_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, NA_integer_),
  `non syntactic` = as.Date(c("2026-05-01", "2026-05-02")),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
clone_element_names <- c("clone-row-a", "clone-row-b")
data.table::setattr(.subset2(source_environment$clone_frame, 2L), "names", clone_element_names)
assert_identical(
  attr(.subset2(source_environment$clone_frame, 2L), "names", exact = TRUE),
  clone_element_names,
  "the kernel clone fixture lost element names before dispatch"
)
clone_source_before <- unserialize(serialize(source_environment$clone_frame, NULL, version = 3L))
clone_step <- function(
  id = "clone-step",
  column_id = "r:c:1",
  column_name = "duplicate",
  new_name = "duplicate copy"
) {
  list(
    id = id,
    kind = "cloneColumn",
    params = list(column = list(id = column_id, name = column_name), newName = new_name)
  )
}
clone_open <- dispatch(
  "openSession",
  list(sessionId = clone_session_id, variableName = "clone_frame", page = page_window())
)
assert_identical(clone_open$kind, "page", "the R Clone Column session did not open")
clone_preview <- dispatch(
  "previewStep",
  list(
    sessionId = clone_session_id,
    revision = 0L,
    step = clone_step(),
    page = page_window(column_offset = 3L, column_limit = 1L)
  )
)
assert_identical(clone_preview$kind, "stepPreview", "the R Clone Column step did not preview")
assert_identical(clone_preview$revision, 1L, "the R clone preview revision changed")
assert_identical(clone_preview$page$page$columnIds, list("c:step:clone-step:0"), "the R clone lost its derived identity")
assert_identical(clone_preview$page$schema[[4L]]$position, 3L, "the R clone published the wrong position")
assert_identical(
  clone_preview$page$schema[[4L]]$nullable,
  clone_preview$page$schema[[2L]]$nullable,
  "the R clone changed source nullability"
)
assert_identical(clone_preview$diff$addedColumns, list("duplicate copy"), "the R clone diff lost its output")
assert_identical(clone_preview$diff$removedColumns, list(), "the R clone diff removed a column")
assert_identical(clone_preview$diff$addedRows, 0L, "the R clone diff added rows")
assert_identical(clone_preview$diff$removedRows, 0L, "the R clone diff removed rows")
assert_identical(clone_preview$diff$changedCells, 0L, "the R clone diff changed cell values")
assert_identical(clone_preview$diff$cells, list(), "the R clone diff returned cell payloads")
clone_discard <- dispatch(
  "discardDraft",
  list(sessionId = clone_session_id, revision = 1L, page = page_window())
)
assert_identical(clone_discard$action, "discard", "the R clone draft did not discard")
assert_identical(clone_discard$revision, 2L, "discarding the R clone did not advance the revision")
assert_identical(clone_discard$page$shape$columns, 3L, "discarding the R clone kept its output")

clone_preview <- dispatch(
  "previewStep",
  list(sessionId = clone_session_id, revision = 2L, step = clone_step(), page = page_window())
)
clone_apply <- dispatch(
  "applyDraft",
  list(sessionId = clone_session_id, revision = 3L, page = page_window())
)
assert_identical(clone_apply$action, "apply", "the R clone draft did not apply")
assert_identical(clone_apply$revision, 4L, "applying the R clone did not advance the revision")
assert_identical(
  vapply(clone_apply$page$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:1", "r:c:2", "c:step:clone-step:0"),
  "applying the R clone changed stable identities"
)
assert_identical(
  vapply(clone_apply$page$schema, `[[`, character(1L), "name"),
  c("duplicate", "duplicate", "non syntactic", "duplicate copy"),
  "applying the R clone repaired duplicate names"
)
clone_inspection <- inspect_step(
  clone_session_id,
  4L,
  "clone-step",
  page_window()
)
assert_identical(clone_inspection$kind, "stepInspection", "the applied R clone could not be inspected")
assert_schema_less_inspection(clone_inspection, "R clone inspection")
assert_identical(clone_inspection$outputPage$shape$columns, 4L, "R clone inspection returned the wrong width")

clone_rename_step <- list(
  id = "rename-clone-step",
  kind = "renameColumn",
  params = list(
    column = list(id = "c:step:clone-step:0", name = "duplicate copy"),
    newName = "renamed copy"
  )
)
clone_rename_preview <- dispatch(
  "previewStep",
  list(
    sessionId = clone_session_id,
    revision = 4L,
    step = clone_rename_step,
    page = page_window()
  )
)
assert_identical(clone_rename_preview$kind, "stepPreview", "a rename could not target the R clone output")
clone_rename_apply <- dispatch(
  "applyDraft",
  list(sessionId = clone_session_id, revision = 5L, page = page_window())
)
assert_identical(
  clone_rename_apply$page$schema[[4L]]$id,
  "c:step:clone-step:0",
  "mixed R clone replay changed the derived identity"
)
assert_identical(clone_rename_apply$page$schema[[4L]]$name, "renamed copy", "mixed R clone replay lost the rename")
clone_after_mixed_inspection <- inspect_step(
  clone_session_id,
  6L,
  "clone-step",
  page_window()
)
assert_identical(
  clone_after_mixed_inspection$outputPage$page$columnIds,
  list("r:c:0", "r:c:1", "r:c:2", "c:step:clone-step:0"),
  "mixed replay changed the R clone inspection"
)
if (!grepl("df[[2L]]", clone_rename_apply$code, fixed = TRUE)) {
  stop("generated R Clone Column code lost its positional binding", call. = FALSE)
}
assign("clone_frame", source_environment$clone_frame, envir = .GlobalEnv)
eval(parse(text = clone_rename_apply$code), envir = .GlobalEnv)
clone_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  names(clone_generated),
  c("duplicate", "duplicate", "non syntactic", "renamed copy"),
  "generated R clone/rename code returned the wrong columns"
)
assert_identical(clone_generated[[4L]], clone_source_before[[2L]], "generated R clone copied the wrong duplicate")
assert_identical(
  attr(.subset2(clone_generated, 4L), "names", exact = TRUE),
  clone_element_names,
  "generated R Clone Column lost copied element names"
)
assert_identical(row.names(clone_generated), row.names(clone_source_before), "generated R clone changed row names")
assert_identical(
  get("clone_frame", envir = .GlobalEnv, inherits = FALSE),
  clone_source_before,
  "generated R clone code mutated its source dataframe"
)
rm("clone_frame", "open_wrangler_result", envir = .GlobalEnv)

wide_clone_names <- c("duplicate", "duplicate", sprintf("wide_%04d", 3:2048))
wide_clone_source <- as.data.frame(
  setNames(replicate(2048L, 1L, simplify = FALSE), wide_clone_names),
  optional = TRUE
)
wide_clone_before <- unserialize(serialize(wide_clone_source, NULL, version = 3L))
assign("clone_frame", wide_clone_source, envir = .GlobalEnv)
eval(parse(text = clone_rename_apply$code), envir = .GlobalEnv)
wide_clone_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  length(wide_clone_generated),
  2049L,
  "generated R Clone Column code did not add the cloned column on a wide frame"
)
assert_identical(
  get("clone_frame", envir = .GlobalEnv, inherits = FALSE),
  wide_clone_before,
  "the generated R clone code mutated its wide source"
)
rm("clone_frame", "open_wrangler_result", envir = .GlobalEnv)

clone_rename_undo <- dispatch(
  "undoStep",
  list(sessionId = clone_session_id, revision = 6L, page = page_window())
)
assert_identical(clone_rename_undo$action, "undo", "the mixed R clone rename did not undo")
assert_identical(clone_rename_undo$page$schema[[4L]]$name, "duplicate copy", "undo lost the R clone")
clone_edit_preview <- dispatch(
  "previewStep",
  list(
    sessionId = clone_session_id,
    revision = 7L,
    step = clone_step(column_id = "r:c:2", column_name = "non syntactic", new_name = "date copy"),
    replaceStepId = "clone-step",
    page = page_window()
  )
)
assert_identical(clone_edit_preview$kind, "stepPreview", "the latest R clone could not be edited")
assert_identical(
  clone_edit_preview$page$schema[[4L]]$id,
  "c:step:clone-step:0",
  "editing the R clone regenerated its output identity"
)
assert_identical(clone_edit_preview$page$schema[[4L]]$name, "date copy", "editing the R clone kept the old output")
clone_edit_apply <- dispatch(
  "applyDraft",
  list(sessionId = clone_session_id, revision = 8L, page = page_window())
)
assert_identical(clone_edit_apply$action, "apply", "the edited R clone did not apply")
clone_undo <- dispatch(
  "undoStep",
  list(sessionId = clone_session_id, revision = 9L, page = page_window())
)
assert_identical(clone_undo$action, "undo", "the edited R clone did not undo")
assert_identical(clone_undo$revision, 10L, "undoing the R clone did not advance the revision")
assert_identical(clone_undo$page$shape$columns, 3L, "undoing the R clone did not restore the source schema")

invalid_clone_steps <- list(
  clone_step("clone-collision", new_name = "duplicate"),
  clone_step("clone-private", new_name = "__OPEN_WRANGLER_INTERNAL_ROW_ID_clone")
)
for (invalid_step in invalid_clone_steps) {
  invalid_clone <- dispatch(
    "previewStep",
    list(sessionId = clone_session_id, revision = 10L, step = invalid_step, page = page_window())
  )
  assert_identical(invalid_clone$kind, "error", "an invalid R clone was accepted")
  assert_identical(invalid_clone$code, "invalid_request", "the invalid R clone diagnostic changed")
}
for (stale_step in list(
  clone_step("clone-stale", column_id = "r:c:99"),
  clone_step("clone-misnamed", column_name = "wrong")
)) {
  stale_clone <- dispatch(
    "previewStep",
    list(sessionId = clone_session_id, revision = 10L, step = stale_step, page = page_window())
  )
  assert_identical(stale_clone$kind, "error", "a stale R clone was accepted")
  assert_identical(stale_clone$code, "stale_column", "the stale R clone diagnostic changed")
}
long_clone_step_id <- paste0("long-", strrep("x", 1019L))
long_clone_column_id <- paste0("c:step:", long_clone_step_id, ":0")
if (nchar(long_clone_column_id, type = "bytes") <= 1024L) {
  stop("the long derived R identity regression did not cross the legacy name bound", call. = FALSE)
}
long_clone_preview <- dispatch(
  "previewStep",
  list(
    sessionId = clone_session_id,
    revision = 10L,
    step = clone_step(long_clone_step_id, "r:c:0", "duplicate", "long copy"),
    page = page_window()
  )
)
assert_identical(long_clone_preview$kind, "stepPreview", "a bounded long R clone identity did not preview")
assert_identical(
  long_clone_preview$page$schema[[4L]]$id,
  long_clone_column_id,
  "the bounded long R clone identity changed"
)
long_clone_apply <- dispatch(
  "applyDraft",
  list(sessionId = clone_session_id, revision = 11L, page = page_window())
)
assert_identical(long_clone_apply$action, "apply", "the bounded long R clone did not apply")
long_clone_sorted <- dispatch(
  "getPage",
  list(
    sessionId = clone_session_id,
    page = page_window(list(list(
      column = list(id = long_clone_column_id, name = "long copy"),
      direction = "desc",
      nulls = "last"
    )))
  )
)
assert_identical(long_clone_sorted$kind, "page", "a long derived R identity could not be sorted")
long_clone_summary <- dispatch(
  "getSummary",
  list(
    sessionId = clone_session_id,
    columns = I(list(list(id = long_clone_column_id, name = "long copy"))),
    view = empty_view()
  )
)
assert_identical(long_clone_summary$kind, "summary", "a long derived R identity could not be profiled")
assert_identical(
  long_clone_summary$summaries[[1L]]$columnId,
  long_clone_column_id,
  "profiling changed the long derived R identity"
)
long_clone_values <- dispatch(
  "getColumnValues",
  list(
    sessionId = clone_session_id,
    column = list(id = long_clone_column_id, name = "long copy"),
    view = empty_view(),
    search = NULL,
    limit = 10L
  )
)
assert_identical(long_clone_values$kind, "columnValues", "a long derived R identity lost its values")
long_clone_rename <- dispatch(
  "previewStep",
  list(
    sessionId = clone_session_id,
    revision = 12L,
    step = list(
      id = "rename-long-derived",
      kind = "renameColumn",
      params = list(
        column = list(id = long_clone_column_id, name = "long copy"),
        newName = "renamed long copy"
      )
    ),
    page = page_window()
  )
)
assert_identical(long_clone_rename$kind, "stepPreview", "a long derived R identity could not be targeted")
assert_identical(
  long_clone_rename$page$schema[[4L]]$id,
  long_clone_column_id,
  "targeting a long derived R identity changed its lineage"
)
long_clone_rename_discard <- dispatch(
  "discardDraft",
  list(sessionId = clone_session_id, revision = 13L, page = page_window())
)
assert_identical(long_clone_rename_discard$action, "discard", "the long-derived R rename did not discard")
long_clone_undo <- dispatch(
  "undoStep",
  list(sessionId = clone_session_id, revision = 14L, page = page_window())
)
assert_identical(long_clone_undo$action, "undo", "the bounded long R clone did not undo")
assert_identical(long_clone_undo$revision, 15L, "undoing the bounded long R clone changed the revision")
assert_identical(long_clone_undo$page$shape$columns, 3L, "undoing the bounded long R clone kept its output")
assert_identical(source_environment$clone_frame, clone_source_before, "the R clone lifecycle mutated its source")
clone_closed <- dispatch("closeSession", list(sessionId = clone_session_id))
assert_identical(clone_closed$kind, "closed", "the R Clone Column session did not close")

source_environment$clone_table <- data.table::data.table(
  primary_key = c(2L, 1L),
  value = c("b", "a")
)
data.table::setkey(source_environment$clone_table, primary_key)
clone_table_element_names <- c("table-row-one", "table-row-two")
data.table::setattr(.subset2(source_environment$clone_table, 2L), "names", clone_table_element_names)
assert_identical(
  attr(.subset2(source_environment$clone_table, 2L), "names", exact = TRUE),
  clone_table_element_names,
  "the kernel data.table clone fixture lost element names before dispatch"
)
clone_table_before <- data.table::copy(source_environment$clone_table)
data.table::setattr(.subset2(clone_table_before, 2L), "names", clone_table_element_names)
clone_table_source_bytes <- serialize(source_environment$clone_table, NULL, version = 3L)
clone_table_open <- dispatch(
  "openSession",
  list(sessionId = clone_table_session_id, variableName = "clone_table", page = page_window())
)
assert_identical(clone_table_open$kind, "page", "the R data.table clone session did not open")
clone_table_preview <- dispatch(
  "previewStep",
  list(
    sessionId = clone_table_session_id,
    revision = 0L,
    step = clone_step("clone-table-step", "r:c:1", "value", "value copy"),
    page = page_window()
  )
)
assert_identical(
  clone_table_preview$page$frameSemantics$keyColumnIds,
  list("r:c:0"),
  "the R data.table clone changed its key identity"
)
assert_identical(
  clone_table_preview$page$schema[[3L]]$id,
  "c:step:clone-table-step:0",
  "the R data.table clone lost its derived identity"
)
clone_table_live <- get("snapshot", envir = latest_full_capture, inherits = FALSE)
assert_identical(
  attr(.subset2(clone_table_live, 2L), "names", exact = TRUE),
  clone_table_element_names,
  "live data.table Clone Column lost original element names"
)
assert_identical(
  attr(.subset2(clone_table_live, 3L), "names", exact = TRUE),
  clone_table_element_names,
  "live data.table Clone Column lost copied element names"
)
clone_table_apply <- dispatch(
  "applyDraft",
  list(sessionId = clone_table_session_id, revision = 1L, page = page_window())
)
assign("clone_table", source_environment$clone_table, envir = .GlobalEnv)
eval(parse(text = clone_table_apply$code), envir = .GlobalEnv)
clone_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(class(clone_table_generated), c("data.table", "data.frame"), "generated clone lost data.table class")
assert_identical(data.table::key(clone_table_generated), "primary_key", "generated clone lost the data.table key")
assert_identical(clone_table_generated[[3L]], clone_table_before[[2L]], "generated data.table clone copied the wrong column")
assert_identical(
  attr(.subset2(clone_table_generated, 2L), "names", exact = TRUE),
  clone_table_element_names,
  "generated data.table Clone Column lost original element names"
)
assert_identical(
  attr(.subset2(clone_table_generated, 3L), "names", exact = TRUE),
  clone_table_element_names,
  "generated data.table Clone Column lost copied element names"
)
assert_identical(
  get("clone_table", envir = .GlobalEnv, inherits = FALSE),
  clone_table_before,
  "generated R data.table clone mutated its source"
)
assert_identical(
  serialize(get("clone_table", envir = .GlobalEnv, inherits = FALSE), NULL, version = 3L),
  clone_table_source_bytes,
  "generated R data.table clone changed source bytes"
)
rm("clone_table", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(source_environment$clone_table, clone_table_before, "the R data.table clone mutated its source")
assert_identical(
  serialize(source_environment$clone_table, NULL, version = 3L),
  clone_table_source_bytes,
  "the live R data.table clone changed source bytes"
)
clone_table_closed <- dispatch("closeSession", list(sessionId = clone_table_session_id))
assert_identical(clone_table_closed$kind, "closed", "the R data.table clone session did not close")
source("r/tests/kernel_agent_redo.R", local = FALSE)
closed <- dispatch("closeSession", list(sessionId = session_id))
assert_identical(closed$kind, "closed", "the R agent did not close its session")
assert_identical(closed$sessionId, session_id, "the close response changed session identity")

closed_again <- dispatch("closeSession", list(sessionId = session_id))
assert_identical(closed_again$kind, "error", "a repeated close did not report an absent session")
assert_identical(closed_again$code, "unknown_session", "the repeated-close diagnostic changed")

reopened <- dispatch(
  "openSession",
  list(sessionId = second_session_id, variableName = "frame", page = page_window())
)
assert_identical(reopened$kind, "page", "the replacement frame could not be opened independently")
stale_column <- dispatch(
  "getPage",
  list(
    sessionId = second_session_id,
    page = page_window(list(list(
      column = list(id = "r:c:0", name = "old_group_name"),
      direction = "asc",
      nulls = "last"
    )))
  )
)
assert_identical(stale_column$kind, "error", "a stale column reference was accepted")
assert_identical(stale_column$code, "stale_column", "the stale-column diagnostic was not normalized")
assert_identical(stale_column$recoverable, TRUE, "a stale column was not marked recoverable")
malformed <- dispatch("getPage", list(sessionId = second_session_id, page = c(page_window(), list(extra = TRUE))))
assert_identical(malformed$kind, "error", "a malformed page request was accepted")
assert_identical(malformed$code, "invalid_request", "the malformed-request diagnostic changed")

rm("frame", envir = source_environment)
removed_source <- dispatch(
  "getPage",
  list(sessionId = second_session_id, page = page_window())
)
assert_identical(removed_source$kind, "error", "a removed R source was still read")
assert_identical(removed_source$code, "runtime_error", "the removed-source diagnostic changed")
assert_identical(removed_source$recoverable, TRUE, "a removed source was not recoverable")
removed_closed <- dispatch("closeSession", list(sessionId = second_session_id))
assert_identical(removed_closed$kind, "closed", "a source-changed session did not close")

agent$dispose()

local({
  root <- tempfile("ow-ecosystem-loaders-")
  dir.create(root)
  on.exit(unlink(root, recursive = TRUE), add = TRUE)
  load_file <- openwrangler_r_kernel_agent$load_file_source
  validate_file <- openwrangler_r_kernel_agent$validate_file_source
  maximum_columns <- openwrangler_r_frame_contract$limits$columns

  rds_path <- file.path(root, "orders.rds")
  expected <- data.frame(id = c(2L, 1L), label = c("beta", NA_character_), amount = c(1.5, 2.5))
  saveRDS(expected, rds_path, version = 3L)
  loaded_rds <- load_file(list(path = rds_path, format = "rds"), maximum_columns = maximum_columns)
  assert_identical(loaded_rds, expected, "RDS input changed values, types, or nulls")

  rdata_path <- file.path(root, "orders.RData")
  orders <- expected
  save(orders, file = rdata_path, version = 3L)
  loaded_rdata <- load_file(list(path = rdata_path, format = "rdata"), maximum_columns = maximum_columns)
  assert_identical(loaded_rdata, expected, "RData input changed values, types, or nulls")
  multiple_path <- file.path(root, "multiple.rda")
  second <- data.frame(id = 3L)
  save(orders, second, file = multiple_path, version = 3L)
  multiple_error <- tryCatch(load_file(list(path = multiple_path, format = "rdata"), maximum_columns = maximum_columns), error = identity)
  stopifnot(inherits(multiple_error, "error"))

  wrong_rds <- tempfile("wrong-", tmpdir = root, fileext = ".rda")
  error <- tryCatch(validate_file(list(path = wrong_rds, format = "rds")), error = identity)
  assert_identical(error$code, "invalid_source", "RDS accepted a non-RDS extension")
  wrong_haven <- tempfile("wrong-", tmpdir = root, fileext = ".sav")
  error <- tryCatch(validate_file(list(path = wrong_haven, format = "haven", havenFormat = "dta")), error = identity)
  assert_identical(error$code, "invalid_source", "Haven accepted a mismatched extension")
  error <- tryCatch(validate_file(list(path = file.path(root, "orders.txt"), format = "sqlite", sqliteTable = "orders")), error = identity)
  assert_identical(error$code, "invalid_source", "SQLite accepted a non-database extension")
  error <- tryCatch(validate_file(list(path = file.path(root, "orders.sqlite"), format = "sqlite", sqliteTable = "bad\nname")), error = identity)
  assert_identical(error$code, "invalid_source", "SQLite accepted a control character in a table name")

  if (requireNamespace("haven", quietly = TRUE)) {
    labelled <- data.frame(id = c(1L, 2L), group = haven::labelled(c(1L, 2L), labels = c(low = 1L, high = 2L), label = "Group label"))
    haven_path <- file.path(root, "labelled.sav")
    haven::write_sav(labelled, haven_path)
    loaded_haven <- load_file(list(path = haven_path, format = "haven", havenFormat = "sav"), maximum_columns = maximum_columns)
    assert_identical(loaded_haven$id, c(1, 2), "SPSS input changed numeric values")
    assert_identical(as.character(loaded_haven$group), c("low", "high"), "SPSS labels were not converted to plain values")
    assert_identical(attr(loaded_haven$group, "labels", exact = TRUE), NULL, "SPSS metadata leaked into a plain data frame")
    assert_identical(attr(loaded_haven$group, "label", exact = TRUE), NULL, "SPSS variable labels leaked into a plain data frame")
  }

  if (requireNamespace("RSQLite", quietly = TRUE)) {
    sqlite_path <- file.path(root, "orders.sqlite")
    connection <- DBI::dbConnect(RSQLite::SQLite(), dbname = sqlite_path)
    DBI::dbExecute(connection, "CREATE TABLE orders(id INTEGER, label TEXT)")
    DBI::dbExecute(connection, "INSERT INTO orders VALUES (1, 'alpha'), (2, 'beta')")
    DBI::dbDisconnect(connection)
    loaded_sqlite <- load_file(list(path = sqlite_path, format = "sqlite", sqliteTable = "orders"), maximum_columns = maximum_columns)
    assert_identical(loaded_sqlite$id, c(1L, 2L), "SQLite input changed values")
    assert_identical(loaded_sqlite$label, c("alpha", "beta"), "SQLite input changed text values")
    assert_identical(attr(loaded_sqlite$id, "label", exact = TRUE), NULL, "SQLite metadata leaked into a plain data frame")
  }
})
