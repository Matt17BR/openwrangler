# Transform step execution and plan replay attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_apply_attach <- function(envir) {
  evalq({
  evaluate_custom_code <- function(
    frame_contract,
    capture,
    step,
    source_environment,
    variable_name
  ) {
    input <- frame_contract$isolate_custom_code_input(capture)
    shield_environment <- new.env(parent = source_environment)
    assign(variable_name, input, envir = shield_environment, inherits = FALSE)
    lockBinding(variable_name, shield_environment)
    if (!identical(variable_name, "result")) {
      assign("result", NULL, envir = shield_environment, inherits = FALSE)
      lockBinding("result", shield_environment)
    }
    evaluation_environment <- new.env(parent = shield_environment)
    assign(
      "df",
      input,
      envir = evaluation_environment,
      inherits = FALSE
    )

    discard <- file(nullfile(), open = "wt")
    output_depth <- sink.number(type = "output")
    message_depth <- sink.number(type = "message")
    on.exit({
      while (sink.number(type = "message") > message_depth) sink(type = "message")
      while (sink.number(type = "output") > output_depth) sink(type = "output")
      close(discard)
    }, add = TRUE)
    sink(discard, type = "output")
    sink(discard, type = "message")
    caller_jit <- jit_state$caller
    if (!is.null(caller_jit)) {
      compiler::enableJIT(caller_jit)
      on.exit(compiler::enableJIT(0L), add = TRUE)
    }
    tryCatch(
      withCallingHandlers(
        eval(step$parsed, envir = evaluation_environment),
        warning = function(condition) invokeRestart("muffleWarning"),
        message = function(condition) invokeRestart("muffleMessage")
      ),
      error = function(error) {
        abort(
          "invalid_request",
          paste0(
            "Native R Custom Code failed: ",
            diagnostic_message(error, "the R expression could not be evaluated")
          ),
          TRUE
        )
      }
    )
    if (!is.null(caller_jit)) compiler::enableJIT(0L)
    if (!exists("result", envir = evaluation_environment, inherits = FALSE) ||
      bindingIsActive("result", evaluation_environment)) {
      abort(
        "invalid_request",
        "Native R Custom Code must assign a non-active local result binding",
        TRUE
      )
    }
    value <- get("result", envir = evaluation_environment, inherits = FALSE)
    result <- tryCatch(
      frame_contract$capture_custom_code_result(value, capture, step$id),
      openwrangler_r_frame_error = function(error) {
        if (identical(error$code, "internal-error") || identical(error$code, "missing-package")) {
          stop(error)
        }
        abort(
          "invalid_request",
          paste0("Native R Custom Code returned invalid output: ", conditionMessage(error)),
          TRUE
        )
      }
    )
    list(
      capture = result,
      bound = list(id = step$id, kind = step$kind, params = list(code = step$params$code))
    )
  }

  apply_step <- function(frame_contract, capture, step, source_environment, variable_name, library, file_source = NULL) {
    capture_result <- function(...) frame_contract$capture_frame(..., owned = TRUE)
    source <- get("snapshot", envir = capture, inherits = FALSE)
    if (identical(step$kind, "appendFile")) {
      bound <- bind_append_file_step(capture, step, file_source)
      if ("file" %in% names(bound)) {
        right <- read_lookup_file(bound$file, frame_contract)
        if (bound$file$format %in% c("csv", "tsv") && nrow(right) == 0L) {
          for (index in seq_along(right)) if (is.logical(right[[index]])) right[[index]] <- character(0)
        }
      } else {
        name <- bound$variable
        if (!exists(name, envir = source_environment, inherits = FALSE) || bindingIsActive(name, source_environment)) {
          abort(
            "invalid_request",
            sprintf(
              "Live dataframe '%s' is not available in the selected R kernel. Run the cell that defines it, then try again.",
              name
            ),
            TRUE
          )
        }
        right <- get(name, envir = source_environment, inherits = FALSE)
        if (!is.data.frame(right)) {
          abort("invalid_request", sprintf("Appending another live dataframe requires '%s' to be a dataframe.", name), TRUE)
        }
      }
      result <- frame_contract$append_rows_at(source, right, library = library)
      schema <- unclass(capture$descriptor$schema)
      attributes(schema) <- NULL
      left_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
      left_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      output_names <- names(result)
      source_positions <- integer(length(output_names))
      output_ids <- character(length(output_names))
      new_names <- character()
      created <- 0L
      for (index in seq_along(output_names)) {
        matched <- match(output_names[[index]], left_names)
        if (!is.na(matched)) {
          source_positions[[index]] <- as.integer(matched)
          output_ids[[index]] <- left_ids[[matched]]
        } else {
          source_positions[[index]] <- 0L
          output_ids[[index]] <- paste0("c:step:", step$id, ":", created)
          created <- created + 1L
          new_names <- c(new_names, output_names[[index]])
        }
      }
      bound$newNames <- new_names
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          append_positions = seq_along(output_names),
          append_row_count = as.double(nrow(right))
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "joinTables")) {
      bound <- bind_join_tables_step(frame_contract, capture, step, file_source)
      if ("file" %in% names(bound)) {
        right <- read_lookup_file(bound$file, frame_contract)
        if (bound$file$format %in% c("csv", "tsv") && nrow(right) == 0L) {
          for (index in seq_along(right)) if (is.logical(right[[index]])) right[[index]] <- character(0)
        }
      } else {
        name <- bound$variable
        if (!exists(name, envir = source_environment, inherits = FALSE) || bindingIsActive(name, source_environment)) {
          abort(
            "invalid_request",
            sprintf(
              "Live dataframe '%s' is not available in the selected R kernel. Run the cell that defines it, then try again.",
              name
            ),
            TRUE
          )
        }
        right <- get(name, envir = source_environment, inherits = FALSE)
        if (!is.data.frame(right)) {
          abort("invalid_request", sprintf("Joining another live dataframe requires '%s' to be a dataframe.", name), TRUE)
        }
      }
      key_pairs <- lapply(bound$keys, function(key) c(key$name, key$rightColumn))
      output_pairs <- lapply(bound$outputs, function(output) c(output$rightColumn, output$newName))
      summary <- new.env(parent = emptyenv())
      result <- frame_contract$join_rows_at(
        source, right, bound$joinType, key_pairs, output_pairs,
        library = library, summary = summary
      )
      schema <- unclass(capture$descriptor$schema)
      attributes(schema) <- NULL
      all_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
      all_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      folded <- vapply(all_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
      left_positions <- which(!startsWith(folded, "__open_wrangler_internal_row_id_"))
      visible_left_names <- all_names[left_positions]
      output_ids <- c(all_ids[left_positions], bound$outputIds)
      coalesced_positions <- if (bound$joinType %in% c("right", "full")) {
        key_left_names <- vapply(bound$keys, `[[`, character(1L), "name", USE.NAMES = FALSE)
        which(visible_left_names %in% key_left_names)
      } else {
        integer()
      }
      joined <- frame_contract$capture_join_result(
        result,
        capture,
        left_positions,
        output_ids,
        bound$newNames,
        coalesced_positions
      )
      return(list(
        capture = joined,
        bound = bound,
        warnings = if (summary$left_rows >= 0) format_join_preview_warning(bound$joinType, summary) else character()
      ))
    }
    if (identical(step$kind, "customCode")) {
      return(evaluate_custom_code(frame_contract, capture, step, source_environment, variable_name))
    }
    if (step$kind %in% c("sortRows", "filterRows")) {
      view <- if (identical(step$kind, "sortRows")) {
        list(filters = list(), sorts = step$params$rules)
      } else {
        model <- step$params$filterModel
        list(logic = model$logic, filters = model$filters, sorts = model$sort)
      }
      transformed <- frame_contract$transform_rows(capture, view, library = library)
      bound <- bind_row_step(capture, step, transformed$resolved)
      return(list(
        capture = capture_result(
          transformed$frame,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          source_row_positions = transformed$sourcePositions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "expression")) {
      bound <- bind_expression_step(frame_contract, capture, step)
      transformed <- frame_contract$expression_column_at(
        capture,
        step$params$expression,
        bound$newName,
        bound$resultType,
        bound$firstPosition,
        bound$firstColumnName,
        library = library
      )
      source_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      output_ids <- c(source_ids, bound$outputId)
      return(list(
        capture = capture_result(
          transformed$frame,
          nullability_source = capture,
          source_positions = c(seq_along(source_ids), bound$firstPosition),
          output_ids = output_ids,
          expression_output = list(
            position = length(output_ids),
            kind = bound$resultKind,
            nullable = isTRUE(transformed$nullable)
          ),
          preserve_data_table_element_names = TRUE
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "conditionalColumn")) {
      arms <- step$params[c("trueValue", "falseValue", "missingValue")]
      transformed <- frame_contract$conditional_column(capture,
        list(column = step$params$column, type = step$params$columnType, predicates = list(step$params$predicate)),
        step$params$newColumn, step$params$resultType, arms, library = library)
      filter <- bind_row_filter(capture, transformed$filter)
      bound <- list(id = step$id, kind = step$kind, position = filter$position, oldName = filter$name,
        newName = step$params$newColumn, outputId = step$outputId, condition = filter,
        resultType = step$params$resultType, arms = arms)
      output_ids <- c(vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE), bound$outputId)
      return(list(capture = capture_result(transformed$frame, nullability_source = capture,
        source_positions = c(seq_along(capture$descriptor$schema), bound$position), output_ids = output_ids,
        conditional_output = list(position = length(output_ids),
          kind = if (identical(bound$resultType, "string")) "character" else "logical", nullable = transformed$nullable),
        preserve_data_table_element_names = TRUE), bound = bound))
    }
    if (identical(step$kind, "sliceRows")) {
      bound <- bind_slice_rows_step(capture, step)
      transformed <- frame_contract$slice_rows_at(
        source,
        bound$mode,
        bound$count,
        bound$percentage,
        bound$seed,
        if (is.null(bound$stratify)) NULL else bound$stratify$position,
        if (is.null(bound$stratify)) NULL else bound$stratify$name,
        library = library
      )
      return(list(
        capture = capture_result(
          transformed$frame,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          source_row_positions = transformed$sourcePositions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "combineColumns")) {
      bound <- bind_combine_columns_step(capture, step)
      result <- frame_contract$combine_columns_at(
        source,
        bound$positions,
        bound$names,
        bound$delimiter,
        bound$nullHandling,
        bound$newName,
        library = library
      )
      schema_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = c(seq_along(schema_ids), bound$positions[[1L]]),
          output_ids = c(schema_ids, bound$outputId),
          text_transform_positions = length(schema_ids) + 1L
        ),
        bound = bound
      ))
    }
    if (step$kind %in% c("dropMissingRows", "dropDuplicates")) {
      bound <- bind_row_reduction_step(capture, step)
      positions <- vapply(bound$columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      names <- vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
      transformed <- if (identical(step$kind, "dropMissingRows")) {
        frame_contract$drop_missing_rows_at(source, positions, names, bound$mode, library = library)
      } else {
        frame_contract$drop_duplicate_rows_at(source, positions, names, bound$mode, library = library)
      }
      return(list(
        capture = capture_result(
          transformed$frame,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          source_row_positions = transformed$sourcePositions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "groupBy")) {
      bound <- bind_group_by_step(capture, step)
      key_positions <- vapply(bound$keys, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      aggregation_positions <- vapply(
        bound$aggregations,
        `[[`,
        integer(1L),
        "position",
        USE.NAMES = FALSE
      )
      operations <- vapply(bound$aggregations, `[[`, character(1L), "operation", USE.NAMES = FALSE)
      result <- frame_contract$group_by_at(
        source,
        key_positions,
        vapply(bound$keys, `[[`, character(1L), "name", USE.NAMES = FALSE),
        aggregation_positions,
        vapply(bound$aggregations, `[[`, character(1L), "name", USE.NAMES = FALSE),
        operations,
        vapply(bound$aggregations, `[[`, character(1L), "alias", USE.NAMES = FALSE),
        library = library
      )
      output_ids <- c(
        vapply(bound$keys, `[[`, character(1L), "id", USE.NAMES = FALSE),
        vapply(bound$aggregations, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
      )
      return(list(
        capture = frame_contract$capture_group_result(
          result,
          capture,
          key_positions,
          aggregation_positions,
          operations,
          output_ids
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "renameColumn")) {
      bound <- bind_rename_step(capture, step)
      result <- frame_contract$rename_column_at(source, bound$position, bound$oldName, bound$newName, library = library)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema)
        ),
        bound = bound
      ))
    }
    if (step$kind %in% c("extractStructFields", "explodeList")) {
      schema <- unclass(capture$descriptor$schema); attributes(schema) <- NULL
      matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id) && identical(column$name, step$params$column$name), logical(1L)))
      if (length(matches) != 1L) abort("stale_column", "The nested column reference no longer matches the active R dataframe", TRUE)
      fields <- if (step$kind == "explodeList") NULL else vapply(step$params$fields, `[[`, character(1L), "field")
      new_names <- if (is.null(fields)) NULL else vapply(step$params$fields, `[[`, character(1L), "newColumn")
      bound <- list(id = step$id, kind = step$kind, position = as.integer(matches[[1L]]), schema = schema,
        fields = fields, newNames = new_names, outputIds = step$outputIds, identityDomain = capture$rowIdentityDomain)
      result <- frame_contract$nested_operation_frame(source, schema, bound$position, fields, new_names, capture$rowIdentityDomain, library = library)
      return(list(capture = frame_contract$capture_nested_result(result, capture, bound$position, fields, step$outputIds), bound = bound))
    }
    if (identical(step$kind, "cloneColumn")) {
      bound <- bind_clone_step(capture, step)
      result <- frame_contract$clone_column_at(source, bound$position, bound$oldName, bound$newName, library = library)
      capture_schema <- unclass(capture$descriptor$schema)
      attributes(capture_schema) <- NULL
      source_positions <- c(seq_along(capture_schema), bound$position)
      output_ids <- c(
        vapply(capture_schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputId
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          preserve_data_table_element_names = TRUE
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "byExample")) {
      bound <- bind_by_example_step(capture, step)
      positions <- vapply(bound$sourceColumns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      expected_names <- vapply(bound$sourceColumns, `[[`, character(1L), "name", USE.NAMES = FALSE)
      result <- frame_contract$by_example_column_at(
        source,
        positions,
        expected_names,
        bound$newName,
        bound$resultKind,
        function(columns) generated_by_example_evaluate(bound$program, columns),
        library = library
      )
      source_positions <- c(seq_along(capture$descriptor$schema), positions[[1L]])
      output_ids <- c(
        vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputId
      )
      output_position <- length(output_ids)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          by_example_positions = output_position,
          by_example_kinds = bound$resultKind
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "formula")) {
      bound <- bind_formula_step(frame_contract, capture, step)
      formula_terms <- lapply(bound$terms, function(term) {
        list(
          operator = term$operator,
          right_position = if (is.null(term$right)) NULL else term$right$position,
          right_name = if (is.null(term$right)) NULL else term$right$name,
          right_value = term$value
        )
      })
      result <- frame_contract$formula_column_at(
        source,
        bound$left$position,
        bound$left$name,
        NULL,
        bound$newName,
        library = library,
        terms = formula_terms
      )
      source_positions <- c(seq_along(capture$descriptor$schema), bound$left$position)
      output_ids <- c(
        vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputId
      )
      term_positions <- vapply(
        bound$terms,
        function(term) if (is.null(term$right)) 0L else term$right$position,
        integer(1L),
        USE.NAMES = FALSE
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          formula_positions = length(output_ids),
          formula_right_source_positions = term_positions[[1L]],
          formula_operand_source_positions = list(term_positions)
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "textLength")) {
      bound <- bind_text_length_step(capture, step)
      result <- frame_contract$text_length_column_at(source, bound$position, bound$oldName, bound$newName, library = library)
      source_positions <- c(seq_along(capture$descriptor$schema), bound$position)
      output_ids <- c(
        vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputId
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          text_length_positions = length(output_ids)
        ),
        bound = bound
      ))
    }
    if (step$kind %in% c("oneHotEncode", "multiLabelBinarize")) {
      bound <- bind_categorical_step(capture, step)
      result <- if (identical(step$kind, "oneHotEncode")) {
        frame_contract$one_hot_encode_columns_at(
          source,
          vapply(bound$columns, `[[`, integer(1L), "position", USE.NAMES = FALSE),
          vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE),
          bound$prefixSeparator,
          bound$dropOriginal,
          library = library
        )
      } else {
        frame_contract$multi_label_binarize_column_at(
          source,
          bound$columns[[1L]]$position,
          bound$columns[[1L]]$name,
          bound$delimiter,
          bound$prefix,
          bound$dropOriginal,
          library = library
        )
      }
      if (
        !is.environment(result) ||
          !inherits(result, "openwrangler_r_categorical_result") ||
          !is.data.frame(result$value) ||
          length(unclass(result$value)) == 0L ||
          !is.numeric(result$sourcePositions) ||
          anyNA(result$sourcePositions) ||
          any(!is.finite(result$sourcePositions)) ||
          any(result$sourcePositions != floor(result$sourcePositions)) ||
          length(result$sourcePositions) != length(unclass(result$value)) ||
          any(result$sourcePositions < 1L) ||
          any(result$sourcePositions > length(capture$descriptor$schema)) ||
          !is.numeric(result$categoricalPositions) ||
          anyNA(result$categoricalPositions) ||
          any(!is.finite(result$categoricalPositions)) ||
          any(result$categoricalPositions != floor(result$categoricalPositions)) ||
          any(result$categoricalPositions < 1L) ||
          any(result$categoricalPositions > length(result$sourcePositions)) ||
          anyDuplicated(result$categoricalPositions) ||
          !is.character(result$generatedNames) ||
          anyNA(result$generatedNames) ||
          length(result$generatedNames) != length(result$categoricalPositions)
      ) {
        abort("runtime_error", "The R categorical transform returned invalid output metadata")
      }
      if (length(result$categoricalPositions) == 0L || length(result$generatedNames) == 0L) {
        abort("invalid_request", "R categorical encoding must generate at least one column")
      }
      categorical_positions <- as.integer(result$categoricalPositions)
      source_positions <- as.integer(result$sourcePositions)
      generated_names <- vapply(seq_along(result$generatedNames), function(index) {
        bounded_text(
          result$generatedNames[[index]],
          sprintf("the generated R categorical column name %d", index),
          frame_contract$limits$nameBytes
        )
      }, character(1L), USE.NAMES = FALSE)
      if (
        any(generated_names == "") ||
          anyDuplicated(generated_names) ||
          !identical(attr(result$value, "names", exact = TRUE)[categorical_positions], generated_names)
      ) {
        abort("runtime_error", "The R categorical transform returned inconsistent output names")
      }
      source_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      output_ids <- source_ids[source_positions]
      if (length(categorical_positions) > 0L) {
        output_ids[categorical_positions] <- vapply(seq_along(categorical_positions), function(index) {
          bounded_text(
            paste0("c:step:", step$id, ":", index - 1L),
            sprintf("the derived R categorical column identity %d", index),
            frame_contract$limits$columnIdBytes
          )
        }, character(1L), USE.NAMES = FALSE)
      }
      bound$generatedNames <- generated_names
      bound$sourcePositions <- source_positions
      bound$categoricalPositions <- categorical_positions
      bound$outputIds <- output_ids
      return(list(
        capture = frame_contract$capture_categorical_result(result, capture, output_ids),
        bound = bound
      ))
    }
    if (step$kind %in% c("lowerText", "upperText", "capitalizeText", "stripText", "splitText", "findReplace")) {
      bound <- bind_text_transform_step(capture, step)
      current <- source
      for (target in bound$targets) {
        new_name <- if (isTRUE(target$inPlace)) NULL else target$newName
        current <- switch(
          step$kind,
          lowerText = frame_contract$lower_text_column_at(current, target$position, target$oldName, new_name, library = library),
          upperText = frame_contract$upper_text_column_at(current, target$position, target$oldName, new_name, library = library),
          capitalizeText = frame_contract$capitalize_text_column_at(current, target$position, target$oldName, new_name, library = library),
          stripText = frame_contract$strip_text_column_at(
            current,
            target$position,
            target$oldName,
            bound$characters,
            new_name,
            library = library
          ),
          splitText = frame_contract$split_text_column_at(
            current,
            target$position,
            target$oldName,
            bound$delimiter,
            bound$index,
            new_name,
            library = library
          ),
          findReplace = frame_contract$find_replace_column_at(
            current,
            target$position,
            target$oldName,
            bound$find,
            bound$replacement,
            bound$regex,
            new_name,
            library = library
          )
        )
      }
      result <- current
      if (isTRUE(bound$inPlace)) {
        source_positions <- seq_along(capture$descriptor$schema)
        output_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        transform_positions <- bound$positions
      } else {
        source_positions <- c(seq_along(capture$descriptor$schema), bound$position)
        output_ids <- c(
          vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
          bound$outputId
        )
        transform_positions <- length(output_ids)
      }
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          text_transform_positions = transform_positions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "splitTextColumns")) {
      bound <- bind_split_text_columns_step(capture, step)
      result <- frame_contract$split_text_columns_at(
        source,
        bound$position,
        bound$oldName,
        bound$delimiter,
        bound$newNames,
        library = library
      )
      source_positions <- c(
        seq_along(capture$descriptor$schema),
        rep.int(bound$position, length(bound$newNames))
      )
      output_ids <- c(
        vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputIds
      )
      transform_positions <- seq.int(length(capture$descriptor$schema) + 1L, length(output_ids))
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          text_transform_positions = transform_positions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "pivotLonger")) {
      bound <- bind_pivot_longer_step(capture, step)
      return(list(
        capture = frame_contract$capture_pivot_longer_at(
          source,
          capture,
          bound$positions,
          bound$selectedNames,
          bound$labelName,
          bound$valueName,
          bound$outputIds,
          library = library
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "pivotWider")) {
      bound <- bind_pivot_wider_step(capture, step)
      return(list(
        capture = frame_contract$capture_pivot_wider_at(
          source,
          capture,
          bound$namesFrom$position,
          bound$namesFrom$name,
          bound$valuesFrom$position,
          bound$valuesFrom$name,
          bound$outputKeys,
          bound$outputNames,
          bound$outputIds,
          library = library
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "extractRegexGroup")) {
      bound <- bind_regex_extraction_step(capture, step)
      result <- frame_contract$extract_regex_group_at(
        source,
        bound$position,
        bound$oldName,
        bound$pattern,
        bound$group,
        bound$newName,
        bound$participationPattern,
        library = library
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = c(seq_along(capture$descriptor$schema), bound$position),
          output_ids = c(
            vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
            bound$outputId
          ),
          text_transform_positions = length(capture$descriptor$schema) + 1L
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "markDuplicates")) {
      bound <- bind_row_reduction_step(capture, step)
      result <- frame_contract$mark_duplicate_rows_at(source,
        vapply(bound$columns, `[[`, integer(1L), "position", USE.NAMES = FALSE),
        vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE), bound$newName, library = library)
      return(list(capture = capture_result(
        result, nullability_source = capture,
        source_positions = c(seq_along(capture$descriptor$schema), bound$position),
        output_ids = c(vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE), bound$outputId),
        mark_duplicate_positions = length(capture$descriptor$schema) + 1L,
        preserve_data_table_element_names = TRUE
      ), bound = bound))
    }

    if (identical(step$kind, "binColumn")) {
      bound <- bind_bin_column_step(capture, step)
      result <- frame_contract$bin_column_at(
        source,
        bound$position,
        bound$oldName,
        bound$method,
        bound$newName,
        bin_count = bound$binCount,
        quantile = bound$quantile,
        thresholds = bound$thresholds,
        library = library
      )
      schema_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = c(seq_along(schema_ids), bound$position),
          output_ids = c(schema_ids, bound$outputId),
          bin_positions = length(schema_ids) + 1L
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "windowFunction")) {
      bound <- bind_window_function_step(capture, step)
      partition_positions <- vapply(bound$partitionBy, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      partition_names <- vapply(bound$partitionBy, `[[`, character(1L), "name", USE.NAMES = FALSE)
      order_positions <- vapply(bound$orderBy, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      order_names <- vapply(bound$orderBy, `[[`, character(1L), "name", USE.NAMES = FALSE)
      order_directions <- vapply(bound$orderBy, `[[`, character(1L), "direction", USE.NAMES = FALSE)
      order_nulls <- vapply(bound$orderBy, `[[`, character(1L), "nulls", USE.NAMES = FALSE)
      result <- frame_contract$window_function_column_at(
        source,
        bound$functionName,
        partition_positions,
        partition_names,
        order_positions,
        order_names,
        order_directions,
        order_nulls,
        if (is.null(bound$column)) NULL else bound$column$position,
        if (is.null(bound$column)) NULL else bound$column$name,
        bound$offset,
        bound$window,
        bound$newName,
        library = library
      )
      schema_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      mode <- if (bound$functionName %in% c("row_number", "rank", "dense_rank")) {
        "integer"
      } else if (bound$functionName %in% c("lag", "lead")) {
        "source"
      } else {
        "double"
      }
      source_position <- if (!is.null(bound$column)) {
        bound$column$position
      } else if (length(partition_positions) > 0L) {
        partition_positions[[1L]]
      } else if (length(order_positions) > 0L) {
        order_positions[[1L]]
      } else {
        scalar_positions <- which(vapply(capture$descriptor$schema, function(column) {
          !column$semantics$kind %in% c("list", "struct")
        }, logical(1L)))
        if (length(scalar_positions) == 0L) 1L else scalar_positions[[1L]]
      }
      return(list(capture = capture_result(
        result, nullability_source = capture,
        source_positions = c(seq_len(length(schema_ids)), source_position),
        output_ids = c(schema_ids, bound$outputId),
        window_output = list(position = length(schema_ids) + 1L, mode = mode)
      ), bound = bound))
    }
    if (identical(step$kind, "denseRank")) {
      bound <- bind_numeric_transform_step(capture, step)
      result <- frame_contract$dense_rank_column_at(source, bound$position, bound$oldName, bound$newName, bound$direction, library = library)
      return(list(capture = capture_result(
        result, nullability_source = capture,
        source_positions = c(seq_along(capture$descriptor$schema), bound$position),
        output_ids = c(vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE), bound$outputId),
        dense_rank_positions = length(capture$descriptor$schema) + 1L,
        preserve_data_table_element_names = TRUE
      ), bound = bound))
    }
    if (step$kind %in% c("minMaxScale", "roundNumber", "floorNumber", "ceilNumber")) {
      bound <- bind_numeric_transform_step(capture, step)
      current <- source
      for (target in bound$targets) {
        new_name <- if (isTRUE(target$inPlace)) NULL else target$newName
        current <- switch(
          step$kind,
          minMaxScale = frame_contract$min_max_scale_column_at(
            current,
            target$position,
            target$oldName,
            new_name,
            library = library
          ),
          roundNumber = frame_contract$round_number_column_at(
            current,
            target$position,
            target$oldName,
            bound$decimals,
            new_name,
            library = library
          ),
          floorNumber = frame_contract$floor_number_column_at(
            current,
            target$position,
            target$oldName,
            new_name,
            library = library
          ),
          ceilNumber = frame_contract$ceil_number_column_at(
            current,
            target$position,
            target$oldName,
            new_name,
            library = library
          )
        )
      }
      result <- current
      if (isTRUE(bound$inPlace)) {
        source_positions <- seq_along(capture$descriptor$schema)
        output_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        transform_positions <- bound$positions
      } else {
        source_positions <- c(seq_along(capture$descriptor$schema), bound$position)
        output_ids <- c(
          vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
          bound$outputId
        )
        transform_positions <- length(output_ids)
      }
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          numeric_transform_positions = if (identical(step$kind, "minMaxScale")) NULL else transform_positions,
          min_max_scale_positions = if (identical(step$kind, "minMaxScale")) transform_positions else NULL
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "formatDatetime")) {
      bound <- bind_datetime_format_step(capture, step)
      result <- frame_contract$format_datetime_column_at(
        source,
        bound$position,
        bound$oldName,
        bound$format,
        if (isTRUE(bound$inPlace)) NULL else bound$newName,
        library = library
      )
      if (isTRUE(bound$inPlace)) {
        source_positions <- seq_along(capture$descriptor$schema)
        output_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        transform_position <- bound$position
      } else {
        source_positions <- c(seq_along(capture$descriptor$schema), bound$position)
        output_ids <- c(
          vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
          bound$outputId
        )
        transform_position <- length(output_ids)
      }
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          datetime_format_positions = transform_position
        ),
        bound = bound
      ))
    }
    if (step$kind %in% c("extractDatetimePart", "truncateDatetime", "dateAdd", "convertTimezone")) {
      bound <- bind_datetime_transform_step(capture, step)
      new_name <- if (isTRUE(bound$inPlace)) NULL else bound$newName
      result <- switch(
        step$kind,
        extractDatetimePart = frame_contract$extract_datetime_part_column_at(
          source,
          bound$position,
          bound$oldName,
          bound$part,
          new_name,
          library = library
        ),
        truncateDatetime = frame_contract$truncate_datetime_column_at(
          source,
          bound$position,
          bound$oldName,
          bound$part,
          new_name,
          library = library
        ),
        dateAdd = frame_contract$add_to_date_column_at(
          source,
          bound$position,
          bound$oldName,
          bound$amount,
          bound$unit,
          new_name,
          library = library
        ),
        convertTimezone = frame_contract$convert_timezone_column_at(
          source,
          bound$position,
          bound$oldName,
          bound$targetTimezone,
          new_name,
          library = library
        )
      )
      if (isTRUE(bound$inPlace)) {
        source_positions <- seq_along(capture$descriptor$schema)
        output_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        transform_position <- bound$position
      } else {
        source_positions <- c(seq_along(capture$descriptor$schema), bound$position)
        output_ids <- c(
          vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
          bound$outputId
        )
        transform_position <- length(output_ids)
      }
      parameter <- switch(
        step$kind,
        extractDatetimePart = bound$part,
        truncateDatetime = bound$part,
        dateAdd = bound$unit,
        convertTimezone = ""
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          datetime_transform_specs = list(list(
            position = transform_position,
            operation = step$kind,
            sourcePosition = bound$position,
            sourcePosition2 = 0L,
            parameter = parameter,
            timezone = if (identical(step$kind, "convertTimezone")) bound$targetTimezone else ""
          ))
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "dateDiff")) {
      bound <- bind_date_diff_step(capture, step)
      result <- frame_contract$date_diff_columns_at(
        source,
        bound$startPosition,
        bound$startName,
        bound$endPosition,
        bound$endName,
        bound$unit,
        bound$newName,
        library = library
      )
      source_positions <- c(seq_along(capture$descriptor$schema), bound$startPosition)
      output_ids <- c(
        vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE),
        bound$outputId
      )
      transform_position <- length(output_ids)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = source_positions,
          output_ids = output_ids,
          datetime_transform_specs = list(list(
            position = transform_position,
            operation = "dateDiff",
            sourcePosition = bound$startPosition,
            sourcePosition2 = bound$endPosition,
            parameter = bound$unit,
            timezone = ""
          ))
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "fillMissingValues")) {
      bound <- bind_fill_missing_step(frame_contract, capture, step)
      replacement_kind <- bound$replacement$kind
      fallback_fill <- identical(replacement_kind, "fallbackColumns")
      directional_fill <- identical(replacement_kind, "directional")
      grouped_fill <- identical(replacement_kind, "groupedStatistic")
      interpolation_fill <- identical(replacement_kind, "linearInterpolation")
      current <- source
      for (target in bound$targets) {
        current <- if (fallback_fill) {
          frame_contract$fill_missing_from_fallback_columns_at(
            current,
            target$position,
            target$oldName,
            vapply(target$fallbackColumns, `[[`, integer(1L), "position", USE.NAMES = FALSE),
            vapply(target$fallbackColumns, `[[`, character(1L), "oldName", USE.NAMES = FALSE),
            library = library
          )
        } else if (directional_fill) {
          frame_contract$fill_missing_directional_at(
            current,
            target$position,
            target$oldName,
            vapply(target$orderBy, `[[`, integer(1L), "position", USE.NAMES = FALSE),
            vapply(target$orderBy, `[[`, character(1L), "name", USE.NAMES = FALSE),
            vapply(target$orderBy, `[[`, character(1L), "direction", USE.NAMES = FALSE),
            vapply(target$orderBy, `[[`, character(1L), "nulls", USE.NAMES = FALSE),
            target$replacement$direction,
            target$replacement$maxGap,
            library = library
          )
        } else if (grouped_fill) {
          frame_contract$fill_missing_grouped_statistic_at(
            current,
            target$position,
            target$oldName,
            vapply(target$groupKeys, `[[`, integer(1L), "position", USE.NAMES = FALSE),
            vapply(target$groupKeys, `[[`, character(1L), "name", USE.NAMES = FALSE),
            target$replacement$statistic,
            library = library
          )
        } else if (interpolation_fill) {
          frame_contract$fill_missing_linear_interpolation_at(
            current,
            target$position,
            target$oldName,
            target$interpolationCoordinate$position,
            target$interpolationCoordinate$name,
            target$replacement$maxGap,
            library = library
          )
        } else {
          frame_contract$fill_missing_column_at(
            current,
            target$position,
            target$oldName,
            target$replacement,
            library = library
          )
        }
      }
      result <- current
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          fill_missing_positions = if (fallback_fill || directional_fill || grouped_fill || interpolation_fill) NULL else bound$positions,
          fallback_fill_positions = if (fallback_fill) bound$positions else NULL
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "lookupColumns")) {
      bound <- bind_lookup_columns_step(frame_contract, capture, step)
      result <- frame_contract$lookup_columns_at(
        source,
        vapply(bound$keys, `[[`, integer(1L), "position", USE.NAMES = FALSE),
        vapply(bound$keys, `[[`, character(1L), "name", USE.NAMES = FALSE),
        read_lookup_file(bound$file, frame_contract),
        vapply(bound$keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE),
        bound$lookupOutputs,
        bound$newNames,
        library = library
      )
      schema_ids <- vapply(capture$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      width <- length(schema_ids)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = c(seq_len(width), rep.int(bound$keys[[1L]]$position, length(bound$newNames))),
          output_ids = c(schema_ids, bound$outputIds),
          lookup_positions = width + seq_along(bound$newNames)
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "replaceMatches")) {
      bound <- bind_replace_matches_step(frame_contract, capture, step)
      result <- frame_contract$replace_matches_at(
        source,
        bound$positions,
        bound$names,
        bound$find,
        bound$matchCase,
        bound$replacement,
        bound$wholeCell,
        bound$row,
        library = library
      )
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          replace_positions = bound$positions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "castColumn")) {
      bound <- bind_cast_step(capture, step)
      current <- source
      for (target in bound$targets) {
        current <- frame_contract$cast_column_at(
          current,
          target$position,
          target$oldName,
          bound$dtype,
          bound$inputFormat,
          library = library
        )
      }
      result <- current
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = seq_along(capture$descriptor$schema),
          cast_positions = bound$positions,
          cast_dtypes = rep.int(bound$dtype, length(bound$positions))
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "dropColumns")) {
      bound <- bind_drop_step(capture, step)
      positions <- vapply(bound$columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      names <- vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
      result <- frame_contract$drop_columns_at(source, positions, names, library = library)
      keep_positions <- setdiff(seq_along(capture$descriptor$schema), positions)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = keep_positions
        ),
        bound = bound
      ))
    }
    if (identical(step$kind, "selectColumns")) {
      bound <- bind_select_step(capture, step)
      positions <- vapply(bound$columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      names <- vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
      result <- frame_contract$select_columns_at(source, positions, names, library = library)
      return(list(
        capture = capture_result(
          result,
          nullability_source = capture,
          source_positions = positions
        ),
        bound = bound
      ))
    }
    abort("unsupported_operation", sprintf("The native R runtime does not support %s", step$kind))
  }

  replay_plan <- function(
    frame_contract,
    original,
    plan,
    source_environment,
    variable_name,
    library,
    file_source = NULL
  ) {
    capture <- original
    bound_plan <- vector("list", length(plan))
    if (length(plan) != 0L) {
      for (index in seq_along(plan)) {
        applied <- apply_step(
          frame_contract,
          capture,
          plan[[index]],
          source_environment,
          variable_name,
          library,
          file_source
        )
        capture <- applied$capture
        bound_plan[[index]] <- applied$bound
      }
    }
    list(capture = capture, boundPlan = bound_plan)
  }

  begin_editing <- function(frame_contract, session) {
    if (!is.null(session$original)) return(session)
    original <- frame_contract$isolate_capture(session$source, owned = !is.null(session$fileSource))
    session$original <- original
    session$committed <- original
    session$editing <- TRUE
    session
  }

  }, envir = envir)
}
