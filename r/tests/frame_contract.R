source("r/openwrangler_runtime/frame_contract.R", local = FALSE)

assert_true <- function(value, message) {
  if (!isTRUE(value)) stop(message, call. = FALSE)
}

assert_identical <- function(actual, expected, message) {
  if (!identical(actual, expected)) {
    stop(sprintf("%s\nExpected: %s\nActual: %s", message, deparse(expected), deparse(actual)), call. = FALSE)
  }
}

source("r/tests/warning_contract_assertions.R", local = FALSE)
source("r/tests/convert_type_contract.R", local = FALSE)

assert_error <- function(expression, pattern) {
  error <- tryCatch(
    {
      force(expression)
      NULL
    },
    error = identity
  )
  matches_code <- inherits(error, "openwrangler_r_frame_error") && identical(error$code, pattern)
  matches_message <- !is.null(error) && grepl(pattern, conditionMessage(error), fixed = TRUE)
  if (is.null(error) || (!matches_code && !matches_message)) {
    stop(sprintf("Expected an error containing %s", pattern), call. = FALSE)
  }
}

require_package <- function(package) {
  if (!requireNamespace(package, quietly = TRUE)) {
    stop(sprintf("The R frame contract test requires %s", package), call. = FALSE)
  }
}

require_package("jsonlite")
require_package("tibble")
require_package("data.table")
require_package("bit64")
require_package("collapse")
require_package("nanoparquet")

contract_environment <- environment(openwrangler_r_frame_contract$materialize_summaries)
direct_profile_rows <- get("maximum_direct_profile_rows", contract_environment, inherits = FALSE)
compare_signed_decimal_text <- get("compare_integer_text", contract_environment, inherits = FALSE)

oracle_decimal_parts <- function(value) {
  characters <- strsplit(value, "", fixed = TRUE)[[1L]]
  negative <- identical(characters[[1L]], "-")
  if (negative || identical(characters[[1L]], "+")) characters <- characters[-1L]
  digits <- as.integer(characters)
  if (anyNA(digits) || any(digits < 0L | digits > 9L)) {
    stop("invalid decimal text in the independent test oracle", call. = FALSE)
  }
  nonzero_positions <- which(digits != 0L)
  if (length(nonzero_positions) == 0L) return(list(sign = 0L, digits = 0L))
  first_nonzero <- nonzero_positions[[1L]]
  list(
    sign = if (negative) -1L else 1L,
    digits = rev(digits[first_nonzero:length(digits)])
  )
}

oracle_compare_signed_decimal_text <- function(left, right) {
  left_parts <- oracle_decimal_parts(left)
  right_parts <- oracle_decimal_parts(right)
  width <- max(length(left_parts$digits), length(right_parts$digits)) + 1L
  coefficients <- integer(width)
  left_positions <- seq_along(left_parts$digits)
  right_positions <- seq_along(right_parts$digits)
  coefficients[left_positions] <- coefficients[left_positions] + left_parts$sign * left_parts$digits
  coefficients[right_positions] <- coefficients[right_positions] - right_parts$sign * right_parts$digits

  residual <- integer(width)
  carry <- 0L
  for (position in seq_len(width)) {
    total <- coefficients[[position]] + carry
    residual[[position]] <- total %% 10L
    carry <- (total - residual[[position]]) %/% 10L
  }
  if (carry < 0L) -1L else if (carry > 0L || any(residual != 0L)) 1L else 0L
}

frame_contract_case_names <- c(
  "decimal-ordering",
  "capture-and-export",
  "custom-code",
  "group-by",
  "column-operations",
  "by-example",
  "formula",
  "text",
  "numeric-and-datetime",
  "fill-missing",
  "cast-and-structure",
  "profiling",
  "interactive",
  "validation-and-categorical"
)
selected_frame_contract_case <- Sys.getenv("OPEN_WRANGLER_R_FRAME_CASE", unset = NA_character_)
if (
  length(selected_frame_contract_case) != 1L || is.na(selected_frame_contract_case) ||
    !(selected_frame_contract_case %in% frame_contract_case_names)
) {
  stop(
    sprintf(
      "Select exactly one Native R frame contract case from: %s",
      paste(frame_contract_case_names, collapse = ", ")
    ),
    call. = FALSE
  )
}
frame_contract_case_run_count <- 0L
run_frame_contract_case <- function(case_name, expression) {
  if (!identical(selected_frame_contract_case, case_name)) return(invisible(NULL))
  frame_contract_case_run_count <<- frame_contract_case_run_count + 1L
  force(expression)
  invisible(NULL)
}

frame_contract_base_frame <- function() {
  data.frame(
    duplicate = c(TRUE, NA, FALSE),
    duplicate = c(1L, NA_integer_, -2L),
    `non syntactic` = c(1.5, NaN, Inf),
    strings = c("alpha", NA_character_, "café"),
    category = factor(c("high", NA, "low"), levels = c("low", "high")),
    ordered = ordered(c("small", "large", NA), levels = c("small", "large")),
    date = as.Date(c("2026-01-01", NA, "2026-01-03")),
    instant = as.POSIXct(c("2026-01-01 12:00:00", NA, "2026-01-03 12:00:00"), tz = "Europe/Berlin"),
    elapsed = as.difftime(c(1, NA, 3), units = "hours"),
    wide = bit64::as.integer64(c("9223372036854775806", NA, "-9223372036854775807")),
    check.names = FALSE
  )
}

frame_contract_formula_limit_frame <- function() {
  structure(
    setNames(rep(list(1L), 2048L), paste0("column ", seq_len(2048L))),
    row.names = 1L,
    class = "data.frame"
  )
}

frame_contract_collapse_source <- function() {
  data.frame(
    row_id = 1:3,
    group = c("b", "a", "a"),
    value = c(3L, 1L, 2L),
    check.names = FALSE
  )
}

profile_reference <- function(capture, position) {
  schema <- capture$descriptor$schema[[position]]
  list(id = schema$id, name = schema$name)
}

source(file.path("r/tests/frame_contract", paste0(selected_frame_contract_case, ".R")), local = FALSE)


assert_identical(
  frame_contract_case_run_count,
  1L,
  sprintf("Native R frame contract case %s did not run exactly once", selected_frame_contract_case)
)
message(sprintf("R frame contract case %s passed", selected_frame_contract_case))
