run_frame_contract_case("profiling", local({

# Match the managed process runtime, which cannot resolve attached-package functions.
runtime_environment <- new.env(parent = baseenv())
sys.source("r/openwrangler_runtime/frame_contract.R", envir = runtime_environment, keep.source = FALSE)
openwrangler_r_frame_contract <- runtime_environment$openwrangler_r_frame_contract
contract_environment <- environment(openwrangler_r_frame_contract$materialize_summaries)

local({
  extrema <- clock::naive_time_parse(c("1677-09-21T00:12:43.145224192", "2026-01-01T00:00:00.000000001",
    "2262-04-11T23:47:16.854775807", NA_character_), precision = "nanosecond")
  small <- data.frame(civil = extrema, instant = clock::as_sys_time(extrema))
  small_capture <- openwrangler_r_frame_contract$capture_frame(small)
  small_summaries <- openwrangler_r_frame_contract$materialize_summaries(small_capture,
    list(list(id = "r:c:0", name = "civil"), list(id = "r:c:1", name = "instant")))
  assert_identical(small_summaries[[1L]]$visualization, list(kind = "datetime", min = "1677-09-21T00:12:43.145224192",
    max = "2262-04-11T23:47:16.854775807"), "isolated small clock profiling lost exact civil extrema")
  assert_identical(small_summaries[[2L]]$visualization, list(kind = "datetime", min = "1677-09-21T00:12:43.145224192+00:00",
    max = "2262-04-11T23:47:16.854775807+00:00"), "isolated small clock profiling lost exact UTC extrema")
  column <- rep(extrema[2L], 100003L)
  column[c(65536L, 100003L, 100002L)] <- extrema[c(1L, 3L, 4L)]
  frame <- data.frame(stamp = column)
  before <- serialize(frame, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(list(id = "r:c:0", name = "stamp")))[[1L]]
  assert_identical(summary$nullCount, 1L, "chunked clock profiling missed a late null")
  assert_identical(summary$visualization, list(kind = "datetime", min = "1677-09-21T00:12:43.145224192",
    max = "2262-04-11T23:47:16.854775807"), "chunked clock profiling rounded exact extrema")
  assert_identical(serialize(frame, NULL, version = 3L), before, "chunked clock profiling changed its live source")
})


base_frame <- frame_contract_base_frame()
base_capture <- openwrangler_r_frame_contract$capture_frame(base_frame)
tibble_frame <- tibble::as_tibble(base_frame, .name_repair = "minimal")
tibble_capture <- openwrangler_r_frame_contract$capture_frame(tibble_frame)
table_frame <- data.table::data.table(primary_key = c(2L, 1L), value = c("b", "a"))
data.table::setkey(table_frame, primary_key)
table_before <- data.table::copy(table_frame)
table_capture <- openwrangler_r_frame_contract$capture_frame(table_frame)

profile_reference <- function(capture, position) {
  schema <- capture$descriptor$schema[[position]]
  list(id = schema$id, name = schema$name)
}

# Text validation stays chunked while preserving encoding, bounds and first-error labels.
local({
  encode <- function(bytes, encoding) {
    value <- rawToChar(as.raw(bytes))
    Encoding(value) <- encoding
    value
  }
  latin1 <- encode(c(99, 97, 102, 233), "latin1")
  utf8 <- "caf\u00e9"
  unknown <- utf8
  Encoding(unknown) <- "unknown"
  utf8_limit <- strrep("\u00e9", 4096L)
  latin1_limit <- encode(rep(233, 4096L), "latin1")
  latin1_long_valid <- encode(c(233, rep(97, 5000L)), "latin1")
  values <- c(rep(c("ASCII", utf8, latin1, unknown, "", NA_character_), 16667L),
    utf8_limit, latin1_limit, strrep("a", 8192L), latin1_long_valid)
  frame <- data.frame(text = values, factor = factor(values))
  before <- serialize(frame, NULL, version = 3L)
  set.seed(761L)
  rng <- .Random.seed
  maximum_conversion_width <- 0L
  assert_true(!exists("iconv", contract_environment, inherits = FALSE), "profile test would overwrite a private converter")
  assign("iconv", function(x, ...) {
    maximum_conversion_width <<- max(maximum_conversion_width, length(x))
    base::iconv(x, ...)
  }, contract_environment)
  on.exit(rm("iconv", envir = contract_environment), add = TRUE)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, lapply(1:2, function(i) profile_reference(capture, i)))
  assert_true(maximum_conversion_width >= 1L, "ordinary profile text skipped encoding conversion")
  assert_true(maximum_conversion_width <= 65536L, "profile text converted beyond its existing chunk bound")
  for (summary in summaries) {
    assert_identical(summary$nullCount, 16667L, "mixed text encoding changed missing count")
    assert_identical(summary$text$emptyCount, 16667L, "mixed text encoding changed empty count")
    assert_identical(summary$text$maxLength, 8192L, "valid text byte boundary was rejected or shortened")
    assert_identical(summary$distinctCount, 6L, "equivalent encodings became distinct categories")
    assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), c(50001L, 16667L, 16667L, 2L, 1L, 1L),
      "mixed text encoding changed full category counts")
    assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"),
      c(utf8, "ASCII", "", utf8_limit, strrep("a", 8192L), paste0("\u00e9", strrep("a", 5000L))),
      "mixed text encoding changed normalized values or first-occurrence ties")
  }
  assert_identical(serialize(frame, NULL, version = 3L), before, "text profiling changed source encodings or factor levels")
  assert_identical(.Random.seed, rng, "text validation changed caller RNG")

  for (size in c(24L, 100000L)) {
    values <- rep(c("ASCII", utf8, latin1, unknown, "", NA_character_), length.out = size)
    frame <- data.frame(text = values, factor = factor(values))
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    maximum_conversion_width <- 0L
    summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, lapply(1:2, function(i) profile_reference(capture, i)))
    assert_true(maximum_conversion_width > 1L, "small text profiles still convert every present value scalarly")
    assert_true(maximum_conversion_width <= 65536L, "small text profile converted beyond the existing chunk bound")
    position <- (seq_len(size) - 1L) %% 6L + 1L
    counts <- as.integer(c(sum(position %in% 2:4), sum(position == 1L), sum(position == 5L)))
    expected_lengths <- c(5L, 4L, 4L, 4L, 0L, NA_integer_)[position]
    for (summary in summaries) {
      assert_identical(summary$totalCount, size, "small text profile changed its population")
      assert_identical(summary$nullCount, as.integer(sum(position == 6L)), "small text profile changed missing count")
      assert_identical(summary$distinctCount, 3L, "small text profile split equivalent encodings")
      assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), counts,
        "small text profile changed category counts")
      assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"), c(utf8, "ASCII", ""),
        "small text profile changed normalized category values")
      assert_identical(summary$text, list(emptyCount = counts[[3L]], minLength = 0L, maxLength = 5L,
        meanLength = base::mean.default(expected_lengths, na.rm = TRUE)), "small text profile changed text statistics")
      assert_identical(summary$visualization, list(kind = "categorical", categories = summary$topValues, otherCount = 0L),
        "small text profile changed its complete distribution")
    }
    assert_identical(serialize(frame, NULL, version = 3L), before, "small text profiling changed source encodings or factor levels")
    assert_identical(.Random.seed, rng, "small text profiling changed caller RNG")
  }

  malformed <- encode(255, "UTF-8")
  bytes <- encode(255, "bytes")
  oversized <- strrep("x", 8193L)
  invalid_cases <- list(
    list(values = c(malformed, oversized), code = "invalid-text", message = "is not valid UTF-8"),
    list(values = c(malformed, bytes), code = "invalid-text", message = "is not valid UTF-8"),
    list(values = c(bytes, malformed), code = "invalid-text", message = "uses the bytes encoding"),
    list(values = c(oversized, malformed), code = "text-too-large", message = "exceeds 8192 UTF-8 bytes"),
    list(values = c(paste0(utf8_limit, "x"), bytes), code = "text-too-large", message = "exceeds 8192 UTF-8 bytes"),
    list(values = c(encode(rep(233, 4097L), "latin1"), malformed), code = "text-too-large", message = "exceeds 8192 UTF-8 bytes")
  )
  for (tail_rows in c(0L, 99997L, 100000L)) for (case in invalid_cases) {
    frame <- data.frame(text = c(NA_character_, case$values, rep("ok", tail_rows)))
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    maximum_conversion_width <- 0L
    error <- tryCatch(openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L))), error = identity)
    assert_true(inherits(error, "openwrangler_r_frame_error"), "invalid profile text escaped its native error owner")
    assert_identical(error$code, case$code, "mixed invalid text changed first-error code")
    assert_identical(conditionMessage(error), paste("profile value 2", case$message), "mixed invalid text changed first visible error")
    assert_true(maximum_conversion_width <= 1L, "exceptional text chunk converted later values before scalar refusal")
    assert_identical(serialize(frame, NULL, version = 3L), before, "failed text profile mutated its source")
  }
  for (kept_rows in c(100004L, 99999L)) {
    frame <- data.frame(text = rep("ok", 100005L), keep = c(FALSE, rep(TRUE, kept_rows), rep(FALSE, 100004L - kept_rows)))
    frame$text[[65538L]] <- NA_character_
    frame$text[[65539L]] <- malformed
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    query <- list(filters = list(list(column = profile_reference(capture, 2L), type = "boolean",
      predicates = list(list(kind = "predicate", operator = "equals", value = TRUE)))), sorts = list())
    assert_error(openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)), query),
      "profile value 65538 is not valid UTF-8")
  }
})

# Profile reductions bypass registered caller mean methods.
local({
  methods <- get(".__S3MethodsTable__.", asNamespace("base"), inherits = FALSE)
  method_names <- c("mean.numeric", "mean.integer")
  had_methods <- vapply(method_names, exists, logical(1L), envir = methods, inherits = FALSE)
  prior_methods <- lapply(method_names, function(name) {
    if (exists(name, methods, inherits = FALSE)) get(name, methods, inherits = FALSE) else NULL
  })
  on.exit(for (i in seq_along(method_names)) {
    if (had_methods[[i]]) assign(method_names[[i]], prior_methods[[i]], methods)
    else if (exists(method_names[[i]], methods, inherits = FALSE)) rm(list = method_names[[i]], envir = methods)
  }, add = TRUE)
  frames <- lapply(c(3L, direct_profile_rows + 1L), function(size) {
    values <- c(1, 3, rep(NA_real_, size - 2L))
    text <- c("a", "bbb", rep(NA_character_, size - 2L))
    data.frame(number = values, integer = as.integer(values), wide = bit64::as.integer64(values),
      duration = as.difftime(values, units = "hours"), text = text, factor = factor(text))
  })
  profiles <- lapply(frames, function(frame) {
    capture <- openwrangler_r_frame_contract$capture_frame(frame)
    openwrangler_r_frame_contract$materialize_summaries(
      capture, lapply(seq_along(frame), function(i) profile_reference(capture, i))
    )
  })
  poison <- function(...) stop("caller mean method dispatched", call. = FALSE)
  registerS3method("mean", "numeric", poison, envir = baseenv())
  registerS3method("mean", "integer", poison, envir = baseenv())
  assert_error(base::mean(c(1, 3)), "caller mean method dispatched")
  assert_error(base::mean(c(1L, 3L)), "caller mean method dispatched")
  for (i in seq_along(frames)) {
    frame <- frames[[i]]
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_frame(frame)
    actual <- openwrangler_r_frame_contract$materialize_summaries(
      capture, lapply(seq_along(frame), function(position) profile_reference(capture, position))
    )
    assert_identical(actual, profiles[[i]], "registered means changed complete small or chunked profiles")
    for (position in 1:3) {
      assert_identical(actual[[position]]$numeric$mean, 2, "a numeric profile mean changed")
      assert_identical(actual[[position]]$numeric$median, 2, "an even numeric profile median dispatched mean")
    }
    assert_true(is.null(actual[[4L]]$numeric), "a duration profile gained numeric statistics")
    for (position in 5:6) assert_identical(actual[[position]]$text$meanLength, 2, "a text profile mean changed")
    assert_identical(serialize(frame, NULL, version = 3L), before, "registered-method profiling mutated source")
  }
  middle_cases <- list(
    list(values = c(-0, -0), expected = 0),
    list(values = c(3, 1, 2), expected = 2),
    list(values = rep(.Machine$double.xmax, 2L), expected = .Machine$double.xmax),
    list(values = c(-Inf, Inf), expected = NULL),
    list(values = c(NA_real_, NaN), expected = NULL),
    list(values = numeric(), expected = NULL)
  )
  for (case in middle_cases) {
    capture <- openwrangler_r_frame_contract$capture_frame(data.frame(value = case$values))
    summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
    assert_true(identical(summary$numeric$median, case$expected, num.eq = FALSE),
      "profile median changed native default bits or empty/non-finite omission")
  }
})

profile_source_before <- unserialize(serialize(base_frame, NULL, version = 3L))
base_summaries <- openwrangler_r_frame_contract$materialize_summaries(
  base_capture,
  lapply(seq_len(ncol(base_frame)), function(position) profile_reference(base_capture, position))
)
assert_identical(
  vapply(base_summaries, `[[`, character(1L), "columnId"),
  sprintf("r:c:%d", 0:9),
  "R profiles did not preserve stable positional column identities"
)
assert_identical(base_summaries[[1L]]$visualization$trueCount, 1L, "logical TRUE counts changed")
assert_identical(base_summaries[[1L]]$visualization$falseCount, 1L, "logical FALSE counts changed")
assert_identical(base_summaries[[2L]]$numeric$sum, -1, "integer profile sum changed")
assert_identical(base_summaries[[2L]]$numeric$exactSum$raw, -1, "integer profile sum lost its typed value")
assert_identical(base_summaries[[3L]]$nullCount, 0L, "double NA was miscounted")
assert_identical(base_summaries[[3L]]$nanCount, 1L, "double NaN was not counted separately")
assert_true(is.null(base_summaries[[3L]]$numeric$sum), "a non-finite double profile published an exact sum")
assert_identical(base_summaries[[4L]]$text$minLength, 4L, "UTF-8 text minimum length changed")
assert_identical(base_summaries[[4L]]$text$maxLength, 5L, "UTF-8 text maximum length changed")
assert_identical(base_summaries[[6L]]$rawType, "ordered factor", "ordered-factor profile metadata changed")
assert_identical(base_summaries[[7L]]$visualization$min, "2026-01-01", "Date profile minimum changed")
assert_identical(base_summaries[[7L]]$visualization$max, "2026-01-03", "Date profile maximum changed")
local({
  source <- data.frame(day = structure(c(-1/Inf, 0, 1, NA_real_), class = "Date"))
  before <- serialize(source, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_frame(source)
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
  assert_identical(summary$nullCount, 1L, "Date signed-zero profile changed missing count")
  assert_identical(summary$distinctCount, 2L, "Date signed-zero profile split the epoch day")
  assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"), c("1970-01-01", "1970-01-02"),
    "Date signed-zero profile duplicated or changed day labels")
  assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), c(2L, 1L),
    "Date signed-zero profile changed day counts")
  assert_identical(serialize(source, NULL, version = 3L), before, "Date profiling changed source bits")
  assert_identical(serialize(capture$snapshot, NULL, version = 3L), before, "Date profiling changed captured bits")
})
assert_identical(
  base_summaries[[8L]]$visualization$min,
  "2026-01-01T12:00:00+01:00",
  "POSIXct profile minimum changed"
)
# Durations profile as categories, as in every Python engine.
assert_true(is.null(base_summaries[[9L]]$numeric), "a difftime profile published numeric statistics")
assert_identical(base_summaries[[9L]]$visualization$kind, "categorical", "a difftime profile lost its categories")
assert_identical(vapply(base_summaries[[9L]]$topValues, `[[`, character(1L), "value"), c("1:00:00", "3:00:00"),
  "difftime profile values differ from Python's timedelta text")
assert_identical(
  base_summaries[[10L]]$numeric$exactMin$raw,
  "-9223372036854775807",
  "integer64 profile minimum lost precision"
)
assert_identical(
  base_summaries[[10L]]$numeric$exactMax$raw,
  "9223372036854775806",
  "integer64 profile maximum lost precision"
)
assert_identical(base_summaries[[10L]]$numeric$sum, -1, "integer64 profile sum changed")
assert_identical(base_summaries[[10L]]$numeric$exactSum$display, "-1", "integer64 profile sum lost precision")
wide_sum_capture <- openwrangler_r_frame_contract$capture_frame(
  data.frame(value = bit64::as.integer64(c("9007199254740993", "2")), check.names = FALSE)
)
wide_sum_summary <- openwrangler_r_frame_contract$materialize_summaries(
  wide_sum_capture,
  list(profile_reference(wide_sum_capture, 1L))
)[[1L]]
assert_identical(
  wide_sum_summary$numeric$exactSum$display,
  "9007199254740995",
  "integer64 profile Sum did not preserve a value outside JSON's safe-integer range"
)
assert_identical(base_frame, profile_source_before, "profiling mutated the source data.frame")

base_stats_result <- openwrangler_r_frame_contract$materialize_dataset_stats(base_capture)
assert_identical(base_stats_result$totalRows, 3, "dataset statistics lost their row-count binding")
base_stats <- base_stats_result$stats
assert_identical(base_stats$missingCells, 10, "dataset missing-cell count changed")
assert_identical(base_stats$missingRows, 2L, "dataset missing-row count changed")
assert_identical(base_stats$duplicateRows, 0L, "dataset duplicate-row count changed")
assert_identical(
  vapply(base_stats$missingValuesByColumn, `[[`, character(1L), "column"),
  names(base_frame),
  "dataset missing counts lost duplicate or non-syntactic names"
)

tibble_profile <- openwrangler_r_frame_contract$materialize_summaries(
  tibble_capture,
  list(profile_reference(tibble_capture, 4L))
)
assert_identical(tibble_profile[[1L]]$text$minLength, 4L, "tibble profiling changed text semantics")
table_profile <- openwrangler_r_frame_contract$materialize_summaries(
  table_capture,
  list(profile_reference(table_capture, 1L))
)
assert_identical(table_profile[[1L]]$distinctCount, 2L, "data.table profiling changed distinct values")
assert_true(identical(table_frame, table_before), "profiling mutated the source data.table")


# Native binding validation is request-owned, not repeated for every scan chunk.
local({
  native_audit <- get("integer64_formula_bindings", contract_environment, inherits = FALSE)
  audit_count <- 0L
  assign("integer64_formula_bindings", function() {
    audit_count <<- audit_count + 1L
    native_audit()
  }, envir = contract_environment)
  on.exit(assign("integer64_formula_bindings", native_audit, envir = contract_environment), add = TRUE)
  measure <- function(rows) {
    frame <- data.frame(value = bit64::as.integer64(rep.int(11L, rows)))
    missing <- seq.int(1L, rows, by = openwrangler_r_frame_contract$limits$profileChunkRows)
    frame$value[missing] <- bit64::NA_integer64_
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    audit_count <<- 0L
    summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
    summary_audits <- audit_count
    audit_count <<- 0L
    stats <- openwrangler_r_frame_contract$materialize_dataset_stats(capture)$stats
    stats_audits <- audit_count
    assert_identical(summary$nullCount, length(missing), "request-owned bindings changed profile null counts")
    assert_identical(summary$numeric$exactSum$display, as.character((rows - length(missing)) * 11), "request-owned bindings changed the exact sum")
    assert_identical(stats$missingRows, length(missing), "request-owned bindings changed dataset missing rows")
    assert_identical(stats$missingCells, as.double(length(missing)), "request-owned bindings changed dataset missing cells")
    c(summary = summary_audits, stats = stats_audits)
  }
  chunk_rows <- openwrangler_r_frame_contract$limits$profileChunkRows
  short <- measure(2L * chunk_rows + 1L)
  longer <- measure(8L * chunk_rows + 1L)
  assert_true(all(short > 0L), "profiles skipped native binding validation")
  assert_identical(longer, short, "native binding audits grew with additional profile scan chunks")

  ordinary <- openwrangler_r_frame_contract$capture_frame(data.frame(value = c(1, NA_real_)))
  audit_count <- 0L
  invisible(openwrangler_r_frame_contract$materialize_dataset_stats(ordinary))
  invisible(openwrangler_r_frame_contract$materialize_summaries(ordinary, list(profile_reference(ordinary, 1L))))
  assert_identical(audit_count, 0L, "ordinary profiles acquired unrelated bit64 bindings")

  frame <- data.frame(value = bit64::as.integer64(c(1L, NA_integer_, 1L)))
  capture <- openwrangler_r_frame_contract$capture_frame(frame)
  expected <- openwrangler_r_frame_contract$materialize_dataset_stats(capture)
  namespace <- asNamespace("bit64")
  original <- get("C_isna_integer64", envir = namespace, inherits = FALSE)
  restore <- function() {
    unlockBinding("C_isna_integer64", namespace)
    assign("C_isna_integer64", original, envir = namespace)
    lockBinding("C_isna_integer64", namespace)
  }
  on.exit(restore(), add = TRUE)
  unlockBinding("C_isna_integer64", namespace)
  assign("C_isna_integer64", get("C_as_double_integer64", envir = namespace, inherits = FALSE), envir = namespace)
  lockBinding("C_isna_integer64", namespace)
  assert_error(openwrangler_r_frame_contract$materialize_dataset_stats(capture), "runtime-error")
  assert_error(openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L))), "runtime-error")
  restore()
  assert_identical(openwrangler_r_frame_contract$materialize_dataset_stats(capture), expected, "a failed native binding check poisoned the next request")
})


# The retained native handles must not depend on caller integer64 methods.
local({
  frame <- data.frame(value = bit64::as.integer64(rep(c(1L, NA_integer_, 3L), length.out = 131073L)))
  capture <- openwrangler_r_frame_contract$capture_frame(frame)
  references <- list(profile_reference(capture, 1L))
  expected <- openwrangler_r_frame_contract$materialize_summaries(capture, references)
  generics <- c("[", "is.na", "as.double", "as.character")
  original <- lapply(generics, getS3method, class = "integer64")
  on.exit(for (i in seq_along(generics)) {
    registerS3method(generics[[i]], "integer64", original[[i]], envir = .GlobalEnv)
  }, add = TRUE)
  poison <- function(...) stop("caller integer64 profile method dispatched", call. = FALSE)
  for (generic in generics) registerS3method(generic, "integer64", poison, envir = .GlobalEnv)
  assert_error(frame$value[1L], "caller integer64 profile method dispatched")
  assert_identical(openwrangler_r_frame_contract$materialize_summaries(capture, references), expected,
    "integer64 profile dispatched caller methods while retaining native handles")
})

# Yielded calculations preserve both scan passes and revalidate native handles.
local({
  contract <- openwrangler_r_frame_contract
  rows <- 2L * contract$limits$profileChunkRows + 1L
  frame <- data.frame(
    wide = bit64::as.integer64(rep(c("9007199254740993", "-9007199254740992", NA), length.out = rows)),
    value = rep(c(1, NA_real_, NaN, -2), length.out = rows),
    text = paste0("é", seq_len(rows)),
    category = factor(rep(c("é", "other", NA), length.out = rows))
  )
  before <- serialize(frame, NULL, version = 3L)
  capture <- contract$capture_live_frame(function() frame)
  drain <- function(state, advance) {
    pending <- 0L
    repeat {
      result <- advance(state, maximum_chunks = 1L)
      if (!is.null(result)) break
      pending <- pending + 1L
      assert_true(pending < 100L, "a continued profile failed to finish")
    }
    assert_true(pending >= 3L, "a continued profile did not yield between scan chunks")
    result
  }
  for (position in seq_along(frame)) {
    reference <- list(profile_reference(capture, position))
    expected <- contract$materialize_summaries(capture, reference)[[1L]]
    state <- contract$begin_summary(capture, reference, list(filters = list(), sorts = list()))
    assert_identical(drain(state, contract$advance_summary), expected,
      "yielding changed exact counts or histograms")
  }
  stats <- contract$begin_dataset_stats(capture)
  assert_identical(drain(stats, contract$advance_dataset_stats), contract$materialize_dataset_stats(capture),
    "yielding between dataset columns lost row missingness or duplicate rows")
  assert_identical(serialize(frame, NULL, version = 3L), before, "continued profiles changed their source")

  state <- contract$begin_summary(capture, list(profile_reference(capture, 1L)), list(filters = list(), sorts = list()))
  stats <- contract$begin_dataset_stats(capture)
  assert_identical(contract$advance_summary(state, 1L), NULL, "wide summary did not pause")
  assert_identical(contract$advance_dataset_stats(stats, 1L), NULL, "wide dataset scan did not pause")
  namespace <- asNamespace("bit64")
  original <- get("C_isna_integer64", namespace, inherits = FALSE)
  restore <- function() {
    unlockBinding("C_isna_integer64", namespace)
    assign("C_isna_integer64", original, namespace)
    lockBinding("C_isna_integer64", namespace)
  }
  on.exit(restore(), add = TRUE)
  unlockBinding("C_isna_integer64", namespace)
  assign("C_isna_integer64", get("C_as_double_integer64", namespace, inherits = FALSE), namespace)
  lockBinding("C_isna_integer64", namespace)
  assert_error(contract$advance_summary(state, 1L), "runtime-error")
  assert_error(contract$advance_dataset_stats(stats, 1L), "runtime-error")
  restore()
})

empty_profile_frame <- data.frame(
  text = character(),
  amount = double(),
  all_missing = logical()
)
empty_profile_capture <- openwrangler_r_frame_contract$capture_frame(empty_profile_frame)
empty_summaries <- openwrangler_r_frame_contract$materialize_summaries(
  empty_profile_capture,
  lapply(seq_len(ncol(empty_profile_frame)), function(position) profile_reference(empty_profile_capture, position))
)
assert_identical(empty_summaries[[1L]]$text, list(emptyCount = 0L), "empty text profile invented bounds")
assert_identical(empty_summaries[[2L]]$topValues, I(list()), "empty numeric profile invented values")
assert_identical(empty_summaries[[2L]]$numeric, list(sum = 0), "empty numeric profile did not normalize Sum to zero")
all_missing_integer_capture <- openwrangler_r_frame_contract$capture_frame(
  data.frame(value = c(NA_integer_, NA_integer_))
)
all_missing_integer_summary <- openwrangler_r_frame_contract$materialize_summaries(
  all_missing_integer_capture,
  list(profile_reference(all_missing_integer_capture, 1L))
)[[1L]]
assert_identical(all_missing_integer_summary$numeric$sum, 0, "all-missing integer Sum was not zero")
assert_identical(
  all_missing_integer_summary$numeric$exactSum,
  list(kind = "integer", raw = 0, display = "0", isNull = FALSE, isNaN = FALSE),
  "all-missing integer Sum lost its typed zero"
)

duplicate_profile_frame <- data.frame(value = c(1L, 1L, NA_integer_), flag = c(TRUE, TRUE, NA))
duplicate_profile_capture <- openwrangler_r_frame_contract$capture_frame(duplicate_profile_frame)
duplicate_profile_stats <- openwrangler_r_frame_contract$materialize_dataset_stats(duplicate_profile_capture)$stats
assert_identical(duplicate_profile_stats$missingCells, 2, "all-null counts changed")
assert_identical(duplicate_profile_stats$missingRows, 1L, "all-null row count changed")
assert_identical(duplicate_profile_stats$duplicateRows, 1L, "duplicate-row count changed")
# Dataset duplicates compare integer64 payloads exactly, without an ordinal key.
for (wide_profile_flavor in c("base", "tibble", "data.table")) {
  wide_profile_frame <- data.frame(
    key = bit64::as.integer64(c("9223372036854775807", "9223372036854775807", "9223372036854775806",
      "-9223372036854775807", "9007199254740993", "9007199254740992", NA_character_, NA_character_)),
    key = factor(rep("same", 8L)),
    key = as.Date(rep("2026-01-01", 8L)),
    check.names = FALSE
  )
  if (identical(wide_profile_flavor, "tibble")) wide_profile_frame <- tibble::as_tibble(wide_profile_frame, .name_repair = "minimal")
  if (identical(wide_profile_flavor, "data.table")) wide_profile_frame <- data.table::as.data.table(wide_profile_frame)
  wide_profile_before <- serialize(wide_profile_frame, NULL, version = 3L)
  wide_profile_capture <- openwrangler_r_frame_contract$capture_frame(wide_profile_frame)
  wide_profile_stats <- openwrangler_r_frame_contract$materialize_dataset_stats(wide_profile_capture)$stats
  assert_identical(wide_profile_stats$duplicateRows, 2L, "Dataset profiling merged distinct integer64 values or missingness")
  assert_identical(wide_profile_stats$missingCells, 2, "Exact duplicate comparison changed missing counts")
  assert_identical(serialize(wide_profile_frame, NULL, version = 3L), wide_profile_before, "Duplicate profiling changed its source")
}

all_null_capture <- openwrangler_r_frame_contract$capture_frame(data.frame(value = c(NA_character_, NA_character_)))
all_null_summary <- openwrangler_r_frame_contract$materialize_summaries(
  all_null_capture,
  list(profile_reference(all_null_capture, 1L))
)[[1L]]
assert_identical(all_null_summary$nullCount, 2L, "all-null column count changed")
assert_identical(all_null_summary$distinctCount, 0L, "all-null column invented a distinct value")
assert_identical(all_null_summary$text, list(emptyCount = 0L), "all-null text profile invented length bounds")
bounded_profile_capture <- openwrangler_r_frame_contract$capture_frame(data.frame(value = seq_len(40L)))
bounded_profile <- openwrangler_r_frame_contract$materialize_summaries(
  bounded_profile_capture,
  list(profile_reference(bounded_profile_capture, 1L))
)[[1L]]
assert_identical(length(bounded_profile$topValues), 10L, "R profiles exceeded the top-value limit")
assert_identical(length(bounded_profile$visualization$bins), 20L, "R profiles exceeded the histogram-bin limit")
extreme_profile_capture <- openwrangler_r_frame_contract$capture_frame(
  data.frame(value = c(-1e308, 0, 1e308))
)
extreme_profile <- openwrangler_r_frame_contract$materialize_summaries(
  extreme_profile_capture,
  list(profile_reference(extreme_profile_capture, 1L))
)[[1L]]
assert_identical(length(extreme_profile$visualization$bins), 3L, "an extreme finite range lost its histogram")
assert_identical(
  sum(vapply(extreme_profile$visualization$bins, `[[`, integer(1L), "count")),
  3L,
  "an extreme finite histogram lost values"
)
too_wide_profile_frame <- as.data.frame(
  setNames(rep(list(1L), openwrangler_r_frame_contract$limits$profileColumns + 1L),
           sprintf("profile_%d", seq_len(openwrangler_r_frame_contract$limits$profileColumns + 1L))),
  optional = TRUE
)
too_wide_profile_capture <- openwrangler_r_frame_contract$capture_frame(too_wide_profile_frame)
assert_error(
  openwrangler_r_frame_contract$materialize_summaries(
    too_wide_profile_capture,
    lapply(seq_len(ncol(too_wide_profile_frame)), function(position) {
      profile_reference(too_wide_profile_capture, position)
    })
  ),
  "profile-too-large"
)
work_column_count <- 51L
work_row_count <- direct_profile_rows + 17L
shared_work_column <- rep(TRUE, work_row_count)
bounded_work_frame <- structure(
  c(
    list(number = as.double(seq_len(work_row_count)), category = rep(c("alpha", "beta"), length.out = work_row_count)),
    setNames(rep(list(shared_work_column), work_column_count - 2L), sprintf("work_%d", seq_len(work_column_count - 2L)))
  ),
  class = "data.frame",
  row.names = c(NA_integer_, -work_row_count)
)
bounded_work_capture <- openwrangler_r_frame_contract$capture_live_frame(function() bounded_work_frame)
bounded_work_references <- lapply(
  seq_len(work_column_count),
  function(position) profile_reference(bounded_work_capture, position)
)
bounded_work_summaries <- openwrangler_r_frame_contract$materialize_summaries(
  bounded_work_capture,
  bounded_work_references
)
assert_identical(length(bounded_work_summaries), work_column_count, "a profile above the former cell cap was refused")
assert_identical(bounded_work_summaries[[1L]]$totalCount, as.double(work_row_count), "large profile row count changed")
assert_identical(bounded_work_summaries[[1L]]$numeric$min, 1, "large numeric minimum was not exact")
assert_identical(
  bounded_work_summaries[[1L]]$numeric$max,
  as.double(work_row_count),
  "large numeric maximum was not exact"
)
assert_identical(bounded_work_summaries[[1L]]$numeric$median, (work_row_count + 1) / 2, "large median was not exact")
assert_identical(bounded_work_summaries[[1L]]$distinctCount, work_row_count, "large distinct count was not exact")
assert_identical(
  vapply(bounded_work_summaries[[1L]]$topValues, `[[`, character(1L), "value"),
  paste0(1:10, ".0"),
  "large all-distinct top values lost first-occurrence order"
)
assert_identical(
  sum(vapply(bounded_work_summaries[[1L]]$visualization$bins, `[[`, integer(1L), "count")),
  work_row_count,
  "large histogram did not count the complete domain"
)
assert_identical(bounded_work_summaries[[2L]]$text$minLength, 4L, "large exact text minimum changed")
assert_identical(bounded_work_summaries[[2L]]$text$maxLength, 5L, "large exact text maximum changed")
assert_identical(bounded_work_summaries[[2L]]$distinctCount, 2L, "large low-cardinality distinct count was omitted")
assert_identical(
  vapply(bounded_work_summaries[[2L]]$topValues, `[[`, integer(1L), "count"),
  c(50009L, 50008L),
  "large categories did not count the complete domain"
)
assert_identical(
  bounded_work_summaries[[3L]]$visualization$trueCount,
  work_row_count,
  "large boolean counts were not exact"
)
bounded_work_stats <- openwrangler_r_frame_contract$materialize_dataset_stats(bounded_work_capture)$stats
assert_identical(bounded_work_stats$missingCells, 0, "large dataset missing cells were not exact")
assert_identical(bounded_work_stats$missingRows, 0L, "large dataset missing rows were not exact")
assert_identical(bounded_work_stats$duplicateRows, 0L, "large distinct rows were counted as duplicates")

periodic_row_count <- 150001L
periodic_periods <- c(2L, 3L, 5L, 7L)
periodic_frame <- structure(
  setNames(
    lapply(periodic_periods, function(period) rep(sprintf("value_%d", seq_len(period)), length.out = periodic_row_count)),
    sprintf("period_%d", periodic_periods)
  ),
  class = "data.frame",
  row.names = c(NA_integer_, -periodic_row_count)
)
periodic_capture <- openwrangler_r_frame_contract$capture_live_frame(function() periodic_frame)
periodic_summaries <- openwrangler_r_frame_contract$materialize_summaries(
  periodic_capture,
  lapply(seq_along(periodic_periods), function(position) profile_reference(periodic_capture, position))
)
for (index in seq_along(periodic_periods)) {
  period <- periodic_periods[[index]]
  counts <- vapply(periodic_summaries[[index]]$visualization$categories, `[[`, integer(1L), "count")
  expected_counts <- utils::head(tabulate(rep(seq_len(period), length.out = periodic_row_count), nbins = period), 6L)
  assert_identical(counts, expected_counts, sprintf("the period-%d exact counts changed", period))
  assert_identical(periodic_summaries[[index]]$distinctCount, period, "periodic exact distinct count changed")
}
# Large profiles count the full finite domain, retaining native missing/type rules.
local({
  repeats <- 40001L
  cases <- list(
    list(values = c(-Inf, -0, 0, 1, 2, Inf, NA_real_, NaN), distinct = 5L),
    list(values = c(-Inf, Inf, -Inf, Inf, NA_real_, NaN), distinct = 2L),
    list(values = c(1, 1 + .Machine$double.eps, 1 + 2 * .Machine$double.eps), distinct = 3L),
    list(values = as.difftime(c(-0, 0, 1, 2), units = "hours"), distinct = 3L, top = c("0:00:00", "1:00:00", "2:00:00")),
    list(values = c(9L, 4L, NA_integer_, 6L, 4L), distinct = 3L, top = c("4", "9", "6")),
    list(values = c(5, -0, 5, 0, 1), distinct = 3L),
    list(values = c(-0, 2, 0, 9, 2147483647, -2147483647), distinct = 5L),
    list(values = bit64::as.integer64(c("9007199254740992", "9007199254740993", "9007199254740994")), distinct = 3L,
      exactSum = "1080890932166683382979"),
    list(values = bit64::as.integer64(c("-9223372036854775807", "-9223372036854775806", "9223372036854775807", NA_character_)), distinct = 3L,
      exactSum = "-368944104846227887015806")
  )
  for (case in cases) {
    values <- case$values
    frame <- data.frame(value = rep(values, repeats))
    before <- serialize(frame, NULL, version = 3L)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
    projected <- suppressWarnings(as.double(values))
    finite <- projected[is.finite(projected)]
    assert_identical(summary$nullCount, as.integer(sum(is.na(projected) & !is.nan(projected)) * repeats), "large null count changed")
    assert_identical(summary$nanCount, as.integer(sum(is.nan(projected)) * repeats), "large NaN count changed")
    assert_identical(summary$distinctCount, case$distinct, "large numeric distinct count lost native identity")
    expected_median <- stats::median(rep(projected[!is.na(projected)], repeats))
    if (inherits(values, "difftime")) {
      assert_true(is.null(summary$numeric), "a large duration profile published numeric statistics")
    } else if (is.finite(expected_median)) {
      assert_identical(summary$numeric$median, expected_median, "large numeric median was not exact")
    } else {
      assert_true(is.null(summary$numeric$median), "a non-finite large median was published")
    }
    assert_identical(length(summary$topValues), min(10L, case$distinct), "large numeric top values were omitted")
    if (!is.null(case$top)) {
      assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"), case$top,
        "large top values lost count or first-occurrence order")
    }
    bins <- summary$visualization$bins
    if (inherits(values, "difftime")) {
      assert_identical(summary$visualization$kind, "categorical", "a large duration profile lost its categories")
    } else if (length(finite) == 0L) {
      assert_true(is.null(summary$visualization), "non-finite values invented histogram bins")
    } else {
      assert_identical(bins[[1L]]$min, min(finite), "histogram lost its finite minimum")
      assert_identical(bins[[length(bins)]]$max, max(finite), "histogram lost its finite maximum")
      for (i in seq_along(bins)) {
        bin <- bins[[i]]
        matches <- finite >= bin$min & (finite < bin$max | (i == length(bins) & finite <= bin$max))
        assert_identical(bin$count, as.integer(sum(matches) * repeats), "histogram lost interval membership or final inclusivity")
      }
      assert_identical(sum(vapply(bins, `[[`, integer(1L), "count")), as.integer(length(finite) * repeats), "histogram omitted finite rows")
    }
    if (inherits(values, "integer64")) {
      assert_identical(summary$numeric$exactSum$display, case$exactSum, "large integer64 sum lost low bits or overflowed")
      assert_identical(summary$numeric$exactMin$display, as.character(values[1L]), "chart projection changed exact integer64 minimum")
      assert_identical(summary$numeric$exactMax$display, as.character(values[3L]), "chart projection changed exact integer64 maximum")
    }
    assert_identical(serialize(frame, NULL, version = 3L), before, "chunked histogram mutated its source")
  }
})

# Integer64 identities and sums stay exact when a chunk after the first exceeds 2^53.
local({
  values <- bit64::as.integer64(c(rep(c("-3", "5", "1000000000000000", "9007199254740991"), 30000L),
    "9007199254740993", "-9007199254740993", "5"))
  frame <- data.frame(value = values)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
  assert_identical(summary$distinctCount, 6L, "a late wide integer64 value changed earlier identities")
  assert_identical(summary$numeric$exactSum$display, "300215977642229790005", "a late wide integer64 value lost earlier sum bits")
})

# Large numeric profiles count every distinct value and keep the median exact.
local({
  frame <- data.frame(
    integer = rep(seq_len(900L), length.out = 120001L),
    double = rep(seq_len(900L) / 10, length.out = 120001L),
    duration = as.difftime(rep(seq_len(900L) / 10, length.out = 120001L), units = "hours")
  )
  before <- serialize(frame, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, lapply(1:3, function(i) profile_reference(capture, i)))
  for (position in seq_along(summaries)) {
    summary <- summaries[[position]]
    assert_identical(summary$distinctCount, 900L, "large ordinary numeric distinct count was omitted")
    if (!inherits(frame[[position]], "difftime")) {
      assert_identical(summary$numeric$median, stats::median(as.double(frame[[position]])), "large numeric median was not exact")
    }
    assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), rep(134L, 10L), "large numeric top counts changed")
  }
  assert_identical(serialize(frame, NULL, version = 3L), before, "numeric profiling mutated its source")

  cases <- list(
    list(values = c(rep(seq_len(10000L), length.out = 110000L), 10001L), distinct = 10001L),
    list(values = as.difftime(c(rep(0:9999, length.out = 110000L), -0, 10000), units = "hours"), distinct = 10001L),
    list(values = c(seq_len(10001L), rep(NA_integer_, 100000L)), distinct = 10001L),
    list(values = as.double(seq_len(200001L)), distinct = 200001L)
  )
  for (case in cases) {
    frame <- data.frame(value = case$values)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
    assert_identical(summary$distinctCount, case$distinct, "high-cardinality numeric distinct count was not exact")
    if (inherits(case$values, "difftime")) next
    assert_identical(summary$numeric$median, stats::median(as.double(case$values), na.rm = TRUE), "high-cardinality median was not exact")
    assert_identical(sum(vapply(summary$visualization$bins, `[[`, integer(1L), "count")),
      as.integer(sum(!is.na(case$values))), "high-cardinality histogram lost rows")
  }

  frame <- data.frame(value = c(rep(seq_len(900L), length.out = 120001L), seq.int(901L, 11000L)),
    keep = c(rep(TRUE, 120001L), rep(FALSE, 10100L)))
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  query <- list(filters = list(list(column = profile_reference(capture, 2L), type = "boolean",
    predicates = list(list(kind = "predicate", operator = "equals", value = TRUE)))), sorts = list())
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)), query)[[1L]]
  assert_identical(summary$totalCount, 120001, "numeric distinct count ignored filtered population")
  assert_identical(summary$distinctCount, 900L, "excluded rows changed the filtered distinct count")
})

# Equal counts use first visible occurrence, including empty text and late values;
# unused factor levels do not create categories.
local({
  values <- c(rep(c("β", "", "Alpha"), 40000L), NA_character_, "late")
  frame <- data.frame(text = values, factor = factor(values, levels = c("unused", "late", "Alpha", "", "β")))
  before <- serialize(frame, NULL, version = 3L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, lapply(1:2, function(i) profile_reference(capture, i)))
  for (summary in summaries) {
    assert_identical(summary$nullCount, 1L, "categorical missing value changed")
    assert_identical(summary$text$emptyCount, 40000L, "empty category became missing")
    assert_identical(summary$distinctCount, 4L, "unused factor level or late category changed distinct count")
    assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"), c("β", "", "Alpha", "late"), "categorical ties lost first-occurrence order")
    assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), c(40000L, 40000L, 40000L, 1L), "categorical exact counts changed")
    assert_identical(summary$visualization$otherCount, 0L, "exact low-cardinality profile invented Other")
  }
  assert_identical(serialize(frame, NULL, version = 3L), before, "categorical profiling mutated source or factor levels")
})

# High-cardinality and wide text profiles count the complete population.
local({
  cases <- list(
    rep(sprintf("key-%05d", seq_len(10001L)), length.out = 120001L),
    rep(paste0(sprintf("%04d", seq_len(4097L)), strrep("x", 4092L)), length.out = 100001L)
  )
  for (values in cases) {
    frame <- data.frame(value = values)
    capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
    summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
    keys <- unique(values)
    counts <- tabulate(match(values, keys), nbins = length(keys))
    top <- head(order(-counts, seq_along(counts)), 10L)
    assert_identical(vapply(summary$topValues, `[[`, character(1L), "value"), keys[top], "text top values changed")
    assert_identical(vapply(summary$topValues, `[[`, integer(1L), "count"), counts[top], "text counts were not exact")
    assert_identical(summary$visualization$otherCount, as.integer(length(values) - sum(counts[head(top, 6L)])), "text Other changed")
    assert_identical(summary$distinctCount, length(keys), "text distinct count was not exact")
  }
  sparse <- data.frame(value = c(sprintf("key-%05d", seq_len(10001L)), rep(NA_character_, 100000L)))
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() sparse)
  summary <- openwrangler_r_frame_contract$materialize_summaries(capture, list(profile_reference(capture, 1L)))[[1L]]
  assert_identical(summary$distinctCount, 10001L, "sparse text distinct count changed")
  assert_identical(summary$visualization$otherCount, 9995L, "sparse text Other changed")
})

local({
  frame <- data.frame(number = seq_len(150001L), category = rep(c("Alpha", "Beta", "Gamma"), length.out = 150001L), keep = seq_len(150001L) <= 120001L)
  capture <- openwrangler_r_frame_contract$capture_live_frame(function() frame)
  query <- list(filters = list(list(column = profile_reference(capture, 3L), type = "boolean", predicates = list(list(kind = "predicate", operator = "equals", value = TRUE)))), sorts = list())
  summaries <- openwrangler_r_frame_contract$materialize_summaries(capture, lapply(1:2, function(i) profile_reference(capture, i)), query)
  assert_identical(summaries[[1L]]$totalCount, 120001, "numeric profile ignored filtered population")
  assert_identical(summaries[[1L]]$numeric$max, 120001, "histogram extrema included excluded rows")
  assert_identical(sum(vapply(summaries[[1L]]$visualization$bins, `[[`, integer(1L), "count")), 120001L, "filtered histogram lost rows")
  assert_identical(vapply(summaries[[2L]]$topValues, `[[`, integer(1L), "count"), c(40001L, 40000L, 40000L), "categorical counts ignored filtered membership")
})

periodic_stats <- openwrangler_r_frame_contract$materialize_dataset_stats(periodic_capture)$stats
assert_identical(
  periodic_stats$duplicateRows,
  as.integer(periodic_row_count - prod(periodic_periods)),
  "periodic duplicate rows were not counted exactly"
)

former_row_limit <- 1000000L + 1L
too_tall_frame <- structure(
  list(value = rep(FALSE, former_row_limit)),
  class = "data.frame",
  row.names = c(NA_integer_, -former_row_limit)
)
too_tall_capture <- openwrangler_r_frame_contract$capture_live_frame(function() too_tall_frame)
too_tall_summary <- openwrangler_r_frame_contract$materialize_summaries(
  too_tall_capture,
  list(profile_reference(too_tall_capture, 1L))
)[[1L]]
assert_identical(too_tall_summary$totalCount, as.double(former_row_limit), "the former R profile row cap remained")
assert_identical(too_tall_summary$visualization$falseCount, former_row_limit, "large exact boolean count changed")
large_sum_frame <- data.frame(value = rep.int(1L, former_row_limit))
large_sum_capture <- openwrangler_r_frame_contract$capture_live_frame(function() large_sum_frame)
large_sum_summary <- openwrangler_r_frame_contract$materialize_summaries(
  large_sum_capture,
  list(profile_reference(large_sum_capture, 1L))
)[[1L]]
assert_identical(
  large_sum_summary$numeric$sum,
  as.double(former_row_limit),
  "large profile did not sum the complete domain"
)
assert_identical(
  large_sum_summary$numeric$exactSum$display,
  as.character(former_row_limit),
  "large profile lost its exact integer Sum"
)
assert_identical(large_sum_summary$visualization$bins[[1L]]$count, former_row_limit, "constant bin lost rows")
too_tall_stats <- openwrangler_r_frame_contract$materialize_dataset_stats(too_tall_capture)$stats
assert_identical(too_tall_stats$duplicateRows, former_row_limit - 1L, "large duplicate rows were not counted exactly")
value_boundary_row_count <- direct_profile_rows
value_boundary_frame <- data.frame(value = rep(TRUE, value_boundary_row_count))
value_boundary_capture <- openwrangler_r_frame_contract$capture_live_frame(function() value_boundary_frame)
value_boundary_discovery <- openwrangler_r_frame_contract$materialize_column_values(
  value_boundary_capture,
  profile_reference(value_boundary_capture, 1L)
)
assert_identical(value_boundary_discovery$hasMore, FALSE, "the exact value-discovery boundary claimed truncation")
assert_identical(
  value_boundary_discovery$values[[1L]]$count,
  value_boundary_row_count,
  "the exact value-discovery boundary changed its count"
)
too_tall_values <- openwrangler_r_frame_contract$materialize_column_values(
  too_tall_capture,
  profile_reference(too_tall_capture, 1L)
)
assert_identical(too_tall_values$hasMore, FALSE, "large initial value discovery hid no further values")
assert_identical(too_tall_values$values[[1L]]$value, "FALSE", "large initial value discovery changed its value")
assert_identical(too_tall_values$values[[1L]]$count, former_row_limit, "large initial value discovery was not exact")
too_tall_search <- openwrangler_r_frame_contract$materialize_column_values(
  too_tall_capture,
  profile_reference(too_tall_capture, 1L),
  search = "false"
)
assert_identical(too_tall_search$hasMore, FALSE, "a complete large value search claimed truncation")
assert_identical(too_tall_search$values[[1L]]$value, "FALSE", "large exact value search changed its match")
assert_identical(
  too_tall_search$values[[1L]]$count,
  former_row_limit,
  "large exact value search did not count every matching row"
)

# Searches with more than 10,000 distinct matches still return exact counts.
wide_match_values <- c("match-most-common", "match-most-common", sprintf("match-%05d", seq_len(10000L)))
wide_match_capture <- openwrangler_r_frame_contract$capture_frame(data.frame(value = wide_match_values))
wide_match_search <- openwrangler_r_frame_contract$materialize_column_values(
  wide_match_capture,
  profile_reference(wide_match_capture, 1L),
  search = "match",
  limit = 1L
)
assert_identical(wide_match_search$values[[1L]]$value, "match-most-common", "high-cardinality search lost its top result")
assert_identical(wide_match_search$values[[1L]]$count, 2L, "high-cardinality search changed the exact top count")
assert_identical(wide_match_search$hasMore, TRUE, "high-cardinality search hid remaining matches")

large_value_row_count <- 4000001L
large_value_frame <- data.frame(value = rep(c(TRUE, FALSE), length.out = large_value_row_count))
large_value_capture <- openwrangler_r_frame_contract$capture_live_frame(function() large_value_frame)
large_value_discovery <- openwrangler_r_frame_contract$materialize_column_values(
  large_value_capture,
  profile_reference(large_value_capture, 1L)
)
assert_identical(
  vapply(large_value_discovery$values, `[[`, character(1L), "value"),
  c("TRUE", "FALSE"),
  "four-million-row value discovery changed its order"
)
assert_identical(
  vapply(large_value_discovery$values, `[[`, integer(1L), "count"),
  c(2000001L, 2000000L),
  "four-million-row value discovery was not exact"
)
assert_identical(large_value_discovery$hasMore, FALSE, "four-million-row value discovery hid no further values")
profile_metrics <- openwrangler_r_frame_contract$capture_metrics(base_capture)
assert_identical(profile_metrics$profileColumns, 10, "projected profile work scanned the wrong number of columns")
assert_identical(profile_metrics$datasetProfiles, 1, "dataset profiling ran an unexpected number of times")

# Find walks every match of a view in row-major order and must agree with the page displays.
local({
  fc <- openwrangler_r_frame_contract
  frame <- data.frame(
    flag = c(TRUE, NA, FALSE, TRUE, FALSE, TRUE),
    count = c(1L, NA_integer_, -12L, 12L, 125L, 0L),
    number = c(1.5, NaN, Inf, -0, 0, 12.5),
    text = c("Alpha", NA_character_, "caf\u00e9", "ALPHA beta", "", "12.5"),
    category = factor(c("high", NA, "low", "Alpha", "low", "high"), levels = c("low", "high", "Alpha")),
    date = as.Date(c("2026-01-01", NA, "2026-01-03", "2024-10-01", "2024-10-01", "2026-01-01")),
    instant = as.POSIXct(c("2026-01-01 12:00:00", NA, "2026-01-03 12:00:00", "2024-10-01 00:05:00",
      "2024-10-01 00:05:00", "2026-01-01 12:00:00"), tz = "Europe/Berlin"),
    elapsed = as.difftime(c(1, NA, 3, -0, 0, 1.5), units = "hours"),
    wide = bit64::as.integer64(c("9223372036854775806", NA, "-12", "12", "0", "1")),
    ratio = c(1e16, -1e-05, NA, -0, 12, 2^53),
    check.names = FALSE
  )
  frame$items <- list(1:2, NULL, 3L, 4L, 5L, 6L)
  capture <- fc$capture_frame(frame)
  schema <- capture$descriptor$schema
  ids <- vapply(schema, `[[`, character(1L), "id")
  reference <- function(position) list(id = schema[[position]]$id, name = schema[[position]]$name)
  count_filter <- list(column = reference(2L), type = "integer", logic = "and",
    predicates = list(list(kind = "predicate", operator = "gt", value = 0L)))
  views <- list(
    list(filters = list(), sorts = list()),
    list(filters = list(), sorts = list(list(column = reference(2L), direction = "desc", nulls = "last"))),
    list(filters = list(count_filter), sorts = list())
  )
  fold <- function(value) chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", value)
  queries <- c("1", "12", "alpha", "ALPHA", "-0", "0.0", "Inf", "inf", "TRUE", "true", "2024-10-01 00:05",
    "2024-10-01T00:05", "T00", "caf\u00e9", "a", "1.5", "e", "NaN", "00:05", "+02:00", "1:30:00", "b", "-12",
    # Whole-cell numbers compare as numbers only when the query is their exact displayed text.
    "0", "-0.0", "12.0", "+12", "012", " 12", "125", "1e+16", "1E+16", "-1e-05", "-Inf", "INF",
    "9007199254740992.0", "9223372036854775806", "9223372036854775807", "99999999999999999999")
  for (view in views) {
    rows <- fc$materialize_view_page(capture, view, 0L, 100L, 0L, 100L)$page$rows
    for (text in queries) for (match_case in c(FALSE, TRUE)) for (whole_cell in c(FALSE, TRUE)) {
      expected <- list()
      for (row in seq_along(rows)) for (position in seq_along(schema)) {
        cell <- rows[[row]]$values[[position]]
        if (isTRUE(cell$isNull) || isTRUE(cell$isNaN) || schema[[position]]$type %in% c("list", "struct")) next
        needle <- if (match_case) text else fold(text)
        label <- if (match_case) cell$display else fold(cell$display)
        if (identical(schema[[position]]$type, "datetime")) {
          needle <- gsub(if (match_case) "(?<![A-Za-z])T(?![A-Za-z])" else "(?<![a-z])t(?![a-z])", " ", needle, perl = TRUE)
          label <- gsub(if (match_case) "T" else "t", " ", label, fixed = TRUE)
        }
        if (if (whole_cell) identical(label, needle) else grepl(needle, label, fixed = TRUE)) {
          expected[[length(expected) + 1L]] <- list(row = row - 1L, column = reference(position))
        }
      }
      query <- list(text = text, matchCase = match_case, wholeCell = whole_cell)
      label <- sprintf("Find %s (case %s, whole %s)", text, match_case, whole_cell)
      result <- fc$find_cells(capture, view, query)
      assert_identical(result$matchCount, as.double(length(expected)), paste(label, "counted other cells"))
      for (step in seq_along(expected)) {
        assert_identical(result$match, c(expected[[step]], list(ordinal = as.double(step))), paste(label, "skipped a cell"))
        result <- fc$find_cells(capture, view, query, from = result$match[c("row", "column")])
      }
      if (length(expected) != 0L) {
        assert_identical(result$match$ordinal, 1, paste(label, "did not wrap"))
        last <- fc$find_cells(capture, view, query, from = expected[[1L]], backward = TRUE)
        assert_identical(last$match$ordinal, as.double(length(expected)), paste(label, "did not wrap backward"))
      }
    }
  }
})

}))
