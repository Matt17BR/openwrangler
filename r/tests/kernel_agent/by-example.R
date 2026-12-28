# Native-R Transform by Example: deterministic synthesis, retained public IR,
# lifecycle replay, and standalone generated-code equivalence.
by_example_agent_environment <- environment(openwrangler_r_kernel_agent$new_agent)
by_example_scalar_text <- get("by_example_scalar_text", envir = by_example_agent_environment, inherits = FALSE)
by_example_double_text <- get("by_example_double_text", envir = by_example_agent_environment, inherits = FALSE)
by_example_program_key <- get("by_example_program_key", envir = by_example_agent_environment, inherits = FALSE)
by_example_decimal_digit_zeroes <- get(
  "by_example_decimal_digit_zeroes",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_decimal_digit_pattern <- get(
  "by_example_decimal_digit_pattern",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_datetime_parts <- get("by_example_datetime_parts", envir = by_example_agent_environment, inherits = FALSE)
by_example_format_datetime_parts <- get(
  "by_example_format_datetime_parts",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_regex_extract_scalar <- get(
  "by_example_regex_extract_scalar",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_evaluator <- get(
  "generated_by_example_evaluate",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_encoder <- get("encode_response", envir = by_example_agent_environment, inherits = FALSE)
by_example_synthesize <- get(
  "synthesize_by_example_program",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_candidate_literals_are_portable <- get(
  "by_example_candidate_literals_are_portable",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_json_has_negative_zero <- get(
  "json_has_negative_zero_number",
  envir = by_example_agent_environment,
  inherits = FALSE
)

for (raw_number in c("-0", "-0.0", "-0.000e+9", "-0E-999")) {
  by_example_assert(
    by_example_json_has_negative_zero(sprintf('{"value":%s}', raw_number)),
    sprintf("the raw JSON scanner missed negative zero %s", raw_number)
  )
}
for (raw_json in c(
  '{"value":-0.001e+9}',
  '{"value":1e-0}',
  '{"value":1e-01}',
  '{"value":10E-01}',
  '{"value":"-0"}',
  '{"value":"escaped \\\"-0\\\" text"}',
  '{"value":"even \\\\ backslashes -0"}',
  '{"value":"odd \\\\\\\" quote -0"}'
)) {
  by_example_assert(
    !by_example_json_has_negative_zero(raw_json),
    sprintf("the raw JSON scanner overreached into %s", raw_json)
  )
}

by_example_float_cases <- list(
  list(value = 1, expected = "1.0"),
  list(value = -0, expected = "-0.0"),
  list(value = 1e15, expected = "1000000000000000.0"),
  list(value = 1e16, expected = "1e+16"),
  list(value = 1e-4, expected = "0.0001"),
  list(value = 1e-5, expected = "1e-05"),
  list(value = 1e-6, expected = "1e-06"),
  list(value = 1e-7, expected = "1e-07"),
  list(value = 1.2345678901234567, expected = "1.2345678901234567"),
  list(
    value = jsonlite::fromJSON("-3.745100118582918e211", simplifyVector = FALSE),
    expected = "-3.745100118582918e+211"
  )
)
for (case in by_example_float_cases) {
  assert_identical(
    by_example_double_text(as.double(case$value), python = TRUE),
    case$expected,
    sprintf("R by-example finite-double text changed for %s", case$expected)
  )
}
assert_identical(by_example_scalar_text(4000000000), "4000000000", "a safe whole JSON double lost integer text semantics")
assert_identical(by_example_scalar_text(1e-7), "1e-07", "a fractional JSON double lost Python scalar text semantics")

unicode_key_program <- list(kind = "literal", value = paste0(intToUtf8(946L), intToUtf8(0x1f600L)))
assert_identical(
  by_example_program_key(unicode_key_program, ensure_ascii = TRUE, compact = FALSE),
  "{\"kind\": \"literal\", \"value\": \"\\u03b2\\ud83d\\ude00\"}",
  "R by-example ranking no longer matches Python sorted-key ASCII JSON"
)
assert_identical(
  by_example_program_key(unicode_key_program, ensure_ascii = FALSE, compact = TRUE),
  paste0("{\"kind\":\"literal\",\"value\":\"", intToUtf8(946L), intToUtf8(0x1f600L), "\"}"),
  "R by-example candidate de-duplication no longer matches Python compact Unicode JSON"
)

by_example_numeric_roundtrip <- list(
  0.1,
  0.30000000000000004,
  1.2345678901234567,
  1.0000000000000002,
  2147483648,
  1000000000000001,
  9007199254740991,
  .Machine$double.xmin,
  2^-1074
)
for (value in by_example_numeric_roundtrip) {
  encoded <- by_example_encoder(list(value = value))
  decoded <- jsonlite::fromJSON(encoded, simplifyVector = FALSE)$value
  by_example_assert(
    identical(as.double(decoded), as.double(value)),
    sprintf("transport v18 did not round-trip finite double %s", format(value, digits = 17L))
  )
}
for (warning_count in 0:2) {
  warnings <- I(as.list(sprintf("warning-%d", seq_len(warning_count))))
  decoded <- jsonlite::fromJSON(by_example_encoder(list(warnings = warnings)), simplifyVector = FALSE)
  assert_identical(
    decoded$warnings,
    as.list(sprintf("warning-%d", seq_len(warning_count))),
    sprintf("transport v18 did not retain a %d-element warnings array", warning_count)
  )
}

portable_ratio <- by_example_synthesize(
  list(list(id = "r:c:0", name = "number")),
  list(
    list(inputs = list(1e-16), output = 1L),
    list(inputs = list(2e-16), output = 2L)
  )
)
assert_identical(portable_ratio$program$kind, "arithmetic", "R safe-literal filtering changed the ratio AST")
assert_identical(portable_ratio$program$operator, "divide", "R retained an unsafe whole multiply literal")
assert_identical(portable_ratio$candidateCount, 1L, "R counted an unsafe whole candidate literal")
assert_identical(portable_ratio$warnings, list(), "R warned about a discarded unsafe candidate literal")
negative_portable_ratio <- by_example_synthesize(
  list(list(id = "r:c:0", name = "number")),
  list(
    list(inputs = list(1e-16), output = -1L),
    list(inputs = list(2e-16), output = -2L)
  )
)
assert_identical(
  negative_portable_ratio$candidateCount,
  1L,
  "R counted a negative unsafe whole candidate literal"
)
by_example_assert(
  by_example_candidate_literals_are_portable(list(kind = "literal", value = 9007199254740991)),
  "R rejected Number.MAX_SAFE_INTEGER as a candidate literal"
)
by_example_assert(
  !by_example_candidate_literals_are_portable(list(kind = "literal", value = 9007199254740992)),
  "R accepted Number.MAX_SAFE_INTEGER + 1 as a candidate literal"
)

decimal_digit_pattern <- by_example_decimal_digit_pattern()
by_example_assert(
  !grepl("\\d", decimal_digit_pattern, fixed = TRUE),
  "R by-example datetime still depends on the host PCRE Unicode property table"
)
decimal_digit_codepoints <- unlist(lapply(
  by_example_decimal_digit_zeroes(),
  function(zero) zero + 0:9
), use.names = FALSE)
assert_identical(
  length(by_example_decimal_digit_zeroes()),
  76L,
  "R by-example's explicit decimal-digit range count changed"
)
assert_identical(
  c(length(decimal_digit_codepoints), length(unique(decimal_digit_codepoints))),
  c(760L, 760L),
  "R by-example's explicit decimal-digit code points are incomplete or repeated"
)
by_example_assert(
  all(vapply(decimal_digit_codepoints, function(codepoint) {
    grepl(paste0("(*UTF)^", decimal_digit_pattern, "\\z"), intToUtf8(codepoint), perl = TRUE)
  }, logical(1L), USE.NAMES = FALSE)),
  "R by-example datetime's explicit decimal-digit class is incomplete"
)
decimal_digit_scalars <- vapply(decimal_digit_codepoints, intToUtf8, character(1L), USE.NAMES = FALSE)
assert_identical(
  vapply(decimal_digit_scalars, function(digit) {
    by_example_regex_extract_scalar(paste0("prefix", digit, "suffix"), "(\\d+)", 1L)
  }, character(1L), USE.NAMES = FALSE),
  decimal_digit_scalars,
  "R by-example canonical regex extraction does not cover all 760 Unicode decimal digits"
)
newest_decimal_year <- paste0(intToUtf8(0x1e5f1L + c(2L, 0L, 2L, 6L)), collapse = "")
by_example_assert(
  grepl(paste0("(*UTF)^", decimal_digit_pattern, "{4}\\z"), newest_decimal_year, perl = TRUE),
  "R by-example datetime delegated the newest supported digit block to host PCRE"
)
newest_decimal_run <- paste0(intToUtf8(0x1e5f1L + c(1L, 2L)), collapse = "")
assert_identical(
  by_example_regex_extract_scalar(paste0("prefix", newest_decimal_run, "suffix"), "(\\d+)", 1L),
  newest_decimal_run,
  "R by-example canonical regex extraction delegated Unicode decimal digits to host PCRE"
)
assert_identical(
  by_example_regex_extract_scalar("alpha-123", "([A-Za-z]+)", 1L),
  "alpha",
  "R by-example changed canonical ASCII alpha extraction semantics"
)
assert_identical(
  by_example_regex_extract_scalar("alpha123-omega", "([A-Za-z0-9]+)", 1L),
  "alpha123",
  "R by-example changed canonical ASCII alphanumeric extraction semantics"
)

datetime_parity_cases <- list(
  list("2   january   2024", "%d %B %Y", "2024-01-02"),
  list("2\tjanuary\t2024", "%d %B %Y", "2024-01-02"),
  list(
    paste0("2", intToUtf8(0x1cL), "January", intToUtf8(0x1cL), "2024"),
    "%d %B %Y",
    "2024-01-02"
  ),
  list("january  2,  2024", "%B %d, %Y", "2024-01-02"),
  list("january\t2,\t2024", "%B %d, %Y", "2024-01-02"),
  list(" 1/2/2024", "%d/%m/%Y", "2024-02-01"),
  list("01/ 2/2024", "%m/%d/%Y", "2024-01-02"),
  list("2024112", "%Y%m%d", "2024-11-02"),
  list("20241 2", "%Y%m%d", "2024-01-02"),
  list("202401 2", "%Y%m%d", "2024-01-02"),
  list("2024202", "%Y%m%d", "2024-02-02"),
  list("2024131", "%Y%m%d", "2024-01-31"),
  list("2024229", "%Y%m%d", "2024-02-29"),
  list("2٢/01/2024", "%d/%m/%Y", "2024-01-22"),
  list("2024012٢", "%Y%m%d", "2024-01-22"),
  list("٢٠٢٤", "%Y", "2024-01-01"),
  list("２０２５", "%Y", "2025-01-01"),
  list(newest_decimal_year, "%Y", "2026-01-01")
)
for (case in datetime_parity_cases) {
  actual <- by_example_format_datetime_parts(by_example_datetime_parts(case[[1L]], case[[2L]]), "%Y-%m-%d")
  assert_identical(actual, case[[3L]], sprintf("R by-example datetime parity changed for %s", case[[1L]]))
}
for (case in list(
  list("1/2/2024\n", "%d/%m/%Y"),
  list(" 02/2/2024", "%d/%m/%Y"),
  list(" 29 January 2024", "%d %B %Y"),
  list(paste0("01/", intToUtf8(0x0662L), "/2024"), "%d/%m/%Y"),
  list(paste0(intToUtf8(0x1e5fbL), "026"), "%Y")
)) {
  rejected <- tryCatch(
    {
      by_example_datetime_parts(case[[1L]], case[[2L]])
      FALSE
    },
    error = function(error) TRUE
  )
  by_example_assert(rejected, sprintf("R by-example datetime overaccepted %s", case[[1L]]))
}

source_environment$by_example_ast <- data.frame(
  identity = c("one", "two"),
  slice = c("aβc", "d😀f"),
  split = c("a--bb", "long--dd"),
  first = c("Ann", "Bo"),
  last = c("Lee", "Li"),
  regex = c("x١٢y", paste0("long", newest_decimal_run, "z")),
  replace = c("aa-old-zz", "bbbb-old-y"),
  case = c("AbC", "DeF"),
  capitalize = c("aLPHA", "bETA"),
  date = c("1/2/2024", "12/31/2025"),
  number = c(1L, 5L),
  decimal = c(1.5, 2.5),
  check.names = FALSE,
  row.names = c("example-a", "example-b")
)
by_example_ast_before <- serialize(source_environment$by_example_ast, NULL, version = 3L)
by_example_ast_session <- "bebebebe-bebe-4ebe-8ebe-bebebebebebe"
by_example_ast_open <- dispatch(
  "openSession",
  list(sessionId = by_example_ast_session, variableName = "by_example_ast", page = page_window())
)
assert_identical(by_example_ast_open$kind, "page", "the R by-example AST session did not open")

by_example_reference <- function(name) {
  position <- match(name, names(source_environment$by_example_ast))
  list(id = sprintf("r:c:%d", position - 1L), name = name)
}
by_example_step <- function(id, source_names, new_name, input_rows, outputs, program = NULL) {
  examples <- lapply(seq_along(outputs), function(index) {
    list(inputs = I(input_rows[[index]]), output = outputs[[index]])
  })
  params <- list(
    sourceColumns = I(lapply(source_names, by_example_reference)),
    newColumn = new_name,
    examples = I(examples)
  )
  if (!is.null(program)) params$program <- program
  list(id = id, kind = "byExample", params = params)
}

# Generated plans must size each by-example step from the frame produced by the
# immediately preceding step, not from the immutable source frame. Exercise all
# native operations that can reduce cardinality and retain the exact live frame
# so generated/live comparison includes dataframe, row-name, and column attrs.
assert_by_example_after_cardinality_change <- function(case) {
  case_environment <- new.env(parent = emptyenv())
  token <- ordered(
    c("beta", "alpha", NA_character_, "beta", "gamma", "alpha"),
    levels = c("alpha", "beta", "gamma")
  )
  source <- data.frame(
    token = token,
    value = c(1L, 2L, NA_integer_, 1L, 3L, 2L),
    row.names = paste0("source-row-", seq_len(6L)),
    check.names = FALSE
  )
  if (identical(case$flavor, "tibble")) {
    row.names(source) <- NULL
    source <- tibble::as_tibble(source, .name_repair = "minimal")
    attr(source[[1L]], "names") <- paste0("element-", seq_len(6L))
    assert_identical(
      attr(source[[1L]], "names", exact = TRUE),
      paste0("element-", seq_len(6L)),
      "the named-factor cardinality fixture lost its element names before dispatch"
    )
  }
  case_environment$cardinality_source <- source
  source_bytes <- serialize(case_environment$cardinality_source, NULL, version = 3L)
  live_result <- NULL
  live_formula_result <- NULL
  case_contract <- openwrangler_r_frame_contract
  case_by_example_column_at <- case_contract$by_example_column_at
  case_formula_column_at <- case_contract$formula_column_at
  case_contract$by_example_column_at <- function(...) {
    result <- case_by_example_column_at(...)
    live_result <<- unserialize(serialize(result, NULL, version = 3L))
    result
  }
  case_contract$formula_column_at <- function(...) {
    result <- case_formula_column_at(...)
    live_formula_result <<- unserialize(serialize(result, NULL, version = 3L))
    result
  }
  case_agent <- openwrangler_r_kernel_agent$new_agent(case_contract, case_environment)
  case_dispatch <- function(kind, payload) dispatch_with(case_agent, kind, payload)

  opened <- case_dispatch(
    "openSession",
    list(sessionId = case$session_id, variableName = "cardinality_source", page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("the %s composition session did not open", case$label))
  cardinality_preview <- case_dispatch(
    "previewStep",
    list(
      sessionId = case$session_id,
      revision = 0L,
      step = case$step,
      page = page_window()
    )
  )
  assert_identical(
    cardinality_preview$kind,
    "stepPreview",
    sprintf("the %s cardinality step did not preview", case$label)
  )
  cardinality_apply <- case_dispatch(
    "applyDraft",
    list(sessionId = case$session_id, revision = cardinality_preview$revision, page = page_window())
  )
  assert_identical(
    cardinality_apply$action,
    "apply",
    sprintf("the %s cardinality step did not apply", case$label)
  )

  by_example_id <- paste0(case$step$id, "-by-example")
  source_reference <- list(id = "r:c:0", name = "token")
  by_example_preview <- case_dispatch(
    "previewStep",
    list(
      sessionId = case$session_id,
      revision = cardinality_apply$revision,
      step = list(
        id = by_example_id,
        kind = "byExample",
        params = list(
          sourceColumns = I(list(source_reference)),
          newColumn = "token copy",
          examples = I(list(
            list(inputs = I(list("alpha")), output = "alpha"),
            list(inputs = I(list("beta")), output = "beta")
          ))
        )
      ),
      page = page_window()
    )
  )
  assert_identical(
    by_example_preview$kind,
    "stepPreview",
    sprintf("by-example after %s did not preview", case$label)
  )
  assert_identical(
    by_example_preview$retainedStep$params$program$kind,
    "column",
    sprintf("by-example after %s did not synthesize a direct column program", case$label)
  )
  assert_identical(
    by_example_preview$retainedStep$params$sourceColumns[[1L]],
    source_reference,
    sprintf("by-example after %s changed its stable source reference", case$label)
  )
  assert_identical(
    unlist(by_example_preview$page$page$columnIds, use.names = FALSE),
    c(case$result_ids, paste0("c:step:", by_example_id, ":0")),
    sprintf("by-example after %s returned unstable column identities", case$label)
  )
  assert_identical(
    by_example_preview$page$page$totalRows,
    case$row_count,
    sprintf("by-example after %s used the wrong live row count", case$label)
  )
  by_example_apply <- case_dispatch(
    "applyDraft",
    list(sessionId = case$session_id, revision = by_example_preview$revision, page = page_window())
  )
  assert_identical(
    by_example_apply$action,
    "apply",
    sprintf("by-example after %s did not apply", case$label)
  )
  if (is.null(live_result)) {
    stop(sprintf("by-example after %s did not execute against the live frame", case$label), call. = FALSE)
  }
  assert_identical(
    live_result[["token copy"]],
    live_result[["token"]],
    sprintf("live by-example after %s lost factor values, attrs, or names", case$label)
  )
  assert_identical(
    base::attr(live_result[["token copy"]], "names", exact = TRUE),
    case$output_names,
    sprintf("live by-example after %s did not retain the current element names", case$label)
  )

  generated_environment <- new.env(parent = baseenv())
  assign(
    "cardinality_source",
    unserialize(source_bytes),
    envir = generated_environment
  )
  eval(parse(text = by_example_apply$code), envir = generated_environment)
  generated <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_identical(
    serialize(generated, NULL, version = 3L),
    serialize(live_result, NULL, version = 3L),
    sprintf("generated by-example after %s diverged from the exact live frame", case$label)
  )
  assert_identical(
    generated[["token copy"]],
    generated[["token"]],
    sprintf("generated by-example after %s lost factor values, attrs, or names", case$label)
  )
  assert_identical(
    serialize(case_environment$cardinality_source, NULL, version = 3L),
    source_bytes,
    sprintf("live %s/by-example composition mutated its source", case$label)
  )
  assert_identical(
    serialize(get("cardinality_source", envir = generated_environment, inherits = FALSE), NULL, version = 3L),
    source_bytes,
    sprintf("generated %s/by-example composition mutated its source", case$label)
  )

  by_example_undo <- case_dispatch(
    "undoStep",
    list(sessionId = case$session_id, revision = by_example_apply$revision, page = page_window())
  )
  assert_identical(
    by_example_undo$action,
    "undo",
    sprintf("the %s composition could not restore its cardinality-only plan", case$label)
  )
  formula_id <- paste0(case$step$id, "-formula")
  formula_preview <- case_dispatch(
    "previewStep",
    list(
      sessionId = case$session_id,
      revision = by_example_undo$revision,
      step = list(
        id = formula_id,
        kind = "formula",
        params = list(
          leftColumn = case$formula_reference,
          operator = "add",
          newColumn = "value plus one",
          value = 1L
        )
      ),
      page = page_window()
    )
  )
  assert_identical(
    formula_preview$kind,
    "stepPreview",
    sprintf("Formula after %s did not preview", case$label)
  )
  assert_identical(
    unlist(formula_preview$page$page$columnIds, use.names = FALSE),
    c(case$result_ids, paste0("c:step:", formula_id, ":0")),
    sprintf("Formula after %s returned unstable column identities", case$label)
  )
  assert_identical(
    formula_preview$page$page$totalRows,
    case$row_count,
    sprintf("Formula after %s used the wrong live row count", case$label)
  )
  formula_apply <- case_dispatch(
    "applyDraft",
    list(sessionId = case$session_id, revision = formula_preview$revision, page = page_window())
  )
  assert_identical(
    formula_apply$action,
    "apply",
    sprintf("Formula after %s did not apply", case$label)
  )
  if (is.null(live_formula_result)) {
    stop(sprintf("Formula after %s did not execute against the live frame", case$label), call. = FALSE)
  }
  generated_formula_environment <- new.env(parent = baseenv())
  assign(
    "cardinality_source",
    unserialize(source_bytes),
    envir = generated_formula_environment
  )
  eval(parse(text = formula_apply$code), envir = generated_formula_environment)
  generated_formula <- get(
    "open_wrangler_result",
    envir = generated_formula_environment,
    inherits = FALSE
  )
  assert_identical(
    serialize(generated_formula, NULL, version = 3L),
    serialize(live_formula_result, NULL, version = 3L),
    sprintf("generated Formula after %s diverged from the exact live frame", case$label)
  )
  assert_identical(
    serialize(get("cardinality_source", envir = generated_formula_environment, inherits = FALSE), NULL, version = 3L),
    source_bytes,
    sprintf("generated %s/Formula composition mutated its source", case$label)
  )
  assert_identical(
    serialize(case_environment$cardinality_source, NULL, version = 3L),
    source_bytes,
    sprintf("live %s/Formula composition mutated its source", case$label)
  )
  invisible(case_dispatch("closeSession", list(sessionId = case$session_id)))
}

cardinality_composition_cases <- list(
  list(
    label = "Drop Missing Rows",
    session_id = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a",
    flavor = "tibble",
    row_count = 5L,
    output_names = paste0("element-", c(1L, 2L, 4L, 5L, 6L)),
    result_ids = c("r:c:0", "r:c:1"),
    formula_reference = list(id = "r:c:1", name = "value"),
    step = row_reduction_step(
      "dropMissingRows",
      "cardinality-drop-missing",
      columns = list(list(id = "r:c:1", name = "value")),
      mode = "any"
    )
  ),
  list(
    label = "Drop Duplicates",
    session_id = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
    flavor = "data.frame",
    row_count = 4L,
    output_names = NULL,
    result_ids = c("r:c:0", "r:c:1"),
    formula_reference = list(id = "r:c:1", name = "value"),
    step = row_reduction_step(
      "dropDuplicates",
      "cardinality-drop-duplicates",
      columns = list(list(id = "r:c:0", name = "token")),
      mode = "first"
    )
  ),
  list(
    label = "Filter Rows",
    session_id = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c",
    flavor = "data.frame",
    row_count = 2L,
    output_names = NULL,
    result_ids = c("r:c:0", "r:c:1"),
    formula_reference = list(id = "r:c:1", name = "value"),
    step = list(
      id = "cardinality-filter-rows",
      kind = "filterRows",
      params = list(filterModel = list(
        logic = "and",
        filters = I(list(list(
          column = list(id = "r:c:0", name = "token"),
          type = "string",
          predicates = I(list()),
          valueFilter = list(
            kind = "values",
            selectedValues = I(list("beta")),
            includeNulls = FALSE,
            includeNaN = FALSE
          )
        ))),
        sort = I(list())
      ))
    )
  ),
  list(
    label = "Group By",
    session_id = "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d",
    flavor = "data.frame",
    row_count = 4L,
    output_names = NULL,
    result_ids = c("r:c:0", "c:step:cardinality-group-by:0"),
    formula_reference = list(id = "c:step:cardinality-group-by:0", name = "total"),
    step = list(
      id = "cardinality-group-by",
      kind = "groupBy",
      params = list(
        keys = I(list(list(id = "r:c:0", name = "token"))),
        aggregations = I(list(list(
          column = list(id = "r:c:1", name = "value"),
          operation = "sum",
          alias = "total"
        )))
      )
    )
  )
)
for (cardinality_composition_case in cardinality_composition_cases) {
  assert_by_example_after_cardinality_change(cardinality_composition_case)
}
by_example_ast_cases <- list(
  list("literal", "literal out", "literal", c("identity"), list(list("one"), list("two")), list("fixed", "fixed")),
  list("column", "column out", "column", c("identity"), list(list("one"), list("two")), list("one", "two")),
  list("slice", "slice out", "slice", c("slice"), list(list("aβc"), list("d😀f")), list("β", "😀")),
  list("split", "split out", "split", c("split"), list(list("a--bb"), list("long--dd")), list("bb", "dd")),
  list("concat", "concat out", "concat", c("first", "last"), list(list("Ann", "Lee"), list("Bo", "Li")), list("Ann Lee", "Bo Li")),
  list(
    "regex-extract",
    "regex out",
    "regexExtract",
    c("regex"),
    list(list("x١٢y"), list(paste0("long", newest_decimal_run, "z"))),
    list("١٢", newest_decimal_run)
  ),
  list("regex-replace", "replace out", "regexReplace", c("replace"), list(list("aa-old-zz"), list("bbbb-old-y")), list("aa-new-zz", "bbbb-new-y")),
  list("case", "case out", "case", c("case"), list(list("AbC"), list("DeF")), list("abc", "def")),
  list("capitalize", "capitalize out", "case", c("capitalize"), list(list("aLPHA"), list("bETA")), list("Alpha", "Beta")),
  list("datetime", "date out", "datetimeFormat", c("date"), list(list("1/2/2024"), list("12/31/2025")), list("2024-01-02", "2025-12-31")),
  list("null", "null out", "literal", c("identity"), list(list("one"), list("two")), list(NULL, NULL)),
  list("arithmetic", "arithmetic out", "arithmetic", c("number"), list(list(1L), list(5L)), list(3L, 7L))
)
by_example_revision <- 0L
by_example_last_apply <- NULL
by_example_retained <- list()
for (case in by_example_ast_cases) {
  step <- by_example_step(
    paste0("by-example-", case[[1L]]),
    case[[4L]],
    case[[2L]],
    case[[5L]],
    case[[6L]]
  )
  preview <- dispatch(
    "previewStep",
    list(
      sessionId = by_example_ast_session,
      revision = by_example_revision,
      step = step,
      page = page_window()
    )
  )
  if (identical(preview$kind, "error")) {
    stop(
      sprintf(
        "R by-example %s preview failed with %s: %s",
        case[[3L]],
        preview$code,
        paste0(
          preview$message,
          if (is.null(last_by_example_evaluator_error)) "" else paste0(
            " (evaluator: ",
            conditionMessage(last_by_example_evaluator_error),
            ")"
          )
        )
      ),
      call. = FALSE
    )
  }
  assert_identical(preview$kind, "stepPreview", sprintf("R by-example %s did not preview", case[[3L]]))
  assert_identical(
    preview$retainedStep$params$program$kind,
    case[[3L]],
    sprintf("R by-example synthesis selected the wrong %s AST", case[[3L]])
  )
  assert_identical(
    names(preview$retainedStep),
    c("id", "kind", "params"),
    "R by-example retainedStep leaked a private top-level field"
  )
  retained_wire <- jsonlite::toJSON(preview$retainedStep, auto_unbox = TRUE, null = "null", na = "null")
  by_example_assert(
    !grepl("outputId|_owSource|_owResult|_owLeft|_owRight|position", retained_wire, perl = TRUE),
    "R by-example retainedStep leaked private binding metadata"
  )
  if (identical(case[[1L]], "null")) {
    assert_identical(
      names(preview$retainedStep$params$program),
      c("kind", "value"),
      "R by-example null literal lost its explicit public value field"
    )
    by_example_assert(
      grepl('"program":\\{"kind":"literal","value":null\\}', retained_wire, perl = TRUE),
      "R by-example null literal was not explicit in retained-step JSON"
    )
  }
  by_example_assert(
    is.list(preview$retainedStep$params$warnings) &&
      preview$retainedStep$params$candidateCount >= 1L,
    "R by-example retainedStep omitted warnings or candidateCount"
  )
  if (identical(case[[1L]], "column")) {
    assert_identical(preview$retainedStep$params$candidateCount, 12L, "R direct-column candidate count drifted from Python")
    assert_identical(
      preview$retainedStep$params$warnings,
      list("12 programs match; Open Wrangler selected the simplest deterministic program."),
      "R direct-column deterministic warning drifted from Python"
    )
  }
  if (identical(case[[1L]], "arithmetic")) {
    assert_identical(preview$retainedStep$params$candidateCount, 2L, "R arithmetic candidate count drifted from Python")
    assert_identical(
      preview$retainedStep$params$warnings,
      list("Ambiguous examples: 2 equally simple programs match. Preview the selected result carefully."),
      "R arithmetic ranking warning drifted from Python"
    )
  }
  by_example_retained[[case[[1L]]]] <- preview$retainedStep
  by_example_last_apply <- dispatch(
    "applyDraft",
    list(sessionId = by_example_ast_session, revision = preview$revision, page = page_window())
  )
  assert_identical(by_example_last_apply$action, "apply", sprintf("R by-example %s did not apply", case[[3L]]))
  by_example_revision <- by_example_last_apply$revision
}

by_example_generated_environment <- new.env(parent = baseenv())
assign(
  "by_example_ast",
  unserialize(by_example_ast_before),
  envir = by_example_generated_environment
)
eval(parse(text = by_example_last_apply$code), envir = by_example_generated_environment)
by_example_generated <- get("open_wrangler_result", envir = by_example_generated_environment, inherits = FALSE)
assert_identical(by_example_generated$`literal out`, c("fixed", "fixed"), "generated R literal AST diverged")
assert_identical(by_example_generated$`column out`, c("one", "two"), "generated R column AST diverged")
assert_identical(by_example_generated$`slice out`, c("β", "😀"), "generated R Unicode slice AST diverged")
assert_identical(by_example_generated$`split out`, c("bb", "dd"), "generated R split AST diverged")
assert_identical(by_example_generated$`concat out`, c("Ann Lee", "Bo Li"), "generated R concat AST diverged")
assert_identical(
  by_example_generated$`regex out`,
  c("١٢", newest_decimal_run),
  "generated R Unicode regex AST diverged"
)
assert_identical(by_example_generated$`replace out`, c("aa-new-zz", "bbbb-new-y"), "generated R regex replacement AST diverged")
assert_identical(by_example_generated$`case out`, c("abc", "def"), "generated R ASCII case AST diverged")
assert_identical(by_example_generated$`capitalize out`, c("Alpha", "Beta"), "generated R capitalize AST diverged")
assert_identical(by_example_generated$`date out`, c("2024-01-02", "2025-12-31"), "generated R datetime AST diverged")
assert_identical(by_example_generated$`null out`, c(NA, NA), "generated R null literal AST changed type")
assert_identical(
  get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)(by_example_generated$`arithmetic out`),
  c("3", "7"),
  "generated R exact arithmetic AST diverged"
)
assert_identical(
  serialize(get("by_example_ast", envir = by_example_generated_environment), NULL, version = 3L),
  by_example_ast_before,
  "generated R by-example AST plan mutated its source"
)
assert_identical(
  serialize(source_environment$by_example_ast, NULL, version = 3L),
  by_example_ast_before,
  "live R by-example AST plan mutated its source"
)

by_example_inspection <- inspect_step(
  by_example_ast_session,
  by_example_revision,
  "by-example-arithmetic",
  page_window()
)
assert_schema_less_inspection(by_example_inspection, "R by-example inspection")
assert_identical(
  tail(by_example_inspection$outputPage$page$columnIds, 1L),
  list("c:step:by-example-arithmetic:0"),
  "R by-example inspection lost its stable output identity"
)

edited_arithmetic <- by_example_step(
  "by-example-arithmetic",
  "number",
  "arithmetic edited",
  list(list(1L), list(5L)),
  list(4L, 8L)
)
edited_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_ast_session,
    revision = by_example_revision,
    step = edited_arithmetic,
    replaceStepId = "by-example-arithmetic",
    page = page_window()
  )
)
assert_identical(edited_preview$kind, "stepPreview", "the latest R by-example step could not be edited")
assert_identical(
  tail(edited_preview$page$schema, 1L)[[1L]]$id,
  "c:step:by-example-arithmetic:0",
  "editing R by-example regenerated its stable output identity"
)
edited_apply <- dispatch(
  "applyDraft",
  list(sessionId = by_example_ast_session, revision = edited_preview$revision, page = page_window())
)
assert_identical(edited_apply$action, "apply", "the edited R by-example step did not apply")
by_example_revision <- edited_apply$revision
edited_environment <- new.env(parent = baseenv())
assign("by_example_ast", unserialize(by_example_ast_before), envir = edited_environment)
eval(parse(text = edited_apply$code), envir = edited_environment)
assert_identical(
  get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)(
    get("open_wrangler_result", envir = edited_environment)$`arithmetic edited`
  ),
  c("4", "8"),
  "generated R edited by-example replay diverged"
)
by_example_undo <- dispatch(
  "undoStep",
  list(sessionId = by_example_ast_session, revision = by_example_revision, page = page_window())
)
assert_identical(by_example_undo$action, "undo", "the edited R by-example step did not undo")
by_example_assert(
  !"c:step:by-example-arithmetic:0" %in% unlist(by_example_undo$page$page$columnIds, use.names = FALSE),
  "undo retained the edited R by-example output"
)
by_example_revision <- by_example_undo$revision

float_wire_step <- by_example_step(
  "by-example-float-wire",
  "decimal",
  "float wire out",
  list(list(1.5), list(2.5)),
  list(2.5, 3.5)
)
float_wire_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_ast_session,
    revision = by_example_revision,
    step = float_wire_step,
    page = page_window()
  )
)
assert_identical(float_wire_preview$kind, "stepPreview", "whole float literal synthesis did not preview")
assert_identical(
  float_wire_preview$retainedStep$params$program$right$value,
  1L,
  "whole float literal synthesis did not canonicalize its wire representation"
)
float_wire_discard <- dispatch(
  "discardDraft",
  list(sessionId = by_example_ast_session, revision = float_wire_preview$revision, page = page_window())
)
float_wire_replay <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_ast_session,
    revision = float_wire_discard$revision,
    step = float_wire_preview$retainedStep,
    page = page_window()
  )
)
assert_identical(
  float_wire_replay$kind,
  "stepPreview",
  "a retained whole float literal did not survive preview-to-replay JSON"
)
float_wire_apply <- dispatch(
  "applyDraft",
  list(sessionId = by_example_ast_session, revision = float_wire_replay$revision, page = page_window())
)
float_wire_environment <- new.env(parent = baseenv())
assign("by_example_ast", unserialize(by_example_ast_before), envir = float_wire_environment)
eval(parse(text = float_wire_apply$code), envir = float_wire_environment)
assert_identical(
  get("open_wrangler_result", envir = float_wire_environment)$`float wire out`,
  c(2.5, 3.5),
  "generated R whole-float-literal replay diverged"
)
invisible(dispatch("closeSession", list(sessionId = by_example_ast_session)))

# Direct leaves preserve portable native attributes across every supported
# editing dataframe family, both live and in standalone generated code.
by_example_flavor_base <- data.frame(
  marker = c("b", "a"),
  category = ordered(c("alpha", "beta"), levels = c("unused", "alpha", "beta")),
  elapsed = as.difftime(c(1, 2), units = "mins"),
  check.names = FALSE,
  row.names = c("flavor-b", "flavor-a")
)
by_example_flavor_table <- data.table::as.data.table(by_example_flavor_base)
data.table::setkey(by_example_flavor_table, marker)
by_example_flavor_qdt <- collapse::qDT(by_example_flavor_base)
data.table::setkey(by_example_flavor_qdt, marker)
by_example_flavors <- list(
  by_example_flavor_base,
  tibble::as_tibble(by_example_flavor_base, .name_repair = "minimal"),
  by_example_flavor_table,
  collapse::qDF(by_example_flavor_base),
  collapse::qTBL(by_example_flavor_base),
  by_example_flavor_qdt
)
by_example_flavor_sessions <- c(
  "d1d1d1d1-d1d1-41d1-81d1-d1d1d1d1d1d1",
  "d2d2d2d2-d2d2-42d2-82d2-d2d2d2d2d2d2",
  "d3d3d3d3-d3d3-43d3-83d3-d3d3d3d3d3d3",
  "d4d4d4d4-d4d4-44d4-84d4-d4d4d4d4d4d4",
  "d5d5d5d5-d5d5-45d5-85d5-d5d5d5d5d5d5",
  "d6d6d6d6-d6d6-46d6-86d6-d6d6d6d6d6d6"
)
for (flavor_index in seq_along(by_example_flavors)) {
  variable_name <- sprintf("by_example_flavor_%d", flavor_index)
  source <- by_example_flavors[[flavor_index]]
  source_environment[[variable_name]] <- source
  source_before <- if (inherits(source, "data.table")) data.table::copy(source) else unserialize(serialize(source, NULL, version = 3L))
  session <- by_example_flavor_sessions[[flavor_index]]
  opened <- dispatch(
    "openSession",
    list(sessionId = session, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("R by-example flavor %d did not open", flavor_index))
  revision <- 0L
  factor_step <- list(
    id = sprintf("by-example-flavor-factor-%d", flavor_index),
    kind = "byExample",
    params = list(
      sourceColumns = I(list(list(id = "r:c:1", name = "category"))),
      newColumn = "category copy",
      examples = I(list(
        list(inputs = I(list("alpha")), output = "alpha"),
        list(inputs = I(list("beta")), output = "beta")
      ))
    )
  )
  factor_preview <- dispatch(
    "previewStep",
    list(sessionId = session, revision = revision, step = factor_step, page = page_window())
  )
  assert_identical(factor_preview$kind, "stepPreview", sprintf("R factor direct flavor %d did not preview", flavor_index))
  assert_identical(
    tail(factor_preview$page$schema, 1L)[[1L]]$rawType,
    "ordered factor",
    sprintf("R factor direct flavor %d lost its raw type", flavor_index)
  )
  factor_apply <- dispatch(
    "applyDraft",
    list(sessionId = session, revision = factor_preview$revision, page = page_window())
  )
  revision <- factor_apply$revision
  difftime_step <- list(
    id = sprintf("by-example-flavor-difftime-%d", flavor_index),
    kind = "byExample",
    params = list(
      sourceColumns = I(list(list(id = "r:c:2", name = "elapsed"))),
      newColumn = "elapsed copy",
      examples = I(list(
        list(inputs = I(list(1L)), output = 1L),
        list(inputs = I(list(2L)), output = 2L)
      ))
    )
  )
  difftime_preview <- dispatch(
    "previewStep",
    list(sessionId = session, revision = revision, step = difftime_step, page = page_window())
  )
  assert_identical(difftime_preview$kind, "stepPreview", sprintf("R difftime direct flavor %d did not preview", flavor_index))
  assert_identical(
    tail(difftime_preview$page$schema, 1L)[[1L]]$rawType,
    "difftime",
    sprintf("R difftime direct flavor %d lost its raw type", flavor_index)
  )
  flavor_apply <- dispatch(
    "applyDraft",
    list(sessionId = session, revision = difftime_preview$revision, page = page_window())
  )
  last_by_example_flavor_name <- variable_name
  last_by_example_flavor_apply <- flavor_apply
  generated_environment <- new.env(parent = baseenv())
  assign(variable_name, source_before, envir = generated_environment)
  eval(parse(text = flavor_apply$code), envir = generated_environment)
  generated <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_identical(class(generated), class(source_before), sprintf("generated by-example flavor %d changed class", flavor_index))
  assert_identical(
    generated[["category copy"]],
    source_before[["category"]],
    sprintf("generated by-example flavor %d lost ordered-factor attributes", flavor_index)
  )
  assert_identical(
    generated[["elapsed copy"]],
    source_before[["elapsed"]],
    sprintf("generated by-example flavor %d lost difftime units", flavor_index)
  )
  assert_identical(
    attr(generated, "row.names", exact = TRUE),
    attr(source_before, "row.names", exact = TRUE),
    sprintf("generated by-example flavor %d changed row names", flavor_index)
  )
  if (inherits(source_before, "data.table")) {
    assert_identical(
      data.table::key(generated),
      data.table::key(source_before),
      sprintf("generated by-example flavor %d changed its data.table key", flavor_index)
    )
  }
  assert_identical(
    source_environment[[variable_name]],
    source_before,
    sprintf("live by-example flavor %d mutated its source", flavor_index)
  )
  assert_identical(
    get(variable_name, envir = generated_environment, inherits = FALSE),
    source_before,
    sprintf("generated by-example flavor %d mutated its source", flavor_index)
  )
  invisible(dispatch("closeSession", list(sessionId = session)))
}

# Direct-copy output names are rebuilt after semantic attributes. This order is
# observable to later custom code and must match the chunked live helper.
by_example_named_value <- function(storage, semantic_attributes = list()) {
  attributes(storage) <- c(list(names = c("left", "right")), semantic_attributes)
  storage
}
by_example_attribute_order_source <- structure(
  list(
    text = by_example_named_value(c("alpha", "beta")),
    category = by_example_named_value(
      c(1L, 2L),
      list(levels = I(c("first", "second")), class = c("ordered", "factor"))
    ),
    wide = by_example_named_value(
      unclass(bit64::as.integer64(c("1", "2"))),
      list(class = "integer64")
    ),
    day = by_example_named_value(c(19723, 19724), list(class = "Date")),
    instant = by_example_named_value(
      c(1, 2),
      list(class = c("POSIXct", "POSIXt"), tzone = I("UTC"))
    ),
    elapsed = by_example_named_value(
      c(1, 2),
      list(class = "difftime", units = I("mins"))
    )
  ),
  names = c("text", "category", "wide", "day", "instant", "elapsed"),
  class = "data.frame",
  row.names = c(NA_integer_, -2L)
)
by_example_attribute_order_before <- serialize(
  by_example_attribute_order_source,
  NULL,
  version = 3L
)
source_environment$by_example_attribute_order <- by_example_attribute_order_source
by_example_attribute_order_session <- "a6b6c6d6-a6b6-46d6-86b6-a6b6c6d6e6f6"
by_example_attribute_order_open <- dispatch(
  "openSession",
  list(
    sessionId = by_example_attribute_order_session,
    variableName = "by_example_attribute_order",
    page = page_window()
  )
)
assert_identical(
  by_example_attribute_order_open$kind,
  "page",
  "the by-example attribute-order source did not open"
)
by_example_attribute_order_specs <- list(
  list(name = "text", kind = "character", inputs = c("alpha", "beta")),
  list(name = "category", kind = "factor", inputs = c("first", "second")),
  list(name = "wide", kind = "integer64", inputs = list(1L, 2L)),
  list(name = "day", kind = "date", inputs = c("2024-01-01", "2024-01-02")),
  list(
    name = "instant",
    kind = "datetime",
    inputs = c("1970-01-01T00:00:01Z", "1970-01-01T00:00:02Z")
  ),
  list(name = "elapsed", kind = "difftime", inputs = list(1L, 2L))
)
by_example_attribute_order_revision <- 0L
by_example_attribute_order_apply <- NULL
for (attribute_order_index in seq_along(by_example_attribute_order_specs)) {
  attribute_order_spec <- by_example_attribute_order_specs[[attribute_order_index]]
  attribute_order_inputs <- attribute_order_spec$inputs
  attribute_order_step <- list(
    id = sprintf("by-example-attribute-order-%d", attribute_order_index),
    kind = "byExample",
    params = list(
      sourceColumns = I(list(list(
        id = sprintf("r:c:%d", attribute_order_index - 1L),
        name = attribute_order_spec$name
      ))),
      newColumn = paste0(attribute_order_spec$name, " copy"),
      examples = I(lapply(seq_along(attribute_order_inputs), function(row_index) {
        item <- attribute_order_inputs[[row_index]]
        list(inputs = I(list(item)), output = item)
      }))
    )
  )
  attribute_order_preview <- dispatch(
    "previewStep",
    list(
      sessionId = by_example_attribute_order_session,
      revision = by_example_attribute_order_revision,
      step = attribute_order_step,
      page = page_window()
    )
  )
  assert_identical(
    attribute_order_preview$kind,
    "stepPreview",
    sprintf("live direct %s attribute-order preview failed", attribute_order_spec$kind)
  )
  by_example_attribute_order_apply <- dispatch(
    "applyDraft",
    list(
      sessionId = by_example_attribute_order_session,
      revision = attribute_order_preview$revision,
      page = page_window()
    )
  )
  by_example_attribute_order_revision <- by_example_attribute_order_apply$revision
}
restore_by_example_column_attributes <- function(frame, original) {
  for (column_index in seq_len(length(base::unclass(original)))) {
    target <- base::.subset2(frame, column_index)
    target_attribute_names <- names(attributes(target))
    if (!is.null(target_attribute_names)) {
      for (attribute_name in target_attribute_names) {
        data.table::setattr(target, attribute_name, NULL)
      }
    }
    original_attributes <- attributes(base::.subset2(original, column_index))
    if (!is.null(original_attributes)) {
      for (attribute_name in names(original_attributes)) {
        data.table::setattr(
          target,
          attribute_name,
          base::.subset2(original_attributes, attribute_name)
        )
      }
    }
  }
  frame
}
by_example_attribute_order_table <- restore_by_example_column_attributes(
  data.table::as.data.table(unserialize(by_example_attribute_order_before)),
  unserialize(by_example_attribute_order_before)
)
by_example_attribute_order_qdt <- restore_by_example_column_attributes(
  collapse::qDT(unserialize(by_example_attribute_order_before)),
  unserialize(by_example_attribute_order_before)
)
by_example_attribute_order_sources <- list(
  unserialize(by_example_attribute_order_before),
  by_example_attribute_order_table,
  by_example_attribute_order_qdt
)
for (attribute_order_flavor in seq_along(by_example_attribute_order_sources)) {
  attribute_order_source <- by_example_attribute_order_sources[[attribute_order_flavor]]
  attribute_order_source_before <- serialize(attribute_order_source, NULL, version = 3L)
  attribute_order_expected <- attribute_order_source
  for (attribute_order_index in seq_along(by_example_attribute_order_specs)) {
    attribute_order_spec <- by_example_attribute_order_specs[[attribute_order_index]]
    attribute_order_expected <- real_by_example_column_at(
      attribute_order_expected,
      attribute_order_index,
      attribute_order_spec$name,
      paste0(attribute_order_spec$name, " copy"),
      attribute_order_spec$kind,
      function(columns) columns[[1L]]
    )
    # Public By Example captures each helper result before the next step.
    # The native data.table capture drops element names on derived columns too.
    attribute_order_expected <- get(
      "snapshot", envir = real_capture_frame(attribute_order_expected), inherits = FALSE
    )
  }
  attribute_order_environment <- new.env(parent = baseenv())
  assign(
    "by_example_attribute_order",
    attribute_order_source,
    envir = attribute_order_environment
  )
  eval(parse(text = by_example_attribute_order_apply$code), envir = attribute_order_environment)
  attribute_order_generated <- get(
    "open_wrangler_result",
    envir = attribute_order_environment,
    inherits = FALSE
  )
  for (attribute_order_spec in by_example_attribute_order_specs) {
    output_name <- paste0(attribute_order_spec$name, " copy")
    assert_identical(
      names(attributes(attribute_order_generated[[output_name]])),
      names(attributes(attribute_order_expected[[output_name]])),
      sprintf(
        "generated flavor %d changed direct %s attribute order",
        attribute_order_flavor,
        attribute_order_spec$kind
      )
    )
    assert_identical(
      serialize(attribute_order_generated[[output_name]], NULL, version = 3L),
      serialize(attribute_order_expected[[output_name]], NULL, version = 3L),
      sprintf(
        "generated flavor %d diverged from live direct %s serialization",
        attribute_order_flavor,
        attribute_order_spec$kind
      )
    )
  }
  assert_identical(
    serialize(
      get("by_example_attribute_order", envir = attribute_order_environment, inherits = FALSE),
      NULL,
      version = 3L
    ),
    attribute_order_source_before,
    sprintf("generated flavor %d mutated its attribute-order source", attribute_order_flavor)
  )
}
assert_identical(
  serialize(source_environment$by_example_attribute_order, NULL, version = 3L),
  by_example_attribute_order_before,
  "live by-example mutated its attribute-order source"
)
invisible(dispatch("closeSession", list(sessionId = by_example_attribute_order_session)))

# Standalone direct-copy code mirrors the live helper's nested semantic
# metadata contract: exact AsIs wrappers are retained, arbitrary payloads fail.
by_example_metadata_source <- collapse::qDT(by_example_flavor_base)
data.table::setkey(by_example_metadata_source, marker)
valid_factor_levels <- I(c("unused", "alpha", "beta"))
valid_duration_units <- I("mins")
data.table::setattr(base::.subset2(by_example_metadata_source, 2L), "levels", valid_factor_levels)
data.table::setattr(base::.subset2(by_example_metadata_source, 3L), "units", valid_duration_units)
by_example_assert(
  identical(attr(base::.subset2(by_example_metadata_source, 2L), "levels", exact = TRUE), valid_factor_levels) &&
    identical(attr(base::.subset2(by_example_metadata_source, 3L), "units", exact = TRUE), valid_duration_units),
  "the generated semantic-metadata fixture lost its AsIs wrappers"
)
metadata_source_before <- serialize(by_example_metadata_source, NULL, version = 3L)
metadata_environment <- new.env(parent = baseenv())
assign(last_by_example_flavor_name, by_example_metadata_source, envir = metadata_environment)
eval(parse(text = last_by_example_flavor_apply$code), envir = metadata_environment)
metadata_generated <- get("open_wrangler_result", envir = metadata_environment, inherits = FALSE)
assert_identical(
  attr(metadata_generated$`category copy`, "levels", exact = TRUE),
  valid_factor_levels,
  "generated direct factor copy lost valid AsIs levels"
)
assert_identical(
  attr(metadata_generated$`elapsed copy`, "units", exact = TRUE),
  valid_duration_units,
  "generated direct difftime copy lost valid AsIs units"
)
assert_identical(
  serialize(get(last_by_example_flavor_name, envir = metadata_environment), NULL, version = 3L),
  metadata_source_before,
  "generated valid semantic-metadata evaluation mutated its source"
)

# Generated R code checks column families rather than auditing
# nested attributes on factor levels or difftime units; verify it still leaves
# caller inputs untouched.
invalid_factor_source <- unserialize(metadata_source_before)
invalid_factor_levels <- c("unused", "alpha", "beta")
attr(invalid_factor_levels, "payload") <- as.raw(1L)
data.table::setattr(base::.subset2(invalid_factor_source, 2L), "levels", invalid_factor_levels)
invalid_factor_before <- serialize(invalid_factor_source, NULL, version = 3L)
invalid_factor_environment <- new.env(parent = baseenv())
assign(last_by_example_flavor_name, invalid_factor_source, envir = invalid_factor_environment)
eval(parse(text = last_by_example_flavor_apply$code), envir = invalid_factor_environment)
assert_identical(
  serialize(get(last_by_example_flavor_name, envir = invalid_factor_environment), NULL, version = 3L),
  invalid_factor_before,
  "generated factor replay mutated its source"
)

invalid_duration_source <- unserialize(metadata_source_before)
invalid_duration_units <- "mins"
attr(invalid_duration_units, "payload") <- as.raw(1L)
data.table::setattr(base::.subset2(invalid_duration_source, 3L), "units", invalid_duration_units)
invalid_duration_before <- serialize(invalid_duration_source, NULL, version = 3L)
invalid_duration_environment <- new.env(parent = baseenv())
assign(last_by_example_flavor_name, invalid_duration_source, envir = invalid_duration_environment)
eval(parse(text = last_by_example_flavor_apply$code), envir = invalid_duration_environment)
assert_identical(
  serialize(get(last_by_example_flavor_name, envir = invalid_duration_environment), NULL, version = 3L),
  invalid_duration_before,
  "generated duration replay mutated its source"
)

by_example_posix_lengths <- c(0L, 1L, 2051L)
by_example_posix_sessions <- c(
  "e1e1e1e1-e1e1-41e1-81e1-e1e1e1e1e1e1",
  "e2e2e2e2-e2e2-42e2-82e2-e2e2e2e2e2e2",
  "e3e3e3e3-e3e3-43e3-83e3-e3e3e3e3e3e3"
)
for (posix_index in seq_along(by_example_posix_lengths)) {
  row_count <- by_example_posix_lengths[[posix_index]]
  seconds <- if (row_count == 0L) numeric() else as.double(seq_len(row_count))
  instant <- structure(seconds, class = c("POSIXct", "POSIXt"))
  by_example_assert(is.null(attr(instant, "tzone", exact = TRUE)), "the class-only POSIXct fixture gained a timezone")
  variable_name <- sprintf("by_example_posix_%d", posix_index)
  source_environment[[variable_name]] <- data.frame(instant = instant, check.names = FALSE)
  source_before <- unserialize(serialize(source_environment[[variable_name]], NULL, version = 3L))
  session <- by_example_posix_sessions[[posix_index]]
  opened <- dispatch(
    "openSession",
    list(sessionId = session, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("class-only POSIXct size %d did not open", row_count))
  step <- list(
    id = sprintf("by-example-posix-%d", posix_index),
    kind = "byExample",
    params = list(
      sourceColumns = I(list(list(id = "r:c:0", name = "instant"))),
      newColumn = "instant copy",
      examples = I(list(
        list(inputs = I(list("2024-01-01T00:00:01Z")), output = "2024-01-01T00:00:01Z"),
        list(inputs = I(list("2024-01-01T00:00:02Z")), output = "2024-01-01T00:00:02Z")
      ))
    )
  )
  preview <- dispatch(
    "previewStep",
    list(sessionId = session, revision = 0L, step = step, page = page_window())
  )
  assert_identical(preview$kind, "stepPreview", sprintf("class-only POSIXct size %d did not preview", row_count))
  assert_identical(
    tail(preview$page$schema, 1L)[[1L]]$rawType,
    "POSIXct",
    sprintf("class-only POSIXct size %d lost its raw type", row_count)
  )
  applied <- dispatch(
    "applyDraft",
    list(sessionId = session, revision = preview$revision, page = page_window())
  )
  last_by_example_posix_name <- variable_name
  last_by_example_posix_apply <- applied
  generated_environment <- new.env(parent = baseenv())
  assign(variable_name, source_before, envir = generated_environment)
  eval(parse(text = applied$code), envir = generated_environment)
  generated <- get("open_wrangler_result", envir = generated_environment, inherits = FALSE)
  assert_identical(
    generated[["instant copy"]],
    source_before$instant,
    sprintf("generated class-only POSIXct size %d changed values or attributes", row_count)
  )
  by_example_assert(
    is.null(attr(generated[["instant copy"]], "tzone", exact = TRUE)),
    sprintf("generated class-only POSIXct size %d invented a timezone", row_count)
  )
  assert_identical(
    source_environment[[variable_name]],
    source_before,
    sprintf("live class-only POSIXct size %d mutated its source", row_count)
  )
  assert_identical(
    get(variable_name, envir = generated_environment, inherits = FALSE),
    source_before,
    sprintf("generated class-only POSIXct size %d mutated its source", row_count)
  )
  invisible(dispatch("closeSession", list(sessionId = session)))
}

valid_datetime_timezone <- I("UTC")
valid_datetime_source <- structure(
  list(instant = structure(c(1, 2), class = c("POSIXct", "POSIXt"), tzone = valid_datetime_timezone)),
  names = "instant",
  class = "data.frame",
  row.names = c("datetime-a", "datetime-b")
)
valid_datetime_before <- serialize(valid_datetime_source, NULL, version = 3L)
valid_datetime_environment <- new.env(parent = baseenv())
assign(last_by_example_posix_name, valid_datetime_source, envir = valid_datetime_environment)
eval(parse(text = last_by_example_posix_apply$code), envir = valid_datetime_environment)
valid_datetime_generated <- get("open_wrangler_result", envir = valid_datetime_environment, inherits = FALSE)
assert_identical(
  attr(valid_datetime_generated$`instant copy`, "tzone", exact = TRUE),
  valid_datetime_timezone,
  "generated direct datetime copy lost a valid AsIs timezone"
)
assert_identical(
  serialize(get(last_by_example_posix_name, envir = valid_datetime_environment), NULL, version = 3L),
  valid_datetime_before,
  "generated valid datetime metadata evaluation mutated its source"
)

invalid_datetime_timezone <- "UTC"
attr(invalid_datetime_timezone, "payload") <- as.raw(1L)
invalid_datetime_source <- structure(
  list(instant = structure(c(1, 2), class = c("POSIXct", "POSIXt"), tzone = invalid_datetime_timezone)),
  names = "instant",
  class = "data.frame",
  row.names = c("datetime-a", "datetime-b")
)
invalid_datetime_before <- serialize(invalid_datetime_source, NULL, version = 3L)
invalid_datetime_environment <- new.env(parent = baseenv())
assign(last_by_example_posix_name, invalid_datetime_source, envir = invalid_datetime_environment)
eval(parse(text = last_by_example_posix_apply$code), envir = invalid_datetime_environment)
assert_identical(
  serialize(get(last_by_example_posix_name, envir = invalid_datetime_environment), NULL, version = 3L),
  invalid_datetime_before,
  "generated datetime replay mutated its source"
)

# Unseen rows follow the editing-engine execution contract: invalid datetime
# text coerces to missing, while double NaN and infinities remain typed values.
source_environment$by_example_nonfinite <- data.frame(
  date_text = c("1/2/2024", "not-a-date", NA_character_),
  numerator = c(1, Inf, NaN),
  denominator = c(0, 2, 0),
  check.names = FALSE,
  row.names = c("finite-a", "finite-b", "finite-c")
)
by_example_nonfinite_before <- serialize(
  source_environment$by_example_nonfinite,
  NULL,
  version = 3L
)
by_example_nonfinite_session <- "edededed-eded-4ded-8ded-edededededed"
nonfinite_open <- dispatch(
  "openSession",
  list(
    sessionId = by_example_nonfinite_session,
    variableName = "by_example_nonfinite",
    page = page_window()
  )
)
assert_identical(nonfinite_open$kind, "page", "the non-finite by-example session did not open")

nonfinite_date_step <- list(
  id = "by-example-unseen-date",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:0", name = "date_text"))),
    newColumn = "parsed date",
    examples = I(list(
      list(inputs = I(list("1/2/2024")), output = "2024-01-02"),
      list(inputs = I(list("12/31/2025")), output = "2025-12-31")
    ))
  )
)
nonfinite_date_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_nonfinite_session,
    revision = 0L,
    step = nonfinite_date_step,
    page = page_window()
  )
)
assert_identical(nonfinite_date_preview$kind, "stepPreview", "unseen invalid datetime text failed the live preview")
nonfinite_date_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = by_example_nonfinite_session,
    revision = nonfinite_date_preview$revision,
    page = page_window()
  )
)

nonfinite_direct_step <- list(
  id = "by-example-unseen-direct-double",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:1", name = "numerator"))),
    newColumn = "numerator copy",
    examples = I(list(
      list(inputs = I(list(1.25)), output = 1.25),
      list(inputs = I(list(2.5)), output = 2.5)
    ))
  )
)
nonfinite_direct_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_nonfinite_session,
    revision = nonfinite_date_apply$revision,
    step = nonfinite_direct_step,
    page = page_window()
  )
)
assert_identical(nonfinite_direct_preview$kind, "stepPreview", "direct double by-example rejected non-finite source rows")
nonfinite_direct_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = by_example_nonfinite_session,
    revision = nonfinite_direct_preview$revision,
    page = page_window()
  )
)

nonfinite_divide_step <- list(
  id = "by-example-unseen-divide",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(
      list(id = "r:c:1", name = "numerator"),
      list(id = "r:c:2", name = "denominator")
    )),
    newColumn = "quotient",
    examples = I(list(
      list(inputs = I(list(4, 2)), output = 2),
      list(inputs = I(list(9, 2)), output = 4.5)
    ))
  )
)
nonfinite_divide_preview <- dispatch(
  "previewStep",
  list(
    sessionId = by_example_nonfinite_session,
    revision = nonfinite_direct_apply$revision,
    step = nonfinite_divide_step,
    page = page_window()
  )
)
assert_identical(nonfinite_divide_preview$kind, "stepPreview", "double by-example division rejected zero/non-finite unseen rows")
nonfinite_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = by_example_nonfinite_session,
    revision = nonfinite_divide_preview$revision,
    page = page_window()
  )
)

nonfinite_rows <- nonfinite_apply$page$page$rows
assert_identical(nonfinite_rows[[1L]]$values[[4L]]$raw, "2024-01-02", "live datetime formatting changed a valid row")
assert_identical(nonfinite_rows[[2L]]$values[[4L]]$isNull, TRUE, "live datetime formatting did not coerce invalid text")
assert_identical(nonfinite_rows[[3L]]$values[[4L]]$isNull, TRUE, "live datetime formatting did not retain source missingness")
assert_identical(nonfinite_rows[[2L]]$values[[5L]]$kind, "infinity", "a live direct double lost infinity")
assert_identical(nonfinite_rows[[3L]]$values[[5L]]$kind, "nan", "a live direct double lost NaN")
assert_identical(nonfinite_rows[[1L]]$values[[6L]]$kind, "infinity", "live zero-denominator division did not produce infinity")
assert_identical(nonfinite_rows[[2L]]$values[[6L]]$kind, "infinity", "live division lost an infinite input")
assert_identical(nonfinite_rows[[3L]]$values[[6L]]$kind, "nan", "live division lost a NaN input")

nonfinite_environment <- new.env(parent = baseenv())
assign(
  "by_example_nonfinite",
  unserialize(by_example_nonfinite_before),
  envir = nonfinite_environment
)
eval(parse(text = nonfinite_apply$code), envir = nonfinite_environment)
nonfinite_generated <- get("open_wrangler_result", envir = nonfinite_environment, inherits = FALSE)
assert_identical(
  nonfinite_generated$`parsed date`,
  c("2024-01-02", NA_character_, NA_character_),
  "generated datetime formatting diverged on invalid/unseen rows"
)
assert_identical(
  nonfinite_generated$`numerator copy`,
  c(1, Inf, NaN),
  "generated direct double lost NaN or infinity"
)
by_example_assert(
  is.infinite(nonfinite_generated$quotient[[1L]]) &&
    is.infinite(nonfinite_generated$quotient[[2L]]) &&
    is.nan(nonfinite_generated$quotient[[3L]]),
  "generated double division lost zero-denominator or non-finite semantics"
)
assert_identical(
  serialize(source_environment$by_example_nonfinite, NULL, version = 3L),
  by_example_nonfinite_before,
  "live non-finite by-example evaluation mutated its source"
)
assert_identical(
  serialize(get("by_example_nonfinite", envir = nonfinite_environment), NULL, version = 3L),
  by_example_nonfinite_before,
  "generated non-finite by-example evaluation mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = by_example_nonfinite_session)))

by_example_bound_column <- function(kind, index = 1L) {
  list(
    kind = "column",
    column = list(id = sprintf("r:c:%d", index - 1L), name = sprintf("source-%d", index)),
    `_owSourceIndex` = as.integer(index),
    `_owSourceKind` = kind,
    `_owResultType` = kind
  )
}
by_example_bound_literal <- function(value, kind) {
  list(kind = "literal", value = value, `_owResultType` = kind)
}
by_example_bound_arithmetic <- function(operator, left, right, result_kind) {
  list(
    kind = "arithmetic",
    left = left,
    operator = operator,
    right = right,
    `_owLeftType` = left$`_owResultType`,
    `_owRightType` = right$`_owResultType`,
    `_owResultType` = result_kind
  )
}
integer64_character <- get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)
integer64_double <- get("as.double.integer64", envir = asNamespace("bit64"), inherits = FALSE)
by_example_checked_integer_text <- get(
  "by_example_checked_integer_text",
  envir = by_example_agent_environment,
  inherits = FALSE
)
by_example_integer64_text <- get(
  "by_example_integer64_text",
  envir = by_example_agent_environment,
  inherits = FALSE
)
maximum_decimal_integer <- paste0(rep.int("9", 38L), collapse = "")
assert_identical(
  by_example_checked_integer_text(maximum_decimal_integer),
  maximum_decimal_integer,
  "R by-example changed the shared 38-digit arithmetic envelope"
)
decimal_overflow <- tryCatch(
  {
    by_example_checked_integer_text(paste0("1", paste0(rep.int("0", 38L), collapse = "")))
    NULL
  },
  error = function(error) error
)
by_example_assert(inherits(decimal_overflow, "error"), "R by-example accepted arithmetic above 10^38 - 1")
native_representation_error <- tryCatch(
  {
    by_example_integer64_text(maximum_decimal_integer)
    NULL
  },
  error = function(error) error
)
by_example_assert(
  inherits(native_representation_error, "error"),
  "R by-example silently coerced an unrepresentable 38-digit integer"
)
integer64_boundary <- bit64::as.integer64(c("9223372036854775807", "-9223372036854775807"))
integer64_column <- by_example_bound_column("integer64")
integer64_zero <- by_example_bound_literal(0L, "integer")
integer64_one <- by_example_bound_literal(1L, "integer")
cancelled <- by_example_evaluator(
  by_example_bound_arithmetic("subtract", integer64_column, integer64_column, "integer64"),
  list(integer64_boundary)
)
assert_identical(integer64_character(cancelled), c("0", "0"), "exact by-example cancellation lost integer64 precision")
zeroed <- by_example_evaluator(
  by_example_bound_arithmetic("multiply", integer64_column, integer64_zero, "integer64"),
  list(integer64_boundary)
)
assert_identical(integer64_character(zeroed), c("0", "0"), "exact by-example zero multiplication overflowed")
division <- by_example_evaluator(
  by_example_bound_arithmetic("divide", integer64_column, integer64_one, "double"),
  list(integer64_boundary)
)
integer64_division_expectation <- assert_exact_warning(
  integer64_double(integer64_boundary),
  c("simpleWarning", "warning", "condition"),
  "integer precision lost while converting to double",
  "the integer64 by-example division expectation"
)
assert_identical(
  division,
  integer64_division_expectation,
  "integer64 by-example division incorrectly required an exact double round trip"
)
overflow_error <- tryCatch(
  {
    by_example_evaluator(
      by_example_bound_arithmetic("add", integer64_column, integer64_one, "integer64"),
      list(integer64_boundary[1L])
    )
    NULL
  },
  error = function(error) error
)
by_example_assert(inherits(overflow_error, "error"), "exact by-example addition silently overflowed integer64")

slot_preflight_bad_column <- by_example_bound_column("integer", 2L)
slot_preflight_program <- by_example_bound_arithmetic(
  "add",
  slot_preflight_bad_column,
  by_example_bound_literal(1L, "integer"),
  "integer64"
)
slot_preflight_error <- tryCatch(
  {
    by_example_evaluator(slot_preflight_program, list(seq_len(9000000L)))
    NULL
  },
  error = function(error) error
)
by_example_assert(
  inherits(slot_preflight_error, "error") && grepl("bound column index is invalid", conditionMessage(slot_preflight_error), fixed = TRUE),
  "standalone by-example evaluation accepted an invalid column index on a large input"
)
oversized_case_program <- list(
  kind = "case",
  style = "lower",
  input = by_example_bound_column("character"),
  `_owResultType` = "character"
)
oversized_case_error <- tryCatch(
  {
    by_example_evaluator(oversized_case_program, list(paste0(rep.int("A", 8193L), collapse = "")))
    NULL
  },
  error = function(error) error
)
by_example_assert(
  inherits(oversized_case_error, "error") && grepl("oversized text", conditionMessage(oversized_case_error), fixed = TRUE),
  "by-example case conversion allocated an oversized transformed cell"
)
oversized_split_program <- list(
  kind = "split",
  input = by_example_bound_column("character"),
  delimiter = "--",
  index = 0L,
  `_owResultType` = "character"
)
oversized_split_error <- tryCatch(
  {
    by_example_evaluator(
      oversized_split_program,
      list(paste0(paste0(rep.int("A", 9000L), collapse = ""), "--tail"))
    )
    NULL
  },
  error = function(error) error
)
by_example_assert(
  inherits(oversized_split_error, "error") && grepl("oversized text", conditionMessage(oversized_split_error), fixed = TRUE),
  "by-example split constructed an oversized selected span"
)
oversized_regex_program <- list(
  kind = "regexExtract",
  input = by_example_bound_column("character"),
  pattern = "(.*)",
  group = 1L,
  `_owResultType` = "character"
)
oversized_regex_error <- tryCatch(
  {
    by_example_evaluator(
      oversized_regex_program,
      list(paste0(rep.int("A", 9000L), collapse = ""))
    )
    NULL
  },
  error = function(error) error
)
by_example_assert(
  inherits(oversized_regex_error, "error") && grepl("oversized text", conditionMessage(oversized_regex_error), fixed = TRUE),
  "by-example regex extraction materialized an oversized captured group"
)

latin1_repeated_text <- function(count) {
  value <- iconv(strrep("\u00e9", count), from = "UTF-8", to = "latin1")
  Encoding(value) <- "latin1"
  value
}
latin1_boundary <- latin1_repeated_text(4096L)
latin1_overflow <- latin1_repeated_text(4097L)
assert_identical(nchar(latin1_boundary, type = "bytes"), 4096L, "the Latin-1 boundary fixture changed storage")
assert_identical(nchar(enc2utf8(latin1_boundary), type = "bytes"), 8192L, "the UTF-8 boundary fixture changed size")

latin1_boundary_names <- c(NA_character_, latin1_boundary)
source_environment$by_example_latin1 <- structure(
  list(text = setNames(c(latin1_boundary, "ok"), latin1_boundary_names)),
  names = "text",
  class = "data.frame",
  row.names = c("latin1-boundary", "latin1-ascii")
)
assert_identical(
  attr(base::.subset2(source_environment$by_example_latin1, 1L), "names", exact = TRUE),
  latin1_boundary_names,
  "the Latin-1 output-name boundary fixture lost its names attribute"
)
latin1_source_before <- serialize(source_environment$by_example_latin1, NULL, version = 3L)
latin1_session <- "a1b1c1d1-a1b1-41d1-81b1-a1b1c1d1e1f1"
latin1_open <- dispatch(
  "openSession",
  list(sessionId = latin1_session, variableName = "by_example_latin1", page = page_window())
)
assert_identical(latin1_open$kind, "page", "the Latin-1 boundary source did not open")
latin1_step <- list(
  id = "by-example-latin1-boundary",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:0", name = "text"))),
    newColumn = "text copy",
    examples = I(list(
      list(inputs = I(list("alpha")), output = "alpha"),
      list(inputs = I(list("beta")), output = "beta")
    ))
  )
)
latin1_preview <- dispatch(
  "previewStep",
  list(sessionId = latin1_session, revision = 0L, step = latin1_step, page = page_window())
)
assert_identical(latin1_preview$kind, "stepPreview", "the 8192-byte UTF-8 boundary did not preview")
assert_identical(
  nchar(latin1_preview$page$page$rows[[1L]]$values[[2L]]$raw, type = "bytes"),
  8192L,
  "live by-example counted Latin-1 bytes instead of normalized UTF-8 bytes"
)
latin1_apply <- dispatch(
  "applyDraft",
  list(sessionId = latin1_session, revision = latin1_preview$revision, page = page_window())
)
latin1_base_source <- unserialize(latin1_source_before)
latin1_data_table_source <- data.table::as.data.table(unserialize(latin1_source_before))
data.table::setattr(
  base::.subset2(latin1_data_table_source, 1L),
  "names",
  attr(latin1_base_source$text, "names", exact = TRUE)
)
latin1_qdt_source <- collapse::qDT(unserialize(latin1_source_before))
data.table::setattr(
  base::.subset2(latin1_qdt_source, 1L),
  "names",
  attr(latin1_base_source$text, "names", exact = TRUE)
)
latin1_generated_sources <- list(latin1_base_source, latin1_data_table_source, latin1_qdt_source)
for (latin1_flavor_index in seq_along(latin1_generated_sources)) {
  latin1_generated_source <- latin1_generated_sources[[latin1_flavor_index]]
  latin1_generated_before <- serialize(latin1_generated_source, NULL, version = 3L)
  latin1_expected <- real_by_example_column_at(
    latin1_generated_source, 1L, "text", "text copy", "character", function(columns) columns[[1L]]
  )
  latin1_expected <- get("snapshot", envir = real_capture_frame(latin1_expected), inherits = FALSE)
  latin1_expected_names <- attr(latin1_expected$`text copy`, "names", exact = TRUE)
  latin1_environment <- new.env(parent = baseenv())
  assign("by_example_latin1", latin1_generated_source, envir = latin1_environment)
  eval(parse(text = latin1_apply$code), envir = latin1_environment)
  latin1_generated_result <- get("open_wrangler_result", envir = latin1_environment, inherits = FALSE)
  latin1_generated <- latin1_generated_result$`text copy`
  assert_identical(
    unname(latin1_generated),
    c(enc2utf8(latin1_boundary), "ok"),
    sprintf("generated by-example flavor %d did not normalize Latin-1 output", latin1_flavor_index)
  )
  assert_identical(
    attr(latin1_generated, "names", exact = TRUE),
    latin1_expected_names,
    sprintf("generated by-example flavor %d diverged from captured output names", latin1_flavor_index)
  )
  if (inherits(latin1_generated_source, "data.table")) {
    assert_identical(latin1_expected_names, NULL, "the live data.table capture retained derived element names")
  } else {
    assert_identical(
      latin1_expected_names, c(NA_character_, enc2utf8(latin1_boundary)),
      "the live base-frame capture did not normalize output names"
    )
    assert_identical(
      Encoding(attr(latin1_generated, "names", exact = TRUE)[[2L]]),
      "UTF-8",
      sprintf("generated by-example flavor %d retained a non-UTF-8 output-name mark", latin1_flavor_index)
    )
  }
  assert_identical(
    attr(latin1_generated_result$text, "names", exact = TRUE),
    attr(latin1_expected$text, "names", exact = TRUE),
    sprintf("generated by-example flavor %d diverged from captured retained names", latin1_flavor_index)
  )
  assert_identical(
    serialize(get("by_example_latin1", envir = latin1_environment), NULL, version = 3L),
    latin1_generated_before,
    sprintf("generated Latin-1 flavor %d mutated its source", latin1_flavor_index)
  )
}
assert_identical(
  serialize(source_environment$by_example_latin1, NULL, version = 3L),
  latin1_source_before,
  "live Latin-1 by-example normalization mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = latin1_session)))

source_environment$by_example_asis_frame_names <- structure(
  list(v = c("a", "b")),
  names = I("v"),
  class = "data.frame",
  row.names = c(NA_integer_, -2L)
)
assert_identical(
  attr(source_environment$by_example_asis_frame_names, "names", exact = TRUE),
  I("v"),
  "the AsIs frame-name fixture lost its class"
)
asis_frame_names_before <- serialize(
  source_environment$by_example_asis_frame_names,
  NULL,
  version = 3L
)
asis_frame_names_session <- "a4b4c4d4-a4b4-44d4-84b4-a4b4c4d4e4f4"
asis_frame_names_open <- dispatch(
  "openSession",
  list(
    sessionId = asis_frame_names_session,
    variableName = "by_example_asis_frame_names",
    page = page_window()
  )
)
assert_identical(asis_frame_names_open$kind, "page", "the AsIs frame-name source did not open")
asis_frame_names_step <- list(
  id = "by-example-asis-frame-names",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:0", name = "v"))),
    newColumn = "copy",
    examples = I(list(
      list(inputs = I(list("a")), output = "a"),
      list(inputs = I(list("b")), output = "b")
    ))
  )
)
asis_frame_names_preview <- dispatch(
  "previewStep",
  list(
    sessionId = asis_frame_names_session,
    revision = 0L,
    step = asis_frame_names_step,
    page = page_window()
  )
)
assert_identical(
  asis_frame_names_preview$kind,
  "stepPreview",
  "live by-example rejected supported AsIs frame names"
)
asis_frame_names_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = asis_frame_names_session,
    revision = asis_frame_names_preview$revision,
    page = page_window()
  )
)
assert_identical(
  vapply(asis_frame_names_apply$page$schema, `[[`, character(1L), "name", USE.NAMES = FALSE),
  c("v", "copy"),
  "live by-example did not normalize AsIs frame names"
)
asis_frame_names_expected <- real_by_example_column_at(
  unserialize(asis_frame_names_before),
  1L,
  "v",
  "copy",
  "character",
  function(columns) columns[[1L]]
)
asis_frame_names_environment <- new.env(parent = baseenv())
assign(
  "by_example_asis_frame_names",
  unserialize(asis_frame_names_before),
  envir = asis_frame_names_environment
)
eval(parse(text = asis_frame_names_apply$code), envir = asis_frame_names_environment)
asis_frame_names_generated <- get(
  "open_wrangler_result",
  envir = asis_frame_names_environment,
  inherits = FALSE
)
assert_identical(
  serialize(asis_frame_names_generated, NULL, version = 3L),
  serialize(asis_frame_names_expected, NULL, version = 3L),
  "generated by-example diverged from live handling of AsIs frame names"
)
assert_identical(
  serialize(
    get("by_example_asis_frame_names", envir = asis_frame_names_environment, inherits = FALSE),
    NULL,
    version = 3L
  ),
  asis_frame_names_before,
  "generated by-example mutated a source with AsIs frame names"
)
assert_identical(
  serialize(source_environment$by_example_asis_frame_names, NULL, version = 3L),
  asis_frame_names_before,
  "live by-example mutated a source with AsIs frame names"
)
invisible(dispatch("closeSession", list(sessionId = asis_frame_names_session)))

latin1_frame_name <- latin1_repeated_text(1L)
utf8_frame_name <- enc2utf8(latin1_frame_name)
source_environment$by_example_latin1_frame_name <- structure(
  list(c("a", "b")),
  names = latin1_frame_name,
  class = "data.frame",
  row.names = c(NA_integer_, -2L)
)
assert_identical(
  Encoding(attr(source_environment$by_example_latin1_frame_name, "names", exact = TRUE)[[1L]]),
  "latin1",
  "the Latin-1 frame-name fixture lost its encoding mark"
)
latin1_frame_name_before <- serialize(
  source_environment$by_example_latin1_frame_name,
  NULL,
  version = 3L
)
latin1_frame_name_session <- "a5b5c5d5-a5b5-45d5-85b5-a5b5c5d5e5f5"
latin1_frame_name_open <- dispatch(
  "openSession",
  list(
    sessionId = latin1_frame_name_session,
    variableName = "by_example_latin1_frame_name",
    page = page_window()
  )
)
assert_identical(latin1_frame_name_open$kind, "page", "the Latin-1 frame-name source did not open")
assert_identical(
  latin1_frame_name_open$page$schema[[1L]]$name,
  utf8_frame_name,
  "live capture did not normalize a Latin-1 frame name"
)
latin1_frame_name_step <- list(
  id = "by-example-latin1-frame-name",
  kind = "byExample",
  params = list(
    sourceColumns = I(list(list(id = "r:c:0", name = utf8_frame_name))),
    newColumn = "copy",
    examples = I(list(
      list(inputs = I(list("a")), output = "a"),
      list(inputs = I(list("b")), output = "b")
    ))
  )
)
latin1_frame_name_preview <- dispatch(
  "previewStep",
  list(
    sessionId = latin1_frame_name_session,
    revision = 0L,
    step = latin1_frame_name_step,
    page = page_window()
  )
)
assert_identical(
  latin1_frame_name_preview$kind,
  "stepPreview",
  "live by-example rejected a normalized Latin-1 frame reference"
)
latin1_frame_name_apply <- dispatch(
  "applyDraft",
  list(
    sessionId = latin1_frame_name_session,
    revision = latin1_frame_name_preview$revision,
    page = page_window()
  )
)
latin1_frame_name_base <- unserialize(latin1_frame_name_before)
latin1_frame_name_table <- data.table::as.data.table(unserialize(latin1_frame_name_before))
data.table::setnames(latin1_frame_name_table, latin1_frame_name)
latin1_frame_name_qdt <- collapse::qDT(unserialize(latin1_frame_name_before))
data.table::setnames(latin1_frame_name_qdt, latin1_frame_name)
latin1_frame_name_sources <- list(
  latin1_frame_name_base,
  latin1_frame_name_table,
  latin1_frame_name_qdt
)
for (latin1_frame_name_flavor in seq_along(latin1_frame_name_sources)) {
  latin1_frame_name_source <- latin1_frame_name_sources[[latin1_frame_name_flavor]]
  latin1_frame_name_source_before <- serialize(latin1_frame_name_source, NULL, version = 3L)
  latin1_frame_name_expected <- real_by_example_column_at(
    latin1_frame_name_source,
    1L,
    utf8_frame_name,
    "copy",
    "character",
    function(columns) columns[[1L]]
  )
  latin1_frame_name_environment <- new.env(parent = baseenv())
  assign(
    "by_example_latin1_frame_name",
    latin1_frame_name_source,
    envir = latin1_frame_name_environment
  )
  eval(parse(text = latin1_frame_name_apply$code), envir = latin1_frame_name_environment)
  latin1_frame_name_generated <- get(
    "open_wrangler_result",
    envir = latin1_frame_name_environment,
    inherits = FALSE
  )
  assert_identical(
    attr(latin1_frame_name_generated, "names", exact = TRUE),
    attr(latin1_frame_name_expected, "names", exact = TRUE),
    sprintf("generated flavor %d diverged from live Latin-1 frame-name semantics", latin1_frame_name_flavor)
  )
  assert_identical(
    Encoding(attr(latin1_frame_name_generated, "names", exact = TRUE)[[1L]]),
    if (latin1_frame_name_flavor == 1L) "UTF-8" else "latin1",
    sprintf("generated flavor %d used the wrong retained frame-name encoding", latin1_frame_name_flavor)
  )
  assert_identical(
    base::.subset2(latin1_frame_name_generated, 2L),
    base::.subset2(latin1_frame_name_expected, 2L),
    sprintf("generated flavor %d changed the Latin-1 frame-name derived values", latin1_frame_name_flavor)
  )
  assert_identical(
    serialize(
      get("by_example_latin1_frame_name", envir = latin1_frame_name_environment, inherits = FALSE),
      NULL,
      version = 3L
    ),
    latin1_frame_name_source_before,
    sprintf("generated flavor %d mutated its Latin-1 frame-name source", latin1_frame_name_flavor)
  )
}
assert_identical(
  serialize(source_environment$by_example_latin1_frame_name, NULL, version = 3L),
  latin1_frame_name_before,
  "live by-example mutated a Latin-1 frame-name source"
)
invisible(dispatch("closeSession", list(sessionId = latin1_frame_name_session)))

source_environment$by_example_latin1_overflow <- data.frame(
  safe = "visible",
  text = latin1_overflow,
  check.names = FALSE,
  row.names = "latin1-overflow"
)
latin1_overflow_before <- serialize(source_environment$by_example_latin1_overflow, NULL, version = 3L)
latin1_overflow_session <- "a2b2c2d2-a2b2-42d2-82b2-a2b2c2d2e2f2"
latin1_overflow_open <- dispatch(
  "openSession",
  list(
    sessionId = latin1_overflow_session,
    variableName = "by_example_latin1_overflow",
    page = page_window(column_limit = 1L)
  )
)
assert_identical(latin1_overflow_open$kind, "page", "the Latin-1 overflow source did not open")
latin1_overflow_step <- latin1_step
latin1_overflow_step$id <- "by-example-latin1-overflow"
latin1_overflow_step$params$sourceColumns <- I(list(list(id = "r:c:1", name = "text")))
latin1_overflow_preview <- dispatch(
  "previewStep",
  list(
    sessionId = latin1_overflow_session,
    revision = 0L,
    step = latin1_overflow_step,
    page = page_window(column_limit = 1L)
  )
)
assert_identical(latin1_overflow_preview$kind, "error", "live by-example accepted 8194 UTF-8 output bytes")
assert_identical(
  serialize(source_environment$by_example_latin1_overflow, NULL, version = 3L),
  latin1_overflow_before,
  "failed live Latin-1 by-example normalization mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = latin1_overflow_session)))

latin1_overflow_environment <- new.env(parent = baseenv())
latin1_generated_overflow_source <- data.frame(
  text = latin1_overflow,
  check.names = FALSE,
  row.names = "latin1-overflow"
)
latin1_generated_overflow_before <- serialize(latin1_generated_overflow_source, NULL, version = 3L)
assign(
  "by_example_latin1",
  latin1_generated_overflow_source,
  envir = latin1_overflow_environment
)
# Generated R code does not enforce the UI 8192-byte cell limit;
# verify it runs cleanly on long text without mutating the source.
eval(parse(text = latin1_apply$code), envir = latin1_overflow_environment)
assert_identical(
  serialize(get("by_example_latin1", envir = latin1_overflow_environment), NULL, version = 3L),
  latin1_generated_overflow_before,
  "generated Latin-1 by-example evaluation mutated its source"
)

oversized_element_name <- strrep("n", 8193L)
source_environment$by_example_name_overflow <- structure(
  list(safe = "visible", text = setNames("ok", oversized_element_name)),
  names = c("safe", "text"),
  class = "data.frame",
  row.names = "name-overflow"
)
assert_identical(
  attr(base::.subset2(source_environment$by_example_name_overflow, 2L), "names", exact = TRUE),
  oversized_element_name,
  "the output-name overflow fixture lost its names attribute"
)
name_overflow_before <- serialize(source_environment$by_example_name_overflow, NULL, version = 3L)
name_overflow_session <- "a3b3c3d3-a3b3-43d3-83b3-a3b3c3d3e3f3"
name_overflow_open <- dispatch(
  "openSession",
  list(
    sessionId = name_overflow_session,
    variableName = "by_example_name_overflow",
    page = page_window(column_limit = 1L)
  )
)
assert_identical(name_overflow_open$kind, "page", "the output-name overflow source did not open")
name_overflow_step <- latin1_step
name_overflow_step$id <- "by-example-output-name-overflow"
name_overflow_step$params$sourceColumns <- I(list(list(id = "r:c:1", name = "text")))
name_overflow_preview <- dispatch(
  "previewStep",
  list(
    sessionId = name_overflow_session,
    revision = 0L,
    step = name_overflow_step,
    page = page_window(column_limit = 1L)
  )
)
assert_identical(name_overflow_preview$kind, "error", "live by-example accepted an 8193-byte output name")
assert_identical(
  serialize(source_environment$by_example_name_overflow, NULL, version = 3L),
  name_overflow_before,
  "failed live output-name validation mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = name_overflow_session)))

generated_name_overflow_source <- structure(
  list(text = setNames("ok", oversized_element_name)),
  names = "text",
  class = "data.frame",
  row.names = "name-overflow"
)
assert_identical(
  attr(base::.subset2(generated_name_overflow_source, 1L), "names", exact = TRUE),
  oversized_element_name,
  "the generated output-name overflow fixture lost its names attribute"
)
generated_name_overflow_sources <- list(
  generated_name_overflow_source,
  data.table::as.data.table(generated_name_overflow_source),
  collapse::qDT(generated_name_overflow_source)
)
for (name_overflow_source in generated_name_overflow_sources) {
  data.table::setattr(base::.subset2(name_overflow_source, 1L), "names", oversized_element_name)
  generated_name_overflow_before <- serialize(name_overflow_source, NULL, version = 3L)
  source_environment$by_example_name_overflow <- name_overflow_source
  opened <- dispatch("openSession", list(
    sessionId = name_overflow_session, variableName = "by_example_name_overflow", page = page_window()
  ))
  assert_identical(opened$kind, "page", "the named source flavor did not open")
  preview <- dispatch("previewStep", list(
    sessionId = name_overflow_session, revision = 0L, step = latin1_step, page = page_window()
  ))
  assert_identical(preview$kind, "error", "live by-example accepted an oversized derived name")
  assert_identical(preview$code, "unsupported_frame", "the oversized output-name diagnostic code changed")
  assert_identical(
    preview$message, "byExample output name row 1 exceeds 8192 UTF-8 bytes",
    "live by-example failed before validating the oversized derived name"
  )
  invisible(dispatch("closeSession", list(sessionId = name_overflow_session)))

  generated_name_overflow_environment <- new.env(parent = baseenv())
  assign("by_example_latin1", name_overflow_source, envir = generated_name_overflow_environment)
  eval(parse(text = latin1_apply$code), envir = generated_name_overflow_environment)
  assert_identical(
    serialize(get("by_example_latin1", envir = generated_name_overflow_environment), NULL, version = 3L),
    generated_name_overflow_before,
    "generated output-name evaluation mutated its source"
  )
  assert_identical(
    serialize(source_environment$by_example_name_overflow, NULL, version = 3L), generated_name_overflow_before,
    "failed live output-name validation mutated its source"
  )
}
