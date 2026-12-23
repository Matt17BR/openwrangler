openwrangler_r_frame_transforms_attach <- function(envir) {
  evalq({
    validate_categorical_result <- function(result, source_capture) {
      validate_capture(source_capture)
      expected_fields <- base::sort.int(c(
        "categoricalPositions",
        "generatedNames",
        "guard",
        "sourcePositions",
        "sourceSignature",
        "value"
      ), method = "radix")
      if (
        !is.environment(result) ||
          !identical(class(result), "openwrangler_r_categorical_result") ||
          !environmentIsLocked(result) ||
          !identical(parent.env(result), emptyenv()) ||
          !identical(base::sort.int(ls(envir = result, all.names = TRUE), method = "radix"), expected_fields) ||
          any(vapply(expected_fields, bindingIsActive, logical(1L), env = result)) ||
          !identical(result$guard, categorical_result_guard)
      ) {
        abort("internal-error", "capture_categorical_result received an invalid categorical result")
      }
      if (!is.data.frame(result$value)) {
        abort("internal-error", "an R categorical result has an invalid output frame")
      }
      validate_frame_structure(result$value)
      output_count <- storage_length(result$value)
      source_count <- source_capture$descriptor$shape$columns
      source_positions <- result$sourcePositions
      categorical_positions <- result$categoricalPositions
      generated_names <- result$generatedNames
      if (
        !is.integer(source_positions) ||
          !is.null(attributes(source_positions)) ||
          length(source_positions) != output_count ||
          anyNA(source_positions) ||
          any(source_positions < 1L) ||
          any(source_positions > source_count)
      ) {
        abort("internal-error", "an R categorical result has invalid source-column mappings")
      }
      if (
        !is.integer(categorical_positions) ||
          !is.null(attributes(categorical_positions)) ||
          length(categorical_positions) == 0L ||
          anyNA(categorical_positions) ||
          any(categorical_positions < 1L) ||
          any(categorical_positions > output_count) ||
          anyDuplicated(categorical_positions)
      ) {
        abort("internal-error", "an R categorical result has invalid generated-column positions")
      }
      expected_categorical_positions <- if (length(categorical_positions) == 0L) {
        integer()
      } else {
        seq.int(output_count - length(categorical_positions) + 1L, output_count)
      }
      if (!identical(categorical_positions, as.integer(expected_categorical_positions))) {
        abort("internal-error", "an R categorical result did not append its generated columns")
      }
      if (
        !is.character(generated_names) ||
          !is.null(attributes(generated_names)) ||
          anyNA(generated_names) ||
          length(generated_names) != length(categorical_positions)
      ) {
        abort("internal-error", "an R categorical result has invalid generated-column names")
      }
      generated_names <- vapply(seq_along(generated_names), function(index) {
        bounded_utf8(
          generated_names[[index]],
          sprintf("categorical generated name %d", index),
          maximum_name_bytes
        )
      }, character(1L), USE.NAMES = FALSE)
      output_names <- attr(result$value, "names", exact = TRUE)
      if (
        !identical(.subset(output_names, categorical_positions), generated_names) ||
          any(generated_names == "") ||
          anyDuplicated(generated_names) ||
          any(vapply(generated_names, is_private_column_name, logical(1L), USE.NAMES = FALSE)) ||
          !identical(categorical_utf8_order(generated_names), seq_along(generated_names))
      ) {
        abort("internal-error", "an R categorical result has inconsistent generated-column names")
      }
      retained_positions <- without_values(seq_len(output_count), categorical_positions)
      if (
        anyDuplicated(source_positions[retained_positions]) ||
          any(generated_names %in% output_names[retained_positions])
      ) {
        abort("internal-error", "an R categorical result has conflicting output mappings")
      }
      source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
      for (output_position in retained_positions) {
        source_position <- source_positions[[output_position]]
        if (!identical(output_names[[output_position]], source_schema[[source_position]]$name)) {
          abort("internal-error", "an R categorical result changed a retained source-column name")
        }
      }
      if (!identical(result$sourceSignature, categorical_source_signature(source_capture$descriptor))) {
        abort("internal-error", "an R categorical result does not match its source capture")
      }
      invisible(result)
    }

    capture_categorical_result <- function(result, source_capture, output_ids) {
      validate_categorical_result(result, source_capture)
      capture_frame(
        result$value,
        nullability_source = source_capture,
        source_positions = result$sourcePositions,
        output_ids = output_ids,
        categorical_positions = result$categoricalPositions,
        owned = TRUE
      )
    }

    capture_live_frame <- function(source_reader) {
      if (!is.function(source_reader)) {
        abort("invalid-source-reader", "source_reader must be a function")
      }
      metrics <- new_capture_metrics()
      value <- normalize_supported_frame(source_reader())
      add_metric(metrics, "sourceReads")
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = metrics
      )
      capture <- new.env(parent = emptyenv())
      capture$mode <- "live"
      capture$snapshot <- NULL
      capture$sourceReader <- source_reader
      capture$liveState <- new.env(parent = emptyenv())
      capture$liveState$hasInitialFrame <- TRUE
      capture$liveState$initialFrame <- value
      capture$descriptor <- inspected$descriptor
      set_sequential_row_origins(
        capture,
        inspected$descriptor$shape$rows,
        inspected$descriptor$shape$rows
      )
      capture$metadataBytes <- inspected$metadataBytes
      capture$metrics <- metrics
      capture$sortCache <- new_sort_cache()
      finish_capture(capture)
    }

    # A managed file frame is private to its R process, so its first edit may share the loaded vectors.
    isolate_capture <- function(capture, owned = FALSE) {
      capture_frame(
        read_capture_frame(capture),
        nullability_source = capture,
        preserve_data_table_element_names = TRUE,
        owned = owned
      )
    }

    isolate_custom_code_input <- function(capture) {
      validate_capture(capture)
      source <- read_capture_frame(capture, validated = TRUE)
      flavor <- capture$descriptor$dataframeFlavor
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        preflight_nested_source_columns(source, capture$descriptor$schema)
      }
      element_names <- if (identical(flavor, "r.data.table")) {
        lapply(seq_len(storage_length(source)), function(position) {
          attr(.subset2(source, position), "names", exact = TRUE)
        })
      } else {
        NULL
      }
      result <- isolated_snapshot(source, flavor)
      if (!is.null(element_names)) {
        for (position in seq_along(element_names)) {
          if (!is.null(element_names[[position]])) {
            data.table::setattr(.subset2(result, position), "names", element_names[[position]])
          }
        }
      }
      result
    }

    rename_column_at <- function(value, position, old_name, new_name, library = "base") {
      metrics <- new_capture_metrics()
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = metrics
      )
      position <- whole_number(position, "column position", inspected$descriptor$shape$columns)
      if (position < 1L || position > inspected$descriptor$shape$columns) {
        abort("stale-column", "the rename column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      if (!identical(inspected$descriptor$schema[[position]]$name, old_name)) {
        abort("stale-column", "the rename column name no longer matches the R dataframe")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid-column-name", "new_name must not be empty")
      }
      if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }

      column_names <- names(value)
      collisions <- which(column_names == new_name & seq_along(column_names) != position)
      if (length(collisions) != 0L) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        result <- library_rename(result, position, new_name, library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::setnames(result, old = position, new = new_name)
      } else {
        result_names <- names(result)
        result_names[[position]] <- new_name
        names(result) <- result_names
      }

      renamed <- inspect_frame(
        result,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      source_ids <- vapply(inspected$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      renamed_ids <- vapply(renamed$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (!identical(source_ids, renamed_ids)) {
        abort("internal-error", "renaming a column changed its stable identity")
      }
      result
    }

    clone_column_at <- function(value, position, old_name, new_name, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the clone column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      inspected_schema <- unclass(inspected$descriptor$schema)
      attributes(inspected_schema) <- NULL
      inspected_column <- .subset2(inspected_schema, position)
      if (!identical(.subset2(inspected_column, "name"), old_name)) {
        abort("stale-column", "the clone column name no longer matches the R dataframe")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid-column-name", "new_name must not be empty")
      }
      if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      frame_names <- unclass(attr(value, "names", exact = TRUE))
      attributes(frame_names) <- NULL
      if (any(frame_names == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "cloneColumn exceeds the supported R column limit")
      }

      source_element_names <- if (identical(inspected$flavor, "r.data.table")) {
        lapply(seq_len(column_count), function(source_position) {
          attr(.subset2(value, source_position), "names", exact = TRUE)
        })
      } else {
        NULL
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      if (!is.null(source_element_names)) {
        for (source_position in seq_along(source_element_names)) {
          if (!is.null(source_element_names[[source_position]])) {
            data.table::setattr(
              .subset2(result, source_position),
              "names",
              source_element_names[[source_position]]
            )
          }
        }
      }
      cloned_element_names <- attr(.subset2(result, position), "names", exact = TRUE)
      if (!identical(library, "base")) {
        result <- library_assign(result, column_count + 1L, list(.subset2(result, position)), c(frame_names, new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::setattr(result, "names", frame_names)
        data.table::set(result, j = new_name, value = .subset2(result, position))
        if (!is.null(cloned_element_names)) {
          data.table::setattr(.subset2(result, storage_length(result)), "names", cloned_element_names)
        }
      } else {
        columns <- unclass(result)
        columns[[storage_length(columns) + 1L]] <- .subset2(columns, position)
        result <- structure(columns, names = c(frame_names, new_name), row.names = .row_names_info(result, type = 0L), class = class(result))
      }
      result
    }

    expression_finite_values <- function(values) {
      values <- suppressWarnings(as.double(values))
      values[!is.finite(values)] <- NA_real_
      values
    }

    expression_coalesce <- function(values) {
      result <- values[[1L]]
      if (length(values) > 1L) {
        for (index in seq.int(2L, length(values))) {
          missing <- is.na(result)
          if (any(missing)) result[missing] <- values[[index]][missing]
        }
      }
      result
    }

    expression_concat <- function(values) {
      missing <- Reduce(`|`, lapply(values, is.na))
      result <- do.call(paste0, values)
      result[missing] <- NA_character_
      unname(result)
    }

    expression_value_column <- function(descriptor, node, expected, label) {
      resolved <- resolve_column_reference(node$column, descriptor, paste0(label, ".column"))
      column <- descriptor$schema[[resolved$position]]
      if (is_private_column_name(column$name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!identical(column$type, node$columnType)) {
        abort("invalid-view-query", sprintf("%s column type no longer matches the captured schema", label))
      }
      mapped <- switch(
        column$type,
        integer = "number",
        float = "number",
        decimal = "number",
        string = "string",
        boolean = "boolean",
        NULL
      )
      if (is.null(mapped) || !identical(mapped, expected)) {
        abort("invalid-view-query", sprintf("%s does not match the expected expression type", label))
      }
      list(position = resolved$position, column = column)
    }

    expression_values_at <- function(source, descriptor, node, expected, label = "expression") {
      row_count <- nrow(source)
      kind <- node$kind
      if (identical(kind, "literal")) {
        value <- node$value
        if (is.null(value)) {
          return(switch(expected, number = rep.int(NA_real_, row_count), string = rep.int(NA_character_, row_count), boolean = rep.int(NA, row_count)))
        }
        return(switch(
          expected,
          number = rep.int(as.double(value), row_count),
          string = rep.int(as.character(value), row_count),
          boolean = rep.int(as.logical(value), row_count)
        ))
      }
      if (identical(kind, "column")) {
        resolved <- expression_value_column(descriptor, node, expected, label)
        values <- source[[resolved$position]]
        return(switch(
          expected,
          number = expression_finite_values(values),
          string = as.character(values),
          boolean = as.logical(values)
        ))
      }
      if (identical(kind, "condition")) {
        filter <- resolve_view_query(list(
          filters = list(list(
            column = node$column,
            type = node$columnType,
            predicates = list(node$predicate)
          )),
          sorts = list()
        ), descriptor)$filters[[1L]]
        column <- descriptor$schema[[filter$position]]
        if (is_private_column_name(column$name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        return(as.logical(predicate_mask(source[[filter$position]], column, filter$predicates[[1L]])))
      }
      if (identical(kind, "binary")) {
        left <- expression_values_at(source, descriptor, node$left, "number", paste0(label, ".left"))
        right <- expression_values_at(source, descriptor, node$right, "number", paste0(label, ".right"))
        result <- suppressWarnings(switch(
          node$operator,
          add = left + right,
          subtract = left - right,
          multiply = left * right,
          divide = left / right,
          modulo = left - right * floor(left / right),
          power = left^right
        ))
        return(expression_finite_values(result))
      }
      if (identical(kind, "call")) {
        function_name <- node[["function"]]
        arguments <- node$arguments
        if (function_name %in% c("abs", "round", "clip", "log", "sqrt")) {
          value <- expression_values_at(source, descriptor, arguments[[1L]], "number", paste0(label, ".arguments[1]"))
          if (identical(function_name, "abs")) return(expression_finite_values(abs(value)))
          if (identical(function_name, "round")) {
            digits <- as.integer(arguments[[2L]]$value)
            return(expression_finite_values(round(value, digits)))
          }
          if (identical(function_name, "clip")) {
            minimum <- as.double(arguments[[2L]]$value)
            maximum <- as.double(arguments[[3L]]$value)
            return(expression_finite_values(pmin(pmax(value, minimum), maximum)))
          }
          if (identical(function_name, "log")) {
            return(expression_finite_values(suppressWarnings(log(value))))
          }
          return(expression_finite_values(suppressWarnings(sqrt(value))))
        }
        if (identical(function_name, "coalesce")) {
          values <- lapply(seq_along(arguments), function(index) {
            expression_values_at(source, descriptor, arguments[[index]], expected, sprintf("%s.arguments[%d]", label, index))
          })
          result <- expression_coalesce(values)
          if (identical(expected, "number")) return(expression_finite_values(result))
          return(result)
        }
        if (function_name %in% c("lower", "upper", "trim")) {
          value <- expression_values_at(source, descriptor, arguments[[1L]], "string", paste0(label, ".arguments[1]"))
          value <- as.character(value)
          if (identical(function_name, "lower")) return(tolower(value))
          if (identical(function_name, "upper")) return(toupper(value))
          return(trimws(value, whitespace = "[ \t\r\n\x0b\x0c]"))
        }
        if (identical(function_name, "length")) {
          value <- expression_values_at(source, descriptor, arguments[[1L]], "string", paste0(label, ".arguments[1]"))
          return(expression_finite_values(nchar(as.character(value), type = "chars", allowNA = FALSE, keepNA = TRUE)))
        }
        if (identical(function_name, "concat")) {
          values <- lapply(seq_along(arguments), function(index) {
            expression_values_at(source, descriptor, arguments[[index]], "string", sprintf("%s.arguments[%d]", label, index))
          })
          return(expression_concat(values))
        }
        abort("invalid-view-query", sprintf("%s uses an unsupported function", label))
      }
      if (identical(kind, "logic")) {
        operands <- lapply(seq_along(node$operands), function(index) {
          values <- as.logical(expression_values_at(
            source,
            descriptor,
            node$operands[[index]],
            "boolean",
            sprintf("%s.operands[%d]", label, index)
          ))
          values[is.na(values)] <- FALSE
          values
        })
        if (identical(node$operator, "not")) return(!operands[[1L]])
        result <- operands[[1L]]
        for (index in seq.int(2L, length(operands))) {
          result <- if (identical(node$operator, "and")) result & operands[[index]] else result | operands[[index]]
        }
        return(result)
      }
      if (identical(kind, "case")) {
        result <- expression_values_at(source, descriptor, node$otherwise, expected, paste0(label, ".otherwise"))
        if (length(node$branches) > 0L) {
          for (index in rev(seq_along(node$branches))) {
            branch <- node$branches[[index]]
            branch_label <- sprintf("%s.branches[%d]", label, index)
            condition <- as.logical(expression_values_at(
              source,
              descriptor,
              branch$when,
              "boolean",
              paste0(branch_label, ".when")
            ))
            condition[is.na(condition)] <- FALSE
            value <- expression_values_at(source, descriptor, branch$then, expected, paste0(branch_label, ".then"))
            if (any(condition)) result[condition] <- value[condition]
          }
        }
        return(result)
      }
      abort("invalid-view-query", sprintf("%s uses an unsupported expression node", label))
    }

    expression_column_at <- function(
      capture,
      expression,
      new_name,
      result_type,
      first_position = 1L,
      first_name = NULL,
      library = "base"
    ) {
      validate_capture(capture)
      descriptor <- capture$descriptor
      schema <- descriptor$schema
      column_count <- descriptor$shape$columns
      result_type <- scalar_choice(result_type, c("float", "string", "boolean"), "expression result type")
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      source <- read_capture_frame(capture, validated = TRUE)
      if (new_name %in% names(source)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "Expression exceeds the supported R column limit")
      }
      first_position <- whole_number(first_position, "expression source position", column_count)
      if (first_position < 1L || first_position > column_count) {
        abort("stale-column", "the expression source position no longer matches the R dataframe")
      }
      first_position <- as.integer(first_position)
      if (is.null(first_name)) {
        first_name <- schema[[first_position]]$name
      } else {
        first_name <- bounded_utf8(first_name, "first_name", maximum_name_bytes)
        if (!identical(schema[[first_position]]$name, first_name)) {
          abort("stale-column", "the expression source column no longer matches the R dataframe")
        }
      }
      expected <- switch(result_type, float = "number", string = "string", boolean = "boolean")
      values <- expression_values_at(source, descriptor, expression, expected)
      if (identical(expected, "number")) {
        values <- expression_finite_values(values)
      } else if (identical(expected, "string")) {
        values <- as.character(values)
      } else {
        values <- as.logical(values)
      }
      values <- unname(values)
      result <- clone_column_at(source, first_position, first_name, new_name, library)
      if (!identical(library, "base")) {
        result <- library_assign(result, storage_length(result), list(values), names(result), library)
      } else if (identical(frame_flavor(result), "r.data.table")) {
        data.table::set(result, j = new_name, value = values)
      } else {
        columns <- unclass(result)
        columns[[storage_length(columns)]] <- values
        result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
      }
      list(frame = result, nullable = TRUE)
    }

    conditional_column <- function(capture, condition, new_name, result_type, arms, library = "base") {
      validate_capture(capture)
      result_type <- scalar_choice(result_type, c("string", "boolean"), "conditional result type")
      arms <- exact_named_list(arms, c("trueValue", "falseValue", "missingValue"), "conditional arms")
      arms <- arms[c("trueValue", "falseValue", "missingValue")]
      for (name in names(arms)) {
        value <- arms[[name]]
        if (is.null(value)) next
        if (identical(result_type, "string")) {
          arms[name] <- list(bounded_utf8(value, paste0("conditional ", name)))
        } else if (!is.logical(value) || length(value) != 1L || is.na(value) || !is.null(attributes(value))) {
          abort("invalid-view-query", "conditional Boolean arms must be true, false or null")
        }
      }
      resolved <- resolve_view_query(list(filters = list(condition), sorts = list()), capture$descriptor)
      filter <- resolved$filters[[1L]]
      if (length(filter$predicates) != 1L || !is.null(filter$valueFilter)) {
        abort("invalid-view-query", "Conditional Column requires exactly one predicate")
      }
      descriptor <- capture$descriptor$schema[[filter$position]]
      source <- read_capture_frame(capture, validated = TRUE)
      column <- source[[filter$position]]
      predicate <- filter$predicates[[1L]]
      matched <- predicate_mask(column, descriptor, predicate)
      nullary <- predicate$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
      missing <- if (nullary) rep.int(FALSE, storage_length(column)) else {
        masks <- profile_missing_masks(column, descriptor$semantics)
        masks$null | masks$nan
      }
      missing_scalar <- if (identical(result_type, "string")) NA_character_ else NA
      values <- rep.int(missing_scalar, length(matched))
      if (!is.null(arms$trueValue)) values[matched & !missing] <- arms$trueValue
      if (!is.null(arms$falseValue)) values[!matched & !missing] <- arms$falseValue
      if (!is.null(arms$missingValue)) values[missing] <- arms$missingValue
      result <- clone_column_at(source, filter$position, descriptor$name, new_name, library)
      if (!identical(library, "base")) {
        result <- library_assign(result, storage_length(result), list(values), names(result), library)
      } else if (identical(frame_flavor(result), "r.data.table")) {
        data.table::set(result, j = new_name, value = values)
      } else {
        columns <- unclass(result)
        columns[[storage_length(columns)]] <- values
        result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
      }
      list(frame = result, filter = filter,
        nullable = is.null(arms$trueValue) || is.null(arms$falseValue) || (!nullary && is.null(arms$missingValue)))
    }

    dense_rank_values <- function(values, direction) {
      integer64 <- base::is.double(values) && base::identical(base::class(values), "integer64")
      if (!integer64 && !((base::is.integer(values) || base::is.double(values)) && !base::is.object(values))) {
        base::stop("Dense Rank requires a supported numeric column", call. = FALSE)
      }
      if (!base::identical(direction, "asc") && !base::identical(direction, "desc")) {
        base::stop("Dense Rank direction must be asc or desc", call. = FALSE)
      }
      # Serialized integer64 sources need their native methods before missing detection.
      if (integer64 && !base::requireNamespace("bit64", quietly = TRUE)) {
        base::stop("Dense Rank integer64 requires bit64", call. = FALSE)
      }
      result <- base::rep.int(NA_integer_, base::length(values))
      present <- base::which(!base::is.na(values))
      if (base::length(present) != 0L) {
        levels <- base::sort(base::unique(values[present]), decreasing = base::identical(direction, "desc"), na.last = NA, method = "radix")
        result[present] <- base::match(values[present], levels)
      }
      result
    }

    dense_rank_column_at <- function(value, position, old_name, new_name, direction, library = "base") {
      result <- clone_column_at(value, position, old_name, new_name, library)
      ranks <- dense_rank_values(.subset2(result, position), direction)
      if (!identical(library, "base")) {
        result <- library_assign(result, storage_length(result), list(ranks), names(result), library)
      } else if (identical(frame_flavor(result), "r.data.table")) {
        data.table::set(result, j = new_name, value = ranks)
      } else {
        columns <- unclass(result)
        columns[[storage_length(columns)]] <- ranks
        result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
      }
      result
    }

    bin_column_values <- function(values, method, bin_count = NULL, quantile = NULL, thresholds = NULL) {
      if (!method %in% c("equalWidth", "quantile", "custom")) {
        stop("Unsupported binning method", call. = FALSE)
      }
      if (inherits(values, "integer64")) {
        if (!requireNamespace("bit64", quietly = TRUE)) {
          stop("bit64 is required for binning integer64 columns", call. = FALSE)
        }
        missing <- bit64::is.na.integer64(values)
        numeric_values <- suppressWarnings(as.double(values))
        numeric_values[missing] <- NA_real_
      } else {
        numeric_values <- suppressWarnings(as.double(values))
      }
      count <- length(numeric_values)
      if (count == 0L) return(integer())
      valid <- !is.na(numeric_values) & is.finite(numeric_values)
      present <- numeric_values[valid]
      if (length(present) == 0L) return(rep.int(NA_integer_, count))
      if (identical(method, "custom")) {
        cuts <- suppressWarnings(as.double(thresholds))
        if (length(cuts) < 1L || anyNA(cuts) || any(!is.finite(cuts)) || (length(cuts) > 1L && any(diff(cuts) <= 0))) {
          stop("Custom bin thresholds must be finite and strictly ascending", call. = FALSE)
        }
      } else if (identical(method, "equalWidth")) {
        low <- min(present)
        high <- max(present)
        bins <- as.integer(bin_count)
        if (is.na(bins) || bins < 2L || bins > 64L) stop("Bin count must be between 2 and 64", call. = FALSE)
        if (identical(low, high)) {
          cuts <- numeric()
        } else {
          cuts <- vapply(seq_len(bins - 1L), function(index) {
            fraction <- index / bins
            low * (1 - fraction) + high * fraction
          }, double(1L), USE.NAMES = FALSE)
        }
      } else {
        bins <- if (identical(quantile, "quartiles")) 4L else if (identical(quantile, "deciles")) 10L else {
          stop("Quantile bins must use quartiles or deciles", call. = FALSE)
        }
        ordered <- sort(present)
        size <- length(ordered)
        cuts <- vapply(seq_len(bins - 1L), function(index) {
          position <- (size - 1) * index / bins
          lower <- floor(position)
          remainder <- position - lower
          first <- ordered[[lower + 1L]]
          if (remainder == 0) return(first)
          second <- ordered[[lower + 2L]]
          first * (1 - remainder) + second * remainder
        }, double(1L), USE.NAMES = FALSE)
      }
      result <- rep.int(NA_integer_, count)
      present_positions <- which(valid)
      result[present_positions] <- vapply(numeric_values[present_positions], function(value) {
        as.integer(1L + sum(cuts < value))
      }, integer(1L), USE.NAMES = FALSE)
      result
    }

    bin_column_at <- function(value, position, old_name, method, new_name, bin_count = NULL, quantile = NULL, thresholds = NULL, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the bin column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the bin column name no longer matches the R dataframe")
      }
      if (!source_column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid-view-query", "Bin values requires a numeric R column")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "Bin values exceeds the supported R column limit")
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      transformed <- bin_column_values(
        result[[position]],
        method,
        bin_count = bin_count,
        quantile = quantile,
        thresholds = thresholds
      )
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) transformed <- unname(transformed)
        result <- library_assign(result, column_count + 1L, list(transformed), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
      } else {
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(names(result)[seq_len(column_count)], new_name)
      }
      result
    }

    window_function_values <- function(
      function_name,
      row_count,
      partition_columns,
      order_columns,
      order_directions,
      order_nulls,
      value = NULL,
      offset = 1,
      window = NULL
    ) {
      allowed <- c(
        "row_number", "rank", "dense_rank", "lag", "lead", "cumsum", "cummean",
        "cummin", "cummax", "rolling_mean", "rolling_sum", "pct_change", "percent_of_group"
      )
      if (!is.character(function_name) || length(function_name) != 1L || !function_name %in% allowed) {
        stop("Unsupported R window function", call. = FALSE)
      }
      n <- as.integer(row_count)
      ranking <- function_name %in% c("row_number", "rank", "dense_rank")
      numeric_function <- function_name %in% c(
        "cumsum", "cummean", "cummin", "cummax", "rolling_mean", "rolling_sum",
        "pct_change", "percent_of_group"
      )
      if (n == 0L) {
        if (ranking) return(integer())
        if (!numeric_function) {
          if (inherits(value, "integer64") && !requireNamespace("bit64", quietly = TRUE)) {
            stop("bit64 is required for window integer64 columns", call. = FALSE)
          }
          return(value[integer()])
        }
        return(numeric())
      }
      if (!is.list(partition_columns) || !is.list(order_columns) ||
          length(order_columns) != length(order_directions) ||
          length(order_columns) != length(order_nulls)) {
        stop("Window function ordering metadata is inconsistent", call. = FALSE)
      }
      column_missing <- function(column) {
        if (inherits(column, "clock_time_point")) {
          if (!requireNamespace("vctrs", quietly = TRUE)) {
            stop("vctrs is required for window clock timestamps", call. = FALSE)
          }
          return(vctrs::vec_detect_missing(column))
        }
        if (inherits(column, "integer64")) {
          if (!requireNamespace("bit64", quietly = TRUE)) {
            stop("bit64 is required for window integer64 columns", call. = FALSE)
          }
          return(bit64::is.na.integer64(column))
        }
        is.na(column)
      }
      ascending_ranks <- function(column) {
        missing <- column_missing(column)
        ranks <- rep.int(NA_integer_, n)
        present <- which(!missing)
        if (length(present) == 0L) return(ranks)
        if (inherits(column, "clock_time_point")) {
          subset_values <- vctrs::vec_slice(column, present)
          ordered_values <- vctrs::vec_slice(subset_values, vctrs::vec_order(subset_values, direction = "asc"))
          unique_values <- vctrs::vec_unique(ordered_values)
          ranks[present] <- as.integer(vctrs::vec_match(subset_values, unique_values))
          return(ranks)
        }
        if (inherits(column, "integer64")) {
          if (!requireNamespace("bit64", quietly = TRUE)) {
            stop("bit64 is required for window integer64 columns", call. = FALSE)
          }
          text <- bit64::as.character.integer64(column)
          present_text <- text[present]
          negative <- startsWith(present_text, "-")
          digits <- ifelse(negative, substring(present_text, 2L), present_text)
          negative_positions <- which(negative)
          positive_positions <- which(!negative)
          order_group <- function(positions, decreasing) {
            if (length(positions) == 0L) return(integer())
            positions[order(
              nchar(digits[positions], type = "bytes"),
              digits[positions],
              decreasing = decreasing,
              method = "radix"
            )]
          }
          ord <- c(order_group(negative_positions, TRUE), order_group(positive_positions, FALSE))
          sorted_unique <- unique(present_text[ord])
          ranks[present] <- match(present_text, sorted_unique)
          return(ranks)
        }
        if (is.factor(column)) {
          values <- unname(as.integer(column)[present])
        } else if (inherits(column, "Date") || inherits(column, "POSIXct") || inherits(column, "difftime")) {
          values <- unclass(column)
          attributes(values) <- NULL
          values <- as.double(values[present])
        } else if (is.logical(column)) {
          values <- unname(as.integer(column)[present])
        } else {
          values <- unname(column[present])
        }
        ord <- order(values, method = "radix")
        sorted_unique <- unique(values[ord])
        ranks[present] <- match(values, sorted_unique)
        ranks
      }
      partition_code <- function(column) {
        missing <- column_missing(column)
        ranks <- ascending_ranks(column)
        ranks[missing] <- 0L
        ranks
      }
      order_code <- function(column, direction, nulls) {
        missing <- column_missing(column)
        ranks <- ascending_ranks(column)
        present <- !missing
        size <- if (any(present)) max(ranks[present]) else 0L
        if (identical(direction, "desc") && any(present)) ranks[present] <- size - ranks[present] + 1L
        ranks[missing] <- if (identical(nulls, "first")) 0L else size + 1L
        ranks
      }
      if (length(partition_columns) == 0L) {
        groups <- list(seq_len(n))
      } else {
        partition_codes <- lapply(partition_columns, partition_code)
        partition_keys <- do.call(paste, c(partition_codes, sep = "\r"))
        groups <- unname(split(seq_len(n), match(partition_keys, unique(partition_keys))))
      }
      order_codes <- lapply(seq_along(order_columns), function(index) {
        order_code(order_columns[[index]], order_directions[[index]], order_nulls[[index]])
      })
      order_keys <- if (length(order_codes) == 0L) NULL else do.call(paste, c(order_codes, sep = "\r"))
      order_group_rows <- function(rows) {
        if (length(rows) <= 1L) return(rows)
        keys <- c(lapply(order_codes, function(code) code[rows]), list(rows))
        rows[do.call(order, c(keys, list(method = "radix")))]
      }
      if (ranking) {
        result <- integer(n)
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          count <- length(ordered)
          if (identical(function_name, "row_number")) {
            result[ordered] <- seq_len(count)
          } else if (length(order_codes) == 0L || count == 1L) {
            result[ordered] <- 1L
          } else {
            keys <- order_keys[ordered]
            changed <- c(TRUE, keys[-1L] != keys[-count])
            if (identical(function_name, "rank")) {
              starts <- seq_len(count)[changed]
              result[ordered] <- starts[cumsum(changed)]
            } else {
              result[ordered] <- cumsum(changed)
            }
          }
        }
        return(result)
      }
      if (!numeric_function) {
        if (is.null(value)) stop("Window lag and lead require a value column", call. = FALSE)
        if (inherits(value, "integer64") && !requireNamespace("bit64", quietly = TRUE)) {
          stop("bit64 is required for window integer64 columns", call. = FALSE)
        }
        if (inherits(value, "clock_time_point") && !requireNamespace("vctrs", quietly = TRUE)) {
          stop("vctrs is required for window clock timestamps", call. = FALSE)
        }
        result <- value[rep.int(NA_integer_, n)]
        step_offset <- as.integer(offset)
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          count <- length(ordered)
          positions <- seq_len(count)
          source_positions <- if (identical(function_name, "lag")) {
            positions - step_offset
          } else {
            positions + step_offset
          }
          keep <- source_positions >= 1L & source_positions <= count
          if (any(keep)) result[ordered[keep]] <- value[ordered[source_positions[keep]]]
        }
        if (!inherits(result, "clock_time_point") && !is.null(attr(result, "names", exact = TRUE))) {
          attr(result, "names") <- NULL
        }
        return(result)
      }
      if (is.null(value)) stop("Window calculation requires a value column", call. = FALSE)
      if (inherits(value, "integer64")) {
        if (!requireNamespace("bit64", quietly = TRUE)) {
          stop("bit64 is required for window integer64 columns", call. = FALSE)
        }
        values <- suppressWarnings(as.double(value))
      } else {
        values <- as.double(value)
      }
      values[is.nan(values)] <- NA_real_
      result <- rep.int(NA_real_, n)
      if (identical(function_name, "cumsum")) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          chunk <- values[ordered]
          present <- !is.na(chunk)
          if (!any(present)) next
          totals <- cumsum(ifelse(present, chunk, 0))
          result[ordered[present]] <- totals[present]
        }
      } else if (identical(function_name, "cummean")) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          chunk <- values[ordered]
          present <- !is.na(chunk)
          if (!any(present)) next
          totals <- cumsum(ifelse(present, chunk, 0))
          counts <- cumsum(present)
          result[ordered[present]] <- totals[present] / counts[present]
        }
      } else if (function_name %in% c("cummin", "cummax")) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          chunk <- values[ordered]
          present <- !is.na(chunk)
          if (!any(present)) next
          fill <- if (identical(function_name, "cummin")) Inf else -Inf
          running <- if (identical(function_name, "cummin")) cummin(ifelse(present, chunk, fill)) else cummax(ifelse(present, chunk, fill))
          result[ordered[present]] <- running[present]
        }
      } else if (function_name %in% c("rolling_mean", "rolling_sum")) {
        step_window <- if (is.null(window)) 1L else as.integer(window)
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          chunk <- values[ordered]
          running <- 0
          count <- 0L
          for (position in seq_along(chunk)) {
            current <- chunk[[position]]
            if (!is.na(current)) {
              running <- running + current
              count <- count + 1L
            }
            expired_position <- position - step_window
            if (expired_position >= 1L) {
              expired <- chunk[[expired_position]]
              if (!is.na(expired)) {
                running <- running - expired
                count <- count - 1L
              }
            }
            if (count > 0L) {
              result[ordered[[position]]] <- if (identical(function_name, "rolling_sum")) running else running / count
            }
          }
        }
      } else if (identical(function_name, "pct_change")) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          previous <- NA_real_
          for (position in seq_along(ordered)) {
            current <- values[ordered[[position]]]
            if (position > 1L && !is.na(previous) && !is.na(current) && previous != 0) {
              result[ordered[[position]]] <- (current - previous) / previous
            }
            previous <- current
          }
        }
      } else if (identical(function_name, "percent_of_group")) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          chunk <- values[ordered]
          present <- !is.na(chunk)
          if (!any(present)) next
          total <- sum(chunk[present])
          if (is.na(total) || total == 0) next
          result[ordered[present]] <- chunk[present] * 100 / total
        }
      } else {
        stop("Unsupported R window function", call. = FALSE)
      }
      result
    }

    window_function_column_at <- function(
      value,
      function_name,
      partition_positions,
      partition_names,
      order_positions,
      order_names,
      order_directions,
      order_nulls,
      column_position = NULL,
      column_name = NULL,
      offset = 1,
      window = NULL,
      new_name,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      row_count <- inspected$descriptor$shape$rows
      function_name <- bounded_utf8(function_name, "function_name", 32L)
      allowed <- c(
        "row_number", "rank", "dense_rank", "lag", "lead", "cumsum", "cummean",
        "cummin", "cummax", "rolling_mean", "rolling_sum", "pct_change", "percent_of_group"
      )
      if (!function_name %in% allowed) abort("invalid-view-query", "Unsupported R window function")
      supported_kinds <- c(
        "character", "factor", "integer", "integer64", "double", "logical",
        "date", "datetime", "clock_datetime", "difftime"
      )
      validate_window_references <- function(positions, names, label, maximum) {
        if (
          !is.numeric(positions) ||
            anyNA(positions) ||
            any(!is.finite(positions)) ||
            any(positions != floor(positions)) ||
            length(positions) > maximum ||
            any(positions < 1L) ||
            any(positions > column_count) ||
            anyDuplicated(positions)
        ) {
          abort("stale-column", sprintf("the window %s positions no longer match the R dataframe", label))
        }
        positions <- as.integer(positions)
        if (!is.character(names) || anyNA(names) || length(names) != length(positions)) {
          abort("stale-column", sprintf("the window %s names no longer match the R dataframe", label))
        }
        names <- vapply(seq_along(names), function(index) {
          name <- bounded_utf8(names[[index]], sprintf("%s_names[[%d]]", label, index), maximum_name_bytes)
          if (!identical(inspected$descriptor$schema[[positions[[index]]]]$name, name)) {
            abort("stale-column", sprintf("the window %s names no longer match the R dataframe", label))
          }
          if (is_private_column_name(name)) {
            abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
          }
          name
        }, character(1L), USE.NAMES = FALSE)
        if (length(positions) > 0L) {
          compatible <- vapply(positions, function(position) {
            inspected$descriptor$schema[[position]]$semantics$kind %in% supported_kinds
          }, logical(1L))
          if (!all(compatible)) abort("invalid-view-query", sprintf("Window %s requires orderable scalar R columns", label))
        }
        list(positions = positions, names = names)
      }
      partition <- validate_window_references(partition_positions, partition_names, "partition", 8L)
      order <- validate_window_references(order_positions, order_names, "order", 8L)
      if (
        !is.character(order_directions) ||
          anyNA(order_directions) ||
          length(order_directions) != length(order$positions) ||
          any(!order_directions %in% c("asc", "desc")) ||
          !is.character(order_nulls) ||
          anyNA(order_nulls) ||
          length(order_nulls) != length(order$positions) ||
          any(!order_nulls %in% c("first", "last"))
      ) {
        abort("invalid-view-query", "the window ordering rules are invalid")
      }
      ranking <- function_name %in% c("row_number", "rank", "dense_rank")
      numeric_function <- function_name %in% c(
        "cumsum", "cummean", "cummin", "cummax", "rolling_mean", "rolling_sum",
        "pct_change", "percent_of_group"
      )
      value_position <- NULL
      if (ranking) {
        if (!is.null(column_position) || !is.null(column_name)) {
          abort("invalid-view-query", sprintf("%s does not accept a value column", function_name))
        }
      } else {
        if (is.null(column_position) || is.null(column_name)) {
          abort("invalid-view-query", sprintf("%s requires a value column", function_name))
        }
        value_position <- whole_number(column_position, "column position", column_count)
        if (value_position < 1L) abort("stale-column", "the window value column position no longer matches the R dataframe")
        value_position <- as.integer(value_position)
        column_name <- bounded_utf8(column_name, "column_name", maximum_name_bytes)
        if (!identical(inspected$descriptor$schema[[value_position]]$name, column_name)) {
          abort("stale-column", "the window value column name no longer matches the R dataframe")
        }
        if (is_private_column_name(column_name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        kind <- inspected$descriptor$schema[[value_position]]$semantics$kind
        if (!kind %in% supported_kinds) {
          abort("invalid-view-query", "Window value columns must be orderable scalar R columns")
        }
        if (numeric_function && !kind %in% c("integer", "integer64", "double")) {
          abort("invalid-view-query", sprintf("%s requires a numeric R column", function_name))
        }
      }
      offset <- whole_number(offset, "offset", 1000000)
      if (offset < 1L) abort("invalid-view-query", "Window offset must be positive")
      offset <- as.integer(offset)
      if (is.null(window)) {
        if (function_name %in% c("rolling_mean", "rolling_sum")) {
          abort("invalid-view-query", sprintf("%s requires a window size", function_name))
        }
      } else {
        if (!function_name %in% c("rolling_mean", "rolling_sum")) {
          abort("invalid-view-query", "A window size is only valid for rolling window functions")
        }
        window <- whole_number(window, "window", 1000000)
        if (window < 1L) abort("invalid-view-query", "Window size must be positive")
        window <- as.integer(window)
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (any(names(value) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "Window function exceeds the supported R column limit")
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      partition_columns <- lapply(partition$positions, function(position) .subset2(result, position))
      order_columns <- lapply(order$positions, function(position) .subset2(result, position))
      value_column <- if (is.null(value_position)) NULL else .subset2(result, value_position)
      values <- window_function_values(
        function_name,
        row_count,
        partition_columns,
        order_columns,
        order_directions,
        order_nulls,
        value_column,
        offset,
        window
      )
      if (!identical(library, "base")) {
        result <- library_assign(result, column_count + 1L, list(values), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = values)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- values
        names(result) <- c(original_names, new_name)
      }
      result
    }

    slice_row_positions <- function(row_count, mode, count = NULL, percentage = NULL, seed = NULL, strata = NULL) {
      row_count <- as.integer(row_count)
      if (identical(mode, "first")) {
        if (is.null(count)) stop("sliceRows requires count for first mode", call. = FALSE)
        kept <- as.integer(min(row_count, count))
        if (kept <= 0L) return(integer())
        return(seq_len(kept))
      }
      if (identical(mode, "last")) {
        if (is.null(count)) stop("sliceRows requires count for last mode", call. = FALSE)
        kept <- as.integer(min(row_count, count))
        if (kept <= 0L) return(integer())
        return(seq.int(row_count - kept + 1L, row_count))
      }
      if (!identical(mode, "random")) stop("sliceRows mode must be first, last, or random", call. = FALSE)
      if (is.null(seed)) stop("sliceRows random mode requires seed", call. = FALSE)
      if (is.null(count) == is.null(percentage)) {
        stop("sliceRows random mode requires exactly one of count or percentage", call. = FALSE)
      }
      target <- if (!is.null(count)) {
        min(row_count, count)
      } else {
        min(row_count, ceiling(row_count * percentage / 100))
      }
      target <- as.integer(target)
      if (target <= 0L) return(integer())
      if (target >= row_count) return(seq_len(row_count))
      positions <- seq_len(row_count)
      x <- (((positions + seed) %% 94906249) * 48271) %% 94906249
      keys <- (x * x) %% 94906249
      if (is.null(strata)) {
        return(sort.int(as.integer(order(keys, positions, method = "radix")[seq_len(target)])))
      }
      values <- strata
      if (is.factor(values)) values <- as.character(values)
      missing <- is.na(values)
      codes <- integer(row_count)
      present <- which(!missing)
      group_count <- 0L
      if (length(present) > 0L) {
        present_values <- values[present]
        present_codes <- match(present_values, unique(present_values))
        codes[present] <- present_codes
        group_count <- max(present_codes)
      }
      if (any(missing)) {
        group_count <- group_count + 1L
        codes[missing] <- group_count
      }
      sizes <- tabulate(codes, nbins = group_count)
      first <- match(seq_len(group_count), codes)
      shares <- as.double(target) * sizes
      quotas <- as.integer(shares %/% row_count)
      remainders <- shares %% row_count
      assigned <- sum(quotas)
      group_order <- order(-remainders, first, method = "radix")
      if (target > assigned) {
        extra <- group_order[seq_len(target - assigned)]
        quotas[extra] <- quotas[extra] + 1L
      }
      ordered <- order(codes, keys, positions, method = "radix")
      offsets <- c(0L, cumsum(sizes))[seq_len(group_count)]
      ranks <- seq_len(row_count) - offsets[codes[ordered]]
      selected <- ordered[ranks <= quotas[codes[ordered]]]
      sort.int(as.integer(selected))
    }

    slice_rows_at <- function(
      value,
      mode,
      count = NULL,
      percentage = NULL,
      seed = NULL,
      stratify_position = NULL,
      stratify_name = NULL,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      if (!is.character(mode) || length(mode) != 1L || is.na(mode) || !mode %in% c("first", "last", "random")) {
        abort("invalid-view-query", "sliceRows.mode must be first, last, or random")
      }
      row_count <- as.integer(inspected$descriptor$shape$rows)
      strata <- NULL
      if (!is.null(stratify_position)) {
        column_count <- inspected$descriptor$shape$columns
        position <- whole_number(stratify_position, "sliceRows stratify position", column_count)
        if (position < 1L || position > column_count) {
          abort("stale-column", "The sliceRows stratify column position no longer matches the R dataframe")
        }
        position <- as.integer(position)
        stratify_name <- bounded_utf8(stratify_name, "sliceRows stratify name", maximum_name_bytes)
        column <- inspected$descriptor$schema[[position]]
        if (!identical(column$name, stratify_name)) {
          abort("stale-column", "The sliceRows stratify column name no longer matches the R dataframe")
        }
        if (!column$semantics$kind %in% c(
          "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
        )) {
          abort("invalid-view-query", "sliceRows can stratify only by an orderable scalar column")
        }
        strata <- .subset2(value, position)
      }
      positions <- slice_row_positions(row_count, mode, count, percentage, seed, strata)
      subset_rows_at(value, inspected, positions, library)
    }

    combine_text_values <- function(columns, delimiter, null_handling) {
      row_count <- if (length(columns) == 0L) 0L else length(columns[[1L]])
      if (row_count == 0L) return(character())
      values <- lapply(columns, function(column) {
        unname(if (is.factor(column)) as.character(column) else as.character(unclass(column)))
      })
      if (identical(null_handling, "emptyString")) {
        filled <- lapply(values, function(column) {
          column[is.na(column)] <- ""
          column
        })
        return(unname(do.call(paste, c(filled, list(sep = delimiter)))))
      }
      missing <- lapply(values, is.na)
      if (identical(null_handling, "propagateNull")) {
        any_missing <- Reduce(`|`, missing)
        filled <- lapply(values, function(column) {
          column[is.na(column)] <- ""
          column
        })
        result <- do.call(paste, c(filled, list(sep = delimiter)))
        result[any_missing] <- NA_character_
        return(unname(result))
      }
      if (!identical(null_handling, "skipNulls")) {
        stop("combineColumns null handling must be skipNulls, propagateNull, or emptyString", call. = FALSE)
      }
      present <- !do.call(cbind, missing)
      filled <- lapply(values, function(column) {
        column[is.na(column)] <- ""
        column
      })
      result <- character(row_count)
      complete <- rowSums(!present) == 0L
      if (any(complete)) {
        complete_values <- lapply(filled, `[`, complete)
        result[complete] <- do.call(paste, c(complete_values, list(sep = delimiter)))
      }
      partial <- which(rowSums(present) > 0L & !complete)
      for (row in partial) {
        row_values <- vapply(filled, `[[`, character(1L), row)
        result[[row]] <- paste(row_values[present[row, ]], collapse = delimiter)
      }
      unname(result)
    }

    combine_columns_at <- function(value, positions, expected_names, delimiter, null_handling, new_name, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      resolved <- resolve_row_operation_columns(value, positions, expected_names, "combine-columns")
      positions <- resolved$positions
      if (length(positions) < 2L || length(positions) > 16L) {
        abort("invalid-view-query", "Combine columns requires 2 to 16 columns")
      }
      for (position in positions) {
        if (!resolved$inspected$descriptor$schema[[position]]$semantics$kind %in% c("character", "factor")) {
          abort("invalid-view-query", "Combine columns can join only text columns")
        }
      }
      delimiter <- bounded_utf8(delimiter, "delimiter", maximum_text_bytes)
      if (identical(delimiter, "")) {
        abort("invalid-view-query", "combineColumns.delimiter must be a non-empty string")
      }
      if (!is.character(null_handling) || length(null_handling) != 1L || is.na(null_handling) ||
          !null_handling %in% c("skipNulls", "propagateNull", "emptyString")) {
        abort("invalid-view-query", "combineColumns.nullHandling must be skipNulls, propagateNull, or emptyString")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "Combine columns output name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (new_name %in% names(value)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (resolved$inspected$descriptor$shape$columns >= maximum_columns) {
        abort("invalid-view-query", "Combine columns exceeds the supported R column limit")
      }
      transformed <- combine_text_values(
        lapply(positions, function(position) .subset2(value, position)),
        delimiter,
        null_handling
      )
      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        result <- library_assign(result, length(result) + 1L, list(transformed), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(original_names, new_name)
      }
      result
    }

    by_example_column_at <- function(value, positions, expected_names, new_name, result_kind, evaluator, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      row_count <- inspected$descriptor$shape$rows
      if (
        !is.numeric(positions) ||
          anyNA(positions) ||
          any(!is.finite(positions)) ||
          any(positions != floor(positions)) ||
          length(positions) == 0L ||
          length(positions) > 16L ||
          any(positions < 1L) ||
          any(positions > column_count) ||
          anyDuplicated(positions)
      ) {
        abort("stale-column", "the by-example source positions no longer match the R dataframe")
      }
      positions <- as.integer(positions)
      if (
        !is.character(expected_names) ||
          anyNA(expected_names) ||
          length(expected_names) != length(positions)
      ) {
        abort("stale-column", "the by-example source names no longer match the R dataframe")
      }
      expected_names <- vapply(seq_along(expected_names), function(index) {
        bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
      }, character(1L), USE.NAMES = FALSE)
      source_schema <- plain_metadata_storage(inspected$descriptor$schema)
      source_names <- vapply(source_schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
      actual_names <- source_names[positions]
      if (!identical(actual_names, expected_names)) {
        abort("stale-column", "the by-example source names no longer match the R dataframe")
      }
      if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (new_name %in% source_names) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "byExample exceeds the supported R column limit")
      }
      if (
        !is.character(result_kind) || length(result_kind) != 1L || is.na(result_kind) ||
          !result_kind %in% c(
            "character", "factor", "integer", "integer64", "double", "logical",
            "date", "datetime", "clock_datetime", "difftime"
          )
      ) {
        abort("internal-error", "the by-example result kind is invalid")
      }
      clock_result <- identical(result_kind, "clock_datetime")
      if (!is.function(evaluator)) abort("internal-error", "the by-example evaluator must be a function")

      operation_budget <- new_payload_budget()

      source_element_names <- if (identical(inspected$flavor, "r.data.table")) {
        lapply(seq_len(column_count), function(position) {
          attr(.subset2(value, position), "names", exact = TRUE)
        })
      } else {
        NULL
      }
      result <- isolated_snapshot(value, inspected$flavor)
      if (!is.null(source_element_names)) {
        for (position in seq_len(column_count)) {
          if (!is.null(source_element_names[[position]])) {
            data.table::setattr(.subset2(result, position), "names", source_element_names[[position]])
          }
        }
      }
      output_matches_kind <- function(output) {
        switch(
          result_kind,
          character = is.character(output) && !is.object(output),
          factor = typeof(output) == "integer" &&
            (identical(class(output), "factor") || identical(class(output), c("ordered", "factor"))),
          integer = is.integer(output) && !is.object(output),
          integer64 = typeof(output) == "double" && identical(class(output), "integer64"),
          double = is.double(output) && !is.object(output),
          logical = is.logical(output) && !is.object(output),
          date = typeof(output) == "double" && identical(class(output), "Date"),
          datetime = typeof(output) == "double" && identical(class(output), c("POSIXct", "POSIXt")),
          difftime = typeof(output) == "double" && identical(class(output), "difftime"),
          FALSE
        )
      }
      output_attributes_are_bounded <- function(output_attributes) {
        fields <- names(output_attributes)
        switch(
          result_kind,
          factor = length(fields) == 2L && all(fields %in% c("levels", "class")),
          integer64 = identical(fields, "class"),
          date = identical(fields, "class"),
          datetime = identical(fields, "class") ||
            (length(fields) == 2L && all(fields %in% c("class", "tzone"))),
          difftime = length(fields) == 2L && all(fields %in% c("class", "units")),
          character = length(fields) == 0L,
          integer = length(fields) == 0L,
          double = length(fields) == 0L,
          logical = length(fields) == 0L,
          FALSE
        )
      }
      charge_metadata_text <- function(value, label, maximum_bytes, allow_asis = FALSE) {
        metadata_attributes <- attributes(value)
        if (!is.null(metadata_attributes)) {
          if (
            !isTRUE(allow_asis) ||
              !identical(names(metadata_attributes), "class") ||
              !identical(metadata_attributes$class, "AsIs") ||
              !is.null(attributes(metadata_attributes$class))
          ) {
            abort("invalid-view-query", sprintf("%s has unsupported nested attributes", label))
          }
          spend_operation_output_budget(
            operation_budget,
            character_vector_slot_bytes + nchar("AsIs", type = "bytes"),
            label
          )
        }
        plain <- plain_metadata_storage(value)
        if (!is.character(plain) || anyNA(plain)) {
          abort("invalid-view-query", sprintf("%s must contain non-missing text", label))
        }
        spend_operation_output_budget(
          operation_budget,
          as.double(storage_length(plain)) * character_vector_slot_bytes,
          label
        )
        for (index in seq_along(plain)) {
          item <- bounded_utf8(plain[[index]], sprintf("%s %d", label, index), maximum_bytes)
          spend_operation_output_budget(operation_budget, nchar(item, type = "bytes"), label)
        }
        plain
      }
      transformed_storage <- switch(
        result_kind,
        character = rep.int(NA_character_, row_count),
        factor = rep.int(NA_integer_, row_count),
        integer = rep.int(NA_integer_, row_count),
        logical = rep.int(NA, row_count),
        clock_datetime = NULL,
        rep.int(NA_real_, row_count)
      )
      transformed_attributes <- NULL
      transformed_names <- NULL
      output_has_names <- NULL
      # The evaluator chunks and deduplicates rows itself, so the columns are evaluated in one pass.
      ranges <- list(seq_len(row_count))
      if (clock_result) {
        # Only a column copy yields a clock result, so it is evaluated once on the whole columns.
        clock_output <- tryCatch(
          evaluator(lapply(positions, function(position) .subset2(result, position))),
          openwrangler_r_frame_error = function(error) stop(error),
          error = function(error) abort("invalid-view-query", "the by-example program could not be evaluated")
        )
        if (!clock_is_column(clock_output) || vctrs::vec_size(clock_output) != row_count) {
          abort("invalid-view-query", "the by-example program returned an invalid R column")
        }
        ranges <- list()
      }
      for (row_positions in ranges) {
        transformed_chunk <- tryCatch(
          evaluator(lapply(positions, function(position) .subset2(result, position))),
          openwrangler_r_frame_error = function(error) stop(error),
          error = function(error) abort("invalid-view-query", "the by-example program could not be evaluated")
        )
        if (
          is.null(transformed_chunk) ||
            is.data.frame(transformed_chunk) ||
            is.list(transformed_chunk) ||
            is.matrix(transformed_chunk) ||
            !is.atomic(transformed_chunk) ||
            storage_length(transformed_chunk) != length(row_positions) ||
            is.raw(transformed_chunk) ||
            is.complex(transformed_chunk) ||
            !output_matches_kind(transformed_chunk)
        ) {
          abort("invalid-view-query", "the by-example program returned an invalid R column")
        }
        chunk_attributes <- attributes(transformed_chunk)
        chunk_names <- plain_metadata_storage(chunk_attributes$names)
        if (!is.null(chunk_attributes)) chunk_attributes$names <- NULL
        if (!output_attributes_are_bounded(chunk_attributes %||% list())) {
          abort("invalid-view-query", "the by-example program returned unsupported R column attributes")
        }
        if (
          is.null(transformed_attributes) &&
            result_kind %in% c("factor", "integer64", "date", "datetime", "difftime")
        ) {
          output_class <- charge_metadata_text(
            attr(transformed_chunk, "class", exact = TRUE),
            "byExample output class",
            maximum_name_bytes
          )
          if (!identical(output_class, class(transformed_chunk))) {
            abort("invalid-view-query", "the by-example program returned invalid class metadata")
          }
        }
        if (identical(result_kind, "factor")) {
          raw_factor_levels <- attr(transformed_chunk, "levels", exact = TRUE)
          factor_levels <- plain_metadata_storage(raw_factor_levels)
          factor_codes <- unclass(transformed_chunk)
          if (
            !is.integer(factor_codes) ||
              any(!is.na(factor_codes) & (factor_codes < 1L | factor_codes > length(factor_levels)))
          ) {
            abort("invalid-view-query", "the by-example program returned invalid factor codes")
          }
          if (is.null(transformed_attributes)) {
            factor_levels <- charge_metadata_text(
              raw_factor_levels,
              "byExample factor levels",
              maximum_text_bytes,
              allow_asis = TRUE
            )
            if (
              !is.character(factor_levels) || anyNA(factor_levels) ||
                anyDuplicated(factor_levels) || length(factor_levels) > maximum_factor_levels
            ) {
              abort("invalid-view-query", "the by-example program returned invalid factor levels")
            }
          }
        }
        if (is.null(transformed_attributes) && identical(result_kind, "datetime")) {
          raw_timezone <- attr(transformed_chunk, "tzone", exact = TRUE)
          if (!is.null(raw_timezone)) {
            timezone <- charge_metadata_text(
              raw_timezone,
              "byExample datetime timezone",
              maximum_name_bytes,
              allow_asis = TRUE
            )
            if (storage_length(timezone) != 1L) {
              abort("invalid-view-query", "the by-example program returned an invalid datetime timezone")
            }
          }
        }
        if (is.null(transformed_attributes) && identical(result_kind, "difftime")) {
          units <- charge_metadata_text(
            attr(transformed_chunk, "units", exact = TRUE),
            "byExample difftime units",
            maximum_name_bytes,
            allow_asis = TRUE
          )
          if (
            storage_length(units) != 1L ||
              !units[[1L]] %in% c("secs", "mins", "hours", "days", "weeks")
          ) {
            abort("invalid-view-query", "the by-example program returned invalid difftime units")
          }
        }
        if (is.null(transformed_attributes)) {
          transformed_attributes <- chunk_attributes %||% list()
          output_has_names <- !is.null(chunk_names)
          if (isTRUE(output_has_names)) transformed_names <- rep.int(NA_character_, row_count)
        } else if (
          !identical(transformed_attributes, chunk_attributes %||% list()) ||
            !identical(output_has_names, !is.null(chunk_names))
        ) {
          abort("invalid-view-query", "the by-example program returned inconsistent chunk attributes")
        }
        if (isTRUE(output_has_names)) {
          if (!is.character(chunk_names) || length(chunk_names) != length(row_positions)) {
            abort("invalid-view-query", "the by-example program returned invalid output names")
          }
          transformed_names[row_positions] <- bounded_utf8_column(chunk_names, function(item, index) {
            bounded_utf8(item, sprintf("byExample output name row %d", row_positions[[index]]), maximum_text_bytes)
          })
        }
        if (identical(result_kind, "character")) {
          transformed_chunk <- bounded_utf8_column(transformed_chunk, function(item, index) {
            bounded_utf8(item, sprintf("byExample output row %d", row_positions[[index]]), maximum_text_bytes)
          })
        }
        transformed_storage[row_positions] <- unclass(transformed_chunk)
      }
      transformed <- if (clock_result) clock_output else transformed_storage
      final_attributes <- transformed_attributes %||% list()
      if (isTRUE(output_has_names)) final_attributes$names <- transformed_names
      if (length(final_attributes) > 0L) attributes(transformed) <- final_attributes

      transformed_names <- if (clock_result) NULL else attr(transformed, "names", exact = TRUE)
      if (!identical(library, "base")) {
        result <- library_assign(result, column_count + 1L, list(transformed), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
        result <- repair_data_table_self_reference(result)
        for (position in seq_len(column_count)) {
          if (!is.null(source_element_names[[position]])) {
            data.table::setattr(.subset2(result, position), "names", source_element_names[[position]])
          }
        }
        if (!is.null(transformed_names)) {
          data.table::setattr(.subset2(result, column_count + 1L), "names", transformed_names)
        }
      } else {
        result_classes <- class(result)
        class(result) <- NULL
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(source_names, new_name)
        if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
        class(result) <- result_classes
      }

      appended <- inspect_frame(
        result,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      retained_schema <- plain_metadata_storage(appended$descriptor$schema)[seq_len(column_count)]
      if (
        !identical(appended$flavor, inspected$flavor) ||
          appended$descriptor$shape$rows != row_count ||
          appended$descriptor$shape$columns != column_count + 1L ||
          !identical(retained_schema, source_schema) ||
          !identical(
            plain_metadata_storage(appended$descriptor$frameSemantics$classes),
            plain_metadata_storage(inspected$descriptor$frameSemantics$classes)
          ) ||
          !identical(
            appended$descriptor$frameSemantics$rowNames,
            inspected$descriptor$frameSemantics$rowNames
          ) ||
          !identical(
            plain_metadata_storage(appended$descriptor$frameSemantics$keyColumnIds),
            plain_metadata_storage(inspected$descriptor$frameSemantics$keyColumnIds)
          )
      ) {
        abort("internal-error", "the by-example transform changed retained R frame semantics")
      }
      result
    }

    categorical_result_guard <- new.env(parent = emptyenv())
    lockEnvironment(categorical_result_guard, bindings = TRUE)

    categorical_source_signature <- function(descriptor) {
      schema <- plain_metadata_storage(descriptor$schema)
      schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      key_ids <- plain_metadata_storage(descriptor$frameSemantics$keyColumnIds)
      key_positions <- match(key_ids, schema_ids)
      if (anyNA(key_positions)) {
        abort("internal-error", "an R categorical source has invalid data.table key metadata")
      }
      frame_classes <- unclass(descriptor$frameSemantics$classes)
      attributes(frame_classes) <- NULL
      list(
        dataframeFlavor = descriptor$dataframeFlavor,
        shape = descriptor$shape,
        frameClasses = frame_classes,
        rowNames = descriptor$frameSemantics$rowNames,
        keyPositions = as.integer(key_positions),
        columns = lapply(schema, function(column) {
          list(
            name = column$name,
            rawType = column$rawType,
            type = column$type,
            semantics = column$semantics
          )
        })
      )
    }

    new_categorical_result <- function(
      value,
      source_positions,
      categorical_positions,
      generated_names,
      source_descriptor
    ) {
      result <- new.env(parent = emptyenv())
      result$value <- value
      result$sourcePositions <- as.integer(source_positions)
      result$categoricalPositions <- as.integer(categorical_positions)
      result$generatedNames <- unname(generated_names)
      result$sourceSignature <- categorical_source_signature(source_descriptor)
      result$guard <- categorical_result_guard
      class(result) <- "openwrangler_r_categorical_result"
      lockEnvironment(result, bindings = TRUE)
      result
    }

    plain_atomic_storage <- function(value) {
      result <- unclass(value)
      attributes(result) <- NULL
      result
    }

    categorical_utf8_order <- function(values) {
      if (length(values) == 0L) return(integer())
      keys <- vapply(values, function(value) {
        paste(sprintf("%02x", as.integer(charToRaw(value))), collapse = "")
      }, character(1L), USE.NAMES = FALSE)
      base::order(keys, seq_along(keys), method = "radix")
    }

    validate_categorical_flags <- function(drop_original, operation) {
      if (!is.logical(drop_original) || length(drop_original) != 1L || is.na(drop_original)) {
        abort("invalid-view-query", sprintf("%s.dropOriginal must be TRUE or FALSE", operation))
      }
      drop_original
    }

    resolve_categorical_columns_at <- function(value, positions, expected_names, operation) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      if (
        !is.numeric(positions) ||
          anyNA(positions) ||
          any(!is.finite(positions)) ||
          any(positions != floor(positions)) ||
          length(positions) == 0L ||
          any(positions < 1L) ||
          any(positions > column_count) ||
          anyDuplicated(positions)
      ) {
        abort("stale-column", sprintf("the %s column positions no longer match the R dataframe", operation))
      }
      positions <- as.integer(positions)
      if (!is.character(expected_names) || anyNA(expected_names) || length(expected_names) != length(positions)) {
        abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
      }
      expected_names <- vapply(seq_along(expected_names), function(index) {
        bounded_utf8(.subset2(expected_names, index), sprintf("old_names[[%d]]", index), maximum_name_bytes)
      }, character(1L), USE.NAMES = FALSE)
      if (!identical(attr(value, "names", exact = TRUE)[positions], expected_names)) {
        abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
      }
      if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      list(inspected = inspected, positions = positions, names = expected_names)
    }

    one_hot_domain <- function(column, semantics, label) {
      kind <- semantics$kind
      value_count <- storage_length(column)
      if (identical(kind, "integer64")) {
        missing <- integer64_missing_mask(column, ensure_integer64_bindings())
        storage <- integer64_as_character(column)
        attributes(storage) <- NULL
        categories <- base::unique.default(.subset(storage, which(!missing)))
        codes <- match(storage, categories, nomatch = 0L)
        codes[missing] <- 0L
        return(list(codes = codes, categories = categories, labels = categories))
      }

      if (identical(kind, "character")) {
        storage <- bounded_utf8_column(plain_atomic_storage(column), function(item, index) {
          bounded_utf8(item, indexed_value_label(label, index, value_count))
        })
        missing <- is.na(storage)
        categories <- base::unique.default(.subset(storage, which(!missing)))
        labels <- categories
      } else if (identical(kind, "factor")) {
        storage <- plain_atomic_storage(column)
        missing <- is.na(storage)
        categories <- base::unique.default(.subset(storage, which(!missing)))
        source_levels <- plain_metadata_storage(attr(column, "levels", exact = TRUE))
        labels <- vapply(seq_along(categories), function(index) {
          bounded_utf8(
            .subset2(source_levels, categories[[index]]),
            sprintf("%s level %d", label, categories[[index]])
          )
        }, character(1L), USE.NAMES = FALSE)
      } else {
        storage <- plain_atomic_storage(column)
        if (kind %in% c("date", "datetime", "difftime")) {
          nan <- is.nan(storage)
          if (any(nan)) {
            abort("unsupported-cell", sprintf("%s contains a classed NaN", label))
          }
          missing <- is.na(storage)
          invalid <- which(!missing & !is.finite(storage))
          if (length(invalid) != 0L) {
            abort("unsupported-cell", sprintf("%s[%d] is not finite", label, invalid[[1L]]))
          }
          if (identical(kind, "date")) {
            fractional <- which(!missing & storage != floor(storage))
            if (length(fractional) != 0L) {
              abort("unsupported-cell", sprintf("%s[%d] is a fractional Date", label, fractional[[1L]]))
            }
          }
        } else {
          missing <- is.na(storage)
        }
        categories <- base::unique.default(.subset(storage, which(!missing)))
        labels <- switch(
          kind,
          logical = ifelse(categories, "TRUE", "FALSE"),
          integer = sprintf("%d", categories),
          double = vapply(categories, category_double_label, character(1L), USE.NAMES = FALSE),
          date = display_date_values(structure(categories, class = "Date"), label),
          datetime = {
            datetime_values <- categories
            attributes(datetime_values) <- if (is.null(semantics$timezone)) {
              list(class = c("POSIXct", "POSIXt"))
            } else {
              list(class = c("POSIXct", "POSIXt"), tzone = semantics$timezone)
            }
            display_datetime_values(datetime_values, semantics$timezone, label, stable_category_labels = TRUE)
          },
          difftime = display_difftime_values(categories, semantics$units, label),
          abort("internal-error", "oneHotEncode received an unsupported R scalar kind")
        )
      }

      labels <- vapply(seq_along(labels), function(index) {
        bounded_utf8(labels[[index]], sprintf("%s category %d", label, index))
      }, character(1L), USE.NAMES = FALSE)
      keep <- labels != ""
      categories <- .subset(categories, which(keep))
      # Each row's position among the kept categories, or 0, so each indicator compares integers instead of values.
      codes <- match(storage, categories, nomatch = 0L)
      codes[missing] <- 0L
      list(codes = codes, categories = categories, labels = .subset(labels, which(keep)))
    }

    one_hot_indicator <- function(domain, category_index) {
      as.integer(domain$codes == category_index)
    }

    categorical_text_storage <- function(column, semantics, label) {
      value_count <- storage_length(column)
      if (identical(semantics$kind, "character")) {
        return(bounded_utf8_column(plain_atomic_storage(column), function(item, index) {
          bounded_utf8(item, indexed_value_label(label, index, value_count))
        }))
      }
      if (!identical(semantics$kind, "factor")) {
        abort("invalid-view-query", "multiLabelBinarize requires a character or factor column")
      }
      codes <- plain_atomic_storage(column)
      source_levels <- plain_metadata_storage(attr(column, "levels", exact = TRUE))
      levels <- vapply(seq_len(storage_length(source_levels)), function(index) {
        bounded_utf8(.subset2(source_levels, index), sprintf("%s level %d", label, index))
      }, character(1L), USE.NAMES = FALSE)
      result <- rep.int(NA_character_, value_count)
      present <- which(!is.na(codes))
      if (length(present) != 0L) result[present] <- levels[codes[present]]
      result
    }

    validate_generated_categorical_names <- function(generated_names, retained_names, operation, budget) {
      generated_names <- vapply(seq_along(generated_names), function(index) {
        name <- bounded_utf8(
          generated_names[[index]],
          sprintf("%s generated column %d", operation, index),
          maximum_name_bytes
        )
        spend_payload_budget(budget, column_fixed_bytes, sprintf("%s generated column %d", operation, index))
        spend_json_string(budget, name, sprintf("%s generated column %d", operation, index))
        name
      }, character(1L), USE.NAMES = FALSE)
      if (any(generated_names == "")) {
        abort("invalid-column-name", sprintf("%s would create an empty column name", operation))
      }
      if (any(vapply(generated_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort(
          "reserved-column-name",
          sprintf("%s would create Open Wrangler's reserved private row-identity column", operation)
        )
      }
      collisions <- base::unique.default(c(
        generated_names[base::duplicated.default(generated_names)],
        generated_names[generated_names %in% retained_names]
      ))
      if (length(collisions) != 0L) {
        collisions <- collisions[categorical_utf8_order(collisions)]
        abort(
          "column-name-collision",
          sprintf("%s would create duplicate column names: %s", operation, paste(collisions, collapse = ", "))
        )
      }
      generated_names
    }

    assemble_categorical_frame <- function(
      value,
      inspected,
      retained_positions,
      generated_names,
      generated_columns,
      library = "base"
    ) {
      generated_count <- length(generated_names)
      if (generated_count != length(generated_columns)) {
        abort("internal-error", "an R categorical operation produced inconsistent generated columns")
      }
      if (generated_count == 0L) {
        abort("invalid-view-query", "an R categorical encoder must produce at least one indicator column")
      }
      result_names <- c(
        .subset(attr(value, "names", exact = TRUE), retained_positions),
        generated_names
      )
      if (!identical(library, "base")) {
        result <- structural_snapshot(value, inspected$flavor, library)
        source_count <- storage_length(result)
        generated_positions <- source_count + seq_along(generated_columns)
        result <- library_assign(result, generated_positions, generated_columns, c(names(result), generated_names), library)
        return(library_columns(result, c(retained_positions, generated_positions), library))
      }
      if (identical(inspected$flavor, "r.data.table")) {
        result <- isolated_snapshot(value, inspected$flavor)
        result_row_names <- .row_names_info(result, type = 0L)
        dropped <- without_values(seq_len(inspected$descriptor$shape$columns), retained_positions)
        if (length(dropped) != 0L) data.table::set(result, j = dropped, value = NULL)
        result_classes <- class(result)
        class(result) <- NULL
        retained_names <- attr(result, "names", exact = TRUE)
        for (index in seq_along(generated_names)) {
          result[[storage_length(result) + 1L]] <- generated_columns[[index]]
        }
        attr(result, "names") <- c(retained_names, generated_names)
        attr(result, "row.names") <- result_row_names
        class(result) <- result_classes
        if (!identical(attr(result, "names", exact = TRUE), result_names)) {
          abort("internal-error", "an R data.table categorical operation changed output order")
        }
        source_keys <- data_table_key_names(value)
        retained_names <- .subset(attr(value, "names", exact = TRUE), retained_positions)
        retained_key_count <- 0L
        for (key in source_keys) {
          if (!key %in% retained_names) break
          retained_key_count <- retained_key_count + 1L
        }
        expected_keys <- if (retained_key_count == 0L) {
          character()
        } else {
          .subset(source_keys, seq_len(retained_key_count))
        }
        data.table::setattr(result, "sorted", if (retained_key_count == 0L) NULL else expected_keys)
        result <- repair_data_table_self_reference(result)
        if (!identical(data_table_key_names(result), expected_keys)) {
          abort("internal-error", "an R categorical operation changed a retained data.table key")
        }
        return(result)
      }

      snapshot <- structural_snapshot(value, inspected$flavor, library)
      retained_columns <- lapply(retained_positions, function(position) .subset2(snapshot, position))
      result <- c(retained_columns, generated_columns)
      attr(result, "names") <- result_names
      attr(result, "row.names") <- attr(snapshot, "row.names", exact = TRUE)
      attr(result, "class") <- class(snapshot)
      result
    }

    build_categorical_result <- function(
      value,
      inspected,
      selected_positions,
      generated_source_positions,
      generated_names,
      generated_columns,
      drop_original,
      library = "base"
    ) {
      retained_positions <- if (drop_original) {
        without_values(seq_len(inspected$descriptor$shape$columns), selected_positions)
      } else {
        seq_len(inspected$descriptor$shape$columns)
      }
      result_value <- assemble_categorical_frame(
        value,
        inspected,
        retained_positions,
        generated_names,
        generated_columns,
        library
      )
      categorical_positions <- if (length(generated_names) == 0L) {
        integer()
      } else {
        seq.int(length(retained_positions) + 1L, length(retained_positions) + length(generated_names))
      }
      new_categorical_result(
        result_value,
        c(retained_positions, generated_source_positions),
        categorical_positions,
        generated_names,
        inspected$descriptor
      )
    }

    one_hot_encode_columns_at <- function(
      value,
      positions,
      old_names,
      prefix_separator = "_",
      drop_original = TRUE,
      library = "base"
    ) {
      resolved <- resolve_categorical_columns_at(value, positions, old_names, "oneHotEncode")
      positions <- resolved$positions
      old_names <- resolved$names
      inspected <- resolved$inspected
      prefix_separator <- bounded_utf8(prefix_separator, "prefix_separator")
      drop_original <- validate_categorical_flags(drop_original, "oneHotEncode")
      retained_count <- inspected$descriptor$shape$columns - if (drop_original) length(positions) else 0L
      maximum_generated <- maximum_columns - retained_count
      domains <- lapply(seq_along(positions), function(index) {
        position <- positions[[index]]
        one_hot_domain(
          .subset2(value, position),
          .subset2(inspected$descriptor$schema, position)$semantics,
          sprintf("oneHotEncode column %d", position)
        )
      })
      generated <- list()
      for (source_index in seq_along(domains)) {
        domain <- domains[[source_index]]
        for (category_index in seq_along(domain$categories)) {
          if (length(generated) >= maximum_generated) {
            abort(
              "operation-output-too-large",
              sprintf(
                paste(
                  "One-hot encoding would give the result more than %s columns, the most every engine supports.",
                  "Choose columns with fewer distinct values."
                ),
                format(maximum_columns, big.mark = ",")
              )
            )
          }
          generated[[length(generated) + 1L]] <- list(
            sourceIndex = source_index,
            categoryIndex = category_index,
            sourcePosition = positions[[source_index]],
            name = paste0(old_names[[source_index]], prefix_separator, domain$labels[[category_index]])
          )
        }
      }
      generated_names <- vapply(generated, `[[`, character(1L), "name", USE.NAMES = FALSE)
      retained_positions <- if (drop_original) without_values(seq_len(inspected$descriptor$shape$columns), positions) else {
        seq_len(inspected$descriptor$shape$columns)
      }
      metadata_budget <- new_payload_budget()
      generated_names <- validate_generated_categorical_names(
        generated_names,
        .subset(attr(value, "names", exact = TRUE), retained_positions),
        "One-hot encoding",
        metadata_budget
      )
      if (length(generated) != 0L) {
        generated_order <- categorical_utf8_order(generated_names)
        generated <- generated[generated_order]
        generated_names <- generated_names[generated_order]
      }
      generated_columns <- lapply(generated, function(item) {
        one_hot_indicator(domains[[item$sourceIndex]], item$categoryIndex)
      })
      build_categorical_result(
        value,
        inspected,
        positions,
        vapply(generated, `[[`, integer(1L), "sourcePosition", USE.NAMES = FALSE),
        generated_names,
        generated_columns,
        drop_original,
        library
      )
    }

    multi_label_binarize_column_at <- function(
      value,
      position,
      old_name,
      delimiter,
      prefix = NULL,
      drop_original = FALSE,
      library = "base"
    ) {
      resolved <- resolve_categorical_columns_at(value, position, old_name, "multiLabelBinarize")
      position <- resolved$positions[[1L]]
      old_name <- resolved$names[[1L]]
      inspected <- resolved$inspected
      semantics <- .subset2(inspected$descriptor$schema, position)$semantics
      if (!semantics$kind %in% c("character", "factor")) {
        abort("invalid-view-query", "multiLabelBinarize requires a character or factor column")
      }
      delimiter <- bounded_utf8(delimiter, "delimiter")
      if (identical(delimiter, "")) {
        abort("invalid-view-query", "multiLabelBinarize.delimiter must be a non-empty string")
      }
      if (is.null(prefix)) {
        prefix <- paste0(old_name, "_")
      } else {
        prefix <- bounded_utf8(prefix, "prefix")
      }
      drop_original <- validate_categorical_flags(drop_original, "multiLabelBinarize")
      source_values <- categorical_text_storage(
        .subset2(value, position),
        semantics,
        sprintf("multiLabelBinarize column %d", position)
      )
      # Each distinct value is tokenized once at its first row, which keeps the label order and failing rows.
      distinct <- distinct_text_rows(source_values)
      tokens_by_value <- vector("list", length(distinct$first_rows))
      labels <- character()
      retained_count <- inspected$descriptor$shape$columns - if (drop_original) 1L else 0L
      maximum_generated <- maximum_columns - retained_count
      for (value_index in seq_along(distinct$first_rows)) {
        row_index <- distinct$first_rows[[value_index]]
        source <- source_values[[row_index]]
        if (is.na(source) || identical(source, "")) next
        parts <- base::strsplit(source, delimiter, fixed = TRUE, useBytes = FALSE)[[1L]]
        if (length(parts) == 0L) next
        parts <- parts[parts != ""]
        if (length(parts) == 0L) next
        parts <- base::unique.default(parts)
        for (part_index in seq_along(parts)) {
          parts[[part_index]] <- bounded_utf8(
            parts[[part_index]],
            sprintf("multiLabelBinarize row %d token %d", row_index, part_index)
          )
        }
        tokens_by_value[[value_index]] <- parts
        unseen <- parts[is.na(match(parts, labels))]
        if (length(unseen) != 0L) labels <- c(labels, unseen)
        if (length(labels) > maximum_generated) {
          abort(
            "operation-output-too-large",
            sprintf(
              paste(
                "Multi-label binarization would give the result more than %s columns, the most every engine supports.",
                "Choose a column or delimiter with fewer distinct labels."
              ),
              format(maximum_columns, big.mark = ",")
            )
          )
        }
      }
      generated_names <- if (length(labels) == 0L) character() else paste0(prefix, labels)
      retained_positions <- if (drop_original) {
        without_values(seq_len(inspected$descriptor$shape$columns), position)
      } else {
        seq_len(inspected$descriptor$shape$columns)
      }
      metadata_budget <- new_payload_budget()
      generated_names <- validate_generated_categorical_names(
        generated_names,
        .subset(attr(value, "names", exact = TRUE), retained_positions),
        "Multi-label binarization",
        metadata_budget
      )
      if (length(labels) != 0L) {
        generated_order <- categorical_utf8_order(generated_names)
        labels <- labels[generated_order]
        generated_names <- generated_names[generated_order]
      }
      token_values <- rep.int(seq_along(tokens_by_value), lengths(tokens_by_value))
      token_labels <- match(unlist(tokens_by_value, use.names = FALSE), labels)
      label_counts <- tabulate(token_labels, nbins = length(labels))
      label_offsets <- cumsum(label_counts) - label_counts
      values_by_label <- token_values[order(token_labels)]
      generated_columns <- lapply(seq_along(labels), function(label_index) {
        indicator <- integer(length(tokens_by_value))
        indicator[values_by_label[label_offsets[[label_index]] + seq_len(label_counts[[label_index]])]] <- 1L
        indicator[distinct$keys]
      })
      build_categorical_result(
        value,
        inspected,
        position,
        rep.int(position, length(labels)),
        generated_names,
        generated_columns,
        drop_original,
        library
      )
    }

    formula_column_at <- function(
      value,
      left_position,
      left_name,
      operator = NULL,
      new_name = NULL,
      right_position = NULL,
      right_name = NULL,
      right_value = NULL,
      library = "base",
      terms = NULL
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      left_position <- whole_number(left_position, "left column position", column_count)
      if (left_position < 1L || left_position > column_count) {
        abort("stale-column", "the formula left-column position no longer matches the R dataframe")
      }
      left_position <- as.integer(left_position)
      left_name <- bounded_utf8(left_name, "left_name", maximum_name_bytes)
      left_column <- inspected$descriptor$schema[[left_position]]
      if (!identical(left_column$name, left_name)) {
        abort("stale-column", "the formula left-column name no longer matches the R dataframe")
      }
      if (is_private_column_name(left_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!left_column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid-view-query", "formula requires numeric R columns")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid-column-name", "new_name must not be empty")
      }
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "formula exceeds the supported R column limit")
      }

      raw_terms <- if (is.null(terms)) {
        if (is.null(operator) && is.null(right_position) && is.null(right_name) && is.null(right_value)) {
          abort("invalid-view-query", "formula requires exactly one of a right column or numeric value")
        }
        list(list(
          operator = operator,
          right_position = right_position,
          right_name = right_name,
          right_value = right_value
        ))
      } else {
        if (
          !is.null(operator) || !is.null(right_position) || !is.null(right_name) || !is.null(right_value)
        ) {
          abort("invalid-view-query", "formula terms cannot be combined with single-operation arguments")
        }
        if (!is.list(terms) || is.object(terms) || length(terms) < 1L || length(terms) > 8L) {
          abort("invalid-view-query", "formula requires between 1 and 8 terms")
        }
        terms
      }

      parsed_terms <- vector("list", length(raw_terms))
      for (term_index in seq_along(raw_terms)) {
        term <- raw_terms[[term_index]]
        if (!is.list(term) || is.object(term)) {
          abort("invalid-view-query", "formula terms must be objects")
        }
        term_names <- names(term)
        if (
          is.null(term_names) ||
            anyNA(term_names) ||
            anyDuplicated(term_names) ||
            !"operator" %in% term_names ||
            any(!term_names %in% c("operator", "right_position", "right_name", "right_value"))
        ) {
          abort("invalid-view-query", "formula term fields are invalid")
        }
        term_operator <- bounded_utf8(term$operator, "operator", maximum_name_bytes)
        tryCatch(
          expression_ir_formula_operator(term_operator, "formula.operator"),
          error = function(error) abort("invalid-view-query", "formula.operator is not supported")
        )
        has_right_column <- !is.null(term$right_position) || !is.null(term$right_name)
        has_right_value <- !is.null(term$right_value)
        if (has_right_column == has_right_value) {
          abort("invalid-view-query", "formula requires exactly one of a right column or numeric value")
        }
        term_right_column <- NULL
        term_right_position <- NULL
        term_right_name <- NULL
        term_right_value <- NULL
        if (has_right_column) {
          if (is.null(term$right_position) || is.null(term$right_name)) {
            abort("invalid-view-query", "formula right-column position and name must be provided together")
          }
          term_right_position <- whole_number(term$right_position, "right column position", column_count)
          if (
            term_right_position < 1L ||
              term_right_position > column_count
          ) {
            abort("stale-column", "the formula right-column position no longer matches the R dataframe")
          }
          term_right_position <- as.integer(term_right_position)
          term_right_name <- bounded_utf8(term$right_name, "right_name", maximum_name_bytes)
          term_right_column <- inspected$descriptor$schema[[term_right_position]]
          if (!identical(term_right_column$name, term_right_name)) {
            abort("stale-column", "the formula right-column name no longer matches the R dataframe")
          }
          if (is_private_column_name(term_right_name)) {
            abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
          }
          if (!term_right_column$semantics$kind %in% c("integer", "double", "integer64")) {
            abort("invalid-view-query", "formula requires numeric R columns")
          }
        } else if (
          !is.numeric(term$right_value) ||
            is.object(term$right_value) ||
            length(term$right_value) != 1L ||
            is.na(term$right_value) ||
            !is.finite(term$right_value)
        ) {
          abort("invalid-view-query", "formula numeric value must be one finite scalar")
        } else {
          term_right_value <- term$right_value
        }
        parsed_terms[[term_index]] <- list(
          operator = term_operator,
          right_position = term_right_position,
          right_name = term_right_name,
          right_column = term_right_column,
          right_value = term_right_value
        )
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      integer64_bindings <- NULL

      formula_binary_step <- function(left_values, left_kind, right_values, right_kind, has_right_column, term_operator) {
        if (identical(left_kind, "integer64") || identical(right_kind, "integer64")) {
          if (is.null(integer64_bindings)) integer64_bindings <<- ensure_integer64_bindings()
        }
        left_length <- storage_length(left_values)
        left_nan <- if (inherits(left_values, "integer64")) rep.int(FALSE, left_length) else is.nan(left_values)
        left_infinite <- if (inherits(left_values, "integer64")) {
          rep.int(FALSE, left_length)
        } else {
          is.infinite(left_values)
        }
        left_missing <- if (inherits(left_values, "integer64")) {
          integer64_missing_mask(left_values, integer64_bindings)
        } else {
          is.na(left_values) & !left_nan
        }
        right_nan <- if (!has_right_column || inherits(right_values, "integer64")) {
          rep.int(FALSE, left_length)
        } else {
          is.nan(right_values)
        }
        right_infinite <- if (!has_right_column || inherits(right_values, "integer64")) {
          rep.int(FALSE, left_length)
        } else {
          is.infinite(right_values)
        }
        right_missing <- if (has_right_column) {
          if (inherits(right_values, "integer64")) {
            integer64_missing_mask(right_values, integer64_bindings)
          } else {
            is.na(right_values) & !right_nan
          }
        } else {
          rep.int(FALSE, left_length)
        }
        has_integer64 <- identical(left_kind, "integer64") || identical(right_kind, "integer64")
        has_double <- identical(left_kind, "double") || identical(right_kind, "double")
        force_double <- term_operator %in% c("divide", "power") || (has_integer64 && has_double)
        if (force_double) {
          if (identical(left_kind, "integer64")) {
            left_values <- suppressWarnings(integer64_as_double(left_values, integer64_bindings))
          }
          if (identical(right_kind, "integer64")) {
            right_values <- suppressWarnings(integer64_as_double(right_values, integer64_bindings))
          }
        }
        transformed <- tryCatch(
          withCallingHandlers(
            if (has_integer64 && !force_double) {
              integer64_binary(term_operator, left_values, right_values, integer64_bindings)
            } else switch(
              term_operator,
              add = left_values + right_values,
              subtract = left_values - right_values,
              multiply = left_values * right_values,
              divide = left_values / right_values,
              modulo = left_values %% right_values,
              power = left_values ^ right_values
            ),
            warning = function(warning) invokeRestart("muffleWarning")
          ),
          error = function(error) {
            abort("invalid-view-query", "formula could not apply the requested numeric operation")
          }
        )
        input_missing <- left_missing | right_missing
        if (any(input_missing)) {
          if (inherits(transformed, "integer64")) {
            transformed <- integer64_force_missing(transformed, input_missing, integer64_bindings)
          } else if (is.integer(transformed)) {
            transformed[input_missing] <- NA_integer_
          } else {
            transformed[input_missing] <- NA_real_
          }
        }
        if (
          storage_length(transformed) != inspected$descriptor$shape$rows ||
            !(is.integer(transformed) || is.double(transformed) || inherits(transformed, "integer64"))
        ) {
          abort("internal-error", "formula returned an invalid R numeric result")
        }
        output_nan <- if (inherits(transformed, "integer64")) {
          rep.int(FALSE, storage_length(transformed))
        } else {
          is.nan(transformed)
        }
        output_infinite <- if (inherits(transformed, "integer64")) {
          rep.int(FALSE, storage_length(transformed))
        } else {
          is.infinite(transformed)
        }
        output_missing <- if (inherits(transformed, "integer64")) {
          integer64_missing_mask(transformed, integer64_bindings)
        } else {
          is.na(transformed) & !output_nan
        }
        if (
          any(output_nan & !(left_nan | right_nan)) ||
            any(output_infinite & !(left_infinite | right_infinite)) ||
            any(output_missing & !(left_missing | right_missing))
        ) {
          abort("operation-output-too-large", "formula produced a non-finite or overflowing numeric result")
        }
        output_kind <- if (inherits(transformed, "integer64")) {
          "integer64"
        } else if (is.integer(transformed)) {
          "integer"
        } else {
          "double"
        }
        list(values = transformed, kind = output_kind)
      }

      left_values <- result[[left_position]]
      left_kind <- left_column$semantics$kind
      for (term in parsed_terms) {
        has_right_column <- !is.null(term$right_position)
        right_values <- if (has_right_column) result[[term$right_position]] else term$right_value
        right_kind <- if (has_right_column) {
          term$right_column$semantics$kind
        } else if (is.integer(term$right_value)) {
          "integer"
        } else {
          "double"
        }
        step <- formula_binary_step(
          left_values,
          left_kind,
          right_values,
          right_kind,
          has_right_column,
          term$operator
        )
        left_values <- step$values
        left_kind <- step$kind
      }
      transformed <- left_values

      transformed_names <- attr(transformed, "names", exact = TRUE)
      if (!identical(library, "base")) {
        result <- library_assign(result, column_count + 1L, list(transformed), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        result_classes <- class(result)
        class(result) <- NULL
        result_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(result_names, new_name)
        if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
        class(result) <- result_classes
        result <- repair_data_table_self_reference(result)
      } else {
        result_classes <- class(result)
        class(result) <- NULL
        original_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(original_names, new_name)
        if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
        class(result) <- result_classes
      }
      result
    }

    text_length_column_at <- function(value, position, old_name, new_name, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the text length column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the text length column name no longer matches the R dataframe")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid-column-name", "new_name must not be empty")
      }
      if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!source_column$semantics$kind %in% c("character", "factor")) {
        abort("invalid-view-query", "textLength requires a character or factor column")
      }
      if (any(names(value) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "textLength exceeds the supported R column limit")
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      lengths <- nchar(
        as.character(result[[position]]),
        type = "chars",
        allowNA = FALSE,
        keepNA = TRUE
      )
      if (!identical(library, "base")) {
        result <- library_assign(result, column_count + 1L, list(lengths), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = lengths)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- lengths
        names(result) <- c(original_names, new_name)
      }
      result
    }

    case_text_values <- function(values, operation) {
      transform <- switch(
        operation,
        lowerText = base::tolower,
        upperText = base::toupper,
        abort("internal-error", "the R case transform is unsupported")
      )
      operation_name <- if (identical(operation, "lowerText")) "Lowercase" else "Uppercase"
      # Each distinct value is converted once, in first-row order, so failures still name the earliest row.
      first_rows <- which(!duplicated.default(values))
      distinct <- values[first_rows]
      transformed <- rep(NA_character_, length(distinct))
      start <- 1
      while (start <= length(distinct)) {
        count <- min(maximum_operation_output_chunk_rows, length(distinct) - start + 1L)
        selected <- seq.int(start, length.out = count)
        present <- selected[!is.na(distinct[selected])]
        if (length(present) > 0L) {
          converted <- tryCatch({
            normalized <- profile_text_values(distinct[present], first_rows[present], paste0(operation, " value"))
            output <- transform(normalized)
            if (anyNA(output)) NULL else profile_text_values(output, first_rows[present])
          }, openwrangler_r_frame_error = function(error) {
            if (error$code %in% c("invalid-text", "text-too-large")) NULL else stop(error)
          })
          if (is.null(converted)) {
            # Replay this batch in row order: an earlier output failure precedes a later input failure.
            converted <- vapply(present, function(index) {
              text <- bounded_utf8(distinct[[index]], sprintf("%s value %d", operation, first_rows[[index]]))
              bounded_operation_output(transform(text), operation_name)
            }, character(1L), USE.NAMES = FALSE)
          }
          transformed[present] <- converted
        }
        start <- start + count
      }
      transformed[match(values, distinct)]
    }

    # Text transforms depend only on the value, so each distinct value is evaluated once, at its first row. Evaluating
    # in first-row order reports the same failing row as a row-by-row pass.
    distinct_text_rows <- function(values) {
      first_rows <- which(!duplicated.default(values))
      list(first_rows = first_rows, keys = match(values, values[first_rows]))
    }

    map_distinct_text <- function(distinct, evaluate) {
      vapply(distinct$first_rows, evaluate, character(1L), USE.NAMES = FALSE)[distinct$keys]
    }

    transform_text_column_at <- function(value, position, old_name, new_name, operation, transform, library = "base") {
      operation_name <- switch(
        operation,
        lowerText = "Lowercase",
        upperText = "Uppercase",
        capitalizeText = "Capitalize",
        stripText = "Strip text",
        splitText = "Split text",
        findReplace = "Find and Replace",
        abort("internal-error", "the R text transform is unsupported")
      )
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", sprintf("the %s column position no longer matches the R dataframe", operation))
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", sprintf("the %s column name no longer matches the R dataframe", operation))
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!source_column$semantics$kind %in% c("character", "factor")) {
        abort("invalid-view-query", sprintf("%s requires a character or factor column", operation))
      }

      in_place <- is.null(new_name)
      if (!in_place) {
        new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
        if (identical(new_name, "")) {
          abort("invalid-column-name", "new_name must not be empty")
        }
        if (is_private_column_name(new_name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        in_place <- identical(new_name, old_name)
      }
      if (!in_place && any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (!in_place && column_count >= maximum_columns) {
        abort("invalid-view-query", sprintf("%s exceeds the supported R column limit", operation))
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- as.character(result[[position]])
      transformed <- if (operation %in% c("lowerText", "upperText")) {
        case_text_values(source_values, operation)
      } else {
        map_distinct_text(distinct_text_rows(source_values), function(index) {
          if (is.na(source_values[[index]])) return(NA_character_)
          source_value <- bounded_utf8(source_values[[index]], sprintf("%s value %d", operation, index))
          output <- transform(source_value)
          if (
            identical(operation, "splitText") &&
              is.character(output) &&
              length(output) == 1L &&
              is.na(output)
          ) {
            return(NA_character_)
          }
          bounded_operation_output(output, operation_name)
        })
      }
      if (!identical(library, "base")) {
        result <- library_assign(result, if (in_place) position else column_count + 1L, list(transformed),
          if (in_place) names(result) else c(names(result), new_name), library)
      } else if (in_place) {
        if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = position, value = transformed)
        } else {
          result[[position]] <- transformed
        }
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(original_names, new_name)
      }
      result
    }

    lower_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_text_column_at(value, position, old_name, new_name, "lowerText", tolower, library)
    }

    upper_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_text_column_at(value, position, old_name, new_name, "upperText", toupper, library)
    }

    capitalize_text_value <- function(value) {
      characters <- strsplit(value, "", fixed = TRUE)[[1L]]
      if (length(characters) == 0L) return("")
      paste0(
        toupper(characters[[1L]]),
        if (length(characters) == 1L) "" else tolower(paste0(characters[-1L], collapse = ""))
      )
    }

    capitalize_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_text_column_at(value, position, old_name, new_name, "capitalizeText", capitalize_text_value, library)
    }

    strip_text_column_at <- function(value, position, old_name, characters = NULL, new_name = NULL, library = "base") {
      if (is.null(characters)) {
        characters <- default_strip_characters
      } else {
        characters <- bounded_utf8(characters, "characters")
        if (identical(characters, "")) {
          abort("invalid-view-query", "stripText.characters must be a non-empty string or null")
        }
      }
      strip_characters <- unique(strsplit(characters, "", fixed = TRUE)[[1L]])
      strip_value <- function(source) {
        source_characters <- strsplit(source, "", fixed = TRUE)[[1L]]
        retained <- which(!source_characters %in% strip_characters)
        if (length(retained) == 0L) return("")
        paste0(source_characters[seq.int(retained[[1L]], retained[[length(retained)]])], collapse = "")
      }
      transform_text_column_at(value, position, old_name, new_name, "stripText", strip_value, library)
    }

    split_text_value <- function(value, delimiter, index) {
      matches <- gregexpr(delimiter, value, fixed = TRUE)[[1L]]
      if (length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)) {
        return(if (index == 0) value else NA_character_)
      }
      part_count <- length(matches) + 1L
      if (index >= part_count) return(NA_character_)
      part <- as.integer(index) + 1L
      match_lengths <- attr(matches, "match.length", exact = TRUE)
      start <- if (part == 1L) 1L else matches[[part - 1L]] + match_lengths[[part - 1L]]
      end <- if (part <= length(matches)) matches[[part]] - 1L else nchar(value, type = "chars")
      if (start > end) "" else substr(value, start, end)
    }

    split_text_column_at <- function(value, position, old_name, delimiter, index, new_name, library = "base") {
      delimiter <- bounded_utf8(delimiter, "delimiter")
      if (identical(delimiter, "")) {
        abort("invalid-view-query", "splitText.delimiter must be a non-empty string")
      }
      index <- whole_number(index, "index", .Machine$integer.max)
      if (is.null(new_name)) {
        abort("invalid-column-name", "splitText requires a new output column")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, old_name)) {
        abort("invalid-column-name", "splitText requires a new output column")
      }
      transform_text_column_at(
        value,
        position,
        old_name,
        new_name,
        "splitText",
        function(source) split_text_value(source, delimiter, index),
        library
      )
    }

    split_text_columns_at <- function(value, position, old_name, delimiter, new_names, library = "base") {
      delimiter <- bounded_utf8(delimiter, "delimiter")
      if (identical(delimiter, "")) {
        abort("invalid-view-query", "splitTextColumns.delimiter must be a non-empty literal string")
      }
      if (!is.character(new_names) || length(new_names) < 2L || length(new_names) > 64L || anyNA(new_names)) {
        abort("invalid-column-name", "splitTextColumns requires 2 to 64 output column names")
      }
      new_names <- vapply(seq_along(new_names), function(index) {
        name <- bounded_utf8(new_names[[index]], sprintf("new_names[%d]", index), maximum_name_bytes)
        if (identical(name, "")) abort("invalid-column-name", "splitTextColumns output names must not be empty")
        if (is_private_column_name(name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        name
      }, character(1L), USE.NAMES = FALSE)
      if (anyDuplicated(new_names)) {
        abort("column-name-collision", "splitTextColumns output names must be unique")
      }

      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the splitTextColumns column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the splitTextColumns column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!source_column$semantics$kind %in% c("character", "factor")) {
        abort("invalid-view-query", "Split text into columns requires a character or factor column")
      }
      collisions <- intersect(attr(value, "names", exact = TRUE), new_names)
      if (length(collisions) > 0L) {
        abort("column-name-collision", sprintf("output columns already exist: %s", paste(collisions, collapse = ", ")))
      }
      if (column_count + length(new_names) > maximum_columns) {
        abort("invalid-view-query", "splitTextColumns exceeds the supported R column limit")
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- as.character(result[[position]])
      distinct <- distinct_text_rows(source_values)
      for (output_index in seq_along(new_names)) {
        transformed <- map_distinct_text(distinct, function(row_index) {
          if (is.na(source_values[[row_index]])) return(NA_character_)
          source <- bounded_utf8(source_values[[row_index]], sprintf("Split text value %d", row_index))
          output <- split_text_value(source, delimiter, output_index - 1L)
          if (is.na(output)) return(NA_character_)
          bounded_operation_output(output, "Split text into columns")
        })
        if (!identical(library, "base")) {
          result <- library_assign(result, length(result) + 1L, list(transformed), c(names(result), new_names[[output_index]]), library)
        } else if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = new_names[[output_index]], value = transformed)
        } else {
          original_names <- names(result)
          result[[length(result) + 1L]] <- transformed
          names(result) <- c(original_names, new_names[[output_index]])
        }
      }
      result
    }

    capture_pivot_longer_at <- function(
      value,
      source_capture,
      positions,
      old_names,
      label_name,
      value_name,
      output_ids,
      library = "base"
    ) {
      validate_capture(source_capture)
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      schema <- plain_metadata_storage(inspected$descriptor$schema)
      source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
      column_count <- inspected$descriptor$shape$columns
      row_count <- as.double(inspected$descriptor$shape$rows)
      if (
        length(source_schema) != length(schema) ||
          any(!vapply(seq_along(schema), function(position) {
            source_column <- source_schema[[position]]
            inspected_column <- schema[[position]]
            identical(source_column$name, inspected_column$name) &&
              identical(source_column$position, inspected_column$position) &&
              identical(source_column$rawType, inspected_column$rawType) &&
              identical(source_column$type, inspected_column$type) &&
              identical(source_column$semantics, inspected_column$semantics)
          }, logical(1L), USE.NAMES = FALSE))
      ) {
        abort("stale-column", "Pivot longer source metadata no longer matches the confirmed R capture")
      }
      if (
        !is.numeric(positions) || anyNA(positions) || any(!is.finite(positions)) ||
          any(positions != floor(positions)) || length(positions) < 2L || length(positions) > 64L ||
          any(positions < 1L) || any(positions > column_count) || anyDuplicated(positions)
      ) {
        abort("invalid-view-query", "Pivot longer requires 2 to 64 unique column positions")
      }
      positions <- as.integer(positions)
      if (
        !is.character(old_names) || length(old_names) != length(positions) || anyNA(old_names) ||
          !identical(vapply(schema[positions], `[[`, character(1L), "name", USE.NAMES = FALSE), old_names)
      ) {
        abort("stale-column", "Pivot longer column names no longer match the R dataframe")
      }
      selected_semantics <- lapply(schema[positions], `[[`, "semantics")
      if (!all(vapply(selected_semantics, identical, logical(1L), selected_semantics[[1L]]))) {
        abort("invalid-view-query", "Pivot longer requires exact R scalar metadata")
      }
      if (!selected_semantics[[1L]]$kind %in% c(
        "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
      )) {
        abort("invalid-view-query", "Pivot longer requires portable scalar R columns")
      }
      label_name <- bounded_utf8(label_name, "label_name", maximum_name_bytes)
      value_name <- bounded_utf8(value_name, "value_name", maximum_name_bytes)
      if (
        identical(label_name, "") || identical(value_name, "") || identical(label_name, value_name) ||
          is_private_column_name(label_name) || is_private_column_name(value_name)
      ) {
        abort("invalid-column-name", "Pivot-longer output names are invalid or reserved")
      }
      source_names <- attr(value, "names", exact = TRUE)
      if (label_name %in% source_names || value_name %in% source_names) {
        abort("column-name-collision", "Pivot-longer output names already exist")
      }
      if (!is.character(output_ids) || length(output_ids) != 2L || anyNA(output_ids) || anyDuplicated(output_ids)) {
        abort("internal-error", "Pivot longer output identities are invalid")
      }
      output_rows <- row_count * length(positions)
      if (!is.finite(output_rows) || output_rows > maximum_rows) {
        abort("operation-output-too-large", "Pivot longer would exceed the portable 2,147,483,647-row limit")
      }

      # Base R builds every result column as a new vector, so it reads a plain captured frame without a private copy.
      # The library helpers and data.table may change a frame by reference.
      snapshot <- if (identical(library, "base") && !identical(inspected$flavor, "r.data.table")) {
        value
      } else {
        isolated_snapshot(value, inspected$flavor)
      }
      retained_positions <- setdiff(seq_along(schema), positions)
      if (!identical(library, "base")) {
        result <- library_pivot_longer(snapshot, retained_positions, positions, label_name, value_name, library)
      } else {
        row_indices <- if (row_count == 0) integer() else rep.int(seq_len(as.integer(row_count)), length(positions))
        if (identical(inspected$flavor, "r.data.table")) {
          result <- snapshot[row_indices, retained_positions, with = FALSE]
          data.table::setkeyv(result, NULL)
        } else if (identical(oldClass(snapshot), "data.frame") && !any(vapply(retained_positions, function(position) {
          !is.null(attr(.subset2(snapshot, position), "dim", exact = TRUE))
        }, logical(1L)))) {
          # Subsets each column as `[.data.frame` does, without making the repeated row names unique.
          result <- snapshot[retained_positions]
          result_attributes <- attributes(result)
          result_attributes$row.names <- if (output_rows == 0) integer() else c(NA_integer_, -as.integer(output_rows))
          result <- lapply(unclass(result), function(column) column[row_indices])
          attributes(result) <- result_attributes
        } else {
          result <- snapshot[row_indices, retained_positions, drop = FALSE]
        }
        selected_values <- lapply(positions, function(position) snapshot[[position]])
        semantics <- selected_semantics[[1L]]
        if (identical(semantics$kind, "clock_datetime")) {
          pivot_values <- do.call(vctrs::vec_c, unname(selected_values))
        } else {
          selected_storage <- lapply(selected_values, function(column) {
            attributes(column) <- NULL
            column
          })
          storage_type <- typeof(selected_storage[[1L]])
          if (any(!vapply(selected_storage, function(column) identical(typeof(column), storage_type), logical(1L)))) {
            abort("internal-error", "Pivot longer selected columns have incompatible R storage")
          }
          pivot_values <- vector(storage_type, as.integer(output_rows))
          cursor <- 1L
          for (column in selected_storage) {
            next_cursor <- cursor + length(column)
            if (length(column) != 0L) pivot_values[cursor:(next_cursor - 1L)] <- column
            cursor <- next_cursor
          }
          first_selected <- selected_values[[1L]]
          if (identical(semantics$kind, "factor")) {
            attr(pivot_values, "levels") <- levels(first_selected)
            attr(pivot_values, "class") <- class(first_selected)
          } else if (identical(semantics$kind, "datetime")) {
            attr(pivot_values, "class") <- class(first_selected)
            timezone <- attr(first_selected, "tzone", exact = TRUE)
            if (!is.null(timezone)) attr(pivot_values, "tzone") <- timezone
          } else if (identical(semantics$kind, "difftime")) {
            attr(pivot_values, "class") <- class(first_selected)
            attr(pivot_values, "units") <- attr(first_selected, "units", exact = TRUE)
          } else if (identical(semantics$kind, "date")) {
            attr(pivot_values, "class") <- class(first_selected)
          } else if (identical(semantics$kind, "integer64")) {
            attr(pivot_values, "class") <- class(first_selected)
          }
        }
        pivot_labels <- rep(old_names, each = as.integer(row_count))
        if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = label_name, value = pivot_labels)
          data.table::set(result, j = value_name, value = pivot_values)
        } else {
          result_names <- names(result)
          result[[length(result) + 1L]] <- pivot_labels
          result[[length(result) + 1L]] <- pivot_values
          names(result) <- c(result_names, label_name, value_name)
        }
        attr(result, "row.names") <- if (output_rows == 0) integer() else c(NA_integer_, -as.integer(output_rows))
      }

      captured <- capture_frame(result, preserve_data_table_element_names = TRUE, owned = TRUE)
      output_schema <- plain_metadata_storage(captured$descriptor$schema)
      label_position <- length(output_schema) - 1L
      value_position <- length(output_schema)
      if (
        !identical(output_schema[[label_position]]$semantics$kind, "character") ||
          !identical(output_schema[[value_position]]$semantics, selected_semantics[[1L]]) ||
          length(plain_metadata_storage(captured$descriptor$frameSemantics$keyColumnIds)) != 0L
      ) {
        abort("internal-error", "Pivot longer changed R scalar or key metadata")
      }
      source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      assigned_ids <- c(source_ids[retained_positions], output_ids)
      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      for (position in seq_along(output_schema)) {
        output_schema[[position]]$id <- assigned_ids[[position]]
        output_schema[[position]]$position <- position - 1L
        if (position <= length(retained_positions)) {
          source_column <- source_schema[[retained_positions[[position]]]]
          output_column <- output_schema[[position]]
          if (
            !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              !identical(output_column$semantics, source_column$semantics)
          ) {
            abort("internal-error", "Pivot longer changed retained R column metadata")
          }
          output_schema[[position]]$nullable <- source_column$nullable
        }
      }
      output_schema[[label_position]]$nullable <- FALSE
      output_schema[[value_position]]$nullable <- any(vapply(source_schema[positions], `[[`, logical(1L), "nullable"))
      descriptor <- captured$descriptor
      descriptor$schema <- json_array(output_schema)
      descriptor$frameSemantics$keyColumnIds <- json_array(character())
      old_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      new_bytes <- sum(vapply(assigned_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      metadata_bytes <- captured$metadataBytes
      if (new_bytes > old_bytes) {
        budget <- new_payload_budget(metadata_bytes)
        spend_payload_budget(budget, new_bytes - old_bytes, "Pivot longer output identities")
        metadata_bytes <- budget$used
      }
      capture <- new.env(parent = emptyenv())
      capture$mode <- "isolated"
      capture$snapshot <- captured$snapshot
      capture$sourceReader <- NULL
      capture$descriptor <- descriptor
      set_sequential_row_origins(capture, output_rows, output_rows)
      capture$metadataBytes <- metadata_bytes
      capture$metrics <- captured$metrics
      capture$sortCache <- new_sort_cache()
      finish_capture(capture)
    }

    capture_pivot_wider_at <- function(
      value,
      source_capture,
      names_position,
      names_old_name,
      values_position,
      values_old_name,
      output_keys,
      output_names,
      output_ids,
      library = "base"
    ) {
      validate_capture(source_capture)
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      schema <- plain_metadata_storage(inspected$descriptor$schema)
      source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
      column_count <- inspected$descriptor$shape$columns
      row_count <- as.integer(inspected$descriptor$shape$rows)
      positions <- c(names_position, values_position)
      if (
        length(source_schema) != length(schema) ||
          any(!vapply(seq_along(schema), function(position) {
            source_column <- source_schema[[position]]
            inspected_column <- schema[[position]]
            identical(source_column$name, inspected_column$name) &&
              identical(source_column$position, inspected_column$position) &&
              identical(source_column$rawType, inspected_column$rawType) &&
              identical(source_column$type, inspected_column$type) &&
              identical(source_column$semantics, inspected_column$semantics)
          }, logical(1L), USE.NAMES = FALSE))
      ) {
        abort("stale-column", "Pivot wider source metadata no longer matches the confirmed R capture")
      }
      if (
        any(!is.numeric(positions)) || anyNA(positions) || any(!is.finite(positions)) ||
          any(positions != floor(positions)) || any(positions < 1L) || any(positions > column_count) ||
          identical(names_position, values_position)
      ) {
        abort("invalid-view-query", "Pivot wider requires distinct current source positions")
      }
      positions <- as.integer(positions)
      if (!identical(vapply(schema[positions], `[[`, character(1L), "name", USE.NAMES = FALSE), c(names_old_name, values_old_name))) {
        abort("stale-column", "Pivot wider column names no longer match the R dataframe")
      }
      names_semantics <- schema[[positions[[1L]]]]$semantics
      value_semantics <- schema[[positions[[2L]]]]$semantics
      supported <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
      retained_positions <- setdiff(seq_along(schema), positions)
      if (
        !names_semantics$kind %in% c("character", "factor") ||
          !value_semantics$kind %in% supported ||
          any(!vapply(schema[retained_positions], function(column) column$semantics$kind %in% supported, logical(1L)))
      ) {
        abort("invalid-view-query", "Pivot wider requires portable scalar R source columns")
      }
      if (
        !is.character(output_keys) || !is.character(output_names) || !is.character(output_ids) ||
          length(output_keys) < 2L || length(output_keys) > 64L ||
          length(output_names) != length(output_keys) || length(output_ids) != length(output_keys) ||
          anyNA(output_keys) || anyNA(output_names) || anyNA(output_ids) ||
          anyDuplicated(output_keys) || anyDuplicated(output_names) || anyDuplicated(output_ids)
      ) {
        abort("invalid-view-query", "Pivot wider requires 2 to 64 unique fixed outputs")
      }
      if (length(retained_positions) + length(output_names) > maximum_columns) {
        abort("operation-output-too-large", "Pivot wider would exceed the portable 2,048-column limit")
      }
      source_names <- attr(value, "names", exact = TRUE)
      retained_names <- source_names[retained_positions]
      portable_name_key <- function(name) paste0(vapply(
        utf8ToInt(enc2utf8(name)),
        function(point) if (point >= 65L && point <= 90L) intToUtf8(point + 32L) else if (point %in% c(223L, 7838L)) "ss" else intToUtf8(point),
        character(1L),
        USE.NAMES = FALSE
      ), collapse = "")
      retained_keys <- vapply(retained_names, portable_name_key, character(1L), USE.NAMES = FALSE)
      output_name_keys <- vapply(output_names, portable_name_key, character(1L), USE.NAMES = FALSE)
      if (
        any(output_names == "") || any(vapply(output_names, is_private_column_name, logical(1L), USE.NAMES = FALSE)) ||
          anyDuplicated(output_name_keys) || any(output_name_keys %in% retained_keys)
      ) {
        abort("column-name-collision", "Pivot-wider output names are invalid, reserved, or collide")
      }

      snapshot <- isolated_snapshot(value, inspected$flavor)
      if (!identical(library, "base")) {
        result <- library_pivot_wider(snapshot, retained_positions, positions[[1L]], positions[[2L]],
          list(keys = output_keys, names = output_names), library, integer64_as_character)
        group_count <- nrow(result)
      } else {
        names_values <- as.character(snapshot[[positions[[1L]]]])
        if (anyNA(names_values) || any(!names_values %in% output_keys)) {
          abort("invalid-view-value", "Every Pivot wider names-from value must match one declared output key")
        }
        if (length(retained_positions) == 0L) {
          group_ids <- if (row_count == 0L) integer() else rep.int(1L, row_count)
        } else {
          if (!requireNamespace("data.table", quietly = TRUE)) {
            abort("missing-package", "Pivot wider requires the data.table package")
          }
          identifier_values <- lapply(retained_positions, function(position) {
            column <- snapshot[[position]]
            semantics <- schema[[position]]$semantics
            if (identical(semantics$kind, "double") && is.double(column) && !is.object(column)) {
              column[is.nan(column)] <- NA_real_
            }
            column
          })
          identifiers <- data.table::as.data.table(lapply(identifier_values, function(column) {
            if (clock_is_column(column)) as.integer(vctrs::vec_group_id(column)) else column
          }))
          identifier_names <- paste0("ow_identifier_", seq_along(retained_positions))
          data.table::setnames(identifiers, identifier_names)
          group_column <- "__open_wrangler_internal_row_id_pivot_wider_group"
          identifiers[, (group_column) := .GRP, by = identifier_names]
          group_ids <- identifiers[[group_column]]
        }
        group_rows <- which(!duplicated(group_ids))
        group_count <- length(group_rows)
        key_ordinals <- match(names_values, output_keys)
        pair_keys <- paste0(group_ids, ":", key_ordinals)
        if (anyDuplicated(pair_keys)) {
          abort("invalid-view-value", "Pivot wider found duplicate identifier-and-key rows")
        }

        value_source <- snapshot[[positions[[2L]]]]
        value_storage <- value_source
        attributes(value_storage) <- NULL
        restore_value_semantics <- function(storage) {
          if (identical(value_semantics$kind, "factor")) {
            attr(storage, "levels") <- levels(value_source)
            attr(storage, "class") <- class(value_source)
          } else if (identical(value_semantics$kind, "datetime")) {
            attr(storage, "class") <- class(value_source)
            timezone <- attr(value_source, "tzone", exact = TRUE)
            if (!is.null(timezone)) attr(storage, "tzone") <- timezone
          } else if (identical(value_semantics$kind, "difftime")) {
            attr(storage, "class") <- class(value_source)
            attr(storage, "units") <- attr(value_source, "units", exact = TRUE)
          } else if (value_semantics$kind %in% c("date", "integer64")) {
            attr(storage, "class") <- class(value_source)
          }
          storage
        }
        missing_storage <- function(size) {
          result <- vector(typeof(value_storage), size)
          if (size != 0L) {
            if (identical(value_semantics$kind, "integer64")) {
              result[] <- unclass(bit64::as.integer64(NA_character_))[[1L]]
            } else if (typeof(result) == "integer") {
              result[] <- NA_integer_
            } else if (typeof(result) == "logical") {
              result[] <- NA
            } else if (typeof(result) == "character") {
              result[] <- NA_character_
            } else {
              result[] <- NA_real_
            }
          }
          result
        }
        output_values <- if (identical(value_semantics$kind, "clock_datetime")) lapply(seq_along(output_keys), function(output_index) {
          storage <- vctrs::vec_slice(value_source, rep.int(NA_integer_, group_count))
          matching_rows <- which(key_ordinals == output_index)
          if (length(matching_rows) != 0L) storage[group_ids[matching_rows]] <- value_source[matching_rows]
          storage
        }) else lapply(seq_along(output_keys), function(output_index) {
          storage <- missing_storage(group_count)
          matching_rows <- which(key_ordinals == output_index)
          if (length(matching_rows) != 0L) storage[group_ids[matching_rows]] <- value_storage[matching_rows]
          restore_value_semantics(storage)
        })
        if (identical(inspected$flavor, "r.data.table")) {
          result <- snapshot[group_rows, retained_positions, with = FALSE]
          data.table::setkeyv(result, NULL)
          for (identifier_index in seq_along(identifier_values)) {
            data.table::set(
              result,
              j = identifier_index,
              value = identifier_values[[identifier_index]][group_rows]
            )
          }
          for (output_index in seq_along(output_names)) {
            data.table::set(result, j = output_names[[output_index]], value = output_values[[output_index]])
          }
        } else {
          result <- snapshot[group_rows, retained_positions, drop = FALSE]
          # [[<-.data.frame drops element names; the unclassed frame keeps each group's first labels.
          result_classes <- class(result)
          class(result) <- NULL
          for (identifier_index in seq_along(identifier_values)) {
            result[[identifier_index]] <- identifier_values[[identifier_index]][group_rows]
          }
          class(result) <- result_classes
          original_names <- names(result)
          for (output_index in seq_along(output_names)) result[[length(result) + 1L]] <- output_values[[output_index]]
          names(result) <- c(original_names, output_names)
        }
        attr(result, "row.names") <- if (group_count == 0L) integer() else c(NA_integer_, -as.integer(group_count))
      }

      captured <- capture_frame(result, preserve_data_table_element_names = TRUE, owned = TRUE)
      output_schema <- plain_metadata_storage(captured$descriptor$schema)
      output_positions <- seq.int(length(retained_positions) + 1L, length(retained_positions) + length(output_names))
      if (
        any(!vapply(output_schema[output_positions], function(column) identical(column$semantics, value_semantics), logical(1L))) ||
          length(plain_metadata_storage(captured$descriptor$frameSemantics$keyColumnIds)) != 0L
      ) {
        abort("internal-error", "Pivot wider changed R scalar or key metadata")
      }
      source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      assigned_ids <- c(source_ids[retained_positions], output_ids)
      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      for (position in seq_along(output_schema)) {
        output_schema[[position]]$id <- assigned_ids[[position]]
        output_schema[[position]]$position <- position - 1L
        if (position <= length(retained_positions)) {
          source_column <- source_schema[[retained_positions[[position]]]]
          output_column <- output_schema[[position]]
          if (
            !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              !identical(output_column$semantics, source_column$semantics)
          ) {
            abort("internal-error", "Pivot wider changed retained R column metadata")
          }
          output_schema[[position]]$nullable <- source_column$nullable
        } else {
          output_schema[[position]]$nullable <- TRUE
        }
      }
      descriptor <- captured$descriptor
      descriptor$schema <- json_array(output_schema)
      descriptor$frameSemantics$keyColumnIds <- json_array(character())
      old_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      new_bytes <- sum(vapply(assigned_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      metadata_bytes <- captured$metadataBytes
      if (new_bytes > old_bytes) {
        budget <- new_payload_budget(metadata_bytes)
        spend_payload_budget(budget, new_bytes - old_bytes, "Pivot wider output identities")
        metadata_bytes <- budget$used
      }
      capture <- new.env(parent = emptyenv())
      capture$mode <- "isolated"
      capture$snapshot <- captured$snapshot
      capture$sourceReader <- NULL
      capture$descriptor <- descriptor
      set_sequential_row_origins(capture, group_count, group_count)
      capture$metadataBytes <- metadata_bytes
      capture$metrics <- captured$metrics
      capture$sortCache <- new_sort_cache()
      finish_capture(capture)
    }

    portable_regex_text_limit_message <- paste0(
      "Regex extraction source values must contain at most 8,192 Unicode scalar values ",
      "and 8,192 UTF-8 bytes."
    )

    # regexec(perl = TRUE) reshapes one regexpr(perl = TRUE) call per value, so a single call over the distinct values
    # gives the same match and group positions. Returns the first invalid row instead when a source value fails the
    # UTF-8 or portable length checks, and NULL when the regex engine warns.
    extract_regex_values <- function(values, pattern, group, participation_pattern) {
      distinct <- unique.default(values)
      rows <- match(values, distinct)
      present <- which(!is.na(distinct))
      text <- distinct[present]
      encodings <- Encoding(text)
      utf8 <- rep.int(NA_character_, length(text))
      latin1 <- encodings == "latin1"
      other <- !latin1 & encodings != "bytes"
      utf8[latin1] <- iconv(text[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
      utf8[other] <- iconv(text[other], from = "UTF-8", to = "UTF-8", sub = NA_character_)
      bad <- is.na(utf8)
      bad[!bad] <- nchar(utf8[!bad], type = "chars") > 8192L | nchar(utf8[!bad], type = "bytes") > 8192L
      if (any(bad)) {
        flagged <- logical(length(distinct))
        flagged[present[bad]] <- TRUE
        return(list(invalid_row = which(flagged[rows])[[1L]]))
      }
      matched <- tryCatch(
        withCallingHandlers(
          regexpr(pattern, utf8, perl = TRUE, useBytes = FALSE),
          warning = function(warning) stop("regex evaluation failed", call. = FALSE)
        ),
        error = function(error) NULL
      )
      if (is.null(matched)) return(NULL)
      starts <- cbind(as.integer(matched), attr(matched, "capture.start", exact = TRUE))
      lengths <- cbind(as.integer(attr(matched, "match.length", exact = TRUE)), attr(matched, "capture.length", exact = TRUE))
      found <- starts[, 1L] != -1L
      if (!identical(participation_pattern, pattern) && any(found)) {
        candidates <- which(found)
        full <- substring(utf8[candidates], starts[candidates, 1L], starts[candidates, 1L] + lengths[candidates, 1L] - 1L)
        participation <- regexpr(paste0("^(?:", participation_pattern, ")\\z"), full, perl = TRUE, useBytes = FALSE)
        found[candidates[as.integer(participation) == -1L]] <- FALSE
      }
      output <- rep.int(NA_character_, length(distinct))
      selected <- group + 1L
      if (selected <= ncol(starts)) {
        chosen <- which(found & starts[, selected] >= 0L)
        output[present[chosen]] <- substring(utf8[chosen], starts[chosen, selected], starts[chosen, selected] + lengths[chosen, selected] - 1L)
      }
      list(values = output[rows])
    }

    extract_regex_group_at <- function(
      value,
      position,
      old_name,
      pattern,
      group,
      new_name,
      participation_pattern = pattern,
      library = "base"
    ) {
      pattern <- bounded_utf8(pattern, "pattern", 16384L)
      if (
        identical(pattern, "") || nchar(pattern, type = "chars") > 4096L ||
          any(utf8ToInt(pattern) == 0L) || grepl("[\r\n]", pattern, perl = TRUE)
      ) {
        abort("invalid-view-query", "Regex extraction pattern exceeds the portable scalar or UTF-8 limit")
      }
      group <- whole_number(group, "group", 9L)
      participation_pattern <- bounded_utf8(participation_pattern, "participation_pattern", 16384L)
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (
        identical(new_name, "") || any(utf8ToInt(new_name) == 0L) ||
          grepl("[\r\n]", new_name, perl = TRUE)
      ) {
        abort("invalid-column-name", "Regex extraction output name is invalid")
      }
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the regex-extraction column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the regex-extraction column name no longer matches the R dataframe")
      }
      if (!source_column$semantics$kind %in% c("character", "factor")) {
        abort("invalid-view-query", "Regex extraction requires a character or factor column")
      }
      if (new_name %in% attr(value, "names", exact = TRUE)) {
        abort("column-name-collision", "Regex extraction output column already exists")
      }
      if (column_count + 1L > maximum_columns) abort("invalid-view-query", "Regex extraction exceeds the R column limit")

      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- as.character(result[[position]])
      extract_row <- function(row_index) {
        source <- source_values[[row_index]]
        if (is.na(source)) return(NA_character_)
        source <- bounded_utf8(
          source,
          sprintf("Regex extraction source value %d", row_index),
          maximum_operation_output_bytes
        )
        if (nchar(source, type = "chars") > 8192L || nchar(source, type = "bytes") > 8192L) {
          abort("invalid-view-query", portable_regex_text_limit_message)
        }
        match <- tryCatch(
          withCallingHandlers(
            regexec(pattern, source, perl = TRUE, useBytes = FALSE)[[1L]],
            warning = function(warning) stop("regex evaluation failed", call. = FALSE)
          ),
          error = function(error) abort("invalid-view-query", "Regex extraction could not apply the portable pattern")
        )
        if (length(match) == 1L && identical(as.integer(match[[1L]]), -1L)) return(NA_character_)
        selected <- group + 1L
        starts <- as.integer(match)
        lengths <- as.integer(attr(match, "match.length", exact = TRUE))
        if (!identical(participation_pattern, pattern)) {
          full_match <- if (lengths[[1L]] == 0L) "" else substr(source, starts[[1L]], starts[[1L]] + lengths[[1L]] - 1L)
          participation <- regexec(
            paste0("^(?:", participation_pattern, ")\\z"),
            full_match,
            perl = TRUE,
            useBytes = FALSE
          )[[1L]]
          if (length(participation) == 1L && identical(as.integer(participation[[1L]]), -1L)) {
            return(NA_character_)
          }
        }
        if (selected > length(starts) || starts[[selected]] < 0L) return(NA_character_)
        if (lengths[[selected]] == 0L) return("")
        output <- substr(source, starts[[selected]], starts[[selected]] + lengths[[selected]] - 1L)
        bounded_operation_output(output, "Regex extraction")
      }
      extracted <- extract_regex_values(source_values, pattern, group, participation_pattern)
      if (!is.null(extracted$invalid_row)) extract_row(extracted$invalid_row)
      transformed <- if (is.null(extracted$values)) {
        vapply(seq_along(source_values), extract_row, character(1L), USE.NAMES = FALSE)
      } else {
        extracted$values
      }
      if (!identical(library, "base")) {
        result <- library_assign(result, length(result) + 1L, list(transformed), c(names(result), new_name), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(original_names, new_name)
      }
      result
    }

    prepare_find_replace_regex <- function(find, replacement, maximum_text_bytes, abort) {
      force(find)
      force(replacement)
      force(maximum_text_bytes)
      force(abort)
      operation_name <- "Find and Replace"
      reject_oversized_output <- function() {
        abort(
          "operation-output-too-large",
          sprintf("%s would produce text longer than %d UTF-8 bytes", operation_name, maximum_text_bytes)
        )
      }
      require_bounded_size <- function(bytes) {
        if (!is.finite(bytes) || bytes > maximum_text_bytes) reject_oversized_output()
      }
      checked_regex <- function(expression) {
        tryCatch(
          withCallingHandlers(
            force(expression),
            warning = function(warning) stop("regex evaluation failed", call. = FALSE)
          ),
          error = function(error) {
            abort("invalid-view-query", "Find and Replace could not apply the requested regular expression")
          }
        )
      }
      parse_regex_replacement <- function(value) {
        characters <- strsplit(value, "", fixed = TRUE)[[1L]]
        plain_literal_bytes <- 0
        case_literal_bytes <- 0
        plain_references <- integer(9L)
        case_references <- integer(9L)
        case_conversion <- FALSE
        add_literal <- function(character) {
          bytes <- as.double(nchar(character, type = "bytes"))
          if (case_conversion) {
            case_literal_bytes <<- case_literal_bytes + bytes
          } else {
            plain_literal_bytes <<- plain_literal_bytes + bytes
          }
        }
        index <- 1L
        while (index <= length(characters)) {
          character <- characters[[index]]
          if (!identical(character, "\\")) {
            add_literal(character)
            index <- index + 1L
            next
          }
          if (index == length(characters)) {
            add_literal("\\")
            break
          }
          escaped <- characters[[index + 1L]]
          if (identical(escaped, "\\")) {
            add_literal("\\")
          } else if (escaped %in% as.character(seq_len(9L))) {
            reference <- as.integer(escaped)
            if (case_conversion) {
              case_references[[reference]] <- case_references[[reference]] + 1L
            } else {
              plain_references[[reference]] <- plain_references[[reference]] + 1L
            }
          } else if (escaped %in% c("U", "L")) {
            case_conversion <- TRUE
          } else if (identical(escaped, "E")) {
            case_conversion <- FALSE
          } else {
            add_literal("\\")
            add_literal(escaped)
          }
          index <- index + 2L
        }
        list(
          plainLiteralBytes = plain_literal_bytes,
          caseLiteralBytes = case_literal_bytes,
          plainReferences = plain_references,
          caseReferences = case_references
        )
      }
      capture_bytes <- function(match_vector, capture_index, byte_prefix) {
        starts <- attr(match_vector, "capture.start", exact = TRUE)
        lengths <- attr(match_vector, "capture.length", exact = TRUE)
        if (
          is.null(starts) ||
            is.null(lengths) ||
            !is.matrix(starts) ||
            !is.matrix(lengths) ||
            ncol(starts) < capture_index ||
            ncol(lengths) < capture_index
        ) {
          return(0)
        }
        capture_starts <- starts[, capture_index]
        capture_lengths <- lengths[, capture_index]
        if (isTRUE(attr(match_vector, "useBytes", exact = TRUE))) {
          return(sum(as.double(capture_lengths[capture_starts >= 0L & capture_lengths > 0L])))
        }
        sum(vapply(seq_along(capture_starts), function(index) {
          start <- capture_starts[[index]]
          capture_length <- capture_lengths[[index]]
          if (start < 0L || capture_length <= 0L) return(0)
          end <- start + capture_length
          if (start < 1L || end > length(byte_prefix)) return(as.double(maximum_text_bytes))
          byte_prefix[[end]] - byte_prefix[[start]]
        }, numeric(1L), USE.NAMES = FALSE))
      }
      parsed_regex_replacement <- parse_regex_replacement(replacement)
      function(value) {
        input_bytes <- as.double(nchar(value, type = "bytes"))
        matches <- checked_regex(gregexpr(find, value, perl = TRUE))
        positions <- matches[[1L]]
        if (length(positions) == 1L && identical(as.integer(positions[[1L]]), -1L)) return(value)
        matched_values <- regmatches(value, matches)[[1L]]
        matched_bytes <- sum(as.double(nchar(matched_values, type = "bytes")))
        capture_byte_prefix <- if (isTRUE(attr(positions, "useBytes", exact = TRUE))) {
          NULL
        } else {
          c(0, cumsum(as.double(nchar(strsplit(value, "", fixed = TRUE)[[1L]], type = "bytes"))))
        }
        replacement_bound <- length(matched_values) * (
          parsed_regex_replacement$plainLiteralBytes +
            parsed_regex_replacement$caseLiteralBytes * 16
        )
        for (capture_index in seq_len(9L)) {
          capture_size <- capture_bytes(positions, capture_index, capture_byte_prefix)
          replacement_bound <- replacement_bound +
            parsed_regex_replacement$plainReferences[[capture_index]] * capture_size +
            parsed_regex_replacement$caseReferences[[capture_index]] * capture_size * 16
        }
        require_bounded_size(input_bytes - matched_bytes + replacement_bound)
        return(checked_regex(gsub(find, replacement, value, perl = TRUE)))
      }
    }

    find_replace_column_at <- function(
      value,
      position,
      old_name,
      find,
      replacement,
      regex = FALSE,
      new_name = NULL,
      library = "base"
    ) {
      find <- bounded_utf8(find, "find")
      replacement <- bounded_utf8(replacement, "replacement")
      if (!is.logical(regex) || length(regex) != 1L || is.na(regex)) {
        abort("invalid-view-query", "findReplace.regex must be TRUE or FALSE")
      }
      replace_value <- if (isTRUE(regex)) {
        prepare_find_replace_regex(find, replacement, maximum_text_bytes, abort)
      } else {
        reject_oversized_output <- function() {
          abort(
            "operation-output-too-large",
            sprintf("Find and Replace would produce text longer than %d UTF-8 bytes", maximum_text_bytes)
          )
        }
        require_bounded_size <- function(bytes) {
          if (!is.finite(bytes) || bytes > maximum_text_bytes) reject_oversized_output()
        }
        function(value) {
          input_bytes <- as.double(nchar(value, type = "bytes"))
          replacement_bytes <- as.double(nchar(replacement, type = "bytes"))
          if (identical(find, "")) {
            require_bounded_size(input_bytes + (nchar(value, type = "chars") + 1) * replacement_bytes)
            literal_replacement <- gsub("\\", "\\\\", replacement, fixed = TRUE)
            return(gsub("", literal_replacement, value, perl = TRUE))
          }
          matches <- gregexpr(find, value, fixed = TRUE)[[1L]]
          match_count <- if (
            length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)
          ) 0 else length(matches)
          require_bounded_size(
            input_bytes + match_count * (replacement_bytes - nchar(find, type = "bytes"))
          )
          if (match_count == 0L) return(value)
          gsub(find, replacement, value, fixed = TRUE)
        }
      }
      transform_text_column_at(
        value,
        position,
        old_name,
        new_name,
        "findReplace",
        replace_value,
        library
      )
    }

    round_integer64_values <- function(values, digits) {
      if (!requireNamespace("bit64", quietly = TRUE)) {
        abort("missing-package", "bit64 is required to round an integer64 column")
      }
      if (digits >= 0) return(values)

      places <- -digits
      present <- !is.na(values)
      if (!any(present)) return(values)
      zero <- bit64::as.integer64(0L)
      magnitude <- abs(values[present])
      if (places > 19) {
        rounded <- rep(zero, length(magnitude))
      } else if (places == 19) {
        half <- bit64::as.integer64("5000000000000000000")
        if (any(magnitude > half)) {
          abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
        }
        rounded <- rep(zero, length(magnitude))
      } else {
        unit <- bit64::as.integer64(paste0("1", strrep("0", as.integer(places))))
        quotient <- magnitude %/% unit
        remainder <- magnitude %% unit
        half <- unit %/% bit64::as.integer64(2L)
        round_up <- remainder > half |
          (remainder == half & quotient %% bit64::as.integer64(2L) == bit64::as.integer64(1L))
        maximum_quotient <- bit64::as.integer64("9223372036854775807") %/% unit
        if (any(round_up & quotient >= maximum_quotient)) {
          abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
        }
        quotient[round_up] <- quotient[round_up] + bit64::as.integer64(1L)
        rounded <- quotient * unit
      }
      rounded[values[present] < zero] <- -rounded[values[present] < zero]
      if (anyNA(rounded)) {
        abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
      }
      result <- values
      result[present] <- rounded
      result
    }

    round_coarse_double_values <- function(values, digits) {
      result <- values * 1.0
      finite <- is.finite(values)
      if (digits <= -309) {
        result[finite] <- values[finite] * 0
        return(result)
      }

      # Beyond 22 places the decimal unit is no longer an exact double.
      # Every affected value is an integer, so compare its exact decimal digits.
      places <- -digits
      unit <- 10^places
      small <- finite & abs(values) < unit / 4
      result[small] <- values[small] * 0
      eligible <- which(finite & !small & abs(values) < unit * 2^54)
      if (!length(eligible)) return(result)

      text <- sprintf("%.0f", abs(values[eligible]))
      width <- nchar(text)
      split <- pmax(width - places, 0L)
      quotient <- ifelse(split > 0, substr(text, 1L, split), "0")
      remainder <- paste0(strrep("0", pmax(places - width, 0L)), substr(text, split + 1L, width))
      half <- paste0("5", strrep("0", places - 1L))
      odd <- as.integer(substr(quotient, nchar(quotient), nchar(quotient))) %% 2L == 1L
      up <- which(remainder > half | (remainder == half & odd))
      if (length(up)) {
        increment <- as.double(quotient[up])
        safe <- increment < 2^53
        quotient[up[safe]] <- sprintf("%.0f", increment[safe] + 1)
        for (index in up[!safe]) quotient[[index]] <- add_unsigned_decimal(quotient[[index]], "1")
      }
      rounded <- as.double(paste0(quotient, strrep("0", places)))
      result[eligible] <- ifelse(values[eligible] < 0, -rounded, rounded)
      result
    }

    min_max_scale_values <- function(values) {
      if (inherits(values, "integer64")) {
        present <- !is.na(values)
        scaled <- rep.int(NA_real_, length(values))
        if (!any(present)) return(scaled)

        present_values <- values[present]
        minimum <- min(present_values)
        maximum <- max(present_values)
        if (isTRUE(minimum == maximum)) {
          scaled[present] <- 0
          return(scaled)
        }

        # A 2^32 limb keeps every quotient and remainder exactly representable
        # as a double. The final addition is therefore the only rounding step.
        limb_base_double <- 4294967296
        limb_base <- bit64::as.integer64("4294967296")
        quotients <- present_values %/% limb_base
        remainders <- present_values %% limb_base
        minimum_quotient <- minimum %/% limb_base
        minimum_remainder <- minimum %% limb_base
        maximum_quotient <- maximum %/% limb_base
        maximum_remainder <- maximum %% limb_base
        deltas <-
          (as.double(quotients) - as.double(minimum_quotient)) * limb_base_double +
          (as.double(remainders) - as.double(minimum_remainder))
        span <-
          (as.double(maximum_quotient) - as.double(minimum_quotient)) * limb_base_double +
          (as.double(maximum_remainder) - as.double(minimum_remainder))
        if (!is.finite(span) || span <= 0) {
          abort("internal-error", "R integer64 min-max scaling produced an invalid range")
        }
        present_scaled <- pmin(1, pmax(0, deltas / span))
        present_scaled[present_values == minimum] <- 0
        present_scaled[present_values == maximum] <- 1
        scaled[present] <- present_scaled
        return(scaled)
      }

      numeric_values <- suppressWarnings(as.double(values))
      finite <- is.finite(numeric_values)
      scaled <- rep.int(NA_real_, length(numeric_values))
      if (!any(finite)) return(scaled)

      finite_values <- numeric_values[finite]
      minimum <- min(finite_values)
      maximum <- max(finite_values)
      if (maximum == minimum) {
        scaled[finite] <- 0
      } else {
        span <- maximum - minimum
        scaled[finite] <- if (is.finite(span)) {
          (finite_values - minimum) / span
        } else {
          (finite_values / 2 - minimum / 2) / (maximum / 2 - minimum / 2)
        }
      }
      scaled[!is.finite(scaled)] <- NA_real_
      scaled
    }

    transform_numeric_column_at <- function(
      value,
      position,
      old_name,
      operation,
      digits = 0,
      new_name = NULL,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the numeric column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the numeric column name no longer matches the R dataframe")
      }
      if (!source_column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid-view-query", sprintf("%s requires a numeric R column", operation))
      }
      if (!operation %in% c("minMaxScale", "roundNumber", "floorNumber", "ceilNumber")) {
        abort("internal-error", "the R numeric transform is unsupported")
      }
      digits <- signed_whole_number(digits, "digits", Inf)
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!is.null(new_name)) {
        new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
        if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
        if (is_private_column_name(new_name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
      }
      in_place <- is.null(new_name) || identical(new_name, old_name)
      if (!in_place && any(names(value) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (!in_place && column_count >= maximum_columns) {
        abort("invalid-view-query", sprintf("%s exceeds the supported R column limit", operation))
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- result[[position]]
      transformed <- if (identical(operation, "minMaxScale")) {
        min_max_scale_values(source_values)
      } else if (identical(source_column$semantics$kind, "integer64")) {
        if (identical(operation, "roundNumber")) round_integer64_values(source_values, digits) else source_values
      } else {
        switch(
          operation,
          roundNumber = if (digits < -22) {
            round_coarse_double_values(source_values, digits)
          } else {
            base::round(source_values, digits = digits)
          },
          floorNumber = base::floor(source_values),
          ceilNumber = base::ceiling(source_values)
        )
      }
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) transformed <- unname(transformed)
        result <- library_assign(result, if (in_place) position else column_count + 1L, list(transformed),
          if (in_place) names(result) else c(names(result), new_name), library)
      } else if (in_place) {
        if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = position, value = transformed)
        } else {
          result[[position]] <- transformed
        }
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_name, value = transformed)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(original_names, new_name)
      }
      result
    }

    round_number_column_at <- function(value, position, old_name, digits = 0, new_name = NULL, library = "base") {
      transform_numeric_column_at(value, position, old_name, "roundNumber", digits, new_name, library)
    }

    min_max_scale_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_numeric_column_at(value, position, old_name, "minMaxScale", 0, new_name, library)
    }

    floor_number_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_numeric_column_at(value, position, old_name, "floorNumber", 0, new_name, library)
    }

    ceil_number_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_numeric_column_at(value, position, old_name, "ceilNumber", 0, new_name, library)
    }

    format_datetime_column_at <- function(value, position, old_name, format, new_name = NULL, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the formatDatetime column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the formatDatetime column name no longer matches the R dataframe")
      }
      if (!source_column$semantics$kind %in% c("date", "datetime", "clock_datetime")) {
        abort("invalid-view-query", "formatDatetime requires a Date, POSIXct or clock timestamp R column")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      format <- bounded_utf8(format, "format")
      if (identical(format, "")) {
        abort("invalid-view-query", "formatDatetime.format must be a non-empty string")
      }

      if (!is.null(new_name)) {
        new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
        if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
        if (is_private_column_name(new_name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
      }
      in_place <- is.null(new_name) || identical(new_name, old_name)
      if (!in_place && any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (!in_place && column_count >= maximum_columns) {
        abort("invalid-view-query", "formatDatetime exceeds the supported R column limit")
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- result[[position]]
      check_output <- function(item, index) bounded_operation_output(item, "Format datetime")
      distinct_keys <- NULL
      start <- 1L
      if (identical(source_column$semantics$kind, "clock_datetime")) {
        transformed <- bounded_utf8_column(clock_format(source_values, format), check_output)
        format_count <- 0L
      } else {
        source_storage <- unique.default(unclass(source_values))
        distinct_keys <- match(unclass(source_values), source_storage)
        format_count <- length(source_storage)
        transformed <- rep.int(NA_character_, format_count)
      }
      while (start <= format_count) {
        end <- min(format_count, start + maximum_operation_output_chunk_rows - 1L)
        positions <- seq.int(start, end)
        numeric_chunk <- source_storage[positions]
        source_chunk <- if (identical(source_column$semantics$kind, "date")) {
          structure(numeric_chunk, class = "Date")
        } else {
          timezone <- source_column$semantics$timezone
          attributes(numeric_chunk) <- if (is.null(timezone)) {
            list(class = c("POSIXct", "POSIXt"))
          } else {
            list(class = c("POSIXct", "POSIXt"), tzone = timezone)
          }
          numeric_chunk
        }
        if (any(is.nan(numeric_chunk)) || any(!is.na(numeric_chunk) & !is.finite(numeric_chunk))) {
          abort("unsupported-cell", "formatDatetime cannot format a non-finite Date or POSIXct value")
        }
        present <- !is.na(numeric_chunk)
        if (
          identical(source_column$semantics$kind, "date") &&
            any(present & numeric_chunk != floor(numeric_chunk))
        ) {
          abort("unsupported-cell", "formatDatetime cannot format a fractional Date")
        }
        if (any(present)) {
          present_numeric <- numeric_chunk[present]
          present_source <- if (identical(source_column$semantics$kind, "date")) {
            structure(present_numeric, class = "Date")
          } else {
            timezone <- source_column$semantics$timezone
            attributes(present_numeric) <- if (is.null(timezone)) {
              list(class = c("POSIXct", "POSIXt"))
            } else {
              list(class = c("POSIXct", "POSIXt"), tzone = timezone)
            }
            present_numeric
          }
          if (identical(source_column$semantics$kind, "date")) {
            invisible(display_date_values(present_source, "formatDatetime source"))
          } else {
            invisible(
              display_datetime_values(
                present_source,
                source_column$semantics$timezone,
                "formatDatetime source"
              )
            )
          }
        }
        transformed_chunk <- tryCatch(
          if (identical(source_column$semantics$kind, "date")) {
            base::format.Date(source_chunk, format = format)
          } else {
            timezone <- source_column$semantics$timezone
            if (is.null(timezone) || identical(timezone, "")) timezone <- "UTC"
            base::format.POSIXct(source_chunk, format = format, tz = timezone, usetz = FALSE)
          },
          error = function(error) {
            abort("invalid-view-query", "formatDatetime could not apply the requested strftime format")
          }
        )
        if (!is.character(transformed_chunk) || length(transformed_chunk) != storage_length(source_chunk)) {
          abort("internal-error", "formatDatetime returned an invalid R text result")
        }
        if (any(present & is.na(transformed_chunk))) {
          abort("invalid-view-query", "formatDatetime returned a missing result for a present datetime")
        }
        transformed_chunk[!present] <- NA_character_
        transformed[positions] <- bounded_utf8_column(transformed_chunk, check_output)
        start <- end + 1L
      }
      if (!is.null(distinct_keys)) transformed <- transformed[distinct_keys]

      if (!identical(library, "base")) {
        target <- if (in_place) position else length(result) + 1L
        result <- library_assign(result, target, list(transformed), if (in_place) names(result) else c(names(result), new_name), library)
      } else if (in_place) {
        if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = position, value = transformed)
        } else {
          result[[position]] <- transformed
        }
      } else if (identical(inspected$flavor, "r.data.table")) {
        result_classes <- class(result)
        class(result) <- NULL
        result_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(result_names, new_name)
        class(result) <- result_classes
        result <- repair_data_table_self_reference(result)
      } else {
        original_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(original_names, new_name)
      }
      result
    }

    assign_datetime_column <- function(result, inspected, transformed, position, new_name, in_place, library, operation) {
      column_count <- inspected$descriptor$shape$columns
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) transformed <- unname(transformed)
        result <- library_assign(
          result,
          if (in_place) position else column_count + 1L,
          list(transformed),
          if (in_place) names(result) else c(names(result), new_name),
          library
        )
      } else if (in_place) {
        if (identical(inspected$flavor, "r.data.table")) {
          data.table::set(result, j = position, value = transformed)
        } else {
          result[[position]] <- transformed
        }
      } else if (identical(inspected$flavor, "r.data.table")) {
        result_classes <- class(result)
        class(result) <- NULL
        result_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(result_names, new_name)
        class(result) <- result_classes
        result <- repair_data_table_self_reference(result)
      } else {
        original_names <- attr(result, "names", exact = TRUE)
        result[[storage_length(result) + 1L]] <- transformed
        attr(result, "names") <- c(original_names, new_name)
      }
      result
    }

    transform_datetime_column_at <- function(
      value,
      position,
      old_name,
      operation,
      new_name = NULL,
      part = NULL,
      amount = 0,
      unit = NULL,
      timezone = NULL,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", sprintf("the %s column position no longer matches the R dataframe", operation))
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", sprintf("the %s column name no longer matches the R dataframe", operation))
      }
      allowed_kinds <- if (identical(operation, "convertTimezone")) {
        c("datetime", "clock_datetime")
      } else {
        c("date", "datetime", "clock_datetime")
      }
      if (!source_column$semantics$kind %in% allowed_kinds) {
        abort(
          "invalid-view-query",
          if (identical(operation, "convertTimezone")) {
            "Timezone conversion requires a POSIXct or clock timestamp R column"
          } else {
            sprintf("%s requires a Date, POSIXct or clock timestamp R column", operation)
          }
        )
      }
      if (identical(operation, "extractDatetimePart")) {
        part <- bounded_utf8(part, "part")
        if (!part %in% c("year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second")) {
          abort("invalid-view-query", "extractDatetimePart.part is not a supported datetime component")
        }
      } else if (identical(operation, "truncateDatetime")) {
        part <- bounded_utf8(part, "part")
        if (!part %in% c("year", "month", "week", "day", "hour", "minute")) {
          abort("invalid-view-query", "truncateDatetime.part is not a supported truncation boundary")
        }
      } else if (identical(operation, "dateAdd")) {
        amount <- signed_whole_number(amount, "amount", 1000000)
        unit <- bounded_utf8(unit, "unit")
        if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
          abort("invalid-view-query", "dateAdd.unit is not a supported calendar or clock unit")
        }
      } else if (identical(operation, "convertTimezone")) {
        timezone <- bounded_utf8(timezone, "timezone")
        if (
          !nzchar(timezone) ||
            nchar(timezone, type = "bytes") > 255L ||
            !grepl("^[A-Za-z][A-Za-z0-9_+./-]*$", timezone, perl = TRUE)
        ) {
          abort("invalid-view-query", "convertTimezone.timezone must be a bounded IANA timezone name")
        }
        if (!timezone %in% base::OlsonNames()) {
          abort("invalid-view-query", sprintf("convertTimezone.timezone is not a recognized IANA timezone: %s", timezone))
        }
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!is.null(new_name)) {
        new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
        if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
        if (is_private_column_name(new_name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
      }
      in_place <- is.null(new_name) || identical(new_name, old_name)
      if (!in_place && any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (!in_place && column_count >= maximum_columns) {
        abort("invalid-view-query", sprintf("%s exceeds the supported R column limit", operation))
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      source_values <- result[[position]]
      transformed <- tryCatch(
        switch(
          operation,
          extractDatetimePart = datetime_part_values(source_values, part),
          truncateDatetime = truncate_datetime_values(source_values, part),
          dateAdd = datetime_add_values(source_values, amount, unit),
          convertTimezone = convert_timezone_values(source_values, timezone)
        ),
        error = function(error) abort("invalid-view-query", conditionMessage(error))
      )
      if (!identical(length(transformed), storage_length(source_values))) {
        abort("internal-error", sprintf("%s returned an invalid R result length", operation))
      }
      assign_datetime_column(result, inspected, transformed, position, new_name, in_place, library, operation)
    }

    extract_datetime_part_column_at <- function(value, position, old_name, part, new_name = NULL, library = "base") {
      transform_datetime_column_at(value, position, old_name, "extractDatetimePart", new_name, part = part, library = library)
    }

    truncate_datetime_column_at <- function(value, position, old_name, part, new_name = NULL, library = "base") {
      transform_datetime_column_at(value, position, old_name, "truncateDatetime", new_name, part = part, library = library)
    }

    add_to_date_column_at <- function(value, position, old_name, amount, unit, new_name = NULL, library = "base") {
      transform_datetime_column_at(
        value, position, old_name, "dateAdd", new_name, amount = amount, unit = unit, library = library
      )
    }

    convert_timezone_column_at <- function(value, position, old_name, timezone, new_name = NULL, library = "base") {
      transform_datetime_column_at(
        value, position, old_name, "convertTimezone", new_name, timezone = timezone, library = library
      )
    }

    date_diff_columns_at <- function(
      value,
      start_position,
      start_name,
      end_position,
      end_name,
      unit,
      new_name,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      start_position <- whole_number(start_position, "start column position", column_count)
      end_position <- whole_number(end_position, "end column position", column_count)
      if (start_position < 1L || start_position > column_count || end_position < 1L || end_position > column_count) {
        abort("stale-column", "the dateDiff column position no longer matches the R dataframe")
      }
      start_position <- as.integer(start_position)
      end_position <- as.integer(end_position)
      start_name <- bounded_utf8(start_name, "start_name", maximum_name_bytes)
      end_name <- bounded_utf8(end_name, "end_name", maximum_name_bytes)
      source_start <- inspected$descriptor$schema[[start_position]]
      source_end <- inspected$descriptor$schema[[end_position]]
      if (!identical(source_start$name, start_name) || !identical(source_end$name, end_name)) {
        abort("stale-column", "the dateDiff column name no longer matches the R dataframe")
      }
      if (identical(start_position, end_position)) {
        abort("invalid-view-query", "dateDiff.startColumn and endColumn must reference distinct columns")
      }
      if (
        !source_start$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
          !source_end$semantics$kind %in% c("date", "datetime", "clock_datetime")
      ) {
        abort("invalid-view-query", "Date difference requires Date, POSIXct or clock timestamp R columns")
      }
      unit <- bounded_utf8(unit, "unit")
      if (!unit %in% c("day", "hour", "second")) {
        abort("invalid-view-query", "dateDiff.unit must be day, hour, or second")
      }
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (any(attr(value, "names", exact = TRUE) == new_name)) {
        abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
      }
      if (column_count >= maximum_columns) {
        abort("invalid-view-query", "dateDiff exceeds the supported R column limit")
      }
      result <- structural_snapshot(value, inspected$flavor, library)
      transformed <- tryCatch(
        datetime_diff_values(result[[start_position]], result[[end_position]], unit),
        error = function(error) abort("invalid-view-query", conditionMessage(error))
      )
      assign_datetime_column(result, inspected, transformed, 0L, new_name, FALSE, library, "dateDiff")
    }

    integer64_fill_value <- function(text, label) {
      if (!requireNamespace("bit64", quietly = TRUE)) {
        abort("missing-package", "bit64 is required to fill an integer64 column")
      }
      parsed <- suppressWarnings(bit64::as.integer64(validate_integer64_text(text, label)))
      if (is.na(parsed)) {
        abort("invalid-view-value", sprintf("%s is not representable by bit64", label))
      }
      parsed
    }

    exact_integer64_median <- function(values) {
      if (!requireNamespace("bit64", quietly = TRUE)) {
        abort("missing-package", "bit64 is required to calculate an integer64 median")
      }
      ordered <- sort(values)
      count <- length(ordered)
      lower <- ordered[[(count + 1L) %/% 2L]]
      upper <- ordered[[(count + 2L) %/% 2L]]
      if (count %% 2L == 1L) return(lower)
      zero <- bit64::as.integer64(0L)
      two <- bit64::as.integer64(2L)
      midpoint <- if ((lower < zero && upper < zero) || (lower >= zero && upper >= zero)) {
        difference <- upper - lower
        if (!identical(as.character(difference %% two), "0")) {
          abort("invalid-view-value", "the integer64 median is not an integer")
        }
        lower + difference %/% two
      } else {
        total <- lower + upper
        if (!identical(as.character(total %% two), "0")) {
          abort("invalid-view-value", "the integer64 median is not an integer")
        }
        total %/% two
      }
      if (is.na(midpoint)) abort("invalid-view-value", "the integer64 median is outside the supported range")
      midpoint
    }

    safe_float_midpoint <- function(lower, upper) {
      if (lower == upper) return(lower)
      if (is.finite(lower) && is.finite(upper)) {
        return(base::mean.default(base::c(lower, upper)))
      }
      (lower + upper) / 2
    }

    fill_missing_value <- function(column, descriptor, replacement) {
      replacement <- exact_named_list_optional(
        replacement,
        "kind",
        "value",
        "replacement"
      )
      kind <- scalar_choice(
        replacement$kind,
        c("mean", "median", "mostFrequent", "string", "integer", "float", "decimal", "boolean", "date", "datetime"),
        "replacement$kind"
      )
      if (kind %in% c("mean", "median", "mostFrequent")) {
        if (!identical(names(replacement), "kind")) {
          abort("invalid-view-query", "a calculated replacement may not contain a value")
        }
      } else if (!setequal(names(replacement), c("kind", "value"))) {
        abort("invalid-view-query", "a typed replacement requires exactly one value")
      }

      semantic_kind <- descriptor$semantics$kind
      compatible <- switch(
        semantic_kind,
        character = kind %in% c("mostFrequent", "string"),
        factor = kind %in% c("mostFrequent", "string"),
        integer = kind %in% c("median", "integer"),
        integer64 = kind %in% c("median", "integer"),
        double = kind %in% c("mean", "median", "integer", "float"),
        logical = kind %in% c("mostFrequent", "boolean"),
        date = identical(kind, "date"),
        datetime = identical(kind, "datetime"),
        clock_datetime = identical(kind, "datetime"),
        FALSE
      )
      if (!compatible) {
        abort("invalid-view-query", "the replacement is incompatible with the selected R column")
      }

      missing <- is.na(column)
      if (kind %in% c("mean", "median", "mostFrequent") && !any(missing)) {
        return(list(column = column, addedFactorLevel = FALSE))
      }
      if (identical(kind, "mean")) {
        present <- column[!missing]
        if (length(present) == 0L) {
          abort("invalid-view-value", "the mean is unavailable because the selected column has no present values")
        }
        has_positive_infinity <- any(is.infinite(present) & present > 0)
        has_negative_infinity <- any(is.infinite(present) & present < 0)
        if (has_positive_infinity && has_negative_infinity) {
          abort("invalid-view-value", "the selected column has no usable numeric mean")
        }
        if (has_positive_infinity) {
          fill <- Inf
        } else if (has_negative_infinity) {
          fill <- -Inf
        } else {
          fill <- exact_binary64_mean(present)
        }
        result <- column
        result[missing] <- fill
        return(list(column = result, addedFactorLevel = FALSE))
      }
      if (identical(kind, "median")) {
        present <- column[!missing]
        if (length(present) == 0L) {
          abort("invalid-view-value", "the median is unavailable because the selected column has no present values")
        }
        fill <- if (identical(semantic_kind, "integer64")) {
          exact_integer64_median(present)
        } else {
          ordered <- sort(present)
          count <- length(ordered)
          lower <- ordered[[(count + 1L) %/% 2L]]
          upper <- ordered[[(count + 2L) %/% 2L]]
          midpoint <- safe_float_midpoint(as.double(lower), as.double(upper))
          if (is.nan(midpoint)) {
            abort("invalid-view-value", "the selected column has no usable numeric median")
          }
          if (identical(semantic_kind, "integer")) {
            if (!is.finite(midpoint) || midpoint != floor(midpoint)) {
              abort("invalid-view-value", "the integer median is not an integer")
            }
            midpoint <- as.integer(midpoint)
            if (is.na(midpoint)) abort("invalid-view-value", "the integer median is outside the R integer range")
          }
          midpoint
        }
        result <- column
        result[missing] <- fill
        return(list(column = result, addedFactorLevel = FALSE))
      }
      if (identical(kind, "mostFrequent")) {
        present <- column[!missing]
        if (length(present) == 0L) {
          abort(
            "invalid-view-value",
            "This column has no non-missing values. Choose a specific value."
          )
        }
        candidates <- unique(present)
        counts <- tabulate(match(present, candidates), nbins = length(candidates))
        winners <- which(counts == max(counts))
        if (length(winners) != 1L) {
          abort(
            "invalid-view-value",
            sprintf(
              "This column has no single most common value: %d values are tied. Choose a specific value.",
              length(winners)
            )
          )
        }
        result <- column
        result[missing] <- candidates[[winners[[1L]]]]
        return(list(column = result, addedFactorLevel = FALSE))
      }

      value <- replacement$value
      if (identical(semantic_kind, "character")) {
        fill <- bounded_utf8(value, "replacement$value")
        result <- column
        result[missing] <- fill
        return(list(column = result, addedFactorLevel = FALSE))
      }
      if (identical(semantic_kind, "factor")) {
        fill <- bounded_utf8(value, "replacement$value")
        if (!any(missing)) return(list(column = column, addedFactorLevel = FALSE))
        source_levels <- levels(column)
        added <- !fill %in% source_levels
        target_levels <- if (added) c(source_levels, fill) else source_levels
        result <- factor(as.character(column), levels = target_levels, ordered = is.ordered(column))
        result[missing] <- fill
        return(list(column = result, addedFactorLevel = added))
      }
      if (identical(semantic_kind, "integer")) {
        text <- normalize_integer_text(value, "replacement$value")
        numeric_value <- suppressWarnings(as.double(text))
        if (!is.finite(numeric_value) || numeric_value < -2147483647 || numeric_value > 2147483647) {
          abort("invalid-view-value", "replacement$value is outside the R integer range")
        }
        fill <- as.integer(numeric_value)
      } else if (identical(semantic_kind, "integer64")) {
        text <- normalize_integer_text(value, "replacement$value")
        fill <- integer64_fill_value(text, "replacement$value")
      } else if (identical(semantic_kind, "double")) {
        fill <- parse_finite_number(value, "replacement$value")
      } else if (identical(semantic_kind, "logical")) {
        fill <- parse_boolean(value, "replacement$value")
      } else if (identical(semantic_kind, "date")) {
        fill <- as.Date(as.double(parse_date_key(value, "replacement$value")), origin = "1970-01-01")
      } else if (identical(semantic_kind, "datetime")) {
        fill <- as.double(parse_datetime_key(value, descriptor$semantics, "replacement$value"))
      } else if (identical(semantic_kind, "clock_datetime")) {
        fill <- clock_parse_value(value, descriptor$semantics, "replacement$value")
      } else {
        abort("invalid-view-query", "the selected R column cannot be filled")
      }
      result <- column
      result[missing] <- fill
      list(column = result, addedFactorLevel = FALSE)
    }

    fill_missing_column_at <- function(value, position, old_name, replacement, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      descriptor <- inspected$descriptor$schema[[position]]
      if (!identical(descriptor$name, old_name)) {
        abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      filled <- fill_missing_value(value[[position]], descriptor, replacement)
      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) filled$column <- unname(filled$column)
        result <- library_assign(result, position, list(filled$column), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = filled$column)
      } else {
        result[[position]] <- filled$column
      }
      result
    }

    fill_missing_from_fallback_columns_at <- function(
      value,
      position,
      old_name,
      fallback_positions,
      fallback_names,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      target_descriptor <- inspected$descriptor$schema[[position]]
      if (!identical(target_descriptor$name, old_name)) {
        abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (
        !is.numeric(fallback_positions) ||
          anyNA(fallback_positions) ||
          any(!is.finite(fallback_positions)) ||
          any(fallback_positions != floor(fallback_positions)) ||
          length(fallback_positions) == 0L ||
          length(fallback_positions) > maximum_fill_fallback_columns ||
          any(fallback_positions < 1L) ||
          any(fallback_positions > column_count) ||
          anyDuplicated(fallback_positions) ||
          any(fallback_positions == position) ||
          !is.character(fallback_names) ||
          anyNA(fallback_names) ||
          length(fallback_names) != length(fallback_positions)
      ) {
        abort("invalid-view-query", "the fallback-column selection is invalid")
      }
      fallback_positions <- as.integer(fallback_positions)
      fallback_names <- vapply(seq_along(fallback_names), function(index) {
        name <- bounded_utf8(fallback_names[[index]], sprintf("fallback_names[[%d]]", index), maximum_name_bytes)
        if (is_private_column_name(name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        if (!identical(inspected$descriptor$schema[[fallback_positions[[index]]]]$name, name)) {
          abort("stale-column", "a fallback column name no longer matches the R dataframe")
        }
        name
      }, character(1L), USE.NAMES = FALSE)

      target_kind <- target_descriptor$semantics$kind
      compatible_fallback_kind <- function(fallback_kind) {
        if (target_kind %in% c("character", "factor")) return(fallback_kind %in% c("character", "factor"))
        if (target_kind %in% c("integer", "integer64")) return(fallback_kind %in% c("integer", "integer64"))
        identical(fallback_kind, target_kind) && target_kind %in% c("double", "logical", "date", "datetime", "clock_datetime")
      }
      fallback_descriptors <- lapply(fallback_positions, function(fallback_position) {
        descriptor <- inspected$descriptor$schema[[fallback_position]]
        if (
          !compatible_fallback_kind(descriptor$semantics$kind) ||
            (identical(target_kind, "clock_datetime") &&
              (!identical(descriptor$semantics$clock, target_descriptor$semantics$clock) ||
                !identical(descriptor$semantics$precision, target_descriptor$semantics$precision)))
        ) {
          abort(
            "invalid-view-query",
            sprintf("fallback column %s is incompatible with the selected R column", descriptor$name)
          )
        }
        descriptor
      })

      result_values <- value[[position]]
      if (identical(target_kind, "factor")) {
        result_text <- as.character(result_values)
        target_levels <- levels(result_values)
        for (index in seq_along(fallback_positions)) {
          fallback_text <- as.character(value[[fallback_positions[[index]]]])
          use <- is.na(result_text) & !is.na(fallback_text)
          if (!any(use)) next
          additions <- unique(fallback_text[use])
          additions <- additions[!additions %in% target_levels]
          if (length(target_levels) + length(additions) > maximum_factor_levels) {
            abort("factor-levels-too-large", sprintf("the filled factor has more than %d levels", maximum_factor_levels))
          }
          target_levels <- c(target_levels, additions)
          result_text[use] <- fallback_text[use]
        }
        result_values <- factor(result_text, levels = target_levels, ordered = is.ordered(result_values))
      } else {
        for (index in seq_along(fallback_positions)) {
          fallback_values <- value[[fallback_positions[[index]]]]
          use <- is.na(result_values) & !is.na(fallback_values)
          if (!any(use)) next
          fallback_kind <- fallback_descriptors[[index]]$semantics$kind
          converted <- if (identical(target_kind, "character")) {
            as.character(fallback_values[use])
          } else if (identical(target_kind, "integer") && identical(fallback_kind, "integer64")) {
            if (!requireNamespace("bit64", quietly = TRUE)) {
              abort("missing-package", "bit64 is required to fill an integer column from integer64")
            }
            selected <- fallback_values[use]
            minimum <- bit64::as.integer64("-2147483647")
            maximum <- bit64::as.integer64("2147483647")
            if (any(selected < minimum | selected > maximum)) {
              abort("invalid-view-value", "a fallback integer64 value is outside the R integer range")
            }
            as.integer(as.character(selected))
          } else if (identical(target_kind, "integer64") && identical(fallback_kind, "integer")) {
            if (!requireNamespace("bit64", quietly = TRUE)) {
              abort("missing-package", "bit64 is required to fill an integer64 column")
            }
            bit64::as.integer64(fallback_values[use])
          } else {
            fallback_values[use]
          }
          result_values[use] <- converted
        }
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
        result <- library_assign(result, position, list(result_values), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = result_values)
      } else {
        result[[position]] <- result_values
      }
      result
    }

    fill_directional_values <- function(values, row_positions, direction, max_gap = NULL) {
      if (!direction %in% c("forward", "backward")) {
        stop("Open Wrangler received an invalid directional fill", call. = FALSE)
      }
      if (
        !is.null(max_gap) && (
          length(max_gap) != 1L || !is.numeric(max_gap) || is.na(max_gap) ||
            !is.finite(max_gap) || max_gap < 1 || max_gap > 1000000 || max_gap != floor(max_gap)
        )
      ) {
        stop("Open Wrangler received an invalid maximum gap", call. = FALSE)
      }
      result_values <- values
      ordered_missing <- is.na(result_values[row_positions])
      if (length(ordered_missing) > 0L && any(ordered_missing)) {
        runs <- rle(ordered_missing)
        run_ends <- cumsum(runs$lengths)
        run_starts <- run_ends - runs$lengths + 1L
        missing_runs <- which(runs$values)
        for (run_index in missing_runs) {
          run_length <- runs$lengths[[run_index]]
          if (!is.null(max_gap) && run_length > max_gap) next
          start <- run_starts[[run_index]]
          end <- run_ends[[run_index]]
          donor <- if (identical(direction, "forward")) start - 1L else end + 1L
          if (donor < 1L || donor > length(row_positions)) next
          donor_position <- row_positions[[donor]]
          if (is.na(result_values[donor_position])) next
          result_values[row_positions[start:end]] <- result_values[donor_position]
        }
      }
      result_values
    }

    fill_missing_directional_at <- function(
      value,
      position,
      old_name,
      order_positions,
      order_names,
      order_directions,
      order_nulls,
      direction,
      max_gap = NULL,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      target_descriptor <- inspected$descriptor$schema[[position]]
      if (!identical(target_descriptor$name, old_name)) {
        abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (
        !is.numeric(order_positions) ||
          anyNA(order_positions) ||
          any(!is.finite(order_positions)) ||
          any(order_positions != floor(order_positions)) ||
          length(order_positions) == 0L ||
          length(order_positions) > min(maximum_sort_rules, column_count) ||
          any(order_positions < 1L) ||
          any(order_positions > column_count) ||
          anyDuplicated(order_positions) ||
          any(order_positions == position) ||
          !is.character(order_names) ||
          anyNA(order_names) ||
          length(order_names) != length(order_positions) ||
          !is.character(order_directions) ||
          anyNA(order_directions) ||
          length(order_directions) != length(order_positions) ||
          any(!order_directions %in% c("asc", "desc")) ||
          !is.character(order_nulls) ||
          anyNA(order_nulls) ||
          length(order_nulls) != length(order_positions) ||
          any(!order_nulls %in% c("first", "last"))
      ) {
        abort("invalid-view-query", "the directional ordering selection is invalid")
      }
      order_positions <- as.integer(order_positions)
      order_names <- vapply(seq_along(order_names), function(index) {
        name <- bounded_utf8(order_names[[index]], sprintf("order_names[[%d]]", index), maximum_name_bytes)
        if (!identical(inspected$descriptor$schema[[order_positions[[index]]]]$name, name)) {
          abort("stale-column", "a directional ordering column no longer matches the R dataframe")
        }
        name
      }, character(1L), USE.NAMES = FALSE)
      direction <- scalar_choice(direction, c("forward", "backward"), "direction")
      if (!is.null(max_gap)) {
        max_gap <- whole_number(max_gap, "max_gap", maximum_fill_directional_gap)
        if (max_gap < 1L) abort("invalid-range", "max_gap must be positive")
        max_gap <- as.integer(max_gap)
      }

      if (!identical(library, "base")) {
        keys <- list()
        directions <- integer()
        for (index in seq_along(order_positions)) {
          column <- value[[order_positions[[index]]]]
          missing <- is.na(column)
          keys <- c(keys, list(if (identical(order_nulls[[index]], "first")) !missing else missing, column))
          directions <- c(directions, 1L, if (identical(order_directions[[index]], "desc")) -1L else 1L)
        }
        row_positions <- library_order(keys, directions, library, integer64_as_character)
      } else {
        row_positions <- seq_len(inspected$descriptor$shape$rows)
        for (rule_index in rev(seq_along(order_positions))) {
          rule_position <- order_positions[[rule_index]]
          column <- value[[rule_position]][row_positions]
          missing <- is.na(column)
          missing_positions <- row_positions[missing]
          present_positions <- which(!missing)
          present_order <- order_present_values(
            column[present_positions],
            inspected$descriptor$schema[[rule_position]]$semantics,
            identical(order_directions[[rule_index]], "desc")
          )
          ordered_present <- row_positions[present_positions[present_order]]
          row_positions <- if (identical(order_nulls[[rule_index]], "first")) {
            c(missing_positions, ordered_present)
          } else {
            c(ordered_present, missing_positions)
          }
        }
      }

      result_values <- fill_directional_values(value[[position]], row_positions, direction, max_gap)

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
        result <- library_assign(result, position, list(result_values), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = result_values)
      } else {
        result[[position]] <- result_values
      }
      result
    }

    interpolate_subnormal_units <- function(anchor, difference, weight, unit) {
      # Existing gap owner supplies exact subnormal units and the original binary64 weight.
      direction <- if (difference < 0) -1 else 1
      magnitude <- abs(difference)
      product <- magnitude * weight
      if (product < 0.5) {
        if (anchor == 0) return(if (direction < 0) -abs(anchor) else abs(anchor))
        return(anchor * unit)
      }

      # Dekker's splitter is 2^27 + 1; unequal subnormal anchors give |difference| < 2^53.
      # Here product >= 0.5 implies weight >= 2^-54, keeping nonzero product-residual intermediates normal.
      split <- 134217729 * magnitude
      high_magnitude <- split - (split - magnitude)
      low_magnitude <- magnitude - high_magnitude
      split <- 134217729 * weight
      high_weight <- split - (split - weight)
      low_weight <- weight - high_weight
      error <- low_magnitude * low_weight -
        (((product - high_magnitude * high_weight) - low_magnitude * high_weight) -
          high_magnitude * low_weight)

      nearest <- round(product)
      retained <- anchor + direction * nearest
      fraction <- product - nearest
      # Keep the multiplication residual separate at either half-unit boundary.
      above <- (fraction - 0.5) + error
      below <- (fraction + 0.5) + error
      negative <- retained < 0 ||
        (retained == 0 && direction * (fraction + error) < 0)
      if (above > 0 || (above == 0 && retained %% 2 != 0)) {
        retained <- retained + direction
      } else if (below < 0 || (below == 0 && retained %% 2 != 0)) {
        retained <- retained - direction
      }
      if (retained == 0) return(if (negative) -abs(retained) else abs(retained))
      retained * unit
    }

    fill_missing_linear_interpolation_at <- function(
      value,
      position,
      old_name,
      coordinate_position,
      coordinate_name,
      max_gap = NULL,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      coordinate_position <- whole_number(coordinate_position, "coordinate column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
      }
      if (coordinate_position < 1L || coordinate_position > column_count) {
        abort("stale-column", "the interpolation coordinate position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      coordinate_position <- as.integer(coordinate_position)
      if (identical(position, coordinate_position)) {
        abort("invalid-view-query", "the fill target cannot also be the interpolation coordinate")
      }
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      coordinate_name <- bounded_utf8(coordinate_name, "coordinate_name", maximum_name_bytes)
      target_descriptor <- inspected$descriptor$schema[[position]]
      coordinate_descriptor <- inspected$descriptor$schema[[coordinate_position]]
      if (!identical(target_descriptor$name, old_name)) {
        abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
      }
      if (!identical(coordinate_descriptor$name, coordinate_name)) {
        abort("stale-column", "the interpolation coordinate name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name) || is_private_column_name(coordinate_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!identical(target_descriptor$semantics$kind, "double")) {
        abort("invalid-view-query", "linear interpolation requires a floating-point R target column")
      }
      coordinate_kind <- coordinate_descriptor$semantics$kind
      if (!coordinate_kind %in% c("integer", "double", "date", "datetime", "clock_datetime")) {
        abort("invalid-view-query", "linear interpolation requires a numeric, Date, POSIXct or clock timestamp coordinate column")
      }
      if (!is.null(max_gap)) {
        max_gap <- whole_number(max_gap, "max_gap", maximum_fill_directional_gap)
        if (max_gap < 1L) abort("invalid-range", "max_gap must be positive")
        max_gap <- as.integer(max_gap)
      }

      coordinate_values <- if (identical(coordinate_kind, "clock_datetime")) {
        clock_offsets(value[[coordinate_position]])
      } else {
        as.double(value[[coordinate_position]])
      }
      if (anyNA(coordinate_values) || any(!is.finite(coordinate_values))) {
        abort("invalid-view-value", "every interpolation coordinate must be present and finite")
      }
      if (anyDuplicated(coordinate_values)) {
        abort("invalid-view-value", "interpolation coordinates must be unique")
      }
      row_positions <- if (identical(library, "base")) order(coordinate_values, method = "radix") else {
        library_order(list(coordinate_values), 1L, library, integer64_as_character)
      }
      result_values <- value[[position]]
      ordered_values <- result_values[row_positions]
      ordered_missing <- is.na(ordered_values)
      if (length(ordered_missing) > 0L && any(ordered_missing)) {
        runs <- rle(ordered_missing)
        run_ends <- cumsum(runs$lengths)
        run_starts <- run_ends - runs$lengths + 1L
        for (run_index in which(runs$values)) {
          run_length <- runs$lengths[[run_index]]
          if (!is.null(max_gap) && run_length > max_gap) next
          start <- run_starts[[run_index]]
          end <- run_ends[[run_index]]
          left <- start - 1L
          right <- end + 1L
          if (left < 1L || right > length(row_positions)) next
          left_value <- ordered_values[[left]]
          right_value <- ordered_values[[right]]
          if (!is.finite(left_value) || !is.finite(right_value)) next
          subnormal_gap <- abs(left_value) < .Machine$double.xmin &&
            abs(right_value) < .Machine$double.xmin && left_value != right_value
          if (subnormal_gap) {
            subnormal_unit <- .Machine$double.xmin * .Machine$double.eps
            subnormal_anchor <- left_value / subnormal_unit
            subnormal_difference <- right_value / subnormal_unit - subnormal_anchor
          }

          left_coordinate <- coordinate_values[[row_positions[[left]]]]
          right_coordinate <- coordinate_values[[row_positions[[right]]]]
          coordinate_width <- right_coordinate - left_coordinate
          scaled <- !is.finite(coordinate_width)
          if (scaled) {
            coordinate_scale <- max(abs(left_coordinate), abs(right_coordinate))
            scaled_left <- left_coordinate / coordinate_scale
            scaled_right <- right_coordinate / coordinate_scale
            coordinate_width <- scaled_right - scaled_left
          }
          if (!is.finite(coordinate_width) || coordinate_width <= 0) {
            abort("invalid-view-value", "interpolation coordinates cannot be represented safely")
          }
          for (ordered_index in start:end) {
            coordinate <- coordinate_values[[row_positions[[ordered_index]]]]
            weight <- if (scaled) {
              (coordinate / coordinate_scale - scaled_left) / coordinate_width
            } else {
              (coordinate - left_coordinate) / coordinate_width
            }
            if (!is.finite(weight) || weight <= 0 || weight >= 1) {
              abort("invalid-view-value", "interpolation coordinates cannot be represented safely")
            }
            interpolated <- if (weight == 0.5) {
              safe_float_midpoint(left_value, right_value)
            } else if (subnormal_gap) {
              interpolate_subnormal_units(subnormal_anchor, subnormal_difference, weight, subnormal_unit)
            } else if (sign(left_value) == sign(right_value)) {
              left_value + (right_value - left_value) * weight
            } else {
              left_value * (1 - weight) + right_value * weight
            }
            if (!is.finite(interpolated)) {
              abort("invalid-view-value", "linear interpolation produced a non-finite value")
            }
            result_values[[row_positions[[ordered_index]]]] <- interpolated
          }
        }
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
        result <- library_assign(result, position, list(result_values), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = result_values)
      } else {
        result[[position]] <- result_values
      }
      result
    }

    fill_missing_grouped_statistic_at <- function(
      value,
      position,
      old_name,
      key_positions,
      key_names,
      statistic,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      target_descriptor <- inspected$descriptor$schema[[position]]
      if (!identical(target_descriptor$name, old_name)) {
        abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (
        !is.numeric(key_positions) ||
          anyNA(key_positions) ||
          any(!is.finite(key_positions)) ||
          any(key_positions != floor(key_positions)) ||
          length(key_positions) == 0L ||
          length(key_positions) > column_count ||
          any(key_positions < 1L) ||
          any(key_positions > column_count) ||
          anyDuplicated(key_positions) ||
          any(key_positions == position) ||
          !is.character(key_names) ||
          anyNA(key_names) ||
          length(key_names) != length(key_positions)
      ) {
        abort("invalid-view-query", "the grouped-fill key selection is invalid")
      }
      key_positions <- as.integer(key_positions)
      supported_key_kinds <- c(
        "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
      )
      key_names <- vapply(seq_along(key_names), function(index) {
        name <- bounded_utf8(key_names[[index]], sprintf("key_names[[%d]]", index), maximum_name_bytes)
        if (is_private_column_name(name)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        descriptor <- inspected$descriptor$schema[[key_positions[[index]]]]
        if (!identical(descriptor$name, name)) {
          abort("stale-column", "a grouped-fill key no longer matches the R dataframe")
        }
        if (!descriptor$semantics$kind %in% supported_key_kinds) {
          abort("invalid-view-query", sprintf("R %s columns cannot be used as grouped-fill keys", descriptor$semantics$kind))
        }
        name
      }, character(1L), USE.NAMES = FALSE)
      statistic <- scalar_choice(statistic, c("median", "mean", "mostFrequent"), "statistic")
      target_kind <- target_descriptor$semantics$kind
      compatible <- switch(
        statistic,
        mean = identical(target_kind, "double"),
        median = target_kind %in% c("integer", "integer64", "double"),
        mostFrequent = target_kind %in% c("character", "factor", "logical"),
        FALSE
      )
      if (!compatible) {
        abort("invalid-view-query", "the grouped statistic is incompatible with the selected R column")
      }

      result_values <- value[[position]]
      if (length(result_values) > 0L && anyNA(result_values)) {
        evaluate_group <- function(group_rows) {
          missing_rows <- group_rows[is.na(result_values[group_rows])]
          if (length(missing_rows) == 0L) return(NULL)
          present <- result_values[group_rows[!is.na(result_values[group_rows])]]
          if (length(present) == 0L) return(NULL)

          fill <- NULL
          if (identical(statistic, "mean")) {
            has_positive_infinity <- any(is.infinite(present) & present > 0)
            has_negative_infinity <- any(is.infinite(present) & present < 0)
            if (has_positive_infinity && has_negative_infinity) return(NULL)
            if (has_positive_infinity) {
              fill <- Inf
            } else if (has_negative_infinity) {
              fill <- -Inf
            } else {
              fill <- exact_binary64_mean(present)
            }
          } else if (identical(statistic, "median")) {
            fill <- if (identical(target_kind, "integer64")) {
              exact_integer64_median(present)
            } else {
              ordered <- sort(present)
              count <- length(ordered)
              lower <- ordered[[(count + 1L) %/% 2L]]
              upper <- ordered[[(count + 2L) %/% 2L]]
              midpoint <- if (count %% 2L == 1L) {
                lower
              } else if (identical(target_kind, "double")) {
                safe_float_midpoint(lower, upper)
              } else {
                lower / 2 + upper / 2
              }
              if (is.nan(midpoint)) return(NULL)
              if (identical(target_kind, "integer")) {
                if (!is.finite(midpoint) || midpoint != floor(midpoint)) {
                  abort("invalid-view-value", "a grouped integer median is not an integer")
                }
                midpoint <- as.integer(midpoint)
                if (is.na(midpoint)) {
                  abort("invalid-view-value", "a grouped integer median is outside the R integer range")
                }
              }
              midpoint
            }
          } else {
            candidates <- unique(present)
            counts <- tabulate(match(present, candidates), nbins = length(candidates))
            winners <- which(counts == max(counts))
            if (length(winners) != 1L) return(NULL)
            fill <- candidates[[winners[[1L]]]]
          }
          list(rows = missing_rows, value = fill)
        }
        fills <- if (identical(library, "base")) {
          semantics <- lapply(key_positions, function(index) inspected$descriptor$schema[[index]]$semantics)
          lapply(group_rows(value, key_positions, semantics), evaluate_group)
        } else {
          library_group_apply(lapply(key_positions, function(index) value[[index]]), library, evaluate_group, integer64_as_character)
        }
        for (fill in fills) if (!is.null(fill)) result_values[fill$rows] <- fill$value
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
        result <- library_assign(result, position, list(result_values), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = result_values)
      } else {
        result[[position]] <- result_values
      }
      result
    }

    cast_text_source <- function(column, kind, label) {
      values <- if (identical(kind, "factor")) as.character(column) else column
      if (!is.character(values)) {
        abort("internal-error", sprintf("%s did not resolve to text", label))
      }
      bounded_utf8_column(values, function(item, index) bounded_utf8(item, sprintf("%s value %d", label, index)))
    }

    cast_string_values <- function(column, semantics, label) {
      kind <- semantics$kind
      values <- if (kind %in% c("character", "factor")) {
        cast_text_source(column, kind, label)
      } else if (identical(kind, "logical")) {
        ifelse(is.na(column), NA_character_, ifelse(column, "TRUE", "FALSE"))
      } else if (identical(kind, "integer")) {
        as.character(column)
      } else if (identical(kind, "integer64")) {
        as.character(column)
      } else if (identical(kind, "double")) {
        vapply(seq_along(column), function(index) {
          value <- column[[index]]
          if (is.nan(value)) return("NaN")
          if (is.na(value)) return(NA_character_)
          if (is.infinite(value)) return(if (value < 0) "-Inf" else "Inf")
          exact_double(value)
        }, character(1L), USE.NAMES = FALSE)
      } else if (identical(kind, "date")) {
        pad_iso_years(format(column, format = "%Y-%m-%d"))
      } else if (identical(kind, "datetime")) {
        format_iso_datetime(column, "UTC", utc_suffix = TRUE)
      } else if (identical(kind, "clock_datetime")) {
        clock_display(column)
      } else if (identical(kind, "difftime")) {
        display_difftime_values(unclass(column), semantics$units, label)
      } else {
        abort("internal-error", "castColumn encountered an unknown R source kind")
      }
      bounded_utf8_column(values, function(item, index) bounded_utf8(item, sprintf("%s result %d", label, index)))
    }

    cast_date_text <- function(values) {
      result <- structure(rep(NA_real_, length(values)), class = "Date")
      valid <- !is.na(values) & grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", values, perl = TRUE)
      if (any(valid)) {
        result[valid] <- suppressWarnings(as.Date(values[valid], format = "%Y-%m-%d"))
      }
      cast_canonical_dates(result)
    }

    cast_fixed_date_text <- function(values, input_format) {
      native_format <- switch(input_format,
        "DD/MM/YYYY" = "%d/%m/%Y",
        "MM/DD/YYYY" = "%m/%d/%Y",
        "YYYY-MM-DD" = "%Y-%m-%d"
      )
      iso <- identical(input_format, "YYYY-MM-DD")
      pattern <- if (iso) "^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z" else "^[0-9]{2}/[0-9]{2}/[0-9]{4}\\z"
      positive_year <- if (iso) !startsWith(values, "0000-") else !endsWith(values, "/0000")
      valid <- !is.na(values) & nchar(values, type = "bytes") == 10L &
        grepl(pattern, values, perl = TRUE) & positive_year
      result <- structure(rep(NA_real_, length(values)), class = "Date")
      if (any(valid)) {
        parsed <- suppressWarnings(as.Date(values[valid], format = native_format))
        # Components keep four-digit years, which glibc strftime does not pad before 1000.
        parts <- as.POSIXlt(parsed)
        year <- parts$year + 1900L
        month <- parts$mon + 1L
        rendered <- switch(input_format,
          "DD/MM/YYYY" = sprintf("%02d/%02d/%04d", parts$mday, month, year),
          "MM/DD/YYYY" = sprintf("%02d/%02d/%04d", month, parts$mday, year),
          "YYYY-MM-DD" = sprintf("%04d-%02d-%02d", year, month, parts$mday)
        )
        matches <- !is.na(parsed) & rendered == values[valid]
        parsed[!matches] <- as.Date(NA_character_)
        result[valid] <- parsed
      }
      result
    }

    cast_canonical_dates <- function(values) {
      result <- values
      present <- !is.na(result)
      if (!any(present)) return(result)
      days <- as.double(unclass(result[present]))
      distinct <- unique.default(days)
      dates <- structure(distinct, class = "Date")
      rendered <- pad_iso_years(format(dates, format = "%Y-%m-%d"))
      canonical <- grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", rendered, perl = TRUE) &
        !startsWith(rendered, "0000-")
      if (any(canonical)) {
        reparsed <- suppressWarnings(as.Date(rendered[canonical], format = "%Y-%m-%d"))
        canonical[canonical] <- !is.na(reparsed) & reparsed == dates[canonical]
      }
      result[which(present)[!canonical[match(days, distinct)]]] <- as.Date(NA_character_)
      result
    }

    cast_canonical_datetimes <- function(values) {
      result <- values
      present <- !is.na(result)
      if (!any(present)) return(result)
      rendered <- pad_iso_years(format(result[present], tz = "UTC", format = "%Y-%m-%dT%H:%M:%OS6", usetz = FALSE))
      canonical <- grepl(
        "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{6}\\z",
        rendered,
        perl = TRUE
      ) & !startsWith(rendered, "0000-")
      result[which(present)[!canonical]] <- as.POSIXct(NA_real_, origin = "1970-01-01", tz = "UTC")
      result
    }

    cast_datetime_text <- function(values) {
      result <- structure(
        rep(NA_real_, length(values)),
        class = c("POSIXct", "POSIXt"),
        tzone = "UTC"
      )
      date_values <- !is.na(values) & grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", values, perl = TRUE)
      if (any(date_values)) {
        parsed_dates <- suppressWarnings(as.Date(values[date_values], format = "%Y-%m-%d"))
        result[date_values] <- as.POSIXct(parsed_dates, tz = "UTC")
      }
      datetime_values <- !is.na(values) & grepl(
        "^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,6})?Z?\\z",
        values,
        perl = TRUE
      )
      if (any(datetime_values)) {
        normalized <- sub(" ", "T", values[datetime_values], fixed = TRUE)
        normalized <- sub("Z$", "", normalized, perl = TRUE)
        parsed <- suppressWarnings(strptime(normalized, format = "%Y-%m-%dT%H:%M:%OS", tz = "UTC"))
        result[datetime_values] <- as.POSIXct(parsed, tz = "UTC")
      }
      cast_canonical_datetimes(result)
    }

    cast_number_sources <- c("logical", "integer", "integer64", "double", "character", "factor")
    cast_calendar_sources <- c("character", "factor", "date", "datetime", "clock_datetime")
    cast_source_labels <- c(
      logical = "Boolean", integer = "Integer", integer64 = "Integer", double = "Float", character = "Text",
      factor = "Text", date = "Date", datetime = "Datetime", clock_datetime = "Datetime", difftime = "Duration"
    )
    cast_target_labels <- c(
      string = "Text", integer = "Integer", float = "Float", boolean = "Boolean", date = "Date", datetime = "Datetime"
    )

    cast_trimmed_text <- function(column, kind, label) {
      trimws(cast_text_source(column, kind, label), whitespace = "[ \t\r\n]")
    }

    cast_column_values <- function(column, semantics, raw_type, dtype, label, input_format = NULL) {
      source_kind <- semantics$kind
      supported_sources <- switch(
        dtype,
        string = c(union(cast_number_sources, cast_calendar_sources), "difftime"),
        integer = cast_number_sources,
        float = cast_number_sources,
        boolean = cast_number_sources,
        date = cast_calendar_sources,
        datetime = cast_calendar_sources
      )
      if (!source_kind %in% supported_sources) {
        source_label <- cast_source_labels[source_kind]
        abort(
          "invalid-view-query",
          sprintf(
            "Convert type cannot turn %s into %s.",
            if (is.na(source_label)) "values of this column type" else paste(source_label, "values"),
            cast_target_labels[[dtype]]
          )
        )
      }

      if (!is.null(input_format)) {
        dates <- cast_fixed_date_text(cast_text_source(column, source_kind, label), input_format)
        return(cast_canonical_datetimes(as.POSIXct(dates, tz = "UTC")))
      }

      if (identical(dtype, "string")) return(cast_string_values(column, semantics, label))
      if (identical(dtype, "integer")) {
        if (identical(source_kind, "integer64") || identical(source_kind, "integer")) return(column)
        if (identical(source_kind, "logical") || identical(source_kind, "double")) {
          return(suppressWarnings(as.integer(column)))
        }
        text <- cast_trimmed_text(column, source_kind, label)
        result <- rep.int(NA_integer_, length(text))
        valid <- grepl("^[+-]?[0-9]+\\z", text, perl = TRUE)
        result[valid] <- suppressWarnings(as.integer(text[valid]))
        return(result)
      }
      if (identical(dtype, "float")) {
        if (identical(source_kind, "double")) return(column)
        if (source_kind %in% c("logical", "integer")) return(as.double(column))
        if (identical(source_kind, "integer64")) return(suppressWarnings(integer64_as_double(column, ensure_integer64_bindings())))
        text <- cast_trimmed_text(column, source_kind, label)
        result <- rep.int(NA_real_, length(text))
        valid <- grepl("^[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?\\z", text, perl = TRUE)
        result[valid] <- as.double(text[valid])
        result[!is.finite(result)] <- NA_real_
        return(result)
      }
      if (identical(dtype, "boolean")) {
        if (identical(source_kind, "logical")) return(column)
        if (source_kind %in% c("integer", "double")) return(as.logical(column))
        if (identical(source_kind, "integer64")) return(as.logical(suppressWarnings(integer64_as_double(column, ensure_integer64_bindings()))))
        text <- cast_trimmed_text(column, source_kind, label)
        result <- rep.int(NA, length(text))
        result[grepl("^[Tt][Rr][Uu][Ee]\\z", text, perl = TRUE)] <- TRUE
        result[grepl("^[Ff][Aa][Ll][Ss][Ee]\\z", text, perl = TRUE)] <- FALSE
        return(result)
      }
      if (identical(dtype, "date")) {
        if (identical(source_kind, "date")) return(cast_canonical_dates(column))
        if (identical(source_kind, "datetime")) return(cast_canonical_dates(as.Date(column, tz = "UTC")))
        if (identical(source_kind, "clock_datetime")) return(cast_canonical_dates(clock::as_date(column)))
        return(cast_date_text(cast_text_source(column, source_kind, label)))
      }
      if (identical(dtype, "datetime")) {
        if (identical(source_kind, "clock_datetime")) return(column)
        if (identical(source_kind, "datetime")) {
          return(cast_canonical_datetimes(
            structure(as.double(column), class = c("POSIXct", "POSIXt"), tzone = "UTC")
          ))
        }
        if (identical(source_kind, "date")) {
          return(cast_canonical_datetimes(as.POSIXct(cast_canonical_dates(column), tz = "UTC")))
        }
        return(cast_datetime_text(cast_text_source(column, source_kind, label)))
      }
      abort("internal-error", "castColumn encountered an unknown target dtype")
    }

    cast_column_at <- function(value, position, old_name, dtype, input_format = NULL, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      position <- whole_number(position, "column position", column_count)
      if (position < 1L || position > column_count) {
        abort("stale-column", "the cast column position no longer matches the R dataframe")
      }
      position <- as.integer(position)
      old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
      source_column <- inspected$descriptor$schema[[position]]
      if (!identical(source_column$name, old_name)) {
        abort("stale-column", "the cast column name no longer matches the R dataframe")
      }
      if (is_private_column_name(old_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (
        !is.character(dtype) ||
          length(dtype) != 1L ||
          is.na(dtype) ||
          !dtype %in% c("string", "integer", "float", "boolean", "date", "datetime")
      ) {
        abort("invalid-view-query", "dtype must be one of: boolean, date, datetime, float, integer, string")
      }
      if (!is.null(input_format)) {
        if (!identical(dtype, "datetime") || !is.character(input_format) ||
            length(input_format) != 1L || is.na(input_format) ||
            !input_format %in% c("DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD")) {
          abort("invalid-view-query", "inputFormat requires Datetime and a supported fixed date layout")
        }
        if (!identical(source_column$semantics$kind, "character")) {
          abort("invalid-view-query", "castColumn inputFormat requires a character source column")
        }
      }
      source_key <- if (identical(inspected$flavor, "r.data.table")) {
        data.table::key(value) %||% character()
      } else {
        character()
      }
      retained_key <- source_key[seq_len(match(old_name, source_key, nomatch = length(source_key) + 1L) - 1L)]

      result <- structural_snapshot(value, inspected$flavor, library)
      converted <- cast_column_values(
        result[[position]],
        source_column$semantics,
        source_column$rawType,
        dtype,
        "castColumn",
        input_format
      )
      if (!identical(library, "base")) {
        result <- library_assign(result, position, list(converted), names(result), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = converted)
        if (!identical(data.table::key(result) %||% character(), retained_key)) {
          abort("internal-error", "castColumn changed a retained data.table key")
        }
      } else {
        result[[position]] <- converted
      }
      result
    }

    drop_columns_at <- function(value, positions, expected_names, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      if (
        !is.numeric(positions) ||
          anyNA(positions) ||
          any(!is.finite(positions)) ||
          any(positions != floor(positions)) ||
          length(positions) == 0L ||
          any(positions < 1L) ||
          any(positions > column_count) ||
          anyDuplicated(positions)
      ) {
        abort("stale-column", "the drop column positions no longer match the R dataframe")
      }
      positions <- as.integer(positions)
      if (!is.character(expected_names) || length(expected_names) != length(positions) || anyNA(expected_names)) {
        abort("stale-column", "the drop column names no longer match the R dataframe")
      }
      expected_names <- vapply(seq_along(expected_names), function(index) {
        bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
      }, character(1L), USE.NAMES = FALSE)
      if (!identical(names(value)[positions], expected_names)) {
        abort("stale-column", "the drop column names no longer match the R dataframe")
      }
      if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (length(positions) >= column_count) {
        abort("invalid-view-query", "dropColumns must leave at least one visible column")
      }

      keep_positions <- without_values(seq_len(column_count), positions)
      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        result <- library_columns(result, keep_positions, library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        result <- result[, keep_positions, with = FALSE]
      } else {
        for (position in sort(positions, decreasing = TRUE)) result[[position]] <- NULL
      }
      result
    }

    select_columns_at <- function(value, positions, expected_names, library = "base") {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      if (
        !is.numeric(positions) ||
          anyNA(positions) ||
          any(!is.finite(positions)) ||
          any(positions != floor(positions)) ||
          length(positions) == 0L ||
          any(positions < 1L) ||
          any(positions > column_count) ||
          anyDuplicated(positions)
      ) {
        abort("stale-column", "the selected column positions no longer match the R dataframe")
      }
      positions <- as.integer(positions)
      if (!is.character(expected_names) || length(expected_names) != length(positions) || anyNA(expected_names)) {
        abort("stale-column", "the selected column names no longer match the R dataframe")
      }
      expected_names <- vapply(seq_along(expected_names), function(index) {
        bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
      }, character(1L), USE.NAMES = FALSE)
      if (!identical(names(value)[positions], expected_names)) {
        abort("stale-column", "the selected column names no longer match the R dataframe")
      }
      if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }

      result <- structural_snapshot(value, inspected$flavor, library)
      if (!identical(library, "base")) {
        result <- library_columns(result, positions, library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        result <- result[, positions, with = FALSE]
      } else {
        result <- result[positions]
        names(result) <- expected_names
      }
      result
    }

    compare_unsigned_decimal <- function(left, right) {
      left <- sub("^0+(?=.)", "", left, perl = TRUE)
      right <- sub("^0+(?=.)", "", right, perl = TRUE)
      if (nchar(left, type = "bytes") != nchar(right, type = "bytes")) {
        return(sign(nchar(left, type = "bytes") - nchar(right, type = "bytes")))
      }
      if (identical(left, right)) return(0L)
      if (left < right) -1L else 1L
    }

    add_unsigned_decimal <- function(left, right) {
      left_digits <- rev(utf8ToInt(left) - utf8ToInt("0"))
      right_digits <- rev(utf8ToInt(right) - utf8ToInt("0"))
      width <- max(length(left_digits), length(right_digits))
      length(left_digits) <- width
      length(right_digits) <- width
      left_digits[is.na(left_digits)] <- 0L
      right_digits[is.na(right_digits)] <- 0L
      output <- integer(width + 1L)
      carry <- 0L
      for (index in seq_len(width)) {
        total <- left_digits[[index]] + right_digits[[index]] + carry
        output[[index]] <- total %% 10L
        carry <- total %/% 10L
      }
      output[[width + 1L]] <- carry
      while (length(output) > 1L && output[[length(output)]] == 0L) {
        output <- output[-length(output)]
      }
      intToUtf8(rev(output) + utf8ToInt("0"), multiple = FALSE)
    }

    subtract_unsigned_decimal <- function(left, right) {
      if (compare_unsigned_decimal(left, right) < 0L) {
        abort("internal-error", "unsigned decimal subtraction underflowed")
      }
      left_digits <- rev(utf8ToInt(left) - utf8ToInt("0"))
      right_digits <- rev(utf8ToInt(right) - utf8ToInt("0"))
      length(right_digits) <- length(left_digits)
      right_digits[is.na(right_digits)] <- 0L
      output <- integer(length(left_digits))
      borrow <- 0L
      for (index in seq_along(left_digits)) {
        digit <- left_digits[[index]] - right_digits[[index]] - borrow
        if (digit < 0L) {
          digit <- digit + 10L
          borrow <- 1L
        } else {
          borrow <- 0L
        }
        output[[index]] <- digit
      }
      if (borrow != 0L) abort("internal-error", "unsigned decimal subtraction underflowed")
      while (length(output) > 1L && output[[length(output)]] == 0L) {
        output <- output[-length(output)]
      }
      intToUtf8(rev(output) + utf8ToInt("0"), multiple = FALSE)
    }

    add_signed_decimal <- function(left, right) {
      split_sign <- function(value) {
        negative <- startsWith(value, "-")
        magnitude <- if (negative) substring(value, 2L) else value
        magnitude <- sub("^0+(?=.)", "", magnitude, perl = TRUE)
        list(negative = negative && !identical(magnitude, "0"), magnitude = magnitude)
      }
      left_parts <- split_sign(left)
      right_parts <- split_sign(right)
      if (identical(left_parts$negative, right_parts$negative)) {
        magnitude <- add_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
        return(if (left_parts$negative && !identical(magnitude, "0")) paste0("-", magnitude) else magnitude)
      }
      comparison <- compare_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
      if (comparison == 0L) return("0")
      if (comparison > 0L) {
        magnitude <- subtract_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
        negative <- left_parts$negative
      } else {
        magnitude <- subtract_unsigned_decimal(right_parts$magnitude, left_parts$magnitude)
        negative <- right_parts$negative
      }
      if (negative) paste0("-", magnitude) else magnitude
    }

    exact_integer_sum_text <- function(values, kind) {
      total <- "0"
      if (length(values) == 0L) return(total)
      if (identical(kind, "integer")) {
        # Each batch stays below 2^53, so its double sum is still an exact
        # integer. Only the small set of batch totals needs decimal folding.
        batch_size <- 1000000L
        starts <- seq.int(1L, length(values), by = batch_size)
        for (start in starts) {
          end <- min(length(values), start + batch_size - 1L)
          batch <- sum(as.double(values[start:end]))
          total <- add_signed_decimal(total, sprintf("%.0f", batch))
        }
        return(total)
      }
      namespace <- asNamespace("bit64")
      divide <- get("%/%.integer64", envir = namespace, inherits = FALSE)
      modulo <- get("%%.integer64", envir = namespace, inherits = FALSE)
      to_double <- get("as.double.integer64", envir = namespace, inherits = FALSE)
      subset <- get("[.integer64", envir = namespace, inherits = FALSE)
      limb_base <- get("as.integer64.character", envir = namespace, inherits = FALSE)("4294967296")
      # Native floor quotient/remainder preserve every bit. These batches keep
      # both limb totals below 2^48; scaling the high limb by 2^32 is exact.
      batch_size <- 65536L
      for (start in seq.int(1L, length(values), by = batch_size)) {
        end <- min(length(values), start + batch_size - 1L)
        batch <- subset(values, seq.int(start, end))
        high <- sum(to_double(divide(batch, limb_base)))
        low <- sum(to_double(modulo(batch, limb_base)))
        batch_total <- add_signed_decimal(sprintf("%.0f", high * 4294967296), sprintf("%.0f", low))
        total <- add_signed_decimal(total, batch_total)
      }
      total
    }

    fold_profile_exact_sum <- function(state) {
      if (state$exact_sum_pending == 0) return(invisible(NULL))
      if (state$kind == "integer" && !is.null(state$numeric_exact_mean)) {
        state$numeric_exact_mean <- exact_mean_accumulate(
          c(state$exact_sum_high * 134217728, state$exact_sum_low),
          state$numeric_exact_mean
        )
        state$numeric_exact_mean$count <- state$numeric_exact_mean$count + state$exact_sum_pending
      }
      pending <- add_signed_decimal(sprintf("%.0f", state$exact_sum_high * 134217728), sprintf("%.0f", state$exact_sum_low))
      state$exact_sum <- add_signed_decimal(state$exact_sum, pending)
      state$exact_sum_high <- 0
      state$exact_sum_low <- 0
      state$exact_sum_pending <- 0
      invisible(NULL)
    }

    signed_decimal_in_range <- function(value, minimum, maximum) {
      compare_integer_text(value, minimum) >= 0L && compare_integer_text(value, maximum) <= 0L
    }

    group_rows <- function(value, key_positions, key_semantics) {
      row_positions <- seq_len(nrow(value))
      if (length(row_positions) == 0L) return(list())
      for (key_index in rev(seq_along(key_positions))) {
        key_position <- key_positions[[key_index]]
        key_values <- value[[key_position]][row_positions]
        missing <- is.na(key_values)
        present_positions <- which(!missing)
        present_order <- order_present_values(
          key_values[present_positions],
          key_semantics[[key_index]],
          FALSE
        )
        row_positions <- c(row_positions[missing], row_positions[present_positions[present_order]])
      }

      same_group <- rep(TRUE, max(0L, length(row_positions) - 1L))
      if (length(row_positions) > 1L) {
        left_rows <- row_positions[-length(row_positions)]
        right_rows <- row_positions[-1L]
        for (key_position in key_positions) {
          left <- value[[key_position]][left_rows]
          right <- value[[key_position]][right_rows]
          left_missing <- is.na(left)
          right_missing <- is.na(right)
          equal <- (left_missing & right_missing) | (!left_missing & !right_missing & left == right)
          equal[is.na(equal)] <- FALSE
          same_group <- same_group & equal
        }
      }
      starts <- c(1L, which(!same_group) + 1L)
      ends <- c(starts[-1L] - 1L, length(row_positions))
      groups <- lapply(seq_along(starts), function(index) {
        sort(row_positions[starts[[index]]:ends[[index]]], method = "radix")
      })
      first_rows <- vapply(groups, `[[`, integer(1L), 1L, USE.NAMES = FALSE)
      groups[order(first_rows, method = "radix")]
    }

    safe_group_mean <- function(values, semantics) {
      if (identical(semantics$kind, "integer64")) {
        total <- exact_integer_sum_text(values, semantics$kind)
        return(suppressWarnings(as.double(total)) / length(values))
      }
      values <- suppressWarnings(as.double(values))
      positive_infinity <- any(is.infinite(values) & values > 0)
      negative_infinity <- any(is.infinite(values) & values < 0)
      if (positive_infinity && negative_infinity) return(NaN)
      if (positive_infinity) return(Inf)
      if (negative_infinity) return(-Inf)
      exact_binary64_mean(values)
    }

    safe_group_median <- function(values, semantics) {
      if (identical(semantics$kind, "integer64")) {
        ordered <- values[order_integer64(values, FALSE)]
        count <- length(ordered)
        lower <- suppressWarnings(as.double(ordered[[(count + 1L) %/% 2L]]))
        if (count %% 2L == 1L) return(lower)
        total <- exact_integer_sum_text(
          ordered[c((count + 1L) %/% 2L, (count + 2L) %/% 2L)],
          semantics$kind
        )
        return(suppressWarnings(as.double(total)) / 2)
      }
      ordered <- sort(as.double(values), method = "radix")
      count <- length(ordered)
      lower <- ordered[[(count + 1L) %/% 2L]]
      if (count %% 2L == 1L) return(lower)
      safe_float_midpoint(lower, ordered[[(count + 2L) %/% 2L]])
    }

    aggregate_group_column <- function(column, semantics, groups, operation, alias) {
      group_count <- length(groups)
      output <- if (operation %in% c("count", "nUnique")) {
        integer(group_count)
      } else if (operation %in% c("mean", "median")) {
        rep(NA_real_, group_count)
      } else if (operation %in% c("min", "max") && identical(semantics$kind, "factor") && !semantics$ordered) {
        rep(NA_character_, group_count)
      } else if (identical(operation, "sum") && identical(semantics$kind, "integer")) {
        integer(group_count)
      } else if (identical(operation, "sum") && identical(semantics$kind, "integer64")) {
        if (!requireNamespace("bit64", quietly = TRUE)) {
          abort("missing-package", "bit64 is required to sum an integer64 column")
        }
        rep(bit64::as.integer64(0L), group_count)
      } else if (identical(operation, "sum")) {
        numeric(group_count)
      } else {
        column[rep(NA_integer_, group_count)]
      }

      for (group_index in seq_along(groups)) {
        rows <- groups[[group_index]]
        present_rows <- rows[!is.na(column[rows])]
        if (identical(operation, "count")) {
          output[[group_index]] <- as.integer(length(present_rows))
          next
        }
        if (identical(operation, "nUnique")) {
          output[[group_index]] <- as.integer(length(unique(column[present_rows])))
          next
        }
        if (length(present_rows) == 0L) {
          if (identical(operation, "sum")) {
            if (identical(semantics$kind, "integer64")) {
              output[[group_index]] <- bit64::as.integer64(0L)
            } else if (identical(semantics$kind, "integer")) {
              output[[group_index]] <- 0L
            } else {
              output[[group_index]] <- 0
            }
          }
          next
        }
        present <- column[present_rows]
        if (identical(operation, "sum")) {
          if (identical(semantics$kind, "integer")) {
            total <- exact_integer_sum_text(present, semantics$kind)
            if (!signed_decimal_in_range(total, "-2147483647", "2147483647")) {
              abort(
                "operation-output-too-large",
                sprintf("Group By sum for %s is outside R's integer range", alias)
              )
            }
            output[[group_index]] <- as.integer(total)
          } else if (identical(semantics$kind, "integer64")) {
            total <- exact_integer_sum_text(present, semantics$kind)
            if (!signed_decimal_in_range(total, "-9223372036854775807", "9223372036854775807")) {
              abort(
                "operation-output-too-large",
                sprintf("Group By sum for %s is outside the integer64 range", alias)
              )
            }
            output[[group_index]] <- bit64::as.integer64(total)
          } else {
            output[[group_index]] <- sum(present)
          }
        } else if (identical(operation, "mean")) {
          output[[group_index]] <- safe_group_mean(present, semantics)
        } else if (identical(operation, "median")) {
          output[[group_index]] <- safe_group_median(present, semantics)
        } else if (operation %in% c("min", "max")) {
          if (identical(semantics$kind, "factor") && !semantics$ordered) {
            reducer <- if (identical(operation, "min")) base::min else base::max
            output[[group_index]] <- reducer(as.character(present))
          } else if (identical(semantics$kind, "logical")) {
            reducer <- if (identical(operation, "min")) base::min else base::max
            output[[group_index]] <- as.logical(reducer(present))
          } else if (identical(semantics$kind, "integer64")) {
            ordered <- present[order_integer64(present, identical(operation, "max"))]
            output[[group_index]] <- ordered[[1L]]
          } else {
            reducer <- if (identical(operation, "min")) base::min else base::max
            output[[group_index]] <- reducer(present)
          }
        } else if (identical(operation, "first")) {
          output[[group_index]] <- present[[1L]]
        } else if (identical(operation, "last")) {
          output[[group_index]] <- present[[length(present)]]
        } else {
          abort("internal-error", "unknown R Group By aggregation")
        }
      }
      output
    }

    group_by_at <- function(
      value,
      key_positions,
      key_names,
      aggregation_positions,
      aggregation_names,
      operations,
      aliases,
      library = "base"
    ) {
      inspected <- inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = new_capture_metrics()
      )
      column_count <- inspected$descriptor$shape$columns
      valid_positions <- function(positions, allow_duplicates) {
        is.numeric(positions) &&
          !anyNA(positions) &&
          all(is.finite(positions)) &&
          all(positions == floor(positions)) &&
          length(positions) > 0L &&
          all(positions >= 1L) &&
          all(positions <= column_count) &&
          (allow_duplicates || !anyDuplicated(positions))
      }
      if (!valid_positions(key_positions, FALSE)) {
        abort("stale-column", "the Group By key positions no longer match the R dataframe")
      }
      if (!valid_positions(aggregation_positions, TRUE)) {
        abort("stale-column", "the Group By aggregation positions no longer match the R dataframe")
      }
      key_positions <- as.integer(key_positions)
      aggregation_positions <- as.integer(aggregation_positions)
      validate_names <- function(values, positions, label) {
        if (!is.character(values) || anyNA(values) || length(values) != length(positions)) {
          abort("stale-column", sprintf("the Group By %s names no longer match the R dataframe", label))
        }
        values <- vapply(seq_along(values), function(index) {
          bounded_utf8(values[[index]], sprintf("%s_names[[%d]]", label, index), maximum_name_bytes)
        }, character(1L), USE.NAMES = FALSE)
        if (!identical(names(value)[positions], values)) {
          abort("stale-column", sprintf("the Group By %s names no longer match the R dataframe", label))
        }
        if (any(vapply(values, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        values
      }
      key_names <- validate_names(key_names, key_positions, "key")
      aggregation_names <- validate_names(aggregation_names, aggregation_positions, "aggregation")
      allowed_operations <- c("sum", "mean", "median", "min", "max", "count", "nUnique", "first", "last")
      if (
        !is.character(operations) ||
          anyNA(operations) ||
          length(operations) != length(aggregation_positions) ||
          any(!operations %in% allowed_operations)
      ) {
        abort("invalid-view-query", "the Group By aggregation operations are invalid")
      }
      if (!is.character(aliases) || anyNA(aliases) || length(aliases) != length(aggregation_positions)) {
        abort("invalid-view-query", "the Group By aliases are invalid")
      }
      aliases <- vapply(seq_along(aliases), function(index) {
        alias <- bounded_utf8(aliases[[index]], sprintf("aliases[[%d]]", index), maximum_name_bytes)
        if (identical(alias, "")) abort("invalid-column-name", "Group By aliases must not be empty")
        if (is_private_column_name(alias)) {
          abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
        }
        alias
      }, character(1L), USE.NAMES = FALSE)
      if (anyDuplicated(aliases) || any(aliases %in% key_names)) {
        abort("column-name-collision", "Group By aliases must be unique and must not collide with key columns")
      }
      if (length(key_positions) + length(aggregation_positions) > maximum_columns) {
        abort("operation-output-too-large", sprintf("Group By may produce at most %d columns", maximum_columns))
      }

      supported_kinds <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
      key_semantics <- lapply(key_positions, function(position) inspected$descriptor$schema[[position]]$semantics)
      if (any(!vapply(key_semantics, function(semantics) semantics$kind %in% supported_kinds, logical(1L)))) {
        abort("invalid-view-query", "an R Group By key uses an unsupported type")
      }
      aggregation_semantics <- lapply(
        aggregation_positions,
        function(position) inspected$descriptor$schema[[position]]$semantics
      )
      for (index in seq_along(aggregation_semantics)) {
        kind <- aggregation_semantics[[index]]$kind
        operation <- operations[[index]]
        compatible <- kind %in% supported_kinds && (
          operation %in% c("count", "nUnique", "first", "last", "min", "max") ||
            (operation %in% c("sum", "mean", "median") && kind %in% c("integer", "integer64", "double"))
        )
        if (!compatible) {
          abort(
            "invalid-view-query",
            sprintf("R %s columns do not support the %s Group By aggregation", if (identical(kind, "clock_datetime")) "datetime" else kind, operation)
          )
        }
      }

      if (!identical(library, "base")) {
        grouped <- library_group_apply(lapply(key_positions, function(index) value[[index]]), library, function(rows) {
          list(first = rows[[1L]], columns = lapply(seq_along(aggregation_positions), function(index) {
            aggregate_group_column(value[[aggregation_positions[[index]]]], aggregation_semantics[[index]],
              list(rows), operations[[index]], aliases[[index]])
          }))
        }, integer64_as_character)
        first_rows <- vapply(grouped, `[[`, integer(1L), "first")
        aggregation_columns <- lapply(seq_along(aggregation_positions), function(index) {
          prototype <- aggregate_group_column(value[[aggregation_positions[[index]]]], aggregation_semantics[[index]],
            list(), operations[[index]], aliases[[index]])
          column <- prototype[rep(NA_integer_, length(grouped))]
          for (group_index in seq_along(grouped)) column[group_index] <- grouped[[group_index]]$columns[[index]]
          column
        })
      } else {
        groups <- group_rows(value, key_positions, key_semantics)
        first_rows <- if (length(groups) == 0L) integer() else {
          vapply(groups, `[[`, integer(1L), 1L, USE.NAMES = FALSE)
        }
        aggregation_columns <- lapply(seq_along(aggregation_positions), function(index) {
          aggregate_group_column(
            value[[aggregation_positions[[index]]]],
            aggregation_semantics[[index]],
            groups,
            operations[[index]],
            aliases[[index]]
          )
        })
      }
      key_columns <- lapply(key_positions, function(position) {
        column <- value[[position]][first_rows]
        if (is.double(column) && !is.object(column)) column[is.na(column)] <- NA_real_
        column
      })
      result_columns <- c(key_columns, aggregation_columns)
      result_names <- c(key_names, aliases)
      names(result_columns) <- result_names
      result <- as.data.frame(result_columns, optional = TRUE, stringsAsFactors = FALSE)
      names(result) <- result_names
      row.names(result) <- NULL
      if (identical(inspected$flavor, "r.tibble")) {
        if (!requireNamespace("tibble", quietly = TRUE)) {
          abort("missing-package", "tibble is required to preserve an R tibble")
        }
        result <- tibble::as_tibble(result, .name_repair = "minimal")
      } else if (identical(inspected$flavor, "r.data.table")) {
        if (!requireNamespace("data.table", quietly = TRUE)) {
          abort("missing-package", "data.table is required to preserve an R data.table")
        }
        result <- data.table::as.data.table(result)
        data.table::setkeyv(result, NULL)
      }
      result
    }

    capture_group_result <- function(
      value,
      source_capture,
      key_positions,
      aggregation_positions,
      aggregation_operations,
      output_ids
    ) {
      validate_capture(source_capture)
      source_schema <- source_capture$descriptor$schema
      source_column_count <- length(source_schema)
      validate_positions <- function(positions, allow_duplicates, label) {
        if (
          !is.numeric(positions) ||
            anyNA(positions) ||
            any(!is.finite(positions)) ||
            any(positions != floor(positions)) ||
            length(positions) == 0L ||
            any(positions < 1L) ||
            any(positions > source_column_count) ||
            (!allow_duplicates && anyDuplicated(positions))
        ) {
          abort("internal-error", sprintf("a grouped R frame has invalid %s positions", label))
        }
        as.integer(positions)
      }
      key_positions <- validate_positions(key_positions, FALSE, "key")
      aggregation_positions <- validate_positions(aggregation_positions, TRUE, "aggregation")
      if (
        !is.character(aggregation_operations) ||
          anyNA(aggregation_operations) ||
          length(aggregation_operations) != length(aggregation_positions) ||
          any(!aggregation_operations %in% c("sum", "mean", "median", "min", "max", "count", "nUnique", "first", "last"))
      ) {
        abort("internal-error", "a grouped R frame has invalid aggregation operations")
      }
      expected_columns <- length(key_positions) + length(aggregation_positions)
      if (!is.character(output_ids) || anyNA(output_ids) || length(output_ids) != expected_columns) {
        abort("internal-error", "a grouped R frame has invalid output identities")
      }
      output_ids <- vapply(seq_along(output_ids), function(index) {
        bounded_utf8(output_ids[[index]], sprintf("output_ids[[%d]]", index), maximum_column_id_bytes)
      }, character(1L), USE.NAMES = FALSE)
      if (
        any(output_ids == "") ||
          anyDuplicated(output_ids) ||
          !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
      ) {
        abort("internal-error", "a grouped R frame has invalid output identities")
      }
      expected_key_ids <- vapply(key_positions, function(position) source_schema[[position]]$id, character(1L))
      if (!identical(output_ids[seq_along(key_positions)], expected_key_ids)) {
        abort("internal-error", "a grouped R frame changed a key column identity")
      }
      source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      aggregation_ids <- output_ids[length(key_positions) + seq_along(aggregation_positions)]
      if (any(aggregation_ids %in% source_ids)) {
        abort("internal-error", "a grouped R frame reused a source identity for an aggregation")
      }

      captured <- capture_frame(value, owned = TRUE)
      if (
        !identical(captured$descriptor$dataframeFlavor, source_capture$descriptor$dataframeFlavor) ||
          captured$descriptor$shape$columns != expected_columns
      ) {
        abort("internal-error", "a grouped R frame changed dataframe family or width")
      }
      output_schema <- captured$descriptor$schema
      expected_key_names <- vapply(key_positions, function(position) source_schema[[position]]$name, character(1L))
      if (!identical(vapply(output_schema[seq_along(key_positions)], `[[`, character(1L), "name"), expected_key_names)) {
        abort("internal-error", "a grouped R frame changed a key column name")
      }
      for (index in seq_along(key_positions)) {
        source_column <- source_schema[[key_positions[[index]]]]
        output_column <- output_schema[[index]]
        if (
          !identical(output_column$rawType, source_column$rawType) ||
            !identical(output_column$type, source_column$type) ||
            !identical(output_column$semantics, source_column$semantics)
        ) {
          abort("internal-error", "a grouped R frame changed key column type metadata")
        }
        output_schema[[index]]$nullable <- source_column$nullable
      }
      for (aggregation_index in seq_along(aggregation_positions)) {
        output_index <- length(key_positions) + aggregation_index
        source_column <- source_schema[[aggregation_positions[[aggregation_index]]]]
        output_column <- output_schema[[output_index]]
        operation <- aggregation_operations[[aggregation_index]]
        expected_kind <- if (operation %in% c("count", "nUnique")) {
          "integer"
        } else if (operation %in% c("mean", "median")) {
          "double"
        } else if (
          operation %in% c("min", "max") &&
            identical(source_column$semantics$kind, "factor") &&
            !source_column$semantics$ordered
        ) {
          "character"
        } else {
          source_column$semantics$kind
        }
        if (!identical(output_column$semantics$kind, expected_kind)) {
          abort("internal-error", "a grouped R frame produced an invalid aggregation type")
        }
        if (
          expected_kind == source_column$semantics$kind &&
            !identical(output_column$semantics, source_column$semantics)
        ) {
          abort("internal-error", "a grouped R frame changed aggregation type metadata")
        }
        output_schema[[output_index]]$nullable <- if (operation %in% c("sum", "count", "nUnique")) {
          FALSE
        } else {
          source_column$nullable
        }
      }
      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      for (index in seq_along(output_schema)) {
        output_schema[[index]]$id <- output_ids[[index]]
        output_schema[[index]]$position <- index - 1L
      }
      descriptor <- captured$descriptor
      descriptor$schema <- json_array(output_schema)
      descriptor$frameSemantics$keyColumnIds <- json_array(character())
      old_id_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      new_id_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      metadata_bytes <- captured$metadataBytes
      if (new_id_bytes > old_id_bytes) {
        budget <- new_payload_budget(metadata_bytes)
        spend_payload_budget(budget, new_id_bytes - old_id_bytes, "grouped R column identities")
        metadata_bytes <- budget$used
      }

      group_count <- as.double(descriptor$shape$rows)
      source_identity_domain <- as.double(source_capture$rowIdentityDomain)
      row_identity_domain <- source_identity_domain + group_count
      if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
        abort(
          "operation-output-too-large",
          sprintf("Group By cannot expand the R row-identity domain beyond %s rows", format(maximum_rows))
        )
      }
      result <- new.env(parent = emptyenv())
      result$mode <- "isolated"
      result$snapshot <- captured$snapshot
      result$sourceReader <- NULL
      result$descriptor <- descriptor
      set_sequential_row_origins(result, group_count, row_identity_domain, source_identity_domain)
      result$metadataBytes <- metadata_bytes
      result$metrics <- captured$metrics
      result$sortCache <- new_sort_cache()
      finish_capture(result)
    }

  }, envir = envir)
  invisible(NULL)
}
