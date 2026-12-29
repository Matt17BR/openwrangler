# Capture, profiling, filtering, sorting, and datetime helpers for frame_contract.R.
openwrangler_r_frame_contract_views_attach <- function(envir) {
  eval(quote({
  capture_frame <- function(
    value,
    nullability_source = NULL,
    source_positions = NULL,
    source_row_positions = NULL,
    output_ids = NULL,
    categorical_positions = NULL,
    by_example_positions = NULL,
    by_example_kinds = NULL,
    formula_positions = NULL,
    formula_right_source_positions = NULL,
    formula_operand_source_positions = NULL,
    text_length_positions = NULL,
    text_transform_positions = NULL,
    numeric_transform_positions = NULL,
    min_max_scale_positions = NULL,
    dense_rank_positions = NULL,
    bin_positions = NULL,
    window_output = NULL,
    mark_duplicate_positions = NULL,
    conditional_output = NULL,
    expression_output = NULL,
    datetime_format_positions = NULL,
    datetime_transform_specs = NULL,
    fill_missing_positions = NULL,
    fallback_fill_positions = NULL,
    replace_positions = NULL,
    lookup_positions = NULL,
    cast_positions = NULL,
    cast_dtypes = NULL,
    append_positions = NULL,
    append_row_count = NULL,
    preserve_data_table_element_names = FALSE,
    expected_schema = NULL,
    validated_columns = NULL,
    owned = FALSE
  ) {
    if (!is.data.frame(value)) {
      abort("unsupported-frame", "the value is not an R dataframe")
    }
    validate_frame_structure(value)
    if (
      !is.logical(preserve_data_table_element_names) ||
        length(preserve_data_table_element_names) != 1L ||
        is.na(preserve_data_table_element_names)
    ) {
      abort("internal-error", "the data.table element-name preservation flag is invalid")
    }
    if (!is.logical(owned) || length(owned) != 1L || is.na(owned)) {
      abort("internal-error", "the owned-frame flag is invalid")
    }
    if (!is.null(validated_columns) && !is.list(validated_columns)) {
      abort("internal-error", "the validated columns are invalid")
    }
    if (!is.null(nullability_source)) validate_capture(nullability_source)
    if (
      is.null(nullability_source) &&
        (
          !is.null(source_positions) ||
            !is.null(source_row_positions) ||
            !is.null(output_ids) ||
            !is.null(categorical_positions) ||
            !is.null(by_example_positions) ||
            !is.null(by_example_kinds) ||
            !is.null(formula_positions) ||
            !is.null(formula_right_source_positions) ||
            !is.null(formula_operand_source_positions) ||
            !is.null(text_length_positions) ||
            !is.null(text_transform_positions) ||
            !is.null(numeric_transform_positions) ||
            !is.null(min_max_scale_positions) ||
            !is.null(dense_rank_positions) ||
            !is.null(bin_positions) ||
            !is.null(window_output) ||
            !is.null(mark_duplicate_positions) ||
            !is.null(conditional_output) ||
            !is.null(expression_output) ||
            !is.null(datetime_format_positions) ||
            !is.null(datetime_transform_specs) ||
            !is.null(fill_missing_positions) ||
            !is.null(fallback_fill_positions) ||
            !is.null(replace_positions) ||
            !is.null(lookup_positions) ||
            !is.null(cast_positions) ||
            !is.null(cast_dtypes) ||
            !is.null(append_positions) ||
            !is.null(append_row_count)
        )
    ) {
      abort("internal-error", "derived R column mappings require a source R capture")
    }
    if (xor(is.null(append_positions), is.null(append_row_count))) {
      abort("internal-error", "R append outputs require output positions and an appended row count together")
    }
    if (!is.null(append_row_count)) {
      if (
        !is.numeric(append_row_count) || length(append_row_count) != 1L ||
          is.na(append_row_count) || !is.finite(append_row_count) ||
          append_row_count < 0 || append_row_count != floor(append_row_count)
      ) {
        abort("internal-error", "an R appended frame has an invalid appended row count")
      }
      if (!is.null(source_row_positions)) {
        abort("internal-error", "an R appended frame cannot also map source rows")
      }
    }
    if (!is.null(output_ids) && is.null(source_positions)) {
      abort("internal-error", "explicit R output IDs require a source-column mapping")
    }
    if (!is.null(categorical_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R categorical outputs require explicit source mappings and identities")
    }
    if (xor(is.null(by_example_positions), is.null(by_example_kinds))) {
      abort("internal-error", "R by-example outputs require positions and semantic kinds together")
    }
    if (!is.null(by_example_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R by-example outputs require explicit source mappings and identities")
    }
    if (!is.null(formula_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R formula outputs require explicit source mappings and identities")
    }
    if (!is.null(formula_right_source_positions) && is.null(formula_positions)) {
      abort("internal-error", "R formula right operands require formula output positions")
    }
    if (!is.null(formula_operand_source_positions) && is.null(formula_positions)) {
      abort("internal-error", "R formula operand mappings require formula output positions")
    }
    if (!is.null(dense_rank_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R dense-rank outputs require explicit source mappings and identities")
    }
    if (!is.null(bin_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R bin outputs require explicit source mappings and identities")
    }
    if (!is.null(window_output) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R window outputs require explicit source mappings and identities")
    }
    if (!is.null(mark_duplicate_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R mark-duplicate outputs require explicit source mappings and identities")
    }
    if (!is.null(conditional_output) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R conditional outputs require explicit source mappings and identities")
    }
    if (!is.null(text_length_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R text-length outputs require explicit source mappings and identities")
    }
    if (!is.null(text_transform_positions) && is.null(source_positions)) {
      abort("internal-error", "R text-transform outputs require explicit source mappings")
    }
    if (!is.null(numeric_transform_positions) && is.null(source_positions)) {
      abort("internal-error", "R numeric-transform outputs require explicit source mappings")
    }
    if (!is.null(min_max_scale_positions) && is.null(source_positions)) {
      abort("internal-error", "R min-max scale outputs require explicit source mappings")
    }
    if (!is.null(datetime_format_positions) && is.null(source_positions)) {
      abort("internal-error", "R datetime-format outputs require explicit source mappings")
    }
    if (!is.null(datetime_transform_specs) && is.null(source_positions)) {
      abort("internal-error", "R datetime-transform outputs require explicit source mappings")
    }
    if (!is.null(fill_missing_positions) && is.null(source_positions)) {
      abort("internal-error", "R fill-missing outputs require explicit source mappings")
    }
    if (!is.null(fallback_fill_positions) && is.null(source_positions)) {
      abort("internal-error", "R fallback-fill outputs require explicit source mappings")
    }
    if (!is.null(replace_positions) && is.null(source_positions)) {
      abort("internal-error", "R Replace outputs require explicit source mappings")
    }
    if (!is.null(lookup_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R lookup outputs require explicit source mappings and identities")
    }
    if (xor(is.null(cast_positions), is.null(cast_dtypes))) {
      abort("internal-error", "R cast outputs require positions and target dtypes together")
    }
    if (!is.null(cast_positions) && is.null(source_positions)) {
      abort("internal-error", "R cast outputs require explicit source mappings")
    }
    if (!is.null(nullability_source)) {
      mapping <- if (is.null(source_positions)) seq_len(storage_length(value)) else source_positions
      source_schema <- plain_metadata_storage(nullability_source$descriptor$schema)
      minimum_position <- if (is.null(append_row_count)) 1L else 0L
      if (length(mapping) == storage_length(value) && is.numeric(mapping) && !anyNA(mapping) &&
          all(mapping >= minimum_position & mapping <= length(source_schema) & mapping == floor(mapping))) {
        expected_schema <- lapply(mapping, function(position) {
          if (position == 0L) NULL else .subset2(source_schema, position)
        })
      }
    }
    value <- normalize_supported_frame(value)
    flavor <- frame_flavor(value)
    source_element_names <- if (
      isTRUE(preserve_data_table_element_names) &&
        identical(flavor, "r.data.table")
    ) {
      lapply(seq_len(storage_length(value)), function(position) {
        attr(.subset2(value, position), "names", exact = TRUE)
      })
    } else {
      NULL
    }
    if (any(vapply(unclass(value), is.list, logical(1L)))) {
      expected_schema <- preflight_nested_source_columns(value, expected_schema)
    }
    # An owned value is an operation result built from the operation's own container or new vectors. Captured frames
    # are never modified in place, so an owned value needs no second deep copy unless data.table element names must
    # be stripped (preserve_data_table_element_names = FALSE).
    has_data_table_element_names <- identical(flavor, "r.data.table") && any(vapply(unclass(value), function(column) {
      !is.null(attr(column, "names", exact = TRUE))
    }, logical(1L)))
    snapshot <- if (owned && (isTRUE(preserve_data_table_element_names) || !has_data_table_element_names)) {
      value
    } else {
      isolated_snapshot(value, flavor)
    }
    if (!owned && !is.null(source_element_names)) {
      for (position in seq_along(source_element_names)) {
        if (!is.null(source_element_names[[position]])) {
          data.table::setattr(.subset2(snapshot, position), "names", source_element_names[[position]])
        }
      }
    }
    assert_frame_attributes(snapshot, flavor)
    metrics <- new_capture_metrics()
    if (is.null(validated_columns) && !is.null(nullability_source) && identical(nullability_source$mode, "isolated")) {
      validated_frame <- nullability_source$snapshot
      mapping <- if (is.null(source_positions)) seq_len(storage_length(snapshot)) else source_positions
      validated_columns <- lapply(seq_len(storage_length(snapshot)), function(index) {
        position <- if (index <= length(mapping)) mapping[[index]] else NA
        if (is.numeric(position) && length(position) == 1L && !is.na(position) && position >= 1L &&
            position <= storage_length(validated_frame) && position == floor(position)) {
          .subset2(validated_frame, position)
        }
      })
      # A row selection holds its source columns' values at the selected rows. Selecting those rows again costs less
      # than rescanning clock and plain list values. The mapping itself is validated below.
      if (!is.null(source_row_positions) && is.numeric(source_row_positions) && !anyNA(source_row_positions)) {
        limits <- range(source_row_positions, 1)
        if (limits[[1L]] >= 1 && limits[[2L]] <= nullability_source$descriptor$shape$rows) {
          validated_columns <- lapply(validated_columns, function(column) {
            if (clock_is_column(column) || (is.list(column) && !is.object(column))) column[source_row_positions] else column
          })
        }
      }
    }
    inspected <- inspect_frame(
      snapshot,
      conservative_nullable = !is.null(nullability_source),
      validate_values = TRUE,
      metrics = metrics,
      expected_schema = expected_schema,
      validated_columns = validated_columns
    )
    row_count <- inspected$descriptor$shape$rows
    if (!is.null(nullability_source) && row_count == 0L) {
      # An empty derived base data.frame has no row.names payload from which R
      # can recover whether the source used automatic or explicit row names.
      # The source capture remains authoritative until rows exist again.
      inspected$descriptor$frameSemantics$rowNames <-
        nullability_source$descriptor$frameSemantics$rowNames
    }
    append_rows <- if (is.null(append_row_count)) 0 else as.double(append_row_count)
    row_identity_domain <- if (is.null(nullability_source)) {
      row_count
    } else {
      nullability_source$rowIdentityDomain + append_rows
    }
    if (!is.null(nullability_source) && !is.null(append_row_count)) {
      source_rows_expected <- as.double(nullability_source$descriptor$shape$rows)
      if (source_rows_expected + append_rows != as.double(row_count)) {
        abort("internal-error", "an R appended frame has an invalid appended row count")
      }
      if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
        abort("operation-output-too-large", "Append rows exceeds the supported R row identity range")
      }
    }
    inherited_row_origins <- !is.null(nullability_source) && is.null(source_row_positions) &&
      is.null(append_row_count)
    if (inherited_row_origins && row_count != nullability_source$descriptor$shape$rows) {
      abort("internal-error", "a derived R frame changed height without a source-row mapping")
    }
    row_origins <- if (is.null(nullability_source) || inherited_row_origins) {
      NULL
    } else if (!is.null(append_row_count)) {
      source_rows <- nullability_source$descriptor$shape$rows
      source_origins <- capture_row_origins_at(nullability_source, seq_len(source_rows))
      c(source_origins, nullability_source$rowIdentityDomain + seq_len(append_row_count))
    } else {
      source_row_count <- nullability_source$descriptor$shape$rows
      if (
        length(source_row_positions) != row_count ||
          invalid_row_positions(source_row_positions, source_row_count)
      ) {
        abort("internal-error", "a derived R frame has an invalid source-row mapping")
      }
      capture_row_origins_at(nullability_source, as.integer(source_row_positions))
    }
    if (!is.null(nullability_source)) {
      source_schema <- plain_metadata_storage(nullability_source$descriptor$schema)
      output_schema <- plain_metadata_storage(inspected$descriptor$schema)
      if (is.null(source_positions)) {
        if (length(source_schema) != length(output_schema)) {
          abort("internal-error", "a derived R frame changed width without a source-column mapping")
        }
        source_positions <- seq_along(source_schema)
      }
      if (is.null(append_positions)) {
        append_positions <- integer()
      } else {
        if (
          !is.numeric(append_positions) ||
            anyNA(append_positions) ||
            any(!is.finite(append_positions)) ||
            any(append_positions != floor(append_positions)) ||
            any(append_positions < 1L) ||
            any(append_positions > length(output_schema)) ||
            anyDuplicated(append_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid appended output positions")
        }
        append_positions <- as.integer(append_positions)
      }
      if (
        !is.numeric(source_positions) ||
          anyNA(source_positions) ||
          any(!is.finite(source_positions)) ||
          any(source_positions != floor(source_positions)) ||
          length(source_positions) != length(output_schema) ||
          any(source_positions < minimum_position) ||
          any(source_positions > length(source_schema)) ||
          (is.null(output_ids) && anyDuplicated(source_positions))
      ) {
        abort("internal-error", "a derived R frame has an invalid source-column mapping")
      }
      source_positions <- as.integer(source_positions)
      if (any(source_positions == 0L) && any(!which(source_positions == 0L) %in% append_positions)) {
        abort("internal-error", "a derived R frame has an invalid source-column mapping")
      }
      if (is.null(categorical_positions)) {
        categorical_positions <- integer()
      } else {
        if (
          !is.numeric(categorical_positions) ||
            anyNA(categorical_positions) ||
            any(!is.finite(categorical_positions)) ||
            any(categorical_positions != floor(categorical_positions)) ||
            any(categorical_positions < 1L) ||
            any(categorical_positions > length(output_schema)) ||
            anyDuplicated(categorical_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid categorical output positions")
        }
        categorical_positions <- as.integer(categorical_positions)
      }
      if (is.null(by_example_positions)) {
        by_example_positions <- integer()
        by_example_kinds <- character()
      } else {
        if (
          !is.numeric(by_example_positions) ||
            anyNA(by_example_positions) ||
            any(!is.finite(by_example_positions)) ||
            any(by_example_positions != floor(by_example_positions)) ||
            any(by_example_positions < 1L) ||
            any(by_example_positions > length(output_schema)) ||
            anyDuplicated(by_example_positions) ||
            !is.character(by_example_kinds) ||
            anyNA(by_example_kinds) ||
            length(by_example_kinds) != length(by_example_positions) ||
            any(!by_example_kinds %in% c(
              "character",
              "factor",
              "integer",
              "integer64",
              "double",
              "logical",
              "date",
              "datetime",
              "clock_datetime",
              "difftime"
            ))
        ) {
          abort("internal-error", "a derived R frame has invalid by-example output metadata")
        }
        by_example_positions <- as.integer(by_example_positions)
      }
      if (is.null(formula_positions)) {
        formula_positions <- integer()
      } else {
        if (
          !is.numeric(formula_positions) ||
            anyNA(formula_positions) ||
            any(!is.finite(formula_positions)) ||
            any(formula_positions != floor(formula_positions)) ||
            any(formula_positions < 1L) ||
            any(formula_positions > length(output_schema)) ||
            anyDuplicated(formula_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid formula output positions")
        }
        formula_positions <- as.integer(formula_positions)
      }
      if (is.null(formula_right_source_positions)) {
        formula_right_source_positions <- rep.int(0L, length(formula_positions))
      } else {
        if (
          !is.numeric(formula_right_source_positions) ||
            anyNA(formula_right_source_positions) ||
            any(!is.finite(formula_right_source_positions)) ||
            any(formula_right_source_positions != floor(formula_right_source_positions)) ||
            length(formula_right_source_positions) != length(formula_positions) ||
            any(formula_right_source_positions < 0L) ||
            any(formula_right_source_positions > length(source_schema))
        ) {
          abort("internal-error", "a derived R frame has invalid formula right-operand mappings")
        }
        formula_right_source_positions <- as.integer(formula_right_source_positions)
      }
      if (is.null(formula_operand_source_positions)) {
        formula_operand_source_positions <- lapply(formula_right_source_positions, function(position) {
          if (position == 0L) integer() else as.integer(position)
        })
      } else {
        if (
          !is.list(formula_operand_source_positions) ||
            is.object(formula_operand_source_positions) ||
            length(formula_operand_source_positions) != length(formula_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid formula operand mappings")
        }
        formula_operand_source_positions <- lapply(formula_operand_source_positions, function(positions) {
          if (
            !is.numeric(positions) ||
              anyNA(positions) ||
              any(!is.finite(positions)) ||
              any(positions != floor(positions)) ||
              any(positions < 0L) ||
              any(positions > length(source_schema))
          ) {
            abort("internal-error", "a derived R frame has invalid formula operand mappings")
          }
          as.integer(positions[positions != 0L])
        })
      }
      if (is.null(dense_rank_positions)) {
        dense_rank_positions <- integer()
      } else {
        if (
          !is.numeric(dense_rank_positions) ||
            anyNA(dense_rank_positions) ||
            any(!is.finite(dense_rank_positions)) ||
            any(dense_rank_positions != floor(dense_rank_positions)) ||
            any(dense_rank_positions < 1L) ||
            any(dense_rank_positions > length(output_schema)) ||
            anyDuplicated(dense_rank_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid dense-rank output positions")
        }
        dense_rank_positions <- as.integer(dense_rank_positions)
      }
      if (is.null(bin_positions)) {
        bin_positions <- integer()
      } else {
        if (
          !is.numeric(bin_positions) ||
            anyNA(bin_positions) ||
            any(!is.finite(bin_positions)) ||
            any(bin_positions != floor(bin_positions)) ||
            any(bin_positions < 1L) ||
            any(bin_positions > length(output_schema)) ||
            anyDuplicated(bin_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid bin output positions")
        }
        bin_positions <- as.integer(bin_positions)
      }
      window_position <- integer()
      if (!is.null(window_output)) {
        window_output <- exact_named_list(window_output, c("position", "mode"), "window output")
        window_position <- whole_number(window_output$position, "window output position", length(output_schema))
        window_output$mode <- scalar_choice(
          window_output$mode,
          c("integer", "double", "source"),
          "window output mode"
        )
        if (window_position < 1L) abort("internal-error", "a derived R frame has an invalid window output position")
        window_position <- as.integer(window_position)
      }
      if (is.null(mark_duplicate_positions)) {
        mark_duplicate_positions <- integer()
      } else {
        if (
          !is.numeric(mark_duplicate_positions) ||
            anyNA(mark_duplicate_positions) ||
            any(!is.finite(mark_duplicate_positions)) ||
            any(mark_duplicate_positions != floor(mark_duplicate_positions)) ||
            any(mark_duplicate_positions < 1L) ||
            any(mark_duplicate_positions > length(output_schema)) ||
            anyDuplicated(mark_duplicate_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid mark-duplicate output positions")
        }
        mark_duplicate_positions <- as.integer(mark_duplicate_positions)
      }
      conditional_position <- integer()
      if (!is.null(conditional_output)) {
        conditional_output <- exact_named_list(conditional_output, c("position", "kind", "nullable"), "conditional output")
        conditional_position <- whole_number(conditional_output$position, "conditional output position", length(output_schema))
        conditional_output$kind <- scalar_choice(conditional_output$kind, c("character", "logical"), "conditional output kind")
        if (conditional_position < 1L ||
            !is.logical(conditional_output$nullable) || length(conditional_output$nullable) != 1L ||
            is.na(conditional_output$nullable)) {
          abort("internal-error", "a derived R frame has invalid conditional output metadata")
        }
      }
      expression_position <- integer()
      if (!is.null(expression_output)) {
        expression_output <- exact_named_list(expression_output, c("position", "kind", "nullable"), "expression output")
        expression_position <- whole_number(expression_output$position, "expression output position", length(output_schema))
        expression_output$kind <- scalar_choice(
          expression_output$kind,
          c("double", "character", "logical"),
          "expression output kind"
        )
        if (expression_position < 1L ||
            !is.logical(expression_output$nullable) || length(expression_output$nullable) != 1L ||
            is.na(expression_output$nullable)) {
          abort("internal-error", "a derived R frame has invalid expression output metadata")
        }
      }
      if (is.null(text_length_positions)) {
        text_length_positions <- integer()
      } else {
        if (
          !is.numeric(text_length_positions) ||
            anyNA(text_length_positions) ||
            any(!is.finite(text_length_positions)) ||
            any(text_length_positions != floor(text_length_positions)) ||
            any(text_length_positions < 1L) ||
            any(text_length_positions > length(output_schema)) ||
            anyDuplicated(text_length_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid text-length output positions")
        }
        text_length_positions <- as.integer(text_length_positions)
      }
      if (is.null(text_transform_positions)) {
        text_transform_positions <- integer()
      } else {
        if (
          !is.numeric(text_transform_positions) ||
            anyNA(text_transform_positions) ||
            any(!is.finite(text_transform_positions)) ||
            any(text_transform_positions != floor(text_transform_positions)) ||
            any(text_transform_positions < 1L) ||
            any(text_transform_positions > length(output_schema)) ||
            anyDuplicated(text_transform_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid text-transform output positions")
        }
        text_transform_positions <- as.integer(text_transform_positions)
      }
      if (is.null(numeric_transform_positions)) {
        numeric_transform_positions <- integer()
      } else {
        if (
          !is.numeric(numeric_transform_positions) ||
            anyNA(numeric_transform_positions) ||
            any(!is.finite(numeric_transform_positions)) ||
            any(numeric_transform_positions != floor(numeric_transform_positions)) ||
            any(numeric_transform_positions < 1L) ||
            any(numeric_transform_positions > length(output_schema)) ||
            anyDuplicated(numeric_transform_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid numeric-transform output positions")
        }
        numeric_transform_positions <- as.integer(numeric_transform_positions)
      }
      if (is.null(min_max_scale_positions)) {
        min_max_scale_positions <- integer()
      } else {
        if (
          !is.numeric(min_max_scale_positions) ||
            anyNA(min_max_scale_positions) ||
            any(!is.finite(min_max_scale_positions)) ||
            any(min_max_scale_positions != floor(min_max_scale_positions)) ||
            any(min_max_scale_positions < 1L) ||
            any(min_max_scale_positions > length(output_schema)) ||
            anyDuplicated(min_max_scale_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid min-max scale output positions")
        }
        min_max_scale_positions <- as.integer(min_max_scale_positions)
      }
      if (is.null(datetime_format_positions)) {
        datetime_format_positions <- integer()
      } else {
        if (
          !is.numeric(datetime_format_positions) ||
            anyNA(datetime_format_positions) ||
            any(!is.finite(datetime_format_positions)) ||
            any(datetime_format_positions != floor(datetime_format_positions)) ||
            any(datetime_format_positions < 1L) ||
            any(datetime_format_positions > length(output_schema)) ||
            anyDuplicated(datetime_format_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid datetime-format output positions")
        }
        datetime_format_positions <- as.integer(datetime_format_positions)
      }
      if (is.null(datetime_transform_specs)) {
        datetime_transform_specs <- list()
      } else {
        if (
          !is.list(datetime_transform_specs) ||
            is.object(datetime_transform_specs) ||
            is.data.frame(datetime_transform_specs)
        ) {
          abort("internal-error", "a derived R frame has invalid datetime-transform output metadata")
        }
        expected_fields <- c(
          "position", "operation", "sourcePosition", "sourcePosition2", "parameter", "timezone"
        )
        datetime_transform_specs <- lapply(seq_along(datetime_transform_specs), function(index) {
          spec <- .subset2(datetime_transform_specs, index)
          label <- sprintf("a derived R frame has invalid datetime-transform output metadata at index %d", index)
          if (
            !is.list(spec) ||
              is.object(spec) ||
              is.null(names(spec)) ||
              anyNA(names(spec)) ||
              any(names(spec) == "") ||
              anyDuplicated(names(spec)) ||
              !setequal(names(spec), expected_fields) ||
              length(spec) != length(expected_fields)
          ) {
            abort("internal-error", label)
          }
          numeric_field <- function(value, minimum, maximum) {
            if (
              !is.numeric(value) ||
                length(value) != 1L ||
                is.na(value) ||
                !is.finite(value) ||
                value != floor(value) ||
                value < minimum ||
                value > maximum
            ) {
              abort("internal-error", label)
            }
            as.integer(value)
          }
          position <- numeric_field(spec$position, 1, length(output_schema))
          source_position <- numeric_field(spec$sourcePosition, 1, length(source_schema))
          source_position2 <- numeric_field(spec$sourcePosition2, 0, length(source_schema))
          operation <- spec$operation
          if (
            !is.character(operation) ||
              length(operation) != 1L ||
              is.na(operation) ||
              !operation %in% c(
                "extractDatetimePart", "truncateDatetime", "dateDiff", "dateAdd", "convertTimezone"
              )
          ) {
            abort("internal-error", label)
          }
          parameter <- spec$parameter
          timezone <- spec$timezone
          if (
            !is.character(parameter) ||
              length(parameter) != 1L ||
              is.na(parameter) ||
              nchar(parameter, type = "bytes") > maximum_text_bytes ||
              !is.character(timezone) ||
              length(timezone) != 1L ||
              is.na(timezone) ||
              nchar(timezone, type = "bytes") > maximum_text_bytes
          ) {
            abort("internal-error", label)
          }
          if (identical(operation, "dateDiff")) {
            if (source_position2 == 0L || source_position2 == source_position || !parameter %in% c("day", "hour", "second")) {
              abort("internal-error", label)
            }
          } else if (source_position2 != 0L) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "extractDatetimePart") &&
              !parameter %in% c("year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "truncateDatetime") &&
              !parameter %in% c("year", "month", "week", "day", "hour", "minute")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "dateAdd") &&
              !parameter %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "convertTimezone") &&
              (!nzchar(timezone) ||
                nchar(timezone, type = "bytes") > 255L ||
                !grepl("^[A-Za-z][A-Za-z0-9_+./-]*$", timezone, perl = TRUE) ||
                nzchar(parameter))
          ) {
            abort("internal-error", label)
          }
          if (!identical(operation, "convertTimezone") && nzchar(timezone)) {
            abort("internal-error", label)
          }
          list(
            position = position,
            operation = operation,
            sourcePosition = source_position,
            sourcePosition2 = source_position2,
            parameter = parameter,
            timezone = timezone
          )
        })
      }
      datetime_transform_positions <- if (length(datetime_transform_specs) == 0L) {
        integer()
      } else {
        vapply(datetime_transform_specs, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      }
      if (anyDuplicated(datetime_transform_positions)) {
        abort("internal-error", "a derived R frame has duplicate datetime-transform output positions")
      }
      if (is.null(cast_positions)) {
        cast_positions <- integer()
        cast_dtypes <- character()
      } else {
        if (
          !is.numeric(cast_positions) ||
            anyNA(cast_positions) ||
            any(!is.finite(cast_positions)) ||
            any(cast_positions != floor(cast_positions)) ||
            any(cast_positions < 1L) ||
            any(cast_positions > length(output_schema)) ||
            anyDuplicated(cast_positions) ||
            !is.character(cast_dtypes) ||
            anyNA(cast_dtypes) ||
            length(cast_dtypes) != length(cast_positions) ||
            any(!cast_dtypes %in% c("string", "integer", "float", "boolean", "date", "datetime"))
        ) {
          abort("internal-error", "a derived R frame has invalid cast output metadata")
        }
        cast_positions <- as.integer(cast_positions)
      }
      if (is.null(fill_missing_positions)) {
        fill_missing_positions <- integer()
      } else {
        if (
          !is.numeric(fill_missing_positions) ||
            anyNA(fill_missing_positions) ||
            any(!is.finite(fill_missing_positions)) ||
            any(fill_missing_positions != floor(fill_missing_positions)) ||
            any(fill_missing_positions < 1L) ||
            any(fill_missing_positions > length(output_schema)) ||
            anyDuplicated(fill_missing_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid fill-missing output positions")
        }
        fill_missing_positions <- as.integer(fill_missing_positions)
      }
      if (is.null(fallback_fill_positions)) {
        fallback_fill_positions <- integer()
      } else {
        if (
          !is.numeric(fallback_fill_positions) ||
            anyNA(fallback_fill_positions) ||
            any(!is.finite(fallback_fill_positions)) ||
            any(fallback_fill_positions != floor(fallback_fill_positions)) ||
            any(fallback_fill_positions < 1L) ||
            any(fallback_fill_positions > length(output_schema)) ||
            anyDuplicated(fallback_fill_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid fallback-fill output positions")
        }
        fallback_fill_positions <- as.integer(fallback_fill_positions)
      }
      if (is.null(replace_positions)) {
        replace_positions <- integer()
      } else {
        if (
          !is.numeric(replace_positions) ||
            anyNA(replace_positions) ||
            any(!is.finite(replace_positions)) ||
            any(replace_positions != floor(replace_positions)) ||
            any(replace_positions < 1L) ||
            any(replace_positions > length(output_schema)) ||
            anyDuplicated(replace_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid Replace output positions")
        }
        replace_positions <- as.integer(replace_positions)
      }
      if (is.null(lookup_positions)) {
        lookup_positions <- integer()
      } else {
        if (
          !is.numeric(lookup_positions) ||
            anyNA(lookup_positions) ||
            any(!is.finite(lookup_positions)) ||
            any(lookup_positions != floor(lookup_positions)) ||
            any(lookup_positions < 1L) ||
            any(lookup_positions > length(output_schema)) ||
            anyDuplicated(lookup_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid lookup output positions")
        }
        lookup_positions <- as.integer(lookup_positions)
      }
      transformed_positions <- c(
        categorical_positions,
        by_example_positions,
        formula_positions,
        text_length_positions,
        text_transform_positions,
        numeric_transform_positions,
        min_max_scale_positions,
        dense_rank_positions,
        bin_positions,
        window_position,
        mark_duplicate_positions,
        conditional_position,
        datetime_format_positions,
        datetime_transform_positions,
        fill_missing_positions,
        fallback_fill_positions,
        replace_positions,
        lookup_positions,
        cast_positions
      )
      if (anyDuplicated(transformed_positions)) {
        abort("internal-error", "an R output cannot have more than one transformed-column mapping")
      }
      if (length(append_positions) > 0L && any(append_positions %in% transformed_positions)) {
        abort("internal-error", "an R appended output cannot also have a transformed-column mapping")
      }
      source_nullable <- vapply(seq_along(source_positions), function(index) {
        position <- source_positions[[index]]
        if (position == 0L) return(FALSE)
        value <- source_schema[[position]]$nullable
        if (length(value) != 1L || !is.logical(value) || is.na(value)) {
          abort("internal-error", "an R capture retained invalid nullability metadata")
        }
        value
      }, logical(1L), USE.NAMES = FALSE)

      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      mapped_source_ids <- vapply(seq_along(source_positions), function(index) {
        position <- source_positions[[index]]
        if (position == 0L) "" else source_schema[[position]]$id
      }, character(1L), USE.NAMES = FALSE)
      if (is.null(output_ids)) {
        output_ids <- mapped_source_ids
      } else {
        if (!is.character(output_ids) || length(output_ids) != length(output_schema) || anyNA(output_ids)) {
          abort("internal-error", "a derived R frame has invalid explicit output identities")
        }
        output_ids <- vapply(seq_along(output_ids), function(index) {
          bounded_utf8(output_ids[[index]], sprintf("output_ids[[%d]]", index), maximum_column_id_bytes)
        }, character(1L), USE.NAMES = FALSE)
        if (
          any(output_ids == "") ||
            anyDuplicated(output_ids) ||
            !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
        ) {
          abort("internal-error", "a derived R frame has invalid explicit output identities")
        }
        source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        for (index in seq_along(output_ids)) {
          existing_position <- match(output_ids[[index]], source_ids)
          if (!is.na(existing_position) && existing_position != source_positions[[index]]) {
            abort("internal-error", "a derived R frame remapped an existing column identity")
          }
        }
        for (index in seq_along(output_ids)) {
          source_position <- source_positions[[index]]
          source_id <- if (source_position == 0L) "" else source_ids[[source_position]]
          if (!identical(output_ids[[index]], source_id)) {
            if (index %in% categorical_positions) next
            if (index %in% append_positions) next
            prior_indices <- seq_len(index - 1L)
            if (
              length(prior_indices) == 0L ||
                !any(
                  source_positions[prior_indices] == source_position &
                    output_ids[prior_indices] == source_id
                )
            ) {
              abort("internal-error", "a derived R frame replaced a retained source identity")
            }
          }
        }
      }
      for (index in seq_along(output_schema)) {
        source_position <- source_positions[[index]]
        source_column <- if (source_position == 0L) NULL else source_schema[[source_position]]
        output_column <- output_schema[[index]]
        if (index %in% append_positions) {
          if (!is.null(source_column)) {
            if (!identical(output_ids[[index]], mapped_source_ids[[index]])) {
              abort("internal-error", "a derived R frame replaced a retained source identity")
            }
          } else if (!nzchar(output_ids[[index]])) {
            abort("internal-error", "a derived R frame appended an unidentified output")
          }
        } else if (index %in% categorical_positions) {
          output_values <- snapshot[[index]]
          if (
            !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              anyNA(output_values) ||
              length(output_values) != 0L && (min(output_values) < 0L || max(output_values) > 1L)
          ) {
            abort("internal-error", "a derived R frame has an invalid categorical output")
          }
        } else if (index %in% by_example_positions) {
          by_example_index <- match(index, by_example_positions)
          if (
            identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$semantics$kind, by_example_kinds[[by_example_index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid by-example output")
          }
        } else if (index %in% formula_positions) {
          formula_index <- match(index, formula_positions)
          formula_operand_positions <- formula_operand_source_positions[[formula_index]]
          formula_operand_columns <- lapply(
            formula_operand_positions,
            function(position) source_schema[[position]]
          )
          source_frame <- read_capture_frame(nullability_source, validated = TRUE)
          left_values <- source_frame[[source_positions[[index]]]]
          output_values <- snapshot[[index]]
          output_nan <- if (inherits(output_values, "integer64")) {
            rep.int(FALSE, storage_length(output_values))
          } else {
            is.nan(output_values)
          }
          output_infinite <- if (inherits(output_values, "integer64")) {
            rep.int(FALSE, storage_length(output_values))
          } else {
            is.infinite(output_values)
          }
          input_nan <- if (inherits(left_values, "integer64")) {
            rep.int(FALSE, storage_length(left_values))
          } else {
            is.nan(left_values)
          }
          input_infinite <- if (inherits(left_values, "integer64")) {
            rep.int(FALSE, storage_length(left_values))
          } else {
            is.infinite(left_values)
          }
          input_missing <- if (inherits(left_values, "integer64")) {
            integer64_missing_mask(left_values)
          } else {
            is.na(left_values) & !input_nan
          }
          for (formula_operand_position in formula_operand_positions) {
            right_values <- source_frame[[formula_operand_position]]
            right_nan <- if (inherits(right_values, "integer64")) {
              rep.int(FALSE, storage_length(right_values))
            } else {
              is.nan(right_values)
            }
            right_infinite <- if (inherits(right_values, "integer64")) {
              rep.int(FALSE, storage_length(right_values))
            } else {
              is.infinite(right_values)
            }
            input_nan <- input_nan | right_nan
            input_infinite <- input_infinite | right_infinite
            input_missing <- input_missing | if (inherits(right_values, "integer64")) {
              integer64_missing_mask(right_values)
            } else {
              is.na(right_values) & !right_nan
            }
          }
          output_missing <- if (inherits(output_values, "integer64")) {
            integer64_missing_mask(output_values)
          } else {
            is.na(output_values) & !output_nan
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              any(!vapply(
                formula_operand_columns,
                function(column) column$semantics$kind %in% c("integer", "double", "integer64"),
                logical(1L)
              )) ||
              !output_column$semantics$kind %in% c("integer", "double", "integer64") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              any(output_nan & !input_nan) ||
              any(output_infinite & !input_infinite) ||
              any(output_missing & !input_missing)
          ) {
            abort("internal-error", "a derived R frame has an invalid formula output")
          }
        } else if (index %in% expression_position) {
          output_values <- snapshot[[index]]
          if (!identical(output_column$semantics$kind, expression_output$kind) ||
              !is.null(attributes(output_values)) ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              (!expression_output$nullable && anyNA(output_values))) {
            abort("internal-error", "a derived R frame has an invalid expression output")
          }
        } else if (index %in% conditional_position) {
          output_values <- snapshot[[index]]
          if (!identical(output_column$semantics$kind, conditional_output$kind) ||
              !is.null(attributes(output_values)) ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              (!conditional_output$nullable && anyNA(output_values))) {
            abort("internal-error", "a derived R frame has an invalid conditional output")
          }
        } else if (index %in% mark_duplicate_positions) {
          output_values <- snapshot[[index]]
          if (
            !identical(output_column$semantics$kind, "logical") ||
              !is.logical(output_values) || !is.null(attributes(output_values)) ||
              anyNA(output_values) ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid mark-duplicate output")
          }
        } else if (index %in% bin_positions) {
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid bin output")
          }
        } else if (index %in% dense_rank_positions) {
          input_values <- read_capture_frame(nullability_source, validated = TRUE)[[source_positions[[index]]]]
          output_values <- snapshot[[index]]
          input_missing <- if (identical(source_column$semantics$kind, "integer64")) {
            integer64_missing_mask(input_values)
          } else {
            is.na(input_values)
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(unname(is.na(output_values)), unname(input_missing)) ||
              any(output_values[!input_missing] < 1L | output_values[!input_missing] > storage_length(output_values))
          ) {
            abort("internal-error", "a derived R frame has an invalid dense-rank output")
          }
        } else if (index %in% window_position) {
          if (
            identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              nested_kind(output_column$semantics) ||
              (identical(window_output$mode, "integer") && !identical(output_column$semantics$kind, "integer")) ||
              (identical(window_output$mode, "double") && !identical(output_column$semantics$kind, "double")) ||
              (identical(window_output$mode, "source") && (
                !identical(output_column$rawType, source_column$rawType) ||
                  !identical(output_column$type, source_column$type) ||
                  !identical(output_column$semantics, source_column$semantics)
              ))
          ) {
            abort("internal-error", "a derived R frame has an invalid window output")
          }
        } else if (index %in% text_length_positions) {
          if (
            !source_column$semantics$kind %in% c("character", "factor") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid text-length output")
          }
        } else if (index %in% text_transform_positions) {
          if (
            !source_column$semantics$kind %in% c("character", "factor") ||
              !identical(output_column$semantics$kind, "character")
          ) {
            abort("internal-error", "a derived R frame has an invalid text-transform output")
          }
        } else if (index %in% numeric_transform_positions) {
          expected_kind <- if (identical(source_column$semantics$kind, "integer64")) {
            "integer64"
          } else {
            "double"
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, expected_kind)
          ) {
            abort("internal-error", "a derived R frame has an invalid numeric-transform output")
          }
        } else if (index %in% min_max_scale_positions) {
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "double")
          ) {
            abort("internal-error", "a derived R frame has an invalid min-max scale output")
          }
        } else if (index %in% datetime_format_positions) {
          if (
            !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
              !identical(output_column$semantics$kind, "character")
          ) {
            abort("internal-error", "a derived R frame has an invalid datetime-format output")
          }
        } else if (index %in% datetime_transform_positions) {
          spec <- datetime_transform_specs[[match(index, datetime_transform_positions)]]
          source_column <- source_schema[[spec$sourcePosition]]
          semantics_aware <- function(semantics) {
            if (identical(semantics$kind, "clock_datetime")) return(identical(semantics$clock, "sys"))
            if (identical(semantics$kind, "datetime")) {
              timezone <- semantics$timezone
              return(!is.null(timezone) && nzchar(timezone[[1L]]))
            }
            FALSE
          }
          if (identical(spec$operation, "extractDatetimePart")) {
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !identical(output_column$semantics$kind, "integer")
            ) {
              abort("internal-error", "a derived R frame has an invalid datetime-part output")
            }
          } else if (identical(spec$operation, "truncateDatetime")) {
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !identical(output_column$semantics, source_column$semantics)
            ) {
              abort("internal-error", "a derived R frame has an invalid datetime-truncation output")
            }
          } else if (identical(spec$operation, "dateDiff")) {
            source_column2 <- source_schema[[spec$sourcePosition2]]
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !source_column2$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                semantics_aware(source_column$semantics) != semantics_aware(source_column2$semantics) ||
                !identical(output_column$semantics$kind, "double") ||
                identical(output_ids[[index]], mapped_source_ids[[index]])
            ) {
              abort("internal-error", "a derived R frame has an invalid date-difference output")
            }
          } else if (identical(spec$operation, "dateAdd")) {
            promoted <- identical(source_column$semantics$kind, "date") &&
              spec$parameter %in% c("hour", "minute", "second")
            expected <- if (promoted) {
              identical(output_column$semantics$kind, "datetime") &&
                identical(output_column$semantics$storageMode, "double") &&
                is.null(output_column$semantics$timezone)
            } else {
              identical(output_column$semantics, source_column$semantics)
            }
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !expected
            ) {
              abort("internal-error", "a derived R frame has an invalid date-add output")
            }
          } else {
            if (
              !source_column$semantics$kind %in% c("datetime", "clock_datetime") ||
                !identical(output_column$semantics$kind, "datetime") ||
                !identical(output_column$semantics$storageMode, "double") ||
                !identical(output_column$semantics$timezone, spec$timezone)
            ) {
              abort("internal-error", "a derived R frame has an invalid timezone-conversion output")
            }
          }
        } else if (index %in% cast_positions) {
          cast_index <- match(index, cast_positions)
          dtype <- cast_dtypes[[cast_index]]
          expected_kind <- switch(
            dtype,
            string = "character",
            integer = if (identical(source_column$semantics$kind, "integer64")) "integer64" else "integer",
            float = "double",
            boolean = "logical",
            date = "date",
            datetime = if (identical(source_column$semantics$kind, "clock_datetime")) "clock_datetime" else "datetime"
          )
          if (
            !identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$semantics$kind, expected_kind) ||
              (identical(expected_kind, "datetime") &&
                !identical(output_column$semantics$timezone, "UTC"))
          ) {
            abort("internal-error", "a derived R frame has an invalid cast output")
          }
        } else if (index %in% lookup_positions) {
          # A looked-up column takes its type from the lookup file, so only its new identity is checked.
          if (identical(output_ids[[index]], mapped_source_ids[[index]]) || nested_kind(output_column$semantics)) {
            abort("internal-error", "a derived R frame has an invalid lookup output")
          }
        } else if (index %in% c(fill_missing_positions, fallback_fill_positions, replace_positions)) {
          source_semantics <- source_column$semantics
          output_semantics <- output_column$semantics
          factor_semantics_match <- FALSE
          if (
            identical(source_semantics$kind, "factor") &&
              identical(output_semantics$kind, "factor")
          ) {
            source_levels <- source_semantics$levels
            output_levels <- output_semantics$levels
            source_without_levels <- source_semantics
            output_without_levels <- output_semantics
            source_without_levels$levels <- NULL
            output_without_levels$levels <- NULL
            factor_semantics_match <-
              identical(source_without_levels, output_without_levels) &&
                length(output_levels) >= length(source_levels) &&
                (
                  index %in% c(fallback_fill_positions, replace_positions) ||
                    length(output_levels) <= length(source_levels) + 1L
                ) &&
                identical(output_levels[seq_along(source_levels)], source_levels)
          }
          if (
            !identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              (!identical(output_semantics, source_semantics) && !factor_semantics_match)
          ) {
            abort("internal-error", "a derived R frame has an invalid fill-missing output")
          }
        } else {
          if (
            !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              !identical(output_column$semantics, source_column$semantics)
          ) {
            abort("internal-error", "a derived R frame changed retained column type metadata")
          }
        }
        output_schema[[index]]$id <- output_ids[[index]]
        output_schema[[index]]$nullable <- if (index %in% c(categorical_positions, mark_duplicate_positions)) {
          FALSE
        } else if (index %in% conditional_position) {
          conditional_output$nullable
        } else if (index %in% expression_position) {
          expression_output$nullable
        } else if (index %in% c(by_example_positions, dense_rank_positions)) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% formula_positions) {
          formula_index <- match(index, formula_positions)
          formula_operand_positions <- formula_operand_source_positions[[formula_index]]
          isTRUE(source_nullable[[index]]) ||
            any(vapply(
              formula_operand_positions,
              function(position) isTRUE(source_schema[[position]]$nullable),
              logical(1L)
            )) ||
            column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% fill_missing_positions) {
          FALSE
        } else if (index %in% fallback_fill_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% replace_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% lookup_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% cast_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% text_transform_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% numeric_transform_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% min_max_scale_positions) {
          TRUE
        } else if (index %in% datetime_format_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% datetime_transform_positions) {
          spec <- datetime_transform_specs[[match(index, datetime_transform_positions)]]
          nullable <- isTRUE(source_schema[[spec$sourcePosition]]$nullable)
          if (identical(spec$operation, "dateDiff")) {
            nullable <- nullable || isTRUE(source_schema[[spec$sourcePosition2]]$nullable)
          }
          nullable || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% bin_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% window_position) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% append_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else {
          source_nullable[[index]]
        }
      }
      inspected$descriptor$schema <- json_array(output_schema)

      old_id_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      new_id_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      if (new_id_bytes > old_id_bytes) {
        budget <- new_payload_budget(inspected$metadataBytes)
        spend_payload_budget(budget, new_id_bytes - old_id_bytes, "derived R column identities")
        inspected$metadataBytes <- budget$used
      }

      generated_key_ids <- plain_metadata_storage(inspected$descriptor$frameSemantics$keyColumnIds)
      if (length(generated_key_ids) != 0L) {
        key_positions <- match(generated_key_ids, generated_ids)
        if (anyNA(key_positions)) {
          abort("internal-error", "a derived R frame retained an invalid data.table key")
        }
        retained_key_ids <- output_ids[key_positions]
        old_key_bytes <- sum(vapply(generated_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
        new_key_bytes <- sum(vapply(retained_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
        if (new_key_bytes > old_key_bytes) {
          budget <- new_payload_budget(inspected$metadataBytes)
          spend_payload_budget(budget, new_key_bytes - old_key_bytes, "derived data.table key metadata")
          inspected$metadataBytes <- budget$used
        }
        inspected$descriptor$frameSemantics$keyColumnIds <- json_array(retained_key_ids)
      }
    }
    capture <- new.env(parent = emptyenv())
    capture$mode <- "isolated"
    capture$snapshot <- snapshot
    capture$sourceReader <- NULL
    capture$descriptor <- inspected$descriptor
    if (inherited_row_origins) {
      inherit_row_origins(capture, nullability_source)
    } else if (is.null(row_origins)) {
      set_sequential_row_origins(capture, row_count, row_identity_domain)
    } else {
      set_row_origins(capture, row_origins, row_identity_domain, row_count)
    }
    capture$metadataBytes <- inspected$metadataBytes
    capture$metrics <- metrics
    capture$sortCache <- new_sort_cache()
    finish_capture(capture)
  }

    datetime_days_from_civil <- function(year, month, day) {
      year <- year - (month <= 2)
      era <- floor(year / 400)
      yoe <- year - era * 400
      doy <- floor((153 * (month + ifelse(month > 2, -3, 9)) + 2) / 5) + day - 1
      doe <- yoe * 365 + floor(yoe / 4) - floor(yoe / 100) + doy
      era * 146097 + doe - 719468
    }

    datetime_civil_from_days <- function(days) {
      z <- floor(days) + 719468
      era <- floor(z / 146097)
      doe <- z - era * 146097
      yoe <- floor((doe - floor(doe / 1460) + floor(doe / 36524) - floor(doe / 146096)) / 365)
      year <- yoe + era * 400
      doy <- doe - (365 * yoe + floor(yoe / 4) - floor(yoe / 100))
      month_part <- floor((5 * doy + 2) / 153)
      day <- doy - floor((153 * month_part + 2) / 5) + 1
      month <- month_part + ifelse(month_part < 10, 3, -9)
      list(year = year + (month <= 2), month = month, day = day)
    }

    datetime_zone_offset <- function(seconds, timezone) {
      offset <- rep(NA_real_, length(seconds))
      present <- !is.na(seconds)
      if (!any(present)) return(offset)
      whole <- floor(seconds[present])
      parts <- base::as.POSIXlt(whole, origin = "1970-01-01", tz = timezone)
      local <- datetime_days_from_civil(parts$year + 1900, parts$mon + 1, parts$mday) * 86400 +
        parts$hour * 3600 + parts$min * 60 + floor(parts$sec)
      offset[present] <- local - whole
      offset
    }

    datetime_localize_wall <- function(wall, timezone) {
      result <- rep(NA_real_, length(wall))
      present <- !is.na(wall)
      if (!any(present)) return(result)
      values <- wall[present]
      whole <- floor(values)
      fraction <- values - whole
      offsets <- cbind(
        datetime_zone_offset(whole - 86400, timezone),
        datetime_zone_offset(whole, timezone),
        datetime_zone_offset(whole + 86400, timezone),
        datetime_zone_offset(whole - 21600, timezone),
        datetime_zone_offset(whole + 21600, timezone)
      )
      best <- rep(NA_real_, length(whole))
      for (index in seq_len(ncol(offsets))) {
        offset <- offsets[, index]
        instant <- whole - offset
        valid <- !is.na(offset) & !is.na(datetime_zone_offset(instant, timezone)) &
          datetime_zone_offset(instant, timezone) == offset
        better <- valid & (is.na(best) | instant < best)
        best[better] <- instant[better]
      }
      missing <- is.na(best)
      if (any(missing)) {
        best[missing] <- whole[missing] - datetime_zone_offset(whole[missing] - 2 * 86400, timezone)
      }
      result[present] <- best + fraction
      result
    }

    datetime_clock_precision <- function(value) {
      base::switch(
        base::as.character(base::attr(value, "precision", exact = TRUE)),
        `8` = "millisecond",
        `9` = "microsecond",
        `10` = "nanosecond",
        base::stop("Open Wrangler datetime requires a supported clock precision", call. = FALSE)
      )
    }

    datetime_clock_scale <- function(value) {
      base::switch(
        base::as.character(base::attr(value, "precision", exact = TRUE)),
        `8` = 1000,
        `9` = 1e6,
        `10` = 1e9,
        base::stop("Open Wrangler datetime requires a supported clock precision", call. = FALSE)
      )
    }

    datetime_clock_subsecond <- function(ymd, precision) {
      base::switch(
        precision,
        millisecond = clock::get_millisecond(ymd),
        microsecond = clock::get_microsecond(ymd),
        nanosecond = clock::get_nanosecond(ymd)
      )
    }

    datetime_clock_parse <- function(text, precision, sys) {
      parsed <- clock::naive_time_parse(text, format = "%Y-%m-%dT%H:%M:%S", precision = precision)
      if (isTRUE(sys)) clock::as_sys_time(parsed) else parsed
    }

    datetime_fields <- function(seconds) {
      whole <- floor(seconds)
      fraction <- seconds - whole
      day <- floor(whole / 86400)
      clock_second <- whole - day * 86400
      civil <- datetime_civil_from_days(day)
      hour <- floor(clock_second / 3600)
      minute <- floor((clock_second - hour * 3600) / 60)
      list(
        day = day,
        year = civil$year,
        month = civil$month,
        mday = civil$day,
        hour = hour,
        minute = minute,
        second = clock_second - minute * 60 - hour * 3600,
        fraction = fraction
      )
    }

    datetime_part_clock_values <- function(value, part) {
      missing <- vctrs::vec_detect_missing(value)
      if (all(missing)) return(rep.int(NA_integer_, length(missing)))
      ymd <- clock::as_year_month_day(value)
      if (part %in% c("week", "weekday")) {
        iso <- clock::as_iso_year_week_day(value)
        result <- if (part == "week") clock::get_week(iso) else clock::get_day(iso)
      } else {
        result <- switch(
          part,
          year = clock::get_year(ymd),
          quarter = (clock::get_month(ymd) - 1) %/% 3 + 1,
          month = clock::get_month(ymd),
          day = clock::get_day(ymd),
          hour = clock::get_hour(ymd),
          minute = clock::get_minute(ymd),
          second = clock::get_second(ymd),
          stop("Open Wrangler Extract datetime part received an unknown part", call. = FALSE)
        )
      }
      result <- as.integer(result)
      result[missing] <- NA_integer_
      result
    }

    datetime_part_standard_values <- function(value, part) {
      if (inherits(value, "Date")) {
        seconds <- as.double(unclass(value)) * 86400
      } else if (inherits(value, "POSIXct")) {
        seconds <- as.double(unclass(value))
        timezone <- attr(value, "tzone", exact = TRUE)
        if (!is.null(timezone) && nzchar(timezone[[1L]])) {
          seconds <- seconds + datetime_zone_offset(floor(seconds), timezone[[1L]])
        }
      } else {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      missing <- is.na(seconds)
      result <- rep.int(NA_integer_, length(seconds))
      if (all(missing)) return(result)
      fields <- datetime_fields(seconds[!missing])
      weekday <- as.integer((fields$day + 3) %% 7 + 1)
      varies <- switch(
        part,
        year = as.integer(fields$year),
        quarter = as.integer(floor((fields$month - 1) / 3) + 1),
        month = as.integer(fields$month),
        day = as.integer(fields$mday),
        weekday = weekday,
        week = {
          thursday <- fields$day - (weekday - 4)
          iso_year <- datetime_civil_from_days(thursday)$year
          first <- datetime_days_from_civil(iso_year, 1, 1)
          as.integer(floor((thursday - first) / 7) + 1)
        },
        hour = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(fields$hour),
        minute = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(fields$minute),
        second = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(floor(fields$second)),
        stop("Open Wrangler Extract datetime part received an unknown part", call. = FALSE)
      )
      result[!missing] <- varies
      result
    }

    datetime_part_values <- function(value, part) {
      if (inherits(value, "clock_time_point")) {
        datetime_part_clock_values(value, part)
      } else {
        datetime_part_standard_values(value, part)
      }
    }

    truncate_datetime_clock_values <- function(value, part) {
      if (!part %in% c("year", "month", "week", "day", "hour", "minute")) {
        stop("Open Wrangler Truncate datetime received an unknown part", call. = FALSE)
      }
      missing <- vctrs::vec_detect_missing(value)
      precision <- datetime_clock_precision(value)
      sys <- identical(attr(value, "clock", exact = TRUE), 0L)
      ymd <- clock::as_year_month_day(value)
      year <- clock::get_year(ymd)
      month <- clock::get_month(ymd)
      day <- clock::get_day(ymd)
      hour <- clock::get_hour(ymd)
      minute <- clock::get_minute(ymd)
      if (part == "week") {
        iso <- clock::as_iso_year_week_day(value)
        civil <- datetime_civil_from_days(
          datetime_days_from_civil(year, month, day) - (clock::get_day(iso) - 1)
        )
        year <- civil$year
        month <- civil$month
        day <- civil$day
      }
      if (part %in% c("year", "month", "week", "day")) {
        if (part == "year") {
          month <- rep.int(1, length(month))
          day <- rep.int(1, length(day))
        }
        if (part == "month") day <- rep.int(1, length(day))
        hour <- rep.int(0, length(hour))
        minute <- rep.int(0, length(minute))
      } else if (part == "hour") {
        minute <- rep.int(0, length(minute))
      }
      text <- ifelse(
        missing,
        NA_character_,
        sprintf("%04.0f-%02.0f-%02.0fT%02.0f:%02.0f:00", year, month, day, hour, minute)
      )
      datetime_clock_parse(text, precision, sys)
    }

    truncate_datetime_standard_values <- function(value, part) {
      if (!part %in% c("year", "month", "week", "day", "hour", "minute")) {
        stop("Open Wrangler Truncate datetime received an unknown part", call. = FALSE)
      }
      if (inherits(value, "Date")) {
        if (part %in% c("hour", "minute")) return(value)
        fields <- datetime_fields(as.double(unclass(value)) * 86400)
        target <- if (part == "year") {
          datetime_days_from_civil(fields$year, 1, 1)
        } else if (part == "month") {
          datetime_days_from_civil(fields$year, fields$month, 1)
        } else if (part == "week") {
          fields$day - ((fields$day + 3) %% 7)
        } else {
          fields$day
        }
        return(structure(as.double(target), class = "Date"))
      }
      if (!inherits(value, "POSIXct")) {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      seconds <- as.double(unclass(value))
      timezone <- attr(value, "tzone", exact = TRUE)
      aware <- !is.null(timezone) && nzchar(timezone[[1L]])
      wall <- if (aware) seconds + datetime_zone_offset(floor(seconds), timezone[[1L]]) else seconds
      missing <- is.na(wall)
      result <- rep.int(NA_real_, length(wall))
      if (any(!missing)) {
        fields <- datetime_fields(wall[!missing])
        target_day <- if (part == "year") {
          datetime_days_from_civil(fields$year, 1, 1)
        } else if (part == "month") {
          datetime_days_from_civil(fields$year, fields$month, 1)
        } else if (part == "week") {
          fields$day - ((fields$day + 3) %% 7)
        } else {
          fields$day
        }
        hour <- if (part %in% c("year", "month", "week", "day")) rep.int(0, length(fields$day)) else fields$hour
        minute <- if (part %in% c("year", "month", "week", "day", "hour")) rep.int(0, length(fields$day)) else fields$minute
        target_wall <- target_day * 86400 + hour * 3600 + minute * 60
        result[!missing] <- if (aware) datetime_localize_wall(target_wall, timezone[[1L]]) else target_wall
      }
      output <- structure(result, class = c("POSIXct", "POSIXt"))
      if (!is.null(timezone)) attr(output, "tzone") <- timezone
      output
    }

    truncate_datetime_values <- function(value, part) {
      if (inherits(value, "clock_time_point")) truncate_datetime_clock_values(value, part)
      else truncate_datetime_standard_values(value, part)
    }

    datetime_add_clock_values <- function(value, amount, unit) {
      if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
        stop("Open Wrangler Add to date received an unknown unit", call. = FALSE)
      }
      missing <- vctrs::vec_detect_missing(value)
      precision <- datetime_clock_precision(value)
      sys <- identical(attr(value, "clock", exact = TRUE), 0L)
      if (unit %in% c("hour", "minute", "second")) {
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        return(value + clock::duration_seconds(amount * multiplier))
      }
      ymd <- clock::as_year_month_day(value)
      year <- clock::get_year(ymd)
      month <- clock::get_month(ymd)
      day <- clock::get_day(ymd)
      hour <- clock::get_hour(ymd)
      minute <- clock::get_minute(ymd)
      second <- clock::get_second(ymd)
      subsecond <- datetime_clock_subsecond(ymd, precision)
      if (unit %in% c("year", "quarter", "month")) {
        month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
        total <- year * 12 + (month - 1) + month_delta
        new_year <- floor(total / 12)
        new_month <- total - new_year * 12 + 1
        days_in_month <- datetime_days_from_civil(new_year, new_month + 1, 1) -
          datetime_days_from_civil(new_year, new_month, 1)
        year <- new_year
        month <- new_month
        day <- pmin(day, days_in_month)
      } else {
        day_delta <- amount * switch(unit, week = 7, day = 1)
        civil <- datetime_civil_from_days(datetime_days_from_civil(year, month, day) + day_delta)
        year <- civil$year
        month <- civil$month
        day <- civil$day
      }
      digits <- switch(precision, millisecond = 3, microsecond = 6, nanosecond = 9)
      fraction <- sprintf(paste0("%0", digits, ".0f"), subsecond)
      text <- ifelse(
        missing,
        NA_character_,
        sprintf("%04.0f-%02.0f-%02.0fT%02.0f:%02.0f:%02.0f.%s", year, month, day, hour, minute, second, fraction)
      )
      datetime_clock_parse(text, precision, sys)
    }

    datetime_add_standard_values <- function(value, amount, unit) {
      if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
        stop("Open Wrangler Add to date received an unknown unit", call. = FALSE)
      }
      shift_month <- function(year, month, day, delta) {
        total <- year * 12 + (month - 1) + delta
        new_year <- floor(total / 12)
        new_month <- total - new_year * 12 + 1
        days_in_month <- datetime_days_from_civil(new_year, new_month + 1, 1) -
          datetime_days_from_civil(new_year, new_month, 1)
        datetime_days_from_civil(new_year, new_month, pmin(day, days_in_month))
      }
      if (inherits(value, "Date")) {
        days <- as.double(unclass(value))
        if (unit %in% c("year", "quarter", "month", "week", "day")) {
          if (unit %in% c("week", "day")) {
            target <- days + amount * if (unit == "week") 7 else 1
          } else {
            fields <- datetime_fields(days * 86400)
            month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
            target <- shift_month(fields$year, fields$month, fields$mday, month_delta)
          }
          return(structure(as.double(target), class = "Date"))
        }
        if (any(!is.na(days) & days != floor(days))) {
          stop("Open Wrangler datetime cannot use a fractional Date", call. = FALSE)
        }
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        return(structure(days * 86400 + amount * multiplier, class = c("POSIXct", "POSIXt")))
      }
      if (!inherits(value, "POSIXct")) {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      seconds <- as.double(unclass(value))
      timezone <- attr(value, "tzone", exact = TRUE)
      aware <- !is.null(timezone) && nzchar(timezone[[1L]])
      if (unit %in% c("hour", "minute", "second")) {
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        output <- structure(seconds + amount * multiplier, class = c("POSIXct", "POSIXt"))
        if (!is.null(timezone)) attr(output, "tzone") <- timezone
        return(output)
      }
      wall <- if (aware) seconds + datetime_zone_offset(floor(seconds), timezone[[1L]]) else seconds
      missing <- is.na(wall)
      result <- rep.int(NA_real_, length(wall))
      if (any(!missing)) {
        fields <- datetime_fields(wall[!missing])
        if (unit %in% c("year", "quarter", "month")) {
          month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
          target_day <- shift_month(fields$year, fields$month, fields$mday, month_delta)
        } else {
          target_day <- fields$day + amount * if (unit == "week") 7 else 1
        }
        target_wall <- target_day * 86400 + fields$hour * 3600 + fields$minute * 60 +
          fields$second + fields$fraction
        result[!missing] <- if (aware) datetime_localize_wall(target_wall, timezone[[1L]]) else target_wall
      }
      output <- structure(result, class = c("POSIXct", "POSIXt"))
      if (!is.null(timezone)) attr(output, "tzone") <- timezone
      output
    }

    datetime_add_values <- function(value, amount, unit) {
      if (inherits(value, "clock_time_point")) datetime_add_clock_values(value, amount, unit)
      else datetime_add_standard_values(value, amount, unit)
    }

    datetime_diff_values <- function(start, end, unit) {
      if (!unit %in% c("day", "hour", "second")) {
        stop("Open Wrangler Date difference requires day, hour, or second", call. = FALSE)
      }
      aware_of <- function(value) {
        if (inherits(value, "clock_time_point")) return(identical(attr(value, "clock", exact = TRUE), 0L))
        if (inherits(value, "POSIXct")) {
          timezone <- attr(value, "tzone", exact = TRUE)
          return(!is.null(timezone) && nzchar(timezone[[1L]]))
        }
        FALSE
      }
      if (aware_of(start) != aware_of(end)) {
        stop(
          "Date difference requires columns with matching timezone awareness; date and naive values cannot mix with timezone-aware datetimes.",
          call. = FALSE
        )
      }
      missing <- (if (inherits(start, "clock_time_point")) vctrs::vec_detect_missing(start) else is.na(start)) |
        (if (inherits(end, "clock_time_point")) vctrs::vec_detect_missing(end) else is.na(end))
      if (inherits(start, "clock_time_point") && inherits(end, "clock_time_point")) {
        first <- clock::time_point_cast(start, "nanosecond")
        second <- clock::time_point_cast(end, "nanosecond")
        delta <- as.double(clock::as_duration(second) - clock::as_duration(first)) / 1e9
      } else {
        seconds_of <- function(value) {
          if (inherits(value, "Date")) return(as.double(unclass(value)) * 86400)
          if (inherits(value, "POSIXct")) return(as.double(unclass(value)))
          if (inherits(value, "clock_time_point")) {
            return(as.double(clock::as_duration(value)) / datetime_clock_scale(value))
          }
          stop("Open Wrangler Date difference requires Date, POSIXct, or clock columns", call. = FALSE)
        }
        delta <- seconds_of(end) - seconds_of(start)
      }
      divisor <- switch(unit, day = 86400, hour = 3600, second = 1)
      result <- delta / divisor
      result[missing] <- NA_real_
      result
    }

    convert_timezone_values <- function(value, timezone) {
      if (inherits(value, "Date")) stop("Timezone conversion requires a datetime column.", call. = FALSE)
      if (inherits(value, "POSIXct")) {
        seconds <- as.double(unclass(value))
      } else if (inherits(value, "clock_time_point")) {
        seconds <- as.double(clock::as_duration(value)) / datetime_clock_scale(value)
      } else {
        stop("Timezone conversion requires a datetime column.", call. = FALSE)
      }
      structure(seconds, class = c("POSIXct", "POSIXt"), tzone = timezone)
    }

  }), envir = envir)
  invisible(NULL)
}
