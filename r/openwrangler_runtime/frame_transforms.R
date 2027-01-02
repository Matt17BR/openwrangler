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
        cloned_column <- .subset2(result, position)
        if (!is.null(cloned_element_names)) cloned_column <- copy_frame_column(cloned_column)
        data.table::set(result, j = new_name, value = cloned_column)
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
      require_pkg <- function(pkg, message) {
        if (!requireNamespace(pkg, quietly = TRUE)) stop(message, call. = FALSE)
      }
      if (n == 0L) {
        if (ranking) return(integer())
        if (!numeric_function) {
          if (inherits(value, "integer64")) require_pkg("bit64", "bit64 is required for window integer64 columns")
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
          require_pkg("vctrs", "vctrs is required for window clock timestamps")
          return(vctrs::vec_detect_missing(column))
        }
        if (inherits(column, "integer64")) {
          require_pkg("bit64", "bit64 is required for window integer64 columns")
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
          ranks[present] <- as.integer(vctrs::vec_match(subset_values, vctrs::vec_unique(ordered_values)))
          return(ranks)
        }
        if (inherits(column, "integer64")) {
          require_pkg("bit64", "bit64 is required for window integer64 columns")
          present_text <- bit64::as.character.integer64(column)[present]
          negative <- startsWith(present_text, "-")
          digits <- ifelse(negative, substring(present_text, 2L), present_text)
          order_group <- function(positions, decreasing) {
            if (length(positions) == 0L) return(integer())
            positions[order(nchar(digits[positions], type = "bytes"), digits[positions], decreasing = decreasing, method = "radix")]
          }
          ord <- c(order_group(which(negative), TRUE), order_group(which(!negative), FALSE))
          ranks[present] <- match(present_text, unique(present_text[ord]))
          return(ranks)
        }
        values <- if (is.factor(column) || is.logical(column)) {
          unname(as.integer(column)[present])
        } else if (inherits(column, "Date") || inherits(column, "POSIXct") || inherits(column, "difftime")) {
          unname(as.double(unclass(column)[present]))
        } else {
          unname(column[present])
        }
        ranks[present] <- match(values, unique(values[order(values, method = "radix")]))
        ranks
      }
      partition_code <- function(column) {
        ranks <- ascending_ranks(column)
        ranks[column_missing(column)] <- 0L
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
      groups <- if (length(partition_columns) == 0L) {
        list(seq_len(n))
      } else {
        codes <- lapply(partition_columns, partition_code)
        keys <- do.call(paste, c(codes, sep = "\r"))
        unname(split(seq_len(n), match(keys, unique(keys))))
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
              result[ordered] <- seq_len(count)[changed][cumsum(changed)]
            } else {
              result[ordered] <- cumsum(changed)
            }
          }
        }
        return(result)
      }
      if (!numeric_function) {
        if (is.null(value)) stop("Window lag and lead require a value column", call. = FALSE)
        if (inherits(value, "integer64")) require_pkg("bit64", "bit64 is required for window integer64 columns")
        if (inherits(value, "clock_time_point")) require_pkg("vctrs", "vctrs is required for window clock timestamps")
        result <- value[rep.int(NA_integer_, n)]
        step_offset <- as.integer(offset)
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          positions <- seq_along(ordered)
          source_positions <- if (identical(function_name, "lag")) positions - step_offset else positions + step_offset
          keep <- source_positions >= 1L & source_positions <= length(ordered)
          if (any(keep)) result[ordered[keep]] <- value[ordered[source_positions[keep]]]
        }
        if (!inherits(result, "clock_time_point") && !is.null(attr(result, "names", exact = TRUE))) {
          attr(result, "names") <- NULL
        }
        return(result)
      }
      if (is.null(value)) stop("Window calculation requires a value column", call. = FALSE)
      if (inherits(value, "integer64")) require_pkg("bit64", "bit64 is required for window integer64 columns")
      values <- if (inherits(value, "integer64")) suppressWarnings(as.double(value)) else as.double(value)
      values[is.nan(values)] <- NA_real_
      result <- rep.int(NA_real_, n)
      for_each_group <- function(fn) {
        for (rows in groups) {
          ordered <- order_group_rows(rows)
          fn(values[ordered], ordered)
        }
      }
      if (identical(function_name, "cumsum") || identical(function_name, "cummean")) {
        is_mean <- identical(function_name, "cummean")
        for_each_group(function(chunk, ordered) {
          present <- !is.na(chunk)
          if (!any(present)) return(invisible(NULL))
          totals <- cumsum(ifelse(present, chunk, 0))
          result[ordered[present]] <<- if (is_mean) totals[present] / cumsum(present)[present] else totals[present]
        })
      } else if (function_name %in% c("cummin", "cummax")) {
        is_min <- identical(function_name, "cummin")
        for_each_group(function(chunk, ordered) {
          present <- !is.na(chunk)
          if (!any(present)) return(invisible(NULL))
          fill <- if (is_min) Inf else -Inf
          running <- if (is_min) cummin(ifelse(present, chunk, fill)) else cummax(ifelse(present, chunk, fill))
          result[ordered[present]] <<- running[present]
        })
      } else if (function_name %in% c("rolling_mean", "rolling_sum")) {
        step_window <- if (is.null(window)) 1L else as.integer(window)
        is_sum <- identical(function_name, "rolling_sum")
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
            if (count > 0L) result[ordered[[position]]] <- if (is_sum) running else running / count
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
        for_each_group(function(chunk, ordered) {
          present <- !is.na(chunk)
          if (!any(present)) return(invisible(NULL))
          total <- sum(chunk[present])
          if (!is.na(total) && total != 0) result[ordered[present]] <<- chunk[present] * 100 / total
        })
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
      result <- structural_snapshot(value, inspected$flavor, library)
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
        result <- structural_snapshot(value, inspected$flavor, library)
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

    vectorized_distinct_text <- function(values, operation, operation_name, vectorized_fn, scalar_fn, allow_na_output = FALSE) {
      # Each distinct value is evaluated once in C/vectorized R; only errors fall back to row-order scalar checks.
      first_rows <- which(!duplicated.default(values))
      distinct <- values[first_rows]
      transformed <- rep(NA_character_, length(distinct))
      present <- which(!is.na(distinct))
      if (length(present) > 0L) {
        converted <- tryCatch({
          normalized <- profile_text_values(distinct[present], first_rows[present], paste0(operation, " value"))
          output <- vectorized_fn(normalized)
          if (!allow_na_output && anyNA(output)) {
            NULL
          } else if (allow_na_output) {
            keep <- which(!is.na(output))
            if (length(keep) > 0L) {
              output[keep] <- profile_text_values(output[keep], first_rows[present[keep]])
            }
            output
          } else {
            profile_text_values(output, first_rows[present])
          }
        }, openwrangler_r_frame_error = function(error) {
          if (error$code %in% c("invalid-text", "text-too-large")) NULL else stop(error)
        })
        if (is.null(converted)) {
          converted <- vapply(present, function(index) {
            text <- bounded_utf8(distinct[[index]], sprintf("%s value %d", operation, first_rows[[index]]))
            out <- scalar_fn(text)
            if (allow_na_output && is.character(out) && length(out) == 1L && is.na(out)) return(NA_character_)
            bounded_operation_output(out, operation_name)
          }, character(1L), USE.NAMES = FALSE)
        }
        transformed[present] <- converted
      }
      transformed[match(values, distinct)]
    }

    case_text_values <- function(values, operation) {
      transform <- switch(
        operation,
        lowerText = base::tolower,
        upperText = base::toupper,
        abort("internal-error", "the R case transform is unsupported")
      )
      operation_name <- if (identical(operation, "lowerText")) "Lowercase" else "Uppercase"
      vectorized_distinct_text(values, operation, operation_name, transform, transform)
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

    transform_text_column_at <- function(
      value,
      position,
      old_name,
      new_name,
      operation,
      transform,
      library = "base",
      vectorized_transform = NULL
    ) {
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
      } else if (!is.null(vectorized_transform)) {
        vectorized_distinct_text(
          source_values,
          operation,
          operation_name,
          vectorized_transform,
          transform,
          allow_na_output = identical(operation, "splitText")
        )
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

    capitalize_text_vectorized <- function(values) {
      output <- values
      non_empty <- nzchar(values)
      if (any(non_empty)) {
        present <- values[non_empty]
        output[non_empty] <- paste0(
          toupper(substr(present, 1L, 1L)),
          tolower(substr(present, 2L, nchar(present, type = "chars")))
        )
      }
      output
    }

    capitalize_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
      transform_text_column_at(
        value,
        position,
        old_name,
        new_name,
        "capitalizeText",
        capitalize_text_value,
        library,
        vectorized_transform = capitalize_text_vectorized
      )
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
      escaped_class <- paste0(
        vapply(
          strip_characters,
          function(ch) if (ch %in% c("\\", "]", "[", "^", "-")) paste0("\\", ch) else ch,
          character(1L),
          USE.NAMES = FALSE
        ),
        collapse = ""
      )
      strip_pattern <- paste0("^[", escaped_class, "]+|[", escaped_class, "]+$")
      transform_text_column_at(
        value,
        position,
        old_name,
        new_name,
        "stripText",
        strip_value,
        library,
        vectorized_transform = function(values) gsub(strip_pattern, "", values, perl = TRUE)
      )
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

    pick_split_sentinel <- function(delimiter) {
      candidates <- c("\001", "\002", "\003", "\004", "\005", "\006", "\007", "\016", "\017")
      for (candidate in candidates) {
        if (!grepl(candidate, delimiter, fixed = TRUE)) return(candidate)
      }
      NULL
    }

    split_text_parts_vectorized <- function(values, delimiter) {
      sentinel <- pick_split_sentinel(delimiter)
      if (is.null(sentinel)) return(NULL)
      parts_list <- strsplit(paste0(values, sentinel), delimiter, fixed = TRUE)
      lapply(parts_list, function(parts) {
        last_idx <- length(parts)
        last <- parts[[last_idx]]
        parts[[last_idx]] <- substr(last, 1L, nchar(last, type = "chars") - 1L)
        parts
      })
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
      part <- as.integer(index) + 1L
      sentinel <- pick_split_sentinel(delimiter)
      vectorized_split <- if (is.null(sentinel)) {
        NULL
      } else {
        function(values) {
          parts_list <- split_text_parts_vectorized(values, delimiter)
          vapply(
            parts_list,
            function(parts) if (part <= length(parts)) parts[[part]] else NA_character_,
            character(1L),
            USE.NAMES = FALSE
          )
        }
      }
      transform_text_column_at(
        value,
        position,
        old_name,
        new_name,
        "splitText",
        function(source) split_text_value(source, delimiter, index),
        library,
        vectorized_transform = vectorized_split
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
      first_rows <- which(!duplicated.default(source_values))
      distinct <- source_values[first_rows]
      keys <- match(source_values, distinct)
      present <- which(!is.na(distinct))
      parts_list <- NULL
      if (length(present) > 0L && !is.null(pick_split_sentinel(delimiter))) {
        parts_list <- tryCatch({
          normalized <- profile_text_values(distinct[present], first_rows[present], "Split text value")
          split_text_parts_vectorized(normalized, delimiter)
        }, openwrangler_r_frame_error = function(error) {
          if (error$code %in% c("invalid-text", "text-too-large")) NULL else stop(error)
        })
      }
      for (output_index in seq_along(new_names)) {
        distinct_out <- rep(NA_character_, length(distinct))
        if (length(present) > 0L) {
          if (!is.null(parts_list)) {
            extracted <- vapply(
              parts_list,
              function(parts) if (output_index <= length(parts)) parts[[output_index]] else NA_character_,
              character(1L),
              USE.NAMES = FALSE
            )
            validated <- tryCatch({
              keep <- which(!is.na(extracted))
              if (length(keep) > 0L) {
                extracted[keep] <- profile_text_values(extracted[keep], first_rows[present[keep]])
              }
              extracted
            }, openwrangler_r_frame_error = function(error) {
              if (error$code %in% c("invalid-text", "text-too-large")) NULL else stop(error)
            })
            if (!is.null(validated)) {
              distinct_out[present] <- validated
            } else {
              distinct_out[present] <- vapply(present, function(index) {
                source <- bounded_utf8(distinct[[index]], sprintf("Split text value %d", first_rows[[index]]))
                output <- split_text_value(source, delimiter, output_index - 1L)
                if (is.na(output)) return(NA_character_)
                bounded_operation_output(output, "Split text into columns")
              }, character(1L), USE.NAMES = FALSE)
            }
          } else {
            distinct_out[present] <- vapply(present, function(index) {
              source <- bounded_utf8(distinct[[index]], sprintf("Split text value %d", first_rows[[index]]))
              output <- split_text_value(source, delimiter, output_index - 1L)
              if (is.na(output)) return(NA_character_)
              bounded_operation_output(output, "Split text into columns")
            }, character(1L), USE.NAMES = FALSE)
          }
        }
        transformed <- distinct_out[keys]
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
  }, envir = envir)
}
