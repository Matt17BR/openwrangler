# Reshape, numeric, datetime, fill, and structure transforms attached into openwrangler_r_frame_contract.
openwrangler_r_frame_transforms_reshape_attach <- function(envir) {
  evalq({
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

      snapshot <- structural_snapshot(value, inspected$flavor, library)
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

      snapshot <- structural_snapshot(value, inspected$flavor, library)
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
