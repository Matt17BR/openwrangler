# Step diffing and strict ASCII wire JSON encoding attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_wire_attach <- function(envir) {
  evalq({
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
        session$library,
        source_flavor = session$source$descriptor$dataframeFlavor,
        source_plain = isTRUE(session$sourcePlain),
        source_exact = isTRUE(session$sourceExact)
      )
    )
  }

  }, envir = envir)
}
