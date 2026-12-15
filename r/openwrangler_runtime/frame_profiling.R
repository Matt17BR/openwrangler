openwrangler_r_frame_profiling_attach <- function(envir) {
  evalq({
    duration_microseconds_text <- function(text) {
      negative <- startsWith(text, "-")
      unsigned <- sub("^[+-]", "", text)
      parts <- strsplit(unsigned, ".", fixed = TRUE)[[1L]]
      whole <- if (length(parts) == 0L || identical(parts[[1L]], "")) "0" else parts[[1L]]
      fraction <- if (length(parts) < 2L) "" else parts[[2L]]
      fraction <- paste0(fraction, strrep("0", 6L - nchar(fraction, type = "bytes")))
      digits <- paste0(whole, fraction)
      digits <- sub("^0+(?=[0-9])", "", digits, perl = TRUE)
      if (negative && !identical(digits, "0")) paste0("-", digits) else digits
    }
  
    validate_duration_microseconds <- function(text, label) {
      microseconds <- duration_microseconds_text(text)
      if (
        compare_integer_text(microseconds, "-86399999913600000000") < 0L ||
          compare_integer_text(microseconds, "86399999999999999999") > 0L
      ) {
        abort("invalid-view-value", sprintf("%s is outside the supported duration range", label))
      }
      invisible(NULL)
    }
  
    parse_duration_seconds <- function(value, label) {
      text <- bounded_utf8(as.character(value), label)
      if (grepl("^[+-]?(?:[0-9]+(?:\\.[0-9]{0,6})?|\\.[0-9]{1,6})\\z", text, perl = TRUE)) {
        validate_duration_microseconds(text, label)
        return(parse_finite_number(text, label))
      }
      match <- regexec("^(?:(-?[0-9]+) days?, )?([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\\.([0-9]{1,6}))?\\z", text, perl = TRUE)
      parts <- regmatches(text, match)[[1L]]
      if (length(parts) == 0L) abort("invalid-view-value", sprintf("%s is not a valid duration", label))
      hours <- as.integer(parts[[3L]])
      minutes <- as.integer(parts[[4L]])
      seconds <- as.integer(parts[[5L]])
      if (hours > 23L || minutes > 59L || seconds > 59L) {
        abort("invalid-view-value", sprintf("%s has invalid duration fields", label))
      }
      days_text <- if (identical(parts[[2L]], "")) "0" else normalize_integer_text(parts[[2L]], label)
      if (
        compare_integer_text(days_text, "-999999999") < 0L ||
          compare_integer_text(days_text, "999999999") > 0L
      ) {
        abort("invalid-view-value", sprintf("%s is outside the supported duration range", label))
      }
      days <- as.double(days_text)
      fraction <- if (length(parts) < 6L || identical(parts[[6L]], "")) 0 else as.double(paste0("0.", parts[[6L]]))
      days * 86400 + hours * 3600 + minutes * 60 + seconds + fraction
    }
  
    duration_unit_seconds <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)
  
    primitive_view_key <- function(value, descriptor, label) {
      semantics <- descriptor$semantics
      type <- descriptor$type
      if (type == "string") return(bounded_utf8(as.character(value), label))
      if (type == "integer") {
        text <- normalize_integer_text(value, label)
        if (semantics$kind == "integer64") return(validate_integer64_text(text, label))
        number <- suppressWarnings(as.double(text))
        if (!is.finite(number) || number < -2147483647 || number > 2147483647) {
          abort("invalid-view-value", sprintf("%s is outside the R integer range", label))
        }
        return(as.character(as.integer(number)))
      }
      if (type == "float") return(parse_finite_number(value, label, allow_infinity = TRUE))
      if (type == "boolean") return(if (parse_boolean(value, label)) "TRUE" else "FALSE")
      if (type == "date") return(parse_date_key(value, label))
      if (identical(semantics$kind, "clock_datetime")) return(clock_parse(value, semantics, label))
      if (type == "datetime") return(parse_datetime_key(value, semantics, label))
      if (type == "duration") {
        seconds <- parse_duration_seconds(value, label)
        return(seconds / duration_unit_seconds[[semantics$units]])
      }
      abort("invalid-view-value", sprintf("%s targets an unsupported R column type", label))
    }
  
    typed_selection_key <- function(token, descriptor, label) {
      token <- exact_named_list(token, c("kind", "version", "columnType", "cell"), label)
      if (!identical(token$kind, "typedSelection") || !identical(token$version, 1L)) {
        abort("invalid-view-value", sprintf("%s is not a versioned typed selection", label))
      }
      if (!identical(token$columnType, descriptor$type)) {
        abort("invalid-view-value", sprintf("%s does not match the R column type", label))
      }
      cell <- exact_named_list_optional(
        token$cell,
        c("kind", "raw", "display", "isNull", "isNaN"),
        "sign",
        paste0(label, "$cell")
      )
      if (!identical(cell$isNull, FALSE) || !identical(cell$isNaN, FALSE)) {
        abort("invalid-view-value", sprintf("%s must represent a present scalar", label))
      }
      expected_kind <- switch(
        descriptor$semantics$kind,
        logical = "boolean",
        integer = "integer",
        integer64 = "integer",
        double = c("number", "infinity"),
        character = "string",
        factor = "string",
        date = "date",
        datetime = "datetime",
        clock_datetime = "datetime",
        difftime = "duration"
      )
      if (!cell$kind %in% expected_kind) abort("invalid-view-value", sprintf("%s has an incompatible cell kind", label))
      if (identical(cell$kind, "infinity")) {
        if (!is.null(cell$raw) || !cell$sign %in% c(-1L, 1L)) {
          abort("invalid-view-value", sprintf("%s has invalid infinity data", label))
        }
        return(if (cell$sign < 0L) -Inf else Inf)
      }
      if (identical(descriptor$semantics$kind, "clock_datetime")) {
        raw <- validate_integer64_text(normalize_integer_text(cell$raw, label), label)
        if (!identical(raw, cell$raw) || !identical(clock_parse(cell$display, descriptor$semantics, label), raw)) {
          abort("invalid-view-value", sprintf("%s does not match the timestamp's precision and timezone meaning", label))
        }
        return(raw)
      }
      if (descriptor$semantics$kind %in% c("datetime", "difftime")) {
        return(parse_finite_number(cell$raw, label))
      }
      primitive_view_key(cell$raw, descriptor, label)
    }
  
    view_value_key <- function(value, descriptor, label) {
      if (is.list(value) && !is.null(names(value))) return(typed_selection_key(value, descriptor, label))
      primitive_view_key(value, descriptor, label)
    }
  
    resolve_view_query <- function(view_query, descriptor) {
      view_query <- exact_named_list_optional(view_query, c("filters", "sorts"), "logic", "view_query")
      logic <- if ("logic" %in% names(view_query)) {
        scalar_choice(view_query$logic, c("and", "or"), "view_query$logic")
      } else {
        "and"
      }
      if (
        !is.list(view_query$filters) || is.object(view_query$filters) || !is.null(attributes(view_query$filters)) ||
          length(view_query$filters) > maximum_filters
      ) {
        abort("invalid-view-query", sprintf("view_query$filters may contain at most %d filters", maximum_filters))
      }
      filters <- lapply(seq_along(view_query$filters), function(index) {
        label <- sprintf("view_query$filters[[%d]]", index)
        filter <- exact_named_list_optional(
          view_query$filters[[index]],
          c("column", "type", "predicates"),
          c("logic", "valueFilter"),
          label
        )
        resolved <- resolve_column_reference(filter$column, descriptor, paste0(label, "$column"))
        column_descriptor <- descriptor$schema[[resolved$position]]
        if (!identical(filter$type, column_descriptor$type)) {
          abort("invalid-view-query", sprintf("%s$type does not match the captured schema", label))
        }
        filter_logic <- if ("logic" %in% names(filter)) {
          scalar_choice(filter$logic, c("and", "or"), paste0(label, "$logic"))
        } else {
          "and"
        }
        if (
          !is.list(filter$predicates) || is.object(filter$predicates) || !is.null(attributes(filter$predicates)) ||
            length(filter$predicates) > maximum_predicates_per_filter
        ) {
          abort("invalid-view-query", sprintf("%s$predicates is too large", label))
        }
        predicates <- lapply(seq_along(filter$predicates), function(predicate_index) {
          predicate_label <- sprintf("%s$predicates[[%d]]", label, predicate_index)
          predicate <- exact_named_list_optional(
            filter$predicates[[predicate_index]],
            c("kind", "operator"),
            c("value", "secondValue"),
            predicate_label
          )
          if (!identical(predicate$kind, "predicate") || !predicate$operator %in% predicate_operators[[filter$type]]) {
            abort("invalid-view-query", sprintf("%s has an unsupported operator", predicate_label))
          }
          nullary <- predicate$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
          if (!nullary && !"value" %in% names(predicate)) {
            abort("invalid-view-query", sprintf("%s requires value", predicate_label))
          }
          if (identical(predicate$operator, "between") && !"secondValue" %in% names(predicate)) {
            abort("invalid-view-query", sprintf("%s requires secondValue", predicate_label))
          }
          if ("value" %in% names(predicate)) {
            predicate$valueKey <- view_value_key(predicate$value, column_descriptor, paste0(predicate_label, "$value"))
          }
          if ("secondValue" %in% names(predicate)) {
            predicate$secondValueKey <- view_value_key(
              predicate$secondValue,
              column_descriptor,
              paste0(predicate_label, "$secondValue")
            )
          }
          predicate
        })
        value_filter <- NULL
        if ("valueFilter" %in% names(filter)) {
          if (nested_kind(column_descriptor$semantics)) abort("invalid-view-query", "Nested columns support missing-value predicates only")
          value_filter <- exact_named_list_optional(
            filter$valueFilter,
            c("kind", "selectedValues", "includeNulls", "includeNaN"),
            "search",
            paste0(label, "$valueFilter")
          )
          if (!identical(value_filter$kind, "values")) {
            abort("invalid-view-query", sprintf("%s$valueFilter has an invalid kind", label))
          }
          if (
            !is.list(value_filter$selectedValues) || is.object(value_filter$selectedValues) ||
              !is.null(attributes(value_filter$selectedValues)) ||
              length(value_filter$selectedValues) > maximum_selected_values_per_filter ||
              !is.logical(value_filter$includeNulls) || length(value_filter$includeNulls) != 1L ||
              !is.logical(value_filter$includeNaN) || length(value_filter$includeNaN) != 1L
          ) {
            abort("invalid-view-query", sprintf("%s$valueFilter is invalid", label))
          }
          value_filter$selectedKeys <- vapply(
            seq_along(value_filter$selectedValues),
            function(value_index) view_value_key(
              value_filter$selectedValues[[value_index]],
              column_descriptor,
              sprintf("%s$valueFilter$selectedValues[[%d]]", label, value_index)
            ),
            if (column_descriptor$semantics$kind %in% c("double", "datetime", "difftime")) double(1L) else character(1L),
            USE.NAMES = FALSE
          )
        }
        list(
          position = resolved$position,
          columnId = resolved$columnId,
          logic = filter_logic,
          predicates = predicates,
          valueFilter = value_filter
        )
      })
      list(logic = logic, filters = filters, sorts = resolve_sort_rules(view_query$sorts, descriptor))
    }
  
    ascii_fold <- function(value) {
      if (length(value) <= 1L) {
        return(chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", value))
      }
      result <- character(length(value))
      start <- 1
      while (start <= length(value)) {
        count <- min(maximum_profile_chunk_rows, length(value) - start + 1L)
        positions <- seq.int(start, length.out = count)
        batch <- value[positions]
        distinct <- unique(batch)
        result[positions] <- if (length(distinct) == length(batch)) {
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", batch)
        } else {
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", distinct)[match(batch, distinct)]
        }
        start <- start + count
      }
      attributes(result) <- attributes(value)
      result
    }
  
    compare_integer_keys <- function(keys, target, operator) {
      # Column keys are canonical decimal strings; never round them through double.
      target <- normalize_integer_text(target, "integer comparison value")
      if (identical(operator, "equals")) return(keys == target)
      if (identical(operator, "notEquals")) return(keys != target)
      negative <- startsWith(keys, "-")
      target_negative <- startsWith(target, "-")
      digits <- keys
      digits[negative] <- substring(keys[negative], 2L)
      target_digits <- if (target_negative) substring(target, 2L) else target
      lengths <- nchar(digits, type = "bytes")
      target_length <- nchar(target_digits, type = "bytes")
      magnitude <- as.integer(lengths > target_length) - as.integer(lengths < target_length)
      equal_width <- which(lengths == target_length)
      if (length(equal_width) > 0L) {
        values <- c(digits[equal_width], target_digits)
        ranks <- integer(length(values))
        ranks[order(values, method = "radix")] <- seq_along(values)
        target_rank <- ranks[[length(ranks)]]
        magnitude[equal_width] <- ifelse(digits[equal_width] == target_digits, 0L,
          ifelse(ranks[-length(ranks)] < target_rank, -1L, 1L))
      }
      comparisons <- ifelse(negative != target_negative, ifelse(negative, -1L, 1L),
        if (target_negative) -magnitude else magnitude)
      switch(
        operator,
        gt = comparisons > 0L,
        gte = comparisons >= 0L,
        lt = comparisons < 0L,
        lte = comparisons <= 0L
      )
    }
  
    predicate_mask <- function(column, descriptor, predicate) {
      semantics <- descriptor$semantics
      missing <- profile_missing_masks(column, semantics)
      operator <- predicate$operator
      if (identical(operator, "isNull")) return(missing$null)
      if (identical(operator, "isNotNull")) return(!missing$null)
      if (identical(operator, "isNaN")) return(missing$nan)
      if (identical(operator, "isNotNaN")) return(!missing$nan)
  
      present <- !missing$null & !missing$nan
      present_indices <- which(present)
      native_numeric <- semantics$kind %in% c("double", "datetime", "difftime")
      keys <- if (native_numeric || semantics$kind %in% c("integer", "date")) NULL else profile_value_keys(column, semantics, present_indices)
      result <- rep(FALSE, storage_length(column))
      if (length(present_indices) == 0L) return(result)
      if (operator %in% c("contains", "startsWith", "endsWith")) {
        values <- unique(keys)
        target <- predicate$valueKey
        matched <- if (identical(operator, "contains")) {
          grepl(ascii_fold(target), ascii_fold(values), fixed = TRUE)
        } else if (identical(operator, "startsWith")) {
          startsWith(values, target)
        } else {
          endsWith(values, target)
        }
        result[present_indices] <- matched[match(keys, values)]
        return(result)
      }
      compare <- function(target, comparison_operator) {
        if (semantics$kind %in% c("integer64", "clock_datetime")) {
          compare_integer_keys(keys, target, comparison_operator)
        } else if (descriptor$type %in% c("integer", "float", "date", "datetime", "duration")) {
          left <- if (identical(semantics$kind, "double")) column[present_indices] else numeric_profile_values(column, semantics, present_indices)
          right <- if (native_numeric) target else suppressWarnings(as.double(target))
          switch(
            comparison_operator,
            equals = left == right,
            notEquals = left != right,
            gt = left > right,
            gte = left >= right,
            lt = left < right,
            lte = left <= right
          )
        } else {
          switch(
            comparison_operator,
            equals = keys == target,
            notEquals = keys != target,
            gt = keys > target,
            gte = keys >= target,
            lt = keys < target,
            lte = keys <= target
          )
        }
      }
      result[present_indices] <- if (identical(operator, "between")) {
        compare(predicate$valueKey, "gte") & compare(predicate$secondValueKey, "lte")
      } else {
        compare(predicate$valueKey, operator)
      }
      result
    }
  
    filter_row_positions <- function(frame, descriptor, resolved) {
      row_count <- descriptor$shape$rows
      rows_mask <- NULL
      for (filter in resolved$filters) {
        column <- frame[[filter$position]]
        semantics <- descriptor$schema[[filter$position]]$semantics
        column_mask <- NULL
        value_filter <- filter$valueFilter
        if (!is.null(value_filter) && (
          length(value_filter$selectedKeys) > 0L || isTRUE(value_filter$includeNulls) || isTRUE(value_filter$includeNaN)
        )) {
          missing <- profile_missing_masks(column, semantics)
          current <- rep(FALSE, row_count)
          present_indices <- which(!missing$null & !missing$nan)
          if (length(value_filter$selectedKeys) > 0L && length(present_indices) > 0L) {
            keys <- if (identical(semantics$kind, "double")) column[present_indices] else if (semantics$kind %in% c("datetime", "difftime")) {
              numeric_profile_values(column, semantics, present_indices)
            } else profile_value_keys(column, semantics, present_indices)
            current[present_indices] <- keys %in% value_filter$selectedKeys
          }
          if (isTRUE(value_filter$includeNulls)) current <- current | missing$null
          if (isTRUE(value_filter$includeNaN)) current <- current | missing$nan
          column_mask <- current
        }
        for (predicate in filter$predicates) {
          current <- predicate_mask(
            column,
            descriptor$schema[[filter$position]],
            predicate
          )
          column_mask <- if (is.null(column_mask)) current else if (identical(filter$logic, "or")) {
            column_mask | current
          } else column_mask & current
        }
        if (!is.null(column_mask)) {
          rows_mask <- if (is.null(rows_mask)) column_mask else if (identical(resolved$logic, "or")) {
            rows_mask | column_mask
          } else rows_mask & column_mask
        }
      }
      if (is.null(rows_mask)) return(seq_len(row_count))
      which(rows_mask)
    }
  
    resolve_profile_columns <- function(column_references, descriptor) {
      maximum_columns_for_frame <- min(maximum_profile_columns, descriptor$shape$columns)
      if (
        !is.list(column_references) ||
          is.object(column_references) ||
          !is.null(attributes(column_references)) ||
          length(column_references) == 0L ||
          length(column_references) > maximum_columns_for_frame
      ) {
        abort(
          "profile-too-large",
          sprintf("column_references must contain 1 through %d columns", maximum_columns_for_frame)
        )
      }
  
      schema_ids <- vapply(descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      resolved <- lapply(seq_along(column_references), function(index) {
        label <- sprintf("column_references[[%d]]", index)
        reference <- exact_named_list(column_references[[index]], c("id", "name"), label)
        column_id <- bounded_utf8(reference$id, paste0(label, "$id"), maximum_column_id_bytes)
        column_name <- bounded_utf8(reference$name, paste0(label, "$name"), maximum_name_bytes)
        position <- match(column_id, schema_ids)
        if (is.na(position) || !identical(descriptor$schema[[position]]$name, column_name)) {
          abort("stale-column", sprintf("%s does not match the captured schema", label))
        }
        list(position = position, columnId = column_id)
      })
      column_ids <- vapply(resolved, `[[`, character(1L), "columnId", USE.NAMES = FALSE)
      if (anyDuplicated(column_ids)) {
        abort("invalid-view-query", "column_references may address each column only once")
      }
      resolved
    }
  
    validate_profile_column <- function(column, semantics, label, integer64_bindings = NULL) {
      if (nested_kind(semantics)) {
        column_semantics(column, label, new_payload_budget(), expected = semantics)
        # Nested profiles report only outer NULLs. Page encoding validates each
        # projected leaf, and isolation validates every leaf before copying.
        return(invisible(NULL))
      }
      validated <- column_semantics(column, label, new_payload_budget(), validate_values = TRUE, integer64_bindings = integer64_bindings)
      if (!identical(validated, semantics)) source_changed()
      kind <- semantics$kind
      if (kind %in% c("date", "datetime", "difftime")) {
        values <- unclass(column)
        if (any(is.nan(values))) {
          abort("unsupported-cell", sprintf("%s contains a classed NaN", label))
        }
        if (any(!is.na(values) & !is.finite(values))) {
          abort("unsupported-cell", sprintf("%s contains a non-finite classed value", label))
        }
        if (kind == "date" && any(!is.na(values) & values != floor(values))) {
          abort("unsupported-cell", sprintf("%s contains a fractional Date", label))
        }
      }
      invisible(NULL)
    }
  
    profile_present_indices <- function(column, semantics, integer64_bindings = NULL) {
      # anyNA() proves most atomic columns complete without allocating masks; it also reports NaN.
      if (semantics$kind %in% c("integer", "double", "character", "factor", "date", "datetime", "difftime") &&
          !anyNA(column)) {
        return(seq_len(length(column)))
      }
      missing <- profile_missing_masks(column, semantics, integer64_bindings)
      which(!missing$null & !missing$nan)
    }
  
    profile_missing_masks <- function(column, semantics, integer64_bindings = NULL) {
      if (nested_kind(semantics)) return(list(null = vapply(plain_metadata_storage(column), is.null, logical(1L)), nan = rep(FALSE, storage_length(column))))
      if (identical(semantics$kind, "double")) {
        nan <- is.nan(column)
        return(list(null = is.na(column) & !nan, nan = nan))
      }
      if (identical(semantics$kind, "integer64")) {
        return(list(
          null = integer64_missing_mask(column, integer64_bindings %||% ensure_integer64_bindings()),
          nan = rep(FALSE, storage_length(column))
        ))
      }
      if (semantics$kind %in% c("date", "datetime", "difftime")) {
        values <- unclass(column)
        return(list(null = is.na(values), nan = rep(FALSE, length(values))))
      }
      list(null = is.na(column), nan = rep(FALSE, storage_length(column)))
    }
  
    profile_text_values <- function(values, indices, label = "profile value") {
      if (length(values) > 1L) {
        distinct <- unique(values)
        if (length(distinct) * 2L <= length(values)) {
          # Conversion depends only on each string. First occurrences keep the earliest invalid position.
          return(profile_text_values(distinct, indices[match(distinct, values)], label)[match(values, distinct)])
        }
      }
      single_chunk <- length(values) <= maximum_profile_chunk_rows
      normalized <- if (single_chunk) character() else character(length(values))
      start <- 1
      while (start <= length(values)) {
        count <- min(maximum_profile_chunk_rows, length(values) - start + 1L)
        if (single_chunk) {
          text_values <- values
          positions <- indices
        } else {
          selected <- seq.int(start, length.out = count)
          text_values <- values[selected]
          positions <- indices[selected]
        }
        encodings <- Encoding(text_values)
        latin1 <- encodings == "latin1"
        raw_bytes <- nchar(text_values, type = "bytes")
        # Latin-1 may double in UTF-8; refuse scalarly before converting later potentially oversized values.
        if (any(encodings == "bytes" | raw_bytes > maximum_text_bytes |
                (latin1 & raw_bytes > maximum_text_bytes / 2L))) {
          converted <- vapply(
            seq_along(text_values),
            function(index) bounded_utf8(text_values[[index]], sprintf("%s %d", label, positions[[index]])),
            character(1L),
            USE.NAMES = FALSE
          )
        } else {
          converted <- character(length(text_values))
          converted[latin1] <- iconv(text_values[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
          converted[!latin1] <- iconv(text_values[!latin1], from = "UTF-8", to = "UTF-8", sub = NA_character_)
          invalid <- which(is.na(converted) | nchar(converted, type = "bytes") > maximum_text_bytes)
          if (length(invalid) != 0L) {
            index <- invalid[[1L]]
            bounded_utf8(text_values[[index]], sprintf("%s %d", label, positions[[index]]))
          }
        }
        if (single_chunk) return(converted)
        normalized[selected] <- converted
        start <- start + count
      }
      normalized
    }
  
    profile_value_keys <- function(column, semantics, indices, integer64_bindings = NULL) {
      if (length(indices) == 0L) return(character())
      kind <- semantics$kind
      if (kind == "integer64") {
        bindings <- integer64_bindings %||% ensure_integer64_bindings()
        return(integer64_as_character(integer64_subset(column, indices), bindings))
      }
      values <- column[indices]
      if (kind == "clock_datetime") return(clock_ticks(values))
      if (kind == "logical") return(ifelse(values, "TRUE", "FALSE"))
      if (kind == "integer") return(as.character(values))
      if (kind == "double") {
        return(vapply(values, canonical_double_key, character(1L)))
      }
      if (kind == "character") return(profile_text_values(values, indices))
      if (kind == "factor") {
        attr(values, "levels") <- plain_metadata_storage(semantics$levels)
        return(as.character(values))
      }
      numeric_values <- if (kind == "difftime") {
        as.double(values, units = semantics$units)
      } else {
        as.double(values)
      }
      if (kind == "date") numeric_values[numeric_values == 0] <- 0
      vapply(numeric_values, exact_double, character(1L), USE.NAMES = FALSE)
    }
  
    profile_value_displays <- function(column, semantics, indices, keys = NULL) {
      if (length(indices) == 0L) return(character())
      kind <- semantics$kind
      if (kind %in% c("logical", "integer", "integer64", "character", "factor")) {
        return(keys %||% profile_value_keys(column, semantics, indices))
      }
      values <- column[indices]
      if (kind == "clock_datetime") return(clock_display_values(values))
      if (kind == "double") {
        # Equal zeros share one label regardless of which sign occurred first.
        values[values == 0] <- 0
        return(display_double_values(values))
      }
      if (kind == "date") {
        return(display_date_values(values, "column values"))
      }
      if (kind == "datetime") {
        return(display_datetime_values(values, semantics$timezone, "column values"))
      }
      if (kind == "difftime") {
        return(display_difftime_values(as.double(values, units = semantics$units), semantics$units))
      }
      abort("internal-error", "unknown R column kind")
    }
  
    profile_value_counts <- function(column, semantics, present_indices, budget, label) {
      if (length(present_indices) == 0L) {
        return(list(distinctCount = 0L, topValues = json_array(list()), keys = character()))
      }
      keys <- profile_value_keys(column, semantics, present_indices)
      first <- !duplicated(keys)
      unique_keys <- keys[first]
      first_indices <- present_indices[first]
      counts <- tabulate(match(keys, unique_keys), nbins = length(unique_keys))
      result <- profile_count_summary(column, semantics, first_indices, counts, budget, label)
      result$keys <- keys
      result
    }
  
    profile_count_summary <- function(column, semantics, first_indices, counts, budget, label) {
      priority <- base::order(-counts, seq_along(counts), method = "radix")
      selected <- utils::head(priority, maximum_top_values)
      top_values <- lapply(seq_along(selected), function(result_index) {
        source_index <- first_indices[[selected[[result_index]]]]
        encoded <- encode_value(
          column,
          semantics,
          source_index,
          sprintf("%s top value %d", label, result_index),
          budget
        )
        display <- encoded$display
        # Equal zeros share one label regardless of which sign occurred first.
        if (identical(semantics$kind, "double")) display <- sub("^-0(\\.0)?$", "0\\1", display)
        list(value = display, count = as.integer(counts[[selected[[result_index]]]]))
      })
      list(
        distinctCount = as.integer(length(counts)),
        topValues = json_array(top_values),
        keys = character()
      )
    }
  
    categorical_visualization <- function(top_values, present_count) {
      shown <- utils::head(unclass(top_values), maximum_chart_categories)
      list(
        kind = "categorical",
        categories = json_array(shown),
        otherCount = as.integer(present_count - sum(vapply(shown, `[[`, integer(1L), "count")))
      )
    }
  
    # Hashable identities that group exactly as profile_value_keys without formatting each value.
    profile_value_identities <- function(column, semantics, indices, integer64_bindings = NULL, numeric_values = NULL) {
      kind <- semantics$kind
      if (kind == "integer") return(column[indices])
      if (kind == "clock_datetime") return(clock_identities(column[indices]))
      if (kind %in% c("double", "date", "datetime", "difftime", "integer64")) {
        values <- numeric_values %||% numeric_profile_values(column, semantics, indices, integer64_bindings)
        if (kind == "integer64" && length(values) != 0L && max(abs(values)) >= 9007199254740992) {
          return(profile_value_keys(column, semantics, indices, integer64_bindings))
        }
        # unique() merges signed zeros; date-time keys keep negative zero apart as the unused NA.
        if (kind == "datetime") values[values == 0 & 1 / values < 0] <- NA_real_
        return(values)
      }
      profile_value_keys(column, semantics, indices, integer64_bindings)
    }
  
    # Groups ordered by first occurrence, as match() would find them, for values spanning at most a quarter as many slots as rows.
    counted_integer_groups <- function(identities) {
      if (length(identities) == 0L || anyNA(identities)) return(NULL)
      minimum <- min(identities)
      slot_count <- as.double(max(identities)) - minimum + 1
      if (slot_count * 4 > length(identities)) return(NULL)
      slots <- identities - minimum + 1L
      counts <- tabulate(slots, nbins = slot_count)
      reversed <- length(slots):1
      first <- integer(slot_count)
      # Assigning in reverse leaves each slot holding its earliest row.
      first[slots[reversed]] <- reversed
      used <- which(counts != 0L)
      first <- first[used]
      ordered <- order(first, method = "radix")
      list(first = first[ordered], counts = counts[used][ordered])
    }
  
    profile_population_counts <- function(column, semantics, present_indices, integer64_bindings = NULL,
                                          numeric_values = NULL) {
      text <- semantics$kind == "character"
      identities <- if (text) column[present_indices] else {
        profile_value_identities(column, semantics, present_indices, integer64_bindings, numeric_values)
      }
      has_collapse <- length(identities) > maximum_direct_profile_rows && isNamespaceLoaded("collapse")
      if (!has_collapse && is.double(identities) && length(identities) != 0L) {
        # Whole doubles in the integer range group alike as integers, which hash and count faster in base R.
        if (suppressWarnings(min(identities, na.rm = TRUE)) >= -2147483647 &&
            suppressWarnings(max(identities, na.rm = TRUE)) <= 2147483647 &&
            (semantics$kind == "integer64" || all(identities == trunc(identities), na.rm = TRUE))) {
          identities <- as.integer(identities)
        }
      }
      grouped <- if (is.integer(identities)) counted_integer_groups(identities)
      if (is.null(grouped) && (is.double(identities) || is.integer(identities)) && !anyNA(identities) && has_collapse) {
        g <- collapse::GRP(identities, sort = FALSE, return.groups = FALSE, return.order = FALSE, call = FALSE)
        grouped <- list(
          first = collapse::ffirst(seq_along(identities), g = g),
          counts = g$group.sizes
        )
      }
      if (is.null(grouped)) {
        # One hash pass maps every row to its first equal row, which marks first occurrences and counts together.
        position <- match(identities, identities)
        first <- which(position == seq_along(position))
        counts <- tabulate(position, nbins = length(position))[first]
      } else {
        first <- grouped$first
        counts <- grouped$counts
      }
      text_keys <- NULL
      if (text) {
        # match() equates encodings that translate alike; normalized keys can still merge unmarked UTF-8.
        keys <- profile_text_values(identities[first], present_indices[first])
        group <- match(keys, keys)
        if (anyDuplicated(group) != 0L) {
          counts <- as.integer(rowsum(counts, group, reorder = FALSE))
          keep <- group == seq_along(group)
          first <- first[keep]
          keys <- keys[keep]
        }
        text_keys <- keys
      }
      list(first = present_indices[first], counts = counts, local = first, text_keys = text_keys)
    }
  
    # Finite binary64 values are integer multiples of 2^-1074. With fewer than 2^31
    # values, separate signs fit in 134 base-65536 limbs (each held exactly in a double).
    exact_mean_new <- function() list(positive = numeric(134L), negative = numeric(134L), count = 0)
  
    exact_mean_add <- function(values, state) {
      n <- length(values)
      if (n == 0L) return(state)
      if (n > 65536L || state$count + n > 2147483647) stop("exact mean input count outside admitted bound")
      remaining <- as.double(values)
      if (!all(is.finite(remaining))) stop("exact mean requires finite values")
      remaining <- remaining[remaining != 0]
      partials <- numeric()
      # Rump, Ogita and Oishi's ExtractVector: with fewer than 2^M values of magnitude at most
      # 2^-M * sigma, every (sigma + x) - sigma, its remainder and the sum of those parts are
      # exact. Each pass leaves remainders of at most 2^-53 * sigma, so a few passes reduce the
      # chunk to exact partial sums. Tiny remainders keep the limb path to avoid underflow.
      while (length(remaining) != 0L) {
        largest <- max(abs(remaining))
        exponent <- ceiling(log2(largest))
        if (2^exponent < largest) exponent <- exponent + 1
        scale <- ceiling(log2(length(remaining) + 1)) + exponent
        if (scale > 1023 || scale < -969) break
        sigma <- 2^scale
        high <- (sigma + remaining) - sigma
        partials <- c(partials, sum(high))
        remaining <- remaining - high
        remaining <- remaining[remaining != 0]
      }
      state <- exact_mean_accumulate(c(partials, remaining), state)
      state$count <- state$count + as.double(n)
      state
    }
  
    exact_mean_accumulate <- function(values, state) {
      n <- length(values)
      if (n == 0L) return(state)
      words <- matrix(base::readBin(base::writeBin(as.double(values), raw(), size = 8L, endian = "little"),
        integer(), n = 4L * n, size = 2L, signed = FALSE, endian = "little"), ncol = 4L, byrow = TRUE)
      high <- words[, 4L]
      negative <- high >= 32768L
      exponent <- (high %/% 16L) %% 2048L
      if (any(exponent == 2047L)) stop("exact mean requires finite values")
      words[, 4L] <- high %% 16L + 16L * (exponent != 0L)
      shift <- pmax(exponent - 1L, 0L)
      bins <- shift %/% 16L + 1L + 128L * negative
      # At most 65536 rows keep native double partials and overlapping carries below 2^49.
      partial <- base::rowsum.default(words * (2^(shift %% 16L)), bins, reorder = FALSE)
      groups <- as.integer(rownames(partial))
      positive <- groups <= 128L
      negative <- !positive
      for (j in 1L:4L) {
        if (any(positive)) {
          positions <- groups[positive] + j - 1L
          state$positive[positions] <- state$positive[positions] + partial[positive, j]
        }
        if (any(negative)) {
          positions <- groups[negative] - 128L + j - 1L
          state$negative[positions] <- state$negative[positions] + partial[negative, j]
        }
      }
      overflow <- which(state$positive >= 65536 | state$negative >= 65536)
      if (length(overflow) != 0L) {
        i <- overflow[[1L]]
        last <- overflow[[length(overflow)]]
        while (i < 134L && (i <= last || state$positive[[i]] >= 65536 || state$negative[[i]] >= 65536)) {
          carry <- floor(state$positive[[i]] / 65536)
          state$positive[[i]] <- state$positive[[i]] - carry * 65536
          state$positive[[i + 1L]] <- state$positive[[i + 1L]] + carry
          carry <- floor(state$negative[[i]] / 65536)
          state$negative[[i]] <- state$negative[[i]] - carry * 65536
          state$negative[[i + 1L]] <- state$negative[[i + 1L]] + carry
          i <- i + 1L
        }
      }
      state
    }
  
    exact_mean_finish <- function(state) {
      n <- state$count
      if (n == 0) return(NaN)
      different <- which(state$positive != state$negative)
      if (length(different) == 0L) return(0)
      highest <- different[[length(different)]]
      negative <- state$positive[[highest]] < state$negative[[highest]]
      larger <- if (negative) state$negative else state$positive
      smaller <- if (negative) state$positive else state$negative
      magnitude <- numeric(134L)
      borrow <- 0
      for (i in seq.int(different[[1L]], highest)) {
        value <- larger[[i]] - smaller[[i]] - borrow
        borrow <- as.double(value < 0)
        magnitude[[i]] <- value + borrow * 65536
      }
      used <- which(magnitude != 0)
      highest <- used[[length(used)]]
      high_word <- magnitude[[highest]]
      bits <- 0L
      while (high_word >= 1) { bits <- bits + 1L; high_word <- floor(high_word / 2) }
      sum_bits <- (highest - 1L) * 16L + bits
      count_word <- n
      count_bits <- 0L
      while (count_word >= 1) { count_bits <- count_bits + 1L; count_word <- floor(count_word / 2) }
      # Select at most 53 quotient bits; one decrement suffices if the first binade is high.
      # The shifted numerator has at most 84 bits, so only six limbs need exact division.
      k <- max(0L, sum_bits - count_bits - 52L)
      repeat {
        first <- k %/% 16L + 1L
        shift <- k %% 16L
        words <- (sum_bits - k - 1L) %/% 16L + 1L
        remainder <- 0
        retained <- 0
        for (j in seq.int(words - 1L, 0L)) {
          i <- first + j
          digit <- floor(magnitude[[i]] / 2^shift)
          if (shift != 0L && i < 134L) digit <- digit +
            (magnitude[[i + 1L]] %% 2^shift) * 2^(16L - shift)
          dividend <- remainder * 65536 + digit
          quotient_digit <- floor(dividend / n)
          retained <- retained * 65536 + quotient_digit
          remainder <- dividend - quotient_digit * n
        }
        if (k == 0L || retained >= 2^52) break
        k <- k - 1L
      }
      guard <- 0
      sticky <- FALSE
      if (k > 0L) {
        word <- (k - 1L) %/% 16L + 1L
        bit <- (k - 1L) %% 16L
        guard <- floor(magnitude[[word]] / 2^bit) %% 2
        sticky <- magnitude[[word]] %% 2^bit != 0 ||
          (word > 1L && any(magnitude[seq_len(word - 1L)] != 0))
      }
      # S = 2^k * (n * retained + remainder) + tail. The guard/sticky bits describe tail.
      # For odd n, 2*remainder == n-1 requires comparing that tail with half a unit.
      twice_remainder <- 2 * remainder
      odd <- retained %% 2 == 1
      round_up <- twice_remainder > n ||
        (twice_remainder == n && (guard == 1 || sticky || odd)) ||
        (twice_remainder == n - 1 && guard == 1 && (sticky || odd))
      if (round_up) retained <- retained + 1
      if (retained == 2^53) { retained <- retained / 2; k <- k + 1L }
      exponent <- if (retained >= 2^52) k + 1L else 0L
      fraction <- if (exponent != 0L) retained - 2^52 else retained
      words <- numeric(4L)
      for (i in 1L:4L) {
        words[[i]] <- fraction %% 65536
        fraction <- floor(fraction / 65536)
      }
      words[[4L]] <- words[[4L]] + 16 * exponent + 32768 * negative
      bytes <- as.raw(as.vector(rbind(words %% 256, floor(words / 256))))
      base::readBin(bytes, double(), n = 1L, size = 8L, endian = "little")
    }
  
    exact_binary64_mean <- function(values) {
      count <- length(values)
      if (count == 1L && !is.object(values) && is.numeric(values) && is.finite(values)) {
        value <- as.double(.subset(values, 1L))
        return(if (value == 0) 0 else value)
      }
      state <- exact_mean_new()
      start <- 1
      while (start <= count) {
        size <- min(65536, count - start + 1)
        state <- exact_mean_add(.subset(values, seq.int(start, length.out = size)), state)
        start <- start + size
      }
      exact_mean_finish(state)
    }
  
    finite_statistic <- function(value) {
      if (length(value) != 1L || is.na(value) || !is.finite(value)) NULL else as.double(value)
    }
  
    # NULL indices select every row without copying the column first.
    numeric_profile_values <- function(column, semantics, present_indices, integer64_bindings = NULL) {
      if (semantics$kind == "integer64") {
        bindings <- integer64_bindings %||% ensure_integer64_bindings()
        values <- if (is.null(present_indices)) column else integer64_subset(column, present_indices)
        return(suppressWarnings(integer64_as_double(values, bindings)))
      }
      values <- if (is.null(present_indices)) column else column[present_indices]
      if (semantics$kind == "difftime") return(as.double(values, units = semantics$units))
      as.double(values)
    }
  
    exact_profile_integer_text_cell <- function(exact, budget, label) {
      spend_json_string(budget, exact, label)
      safe_limit <- "9007199254740991"
      safely_numeric <- compare_integer_text(exact, paste0("-", safe_limit)) >= 0L &&
        compare_integer_text(exact, safe_limit) <= 0L
      raw <- if (safely_numeric) as.double(exact) else exact
      ordinary_cell("integer", raw, exact)
    }
  
    exact_profile_integer_cell <- function(column, semantics, index, budget, label) {
      exact <- if (identical(semantics$kind, "integer64")) {
        integer64_as_character(integer64_subset(column, index), ensure_integer64_bindings())[[1L]]
      } else {
        as.character(unname(column[index]))
      }
      exact_profile_integer_text_cell(exact, budget, label)
    }
  
    integer64_profile_range <- function(values, integer64_bindings = NULL) {
      native_range <- get("range.integer64", envir = asNamespace("bit64"), inherits = FALSE)
      integer64_as_character(native_range(values), integer64_bindings %||% ensure_integer64_bindings())
    }
  
    exact_integer_extrema <- function(column, semantics, present_indices, budget, label) {
      if (length(present_indices) == 0L || !semantics$kind %in% c("integer", "integer64")) return(list())
      if (semantics$kind == "integer64") {
        values <- integer64_subset(column, present_indices)
        extrema <- integer64_profile_range(values)
        return(list(
          exactMin = exact_profile_integer_text_cell(extrema[[1L]], budget, paste0(label, " minimum")),
          exactMax = exact_profile_integer_text_cell(extrema[[2L]], budget, paste0(label, " maximum"))
        ))
      } else {
        values <- column[present_indices]
        minimum_index <- present_indices[[which.min(values)]]
        maximum_index <- present_indices[[which.max(values)]]
      }
      list(
        exactMin = exact_profile_integer_cell(column, semantics, minimum_index, budget, paste0(label, " minimum")),
        exactMax = exact_profile_integer_cell(column, semantics, maximum_index, budget, paste0(label, " maximum"))
      )
    }
  
    numeric_histogram_edges <- function(minimum, maximum, bin_count) {
      if (minimum == maximum) return(c(minimum, maximum))
      fractions <- seq_len(bin_count - 1L) / bin_count
      interior_edges <- vapply(
        fractions,
        function(fraction) minimum * (1 - fraction) + maximum * fraction,
        double(1L)
      )
      edges <- c(minimum, interior_edges, maximum)
      edges <- cummax(pmin(maximum, pmax(minimum, edges)))
      if (any(!is.finite(edges))) return(NULL)
      edges
    }
  
    numeric_histogram_from_counts <- function(edges, counts) {
      bins <- lapply(seq_along(counts), function(index) {
        list(min = as.double(edges[[index]]), max = as.double(edges[[index + 1L]]), count = as.integer(counts[[index]]))
      })
      list(kind = "numeric", bins = json_array(bins))
    }
  
    numeric_histogram <- function(values, distinct_count) {
      finite_values <- values[is.finite(values)]
      if (length(finite_values) == 0L || distinct_count == 0L) return(NULL)
      edges <- numeric_histogram_edges(
        min(finite_values), max(finite_values), min(maximum_histogram_bins, length(finite_values), distinct_count)
      )
      if (is.null(edges)) return(NULL)
      bin_indices <- findInterval(finite_values, edges, rightmost.closed = TRUE, all.inside = TRUE)
      numeric_histogram_from_counts(edges, tabulate(bin_indices, nbins = length(edges) - 1L))
    }
  
    numeric_profile_median <- function(values) {
      count <- length(values)
      if (count == 0L) return(NA_real_)
      middle <- (count + 1L) %/% 2L
      positions <- if (count %% 2L == 0L) middle + 0L:1L else middle
      selected <- sort(values, partial = positions)[positions]
      if (length(selected) == 1L) selected[[1L]] else base::mean.default(selected)
    }
  
    # The same order statistics as numeric_profile_median, read from distinct values and their row counts.
    grouped_numeric_median <- function(values, counts) {
      count <- sum(as.double(counts))
      if (count == 0) return(NA_real_)
      middle <- (count + 1) %/% 2
      positions <- if (count %% 2 == 0) middle + 0:1 else middle
      ordered <- order(values, method = "radix")
      selected <- values[ordered][findInterval(positions - 1, cumsum(as.double(counts[ordered]))) + 1L]
      if (length(selected) == 1L) selected[[1L]] else base::mean.default(selected)
    }
  
    grouped_histogram_counts <- function(edges, values, counts) {
      finite <- is.finite(values)
      bins <- findInterval(values[finite], edges, rightmost.closed = TRUE, all.inside = TRUE)
      totals <- numeric(length(edges) - 1L)
      if (length(bins) != 0L) {
        sums <- base::rowsum.default(as.double(counts[finite]), bins, reorder = TRUE)
        totals[as.integer(rownames(sums))] <- sums[, 1L]
      }
      totals
    }
  
    numeric_profile <- function(column, semantics, present_indices, value_keys, budget, label) {
      values <- numeric_profile_values(column, semantics, present_indices)
      numeric <- list()
      if (semantics$kind %in% c("integer", "integer64")) {
        exact_sum <- exact_integer_sum_text(column[present_indices], semantics$kind)
        numeric$exactSum <- exact_profile_integer_text_cell(exact_sum, budget, paste0(label, " sum"))
        sum_value <- finite_statistic(suppressWarnings(as.double(exact_sum)))
      } else {
        sum_value <- finite_statistic(suppressWarnings(sum(values)))
      }
      if (!is.null(sum_value)) numeric$sum <- sum_value
      candidates <- list(
        min = if (length(values) == 0L) NULL else suppressWarnings(min(values)),
        max = if (length(values) == 0L) NULL else suppressWarnings(max(values)),
        mean = if (length(values) == 0L) NULL else if (semantics$kind == "integer64" || any(!is.finite(values))) suppressWarnings(base::mean.default(values)) else exact_binary64_mean(values),
        median = if (length(values) == 0L) NULL else suppressWarnings(numeric_profile_median(values)),
        std = if (length(values) < 2L) NULL else suppressWarnings(stats::sd(values))
      )
      for (name in names(candidates)) {
        statistic <- finite_statistic(candidates[[name]])
        if (!is.null(statistic)) numeric[[name]] <- statistic
      }
      numeric <- c(numeric, exact_integer_extrema(column, semantics, present_indices, budget, label))
  
      finite_keys <- value_keys[is.finite(values)]
      visualization <- numeric_histogram(values, length(unique(finite_keys)))
      list(
        numeric = if (length(numeric) == 0L) structure(list(), names = character()) else numeric,
        visualization = visualization
      )
    }
  
    text_profile <- function(values) {
      if (length(values) == 0L) return(list(emptyCount = 0L))
      lengths <- nchar(values, type = "chars", allowNA = FALSE, keepNA = FALSE)
      list(
        emptyCount = as.integer(sum(lengths == 0L)),
        minLength = as.integer(min(lengths)),
        maxLength = as.integer(max(lengths)),
        meanLength = as.double(base::mean.default(lengths))
      )
    }
  
    datetime_profile <- function(column, semantics, present_indices, budget, label) {
      if (length(present_indices) == 0L) return(list(kind = "datetime"))
      if (identical(semantics$kind, "clock_datetime")) {
        ordered <- order_present_values(column[present_indices], semantics, FALSE)
        minimum_index <- present_indices[[ordered[[1L]]]]
        maximum_index <- present_indices[[ordered[[length(ordered)]]]]
      } else {
        values <- as.double(column[present_indices])
        minimum_index <- present_indices[[which.min(values)]]
        maximum_index <- present_indices[[which.max(values)]]
      }
      list(
        kind = "datetime",
        min = encode_value(column, semantics, minimum_index, paste0(label, " minimum"), budget)$display,
        max = encode_value(column, semantics, maximum_index, paste0(label, " maximum"), budget)$display
      )
    }
  
    column_summary <- function(capture, column, resolved, budget) {
      position <- resolved$position
      descriptor <- capture$descriptor$schema[[position]]
      semantics <- descriptor$semantics
      label <- sprintf("column %d profile", position)
      validate_profile_column(column, semantics, label)
      spend_payload_budget(budget, summary_fixed_bytes, label)
      spend_json_string(budget, descriptor$id, paste0(label, " ID"))
      spend_json_string(budget, descriptor$name, paste0(label, " name"))
      spend_json_string(budget, descriptor$rawType, paste0(label, " type"))
  
      missing <- profile_missing_masks(column, semantics)
      present_indices <- which(!missing$null & !missing$nan)
      counts <- if (nested_kind(semantics)) list(topValues = json_array(list())) else profile_value_counts(column, semantics, present_indices, budget, label)
      summary <- list(
        columnId = descriptor$id,
        column = descriptor$name,
        type = descriptor$type,
        rawType = descriptor$rawType,
        totalCount = storage_length(column),
        nullCount = as.integer(sum(missing$null)),
        nanCount = as.integer(sum(missing$nan)),
        distinctCount = counts$distinctCount,
        topValues = counts$topValues
      )
  
      if (nested_kind(semantics)) summary$distinctCount <- NULL
      if (semantics$kind %in% c("integer", "integer64", "double")) {
        profile <- numeric_profile(column, semantics, present_indices, counts$keys, budget, label)
        if (!is.null(profile$numeric)) summary$numeric <- profile$numeric
        if (!is.null(profile$visualization)) summary$visualization <- profile$visualization
      } else if (semantics$kind == "difftime") {
        summary$visualization <- categorical_visualization(counts$topValues, length(present_indices))
      } else if (semantics$kind == "logical") {
        values <- column[present_indices]
        summary$visualization <- list(
          kind = "boolean",
          trueCount = as.integer(sum(values)),
          falseCount = as.integer(sum(!values))
        )
      } else if (semantics$kind %in% c("date", "datetime", "clock_datetime")) {
        summary$visualization <- datetime_profile(column, semantics, present_indices, budget, label)
      } else if (semantics$kind %in% c("character", "factor")) {
        text_values <- if (semantics$kind == "factor") profile_text_values(counts$keys, present_indices, "profile text") else counts$keys
        summary$text <- text_profile(text_values)
        summary$visualization <- categorical_visualization(counts$topValues, length(present_indices))
      }
      summary
    }
  
    order_integer64 <- function(values, decreasing) {
      text <- integer64_as_character(values, ensure_integer64_bindings())
      if (anyNA(text)) {
        abort("invalid-view-value", "integer64 ordering value must be a decimal integer")
      }
      negative <- startsWith(text, "-")
      digits <- ifelse(negative, substring(text, 2L), text)
      negative_positions <- which(negative)
      nonnegative_positions <- which(!negative)
  
      order_group <- function(positions, reverse_magnitude) {
        if (length(positions) == 0L) return(integer())
        positions[base::order(
          nchar(digits[positions], type = "bytes"),
          digits[positions],
          decreasing = reverse_magnitude,
          method = "radix"
        )]
      }
  
      if (decreasing) {
        c(order_group(nonnegative_positions, TRUE), order_group(negative_positions, FALSE))
      } else {
        c(order_group(negative_positions, TRUE), order_group(nonnegative_positions, FALSE))
      }
    }
  
    order_present_values <- function(values, semantics, decreasing) {
      if (semantics$kind == "integer64") return(order_integer64(values, decreasing))
      if (semantics$kind == "clock_datetime") return(vctrs::vec_order(values, direction = if (decreasing) "desc" else "asc"))
      base::order(values, decreasing = decreasing, method = "radix", na.last = NA)
    }
  
    profile_chunk_source_positions <- function(row_positions, start, count) {
      logical_positions <- seq.int(as.integer(start), length.out = as.integer(count))
      if (is.null(row_positions)) logical_positions else row_positions[logical_positions]
    }
  
    new_column_summary <- function(capture, frame, resolved, row_positions, row_count, budget) {
      state <- new.env(parent = emptyenv())
      state$row_positions <- row_positions
      state$row_count <- row_count
      state$budget <- budget
      state$position <- resolved$position
      state$descriptor <- capture$descriptor$schema[[state$position]]
      state$column <- .subset2(frame, state$position)
      state$semantics <- state$descriptor$semantics
      state$kind <- state$semantics$kind
      state$label <- sprintf("column %d profile", state$position)
  
      state$null_count <- 0
      state$nan_count <- 0
      state$present_count <- 0
      state$true_count <- 0
      state$false_count <- 0
      state$first_true <- NULL
      state$first_false <- NULL
      state$text_empty_count <- 0
      state$text_min_length <- Inf
      state$text_max_length <- -Inf
      state$text_total_length <- 0
      state$numeric_minimum <- NULL
      state$numeric_maximum <- NULL
      state$numeric_finite_minimum <- Inf
      state$numeric_finite_maximum <- -Inf
      state$numeric_bin_values <- NULL
      state$numeric_finite_count <- 0
      state$numeric_mean <- 0
      state$numeric_exact_mean <- if (state$kind %in% c("integer", "double")) exact_mean_new() else NULL
      state$numeric_m2 <- 0
      state$numeric_sum <- 0
      state$numeric_has_nonfinite <- FALSE
      state$exact_sum <- "0"
      state$exact_sum_high <- 0
      state$exact_sum_low <- 0
      state$exact_sum_pending <- 0
      state$integer64_text_keys <- FALSE
      state$exact_minimum <- NULL
      state$exact_maximum <- NULL
      state$datetime_minimum <- NULL
      state$datetime_maximum <- NULL
      state$datetime_minimum_source <- NULL
      state$datetime_maximum_source <- NULL
  
      if (!nested_kind(state$semantics) && row_count > maximum_direct_profile_rows) {
        spend_payload_budget(state$budget, summary_fixed_bytes, state$label)
        spend_json_string(state$budget, state$descriptor$id, paste0(state$label, " ID"))
        spend_json_string(state$budget, state$descriptor$name, paste0(state$label, " name"))
        spend_json_string(state$budget, state$descriptor$rawType, paste0(state$label, " type"))
      }
      state$start <- 1
      state$phase <- "scan"
      state$validated <- FALSE
      if (nested_kind(state$semantics)) {
        state$result <- column_summary(capture, state$column[integer()], resolved, budget)
        state$phase <- "nested"
      } else if (row_count <= maximum_direct_profile_rows) {
        values <- state$column
        if (!is.null(row_positions)) values <- values[row_positions]
        state$result <- column_summary(capture, values, resolved, budget)
        state$phase <- "complete"
      }
      state
    }
  
    advance_column_summary <- function(state, maximum_chunks = Inf, maximum_seconds = Inf) {
      if (identical(state$phase, "complete")) return(state$result)
      # Handles belong to this uninterrupted advance, never to retained state.
      integer64_bindings <- if (state$kind == "integer64") ensure_integer64_bindings() else NULL
      deadline <- if (is.finite(maximum_seconds)) proc.time()[["elapsed"]] + maximum_seconds else Inf
      processed <- 0L
      if (identical(state$phase, "nested")) {
        while (state$start <= state$row_count) {
          count <- min(maximum_profile_chunk_rows, state$row_count - state$start + 1)
          positions <- profile_chunk_source_positions(state$row_positions, state$start, count)
          chunk <- state$column[positions]
          validate_profile_column(chunk, state$semantics, "nested profile")
          state$result$nullCount <- state$result$nullCount + as.integer(sum(vapply(plain_metadata_storage(chunk), is.null, logical(1L))))
          state$start <- state$start + count
          processed <- processed + 1L
          if (processed >= maximum_chunks || (is.finite(deadline) && proc.time()[["elapsed"]] >= deadline)) return(NULL)
        }
        state$result$totalCount <- state$row_count
        state$phase <- "complete"
        return(state$result)
      }
      if (identical(state$phase, "scan")) {
        validate_profile_column(state$column, state$semantics, state$label, integer64_bindings)
        if (maximum_chunks > 1L && is.null(state$row_positions) && state$start == 1 &&
            state$kind %in% c("character", "factor", "date", "datetime", "integer")) {
          col <- state$column
          if (state$kind %in% c("character", "factor")) {
            na_count <- sum(is.na(col))
            state$null_count <- as.double(na_count)
            state$present_count <- state$row_count - state$null_count
            state$start <- state$row_count + 1
          } else if (state$kind %in% c("date", "datetime")) {
            vals <- as.double(col)
            if (state$kind == "datetime" && any(is.infinite(vals))) {
              # Non-finite datetimes fall back to the general scan path.
            } else {
              nan_count <- sum(is.nan(vals))
              total_missing <- sum(is.na(vals))
              state$nan_count <- as.double(nan_count)
              state$null_count <- as.double(total_missing - nan_count)
              state$present_count <- state$row_count - as.double(total_missing)
              if (state$present_count > 0) {
                min_idx <- which.min(vals)
                max_idx <- which.max(vals)
                state$datetime_minimum <- vals[[min_idx]]
                state$datetime_minimum_source <- min_idx
                state$datetime_maximum <- vals[[max_idx]]
                state$datetime_maximum_source <- max_idx
              }
              state$start <- state$row_count + 1
            }
          } else if (state$kind == "integer") {
            na_count <- sum(is.na(col))
            present_count <- state$row_count - as.double(na_count)
            if (present_count == 0) {
              state$null_count <- as.double(na_count)
              state$present_count <- 0
              state$start <- state$row_count + 1
            } else {
              mn <- min(col, na.rm = TRUE)
              mx <- max(col, na.rm = TRUE)
              if (present_count * max(abs(as.double(mn)), abs(as.double(mx))) < 9007199254740992) {
                total <- sum(as.double(col), na.rm = TRUE)
                state$null_count <- as.double(na_count)
                state$present_count <- present_count
                state$numeric_finite_count <- present_count
                state$numeric_minimum <- as.double(mn)
                state$numeric_maximum <- as.double(mx)
                state$numeric_finite_minimum <- state$numeric_minimum
                state$numeric_finite_maximum <- state$numeric_maximum
                state$exact_minimum <- as.character(mn)
                state$exact_maximum <- as.character(mx)
                state$numeric_sum <- total
                state$exact_sum <- sprintf("%.0f", total)
                state$numeric_mean <- total / present_count
                state$numeric_exact_mean <- exact_mean_accumulate(total, state$numeric_exact_mean)
                state$numeric_exact_mean$count <- present_count
                if (present_count >= 2) {
                  sd_val <- if (isNamespaceLoaded("collapse")) {
                    collapse::fsd(col, na.rm = TRUE)
                  } else {
                    stats::sd(col, na.rm = TRUE)
                  }
                  state$numeric_m2 <- (sd_val^2) * (present_count - 1)
                }
                state$numeric_fast_path <- TRUE
                state$start <- state$row_count + 1
              }
            }
          }
        }
        while (state$start <= state$row_count) {
          count <- min(maximum_profile_chunk_rows, state$row_count - state$start + 1)
          source_positions <- profile_chunk_source_positions(state$row_positions, state$start, count)
          chunk <- if (state$kind == "integer64") integer64_subset(state$column, source_positions) else state$column[source_positions]
          missing <- profile_missing_masks(chunk, state$semantics, integer64_bindings)
          state$null_count <- state$null_count + sum(missing$null)
          state$nan_count <- state$nan_count + sum(missing$nan)
          complete <- !any(missing$null) && !any(missing$nan)
          present_indices <- if (complete) seq_len(count) else which(!missing$null & !missing$nan)
          chunk_present_count <- length(present_indices)
          state$present_count <- state$present_count + chunk_present_count
  
          if (chunk_present_count != 0L && !state$kind %in% c("character", "factor")) {
            present <- if (complete) chunk else if (state$kind == "integer64") {
              integer64_subset(chunk, present_indices)
            } else chunk[present_indices]
            if (!state$kind %in% c("integer", "integer64", "double")) {
              visible_positions <- seq.int(as.integer(state$start), length.out = as.integer(count))[present_indices]
              present_sources <- source_positions[present_indices]
            }
  
            if (state$kind == "logical") {
              chunk_true <- sum(present)
              chunk_false <- chunk_present_count - chunk_true
              if (is.null(state$first_true) && chunk_true > 0) state$first_true <- visible_positions[[which(present)[[1L]]]]
              if (is.null(state$first_false) && chunk_false > 0) state$first_false <- visible_positions[[which(!present)[[1L]]]]
              state$true_count <- state$true_count + chunk_true
              state$false_count <- state$false_count + chunk_false
            } else if (state$kind == "clock_datetime") {
              ordered <- order_present_values(present, state$semantics, FALSE)
              first <- ordered[[1L]]
              last <- ordered[[length(ordered)]]
              values <- clock_ticks(present[c(first, last)])
              if (is.null(state$datetime_minimum) || compare_integer_text(values[[1L]], state$datetime_minimum) < 0L) {
                state$datetime_minimum <- values[[1L]]
                state$datetime_minimum_source <- present_sources[[first]]
              }
              if (is.null(state$datetime_maximum) || compare_integer_text(values[[2L]], state$datetime_maximum) > 0L) {
                state$datetime_maximum <- values[[2L]]
                state$datetime_maximum_source <- present_sources[[last]]
              }
            } else if (state$kind %in% c("date", "datetime")) {
              values <- as.double(present)
              chunk_minimum <- which.min(values)
              chunk_maximum <- which.max(values)
              if (is.null(state$datetime_minimum) || values[[chunk_minimum]] < state$datetime_minimum) {
                state$datetime_minimum <- values[[chunk_minimum]]
                state$datetime_minimum_source <- present_sources[[chunk_minimum]]
              }
              if (is.null(state$datetime_maximum) || values[[chunk_maximum]] > state$datetime_maximum) {
                state$datetime_maximum <- values[[chunk_maximum]]
                state$datetime_maximum_source <- present_sources[[chunk_maximum]]
              }
            } else if (state$kind %in% c("integer", "integer64", "double")) {
              values <- numeric_profile_values(chunk, state$semantics, if (!complete) present_indices, integer64_bindings)
              # Doubles below 2^53 represent these integers exactly.
              exact_doubles <- state$kind %in% c("integer", "integer64") && max(abs(values)) < 9007199254740992
              if (state$kind == "integer64" && !exact_doubles && !state$integer64_text_keys) {
                # Wider values need text identities; retained exact doubles print as the same text.
                state$integer64_text_keys <- TRUE
                if (!is.null(state$numeric_bin_values)) state$numeric_bin_values <- sprintf("%.0f", state$numeric_bin_values)
              }
              identity_values <- if (state$kind == "integer64" && state$integer64_text_keys &&
                  length(state$numeric_bin_values) < maximum_histogram_bins) {
                profile_value_keys(present, state$semantics, seq_along(present), integer64_bindings)
              } else values
              chunk_minimum <- suppressWarnings(min(values))
              chunk_maximum <- suppressWarnings(max(values))
              if (is.null(state$numeric_minimum) || chunk_minimum < state$numeric_minimum) state$numeric_minimum <- chunk_minimum
              if (is.null(state$numeric_maximum) || chunk_maximum > state$numeric_maximum) state$numeric_maximum <- chunk_maximum
              finite_values <- values[is.finite(values)]
              state$numeric_has_nonfinite <- state$numeric_has_nonfinite || length(finite_values) != length(values)
              if (length(finite_values) != 0L) {
                state$numeric_finite_minimum <- min(state$numeric_finite_minimum, min(finite_values))
                state$numeric_finite_maximum <- max(state$numeric_finite_maximum, max(finite_values))
                if (length(state$numeric_bin_values) < maximum_histogram_bins) {
                  bin_values <- if (state$kind == "integer64") identity_values else finite_values
                  state$numeric_bin_values <- utils::head(unique(c(state$numeric_bin_values, unique(bin_values))), maximum_histogram_bins)
                }
                if (state$kind == "double") state$numeric_exact_mean <- exact_mean_add(finite_values, state$numeric_exact_mean)
                state$numeric_sum <- state$numeric_sum + sum(finite_values)
                chunk_finite_count <- length(finite_values)
                chunk_mean <- base::mean.default(finite_values)
                chunk_m2 <- sum((finite_values - chunk_mean)^2)
                if (state$numeric_finite_count == 0) {
                  state$numeric_mean <- chunk_mean
                  state$numeric_m2 <- chunk_m2
                } else {
                  combined_count <- state$numeric_finite_count + chunk_finite_count
                  delta <- chunk_mean - state$numeric_mean
                  state$numeric_mean <- state$numeric_mean + delta * chunk_finite_count / combined_count
                  state$numeric_m2 <- state$numeric_m2 + chunk_m2 + delta^2 * state$numeric_finite_count * chunk_finite_count / combined_count
                }
                state$numeric_finite_count <- state$numeric_finite_count + chunk_finite_count
              }
              if (state$kind %in% c("integer", "integer64")) {
                if (exact_doubles) {
                  if (state$exact_sum_pending + length(values) > 67108864) fold_profile_exact_sum(state)
                  # Parts below 2^26 and 2^27 keep the totals of up to 2^26 values exact.
                  high <- floor(values / 134217728)
                  state$exact_sum_high <- state$exact_sum_high + sum(high)
                  state$exact_sum_low <- state$exact_sum_low + sum(values - high * 134217728)
                  state$exact_sum_pending <- state$exact_sum_pending + length(values)
                } else {
                  state$exact_sum <- add_signed_decimal(state$exact_sum, exact_integer_sum_text(present, state$kind))
                }
                if (state$kind == "integer64") {
                  extrema <- integer64_profile_range(present, integer64_bindings)
                  candidate_minimum <- extrema[[1L]]
                  candidate_maximum <- extrema[[2L]]
                } else {
                  candidate_minimum <- as.character(min(present))
                  candidate_maximum <- as.character(max(present))
                }
                if (is.null(state$exact_minimum) || compare_integer_text(candidate_minimum, state$exact_minimum) < 0L) {
                  state$exact_minimum <- candidate_minimum
                }
                if (is.null(state$exact_maximum) || compare_integer_text(candidate_maximum, state$exact_maximum) > 0L) {
                  state$exact_maximum <- candidate_maximum
                }
              }
            }
          }
          state$start <- state$start + count
          processed <- processed + 1L
          if (processed >= maximum_chunks || (is.finite(deadline) && proc.time()[["elapsed"]] >= deadline)) return(NULL)
        }
        state$histogram_edges <- if (!isTRUE(state$numeric_fast_path) && state$numeric_finite_count > 0) {
          numeric_histogram_edges(state$numeric_finite_minimum, state$numeric_finite_maximum, length(state$numeric_bin_values))
        } else NULL
        state$phase <- "population"
      }
      if (state$kind != "logical" && state$present_count != 0) {
        # One whole-view pass keeps distinct counts, top values, the median and the histogram exact at every size.
        sources <- state$row_positions %||% seq_len(state$row_count)
        population <- if (is.null(state$row_positions)) state$column else if (state$kind == "integer64") {
          integer64_subset(state$column, sources)
        } else state$column[sources]
        complete <- state$present_count == length(sources)
        present <- if (complete) seq_along(sources) else {
          missing <- profile_missing_masks(population, state$semantics, integer64_bindings)
          which(!missing$null & !missing$nan)
        }
        numeric_values <- if (state$kind %in% c("integer", "integer64", "double", "date", "datetime", "difftime")) {
          numeric_profile_values(population, state$semantics, if (!complete) present, integer64_bindings)
        }
        exact <- profile_population_counts(population, state$semantics, present, integer64_bindings, numeric_values)
        if (state$kind %in% c("character", "factor")) {
          unique_text <- if (!is.null(exact$text_keys)) {
            exact$text_keys
          } else {
            profile_text_values(as.character(population[exact$first]), exact$first)
          }
          lengths <- nchar(unique_text, type = "chars", allowNA = FALSE, keepNA = FALSE)
          text_counts <- as.double(exact$counts)
          state$text_empty_count <- sum(text_counts[lengths == 0L])
          state$text_min_length <- min(lengths)
          state$text_max_length <- max(lengths)
          state$text_total_length <- sum(as.double(lengths) * text_counts)
        }
        counts <- profile_count_summary(state$column, state$semantics, sources[exact$first], exact$counts, state$budget, state$label)
        if (state$kind %in% c("integer", "integer64", "double")) {
          group_values <- numeric_values[exact$local]
          # Sorting few distinct values is cheaper than selecting among every row.
          median_value <- if (length(group_values) * 4 <= length(numeric_values)) {
            grouped_numeric_median(group_values, exact$counts)
          } else numeric_profile_median(numeric_values)
          if (isTRUE(state$numeric_fast_path) && state$numeric_finite_count > 0) {
            state$histogram_edges <- numeric_histogram_edges(
              state$numeric_finite_minimum,
              state$numeric_finite_maximum,
              min(length(exact$counts), maximum_histogram_bins)
            )
          }
          if (!is.null(state$histogram_edges)) {
            state$histogram_counts <- grouped_histogram_counts(state$histogram_edges, group_values, exact$counts)
          }
        }
      } else if (state$kind != "logical") {
        counts <- list(distinctCount = 0L, topValues = json_array(list()))
      }
      if (state$kind == "logical") {
        entries <- list()
        if (state$true_count > 0) entries[[length(entries) + 1L]] <- list(value = "TRUE", count = state$true_count, first = state$first_true)
        if (state$false_count > 0) entries[[length(entries) + 1L]] <- list(value = "FALSE", count = state$false_count, first = state$first_false)
        if (length(entries) != 0L) {
          priority <- base::order(
            -vapply(entries, `[[`, double(1L), "count"),
            vapply(entries, `[[`, double(1L), "first"),
            method = "radix"
          )
          entries <- lapply(entries[priority], function(entry) {
            spend_json_string(state$budget, entry$value, paste0(state$label, " top value"))
            list(value = entry$value, count = as.integer(entry$count))
          })
        }
        counts <- list(
          distinctCount = as.integer((state$true_count > 0) + (state$false_count > 0)),
          topValues = json_array(entries)
        )
      }
  
      summary <- list(
        columnId = state$descriptor$id,
        column = state$descriptor$name,
        type = state$descriptor$type,
        rawType = state$descriptor$rawType,
        totalCount = as.double(state$row_count),
        nullCount = as.integer(state$null_count),
        nanCount = as.integer(state$nan_count),
        distinctCount = counts$distinctCount,
        topValues = counts$topValues
      )
  
      if (state$kind %in% c("integer", "integer64", "double")) {
        numeric <- list()
        if (state$kind %in% c("integer", "integer64")) {
          fold_profile_exact_sum(state)
          numeric$exactSum <- exact_profile_integer_text_cell(state$exact_sum, state$budget, paste0(state$label, " sum"))
          sum_value <- finite_statistic(suppressWarnings(as.double(state$exact_sum)))
        } else if (!state$numeric_has_nonfinite) {
          sum_value <- finite_statistic(state$numeric_sum)
        } else {
          sum_value <- NULL
        }
        if (!is.null(sum_value)) numeric$sum <- sum_value
        minimum <- finite_statistic(state$numeric_minimum)
        maximum <- finite_statistic(state$numeric_maximum)
        if (!is.null(minimum)) numeric$min <- minimum
        if (!is.null(maximum)) numeric$max <- maximum
        if (!state$numeric_has_nonfinite && state$numeric_finite_count != 0) {
          mean_value <- finite_statistic(if (state$kind == "integer64") state$numeric_mean else exact_mean_finish(state$numeric_exact_mean))
          if (!is.null(mean_value)) numeric$mean <- mean_value
          if (state$numeric_finite_count >= 2) {
            standard_deviation <- finite_statistic(sqrt(state$numeric_m2 / (state$numeric_finite_count - 1)))
            if (!is.null(standard_deviation)) numeric$std <- standard_deviation
          }
        }
        if (state$present_count != 0) {
          median_value <- finite_statistic(suppressWarnings(median_value))
          if (!is.null(median_value)) numeric$median <- median_value
        }
        if (!is.null(state$exact_minimum) && !is.null(state$exact_maximum)) {
          numeric$exactMin <- exact_profile_integer_text_cell(state$exact_minimum, state$budget, paste0(state$label, " minimum"))
          numeric$exactMax <- exact_profile_integer_text_cell(state$exact_maximum, state$budget, paste0(state$label, " maximum"))
        }
        summary$numeric <- if (length(numeric) == 0L) structure(list(), names = character()) else numeric
        if (!is.null(state$histogram_edges)) {
          summary$visualization <- numeric_histogram_from_counts(state$histogram_edges, state$histogram_counts)
        }
      } else if (state$kind == "difftime") {
        summary$visualization <- categorical_visualization(counts$topValues, state$present_count)
      } else if (state$kind == "logical") {
        summary$visualization <- list(
          kind = "boolean",
          trueCount = as.integer(state$true_count),
          falseCount = as.integer(state$false_count)
        )
      } else if (state$kind %in% c("date", "datetime", "clock_datetime")) {
        summary$visualization <- if (state$present_count == 0) {
          list(kind = "datetime")
        } else {
          list(
            kind = "datetime",
            min = encode_value(state$column, state$semantics, state$datetime_minimum_source, paste0(state$label, " minimum"), state$budget)$display,
            max = encode_value(state$column, state$semantics, state$datetime_maximum_source, paste0(state$label, " maximum"), state$budget)$display
          )
        }
      } else if (state$kind %in% c("character", "factor")) {
        summary$text <- if (state$present_count == 0) {
          list(emptyCount = 0L)
        } else {
          list(
            emptyCount = as.integer(state$text_empty_count),
            minLength = as.integer(state$text_min_length),
            maxLength = as.integer(state$text_max_length),
            meanLength = as.double(state$text_total_length / state$present_count)
          )
        }
        summary$visualization <- categorical_visualization(counts$topValues, state$present_count)
      }
      state$result <- summary
      state$phase <- "complete"
      summary
    }
  
  }, envir = envir)
  invisible(NULL)
}
