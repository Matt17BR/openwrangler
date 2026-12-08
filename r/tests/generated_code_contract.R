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
  extractStructFields = "Extract Struct Fields",
  explodeList = "Explode List",
  castColumn = "Convert type",
  formula = "Formula column",
  conditionalColumn = "Conditional column",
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
  pivotLonger = "Pivot longer",
  pivotWider = "Pivot wider",
  lookupColumns = "Look up columns",
  groupBy = "Group and aggregate",
  byExample = "Transform by example",
  customCode = "Custom code"
)

assert_readable_r <- function(code, step_kinds, label, max_lines = NULL) {
  assert_true(is.character(code) && length(code) == 1L && nzchar(code), paste(label, "generated empty code"))
  parse(text = code, keep.source = FALSE)
  assert_true(grepl("clean_data <- function\\(df\\)", code, perl = TRUE), paste(label, "missing clean_data <- function(df)"))
  assert_true(!grepl("(?<![A-Za-z0-9_])\\.ow_", code, perl = TRUE), paste(label, "leaked private .ow_ identifier"))
  lines <- strsplit(code, "\n", fixed = TRUE)[[1L]]
  for (kind in step_kinds) {
    title <- unname(STEP_TITLES[[kind]])
    assert_true(any(trimws(lines) == paste0("# ", title)), sprintf("%s missing catalog title comment '# %s'", label, title))
  }
  # Every nested helper inside clean_data must be preceded by a one-line # comment.
  helper_idxs <- grep("^    [a-z][a-z0-9_]* <- function\\(", lines, perl = TRUE)
  for (hi in helper_idxs) {
    assert_true(hi > 1L && grepl("^    # .+", lines[[hi - 1L]], perl = TRUE), sprintf("%s helper on line %d lacks one-line # comment: %s", label, hi, lines[[hi]]))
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
      list(transportVersion = openwrangler_r_kernel_agent$transport_version, requestId = rid, kind = kind, payload = payload),
      auto_unbox = TRUE, null = "null", na = "null"
    ))
    resp <- jsonlite::fromJSON(raw, simplifyVector = FALSE)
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
  # Export live result via RDS-free R session inspection? Use temp parquet/csv or grab committed frame via internal?
  # Even cleaner: run a no-op export or inspect session$committed? Wait: kernel_agent returns committed via session in agent env OR export!
  # Let's read committed dataframe directly from agent environment's sessions table for exact R object equality!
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
  sortRows = 199L,
  filterRows = 185L,
  dropMissingRows = 142L,
  fillMissingValues = 180L,
  dropDuplicates = 160L,
  markDuplicates = 177L,
  selectColumns = 144L,
  dropColumns = 146L,
  renameColumn = 144L,
  cloneColumn = 160L,
  extractStructFields = 1403L,
  explodeList = 1400L,
  castColumn = 347L,
  formula = 243L,
  conditionalColumn = 190L,
  textLength = 178L,
  oneHotEncode = 113L,
  multiLabelBinarize = 128L,
  findReplace = 181L,
  replaceMatches = 750L,
  stripText = 192L,
  splitText = 197L,
  splitTextColumns = 202L,
  extractRegexGroup = 203L,
  capitalizeText = 191L,
  lowerText = 196L,
  upperText = 196L,
  denseRank = 203L,
  minMaxScale = 230L,
  roundNumber = 180L,
  floorNumber = 180L,
  ceilNumber = 180L,
  formatDatetime = 208L,
  pivotLonger = 234L,
  pivotWider = 248L,
  lookupColumns = 729L,
  groupBy = 761L,
  byExample = 191L,
  customCode = 1406L
)

MULTI_STEP_LINE_LIMITS <- c(
  `tidy-customer-order` = 343L,
  `active-region-summary` = 1098L,
  `tag-features` = 285L,
  `reshape-prices` = 330L
)

cat("=== Testing all one-step plans across 4 R libraries ===\n")
counts_base <- list()
for (kind in names(plan_doc$oneStep)) {
  spec <- plan_doc$oneStep[[kind]]
  frame <- build_fixture_frame(plan_doc, spec$columns)
  limit <- unname(ONE_STEP_LINE_LIMITS[[kind]])
  for (lib in libraries) {
    res <- tryCatch(run_r_plan(frame, spec$steps, lib, fixture_root), error = function(e) stop(sprintf("[%s/%s] %s", lib, kind, conditionMessage(e)), call. = FALSE))
    n_lines <- assert_readable_r(res$code, res$step_kinds, sprintf("%s/%s", lib, kind), max_lines = limit)
    assert_same_frame(res$live, res$generated, sprintf("%s/%s", lib, kind))
    if (identical(lib, "base")) counts_base[[kind]] <- n_lines
  }
}
cat(sprintf("All %d one-step plans passed across all 4 R libraries!\n", length(plan_doc$oneStep)))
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

cat("=== Testing stop conditions (missing, duplicate, collision, family, timezone advice, customCode re-check) ===\n")
stop_src <- data.frame(
  units = c(1L, 2L),
  ts = as.POSIXct(c("2025-01-02 03:04:05", NA), tz = "UTC"),
  stringsAsFactors = FALSE
)
stop_steps <- list(
  list(kind = "formula", params = list(leftColumn = list(`$column` = "units"), operator = "add", value = "1", newColumn = "next_units")),
  list(kind = "formatDatetime", params = list(column = list(`$column` = "ts"), format = "%Y-%m-%d", newColumn = "day"))
)
stop_res <- run_r_plan(stop_src, stop_steps, "base", fixture_root)

expect_error <- function(code, df_val, pattern, label) {
  e <- new.env(parent = baseenv()); e$fixture_df <- df_val
  err <- tryCatch({ eval(parse(text = code, keep.source = FALSE), envir = e); NULL }, error = identity)
  assert_true(inherits(err, "error"), paste(label, "did not raise an error"))
  assert_true(grepl(pattern, conditionMessage(err), perl = TRUE), sprintf("%s wrong error: %s (expected /%s/)", label, conditionMessage(err), pattern))
}

expect_error(stop_res$code, stop_src[, "ts", drop = FALSE], "Column 'units' is missing", "missing column")
expect_error(stop_res$code, structure(list(units = c(1L, 2L), units = c(3L, 4L), ts = stop_src$ts), class = "data.frame", row.names = c(NA_integer_, -2L)), "Column 'units' appears more than once", "repeated column")
expect_error(stop_res$code, transform(stop_src, next_units = c(0L, 0L)), "Column 'next_units' already exists", "output collision")
expect_error(stop_res$code, transform(stop_src, units = as.double(units)), "Column 'units' is numeric, but this code was generated for integer columns", "family mismatch")
ny_ts <- stop_src$ts; attr(ny_ts, "tzone") <- "America/New_York"
expect_error(stop_res$code, data.frame(units = stop_src$units, ts = ny_ts), 'attr\\(df\\[\\["ts"\\]\\], "tzone"\\) <- "UTC"', "timezone advice")

# Post-Custom-Code re-check
cc_src <- data.frame(units = c(1L, 2L), stringsAsFactors = FALSE)
cc_steps <- list(
  list(kind = "customCode", params = list(code = list(`$engine` = list(r = "result <- df; result$units <- result$units + 1L")))),
  list(kind = "formula", params = list(leftColumn = list(`$column` = "units"), operator = "add", value = "5", newColumn = "total"))
)
cc_res <- run_r_plan(cc_src, cc_steps, "base", fixture_root)
assert_true(grepl("# Stop if the custom code changed columns the next steps use.", cc_res$code, fixed = TRUE), "missing post-customCode check comment")
broken_cc <- sub("result$units + 1L", "as.character(result$units)", cc_res$code, fixed = TRUE)
expect_error(broken_cc, cc_src, "Column 'units' is character, but this code was generated for integer columns", "post-customCode family stop")

cat("ALL R readable generated code contract tests PASSED!\n")
