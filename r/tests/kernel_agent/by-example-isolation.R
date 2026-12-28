integer64_character <- get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)

by_example_utf8_locale_child <- function(frame_contract_path, kernel_exports_path, kernel_agent_path) {
  sys.source(frame_contract_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_exports_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_agent_path, envir = .GlobalEnv, keep.source = FALSE)
  if (!requireNamespace("jsonlite", quietly = TRUE)) {
    stop("the by-example UTF-8 locale child requires jsonlite", call. = FALSE)
  }
  assert_child <- function(condition, message) {
    if (!isTRUE(condition)) stop(message, call. = FALSE)
  }
  unmarked_utf8 <- rawToChar(as.raw(c(0xc3L, 0xa9L, 0x78L)))
  unmarked_regex <- rawToChar(as.raw(c(0x78L, 0xd9L, 0xa1L, 0x79L)))
  assert_child(identical(Encoding(unmarked_utf8), "unknown"), "the UTF-8 locale fixture gained an encoding mark")
  expected_utf8 <- unmarked_utf8
  Encoding(expected_utf8) <- "UTF-8"
  expected_slice <- rawToChar(as.raw(c(0xc3L, 0xa9L)))
  Encoding(expected_slice) <- "UTF-8"
  expected_regex <- rawToChar(as.raw(c(0xd9L, 0xa1L)))
  Encoding(expected_regex) <- "UTF-8"
  source_frame <- structure(
    list(text = setNames(unmarked_utf8, unmarked_utf8), regex = unmarked_regex),
    names = c("text", "regex"),
    class = "data.frame",
    row.names = "utf8-row"
  )
  source_before <- serialize(source_frame, NULL, version = 3L)

  evaluator_environment <- environment(openwrangler_r_kernel_agent$new_agent)
  evaluator <- get("generated_by_example_evaluate", envir = evaluator_environment, inherits = FALSE)
  bound_program <- list(
    kind = "column",
    column = list(id = "r:c:0", name = "text"),
    `_owSourceIndex` = 1L,
    `_owSourceKind` = "character",
    `_owResultType` = "character"
  )
  evaluated <- evaluator(bound_program, list(base::.subset2(source_frame, 1L)))
  assert_child(
    identical(charToRaw(unname(evaluated)), charToRaw(expected_utf8)) &&
      identical(Encoding(unname(evaluated)), "UTF-8"),
    "the C-locale evaluator rejected or changed unmarked UTF-8"
  )
  slice_program <- list(
    kind = "slice",
    input = bound_program,
    start = 0L,
    stop = 1L,
    `_owResultType` = "character"
  )
  sliced <- evaluator(slice_program, list(base::.subset2(source_frame, 1L)))
  assert_child(
    identical(charToRaw(sliced), charToRaw(expected_slice)),
    "the C-locale evaluator sliced unmarked UTF-8 by bytes"
  )
  regex_program <- list(
    kind = "regexExtract",
    input = list(
      kind = "column",
      column = list(id = "r:c:1", name = "regex"),
      `_owSourceIndex` = 1L,
      `_owSourceKind` = "character",
      `_owResultType` = "character"
    ),
    pattern = "(\\d+)",
    group = 1L,
    `_owResultType` = "character"
  )
  extracted <- evaluator(regex_program, list(base::.subset2(source_frame, 2L)))
  assert_child(
    identical(charToRaw(extracted), charToRaw(expected_regex)),
    "the C-locale evaluator regex changed unmarked Unicode text"
  )

  source_environment <- new.env(parent = emptyenv())
  source_environment$by_example_utf8 <- source_frame
  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, source_environment)
  on.exit(agent$dispose(), add = TRUE)
  page <- list(
    rowOffset = 0L,
    rowLimit = 10L,
    columnOffset = 0L,
    columnLimit = 10L,
    view = list(filters = I(list()), sorts = I(list()))
  )
  dispatch <- function(kind, payload) {
    if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
    request <- jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = "acdcacdc-acdc-4cdc-8cdc-acdcacdcacdc",
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE,
      null = "null",
      na = "null",
      digits = 17L
    )
    jsonlite::fromJSON(agent$dispatch_json(as.character(request)), simplifyVector = FALSE)$response
  }
  opened <- dispatch(
    "openSession",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      variableName = "by_example_utf8",
      page = page
    )
  )
  assert_child(identical(opened$kind, "page"), "the C-locale UTF-8 source did not open")
  preview <- dispatch(
    "previewStep",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = 0L,
      step = list(
        id = "by-example-unmarked-utf8",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:0", name = "text"))),
          newColumn = "text copy",
          examples = I(list(
            list(inputs = I(list("alpha")), output = "alpha"),
            list(inputs = I(list("beta")), output = "beta")
          ))
        )
      ),
      page = page
    )
  )
  assert_child(identical(preview$kind, "stepPreview"), "the C-locale live UTF-8 copy did not preview")
  applied <- dispatch(
    "applyDraft",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = preview$revision,
      page = page
    )
  )
  slice_preview <- dispatch(
    "previewStep",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = applied$revision,
      step = list(
        id = "by-example-unmarked-utf8-slice",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:0", name = "text"))),
          newColumn = "slice copy",
          examples = I(list(
            list(inputs = I(list("ab")), output = "a"),
            list(inputs = I(list("cd")), output = "c")
          ))
        )
      ),
      page = page
    )
  )
  assert_child(identical(slice_preview$kind, "stepPreview"), "the C-locale live UTF-8 slice did not preview")
  slice_applied <- dispatch(
    "applyDraft",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = slice_preview$revision,
      page = page
    )
  )
  regex_example_one <- paste0("x", expected_regex, "y")
  regex_example_two <- paste0("long", rawToChar(as.raw(c(0xd9L, 0xa2L))), "z")
  Encoding(regex_example_two) <- "UTF-8"
  regex_output_two <- rawToChar(as.raw(c(0xd9L, 0xa2L)))
  Encoding(regex_output_two) <- "UTF-8"
  regex_preview <- dispatch(
    "previewStep",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = slice_applied$revision,
      step = list(
        id = "by-example-unmarked-utf8-regex",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:1", name = "regex"))),
          newColumn = "regex copy",
          examples = I(list(
            list(inputs = I(list(regex_example_one)), output = expected_regex),
            list(inputs = I(list(regex_example_two)), output = regex_output_two)
          ))
        )
      ),
      page = page
    )
  )
  assert_child(identical(regex_preview$kind, "stepPreview"), "the C-locale live UTF-8 regex did not preview")
  applied <- dispatch(
    "applyDraft",
    list(
      sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc",
      revision = regex_preview$revision,
      page = page
    )
  )
  generated_environment <- new.env(parent = baseenv())
  assign("by_example_utf8", unserialize(source_before), envir = generated_environment)
  eval(parse(text = applied$code), envir = generated_environment)
  generated <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  generated_copy <- base::.subset2(generated, 3L)
  generated_name <- base::.subset2(attr(generated_copy, "names", exact = TRUE), 1L)
  assert_child(
    identical(charToRaw(unname(generated_copy)), charToRaw(expected_utf8)) &&
      identical(Encoding(unname(generated_copy)), "UTF-8"),
    "the C-locale generated UTF-8 value diverged"
  )
  assert_child(
    identical(charToRaw(generated_name), charToRaw(expected_utf8)) &&
      identical(Encoding(generated_name), "UTF-8"),
    "the C-locale generated UTF-8 output name diverged"
  )
  assert_child(
    identical(charToRaw(base::.subset2(generated, 4L)), charToRaw(expected_slice)),
    "the C-locale generated UTF-8 slice diverged"
  )
  assert_child(
    identical(charToRaw(base::.subset2(generated, 5L)), charToRaw(expected_regex)),
    "the C-locale generated UTF-8 regex diverged"
  )
  assert_child(
    identical(serialize(source_environment$by_example_utf8, NULL, version = 3L), source_before) &&
      identical(
        serialize(get("by_example_utf8", envir = generated_environment), NULL, version = 3L),
        source_before
      ),
    "C-locale UTF-8 evaluation mutated its source"
  )
  invisible(dispatch("closeSession", list(sessionId = "abdcabdc-abdc-4bdc-8bdc-abdcabdcabdc")))
}

by_example_utf8_locale_script <- tempfile(fileext = ".R")
writeLines(
  c(
    "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
    "invisible(assert_no_warning({",
    "by_example_utf8_locale_child <-",
    deparse(by_example_utf8_locale_child, width.cutoff = 500L),
    paste0(
      "by_example_utf8_locale_child(",
      "commandArgs(trailingOnly = TRUE)[[1L]], ",
      "commandArgs(trailingOnly = TRUE)[[2L]], ",
      "commandArgs(trailingOnly = TRUE)[[3L]])"
    ),
    "}, \"By Example UTF-8 locale child\"))"
  ),
  by_example_utf8_locale_script,
  useBytes = TRUE
)
by_example_utf8_locale_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c(
    "--vanilla",
    by_example_utf8_locale_script,
    normalizePath("r/openwrangler_runtime/frame_contract.R"),
    normalizePath("r/openwrangler_runtime/kernel_exports.R"),
    normalizePath("r/openwrangler_runtime/kernel_agent.R")
  ),
  stdout = TRUE,
  stderr = TRUE,
  env = c("LC_ALL=C", "LANG=C", "LANGUAGE=C")
)
by_example_utf8_locale_status <- attr(by_example_utf8_locale_output, "status", exact = TRUE)
if (!is.null(by_example_utf8_locale_status) && by_example_utf8_locale_status != 0L) {
  stop(
    paste(c("by-example C-locale UTF-8 child failed", by_example_utf8_locale_output), collapse = "\n"),
    call. = FALSE
  )
}
unlink(by_example_utf8_locale_script)

# Cross every generated-evaluator chunk boundary while caller S3 methods are
# poisoned, then compare standalone attributes and source bytes with live work.
by_example_s3_isolation_child <- function(frame_contract_path, kernel_exports_path, kernel_agent_path) {
  sys.source(frame_contract_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_exports_path, envir = .GlobalEnv, keep.source = FALSE)
  sys.source(kernel_agent_path, envir = .GlobalEnv, keep.source = FALSE)
  if (!requireNamespace("bit64", quietly = TRUE) || !requireNamespace("jsonlite", quietly = TRUE)) {
    stop("the by-example S3-isolation child requires bit64 and jsonlite", call. = FALSE)
  }
  assert_child <- function(condition, message) {
    if (!isTRUE(condition)) stop(message, call. = FALSE)
  }
  assert_same <- function(actual, expected, message) {
    if (!identical(actual, expected)) stop(message, call. = FALSE)
  }
  safe_integer64_character <- get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)
  source_environment <- new.env(parent = emptyenv())
  row_count <- 2051L
  element_names <- sprintf("s3-%04d", seq_len(row_count))
  element_names[c(1024L, 1025L, 2048L, 2049L)] <- c(
    "chunk-one-last",
    NA_character_,
    "chunk-two-last",
    "chunk-three-first"
  )
  category <- ordered(
    rep(c("aLPHA", "bETA"), length.out = row_count),
    levels = c("unused", "aLPHA", "bETA")
  )
  attr(category, "levels") <- I(attr(category, "levels", exact = TRUE))
  names(category) <- element_names
  wide <- bit64::as.integer64(rep(c("9007199254740993", "-2"), length.out = row_count))
  names(wide) <- element_names
  day <- as.Date("2024-01-01") + ((seq_len(row_count) - 1L) %% 731L)
  names(day) <- element_names
  instant <- as.POSIXct("2024-01-01", tz = "UTC") + seq_len(row_count) - 1L
  names(instant) <- element_names
  elapsed <- as.difftime(seq_len(row_count), units = "mins")
  names(elapsed) <- element_names
  source_environment$by_example_s3 <- structure(
    list(category = category, wide = wide, day = day, instant = instant, elapsed = elapsed),
    names = c("category", "wide", "day", "instant", "elapsed"),
    class = "data.frame",
    row.names = c(NA_integer_, -row_count)
  )
  source_before_bytes <- serialize(source_environment$by_example_s3, NULL, version = 3L)
  source_before <- unserialize(source_before_bytes)
  integer64_input_names <- list()
  integer64_output_names <- list()
  instrumented_contract <- openwrangler_r_frame_contract
  real_by_example <- instrumented_contract$by_example_column_at
  instrumented_contract$by_example_column_at <- function(
    value,
    positions,
    expected_names,
    new_name,
    result_kind,
    evaluator,
    library = "base"
  ) {
    real_by_example(
      value,
      positions,
      expected_names,
      new_name,
      result_kind,
      function(columns) {
        output <- evaluator(columns)
        if (identical(new_name, "wide plus two")) {
          integer64_input_names[[length(integer64_input_names) + 1L]] <<-
            attr(base::.subset2(columns, 1L), "names", exact = TRUE)
          integer64_output_names[length(integer64_output_names) + 1L] <<-
            list(attr(output, "names", exact = TRUE))
        }
        output
      },
      library = library
    )
  }
  agent <- openwrangler_r_kernel_agent$new_agent(instrumented_contract, source_environment)
  on.exit(agent$dispose(), add = TRUE)
  page <- list(
    rowOffset = 0L,
    rowLimit = 100L,
    columnOffset = 0L,
    columnLimit = 1L,
    view = list(filters = I(list()), sorts = I(list()))
  )
  dispatch <- function(kind, payload) {
    if (identical(kind, "openSession") && !"library" %in% names(payload)) payload$library <- "base"
    request <- jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = "f1f1f1f1-f1f1-41f1-81f1-f1f1f1f1f1f1",
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE,
      null = "null",
      na = "null",
      digits = 17L
    )
    jsonlite::fromJSON(agent$dispatch_json(as.character(request)), simplifyVector = FALSE)$response
  }
  opened <- dispatch(
    "openSession",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      variableName = "by_example_s3",
      page = page
    )
  )
  assert_same(opened$kind, "page", "the by-example S3-isolation source did not open")

  poison_calls <- 0L
  poison <- function(...) {
    poison_calls <<- poison_calls + 1L
    calls <- tail(vapply(sys.calls(), function(call) paste(deparse(call, width.cutoff = 200L), collapse = " "), character(1L)), 12L)
    stop(paste(c("caller S3 poison ran", calls), collapse = " <- "), call. = FALSE)
  }
  assign("as.integer64", bit64::as.integer64, envir = .GlobalEnv)
  registerS3method("as.character", "factor", poison, envir = .GlobalEnv)
  registerS3method("as.character", "integer64", poison, envir = .GlobalEnv)
  registerS3method("as.double", "integer64", poison, envir = .GlobalEnv)
  registerS3method("as.integer64", "character", poison, envir = .GlobalEnv)
  registerS3method("[", "AsIs", poison, envir = .GlobalEnv)

  factor_preview <- dispatch(
    "previewStep",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = 0L,
      step = list(
        id = "by-example-s3-factor",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:0", name = "category"))),
          newColumn = "capitalized",
          examples = I(list(
            list(inputs = I(list("aLPHA")), output = "Alpha"),
            list(inputs = I(list("bETA")), output = "Beta")
          ))
        )
      ),
      page = page
    )
  )
  assert_same(
    factor_preview$kind,
    "stepPreview",
    paste0(
      "poisoned factor by-example did not preview",
      if (identical(factor_preview$kind, "error")) {
        sprintf(": %s: %s", factor_preview$code, factor_preview$message)
      } else {
        ""
      }
    )
  )
  factor_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = factor_preview$revision,
      page = page
    )
  )
  integer_preview <- dispatch(
    "previewStep",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = factor_apply$revision,
      step = list(
        id = "by-example-s3-integer64",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:1", name = "wide"))),
          newColumn = "wide plus two",
          examples = I(list(
            list(inputs = I(list(1L)), output = 3L),
            list(inputs = I(list(2L)), output = 4L)
          ))
        )
      ),
      page = page
    )
  )
  assert_same(
    integer_preview$kind,
    "stepPreview",
    paste0(
      "poisoned integer64 by-example did not preview",
      if (identical(integer_preview$kind, "error")) {
        sprintf(": %s: %s", integer_preview$code, integer_preview$message)
      } else {
        ""
      }
    )
  )
  assert_same(
    integer_preview$retainedStep$params$program$kind,
    "arithmetic",
    "the chunked integer64 examples selected the wrong program"
  )
  integer_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = integer_preview$revision,
      page = page
    )
  )
  date_preview <- dispatch(
    "previewStep",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = integer_apply$revision,
      step = list(
        id = "by-example-s3-date",
        kind = "byExample",
        params = list(
          sourceColumns = I(list(list(id = "r:c:2", name = "day"))),
          newColumn = "formatted day",
          examples = I(list(
            list(inputs = I(list("2024-01-02")), output = "02/01/2024"),
            list(inputs = I(list("2025-12-31")), output = "31/12/2025")
          ))
        )
      ),
      page = page
    )
  )
  assert_same(
    date_preview$kind,
    "stepPreview",
    paste0(
      "poisoned Date by-example did not preview",
      if (identical(date_preview$kind, "error")) {
        sprintf(": %s: %s", date_preview$code, date_preview$message)
      } else {
        ""
      }
    )
  )
  assert_same(
    date_preview$retainedStep$params$program$kind,
    "datetimeFormat",
    "the chunked Date examples selected the wrong program"
  )
  date_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
      revision = date_preview$revision,
      page = page
    )
  )
  direct_specs <- list(
    list(position = 1L, name = "category", kind = "factor", inputs = list("aLPHA", "bETA")),
    list(position = 3L, name = "day", kind = "date", inputs = list("2024-01-01", "2024-01-02")),
    list(
      position = 4L,
      name = "instant",
      kind = "datetime",
      inputs = list("2024-01-01T00:00:00Z", "2024-01-01T00:00:01Z")
    ),
    list(position = 5L, name = "elapsed", kind = "difftime", inputs = list(1L, 2L))
  )
  direct_revision <- date_apply$revision
  applied <- NULL
  for (direct_index in seq_along(direct_specs)) {
    specification <- direct_specs[[direct_index]]
    direct_step <- list(
      id = sprintf("by-example-s3-direct-%d", direct_index),
      kind = "byExample",
      params = list(
        sourceColumns = I(list(list(
          id = sprintf("r:c:%d", specification$position - 1L),
          name = specification$name
        ))),
        newColumn = paste0(specification$name, " copy"),
        examples = I(lapply(specification$inputs, function(input) {
          list(inputs = I(list(input)), output = input)
        }))
      )
    )
    direct_preview <- dispatch(
      "previewStep",
      list(
        sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
        revision = direct_revision,
        step = direct_step,
        page = page
      )
    )
    assert_same(
      direct_preview$kind,
      "stepPreview",
      sprintf("poisoned direct %s by-example did not preview", specification$kind)
    )
    assert_same(
      direct_preview$retainedStep$params$program$kind,
      "column",
      sprintf("the direct %s examples selected the wrong program", specification$kind)
    )
    applied <- dispatch(
      "applyDraft",
      list(
        sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2",
        revision = direct_preview$revision,
        page = page
      )
    )
    direct_revision <- applied$revision
  }
  assert_child(!is.null(applied), "the chunked by-example plan did not apply")
  assert_child(
    length(integer64_input_names) >= 1L && length(integer64_output_names) == length(integer64_input_names),
    "live integer64 arithmetic did not capture every output-name decision"
  )
  assert_same(
    integer64_input_names[[length(integer64_input_names)]],
    element_names,
    "live integer64 arithmetic lost source names"
  )
  assert_child(
    is.null(integer64_output_names[[length(integer64_output_names)]]),
    "live integer64 arithmetic unexpectedly retained input names"
  )
  assert_child(
    !grepl("by_example_shortest_double_components|jsonlite::fromJSON", applied$code, perl = TRUE),
    "generated by-example code retained an unused runtime-only double helper"
  )
  assert_child(
    grepl("source_chunk <- function(source, indexes)", applied$code, fixed = TRUE) &&
      grepl("chunk <- base::.subset(base::unclass(source), indexes)", applied$code, fixed = TRUE) &&
      grepl("source_attributes$names <- base::.subset(source_names, indexes)", applied$code, fixed = TRUE) &&
      grepl(
        "result[present] <- base::.subset(levels, base::.subset(codes, present))",
        applied$code,
        fixed = TRUE
      ) &&
      !grepl("base::.subset(column, indexes)", applied$code, fixed = TRUE),
    "generated by-example code lost its dispatch-free attributed source slicing"
  )
  live_direct_expected <- source_before
  for (specification in direct_specs) {
    live_direct_expected <- openwrangler_r_frame_contract$by_example_column_at(
      live_direct_expected,
      specification$position,
      specification$name,
      paste0(specification$name, " copy"),
      specification$kind,
      function(columns) columns[[1L]]
    )
  }
  generated_environment <- new.env(parent = baseenv())
  assign("by_example_s3", unserialize(source_before_bytes), envir = generated_environment)
  eval(parse(text = applied$code), envir = generated_environment)
  generated <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_same(
    generated[["capitalized"]],
    rep(c("Alpha", "Beta"), length.out = row_count),
    "poisoned chunked generated factor text diverged"
  )
  assert_same(
    generated[["formatted day"]],
    unname(base::format.Date(day, format = "%d/%m/%Y")),
    "chunked generated Date formatting diverged"
  )
  assert_same(
    unname(safe_integer64_character(generated[["wide plus two"]])),
    rep(c("9007199254740995", "0"), length.out = row_count),
    "poisoned chunked generated exact integer64 arithmetic diverged"
  )
  assert_same(
    attr(generated[["wide plus two"]], "names", exact = TRUE),
    NULL,
    "generated chunked integer64 arithmetic diverged from live output-name behavior"
  )
  boundary_positions <- c(1024L, 1025L, 2048L, 2049L, 2051L)
  for (specification in direct_specs) {
    output_name <- paste0(specification$name, " copy")
    assert_same(
      serialize(generated[[output_name]], NULL, version = 3L),
      serialize(live_direct_expected[[output_name]], NULL, version = 3L),
      sprintf("chunked generated direct %s attributes diverged from live", specification$kind)
    )
    assert_same(
      base::.subset(base::attr(generated[[output_name]], "names", exact = TRUE), boundary_positions),
      base::.subset(element_names, boundary_positions),
      sprintf("chunked generated direct %s lost boundary names", specification$kind)
    )
  }
  assert_same(
    base::class(generated[["category copy"]]),
    c("ordered", "factor"),
    "chunked generated direct factor lost its ordered class"
  )
  assert_same(
    base::class(base::attr(generated[["category copy"]], "levels", exact = TRUE)),
    "AsIs",
    "chunked generated direct factor lost its safe nested level metadata"
  )
  assert_same(base::class(generated[["day copy"]]), "Date", "chunked generated direct Date lost its class")
  assert_same(
    base::attr(generated[["instant copy"]], "tzone", exact = TRUE),
    base::attr(instant, "tzone", exact = TRUE),
    "chunked generated direct POSIXct lost its timezone"
  )
  assert_same(
    base::attr(generated[["elapsed copy"]], "units", exact = TRUE),
    base::attr(elapsed, "units", exact = TRUE),
    "chunked generated direct difftime lost its units"
  )
  assert_same(
    serialize(source_environment$by_example_s3, NULL, version = 3L),
    source_before_bytes,
    "poisoned live chunked by-example mutated its source bytes"
  )
  assert_same(
    serialize(get("by_example_s3", envir = generated_environment, inherits = FALSE), NULL, version = 3L),
    source_before_bytes,
    "poisoned generated chunked by-example mutated its source bytes"
  )
  assert_same(poison_calls, 0L, "by-example evaluation dispatched through caller S3 methods")
  invisible(dispatch("closeSession", list(sessionId = "f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2")))
}

by_example_s3_script <- tempfile(fileext = ".R")
writeLines(
  c(
    "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
    "invisible(assert_no_warning({",
    "by_example_s3_isolation_child <-",
    deparse(by_example_s3_isolation_child, width.cutoff = 500L),
    paste0(
      "by_example_s3_isolation_child(",
      "commandArgs(trailingOnly = TRUE)[[1L]], ",
      "commandArgs(trailingOnly = TRUE)[[2L]], ",
      "commandArgs(trailingOnly = TRUE)[[3L]])"
    ),
    "}, \"By Example S3-isolation child\"))"
  ),
  by_example_s3_script,
  useBytes = TRUE
)
by_example_s3_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c(
    "--vanilla",
    by_example_s3_script,
    normalizePath("r/openwrangler_runtime/frame_contract.R"),
    normalizePath("r/openwrangler_runtime/kernel_exports.R"),
    normalizePath("r/openwrangler_runtime/kernel_agent.R")
  ),
  stdout = TRUE,
  stderr = TRUE
)
by_example_s3_status <- attr(by_example_s3_output, "status", exact = TRUE)
if (!is.null(by_example_s3_status) && by_example_s3_status != 0L) {
  stop(paste(c("by-example S3-isolation child failed", by_example_s3_output), collapse = "\n"), call. = FALSE)
}
unlink(by_example_s3_script)

# Strict decode/binding failures remain atomic and reject every private,
# stale, colliding, malformed, or over-budget public shape.
source_environment$by_example_adversarial <- as.data.frame(
  setNames(
    replicate(17L, c("alpha", "beta"), simplify = FALSE),
    sprintf("source_%02d", seq_len(17L))
  ),
  optional = TRUE,
  stringsAsFactors = FALSE
)
by_example_adversarial_before <- unserialize(serialize(
  source_environment$by_example_adversarial,
  NULL,
  version = 3L
))
by_example_adversarial_session <- "a7a7a7a7-a7a7-47a7-87a7-a7a7a7a7a7a7"
adversarial_open <- dispatch(
  "openSession",
  list(
    sessionId = by_example_adversarial_session,
    variableName = "by_example_adversarial",
    page = page_window()
  )
)
assert_identical(adversarial_open$kind, "page", "the adversarial by-example session did not open")
expect_adversarial_failure <- function(step, label, expected_code = "invalid_request", revision = 0L) {
  response <- dispatch(
    "previewStep",
    list(
      sessionId = by_example_adversarial_session,
      revision = revision,
      step = step,
      page = page_window()
    )
  )
  assert_identical(response$kind, "error", sprintf("R by-example accepted %s", label))
  assert_identical(response$code, expected_code, sprintf("R by-example normalized %s incorrectly", label))
  assert_identical(
    source_environment$by_example_adversarial,
    by_example_adversarial_before,
    sprintf("failed R by-example %s mutated its source", label)
  )
  invisible(response)
}

too_many_sources <- adversarial_valid_step("by-example-too-many-sources", "too many sources")
too_many_sources$params$sourceColumns <- I(lapply(seq_len(17L), adversarial_reference))
too_many_sources$params$examples <- I(list(
  list(inputs = I(as.list(rep.int("alpha", 17L))), output = "fixed"),
  list(inputs = I(as.list(rep.int("beta", 17L))), output = "fixed")
))
expect_adversarial_failure(too_many_sources, "17 source columns")

too_many_examples <- adversarial_valid_step("by-example-too-many-examples", "too many examples")
too_many_examples$params$examples <- I(lapply(seq_len(65L), function(index) {
  list(inputs = I(list(sprintf("input-%d", index))), output = "fixed")
}))
expect_adversarial_failure(too_many_examples, "65 examples")

repeated_source <- adversarial_valid_step("by-example-repeated-source", "repeated source")
repeated_source$params$sourceColumns <- I(list(adversarial_reference(1L), adversarial_reference(1L)))
repeated_source$params$examples <- I(list(
  list(inputs = I(list("alpha", "alpha")), output = "fixed"),
  list(inputs = I(list("beta", "beta")), output = "fixed")
))
expect_adversarial_failure(repeated_source, "a repeated source identity")

named_inputs <- adversarial_valid_step("by-example-named-inputs", "named inputs")
named_inputs$params$examples[[1L]]$inputs <- list(source_01 = "alpha")
expect_adversarial_failure(named_inputs, "name-keyed example inputs")

stale_source <- adversarial_valid_step("by-example-stale", "stale output")
stale_source$params$sourceColumns[[1L]]$name <- "renamed_source"
expect_adversarial_failure(stale_source, "a stale source name", expected_code = "stale_column")

collision_step <- adversarial_valid_step("by-example-collision", "source_01")
expect_adversarial_failure(collision_step, "an output-name collision")
private_name_step <- adversarial_valid_step(
  "by-example-private-name",
  "__OPEN_WRANGLER_INTERNAL_ROW_ID_forbidden"
)
expect_adversarial_failure(private_name_step, "a private output name")

unsafe_example <- adversarial_valid_step("by-example-unsafe-example", "unsafe example")
unsafe_example$params$examples[[1L]]$inputs[[1L]] <- 9007199254740992
expect_adversarial_failure(unsafe_example, "an unsafe whole example input")
unsafe_output <- adversarial_valid_step("by-example-unsafe-output", "unsafe output")
unsafe_output$params$examples[[1L]]$output <- 9007199254740992
expect_adversarial_failure(unsafe_output, "an unsafe whole example output")

private_program <- adversarial_valid_step("by-example-private-program", "private program")
private_program$params$program <- list(
  kind = "column",
  column = adversarial_reference(1L),
  `_owSourceIndex` = 1L
)
expect_adversarial_failure(private_program, "private bound program metadata")
unsafe_program <- adversarial_valid_step("by-example-unsafe-program", "unsafe program")
unsafe_program$params$program <- list(kind = "literal", value = 9007199254740992)
expect_adversarial_failure(unsafe_program, "an unsafe whole program literal")

concat_overflow <- adversarial_valid_step("by-example-concat-overflow", "concat overflow")
concat_overflow$params$program <- list(
  kind = "concat",
  parts = I(replicate(65L, list(kind = "literal", value = "x"), simplify = FALSE))
)
expect_adversarial_failure(concat_overflow, "65 concat parts")

deep_program <- list(kind = "column", column = adversarial_reference(1L))
for (depth in seq_len(65L)) {
  deep_program <- list(kind = "case", style = "lower", input = deep_program)
}
depth_overflow <- adversarial_valid_step("by-example-depth-overflow", "depth overflow")
depth_overflow$params$program <- deep_program
expect_adversarial_failure(depth_overflow, "a depth-65 AST")

node_program <- list(kind = "column", column = adversarial_reference(1L))
for (level in seq_len(8L)) {
  node_program <- list(kind = "concat", parts = I(list(node_program, node_program)))
}
node_overflow <- adversarial_valid_step("by-example-node-overflow", "node overflow")
node_overflow$params$program <- node_program
expect_adversarial_failure(node_overflow, "more than 256 AST nodes")

oversized_string <- adversarial_valid_step("by-example-string-overflow", "string overflow")
oversized_string$params$examples[[1L]]$output <- paste0(rep.int("x", 8193L), collapse = "")
expect_adversarial_failure(oversized_string, "an 8193-byte string")

total_text_overflow <- adversarial_valid_step("by-example-text-overflow", "text overflow")
total_text_overflow$params$examples <- I(lapply(seq_len(9L), function(index) {
  list(
    inputs = I(list(sprintf("input-%d", index))),
    output = paste0(rep.int(as.character(index), 8000L), collapse = "")
  )
}))
expect_adversarial_failure(total_text_overflow, "more than 64 KiB of request text")

too_many_warnings <- adversarial_valid_step("by-example-warning-overflow", "warning overflow")
too_many_warnings$params$warnings <- I(as.list(sprintf("warning-%d", seq_len(65L))))
too_many_warnings$params$candidateCount <- 1L
expect_adversarial_failure(too_many_warnings, "65 warnings")

adversarial_revision <- 0L
valid_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = adversarial_valid_step(),
    page = page_window()
  )
)
assert_identical(valid_preview$kind, "stepPreview", "the valid adversarial control did not preview")
valid_discard <- dispatch(
  "discardDraft",
  list(sessionId = by_example_adversarial_session, revision = valid_preview$revision, page = page_window())
)
adversarial_revision <- valid_discard$revision

large_metadata_step <- valid_preview$retainedStep
large_metadata_step$id <- "by-example-large-metadata"
large_metadata_step$params$newColumn <- "large metadata"
large_metadata_step$params$candidateCount <- 3000000000
large_metadata_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = large_metadata_step,
    page = page_window()
  )
)
assert_identical(large_metadata_preview$kind, "stepPreview", "R rejected positive safe candidateCount metadata")
assert_identical(
  large_metadata_preview$retainedStep$params$candidateCount,
  1L,
  "R did not recompute untrusted candidateCount metadata"
)
large_metadata_discard <- dispatch(
  "discardDraft",
  list(sessionId = by_example_adversarial_session, revision = large_metadata_preview$revision, page = page_window())
)
adversarial_revision <- large_metadata_discard$revision

max_safe_step <- adversarial_valid_step("by-example-max-safe", "max safe")
max_safe_step$params$examples <- I(list(
  list(inputs = I(list("alpha")), output = 9007199254740991),
  list(inputs = I(list("beta")), output = 9007199254740991)
))
max_safe_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = max_safe_step,
    page = page_window()
  )
)
assert_identical(max_safe_preview$kind, "stepPreview", "R rejected Number.MAX_SAFE_INTEGER")
assert_identical(
  tail(max_safe_preview$page$schema, 1L)[[1L]]$rawType,
  "integer64",
  "R did not bind Number.MAX_SAFE_INTEGER as integer64"
)
max_safe_discard <- dispatch(
  "discardDraft",
  list(sessionId = by_example_adversarial_session, revision = max_safe_preview$revision, page = page_window())
)
adversarial_revision <- max_safe_discard$revision

program_null_step <- adversarial_valid_step("by-example-program-null", "program null")
program_null_step$params["program"] <- list(NULL)
assert_identical(
  "program" %in% names(program_null_step$params),
  TRUE,
  "the explicit-null program fixture accidentally omitted its field"
)
program_null_request_id <- "b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6"
program_null_request <- as.character(jsonlite::toJSON(
  list(
    protocolVersion = openwrangler_r_kernel_agent$protocol_version,
    requestId = program_null_request_id,
    priority = "interactive",
    request = list(
      kind = "previewStep",
      sessionId = by_example_adversarial_session,
      revision = adversarial_revision,
      step = program_null_step,
      page = page_window()
    )
  ),
  auto_unbox = TRUE,
  null = "null",
  na = "null",
  digits = 17L
))
by_example_assert(
  grepl('"program":null', program_null_request, fixed = TRUE),
  "the explicit-null program fixture did not reach the raw R protocol"
)
program_null_envelope <- jsonlite::fromJSON(
  agent$dispatch_json(program_null_request),
  simplifyVector = FALSE
)
program_null_response <- program_null_envelope$response
assert_identical(program_null_response$kind, "error", "R accepted params.program: null")
assert_identical(
  program_null_response$code,
  "invalid_request",
  "R normalized params.program: null incorrectly"
)
assert_identical(
  program_null_envelope$requestId,
  program_null_request_id,
  "R lost request correlation while rejecting params.program: null"
)
assert_identical(
  serialize(source_environment$by_example_adversarial, NULL, version = 3L),
  serialize(by_example_adversarial_before, NULL, version = 3L),
  "rejecting params.program: null mutated the source"
)
program_null_retry_step <- adversarial_valid_step(
  "by-example-program-null-retry",
  "program null retry"
)
program_null_retry <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = program_null_retry_step,
    page = page_window()
  )
)
assert_identical(
  program_null_retry$kind,
  "stepPreview",
  "rejecting params.program: null left a hidden draft"
)
program_null_retry_discard <- dispatch(
  "discardDraft",
  list(
    sessionId = by_example_adversarial_session,
    revision = program_null_retry$revision,
    page = page_window()
  )
)
adversarial_revision <- program_null_retry_discard$revision
assert_identical(
  serialize(source_environment$by_example_adversarial, NULL, version = 3L),
  serialize(by_example_adversarial_before, NULL, version = 3L),
  "the valid retry after params.program: null mutated the source"
)

negative_zero_step <- adversarial_valid_step("by-example-negative-zero", "negative zero")
negative_zero_step$params$examples[[1L]]$output <- 0L
negative_zero_step$params$examples[[2L]]$output <- 0L
negative_zero_request <- jsonlite::toJSON(
  list(
    protocolVersion = openwrangler_r_kernel_agent$protocol_version,
    requestId = "b8b8b8b8-b8b8-48b8-88b8-b8b8b8b8b8b8",
    priority = "interactive",
    request = list(
      kind = "previewStep",
      sessionId = by_example_adversarial_session,
      revision = adversarial_revision,
      step = negative_zero_step,
      page = page_window()
    )
  ),
  auto_unbox = TRUE,
  null = "null",
  na = "null",
  digits = 17L
)
negative_zero_request <- as.character(negative_zero_request)
for (negative_zero_token in c("-0", "-0.0", "-0e0", "-0.000e+9")) {
  raw_negative_zero_request <- sub(
    '"output":0',
    paste0('"output":', negative_zero_token),
    negative_zero_request,
    fixed = TRUE
  )
  negative_zero_response <- jsonlite::fromJSON(
    agent$dispatch_json(raw_negative_zero_request),
    simplifyVector = FALSE
  )$response
  assert_identical(
    negative_zero_response$kind,
    "error",
    sprintf("R accepted a non-portable %s example", negative_zero_token)
  )
  assert_identical(
    negative_zero_response$code,
    "invalid_request",
    sprintf("R normalized a non-portable %s example incorrectly", negative_zero_token)
  )
}
escaped_negative_zero_request <- sub(
  '"output":0',
  '"output":-0',
  negative_zero_request,
  fixed = TRUE
)
escaped_negative_zero_request <- sub(
  '"requestId":"b',
  '"requestId":"\\u0062',
  escaped_negative_zero_request,
  fixed = TRUE
)
escaped_negative_zero_envelope <- jsonlite::fromJSON(
  agent$dispatch_json(escaped_negative_zero_request),
  simplifyVector = FALSE
)
escaped_negative_zero_response <- escaped_negative_zero_envelope$response
assert_identical(
  escaped_negative_zero_envelope$requestId,
  "b8b8b8b8-b8b8-48b8-88b8-b8b8b8b8b8b8",
  "R lost an escaped request ID while rejecting raw negative zero"
)

negative_exponent_request <- gsub(
  '"output":0',
  '"output":1e-0',
  negative_zero_request,
  fixed = TRUE
)
negative_exponent_response <- jsonlite::fromJSON(
  agent$dispatch_json(negative_exponent_request),
  simplifyVector = FALSE
)$response
assert_identical(
  negative_exponent_response$kind,
  "stepPreview",
  "the raw negative-zero scanner rejected an exponent minus sign"
)
negative_exponent_discard <- dispatch(
  "discardDraft",
  list(
    sessionId = by_example_adversarial_session,
    revision = negative_exponent_response$revision,
    page = page_window()
  )
)
adversarial_revision <- negative_exponent_discard$revision

negative_zero_string_step <- adversarial_valid_step(
  "by-example-negative-zero-string",
  "literal -0 string"
)
negative_zero_string_step$params$examples[[1L]]$output <- "escaped \"-0\" text"
negative_zero_string_step$params$examples[[2L]]$output <- "escaped \"-0\" text"
negative_zero_string_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = negative_zero_string_step,
    page = page_window()
  )
)
assert_identical(
  negative_zero_string_preview$kind,
  "stepPreview",
  "the raw negative-zero scanner inspected JSON string contents"
)
negative_zero_string_discard <- dispatch(
  "discardDraft",
  list(
    sessionId = by_example_adversarial_session,
    revision = negative_zero_string_preview$revision,
    page = page_window()
  )
)
adversarial_revision <- negative_zero_string_discard$revision

structural_negative_zero_cases <- list(
  list(
    request_id = "c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1",
    field = "start",
    label = "slice start",
    program = list(
      kind = "slice",
      input = list(kind = "column", column = adversarial_reference(1L)),
      start = 0L,
      stop = 1L
    )
  ),
  list(
    request_id = "c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2",
    field = "stop",
    label = "slice stop",
    program = list(
      kind = "slice",
      input = list(kind = "column", column = adversarial_reference(1L)),
      start = 0L,
      stop = 0L
    )
  ),
  list(
    request_id = "c3c3c3c3-c3c3-43c3-83c3-c3c3c3c3c3c3",
    field = "index",
    label = "split index",
    program = list(
      kind = "split",
      input = list(kind = "column", column = adversarial_reference(1L)),
      delimiter = "p",
      index = 0L
    )
  ),
  list(
    request_id = "c4c4c4c4-c4c4-44c4-84c4-c4c4c4c4c4c4",
    field = "group",
    label = "regex-extract group",
    program = list(
      kind = "regexExtract",
      input = list(kind = "column", column = adversarial_reference(1L)),
      pattern = "(.*)",
      group = 0L
    )
  )
)
for (case in structural_negative_zero_cases) {
  step <- adversarial_valid_step(
    paste0("by-example-negative-zero-", case$field),
    paste0("negative zero ", case$field)
  )
  step$params$program <- case$program
  request <- as.character(jsonlite::toJSON(
    list(
      protocolVersion = openwrangler_r_kernel_agent$protocol_version,
      requestId = case$request_id,
      priority = "interactive",
      request = list(
        kind = "previewStep",
        sessionId = by_example_adversarial_session,
        revision = adversarial_revision,
        step = step,
        page = page_window()
      )
    ),
    auto_unbox = TRUE,
    null = "null",
    na = "null",
    digits = 17L
  ))
  marker <- sprintf('"%s":0', case$field)
  by_example_assert(
    grepl(marker, request, fixed = TRUE),
    sprintf("the raw %s negative-zero fixture lost its field", case$label)
  )
  request <- sub(marker, sprintf('"%s":-0.0', case$field), request, fixed = TRUE)
  response <- jsonlite::fromJSON(agent$dispatch_json(request), simplifyVector = FALSE)$response
  assert_identical(response$kind, "error", sprintf("R accepted negative zero for %s", case$label))
  assert_identical(
    response$code,
    "invalid_request",
    sprintf("R normalized negative zero for %s incorrectly", case$label)
  )
  assert_identical(
    source_environment$by_example_adversarial,
    by_example_adversarial_before,
    sprintf("negative zero for %s mutated the source", case$label)
  )
}

nul_step <- adversarial_valid_step("by-example-nul", "nul-safe")
nul_request <- jsonlite::toJSON(
  list(
    protocolVersion = openwrangler_r_kernel_agent$protocol_version,
    requestId = "b7b7b7b7-b7b7-47b7-87b7-b7b7b7b7b7b7",
    priority = "interactive",
    request = list(
      kind = "previewStep",
      sessionId = by_example_adversarial_session,
      revision = adversarial_revision,
      step = nul_step,
      page = page_window()
    )
  ),
  auto_unbox = TRUE,
  null = "null",
  na = "null",
  digits = 17L
)
nul_request <- sub(
  '"newColumn":"nul-safe"',
  paste0('"newColumn":"nul', "\\u0000", 'unsafe"'),
  as.character(nul_request),
  fixed = TRUE
)
nul_request <- sub(
  '"requestId":"b',
  '"requestId":"\\u0062',
  nul_request,
  fixed = TRUE
)
nul_envelope <- jsonlite::fromJSON(agent$dispatch_json(nul_request), simplifyVector = FALSE)
nul_response <- nul_envelope$response
assert_identical(nul_response$kind, "error", "R accepted a raw JSON U+0000 escape")
assert_identical(nul_response$code, "invalid_request", "R normalized a raw JSON U+0000 escape incorrectly")
assert_identical(
  nul_envelope$requestId,
  "b7b7b7b7-b7b7-47b7-87b7-b7b7b7b7b7b7",
  "R lost request correlation while rejecting raw JSON U+0000"
)
nul_retry <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_adversarial_session,
    revision = adversarial_revision,
    step = nul_step,
    page = page_window()
  )
)
assert_identical(nul_retry$kind, "stepPreview", "raw JSON U+0000 rejection left a hidden R draft")
invisible(dispatch(
  "discardDraft",
  list(sessionId = by_example_adversarial_session, revision = nul_retry$revision, page = page_window())
))
assert_identical(
  source_environment$by_example_adversarial,
  by_example_adversarial_before,
  "adversarial R by-example validation mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = by_example_adversarial_session)))

source_environment$by_example_overflow_safe <- data.frame(
  wide = bit64::as.integer64(c("1", "2")),
  check.names = FALSE
)
overflow_safe_before <- unserialize(serialize(source_environment$by_example_overflow_safe, NULL, version = 3L))
overflow_safe_session <- "c7c7c7c7-c7c7-47c7-87c7-c7c7c7c7c7c7"
assert_identical(
  dispatch(
    "openSession",
    list(sessionId = overflow_safe_session, variableName = "by_example_overflow_safe", page = page_window())
  )$kind,
  "page",
  "the exact-overflow control session did not open"
)
overflow_safe_step <- list(
  id = "by-example-overflow-step",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:0", name = "wide"))),
    newColumn = "wide plus one",
    examples = I(list(
      list(inputs = I(list(1L)), output = 2L),
      list(inputs = I(list(2L)), output = 3L)
    ))
  )
)
overflow_safe_preview <- dispatch(
  "previewStep",
  list(sessionId = overflow_safe_session, revision = 0L, step = overflow_safe_step, page = page_window())
)
assert_identical(overflow_safe_preview$kind, "stepPreview", "the exact-overflow control did not preview")
overflow_safe_apply <- dispatch(
  "applyDraft",
  list(sessionId = overflow_safe_session, revision = overflow_safe_preview$revision, page = page_window())
)
overflow_safe_environment <- new.env(parent = baseenv())
assign("by_example_overflow_safe", overflow_safe_before, envir = overflow_safe_environment)
eval(parse(text = overflow_safe_apply$code), envir = overflow_safe_environment)
assert_identical(
  integer64_character(get("open_wrangler_result", envir = overflow_safe_environment)$`wide plus one`),
  c("2", "3"),
  "generated exact-overflow control arithmetic diverged"
)
invisible(dispatch("closeSession", list(sessionId = overflow_safe_session)))

overflow_source <- data.frame(
  wide = bit64::as.integer64("9223372036854775807"),
  check.names = FALSE
)
source_environment$by_example_overflow_live <- overflow_source
overflow_source_before <- unserialize(serialize(overflow_source, NULL, version = 3L))
overflow_live_session <- "c8c8c8c8-c8c8-48c8-88c8-c8c8c8c8c8c8"
assert_identical(
  dispatch(
    "openSession",
    list(sessionId = overflow_live_session, variableName = "by_example_overflow_live", page = page_window())
  )$kind,
  "page",
  "the live exact-overflow session did not open"
)
overflow_live_step <- overflow_safe_preview$retainedStep
overflow_live_response <- dispatch(
  "previewStep",
  list(sessionId = overflow_live_session, revision = 0L, step = overflow_live_step, page = page_window())
)
assert_identical(overflow_live_response$kind, "error", "live exact by-example arithmetic silently overflowed")
assert_identical(
  source_environment$by_example_overflow_live,
  overflow_source_before,
  "failed live exact by-example arithmetic mutated its source"
)
overflow_live_retry <- dispatch(
  "previewStep",
  list(
    sessionId = overflow_live_session,
    revision = 0L,
    step = list(
      id = "by-example-overflow-retry",
      kind = "byExample",
      params = list(
        sourceColumns = I(list(list(id = "r:c:0", name = "wide"))),
        newColumn = "safe literal",
        examples = I(list(
          list(inputs = I(list(1L)), output = "ok"),
          list(inputs = I(list(2L)), output = "ok")
        ))
      )
    ),
    page = page_window()
  )
)
assert_identical(overflow_live_retry$kind, "stepPreview", "live exact overflow left a hidden draft")
invisible(dispatch(
  "discardDraft",
  list(sessionId = overflow_live_session, revision = overflow_live_retry$revision, page = page_window())
))
invisible(dispatch("closeSession", list(sessionId = overflow_live_session)))

overflow_generated_environment <- new.env(parent = baseenv())
assign("by_example_overflow_safe", overflow_source_before, envir = overflow_generated_environment)
generated_overflow_error <- tryCatch(
  {
    eval(parse(text = overflow_safe_apply$code), envir = overflow_generated_environment)
    NULL
  },
  error = function(error) error
)
by_example_assert(inherits(generated_overflow_error, "error"), "generated exact by-example arithmetic silently overflowed")
by_example_assert(
  !exists("open_wrangler_result", envir = overflow_generated_environment, inherits = FALSE),
  "generated exact by-example overflow published a partial result"
)
assert_identical(
  get("by_example_overflow_safe", envir = overflow_generated_environment, inherits = FALSE),
  overflow_source_before,
  "generated exact by-example overflow mutated its source"
)

source_environment$wide <- as.data.frame(
  setNames(replicate(256L, seq_len(401L), simplify = FALSE), sprintf("column_%03d", seq_len(256L))),
  optional = TRUE
)
oversized <- dispatch(
  "openSession",
  list(
    sessionId = third_session_id,
    variableName = "wide",
    page = page_window(row_limit = 401L, column_limit = 256L)
  )
)
assert_identical(oversized$kind, "error", "an oversized page was accepted")
assert_identical(oversized$code, "page_too_large", "the oversized-page diagnostic was not normalized")
assert_identical(oversized$recoverable, TRUE, "an oversized page was not marked recoverable")

missing_package_contract <- openwrangler_r_frame_contract
missing_package_contract$capture_live_frame <- function(source_reader) {
  stop(structure(
    list(message = "example package is required", call = NULL, code = "missing-package",
      requirements = list(list(packageName = "arrow", minimumVersion = "23.0.1.1",
        observedVersion = "22.0.0", namespaceAvailable = TRUE))),
    class = c("openwrangler_native_r_dependency_error", "openwrangler_r_frame_error", "error", "condition")
  ))
}

missing_package_agent <- openwrangler_r_kernel_agent$new_agent(missing_package_contract, source_environment)
missing_package <- dispatch_with(
  missing_package_agent,
  "openSession",
  list(sessionId = third_session_id, variableName = "frame", page = page_window())
)
assert_identical(missing_package$kind, "error", "a missing package was flattened")
assert_identical(missing_package$code, "missing_package", "the missing-package diagnostic was not normalized")
assert_identical(missing_package$recoverable, TRUE, "a missing package was not marked recoverable")
assert_identical(missing_package$requirements, list(list(packageName = "arrow", minimumVersion = "23.0.1.1",
  observedVersion = "22.0.0", namespaceAvailable = TRUE)), "the missing-package requirements were lost")
missing_package_agent$dispose()
agent$dispose()
