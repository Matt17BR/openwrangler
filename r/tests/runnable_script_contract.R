source("r/tests/kernel_agent_support.R", local = FALSE)

assert_true <- function(condition, message) {
  if (!isTRUE(condition)) stop(message, call. = FALSE)
}

rscript_path <- file.path(R.home("bin"), "Rscript")
export_counter <- 0L
next_export_id <- function() {
  export_counter <<- export_counter + 1L
  sprintf("33333333-3333-4333-8333-%012d", export_counter)
}

run_rscript <- function(script, args = character()) {
  command_args <- c("--vanilla", shQuote(script), vapply(args, shQuote, character(1L)))
  output <- suppressWarnings(system2(rscript_path, command_args, stdout = TRUE, stderr = TRUE))
  status <- attr(output, "status", exact = TRUE)
  list(status = if (is.null(status)) 0L else as.integer(status), output = paste(output, collapse = "\n"))
}

make_file_agent <- function(file_source) {
  source_environment <- new.env(parent = baseenv())
  source_environment$.ow_csv_source <- openwrangler_r_kernel_agent$load_file_source(
    file_source,
    openwrangler_r_frame_contract$limits$columns
  )
  list(
    agent = openwrangler_r_kernel_agent$new_agent(
      openwrangler_r_frame_contract,
      source_environment,
      file_source = file_source
    ),
    source_environment = source_environment
  )
}

open_file_session <- function(send, session_id, library, page) {
  opened <- send("openSession", list(
    sessionId = session_id,
    variableName = ".ow_csv_source",
    library = library,
    page = page
  ))
  if (!identical(opened$kind, "page")) stop(paste("R file session did not open:", opened$message), call. = FALSE)
  opened
}

schema_by_name <- function(schema) {
  names <- vapply(schema, `[[`, character(1L), "name")
  stats::setNames(lapply(schema, function(column) list(id = column$id, name = column$name)), names)
}

apply_r_steps <- function(send, session_id, revision, steps, page) {
  for (step in steps) {
    preview <- send("previewStep", list(
      sessionId = session_id,
      revision = as.integer(revision),
      step = step,
      page = page
    ))
    if (!identical(preview$kind, "stepPreview")) {
      stop(sprintf("R runnable step %s did not preview: %s", step$kind, preview$message), call. = FALSE)
    }
    applied <- send("applyDraft", list(
      sessionId = session_id,
      revision = as.integer(preview$revision),
      page = page
    ))
    if (!identical(applied$kind, "planUpdated")) {
      stop(sprintf("R runnable step %s did not apply: %s", step$kind, applied$message), call. = FALSE)
    }
    revision <- as.integer(applied$revision)
  }
  revision
}

generate_r_runnable <- function(send, session_id, revision, label) {
  generated <- send("generateRunnableScript", list(sessionId = session_id, revision = as.integer(revision)))
  if (!identical(generated$kind, "runnableScript")) {
    stop(sprintf("%s runnable script generation failed: %s", label, generated$message), call. = FALSE)
  }
  assert_identical(generated$sessionId, session_id, paste(label, "runnable script changed its session"))
  assert_identical(
    as.integer(generated$revision),
    as.integer(revision),
    paste(label, "runnable script changed its revision")
  )
  generated$code
}

assert_runnable_r_code <- function(code, source_path, label) {
  assert_true(is.character(code) && length(code) == 1L && nzchar(code), paste(label, "runnable script is empty"))
  parse(text = code, keep.source = FALSE)
  lines <- strsplit(code, "\n", fixed = TRUE)[[1L]]
  assert_identical(lines[[1L]], "clean_data <- function(df) {", paste(label, "must begin with clean_data <- function(df)"))
  for (name in c("read_input", "write_csv", "write_parquet", "main")) {
    assert_true(
      any(grepl(paste0("^", name, " <- function\\("), lines, perl = TRUE)),
      paste(label, "is missing top-level", name)
    )
  }
  assert_true(
    any(grepl("commandArgs\\(trailingOnly = TRUE\\)", lines, perl = TRUE)),
    paste(label, "does not read command-line arguments")
  )
  assert_true(!grepl("base::evalq", code, fixed = TRUE), paste(label, "wrapped clean_data in base::evalq"))
  assert_true(!grepl("openwrangler_runtime", code, fixed = TRUE), paste(label, "imports the runtime package"))
  assert_true(!grepl(source_path, code, fixed = TRUE), paste(label, "embedded its source path"))
}

export_live_file <- function(send, session_id, revision, options, destination, label) {
  export_id <- next_export_id()
  exported <- send("exportData", list(
    sessionId = session_id,
    revision = as.integer(revision),
    exportId = export_id,
    options = options
  ))
  if (!identical(exported$kind, "dataExported")) {
    stop(sprintf("%s live export failed: %s", label, exported$message), call. = FALSE)
  }
  total <- as.integer(exported$bytes)
  bytes <- raw()
  offset <- 0L
  repeat {
    chunk <- send("readDataExport", list(
      sessionId = session_id,
      revision = as.integer(revision),
      exportId = export_id,
      offset = offset,
      limit = 65536L
    ))
    if (!identical(chunk$kind, "dataExportChunk")) {
      stop(sprintf("%s live export chunk failed: %s", label, chunk$message), call. = FALSE)
    }
    bytes <- c(bytes, jsonlite::base64_dec(chunk$data))
    offset <- offset + as.integer(chunk$bytes)
    if (offset >= total) break
  }
  assert_identical(length(bytes), total, paste(label, "live export stream was truncated"))
  closed <- send("closeDataExport", list(
    sessionId = session_id,
    revision = as.integer(revision),
    exportId = export_id
  ))
  assert_identical(closed$kind, "dataExportClosed", paste(label, "live export did not close"))
  writeBin(bytes, destination)
  destination
}

run_runnable_and_compare <- function(
  send,
  session_id,
  revision,
  code,
  source_path,
  output_root,
  label,
  csv_options,
  formats = c("csv", "parquet")
) {
  directory <- file.path(output_root, gsub("[^A-Za-z0-9_-]+", "-", label))
  dir.create(directory, recursive = TRUE, showWarnings = FALSE)
  script_path <- file.path(directory, "run script.R")
  writeLines(code, script_path, useBytes = TRUE)
  source_before <- readBin(source_path, "raw", n = file.size(source_path))
  read_jsonl_objects <- function(path) {
    lines <- readLines(path, warn = FALSE, encoding = "UTF-8")
    jsonlite::fromJSON(paste0("[", paste(lines, collapse = ","), "]"), simplifyVector = FALSE)
  }
  for (extension in formats) {
    scripted <- file.path(directory, paste0("script output.", extension))
    completed <- run_rscript(script_path, c(source_path, scripted))
    if (completed$status != 0L) {
      stop(sprintf("%s script %s failed:\n%s", label, extension, completed$output), call. = FALSE)
    }
    live <- file.path(directory, paste0("live output.", extension))
    options <- switch(
      extension,
      csv = csv_options,
      ipc = list(format = "feather"),
      list(format = extension)
    )
    export_live_file(send, session_id, revision, options, live, paste(label, extension))
    if (identical(extension, "csv")) {
      assert_identical(
        readBin(scripted, "raw", n = file.size(scripted)),
        readBin(live, "raw", n = file.size(live)),
        paste(label, "CSV output differs from live export")
      )
    } else if (identical(extension, "parquet")) {
      assert_identical(
        arrow::read_parquet(scripted),
        arrow::read_parquet(live),
        paste(label, "Parquet output differs from live export")
      )
    } else if (identical(extension, "jsonl")) {
      assert_identical(
        read_jsonl_objects(scripted),
        read_jsonl_objects(live),
        paste(label, "JSON Lines output differs from live export")
      )
    } else if (extension %in% c("feather", "ipc")) {
      assert_identical(
        as.data.frame(arrow::read_ipc_file(scripted)),
        as.data.frame(arrow::read_ipc_file(live)),
        paste(label, "Feather output differs from live export")
      )
    } else if (identical(extension, "xlsx")) {
      assert_identical(
        as.data.frame(readxl::read_excel(scripted)),
        as.data.frame(readxl::read_excel(live)),
        paste(label, "Excel output differs from live export")
      )
    } else if (identical(extension, "rds")) {
      assert_identical(
        readRDS(scripted),
        readRDS(live),
        paste(label, "RDS output differs from live export")
      )
    }
  }
  assert_identical(
    readBin(source_path, "raw", n = file.size(source_path)),
    source_before,
    paste(label, "runnable script modified its source file")
  )
}

root <- tempfile("ow-r-runnable-")
dir.create(root, recursive = TRUE)
libraries <- c("base", "dplyr", "data.table", "collapse")
page <- page_window(row_limit = 100L, column_limit = 100L)

cat("=== Testing runnable R scripts across four libraries ===\n")
basic_source <- file.path(root, "input folder with spaces", "basic input.csv")
dir.create(dirname(basic_source), recursive = TRUE)
writeLines(
  c("id,label,value,flag", "2,beta,10,true", "1,alpha,5,false", "3,gamma,7,true"),
  basic_source,
  useBytes = TRUE
)
basic_file_source <- list(
  path = basic_source,
  format = "csv",
  header = TRUE,
  delimiter = ",",
  encoding = "utf-8",
  quoteChar = "\""
)

for (index in seq_along(libraries)) {
  library_name <- libraries[[index]]
  session_id <- sprintf("22222222-2222-4222-8222-%012d", index)
  setup <- make_file_agent(basic_file_source)
  file_agent <- setup$agent
  send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
  opened <- open_file_session(send, session_id, library_name, page)
  columns <- schema_by_name(opened$page$schema)
  steps <- list(
    list(
      id = "basic-sort",
      kind = "sortRows",
      params = list(rules = list(list(column = columns$id, direction = "asc", nulls = "last")))
    ),
    list(
      id = "basic-formula",
      kind = "formula",
      params = list(leftColumn = columns$value, operator = "multiply", value = 2, newColumn = "doubled")
    ),
    list(
      id = "basic-upper",
      kind = "upperText",
      params = list(column = columns$label, newColumn = "upper_label")
    ),
    list(
      id = "basic-custom",
      kind = "customCode",
      params = list(code = "result <- df; result$custom_label <- paste0(result$upper_label, '-', result$doubled)")
    )
  )
  revision <- apply_r_steps(send, session_id, 0L, steps, page)
  code <- generate_r_runnable(send, session_id, revision, paste("basic", library_name))
  assert_runnable_r_code(code, basic_source, paste("basic", library_name))
  output_formats <- c("csv", "parquet", "jsonl", "feather", "ipc", "rds")
  if (requireNamespace("writexl", quietly = TRUE) && requireNamespace("readxl", quietly = TRUE)) {
    output_formats <- c(output_formats, "xlsx")
  }
  run_runnable_and_compare(
    send,
    session_id,
    revision,
    code,
    basic_source,
    root,
    paste("basic", library_name),
    list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE),
    output_formats
  )
  closed <- send("closeSession", list(sessionId = session_id))
  assert_identical(closed$kind, "closed", paste("basic", library_name, "session did not close"))
  file_agent$dispose()
}
cat("Basic CSV runnable scripts passed across all 4 R libraries!\n")

cat("=== Testing typed Parquet input and conversions across four libraries ===\n")
typed_source <- file.path(root, "parquet folder with spaces", "typed input.parquet")
dir.create(dirname(typed_source), recursive = TRUE)
typed_table <- arrow::arrow_table(
  id = c(3L, 1L, 2L),
  label = c("c", "a", "b"),
  amount = c(1.5, NA_real_, 2.25),
  when = arrow::Array$create(as.POSIXct(
    c("2023-11-14 22:13:20.123456", NA_character_, "2024-01-01 00:00:00"),
    tz = "UTC"
  )),
  day = as.Date(c("2023-12-10", NA_character_, "2023-12-09")),
  elapsed = structure(c(1.5, NA_real_, 123.456789), class = "difftime", units = "secs"),
  big = bit64::as.integer64(c("9007199254740993", "-9007199254740993", NA_character_)),
  flag = c(TRUE, NA, FALSE)
)
arrow::write_parquet(typed_table, typed_source)
typed_file_source <- list(path = typed_source, format = "parquet")

for (index in seq_along(libraries)) {
  library_name <- libraries[[index]]
  session_id <- sprintf("22222222-2222-4222-8222-%012d", 100L + index)
  setup <- make_file_agent(typed_file_source)
  file_agent <- setup$agent
  send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
  opened <- open_file_session(send, session_id, library_name, page)
  columns <- schema_by_name(opened$page$schema)
  steps <- list(
    list(
      id = "typed-sort",
      kind = "sortRows",
      params = list(rules = list(list(column = columns$id, direction = "desc", nulls = "last")))
    ),
    list(
      id = "typed-formula",
      kind = "formula",
      params = list(leftColumn = columns$amount, operator = "add", value = 1, newColumn = "plus")
    )
  )
  revision <- apply_r_steps(send, session_id, 0L, steps, page)
  code <- generate_r_runnable(send, session_id, revision, paste("typed", library_name))
  assert_runnable_r_code(code, typed_source, paste("typed", library_name))
  run_runnable_and_compare(
    send,
    session_id,
    revision,
    code,
    typed_source,
    root,
    paste("typed", library_name),
    list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
  )
  closed <- send("closeSession", list(sessionId = session_id))
  assert_identical(closed$kind, "closed", paste("typed", library_name, "session did not close"))
  file_agent$dispose()
}
cat("Typed Parquet runnable scripts passed across all 4 R libraries!\n")

cat("=== Testing Hive Parquet dataset runnable scripts ===\n")
dataset_root <- file.path(root, "dataset folder with spaces")
for (year in c(2023L, 2024L)) {
  for (month in c(1L, 2L)) {
    partition <- file.path(dataset_root, sprintf("year=%d", year), sprintf("month=%d", month))
    dir.create(partition, recursive = TRUE, showWarnings = FALSE)
    arrow::write_parquet(
      data.frame(id = c(1L, 2L), value = c(year + month, month * 10)),
      file.path(partition, "part.parquet")
    )
  }
}
dataset_source <- list(
  path = dataset_root,
  format = "dataset",
  datasetFormat = "parquet",
  glob = "year=*/month=*/*.parquet",
  hivePartitioning = TRUE
)
for (index in seq_along(libraries)) {
  library_name <- libraries[[index]]
  session_id <- sprintf("22222222-2222-4222-8222-%012d", 250L + index)
  setup <- make_file_agent(dataset_source)
  file_agent <- setup$agent
  send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
  opened <- open_file_session(send, session_id, library_name, page)
  assert_identical(
    vapply(opened$page$schema, `[[`, character(1L), "name"),
    c("id", "value", "year", "month"),
    paste("dataset", library_name, "schema changed column order")
  )
  columns <- schema_by_name(opened$page$schema)
  revision <- apply_r_steps(send, session_id, 0L, list(list(
    id = "dataset-upper",
    kind = "renameColumn",
    params = list(column = columns$value, newName = "total")
  )), page)
  code <- generate_r_runnable(send, session_id, revision, paste("dataset", library_name))
  assert_runnable_r_code(code, dataset_root, paste("dataset", library_name))
  assert_true(
    length(strsplit(code, "\n", fixed = TRUE)[[1L]]) < 220L,
    paste("dataset", library_name, "runnable script exceeded its readability budget")
  )
  directory <- file.path(root, paste("dataset output", library_name))
  dir.create(directory, recursive = TRUE, showWarnings = FALSE)
  script_path <- file.path(directory, "run dataset script.R")
  writeLines(code, script_path, useBytes = TRUE)
  for (extension in c("csv", "parquet")) {
    scripted <- file.path(directory, paste0("scripted.", extension))
    completed <- run_rscript(script_path, c(dataset_root, scripted))
    if (completed$status != 0L) {
      stop(sprintf("dataset %s script %s failed:\n%s", library_name, extension, completed$output), call. = FALSE)
    }
    live <- file.path(directory, paste0("live.", extension))
    options <- if (identical(extension, "csv")) {
      list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
    } else {
      list(format = "parquet")
    }
    export_live_file(send, session_id, revision, options, live, paste("dataset", library_name, extension))
    if (identical(extension, "csv")) {
      assert_identical(
        readBin(scripted, "raw", n = file.size(scripted)),
        readBin(live, "raw", n = file.size(live)),
        paste("dataset", library_name, "CSV output differs from live export")
      )
    } else {
      assert_identical(
        arrow::read_parquet(scripted),
        arrow::read_parquet(live),
        paste("dataset", library_name, "Parquet output differs from live export")
      )
    }
  }
  closed <- send("closeSession", list(sessionId = session_id))
  assert_identical(closed$kind, "closed", paste("dataset", library_name, "session did not close"))
  file_agent$dispose()
}
cat("Hive Parquet dataset runnable scripts passed across all 4 R libraries!\n")

cat("=== Testing one-step CSV runnable script line ceiling ===\n")
for (index in seq_along(libraries)) {
  library_name <- libraries[[index]]
  session_id <- sprintf("22222222-2222-4222-8222-%012d", 300L + index)
  setup <- make_file_agent(basic_file_source)
  file_agent <- setup$agent
  send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
  opened <- open_file_session(send, session_id, library_name, page)
  columns <- schema_by_name(opened$page$schema)
  revision <- apply_r_steps(send, session_id, 0L, list(list(
    id = "compact-sort",
    kind = "sortRows",
    params = list(rules = list(list(column = columns$id, direction = "asc", nulls = "last")))
  )), page)
  code <- generate_r_runnable(send, session_id, revision, paste("compact", library_name))
  assert_runnable_r_code(code, basic_source, paste("compact", library_name))
  line_count <- length(strsplit(code, "\n", fixed = TRUE)[[1L]])
  assert_true(
    line_count < 80L,
    sprintf("One-step CSV %s runnable script has %d lines, exceeding the 80-line ceiling", library_name, line_count)
  )
  cli_send_close <- send("closeSession", list(sessionId = session_id))
  assert_identical(cli_send_close$kind, "closed", "Compact runnable session did not close")
  file_agent$dispose()
}
cat("One-step CSV runnable scripts stay under 80 lines across all 4 R libraries!\n")

cat("=== Testing TSV, JSONL, and Excel runnable script parity ===\n")
formats_root <- file.path(root, "formats folder with spaces")
dir.create(formats_root, recursive = TRUE)
tsv_source <- file.path(formats_root, "formats input.tsv")
writeLines(c("id\tlabel\tvalue", "2\tbeta\t10", "1\talpha\t5"), tsv_source, useBytes = TRUE)
jsonl_source <- file.path(formats_root, "formats input.jsonl")
writeLines(
  c('{"id": 2, "label": "beta", "value": 10}', '{"id": 1, "label": "alpha", "value": 5}'),
  jsonl_source,
  useBytes = TRUE
)
excel_source <- normalizePath("fixtures/r-file-input.xlsx", mustWork = TRUE)
format_sources <- list(
  tsv = list(
    source = list(path = tsv_source, format = "csv", header = TRUE, delimiter = "\t", encoding = "utf-8", quoteChar = "\""),
    options = list(format = "csv", delimiter = "\t", quoteChar = "\"", encoding = "utf-8", header = TRUE)
  ),
  jsonl = list(
    source = list(path = jsonl_source, format = "jsonl"),
    options = list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
  ),
  excel = list(
    source = list(path = excel_source, format = "excel", sheetIndex = 0),
    options = list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
  )
)
for (entry in names(format_sources)) {
  for (index in seq_along(libraries)) {
    library_name <- libraries[[index]]
    session_id <- sprintf("22222222-2222-4222-8222-%012d", 400L + length(libraries) * match(entry, names(format_sources)) + index)
    setup <- make_file_agent(format_sources[[entry]]$source)
    file_agent <- setup$agent
    send <- function(kind, payload) dispatch_with(file_agent, kind, payload)
    opened <- open_file_session(send, session_id, library_name, page)
    columns <- schema_by_name(opened$page$schema)
    revision <- apply_r_steps(send, session_id, 0L, list(list(
      id = paste0("format-", entry),
      kind = "sortRows",
      params = list(rules = list(list(column = columns$id, direction = "asc", nulls = "last")))
    )), page)
    code <- generate_r_runnable(send, session_id, revision, paste("format", entry, library_name))
    assert_runnable_r_code(code, format_sources[[entry]]$source$path, paste("format", entry, library_name))
    run_runnable_and_compare(
      send,
      session_id,
      revision,
      code,
      format_sources[[entry]]$source$path,
      root,
      paste("format", entry, library_name),
      format_sources[[entry]]$options
    )
    closed <- send("closeSession", list(sessionId = session_id))
    assert_identical(closed$kind, "closed", paste("format", entry, library_name, "session did not close"))
    file_agent$dispose()
  }
}
cat("TSV, JSONL, and Excel runnable scripts passed across all 4 R libraries!\n")

cat("=== Testing runnable script CLI failures and request guards ===\n")
cli_source <- file.path(root, "cli folder with spaces", "source input.csv")
dir.create(dirname(cli_source), recursive = TRUE)
writeLines(c("id,value", "2,10", "1,5"), cli_source, useBytes = TRUE)
cli_file_source <- list(
  path = cli_source,
  format = "csv",
  header = TRUE,
  delimiter = ",",
  encoding = "utf-8",
  quoteChar = "\""
)
setup <- make_file_agent(cli_file_source)
cli_agent <- setup$agent
cli_send <- function(kind, payload) dispatch_with(cli_agent, kind, payload)
cli_session_id <- "22222222-2222-4222-8222-000000000201"
opened <- open_file_session(cli_send, cli_session_id, "base", page)
columns <- schema_by_name(opened$page$schema)
append_refused <- cli_send("previewStep", list(
  sessionId = cli_session_id,
  revision = 0L,
  step = list(id = "append-live-variable", kind = "appendFile", params = list(variable = "frame")),
  page = page
))
assert_identical(append_refused$kind, "error", "A file session accepted live-variable append")
assert_identical(append_refused$code, "invalid_request", "Live-variable append on a file session changed its error code")
assert_true(grepl("session opened from a notebook dataframe", append_refused$message, fixed = TRUE),
  "Live-variable append on a file session did not explain the source requirement")
join_refused <- cli_send("previewStep", list(
  sessionId = cli_session_id,
  revision = 0L,
  step = list(
    id = "join-live-variable",
    kind = "joinTables",
    params = list(
      joinType = "inner",
      variable = "frame",
      keys = I(list(list(column = columns$id, rightColumn = "id"))),
      columns = I(list())
    )
  ),
  page = page
))
assert_identical(join_refused$kind, "error", "A file session accepted live-variable join")
assert_identical(join_refused$code, "invalid_request", "Live-variable join on a file session changed its error code")
assert_true(grepl("session opened from a notebook dataframe", join_refused$message, fixed = TRUE),
  "Live-variable join on a file session did not explain the source requirement")
cli_step <- list(
  id = "cli-sort",
  kind = "sortRows",
  params = list(rules = list(list(column = columns$id, direction = "asc", nulls = "last")))
)
cli_revision <- apply_r_steps(cli_send, cli_session_id, 0L, list(cli_step), page)
cli_code <- generate_r_runnable(cli_send, cli_session_id, cli_revision, "cli")
cli_script <- file.path(root, "cli folder with spaces", "run script.R")
writeLines(cli_code, cli_script, useBytes = TRUE)
cli_output_dir <- file.path(root, "cli output folder with spaces")
dir.create(cli_output_dir, recursive = TRUE)

missing_args <- run_rscript(cli_script)
assert_true(missing_args$status != 0L, "Runnable script accepted no CLI arguments")
assert_true(grepl("Usage: Rscript script.R <input_path> <output_path>", missing_args$output, fixed = TRUE),
  "Runnable script did not print its CLI usage")

one_arg <- run_rscript(cli_script, cli_source)
assert_true(one_arg$status != 0L, "Runnable script accepted one CLI argument")

bad_extension <- run_rscript(cli_script, c(cli_source, file.path(cli_output_dir, "result.txt")))
assert_true(bad_extension$status != 0L, "Runnable script accepted an unsupported output extension")
assert_true(grepl("output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, .ipc, or .rds", bad_extension$output, fixed = TRUE),
  "Runnable script did not reject unsupported output extensions")
assert_true(!file.exists(file.path(cli_output_dir, "result.txt")), "Rejected extension created an output file")

source_before <- readBin(cli_source, "raw", n = file.size(cli_source))
same_path <- run_rscript(cli_script, c(cli_source, cli_source))
assert_true(same_path$status != 0L, "Runnable script allowed overwriting its input")
assert_true(grepl("output_path must differ from input_path", same_path$output, fixed = TRUE),
  "Runnable script did not reject the same input and output path")
normalized_same <- run_rscript(cli_script, c(cli_source, file.path(dirname(cli_source), ".", basename(cli_source))))
assert_true(normalized_same$status != 0L, "Runnable script allowed a normalized input overwrite")
assert_true(grepl("output_path must differ from input_path", normalized_same$output, fixed = TRUE),
  "Runnable script did not reject a normalized input overwrite")
assert_identical(readBin(cli_source, "raw", n = file.size(cli_source)), source_before,
  "Runnable script modified its input after refusing overwrite")

unsupported_input <- file.path(dirname(cli_source), "unsupported input.txt")
writeBin(source_before, unsupported_input)
unsupported <- run_rscript(cli_script, c(unsupported_input, file.path(cli_output_dir, "unsupported.csv")))
assert_true(unsupported$status != 0L, "Runnable script accepted an unsupported input extension")
assert_true(grepl("Unsupported input file extension: .txt", unsupported$output, fixed = TRUE),
  "Runnable script did not report its unsupported input extension")
assert_identical(readBin(unsupported_input, "raw", n = file.size(unsupported_input)), source_before,
  "Runnable script modified its unsupported input")

empty_session_id <- "22222222-2222-4222-8222-000000000204"
open_file_session(cli_send, empty_session_id, "base", page)
no_steps <- cli_send("generateRunnableScript", list(sessionId = empty_session_id, revision = 0L))
assert_identical(no_steps$kind, "error", "Runnable script generation accepted an empty plan")
assert_identical(no_steps$code, "invalid_request", "Empty runnable plan changed its error code")
assert_true(grepl("Add a cleaning step", no_steps$message, fixed = TRUE),
  "Empty runnable plan did not explain the missing step")
cli_send("closeSession", list(sessionId = empty_session_id))
stale <- cli_send("generateRunnableScript", list(sessionId = cli_session_id, revision = cli_revision + 1L))
assert_identical(stale$kind, "error", "Runnable script generation accepted a stale revision")
assert_identical(stale$code, "stale_revision", "Stale runnable script revision changed its error code")

draft_session_id <- "22222222-2222-4222-8222-000000000202"
draft_setup <- make_file_agent(cli_file_source)
draft_agent <- draft_setup$agent
draft_send <- function(kind, payload) dispatch_with(draft_agent, kind, payload)
draft_opened <- open_file_session(draft_send, draft_session_id, "base", page)
draft_columns <- schema_by_name(draft_opened$page$schema)
draft_step <- list(
  id = "draft-sort",
  kind = "sortRows",
  params = list(rules = list(list(column = draft_columns$id, direction = "asc", nulls = "last")))
)
draft_preview <- draft_send("previewStep", list(
  sessionId = draft_session_id,
  revision = 0L,
  step = draft_step,
  page = page
))
assert_identical(draft_preview$kind, "stepPreview", "Runnable draft guard fixture did not preview")
draft_error <- draft_send("generateRunnableScript", list(
  sessionId = draft_session_id,
  revision = as.integer(draft_preview$revision)
))
assert_identical(draft_error$kind, "error", "Runnable script generation accepted an active draft")
assert_identical(draft_error$code, "invalid_request", "Active draft runnable error changed its code")
assert_true(grepl("Apply or discard", draft_error$message, fixed = TRUE),
  "Active draft runnable error did not mention Apply or discard")
draft_agent$dispose()

notebook_environment <- new.env(parent = baseenv())
notebook_environment$frame <- data.frame(id = c(2L, 1L), value = c(10L, 5L))
notebook_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, notebook_environment)
notebook_send <- function(kind, payload) dispatch_with(notebook_agent, kind, payload)
notebook_session_id <- "22222222-2222-4222-8222-000000000203"
notebook_opened <- notebook_send("openSession", list(
  sessionId = notebook_session_id,
  variableName = "frame",
  library = "base",
  page = page
))
assert_identical(notebook_opened$kind, "page", "Runnable notebook guard fixture did not open")
notebook_columns <- schema_by_name(notebook_opened$page$schema)
notebook_revision <- apply_r_steps(
  notebook_send,
  notebook_session_id,
  0L,
  list(list(
    id = "notebook-sort",
    kind = "sortRows",
    params = list(rules = list(list(column = notebook_columns$id, direction = "asc", nulls = "last")))
  )),
  page
)
unsupported_source <- notebook_send("generateRunnableScript", list(
  sessionId = notebook_session_id,
  revision = as.integer(notebook_revision)
))
assert_identical(unsupported_source$kind, "error", "Runnable script generation accepted a live R source")
assert_identical(unsupported_source$code, "unsupported_source", "Live R runnable source changed its error code")
assert_true(grepl("require a file source", unsupported_source$message, fixed = TRUE),
  "Live R runnable source did not explain its file-source requirement")
notebook_agent$dispose()

cli_send("closeSession", list(sessionId = cli_session_id))
cli_agent$dispose()
unlink(root, recursive = TRUE, force = TRUE)
cat("ALL R runnable script contract tests PASSED!\n")
