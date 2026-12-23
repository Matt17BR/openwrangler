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
      if (identical(operation, "dateDiff")) {
        clause <- list(
          kind = "datetime",
          version = expression_ir_version,
          operation = operation,
          input = expression_ir_column(params$startColumn, sprintf("%s.startColumn", operation)),
          endInput = expression_ir_column(params$endColumn, sprintf("%s.endColumn", operation))
        )
        for (name in setdiff(names(params), c("startColumn", "endColumn", "newColumn"))) {
          clause[[name]] <- params[[name]]
        }
        if (!is.null(params$newColumn)) clause$output <- params$newColumn
        return(clause)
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

    expression_ir_expression_column_types <- c(
      "string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration",
      "binary", "list", "struct", "unknown"
    )
    expression_ir_expression_value_column_types <- c(
      integer = "number", float = "number", decimal = "number", string = "string", boolean = "boolean"
    )
    expression_ir_expression_call_functions <- c(
      "abs", "round", "clip", "log", "sqrt", "coalesce", "lower", "upper", "trim", "length", "concat"
    )
    expression_ir_expression_predicates <- list(
      string = c(
        "contains", "startsWith", "endsWith", "equals", "notEquals", "gt", "gte", "lt", "lte",
        "between", "isNull", "isNotNull"
      ),
      integer = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
      float = c(
        "equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull", "isNaN",
        "isNotNaN"
      ),
      decimal = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
      boolean = c("equals", "notEquals", "isNull", "isNotNull"),
      datetime = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
      date = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
      duration = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
      binary = c("isNull", "isNotNull"),
      list = c("isNull", "isNotNull"),
      struct = c("isNull", "isNotNull"),
      unknown = c("isNull", "isNotNull")
    )

    expression_ir_expression_fields <- function(value, required, optional = character(), label = "expression node") {
      if (!is.list(value) || is.object(value)) {
        stop(sprintf("%s must be an object", label), call. = FALSE)
      }
      fields <- names(value)
      if (
        is.null(fields) || anyNA(fields) || any(fields == "") || anyDuplicated(fields) ||
          !identical(sort(fields), sort(c(required, optional))) ||
          !all(required %in% fields)
      ) {
        stop(sprintf("%s has invalid fields", label), call. = FALSE)
      }
      value
    }

    expression_ir_expression_text <- function(value, label) {
      if (
        !is.character(value) || length(value) != 1L || is.na(value) || !validUTF8(value) ||
          nchar(value, type = "chars") > 65536L
      ) {
        stop(sprintf("%s must be bounded valid Unicode text", label), call. = FALSE)
      }
      value
    }

    expression_ir_expression_column <- function(value, label, allow_bound = FALSE) {
      optional <- if (allow_bound) c("position", "rawType", "type") else character()
      fields <- names(value)
      if (
        !is.list(value) || is.object(value) || is.null(fields) || anyNA(fields) || anyDuplicated(fields) ||
          !all(c("id", "name") %in% fields) || any(!fields %in% c("id", "name", optional))
      ) {
        stop(sprintf("%s must be a column reference with id and name", label), call. = FALSE)
      }
      identifier <- value$id
      if (!is.character(identifier) || length(identifier) != 1L || is.na(identifier) || !nzchar(identifier)) {
        stop(sprintf("%s.id must be a non-empty string", label), call. = FALSE)
      }
      name <- expression_ir_expression_text(value$name, paste0(label, ".name"))
      list(id = identifier, name = name)
    }

    expression_ir_expression_scalar <- function(value, label, allow_null = FALSE) {
      if (is.null(value)) {
        if (allow_null) return(list(value = NULL, type = "null"))
        stop(sprintf("%s must be text, a finite number, or a Boolean", label), call. = FALSE)
      }
      if (length(value) != 1L) stop(sprintf("%s must be a scalar value", label), call. = FALSE)
      if (is.character(value)) {
        if (is.na(value) || !validUTF8(value) || nchar(value, type = "chars") > 65536L) {
          stop(sprintf("%s must be bounded valid Unicode text", label), call. = FALSE)
        }
        return(list(value = value, type = "string"))
      }
      if (is.logical(value)) {
        if (is.na(value)) stop(sprintf("%s must not be missing", label), call. = FALSE)
        return(list(value = value, type = "boolean"))
      }
      if (is.numeric(value) && !is.object(value)) {
        if (!is.finite(value)) stop(sprintf("%s must be a finite number", label), call. = FALSE)
        if (value == 0 && identical(1 / value, -Inf)) {
          stop(sprintf("%s must not be negative zero", label), call. = FALSE)
        }
        if (value == floor(value) && abs(value) > 9007199254740991) {
          stop(sprintf("%s exceeds the exact integer range", label), call. = FALSE)
        }
        return(list(value = value, type = "number"))
      }
      stop(sprintf("%s must be text, a finite number, or a Boolean", label), call. = FALSE)
    }

    expression_ir_expression_literal_number <- function(node, label) {
      record <- expression_ir_expression_fields(node, c("kind", "value"), label = label)
      if (!identical(record$kind, "literal")) stop(sprintf("%s must be a numeric literal", label), call. = FALSE)
      value <- record$value
      if (
        (!is.numeric(value) && !is.integer(value)) || is.logical(value) || length(value) != 1L ||
          is.na(value) || !is.finite(value) || is.object(value)
      ) {
        stop(sprintf("%s must be a finite numeric literal", label), call. = FALSE)
      }
      if (value == 0 && identical(1 / value, -Inf)) {
        stop(sprintf("%s must not be negative zero", label), call. = FALSE)
      }
      if (value == floor(value) && abs(value) > 9007199254740991) {
        stop(sprintf("%s exceeds the exact integer range", label), call. = FALSE)
      }
      value
    }

    expression_ir_expression_predicate <- function(value, column_type, label) {
      if (!is.list(value) || is.object(value)) {
        stop(sprintf("%s must be an object", label), call. = FALSE)
      }
      record <- value
      fields <- names(record)
      if (
        is.null(fields) || anyNA(fields) || any(fields == "") || anyDuplicated(fields) ||
          !all(c("kind", "operator") %in% fields) ||
          any(!fields %in% c("kind", "operator", "value", "secondValue"))
      ) {
        stop(sprintf("%s has invalid fields", label), call. = FALSE)
      }
      if (!identical(record$kind, "predicate")) stop(sprintf("%s.kind must be predicate", label), call. = FALSE)
      operator <- record$operator
      if (
        !is.character(operator) || length(operator) != 1L || is.na(operator) ||
          !operator %in% openwrangler_predicate_operators ||
          !operator %in% expression_ir_expression_predicates[[column_type]]
      ) {
        stop(sprintf("%s.operator is not available for %s columns", label, column_type), call. = FALSE)
      }
      nullary <- operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
      has_value <- "value" %in% names(record)
      has_second <- "secondValue" %in% names(record)
      if (nullary) {
        if (has_value || has_second) stop(sprintf("%s with %s must not contain values", label, operator), call. = FALSE)
        return(list(kind = "predicate", operator = operator))
      }
      if (!has_value) stop(sprintf("%s requires value", label), call. = FALSE)
      normalized_value <- expression_ir_expression_scalar(record$value, paste0(label, ".value"))
      normalized <- list(kind = "predicate", operator = operator, value = normalized_value$value)
      if (identical(operator, "between")) {
        if (!has_second) stop(sprintf("%s requires secondValue", label), call. = FALSE)
        normalized$secondValue <- expression_ir_expression_scalar(record$secondValue, paste0(label, ".secondValue"))$value
      } else if (has_second) {
        stop(sprintf("%s only uses secondValue with between", label), call. = FALSE)
      }
      normalized
    }

    expression_ir_expression_compatible_type <- function(types, label) {
      concrete <- types[types != "null"]
      if (length(concrete) == 0L) stop(sprintf("%s requires at least one typed value", label), call. = FALSE)
      if (any(concrete != concrete[[1L]])) {
        stop(sprintf("%s must use one compatible result type", label), call. = FALSE)
      }
      concrete[[1L]]
    }

    expression_ir_expression_node <- function(value, label = "expression", allow_bound = FALSE) {
      state <- new.env(parent = emptyenv())
      state$nodes <- 0L
      visit <- function(node, node_label, depth) {
        state$nodes <- state$nodes + 1L
        if (state$nodes > 64L) stop("Expression may contain at most 64 nodes", call. = FALSE)
        if (depth > 16L) stop("Expression may be at most 16 levels deep", call. = FALSE)
        if (!is.list(node) || is.object(node)) {
          stop(sprintf("%s must be an expression object with a kind", node_label), call. = FALSE)
        }
        kind <- node$kind
        if (!is.character(kind) || length(kind) != 1L || is.na(kind)) {
          stop(sprintf("%s must be an expression object with a kind", node_label), call. = FALSE)
        }
        if (identical(kind, "column")) {
          record <- expression_ir_expression_fields(node, c("kind", "column", "columnType"), label = node_label)
          column <- expression_ir_expression_column(record$column, paste0(node_label, ".column"), allow_bound)
          column_type <- record$columnType
          if (
            !is.character(column_type) || length(column_type) != 1L || is.na(column_type) ||
              !column_type %in% expression_ir_expression_column_types
          ) {
            stop(sprintf("%s.columnType is not a supported column type", node_label), call. = FALSE)
          }
          mapped <- unname(expression_ir_expression_value_column_types[column_type])
          if (is.null(mapped) || is.na(mapped)) {
            stop(sprintf("%s column values must be numeric, text, or Boolean", node_label), call. = FALSE)
          }
          return(list(
            node = list(kind = "column", column = column, columnType = column_type),
            type = mapped
          ))
        }
        if (identical(kind, "literal")) {
          record <- expression_ir_expression_fields(node, c("kind", "value"), label = node_label)
          scalar <- expression_ir_expression_scalar(record$value, paste0(node_label, ".value"), allow_null = TRUE)
          return(list(node = list(kind = "literal", value = scalar$value), type = scalar$type))
        }
        if (identical(kind, "binary")) {
          record <- expression_ir_expression_fields(
            node,
            c("kind", "operator", "left", "right"),
            label = node_label
          )
          operator <- record$operator
          if (
            !is.character(operator) || length(operator) != 1L || is.na(operator) ||
              !operator %in% openwrangler_formula_operators
          ) {
            stop(sprintf("%s.operator is not supported", node_label), call. = FALSE)
          }
          left <- visit(record$left, paste0(node_label, ".left"), depth + 1L)
          right <- visit(record$right, paste0(node_label, ".right"), depth + 1L)
          if (!left$type %in% c("number", "null")) stop(sprintf("%s.left must be numeric", node_label), call. = FALSE)
          if (!right$type %in% c("number", "null")) stop(sprintf("%s.right must be numeric", node_label), call. = FALSE)
          return(list(
            node = list(kind = "binary", operator = operator, left = left$node, right = right$node),
            type = "number"
          ))
        }
        if (identical(kind, "call")) {
          record <- expression_ir_expression_fields(
            node,
            c("kind", "function", "arguments"),
            label = node_label
          )
          function_name <- record[["function"]]
          if (
            !is.character(function_name) || length(function_name) != 1L || is.na(function_name) ||
              !function_name %in% expression_ir_expression_call_functions
          ) {
            stop(sprintf("%s.function is not supported", node_label), call. = FALSE)
          }
          arguments <- record$arguments
          if (
            !is.list(arguments) || is.object(arguments) || !is.null(names(arguments)) ||
              length(arguments) < 1L || length(arguments) > 8L
          ) {
            stop(sprintf("%s.arguments must contain between 1 and 8 arguments", node_label), call. = FALSE)
          }
          visited <- lapply(seq_along(arguments), function(index) {
            visit(arguments[[index]], sprintf("%s.arguments[%d]", node_label, index), depth + 1L)
          })
          argument_types <- vapply(visited, `[[`, character(1L), "type", USE.NAMES = FALSE)
          normalized_arguments <- lapply(visited, `[[`, "node")
          require_types <- function(indices, allowed, description) {
            if (any(!argument_types[indices] %in% allowed)) {
              stop(sprintf("%s.%s %s", node_label, function_name, description), call. = FALSE)
            }
          }
          if (function_name %in% c("abs", "log", "sqrt")) {
            if (length(normalized_arguments) != 1L) {
              stop(sprintf("%s.%s requires exactly one argument", node_label, function_name), call. = FALSE)
            }
            require_types(1L, c("number", "null"), "requires a numeric argument")
            result_type <- "number"
          } else if (identical(function_name, "round")) {
            if (length(normalized_arguments) < 1L || length(normalized_arguments) > 2L) {
              stop(sprintf("%s.round requires one or two arguments", node_label), call. = FALSE)
            }
            require_types(1L, c("number", "null"), "requires a numeric argument")
            if (length(normalized_arguments) == 2L) {
              digits <- expression_ir_expression_literal_number(
                normalized_arguments[[2L]],
                sprintf("%s.arguments[2]", node_label)
              )
              if (digits != floor(digits) || digits < 0 || digits > 12) {
                stop(sprintf("%s.round digits must be a whole number from 0 to 12", node_label), call. = FALSE)
              }
              normalized_arguments[[2L]]$value <- as.integer(digits)
            }
            result_type <- "number"
          } else if (identical(function_name, "clip")) {
            if (length(normalized_arguments) != 3L) {
              stop(sprintf("%s.clip requires a value, a minimum, and a maximum", node_label), call. = FALSE)
            }
            require_types(1L, c("number", "null"), "requires a numeric value")
            minimum <- expression_ir_expression_literal_number(
              normalized_arguments[[2L]],
              sprintf("%s.arguments[2]", node_label)
            )
            maximum <- expression_ir_expression_literal_number(
              normalized_arguments[[3L]],
              sprintf("%s.arguments[3]", node_label)
            )
            if (minimum > maximum) {
              stop(sprintf("%s.clip minimum must not exceed its maximum", node_label), call. = FALSE)
            }
            result_type <- "number"
          } else if (identical(function_name, "coalesce")) {
            if (length(normalized_arguments) < 2L) {
              stop(sprintf("%s.coalesce requires at least two arguments", node_label), call. = FALSE)
            }
            result_type <- expression_ir_expression_compatible_type(
              argument_types,
              sprintf("%s.coalesce", node_label)
            )
          } else if (function_name %in% c("lower", "upper", "trim")) {
            if (length(normalized_arguments) != 1L) {
              stop(sprintf("%s.%s requires exactly one argument", node_label, function_name), call. = FALSE)
            }
            require_types(1L, c("string", "null"), "requires a text argument")
            result_type <- "string"
          } else if (identical(function_name, "length")) {
            if (length(normalized_arguments) != 1L) {
              stop(sprintf("%s.length requires exactly one argument", node_label), call. = FALSE)
            }
            require_types(1L, c("string", "null"), "requires a text argument")
            result_type <- "number"
          } else if (identical(function_name, "concat")) {
            if (length(normalized_arguments) < 2L) {
              stop(sprintf("%s.concat requires at least two arguments", node_label), call. = FALSE)
            }
            require_types(seq_along(normalized_arguments), c("string", "null"), "requires text arguments")
            result_type <- "string"
          } else {
            stop(sprintf("%s.function is not supported", node_label), call. = FALSE)
          }
          return(list(
            node = list(kind = "call", `function` = function_name, arguments = normalized_arguments),
            type = result_type
          ))
        }
        if (identical(kind, "condition")) {
          record <- expression_ir_expression_fields(
            node,
            c("kind", "column", "columnType", "predicate"),
            label = node_label
          )
          column <- expression_ir_expression_column(record$column, paste0(node_label, ".column"), allow_bound)
          column_type <- record$columnType
          if (
            !is.character(column_type) || length(column_type) != 1L || is.na(column_type) ||
              !column_type %in% expression_ir_expression_column_types
          ) {
            stop(sprintf("%s.columnType is not a supported column type", node_label), call. = FALSE)
          }
          predicate <- expression_ir_expression_predicate(
            record$predicate,
            column_type,
            paste0(node_label, ".predicate")
          )
          return(list(
            node = list(kind = "condition", column = column, columnType = column_type, predicate = predicate),
            type = "boolean"
          ))
        }
        if (identical(kind, "logic")) {
          record <- expression_ir_expression_fields(
            node,
            c("kind", "operator", "operands"),
            label = node_label
          )
          operator <- record$operator
          if (
            !is.character(operator) || length(operator) != 1L || is.na(operator) ||
              !operator %in% c("and", "or", "not")
          ) {
            stop(sprintf("%s.operator must be and, or, or not", node_label), call. = FALSE)
          }
          operands <- record$operands
          if (
            !is.list(operands) || is.object(operands) || !is.null(names(operands)) ||
              length(operands) < 1L || length(operands) > 8L
          ) {
            stop(sprintf("%s.operands must contain between 1 and 8 operands", node_label), call. = FALSE)
          }
          if (identical(operator, "not") && length(operands) != 1L) {
            stop(sprintf("%s.not requires exactly one operand", node_label), call. = FALSE)
          }
          if (!identical(operator, "not") && length(operands) < 2L) {
            stop(sprintf("%s.%s requires at least two operands", node_label, operator), call. = FALSE)
          }
          visited <- lapply(seq_along(operands), function(index) {
            visit(operands[[index]], sprintf("%s.operands[%d]", node_label, index), depth + 1L)
          })
          if (any(!vapply(visited, `[[`, character(1L), "type", USE.NAMES = FALSE) %in% c("boolean", "null"))) {
            stop(sprintf("%s.operands must be Boolean", node_label), call. = FALSE)
          }
          return(list(
            node = list(
              kind = "logic",
              operator = operator,
              operands = lapply(visited, `[[`, "node")
            ),
            type = "boolean"
          ))
        }
        if (identical(kind, "case")) {
          record <- expression_ir_expression_fields(
            node,
            c("kind", "branches", "otherwise"),
            label = node_label
          )
          branches <- record$branches
          if (
            !is.list(branches) || is.object(branches) || !is.null(names(branches)) ||
              length(branches) < 1L || length(branches) > 16L
          ) {
            stop(sprintf("%s.branches must contain between 1 and 16 branches", node_label), call. = FALSE)
          }
          normalized_branches <- lapply(seq_along(branches), function(index) {
            branch_label <- sprintf("%s.branches[%d]", node_label, index)
            branch <- expression_ir_expression_fields(branches[[index]], c("when", "then"), label = branch_label)
            when <- visit(branch$when, paste0(branch_label, ".when"), depth + 1L)
            if (!when$type %in% c("boolean", "null")) {
              stop(sprintf("%s.when must be Boolean", branch_label), call. = FALSE)
            }
            then <- visit(branch$then, paste0(branch_label, ".then"), depth + 1L)
            list(when = when$node, then = then$node, type = then$type)
          })
          otherwise <- visit(record$otherwise, paste0(node_label, ".otherwise"), depth + 1L)
          branch_types <- c(
            vapply(normalized_branches, `[[`, character(1L), "type", USE.NAMES = FALSE),
            otherwise$type
          )
          result_type <- expression_ir_expression_compatible_type(
            branch_types,
            sprintf("%s.case", node_label)
          )
          return(list(
            node = list(
              kind = "case",
              branches = lapply(normalized_branches, function(branch) list(when = branch$when, then = branch$then)),
              otherwise = otherwise$node
            ),
            type = result_type
          ))
        }
        stop(sprintf("%s uses unsupported expression kind: %s", node_label, kind), call. = FALSE)
      }
      visit(value, label, 0L)
    }

    expression_ir_expression <- function(params) {
      record <- expression_ir_expression_fields(
        params,
        c("newColumn", "resultType", "expression"),
        label = "expression.params"
      )
      new_column <- expression_ir_expression_text(record$newColumn, "expression.newColumn")
      if (!nzchar(new_column)) stop("expression.newColumn must not be empty", call. = FALSE)
      result_type <- record$resultType
      if (!is.character(result_type) || length(result_type) != 1L || !result_type %in% c("float", "string", "boolean")) {
        stop("expression.resultType must be float, string, or boolean", call. = FALSE)
      }
      evaluated <- expression_ir_expression_node(record$expression, "expression.expression")
      expected <- if (identical(result_type, "float")) "number" else result_type
      if (!identical(evaluated$type, expected)) {
        stop(
          sprintf("expression type %s does not match resultType %s", evaluated$type, result_type),
          call. = FALSE
        )
      }
      list(
        kind = "expression",
        version = expression_ir_version,
        output = new_column,
        resultType = result_type,
        expression = evaluated$node
      )
    }
  }, envir)
  invisible(NULL)
}
