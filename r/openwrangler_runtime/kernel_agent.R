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

  by_example_json_scalar <- function(value) {
    if (is.null(value)) return(TRUE)
    if (!is.null(attributes(value)) || length(value) != 1L || is.object(value)) return(FALSE)
    if (is.character(value)) {
      if (is.na(value) || identical(Encoding(value), "bytes")) return(FALSE)
      return(!is.na(iconv(value, from = "", to = "UTF-8", sub = NA_character_)))
    }
    if (is.logical(value)) return(!is.na(value))
    if (!is.integer(value) && !is.double(value)) return(FALSE)
    if (is.na(value) || !is.finite(value)) return(FALSE)
    if (is.double(value) && value == 0 && is.infinite(1 / value) && (1 / value) < 0) return(FALSE)
    # A JavaScript integer outside Number.MAX_SAFE_INTEGER loses its lexical
    # and exact integer identity when decoded into an R double. Reject that
    # non-portable public scalar instead of silently reinterpreting it.
    !(is.double(value) && value == floor(value) && abs(value) > 9007199254740991)
  }

  validate_by_example_text_budget <- function(value) {
    budget <- new.env(parent = emptyenv())
    budget$bytes <- 0
    visit <- function(item, depth = 0L) {
      if (depth > 128L) abort("invalid_request", "By-example parameters are nested too deeply")
      if (is.character(item)) {
        values <- unclass(item)
        for (index in seq_len(length(values))) {
          text <- values[[index]]
          if (
            length(text) != 1L || is.na(text) || identical(Encoding(text), "bytes")
          ) {
            abort("invalid_request", "By-example text must contain valid Unicode")
          }
          source_encoding <- if (identical(Encoding(text), "latin1")) "latin1" else "UTF-8"
          converted <- suppressWarnings(iconv(text, from = source_encoding, to = "UTF-8", sub = NA_character_))
          if (is.na(converted)) abort("invalid_request", "By-example text must contain valid Unicode")
          bytes <- nchar(converted, type = "bytes")
          if (bytes > maximum_by_example_string_bytes) {
            abort(
              "invalid_request",
              sprintf(
                "Each by-example text value must be at most %d UTF-8 bytes",
                maximum_by_example_string_bytes
              )
            )
          }
          next_bytes <- budget$bytes + as.double(bytes)
          if (!is.finite(next_bytes) || next_bytes > maximum_by_example_text_bytes) {
            abort(
              "invalid_request",
              sprintf(
                "By-example text must total at most %d UTF-8 bytes",
                maximum_by_example_text_bytes
              )
            )
          }
          budget$bytes <- next_bytes
        }
        return(invisible(NULL))
      }
      if (is.list(item)) {
        for (index in seq_len(length(unclass(item)))) {
          visit(base::.subset2(item, index), depth + 1L)
        }
      }
      invisible(NULL)
    }
    visit(value)
    invisible(NULL)
  }

  decode_by_example_program <- function(value, source_columns, limits) {
    node_budget <- new.env(parent = emptyenv())
    node_budget$remaining <- maximum_by_example_program_nodes
    source_ids <- vapply(source_columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
    source_names <- vapply(source_columns, `[[`, character(1L), "name", USE.NAMES = FALSE)

    by_example_whole_number <- function(value, label, signed = FALSE) {
      if (
        is.double(value) && length(value) == 1L && !is.na(value) &&
          value == 0 && is.infinite(1 / value) && (1 / value) < 0
      ) {
        abort("invalid_request", sprintf("%s must not be negative zero", label))
      }
      if (isTRUE(signed)) {
        signed_whole_number(value, label, maximum_revision)
      } else {
        whole_number(value, label, maximum_revision)
      }
    }

    decode <- function(program, label, depth) {
      node_budget$remaining <- node_budget$remaining - 1L
      if (node_budget$remaining < 0L) {
        abort(
          "invalid_request",
          sprintf("By-example programs may contain at most %d nodes", maximum_by_example_program_nodes)
        )
      }
      if (depth > maximum_by_example_program_depth) {
        abort(
          "invalid_request",
          sprintf("By-example programs may be at most %d levels deep", maximum_by_example_program_depth)
        )
      }
      if (!is.list(program) || is.object(program) || is.null(names(program))) {
        abort("invalid_request", sprintf("%s must be a program object", label))
      }
      if (!"kind" %in% names(program)) abort("invalid_request", sprintf("%s has invalid fields", label))
      kind <- bounded_text(program$kind, paste0(label, ".kind"), 32L)
      child <- function(key) decode(program[[key]], paste0(label, ".", key), depth + 1L)

      if (identical(kind, "column")) {
        node <- exact_record(program, c("kind", "column"), label)
        reference <- decode_column_reference(node$column, paste0(label, ".column"), limits$columnIdBytes)
        matches <- which(source_ids == reference$id)
        if (length(matches) != 1L || !identical(source_names[[matches[[1L]]]], reference$name)) {
          abort("invalid_request", "By-example program references an unavailable or stale source column")
        }
        return(list(kind = kind, column = reference))
      }
      if (identical(kind, "literal")) {
        node <- exact_record(program, c("kind", "value"), label)
        if (!by_example_json_scalar(node$value)) {
          abort("invalid_request", "By-example literal must be a finite JSON scalar")
        }
        return(list(kind = kind, value = by_example_canonical_json_scalar(node$value)))
      }
      if (identical(kind, "slice")) {
        node <- exact_record(program, c("kind", "input", "start"), label, optional_fields = "stop")
        start <- by_example_whole_number(node$start, paste0(label, ".start"))
        stop <- if ("stop" %in% names(node)) node$stop else NULL
        if (!is.null(stop)) {
          stop <- by_example_whole_number(stop, paste0(label, ".stop"))
          if (stop < start) abort("invalid_request", "By-example slice stop must not precede start")
        }
        result <- list(kind = kind, input = child("input"), start = as.integer(start))
        if ("stop" %in% names(node)) result["stop"] <- list(if (is.null(stop)) NULL else as.integer(stop))
        return(result)
      }
      if (identical(kind, "split")) {
        node <- exact_record(program, c("kind", "input", "delimiter", "index"), label)
        delimiter <- bounded_text(node$delimiter, paste0(label, ".delimiter"), maximum_by_example_string_bytes)
        index <- by_example_whole_number(node$index, paste0(label, ".index"))
        return(list(kind = kind, input = child("input"), delimiter = delimiter, index = as.integer(index)))
      }
      if (identical(kind, "concat")) {
        node <- exact_record(program, c("kind", "parts"), label)
        parts <- node$parts
        if (
          !is.list(parts) || is.object(parts) || !is.null(names(parts)) ||
            length(parts) < 1L || length(parts) > maximum_by_example_concat_parts
        ) {
          abort(
            "invalid_request",
            sprintf("By-example concat requires between 1 and %d parts", maximum_by_example_concat_parts)
          )
        }
        return(list(
          kind = kind,
          parts = lapply(seq_along(parts), function(index) {
            decode(parts[[index]], sprintf("%s.parts[%d]", label, index), depth + 1L)
          })
        ))
      }
      if (identical(kind, "regexExtract")) {
        node <- exact_record(program, c("kind", "input", "pattern", "group"), label)
        pattern <- bounded_text(node$pattern, paste0(label, ".pattern"), maximum_by_example_string_bytes)
        group <- by_example_whole_number(node$group, paste0(label, ".group"), signed = TRUE)
        return(list(
          kind = kind,
          input = child("input"),
          pattern = pattern,
          group = as.integer(group)
        ))
      }
      if (identical(kind, "regexReplace")) {
        node <- exact_record(program, c("kind", "input", "pattern", "replacement"), label)
        return(list(
          kind = kind,
          input = child("input"),
          pattern = bounded_text(node$pattern, paste0(label, ".pattern"), maximum_by_example_string_bytes),
          replacement = bounded_text(
            node$replacement,
            paste0(label, ".replacement"),
            maximum_by_example_string_bytes
          )
        ))
      }
      if (identical(kind, "case")) {
        node <- exact_record(program, c("kind", "style", "input"), label)
        style <- bounded_text(node$style, paste0(label, ".style"), 16L)
        if (!style %in% c("lower", "upper", "capitalize")) {
          abort("invalid_request", "Unsupported by-example case style")
        }
        return(list(kind = kind, style = style, input = child("input")))
      }
      if (identical(kind, "datetimeFormat")) {
        node <- exact_record(
          program,
          c("kind", "input", "inputFormat", "outputFormat"),
          label
        )
        return(list(
          kind = kind,
          input = child("input"),
          inputFormat = bounded_text(
            node$inputFormat,
            paste0(label, ".inputFormat"),
            maximum_by_example_string_bytes
          ),
          outputFormat = bounded_text(
            node$outputFormat,
            paste0(label, ".outputFormat"),
            maximum_by_example_string_bytes
          )
        ))
      }
      if (identical(kind, "arithmetic")) {
        node <- exact_record(program, c("kind", "left", "operator", "right"), label)
        operator <- bounded_text(node$operator, paste0(label, ".operator"), 16L)
        if (!operator %in% c("add", "subtract", "multiply", "divide")) {
          abort("invalid_request", "Unsupported by-example arithmetic operator")
        }
        return(list(
          kind = kind,
          left = child("left"),
          operator = operator,
          right = child("right")
        ))
      }
      abort("invalid_request", sprintf("Unsupported by-example program kind: %s", kind))
    }

    decode(value, "request.payload.step.params.program", 0L)
  }

  by_example_shortest_double_components <- function(value) {
    if (!is.double(value) || length(value) != 1L || is.na(value) || !is.finite(value)) {
      stop("Open Wrangler by-example received an invalid finite double", call. = FALSE)
    }
    negative <- value < 0 || (value == 0 && is.infinite(1 / value) && (1 / value) < 0)
    absolute <- abs(value)
    if (absolute == 0) return(list(negative = negative, digits = "0", exponent = 0L))
    shortest <- NULL
    for (precision in seq_len(17L)) {
      candidate <- sprintf(paste0("%.", precision, "g"), absolute)
      candidate <- sub(",", ".", candidate, fixed = TRUE)
      parsed <- tryCatch(
        suppressWarnings(jsonlite::fromJSON(candidate, simplifyVector = FALSE)),
        error = function(error) NULL
      )
      if (
        is.numeric(parsed) && length(parsed) == 1L && !is.na(parsed) &&
          identical(as.double(parsed), absolute)
      ) {
        shortest <- candidate
        break
      }
    }
    if (is.null(shortest)) {
      stop("Open Wrangler could not serialize a finite by-example double", call. = FALSE)
    }
    matched <- regexec(
      "^([0-9]+)(?:\\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?\\z",
      shortest,
      perl = TRUE
    )[[1L]]
    fields <- regmatches(shortest, list(matched))[[1L]]
    if (length(fields) != 4L) {
      stop("Open Wrangler could not normalize a finite by-example double", call. = FALSE)
    }
    integer_part <- fields[[2L]]
    fraction_part <- fields[[3L]]
    explicit_exponent <- if (identical(fields[[4L]], "")) 0L else suppressWarnings(as.integer(fields[[4L]]))
    combined <- paste0(integer_part, fraction_part)
    leading_zeroes <- nchar(sub("^([^1-9]*).*", "\\1", combined, perl = TRUE), type = "chars")
    digits <- substring(combined, leading_zeroes + 1L)
    if (identical(digits, "")) digits <- "0"
    list(
      negative = negative,
      digits = digits,
      exponent = as.integer(nchar(integer_part, type = "chars") + explicit_exponent - leading_zeroes - 1L)
    )
  }

  by_example_double_text <- function(value, python = FALSE) {
    parts <- by_example_shortest_double_components(value)
    if (identical(parts$digits, "0")) {
      if (python) return(if (parts$negative) "-0.0" else "0.0")
      return("0")
    }
    sign <- if (parts$negative) "-" else ""
    exponent <- parts$exponent
    digits <- parts$digits
    fixed_lower <- if (python) -4L else -6L
    fixed_upper <- if (python) 16L else 21L
    if (exponent >= fixed_lower && exponent < fixed_upper) {
      decimal_position <- exponent + 1L
      fixed <- if (decimal_position <= 0L) {
        paste0("0.", paste0(rep.int("0", -decimal_position), collapse = ""), digits)
      } else if (decimal_position >= nchar(digits, type = "chars")) {
        paste0(digits, paste0(rep.int("0", decimal_position - nchar(digits, type = "chars")), collapse = ""))
      } else {
        paste0(
          substring(digits, 1L, decimal_position),
          ".",
          substring(digits, decimal_position + 1L)
        )
      }
      if (python && !grepl("\\.", fixed, fixed = FALSE)) fixed <- paste0(fixed, ".0")
      return(paste0(sign, fixed))
    }
    mantissa <- if (nchar(digits, type = "chars") == 1L) {
      digits
    } else {
      paste0(substring(digits, 1L, 1L), ".", substring(digits, 2L))
    }
    exponent_sign <- if (exponent < 0L) "-" else "+"
    exponent_digits <- as.character(abs(exponent))
    if (python && nchar(exponent_digits, type = "chars") < 2L) {
      exponent_digits <- paste0("0", exponent_digits)
    }
    paste0(sign, mantissa, "e", exponent_sign, exponent_digits)
  }

  by_example_json_integer_text <- function(value) {
    if (is.integer(value) && length(value) == 1L && !is.na(value)) return(as.character(value))
    if (
      !is.double(value) || length(value) != 1L || is.na(value) || !is.finite(value) ||
        value != floor(value) || abs(value) > 9007199254740991
    ) return(NULL)
    sprintf("%.0f", value)
  }

  by_example_canonical_json_scalar <- function(value) {
    if (is.double(value) && value == 0 && is.infinite(1 / value) && (1 / value) < 0) return(value)
    integer_text <- by_example_json_integer_text(value)
    if (
      !is.null(integer_text) && as.double(value) >= -.Machine$integer.max &&
        as.double(value) <= .Machine$integer.max
    ) {
      return(as.integer(value))
    }
    value
  }

  by_example_utf8_scalar <- function(value) {
    if (!base::is.character(value) || base::length(value) != 1L) {
      base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
    }
    if (base::is.na(value)) return(NA_character_)
    if (base::identical(base::Encoding(value), "bytes")) {
      base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
    }
    from <- if (base::identical(base::Encoding(value), "latin1")) "latin1" else "UTF-8"
    normalized <- base::iconv(value, from = from, to = "UTF-8", sub = NA_character_)
    if (base::is.na(normalized)) {
      base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
    }
    normalized
  }

  by_example_scalar_text <- function(value) {
    if (is.null(value)) return("None")
    if (is.logical(value)) return(if (isTRUE(value)) "True" else "False")
    if (is.character(value)) return(by_example_utf8_scalar(value))
    integer_text <- by_example_json_integer_text(value)
    if (!is.null(integer_text)) return(integer_text)
    if (is.double(value)) {
      by_example_double_text(value, python = TRUE)
    } else {
      as.character(value)
    }
  }

  by_example_decimal_digit_zeroes <- function() {
    c(
      0x0030L, 0x0660L, 0x06f0L, 0x07c0L, 0x0966L, 0x09e6L, 0x0a66L, 0x0ae6L,
      0x0b66L, 0x0be6L, 0x0c66L, 0x0ce6L, 0x0d66L, 0x0de6L, 0x0e50L, 0x0ed0L,
      0x0f20L, 0x1040L, 0x1090L, 0x17e0L, 0x1810L, 0x1946L, 0x19d0L, 0x1a80L,
      0x1a90L, 0x1b50L, 0x1bb0L, 0x1c40L, 0x1c50L, 0xa620L, 0xa8d0L, 0xa900L,
      0xa9d0L, 0xa9f0L, 0xaa50L, 0xabf0L, 0xff10L, 0x104a0L, 0x10d30L, 0x10d40L,
      0x11066L,
      0x110f0L, 0x11136L, 0x111d0L, 0x112f0L, 0x11450L, 0x114d0L, 0x11650L, 0x116c0L,
      0x116d0L, 0x116daL, 0x11730L, 0x118e0L, 0x11950L, 0x11bf0L, 0x11c50L, 0x11d50L,
      0x11da0L, 0x11f50L, 0x16130L, 0x16a60L, 0x16ac0L, 0x16b50L, 0x16d70L, 0x1ccf0L,
      0x1d7ceL, 0x1d7d8L, 0x1d7e2L, 0x1d7ecL, 0x1d7f6L, 0x1e140L, 0x1e2f0L,
      0x1e4f0L, 0x1e5f1L, 0x1e950L, 0x1fbf0L
    )
  }

  by_example_decimal_digit_pattern <- function() {
    zeroes <- by_example_decimal_digit_zeroes()
    paste0(
      "[",
      paste0(sprintf("\\x{%x}-\\x{%x}", zeroes, zeroes + 9L), collapse = ""),
      "]"
    )
  }

  by_example_decimal_digit_text <- function(value) {
    zeroes <- by_example_decimal_digit_zeroes()
    codepoints <- utf8ToInt(value)
    digits <- vapply(codepoints, function(codepoint) {
      matches <- zeroes[codepoint >= zeroes & codepoint <= zeroes + 9L]
      if (length(matches) != 1L) {
        stop("By-example datetime year contains unsupported decimal digits", call. = FALSE)
      }
      as.character(codepoint - matches[[1L]])
    }, character(1L), USE.NAMES = FALSE)
    paste0(digits, collapse = "")
  }

  by_example_datetime_parts <- function(value, format) {
    full_months <- c(
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"
    )
    short_months <- c("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
    captures <- function(pattern) {
      matched <- regexec(paste0("(*UTF)(*UCP)", pattern), value, perl = TRUE)[[1L]]
      if (length(matched) == 1L && identical(as.integer(matched[[1L]]), -1L)) return(NULL)
      regmatches(value, list(matched))[[1L]][-1L]
    }
    decimal_digit <- by_example_decimal_digit_pattern()
    year_pattern <- paste0(decimal_digit, "{4}")
    month_pattern <- "(?:1[0-2]|0[1-9]|[1-9])"
    day_pattern <- paste0("(?:3[01]|[12]", decimal_digit, "|0[1-9]|[1-9]| [1-9])")
    whitespace_pattern <- "(?:\\s|[\\x{1c}-\\x{1f}])+"
    fields <- switch(
      format,
      "%Y-%m-%d" = list(parts = captures(paste0("^(", year_pattern, ")-(", month_pattern, ")-(", day_pattern, ")\\z")), order = c(1L, 2L, 3L)),
      "%d/%m/%Y" = list(parts = captures(paste0("^(", day_pattern, ")/(", month_pattern, ")/(", year_pattern, ")\\z")), order = c(3L, 2L, 1L)),
      "%m/%d/%Y" = list(parts = captures(paste0("^(", month_pattern, ")/(", day_pattern, ")/(", year_pattern, ")\\z")), order = c(2L, 3L, 1L)),
      "%Y/%m/%d" = list(parts = captures(paste0("^(", year_pattern, ")/(", month_pattern, ")/(", day_pattern, ")\\z")), order = c(1L, 2L, 3L)),
      "%d-%m-%Y" = list(parts = captures(paste0("^(", day_pattern, ")-(", month_pattern, ")-(", year_pattern, ")\\z")), order = c(3L, 2L, 1L)),
      "%m-%d-%Y" = list(parts = captures(paste0("^(", month_pattern, ")-(", day_pattern, ")-(", year_pattern, ")\\z")), order = c(2L, 3L, 1L)),
      "%Y%m%d" = list(parts = captures(paste0("^(", year_pattern, ")(", month_pattern, ")(", day_pattern, ")\\z")), order = c(1L, 2L, 3L)),
      "%d %B %Y" = {
        parts <- captures(paste0("^(", day_pattern, ")", whitespace_pattern, "([A-Za-z]+)", whitespace_pattern, "(", year_pattern, ")\\z"))
        if (!is.null(parts)) parts[[2L]] <- as.character(match(
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", parts[[2L]]),
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", full_months)
        ))
        list(parts = parts, order = c(3L, 2L, 1L))
      },
      "%B %d, %Y" = {
        parts <- captures(paste0("^([A-Za-z]+)", whitespace_pattern, "(", day_pattern, "),", whitespace_pattern, "(", year_pattern, ")\\z"))
        if (!is.null(parts)) parts[[1L]] <- as.character(match(
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", parts[[1L]]),
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", full_months)
        ))
        list(parts = parts, order = c(2L, 3L, 1L))
      },
      "%b %d, %Y" = {
        parts <- captures(paste0("^([A-Za-z]+)", whitespace_pattern, "(", day_pattern, "),", whitespace_pattern, "(", year_pattern, ")\\z"))
        if (!is.null(parts)) parts[[1L]] <- as.character(match(
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", parts[[1L]]),
          chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", short_months)
        ))
        list(parts = parts, order = c(2L, 3L, 1L))
      },
      "%Y" = list(parts = captures(paste0("^(", year_pattern, ")\\z")), order = c(1L, 0L, 0L)),
      "%m/%Y" = list(parts = captures(paste0("^(", month_pattern, ")/(", year_pattern, ")\\z")), order = c(2L, 1L, 0L)),
      NULL
    )
    if (is.null(fields) || is.null(fields$parts) || anyNA(fields$parts)) {
      stop("By-example datetime input does not match its format", call. = FALSE)
    }
    components <- c(NA_integer_, 1L, 1L)
    for (index in seq_along(fields$order)) {
      destination <- fields$order[[index]]
      if (destination != 0L) {
        text <- if (destination %in% c(1L, 3L)) {
          by_example_decimal_digit_text(if (destination == 3L) sub("^ ", "", fields$parts[[index]]) else fields$parts[[index]])
        } else {
          fields$parts[[index]]
        }
        components[[destination]] <- suppressWarnings(as.integer(text))
      }
    }
    year <- components[[1L]]
    month <- components[[2L]]
    day <- components[[3L]]
    leap <- year %% 4L == 0L && (year %% 100L != 0L || year %% 400L == 0L)
    month_days <- c(31L, if (leap) 29L else 28L, 31L, 30L, 31L, 30L, 31L, 31L, 30L, 31L, 30L, 31L)
    if (
      anyNA(c(year, month, day)) || year < 1L || year > 9999L ||
        month < 1L || month > 12L || day < 1L || day > month_days[[month]]
    ) {
      stop("By-example datetime input is outside the supported calendar", call. = FALSE)
    }
    list(year = year, month = month, day = day, fullMonths = full_months, shortMonths = short_months)
  }

  by_example_format_datetime_parts <- function(parts, format) {
    switch(
      format,
      "%Y-%m-%d" = sprintf("%04d-%02d-%02d", parts$year, parts$month, parts$day),
      "%d/%m/%Y" = sprintf("%02d/%02d/%04d", parts$day, parts$month, parts$year),
      "%m/%d/%Y" = sprintf("%02d/%02d/%04d", parts$month, parts$day, parts$year),
      "%Y/%m/%d" = sprintf("%04d/%02d/%02d", parts$year, parts$month, parts$day),
      "%d-%m-%Y" = sprintf("%02d-%02d-%04d", parts$day, parts$month, parts$year),
      "%m-%d-%Y" = sprintf("%02d-%02d-%04d", parts$month, parts$day, parts$year),
      "%Y%m%d" = sprintf("%04d%02d%02d", parts$year, parts$month, parts$day),
      "%d %B %Y" = sprintf("%02d %s %04d", parts$day, parts$fullMonths[[parts$month]], parts$year),
      "%B %d, %Y" = sprintf("%s %02d, %04d", parts$fullMonths[[parts$month]], parts$day, parts$year),
      "%b %d, %Y" = sprintf("%s %02d, %04d", parts$shortMonths[[parts$month]], parts$day, parts$year),
      "%Y" = sprintf("%04d", parts$year),
      "%m/%Y" = sprintf("%02d/%04d", parts$month, parts$year),
      stop("Unsupported by-example datetime format", call. = FALSE)
    )
  }

  by_example_normalize_integer_text <- function(value) {
    if (!is.character(value) || length(value) != 1L || is.na(value) || !grepl("^-?[0-9]+\\z", value, perl = TRUE)) {
      stop("Open Wrangler by-example received invalid exact integer text", call. = FALSE)
    }
    negative <- startsWith(value, "-")
    magnitude <- if (negative) substring(value, 2L) else value
    magnitude <- sub("^0+", "", magnitude, perl = TRUE)
    if (identical(magnitude, "")) magnitude <- "0"
    if (negative && !identical(magnitude, "0")) paste0("-", magnitude) else magnitude
  }

  by_example_abs_integer_compare <- function(left, right) {
    if (nchar(left) != nchar(right)) return(if (nchar(left) < nchar(right)) -1L else 1L)
    if (identical(left, right)) 0L else if (left < right) -1L else 1L
  }

  by_example_abs_integer_add <- function(left, right) {
    left_digits <- rev(utf8ToInt(left) - 48L)
    right_digits <- rev(utf8ToInt(right) - 48L)
    length_out <- max(length(left_digits), length(right_digits))
    length(left_digits) <- length_out
    length(right_digits) <- length_out
    left_digits[is.na(left_digits)] <- 0L
    right_digits[is.na(right_digits)] <- 0L
    output <- integer(length_out + 1L)
    carry <- 0L
    for (index in seq_len(length_out)) {
      total <- left_digits[[index]] + right_digits[[index]] + carry
      output[[index]] <- total %% 10L
      carry <- total %/% 10L
    }
    output[[length_out + 1L]] <- carry
    while (length(output) > 1L && output[[length(output)]] == 0L) output <- output[-length(output)]
    paste0(rev(output), collapse = "")
  }

  by_example_abs_integer_subtract <- function(left, right) {
    left_digits <- rev(utf8ToInt(left) - 48L)
    right_digits <- rev(utf8ToInt(right) - 48L)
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
    while (length(output) > 1L && output[[length(output)]] == 0L) output <- output[-length(output)]
    paste0(rev(output), collapse = "")
  }

  by_example_abs_integer_multiply <- function(left, right) {
    if (identical(left, "0") || identical(right, "0")) return("0")
    left_digits <- rev(utf8ToInt(left) - 48L)
    right_digits <- rev(utf8ToInt(right) - 48L)
    output <- integer(length(left_digits) + length(right_digits) + 1L)
    for (left_index in seq_along(left_digits)) {
      carry <- 0L
      for (right_index in seq_along(right_digits)) {
        output_index <- left_index + right_index - 1L
        total <- output[[output_index]] + left_digits[[left_index]] * right_digits[[right_index]] + carry
        output[[output_index]] <- total %% 10L
        carry <- total %/% 10L
      }
      output_index <- left_index + length(right_digits)
      while (carry > 0L) {
        total <- output[[output_index]] + carry
        output[[output_index]] <- total %% 10L
        carry <- total %/% 10L
        output_index <- output_index + 1L
      }
    }
    while (length(output) > 1L && output[[length(output)]] == 0L) output <- output[-length(output)]
    paste0(rev(output), collapse = "")
  }

  by_example_signed_integer_binary <- function(left, operator, right) {
    left <- by_example_normalize_integer_text(left)
    right <- by_example_normalize_integer_text(right)
    left_negative <- startsWith(left, "-")
    right_negative <- startsWith(right, "-")
    left_abs <- if (left_negative) substring(left, 2L) else left
    right_abs <- if (right_negative) substring(right, 2L) else right
    if (identical(operator, "subtract")) right_negative <- !right_negative && !identical(right_abs, "0")
    if (identical(operator, "multiply")) {
      magnitude <- by_example_abs_integer_multiply(left_abs, right_abs)
      negative <- xor(left_negative, startsWith(right, "-"))
      return(if (negative && !identical(magnitude, "0")) paste0("-", magnitude) else magnitude)
    }
    if (!operator %in% c("add", "subtract")) {
      stop("Open Wrangler exact by-example arithmetic received an invalid operator", call. = FALSE)
    }
    if (identical(left_negative, right_negative)) {
      magnitude <- by_example_abs_integer_add(left_abs, right_abs)
      return(if (left_negative && !identical(magnitude, "0")) paste0("-", magnitude) else magnitude)
    }
    comparison <- by_example_abs_integer_compare(left_abs, right_abs)
    if (comparison == 0L) return("0")
    if (comparison > 0L) {
      magnitude <- by_example_abs_integer_subtract(left_abs, right_abs)
      if (left_negative) paste0("-", magnitude) else magnitude
    } else {
      magnitude <- by_example_abs_integer_subtract(right_abs, left_abs)
      if (right_negative) paste0("-", magnitude) else magnitude
    }
  }

  by_example_checked_integer_text <- function(value) {
    value <- by_example_normalize_integer_text(value)
    magnitude <- if (startsWith(value, "-")) substring(value, 2L) else value
    envelope <- paste0(rep.int("9", 38L), collapse = "")
    if (
      nchar(magnitude) > 38L ||
        (nchar(magnitude) == 38L && magnitude > envelope)
    ) {
      stop("Open Wrangler by-example integer arithmetic exceeds the checked 38-digit envelope", call. = FALSE)
    }
    value
  }

  by_example_integer64_text <- function(value) {
    value <- by_example_checked_integer_text(value)
    negative <- startsWith(value, "-")
    magnitude <- if (negative) substring(value, 2L) else value
    limit <- if (negative) "9223372036854775808" else "9223372036854775807"
    if (
      nchar(magnitude) > nchar(limit) ||
        (nchar(magnitude) == nchar(limit) && magnitude > limit)
    ) {
      stop(
        "Open Wrangler exact by-example arithmetic exceeds R's signed-integer64 representation",
        call. = FALSE
      )
    }
    value
  }

  by_example_safe_integer_literal <- function(value) {
    value <- by_example_normalize_integer_text(value)
    negative <- startsWith(value, "-")
    magnitude <- if (negative) substring(value, 2L) else value
    maximum_safe <- "9007199254740991"
    if (
      nchar(magnitude) > nchar(maximum_safe) ||
        (nchar(magnitude) == nchar(maximum_safe) && magnitude > maximum_safe)
    ) return(NULL)
    numeric <- suppressWarnings(as.double(value))
    if (!is.finite(numeric) || !identical(by_example_json_integer_text(numeric), value)) return(NULL)
    if (numeric >= -.Machine$integer.max && numeric <= .Machine$integer.max) as.integer(numeric) else numeric
  }

  by_example_abs_integer_divmod <- function(numerator, denominator) {
    numerator <- by_example_normalize_integer_text(numerator)
    denominator <- by_example_normalize_integer_text(denominator)
    if (startsWith(numerator, "-") || startsWith(denominator, "-") || identical(denominator, "0")) {
      stop("Open Wrangler exact integer division received invalid magnitudes", call. = FALSE)
    }
    quotient <- character()
    remainder <- "0"
    digits <- strsplit(numerator, "", fixed = TRUE)[[1L]]
    for (digit in digits) {
      remainder <- by_example_normalize_integer_text(paste0(remainder, digit))
      quotient_digit <- 0L
      while (by_example_abs_integer_compare(remainder, denominator) >= 0L) {
        remainder <- by_example_abs_integer_subtract(remainder, denominator)
        quotient_digit <- quotient_digit + 1L
      }
      quotient <- c(quotient, as.character(quotient_digit))
    }
    list(
      quotient = by_example_normalize_integer_text(paste0(quotient, collapse = "")),
      remainder = by_example_normalize_integer_text(remainder)
    )
  }

  by_example_integer_ratio <- function(numerator, denominator) {
    numerator <- by_example_normalize_integer_text(numerator)
    denominator <- by_example_normalize_integer_text(denominator)
    if (identical(denominator, "0")) return(NULL)
    negative <- xor(startsWith(numerator, "-"), startsWith(denominator, "-"))
    numerator_abs <- if (startsWith(numerator, "-")) substring(numerator, 2L) else numerator
    denominator_abs <- if (startsWith(denominator, "-")) substring(denominator, 2L) else denominator
    divided <- by_example_abs_integer_divmod(numerator_abs, denominator_abs)
    if (!identical(divided$remainder, "0")) return(NULL)
    if (negative && !identical(divided$quotient, "0")) paste0("-", divided$quotient) else divided$quotient
  }

  by_example_slice_scalar <- function(value, start, stop = NULL) {
    characters <- strsplit(value, "", fixed = TRUE)[[1L]]
    length_value <- length(characters)
    stop_value <- if (is.null(stop)) length_value else min(stop, length_value)
    if (start >= stop_value || start >= length_value) return("")
    paste0(characters[seq.int(start + 1L, stop_value)], collapse = "")
  }

  by_example_split_part_scalar <- function(value, delimiter, index) {
    if (identical(delimiter, "")) stop("By-example split delimiter may not be empty", call. = FALSE)
    matches <- gregexpr(delimiter, value, fixed = TRUE)[[1L]]
    if (length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)) {
      if (index != 0L) return(NULL)
      if (nchar(value, type = "bytes") > 8192L) {
        stop("By-example split would produce oversized text", call. = FALSE)
      }
      return(value)
    }
    delimiter_length <- nchar(delimiter, type = "chars")
    starts <- as.integer(matches) - 1L
    if (index > length(starts)) return(NULL)
    start <- if (index == 0L) 0L else starts[[index]] + delimiter_length
    end <- if (index < length(starts)) starts[[index + 1L]] else NULL
    output_characters <- if (is.null(end)) nchar(value, type = "chars") - start else end - start
    if (!is.finite(output_characters) || output_characters > 8192L) {
      stop("By-example split would produce oversized text", call. = FALSE)
    }
    result <- by_example_slice_scalar(value, start, end)
    if (nchar(result, type = "bytes") > 8192L) {
      stop("By-example split would produce oversized text", call. = FALSE)
    }
    result
  }

  by_example_regex_extract_scalar <- function(value, pattern, group) {
    resolved_pattern <- if (identical(pattern, "(\\d+)")) {
      paste0("(*UTF)(*UCP)(", by_example_decimal_digit_pattern(), "+)")
    } else {
      paste0("(*UCP)", pattern)
    }
    matched <- regexec(resolved_pattern, value, perl = TRUE)[[1L]]
    if (length(matched) == 1L && identical(as.integer(matched[[1L]]), -1L)) return(NULL)
    target <- group + 1L
    match_lengths <- attr(matched, "match.length", exact = TRUE)
    if (target < 1L || target > length(matched) || matched[[target]] < 0L) return(NULL)
    if (match_lengths[[target]] > 8192L) {
      stop("By-example regex extraction would produce oversized text", call. = FALSE)
    }
    result <- substring(
      value,
      matched[[target]],
      matched[[target]] + match_lengths[[target]] - 1L
    )
    if (nchar(result, type = "bytes") > 8192L) {
      stop("By-example regex extraction would produce oversized text", call. = FALSE)
    }
    result
  }

  by_example_regex_replace_scalar <- function(value, pattern, replacement) {
    matched <- gregexpr(paste0("(*UCP)", pattern), value, perl = TRUE)[[1L]]
    if (length(matched) == 1L && identical(as.integer(matched[[1L]]), -1L)) return(value)
    matched_values <- regmatches(value, list(matched))[[1L]]
    projected_bytes <-
      as.double(nchar(value, type = "bytes")) -
        sum(as.double(nchar(matched_values, type = "bytes"))) +
        length(matched_values) * as.double(nchar(replacement, type = "bytes"))
    if (!is.finite(projected_bytes) || projected_bytes > 8192L) {
      stop("By-example regex replacement would produce oversized text", call. = FALSE)
    }
    copy <- value
    regmatches(copy, list(matched)) <- list(rep.int(replacement, length(matched)))
    copy
  }

  by_example_evaluate_scalar <- function(program, inputs, source_columns) {
    source_ids <- vapply(source_columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
    evaluate <- function(node) {
      kind <- node$kind
      if (identical(kind, "column")) {
        position <- match(node$column$id, source_ids)
        if (is.na(position) || !identical(source_columns[[position]]$name, node$column$name)) {
          stop("By-example program references an unavailable column", call. = FALSE)
        }
        return(inputs[[position]])
      }
      if (identical(kind, "literal")) return(node$value)
      if (identical(kind, "slice")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        return(by_example_slice_scalar(by_example_scalar_text(value), node$start, node$stop))
      }
      if (identical(kind, "split")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        return(by_example_split_part_scalar(
          by_example_scalar_text(value),
          node$delimiter,
          node$index
        ))
      }
      if (identical(kind, "concat")) {
        values <- lapply(node$parts, evaluate)
        if (any(vapply(values, is.null, logical(1L), USE.NAMES = FALSE))) return(NULL)
        return(paste0(vapply(values, by_example_scalar_text, character(1L), USE.NAMES = FALSE), collapse = ""))
      }
      if (identical(kind, "regexExtract")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        return(by_example_regex_extract_scalar(by_example_scalar_text(value), node$pattern, node$group))
      }
      if (identical(kind, "regexReplace")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        return(by_example_regex_replace_scalar(by_example_scalar_text(value), node$pattern, node$replacement))
      }
      if (identical(kind, "case")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        value <- by_example_scalar_text(value)
        if (identical(node$style, "lower")) {
          return(chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", value))
        }
        if (identical(node$style, "upper")) {
          return(chartr("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", value))
        }
        characters <- strsplit(value, "", fixed = TRUE)[[1L]]
        if (length(characters) == 0L) return("")
        return(paste0(
          chartr("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", characters[[1L]]),
          if (length(characters) == 1L) "" else chartr(
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
            "abcdefghijklmnopqrstuvwxyz",
            paste0(characters[-1L], collapse = "")
          )
        ))
      }
      if (identical(kind, "datetimeFormat")) {
        value <- evaluate(node$input)
        if (is.null(value)) return(NULL)
        parts <- by_example_datetime_parts(by_example_scalar_text(value), node$inputFormat)
        return(by_example_format_datetime_parts(parts, node$outputFormat))
      }
      if (identical(kind, "arithmetic")) {
        left <- evaluate(node$left)
        right <- evaluate(node$right)
        if (
          is.null(left) || is.null(right) || is.logical(left) || is.logical(right) ||
            !is.numeric(left) || !is.numeric(right) || !is.finite(left) || !is.finite(right)
        ) {
          stop("By-example arithmetic inputs must be finite numbers", call. = FALSE)
        }
        left_integer <- by_example_json_integer_text(left)
        right_integer <- by_example_json_integer_text(right)
        if (!is.null(left_integer) && !is.null(right_integer) && !identical(node$operator, "divide")) {
          exact <- by_example_checked_integer_text(by_example_signed_integer_binary(
            left_integer,
            node$operator,
            right_integer
          ))
          return(structure(exact, class = "openwrangler_by_example_integer_text"))
        }
        result <- switch(
          node$operator,
          add = as.double(left) + as.double(right),
          subtract = as.double(left) - as.double(right),
          multiply = as.double(left) * as.double(right),
          divide = {
            if (right == 0) stop("By-example arithmetic cannot divide by zero", call. = FALSE)
            as.double(left) / as.double(right)
          }
        )
        if (!is.numeric(result) || length(result) != 1L || !is.finite(result)) {
          stop("By-example arithmetic overflowed", call. = FALSE)
        }
        return(result)
      }
      stop("Unsupported by-example program", call. = FALSE)
    }
    evaluate(program)
  }

  by_example_equal <- function(left, right) {
    if (inherits(left, "openwrangler_by_example_integer_text")) {
      if (inherits(right, "openwrangler_by_example_integer_text")) return(identical(unclass(left), unclass(right)))
      right_integer <- by_example_json_integer_text(right)
      if (!is.null(right_integer)) return(identical(unclass(left), right_integer))
      return(FALSE)
    }
    if (inherits(right, "openwrangler_by_example_integer_text")) return(by_example_equal(right, left))
    if (is.null(left) || is.null(right)) return(is.null(left) && is.null(right))
    if (is.logical(left) || is.logical(right)) {
      return(is.logical(left) && is.logical(right) && identical(left, right))
    }
    if (is.numeric(left) && is.numeric(right)) {
      if (
        length(left) != 1L || length(right) != 1L || !is.finite(left) || !is.finite(right)
      ) return(FALSE)
      left_integer <- by_example_json_integer_text(left)
      right_integer <- by_example_json_integer_text(right)
      if (!is.null(left_integer) && !is.null(right_integer)) {
        return(identical(left_integer, right_integer))
      }
      if (xor(is.null(left_integer), is.null(right_integer))) {
        integer_value <- if (is.null(left_integer)) as.double(right_integer) else as.double(left_integer)
        float_value <- if (is.null(left_integer)) as.double(left) else as.double(right)
        return(identical(integer_value, float_value))
      }
      return(abs(as.double(left) - as.double(right)) <= 1e-12)
    }
    is.character(left) && is.character(right) && identical(left, right)
  }

  by_example_json_string <- function(value, ensure_ascii) {
    codepoints <- utf8ToInt(enc2utf8(value))
    escaped <- vapply(codepoints, function(codepoint) {
      if (codepoint == 34L) return("\\\"")
      if (codepoint == 92L) return("\\\\")
      if (codepoint == 8L) return("\\b")
      if (codepoint == 9L) return("\\t")
      if (codepoint == 10L) return("\\n")
      if (codepoint == 12L) return("\\f")
      if (codepoint == 13L) return("\\r")
      if (codepoint < 32L || (ensure_ascii && codepoint > 126L)) {
        if (codepoint <= 65535L) return(sprintf("\\u%04x", codepoint))
        scalar <- codepoint - 65536L
        return(paste0(
          sprintf("\\u%04x", 55296L + scalar %/% 1024L),
          sprintf("\\u%04x", 56320L + scalar %% 1024L)
        ))
      }
      intToUtf8(codepoint)
    }, character(1L), USE.NAMES = FALSE)
    paste0("\"", paste0(escaped, collapse = ""), "\"")
  }

  by_example_program_key <- function(program, ensure_ascii = TRUE, compact = FALSE) {
    internalize <- function(value) {
      if (!is.list(value)) return(value)
      if (!is.null(names(value)) && identical(value$kind, "column")) {
        return(list(kind = "column", column = value$column$id))
      }
      result <- lapply(value, internalize)
      names(result) <- names(value)
      result
    }
    serialize <- function(value) {
      if (is.null(value)) return("null")
      if (is.character(value)) return(by_example_json_string(value, ensure_ascii))
      if (is.logical(value)) return(if (isTRUE(value)) "true" else "false")
      if (is.integer(value)) return(as.character(value))
      if (is.double(value)) {
        integer_text <- by_example_json_integer_text(value)
        return(if (is.null(integer_text)) by_example_double_text(value, python = TRUE) else integer_text)
      }
      if (!is.list(value)) stop("Invalid by-example candidate key value", call. = FALSE)
      if (is.null(names(value))) {
        return(paste0("[", paste0(vapply(value, serialize, character(1L)), collapse = if (compact) "," else ", "), "]"))
      }
      ordered <- order(enc2utf8(names(value)), method = "radix")
      separator <- if (compact) ":" else ": "
      fields <- vapply(ordered, function(index) {
        paste0(by_example_json_string(names(value)[[index]], ensure_ascii), separator, serialize(value[[index]]))
      }, character(1L), USE.NAMES = FALSE)
      paste0("{", paste0(fields, collapse = if (compact) "," else ", "), "}")
    }
    enc2utf8(serialize(internalize(program)))
  }

  by_example_program_matches <- function(program, examples, source_columns) {
    tryCatch(
      all(vapply(examples, function(example) {
        by_example_equal(
          by_example_evaluate_scalar(program, example$inputs, source_columns),
          example$output
        )
      }, logical(1L), USE.NAMES = FALSE)),
      error = function(error) FALSE,
      warning = function(warning) FALSE
    )
  }

  by_example_candidate_literals_are_portable <- function(program) {
    if (!is.list(program) || is.null(names(program))) return(FALSE)
    if (identical(program$kind, "literal")) return(by_example_json_scalar(program$value))
    for (key in c("input", "left", "right")) {
      if (!is.null(program[[key]]) && !by_example_candidate_literals_are_portable(program[[key]])) return(FALSE)
    }
    if (!is.null(program$parts)) {
      if (!all(vapply(program$parts, by_example_candidate_literals_are_portable, logical(1L)))) return(FALSE)
    }
    TRUE
  }

  by_example_canonicalize_candidate_literals <- function(program) {
    if (identical(program$kind, "literal")) {
      program["value"] <- list(by_example_canonical_json_scalar(program$value))
      return(program)
    }
    for (key in c("input", "left", "right")) {
      if (!is.null(program[[key]])) {
        program[[key]] <- by_example_canonicalize_candidate_literals(program[[key]])
      }
    }
    if (!is.null(program$parts)) {
      program$parts <- lapply(program$parts, by_example_canonicalize_candidate_literals)
    }
    program
  }

  by_example_python_regex_escape <- function(value) {
    characters <- strsplit(value, "", fixed = TRUE)[[1L]]
    if (length(characters) == 0L) return("")
    specials <- c("\t", "\n", "\v", "\f", "\r", " ", "#", "$", "&", "(", ")", "*", "+", "-", ".", "?", "[", "\\", "]", "^", "{", "|", "}", "~")
    paste0(vapply(characters, function(character) {
      if (character %in% specials) paste0("\\", character) else character
    }, character(1L), USE.NAMES = FALSE), collapse = "")
  }

  by_example_permutations <- function(values, length_out) {
    if (length_out == 1L) return(lapply(values, function(value) value))
    result <- list()
    for (value in values) {
      remaining <- values[values != value]
      tails <- by_example_permutations(remaining, length_out - 1L)
      for (tail in tails) result[[length(result) + 1L]] <- c(value, tail)
    }
    result
  }

  by_example_concat_literals <- function(column_indexes, example) {
    if (is.null(example$output) || any(vapply(example$inputs[column_indexes], is.null, logical(1L)))) return(NULL)
    output <- by_example_scalar_text(example$output)
    cursor <- 0L
    literals <- character()
    for (column_index in column_indexes) {
      token <- by_example_scalar_text(example$inputs[[column_index]])
      suffix <- substring(output, cursor + 1L)
      relative <- regexpr(token, suffix, fixed = TRUE)[[1L]]
      if (relative < 0L) return(NULL)
      position <- cursor + relative - 1L
      literals <- c(literals, by_example_slice_scalar(output, cursor, position))
      cursor <- position + nchar(token, type = "chars")
    }
    c(literals, by_example_slice_scalar(output, cursor, NULL))
  }

  synthesize_by_example_program <- function(source_columns, examples) {
    candidates <- list()
    candidate_indexes <- new.env(hash = TRUE, parent = emptyenv())
    add_candidate <- function(program, cost) {
      program <- by_example_canonicalize_candidate_literals(program)
      if (!by_example_candidate_literals_are_portable(program)) return(invisible(NULL))
      if (!by_example_program_matches(program, examples, source_columns)) return(invisible(NULL))
      key <- by_example_program_key(program, ensure_ascii = FALSE, compact = TRUE)
      rank_key <- by_example_program_key(program, ensure_ascii = TRUE, compact = FALSE)
      if (exists(key, envir = candidate_indexes, inherits = FALSE)) {
        index <- get(key, envir = candidate_indexes, inherits = FALSE)
        if (cost < candidates[[index]]$cost) candidates[[index]]$cost <<- cost
      } else {
        index <- length(candidates) + 1L
        candidates[[index]] <<- list(
          cost = as.integer(cost),
          program = program,
          key = key,
          rankKey = rank_key
        )
        assign(key, index, envir = candidate_indexes)
      }
      invisible(NULL)
    }
    outputs <- lapply(examples, `[[`, "output")
    if (all(vapply(outputs[-1L], function(value) by_example_equal(value, outputs[[1L]]), logical(1L)))) {
      add_candidate(list(kind = "literal", value = outputs[[1L]]), 1L)
    }

    for (column_index in seq_along(source_columns)) {
      reference <- source_columns[[column_index]]
      direct <- list(kind = "column", column = reference)
      add_candidate(direct, 1L)
      for (style in c("lower", "upper", "capitalize")) {
        add_candidate(list(kind = "case", style = style, input = direct), 2L)
      }

      first_input <- examples[[1L]]$inputs[[column_index]]
      if (!is.null(first_input)) {
        value <- by_example_scalar_text(first_input)
        value <- by_example_slice_scalar(value, 0L, min(nchar(value, type = "chars"), maximum_by_example_slice_source_characters))
        output <- by_example_scalar_text(examples[[1L]]$output)
        value_length <- nchar(value, type = "chars")
        for (start in 0:value_length) {
          for (stop in start:value_length) {
            if (identical(by_example_slice_scalar(value, start, stop), output)) {
              add_candidate(
                list(kind = "slice", input = direct, start = as.integer(start), stop = as.integer(stop)),
                2L
              )
            }
          }
        }
      }

      for (delimiter in by_example_delimiters) {
        for (index in 0:3) {
          add_candidate(
            list(kind = "split", input = direct, delimiter = delimiter, index = as.integer(index)),
            2L
          )
        }
      }
      for (pattern in by_example_regex_patterns) {
        add_candidate(list(kind = "regexExtract", input = direct, pattern = pattern, group = 1L), 3L)
      }

      replacements <- lapply(examples, function(example) {
        before_value <- example$inputs[[column_index]]
        after_value <- example$output
        if (is.null(before_value) || is.null(after_value)) return(NULL)
        before <- strsplit(by_example_scalar_text(before_value), "", fixed = TRUE)[[1L]]
        after <- strsplit(by_example_scalar_text(after_value), "", fixed = TRUE)[[1L]]
        prefix <- 0L
        while (prefix < min(length(before), length(after)) && identical(before[[prefix + 1L]], after[[prefix + 1L]])) {
          prefix <- prefix + 1L
        }
        suffix <- 0L
        while (
          suffix < min(length(before) - prefix, length(after) - prefix) &&
            identical(before[[length(before) - suffix]], after[[length(after) - suffix]])
        ) {
          suffix <- suffix + 1L
        }
        before_end <- length(before) - suffix
        after_end <- length(after) - suffix
        find <- if (prefix >= before_end) "" else paste0(before[seq.int(prefix + 1L, before_end)], collapse = "")
        replacement <- if (prefix >= after_end) "" else paste0(after[seq.int(prefix + 1L, after_end)], collapse = "")
        list(find = find, replacement = replacement)
      })
      if (
        length(replacements) > 0L && !any(vapply(replacements, is.null, logical(1L))) &&
          all(vapply(replacements[-1L], identical, logical(1L), replacements[[1L]])) &&
          !identical(replacements[[1L]]$find, "")
      ) {
        add_candidate(list(
          kind = "regexReplace",
          input = direct,
          pattern = by_example_python_regex_escape(replacements[[1L]]$find),
          replacement = replacements[[1L]]$replacement
        ), 3L)
      }

      for (input_format in by_example_date_formats) {
        for (output_format in by_example_date_formats[by_example_date_formats != input_format]) {
          add_candidate(list(
            kind = "datetimeFormat",
            input = direct,
            inputFormat = input_format,
            outputFormat = output_format
          ), 3L)
        }
      }

      first_output <- examples[[1L]]$output
      if (
        !is.null(first_input) && !is.logical(first_input) && is.numeric(first_input) && is.finite(first_input) &&
          !is.null(first_output) && !is.logical(first_output) && is.numeric(first_output) && is.finite(first_output)
      ) {
        literal <- function(value) list(kind = "literal", value = value)
        arithmetic <- function(operator, right) list(kind = "arithmetic", left = direct, operator = operator, right = right)
        numeric_delta <- function(left, right) {
          left_integer <- by_example_json_integer_text(left)
          right_integer <- by_example_json_integer_text(right)
          if (!is.null(left_integer) && !is.null(right_integer)) {
            return(by_example_safe_integer_literal(by_example_signed_integer_binary(
              left_integer,
              "subtract",
              right_integer
            )))
          }
          result <- as.double(left) - as.double(right)
          if (is.finite(result)) result else NULL
        }
        add_delta <- numeric_delta(first_output, first_input)
        subtract_delta <- numeric_delta(first_input, first_output)
        if (!is.null(add_delta)) add_candidate(arithmetic("add", literal(add_delta)), 2L)
        if (!is.null(subtract_delta)) add_candidate(arithmetic("subtract", literal(subtract_delta)), 2L)
        if (first_input != 0) {
          output_integer <- by_example_json_integer_text(first_output)
          input_integer <- by_example_json_integer_text(first_input)
          exact_ratio <- if (!is.null(output_integer) && !is.null(input_integer)) {
            by_example_integer_ratio(output_integer, input_integer)
          } else NULL
          ratio <- if (!is.null(exact_ratio)) {
            by_example_safe_integer_literal(exact_ratio)
          } else {
            as.double(first_output) / as.double(first_input)
          }
          if (!is.null(ratio) && is.numeric(ratio) && is.finite(ratio)) {
            add_candidate(arithmetic("multiply", literal(ratio)), 2L)
          }
        }
        if (first_output != 0) {
          input_integer <- by_example_json_integer_text(first_input)
          output_integer <- by_example_json_integer_text(first_output)
          exact_ratio <- if (!is.null(input_integer) && !is.null(output_integer)) {
            by_example_integer_ratio(input_integer, output_integer)
          } else NULL
          ratio <- if (!is.null(exact_ratio)) {
            by_example_safe_integer_literal(exact_ratio)
          } else {
            as.double(first_input) / as.double(first_output)
          }
          if (!is.null(ratio) && is.numeric(ratio) && is.finite(ratio)) {
            add_candidate(arithmetic("divide", literal(ratio)), 2L)
          }
        }
      }
    }

    if (length(source_columns) >= 2L) {
      for (indexes in by_example_permutations(seq_along(source_columns), 2L)) {
        left <- list(kind = "column", column = source_columns[[indexes[[1L]]]])
        right <- list(kind = "column", column = source_columns[[indexes[[2L]]]])
        for (operator in c("add", "subtract", "multiply", "divide")) {
          add_candidate(list(kind = "arithmetic", left = left, operator = operator, right = right), 2L)
        }
      }
    }

    for (length_out in c(2L, 3L)) {
      if (length(source_columns) < length_out) next
      for (indexes in by_example_permutations(seq_along(source_columns), length_out)) {
        literal_sets <- lapply(examples, function(example) by_example_concat_literals(indexes, example))
        if (
          length(literal_sets) == 0L || is.null(literal_sets[[1L]]) ||
            any(vapply(literal_sets[-1L], function(value) !identical(value, literal_sets[[1L]]), logical(1L)))
        ) next
        literals <- literal_sets[[1L]]
        parts <- list()
        for (index in seq_along(indexes)) {
          if (!identical(literals[[index]], "")) {
            parts[[length(parts) + 1L]] <- list(kind = "literal", value = literals[[index]])
          }
          parts[[length(parts) + 1L]] <- list(kind = "column", column = source_columns[[indexes[[index]]]])
        }
        if (!identical(literals[[length(literals)]], "")) {
          parts[[length(parts) + 1L]] <- list(kind = "literal", value = literals[[length(literals)]])
        }
        add_candidate(list(kind = "concat", parts = parts), 1L + length(parts))
      }
    }

    if (length(candidates) == 0L) {
      abort(
        "invalid_request",
        paste0(
          "No deterministic slicing, splitting, concatenation, literal, regex, casing, datetime, ",
          "or arithmetic program satisfies every example. Add or correct examples."
        )
      )
    }
    costs <- vapply(candidates, `[[`, integer(1L), "cost", USE.NAMES = FALSE)
    keys <- vapply(candidates, `[[`, character(1L), "rankKey", USE.NAMES = FALSE)
    ranked <- order(costs, keys, method = "radix")
    selected <- candidates[[ranked[[1L]]]]
    equally_simple <- sum(costs == selected$cost)
    warnings <- list()
    if (equally_simple > 1L) {
      warnings <- list(sprintf(
        "Ambiguous examples: %d equally simple programs match. Preview the selected result carefully.",
        equally_simple
      ))
    } else if (length(candidates) > 1L) {
      warnings <- list(sprintf(
        "%d programs match; Open Wrangler selected the simplest deterministic program.",
        length(candidates)
      ))
    }
    list(program = selected$program, warnings = warnings, candidateCount = as.integer(length(candidates)))
  }

  decode_by_example_params <- function(value, step_id, limits) {
    params <- exact_record(
      value,
      c("sourceColumns", "newColumn", "examples"),
      "request.payload.step.params",
      optional_fields = c("program", "warnings", "candidateCount")
    )
    source_columns <- params$sourceColumns
    if (
      !is.list(source_columns) || is.object(source_columns) || !is.null(names(source_columns)) ||
        length(source_columns) < 1L || length(source_columns) > maximum_by_example_sources
    ) {
      abort(
        "invalid_request",
        sprintf(
          "request.payload.step.params.sourceColumns must contain between 1 and %d column references",
          maximum_by_example_sources
        )
      )
    }
    source_columns <- lapply(seq_along(source_columns), function(index) {
      decode_column_reference(
        source_columns[[index]],
        sprintf("request.payload.step.params.sourceColumns[%d]", index),
        limits$columnIdBytes
      )
    })
    source_ids <- vapply(source_columns, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (anyDuplicated(source_ids)) {
      abort("invalid_request", "request.payload.step.params.sourceColumns contains a repeated column identity")
    }
    new_column <- bounded_text(
      params$newColumn,
      "request.payload.step.params.newColumn",
      maximum_variable_name_bytes
    )
    if (identical(new_column, "")) {
      abort("invalid_request", "request.payload.step.params.newColumn may not be empty")
    }

    raw_examples <- params$examples
    if (
      !is.list(raw_examples) || is.object(raw_examples) || !is.null(names(raw_examples)) ||
        length(raw_examples) < 2L || length(raw_examples) > maximum_by_example_examples
    ) {
      abort(
        "invalid_request",
        sprintf(
          "request.payload.step.params.examples must contain between 2 and %d examples",
          maximum_by_example_examples
        )
      )
    }
    examples <- lapply(seq_along(raw_examples), function(index) {
      example <- exact_record(
        raw_examples[[index]],
        c("inputs", "output"),
        sprintf("request.payload.step.params.examples[%d]", index)
      )
      inputs <- example$inputs
      if (
        !is.list(inputs) || is.object(inputs) || !is.null(names(inputs)) ||
          length(inputs) != length(source_columns)
      ) {
        abort(
          "invalid_request",
          sprintf(
            "request.payload.step.params.examples[%d].inputs must align with every source column",
            index
          )
        )
      }
      if (
        any(!vapply(inputs, by_example_json_scalar, logical(1L), USE.NAMES = FALSE)) ||
          !by_example_json_scalar(example$output)
      ) {
        abort("invalid_request", "By-example inputs and outputs must be finite JSON scalar values")
      }
      list(inputs = inputs, output = example$output)
    })

    if ("warnings" %in% names(params)) {
      warnings <- params$warnings
      if (
        !is.list(warnings) || is.object(warnings) || !is.null(names(warnings)) ||
          length(warnings) > maximum_by_example_warnings ||
          any(!vapply(warnings, function(item) {
            is.character(item) && length(item) == 1L && !is.na(item)
          }, logical(1L), USE.NAMES = FALSE))
      ) {
        abort(
          "invalid_request",
          sprintf("request.payload.step.params.warnings must contain at most %d strings", maximum_by_example_warnings)
        )
      }
      warnings <- vapply(seq_along(warnings), function(index) {
        bounded_text(
          warnings[[index]],
          sprintf("request.payload.step.params.warnings[%d]", index),
          maximum_by_example_string_bytes
        )
      }, character(1L), USE.NAMES = FALSE)
    }
    if ("candidateCount" %in% names(params)) {
      candidate_count <- params$candidateCount
      if (
        length(candidate_count) != 1L || !is.numeric(candidate_count) || is.na(candidate_count) ||
          !is.finite(candidate_count) || candidate_count < 1 || candidate_count > 9007199254740991 ||
          candidate_count != floor(candidate_count)
      ) {
        abort("invalid_request", "request.payload.step.params.candidateCount must be positive")
      }
    }

    saved_program <- if ("program" %in% names(params)) {
      decode_by_example_program(params$program, source_columns, limits)
    } else {
      NULL
    }
    validate_by_example_text_budget(params)
    synthesized <- synthesize_by_example_program(source_columns, examples)
    if (!is.null(saved_program) && (
      !identical(saved_program, synthesized$program) ||
        !by_example_program_matches(saved_program, examples, source_columns)
    )) {
      abort(
        "invalid_request",
        "The saved by-example program is not the deterministic program selected for these examples"
      )
    }
    normalized <- list(
      sourceColumns = source_columns,
      newColumn = new_column,
      examples = examples,
      program = synthesized$program,
      warnings = synthesized$warnings,
      candidateCount = synthesized$candidateCount
    )
    validate_by_example_text_budget(normalized)
    list(
      id = step_id,
      kind = "byExample",
      params = normalized,
      outputId = bounded_text(
        paste0("c:step:", step_id, ":0"),
        "the derived R by-example column identity",
        limits$columnIdBytes
      )
    )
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

  bind_rename_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (
      length(matches) != 1L ||
        !identical(schema[[matches[[1L]]]]$name, step$params$column$name)
    ) {
      abort("stale_column", "The rename column reference no longer matches the active R dataframe", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = as.integer(matches[[1L]]),
      oldName = step$params$column$name,
      newName = step$params$newName
    )
  }

  bind_clone_step <- function(capture, step) {
    schema <- unclass(capture$descriptor$schema)
    attributes(schema) <- NULL
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (
      length(matches) != 1L ||
        !identical(schema[[matches[[1L]]]]$name, step$params$column$name)
    ) {
      abort("stale_column", "The clone column reference no longer matches the active R dataframe", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = as.integer(matches[[1L]]),
      oldName = step$params$column$name,
      newName = step$params$newName,
      outputId = step$outputId
    )
  }

  # Canonical finite integer text needs at most 35 base-1e9 limbs. Binary word folding
  # keeps integer totals below 2^46 and floor division exact, without floating formatting.
  formula_integer_matches <- function(value, parsed) {
    if (abs(parsed) <= .Machine$integer.max) return(identical(as.character(as.integer(parsed)), value))
    words <- readBin(writeBin(abs(parsed), raw(), size = 8L, endian = "little"),
      integer(), n = 4L, size = 2L, signed = FALSE, endian = "little")
    shift <- words[[4L]] %/% 16L - 1075L
    words[[4L]] <- words[[4L]] %% 16L + 16L
    if (shift < 0L) {
      words <- as.integer((abs(parsed) %/% (65536^(0L:3L))) %% 65536)
      shift <- 0L
    }
    words <- rev(words)
    digits <- numeric(35L)
    used <- 1L
    last <- 5L + shift %/% 16L
    for (index in seq_len(last)) {
      multiplier <- if (index == last) 2^(shift %% 16L) else 65536
      carry <- if (index <= 4L) words[[index]] else 0
      for (digit in seq_len(used)) {
        total <- digits[[digit]] * multiplier + carry
        carry <- floor(total / 1e9)
        digits[[digit]] <- total - carry * 1e9
      }
      if (carry != 0) {
        used <- used + 1L
        digits[[used]] <- carry
      }
    }
    magnitude <- paste0(as.character(as.integer(digits[[used]])), if (used > 1L) {
      paste0(sprintf("%09d", as.integer(rev(digits[seq_len(used - 1L)]))), collapse = "")
    } else "")
    identical(if (parsed < 0) paste0("-", magnitude) else magnitude, value)
  }

  bind_formula_step <- function(frame_contract, capture, step) {
    schema <- capture$descriptor$schema
    resolve_operand <- function(reference, label) {
      matches <- which(vapply(schema, function(column) identical(column$id, reference$id), logical(1L)))
      if (
        length(matches) != 1L ||
          !identical(schema[[matches[[1L]]]]$name, reference$name)
      ) {
        abort("stale_column", sprintf("The %s formula column no longer matches the active R dataframe", label), TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (!column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid_request", "Formula requires an R integer, double, or integer64 column", TRUE)
      }
      list(position = position, name = column$name, id = column$id, semanticKind = column$semantics$kind)
    }
    bind_value <- function(value, label) {
      if (is.character(value)) {
        parsed <- frame_contract$parse_finite_number(value, label)
        if (!formula_integer_matches(value, parsed)) {
          abort("invalid_request", "The Formula integer literal cannot be represented exactly as an R numeric scalar", TRUE)
        }
        return(if (parsed >= -.Machine$integer.max && parsed <= .Machine$integer.max) as.integer(parsed) else parsed)
      }
      value
    }
    bind_term <- function(term, label) {
      right <- if (is.null(term$rightColumn)) NULL else resolve_operand(term$rightColumn, paste(label, "right"))
      value <- if (is.null(term$value)) NULL else bind_value(term$value, paste0("request.payload.step.params.", label, ".value"))
      if (is.null(right) == is.null(value)) {
        abort("invalid_request", sprintf("The %s formula term requires exactly one right column or value", label), TRUE)
      }
      list(operator = term$operator, right = right, value = value)
    }
    left <- resolve_operand(step$params$leftColumn, "left")
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (step$params$newColumn %in% names || step$outputId %in% ids) {
      abort("invalid_request", "The Formula output column already exists", TRUE)
    }
    if (!is.null(step$params$terms)) {
      terms <- lapply(seq_along(step$params$terms), function(index) {
        bind_term(step$params$terms[[index]], sprintf("terms[[%d]]", index))
      })
      return(list(
        id = step$id,
        kind = step$kind,
        left = left,
        terms = terms,
        newName = step$params$newColumn,
        outputId = step$outputId
      ))
    }
    right <- if (is.null(step$params$rightColumn)) NULL else resolve_operand(step$params$rightColumn, "right")
    value <- if (is.null(step$params$value)) NULL else bind_value(step$params$value, "request.payload.step.params.value")
    if (is.null(right) == is.null(value)) {
      abort("invalid_request", "The Formula requires exactly one right column or value", TRUE)
    }
    term <- list(operator = step$params$operator, right = right, value = value)
    list(
      id = step$id,
      kind = step$kind,
      left = left,
      right = right,
      value = value,
      operator = step$params$operator,
      terms = list(term),
      newName = step$params$newColumn,
      outputId = step$outputId
    )
  }

  bind_datetime_format_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (
      length(matches) != 1L ||
        !identical(schema[[matches[[1L]]]]$name, step$params$column$name)
    ) {
      abort("stale_column", "The datetime-format column no longer matches the active R dataframe", TRUE)
    }
    position <- as.integer(matches[[1L]])
    column <- schema[[position]]
    if (!column$semantics$kind %in% c("date", "datetime", "clock_datetime")) {
      abort("invalid_request", "Format Datetime requires an R Date, POSIXct or clock timestamp column", TRUE)
    }
    in_place <- is.null(step$params$newColumn) || identical(step$params$newColumn, column$name)
    new_name <- if (in_place) column$name else step$params$newColumn
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (!in_place && (new_name %in% names || step$outputId %in% ids)) {
      abort("invalid_request", "The Format Datetime output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = position,
      oldName = column$name,
      newName = new_name,
      inPlace = in_place,
      outputId = step$outputId,
      semanticKind = column$semantics$kind,
      timezone = column$semantics$timezone,
      clock = column$semantics$clock,
      precision = column$semantics$precision,
      format = step$params$format
    )
  }

  datetime_semantics_aware <- function(semantics) {
    if (identical(semantics$kind, "clock_datetime")) return(identical(semantics$clock, "sys"))
    if (identical(semantics$kind, "datetime")) {
      timezone <- semantics$timezone
      return(!is.null(timezone) && nzchar(timezone[[1L]]))
    }
    FALSE
  }

  bind_datetime_transform_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (
      length(matches) != 1L ||
        !identical(schema[[matches[[1L]]]]$name, step$params$column$name)
    ) {
      abort("stale_column", "The datetime column reference no longer matches the active R dataframe", TRUE)
    }
    position <- as.integer(matches[[1L]])
    column <- schema[[position]]
    allowed_kinds <- if (identical(step$kind, "convertTimezone")) {
      c("datetime", "clock_datetime")
    } else {
      c("date", "datetime", "clock_datetime")
    }
    if (!column$semantics$kind %in% allowed_kinds) {
      abort(
        "invalid_request",
        if (identical(step$kind, "convertTimezone")) {
          "Timezone conversion requires an R POSIXct or clock timestamp column"
        } else {
          sprintf("%s requires an R Date, POSIXct or clock timestamp column", step$kind)
        },
        TRUE
      )
    }
    in_place <- is.null(step$params$newColumn) || identical(step$params$newColumn, column$name)
    new_name <- if (in_place) column$name else step$params$newColumn
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (!in_place && (new_name %in% names || step$outputId %in% ids)) {
      abort("invalid_request", sprintf("The %s output column already exists", step$kind), TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = position,
      oldName = column$name,
      newName = new_name,
      inPlace = in_place,
      outputId = step$outputId,
      semanticKind = column$semantics$kind,
      timezone = column$semantics$timezone,
      clock = column$semantics$clock,
      precision = column$semantics$precision,
      part = step$params$part,
      amount = step$params$amount,
      unit = step$params$unit,
      targetTimezone = step$params$timezone
    )
  }

  bind_date_diff_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    find_column <- function(reference, label) {
      matches <- which(vapply(schema, function(column) identical(column$id, reference$id), logical(1L)))
      if (
        length(matches) != 1L ||
          !identical(schema[[matches[[1L]]]]$name, reference$name)
      ) {
        abort("stale_column", sprintf("The dateDiff %s column reference no longer matches the active R dataframe", label), TRUE)
      }
      position <- as.integer(matches[[1L]])
      list(position = position, column = schema[[position]])
    }
    start <- find_column(step$params$startColumn, "start")
    end <- find_column(step$params$endColumn, "end")
    if (identical(start$position, end$position)) {
      abort("invalid_request", "dateDiff.startColumn and endColumn must reference distinct columns.", TRUE)
    }
    if (
      !start$column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
        !end$column$semantics$kind %in% c("date", "datetime", "clock_datetime")
    ) {
      abort("invalid_request", "Date difference requires R Date, POSIXct or clock timestamp columns", TRUE)
    }
    if (datetime_semantics_aware(start$column$semantics) != datetime_semantics_aware(end$column$semantics)) {
      abort(
        "invalid_request",
        "Date difference requires columns with matching timezone awareness; date and naive values cannot mix with timezone-aware datetimes.",
        TRUE
      )
    }
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (step$params$newColumn %in% names || step$outputId %in% ids) {
      abort("invalid_request", "The Date difference output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      startPosition = start$position,
      startName = start$column$name,
      endPosition = end$position,
      endName = end$column$name,
      unit = step$params$unit,
      newName = step$params$newColumn,
      outputId = step$outputId
    )
  }

  bind_text_length_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (
      length(matches) != 1L ||
        !identical(schema[[matches[[1L]]]]$name, step$params$column$name)
    ) {
      abort("stale_column", "The text length column reference no longer matches the active R dataframe", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = as.integer(matches[[1L]]),
      oldName = step$params$column$name,
      newName = step$params$newColumn,
      outputId = step$outputId
    )
  }

  bind_categorical_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    references <- if (identical(step$kind, "oneHotEncode")) {
      step$params$columns
    } else {
      list(step$params$column)
    }
    columns <- lapply(seq_along(references), function(index) {
      reference <- references[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A categorical column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (
        identical(step$kind, "multiLabelBinarize") &&
          !column$semantics$kind %in% c("character", "factor")
      ) {
        abort("invalid_request", "Multi-label binarization requires an R character or factor column", TRUE)
      }
      list(
        id = column$id,
        position = position,
        name = column$name,
        semanticsKind = column$semantics$kind,
        storageMode = column$semantics$storageMode,
        classes = column$semantics$classes,
        timezone = column$semantics$timezone,
        units = column$semantics$units
      )
    })
    bound <- list(
      id = step$id,
      kind = step$kind,
      columns = columns,
      dropOriginal = isTRUE(step$params$dropOriginal),
      generatedNames = character(),
      removedNames = if (isTRUE(step$params$dropOriginal)) {
        selected_positions <- vapply(columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
        vapply(columns[base::order(selected_positions)], `[[`, character(1L), "name", USE.NAMES = FALSE)
      } else {
        character()
      }
    )
    if (identical(step$kind, "oneHotEncode")) {
      bound$prefixSeparator <- step$params$prefixSeparator
    } else {
      bound$delimiter <- step$params$delimiter
      bound$prefix <- step$params$prefix
    }
    bound
  }

  bind_slice_rows_step <- function(capture, step) {
    stratify <- NULL
    if (!is.null(step$params$stratifyColumn)) {
      schema <- capture$descriptor$schema
      matches <- which(vapply(schema, function(column) identical(column$id, step$params$stratifyColumn$id), logical(1L)))
      if (
        length(matches) != 1L ||
          !identical(schema[[matches[[1L]]]]$name, step$params$stratifyColumn$name)
      ) {
        abort("stale_column", "The sliceRows stratify column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      semantics_kind <- schema[[position]]$semantics$kind
      if (!semantics_kind %in% c(
        "character", "factor", "integer", "integer64", "double", "logical",
        "date", "datetime", "clock_datetime", "difftime"
      )) {
        abort("invalid_request", "Slice rows can stratify only by an orderable scalar column", TRUE)
      }
      stratify <- list(position = position, name = schema[[position]]$name, semanticsKind = semantics_kind)
    }
    list(
      id = step$id,
      kind = step$kind,
      mode = step$params$mode,
      count = step$params$count,
      percentage = step$params$percentage,
      seed = step$params$seed,
      stratify = stratify
    )
  }

  bind_combine_columns_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    columns <- lapply(step$params$columns, function(reference) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A combine-columns column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (!column$semantics$kind %in% c("character", "factor")) {
        abort("invalid_request", "Combine columns can join only text columns", TRUE)
      }
      list(
        id = column$id,
        position = position,
        name = column$name,
        semanticsKind = column$semantics$kind
      )
    })
    positions <- vapply(columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    names <- vapply(columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (anyDuplicated(positions)) {
      abort("invalid_request", "Combine columns requires distinct input columns", TRUE)
    }
    if (
      step$params$newColumn %in% vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE) ||
        step$outputId %in% schema_ids ||
        startsWith(tolower(step$params$newColumn), "__open_wrangler_internal_row_id_")
    ) {
      abort("invalid_request", "The combine-columns output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      columns = columns,
      positions = positions,
      names = names,
      delimiter = step$params$delimiter,
      nullHandling = step$params$nullHandling,
      newName = step$params$newColumn,
      outputId = step$outputId
    )
  }

  bind_text_transform_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    references <- if ("columns" %in% names(step$params)) step$params$columns else list(step$params$column)
    targets <- lapply(seq_along(references), function(index) {
      reference <- references[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "The text-transform column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      in_place_target <- is.null(step$params$newColumn) || identical(step$params$newColumn, reference$name)
      output_id <- if (in_place_target) reference$id else step$outputId
      list(
        position = position,
        oldName = reference$name,
        newName = if (in_place_target) reference$name else step$params$newColumn,
        inPlace = in_place_target,
        outputId = output_id
      )
    })
    in_place <- all(vapply(targets, `[[`, logical(1L), "inPlace", USE.NAMES = FALSE))
    positions <- vapply(targets, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    old_names <- vapply(targets, `[[`, character(1L), "oldName", USE.NAMES = FALSE)
    new_names <- vapply(targets, `[[`, character(1L), "newName", USE.NAMES = FALSE)
    output_ids <- vapply(targets, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
    bound <- list(
      id = step$id,
      kind = step$kind,
      targets = targets,
      positions = positions,
      names = old_names,
      newNames = new_names,
      outputIds = output_ids,
      inPlace = in_place
    )
    if (length(targets) == 1L) {
      bound$position <- targets[[1L]]$position
      bound$oldName <- targets[[1L]]$oldName
      bound$newName <- targets[[1L]]$newName
      bound$outputId <- targets[[1L]]$outputId
      if (!in_place) {
        bound$outputIds <- NULL
        bound$names <- NULL
      }
    }
    if (identical(step$kind, "findReplace")) {
      bound$find <- step$params$find
      bound$replacement <- step$params$replacement
      bound$regex <- step$params$regex
    } else if (identical(step$kind, "stripText")) {
      bound$characters <- step$params$characters
    } else if (identical(step$kind, "splitText")) {
      bound$delimiter <- step$params$delimiter
      bound$index <- step$params$index
    }
    bound
  }

  bind_split_text_columns_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, step$params$column$name)) {
      abort("stale_column", "The split-text column reference no longer matches the active R dataframe", TRUE)
    }
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (any(step$params$newColumns %in% names) || any(step$outputIds %in% ids)) {
      abort("invalid_request", "A split-text output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = as.integer(matches[[1L]]),
      oldName = step$params$column$name,
      delimiter = step$params$delimiter,
      newNames = step$params$newColumns,
      outputIds = step$outputIds
    )
  }

  bind_pivot_longer_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    columns <- lapply(step$params$columns, function(reference) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A Pivot longer column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      list(
        id = reference$id,
        name = reference$name,
        position = position,
        semantics = schema[[position]]$semantics
      )
    })
    positions <- vapply(columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    if (anyDuplicated(positions)) abort("invalid_request", "Pivot longer input columns must be unique", TRUE)
    supported <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
    first_semantics <- columns[[1L]]$semantics
    if (
      !first_semantics$kind %in% supported ||
        any(!vapply(columns, function(column) identical(column$semantics, first_semantics), logical(1L)))
    ) {
      abort(
        "invalid_request",
        "Pivot longer requires exact R scalar metadata, including factor levels/order, timezone, duration units, and integer64 semantics",
        TRUE
      )
    }
    input_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    output_names <- c(step$params$labelColumn, step$params$valueColumn)
    input_keys <- vapply(input_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
    output_keys <- vapply(output_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
    if (anyDuplicated(output_keys) || any(output_keys %in% input_keys)) {
      abort("invalid_request", "Pivot-longer output names collide under the portable collision rule", TRUE)
    }
    input_rows <- as.double(capture$descriptor$shape$rows)
    output_rows <- input_rows * length(columns)
    if (!is.finite(output_rows) || output_rows > 2147483647) {
      abort("operation-output-too-large", "Pivot longer would exceed the portable 2,147,483,647-row limit", TRUE)
    }
    retained_positions <- setdiff(seq_along(schema), positions)
    list(
      id = step$id,
      kind = step$kind,
      columns = columns,
      positions = positions,
      selectedNames = vapply(columns, `[[`, character(1L), "name", USE.NAMES = FALSE),
      retainedPositions = as.integer(retained_positions),
      removedNames = input_names[positions],
      clockValues = identical(first_semantics$kind, "clock_datetime"),
      labelName = step$params$labelColumn,
      valueName = step$params$valueColumn,
      outputIds = step$outputIds,
      outputRows = output_rows
    )
  }

  bind_pivot_wider_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    bind_reference <- function(reference, label) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", sprintf("The Pivot wider %s reference no longer matches the active R dataframe", label), TRUE)
      }
      position <- as.integer(matches[[1L]])
      list(
        id = reference$id,
        name = reference$name,
        position = position,
        semantics = schema[[position]]$semantics,
        type = schema[[position]]$type
      )
    }
    names_from <- bind_reference(step$params$namesFrom, "names-from")
    values_from <- bind_reference(step$params$valuesFrom, "values-from")
    if (identical(names_from$id, values_from$id)) {
      abort("invalid_request", "Pivot wider requires distinct source columns", TRUE)
    }
    if (!names_from$semantics$kind %in% c("character", "factor")) {
      abort("invalid_request", "Pivot wider names-from requires an R character or factor column", TRUE)
    }
    supported <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
    if (!values_from$semantics$kind %in% supported) {
      abort("invalid_request", "Pivot wider values-from requires a portable scalar R column", TRUE)
    }
    selected_positions <- c(names_from$position, values_from$position)
    retained_positions <- setdiff(seq_along(schema), selected_positions)
    if (any(!vapply(schema[retained_positions], function(column) column$semantics$kind %in% supported, logical(1L)))) {
      abort("invalid_request", "Pivot wider identifier columns require portable scalar R values", TRUE)
    }
    retained_names <- vapply(schema[retained_positions], `[[`, character(1L), "name", USE.NAMES = FALSE)
    output_names <- vapply(step$params$outputs, `[[`, character(1L), "name", USE.NAMES = FALSE)
    input_keys <- vapply(retained_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
    output_name_keys <- vapply(output_names, portable_pivot_longer_name_key, character(1L), USE.NAMES = FALSE)
    if (anyDuplicated(output_name_keys) || any(output_name_keys %in% input_keys)) {
      abort("invalid_request", "Pivot-wider output names collide under the portable collision rule", TRUE)
    }
    if (length(retained_positions) + length(output_names) > 2048L) {
      abort("operation-output-too-large", "Pivot wider would exceed the portable 2,048-column limit", TRUE)
    }
    output_keys <- vapply(step$params$outputs, `[[`, character(1L), "key", USE.NAMES = FALSE)
    if (anyDuplicated(output_keys)) abort("invalid_request", "Pivot wider output keys must be unique", TRUE)
    output_ids <- vapply(step$params$outputs, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
    list(
      id = step$id,
      kind = step$kind,
      namesFrom = names_from,
      valuesFrom = values_from,
      retainedPositions = as.integer(retained_positions),
      integer64Keys = any(vapply(schema[retained_positions], function(column) identical(column$semantics$kind, "integer64"), logical(1L))),
      clockKeys = any(vapply(schema[retained_positions], function(column) identical(column$semantics$kind, "clock_datetime"), logical(1L))),
      removedNames = c(names_from$name, values_from$name),
      outputKeys = output_keys,
      outputNames = output_names,
      outputIds = output_ids,
      valueSemantics = values_from$semantics
    )
  }

  bind_regex_extraction_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    matches <- which(vapply(schema, function(column) identical(column$id, step$params$column$id), logical(1L)))
    if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, step$params$column$name)) {
      abort("stale_column", "The regex-extraction column reference no longer matches the active R dataframe", TRUE)
    }
    position <- as.integer(matches[[1L]])
    if (!schema[[position]]$semantics$kind %in% c("character", "factor")) {
      abort("invalid_request", "Regex extraction requires an R character or factor column", TRUE)
    }
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (step$params$newColumn %in% names || step$outputId %in% ids) {
      abort("invalid_request", "The regex-extraction output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      position = position,
      oldName = step$params$column$name,
      pattern = step$params$pattern,
      group = step$params$group,
      newName = step$params$newColumn,
      participationPattern = step$participationPattern,
      outputId = step$outputId
    )
  }

  bind_numeric_transform_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    references <- if ("columns" %in% names(step$params)) step$params$columns else list(step$params$column)
    targets <- lapply(seq_along(references), function(index) {
      reference <- references[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "The numeric column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (!column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid_request", "The selected R column is not numeric", TRUE)
      }
      in_place_target <- !identical(step$kind, "denseRank") &&
        (is.null(step$params$newColumn) || identical(step$params$newColumn, reference$name))
      list(
        position = position,
        oldName = reference$name,
        newName = if (in_place_target) reference$name else step$params$newColumn,
        inPlace = in_place_target,
        outputId = if (in_place_target) reference$id else step$outputId,
        semanticKind = column$semantics$kind
      )
    })
    in_place <- all(vapply(targets, `[[`, logical(1L), "inPlace", USE.NAMES = FALSE))
    positions <- vapply(targets, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    old_names <- vapply(targets, `[[`, character(1L), "oldName", USE.NAMES = FALSE)
    new_names <- vapply(targets, `[[`, character(1L), "newName", USE.NAMES = FALSE)
    output_ids <- vapply(targets, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
    bound <- list(
      id = step$id,
      kind = step$kind,
      targets = targets,
      positions = positions,
      names = old_names,
      newNames = new_names,
      outputIds = output_ids,
      inPlace = in_place,
      semanticKind = targets[[1L]]$semanticKind,
      decimals = step$params$decimals,
      direction = step$params$direction
    )
    if (length(targets) == 1L) {
      bound$position <- targets[[1L]]$position
      bound$oldName <- targets[[1L]]$oldName
      bound$newName <- targets[[1L]]$newName
      bound$outputId <- targets[[1L]]$outputId
      if (!in_place) {
        bound$outputIds <- NULL
        bound$names <- NULL
      }
    }
    bound
  }

  bind_fill_missing_step <- function(frame_contract, capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    target_columns <- lapply(seq_along(step$params$columns), function(index) {
      reference <- step$params$columns[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "The fill-missing column reference no longer matches the active R dataframe", TRUE)
      }
      list(
        reference = reference,
        position = as.integer(matches[[1L]]),
        column = schema[[matches[[1L]]]]
      )
    })
    target_ids <- vapply(target_columns, function(entry) entry$reference$id, character(1L), USE.NAMES = FALSE)
    replacement_kind <- step$params$replacement$kind
    resolve_order <- function(index) {
      rule <- step$params$replacement$orderBy[[index]]
      reference <- rule$column
      order_matches <- which(schema_ids == reference$id)
      if (length(order_matches) != 1L || !identical(schema[[order_matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A directional ordering column no longer matches the active R dataframe", TRUE)
      }
      order_position <- as.integer(order_matches[[1L]])
      order_column <- schema[[order_position]]
      if (order_column$id %in% target_ids) {
        abort("invalid_request", "A fill target cannot also be a directional ordering column", TRUE)
      }
      list(
        id = order_column$id,
        position = order_position,
        name = order_column$name,
        semanticsKind = order_column$semantics$kind,
        units = order_column$semantics$units,
        direction = rule$direction,
        nulls = rule$nulls
      )
    }
    order_by <- if (identical(replacement_kind, "directional")) {
      lapply(seq_along(step$params$replacement$orderBy), resolve_order)
    } else {
      list()
    }
    group_keys <- list()
    if (identical(replacement_kind, "groupedStatistic")) {
      supported_key_kinds <- c(
        "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
      )
      group_keys <- lapply(seq_along(step$params$replacement$keys), function(index) {
        reference <- step$params$replacement$keys[[index]]
        key_matches <- which(schema_ids == reference$id)
        if (length(key_matches) != 1L || !identical(schema[[key_matches[[1L]]]]$name, reference$name)) {
          abort("stale_column", "A grouping column no longer matches the active R dataframe", TRUE)
        }
        key_position <- as.integer(key_matches[[1L]])
        key_column <- schema[[key_position]]
        if (key_column$id %in% target_ids) {
          abort("invalid_request", "A fill target cannot also be a grouping column", TRUE)
        }
        if (!key_column$semantics$kind %in% supported_key_kinds) {
          abort(
            "invalid_request",
            sprintf("R %s columns cannot be used as grouped-fill keys", key_column$semantics$kind),
            TRUE
          )
        }
        list(
          id = key_column$id,
          position = key_position,
          name = key_column$name,
          semanticsKind = key_column$semantics$kind,
          units = key_column$semantics$units,
          direction = "asc",
          nulls = "first"
        )
      })
      key_ids <- vapply(group_keys, `[[`, character(1L), "id", USE.NAMES = FALSE)
      if (length(group_keys) == 0L || anyDuplicated(key_ids)) {
        abort("invalid_request", "Grouped fill requires unique grouping columns", TRUE)
      }
    }
    interpolation_coordinate <- NULL
    if (identical(replacement_kind, "linearInterpolation")) {
      reference <- step$params$replacement$coordinate
      coordinate_matches <- which(schema_ids == reference$id)
      if (length(coordinate_matches) != 1L || !identical(schema[[coordinate_matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "The interpolation coordinate no longer matches the active R dataframe", TRUE)
      }
      coordinate_position <- as.integer(coordinate_matches[[1L]])
      coordinate_column <- schema[[coordinate_position]]
      if (coordinate_column$id %in% target_ids) {
        abort("invalid_request", "A fill target cannot also be the interpolation coordinate", TRUE)
      }
      if (!coordinate_column$semantics$kind %in% c("integer", "double", "date", "datetime", "clock_datetime")) {
        abort(
          "invalid_request",
          "Linear interpolation requires a numeric, Date, POSIXct or clock timestamp coordinate column",
          TRUE
        )
      }
      interpolation_coordinate <- list(
        id = coordinate_column$id,
        position = coordinate_position,
        name = coordinate_column$name,
        semanticsKind = coordinate_column$semantics$kind
      )
    }
    targets <- lapply(target_columns, function(entry) {
      position <- entry$position
      column <- entry$column
      semantic_kind <- column$semantics$kind
      compatible <- if (identical(replacement_kind, "linearInterpolation")) {
        identical(semantic_kind, "double")
      } else if (identical(replacement_kind, "groupedStatistic")) {
        switch(
          step$params$replacement$statistic,
          mean = identical(semantic_kind, "double"),
          median = semantic_kind %in% c("integer", "integer64", "double"),
          mostFrequent = semantic_kind %in% c("character", "factor", "logical"),
          FALSE
        )
      } else if (identical(replacement_kind, "directional")) {
        semantic_kind %in% c(
          "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
        )
      } else if (identical(replacement_kind, "fallbackColumns")) {
        semantic_kind %in% c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime")
      } else {
        switch(
          semantic_kind,
          character = replacement_kind %in% c("mostFrequent", "string"),
          factor = replacement_kind %in% c("mostFrequent", "string"),
          integer = replacement_kind %in% c("median", "integer"),
          integer64 = replacement_kind %in% c("median", "integer"),
          double = replacement_kind %in% c("mean", "median", "integer", "float"),
          logical = replacement_kind %in% c("mostFrequent", "boolean"),
          date = identical(replacement_kind, "date"),
          datetime = identical(replacement_kind, "datetime"),
          clock_datetime = identical(replacement_kind, "datetime"),
          FALSE
        )
      }
      if (!compatible) {
        abort("invalid_request", "The replacement is incompatible with the selected R column", TRUE)
      }
      fallback_columns <- list()
      if (identical(replacement_kind, "fallbackColumns")) {
        compatible_fallback_kind <- function(fallback_kind) {
          if (semantic_kind %in% c("character", "factor")) return(fallback_kind %in% c("character", "factor"))
          if (semantic_kind %in% c("integer", "integer64")) return(fallback_kind %in% c("integer", "integer64"))
          identical(fallback_kind, semantic_kind)
        }
        compatible_fallback_clock <- function(fallback) {
          !identical(semantic_kind, "clock_datetime") ||
            (identical(fallback$semantics$clock, column$semantics$clock) &&
              identical(fallback$semantics$precision, column$semantics$precision))
        }
        fallback_columns <- lapply(seq_along(step$params$replacement$columns), function(index) {
          reference <- step$params$replacement$columns[[index]]
          fallback_matches <- which(schema_ids == reference$id)
          if (length(fallback_matches) != 1L || !identical(schema[[fallback_matches[[1L]]]]$name, reference$name)) {
            abort("stale_column", "A fallback column reference no longer matches the active R dataframe", TRUE)
          }
          fallback_position <- as.integer(fallback_matches[[1L]])
          fallback <- schema[[fallback_position]]
          if (fallback$id %in% target_ids) {
            abort("invalid_request", "A fill target cannot also be a fallback column", TRUE)
          }
          if (!compatible_fallback_kind(fallback$semantics$kind) || !compatible_fallback_clock(fallback)) {
            abort(
              "invalid_request",
              sprintf("Fallback column %s is incompatible with the selected R column", fallback$name),
              TRUE
            )
          }
          list(
            id = fallback$id,
            position = fallback_position,
            oldName = fallback$name,
            semanticKind = fallback$semantics$kind,
            timezone = fallback$semantics$timezone,
            clock = fallback$semantics$clock,
            precision = fallback$semantics$precision
          )
        })
      }
      replacement <- step$params$replacement
      if (identical(semantic_kind, "double") && replacement_kind %in% c("integer", "float")) {
        replacement$value <- frame_contract$parse_finite_number(replacement$value, "replacement$value")
      }
      list(
        position = position,
        oldName = column$name,
        newName = column$name,
        inPlace = TRUE,
        outputId = column$id,
        columnType = column$type,
        semanticKind = semantic_kind,
        timezone = column$semantics$timezone,
        clock = column$semantics$clock,
        precision = column$semantics$precision,
        ordered = isTRUE(column$semantics$ordered),
        levels = if (is.null(column$semantics$levels)) character() else column$semantics$levels,
        replacement = replacement,
        fallbackColumns = fallback_columns,
        orderBy = order_by,
        groupKeys = group_keys,
        interpolationCoordinate = interpolation_coordinate
      )
    })
    positions <- vapply(targets, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    old_names <- vapply(targets, `[[`, character(1L), "oldName", USE.NAMES = FALSE)
    output_ids <- vapply(targets, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
    first <- targets[[1L]]
    list(
      id = step$id,
      kind = step$kind,
      targets = targets,
      inPlace = TRUE,
      positions = positions,
      names = old_names,
      outputIds = output_ids,
      position = first$position,
      oldName = first$oldName,
      newName = first$newName,
      outputId = first$outputId,
      columnType = first$columnType,
      semanticKind = first$semanticKind,
      timezone = first$timezone,
      clock = first$clock,
      precision = first$precision,
      ordered = first$ordered,
      levels = first$levels,
      replacement = first$replacement,
      fallbackColumns = first$fallbackColumns,
      orderBy = first$orderBy,
      groupKeys = first$groupKeys,
      interpolationCoordinate = first$interpolationCoordinate
    )
  }

  bind_cast_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    targets <- lapply(seq_along(step$params$columns), function(index) {
      reference <- step$params$columns[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "The cast column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if ("inputFormat" %in% names(step$params) && !identical(column$semantics$kind, "character")) {
        abort("invalid_request", "castColumn inputFormat requires a character source column", TRUE)
      }
      list(
        position = position,
        oldName = reference$name,
        newName = reference$name,
        inPlace = TRUE,
        outputId = reference$id,
        semanticKind = column$semantics$kind
      )
    })
    positions <- vapply(targets, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    old_names <- vapply(targets, `[[`, character(1L), "oldName", USE.NAMES = FALSE)
    output_ids <- vapply(targets, `[[`, character(1L), "outputId", USE.NAMES = FALSE)
    first <- targets[[1L]]
    bound <- list(
      id = step$id,
      kind = step$kind,
      targets = targets,
      inPlace = TRUE,
      positions = positions,
      names = old_names,
      outputIds = output_ids,
      position = first$position,
      oldName = first$oldName,
      newName = first$newName,
      outputId = first$outputId,
      dtype = step$params$dtype,
      semanticKind = first$semanticKind
    )
    if ("inputFormat" %in% names(step$params)) bound$inputFormat <- step$params$inputFormat
    bound
  }

  bind_bin_column_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    schema_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    reference <- step$params$column
    matches <- which(schema_ids == reference$id)
    if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
      abort("stale_column", "The bin column reference no longer matches the active R dataframe", TRUE)
    }
    position <- as.integer(matches[[1L]])
    column <- schema[[position]]
    if (!column$semantics$kind %in% c("integer", "double", "integer64")) {
      abort("invalid_request", "Bin values requires a numeric R column", TRUE)
    }
    if (
      step$params$newColumn %in% schema_names ||
        step$outputId %in% schema_ids ||
        startsWith(tolower(step$params$newColumn), "__open_wrangler_internal_row_id_")
    ) {
      abort("invalid_request", "The bin output column already exists", TRUE)
    }
    thresholds <- if (identical(step$params$method, "custom")) {
      as.double(vapply(step$params$thresholds, as.double, double(1L), USE.NAMES = FALSE))
    } else {
      NULL
    }
    list(
      id = step$id,
      kind = step$kind,
      position = position,
      oldName = reference$name,
      newName = step$params$newColumn,
      inPlace = FALSE,
      outputId = step$outputId,
      semanticKind = column$semantics$kind,
      method = step$params$method,
      binCount = step$params$binCount,
      quantile = step$params$quantile,
      thresholds = thresholds
    )
  }

  # Python and R spell only float infinities, booleans and datetimes differently, which these searches never reach.
  replace_matches_is_portable <- function(type, find, match_case, whole_cell) {
    if (type %in% c("string", "integer", "date")) return(TRUE)
    if (identical(type, "float")) return(all(utf8ToInt(find) %in% utf8ToInt("0123456789.+-eE")))
    identical(type, "boolean") && isTRUE(whole_cell) && !isTRUE(match_case)
  }

  bind_append_file_step <- function(capture, step, file_source) {
    schema <- unclass(capture$descriptor$schema)
    attributes(schema) <- NULL
    left_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (anyDuplicated(left_names)) {
      duplicate <- left_names[[which(duplicated(left_names))[[1L]]]]
      abort(
        "invalid_request",
        sprintf("Can't append rows because the current data has more than one column named '%s'.", duplicate),
        TRUE
      )
    }
    if ("file" %in% names(step$params)) {
      return(list(id = step$id, kind = step$kind, params = step$params, file = step$params$file))
    }
    if (!is.null(file_source)) {
      abort(
        "invalid_request",
        "Appending another live dataframe requires a session opened from a notebook dataframe. Append a file instead, or open the live dataframe first.",
        TRUE
      )
    }
    list(id = step$id, kind = step$kind, params = step$params, variable = step$params$variable)
  }

  format_join_preview_warning <- function(join_type, summary) {
    count_text <- function(value) {
      format(as.double(value), big.mark = ",", scientific = FALSE, trim = TRUE)
    }
    left_rows <- as.double(summary$left_rows)
    right_rows <- as.double(summary$right_rows)
    matched_left <- as.double(summary$matched_left)
    unmatched_left <- as.double(summary$unmatched_left)
    unmatched_right <- as.double(summary$unmatched_right)
    matched_pairs <- as.double(summary$matched_pairs)
    duplicate_right_rows <- as.double(summary$duplicate_right_rows)
    output_rows <- if (identical(join_type, "semi")) {
      matched_left
    } else if (identical(join_type, "anti")) {
      left_rows - matched_left
    } else {
      value <- matched_pairs
      if (join_type %in% c("left", "full")) value <- value + unmatched_left
      if (join_type %in% c("right", "full")) value <- value + unmatched_right
      value
    }
    match_rate <- if (left_rows > 0) 100 * matched_left / left_rows else 0
    fanout <- if (matched_left > 0) matched_pairs / matched_left else 0
    duplicate_rate <- if (right_rows > 0) 100 * duplicate_right_rows / right_rows else 0
    sprintf(
      "Join preview: match rate %.1f%% (%s of %s left rows matched), unmatched left %s, unmatched right %s, fan-out %.2fx, duplicate right key rows %.1f%%, output %s rows.",
      match_rate,
      count_text(matched_left),
      count_text(left_rows),
      count_text(unmatched_left),
      count_text(unmatched_right),
      fanout,
      duplicate_rate,
      count_text(output_rows)
    )
  }

  bind_join_tables_step <- function(frame_contract, capture, step, file_source) {
    schema <- unclass(capture$descriptor$schema)
    attributes(schema) <- NULL
    left_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (anyDuplicated(left_names)) {
      duplicate <- left_names[[which(duplicated(left_names))[[1L]]]]
      abort(
        "invalid_request",
        sprintf("Can't join rows because the current data has more than one column named '%s'.", duplicate),
        TRUE
      )
    }
    source <- if ("file" %in% names(step$params)) {
      list(file = step$params$file)
    } else {
      if (!is.null(file_source)) {
        abort(
          "invalid_request",
          "Joining another live dataframe requires a session opened from a notebook dataframe. Join a file instead, or open the live dataframe first.",
          TRUE
        )
      }
      list(variable = step$params$variable)
    }
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    quote <- frame_contract$replace_matches_helpers$replace_matches_quote
    keys <- lapply(step$params$keys, function(key) {
      matches <- which(schema_ids == key$column$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, key$column$name)) {
        abort("stale_column", "A join key column reference no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      type <- schema[[position]]$type
      if (!type %in% c("string", "integer", "boolean", "date")) {
        abort("invalid_request", sprintf(
          "Join tables can match text, integer, Boolean or date keys, not %s column %s.",
          type, quote(key$column$name)
        ), TRUE)
      }
      list(position = position, name = key$column$name, rightColumn = key$rightColumn)
    })
    existing <- list()
    for (name in left_names) existing[[portable_pivot_longer_name_key(name)]] <- name
    outputs <- lapply(seq_along(step$params$columns), function(index) {
      column <- step$params$columns[[index]]
      label <- sprintf("joinTables.columns[%d].newColumn", index - 1L)
      name_key <- portable_pivot_longer_name_key(column$newColumn)
      if (startsWith(name_key, "__open_wrangler_internal_row_id_")) {
        abort("invalid_request", sprintf("%s uses Open Wrangler's reserved private row-identity prefix.", label), TRUE)
      }
      if (!is.null(existing[[name_key]])) {
        abort(
          "invalid_request",
          sprintf("%s collides with an existing column: %s", label, existing[[name_key]]),
          TRUE
        )
      }
      existing[[name_key]] <<- column$newColumn
      list(rightColumn = column$rightColumn, newName = column$newColumn)
    })
    if (any(step$outputIds %in% schema_ids)) abort("invalid_request", "A joined column identity already exists", TRUE)
    c(list(
      id = step$id,
      kind = step$kind,
      joinType = step$params$joinType,
      keys = keys,
      outputs = outputs,
      newNames = vapply(outputs, `[[`, character(1L), "newName", USE.NAMES = FALSE),
      outputIds = step$outputIds
    ), source)
  }

  bind_lookup_columns_step <- function(frame_contract, capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    schema_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    quote <- frame_contract$replace_matches_helpers$replace_matches_quote
    keys <- lapply(step$params$keys, function(key) {
      matches <- which(schema_ids == key$column$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, key$column$name)) {
        abort("stale_column", "A lookup key column reference no longer matches the active R dataframe", TRUE)
      }
      type <- schema[[matches[[1L]]]]$type
      if (!type %in% c("string", "integer", "boolean", "date")) {
        abort("invalid_request", sprintf(
          "Look up columns can match text, integer, Boolean or date keys, not %s column %s.", type, quote(key$column$name)
        ), TRUE)
      }
      list(position = as.integer(matches[[1L]]), name = key$column$name, lookupColumn = key$lookupColumn)
    })
    new_names <- vapply(step$params$columns, `[[`, character(1L), "newColumn", USE.NAMES = FALSE)
    for (index in seq_along(new_names)) {
      label <- sprintf("lookupColumns.columns[%d].newColumn", index - 1L)
      if (startsWith(tolower(new_names[[index]]), "__open_wrangler_internal_row_id_")) {
        abort("invalid_request", sprintf("%s uses Open Wrangler's reserved private row-identity prefix.", label), TRUE)
      }
      if (new_names[[index]] %in% schema_names) {
        abort("invalid_request", sprintf("%s collides with an existing column: %s", label, new_names[[index]]), TRUE)
      }
    }
    if (any(step$outputIds %in% schema_ids)) abort("invalid_request", "A looked-up column identity already exists", TRUE)
    list(
      id = step$id,
      kind = step$kind,
      file = step$params$file,
      keys = keys,
      keyKinds = vapply(keys, function(key) schema[[key$position]]$semantics$kind, character(1L), USE.NAMES = FALSE),
      lookupOutputs = vapply(step$params$columns, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE),
      newNames = new_names,
      outputIds = step$outputIds
    )
  }

  bind_replace_matches_step <- function(frame_contract, capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    params <- step$params
    positions <- vapply(params$columns, function(reference) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A Replace column reference no longer matches the active R dataframe", TRUE)
      }
      type <- schema[[matches[[1L]]]]$type
      name <- frame_contract$replace_matches_helpers$replace_matches_quote(reference$name)
      if (!type %in% c("string", "integer", "float", "boolean", "date", "datetime")) {
        abort("invalid_request", sprintf("Replace can't write text back into %s column %s.", type, name), TRUE)
      }
      if (identical(params$spelling, "portable") &&
          !replace_matches_is_portable(type, params$find, params$matchCase, params$wholeCell)) {
        abort("invalid_request", sprintf("Python and R show %s differently where this Replace matches, so it can't be portable.", name), TRUE)
      }
      as.integer(matches[[1L]])
    }, integer(1L), USE.NAMES = FALSE)
    list(
      id = step$id,
      kind = step$kind,
      positions = positions,
      semanticKinds = vapply(positions, function(p) schema[[p]]$semantics$kind, character(1L), USE.NAMES = FALSE),
      names = vapply(params$columns, `[[`, character(1L), "name", USE.NAMES = FALSE),
      outputIds = vapply(params$columns, `[[`, character(1L), "id", USE.NAMES = FALSE),
      find = params$find,
      replacement = params$replacement,
      matchCase = params$matchCase,
      wholeCell = params$wholeCell,
      row = params$row,
      inPlace = TRUE
    )
  }

  bind_drop_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    columns <- lapply(step$params$columns, function(reference) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A drop column reference no longer matches the active R dataframe", TRUE)
      }
      list(
        id = reference$id,
        position = as.integer(matches[[1L]]),
        name = reference$name
      )
    })
    if (length(columns) >= length(schema)) {
      abort("invalid_request", "dropColumns must leave at least one visible column", TRUE)
    }
    positions <- vapply(columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    columns <- columns[order(positions)]
    list(id = step$id, kind = step$kind, columns = columns)
  }

  bind_select_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    columns <- lapply(step$params$columns, function(reference) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A selected column reference no longer matches the active R dataframe", TRUE)
      }
      list(
        id = reference$id,
        position = as.integer(matches[[1L]]),
        name = reference$name
      )
    })
    selected_positions <- vapply(columns, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    removed_names <- vapply(
      schema[setdiff(seq_along(schema), selected_positions)],
      `[[`,
      character(1L),
      "name",
      USE.NAMES = FALSE
    )
    list(id = step$id, kind = step$kind, columns = columns, removedNames = removed_names)
  }

  bind_group_by_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    supported_scalar_kinds <- c(
      "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
    )
    bind_reference <- function(reference, label) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", sprintf("The %s reference no longer matches the active R dataframe", label), TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (!column$semantics$kind %in% supported_scalar_kinds) {
        abort(
          "invalid_request",
          sprintf("R %s columns cannot be used by Group By", column$semantics$kind),
          TRUE
        )
      }
      list(
        id = column$id,
        position = position,
        name = column$name,
        semanticsKind = column$semantics$kind,
        ordered = isTRUE(column$semantics$ordered),
        units = column$semantics$units
      )
    }
    keys <- lapply(step$params$keys, bind_reference, label = "group key")
    key_ids <- vapply(keys, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (length(keys) == 0L || anyDuplicated(key_ids)) {
      abort("invalid_request", "Group By requires unique key columns", TRUE)
    }
    aggregations <- lapply(seq_along(step$params$aggregations), function(index) {
      aggregation <- step$params$aggregations[[index]]
      column <- bind_reference(aggregation$column, "group aggregation")
      if (
        aggregation$operation %in% c("sum", "mean", "median") &&
          !column$semanticsKind %in% c("integer", "integer64", "double")
      ) {
        abort(
          "invalid_request",
          sprintf("R %s columns do not support the %s aggregation", if (identical(column$semanticsKind, "clock_datetime")) "datetime" else column$semanticsKind, aggregation$operation),
          TRUE
        )
      }
      c(
        column,
        list(
          operation = aggregation$operation,
          alias = aggregation$alias,
          outputId = aggregation$outputId
        )
      )
    })
    aliases <- vapply(aggregations, `[[`, character(1L), "alias", USE.NAMES = FALSE)
    key_names <- vapply(keys, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (
      length(aggregations) == 0L ||
        anyDuplicated(aliases) ||
        any(aliases %in% key_names)
    ) {
      abort("invalid_request", "Group By output columns must be bounded and uniquely named", TRUE)
    }
    key_positions <- vapply(keys, `[[`, integer(1L), "position", USE.NAMES = FALSE)
    removed_names <- vapply(
      schema[setdiff(seq_along(schema), key_positions)],
      `[[`,
      character(1L),
      "name",
      USE.NAMES = FALSE
    )
    list(
      id = step$id,
      kind = step$kind,
      keys = keys,
      aggregations = aggregations,
      removedNames = removed_names
    )
  }

  bind_window_function_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    supported_kinds <- c(
      "character", "factor", "integer", "integer64", "double", "logical",
      "date", "datetime", "clock_datetime", "difftime"
    )
    resolve_reference <- function(reference, label) {
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", sprintf("The window function %s reference no longer matches the active R dataframe", label), TRUE)
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (!column$semantics$kind %in% supported_kinds) {
        abort("invalid_request", sprintf("The window function %s requires an orderable scalar R column", label), TRUE)
      }
      list(
        id = column$id,
        position = position,
        name = column$name,
        semanticsKind = column$semantics$kind
      )
    }
    partition_by <- lapply(step$params$partitionBy, resolve_reference, label = "partition")
    order_by <- lapply(step$params$orderBy, function(rule) {
      c(resolve_reference(rule$column, "order"), list(direction = rule$direction, nulls = rule$nulls))
    })
    function_name <- step$params$functionName
    ranking <- function_name %in% c("row_number", "rank", "dense_rank")
    numeric_function <- function_name %in% c(
      "cumsum", "cummean", "cummin", "cummax", "rolling_mean", "rolling_sum",
      "pct_change", "percent_of_group"
    )
    column <- NULL
    if (ranking) {
      if (!is.null(step$params$column)) {
        abort("invalid_request", sprintf("The %s window function does not accept a value column.", function_name), TRUE)
      }
    } else {
      if (is.null(step$params$column)) {
        abort("invalid_request", sprintf("The %s window function requires a value column.", function_name), TRUE)
      }
      column <- resolve_reference(step$params$column, "value")
      if (numeric_function && !column$semanticsKind %in% c("integer", "integer64", "double")) {
        abort("invalid_request", sprintf("The %s window function requires a numeric R column.", function_name), TRUE)
      }
    }
    names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (step$params$newColumn %in% names || step$outputId %in% schema_ids) {
      abort("invalid_request", "The window function output column already exists", TRUE)
    }
    if (length(schema) == 0L) {
      abort("invalid_request", "Window function requires at least one source column", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      functionName = function_name,
      partitionBy = partition_by,
      orderBy = order_by,
      column = column,
      offset = step$params$offset,
      window = step$params$window,
      newName = step$params$newColumn,
      outputId = step$outputId
    )
  }

  bind_by_example_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    source_columns <- lapply(seq_along(step$params$sourceColumns), function(index) {
      reference <- step$params$sourceColumns[[index]]
      matches <- which(schema_ids == reference$id)
      if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
        abort("stale_column", "A by-example source column no longer matches the active R dataframe", TRUE)
      }
      position <- as.integer(matches[[1L]])
      semantic_kind <- schema[[position]]$semantics$kind
      if (!semantic_kind %in% c(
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
      )) {
        abort(
          "invalid_request",
          sprintf("By-example source column %s is not a portable scalar R column", reference$name),
          TRUE
        )
      }
      list(
        id = reference$id,
        name = reference$name,
        position = position,
        semanticKind = semantic_kind,
        resultKind = semantic_kind,
        clock = schema[[position]]$semantics$clock,
        precision = schema[[position]]$semantics$precision
      )
    })
    selected_ids <- vapply(source_columns, `[[`, character(1L), "id", USE.NAMES = FALSE)

    bind_expression <- function(program, label) {
      kind <- program$kind
      if (identical(kind, "column")) {
        selected_index <- match(program$column$id, selected_ids)
        if (
          is.na(selected_index) ||
            !identical(source_columns[[selected_index]]$name, program$column$name)
        ) {
          abort("stale_column", "By-example program references a stale or unselected R column", TRUE)
        }
        source <- source_columns[[selected_index]]
        return(list(
          program = list(
            kind = kind,
            column = program$column,
            `_owSourceIndex` = as.integer(selected_index),
            `_owSourceKind` = source$semanticKind,
            `_owResultType` = source$resultKind
          ),
          type = source$resultKind
        ))
      }
      if (identical(kind, "literal")) {
        type <- if (is.null(program$value)) {
          "null"
        } else if (is.character(program$value)) {
          "character"
        } else if (is.logical(program$value)) {
          "logical"
        } else {
          integer_text <- by_example_json_integer_text(program$value)
          if (is.null(integer_text)) {
            "double"
          } else if (
            program$value >= -.Machine$integer.max && program$value <= .Machine$integer.max
          ) {
            "integer"
          } else {
            "integer64"
          }
        }
        return(list(
          program = list(kind = kind, value = program$value, `_owResultType` = type),
          type = type
        ))
      }
      if (kind %in% c("slice", "split", "regexExtract", "regexReplace", "case", "datetimeFormat")) {
        child <- bind_expression(program$input, paste0(label, ".input"))
        if (!child$type %in% c("character", "factor", "integer", "integer64", "date", "null")) {
          abort(
            "invalid_request",
            sprintf("%s cannot apply %s to a non-portable text input", label, kind),
            TRUE
          )
        }
        result <- program
        result$input <- child$program
        result$`_owResultType` <- "character"
        return(list(program = result, type = "character"))
      }
      if (identical(kind, "concat")) {
        parts <- lapply(seq_along(program$parts), function(index) {
          bind_expression(program$parts[[index]], sprintf("%s.parts[%d]", label, index))
        })
        if (any(!vapply(parts, `[[`, character(1L), "type") %in% c("character", "factor", "integer", "integer64", "date"))) {
          abort("invalid_request", "By-example concat accepts only portable non-null text inputs", TRUE)
        }
        result <- program
        result$parts <- lapply(parts, `[[`, "program")
        result$`_owResultType` <- "character"
        return(list(program = result, type = "character"))
      }
      if (identical(kind, "arithmetic")) {
        left <- bind_expression(program$left, paste0(label, ".left"))
        right <- bind_expression(program$right, paste0(label, ".right"))
        if (
          !left$type %in% c("integer", "integer64", "double") ||
            !right$type %in% c("integer", "integer64", "double")
        ) {
          abort("invalid_request", "By-example arithmetic accepts only integer or floating-point inputs", TRUE)
        }
        result_type <- if (
          identical(program$operator, "divide") || "double" %in% c(left$type, right$type)
        ) "double" else "integer64"
        result <- program
        result$left <- left$program
        result$right <- right$program
        result$`_owLeftType` <- left$type
        result$`_owRightType` <- right$type
        result$`_owResultType` <- result_type
        return(list(program = result, type = result_type))
      }
      abort("runtime_error", sprintf("Unsupported bound by-example node at %s", label))
    }

    bound_program <- bind_expression(step$params$program, "byExample.program")
    result_kind <- if (identical(bound_program$type, "null")) "logical" else bound_program$type
    result_source <- if (identical(result_kind, "clock_datetime")) source_columns[[bound_program$program$`_owSourceIndex`]] else list()
    existing_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    if (step$params$newColumn %in% existing_names || step$outputId %in% schema_ids) {
      abort("invalid_request", "The by-example output column already exists", TRUE)
    }
    list(
      id = step$id,
      kind = step$kind,
      sourceColumns = source_columns,
      newName = step$params$newColumn,
      outputId = step$outputId,
      program = bound_program$program,
      resultKind = result_kind,
      clock = result_source$clock,
      precision = result_source$precision
    )
  }

  bind_row_reduction_step <- function(capture, step) {
    schema <- capture$descriptor$schema
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    references <- step$params$columns
    columns <- if (
      is.null(references) ||
        (identical(step$kind, "dropMissingRows") && length(references) == 0L)
    ) {
      lapply(seq_along(schema), function(position) {
        list(
          id = schema[[position]]$id,
          position = as.integer(position),
          name = schema[[position]]$name,
          semanticsKind = schema[[position]]$semantics$kind
        )
      })
    } else {
      lapply(references, function(reference) {
        matches <- which(schema_ids == reference$id)
        if (length(matches) != 1L || !identical(schema[[matches[[1L]]]]$name, reference$name)) {
          abort("stale_column", "A row-reduction column reference no longer matches the active R dataframe", TRUE)
        }
        list(
          id = reference$id,
          position = as.integer(matches[[1L]]),
          name = reference$name,
          semanticsKind = schema[[matches[[1L]]]]$semantics$kind
        )
      })
    }
    if (identical(step$kind, "markDuplicates")) {
      if (step$params$newColumn %in% vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE) ||
          step$outputId %in% schema_ids) {
        abort("invalid_request", "The duplicate-flag output column already exists", TRUE)
      }
      return(list(id = step$id, kind = step$kind, columns = columns,
        position = columns[[1L]]$position, oldName = columns[[1L]]$name,
        newName = step$params$newColumn, outputId = step$outputId))
    }
    list(
      id = step$id,
      kind = step$kind,
      columns = columns,
      mode = if (identical(step$kind, "dropMissingRows")) step$params$how else step$params$keep
    )
  }

  bind_expression_step <- function(frame_contract, capture, step) {
    schema <- unclass(capture$descriptor$schema)
    attributes(schema) <- NULL
    column_names <- vapply(schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    new_name <- step$params$newColumn
    if (new_name %in% column_names) {
      abort("invalid_request", "The Expression output column already exists", TRUE)
    }
    if (startsWith(tolower(new_name), "__open_wrangler_internal_row_id_")) {
      abort("invalid_request", "Open Wrangler's reserved private row-identity prefix may not be used as an output name", TRUE)
    }
    if (length(schema) == 0L) {
      abort("invalid_request", "Expression requires at least one source column", TRUE)
    }
    resolve_expression_column <- function(reference, column_type, label) {
      matches <- which(vapply(schema, function(column) identical(column$id, reference$id), logical(1L)))
      if (
        length(matches) != 1L ||
          !identical(schema[[matches[[1L]]]]$name, reference$name)
      ) {
        abort(
          "stale_column",
          sprintf("The %s expression column no longer matches the active R dataframe", label),
          TRUE
        )
      }
      position <- as.integer(matches[[1L]])
      column <- schema[[position]]
      if (startsWith(tolower(column$name), "__open_wrangler_internal_row_id_")) {
        abort("invalid_request", "Open Wrangler's private row-identity column may not be referenced", TRUE)
      }
      if (!identical(column$type, column_type)) {
        abort(
          "invalid_request",
          sprintf("Expression declares type %s for column '%s', but the R column is %s", column_type, column$name, column$type),
          TRUE
        )
      }
      list(
        position = position,
        name = column$name,
        type = column$type,
        semanticsKind = column$semantics$kind
      )
    }
    bind_node <- function(node, label) {
      kind <- node$kind
      if (identical(kind, "literal")) return(node)
      if (identical(kind, "column")) {
        resolved <- resolve_expression_column(node$column, node$columnType, label)
        node$position <- resolved$position
        node$name <- resolved$name
        node$semanticsKind <- resolved$semanticsKind
        return(node)
      }
      if (identical(kind, "condition")) {
        resolved <- resolve_expression_column(node$column, node$columnType, label)
        condition <- frame_contract$resolve_expression_condition(node, capture$descriptor)
        if (!identical(condition$position, resolved$position)) {
          abort("stale_column", sprintf("The %s expression condition column changed", label), TRUE)
        }
        node$position <- condition$position
        node$name <- condition$name
        node$semanticsKind <- condition$semanticsKind
        node$units <- condition$units
        node$clock <- condition$clock
        node$precision <- condition$precision
        node$resolvedPredicate <- condition$predicate
        return(node)
      }
      if (identical(kind, "binary")) {
        node$left <- bind_node(node$left, paste0(label, ".left"))
        node$right <- bind_node(node$right, paste0(label, ".right"))
        return(node)
      }
      if (identical(kind, "call")) {
        node$arguments <- lapply(seq_along(node$arguments), function(index) {
          bind_node(node$arguments[[index]], sprintf("%s.arguments[%d]", label, index))
        })
        return(node)
      }
      if (identical(kind, "logic")) {
        node$operands <- lapply(seq_along(node$operands), function(index) {
          bind_node(node$operands[[index]], sprintf("%s.operands[%d]", label, index))
        })
        return(node)
      }
      if (identical(kind, "case")) {
        node$branches <- lapply(seq_along(node$branches), function(index) {
          branch_label <- sprintf("%s.branches[%d]", label, index)
          branch <- node$branches[[index]]
          list(
            when = bind_node(branch$when, paste0(branch_label, ".when")),
            then = bind_node(branch$then, paste0(branch_label, ".then"))
          )
        })
        node$otherwise <- bind_node(node$otherwise, paste0(label, ".otherwise"))
        return(node)
      }
      abort("invalid_request", sprintf("%s uses an unsupported expression node", label), TRUE)
    }
    bound_expression <- bind_node(step$params$expression, "request.payload.step.params.expression")
    first_position <- local({
      found <- NULL
      scan <- function(node) {
        if (!is.null(found)) return(NULL)
        kind <- node$kind
        if (kind %in% c("column", "condition")) {
          found <<- node$position
          return(NULL)
        }
        if (identical(kind, "binary")) {
          scan(node$left)
          scan(node$right)
          return(NULL)
        }
        if (identical(kind, "call")) {
          for (argument in node$arguments) scan(argument)
          return(NULL)
        }
        if (identical(kind, "logic")) {
          for (operand in node$operands) scan(operand)
          return(NULL)
        }
        if (identical(kind, "case")) {
          for (branch in node$branches) {
            scan(branch$when)
            scan(branch$then)
          }
          scan(node$otherwise)
        }
        NULL
      }
      scan(bound_expression)
      if (is.null(found)) 1L else as.integer(found)
    })
    first_column <- schema[[first_position]]
    list(
      id = step$id,
      kind = step$kind,
      newName = new_name,
      resultType = step$params$resultType,
      resultKind = switch(step$params$resultType, float = "double", string = "character", boolean = "logical"),
      expression = bound_expression,
      firstPosition = first_position,
      firstColumnName = first_column$name,
      outputId = step$outputId
    )
  }

  bind_row_sort_rule <- function(capture, rule) {
    column <- capture$descriptor$schema[[rule$position]]
    list(
      position = as.integer(rule$position),
      name = column$name,
      semanticsKind = column$semantics$kind,
      clock = column$semantics$clock,
      precision = column$semantics$precision,
      direction = rule$direction,
      nulls = rule$nulls
    )
  }

  bind_row_filter <- function(capture, filter) {
    column <- capture$descriptor$schema[[filter$position]]
    predicates <- lapply(filter$predicates, function(predicate) {
      bound <- list(operator = predicate$operator)
      if ("valueKey" %in% names(predicate)) bound$valueKey <- predicate$valueKey
      if ("secondValueKey" %in% names(predicate)) bound$secondValueKey <- predicate$secondValueKey
      bound
    })
    value_filter <- if (is.null(filter$valueFilter)) {
      NULL
    } else {
      list(
        selectedKeys = unname(filter$valueFilter$selectedKeys),
        includeNulls = isTRUE(filter$valueFilter$includeNulls),
        includeNaN = isTRUE(filter$valueFilter$includeNaN)
      )
    }
    list(
      position = as.integer(filter$position),
      name = column$name,
      type = column$type,
      semanticsKind = column$semantics$kind,
      units = column$semantics$units,
      clock = column$semantics$clock,
      precision = column$semantics$precision,
      logic = filter$logic,
      predicates = predicates,
      valueFilter = value_filter
    )
  }

  bind_row_step <- function(capture, step, resolved) {
    rules <- lapply(resolved$sorts, function(rule) bind_row_sort_rule(capture, rule))
    if (identical(step$kind, "sortRows")) {
      return(list(id = step$id, kind = step$kind, rules = rules))
    }
    list(
      id = step$id,
      kind = step$kind,
      filterModel = list(
        logic = resolved$logic,
        filters = lapply(resolved$filters, function(filter) bind_row_filter(capture, filter)),
        sort = rules
      )
    )
  }

  generated_by_example_evaluate <- function(program, columns, deduplicated = FALSE) {
    storage_length <- function(value) if (base::inherits(value, "clock_time_point")) vctrs::vec_size(value) else base::length(base::unclass(value))
    if (!base::is.list(columns) || base::length(columns) < 1L || base::length(columns) > 16L) {
      base::stop("Open Wrangler by-example received invalid source columns", call. = FALSE)
    }
    row_count <- storage_length(columns[[1L]])
    if (base::any(base::vapply(columns, storage_length, integer(1L), USE.NAMES = FALSE) != row_count)) {
      base::stop("Open Wrangler by-example source columns have different lengths", call. = FALSE)
    }
    bound_result_kind <- program$`_owResultType`
    result_kind <- if (base::identical(bound_result_kind, "null")) "logical" else bound_result_kind
    if (!base::is.character(result_kind) || base::length(result_kind) != 1L || !result_kind %in% c(
      "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
    )) {
      base::stop(base::sprintf(
        "Open Wrangler by-example has an invalid bound result kind (%s; value %s; length %d; class %s)",
        base::typeof(result_kind),
        base::paste(base::encodeString(result_kind, quote = "\""), collapse = ","),
        base::length(result_kind),
        base::paste(base::class(result_kind), collapse = ",")
      ), call. = FALSE)
    }
    validate_source <- function(value, kind) {
      valid <- switch(
        kind,
        character = base::is.character(value) && !base::is.object(value),
        factor = base::is.factor(value),
        integer = base::is.integer(value) && !base::is.object(value),
        integer64 = base::identical(base::class(value), "integer64"),
        double = base::is.double(value) && !base::is.object(value),
        logical = base::is.logical(value) && !base::is.object(value),
        date = base::identical(base::class(value), "Date"),
        datetime = base::identical(base::class(value), c("POSIXct", "POSIXt")),
        clock_datetime = base::inherits(value, "clock_time_point"),
        difftime = base::identical(base::class(value), "difftime"),
        FALSE
      )
      if (!base::isTRUE(valid)) {
        base::stop("Open Wrangler by-example source type changed after binding", call. = FALSE)
      }
      value
    }

    integer64_tools <- base::local({
      cached <- NULL
      function() {
        if (!base::is.null(cached)) return(cached)
        if (!base::requireNamespace("bit64", quietly = TRUE)) {
          base::stop("bit64 is required for integer64 by-example evaluation", call. = FALSE)
        }
        namespace <- base::asNamespace("bit64")
        dlls <- base::getNamespaceInfo(namespace, "DLLs")
        routines <- base::getNamespaceInfo(namespace, "nativeRoutines")
        if (!base::is.list(dlls) || base::length(dlls) != 1L || !base::is.list(routines) || base::length(routines) != 1L) {
          base::stop("bit64 has invalid by-example native registration metadata", call. = FALSE)
        }
        dll <- dlls[[1L]]
        routine_map <- routines[[1L]]
        dll_fields <- base::unclass(dll)
        if (
          !base::inherits(dll, "DLLInfo") ||
            !base::identical(base::.subset2(dll_fields, "name"), "bit64") ||
            !base::identical(base::.subset2(dll_fields, "dynamicLookup"), FALSE) ||
            !base::identical(base::.subset2(dll_fields, "forceSymbols"), TRUE) ||
            !base::is.character(routine_map) || base::is.null(base::names(routine_map))
        ) {
          base::stop("bit64 has invalid by-example native registration metadata", call. = FALSE)
        }
        native <- function(binding_name, native_name) {
          if (
            !base::exists(binding_name, envir = namespace, inherits = FALSE) ||
              base::bindingIsActive(binding_name, namespace) ||
              !base::bindingIsLocked(binding_name, namespace)
          ) {
            base::stop("bit64 has unavailable or mutable by-example primitives", call. = FALSE)
          }
          registered <- base::get(binding_name, envir = namespace, inherits = FALSE)
          canonical <- base::tryCatch(
            base::getNativeSymbolInfo(
              native_name,
              PACKAGE = base::.subset2(dll_fields, "info"),
              withRegistrationInfo = FALSE
            ),
            error = function(error) NULL
          )
          registered_fields <- base::unclass(registered)
          canonical_fields <- if (base::is.null(canonical)) NULL else base::unclass(canonical)
          if (
            !base::identical(base::.subset2(routine_map, binding_name), native_name) ||
              !base::identical(base::class(registered), c("CallRoutine", "NativeSymbolInfo")) ||
              !base::identical(base::.subset2(registered_fields, "name"), native_name) ||
              !base::identical(base::.subset2(registered_fields, "numParameters"), 2L) ||
              !base::identical(base::.subset2(registered_fields, "dll"), dll) ||
              !base::inherits(base::.subset2(registered_fields, "address"), "RegisteredNativeSymbol") ||
              base::is.null(canonical) ||
              !base::identical(base::class(canonical), c("CallRoutine", "NativeSymbolInfo")) ||
              !base::identical(base::.subset2(canonical_fields, "name"), native_name) ||
              !base::identical(base::.subset2(canonical_fields, "numParameters"), 2L) ||
              !base::identical(base::.subset2(canonical_fields, "dll"), dll) ||
              !base::inherits(base::.subset2(canonical_fields, "address"), "NativeSymbol")
          ) {
            base::stop("bit64 has invalid by-example primitives", call. = FALSE)
          }
          canonical
        }
        cached <<- base::list(
          toCharacter = native("C_as_character_integer64", "as_character_integer64"),
          toDouble = native("C_as_double_integer64", "as_double_integer64"),
          fromCharacter = native("C_as_integer64_character", "as_integer64_character"),
          isMissing = native("C_isna_integer64", "isna_integer64")
        )
        cached
      }
    })
    integer64_missing <- function(value) {
      tools <- integer64_tools()
      result <- base::.Call(tools$isMissing, value, base::logical(storage_length(value)))
      if (!base::is.logical(result) || base::length(result) != storage_length(value) || base::anyNA(result)) {
        base::stop("bit64 returned an invalid by-example missing-value mask", call. = FALSE)
      }
      result
    }
    integer64_character <- function(value) {
      tools <- integer64_tools()
      result <- base::.Call(tools$toCharacter, value, base::character(storage_length(value)))
      if (!base::is.character(result) || base::length(result) != storage_length(value)) {
        base::stop("bit64 returned invalid by-example integer text", call. = FALSE)
      }
      result
    }
    integer64_from_character <- function(value) {
      tools <- integer64_tools()
      result <- base::.Call(tools$fromCharacter, value, base::double(base::length(value)))
      base::attributes(result) <- list(class = "integer64")
      if (
        !base::identical(base::class(result), "integer64") ||
          base::length(result) != base::length(value) ||
          !base::identical(integer64_missing(result), base::is.na(value))
      ) {
        base::stop("bit64 could not represent an exact by-example integer", call. = FALSE)
      }
      result
    }
    factor_character <- function(value) {
      levels <- base::unclass(base::attr(value, "levels", exact = TRUE))
      codes <- base::unclass(value)
      result <- base::rep.int(NA_character_, storage_length(value))
      present <- !base::is.na(codes)
      if (base::any(present)) {
        result[present] <- base::.subset(levels, base::.subset(codes, present))
      }
      result
    }
    normalize_text <- function(value) {
      text <- value
      base::attributes(text) <- NULL
      if (!base::is.character(text)) base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
      present <- !base::is.na(text)
      encodings <- base::Encoding(text)
      if (base::any(present & encodings == "bytes")) {
        base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
      }
      latin1 <- present & encodings == "latin1"
      other <- present & !latin1
      normalized <- base::rep.int(NA_character_, base::length(text))
      normalized[latin1] <- base::iconv(text[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
      normalized[other] <- base::iconv(text[other], from = "UTF-8", to = "UTF-8", sub = NA_character_)
      if (base::anyNA(normalized[present])) base::stop("Open Wrangler by-example received invalid text", call. = FALSE)
      normalized
    }
    as_text <- function(value, kind) {
      if (base::identical(kind, "null")) return(base::rep.int(NA_character_, row_count))
      if (base::identical(kind, "factor")) return(normalize_text(factor_character(value)))
      if (base::identical(kind, "character")) return(normalize_text(value))
      if (base::identical(kind, "integer")) return(base::as.character(value))
      if (base::identical(kind, "integer64")) return(integer64_character(value))
      if (base::identical(kind, "date")) {
        text <- base::format.Date(value, format = "%Y-%m-%d")
        short <- base::which(base::grepl("^[0-9]{1,3}-", text))
        text[short] <- base::paste0(base::strrep("0", 5L - base::regexpr("-", text[short], fixed = TRUE)), text[short])
        return(text)
      }
      base::stop("Open Wrangler by-example received a non-portable text input", call. = FALSE)
    }
    expand_literal <- function(value, kind) {
      if (base::identical(kind, "null")) return(base::rep.int(NA, row_count))
      if (base::identical(kind, "character")) return(base::rep.int(value, row_count))
      if (base::identical(kind, "logical")) return(base::rep.int(value, row_count))
      if (base::identical(kind, "integer")) return(base::rep.int(base::as.integer(value), row_count))
      if (base::identical(kind, "integer64")) {
        integer_text <- by_example_json_integer_text(value)
        if (base::is.null(integer_text)) {
          base::stop("Open Wrangler by-example integer64 literal is not an exact safe integer", call. = FALSE)
        }
        return(integer64_from_character(base::rep.int(integer_text, row_count)))
      }
      if (base::identical(kind, "double")) return(base::rep.int(base::as.double(value), row_count))
      base::stop("Open Wrangler by-example literal has an invalid type", call. = FALSE)
    }
    map_text <- function(value, transform) {
      present <- base::which(!base::is.na(value))
      distinct <- base::unique.default(value[present])
      transformed <- base::vapply(distinct, function(item) {
        result <- transform(item)
        if (base::is.null(result)) NA_character_ else result
      }, character(1L), USE.NAMES = FALSE)
      result <- base::rep.int(NA_character_, row_count)
      result[present] <- transformed[base::match(value[present], distinct)]
      result
    }
    integer64_to_double <- function(value) {
      tools <- integer64_tools()
      missing <- integer64_missing(value)
      result <- base::suppressWarnings(base::.Call(
        tools$toDouble,
        value,
        base::double(storage_length(value))
      ))
      if (base::any(!missing & !base::is.finite(result))) {
        base::stop("Open Wrangler by-example cannot convert integer64 to finite double", call. = FALSE)
      }
      result
    }
    integer_text_operand <- function(value, kind) {
      if (base::identical(kind, "integer")) return(base::as.character(value))
      if (base::identical(kind, "integer64")) return(integer64_character(value))
      base::stop("Open Wrangler exact by-example arithmetic received a non-integer operand", call. = FALSE)
    }
    double_operand <- function(value, kind) {
      if (base::identical(kind, "integer64")) return(integer64_to_double(value))
      if (!kind %in% c("integer", "double")) {
        base::stop("Open Wrangler by-example arithmetic received a non-numeric operand", call. = FALSE)
      }
      base::as.double(value)
    }

    validate_text_result <- function(value) {
      present <- !base::is.na(value)
      if (base::any(present)) {
        distinct <- base::unique.default(value[present])
        converted <- base::vapply(distinct, by_example_utf8_scalar, base::character(1L), USE.NAMES = FALSE)
        bytes <- base::nchar(converted, type = "bytes")
        if (base::anyNA(bytes) || base::any(bytes > 8192L)) {
          base::stop("Open Wrangler by-example produced oversized or invalid text", call. = FALSE)
        }
        value[present] <- converted[base::match(value[present], distinct)]
      }
      value
    }

    source_chunk <- function(source, indexes) {
      if (base::inherits(source, "clock_time_point")) return(vctrs::vec_slice(source, indexes))
      source_attributes <- base::attributes(source)
      source_names <- if (base::is.null(source_attributes)) {
        NULL
      } else {
        base::.subset2(source_attributes, "names")
      }
      chunk <- base::.subset(base::unclass(source), indexes)
      if (!base::is.null(source_attributes)) {
        if (!base::is.null(source_names)) {
          source_attributes$names <- base::.subset(source_names, indexes)
        }
        base::attributes(chunk) <- source_attributes
      }
      chunk
    }

    # Programs are row-wise, so large inputs evaluate each distinct combination of source values once. Only these
    # source kinds have exact keys; doubles would merge 0 with -0 and integer64 bit patterns would merge as NaN.
    distinct_keys <- function() {
      keys <- NULL
      for (column in columns) {
        exact <- (base::is.character(column) && !base::is.object(column)) || base::is.factor(column) ||
          (base::is.integer(column) && !base::is.object(column)) ||
          (base::is.logical(column) && !base::is.object(column)) || base::identical(base::class(column), "Date")
        if (!exact || !base::is.null(base::attr(column, "names", exact = TRUE))) return(NULL)
        storage <- base::unclass(column)
        base::attributes(storage) <- NULL
        column_keys <- base::match(storage, base::unique.default(storage))
        if (!base::is.null(keys)) {
          width <- base::as.double(base::max(column_keys))
          if (base::as.double(base::max(keys)) * width > 2^53) return(NULL)
          combined <- (keys - 1) * width + column_keys
          column_keys <- base::match(combined, base::unique.default(combined))
        }
        keys <- column_keys
      }
      keys
    }
    keys <- if (deduplicated || row_count <= 1024L || base::identical(program$kind, "column")) NULL else distinct_keys()
    if (!base::is.null(keys)) {
      first_rows <- base::which(!base::duplicated.default(keys))
      if (base::length(first_rows) < row_count) {
        distinct_result <- base::Recall(program, base::lapply(columns, source_chunk, indexes = first_rows), TRUE)
        row_keys <- base::match(keys, keys[first_rows])
        result <- base::.subset(base::unclass(distinct_result), row_keys)
        for (name in base::setdiff(base::names(base::attributes(distinct_result)), "names")) {
          base::attr(result, name) <- base::attr(distinct_result, name, exact = TRUE)
        }
        return(result)
      }
    }

    if (row_count > 1024L && !base::identical(program$kind, "column")) {
      starts <- base::seq.int(1L, row_count, by = 1024L)
      chunks <- base::vector("list", base::length(starts))
      for (chunk_index in base::seq_along(starts)) {
        start <- starts[[chunk_index]]
        stop <- base::min(row_count, start + 1023L)
        indexes <- base::seq.int(start, stop)
        chunk_columns <- base::lapply(columns, source_chunk, indexes = indexes)
        chunk <- base::Recall(program, chunk_columns)
        if (base::identical(result_kind, "character")) chunk <- validate_text_result(chunk)
        chunks[[chunk_index]] <- chunk
      }
      chunk_names <- base::lapply(chunks, function(chunk) base::attr(chunk, "names", exact = TRUE))
      retain_names <- base::all(base::vapply(
        base::seq_along(chunks),
        function(index) !base::is.null(chunk_names[[index]]) && base::length(chunk_names[[index]]) == storage_length(chunks[[index]]),
        logical(1L),
        USE.NAMES = FALSE
      ))
      combined_names <- if (retain_names) base::unlist(chunk_names, recursive = FALSE, use.names = FALSE) else NULL
      if (base::identical(result_kind, "integer64")) {
        result <- base::unlist(base::lapply(chunks, base::unclass), recursive = FALSE, use.names = FALSE)
        base::attributes(result) <- if (base::is.null(combined_names)) {
          base::list(class = "integer64")
        } else {
          base::list(class = "integer64", names = combined_names)
        }
      } else {
        result <- base::unlist(chunks, recursive = FALSE, use.names = FALSE)
        if (!base::is.null(combined_names)) base::attr(result, "names") <- combined_names
      }
      if (storage_length(result) != row_count) {
        base::stop("Open Wrangler by-example evaluator returned the wrong row count", call. = FALSE)
      }
      return(result)
    }

    evaluate <- function(node) {
      kind <- node$kind
      if (base::identical(kind, "column")) {
        source_index <- node$`_owSourceIndex`
        if (
          !base::is.integer(source_index) || base::length(source_index) != 1L ||
            base::is.na(source_index) || source_index < 1L || source_index > base::length(columns)
        ) {
          base::stop("Open Wrangler by-example bound column index is invalid", call. = FALSE)
        }
        return(validate_source(columns[[source_index]], node$`_owSourceKind`))
      }
      if (base::identical(kind, "literal")) {
        return(expand_literal(node$value, node$`_owResultType`))
      }
      if (base::identical(kind, "slice")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) by_example_slice_scalar(value, node$start, node$stop)))
      }
      if (base::identical(kind, "split")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) {
          by_example_split_part_scalar(value, node$delimiter, node$index)
        }))
      }
      if (base::identical(kind, "concat")) {
        values <- base::lapply(node$parts, function(part) as_text(evaluate(part), part$`_owResultType`))
        missing <- base::logical(row_count)
        projected <- base::double(row_count)
        for (part in values) {
          missing <- missing | base::is.na(part)
          projected <- projected + base::as.double(base::nchar(part, type = "bytes"))
        }
        if (base::any(!missing & (!base::is.finite(projected) | projected > 8192L))) {
          base::stop("Open Wrangler by-example concat would produce oversized text", call. = FALSE)
        }
        result <- base::do.call(base::paste0, base::unname(values))
        result[missing] <- NA_character_
        return(result)
      }
      if (base::identical(kind, "regexExtract")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) {
          by_example_regex_extract_scalar(value, node$pattern, node$group)
        }))
      }
      if (base::identical(kind, "regexReplace")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) {
          by_example_regex_replace_scalar(value, node$pattern, node$replacement)
        }))
      }
      if (base::identical(kind, "case")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) {
          if (base::nchar(value, type = "bytes") > 8192L) {
            base::stop("Open Wrangler by-example case conversion would produce oversized text", call. = FALSE)
          }
          if (base::identical(node$style, "lower")) {
            return(base::chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", value))
          }
          if (base::identical(node$style, "upper")) {
            return(base::chartr("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", value))
          }
          characters <- base::strsplit(value, "", fixed = TRUE)[[1L]]
          if (base::length(characters) == 0L) return("")
          base::paste0(
            base::chartr("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", characters[[1L]]),
            if (base::length(characters) == 1L) "" else base::chartr(
              "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
              "abcdefghijklmnopqrstuvwxyz",
              base::paste0(characters[-1L], collapse = "")
            )
          )
        }))
      }
      if (base::identical(kind, "datetimeFormat")) {
        child <- evaluate(node$input)
        text <- as_text(child, node$input$`_owResultType`)
        return(map_text(text, function(value) {
          base::tryCatch(
            {
              parts <- by_example_datetime_parts(value, node$inputFormat)
              by_example_format_datetime_parts(parts, node$outputFormat)
            },
            error = function(error) NULL
          )
        }))
      }
      if (base::identical(kind, "arithmetic")) {
        left <- evaluate(node$left)
        right <- evaluate(node$right)
        left_type <- node$`_owLeftType`
        right_type <- node$`_owRightType`
        if (base::identical(node$`_owResultType`, "integer64")) {
          left_text <- integer_text_operand(left, left_type)
          right_text <- integer_text_operand(right, right_type)
          input_missing <- base::is.na(left_text) | base::is.na(right_text)
          result_text <- base::vapply(base::seq_len(row_count), function(index) {
            if (input_missing[[index]]) return(NA_character_)
            by_example_integer64_text(by_example_signed_integer_binary(
              left_text[[index]],
              node$operator,
              right_text[[index]]
            ))
          }, character(1L), USE.NAMES = FALSE)
          result <- integer64_from_character(result_text)
          if (
            !base::identical(base::class(result), "integer64") || storage_length(result) != row_count ||
              base::any(integer64_missing(result) & !input_missing)
          ) {
            base::stop("Open Wrangler exact by-example arithmetic returned an invalid result", call. = FALSE)
          }
          return(result)
        }
        left <- double_operand(left, left_type)
        right <- double_operand(right, right_type)
        left_missing <- base::is.na(left) & !base::is.nan(left)
        right_missing <- base::is.na(right) & !base::is.nan(right)
        result <- base::suppressWarnings(switch(
          node$operator,
          add = left + right,
          subtract = left - right,
          multiply = left * right,
          divide = left / right,
          base::stop("Open Wrangler by-example arithmetic received an invalid operator", call. = FALSE)
        ))
        input_missing <- left_missing | right_missing
        if (!base::is.double(result) || base::length(result) != row_count) {
          base::stop("Open Wrangler by-example arithmetic returned an invalid result", call. = FALSE)
        }
        result[input_missing] <- NA_real_
        return(result)
      }
      base::stop("Open Wrangler generated R received an unsupported by-example program", call. = FALSE)
    }
    result <- evaluate(program)
    if (storage_length(result) != row_count) {
      base::stop("Open Wrangler by-example evaluator returned the wrong row count", call. = FALSE)
    }
    if (base::identical(result_kind, "character")) result <- validate_text_result(result)
    result
  }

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
    bytes <- as.integer(writeBin(value, raw(), size = 8L, endian = "little"))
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
  load_sibling_module("openwrangler_r_kernel_codegen_attach", "kernel_codegen.R")(environment())

  step_diff <- function(
    bound,
    frame_contract = NULL,
    before = NULL,
    after = NULL,
    page = NULL,
    before_page = NULL,
    after_page = NULL
  ) {
    custom_schema <- function(value) {
      schema <- unclass(value$descriptor$schema)
      attributes(schema) <- NULL
      lapply(seq_along(schema), function(index) {
        column <- unclass(.subset2(schema, index))
        column
      })
    }
    custom_ids <- function(schema) vapply(
      schema,
      function(column) .subset2(column, "id"),
      character(1L),
      USE.NAMES = FALSE
    )
    custom_difference_names <- function(schema, retained_ids) {
      retained <- vapply(
        schema,
        function(column) !.subset2(column, "id") %in% retained_ids,
        logical(1L),
        USE.NAMES = FALSE
      )
      selected <- schema[retained]
      vapply(
        selected,
        function(column) .subset2(column, "name"),
        character(1L),
        USE.NAMES = FALSE
      )
    }
    added_columns <- if (identical(bound$kind, "customCode")) {
      if (is.null(before) || is.null(after)) {
        abort("runtime_error", "The R Custom Code diff is missing its schema context")
      }
      before_schema <- custom_schema(before)
      after_schema <- custom_schema(after)
      custom_difference_names(after_schema, custom_ids(before_schema))
    } else if (identical(bound$kind, "groupBy")) {
      vapply(bound$aggregations, `[[`, character(1L), "alias", USE.NAMES = FALSE)
    } else if (identical(bound$kind, "pivotLonger")) {
      c(bound$labelName, bound$valueName)
    } else if (identical(bound$kind, "pivotWider")) {
      bound$outputNames
    } else if (bound$kind %in% c("oneHotEncode", "multiLabelBinarize")) {
      bound$generatedNames
    } else if (bound$kind %in% c("splitTextColumns", "extractStructFields", "lookupColumns")) {
      bound$newNames
    } else if (bound$kind %in% c("appendFile", "joinTables")) {
      bound$newNames
    } else if (
      bound$kind %in% c(
        "cloneColumn", "conditionalColumn", "expression", "denseRank", "windowFunction", "markDuplicates", "combineColumns",
        "formula", "textLength", "byExample", "extractRegexGroup", "dateDiff", "binColumn"
      ) ||
        (
          bound$kind %in% c(
            "lowerText",
            "upperText",
            "capitalizeText",
            "stripText",
            "splitText",
            "findReplace",
            "minMaxScale",
            "roundNumber",
            "floorNumber",
            "ceilNumber",
            "formatDatetime",
            "extractDatetimePart",
            "truncateDatetime",
            "dateAdd",
            "convertTimezone"
          ) &&
            !isTRUE(bound$inPlace)
        )
    ) {
      bound$newName
    } else {
      character()
    }
    removed_columns <- if (identical(bound$kind, "customCode")) {
      if (is.null(before) || is.null(after)) {
        abort("runtime_error", "The R Custom Code diff is missing its schema context")
      }
      before_schema <- custom_schema(before)
      after_schema <- custom_schema(after)
      custom_difference_names(before_schema, custom_ids(after_schema))
    } else if (identical(bound$kind, "groupBy")) {
      bound$removedNames
    } else if (identical(bound$kind, "pivotLonger")) {
      bound$removedNames
    } else if (identical(bound$kind, "pivotWider")) {
      bound$removedNames
    } else if (bound$kind %in% c("oneHotEncode", "multiLabelBinarize")) {
      bound$removedNames
    } else if (identical(bound$kind, "dropColumns")) {
      vapply(bound$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
    } else if (identical(bound$kind, "selectColumns")) {
      bound$removedNames
    } else {
      character()
    }
    changed_cells <- 0L
    cells <- list()
    truncated <- FALSE
    added_rows <- 0L
    removed_rows <- 0L
    if (identical(bound$kind, "customCode")) {
      if (is.null(frame_contract) || is.null(before) || is.null(after) || is.null(page)) {
        abort("runtime_error", "The R Custom Code diff is missing its bounded page context")
      }
      if (is.null(after_page)) after_page <- materialize(frame_contract, after, page)
      before_rows <- before$descriptor$shape$rows
      after_rows <- after$descriptor$shape$rows
      added_rows <- as.integer(after_rows)
      removed_rows <- as.integer(before_rows)
      before_complete <-
        page$row_offset == 0 &&
          page$row_limit >= before_rows &&
          length(page$view$filters) == 0L
      after_complete <-
        after_page$page$offset == 0 &&
          after_page$page$totalRows == after_rows &&
          length(after_page$page$rows) == after_rows
      truncated <- !(before_complete && after_complete)
    } else if (bound$kind %in% c("groupBy", "pivotLonger", "pivotWider", "explodeList", "joinTables")) {
      if (is.null(frame_contract) || is.null(before) || is.null(after) || is.null(page)) {
        abort("runtime_error", "The R row-expanding diff is missing its bounded page context")
      }
      if (is.null(after_page)) after_page <- materialize(frame_contract, after, page)
      before_rows <- before$descriptor$shape$rows
      after_rows <- after$descriptor$shape$rows
      added_rows <- as.integer(after_rows)
      removed_rows <- as.integer(before_rows)
      before_complete <-
        page$row_offset == 0 &&
          page$row_limit >= before_rows
      after_complete <-
        after_page$page$offset == 0 &&
          after_page$page$totalRows == after_rows &&
          length(after_page$page$rows) == after_rows
      truncated <- !(before_complete && after_complete)
    } else if (bound$kind %in% c("sortRows", "filterRows", "dropMissingRows", "dropDuplicates", "sliceRows", "appendFile")) {
      if (is.null(frame_contract) || is.null(before) || is.null(after) || is.null(page)) {
        abort("runtime_error", "The R row transform diff is missing its bounded page context")
      }
      if (is.null(before_page)) before_page <- materialize(frame_contract, before, page)
      if (is.null(after_page)) after_page <- materialize(frame_contract, after, page)
      before_rows <- before$descriptor$shape$rows
      after_rows <- after$descriptor$shape$rows
      added_rows <- as.integer(max(0, after_rows - before_rows))
      removed_rows <- as.integer(max(0, before_rows - after_rows))
      before_complete <-
        before_page$page$offset == 0 &&
          before_page$page$totalRows == before_rows &&
          length(before_page$page$rows) == before_rows
      after_complete <-
        after_page$page$offset == 0 &&
          after_page$page$totalRows == after_rows &&
          length(after_page$page$rows) == after_rows
      truncated <- !(before_complete && after_complete)
    } else if (
      bound$kind %in% c(
        "lowerText",
        "upperText",
        "capitalizeText",
        "stripText",
        "splitText",
        "findReplace",
        "minMaxScale",
        "roundNumber",
        "floorNumber",
        "ceilNumber",
        "formatDatetime",
        "extractDatetimePart",
        "truncateDatetime",
        "dateAdd",
        "convertTimezone",
        "fillMissingValues",
        "castColumn",
        "replaceMatches"
      ) &&
        isTRUE(bound$inPlace)
    ) {
      if (is.null(frame_contract) || is.null(before) || is.null(after) || is.null(page)) {
        abort("runtime_error", "The R in-place transform diff is missing its bounded page context")
      }
      if (is.null(before_page)) before_page <- materialize(frame_contract, before, page)
      if (is.null(after_page)) after_page <- materialize(frame_contract, after, page)
      output_ids <- if (is.null(bound$outputIds)) bound$outputId else bound$outputIds
      output_names <- if (is.null(bound$outputIds)) bound$newName else bound$names
      before_positions <- match(output_ids, before_page$page$columnIds)
      after_positions <- match(output_ids, after_page$page$columnIds)
      if (anyNA(before_positions) || anyNA(after_positions)) {
        truncated <- TRUE
      } else {
        before_rows <- before_page$page$rows
        before_row_ids <- vapply(before_rows, `[[`, character(1L), "id", USE.NAMES = FALSE)
        matched_before <- logical(length(before_rows))
        matched_after <- 0L
        for (after_row in after_page$page$rows) {
          before_index <- match(after_row$id, before_row_ids)
          if (is.na(before_index)) next
          matched_before[[before_index]] <- TRUE
          matched_after <- matched_after + 1L
          for (column_index in seq_along(output_ids)) {
            old <- before_rows[[before_index]]$values[[before_positions[[column_index]]]]
            new <- after_row$values[[after_positions[[column_index]]]]
            if (!identical(old, new)) {
              changed_cells <- changed_cells + 1L
              if (length(cells) < 500L) {
                cells[[length(cells) + 1L]] <- list(
                  rowNumber = after_row$rowNumber,
                  columnId = output_ids[[column_index]],
                  column = output_names[[column_index]],
                  before = old,
                  after = new
                )
              }
            }
          }
        }
        if (matched_after != length(after_page$page$rows) || sum(matched_before) != length(before_rows)) {
          truncated <- TRUE
        }
      }
      truncated <- truncated ||
        before_page$page$totalRows > length(before_page$page$rows) ||
        after_page$page$totalRows > length(after_page$page$rows) ||
        changed_cells > length(cells)
    }
    list(
      addedRows = added_rows,
      removedRows = removed_rows,
      addedColumns = I(added_columns),
      removedColumns = I(removed_columns),
      changedCells = changed_cells,
      cells = I(cells),
      truncated = truncated
    )
  }

  # The backslash must be escaped first, before the other escapes add backslashes.
  ascii_json_short_sources <- c("\\", "\"", "\b", "\t", "\n", "\f", "\r")
  ascii_json_short_escapes <- c("\\\\", "\\\"", "\\b", "\\t", "\\n", "\\f", "\\r")

  ascii_json_scalar <- function(value, spend) {
    if (is.na(value)) {
      spend(4L)
      return("null")
    }
    if (identical(Encoding(value), "bytes")) {
      abort("runtime_error", "The R kernel response contains invalid text")
    }
    source_encoding <- if (identical(Encoding(value), "latin1")) "latin1" else "UTF-8"
    converted <- suppressWarnings(iconv(value, from = source_encoding, to = "UTF-8", sub = NA_character_))
    if (length(converted) != 1L || is.na(converted)) {
      abort("runtime_error", "The R kernel response contains invalid text")
    }
    if (grepl("^[\\x20\\x21\\x23-\\x5B\\x5D-\\x7E]*\\z", converted, perl = TRUE, useBytes = TRUE)) {
      spend(nchar(converted, type = "bytes") + 2L)
      return(paste0("\"", converted, "\""))
    }
    if (grepl("^[\\x08\\x09\\x0A\\x0C\\x0D\\x20-\\x7E]*\\z", converted, perl = TRUE, useBytes = TRUE)) {
      escaped <- converted
      for (index in seq_along(ascii_json_short_sources)) {
        escaped <- gsub(ascii_json_short_sources[[index]], ascii_json_short_escapes[[index]], escaped, fixed = TRUE)
      }
      spend(nchar(escaped, type = "bytes") + 2L)
      return(paste0("\"", escaped, "\""))
    }
    codepoints <- utf8ToInt(converted)
    if (anyNA(codepoints) || any(codepoints < 0L) || any(codepoints > 1114111L)) {
      abort("runtime_error", "The R kernel response contains invalid text")
    }
    spend(2 + sum(ifelse(
      codepoints %in% c(34L, 92L, 8L, 9L, 10L, 12L, 13L),
      2L,
      ifelse(codepoints >= 32L & codepoints <= 126L, 1L, ifelse(codepoints <= 65535L, 6L, 12L))
    )))
    escaped <- intToUtf8(codepoints, multiple = TRUE)
    short_index <- match(codepoints, c(34L, 92L, 8L, 9L, 10L, 12L, 13L))
    short <- !is.na(short_index)
    escaped[short] <- c("\\\"", "\\\\", "\\b", "\\t", "\\n", "\\f", "\\r")[short_index[short]]
    bmp <- !short & (codepoints < 32L | codepoints > 126L) & codepoints <= 65535L
    escaped[bmp] <- sprintf("\\u%04X", codepoints[bmp])
    astral <- codepoints > 65535L
    scalar <- codepoints[astral] - 65536L
    escaped[astral] <- paste0(
      sprintf("\\u%04X", 55296L + scalar %/% 1024L),
      sprintf("\\u%04X", 56320L + scalar %% 1024L)
    )
    paste0("\"", paste0(escaped, collapse = ""), "\"")
  }

  ascii_json_character <- function(value, spend) {
    count <- base::length(base::unclass(value))
    array <- count != 1L || inherits(value, "AsIs")
    if (array) spend(2L + max(0L, count - 1L))
    fragments <- vapply(seq_len(count), function(index) {
      ascii_json_scalar(base::.subset2(value, index), spend)
    }, character(1L), USE.NAMES = FALSE)
    if (array) {
      paste0("[", paste0(fragments, collapse = ","), "]")
    } else {
      base::.subset2(fragments, 1L)
    }
  }

  ascii_json_strings <- function(values, spend) {
    fragments <- character(length(values))
    missing <- is.na(values)
    fragments[missing] <- "null"
    plain <- !missing & grepl("^[\\x20\\x21\\x23-\\x5B\\x5D-\\x7E]*\\z", values, perl = TRUE, useBytes = TRUE)
    spend(4 * sum(missing) + sum(nchar(values[plain], type = "bytes")) + 2 * sum(plain))
    fragments[plain] <- paste0("\"", values[plain], "\"")
    for (index in which(!missing & !plain)) {
      fragments[[index]] <- ascii_json_scalar(base::.subset2(values, index), spend)
    }
    fragments
  }

  # "null", "array", a bare scalar's type, or "" for values encoded one at a time.
  ascii_json_field_kinds <- function(values) {
    types <- vapply(values, typeof, character(1L), USE.NAMES = FALSE)
    value_attributes <- lapply(values, attributes)
    bare <- vapply(value_attributes, is.null, logical(1L), USE.NAMES = FALSE)
    kinds <- character(length(values))
    scalar <- bare & types %in% c("character", "logical", "integer", "double")
    # Only attribute-free values are measured, so no caller length() method can run.
    scalar[scalar] <- lengths(values[scalar], use.names = FALSE) == 1L
    kinds[scalar] <- types[scalar]
    lists <- types %in% c("list", "pairlist")
    marked <- lists & !bare
    lists[marked] <- vapply(value_attributes[marked], identical, logical(1L), list(class = "AsIs"), USE.NAMES = FALSE)
    kinds[lists] <- "array"
    kinds[types == "NULL"] <- "null"
    kinds
  }

  # One record field across many records, encoded by value kind.
  ascii_json_fields <- function(values, spend) {
    fragments <- character(length(values))
    kinds <- ascii_json_field_kinds(values)
    for (kind in unique(kinds)) {
      selected <- which(kinds == kind)
      if (kind == "null") {
        spend(4 * length(selected))
        fragments[selected] <- "null"
      } else if (kind == "character") {
        fragments[selected] <- ascii_json_strings(unlist(values[selected], use.names = FALSE), spend)
      } else if (kind == "logical") {
        plain <- unlist(values[selected], use.names = FALSE)
        encoded <- ifelse(is.na(plain), "null", ifelse(plain, "true", "false"))
        spend(sum(nchar(encoded, type = "bytes")))
        fragments[selected] <- encoded
      } else if (kind %in% c("integer", "double")) {
        array <- jsonlite::toJSON(unlist(values[selected], use.names = FALSE), digits = 17L, na = "null", pretty = FALSE)
        array <- base::.subset2(base::unclass(array), 1L)
        encoded <- strsplit(substr(array, 2L, nchar(array) - 1L), ",", fixed = TRUE)[[1L]]
        spend(sum(nchar(encoded, type = "bytes")))
        fragments[selected] <- encoded
      } else if (kind == "array") {
        arrays <- lapply(values[selected], base::unclass)
        lengths <- lengths(arrays, use.names = FALSE)
        items <- ascii_json_items(do.call(c, arrays), spend)
        spend(sum(2L + pmax(0L, lengths - 1L)))
        owners <- rep.int(seq_along(selected), lengths)
        fragments[selected] <- "[]"
        joined <- vapply(split(items, owners), paste0, character(1L), collapse = ",", USE.NAMES = FALSE)
        fragments[selected[lengths > 0L]] <- paste0("[", joined, "]")
      } else {
        fragments[selected] <- ascii_json_items(values[selected], spend)
      }
    }
    fragments
  }

  # Grid pages hold thousands of small records. Records that share keys are
  # encoded field by field so the page costs vector passes, not per-cell calls.
  ascii_json_items <- function(items, spend) {
    count <- length(items)
    fragments <- character(count)
    item_attributes <- lapply(items, attributes)
    item_keys <- lapply(item_attributes, .subset2, "names")
    records <- vapply(items, typeof, character(1L), USE.NAMES = FALSE) %in% c("list", "pairlist") &
      lengths(item_attributes, use.names = FALSE) == 1L & lengths(item_keys, use.names = FALSE) > 0L
    signatures <- character(count)
    signatures[records] <- vapply(item_keys[records], paste0, character(1L), collapse = "\n", USE.NAMES = FALSE)
    for (signature in unique(signatures)) {
      selected <- which(signatures == signature)
      keys <- base::.subset2(item_keys, selected[[1L]])
      if (
        !nzchar(signature) ||
          !all(vapply(item_keys[selected], identical, logical(1L), keys, USE.NAMES = FALSE)) ||
          anyNA(keys) || any(keys == "") || anyDuplicated(keys) ||
          any(grepl("[^\\x20-\\x7E]|[\"\\\\]", keys, perl = TRUE, useBytes = TRUE))
      ) {
        fragments[selected] <- vapply(items[selected], ascii_json_response, character(1L), spend = spend, USE.NAMES = FALSE)
        next
      }
      spend(length(selected) * (sum(nchar(keys, type = "bytes")) + 3L * length(keys) + 2L + length(keys) - 1L))
      members <- lapply(seq_along(keys), function(position) {
        values <- lapply(items[selected], base::.subset2, position)
        paste0("\"", keys[[position]], "\":", ascii_json_fields(values, spend))
      })
      fragments[selected] <- paste0("{", do.call(paste, c(members, sep = ",")), "}")
    }
    fragments
  }

  ascii_json_response <- function(value, spend) {
    value_attributes <- attributes(value)
    if (
      any(!names(value_attributes) %in% c("names", "class")) ||
        (!is.null(value_attributes$class) && !identical(value_attributes$class, "AsIs"))
    ) {
      abort("runtime_error", "The R kernel response contains an unsupported value")
    }
    if (is.null(value)) {
      spend(4L)
      return("null")
    }
    if (is.character(value)) return(ascii_json_character(value, spend))
    if (!is.logical(value) && !is.integer(value) && !is.double(value) && !is.list(value)) {
      abort("runtime_error", "The R kernel response contains an unsupported value")
    }
    count <- base::length(base::unclass(value))
    if (is.logical(value)) {
      plain <- base::unclass(value)
      fragments <- ifelse(is.na(plain), "null", ifelse(plain, "true", "false"))
      spend(sum(nchar(fragments, type = "bytes")))
      if (count == 1L && !inherits(value, "AsIs")) return(base::.subset2(fragments, 1L))
      spend(2L + max(0L, count - 1L))
      return(paste0("[", paste0(fragments, collapse = ","), "]"))
    }
    if (is.integer(value) || is.double(value)) {
      encoded <- jsonlite::toJSON(
        base::unclass(value),
        auto_unbox = !inherits(value, "AsIs"),
        digits = 17L,
        na = "null",
        null = "null",
        pretty = FALSE
      )
      fragment <- base::.subset2(base::unclass(encoded), 1L)
      spend(nchar(fragment, type = "bytes"))
      return(fragment)
    }
    keys <- base::unclass(value_attributes$names)
    if (!is.null(keys)) {
      if (
        !is.character(keys) || length(keys) != count || anyNA(keys) || any(keys == "") ||
          anyDuplicated(keys) || any(grepl("[^\\x20-\\x7E]|[\"\\\\]", keys, perl = TRUE, useBytes = TRUE))
      ) {
        abort("runtime_error", "The R kernel response contains invalid record keys")
      }
      spend(sum(nchar(keys, type = "bytes")) + 3L * count)
    }
    spend(2L + max(0L, count - 1L))
    if (count == 0L) return(if (is.null(keys)) "[]" else "{}")
    if (is.null(keys)) return(paste0("[", paste0(ascii_json_items(base::unclass(value), spend), collapse = ","), "]"))
    fragments <- vapply(seq_len(count), function(index) {
      ascii_json_response(base::.subset2(value, index), spend)
    }, character(1L), USE.NAMES = FALSE)
    paste0("{", paste0(paste0("\"", keys, "\":", fragments), collapse = ","), "}")
  }

  encode_response <- function(response) {
    response_bytes <- 0
    spend <- function(bytes) {
      response_bytes <<- response_bytes + bytes
      if (response_bytes > maximum_response_bytes) {
        abort("runtime_error", "The R kernel response is too large")
      }
    }
    encoded <- ascii_json_response(response, spend)
    if (nchar(encoded, type = "bytes") > maximum_response_bytes) {
      abort("runtime_error", "The R kernel response is too large")
    }
    if (any(as.integer(charToRaw(encoded)) > 127L)) {
      abort("runtime_error", "The R kernel response could not be encoded as ASCII JSON")
    }
    encoded
  }

  wrap_wire_response <- function(request_id, response) {
    list(protocolVersion = protocol_version, requestId = request_id, response = response)
  }

  preflight_response <- function(request_id, response) {
    encode_response(wrap_wire_response(request_id, response))
    invisible(NULL)
  }

  reject_json_nul_escape <- function(payload) {
    bytes <- as.integer(charToRaw(enc2utf8(payload)))
    if (length(bytes) < 6L) return(invisible(NULL))
    candidates <- which(bytes %in% c(85L, 117L))
    candidates <- candidates[candidates > 1L & candidates + 4L <= length(bytes)]
    candidates <- candidates[bytes[candidates - 1L] == 92L]
    for (position in candidates) {
      if (!all(bytes[seq.int(position + 1L, position + 4L)] == 48L)) next
      slash_count <- 0L
      cursor <- position - 1L
      while (cursor >= 1L && bytes[[cursor]] == 92L) {
        slash_count <- slash_count + 1L
        cursor <- cursor - 1L
      }
      if (slash_count %% 2L == 1L) {
        abort("invalid_request", "R runtime requests cannot contain U+0000 text", TRUE)
      }
    }
    invisible(NULL)
  }

  json_has_negative_zero_number <- function(payload) {
    bytes <- as.integer(charToRaw(enc2utf8(payload)))
    count <- length(bytes)
    in_string <- FALSE
    escaped <- FALSE
    position <- 1L
    while (position <= count) {
      byte <- bytes[[position]]
      if (in_string) {
        if (escaped) {
          escaped <- FALSE
        } else if (byte == 92L) {
          escaped <- TRUE
        } else if (byte == 34L) {
          in_string <- FALSE
        }
        position <- position + 1L
        next
      }
      if (byte == 34L) {
        in_string <- TRUE
        position <- position + 1L
        next
      }
      if (
        byte != 45L || position == count || bytes[[position + 1L]] != 48L ||
          (position > 1L && bytes[[position - 1L]] %in% c(69L, 101L))
      ) {
        position <- position + 1L
        next
      }

      cursor <- position + 2L
      all_zero <- TRUE
      if (cursor <= count && bytes[[cursor]] == 46L) {
        cursor <- cursor + 1L
        while (cursor <= count && bytes[[cursor]] >= 48L && bytes[[cursor]] <= 57L) {
          if (bytes[[cursor]] != 48L) all_zero <- FALSE
          cursor <- cursor + 1L
        }
      }
      if (cursor <= count && bytes[[cursor]] %in% c(69L, 101L)) {
        cursor <- cursor + 1L
        if (cursor <= count && bytes[[cursor]] %in% c(43L, 45L)) cursor <- cursor + 1L
        while (cursor <= count && bytes[[cursor]] >= 48L && bytes[[cursor]] <= 57L) {
          cursor <- cursor + 1L
        }
      }
      if (all_zero) return(TRUE)
      position <- cursor
    }
    FALSE
  }

  plan_response <- function(session_id, action, session, page, frame_contract) {
    list(
      kind = "planUpdated",
      sessionId = session_id,
      action = action,
      revision = session$revision,
      page = materialize(frame_contract, active_capture(session), page),
      code = compile_plan(
        session$variableName,
        session$boundPlan,
        frame_contract,
        session$fileSource,
        session$source$descriptor$schema,
        session$library
      )
    )
  }

  new_agent <- function(frame_contract, source_environment = .GlobalEnv, export_root = NULL, file_source = NULL) {
    if (!is.null(file_source)) file_source <- validate_file_source(file_source)
    if (
      !is.list(frame_contract) ||
        !is.list(frame_contract$limits)
    ) {
      stop("Open Wrangler received an invalid R frame contract.", call. = FALSE)
    }
    if (!is.environment(source_environment)) {
      stop("Open Wrangler received an invalid R source environment.", call. = FALSE)
    }
    construction_complete <- FALSE
    export_lifecycle <- NULL
    on.exit({
      if (!construction_complete && !is.null(export_lifecycle)) try(export_lifecycle$dispose(), silent = TRUE)
    }, add = TRUE)
    if (
      !exists("openwrangler_r_kernel_exports", inherits = TRUE) ||
        !is.list(openwrangler_r_kernel_exports) ||
        !is.function(openwrangler_r_kernel_exports$new_lifecycle)
    ) {
      stop("Open Wrangler received an incomplete R export runtime.", call. = FALSE)
    }
    export_lifecycle <- openwrangler_r_kernel_exports$new_lifecycle(frame_contract, export_root, abort)

    sessions <- new.env(hash = TRUE, parent = emptyenv())
    pending_summaries <- new.env(hash = TRUE, parent = emptyenv())
    pending_stats <- new.env(hash = TRUE, parent = emptyenv())
    find_caches <- new.env(hash = TRUE, parent = emptyenv())
    filter_cache <- if (is.null(file_source)) NULL else frame_contract$new_file_filter_cache()
    disposed <- FALSE

    close_session_reads <- function(session_id = NULL) {
      for (records in list(pending_summaries, pending_stats)) {
        for (id in ls(records, all.names = TRUE)) {
          owner <- get(id, records, inherits = FALSE)
          if (is.null(session_id) || identical(owner$sessionId, session_id)) rm(list = id, envir = records)
        }
      }
      cached <- if (is.null(session_id)) ls(find_caches, all.names = TRUE) else intersect(session_id, ls(find_caches, all.names = TRUE))
      rm(list = cached, envir = find_caches)
      lookup_files$entries <- list()
      invisible(NULL)
    }

    dispose <- function() {
      disposed <<- TRUE
      frame_contract$clear_file_filter_cache(filter_cache)
      close_session_reads()
      rm(list = ls(sessions, all.names = TRUE), envir = sessions)
      export_lifecycle$dispose()
    }

    dispatch <- function(request, cleanup_receipt) {
      if (disposed) abort("runtime_error", "The R session agent is disposed")
      envelope <- exact_record(request, c("protocolVersion", "requestId", "priority", "request"), "request")
      if (!identical(envelope$protocolVersion, protocol_version)) {
        abort("invalid_request", "request.protocolVersion is unsupported")
      }
      priority <- bounded_text(envelope$priority, "request.priority", 16L)
      if (!priority %in% c("interactive", "background")) {
        abort("invalid_request", "request.priority is unsupported")
      }
      request_id <- identifier(envelope$requestId, "request.requestId")
      body <- envelope$request
      if (!is.list(body) || is.object(body) || is.null(names(body))) {
        abort("invalid_request", "request.request must be an object")
      }
      kind <- bounded_text(body$kind, "request.request.kind", 32L)
      payload <- body
      payload$kind <- NULL

      if (!is.null(file_source) && identical(file_source$format, "sqlite") &&
          kind %in% c("previewStep", "redoStep", "undoStep", "inspectStepInfo", "inspectStepPage",
            "applyDraft", "discardDraft", "exportData", "generateRunnableScript")) {
        abort("unsupported_source", "SQLite table sessions are read-only; cleaning steps and exports are unavailable.", TRUE)
      }

      # A library-switch candidate shares this private source with the session it
      # replaces. Replay and inspection can execute Custom Code, so source-reaching
      # changes wait across all sessions.
      if (kind %in% c("previewStep", "redoStep", "undoStep", "inspectStepPage", "applyDraft", "discardDraft")) {
        if (length(ls(pending_summaries, all.names = TRUE)) != 0L || length(ls(pending_stats, all.names = TRUE)) != 0L) {
          abort("read_in_progress", "Finish or cancel pending R profiles before changing the source", TRUE)
        }
        frame_contract$clear_file_filter_cache(filter_cache)
      }

      if (identical(kind, "openSession")) {
        payload <- exact_record(
          payload,
          c("sessionId", "variableName", "page", "library"),
          "request.payload",
          optional_fields = c("cloneFromSessionId", "cloneFromRevision")
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        library <- bounded_text(payload$library, "request.payload.library", 10L)
        if (!library %in% c("base", "dplyr", "data.table", "collapse")) {
          abort("invalid_request", "request.payload.library is unsupported")
        }
        frame_contract$require_r_library(library)
        variable_name <- bounded_text(
          payload$variableName,
          "request.payload.variableName",
          maximum_variable_name_bytes
        )
        if (!is.null(file_source) && !identical(variable_name, ".ow_csv_source")) {
          abort("invalid_source", "The managed CSV source binding cannot change")
        }
        if (identical(variable_name, "")) {
          abort("invalid_request", "request.payload.variableName may not be empty")
        }
        if (exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("duplicate_session", "The requested R session identity is already in use")
        }
        page <- decode_page(payload$page, frame_contract$limits)
        has_clone_session <- "cloneFromSessionId" %in% names(payload)
        has_clone_revision <- "cloneFromRevision" %in% names(payload)
        if (!identical(has_clone_session, has_clone_revision)) {
          abort("invalid_request", "R clone source fields must be provided together")
        }
        source_capture <- if (has_clone_session) {
          clone_session_id <- identifier(payload$cloneFromSessionId, "request.payload.cloneFromSessionId")
          clone_revision <- whole_number(
            payload$cloneFromRevision,
            "request.payload.cloneFromRevision",
            .Machine$integer.max
          )
          if (!exists(clone_session_id, envir = sessions, inherits = FALSE)) {
            abort("unknown_session", "The confirmed R clone source is no longer available", TRUE)
          }
          clone_session <- get(clone_session_id, envir = sessions, inherits = FALSE)
          if (!identical(clone_session$revision, as.integer(clone_revision))) {
            abort("stale_revision", "The confirmed R clone source revision changed", TRUE)
          }
          if (!identical(clone_session$variableName, variable_name)) {
            abort("invalid_request", "The confirmed R clone source variable changed", TRUE)
          }
          confirmed_capture <- if (is.null(clone_session$original)) clone_session$source else clone_session$original
          frame_contract$isolate_capture(confirmed_capture)
        } else {
          if (!exists(variable_name, envir = source_environment, inherits = FALSE)) {
            abort("unknown_variable", "The selected R dataframe variable no longer exists", TRUE)
          }
          source_reader <- local({
            source_name <- variable_name
            source <- source_environment
            function() {
              if (
                !exists(source_name, envir = source, inherits = FALSE) ||
                  bindingIsActive(source_name, source)
              ) {
                return(NULL)
              }
              get(source_name, envir = source, inherits = FALSE)
            }
          })
          frame_contract$capture_live_frame(source_reader)
        }
        result <- materialize(frame_contract, source_capture, page)
        session <- list(
          variableName = variable_name,
          library = library,
          fileSource = file_source,
          source = source_capture,
          original = NULL,
          committed = NULL,
          draft = NULL,
          draftStep = NULL,
          draftBound = NULL,
          replaceStepId = NULL,
          plan = list(),
          redoPlan = list(),
          boundPlan = list(),
          inspectionBoundary = NULL,
          revision = 0L,
          editing = FALSE
        )
        response <- list(
          kind = "page",
          sessionId = session_id,
          exportFormats = I(export_lifecycle$formats()),
          library = library,
          page = result
        )
        preflight_response(request_id, response)
        assign(session_id, session, envir = sessions)
        return(response)
      }

      if (identical(kind, "listExcelSheets")) {
        payload <- exact_record(payload, c("sessionId"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        if (is.null(file_source) || !identical(file_source$format, "excel")) {
          abort("invalid_source", "Excel sheet discovery requires the retained Excel file source")
        }
        sheets <- tryCatch(excel_sheet_names(file_source$path),
          error = function(error) abort("runtime_error", diagnostic_message(error, "Excel sheet discovery failed"), TRUE))
        return(list(
          kind = "excelSheets", sessionId = session_id, sheets = I(sheets)))
      }

      if (identical(kind, "getPage")) {
        payload <- exact_record(payload, c("sessionId", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        session <- get(session_id, envir = sessions, inherits = FALSE)
        return(list(
          kind = "page",
          sessionId = session_id,
          page = materialize(frame_contract, active_capture(session), page, filter_cache)
        ))
      }

      if (kind %in% c("beginSummary", "continueSummary", "closeSummary", "beginDatasetStats", "continueDatasetStats", "closeDatasetStats")) {
        if (is.null(file_source)) abort("invalid_request", "Continued R profiles require a managed file source")
        is_summary <- kind %in% c("beginSummary", "continueSummary", "closeSummary")
        beginning <- kind %in% c("beginSummary", "beginDatasetStats")
        closing <- kind %in% c("closeSummary", "closeDatasetStats")
        id_field <- if (is_summary) "summaryId" else "statsId"
        payload <- exact_record(payload,
          c("sessionId", id_field, if (beginning) c(if (is_summary) "columns", "view") else if (!closing) "revision"),
          "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        id <- identifier(payload[[id_field]], paste0("request.payload.", id_field))
        records <- if (is_summary) pending_summaries else pending_stats
        owner <- if (exists(id, records, inherits = FALSE)) get(id, records, inherits = FALSE) else NULL
        if (!is.null(owner) && !identical(owner$sessionId, session_id)) {
          abort("invalid_request", "The pending R profile belongs to another session", TRUE)
        }
        response <- list(
          kind = if (is_summary) "summaryClosed" else "datasetStatsClosed", sessionId = session_id)
        response[[id_field]] <- id
        if (closing) {
          if (!is.null(owner)) rm(list = id, envir = records)
          return(response)
        }
        if (!exists(session_id, sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, sessions, inherits = FALSE)
        if (beginning) {
          if (exists(id, pending_summaries, inherits = FALSE) || exists(id, pending_stats, inherits = FALSE)) {
            abort("invalid_request", "The requested R profile identity is already in use", TRUE)
          }
          active_count <- sum(vapply(c(as.list(pending_summaries), as.list(pending_stats)), function(record)
            identical(record$sessionId, session_id), logical(1L)))
          if (active_count >= 2L) abort("read_in_progress", "This R session already has two pending profiles", TRUE)
          view <- decode_view(payload$view, frame_contract$limits)
          columns <- if (is_summary) decode_column_references(payload$columns, frame_contract$limits) else NULL
          if (is_summary && length(columns) != 1L) abort("invalid_request", "A continued R profile requires one column")
          owner <- new.env(parent = emptyenv())
          owner$sessionId <- session_id
          owner$revision <- session$revision
          owner$capture <- active_capture(session)
          owner$calculation <- if (is_summary) frame_contract$begin_summary(owner$capture, columns, view, filter_cache) else
            frame_contract$begin_dataset_stats(owner$capture, view, filter_cache)
          assign(id, owner, envir = records)
        } else {
          revision <- whole_number(payload$revision, "request.payload.revision", maximum_revision)
          if (is.null(owner)) abort("unknown_profile", "The requested R profile is no longer available", TRUE)
          if (!identical(owner$revision, as.integer(revision))) {
            abort("stale_revision", "The pending R profile revision does not match", TRUE)
          }
          if (!identical(session$revision, owner$revision) || !identical(active_capture(session), owner$capture)) {
            rm(list = id, envir = records)
            abort("stale_revision", "The R profile source changed", TRUE)
          }
        }
        # Only a successfully admitted owner may be retired by dispatch/encoding
        # failure. A rejected duplicate or mismatched receipt preserves its job.
        cleanup_receipt$records <- records
        cleanup_receipt$id <- id
        cleanup_receipt$owner <- owner
        result <- if (is_summary) frame_contract$advance_summary(owner$calculation, 64L, 0.1) else
          frame_contract$advance_dataset_stats(owner$calculation, 64L, 0.1)
        response$revision <- owner$revision
        response$kind <- if (is_summary) "summaryPending" else "datasetStatsPending"
        if (!is.null(result)) {
          rm(list = id, envir = records)
          response$kind <- if (is_summary) "summaryComplete" else "datasetStatsComplete"
          if (is_summary) response$summaries <- I(list(result)) else {
            result <- validate_dataset_stats_result(result, frame_contract$limits)
            response$totalRows <- result$totalRows
            response$stats <- result$stats
          }
        }
        return(response)
      }

      if (identical(kind, "getSummary")) {
        payload <- exact_record(payload, c("sessionId", "columns", "view"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        columns <- decode_column_references(payload$columns, frame_contract$limits)
        view <- decode_view(payload$view, frame_contract$limits)
        session <- get(session_id, envir = sessions, inherits = FALSE)
        return(list(
          kind = "summary",
          sessionId = session_id,
          summaries = frame_contract$materialize_summaries(active_capture(session), columns, view, filter_cache)
        ))
      }

      if (identical(kind, "getDatasetStats")) {
        payload <- exact_record(payload, c("sessionId", "view"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        view <- decode_view(payload$view, frame_contract$limits)
        result <- validate_dataset_stats_result(
          frame_contract$materialize_dataset_stats(active_capture(session), view, filter_cache),
          frame_contract$limits
        )
        return(list(
          kind = "datasetStats",
          sessionId = session_id,
          totalRows = result$totalRows,
          stats = result$stats
        ))
      }

      if (identical(kind, "getColumnValues")) {
        payload <- exact_record(
          payload,
          c("sessionId", "column", "view", "search", "limit"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        column <- decode_column_reference(
          payload$column,
          "request.payload.column",
          frame_contract$limits$columnIdBytes
        )
        view <- decode_view(payload$view, frame_contract$limits)
        search <- if (is.null(payload$search)) {
          NULL
        } else {
          bounded_text(payload$search, "request.payload.search", frame_contract$limits$textBytes)
        }
        limit <- whole_number(payload$limit, "request.payload.limit", 10000L)
        if (limit < 1L) abort("invalid_request", "request.payload.limit must be positive")
        session <- get(session_id, envir = sessions, inherits = FALSE)
        result <- frame_contract$materialize_column_values(active_capture(session), column, view, search, limit,
          if (length(view$filters) == 0L) NULL else filter_cache)
        response <- list(
          kind = "columnValues",
          sessionId = session_id,
          column = result$column,
          values = result$values,
          hasMore = result$hasMore
        )
        return(response)
      }

      if (identical(kind, "describeLookupFile")) {
        payload <- exact_record(payload, c("sessionId", "file"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        lookup <- read_lookup_file(decode_lookup_file(payload$file, "request.payload.file"), frame_contract)
        helpers <- frame_contract$lookup_columns_helpers
        names <- names(lookup)
        if (length(names) > frame_contract$limits$columns) {
          abort("runtime_error", sprintf(
            "The lookup file has %s columns; Look up columns reads files with at most %s.",
            format(length(names), big.mark = ","), format(frame_contract$limits$columns, big.mark = ",")
          ))
        }
        columns <- lapply(seq_along(names), function(index) {
          column <- .subset2(lookup, index)
          list(name = names[[index]], rawType = helpers$lookup_columns_raw_type(column), type = helpers$lookup_columns_type(column))
        })
        return(list(
          kind = "lookupFileDescribed",
          sessionId = session_id,
          columns = columns,
          rowCount = as.double(nrow(lookup))
        ))
      }

      if (identical(kind, "findCells")) {
        payload <- exact_record(
          payload,
          c("sessionId", "view", "query", "matchCase", "wholeCell", "direction", "columns", "from", "includeFrom", "includePosition"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        view <- decode_view(payload$view, frame_contract$limits)
        text <- bounded_text(payload$query, "request.payload.query", 4096L)
        if (!nzchar(text) || nchar(text, type = "chars") > 1024L) {
          abort("invalid_request", "request.payload.query must contain 1 to 1,024 characters")
        }
        for (field in c("matchCase", "wholeCell", "includeFrom", "includePosition")) {
          value <- payload[[field]]
          if (!is.logical(value) || length(value) != 1L || is.na(value)) {
            abort("invalid_request", sprintf("request.payload.%s must be a boolean", field))
          }
        }
        if (!identical(payload$direction, "next") && !identical(payload$direction, "previous")) {
          abort("invalid_request", "request.payload.direction must be next or previous")
        }
        columns <- if (is.null(payload$columns)) NULL else {
          if (!is.list(payload$columns) || is.object(payload$columns) || length(payload$columns) == 0L ||
              length(payload$columns) > frame_contract$limits$columns) {
            abort("invalid_request", "request.payload.columns must be a bounded non-empty array")
          }
          references <- lapply(seq_along(payload$columns), function(index) {
            decode_column_reference(payload$columns[[index]], sprintf("columns[%d]", index), frame_contract$limits$columnIdBytes)
          })
          if (anyDuplicated(vapply(references, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
            abort("invalid_request", "request.payload.columns contains a repeated column identity")
          }
          references
        }
        from <- if (is.null(payload$from)) NULL else {
          origin <- exact_record(payload$from, c("row", "column"), "request.payload.from")
          list(
            row = whole_number(origin$row, "request.payload.from.row", frame_contract$limits$rows),
            column = decode_column_reference(origin$column, "request.payload.from.column", frame_contract$limits$columnIdBytes)
          )
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        if (!exists(session_id, envir = find_caches, inherits = FALSE)) {
          assign(session_id, new.env(parent = emptyenv()), envir = find_caches)
        }
        result <- frame_contract$find_cells(
          active_capture(session),
          view,
          list(text = text, matchCase = payload$matchCase, wholeCell = payload$wholeCell),
          columns,
          from,
          payload$includeFrom,
          identical(payload$direction, "previous"),
          filter_cache,
          get(session_id, envir = find_caches, inherits = FALSE),
          payload$includePosition
        )
        response <- list(
          kind = "cellsFound",
          sessionId = session_id,
          matchCount = result$matchCount
        )
        if (!is.null(result$match)) response$match <- result$match
        return(response)
      }

      if (kind %in% c("previewStep", "redoStep")) {
        is_redo <- identical(kind, "redoStep")
        payload <- exact_record(
          payload,
          c("sessionId", "revision", if (is_redo) "expectedStepId" else "step", "page"),
          "request.payload",
          optional_fields = if (is_redo) character() else "replaceStepId"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before previewing another step", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        step <- if (is_redo) {
          expected_step_id <- bounded_text(
            payload$expectedStepId,
            "request.payload.expectedStepId",
            maximum_step_id_bytes
          )
          if (identical(expected_step_id, "")) {
            abort("invalid_request", "request.payload.expectedStepId may not be empty")
          }
          if (length(session$redoPlan) == 0L) {
            abort("redo_unavailable", "There is no R step to redo in this session", TRUE)
          }
          saved <- session$redoPlan[[length(session$redoPlan)]]
          if (!identical(saved$id, expected_step_id)) {
            abort("invalid_request", "The requested R redo step does not match this session", TRUE)
          }
          saved
        } else {
          decode_transform_step(payload$step, frame_contract$limits, frame_contract$parse_finite_number)
        }
        replace_step_id <- if ("replaceStepId" %in% names(payload)) {
          value <- bounded_text(payload$replaceStepId, "request.payload.replaceStepId", maximum_step_id_bytes)
          if (identical(value, "")) abort("invalid_request", "request.payload.replaceStepId may not be empty")
          value
        } else {
          NULL
        }

        session <- begin_editing(frame_contract, session)
        view_schema_base <- session$committed

        retained_plan <- session$plan
        retained_bound_plan <- session$boundPlan
        base <- session$committed
        diff_before <- session$committed
        if (!is.null(replace_step_id)) {
          replace_indexes <- which(vapply(
            session$plan,
            function(applied) identical(applied$id, replace_step_id),
            logical(1L)
          ))
          if (length(replace_indexes) == 0L) {
            abort("invalid_request", "The selected applied R step no longer exists", TRUE)
          }
          if (length(replace_indexes) != 1L) {
            abort("invalid_request", "Applied R step IDs must be unique", TRUE)
          }
          if (!identical(step$id, replace_step_id)) {
            abort("invalid_request", "An edited R step must retain its applied step ID", TRUE)
          }
          replace_index <- replace_indexes[[1L]]
          retained_plan <- if (replace_index > 1L) session$plan[seq_len(replace_index - 1L)] else list()
          replayed <- replay_plan(
            frame_contract,
            session$original,
            retained_plan,
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )
          base <- replayed$capture
          retained_bound_plan <- replayed$boundPlan
          original_selected <- apply_step(
            frame_contract,
            base,
            session$plan[[replace_index]],
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )
          diff_before <- original_selected$capture
        }
        if (length(retained_plan) >= frame_contract$limits$columns) {
          abort("invalid_request", "The R cleaning plan has reached its supported step limit", TRUE)
        }
        if (any(vapply(retained_plan, function(applied) identical(applied$id, step$id), logical(1L)))) {
          abort("invalid_request", "Applied R step IDs must be unique", TRUE)
        }

        preflight_custom_code <- if (identical(step$kind, "customCode")) {
          compile_plan(
            session$variableName,
            c(retained_bound_plan, list(list(
              id = step$id,
              kind = step$kind,
              params = list(code = step$params$code)
            ))),
            frame_contract,
            session$fileSource,
            session$source$descriptor$schema,
            session$library
          )
        } else {
          NULL
        }

        applied <- apply_step(
          frame_contract,
          base,
          step,
          source_environment,
          session$variableName,
          session$library,
          session$fileSource
        )
        candidate <- session
        candidate$draft <- applied$capture
        candidate$draftStep <- step
        candidate$draftBound <- applied$bound
        candidate$replaceStepId <- replace_step_id
        candidate$editing <- TRUE
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        candidate_bound_plan <- c(retained_bound_plan, list(applied$bound))
        is_custom_code <- identical(applied$bound$kind, "customCode")
        effective_view <- reconcile_step_view(page$view, view_schema_base, candidate$draft, require_same_name = is_custom_code)
        effective_page <- page
        effective_page$view <- effective_view
        draft_page <- materialize(frame_contract, candidate$draft, effective_page)
        response <- list(
          kind = "stepPreview",
          sessionId = session_id,
          revision = candidate$revision,
          page = draft_page,
          diff = step_diff(
            applied$bound,
            frame_contract,
            diff_before,
            applied$capture,
            effective_page,
            after_page = draft_page
          ),
          code = if (!is.null(preflight_custom_code)) preflight_custom_code else compile_plan(
            candidate$variableName,
            candidate_bound_plan,
            frame_contract,
            candidate$fileSource,
            candidate$source$descriptor$schema,
            candidate$library
          )
        )
        if (is_custom_code) response$effectiveView <- effective_view
        if (identical(applied$bound$kind, "fillMissingValues")) {
          response$remainingMissingCells <- max(vapply(applied$bound$targets, function(target) {
            frame_contract$count_missing_at(
              candidate$draft,
              target$position,
              target$oldName
            )
          }, integer(1L), USE.NAMES = FALSE))
        }
        if (identical(applied$bound$kind, "byExample")) {
          retained_step <- list(id = step$id, kind = step$kind, params = step$params)
          retained_step$params$warnings <- I(step$params$warnings)
          response$retainedStep <- retained_step
        }
        if (!is.null(applied$warnings)) {
          response$warnings <- I(as.character(applied$warnings))
        }
        if (is_redo) {
          candidate$plan <- c(retained_plan, list(step))
          candidate$boundPlan <- candidate_bound_plan
          candidate$committed <- applied$capture
          candidate$draft <- NULL
          candidate$draftStep <- NULL
          candidate$draftBound <- NULL
          candidate$replaceStepId <- NULL
          candidate$redoPlan <- session$redoPlan[-length(session$redoPlan)]
          response$kind <- "planUpdated"
          response$action <- "redo"
        }
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (kind %in% c("inspectStepInfo", "inspectStepPage")) {
        payload <- if (identical(kind, "inspectStepInfo")) {
          exact_record(payload, c("sessionId", "revision", "stepId"), "request.payload")
        } else {
          exact_record(
            payload,
            c("sessionId", "revision", "stepId", "side", "page"),
            "request.payload"
          )
        }
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        step_id <- bounded_text(payload$stepId, "request.payload.stepId", maximum_step_id_bytes)
        if (identical(step_id, "")) abort("invalid_request", "request.payload.stepId may not be empty")
        matches <- which(vapply(session$plan, function(step) identical(step$id, step_id), logical(1L)))
        if (length(matches) != 1L) {
          abort("invalid_request", sprintf("Unknown or repeated applied R step: %s", step_id), TRUE)
        }
        step_index <- matches[[1L]]
        if (identical(kind, "inspectStepInfo")) {
          return(list(
            kind = "stepInspectionInfo",
            sessionId = session_id,
            revision = session$revision,
            stepId = step_id,
            stepIndex = as.integer(step_index - 1L),
            code = compile_plan(
              session$variableName,
              utils::head(session$boundPlan, step_index),
              frame_contract,
              session$fileSource,
              session$source$descriptor$schema,
              session$library
            )
          ))
        }
        side <- bounded_text(payload$side, "request.payload.side", 6L)
        if (!side %in% c("input", "output")) {
          abort("invalid_request", "request.payload.side must be input or output")
        }
        page <- decode_page(payload$page, frame_contract$limits)
        prefix <- utils::head(session$plan, step_index)
        boundary <- session$inspectionBoundary
        if (any(vapply(prefix, function(step) identical(step$kind, "customCode"), logical(1L)))) {
          if (is.null(boundary) || !identical(boundary$revision, session$revision) ||
            !identical(boundary$stepId, step_id)) {
            input <- replay_plan(
              frame_contract,
              session$original,
              utils::head(prefix, step_index - 1L),
              source_environment,
              session$variableName,
              session$library,
              session$fileSource
            )$capture
            output <- apply_step(
              frame_contract,
              input,
              prefix[[step_index]],
              source_environment,
              session$variableName,
              session$library,
              session$fileSource
            )$capture
            boundary <- list(revision = session$revision, stepId = step_id, input = input, output = output)
          }
          inspected_capture <- boundary[[side]]
        } else {
          inspected_capture <- replay_plan(
            frame_contract,
            session$original,
            utils::head(prefix, step_index - if (identical(side, "input")) 1L else 0L),
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )$capture
          boundary <- NULL
        }
        inspection_page <- materialize(
          frame_contract,
          inspected_capture,
          page
        )
        inspection_page$schema <- NULL
        response <- list(
          kind = "stepInspectionPage",
          sessionId = session_id,
          revision = session$revision,
          stepId = step_id,
          stepIndex = as.integer(step_index - 1L),
          side = side,
          page = inspection_page
        )
        if (!identical(boundary, session$inspectionBoundary)) {
          preflight_response(request_id, response)
          session$inspectionBoundary <- boundary
          assign(session_id, session, envir = sessions)
        }
        return(response)
      }

      if (identical(kind, "applyDraft")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (is.null(session$draft) || is.null(session$draftStep) || is.null(session$draftBound)) {
          abort("invalid_request", "There is no R draft step to apply", TRUE)
        }
        if (
          !is.null(session$replaceStepId) &&
            (length(session$plan) == 0L ||
              !identical(session$plan[[length(session$plan)]]$id, session$replaceStepId))
        ) {
          abort(
            "invalid_request",
            "An earlier R step must be applied through the host plan-rewrite transaction",
            TRUE
          )
        }
        page <- decode_page(payload$page, frame_contract$limits)
        candidate <- session
        if (is.null(session$replaceStepId)) {
          candidate$plan <- c(session$plan, list(session$draftStep))
          candidate$boundPlan <- c(session$boundPlan, list(session$draftBound))
        } else {
          candidate$plan[[length(candidate$plan)]] <- session$draftStep
          candidate$boundPlan[[length(candidate$boundPlan)]] <- session$draftBound
        }
        candidate$committed <- session$draft
        candidate$redoPlan <- list()
        candidate$draft <- NULL
        candidate$draftStep <- NULL
        candidate$draftBound <- NULL
        candidate$replaceStepId <- NULL
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "apply", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "discardDraft")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (is.null(session$draft)) abort("invalid_request", "There is no R draft step to discard", TRUE)
        page <- decode_page(payload$page, frame_contract$limits)
        candidate <- session
        candidate$draft <- NULL
        candidate$draftStep <- NULL
        candidate$draftBound <- NULL
        candidate$replaceStepId <- NULL
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "discard", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "undoStep")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Discard the R draft before undoing an applied step", TRUE)
        }
        if (length(session$plan) == 0L) {
          abort("invalid_request", "There is no applied R step to undo", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        retained_plan <- session$plan[-length(session$plan)]
        replayed <- replay_plan(
          frame_contract,
          session$original,
          retained_plan,
          source_environment,
          session$variableName,
          session$library,
          session$fileSource
        )
        candidate <- session
        candidate$plan <- retained_plan
        candidate$redoPlan <- c(session$redoPlan, session$plan[length(session$plan)])
        candidate$boundPlan <- replayed$boundPlan
        candidate$committed <- replayed$capture
        candidate$editing <- TRUE
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "undo", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "generateRunnableScript")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before exporting a runnable script", TRUE)
        }
        if (is.null(session$fileSource)) {
          abort(
            "unsupported_source",
            "Runnable scripts require a file source. Notebook, document, and live R variable sessions cannot be exported as standalone scripts.",
            TRUE
          )
        }
        if (!session$fileSource$format %in% c("csv", "parquet", "jsonl", "dataset", "excel")) {
          abort(
            "unsupported_source",
            "Runnable scripts do not support R ecosystem files or SQLite tables. Open a CSV, TSV, Parquet, JSON Lines, or Excel file.",
            TRUE
          )
        }
        if (length(session$boundPlan) == 0L) {
          abort("invalid_request", "Add a cleaning step before exporting a runnable script", TRUE)
        }
        response <- list(
          kind = "runnableScript",
          sessionId = session_id,
          revision = session$revision,
          code = compile_plan(
            "df",
            session$boundPlan,
            frame_contract,
            session$fileSource,
            session$source$descriptor$schema,
            session$library,
            standalone = TRUE,
            result_schema = if (is.null(session$committed)) NULL else session$committed$descriptor$schema
          )
        )
        preflight_response(request_id, response)
        return(response)
      }

      if (identical(kind, "exportData")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId", "options"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before exporting data", TRUE)
        }
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        capture <- if (isTRUE(session$editing)) session$committed else session$source
        if (is.null(capture)) {
          abort("runtime_error", "The committed R dataframe is no longer available")
        }
        return(export_lifecycle$create(
          session_id,
          session$revision,
          export_id,
          capture,
          payload$options,
          function(exported) {
            response <- list(
              kind = "dataExported",
              sessionId = session_id,
              revision = session$revision,
              exportId = export_id,
              format = exported$format,
              rows = exported$rows,
              columns = exported$columns,
              bytes = exported$bytes
            )
            preflight_response(request_id, response)
            response
          }
        ))
      }

      if (identical(kind, "readDataExport")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId", "offset", "limit"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        chunk <- export_lifecycle$read(
          session_id,
          session$revision,
          export_id,
          payload$offset,
          payload$limit
        )
        response <- list(
          kind = "dataExportChunk",
          sessionId = session_id,
          revision = session$revision,
          exportId = export_id,
          offset = chunk$offset,
          bytes = chunk$bytes,
          data = chunk$data
        )
        preflight_response(request_id, response)
        return(response)
      }

      if (identical(kind, "closeDataExport")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        revision <- whole_number(payload$revision, "request.payload.revision", maximum_revision)
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        export_lifecycle$close(session_id, revision, export_id)
        return(list(
          kind = "dataExportClosed",
          sessionId = session_id,
          revision = revision,
          exportId = export_id
        ))
      }

      if (identical(kind, "closeSession")) {
        payload <- exact_record(payload, c("sessionId"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is already closed", TRUE)
        }
        frame_contract$clear_file_filter_cache(filter_cache)
        response <- list(
          kind = "closed",
          sessionId = session_id
        )
        preflight_response(request_id, response)
        export_lifecycle$close_session(session_id)
        close_session_reads(session_id)
        rm(list = session_id, envir = sessions)
        return(response)
      }

      abort("invalid_request", "request.kind is unsupported")
    }

    dispatch_json <- function(payload) {
      caller_jit <- compiler::enableJIT(0L)
      jit_state$caller <- caller_jit
      on.exit({
        jit_state$caller <- NULL
        compiler::enableJIT(caller_jit)
      }, add = TRUE)
      request_id <- ""
      cleanup_receipt <- new.env(parent = emptyenv())
      encoded <- FALSE
      on.exit({
        if (!encoded && !is.null(cleanup_receipt$owner) &&
            exists(cleanup_receipt$id, cleanup_receipt$records, inherits = FALSE) &&
            identical(get(cleanup_receipt$id, cleanup_receipt$records, inherits = FALSE), cleanup_receipt$owner)) {
          rm(list = cleanup_receipt$id, envir = cleanup_receipt$records)
        }
      }, add = TRUE)
      tryCatch(
        {
          if (!requireNamespace("jsonlite", quietly = TRUE)) {
            abort("missing_package", "The selected R kernel requires the jsonlite package")
          }
          payload <- bounded_text(payload, "request JSON", maximum_response_bytes)
          raw_request_id <- regexec(
            "\"requestId\"[[:space:]]*:[[:space:]]*\"([0-9a-f-]{36})\"",
            payload,
            perl = TRUE
          )[[1L]]
          if (!(length(raw_request_id) == 1L && identical(as.integer(raw_request_id[[1L]]), -1L))) {
            raw_fields <- regmatches(payload, list(raw_request_id))[[1L]]
            if (length(raw_fields) == 2L && grepl(identifier_pattern, raw_fields[[2L]], perl = TRUE)) {
              request_id <- raw_fields[[2L]]
            }
          }
          request <- jsonlite::fromJSON(payload, simplifyVector = FALSE)
          if (
            is.list(request) && is.character(request$requestId) &&
              length(request$requestId) == 1L && !is.na(request$requestId) &&
              grepl(identifier_pattern, request$requestId, perl = TRUE)
          ) {
            request_id <- request$requestId
          }
          reject_json_nul_escape(payload)
          if (
            is.list(request) && is.list(request$request) && identical(request$request$kind, "previewStep") &&
              is.list(request$request$step) && is.list(request$request$step$params) &&
              identical(request$request$step$kind, "byExample") &&
              json_has_negative_zero_number(payload)
          ) {
            abort("invalid_request", "R by-example requests cannot contain negative zero")
          }
          response <- dispatch(request, cleanup_receipt)
          result <- encode_response(wrap_wire_response(request_id, response))
          encoded <- TRUE
          result
        },
        openwrangler_r_kernel_error = function(error) {
          message <- diagnostic_message(error, "The R runtime request failed")
          encode_response(wrap_wire_response(request_id, list(
            kind = "error",
            code = error$code,
            message = message,
            recoverable = isTRUE(error$recoverable)
          )))
        },
        openwrangler_r_frame_error = function(error) {
          diagnostic <- frame_diagnostic(error)
          encode_response(wrap_wire_response(request_id, c(list(kind = "error"), diagnostic)))
        },
        error = function(error) {
          message <- diagnostic_message(error, "The R runtime request failed")
          encode_response(wrap_wire_response(request_id, list(
            kind = "error",
            code = "runtime_error",
            message = message,
            recoverable = FALSE
          )))
        }
      )
    }

    environment(dispatch_json) <- environment()
    construction_complete <- TRUE
    list(dispatch_json = dispatch_json, dispose = dispose)
  }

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
      formula_terms = expression_ir_formula_terms,
      predicate = expression_ir_predicate,
      filter = expression_ir_filter,
      text = expression_ir_text,
      datetime = expression_ir_datetime,
      window = expression_ir_window
    )
  )
})
