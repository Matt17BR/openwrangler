source_environment$formula_frame <- data.frame(
  left = c(8, -8, 9, NA_real_, 2),
  right = c(2, 2, 3, 4, NA_real_),
  whole = c(4L, -4L, 6L, NA_integer_, 2L),
  text = c("a", "b", "c", "d", "e"),
  row.names = paste0("formula-", seq_len(5L)),
  check.names = FALSE
)
formula_before <- unserialize(serialize(source_environment$formula_frame, NULL, version = 3L))
formula_open <- dispatch(
  "openSession",
  list(sessionId = formula_session_id, variableName = "formula_frame", page = page_window())
)
assert_identical(formula_open$kind, "page", "the R Formula session did not open")

formula_chain_step <- function(id, terms, left_position = 1L, left_name = "left", new_column = "chain result") {
  list(
    id = id,
    kind = "formula",
    params = list(
      leftColumn = list(id = sprintf("r:c:%d", left_position - 1L), name = left_name),
      newColumn = new_column,
      terms = terms
    )
  )
}
formula_chain_terms <- list(
  list(operator = "add", rightColumn = list(id = "r:c:2", name = "whole")),
  list(operator = "multiply", value = 2)
)
formula_chain_missing_terms <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step("formula-chain-empty", list()),
    page = page_window()
  )
)
assert_identical(formula_chain_missing_terms$kind, "error", "R Formula accepted an empty term chain")
assert_identical(formula_chain_missing_terms$code, "invalid_request", "the empty R Formula chain diagnostic changed")

formula_chain_too_many <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step(
      "formula-chain-long",
      lapply(seq_len(9L), function(index) list(operator = "add", value = 1))
    ),
    page = page_window()
  )
)
assert_identical(formula_chain_too_many$kind, "error", "R Formula accepted more than eight terms")
assert_identical(formula_chain_too_many$code, "invalid_request", "the long R Formula chain diagnostic changed")

formula_chain_mixed <- formula_chain_step("formula-chain-mixed", formula_chain_terms)
formula_chain_mixed$params$operator <- "add"
formula_chain_mixed_result <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_mixed,
    page = page_window()
  )
)
assert_identical(formula_chain_mixed_result$kind, "error", "R Formula accepted legacy fields beside terms")
assert_identical(formula_chain_mixed_result$code, "invalid_request", "the mixed R Formula chain diagnostic changed")

formula_chain_missing_operator <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step("formula-chain-operator", list(list(value = 2))),
    page = page_window()
  )
)
assert_identical(formula_chain_missing_operator$kind, "error", "R Formula accepted a term without an operator")
assert_identical(formula_chain_missing_operator$code, "invalid_request", "the operatorless R Formula term diagnostic changed")

formula_chain_both_operands <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step(
      "formula-chain-both",
      list(list(operator = "add", rightColumn = list(id = "r:c:2", name = "whole"), value = 2))
    ),
    page = page_window()
  )
)
assert_identical(formula_chain_both_operands$kind, "error", "R Formula accepted both operands in a term")
assert_identical(formula_chain_both_operands$code, "invalid_request", "the ambiguous R Formula term diagnostic changed")

formula_chain_bad_operator <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step(
      "formula-chain-unsupported",
      list(list(operator = "log", value = 2))
    ),
    page = page_window()
  )
)
assert_identical(formula_chain_bad_operator$kind, "error", "R Formula accepted an unsupported term operator")
assert_identical(formula_chain_bad_operator$code, "invalid_request", "the R Formula term operator diagnostic changed")

formula_chain_bad_scalar <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_chain_step(
      "formula-chain-scalar",
      list(list(operator = "add", value = "2.5"))
    ),
    page = page_window()
  )
)
assert_identical(formula_chain_bad_scalar$kind, "error", "R Formula accepted a fractional text term")
assert_identical(formula_chain_bad_scalar$code, "invalid_request", "the R Formula term scalar diagnostic changed")

formula_extra_step <- formula_step("formula-extra", "add", "extra", right_position = 2L, right_name = "right")
formula_extra_step$params$extra <- TRUE
formula_extra <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_extra_step,
    page = page_window()
  )
)
assert_identical(formula_extra$kind, "error", "R Formula accepted an unknown parameter")
assert_identical(formula_extra$code, "invalid_request", "the R Formula exact-record diagnostic changed")

formula_missing_operand <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = list(
      id = "formula-missing-operand",
      kind = "formula",
      params = list(
        leftColumn = list(id = "r:c:0", name = "left"),
        operator = "add",
        newColumn = "missing operand"
      )
    ),
    page = page_window()
  )
)
assert_identical(formula_missing_operand$kind, "error", "R Formula accepted no right operand")
assert_identical(formula_missing_operand$code, "invalid_request", "the missing R Formula operand diagnostic changed")

formula_both_operands_step <- formula_step(
  "formula-both-operands",
  "add",
  "both operands",
  right_position = 2L,
  right_name = "right"
)
formula_both_operands_step$params$value <- 2
formula_both_operands <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_both_operands_step,
    page = page_window()
  )
)
assert_identical(formula_both_operands$kind, "error", "R Formula accepted both right operands")
assert_identical(formula_both_operands$code, "invalid_request", "the ambiguous R Formula operand diagnostic changed")

formula_bad_operator <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step("formula-bad-operator", "log", "bad operator", value = 2),
    page = page_window()
  )
)
assert_identical(formula_bad_operator$kind, "error", "R Formula accepted an unknown operator")
assert_identical(formula_bad_operator$code, "invalid_request", "the R Formula operator diagnostic changed")

formula_bad_scalar <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step("formula-bad-scalar", "add", "bad scalar", value = "2.5"),
    page = page_window()
  )
)
assert_identical(formula_bad_scalar$kind, "error", "R Formula accepted a non-numeric scalar")
assert_identical(formula_bad_scalar$code, "invalid_request", "the R Formula scalar diagnostic changed")

formula_legacy_step <- formula_step("formula-legacy", "add", "legacy", value = 2)
formula_legacy_step$params$leftColumn <- "left"
formula_legacy <- dispatch(
  "previewStep",
  list(sessionId = formula_session_id, revision = 0L, step = formula_legacy_step, page = page_window())
)
assert_identical(formula_legacy$kind, "error", "R Formula accepted a legacy string column")
assert_identical(formula_legacy$code, "invalid_request", "the R Formula legacy-column diagnostic changed")

formula_stale <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step(
      "formula-stale",
      "add",
      "stale",
      left_position = 2L,
      left_name = "left",
      value = 2
    ),
    page = page_window()
  )
)
assert_identical(formula_stale$kind, "error", "R Formula accepted an ID/name mismatch")
assert_identical(formula_stale$code, "stale_column", "the R Formula stale-column diagnostic changed")

formula_text <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step(
      "formula-text",
      "add",
      "text result",
      left_position = 4L,
      left_name = "text",
      value = 2
    ),
    page = page_window()
  )
)
assert_identical(formula_text$kind, "error", "R Formula accepted a text operand")
assert_identical(formula_text$code, "invalid_request", "the R Formula type diagnostic changed")

formula_collision <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step("formula-collision", "add", "right", value = 2),
    page = page_window()
  )
)
assert_identical(formula_collision$kind, "error", "R Formula overwrote an existing column")
assert_identical(formula_collision$code, "invalid_request", "the R Formula collision diagnostic changed")

formula_private <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step(
      "formula-private",
      "add",
      "__OPEN_WRANGLER_INTERNAL_ROW_ID_public",
      value = 2
    ),
    page = page_window()
  )
)
assert_identical(formula_private$kind, "error", "R Formula exposed the private row-identity namespace")
assert_identical(formula_private$code, "invalid_request", "the R Formula private-name diagnostic changed")

formula_discard_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = 0L,
    step = formula_step("formula-discard", "add", "discarded", value = 0.5),
    page = page_window()
  )
)
assert_identical(formula_discard_preview$kind, "stepPreview", "a scalar R Formula did not preview")
assert_identical(formula_discard_preview$diff$addedColumns, list("discarded"), "the scalar R Formula diff changed")
assert_identical(formula_discard_preview$diff$changedCells, 0L, "an appended R Formula reported changed cells")
discarded_schema <- formula_discard_preview$page$schema[[5L]]
assert_identical(discarded_schema$id, "c:step:formula-discard:0", "the R Formula output identity changed")
assert_identical(discarded_schema$name, "discarded", "the R Formula output name changed")
assert_identical(discarded_schema$rawType, "double", "the scalar R Formula output was not a double")
assert_identical(discarded_schema$type, "float", "the scalar R Formula output type changed")
assert_identical(discarded_schema$nullable, TRUE, "the scalar R Formula output was not conservatively nullable")
assert_identical(
  numeric_page_values(formula_discard_preview, "discarded"),
  c(8.5, -7.5, 9.5, NA_real_, 2.5),
  "live scalar R Formula values changed"
)
formula_discard <- dispatch(
  "discardDraft",
  list(sessionId = formula_session_id, revision = formula_discard_preview$revision, page = page_window())
)
assert_identical(formula_discard$action, "discard", "the scalar R Formula draft did not discard")
assert_identical(formula_discard$code, "", "discarding the only R Formula retained generated code")
assert_identical(
  any(vapply(formula_discard$page$schema, function(column) identical(column$name, "discarded"), logical(1L))),
  FALSE,
  "discarding R Formula retained its output column"
)
assert_identical(source_environment$formula_frame, formula_before, "discarding R Formula mutated its source")

formula_operator_cases <- list(
  list(operator = "add", expected = c(10, -6, 12, NA_real_, NA_real_)),
  list(operator = "subtract", expected = c(6, -10, 6, NA_real_, NA_real_)),
  list(operator = "multiply", expected = c(16, -16, 27, NA_real_, NA_real_)),
  list(operator = "divide", expected = c(4, -4, 3, NA_real_, NA_real_)),
  list(operator = "modulo", expected = c(0, 0, 0, NA_real_, NA_real_)),
  list(operator = "power", expected = c(64, 64, 729, NA_real_, NA_real_))
)
formula_revision <- formula_discard$revision
formula_last_apply <- NULL
for (formula_case in formula_operator_cases) {
  formula_step_id <- paste0("formula-", formula_case$operator)
  formula_output_name <- paste0(formula_case$operator, " result")
  formula_preview <- dispatch(
    "previewStep",
    list(
      sessionId = formula_session_id,
      revision = formula_revision,
      step = formula_step(
        formula_step_id,
        formula_case$operator,
        formula_output_name,
        right_position = 2L,
        right_name = "right"
      ),
      page = page_window()
    )
  )
  assert_identical(
    formula_preview$kind,
    "stepPreview",
    sprintf("R Formula %s did not preview", formula_case$operator)
  )
  assert_identical(
    formula_preview$diff$addedColumns,
    list(formula_output_name),
    sprintf("R Formula %s returned the wrong added-column diff", formula_case$operator)
  )
  formula_output_schema <- formula_preview$page$schema[[length(formula_preview$page$schema)]]
  assert_identical(
    formula_output_schema$id,
    paste0("c:step:", formula_step_id, ":0"),
    sprintf("R Formula %s returned the wrong stable identity", formula_case$operator)
  )
  assert_identical(
    formula_output_schema$rawType,
    "double",
    sprintf("R Formula %s did not publish a double output", formula_case$operator)
  )
  assert_identical(
    formula_output_schema$nullable,
    TRUE,
    sprintf("R Formula %s did not publish nullable output", formula_case$operator)
  )
  assert_identical(
    numeric_page_values(formula_preview, formula_output_name),
    formula_case$expected,
    sprintf("live R Formula %s values changed", formula_case$operator)
  )
  formula_revision <- formula_preview$revision
  formula_last_apply <- dispatch(
    "applyDraft",
    list(sessionId = formula_session_id, revision = formula_revision, page = page_window())
  )
  assert_identical(
    formula_last_apply$action,
    "apply",
    sprintf("R Formula %s did not apply", formula_case$operator)
  )
  formula_revision <- formula_last_apply$revision
}

formula_scalar_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = formula_revision,
    step = formula_step("formula-scalar", "subtract", "scalar result", value = 0.5),
    page = page_window()
  )
)
assert_identical(formula_scalar_preview$kind, "stepPreview", "the applied scalar R Formula did not preview")
formula_revision <- formula_scalar_preview$revision
formula_scalar_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_session_id, revision = formula_revision, page = page_window())
)
assert_identical(formula_scalar_apply$action, "apply", "the scalar R Formula did not apply")
formula_revision <- formula_scalar_apply$revision

formula_inspection <- inspect_step(
  formula_session_id,
  formula_revision,
  "formula-power",
  page_window()
)
assert_identical(formula_inspection$diff$changedCells, 0L, "R Formula history reported changed source cells")
assert_identical(
  setdiff(
    unlist(formula_inspection$outputPage$page$columnIds, use.names = FALSE),
    unlist(formula_inspection$inputPage$page$columnIds, use.names = FALSE)
  ),
  "c:step:formula-power:0",
  "R Formula history lost its stable output identity"
)
assert_schema_less_inspection(formula_inspection, "R Formula inspection")

assign("formula_frame", source_environment$formula_frame, envir = .GlobalEnv)
eval(parse(text = formula_scalar_apply$code), envir = .GlobalEnv)
formula_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
for (formula_case in formula_operator_cases) {
  output_name <- paste0(formula_case$operator, " result")
  assert_identical(
    formula_generated[[output_name]],
    formula_case$expected,
    sprintf("generated R Formula %s values changed", formula_case$operator)
  )
}
assert_identical(
  formula_generated$`scalar result`,
  c(7.5, -8.5, 8.5, NA_real_, 1.5),
  "generated scalar R Formula values changed"
)
assert_identical(row.names(formula_generated), row.names(formula_before), "generated R Formula changed row names")
assert_identical(get("formula_frame", envir = .GlobalEnv), formula_before, "generated R Formula mutated its source")
assert_identical(source_environment$formula_frame, formula_before, "the R Formula lifecycle mutated its source")
rm("formula_frame", "open_wrangler_result", envir = .GlobalEnv)

# Generated code opens a subclassed source with extra frame attributes as its plain flavor.
formula_plain_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_before, envir = formula_plain_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_plain_environment)
formula_subclass_source <- base::structure(formula_before, class = c("foreign_frame", "data.frame"), origin = "test")
formula_subclass_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_subclass_source, envir = formula_subclass_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_subclass_environment)
assert_identical(
  base::get("open_wrangler_result", envir = formula_subclass_environment, inherits = FALSE)[["scalar result"]],
  base::get("open_wrangler_result", envir = formula_plain_environment, inherits = FALSE)[["scalar result"]],
  "generated R Formula changed values on a subclassed source"
)
assert_identical(
  base::get("formula_frame", envir = formula_subclass_environment, inherits = FALSE),
  formula_subclass_source,
  "generated R Formula changed a subclassed source"
)

# Untouched columns are not inspected; verify an NA name on an
# untouched column does not break or mutate the generated Formula execution.
formula_name_source <- formula_before
base::names(formula_name_source)[[3L]] <- NA_character_
formula_name_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_name_source, envir = formula_name_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_name_environment)
assert_identical(
  base::get("open_wrangler_result", envir = formula_name_environment, inherits = FALSE)$`scalar result`,
  c(7.5, -8.5, 8.5, NA_real_, 1.5),
  "an untouched NA column name broke generated R Formula"
)

formula_result_name_session_id <- "aaaabbbb-cccc-4ddd-8eee-ffff00001111"
source_environment$open_wrangler_result <- formula_before
formula_result_name_before <- serialize(source_environment$open_wrangler_result, NULL, version = 3L)
formula_result_name_open <- dispatch(
  "openSession",
  list(
    sessionId = formula_result_name_session_id,
    variableName = "open_wrangler_result",
    page = page_window()
  )
)
assert_identical(formula_result_name_open$kind, "page", "the same-name Formula session did not open")
formula_result_name_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_result_name_session_id,
    revision = 0L,
    step = formula_step("formula-result-name", "add", "same-name result", value = 1),
    page = page_window()
  )
)
assert_identical(formula_result_name_preview$kind, "stepPreview", "the same-name Formula did not preview")
formula_result_name_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_result_name_session_id, revision = 1L, page = page_window())
)
assert_identical(formula_result_name_apply$kind, "planUpdated", "the same-name Formula did not apply")
formula_result_name_environment <- new.env(parent = baseenv())
base::assign("open_wrangler_result", formula_before, envir = formula_result_name_environment)
base::eval(base::parse(text = formula_result_name_apply$code), envir = formula_result_name_environment)
assert_identical(
  serialize(base::get("open_wrangler_result", envir = formula_result_name_environment), NULL, version = 3L),
  formula_result_name_before,
  "generated R overwrote a source named open_wrangler_result"
)
assert_identical(
  base::get("open_wrangler_result_2", envir = formula_result_name_environment)$`same-name result`,
  c(9, -7, 10, NA_real_, 3),
  "generated R did not publish the same-name source result separately"
)
if (!grepl("open_wrangler_result_2 <- clean_data(open_wrangler_result)", formula_result_name_apply$code, fixed = TRUE)) {
  stop("generated R did not declare its alternate same-name result binding", call. = FALSE)
}
invisible(dispatch("closeSession", list(sessionId = formula_result_name_session_id)))

# Generated R code checks only columns the plan uses and does not
# reject untouched columns with extra attributes, classes, or payload budgets.
formula_column_attribute_source <- formula_before
base::attr(formula_column_attribute_source$text, "evil") <- "unsupported"
formula_column_attribute_before <- serialize(formula_column_attribute_source, NULL, version = 3L)
formula_column_attribute_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_column_attribute_source, envir = formula_column_attribute_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_column_attribute_environment)
assert_identical(
  base::get("open_wrangler_result", envir = formula_column_attribute_environment, inherits = FALSE)$`scalar result`,
  c(7.5, -8.5, 8.5, NA_real_, 1.5),
  "generated R Formula failed when an untouched column carried an extra attribute"
)
assert_identical(
  serialize(base::get("formula_frame", envir = formula_column_attribute_environment), NULL, version = 3L),
  formula_column_attribute_before,
  "generated R Formula mutated a source with an untouched column attribute"
)

formula_empty_row_name_source <- formula_before
row.names(formula_empty_row_name_source) <- c("", paste0("explicit-", seq_len(nrow(formula_before) - 1L)))
formula_empty_row_name_before <- serialize(formula_empty_row_name_source, NULL, version = 3L)
formula_empty_row_name_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_empty_row_name_source, envir = formula_empty_row_name_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_empty_row_name_environment)
formula_empty_row_name_generated <- base::get(
  "open_wrangler_result",
  envir = formula_empty_row_name_environment,
  inherits = FALSE
)
assert_identical(
  row.names(formula_empty_row_name_generated),
  row.names(formula_empty_row_name_source),
  "generated R Formula rejected or changed a valid explicit empty row name"
)
assert_identical(
  serialize(base::get("formula_frame", envir = formula_empty_row_name_environment), NULL, version = 3L),
  formula_empty_row_name_before,
  "generated R Formula mutated a source with an explicit empty row name"
)

formula_explicit_sequence_source <- formula_before
base::attr(
  formula_explicit_sequence_source,
  "row.names"
) <- c(NA_integer_, nrow(formula_explicit_sequence_source))
formula_explicit_sequence_before <- serialize(formula_explicit_sequence_source, NULL, version = 3L)
formula_explicit_sequence_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_explicit_sequence_source, envir = formula_explicit_sequence_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_explicit_sequence_environment)
formula_explicit_sequence_generated <- base::get(
  "open_wrangler_result",
  envir = formula_explicit_sequence_environment,
  inherits = FALSE
)
assert_identical(
  row.names(formula_explicit_sequence_generated),
  row.names(formula_explicit_sequence_source),
  "generated R Formula rejected valid explicit sequential integer row names"
)
assert_identical(
  serialize(base::get("formula_frame", envir = formula_explicit_sequence_environment), NULL, version = 3L),
  formula_explicit_sequence_before,
  "generated R Formula mutated explicit sequential integer row names"
)

formula_attributed_names_source <- formula_before
base::attr(
  formula_attributed_names_source,
  "names"
) <- base::structure(base::names(formula_attributed_names_source), class = "accepted_frame_names")
base::attr(
  formula_attributed_names_source,
  "row.names"
) <- base::structure(base::row.names(formula_attributed_names_source), class = "accepted_row_names")
formula_attributed_names_before <- serialize(formula_attributed_names_source, NULL, version = 3L)
formula_attributed_names_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_attributed_names_source, envir = formula_attributed_names_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_attributed_names_environment)
formula_attributed_names_generated <- base::get(
  "open_wrangler_result",
  envir = formula_attributed_names_environment,
  inherits = FALSE
)
assert_identical(
  formula_attributed_names_generated$`scalar result`,
  c(7.5, -8.5, 8.5, NA_real_, 1.5),
  "generated R Formula rejected live-supported attributed frame or row names"
)
assert_identical(
  serialize(base::get("formula_frame", envir = formula_attributed_names_environment), NULL, version = 3L),
  formula_attributed_names_before,
  "generated R Formula mutated a source with attributed frame or row names"
)

formula_factor_payload_budget <- 16L * 1024L * 1024L
formula_factor_level_bytes <- 8190L
formula_factor_boundary_count <- 2047L
formula_factor_levels <- paste0(
  sprintf("%04d", seq_len(formula_factor_boundary_count + 1L)),
  strrep("x", formula_factor_level_bytes - 4L)
)
formula_factor_metadata_base <- 1024L + 5L * 512L
assert_identical(
  formula_factor_metadata_base +
    formula_factor_boundary_count * (formula_factor_level_bytes + 3L) <= formula_factor_payload_budget,
  TRUE,
  "the generated factor-metadata boundary fixture no longer fits the payload budget"
)
assert_identical(
  formula_factor_metadata_base +
    (formula_factor_boundary_count + 1L) * (formula_factor_level_bytes + 3L) > formula_factor_payload_budget,
  TRUE,
  "the oversized generated factor-metadata fixture no longer exceeds the payload budget"
)
formula_factor_boundary_source <- formula_before
formula_factor_boundary_source$factor <- base::structure(
  seq_len(nrow(formula_factor_boundary_source)),
  levels = formula_factor_levels[seq_len(formula_factor_boundary_count)],
  class = "factor"
)
formula_factor_boundary_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_factor_boundary_source, envir = formula_factor_boundary_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_factor_boundary_environment)
formula_factor_boundary_generated <- base::get(
  "open_wrangler_result",
  envir = formula_factor_boundary_environment,
  inherits = FALSE
)
assert_identical(
  levels(formula_factor_boundary_generated$factor),
  levels(formula_factor_boundary_source$factor),
  "generated R Formula rejected factor metadata below its aggregate payload budget"
)
assert_identical(
  base::get("formula_frame", envir = formula_factor_boundary_environment, inherits = FALSE),
  formula_factor_boundary_source,
  "generated R Formula mutated factor metadata at the aggregate payload boundary"
)

formula_factor_oversized_source <- formula_factor_boundary_source
base::attr(formula_factor_oversized_source$factor, "levels") <- formula_factor_levels
formula_factor_oversized_environment <- new.env(parent = baseenv())
base::assign("formula_frame", formula_factor_oversized_source, envir = formula_factor_oversized_environment)
base::eval(base::parse(text = formula_scalar_apply$code), envir = formula_factor_oversized_environment)
assert_identical(
  base::get("formula_frame", envir = formula_factor_oversized_environment, inherits = FALSE),
  formula_factor_oversized_source,
  "generated R Formula mutated untouched oversized factor metadata"
)
rm(
  formula_factor_levels,
  formula_factor_boundary_source,
  formula_factor_boundary_environment,
  formula_factor_boundary_generated,
  formula_factor_oversized_source,
  formula_factor_oversized_environment
)

formula_undo <- dispatch(
  "undoStep",
  list(sessionId = formula_session_id, revision = formula_revision, page = page_window())
)
assert_identical(formula_undo$action, "undo", "the scalar R Formula did not undo")
assert_identical(
  any(vapply(formula_undo$page$schema, function(column) identical(column$name, "scalar result"), logical(1L))),
  FALSE,
  "undo retained the scalar R Formula output"
)
assert_identical(
  any(vapply(formula_undo$page$schema, function(column) identical(column$name, "power result"), logical(1L))),
  TRUE,
  "undo removed more than the latest R Formula step"
)
formula_chain_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_session_id,
    revision = formula_undo$revision,
    step = formula_chain_step("formula-chain", formula_chain_terms),
    page = page_window()
  )
)
assert_identical(formula_chain_preview$kind, "stepPreview", "the chained R Formula did not preview")
assert_identical(
  numeric_page_values(formula_chain_preview, "chain result"),
  c(24, -24, 30, NA_real_, 8),
  "the chained R Formula values changed"
)
formula_chain_discard <- dispatch(
  "discardDraft",
  list(sessionId = formula_session_id, revision = formula_chain_preview$revision, page = page_window())
)
assert_identical(formula_chain_discard$action, "discard", "the chained R Formula draft did not discard")
invisible(dispatch("closeSession", list(sessionId = formula_session_id)))

source_environment$formula_integer64_frame <- data.frame(
  wide = bit64::as.integer64(c("9007199254740993", "-9007199254740993", NA)),
  delta = bit64::as.integer64(c("2", "3", "4")),
  check.names = FALSE
)
class(source_environment$formula_integer64_frame) <- NULL
attr(source_environment$formula_integer64_frame$wide, "names") <- c("wide-a", "wide-b", "wide-c")
attr(source_environment$formula_integer64_frame$delta, "names") <- c("wide-a", "wide-b", "wide-c")
class(source_environment$formula_integer64_frame) <- "data.frame"
formula_integer64_before <- unserialize(serialize(
  source_environment$formula_integer64_frame,
  NULL,
  version = 3L
))
formula_integer64_open <- dispatch(
  "openSession",
  list(
    sessionId = formula_integer64_session_id,
    variableName = "formula_integer64_frame",
    page = page_window()
  )
)
assert_identical(formula_integer64_open$kind, "page", "the integer64 R Formula session did not open")
formula_integer64_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_integer64_session_id,
    revision = 0L,
    step = formula_step(
      "formula-integer64-add",
      "add",
      "exact sum",
      left_name = "wide",
      right_position = 2L,
      right_name = "delta"
    ),
    page = page_window()
  )
)
assert_identical(formula_integer64_preview$kind, "stepPreview", "integer64 R Formula did not preview")
assert_identical(
  formula_integer64_preview$diff$addedColumns,
  list("exact sum"),
  "integer64 R Formula returned the wrong diff"
)
formula_integer64_schema <- formula_integer64_preview$page$schema[[3L]]
assert_identical(formula_integer64_schema$id, "c:step:formula-integer64-add:0", "integer64 R Formula changed its output identity")
assert_identical(formula_integer64_schema$rawType, "integer64", "integer64 R Formula narrowed its output")
assert_identical(formula_integer64_schema$nullable, TRUE, "integer64 R Formula lost output nullability")
formula_integer64_preview_values <- vapply(
  formula_integer64_preview$page$page$rows,
  function(row) {
    cell <- row$values[[3L]]
    if (identical(cell$kind, "null")) NA_character_ else as.character(cell$raw)
  },
  character(1L),
  USE.NAMES = FALSE
)
assert_identical(
  formula_integer64_preview_values,
  c("9007199254740995", "-9007199254740990", NA_character_),
  "live integer64 R Formula lost exact values"
)
formula_integer64_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_integer64_session_id, revision = 1L, page = page_window())
)
assert_identical(formula_integer64_apply$action, "apply", "integer64 R Formula did not apply")
assert_identical(
  vapply(
    formula_integer64_apply$page$page$rows,
    function(row) {
      cell <- row$values[[3L]]
      if (identical(cell$kind, "null")) NA_character_ else as.character(cell$raw)
    },
    character(1L),
    USE.NAMES = FALSE
  ),
  formula_integer64_preview_values,
  "applied integer64 R Formula disagreed with its preview"
)
formula_integer64_s3_ops <- c("+", "-", "*", "%%", "/", "^", "[<-")
formula_integer64_s3_methods <- list(
  ops = setNames(lapply(formula_integer64_s3_ops, getS3method, class = "integer64"), formula_integer64_s3_ops),
  as_double = getS3method("as.double", "integer64"),
  is_na = getS3method("is.na", "integer64")
)
on.exit({
  for (generic in formula_integer64_s3_ops) {
    registerS3method(generic, "integer64", formula_integer64_s3_methods$ops[[generic]], envir = .GlobalEnv)
  }
  registerS3method("as.double", "integer64", formula_integer64_s3_methods$as_double, envir = .GlobalEnv)
  registerS3method("is.na", "integer64", formula_integer64_s3_methods$is_na, envir = .GlobalEnv)
}, add = TRUE)
for (generic in formula_integer64_s3_ops) {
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
registerS3method("is.na", "integer64", function(x) rep.int(FALSE, length(x)), envir = .GlobalEnv)
formula_integer64_safe_character <- get(
  "as.character.integer64",
  envir = asNamespace("bit64"),
  inherits = FALSE
)
formula_integer64_poisoned_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_integer64_session_id,
    revision = 2L,
    step = formula_step(
      "formula-integer64-poisoned-add",
      "add",
      "poison-proof sum",
      left_name = "wide",
      right_position = 2L,
      right_name = "delta"
    ),
    page = page_window()
  )
)
assert_identical(
  formula_integer64_poisoned_preview$kind,
  "stepPreview",
  "live integer64 R Formula used poisoned registered S3 methods"
)
assert_identical(
  vapply(
    formula_integer64_poisoned_preview$page$page$rows,
    function(row) {
      cell <- row$values[[4L]]
      if (identical(cell$kind, "null")) NA_character_ else as.character(cell$raw)
    },
    character(1L),
    USE.NAMES = FALSE
  ),
  formula_integer64_preview_values,
  "live integer64 R Formula changed under registered S3 poisoning"
)
formula_integer64_poisoned_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_integer64_session_id, revision = 3L, page = page_window())
)
assert_identical(
  formula_integer64_poisoned_apply$action,
  "apply",
  "live integer64 R Formula could not apply under registered S3 poisoning"
)
formula_integer64_divide_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_integer64_session_id,
    revision = 4L,
    step = formula_step(
      "formula-integer64-poisoned-divide",
      "divide",
      "poison-proof division",
      left_name = "wide",
      value = 2L
    ),
    page = page_window()
  )
)
assert_identical(
  numeric_page_values(formula_integer64_divide_preview, "poison-proof division"),
  c(4503599627370496, -4503599627370496, NA_real_),
  "live integer64 R Formula used poisoned registered conversion"
)
formula_integer64_divide_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_integer64_session_id, revision = 5L, page = page_window())
)
assert_identical(
  formula_integer64_divide_apply$action,
  "apply",
  "integer64 division could not apply under registered S3 poisoning"
)
formula_integer64_power_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_integer64_session_id,
    revision = 6L,
    step = formula_step(
      "formula-integer64-named-power",
      "power",
      "named power",
      left_position = 2L,
      left_name = "delta",
      value = 2L
    ),
    page = page_window()
  )
)
assert_identical(
  formula_integer64_power_preview$kind,
  "stepPreview",
  "live named integer64 power did not preview"
)
formula_integer64_power_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_integer64_session_id, revision = 7L, page = page_window())
)
assert_identical(formula_integer64_power_apply$action, "apply", "named integer64 power did not apply")
formula_integer64_mixed_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_integer64_session_id,
    revision = 8L,
    step = formula_step(
      "formula-integer64-named-mixed",
      "add",
      "named mixed",
      left_name = "wide",
      value = 0.5
    ),
    page = page_window()
  )
)
assert_identical(
  numeric_page_values(formula_integer64_mixed_preview, "named mixed"),
  c(9007199254740992, -9007199254740992, NA_real_),
  "live named mixed-double Formula changed values"
)
formula_integer64_mixed_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_integer64_session_id, revision = 9L, page = page_window())
)
assert_identical(formula_integer64_mixed_apply$action, "apply", "named mixed-double Formula did not apply")
for (generic in formula_integer64_s3_ops) {
  registerS3method(generic, "integer64", formula_integer64_s3_methods$ops[[generic]], envir = .GlobalEnv)
}
registerS3method("as.double", "integer64", formula_integer64_s3_methods$as_double, envir = .GlobalEnv)
registerS3method("is.na", "integer64", formula_integer64_s3_methods$is_na, envir = .GlobalEnv)
assign("formula_integer64_frame", source_environment$formula_integer64_frame, envir = .GlobalEnv)
assert_no_warning(
  eval(parse(text = formula_integer64_mixed_apply$code), envir = .GlobalEnv),
  "generated named mixed integer64 Formula"
)
formula_integer64_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(class(formula_integer64_generated$`exact sum`), "integer64", "generated integer64 R Formula changed type")
assert_identical(
  unname(formula_integer64_safe_character(formula_integer64_generated$`exact sum`)),
  formula_integer64_preview_values,
  "generated integer64 R Formula disagreed with live execution"
)
assert_identical(
  attr(formula_integer64_generated$`exact sum`, "names", exact = TRUE),
  c("wide-a", "wide-b", "wide-c"),
  "generated integer64 R Formula did not preserve aligned names"
)
assert_identical(
  unname(formula_integer64_generated$`poison-proof division`),
  c(4503599627370496, -4503599627370496, NA_real_),
  "generated integer64 R Formula used poisoned registered conversion"
)
assert_identical(attr(formula_integer64_generated$`poison-proof division`, "names", exact = TRUE), c("wide-a", "wide-b", "wide-c"), "generated division lost aligned names")
assert_identical(unname(formula_integer64_generated$`named power`), c(4, 9, 16), "generated integer64 power changed values")
assert_identical(attr(formula_integer64_generated$`named power`, "names", exact = TRUE), c("wide-a", "wide-b", "wide-c"), "generated integer64 power lost aligned names")
assert_identical(unname(formula_integer64_generated$`named mixed`), c(9007199254740992, -9007199254740992, NA_real_), "generated mixed-double Formula changed values")
assert_identical(attr(formula_integer64_generated$`named mixed`, "names", exact = TRUE), c("wide-a", "wide-b", "wide-c"), "generated mixed-double Formula lost aligned names")
formula_integer64_child_bundle <- tempfile(fileext = ".rds")
formula_integer64_child_script <- tempfile(fileext = ".R")
saveRDS(
  list(frame = source_environment$formula_integer64_frame, code = formula_integer64_mixed_apply$code),
  formula_integer64_child_bundle,
  version = 3L
)
writeLines(c(
  "source(\"r/tests/warning_contract_assertions.R\", local = FALSE)",
  "invisible(assert_no_warning({",
  "local({",
  "  arguments <- commandArgs(trailingOnly = TRUE)",
  "  if (isNamespaceLoaded(\"bit64\")) stop(\"bit64 was already loaded in the cold generated-Formula child\", call. = FALSE)",
  "  bundle <- readRDS(arguments[[1L]])",
  "  if (isNamespaceLoaded(\"bit64\")) stop(\"readRDS unexpectedly loaded bit64 in the generated-Formula child\", call. = FALSE)",
  "  assign(\"formula_integer64_frame\", bundle$frame, envir = .GlobalEnv)",
  "  eval(parse(text = bundle$code), envir = .GlobalEnv)",
  "  cold <- get(\"open_wrangler_result\", envir = .GlobalEnv, inherits = FALSE)",
  "  safe_character <- get(\"as.character.integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)",
  "  if (!identical(unname(safe_character(cold$`exact sum`)), c(\"9007199254740995\", \"-9007199254740990\", NA_character_)) || !identical(unname(cold$`poison-proof division`), c(4503599627370496, -4503599627370496, NA_real_)) || !identical(attr(cold$`poison-proof division`, \"names\", exact = TRUE), c(\"wide-a\", \"wide-b\", \"wide-c\")) || !identical(unname(cold$`named power`), c(4, 9, 16)) || !identical(attr(cold$`named power`, \"names\", exact = TRUE), c(\"wide-a\", \"wide-b\", \"wide-c\")) || !identical(unname(cold$`named mixed`), c(9007199254740992, -9007199254740992, NA_real_)) || !identical(attr(cold$`named mixed`, \"names\", exact = TRUE), c(\"wide-a\", \"wide-b\", \"wide-c\"))) stop(\"cold generated integer64 Formula changed values or names\", call. = FALSE)",
  "})",
  "}, \"cold generated integer64 Formula child\"))"
), formula_integer64_child_script, useBytes = TRUE)
formula_integer64_child_output <- system2(
  file.path(R.home("bin"), "Rscript"),
  c("--vanilla", formula_integer64_child_script, formula_integer64_child_bundle),
  stdout = TRUE,
  stderr = TRUE
)
formula_integer64_child_status <- attr(formula_integer64_child_output, "status", exact = TRUE)
if (!is.null(formula_integer64_child_status) && formula_integer64_child_status != 0L) {
  stop(paste(c("cold or poisoned generated integer64 Formula child failed", formula_integer64_child_output), collapse = "\n"), call. = FALSE)
}
unlink(c(formula_integer64_child_script, formula_integer64_child_bundle))
assert_identical(
  get("formula_integer64_frame", envir = .GlobalEnv),
  formula_integer64_before,
  "generated integer64 R Formula mutated its source"
)
assert_identical(
  source_environment$formula_integer64_frame,
  formula_integer64_before,
  "live integer64 R Formula mutated its source"
)
rm("formula_integer64_frame", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = formula_integer64_session_id)))

source_environment$formula_nullability_frame <- data.frame(
  left = c(1, NA_real_, 3),
  right = c(10, 20, 30),
  check.names = FALSE
)
formula_nullability_before <- unserialize(serialize(
  source_environment$formula_nullability_frame,
  NULL,
  version = 3L
))
formula_nullability_open <- dispatch(
  "openSession",
  list(
    sessionId = formula_nullability_session_id,
    variableName = "formula_nullability_frame",
    page = page_window()
  )
)
assert_identical(formula_nullability_open$kind, "page", "the chained R Formula session did not open")
assert_identical(
  vapply(formula_nullability_open$page$schema, `[[`, logical(1L), "nullable", USE.NAMES = FALSE),
  c(TRUE, TRUE),
  "the chained R Formula source did not start conservatively nullable"
)
formula_nullability_fill_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_nullability_session_id,
    revision = 0L,
    step = fill_step("formula-nullability-fill", "r:c:0", "left", list(kind = "mean")),
    page = page_window()
  )
)
assert_identical(
  formula_nullability_fill_preview$kind,
  "stepPreview",
  "the chained R Formula fill did not preview"
)
assert_identical(
  vapply(
    formula_nullability_fill_preview$page$schema,
    `[[`,
    logical(1L),
    "nullable",
    USE.NAMES = FALSE
  ),
  c(FALSE, TRUE),
  "Fill Missing did not separate left and right nullability"
)
formula_nullability_fill_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_nullability_session_id, revision = 1L, page = page_window())
)
assert_identical(formula_nullability_fill_apply$action, "apply", "the chained R Formula fill did not apply")
formula_nullability_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_nullability_session_id,
    revision = 2L,
    step = formula_step(
      "formula-nullability-add",
      "add",
      "sum",
      right_position = 2L,
      right_name = "right"
    ),
    page = page_window()
  )
)
assert_identical(formula_nullability_preview$kind, "stepPreview", "the chained R Formula did not preview")
assert_identical(
  formula_nullability_preview$page$schema[[1L]]$nullable,
  FALSE,
  "the chained R Formula changed filled-left nullability"
)
assert_identical(
  formula_nullability_preview$page$schema[[2L]]$nullable,
  TRUE,
  "the chained R Formula changed conservative right nullability"
)
assert_identical(
  formula_nullability_preview$page$schema[[3L]]$nullable,
  TRUE,
  "R Formula ignored conservative right-operand nullability"
)
assert_identical(
  numeric_page_values(formula_nullability_preview, "sum"),
  c(11, 22, 33),
  "the chained live R Formula changed values"
)
formula_nullability_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_nullability_session_id, revision = 3L, page = page_window())
)
assert_identical(formula_nullability_apply$action, "apply", "the chained R Formula did not apply")
assert_identical(
  formula_nullability_apply$page$schema[[3L]]$nullable,
  TRUE,
  "applying R Formula lost conservative right-operand nullability"
)
assign(
  "formula_nullability_frame",
  source_environment$formula_nullability_frame,
  envir = .GlobalEnv
)
eval(parse(text = formula_nullability_apply$code), envir = .GlobalEnv)
formula_nullability_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  formula_nullability_generated$left,
  c(1, 2, 3),
  "generated chained Fill Missing changed values"
)
assert_identical(
  formula_nullability_generated$sum,
  c(11, 22, 33),
  "generated chained R Formula disagreed with live execution"
)
assert_identical(
  get("formula_nullability_frame", envir = .GlobalEnv),
  formula_nullability_before,
  "generated chained R Formula mutated its source"
)
assert_identical(
  source_environment$formula_nullability_frame,
  formula_nullability_before,
  "live chained R Formula mutated its source"
)
rm("formula_nullability_frame", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = formula_nullability_session_id)))

source_environment$formula_nonfinite_frame <- data.frame(
  value = c(NaN, Inf, -Inf, 1),
  check.names = FALSE
)
formula_nonfinite_before <- unserialize(serialize(
  source_environment$formula_nonfinite_frame,
  NULL,
  version = 3L
))
formula_nonfinite_open <- dispatch(
  "openSession",
  list(
    sessionId = formula_nonfinite_session_id,
    variableName = "formula_nonfinite_frame",
    page = page_window()
  )
)
assert_identical(formula_nonfinite_open$kind, "page", "the non-finite R Formula session did not open")
formula_nonfinite_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_nonfinite_session_id,
    revision = 0L,
    step = formula_step("formula-nonfinite", "add", "shifted", value = 1, left_name = "value"),
    page = page_window()
  )
)
assert_identical(
  formula_nonfinite_preview$kind,
  "stepPreview",
  sprintf(
    "R Formula rejected source NaN or infinity: %s",
    if (identical(formula_nonfinite_preview$kind, "error")) {
      paste(formula_nonfinite_preview$code, formula_nonfinite_preview$message, sep = ": ")
    } else {
      format(formula_nonfinite_preview)
    }
  )
)
assert_identical(
  vapply(
    formula_nonfinite_preview$page$page$rows,
    function(row) row$values[[2L]]$kind,
    character(1L),
    USE.NAMES = FALSE
  ),
  c("nan", "infinity", "infinity", "number"),
  "live R Formula changed typed source non-finite values"
)
formula_nonfinite_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_nonfinite_session_id, revision = 1L, page = page_window())
)
assert_identical(formula_nonfinite_apply$action, "apply", "the non-finite R Formula did not apply")
assign("formula_nonfinite_frame", source_environment$formula_nonfinite_frame, envir = .GlobalEnv)
eval(parse(text = formula_nonfinite_apply$code), envir = .GlobalEnv)
formula_nonfinite_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  formula_nonfinite_generated$shifted,
  c(NaN, Inf, -Inf, 2),
  "generated R Formula changed source NaN or infinity"
)
assert_identical(
  get("formula_nonfinite_frame", envir = .GlobalEnv),
  formula_nonfinite_before,
  "generated non-finite R Formula mutated its source"
)
assert_identical(
  source_environment$formula_nonfinite_frame,
  formula_nonfinite_before,
  "live non-finite R Formula mutated its source"
)
rm("formula_nonfinite_frame", "open_wrangler_result", envir = .GlobalEnv)

formula_missing_power_source <- data.frame(
  left = c(NA_real_, 1, NaN, Inf),
  right = c(0, NA_real_, 0, 0),
  check.names = FALSE
)
source_environment$formula_missing_power_frame <- formula_missing_power_source
formula_missing_power_session_id <- "a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1"
formula_missing_power_open <- dispatch(
  "openSession",
  list(
    sessionId = formula_missing_power_session_id,
    variableName = "formula_missing_power_frame",
    page = page_window()
  )
)
assert_identical(formula_missing_power_open$kind, "page", "the missing-power R Formula session did not open")
formula_missing_power_preview <- dispatch(
  "previewStep",
  list(
    sessionId = formula_missing_power_session_id,
    revision = 0L,
    step = formula_step(
      "formula-missing-power",
      "power",
      "missing power",
      left_name = "left",
      right_position = 2L,
      right_name = "right"
    ),
    page = page_window()
  )
)
assert_identical(
  vapply(
    formula_missing_power_preview$page$page$rows,
    function(row) row$values[[3L]]$kind,
    character(1L),
    USE.NAMES = FALSE
  ),
  c("null", "null", "number", "number"),
  "live R Formula changed missing, NaN, or infinity power semantics"
)
assert_identical(
  get("snapshot", envir = latest_full_capture, inherits = FALSE)[["missing power"]],
  c(NA_real_, NA_real_, 1, 1),
  "live R Formula changed exact missing-power values or type"
)
formula_missing_power_apply <- dispatch(
  "applyDraft",
  list(sessionId = formula_missing_power_session_id, revision = 1L, page = page_window())
)
assign("formula_missing_power_frame", formula_missing_power_source, envir = .GlobalEnv)
eval(parse(text = formula_missing_power_apply$code), envir = .GlobalEnv)
assert_identical(
  get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)$`missing power`,
  c(NA_real_, NA_real_, 1, 1),
  "generated R Formula changed missing, NaN, or infinity power semantics"
)
rm("formula_missing_power_frame", "open_wrangler_result", envir = .GlobalEnv)
invisible(dispatch("closeSession", list(sessionId = formula_missing_power_session_id)))

invisible(dispatch("closeSession", list(sessionId = formula_nonfinite_session_id)))

source_environment$formula_failure_frame <- data.frame(
  unsafe_double = c(1, .Machine$double.xmax),
  zero_or_two = c(0, 2),
  unsafe_integer = c(.Machine$integer.max, 1L),
  check.names = FALSE
)
formula_failure_before <- unserialize(serialize(source_environment$formula_failure_frame, NULL, version = 3L))
formula_failure_open <- dispatch(
  "openSession",
  list(sessionId = formula_failure_session_id, variableName = "formula_failure_frame", page = page_window())
)
assert_identical(formula_failure_open$kind, "page", "the failing R Formula session did not open")
formula_failure_cases <- list(
  formula_step(
    "formula-divide-zero",
    "divide",
    "divide zero",
    left_name = "unsafe_double",
    right_position = 2L,
    right_name = "zero_or_two"
  ),
  formula_step(
    "formula-modulo-zero",
    "modulo",
    "modulo zero",
    left_name = "unsafe_double",
    right_position = 2L,
    right_name = "zero_or_two"
  ),
  formula_step(
    "formula-power-overflow",
    "power",
    "power overflow",
    left_name = "unsafe_double",
    value = 2
  ),
  formula_step(
    "formula-integer-overflow",
    "add",
    "integer overflow",
    left_position = 3L,
    left_name = "unsafe_integer",
    value = 1L
  )
)
for (formula_failure_step in formula_failure_cases) {
  formula_failure <- dispatch(
    "previewStep",
    list(
      sessionId = formula_failure_session_id,
      revision = 0L,
      step = formula_failure_step,
      page = page_window()
    )
  )
  assert_identical(
    formula_failure$kind,
    "error",
    sprintf("%s did not reject non-finite or overflowing output", formula_failure_step$id)
  )
  assert_identical(
    formula_failure$code,
    "invalid_request",
    sprintf("%s returned the wrong failure code", formula_failure_step$id)
  )
}
formula_failure_page <- dispatch(
  "getPage",
  list(sessionId = formula_failure_session_id, page = page_window())
)
assert_identical(formula_failure_page$kind, "page", "a failed R Formula left its session unusable")
assert_identical(formula_failure_page$page$shape$columns, 3L, "a failed R Formula retained a draft column")
assert_identical(
  source_environment$formula_failure_frame,
  formula_failure_before,
  "a failed R Formula mutated its source"
)
invisible(dispatch("closeSession", list(sessionId = formula_failure_session_id)))
