run_frame_contract_case("formula", local({

formula_frame <- data.frame(
  duplicate = c(1L, 2L, 3L),
  duplicate = c(10L, NA_integer_, 4L),
  `non syntactic` = c(2, 0, -1),
  label = c("a", "b", "c"),
  check.names = FALSE,
  row.names = c("formula-a", "formula-b", "formula-c")
)
formula_before <- unserialize(serialize(formula_frame, NULL, version = 3L))
formula_capture <- openwrangler_r_frame_contract$capture_frame(formula_frame)
formula_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_frame,
  1L,
  "duplicate",
  "add",
  "duplicate sum",
  right_position = 2L,
  right_name = "duplicate"
)
assert_identical(
  formula_result$`duplicate sum`,
  c(11L, NA_integer_, 7L),
  "formula did not bind duplicate column names by exact source position"
)
assert_identical(row.names(formula_result), row.names(formula_frame), "formula changed explicit row names")
formula_result_capture <- openwrangler_r_frame_contract$capture_frame(
  formula_result,
  nullability_source = formula_capture,
  source_positions = c(seq_along(formula_frame), 1L),
  output_ids = c(
    vapply(formula_capture$descriptor$schema, `[[`, character(1L), "id"),
    "c:step:formula-contract:0"
  ),
  formula_positions = 5L,
  formula_right_source_positions = 2L
)
assert_identical(
  formula_result_capture$descriptor$schema[[5L]]$id,
  "c:step:formula-contract:0",
  "formula lost its derived stable identity"
)
assert_identical(formula_result_capture$descriptor$schema[[5L]]$rawType, "integer", "formula changed integer output type")
assert_identical(formula_result_capture$descriptor$schema[[5L]]$nullable, TRUE, "formula hid a missing result")
assert_identical(formula_frame, formula_before, "formula mutated its source data.frame")
formula_result$`duplicate sum`[[1L]] <- 999L
assert_identical(formula_frame, formula_before, "a formula result shared storage with its source")

formula_conservative_source <- data.frame(left = 1:2, right = 10:11, check.names = FALSE)
formula_conservative_live <- openwrangler_r_frame_contract$capture_live_frame(
  function() formula_conservative_source
)
formula_conservative_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_conservative_source,
  1L,
  "left",
  "add",
  "sum",
  right_position = 2L,
  right_name = "right"
)
formula_conservative_capture <- openwrangler_r_frame_contract$capture_frame(
  formula_conservative_result,
  nullability_source = formula_conservative_live,
  source_positions = c(1L, 2L, 1L),
  output_ids = c("r:c:0", "r:c:1", "c:step:formula-nullability:0"),
  formula_positions = 3L,
  formula_right_source_positions = 2L
)
assert_identical(
  formula_conservative_capture$descriptor$schema[[3L]]$nullable,
  TRUE,
  "formula lost the conservative nullability of its right operand"
)

formula_operator_cases <- list(
  add = c(3L, 4L, 5L),
  subtract = c(-1L, 0L, 1L),
  multiply = c(2L, 4L, 6L),
  divide = c(0.5, 1, 1.5),
  modulo = c(1L, 0L, 1L),
  power = c(1, 4, 9)
)
for (operator in names(formula_operator_cases)) {
  result <- openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1:3, check.names = FALSE),
    1L,
    "value",
    operator,
    "result",
    right_value = 2L
  )
  assert_identical(
    result$result,
    formula_operator_cases[[operator]],
    sprintf("formula changed R %s semantics", operator)
  )
}

formula_chain_source <- data.frame(
  units = c(12L, 8L, NA_integer_, 15L, 20L, 5L, 12L, 9L),
  order_id = c(1001L, 1002L, 1003L, 1004L, 1005L, 1006L, 1007L, 1008L),
  check.names = FALSE
)
formula_chain_terms <- list(
  list(operator = "subtract", right_value = 4L),
  list(operator = "multiply", right_position = 2L, right_name = "order_id"),
  list(operator = "add", right_value = 10L),
  list(operator = "modulo", right_value = 17L),
  list(operator = "divide", right_value = 2L),
  list(operator = "power", right_value = 2L)
)
formula_chain_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_chain_source,
  1L,
  "units",
  new_name = "adjusted_score",
  terms = formula_chain_terms
)
assert_identical(
  formula_chain_result$adjusted_score,
  c(30.25, 9, NA_real_, 4, 16, 42.25, 16, 0.25),
  "chained formula did not evaluate terms left to right"
)
formula_chain_single_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_chain_source,
  1L,
  "units",
  new_name = "single_term",
  terms = list(list(operator = "subtract", right_value = 4L))
)
assert_identical(
  formula_chain_single_result$single_term,
  formula_chain_source$units - 4L,
  "single-term formula terms differed from legacy binary evaluation"
)
formula_chain_nullable_source <- data.frame(left = 1:3, right = c(2L, NA_integer_, 4L), check.names = FALSE)
formula_chain_nullable_live <- openwrangler_r_frame_contract$capture_live_frame(
  function() formula_chain_nullable_source
)
formula_chain_nullable_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_chain_nullable_source,
  1L,
  "left",
  new_name = "chained",
  terms = list(
    list(operator = "add", right_position = 2L, right_name = "right"),
    list(operator = "multiply", right_value = 2L)
  )
)
formula_chain_nullable_capture <- openwrangler_r_frame_contract$capture_frame(
  formula_chain_nullable_result,
  nullability_source = formula_chain_nullable_live,
  source_positions = c(1L, 2L, 1L),
  output_ids = c("r:c:0", "r:c:1", "c:step:formula-chain-nullability:0"),
  formula_positions = 3L,
  formula_operand_source_positions = list(c(2L))
)
assert_identical(
  formula_chain_nullable_capture$descriptor$schema[[3L]]$nullable,
  TRUE,
  "chained formula lost the conservative nullability of a later right operand"
)
formula_chain_max_terms <- lapply(seq_len(8L), function(index) list(operator = "add", right_value = 1L))
formula_chain_max_result <- openwrangler_r_frame_contract$formula_column_at(
  data.frame(value = c(1L, NA_integer_), check.names = FALSE),
  1L,
  "value",
  new_name = "bounded",
  terms = formula_chain_max_terms
)
assert_identical(
  formula_chain_max_result$bounded,
  c(9L, NA_integer_),
  "formula did not accept the maximum eight terms"
)

formula_nonfinite_source <- data.frame(value = c(NaN, Inf, -Inf, 1), check.names = FALSE)
formula_nonfinite_capture <- openwrangler_r_frame_contract$capture_frame(formula_nonfinite_source)
formula_nonfinite_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_nonfinite_source,
  1L,
  "value",
  "add",
  "shifted",
  right_value = 1
)
assert_identical(
  formula_nonfinite_result$shifted,
  c(NaN, Inf, -Inf, 2),
  "formula did not preserve source NaN and infinity values"
)
formula_nonfinite_result_capture <- openwrangler_r_frame_contract$capture_frame(
  formula_nonfinite_result,
  nullability_source = formula_nonfinite_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:formula-nonfinite:0"),
  formula_positions = 2L
)
assert_identical(
  formula_nonfinite_result_capture$descriptor$schema[[2L]]$nullable,
  TRUE,
  "formula lost the source NaN nullability contract"
)

formula_flavors <- list(
  data.frame(value = c(1, 2), marker = c("a", "b")),
  tibble::tibble(value = c(1, 2), marker = c("a", "b")),
  collapse::qDF(data.frame(value = c(1, 2), marker = c("a", "b"))),
  collapse::qTBL(data.frame(value = c(1, 2), marker = c("a", "b"))),
  collapse::qDT(data.frame(value = c(1, 2), marker = c("a", "b")))
)
for (source in formula_flavors) {
  source_before <- if (inherits(source, "data.table")) data.table::copy(source) else unserialize(serialize(source, NULL, version = 3L))
  result <- openwrangler_r_frame_contract$formula_column_at(
    source,
    1L,
    "value",
    "multiply",
    "scaled",
    right_value = 2L
  )
  assert_identical(class(result), class(source), "formula changed the R dataframe flavor")
  assert_identical(result$scaled, c(2, 4), "formula changed a flavor-specific numeric result")
  assert_identical(result$marker, source$marker, "formula changed flavor-specific row order")
  assert_identical(source, source_before, "formula mutated a flavor-specific source")
}

formula_table <- data.table::data.table(`primary key` = c(2L, 1L), value = c(20L, 10L), check.names = FALSE)
data.table::setkeyv(formula_table, "primary key")
formula_table_before <- data.table::copy(formula_table)
formula_table_result <- openwrangler_r_frame_contract$formula_column_at(
  formula_table,
  2L,
  "value",
  "divide",
  "ratio",
  right_position = 1L,
  right_name = "primary key"
)
assert_identical(data.table::key(formula_table_result), "primary key", "formula changed a retained data.table key")
assert_identical(formula_table_result$ratio, c(10, 10), "formula changed keyed data.table arithmetic")
assert_identical(formula_table, formula_table_before, "formula mutated its keyed data.table source")

wide_formula <- data.frame(
  value = bit64::as.integer64(c("9007199254740993", NA, "9223372036854775806")),
  check.names = FALSE
)
wide_formula_result <- openwrangler_r_frame_contract$formula_column_at(
  wide_formula,
  1L,
  "value",
  "add",
  "incremented",
  right_value = 1L
)
assert_identical(
  wide_formula_result$incremented,
  bit64::as.integer64(c("9007199254740994", NA, "9223372036854775807")),
  "formula lost exact integer64 arithmetic"
)
named_wide_formula <- wide_formula
class(named_wide_formula) <- NULL
attr(named_wide_formula$value, "names") <- c("wide-a", "wide-b", "wide-c")
class(named_wide_formula) <- "data.frame"
named_wide_result <- openwrangler_r_frame_contract$formula_column_at(
  named_wide_formula,
  1L,
  "value",
  "add",
  "named sum",
  right_value = 1L
)
assert_identical(
  attr(named_wide_result$`named sum`, "names", exact = TRUE),
  c("wide-a", "wide-b", "wide-c"),
  "formula did not preserve aligned integer64 names"
)
named_division_result <- openwrangler_r_frame_contract$formula_column_at(
  named_wide_formula,
  1L,
  "value",
  "divide",
  "named division",
  right_value = 2L
)
assert_identical(
  attr(named_division_result$`named division`, "names", exact = TRUE),
  c("wide-a", "wide-b", "wide-c"),
  "integer64 division did not preserve aligned names"
)
named_power_source <- data.frame(value = bit64::as.integer64(c("2", "3", NA)), check.names = FALSE)
class(named_power_source) <- NULL
attr(named_power_source$value, "names") <- c("power-a", "power-b", "power-c")
class(named_power_source) <- "data.frame"
named_power_result <- openwrangler_r_frame_contract$formula_column_at(
  named_power_source,
  1L,
  "value",
  "power",
  "named power",
  right_value = 2L
)
assert_identical(unname(named_power_result$`named power`), c(4, 9, NA_real_), "integer64 power changed values")
assert_identical(
  attr(named_power_result$`named power`, "names", exact = TRUE),
  c("power-a", "power-b", "power-c"),
  "integer64 power did not preserve aligned names"
)
named_mixed_result <- openwrangler_r_frame_contract$formula_column_at(
  named_power_source,
  1L,
  "value",
  "add",
  "named mixed",
  right_value = 0.5
)
assert_identical(unname(named_mixed_result$`named mixed`), c(2.5, 3.5, NA_real_), "mixed-double Formula changed values")
assert_identical(
  attr(named_mixed_result$`named mixed`, "names", exact = TRUE),
  c("power-a", "power-b", "power-c"),
  "mixed-double Formula did not preserve aligned names"
)

bit64_native_substitution_script <- tempfile(fileext = ".R")
writeLines(c(
  "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
  "invisible(assert_no_warning({",
  "local({",
  "  source(commandArgs(trailingOnly = TRUE)[[1L]], local = FALSE)",
  "  requireNamespace(\"bit64\", quietly = TRUE)",
  "  namespace <- asNamespace(\"bit64\")",
  "  source_frame <- data.frame(value = bit64::as.integer64(c(4, NA)))",
  "  replace_locked <- function(target, replacement) { unlockBinding(target, namespace); assign(target, get(replacement, envir = namespace, inherits = FALSE), envir = namespace); lockBinding(target, namespace) }",
  "  original_plus <- get(\"C_plus_integer64\", envir = namespace, inherits = FALSE)",
  "  unlockBinding(\"C_plus_integer64\", namespace); assign(\"C_plus_integer64\", get(\"C_minus_integer64\", envir = namespace, inherits = FALSE), envir = namespace); lockBinding(\"C_plus_integer64\", namespace)",
  "  on.exit({ unlockBinding(\"C_plus_integer64\", namespace); assign(\"C_plus_integer64\", original_plus, envir = namespace); lockBinding(\"C_plus_integer64\", namespace) }, add = TRUE)",
  "  failed <- inherits(try(openwrangler_r_frame_contract$formula_column_at(source_frame, 1L, \"value\", \"add\", \"sum\", right_value = 1L), silent = TRUE), \"try-error\")",
  "  if (!failed) stop(\"live Formula accepted a substituted bit64 addition primitive\", call. = FALSE)",
  "  unlockBinding(\"C_plus_integer64\", namespace); assign(\"C_plus_integer64\", original_plus, envir = namespace); lockBinding(\"C_plus_integer64\", namespace)",
  "  original_character <- get(\"C_as_character_integer64\", envir = namespace, inherits = FALSE)",
  "  unlockBinding(\"C_as_character_integer64\", namespace); assign(\"C_as_character_integer64\", get(\"C_as_bitstring_integer64\", envir = namespace, inherits = FALSE), envir = namespace); lockBinding(\"C_as_character_integer64\", namespace)",
  "  on.exit({ unlockBinding(\"C_as_character_integer64\", namespace); assign(\"C_as_character_integer64\", original_character, envir = namespace); lockBinding(\"C_as_character_integer64\", namespace) }, add = TRUE)",
  "  failed <- inherits(try({ capture <- openwrangler_r_frame_contract$capture_frame(source_frame); openwrangler_r_frame_contract$materialize_page(capture, row_offset = 0L, row_limit = 2L, column_offset = 0L, column_limit = 1L) }, silent = TRUE), \"try-error\")",
  "  if (!failed) stop(\"page materialization accepted a substituted bit64 character primitive\", call. = FALSE)",
  "})",
  "}, \"bit64 native substitution child\"))"
), bit64_native_substitution_script, useBytes = TRUE)
bit64_native_substitution_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c("--vanilla", bit64_native_substitution_script, normalizePath("r/openwrangler_runtime/frame_contract.R")),
  stdout = TRUE,
  stderr = TRUE
)
bit64_native_substitution_status <- attr(bit64_native_substitution_output, "status", exact = TRUE)
if (!is.null(bit64_native_substitution_status) && bit64_native_substitution_status != 0L) {
  stop(paste(c("bit64 native substitution child failed", bit64_native_substitution_output), collapse = "\n"), call. = FALSE)
}
unlink(bit64_native_substitution_script)

formula_s3_ops <- c("+", "-", "*", "%%", "/", "^", "[<-")
formula_s3_methods <- list(
  ops = setNames(lapply(formula_s3_ops, getS3method, class = "integer64"), formula_s3_ops),
  as_double = getS3method("as.double", "integer64"),
  is_na = getS3method("is.na", "integer64")
)
on.exit({
  for (generic in formula_s3_ops) {
    registerS3method(generic, "integer64", formula_s3_methods$ops[[generic]], envir = .GlobalEnv)
  }
  registerS3method("as.double", "integer64", formula_s3_methods$as_double, envir = .GlobalEnv)
  registerS3method("is.na", "integer64", formula_s3_methods$is_na, envir = .GlobalEnv)
}, add = TRUE)
for (generic in formula_s3_ops) {
  registerS3method(
    generic,
    "integer64",
    function(...) stop("poisoned registered integer64 operation", call. = FALSE),
    envir = .GlobalEnv
  )
}
registerS3method(
  "as.double",
  "integer64",
  function(x, ...) stop("poisoned registered integer64 conversion", call. = FALSE),
  envir = .GlobalEnv
)
registerS3method(
  "is.na",
  "integer64",
  function(x) rep.int(FALSE, length(x)),
  envir = .GlobalEnv
)
formula_poisoned_character <- get("as.character.integer64", envir = asNamespace("bit64"), inherits = FALSE)
formula_poisoned_add <- openwrangler_r_frame_contract$formula_column_at(
  wide_formula,
  1L,
  "value",
  "add",
  "poison-proof sum",
  right_value = 1L
)
assert_identical(
  unname(formula_poisoned_character(formula_poisoned_add$`poison-proof sum`)),
  c("9007199254740994", NA_character_, "9223372036854775807"),
  "formula used poisoned registered integer64 addition or missingness"
)
formula_poisoned_double <- openwrangler_r_frame_contract$formula_column_at(
  data.frame(value = bit64::as.integer64(c("4", NA))),
  1L,
  "value",
  "divide",
  "poison-proof division",
  right_value = 2L
)
assert_identical(
  formula_poisoned_double$`poison-proof division`,
  c(2, NA_real_),
  "formula used poisoned registered integer64 conversion"
)
for (generic in formula_s3_ops) {
  registerS3method(generic, "integer64", formula_s3_methods$ops[[generic]], envir = .GlobalEnv)
}
registerS3method("as.double", "integer64", formula_s3_methods$as_double, envir = .GlobalEnv)
registerS3method("is.na", "integer64", formula_s3_methods$is_na, envir = .GlobalEnv)

formula_cold_rds <- tempfile(fileext = ".rds")
formula_cold_script <- tempfile(fileext = ".R")
saveRDS(named_wide_formula, formula_cold_rds, version = 3L)
writeLines(c(
  "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
  "invisible(assert_no_warning({",
  "local({",
  "  arguments <- commandArgs(trailingOnly = TRUE)",
  "  if (isNamespaceLoaded(\"bit64\")) stop(\"bit64 was already loaded in the cold Formula child\", call. = FALSE)",
  "  source(arguments[[2L]], local = FALSE)",
  "  source_frame <- readRDS(arguments[[1L]])",
  "  if (isNamespaceLoaded(\"bit64\")) stop(\"readRDS unexpectedly loaded bit64 before cold page capture\", call. = FALSE)",
  "  capture <- openwrangler_r_frame_contract$capture_frame(source_frame)",
  "  page <- openwrangler_r_frame_contract$materialize_page(capture, row_offset = 0L, row_limit = 3L, column_offset = 0L, column_limit = 1L)",
  "  if (!identical(page$page$rows[[1L]]$values[[1L]]$raw, \"9007199254740993\") || !identical(page$page$rows[[2L]]$values[[1L]]$kind, \"null\")) stop(\"cold integer64 page materialization lost exact typed values\", call. = FALSE)",
  "  generics <- c(\"+\", \"-\", \"*\", \"%%\", \"/\", \"^\", \"[<-\")",
  "  methods <- setNames(lapply(generics, getS3method, class = \"integer64\"), generics)",
  "  conversion <- getS3method(\"as.double\", \"integer64\")",
  "  missingness <- getS3method(\"is.na\", \"integer64\")",
  "  on.exit({ for (generic in generics) registerS3method(generic, \"integer64\", methods[[generic]], envir = .GlobalEnv); registerS3method(\"as.double\", \"integer64\", conversion, envir = .GlobalEnv); registerS3method(\"is.na\", \"integer64\", missingness, envir = .GlobalEnv) }, add = TRUE)",
  "  for (generic in generics) registerS3method(generic, \"integer64\", function(...) stop(\"poisoned integer64 S3 method\", call. = FALSE), envir = .GlobalEnv)",
  "  registerS3method(\"as.double\", \"integer64\", function(...) stop(\"poisoned integer64 conversion\", call. = FALSE), envir = .GlobalEnv)",
  "  registerS3method(\"is.na\", \"integer64\", function(x) rep.int(FALSE, length(x)), envir = .GlobalEnv)",
  "  exact <- openwrangler_r_frame_contract$formula_column_at(source_frame, 1L, \"value\", \"add\", \"exact\", right_value = 1L)",
  "  safe_character <- get(\"as.character.integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)",
  "  if (!identical(unname(safe_character(exact$exact)), c(\"9007199254740994\", NA_character_, \"9223372036854775807\")) || !identical(attr(exact$exact, \"names\", exact = TRUE), c(\"wide-a\", \"wide-b\", \"wide-c\"))) stop(\"cold Formula used poisoned integer64 arithmetic or lost names\", call. = FALSE)",
  "  widened <- openwrangler_r_frame_contract$formula_column_at(source_frame, 1L, \"value\", \"divide\", \"widened\", right_value = 2L)",
  "  if (!identical(unname(widened$widened), c(4503599627370496, NA_real_, 4611686018427387904)) || !identical(attr(widened$widened, \"names\", exact = TRUE), c(\"wide-a\", \"wide-b\", \"wide-c\"))) stop(\"cold Formula used poisoned integer64 conversion or lost names\", call. = FALSE)",
  "})",
  "}, \"cold integer64 Formula child\"))"
), formula_cold_script, useBytes = TRUE)
formula_cold_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c("--vanilla", formula_cold_script, formula_cold_rds, normalizePath("r/openwrangler_runtime/frame_contract.R")),
  stdout = TRUE,
  stderr = TRUE
)
formula_cold_status <- attr(formula_cold_output, "status", exact = TRUE)
if (!is.null(formula_cold_status) && formula_cold_status != 0L) {
  stop(paste(c("cold integer64 Formula child failed", formula_cold_output), collapse = "\n"), call. = FALSE)
}
unlink(c(formula_cold_script, formula_cold_rds))

assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = bit64::as.integer64("9223372036854775807")),
    1L,
    "value",
    "add",
    "overflow",
    right_value = 1L
  ),
  "operation-output-too-large"
)

for (case in list(
  list(frame = data.frame(value = 1), operator = "divide", operand = 0),
  list(frame = data.frame(value = 1e308), operator = "power", operand = 2),
  list(frame = data.frame(value = .Machine$integer.max), operator = "add", operand = 1L),
  list(frame = data.frame(value = -1), operator = "power", operand = 0.5)
)) {
  assert_error(
    openwrangler_r_frame_contract$formula_column_at(
      case$frame,
      1L,
      "value",
      case$operator,
      "invalid result",
      right_value = case$operand
    ),
    "operation-output-too-large"
  )
}
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1), 1L, "value", "add", "result", right_value = Inf
  ),
  "finite scalar"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1L, label = "a", check.names = FALSE),
    1L,
    "value",
    new_name = "bad",
    terms = list(list(operator = "add", right_position = 2L, right_name = "label"))
  ),
  "numeric R columns"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1L, check.names = FALSE),
    1L,
    "value",
    new_name = "too many",
    terms = lapply(seq_len(9L), function(index) list(operator = "add", right_value = 1L))
  ),
  "between 1 and 8 terms"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1L, check.names = FALSE),
    1L,
    "value",
    operator = "add",
    new_name = "mixed",
    terms = list(list(operator = "add", right_value = 1L))
  ),
  "cannot be combined"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1), 1L, "value", "add", "result"
  ),
  "exactly one"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = 1, other = 2),
    1L,
    "value",
    "add",
    "result",
    right_position = 2L,
    right_name = "other",
    right_value = 1
  ),
  "exactly one"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    data.frame(value = "1"), 1L, "value", "add", "result", right_value = 1
  ),
  "numeric R columns"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    formula_frame, 1L, "duplicate", "add", "label", right_value = 1
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    formula_frame,
    1L,
    "duplicate",
    "add",
    "__OPEN_WRANGLER_INTERNAL_ROW_ID_formula",
    right_value = 1
  ),
  "reserved-column-name"
)
formula_limit_frame <- structure(
  setNames(rep(list(1L), 2048L), paste0("column ", seq_len(2048L))),
  row.names = 1L,
  class = "data.frame"
)
assert_error(
  openwrangler_r_frame_contract$formula_column_at(
    formula_limit_frame, 1L, "column 1", "add", "overflow column", right_value = 1L
  ),
  "column limit"
)
invalid_formula_capture <- formula_result
invalid_formula_capture[[5L]] <- c(Inf, 1, 2)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    invalid_formula_capture,
    nullability_source = formula_capture,
    source_positions = c(seq_along(formula_frame), 1L),
    output_ids = c(
      vapply(formula_capture$descriptor$schema, `[[`, character(1L), "id"),
      "c:step:invalid-formula:0"
    ),
    formula_positions = 5L,
    formula_right_source_positions = 2L
  ),
  "invalid formula output"
)

}))
