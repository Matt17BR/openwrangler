openwrangler_r_kernel_agent <- local({
  protocol_version <- 5L
  # Sourced runtime closures carry no bytecode, and compiling them on first use
  # costs seconds in every new R process while vectorized work gains nothing.
  # Requests therefore run uncompiled; user code keeps the caller's JIT level.
  jit_state <- new.env(parent = emptyenv())
  maximum_identifier_bytes <- 128L
  maximum_name_bytes <- 1024L
  maximum_variable_name_bytes <- 1024L
  maximum_step_id_bytes <- 1024L
  maximum_error_bytes <- 4096L
  maximum_response_bytes <- 17L * 1024L * 1024L
  maximum_generated_code_bytes <- 4L * 1024L * 1024L
  maximum_operation_output_bytes <- 64L * 1024L * 1024L
  maximum_operation_output_chunk_rows <- 1024L
  character_vector_slot_bytes <- 8L
  metadata_base_bytes <- 1024L
  column_fixed_bytes <- 512L
  maximum_fill_directional_gap <- 1000000L
  maximum_formula_integer_digits <- 309L
  maximum_formula_terms <- 8L
  maximum_by_example_sources <- 16L
  maximum_by_example_examples <- 64L
  maximum_by_example_program_nodes <- 256L
  maximum_by_example_program_depth <- 64L
  maximum_by_example_concat_parts <- 64L
  maximum_by_example_warnings <- 64L
  maximum_by_example_string_bytes <- 8L * 1024L
  maximum_by_example_text_bytes <- 64L * 1024L
  maximum_custom_code_bytes <- 64L * 1024L
  maximum_portable_regex_pattern_characters <- 4096L
  maximum_portable_regex_pattern_bytes <- 16384L
  maximum_portable_regex_capture_groups <- 9L
  maximum_portable_regex_repeat <- 1000L
  maximum_portable_regex_text_characters <- 8192L
  maximum_portable_regex_text_bytes <- 8192L
  maximum_view_value_text_characters <- 65536L
  maximum_view_value_text_bytes <- maximum_view_value_text_characters * 4L
  portable_regex_text_limit_message <- paste0(
    "Regex extraction source values must contain at most 8,192 Unicode scalar values ",
    "and 8,192 UTF-8 bytes."
  )
  maximum_by_example_slice_source_characters <- 128L
  by_example_delimiters <- c(" ", "-", "_", "/", ".", ",", ":")
  by_example_regex_patterns <- c("(\\d+)", "([A-Za-z]+)", "([A-Za-z0-9]+)")
  by_example_date_formats <- c(
    "%Y-%m-%d",
    "%d/%m/%Y",
    "%m/%d/%Y",
    "%Y/%m/%d",
    "%d-%m-%Y",
    "%m-%d-%Y",
    "%Y%m%d",
    "%d %B %Y",
    "%B %d, %Y",
    "%b %d, %Y",
    "%Y",
    "%m/%Y"
  )
  maximum_revision <- .Machine$integer.max
  default_strip_characters <- paste0(
    " \t\n\r\v\f",
    "\u001c\u001d\u001e\u001f",
    "\u0085\u00a0\u1680",
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a",
    "\u2028\u2029\u202f\u205f\u3000"
  )
  identifier_pattern <- "^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\z"

  anyDuplicated <- function(value) base::anyDuplicated.default(value)

  abort <- function(code, message, recoverable = FALSE) {
    condition <- structure(
      list(message = message, call = NULL, code = code, recoverable = recoverable),
      class = c("openwrangler_r_kernel_error", "error", "condition")
    )
    stop(condition)
  }

  portable_pivot_longer_name_key <- function(value) {
    points <- utf8ToInt(enc2utf8(value))
    paste0(vapply(points, function(point) {
      if (point >= 65L && point <= 90L) return(intToUtf8(point + 32L))
      if (point %in% c(223L, 7838L)) return("ss")
      intToUtf8(point)
    }, character(1L), USE.NAMES = FALSE), collapse = "")
  }

  validate_pivot_longer_output_name <- function(value, label) {
    value <- bounded_text(value, label, maximum_variable_name_bytes)
    if (identical(value, "") || any(utf8ToInt(value) == 0L) || grepl("[\r\n]", value, perl = TRUE)) {
      abort("invalid_request", sprintf("%s must be a non-empty single-line Unicode name", label))
    }
    value
  }

  portable_regex_contract <- function(pattern, group) {
    pattern <- bounded_text(pattern, "request.payload.step.params.pattern", maximum_portable_regex_pattern_bytes)
    if (
      identical(pattern, "") || nchar(pattern, type = "chars") > maximum_portable_regex_pattern_characters ||
        any(utf8ToInt(pattern) == 0L) || grepl("[\r\n]", pattern, perl = TRUE)
    ) {
      abort("invalid_request", "Regex extraction pattern must be bounded single-line portable text")
    }
    group <- whole_number(group, "request.payload.step.params.group", maximum_portable_regex_capture_groups)
    chars <- strsplit(pattern, "", fixed = TRUE)[[1L]]
    capture_count <- 0L
    open_group <- NULL
    previous <- NULL
    optional_markers <- list()
    variable_width <- 0L
    minimum_required_width <- 0L
    minimum_required_bytes <- 0L
    escapable <- c("\\", ".", "[", "]", "(", ")", "{", "}", "*", "+", "?", "|", "^", "$", "-")
    index <- 1L
    record_atom <- function(atom) {
      previous <<- atom
      if (!is.null(open_group)) {
        open_group$atoms[[length(open_group$atoms) + 1L]] <<- atom
      } else {
        minimum_required_width <<- minimum_required_width + atom$minimum_width
        minimum_required_bytes <<- minimum_required_bytes + atom$minimum_bytes
      }
    }
    while (index <= length(chars)) {
      token <- chars[[index]]
      if (identical(token, "\\")) {
        if (index == length(chars) || !chars[[index + 1L]] %in% escapable) {
          abort("invalid_request", "Regex extraction permits escapes only for literal regex punctuation")
        }
        index <- index + 2L
        record_atom(list(
          kind = "scalar", empty = FALSE, nullable = FALSE, quantified = FALSE,
          minimum_width = 1L, minimum_bytes = 1L
        ))
        next
      }
      if (identical(token, "[")) {
        cursor <- index + 1L
        negated <- cursor <= length(chars) && identical(chars[[cursor]], "^")
        if (negated) cursor <- cursor + 1L
        members <- 0L
        minimum_class_bytes <- if (negated) 1L else .Machine$integer.max
        prior <- NULL
        closed <- FALSE
        while (cursor <= length(chars)) {
          member <- chars[[cursor]]
          escaped <- FALSE
          if (identical(member, "]")) {
            if (members == 0L) abort("invalid_request", "Regex extraction character classes may not be empty")
            closed <- TRUE
            break
          }
          if (identical(member, "\\")) {
            if (cursor == length(chars) || !chars[[cursor + 1L]] %in% c("\\", "]", "-")) {
              abort("invalid_request", "Regex extraction character-class escape is not portable")
            }
            cursor <- cursor + 1L
            member <- chars[[cursor]]
            escaped <- TRUE
          }
          next_member <- if (cursor < length(chars)) chars[[cursor + 1L]] else NULL
          if (
            identical(member, "[") ||
              (identical(member, "&") && identical(next_member, "&")) ||
              (identical(member, "~") && identical(next_member, "~")) ||
              (identical(member, "|") && identical(next_member, "|"))
          ) {
            abort("invalid_request", "Regex extraction character classes do not permit dialect-specific set operators")
          }
          if (identical(member, "-") && !escaped) {
            endpoint <- if (cursor < length(chars)) chars[[cursor + 1L]] else NULL
            if (
              is.null(prior) || is.null(endpoint) || endpoint %in% c("]", "\\") ||
                utf8ToInt(prior) >= 128L || utf8ToInt(endpoint) >= 128L || utf8ToInt(prior) > utf8ToInt(endpoint)
            ) abort("invalid_request", "Regex extraction character-class range is not portable")
            members <- members + 1L
            minimum_class_bytes <- 1L
            prior <- endpoint
            cursor <- cursor + 2L
            next
          }
          members <- members + 1L
          minimum_class_bytes <- min(minimum_class_bytes, nchar(member, type = "bytes"))
          prior <- member
          cursor <- cursor + 1L
        }
        if (!closed) abort("invalid_request", "Regex extraction character class is unclosed")
        index <- cursor + 1L
        record_atom(list(
          kind = "scalar", empty = FALSE, nullable = FALSE, quantified = FALSE,
          minimum_width = 1L, minimum_bytes = as.integer(minimum_class_bytes)
        ))
        next
      }
      if (identical(token, "(")) {
        if (!is.null(open_group)) abort("invalid_request", "Regex extraction capture groups may not be nested")
        capture_count <- capture_count + 1L
        if (capture_count > maximum_portable_regex_capture_groups) {
          abort("invalid_request", "Regex extraction has too many capture groups")
        }
        open_group <- list(group = capture_count, atoms = list())
        previous <- NULL
        index <- index + 1L
        next
      }
      if (identical(token, ")")) {
        if (is.null(open_group)) abort("invalid_request", "Regex extraction closing parenthesis is unmatched")
        previous <- list(
          kind = "group", group = open_group$group, empty = length(open_group$atoms) == 0L,
          nullable = all(vapply(open_group$atoms, `[[`, logical(1L), "nullable")), quantified = FALSE,
          minimum_width = sum(vapply(open_group$atoms, `[[`, integer(1L), "minimum_width")),
          minimum_bytes = sum(vapply(open_group$atoms, `[[`, integer(1L), "minimum_bytes"))
        )
        open_group <- NULL
        minimum_required_width <- minimum_required_width + previous$minimum_width
        minimum_required_bytes <- minimum_required_bytes + previous$minimum_bytes
        index <- index + 1L
        next
      }
      if (token %in% c("?", "*", "+", "{")) {
        if (is.null(previous) || isTRUE(previous$quantified)) {
          abort("invalid_request", "Regex extraction quantifier has no unquantified atom")
        }
        end <- index
        minimum <- if (identical(token, "+")) 1L else 0L
        is_variable_width <- token %in% c("?", "*", "+")
        if (identical(token, "{")) {
          closes <- which(chars == "}" & seq_along(chars) > index)
          if (length(closes) == 0L) abort("invalid_request", "Regex extraction bounded quantifier is unclosed")
          end <- closes[[1L]]
          body <- paste0(chars[(index + 1L):(end - 1L)], collapse = "")
          if (!grepl("^(0|[1-9][0-9]*)(,(0|[1-9][0-9]*))?$", body)) {
            abort("invalid_request", "Regex extraction bounded quantifier is invalid")
          }
          counts <- as.integer(strsplit(body, ",", fixed = TRUE)[[1L]])
          minimum <- counts[[1L]]
          maximum <- counts[[length(counts)]]
          if (minimum > maximum || maximum > maximum_portable_regex_repeat) {
            abort("invalid_request", "Regex extraction bounded quantifier exceeds the portable limit")
          }
          is_variable_width <- minimum != maximum
        }
        if (identical(previous$kind, "group") && !identical(token, "?")) {
          abort("invalid_request", "Regex extraction capture groups may use only optional ?")
        }
        if (isTRUE(previous$empty) && !identical(token, "?")) {
          abort("invalid_request", "Regex extraction may not repeat an empty atom")
        }
        if (identical(previous$kind, "group") && identical(token, "?") && isTRUE(previous$nullable)) {
          abort("invalid_request", "Regex extraction optional capture groups may not match empty text")
        }
        if (is_variable_width) {
          variable_width <- variable_width + 1L
          if (variable_width > 1L) {
            abort("invalid_request", "Regex extraction permits one variable-width quantifier")
          }
        }
        prior_minimum_width <- previous$minimum_width
        prior_minimum_bytes <- previous$minimum_bytes
        previous$quantified <- TRUE
        previous$nullable <- token %in% c("?", "*") || minimum == 0L || isTRUE(previous$nullable)
        previous$minimum_width <- prior_minimum_width * minimum
        previous$minimum_bytes <- prior_minimum_bytes * minimum
        if (!is.null(open_group) && length(open_group$atoms) > 0L) {
          open_group$atoms[[length(open_group$atoms)]] <- previous
        } else {
          minimum_required_width <- minimum_required_width + previous$minimum_width - prior_minimum_width
          minimum_required_bytes <- minimum_required_bytes + previous$minimum_bytes - prior_minimum_bytes
        }
        if (identical(previous$kind, "group")) optional_markers[[as.character(previous$group)]] <- index
        index <- end + 1L
        next
      }
      if (token %in% c("]", "}", "|", "^", "$")) {
        abort("invalid_request", "Regex extraction contains unsupported unescaped punctuation")
      }
      record_atom(list(
        kind = "scalar", empty = FALSE, nullable = FALSE, quantified = FALSE,
        minimum_width = 1L, minimum_bytes = nchar(token, type = "bytes")
      ))
      index <- index + 1L
    }
    if (!is.null(open_group)) abort("invalid_request", "Regex extraction capture group is unclosed")
    if (
      minimum_required_width > maximum_portable_regex_text_characters ||
        minimum_required_bytes > maximum_portable_regex_text_bytes
    ) {
      abort("invalid_request", "Regex extraction minimum match width exceeds the portable source limit")
    }
    if (group > capture_count) abort("invalid_request", "Regex extraction capture group does not exist")
    marker_key <- as.character(group)
    marker <- if (marker_key %in% names(optional_markers)) optional_markers[[marker_key]] else NULL
    participation <- if (group == 0L || is.null(marker)) pattern else paste0(chars[-marker], collapse = "")
    list(captureCount = capture_count, participationPattern = participation)
  }

  diagnostic_message <- function(error, fallback) {
    message <- conditionMessage(error)
    if (!is.character(message) || length(message) != 1L || is.na(message) || Encoding(message) == "bytes") {
      return(fallback)
    }
    converted <- iconv(message, from = "", to = "UTF-8", sub = NA_character_)
    if (is.na(converted) || nchar(converted, type = "bytes") > maximum_error_bytes) fallback else converted
  }

  frame_diagnostic <- function(error) {
    source_code <- error$code
    if (!is.character(source_code) || length(source_code) != 1L || is.na(source_code)) {
      source_code <- ""
    }

    if (identical(source_code, "missing-package")) {
      code <- "missing_package"
      recoverable <- TRUE
    } else if (identical(source_code, "source-changed")) {
      code <- "runtime_error"
      recoverable <- TRUE
    } else if (identical(source_code, "stale-column")) {
      code <- "stale_column"
      recoverable <- TRUE
    } else if (identical(source_code, "profile-too-large")) {
      code <- "profile_too_large"
      recoverable <- TRUE
    } else if (source_code %in% c("page-too-large", "payload-too-large")) {
      code <- "page_too_large"
      recoverable <- TRUE
    } else if (
      startsWith(source_code, "unsupported-") ||
        source_code %in% c(
          "factor-levels-too-large",
          "invalid-data-table-key",
          "invalid-factor",
          "invalid-range",
          "invalid-schema",
          "invalid-text",
          "text-too-large"
        )
    ) {
      code <- "unsupported_frame"
      recoverable <- FALSE
    } else if (
      source_code %in% c(
        "column-name-collision",
        "export-target-changed",
        "invalid-export-target",
        "invalid-column-name",
        "invalid-view-query",
        "invalid-view-value",
        "operation-output-too-large",
        "reserved-column-name"
      )
    ) {
      code <- "invalid_request"
      recoverable <- TRUE
    } else if (identical(source_code, "export-write-failed")) {
      code <- "runtime_error"
      recoverable <- TRUE
    } else {
      code <- "runtime_error"
      recoverable <- FALSE
    }

    diagnostic <- list(
      code = code,
      message = diagnostic_message(error, "The R dataframe could not be read"),
      recoverable = recoverable
    )
    if (identical(code, "missing_package") && inherits(error, "openwrangler_native_r_dependency_error")) {
      diagnostic$requirements <- error$requirements
    }
    diagnostic
  }

  exact_record <- function(value, fields, label, optional_fields = character()) {
    if (!is.list(value) || is.object(value) || is.null(names(value))) {
      abort("invalid_request", sprintf("%s must be an object", label))
    }
    field_names <- names(value)
    if (
      anyNA(field_names) ||
        any(field_names == "") ||
        anyDuplicated(field_names) ||
        !all(fields %in% field_names) ||
        any(!field_names %in% c(fields, optional_fields))
    ) {
      abort("invalid_request", sprintf("%s has invalid fields", label))
    }
    value
  }

  decode_column_reference <- function(value, label, maximum_id_bytes) {
    reference <- exact_record(value, c("id", "name"), label)
    list(
      id = bounded_text(reference$id, paste0(label, ".id"), maximum_id_bytes),
      name = bounded_text(reference$name, paste0(label, ".name"), maximum_variable_name_bytes)
    )
  }

  bounded_text <- function(value, label, maximum_bytes) {
    if (!is.character(value) || length(value) != 1L || is.na(value) || Encoding(value) == "bytes") {
      abort("invalid_request", sprintf("%s must be one UTF-8 string", label))
    }
    converted <- iconv(value, from = "", to = "UTF-8", sub = NA_character_)
    if (is.na(converted) || nchar(converted, type = "bytes") > maximum_bytes) {
      abort("invalid_request", sprintf("%s is not a bounded UTF-8 string", label))
    }
    converted
  }

  identifier <- function(value, label) {
    value <- bounded_text(value, label, maximum_identifier_bytes)
    if (!grepl(identifier_pattern, value, perl = TRUE)) {
      abort("invalid_request", sprintf("%s must be a canonical UUID", label))
    }
    value
  }

  whole_number <- function(value, label, maximum) {
    if (
      length(value) != 1L ||
        !is.numeric(value) ||
        is.na(value) ||
        !is.finite(value) ||
        value < 0 ||
        value > maximum ||
        value != floor(value)
    ) {
      abort("invalid_request", sprintf("%s is outside its supported range", label))
    }
    as.double(value)
  }

  signed_whole_number <- function(value, label, maximum) {
    if (
      length(value) != 1L ||
        !is.numeric(value) ||
        is.na(value) ||
        !is.finite(value) ||
        abs(value) > maximum ||
        value != floor(value)
    ) {
      abort("invalid_request", sprintf("%s is outside its supported range", label))
    }
    as.double(value)
  }

  decode_sort_rules <- function(value, limits) {
    if (
      !is.list(value) ||
        is.object(value) ||
        !is.null(names(value)) ||
        length(value) > limits$sortRules
    ) {
      abort("invalid_request", "request.page.sorts must be a bounded array")
    }
    rules <- lapply(seq_along(value), function(index) {
      rule <- exact_record(value[[index]], c("column", "direction", "nulls"), sprintf("sort[%d]", index))
      column <- decode_column_reference(
        rule$column,
        sprintf("sort[%d].column", index),
        limits$columnIdBytes
      )
      direction <- bounded_text(rule$direction, sprintf("sort[%d].direction", index), 4L)
      nulls <- bounded_text(rule$nulls, sprintf("sort[%d].nulls", index), 5L)
      if (!direction %in% c("asc", "desc") || !nulls %in% c("first", "last")) {
        abort("invalid_request", sprintf("sort[%d] has an unsupported order", index))
      }
      list(
        column = column,
        direction = direction,
        nulls = nulls
      )
    })
    ids <- vapply(rules, function(rule) rule$column$id, character(1L), USE.NAMES = FALSE)
    if (anyDuplicated(ids)) {
      abort("invalid_request", "request.page.sorts contains a repeated column identity")
    }
    rules
  }

  decode_view_value <- function(value, label) {
    if (is.null(value)) return(NULL)
    if (
      length(value) == 1L &&
        ((is.character(value) && !is.na(value)) || is.logical(value) || (is.numeric(value) && is.finite(value)))
    ) {
      if (is.character(value)) return(bounded_text(value, label, 65536L))
      return(value)
    }
    token <- exact_record(value, c("kind", "version", "columnType", "cell"), label)
    if (!identical(token$kind, "typedSelection") || !identical(token$version, 1L)) {
      abort("invalid_request", sprintf("%s is not a versioned typed selection", label))
    }
    token$columnType <- bounded_text(token$columnType, paste0(label, ".columnType"), 32L)
    if (!token$columnType %in% c("string", "integer", "float", "boolean", "datetime", "date", "duration")) {
      abort("invalid_request", sprintf("%s has an unsupported column type", label))
    }
    cell <- exact_record(
      token$cell,
      c("kind", "raw", "display", "isNull", "isNaN"),
      paste0(label, ".cell"),
      optional_fields = "sign"
    )
    cell$kind <- bounded_text(cell$kind, paste0(label, ".cell.kind"), 32L)
    cell$display <- bounded_text(cell$display, paste0(label, ".cell.display"), 8192L)
    if (!is.logical(cell$isNull) || length(cell$isNull) != 1L || !is.logical(cell$isNaN) || length(cell$isNaN) != 1L) {
      abort("invalid_request", sprintf("%s has invalid missing-value flags", label))
    }
    token$cell <- cell
    token
  }

  decode_predicates <- function(value, limits, filter_index) {
    if (!is.list(value) || is.object(value) || !is.null(names(value)) || length(value) > limits$predicatesPerFilter) {
      abort("invalid_request", sprintf("view.filters[%d].predicates must be a bounded array", filter_index))
    }
    lapply(seq_along(value), function(index) {
      label <- sprintf("view.filters[%d].predicates[%d]", filter_index, index)
      predicate <- exact_record(
        value[[index]],
        c("kind", "operator"),
        label,
        optional_fields = c("value", "secondValue")
      )
      predicate$operator <- bounded_text(predicate$operator, paste0(label, ".operator"), 16L)
      if (!identical(predicate$kind, "predicate") || !predicate$operator %in% openwrangler_predicate_operators) {
        abort("invalid_request", sprintf("%s has an unsupported operator", label))
      }
      nullary <- predicate$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
      if (!nullary && !"value" %in% names(predicate)) {
        abort("invalid_request", sprintf("%s requires value", label))
      }
      if (identical(predicate$operator, "between") && !"secondValue" %in% names(predicate)) {
        abort("invalid_request", sprintf("%s requires secondValue", label))
      }
      if ("value" %in% names(predicate)) predicate$value <- decode_view_value(predicate$value, paste0(label, ".value"))
      if ("secondValue" %in% names(predicate)) {
        predicate$secondValue <- decode_view_value(predicate$secondValue, paste0(label, ".secondValue"))
      }
      predicate
    })
  }

  decode_value_filter <- function(value, limits, filter_index) {
    label <- sprintf("view.filters[%d].valueFilter", filter_index)
    filter <- exact_record(
      value,
      c("kind", "selectedValues", "includeNulls", "includeNaN"),
      label,
      optional_fields = "search"
    )
    if (!identical(filter$kind, "values")) abort("invalid_request", sprintf("%s has an invalid kind", label))
    if (
      !is.list(filter$selectedValues) ||
        is.object(filter$selectedValues) ||
        !is.null(names(filter$selectedValues)) ||
        length(filter$selectedValues) > limits$selectedValuesPerFilter
    ) {
      abort("invalid_request", sprintf("%s.selectedValues must be a bounded array", label))
    }
    if (
      !is.logical(filter$includeNulls) || length(filter$includeNulls) != 1L || is.na(filter$includeNulls) ||
        !is.logical(filter$includeNaN) || length(filter$includeNaN) != 1L || is.na(filter$includeNaN)
    ) {
      abort("invalid_request", sprintf("%s has invalid missing-value switches", label))
    }
    filter$selectedValues <- lapply(seq_along(filter$selectedValues), function(index) {
      decode_view_value(filter$selectedValues[[index]], sprintf("%s.selectedValues[%d]", label, index))
    })
    if ("search" %in% names(filter)) {
      filter$search <- bounded_text(filter$search, paste0(label, ".search"), 8192L)
    }
    filter
  }

  decode_view <- function(value, limits) {
    view <- exact_record(value, c("filters", "sorts"), "request.view", optional_fields = "logic")
    if ("logic" %in% names(view)) {
      view$logic <- bounded_text(view$logic, "request.view.logic", 3L)
      if (!view$logic %in% c("and", "or")) abort("invalid_request", "request.view.logic is unsupported")
    }
    if (!is.list(view$filters) || is.object(view$filters) || !is.null(names(view$filters)) || length(view$filters) > limits$filters) {
      abort("invalid_request", "request.view.filters must be a bounded array")
    }
    filters <- lapply(seq_along(view$filters), function(index) {
      label <- sprintf("view.filters[%d]", index)
      filter <- exact_record(
        view$filters[[index]],
        c("column", "type", "predicates"),
        label,
        optional_fields = c("logic", "valueFilter")
      )
      filter$column <- decode_column_reference(
        filter$column,
        paste0(label, ".column"),
        limits$columnIdBytes
      )
      filter$type <- bounded_text(filter$type, paste0(label, ".type"), 32L)
      if (!filter$type %in% c("string", "integer", "float", "boolean", "datetime", "date", "duration")) {
        abort("invalid_request", sprintf("%s.type is unsupported", label))
      }
      if ("logic" %in% names(filter)) {
        filter$logic <- bounded_text(filter$logic, paste0(label, ".logic"), 3L)
        if (!filter$logic %in% c("and", "or")) abort("invalid_request", sprintf("%s.logic is unsupported", label))
      }
      filter$predicates <- decode_predicates(filter$predicates, limits, index)
      if ("valueFilter" %in% names(filter)) {
        filter$valueFilter <- decode_value_filter(filter$valueFilter, limits, index)
      }
      filter
    })
    result <- list(filters = filters, sorts = decode_sort_rules(view$sorts, limits))
    if ("logic" %in% names(view)) result$logic <- view$logic
    result
  }

  decode_page <- function(value, limits) {
    page <- exact_record(
      value,
      c("rowOffset", "rowLimit", "columnOffset", "columnLimit", "view"),
      "request.page"
    )
    list(
      row_offset = whole_number(page$rowOffset, "request.page.rowOffset", limits$rows),
      row_limit = whole_number(page$rowLimit, "request.page.rowLimit", limits$pageRows),
      column_offset = whole_number(page$columnOffset, "request.page.columnOffset", limits$columns),
      column_limit = whole_number(page$columnLimit, "request.page.columnLimit", limits$pageColumns),
      view = decode_view(page$view, limits)
    )
  }

  decode_column_references <- function(value, limits) {
    if (
      !is.list(value) ||
        is.object(value) ||
        length(value) == 0L ||
        length(value) > limits$profileColumns
    ) {
      abort("invalid_request", "request.payload.columns must be a bounded non-empty array")
    }
    references <- lapply(seq_along(value), function(index) {
      decode_column_reference(value[[index]], sprintf("columns[%d]", index), limits$columnIdBytes)
    })
    ids <- vapply(references, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (anyDuplicated(ids)) {
      abort("invalid_request", "request.payload.columns contains a repeated column identity")
    }
    references
  }

  validate_dataset_stats_result <- function(value, limits) {
    result_whole_number <- function(candidate, label, maximum) {
      if (
        length(candidate) != 1L ||
          !is.numeric(candidate) ||
          is.na(candidate) ||
          !is.finite(candidate) ||
          candidate < 0 ||
          candidate > maximum ||
          candidate != floor(candidate)
      ) {
        abort("runtime_error", sprintf("%s is outside its supported range", label))
      }
      as.double(candidate)
    }
    result <- exact_record(value, c("totalRows", "stats"), "dataset statistics result")
    total_rows <- result_whole_number(result$totalRows, "dataset statistics totalRows", limits$rows)
    stats <- exact_record(
      result$stats,
      c("missingCells", "missingRows", "duplicateRows", "missingValuesByColumn"),
      "dataset statistics"
    )
    missing_rows <- result_whole_number(stats$missingRows, "dataset statistics missingRows", total_rows)
    duplicate_rows <- result_whole_number(
      stats$duplicateRows,
      "dataset statistics duplicateRows",
      max(0, total_rows - 1)
    )
    entries <- stats$missingValuesByColumn
    if (!is.list(entries) || length(entries) > limits$columns) {
      abort("runtime_error", "dataset statistics have an invalid column projection")
    }
    entries <- unclass(entries)
    missing_cells <- 0
    for (index in seq_along(entries)) {
      entry <- exact_record(entries[[index]], c("column", "count"), sprintf("dataset statistics column %d", index))
      bounded_text(entry$column, sprintf("dataset statistics column %d name", index), limits$nameBytes)
      missing_cells <- missing_cells + result_whole_number(
        entry$count,
        sprintf("dataset statistics column %d count", index),
        total_rows
      )
    }
    declared_missing_cells <- result_whole_number(
      stats$missingCells,
      "dataset statistics missingCells",
      total_rows * length(entries)
    )
    if (declared_missing_cells != missing_cells) {
      abort("runtime_error", "dataset statistics have inconsistent missing-value totals")
    }
    result$totalRows <- total_rows
    result$stats$missingCells <- declared_missing_cells
    result$stats$missingRows <- missing_rows
    result$stats$duplicateRows <- duplicate_rows
    result
  }

  materialize <- function(frame_contract, capture, page, filter_cache = NULL) {
    frame_contract$materialize_view_page(
      capture,
      view_query = page$view,
      row_offset = page$row_offset,
      row_limit = page$row_limit,
      column_offset = page$column_offset,
      column_limit = page$column_limit,
      filter_cache = filter_cache
    )
  }

  reconcile_step_view <- function(view, before, after, require_same_name = FALSE) {
    plain_schema <- function(value) {
      value <- unclass(value)
      attributes(value) <- NULL
      lapply(seq_along(value), function(index) unclass(.subset2(value, index)))
    }
    before_schema <- plain_schema(before$descriptor$schema)
    after_schema <- plain_schema(after$descriptor$schema)
    unique_by_name_and_id <- function(schema, reference) {
      matches <- which(vapply(
        schema,
        function(column) identical(.subset2(column, "name"), reference$name),
        logical(1L),
        USE.NAMES = FALSE
      ))
      if (length(matches) != 1L) return(NULL)
      column <- .subset2(schema, .subset2(matches, 1L))
      if (!identical(.subset2(column, "id"), reference$id)) return(NULL)
      column
    }
    unique_by_id <- function(schema, id) {
      matches <- which(vapply(
        schema,
        function(column) identical(.subset2(column, "id"), id),
        logical(1L),
        USE.NAMES = FALSE
      ))
      if (length(matches) != 1L) return(NULL)
      .subset2(schema, .subset2(matches, 1L))
    }
    has_unique_name <- function(schema, name) {
      sum(vapply(schema, function(column) identical(.subset2(column, "name"), name), logical(1L), USE.NAMES = FALSE)) == 1L
    }
    resolve_pair <- function(reference) {
      if (require_same_name) {
        prior <- unique_by_name_and_id(before_schema, reference)
        next_column <- unique_by_name_and_id(after_schema, reference)
      } else {
        prior <- unique_by_id(before_schema, reference$id)
        next_column <- unique_by_id(after_schema, reference$id)
        if (!is.null(next_column) && !has_unique_name(after_schema, .subset2(next_column, "name"))) {
          next_column <- NULL
        }
      }
      if (is.null(prior) || is.null(next_column)) return(NULL)
      list(prior = prior, next_column = next_column)
    }
    filters <- Filter(Negate(is.null), lapply(view$filters, function(filter) {
      pair <- resolve_pair(filter$column)
      if (is.null(pair)) return(NULL)
      prior <- pair$prior
      next_column <- pair$next_column
      if (
        !identical(.subset2(prior, "type"), filter$type) ||
        !identical(.subset2(next_column, "type"), filter$type) ||
        ((prior$semantics$kind == "clock_datetime" || next_column$semantics$kind == "clock_datetime") &&
          !identical(prior$rawType, next_column$rawType))
      ) {
        return(NULL)
      }
      filter$column <- list(id = .subset2(next_column, "id"), name = .subset2(next_column, "name"))
      filter
    }))
    sorts <- Filter(Negate(is.null), lapply(view$sorts, function(rule) {
      pair <- resolve_pair(rule$column)
      if (is.null(pair)) return(NULL)
      prior <- pair$prior
      next_column <- pair$next_column
      if (!identical(.subset2(prior, "type"), .subset2(next_column, "type"))) return(NULL)
      rule$column <- list(id = .subset2(next_column, "id"), name = .subset2(next_column, "name"))
      rule
    }))
    result <- list(filters = unname(filters), sorts = unname(sorts))
    if ("logic" %in% names(view)) result$logic <- view$logic
    result
  }

  active_capture <- function(session) {
    if (isTRUE(session$editing)) {
      if (is.null(session$draft)) session$committed else session$draft
    } else {
      session$source
    }
  }

  assert_revision <- function(session, revision) {
    revision <- whole_number(revision, "request.payload.revision", maximum_revision)
    if (!identical(as.double(session$revision), revision)) {
      abort(
        "stale_revision",
        sprintf("The R session revision is %d, not %d", session$revision, as.integer(revision)),
        TRUE
      )
    }
  }

  next_revision <- function(session) {
    if (session$revision >= maximum_revision) {
      abort("runtime_error", "The R session revision limit was reached")
    }
    as.integer(session$revision + 1L)
  }

  r_string <- function(value) {
    encoded <- encodeString(value, quote = "\"", justify = "none", na.encode = FALSE)
    # Unicode-escaped literals can corrupt supplementary characters on Windows and cannot mix with octal escapes.
    unpaired <- gsub(r"{\\}", "", encoded, fixed = TRUE)
    affected <- which(!is.na(encoded) & grepl(r"{\\[uU]}", unpaired))
    for (index in affected) {
      points <- utf8ToInt(enc2utf8(as.character(value)[[index]]))
      encoded[[index]] <- paste0("base::intToUtf8(base::c(", paste(points, collapse = ", "), "))")
    }
    encoded
  }

  r_number <- function(value) {
    if (is.integer(value)) return(sprintf("%dL", value))
    raw_bytes <- writeBin(value, raw(), size = 8L, endian = "little")
    if (is.finite(value)) {
      if (value == 0) {
        return(if (as.integer(raw_bytes[[8L]]) >= 128L) "(-0.0)" else "0")
      }
      for (digits in c(6L, 12L, 15L, 17L)) {
        candidate <- formatC(value, digits = digits, format = "g")
        parsed <- suppressWarnings(as.double(candidate))
        if (!is.na(parsed) && identical(writeBin(parsed, raw(), size = 8L, endian = "little"), raw_bytes)) {
          return(if (startsWith(candidate, "-")) sprintf("(%s)", candidate) else candidate)
        }
      }
    }
    bytes <- as.integer(raw_bytes)
    sign <- if (bytes[[8L]] >= 128L) "-" else ""
    exponent <- (bytes[[8L]] %% 128L) * 16L + bytes[[7L]] %/% 16L
    fraction <- paste0(
      sprintf("%x", bytes[[7L]] %% 16L),
      paste(sprintf("%02x", rev(bytes[1:6])), collapse = "")
    )
    leading <- if (exponent == 0L) "0" else "1"
    power <- if (exponent == 0L) -1022L else exponent - 1023L
    sprintf("as.double(%s)", r_string(sprintf("%s0x%s.%sp%d", sign, leading, fraction, power)))
  }

  r_character_vector <- function(values) {
    if (length(values) == 0L) return("character()")
    sprintf(
      "c(%s)",
      paste(vapply(values, r_string, character(1L), USE.NAMES = FALSE), collapse = ", ")
    )
  }

  row_comparable <- function(variable, specification) {
    switch(
      specification$semanticsKind,
      logical = variable,
      integer = sprintf("as.double(%s)", variable),
      integer64 = variable,
      double = variable,
      character = variable,
      factor = sprintf("as.character(%s)", variable),
      date = sprintf("as.double(%s)", variable),
      datetime = sprintf("as.double(%s)", variable),
      clock_datetime = sprintf(".ow_clock_helpers$clock_ticks(%s)", variable),
      difftime = sprintf("as.double(%s, units = %s)", variable, r_string(specification$units)),
      abort("runtime_error", "Generated R code received an unsupported row comparison")
    )
  }

  row_target <- function(value_key, specification) {
    switch(
      specification$semanticsKind,
      logical = if (identical(value_key, "TRUE")) "TRUE" else "FALSE",
      integer = sprintf("as.double(%s)", r_string(value_key)),
      integer64 = sprintf("bit64::as.integer64(%s)", r_string(value_key)),
      datetime =, difftime = r_number(value_key),
      clock_datetime = r_string(value_key),
      double = if (is.finite(value_key)) r_number(value_key) else if (value_key < 0) "-Inf" else "Inf",
      character = r_string(value_key),
      factor = r_string(value_key),
      date = sprintf("as.double(%s)", r_string(value_key)),
      abort("runtime_error", "Generated R code received an unsupported row comparison target")
    )
  }

  row_targets <- function(value_keys, specification) {
    if (length(value_keys) == 0L) return("NULL")
    switch(
      specification$semanticsKind,
      logical = sprintf(
        "c(%s)",
        paste(ifelse(value_keys == "TRUE", "TRUE", "FALSE"), collapse = ", ")
      ),
      integer64 = sprintf("bit64::as.integer64(%s)", r_character_vector(value_keys)),
      integer = sprintf("as.double(%s)", r_character_vector(value_keys)),
      double =, datetime =, difftime = sprintf("c(%s)", paste(vapply(value_keys, row_target, character(1L), specification = specification), collapse = ", ")),
      date = sprintf("as.double(%s)", r_character_vector(value_keys)),
      character = r_character_vector(value_keys),
      clock_datetime = r_character_vector(value_keys),
      factor = r_character_vector(value_keys),
      abort("runtime_error", "Generated R code received unsupported selected row values")
    )
  }

  load_sibling_module <- function(attach_name, filename) {
    if (exists(attach_name, inherits = TRUE)) return(get(attach_name, inherits = TRUE))
    source_path <- NULL
    for (idx in rev(seq_len(sys.nframe()))) {
      frame <- sys.frame(idx)
      for (var_name in c("ofile", "file")) {
        candidate <- tryCatch(get(var_name, envir = frame, inherits = FALSE), error = function(e) NULL)
        if (is.character(candidate) && length(candidate) == 1L && nzchar(candidate) && grepl("kernel_agent\\.R$", candidate)) {
          source_path <- candidate
          break
        }
      }
      if (!is.null(source_path)) break
    }
    if (is.null(source_path)) {
      stop(sprintf("Open Wrangler requires %s before kernel_agent.R.", filename), call. = FALSE)
    }
    sibling_env <- new.env(parent = baseenv())
    sys.source(file.path(dirname(source_path), filename), envir = sibling_env, keep.source = FALSE)
    get(attach_name, envir = sibling_env, inherits = FALSE)
  }
  load_sibling_module("openwrangler_r_operation_catalog_attach", "operation_catalog_generated.R")(environment())
  load_sibling_module("openwrangler_r_expression_ir_attach", "expression_ir.R")(environment())
  load_sibling_module("openwrangler_r_kernel_file_io_attach", "kernel_file_io.R")(environment())
  load_sibling_module("openwrangler_r_kernel_codegen_helpers_attach", "kernel_codegen_helpers.R")(environment())
  load_sibling_module("openwrangler_r_kernel_codegen_attach", "kernel_codegen.R")(environment())
  load_sibling_module("openwrangler_r_kernel_by_example_attach", "kernel_by_example.R")(environment())
  load_sibling_module("openwrangler_r_kernel_decode_attach", "kernel_decode.R")(environment())
  load_sibling_module("openwrangler_r_kernel_bind_attach", "kernel_bind.R")(environment())
  load_sibling_module("openwrangler_r_kernel_apply_attach", "kernel_apply.R")(environment())
  load_sibling_module("openwrangler_r_kernel_wire_attach", "kernel_wire.R")(environment())
  load_sibling_module("openwrangler_r_kernel_session_attach", "kernel_session.R")(environment())

  list(
    new_agent = new_agent,
    load_csv_source = load_csv_source,
    load_file_source = load_file_source,
    validate_file_source = validate_file_source,
    protocol_version = protocol_version,
    operation_catalog = openwrangler_operation_catalog,
    operation_kinds = openwrangler_operation_kinds,
    expression_ir = list(
      expression = expression_ir_expression,
      formula = expression_ir_formula,
      formula_terms = expression_ir_formula_terms
    )
  )
})
