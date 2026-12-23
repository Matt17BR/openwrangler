# Shared expression and clause IR helpers for R live execution and readable code generation.
openwrangler_r_expression_ir_attach <- function(envir) {
  evalq({
    expression_ir_version <- 1L
    expression_ir_document_operations <- c(
      "extractDatetimePart",
      "truncateDatetime",
      "dateDiff",
      "dateAdd",
      "convertTimezone"
    )
    expression_ir_window_functions <- c(
      "row_number",
      "rank",
      "dense_rank",
      "lag",
      "lead",
      "cumsum",
      "cummean",
      "cummin",
      "cummax",
      "rolling_mean",
      "rolling_sum",
      "pct_change",
      "percent_of_group"
    )
    expression_ir_text_operations <- c(
      "findReplace",
      "stripText",
      "splitText",
      "lowerText",
      "upperText",
      "capitalizeText"
    )

    expression_ir_column <- function(reference, label = "column") {
      if (
        !is.list(reference) ||
          is.object(reference) ||
          !setequal(names(reference), c("id", "name")) ||
          !is.character(reference$id) ||
          length(reference$id) != 1L ||
          !nzchar(reference$id) ||
          !is.character(reference$name) ||
          length(reference$name) != 1L
      ) {
        stop(sprintf("%s must be a column reference with id and name", label), call. = FALSE)
      }
      list(kind = "column", reference = list(id = reference$id, name = reference$name))
    }

    expression_ir_literal <- function(value) {
      if (
        length(value) != 1L ||
          is.na(value) ||
          !(is.character(value) || is.numeric(value)) ||
          (is.numeric(value) && !is.finite(value))
      ) {
        stop("Expression literal must be a finite number or canonical integer text", call. = FALSE)
      }
      list(kind = "literal", value = value)
    }

    expression_ir_formula_operator <- function(operator, label = "formula operator") {
      if (
        !is.character(operator) ||
          length(operator) != 1L ||
          is.na(operator) ||
          !operator %in% openwrangler_formula_operators
      ) {
        stop(sprintf("%s is not a supported formula operator", label), call. = FALSE)
      }
      operator
    }

    expression_ir_formula <- function(params) {
      if (!is.list(params) || is.object(params)) {
        stop("Formula parameters must be an object", call. = FALSE)
      }
      left <- expression_ir_column(params$leftColumn, "formula.leftColumn")
      raw_terms <- if ("terms" %in% names(params)) {
        params$terms
      } else {
        list(params)
      }
      if (!is.list(raw_terms) || is.object(raw_terms) || length(raw_terms) < 1L || length(raw_terms) > 8L) {
        stop("formula.terms must contain between 1 and 8 terms", call. = FALSE)
      }
      steps <- lapply(seq_along(raw_terms), function(index) {
        term <- raw_terms[[index]]
        label <- sprintf("formula.terms[[%d]]", index)
        if (!is.list(term) || is.object(term)) stop(sprintf("%s must be an object", label), call. = FALSE)
        operator <- expression_ir_formula_operator(term$operator, paste0(label, ".operator"))
        has_column <- "rightColumn" %in% names(term) && !is.null(term$rightColumn)
        has_value <- "value" %in% names(term) && !is.null(term$value)
        if (identical(has_column, has_value)) {
          stop(sprintf("%s requires exactly one right column or value operand", label), call. = FALSE)
        }
        right <- if (has_column) {
          expression_ir_column(term$rightColumn, paste0(label, ".rightColumn"))
        } else {
          expression_ir_literal(term$value)
        }
        list(kind = "binary", operator = operator, right = right)
      })
      list(kind = "formula", version = expression_ir_version, left = left, steps = steps)
    }

    expression_ir_formula_terms <- function(params) {
      lapply(expression_ir_formula(params)$steps, function(step) {
        if (identical(step$right$kind, "column")) {
          list(operator = step$operator, rightColumn = step$right$reference)
        } else {
          list(operator = step$operator, value = step$right$value)
        }
      })
    }

    expression_ir_predicate <- function(predicate) {
      if (!is.list(predicate) || is.object(predicate)) stop("Predicate must be an object", call. = FALSE)
      operator <- predicate$operator
      if (
        !is.character(operator) ||
          length(operator) != 1L ||
          is.na(operator) ||
          !operator %in% openwrangler_predicate_operators
      ) {
        stop("Predicate operator is not supported", call. = FALSE)
      }
      clause <- list(kind = "predicate", operator = operator)
      if (!operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")) {
        if (!"value" %in% names(predicate)) stop("Predicate requires value", call. = FALSE)
        clause$value <- predicate$value
      }
      if (identical(operator, "between")) {
        if (!"secondValue" %in% names(predicate)) stop("Predicate requires secondValue", call. = FALSE)
        clause$secondValue <- predicate$secondValue
      }
      clause
    }

    expression_ir_filter <- function(model) {
      if (!is.list(model) || is.object(model)) stop("Filter model must be an object", call. = FALSE)
      filters <- lapply(model$filters, function(column_filter) {
        clauses <- lapply(column_filter$predicates, expression_ir_predicate)
        list(
          kind = "columnFilter",
          column = column_filter$column,
          type = column_filter$type,
          logic = if (is.null(column_filter$logic)) "and" else column_filter$logic,
          predicates = clauses
        )
      })
      list(
        kind = "filter",
        version = expression_ir_version,
        logic = if (is.null(model$logic)) "and" else model$logic,
        filters = filters,
        sort = model$sort
      )
    }

    expression_ir_text <- function(kind, params) {
      if (!is.character(kind) || length(kind) != 1L || !kind %in% expression_ir_text_operations) {
        stop("Text operation is not supported by the shared clause IR", call. = FALSE)
      }
      clause <- list(
        kind = "text",
        version = expression_ir_version,
        operation = kind,
        input = expression_ir_column(params$column, sprintf("%s.column", kind))
      )
      if (!is.null(params$newColumn)) clause$output <- params$newColumn
      if (identical(kind, "findReplace")) {
        clause$find <- params$find
        clause$replacement <- params$replacement
        clause$regex <- isTRUE(params$regex)
      } else if (identical(kind, "stripText")) {
        clause$characters <- params$characters
      } else if (identical(kind, "splitText")) {
        clause$delimiter <- params$delimiter
        clause$index <- params$index
      }
      clause
    }

    expression_ir_datetime <- function(operation, params) {
      if (
        !is.character(operation) ||
          length(operation) != 1L ||
          !operation %in% expression_ir_document_operations
      ) {
        stop("Datetime operation is not supported by the shared clause IR", call. = FALSE)
      }
      clause <- list(
        kind = "datetime",
        version = expression_ir_version,
        operation = operation,
        input = expression_ir_column(params$column, sprintf("%s.column", operation))
      )
      for (name in setdiff(names(params), c("column", "newColumn"))) clause[[name]] <- params[[name]]
      if (!is.null(params$newColumn)) clause$output <- params$newColumn
      clause
    }

    expression_ir_window <- function(params) {
      function_name <- params[["function"]]
      if (
        !is.character(function_name) ||
          length(function_name) != 1L ||
          !function_name %in% expression_ir_window_functions
      ) {
        stop("Window function is not supported by the shared clause IR", call. = FALSE)
      }
      partition_by <- if (is.null(params$partitionBy)) list() else params$partitionBy
      if (!is.list(partition_by) || is.object(partition_by)) {
        stop("window.partitionBy must be an array", call. = FALSE)
      }
      clause <- list(
        kind = "window",
        version = expression_ir_version,
        `function` = function_name,
        partitionBy = lapply(seq_along(partition_by), function(index) {
          expression_ir_column(partition_by[[index]], sprintf("window.partitionBy[[%d]]", index))
        }),
        orderBy = if (is.null(params$orderBy)) list() else params$orderBy
      )
      if (!is.null(params$newColumn)) clause$output <- params$newColumn
      for (name in setdiff(names(params), c("function", "partitionBy", "orderBy", "newColumn"))) {
        clause[[name]] <- params[[name]]
      }
      clause
    }
  }, envir)
  invisible(NULL)
}
