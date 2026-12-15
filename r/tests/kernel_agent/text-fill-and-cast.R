
source("r/tests/kernel_agent_text.R", local = FALSE)
assert_fill_helpers <- function(code, expected) {
  lines <- strsplit(code, "\n", fixed = TRUE)[[1L]]
  declarations <- grep("^    fill_[a-z_]+ <- function", lines, value = TRUE)
  names <- sub(" <- function.*$", "", trimws(declarations))
  assert_identical(names, expected, "generated R Fill Missing Values included unused, missing, or repeated helpers")
}
fill_open <- dispatch(
  "openSession",
  list(sessionId = fill_session_id, variableName = "fill_frame", page = page_window())
)
assert_identical(fill_open$kind, "page", "the R Fill Missing Values session did not open")

fill_malformed <- dispatch(
  "previewStep",
  list(
    sessionId = fill_session_id,
    revision = 0L,
    step = fill_step("fill-malformed", "r:c:0", "amount", list(kind = "median", value = "1")),
    page = page_window()
  )
)
assert_identical(fill_malformed$kind, "error", "R Fill Missing Values accepted a malformed replacement")
assert_identical(fill_malformed$code, "invalid_request", "the malformed fill replacement diagnostic changed")

fill_oversized <- dispatch(
  "previewStep",
  list(
    sessionId = fill_session_id,
    revision = 0L,
    step = fill_step("fill-oversized", "r:c:1", "label", list(kind = "string", value = strrep("x", 8193L))),
    page = page_window()
  )
)
assert_identical(fill_oversized$kind, "error", "R Fill Missing Values accepted oversized replacement text")
assert_identical(fill_oversized$code, "invalid_request", "the oversized fill replacement diagnostic changed")

fill_amount_preview <- dispatch(
  "previewStep",
  list(
    sessionId = fill_session_id,
    revision = 0L,
    step = fill_step("fill-amount", "r:c:0", "amount", list(kind = "median")),
    page = page_window()
  )
)
assert_identical(fill_amount_preview$kind, "stepPreview", "R Fill Missing Values did not preview")
assert_identical(fill_amount_preview$page$schema[[1L]]$nullable, FALSE, "R Fill Missing Values kept a filled column nullable")
assert_identical(fill_amount_preview$diff$changedCells, 1L, "R Fill Missing Values returned an inexact numeric diff")
assert_identical(fill_amount_preview$diff$cells[[1L]]$before$kind, "null", "the fill diff lost the missing input")
assert_identical(fill_amount_preview$diff$cells[[1L]]$after$raw, "2", "the fill diff lost the median output")
fill_amount_apply <- dispatch(
  "applyDraft",
  list(sessionId = fill_session_id, revision = 1L, page = page_window())
)
assert_identical(fill_amount_apply$action, "apply", "R Fill Missing Values did not apply")

fill_label_preview <- dispatch(
  "previewStep",
  list(
    sessionId = fill_session_id,
    revision = 2L,
    step = fill_step("fill-label", "r:c:1", "label", list(kind = "string", value = "unknown")),
    page = page_window()
  )
)
assert_identical(fill_label_preview$kind, "stepPreview", "R factor Fill Missing Values did not preview")
assert_identical(fill_label_preview$page$schema[[2L]]$nullable, FALSE, "R factor Fill Missing Values stayed nullable")
assert_identical(fill_label_preview$diff$changedCells, 1L, "R factor Fill Missing Values returned an inexact diff")
fill_label_apply <- dispatch(
  "applyDraft",
  list(sessionId = fill_session_id, revision = 3L, page = page_window())
)
assert_identical(fill_label_apply$action, "apply", "R factor Fill Missing Values did not apply")
assert_fill_helpers(fill_label_apply$code, c("fill_datetime", "fill_values"))
assert_identical(grepl("\n  exact_mean_new <-", fill_label_apply$code, fixed = TRUE), FALSE,
  "an unrelated median/literal plan emitted exact-mean helpers")
assign("fill_frame", source_environment$fill_frame, envir = .GlobalEnv)
eval(parse(text = fill_label_apply$code), envir = .GlobalEnv)
fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(fill_generated$amount, c(1L, 2L, 3L), "generated R Fill Missing Values changed the numeric result")
assert_identical(
  fill_generated$label,
  ordered(c("high", "unknown", "low"), levels = c("low", "high", "unknown")),
  "generated R Fill Missing Values changed the factor result"
)
assert_identical(row.names(fill_generated), row.names(fill_source_before), "generated R Fill Missing Values changed row names")
assert_identical(
  get("fill_frame", envir = .GlobalEnv, inherits = FALSE),
  fill_source_before,
  "generated R Fill Missing Values mutated its source"
)
rm("fill_frame", "open_wrangler_result", envir = .GlobalEnv)

fill_noop_preview <- dispatch(
  "previewStep",
  list(
    sessionId = fill_session_id,
    revision = 4L,
    step = fill_step("fill-label-noop", "r:c:1", "label", list(kind = "string", value = "unused")),
    page = page_window()
  )
)
assert_identical(fill_noop_preview$kind, "stepPreview", "R factor Fill Missing Values could not preview a no-op")
assert_identical(fill_noop_preview$diff$changedCells, 0L, "R factor no-op reported changed cells")
assert_identical(
  unlist(fill_noop_preview$page$schema[[2L]]$semantics$levels, use.names = FALSE),
  c("low", "high", "unknown"),
  "R factor no-op appended an unused level"
)
assign("fill_frame", source_environment$fill_frame, envir = .GlobalEnv)
eval(parse(text = fill_noop_preview$code), envir = .GlobalEnv)
fill_noop_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  levels(fill_noop_generated$label),
  c("low", "high", "unknown"),
  "generated R factor no-op appended an unused level"
)
rm("fill_frame", "open_wrangler_result", envir = .GlobalEnv)
fill_noop_discard <- dispatch(
  "discardDraft",
  list(sessionId = fill_session_id, revision = 5L, page = page_window())
)
assert_identical(fill_noop_discard$action, "discard", "R factor no-op draft did not discard")

fill_inspection <- inspect_step(fill_session_id, 6L, "fill-label", page_window())
assert_identical(fill_inspection$kind, "stepInspection", "applied R Fill Missing Values was not inspectable")
assert_identical(fill_inspection$diff$changedCells, 1L, "R Fill Missing Values inspection lost its diff")
fill_undo <- dispatch(
  "undoStep",
  list(sessionId = fill_session_id, revision = 6L, page = page_window())
)
assert_identical(fill_undo$action, "undo", "R Fill Missing Values did not undo")
assert_identical(fill_undo$page$schema[[2L]]$nullable, TRUE, "undo did not restore R factor nullability")
assert_identical(source_environment$fill_frame, fill_source_before, "the R Fill Missing Values lifecycle mutated its source")
fill_closed <- dispatch("closeSession", list(sessionId = fill_session_id))
assert_identical(fill_closed$kind, "closed", "the R Fill Missing Values session did not close")

source_environment$mean_fill_frame <- data.frame(
  value = c(1e308, NA_real_, NaN, 1e308),
  row.names = c("mean-a", "mean-b", "mean-c", "mean-d")
)
mean_fill_before <- unserialize(serialize(source_environment$mean_fill_frame, NULL, version = 3L))
mean_fill_open <- dispatch(
  "openSession",
  list(sessionId = mean_fill_session_id, variableName = "mean_fill_frame", page = page_window())
)
assert_identical(mean_fill_open$kind, "page", "the R mean-fill session did not open")
mean_fill_preview <- dispatch(
  "previewStep",
  list(
    sessionId = mean_fill_session_id,
    revision = 0L,
    step = fill_step("fill-mean", "r:c:0", "value", list(kind = "mean")),
    page = page_window()
  )
)
assert_identical(mean_fill_preview$kind, "stepPreview", "R mean fill did not preview")
assert_identical(mean_fill_preview$diff$changedCells, 2L, "R mean fill returned an inexact diff")
assert_identical(mean_fill_preview$page$schema[[1L]]$nullable, FALSE, "R mean fill stayed nullable")
mean_fill_apply <- dispatch(
  "applyDraft",
  list(sessionId = mean_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(mean_fill_apply$action, "apply", "R mean fill did not apply")
for (name in names(openwrangler_r_frame_contract$exact_mean_helpers)) {
  helper <- openwrangler_r_frame_contract$exact_mean_helpers[[name]]
  body_lines <- deparse(helper, width.cutoff = 500L)
  body_lines[[1L]] <- paste0(name, " <- ", body_lines[[1L]])
  emitted <- paste(paste0("    ", body_lines), collapse = "\n")
  assert_identical(grepl(emitted, mean_fill_apply$code, fixed = TRUE), TRUE, paste("Mean Fill did not emit the live", name))
}
assign("mean_fill_frame", source_environment$mean_fill_frame, envir = .GlobalEnv)
eval(parse(text = mean_fill_apply$code), envir = .GlobalEnv)
mean_fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
if (!all(is.finite(mean_fill_generated$value))) {
  stop("generated R mean fill overflowed a finite mean", call. = FALSE)
}
if (!all(mean_fill_generated$value == 1e308)) {
  stop("generated R mean fill changed the result", call. = FALSE)
}
assert_identical(class(mean_fill_generated), "data.frame", "generated R mean fill changed the frame class")
assert_identical(row.names(mean_fill_generated), row.names(mean_fill_before), "generated R mean fill changed row names")
assert_identical(
  get("mean_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  mean_fill_before,
  "generated R mean fill mutated its source"
)
assert_identical(source_environment$mean_fill_frame, mean_fill_before, "the R mean-fill lifecycle mutated its source")
rm("mean_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
mean_fill_closed <- dispatch("closeSession", list(sessionId = mean_fill_session_id))
assert_identical(mean_fill_closed$kind, "closed", "the R mean-fill session did not close")

# Built-in means must not dispatch caller S3 methods, including in complete copied programs.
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
  poison <- function(...) stop("caller mean method dispatched", call. = FALSE)
  registerS3method("mean", "numeric", poison, envir = baseenv())
  registerS3method("mean", "integer", poison, envir = baseenv())
  stopifnot(inherits(try(base::mean(c(1, 3, 5)), silent = TRUE), "try-error"))
  sources <- new.env(parent = baseenv())
  sources$method_fill <- data.frame(
    group = c(rep("present", 4L), "missing", "missing"), value = c(1, 3, 5, NA, NA, NA),
    row.names = paste0("mean-", 1:6)
  )
  before <- serialize(sources$method_fill, NULL, version = 3L)
  local_agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, sources)
  on.exit(local_agent$dispose(), add = TRUE)
  session <- "71717171-7171-4171-8171-717171717171"
  for (grouped in c(FALSE, TRUE)) {
    opened <- dispatch_with(local_agent, "openSession", list(
      sessionId = session, variableName = "method_fill", page = page_window()
    ))
    replacement <- if (grouped) list(
      kind = "groupedStatistic", statistic = "mean", keys = list(list(id = "r:c:0", name = "group"))
    ) else list(kind = "mean")
    preview <- dispatch_with(local_agent, "previewStep", list(
      sessionId = session, revision = 0L,
      step = fill_step("method-mean", "r:c:1", "value", replacement), page = page_window()
    ))
    assert_identical(preview$kind, "stepPreview", "a caller mean method intercepted built-in Fill")
    assert_identical(preview$page$page$rows[[4L]]$values[[2L]]$raw, "3", "built-in Fill used a caller mean result")
    applied <- dispatch_with(local_agent, "applyDraft", list(
      sessionId = session, revision = preview$revision, page = page_window()
    ))
    assert_identical(applied$page, preview$page, "mean Fill changed its preview on Apply")
    copied <- new.env(parent = baseenv())
    copied$method_fill <- unserialize(before)
    eval(parse(text = applied$code), envir = copied)
    expected <- unserialize(before)
    expected$value <- if (grouped) c(1, 3, 5, 3, NA, NA) else c(1, 3, 5, 3, 3, 3)
    assert_identical(copied$open_wrangler_result, expected, "generated mean Fill changed values, types or row names")
    assert_identical(serialize(copied$method_fill, NULL, version = 3L), before, "generated mean Fill mutated its source")
    assert_identical(serialize(sources$method_fill, NULL, version = 3L), before, "live mean Fill mutated its source")
    undone <- dispatch_with(local_agent, "undoStep", list(
      sessionId = session, revision = applied$revision, page = page_window()
    ))
    assert_identical(undone$page, opened$page, "mean Fill did not restore its input page")
    invisible(dispatch_with(local_agent, "closeSession", list(sessionId = session)))
  }
})

source_environment$fallback_fill_frame <- data.frame(
  target_partial = ordered(c(NA, "high", NA, NA), levels = c("low", "high")),
  target_complete = ordered(c(NA, "high", NA, NA), levels = c("low", "high")),
  first = factor(c("medium", "ignored", "low", NA), levels = c("medium", "ignored", "low")),
  second = c("late", "ignored", "unused", "last"),
  row.names = paste0("fallback-", 1:4)
)
fallback_fill_before <- unserialize(serialize(source_environment$fallback_fill_frame, NULL, version = 3L))
fallback_fill_open <- dispatch(
  "openSession",
  list(sessionId = fallback_fill_session_id, variableName = "fallback_fill_frame", page = page_window())
)
assert_identical(fallback_fill_open$kind, "page", "the R fallback-fill session did not open")

fallback_fill_empty <- dispatch(
  "previewStep",
  list(
    sessionId = fallback_fill_session_id,
    revision = 0L,
    step = fill_step(
      "fallback-empty",
      "r:c:0",
      "target_partial",
      list(kind = "fallbackColumns", columns = I(list()))
    ),
    page = page_window()
  )
)
assert_identical(fallback_fill_empty$kind, "error", "R fallback fill accepted an empty fallback list")
assert_identical(fallback_fill_empty$code, "invalid_request", "the empty R fallback diagnostic changed")

fallback_fill_partial <- dispatch(
  "previewStep",
  list(
    sessionId = fallback_fill_session_id,
    revision = 0L,
    step = fill_step(
      "fallback-partial",
      "r:c:0",
      "target_partial",
      list(
        kind = "fallbackColumns",
        columns = I(list(list(id = "r:c:2", name = "first")))
      )
    ),
    page = page_window()
  )
)
assert_identical(fallback_fill_partial$kind, "stepPreview", "R fallback fill did not preview")
assert_identical(
  fallback_fill_partial$remainingMissingCells,
  1L,
  "R fallback fill returned the wrong remaining missing-value count"
)
assert_identical(
  fallback_fill_partial$page$schema[[1L]]$nullable,
  TRUE,
  "an unresolved R fallback fill was published as non-nullable"
)
assert_identical(fallback_fill_partial$diff$changedCells, 2L, "R fallback priority returned an inexact diff")
fallback_fill_partial_discard <- dispatch(
  "discardDraft",
  list(sessionId = fallback_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(fallback_fill_partial_discard$action, "discard", "the partial R fallback draft did not discard")

fallback_fill_complete_step <- fill_step(
  "fallback-complete",
  "r:c:1",
  "target_complete",
  list(
    kind = "fallbackColumns",
    columns = I(list(
      list(id = "r:c:2", name = "first"),
      list(id = "r:c:3", name = "second")
    ))
  )
)
fallback_fill_complete_preview <- dispatch(
  "previewStep",
  list(
    sessionId = fallback_fill_session_id,
    revision = 2L,
    step = fallback_fill_complete_step,
    page = page_window()
  )
)
assert_identical(fallback_fill_complete_preview$kind, "stepPreview", "complete R fallback fill did not preview")
assert_identical(
  fallback_fill_complete_preview$remainingMissingCells,
  0L,
  "complete R fallback fill retained a missing target value"
)
assert_identical(
  fallback_fill_complete_preview$page$schema[[2L]]$nullable,
  FALSE,
  "a complete R fallback fill stayed nullable"
)
assert_identical(
  unlist(fallback_fill_complete_preview$page$schema[[2L]]$semantics$levels, use.names = FALSE),
  c("low", "high", "medium", "last"),
  "R fallback fill changed factor-level order"
)
assert_identical(fallback_fill_complete_preview$diff$changedCells, 3L, "complete R fallback fill returned an inexact diff")
fallback_fill_complete_apply <- dispatch(
  "applyDraft",
  list(sessionId = fallback_fill_session_id, revision = 3L, page = page_window())
)
assert_identical(fallback_fill_complete_apply$action, "apply", "complete R fallback fill did not apply")
assert_fill_helpers(fallback_fill_complete_apply$code, "fill_from_columns")
assign("fallback_fill_frame", source_environment$fallback_fill_frame, envir = .GlobalEnv)
eval(parse(text = fallback_fill_complete_apply$code), envir = .GlobalEnv)
fallback_fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  fallback_fill_generated$target_complete,
  ordered(c("medium", "high", "low", "last"), levels = c("low", "high", "medium", "last")),
  "generated R fallback fill changed factor values, priority, or levels"
)
assert_identical(
  get("fallback_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  fallback_fill_before,
  "generated R fallback fill mutated its source"
)
rm("open_wrangler_result", envir = .GlobalEnv)
# Under #1744, character and factor belong to the same text family, while a wrong
# family (integer) must stop with a clear type error.
stale_fallback_source <- fallback_fill_before
stale_fallback_source$first <- seq_len(nrow(stale_fallback_source))
assign("fallback_fill_frame", stale_fallback_source, envir = .GlobalEnv)
stale_fallback_error <- tryCatch(
  {
    eval(parse(text = fallback_fill_complete_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = identity
)
if (is.null(stale_fallback_error) || !grepl("was generated for text columns", conditionMessage(stale_fallback_error), fixed = TRUE)) {
  stop("generated R fallback fill accepted an incompatible fallback family", call. = FALSE)
}
if (exists("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)) {
  rm("open_wrangler_result", envir = .GlobalEnv)
}
rm("fallback_fill_frame", envir = .GlobalEnv)
fallback_fill_inspection <- inspect_step(
  fallback_fill_session_id,
  4L,
  "fallback-complete",
  page_window()
)
assert_identical(fallback_fill_inspection$kind, "stepInspection", "applied R fallback fill was not inspectable")
assert_identical(fallback_fill_inspection$diff$changedCells, 3L, "R fallback inspection lost its diff")
fallback_fill_undo <- dispatch(
  "undoStep",
  list(sessionId = fallback_fill_session_id, revision = 4L, page = page_window())
)
assert_identical(fallback_fill_undo$action, "undo", "R fallback fill did not undo")
assert_identical(
  fallback_fill_undo$page$schema[[2L]]$nullable,
  TRUE,
  "undo did not restore R fallback target nullability"
)
assert_identical(
  source_environment$fallback_fill_frame,
  fallback_fill_before,
  "the R fallback-fill lifecycle mutated its source"
)
fallback_fill_closed <- dispatch("closeSession", list(sessionId = fallback_fill_session_id))
assert_identical(fallback_fill_closed$kind, "closed", "the R fallback-fill session did not close")

source_environment$directional_fill_frame <- data.frame(
  sequence = c(4L, 1L, 3L, 2L, 6L, 5L),
  target = c(NA_character_, "start", NA_character_, NA_character_, NA_character_, "end"),
  row.names = paste0("directional-", 1:6),
  check.names = FALSE
)
directional_fill_before <- unserialize(serialize(source_environment$directional_fill_frame, NULL, version = 3L))
directional_fill_open <- dispatch(
  "openSession",
  list(sessionId = directional_fill_session_id, variableName = "directional_fill_frame", page = page_window())
)
assert_identical(directional_fill_open$kind, "page", "the R directional-fill session did not open")

directional_target_order <- dispatch(
  "previewStep",
  list(
    sessionId = directional_fill_session_id,
    revision = 0L,
    step = fill_step(
      "directional-target-order",
      "r:c:1",
      "target",
      list(
        kind = "directional",
        direction = "forward",
        orderBy = I(list(list(
          column = list(id = "r:c:1", name = "target"),
          direction = "asc",
          nulls = "last"
        )))
      )
    ),
    page = page_window()
  )
)
assert_identical(directional_target_order$kind, "error", "R directional fill accepted its target as ordering input")
assert_identical(directional_target_order$code, "invalid_request", "the directional target-order diagnostic changed")

directional_malformed_orders <- list(
  list(
    label = "object-shaped ordering",
    orderBy = list(notAnArray = list(
      column = list(id = "r:c:0", name = "sequence"),
      direction = "asc",
      nulls = "last"
    ))
  ),
  list(
    label = "array-valued direction",
    orderBy = I(list(list(
      column = list(id = "r:c:0", name = "sequence"),
      direction = I(c("asc", "desc")),
      nulls = "last"
    )))
  ),
  list(
    label = "array-valued null placement",
    orderBy = I(list(list(
      column = list(id = "r:c:0", name = "sequence"),
      direction = "asc",
      nulls = I(c("last", "first"))
    )))
  )
)
for (malformed_index in seq_along(directional_malformed_orders)) {
  malformed <- directional_malformed_orders[[malformed_index]]
  malformed_result <- dispatch(
    "previewStep",
    list(
      sessionId = directional_fill_session_id,
      revision = 0L,
      step = fill_step(
        sprintf("directional-malformed-%d", malformed_index),
        "r:c:1",
        "target",
        list(
          kind = "directional",
          direction = "forward",
          orderBy = malformed$orderBy
        )
      ),
      page = page_window()
    )
  )
  assert_identical(
    malformed_result$kind,
    "error",
    sprintf("R directional fill accepted %s", malformed$label)
  )
  assert_identical(
    malformed_result$code,
    "invalid_request",
    sprintf("the %s diagnostic changed", malformed$label)
  )
}

directional_limited_preview <- dispatch(
  "previewStep",
  list(
    sessionId = directional_fill_session_id,
    revision = 0L,
    step = fill_step(
      "directional-limited",
      "r:c:1",
      "target",
      list(
        kind = "directional",
        direction = "forward",
        orderBy = I(list(list(
          column = list(id = "r:c:0", name = "sequence"),
          direction = "asc",
          nulls = "last"
        ))),
        maxGap = 2L
      )
    ),
    page = page_window()
  )
)
assert_identical(directional_limited_preview$kind, "stepPreview", "R bounded directional fill did not preview")
assert_identical(
  directional_limited_preview$diff$changedCells,
  1L,
  "R maxGap partially filled a run exceeding the whole-run threshold"
)
assert_identical(
  directional_limited_preview$page$schema[[2L]]$nullable,
  TRUE,
  "R directional fill published optimistic nullability"
)
directional_limited_discard <- dispatch(
  "discardDraft",
  list(sessionId = directional_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(directional_limited_discard$action, "discard", "the bounded directional draft did not discard")

directional_complete_preview <- dispatch(
  "previewStep",
  list(
    sessionId = directional_fill_session_id,
    revision = 2L,
    step = fill_step(
      "directional-complete",
      "r:c:1",
      "target",
      list(
        kind = "directional",
        direction = "forward",
        orderBy = I(list(list(
          column = list(id = "r:c:0", name = "sequence"),
          direction = "asc",
          nulls = "last"
        )))
      )
    ),
    page = page_window()
  )
)
assert_identical(directional_complete_preview$kind, "stepPreview", "R directional fill did not preview")
assert_identical(directional_complete_preview$diff$changedCells, 4L, "R directional fill returned an inexact diff")
assert_identical(
  directional_complete_preview$page$schema[[2L]]$nullable,
  TRUE,
  "R directional fill did not retain conservative nullability"
)
directional_complete_apply <- dispatch(
  "applyDraft",
  list(sessionId = directional_fill_session_id, revision = 3L, page = page_window())
)
assert_identical(directional_complete_apply$action, "apply", "R directional fill did not apply")
assert_fill_helpers(directional_complete_apply$code, "fill_directional")
assign("directional_fill_frame", source_environment$directional_fill_frame, envir = .GlobalEnv)
eval(parse(text = directional_complete_apply$code), envir = .GlobalEnv)
directional_fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  directional_fill_generated$target,
  c("start", "start", "start", "start", "end", "end"),
  "generated R directional fill changed explicit ordering or source row order"
)
assert_identical(
  row.names(directional_fill_generated),
  row.names(directional_fill_before),
  "generated R directional fill changed row names"
)
assert_identical(
  get("directional_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  directional_fill_before,
  "generated R directional fill mutated its source"
)
assert_identical(
  source_environment$directional_fill_frame,
  directional_fill_before,
  "the R directional-fill lifecycle mutated its source"
)
rm("directional_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
directional_fill_closed <- dispatch("closeSession", list(sessionId = directional_fill_session_id))
assert_identical(directional_fill_closed$kind, "closed", "the R directional-fill session did not close")

directional_typed_values <- list(
  factor = ordered(c(NA, "start", NA, NA, NA, "end"), levels = c("end", "start", "unused")),
  integer64 = bit64::as.integer64(c(NA, "9007199254740993", NA, NA, NA, "9223372036854775807")),
  datetime = as.POSIXct(c(NA, "2026-01-01", NA, NA, NA, "2026-07-01"), tz = "Europe/Berlin"),
  duration = as.difftime(c(NA, 1, NA, NA, NA, 2), units = "hours"),
  empty = double(),
  all_missing = c(NA_real_, NaN, NA_real_)
)
# Version 2 writes compact ALTREP sequences as ordinary vectors, which is how a copied live snapshot stores them.
directional_frame_bytes <- function(value) {
  result <- unserialize(serialize(value, NULL, version = 3L))
  if (inherits(result, "data.table")) attr(result, ".internal.selfref") <- NULL
  serialize(result, NULL, version = 2L)
}
directional_source_environment <- new.env(parent = baseenv())
directional_agent <- openwrangler_r_kernel_agent$new_agent(instrumented_frame_contract, directional_source_environment)
for (directional_type in names(directional_typed_values)) {
  target <- directional_typed_values[[directional_type]]
  sequence <- if (length(target) == 6L) c(4L, 1L, 3L, 2L, 6L, 5L) else seq_along(target)
  directional_source_environment$directional_typed_frame <- data.frame(sequence = sequence, target = target)
  if (identical(directional_type, "integer64")) {
    directional_source_environment$directional_typed_frame <- data.table::as.data.table(directional_source_environment$directional_typed_frame)
    data.table::setkey(directional_source_environment$directional_typed_frame, sequence)
  } else if (identical(directional_type, "datetime")) {
    directional_source_environment$directional_typed_frame <- tibble::as_tibble(directional_source_environment$directional_typed_frame)
  }
  if (length(target) > 0L) {
    data.table::setattr(.subset2(directional_source_environment$directional_typed_frame, "target"), "names", paste0("element-", seq_along(target)))
  }
  directional_typed_before <- unserialize(serialize(directional_source_environment$directional_typed_frame, NULL, version = 3L))
  typed_open <- dispatch_with(
    directional_agent,
    "openSession",
    list(sessionId = directional_fill_session_id, variableName = "directional_typed_frame", page = page_window())
  )
  assert_identical(typed_open$kind, "page", paste("typed directional fill did not open", directional_type))
  typed_plan <- list(
    fill_step("typed-forward", "r:c:1", "target", list(
      kind = "directional", direction = "forward", maxGap = 2L,
      orderBy = I(list(list(column = list(id = "r:c:0", name = "sequence"), direction = "asc", nulls = "last")))
    )),
    list(id = "typed-custom", kind = "customCode", params = list(
      code = "fill_directional <- function(...) stop('custom helper name escaped'); result <- df"
    )),
    fill_step("typed-backward", "r:c:1", "target", list(
      kind = "directional", direction = "backward",
      orderBy = I(list(list(column = list(id = "r:c:0", name = "sequence"), direction = "asc", nulls = "last")))
    ))
  )
  typed_revision <- 0L
  for (typed_step in typed_plan) {
    typed_preview <- dispatch_with(
      directional_agent,
      "previewStep",
      list(sessionId = directional_fill_session_id, revision = typed_revision, step = typed_step, page = page_window())
    )
    assert_identical(typed_preview$kind, "stepPreview", paste("typed directional plan did not preview", directional_type, typed_step$id, typed_preview$message))
    typed_apply <- dispatch_with(
      directional_agent,
      "applyDraft",
      list(sessionId = directional_fill_session_id, revision = typed_preview$revision, page = page_window())
    )
    assert_identical(typed_apply$action, "apply", paste("typed directional plan did not apply", directional_type, typed_step$id))
    typed_revision <- typed_apply$revision
  }
  typed_inspection <- dispatch_with(
    directional_agent,
    "inspectStepInfo",
    list(sessionId = directional_fill_session_id, revision = typed_revision, stepId = "typed-backward")
  )
  assert_identical(typed_inspection$kind, "stepInspectionInfo", "typed directional plan did not inspect")
  typed_live <- get("snapshot", envir = latest_full_capture, inherits = FALSE)
  for (typed_code in list(typed_preview$code, typed_apply$code, typed_inspection$code)) {
    assert_fill_helpers(typed_code, "fill_directional")
    typed_environment <- new.env(parent = baseenv())
    typed_environment$directional_typed_frame <- unserialize(serialize(directional_typed_before, NULL, version = 3L))
    typed_environment$rle <- function(...) stop("directional helper used the caller's rle")
    typed_environment$fill_directional_values <- function(...) stop("directional helper used the caller's function")
    eval(parse(text = typed_code), envir = typed_environment)
    assert_identical(
      directional_frame_bytes(typed_environment$open_wrangler_result),
      directional_frame_bytes(typed_live),
      paste("typed directional generated/live metadata disagreed", directional_type)
    )
    assert_identical(
      directional_frame_bytes(typed_environment$directional_typed_frame),
      directional_frame_bytes(directional_typed_before),
      "typed directional generated code mutated its source"
    )
  }
  assert_identical(
    directional_frame_bytes(directional_source_environment$directional_typed_frame),
    directional_frame_bytes(directional_typed_before),
    "typed directional live plan mutated its source"
  )
  typed_closed <- dispatch_with(directional_agent, "closeSession", list(sessionId = directional_fill_session_id))
  assert_identical(typed_closed$kind, "closed", "typed directional session did not close")
}
directional_agent$dispose()

source_environment$linear_fill_frame <- data.frame(
  coordinate = c(12, 0, 5, 20, 8, 30, 3),
  target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_),
  row.names = paste0("linear-", 1:7),
  check.names = FALSE
)
linear_fill_before <- unserialize(serialize(source_environment$linear_fill_frame, NULL, version = 3L))
linear_fill_open <- dispatch(
  "openSession",
  list(sessionId = linear_fill_session_id, variableName = "linear_fill_frame", page = page_window())
)
assert_identical(linear_fill_open$kind, "page", "the R linear-interpolation session did not open")

linear_target_coordinate <- dispatch(
  "previewStep",
  list(
    sessionId = linear_fill_session_id,
    revision = 0L,
    step = fill_step(
      "linear-target-coordinate",
      "r:c:1",
      "target",
      list(kind = "linearInterpolation", coordinate = list(id = "r:c:1", name = "target"))
    ),
    page = page_window()
  )
)
assert_identical(linear_target_coordinate$kind, "error", "R linear interpolation accepted its target as coordinate")
assert_identical(linear_target_coordinate$code, "invalid_request", "the linear target-coordinate diagnostic changed")

linear_limited_preview <- dispatch(
  "previewStep",
  list(
    sessionId = linear_fill_session_id,
    revision = 0L,
    step = fill_step(
      "linear-limited",
      "r:c:1",
      "target",
      list(
        kind = "linearInterpolation",
        coordinate = list(id = "r:c:0", name = "coordinate"),
        maxGap = 1L
      )
    ),
    page = page_window()
  )
)
assert_identical(linear_limited_preview$kind, "stepPreview", "bounded R linear interpolation did not preview")
assert_identical(linear_limited_preview$diff$changedCells, 0L, "R maxGap partially interpolated an oversized run")
assert_identical(
  linear_limited_preview$page$schema[[2L]]$nullable,
  TRUE,
  "R linear interpolation published optimistic nullability"
)
linear_limited_discard <- dispatch(
  "discardDraft",
  list(sessionId = linear_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(linear_limited_discard$action, "discard", "the bounded linear interpolation draft did not discard")

linear_complete_preview <- dispatch(
  "previewStep",
  list(
    sessionId = linear_fill_session_id,
    revision = 2L,
    step = fill_step(
      "linear-complete",
      "r:c:1",
      "target",
      list(kind = "linearInterpolation", coordinate = list(id = "r:c:0", name = "coordinate"))
    ),
    page = page_window()
  )
)
assert_identical(linear_complete_preview$kind, "stepPreview", "R linear interpolation did not preview")
assert_identical(linear_complete_preview$diff$changedCells, 2L, "R linear interpolation returned an inexact diff")
linear_complete_apply <- dispatch(
  "applyDraft",
  list(sessionId = linear_fill_session_id, revision = 3L, page = page_window())
)
assert_identical(linear_complete_apply$action, "apply", "R linear interpolation did not apply")
assert_fill_helpers(linear_complete_apply$code, c("fill_subnormal_units", "fill_linear"))
linear_generated_flavors <- list(
  data.frame(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_), check.names = FALSE),
  tibble::tibble(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_)),
  data.table::data.table(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_)),
  collapse::qDF(data.frame(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_))),
  collapse::qTBL(data.frame(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_))),
  collapse::qDT(data.frame(coordinate = c(12, 0, 5, 20, 8, 30, 3), target = c(NA_real_, 0, NaN, Inf, 80, NA_real_, NA_real_)))
)
for (linear_source in linear_generated_flavors) {
  if (inherits(linear_source, "data.table")) data.table::setkey(linear_source, coordinate)
  linear_source_before <- if (inherits(linear_source, "data.table")) {
    data.table::copy(linear_source)
  } else {
    unserialize(serialize(linear_source, NULL, version = 3L))
  }
  assign("linear_fill_frame", linear_source, envir = .GlobalEnv)
  eval(parse(text = linear_complete_apply$code), envir = .GlobalEnv)
  linear_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_identical(class(linear_generated), class(linear_source), "generated interpolation changed R dataframe flavor")
  expected_linear_target <- unname(c(
    `0` = 0,
    `3` = 30,
    `5` = 50,
    `8` = 80,
    `12` = NA_real_,
    `20` = Inf,
    `30` = NA_real_
  )[as.character(linear_source$coordinate)])
  assert_identical(
    linear_generated$target,
    expected_linear_target,
    "generated R linear interpolation changed coordinate-distance behavior"
  )
  assert_identical(typeof(linear_generated$target), "double", "generated interpolation changed target storage")
  if (inherits(linear_source, "data.table")) {
    assert_identical(data.table::key(linear_generated), "coordinate", "generated interpolation dropped a data.table key")
  }
  assert_identical(
    get("linear_fill_frame", envir = .GlobalEnv, inherits = FALSE),
    linear_source_before,
    "generated R linear interpolation mutated its source"
  )
  rm("linear_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
}
linear_huge_source <- data.frame(
  coordinate = c(-.Machine$double.xmax, 0, .Machine$double.xmax),
  target = c(.Machine$double.xmax, NA_real_, -.Machine$double.xmax)
)
linear_huge_before <- unserialize(serialize(linear_huge_source, NULL, version = 3L))
assign("linear_fill_frame", linear_huge_source, envir = .GlobalEnv)
eval(parse(text = linear_complete_apply$code), envir = .GlobalEnv)
linear_huge_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  linear_huge_generated$target,
  c(.Machine$double.xmax, 0, -.Machine$double.xmax),
  "generated R interpolation overflowed finite opposite-sign endpoints"
)
assert_identical(typeof(linear_huge_generated$target), "double", "generated interpolation changed target storage")
assert_identical(
  get("linear_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  linear_huge_before,
  "generated extreme interpolation mutated its source"
)
rm("linear_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(
  source_environment$linear_fill_frame,
  linear_fill_before,
  "the R linear-interpolation lifecycle mutated its source"
)
linear_scalar_preview <- dispatch(
  "previewStep",
  list(
    sessionId = linear_fill_session_id,
    revision = 4L,
    step = fill_step("fill-unanchored", "r:c:1", "target", list(kind = "float", value = "9")),
    page = page_window()
  )
)
assert_identical(linear_scalar_preview$kind, "stepPreview", "R scalar fill after interpolation did not preview")
assert_identical(linear_scalar_preview$diff$changedCells, 2L, "mixed R fill reported the wrong remaining changes")
linear_scalar_apply <- dispatch(
  "applyDraft",
  list(sessionId = linear_fill_session_id, revision = 5L, page = page_window())
)
assert_identical(linear_scalar_apply$action, "apply", "mixed R fill did not apply")
assert_fill_helpers(linear_scalar_apply$code, c("fill_subnormal_units", "fill_linear"))
linear_scalar_environment <- new.env(parent = baseenv())
linear_scalar_environment$linear_fill_frame <- linear_fill_before
eval(parse(text = linear_scalar_apply$code), envir = linear_scalar_environment)
assert_identical(
  linear_scalar_environment$open_wrangler_result,
  get("snapshot", envir = latest_full_capture, inherits = FALSE),
  "generated mixed R fill diverged from live execution"
)
assert_identical(
  linear_scalar_environment$open_wrangler_result$target,
  c(9, 0, 50, Inf, 80, 9, 30),
  "generated mixed R fill omitted an earlier family or filled in the wrong order"
)
assert_identical(
  linear_scalar_environment$linear_fill_frame, linear_fill_before, "generated mixed R fill mutated its source"
)
assert_identical(source_environment$linear_fill_frame, linear_fill_before, "live mixed R fill mutated its source")
linear_fill_closed <- dispatch("closeSession", list(sessionId = linear_fill_session_id))
assert_identical(linear_fill_closed$kind, "closed", "the R linear-interpolation session did not close")

local({
  tiny <- 2^-1074
  largest <- .Machine$double.xmin - tiny
  cases <- list(
    positive_tie = list(values = c(tiny, 2 * tiny), coordinate = c(0, 0.5, 1), expected = 2 * tiny),
    negative_zero = list(values = c(-2 * tiny, tiny), coordinate = c(0, 0.5, 1), expected = -0.0),
    nonmidpoint = list(values = c(-8 * tiny, -3 * tiny), coordinate = c(0, 0.1, 1), expected = -7 * tiny),
    quarter = list(values = c(-2 * tiny, 2 * tiny), coordinate = c(0, 1, 4), expected = -tiny),
    three_quarters = list(values = c(-2 * tiny, 2 * tiny), coordinate = c(0, 3, 4), expected = tiny),
    anchor_parity = list(values = c(-7 * tiny, 3 * tiny), coordinate = c(0, 1, 4), expected = -4 * tiny),
    stored_weight = list(values = c(0, 5 * tiny), coordinate = c(0, 1, 10), expected = tiny),
    subnormal_zero = list(values = c(-tiny, 0), coordinate = c(0, 3, 4), expected = -abs(0)),
    positive_residual = list(values = c(-largest, largest), coordinate = c(0, 3, 4), expected = 0x0.8000000000000p-1022),
    negative_residual = list(values = c(-largest, largest - 4 * tiny), coordinate = c(0, 3, 4), expected = 0x0.7fffffffffffcp-1022)
  )
  constructors <- list(
    data.frame = identity,
    tibble = tibble::as_tibble,
    data.table = function(frame) {
      result <- data.table::as.data.table(frame)
      data.table::setkeyv(result, "coordinate")
      result
    }
  )
  midpoint_source <- new.env(parent = baseenv())
  midpoint_agent <- openwrangler_r_kernel_agent$new_agent(instrumented_frame_contract, midpoint_source)
  on.exit(midpoint_agent$dispose(), add = TRUE)
  for (flavor in names(constructors)) for (case_name in names(cases)) {
    case <- cases[[case_name]]
    label <- paste(flavor, case_name, "interpolation")
    before <- constructors[[flavor]](data.frame(
      coordinate = case$coordinate, target = c(case$values[[1L]], NA_real_, case$values[[2L]]),
      row.names = c("left", "gap", "right")
    ))
    midpoint_source$midpoint_frame <- before
    source_bytes <- serialize(before, NULL, version = 3L)
    opened <- dispatch_with(midpoint_agent, "openSession", list(
      sessionId = linear_fill_session_id, variableName = "midpoint_frame", page = page_window()
    ))
    assert_identical(opened$kind, "page", paste(label, "did not open"))
    preview <- dispatch_with(midpoint_agent, "previewStep", list(
      sessionId = linear_fill_session_id, revision = 0L,
      step = fill_step("midpoint", "r:c:1", "target", list(
        kind = "linearInterpolation", coordinate = list(id = "r:c:0", name = "coordinate")
      )), page = page_window()
    ))
    assert_identical(preview$kind, "stepPreview", paste(label, "did not preview"))
    live <- get("snapshot", envir = latest_full_capture, inherits = FALSE)
    expected <- c(case$values[[1L]], case$expected, case$values[[2L]])
    assert_identical(sprintf("%a", live$target), sprintf("%a", expected), paste(label, "lost live precision"))
    assert_identical(class(live), class(before), paste(label, "changed the live frame class"))
    assert_identical(names(live), names(before), paste(label, "changed column names"))
    assert_identical(row.names(live), row.names(before), paste(label, "changed row names"))
    assert_identical(live$coordinate, before$coordinate, paste(label, "changed coordinates"))
    if (inherits(before, "data.table")) {
      assert_identical(data.table::key(live), data.table::key(before), paste(label, "changed the source key"))
    }
    assert_identical(
      vapply(preview$page$page$rows, `[[`, character(1L), "id"),
      vapply(opened$page$page$rows, `[[`, character(1L), "id"), paste(label, "changed row identities")
    )
    applied <- dispatch_with(midpoint_agent, "applyDraft", list(
      sessionId = linear_fill_session_id, revision = 1L, page = page_window()
    ))
    assert_identical(applied$action, "apply", paste(label, "did not apply"))
    assert_identical(applied$page$page, preview$page$page, paste(label, "changed the preview on Apply"))
    standalone <- new.env(parent = baseenv())
    standalone$midpoint_frame <- unserialize(source_bytes)
    eval(parse(text = applied$code), envir = standalone)
    generated <- standalone$open_wrangler_result
    assert_identical(generated, live, paste(label, "changed generated values or metadata"))
    assert_identical(sprintf("%a", generated$target), sprintf("%a", expected), paste(label, "lost generated precision"))
    assert_identical(serialize(standalone$midpoint_frame, NULL, version = 3L), source_bytes, paste(label, "mutated generated source"))
    if (identical(flavor, "data.frame") && identical(case_name, "positive_tie")) {
      cold_bundle <- tempfile("midpoint-", fileext = ".rds")
      cold_script <- tempfile("midpoint-", fileext = ".R")
      on.exit(unlink(c(cold_bundle, cold_script)), add = TRUE)
      saveRDS(list(code = applied$code, source = before, expected = expected), cold_bundle)
      writeLines(c(
        "options(warn = 2)",
        "bundle <- readRDS(commandArgs(TRUE)[[1L]])",
        "mean.numeric <- function(...) 999",
        "stopifnot(identical(base::mean(c(1, 3)), 999))",
        "midpoint_frame <- bundle$source",
        "eval(parse(text = bundle$code), envir = .GlobalEnv)",
        "stopifnot(identical(sprintf('%a', open_wrangler_result$target), sprintf('%a', bundle$expected)))",
        "stopifnot(identical(midpoint_frame, bundle$source))"
      ), cold_script)
      cold_output <- system2(
        file.path(R.home("bin"), "Rscript"), c("--vanilla", shQuote(cold_script), shQuote(cold_bundle)),
        stdout = TRUE, stderr = TRUE
      )
      assert_identical(attr(cold_output, "status", exact = TRUE), NULL, paste("cold midpoint code failed", paste(cold_output, collapse = "\n")))
      unlink(c(cold_bundle, cold_script))
    }
    undone <- dispatch_with(midpoint_agent, "undoStep", list(
      sessionId = linear_fill_session_id, revision = 2L, page = page_window()
    ))
    assert_identical(undone$action, "undo", paste(label, "did not undo"))
    assert_identical(undone$page$page, opened$page$page, paste(label, "did not restore the original page"))
    assert_identical(serialize(midpoint_source$midpoint_frame, NULL, version = 3L), source_bytes, paste(label, "mutated live source"))
    invisible(dispatch_with(midpoint_agent, "closeSession", list(sessionId = linear_fill_session_id)))
  }
})

source_environment$grouped_fill_frame <- data.frame(
  group = c(NA_real_, NaN, 1, 1, 2, 2, 3, 3, 3, 4, 4),
  wide = bit64::as.integer64(c(
    "9007199254740993", "9007199254740993", "9007199254740994", "9007199254740994",
    "9007199254740995", "9007199254740995", "9007199254740996", "9007199254740996", "9007199254740996",
    "9007199254740997", "9007199254740997"
  )),
  day = as.Date(rep("2026-01-01", 11L)),
  target = c(2, NA, 4, NaN, Inf, NA, Inf, -Inf, NA, 2^-1074, NA),
  row.names = paste0("grouped-", 1:11),
  check.names = FALSE
)
grouped_fill_before <- unserialize(serialize(source_environment$grouped_fill_frame, NULL, version = 3L))
grouped_fill_open <- dispatch(
  "openSession",
  list(sessionId = grouped_fill_session_id, variableName = "grouped_fill_frame", page = page_window())
)
assert_identical(grouped_fill_open$kind, "page", "the R grouped-fill session did not open")

grouped_malformed_replacements <- list(
  list(kind = "groupedStatistic", statistic = "mean", keys = list()),
  list(
    kind = "groupedStatistic",
    statistic = "mean",
    keys = list(list(id = "r:c:0", name = "group"), list(id = "r:c:0", name = "group"))
  ),
  list(kind = "groupedStatistic", statistic = "mean", keys = list(list(id = "r:c:3", name = "target"))),
  list(kind = "groupedStatistic", statistic = "sum", keys = list(list(id = "r:c:0", name = "group")))
)
for (malformed_index in seq_along(grouped_malformed_replacements)) {
  grouped_malformed <- dispatch(
    "previewStep",
    list(
      sessionId = grouped_fill_session_id,
      revision = 0L,
      step = fill_step(
        sprintf("grouped-malformed-%d", malformed_index),
        "r:c:3",
        "target",
        grouped_malformed_replacements[[malformed_index]]
      ),
      page = page_window()
    )
  )
  assert_identical(grouped_malformed$kind, "error", "R grouped fill accepted a malformed replacement")
  assert_identical(grouped_malformed$code, "invalid_request", "the malformed grouped-fill diagnostic changed")
}

grouped_fill_preview <- dispatch(
  "previewStep",
  list(
    sessionId = grouped_fill_session_id,
    revision = 0L,
    step = fill_step(
      "grouped-mean",
      "r:c:3",
      "target",
      list(
        kind = "groupedStatistic",
        statistic = "mean",
        keys = list(
          list(id = "r:c:0", name = "group"),
          list(id = "r:c:1", name = "wide"),
          list(id = "r:c:2", name = "day")
        )
      )
    ),
    page = page_window()
  )
)
assert_identical(grouped_fill_preview$kind, "stepPreview", "R grouped fill did not preview")
assert_identical(grouped_fill_preview$diff$changedCells, 4L, "R grouped fill returned an inexact diff")
assert_identical(
  grouped_fill_preview$page$schema[[4L]]$nullable,
  TRUE,
  "R grouped fill published optimistic nullability"
)
grouped_fill_apply <- dispatch(
  "applyDraft",
  list(sessionId = grouped_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(grouped_fill_apply$action, "apply", "R grouped fill did not apply")
assert_fill_helpers(grouped_fill_apply$code, "fill_grouped")
assign("grouped_fill_frame", source_environment$grouped_fill_frame, envir = .GlobalEnv)
eval(parse(text = grouped_fill_apply$code), envir = .GlobalEnv)
grouped_fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  grouped_fill_generated$target,
  c(2, 2, 4, 4, Inf, Inf, Inf, -Inf, NA, 2^-1074, 2^-1074),
  "generated R grouped fill changed grouped values"
)
assert_identical(row.names(grouped_fill_generated), row.names(grouped_fill_before), "generated grouped fill changed row names")
assert_identical(
  get("grouped_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  grouped_fill_before,
  "generated R grouped fill mutated its source"
)
assert_identical(
  source_environment$grouped_fill_frame,
  grouped_fill_before,
  "the R grouped-fill lifecycle mutated its source"
)
rm("grouped_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
grouped_fill_closed <- dispatch("closeSession", list(sessionId = grouped_fill_session_id))
assert_identical(grouped_fill_closed$kind, "closed", "the R grouped-fill session did not close")

assert_grouped_generated_case <- function(
  case_session_id,
  variable_name,
  source,
  statistic,
  assert_result
) {
  source_environment[[variable_name]] <- source
  before <- if (inherits(source, "data.table")) {
    data.table::copy(source_environment[[variable_name]])
  } else {
    unserialize(serialize(source, NULL, version = 3L))
  }
  opened <- dispatch(
    "openSession",
    list(sessionId = case_session_id, variableName = variable_name, page = page_window())
  )
  assert_identical(opened$kind, "page", sprintf("the %s grouped-fill session did not open", variable_name))
  preview <- dispatch(
    "previewStep",
    list(
      sessionId = case_session_id,
      revision = 0L,
      step = fill_step(
        paste0("grouped-", variable_name),
        "r:c:1",
        "target",
        list(
          kind = "groupedStatistic",
          statistic = statistic,
          keys = list(list(id = "r:c:0", name = "group"))
        )
      ),
      page = page_window()
    )
  )
  assert_identical(preview$kind, "stepPreview", sprintf("the %s grouped fill did not preview", variable_name))
  assert_result(get("snapshot", envir = latest_full_capture, inherits = FALSE))
  applied <- dispatch(
    "applyDraft",
    list(sessionId = case_session_id, revision = 1L, page = page_window())
  )
  assert_identical(applied$action, "apply", sprintf("the %s grouped fill did not apply", variable_name))
  assert_fill_helpers(applied$code, "fill_grouped")
  assign(variable_name, source_environment[[variable_name]], envir = .GlobalEnv)
  eval(parse(text = applied$code), envir = .GlobalEnv)
  result <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
  assert_result(result)
  assert_identical(
    get(variable_name, envir = .GlobalEnv, inherits = FALSE),
    before,
    sprintf("generated %s grouped fill mutated its source", variable_name)
  )
  assert_identical(
    source_environment[[variable_name]],
    before,
    sprintf("the %s grouped-fill lifecycle mutated its source", variable_name)
  )
  rm(list = c(variable_name, "open_wrangler_result"), envir = .GlobalEnv)
  closed <- dispatch("closeSession", list(sessionId = case_session_id))
  assert_identical(closed$kind, "closed", sprintf("the %s grouped-fill session did not close", variable_name))
  rm(list = variable_name, envir = source_environment)
}

if (requireNamespace("bit64", quietly = TRUE)) {
  assert_grouped_generated_case(
    grouped_wide_session_id,
    "grouped_wide_frame",
    data.frame(
      group = c("a", "a", "a"),
      target = bit64::as.integer64(c("9007199254740993", "9007199254740995", NA)),
      check.names = FALSE
    ),
    "median",
    function(result) {
      assert_identical(class(result$target), "integer64", "generated grouped integer64 median changed type")
      assert_identical(
        as.character(result$target),
        c("9007199254740993", "9007199254740995", "9007199254740994"),
        "generated grouped integer64 median lost precision"
      )
    }
  )
}

assert_grouped_generated_case(
  grouped_float_session_id,
  "grouped_float_frame",
  data.frame(
    group = c(
      "odd", "odd", "even", "even", "even", "infinite", "infinite", "infinite",
      rep("tiny-tie", 3L), rep("normal-boundary", 3L)
    ),
    target = c(
      2^-1074,
      NA_real_,
      .Machine$double.xmax / 2,
      .Machine$double.xmax,
      NA_real_,
      -Inf,
      Inf,
      NA_real_,
      2^-1074,
      2 * 2^-1074,
      NA_real_,
      .Machine$double.xmin - 2^-1074,
      .Machine$double.xmin,
      NA_real_
    ),
    check.names = FALSE
  ),
  "median",
  function(result) {
    expected_midpoint <- (.Machine$double.xmax / 2) +
      ((.Machine$double.xmax - (.Machine$double.xmax / 2)) / 2)
    assert_identical(
      result$target,
      c(
        2^-1074,
        2^-1074,
        .Machine$double.xmax / 2,
        .Machine$double.xmax,
        expected_midpoint,
        -Inf,
        Inf,
        NA_real_,
        2^-1074,
        2 * 2^-1074,
        2 * 2^-1074,
        .Machine$double.xmin - 2^-1074,
        .Machine$double.xmin,
        .Machine$double.xmin
      ),
      "generated grouped double median changed an exact, safe, or unresolved result"
    )
  }
)

assert_grouped_generated_case(
  grouped_factor_session_id,
  "grouped_factor_frame",
  data.frame(
    group = c("a", "a", "a", "b", "b", "b"),
    target = factor(c("x", "x", NA, "x", "y", NA), levels = c("x", "y", "unused")),
    check.names = FALSE
  ),
  "mostFrequent",
  function(result) {
    assert_identical(class(result$target), "factor", "generated grouped factor mode changed type")
    assert_identical(
      as.character(result$target),
      c("x", "x", "x", "x", "y", NA_character_),
      "generated grouped factor mode filled a tied group"
    )
    assert_identical(levels(result$target), c("x", "y", "unused"), "generated grouped factor mode changed levels")
  }
)

if (requireNamespace("data.table", quietly = TRUE)) {
  grouped_table_source <- data.table::data.table(group = c("a", "a", "b"), target = c(1, NA, NA))
  data.table::setkey(grouped_table_source, group)
  assert_grouped_generated_case(
    grouped_table_session_id,
    "grouped_table_frame",
    grouped_table_source,
    "mean",
    function(result) {
      assert_identical(class(result), c("data.table", "data.frame"), "generated grouped fill changed data.table flavor")
      assert_identical(data.table::key(result), "group", "generated grouped fill dropped a data.table key")
      assert_identical(result$target, c(1, 1, NA_real_), "generated grouped fill changed data.table values")
    }
  )
}

if (requireNamespace("collapse", quietly = TRUE)) {
  assert_grouped_generated_case(
    grouped_collapse_session_id,
    "grouped_collapse_frame",
    collapse::qTBL(data.frame(group = c("a", "a", "b"), target = c(TRUE, NA, NA))),
    "mostFrequent",
    function(result) {
      assert_identical(
        class(result),
        c("tbl_df", "tbl", "data.frame"),
        "generated grouped fill changed collapse frame flavor"
      )
      assert_identical(result$target, c(TRUE, TRUE, NA), "generated grouped fill changed collapse values")
    }
  )
}

source_environment$most_fill_frame <- data.frame(
  label = ordered(c("high", NA, "high", "low"), levels = c("low", "high")),
  row.names = c("most-a", "most-b", "most-c", "most-d")
)
most_fill_before <- unserialize(serialize(source_environment$most_fill_frame, NULL, version = 3L))
most_fill_open <- dispatch(
  "openSession",
  list(sessionId = most_fill_session_id, variableName = "most_fill_frame", page = page_window())
)
assert_identical(most_fill_open$kind, "page", "the R most-common-value session did not open")
most_fill_malformed <- dispatch(
  "previewStep",
  list(
    sessionId = most_fill_session_id,
    revision = 0L,
    step = fill_step(
      "fill-most-malformed",
      "r:c:0",
      "label",
      list(kind = "mostFrequent", value = "high")
    ),
    page = page_window()
  )
)
assert_identical(most_fill_malformed$kind, "error", "R accepted a most-common-value replacement with a value")
assert_identical(most_fill_malformed$code, "invalid_request", "the malformed most-common-value diagnostic changed")
most_fill_preview <- dispatch(
  "previewStep",
  list(
    sessionId = most_fill_session_id,
    revision = 0L,
    step = fill_step("fill-most", "r:c:0", "label", list(kind = "mostFrequent")),
    page = page_window()
  )
)
assert_identical(
  most_fill_preview$kind,
  "stepPreview",
  sprintf(
    "R most common value did not preview: %s",
    as.character(jsonlite::toJSON(most_fill_preview, auto_unbox = TRUE, null = "null"))
  )
)
assert_identical(most_fill_preview$diff$changedCells, 1L, "R most common value returned an inexact diff")
assert_identical(most_fill_preview$diff$cells[[1L]]$after$raw, "high", "R most common value chose the wrong factor level")
most_fill_apply <- dispatch(
  "applyDraft",
  list(sessionId = most_fill_session_id, revision = 1L, page = page_window())
)
assert_identical(most_fill_apply$action, "apply", "R most common value did not apply")
assign("most_fill_frame", source_environment$most_fill_frame, envir = .GlobalEnv)
eval(parse(text = most_fill_apply$code), envir = .GlobalEnv)
most_fill_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  most_fill_generated$label,
  ordered(c("high", "high", "high", "low"), levels = c("low", "high")),
  "generated R most common value changed the factor result or levels"
)
assert_identical(
  get("most_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  most_fill_before,
  "generated R most common value mutated its source"
)
assert_identical(
  source_environment$most_fill_frame,
  most_fill_before,
  "the R most-common-value lifecycle mutated its source"
)
most_fill_tie <- data.frame(
  label = ordered(c("high", NA, "low"), levels = c("low", "high")),
  row.names = c("tie-a", "tie-b", "tie-c")
)
most_fill_tie_before <- unserialize(serialize(most_fill_tie, NULL, version = 3L))
assign("most_fill_frame", most_fill_tie, envir = .GlobalEnv)
most_fill_tie_error <- tryCatch(
  {
    eval(parse(text = most_fill_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = function(error) error
)
if (
  is.null(most_fill_tie_error) ||
    !grepl("2 values are tied", conditionMessage(most_fill_tie_error), fixed = TRUE)
) {
  stop("generated R most common value did not reject an ambiguous winner", call. = FALSE)
}
assert_identical(
  get("most_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  most_fill_tie_before,
  "a failed generated R most-common-value step mutated its source"
)
most_fill_empty <- data.frame(
  label = ordered(c(NA, NA), levels = c("low", "high")),
  row.names = c("empty-a", "empty-b")
)
most_fill_empty_before <- unserialize(serialize(most_fill_empty, NULL, version = 3L))
assign("most_fill_frame", most_fill_empty, envir = .GlobalEnv)
most_fill_empty_error <- tryCatch(
  {
    eval(parse(text = most_fill_apply$code), envir = .GlobalEnv)
    NULL
  },
  error = function(error) error
)
if (
  is.null(most_fill_empty_error) ||
    !grepl("no non-missing values", conditionMessage(most_fill_empty_error), fixed = TRUE)
) {
  stop("generated R most common value did not reject an all-missing column", call. = FALSE)
}
assert_identical(
  get("most_fill_frame", envir = .GlobalEnv, inherits = FALSE),
  most_fill_empty_before,
  "an all-missing generated R step mutated its source"
)
rm("most_fill_frame", "open_wrangler_result", envir = .GlobalEnv)
most_fill_closed <- dispatch("closeSession", list(sessionId = most_fill_session_id))
assert_identical(most_fill_closed$kind, "closed", "the R most-common-value session did not close")

source_environment$fill_table <- data.table::data.table(primary_key = c(1L, 2L), payload = c(NA_character_, "ready"))
data.table::setkeyv(source_environment$fill_table, c("primary_key", "payload"))
fill_table_before <- data.table::copy(source_environment$fill_table)
fill_table_open <- dispatch(
  "openSession",
  list(sessionId = fill_table_session_id, variableName = "fill_table", page = page_window())
)
assert_identical(fill_table_open$kind, "page", "the R data.table fill session did not open")
fill_table_key <- dispatch(
  "previewStep",
  list(
    sessionId = fill_table_session_id,
    revision = 0L,
    step = fill_step("fill-table-key", "r:c:1", "payload", list(kind = "string", value = "missing")),
    page = page_window()
  )
)
assert_identical(fill_table_key$kind, "stepPreview", "R Fill Missing Values could not replace a data.table key column")
assert_identical(
  fill_table_key$page$frameSemantics$keyColumnIds,
  list("r:c:0"),
  "R Fill Missing Values did not keep the key columns before the filled key"
)
fill_table_apply <- dispatch(
  "applyDraft",
  list(sessionId = fill_table_session_id, revision = 1L, page = page_window())
)
assign("fill_table", source_environment$fill_table, envir = .GlobalEnv)
eval(parse(text = fill_table_apply$code), envir = .GlobalEnv)
fill_table_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(fill_table_generated$payload, c("missing", "ready"), "generated R Fill Missing Values changed a key column wrongly")
assert_identical(data.table::key(fill_table_generated), "primary_key", "generated R Fill Missing Values did not keep the leading key")
rm("fill_table", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(source_environment$fill_table, fill_table_before, "R data.table fill mutated its source")
fill_table_closed <- dispatch("closeSession", list(sessionId = fill_table_session_id))
assert_identical(fill_table_closed$kind, "closed", "the R data.table fill session did not close")

source_environment$cast_frame <- data.frame(
  integer_text = c(" 7", "1.9", NA_character_),
  float_factor = factor(c(" 2.5", "NaN", "bad"), levels = c(" 2.5", "NaN", "bad")),
  boolean_text = c("true", " FALSE ", "F"),
  date_text = c("2024-02-29", "2024-2-29", NA_character_),
  datetime_text = c("2024-02-29T12:34:56.123456Z", "2024-02-29", "bad"),
  number = c(pi, NaN, Inf),
  duration = as.difftime(c(-1.5, NA_real_, 2), units = "mins"),
  dmy = c("29/02/2024", "31/12/2026", NA_character_),
  mdy = c("02/29/2024", "02/03/2026", "02/29/2023"),
  iso = c("2024-02-29", "2026-12-31", "2026-12-31junk"),
  row.names = c("cast-a", "cast-b", "cast-c")
)
cast_source_before <- unserialize(serialize(source_environment$cast_frame, NULL, version = 3L))
cast_step <- function(id, position, name, dtype, input_format = NULL) {
  step <- list(
    id = id,
    kind = "castColumn",
    params = list(column = list(id = sprintf("r:c:%d", position - 1L), name = name), dtype = dtype)
  )
  if (!is.null(input_format)) step$params$inputFormat <- input_format
  step
}
cast_open <- dispatch(
  "openSession",
  list(sessionId = cast_session_id, variableName = "cast_frame", page = page_window())
)
assert_identical(cast_open$kind, "page", "the R Cast session did not open")
cast_bad_dtype <- dispatch(
  "previewStep",
  list(
    sessionId = cast_session_id,
    revision = 0L,
    step = cast_step("bad-cast", 1L, "integer_text", "category"),
    page = page_window()
  )
)
assert_identical(cast_bad_dtype$kind, "error", "R Cast accepted an unknown target type")
assert_identical(cast_bad_dtype$code, "invalid_request", "the R Cast target diagnostic changed")

for (input_format in list(NULL, list("DD/MM/YYYY"), "%d/%m/%Y")) {
  invalid <- cast_step("bad-layout", 8L, "dmy", "datetime")
  invalid$params["inputFormat"] <- list(input_format)
  rejected <- dispatch("previewStep", list(
    sessionId = cast_session_id, revision = 0L, step = invalid, page = page_window()
  ))
  assert_identical(rejected$kind, "error", "R Cast accepted a malformed input layout")
  assert_identical(rejected$code, "invalid_request", "R Cast changed the input-layout diagnostic")
}
cast_bad_layout_target <- dispatch("previewStep", list(
  sessionId = cast_session_id, revision = 0L,
  step = cast_step("bad-layout-target", 8L, "dmy", "date", "DD/MM/YYYY"), page = page_window()
))
assert_identical(cast_bad_layout_target$code, "invalid_request", "R Cast accepted an input layout for Date")
cast_duration <- dispatch("previewStep", list(
  sessionId = cast_session_id, revision = 0L,
  step = cast_step("cast-duration", 7L, "duration", "integer"), page = page_window()
))
assert_identical(cast_duration$kind, "error", "R Cast converted a Duration column to Integer")
assert_identical(cast_duration$message, "Convert type cannot turn Duration values into Integer.",
  "R Cast changed the shared refusal message")

cast_cases <- list(
  list(id = "cast-integer", position = 1L, name = "integer_text", dtype = "integer"),
  list(id = "cast-float", position = 2L, name = "float_factor", dtype = "float"),
  list(id = "cast-boolean", position = 3L, name = "boolean_text", dtype = "boolean"),
  list(id = "cast-date", position = 4L, name = "date_text", dtype = "date"),
  list(id = "cast-datetime", position = 5L, name = "datetime_text", dtype = "datetime"),
  list(id = "cast-dmy", position = 8L, name = "dmy", dtype = "datetime", inputFormat = "DD/MM/YYYY"),
  list(id = "cast-mdy", position = 9L, name = "mdy", dtype = "datetime", inputFormat = "MM/DD/YYYY"),
  list(id = "cast-iso", position = 10L, name = "iso", dtype = "datetime", inputFormat = "YYYY-MM-DD"),
  list(id = "cast-string", position = 6L, name = "number", dtype = "string")
)
cast_revision <- 0L
cast_apply <- NULL
for (case in cast_cases) {
  cast_preview <- dispatch(
    "previewStep",
    list(
      sessionId = cast_session_id,
      revision = cast_revision,
      step = cast_step(case$id, case$position, case$name, case$dtype, case$inputFormat),
      page = page_window(column_offset = case$position - 1L, column_limit = 1L)
    )
  )
  assert_identical(cast_preview$kind, "stepPreview", sprintf("R Cast did not preview %s", case$dtype))
  assert_identical(
    cast_preview$page$page$columnIds,
    list(sprintf("r:c:%d", case$position - 1L)),
    sprintf("R Cast changed %s lineage", case$dtype)
  )
  assert_identical(cast_preview$diff$addedColumns, list(), "in-place R Cast added a column")
  assert_identical(cast_preview$diff$truncated, FALSE, "a complete R Cast diff was marked truncated")
  if (!is.null(case$inputFormat)) {
    expected_ticks <- c("1709164800", if (identical(case$inputFormat, "MM/DD/YYYY")) "1770076800" else "1798675200", NA_character_)
    actual <- vapply(cast_preview$page$page$rows, function(row) {
      cell <- row$values[[1L]]
      if (isTRUE(cell$isNull)) NA_character_ else cell$raw
    }, character(1L), USE.NAMES = FALSE)
    assert_identical(actual, expected_ticks,
      "R fixed-layout Preview disagreed with literal UTC midnights")
    assert_identical(cast_preview$page$schema[[case$position]]$semantics$timezone, "UTC",
      "R fixed-layout Preview lost its UTC schema")
  }
  if (identical(case$id, "cast-integer")) {
    assert_identical(cast_preview$diff$changedCells, 2L, "R Cast returned an inexact integer diff")
    assert_identical(length(cast_preview$diff$cells), 2L, "R Cast lost its bounded integer cell diffs")
    assert_identical(
      cast_preview$diff$cells[[1L]]$before$raw,
      " 7",
      "R Cast lost the integer diff's source value"
    )
    assert_identical(
      cast_preview$diff$cells[[1L]]$after$raw,
      "7",
      "R Cast lost the integer diff's result value"
    )
  }
  cast_revision <- cast_revision + 1L
  cast_apply <- dispatch(
    "applyDraft",
    list(sessionId = cast_session_id, revision = cast_revision, page = page_window())
  )
  assert_identical(cast_apply$action, "apply", sprintf("R Cast did not apply %s", case$dtype))
  cast_revision <- cast_revision + 1L
}

if (!grepl("cast_values(", cast_apply$code, fixed = TRUE)) {
  stop("generated R Cast code lost its deterministic cast helper", call. = FALSE)
}
assign("cast_frame", source_environment$cast_frame, envir = .GlobalEnv)
eval(parse(text = cast_apply$code), envir = .GlobalEnv)
cast_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(cast_generated$integer_text, c(7L, NA_integer_, NA_integer_), "generated R integer Cast changed values")
assert_identical(cast_generated$float_factor, c(2.5, NA_real_, NA_real_), "generated R float Cast changed factor labels")
assert_identical(cast_generated$boolean_text, c(TRUE, FALSE, NA), "generated R boolean Cast changed values")
assert_identical(
  cast_generated$date_text,
  as.Date(c("2024-02-29", NA, NA)),
  "generated R date Cast accepted non-canonical input"
)
assert_identical(
  cast_generated$datetime_text,
  as.POSIXct(c("2024-02-29 12:34:56.123456", "2024-02-29 00:00:00", NA), tz = "UTC"),
  "generated R datetime Cast changed UTC parsing"
)
assert_identical(
  cast_generated$number,
  c("3.1415926535897931", "NaN", "Inf"),
  "generated R string Cast changed exact numeric formatting"
)
assert_identical(as.double(cast_generated$dmy), c(1709164800, 1798675200, NA_real_), "generated DMY Cast changed native midnights")
assert_identical(as.double(cast_generated$mdy), c(1709164800, 1770076800, NA_real_), "generated MDY Cast changed date order or accepted an impossible date")
assert_identical(as.double(cast_generated$iso), c(1709164800, 1798675200, NA_real_), "generated ISO Cast accepted a trailing suffix")
for (name in c("dmy", "mdy", "iso")) {
  assert_identical(attr(cast_generated[[name]], "tzone"), "UTC", "generated fixed-layout Cast lost its UTC timezone")
}
assert_identical(row.names(cast_generated), row.names(cast_source_before), "generated R Cast changed row names")
assert_identical(
  get("cast_frame", envir = .GlobalEnv, inherits = FALSE),
  cast_source_before,
  "generated R Cast mutated its source dataframe"
)
rm("cast_frame", "open_wrangler_result", envir = .GlobalEnv)

for (empty in c(TRUE, FALSE)) {
  changed <- if (empty) cast_source_before[FALSE, , drop = FALSE] else cast_source_before
  expected <- if (empty) cast_generated[FALSE, , drop = FALSE] else cast_generated
  if (!empty) {
    changed$dmy <- rep(NA_character_, nrow(changed))
    expected$dmy <- as.POSIXct(rep(NA_real_, nrow(expected)), origin = "1970-01-01", tz = "UTC")
  }
  source_bytes <- serialize(changed, NULL, version = 3L)
  evaluation_environment <- new.env(parent = baseenv())
  evaluation_environment$cast_frame <- changed
  eval(parse(text = cast_apply$code), envir = evaluation_environment)
  assert_identical(evaluation_environment$open_wrangler_result, expected, "generated Cast changed the complete typed frame")
  assert_identical(serialize(evaluation_environment$cast_frame, NULL, version = 3L), source_bytes, "generated Cast changed source storage or metadata")
}

for (empty in c(TRUE, FALSE)) {
  for (kind in c("integer", "factor", "Date")) {
    changed <- if (empty) cast_source_before[FALSE, , drop = FALSE] else cast_source_before
    changed$dmy <- switch(kind,
      integer = rep(NA_integer_, nrow(changed)),
      factor = factor(rep(NA_character_, nrow(changed))),
      Date = as.Date(rep(NA_character_, nrow(changed)))
    )
    source_bytes <- serialize(changed, NULL, version = 3L)
    evaluation_environment <- new.env(parent = baseenv())
    evaluation_environment$cast_frame <- changed
    generated_error <- tryCatch({
      eval(parse(text = cast_apply$code), envir = evaluation_environment)
      NULL
    }, error = identity)
    assert_identical(inherits(generated_error, "error") &&
      grepl("character source", conditionMessage(generated_error), fixed = TRUE), TRUE,
      "generated fixed-layout Cast accepted a non-character current source")
    assert_identical(exists("open_wrangler_result", envir = evaluation_environment, inherits = FALSE), FALSE,
      "generated fixed-layout Cast published after rejecting current input storage")
    assert_identical(serialize(evaluation_environment$cast_frame, NULL, version = 3L), source_bytes,
      "generated fixed-layout Cast changed the refused input")
  }
}

cast_inspection <- inspect_step(
  cast_session_id,
  cast_revision,
  "cast-string",
  page_window(column_offset = 5L, column_limit = 1L)
)
assert_identical(cast_inspection$kind, "stepInspection", "applied R Cast was not inspectable")
assert_identical(cast_inspection$diff$changedCells, 3L, "R Cast inspection lost its exact diff")
cast_undo <- dispatch(
  "undoStep",
  list(sessionId = cast_session_id, revision = cast_revision, page = page_window())
)
assert_identical(cast_undo$action, "undo", "R Cast did not undo")
assert_identical(cast_undo$page$schema[[6L]]$rawType, "double", "R Cast undo did not restore the input type")
assert_identical(source_environment$cast_frame, cast_source_before, "the R Cast lifecycle mutated its source")
cast_closed <- dispatch("closeSession", list(sessionId = cast_session_id))
assert_identical(cast_closed$kind, "closed", "the R Cast session did not close")

local({
  inputs <- list()
  targets <- character()
  expected <- list()
  for (case in convert_type_r_cases) {
    for (input in convert_type_r_inputs(case)) {
      inputs[[length(inputs) + 1L]] <- input
      targets <- c(targets, case$target)
      expected[[length(expected) + 1L]] <- convert_type_values(case$expected, case$target)
    }
  }
  rows <- max(lengths(expected))
  pad <- function(values) c(values, rep(values[NA_integer_], rows - length(values)))
  names(inputs) <- sprintf("case_%d", seq_along(inputs))
  source_environment$convert_frame <- as.data.frame(lapply(inputs, function(input) {
    if (inherits(input, "integer64")) bit64::as.integer64(pad(as.integer(input))) else pad(input)
  }), stringsAsFactors = FALSE)
  opened <- dispatch("openSession", list(sessionId = cast_session_id, variableName = "convert_frame", page = page_window()))
  assert_identical(opened$kind, "page", "the shared Convert Type session did not open")
  revision <- 0L
  for (position in seq_along(inputs)) {
    preview <- dispatch("previewStep", list(sessionId = cast_session_id, revision = revision,
      step = cast_step(sprintf("convert-%d", position), position, names(inputs)[[position]], targets[[position]]),
      page = page_window()))
    assert_identical(preview$kind, "stepPreview", sprintf("shared Convert Type case %d did not preview", position))
    applied <- dispatch("applyDraft", list(sessionId = cast_session_id, revision = preview$revision, page = page_window()))
    assert_identical(applied$kind, "planUpdated", sprintf("shared Convert Type case %d did not apply", position))
    revision <- applied$revision
  }
  replay <- new.env(parent = baseenv())
  replay$convert_frame <- source_environment$convert_frame
  eval(parse(text = applied$code), replay)
  for (position in seq_along(inputs)) {
    assert_identical(replay$open_wrangler_result[[position]], pad(expected[[position]]),
      sprintf("generated %s case %d broke the shared Convert Type contract", class(inputs[[position]])[[1L]], position))
  }
  assert_identical(dispatch("closeSession", list(sessionId = cast_session_id))$kind, "closed",
    "the shared Convert Type session did not close")
  rm("convert_frame", envir = source_environment)
})

local({
  source_environment$rounded_datetime <- data.frame(instant = structure(
    c((2^51 - 1) / 1e6, -5.000000000000001e-7, 59.9999998, NA_real_),
    class = c("POSIXct", "POSIXt"), tzone = "Europe/Berlin"))
  before <- serialize(source_environment$rounded_datetime, NULL, version = 3L)
  expected <- c("2041-05-10T11:56:53.685247Z", "1969-12-31T23:59:59.999999Z",
    "1970-01-01T00:01:00.000000Z", NA_character_)
  for (library in c("base", "dplyr", "data.table", "collapse")) {
    opened <- dispatch("openSession", list(sessionId = cast_session_id,
      variableName = "rounded_datetime", library = library, page = page_window()))
    assert_identical(opened$kind, "page", "rounded datetime Cast session did not open")
    preview <- dispatch("previewStep", list(sessionId = cast_session_id, revision = 0L,
      step = cast_step("rounded-datetime", 1L, "instant", "string"), page = page_window()))
    assert_identical(preview$kind, "stepPreview", "rounded datetime Cast did not preview")
    assert_identical(vapply(preview$page$page$rows, function(row) {
      if (row$values[[1L]]$isNull) NA_character_ else row$values[[1L]]$raw
    }, character(1L)), expected, "live datetime Cast changed rounded UTC values")
    applied <- dispatch("applyDraft", list(sessionId = cast_session_id,
      revision = preview$revision, page = page_window()))
    assert_identical(applied$kind, "planUpdated", "rounded datetime Cast did not apply")
    for (empty in c(FALSE, TRUE)) {
      replay <- new.env(parent = baseenv())
      replay$rounded_datetime <- if (empty) source_environment$rounded_datetime[FALSE, , drop = FALSE] else source_environment$rounded_datetime
      replay_before <- serialize(replay$rounded_datetime, NULL, version = 3L)
      eval(parse(text = applied$code), replay)
      assert_identical(replay$open_wrangler_result$instant, if (empty) character() else expected,
        "generated datetime Cast disagreed with rounded live values or empty type")
      assert_identical(serialize(replay$rounded_datetime, NULL, version = 3L), replay_before,
        "generated datetime Cast mutated its input binding")
    }
    replay$rounded_datetime <- data.frame(instant = structure(c(Inf, -Inf, NaN, NA_real_),
      class = c("POSIXct", "POSIXt"), tzone = "Europe/Berlin"))
    eval(parse(text = applied$code), replay)
    assert_identical(replay$open_wrangler_result$instant, c("Inf", "-Inf", "NaN", NA_character_),
      "generated datetime Cast changed native nonfinite string tokens")
    assert_identical(serialize(source_environment$rounded_datetime, NULL, version = 3L), before,
      "datetime Cast mutated source timestamps or metadata")
    assert_identical(dispatch("closeSession", list(sessionId = cast_session_id))$kind, "closed",
      "rounded datetime Cast session did not close")
  }
  rm("rounded_datetime", envir = source_environment)
})

source_environment$cast_table <- data.table::data.table(primary_key = c("2", "1"), value = c("4", "3"))
data.table::setkey(source_environment$cast_table, primary_key)
cast_table_before <- data.table::copy(source_environment$cast_table)
cast_table_open <- dispatch(
  "openSession",
  list(sessionId = cast_table_session_id, variableName = "cast_table", page = page_window())
)
assert_identical(cast_table_open$kind, "page", "the R data.table Cast session did not open")
cast_key <- dispatch(
  "previewStep",
  list(
    sessionId = cast_table_session_id,
    revision = 0L,
    step = cast_step("cast-key", 1L, "primary_key", "integer"),
    page = page_window()
  )
)
assert_identical(cast_key$kind, "stepPreview", "R Cast could not convert a data.table key column")
assert_identical(cast_key$page$frameSemantics$keyColumnIds, list(), "R Cast kept a stale data.table key")
cast_key_apply <- dispatch(
  "applyDraft",
  list(sessionId = cast_table_session_id, revision = 1L, page = page_window())
)
assign("cast_table", source_environment$cast_table, envir = .GlobalEnv)
eval(parse(text = cast_key_apply$code), envir = .GlobalEnv)
cast_key_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(cast_key_generated$primary_key, c(1L, 2L), "generated R Cast did not convert a data.table key column")
assert_identical(data.table::key(cast_key_generated), NULL, "generated R Cast kept a stale data.table key")
rm("cast_table", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(source_environment$cast_table, cast_table_before, "R Cast mutated a keyed data.table")
cast_table_closed <- dispatch("closeSession", list(sessionId = cast_table_session_id))
assert_identical(cast_table_closed$kind, "closed", "the R data.table Cast session did not close")

source_environment$cast_off_page <- data.frame(
  number = c(rep(1.5, 100L), NaN),
  date_text = c(rep("2024-02-29", 100L), "0000-01-01"),
  check.names = FALSE
)
cast_off_page_before <- unserialize(serialize(source_environment$cast_off_page, NULL, version = 3L))
cast_off_page_open <- dispatch(
  "openSession",
  list(sessionId = cast_off_page_session_id, variableName = "cast_off_page", page = page_window())
)
assert_identical(cast_off_page_open$kind, "page", "the off-page R Cast session did not open")
cast_off_page_number_preview <- dispatch(
  "previewStep",
  list(
    sessionId = cast_off_page_session_id,
    revision = 0L,
    step = cast_step("cast-off-page-number", 1L, "number", "integer"),
    page = page_window(column_offset = 0L, column_limit = 1L)
  )
)
assert_identical(cast_off_page_number_preview$kind, "stepPreview", "the off-page number Cast did not preview")
cast_off_page_number_apply <- dispatch(
  "applyDraft",
  list(sessionId = cast_off_page_session_id, revision = 1L, page = page_window())
)
assert_identical(cast_off_page_number_apply$action, "apply", "the off-page number Cast did not apply")
cast_off_page_date_preview <- dispatch(
  "previewStep",
  list(
    sessionId = cast_off_page_session_id,
    revision = 2L,
    step = cast_step("cast-off-page-date", 2L, "date_text", "date"),
    page = page_window(column_offset = 1L, column_limit = 1L)
  )
)
assert_identical(cast_off_page_date_preview$kind, "stepPreview", "the off-page date Cast did not preview")
cast_off_page_apply <- dispatch(
  "applyDraft",
  list(sessionId = cast_off_page_session_id, revision = 3L, page = page_window())
)
assert_identical(cast_off_page_apply$action, "apply", "the off-page date Cast did not apply")
cast_off_page_last <- dispatch(
  "getPage",
  list(sessionId = cast_off_page_session_id, page = page_window(row_offset = 100L, row_limit = 1L))
)
assert_identical(
  vapply(cast_off_page_last$page$page$rows[[1L]]$values, `[[`, logical(1L), "isNull"),
  c(TRUE, TRUE),
  "off-page R Cast values did not become displayable typed NA values"
)
assign("cast_off_page", source_environment$cast_off_page, envir = .GlobalEnv)
eval(parse(text = cast_off_page_apply$code), envir = .GlobalEnv)
cast_off_page_generated <- get("open_wrangler_result", envir = .GlobalEnv, inherits = FALSE)
assert_identical(
  is.na(cast_off_page_generated$number[[101L]]),
  TRUE,
  "generated R integer Cast disagreed with the live off-page NaN result"
)
assert_identical(
  is.na(cast_off_page_generated$date_text[[101L]]),
  TRUE,
  "generated R date Cast disagreed with the live off-page year-zero refusal"
)
assert_identical(
  get("cast_off_page", envir = .GlobalEnv, inherits = FALSE),
  cast_off_page_before,
  "generated off-page R Cast mutated its source dataframe"
)
rm("cast_off_page", "open_wrangler_result", envir = .GlobalEnv)
assert_identical(
  source_environment$cast_off_page,
  cast_off_page_before,
  "the off-page R Cast lifecycle mutated its source dataframe"
)
cast_off_page_closed <- dispatch("closeSession", list(sessionId = cast_off_page_session_id))
assert_identical(cast_off_page_closed$kind, "closed", "the off-page R Cast session did not close")

large_factor_levels <- sprintf("level-%06d-%s", seq_len(2000L), strrep("x", 5137L))
source_environment$large_factor <- data.frame(
  value = factor(large_factor_levels[[1L]], levels = large_factor_levels),
  check.names = FALSE
)
large_factor_open <- dispatch(
  "openSession",
  list(sessionId = large_factor_session_id, variableName = "large_factor", page = page_window(row_limit = 1L, column_limit = 1L))
)
assert_identical(large_factor_open$kind, "page", "the near-budget R factor frame did not open")
large_factor_preview <- dispatch(
  "previewStep",
  list(
    sessionId = large_factor_session_id,
    revision = 0L,
    step = list(
      id = "large-factor-rename",
      kind = "renameColumn",
      params = list(column = list(id = "r:c:0", name = "value"), newName = "renamed")
    ),
    page = page_window(row_limit = 1L, column_limit = 1L)
  )
)
assert_identical(
  large_factor_preview$kind,
  "stepPreview",
  "a valid near-budget R factor schema became too large during preview"
)
assert_identical(large_factor_preview$inputSchema, NULL, "R preview duplicated the complete input schema")
large_factor_applied <- dispatch(
  "applyDraft",
  list(
    sessionId = large_factor_session_id,
    revision = 1L,
    page = page_window(row_limit = 1L, column_limit = 1L)
  )
)
assert_identical(large_factor_applied$kind, "planUpdated", "the near-budget R factor rename did not apply")
large_factor_inspected <- inspect_step(
  large_factor_session_id,
  2L,
  "large-factor-rename",
  page_window(row_limit = 1L, column_limit = 1L)
)
assert_identical(
  large_factor_inspected$kind,
  "stepInspection",
  "a valid near-budget R factor schema became too large during inspection"
)
assert_schema_less_inspection(large_factor_inspected, "near-budget R factor inspection")
large_factor_closed <- dispatch("closeSession", list(sessionId = large_factor_session_id))
assert_identical(large_factor_closed$kind, "closed", "the near-budget R factor session did not close")

source_environment$large_cells <- data.frame(
  value = rep(strrep("x", 8192L), 600L),
  check.names = FALSE
)
large_cells_page <- page_window(row_limit = 600L, column_limit = 1L)
large_cells_open <- dispatch(
  "openSession",
  list(sessionId = large_cells_session_id, variableName = "large_cells", page = large_cells_page)
)
assert_identical(large_cells_open$kind, "page", "the large-cell R frame did not open")
large_cells_preview <- dispatch(
  "previewStep",
  list(
    sessionId = large_cells_session_id,
    revision = 0L,
    step = list(
      id = "large-cells-rename",
      kind = "renameColumn",
      params = list(column = list(id = "r:c:0", name = "value"), newName = "renamed")
    ),
    page = large_cells_page
  )
)
assert_identical(large_cells_preview$kind, "stepPreview", "the large-cell R rename did not preview")
large_cells_applied <- dispatch(
  "applyDraft",
  list(sessionId = large_cells_session_id, revision = 1L, page = large_cells_page)
)
assert_identical(large_cells_applied$kind, "planUpdated", "the large-cell R rename did not apply")
large_cells_inspected <- inspect_step(
  large_cells_session_id,
  2L,
  "large-cells-rename",
  large_cells_page
)
assert_identical(
  length(large_cells_inspected$inputPage$page$rows),
  600L,
  "the split R inspection truncated its large input page"
)
assert_identical(
  length(large_cells_inspected$outputPage$page$rows),
  600L,
  "the split R inspection truncated its large output page"
)
large_cells_closed <- dispatch("closeSession", list(sessionId = large_cells_session_id))
assert_identical(large_cells_closed$kind, "closed", "the large-cell R session did not close")

oversized_mutation_response <- FALSE
source_environment$rename_frame <- data.frame(
  duplicate = c(1L, 2L),
  duplicate = c(3L, 4L),
  label = c("a", "b"),
  check.names = FALSE,
  row.names = c("row-a", "row-b")
)
atomic_contract <- openwrangler_r_frame_contract
real_atomic_materialize <- atomic_contract$materialize_view_page
atomic_contract$materialize_view_page <- function(...) {
  result <- real_atomic_materialize(...)
  if (isTRUE(oversized_mutation_response)) result$oversized <- strrep("x", 18L * 1024L * 1024L)
  result
}
atomic_agent <- openwrangler_r_kernel_agent$new_agent(atomic_contract, source_environment)
atomic_open <- dispatch_with(
  atomic_agent,
  "openSession",
  list(sessionId = atomic_rename_session_id, variableName = "rename_frame", page = page_window())
)
assert_identical(atomic_open$kind, "page", "the atomic-response R session did not open")
oversized_mutation_response <- TRUE
atomic_failed <- dispatch_with(
  atomic_agent,
  "previewStep",
  list(
    sessionId = atomic_rename_session_id,
    revision = 0L,
    step = rename_step("duplicate", "atomic duplicate"),
    page = page_window()
  )
)
assert_identical(atomic_failed$kind, "error", "an oversized R mutation response was published")
assert_identical(atomic_failed$code, "runtime_error", "the oversized R response diagnostic changed")
oversized_mutation_response <- FALSE
atomic_retry <- dispatch_with(
  atomic_agent,
  "previewStep",
  list(
    sessionId = atomic_rename_session_id,
    revision = 0L,
    step = rename_step("duplicate", "atomic duplicate"),
    page = page_window()
  )
)
assert_identical(atomic_retry$kind, "stepPreview", "an encoding failure committed hidden R mutation state")
invisible(dispatch_with(atomic_agent, "closeSession", list(sessionId = atomic_rename_session_id)))

# The real process owner exercises the unchanged 17 MiB limit. Scale only this
# isolated encoder boundary so exact byte and early-expansion checks stay small.
local({
  encoder_environment <- environment(openwrangler_r_kernel_agent$new_agent)
  encoder <- get("encode_response", envir = encoder_environment, inherits = FALSE)
  previous_limit <- get("maximum_response_bytes", envir = encoder_environment, inherits = FALSE)
  on.exit(assign("maximum_response_bytes", previous_limit, envir = encoder_environment), add = TRUE)
  assign("maximum_response_bytes", 128L, envir = encoder_environment)

  latin1 <- rawToChar(as.raw(c(65L, 233L, 255L, 34L)))
  Encoding(latin1) <- "latin1"
  wire_cases <- list(
    list(value = "", expected = '{"value":""}'),
    list(value = "safe /ASCII", expected = '{"value":"safe /ASCII"}'),
    list(value = NA_character_, expected = '{"value":null}'),
    list(
      value = intToUtf8(c(34L, 92L, 8L, 9L, 10L, 12L, 13L)),
      expected = '{"value":"\\\"\\\\\\b\\t\\n\\f\\r"}'
    ),
    list(
      value = intToUtf8(c(1L, 7L, 11L, 31L, 127L)),
      expected = '{"value":"\\u0001\\u0007\\u000B\\u001F\\u007F"}'
    ),
    list(
      value = intToUtf8(c(128L, 2047L, 2048L, 55295L, 57344L, 65535L)),
      expected = '{"value":"\\u0080\\u07FF\\u0800\\uD7FF\\uE000\\uFFFF"}'
    ),
    list(
      value = intToUtf8(c(65536L, 1114111L)),
      expected = '{"value":"\\uD800\\uDC00\\uDBFF\\uDFFF"}'
    ),
    list(
      value = paste0("a\"\n", intToUtf8(c(946L, 128512L)), "\\u00ff\"\n"),
      expected = '{"value":"a\\\"\\n\\u03B2\\uD83D\\uDE00\\\\u00ff\\\"\\n"}'
    ),
    list(value = latin1, expected = '{"value":"A\\u00E9\\u00FF\\\""}')
  )
  for (case in wire_cases) {
    assert_identical(
      encoder(list(value = case$value)),
      case$expected,
      "the R scalar encoder changed its exact ASCII escapes"
    )
  }
  shape_cases <- list(
    list(value = list(), expected = "[]"),
    list(value = structure(list(), names = character()), expected = "{}"),
    list(value = list(TRUE, NULL), expected = "[true,null]"),
    list(value = I(list(1L)), expected = "[1]"),
    list(value = I(list(value = 1L)), expected = '{"value":1}'),
    list(value = I(TRUE), expected = "[true]"),
    list(value = logical(), expected = "[]"),
    list(value = c(FALSE, NA), expected = "[false,null]"),
    list(value = I(NA_integer_), expected = "[null]"),
    list(value = I(c(0.1, 0.30000000000000004)), expected = "[0.10000000000000001,0.30000000000000004]"),
    list(value = c(ignored = 1L), expected = "1")
  )
  for (case in shape_cases) {
    assert_identical(encoder(case$value), case$expected, "the R response encoder changed a protocol value shape")
  }
  invalid_values <- list(
    as.Date("2026-09-18"), factor("value"), as.raw(1L), 1 + 2i,
    matrix(1L, nrow = 1L), new.env(parent = emptyenv()),
    structure("value", class = "json"), structure("value", custom = "attribute")
  )
  for (value in invalid_values) {
    refusal <- tryCatch(encoder(value), error = identity)
    assert_identical(
      conditionMessage(refusal),
      "The R kernel response contains an unsupported value",
      "the R response encoder interpreted an unsupported R value"
    )
  }
  for (keys in list("", NA_character_, c("same", "same"), intToUtf8(946L), "quote\"", "slash\\", "line\n")) {
    refusal <- tryCatch(encoder(setNames(rep(list(1L), length(keys)), keys)), error = identity)
    assert_identical(
      conditionMessage(refusal),
      "The R kernel response contains invalid record keys",
      "the R response encoder repaired or published malformed record keys"
    )
  }

  exact <- encoder(list(value = strrep("x", 116L)))
  assert_identical(nchar(exact, type = "bytes"), 128L, "the exact R response byte limit changed")
  assert_identical(
    jsonlite::fromJSON(exact)$value,
    strrep("x", 116L),
    "the exact-bound R response changed its value"
  )
  overflow <- tryCatch(encoder(list(value = strrep("x", 117L))), error = identity)
  assert_identical(
    conditionMessage(overflow),
    "The R kernel response is too large",
    "the R encoder allowed one byte above its final response bound"
  )
  invalid_later <- rawToChar(as.raw(255L))
  Encoding(invalid_later) <- "bytes"
  aggregate <- tryCatch(
    encoder(list(values = I(rep(strrep(intToUtf8(19968L), 4L), 5L)), later = invalid_later)),
    error = identity
  )
  assert_identical(
    conditionMessage(aggregate),
    "The R kernel response is too large",
    "aggregate ASCII expansion reached a later value before refusing its oversized fragments"
  )
  arrays <- list(single = I("a"), empty = I(character()), nulls = I(c(NA_character_, "b")))
  assert_identical(
    jsonlite::fromJSON(encoder(arrays), simplifyVector = FALSE),
    list(single = list("a"), empty = list(), nulls = list(NULL, "b")),
    "bounded ASCII serialization changed AsIs or missing character arrays"
  )
})

source_environment$rename_tibble <- tibble::tibble(`tibble key` = 1:2, value = c("a", "b"))
rename_tibble_before <- unserialize(serialize(source_environment$rename_tibble, NULL, version = 3L))
tibble_applied <- assert_native_rename_isolated(
  "rename_tibble",
  tibble_rename_session_id,
  rename_tibble_before,
  "tibble key",
  "tibble id"
)
assert_identical(
  tibble_applied$page$frameSemantics$classes,
  list("tbl_df", "tbl", "data.frame"),
  "the native tibble rename changed its class"
)

source_environment$rename_table <- data.table::data.table(`table key` = c(2L, 1L), value = c("b", "a"))
data.table::setkeyv(source_environment$rename_table, "table key")
rename_table_before <- data.table::copy(source_environment$rename_table)
table_applied <- assert_native_rename_isolated(
  "rename_table",
  table_rename_session_id,
  rename_table_before,
  "table key",
  "table id"
)
assert_identical(
  table_applied$page$frameSemantics$keyColumnIds,
  list("r:c:0"),
  "the native keyed data.table rename changed its key identity"
)
assert_identical(
  data.table::key(source_environment$rename_table),
  "table key",
  "the native data.table rename changed the source key"
)
agent$dispose()
