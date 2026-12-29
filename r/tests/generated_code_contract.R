source("r/openwrangler_runtime/frame_contract.R", local = FALSE)
source("r/openwrangler_runtime/kernel_exports.R", local = FALSE)
source("r/openwrangler_runtime/kernel_agent.R", local = FALSE)

assert_true <- function(condition, message) {
  if (!isTRUE(condition)) stop(message, call. = FALSE)
}

assert_identical <- function(actual, expected, message) {
  if (!identical(actual, expected)) {
    stop(sprintf("%s\nExpected: %s\nActual: %s", message, paste(deparse(expected), collapse = " "), paste(deparse(actual), collapse = " ")), call. = FALSE)
  }
}

assert_same_frame <- function(live, generated, label) {
  assert_identical(names(generated), names(live), paste(label, "column names differ"))
  assert_identical(nrow(generated), nrow(live), paste(label, "row count differs"))
  for (i in seq_along(live)) {
    a <- live[[i]]
    b <- generated[[i]]
    if (is.double(a) && !is.object(a) && is.double(b) && !is.object(b)) {
      assert_identical(is.nan(b), is.nan(a), sprintf("%s col %s NaN mask differs", label, names(live)[[i]]))
      assert_identical(is.na(b) & !is.nan(b), is.na(a) & !is.nan(a), sprintf("%s col %s NA mask differs", label, names(live)[[i]]))
      keep <- !is.na(a) & !is.nan(a)
      if (any(keep)) {
        diff <- max(abs(a[keep] - b[keep]))
        assert_true(diff <= 1e-9, sprintf("%s col %s double values differ (max diff %.12g)", label, names(live)[[i]], diff))
      }
    } else if (inherits(a, "POSIXct") && inherits(b, "POSIXct")) {
      assert_identical(as.double(b), as.double(a), sprintf("%s col %s POSIXct instants differ", label, names(live)[[i]]))
    } else if (inherits(a, "difftime") && inherits(b, "difftime")) {
      assert_identical(as.double(b, units = "secs"), as.double(a, units = "secs"), sprintf("%s col %s difftime differs", label, names(live)[[i]]))
    } else {
      assert_identical(unname(b), unname(a), sprintf("%s col %s values differ", label, names(live)[[i]]))
    }
  }
}

STEP_TITLES <- c(
  sortRows = "Sort rows",
  filterRows = "Filter rows",
  dropMissingRows = "Drop missing rows",
  fillMissingValues = "Fill missing values",
  dropDuplicates = "Drop duplicates",
  markDuplicates = "Mark duplicates",
  selectColumns = "Select columns",
  dropColumns = "Drop columns",
  renameColumn = "Rename column",
  cloneColumn = "Clone column",
  extractStructFields = "Extract struct fields",
  explodeList = "Explode list",
  castColumn = "Convert type",
  formula = "Formula column",
  conditionalColumn = "Conditional column",
  expression = "Expression column",
  textLength = "Text length",
  oneHotEncode = "One-hot encode",
  multiLabelBinarize = "Multi-label binarize",
  findReplace = "Find and replace",
  replaceMatches = "Replace matches",
  stripText = "Strip text",
  splitText = "Split text",
  splitTextColumns = "Split text into columns",
  extractRegexGroup = "Extract regex group",
  capitalizeText = "Capitalize",
  lowerText = "Lowercase",
  upperText = "Uppercase",
  denseRank = "Dense rank",
  minMaxScale = "Min-max scale",
  roundNumber = "Round",
  floorNumber = "Floor",
  ceilNumber = "Ceiling",
  formatDatetime = "Format datetime",
  extractDatetimePart = "Extract datetime part",
  truncateDatetime = "Truncate datetime",
  dateDiff = "Date difference",
  dateAdd = "Add to date",
  convertTimezone = "Convert timezone",
  pivotLonger = "Pivot longer",
  pivotWider = "Pivot wider",
  lookupColumns = "Look up columns",
  groupBy = "Group and aggregate",
  byExample = "Transform by example",
  customCode = "Custom code",
  sliceRows = "Slice rows",
  combineColumns = "Combine columns",
  appendFile = "Append rows",
  joinTables = "Join tables",
  windowFunction = "Window function",
  binColumn = "Bin values"
)

assert_readable_r <- function(code, step_kinds, label, max_lines = NULL) {
  assert_true(is.character(code) && length(code) == 1L && nzchar(code), paste(label, "generated empty code"))
  parse(text = code, keep.source = FALSE)
  assert_true(grepl("clean_data <- function\\(df\\)", code, perl = TRUE), paste(label, "missing clean_data <- function(df)"))
  assert_true(!grepl("(?<![A-Za-z0-9_])\\.ow_", code, perl = TRUE), paste(label, "leaked private .ow_ identifier"))
  assert_true(!grepl("base::evalq", code, fixed = TRUE), paste(label, "wrapped generated R in base::evalq"))
  assert_true(!grepl("list2env", code, fixed = TRUE), paste(label, "leaked list2env wrapper"))
  assert_true(!grepl("bindingIsActive", code, fixed = TRUE), paste(label, "leaked bindingIsActive guard"))
  assert_true(!grepl("Open Wrangler", code, fixed = TRUE), paste(label, "leaked Open Wrangler brand string into generated code"))
  assert_true(!grepl("__open_wrangler_internal_row_id_", code, fixed = TRUE), paste(label, "leaked internal row id into generated code"))
  assert_true(!grepl("requireNamespace\\(", code, perl = TRUE), paste(label, "emitted defensive requireNamespace guard"))
  lines <- strsplit(code, "\n", fixed = TRUE)[[1L]]
  for (kind in step_kinds) {
    title <- unname(STEP_TITLES[[kind]])
    assert_true(any(trimws(lines) == paste0("# ", title)), sprintf("%s missing catalog title comment '# %s'", label, title))
  }
  # Every nested helper inside clean_data must be preceded by a one-line # comment.
  helper_idxs <- grep("^  [a-z][a-z0-9_]* <- function\\(", lines, perl = TRUE)
  for (hi in helper_idxs) {
    assert_true(hi > 1L && grepl("^  # .+", lines[[hi - 1L]], perl = TRUE), sprintf("%s helper on line %d lacks one-line # comment: %s", label, hi, lines[[hi]]))
  }
  if (!is.null(max_lines)) {
    assert_true(length(lines) <= max_lines, sprintf("%s exceeded line limit: %d > %d", label, length(lines), max_lines))
  }
  length(lines)
}

build_fixture_frame <- function(plan_doc, cols = NULL) {
  specs <- plan_doc$source$columns
  if (!is.null(cols)) {
    specs <- Filter(function(c) c$name %in% cols, specs)
  }
  out <- list()
  for (spec in specs) {
    vals <- spec$values
    nm <- spec$name
    tp <- spec$type
    col <- if (identical(tp, "integer")) {
      vapply(vals, function(v) if (is.null(v)) NA_integer_ else as.integer(v), integer(1L))
    } else if (identical(tp, "float")) {
      vapply(vals, function(v) {
        if (is.null(v)) return(NA_real_)
        if (is.list(v) && isTRUE(v[["$nan"]])) return(NaN)
        as.double(v)
      }, double(1L))
    } else if (identical(tp, "decimal")) {
      vapply(vals, function(v) if (is.null(v)) NA_real_ else as.double(v), double(1L))
    } else if (identical(tp, "boolean")) {
      vapply(vals, function(v) if (is.null(v)) NA else isTRUE(v), logical(1L))
    } else if (identical(tp, "string")) {
      vapply(vals, function(v) if (is.null(v)) NA_character_ else as.character(v), character(1L))
    } else if (identical(tp, "date")) {
      as.Date(vapply(vals, function(v) if (is.null(v)) NA_character_ else as.character(v), character(1L)))
    } else if (identical(tp, "datetime")) {
      raw <- vapply(vals, function(v) if (is.null(v)) NA_character_ else sub("Z$", "", as.character(v)), character(1L))
      as.POSIXct(raw, format = "%Y-%m-%dT%H:%M:%OS", tz = "UTC")
    } else if (identical(tp, "duration")) {
      as.difftime(vapply(vals, function(v) if (is.null(v)) NA_real_ else as.double(v), double(1L)), units = "secs")
    } else if (identical(tp, "list")) {
      lapply(vals, function(v) if (is.null(v)) NULL else vapply(v, as.integer, integer(1L)))
    } else if (identical(tp, "struct")) {
      lapply(vals, function(v) {
        if (is.null(v)) return(NULL)
        list(
          city = if (is.null(v$city)) NA_character_ else as.character(v$city),
          zip = if (is.null(v$zip)) NA_character_ else as.character(v$zip)
        )
      })
    } else {
      stop(sprintf("Unsupported fixture column type: %s", tp), call. = FALSE)
    }
    out[[nm]] <- col
  }
  df <- structure(out, class = "data.frame", row.names = c(NA_integer_, -length(out[[1L]])))
  df
}

resolve_params <- function(value, schema_by_name, fixture_root) {
  if (is.list(value) && !is.null(names(value))) {
    if (identical(names(value), "$column")) {
      nm <- value[["$column"]]
      return(list(id = unname(schema_by_name[[nm]]), name = nm))
    }
    if (identical(names(value), "$fixtureLookup")) {
      rel <- value[["$fixtureLookup"]]
      path <- normalizePath(file.path(fixture_root, rel), winslash = "/", mustWork = TRUE)
      ext <- tolower(sub("^.*\\.", "", rel))
      fmt <- if (identical(ext, "ndjson")) "jsonl" else ext
      return(list(path = path, format = fmt))
    }
    if (identical(names(value), "$engine")) {
      return(value[["$engine"]][["r"]])
    }
    res <- list()
    for (k in names(value)) {
      res[k] <- list(resolve_params(value[[k]], schema_by_name, fixture_root))
    }
    return(res)
  }
  if (is.list(value)) {
    return(I(lapply(value, resolve_params, schema_by_name = schema_by_name, fixture_root = fixture_root)))
  }
  value
}

run_r_plan <- function(frame, steps, library, fixture_root) {
  src_env <- new.env(parent = baseenv())
  src_env$fixture_df <- frame
  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, src_env)
  on.exit(agent$dispose(), add = TRUE)
  sid <- "11111111-2222-4333-8444-555555555555"
  req_num <- 0L
  send <- function(kind, payload) {
    req_num <<- req_num + 1L
    rid <- sprintf("11111111-2222-4333-8444-%012d", req_num)
    raw <- agent$dispatch_json(jsonlite::toJSON(
      list(
        protocolVersion = openwrangler_r_kernel_agent$protocol_version,
        requestId = rid,
        priority = "interactive",
        request = c(list(kind = kind), payload)
      ),
      auto_unbox = TRUE, null = "null", na = "null"
    ))
    envelope <- jsonlite::fromJSON(raw, simplifyVector = FALSE)
    if (!identical(envelope$protocolVersion, openwrangler_r_kernel_agent$protocol_version) ||
        !identical(envelope$requestId, rid)) {
      stop(sprintf("[%s/%s] R response envelope changed correlation", library, kind), call. = FALSE)
    }
    resp <- envelope$response
    if (identical(resp$kind, "error")) stop(sprintf("[%s/%s] %s", library, kind, resp$message), call. = FALSE)
    resp
  }
  pw <- list(rowOffset = 0L, rowLimit = 20L, columnOffset = 0L, columnLimit = 50L, view = list(filters = I(list()), sorts = I(list())))
  opened <- send("openSession", list(
    sessionId = sid, variableName = "fixture_df", library = library,
    page = pw
  ))
  rev <- if (!is.null(opened$revision)) opened$revision else if (!is.null(opened$metadata$revision)) opened$metadata$revision else 0L
  schema <- if (!is.null(opened$schema)) opened$schema else if (!is.null(opened$metadata$schema)) opened$metadata$schema else opened$page$schema
  last_code <- ""
  step_kinds <- character()
  for (i in seq_along(steps)) {
    spec <- steps[[i]]
    by_name <- setNames(vapply(schema, `[[`, character(1L), "id"), vapply(schema, `[[`, character(1L), "name"))
    params <- resolve_params(spec$params, by_name, fixture_root)
    if (identical(spec$kind, "replaceMatches") && identical(params$spelling, "python")) params$spelling <- "r"
    step_obj <- list(id = sprintf("s%d", i), kind = spec$kind, params = params)
    prev <- send("previewStep", list(sessionId = sid, revision = as.integer(rev), step = step_obj, page = pw))
    prev_rev <- if (!is.null(prev$revision)) prev$revision else if (!is.null(prev$metadata$revision)) prev$metadata$revision else rev + 1L
    applied <- send("applyDraft", list(sessionId = sid, revision = as.integer(prev_rev), page = pw))
    rev <- if (!is.null(applied$revision)) applied$revision else if (!is.null(applied$metadata$revision)) applied$metadata$revision else prev_rev + 1L
    schema <- if (!is.null(applied$schema)) applied$schema else if (!is.null(applied$metadata$schema)) applied$metadata$schema else applied$page$schema
    last_code <- applied$code
    step_kinds <- c(step_kinds, spec$kind)
  }
  # Read the committed dataframe from the agent's session store for exact R equality.
  sessions_env <- get("sessions", envir = environment(agent$dispatch_json), inherits = FALSE)
  live <- get(sid, envir = sessions_env, inherits = FALSE)$committed$snapshot
  send("closeSession", list(sessionId = sid))

  gen_env <- new.env(parent = baseenv())
  gen_env$fixture_df <- frame
  eval(parse(text = last_code, keep.source = FALSE), envir = gen_env)
  generated <- get("open_wrangler_result", envir = gen_env, inherits = FALSE)
  list(live = live, generated = generated, code = last_code, step_kinds = step_kinds)
}

plan_doc <- jsonlite::fromJSON("fixtures/generated-code-plans.json", simplifyVector = FALSE)
fixture_root <- "fixtures/generated-code-lookup"
libraries <- c("base", "dplyr", "data.table", "collapse")

ONE_STEP_LINE_LIMITS <- c(
  sortRows = 16L,
  filterRows = 16L,
  dropMissingRows = 15L,
  fillMissingValues = 16L,
  dropDuplicates = 15L,
  markDuplicates = 38L,
  selectColumns = 14L,
  dropColumns = 14L,
  renameColumn = 16L,
  cloneColumn = 16L,
  extractStructFields = 58L,
  explodeList = 72L,
  castColumn = 16L,
  formula = 16L,
  conditionalColumn = 16L,
  expression = 45L,
  textLength = 16L,
  oneHotEncode = 36L,
  multiLabelBinarize = 51L,
  findReplace = 16L,
  replaceMatches = 60L,
  stripText = 16L,
  splitText = 40L,
  splitTextColumns = 44L,
  extractRegexGroup = 46L,
  capitalizeText = 16L,
  lowerText = 16L,
  upperText = 16L,
  denseRank = 16L,
  minMaxScale = 34L,
  roundNumber = 16L,
  floorNumber = 16L,
  ceilNumber = 16L,
  formatDatetime = 34L,
  extractDatetimePart = 24L,
  truncateDatetime = 40L,
  dateDiff = 16L,
  dateAdd = 48L,
  convertTimezone = 46L,
  pivotLonger = 90L,
  pivotWider = 80L,
  lookupColumns = 78L,
  groupBy = 20L,
  byExample = 23L,
  customCode = 44L,
  sliceRows = 100L,
  combineColumns = 32L,
  appendFile = 73L,
  joinTables = 102L,
  windowFunction = 58L,
  binColumn = 36L
)

MULTI_STEP_LINE_LIMITS <- c(
  `tidy-customer-order` = 52L,
  `active-region-summary` = 30L,
  `tag-features` = 76L,
  `reshape-prices` = 100L,
  `chained-formula` = 68L,
  `window-analytics` = 136L
)

cat("=== Testing all one-step plans across 4 R libraries ===\n")
counts_base <- list()
for (kind in setdiff(names(plan_doc$oneStep), "sqlQuery")) {
  spec <- plan_doc$oneStep[[kind]]
  frame <- build_fixture_frame(plan_doc, spec$columns)
  limit <- unname(ONE_STEP_LINE_LIMITS[[kind]])
  for (lib in libraries) {
    res <- tryCatch(run_r_plan(frame, spec$steps, lib, fixture_root), error = function(e) stop(sprintf("[%s/%s] %s", lib, kind, conditionMessage(e)), call. = FALSE))
    n_lines <- assert_readable_r(res$code, res$step_kinds, sprintf("%s/%s", lib, kind), max_lines = limit)
    assert_true(!grepl("restore_frame", res$code, fixed = TRUE), sprintf("%s/%s emitted restore_frame on plain data.frame", lib, kind))
    if (identical(kind, "expression")) {
      assert_true(!grepl("expression_value_", res$code, fixed = TRUE), sprintf("%s/%s emitted SSA expression_value_ temporaries", lib, kind))
    }
    assert_same_frame(res$live, res$generated, sprintf("%s/%s", lib, kind))
    if (identical(lib, "base")) counts_base[[kind]] <- n_lines
  }
}
cat(sprintf("All %d one-step plans passed across all 4 R libraries!\n", length(setdiff(names(plan_doc$oneStep), "sqlQuery"))))
for (kind in names(counts_base)) {
  cat(sprintf("  %-22s %3d lines (base)\n", kind, counts_base[[kind]]))
}

cat("=== Testing all multi-step plans across 4 R libraries ===\n")
for (spec in plan_doc$multiStep) {
  frame <- build_fixture_frame(plan_doc, spec$columns)
  limit <- unname(MULTI_STEP_LINE_LIMITS[[spec$name]])
  for (lib in libraries) {
    res <- run_r_plan(frame, spec$steps, lib, fixture_root)
    n_lines <- assert_readable_r(res$code, res$step_kinds, sprintf("%s/%s", lib, spec$name), max_lines = limit)
    assert_true(!grepl("restore_frame", res$code, fixed = TRUE), sprintf("%s/%s emitted restore_frame on plain data.frame", lib, spec$name))
    if (identical(lib, "data.table") && spec$name %in% c("active-region-summary", "tidy-customer-order")) {
      dt_in <- lengths(regmatches(res$code, gregexpr("data\\.table::as\\.data\\.table\\(", res$code, perl = TRUE)))
      dt_out <- lengths(regmatches(res$code, gregexpr("as\\.data\\.frame\\(df\\)", res$code, perl = TRUE)))
      assert_true(dt_in <= 1L && dt_out <= 1L, sprintf("data.table/%s round-tripped as.data.table/as.data.frame (%d in, %d out)", spec$name, dt_in, dt_out))
    }
    assert_same_frame(res$live, res$generated, sprintf("%s/%s", lib, spec$name))
    if (identical(lib, "base")) cat(sprintf("  %-22s %3d lines (base)\n", spec$name, n_lines))
  }
}
cat("All multi-step plans passed across all 4 R libraries!\n")

cat("=== Testing family parity (integer/integer64, character/factor/ordered, difftime units, POSIXct) ===\n")
for (lib in libraries) {
  # Integer family: compile on integer, run on bit64::integer64
  int_tmpl <- data.frame(qty = c(2L, NA_integer_, 10L), stringsAsFactors = FALSE)
  int_steps <- list(
    list(kind = "fillMissingValues", params = list(column = list(`$column` = "qty"), replacement = list(kind = "integer", value = "3"))),
    list(kind = "filterRows", params = list(filterModel = list(logic = "and", filters = list(list(column = list(`$column` = "qty"), type = "integer", logic = "and", predicates = list(list(kind = "predicate", operator = "gte", value = 3)))), sort = list()))),
    list(kind = "formula", params = list(leftColumn = list(`$column` = "qty"), operator = "add", value = "4", newColumn = "qty_plus"))
  )
  int_res <- run_r_plan(int_tmpl, int_steps, lib, fixture_root)
  assert_readable_r(int_res$code, int_res$step_kinds, paste(lib, "integer-family"))
  i64_df <- data.frame(qty = bit64::as.integer64(c(2, NA, 10)), stringsAsFactors = FALSE)
  i64_live <- run_r_plan(i64_df, int_steps, lib, fixture_root)$live
  e <- new.env(parent = baseenv()); e$fixture_df <- i64_df
  eval(parse(text = int_res$code, keep.source = FALSE), envir = e)
  assert_same_frame(i64_live, e$open_wrangler_result, paste(lib, "integer->integer64"))

  # Text family: compile on character, run on factor and ordered
  txt_tmpl <- data.frame(tag = c("alpha", NA_character_, "beta"), stringsAsFactors = FALSE)
  txt_steps <- list(
    list(kind = "filterRows", params = list(filterModel = list(logic = "and", filters = list(list(column = list(`$column` = "tag"), type = "string", logic = "and", predicates = list(list(kind = "predicate", operator = "notEquals", value = "beta")))), sort = list()))),
    list(kind = "upperText", params = list(column = list(`$column` = "tag"), newColumn = "upper_tag"))
  )
  txt_res <- run_r_plan(txt_tmpl, txt_steps, lib, fixture_root)
  for (fac in list(factor(c("alpha", NA, "beta")), ordered(c("alpha", NA, "beta"), levels = c("beta", "alpha")))) {
    fac_df <- data.frame(tag = fac, stringsAsFactors = FALSE)
    fac_live <- run_r_plan(fac_df, txt_steps, lib, fixture_root)$live
    e <- new.env(parent = baseenv()); e$fixture_df <- fac_df
    eval(parse(text = txt_res$code, keep.source = FALSE), envir = e)
    assert_same_frame(fac_live, e$open_wrangler_result, paste(lib, "character->factor"))
  }

  # Duration family: compile on secs, run on mins and hours
  dur_tmpl <- data.frame(elapsed = as.difftime(c(5, NA, 120), units = "secs"), stringsAsFactors = FALSE)
  dur_steps <- list(
    list(kind = "filterRows", params = list(filterModel = list(logic = "and", filters = list(list(column = list(`$column` = "elapsed"), type = "duration", logic = "and", predicates = list(list(kind = "predicate", operator = "gt", value = "00:00:30")))), sort = list())))
  )
  dur_res <- run_r_plan(dur_tmpl, dur_steps, lib, fixture_root)
  for (unit in c("mins", "hours")) {
    d_df <- data.frame(elapsed = as.difftime(c(5 / 60, NA, 2), units = "mins"), stringsAsFactors = FALSE)
    if (identical(unit, "hours")) d_df$elapsed <- as.difftime(c(5 / 3600, NA, 120 / 3600), units = "hours")
    d_live <- run_r_plan(d_df, dur_steps, lib, fixture_root)$live
    e <- new.env(parent = baseenv()); e$fixture_df <- d_df
    eval(parse(text = dur_res$code, keep.source = FALSE), envir = e)
    assert_same_frame(d_live, e$open_wrangler_result, paste(lib, "difftime->", unit))
  }

  # Duration One-hot naming: shared timedelta text across units, negative, and fractional durations
  oh_dur_df <- data.frame(
    elapsed = as.difftime(c(3600, -1, 0, 86400 + 7200 + 180 + 4.5, NA), units = "secs"),
    stringsAsFactors = FALSE
  )
  oh_dur_steps <- list(
    list(kind = "oneHotEncode", params = list(columns = list(list(`$column` = "elapsed")), prefixSeparator = "_", dropOriginal = FALSE))
  )
  oh_dur_res <- run_r_plan(oh_dur_df, oh_dur_steps, lib, fixture_root)
  assert_identical(
    names(oh_dur_res$live),
    c("elapsed", "elapsed_-1 day, 23:59:59", "elapsed_0:00:00", "elapsed_1 day, 2:03:04.500000", "elapsed_1:00:00"),
    paste(lib, "live oneHotEncode duration names differ")
  )
  assert_same_frame(oh_dur_res$live, oh_dur_res$generated, paste(lib, "oneHotEncode duration"))
}
cat("Family parity passed across all 4 R libraries!\n")

cat("=== Testing generated code omits defensive preamble and reuses across numeric types ===\n")
clean_src <- data.frame(revenue = c(10.5, 20.0), stringsAsFactors = FALSE)
clean_steps <- list(
  list(kind = "formula", params = list(leftColumn = list(`$column` = "revenue"), operator = "multiply", value = 1.15, newColumn = "projected_revenue"))
)
clean_res <- run_r_plan(clean_src, clean_steps, "base", fixture_root)
assert_true(!grepl("type_error", clean_res$code, fixed = TRUE), "generated R code should not emit type_error")
assert_true(!grepl("# Stop if the data differs", clean_res$code, fixed = TRUE), "generated R code should not emit defensive schema guard")
reused_env <- new.env(parent = baseenv()); reused_env$fixture_df <- data.frame(revenue = c(10L, 20L), stringsAsFactors = FALSE)
eval(parse(text = clean_res$code, keep.source = FALSE), envir = reused_env)
assert_identical(reused_env$open_wrangler_result$projected_revenue, c(11.5, 23.0), "float formula script should work on integer column")

cat("=== Testing expression semantics and parity across all 4 R libraries ===\n")
expression_literal <- function(value) list(kind = "literal", value = value)
expression_node <- function(value) {
  if (is.list(value) && !is.null(value$kind)) value else expression_literal(value)
}
expression_column <- function(name, column_type) {
  list(kind = "column", column = list(`$column` = name), columnType = column_type)
}
expression_call <- function(function_name, ...) {
  list(
    kind = "call",
    `function` = function_name,
    arguments = I(lapply(list(...), expression_node))
  )
}
expression_binary <- function(operator, left, right) {
  list(
    kind = "binary",
    operator = operator,
    left = expression_node(left),
    right = expression_node(right)
  )
}
expression_condition <- function(name, column_type, operator, ...) {
  predicate <- c(list(kind = "predicate", operator = operator), list(...))
  list(kind = "condition", column = list(`$column` = name), columnType = column_type, predicate = predicate)
}
expression_step <- function(new_column, result_type, expression) {
  list(
    kind = "expression",
    params = list(newColumn = new_column, resultType = result_type, expression = expression)
  )
}

price_node <- expression_column("price", "float")
discount_node <- expression_column("discount", "float")
customer_node <- expression_column("customer", "string")
expression_steps <- list(
  expression_step(
    "expr_arithmetic",
    "float",
    expression_call(
      "round",
      expression_binary("multiply", expression_binary("subtract", price_node, expression_column("units", "integer")), discount_node),
      2
    )
  ),
  expression_step("expr_power", "float", expression_call("round", expression_binary("power", price_node, 2), 1)),
  expression_step(
    "expr_modulo",
    "float",
    expression_call(
      "round",
      expression_binary("modulo", expression_binary("subtract", discount_node, 1), 0.3),
      2
    )
  ),
  expression_step(
    "expr_divide",
    "float",
    expression_call("round", expression_call("coalesce", expression_binary("divide", price_node, discount_node), -1), 3)
  ),
  expression_step(
    "expr_zero_divide",
    "float",
    expression_call("round", expression_call("coalesce", expression_binary("divide", 1, discount_node), -99), 3)
  ),
  expression_step(
    "expr_log",
    "float",
    expression_call("round", expression_call("log", expression_binary("subtract", price_node, 10)), 4)
  ),
  expression_step(
    "expr_sqrt",
    "float",
    expression_call("round", expression_call("sqrt", expression_binary("subtract", price_node, 24.5)), 4)
  ),
  expression_step(
    "expr_abs_clip",
    "float",
    expression_call(
      "round",
      expression_call(
        "clip",
        expression_call("abs", expression_binary("subtract", price_node, 20)),
        0,
        10
      ),
      2
    )
  ),
  expression_step(
    "expr_coalesce",
    "float",
    expression_call("coalesce", price_node, expression_column("units", "integer"), 99)
  ),
  expression_step(
    "expr_string",
    "string",
    expression_call(
      "concat",
      expression_call("lower", expression_call("trim", customer_node)),
      "|",
      expression_call(
        "upper",
        expression_call("coalesce", expression_column("region", "string"), "none")
      )
    )
  ),
  expression_step(
    "expr_length",
    "float",
    expression_call("length", expression_call("trim", customer_node))
  ),
  expression_step(
    "expr_case",
    "float",
    list(
      kind = "case",
      branches = I(list(
        list(
          when = expression_condition("price", "float", "isNaN"),
          then = expression_literal(NULL)
        ),
        list(
          when = expression_condition("price", "float", "isNull"),
          then = expression_call("coalesce", price_node, -1)
        ),
        list(
          when = list(
            kind = "logic",
            operator = "and",
            operands = I(list(
              expression_condition("region", "string", "equals", value = "North"),
              expression_condition("active", "boolean", "equals", value = TRUE)
            ))
          ),
          then = expression_call(
            "clip",
            expression_call(
              "round",
              expression_call(
                "sqrt",
                expression_call(
                  "abs",
                  expression_binary("multiply", price_node, expression_column("units", "integer"))
                )
              ),
              2
            ),
            0,
            100
          )
        ),
        list(
          when = list(
            kind = "logic",
            operator = "not",
            operands = I(list(
              expression_condition("delivered_on", "date", "gte", value = "2024-07-01")
            ))
          ),
          then = expression_call(
            "clip",
            expression_binary("divide", price_node, 2),
            0,
            15
          )
        )
      )),
      otherwise = expression_literal(7.5)
    )
  ),
  expression_step(
    "expr_boolean",
    "boolean",
    list(
      kind = "case",
      branches = I(list(
        list(
          when = expression_condition("price", "float", "isNull"),
          then = expression_literal(NULL)
        ),
        list(
          when = expression_condition("region", "string", "contains", value = "th"),
          then = expression_literal(TRUE)
        ),
        list(
          when = expression_condition("price", "float", "isNaN"),
          then = expression_literal(FALSE)
        )
      )),
      otherwise = list(
        kind = "logic",
        operator = "and",
        operands = I(list(
          expression_condition("active", "boolean", "equals", value = TRUE),
          expression_condition("delivered_on", "date", "gte", value = "2024-07-01")
        ))
      )
    )
  )
)

expression_frame <- data.frame(
  price = c(19.99, 24.5, NA_real_, NaN, 10, 8.5, 19.99, 12),
  units = c(12L, 8L, NA_integer_, 15L, 20L, 5L, 12L, 9L),
  discount = c(0.05, 0.1, 0, NA_real_, 0.15, 0.2, 0.05, 0.1),
  active = c(TRUE, FALSE, NA, TRUE, FALSE, TRUE, NA, FALSE),
  region = c("North", "South", "North", NA, "East", "West", "North", "South"),
  customer = c("  Acme Corp ", "beta LLC", "Beta LLC", NA, "\u00c9lodie", "stra\u00dfe GmbH", "  Acme Corp ", "gamma inc"),
  delivered_on = as.Date(c(
    "2024-01-20", "2024-02-25", "2024-03-15", NA, "2024-05-18", "2024-07-05", "2024-07-10", "2024-08-25"
  )),
  stringsAsFactors = FALSE
)
expression_expected <- list(
  expr_arithmetic = c(0.4, 1.65, NA, NA, -1.5, 0.7, 0.4, 0.3),
  expr_power = c(399.6, 600.2, NA, NA, 100, 72.2, 399.6, 144),
  expr_modulo = c(0.25, 0, 0.2, NA, 0.05, 0.1, 0.25, 0),
  expr_divide = c(399.8, 245, -1, -1, 66.667, 42.5, 399.8, 120),
  expr_zero_divide = c(20, 10, -99, -99, 6.667, 5, 20, 10),
  expr_log = c(2.3016, 2.6741, NA, NA, NA, NA, 2.3016, 0.6931),
  expr_sqrt = c(NA, 0, NA, NA, NA, NA, NA, NA),
  expr_abs_clip = c(0.01, 4.5, NA, NA, 10, 10, 0.01, 8),
  expr_coalesce = c(19.99, 24.5, 99, 15, 10, 8.5, 19.99, 12),
  expr_string = c(
    "acme corp|NORTH", "beta llc|SOUTH", "beta llc|NORTH", NA,
    "\u00e9lodie|EAST", "stra\u00dfe gmbh|WEST", "acme corp|NORTH", "gamma inc|SOUTH"
  ),
  expr_length = c(9, 8, 8, NA, 6, 11, 9, 9),
  expr_case = c(15.49, 12.25, -1, NA, 5, 7.5, 7.5, 7.5),
  expr_boolean = c(TRUE, TRUE, NA, FALSE, FALSE, TRUE, TRUE, TRUE)
)
assert_expression_column <- function(frame, name, expected, label) {
  actual <- unname(frame[[name]])
  if (is.double(expected)) {
    assert_true(!any(is.nan(actual)), paste(label, "returned a non-finite numeric value"))
    assert_identical(is.na(actual), is.na(expected), paste(label, "missing-value mask differs"))
    present <- !is.na(expected)
    assert_true(
      all(abs(actual[present] - expected[present]) <= 1e-9),
      paste(label, "numeric values differ")
    )
  } else {
    assert_identical(actual, unname(expected), paste(label, "values differ"))
  }
}
for (lib in libraries) {
  result <- run_r_plan(expression_frame, expression_steps, lib, fixture_root)
  assert_readable_r(result$code, result$step_kinds, paste(lib, "expression semantics"))
  assert_same_frame(result$live, result$generated, paste(lib, "expression live/generated parity"))
  for (name in names(expression_expected)) {
    assert_expression_column(
      result$live,
      name,
      expression_expected[[name]],
      paste(lib, name)
    )
    assert_expression_column(
      result$generated,
      name,
      expression_expected[[name]],
      paste(lib, name, "generated")
    )
  }
}
cat("Expression semantics and parity passed across all 4 R libraries!\n")

cat("ALL R readable generated code contract tests PASSED!\n")
