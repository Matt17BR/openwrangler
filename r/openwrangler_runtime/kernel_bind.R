# Transform step binding attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_bind_attach <- function(envir) {
  evalq({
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

  }, envir = envir)
}
