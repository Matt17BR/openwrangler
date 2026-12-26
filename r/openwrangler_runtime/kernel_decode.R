# Transform step decoding attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_decode_attach <- function(envir) {
  evalq({
  decode_bulk_column_references <- function(params, kind, limits) {
    has_column <- "column" %in% names(params)
    has_columns <- "columns" %in% names(params)
    if (has_column == has_columns) {
      abort("invalid_request", sprintf("request.payload.step.params must contain exactly one of column or columns for %s", kind))
    }
    if (has_column) {
      return(list(decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )))
    }
    columns <- params$columns
    maximum <- min(as.integer(limits$columns), 64L)
    if (
      !is.list(columns) ||
        is.object(columns) ||
        !is.null(names(columns)) ||
        length(columns) < 1L ||
        length(columns) > maximum
    ) {
      abort("invalid_request", sprintf("request.payload.step.params.columns must contain between 1 and %d columns", maximum))
    }
    columns <- lapply(seq_along(columns), function(index) {
      decode_column_reference(
        columns[[index]],
        sprintf("request.payload.step.params.columns[%d]", index),
        limits$columnIdBytes
      )
    })
    ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (anyDuplicated(ids)) {
      abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
    }
    columns
  }

  decode_fill_missing_replacement <- function(value, limits, target_columns) {
    target_ids <- vapply(target_columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
    replacement <- exact_record(
      value,
      "kind",
      "request.payload.step.params.replacement",
      optional_fields = c("value", "columns", "direction", "orderBy", "maxGap", "statistic", "keys", "coordinate")
    )
    kind <- bounded_text(
      replacement$kind,
      "request.payload.step.params.replacement.kind",
      24L
    )
    supported <- c(
      "mean",
      "median",
      "mostFrequent",
      "fallbackColumns",
      "directional",
      "groupedStatistic",
      "linearInterpolation",
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "date",
      "datetime"
    )
    if (!kind %in% supported) {
      abort("invalid_request", "request.payload.step.params.replacement.kind is unsupported")
    }
    if (kind %in% c("mean", "median", "mostFrequent")) {
      if (!identical(names(replacement), "kind")) {
        abort("invalid_request", "a calculated replacement may not contain a value or fallback columns")
      }
      return(list(kind = kind))
    }
    if (identical(kind, "fallbackColumns")) {
      if (!setequal(names(replacement), c("kind", "columns"))) {
        abort("invalid_request", "a fallback-column replacement requires exactly kind and columns")
      }
      columns <- replacement$columns
      if (
        !is.list(columns) ||
          is.object(columns) ||
          !is.null(names(columns)) ||
          length(columns) == 0L ||
          length(columns) > limits$fillFallbackColumns
      ) {
        abort("invalid_request", "fallback columns must be a bounded non-empty array")
      }
      columns <- lapply(seq_along(columns), function(index) {
        decode_column_reference(
          columns[[index]],
          sprintf("request.payload.step.params.replacement.columns[%d]", index),
          limits$columnIdBytes
        )
      })
      ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(ids)) abort("invalid_request", "fallback columns contain a repeated column identity")
      if (any(target_ids %in% ids)) abort("invalid_request", "a fill target cannot also be a fallback column")
      return(list(kind = kind, columns = columns))
    }
    if (identical(kind, "directional")) {
      required <- c("kind", "direction", "orderBy")
      optional <- "maxGap"
      if (!all(required %in% names(replacement)) || any(!names(replacement) %in% c(required, optional))) {
        abort("invalid_request", "a directional replacement requires kind, direction, and orderBy")
      }
      direction <- bounded_text(
        replacement$direction,
        "request.payload.step.params.replacement.direction",
        16L
      )
      if (!direction %in% c("forward", "backward")) {
        abort("invalid_request", "a directional replacement must specify forward or backward")
      }
      order_by <- decode_sort_rules(replacement$orderBy, limits)
      if (length(order_by) == 0L) {
        abort("invalid_request", "a directional replacement requires at least one ordering column")
      }
      order_ids <- vapply(order_by, function(rule) rule$column$id, character(1L), USE.NAMES = FALSE)
      if (any(target_ids %in% order_ids)) {
        abort("invalid_request", "a fill target cannot also be a directional ordering column")
      }
      max_gap <- NULL
      if ("maxGap" %in% names(replacement)) {
        max_gap <- whole_number(
          replacement$maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximum_fill_directional_gap
        )
        if (max_gap < 1) {
          abort("invalid_request", "request.payload.step.params.replacement.maxGap must be positive")
        }
        max_gap <- as.integer(max_gap)
      }
      result <- list(kind = kind, direction = direction, orderBy = order_by)
      if (!is.null(max_gap)) result$maxGap <- max_gap
      return(result)
    }
    if (identical(kind, "groupedStatistic")) {
      if (!setequal(names(replacement), c("kind", "statistic", "keys"))) {
        abort("invalid_request", "a grouped-statistic replacement requires exactly kind, statistic, and keys")
      }
      statistic <- bounded_text(
        replacement$statistic,
        "request.payload.step.params.replacement.statistic",
        16L
      )
      if (!statistic %in% c("median", "mean", "mostFrequent")) {
        abort("invalid_request", "a grouped-statistic replacement contains an unsupported statistic")
      }
      keys <- replacement$keys
      if (
        !is.list(keys) ||
          is.object(keys) ||
          !is.null(names(keys)) ||
          length(keys) == 0L ||
          length(keys) > limits$columns
      ) {
        abort("invalid_request", "grouping columns must be a bounded non-empty array")
      }
      keys <- lapply(seq_along(keys), function(index) {
        decode_column_reference(
          keys[[index]],
          sprintf("request.payload.step.params.replacement.keys[%d]", index),
          limits$columnIdBytes
        )
      })
      ids <- vapply(keys, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(ids)) abort("invalid_request", "grouping columns contain a repeated column identity")
      if (any(target_ids %in% ids)) abort("invalid_request", "a fill target cannot also be a grouping column")
      return(list(kind = kind, statistic = statistic, keys = keys))
    }
    if (identical(kind, "linearInterpolation")) {
      required <- c("kind", "coordinate")
      optional <- "maxGap"
      if (!all(required %in% names(replacement)) || any(!names(replacement) %in% c(required, optional))) {
        abort("invalid_request", "linear interpolation requires kind and one coordinate column")
      }
      coordinate <- decode_column_reference(
        replacement$coordinate,
        "request.payload.step.params.replacement.coordinate",
        limits$columnIdBytes
      )
      if (coordinate$id %in% target_ids) {
        abort("invalid_request", "a fill target cannot also be the interpolation coordinate")
      }
      max_gap <- NULL
      if ("maxGap" %in% names(replacement)) {
        max_gap <- whole_number(
          replacement$maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximum_fill_directional_gap
        )
        if (max_gap < 1) {
          abort("invalid_request", "request.payload.step.params.replacement.maxGap must be positive")
        }
        max_gap <- as.integer(max_gap)
      }
      result <- list(kind = kind, coordinate = coordinate)
      if (!is.null(max_gap)) result$maxGap <- max_gap
      return(result)
    }
    if (!"value" %in% names(replacement)) {
      abort("invalid_request", "a typed replacement requires a value")
    }
    if (!setequal(names(replacement), c("kind", "value"))) {
      abort("invalid_request", "a typed replacement may contain only kind and value")
    }
    if (identical(kind, "boolean")) {
      if (!is.logical(replacement$value) || length(replacement$value) != 1L || is.na(replacement$value)) {
        abort("invalid_request", "a boolean replacement value must be true or false")
      }
      return(list(kind = kind, value = replacement$value))
    }
    maximum <- switch(kind, string = 8192L, integer = 40L, float = 64L, decimal = 128L, date = 10L, datetime = 64L)
    text <- bounded_text(
      replacement$value,
      "request.payload.step.params.replacement.value",
      maximum
    )
    pattern <- switch(
      kind,
      integer = "^-?(?:0|[1-9][0-9]*)\\z",
      float = "^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\\z",
      decimal = "^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\\z",
      date = "^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z",
      NULL
    )
    if (!is.null(pattern) && !grepl(pattern, text, perl = TRUE)) {
      abort("invalid_request", "the replacement value is not canonical")
    }
    if (identical(kind, "datetime") && nchar(text, type = "chars") < 16L) {
      abort("invalid_request", "the datetime replacement value is too short")
    }
    list(kind = kind, value = text)
  }

  decode_transform_step <- function(value, limits, parse_finite_number) {
    step <- exact_record(value, c("id", "kind", "params"), "request.payload.step")
    step_id <- bounded_text(step$id, "request.payload.step.id", maximum_step_id_bytes)
    if (identical(step_id, "")) abort("invalid_request", "request.payload.step.id may not be empty")
    kind <- bounded_text(step$kind, "request.payload.step.kind", 64L)
    if (!kind %in% openwrangler_operation_kinds) {
      abort("invalid_request", "Unsupported transformation operation")
    }
    if (identical(kind, "customCode")) {
      recoverable_decode <- function(expression) tryCatch(
        expression,
        openwrangler_r_kernel_error = function(error) {
          if (!identical(error$code, "invalid_request")) stop(error)
          abort("invalid_request", conditionMessage(error), TRUE)
        }
      )
      params <- recoverable_decode(
        exact_record(step$params, "code", "request.payload.step.params")
      )
      code <- recoverable_decode(bounded_text(
        params$code,
        "request.payload.step.params.code",
        maximum_custom_code_bytes
      ))
      if (any(as.integer(charToRaw(code)) == 0L)) {
        abort("invalid_request", "Native R Custom Code cannot contain U+0000", TRUE)
      }
      parsed <- tryCatch(
        parse(text = code, keep.source = FALSE),
        error = function(error) {
          abort(
            "invalid_request",
            paste0(
              "Native R Custom Code could not be parsed: ",
              diagnostic_message(error, "invalid R syntax")
            ),
            TRUE
          )
        }
      )
      if (length(parsed) == 0L) {
        abort(
          "invalid_request",
          "Native R Custom Code must contain an executable expression, not only whitespace or comments",
          TRUE
        )
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(code = code),
        parsed = parsed
      ))
    }
    if (identical(kind, "byExample")) {
      return(decode_by_example_params(step$params, step_id, limits))
    }
    if (identical(kind, "expression")) {
      params <- exact_record(
        step$params,
        c("newColumn", "resultType", "expression"),
        "request.payload.step.params"
      )
      new_column <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(new_column, "")) abort("invalid_request", "Expression requires a non-empty output name")
      result_type <- bounded_text(params$resultType, "request.payload.step.params.resultType", 16L)
      if (!result_type %in% c("float", "string", "boolean")) {
        abort("invalid_request", "Expression result type is unsupported")
      }
      clause <- tryCatch(
        expression_ir_expression(list(newColumn = new_column, resultType = result_type, expression = params$expression)),
        error = function(error) abort("invalid_request", conditionMessage(error), TRUE)
      )
      validate_expression_transport <- function(node, label) {
        kind <- node$kind
        if (identical(kind, "literal")) {
          if (is.character(node$value)) {
            node$value <- bounded_text(node$value, paste0(label, ".value"), limits$textBytes)
          }
          return(node)
        }
        if (kind %in% c("column", "condition")) {
          node$column <- decode_column_reference(
            node$column,
            paste0(label, ".column"),
            limits$columnIdBytes
          )
          if (identical(kind, "condition")) {
            for (key in c("value", "secondValue")) {
              if (key %in% names(node$predicate) && is.character(node$predicate[[key]])) {
                node$predicate[[key]] <- bounded_text(
                  node$predicate[[key]],
                  paste0(label, ".predicate.", key),
                  limits$textBytes
                )
              }
            }
          }
          return(node)
        }
        if (identical(kind, "binary")) {
          node$left <- validate_expression_transport(node$left, paste0(label, ".left"))
          node$right <- validate_expression_transport(node$right, paste0(label, ".right"))
          return(node)
        }
        if (identical(kind, "call")) {
          node$arguments <- lapply(seq_along(node$arguments), function(index) {
            validate_expression_transport(node$arguments[[index]], sprintf("%s.arguments[%d]", label, index))
          })
          return(node)
        }
        if (identical(kind, "logic")) {
          node$operands <- lapply(seq_along(node$operands), function(index) {
            validate_expression_transport(node$operands[[index]], sprintf("%s.operands[%d]", label, index))
          })
          return(node)
        }
        if (identical(kind, "case")) {
          node$branches <- lapply(seq_along(node$branches), function(index) {
            branch_label <- sprintf("%s.branches[%d]", label, index)
            branch <- node$branches[[index]]
            list(
              when = validate_expression_transport(branch$when, paste0(branch_label, ".when")),
              then = validate_expression_transport(branch$then, paste0(branch_label, ".then"))
            )
          })
          node$otherwise <- validate_expression_transport(node$otherwise, paste0(label, ".otherwise"))
          return(node)
        }
        node
      }
      expression <- validate_expression_transport(
        clause$expression,
        "request.payload.step.params.expression"
      )
      return(list(
        id = step_id,
        kind = kind,
        params = list(newColumn = new_column, resultType = result_type, expression = expression),
        outputId = bounded_text(paste0("c:step:", step_id, ":0"), "expression output identity", limits$columnIdBytes)
      ))
    }
    if (identical(kind, "sortRows")) {
      params <- exact_record(step$params, "rules", "request.payload.step.params")
      rules <- decode_sort_rules(params$rules, limits)
      if (length(rules) == 0L) {
        abort("invalid_request", "request.payload.step.params.rules must not be empty")
      }
      return(list(id = step_id, kind = kind, params = list(rules = rules)))
    }
    if (identical(kind, "filterRows")) {
      params <- exact_record(step$params, "filterModel", "request.payload.step.params")
      model <- exact_record(
        params$filterModel,
        c("filters", "sort"),
        "request.payload.step.params.filterModel",
        optional_fields = "logic"
      )
      view <- list(filters = model$filters, sorts = model$sort)
      if ("logic" %in% names(model)) view["logic"] <- model["logic"]
      decoded <- decode_view(view, limits)
      filter_ids <- vapply(decoded$filters, function(filter) filter$column$id, character(1L), USE.NAMES = FALSE)
      if (anyDuplicated(filter_ids)) {
        abort("invalid_request", "request.payload.step.params.filterModel.filters repeats a column identity")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(filterModel = list(
          logic = if ("logic" %in% names(decoded)) decoded$logic else "and",
          filters = decoded$filters,
          sort = decoded$sorts
        ))
      ))
    }
    if (identical(kind, "conditionalColumn")) {
      params <- exact_record(step$params,
        c("column", "columnType", "predicate", "newColumn", "resultType", "trueValue", "falseValue", "missingValue"),
        "request.payload.step.params")
      decoded <- decode_view(list(filters = list(list(column = params$column, type = params$columnType,
        predicates = list(params$predicate))), sorts = list()), limits)$filters[[1L]]
      params$column <- decoded$column
      params$columnType <- decoded$type
      params$predicate <- decoded$predicates[[1L]]
      params$newColumn <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(params$newColumn, "")) abort("invalid_request", "Conditional Column requires a non-empty output name")
      params$resultType <- bounded_text(params$resultType, "request.payload.step.params.resultType", 16L)
      if (!params$resultType %in% c("string", "boolean")) abort("invalid_request", "Conditional Column result type is unsupported")
      for (arm in c("trueValue", "falseValue", "missingValue")) {
        value <- params[[arm]]
        if (is.null(value)) next
        if (identical(params$resultType, "string")) {
          params[arm] <- list(bounded_text(value, paste0("request.payload.step.params.", arm), limits$textBytes))
        } else if (!is.logical(value) || length(value) != 1L || is.na(value) || !is.null(attributes(value))) {
          abort("invalid_request", "Conditional Column Boolean arms must be true, false or null")
        }
      }
      return(list(id = step_id, kind = kind, params = params,
        outputId = bounded_text(paste0("c:step:", step_id, ":0"), "conditional output identity", limits$columnIdBytes)))
    }
    if (kind %in% c("dropMissingRows", "dropDuplicates")) {
      optional_fields <- if (identical(kind, "dropMissingRows")) c("columns", "how") else c("columns", "keep")
      params <- exact_record(
        step$params,
        character(),
        "request.payload.step.params",
        optional_fields = optional_fields
      )
      columns <- if ("columns" %in% names(params)) params$columns else NULL
      allow_empty <- identical(kind, "dropMissingRows")
      if (
        !is.null(columns) && (
          !is.list(columns) ||
            is.object(columns) ||
            !is.null(names(columns)) ||
            (!allow_empty && length(columns) == 0L) ||
            length(columns) > limits$columns
        )
      ) {
        qualifier <- if (allow_empty) "a bounded array" else "a bounded non-empty array when supplied"
        abort("invalid_request", sprintf("request.payload.step.params.columns must be %s", qualifier))
      }
      if (!is.null(columns)) {
        columns <- lapply(seq_along(columns), function(index) {
          decode_column_reference(
            columns[[index]],
            sprintf("request.payload.step.params.columns[%d]", index),
            limits$columnIdBytes
          )
        })
      }
      column_ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (length(column_ids) > 0L && anyDuplicated(column_ids)) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      if (identical(kind, "dropMissingRows")) {
        how <- if ("how" %in% names(params)) bounded_text(params$how, "request.payload.step.params.how", 8L) else "any"
        if (!how %in% c("any", "all")) {
          abort("invalid_request", "request.payload.step.params.how must be any or all")
        }
        return(list(id = step_id, kind = kind, params = list(columns = columns, how = how)))
      }
      keep <- if ("keep" %in% names(params)) bounded_text(params$keep, "request.payload.step.params.keep", 8L) else "first"
      if (!keep %in% c("first", "last", "none")) {
        abort("invalid_request", "request.payload.step.params.keep must be first, last, or none")
      }
      return(list(id = step_id, kind = kind, params = list(columns = columns, keep = keep)))
    }
    if (identical(kind, "fillMissingValues")) {
      params <- exact_record(
        step$params,
        "replacement",
        "request.payload.step.params",
        optional_fields = c("column", "columns")
      )
      columns <- decode_bulk_column_references(params, kind, limits)
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          columns = columns,
          replacement = decode_fill_missing_replacement(params$replacement, limits, columns)
        )
      ))
    }
    if (kind %in% c("extractStructFields", "explodeList")) {
      params <- exact_record(step$params, if (kind == "explodeList") "column" else c("column", "fields"), "request.payload.step.params")
      column <- decode_column_reference(params$column, "request.payload.step.params.column", limits$columnIdBytes)
      if (kind == "explodeList") return(list(id = step_id, kind = kind, params = list(column = column)))
      if (!is.list(params$fields) || length(params$fields) < 1L || length(params$fields) > 64L) abort("invalid_request", "Extract Struct Fields requires 1 through 64 fields")
      fields <- lapply(seq_along(params$fields), function(index) {
        field <- exact_record(.subset2(params$fields, index), c("field", "newColumn"), "extracted field")
        list(field = bounded_text(field$field, "extracted field name", maximum_variable_name_bytes),
          newColumn = bounded_text(field$newColumn, "extracted output name", maximum_variable_name_bytes))
      })
      if (any(vapply(fields, function(field) field$field == "" || field$newColumn == "", logical(1L)))) abort("invalid_request", "Extract Struct Fields requires nonempty names")
      return(list(id = step_id, kind = kind, params = list(column = column, fields = fields),
        outputIds = vapply(seq_along(fields), function(index) bounded_text(paste0("c:step:", step_id, ":", index - 1L), "extracted output identity", limits$columnIdBytes), character(1L))))
    }
    if (kind %in% c("renameColumn", "cloneColumn")) {
      params <- exact_record(step$params, c("column", "newName"), "request.payload.step.params")
      new_name <- bounded_text(params$newName, "request.payload.step.params.newName", maximum_variable_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid_request", "request.payload.step.params.newName may not be empty")
      }
      decoded <- list(
        id = step_id,
        kind = kind,
        params = list(
          column = decode_column_reference(
            params$column,
            "request.payload.step.params.column",
            limits$columnIdBytes
          ),
          newName = new_name
        )
      )
      if (identical(kind, "cloneColumn")) {
        decoded$outputId <- bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R clone column identity",
          limits$columnIdBytes
        )
      }
      return(decoded)
    }
    if (identical(kind, "textLength")) {
      params <- exact_record(step$params, c("column", "newColumn"), "request.payload.step.params")
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (identical(new_column, "")) {
        abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          column = decode_column_reference(
            params$column,
            "request.payload.step.params.column",
            limits$columnIdBytes
          ),
          newColumn = new_column
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R text-length column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (identical(kind, "oneHotEncode")) {
      params <- exact_record(
        step$params,
        "columns",
        "request.payload.step.params",
        optional_fields = c("prefixSeparator", "dropOriginal")
      )
      columns <- params$columns
      if (
        !is.list(columns) ||
          is.object(columns) ||
          !is.null(names(columns)) ||
          length(columns) == 0L ||
          length(columns) > limits$columns
      ) {
        abort("invalid_request", "request.payload.step.params.columns must be a bounded non-empty array")
      }
      columns <- lapply(seq_along(columns), function(index) {
        decode_column_reference(
          columns[[index]],
          sprintf("request.payload.step.params.columns[%d]", index),
          limits$columnIdBytes
        )
      })
      column_ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(column_ids)) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      prefix_separator <- if ("prefixSeparator" %in% names(params)) {
        bounded_text(
          params$prefixSeparator,
          "request.payload.step.params.prefixSeparator",
          limits$textBytes
        )
      } else {
        "_"
      }
      drop_original <- if ("dropOriginal" %in% names(params)) params$dropOriginal else TRUE
      if (!is.logical(drop_original) || length(drop_original) != 1L || is.na(drop_original)) {
        abort("invalid_request", "request.payload.step.params.dropOriginal must be true or false")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          columns = columns,
          prefixSeparator = prefix_separator,
          dropOriginal = drop_original
        )
      ))
    }
    if (identical(kind, "multiLabelBinarize")) {
      params <- exact_record(
        step$params,
        c("column", "delimiter"),
        "request.payload.step.params",
        optional_fields = c("prefix", "dropOriginal")
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      delimiter <- bounded_text(
        params$delimiter,
        "request.payload.step.params.delimiter",
        limits$textBytes
      )
      if (identical(delimiter, "")) {
        abort("invalid_request", "request.payload.step.params.delimiter must be a non-empty string")
      }
      prefix <- if ("prefix" %in% names(params)) {
        bounded_text(params$prefix, "request.payload.step.params.prefix", limits$textBytes)
      } else {
        paste0(column$name, "_")
      }
      drop_original <- if ("dropOriginal" %in% names(params)) params$dropOriginal else FALSE
      if (!is.logical(drop_original) || length(drop_original) != 1L || is.na(drop_original)) {
        abort("invalid_request", "request.payload.step.params.dropOriginal must be true or false")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          column = column,
          delimiter = delimiter,
          prefix = prefix,
          dropOriginal = drop_original
        )
      ))
    }
    if (identical(kind, "formula")) {
      if (!is.list(step$params) || is.object(step$params) || is.null(names(step$params))) {
        abort("invalid_request", "request.payload.step.params has invalid fields")
      }
      decode_formula_value <- function(value_operand, label) {
        if (is.character(value_operand)) {
          if (
            is.object(value_operand) || length(value_operand) != 1L || is.na(value_operand) ||
              nchar(value_operand, type = "bytes") - as.integer(startsWith(value_operand, "-")) > maximum_formula_integer_digits ||
              !grepl("\\A(?:0|-?[1-9][0-9]*)\\z", value_operand, perl = TRUE)
          ) {
            abort("invalid_request", paste0(label, " must be finite canonical integer text"))
          }
          parse_finite_number(value_operand, label)
          value_operand
        } else if (
          length(value_operand) != 1L ||
            !is.numeric(value_operand) ||
            is.na(value_operand) ||
            !is.finite(value_operand)
        ) {
          abort("invalid_request", paste0(label, " must be finite"))
        } else {
          value_operand
        }
      }
      decode_formula_operator <- function(operator_value, label) {
        operator_value <- bounded_text(operator_value, label, 16L)
        tryCatch(
          expression_ir_formula_operator(operator_value, label),
          error = function(error) abort("invalid_request", paste0(label, " is unsupported"))
        )
      }
      if ("terms" %in% names(step$params)) {
        params <- exact_record(
          step$params,
          c("leftColumn", "newColumn", "terms"),
          "request.payload.step.params"
        )
        terms <- params$terms
        if (
          !is.list(terms) || is.object(terms) || !is.null(names(terms)) ||
            length(terms) < 1L || length(terms) > maximum_formula_terms
        ) {
          abort(
            "invalid_request",
            sprintf("request.payload.step.params.terms must contain 1 to %d terms", maximum_formula_terms)
          )
        }
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
        decoded_terms <- lapply(seq_along(terms), function(index) {
          label <- sprintf("request.payload.step.params.terms[[%d]]", index)
          term <- exact_record(
            terms[[index]],
            "operator",
            label,
            optional_fields = c("rightColumn", "value")
          )
          operator <- decode_formula_operator(term$operator, paste0(label, ".operator"))
          has_right_column <- "rightColumn" %in% names(term)
          has_value <- "value" %in% names(term)
          if (identical(has_right_column, has_value)) {
            abort("invalid_request", paste0(label, " requires exactly one rightColumn or value"))
          }
          if (has_right_column) {
            list(
              operator = operator,
              rightColumn = decode_column_reference(
                term$rightColumn,
                paste0(label, ".rightColumn"),
                limits$columnIdBytes
              ),
              value = NULL
            )
          } else {
            list(
              operator = operator,
              rightColumn = NULL,
              value = decode_formula_value(term$value, paste0(label, ".value"))
            )
          }
        })
        return(list(
          id = step_id,
          kind = kind,
          params = list(
            leftColumn = decode_column_reference(
              params$leftColumn,
              "request.payload.step.params.leftColumn",
              limits$columnIdBytes
            ),
            newColumn = new_column,
            terms = decoded_terms
          ),
          outputId = bounded_text(
            paste0("c:step:", step_id, ":0"),
            "the derived R formula column identity",
            limits$columnIdBytes
          )
        ))
      }
      params <- exact_record(
        step$params,
        c("leftColumn", "operator", "newColumn"),
        "request.payload.step.params",
        optional_fields = c("rightColumn", "value")
      )
      has_right_column <- "rightColumn" %in% names(params)
      has_value <- "value" %in% names(params)
      if (identical(has_right_column, has_value)) {
        abort("invalid_request", "request.payload.step.params requires exactly one rightColumn or value")
      }
      operator <- decode_formula_operator(params$operator, "request.payload.step.params.operator")
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (identical(new_column, "")) {
        abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      }
      value_operand <- NULL
      right_column <- NULL
      if (has_right_column) {
        right_column <- decode_column_reference(
          params$rightColumn,
          "request.payload.step.params.rightColumn",
          limits$columnIdBytes
        )
      } else {
        value_operand <- decode_formula_value(params$value, "request.payload.step.params.value")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          leftColumn = decode_column_reference(
            params$leftColumn,
            "request.payload.step.params.leftColumn",
            limits$columnIdBytes
          ),
          operator = operator,
          newColumn = new_column,
          rightColumn = right_column,
          value = value_operand
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R formula column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (kind %in% c("lowerText", "upperText", "capitalizeText")) {
      params <- exact_record(
        step$params,
        character(),
        "request.payload.step.params",
        optional_fields = c("column", "columns", "newColumn")
      )
      columns <- decode_bulk_column_references(params, kind, limits)
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        if (length(columns) != 1L) {
          abort("invalid_request", "request.payload.step.params.newColumn is only allowed when one column is selected")
        }
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      in_place <- length(columns) != 1L || is.null(new_column) || identical(new_column, columns[[1L]]$name)
      return(list(
        id = step_id,
        kind = kind,
        params = list(columns = columns, newColumn = new_column),
        outputId = if (in_place) {
          if (length(columns) == 1L) columns[[1L]]$id else NULL
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            sprintf(
              "the derived R %s column identity",
              switch(kind, lowerText = "lowercase", upperText = "uppercase", capitalizeText = "capitalized")
            ),
            limits$columnIdBytes
          )
        }
      ))
    }
    if (identical(kind, "stripText")) {
      params <- exact_record(
        step$params,
        character(),
        "request.payload.step.params",
        optional_fields = c("column", "columns", "characters", "newColumn")
      )
      columns <- decode_bulk_column_references(params, kind, limits)
      characters <- NULL
      if ("characters" %in% names(params) && !is.null(params$characters)) {
        characters <- bounded_text(params$characters, "request.payload.step.params.characters", 8192L)
        if (identical(characters, "")) {
          abort("invalid_request", "request.payload.step.params.characters must be a non-empty string or null")
        }
      }
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        if (length(columns) != 1L) {
          abort("invalid_request", "request.payload.step.params.newColumn is only allowed when one column is selected")
        }
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      in_place <- length(columns) != 1L || is.null(new_column) || identical(new_column, columns[[1L]]$name)
      return(list(
        id = step_id,
        kind = kind,
        params = list(columns = columns, characters = characters, newColumn = new_column),
        outputId = if (in_place) {
          if (length(columns) == 1L) columns[[1L]]$id else NULL
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            "the derived R stripped-text column identity",
            limits$columnIdBytes
          )
        }
      ))
    }
    if (identical(kind, "splitText")) {
      params <- exact_record(
        step$params,
        c("column", "delimiter", "index", "newColumn"),
        "request.payload.step.params"
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      delimiter <- bounded_text(params$delimiter, "request.payload.step.params.delimiter", 8192L)
      if (identical(delimiter, "")) {
        abort("invalid_request", "request.payload.step.params.delimiter must be a non-empty string")
      }
      index <- whole_number(params$index, "request.payload.step.params.index", maximum_revision)
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (identical(new_column, "") || identical(new_column, column$name)) {
        abort("invalid_request", "request.payload.step.params.newColumn must name a new output column")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          column = column,
          delimiter = delimiter,
          index = index,
          newColumn = new_column
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R split-text column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (identical(kind, "splitTextColumns")) {
      params <- exact_record(
        step$params,
        c("column", "delimiter", "newColumns"),
        "request.payload.step.params"
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      delimiter <- bounded_text(params$delimiter, "request.payload.step.params.delimiter", 8192L)
      if (identical(delimiter, "")) {
        abort("invalid_request", "request.payload.step.params.delimiter must be a non-empty literal string")
      }
      new_columns <- params$newColumns
      if (
        !is.list(new_columns) || is.object(new_columns) || !is.null(names(new_columns)) ||
          length(new_columns) < 2L || length(new_columns) > 64L
      ) {
        abort("invalid_request", "request.payload.step.params.newColumns must contain 2 to 64 names")
      }
      new_columns <- vapply(seq_along(new_columns), function(index) {
        name <- bounded_text(
          new_columns[[index]],
          sprintf("request.payload.step.params.newColumns[%d]", index),
          maximum_variable_name_bytes
        )
        if (identical(name, "")) abort("invalid_request", "splitTextColumns output names may not be empty")
        name
      }, character(1L), USE.NAMES = FALSE)
      if (anyDuplicated(new_columns)) abort("invalid_request", "splitTextColumns output names must be unique")
      output_ids <- vapply(seq_along(new_columns), function(index) {
        bounded_text(
          paste0("c:step:", step_id, ":", index - 1L),
          sprintf("the derived R split-text column identity %d", index),
          limits$columnIdBytes
        )
      }, character(1L), USE.NAMES = FALSE)
      return(list(
        id = step_id,
        kind = kind,
        params = list(column = column, delimiter = delimiter, newColumns = new_columns),
        outputIds = output_ids
      ))
    }
    if (identical(kind, "pivotLonger")) {
      params <- exact_record(
        step$params,
        c("columns", "labelColumn", "valueColumn"),
        "request.payload.step.params"
      )
      columns <- params$columns
      if (
        !is.list(columns) || is.object(columns) || !is.null(names(columns)) ||
          length(columns) < 2L || length(columns) > 64L
      ) {
        abort("invalid_request", "request.payload.step.params.columns must contain 2 to 64 references")
      }
      columns <- lapply(seq_along(columns), function(index) {
        decode_column_reference(
          columns[[index]],
          sprintf("request.payload.step.params.columns[%d]", index),
          limits$columnIdBytes
        )
      })
      if (anyDuplicated(vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
        abort("invalid_request", "Pivot longer input references must be unique")
      }
      label_column <- validate_pivot_longer_output_name(
        params$labelColumn,
        "request.payload.step.params.labelColumn"
      )
      value_column <- validate_pivot_longer_output_name(
        params$valueColumn,
        "request.payload.step.params.valueColumn"
      )
      if (identical(portable_pivot_longer_name_key(label_column), portable_pivot_longer_name_key(value_column))) {
        abort("invalid_request", "Pivot-longer output names must be distinct under the portable collision rule")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(columns = columns, labelColumn = label_column, valueColumn = value_column),
        outputIds = c(
          bounded_text(paste0("c:step:", step_id, ":0"), "the Pivot longer label identity", limits$columnIdBytes),
          bounded_text(paste0("c:step:", step_id, ":1"), "the Pivot longer value identity", limits$columnIdBytes)
        )
      ))
    }
    if (identical(kind, "pivotWider")) {
      params <- exact_record(
        step$params,
        c("namesFrom", "valuesFrom", "outputs"),
        "request.payload.step.params"
      )
      names_from <- decode_column_reference(
        params$namesFrom,
        "request.payload.step.params.namesFrom",
        limits$columnIdBytes
      )
      values_from <- decode_column_reference(
        params$valuesFrom,
        "request.payload.step.params.valuesFrom",
        limits$columnIdBytes
      )
      if (identical(names_from$id, values_from$id)) {
        abort("invalid_request", "Pivot wider requires distinct names-from and values-from columns")
      }
      if (
        !is.list(params$outputs) || is.object(params$outputs) || !is.null(names(params$outputs)) ||
          length(params$outputs) < 2L || length(params$outputs) > 64L
      ) {
        abort("invalid_request", "request.payload.step.params.outputs must contain 2 to 64 outputs")
      }
      outputs <- lapply(seq_along(params$outputs), function(index) {
        output <- exact_record(
          params$outputs[[index]],
          c("key", "name"),
          sprintf("request.payload.step.params.outputs[%d]", index)
        )
        token <- exact_record(
          output$key,
          c("kind", "version", "columnType", "cell"),
          sprintf("request.payload.step.params.outputs[%d].key", index)
        )
        cell <- exact_record(
          token$cell,
          c("kind", "raw", "display", "isNull", "isNaN"),
          sprintf("request.payload.step.params.outputs[%d].key.cell", index)
        )
        if (
          !identical(token$kind, "typedSelection") || !identical(token$version, 1L) ||
            !identical(token$columnType, "string") || !identical(cell$kind, "string") ||
            !is.character(cell$raw) || length(cell$raw) != 1L || is.na(cell$raw) ||
            !is.character(cell$display) || length(cell$display) != 1L || is.na(cell$display) ||
            !identical(cell$isNull, FALSE) || !identical(cell$isNaN, FALSE)
        ) {
          abort("invalid_request", "Pivot wider keys must be canonical present string selection tokens")
        }
        cell$raw <- bounded_text(
          cell$raw,
          sprintf("request.payload.step.params.outputs[%d].key.cell.raw", index),
          maximum_view_value_text_bytes
        )
        cell$display <- bounded_text(
          cell$display,
          sprintf("request.payload.step.params.outputs[%d].key.cell.display", index),
          maximum_view_value_text_bytes
        )
        if (
          nchar(cell$raw, type = "chars") > maximum_view_value_text_characters ||
            nchar(cell$display, type = "chars") > maximum_view_value_text_characters ||
            !identical(cell$display, cell$raw)
        ) {
          abort("invalid_request", "Pivot wider keys must be canonical present string selection tokens")
        }
        token$cell <- cell
        list(
          key = cell$raw,
          token = token,
          name = validate_pivot_longer_output_name(
            output$name,
            sprintf("request.payload.step.params.outputs[%d].name", index)
          ),
          outputId = bounded_text(
            paste0("c:step:", step_id, ":", index - 1L),
            sprintf("the Pivot wider output identity %d", index),
            limits$columnIdBytes
          )
        )
      })
      keys <- vapply(outputs, `[[`, character(1L), "key", USE.NAMES = FALSE)
      output_names <- vapply(outputs, `[[`, character(1L), "name", USE.NAMES = FALSE)
      output_name_keys <- vapply(output_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
      if (anyDuplicated(keys) || anyDuplicated(output_name_keys)) {
        abort("invalid_request", "Pivot wider output keys and names must be unique")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(namesFrom = names_from, valuesFrom = values_from, outputs = outputs)
      ))
    }
    if (identical(kind, "extractRegexGroup")) {
      params <- exact_record(
        step$params,
        c("column", "pattern", "group", "newColumn"),
        "request.payload.step.params"
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      contract <- portable_regex_contract(params$pattern, params$group)
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (
        identical(new_column, "") || any(utf8ToInt(new_column) == 0L) ||
          grepl("[\r\n]", new_column, perl = TRUE)
      ) {
        abort("invalid_request", "Regex extraction output name is invalid")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          column = column,
          pattern = params$pattern,
          group = as.integer(params$group),
          newColumn = new_column
        ),
        participationPattern = contract$participationPattern,
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R regex-extraction column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (identical(kind, "findReplace")) {
      params <- exact_record(
        step$params,
        c("column", "find", "replacement"),
        "request.payload.step.params",
        optional_fields = c("regex", "newColumn")
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      find <- bounded_text(params$find, "request.payload.step.params.find", 8192L)
      replacement <- bounded_text(params$replacement, "request.payload.step.params.replacement", 8192L)
      regex <- if ("regex" %in% names(params)) params$regex else FALSE
      if (!is.logical(regex) || length(regex) != 1L || is.na(regex)) {
        abort("invalid_request", "request.payload.step.params.regex must be true or false")
      }
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      in_place <- is.null(new_column) || identical(new_column, column$name)
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          column = column,
          find = find,
          replacement = replacement,
          regex = regex,
          newColumn = new_column
        ),
        outputId = if (in_place) {
          column$id
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            "the derived R find-and-replace column identity",
            limits$columnIdBytes
          )
        }
      ))
    }
    if (identical(kind, "replaceMatches")) {
      params <- exact_record(
        step$params,
        c("columns", "find", "replacement", "matchCase", "wholeCell", "spelling"),
        "request.payload.step.params",
        optional_fields = "row"
      )
      if (!is.list(params$columns) || is.object(params$columns) || !is.null(names(params$columns)) ||
          length(params$columns) == 0L || length(params$columns) > limits$columns) {
        abort("invalid_request", "request.payload.step.params.columns must be a bounded non-empty array")
      }
      columns <- lapply(seq_along(params$columns), function(index) decode_column_reference(
        params$columns[[index]], sprintf("request.payload.step.params.columns[%d]", index), limits$columnIdBytes))
      if (anyDuplicated(vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      minimums <- c(find = 1L, replacement = 0L)
      texts <- list()
      for (field in names(minimums)) {
        text <- bounded_text(params[[field]], sprintf("request.payload.step.params.%s", field), 4096L)
        characters <- nchar(text, type = "chars")
        if (characters < minimums[[field]] || characters > 1024L) {
          abort("invalid_request", sprintf("request.payload.step.params.%s must contain %d to 1,024 characters", field, minimums[[field]]))
        }
        texts[[field]] <- text
      }
      for (field in c("matchCase", "wholeCell")) {
        value <- params[[field]]
        if (!is.logical(value) || length(value) != 1L || is.na(value)) {
          abort("invalid_request", sprintf("request.payload.step.params.%s must be a boolean", field))
        }
      }
      spelling <- bounded_text(params$spelling, "request.payload.step.params.spelling", 16L)
      if (identical(spelling, "python")) {
        abort("invalid_request", "This Replace step matches Python display text. Replay it with a Python library.", TRUE)
      }
      if (!spelling %in% c("portable", "r")) {
        abort("invalid_request", "request.payload.step.params.spelling must be portable, python, or r")
      }
      retained <- list(
        columns = columns,
        find = texts$find,
        replacement = texts$replacement,
        matchCase = params$matchCase,
        wholeCell = params$wholeCell,
        spelling = spelling
      )
      if ("row" %in% names(params)) {
        if (length(columns) != 1L) abort("invalid_request", "request.payload.step.params.row requires exactly one column")
        retained$row <- whole_number(params$row, "request.payload.step.params.row", limits$rows)
      }
      return(list(id = step_id, kind = kind, params = retained))
    }
    if (identical(kind, "lookupColumns")) {
      params <- exact_record(step$params, c("file", "keys", "columns"), "request.payload.step.params")
      label <- "request.payload.step.params"
      entries <- function(value, field, maximum, noun) {
        if (!is.list(value) || is.object(value) || !is.null(names(value)) || length(value) == 0L || length(value) > maximum) {
          abort("invalid_request", sprintf("lookupColumns.%s must contain between 1 and %d %s.", field, maximum, noun))
        }
        value
      }
      keys <- entries(params$keys, "keys", 8L, "key pairs")
      keys <- lapply(seq_along(keys), function(index) {
        key <- exact_record(keys[[index]], c("column", "lookupColumn"), sprintf("%s.keys[%d]", label, index - 1L))
        list(
          column = decode_column_reference(key$column, sprintf("%s.keys[%d].column", label, index - 1L), limits$columnIdBytes),
          lookupColumn = validate_pivot_longer_output_name(key$lookupColumn, sprintf("lookupColumns.keys[%d].lookupColumn", index - 1L))
        )
      })
      columns <- entries(params$columns, "columns", 64L, "columns")
      columns <- lapply(seq_along(columns), function(index) {
        column <- exact_record(columns[[index]], c("lookupColumn", "newColumn"), sprintf("%s.columns[%d]", label, index - 1L))
        list(
          lookupColumn = validate_pivot_longer_output_name(column$lookupColumn, sprintf("lookupColumns.columns[%d].lookupColumn", index - 1L)),
          newColumn = validate_pivot_longer_output_name(column$newColumn, sprintf("lookupColumns.columns[%d].newColumn", index - 1L))
        )
      })
      if (anyDuplicated(vapply(keys, function(key) key$column$id, character(1L), USE.NAMES = FALSE))) {
        abort("invalid_request", "lookupColumns key columns must be distinct.")
      }
      if (anyDuplicated(vapply(keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE))) {
        abort("invalid_request", "lookupColumns keys lookupColumn names must be unique.")
      }
      if (anyDuplicated(vapply(columns, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE))) {
        abort("invalid_request", "lookupColumns columns lookupColumn names must be unique.")
      }
      if (anyDuplicated(vapply(columns, function(column) portable_pivot_longer_name_key(column$newColumn), character(1L), USE.NAMES = FALSE))) {
        abort("invalid_request", "lookupColumns columns newColumn names must be unique, ignoring case.")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(file = decode_lookup_file(params$file, "lookupColumns.file"), keys = keys, columns = columns),
        outputIds = vapply(seq_along(columns), function(index) {
          bounded_text(paste0("c:step:", step_id, ":", index - 1L), "the looked-up column identity", limits$columnIdBytes)
        }, character(1L))
      ))
    }
    if (identical(kind, "appendFile")) {
      params <- exact_record(
        step$params,
        character(),
        "request.payload.step.params",
        optional_fields = c("file", "variable")
      )
      has_file <- "file" %in% names(params)
      has_variable <- "variable" %in% names(params)
      if (identical(has_file, has_variable)) {
        abort("invalid_request", "request.payload.step.params requires exactly one of file or variable")
      }
      if (has_file) {
        return(list(
          id = step_id,
          kind = kind,
          params = list(file = decode_lookup_file(params$file, "request.payload.step.params.file"))
        ))
      }
      variable <- validate_pivot_longer_output_name(params$variable, "request.payload.step.params.variable")
      return(list(id = step_id, kind = kind, params = list(variable = variable)))
    }
    if (identical(kind, "joinTables")) {
      params <- exact_record(
        step$params,
        c("joinType", "keys", "columns"),
        "request.payload.step.params",
        optional_fields = c("file", "variable")
      )
      join_type <- bounded_text(params$joinType, "request.payload.step.params.joinType", 16L)
      if (!join_type %in% c("inner", "left", "right", "full", "semi", "anti")) {
        abort("invalid_request", "joinTables.joinType must be inner, left, right, full, semi, or anti.")
      }
      has_file <- "file" %in% names(params)
      has_variable <- "variable" %in% names(params)
      if (identical(has_file, has_variable)) {
        abort("invalid_request", "joinTables requires exactly one of file or variable.")
      }
      if (
        !is.list(params$keys) || is.object(params$keys) || !is.null(names(params$keys)) ||
          length(params$keys) < 1L || length(params$keys) > 8L
      ) {
        abort("invalid_request", "joinTables.keys must contain between 1 and 8 key pairs.")
      }
      keys <- lapply(seq_along(params$keys), function(index) {
        label <- sprintf("joinTables.keys[%d]", index - 1L)
        key <- exact_record(params$keys[[index]], c("column", "rightColumn"), label)
        list(
          column = decode_column_reference(key$column, paste0(label, ".column"), limits$columnIdBytes),
          rightColumn = validate_pivot_longer_output_name(key$rightColumn, paste0(label, ".rightColumn"))
        )
      })
      if (anyDuplicated(vapply(keys, function(key) key$column$id, character(1L), USE.NAMES = FALSE))) {
        abort("invalid_request", "joinTables.keys must reference distinct columns.")
      }
      if (anyDuplicated(vapply(keys, `[[`, character(1L), "rightColumn", USE.NAMES = FALSE))) {
        abort("invalid_request", "joinTables.keys rightColumn names must be unique.")
      }
      if (
        !is.list(params$columns) || is.object(params$columns) || !is.null(names(params$columns)) ||
          length(params$columns) > 64L
      ) {
        abort("invalid_request", "joinTables.columns must contain at most 64 columns.")
      }
      if (join_type %in% c("semi", "anti") && length(params$columns) > 0L) {
        abort("invalid_request", "Semi and anti joins return only left columns; joinTables.columns must be empty.")
      }
      columns <- lapply(seq_along(params$columns), function(index) {
        label <- sprintf("joinTables.columns[%d]", index - 1L)
        column <- exact_record(params$columns[[index]], c("rightColumn", "newColumn"), label)
        list(
          rightColumn = validate_pivot_longer_output_name(column$rightColumn, paste0(label, ".rightColumn")),
          newColumn = validate_pivot_longer_output_name(column$newColumn, paste0(label, ".newColumn"))
        )
      })
      if (anyDuplicated(vapply(columns, `[[`, character(1L), "rightColumn", USE.NAMES = FALSE))) {
        abort("invalid_request", "joinTables.columns rightColumn names must be unique.")
      }
      column_names <- vapply(columns, `[[`, character(1L), "newColumn", USE.NAMES = FALSE)
      if (anyDuplicated(vapply(column_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE))) {
        abort("invalid_request", "joinTables.columns newColumn names must be unique, ignoring case.")
      }
      source <- if (has_file) {
        list(file = decode_lookup_file(params$file, "request.payload.step.params.file"))
      } else {
        list(variable = validate_pivot_longer_output_name(params$variable, "request.payload.step.params.variable"))
      }
      return(list(
        id = step_id,
        kind = kind,
        params = c(list(joinType = join_type), source, list(keys = keys, columns = columns)),
        outputIds = vapply(seq_along(columns), function(index) {
          bounded_text(paste0("c:step:", step_id, ":", index - 1L), "the joined column identity", limits$columnIdBytes)
        }, character(1L))
      ))
    }
    if (identical(kind, "markDuplicates")) {
      params <- exact_record(step$params, c("columns", "newColumn"), "request.payload.step.params")
      if (!is.list(params$columns) || is.object(params$columns) || !is.null(names(params$columns)) ||
          length(params$columns) == 0L || length(params$columns) > limits$columns) {
        abort("invalid_request", "request.payload.step.params.columns must be a bounded non-empty array")
      }
      columns <- lapply(seq_along(params$columns), function(index) decode_column_reference(
        params$columns[[index]], sprintf("request.payload.step.params.columns[%d]", index), limits$columnIdBytes))
      if (anyDuplicated(vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      new_column <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(new_column, "")) abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      return(list(id = step_id, kind = kind, params = list(columns = columns, newColumn = new_column),
        outputId = bounded_text(paste0("c:step:", step_id, ":0"), "the derived R duplicate-flag column identity", limits$columnIdBytes)))
    }
    if (identical(kind, "denseRank")) {
      params <- exact_record(step$params, c("column", "direction", "newColumn"), "request.payload.step.params")
      column <- decode_column_reference(params$column, "request.payload.step.params.column", limits$columnIdBytes)
      direction <- bounded_text(params$direction, "request.payload.step.params.direction", maximum_variable_name_bytes)
      if (!direction %in% c("asc", "desc")) abort("invalid_request", "Dense Rank direction must be asc or desc")
      new_column <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(new_column, "")) abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      return(list(id = step_id, kind = kind,
        params = list(column = column, direction = direction, newColumn = new_column),
        outputId = bounded_text(paste0("c:step:", step_id, ":0"), "the derived R rank column identity", limits$columnIdBytes)))
    }
    if (identical(kind, "windowFunction")) {
      params <- exact_record(
        step$params,
        c("function", "partitionBy", "orderBy", "newColumn"),
        "request.payload.step.params",
        optional_fields = c("column", "offset", "window")
      )
      function_name <- bounded_text(params[["function"]], "request.payload.step.params.function", 32L)
      allowed <- c(
        "row_number", "rank", "dense_rank", "lag", "lead", "cumsum", "cummean",
        "cummin", "cummax", "rolling_mean", "rolling_sum", "pct_change", "percent_of_group"
      )
      if (!function_name %in% allowed) {
        abort("invalid_request", "windowFunction.function is not a supported window function.")
      }
      if (
        !is.list(params$partitionBy) || is.object(params$partitionBy) ||
          !is.null(names(params$partitionBy)) || length(params$partitionBy) > 8L
      ) {
        abort("invalid_request", "windowFunction.partitionBy must be a bounded array")
      }
      partition_by <- lapply(seq_along(params$partitionBy), function(index) {
        decode_column_reference(
          params$partitionBy[[index]],
          sprintf("request.payload.step.params.partitionBy[%d]", index - 1L),
          limits$columnIdBytes
        )
      })
      if (anyDuplicated(vapply(partition_by, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
        abort("invalid_request", "windowFunction.partitionBy contains duplicate column identities.")
      }
      if (
        !is.list(params$orderBy) || is.object(params$orderBy) ||
          !is.null(names(params$orderBy)) || length(params$orderBy) > 8L
      ) {
        abort("invalid_request", "windowFunction.orderBy must be a bounded array")
      }
      order_by <- lapply(seq_along(params$orderBy), function(index) {
        label <- sprintf("request.payload.step.params.orderBy[%d]", index - 1L)
        rule <- exact_record(params$orderBy[[index]], c("column", "direction", "nulls"), label)
        list(
          column = decode_column_reference(rule$column, paste0(label, ".column"), limits$columnIdBytes),
          direction = bounded_text(rule$direction, paste0(label, ".direction"), 4L),
          nulls = bounded_text(rule$nulls, paste0(label, ".nulls"), 5L)
        )
      })
      if (anyDuplicated(vapply(order_by, function(rule) rule$column$id, character(1L), USE.NAMES = FALSE))) {
        abort("invalid_request", "windowFunction.orderBy contains duplicate column identities.")
      }
      if (any(vapply(order_by, function(rule) {
        !rule$direction %in% c("asc", "desc") || !rule$nulls %in% c("first", "last")
      }, logical(1L)))) {
        abort("invalid_request", "windowFunction.orderBy directions and null ordering are invalid.")
      }
      ranking <- function_name %in% c("row_number", "rank", "dense_rank")
      has_column <- "column" %in% names(params)
      column <- NULL
      if (ranking) {
        if (has_column) abort("invalid_request", sprintf("windowFunction.column is not used by %s.", function_name))
      } else {
        if (!has_column) abort("invalid_request", sprintf("windowFunction.column is required for %s.", function_name))
        column <- decode_column_reference(params$column, "request.payload.step.params.column", limits$columnIdBytes)
      }
      offset <- 1L
      if ("offset" %in% names(params)) {
        if (!function_name %in% c("lag", "lead")) {
          abort("invalid_request", sprintf("windowFunction.offset is only valid for lag and lead, not %s.", function_name))
        }
        offset_number <- whole_number(params$offset, "request.payload.step.params.offset", 1000000)
        if (offset_number < 1) abort("invalid_request", "windowFunction.offset must be an integer from 1 to 1,000,000.")
        offset <- as.integer(offset_number)
      }
      window_size <- NULL
      if ("window" %in% names(params)) {
        if (!function_name %in% c("rolling_mean", "rolling_sum")) {
          abort("invalid_request", sprintf("windowFunction.window is only valid for rolling_mean and rolling_sum, not %s.", function_name))
        }
        window_number <- whole_number(params$window, "request.payload.step.params.window", 1000000)
        if (window_number < 1) abort("invalid_request", "windowFunction.window must be an integer from 1 to 1,000,000.")
        window_size <- as.integer(window_number)
      } else if (function_name %in% c("rolling_mean", "rolling_sum")) {
        abort("invalid_request", sprintf("windowFunction.window is required for %s.", function_name))
      }
      new_column <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(new_column, "")) abort("invalid_request", "windowFunction.newColumn may not be empty")
      reference_names <- c(
        vapply(partition_by, `[[`, character(1L), "name", USE.NAMES = FALSE),
        vapply(order_by, function(rule) rule$column$name, character(1L), USE.NAMES = FALSE),
        if (is.null(column)) character() else column$name
      )
      if (
        any(startsWith(tolower(reference_names), "__open_wrangler_internal_row_id_")) ||
          startsWith(tolower(new_column), "__open_wrangler_internal_row_id_")
      ) {
        abort("invalid_request", "windowFunction uses Open Wrangler's reserved private row-identity prefix.")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          functionName = function_name,
          partitionBy = partition_by,
          orderBy = order_by,
          column = column,
          offset = offset,
          window = window_size,
          newColumn = new_column
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R window column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (kind %in% c("minMaxScale", "roundNumber", "floorNumber", "ceilNumber")) {
      if (identical(kind, "roundNumber")) {
        params <- exact_record(
          step$params,
          character(),
          "request.payload.step.params",
          optional_fields = c("column", "columns", "decimals", "newColumn")
        )
        columns <- decode_bulk_column_references(params, kind, limits)
      } else {
        params <- exact_record(
          step$params,
          "column",
          "request.payload.step.params",
          optional_fields = "newColumn"
        )
        columns <- list(decode_column_reference(
          params$column,
          "request.payload.step.params.column",
          limits$columnIdBytes
        ))
      }
      decimals <- if (identical(kind, "roundNumber") && "decimals" %in% names(params)) {
        signed_whole_number(
          params$decimals,
          "request.payload.step.params.decimals",
          Inf
        )
      } else {
        0
      }
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        if (length(columns) != 1L) {
          abort("invalid_request", "request.payload.step.params.newColumn is only allowed when one column is selected")
        }
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      in_place <- length(columns) != 1L || is.null(new_column) || identical(new_column, columns[[1L]]$name)
      if (identical(kind, "roundNumber")) {
        return(list(
          id = step_id,
          kind = kind,
          params = list(columns = columns, decimals = decimals, newColumn = new_column),
          outputId = if (in_place) {
            if (length(columns) == 1L) columns[[1L]]$id else NULL
          } else {
            bounded_text(
              paste0("c:step:", step_id, ":0"),
              sprintf("the derived R %s column identity", kind),
              limits$columnIdBytes
            )
          }
        ))
      }
      column <- columns[[1L]]
      return(list(
        id = step_id,
        kind = kind,
        params = list(column = column, decimals = decimals, newColumn = new_column),
        outputId = if (in_place) {
          column$id
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            sprintf("the derived R %s column identity", kind),
            limits$columnIdBytes
          )
        }
      ))
    }
    if (identical(kind, "formatDatetime")) {
      params <- exact_record(
        step$params,
        c("column", "format"),
        "request.payload.step.params",
        optional_fields = "newColumn"
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      format <- bounded_text(params$format, "request.payload.step.params.format", 8192L)
      if (identical(format, "")) {
        abort("invalid_request", "request.payload.step.params.format may not be empty")
      }
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      in_place <- is.null(new_column) || identical(new_column, column$name)
      return(list(
        id = step_id,
        kind = kind,
        params = list(column = column, format = format, newColumn = new_column),
        outputId = if (in_place) {
          column$id
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            "the derived R formatted-datetime column identity",
            limits$columnIdBytes
          )
        }
      ))
    }
    if (kind %in% c("extractDatetimePart", "truncateDatetime", "dateAdd", "convertTimezone")) {
      required <- switch(
        kind,
        extractDatetimePart = c("column", "part"),
        truncateDatetime = c("column", "part"),
        dateAdd = c("column", "amount", "unit"),
        convertTimezone = c("column", "timezone")
      )
      params <- exact_record(
        step$params,
        required,
        "request.payload.step.params",
        optional_fields = "newColumn"
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      decoded_params <- list(column = column)
      if (kind %in% c("extractDatetimePart", "truncateDatetime")) {
        parts <- if (identical(kind, "extractDatetimePart")) {
          c("year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second")
        } else {
          c("year", "month", "week", "day", "hour", "minute")
        }
        part <- bounded_text(params$part, "request.payload.step.params.part", 32L)
        if (!part %in% parts) {
          abort(
            "invalid_request",
            if (identical(kind, "extractDatetimePart")) {
              "extractDatetimePart.part is not a supported datetime component."
            } else {
              "truncateDatetime.part is not a supported truncation boundary."
            }
          )
        }
        decoded_params$part <- part
      } else if (identical(kind, "dateAdd")) {
        amount <- signed_whole_number(
          params$amount,
          "request.payload.step.params.amount",
          1000000
        )
        unit <- bounded_text(params$unit, "request.payload.step.params.unit", 16L)
        if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
          abort("invalid_request", "dateAdd.unit is not a supported calendar or clock unit.")
        }
        decoded_params$amount <- amount
        decoded_params$unit <- unit
      } else {
        timezone <- bounded_text(params$timezone, "request.payload.step.params.timezone", 255L)
        if (
          !nzchar(timezone) ||
            nchar(timezone, type = "bytes") > 255L ||
            !grepl("^[A-Za-z][A-Za-z0-9_+./-]*$", timezone, perl = TRUE)
        ) {
          abort("invalid_request", "convertTimezone.timezone must be a bounded IANA timezone name.")
        }
        if (!timezone %in% base::OlsonNames()) {
          abort(
            "invalid_request",
            sprintf("convertTimezone.timezone is not a recognized IANA timezone: %s.", timezone)
          )
        }
        decoded_params$timezone <- timezone
      }
      new_column <- NULL
      if ("newColumn" %in% names(params)) {
        new_column <- bounded_text(
          params$newColumn,
          "request.payload.step.params.newColumn",
          maximum_variable_name_bytes
        )
        if (identical(new_column, "")) {
          abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
        }
      }
      decoded_params$newColumn <- new_column
      in_place <- is.null(new_column) || identical(new_column, column$name)
      return(list(
        id = step_id,
        kind = kind,
        params = decoded_params,
        outputId = if (in_place) {
          column$id
        } else {
          bounded_text(
            paste0("c:step:", step_id, ":0"),
            sprintf("the derived R %s column identity", kind),
            limits$columnIdBytes
          )
        }
      ))
    }
    if (identical(kind, "dateDiff")) {
      params <- exact_record(
        step$params,
        c("startColumn", "endColumn", "unit", "newColumn"),
        "request.payload.step.params"
      )
      start_column <- decode_column_reference(
        params$startColumn,
        "request.payload.step.params.startColumn",
        limits$columnIdBytes
      )
      end_column <- decode_column_reference(
        params$endColumn,
        "request.payload.step.params.endColumn",
        limits$columnIdBytes
      )
      unit <- bounded_text(params$unit, "request.payload.step.params.unit", 8L)
      if (!unit %in% c("day", "hour", "second")) {
        abort("invalid_request", "dateDiff.unit must be day, hour, or second.")
      }
      if (identical(start_column$id, end_column$id)) {
        abort("invalid_request", "dateDiff.startColumn and endColumn must reference distinct columns.")
      }
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (identical(new_column, "")) {
        abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          startColumn = start_column,
          endColumn = end_column,
          unit = unit,
          newColumn = new_column
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R date-difference column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (identical(kind, "castColumn")) {
      params <- exact_record(
        step$params,
        "dtype",
        "request.payload.step.params",
        optional_fields = c("column", "columns", "inputFormat")
      )
      columns <- decode_bulk_column_references(params, kind, limits)
      dtype <- bounded_text(params$dtype, "request.payload.step.params.dtype", 32L)
      if (!dtype %in% c("string", "integer", "float", "boolean", "date", "datetime")) {
        abort("invalid_request", "request.payload.step.params.dtype is unsupported")
      }
      retained <- list(columns = columns, dtype = dtype)
      if ("inputFormat" %in% names(params)) {
        input_format <- bounded_text(params$inputFormat, "request.payload.step.params.inputFormat", 10L)
        if (!identical(dtype, "datetime") || !input_format %in% c("DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD")) {
          abort("invalid_request", "request.payload.step.params.inputFormat requires Datetime and a supported fixed date layout")
        }
        retained$inputFormat <- input_format
      }
      return(list(
        id = step_id,
        kind = kind,
        params = retained
      ))
    }
    if (identical(kind, "binColumn")) {
      params <- exact_record(
        step$params,
        c("column", "method", "newColumn"),
        "request.payload.step.params",
        optional_fields = c("binCount", "quantile", "thresholds")
      )
      column <- decode_column_reference(
        params$column,
        "request.payload.step.params.column",
        limits$columnIdBytes
      )
      method <- bounded_text(params$method, "request.payload.step.params.method", 16L)
      if (!method %in% c("equalWidth", "quantile", "custom")) {
        abort("invalid_request", "request.payload.step.params.method is unsupported")
      }
      new_column <- bounded_text(params$newColumn, "request.payload.step.params.newColumn", maximum_variable_name_bytes)
      if (identical(new_column, "")) {
        abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      }
      retained <- list(column = column, method = method, newColumn = new_column)
      field_names <- names(params)
      if (identical(method, "equalWidth")) {
        if (!setequal(field_names, c("column", "method", "newColumn", "binCount"))) {
          abort("invalid_request", "equal-width binning requires exactly column, method, binCount, and newColumn")
        }
        bin_count <- whole_number(params$binCount, "request.payload.step.params.binCount", 64)
        if (bin_count < 2) {
          abort("invalid_request", "request.payload.step.params.binCount must be between 2 and 64")
        }
        retained$binCount <- as.integer(bin_count)
      } else if (identical(method, "quantile")) {
        if (!setequal(field_names, c("column", "method", "newColumn", "quantile"))) {
          abort("invalid_request", "quantile binning requires exactly column, method, quantile, and newColumn")
        }
        quantile <- bounded_text(params$quantile, "request.payload.step.params.quantile", 16L)
        if (!quantile %in% c("quartiles", "deciles")) {
          abort("invalid_request", "request.payload.step.params.quantile must be quartiles or deciles")
        }
        retained$quantile <- quantile
      } else {
        if (!setequal(field_names, c("column", "method", "newColumn", "thresholds"))) {
          abort("invalid_request", "custom binning requires exactly column, method, thresholds, and newColumn")
        }
        thresholds <- params$thresholds
        if (
          !is.list(thresholds) ||
            is.object(thresholds) ||
            !is.null(names(thresholds)) ||
            length(thresholds) < 1L ||
            length(thresholds) > 64L
        ) {
          abort("invalid_request", "request.payload.step.params.thresholds must contain between 1 and 64 numbers")
        }
        values <- vapply(seq_along(thresholds), function(index) {
          value <- thresholds[[index]]
          if (
            !is.numeric(value) ||
              length(value) != 1L ||
              is.na(value) ||
              !is.finite(value)
          ) {
            abort("invalid_request", "request.payload.step.params.thresholds must contain finite numbers")
          }
          as.double(value)
        }, double(1L), USE.NAMES = FALSE)
        if (length(values) > 1L && any(diff(values) <= 0)) {
          abort("invalid_request", "request.payload.step.params.thresholds must be strictly ascending")
        }
        retained$thresholds <- I(as.list(values))
      }
      return(list(
        id = step_id,
        kind = kind,
        params = retained,
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R bin column identity",
          limits$columnIdBytes
        )
      ))
    }
    if (kind %in% c("dropColumns", "selectColumns")) {
      params <- exact_record(step$params, "columns", "request.payload.step.params")
      columns <- params$columns
      if (
        !is.list(columns) ||
          is.object(columns) ||
          !is.null(names(columns)) ||
          length(columns) == 0L ||
          length(columns) > limits$columns
      ) {
        abort("invalid_request", "request.payload.step.params.columns must be a bounded non-empty array")
      }
      columns <- lapply(seq_along(columns), function(index) {
        decode_column_reference(
          columns[[index]],
          sprintf("request.payload.step.params.columns[%d]", index),
          limits$columnIdBytes
        )
      })
      column_ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(column_ids)) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      return(list(id = step_id, kind = kind, params = list(columns = columns)))
    }
    if (identical(kind, "groupBy")) {
      params <- exact_record(step$params, c("keys", "aggregations"), "request.payload.step.params")
      keys <- params$keys
      if (
        !is.list(keys) ||
          is.object(keys) ||
          !is.null(names(keys)) ||
          length(keys) == 0L ||
          length(keys) > limits$columns
      ) {
        abort("invalid_request", "request.payload.step.params.keys must be a bounded non-empty array")
      }
      keys <- lapply(seq_along(keys), function(index) {
        decode_column_reference(
          keys[[index]],
          sprintf("request.payload.step.params.keys[%d]", index),
          limits$columnIdBytes
        )
      })
      key_ids <- vapply(keys, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(key_ids)) {
        abort("invalid_request", "request.payload.step.params.keys contains a repeated column identity")
      }
      aggregations <- params$aggregations
      if (
        !is.list(aggregations) ||
          is.object(aggregations) ||
          !is.null(names(aggregations)) ||
          length(aggregations) == 0L ||
          length(keys) + length(aggregations) > limits$columns
      ) {
        abort("invalid_request", "request.payload.step.params.aggregations exceeds the output-column limit")
      }
      aggregations <- lapply(seq_along(aggregations), function(index) {
        aggregation <- exact_record(
          aggregations[[index]],
          c("column", "operation", "alias"),
          sprintf("request.payload.step.params.aggregations[%d]", index)
        )
        operation <- bounded_text(
          aggregation$operation,
          sprintf("request.payload.step.params.aggregations[%d].operation", index),
          16L
        )
        if (!operation %in% openwrangler_aggregation_operators) {
          abort("invalid_request", "request.payload.step.params.aggregations contains an unsupported operation")
        }
        alias <- bounded_text(
          aggregation$alias,
          sprintf("request.payload.step.params.aggregations[%d].alias", index),
          maximum_variable_name_bytes
        )
        if (identical(alias, "")) {
          abort("invalid_request", "request.payload.step.params.aggregations aliases may not be empty")
        }
        list(
          column = decode_column_reference(
            aggregation$column,
            sprintf("request.payload.step.params.aggregations[%d].column", index),
            limits$columnIdBytes
          ),
          operation = operation,
          alias = alias,
          outputId = bounded_text(
            paste0("c:step:", step_id, ":", index - 1L),
            sprintf("the derived R group aggregation identity %d", index),
            limits$columnIdBytes
          )
        )
      })
      aliases <- vapply(aggregations, `[[`, character(1L), "alias", USE.NAMES = FALSE)
      key_names <- vapply(keys, `[[`, character(1L), "name", USE.NAMES = FALSE)
      if (anyDuplicated(aliases) || any(aliases %in% key_names)) {
        abort("invalid_request", "group aggregation aliases must be unique and cannot duplicate a key name")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(keys = keys, aggregations = aggregations)
      ))
    }
    if (identical(kind, "sliceRows")) {
      params <- exact_record(
        step$params,
        "mode",
        "request.payload.step.params",
        optional_fields = c("count", "percentage", "seed", "stratifyColumn")
      )
      mode <- bounded_text(params$mode, "request.payload.step.params.mode", 16L)
      if (!mode %in% c("first", "last", "random")) {
        abort("invalid_request", "request.payload.step.params.mode must be first, last, or random")
      }
      count <- NULL
      percentage <- NULL
      seed <- NULL
      stratify_column <- NULL
      if (mode %in% c("first", "last")) {
        if (!"count" %in% names(params)) {
          abort("invalid_request", sprintf("sliceRows mode %s requires count", mode))
        }
        if (any(c("percentage", "seed", "stratifyColumn") %in% names(params))) {
          abort("invalid_request", sprintf("sliceRows mode %s accepts only count", mode))
        }
        count <- whole_number(
          params$count,
          "request.payload.step.params.count",
          9007199254740991
        )
      } else {
        if (!"seed" %in% names(params)) {
          abort("invalid_request", "sliceRows mode random requires seed")
        }
        seed <- whole_number(
          params$seed,
          "request.payload.step.params.seed",
          2147483647
        )
        has_count <- "count" %in% names(params)
        has_percentage <- "percentage" %in% names(params)
        if (identical(has_count, has_percentage)) {
          abort("invalid_request", "sliceRows mode random requires exactly one of count or percentage")
        }
        if (has_count) {
          count <- whole_number(
            params$count,
            "request.payload.step.params.count",
            9007199254740991
          )
        } else {
          value <- params$percentage
          if (
            !is.numeric(value) || is.object(value) || length(value) != 1L ||
              is.na(value) || !is.finite(value) || value <= 0 || value > 100
          ) {
            abort("invalid_request", "request.payload.step.params.percentage must be greater than 0 and at most 100")
          }
          percentage <- as.double(value)
        }
        if ("stratifyColumn" %in% names(params)) {
          stratify_column <- decode_column_reference(
            params$stratifyColumn,
            "request.payload.step.params.stratifyColumn",
            limits$columnIdBytes
          )
        }
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          mode = mode,
          count = count,
          percentage = percentage,
          seed = seed,
          stratifyColumn = stratify_column
        )
      ))
    }
    if (identical(kind, "combineColumns")) {
      params <- exact_record(
        step$params,
        c("columns", "delimiter", "nullHandling", "newColumn"),
        "request.payload.step.params"
      )
      columns <- params$columns
      if (
        !is.list(columns) || is.object(columns) || !is.null(names(columns)) ||
          length(columns) < 2L || length(columns) > 16L
      ) {
        abort("invalid_request", "request.payload.step.params.columns must contain 2 to 16 column references")
      }
      columns <- lapply(seq_along(columns), function(index) {
        decode_column_reference(
          columns[[index]],
          sprintf("request.payload.step.params.columns[%d]", index),
          limits$columnIdBytes
        )
      })
      column_ids <- vapply(columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (anyDuplicated(column_ids)) {
        abort("invalid_request", "request.payload.step.params.columns contains a repeated column identity")
      }
      delimiter <- bounded_text(params$delimiter, "request.payload.step.params.delimiter", 8192L)
      if (identical(delimiter, "")) {
        abort("invalid_request", "request.payload.step.params.delimiter must be a non-empty string")
      }
      null_handling <- bounded_text(params$nullHandling, "request.payload.step.params.nullHandling", 16L)
      if (!null_handling %in% c("skipNulls", "propagateNull", "emptyString")) {
        abort("invalid_request", "request.payload.step.params.nullHandling is unsupported")
      }
      new_column <- bounded_text(
        params$newColumn,
        "request.payload.step.params.newColumn",
        maximum_variable_name_bytes
      )
      if (identical(new_column, "")) {
        abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
      }
      return(list(
        id = step_id,
        kind = kind,
        params = list(
          columns = columns,
          delimiter = delimiter,
          nullHandling = null_handling,
          newColumn = new_column
        ),
        outputId = bounded_text(
          paste0("c:step:", step_id, ":0"),
          "the derived R combined-column identity",
          limits$columnIdBytes
        )
      ))
    }
    abort("unsupported_operation", sprintf("The native R runtime does not support %s", kind))
  }

  }, envir = envir)
}
