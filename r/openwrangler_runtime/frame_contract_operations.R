# Nested, row, find/replace, lookup, append/join, and page materialization helpers for frame_contract.R.
openwrangler_r_frame_contract_operations_attach <- function(envir) {
  eval(quote({
  validate_native_text_attributes <- function(value, label, allow_asis = FALSE, budget) {
    nested <- attributes(value)
    if (is.null(nested)) return(invisible(NULL))
    if (
      !isTRUE(allow_asis) ||
        !identical(names(nested), "class") ||
        !identical(plain_metadata_storage(nested$class), "AsIs") ||
        !is.null(attributes(nested$class))
    ) {
      abort("invalid-view-query", sprintf("%s has unsupported nested attributes", label))
    }
    spend_operation_output_budget(
      budget,
      character_vector_slot_bytes + nchar("AsIs", type = "bytes"),
      label
    )
    invisible(NULL)
  }


  charge_native_text <- function(
    values,
    label,
    maximum_bytes = maximum_text_bytes,
    charge_slots = TRUE,
    budget,
    native_values = FALSE
  ) {
    if (!is.character(values)) {
      abort("invalid-view-query", sprintf("%s must be text", label))
    }
    plain <- plain_metadata_storage(values)
    if (isTRUE(charge_slots)) {
      spend_operation_output_budget(
        budget,
        as.double(storage_length(plain)) * character_vector_slot_bytes,
        label
      )
    }
    for (index in seq_along(plain)) {
      item <- .subset2(plain, index)
      if (is.na(item)) next
      item <- bounded_utf8(item, sprintf("%s %d", label, index), maximum_bytes)
      bytes <- nchar(item, type = "bytes")
      if (isTRUE(native_values)) bytes <- native_vector_header_bytes + 8 * ceiling((bytes + 1) / 8)
      spend_operation_output_budget(budget, bytes, label)
    }
    invisible(NULL)
  }


  validate_native_atomic_values <- function(column, semantics) {
    kind <- semantics$kind
    if (identical(kind, "clock_datetime")) return(clock_validate(column, "native timestamp"))
    if (identical(kind, "factor")) {
      codes <- unclass(column)
      if (any(!is.na(codes) & (codes < 1L | codes > length(semantics$levels)))) abort("invalid-factor", "a native factor contains an invalid code")
    } else if (kind %in% c("date", "datetime", "difftime")) {
      storage <- unclass(column)
      if (any(is.nan(storage)) || any(!is.na(storage) & !is.finite(storage))) abort("invalid-view-query", "a native column contains non-finite classed values")
      if (identical(kind, "date") && any(!is.na(storage) & storage != floor(storage))) abort("invalid-view-query", "a native column contains a fractional Date")
    }
    invisible(NULL)
  }

  charge_native_column <- function(column, semantics, position, budget, nested_value = FALSE, values_accepted = FALSE) {
    charge_text <- function(...) charge_native_text(..., budget = budget, native_values = nested_value)
    validate_nested_metadata <- function(...) validate_native_text_attributes(..., budget = budget)
    # Native vector headers are distinct from encoded cell envelopes. NULL is
    # the shared singleton and is charged only by its containing pointer slot.
    if (isTRUE(nested_value)) spend_operation_output_budget(budget, native_vector_header_bytes, "native nested vector header")
    kind <- semantics$kind
    if (!nested_kind(semantics) && !values_accepted) validate_native_atomic_values(column, semantics)
    if (isTRUE(nested_value)) {
      for (attribute in attributes(column)) {
        spend_operation_output_budget(budget, native_vector_header_bytes + as.double(storage_length(attribute)) * character_vector_slot_bytes, "native nested attributes")
      }
    }
    raw_classes <- attr(column, "class", exact = TRUE)
    if (!is.null(raw_classes)) {
      validate_nested_metadata(raw_classes, sprintf("custom-code column %d classes", position), TRUE)
      charge_text(
        raw_classes,
        sprintf("custom-code column %d classes", position),
        maximum_name_bytes
      )
    }
    element_bytes <- if (identical(kind, "clock_datetime")) 16 else if (kind %in% c("logical", "integer", "factor")) 4 else 8
    if (identical(kind, "clock_datetime")) spend_operation_output_budget(budget, 3 * native_vector_header_bytes + 16, "native timestamp fields")
    # Only nested values count against the budget. Top-level flat columns are validated without a size charge, as
    # source columns are.
    if (isTRUE(nested_value)) {
      spend_operation_output_budget(budget, 8 * ceiling(as.double(storage_length(column)) * element_bytes / 8), sprintf("custom-code column %d", position))
    }
    validate_flat_text <- function(values, label, maximum_bytes = maximum_text_bytes) {
      invisible(bounded_utf8_column(
        values,
        function(item, index) bounded_utf8(item, sprintf("%s %d", label, index), maximum_bytes),
        maximum_bytes
      ))
    }

    element_names <- attr(column, "names", exact = TRUE)
    if (!is.null(element_names)) {
      if (isTRUE(nested_value)) {
        charge_text(element_names, sprintf("custom-code column %d names", position), maximum_name_bytes)
      } else {
        validate_flat_text(element_names, sprintf("custom-code column %d names", position))
      }
    }
    if (nested_kind(semantics)) {
      representative <- NULL
      representative_bytes <- 0
      for (index in seq_len(storage_length(column))) {
        value <- .subset2(column, index)
        if (is.null(value)) next
        if (!is.null(representative) && !is.list(value) &&
            same_native_atomic_metadata(value, representative)) {
          validate_native_atomic_values(value, semantics$element)
          width <- if (typeof(value) %in% c("integer", "logical")) 4 else 8
          payload_delta <- 8 * (ceiling(as.double(storage_length(value)) * width / 8) - ceiling(as.double(storage_length(representative)) * width / 8))
          spend_operation_output_budget(budget, representative_bytes + payload_delta, "native repeated atomic cell")
          next
        }
        prototype <- nested_cell_prototype(value, "nested source cell", FALSE)
        match_nested_prototype(prototype, semantics, "nested source cell")
        if (identical(kind, "struct")) {
          spend_operation_output_budget(budget, 2 * native_vector_header_bytes + as.double(storage_length(value)) * character_vector_slot_bytes, "record and names headers and pointers")
          charge_text(names(value), "record field names", maximum_name_bytes)
          for (field in semantics$fields) charge_native_column(.subset2(value, field$name), field$semantics, position, budget, TRUE)
        } else if (is.list(value)) {
          # The prototype validator admitted only an untyped empty list here.
          # It has no scalar attributes or values, even in a typed column.
          spend_operation_output_budget(budget, native_vector_header_bytes * if (is.null(names(value))) 1L else 2L, "untyped empty vector and names headers")
        } else if (!is.null(semantics$element)) {
          if (!is.character(value)) {
            cell_budget <- new_payload_budget()
            charge_native_column(value, semantics$element, position, cell_budget, TRUE)
            spend_operation_output_budget(budget, cell_budget$used, "native atomic cell")
            # Cache only metadata and fixed-width payload accounting. Every
            # occurrence is charged, including aliased native child vectors.
            representative <- value
            representative_bytes <- cell_budget$used
          } else charge_native_column(value, semantics$element, position, budget, TRUE)
        } else {
          spend_operation_output_budget(budget, native_vector_header_bytes, "untyped empty vector header")
        }
      }
    } else if (identical(kind, "character")) {
      if (isTRUE(nested_value)) {
        charge_text(column, sprintf("custom-code column %d values", position), charge_slots = FALSE)
      } else if (!values_accepted) {
        validate_flat_text(column, sprintf("custom-code column %d values", position))
      }
    } else if (identical(kind, "factor")) {
      validate_nested_metadata(
        attr(column, "levels", exact = TRUE),
        sprintf("custom-code column %d factor levels", position),
        TRUE
      )
      charge_text(
        attr(column, "levels", exact = TRUE),
        sprintf("custom-code column %d factor levels", position)
      )
    } else if (kind %in% c("date", "datetime", "difftime")) {
      if (identical(kind, "datetime") && !is.null(attr(column, "tzone", exact = TRUE))) {
        validate_nested_metadata(
          attr(column, "tzone", exact = TRUE),
          sprintf("custom-code column %d timezone", position),
          TRUE
        )
        charge_text(
          attr(column, "tzone", exact = TRUE),
          sprintf("custom-code column %d timezone", position),
          maximum_name_bytes
        )
      }
      if (identical(kind, "difftime")) {
        validate_nested_metadata(
          attr(column, "units", exact = TRUE),
          sprintf("custom-code column %d duration units", position),
          TRUE
        )
        charge_text(
          attr(column, "units", exact = TRUE),
          sprintf("custom-code column %d duration units", position),
          maximum_name_bytes
        )
      }
    }
  }

  preflight_nested_source_columns <- function(value, expected_schema = NULL) {
    column_count <- storage_length(value)
    whole_number(column_count, "column count", maximum_columns)
    schema <- vector("list", column_count)
    metadata_budget <- new_payload_budget()
    copy_budget <- new_payload_budget()
    for (position in seq_len(column_count)) {
      column <- .subset2(value, position)
      if (!is.list(column)) next
      expected <- if (!is.null(expected_schema) && position <= length(expected_schema)) .subset2(expected_schema, position)$semantics else NULL
      semantics <- column_semantics(column, sprintf("column %d", position), metadata_budget, FALSE, expected)
      if (!identical(semantics$kind, "clock_datetime")) charge_native_column(column, semantics, position, copy_budget, TRUE)
      schema[[position]] <- list(semantics = semantics)
    }
    schema
  }

  validate_custom_code_output_budget <- function(frame, descriptor, validated_columns) {
    schema <- plain_metadata_storage(descriptor$schema)
    row_count <- as.double(descriptor$shape$rows)
    budget <- new_payload_budget()

    validate_nested_metadata <- function(...) validate_native_text_attributes(..., budget = budget)
    charge_text <- function(...) charge_native_text(..., budget = budget)

    spend_operation_output_budget(
      budget,
      metadata_base_bytes + as.double(length(schema)) * column_fixed_bytes,
      "custom-code frame metadata"
    )
    validate_nested_metadata(attr(frame, "names", exact = TRUE), "custom-code column names", TRUE)
    charge_text(
      vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE),
      "custom-code column names",
      maximum_name_bytes
    )
    charge_text(
      plain_metadata_storage(descriptor$frameSemantics$classes),
      "custom-code frame classes",
      maximum_name_bytes
    )
    if (identical(descriptor$dataframeFlavor, "r.data.table")) {
      validate_nested_metadata(attr(frame, "sorted", exact = TRUE), "custom-code data.table key", TRUE)
      charge_text(
        data_table_key_names(frame),
        "custom-code data.table key",
        maximum_name_bytes
      )
    }

    raw_frame_row_names <- attr(frame, "row.names", exact = TRUE)
    validate_nested_metadata(raw_frame_row_names, "custom-code row names")
    frame_row_names <- tryCatch(
      .row_names_info(frame, type = 0L),
      error = function(error) error
    )
    if (
      inherits(frame_row_names, "error") ||
        (!is.integer(frame_row_names) && !is.character(frame_row_names))
    ) {
      abort("invalid-view-query", "custom-code row names are malformed")
    }
    validate_nested_metadata(frame_row_names, "custom-code canonical row names")
    if (is.character(frame_row_names)) {
      bounded_utf8_column(frame_row_names, function(item, index) {
        bounded_utf8(item, sprintf("custom-code row names %d", index), maximum_name_bytes)
      }, maximum_name_bytes)
    }


    for (position in seq_along(schema)) {
      nested <- nested_kind(schema[[position]]$semantics)
      charge_native_column(.subset2(frame, position), schema[[position]]$semantics, position, budget, nested,
        values_accepted = !nested && !is.null(.subset2(validated_columns, position)))
    }
    invisible(NULL)
  }

  preflight_custom_code_output_storage <- function(frame) {
    raw_row_names <- attr(frame, "row.names", exact = TRUE)
    if (!is.integer(raw_row_names) && !is.character(raw_row_names)) {
      abort("unsupported-frame", "the dataframe has malformed row names")
    }
    if (!is.null(attributes(raw_row_names))) {
      abort("unsupported-frame", "the dataframe row names have unsupported nested attributes")
    }
    canonical_row_names <- tryCatch(
      .row_names_info(frame, type = 0L),
      error = function(error) error
    )
    if (
      inherits(canonical_row_names, "error") ||
        (!is.integer(canonical_row_names) && !is.character(canonical_row_names)) ||
        !is.null(attributes(canonical_row_names))
    ) {
      abort("unsupported-frame", "the dataframe has malformed row names")
    }
    row_names <- plain_metadata_storage(canonical_row_names)
    compact <- is.integer(row_names) &&
      length(row_names) == 2L &&
      is.na(.subset2(row_names, 1L))
    if (compact) {
      terminal <- .subset2(row_names, 2L)
      if (is.na(terminal)) {
        abort("unsupported-frame", "the dataframe has malformed row names")
      }
      row_count <- abs(as.double(terminal))
    } else {
      row_count <- as.double(length(row_names))
    }
    if (!is.finite(row_count) || row_count != floor(row_count) || row_count > maximum_rows) {
      abort("unsupported-frame", "the dataframe has malformed row names")
    }
    validate_frame_structure(frame)
    invisible(NULL)
  }

  capture_custom_code_result <- function(value, source_capture, step_id) {
    validate_capture(source_capture)
    step_id <- bounded_utf8(step_id, "custom-code step identity", maximum_step_id_bytes)
    if (identical(step_id, "")) {
      abort("invalid-view-query", "custom-code step identity must not be empty")
    }
    if (!is.data.frame(value)) {
      abort("invalid-view-query", "Custom Code must assign an R dataframe to result")
    }

    normalized <- normalize_supported_frame(value)
    preflight_custom_code_output_storage(normalized)
    preflight_metrics <- new_capture_metrics()
    preflight <- inspect_frame(
      normalized,
      conservative_nullable = FALSE,
      validate_values = FALSE,
      metrics = preflight_metrics
    )
    if (preflight$descriptor$shape$columns < 1L) {
      abort("invalid-view-query", "Custom Code must return at least one column")
    }

    # Each output column keeps the identity of the first unmatched source column with its name.
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    source_names <- vapply(source_schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    output_names <- vapply(plain_metadata_storage(preflight$descriptor$schema), `[[`, character(1L), "name", USE.NAMES = FALSE)
    consumed <- logical(length(source_schema))
    matched_sources <- vapply(output_names, function(name) {
      matches <- which(!consumed & source_names == name)
      if (length(matches) == 0L) return(NA_integer_)
      consumed[[matches[[1L]]]] <<- TRUE
      matches[[1L]]
    }, integer(1L), USE.NAMES = FALSE)
    # A column identical to its source column holds only values the session already accepted, so neither the output
    # checks nor the capture scan its values again. The immutable snapshot is compared, never the copy the code received.
    source_frame <- if (identical(source_capture$mode, "isolated")) source_capture$snapshot
    validated_columns <- lapply(seq_along(output_names), function(position) {
      matched <- matched_sources[[position]]
      if (!is.null(source_frame) && !is.na(matched) &&
          identical(.subset2(normalized, position), .subset2(source_frame, matched), num.eq = FALSE, single.NA = FALSE)) {
        .subset2(source_frame, matched)
      }
    })
    validate_custom_code_output_budget(normalized, preflight$descriptor, validated_columns)

    captured <- capture_frame(normalized, preserve_data_table_element_names = TRUE, validated_columns = validated_columns)
    if (!identical(captured$descriptor, preflight$descriptor)) {
      abort("internal-error", "Custom Code output changed while it was captured")
    }

    output_schema <- plain_metadata_storage(captured$descriptor$schema)
    if (any(output_names == "")) {
      abort("invalid-view-query", "Custom Code must return non-empty column names")
    }
    if (any(vapply(output_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }

    created_ordinal <- 0L
    output_ids <- vapply(seq_along(output_schema), function(position) {
      matched <- matched_sources[[position]]
      if (!is.na(matched)) return(source_ids[[matched]])
      result <- bounded_utf8(
        paste0("c:step:", step_id, ":", created_ordinal),
        sprintf("custom-code output identity %d", position),
        maximum_column_id_bytes
      )
      created_ordinal <<- created_ordinal + 1L
      result
    }, character(1L), USE.NAMES = FALSE)
    if (
      anyDuplicated(output_ids) ||
        !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
    ) {
      abort("internal-error", "Custom Code produced conflicting output identities")
    }

    generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    for (position in seq_along(output_schema)) {
      output_schema[[position]]$id <- output_ids[[position]]
      output_schema[[position]]$position <- position - 1L
    }
    descriptor <- captured$descriptor
    descriptor$schema <- json_array(output_schema)
    generated_key_ids <- plain_metadata_storage(descriptor$frameSemantics$keyColumnIds)
    if (length(generated_key_ids) != 0L) {
      key_positions <- match(generated_key_ids, generated_ids)
      if (anyNA(key_positions)) {
        abort("internal-error", "Custom Code returned invalid data.table key metadata")
      }
      descriptor$frameSemantics$keyColumnIds <- json_array(output_ids[key_positions])
    }

    metadata_bytes <- captured$metadataBytes
    old_identity_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_identity_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    old_key_bytes <- sum(vapply(generated_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_key_ids <- plain_metadata_storage(descriptor$frameSemantics$keyColumnIds)
    new_key_bytes <- sum(vapply(new_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    additional_bytes <- max(0, new_identity_bytes - old_identity_bytes) + max(0, new_key_bytes - old_key_bytes)
    if (additional_bytes != 0) {
      metadata_budget <- new_payload_budget(metadata_bytes)
      spend_payload_budget(metadata_budget, additional_bytes, "custom-code output identities")
      metadata_bytes <- metadata_budget$used
    }

    output_rows <- as.double(descriptor$shape$rows)
    source_domain <- as.double(source_capture$rowIdentityDomain)
    row_identity_domain <- source_domain + output_rows
    if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
      abort(
        "operation-output-too-large",
        sprintf("Custom Code cannot expand the R row-identity domain beyond %s rows", format(maximum_rows))
      )
    }
    result <- new.env(parent = emptyenv())
    result$mode <- "isolated"
    result$snapshot <- captured$snapshot
    result$sourceReader <- NULL
    result$descriptor <- descriptor
    set_sequential_row_origins(result, output_rows, row_identity_domain, source_domain)
    result$metadataBytes <- metadata_bytes
    result$metrics <- captured$metrics
    result$sortCache <- new_sort_cache()
    finish_capture(result)
  }

  nested_scalar_vector <- function(semantics, count) {
    result <- switch(semantics$storageMode,
      logical = rep.int(NA, count), integer = rep.int(NA_integer_, count),
      double = rep.int(NA_real_, count), character = rep.int(NA_character_, count))
    if (identical(semantics$kind, "integer64")) {
      result[] <- unclass(integer64_missing(ensure_integer64_bindings()))[[1L]]
    }
    if (semantics$kind %in% c("factor", "date", "datetime", "difftime", "integer64")) {
      attr(result, "class") <- plain_metadata_storage(semantics$classes)
    }
    if (identical(semantics$kind, "factor")) attr(result, "levels") <- plain_metadata_storage(semantics$levels)
    if (identical(semantics$kind, "datetime") && !is.null(semantics$timezone)) attr(result, "tzone") <- semantics$timezone
    if (identical(semantics$kind, "difftime")) attr(result, "units") <- semantics$units
    result
  }

  charge_repeated_native_column <- function(column, semantics, counts, budget) {
    total <- sum(as.double(counts))
    if (nested_kind(semantics)) {
      spend_operation_output_budget(budget, native_vector_header_bytes + 8 * total, "repeated nested pointer slots")
      for (index in seq_along(counts)) {
        value <- .subset2(column, index)
        if (is.null(value)) next
        cell <- list(value)
        if (identical(plain_metadata_storage(semantics$classes), "AsIs")) class(cell) <- "AsIs"
        cell_budget <- new_payload_budget()
        charge_native_column(cell, semantics, 1L, cell_budget, TRUE)
        spend_operation_output_budget(budget, cell_budget$used * counts[[index]], "repeated nested sibling values")
      }
      return(invisible(NULL))
    }
    empty <- nested_scalar_vector(semantics, 0L)
    charge_native_column(empty, semantics, 1L, budget, TRUE)
    width <- if (semantics$storageMode %in% c("integer", "logical")) 4 else 8
    spend_operation_output_budget(budget, 8 * ceiling(total * width / 8), "repeated scalar slots")
    names <- attr(column, "names", exact = TRUE)
    if (!is.null(names)) spend_operation_output_budget(budget, native_vector_header_bytes + total * 8, "repeated scalar names")
    if (identical(semantics$kind, "character") || !is.null(names)) {
      for (index in seq_along(counts)) {
        cell_budget <- new_payload_budget()
        if (identical(semantics$kind, "character")) charge_native_text(.subset2(column, index), "repeated text", charge_slots = FALSE, budget = cell_budget, native_values = TRUE)
        if (!is.null(names)) charge_native_text(.subset2(names, index), "repeated name", maximum_name_bytes, FALSE, cell_budget, TRUE)
        spend_operation_output_budget(budget, cell_budget$used * counts[[index]], "repeated scalar text")
      }
    }
    invisible(NULL)
  }

  charge_flat_nested_output <- function(column, semantics, field, output_rows, budget) {
    charge_native_column(nested_scalar_vector(semantics, 0L), semantics, 1L, budget, TRUE)
    width <- if (semantics$storageMode %in% c("integer", "logical")) 4 else 8
    spend_operation_output_budget(budget, 8 * ceiling(as.double(output_rows) * width / 8), "flattened scalar slots")
    has_names <- FALSE
    for (index in seq_len(storage_length(column))) {
      value <- .subset2(column, index)
      if (is.null(value)) next
      if (!is.null(field)) value <- .subset2(value, field)
      if (identical(semantics$kind, "character") && storage_length(value) > 0L) {
        charge_native_text(value, "flattened text", charge_slots = FALSE, budget = budget, native_values = TRUE)
      }
      names <- attr(value, "names", exact = TRUE)
      if (!is.null(names)) {
        has_names <- TRUE
        charge_native_text(names, "flattened names", maximum_name_bytes, FALSE, budget, TRUE)
      }
    }
    if (has_names) spend_operation_output_budget(budget, native_vector_header_bytes + as.double(output_rows) * 8, "flattened name slots")
    has_names
  }

  flatten_native_cells <- function(column, semantics, field, count, has_names) {
    result <- nested_scalar_vector(semantics, count)
    result_attributes <- attributes(result)
    attributes(result) <- NULL
    result_names <- if (has_names) rep.int("", count) else NULL
    offset <- 0L
    for (index in seq_len(storage_length(column))) {
      value <- .subset2(column, index)
      if (!is.null(value) && !is.null(field)) value <- .subset2(value, field)
      size <- storage_length(value)
      if (size == 0L) { offset <- offset + 1L; next }
      positions <- seq.int(offset + 1L, offset + size)
      result[positions] <- plain_metadata_storage(value)
      if (has_names && !is.null(attr(value, "names", exact = TRUE))) result_names[positions] <- attr(value, "names", exact = TRUE)
      offset <- offset + size
    }
    if (has_names) result_attributes$names <- result_names
    attributes(result) <- result_attributes
    result
  }

  nested_operation_frame <- function(value, schema, position, fields = NULL, new_names = NULL, identity_domain = 0, library = "base", owned = FALSE) {
    # This shared live/generated owner receives an already checked frame. It
    # checks captured nested prototypes and materialization budgets before any
    # expanded column or row-index allocation.
    column_count <- storage_length(value)
    frame_names <- attr(value, "names", exact = TRUE)[seq_len(column_count)]
    if (length(schema) != column_count || position < 1L || position > column_count ||
        !identical(frame_names, vapply(plain_metadata_storage(schema), `[[`, character(1L), "name"))) {
      abort("stale-column", "nested operation source columns changed")
    }
    row_count <- .row_names_info(value, 2L)
    source <- .subset2(value, position)
    semantics <- .subset2(schema, position)$semantics
    explode <- is.null(fields)
    if (explode && (!identical(semantics$kind, "list") || is.null(semantics$element))) {
      abort("invalid-view-query", "Explode List requires a captured atomic element type; all-NULL or untyped-empty columns have none")
    }
    if (!explode && (!identical(semantics$kind, "struct") || length(fields) < 1L || length(fields) > 64L)) {
      abort("invalid-view-query", "Extract Struct Fields requires a flat record column and 1 through 64 fields")
    }
    if (!explode) {
      if (length(new_names) != length(fields) || anyNA(new_names) || any(new_names == "") ||
          anyDuplicated(new_names) || any(new_names %in% frame_names) || column_count + length(fields) > maximum_columns) {
        abort("invalid-column-name", "Extract Struct Fields requires unique new names within the column limit")
      }
      for (name in new_names) {
        bounded_utf8(name, "extracted column name", maximum_name_bytes)
        if (grepl("[\r\n]", name)) abort("invalid-column-name", "an extracted column name may not contain a record ending")
        if (startsWith(tolower(name), "__open_wrangler_internal_row_id_")) abort("reserved-column-name", "an extracted column name is reserved")
      }
      field_names <- vapply(plain_metadata_storage(semantics$fields), `[[`, character(1L), "name")
      if (anyNA(match(fields, field_names)) || anyDuplicated(fields)) abort("invalid-view-query", "Extract Struct Fields requires unique captured fields")
    }
    source_budget <- new_payload_budget()
    for (index in seq_along(schema)) if (nested_kind(.subset2(schema, index)$semantics)) {
      column <- .subset2(value, index)
      column_semantics(column, "nested operation source", new_payload_budget(), FALSE, .subset2(schema, index)$semantics)
      charge_native_column(column, .subset2(schema, index)$semantics, index, source_budget, TRUE)
    }
    budget <- new_payload_budget()
    output_rows <- as.double(row_count)
    counts <- NULL
    if (explode) {
      spend_operation_output_budget(budget, as.double(row_count) * 4, "Explode List row counts")
      counts <- vapply(seq_len(row_count), function(index) max(1L, storage_length(.subset2(source, index))), integer(1L))
      output_rows <- sum(as.double(counts))
      if (!is.finite(output_rows) || output_rows + identity_domain > maximum_rows) abort("operation-output-too-large", "Explode List exceeds the supported row-identity range")
      spend_operation_output_budget(budget, output_rows * 4, "Explode List row indices")
      for (index in seq_along(schema)) if (index != position) charge_repeated_native_column(.subset2(value, index), .subset2(schema, index)$semantics, counts, budget)
      output_semantics <- list(semantics$element)
      output_fields <- list(NULL)
    } else {
      output_semantics <- lapply(fields, function(field) .subset2(semantics$fields, match(field, field_names))$semantics)
      output_fields <- as.list(fields)
    }
    has_names <- vapply(seq_along(output_semantics), function(index) charge_flat_nested_output(source, output_semantics[[index]], output_fields[[index]], output_rows, budget), logical(1L))
    # Pointer arrays and frame/name metadata belong to the same output budget.
    spend_operation_output_budget(budget, column_fixed_bytes * (column_count + if (explode) 0L else length(fields)), "nested operation frame metadata")
    if (!identical(library, "base")) {
      flattened <- lapply(seq_along(output_semantics), function(index) {
        flatten_native_cells(source, output_semantics[[index]], output_fields[[index]], as.integer(output_rows), has_names[[index]])
      })
      result <- if (owned) value else isolated_snapshot(value, if (inherits(value, "data.table")) "r.data.table" else "r.data.frame")
      if (!owned && inherits(value, "data.table")) {
        for (index in seq_len(column_count)) data.table::setattr(result[[index]], "names", attr(value[[index]], "names", exact = TRUE))
      }
      if (explode) result <- library_rows(result, rep.int(seq_len(row_count), counts), library)
      targets <- if (explode) position else column_count + seq_along(fields)
      result <- library_assign(result, targets, flattened, if (explode) frame_names else c(frame_names, new_names), library)
      if (explode) attr(result, "row.names") <- .set_row_names(output_rows)
      return(result)
    }
    columns <- plain_metadata_storage(value)
    if (explode) {
      indices <- rep.int(seq_len(row_count), counts)
      columns <- lapply(seq_len(column_count), function(index) {
        if (index == position) return(NULL)
        column <- .subset2(value, index)
        attributes <- attributes(column)
        selected <- .subset(column, indices)
        if (!is.null(attributes$names)) attributes$names <- .subset(attributes$names, indices)
        attributes(selected) <- attributes
        selected
      })
    }
    for (index in seq_along(output_semantics)) {
      target <- if (explode) position else column_count + index
      columns[[target]] <- flatten_native_cells(source, output_semantics[[index]], output_fields[[index]], as.integer(output_rows), has_names[[index]])
    }
    names(columns) <- if (explode) frame_names else c(frame_names, new_names)
    if (inherits(value, "data.table")) {
      element_names <- lapply(columns, function(column) attr(column, "names", exact = TRUE))
      result <- data.table::as.data.table(columns)
      for (index in seq_along(element_names)) if (!is.null(element_names[[index]])) data.table::setattr(.subset2(result, index), "names", element_names[[index]])
      key <- attr(value, "sorted", exact = TRUE)
      if (!is.null(key)) data.table::setattr(result, "sorted", key)
      return(result)
    }
    attributes(columns) <- list(names = names(columns), class = class(value), row.names = if (explode) .set_row_names(output_rows) else .row_names_info(value, 0L))
    columns
  }

  capture_nested_result <- function(value, source_capture, position, fields, output_ids) {
    validate_capture(source_capture)
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    source_semantics <- source_schema[[position]]$semantics
    explode <- is.null(fields)
    expected <- source_schema
    if (explode) {
      expected[[position]]$semantics <- source_semantics$element
      expected[[position]]$nullable <- TRUE
    } else {
      field_names <- vapply(plain_metadata_storage(source_semantics$fields), `[[`, character(1L), "name")
      for (index in seq_along(fields)) expected[[length(source_schema) + index]] <- list(
        id = output_ids[[index]], name = names(value)[[length(source_schema) + index]], nullable = TRUE,
        semantics = .subset2(source_semantics$fields, match(fields[[index]], field_names))$semantics)
    }
    # Expected prototypes keep all-NULL retained siblings typed after expansion.
    captured <- capture_frame(value, expected_schema = expected, preserve_data_table_element_names = TRUE, owned = TRUE)
    descriptor <- captured$descriptor
    schema <- plain_metadata_storage(descriptor$schema)
    for (index in seq_along(schema)) {
      if (!identical(schema[[index]]$semantics, expected[[index]]$semantics) || !identical(schema[[index]]$name, expected[[index]]$name)) abort("internal-error", "nested output changed exact type metadata")
      schema[[index]]$id <- expected[[index]]$id
      schema[[index]]$nullable <- expected[[index]]$nullable
    }
    descriptor$schema <- json_array(schema)
    descriptor$frameSemantics$keyColumnIds <- source_capture$descriptor$frameSemantics$keyColumnIds
    if (!explode) descriptor$frameSemantics$rowNames <- source_capture$descriptor$frameSemantics$rowNames
    budget <- new_payload_budget(captured$metadataBytes)
    # IDs are longer than initial positional IDs; charge the complete retained
    # identities conservatively rather than subtracting a guessed replacement.
    for (column in schema) spend_json_string(budget, column$id, "nested output identities")
    for (id in descriptor$frameSemantics$keyColumnIds) spend_json_string(budget, id, "nested output keys")
    result <- new.env(parent = emptyenv())
    result$mode <- "isolated"
    result$snapshot <- captured$snapshot
    result$sourceReader <- NULL
    result$descriptor <- descriptor
    rows <- descriptor$shape$rows
    if (explode) set_sequential_row_origins(result, rows, source_capture$rowIdentityDomain + rows, source_capture$rowIdentityDomain)
    else set_row_origins(result, capture_row_origins_at(source_capture, seq_len(rows)), source_capture$rowIdentityDomain, rows)
    result$metadataBytes <- budget$used
    result$metrics <- captured$metrics
    result$sortCache <- new_sort_cache()
    finish_capture(result)
  }

  resolve_row_operation_columns <- function(value, positions, expected_names, operation) {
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
        any(positions < 1L) ||
        any(positions > column_count) ||
        anyDuplicated(positions)
    ) {
      abort("stale-column", sprintf("the %s column positions no longer match the R dataframe", operation))
    }
    positions <- as.integer(positions)
    if (!is.character(expected_names) || length(expected_names) != length(positions) || anyNA(expected_names)) {
      abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
    }
    expected_names <- vapply(seq_along(expected_names), function(index) {
      bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (!identical(names(value)[positions], expected_names)) {
      abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
    }
    if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    list(inspected = inspected, positions = positions)
  }

  # Selects rows of a plain data.frame exactly as `[.data.frame` does. Distinct positions keep distinct row names, so it
  # skips the hash of every row name that `[.data.frame` spends on making repeated ones unique.
  plain_frame_rows <- function(value, positions) {
    if (!identical(oldClass(value), "data.frame") || any(vapply(unclass(value), function(column) {
      !is.null(dim(column))
    }, logical(1L)))) {
      return(value[positions, , drop = FALSE])
    }
    # `[.data.frame` sets row names and then the class after the other attributes.
    result_attributes <- attributes(value)
    row_names <- result_attributes$row.names[positions]
    result_attributes$row.names <- NULL
    result_attributes$class <- NULL
    result <- lapply(unclass(value), function(column) column[positions])
    attributes(result) <- c(result_attributes, list(row.names = row_names, class = "data.frame"))
    result
  }

  subset_rows_at <- function(value, inspected, row_positions, library = "base") {
    row_count <- inspected$descriptor$shape$rows
    if (invalid_row_positions(row_positions, row_count)) {
      abort("internal-error", "an R row operation produced invalid source positions")
    }
    row_positions <- as.integer(row_positions)
    # Every row selection allocates new column vectors, and library_rows detaches element-named columns before setDT,
    # so the captured input is read without a private copy.
    result <- if (!identical(library, "base")) {
      library_rows(value, row_positions, library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      value[row_positions]
    } else {
      plain_frame_rows(value, row_positions)
    }
    list(frame = result, sourcePositions = row_positions)
  }

  drop_missing_rows_at <- function(value, positions, expected_names, how = "any", library = "base") {
    resolved <- resolve_row_operation_columns(value, positions, expected_names, "drop-missing")
    if (!is.character(how) || length(how) != 1L || is.na(how) || !how %in% c("any", "all")) {
      abort("invalid-view-query", "dropMissingRows how must be any or all")
    }
    if (length(resolved$positions) == 0L) {
      return(subset_rows_at(value, resolved$inspected, seq_len(resolved$inspected$descriptor$shape$rows), library))
    }
    present <- lapply(resolved$positions, function(position) {
      column <- .subset2(value, position)
      if (is.list(column) && !clock_is_column(column)) !vapply(plain_metadata_storage(column), is.null, logical(1L)) else !is.na(column)
    })
    keep <- if (identical(how, "all")) Reduce(`|`, present) else Reduce(`&`, present)
    subset_rows_at(value, resolved$inspected, which(keep), library)
  }

  duplicate_row_mask <- function(value, keep, integer64_text) {
    if (base::any(base::vapply(base::seq_along(value), function(position) base::is.list(base::.subset2(value, position)) && !base::inherits(base::.subset2(value, position), "clock_time_point"), base::logical(1L)))) base::stop("Duplicate comparison requires scalar columns; extract or explode the selected nested columns first", call. = FALSE)
    # Compare exact decimal keys without changing the retained native columns.
    wide <- base::vapply(base::seq_along(value), function(position) {
      base::identical(base::class(base::.subset2(value, position)), "integer64") || base::inherits(base::.subset2(value, position), "clock_time_point")
    }, base::logical(1L), USE.NAMES = FALSE)
    if (base::inherits(value, "data.table") &&
        (base::any(wide) || base::anyDuplicated(base::names(value)) > 0L)) {
      value <- data.table::copy(value)
      data.table::setnames(value, base::as.character(base::seq_along(value)))
      for (position in base::which(wide)) {
        data.table::set(value, j = position,
          value = integer64_text(base::.subset2(value, position)))
      }
    } else if (base::any(wide)) {
      columns <- base::lapply(base::seq_along(value), function(position) {
        column <- base::.subset2(value, position)
        if (base::inherits(column, "clock_time_point")) clock_ticks(column) else if (wide[[position]]) integer64_text(column) else column
      })
      value <- base::structure(columns, names = base::names(value),
        row.names = base::.row_names_info(value, 0L), class = "data.frame")
    }
    mask <- function(compared, duplicated) {
      if (base::identical(keep, "first")) {
        duplicated(compared)
      } else if (base::identical(keep, "last")) {
        duplicated(compared, fromLast = TRUE)
      } else {
        duplicated(compared) | duplicated(compared, fromLast = TRUE)
      }
    }
    if (base::inherits(value, "data.table") || base::length(value) == 0L) return(mask(value, base::duplicated))
    # duplicated.data.frame compares each row as a list, which is slow on millions of rows. Exact per-column
    # keys give the same equality; combined keys past 2^53 would lose precision, so those frames keep that method.
    keys <- NULL
    for (position in base::seq_along(value)) {
      storage <- base::unclass(base::.subset2(value, position))
      base::attributes(storage) <- NULL
      column_keys <- base::match(storage, base::unique.default(storage))
      if (!base::is.null(keys)) {
        width <- base::as.double(base::max(column_keys, 0L))
        if (base::as.double(base::max(keys, 0L)) * width > 2^53) return(mask(value, base::duplicated))
        combined <- (keys - 1) * width + column_keys
        column_keys <- base::match(combined, base::unique.default(combined))
      }
      keys <- column_keys
    }
    mask(keys, base::duplicated.default)
  }

  mark_duplicate_rows_at <- function(value, positions, expected_names, new_name, library = "base") {
    resolved <- resolve_row_operation_columns(value, positions, expected_names, "mark-duplicates")
    if (length(resolved$positions) == 0L) {
      abort("invalid-view-query", "markDuplicates requires a non-empty column selection")
    }
    result <- clone_column_at(value, resolved$positions[[1L]], expected_names[[1L]], new_name, library)
    compared <- if (identical(resolved$inspected$flavor, "r.data.table")) {
      result[, resolved$positions, with = FALSE]
    } else {
      result[resolved$positions]
    }
    flags <- if (identical(library, "base")) duplicate_row_mask(compared, "none", integer64_as_character) else {
      library_duplicates(compared, "none", library, integer64_as_character)
    }
    if (!identical(library, "base")) {
      result <- library_assign(result, length(result), list(flags), names(result), library)
    } else if (identical(resolved$inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = flags)
    } else {
      columns <- unclass(result)
      columns[[storage_length(columns)]] <- flags
      result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
    }
    result
  }

  drop_duplicate_rows_at <- function(value, positions, expected_names, keep = "first", library = "base") {
    resolved <- resolve_row_operation_columns(value, positions, expected_names, "drop-duplicates")
    if (!is.character(keep) || length(keep) != 1L || is.na(keep) || !keep %in% c("first", "last", "none")) {
      abort("invalid-view-query", "dropDuplicates keep must be first, last, or none")
    }
    if (length(resolved$positions) == 0L) {
      return(subset_rows_at(value, resolved$inspected, seq_len(resolved$inspected$descriptor$shape$rows), library))
    }
    compared <- if (identical(resolved$inspected$flavor, "r.data.table")) {
      value[, resolved$positions, with = FALSE]
    } else {
      value[resolved$positions]
    }
    duplicates <- if (identical(library, "base")) duplicate_row_mask(compared, keep, integer64_as_character) else {
      library_duplicates(compared, keep, library, integer64_as_character)
    }
    subset_rows_at(value, resolved$inspected, which(!duplicates), library)
  }

  validate_capture <- function(capture) {
    if (!is.environment(capture) || !identical(class(capture), "openwrangler_r_frame_capture")) {
      abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
    }
    actual_fields <- base::sort.int(ls(envir = capture, all.names = TRUE), method = "radix")
    if (
      !environmentIsLocked(capture) ||
        !identical(parent.env(capture), emptyenv()) ||
        length(actual_fields) < 11L || length(actual_fields) > 12L ||
        any(vapply(actual_fields, bindingIsActive, logical(1L), env = capture)) ||
        !all(vapply(actual_fields, bindingIsLocked, logical(1L), env = capture))
    ) {
      abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
    }
    mode <- if ("mode" %in% actual_fields) capture$mode else NULL
    expected_fields <- c(
      "descriptor",
      if (identical(mode, "live")) "liveState",
      "metadataBytes",
      "metrics",
      "mode",
      "rowIdentityDomain",
      "rowOriginKind",
      "rowOriginOffset",
      "rowOrigins",
      "snapshot",
      "sortCache",
      "sourceReader"
    )
    if (
      !identical(actual_fields, base::sort.int(expected_fields, method = "radix")) ||
        !(identical(mode, "isolated") || identical(mode, "live")) ||
        !is.list(capture$descriptor) || !is.list(capture$descriptor$shape) ||
        !is.numeric(capture$descriptor$shape$rows) ||
        !is.null(attributes(capture$descriptor$shape$rows)) ||
        length(capture$descriptor$shape$rows) != 1L ||
        is.na(capture$descriptor$shape$rows) ||
        !is.finite(capture$descriptor$shape$rows) ||
        capture$descriptor$shape$rows < 0 ||
        capture$descriptor$shape$rows != floor(capture$descriptor$shape$rows) ||
        !is.numeric(capture$rowOrigins) || !is.null(attributes(capture$rowOrigins)) ||
        !is.numeric(capture$rowIdentityDomain) ||
        !is.null(attributes(capture$rowIdentityDomain)) ||
        length(capture$rowIdentityDomain) != 1L ||
        is.na(capture$rowIdentityDomain) ||
        !is.finite(capture$rowIdentityDomain) ||
        capture$rowIdentityDomain < capture$descriptor$shape$rows ||
        capture$rowIdentityDomain != floor(capture$rowIdentityDomain) ||
        !is.numeric(capture$rowOriginOffset) ||
        !is.null(attributes(capture$rowOriginOffset)) ||
        length(capture$rowOriginOffset) != 1L ||
        is.na(capture$rowOriginOffset) ||
        !is.finite(capture$rowOriginOffset) ||
        capture$rowOriginOffset < 0 ||
        capture$rowOriginOffset != floor(capture$rowOriginOffset) ||
        !(identical(capture$rowOriginKind, "sequential") || identical(capture$rowOriginKind, "mapped"))
    ) {
      abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
    }
    row_count <- capture$descriptor$shape$rows
    if (identical(capture$rowOriginKind, "sequential")) {
      if (
        length(capture$rowOrigins) != 0L ||
          as.double(capture$rowOriginOffset) + as.double(row_count) >
            as.double(capture$rowIdentityDomain) ||
          (identical(mode, "live") &&
            (capture$rowOriginOffset != 0 || capture$rowIdentityDomain != row_count))
      ) {
        abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
      }
    } else if (
      capture$rowOriginOffset != 0 ||
        length(capture$rowOrigins) != row_count ||
        invalid_row_positions(capture$rowOrigins, capture$rowIdentityDomain) ||
        identical(mode, "live")
    ) {
      abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
    }
  }

  source_changed <- function() {
    abort(
      "source-changed",
      "The selected R dataframe changed shape or schema. Reopen it in Open Wrangler."
    )
  }

  live_capture_receipt <- function(capture) {
    binding_fields <- c(
      "descriptor",
      "liveState",
      "metadataBytes",
      "metrics",
      "mode",
      "rowIdentityDomain",
      "rowOriginKind",
      "rowOriginOffset",
      "rowOrigins",
      "snapshot",
      "sortCache",
      "sourceReader"
    )
    environment_receipt <- function(environment, fields) {
      if (!is.environment(environment)) {
        abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
      }
      actual_fields <- base::sort.int(ls(envir = environment, all.names = TRUE), method = "radix")
      expected_fields <- base::sort.int(fields, method = "radix")
      if (
        !identical(parent.env(environment), emptyenv()) ||
          !identical(actual_fields, expected_fields) ||
          any(vapply(actual_fields, bindingIsActive, logical(1L), env = environment))
      ) {
        abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
      }
      values <- lapply(fields, function(field) get(field, envir = environment, inherits = FALSE))
      names(values) <- fields
      values
    }
    bindings <- lapply(
      binding_fields,
      function(field) get(field, envir = capture, inherits = FALSE)
    )
    names(bindings) <- binding_fields
    list(
      bindings = bindings,
      liveState = environment_receipt(capture$liveState, c("hasInitialFrame", "initialFrame")),
      sortCache = environment_receipt(
        capture$sortCache,
        c("valid", "rules", "rowPositions", "columns", "bytes")
      )
    )
  }

  validate_live_capture_receipt <- function(capture, receipt) {
    validate_capture(capture)
    bindings_unchanged <- vapply(
      names(receipt$bindings),
      function(field) identical(get(field, envir = capture, inherits = FALSE), receipt$bindings[[field]]),
      logical(1L)
    )
    environment_unchanged <- function(environment, expected) {
      if (!is.environment(environment)) return(FALSE)
      actual_fields <- base::sort.int(ls(envir = environment, all.names = TRUE), method = "radix")
      expected_fields <- base::sort.int(names(expected), method = "radix")
      if (
        !identical(parent.env(environment), emptyenv()) ||
          !identical(actual_fields, expected_fields) ||
          any(vapply(actual_fields, bindingIsActive, logical(1L), env = environment))
      ) {
        return(FALSE)
      }
      all(vapply(
        names(expected),
        function(field) identical(
          get(field, envir = environment, inherits = FALSE), expected[[field]],
          num.eq = FALSE, single.NA = FALSE
        ),
        logical(1L)
      ))
    }
    if (
      !all(bindings_unchanged) ||
        !environment_unchanged(capture$liveState, receipt$liveState) ||
        !environment_unchanged(capture$sortCache, receipt$sortCache)
    ) {
      abort("invalid-capture", "capture must come from capture_frame or capture_live_frame")
    }
    invisible(NULL)
  }

  read_capture_frame <- function(capture, validated = FALSE) {
    if (!isTRUE(validated)) validate_capture(capture)
    if (identical(capture$mode, "isolated")) return(capture$snapshot)

    live_state <- capture$liveState
    if (isTRUE(live_state$hasInitialFrame)) {
      value <- live_state$initialFrame
      live_state$initialFrame <- NULL
      live_state$hasInitialFrame <- FALSE
      return(value)
    }

    add_metric(capture$metrics, "sourceReads")
    receipt <- live_capture_receipt(capture)
    value <- tryCatch(receipt$bindings$sourceReader(), error = function(error) source_changed())
    validate_live_capture_receipt(capture, receipt)
    value <- tryCatch(normalize_supported_frame(value), error = function(error) source_changed())
    inspected <- tryCatch(
      inspect_frame(
        value,
        conservative_nullable = TRUE,
        validate_values = FALSE,
        metrics = capture$metrics,
        expected_schema = capture$descriptor$schema
      ),
      openwrangler_r_frame_error = function(error) {
        if (identical(error$code, "source-changed")) stop(error)
        source_changed()
      }
    )
    if (!identical(inspected$descriptor, capture$descriptor)) source_changed()
    value
  }

  load_sibling_module("openwrangler_r_frame_export_attach", "frame_export.R")(environment())
  resolve_page_window <- function(
    descriptor,
    row_offset,
    row_limit,
    column_offset,
    column_limit,
    visible_rows = descriptor$shape$rows
  ) {
    total_rows <- whole_number(visible_rows, "visible row count", descriptor$shape$rows)
    total_columns <- descriptor$shape$columns
    row_offset <- whole_number(row_offset, "row_offset", total_rows)
    row_limit <- whole_number(row_limit, "row_limit", maximum_page_rows)
    column_offset <- min(whole_number(column_offset, "column_offset", maximum_columns), total_columns)
    column_limit <- whole_number(column_limit, "column_limit", maximum_page_columns)
    row_count <- min(row_limit, total_rows - row_offset)
    column_count <- min(column_limit, total_columns - column_offset)
    if (row_count * column_count > maximum_page_cells) {
      abort("page-too-large", sprintf("a page may contain at most %d cells", maximum_page_cells))
    }
    list(
      rowOffset = row_offset,
      rowLimit = row_limit,
      rowCount = as.integer(row_count),
      columnOffset = column_offset,
      columnLimit = column_limit,
      columnCount = as.integer(column_count)
    )
  }

  direct_row_positions <- function(capture, window) {
    add_metric(capture$metrics, "directPageSlices")
    add_metric(capture$metrics, "directRowPositions", window$rowCount)
    if (window$rowCount == 0L) return(integer())
    seq.int(as.integer(window$rowOffset) + 1L, length.out = window$rowCount)
  }

  referenced_sort_columns <- function(frame, resolved) {
    lapply(resolved, function(rule) frame[[rule$position]])
  }

  snapshot_sort_columns <- function(capture, frame, resolved) {
    add_metric(capture$metrics, "sortColumnSnapshots", length(resolved))
    lapply(resolved, function(rule) frame[[rule$position]][])
  }

  estimated_row_order_bytes <- function(row_count) {
    # Integer row positions use four bytes per row. Keep a small allowance for
    # the vector header rather than allocating a probe vector merely to size it.
    64 + as.double(row_count) * 4
  }

  estimated_sort_cache_bytes <- function(capture, frame, resolved) {
    bytes <- estimated_row_order_bytes(capture$descriptor$shape$rows)
    if (!identical(capture$mode, "live")) return(bytes)

    for (rule in resolved) {
      bytes <- bytes + as.double(utils::object.size(frame[[rule$position]]))
      if (!is.finite(bytes) || bytes > maximum_sort_cache_bytes) return(Inf)
    }
    bytes
  }

  cached_sort_values_match <- function(cache, frame, resolved) {
    if (length(cache$columns) != length(resolved)) return(FALSE)
    all(vapply(
      seq_along(resolved),
      function(index) identical(
        frame[[resolved[[index]]$position]], cache$columns[[index]],
        num.eq = FALSE, single.NA = FALSE
      ),
      logical(1L)
    ))
  }

  # Keys for one radix order. Missing values get a neutral value because a separate flag key places them.
  view_sort_value_keys <- function(column, missing, semantics) {
    if (identical(semantics$kind, "integer64")) {
      bindings <- ensure_integer64_bindings()
      values <- suppressWarnings(integer64_as_double(column, bindings))
      if (any(missing)) values[missing] <- 0
      largest <- if (length(values) == 0L) 0 else max(abs(values))
      # Doubles below 2^53 in magnitude are exact integers, so they order like the integer64 values.
      if (largest < 2^53) return(list(if (largest <= .Machine$integer.max) as.integer(values) else values))
      text <- integer64_as_character(column, bindings)
      if (anyNA(text[!missing])) {
        abort("invalid-view-value", "integer64 ordering value must be a decimal integer")
      }
      text[missing] <- "0"
      negative <- startsWith(text, "-")
      digits <- ifelse(negative, substring(text, 2L), text)
      padded <- paste0(strrep("0", 19L - nchar(digits, type = "bytes")), digits)
      return(list(!negative, ifelse(negative, chartr("0123456789", "9876543210", padded), padded)))
    }
    if (identical(semantics$kind, "clock_datetime")) {
      parts <- unname(as.list(vctrs::vec_proxy_order(column)))
      if (any(missing)) parts <- lapply(parts, function(part) {
        part[missing] <- 0
        part
      })
      return(parts)
    }
    if (is.factor(column)) {
      column <- as.integer(column)
    } else if (is.object(column)) {
      column <- unclass(column)
    }
    if (any(missing)) column[missing] <- vector(typeof(column), 1L)
    list(column)
  }

  build_sorted_row_positions <- function(capture, sort_columns, resolved, row_positions = NULL) {
    descriptor <- capture$descriptor
    add_metric(capture$metrics, "sortOrderBuilds")
    add_metric(capture$metrics, "sortOrderRows", if (is.null(row_positions)) descriptor$shape$rows else length(row_positions))

    keys <- list()
    decreasing <- logical()
    for (rule_index in seq_along(resolved)) {
      rule <- resolved[[rule_index]]
      column <- sort_columns[[rule_index]]
      if (!is.null(row_positions)) column <- column[row_positions]
      missing <- is.na(column)
      if (any(missing)) {
        keys[[length(keys) + 1L]] <- if (identical(rule$nulls, "first")) !missing else missing
        decreasing <- c(decreasing, FALSE)
      }
      values <- view_sort_value_keys(column, missing, descriptor$schema[[rule$position]]$semantics)
      keys <- c(keys, values)
      decreasing <- c(decreasing, rep.int(identical(rule$direction, "desc"), length(values)))
    }
    order_positions <- do.call(base::order, c(keys, list(decreasing = decreasing, method = "radix")))
    if (is.null(row_positions)) order_positions else row_positions[order_positions]
  }

  cached_sorted_row_positions <- function(capture, frame, resolved) {
    cache <- capture$sortCache
    if (
      isTRUE(cache$valid) &&
        identical(cache$rules, resolved) &&
        (
          identical(capture$mode, "isolated") ||
            cached_sort_values_match(cache, frame, resolved)
        )
    ) {
      return(cache$rowPositions)
    }

    # A small live cache keeps copies of the active sort columns so same-schema
    # notebook mutations, including data.table updates, cannot reuse stale order.
    # Check the original vectors first: an uncacheable sort must not transiently
    # duplicate every key merely to discover that it exceeds the cache budget.
    cache_candidate <-
      length(resolved) <= maximum_cached_sort_columns &&
        estimated_sort_cache_bytes(capture, frame, resolved) <= maximum_sort_cache_bytes
    sort_columns <- if (cache_candidate && identical(capture$mode, "live")) {
      snapshot_sort_columns(capture, frame, resolved)
    } else {
      referenced_sort_columns(frame, resolved)
    }
    row_positions <- build_sorted_row_positions(capture, sort_columns, resolved)
    retained_columns <- if (cache_candidate && identical(capture$mode, "live")) sort_columns else list()
    cache_bytes <- as.double(utils::object.size(row_positions)) + as.double(utils::object.size(retained_columns))
    if (cache_candidate && cache_bytes <= maximum_sort_cache_bytes) {
      cache$rules <- resolved
      cache$rowPositions <- row_positions
      cache$columns <- retained_columns
      cache$bytes <- cache_bytes
      cache$valid <- TRUE
    } else {
      clear_sort_cache(cache)
    }
    row_positions
  }

  view_row_positions <- function(capture, frame, view_query, apply_sorts, filter_cache = NULL) {
    resolved <- resolve_view_query(view_query, capture$descriptor)
    unfiltered <- length(resolved$filters) == 0L
    # Source-reaching requests release a file agent's entry, so it can keep an unfiltered sort order without
    # copying the sort columns.
    filter_key <- if (!is.null(filter_cache)) list(logic = resolved$logic, filters = resolved$filters) else NULL
    cached <- !is.null(filter_key) && identical(filter_cache$capture, capture) && identical(filter_cache$key, filter_key)
    if (unfiltered && (length(resolved$sorts) == 0L || !cached)) {
      clear_file_filter_cache(filter_cache)
      cached <- FALSE
    }
    if (unfiltered && (!isTRUE(apply_sorts) || length(resolved$sorts) == 0L)) {
      if (length(resolved$sorts) == 0L) clear_sort_cache(capture$sortCache)
      return(list(rows = NULL, totalRows = capture$descriptor$shape$rows, resolved = resolved))
    }
    if (cached && isTRUE(apply_sorts) && length(filter_cache$sorts) != 0L && identical(filter_cache$sorts, resolved$sorts)) {
      clear_sort_cache(capture$sortCache)
      return(list(rows = filter_cache$rows, totalRows = length(filter_cache$rows), resolved = resolved))
    }
    if (unfiltered) {
      row_positions <- NULL
    } else if (cached) {
      if (!is.null(filter_cache$unsortedRows)) {
        row_positions <- filter_cache$unsortedRows
      } else {
        row_positions <- filter_cache$rows
        if (length(filter_cache$sorts) != 0L) row_positions <- sort.int(row_positions, method = "radix")
      }
    } else {
      clear_file_filter_cache(filter_cache)
      row_positions <- filter_row_positions(frame, capture$descriptor, resolved)
      if (!is.null(filter_key)) {
        cache_bytes <- as.double(utils::object.size(row_positions)) + as.double(utils::object.size(filter_key))
        if (cache_bytes <= maximum_file_filter_cache_bytes) {
          filter_cache$capture <- capture
          filter_cache$key <- filter_key
          filter_cache$rows <- row_positions
          filter_cache$unsortedRows <- row_positions
        }
      }
    }
    if (!isTRUE(apply_sorts) || length(resolved$sorts) == 0L || (!unfiltered && length(row_positions) == 0L)) {
      if (length(resolved$sorts) == 0L) clear_sort_cache(capture$sortCache)
      return(list(rows = row_positions, totalRows = length(row_positions), resolved = resolved))
    }
    if (unfiltered && is.null(filter_key)) {
      row_positions <- cached_sorted_row_positions(capture, frame, resolved$sorts)
    } else {
      clear_sort_cache(capture$sortCache)
      unsorted_positions <- row_positions
      row_positions <- build_sorted_row_positions(
        capture,
        referenced_sort_columns(frame, resolved$sorts),
        resolved$sorts,
        row_positions
      )
      if (!is.null(filter_key)) {
        cache_bytes <- as.double(utils::object.size(row_positions)) + as.double(utils::object.size(filter_key)) +
          as.double(utils::object.size(resolved$sorts))
        if (unfiltered) {
          clear_file_filter_cache(filter_cache)
          if (cache_bytes <= maximum_file_filter_cache_bytes) {
            filter_cache$capture <- capture
            filter_cache$key <- filter_key
            filter_cache$rows <- row_positions
            filter_cache$unsortedRows <- NULL
            filter_cache$sorts <- resolved$sorts
          }
        } else if (
          identical(filter_cache$capture, capture) && identical(filter_cache$key, filter_key) &&
            cache_bytes <= maximum_file_filter_cache_bytes
        ) {
          filter_cache$rows <- row_positions
          filter_cache$unsortedRows <- if (cache_bytes + as.double(length(unsorted_positions)) * 4 <= maximum_file_filter_cache_bytes) {
            unsorted_positions
          } else {
            NULL
          }
          filter_cache$sorts <- resolved$sorts
        }
      }
    }
    list(rows = row_positions, totalRows = length(row_positions), resolved = resolved)
  }

  transform_rows <- function(capture, view_query, library = "base") {
    validate_capture(capture)
    frame <- read_capture_frame(capture, validated = TRUE)
    view <- view_row_positions(capture, frame, view_query, apply_sorts = identical(library, "base"))
    source_positions <- if (is.null(view$rows)) seq_len(capture$descriptor$shape$rows) else view$rows
    result <- if (!identical(library, "base")) {
      if (length(view$resolved$sorts) != 0L && length(source_positions) != 0L) {
        keys <- list()
        directions <- integer()
        for (rule in view$resolved$sorts) {
          column <- frame[[rule$position]][source_positions]
          missing <- is.na(column)
          keys <- c(keys, list(if (identical(rule$nulls, "first")) !missing else missing, column))
          directions <- c(directions, 1L, if (identical(rule$direction, "desc")) -1L else 1L)
        }
        source_positions <- source_positions[library_order(keys, directions, library, integer64_as_character)]
      }
      selected <- library_rows(frame, source_positions, library)
      if (inherits(selected, "data.table") && length(view$resolved$sorts) != 0L) data.table::setkeyv(selected, NULL)
      selected
    } else if (identical(capture$descriptor$dataframeFlavor, "r.data.table")) {
      subset <- frame[source_positions]
      if (length(view$resolved$sorts) != 0L) data.table::setkey(subset, NULL)
      subset
    } else {
      plain_frame_rows(frame, source_positions)
    }
    list(
      frame = result,
      sourcePositions = source_positions,
      resolved = view$resolved
    )
  }

  materialize_rows <- function(
    capture,
    frame,
    row_positions,
    window,
    total_rows = capture$descriptor$shape$rows,
    validated = FALSE
  ) {
    if (!isTRUE(validated)) validate_capture(capture)
    descriptor <- capture$descriptor
    plain_schema <- plain_metadata_storage(descriptor$schema)
    source_rows <- descriptor$shape$rows
    if (length(row_positions) != window$rowCount) {
      abort("internal-error", "the R page row window is inconsistent")
    }
    column_positions <- if (window$columnCount == 0L) {
      integer()
    } else {
      seq.int(as.integer(window$columnOffset) + 1L, length.out = window$columnCount)
    }
    selected_schema <- .subset(plain_schema, column_positions)
    column_ids <- vapply(selected_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    page_integer64_bindings <- if (any(vapply(
      selected_schema,
      function(column) identical(column$semantics$kind, "integer64"),
      logical(1L)
    ))) {
      ensure_integer64_bindings()
    } else {
      NULL
    }
    page_budget <- new_payload_budget(capture$metadataBytes)
    spend_payload_budget(page_budget, page_base_bytes, "R frame page")
    for (index in seq_along(column_ids)) {
      spend_json_string(page_budget, column_ids[[index]], sprintf("page column ID %d", index))
      spend_payload_budget(page_budget, 1L, "R frame page projection")
    }
    explicit_row_names <- if (identical(descriptor$frameSemantics$rowNames, "explicit")) {
      stored <- attr(frame, "row.names", exact = TRUE)
      if (length(stored) != source_rows) source_changed()
      stored
    } else {
      NULL
    }

    rows <- prepared_page_rows(
      capture, frame, plain_schema, row_positions, column_positions, window,
      explicit_row_names, page_budget, page_integer64_bindings
    )
    if (is.null(rows)) rows <- per_cell_page_rows(
      capture, frame, plain_schema, row_positions, column_positions, window,
      explicit_row_names, page_budget, page_integer64_bindings
    )

    published_descriptor <- descriptor
    published_descriptor$shape$rows <- capture$rowIdentityDomain
    c(
      published_descriptor,
      list(page = list(
        offset = window$rowOffset,
        limit = window$rowLimit,
        totalRows = total_rows,
        columnOffset = window$columnOffset,
        columnLimit = window$columnLimit,
        columnIds = json_array(column_ids),
        rows = json_array(rows)
      ))
    )
  }

  # A page whose cells all prepare cleanly and whose total fits the budget cannot fail
  # part-way, so its rows are assembled from whole-column results.
  prepared_page_rows <- function(
    capture, frame, plain_schema, row_positions, column_positions, window,
    explicit_row_names, page_budget, page_integer64_bindings
  ) {
    prepared <- vector("list", length(column_positions))
    for (column_index in seq_along(column_positions)) {
      source_column <- column_positions[[column_index]]
      column <- prepare_page_column(
        .subset2(frame, source_column),
        .subset2(.subset2(plain_schema, source_column), "semantics"),
        row_positions,
        page_integer64_bindings
      )
      if (is.null(column)) return(NULL)
      prepared[[column_index]] <- column
    }
    row_labels <- NULL
    total <- as.double(row_fixed_bytes) * length(row_positions) +
      sum(vapply(prepared, function(column) sum(column$bytes), double(1L)))
    if (!is.null(explicit_row_names)) {
      row_labels <- bounded_utf8_values(as.character(explicit_row_names[row_positions]), maximum_name_bytes)
      if (is.null(row_labels)) return(NULL)
      total <- total + sum(json_string_bytes_values(row_labels))
    }
    next_used <- page_budget$used + total
    if (!is.finite(next_used) || next_used > maximum_payload_bytes) return(NULL)
    page_budget$used <- next_used

    row_ids <- sprintf("r:r:%.0f", capture_row_origins_at(capture, row_positions) - 1)
    lapply(seq_along(row_positions), function(row_index) {
      row <- list(
        id = row_ids[[row_index]],
        rowNumber = as.integer(window$rowOffset) + row_index - 1L,
        values = json_array(lapply(prepared, function(column) .subset2(column$cells, row_index)))
      )
      if (!is.null(row_labels)) row$rowLabel <- row_labels[[row_index]]
      row
    })
  }

  per_cell_page_rows <- function(
    capture, frame, plain_schema, row_positions, column_positions, window,
    explicit_row_names, page_budget, page_integer64_bindings
  ) {
    # Formatting each double column once keeps shortest-repr displays off the per-cell path.
    double_displays <- lapply(column_positions, function(source_column) {
      if (identical(.subset2(.subset2(plain_schema, source_column), "semantics")$kind, "double")) {
        display_double_values(.subset2(frame, source_column)[row_positions])
      }
    })
    lapply(seq_along(row_positions), function(row_index) {
      source_row <- row_positions[[row_index]]
      spend_payload_budget(page_budget, row_fixed_bytes, sprintf("row %d", source_row))
      values <- lapply(seq_along(column_positions), function(column_index) {
        source_column <- column_positions[[column_index]]
        encode_value(
          .subset2(frame, source_column),
          .subset2(.subset2(plain_schema, source_column), "semantics"),
          source_row,
          sprintf("cell[%d,%d]", source_row, source_column),
          page_budget,
          page_integer64_bindings,
          .subset2(double_displays, column_index)[row_index]
        )
      })
      row <- list(
        id = sprintf("r:r:%.0f", capture_row_origin_at(capture, source_row) - 1),
        rowNumber = as.integer(window$rowOffset) + row_index - 1L,
        values = json_array(values)
      )
      if (!is.null(explicit_row_names)) {
        row_label <- bounded_utf8(
          as.character(explicit_row_names[[source_row]]),
          sprintf("row label %d", source_row),
          maximum_name_bytes
        )
        spend_json_string(page_budget, row_label, sprintf("row label %d", source_row))
        row$rowLabel <- row_label
      }
      row
    })
  }

  count_missing_at <- function(capture, position, expected_name) {
    validate_capture(capture)
    column_count <- capture$descriptor$shape$columns
    position <- whole_number(position, "missing-count column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the missing-count column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    expected_name <- bounded_utf8(expected_name, "missing-count column name", maximum_name_bytes)
    if (!identical(capture$descriptor$schema[[position]]$name, expected_name)) {
      abort("stale-column", "the missing-count column name no longer matches the R dataframe")
    }
    frame <- read_capture_frame(capture, validated = TRUE)
    masks <- profile_missing_masks(frame[[position]], capture$descriptor$schema[[position]]$semantics)
    as.integer(sum(masks$null | masks$nan))
  }

  materialize_summaries <- function(
    capture,
    column_references,
    view_query = list(filters = list(), sorts = list()),
    filter_cache = NULL
  ) {
    validate_capture(capture)
    resolved <- resolve_profile_columns(column_references, capture$descriptor)
    frame <- read_capture_frame(capture, validated = TRUE)
    view <- view_row_positions(capture, frame, view_query, apply_sorts = FALSE, filter_cache = filter_cache)
    add_metric(capture$metrics, "profileColumns", length(resolved))
    budget <- new_payload_budget(capture$metadataBytes)
    summaries <- lapply(resolved, function(column) {
      advance_column_summary(new_column_summary(capture, frame, column, view$rows, view$totalRows, budget))
    })
    json_array(summaries)
  }

  begin_summary <- function(capture, column_references, view_query, filter_cache = NULL) {
    validate_capture(capture)
    resolved <- resolve_profile_columns(column_references, capture$descriptor)
    if (length(resolved) != 1L) abort("invalid-column-reference", "a continued R profile requires one column")
    frame <- read_capture_frame(capture, validated = TRUE)
    view <- view_row_positions(capture, frame, view_query, apply_sorts = FALSE, filter_cache = filter_cache)
    add_metric(capture$metrics, "profileColumns")
    new_column_summary(capture, frame, resolved[[1L]], view$rows, view$totalRows, new_payload_budget(capture$metadataBytes))
  }

  # Row-equality identities: NA and NaN stay distinct and signed zeros merge, as in duplicated().
  duplicate_value_identities <- function(column, semantics, positions, integer64_bindings = NULL) {
    kind <- semantics$kind
    if (kind == "integer64") {
      values <- if (is.null(positions)) column else integer64_subset(column, positions)
      doubles <- suppressWarnings(integer64_as_double(values, integer64_bindings))
      present <- doubles[!is.na(doubles)]
      if (length(present) == 0L || max(abs(present)) < 9007199254740992) return(doubles)
      return(integer64_as_character(values, integer64_bindings))
    }
    values <- if (is.null(positions)) column else column[positions]
    if (kind == "clock_datetime") return(clock_identities(values))
    if (kind == "character") return(values)
    values <- unclass(values)
    attributes(values) <- NULL
    values
  }

  refine_duplicate_groups <- function(groups, keys) {
    count <- length(keys)
    ordering <- order(groups, keys, method = "radix")
    ordered_groups <- groups[ordering]
    ordered_keys <- keys[ordering]
    changed <- c(TRUE, ordered_groups[-1L] != ordered_groups[-count] | ordered_keys[-1L] != ordered_keys[-count])
    refined <- integer(count)
    refined[ordering] <- cumsum(changed)
    refined
  }

  begin_dataset_stats <- function(capture, view_query = list(filters = list(), sorts = list()), filter_cache = NULL) {
    validate_capture(capture)
    state <- new.env(parent = emptyenv())
    state$descriptor <- capture$descriptor
    state$column_count <- state$descriptor$shape$columns
    state$frame <- read_capture_frame(capture, validated = TRUE)
    state$view <- view_row_positions(capture, state$frame, view_query, apply_sorts = FALSE, filter_cache = filter_cache)
    state$row_count <- state$view$totalRows
    state$dataframe_flavor <- capture$descriptor$dataframeFlavor
    add_metric(capture$metrics, "datasetProfiles")
    state$budget <- new_payload_budget(capture$metadataBytes)
    spend_payload_budget(state$budget, summary_fixed_bytes, "R dataset profile")
    state$has_integer64 <- any(vapply(state$descriptor$schema, function(column) identical(column$semantics$kind, "integer64"), logical(1L)))
    state$missing_counts <- integer(state$column_count)
    state$missing_rows <- 0L
    state$start <- 1
    state$position <- 1L
    state$complete <- FALSE
    state
  }

  advance_dataset_stats <- function(state, maximum_chunks = Inf, maximum_seconds = Inf) {
    if (isTRUE(state$complete)) return(state$result)
    integer64_bindings <- if (state$has_integer64) ensure_integer64_bindings() else NULL
    deadline <- if (is.finite(maximum_seconds)) proc.time()[["elapsed"]] + maximum_seconds else Inf
    processed <- 0L
    while (state$start <= state$row_count && state$column_count != 0L) {
      if (state$position == 1L) {
        state$count <- min(maximum_profile_chunk_rows, state$row_count - state$start + 1)
        state$source_positions <- profile_chunk_source_positions(state$view$rows, state$start, state$count)
        state$row_missing <- rep(FALSE, state$count)
      }
      position <- state$position
      schema <- state$descriptor$schema[[position]]
      values <- .subset2(state$frame, position)
      column <- if (identical(schema$semantics$kind, "integer64")) {
        integer64_subset(values, state$source_positions)
      } else values[state$source_positions]
      validate_profile_column(column, schema$semantics, sprintf("column %d dataset profile", position), integer64_bindings)
      masks <- profile_missing_masks(column, schema$semantics, integer64_bindings)
      missing <- masks$null | masks$nan
      state$missing_counts[[position]] <- state$missing_counts[[position]] + sum(missing)
      state$row_missing <- state$row_missing | missing
      if (position == state$column_count) {
        state$missing_rows <- state$missing_rows + sum(state$row_missing)
        state$start <- state$start + state$count
        state$position <- 1L
      } else state$position <- position + 1L
      processed <- processed + 1L
      if (processed >= maximum_chunks || (is.finite(deadline) && proc.time()[["elapsed"]] >= deadline)) return(NULL)
    }
    nested <- any(vapply(plain_metadata_storage(state$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))
    if (!nested && state$row_count > 1L && state$column_count != 0L) {
      # Rows keep group identities refined one column at a time; unique rows leave early.
      if (is.null(state$duplicate_column)) {
        state$duplicate_column <- 1L
        state$duplicate_positions <- state$view$rows
        state$duplicate_groups <- NULL
      }
      while (state$duplicate_column <= state$column_count && length(state$duplicate_groups %||% 1L) != 0L) {
        position <- state$duplicate_column
        positions <- state$duplicate_positions %||% seq_len(state$row_count)
        identities <- duplicate_value_identities(
          .subset2(state$frame, position),
          state$descriptor$schema[[position]]$semantics,
          state$duplicate_positions,
          integer64_bindings
        )
        keys <- match(identities, identities)
        groups <- if (is.null(state$duplicate_groups)) keys else refine_duplicate_groups(state$duplicate_groups, keys)
        keep <- tabulate(groups, length(groups))[groups] > 1L
        state$duplicate_positions <- positions[keep]
        state$duplicate_groups <- match(groups[keep], groups[keep])
        state$duplicate_column <- position + 1L
        processed <- processed + 1L
        if (processed >= maximum_chunks || (is.finite(deadline) && proc.time()[["elapsed"]] >= deadline)) return(NULL)
      }
    }
    missing_by_column <- lapply(seq_len(state$column_count), function(position) {
      schema <- state$descriptor$schema[[position]]
      spend_json_string(state$budget, schema$name, sprintf("column %d missing-value name", position))
      spend_payload_budget(state$budget, 96L, sprintf("column %d missing-value count", position))
      list(column = schema$name, count = state$missing_counts[[position]])
    })
    duplicate_rows <- if (nested) {
      NULL
    } else if (state$row_count <= 1L) {
      0L
    } else if (state$column_count == 0L) {
      as.integer(state$row_count - 1L)
    } else {
      as.integer(sum(duplicated(state$duplicate_groups)))
    }
    stats <- list(
      missingCells = as.double(sum(as.double(state$missing_counts))),
      missingRows = state$missing_rows,
      duplicateRows = duplicate_rows,
      missingValuesByColumn = json_array(missing_by_column)
    )
    result <- list(
      totalRows = as.double(state$row_count),
      stats = stats
    )
    state$result <- result
    state$complete <- TRUE
    result
  }

  materialize_dataset_stats <- function(capture, view_query = list(filters = list(), sorts = list()), filter_cache = NULL) {
    advance_dataset_stats(begin_dataset_stats(capture, view_query, filter_cache))
  }

  materialize_column_values <- function(
    capture,
    column_reference,
    view_query = list(filters = list(), sorts = list()),
    search = NULL,
    limit = 100L,
    filter_cache = NULL
  ) {
    validate_capture(capture)
    descriptor <- capture$descriptor
    resolved_column <- resolve_column_reference(column_reference, descriptor, "column_reference")
    limit <- whole_number(limit, "limit", maximum_selected_values_per_filter)
    if (limit < 1L) abort("invalid-view-query", "limit must be positive")
    if (!is.null(search)) search <- bounded_utf8(search, "search", maximum_text_bytes)
    frame <- read_capture_frame(capture, validated = TRUE)
    view <- view_row_positions(capture, frame, view_query, apply_sorts = FALSE, filter_cache = filter_cache)
    source_column <- frame[[resolved_column$position]]
    column_descriptor <- descriptor$schema[[resolved_column$position]]
    semantics <- column_descriptor$semantics
    if (nested_kind(semantics)) abort("invalid-view-query", "Extract or explode nested columns before requesting distinct values")
    initial_discovery <- is.null(search) || identical(search, "")
    budget <- new_payload_budget(capture$metadataBytes)
    spend_payload_budget(budget, summary_fixed_bytes, "R column values")
    finish <- function(values, has_more) {
      list(column = column_descriptor$name, values = values, hasMore = isTRUE(has_more))
    }

    value_column <- if (is.null(view$rows)) source_column else source_column[view$rows]
    validate_profile_column(value_column, semantics, "column values")
    integer64_bindings <- if (identical(semantics$kind, "integer64")) ensure_integer64_bindings() else NULL
    present_indices <- profile_present_indices(value_column, semantics, integer64_bindings)
    if (length(present_indices) == 0L) return(finish(json_array(list()), FALSE))
    exact <- profile_population_counts(value_column, semantics, present_indices, integer64_bindings)
    first_indices <- exact$first
    counts <- exact$counts
    candidates <- seq_along(counts)
    if (initial_discovery && length(counts) > limit) {
      # Only values tied with or above the last listed count need a display for the tie-break.
      candidates <- which(counts >= -sort(-counts, partial = limit + 1L)[[limit + 1L]])
    }
    displays <- profile_value_displays(value_column, semantics, first_indices[candidates])
    if (!initial_discovery) {
      matching <- grepl(ascii_fold(search), ascii_fold(displays), fixed = TRUE)
      candidates <- candidates[matching]
      displays <- displays[matching]
    }
    if (length(candidates) == 0L) return(finish(json_array(list()), FALSE))
    priority <- candidates[base::order(-counts[candidates], displays, candidates, method = "radix")]
    selected <- utils::head(priority, limit)
    values <- lapply(seq_along(selected), function(result_index) {
      source_index <- first_indices[[selected[[result_index]]]]
      encoded <- encode_value(
        value_column, semantics, source_index, sprintf("column value %d", result_index), budget, integer64_bindings
      )
      if (identical(semantics$kind, "double") && value_column[[source_index]] == 0) {
        encoded <- ordinary_cell("number", "0", "0.0")
      }
      selection_cell <- encoded
      if (identical(semantics$kind, "double") && identical(encoded$kind, "number")) {
        selection_cell$raw <- value_column[[source_index]]
        if (selection_cell$raw == 0) selection_cell$raw <- 0
      }
      list(
        value = encoded$display,
        count = as.integer(counts[[selected[[result_index]]]]),
        selectionValue = list(
          kind = "typedSelection",
          version = 1L,
          columnType = column_descriptor$type,
          cell = selection_cell
        )
      )
    })
    finish(json_array(values), length(priority) > limit)
  }

  # Characters a present value of each type can display, so other queries skip the column unread.
  find_characters <- list(
    integer = "0123456789-",
    float = "0123456789-+.eEinfinityINFINITY",
    boolean = "truefalsTRUEFALS",
    date = "0123456789-:.+ Tt",
    datetime = "0123456789-:.+ Tt"
  )

  find_could_match <- function(text, column_type) {
    if (column_type %in% c("list", "struct")) return(FALSE)
    allowed <- find_characters[[column_type]]
    is.null(allowed) || all(utf8ToInt(text) %in% utf8ToInt(allowed))
  }

  # Only ASCII letters fold without match case; datetime cells also match with a space for their T.
  find_label_matches <- function(labels, query, datetime) {
    needle <- query$text
    if (!query$matchCase) {
      needle <- ascii_fold(needle)
      labels <- ascii_fold(labels)
    }
    if (datetime) {
      separator <- if (query$matchCase) "T" else "t"
      pattern <- if (query$matchCase) "(?<![A-Za-z])T(?![A-Za-z])" else "(?<![a-z])t(?![a-z])"
      needle <- gsub(pattern, " ", needle, perl = TRUE)
      labels <- gsub(separator, " ", labels, fixed = TRUE)
    }
    if (query$wholeCell) labels == needle else grepl(needle, labels, fixed = TRUE, useBytes = TRUE)
  }

  # The grid text of each indexed present value, as encode_value displays it.
  find_value_displays <- function(column, semantics, indices, integer64_bindings = NULL) {
    kind <- semantics$kind
    if (kind == "logical") return(ifelse(column[indices], "TRUE", "FALSE"))
    if (kind == "integer") return(as.character(column[indices]))
    if (kind == "integer64") {
      return(integer64_as_character(integer64_subset(column, indices), integer64_bindings %||% ensure_integer64_bindings()))
    }
    if (kind == "character") return(profile_text_values(column[indices], indices, "find value"))
    if (kind == "factor") {
      levels <- plain_metadata_storage(semantics$levels)
      return(profile_text_values(levels[unclass(column)[indices]], indices, "find value"))
    }
    if (kind == "clock_datetime") return(clock_display_values(column[indices]))
    values <- as.double(unclass(column)[indices])
    if (kind == "double") {
      displays <- display_double_values(values)
      displays[values == Inf] <- "Inf"
      displays[values == -Inf] <- "-Inf"
      return(displays)
    }
    if (kind == "date") return(display_date_values(structure(values, class = "Date"), "find value"))
    if (kind == "datetime") {
      timezone <- semantics$timezone
      attributes(values) <- if (is.null(timezone)) {
        list(class = c("POSIXct", "POSIXt"))
      } else {
        list(class = c("POSIXct", "POSIXt"), tzone = timezone)
      }
      return(display_datetime_values(values, timezone, "find value"))
    }
    if (kind == "difftime") return(display_difftime_values(values, semantics$units))
    abort("internal-error", "unknown R column kind")
  }

  # The number whose display is a whole-cell query's text. Displays are exact and distinct, so at most one value's is.
  # NA means no value of this kind displays the text, and NULL that only the displayed values can tell.
  find_whole_number <- function(query, kind) {
    needle <- if (query$matchCase) query$text else ascii_fold(query$text)
    if (kind != "double") {
      if (!grepl("^-?(0|[1-9][0-9]*)$", needle) || identical(needle, "-0")) return(NA_real_)
      number <- as.numeric(needle)
      # Larger integer64 values have no exact double to compare with.
      return(if (kind == "integer" || abs(number) < 2^53) number else NULL)
    }
    # R's parser is not correctly rounded, so the parsed number's own display decides the match.
    number <- suppressWarnings(as.numeric(needle))
    if (!is.na(number)) {
      shown <- find_value_displays(number, list(kind = "double"), 1L)
      if (!query$matchCase) shown <- ascii_fold(shown)
      if (identical(shown, needle)) return(number)
    }
    # Finite doubles display a decimal point or an exponent, and infinities display as Inf.
    if (grepl("[.e]|[Ii]nf", needle)) NULL else NA_real_
  }

  # Marks the rows equal to number, keeping -0.0 apart from 0.0 as the grid does.
  find_number_mask <- function(column, kind, number, integer64_bindings) {
    values <- if (kind == "integer64") {
      # Values beyond 2^53 lose precision but stay beyond the number, which is below it.
      suppressWarnings(integer64_as_double(column, integer64_bindings %||% ensure_integer64_bindings()))
    } else {
      unclass(column)
    }
    rows <- which(values == number)
    if (kind == "double" && number == 0) rows <- rows[(1 / values[rows] < 0) == (1 / number < 0)]
    if (length(rows) == 0L) return(NULL)
    mask <- logical(length(values))
    mask[rows] <- TRUE
    mask
  }

  # Labels one display per distinct value; missing values and NaN never match.
  find_column_mask <- function(column, semantics, column_type, query, integer64_bindings = NULL) {
    if (query$wholeCell && semantics$kind %in% c("integer", "integer64", "double")) {
      number <- find_whole_number(query, semantics$kind)
      if (!is.null(number)) {
        return(if (is.na(number)) NULL else find_number_mask(column, semantics$kind, number, integer64_bindings))
      }
    }
    present <- profile_present_indices(column, semantics, integer64_bindings)
    if (length(present) == 0L) return(NULL)
    identities <- if (semantics$kind == "character") {
      column[present]
    } else if (semantics$kind %in% c("factor", "logical")) {
      unclass(column)[present]
    } else {
      profile_value_identities(column, semantics, present, integer64_bindings)
    }
    # match() merges signed zeros, but the grid shows -0.0 apart; the unused NA keeps it apart.
    if (semantics$kind == "double") identities[identities == 0 & 1 / identities < 0] <- NA_real_
    group <- match(identities, identities)
    first <- which(group == seq_along(group))
    hits <- find_label_matches(
      find_value_displays(column, semantics, present[first], integer64_bindings),
      query,
      identical(column_type, "datetime")
    )
    if (!any(hits)) return(NULL)
    slot <- integer(length(group))
    slot[first] <- seq_along(first)
    mask <- logical(length(column))
    mask[present] <- hits[slot[group]]
    mask
  }

  # Matches are cached as packed bits: bit r of a column marks zero-based view row r.
  find_bit_tables <- local({
    bits <- lapply(0:255, function(byte) which(as.integer(intToBits(byte))[1:8] == 1L) - 1L)
    list(
      count = vapply(bits, length, integer(1L)),
      lowest = vapply(bits, function(set) if (length(set) == 0L) NA_integer_ else min(set), integer(1L)),
      highest = vapply(bits, function(set) if (length(set) == 0L) NA_integer_ else max(set), integer(1L))
    )
  })

  find_pack <- function(mask) packBits(c(mask, logical((-length(mask)) %% 8L)), type = "raw")

  find_row_is_set <- function(bits, row) {
    byte <- row %/% 8L + 1L
    byte <= length(bits) && bitwAnd(as.integer(bits[[byte]]), bitwShiftL(1L, row %% 8L)) != 0L
  }

  # The first matching row at or after row, or NA.
  find_next_row <- function(bits, row) {
    byte <- row %/% 8L + 1L
    if (byte > length(bits)) return(NA_integer_)
    value <- bitwAnd(as.integer(bits[[byte]]), bitwAnd(255L, bitwNot(bitwShiftL(1L, row %% 8L) - 1L)))
    if (value == 0L) {
      if (byte == length(bits)) return(NA_integer_)
      later <- match(TRUE, bits[(byte + 1L):length(bits)] != as.raw(0L))
      if (is.na(later)) return(NA_integer_)
      byte <- byte + later
      value <- as.integer(bits[[byte]])
    }
    (byte - 1L) * 8L + find_bit_tables$lowest[[value + 1L]]
  }

  # The last matching row at or before row, or NA.
  find_previous_row <- function(bits, row) {
    if (row < 0L || length(bits) == 0L) return(NA_integer_)
    byte <- row %/% 8L + 1L
    if (byte > length(bits)) {
      byte <- length(bits)
      row <- byte * 8L - 1L
    }
    value <- bitwAnd(as.integer(bits[[byte]]), bitwShiftL(1L, row %% 8L + 1L) - 1L)
    if (value == 0L) {
      if (byte == 1L) return(NA_integer_)
      earlier <- which(bits[seq_len(byte - 1L)] != as.raw(0L))
      if (length(earlier) == 0L) return(NA_integer_)
      byte <- earlier[[length(earlier)]]
      value <- as.integer(bits[[byte]])
    }
    (byte - 1L) * 8L + find_bit_tables$highest[[value + 1L]]
  }

  find_count_before <- function(bits, row) {
    byte <- row %/% 8L + 1L
    whole <- min(byte - 1L, length(bits))
    count <- if (whole > 0L) sum(as.double(find_bit_tables$count[as.integer(bits[seq_len(whole)]) + 1L])) else 0
    if (byte <= length(bits) && row %% 8L > 0L) {
      count <- count + find_bit_tables$count[[bitwAnd(as.integer(bits[[byte]]), bitwShiftL(1L, row %% 8L) - 1L) + 1L]]
    }
    count
  }

  find_extreme <- function(rows, backward) {
    target <- if (backward) max(rows, na.rm = TRUE) else min(rows, na.rm = TRUE)
    tied <- which(rows == target)
    list(row = target, index = if (backward) max(tied) else min(tied))
  }

  # Row-major order over view rows, then schema positions, wrapping around the view.
  find_step <- function(found, start, backward, inclusive) {
    if (length(found$bits) == 0L) return(NULL)
    if (!is.null(start)) {
      row <- as.integer(min(start$row, found$rows))
      eligible <- if (backward) found$positions < start$position else found$positions > start$position
      if (inclusive) eligible <- eligible | found$positions == start$position
      same_row <- which(eligible & vapply(found$bits, find_row_is_set, logical(1L), row = row))
      if (length(same_row) != 0L) return(list(row = row, index = if (backward) max(same_row) else min(same_row)))
      rows <- vapply(found$bits, function(bits) {
        if (backward) find_previous_row(bits, row - 1L) else find_next_row(bits, row + 1L)
      }, integer(1L))
      if (!all(is.na(rows))) return(find_extreme(rows, backward))
    }
    rows <- vapply(found$bits, function(bits) {
      if (backward) find_previous_row(bits, found$rows) else find_next_row(bits, 0L)
    }, integer(1L))
    find_extreme(rows, backward)
  }

  find_cells <- function(
    capture,
    view_query,
    query,
    columns = NULL,
    from = NULL,
    include_from = FALSE,
    backward = FALSE,
    filter_cache = NULL,
    find_cache = NULL,
    include_position = FALSE
  ) {
    validate_capture(capture)
    descriptor <- capture$descriptor
    positions <- if (is.null(columns)) {
      seq_along(descriptor$schema)
    } else {
      sort(vapply(columns, function(reference) {
        resolve_column_reference(reference, descriptor, "find column")$position
      }, integer(1L)))
    }
    start <- if (is.null(from)) NULL else {
      list(row = from$row, position = resolve_column_reference(from$column, descriptor, "find origin")$position)
    }
    key <- list(view = view_query, query = query, positions = positions)
    if (!is.null(find_cache) && identical(find_cache$capture, capture) && identical(find_cache$key, key)) {
      found <- find_cache$found
    } else {
      frame <- read_capture_frame(capture, validated = TRUE)
      view <- view_row_positions(capture, frame, view_query, apply_sorts = TRUE, filter_cache = filter_cache)
      kinds <- vapply(descriptor$schema[positions], function(column) column$semantics$kind, character(1L))
      integer64_bindings <- if ("integer64" %in% kinds) ensure_integer64_bindings() else NULL
      matched <- integer()
      bits <- list()
      for (position in positions) {
        column_descriptor <- descriptor$schema[[position]]
        semantics <- column_descriptor$semantics
        if (nested_kind(semantics) || !find_could_match(query$text, column_descriptor$type)) next
        column <- frame[[position]]
        # A view with every row only reorders them, so the source's matches are reordered instead of its values.
        reorder <- !is.null(view$rows) && length(view$rows) == length(column)
        if (!is.null(view$rows) && !reorder) column <- column[view$rows]
        validate_profile_column(column, semantics, "find column", integer64_bindings)
        mask <- find_column_mask(column, semantics, column_descriptor$type, query, integer64_bindings)
        if (is.null(mask)) next
        if (reorder) mask <- mask[view$rows]
        matched <- c(matched, position)
        bits[[length(bits) + 1L]] <- find_pack(mask)
      }
      found <- list(rows = as.integer(view$totalRows), positions = matched, bits = bits, viewRows = view$rows)
      if (!is.null(find_cache)) {
        find_cache$capture <- capture
        find_cache$key <- key
        find_cache$found <- found
      }
    }
    count <- sum(vapply(found$bits, function(bits) find_count_before(bits, found$rows), numeric(1L)))
    cell <- find_step(found, start, backward, include_from)
    if (is.null(cell)) return(list(matchCount = count, match = NULL))
    column_descriptor <- descriptor$schema[[found$positions[[cell$index]]]]
    before <- sum(vapply(found$bits, find_count_before, numeric(1L), row = cell$row))
    same_row <- sum(vapply(found$bits[seq_len(cell$index)], find_row_is_set, logical(1L), row = cell$row))
    match <- list(
      row = cell$row,
      column = list(id = column_descriptor$id, name = column_descriptor$name),
      ordinal = before + same_row
    )
    if (isTRUE(include_position)) {
      match$position <- if (is.null(found$viewRows)) cell$row else found$viewRows[[cell$row + 1L]] - 1L
    }
    list(matchCount = count, match = match)
  }

  # The text Find highlights as a PCRE pattern: without match case only ASCII letters fold, and in a datetime a
  # space and the time's T match each other. Python's engines build the same pattern.
  replace_matches_pattern <- function(find, match_case, temporal) {
    needle <- if (match_case) find else base::chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", find)
    if (temporal) {
      separator <- if (match_case) "(?<![A-Za-z])T(?![A-Za-z])" else "(?<![a-z])t(?![a-z])"
      needle <- base::gsub(separator, " ", needle, perl = TRUE)
    }
    codes <- base::utf8ToInt(needle)
    parts <- base::vapply(codes, function(code) {
      character <- base::intToUtf8(code)
      if (temporal && code == 32L) return("[T ]")
      if (!match_case && code >= 97L && code <= 122L) {
        return(base::paste0("[", character, base::intToUtf8(code - 32L), "]"))
      }
      if (code %in% base::utf8ToInt("\\.+*?()|[]{}^$")) return(base::paste0("\\", character))
      character
    }, base::character(1L), USE.NAMES = FALSE)
    base::paste0(parts, collapse = "")
  }

  # Python's repr of a string, so Replace errors read the same in every engine.
  replace_matches_quote <- function(text) {
    quote <- if (base::grepl("'", text, fixed = TRUE) && !base::grepl("\"", text, fixed = TRUE)) "\"" else "'"
    text <- base::gsub("\\", "\\\\", text, fixed = TRUE)
    if (quote == "'") text <- base::gsub("'", "\\'", text, fixed = TRUE)
    text <- base::gsub("\n", "\\n", text, fixed = TRUE)
    text <- base::gsub("\r", "\\r", text, fixed = TRUE)
    text <- base::gsub("\t", "\\t", text, fixed = TRUE)
    base::paste0(quote, text, quote)
  }

  # Replaces the text Find highlights in one R column, then reads each new text back as the column's type. Each
  # distinct value is spelled and converted once; row is a zero-based position when one cell changes.
  replace_matches_values <- function(column, name, find, match_case, replacement, whole_cell, row = NULL) {
    refuse <- function(text, expected) {
      abort("invalid-view-value", base::sprintf(
        "Replacing in %s gives %s, which isn't %s.",
        replace_matches_quote(name), replace_matches_quote(text), expected
      ))
    }
    kind <- if (base::inherits(column, "clock_time_point")) {
      "clock"
    } else if (base::is.factor(column)) {
      "factor"
    } else if (base::inherits(column, "integer64")) {
      "integer64"
    } else if (base::inherits(column, "POSIXct")) {
      "datetime"
    } else if (base::inherits(column, "Date")) {
      "date"
    } else if (base::is.object(column)) {
      base::class(column)[[1L]]
    } else if (base::is.logical(column)) {
      "logical"
    } else if (base::is.integer(column)) {
      "integer"
    } else if (base::is.double(column)) {
      "double"
    } else if (base::is.character(column)) {
      "character"
    } else {
      base::typeof(column)
    }
    if (!kind %in% c("clock", "factor", "integer64", "datetime", "date", "logical", "integer", "double", "character")) {
      type <- if (base::identical(kind, "difftime")) "duration" else kind
      abort("invalid-view-query", base::sprintf("Replace can't write text back into %s column %s.", type, replace_matches_quote(name)))
    }
    count <- storage_length(column)
    if (!base::is.null(row) && row >= count) {
      abort("invalid-view-query", base::sprintf(
        "Replace targets row %s, but the dataframe has %s rows.",
        base::format(row + 1, big.mark = ",", scientific = FALSE, trim = TRUE),
        base::format(count, big.mark = ",", scientific = FALSE, trim = TRUE)
      ))
    }
    storage <- if (kind == "clock") NULL else base::unclass(column)
    missing <- if (kind == "clock") {
      base::is.na(base::unclass(column)[[1L]])
    } else if (kind == "integer64") {
      base::get("is.na.integer64", base::asNamespace("bit64"), inherits = FALSE)(column)
    } else {
      base::is.na(storage)
    }
    candidates <- if (base::is.null(row)) base::which(!missing) else base::setdiff(row + 1L, base::which(missing))
    if (base::length(candidates) == 0L) return(column)
    # match() merges signed zeros, but the grid shows -0.0 apart; the unused NA keeps it apart.
    # Integer64 storage is a double's bits, some of which read as NaN, so its text identifies each value.
    identities <- if (kind == "clock") {
      base::complex(real = base::unclass(column)[[1L]][candidates], imaginary = base::unclass(column)[[2L]][candidates])
    } else if (kind == "integer64") {
      base::get("as.character.integer64", base::asNamespace("bit64"), inherits = FALSE)(column[candidates])
    } else {
      storage[candidates]
    }
    if (kind == "double") identities[identities == 0 & 1 / identities < 0] <- NA_real_
    group <- base::match(identities, identities)
    first <- base::which(group == base::seq_along(group))
    distinct <- candidates[first]
    labels <- if (kind == "logical") {
      base::ifelse(storage[distinct], "TRUE", "FALSE")
    } else if (kind == "integer") {
      base::as.character(storage[distinct])
    } else if (kind == "integer64") {
      identities[first]
    } else if (kind == "character") {
      base::enc2utf8(storage[distinct])
    } else if (kind == "factor") {
      base::enc2utf8(base::levels(column)[storage[distinct]])
    } else if (kind == "double") {
      values <- storage[distinct]
      shown <- display_double_values(values)
      shown[values == Inf] <- "Inf"
      shown[values == -Inf] <- "-Inf"
      shown
    } else if (kind == "date") {
      pad_iso_years(base::format.Date(column[distinct], format = "%Y-%m-%d"))
    } else if (kind == "datetime") {
      display_datetime_values(column[distinct], base::attr(column, "tzone", exact = TRUE), "Replace value")
    } else {
      clock_display_values(vctrs::vec_slice(column, distinct))
    }
    if (base::any(!base::validUTF8(labels))) abort("invalid-text", "Replace found text that isn't valid UTF-8")
    pattern <- replace_matches_pattern(find, match_case, kind %in% c("datetime", "clock"))
    replacement <- base::enc2utf8(replacement)
    texts <- if (whole_cell) {
      base::ifelse(base::grepl(base::paste0("^(?:", pattern, ")\\z"), labels, perl = TRUE), replacement, labels)
    } else {
      base::gsub(pattern, base::gsub("\\", "\\\\", replacement, fixed = TRUE), labels, perl = TRUE)
    }
    changed <- base::which(texts != labels)
    if (base::length(changed) == 0L) return(column)
    texts <- base::enc2utf8(texts[changed])
    for (text in texts) {
      if (base::nchar(text, type = "bytes") > maximum_text_bytes) {
        abort("invalid-view-value", base::sprintf(
          "Replacing in %s gives text longer than %s UTF-8 bytes.",
          replace_matches_quote(name), base::format(maximum_text_bytes, big.mark = ",")
        ))
      }
    }
    first_refused <- function(ok, expected) {
      bad <- base::which(!ok)
      if (base::length(bad) != 0L) refuse(texts[[bad[[1L]]]], expected)
    }
    whole_number <- "^[+-]?[0-9]+\\z"
    moment <- "^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\\.([0-9]{1,9}))?)?)?(Z|[+-][0-9]{2}:[0-9]{2})?\\z"
    moment_parts <- function(expected_shape, digits, offset) {
      parts <- base::regmatches(texts, base::regexec(moment, texts, perl = TRUE))
      first_refused(base::lengths(parts) != 0L, expected_shape)
      field <- function(index, default = "") base::vapply(parts, function(part) {
        if (part[[index]] == "") default else part[[index]]
      }, base::character(1L), USE.NAMES = FALSE)
      offsets <- field(9L)
      if (base::identical(offset, "forbidden")) first_refused(offsets == "", "a date and time without a UTC offset")
      if (base::identical(offset, "required")) {
        first_refused(offsets != "", "a date and time with a UTC offset such as +00:00")
      }
      fraction <- base::substr(base::paste0(field(8L), "000000000"), 1L, 9L)
      first_refused(base::grepl(base::paste0("^[0-9]{", digits, "}0*\\z"), fraction, perl = TRUE),
        if (digits == 0L) "a time in whole seconds" else base::sprintf("a time with at most %d decimal places", digits))
      days <- base::as.Date(base::paste0(field(2L), "-", field(3L), "-", field(4L)), format = "%Y-%m-%d")
      hours <- base::as.integer(field(5L, "00"))
      minutes <- base::as.integer(field(6L, "00"))
      seconds <- base::as.integer(field(7L, "00"))
      zone <- base::ifelse(offsets %in% c("", "Z"), "+00:00", offsets)
      zone_hours <- base::as.integer(base::substr(zone, 2L, 3L))
      zone_minutes <- base::as.integer(base::substr(zone, 5L, 6L))
      first_refused(
        field(2L) != "0000" & !base::is.na(days) &
          base::format.Date(days, "%m-%d") == base::paste0(field(3L), "-", field(4L)) &
          hours <= 23L & minutes <= 59L & seconds <= 59L & zone_hours <= 23L & zone_minutes <= 59L,
        "a valid date and time"
      )
      base::list(
        days = days, hours = hours, minutes = minutes, seconds = seconds, fraction = fraction,
        offset = base::ifelse(base::substr(zone, 1L, 1L) == "-", -1, 1) * (zone_hours * 3600 + zone_minutes * 60),
        text = base::sprintf("%s-%s-%sT%02d:%02d:%02d", field(2L), field(3L), field(4L), hours, minutes, seconds)
      )
    }
    typed <- if (kind %in% c("character", "factor")) {
      texts
    } else if (kind == "logical") {
      lowered <- base::chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", texts)
      first_refused(lowered %in% c("true", "false"), "TRUE or FALSE")
      lowered == "true"
    } else if (kind == "integer") {
      first_refused(base::grepl(whole_number, texts, perl = TRUE), "a whole number")
      numbers <- base::as.numeric(texts)
      first_refused(base::abs(numbers) <= 2147483647, "a whole number from -2147483647 to 2147483647")
      base::as.integer(numbers)
    } else if (kind == "integer64") {
      first_refused(base::grepl(whole_number, texts, perl = TRUE), "a whole number")
      first_refused(base::vapply(texts, function(text) {
        compare_integer_text(text, "-9223372036854775807") >= 0L && compare_integer_text(text, "9223372036854775807") <= 0L
      }, base::logical(1L), USE.NAMES = FALSE), "a whole number from -9223372036854775807 to 9223372036854775807")
      base::unclass(bit64::as.integer64(base::sub("^\\+", "", texts)))
    } else if (kind == "double") {
      number <- "^(?:[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf(?:inity)?|nan))\\z"
      first_refused(base::grepl(number, texts, perl = TRUE), "a number")
      numbers <- base::as.numeric(base::sub("(?i)^([+-]?)inf(inity)?$", "\\1Inf", base::sub("(?i)^nan$", "NaN", texts, perl = TRUE), perl = TRUE))
      first_refused(!base::is.infinite(numbers) | base::grepl("(?i)inf", texts, perl = TRUE), "a number this column can store")
      numbers
    } else if (kind == "date") {
      shaped <- base::grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", texts, perl = TRUE) & !base::startsWith(texts, "0000-")
      days <- base::rep(NA_real_, base::length(texts))
      days[shaped] <- base::as.double(base::as.Date(texts[shaped], format = "%Y-%m-%d"))
      shown <- base::rep("", base::length(texts))
      shown[shaped & !base::is.na(days)] <- pad_iso_years(base::format.Date(base::structure(days[shaped & !base::is.na(days)], class = "Date"), "%Y-%m-%d"))
      first_refused(shown == texts, "a date like 2024-01-31")
      days
    } else if (kind == "datetime") {
      parts <- moment_parts("a date and time like 2024-01-31T09:30:00+00:00", 6L, "required")
      base::as.double(parts$days) * 86400 + parts$hours * 3600 + parts$minutes * 60 + parts$seconds - parts$offset +
        base::as.double(base::substr(parts$fraction, 1L, 6L)) / 1e6
    } else {
      precision <- base::attr(column, "precision", exact = TRUE)
      digits <- base::switch(base::as.character(precision), `8` = 3L, `9` = 6L, `10` = 9L)
      naive <- base::identical(base::attr(column, "clock", exact = TRUE), 1L)
      parts <- moment_parts(
        if (naive) "a date and time like 2024-01-31T09:30:00" else "a date and time like 2024-01-31T09:30:00+00:00",
        digits, if (naive) "forbidden" else "required"
      )
      text <- base::paste0(parts$text, ".", base::substr(parts$fraction, 1L, digits))
      unit <- base::switch(base::as.character(precision), `8` = "millisecond", `9` = "microsecond", `10` = "nanosecond")
      parsed <- clock::naive_time_parse(text, format = "%Y-%m-%dT%H:%M:%S", precision = unit)
      if (!naive) parsed <- clock::as_sys_time(parsed) - clock::duration_seconds(parts$offset)
      first_refused(!base::is.na(parsed), "a valid date and time")
      parsed
    }
    slot <- base::integer(base::length(group))
    slot[first[changed]] <- base::seq_along(changed)
    picks <- slot[group]
    rows <- base::which(picks != 0L)
    targets <- candidates[rows]
    picks <- picks[rows]
    if (kind == "clock") return(vctrs::vec_assign(column, targets, typed[picks]))
    if (kind == "factor") {
      levels <- base::levels(column)
      added <- base::setdiff(base::unique(typed), levels)
      if (base::length(added) != 0L && base::is.ordered(column)) {
        refuse(added[[1L]], "one of the column's categories")
      }
      codes <- storage
      codes[targets] <- base::match(typed[picks], c(levels, added))
      base::attributes(codes) <- base::attributes(column)
      base::attr(codes, "levels") <- c(levels, added)
      return(codes)
    }
    result <- storage
    result[targets] <- typed[picks]
    base::attributes(result) <- base::attributes(column)
    result
  }

  replace_matches_at <- function(value, positions, old_names, find, match_case, replacement, whole_cell, row = NULL, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    schema <- inspected$descriptor$schema
    for (index in seq_along(positions)) {
      position <- positions[[index]]
      if (position < 1L || position > length(schema) || !identical(schema[[position]]$name, old_names[[index]])) {
        abort("stale-column", "the Replace column no longer matches the R dataframe")
      }
    }
    result <- structural_snapshot(value, inspected$flavor, library)
    columns <- lapply(seq_along(positions), function(index) {
      replace_matches_values(result[[positions[[index]]]], old_names[[index]], find, match_case, replacement, whole_cell, row)
    })
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) {
        columns <- lapply(columns, function(column) if (inherits(column, "clock_time_point")) column else unname(column))
      }
      return(library_assign(result, positions, columns, names(result), library))
    }
    for (index in seq_along(positions)) {
      if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = positions[[index]], value = columns[[index]])
      } else {
        result[[positions[[index]]]] <- columns[[index]]
      }
    }
    result
  }

  # Look up columns appends columns of one lookup file to every row whose typed key matches one of the file's rows,
  # keeping every row and its order. The checks and messages match Python's lookup.py. Generated R deparses these
  # helpers, so they use only base R, abort, replace_matches_quote and library_assign.
  lookup_columns_type <- function(column) {
    if (base::inherits(column, "clock_time_point") || base::inherits(column, "POSIXct")) return("datetime")
    if (base::inherits(column, "integer64")) return("integer")
    if (base::inherits(column, "Date")) return("date")
    if (base::inherits(column, "difftime")) return("duration")
    if (base::is.factor(column) || base::is.character(column)) return("string")
    if (base::is.list(column)) return("list")
    if (base::is.logical(column)) return("boolean")
    if (base::is.integer(column)) return("integer")
    if (base::is.double(column)) return("float")
    "unknown"
  }

  lookup_columns_raw_type <- function(column) {
    if (base::is.object(column)) base::class(column)[[1L]] else base::typeof(column)
  }

  # A reader's first warning usually says why it then failed, as when the file is missing.
  lookup_columns_read <- function(path, read) {
    warned <- NULL
    base::tryCatch(
      base::withCallingHandlers(read(), warning = function(warning) {
        if (base::is.null(warned)) warned <<- base::conditionMessage(warning)
        base::invokeRestart("muffleWarning")
      }),
      error = function(error) {
        abort("invalid-view-query", base::sprintf(
          "Couldn't read the lookup file %s: %s", replace_matches_quote(path),
          if (base::is.null(warned)) base::conditionMessage(error) else warned
        ))
      }
    )
  }

  # Returns the new columns in output order. A key with a missing part never matches, and lookup rows with a
  # missing key part are ignored.
  lookup_columns_values <- function(frame, key_positions, lookup, lookup_keys, lookup_outputs, new_names) {
    fold <- function(name) {
      points <- base::utf8ToInt(base::enc2utf8(name))
      base::paste0(base::vapply(points, function(point) {
        if (point >= 65L && point <= 90L) return(base::intToUtf8(point + 32L))
        if (point %in% c(223L, 7838L)) return("ss")
        base::intToUtf8(point)
      }, base::character(1L), USE.NAMES = FALSE), collapse = "")
    }
    label <- function(type) if (type == "string") "text" else if (type == "boolean") "Boolean" else type
    refuse <- function(...) abort("invalid-view-query", base::sprintf(...))
    frame_names <- base::names(frame)
    left_types <- base::vapply(key_positions, function(position) {
      lookup_columns_type(base::.subset2(frame, position))
    }, base::character(1L), USE.NAMES = FALSE)
    for (index in base::seq_along(key_positions)) {
      if (!left_types[[index]] %in% c("string", "integer", "boolean", "date")) {
        refuse("Look up columns can match text, integer, Boolean or date keys, not %s column %s.",
          left_types[[index]], replace_matches_quote(frame_names[[key_positions[[index]]]]))
      }
    }
    lookup_names <- base::names(lookup)
    for (name in c(lookup_keys, lookup_outputs)) {
      count <- base::sum(lookup_names == name)
      if (count == 0L) refuse("The lookup file has no column named %s.", replace_matches_quote(name))
      if (count > 1L) refuse("The lookup file has more than one column named %s.", replace_matches_quote(name))
    }
    lookup_column <- function(name) base::.subset2(lookup, base::match(name, lookup_names))
    for (index in base::seq_along(lookup_keys)) {
      right_type <- lookup_columns_type(lookup_column(lookup_keys[[index]]))
      if (!base::identical(right_type, left_types[[index]])) {
        refuse("Can't match %s (%s) with lookup column %s (%s). Key columns must have the same type.",
          replace_matches_quote(frame_names[[key_positions[[index]]]]), label(left_types[[index]]),
          replace_matches_quote(lookup_keys[[index]]), label(right_type))
      }
    }
    for (name in lookup_outputs) {
      type <- lookup_columns_type(lookup_column(name))
      if (!type %in% c("string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration")) {
        refuse("Lookup column %s holds %s values, which can't be added.", replace_matches_quote(name), type)
      }
    }
    taken_keys <- base::vapply(frame_names, fold, base::character(1L), USE.NAMES = FALSE)
    taken_names <- frame_names
    for (new_name in new_names) {
      key <- fold(new_name)
      hits <- base::which(taken_keys == key)
      if (base::length(hits)) {
        refuse("Look up columns would add %s, but the data already has a column named %s.",
          replace_matches_quote(new_name), replace_matches_quote(taken_names[[hits[[base::length(hits)]]]]))
      }
      taken_keys <- c(taken_keys, key)
      taken_names <- c(taken_names, new_name)
    }

    # Integer keys compare as exact decimal text when either side is integer64.
    comparable <- function(column, type, integer_text) {
      if (type == "string") return(base::as.character(column))
      if (type == "date") return(base::as.double(base::unclass(column)))
      if (type == "integer" && integer_text) return(base::as.character(column))
      column
    }
    left_codes <- NULL
    right_codes <- NULL
    bound <- 1
    for (index in base::seq_along(key_positions)) {
      left <- base::.subset2(frame, key_positions[[index]])
      right <- lookup_column(lookup_keys[[index]])
      integer_text <- base::inherits(left, "integer64") || base::inherits(right, "integer64")
      right <- comparable(right, left_types[[index]], integer_text)
      distinct <- base::unique(right[!base::is.na(right)])
      right_part <- base::match(right, distinct)
      left_part <- if (base::is.factor(left)) {
        base::match(base::levels(left), distinct)[base::as.integer(left)]
      } else {
        base::match(comparable(left, left_types[[index]], integer_text), distinct)
      }
      width <- base::max(base::length(distinct), 1)
      if (base::is.null(left_codes)) {
        left_codes <- left_part
        right_codes <- right_part
      } else {
        # Codes stay exact doubles; renumbering keeps the combined code below 2^53.
        if (bound * width > 2^53) {
          seen <- base::unique(right_codes[!base::is.na(right_codes)])
          right_codes <- base::match(right_codes, seen)
          left_codes <- base::match(left_codes, seen)
          bound <- base::max(base::length(seen), 1)
        }
        left_codes <- (left_codes - 1) * width + left_part
        right_codes <- (right_codes - 1) * width + right_part
      }
      bound <- bound * width
    }
    present <- base::which(!base::is.na(right_codes))
    codes <- right_codes[present]
    if (base::anyDuplicated(codes)) {
      repeated <- base::duplicated(codes) | base::duplicated(codes, fromLast = TRUE)
      row <- present[[base::which(repeated)[[1L]]]]
      spell <- function(value) {
        if (base::is.logical(value)) return(if (value) "true" else "false")
        if (base::is.factor(value) || base::is.character(value)) {
          text <- base::gsub("\\", "\\\\", base::as.character(value), fixed = TRUE)
          return(base::paste0("\"", base::gsub("\"", "\\\"", text, fixed = TRUE), "\""))
        }
        if (base::inherits(value, "Date")) return(base::format(value, "%Y-%m-%d"))
        base::as.character(value)
      }
      where <- base::vapply(lookup_keys, function(name) {
        base::paste0(name, " = ", spell(lookup_column(name)[row]))
      }, base::character(1L), USE.NAMES = FALSE)
      refuse("The lookup file has more than one row where %s. Each key must match at most one row.",
        base::paste(where, collapse = " and "))
    }
    positions <- present[base::match(left_codes, codes)]
    base::lapply(lookup_outputs, function(name) lookup_column(name)[positions])
  }

  lookup_columns_append <- function(result, columns, new_names, library) {
    if (!base::identical(library, "base")) {
      if (!base::inherits(result, "tbl_df")) {
        columns <- base::lapply(columns, function(column) if (base::inherits(column, "clock_time_point")) column else base::unname(column))
      }
      positions <- base::length(result) + base::seq_along(columns)
      return(library_assign(result, positions, columns, c(base::names(result), new_names), library))
    }
    if (base::inherits(result, "data.table")) {
      for (index in base::seq_along(columns)) data.table::set(result, j = new_names[[index]], value = columns[[index]])
      return(result)
    }
    frame_attributes <- base::attributes(result)
    frame_attributes[["row.names"]] <- base::.row_names_info(result, type = 0L)
    frame_attributes[["names"]] <- c(base::names(result), new_names)
    values <- base::unclass(result)
    values[base::length(values) + base::seq_along(columns)] <- columns
    base::attributes(values) <- frame_attributes
    values
  }

  lookup_columns_at <- function(value, key_positions, key_names, lookup, lookup_keys, lookup_outputs, new_names, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    schema <- inspected$descriptor$schema
    for (index in seq_along(key_positions)) {
      position <- key_positions[[index]]
      if (position < 1L || position > length(schema) || !identical(schema[[position]]$name, key_names[[index]])) {
        abort("stale-column", "the lookup key column no longer matches the R dataframe")
      }
    }
    if (length(schema) + length(new_names) > maximum_columns) {
      abort("invalid-view-query", sprintf(
        "Look up columns would exceed the supported R column limit of %s.", format(maximum_columns, big.mark = ",")
      ))
    }
    columns <- lookup_columns_values(value, key_positions, lookup, lookup_keys, lookup_outputs, new_names)
    lookup_columns_append(structural_snapshot(value, inspected$flavor, library), columns, new_names, library)
  }

  # Join two dataframes with typed keys, deterministic left-major ordering, coalesced right/full keys, and a
  # bounded output guard. This function is self-contained so generated R code embeds the same implementation.
  join_rows_frame <- function(left, right, join_type, keys, outputs, library = "base", summary = NULL) {
    if (!is.data.frame(left) || !is.data.frame(right)) {
      stop("Join tables requires two dataframes.", call. = FALSE)
    }
    if (inherits(left, "indexed_frame")) left <- collapse::unindex(left)
    if (inherits(right, "indexed_frame")) right <- collapse::unindex(right)
    if (!is.character(join_type) || length(join_type) != 1L || !join_type %in% c("inner", "left", "right", "full", "semi", "anti")) {
      stop("Join type must be inner, left, right, full, semi, or anti.", call. = FALSE)
    }
    join_kind <- function(column) {
      if (is.matrix(column) || is.array(column)) return("unknown")
      if (inherits(column, "clock_time_point") || inherits(column, "POSIXct")) return("datetime")
      if (inherits(column, "integer64")) return("integer")
      if (inherits(column, "Date")) return("date")
      if (inherits(column, "difftime")) return("duration")
      if (is.factor(column) || is.character(column)) return("string")
      if (is.list(column)) {
        for (value in column) {
          if (!is.null(value)) return(if (is.list(value) && !is.null(names(value))) "struct" else "list")
        }
        return("list")
      }
      switch(typeof(column), logical = "boolean", integer = "integer", double = "float", "unknown")
    }
    join_label <- function(kind) if (identical(kind, "string")) "text" else if (identical(kind, "boolean")) "Boolean" else kind
    join_fold <- function(name) {
      chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", gsub("[ßẞ]", "ss", enc2utf8(name), perl = TRUE))
    }
    private_prefix <- "__open_wrangler_internal_row_id_"
    all_left_names <- names(left)
    if (is.null(all_left_names)) all_left_names <- rep("", length(left))
    folded_left_names <- vapply(all_left_names, join_fold, character(1L), USE.NAMES = FALSE)
    visible_left <- which(!startsWith(folded_left_names, private_prefix))
    left_names <- all_left_names[visible_left]
    right_names <- names(right)
    if (is.null(right_names)) right_names <- rep("", length(right))
    for (name in right_names) {
      if (startsWith(join_fold(name), private_prefix)) {
        stop("Column names beginning with Open Wrangler's private row-identity prefix are reserved.", call. = FALSE)
      }
    }
    for (pair in list(list(left_names, "current data"), list(right_names, "right table"))) {
      duplicate <- anyDuplicated(pair[[1L]])
      if (duplicate > 0L) {
        stop(sprintf("Can't join rows because the %s has more than one column named '%s'.", pair[[2L]], pair[[1L]][[duplicate]]), call. = FALSE)
      }
    }
    left_kinds <- vapply(seq_along(left_names), function(index) join_kind(left[[visible_left[[index]]]]), character(1L), USE.NAMES = FALSE)
    right_kinds <- vapply(seq_along(right_names), function(index) join_kind(right[[index]]), character(1L), USE.NAMES = FALSE)
    key_types <- c("string", "integer", "boolean", "date")
    output_types <- c("string", "integer", "float", "boolean", "date", "datetime", "duration")
    key_plan <- vector("list", length(keys))
    for (index in seq_along(keys)) {
      pair <- keys[[index]]
      if (!is.character(pair) || length(pair) != 2L) stop("Join key pairs must contain two column names.", call. = FALSE)
      left_name <- pair[[1L]]
      right_name <- pair[[2L]]
      left_position <- match(left_name, left_names)
      if (is.na(left_position)) stop(sprintf("The current data has no column named '%s'.", left_name), call. = FALSE)
      left_kind <- left_kinds[[left_position]]
      if (!left_kind %in% key_types) {
        stop(sprintf("Join tables can match text, integer, Boolean or date keys, not %s column '%s'.", join_label(left_kind), left_name), call. = FALSE)
      }
      right_position <- match(right_name, right_names)
      if (is.na(right_position)) stop(sprintf("The right table has no column named '%s'.", right_name), call. = FALSE)
      right_kind <- right_kinds[[right_position]]
      if (!identical(right_kind, left_kind)) {
        stop(sprintf("Can't match '%s' (%s) with right column '%s' (%s). Key columns must have the same type.", left_name, join_label(left_kind), right_name, join_label(right_kind)), call. = FALSE)
      }
      key_plan[[index]] <- list(left_position = left_position, right_position = right_position, kind = left_kind, left_name = left_name, right_name = right_name)
    }
    output_plan <- vector("list", length(outputs))
    for (index in seq_along(outputs)) {
      pair <- outputs[[index]]
      if (!is.character(pair) || length(pair) != 2L) stop("Join outputs must contain two column names.", call. = FALSE)
      right_name <- pair[[1L]]
      new_name <- pair[[2L]]
      right_position <- match(right_name, right_names)
      if (is.na(right_position)) stop(sprintf("The right table has no column named '%s'.", right_name), call. = FALSE)
      right_kind <- right_kinds[[right_position]]
      if (!right_kind %in% output_types) {
        stop(sprintf("Join output column '%s' holds %s values, which can't be added.", right_name, join_label(right_kind)), call. = FALSE)
      }
      output_plan[[index]] <- list(right_position = right_position, right_name = right_name, new_name = new_name, kind = right_kind)
    }
    taken <- list()
    for (name in left_names) taken[[join_fold(name)]] <- name
    for (entry in output_plan) {
      folded <- join_fold(entry$new_name)
      if (!is.null(taken[[folded]])) stop(sprintf("Join tables would add '%s', but the data already has a column named '%s'.", entry$new_name, taken[[folded]]), call. = FALSE)
      taken[[folded]] <- entry$new_name
    }
    key_part <- function(column, kind, use_integer64) {
      missing <- is.na(column)
      values <- if (identical(kind, "string")) {
        as.character(column)
      } else if (identical(kind, "integer")) {
        if (use_integer64) as.character(column) else as.integer(column)
      } else if (identical(kind, "boolean")) {
        as.logical(column)
      } else {
        as.double(unclass(column))
      }
      values[missing] <- NA
      list(values = values, missing = missing)
    }
    left_rows <- nrow(left)
    right_rows <- nrow(right)
    left_codes <- rep(1, left_rows)
    right_codes <- rep(1, right_rows)
    bound <- 1
    for (plan in key_plan) {
      left_column <- left[[visible_left[[plan$left_position]]]]
      right_column <- right[[plan$right_position]]
      use_integer64 <- inherits(left_column, "integer64") || inherits(right_column, "integer64")
      left_part <- key_part(left_column, plan$kind, use_integer64)
      right_part <- key_part(right_column, plan$kind, use_integer64)
      distinct <- unique(c(left_part$values[!left_part$missing], right_part$values[!right_part$missing]))
      width <- max(length(distinct), 1L)
      lpart <- match(left_part$values, distinct)
      rpart <- match(right_part$values, distinct)
      if (bound * width > 2^53) {
        seen <- unique(c(left_codes[!is.na(left_codes)], right_codes[!is.na(right_codes)]))
        left_codes <- match(left_codes, seen)
        right_codes <- match(right_codes, seen)
        bound <- max(length(seen), 1)
      }
      left_codes <- (left_codes - 1) * width + lpart
      right_codes <- (right_codes - 1) * width + rpart
      bound <- bound * width
    }
    present_left <- which(!is.na(left_codes))
    present_right <- which(!is.na(right_codes))
    unique_left <- unique(left_codes[present_left])
    unique_right <- unique(right_codes[present_right])
    left_count <- if (length(present_left) > 0L) tabulate(match(left_codes[present_left], unique_left), nbins = length(unique_left)) else integer()
    right_count <- if (length(present_right) > 0L) tabulate(match(right_codes[present_right], unique_right), nbins = length(unique_right)) else integer()
    common_right <- if (length(unique_right) == 0L) integer() else match(unique_right, unique_left)
    shared <- which(!is.na(common_right))
    matched_left <- sum(as.double(left_count[common_right[shared]]))
    matched_right <- sum(as.double(right_count[shared]))
    matched_pairs <- sum(as.double(left_count[common_right[shared]]) * as.double(right_count[shared]))
    duplicate_right_rows <- sum(as.double(right_count[right_count > 1L]))
    unmatched_left <- left_rows - matched_left
    unmatched_right <- right_rows - matched_right
    if (!is.null(summary)) {
      summary$left_rows <- left_rows
      summary$right_rows <- right_rows
      summary$matched_left <- matched_left
      summary$unmatched_left <- unmatched_left
      summary$unmatched_right <- unmatched_right
      summary$matched_pairs <- matched_pairs
      summary$duplicate_right_rows <- duplicate_right_rows
    }
    predicted <- switch(
      join_type,
      inner = matched_pairs,
      left = matched_pairs + unmatched_left,
      right = matched_pairs + unmatched_right,
      full = matched_pairs + unmatched_left + unmatched_right,
      semi = matched_left,
      anti = left_rows - matched_left
    )
    if (predicted > 5000000) {
      stop(sprintf(
        "Join would produce %s rows, exceeding the limit of 5,000,000. Filter the inputs or choose a different join type before trying again.",
        format(predicted, big.mark = ",", scientific = FALSE, trim = TRUE)
      ), call. = FALSE)
    }
    right_group_for_left <- if (length(unique_right) == 0L) rep(NA_integer_, left_rows) else match(left_codes, unique_right)
    left_match_count <- integer(left_rows)
    visible_groups <- which(!is.na(right_group_for_left))
    if (length(visible_groups) > 0L) left_match_count[visible_groups] <- right_count[right_group_for_left[visible_groups]]
    right_groups <- if (length(present_right) > 0L) split(present_right, factor(match(right_codes[present_right], unique_right), levels = seq_along(unique_right))) else vector("list", length(unique_right))
    matched_left_rows <- which(left_match_count > 0L)
    matched_lpos <- integer()
    matched_rpos <- integer()
    if (length(matched_left_rows) > 0L) {
      matched_lpos <- rep(as.integer(matched_left_rows), left_match_count[matched_left_rows])
      matched_rpos <- as.integer(unlist(right_groups[right_group_for_left[matched_left_rows]], use.names = FALSE))
    }
    expand_left <- function() {
      if (left_rows == 0L) return(list(lpos = integer(), rpos = integer()))
      counts <- pmax(left_match_count, 1L)
      lpos <- rep(seq_len(left_rows), counts)
      rpos <- rep.int(-1L, length(lpos))
      rows_with_matches <- which(left_match_count > 0L)
      if (length(rows_with_matches) > 0L) {
        starts <- cumsum(c(1L, counts[-length(counts)]))
        slots <- sequence(counts[rows_with_matches], from = starts[rows_with_matches])
        rpos[slots] <- as.integer(unlist(right_groups[right_group_for_left[rows_with_matches]], use.names = FALSE))
      }
      list(lpos = as.integer(lpos), rpos = rpos)
    }
    if (join_type %in% c("semi", "anti")) {
      hit <- !is.na(left_codes) & !is.na(right_group_for_left)
      selected <- if (identical(join_type, "semi")) which(hit) else which(!hit)
      lpos_out <- as.integer(selected)
      rpos_out <- rep.int(-1L, length(selected))
    } else if (identical(join_type, "inner")) {
      lpos_out <- matched_lpos
      rpos_out <- matched_rpos
    } else if (identical(join_type, "left")) {
      expanded <- expand_left()
      lpos_out <- expanded$lpos
      rpos_out <- expanded$rpos
    } else {
      right_hit <- logical(right_rows)
      if (length(matched_rpos) > 0L) right_hit[matched_rpos] <- TRUE
      right_extra <- which(!right_hit)
      if (identical(join_type, "right")) {
        lpos_out <- c(matched_lpos, rep.int(-1L, length(right_extra)))
        rpos_out <- c(matched_rpos, as.integer(right_extra))
      } else {
        expanded <- expand_left()
        lpos_out <- c(expanded$lpos, rep.int(-1L, length(right_extra)))
        rpos_out <- c(expanded$rpos, as.integer(right_extra))
      }
    }
    take_column <- function(column, positions) {
      index <- positions
      index[index < 0L] <- NA_integer_
      column[index]
    }
    coalesce_key <- function(left_column, right_column, kind, lpos, rpos) {
      out_left <- take_column(left_column, lpos)
      if (!any(lpos < 0L)) return(out_left)
      need_right <- lpos < 0L
      out_right <- take_column(right_column, rpos[need_right])
      if (identical(kind, "string")) {
        combined <- as.character(out_left)
        combined[need_right] <- as.character(out_right)
        if (!is.factor(left_column)) return(combined)
        extra_levels <- if (is.factor(right_column)) levels(right_column) else unique(combined[!is.na(combined)])
        factor(combined, levels = c(levels(left_column), setdiff(extra_levels, levels(left_column))), ordered = is.ordered(left_column))
      } else if (identical(kind, "integer")) {
        if (inherits(left_column, "integer64") || inherits(right_column, "integer64")) {
          if (!requireNamespace("bit64", quietly = TRUE)) stop("The bit64 package is required to join 64-bit integer columns.", call. = FALSE)
          left_i64 <- if (inherits(left_column, "integer64")) out_left else bit64::as.integer64(out_left)
          right_i64 <- if (inherits(right_column, "integer64")) out_right else bit64::as.integer64(out_right)
          left_i64[need_right] <- right_i64
          left_i64
        } else {
          combined <- as.integer(out_left)
          combined[need_right] <- as.integer(out_right)
          combined
        }
      } else if (identical(kind, "boolean")) {
        combined <- as.logical(out_left)
        combined[need_right] <- as.logical(out_right)
        combined
      } else {
        combined <- as.double(unclass(out_left))
        combined[need_right] <- as.double(unclass(out_right))
        structure(combined, class = "Date")
      }
    }
    output_columns <- vector("list", length(left_names) + length(output_plan))
    output_names <- c(left_names, vapply(output_plan, `[[`, character(1L), "new_name", USE.NAMES = FALSE))
    key_positions <- vapply(key_plan, `[[`, integer(1L), "left_position")
    for (index in seq_along(left_names)) {
      source_column <- left[[visible_left[[index]]]]
      key_index <- match(index, key_positions)
      if (join_type %in% c("right", "full") && !is.na(key_index) && any(lpos_out < 0L)) {
        plan <- key_plan[[key_index]]
        output_columns[[index]] <- coalesce_key(source_column, right[[plan$right_position]], plan$kind, lpos_out, rpos_out)
      } else {
        output_columns[[index]] <- take_column(source_column, lpos_out)
      }
    }
    for (index in seq_along(output_plan)) {
      entry <- output_plan[[index]]
      output_columns[[length(left_names) + index]] <- take_column(right[[entry$right_position]], rpos_out)
    }
    total_rows <- length(lpos_out)
    if (inherits(left, "data.table")) {
      if (!requireNamespace("data.table", quietly = TRUE)) {
        stop("data.table is required to preserve a data.table.", call. = FALSE)
      }
      names(output_columns) <- output_names
      result <- data.table::as.data.table(output_columns)
      data.table::setnames(result, output_names)
      data.table::setattr(result, "row.names", .set_row_names(total_rows))
      return(result)
    }
    classes <- class(left)
    if (!identical(classes, "data.frame") && !inherits(left, "tbl_df")) classes <- "data.frame"
    structure(output_columns, names = output_names, row.names = .set_row_names(total_rows), class = classes)
  }

  # Append rows from another dataframe or lookup-style file with exact names and strict widening. This function is
  # self-contained so generated R code embeds the same implementation.
  append_rows_frame <- function(left, right, library = "base") {
    if (!is.data.frame(left) || !is.data.frame(right)) {
      stop("Append rows requires two dataframes.", call. = FALSE)
    }
    if (inherits(left, "indexed_frame")) left <- collapse::unindex(left)
    if (inherits(right, "indexed_frame")) right <- collapse::unindex(right)
    append_kind <- function(column) {
      if (is.matrix(column) || is.array(column)) return("unknown")
      if (inherits(column, "clock_time_point") || inherits(column, "POSIXct")) return("datetime")
      if (inherits(column, "integer64")) return("integer")
      if (inherits(column, "Date")) return("date")
      if (inherits(column, "difftime")) return("duration")
      if (is.factor(column) || is.character(column)) return("string")
      if (is.list(column)) {
        for (value in column) {
          if (!is.null(value)) return(if (is.list(value) && !is.null(names(value))) "struct" else "list")
        }
        return("list")
      }
      switch(typeof(column), logical = "boolean", integer = "integer", double = "float", "unknown")
    }
    append_label <- function(kind) if (identical(kind, "string")) "text" else if (identical(kind, "boolean")) "Boolean" else kind
    fold_name <- function(name) chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", name)
    left_names <- names(left)
    right_names <- names(right)
    if (is.null(left_names)) left_names <- rep("", length(left))
    if (is.null(right_names)) right_names <- rep("", length(right))
    if (any(startsWith(fold_name(right_names), "__open_wrangler_internal_row_id_"))) {
      stop("Column names beginning with Open Wrangler's private row-identity prefix are reserved.", call. = FALSE)
    }
    for (pair in list(list(left_names, "current data"), list(right_names, "appended data"))) {
      names_for_check <- pair[[1L]]
      duplicate <- anyDuplicated(names_for_check)
      if (duplicate > 0L) {
        stop(sprintf("Can't append rows because the %s has more than one column named '%s'.", pair[[2L]], names_for_check[[duplicate]]), call. = FALSE)
      }
    }
    left_types <- vapply(left, append_kind, character(1L))
    names(left_types) <- left_names
    right_types <- vapply(right, append_kind, character(1L))
    names(right_types) <- right_names
    supported <- c("string", "integer", "float", "boolean", "date", "datetime", "duration", "list", "struct")
    ordered <- c(left_names, right_names[!right_names %in% left_names])
    right_rows <- as.integer(nrow(right))
    plan <- lapply(ordered, function(name) {
      left_kind <- if (name %in% left_names) left_types[[name]] else NULL
      right_kind <- if (name %in% right_names) right_types[[name]] else NULL
      if (!is.null(left_kind) && !is.null(right_kind)) {
        common <- if (right_rows == 0L) {
          left_kind
        } else if (left_kind %in% supported && identical(left_kind, right_kind)) {
          left_kind
        } else if (!identical(left_kind, right_kind) && left_kind %in% c("integer", "float") &&
            right_kind %in% c("integer", "float")) {
          "float"
        } else {
          stop(sprintf(
            "Can't append column '%s': incompatible types %s (current data) and %s (appended data). Convert one side to a compatible type first.",
            name, append_label(left_kind), append_label(right_kind)
          ), call. = FALSE)
        }
      } else {
        common <- if (!is.null(left_kind)) left_kind else right_kind
        if (!common %in% supported) {
          stop(sprintf("Can't append column '%s': unsupported column type %s.", name, append_label(common)), call. = FALSE)
        }
      }
      list(name = name, kind = common, left = left_kind, right = right_kind)
    })
    missing_like <- function(column, count) if (count == 0L) column[integer()] else column[rep(NA_integer_, count)]
    as_int64 <- function(column) if (inherits(column, "integer64")) column else bit64::as.integer64(column)
    as_posix_utc <- function(column) {
      if (inherits(column, "POSIXct")) return(column)
      converted <- tryCatch(clock::as_date_time(column, zone = "UTC"), error = function(error) NULL)
      if (is.null(converted)) stop("Can't convert clock timestamps to POSIXct for append.", call. = FALSE)
      converted
    }
    concat_values <- function(left_column, right_column, kind) {
      if (identical(kind, "string")) {
        if (!is.factor(left_column) || !is.factor(right_column)) return(c(as.character(left_column), as.character(right_column)))
        levels_out <- c(levels(left_column), setdiff(levels(right_column), levels(left_column)))
        return(factor(
          c(as.character(left_column), as.character(right_column)), levels = levels_out,
          ordered = is.ordered(left_column) && is.ordered(right_column)
        ))
      }
      if (identical(kind, "integer")) {
        if (inherits(left_column, "integer64") || inherits(right_column, "integer64")) {
          left_values <- as_int64(left_column)
          right_values <- as_int64(right_column)
          return(structure(c(unclass(left_values), unclass(right_values)), class = "integer64"))
        }
        return(as.integer(c(left_column, right_column)))
      }
      if (identical(kind, "float")) return(as.double(c(suppressWarnings(as.double(left_column)), suppressWarnings(as.double(right_column)))))
      if (identical(kind, "boolean")) return(as.logical(c(left_column, right_column)))
      if (identical(kind, "date")) return(structure(c(as.double(left_column), as.double(right_column)), class = "Date"))
      if (identical(kind, "datetime")) {
        if (inherits(left_column, "clock_time_point") && inherits(right_column, "clock_time_point")) {
          return(vctrs::vec_c(left_column, right_column))
        }
        left_posix <- as_posix_utc(left_column)
        result <- structure(c(as.double(left_posix), as.double(as_posix_utc(right_column))), class = c("POSIXct", "POSIXt"))
        zone <- if (inherits(left_column, "POSIXct")) attr(left_column, "tzone", exact = TRUE) else attr(left_posix, "tzone", exact = TRUE)
        if (!is.null(zone)) attr(result, "tzone") <- zone
        return(result)
      }
      if (identical(kind, "duration")) {
        units_out <- attr(left_column, "units", exact = TRUE)
        if (is.null(units_out)) units_out <- "secs"
        return(as.difftime(c(as.double(left_column, units = units_out), as.double(right_column, units = units_out)), units = units_out))
      }
      if (kind %in% c("list", "struct")) {
        result <- c(unclass(left_column), unclass(right_column))
        classes <- class(left_column)
        if (!identical(classes, "list") && !is.null(classes)) class(result) <- classes
        return(result)
      }
      stop(sprintf("Can't append column values of unsupported type %s.", append_label(kind)), call. = FALSE)
    }
    if (right_rows == 0L && identical(ordered, left_names)) return(left)
    output <- lapply(plan, function(entry) {
      name <- entry$name
      kind <- entry$kind
      if (right_rows == 0L) {
        if (!is.null(entry$left)) return(left[[name]])
        return(missing_like(right[[name]], nrow(left)))
      }
      if (!is.null(entry$left) && !is.null(entry$right)) return(concat_values(left[[name]], right[[name]], kind))
      if (!is.null(entry$left)) {
        left_column <- left[[name]]
        return(concat_values(left_column, missing_like(left_column, right_rows), kind))
      }
      right_column <- right[[name]]
      concat_values(missing_like(right_column, nrow(left)), right_column, kind)
    })
    names(output) <- ordered
    total <- as.integer(nrow(left)) + right_rows
    row_names <- if (right_rows == 0L) attr(left, "row.names", exact = TRUE) else .set_row_names(total)
    if (inherits(left, "data.table")) {
      if (!requireNamespace("data.table", quietly = TRUE)) stop("data.table is required to append rows to a data.table.", call. = FALSE)
      data.table::setDT(output)
      data.table::setnames(output, ordered)
      data.table::setattr(output, "row.names", row_names)
      return(output)
    }
    classes <- class(left)
    if (!identical(classes, "data.frame") && !inherits(left, "tbl_df")) classes <- "data.frame"
    structure(output, names = ordered, row.names = row_names, class = classes)
  }

  append_rows_at <- function(value, right, library = "base") {
    if (!is.data.frame(right)) {
      abort("invalid-view-query", "Append rows requires a dataframe variable to append.")
    }
    normalized_right <- tryCatch(
      normalize_supported_frame(right),
      openwrangler_r_frame_error = function(error) abort("invalid-view-query", conditionMessage(error))
    )
    tryCatch(append_rows_frame(value, normalized_right, library), error = function(error) {
      if (inherits(error, "openwrangler_r_frame_error")) stop(error)
      abort("invalid-view-query", conditionMessage(error))
    })
  }

  join_rows_at <- function(value, right, join_type, keys, outputs, library = "base", summary = NULL) {
    if (!is.data.frame(right)) {
      abort("invalid-view-query", "Join tables requires a dataframe variable to join.")
    }
    normalized_right <- tryCatch(
      normalize_supported_frame(right),
      openwrangler_r_frame_error = function(error) abort("invalid-view-query", conditionMessage(error))
    )
    tryCatch(join_rows_frame(value, normalized_right, join_type, keys, outputs, library, summary), error = function(error) {
      if (inherits(error, "openwrangler_r_frame_error")) stop(error)
      abort("invalid-view-query", conditionMessage(error))
    })
  }

  capture_join_result <- function(
    value,
    source_capture,
    left_positions,
    output_ids,
    new_names,
    coalesced_positions = integer()
  ) {
    validate_capture(source_capture)
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    source_count <- length(source_schema)
    if (
      !is.numeric(left_positions) || anyNA(left_positions) || length(left_positions) == 0L ||
        any(left_positions < 1L) || any(left_positions > source_count) ||
        any(left_positions != floor(left_positions)) || anyDuplicated(left_positions)
    ) {
      abort("internal-error", "a joined R frame has invalid retained-left positions")
    }
    left_positions <- as.integer(left_positions)
    left_count <- length(left_positions)
    if (
      !is.character(output_ids) || anyNA(output_ids) || length(output_ids) < left_count ||
        !is.character(new_names) || anyNA(new_names) || length(new_names) != length(output_ids) - left_count
    ) {
      abort("internal-error", "a joined R frame has invalid output identities or names")
    }
    output_ids <- vapply(seq_along(output_ids), function(index) {
      bounded_utf8(output_ids[[index]], sprintf("output_ids[[%d]]", index), maximum_column_id_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (
      any(output_ids == "") || anyDuplicated(output_ids) ||
        !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
    ) {
      abort("internal-error", "a joined R frame has invalid output identities")
    }
    source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (!identical(output_ids[seq_len(left_count)], source_ids[left_positions])) {
      abort("internal-error", "a joined R frame changed a left column identity")
    }
    if (any(output_ids[seq_len(left_count) + left_count] %in% source_ids)) {
      abort("internal-error", "a joined R frame reused a source identity for a right output")
    }
    if (
      !is.numeric(coalesced_positions) || anyNA(coalesced_positions) ||
        any(coalesced_positions < 1L) || any(coalesced_positions > left_count) ||
        any(coalesced_positions != floor(coalesced_positions)) || anyDuplicated(coalesced_positions)
    ) {
      abort("internal-error", "a joined R frame has invalid coalesced-key positions")
    }
    coalesced_positions <- as.integer(coalesced_positions)
    captured <- capture_frame(value, preserve_data_table_element_names = TRUE, owned = TRUE)
    if (!identical(captured$descriptor$dataframeFlavor, source_capture$descriptor$dataframeFlavor)) {
      abort("internal-error", "a joined R frame changed dataframe family")
    }
    output_schema <- plain_metadata_storage(captured$descriptor$schema)
    if (length(output_schema) != length(output_ids)) {
      abort("internal-error", "a joined R frame changed its output width")
    }
    expected_names <- c(
      vapply(left_positions, function(position) source_schema[[position]]$name, character(1L), USE.NAMES = FALSE),
      new_names
    )
    actual_names <- vapply(output_schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (!identical(actual_names, expected_names)) {
      abort("internal-error", "a joined R frame changed its output column names")
    }
    for (index in seq_len(left_count)) {
      source_column <- source_schema[[left_positions[[index]]]]
      output_column <- output_schema[[index]]
      if (index %in% coalesced_positions) {
        if (
          !identical(output_column$type, source_column$type) ||
            !identical(source_column$semantics$kind, output_column$semantics$kind) &&
              !(source_column$semantics$kind %in% c("character", "factor") && output_column$semantics$kind %in% c("character", "factor")) &&
              !(source_column$semantics$kind %in% c("integer", "integer64") && output_column$semantics$kind %in% c("integer", "integer64"))
        ) {
          abort("internal-error", "a joined R frame changed a coalesced key type incompatibly")
        }
      } else if (
        !identical(output_column$rawType, source_column$rawType) ||
          !identical(output_column$type, source_column$type) ||
          !identical(output_column$semantics, source_column$semantics)
      ) {
        abort("internal-error", "a joined R frame changed a retained left column type")
      }
      output_schema[[index]]$nullable <- isTRUE(source_column$nullable) ||
        column_has_missing(captured$snapshot[[index]], output_column$semantics)
    }
    for (index in seq_len(length(output_ids) - left_count)) {
      output_index <- left_count + index
      output_column <- output_schema[[output_index]]
      if (nested_kind(output_column$semantics)) {
        abort("internal-error", "a joined R frame produced a nested output column")
      }
      output_schema[[output_index]]$nullable <- column_has_missing(
        captured$snapshot[[output_index]], output_column$semantics
      )
    }
    generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    for (index in seq_along(output_schema)) {
      output_schema[[index]]$id <- output_ids[[index]]
      output_schema[[index]]$position <- index - 1L
    }
    descriptor <- captured$descriptor
    descriptor$schema <- json_array(output_schema)
    descriptor$frameSemantics$keyColumnIds <- json_array(character())
    descriptor$frameSemantics$rowNames <- "positional"
    old_id_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_id_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    metadata_bytes <- captured$metadataBytes
    if (new_id_bytes > old_id_bytes) {
      budget <- new_payload_budget(metadata_bytes)
      spend_payload_budget(budget, new_id_bytes - old_id_bytes, "joined R column identities")
      metadata_bytes <- budget$used
    }
    output_rows <- as.double(descriptor$shape$rows)
    source_domain <- as.double(source_capture$rowIdentityDomain)
    row_identity_domain <- source_domain + output_rows
    if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
      abort(
        "operation-output-too-large",
        sprintf("Join tables cannot expand the R row-identity domain beyond %s rows", format(maximum_rows))
      )
    }
    result <- new.env(parent = emptyenv())
    result$mode <- "isolated"
    result$snapshot <- captured$snapshot
    result$sourceReader <- NULL
    result$descriptor <- descriptor
    set_sequential_row_origins(result, output_rows, row_identity_domain, source_domain)
    result$metadataBytes <- metadata_bytes
    result$metrics <- captured$metrics
    result$sortCache <- new_sort_cache()
    finish_capture(result)
  }

  materialize_page <- function(
    capture,
    row_offset = 0L,
    row_limit = 100L,
    column_offset = 0L,
    column_limit = 100L
  ) {
    validate_capture(capture)
    frame <- read_capture_frame(capture, validated = TRUE)
    window <- resolve_page_window(
      capture$descriptor,
      row_offset,
      row_limit,
      column_offset,
      column_limit
    )
    materialize_rows(
      capture,
      frame,
      direct_row_positions(capture, window),
      window,
      validated = TRUE
    )
  }

  materialize_view_page <- function(
    capture,
    view_query = list(filters = list(), sorts = list()),
    row_offset = 0L,
    row_limit = 100L,
    column_offset = 0L,
    column_limit = 100L,
    filter_cache = NULL
  ) {
    validate_capture(capture)
    frame <- read_capture_frame(capture, validated = TRUE)
    view <- view_row_positions(capture, frame, view_query, apply_sorts = TRUE, filter_cache = filter_cache)
    total_rows <- view$totalRows
    window <- resolve_page_window(
      capture$descriptor,
      row_offset,
      row_limit,
      column_offset,
      column_limit,
      visible_rows = total_rows
    )
    row_positions <- if (window$rowCount == 0L) {
      integer()
    } else if (is.null(view$rows)) {
      direct_row_positions(capture, window)
    } else {
      logical_rows <- seq.int(as.integer(window$rowOffset) + 1L, length.out = window$rowCount)
      view$rows[logical_rows]
    }
    materialize_rows(capture, frame, row_positions, window, total_rows, validated = TRUE)
  }

  capture_metrics <- function(capture) {
    validate_capture(capture)
    metrics <- capture$metrics
    list(
      nullableScans = metrics$nullableScans,
      sourceReads = metrics$sourceReads,
      directPageSlices = metrics$directPageSlices,
      directRowPositions = metrics$directRowPositions,
      sortOrderBuilds = metrics$sortOrderBuilds,
      sortOrderRows = metrics$sortOrderRows,
      sortColumnSnapshots = metrics$sortColumnSnapshots,
      profileColumns = metrics$profileColumns,
      datasetProfiles = metrics$datasetProfiles,
      cachedSortRows = length(capture$sortCache$rowPositions),
      cachedSortColumns = length(capture$sortCache$columns),
      cachedSortBytes = capture$sortCache$bytes
    )
  }

  encode_contract <- function(value) {
    if (!requireNamespace("jsonlite", quietly = TRUE)) {
      abort("missing-package", "jsonlite is required to encode an R frame page")
    }
    payload <- jsonlite::toJSON(
      value,
      auto_unbox = TRUE,
      digits = NA,
      na = "null",
      null = "null",
      pretty = FALSE
    )
    if (nchar(payload, type = "bytes") > maximum_payload_bytes) {
      abort("payload-too-large", sprintf("the encoded page exceeds %d bytes", maximum_payload_bytes))
    }
    enc2utf8(as.character(payload))
  }

  encode_page <- function(...) {
    encode_contract(materialize_page(...))
  }

  encode_view_page <- function(...) {
    encode_contract(materialize_view_page(...))
  }

  csv_preserve_quoted_cr <- function(raw_bytes, quote_char) {
    if (!nzchar(quote_char)) return(list(bytes = raw_bytes, marker = NULL))
    quotes <- which(raw_bytes == charToRaw(quote_char))
    carriage_returns <- which(raw_bytes == as.raw(13L))
    inside <- if (length(quotes) && length(carriage_returns)) {
      carriage_returns[findInterval(carriage_returns, quotes) %% 2L == 1L]
    } else {
      integer()
    }
    if (length(inside) == 0L) return(list(bytes = raw_bytes, marker = NULL))
    text <- rawToChar(raw_bytes)
    code_point <- 57344L
    while (grepl(intToUtf8(code_point), text, fixed = TRUE, useBytes = TRUE)) code_point <- code_point + 1L
    marker <- intToUtf8(code_point)
    marker_bytes <- charToRaw(marker)
    delta <- integer(length(raw_bytes))
    delta[inside] <- length(marker_bytes) - 1L
    offsets <- c(0L, cumsum(delta))[seq_along(raw_bytes)]
    output <- raw(length(raw_bytes) + sum(delta))
    output[seq_along(raw_bytes) + offsets] <- raw_bytes
    positions <- rep(seq_along(raw_bytes)[inside] + offsets[inside], each = length(marker_bytes)) +
      rep(seq_len(length(marker_bytes)) - 1L, times = length(inside))
    output[positions] <- marker_bytes
    list(bytes = output, marker = marker)
  }

  csv_restore_quoted_cr <- function(frame, marker) {
    if (is.null(marker)) return(frame)
    names(frame) <- gsub(marker, "\r", names(frame), fixed = TRUE)
    for (index in seq_along(frame)) {
      if (is.character(frame[[index]])) frame[[index]] <- gsub(marker, "\r", frame[[index]], fixed = TRUE)
    }
    frame
  }

  resolve_expression_condition <- function(condition, descriptor) {
    if (!is.list(condition)) abort("invalid-view-query", "expression condition must be an object")
    resolved <- resolve_view_query(list(
      filters = list(list(
        column = condition$column,
        type = condition$columnType,
        predicates = list(condition$predicate)
      )),
      sorts = list()
    ), descriptor)
    filter <- resolved$filters[[1L]]
    column <- descriptor$schema[[filter$position]]
    list(
      position = as.integer(filter$position),
      columnId = column$id,
      name = column$name,
      type = column$type,
      semanticsKind = column$semantics$kind,
      units = column$semantics$units,
      clock = column$semantics$clock,
      precision = column$semantics$precision,
      predicate = filter$predicates[[1L]]
    )
  }

  }), envir = envir)
  invisible(NULL)
}
