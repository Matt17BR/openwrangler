run_frame_contract_case("decimal-ordering", local({

signed_decimal_cases <- list(
  list(left = "-1", right = "0", expected = -1L, label = "negative versus zero"),
  list(left = "0", right = "+1", expected = -1L, label = "zero versus positive"),
  list(left = "-0", right = "+000", expected = 0L, label = "normalized signed zero"),
  list(left = "+00123", right = "123", expected = 0L, label = "normalized positive equality"),
  list(left = "-00123", right = "-123", expected = 0L, label = "normalized negative equality"),
  list(left = "99", right = "100", expected = -1L, label = "positive digit length"),
  list(left = "-100", right = "-99", expected = -1L, label = "negative digit length"),
  list(left = "123456789012345678", right = "123456789012345679", expected = -1L, label = "equal length digits"),
  list(left = strrep("9", 37L), right = strrep("9", 38L), expected = -1L, label = "38 digit lower bound"),
  list(left = strrep("9", 38L), right = paste0("1", strrep("0", 38L)), expected = -1L, label = "38 digit upper bound"),
  list(left = paste0("-", strrep("9", 38L)), right = paste0("-", strrep("9", 37L)), expected = -1L, label = "negative 38 digit bound"),
  list(left = "-9223372036854775809", right = "-9223372036854775808", expected = -1L, label = "below signed 64 bit minimum"),
  list(left = "-9223372036854775808", right = "-9223372036854775807", expected = -1L, label = "signed 64 bit minimum"),
  list(left = "9223372036854775806", right = "9223372036854775807", expected = -1L, label = "signed 64 bit maximum"),
  list(left = "9223372036854775807", right = "9223372036854775808", expected = -1L, label = "above signed 64 bit maximum"),
  list(left = "-9223372036854775808", right = "9223372036854775807", expected = -1L, label = "signed 64 bit extremes")
)

for (case in signed_decimal_cases) {
  oracle_result <- oracle_compare_signed_decimal_text(case$left, case$right)
  assert_identical(oracle_result, case$expected, sprintf("independent oracle failed for %s", case$label))
  assert_identical(
    compare_signed_decimal_text(case$left, case$right),
    case$expected,
    sprintf("canonical signed decimal comparison failed for %s", case$label)
  )
  assert_identical(
    compare_signed_decimal_text(case$right, case$left),
    -case$expected,
    sprintf("canonical signed decimal comparison was not antisymmetric for %s", case$label)
  )
}

property_widths <- c(1L, 2L, 3L, 18L, 19L, 37L, 38L, 39L, 64L, 127L)
property_decimal_text <- function(seed) {
  width <- property_widths[[(seed %% length(property_widths)) + 1L]]
  digits <- vapply(
    seq_len(width),
    function(position) as.character((seed * 17L + position * 31L + seed * position) %% 10L),
    character(1L),
    USE.NAMES = FALSE
  )
  sign <- c("", "-", "+")[[((seed * 5L) %% 3L) + 1L]]
  paste0(sign, strrep("0", (seed * 7L) %% 4L), paste0(digits, collapse = ""))
}

property_values <- vapply(seq_len(160L), property_decimal_text, character(1L), USE.NAMES = FALSE)
canonicalize <- get("normalize_integer_text", contract_environment)
keys <- vapply(c(property_values, unlist(lapply(signed_decimal_cases, function(case) c(case$left, case$right)))),
  canonicalize, character(1L), label = "test key", USE.NAMES = FALSE)
compare_keys <- get("compare_integer_keys", contract_environment)
for (target in c("-9223372036854775808", "-123", "-1", "0", "+00123", "9223372036854775807")) {
  expected <- vapply(keys, oracle_compare_signed_decimal_text, integer(1L), right = target, USE.NAMES = FALSE)
  for (operator in c("equals", "notEquals", "lt", "lte", "gt", "gte")) {
    mask <- switch(operator, equals = expected == 0L, notEquals = expected != 0L,
      lt = expected < 0L, lte = expected <= 0L, gt = expected > 0L, gte = expected >= 0L)
    assert_identical(compare_keys(keys, target, operator), mask, "vector integer keys disagreed with the independent decimal oracle")
    assert_identical(compare_keys(character(), target, operator), logical(), "empty vector integer comparison changed shape")
  }
}
for (index in seq_along(property_values)) {
  partner_index <- ((index * 53L) %% length(property_values)) + 1L
  left <- property_values[[index]]
  right <- property_values[[partner_index]]
  expected <- oracle_compare_signed_decimal_text(left, right)
  assert_identical(
    compare_signed_decimal_text(left, right),
    expected,
    sprintf("canonical signed decimal comparison disagreed with the oracle for property case %d", index)
  )
  assert_identical(
    compare_signed_decimal_text(right, left),
    -expected,
    sprintf("canonical signed decimal comparison was not antisymmetric for property case %d", index)
  )
  assert_identical(
    compare_signed_decimal_text(left, left),
    0L,
    sprintf("canonical signed decimal comparison was not reflexive for property case %d", index)
  )
}

}))
