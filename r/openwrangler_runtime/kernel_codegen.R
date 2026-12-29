# Readable R cleaning-plan code generation attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_codegen_attach <- function(envir) {
  evalq({
  round_integer64_code_helper_lines <- function() {
    c(
      "  .ow_round_integer64 <- function(.ow_values, .ow_digits) {",
      "    loadNamespace(\"bit64\")",
      "    if (.ow_digits >= 0) return(.ow_values)",
      "    .ow_places <- -.ow_digits",
      "    .ow_present <- !is.na(.ow_values)",
      "    if (!any(.ow_present)) return(.ow_values)",
      "    .ow_zero <- bit64::as.integer64(0L)",
      "    .ow_magnitude <- abs(.ow_values[.ow_present])",
      "    if (.ow_places > 19) {",
      "      .ow_rounded <- rep(.ow_zero, length(.ow_magnitude))",
      "    } else if (.ow_places == 19) {",
      "      .ow_half <- bit64::as.integer64(\"5000000000000000000\")",
      "      if (any(.ow_magnitude > .ow_half)) stop(\"Open Wrangler Round would produce a value outside the integer64 range\", call. = FALSE)",
      "      .ow_rounded <- rep(.ow_zero, length(.ow_magnitude))",
      "    } else {",
      "      .ow_unit <- bit64::as.integer64(paste0(\"1\", strrep(\"0\", as.integer(.ow_places))))",
      "      .ow_quotient <- .ow_magnitude %/% .ow_unit",
      "      .ow_remainder <- .ow_magnitude %% .ow_unit",
      "      .ow_half <- .ow_unit %/% bit64::as.integer64(2L)",
      "      .ow_round_up <- .ow_remainder > .ow_half | (.ow_remainder == .ow_half & .ow_quotient %% bit64::as.integer64(2L) == bit64::as.integer64(1L))",
      "      .ow_maximum_quotient <- bit64::as.integer64(\"9223372036854775807\") %/% .ow_unit",
      "      if (any(.ow_round_up & .ow_quotient >= .ow_maximum_quotient)) stop(\"Open Wrangler Round would produce a value outside the integer64 range\", call. = FALSE)",
      "      .ow_quotient[.ow_round_up] <- .ow_quotient[.ow_round_up] + bit64::as.integer64(1L)",
      "      .ow_rounded <- .ow_quotient * .ow_unit",
      "    }",
      "    .ow_rounded[.ow_values[.ow_present] < .ow_zero] <- -.ow_rounded[.ow_values[.ow_present] < .ow_zero]",
      "    if (anyNA(.ow_rounded)) stop(\"Open Wrangler Round would produce a value outside the integer64 range\", call. = FALSE)",
      "    .ow_result_values <- .ow_values",
      "    .ow_result_values[.ow_present] <- .ow_rounded",
      "    .ow_result_values",
      "  }"
    )
  }

  min_max_scale_code_helper_lines <- function(is_integer64 = FALSE) {
    if (isTRUE(is_integer64)) {
      return(c(
        "  .ow_min_max_scale <- function(.ow_values) {",
        "    if (inherits(.ow_values, \"integer64\")) {",
        "      loadNamespace(\"bit64\")",
        "      .ow_present <- !is.na(.ow_values)",
        "      .ow_scaled <- rep.int(NA_real_, length(.ow_values))",
        "      if (!any(.ow_present)) return(.ow_scaled)",
        "      .ow_present_values <- .ow_values[.ow_present]",
        "      .ow_minimum <- min(.ow_present_values)",
        "      .ow_maximum <- max(.ow_present_values)",
        "      if (isTRUE(.ow_minimum == .ow_maximum)) {",
        "        .ow_scaled[.ow_present] <- 0",
        "        return(.ow_scaled)",
        "      }",
        "      .ow_limb_base_double <- 4294967296",
        "      .ow_limb_base <- bit64::as.integer64(\"4294967296\")",
        "      .ow_quotients <- .ow_present_values %/% .ow_limb_base",
        "      .ow_remainders <- .ow_present_values %% .ow_limb_base",
        "      .ow_minimum_quotient <- .ow_minimum %/% .ow_limb_base",
        "      .ow_minimum_remainder <- .ow_minimum %% .ow_limb_base",
        "      .ow_maximum_quotient <- .ow_maximum %/% .ow_limb_base",
        "      .ow_maximum_remainder <- .ow_maximum %% .ow_limb_base",
        "      .ow_deltas <- (as.double(.ow_quotients) - as.double(.ow_minimum_quotient)) * .ow_limb_base_double + (as.double(.ow_remainders) - as.double(.ow_minimum_remainder))",
        "      .ow_span <- (as.double(.ow_maximum_quotient) - as.double(.ow_minimum_quotient)) * .ow_limb_base_double + (as.double(.ow_maximum_remainder) - as.double(.ow_minimum_remainder))",
        "      if (!is.finite(.ow_span) || .ow_span <= 0) stop(\"integer64 min-max scaling produced an invalid range\", call. = FALSE)",
        "      .ow_present_scaled <- pmin(1, pmax(0, .ow_deltas / .ow_span))",
        "      .ow_present_scaled[.ow_present_values == .ow_minimum] <- 0",
        "      .ow_present_scaled[.ow_present_values == .ow_maximum] <- 1",
        "      .ow_scaled[.ow_present] <- .ow_present_scaled",
        "      return(.ow_scaled)",
        "    }",
        "    .ow_numeric_input <- suppressWarnings(as.double(.ow_values))",
        "    .ow_numeric_finite <- is.finite(.ow_numeric_input)",
        "    .ow_scaled <- rep.int(NA_real_, length(.ow_numeric_input))",
        "    if (!any(.ow_numeric_finite)) return(.ow_scaled)",
        "    .ow_numeric_present <- .ow_numeric_input[.ow_numeric_finite]",
        "    .ow_numeric_minimum <- min(.ow_numeric_present)",
        "    .ow_numeric_maximum <- max(.ow_numeric_present)",
        "    if (.ow_numeric_maximum == .ow_numeric_minimum) {",
        "      .ow_scaled[.ow_numeric_finite] <- 0",
        "    } else {",
        "      .ow_numeric_span <- .ow_numeric_maximum - .ow_numeric_minimum",
        "      .ow_scaled[.ow_numeric_finite] <- if (is.finite(.ow_numeric_span)) (.ow_numeric_present - .ow_numeric_minimum) / .ow_numeric_span else (.ow_numeric_present / 2 - .ow_numeric_minimum / 2) / (.ow_numeric_maximum / 2 - .ow_numeric_minimum / 2)",
        "    }",
        "    .ow_scaled[!is.finite(.ow_scaled)] <- NA_real_",
        "    .ow_scaled",
        "  }"
      ))
    }
    c(
      "  .ow_min_max_scale <- function(.ow_values) {",
      "    .ow_x <- suppressWarnings(as.double(.ow_values))",
      "    .ow_ok <- is.finite(.ow_x)",
      "    .ow_scaled <- rep.int(NA_real_, length(.ow_x))",
      "    if (!any(.ow_ok)) return(.ow_scaled)",
      "    .ow_lo <- min(.ow_x[.ow_ok]); .ow_hi <- max(.ow_x[.ow_ok])",
      "    .ow_scaled[.ow_ok] <- if (.ow_hi == .ow_lo) 0 else if (is.finite(.ow_hi - .ow_lo)) (.ow_x[.ow_ok] - .ow_lo) / (.ow_hi - .ow_lo) else (.ow_x[.ow_ok] / 2 - .ow_lo / 2) / (.ow_hi / 2 - .ow_lo / 2)",
      "    .ow_scaled[!is.finite(.ow_scaled)] <- NA_real_",
      "    .ow_scaled",
      "  }"
    )
  }

  cast_code_helper_lines <- function(frame_contract) {
    c(
      paste0("  .ow_format_iso_datetime <- ", paste(deparse(frame_contract$format_iso_datetime, width.cutoff = 500L), collapse = "\n")),
      "  .ow_cast_kind <- function(.ow_value) {",
      "    if (inherits(.ow_value, \"clock_time_point\")) return(\"clock\")",
      "    if (is.factor(.ow_value)) return(\"factor\")",
      "    if (inherits(.ow_value, \"integer64\")) return(\"integer64\")",
      "    if (inherits(.ow_value, \"POSIXct\")) return(\"POSIXct\")",
      "    if (inherits(.ow_value, \"Date\")) return(\"Date\")",
      "    if (inherits(.ow_value, \"difftime\")) return(\"difftime\")",
      "    if (is.logical(.ow_value)) return(\"logical\")",
      "    if (is.integer(.ow_value)) return(\"integer\")",
      "    if (is.double(.ow_value)) return(\"double\")",
      "    if (is.character(.ow_value)) return(\"character\")",
      "    stop(\"Open Wrangler Cast received an unsupported R column type\", call. = FALSE)",
      "  }",
      "  .ow_cast_trimmed_text <- function(.ow_value) trimws(.ow_value, whitespace = \"[ \\t\\r\\n]\")",
      "  .ow_cast_utf8 <- function(.ow_value) {",
      "    vapply(seq_along(.ow_value), function(.ow_index) {",
      "      .ow_text <- .ow_value[[.ow_index]]",
      "      if (is.na(.ow_text)) return(NA_character_)",
      "      if (identical(Encoding(.ow_text), \"bytes\")) stop(\"Open Wrangler Cast requires valid UTF-8 text\", call. = FALSE)",
      "      .ow_encoding <- Encoding(.ow_text)",
      "      .ow_from <- if (identical(.ow_encoding, \"latin1\")) \"latin1\" else \"UTF-8\"",
      "      .ow_utf8 <- iconv(.ow_text, from = .ow_from, to = \"UTF-8\", sub = NA_character_)",
      "      if (is.na(.ow_utf8) || nchar(.ow_utf8, type = \"bytes\") > 8192L) stop(\"Open Wrangler Cast requires bounded valid UTF-8 text\", call. = FALSE)",
      "      .ow_utf8",
      "    }, character(1L), USE.NAMES = FALSE)",
      "  }",
      "  .ow_cast_double_text <- function(.ow_value) {",
      "    vapply(seq_along(.ow_value), function(.ow_index) {",
      "      .ow_number <- .ow_value[[.ow_index]]",
      "      if (is.na(.ow_number) && !is.nan(.ow_number)) return(NA_character_)",
      "      sprintf(\"%.17g\", .ow_number)",
      "    }, character(1L), USE.NAMES = FALSE)",
      "  }",
      "  .ow_cast_canonical_dates <- function(.ow_value) {",
      "    .ow_result <- .ow_value",
      "    .ow_present <- !is.na(.ow_result)",
      "    if (!any(.ow_present)) return(.ow_result)",
      "    .ow_rendered <- format(.ow_result[.ow_present], format = \"%Y-%m-%d\")",
      "    .ow_short <- which(grepl(\"^[0-9]{1,3}-\", .ow_rendered))",
      "    .ow_rendered[.ow_short] <- paste0(strrep(\"0\", 5L - regexpr(\"-\", .ow_rendered[.ow_short], fixed = TRUE)), .ow_rendered[.ow_short])",
      "    .ow_canonical <- grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}$\", .ow_rendered) & !startsWith(.ow_rendered, \"0000-\")",
      "    if (any(.ow_canonical)) {",
      "      .ow_reparsed <- suppressWarnings(as.Date(.ow_rendered[.ow_canonical], format = \"%Y-%m-%d\"))",
      "      .ow_canonical[.ow_canonical] <- !is.na(.ow_reparsed) & .ow_reparsed == .ow_result[.ow_present][.ow_canonical]",
      "    }",
      "    .ow_result[which(.ow_present)[!.ow_canonical]] <- as.Date(NA_character_)",
      "    .ow_result",
      "  }",
      "  .ow_cast_canonical_datetimes <- function(.ow_value) {",
      "    .ow_result <- .ow_value",
      "    .ow_present <- !is.na(.ow_result)",
      "    if (!any(.ow_present)) return(.ow_result)",
      "    .ow_rendered <- format(.ow_result[.ow_present], tz = \"UTC\", format = \"%Y-%m-%dT%H:%M:%OS6\", usetz = FALSE)",
      "    .ow_short <- which(grepl(\"^[0-9]{1,3}-\", .ow_rendered))",
      "    .ow_rendered[.ow_short] <- paste0(strrep(\"0\", 5L - regexpr(\"-\", .ow_rendered[.ow_short], fixed = TRUE)), .ow_rendered[.ow_short])",
      "    .ow_canonical <- grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\\\.[0-9]{6}$\", .ow_rendered) & !startsWith(.ow_rendered, \"0000-\")",
      "    .ow_result[which(.ow_present)[!.ow_canonical]] <- as.POSIXct(NA_real_, origin = \"1970-01-01\", tz = \"UTC\")",
      "    .ow_result",
      "  }",
      "  .ow_cast_date_text <- function(.ow_value) {",
      "    .ow_output <- as.Date(rep(NA_character_, length(.ow_value)))",
      "    .ow_valid <- !is.na(.ow_value) & grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}$\", .ow_value)",
      "    .ow_output[.ow_valid] <- suppressWarnings(as.Date(.ow_value[.ow_valid], format = \"%Y-%m-%d\"))",
      "    .ow_cast_canonical_dates(.ow_output)",
      "  }",
      "  .ow_cast_datetime_text <- function(.ow_value) {",
      "    .ow_output <- as.POSIXct(rep(NA_real_, length(.ow_value)), origin = \"1970-01-01\", tz = \"UTC\")",
      "    .ow_date <- !is.na(.ow_value) & grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}$\", .ow_value)",
      "    .ow_datetime <- !is.na(.ow_value) & grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\\\\.[0-9]{1,6})?Z?$\", .ow_value)",
      "    .ow_output[.ow_date] <- suppressWarnings(as.POSIXct(.ow_value[.ow_date], format = \"%Y-%m-%d\", tz = \"UTC\"))",
      "    .ow_normalized <- sub(\"Z$\", \"\", gsub(\" \", \"T\", .ow_value[.ow_datetime], fixed = TRUE))",
      "    .ow_parsed <- suppressWarnings(strptime(.ow_normalized, format = \"%Y-%m-%dT%H:%M:%OS\", tz = \"UTC\"))",
      "    .ow_output[.ow_datetime] <- as.POSIXct(.ow_parsed, tz = \"UTC\")",
      "    .ow_cast_canonical_datetimes(.ow_output)",
      "  }",
      "  .ow_cast_values <- function(.ow_value, .ow_target, .ow_input_format = NULL) {",
      "    .ow_kind <- .ow_cast_kind(.ow_value)",
      "    if (!is.null(.ow_input_format)) {",
      "      if (!identical(.ow_target, \"datetime\") || !identical(.ow_kind, \"character\")) stop(\"castColumn inputFormat requires a character source column and Datetime target\", call. = FALSE)",
      "      .ow_dates <- .ow_cast_fixed_date_text(.ow_cast_utf8(.ow_value), .ow_input_format)",
      "      return(.ow_cast_canonical_datetimes(as.POSIXct(.ow_dates, tz = \"UTC\")))",
      "    }",
      "    .ow_numbers <- c(\"logical\", \"integer\", \"integer64\", \"double\", \"character\", \"factor\")",
      "    .ow_calendar <- c(\"character\", \"factor\", \"Date\", \"POSIXct\", \"clock\")",
      "    .ow_allowed <- switch(.ow_target,",
      "      string = c(union(.ow_numbers, .ow_calendar), \"difftime\"),",
      "      integer = .ow_numbers,",
      "      float = .ow_numbers,",
      "      boolean = .ow_numbers,",
      "      date = .ow_calendar,",
      "      datetime = .ow_calendar,",
      "      stop(\"Open Wrangler Cast received an unsupported target type\", call. = FALSE)",
      "    )",
      "    if (!.ow_kind %in% .ow_allowed) {",
      "      .ow_source_label <- c(logical = \"Boolean\", integer = \"Integer\", integer64 = \"Integer\", double = \"Float\", character = \"Text\", factor = \"Text\", Date = \"Date\", POSIXct = \"Datetime\", clock = \"Datetime\", difftime = \"Duration\")[.ow_kind]",
      "      .ow_target_label <- c(string = \"Text\", integer = \"Integer\", float = \"Float\", boolean = \"Boolean\", date = \"Date\", datetime = \"Datetime\")[[.ow_target]]",
      "      stop(sprintf(\"Convert type cannot turn %s values into %s.\", .ow_source_label, .ow_target_label), call. = FALSE)",
      "    }",
      "    .ow_text <- if (.ow_kind %in% c(\"character\", \"factor\")) .ow_cast_utf8(as.character(.ow_value)) else NULL",
      "    if (identical(.ow_target, \"string\")) {",
      "      if (.ow_kind %in% c(\"character\", \"factor\")) return(.ow_text)",
      "      if (.ow_kind %in% c(\"logical\", \"integer\", \"integer64\")) return(as.character(.ow_value))",
      "      if (identical(.ow_kind, \"double\")) return(.ow_cast_double_text(.ow_value))",
      "      if (identical(.ow_kind, \"Date\")) {",
      "        .ow_dates <- format(.ow_value, \"%Y-%m-%d\")",
      "        .ow_short <- which(grepl(\"^[0-9]{1,3}-\", .ow_dates))",
      "        .ow_dates[.ow_short] <- paste0(strrep(\"0\", 5L - regexpr(\"-\", .ow_dates[.ow_short], fixed = TRUE)), .ow_dates[.ow_short])",
      "        return(.ow_dates)",
      "      }",
      "      if (identical(.ow_kind, \"POSIXct\")) return(.ow_format_iso_datetime(.ow_value, \"UTC\", utc_suffix = TRUE))",
      "      if (identical(.ow_kind, \"difftime\")) {",
      "        .ow_units <- as.character(unclass(attr(.ow_value, \"units\", exact = TRUE)))",
      "        .ow_secs <- as.double(unclass(.ow_value)) * c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)[[.ow_units]]",
      "        if (any(is.finite(.ow_secs) & abs(.ow_secs) >= 2^53)) stop(\"Open Wrangler duration is outside the supported duration range\", call. = FALSE)",
      "        .ow_out <- rep.int(NA_character_, length(.ow_secs))",
      "        .ow_present <- which(is.finite(.ow_secs))",
      "        if (length(.ow_present) == 0L) return(.ow_out)",
      "        .ow_s <- .ow_secs[.ow_present]",
      "        .ow_whole <- floor(.ow_s)",
      "        .ow_ns <- round((.ow_s - .ow_whole) * 1e9)",
      "        .ow_noisy <- which(.ow_ns %% 1000 != 0)",
      "        if (length(.ow_noisy) != 0L) { .ow_us <- round((.ow_s[.ow_noisy] - .ow_whole[.ow_noisy]) * 1e6); .ow_exact <- .ow_whole[.ow_noisy] + .ow_us / 1e6 == .ow_s[.ow_noisy]; .ow_ns[.ow_noisy[.ow_exact]] <- .ow_us[.ow_exact] * 1000 }",
      "        .ow_carry <- which(.ow_ns == 1e9); .ow_whole[.ow_carry] <- .ow_whole[.ow_carry] + 1; .ow_ns[.ow_carry] <- 0",
      "        .ow_days <- floor(.ow_whole / 86400); .ow_clock <- .ow_whole - .ow_days * 86400",
      "        .ow_clock_text <- sprintf(\"%.0f:%02.0f:%02.0f\", .ow_clock %/% 3600, .ow_clock %/% 60 %% 60, .ow_clock %% 60)",
      "        .ow_day_text <- ifelse(.ow_days == 0, \"\", sprintf(\"%.0f %s, \", .ow_days, ifelse(abs(.ow_days) == 1, \"day\", \"days\")))",
      "        .ow_frac <- character(length(.ow_s))",
      "        .ow_micro <- which(.ow_ns != 0 & .ow_ns %% 1000 == 0); .ow_nano <- which(.ow_ns %% 1000 != 0)",
      "        if (length(.ow_micro) != 0L) .ow_frac[.ow_micro] <- sprintf(\".%06d\", as.integer(.ow_ns[.ow_micro] / 1000))",
      "        if (length(.ow_nano) != 0L) .ow_frac[.ow_nano] <- sprintf(\".%09d\", as.integer(.ow_ns[.ow_nano]))",
      "        .ow_out[.ow_present] <- paste0(.ow_day_text, .ow_clock_text, .ow_frac)",
      "        return(.ow_out)",
      "      }",
      "      return(.ow_clock_helpers$clock_display(.ow_value))",
      "    }",
      "    if (identical(.ow_target, \"integer\")) {",
      "      if (identical(.ow_kind, \"integer64\")) return(.ow_value)",
      "      if (identical(.ow_kind, \"integer\")) return(.ow_value)",
      "      if (identical(.ow_kind, \"logical\")) return(as.integer(.ow_value))",
      "      if (.ow_kind %in% c(\"character\", \"factor\")) {",
      "        .ow_text <- .ow_cast_trimmed_text(.ow_text)",
      "        .ow_result <- rep.int(NA_integer_, length(.ow_text))",
      "        .ow_valid <- grepl(\"^[+-]?[0-9]+\\\\z\", .ow_text, perl = TRUE)",
      "        .ow_result[.ow_valid] <- suppressWarnings(as.integer(.ow_text[.ow_valid]))",
      "        return(.ow_result)",
      "      }",
      "      return(suppressWarnings(as.integer(.ow_value)))",
      "    }",
      "    .ow_number <- if (identical(.ow_kind, \"integer64\")) suppressWarnings(bit64::as.double.integer64(.ow_value)) else NULL",
      "    if (identical(.ow_target, \"float\")) {",
      "      if (.ow_kind %in% c(\"character\", \"factor\")) {",
      "        .ow_text <- .ow_cast_trimmed_text(.ow_text)",
      "        .ow_result <- rep.int(NA_real_, length(.ow_text))",
      "        .ow_valid <- grepl(\"^[+-]?(?:[0-9]+\\\\.?[0-9]*|\\\\.[0-9]+)(?:[eE][+-]?[0-9]+)?\\\\z\", .ow_text, perl = TRUE)",
      "        .ow_result[.ow_valid] <- as.double(.ow_text[.ow_valid])",
      "        .ow_result[!is.finite(.ow_result)] <- NA_real_",
      "        return(.ow_result)",
      "      }",
      "      if (!is.null(.ow_number)) return(.ow_number)",
      "      return(as.double(.ow_value))",
      "    }",
      "    if (identical(.ow_target, \"boolean\")) {",
      "      if (.ow_kind %in% c(\"character\", \"factor\")) {",
      "        .ow_text <- .ow_cast_trimmed_text(.ow_text)",
      "        .ow_result <- rep.int(NA, length(.ow_text))",
      "        .ow_result[grepl(\"^[Tt][Rr][Uu][Ee]\\\\z\", .ow_text, perl = TRUE)] <- TRUE",
      "        .ow_result[grepl(\"^[Ff][Aa][Ll][Ss][Ee]\\\\z\", .ow_text, perl = TRUE)] <- FALSE",
      "        return(.ow_result)",
      "      }",
      "      if (!is.null(.ow_number)) return(as.logical(.ow_number))",
      "      return(as.logical(.ow_value))",
      "    }",
      "    if (identical(.ow_target, \"date\")) {",
      "      if (identical(.ow_kind, \"Date\")) return(.ow_cast_canonical_dates(.ow_value))",
      "      if (identical(.ow_kind, \"POSIXct\")) return(.ow_cast_canonical_dates(as.Date(.ow_value, tz = \"UTC\")))",
      "      if (identical(.ow_kind, \"clock\")) return(.ow_cast_canonical_dates(clock::as_date(.ow_value)))",
      "      return(.ow_cast_date_text(.ow_text))",
      "    }",
      "    if (identical(.ow_kind, \"clock\")) return(.ow_value)",
      "    if (identical(.ow_kind, \"POSIXct\")) return(.ow_cast_canonical_datetimes(structure(as.double(.ow_value), class = c(\"POSIXct\", \"POSIXt\"), tzone = \"UTC\")))",
      "    if (identical(.ow_kind, \"Date\")) return(.ow_cast_canonical_datetimes(as.POSIXct(.ow_cast_canonical_dates(.ow_value), tz = \"UTC\")))",
      "    .ow_cast_datetime_text(.ow_text)",
      "  }"
    )
  }

  r_fill_replacement <- function(replacement, semantic_kind) {
    if (replacement$kind %in% c("fallbackColumns", "directional", "groupedStatistic", "linearInterpolation")) {
      abort("runtime_error", "Generated R code received a non-scalar replacement through the scalar fill path")
    }
    if (replacement$kind %in% c("mean", "median", "mostFrequent")) {
      return(sprintf("list(kind = %s)", r_string(replacement$kind)))
    }
    value <- if (identical(replacement$kind, "boolean")) {
      if (isTRUE(replacement$value)) "TRUE" else "FALSE"
    } else if (identical(semantic_kind, "double") && replacement$kind %in% c("integer", "float")) {
      r_number(replacement$value)
    } else {
      r_string(replacement$value)
    }
    sprintf("list(kind = %s, value = %s)", r_string(replacement$kind), value)
  }

  fill_missing_code_helper_lines <- function(replacement_kinds, fill_directional_values, interpolate_subnormal_units) {
    c(
      if ("directional" %in% replacement_kinds) {
        directional_lines <- deparse(fill_directional_values, width.cutoff = 500L)
        directional_lines[[1L]] <- paste0(".ow_fill_directional <- ", directional_lines[[1L]])
        paste0("  ", directional_lines)
      },
      if ("linearInterpolation" %in% replacement_kinds) {
        subnormal_lines <- deparse(interpolate_subnormal_units, width.cutoff = 500L)
        subnormal_lines[[1L]] <- paste0(".ow_fill_subnormal_units <- ", subnormal_lines[[1L]])
        c(
          paste0("  ", subnormal_lines),
          "  .ow_fill_linear <- function(.ow_values, .ow_coordinate, .ow_max_gap = NULL) {",
          "    if (!is.null(.ow_max_gap) && (length(.ow_max_gap) != 1L || !is.numeric(.ow_max_gap) || is.na(.ow_max_gap) || !is.finite(.ow_max_gap) || .ow_max_gap < 1 || .ow_max_gap > 1000000 || .ow_max_gap != floor(.ow_max_gap))) stop(\"Open Wrangler received an invalid maximum gap\", call. = FALSE)",
          "    .ow_coordinate_values <- if (inherits(.ow_coordinate, \"clock_time_point\")) .ow_clock_helpers$clock_offsets(.ow_coordinate) else as.double(.ow_coordinate)",
          "    if (anyNA(.ow_coordinate_values) || any(!is.finite(.ow_coordinate_values))) stop(\"Every interpolation coordinate must be present and finite\", call. = FALSE)",
          "    if (base::anyDuplicated.default(.ow_coordinate_values)) stop(\"Interpolation coordinates must be unique\", call. = FALSE)",
          "    .ow_rows <- if (identical(.ow_library, \"base\")) order(.ow_coordinate_values, method = \"radix\") else .ow_library_helpers$library_order(list(.ow_coordinate_values), 1L, .ow_library)",
          "    .ow_result_values <- .ow_values",
          "    .ow_ordered_values <- .ow_result_values[.ow_rows]",
          "    .ow_missing <- is.na(.ow_ordered_values)",
          "    if (length(.ow_missing) == 0L || !any(.ow_missing)) return(.ow_result_values)",
          "    .ow_runs <- rle(.ow_missing)",
          "    .ow_run_ends <- cumsum(.ow_runs$lengths)",
          "    .ow_run_starts <- .ow_run_ends - .ow_runs$lengths + 1L",
          "    for (.ow_run_index in which(.ow_runs$values)) {",
          "      .ow_run_length <- .ow_runs$lengths[[.ow_run_index]]",
          "      if (!is.null(.ow_max_gap) && .ow_run_length > .ow_max_gap) next",
          "      .ow_start <- .ow_run_starts[[.ow_run_index]]; .ow_end <- .ow_run_ends[[.ow_run_index]]",
          "      .ow_left <- .ow_start - 1L; .ow_right <- .ow_end + 1L",
          "      if (.ow_left < 1L || .ow_right > length(.ow_rows)) next",
          "      .ow_left_value <- .ow_ordered_values[[.ow_left]]; .ow_right_value <- .ow_ordered_values[[.ow_right]]",
          "      if (!is.finite(.ow_left_value) || !is.finite(.ow_right_value)) next",
          "      .ow_subnormal_gap <- abs(.ow_left_value) < .Machine$double.xmin && abs(.ow_right_value) < .Machine$double.xmin && .ow_left_value != .ow_right_value",
          "      if (.ow_subnormal_gap) { .ow_subnormal_unit <- .Machine$double.xmin * .Machine$double.eps; .ow_subnormal_anchor <- .ow_left_value / .ow_subnormal_unit; .ow_subnormal_difference <- .ow_right_value / .ow_subnormal_unit - .ow_subnormal_anchor }",
          "      .ow_left_coordinate <- .ow_coordinate_values[[.ow_rows[[.ow_left]]]]; .ow_right_coordinate <- .ow_coordinate_values[[.ow_rows[[.ow_right]]]]",
          "      .ow_coordinate_width <- .ow_right_coordinate - .ow_left_coordinate",
          "      .ow_scaled <- !is.finite(.ow_coordinate_width)",
          "      if (.ow_scaled) { .ow_coordinate_scale <- max(abs(.ow_left_coordinate), abs(.ow_right_coordinate)); .ow_scaled_left <- .ow_left_coordinate / .ow_coordinate_scale; .ow_coordinate_width <- .ow_right_coordinate / .ow_coordinate_scale - .ow_scaled_left }",
          "      if (!is.finite(.ow_coordinate_width) || .ow_coordinate_width <= 0) stop(\"Interpolation coordinates cannot be represented safely\", call. = FALSE)",
          "      for (.ow_index in .ow_start:.ow_end) {",
          "        .ow_coordinate_value <- .ow_coordinate_values[[.ow_rows[[.ow_index]]]]",
          "        .ow_weight <- if (.ow_scaled) (.ow_coordinate_value / .ow_coordinate_scale - .ow_scaled_left) / .ow_coordinate_width else (.ow_coordinate_value - .ow_left_coordinate) / .ow_coordinate_width",
          "        if (!is.finite(.ow_weight) || .ow_weight <= 0 || .ow_weight >= 1) stop(\"Interpolation coordinates cannot be represented safely\", call. = FALSE)",
          "        .ow_interpolated <- if (.ow_weight == 0.5) .ow_safe_float_midpoint(.ow_left_value, .ow_right_value) else if (.ow_subnormal_gap) .ow_fill_subnormal_units(.ow_subnormal_anchor, .ow_subnormal_difference, .ow_weight, .ow_subnormal_unit) else if (sign(.ow_left_value) == sign(.ow_right_value)) .ow_left_value + (.ow_right_value - .ow_left_value) * .ow_weight else .ow_left_value * (1 - .ow_weight) + .ow_right_value * .ow_weight",
          "        if (!is.finite(.ow_interpolated)) stop(\"Linear interpolation produced a non-finite value\", call. = FALSE)",
          "        .ow_result_values[[.ow_rows[[.ow_index]]]] <- .ow_interpolated",
          "      }",
          "    }",
          "    .ow_result_values",
          "  }"
        )
      },
      if ("groupedStatistic" %in% replacement_kinds) c(
        "  .ow_fill_grouped <- function(.ow_values, .ow_rows, .ow_keys, .ow_semantic_kind, .ow_statistic) {",
        "    if (!.ow_statistic %in% c(\"mean\", \"median\", \"mostFrequent\")) stop(\"Open Wrangler received an invalid grouped statistic\", call. = FALSE)",
        "    .ow_result_values <- .ow_values",
        "    .ow_count <- length(.ow_rows)",
        "    if (.ow_count == 0L || !anyNA(.ow_result_values)) return(.ow_result_values)",
        "    .ow_evaluate_group <- function(.ow_group_rows) {",
        "      .ow_missing_rows <- .ow_group_rows[is.na(.ow_result_values[.ow_group_rows])]",
        "      if (length(.ow_missing_rows) == 0L) return(invisible(NULL))",
        "      .ow_present <- .ow_result_values[.ow_group_rows[!is.na(.ow_result_values[.ow_group_rows])]]",
        "      if (length(.ow_present) == 0L) return(invisible(NULL))",
        "      .ow_fill <- NULL",
        "      if (.ow_statistic == \"mean\") {",
        "        .ow_positive_infinity <- any(is.infinite(.ow_present) & .ow_present > 0); .ow_negative_infinity <- any(is.infinite(.ow_present) & .ow_present < 0)",
        "        if (.ow_positive_infinity && .ow_negative_infinity) return(invisible(NULL))",
        "        if (.ow_positive_infinity) { .ow_fill <- Inf } else if (.ow_negative_infinity) { .ow_fill <- -Inf } else {",
        "          .ow_fill <- exact_binary64_mean(.ow_present)",
        "        }",
        "      } else if (.ow_statistic == \"median\") {",
        "        .ow_ordered <- sort(.ow_present); .ow_present_count <- length(.ow_ordered)",
        "        .ow_lower <- .ow_ordered[[(.ow_present_count + 1L) %/% 2L]]; .ow_upper <- .ow_ordered[[(.ow_present_count + 2L) %/% 2L]]",
        "        if (.ow_semantic_kind == \"integer64\") {",
        "          if (.ow_present_count %% 2L == 1L) { .ow_fill <- .ow_lower } else {",
        "            .ow_zero <- bit64::as.integer64(0L); .ow_two <- bit64::as.integer64(2L)",
        "            if ((.ow_lower < .ow_zero && .ow_upper < .ow_zero) || (.ow_lower >= .ow_zero && .ow_upper >= .ow_zero)) {",
        "              .ow_difference <- .ow_upper - .ow_lower",
        "              if (as.character(.ow_difference %% .ow_two) != \"0\") stop(\"Open Wrangler grouped integer64 median is not an integer\", call. = FALSE)",
        "              .ow_fill <- .ow_lower + .ow_difference %/% .ow_two",
        "            } else {",
        "              .ow_total <- .ow_lower + .ow_upper",
        "              if (as.character(.ow_total %% .ow_two) != \"0\") stop(\"Open Wrangler grouped integer64 median is not an integer\", call. = FALSE)",
        "              .ow_fill <- .ow_total %/% .ow_two",
        "            }",
        "            if (is.na(.ow_fill)) stop(\"Open Wrangler grouped integer64 median is outside the supported range\", call. = FALSE)",
        "          }",
        "        } else {",
        "          .ow_fill <- if (.ow_present_count %% 2L == 1L) {",
        "            .ow_lower",
        "          } else if (.ow_semantic_kind == \"double\") {",
        "            .ow_safe_float_midpoint(.ow_lower, .ow_upper)",
        "          } else {",
        "            .ow_lower / 2 + .ow_upper / 2",
        "          }",
        "          if (is.nan(.ow_fill)) return(invisible(NULL))",
        "          if (.ow_semantic_kind == \"integer\") {",
        "            if (!is.finite(.ow_fill) || .ow_fill != floor(.ow_fill)) stop(\"Open Wrangler grouped integer median is not an integer\", call. = FALSE)",
        "            .ow_fill <- as.integer(.ow_fill)",
        "            if (is.na(.ow_fill)) stop(\"Open Wrangler grouped integer median is outside the R integer range\", call. = FALSE)",
        "          }",
        "        }",
        "      } else {",
        "        .ow_candidates <- unique(.ow_present); .ow_counts <- tabulate(match(.ow_present, .ow_candidates), nbins = length(.ow_candidates))",
        "        .ow_winners <- which(.ow_counts == max(.ow_counts))",
        "        if (length(.ow_winners) != 1L) return(invisible(NULL))",
        "        .ow_fill <- .ow_candidates[[.ow_winners[[1L]]]]",
        "      }",
        "      .ow_result_values[.ow_missing_rows] <<- .ow_fill",
        "    }",
        "    if (identical(.ow_library, \"base\")) {",
        "      .ow_same_group <- rep(TRUE, max(0L, .ow_count - 1L))",
        "      if (.ow_count > 1L) {",
        "        .ow_left_rows <- .ow_rows[-.ow_count]; .ow_right_rows <- .ow_rows[-1L]",
        "        for (.ow_key in .ow_keys) {",
        "          .ow_left <- .ow_key[.ow_left_rows]; .ow_right <- .ow_key[.ow_right_rows]",
        "          .ow_left_missing <- is.na(.ow_left); .ow_right_missing <- is.na(.ow_right)",
        "          .ow_equal <- (.ow_left_missing & .ow_right_missing) | (!.ow_left_missing & !.ow_right_missing & .ow_left == .ow_right)",
        "          .ow_equal[is.na(.ow_equal)] <- FALSE",
        "          .ow_same_group <- .ow_same_group & .ow_equal",
        "        }",
        "      }",
        "      .ow_starts <- c(1L, which(!.ow_same_group) + 1L); .ow_ends <- c(.ow_starts[-1L] - 1L, .ow_count)",
        "      for (.ow_group_index in seq_along(.ow_starts)) .ow_evaluate_group(.ow_rows[.ow_starts[[.ow_group_index]]:.ow_ends[[.ow_group_index]]])",
        "    } else {",
        "      .ow_library_helpers$library_group_apply(.ow_keys, .ow_library, .ow_evaluate_group, .ow_exact_integer64_text)",
        "    }",
        "    .ow_result_values",
        "  }"
      ),
      if (any(!replacement_kinds %in% c(
        "fallbackColumns", "directional", "groupedStatistic", "linearInterpolation"
      ))) c(
        "  .ow_fill_datetime <- function(.ow_text, .ow_timezone) {",
        "    .ow_match <- regexec(\"^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(\\\\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:?[0-9]{2})?\\\\z\", .ow_text, perl = TRUE)",
        "    .ow_parts <- regmatches(.ow_text, .ow_match)[[1L]]",
        "    if (length(.ow_parts) == 0L || substring(.ow_parts[[2L]], 1L, 4L) == \"0000\") stop(\"Open Wrangler expected a valid ISO datetime\", call. = FALSE)",
        "    .ow_hours <- as.integer(.ow_parts[[3L]]); .ow_minutes <- as.integer(.ow_parts[[4L]])",
        "    .ow_seconds <- if (.ow_parts[[5L]] == \"\") 0L else as.integer(.ow_parts[[5L]])",
        "    .ow_zone <- .ow_parts[[7L]]",
        "    if (.ow_hours > 23L || .ow_minutes > 59L || .ow_seconds > 59L) stop(\"Open Wrangler expected a valid ISO datetime\", call. = FALSE)",
        "    .ow_has_zone <- .ow_zone != \"\"",
        "    if (.ow_has_zone && .ow_zone != \"Z\") {",
        "      .ow_zone_digits <- gsub(\":\", \"\", substring(.ow_zone, 2L), fixed = TRUE)",
        "      if (as.integer(substring(.ow_zone_digits, 1L, 2L)) > 23L || as.integer(substring(.ow_zone_digits, 3L, 4L)) > 59L) stop(\"Open Wrangler expected a valid ISO datetime\", call. = FALSE)",
        "    }",
        "    .ow_parse_timezone <- if (.ow_has_zone) \"UTC\" else .ow_timezone",
        "    if (is.null(.ow_parse_timezone) || .ow_parse_timezone == \"\") .ow_parse_timezone <- \"UTC\"",
        "    .ow_fraction <- .ow_parts[[6L]]",
        "    .ow_normalized_zone <- if (!.ow_has_zone) \"\" else if (.ow_zone == \"Z\") \"+0000\" else gsub(\":\", \"\", .ow_zone, fixed = TRUE)",
        "    .ow_normalized <- sprintf(\"%sT%02d:%02d:%02d%s%s\", .ow_parts[[2L]], .ow_hours, .ow_minutes, .ow_seconds, .ow_fraction, .ow_normalized_zone)",
        "    .ow_format <- if (.ow_has_zone) \"%Y-%m-%dT%H:%M:%OS%z\" else \"%Y-%m-%dT%H:%M:%OS\"",
        "    .ow_parsed <- suppressWarnings(as.POSIXct(strptime(.ow_normalized, format = .ow_format, tz = .ow_parse_timezone)))",
        "    if (length(.ow_parsed) != 1L || is.na(.ow_parsed)) stop(\"Open Wrangler expected a valid ISO datetime\", call. = FALSE)",
        "    if (!.ow_has_zone) {",
        "      .ow_local <- as.POSIXlt(.ow_parsed, tz = .ow_parse_timezone)",
        "      .ow_expected_date <- as.integer(strsplit(.ow_parts[[2L]], \"-\", fixed = TRUE)[[1L]])",
        "      .ow_expected_seconds <- .ow_seconds + if (.ow_fraction == \"\") 0 else as.double(.ow_fraction)",
        "      if (.ow_local$year + 1900L != .ow_expected_date[[1L]] || .ow_local$mon + 1L != .ow_expected_date[[2L]] || .ow_local$mday != .ow_expected_date[[3L]] || .ow_local$hour != .ow_hours || .ow_local$min != .ow_minutes || abs(.ow_local$sec - .ow_expected_seconds) > 1e-6) stop(sprintf(\"Open Wrangler received an invalid local datetime in %s\", .ow_parse_timezone), call. = FALSE)",
        "    }",
        "    as.double(.ow_parsed)",
        "  }",
        "  .ow_fill_values <- function(.ow_values, .ow_semantic_kind, .ow_replacement, .ow_timezone) {",
        "    .ow_missing <- is.na(.ow_values)",
        "    .ow_replacement_kind <- .ow_replacement$kind",
        "    if (.ow_replacement_kind == \"mean\") {",
        "      if (!any(.ow_missing)) return(.ow_values)",
        "      .ow_present <- .ow_values[!.ow_missing]",
        "      if (length(.ow_present) == 0L) stop(\"Open Wrangler cannot calculate a mean without present values\", call. = FALSE)",
        "      .ow_positive_infinity <- any(is.infinite(.ow_present) & .ow_present > 0)",
        "      .ow_negative_infinity <- any(is.infinite(.ow_present) & .ow_present < 0)",
        "      if (.ow_positive_infinity && .ow_negative_infinity) stop(\"Open Wrangler could not calculate a usable numeric mean\", call. = FALSE)",
        "      if (.ow_positive_infinity) {",
        "        .ow_fill <- Inf",
        "      } else if (.ow_negative_infinity) {",
        "        .ow_fill <- -Inf",
        "      } else {",
        "        .ow_fill <- exact_binary64_mean(.ow_present)",
        "      }",
        "    } else if (.ow_replacement_kind == \"median\") {",
        "      if (!any(.ow_missing)) return(.ow_values)",
        "      .ow_present <- .ow_values[!.ow_missing]",
        "      if (length(.ow_present) == 0L) stop(\"Open Wrangler cannot calculate a median without present values\", call. = FALSE)",
        "      if (.ow_semantic_kind == \"integer64\") {",
        "        .ow_ordered <- sort(.ow_present); .ow_count <- length(.ow_ordered)",
        "        .ow_lower <- .ow_ordered[[(.ow_count + 1L) %/% 2L]]; .ow_upper <- .ow_ordered[[(.ow_count + 2L) %/% 2L]]",
        "        if (.ow_count %% 2L == 1L) { .ow_fill <- .ow_lower } else {",
        "          .ow_zero <- bit64::as.integer64(0L); .ow_two <- bit64::as.integer64(2L)",
        "          if ((.ow_lower < .ow_zero && .ow_upper < .ow_zero) || (.ow_lower >= .ow_zero && .ow_upper >= .ow_zero)) {",
        "            .ow_difference <- .ow_upper - .ow_lower",
        "            if (as.character(.ow_difference %% .ow_two) != \"0\") stop(\"Open Wrangler integer64 median is not an integer\", call. = FALSE)",
        "            .ow_fill <- .ow_lower + .ow_difference %/% .ow_two",
        "          } else {",
        "            .ow_total <- .ow_lower + .ow_upper",
        "            if (as.character(.ow_total %% .ow_two) != \"0\") stop(\"Open Wrangler integer64 median is not an integer\", call. = FALSE)",
        "            .ow_fill <- .ow_total %/% .ow_two",
        "          }",
        "          if (is.na(.ow_fill)) stop(\"Open Wrangler integer64 median is outside the supported range\", call. = FALSE)",
        "        }",
        "      } else {",
        "        .ow_ordered <- sort(.ow_present); .ow_count <- length(.ow_ordered)",
        "        .ow_lower <- .ow_ordered[[(.ow_count + 1L) %/% 2L]]; .ow_upper <- .ow_ordered[[(.ow_count + 2L) %/% 2L]]",
        "        .ow_fill <- .ow_safe_float_midpoint(as.double(.ow_lower), as.double(.ow_upper))",
        "        if (is.nan(.ow_fill)) stop(\"Open Wrangler could not calculate a usable numeric median\", call. = FALSE)",
        "        if (.ow_semantic_kind == \"integer\") {",
        "          if (!is.finite(.ow_fill) || .ow_fill != floor(.ow_fill)) stop(\"Open Wrangler integer median is not an integer\", call. = FALSE)",
        "          .ow_fill <- as.integer(.ow_fill)",
        "          if (is.na(.ow_fill)) stop(\"Open Wrangler integer median is outside the R integer range\", call. = FALSE)",
        "        }",
        "      }",
        "    } else if (.ow_replacement_kind == \"mostFrequent\") {",
        "      if (!any(.ow_missing)) return(.ow_values)",
        "      .ow_present <- .ow_values[!.ow_missing]",
        "      if (length(.ow_present) == 0L) stop(\"This column has no non-missing values. Choose a specific value.\", call. = FALSE)",
        "      .ow_candidates <- unique(.ow_present)",
        "      .ow_counts <- tabulate(match(.ow_present, .ow_candidates), nbins = length(.ow_candidates))",
        "      .ow_winners <- which(.ow_counts == max(.ow_counts))",
        "      if (length(.ow_winners) != 1L) stop(sprintf(\"This column has no single most common value: %d values are tied. Choose a specific value.\", length(.ow_winners)), call. = FALSE)",
        "      .ow_fill <- .ow_candidates[[.ow_winners[[1L]]]]",
        "    } else if (.ow_semantic_kind %in% c(\"character\", \"factor\")) {",
        "      .ow_fill <- .ow_replacement$value",
        "      if (!is.character(.ow_fill) || length(.ow_fill) != 1L || is.na(.ow_fill) || Encoding(.ow_fill) == \"bytes\") stop(\"Open Wrangler expected valid replacement text\", call. = FALSE)",
        "      .ow_from <- if (Encoding(.ow_fill) == \"latin1\") \"latin1\" else \"UTF-8\"",
        "      .ow_fill <- iconv(.ow_fill, from = .ow_from, to = \"UTF-8\", sub = NA_character_)",
        "      if (is.na(.ow_fill) || nchar(.ow_fill, type = \"bytes\") > 8192L) stop(\"Open Wrangler replacement text is invalid or too large\", call. = FALSE)",
        "      if (.ow_semantic_kind == \"factor\") {",
        "        if (!any(.ow_missing)) return(.ow_values)",
        "        .ow_levels <- levels(.ow_values); if (!.ow_fill %in% .ow_levels) .ow_levels <- c(.ow_levels, .ow_fill)",
        "        .ow_values <- factor(as.character(.ow_values), levels = .ow_levels, ordered = is.ordered(.ow_values))",
        "      }",
        "    } else if (.ow_semantic_kind == \"integer\") {",
        "      .ow_number <- suppressWarnings(as.double(.ow_replacement$value))",
        "      if (!is.finite(.ow_number) || .ow_number != floor(.ow_number) || .ow_number < -2147483647 || .ow_number > 2147483647) stop(\"Open Wrangler replacement is outside the R integer range\", call. = FALSE)",
        "      .ow_fill <- as.integer(.ow_number)",
        "    } else if (.ow_semantic_kind == \"integer64\") {",
        "      .ow_fill <- suppressWarnings(bit64::as.integer64(.ow_replacement$value))",
        "      if (is.na(.ow_fill)) stop(\"Open Wrangler replacement is outside the integer64 range\", call. = FALSE)",
        "    } else if (.ow_semantic_kind == \"double\") {",
        "      .ow_fill <- suppressWarnings(as.double(.ow_replacement$value))",
        "      if (!is.finite(.ow_fill)) stop(\"Open Wrangler expected a finite numeric replacement\", call. = FALSE)",
        "    } else if (.ow_semantic_kind == \"logical\") {",
        "      .ow_fill <- .ow_replacement$value",
        "      if (!is.logical(.ow_fill) || length(.ow_fill) != 1L || is.na(.ow_fill)) stop(\"Open Wrangler expected a boolean replacement\", call. = FALSE)",
        "    } else if (.ow_semantic_kind == \"date\") {",
        "      .ow_text <- .ow_replacement$value",
        "      if (!grepl(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}\\\\z\", .ow_text, perl = TRUE) || startsWith(.ow_text, \"0000-\")) stop(\"Open Wrangler expected a valid date\", call. = FALSE)",
        "      .ow_fill <- suppressWarnings(as.Date(.ow_text, format = \"%Y-%m-%d\"))",
        "      if (is.na(.ow_fill)) stop(\"Open Wrangler expected a valid date\", call. = FALSE)",
        "    } else if (.ow_semantic_kind == \"datetime\") {",
        "      .ow_fill <- .ow_fill_datetime(.ow_replacement$value, .ow_timezone)",
        "    } else if (.ow_semantic_kind == \"clock_datetime\") {",
        "      .ow_clock_semantics <- list(clock = if (identical(attr(.ow_values, \"clock\", exact = TRUE), 1L)) \"naive\" else \"sys\", precision = c(\"millisecond\", \"microsecond\", \"nanosecond\")[[attr(.ow_values, \"precision\", exact = TRUE) - 7L]])",
        "      .ow_fill <- .ow_clock_helpers$clock_parse_value(.ow_replacement$value, .ow_clock_semantics, \"replacement\")",
        "    } else stop(\"Open Wrangler cannot fill this R column type\", call. = FALSE)",
        "    .ow_values[.ow_missing] <- .ow_fill",
        "    .ow_values",
        "  }"
      ),
      if ("fallbackColumns" %in% replacement_kinds) c(
        "  .ow_fill_from_columns <- function(.ow_values, .ow_semantic_kind, .ow_fallbacks, .ow_fallback_kinds, .ow_factor_limit) {",
        "    if (!is.list(.ow_fallbacks) || length(.ow_fallbacks) == 0L || length(.ow_fallbacks) != length(.ow_fallback_kinds)) stop(\"Open Wrangler received invalid fallback columns\", call. = FALSE)",
        "    if (.ow_semantic_kind == \"factor\") {",
        "      .ow_text <- as.character(.ow_values)",
        "      .ow_levels <- levels(.ow_values)",
        "      for (.ow_index in seq_along(.ow_fallbacks)) {",
        "        .ow_fallback_text <- as.character(.ow_fallbacks[[.ow_index]])",
        "        .ow_use <- is.na(.ow_text) & !is.na(.ow_fallback_text)",
        "        if (!any(.ow_use)) next",
        "        .ow_additions <- unique(.ow_fallback_text[.ow_use])",
        "        .ow_additions <- .ow_additions[!.ow_additions %in% .ow_levels]",
        "        if (length(.ow_levels) + length(.ow_additions) > .ow_factor_limit) stop(\"Open Wrangler factor level limit reached\", call. = FALSE)",
        "        .ow_levels <- c(.ow_levels, .ow_additions)",
        "        .ow_text[.ow_use] <- .ow_fallback_text[.ow_use]",
        "      }",
        "      return(factor(.ow_text, levels = .ow_levels, ordered = is.ordered(.ow_values)))",
        "    }",
        "    .ow_result_values <- .ow_values",
        "    for (.ow_index in seq_along(.ow_fallbacks)) {",
        "      .ow_fallback <- .ow_fallbacks[[.ow_index]]",
        "      .ow_fallback_kind <- .ow_fallback_kinds[[.ow_index]]",
        "      .ow_use <- is.na(.ow_result_values) & !is.na(.ow_fallback)",
        "      if (!any(.ow_use)) next",
        "      .ow_converted <- if (.ow_semantic_kind == \"character\") {",
        "        as.character(.ow_fallback[.ow_use])",
        "      } else if (.ow_semantic_kind == \"integer\" && .ow_fallback_kind == \"integer64\") {",
        "        .ow_selected <- .ow_fallback[.ow_use]",
        "        .ow_minimum <- bit64::as.integer64(\"-2147483647\"); .ow_maximum <- bit64::as.integer64(\"2147483647\")",
        "        if (any(.ow_selected < .ow_minimum | .ow_selected > .ow_maximum)) stop(\"Open Wrangler fallback value is outside the R integer range\", call. = FALSE)",
        "        as.integer(as.character(.ow_selected))",
        "      } else if (.ow_semantic_kind == \"integer64\" && .ow_fallback_kind == \"integer\") {",
        "        bit64::as.integer64(.ow_fallback[.ow_use])",
        "      } else {",
        "        .ow_fallback[.ow_use]",
        "      }",
        "      .ow_result_values[.ow_use] <- .ow_converted",
        "    }",
        "    .ow_result_values",
        "  }"
      )
    )
  }

  generated_categorical_encode <- function(
    .ow_frame,
    .ow_kind,
    .ow_specs,
    .ow_prefix_separator,
    .ow_delimiter,
    .ow_prefix,
    .ow_drop_original,
    .ow_maximum_columns,
    .ow_maximum_name_bytes,
    .ow_maximum_text_bytes,
    .ow_maximum_payload_bytes,
    .ow_character_vector_slot_bytes,
    .ow_metadata_base_bytes,
    .ow_column_fixed_bytes,
    .ow_input_ids,
    .ow_step_id
  ) {
    .ow_utf8_order <- function(.ow_values) {
      if (length(.ow_values) == 0L) return(integer())
      .ow_keys <- vapply(.ow_values, function(.ow_value) {
        paste(sprintf("%02x", as.integer(charToRaw(.ow_value))), collapse = "")
      }, character(1L), USE.NAMES = FALSE)
      order(.ow_keys, seq_along(.ow_keys), method = "radix")
    }
    .ow_utf8 <- function(.ow_values) {
      .ow_values <- base::unclass(.ow_values)
      attributes(.ow_values) <- NULL
      .ow_distinct <- base::unique.default(.ow_values[!is.na(.ow_values)])
      vapply(.ow_distinct, function(.ow_value) {
        if (identical(Encoding(.ow_value), "bytes")) {
          stop("Open Wrangler categorical encoding requires valid UTF-8 text", call. = FALSE)
        }
        .ow_from <- if (identical(Encoding(.ow_value), "latin1")) "latin1" else "UTF-8"
        .ow_converted <- iconv(.ow_value, from = .ow_from, to = "UTF-8", sub = NA_character_)
        if (is.na(.ow_converted) || nchar(.ow_converted, type = "bytes") > .ow_maximum_text_bytes) {
          stop("Open Wrangler categorical encoding requires bounded valid UTF-8 text", call. = FALSE)
        }
        .ow_converted
      }, character(1L), USE.NAMES = FALSE)[match(.ow_values, .ow_distinct)]
    }
    .ow_semantic_scalar <- function(.ow_value) {
      if (base::is.null(.ow_value)) return(NULL)
      if (
        !base::is.character(.ow_value) ||
          base::length(base::unclass(.ow_value)) != 1L
      ) {
        base::stop("Open Wrangler categorical column type or semantics is stale", call. = FALSE)
      }
      .ow_scalar <- base::.subset2(.ow_value, 1L)
      if (base::is.na(.ow_scalar) || base::identical(base::Encoding(.ow_scalar), "bytes")) {
        base::stop("Open Wrangler categorical column type or semantics is stale", call. = FALSE)
      }
      .ow_from <- if (base::identical(base::Encoding(.ow_scalar), "latin1")) "latin1" else "UTF-8"
      .ow_scalar <- base::iconv(.ow_scalar, from = .ow_from, to = "UTF-8", sub = NA_character_)
      if (
        base::is.na(.ow_scalar) ||
          base::nchar(.ow_scalar, type = "bytes") > .ow_maximum_name_bytes
      ) {
        base::stop("Open Wrangler categorical column type or semantics is stale", call. = FALSE)
      }
      .ow_scalar
    }
    .ow_json_string_bytes <- function(.ow_value) {
      .ow_value <- .ow_utf8(.ow_value)
      .ow_bytes <- as.integer(charToRaw(.ow_value))
      .ow_html_slash <- logical(length(.ow_bytes))
      if (length(.ow_bytes) > 1L) {
        .ow_html_slash[-1L] <- .ow_bytes[-1L] == 47L & .ow_bytes[-length(.ow_bytes)] == 60L
      }
      as.double(sum(ifelse(
        .ow_bytes %in% c(8L, 9L, 10L, 12L, 13L, 34L, 92L) | .ow_html_slash,
        2L,
        ifelse(.ow_bytes < 32L, 6L, 1L)
      )) + 2L)
    }
    .ow_guard_result_metadata <- function(.ow_generated_names, .ow_retained_positions) {
      .ow_output_count <- length(.ow_retained_positions) + length(.ow_generated_names)
      if (length(.ow_input_ids) != length(.ow_names)) {
        stop("Open Wrangler categorical encoding received inconsistent input identities", call. = FALSE)
      }
      .ow_retained_output_ids <- .ow_input_ids[.ow_retained_positions]
      .ow_generated_output_ids <- if (length(.ow_generated_names) == 0L) {
        character()
      } else {
        paste0("c:step:", .ow_step_id, ":", seq_along(.ow_generated_names) - 1L)
      }
      .ow_output_ids <- c(.ow_retained_output_ids, .ow_generated_output_ids)
      .ow_output_names <- c(.ow_names[.ow_retained_positions], .ow_generated_names)
      .ow_metadata_bytes <- as.double(.ow_metadata_base_bytes) +
        as.double(.ow_output_count) * .ow_column_fixed_bytes
      .ow_spend_metadata <- function(.ow_bytes) {
        .ow_next <- .ow_metadata_bytes + as.double(.ow_bytes)
        if (!is.finite(.ow_next) || .ow_next > .ow_maximum_payload_bytes) {
          stop("Open Wrangler categorical encoding metadata is too large", call. = FALSE)
        }
        .ow_metadata_bytes <<- .ow_next
        invisible(NULL)
      }
      for (.ow_name in .ow_output_names) .ow_spend_metadata(.ow_json_string_bytes(.ow_name))
      .ow_generated_id_bytes <- 0
      .ow_output_id_bytes <- 0
      for (.ow_output_position in seq_len(.ow_output_count)) {
        .ow_generated_id_bytes <- .ow_generated_id_bytes +
          .ow_json_string_bytes(sprintf("r:c:%d", .ow_output_position - 1L))
        .ow_output_id_bytes <- .ow_output_id_bytes +
          .ow_json_string_bytes(base::.subset2(.ow_output_ids, .ow_output_position))
      }
      if (.ow_output_id_bytes > .ow_generated_id_bytes) {
        .ow_spend_metadata(.ow_output_id_bytes - .ow_generated_id_bytes)
      }
      for (.ow_position in .ow_retained_positions) {
        .ow_column <- base::.subset2(.ow_frame, .ow_position)
        .ow_column_classes <- attr(.ow_column, "class", exact = TRUE)
        if (is.null(.ow_column_classes)) {
          .ow_column_classes <- switch(
            typeof(.ow_column),
            logical = "logical",
            integer = "integer",
            double = "numeric",
            character = "character",
            stop("Open Wrangler categorical encoding received an unsupported retained column", call. = FALSE)
          )
        }
        for (.ow_class in .ow_column_classes) {
          .ow_spend_metadata(.ow_json_string_bytes(.ow_class) + 1L)
        }
        if ("factor" %in% .ow_column_classes) {
          .ow_levels <- attr(.ow_column, "levels", exact = TRUE)
          for (.ow_level in .ow_levels) {
            .ow_spend_metadata(.ow_json_string_bytes(.ow_level) + 1L)
          }
        }
        .ow_timezone <- .ow_semantic_scalar(attr(.ow_column, "tzone", exact = TRUE))
        if (!is.null(.ow_timezone)) {
          .ow_spend_metadata(.ow_json_string_bytes(.ow_timezone))
        }
        .ow_units <- .ow_semantic_scalar(attr(.ow_column, "units", exact = TRUE))
        if (!is.null(.ow_units)) {
          .ow_spend_metadata(.ow_json_string_bytes(.ow_units))
        }
      }
      for (.ow_generated_index in seq_along(.ow_generated_names)) {
        .ow_spend_metadata(.ow_json_string_bytes("integer") + 1L)
      }
      .ow_frame_classes <- attr(.ow_frame, "class", exact = TRUE)
      for (.ow_class in .ow_frame_classes) {
        .ow_spend_metadata(.ow_json_string_bytes(.ow_class) + 1L)
      }
      if (inherits(.ow_frame, "data.table")) {
        .ow_source_key <- attr(.ow_frame, "sorted", exact = TRUE)
        .ow_source_key <- if (is.null(.ow_source_key)) {
          character()
        } else {
          vapply(
            seq_len(base::length(base::unclass(.ow_source_key))),
            function(.ow_key_index) base::.subset2(.ow_source_key, .ow_key_index),
            character(1L),
            USE.NAMES = FALSE
          )
        }
        .ow_retained_names <- .ow_names[.ow_retained_positions]
        .ow_retained_key_count <- 0L
        for (.ow_key_name in .ow_source_key) {
          if (!.ow_key_name %in% .ow_retained_names) break
          .ow_retained_key_count <- .ow_retained_key_count + 1L
        }
        if (.ow_retained_key_count != 0L) {
          .ow_generated_key_bytes <- 0
          .ow_output_key_bytes <- 0
          for (.ow_key_index in seq_len(.ow_retained_key_count)) {
            .ow_key_position <- match(base::.subset2(.ow_source_key, .ow_key_index), .ow_retained_names)
            .ow_generated_key_bytes <- .ow_generated_key_bytes +
              .ow_json_string_bytes(sprintf("r:c:%d", .ow_key_position - 1L))
            .ow_output_key_bytes <- .ow_output_key_bytes +
              .ow_json_string_bytes(base::.subset2(.ow_output_ids, .ow_key_position))
          }
          .ow_spend_metadata(
            .ow_retained_key_count + max(.ow_generated_key_bytes, .ow_output_key_bytes)
          )
        }
      }
      .ow_output_ids
    }
    .ow_text <- function(.ow_column, .ow_spec) {
      if (
        !base::identical(base::typeof(.ow_column), .ow_spec$storageMode) ||
          !base::identical(base::class(.ow_column), .ow_spec$classes) ||
          !base::identical(.ow_semantic_scalar(base::attr(.ow_column, "tzone", exact = TRUE)), .ow_semantic_scalar(.ow_spec$timezone)) ||
          !base::identical(.ow_semantic_scalar(base::attr(.ow_column, "units", exact = TRUE)), .ow_semantic_scalar(.ow_spec$units))
      ) {
        base::stop("Open Wrangler categorical column type or semantics is stale", call. = FALSE)
      }
      .ow_storage <- unclass(.ow_column)
      attributes(.ow_storage) <- NULL
      .ow_missing <- is.na(.ow_storage)
      if (identical(.ow_spec$kind, "integer64")) {
        .ow_missing <- .Call(
          .ow_integer64_is_na,
          .ow_column,
          logical(.ow_storage_length(.ow_column))
        )
        .ow_values <- .Call(
          .ow_integer64_as_character,
          .ow_column,
          rep.int(NA_character_, .ow_storage_length(.ow_column))
        )
        .ow_categories <- base::unique.default(.ow_values[!.ow_missing])
        return(list(storage = .ow_values, missing = .ow_missing, categories = .ow_categories, labels = .ow_categories))
      }
      if (identical(.ow_spec$kind, "factor")) {
        .ow_levels <- .ow_utf8(attr(.ow_column, "levels", exact = TRUE))
        if (identical(.ow_kind, "oneHotEncode")) {
          .ow_categories <- base::unique.default(.ow_storage[!.ow_missing])
          return(list(storage = .ow_storage, missing = .ow_missing,
            categories = .ow_categories, labels = .ow_levels[.ow_categories]))
        }
        .ow_values <- rep.int(NA_character_, length(.ow_storage))
        .ow_present <- which(!.ow_missing)
        if (length(.ow_present) != 0L) .ow_values[.ow_present] <- .ow_levels[.ow_storage[.ow_present]]
        return(list(storage = .ow_storage, missing = .ow_missing, labels = .ow_values))
      }
      if (.ow_spec$kind %in% c("date", "datetime", "difftime")) {
        if (any(is.nan(.ow_storage)) || any(!.ow_missing & !is.finite(.ow_storage))) {
          stop("Open Wrangler categorical encoding received a non-finite classed scalar", call. = FALSE)
        }
        if (identical(.ow_spec$kind, "date") && any(!.ow_missing & .ow_storage != floor(.ow_storage))) {
          stop("Open Wrangler categorical encoding received a fractional Date", call. = FALSE)
        }
      }
      # Validate every source string before selecting first-seen category values.
      if (identical(.ow_spec$kind, "character")) .ow_storage <- .ow_utf8(.ow_storage)
      .ow_label_storage <- if (identical(.ow_kind, "oneHotEncode")) {
        base::unique.default(.ow_storage[!.ow_missing])
      } else .ow_storage
      .ow_label_missing <- if (identical(.ow_kind, "oneHotEncode")) is.na(.ow_label_storage) else .ow_missing
      .ow_labels <- if (identical(.ow_spec$kind, "character")) {
        .ow_label_storage
      } else if (identical(.ow_spec$kind, "logical")) {
        ifelse(.ow_label_storage, "TRUE", "FALSE")
      } else if (identical(.ow_spec$kind, "integer")) {
        sprintf("%d", .ow_label_storage)
      } else if (identical(.ow_spec$kind, "double")) {
        vapply(.ow_label_storage, function(.ow_value) {
          base::format.default(.ow_value, digits = 15L, trim = TRUE, scientific = FALSE, decimal.mark = ".")
        }, character(1L), USE.NAMES = FALSE)
      } else if (identical(.ow_spec$kind, "date")) {
        .ow_displays <- tryCatch(
          base::format.Date(structure(.ow_label_storage, class = "Date"), format = "%Y-%m-%d"),
          error = function(.ow_error) NULL
        )
        if (is.character(.ow_displays)) {
          .ow_short <- which(grepl("^[0-9]{1,3}-", .ow_displays))
          .ow_displays[.ow_short] <- paste0(strrep("0", 5L - regexpr("-", .ow_displays[.ow_short], fixed = TRUE)), .ow_displays[.ow_short])
        }
        .ow_invalid <- if (!is.character(.ow_displays) || length(.ow_displays) != length(.ow_label_storage)) {
          TRUE
        } else {
          any(!.ow_label_missing & (is.na(.ow_displays) | !grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", .ow_displays)))
        }
        if (.ow_invalid) stop("Open Wrangler categorical encoding received a Date outside the supported ISO range", call. = FALSE)
        .ow_displays
      } else if (identical(.ow_spec$kind, "datetime")) {
        .ow_attributes <- if (is.null(.ow_spec$timezone)) {
          list(class = c("POSIXct", "POSIXt"))
        } else {
          list(class = c("POSIXct", "POSIXt"), tzone = .ow_spec$timezone)
        }
        .ow_values <- .ow_label_storage
        attributes(.ow_values) <- .ow_attributes
        .ow_timezone <- .ow_spec$timezone
        if (is.null(.ow_timezone) || identical(.ow_timezone, "")) .ow_timezone <- "UTC"
        .ow_displays <- tryCatch(
          base::format.POSIXct(
            .ow_values,
            tz = .ow_timezone,
            format = "%Y-%m-%dT%H:%M:%OS6",
            usetz = FALSE
          ),
          error = function(.ow_error) NULL
        )
        .ow_invalid <- !is.character(.ow_displays) ||
          length(.ow_displays) != length(.ow_label_storage) ||
          any(!.ow_label_missing & is.na(.ow_displays))
        if (.ow_invalid) stop("Open Wrangler categorical encoding received a datetime outside the supported range", call. = FALSE)
        .ow_short <- which(grepl("^[0-9]{1,3}-", .ow_displays))
        .ow_displays[.ow_short] <- paste0(strrep("0", 5L - regexpr("-", .ow_displays[.ow_short], fixed = TRUE)), .ow_displays[.ow_short])
        .ow_utf8(.ow_displays)
      } else if (identical(.ow_spec$kind, "difftime")) {
        .ow_unit_scale <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)[[.ow_spec$units]]
        .ow_secs <- as.double(.ow_label_storage) * .ow_unit_scale
        if (any(is.finite(.ow_secs) & abs(.ow_secs) >= 2^53)) {
          stop("Open Wrangler duration is outside the supported duration range", call. = FALSE)
        }
        if (length(.ow_secs) == 0L) {
          character()
        } else {
          .ow_whole <- floor(.ow_secs)
          .ow_ns <- round((.ow_secs - .ow_whole) * 1e9)
          .ow_noisy <- which(.ow_ns %% 1000 != 0)
          if (length(.ow_noisy) != 0L) {
            .ow_us <- round((.ow_secs[.ow_noisy] - .ow_whole[.ow_noisy]) * 1e6)
            .ow_exact <- .ow_whole[.ow_noisy] + .ow_us / 1e6 == .ow_secs[.ow_noisy]
            .ow_ns[.ow_noisy[.ow_exact]] <- .ow_us[.ow_exact] * 1000
          }
          .ow_carry <- which(.ow_ns == 1e9)
          .ow_whole[.ow_carry] <- .ow_whole[.ow_carry] + 1
          .ow_ns[.ow_carry] <- 0
          .ow_days <- floor(.ow_whole / 86400)
          .ow_clock <- .ow_whole - .ow_days * 86400
          .ow_clock_text <- sprintf("%.0f:%02.0f:%02.0f", .ow_clock %/% 3600, .ow_clock %/% 60 %% 60, .ow_clock %% 60)
          .ow_day_text <- ifelse(.ow_days == 0, "", sprintf("%.0f %s, ", .ow_days, ifelse(abs(.ow_days) == 1, "day", "days")))
          .ow_frac <- character(length(.ow_secs))
          .ow_micro <- which(.ow_ns != 0 & .ow_ns %% 1000 == 0)
          .ow_nano <- which(.ow_ns %% 1000 != 0)
          if (length(.ow_micro) != 0L) .ow_frac[.ow_micro] <- sprintf(".%06d", as.integer(.ow_ns[.ow_micro] / 1000))
          if (length(.ow_nano) != 0L) .ow_frac[.ow_nano] <- sprintf(".%09d", as.integer(.ow_ns[.ow_nano]))
          paste0(.ow_day_text, .ow_clock_text, .ow_frac)
        }
      } else {
        stop("Open Wrangler one-hot encoding received an unsupported R scalar kind", call. = FALSE)
      }
      list(storage = .ow_storage, missing = .ow_missing,
        categories = .ow_label_storage, labels = .ow_labels)
    }
    .ow_names <- attr(.ow_frame, "names", exact = TRUE)
    if (
      length(.ow_input_ids) != length(.ow_names) ||
        anyNA(.ow_input_ids) ||
        base::anyDuplicated.default(.ow_input_ids)
    ) {
      stop("Open Wrangler categorical encoding received inconsistent input identities", call. = FALSE)
    }
    .ow_specs <- lapply(.ow_specs, function(.ow_spec) {
      .ow_matches <- which(.ow_input_ids == .ow_spec$id)
      if (
        length(.ow_matches) != 1L ||
          !identical(base::.subset2(.ow_names, base::.subset2(.ow_matches, 1L)), .ow_spec$name)
      ) {
        stop("Open Wrangler column reference is stale", call. = FALSE)
      }
      .ow_spec$position <- as.integer(base::.subset2(.ow_matches, 1L))
      .ow_column <- base::.subset2(.ow_frame, .ow_spec$position)
      if (
        !base::identical(base::typeof(.ow_column), .ow_spec$storageMode) ||
          !base::identical(base::class(.ow_column), .ow_spec$classes) ||
          !base::identical(.ow_semantic_scalar(base::attr(.ow_column, "tzone", exact = TRUE)), .ow_semantic_scalar(.ow_spec$timezone)) ||
          !base::identical(.ow_semantic_scalar(base::attr(.ow_column, "units", exact = TRUE)), .ow_semantic_scalar(.ow_spec$units))
      ) {
        base::stop("Open Wrangler categorical column type or semantics is stale", call. = FALSE)
      }
      .ow_spec
    })
    .ow_selected_positions <- vapply(.ow_specs, `[[`, integer(1L), "position")
    .ow_retained_positions <- if (.ow_drop_original) {
      .ow_all_positions <- seq_along(.ow_names)
      .ow_all_positions[is.na(match(.ow_all_positions, .ow_selected_positions))]
    } else {
      seq_along(.ow_names)
    }
    .ow_maximum_generated <- .ow_maximum_columns - length(.ow_retained_positions)
    .ow_guard_generated_count <- function(.ow_count) {
      if (.ow_count > .ow_maximum_generated) {
        stop("Open Wrangler categorical encoding output is too large", call. = FALSE)
      }
      invisible(NULL)
    }
    .ow_generated <- list()
    if (identical(.ow_kind, "oneHotEncode")) {
      for (.ow_spec_index in seq_along(.ow_specs)) {
        .ow_spec <- .ow_specs[[.ow_spec_index]]
        if (length(.ow_names) < .ow_spec$position || !identical(base::.subset2(.ow_names, .ow_spec$position), .ow_spec$name)) {
          stop("Open Wrangler column reference is stale", call. = FALSE)
        }
        .ow_domain <- .ow_text(base::.subset2(.ow_frame, .ow_spec$position), .ow_spec)
        .ow_categories <- .ow_domain$categories
        .ow_labels <- .ow_domain$labels
        .ow_keep <- .ow_labels != ""
        .ow_categories <- .ow_categories[.ow_keep]
        .ow_labels <- .ow_labels[.ow_keep]
        for (.ow_category_index in seq_along(.ow_categories)) {
          .ow_guard_generated_count(length(.ow_generated) + 1L)
          .ow_generated[[length(.ow_generated) + 1L]] <- list(
            name = paste0(.ow_spec$name, .ow_prefix_separator, base::.subset2(.ow_labels, .ow_category_index)),
            domain = .ow_domain,
            category = base::.subset2(.ow_categories, .ow_category_index)
          )
        }
      }
    } else {
      .ow_spec <- .ow_specs[[1L]]
      if (length(.ow_names) < .ow_spec$position || !identical(base::.subset2(.ow_names, .ow_spec$position), .ow_spec$name)) {
        stop("Open Wrangler column reference is stale", call. = FALSE)
      }
      if (!.ow_spec$kind %in% c("character", "factor")) {
        stop("Multi-label binarization requires an R character or factor column", call. = FALSE)
      }
      .ow_values <- .ow_text(base::.subset2(.ow_frame, .ow_spec$position), .ow_spec)$labels
      .ow_distinct_rows <- which(!base::duplicated.default(.ow_values))
      .ow_value_keys <- match(.ow_values, .ow_values[.ow_distinct_rows])
      .ow_tokens <- vector("list", length(.ow_distinct_rows))
      .ow_labels <- character()
      for (.ow_value_index in seq_along(.ow_distinct_rows)) {
        .ow_value <- base::.subset2(.ow_values, base::.subset2(.ow_distinct_rows, .ow_value_index))
        if (is.na(.ow_value) || identical(.ow_value, "")) next
        .ow_parts <- base::.subset2(strsplit(.ow_value, .ow_delimiter, fixed = TRUE, useBytes = FALSE), 1L)
        .ow_parts <- base::unique.default(.ow_parts[.ow_parts != ""])
        if (length(.ow_parts) != 0L) .ow_parts <- .ow_utf8(.ow_parts)
        .ow_tokens[[.ow_value_index]] <- .ow_parts
        .ow_unseen <- .ow_parts[is.na(match(.ow_parts, .ow_labels))]
        if (length(.ow_unseen) != 0L) .ow_labels <- c(.ow_labels, .ow_unseen)
        .ow_guard_generated_count(length(.ow_labels))
      }
      for (.ow_label in .ow_labels) {
        .ow_generated[[length(.ow_generated) + 1L]] <- list(
          name = paste0(.ow_prefix, .ow_label),
          label = .ow_label
        )
      }
    }
    .ow_generated_names <- vapply(.ow_generated, `[[`, character(1L), "name")
    if (length(.ow_generated) != 0L) {
      .ow_order <- .ow_utf8_order(.ow_generated_names)
      .ow_generated <- .ow_generated[.ow_order]
      .ow_generated_names <- .ow_generated_names[.ow_order]
    }
    if (length(.ow_generated_names) == 0L) {
      stop("Open Wrangler categorical encoding must generate at least one column", call. = FALSE)
    }
    .ow_retained_names <- .ow_names[.ow_retained_positions]
    .ow_folded_names <- chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", .ow_generated_names)
    if (any(startsWith(.ow_folded_names, "__open_wrangler_internal_row_id_"))) {
      stop("Categorical encoding would create Open Wrangler's reserved private row-identity column", call. = FALSE)
    }
    .ow_collisions <- base::unique.default(c(
      .ow_generated_names[base::duplicated.default(.ow_generated_names)],
      .ow_generated_names[.ow_generated_names %in% .ow_retained_names]
    ))
    if (length(.ow_collisions) != 0L) {
      .ow_collisions <- .ow_collisions[.ow_utf8_order(.ow_collisions)]
      stop(sprintf("Categorical encoding would create duplicate column names: %s", paste(.ow_collisions, collapse = ", ")), call. = FALSE)
    }
    if (any(.ow_generated_names == "") || any(nchar(.ow_generated_names, type = "bytes") > .ow_maximum_name_bytes)) {
      stop("Categorical encoding would create an invalid or oversized column name", call. = FALSE)
    }
    .ow_output_count <- length(.ow_retained_positions) + length(.ow_generated)
    if (.ow_output_count == 0L) stop("Open Wrangler categorical encoding must keep or generate at least one column", call. = FALSE)
    if (.ow_output_count > .ow_maximum_columns) stop("Open Wrangler categorical encoding exceeds the column limit", call. = FALSE)
    .ow_result_output_ids <- .ow_guard_result_metadata(.ow_generated_names, .ow_retained_positions)
    if (identical(.ow_kind, "oneHotEncode")) {
      for (.ow_generated_index in seq_along(.ow_generated)) {
        .ow_item <- .ow_generated[[.ow_generated_index]]
        .ow_matches <- !.ow_item$domain$missing & .ow_item$domain$storage == .ow_item$category
        .ow_matches[is.na(.ow_matches)] <- FALSE
        .ow_generated[[.ow_generated_index]]$values <- as.integer(.ow_matches)
      }
    } else {
      .ow_generated_labels <- vapply(.ow_generated, `[[`, character(1L), "label")
      .ow_token_values <- rep.int(seq_along(.ow_tokens), lengths(.ow_tokens))
      .ow_token_labels <- match(unlist(.ow_tokens, use.names = FALSE), .ow_generated_labels)
      .ow_label_counts <- tabulate(.ow_token_labels, nbins = length(.ow_generated_labels))
      .ow_label_offsets <- cumsum(.ow_label_counts) - .ow_label_counts
      .ow_values_by_label <- .ow_token_values[order(.ow_token_labels)]
      for (.ow_generated_index in seq_along(.ow_generated)) {
        .ow_indicator <- integer(length(.ow_tokens))
        .ow_indicator[.ow_values_by_label[.ow_label_offsets[[.ow_generated_index]] + seq_len(.ow_label_counts[[.ow_generated_index]])]] <- 1L
        .ow_generated[[.ow_generated_index]]$values <- .ow_indicator[.ow_value_keys]
      }
    }
    if (!identical(.ow_library, "base")) {
      .ow_generated_positions <- length(.ow_names) + seq_along(.ow_generated)
      .ow_result <- .ow_library_helpers$library_assign(.ow_frame, .ow_generated_positions,
        lapply(.ow_generated, `[[`, "values"), c(.ow_names, .ow_generated_names), .ow_library)
      .ow_result <- .ow_library_helpers$library_columns(.ow_result,
        c(.ow_retained_positions, .ow_generated_positions), .ow_library)
      return(list(value = .ow_result, outputIds = .ow_result_output_ids))
    }
    .ow_result <- .ow_frame
    .ow_all_positions <- seq_along(.ow_names)
    .ow_dropped <- .ow_all_positions[is.na(match(.ow_all_positions, .ow_retained_positions))]
    if (inherits(.ow_result, "data.table")) {
      .ow_data_table_classes <- class(.ow_result)
      .ow_source_key <- attr(.ow_result, "sorted", exact = TRUE)
      .ow_source_key <- if (is.null(.ow_source_key)) {
        character()
      } else {
        vapply(
          seq_len(base::length(base::unclass(.ow_source_key))),
          function(.ow_key_index) base::.subset2(.ow_source_key, .ow_key_index),
          character(1L),
          USE.NAMES = FALSE
        )
      }
      class(.ow_result) <- NULL
      for (.ow_position in base::sort.int(.ow_dropped, decreasing = TRUE)) .ow_result[[.ow_position]] <- NULL
      .ow_retained_names <- attr(.ow_result, "names", exact = TRUE)
      for (.ow_item in .ow_generated) {
        .ow_existing_names <- attr(.ow_result, "names", exact = TRUE)
        .ow_result[[.ow_storage_length(.ow_result) + 1L]] <- .ow_item$values
        attr(.ow_result, "names") <- c(.ow_existing_names, .ow_item$name)
      }
      class(.ow_result) <- .ow_data_table_classes
      .ow_retained_key_count <- 0L
      for (.ow_key_name in .ow_source_key) {
        if (!.ow_key_name %in% .ow_retained_names) break
        .ow_retained_key_count <- .ow_retained_key_count + 1L
      }
      if (.ow_retained_key_count == 0L) {
        attr(.ow_result, "sorted") <- NULL
      } else {
        attr(.ow_result, "sorted") <- vapply(
          seq_len(.ow_retained_key_count),
          function(.ow_key_index) base::.subset2(.ow_source_key, .ow_key_index),
          character(1L),
          USE.NAMES = FALSE
        )
      }
      .ow_result <- base::.Call(.ow_data_table_alloccol, .ow_result, 1024L, FALSE)
    } else {
      .ow_result_classes <- class(.ow_result)
      class(.ow_result) <- NULL
      for (.ow_position in base::sort.int(.ow_dropped, decreasing = TRUE)) .ow_result[[.ow_position]] <- NULL
      for (.ow_item in .ow_generated) {
        .ow_existing_names <- attr(.ow_result, "names", exact = TRUE)
        .ow_result[[.ow_storage_length(.ow_result) + 1L]] <- .ow_item$values
        attr(.ow_result, "names") <- c(.ow_existing_names, .ow_item$name)
      }
      class(.ow_result) <- .ow_result_classes
    }
    list(value = .ow_result, outputIds = .ow_result_output_ids)
  }

  categorical_code_helper_lines <- function() {
    c("  .ow_categorical_encode <-", paste0("  ", deparse(generated_categorical_encode, width.cutoff = 500L)))
  }

  generated_group_by <- function(.ow_frame, .ow_key_specs, .ow_aggregation_specs) {
    .ow_exact_sum <- function(.ow_values, .ow_kind) {
      .ow_text <- exact_integer_sum_text(.ow_values, .ow_kind)
      .ow_negative <- startsWith(.ow_text, "-")
      .ow_magnitude <- if (.ow_negative) substring(.ow_text, 2L) else .ow_text
      .ow_limit <- if (identical(.ow_kind, "integer")) "2147483647" else "9223372036854775807"
      if (
        nchar(.ow_magnitude) > nchar(.ow_limit) ||
          (nchar(.ow_magnitude) == nchar(.ow_limit) && .ow_magnitude > .ow_limit)
      ) {
        stop(sprintf("Open Wrangler %s group sum is outside the supported range", .ow_kind), call. = FALSE)
      }
      if (identical(.ow_kind, "integer")) return(as.integer(.ow_text))
      .ow_result <- suppressWarnings(bit64::as.integer64(.ow_text))
      if (is.na(.ow_result)) stop("Open Wrangler integer64 group sum is outside the supported range", call. = FALSE)
      .ow_result
    }
    .ow_key_token <- function(.ow_values, .ow_kind) {
      .ow_missing <- is.na(.ow_values)
      .ow_text <- rep.int("", length(.ow_values))
      .ow_present <- which(!.ow_missing)
      if (length(.ow_present) > 0L) {
        .ow_selected <- .ow_values[.ow_present]
        .ow_text[.ow_present] <- if (.ow_kind %in% c("character", "factor")) {
          enc2utf8(as.character(.ow_selected))
        } else if (.ow_kind %in% c("double", "date", "datetime", "difftime")) {
          .ow_numeric <- if (identical(.ow_kind, "difftime")) as.double(.ow_selected) else as.double(.ow_selected)
          .ow_formatted <- sprintf("%.17g", .ow_numeric)
          .ow_formatted[.ow_numeric == 0] <- "0"
          .ow_formatted
        } else {
          as.character(.ow_selected)
        }
      }
      .ow_token <- rep.int("M", length(.ow_values))
      if (length(.ow_present) > 0L) {
        .ow_token[.ow_present] <- paste0(
          "P",
          nchar(.ow_text[.ow_present], type = "bytes"),
          ":",
          .ow_text[.ow_present]
        )
      }
      .ow_token
    }
    .ow_reduce <- function(.ow_source, .ow_rows, .ow_spec) {
      .ow_present <- .ow_source[.ow_rows]
      .ow_present <- .ow_present[!is.na(.ow_present)]
      .ow_operation <- .ow_spec$operation
      .ow_kind <- .ow_spec$kind
      if (identical(.ow_operation, "count")) return(as.integer(length(.ow_present)))
      if (identical(.ow_operation, "nUnique")) return(as.integer(length(unique(.ow_present))))
      if (length(.ow_present) == 0L) {
        if (identical(.ow_operation, "sum")) {
          if (identical(.ow_kind, "integer")) return(0L)
          if (identical(.ow_kind, "integer64")) {
            return(bit64::as.integer64("0"))
          }
          return(0)
        }
        if (.ow_operation %in% c("mean", "median")) return(NA_real_)
        if (.ow_operation %in% c("min", "max") && identical(.ow_kind, "factor") && !isTRUE(.ow_spec$ordered)) {
          return(NA_character_)
        }
        return(.ow_source[NA_integer_])
      }
      if (identical(.ow_operation, "first")) return(.ow_present[1L])
      if (identical(.ow_operation, "last")) return(.ow_present[length(.ow_present)])
      if (identical(.ow_operation, "sum")) {
        if (.ow_kind %in% c("integer", "integer64")) return(.ow_exact_sum(.ow_present, .ow_kind))
        return(sum(.ow_present))
      }
      if (identical(.ow_operation, "mean")) {
        if (identical(.ow_kind, "integer64")) {
          return(suppressWarnings(as.double(exact_integer_sum_text(.ow_present, "integer64"))) / length(.ow_present))
        }
        .ow_numeric <- suppressWarnings(as.double(.ow_present))
        .ow_positive_infinity <- any(is.infinite(.ow_numeric) & .ow_numeric > 0)
        .ow_negative_infinity <- any(is.infinite(.ow_numeric) & .ow_numeric < 0)
        if (.ow_positive_infinity && .ow_negative_infinity) return(NaN)
        if (.ow_positive_infinity) return(Inf)
        if (.ow_negative_infinity) return(-Inf)
        return(exact_binary64_mean(.ow_numeric))
      }
      if (identical(.ow_operation, "median")) {
        .ow_ordered <- sort(.ow_present)
        .ow_count <- length(.ow_ordered)
        .ow_lower <- suppressWarnings(as.double(.ow_ordered[[(.ow_count + 1L) %/% 2L]]))
        if (.ow_count %% 2L == 1L) return(.ow_lower)
        if (identical(.ow_kind, "integer64")) {
          .ow_middle <- .ow_ordered[c((.ow_count + 1L) %/% 2L, (.ow_count + 2L) %/% 2L)]
          return(suppressWarnings(as.double(exact_integer_sum_text(.ow_middle, "integer64"))) / 2)
        }
        .ow_upper <- suppressWarnings(as.double(.ow_ordered[[(.ow_count + 2L) %/% 2L]]))
        return(.ow_safe_float_midpoint(.ow_lower, .ow_upper))
      }
      if (.ow_operation %in% c("min", "max")) {
        if (identical(.ow_kind, "factor") && !isTRUE(.ow_spec$ordered)) {
          return(if (identical(.ow_operation, "min")) min(as.character(.ow_present)) else max(as.character(.ow_present)))
        }
        .ow_result <- if (identical(.ow_operation, "min")) min(.ow_present) else max(.ow_present)
        if (identical(.ow_kind, "logical")) .ow_result <- as.logical(.ow_result)
        return(.ow_result)
      }
      stop("Open Wrangler received an unsupported Group By aggregation", call. = FALSE)
    }
    if (
      any(vapply(c(.ow_key_specs, .ow_aggregation_specs), function(.ow_spec) identical(.ow_spec$kind, "integer64"), logical(1L))) &&
        !requireNamespace("bit64", quietly = TRUE)
    ) {
      stop("bit64 is required for integer64 Group By", call. = FALSE)
    }
    for (.ow_spec in c(.ow_key_specs, .ow_aggregation_specs)) {
      if (ncol(.ow_frame) < .ow_spec$position || !identical(names(.ow_frame)[[.ow_spec$position]], .ow_spec$name)) {
        stop("Open Wrangler column reference is stale", call. = FALSE)
      }
    }
    .ow_group_results <- NULL
    if (identical(.ow_library, "base")) {
      .ow_rows <- seq_len(nrow(.ow_frame))
      .ow_composite <- rep.int("", length(.ow_rows))
      for (.ow_spec in .ow_key_specs) {
        .ow_token <- .ow_key_token(.ow_frame[[.ow_spec$position]], .ow_spec$kind)
        .ow_composite <- paste0(.ow_composite, nchar(.ow_token, type = "bytes"), ":", .ow_token, recycle0 = TRUE)
      }
      .ow_distinct <- unique(.ow_composite)
      .ow_group_ids <- match(.ow_composite, .ow_distinct)
      .ow_groups <- split(.ow_rows, factor(.ow_group_ids, levels = seq_along(.ow_distinct)))
    } else {
      .ow_group_results <- .ow_library_helpers$library_group_apply(
        lapply(.ow_key_specs, function(.ow_spec) .ow_frame[[.ow_spec$position]]),
        .ow_library,
        function(.ow_group_rows) list(rows = .ow_group_rows, values = lapply(.ow_aggregation_specs,
          function(.ow_spec) .ow_reduce(.ow_frame[[.ow_spec$position]], .ow_group_rows, .ow_spec))),
        .ow_exact_integer64_text
      )
      .ow_groups <- lapply(.ow_group_results, `[[`, "rows")
    }
    .ow_representatives <- if (length(.ow_groups) == 0L) integer() else vapply(.ow_groups, `[[`, integer(1L), 1L)
    .ow_output <- lapply(.ow_key_specs, function(.ow_spec) {
      .ow_values <- .ow_frame[[.ow_spec$position]][.ow_representatives]
      if (identical(.ow_spec$kind, "double") && length(.ow_values) > 0L) .ow_values[is.nan(.ow_values)] <- NA_real_
      .ow_values
    })
    for (.ow_aggregation_index in seq_along(.ow_aggregation_specs)) {
      .ow_spec <- .ow_aggregation_specs[[.ow_aggregation_index]]
      .ow_source <- .ow_frame[[.ow_spec$position]]
      .ow_values <- if (length(.ow_groups) == 0L) {
        if (.ow_spec$operation %in% c("count", "nUnique")) integer()
        else if (.ow_spec$operation %in% c("mean", "median")) numeric()
        else if (.ow_spec$operation %in% c("min", "max") && identical(.ow_spec$kind, "factor") && !isTRUE(.ow_spec$ordered)) character()
        else .ow_source[integer()]
      } else if (!identical(.ow_library, "base")) {
        do.call(c, lapply(.ow_group_results, function(.ow_group) .ow_group$values[[.ow_aggregation_index]]))
      } else {
        do.call(c, unname(lapply(.ow_groups, function(.ow_group_rows) .ow_reduce(.ow_source, .ow_group_rows, .ow_spec))))
      }
      .ow_output[[length(.ow_output) + 1L]] <- .ow_values
    }
    names(.ow_output) <- c(
      vapply(.ow_key_specs, `[[`, character(1L), "name"),
      vapply(.ow_aggregation_specs, `[[`, character(1L), "alias")
    )
    .ow_base <- as.data.frame(.ow_output, optional = TRUE, check.names = FALSE, stringsAsFactors = FALSE)
    names(.ow_base) <- names(.ow_output)
    row.names(.ow_base) <- NULL
    if (inherits(.ow_frame, "data.table")) {
      .ow_result <- data.table::as.data.table(.ow_base)
      data.table::setkeyv(.ow_result, NULL)
      return(.ow_result)
    }
    if (inherits(.ow_frame, "tbl_df")) {
      return(tibble::as_tibble(.ow_base, .name_repair = "minimal"))
    }
    .ow_base
  }

  group_by_code_helper_lines <- function() {
    c("  .ow_group_by <-", paste0("  ", deparse(generated_group_by, width.cutoff = 500L)))
  }

  r_group_spec <- function(specification, aggregation = FALSE) {
    source_fields <- c(
      sprintf("name = %s", r_string(specification$name)),
      sprintf("position = %dL", specification$position),
      sprintf("kind = %s", r_string(specification$semanticsKind)),
      sprintf("ordered = %s", if (isTRUE(specification$ordered)) "TRUE" else "FALSE")
    )
    fields <- if (aggregation) {
      c(
        sprintf("alias = %s", r_string(specification$alias)),
        sprintf("operation = %s", r_string(specification$operation)),
        source_fields
      )
    } else source_fields
    sprintf("list(%s)", paste(fields, collapse = ", "))
  }

  r_categorical_spec <- function(specification) {
    fields <- c(
      sprintf("id = %s", r_string(specification$id)),
      sprintf("name = %s", r_string(specification$name)),
      sprintf("position = %dL", specification$position),
      sprintf("kind = %s", r_string(specification$semanticsKind)),
      sprintf("storageMode = %s", r_string(specification$storageMode)),
      sprintf("classes = %s", r_character_vector(specification$classes))
    )
    if (!is.null(specification$timezone)) {
      fields <- c(fields, sprintf("timezone = %s", r_string(specification$timezone)))
    } else {
      fields <- c(fields, "timezone = NULL")
    }
    if (!is.null(specification$units)) {
      fields <- c(fields, sprintf("units = %s", r_string(specification$units)))
    } else {
      fields <- c(fields, "units = NULL")
    }
    sprintf("list(%s)", paste(fields, collapse = ", "))
  }

  r_bound_value <- function(value) {
    if (is.null(value)) return("NULL")
    if (inherits(value, "AsIs")) return(sprintf("base::I(%s)", r_bound_value(unclass(value))))
    if (is.character(value)) return(if (length(value) == 1L) r_string(value) else r_character_vector(value))
    if (is.logical(value)) return(if (isTRUE(value)) "TRUE" else "FALSE")
    if (is.integer(value)) return(sprintf("%dL", value))
    if (is.double(value) && length(value) == 1L && is.finite(value)) return(r_number(value))
    if (is.list(value)) {
      values <- vapply(value, r_bound_value, character(1L), USE.NAMES = FALSE)
      body <- paste(values, collapse = ", ")
      if (is.null(names(value))) return(sprintf("base::list(%s)", body))
      return(sprintf(
        "base::structure(base::list(%s), names = %s)",
        body,
        r_character_vector(names(value))
      ))
    }
    abort("runtime_error", "The bound R operation value cannot be serialized")
  }

  by_example_code_helper_lines <- function() {
    helpers <- list(
      by_example_json_integer_text = by_example_json_integer_text,
      by_example_utf8_scalar = by_example_utf8_scalar,
      by_example_decimal_digit_zeroes = by_example_decimal_digit_zeroes,
      by_example_decimal_digit_pattern = by_example_decimal_digit_pattern,
      by_example_decimal_digit_text = by_example_decimal_digit_text,
      by_example_datetime_parts = by_example_datetime_parts,
      by_example_format_datetime_parts = by_example_format_datetime_parts,
      by_example_slice_scalar = by_example_slice_scalar,
      by_example_split_part_scalar = by_example_split_part_scalar,
      by_example_regex_extract_scalar = by_example_regex_extract_scalar,
      by_example_regex_replace_scalar = by_example_regex_replace_scalar,
      by_example_normalize_integer_text = by_example_normalize_integer_text,
      by_example_abs_integer_compare = by_example_abs_integer_compare,
      by_example_abs_integer_add = by_example_abs_integer_add,
      by_example_abs_integer_subtract = by_example_abs_integer_subtract,
      by_example_abs_integer_multiply = by_example_abs_integer_multiply,
      by_example_signed_integer_binary = by_example_signed_integer_binary,
      by_example_checked_integer_text = by_example_checked_integer_text,
      by_example_integer64_text = by_example_integer64_text,
      .ow_by_example_evaluate = generated_by_example_evaluate
    )
    helper_lines <- unlist(lapply(names(helpers), function(name) {
      c(
        sprintf("  %s <-", name),
        paste0("  ", deparse(helpers[[name]], width.cutoff = 500L))
      )
    }), use.names = FALSE)
    c(
      helper_lines,
      "  .ow_by_example_normalize_frame_names <- function(.ow_frame) {",
      "    .ow_raw_names <- base::attr(.ow_frame, \"names\", exact = TRUE)",
      "    .ow_name_count <- .ow_storage_length(.ow_frame)",
      "    if (!base::is.character(.ow_raw_names) || base::length(base::unclass(.ow_raw_names)) != .ow_name_count) base::stop(\"Open Wrangler generated R received malformed dataframe names\", call. = FALSE)",
      "    .ow_plain_names <- base::unclass(.ow_raw_names)",
      "    base::vapply(base::seq_len(.ow_name_count), function(.ow_name_index) {",
      "      .ow_name <- base::.subset2(.ow_plain_names, .ow_name_index)",
      "      if (base::length(.ow_name) != 1L || base::is.na(.ow_name) || base::identical(base::Encoding(.ow_name), \"bytes\")) base::stop(\"Open Wrangler generated R received malformed dataframe names\", call. = FALSE)",
      "      .ow_name_from <- if (base::identical(base::Encoding(.ow_name), \"latin1\")) \"latin1\" else \"UTF-8\"",
      "      .ow_name_utf8 <- base::iconv(.ow_name, from = .ow_name_from, to = \"UTF-8\", sub = NA_character_)",
      sprintf(
        "      if (base::is.na(.ow_name_utf8) || base::nchar(.ow_name_utf8, type = \"bytes\") > %dL) base::stop(\"Open Wrangler generated R received an invalid or oversized dataframe name\", call. = FALSE)",
        maximum_name_bytes
      ),
      "      .ow_name_utf8",
      "    }, base::character(1L), USE.NAMES = FALSE)",
      "  }"
    )
  }

  lookup_code_helper_lines <- function(frame_contract, formats) {
    helpers <- frame_contract$lookup_columns_helpers
    lines <- c("  .ow_lookup_helpers <- local({", "    for (nm in names(.ow_library_helpers)) assign(nm, .ow_library_helpers[[nm]])")
    for (name in names(helpers)) {
      lines <- c(lines, sprintf("    `%s` <-", name), paste0("    ", deparse(helpers[[name]], width.cutoff = 500L)))
    }
    lines <- c(lines,
      "    list(read = lookup_columns_read, values = lookup_columns_values, append = lookup_columns_append)",
      "  })",
      paste0("  require_package <- ", paste(deparse(frame_contract$require_package, width.cutoff = 100L), collapse = "\n"))
    )
    if (any(formats %in% c("csv", "tsv"))) {
      lines <- c(
        lines,
        r_delimited_source_helper_lines("  "),
        "  .ow_lookup_read_csv <- function(path, delimiter = \",\") {",
        "    read_delimited_source(path, TRUE, delimiter, \"\\\"\", \"utf-8\")",
        "  }"
      )
    }
    if ("parquet" %in% formats) {
      lines <- c(lines,
        paste0("  .ow_require_arrow <- ", paste(deparse(frame_contract$require_arrow, width.cutoff = 100L), collapse = "\n")),
        paste0("  .ow_require_nanoparquet <- ", paste(deparse(frame_contract$require_nanoparquet, width.cutoff = 100L), collapse = "\n")),
        paste0("  .ow_lookup_read_parquet <- ", paste(deparse(load_parquet_source, width.cutoff = 100L), collapse = "\n"))
      )
    }
    if ("jsonl" %in% formats) {
      lines <- c(lines, paste0("  .ow_lookup_read_jsonl <- ", paste(deparse(load_jsonl_source, width.cutoff = 100L), collapse = "\n")))
    }
    lines
  }

  lookup_reader_call <- function(file, maximum_columns) {
    path <- r_string(file$path)
    switch(file$format,
      csv = sprintf(".ow_lookup_read_csv(%s, \",\")", path),
      tsv = sprintf(".ow_lookup_read_csv(%s, \"\\t\")", path),
      parquet = sprintf(".ow_lookup_read_parquet(%s, require_arrow = .ow_require_arrow, require_clock = .ow_clock_helpers$clock_require, require_nanoparquet = .ow_require_nanoparquet, require_package = require_package)", path),
      jsonl = sprintf(".ow_lookup_read_jsonl(%s, require_package = require_package)", path)
    )
  }

  library_code_helper_lines <- function(frame_contract, library, bound_plan) {
    if (identical(library, "base")) {
      return(c('  .ow_library <- "base"', "  .ow_library_helpers <- base::list()"))
    }
    needed <- "require_r_library"
    kinds <- vapply(bound_plan, `[[`, character(1L), "kind")
    if (any(kinds %in% c("sortRows", "filterRows", "dropMissingRows", "dropDuplicates", "extractStructFields", "explodeList"))) needed <- c(needed, "library_rows")
    if (any(kinds %in% c("dropColumns", "selectColumns", "oneHotEncode", "multiLabelBinarize"))) needed <- c(needed, "library_columns")
    if ("renameColumn" %in% kinds) needed <- c(needed, "library_rename")
    if (any(vapply(bound_plan, function(step) identical(step$kind, "sortRows") ||
      (identical(step$kind, "filterRows") && length(step$filterModel$sort) > 0L) ||
      (identical(step$kind, "fillMissingValues") && step$replacement$kind %in% c("directional", "linearInterpolation")), logical(1L)))) needed <- c(needed, "library_order")
    if (any(kinds %in% c("dropDuplicates", "markDuplicates"))) needed <- c(needed, "library_duplicates")
    if ("groupBy" %in% kinds || any(vapply(bound_plan, function(step) identical(step$kind, "fillMissingValues") && identical(step$replacement$kind, "groupedStatistic"), logical(1L)))) needed <- c(needed, "library_group_apply")
    if ("pivotLonger" %in% kinds) needed <- c(needed, "library_pivot_longer")
    if ("pivotWider" %in% kinds) needed <- c(needed, "library_pivot_wider")
    if (any(!kinds %in% c("sortRows", "filterRows", "dropMissingRows", "dropDuplicates", "dropColumns", "selectColumns", "renameColumn", "groupBy", "pivotLonger", "pivotWider", "customCode"))) needed <- c(needed, "library_assign")
    helpers <- frame_contract$library_helpers_for(unique(needed))
    lines <- c(sprintf("  .ow_library <- %s", r_string(library)), "  .ow_library_helpers <- local({")
    for (name in names(helpers)) {
      lines <- c(lines, sprintf("    `%s` <-", name), paste0("    ", deparse(helpers[[name]], width.cutoff = 500L)))
    }
    c(lines,
      sprintf("    list(%s)", paste(sprintf("`%s` = `%s`", names(helpers), names(helpers)), collapse = ", ")),
      "  })",
      "  .ow_library_helpers$require_r_library(.ow_library)"
    )
  }

  clock_code_helper_lines <- function(frame_contract) {
    helpers <- frame_contract$clock_helpers[setdiff(names(frame_contract$clock_helpers), "clock_parse")]
    lines <- "  .ow_clock_helpers <- local({"
    for (name in names(helpers)) {
      lines <- c(lines, sprintf("    `%s` <-", name), paste0("    ", deparse(helpers[[name]], width.cutoff = 500L)))
    }
    c(lines,
      sprintf("    list(%s)", paste(sprintf("`%s` = `%s`", names(helpers), names(helpers)), collapse = ", ")),
      "  })"
    )
  }

  # Readable, type-checked R generated code compiler (docs/architecture.md)
  r_strip_two_spaces <- function(lines) {
    split_lines <- unlist(strsplit(lines, "\n", fixed = TRUE), use.names = FALSE)
    sub("^  ", "", split_lines)
  }

  r_sanitize_identifier_lines <- function(lines) {
    lines <- gsub("(?<![A-Za-z0-9_])\\.ow_(next|in|for|if|else|repeat|while|function|break)(?![A-Za-z0-9_])", "\\1_val", lines, perl = TRUE)
    lines <- gsub("(?<![A-Za-z0-9_])\\.ow_([A-Za-z0-9_]+)", "\\1", lines, perl = TRUE)
    lines <- gsub("Open Wrangler's ", "the ", lines, fixed = TRUE)
    gsub("Open Wrangler ", "", lines, fixed = TRUE)
  }

  r_delimited_source_helper_lines <- function(indent = "") {
    lines <- c(
      "# Preserve carriage returns inside quoted CSV fields, parse, and restore them.",
      "read_delimited_source <- function(path, header, delimiter, quote_char, encoding = \"utf-8\") {",
      "  bytes <- readBin(path, \"raw\", n = file.info(path)$size)",
      "  text <- if (encoding %in% c(\"utf-8\", \"utf8\")) rawToChar(bytes) else if (encoding == \"utf8-lossy\") iconv(list(bytes), from = \"UTF-8\", to = \"UTF-8\", sub = \"\\ufffd\")[[1L]] else iconv(list(bytes), from = encoding, to = \"UTF-8\")[[1L]]",
      "  text <- sub(\"^\\ufeff\", \"\", text)",
      "  if (!(delimiter %in% c(\" \", \"\\t\"))) text <- sub(\"^(?:[ \\t]*(?:\\r\\n|\\r|\\n))+\", \"\", text, perl = TRUE)",
      "  raw <- charToRaw(text)",
      "  quotes <- if (nzchar(quote_char)) which(raw == charToRaw(quote_char)) else integer()",
      "  cr <- which(raw == as.raw(13L))",
      "  inside <- if (length(quotes) && length(cr)) cr[findInterval(cr, quotes) %% 2L == 1L] else integer()",
      "  marker <- NULL",
      "  if (length(inside)) {",
      "    cp <- 57344L",
      "    while (grepl(intToUtf8(cp), text, fixed = TRUE)) cp <- cp + 1L",
      "    marker <- intToUtf8(cp)",
      "    mb <- charToRaw(marker)",
      "    delta <- integer(length(raw))",
      "    delta[inside] <- length(mb) - 1L",
      "    idx <- seq_along(raw) + c(0L, cumsum(delta))[seq_along(raw)]",
      "    out <- raw(length(raw) + sum(delta))",
      "    out[idx] <- raw",
      "    out[rep(idx[inside], each = length(mb)) + rep(seq_len(length(mb)) - 1L, times = length(inside))] <- mb",
      "    text <- rawToChar(out)",
      "  }",
      "  frame <- utils::read.table(text = text, header = header, sep = delimiter, quote = quote_char, dec = \".\", row.names = NULL, fill = FALSE, comment.char = \"\", check.names = FALSE, stringsAsFactors = FALSE, blank.lines.skip = TRUE, na.strings = c(\"\", \"NA\"), numerals = \"no.loss\", encoding = \"UTF-8\")",
      "  if (!is.null(marker)) {",
      "    names(frame) <- gsub(marker, \"\\r\", names(frame), fixed = TRUE)",
      "    for (index in seq_along(frame)) if (is.character(frame[[index]])) frame[[index]] <- gsub(marker, \"\\r\", frame[[index]], fixed = TRUE)",
      "  }",
      "  frame",
      "}"
    )
    paste0(indent, lines)
  }

  r_deparse_helper_lines <- function(fn, name, comment, renames = NULL) {
    body <- deparse(fn, width.cutoff = 500L)
    body[[1L]] <- paste0(name, " <- ", body[[1L]])
    body <- r_sanitize_identifier_lines(body)
    if (!is.null(renames)) {
      for (old in names(renames)) {
        body <- gsub(paste0("(?<![A-Za-z0-9_.])", old, "(?![A-Za-z0-9_.])"), renames[[old]], body, perl = TRUE)
      }
    }
    c(paste0("# ", comment), body)
  }

  new_r_script <- function() {
    env <- new.env(parent = emptyenv())
    env$helpers <- list()
    env$blocks <- list()
    env$standalone <- FALSE
    env$add_helper <- function(name, comment, lines) {
      if (is.null(env$helpers[[name]])) {
        env$helpers[[name]] <- c(paste0("# ", comment), lines)
      }
      invisible(NULL)
    }
    env$add_raw_helper <- function(name, lines) {
      if (is.null(env$helpers[[name]])) {
        out <- character()
        for (line in lines) {
          if (grepl("^[a-z][a-z0-9_]* <- function\\(", line, perl = TRUE)) {
            if (length(out) == 0L || !grepl("^# ", out[[length(out)]], perl = TRUE)) {
              fn_nm <- sub(" <- function\\(.*$", "", line)
              out <- c(out, sprintf("# Helper %s for %s.", fn_nm, name))
            }
          }
          out <- c(out, line)
        }
        env$helpers[[name]] <- out
      }
      invisible(NULL)
    }
    env$add_step <- function(kind, lines) {
      if (length(lines) == 0L) return(invisible(NULL))
      definition <- openwrangler_operation_catalog[[kind]]
      title <- if (is.null(definition)) kind else definition$title
      env$blocks[[length(env$blocks) + 1L]] <- c(paste0("# ", title), lines)
      invisible(NULL)
    }
    env$add_block <- function(lines) {
      if (length(lines) == 0L) return(invisible(NULL))
      env$blocks[[length(env$blocks) + 1L]] <- lines
      invisible(NULL)
    }
    env$render <- function(variable_name, result_name, file_read_lines = NULL, preamble_lines = NULL) {
      r_binding_sym <- function(nm) {
        if (is.character(nm) && length(nm) == 1L && nzchar(nm) && identical(make.names(nm), nm)) return(nm)
        if (is.character(nm) && length(nm) == 1L && nzchar(nm) && !grepl("[`\\\\\\r\\n]", nm, perl = TRUE)) {
          return(paste0("`", nm, "`"))
        }
        NULL
      }
      body <- character()
      if (length(preamble_lines) > 0L) {
        body <- c(body, paste0("  ", preamble_lines), "")
      }
      if (length(env$helpers) > 0L) {
        for (h in env$helpers) {
          body <- c(body, paste0("  ", h), "")
        }
      }
      for (b in env$blocks) {
        body <- c(body, paste0("  ", b), "")
      }
      body <- c(body, "  df")
      result_sym <- r_binding_sym(result_name)
      if (is.null(file_read_lines)) {
        var_sym <- r_binding_sym(variable_name)
        call_expr <- if (!is.null(var_sym)) {
          sprintf("clean_data(%s)", var_sym)
        } else {
          sprintf("clean_data(get(%s, inherits = FALSE))", r_string(variable_name))
        }
        invoke_lines <- if (!is.null(result_sym)) {
          sprintf("%s <- %s", result_sym, call_expr)
        } else {
          sprintf("assign(%s, %s, inherits = FALSE)", r_string(result_name), call_expr)
        }
      } else {
        clean_read <- r_strip_two_spaces(file_read_lines)
        invoke_lines <- c(
          clean_read,
          if (!is.null(result_sym)) {
            sprintf("%s <- clean_data(source_df)", result_sym)
          } else {
            sprintf("assign(%s, clean_data(source_df), inherits = FALSE)", r_string(result_name))
          }
        )
      }
      paste(
        c(
          "clean_data <- function(df) {",
          body,
          "}",
          "",
          invoke_lines,
          ""
        ),
        collapse = "\n"
      )
    }
    env$render_standalone <- function(preamble_lines = NULL) {
      body <- character()
      if (length(preamble_lines) > 0L) {
        body <- c(body, paste0("  ", preamble_lines), "")
      }
      if (length(env$helpers) > 0L) {
        for (h in env$helpers) {
          body <- c(body, paste0("  ", h), "")
        }
      }
      for (b in env$blocks) {
        body <- c(body, paste0("  ", b), "")
      }
      body <- c(body, "  df")
      paste(c("clean_data <- function(df) {", body, "}"), collapse = "\n")
    }
    env
  }

  r_add_copy_frame_helper <- function(script, preserve_dt_names = FALSE, canonical_names = TRUE, standalone = FALSE) {
    if (standalone) {
      script$add_helper(
        "copy_frame",
        "Copy the input data frame without modifying the caller's object.",
        c(
          "copy_frame <- function(df) {",
          "  if (inherits(df, \"indexed_frame\")) df <- collapse::unindex(df)",
          "  if (inherits(df, \"data.table\")) data.table::copy(df) else df",
          "}"
        )
      )
      return(invisible(NULL))
    }
    dt_lines <- if (preserve_dt_names) {
      c(
        "    el_names <- lapply(seq_along(df), function(i) attr(.subset2(df, i), \"names\", exact = TRUE))",
        "    out <- data.table::copy(df)",
        "    for (i in seq_along(el_names)) if (!is.null(el_names[[i]])) data.table::setattr(.subset2(out, i), \"names\", el_names[[i]])"
      )
    } else {
      "    out <- data.table::copy(df)"
    }
    name_line <- if (canonical_names) "; attr(out, \"names\") <- enc2utf8(as.character(names(out)))" else ""
    script$add_helper(
      "copy_frame",
      "Copy and normalize the input data frame without modifying the caller's object.",
      c(
        "copy_frame <- function(df) {",
        "  if (inherits(df, \"indexed_frame\")) df <- collapse::unindex(df)",
        "  if (inherits(df, \"data.table\")) {",
        dt_lines,
        "    for (nm in setdiff(names(attributes(out)), c(\"names\", \"row.names\", \"class\", \".internal.selfref\", \"sorted\"))) data.table::setattr(out, nm, NULL)",
        "    sk <- attr(out, \"sorted\", exact = TRUE); if (!is.null(sk)) data.table::setattr(out, \"sorted\", as.character(sk))",
        "    data.table::setattr(out, \"class\", c(\"data.table\", \"data.frame\")); return(out)",
        "  }",
        "  out <- df; for (nm in setdiff(names(attributes(out)), c(\"names\", \"row.names\", \"class\"))) attr(out, nm) <- NULL",
        "  rn <- .row_names_info(out, 0L); if (is.integer(rn) && length(rn) == 2L && is.na(rn[[1L]]) && rn[[2L]] > 0L) attr(out, \"row.names\") <- .set_row_names(rn[[2L]])",
        sprintf("  class(out) <- if (inherits(df, \"tbl_df\")) c(\"tbl_df\", \"tbl\", \"data.frame\") else \"data.frame\"%s; out", name_line),
        "}"
      )
    )
  }

  r_add_restore_frame_helper <- function(script, feature = NULL) {
    if (isTRUE(script$standalone)) {
      script$add_helper(
        "restore_frame",
        "Normalize a standalone data frame result.",
        c(
          "restore_frame <- function(out, template, rows = NULL, kept_names = NULL, renamed = NULL, assigned = NULL) {",
          "  as.data.frame(out)",
          "}"
        )
      )
      return(invisible(NULL))
    }
    feats <- unique(c(if (is.null(script$restore_features)) character() else script$restore_features, as.character(feature)))
    script$restore_features <- feats
    has_rows <- "rows" %in% feats
    has_kept <- "kept_names" %in% feats
    has_renamed <- "renamed" %in% feats
    has_assigned <- "assigned" %in% feats
    has_clock <- isTRUE(script$has_clock)
    params <- c(
      "out", "template",
      if (has_rows) "rows = NULL",
      if (has_kept) "kept_names = NULL",
      if (has_renamed) "renamed = NULL",
      if (has_assigned) "assigned = NULL"
    )
    dt_key_updates <- c(
      if (has_renamed) "      if (!is.null(renamed)) keys[keys == renamed[[1L]]] <- renamed[[2L]]",
      if (has_assigned) "      if (!is.null(assigned) && assigned %in% keys) { k <- match(assigned, keys); keys <- if (k == 1L) NULL else keys[seq_len(k - 1L)] }",
      if (has_kept) "      if (!is.null(kept_names)) { ok <- keys %in% kept_names; keys <- if (all(ok)) keys else if (which(!ok)[[1L]] == 1L) NULL else keys[seq_len(which(!ok)[[1L]] - 1L)] }",
      if (has_rows) "      if (!is.null(rows) && is.unsorted(rows)) keys <- NULL"
    )
    n_out_expr <- if (has_clock) {
      "if (length(cols) == 0L) nrow(out) else if (inherits(cols[[1L]], \"clock_time_point\")) vctrs::vec_size(cols[[1L]]) else length(unclass(cols[[1L]]))"
    } else {
      "nrow(out)"
    }
    rn_lines <- if (has_rows) {
      c(
        "  rn <- .row_names_info(template, 0L)",
        sprintf("  out_rn <- if (!identical(cls, \"data.frame\") || (!is.null(rows) && anyDuplicated(rows))) c(NA_integer_, -as.integer(%s)) else if (is.null(rows)) rn else if (is.integer(rn) && length(rn) == 2L && is.na(rn[[1L]])) seq_len(abs(rn[[2L]]))[rows] else rn[rows]", n_out_expr)
      )
    } else {
      sprintf("  out_rn <- if (identical(cls, \"data.frame\")) .row_names_info(template, 0L) else c(NA_integer_, -as.integer(%s))", n_out_expr)
    }
    el_src_line <- if (has_renamed) {
      "    src_nm <- if (!is.null(renamed) && identical(out_names[[i]], renamed[[2L]])) renamed[[1L]] else out_names[[i]]"
    } else {
      "    src_nm <- out_names[[i]]"
    }
    el_skip_cond <- if (has_assigned) {
      "(!is.null(assigned) && identical(out_names[[i]], assigned)) || !(src_nm %in% names(template))"
    } else {
      "!(src_nm %in% names(template))"
    }
    el_assign_expr <- if (has_rows) "if (is.null(rows)) el_nm else el_nm[rows]" else "el_nm"
    script$helpers[["restore_frame"]] <- NULL
    script$add_helper(
      "restore_frame",
      "Preserve the input data frame class, row names, and data.table key.",
      c(
        sprintf("restore_frame <- function(%s) {", paste(params, collapse = ", ")),
        "  if (inherits(template, \"data.table\")) {",
        "    nms <- names(out); dt <- unclass(out); attributes(dt) <- NULL; names(dt) <- nms; data.table::setDT(dt); data.table::setnames(dt, nms)",
        "    keys <- attr(template, \"sorted\", exact = TRUE)",
        "    if (!is.null(keys)) {",
        dt_key_updates,
        "      data.table::setattr(dt, \"sorted\", keys)",
        "    }",
        "    return(dt)",
        "  }",
        "  out_names <- names(out)[seq_along(out)]; cols <- unclass(out)[seq_along(out_names)]",
        "  cls <- if (inherits(template, \"tbl_df\")) c(\"tbl_df\", \"tbl\", \"data.frame\") else \"data.frame\"",
        rn_lines,
        "  for (i in seq_along(cols)) {",
        el_src_line,
        sprintf("    if (%s) next", el_skip_cond),
        sprintf("    el_nm <- attr(template[[src_nm]], \"names\", exact = TRUE); if (!is.null(el_nm) && is.null(attr(cols[[i]], \"names\", exact = TRUE))) attr(cols[[i]], \"names\") <- %s", el_assign_expr),
        "  }",
        "  structure(cols, names = out_names, row.names = out_rn, class = cls)",
        "}"
      )
    )
  }

  r_add_slice_rows_helper <- function(script, library) {
    if (isTRUE(script$simple_plain_df)) {
      if (identical(library, "base")) {
        script$add_helper(
          "slice_rows",
          "Select rows by position.",
          c("slice_rows <- function(df, rows) {", "  df[rows, , drop = FALSE]", "}")
        )
      } else {
        call_line <- switch(
          library,
          dplyr = "  out <- dplyr::slice(df, rows)",
          data.table = "  out <- as.data.frame(data.table::as.data.table(df)[rows])",
          "  out <- collapse::ss(df, rows)"
        )
        script$add_helper(
          "slice_rows",
          "Select rows by position.",
          c(
            "slice_rows <- function(df, rows) {",
            call_line,
            "  attr(out, \"row.names\") <- if (length(rows) == 0L) integer() else if (anyDuplicated(rows)) c(NA_integer_, -length(rows)) else as.integer(rows)",
            "  out",
            "}"
          )
        )
      }
      return(invisible(NULL))
    }
    if (identical(library, "base")) {
      script$add_helper(
        "slice_rows",
        "Select rows by position while keeping the data frame class.",
        c(
          "slice_rows <- function(df, rows) {",
          "  if (inherits(df, \"data.table\")) df[rows] else df[rows, , drop = FALSE]",
          "}"
        )
      )
    } else if (isTRUE(script$standalone)) {
      script$add_helper(
        "slice_rows",
        "Select rows by position in a standalone data frame.",
        c(
          "slice_rows <- function(df, rows) {",
          "  as.data.frame(df)[rows, , drop = FALSE]",
          "}"
        )
      )
    } else if (identical(library, "dplyr")) {
      r_add_restore_frame_helper(script, "rows")
      script$add_helper(
        "slice_rows",
        "Select rows with dplyr while preserving the input data frame class.",
        c(
          "slice_rows <- function(df, rows) {",
          "  restore_frame(dplyr::dplyr_row_slice(df, rows), df, rows = rows)",
          "}"
        )
      )
    } else if (identical(library, "data.table")) {
      r_add_restore_frame_helper(script, "rows")
      dt_body <- if (isTRUE(script$has_clock)) {
        c(
          "  clk <- which(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))",
          "  saved <- if (length(clk) > 0L) lapply(clk, function(i) if (identical(rows, seq_len(nrow(df)))) df[[i]] else vctrs::vec_slice(df[[i]], rows)) else list()",
          "  work <- if (length(clk) > 0L) { tmp <- df; for (i in clk) tmp[[i]] <- seq_len(nrow(df)); tmp } else df",
          "  dt <- if (inherits(work, \"data.table\")) work else data.table::as.data.table(work)",
          "  out <- restore_frame(dt[rows], df, rows = rows)",
          "  if (length(clk) > 0L) { cols <- unclass(out); for (k in seq_along(clk)) cols[[clk[[k]]]] <- saved[[k]]; attributes(cols) <- attributes(out); out <- cols }",
          "  out"
        )
      } else {
        c(
          "  dt <- if (inherits(df, \"data.table\")) df else data.table::as.data.table(df)",
          "  restore_frame(dt[rows], df, rows = rows)"
        )
      }
      script$add_helper(
        "slice_rows",
        "Select rows with data.table while preserving the input data frame class.",
        c("slice_rows <- function(df, rows) {", dt_body, "}")
      )
    } else {
      r_add_restore_frame_helper(script, "rows")
      col_body <- if (isTRUE(script$has_clock)) {
        c(
          "  clk <- which(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))",
          "  saved <- if (length(clk) > 0L) lapply(clk, function(i) if (identical(rows, seq_len(nrow(df)))) df[[i]] else vctrs::vec_slice(df[[i]], rows)) else list()",
          "  work <- if (length(clk) > 0L) { tmp <- df; for (i in clk) tmp[[i]] <- seq_len(nrow(df)); tmp } else df",
          "  out <- restore_frame(collapse::ss(work, rows), df, rows = rows)",
          "  if (length(clk) > 0L) { cols <- unclass(out); for (k in seq_along(clk)) cols[[clk[[k]]]] <- saved[[k]]; attributes(cols) <- attributes(out); out <- cols }",
          "  out"
        )
      } else {
        "  restore_frame(collapse::ss(df, rows), df, rows = rows)"
      }
      script$add_helper(
        "slice_rows",
        "Select rows with collapse while preserving the input data frame class.",
        c("slice_rows <- function(df, rows) {", col_body, "}")
      )
    }
  }

  r_add_assign_column_helper <- function(script, library) {
    if (isTRUE(script$simple_plain_df)) {
      script$add_helper(
        "assign_column",
        "Add or replace a column in the data frame.",
        c(
          "assign_column <- function(df, target, value) {",
          "  df[[target]] <- value",
          "  df",
          "}"
        )
      )
      return(invisible(NULL))
    }
    if (isTRUE(script$standalone)) {
      script$add_helper(
        "assign_column",
        "Add or replace a column in the data frame.",
        c(
          "assign_column <- function(df, target, value) {",
          "  df <- as.data.frame(df)",
          "  df[[target]] <- value",
          "  df",
          "}"
        )
      )
      return(invisible(NULL))
    }
    has_clock <- isTRUE(script$has_clock)
    is_pos <- isTRUE(script$positional)
    el_line <- if (has_clock) {
      "  el_names <- if (inherits(value, \"clock_time_point\")) NULL else attr(value, \"names\", exact = TRUE)"
    } else {
      "  el_names <- attr(value, \"names\", exact = TRUE)"
    }
    if (identical(library, "base")) {
      script$add_helper(
        "assign_column",
        "Add or replace a column while keeping the data frame class and column names.",
        c(
          "assign_column <- function(df, target, value) {",
          "  if (inherits(df, \"data.table\")) {",
          "    el_names <- attr(value, \"names\", exact = TRUE)",
          "    data.table::set(df, j = target, value = value)",
          "    if (!is.null(el_names)) data.table::setattr(df[[target]], \"names\", el_names)",
          "    return(df)",
          "  }",
          "  if (is.character(target) && !(target %in% names(df))) {",
          "    cols <- unclass(df)",
          "    cols[[length(cols) + 1L]] <- value",
          "    return(structure(cols, names = c(names(df), target), row.names = .row_names_info(df, 0L), class = class(df)))",
          "  }",
          "  df[[target]] <- value",
          "  df",
          "}"
        )
      )
    } else if (identical(library, "dplyr")) {
      r_add_restore_frame_helper(script, "assigned")
      script$add_helper(
        "assign_column",
        "Add or replace a column with dplyr while preserving the input data frame class.",
        c(
          "assign_column <- function(df, target, value) {",
          el_line,
          if (is_pos) c(
            "  if (is.numeric(target)) {",
            "    out <- df; out[[target]] <- value",
            "    out <- restore_frame(out, df, assigned = names(df)[[target]])",
            "    if (!is.null(el_names)) attr(out[[target]], \"names\") <- el_names",
            "    return(out)",
            "  }"
          ),
          "  out <- restore_frame(do.call(dplyr::mutate, c(list(.data = df), stats::setNames(list(value), target))), df, assigned = target)",
          "  if (!is.null(el_names) && is.null(attr(out[[target]], \"names\", exact = TRUE))) {",
          "    cols <- unclass(out); attr(cols[[match(target, names(out))]], \"names\") <- el_names; attributes(cols) <- attributes(out); out <- cols",
          "  }",
          "  out",
          "}"
        )
      )
    } else if (identical(library, "data.table")) {
      r_add_restore_frame_helper(script, "assigned")
      assigned_nm_line <- if (is_pos) "  assigned_nm <- if (is.numeric(target)) names(df)[[target]] else target" else "  assigned_nm <- target"
      script$add_helper(
        "assign_column",
        "Add or replace a column with data.table while preserving the input data frame class.",
        c(
          "assign_column <- function(df, target, value) {",
          el_line,
          assigned_nm_line,
          if (has_clock) c(
            "  if (inherits(value, \"clock_time_point\") || any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    cols <- unclass(df)",
            "    pos <- if (is.numeric(target)) target else match(target, names(df))",
            "    if (is.na(pos)) { cols[[length(cols) + 1L]] <- value; nms <- c(names(df), target) } else { cols[[pos]] <- value; nms <- names(df) }",
            "    out <- structure(cols, names = nms, row.names = .row_names_info(df, 0L), class = class(df))",
            "    return(restore_frame(out, df, assigned = assigned_nm))",
            "  }"
          ),
          "  dt <- if (inherits(df, \"data.table\")) df else data.table::as.data.table(df)",
          "  data.table::set(dt, j = target, value = value)",
          "  if (!is.null(el_names)) data.table::setattr(dt[[target]], \"names\", el_names)",
          "  out <- restore_frame(dt, df, assigned = assigned_nm)",
          "  if (!is.null(el_names) && !inherits(out, \"data.table\") && is.null(attr(out[[assigned_nm]], \"names\", exact = TRUE))) {",
          "    cols <- unclass(out); attr(cols[[match(assigned_nm, names(out))]], \"names\") <- el_names; attributes(cols) <- attributes(out); out <- cols",
          "  }",
          "  out",
          "}"
        )
      )
    } else {
      r_add_restore_frame_helper(script, "assigned")
      script$add_helper(
        "assign_column",
        "Add or replace a column with collapse while preserving the input data frame class.",
        c(
          "assign_column <- function(df, target, value) {",
          el_line,
          if (has_clock) c(
            "  assigned_nm <- if (is.numeric(target)) names(df)[[target]] else target",
            "  if (inherits(value, \"clock_time_point\") || any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    cols <- unclass(df)",
            "    pos <- if (is.numeric(target)) target else match(target, names(df))",
            "    if (is.na(pos)) { cols[[length(cols) + 1L]] <- value; nms <- c(names(df), target) } else { cols[[pos]] <- value; nms <- names(df) }",
            "    out <- structure(cols, names = nms, row.names = .row_names_info(df, 0L), class = class(df))",
            "    return(restore_frame(out, df, assigned = assigned_nm))",
            "  }"
          ),
          if (is_pos) c(
            "  if (is.numeric(target)) {",
            "    out <- df; out[[target]] <- value",
            "    out <- restore_frame(out, df, assigned = names(df)[[target]])",
            "    if (!is.null(el_names)) attr(out[[target]], \"names\") <- el_names",
            "    return(out)",
            "  }"
          ),
          "  out <- restore_frame(collapse::`ftransform<-`(df, value = stats::setNames(list(value), target)), df, assigned = target)",
          "  if (!is.null(el_names) && is.null(attr(out[[target]], \"names\", exact = TRUE))) {",
          "    cols <- unclass(out); attr(cols[[match(target, names(out))]], \"names\") <- el_names; attributes(cols) <- attributes(out); out <- cols",
          "  }",
          "  out",
          "}"
        )
      )
    }
  }

  r_add_select_columns_helper <- function(script, library) {
    if (isTRUE(script$simple_plain_df)) {
      body <- switch(
        library,
        dplyr = "  dplyr::select(df, dplyr::all_of(cols))",
        data.table = "  as.data.frame(data.table::as.data.table(df)[, cols, with = FALSE])",
        collapse = "  collapse::fselect(df, cols)",
        "  df[, cols, drop = FALSE]"
      )
      script$add_helper(
        "select_columns",
        "Select columns from the data frame.",
        c("select_columns <- function(df, cols) {", body, "}")
      )
      return(invisible(NULL))
    }
    has_clock <- isTRUE(script$has_clock)
    if (identical(library, "base")) {
      script$add_helper(
        "select_columns",
        "Select columns while preserving the input data frame class.",
        c(
          "select_columns <- function(df, cols) {",
          "  if (inherits(df, \"data.table\")) return(df[, cols, with = FALSE])",
          "  pos <- if (is.numeric(cols)) cols else match(cols, names(df))",
          "  structure(unclass(df)[pos], names = names(df)[pos], row.names = .row_names_info(df, 0L), class = class(df))",
          "}"
        )
      )
    } else if (identical(library, "dplyr")) {
      r_add_restore_frame_helper(script, "kept_names")
      script$add_helper(
        "select_columns",
        "Select columns with dplyr while preserving the input data frame class.",
        c(
          "select_columns <- function(df, cols) {",
          "  out <- dplyr::select(df, dplyr::all_of(cols))",
          "  restore_frame(out, df, kept_names = names(out))",
          "}"
        )
      )
    } else if (identical(library, "data.table")) {
      r_add_restore_frame_helper(script, "kept_names")
      script$add_helper(
        "select_columns",
        "Select columns with data.table while preserving the input data frame class.",
        c(
          "select_columns <- function(df, cols) {",
          if (has_clock) c(
            "  if (any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    pos <- if (is.numeric(cols)) cols else match(cols, names(df))",
            "    out <- structure(unclass(df)[pos], names = names(df)[pos], row.names = .row_names_info(df, 0L), class = class(df))",
            "    return(restore_frame(out, df, kept_names = names(out)))",
            "  }"
          ),
          "  dt <- if (inherits(df, \"data.table\")) df else data.table::as.data.table(df)",
          "  out <- dt[, cols, with = FALSE]",
          "  restore_frame(out, df, kept_names = names(out))",
          "}"
        )
      )
    } else {
      r_add_restore_frame_helper(script, "kept_names")
      script$add_helper(
        "select_columns",
        "Select columns with collapse while preserving the input data frame class.",
        c(
          "select_columns <- function(df, cols) {",
          if (has_clock) c(
            "  if (any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    pos <- if (is.numeric(cols)) cols else match(cols, names(df))",
            "    out <- structure(unclass(df)[pos], names = names(df)[pos], row.names = .row_names_info(df, 0L), class = class(df))",
            "    return(restore_frame(out, df, kept_names = names(out)))",
            "  }"
          ),
          "  out <- collapse::ss(df, j = cols)",
          "  restore_frame(out, df, kept_names = names(out))",
          "}"
        )
      )
    }
  }

  r_add_rename_column_helper <- function(script, library) {
    if (isTRUE(script$simple_plain_df)) {
      body <- switch(
        library,
        dplyr = c(
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  do.call(dplyr::rename, c(list(.data = df), stats::setNames(list(pos), new_name)))"
        ),
        data.table = c(
          "  dt <- data.table::as.data.table(df)",
          "  data.table::setnames(dt, old = old, new = new_name)",
          "  as.data.frame(dt)"
        ),
        collapse = "  collapse::frename(df, new_name, cols = old, .nse = FALSE)",
        c(
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  names(df)[[pos]] <- new_name",
          "  df"
        )
      )
      script$add_helper(
        "rename_column",
        "Rename a column in the data frame.",
        c("rename_column <- function(df, old, new_name) {", body, "}")
      )
      return(invisible(NULL))
    }
    has_clock <- isTRUE(script$has_clock)
    if (identical(library, "base")) {
      script$add_helper(
        "rename_column",
        "Rename a column while preserving the input data frame class.",
        c(
          "rename_column <- function(df, old, new_name) {",
          "  if (inherits(df, \"data.table\")) {",
          "    data.table::setnames(df, old = old, new = new_name)",
          "    return(df)",
          "  }",
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  names(df)[[pos]] <- new_name",
          "  df",
          "}"
        )
      )
    } else if (identical(library, "dplyr")) {
      r_add_restore_frame_helper(script, "renamed")
      script$add_helper(
        "rename_column",
        "Rename a column with dplyr while preserving the input data frame class.",
        c(
          "rename_column <- function(df, old, new_name) {",
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  old_name <- names(df)[[pos]]",
          "  out <- do.call(dplyr::rename, c(list(.data = df), stats::setNames(list(pos), new_name)))",
          "  restore_frame(out, df, renamed = c(old_name, new_name))",
          "}"
        )
      )
    } else if (identical(library, "data.table")) {
      r_add_restore_frame_helper(script, "renamed")
      script$add_helper(
        "rename_column",
        "Rename a column with data.table while preserving the input data frame class.",
        c(
          "rename_column <- function(df, old, new_name) {",
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  old_name <- names(df)[[pos]]",
          if (has_clock) c(
            "  if (any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    out <- df; names(out)[[pos]] <- new_name",
            "    return(restore_frame(out, df, renamed = c(old_name, new_name)))",
            "  }"
          ),
          "  dt <- if (inherits(df, \"data.table\")) df else data.table::as.data.table(df)",
          "  data.table::setnames(dt, old = pos, new = new_name)",
          "  restore_frame(dt, df, renamed = c(old_name, new_name))",
          "}"
        )
      )
    } else {
      r_add_restore_frame_helper(script, "renamed")
      script$add_helper(
        "rename_column",
        "Rename a column with collapse while preserving the input data frame class.",
        c(
          "rename_column <- function(df, old, new_name) {",
          "  pos <- if (is.numeric(old)) old else match(old, names(df))",
          "  old_name <- names(df)[[pos]]",
          if (has_clock) c(
            "  if (any(vapply(df, inherits, logical(1L), what = \"clock_time_point\"))) {",
            "    out <- df; names(out)[[pos]] <- new_name",
            "    return(restore_frame(out, df, renamed = c(old_name, new_name)))",
            "  }"
          ),
          "  out <- collapse::frename(df, new_name, cols = pos, .nse = FALSE)",
          "  restore_frame(out, df, renamed = c(old_name, new_name))",
          "}"
        )
      )
    }
  }

  r_sort_rules_simple <- function(rules) {
    length(rules) > 0L && all(vapply(rules, function(rule) {
      kind <- rule$semanticsKind
      is.character(kind) && length(kind) == 1L &&
        !kind %in% c("integer64", "clock_datetime", "factor", "list", "struct")
    }, logical(1L)))
  }

  r_add_sort_order_helper <- function(script, library, simple = FALSE) {
    if (isTRUE(script$standalone) && isTRUE(simple)) {
      script$add_helper(
        "sort_order",
        "Order row indices stably by one column with explicit missing-value placement.",
        c(
          "sort_order <- function(values, rows, decreasing = FALSE, nulls_first = FALSE) {",
          "  vals <- if (is.factor(values)) as.character(values[rows]) else values[rows]",
          "  present <- !is.na(vals)",
          "  ordered <- rows[present][order(vals[present], decreasing = decreasing, method = \"radix\")]",
          "  if (nulls_first) c(rows[!present], ordered) else c(ordered, rows[!present])",
          "}"
        )
      )
      return(invisible(NULL))
    }
    exact_prep <- c(
      "  vals <- if (inherits(values, \"clock_time_point\")) vctrs::vec_slice(values, rows) else values[rows]",
      "  missing <- if (inherits(vals, \"integer64\")) bit64::is.na.integer64(vals) else if (inherits(vals, \"clock_time_point\")) vctrs::vec_detect_missing(vals) else is.na(vals)",
      "  present <- which(!missing)"
    )
    exact_key_lines <- c(
      "    if (inherits(vals, \"integer64\")) {",
      "      s <- bit64::as.character.integer64(vals[present])",
      "      neg <- startsWith(s, \"-\")",
      "      d <- sub(\"^-\", \"\", s)",
      "      w <- max(nchar(d))",
      "      p <- paste0(strrep(\"0\", w - nchar(d)), d)",
      "      vals_present <- ifelse(neg, paste0(\"0\", chartr(\"0123456789\", \"9876543210\", p)), paste0(\"1\", p))",
      "    } else if (inherits(vals, \"clock_time_point\")) {",
      "      s <- format(clock::as_duration(vctrs::vec_slice(vals, present)))",
      "      neg <- startsWith(s, \"-\")",
      "      d <- sub(\"^-\", \"\", s)",
      "      w <- max(nchar(d))",
      "      p <- paste0(strrep(\"0\", w - nchar(d)), d)",
      "      vals_present <- ifelse(neg, paste0(\"0\", chartr(\"0123456789\", \"9876543210\", p)), paste0(\"1\", p))",
      "    } else if (is.factor(vals)) {",
      "      vals_present <- as.character(vals[present])",
      "    } else {",
      "      vals_present <- vals[present]",
      "    }"
    )
    if (identical(library, "base")) {
      script$add_helper(
        "sort_order",
        "Order row indices stably by one column with explicit missing-value placement.",
        c(
          "sort_order <- function(values, rows, decreasing = FALSE, nulls_first = FALSE) {",
          exact_prep,
          "  if (length(present) > 0L) {",
          exact_key_lines,
          "    levels <- sort(unique(vals_present), decreasing = decreasing, na.last = NA, method = \"radix\")",
          "    ord <- order(match(vals_present, levels), method = \"radix\")",
          "    ordered_rows <- rows[present[ord]]",
          "  } else {",
          "    ordered_rows <- integer()",
          "  }",
          "  if (nulls_first) c(rows[missing], ordered_rows) else c(ordered_rows, rows[missing])",
          "}"
        )
      )
    } else if (identical(library, "dplyr")) {
      script$add_helper(
        "sort_order",
        "Order row indices stably with vctrs/dplyr using explicit missing-value placement.",
        c(
          "sort_order <- function(values, rows, decreasing = FALSE, nulls_first = FALSE) {",
          exact_prep,
          "  if (length(present) > 0L) {",
          exact_key_lines,
          "    ord <- vctrs::vec_order(vals_present, direction = if (decreasing) \"desc\" else \"asc\")",
          "    ordered_rows <- rows[present[ord]]",
          "  } else {",
          "    ordered_rows <- integer()",
          "  }",
          "  if (nulls_first) c(rows[missing], ordered_rows) else c(ordered_rows, rows[missing])",
          "}"
        )
      )
    } else if (identical(library, "data.table")) {
      script$add_helper(
        "sort_order",
        "Order row indices stably with data.table using explicit missing-value placement.",
        c(
          "sort_order <- function(values, rows, decreasing = FALSE, nulls_first = FALSE) {",
          exact_prep,
          "  if (length(present) > 0L) {",
          exact_key_lines,
          "    dt <- data.table::data.table(val = vals_present, pos = seq_along(present))",
          "    data.table::setorderv(dt, c(\"val\", \"pos\"), order = c(if (decreasing) -1L else 1L, 1L), na.last = TRUE)",
          "    ordered_rows <- rows[present[dt$pos]]",
          "  } else {",
          "    ordered_rows <- integer()",
          "  }",
          "  if (nulls_first) c(rows[missing], ordered_rows) else c(ordered_rows, rows[missing])",
          "}"
        )
      )
    } else {
      script$add_helper(
        "sort_order",
        "Order row indices stably with collapse using explicit missing-value placement.",
        c(
          "sort_order <- function(values, rows, decreasing = FALSE, nulls_first = FALSE) {",
          exact_prep,
          "  if (length(present) > 0L) {",
          exact_key_lines,
          "    ord <- collapse::radixorderv(vals_present, decreasing = decreasing, na.last = TRUE)",
          "    ordered_rows <- rows[present[ord]]",
          "  } else {",
          "    ordered_rows <- integer()",
          "  }",
          "  if (nulls_first) c(rows[missing], ordered_rows) else c(ordered_rows, rows[missing])",
          "}"
        )
      )
    }
  }

  r_add_duplicate_mask_helper <- function(script) {
    script$add_helper(
      "duplicate_mask",
      "Mark duplicate rows across selected columns for first, last, or none keep modes.",
      c(
        "duplicate_mask <- function(cols, mode = \"first\", n = NULL) {",
        "  if (length(cols) == 0L) return(rep.int(FALSE, if (is.null(n)) 0L else n))",
        "  n <- if (inherits(cols[[1L]], \"clock_time_point\")) vctrs::vec_size(cols[[1L]]) else length(cols[[1L]])",
        "  if (n == 0L) return(logical())",
        "  keys <- lapply(cols, function(col) {",
        "    if (is.factor(col)) return(as.character(col))",
        "    if (inherits(col, \"integer64\")) return(bit64::as.character.integer64(col))",
        "    if (inherits(col, \"clock_time_point\")) return(format(clock::as_duration(col)))",
        "    col",
        "  })",
        "  frame <- structure(keys, names = paste0(\"k\", seq_along(keys)), row.names = c(NA_integer_, -n), class = \"data.frame\")",
        "  if (identical(mode, \"last\")) return(duplicated(frame, fromLast = TRUE))",
        "  if (identical(mode, \"none\")) return(duplicated(frame) | duplicated(frame, fromLast = TRUE))",
        "  duplicated(frame)",
        "}"
      )
    )
  }

  r_add_checked_formula_helper <- function(script) {
    script$add_helper(
      "checked_formula",
      "Evaluate an arithmetic formula while checking for overflow or non-finite results.",
      c(
        "checked_formula <- function(left, right, op) {",
        "  is_i64 <- inherits(left, \"integer64\") || inherits(right, \"integer64\")",
        "  if (is_i64) loadNamespace(\"bit64\")",
        "  force_dbl <- op %in% c(\"divide\", \"power\") || (is_i64 && ((is.double(left) && !is.object(left)) || (is.double(right) && !is.object(right))))",
        "  left_nan <- if (inherits(left, \"integer64\")) rep.int(FALSE, length(left)) else is.nan(left)",
        "  right_nan <- if (inherits(right, \"integer64\")) rep.int(FALSE, length(right)) else is.nan(right)",
        "  left_inf <- if (inherits(left, \"integer64\")) rep.int(FALSE, length(left)) else is.infinite(left)",
        "  right_inf <- if (inherits(right, \"integer64\")) rep.int(FALSE, length(right)) else is.infinite(right)",
        "  in_na <- (is.na(left) & !left_nan) | (is.na(right) & !right_nan)",
        "  l <- if (force_dbl && inherits(left, \"integer64\")) suppressWarnings(as.double(left)) else if (is_i64 && !force_dbl && !inherits(left, \"integer64\")) bit64::as.integer64(left) else left",
        "  r <- if (force_dbl && inherits(right, \"integer64\")) suppressWarnings(as.double(right)) else if (is_i64 && !force_dbl && !inherits(right, \"integer64\")) bit64::as.integer64(right) else right",
        "  out <- suppressWarnings(switch(op, add = l + r, subtract = l - r, multiply = l * r, divide = l / r, modulo = l %% r, power = l ^ r))",
        "  if (any(in_na)) out[in_na] <- if (inherits(out, \"integer64\")) bit64::as.integer64(NA) else if (is.integer(out)) NA_integer_ else NA_real_",
        "  out_nan <- if (inherits(out, \"integer64\")) rep.int(FALSE, length(out)) else is.nan(out)",
        "  out_inf <- if (inherits(out, \"integer64\")) rep.int(FALSE, length(out)) else is.infinite(out)",
        "  if (any(out_nan & !(left_nan | right_nan)) || any(out_inf & !(left_inf | right_inf)) || any((is.na(out) & !out_nan) & !in_na)) {",
        "    stop(\"Formula produced a non-finite or overflowing numeric result\", call. = FALSE)",
        "  }",
        "  if (is_i64) {",
        "    ln <- attr(left, \"names\", exact = TRUE); rn <- if (length(unclass(right)) == 1L) NULL else attr(right, \"names\", exact = TRUE)",
        "    out_nm <- if (!is.null(ln) && (is.null(rn) || identical(ln, rn))) ln else if (is.null(ln) && !is.null(rn)) rn else NULL",
        "    if (!is.null(out_nm)) attr(out, \"names\") <- out_nm",
        "  }",
        "  out",
        "}"
      )
    )
  }

  r_add_capitalize_helper <- function(script) {
    script$add_helper(
      "capitalize_text",
      "Capitalize the first character and lowercase the rest of each text value.",
      c(
        "capitalize_text <- function(x) {",
        "  text <- as.character(x)",
        "  present <- which(!is.na(text))",
        "  if (length(present) == 0L) return(text)",
        "  text[present] <- vapply(enc2utf8(text[present]), function(s) {",
        "    chars <- strsplit(s, \"\", fixed = TRUE)[[1L]]",
        "    if (length(chars) == 0L) return(\"\")",
        "    paste0(toupper(chars[[1L]]), if (length(chars) == 1L) \"\" else tolower(paste0(chars[-1L], collapse = \"\")))",
        "  }, character(1L), USE.NAMES = FALSE)",
        "  text",
        "}"
      )
    )
  }

  r_add_strip_text_helper <- function(script) {
    script$add_helper(
      "strip_text",
      "Trim leading and trailing characters from text values.",
      c(
        "strip_text <- function(x, chars) {",
        "  text <- as.character(x)",
        "  strip_set <- strsplit(chars, \"\", fixed = TRUE)[[1L]]",
        "  present <- which(!is.na(text))",
        "  if (length(present) == 0L) return(text)",
        "  text[present] <- vapply(enc2utf8(text[present]), function(s) {",
        "    parts <- strsplit(s, \"\", fixed = TRUE)[[1L]]",
        "    keep <- which(!parts %in% strip_set)",
        "    if (length(keep) == 0L) \"\" else paste0(parts[seq.int(keep[[1L]], keep[[length(keep)]])], collapse = \"\")",
        "  }, character(1L), USE.NAMES = FALSE)",
        "  text",
        "}"
      )
    )
  }

  r_add_split_text_helper <- function(script) {
    script$add_helper(
      "split_text_part",
      "Split text on a literal delimiter and return the 0-based part index.",
      c(
        "split_text_part <- function(x, delimiter, part_index) {",
        "  text <- as.character(x)",
        "  present <- which(!is.na(text))",
        "  out <- rep.int(NA_character_, length(text))",
        "  if (length(present) == 0L) return(out)",
        "  out[present] <- vapply(enc2utf8(text[present]), function(s) {",
        "    matches <- gregexpr(delimiter, s, fixed = TRUE)[[1L]]",
        "    if (length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)) return(if (part_index == 0L) s else NA_character_)",
        "    if (part_index >= length(matches) + 1L) return(NA_character_)",
        "    part <- as.integer(part_index) + 1L",
        "    lens <- attr(matches, \"match.length\", exact = TRUE)",
        "    start <- if (part == 1L) 1L else matches[[part - 1L]] + lens[[part - 1L]]",
        "    end <- if (part <= length(matches)) matches[[part]] - 1L else nchar(s, type = \"chars\")",
        "    if (start > end) \"\" else substr(s, start, end)",
        "  }, character(1L), USE.NAMES = FALSE)",
        "  out",
        "}"
      )
    )
  }

  r_add_format_datetime_helper <- function(script, has_clock = FALSE) {
    clock_line <- if (has_clock) "  if (inherits(x, \"clock_time_point\")) return(clock_helpers$clock_format(x, fmt))" else "  if (inherits(x, \"clock_time_point\")) return(format(x, format = fmt))"
    script$add_helper(
      "format_datetime_values",
      "Format Date, POSIXct, or clock datetime columns using a strftime pattern.",
      c(
        "format_datetime_values <- function(x, fmt) {",
        "  if (inherits(x, \"Date\")) return(unname(format.Date(x, format = fmt)))",
        "  if (inherits(x, \"POSIXct\")) {",
        "    tz <- attr(x, \"tzone\", exact = TRUE)",
        "    if (is.null(tz) || !nzchar(tz[[1L]])) tz <- \"UTC\"",
        "    return(unname(format.POSIXct(x, format = fmt, tz = tz[[1L]], usetz = FALSE)))",
        "  }",
        clock_line,
        "  stop(\"Format Datetime requires a Date or datetime column\", call. = FALSE)",
        "}"
      )
    )
  }

  r_add_window_function_helper <- function(script, fn_name, has_partition = TRUE, has_order = TRUE) {
    funcs <- unique(c(if (is.null(script$window_funcs)) character() else script$window_funcs, as.character(fn_name)))
    script$window_funcs <- funcs
    script$window_has_partition <- isTRUE(script$window_has_partition) || isTRUE(has_partition)
    script$window_has_order <- isTRUE(script$window_has_order) || isTRUE(has_order)
    use_part <- script$window_has_partition
    use_ord <- script$window_has_order
    rank_funcs <- intersect(funcs, c("row_number", "rank", "dense_rank"))
    shift_funcs <- intersect(funcs, c("lag", "lead"))
    num_funcs <- setdiff(funcs, c("row_number", "rank", "dense_rank", "lag", "lead"))
    single_kind <- (length(rank_funcs) > 0L) + (length(shift_funcs) > 0L) + (length(num_funcs) > 0L) == 1L

    empty_lines <- if (length(rank_funcs) > 0L && single_kind) {
      "  if (n == 0L) return(integer())"
    } else if (length(shift_funcs) > 0L && single_kind) {
      "  if (n == 0L) return(value[integer()])"
    } else if (length(num_funcs) > 0L && single_kind) {
      "  if (n == 0L) return(numeric())"
    } else {
      c(
        "  if (n == 0L) {",
        if (length(rank_funcs) > 0L) "    if (function_name %in% c(\"row_number\", \"rank\", \"dense_rank\")) return(integer())",
        if (length(shift_funcs) > 0L) "    if (function_name %in% c(\"lag\", \"lead\")) return(value[integer()])",
        "    return(numeric())",
        "  }"
      )
    }

    rank_helper_lines <- if (use_part || use_ord) {
      c(
        "  asc_ranks <- function(col) {",
        "    r <- rep.int(NA_integer_, n); p <- which(!is.na(col)); if (length(p) == 0L) return(r)",
        "    v <- if (is.factor(col) || is.logical(col)) unname(as.integer(col)[p]) else if (inherits(col, c(\"Date\", \"POSIXct\", \"difftime\"))) unname(as.double(unclass(col)[p])) else unname(col[p])",
        "    r[p] <- match(v, unique(v[order(v, method = \"radix\")])); r",
        "  }"
      )
    } else {
      character()
    }

    group_lines <- if (use_part) {
      c(
        "  groups <- if (length(partition_columns) == 0L) list(seq_len(n)) else {",
        "    codes <- lapply(partition_columns, function(col) { r <- asc_ranks(col); r[is.na(col)] <- 0L; r })",
        "    keys <- do.call(paste, c(codes, sep = \"\\r\"))",
        "    unname(split(seq_len(n), match(keys, unique(keys))))",
        "  }"
      )
    } else {
      "  groups <- list(seq_len(n))"
    }

    order_lines <- if (use_ord) {
      c(
        "  order_codes <- lapply(seq_along(order_columns), function(i) {",
        "    col <- order_columns[[i]]; r <- asc_ranks(col); p <- !is.na(col); sz <- if (any(p)) max(r[p]) else 0L",
        "    if (identical(order_directions[[i]], \"desc\") && any(p)) r[p] <- sz - r[p] + 1L",
        "    r[!p] <- if (identical(order_nulls[[i]], \"first\")) 0L else sz + 1L; r",
        "  })",
        if (any(c("rank", "dense_rank") %in% rank_funcs)) "  order_keys <- if (length(order_codes) == 0L) NULL else do.call(paste, c(order_codes, sep = \"\\r\"))",
        "  order_rows <- function(rows) if (length(rows) <= 1L || length(order_codes) == 0L) rows else rows[do.call(order, c(lapply(order_codes, `[`, rows), list(rows, method = \"radix\")))]"
      )
    } else {
      "  order_rows <- function(rows) rows"
    }

    body <- character()
    if (length(rank_funcs) > 0L) {
      ind <- if (single_kind) "  " else "    "
      if (!single_kind) body <- c(body, "  if (function_name %in% c(\"row_number\", \"rank\", \"dense_rank\")) {")
      body <- c(body, paste0(ind, "result <- integer(n)"), paste0(ind, "for (rows in groups) {"), paste0(ind, "  ordered <- order_rows(rows); cnt <- length(ordered)"))
      if (identical(rank_funcs, "row_number")) {
        body <- c(body, paste0(ind, "  result[ordered] <- seq_len(cnt)"))
      } else {
        if ("row_number" %in% rank_funcs) body <- c(body, paste0(ind, "  if (identical(function_name, \"row_number\")) { result[ordered] <- seq_len(cnt); next }"))
        if (!use_ord) {
          body <- c(body, paste0(ind, "  result[ordered] <- 1L"))
        } else {
          body <- c(
            body,
            paste0(ind, "  if (length(order_codes) == 0L || cnt == 1L) { result[ordered] <- 1L; next }"),
            paste0(ind, "  k <- order_keys[ordered]; ch <- c(TRUE, k[-1L] != k[-cnt])"),
            if (identical(setdiff(rank_funcs, "row_number"), "rank")) paste0(ind, "  result[ordered] <- seq_len(cnt)[ch][cumsum(ch)]")
            else if (identical(setdiff(rank_funcs, "row_number"), "dense_rank")) paste0(ind, "  result[ordered] <- cumsum(ch)")
            else paste0(ind, "  result[ordered] <- if (identical(function_name, \"rank\")) seq_len(cnt)[ch][cumsum(ch)] else cumsum(ch)")
          )
        }
      }
      body <- c(body, paste0(ind, "}"), paste0(ind, "return(result)"))
      if (!single_kind) body <- c(body, "  }")
    }

    if (length(shift_funcs) > 0L) {
      ind <- if (single_kind) "  " else "    "
      if (!single_kind) body <- c(body, "  if (function_name %in% c(\"lag\", \"lead\")) {")
      pos_expr <- if (identical(shift_funcs, "lag")) "pos - step_offset"
        else if (identical(shift_funcs, "lead")) "pos + step_offset"
        else "if (identical(function_name, \"lag\")) pos - step_offset else pos + step_offset"
      body <- c(
        body,
        paste0(ind, "result <- value[rep.int(NA_integer_, n)]; step_offset <- as.integer(offset)"),
        paste0(ind, "for (rows in groups) {"),
        paste0(ind, "  ordered <- order_rows(rows); pos <- seq_along(ordered); src <- ", pos_expr),
        paste0(ind, "  keep <- src >= 1L & src <= length(ordered); if (any(keep)) result[ordered[keep]] <- value[ordered[src[keep]]]"),
        paste0(ind, "}"),
        paste0(ind, "if (!is.null(attr(result, \"names\", exact = TRUE))) attr(result, \"names\") <- NULL"),
        paste0(ind, "return(result)")
      )
      if (!single_kind) body <- c(body, "  }")
    }

    if (length(num_funcs) > 0L) {
      body <- c(body, "  values <- as.double(value); values[is.nan(values)] <- NA_real_; result <- rep.int(NA_real_, n)")
      single_num <- length(num_funcs) == 1L
      first_num <- TRUE
      add_num_branch <- function(cond, branch) {
        if (single_num) {
          body <<- c(body, paste0("  ", branch))
        } else {
          kw <- if (first_num) "if" else "} else if"
          first_num <<- FALSE
          body <<- c(body, sprintf("  %s (%s) {", kw, cond), paste0("    ", branch))
        }
      }
      if (any(c("cumsum", "cummean") %in% num_funcs)) {
        both <- all(c("cumsum", "cummean") %in% num_funcs)
        expr <- if (both) "if (identical(function_name, \"cummean\")) totals[p] / cumsum(p)[p] else totals[p]"
          else if ("cummean" %in% num_funcs) "totals[p] / cumsum(p)[p]" else "totals[p]"
        add_num_branch(
          if (both) "function_name %in% c(\"cumsum\", \"cummean\")" else sprintf("identical(function_name, %s)", r_string(intersect(c("cumsum", "cummean"), num_funcs)[[1L]])),
          c(
            "for (rows in groups) {",
            "  ordered <- order_rows(rows); chunk <- values[ordered]; p <- !is.na(chunk); if (!any(p)) next",
            sprintf("  totals <- cumsum(ifelse(p, chunk, 0)); result[ordered[p]] <- %s", expr),
            "}"
          )
        )
      }
      if (any(c("cummin", "cummax") %in% num_funcs)) {
        both <- all(c("cummin", "cummax") %in% num_funcs)
        is_min_only <- !both && "cummin" %in% num_funcs
        add_num_branch(
          if (both) "function_name %in% c(\"cummin\", \"cummax\")" else sprintf("identical(function_name, %s)", r_string(intersect(c("cummin", "cummax"), num_funcs)[[1L]])),
          c(
            "for (rows in groups) {",
            "  ordered <- order_rows(rows); chunk <- values[ordered]; p <- !is.na(chunk); if (!any(p)) next",
            if (both) "  is_min <- identical(function_name, \"cummin\"); running <- if (is_min) cummin(ifelse(p, chunk, Inf)) else cummax(ifelse(p, chunk, -Inf))"
            else if (is_min_only) "  running <- cummin(ifelse(p, chunk, Inf))"
            else "  running <- cummax(ifelse(p, chunk, -Inf))",
            "  result[ordered[p]] <- running[p]",
            "}"
          )
        )
      }
      if (any(c("rolling_mean", "rolling_sum") %in% num_funcs)) {
        both <- all(c("rolling_mean", "rolling_sum") %in% num_funcs)
        out_expr <- if (both) "if (identical(function_name, \"rolling_sum\")) running else running / count"
          else if ("rolling_sum" %in% num_funcs) "running" else "running / count"
        add_num_branch(
          if (both) "function_name %in% c(\"rolling_mean\", \"rolling_sum\")" else sprintf("identical(function_name, %s)", r_string(intersect(c("rolling_mean", "rolling_sum"), num_funcs)[[1L]])),
          c(
            "w <- if (is.null(window)) 1L else as.integer(window)",
            "for (rows in groups) {",
            "  ordered <- order_rows(rows); chunk <- values[ordered]; running <- 0; count <- 0L",
            "  for (pos in seq_along(chunk)) {",
            "    cur <- chunk[[pos]]; if (!is.na(cur)) { running <- running + cur; count <- count + 1L }",
            "    if (pos > w) { ex <- chunk[[pos - w]]; if (!is.na(ex)) { running <- running - ex; count <- count - 1L } }",
            sprintf("    if (count > 0L) result[ordered[[pos]]] <- %s", out_expr),
            "  }",
            "}"
          )
        )
      }
      if ("pct_change" %in% num_funcs) {
        add_num_branch(
          "identical(function_name, \"pct_change\")",
          c(
            "for (rows in groups) {",
            "  ordered <- order_rows(rows); prev <- NA_real_",
            "  for (pos in seq_along(ordered)) {",
            "    cur <- values[ordered[[pos]]]",
            "    if (pos > 1L && !is.na(prev) && !is.na(cur) && prev != 0) result[ordered[[pos]]] <- (cur - prev) / prev",
            "    prev <- cur",
            "  }",
            "}"
          )
        )
      }
      if ("percent_of_group" %in% num_funcs) {
        add_num_branch(
          "identical(function_name, \"percent_of_group\")",
          c(
            "for (rows in groups) {",
            "  ordered <- order_rows(rows); chunk <- values[ordered]; p <- !is.na(chunk); if (!any(p)) next",
            "  total <- sum(chunk[p]); if (!is.na(total) && total != 0) result[ordered[p]] <- chunk[p] * 100 / total",
            "}"
          )
        )
      }
      if (!single_num) body <- c(body, "  }")
      body <- c(body, "  result")
    }

    script$helpers[["window_function_values"]] <- NULL
    script$add_helper(
      "window_function_values",
      "Compute partitioned, ordered window values without changing row order.",
      c(
        "window_function_values <- function(function_name, row_count, partition_columns, order_columns, order_directions, order_nulls, value = NULL, offset = 1, window = NULL) {",
        "  n <- as.integer(row_count)",
        empty_lines,
        rank_helper_lines,
        group_lines,
        order_lines,
        body,
        "}"
      )
    )
  }

  r_ident <- function(name) {
    reserved <- c(
      "if", "else", "repeat", "while", "function", "for", "in", "next", "break",
      "TRUE", "FALSE", "NULL", "Inf", "NaN", "NA", "NA_integer_", "NA_real_", "NA_complex_", "NA_character_"
    )
    if (grepl("^[A-Za-z.][A-Za-z0-9._]*$", name) && !(name %in% reserved) && !grepl("^\\.\\.(?:\\.|[0-9]+)$", name)) {
      name
    } else {
      paste0("`", gsub("`", "\\\\`", gsub("\\", "\\\\", name, fixed = TRUE), fixed = TRUE), "`")
    }
  }

  r_group_by_agg_expr <- function(agg, col_expr, mode = "vec") {
    op <- agg$operation
    kind <- agg$semanticsKind
    is_unord_fac <- identical(kind, "factor") && !isTRUE(agg$ordered)
    if (identical(op, "sum")) {
      return(sprintf("sum(%s, na.rm = TRUE)", col_expr))
    }
    if (identical(op, "count")) {
      return(sprintf("sum(!is.na(%s))", col_expr))
    }
    if (identical(op, "nUnique")) {
      return(sprintf("{ x <- %s; length(unique(x[!is.na(x)])) }", col_expr))
    }
    if (identical(op, "mean")) {
      return(sprintf("{ x <- %s; if (all(is.na(x))) NA_real_ else mean(as.double(x), na.rm = TRUE) }", col_expr))
    }
    if (identical(op, "median")) {
      return(sprintf("stats::median(as.double(%s), na.rm = TRUE)", col_expr))
    }
    if (identical(op, "std")) {
      return(sprintf("stats::sd(as.double(%s), na.rm = TRUE)", col_expr))
    }
    if (identical(op, "first")) {
      return(sprintf("{ x <- %s; x <- x[!is.na(x)]; if (length(x)) x[[1L]] else %s[NA_integer_] }", col_expr, col_expr))
    }
    if (identical(op, "last")) {
      return(sprintf("{ x <- %s; x <- x[!is.na(x)]; if (length(x)) x[[length(x)]] else %s[NA_integer_] }", col_expr, col_expr))
    }
    if (op %in% c("min", "max")) {
      if (is_unord_fac) {
        return(sprintf("{ x <- as.character(%s); x <- x[!is.na(x)]; if (length(x)) %s(x) else NA_character_ }", col_expr, op))
      }
      if (identical(kind, "logical")) {
        return(sprintf("{ x <- %s; x <- x[!is.na(x)]; if (length(x)) as.logical(%s(x)) else NA }", col_expr, op))
      }
      return(sprintf("{ x <- %s; x <- x[!is.na(x)]; if (length(x)) %s(x) else %s[NA_integer_] }", col_expr, op, col_expr))
    }
    stop(sprintf("Unsupported R group aggregation: %s", op), call. = FALSE)
  }

  r_group_by_base_agg_expr <- function(agg) {
    op <- agg$operation
    kind <- agg$semanticsKind
    is_unord_fac <- identical(kind, "factor") && !isTRUE(agg$ordered)
    col_ref <- sprintf("df[[%s]]", r_string(agg$name))
    if (identical(op, "sum")) {
      ptype <- if (identical(kind, "integer")) "integer(1L)" else "numeric(1L)"
      return(sprintf("vapply(groups, function(i) sum(%s[i], na.rm = TRUE), %s)", col_ref, ptype))
    }
    if (identical(op, "count")) {
      return(sprintf("vapply(groups, function(i) sum(!is.na(%s[i])), integer(1L))", col_ref))
    }
    if (identical(op, "nUnique")) {
      return(sprintf("vapply(groups, function(i) { x <- %s[i]; length(unique(x[!is.na(x)])) }, integer(1L))", col_ref))
    }
    if (identical(op, "mean")) {
      return(sprintf("vapply(groups, function(i) { x <- %s[i]; if (all(is.na(x))) NA_real_ else mean(as.double(x), na.rm = TRUE) }, numeric(1L))", col_ref))
    }
    if (identical(op, "median")) {
      return(sprintf("vapply(groups, function(i) stats::median(as.double(%s[i]), na.rm = TRUE), numeric(1L))", col_ref))
    }
    if (identical(op, "std")) {
      return(sprintf("vapply(groups, function(i) stats::sd(as.double(%s[i]), na.rm = TRUE), numeric(1L))", col_ref))
    }
    if (identical(op, "first")) {
      return(sprintf("%s[vapply(groups, function(i) { p <- i[!is.na(%s[i])]; if (length(p)) p[[1L]] else NA_integer_ }, integer(1L))]", col_ref, col_ref))
    }
    if (identical(op, "last")) {
      return(sprintf("%s[vapply(groups, function(i) { p <- i[!is.na(%s[i])]; if (length(p)) p[[length(p)]] else NA_integer_ }, integer(1L))]", col_ref, col_ref))
    }
    if (op %in% c("min", "max")) {
      if (is_unord_fac) {
        return(sprintf("vapply(groups, function(i) { x <- as.character(%s[i]); x <- x[!is.na(x)]; if (length(x)) %s(x) else NA_character_ }, character(1L))", col_ref, op))
      }
      if (identical(kind, "character")) {
        return(sprintf("vapply(groups, function(i) { x <- %s[i]; x <- x[!is.na(x)]; if (length(x)) %s(x) else NA_character_ }, character(1L))", col_ref, op))
      }
      if (identical(kind, "logical")) {
        return(sprintf("vapply(groups, function(i) { x <- %s[i]; x <- x[!is.na(x)]; if (length(x)) as.logical(%s(x)) else NA }, logical(1L))", col_ref, op))
      }
      picker <- if (identical(op, "min")) "which.min" else "which.max"
      return(sprintf("%s[vapply(groups, function(i) { p <- i[!is.na(%s[i])]; if (length(p)) p[[%s(%s[p])]] else NA_integer_ }, integer(1L))]", col_ref, col_ref, picker, col_ref))
    }
    stop(sprintf("Unsupported R group aggregation: %s", op), call. = FALSE)
  }

  r_compile_group_by_step <- function(step, library, source_flavor = NULL, dt_active = FALSE, keep_dt = FALSE) {
    key_names <- vapply(step$keys, `[[`, character(1L), "name", USE.NAMES = FALSE)
    key_kinds <- vapply(step$keys, `[[`, character(1L), "semanticsKind", USE.NAMES = FALSE)
    key_vec <- r_character_vector(key_names)
    double_keys <- key_names[key_kinds == "double"]
    prep_lines <- character()
    if (length(double_keys) > 0L) {
      if (!isTRUE(dt_active) && (identical(source_flavor, "r.data.table") || is.null(source_flavor))) {
        prep_lines <- c(prep_lines, "if (inherits(df, \"data.table\")) df <- data.table::copy(df)")
      }
      for (dk in double_keys) {
        prep_lines <- c(prep_lines, sprintf("df[[%s]][is.nan(df[[%s]])] <- NA_real_", r_string(dk), r_string(dk)))
      }
    }

    aliases <- vapply(step$aggregations, `[[`, character(1L), "alias", USE.NAMES = FALSE)
    src_cols <- vapply(step$aggregations, `[[`, character(1L), "name", USE.NAMES = FALSE)
    has_seq_collision <- any(vapply(seq_along(aliases), function(i) {
      aliases[[i]] %in% key_names || (i < length(src_cols) && aliases[[i]] %in% src_cols[(i + 1L):length(src_cols)])
    }, logical(1L)))
    can_use_nse <- !has_seq_collision && all(nzchar(key_names)) && all(nzchar(src_cols)) && all(nzchar(aliases))

    if (identical(library, "dplyr") && can_use_nse) {
      agg_lines <- vapply(step$aggregations, function(a) {
        sprintf("  %s = %s,", r_ident(a$alias), r_group_by_agg_expr(a, r_ident(a$name)))
      }, character(1L))
      lines <- c(
        prep_lines,
        "df <- dplyr::summarise(",
        "  df,",
        agg_lines,
        sprintf("  .by = %s", key_vec),
        ")"
      )
      if (identical(source_flavor, "r.data.table")) {
        lines <- c(lines, "df <- data.table::as.data.table(df)")
      } else if (is.null(source_flavor)) {
        lines <- c(lines, "if (inherits(df, \"data.table\")) df <- data.table::as.data.table(df)")
      }
      return(lines)
    }

    if (identical(library, "data.table") && can_use_nse) {
      by_expr <- paste(vapply(key_names, r_ident, character(1L)), collapse = ", ")
      dt_source <- if (isTRUE(dt_active) || identical(source_flavor, "r.data.table")) "df" else "data.table::as.data.table(df)"
      if (length(step$aggregations) == 1L) {
        a <- step$aggregations[[1L]]
        lines <- c(
          prep_lines,
          sprintf("df <- %s[,", dt_source),
          sprintf("  .(%s = %s),", r_ident(a$alias), r_group_by_agg_expr(a, r_ident(a$name))),
          sprintf("  by = .(%s)", by_expr),
          "]"
        )
      } else {
        agg_lines <- vapply(seq_along(step$aggregations), function(i) {
          a <- step$aggregations[[i]]
          comma <- if (i < length(step$aggregations)) "," else ""
          sprintf("  %s = %s%s", r_ident(a$alias), r_group_by_agg_expr(a, r_ident(a$name)), comma)
        }, character(1L))
        lines <- c(
          prep_lines,
          sprintf("df <- %s[, .(", dt_source),
          agg_lines,
          sprintf("), by = .(%s)]", by_expr)
        )
      }
      if (!isTRUE(keep_dt)) {
        if (identical(source_flavor, "r.data.frame")) {
          lines <- c(lines, "df <- as.data.frame(df)")
        } else if (identical(source_flavor, "r.tibble")) {
          lines <- c(lines, "df <- tibble::as_tibble(df)")
        }
      }
      return(lines)
    }

    if (identical(library, "collapse") && can_use_nse) {
      agg_lines <- vapply(seq_along(step$aggregations), function(i) {
        a <- step$aggregations[[i]]
        comma <- if (i < length(step$aggregations)) "," else ""
        sprintf("  %s = %s%s", r_ident(a$alias), r_group_by_agg_expr(a, r_ident(a$name)), comma)
      }, character(1L))
      by_expr <- paste(vapply(key_names, r_ident, character(1L)), collapse = ", ")
      return(c(
        prep_lines,
        "df <- collapse::fsummarise(",
        sprintf("  collapse::fgroup_by(df, %s, sort = FALSE),", by_expr),
        agg_lines,
        ")"
      ))
    }

    # Base R (or fallback for alias-colliding NSE plans)
    is_plain_df <- identical(source_flavor, "r.data.frame")
    key_list_expr <- if (is_plain_df) sprintf("df[%s]", key_vec) else sprintf("as.list(df)[%s]", key_vec)
    key_line <- if (length(key_names) == 1L) {
      sprintf("key <- as.integer(addNA(df[[%s]], ifany = TRUE))", r_string(key_names[[1L]]))
    } else {
      sprintf("key <- do.call(paste, lapply(%s, function(x) as.integer(addNA(x, ifany = TRUE))))", key_list_expr)
    }
    first_rows_expr <- if (is_plain_df) {
      sprintf("df[vapply(groups, `[[`, integer(1L), 1L), %s, drop = FALSE],", key_vec)
    } else {
      sprintf("as.data.frame(df)[vapply(groups, `[[`, integer(1L), 1L), %s, drop = FALSE],", key_vec)
    }
    agg_lines <- vapply(step$aggregations, function(a) {
      sprintf("  %s = %s,", r_ident(a$alias), r_group_by_base_agg_expr(a))
    }, character(1L))
    out_var <- if (is_plain_df) "df" else "out"
    lines <- c(
      prep_lines,
      key_line,
      "groups <- split(seq_len(nrow(df)), match(key, unique(key)))",
      sprintf("%s <- data.frame(", out_var),
      paste0("  ", first_rows_expr),
      agg_lines,
      "  row.names = NULL,",
      "  check.names = FALSE",
      ")"
    )
    if (identical(source_flavor, "r.tibble")) {
      lines <- c(lines, "df <- tibble::as_tibble(out)")
    } else if (identical(source_flavor, "r.data.table")) {
      lines <- c(lines, "df <- data.table::as.data.table(out)")
    } else if (!is_plain_df) {
      lines <- c(lines, "df <- if (inherits(df, \"data.table\")) data.table::as.data.table(out) else if (inherits(df, \"tbl_df\")) tibble::as_tibble(out) else out")
    }
    lines
  }

  r_add_extract_struct_fields_helper <- function(script, library = "base") {
    attr_line <- if (identical(library, "base")) {
      "  attributes(cols) <- list(names = names(cols), class = class(df), row.names = .row_names_info(df, 0L))"
    } else {
      "  attributes(cols) <- list(names = names(cols), row.names = .row_names_info(df, 0L), class = class(df))"
    }
    script$add_helper(
      "extract_struct_fields",
      "Extract named fields from a struct list-column into new top-level columns.",
      c(
        "extract_struct_fields <- function(df, col, fields, new_names) {",
        "  src <- df[[col]]",
        "  n <- nrow(df)",
        "  if (any(new_names %in% names(df)) || anyDuplicated(new_names)) stop(\"Extract Struct Fields output names collide\", call. = FALSE)",
        "  is_dt <- inherits(df, \"data.table\")",
        "  cols <- unclass(df)",
        "  for (k in seq_along(fields)) {",
        "    f <- fields[[k]]",
        "    proto <- NULL",
        "    for (i in seq_len(n)) {",
        "      el <- src[[i]]",
        "      if (!is.null(el) && f %in% names(el) && !is.null(el[[f]])) { proto <- el[[f]]; break }",
        "    }",
        "    out <- if (is.null(proto)) rep.int(NA, n) else proto[rep.int(NA_integer_, n)]",
        "    out_attr <- attributes(out)",
        "    attributes(out) <- NULL",
        "    has_nm <- FALSE",
        "    out_nm <- character(n)",
        "    for (i in seq_len(n)) {",
        "      el <- src[[i]]",
        "      if (!is.null(el) && f %in% names(el) && !is.null(el[[f]])) {",
        "        v <- el[[f]]",
        "        nm <- attr(v, \"names\", exact = TRUE)",
        "        out[i] <- unclass(v)",
        "        if (!is.null(nm) && length(nm) == 1L) { has_nm <- TRUE; out_nm[[i]] <- nm }",
        "      }",
        "    }",
        "    if (has_nm) out_attr$names <- out_nm else out_attr$names <- NULL",
        "    attributes(out) <- out_attr",
        "    cols[[length(cols) + 1L]] <- out",
        "  }",
        "  names(cols) <- c(names(df), new_names)",
        "  if (is_dt) {",
        "    el_names <- lapply(cols, function(x) attr(x, \"names\", exact = TRUE))",
        "    out_dt <- data.table::as.data.table(cols)",
        "    for (j in seq_along(el_names)) if (!is.null(el_names[[j]])) data.table::setattr(.subset2(out_dt, j), \"names\", el_names[[j]])",
        "    sk <- attr(df, \"sorted\", exact = TRUE); if (!is.null(sk)) data.table::setattr(out_dt, \"sorted\", sk)",
        "    return(out_dt)",
        "  }",
        attr_line,
        "  cols",
        "}"
      )
    )
  }

  r_add_explode_list_helper <- function(script) {
    script$add_helper(
      "explode_list",
      "Expand a list-column into one row per element, keeping empty or NULL rows as missing.",
      c(
        "explode_list <- function(df, col) {",
        "  src <- df[[col]]",
        "  n <- nrow(df)",
        "  counts <- vapply(seq_len(n), function(i) max(1L, length(src[[i]])), integer(1L))",
        "  row_idx <- rep.int(seq_len(n), counts)",
        "  total <- length(row_idx)",
        "  proto <- NULL",
        "  has_nm <- FALSE",
        "  for (i in seq_len(n)) {",
        "    el <- src[[i]]",
        "    if (!is.null(el) && !(is.list(el) && length(el) == 0L)) {",
        "      if (is.null(proto)) proto <- el",
        "      if (!is.null(names(el))) has_nm <- TRUE",
        "    }",
        "  }",
        "  flat <- if (is.null(proto)) rep.int(NA, total) else proto[rep.int(NA_integer_, total)]",
        "  flat_attr <- attributes(flat)",
        "  attributes(flat) <- NULL",
        "  if (has_nm) out_nm <- character(total)",
        "  offset <- 1L",
        "  for (i in seq_len(n)) {",
        "    el <- src[[i]]",
        "    cnt <- counts[[i]]",
        "    if (!is.null(el) && length(el) > 0L) {",
        "      idx <- offset:(offset + cnt - 1L)",
        "      flat[idx] <- unclass(el)",
        "      if (has_nm && !is.null(attr(el, \"names\", exact = TRUE))) out_nm[idx] <- attr(el, \"names\", exact = TRUE)",
        "    }",
        "    offset <- offset + cnt",
        "  }",
        "  if (has_nm) flat_attr$names <- out_nm else flat_attr$names <- NULL",
        "  attributes(flat) <- flat_attr",
        "  pos <- if (is.numeric(col)) col else match(col, names(df))",
        "  cols <- unclass(df)",
        "  for (j in seq_along(cols)) {",
        "    if (j == pos) { cols[[j]] <- flat; next }",
        "    c_val <- cols[[j]]",
        "    c_attr <- attributes(c_val)",
        "    sel <- .subset(c_val, row_idx)",
        "    if (!is.null(c_attr$names)) c_attr$names <- .subset(c_attr$names, row_idx)",
        "    attributes(sel) <- c_attr",
        "    cols[[j]] <- sel",
        "  }",
        "  names(cols) <- names(df)",
        "  rn <- .set_row_names(total)",
        "  if (inherits(df, \"data.table\")) {",
        "    el_names <- lapply(cols, function(x) attr(x, \"names\", exact = TRUE))",
        "    out <- data.table::as.data.table(cols)",
        "    for (j in seq_along(el_names)) if (!is.null(el_names[[j]])) data.table::setattr(.subset2(out, j), \"names\", el_names[[j]])",
        "    sk <- attr(df, \"sorted\", exact = TRUE); if (!is.null(sk)) data.table::setattr(out, \"sorted\", sk)",
        "    data.table::setattr(out, \"row.names\", rn)",
        "    return(out)",
        "  }",
        "  attributes(cols) <- list(names = names(cols), class = class(df), row.names = rn)",
        "  cols",
        "}"
      )
    )
  }

  r_add_custom_run_helper <- function(script) {
    script$add_helper(
      "custom_run",
      "Run custom R code in an isolated scope and return the resulting dataframe.",
      c(
        "custom_run <- function(expressions, input, parent, source_name, publication_name) {",
        "  local_input <- copy_frame(input)",
        "  shield <- new.env(parent = parent)",
        "  assign(source_name, local_input, envir = shield, inherits = FALSE); lockBinding(source_name, shield)",
        "  if (!identical(source_name, \"result\")) { assign(\"result\", NULL, envir = shield, inherits = FALSE); lockBinding(\"result\", shield) }",
        "  if (!publication_name %in% c(source_name, \"result\")) { assign(publication_name, NULL, envir = shield, inherits = FALSE); lockBinding(publication_name, shield) }",
        "  env <- new.env(parent = shield)",
        "  assign(\"df\", local_input, envir = env, inherits = FALSE)",
        "  suppressWarnings(suppressMessages(utils::capture.output(eval(expressions, envir = env))))",
        "  if (!exists(\"result\", envir = env, inherits = FALSE)) stop(\"Custom code must assign a dataframe to result\", call. = FALSE)",
        "  res <- get(\"result\", envir = env, inherits = FALSE)",
        "  if (!is.data.frame(res)) stop(\"Custom code must assign a dataframe to result\", call. = FALSE)",
        "  copy_frame(res)",
        "}"
      )
    )
  }

  r_add_replace_text_matches_helper <- function(script) {
    script$add_helper(
      "replace_text_matches",
      "Replace matching text inside character or factor columns.",
      c(
        "replace_text_matches <- function(values, find, match_case, replacement, whole_cell, row = NULL) {",
        "  n <- length(values)",
        "  if (!is.null(row)) {",
        "    if (row < 0 || row >= n) stop(sprintf(\"Replace targets row %d, outside the dataframe.\", as.integer(row) + 1L), call. = FALSE)",
        "    idxs <- as.integer(row) + 1L",
        "  } else idxs <- seq_len(n)",
        "  is_fac <- is.factor(values)",
        "  text <- if (is_fac) as.character(values) else values",
        "  sub_text <- text[idxs]",
        "  if (whole_cell) {",
        "    ascii_lower <- function(s) chartr(\"ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"abcdefghijklmnopqrstuvwxyz\", s)",
        "    key <- if (match_case) sub_text else ascii_lower(sub_text)",
        "    pat <- if (match_case) find else ascii_lower(find)",
        "    hit <- !is.na(key) & key == pat",
        "    sub_text[hit] <- replacement",
        "  } else if (match_case) {",
        "    sub_text[!is.na(sub_text)] <- gsub(find, replacement, sub_text[!is.na(sub_text)], fixed = TRUE)",
        "  } else {",
        "    chars <- strsplit(find, \"\", fixed = TRUE)[[1L]]",
        "    escaped <- paste(vapply(chars, function(ch) if (grepl(\"^[A-Za-z]$\", ch)) sprintf(\"[%s%s]\", tolower(ch), toupper(ch)) else if (ch %in% c(\".\", \"\\\\\", \"|\", \"^\", \"$\", \"*\", \"+\", \"?\", \"(\", \")\", \"[\", \"]\", \"{\", \"}\")) paste0(\"\\\\\", ch) else ch, character(1L)), collapse = \"\")",
        "    rep_esc <- gsub(\"\\\\\", \"\\\\\\\\\", replacement, fixed = TRUE)",
        "    sub_text[!is.na(sub_text)] <- gsub(escaped, rep_esc, sub_text[!is.na(sub_text)], perl = TRUE)",
        "  }",
        "  text[idxs] <- sub_text",
        "  if (is_fac) {",
        "    lv <- unique(c(levels(values), sub_text[!is.na(sub_text)]))",
        "    res <- factor(text, levels = lv, ordered = is.ordered(values))",
        "    if (!is.null(attr(values, \"names\", exact = TRUE))) attr(res, \"names\") <- attr(values, \"names\", exact = TRUE)",
        "    return(res)",
        "  }",
        "  if (!is.null(attr(values, \"names\", exact = TRUE))) attr(text, \"names\") <- attr(values, \"names\", exact = TRUE)",
        "  text",
        "}"
      )
    )
  }

  r_add_read_lookup_helper <- function(script, file_format) {
    if (!is.null(script$helpers[["read_lookup"]])) return(invisible(NULL))
    delimited_reader <- function(separator) {
      c(
        "read_lookup <- function(path) {",
        "  tryCatch({",
        "    raw <- readBin(path, \"raw\", n = file.info(path)$size)",
        "    text <- sub(\"^\\ufeff\", \"\", rawToChar(raw)); raw <- charToRaw(text)",
        "    quotes <- which(raw == as.raw(34L)); cr <- which(raw == as.raw(13L))",
        "    inside <- if (length(quotes) && length(cr)) cr[findInterval(cr, quotes) %% 2L == 1L] else integer()",
        "    marker <- NULL",
        "    if (length(inside)) { cp <- 57344L; while (grepl(intToUtf8(cp), text, fixed = TRUE)) cp <- cp + 1L; marker <- intToUtf8(cp); mb <- charToRaw(marker); delta <- integer(length(raw)); delta[inside] <- length(mb) - 1L; idx <- seq_along(raw) + c(0L, cumsum(delta))[seq_along(raw)]; out <- raw(length(raw) + sum(delta)); out[idx] <- raw; out[rep(idx[inside], each = length(mb)) + rep(seq_len(length(mb)) - 1L, times = length(inside))] <- mb; text <- rawToChar(out) }",
        sprintf("    frame <- utils::read.table(text = text, header = TRUE, sep = %s, quote = \"\\\"\", dec = \".\", row.names = NULL, fill = FALSE, comment.char = \"\", check.names = FALSE, stringsAsFactors = FALSE, blank.lines.skip = TRUE, na.strings = c(\"\", \"NA\"), numerals = \"no.loss\", encoding = \"UTF-8\")", separator),
        "    if (!is.null(marker)) { names(frame) <- gsub(marker, \"\\r\", names(frame), fixed = TRUE); for (i in seq_along(frame)) if (is.character(frame[[i]])) frame[[i]] <- gsub(marker, \"\\r\", frame[[i]], fixed = TRUE) }",
        "    frame",
        "  }, error = function(e) stop(sprintf(\"Couldn't read the lookup file '%s': %s\", path, conditionMessage(e)), call. = FALSE))",
        "}"
      )
    }
    reader_lines <- switch(
      file_format,
      csv = delimited_reader("\",\""),
      tsv = delimited_reader("\"\\t\""),
      parquet = c(
        "read_lookup <- function(path) {",
        "  if (requireNamespace(\"arrow\", quietly = TRUE)) return(as.data.frame(arrow::read_parquet(path), stringsAsFactors = FALSE))",
        "  if (requireNamespace(\"nanoparquet\", quietly = TRUE)) return(as.data.frame(nanoparquet::read_parquet(path), stringsAsFactors = FALSE))",
        "  stop(\"Reading Parquet lookup files requires arrow or nanoparquet.\", call. = FALSE)",
        "}"
      ),
      c(
        "read_lookup <- function(path) {",
        "  con <- file(path, open = \"r\", encoding = \"UTF-8\"); on.exit(close(con), add = TRUE)",
        "  as.data.frame(jsonlite::stream_in(con, verbose = FALSE), stringsAsFactors = FALSE)",
        "}"
      )
    )
    script$add_helper("read_lookup", "Read a lookup table from disk.", reader_lines)
    invisible(NULL)
  }

  r_add_compact_lookup_helpers <- function(script, file_format, library = "base") {
    append_lines <- if (identical(library, "base")) {
      c(
        "  frame_attrs <- attributes(df)",
        "  frame_attrs[[\"row.names\"]] <- .row_names_info(df, 0L)",
        "  frame_attrs[[\"names\"]] <- c(names(df), new_names)",
        "  vals <- unclass(df)",
        "  vals[length(vals) + seq_along(lookup_outputs)] <- out_cols",
        "  attributes(vals) <- frame_attrs",
        "  vals"
      )
    } else {
      c(
        "  vals <- unclass(df)",
        "  vals[length(vals) + seq_along(lookup_outputs)] <- out_cols",
        "  structure(vals, names = c(names(df), new_names), row.names = .row_names_info(df, 0L), class = class(df))"
      )
    }
    r_add_read_lookup_helper(script, file_format)
    script$add_helper(
      "lookup_columns",
      "Append columns matched by exact unique lookup keys while preserving row order.",
      c(
        "lookup_columns <- function(df, lookup, keys, lookup_keys, lookup_outputs, new_names) {",
        "  lnms <- names(lookup)",
        "  for (nm in c(lookup_keys, lookup_outputs)) {",
        "    if (!(nm %in% lnms)) stop(sprintf(\"The lookup file has no column named '%s'.\", nm), call. = FALSE)",
        "    if (sum(lnms == nm) > 1L) stop(sprintf(\"The lookup file has more than one column named '%s'.\", nm), call. = FALSE)",
        "  }",
        "  if (any(tolower(new_names) %in% tolower(names(df))) || anyDuplicated(tolower(new_names))) stop(\"Look up columns output names collide with existing columns.\", call. = FALSE)",
        "  sep <- intToUtf8(31L)",
        "  make_key <- function(frame, cols) {",
        "    parts <- lapply(cols, function(c) frame[[c]])",
        "    na_row <- Reduce(`|`, lapply(parts, is.na))",
        "    text <- do.call(paste, c(lapply(parts, as.character), sep = sep))",
        "    text[na_row] <- NA_character_",
        "    text",
        "  }",
        "  rk <- make_key(lookup, lookup_keys)",
        "  present <- which(!is.na(rk))",
        "  if (anyDuplicated(rk[present])) {",
        "    first <- present[duplicated(rk[present])][[1L]]",
        "    vals <- paste(sprintf(\"%s = %s\", lookup_keys, vapply(lookup_keys, function(c) { v <- lookup[[c]][[first]]; if (is.character(v)) paste0('\"', gsub('\"', '\\\\\"', gsub('\\\\', '\\\\\\\\', v)), '\"') else if (is.logical(v)) tolower(as.character(v)) else as.character(v) }, character(1L))), collapse = \" and \")",
        "    stop(sprintf(\"The lookup file has more than one row where %s. Each key must match at most one row.\", vals), call. = FALSE)",
        "  }",
        "  lk <- make_key(df, keys)",
        "  pos <- match(lk, rk, incomparables = NA_character_)",
        "  out_cols <- lapply(lookup_outputs, function(nm) unname(lookup[[nm]][pos]))",
        "  if (inherits(df, \"data.table\")) {",
        "    for (i in seq_along(lookup_outputs)) data.table::set(df, j = new_names[[i]], value = out_cols[[i]])",
        "    return(df)",
        "  }",
        append_lines,
        "}"
      )
    )
  }

  r_add_join_rows_helper <- function(script, join_type) {
    used_types <- unique(c(if (is.null(script$join_types)) character() else script$join_types, as.character(join_type)))
    script$join_types <- used_types
    has_semi <- any(used_types %in% c("semi", "anti"))
    has_match <- any(!used_types %in% c("semi", "anti"))
    has_expand <- any(used_types %in% c("left", "full"))
    has_right <- any(used_types %in% c("right", "full"))
    lines <- c(
      "join_rows <- function(left, right, join_type, keys, outputs, library = \"base\") {",
      "  if (inherits(left, \"indexed_frame\")) left <- collapse::unindex(left)",
      "  if (inherits(right, \"indexed_frame\")) right <- collapse::unindex(right)",
      "  jkind <- function(col) {",
      "    if (is.matrix(col) || is.array(col)) return(\"unknown\")",
      "    if (inherits(col, \"clock_time_point\") || inherits(col, \"POSIXct\")) return(\"datetime\")",
      "    if (inherits(col, \"integer64\")) return(\"integer\")",
      "    if (inherits(col, \"Date\")) return(\"date\")",
      "    if (inherits(col, \"difftime\")) return(\"duration\")",
      "    if (is.factor(col) || is.character(col)) return(\"string\")",
      "    if (is.list(col)) { for (v in col) if (!is.null(v)) return(if (is.list(v) && !is.null(names(v))) \"struct\" else \"list\"); return(\"list\") }",
      "    switch(typeof(col), logical = \"boolean\", integer = \"integer\", double = \"float\", \"unknown\")",
      "  }",
      "  lnames <- if (is.null(names(left))) rep(\"\", length(left)) else names(left)",
      "  vis_l <- seq_along(lnames)",
      "  rnames <- if (is.null(names(right))) rep(\"\", length(right)) else names(right)",
      "  lk <- vapply(vis_l, function(i) jkind(left[[i]]), \"\", USE.NAMES = FALSE)",
      "  rk <- vapply(seq_along(rnames), function(i) jkind(right[[i]]), \"\", USE.NAMES = FALSE)",
      "  kplan <- lapply(keys, function(p) {",
      "    lp <- match(p[[1L]], lnames); rp <- match(p[[2L]], rnames)",
      "    if (is.na(lp) || is.na(rp) || !identical(lk[[lp]], rk[[rp]])) stop(sprintf(\"Key columns '%s' and '%s' must exist and have the same type.\", p[[1L]], p[[2L]]), call. = FALSE)",
      "    list(lp = lp, rp = rp, kind = lk[[lp]])",
      "  })",
      "  oplan <- lapply(outputs, function(p) list(rp = match(p[[1L]], rnames), nm = p[[2L]]))",
      "  lrows <- nrow(left); rrows <- nrow(right); lcodes <- rep(1, lrows); rcodes <- rep(1, rrows); bound <- 1",
      "  for (kp in kplan) {",
      "    lc <- left[[vis_l[[kp$lp]]]]; rc <- right[[kp$rp]]; i64 <- inherits(lc, \"integer64\") || inherits(rc, \"integer64\")",
      "    norm <- function(col) { m <- is.na(col); v <- if (identical(kp$kind, \"string\")) as.character(col) else if (identical(kp$kind, \"integer\")) { if (i64) as.character(col) else as.integer(col) } else if (identical(kp$kind, \"boolean\")) as.logical(col) else as.double(unclass(col)); v[m] <- NA; list(v = v, m = m) }",
      "    lp_v <- norm(lc); rp_v <- norm(rc); dist <- unique(c(lp_v$v[!lp_v$m], rp_v$v[!rp_v$m])); w <- max(length(dist), 1L)",
      "    if (bound * w > 2^53) { seen <- unique(c(lcodes[!is.na(lcodes)], rcodes[!is.na(rcodes)])); lcodes <- match(lcodes, seen); rcodes <- match(rcodes, seen); bound <- max(length(seen), 1) }",
      "    lcodes <- (lcodes - 1) * w + match(lp_v$v, dist); rcodes <- (rcodes - 1) * w + match(rp_v$v, dist); bound <- bound * w",
      "  }",
      "  pl <- which(!is.na(lcodes)); pr <- which(!is.na(rcodes)); ul <- unique(lcodes[pl]); ur <- unique(rcodes[pr])",
      "  rg_for_l <- if (length(ur) == 0L) rep(NA_integer_, lrows) else match(lcodes, ur)"
    )
    if (has_match) {
      lines <- c(
        lines,
        "  lc_cnt <- if (length(pl) > 0L) tabulate(match(lcodes[pl], ul), nbins = length(ul)) else integer()",
        "  rc_cnt <- if (length(pr) > 0L) tabulate(match(rcodes[pr], ur), nbins = length(ur)) else integer()",
        "  cr <- if (length(ur) == 0L) integer() else match(ur, ul); sh <- which(!is.na(cr))",
        "  ml <- sum(as.double(lc_cnt[cr[sh]])); mr <- sum(as.double(rc_cnt[sh])); pairs <- sum(as.double(lc_cnt[cr[sh]]) * as.double(rc_cnt[sh]))",
        "  pred <- pairs + (if (join_type %in% c(\"left\", \"full\")) lrows - ml else 0) + (if (join_type %in% c(\"right\", \"full\")) rrows - mr else 0)",
        "  if (pred > 5000000) stop(sprintf(\"Join would produce %s rows, exceeding the limit of 5,000,000. Filter the inputs or choose a different join type before trying again.\", format(pred, big.mark = \",\", scientific = FALSE, trim = TRUE)), call. = FALSE)",
        "  lmc <- integer(lrows); vg <- which(!is.na(rg_for_l)); if (length(vg) > 0L) lmc[vg] <- rc_cnt[rg_for_l[vg]]",
        "  rg <- if (length(pr) > 0L) split(pr, factor(match(rcodes[pr], ur), levels = seq_along(ur))) else vector(\"list\", length(ur))",
        "  mlr <- which(lmc > 0L)",
        "  mlpos <- if (length(mlr) > 0L) rep(as.integer(mlr), lmc[mlr]) else integer()",
        "  mrpos <- if (length(mlr) > 0L) as.integer(unlist(rg[rg_for_l[mlr]], use.names = FALSE)) else integer()"
      )
    }
    if (has_expand) {
      lines <- c(
        lines,
        "  expand_left <- function() {",
        "    if (lrows == 0L) return(list(l = integer(), r = integer()))",
        "    cnt <- pmax(lmc, 1L); lp <- rep(seq_len(lrows), cnt); rp <- rep.int(-1L, length(lp))",
        "    if (length(mlr) > 0L) { st <- cumsum(c(1L, cnt[-length(cnt)])); rp[sequence(cnt[mlr], from = st[mlr])] <- mrpos }",
        "    list(l = as.integer(lp), r = rp)",
        "  }"
      )
    }
    if (has_semi && !has_match) {
      lines <- c(
        lines,
        "  hit <- !is.na(lcodes) & !is.na(rg_for_l)",
        "  lpos_out <- as.integer(if (identical(join_type, \"semi\")) which(hit) else which(!hit)); rpos_out <- rep.int(-1L, length(lpos_out))"
      )
    } else if (identical(used_types, "inner")) {
      lines <- c(lines, "  lpos_out <- mlpos; rpos_out <- mrpos")
    } else if (identical(used_types, "left")) {
      lines <- c(lines, "  ex <- expand_left(); lpos_out <- ex$l; rpos_out <- ex$r")
    } else if (identical(used_types, "right")) {
      lines <- c(lines, "  rh <- logical(rrows); if (length(mrpos) > 0L) rh[mrpos] <- TRUE; re <- which(!rh)", "  lpos_out <- c(mlpos, rep.int(-1L, length(re))); rpos_out <- c(mrpos, as.integer(re))")
    } else if (identical(used_types, "full")) {
      lines <- c(lines, "  rh <- logical(rrows); if (length(mrpos) > 0L) rh[mrpos] <- TRUE; re <- which(!rh); ex <- expand_left()", "  lpos_out <- c(ex$l, rep.int(-1L, length(re))); rpos_out <- c(ex$r, as.integer(re))")
    } else {
      lines <- c(
        lines,
        "  if (join_type %in% c(\"semi\", \"anti\")) { hit <- !is.na(lcodes) & !is.na(rg_for_l); lpos_out <- as.integer(if (identical(join_type, \"semi\")) which(hit) else which(!hit)); rpos_out <- rep.int(-1L, length(lpos_out)) }",
        "  else if (identical(join_type, \"inner\")) { lpos_out <- mlpos; rpos_out <- mrpos }",
        "  else if (identical(join_type, \"left\")) { ex <- expand_left(); lpos_out <- ex$l; rpos_out <- ex$r }",
        "  else { rh <- logical(rrows); if (length(mrpos) > 0L) rh[mrpos] <- TRUE; re <- which(!rh); if (identical(join_type, \"right\")) { lpos_out <- c(mlpos, rep.int(-1L, length(re))); rpos_out <- c(mrpos, as.integer(re)) } else { ex <- expand_left(); lpos_out <- c(ex$l, rep.int(-1L, length(re))); rpos_out <- c(ex$r, as.integer(re)) } }"
      )
    }
    lines <- c(lines, "  take <- function(col, pos) { idx <- pos; idx[idx < 0L] <- NA_integer_; col[idx] }")
    if (has_right) {
      lines <- c(
        lines,
        "  coal <- function(lc, rc, k, lp, rp) {",
        "    ol <- take(lc, lp); if (!any(lp < 0L)) return(ol)",
        "    nr <- lp < 0L; or <- take(rc, rp[nr])",
        "    if (identical(k, \"string\")) { out <- as.character(ol); out[nr] <- as.character(or); if (!is.factor(lc)) return(out); ex <- if (is.factor(rc)) levels(rc) else unique(out[!is.na(out)]); return(factor(out, levels = c(levels(lc), setdiff(ex, levels(lc))), ordered = is.ordered(lc))) }",
        "    if (identical(k, \"integer\")) { if (inherits(lc, \"integer64\") || inherits(rc, \"integer64\")) { a <- if (inherits(lc, \"integer64\")) ol else bit64::as.integer64(ol); b <- if (inherits(rc, \"integer64\")) or else bit64::as.integer64(or); a[nr] <- b; return(a) }; out <- as.integer(ol); out[nr] <- as.integer(or); return(out) }",
        "    if (identical(k, \"boolean\")) { out <- as.logical(ol); out[nr] <- as.logical(or); return(out) }",
        "    out <- as.double(unclass(ol)); out[nr] <- as.double(unclass(or)); structure(out, class = \"Date\")",
        "  }",
        "  kpos <- vapply(kplan, `[[`, integer(1L), \"lp\")",
        "  out_cols <- c(lapply(seq_along(lnames), function(i) { ki <- match(i, kpos); if (join_type %in% c(\"right\", \"full\") && !is.na(ki) && any(lpos_out < 0L)) coal(left[[vis_l[[i]]]], right[[kplan[[ki]]$rp]], kplan[[ki]]$kind, lpos_out, rpos_out) else take(left[[vis_l[[i]]]], lpos_out) }), lapply(oplan, function(e) take(right[[e$rp]], rpos_out)))"
      )
    } else {
      lines <- c(lines, "  out_cols <- c(lapply(seq_along(lnames), function(i) take(left[[vis_l[[i]]]], lpos_out)), lapply(oplan, function(e) take(right[[e$rp]], rpos_out)))")
    }
    lines <- c(
      lines,
      "  out_nms <- c(lnames, vapply(oplan, `[[`, \"\", \"nm\", USE.NAMES = FALSE)); n_out <- length(lpos_out)",
      "  if (inherits(left, \"data.table\")) { names(out_cols) <- out_nms; res <- data.table::as.data.table(out_cols); data.table::setnames(res, out_nms); data.table::setattr(res, \"row.names\", .set_row_names(n_out)); return(res) }",
      "  cls <- if (inherits(left, \"tbl_df\")) class(left) else \"data.frame\"",
      "  structure(out_cols, names = out_nms, row.names = .set_row_names(n_out), class = cls)",
      "}"
    )
    script$helpers[["join_rows"]] <- NULL
    script$add_helper("join_rows", "Join rows from another dataframe or lookup file after df.", lines)
    invisible(NULL)
  }

  r_join_pairs <- function(pairs) {
    if (length(pairs) == 0L) return("list()")
    parts <- vapply(pairs, function(pair) {
      sprintf("c(%s, %s)", r_string(pair[[1L]]), r_string(pair[[2L]]))
    }, character(1L), USE.NAMES = FALSE)
    sprintf("list(%s)", paste(parts, collapse = ", "))
  }

  r_add_append_rows_helper <- function(script) {
    if (!is.null(script$helpers[["append_rows"]])) return(invisible(NULL))
    script$add_helper(
      "append_rows",
      "Append rows from a dataframe or lookup file after df.",
      c(
        "append_rows <- function(left, right, library = \"base\") {",
        "  if (inherits(left, \"indexed_frame\")) left <- collapse::unindex(left)",
        "  if (inherits(right, \"indexed_frame\")) right <- collapse::unindex(right)",
        "  akind <- function(col) {",
        "    if (is.matrix(col) || is.array(col)) return(\"unknown\")",
        "    if (inherits(col, \"clock_time_point\") || inherits(col, \"POSIXct\")) return(\"datetime\")",
        "    if (inherits(col, \"integer64\")) return(\"integer\")",
        "    if (inherits(col, \"Date\")) return(\"date\")",
        "    if (inherits(col, \"difftime\")) return(\"duration\")",
        "    if (is.factor(col) || is.character(col)) return(\"string\")",
        "    if (is.list(col)) { for (v in col) if (!is.null(v)) return(if (is.list(v) && !is.null(names(v))) \"struct\" else \"list\"); return(\"list\") }",
        "    switch(typeof(col), logical = \"boolean\", integer = \"integer\", double = \"float\", \"unknown\")",
        "  }",
        "  lnames <- if (is.null(names(left))) rep(\"\", length(left)) else names(left)",
        "  rnames <- if (is.null(names(right))) rep(\"\", length(right)) else names(right)",
        "  lt <- stats::setNames(vapply(left, akind, \"\"), lnames); rt <- stats::setNames(vapply(right, akind, \"\"), rnames)",
        "  ordered <- c(lnames, rnames[!rnames %in% lnames]); rrows <- as.integer(nrow(right))",
        "  if (rrows == 0L && identical(ordered, lnames)) return(left)",
        "  miss <- function(col, n) if (n == 0L) col[integer()] else col[rep(NA_integer_, n)]",
        "  as_px <- function(col) if (inherits(col, \"POSIXct\")) col else clock::as_date_time(col, zone = \"UTC\")",
        "  cat_col <- function(a, b, k) {",
        "    if (identical(k, \"string\")) { if (!is.factor(a) || !is.factor(b)) return(c(as.character(a), as.character(b))); return(factor(c(as.character(a), as.character(b)), levels = c(levels(a), setdiff(levels(b), levels(a))), ordered = is.ordered(a) && is.ordered(b))) }",
        "    if (identical(k, \"integer\")) { if (inherits(a, \"integer64\") || inherits(b, \"integer64\")) { x <- if (inherits(a, \"integer64\")) a else bit64::as.integer64(a); y <- if (inherits(b, \"integer64\")) b else bit64::as.integer64(b); return(structure(c(unclass(x), unclass(y)), class = \"integer64\")) }; return(as.integer(c(a, b))) }",
        "    if (identical(k, \"float\")) return(as.double(c(suppressWarnings(as.double(a)), suppressWarnings(as.double(b)))))",
        "    if (identical(k, \"boolean\")) return(as.logical(c(a, b)))",
        "    if (identical(k, \"date\")) return(structure(c(as.double(a), as.double(b)), class = \"Date\"))",
        "    if (identical(k, \"datetime\")) { if (inherits(a, \"clock_time_point\") && inherits(b, \"clock_time_point\")) return(vctrs::vec_c(a, b)); lp <- as_px(a); res <- structure(c(as.double(lp), as.double(as_px(b))), class = c(\"POSIXct\", \"POSIXt\")); tz <- attr(if (inherits(a, \"POSIXct\")) a else lp, \"tzone\", exact = TRUE); if (!is.null(tz)) attr(res, \"tzone\") <- tz; return(res) }",
        "    if (identical(k, \"duration\")) { u <- attr(a, \"units\", exact = TRUE); if (is.null(u)) u <- \"secs\"; return(as.difftime(c(as.double(a, units = u), as.double(b, units = u)), units = u)) }",
        "    res <- c(unclass(a), unclass(b)); if (!identical(class(a), \"list\") && !is.null(class(a))) class(res) <- class(a); res",
        "  }",
        "  out <- lapply(ordered, function(nm) {",
        "    lk <- if (nm %in% lnames) lt[[nm]] else NULL; rk <- if (nm %in% rnames) rt[[nm]] else NULL",
        "    if (rrows == 0L) return(if (!is.null(lk)) left[[nm]] else miss(right[[nm]], nrow(left)))",
        "    k <- if (!is.null(lk) && !is.null(rk)) { if (identical(lk, rk)) lk else if (lk %in% c(\"integer\", \"float\") && rk %in% c(\"integer\", \"float\")) \"float\" else stop(sprintf(\"Can't append column '%s': incompatible types %s and %s.\", nm, lk, rk), call. = FALSE) } else if (!is.null(lk)) lk else rk",
        "    if (!is.null(lk) && !is.null(rk)) cat_col(left[[nm]], right[[nm]], k) else if (!is.null(lk)) cat_col(left[[nm]], miss(left[[nm]], rrows), k) else cat_col(miss(right[[nm]], nrow(left)), right[[nm]], k)",
        "  })",
        "  names(out) <- ordered; rn <- if (rrows == 0L) attr(left, \"row.names\", exact = TRUE) else .set_row_names(as.integer(nrow(left)) + rrows)",
        "  if (inherits(left, \"data.table\")) { data.table::setDT(out); data.table::setnames(out, ordered); data.table::setattr(out, \"row.names\", rn); return(out) }",
        "  structure(out, names = ordered, row.names = rn, class = if (inherits(left, \"tbl_df\")) class(left) else \"data.frame\")",
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_bin_column_helper <- function(script, method) {
    used_methods <- unique(c(if (is.null(script$bin_methods)) character() else script$bin_methods, as.character(method)))
    script$bin_methods <- used_methods
    cut_lines <- if (identical(used_methods, "custom")) {
      "  cuts <- as.double(thresholds)"
    } else if (identical(used_methods, "equalWidth")) {
      "  lo <- min(present); hi <- max(present); cuts <- if (identical(lo, hi)) numeric() else lo * (1 - seq_len(bin_count - 1L) / bin_count) + hi * (seq_len(bin_count - 1L) / bin_count)"
    } else if (identical(used_methods, "quantile")) {
      c(
        "  bins <- if (identical(quantile, \"quartiles\")) 4L else 10L; ord <- sort(present); sz <- length(ord)",
        "  cuts <- vapply(seq_len(bins - 1L), function(i) { p <- (sz - 1) * i / bins; l <- floor(p); r <- p - l; if (r == 0) ord[[l + 1L]] else ord[[l + 1L]] * (1 - r) + ord[[l + 2L]] * r }, double(1L), USE.NAMES = FALSE)"
      )
    } else {
      c(
        "  if (identical(method, \"custom\")) cuts <- as.double(thresholds)",
        "  else if (identical(method, \"equalWidth\")) { lo <- min(present); hi <- max(present); cuts <- if (identical(lo, hi)) numeric() else lo * (1 - seq_len(bin_count - 1L) / bin_count) + hi * (seq_len(bin_count - 1L) / bin_count) }",
        "  else { bins <- if (identical(quantile, \"quartiles\")) 4L else 10L; ord <- sort(present); sz <- length(ord); cuts <- vapply(seq_len(bins - 1L), function(i) { p <- (sz - 1) * i / bins; l <- floor(p); r <- p - l; if (r == 0) ord[[l + 1L]] else ord[[l + 1L]] * (1 - r) + ord[[l + 2L]] * r }, double(1L), USE.NAMES = FALSE) }"
      )
    }
    script$helpers[["bin_column_values"]] <- NULL
    script$add_helper(
      "bin_column_values",
      "Compute 1-based integer bins from finite numeric values.",
      c(
        "bin_column_values <- function(values, method, bin_count = NULL, quantile = NULL, thresholds = NULL) {",
        "  nums <- suppressWarnings(as.double(values))",
        "  if (inherits(values, \"integer64\")) nums[bit64::is.na.integer64(values)] <- NA_real_",
        "  if (length(nums) == 0L) return(integer())",
        "  valid <- !is.na(nums) & is.finite(nums); present <- nums[valid]",
        "  if (length(present) == 0L) return(rep.int(NA_integer_, length(nums)))",
        cut_lines,
        "  out <- rep.int(NA_integer_, length(nums)); out[valid] <- findInterval(present, cuts, left.open = TRUE) + 1L; out",
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_datetime_part_helper <- function(script, part) {
    parts <- unique(c(if (is.null(script$dt_parts)) character() else script$dt_parts, as.character(part)))
    script$dt_parts <- parts
    expr_for <- function(p) {
      switch(
        p,
        year = "as.integer(lt$year + 1900L)",
        quarter = "as.integer(lt$mon %/% 3L + 1L)",
        month = "as.integer(lt$mon + 1L)",
        day = "as.integer(lt$mday)",
        weekday = "as.integer(ifelse(lt$wday == 0L, 7L, lt$wday))",
        week = "as.integer(format(lt, \"%V\"))",
        hour = "if (inherits(x, \"Date\")) integer(length(p)) else as.integer(lt$hour)",
        minute = "if (inherits(x, \"Date\")) integer(length(p)) else as.integer(lt$min)",
        second = "if (inherits(x, \"Date\")) integer(length(p)) else as.integer(floor(lt$sec))"
      )
    }
    val_lines <- if (length(parts) == 1L) {
      sprintf("  out[p] <- %s; out", expr_for(parts[[1L]]))
    } else {
      c(
        "  out[p] <- switch(part,",
        paste0("    ", vapply(parts, function(p) sprintf("%s = %s", p, expr_for(p)), "", USE.NAMES = FALSE), collapse = ",\n"),
        "  ); out"
      )
    }
    signature <- if (length(parts) == 1L && !isTRUE(script$dt_multi_part)) {
      "extract_datetime_part <- function(x) {"
    } else {
      "extract_datetime_part <- function(x, part) {"
    }
    script$helpers[["extract_datetime_part"]] <- NULL
    script$add_helper(
      "extract_datetime_part",
      "Extract a calendar or clock part from a Date or POSIXct column.",
      c(
        signature,
        "  out <- rep.int(NA_integer_, length(x)); p <- which(!is.na(x)); if (length(p) == 0L) return(out)",
        "  tz <- if (inherits(x, \"Date\")) \"UTC\" else { z <- attr(x, \"tzone\", exact = TRUE); if (is.null(z) || !nzchar(z[[1L]])) \"UTC\" else z[[1L]] }",
        "  lt <- as.POSIXlt(if (inherits(x, \"Date\")) as.double(unclass(x)[p]) * 86400 else floor(as.double(unclass(x)[p])), origin = \"1970-01-01\", tz = tz)",
        val_lines,
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_compact_civil_tz_helpers <- function(script) {
    script$add_helper(
      "dt_civil",
      "Convert epoch days to and from proleptic Gregorian dates and localize wall-clock seconds.",
      c(
        "dt_civil <- list(",
        "  to_days = function(y, m, d) { y <- y - (m <= 2); era <- floor(y / 400); yoe <- y - era * 400; doy <- floor((153 * (m + ifelse(m > 2, -3, 9)) + 2) / 5) + d - 1; era * 146097 + yoe * 365 + floor(yoe / 4) - floor(yoe / 100) + doy - 719468 },",
        "  from_days = function(days) { z <- floor(days) + 719468; era <- floor(z / 146097); doe <- z - era * 146097; yoe <- floor((doe - floor(doe / 1460) + floor(doe / 36524) - floor(doe / 146096)) / 365); doy <- doe - (365 * yoe + floor(yoe / 4) - floor(yoe / 100)); mp <- floor((5 * doy + 2) / 153); m <- mp + ifelse(mp < 10, 3, -9); list(year = yoe + era * 400 + (m <= 2), month = m, day = doy - floor((153 * mp + 2) / 5) + 1) },",
        "  offset = function(sec, tz) { out <- rep(NA_real_, length(sec)); p <- !is.na(sec); if (!any(p)) return(out); w <- floor(sec[p]); lt <- as.POSIXlt(w, origin = \"1970-01-01\", tz = tz); out[p] <- dt_civil$to_days(lt$year + 1900, lt$mon + 1, lt$mday) * 86400 + lt$hour * 3600 + lt$min * 60 + floor(lt$sec) - w; out },",
        "  localize = function(wall, tz) { out <- rep(NA_real_, length(wall)); p <- !is.na(wall); if (!any(p)) return(out); v <- wall[p]; w <- floor(v); fr <- v - w; offs <- cbind(dt_civil$offset(w - 86400, tz), dt_civil$offset(w, tz), dt_civil$offset(w + 86400, tz), dt_civil$offset(w - 21600, tz), dt_civil$offset(w + 21600, tz)); best <- rep(NA_real_, length(w)); for (j in seq_len(ncol(offs))) { o <- offs[, j]; inst <- w - o; ok <- !is.na(o) & !is.na(dt_civil$offset(inst, tz)) & dt_civil$offset(inst, tz) == o; b <- ok & (is.na(best) | inst < best); best[b] <- inst[b] }; m <- is.na(best); if (any(m)) best[m] <- w[m] - dt_civil$offset(w[m] - 2 * 86400, tz); out[p] <- best + fr; out }",
        ")"
      )
    )
    invisible(NULL)
  }

  r_add_truncate_datetime_helper <- function(script) {
    r_add_compact_civil_tz_helpers(script)
    script$add_helper(
      "truncate_datetime",
      "Truncate Date or POSIXct values to the start of the requested calendar or clock unit.",
      c(
        "truncate_datetime <- function(x, part) {",
        "  tday <- function(d) { if (identical(part, \"day\")) return(d); if (identical(part, \"week\")) return(d - ((d + 3) %% 7)); c <- dt_civil$from_days(d); dt_civil$to_days(c$year, if (identical(part, \"year\")) 1 else c$month, 1) }",
        "  if (inherits(x, \"Date\")) return(if (part %in% c(\"hour\", \"minute\")) x else structure(as.double(tday(floor(as.double(unclass(x))))), class = \"Date\"))",
        "  sec <- as.double(unclass(x)); tz <- attr(x, \"tzone\", exact = TRUE); aware <- !is.null(tz) && nzchar(tz[[1L]])",
        "  wall <- if (aware) sec + dt_civil$offset(floor(sec), tz[[1L]]) else sec; out <- rep.int(NA_real_, length(wall)); p <- !is.na(wall)",
        "  if (any(p)) { w <- floor(wall[p]); d <- floor(w / 86400); cs <- w - d * 86400; hr <- if (part %in% c(\"hour\", \"minute\")) floor(cs / 3600) else 0; mn <- if (identical(part, \"minute\")) floor((cs - hr * 3600) / 60) else 0; tw <- tday(d) * 86400 + hr * 3600 + mn * 60; out[p] <- if (aware) dt_civil$localize(tw, tz[[1L]]) else tw }",
        "  res <- structure(out, class = c(\"POSIXct\", \"POSIXt\")); if (!is.null(tz)) attr(res, \"tzone\") <- tz; res",
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_date_add_helper <- function(script) {
    r_add_compact_civil_tz_helpers(script)
    script$add_helper(
      "date_add_values",
      "Add calendar or clock intervals to a Date or POSIXct column.",
      c(
        "date_add_values <- function(x, amount, unit) {",
        "  shift_m <- function(d, dm) { c <- dt_civil$from_days(d); tot <- c$year * 12 + (c$month - 1) + dm; ny <- floor(tot / 12); nm <- tot - ny * 12 + 1; dim <- dt_civil$to_days(ny, nm + 1, 1) - dt_civil$to_days(ny, nm, 1); dt_civil$to_days(ny, nm, pmin(c$day, dim)) }",
        "  mult <- switch(unit, hour = 3600, minute = 60, second = 1, NULL)",
        "  if (inherits(x, \"Date\")) {",
        "    d <- as.double(unclass(x))",
        "    if (is.null(mult)) return(structure(as.double(if (unit %in% c(\"week\", \"day\")) d + amount * if (identical(unit, \"week\")) 7 else 1 else shift_m(floor(d), amount * switch(unit, year = 12, quarter = 3, month = 1))), class = \"Date\"))",
        "    if (any(!is.na(d) & d != floor(d))) stop(\"Add to date cannot use a fractional Date\", call. = FALSE)",
        "    return(structure(d * 86400 + amount * mult, class = c(\"POSIXct\", \"POSIXt\")))",
        "  }",
        "  sec <- as.double(unclass(x)); tz <- attr(x, \"tzone\", exact = TRUE); aware <- !is.null(tz) && nzchar(tz[[1L]])",
        "  if (!is.null(mult)) { res <- structure(sec + amount * mult, class = c(\"POSIXct\", \"POSIXt\")); if (!is.null(tz)) attr(res, \"tzone\") <- tz; return(res) }",
        "  wall <- if (aware) sec + dt_civil$offset(floor(sec), tz[[1L]]) else sec; out <- rep.int(NA_real_, length(wall)); p <- !is.na(wall)",
        "  if (any(p)) { v <- wall[p]; w <- floor(v); d <- floor(w / 86400); td <- if (unit %in% c(\"week\", \"day\")) d + amount * if (identical(unit, \"week\")) 7 else 1 else shift_m(d, amount * switch(unit, year = 12, quarter = 3, month = 1)); tw <- td * 86400 + (v - d * 86400); out[p] <- if (aware) dt_civil$localize(tw, tz[[1L]]) else tw }",
        "  res <- structure(out, class = c(\"POSIXct\", \"POSIXt\")); if (!is.null(tz)) attr(res, \"tzone\") <- tz; res",
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_live_dataframe_helper <- function(script) {
    script$add_helper(
      "live_dataframe",
      "Resolve one live notebook dataframe variable by name.",
      c(
        "live_dataframe <- function(name, env = parent.frame(2L)) {",
        "  if (!exists(name, envir = env, inherits = FALSE)) stop(sprintf(\"Live dataframe '%s' is not available. Run the cell that defines it, then try again.\", name), call. = FALSE)",
        "  get(name, envir = env, inherits = FALSE)",
        "}"
      )
    )
    invisible(NULL)
  }

  r_add_compact_cast_helper <- function(script, targets) {
    lines <- c("cast_values <- function(values, target) {")
    if ("string" %in% targets || "character" %in% targets) {
      lines <- c(lines, "  if (target %in% c(\"string\", \"character\")) return(as.character(values))")
    }
    if ("float" %in% targets || "double" %in% targets) {
      lines <- c(
        lines,
        "  if (target %in% c(\"float\", \"double\")) {",
        "    if (is.character(values) || is.factor(values)) {",
        "      txt <- trimws(as.character(values), whitespace = \"[ \\t\\r\\n]\")",
        "      out <- rep.int(NA_real_, length(txt))",
        "      ok <- grepl(\"^[+-]?(?:[0-9]+\\\\.?[0-9]*|\\\\.[0-9]+)(?:[eE][+-]?[0-9]+)?\\\\z\", txt, perl = TRUE)",
        "      out[ok] <- suppressWarnings(as.double(txt[ok]))",
        "      out[!is.finite(out)] <- NA_real_",
        "      return(out)",
        "    }",
        "    return(suppressWarnings(as.double(values)))",
        "  }"
      )
    }
    if ("integer" %in% targets) {
      lines <- c(
        lines,
        "  if (identical(target, \"integer\")) {",
        "    if (is.character(values) || is.factor(values)) {",
        "      txt <- trimws(as.character(values), whitespace = \"[ \\t\\r\\n]\")",
        "      out <- rep.int(NA_integer_, length(txt))",
        "      ok <- grepl(\"^[+-]?[0-9]+\\\\z\", txt, perl = TRUE)",
        "      out[ok] <- suppressWarnings(as.integer(txt[ok]))",
        "      return(out)",
        "    }",
        "    return(suppressWarnings(as.integer(values)))",
        "  }"
      )
    }
    if ("boolean" %in% targets || "logical" %in% targets) {
      lines <- c(
        lines,
        "  if (target %in% c(\"boolean\", \"logical\")) {",
        "    if (is.character(values) || is.factor(values)) {",
        "      txt <- trimws(as.character(values), whitespace = \"[ \\t\\r\\n]\")",
        "      out <- rep.int(NA, length(txt))",
        "      out[grepl(\"^[Tt][Rr][Uu][Ee]\\\\z\", txt, perl = TRUE)] <- TRUE",
        "      out[grepl(\"^[Ff][Aa][Ll][Ss][Ee]\\\\z\", txt, perl = TRUE)] <- FALSE",
        "      return(out)",
        "    }",
        "    return(as.logical(values))",
        "  }"
      )
    }
    lines <- c(lines, "  stop(\"Unsupported cast target\", call. = FALSE)", "}")
    script$add_helper("cast_values", "Convert a column to the requested target type.", lines)
  }

  r_add_one_hot_helper <- function(script) {
    if (isTRUE(script$simple_plain_df)) {
      script$add_helper(
        "one_hot_encode",
        "Expand each column into sorted binary indicator columns for each non-missing value.",
        c(
          "one_hot_encode <- function(df, cols, sep = \"_\", drop_original = TRUE) {",
          "  new_cols <- list()",
          "  for (col in cols) {",
          "    vals <- as.character(df[[col]])",
          "    present <- vals[!is.na(vals) & nzchar(vals)]",
          "    for (lv in sort.int(unique.default(present), method = \"radix\")) {",
          "      nm <- paste0(col, sep, lv)",
          "      if (nm %in% names(new_cols)) stop(\"One-hot encoding would create duplicate column names\", call. = FALSE)",
          "      new_cols[[nm]] <- as.integer(!is.na(vals) & vals == lv)",
          "    }",
          "  }",
          "  if (length(new_cols) == 0L) stop(\"One-hot encoding must generate at least one column\", call. = FALSE)",
          "  new_cols <- new_cols[order(names(new_cols), method = \"radix\")]",
          "  out <- if (drop_original) df[, setdiff(names(df), cols), drop = FALSE] else df",
          "  if (ncol(out) + length(new_cols) > 2048L) stop(\"One-hot encoding would exceed the 2,048-column limit\", call. = FALSE)",
          "  if (any(names(new_cols) %in% names(out))) stop(\"One-hot encoding would create duplicate column names\", call. = FALSE)",
          "  for (nm in names(new_cols)) out[[nm]] <- new_cols[[nm]]",
          "  out",
          "}"
        )
      )
      return(invisible(NULL))
    }
    script$add_helper(
      "one_hot_encode",
      "Expand each column into sorted binary indicator columns for each non-missing value.",
      c(
        "one_hot_encode <- function(df, cols, sep = \"_\", drop_original = TRUE) {",
        "  out <- df",
        "  new_cols <- list()",
        "  new_names <- character()",
        "  for (col in cols) {",
        "    vals <- as.character(df[[col]])",
        "    present <- vals[!is.na(vals) & nzchar(vals)]",
        "    levels <- if (length(present) == 0L) character() else sort.int(unique.default(present), method = \"radix\")",
        "    for (lv in levels) {",
        "      nm <- paste0(col, sep, lv)",
        "      new_names <- c(new_names, nm)",
        "      new_cols[[length(new_cols) + 1L]] <- as.integer(!is.na(vals) & vals == lv)",
        "    }",
        "  }",
        "  if (length(new_names) > 1L) {",
        "    ord <- order(new_names, method = \"radix\")",
        "    new_names <- new_names[ord]",
        "    new_cols <- new_cols[ord]",
        "  }",
        "  if (drop_original) {",
        "    keep <- names(out)[!(names(out) %in% cols)]",
        "    if (inherits(out, \"data.table\")) {",
        "      out <- out[, keep, with = FALSE]",
        "    } else {",
        "      keep_pos <- match(keep, names(out))",
        "      out <- structure(unclass(out)[keep_pos], names = keep, row.names = .row_names_info(df, 0L), class = class(df))",
        "    }",
        "  }",
        "  if (length(new_names) == 0L) stop(\"One-hot encoding must generate at least one column\", call. = FALSE)",
        "  if (ncol(out) + length(new_names) == 0L) stop(\"One-hot encoding would leave no columns\", call. = FALSE)",
        "  if (ncol(out) + length(new_names) > 2048L) stop(\"One-hot encoding would exceed the 2,048-column limit\", call. = FALSE)",
        "  if (any(new_names %in% names(out)) || anyDuplicated.default(new_names)) stop(\"One-hot encoding would create duplicate column names\", call. = FALSE)",
        "  if (inherits(out, \"data.table\")) {",
        "    for (i in seq_along(new_names)) data.table::set(out, j = new_names[[i]], value = new_cols[[i]])",
        "    data.table::setattr(out, \"row.names\", .row_names_info(df, 0L))",
        "  } else {",
        "    out_cols <- c(unclass(out), new_cols)",
        "    out <- structure(out_cols, names = c(names(out), new_names), row.names = .row_names_info(df, 0L), class = class(df))",
        "  }",
        "  out",
        "}"
      )
    )
  }

  r_add_multi_label_helper <- function(script) {
    script$add_helper(
      "multi_label_binarize",
      "Split delimited text labels into sorted binary indicator columns.",
      c(
        "multi_label_binarize <- function(df, col, delimiter, prefix, drop_original = FALSE) {",
        "  vals <- as.character(df[[col]])",
        "  if (any(!is.na(vals) & nchar(enc2utf8(vals), type = \"bytes\") > 8192L)) stop(\"Multi-label value exceeds 8192 UTF-8 bytes\", call. = FALSE)",
        "  split_vals <- lapply(vals, function(v) {",
        "    if (is.na(v) || !nzchar(v)) return(character())",
        "    parts <- strsplit(enc2utf8(v), delimiter, fixed = TRUE)[[1L]]",
        "    parts[nzchar(parts)]",
        "  })",
        "  raw_labels <- unlist(split_vals, use.names = FALSE)",
        "  if (length(raw_labels) == 0L) stop(\"Multi-label binarization must generate at least one column\", call. = FALSE)",
        "  labels <- sort.int(unique.default(raw_labels), method = \"radix\")",
        "  out <- df",
        "  if (drop_original) {",
        "    keep <- names(out)[!(names(out) %in% col)]",
        "    if (inherits(out, \"data.table\")) {",
        "      out <- out[, keep, with = FALSE]",
        "    } else {",
        "      keep_pos <- match(keep, names(out))",
        "      out <- structure(unclass(out)[keep_pos], names = keep, row.names = .row_names_info(df, 0L), class = class(df))",
        "    }",
        "  }",
        "  new_names <- paste0(prefix, labels)",
        "  if (ncol(out) + length(new_names) == 0L) stop(\"Multi-label binarization would leave no columns\", call. = FALSE)",
        "  if (ncol(out) + length(new_names) > 2048L) stop(\"Multi-label output is too large\", call. = FALSE)",
        "  if (any(new_names %in% names(out)) || anyDuplicated.default(new_names)) stop(\"Multi-label binarization would create duplicate column names\", call. = FALSE)",
        "  ind_cols <- lapply(labels, function(lv) vapply(split_vals, function(parts) as.integer(lv %in% parts), integer(1L)))",
        "  if (inherits(out, \"data.table\")) {",
        "    for (i in seq_along(new_names)) data.table::set(out, j = new_names[[i]], value = ind_cols[[i]])",
        "    data.table::setattr(out, \"row.names\", .row_names_info(df, 0L))",
        "  } else {",
        "    out_cols <- c(unclass(out), ind_cols)",
        "    out <- structure(out_cols, names = c(names(out), new_names), row.names = .row_names_info(df, 0L), class = class(df))",
        "  }",
        "  out",
        "}"
      )
    )
  }

  r_add_pivot_longer_helper <- function(script, library) {
    r_add_select_columns_helper(script, library)
    r_add_slice_rows_helper(script, library)
    r_add_assign_column_helper(script, library)
    script$add_helper(
      "pivot_longer_columns",
      "Unpivot selected columns into label and value columns.",
      c(
        "pivot_longer_columns <- function(df, cols, label_col, value_col) {",
        "  pos <- if (is.numeric(cols)) as.integer(cols) else match(cols, names(df))",
        "  sel_names <- names(df)[pos]",
        "  keep <- setdiff(seq_len(ncol(df)), pos)",
        "  if (any(tolower(c(label_col, value_col)) %in% tolower(names(df)[keep])) || identical(tolower(label_col), tolower(value_col))) {",
        "    stop(\"Pivot longer output names collide with existing columns\", call. = FALSE)",
        "  }",
        "  n <- nrow(df)",
        "  row_idx <- if (n == 0L) integer() else rep.int(seq_len(n), length(pos))",
        "  labels <- rep(sel_names, each = n)",
        "  col_list <- lapply(pos, function(p) df[[p]])",
        "  first <- col_list[[1L]]",
        "  values <- if (inherits(first, \"clock_time_point\")) {",
        "    do.call(vctrs::vec_c, unname(col_list))",
        "  } else if (inherits(first, \"integer64\")) {",
        "    do.call(bit64::c.integer64, lapply(col_list, unname))",
        "  } else if (inherits(first, \"POSIXct\")) {",
        "    tz <- attr(first, \"tzone\", exact = TRUE)",
        "    res <- do.call(c, lapply(col_list, unname))",
        "    if (!is.null(tz)) attr(res, \"tzone\") <- tz",
        "    res",
        "  } else if (inherits(first, \"difftime\")) {",
        "    u <- attr(first, \"units\", exact = TRUE)",
        "    as.difftime(unlist(lapply(col_list, function(v) as.double(v, units = u)), use.names = FALSE), units = u)",
        "  } else if (is.factor(first)) {",
        "    lvls <- attr(first, \"levels\", exact = TRUE)",
        "    same_lvls <- all(vapply(col_list, function(v) identical(attr(v, \"levels\", exact = TRUE), lvls), logical(1L)))",
        "    if (same_lvls) {",
        "      codes <- unlist(lapply(col_list, function(v) unname(unclass(v))), use.names = FALSE)",
        "      structure(codes, levels = lvls, class = class(first))",
        "    } else {",
        "      all_lvls <- unique(unlist(lapply(col_list, function(v) attr(v, \"levels\", exact = TRUE)), use.names = FALSE))",
        "      codes <- unlist(lapply(col_list, function(v) {",
        "        vl <- attr(v, \"levels\", exact = TRUE)",
        "        vc <- unclass(v)",
        "        out_c <- rep.int(NA_integer_, length(vc))",
        "        ok <- !is.na(vc)",
        "        if (any(ok)) out_c[ok] <- match(vl[vc[ok]], all_lvls)",
        "        out_c",
        "      }), use.names = FALSE)",
        "      structure(codes, levels = all_lvls, class = \"factor\")",
        "    }",
        "  } else {",
        "    do.call(c, lapply(col_list, unname))",
        "  }",
        "  out <- slice_rows(select_columns(df, keep), row_idx)",
        "  if (inherits(out, \"data.table\")) data.table::setkeyv(out, NULL)",
        "  out <- assign_column(out, label_col, labels)",
        "  out <- assign_column(out, value_col, values)",
        "  rn_out <- if (nrow(out) == 0L) integer() else c(NA_integer_, -as.integer(nrow(out)))",
        "  if (inherits(out, \"data.table\")) data.table::setattr(out, \"row.names\", rn_out) else attr(out, \"row.names\") <- rn_out",
        "  out",
        "}"
      )
    )
  }

  r_step_uses_exotic <- function(step) {
    kind <- step$kind
    if (identical(kind, "formula")) {
      if (identical(step$left$semanticKind, "integer64")) return(TRUE)
      if (identical(step$operator, "power")) return(TRUE)
      if (!is.null(step$right) && identical(step$right$semanticKind, "integer64")) return(TRUE)
      if (!is.null(step$terms) && any(vapply(step$terms, function(t) {
        identical(t$operator, "power") || (!is.null(t$right) && identical(t$right$semanticKind, "integer64"))
      }, logical(1L)))) return(TRUE)
      return(FALSE)
    }
    if (identical(kind, "fillMissingValues")) {
      return(
        step$replacement$kind %in% c("fallbackColumns", "directional", "groupedStatistic", "linearInterpolation", "mean", "median", "mostFrequent") ||
          step$semanticKind %in% c("clock_datetime", "difftime")
      )
    }
    if (identical(kind, "groupBy")) {
      has_exotic_key <- any(vapply(step$keys, function(k) k$semanticsKind %in% c("integer64", "clock_datetime", "difftime"), logical(1L)))
      has_exotic_agg <- any(vapply(step$aggregations, function(a) {
        a$semanticsKind %in% c("integer64", "clock_datetime", "difftime")
      }, logical(1L)))
      return(has_exotic_key || has_exotic_agg)
    }
    if (kind %in% c("oneHotEncode", "multiLabelBinarize")) {
      return(any(vapply(step$columns, function(c) c$semanticsKind %in% c("integer64", "clock_datetime", "difftime", "datetime", "date"), logical(1L))))
    }
    FALSE
  }

  r_plan_uses_positional <- function(source_schema, bound_plan) {
    if (length(source_schema) > 0L) {
      src_names <- vapply(source_schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
      if (anyDuplicated(src_names) || any(!nzchar(src_names))) return(TRUE)
    }
    FALSE
  }

  r_col_expr <- function(name, position, positional) {
    if (positional) sprintf("df[[%dL]]", position) else sprintf("df[[%s]]", r_string(name))
  }

  r_add_utf8_text_helper <- function(script) {
    script$add_helper("utf8_text", "Convert character or factor values to normalized UTF-8 strings.", c(
      "utf8_text <- function(values) {",
      "  text <- as.character(values)",
      "  out <- rep.int(NA_character_, length(text))",
      "  present <- !is.na(text)",
      "  if (any(present)) {",
      "    enc <- Encoding(text[present])",
      "    if (any(enc == \"bytes\")) stop(\"Filter received invalid text encoding\", call. = FALSE)",
      "    utf8 <- text[present]",
      "    latin <- enc == \"latin1\"",
      "    if (any(latin)) utf8[latin] <- iconv(utf8[latin], from = \"latin1\", to = \"UTF-8\", sub = NA_character_)",
      "    if (any(!latin)) utf8[!latin] <- iconv(utf8[!latin], from = \"UTF-8\", to = \"UTF-8\", sub = NA_character_)",
      "    if (anyNA(utf8)) stop(\"Filter received invalid text encoding\", call. = FALSE)",
      "    out[present] <- utf8",
      "  }",
      "  out",
      "}"
    ))
  }

  r_readable_predicate_expr <- function(script, predicate, spec, var_name, null_var, nan_var) {
    op <- predicate$operator
    if (identical(op, "isNull")) return(null_var)
    if (identical(op, "isNotNull")) return(sprintf("!%s", null_var))
    if (identical(op, "isNaN")) return(nan_var)
    if (identical(op, "isNotNaN")) return(sprintf("!%s", nan_var))
    present <- sprintf("(!%s & !%s)", null_var, nan_var)
    sem <- spec$semanticsKind
    if (identical(sem, "clock_datetime")) {
      compare <- function(key, cmp) sprintf(
        "%s & clock_helpers$compare_integer_keys(ifelse(%s, clock_helpers$clock_ticks(%s), \"0\"), %s, %s)",
        present, present, var_name, r_string(key), r_string(cmp)
      )
      if (identical(op, "between")) return(sprintf("(%s) & (%s)", compare(predicate$valueKey, "gte"), compare(predicate$secondValueKey, "lte")))
      return(compare(predicate$valueKey, op))
    }
    if (identical(op, "contains")) {
      folded <- chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", predicate$valueKey)
      r_add_utf8_text_helper(script)
      return(sprintf("%s & grepl(%s, chartr(\"ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"abcdefghijklmnopqrstuvwxyz\", utf8_text(%s)), fixed = TRUE)", present, r_string(folded), var_name))
    }
    if (identical(op, "startsWith")) {
      r_add_utf8_text_helper(script)
      return(sprintf("%s & startsWith(utf8_text(%s), %s)", present, var_name, r_string(predicate$valueKey)))
    }
    if (identical(op, "endsWith")) {
      r_add_utf8_text_helper(script)
      return(sprintf("%s & endsWith(utf8_text(%s), %s)", present, var_name, r_string(predicate$valueKey)))
    }
    sym <- switch(op, equals = "==", notEquals = "!=", gt = ">", gte = ">=", lt = "<", lte = "<=", between = NULL)
    if (sem %in% c("integer", "integer64")) {
      if (identical(sem, "integer64")) {
        min_i64 <- "-9223372036854775808"
        if (identical(op, "between")) {
          if (identical(predicate$secondValueKey, min_i64)) return(sprintf("%s & FALSE", present))
          if (identical(predicate$valueKey, min_i64)) {
            return(sprintf("%s & %s <= bit64::as.integer64(%s)", present, var_name, r_string(predicate$secondValueKey)))
          }
          return(sprintf("%s & %s >= bit64::as.integer64(%s) & %s <= bit64::as.integer64(%s)", present, var_name, r_string(predicate$valueKey), var_name, r_string(predicate$secondValueKey)))
        }
        if (identical(predicate$valueKey, min_i64)) {
          return(if (op %in% c("notEquals", "gt", "gte")) present else sprintf("%s & FALSE", present))
        }
        return(sprintf("%s & %s %s bit64::as.integer64(%s)", present, var_name, sym, r_string(predicate$valueKey)))
      }
      # Integer family: works for both int32 and bit64::integer64!
      if (identical(op, "between")) {
        return(sprintf(
          "%s & (if (inherits(%s, \"integer64\")) %s >= bit64::as.integer64(%s) & %s <= bit64::as.integer64(%s) else as.double(%s) >= as.double(%s) & as.double(%s) <= as.double(%s))",
          present, var_name, var_name, r_string(predicate$valueKey), var_name, r_string(predicate$secondValueKey),
          var_name, r_string(predicate$valueKey), var_name, r_string(predicate$secondValueKey)
        ))
      }
      return(sprintf(
        "%s & (if (inherits(%s, \"integer64\")) %s %s bit64::as.integer64(%s) else as.double(%s) %s as.double(%s))",
        present, var_name, var_name, sym, r_string(predicate$valueKey), var_name, sym, r_string(predicate$valueKey)
      ))
    }
    if (identical(sem, "difftime")) {
      scale <- switch(spec$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
      lhs <- sprintf("as.double(%s, units = \"secs\")", var_name)
      if (identical(op, "between")) {
        return(sprintf("%s & %s >= %s & %s <= %s", present, lhs, r_number(predicate$valueKey * scale), lhs, r_number(predicate$secondValueKey * scale)))
      }
      return(sprintf("%s & %s %s %s", present, lhs, sym, r_number(predicate$valueKey * scale)))
    }
    if (sem %in% c("character", "factor")) r_add_utf8_text_helper(script)
    lhs <- switch(
      sem,
      character =, factor = sprintf("utf8_text(%s)", var_name),
      date =, datetime = sprintf("as.double(%s)", var_name),
      var_name
    )
    if (identical(op, "between")) {
      return(sprintf("%s & %s >= %s & %s <= %s", present, lhs, row_target(predicate$valueKey, spec), lhs, row_target(predicate$secondValueKey, spec)))
    }
    sprintf("%s & %s %s %s", present, lhs, sym, row_target(predicate$valueKey, spec))
  }

  r_compile_simple_predicate <- function(predicate, spec, ref) {
    op <- predicate$operator
    sem <- spec$semanticsKind
    if (identical(op, "isNull")) {
      return(if (identical(sem, "double")) sprintf("(is.na(%s) & !is.nan(%s))", ref, ref) else sprintf("is.na(%s)", ref))
    }
    if (identical(op, "isNotNull")) {
      return(if (identical(sem, "double")) sprintf("(!is.na(%s) | is.nan(%s))", ref, ref) else sprintf("!is.na(%s)", ref))
    }
    if (identical(op, "isNaN")) {
      return(if (identical(sem, "double")) sprintf("is.nan(%s)", ref) else "rep.int(FALSE, nrow(df))")
    }
    if (identical(op, "isNotNaN")) {
      return(if (identical(sem, "double")) sprintf("!is.nan(%s)", ref) else "rep.int(TRUE, nrow(df))")
    }
    present <- sprintf("!is.na(%s)", ref)
    if (identical(op, "contains")) {
      folded <- chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", predicate$valueKey)
      return(sprintf("(%s & grepl(%s, chartr(\"ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"abcdefghijklmnopqrstuvwxyz\", enc2utf8(as.character(%s))), fixed = TRUE))", present, r_string(folded), ref))
    }
    if (identical(op, "startsWith")) {
      return(sprintf("(%s & startsWith(enc2utf8(as.character(%s)), %s))", present, ref, r_string(predicate$valueKey)))
    }
    if (identical(op, "endsWith")) {
      return(sprintf("(%s & endsWith(enc2utf8(as.character(%s)), %s))", present, ref, r_string(predicate$valueKey)))
    }
    sym <- switch(op, equals = "==", notEquals = "!=", gt = ">", gte = ">=", lt = "<", lte = "<=", between = NULL)
    if (identical(sem, "integer")) {
      if (identical(op, "between")) {
        return(sprintf(
          "(%s & (if (inherits(%s, \"integer64\")) %s >= bit64::as.integer64(%s) & %s <= bit64::as.integer64(%s) else as.double(%s) >= as.double(%s) & as.double(%s) <= as.double(%s)))",
          present, ref, ref, r_string(predicate$valueKey), ref, r_string(predicate$secondValueKey),
          ref, r_string(predicate$valueKey), ref, r_string(predicate$secondValueKey)
        ))
      }
      return(sprintf(
        "(%s & (if (inherits(%s, \"integer64\")) %s %s bit64::as.integer64(%s) else as.double(%s) %s as.double(%s)))",
        present, ref, ref, sym, r_string(predicate$valueKey), ref, sym, r_string(predicate$valueKey)
      ))
    }
    if (identical(sem, "difftime")) {
      scale <- switch(spec$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
      lhs <- sprintf("as.double(%s, units = \"secs\")", ref)
      if (identical(op, "between")) {
        return(sprintf("(%s & %s >= %s & %s <= %s)", present, lhs, r_number(predicate$valueKey * scale), lhs, r_number(predicate$secondValueKey * scale)))
      }
      return(sprintf("(%s & %s %s %s)", present, lhs, sym, r_number(predicate$valueKey * scale)))
    }
    lhs <- switch(
      sem,
      character =, factor = sprintf("enc2utf8(as.character(%s))", ref),
      date =, datetime = sprintf("as.double(%s)", ref),
      ref
    )
    if (identical(op, "between")) {
      return(sprintf("(%s & %s >= %s & %s <= %s)", present, lhs, row_target(predicate$valueKey, spec), lhs, row_target(predicate$secondValueKey, spec)))
    }
    sprintf("(%s & %s %s %s)", present, lhs, sym, row_target(predicate$valueKey, spec))
  }

  r_compile_simple_filter_expr <- function(model, use_nse = FALSE) {
    if (length(model$filters) == 0L) return(NULL)
    if (any(vapply(model$filters, function(flt) {
      !nzchar(flt$name) || flt$semanticsKind %in% c("clock_datetime", "integer64", "list", "struct")
    }, logical(1L)))) {
      return(NULL)
    }
    col_exprs <- character()
    for (flt in model$filters) {
      ref <- if (use_nse) r_ident(flt$name) else sprintf("df[[%s]]", r_string(flt$name))
      sem <- flt$semanticsKind
      conds <- character()
      vf <- flt$valueFilter
      if (!is.null(vf) && (length(vf$selectedKeys) > 0L || isTRUE(vf$includeNulls) || isTRUE(vf$includeNaN))) {
        parts <- character()
        if (length(vf$selectedKeys) > 0L) {
          if (identical(sem, "difftime")) {
            scale <- switch(flt$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
            targets <- sprintf("c(%s)", paste(vapply(vf$selectedKeys, function(k) r_number(k * scale), character(1L)), collapse = ", "))
            parts <- c(parts, sprintf("(!is.na(%s) & as.double(%s, units = \"secs\") %%in%% %s)", ref, ref, targets))
          } else if (identical(sem, "integer")) {
            parts <- c(parts, sprintf(
              "(!is.na(%s) & (if (inherits(%s, \"integer64\")) %s %%in%% bit64::as.integer64(%s) else as.double(%s) %%in%% as.double(%s)))",
              ref, ref, ref, r_character_vector(vf$selectedKeys), ref, r_character_vector(vf$selectedKeys)
            ))
          } else {
            cmp <- if (sem %in% c("character", "factor")) sprintf("enc2utf8(as.character(%s))", ref) else r_sanitize_identifier_lines(row_comparable(ref, flt))
            parts <- c(parts, sprintf("(!is.na(%s) & %s %%in%% %s)", ref, cmp, row_targets(vf$selectedKeys, flt)))
          }
        }
        if (isTRUE(vf$includeNulls)) {
          parts <- c(parts, if (identical(sem, "double")) sprintf("(is.na(%s) & !is.nan(%s))", ref, ref) else sprintf("is.na(%s)", ref))
        }
        if (isTRUE(vf$includeNaN)) {
          parts <- c(parts, if (identical(sem, "double")) sprintf("is.nan(%s)", ref) else "rep.int(FALSE, nrow(df))")
        }
        conds <- c(conds, if (length(parts) == 1L) parts[[1L]] else sprintf("(%s)", paste(parts, collapse = " | ")))
      }
      for (pred in flt$predicates) {
        conds <- c(conds, r_compile_simple_predicate(pred, flt, ref))
      }
      if (length(conds) > 0L) {
        join_op <- if (identical(flt$logic, "or")) " | " else " & "
        col_exprs <- c(col_exprs, if (length(conds) == 1L) conds[[1L]] else sprintf("(%s)", paste(conds, collapse = join_op)))
      }
    }
    if (length(col_exprs) == 0L) return(NULL)
    join_op <- if (identical(model$logic, "or")) " | " else " & "
    raw <- paste(col_exprs, collapse = join_op)
    # Strip redundant outer parens when single expression.
    if (length(col_exprs) == 1L && startsWith(raw, "(") && endsWith(raw, ")")) {
      depth <- 0L
      matched_outer <- TRUE
      chars <- strsplit(raw, "", fixed = TRUE)[[1L]]
      for (i in seq_len(length(chars) - 1L)) {
        if (chars[[i]] == "(") depth <- depth + 1L
        else if (chars[[i]] == ")") depth <- depth - 1L
        if (depth == 0L) { matched_outer <- FALSE; break }
      }
      if (matched_outer) raw <- substr(raw, 2L, nchar(raw) - 1L)
    }
    raw
  }

  r_compile_filter_rows_step <- function(script, step, library, positional) {
    model <- step$filterModel
    lines <- character()
    col_masks <- character()
    for (idx in seq_along(model$filters)) {
      flt <- model$filters[[idx]]
      v <- if (length(model$filters) == 1L) "values" else sprintf("values_%d", idx)
      nl <- if (length(model$filters) == 1L) "is_null" else sprintf("is_null_%d", idx)
      nn <- if (length(model$filters) == 1L) "is_nan" else sprintf("is_nan_%d", idx)
      lines <- c(lines, sprintf("%s <- %s", v, r_col_expr(flt$name, flt$position, positional)))
      if (identical(flt$semanticsKind, "double")) {
        lines <- c(lines, sprintf("%s <- is.nan(%s)", nn, v), sprintf("%s <- is.na(%s) & !%s", nl, v, nn))
      } else if (identical(flt$semanticsKind, "clock_datetime")) {
        lines <- c(lines, sprintf("%s <- vctrs::vec_detect_missing(%s)", nl, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      } else if (flt$semanticsKind %in% c("integer", "integer64")) {
        lines <- c(lines, sprintf("%s <- if (inherits(%s, \"integer64\")) bit64::is.na.integer64(%s) else is.na(%s)", nl, v, v, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      } else {
        lines <- c(lines, sprintf("%s <- is.na(%s)", nl, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      }
      conds <- character()
      vf <- flt$valueFilter
      if (!is.null(vf) && (length(vf$selectedKeys) > 0L || isTRUE(vf$includeNulls) || isTRUE(vf$includeNaN))) {
        parts <- character()
        if (length(vf$selectedKeys) > 0L) {
          if (identical(flt$semanticsKind, "difftime")) {
            scale <- switch(flt$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
            targets <- sprintf("c(%s)", paste(vapply(vf$selectedKeys, function(k) r_number(k * scale), character(1L)), collapse = ", "))
            parts <- c(parts, sprintf("((!%s & !%s) & as.double(%s, units = \"secs\") %%in%% %s)", nl, nn, v, targets))
          } else if (identical(flt$semanticsKind, "integer")) {
            parts <- c(parts, sprintf(
              "((!%s & !%s) & (if (inherits(%s, \"integer64\")) %s %%in%% bit64::as.integer64(%s) else as.double(%s) %%in%% as.double(%s)))",
              nl, nn, v, v, r_character_vector(vf$selectedKeys), v, r_character_vector(vf$selectedKeys)
            ))
          } else {
            if (flt$semanticsKind %in% c("character", "factor")) r_add_utf8_text_helper(script)
            cmp <- if (flt$semanticsKind %in% c("character", "factor")) sprintf("utf8_text(%s)", v) else row_comparable(v, flt)
            cmp <- r_sanitize_identifier_lines(cmp)
            parts <- c(parts, sprintf("((!%s & !%s) & %s %%in%% %s)", nl, nn, cmp, row_targets(vf$selectedKeys, flt)))
          }
        }
        if (isTRUE(vf$includeNulls)) parts <- c(parts, nl)
        if (isTRUE(vf$includeNaN)) parts <- c(parts, nn)
        conds <- c(conds, sprintf("(%s)", paste(parts, collapse = " | ")))
      }
      for (pred in flt$predicates) {
        conds <- c(conds, r_readable_predicate_expr(script, pred, flt, v, nl, nn))
      }
      if (length(conds) > 0L) {
        mvar <- if (length(model$filters) == 1L) "mask" else sprintf("mask_%d", idx)
        join_op <- if (identical(flt$logic, "or")) " | " else " & "
        lines <- c(lines, sprintf("%s <- %s", mvar, paste(conds, collapse = join_op)))
        col_masks <- c(col_masks, mvar)
      }
    }
    if (length(col_masks) == 0L) {
      lines <- c(lines, "rows <- seq_len(nrow(df))")
    } else if (length(col_masks) == 1L) {
      lines <- c(lines, sprintf("rows <- which(%s)", col_masks[[1L]]))
    } else {
      join_op <- if (identical(model$logic, "or")) " | " else " & "
      lines <- c(lines, sprintf("rows <- which(%s)", paste(col_masks, collapse = join_op)))
    }
    if (length(model$sort) > 0L) {
      r_add_sort_order_helper(script, library, r_sort_rules_simple(model$sort))
      for (rule in rev(model$sort)) {
        lines <- c(lines, sprintf(
          "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
          r_col_expr(rule$name, rule$position, positional),
          if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
          if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
        ))
      }
    }
    r_add_slice_rows_helper(script, library)
    lines <- c(lines, "df <- slice_rows(df, rows)")
    if (length(model$sort) > 0L) {
      lines <- c(lines, "if (inherits(df, \"data.table\")) data.table::setkey(df, NULL)")
    }
    lines
  }

  r_add_finite_numbers_helper <- function(script) {
    script$add_helper(
      "finite_numbers",
      "Convert numeric values to finite doubles while preserving missing values.",
      c(
        "finite_numbers <- function(values) {",
        "  values <- suppressWarnings(as.double(values))",
        "  values[!is.finite(values)] <- NA_real_",
        "  values",
        "}"
      )
    )
  }

  r_add_coalesce_values_helper <- function(script) {
    script$add_helper(
      "coalesce_values",
      "Choose the first present value from each typed vector argument.",
      c(
        "coalesce_values <- function(values, n = NULL) {",
        "  if (is.null(n)) n <- max(vapply(values, length, integer(1L)))",
        "  expand <- function(v) if (length(v) == 1L && n != 1L) rep.int(v, n) else v",
        "  result <- expand(values[[1L]])",
        "  if (length(values) > 1L) {",
        "    for (index in seq.int(2L, length(values))) {",
        "      missing <- is.na(result)",
        "      if (any(missing)) result[missing] <- expand(values[[index]])[missing]",
        "    }",
        "  }",
        "  result",
        "}"
      )
    )
  }

  r_add_concat_text_values_helper <- function(script) {
    script$add_helper(
      "concat_text_values",
      "Join text vectors row by row while propagating missing values.",
      c(
        "concat_text_values <- function(values, n = NULL) {",
        "  if (is.null(n)) n <- max(vapply(values, length, integer(1L)))",
        "  vals <- lapply(values, function(v) if (length(v) == 1L && n != 1L) rep.int(as.character(v), n) else as.character(v))",
        "  missing <- Reduce(`|`, lapply(vals, is.na), init = logical(n))",
        "  result <- do.call(paste0, vals)",
        "  result[missing] <- NA_character_",
        "  unname(result)",
        "}"
      )
    )
  }

  r_add_combine_skip_nulls_helper <- function(script) {
    script$add_helper(
      "combine_skip_nulls",
      "Join text columns while omitting missing values.",
      c(
        "combine_skip_nulls <- function(cols, sep) {",
        "  vals <- lapply(cols, as.character)",
        "  n <- length(vals[[1L]])",
        "  if (n == 0L) return(character())",
        "  present <- !do.call(cbind, lapply(vals, is.na))",
        "  out <- character(n)",
        "  complete <- rowSums(!present) == 0L",
        "  if (any(complete)) out[complete] <- do.call(paste, c(lapply(vals, `[`, complete), list(sep = sep)))",
        "  for (i in which(rowSums(present) > 0L & !complete)) {",
        "    parts <- vapply(vals, `[[`, character(1L), i)",
        "    out[[i]] <- paste(parts[present[i, ]], collapse = sep)",
        "  }",
        "  out",
        "}"
      )
    )
  }

  r_compile_expression_step <- function(script, step, library, positional, add_clock_helpers = NULL, direct_assign = NULL) {
    counter <- 0L
    next_name <- function(prefix) {
      counter <<- counter + 1L
      sprintf("%s_%d", prefix, counter)
    }
    lines <- character()
    add_line <- function(line) lines <<- c(lines, line)
    is_scalar_literal <- function(node) identical(node$kind, "literal")
    compile_literal <- function(node, expected, vectorize = FALSE) {
      lit <- if (is.null(node$value)) {
        switch(expected, number = "NA_real_", string = "NA_character_", boolean = "NA")
      } else if (identical(expected, "number")) {
        r_number(as.double(node$value))
      } else if (identical(expected, "string")) {
        r_string(node$value)
      } else {
        if (isTRUE(node$value)) "TRUE" else "FALSE"
      }
      if (vectorize) sprintf("rep.int(%s, nrow(df))", lit) else lit
    }
    compile_expr <- function(node, expected) {
      kind <- node$kind
      if (identical(kind, "literal")) {
        return(compile_literal(node, expected, vectorize = FALSE))
      }
      if (identical(kind, "column")) {
        source <- r_col_expr(node$name, node$position, positional)
        if (identical(expected, "number")) {
          r_add_finite_numbers_helper(script)
          return(sprintf("finite_numbers(%s)", source))
        }
        if (identical(expected, "string")) return(sprintf("as.character(%s)", source))
        return(sprintf("as.logical(%s)", source))
      }
      if (identical(kind, "condition")) {
        source <- r_col_expr(node$name, node$position, positional)
        sem <- node$semanticsKind
        if (!identical(sem, "clock_datetime") && !identical(sem, "integer64") && !positional) {
          return(r_compile_simple_predicate(node$resolvedPredicate, node, source))
        }
        column_variable <- next_name("cond_col")
        nan_variable <- next_name("cond_nan")
        null_variable <- next_name("cond_null")
        predicate_expression <- r_readable_predicate_expr(
          script,
          node$resolvedPredicate,
          node,
          column_variable,
          null_variable,
          nan_variable
        )
        needs_null <- grepl(null_variable, predicate_expression, fixed = TRUE)
        needs_nan <- grepl(nan_variable, predicate_expression, fixed = TRUE)
        if (identical(sem, "double") && needs_null) needs_nan <- TRUE
        add_line(sprintf("%s <- %s", column_variable, source))
        if (identical(sem, "double")) {
          if (needs_nan) add_line(sprintf("%s <- is.nan(%s)", nan_variable, column_variable))
          if (needs_null) add_line(sprintf("%s <- is.na(%s) & !%s", null_variable, column_variable, nan_variable))
        } else {
          if (needs_null) {
            if (identical(sem, "clock_datetime")) {
              if (is.function(add_clock_helpers)) add_clock_helpers()
              add_line(sprintf("%s <- vctrs::vec_detect_missing(%s)", null_variable, column_variable))
            } else if (identical(sem, "integer64")) {
              add_line(sprintf("%s <- bit64::is.na.integer64(%s)", null_variable, column_variable))
            } else if (identical(sem, "integer")) {
              add_line(sprintf(
                "%s <- if (inherits(%s, \"integer64\")) bit64::is.na.integer64(%s) else is.na(%s)",
                null_variable, column_variable, column_variable, column_variable
              ))
            } else {
              add_line(sprintf("%s <- is.na(%s)", null_variable, column_variable))
            }
          }
          if (needs_nan) add_line(sprintf("%s <- rep.int(FALSE, nrow(df))", nan_variable))
        }
        return(sprintf("(%s)", predicate_expression))
      }
      if (identical(kind, "binary")) {
        left <- compile_expr(node$left, "number")
        right <- compile_expr(node$right, "number")
        r_add_finite_numbers_helper(script)
        if (identical(node$operator, "modulo")) {
          lvar <- if (is_scalar_literal(node$left)) left else { v <- next_name("mod_l"); add_line(sprintf("%s <- %s", v, left)); v }
          rvar <- if (is_scalar_literal(node$right)) right else { v <- next_name("mod_r"); add_line(sprintf("%s <- %s", v, right)); v }
          return(sprintf("finite_numbers(suppressWarnings(%s - %s * floor(%s / %s)))", lvar, rvar, lvar, rvar))
        }
        expression <- switch(
          node$operator,
          add = sprintf("%s + %s", left, right),
          subtract = sprintf("%s - %s", left, right),
          multiply = sprintf("%s * %s", left, right),
          divide = sprintf("suppressWarnings(%s / %s)", left, right),
          power = sprintf("suppressWarnings((%s) ^ (%s))", left, right)
        )
        return(sprintf("finite_numbers(%s)", expression))
      }
      if (identical(kind, "call")) {
        function_name <- node[["function"]]
        arguments <- node$arguments
        if (function_name %in% c("abs", "round", "clip", "log", "sqrt")) {
          value <- compile_expr(arguments[[1L]], "number")
          r_add_finite_numbers_helper(script)
          expression <- if (identical(function_name, "abs")) {
            sprintf("abs(%s)", value)
          } else if (identical(function_name, "round")) {
            sprintf("round(%s, digits = %d)", value, as.integer(arguments[[2L]]$value))
          } else if (identical(function_name, "clip")) {
            sprintf(
              "pmin(pmax(%s, %s), %s)",
              value,
              r_number(as.double(arguments[[2L]]$value)),
              r_number(as.double(arguments[[3L]]$value))
            )
          } else if (identical(function_name, "log")) {
            sprintf("suppressWarnings(log(%s))", value)
          } else {
            sprintf("suppressWarnings(sqrt(%s))", value)
          }
          return(sprintf("finite_numbers(%s)", expression))
        }
        if (identical(function_name, "coalesce")) {
          values <- vapply(seq_along(arguments), function(index) compile_expr(arguments[[index]], expected), character(1L))
          r_add_coalesce_values_helper(script)
          return(sprintf("coalesce_values(list(%s), nrow(df))", paste(values, collapse = ", ")))
        }
        if (function_name %in% c("lower", "upper", "trim")) {
          value <- compile_expr(arguments[[1L]], "string")
          if (identical(function_name, "lower")) return(sprintf("tolower(%s)", value))
          if (identical(function_name, "upper")) return(sprintf("toupper(%s)", value))
          return(sprintf("trimws(%s, whitespace = %s)", value, r_string("[ \t\r\n\x0b\x0c]")))
        }
        if (identical(function_name, "length")) {
          value <- compile_expr(arguments[[1L]], "string")
          r_add_finite_numbers_helper(script)
          return(sprintf("finite_numbers(nchar(as.character(%s), type = \"chars\", allowNA = FALSE, keepNA = TRUE))", value))
        }
        if (identical(function_name, "concat")) {
          values <- vapply(seq_along(arguments), function(index) compile_expr(arguments[[index]], "string"), character(1L))
          r_add_concat_text_values_helper(script)
          return(sprintf("concat_text_values(list(%s), nrow(df))", paste(values, collapse = ", ")))
        }
        stop("Unsupported expression function in generated R code", call. = FALSE)
      }
      if (identical(kind, "logic")) {
        operands <- vapply(seq_along(node$operands), function(index) {
          operand <- compile_expr(node$operands[[index]], "boolean")
          sprintf("(!is.na(%s) & %s)", operand, operand)
        }, character(1L))
        if (identical(node$operator, "not")) {
          return(sprintf("(!%s)", operands[[1L]]))
        }
        joiner <- if (identical(node$operator, "and")) " & " else " | "
        return(sprintf("(%s)", paste(operands, collapse = joiner)))
      }
      if (identical(kind, "case")) {
        otherwise <- if (is_scalar_literal(node$otherwise)) {
          compile_literal(node$otherwise, expected, vectorize = TRUE)
        } else {
          compile_expr(node$otherwise, expected)
        }
        variable <- next_name("case_value")
        add_line(sprintf("%s <- %s", variable, otherwise))
        if (length(node$branches) > 0L) {
          for (index in rev(seq_along(node$branches))) {
            branch <- node$branches[[index]]
            cond_expr <- compile_expr(branch$when, "boolean")
            cond_var <- next_name("cond")
            add_line(sprintf("%s <- %s", cond_var, cond_expr))
            add_line(sprintf("%s[is.na(%s)] <- FALSE", cond_var, cond_var))
            if (is_scalar_literal(branch$then)) {
              add_line(sprintf("%s[%s] <- %s", variable, cond_var, compile_literal(branch$then, expected, vectorize = FALSE)))
            } else {
              then_expr <- compile_expr(branch$then, expected)
              then_var <- next_name("then_val")
              add_line(sprintf("%s <- %s", then_var, then_expr))
              add_line(sprintf("%s[%s] <- %s[%s]", variable, cond_var, then_var, cond_var))
            }
          }
        }
        return(variable)
      }
      stop("Unsupported expression node in generated R code", call. = FALSE)
    }
    expected <- switch(step$resultType, float = "number", string = "string", boolean = "boolean")
    result <- if (is_scalar_literal(step$expression)) {
      compile_literal(step$expression, expected, vectorize = TRUE)
    } else {
      compile_expr(step$expression, expected)
    }
    final_expr <- if (identical(step$resultType, "float")) {
      if (startsWith(result, "finite_numbers(")) result else { r_add_finite_numbers_helper(script); sprintf("finite_numbers(%s)", result) }
    } else if (identical(step$resultType, "string")) {
      sprintf("as.character(%s)", result)
    } else {
      sprintf("as.logical(%s)", result)
    }
    if (is.function(direct_assign)) {
      lines <- c(lines, direct_assign(final_expr))
    } else {
      add_line(sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), final_expr))
    }
    lines
  }

  r_compile_simple_by_example <- function(program, source_columns, positional, script) {
    kind <- program$kind
    if (identical(kind, "literal")) {
      v <- program$value
      if (is.null(v)) return("NA")
      if (is.logical(v)) return(if (isTRUE(v)) "TRUE" else "FALSE")
      if (is.integer(v)) return(sprintf("%dL", v))
      if (is.numeric(v)) return(r_number(v))
      return(r_string(v))
    }
    if (identical(kind, "column")) {
      idx <- program$`_owSourceIndex`
      if (!is.integer(idx) || length(idx) != 1L || is.na(idx) || idx < 1L || idx > length(source_columns)) return(NULL)
      if (!is.null(program$`_owSourceKind`) && !program$`_owSourceKind` %in% c("character", "integer", "double", "logical")) {
        return(NULL)
      }
      col <- source_columns[[idx]]
      return(r_col_expr(col$name, col$position, positional))
    }
    if (identical(kind, "case")) {
      inner <- r_compile_simple_by_example(program$input, source_columns, positional, script)
      if (is.null(inner)) return(NULL)
      if (identical(program$style, "upper")) return(sprintf("toupper(as.character(%s))", inner))
      if (identical(program$style, "lower")) return(sprintf("tolower(as.character(%s))", inner))
      return(NULL)
    }
    if (identical(kind, "concat")) {
      parts <- lapply(program$parts, r_compile_simple_by_example, source_columns = source_columns, positional = positional, script = script)
      if (any(vapply(parts, is.null, logical(1L)))) return(NULL)
      script$add_helper("concat_text", "Join text parts row by row, propagating missing values.", c(
        "concat_text <- function(..., n) {",
        "  parts <- lapply(list(...), function(x) if (length(x) == 1L && n != 1L) rep.int(as.character(x), n) else as.character(x))",
        "  missing <- Reduce(`|`, lapply(parts, is.na), init = logical(n))",
        "  out <- do.call(paste0, parts)",
        "  out[missing] <- NA_character_",
        "  out",
        "}"
      ))
      return(sprintf("concat_text(%s, n = nrow(df))", paste(unlist(parts, use.names = FALSE), collapse = ", ")))
    }
    NULL
  }

  r_runnable_semantics_kind <- function(column) {
    kind <- tryCatch(column$semantics$kind, error = function(error) NULL)
    if (is.null(kind) || !is.character(kind) || length(kind) != 1L) {
      kind <- tryCatch(column$type, error = function(error) "unknown")
    }
    if (is.null(kind) || !is.character(kind) || length(kind) != 1L) kind <- "unknown"
    kind
  }

  r_runnable_schema_kinds <- function(schema) {
    vapply(schema, r_runnable_semantics_kind, character(1L), USE.NAMES = FALSE)
  }

  r_runnable_csv_settings <- function(file_source) {
    fallback <- if (endsWith(tolower(file_source$path), ".tsv")) "\t" else ","
    delimiter <- if (identical(file_source$format, "csv")) file_source$delimiter else NULL
    valid_delimiter <- is.character(delimiter) && length(delimiter) == 1L && !is.na(delimiter) &&
      nchar(delimiter, type = "chars") == 1L && !delimiter %in% c("\r", "\n")
    if (!valid_delimiter || identical(delimiter, "\"")) delimiter <- fallback
    if (identical(delimiter, "\"")) delimiter <- ","
    header <- if (identical(file_source$format, "csv")) isTRUE(file_source$header) else TRUE
    list(delimiter = delimiter, header = header)
  }

  r_runnable_function_lines <- function(name, fn) {
    text <- paste(deparse(fn, width.cutoff = 100L), collapse = "\n")
    lines <- strsplit(paste0(name, " <- ", text), "\n", fixed = TRUE)[[1L]]
    r_sanitize_identifier_lines(lines)
  }

  r_runnable_clock_lines <- function(frame_contract) {
    names <- c(
      "clock_is_column", "clock_require", "clock_validate", "clock_ticks",
      "clock_identities", "clock_distinct", "clock_full_precision_text", "clock_display"
    )
    unlist(lapply(names, function(name) {
      fn <- frame_contract$clock_helpers[[name]]
      if (is.null(fn)) character() else c(r_runnable_function_lines(name, fn), "")
    }), use.names = FALSE)
  }

  r_dataset_segment_regex <- function(segment) {
    chars <- strsplit(segment, "", fixed = TRUE)[[1L]]
    parts <- character()
    index <- 1L
    while (index <= length(chars)) {
      ch <- chars[[index]]
      if (ch == "*") {
        parts <- c(parts, "[^/]*")
        index <- index + 1L
      } else if (ch == "?") {
        parts <- c(parts, "[^/]")
        index <- index + 1L
      } else if (ch == "[") {
        tail_values <- if (index < length(chars)) chars[seq.int(index + 1L, length(chars))] else character()
        close_at <- which(tail_values == "]")
        if (length(close_at)) {
          end <- index + close_at[[1L]]
          content <- chars[seq.int(index + 1L, end - 1L)]
          if (!length(content)) {
            parts <- c(parts, "\\[")
            index <- index + 1L
          } else {
            if (content[[1L]] == "!") content[[1L]] <- "^"
            else if (content[[1L]] == "^") content[[1L]] <- "\\^"
            content <- vapply(content, function(entry) if (entry == "\\") "\\\\" else entry, character(1L), USE.NAMES = FALSE)
            parts <- c(parts, paste0("[", paste(content, collapse = ""), "]"))
            index <- end + 1L
          }
        } else {
          parts <- c(parts, "\\[")
          index <- index + 1L
        }
      } else {
        escaped <- if (ch %in% c("\\", ".", "+", "(", ")", "{", "}", "^", "$", "|", "]")) paste0("\\", ch) else ch
        parts <- c(parts, escaped)
        index <- index + 1L
      }
    }
    paste(parts, collapse = "")
  }

  r_dataset_glob_regex <- function(glob) {
    segments <- strsplit(glob, "/", fixed = TRUE)[[1L]]
    parts <- vapply(seq_along(segments), function(index) {
      segment <- segments[[index]]
      if (identical(segment, "**")) return("(?:[^/]+/)*")
      piece <- r_dataset_segment_regex(segment)
      if (index < length(segments)) paste0(piece, "/") else piece
    }, character(1L))
    paste0("^", paste(parts, collapse = ""), "$")
  }

  r_dataset_read_lines <- function(path_expression, file_source, result = "source_df", indent = "  ") {
    regex <- r_dataset_glob_regex(file_source$glob)
    format_name <- r_string(file_source$datasetFormat)
    hive <- if (isTRUE(file_source$hivePartitioning)) "TRUE" else "FALSE"
    segments <- strsplit(file_source$glob, "/", fixed = TRUE)[[1L]]
    include_hidden <- any(startsWith(segments, "."))
    hidden_filter <- if (include_hidden) "" else ' & !grepl("(^|/)\\\\.", relative, perl = TRUE)'
    body <- c(
      sprintf("%s <- local({", result),
      sprintf("  base_path <- normalizePath(%s, winslash = \"/\", mustWork = TRUE)", path_expression),
      "  relative <- list.files(base_path, recursive = TRUE, full.names = FALSE, all.files = TRUE, no.. = TRUE)",
      "  relative <- relative[!dir.exists(file.path(base_path, relative))]",
      sprintf("  keep <- grepl(%s, relative, perl = TRUE)%s", r_string(regex), hidden_filter),
      "  if (!any(keep)) stop(\"No files match the R dataset glob.\", call. = FALSE)",
      "  resolved <- normalizePath(file.path(base_path, relative[keep]), winslash = \"/\", mustWork = TRUE)",
      "  if (any(!startsWith(resolved, paste0(base_path, \"/\")))) stop(\"Dataset files must remain inside the selected directory.\", call. = FALSE)",
      "  relative <- relative[keep]",
      sprintf("  format_name <- %s", format_name),
      sprintf("  hive <- %s", hive),
      "  if (hive && all(keep)) {",
      "    frame <- as.data.frame(arrow::open_dataset(base_path, format = format_name, partitioning = arrow::hive_partition()))",
      "  } else if (hive) {",
      "    frames <- lapply(seq_along(resolved), function(index) {",
      "      frame <- as.data.frame(arrow::open_dataset(resolved[[index]], format = format_name, partitioning = NULL))",
      "      segments <- strsplit(relative[[index]], \"/\", fixed = TRUE)[[1L]]",
      "      for (segment in segments[-length(segments)]) if (grepl(\"=\", segment, fixed = TRUE)) {",
      "        key <- sub(\"=.*$\", \"\", segment)",
      "        if (key %in% names(frame)) stop(sprintf(\"Dataset partition column %s collides with a data column.\", key), call. = FALSE)",
      "        frame[[key]] <- rep(sub(\"^[^=]*=\", \"\", segment), nrow(frame))",
      "      }",
      "      frame",
      "    })",
      "    frame <- do.call(rbind, frames)",
      "  } else {",
      "    frame <- as.data.frame(arrow::open_dataset(resolved, format = format_name, partitioning = NULL))",
      "  }",
      "  frame <- as.data.frame(frame)",
      "  class(frame) <- \"data.frame\"",
      "  frame",
      "})"
    )
    paste0(indent, body)
  }

  r_runnable_reader_lines <- function(file_source, library = "base") {
    suffix_line <- "  suffix <- tolower(tools::file_ext(input_path))"
    unsupported <- "  if (%s) stop(sprintf(\"Unsupported input file extension: .%%s\", suffix), call. = FALSE)"
    if (identical(file_source$format, "csv")) {
      header <- isTRUE(file_source$header)
      delimiter <- if (is.null(file_source$delimiter)) "," else file_source$delimiter
      quote_char <- if (is.null(file_source$quoteChar)) "\"" else file_source$quoteChar
      encoding <- if (is.null(file_source$encoding)) "utf-8" else as.character(file_source$encoding)
      default_encoding <- tolower(encoding) %in% c("utf-8", "utf8")
      guard <- sprintf(unsupported, "!suffix %in% c(\"csv\", \"tsv\")")
      if (header && identical(delimiter, ",") && identical(quote_char, "\"") && default_encoding) {
        read_lines <- paste0(
          "  return(utils::read.csv(input_path, check.names = FALSE, na.strings = c(\"\", \"NA\"), ",
          "stringsAsFactors = FALSE, numerals = \"no.loss\"))"
        )
      } else {
        table_args <- sprintf(
          "header = %s, sep = %s, quote = %s, dec = \".\", row.names = NULL, fill = FALSE, comment.char = \"\", check.names = FALSE, stringsAsFactors = FALSE, blank.lines.skip = TRUE, na.strings = c(\"\", \"NA\"), numerals = \"no.loss\", encoding = \"UTF-8\"",
          if (header) "TRUE" else "FALSE",
          r_string(delimiter),
          r_string(quote_char)
        )
        if (default_encoding) {
          read_lines <- sprintf("  return(utils::read.table(input_path, %s))", table_args)
        } else {
          from_encoding <- if (tolower(encoding) == "utf8-lossy") "UTF-8" else encoding
          lossy <- tolower(encoding) == "utf8-lossy"
          read_lines <- c(
            "  bytes <- readBin(input_path, \"raw\", n = file.info(input_path)$size)",
            sprintf(
              "  text <- iconv(list(bytes), from = %s, to = \"UTF-8\", sub = %s)[[1L]]",
              r_string(from_encoding),
              if (lossy) r_string("\ufffd") else "NA_character_"
            ),
            "  if (is.na(text)) stop(\"CSV input has invalid or incomplete text in the selected encoding\", call. = FALSE)",
            sprintf("  text <- sub(\"^\\ufeff\", \"\", text)"),
            sprintf("  return(utils::read.table(text = text, %s))", table_args)
          )
        }
      }
      body <- c(suffix_line, guard, read_lines)
    } else if (identical(file_source$format, "parquet")) {
      body <- c(
        suffix_line,
        sprintf(unsupported, "!identical(suffix, \"parquet\")"),
        "  return(as.data.frame(arrow::read_parquet(input_path)))"
      )
    } else if (identical(file_source$format, "jsonl")) {
      body <- c(
        suffix_line,
        sprintf(unsupported, "!suffix %in% c(\"jsonl\", \"ndjson\")"),
        "  return(as.data.frame(jsonlite::fromJSON(paste0(\"[\", paste(readLines(input_path, warn = FALSE), collapse = \",\"), \"]\"))))"
      )
    } else if (identical(file_source$format, "dataset")) {
      body <- c(
        r_dataset_read_lines("input_path", file_source, "source_df", indent = "  "),
        "  return(source_df)"
      )
    } else if (identical(file_source$format, "excel")) {
      sheet <- if ("sheetName" %in% names(file_source)) r_string(file_source$sheetName) else sprintf("%.0f", file_source$sheetIndex + 1)
      body <- c(
        suffix_line,
        sprintf(unsupported, "!suffix %in% c(\"xlsx\", \"xls\")"),
        sprintf("  return(as.data.frame(readxl::read_excel(input_path, sheet = %s, trim_ws = FALSE, .name_repair = \"minimal\")))", sheet)
      )
    } else {
      stop("Unsupported R runnable script source format", call. = FALSE)
    }
    c("read_input <- function(input_path) {", body, "}")
  }

  r_runnable_writer_lines <- function(frame_contract, file_source, library = "base", result_schema = NULL) {
    csv_settings <- r_runnable_csv_settings(file_source)
    kinds <- r_runnable_schema_kinds(result_schema)
    has_duration <- any(kinds %in% c("difftime", "duration"))
    has_clock <- any(kinds == "clock_datetime")
    simple_schema <- length(kinds) == 0L || all(kinds %in% c("integer", "double", "logical", "character", "factor"))
    duration_lines <- c(
      "duration_unit_seconds <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)",
      "",
      "display_duration_values <- function(values, units) {",
      "  seconds <- as.double(values) * duration_unit_seconds[[units]]",
      "  if (any(is.finite(seconds) & abs(seconds) >= 2^53)) stop(\"R duration is outside the supported duration range\", call. = FALSE)",
      "  present <- which(is.finite(seconds))",
      "  displays <- rep(NA_character_, length(seconds))",
      "  if (!length(present)) return(displays)",
      "  seconds <- seconds[present]",
      "  whole <- floor(seconds)",
      "  nanoseconds <- round((seconds - whole) * 1e9)",
      "  noisy <- which(nanoseconds %% 1000 != 0)",
      "  if (length(noisy) != 0L) {",
      "    microseconds <- round((seconds[noisy] - whole[noisy]) * 1e6)",
      "    exact <- whole[noisy] + microseconds / 1e6 == seconds[noisy]",
      "    nanoseconds[noisy[exact]] <- microseconds[exact] * 1000",
      "  }",
      "  carry <- which(nanoseconds == 1e9)",
      "  whole[carry] <- whole[carry] + 1",
      "  nanoseconds[carry] <- 0",
      "  days <- floor(whole / 86400)",
      "  clock <- whole - days * 86400",
      "  clocks <- unique(clock)",
      "  clock_text <- sprintf(\"%.0f:%02.0f:%02.0f\", clocks %/% 3600, clocks %/% 60 %% 60, clocks %% 60)[match(clock, clocks)]",
      "  day_values <- unique(days)",
      "  day_text <- ifelse(day_values == 0, \"\", sprintf(\"%.0f %s, \", day_values, ifelse(abs(day_values) == 1, \"day\", \"days\")))[match(days, day_values)]",
      "  fraction <- character(length(seconds))",
      "  micro <- which(nanoseconds != 0 & nanoseconds %% 1000 == 0)",
      "  nano <- which(nanoseconds %% 1000 != 0)",
      "  fraction[micro] <- formatC(as.integer(nanoseconds[micro] / 1000), width = 6L, flag = \"0\")",
      "  fraction[nano] <- formatC(as.integer(nanoseconds[nano]), width = 9L, flag = \"0\")",
      "  displays[present] <- paste0(day_text, clock_text, c(\"\", \".\")[1L + (nanoseconds != 0)], fraction)",
      "  displays",
      "}"
    )
    helper_lines <- character()
    if (has_duration) {
      helper_lines <- c(helper_lines, duration_lines, "")
    }
    if (has_clock) {
      helper_lines <- c(helper_lines, r_runnable_clock_lines(frame_contract), "")
    }
    delimiter <- r_string(csv_settings$delimiter)
    header <- if (isTRUE(csv_settings$header)) "TRUE" else "FALSE"
    if (has_duration || has_clock) {
      conditions <- c(
        if (has_clock) "inherits(column, \"clock_time_point\")",
        if (has_duration) "inherits(column, \"difftime\")"
      )
      prep <- c(
        "write_csv <- function(frame, path) {",
        "  frame <- as.data.frame(frame)",
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        sprintf("    if (!%s) next", paste(conditions, collapse = " && !")),
        if (has_clock) c(
          "    if (inherits(column, \"clock_time_point\")) {",
          "      clock_validate(column, \"CSV timestamp\")",
          "      column <- clock_display(column)",
          "    }"
        ),
        if (has_duration) c(
          "    if (inherits(column, \"difftime\")) {",
          "      values <- unclass(column)",
          "      attributes(values) <- NULL",
          "      units <- attr(column, \"units\", exact = TRUE)",
          "      if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "      if (any(is.nan(values))) stop(\"R duration NaN cannot be exported as CSV without becoming missing\", call. = FALSE)",
          "      if (any(abs(values) * duration_unit_seconds[[units]] >= 2^53, na.rm = TRUE)) stop(\"R durations that are infinite or 2^53 seconds or longer cannot be exported as CSV\", call. = FALSE)",
          "      column <- display_duration_values(values, units)",
          "    }"
        ),
        "    frame[[position]] <- column",
        "  }",
        sprintf("  utils::write.table(frame, path, sep = %s, eol = \"\\n\", na = \"\", dec = \".\", row.names = FALSE, col.names = %s, quote = seq_along(frame), qmethod = \"double\")", delimiter, header),
        "}"
      )
      csv_lines <- prep
    } else if (identical(library, "data.table") && simple_schema &&
      identical(csv_settings$delimiter, ",") && isTRUE(csv_settings$header)) {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  data.table::fwrite(as.data.frame(frame), path, quote = TRUE, na = \"\", eol = \"\\n\")",
        "}"
      )
    } else if (simple_schema && identical(csv_settings$delimiter, ",") && isTRUE(csv_settings$header)) {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  utils::write.csv(as.data.frame(frame), path, row.names = FALSE, na = \"\")",
        "}"
      )
    } else {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  frame <- as.data.frame(frame)",
        sprintf("  utils::write.table(frame, path, sep = %s, eol = \"\\n\", na = \"\", dec = \".\", row.names = FALSE, col.names = %s, quote = seq_along(frame), qmethod = \"double\")", delimiter, header),
        "}"
      )
    }

    jsonl_lines <- c(
      "write_jsonl <- function(frame, path) {",
      "  frame <- as.data.frame(frame)",
      if (has_clock) c(
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        "    if (!inherits(column, \"clock_time_point\")) next",
        "    clock_validate(column, \"JSON Lines timestamp\")",
        "    frame[[position]] <- clock_display(column)",
        "  }"
      ),
      if (has_duration) c(
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        "    if (!inherits(column, \"difftime\")) next",
        "    values <- unclass(column); attributes(values) <- NULL",
        "    units <- attr(column, \"units\", exact = TRUE)",
        "    if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
        "    if (any(is.nan(values))) stop(\"R duration NaN cannot be exported as JSON Lines without becoming missing\", call. = FALSE)",
        "    frame[[position]] <- display_duration_values(values, units)",
        "  }"
      ),
      "  connection <- file(path, open = \"wb\")",
      "  on.exit(close(connection), add = TRUE)",
      "  jsonlite::stream_out(frame, connection, auto_unbox = TRUE, na = \"null\", digits = NA, verbose = FALSE, POSIXt = \"ISO8601\", UTC = TRUE)",
      "}"
    )

    arrow_table_lines <- character()
    if (has_duration || has_clock) {
      arrow_table_lines <- c(
        "arrow_table <- function(frame) {",
        "  frame <- as.data.frame(frame)",
        "  columns <- lapply(seq_along(frame), function(position) {",
        "    column <- frame[[position]]",
        if (has_duration) c(
          "    if (inherits(column, \"difftime\")) {",
          "      units <- attr(column, \"units\", exact = TRUE)",
          "      if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "      return(arrow::Array$create(column, type = arrow::duration(\"ns\")))",
          "    }"
        ),
        if (has_clock) c(
          "    if (inherits(column, \"clock_time_point\")) {",
          "      clock_validate(column, sprintf(\"Arrow column %d\", position))",
          "      precision <- attr(column, \"precision\", exact = TRUE)",
          "      unit <- if (identical(precision, 8L)) \"ms\" else if (identical(precision, 9L)) \"us\" else \"ns\"",
          "      timezone <- if (identical(attr(column, \"clock\", exact = TRUE), 0L)) \"UTC\" else \"\"",
          "      return(arrow::Array$create(clock_ticks(column))$cast(arrow::int64())$cast(arrow::timestamp(unit, timezone = timezone)))",
          "    }"
        ),
        "    arrow::Array$create(column)",
        "  })",
        "  names(columns) <- paste0(\"column_\", seq_along(columns))",
        "  do.call(arrow::Table$create, columns)$RenameColumns(names(frame))",
        "}"
      )
      parquet_lines <- c(
        "write_parquet <- function(frame, path) {",
        "  arrow::write_parquet(arrow_table(frame), path)",
        "}"
      )
    } else {
      parquet_lines <- c(
        "write_parquet <- function(frame, path) {",
        "  arrow::write_parquet(as.data.frame(frame), path)",
        "}"
      )
    }

    if (has_duration || has_clock) {
      other_lines <- c(
        "write_other <- function(frame, path, extension) {",
        "  if (identical(extension, \"xlsx\")) {",
        "    frame <- as.data.frame(frame)",
        "    for (position in seq_along(frame)) {",
        "      column <- frame[[position]]",
        if (has_clock) "      if (inherits(column, \"clock_time_point\")) frame[[position]] <- clock_display(column)",
        if (has_duration) c(
          "      if (inherits(column, \"difftime\")) {",
          "        values <- unclass(column); attributes(values) <- NULL",
          "        units <- attr(column, \"units\", exact = TRUE)",
          "        if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "        frame[[position]] <- display_duration_values(values, units)",
          "      }"
        ),
        "    }",
        "    writexl::write_xlsx(frame, path)",
        "  } else arrow::write_feather(arrow_table(frame), path)",
        "}"
      )
    } else {
      other_lines <- c(
        "write_other <- function(frame, path, extension) {",
        "  if (identical(extension, \"xlsx\")) writexl::write_xlsx(as.data.frame(frame), path)",
        "  else arrow::write_feather(as.data.frame(frame), path)",
        "}"
      )
    }

    main_lines <- c(
      "main <- function() {",
      "  args <- commandArgs(trailingOnly = TRUE)",
      "  if (length(args) != 2L || !nzchar(args[[1L]]) || !nzchar(args[[2L]])) {",
      "    stop(\"Usage: Rscript script.R <input_path> <output_path>\", call. = FALSE)",
      "  }",
      "  input_path <- normalizePath(path.expand(args[[1L]]), mustWork = TRUE, winslash = \"/\")",
      "  output_path <- path.expand(args[[2L]])",
      "  output_check <- if (file.exists(output_path)) normalizePath(output_path, mustWork = TRUE, winslash = \"/\") else output_path",
      "  if (identical(input_path, output_check)) stop(\"output_path must differ from input_path\", call. = FALSE)",
      "  extension <- tolower(tools::file_ext(output_path))",
      "  if (!extension %in% c(\"csv\", \"parquet\", \"jsonl\", \"xlsx\", \"feather\", \"ipc\")) stop(\"output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc\", call. = FALSE)",
      "  result <- clean_data(read_input(input_path))",
      "  if (identical(extension, \"csv\")) write_csv(result, output_path)",
      "  else if (identical(extension, \"parquet\")) write_parquet(result, output_path)",
      "  else if (identical(extension, \"jsonl\")) write_jsonl(result, output_path)",
      "  else write_other(result, output_path, if (identical(extension, \"ipc\")) \"feather\" else extension)",
      "  invisible(NULL)",
      "}",
      "",
      "main()"
    )
    parquet_section <- if (length(arrow_table_lines) > 0L) c(arrow_table_lines, "", parquet_lines) else parquet_lines
    c(helper_lines, csv_lines, "", jsonl_lines, "", parquet_section, "", other_lines, main_lines)
  }

  r_expand_bulk_bound_plan <- function(bound_plan) {
    expanded <- list()
    for (step in bound_plan) {
      if (
        step$kind %in% c("lowerText", "upperText", "capitalizeText", "stripText", "roundNumber", "fillMissingValues", "castColumn") &&
          length(step$targets) > 1L
      ) {
        for (target in step$targets) {
          single <- target
          single$id <- step$id
          single$kind <- step$kind
          if (identical(step$kind, "stripText")) single$characters <- step$characters
          if (identical(step$kind, "roundNumber")) single$decimals <- step$decimals
          if (identical(step$kind, "castColumn")) {
            single$dtype <- step$dtype
            if ("inputFormat" %in% names(step)) single$inputFormat <- step$inputFormat
          }
          expanded[[length(expanded) + 1L]] <- single
        }
      } else {
        expanded[[length(expanded) + 1L]] <- step
      }
    }
    expanded
  }

  compile_plan <- function(variable_name, bound_plan, frame_contract, file_source = NULL, source_schema = NULL, library, standalone = FALSE, result_schema = NULL, source_flavor = NULL, source_plain = FALSE, source_exact = source_plain) {
    if (length(bound_plan) == 0L) return("")
    bound_plan <- r_expand_bulk_bound_plan(bound_plan)
    source_schema <- unclass(source_schema)
    attributes(source_schema) <- NULL
    if (is.null(result_schema)) result_schema <- source_schema
    result_schema <- unclass(result_schema)
    attributes(result_schema) <- NULL
    maximum_columns <- frame_contract$limits$columns
    maximum_factor_levels <- frame_contract$limits$factorLevels
    maximum_text_bytes <- frame_contract$limits$textBytes
    maximum_payload_bytes <- frame_contract$limits$payloadBytes
    maximum_name_bytes <- frame_contract$limits$nameBytes
    result_name <- if (identical(variable_name, "open_wrangler_result")) "open_wrangler_result_2" else "open_wrangler_result"

    positional <- r_plan_uses_positional(source_schema, bound_plan)
    clock_positions <- which(vapply(source_schema, function(column) identical(column$semantics$kind, "clock_datetime"), logical(1L)))
    lookup_formats <- unique(unlist(lapply(bound_plan, function(step) {
      if (identical(step$kind, "lookupColumns")) return(step$file$format)
      if (step$kind %in% c("appendFile", "joinTables") && !is.null(step$file)) return(step$file$format)
      NULL
    }), use.names = FALSE))
    if (standalone && any(vapply(bound_plan, function(step) {
      identical(step$kind, "appendFile") && is.null(step$file)
    }, logical(1L)))) {
      abort("invalid_request", "Runnable scripts cannot append a live notebook variable. Append a file instead.", TRUE)
    }
    if (standalone && any(vapply(bound_plan, function(step) {
      identical(step$kind, "joinTables") && is.null(step$file)
    }, logical(1L)))) {
      abort("invalid_request", "Runnable scripts cannot join a live notebook variable. Join a file instead.", TRUE)
    }
    needs_clock <- length(clock_positions) > 0L || (!is.null(file_source) && identical(file_source$format, "parquet")) ||
      "parquet" %in% lookup_formats
    cast_steps <- Filter(function(s) identical(s$kind, "castColumn"), bound_plan)
    cast_targets <- unique(vapply(cast_steps, function(s) s$dtype, character(1L), USE.NAMES = FALSE))
    needs_full_cast <- any(vapply(cast_steps, function(s) {
      !is.null(s$inputFormat) ||
        isTRUE(s$dtype %in% c("date", "datetime")) ||
        isTRUE(s$semanticKind %in% c("integer64", "clock_datetime", "POSIXct", "Date", "datetime", "date", "difftime", "duration")) ||
        (isTRUE(s$dtype %in% c("string", "character")) && isTRUE(s$semanticKind %in% c("difftime", "duration", "Date", "date", "POSIXct", "datetime", "clock_datetime", "double")))
    }, logical(1L)))

    file_read_lines <- if (standalone || is.null(file_source)) NULL else if (identical(file_source$format, "dataset")) {
      r_dataset_read_lines(r_string(file_source$path), file_source, "source_df", indent = "  ")
    } else if (identical(file_source$format, "csv")) {
      c(
        r_delimited_source_helper_lines("  "),
        sprintf(
          "  source_df <- read_delimited_source(%s, %s, %s, %s, %s)",
          r_string(file_source$path), if (file_source$header) "TRUE" else "FALSE",
          r_string(file_source$delimiter), r_string(file_source$quoteChar), r_string(file_source$encoding)
        )
      )
    } else {
      reader_name <- paste0("read_", file_source$format)
      reader <- switch(file_source$format, parquet = load_parquet_source,
        jsonl = load_jsonl_source, excel = load_excel_source)
      arguments <- r_string(file_source$path)
      if (identical(file_source$format, "excel")) {
        sheet <- if ("sheetName" %in% names(file_source)) r_string(file_source$sheetName) else sprintf("%.0f", file_source$sheetIndex + 1)
        arguments <- sprintf("%s, sheet = %s, require_readxl = require_readxl", arguments, sheet)
      } else if (identical(file_source$format, "jsonl")) {
        arguments <- paste0(arguments, ", require_package = require_package")
      } else if (identical(file_source$format, "parquet")) {
        arguments <- paste0(arguments, ", require_arrow = require_arrow, require_clock = clock_helpers$clock_require, require_nanoparquet = require_nanoparquet, require_package = require_package")
      }
      c(
        paste0("  require_package <- ", paste(deparse(frame_contract$require_package, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "excel")) paste0("  require_readxl <- ", paste(deparse(frame_contract$require_readxl, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "excel")) paste0("  excel_sheet_names <- ", paste(deparse(excel_sheet_names, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) paste0("  require_arrow <- ", paste(deparse(frame_contract$require_arrow, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) paste0("  require_nanoparquet <- ", paste(deparse(frame_contract$require_nanoparquet, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) r_sanitize_identifier_lines(clock_code_helper_lines(frame_contract)),
        paste0("  ", reader_name, " <- ", paste(deparse(reader, width.cutoff = 100L), collapse = "\n")),
        sprintf("  source_df <- %s(%s)", reader_name, arguments)
      )
    }

    script <- new_r_script()
    script$standalone <- standalone
    script$positional <- isTRUE(positional)
    dt_parts_all <- unique(unlist(lapply(bound_plan, function(step) {
      if (identical(step$kind, "extractDatetimePart") && !identical(step$semanticKind, "clock_datetime")) {
        as.character(step$part)
      }
    })))
    script$dt_multi_part <- length(dt_parts_all) > 1L
    preamble <- character()
    is_exact_plain_df <- identical(source_flavor, "r.data.frame") && isTRUE(source_plain)
    preserve_dt_names <- !is_exact_plain_df && any(vapply(bound_plan, function(step) {
      step$kind %in% c("cloneColumn", "conditionalColumn", "expression", "denseRank", "markDuplicates", "customCode", "extractStructFields", "explodeList")
    }, logical(1L)))
    has_custom_code <- any(vapply(bound_plan, function(step) identical(step$kind, "customCode"), logical(1L)))
    script$has_clock <- isTRUE(needs_clock) || has_custom_code
    first_allocates_fresh <- length(bound_plan) > 0L &&
      identical(bound_plan[[1L]]$kind, "groupBy") &&
      !r_step_uses_exotic(bound_plan[[1L]]) &&
      !positional &&
      !standalone
    simple_direct <- !standalone && !positional && !script$has_clock && !has_custom_code &&
      is_exact_plain_df && !preserve_dt_names
    script$simple_plain_df <- simple_direct
    inline_dt_copy <- simple_direct && isTRUE(source_exact) && !first_allocates_fresh
    if (!first_allocates_fresh && !inline_dt_copy) {
      r_add_copy_frame_helper(script, preserve_dt_names = preserve_dt_names, canonical_names = !has_custom_code, standalone = standalone)
    } else if (has_custom_code) {
      r_add_copy_frame_helper(script, preserve_dt_names = preserve_dt_names, canonical_names = !has_custom_code, standalone = standalone)
    }

    dt_active <- FALSE
    enter_dt <- function() {
      if (!dt_active) {
        dt_active <<- TRUE
        return("df <- data.table::as.data.table(df)")
      }
      character()
    }
    leave_dt <- function() {
      if (dt_active) {
        dt_active <<- FALSE
        return("df <- as.data.frame(df)")
      }
      character()
    }

    r_direct_mutate <- function(target_name, expr_base, expr_nse = NULL) {
      if (identical(library, "base") || is.null(expr_nse) || !nzchar(target_name)) {
        return(c(leave_dt(), sprintf("df[[%s]] <- %s", r_string(target_name), expr_base)))
      }
      if (identical(library, "dplyr")) {
        return(sprintf("df <- dplyr::mutate(df, %s = %s)", r_ident(target_name), expr_nse))
      }
      if (identical(library, "collapse")) {
        return(sprintf("df <- collapse::fmutate(df, %s = %s)", r_ident(target_name), expr_nse))
      }
      c(
        enter_dt(),
        sprintf("df[, %s := %s]", r_ident(target_name), expr_nse)
      )
    }

    # Helper emitters for sanitized complex helpers (added only when a step needs them)
    add_clock_helpers <- function() {
      if (is.null(script$helpers[["clock_helpers"]])) {
        lines <- r_sanitize_identifier_lines(r_strip_two_spaces(clock_code_helper_lines(frame_contract)))
        script$add_raw_helper("clock_helpers", c("# Precise timestamp helpers for clock columns.", lines))
      }
    }
    add_lib_helpers <- function() {
      if (is.null(script$helpers[["library_helpers"]])) {
        lines <- r_sanitize_identifier_lines(r_strip_two_spaces(library_code_helper_lines(frame_contract, library, bound_plan)))
        script$add_raw_helper("library_helpers", c("# Library dispatch helpers for specialized R operations.", lines))
        script$add_helper("exact_integer64_text", "Format integer64 values as exact decimal text for grouping keys.",
          "exact_integer64_text <- function(values) bit64::as.character.integer64(values)")
      }
    }
    datetime_helper_dependencies <- list(
      datetime_days_from_civil = character(),
      datetime_civil_from_days = character(),
      datetime_zone_offset = "datetime_days_from_civil",
      datetime_localize_wall = "datetime_zone_offset",
      datetime_clock_precision = character(),
      datetime_clock_scale = character(),
      datetime_clock_subsecond = character(),
      datetime_clock_parse = character(),
      datetime_fields = c("datetime_days_from_civil", "datetime_civil_from_days"),
      datetime_part_clock_values = character(),
      datetime_part_standard_values = c(
        "datetime_fields", "datetime_zone_offset", "datetime_days_from_civil", "datetime_civil_from_days"
      ),
      datetime_part_values = c("datetime_part_clock_values", "datetime_part_standard_values"),
      truncate_datetime_standard_values = c(
        "datetime_days_from_civil", "datetime_civil_from_days", "datetime_fields",
        "datetime_zone_offset", "datetime_localize_wall"
      ),
      truncate_datetime_clock_values = c(
        "datetime_clock_precision", "datetime_clock_parse", "datetime_civil_from_days", "datetime_days_from_civil"
      ),
      truncate_datetime_values = c("truncate_datetime_standard_values", "truncate_datetime_clock_values"),
      datetime_add_standard_values = c(
        "datetime_days_from_civil", "datetime_civil_from_days", "datetime_fields",
        "datetime_zone_offset", "datetime_localize_wall"
      ),
      datetime_add_clock_values = c(
        "datetime_clock_precision", "datetime_clock_subsecond", "datetime_clock_parse",
        "datetime_days_from_civil", "datetime_civil_from_days"
      ),
      datetime_add_values = c("datetime_add_standard_values", "datetime_add_clock_values"),
      datetime_diff_values = "datetime_clock_scale",
      convert_timezone_values = "datetime_clock_scale"
    )
    add_datetime_helpers <- function(root_name) {
      needed <- character()
      collect <- function(helper_name) {
        if (helper_name %in% needed) return(invisible(NULL))
        for (dependency in datetime_helper_dependencies[[helper_name]]) collect(dependency)
        needed <<- c(needed, helper_name)
      }
      collect(root_name)
      for (helper_name in needed) {
        if (!is.null(script$helpers[[helper_name]])) next
        fn <- frame_contract$datetime_helpers[[helper_name]]
        script$add_raw_helper(
          helper_name,
          r_deparse_helper_lines(
            fn,
            helper_name,
            sprintf("Datetime helper: %s.", gsub("_", " ", helper_name, fixed = TRUE))
          )
        )
      }
    }
    add_storage_length <- function() {
      if (needs_clock) {
        add_clock_helpers()
        script$add_helper("storage_length", "Return the logical length of a column including clock timestamps.",
          "storage_length <- function(value) { if (clock_helpers$clock_is_column(value)) return(clock_helpers$clock_validate(value, \"column\", FALSE)); length(unclass(value)) }")
      } else {
        script$add_helper("storage_length", "Return the underlying vector length of a column.",
          "storage_length <- function(value) length(unclass(value))")
      }
    }

    n_steps <- length(bound_plan)
    copied <- first_allocates_fresh
    for (idx in seq_len(n_steps)) {
      step <- bound_plan[[idx]]
      kind <- step$kind

      if (!copied) {
        if (inline_dt_copy) {
          script$add_block("if (inherits(df, \"data.table\")) df <- data.table::copy(df)")
        } else {
          script$add_block("df <- copy_frame(df)")
        }
        copied <- TRUE
      }

      exotic <- r_step_uses_exotic(step)
      step_lines <- character()
      step_stays_dt <- FALSE

      if (identical(kind, "selectColumns")) {
        if (simple_direct && !exotic) {
          cols <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[, %s, with = FALSE]", cols))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::select(df, dplyr::all_of(%s))", cols),
              collapse = sprintf("df <- collapse::fselect(df, %s)", cols),
              sprintf("df <- df[, %s, drop = FALSE]", cols)
            )
          }
        } else {
          r_add_select_columns_helper(script, library)
          target <- if (positional) {
            sprintf("c(%s)", paste(sprintf("%dL", vapply(step$columns, `[[`, integer(1L), "position")), collapse = ", "))
          } else {
            r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          }
          step_lines <- sprintf("df <- select_columns(df, %s)", target)
        }
      } else if (identical(kind, "dropColumns")) {
        if (simple_direct && !exotic) {
          drops <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[, setdiff(names(df), %s), with = FALSE]", drops))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::select(df, -dplyr::all_of(%s))", drops),
              collapse = sprintf("df <- collapse::fselect(df, setdiff(names(df), %s))", drops),
              sprintf("df <- df[, setdiff(names(df), %s), drop = FALSE]", drops)
            )
          }
        } else {
          r_add_select_columns_helper(script, library)
          if (positional) {
            drops <- sprintf("c(%s)", paste(sprintf("%dL", vapply(step$columns, `[[`, integer(1L), "position")), collapse = ", "))
            step_lines <- c(
              sprintf("keep <- setdiff(seq_len(ncol(df)), %s)", drops),
              "df <- select_columns(df, keep)"
            )
          } else {
            drops <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
            step_lines <- c(
              sprintf("keep <- setdiff(names(df), %s)", drops),
              "df <- select_columns(df, keep)"
            )
          }
        }
      } else if (identical(kind, "renameColumn")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("data.table::setnames(df, %s, %s)", r_string(step$oldName), r_string(step$newName)))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::rename(df, %s = %s)", r_ident(step$newName), r_ident(step$oldName)),
              collapse = sprintf("df <- collapse::frename(df, %s = %s)", r_ident(step$newName), r_ident(step$oldName)),
              sprintf("names(df)[names(df) == %s] <- %s", r_string(step$oldName), r_string(step$newName))
            )
          }
        } else {
          r_add_rename_column_helper(script, library)
          old_arg <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
          step_lines <- sprintf("df <- rename_column(df, %s, %s)", old_arg, r_string(step$newName))
        }
      } else if (identical(kind, "cloneColumn")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            step$newName,
            sprintf("df[[%s]]", r_string(step$oldName)),
            r_ident(step$oldName)
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), src_expr)
        }
      } else if (identical(kind, "dropMissingRows")) {
        has_nested <- any(vapply(step$columns, function(c) c$semanticsKind %in% c("list", "struct"), logical(1L)))
        if (simple_direct && !exotic && !has_nested && length(step$columns) > 0L &&
            all(vapply(step$columns, function(c) nzchar(c$name), logical(1L)))) {
          join_op <- if (identical(step$mode, "all")) " | " else " & "
          cond_base <- paste(vapply(step$columns, function(c) sprintf("!is.na(df[[%s]])", r_string(c$name)), character(1L)), collapse = join_op)
          cond_nse <- paste(vapply(step$columns, function(c) sprintf("!is.na(%s)", r_ident(c$name)), character(1L)), collapse = join_op)
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[%s]", cond_nse))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::filter(df, %s)", cond_nse),
              collapse = sprintf("df <- collapse::fsubset(df, %s)", cond_nse),
              sprintf("df <- df[%s, , drop = FALSE]", cond_base)
            )
          }
        } else {
          r_add_slice_rows_helper(script, library)
          if (length(step$columns) == 0L) {
            step_lines <- "df <- slice_rows(df, seq_len(nrow(df)))"
          } else {
            checks <- vapply(step$columns, function(c) {
              expr <- r_col_expr(c$name, c$position, positional)
              if (c$semanticsKind %in% c("list", "struct")) {
                sprintf("!vapply(unclass(%s), is.null, logical(1L))", expr)
              } else {
                sprintf("!is.na(%s)", expr)
              }
            }, character(1L))
            join_op <- if (identical(step$mode, "all")) " | " else " & "
            step_lines <- c(
              sprintf("keep <- %s", paste(checks, collapse = join_op)),
              "df <- slice_rows(df, which(keep))"
            )
          }
        }
      } else if (identical(kind, "sortRows")) {
        all_nulls <- unique(vapply(step$rules, `[[`, character(1L), "nulls", USE.NAMES = FALSE))
        same_nulls <- length(all_nulls) == 1L
        can_direct_sort <- simple_direct && !exotic && r_sort_rules_simple(step$rules) &&
          all(vapply(step$rules, function(r) nzchar(r$name), logical(1L))) &&
          (same_nulls || identical(library, "dplyr"))
        if (can_direct_sort) {
          col_names <- vapply(step$rules, `[[`, character(1L), "name", USE.NAMES = FALSE)
          decs <- vapply(step$rules, function(r) identical(r$direction, "desc"), logical(1L))
          if (identical(library, "dplyr")) {
            args <- unlist(lapply(step$rules, function(r) {
              id <- r_ident(r$name)
              ord <- if (identical(r$direction, "desc")) sprintf("dplyr::desc(%s)", id) else id
              if (identical(r$nulls, "first")) c(sprintf("!is.na(%s)", id), ord) else ord
            }), use.names = FALSE)
            step_lines <- sprintf("df <- dplyr::arrange(df, %s, .locale = \"C\")", paste(args, collapse = ", "))
          } else {
            na_last <- if (identical(all_nulls[[1L]], "last")) "TRUE" else "FALSE"
            dec_arg <- if (length(decs) == 1L) (if (decs[[1L]]) "TRUE" else "FALSE") else sprintf("c(%s)", paste(ifelse(decs, "TRUE", "FALSE"), collapse = ", "))
            if (identical(library, "data.table")) {
              step_stays_dt <- TRUE
              has_double_sort <- any(vapply(step$rules, function(r) identical(r$semanticsKind, "double"), logical(1L)))
              if (has_double_sort) {
                ord_cols <- paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", ")
                step_lines <- c(
                  enter_dt(),
                  sprintf("df <- df[base::order(%s, decreasing = %s, na.last = %s, method = \"radix\")]", ord_cols, dec_arg, na_last)
                )
              } else {
                ord_vec <- if (length(decs) == 1L) (if (decs[[1L]]) "-1L" else "1L") else sprintf("c(%s)", paste(ifelse(decs, "-1L", "1L"), collapse = ", "))
                step_lines <- c(
                  enter_dt(),
                  sprintf("data.table::setorderv(df, %s, order = %s, na.last = %s)", r_character_vector(col_names), ord_vec, na_last)
                )
              }
            } else if (identical(library, "collapse")) {
              step_lines <- sprintf("df <- collapse::roworderv(df, cols = %s, decreasing = %s, na.last = %s)", r_character_vector(col_names), dec_arg, na_last)
            } else {
              ord_cols <- paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", ")
              step_lines <- sprintf("df <- df[order(%s, decreasing = %s, na.last = %s, method = \"radix\"), , drop = FALSE]", ord_cols, dec_arg, na_last)
            }
          }
        } else {
          r_add_sort_order_helper(script, library, r_sort_rules_simple(step$rules))
          r_add_slice_rows_helper(script, library)
          step_lines <- "rows <- seq_len(nrow(df))"
          for (rule in rev(step$rules)) {
            step_lines <- c(step_lines, sprintf(
              "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
              r_col_expr(rule$name, rule$position, positional),
              if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
              if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
            ))
          }
          step_lines <- c(
            step_lines,
            "df <- slice_rows(df, rows)",
            "if (inherits(df, \"data.table\")) data.table::setkey(df, NULL)"
          )
        }
      } else if (identical(kind, "filterRows")) {
        simple_filter_cond <- if (simple_direct && !exotic && length(step$filterModel$sort) == 0L) {
          r_compile_simple_filter_expr(step$filterModel, use_nse = !identical(library, "base"))
        } else {
          NULL
        }
        if (!is.null(simple_filter_cond)) {
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[%s]", simple_filter_cond))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::filter(df, %s)", simple_filter_cond),
              collapse = sprintf("df <- collapse::fsubset(df, %s)", simple_filter_cond),
              sprintf("df <- df[which(%s), , drop = FALSE]", simple_filter_cond)
            )
          }
        } else {
          if (any(vapply(c(step$filterModel$filters, step$filterModel$sort), function(x) identical(x$semanticsKind, "clock_datetime"), logical(1L)))) {
            add_clock_helpers()
          }
          step_lines <- r_compile_filter_rows_step(script, step, library, positional)
        }
      } else if (kind %in% c("dropDuplicates", "markDuplicates")) {
        mode <- if (identical(kind, "markDuplicates")) "none" else step$mode
        has_nested_or_clock <- any(vapply(step$columns, function(c) c$semanticsKind %in% c("list", "struct", "clock_datetime", "double"), logical(1L)))
        if (identical(kind, "dropDuplicates") && identical(mode, "first") && simple_direct && !exotic && !has_nested_or_clock &&
            length(step$columns) > 0L && all(vapply(step$columns, function(c) nzchar(c$name), logical(1L)))) {
          col_names <- vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
          cols_vec <- r_character_vector(col_names)
          cols_nse <- paste(vapply(col_names, r_ident, character(1L)), collapse = ", ")
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- unique(df, by = %s)", cols_vec))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::distinct(df, %s, .keep_all = TRUE)", cols_nse),
              collapse = sprintf("df <- collapse::funique(df, cols = %s)", cols_vec),
              sprintf("df <- df[!duplicated(df[, %s, drop = FALSE]), , drop = FALSE]", cols_vec)
            )
          }
        } else {
          r_add_duplicate_mask_helper(script)
          col_list <- if (length(step$columns) == 0L) {
            "as.list(df)"
          } else {
            sprintf("list(%s)", paste(vapply(step$columns, function(c) r_col_expr(c$name, c$position, positional), character(1L)), collapse = ", "))
          }
          if (identical(kind, "markDuplicates")) {
            r_add_assign_column_helper(script, library)
            step_lines <- sprintf("df <- assign_column(df, %s, duplicate_mask(%s, \"none\", nrow(df)))", r_string(step$newName), col_list)
          } else if (simple_direct && identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(
              enter_dt(),
              sprintf("df <- df[which(!duplicate_mask(%s, %s, nrow(df)))]", col_list, r_string(mode))
            )
          } else {
            r_add_slice_rows_helper(script, library)
            step_lines <- sprintf("df <- slice_rows(df, which(!duplicate_mask(%s, %s, nrow(df))))", col_list, r_string(mode))
          }
        }
      } else if (identical(kind, "conditionalColumn")) {
        flt <- step$condition
        pred <- flt$predicates[[1L]]
        if (identical(flt$semanticsKind, "clock_datetime")) add_clock_helpers()
        nullary <- pred$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
        text_res <- identical(step$resultType, "string")
        na_lit <- if (text_res) "NA_character_" else "NA"
        arms <- vapply(step$arms, function(v) {
          if (is.null(v)) na_lit else if (text_res) r_string(v) else if (isTRUE(v)) "TRUE" else "FALSE"
        }, character(1L))
        if (simple_direct && !exotic && nzchar(flt$name) && nzchar(step$newName) &&
            !flt$semanticsKind %in% c("clock_datetime", "integer64", "list", "struct")) {
          step_stays_dt <- identical(library, "data.table")
          use_nse <- !identical(library, "base")
          ref_b <- sprintf("df[[%s]]", r_string(flt$name))
          ref_n <- r_ident(flt$name)
          pred_b <- r_compile_simple_predicate(pred, flt, ref_b)
          pred_n <- r_compile_simple_predicate(pred, flt, ref_n)
          if (nullary) {
            expr_b <- sprintf("ifelse(%s, %s, %s)", pred_b, arms[[1L]], arms[[2L]])
            expr_n <- sprintf("ifelse(%s, %s, %s)", pred_n, arms[[1L]], arms[[2L]])
          } else {
            miss_b <- sprintf("is.na(%s)", ref_b)
            miss_n <- sprintf("is.na(%s)", ref_n)
            expr_b <- sprintf("ifelse(%s, %s, ifelse(%s, %s, %s))", miss_b, arms[[3L]], pred_b, arms[[1L]], arms[[2L]])
            expr_n <- sprintf("ifelse(%s, %s, ifelse(%s, %s, %s))", miss_n, arms[[3L]], pred_n, arms[[1L]], arms[[2L]])
          }
          step_lines <- r_direct_mutate(step$newName, expr_b, expr_n)
        } else {
          r_add_assign_column_helper(script, library)
          step_lines <- c(
            sprintf("values <- %s", r_col_expr(flt$name, flt$position, positional)),
            if (identical(flt$semanticsKind, "double")) c("is_nan <- is.nan(values)", "is_null <- is.na(values) & !is_nan") else c("is_nan <- rep.int(FALSE, length(values))", "is_null <- is.na(values)"),
            sprintf("matched <- %s", r_readable_predicate_expr(script, pred, flt, "values", "is_null", "is_nan")),
            sprintf("missing <- %s", if (nullary) "rep.int(FALSE, length(values))" else "is_null | is_nan"),
            sprintf("out <- rep.int(%s, length(values))", na_lit),
            sprintf("out[matched & !missing] <- %s", arms[[1L]]),
            sprintf("out[!matched & !missing] <- %s", arms[[2L]]),
            sprintf("out[missing] <- %s", arms[[3L]]),
            sprintf("df <- assign_column(df, %s, out)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "expression")) {
        if (simple_direct && !exotic && nzchar(step$newName)) {
          step_lines <- r_compile_expression_step(
            script,
            step,
            library,
            positional,
            add_clock_helpers = add_clock_helpers,
            direct_assign = function(expr) sprintf("df[[%s]] <- %s", r_string(step$newName), expr)
          )
        } else {
          r_add_assign_column_helper(script, library)
          step_lines <- r_compile_expression_step(
            script,
            step,
            library,
            positional,
            add_clock_helpers = add_clock_helpers
          )
        }
      } else if (identical(kind, "formula")) {
        op_symbols <- c(add = "+", subtract = "-", multiply = "*", divide = "/", modulo = "%%", power = "^")
        if (!exotic && !positional) {
          terms_list <- if (!is.null(step$operator)) {
            list(list(operator = step$operator, right = step$right, value = step$value))
          } else {
            step$terms
          }
          can_nse <- simple_direct && nzchar(step$left$name) && nzchar(step$newName) &&
            all(vapply(terms_list, function(t) is.null(t$right) || nzchar(t$right$name), logical(1L)))
          if (can_nse) {
            expr_nse <- r_ident(step$left$name)
            expr_base <- r_col_expr(step$left$name, step$left$position, FALSE)
            for (term in terms_list) {
              rhs_nse <- if (is.null(term$right)) r_number(term$value) else r_ident(term$right$name)
              rhs_base <- if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, FALSE)
              sym <- unname(op_symbols[[term$operator]])
              expr_nse <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr_nse, sym, rhs_nse) else sprintf("(%s %s %s)", expr_nse, sym, rhs_nse)
              expr_base <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr_base, sym, rhs_base) else sprintf("(%s %s %s)", expr_base, sym, rhs_base)
            }
            step_stays_dt <- identical(library, "data.table")
            step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
          } else {
            expr <- r_col_expr(step$left$name, step$left$position, FALSE)
            for (term in terms_list) {
              rhs <- if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, FALSE)
              sym <- unname(op_symbols[[term$operator]])
              expr <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr, sym, rhs) else sprintf("(%s %s %s)", expr, sym, rhs)
            }
            r_add_assign_column_helper(script, library)
            step_lines <- sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), expr)
          }
        } else {
          r_add_checked_formula_helper(script)
          r_add_assign_column_helper(script, library)
          left_expr <- r_col_expr(step$left$name, step$left$position, positional)
          term_right_expr <- function(term) {
            if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, positional)
          }
          if (!is.null(step$operator)) {
            right_expr <- if (is.null(step$right)) r_number(step$value) else r_col_expr(step$right$name, step$right$position, positional)
            step_lines <- sprintf("df <- assign_column(df, %s, checked_formula(%s, %s, %s))", r_string(step$newName), left_expr, right_expr, r_string(step$operator))
          } else if (length(step$terms) == 1L) {
            term <- step$terms[[1L]]
            step_lines <- sprintf(
              "df <- assign_column(df, %s, checked_formula(%s, %s, %s))",
              r_string(step$newName),
              left_expr,
              term_right_expr(term),
              r_string(term$operator)
            )
          } else {
            step_lines <- c(sprintf("formula_value <- %s", left_expr))
            for (term in step$terms) {
              step_lines <- c(
                step_lines,
                sprintf("formula_value <- checked_formula(formula_value, %s, %s)", term_right_expr(term), r_string(term$operator))
              )
            }
            step_lines <- c(step_lines, sprintf("df <- assign_column(df, %s, formula_value)", r_string(step$newName)))
          }
        }
      } else if (identical(kind, "textLength")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            step$newName,
            sprintf("nchar(as.character(df[[%s]]), type = \"chars\", keepNA = TRUE)", r_string(step$oldName)),
            sprintf("nchar(as.character(%s), type = \"chars\", keepNA = TRUE)", r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, nchar(as.character(%s), type = \"chars\", allowNA = FALSE, keepNA = TRUE))", r_string(step$newName), src_expr)
        }
      } else if (kind %in% c("lowerText", "upperText")) {
        fn <- if (identical(kind, "upperText")) "toupper" else "tolower"
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("%s(enc2utf8(as.character(df[[%s]])))", fn, r_string(step$oldName)),
            sprintf("%s(enc2utf8(as.character(%s)))", fn, r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, %s(enc2utf8(as.character(%s))))", target, fn, src_expr)
        }
      } else if (identical(kind, "capitalizeText")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          expr_base <- sprintf("{ s <- enc2utf8(as.character(df[[%s]])); ifelse(is.na(s) | !nzchar(s), s, paste0(toupper(substr(s, 1L, 1L)), tolower(substr(s, 2L, nchar(s))))) }", r_string(step$oldName))
          expr_nse <- sprintf("{ s <- enc2utf8(as.character(%s)); ifelse(is.na(s) | !nzchar(s), s, paste0(toupper(substr(s, 1L, 1L)), tolower(substr(s, 2L, nchar(s))))) }", r_ident(step$oldName))
          step_lines <- r_direct_mutate(target_name, expr_base, expr_nse)
        } else {
          r_add_capitalize_helper(script)
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, capitalize_text(%s))", target, src_expr)
        }
      } else if (identical(kind, "stripText")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && is.null(step$characters) && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("trimws(enc2utf8(as.character(df[[%s]])))", r_string(step$oldName)),
            sprintf("trimws(enc2utf8(as.character(%s)))", r_ident(step$oldName))
          )
        } else {
          r_add_strip_text_helper(script)
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          chars <- if (is.null(step$characters)) default_strip_characters else step$characters
          chars_expr <- sprintf("intToUtf8(c(%s), multiple = FALSE)", paste0(utf8ToInt(chars), "L", collapse = ", "))
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, strip_text(%s, %s))", target, src_expr, chars_expr)
        }
      } else if (identical(kind, "splitText")) {
        r_add_split_text_helper(script)
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, split_text_part(%s, %s, %dL))", target, src_expr, r_string(step$delimiter), as.integer(step$index))
      } else if (identical(kind, "findReplace")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && !isTRUE(step$regex) && nzchar(step$find) && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("gsub(%s, %s, enc2utf8(as.character(df[[%s]])), fixed = TRUE)", r_string(step$find), r_string(step$replacement), r_string(step$oldName)),
            sprintf("gsub(%s, %s, enc2utf8(as.character(%s)), fixed = TRUE)", r_string(step$find), r_string(step$replacement), r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          if (isTRUE(step$regex)) {
            script$add_raw_helper("prepare_find_replace_regex", r_deparse_helper_lines(frame_contract$prepare_find_replace_regex, "prepare_find_replace_regex", "Compile a portable regex replacer for Find and Replace."))
            script$add_helper("find_replace_abort", "Raise an error when Find and Replace encounters invalid regex or oversized text.",
              "find_replace_abort <- function(code, message) stop(message, call. = FALSE)")
            step_lines <- c(
              sprintf("replacer <- prepare_find_replace_regex(%s, %s, 8192L, find_replace_abort)", r_string(step$find), r_string(step$replacement)),
              sprintf("src <- as.character(%s)", src_expr),
              "present <- !is.na(src)",
              "if (any(present)) src[present] <- vapply(enc2utf8(src[present]), replacer, character(1L), USE.NAMES = FALSE)",
              sprintf("df <- assign_column(df, %s, src)", target)
            )
          } else {
            step_lines <- c(
              sprintf("src <- as.character(%s)", src_expr),
              "present <- !is.na(src)",
              if (identical(step$find, "")) {
                c(
                  sprintf("repl_bytes <- %dL", nchar(enc2utf8(step$replacement), type = "bytes")),
                  "if (any(present)) {",
                  "  txt <- enc2utf8(src[present])",
                  "  if (any(nchar(txt, type = \"bytes\") + (nchar(txt, type = \"chars\") + 1L) * repl_bytes > 8192L)) stop(\"Find and Replace would produce text longer than 8192 UTF-8 bytes\", call. = FALSE)",
                  sprintf("  src[present] <- gsub(\"\", %s, txt, perl = TRUE)", r_string(gsub("\\", "\\\\", step$replacement, fixed = TRUE))),
                  "}"
                )
              } else {
                sprintf("if (any(present)) src[present] <- gsub(%s, %s, enc2utf8(src[present]), fixed = TRUE)", r_string(step$find), r_string(step$replacement))
              },
              sprintf("df <- assign_column(df, %s, src)", target)
            )
          }
        }
      } else if (identical(kind, "splitTextColumns")) {
        r_add_split_text_helper(script)
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        out_names <- r_character_vector(step$newNames)
        step_lines <- c(
          sprintf("out_names <- %s", out_names),
          "if (any(out_names %in% names(df))) stop(\"Split output names already exist\", call. = FALSE)",
          sprintf("src <- %s", src_expr),
          sprintf("for (i in seq_along(out_names)) df <- assign_column(df, out_names[[i]], split_text_part(src, %s, i - 1L))", r_string(step$delimiter))
        )
      } else if (identical(kind, "sliceRows")) {
        if (simple_direct && !exotic && step$mode %in% c("first", "last") && !is.null(step$count) && is.null(step$percentage)) {
          n_val <- as.integer(step$count)
          if (identical(step$mode, "first")) {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::slice_head(df, n = %dL)", n_val),
              c(sprintf("df <- utils::head(df, %dL)", n_val), "row.names(df) <- NULL")
            )
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::slice_tail(df, n = %dL)", n_val),
              c(sprintf("df <- utils::tail(df, %dL)", n_val), "row.names(df) <- NULL")
            )
          }
        } else {
          r_add_slice_rows_helper(script, library)
          script$add_raw_helper(
            "slice_row_positions",
            r_deparse_helper_lines(
              frame_contract$slice_row_positions,
              "slice_row_positions",
              "Compute first, last, or deterministic random row positions."
            )
          )
          args <- r_string(step$mode)
          if (!is.null(step$count)) args <- c(args, sprintf("count = %.0f", step$count))
          if (!is.null(step$percentage)) args <- c(args, sprintf("percentage = %s", r_number(step$percentage)))
          if (!is.null(step$seed)) args <- c(args, sprintf("seed = %.0f", step$seed))
          if (!is.null(step$stratify)) {
            args <- c(args, sprintf("strata = %s", r_col_expr(step$stratify$name, step$stratify$position, positional)))
          }
          step_lines <- c(
            sprintf("rows <- slice_row_positions(nrow(df), %s)", paste(args, collapse = ", ")),
            "df <- slice_rows(df, rows)"
          )
        }
      } else if (identical(kind, "combineColumns")) {
        if (simple_direct && !exotic && length(step$columns) >= 2L &&
            all(vapply(step$columns, function(c) nzchar(c$name), logical(1L))) && nzchar(step$newName)) {
          col_names <- vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
          delim <- r_string(step$delimiter)
          step_stays_dt <- identical(library, "data.table")
          if (identical(step$nullHandling, "emptyString")) {
            parts_b <- vapply(col_names, function(n) sprintf("ifelse(is.na(df[[%s]]), \"\", as.character(df[[%s]]))", r_string(n), r_string(n)), character(1L))
            parts_n <- vapply(col_names, function(n) sprintf("ifelse(is.na(%s), \"\", as.character(%s))", r_ident(n), r_ident(n)), character(1L))
            expr_b <- sprintf("paste(%s, sep = %s)", paste(parts_b, collapse = ", "), delim)
            expr_n <- sprintf("paste(%s, sep = %s)", paste(parts_n, collapse = ", "), delim)
            step_lines <- r_direct_mutate(step$newName, expr_b, expr_n)
          } else if (identical(step$nullHandling, "propagateNull")) {
            na_b <- paste(vapply(col_names, function(n) sprintf("is.na(df[[%s]])", r_string(n)), character(1L)), collapse = " | ")
            na_n <- paste(vapply(col_names, function(n) sprintf("is.na(%s)", r_ident(n)), character(1L)), collapse = " | ")
            p_b <- sprintf("paste(%s, sep = %s)", paste(vapply(col_names, function(n) sprintf("as.character(df[[%s]])", r_string(n)), character(1L)), collapse = ", "), delim)
            p_n <- sprintf("paste(%s, sep = %s)", paste(vapply(col_names, function(n) sprintf("as.character(%s)", r_ident(n)), character(1L)), collapse = ", "), delim)
            step_lines <- r_direct_mutate(step$newName, sprintf("ifelse(%s, NA_character_, %s)", na_b, p_b), sprintf("ifelse(%s, NA_character_, %s)", na_n, p_n))
          } else {
            r_add_combine_skip_nulls_helper(script)
            list_b <- sprintf("list(%s)", paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", "))
            list_n <- sprintf("list(%s)", paste(vapply(col_names, r_ident, character(1L)), collapse = ", "))
            step_lines <- r_direct_mutate(step$newName, sprintf("combine_skip_nulls(%s, %s)", list_b, delim), sprintf("combine_skip_nulls(%s, %s)", list_n, delim))
          }
        } else {
          r_add_assign_column_helper(script, library)
          script$add_raw_helper(
            "combine_text",
            r_deparse_helper_lines(
              frame_contract$combine_text_values,
              "combine_text",
              "Join text columns with an explicit missing-value rule."
            )
          )
          source_list <- sprintf(
            "list(%s)",
            paste(
              vapply(step$columns, function(column) r_col_expr(column$name, column$position, positional), character(1L)),
              collapse = ", "
            )
          )
          step_lines <- c(
            sprintf(
              "if (%s %%in%% names(df)) stop(\"Combine output name already exists\", call. = FALSE)",
              r_string(step$newName)
            ),
            sprintf("values <- combine_text(%s, %s, %s)", source_list, r_string(step$delimiter), r_string(step$nullHandling)),
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "extractRegexGroup")) {
        r_add_assign_column_helper(script, library)
        script$add_helper(
          "extract_regex_group",
          "Extract a PCRE capture group from each non-missing text value.",
          c(
            "extract_regex_group <- function(x, pattern, participation, group) {",
            "  src <- as.character(x)",
            "  out <- rep.int(NA_character_, length(src))",
            "  present <- which(!is.na(src))",
            "  if (length(present) == 0L) return(out)",
            "  txt <- enc2utf8(src[present])",
            "  m <- regexpr(pattern, txt, perl = TRUE, useBytes = FALSE)",
            "  starts <- cbind(as.integer(m), attr(m, \"capture.start\", exact = TRUE))",
            "  lens <- cbind(as.integer(attr(m, \"match.length\", exact = TRUE)), attr(m, \"capture.length\", exact = TRUE))",
            "  found <- starts[, 1L] != -1L",
            "  if (!identical(participation, pattern) && any(found)) {",
            "    cand <- which(found)",
            "    full <- substring(txt[cand], starts[cand, 1L], starts[cand, 1L] + lens[cand, 1L] - 1L)",
            "    found[cand[as.integer(regexpr(paste0(\"^(?:\", participation, \")\\\\z\"), full, perl = TRUE, useBytes = FALSE)) == -1L]] <- FALSE",
            "  }",
            "  sel <- group + 1L",
            "  if (sel <= ncol(starts)) {",
            "    chosen <- which(found & starts[, sel] >= 0L)",
            "    out[present[chosen]] <- substring(txt[chosen], starts[chosen, sel], starts[chosen, sel] + lens[chosen, sel] - 1L)",
            "  }",
            "  out",
            "}"
          )
        )
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        step_lines <- c(
          sprintf("if (%s %%in%% names(df)) stop(\"Regex output name already exists\", call. = FALSE)", r_string(step$newName)),
          sprintf("df <- assign_column(df, %s, extract_regex_group(%s, %s, %s, %dL))",
            r_string(step$newName), src_expr, r_string(step$pattern), r_string(step$participationPattern), as.integer(step$group))
        )
      } else if (kind %in% c("roundNumber", "floorNumber", "ceilNumber")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        is_simple_round <- simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name) &&
          !identical(step$semanticKind, "integer64") &&
          (!identical(kind, "roundNumber") || (step$decimals >= -22 && !identical(step$semanticKind, "integer")))
        if (is_simple_round) {
          expr_base <- if (identical(kind, "roundNumber")) {
            sprintf("round(df[[%s]], digits = %.0f)", r_string(step$oldName), step$decimals)
          } else if (identical(kind, "floorNumber")) {
            sprintf("floor(df[[%s]])", r_string(step$oldName))
          } else {
            sprintf("ceiling(df[[%s]])", r_string(step$oldName))
          }
          expr_nse <- if (identical(kind, "roundNumber")) {
            sprintf("round(%s, digits = %.0f)", r_ident(step$oldName), step$decimals)
          } else if (identical(kind, "floorNumber")) {
            sprintf("floor(%s)", r_ident(step$oldName))
          } else {
            sprintf("ceiling(%s)", r_ident(step$oldName))
          }
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(target_name, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          if (identical(kind, "roundNumber")) {
            if (step$decimals < -22) {
              for (nm in names(frame_contract$round_coarse_helpers)) {
                script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$round_coarse_helpers[[nm]], nm, paste0("Coarse decimal rounding helper: ", nm, ".")))
              }
              if (identical(step$semanticKind, "integer64") || identical(step$semanticKind, "integer")) {
                ri64 <- r_sanitize_identifier_lines(r_strip_two_spaces(round_integer64_code_helper_lines()))
                script$add_raw_helper("round_integer64", c("# Round integer64 values to negative decimal places using round-half-to-even.", ri64))
                val_expr <- sprintf("if (inherits(%s, \"integer64\")) round_integer64(%s, %.0f) else round_coarse(as.double(%s), %.0f)", src_expr, src_expr, step$decimals, src_expr, step$decimals)
              } else {
                val_expr <- sprintf("round_coarse(%s, %.0f)", src_expr, step$decimals)
              }
            } else if (identical(step$semanticKind, "integer64") || identical(step$semanticKind, "integer")) {
              ri64 <- r_sanitize_identifier_lines(r_strip_two_spaces(round_integer64_code_helper_lines()))
              script$add_raw_helper("round_integer64", c("# Round integer64 values to negative decimal places using round-half-to-even.", ri64))
              val_expr <- sprintf("if (inherits(%s, \"integer64\")) round_integer64(%s, %.0f) else round(%s, digits = %.0f)", src_expr, src_expr, step$decimals, src_expr, step$decimals)
            } else {
              val_expr <- sprintf("round(%s, digits = %.0f)", src_expr, step$decimals)
            }
          } else if (identical(kind, "floorNumber")) {
            val_expr <- sprintf("if (inherits(%s, \"integer64\")) %s else floor(%s)", src_expr, src_expr, src_expr)
          } else {
            val_expr <- sprintf("if (inherits(%s, \"integer64\")) %s else ceiling(%s)", src_expr, src_expr, src_expr)
          }
          step_lines <- c(
            sprintf("values <- %s", val_expr),
            "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
            sprintf("df <- assign_column(df, %s, values)", target)
          )
        }
      } else if (identical(kind, "minMaxScale")) {
        r_add_assign_column_helper(script, library)
        mm <- r_sanitize_identifier_lines(r_strip_two_spaces(min_max_scale_code_helper_lines(identical(step$semanticKind, "integer64"))))
        script$add_raw_helper("min_max_scale", c("# Rescale numeric values linearly to the [0, 1] range.", mm))
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, min_max_scale(%s))", target, src_expr)
      } else if (identical(kind, "windowFunction")) {
        r_add_assign_column_helper(script, library)
        win_cols <- c(
          step$partitionBy,
          step$orderBy,
          if (is.null(step$column)) list() else list(step$column)
        )
        win_exotic <- any(vapply(win_cols, function(col) {
          sk <- col$semanticsKind
          is.character(sk) && length(sk) == 1L && sk %in% c("integer64", "clock_datetime")
        }, logical(1L)))
        if (win_exotic || isTRUE(script$window_exotic)) {
          script$window_exotic <- TRUE
          script$helpers[["window_function_values"]] <- NULL
          script$add_raw_helper(
            "window_function_values",
            r_deparse_helper_lines(
              frame_contract$window_function_values,
              "window_function_values",
              "Compute partitioned, ordered window values without changing row order."
            )
          )
        } else {
          r_add_window_function_helper(
            script,
            step$functionName,
            has_partition = length(step$partitionBy) > 0L,
            has_order = length(step$orderBy) > 0L
          )
        }
        partition_arg <- if (length(step$partitionBy) == 0L) {
          "list()"
        } else {
          sprintf(
            "list(%s)",
            paste(
              vapply(step$partitionBy, function(column) {
                r_col_expr(column$name, column$position, positional)
              }, character(1L), USE.NAMES = FALSE),
              collapse = ", "
            )
          )
        }
        order_arg <- if (length(step$orderBy) == 0L) {
          "list()"
        } else {
          sprintf(
            "list(%s)",
            paste(
              vapply(step$orderBy, function(rule) {
                r_col_expr(rule$name, rule$position, positional)
              }, character(1L), USE.NAMES = FALSE),
              collapse = ", "
            )
          )
        }
        directions_arg <- r_bound_value(vapply(
          step$orderBy, `[[`, character(1L), "direction", USE.NAMES = FALSE
        ))
        nulls_arg <- r_bound_value(vapply(
          step$orderBy, `[[`, character(1L), "nulls", USE.NAMES = FALSE
        ))
        value_arg <- if (is.null(step$column)) {
          "NULL"
        } else {
          r_col_expr(step$column$name, step$column$position, positional)
        }
        offset_arg <- sprintf("%dL", as.integer(step$offset))
        window_arg <- if (is.null(step$window)) "NULL" else sprintf("%dL", as.integer(step$window))
        step_lines <- c(
          sprintf(
            "if (%s %%in%% names(df)) stop(\"Window function output name already exists\", call. = FALSE)",
            r_string(step$newName)
          ),
          sprintf(
            "values <- window_function_values(%s, nrow(df), %s, %s, %s, %s, %s, %s, %s)",
            r_string(step$functionName),
            partition_arg,
            order_arg,
            directions_arg,
            nulls_arg,
            value_arg,
            offset_arg,
            window_arg
          ),
          sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
        )
      } else if (identical(kind, "denseRank")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName) &&
            !identical(step$semanticKind, "integer64") && !identical(step$semanticKind, "clock_datetime")) {
          is_desc <- identical(step$direction, "desc")
          expr_base <- sprintf(
            "match(df[[%s]], sort(unique(df[[%s]][!is.na(df[[%s]])]), decreasing = %s))",
            r_string(step$oldName), r_string(step$oldName), r_string(step$oldName), if (is_desc) "TRUE" else "FALSE"
          )
          expr_nse <- switch(
            library,
            dplyr = if (is_desc) sprintf("dplyr::dense_rank(dplyr::desc(%s))", r_ident(step$oldName)) else sprintf("dplyr::dense_rank(%s)", r_ident(step$oldName)),
            data.table = sprintf("data.table::frank(%s%s, ties.method = \"dense\", na.last = \"keep\")", if (is_desc) "-" else "", r_ident(step$oldName)),
            sprintf("match(%s, sort(unique(%s[!is.na(%s)]), decreasing = %s))", r_ident(step$oldName), r_ident(step$oldName), r_ident(step$oldName), if (is_desc) "TRUE" else "FALSE")
          )
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          script$add_raw_helper("dense_rank_values", r_deparse_helper_lines(frame_contract$dense_rank_values, "dense_rank_values", "Compute dense 1-based integer ranks with missing values preserved."))
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, dense_rank_values(%s, %s))", r_string(step$newName), src_expr, r_string(step$direction))
        }
      } else if (identical(kind, "binColumn")) {
        r_add_assign_column_helper(script, library)
        r_add_bin_column_helper(script, step$method)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        call_args <- if (identical(step$method, "equalWidth")) {
          sprintf("bin_count = %dL", as.integer(step$binCount))
        } else if (identical(step$method, "quantile")) {
          sprintf("quantile = %s", r_string(step$quantile))
        } else {
          thresholds <- vapply(step$thresholds, function(value) r_number(as.double(value)), character(1L), USE.NAMES = FALSE)
          sprintf("thresholds = c(%s)", paste(thresholds, collapse = ", "))
        }
        step_lines <- c(
          sprintf(
            "if (%s %%in%% names(df)) stop(\"Bin values output name already exists\", call. = FALSE)",
            r_string(step$newName)
          ),
          sprintf(
            "values <- bin_column_values(%s, %s, %s)",
            src_expr,
            r_string(step$method),
            call_args
          ),
          "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
          sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
        )
      } else if (identical(kind, "formatDatetime")) {
        if (needs_clock || identical(step$semanticKind, "clock_datetime")) add_clock_helpers()
        r_add_format_datetime_helper(script, has_clock = needs_clock || identical(step$semanticKind, "clock_datetime"))
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, format_datetime_values(%s, %s))", target, src_expr, r_string(step$format))
      } else if (kind %in% c("extractDatetimePart", "truncateDatetime", "dateAdd", "convertTimezone")) {
        if (identical(kind, "extractDatetimePart") && simple_direct && !exotic &&
            !identical(step$semanticKind, "clock_datetime") && nzchar(step$oldName) &&
            nzchar(if (isTRUE(step$inPlace)) step$oldName else step$newName)) {
          r_add_datetime_part_helper(script, step$part)
          target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
          call_b <- if (isTRUE(script$dt_multi_part)) {
            sprintf("extract_datetime_part(df[[%s]], %s)", r_string(step$oldName), r_string(step$part))
          } else {
            sprintf("extract_datetime_part(df[[%s]])", r_string(step$oldName))
          }
          call_n <- if (isTRUE(script$dt_multi_part)) {
            sprintf("extract_datetime_part(%s, %s)", r_ident(step$oldName), r_string(step$part))
          } else {
            sprintf("extract_datetime_part(%s)", r_ident(step$oldName))
          }
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(target_name, call_b, call_n)
        } else {
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) {
          if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
        } else {
          r_string(step$newName)
        }
        output_label <- switch(
          kind,
          extractDatetimePart = "Extract datetime part",
          truncateDatetime = "Truncate datetime",
          dateAdd = "Add to date",
          convertTimezone = "Convert timezone"
        )
        if (identical(kind, "extractDatetimePart")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("datetime_part_clock_values")
            value_expression <- sprintf("datetime_part_clock_values(%s, %s)", src_expr, r_string(step$part))
          } else {
            r_add_datetime_part_helper(script, step$part)
            value_expression <- if (isTRUE(script$dt_multi_part)) {
              sprintf("extract_datetime_part(%s, %s)", src_expr, r_string(step$part))
            } else {
              sprintf("extract_datetime_part(%s)", src_expr)
            }
          }
        } else if (identical(kind, "truncateDatetime")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("truncate_datetime_clock_values")
            value_expression <- sprintf("truncate_datetime_clock_values(%s, %s)", src_expr, r_string(step$part))
          } else {
            r_add_truncate_datetime_helper(script)
            value_expression <- sprintf("truncate_datetime(%s, %s)", src_expr, r_string(step$part))
          }
        } else if (identical(kind, "dateAdd")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("datetime_add_clock_values")
            value_expression <- sprintf(
              "datetime_add_clock_values(%s, %.0f, %s)",
              src_expr,
              as.double(step$amount),
              r_string(step$unit)
            )
          } else {
            r_add_date_add_helper(script)
            value_expression <- sprintf(
              "date_add_values(%s, %.0f, %s)",
              src_expr,
              as.double(step$amount),
              r_string(step$unit)
            )
          }
        } else {
          add_datetime_helpers("convert_timezone_values")
          value_expression <- sprintf(
            "convert_timezone_values(%s, %s)",
            src_expr,
            r_string(step$targetTimezone)
          )
        }
        step_lines <- character()
        if (!isTRUE(step$inPlace)) {
          step_lines <- c(
            step_lines,
            sprintf(
              "if (%s %%in%% names(df)) stop(%s, call. = FALSE)",
              r_string(step$newName),
              r_string(sprintf("%s output name already exists", output_label))
            )
          )
        }
        step_lines <- c(
          step_lines,
          sprintf("df <- assign_column(df, %s, %s)", target, value_expression)
        )
        }
      } else if (identical(kind, "dateDiff")) {
        if (simple_direct && !exotic && step$unit %in% c("day", "days", "hour", "hours", "minute", "minutes", "second", "seconds") &&
            nzchar(step$startName) && nzchar(step$endName) && nzchar(step$newName)) {
          unit_arg <- switch(step$unit, second = "secs", seconds = "secs", minute = "mins", minutes = "mins", hour = "hours", hours = "hours", "days")
          expr_base <- sprintf("as.double(difftime(df[[%s]], df[[%s]], units = %s))", r_string(step$endName), r_string(step$startName), r_string(unit_arg))
          expr_nse <- sprintf("as.double(difftime(%s, %s, units = %s))", r_ident(step$endName), r_ident(step$startName), r_string(unit_arg))
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          add_datetime_helpers("datetime_diff_values")
          start_expr <- r_col_expr(step$startName, step$startPosition, positional)
          end_expr <- r_col_expr(step$endName, step$endPosition, positional)
          step_lines <- c(
            sprintf(
              "if (%s %%in%% names(df)) stop(\"Date difference output name already exists\", call. = FALSE)",
              r_string(step$newName)
            ),
            sprintf(
              "values <- datetime_diff_values(%s, %s, %s)",
              start_expr,
              end_expr,
              r_string(step$unit)
            ),
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "fillMissingValues")) {
        rk <- step$replacement$kind
        rv <- step$replacement$value
        can_direct_fill <- simple_direct && !exotic && nzchar(step$oldName) &&
          rk %in% c("integer", "float", "boolean", "string", "date") &&
          (!identical(rk, "integer") || {
            rv_s <- as.character(rv)
            rv_i <- suppressWarnings(as.integer(rv_s))
            !is.na(rv_i) && identical(as.character(rv_i), rv_s) && identical(step$semanticKind, "integer")
          }) &&
          (!identical(rk, "string") || identical(step$semanticKind, "character"))
        if (can_direct_fill) {
          lit <- if (identical(rk, "integer")) sprintf("%sL", as.character(rv)) else if (identical(rk, "float")) r_number(as.double(rv)) else if (identical(rk, "boolean")) { if (isTRUE(rv)) "TRUE" else "FALSE" } else if (identical(rk, "date")) sprintf("as.Date(%s)", r_string(rv)) else r_string(rv)
          na_cond_base <- if (identical(rk, "float")) sprintf("is.na(df[[%s]]) | is.nan(df[[%s]])", r_string(step$oldName), r_string(step$oldName)) else sprintf("is.na(df[[%s]])", r_string(step$oldName))
          na_cond_nse <- if (identical(rk, "float")) sprintf("is.na(%s) | is.nan(%s)", r_ident(step$oldName), r_ident(step$oldName)) else sprintf("is.na(%s)", r_ident(step$oldName))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df[%s, %s := %s]", na_cond_nse, r_ident(step$oldName), lit))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::mutate(df, %s = replace(%s, %s, %s))", r_ident(step$oldName), r_ident(step$oldName), na_cond_nse, lit),
              collapse = sprintf("df <- collapse::fmutate(df, %s = replace(%s, %s, %s))", r_ident(step$oldName), r_ident(step$oldName), na_cond_nse, lit),
              sprintf("df[[%s]][%s] <- %s", r_string(step$oldName), na_cond_base, lit)
            )
          }
        } else {
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
        if (!exotic && step$replacement$kind %in% c("integer", "float", "boolean", "string", "date", "datetime")) {
          rk <- step$replacement$kind
          rv <- step$replacement$value
          if (identical(rk, "integer")) {
            rv_str <- as.character(rv)
            rv_int <- suppressWarnings(as.integer(rv_str))
            fits_int32 <- !is.na(rv_int) && identical(as.character(rv_int), rv_str)
            int_assign <- if (fits_int32) {
              sprintf("values[is.na(values)] <- %sL", rv_str)
            } else {
              sprintf("values <- bit64::as.integer64(values); values[bit64::is.na.integer64(values)] <- bit64::as.integer64(%s)", r_string(rv_str))
            }
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("if (inherits(values, \"integer64\")) values[bit64::is.na.integer64(values)] <- bit64::as.integer64(%s) else if (is.integer(values)) { %s } else values[is.na(values) | is.nan(values)] <- %s", r_string(rv_str), int_assign, r_number(as.double(rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "float")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values) | is.nan(values)] <- %s", r_number(as.double(rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "boolean")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values)] <- %s", if (isTRUE(rv)) "TRUE" else "FALSE"),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "string")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("if (anyNA(values)) { if (is.factor(values)) { lv <- %s; if (!(lv %%in%% levels(values))) levels(values) <- c(levels(values), lv) }; values[is.na(values)] <- %s }", r_string(rv), r_string(rv)),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "date")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values)] <- as.Date(%s)", r_string(rv)),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              "tz <- attr(values, \"tzone\", exact = TRUE)",
              "if (is.null(tz) || !nzchar(tz[[1L]])) tz <- \"UTC\"",
              sprintf("values[is.na(values)] <- as.POSIXct(%s, format = \"%%Y-%%m-%%dT%%H:%%M:%%OS\", tz = tz[[1L]])", r_string(sub("Z$", "", rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          }
        } else {
          # Complex fill strategy (statistics, fallback, directional, linearInterpolation, groupedStatistic, clock/difftime)
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          script$add_raw_helper("safe_float_midpoint", r_deparse_helper_lines(frame_contract$safe_float_midpoint, "safe_float_midpoint", "Compute an overflow-safe midpoint of two finite doubles."))
          if (identical(step$replacement$kind, "mean") || (identical(step$replacement$kind, "groupedStatistic") && identical(step$replacement$statistic, "mean"))) {
            for (nm in names(frame_contract$exact_mean_helpers)) {
              script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$exact_mean_helpers[[nm]], nm, paste0("Exact floating-point mean helper: ", nm, ".")))
            }
          }
          fh <- r_sanitize_identifier_lines(r_strip_two_spaces(fill_missing_code_helper_lines(step$replacement$kind, frame_contract$fill_directional_values, frame_contract$interpolate_subnormal_units)))
          script$add_raw_helper(paste0("fill_helpers_", step$replacement$kind), c(sprintf("# Missing-value fill helpers for %s.", step$replacement$kind), fh))
          if (identical(step$replacement$kind, "linearInterpolation")) {
            coord <- step$interpolationCoordinate
            step_lines <- c(
              sprintf(
                "filled <- fill_linear(%s, %s, %s)",
                src_expr, r_col_expr(coord$name, coord$position, positional),
                if (is.null(step$replacement$maxGap)) "NULL" else sprintf("%dL", step$replacement$maxGap)
              ),
              "if (!inherits(df, \"tbl_df\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "fallbackColumns")) {
            fb_exprs <- vapply(step$fallbackColumns, function(fb) r_col_expr(fb$oldName, fb$position, positional), character(1L))
            fb_kinds <- r_character_vector(vapply(step$fallbackColumns, `[[`, character(1L), "semanticKind"))
            step_lines <- c(
              sprintf(
                "filled <- fill_from_columns(%s, %s, list(%s), %s, %dL)",
                src_expr, r_string(step$semanticKind), paste(fb_exprs, collapse = ", "), fb_kinds, maximum_factor_levels
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "directional")) {
            r_add_sort_order_helper(script, library, r_sort_rules_simple(step$orderBy))
            step_lines <- "rows <- seq_len(nrow(df))"
            for (rule in rev(step$orderBy)) {
              step_lines <- c(step_lines, sprintf(
                "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
                r_col_expr(rule$name, rule$position, positional),
                if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
                if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
              ))
            }
            step_lines <- c(
              step_lines,
              sprintf(
                "filled <- fill_directional(%s, rows, %s, %s)",
                src_expr, r_string(step$replacement$direction),
                if (is.null(step$replacement$maxGap)) "NULL" else sprintf("%dL", step$replacement$maxGap)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "groupedStatistic")) {
            r_add_sort_order_helper(script, library, r_sort_rules_simple(step$groupKeys))
            gk_exprs <- vapply(step$groupKeys, function(k) r_col_expr(k$name, k$position, positional), character(1L))
            step_lines <- "rows <- seq_len(nrow(df))"
            if (identical(library, "base")) {
              for (rule in rev(step$groupKeys)) {
                step_lines <- c(step_lines, sprintf("rows <- sort_order(%s, rows, decreasing = FALSE, nulls_first = FALSE)", r_col_expr(rule$name, rule$position, positional)))
              }
            }
            step_lines <- c(
              step_lines,
              sprintf(
                "filled <- fill_grouped(%s, rows, list(%s), %s, %s)",
                src_expr, paste(gk_exprs, collapse = ", "), r_string(step$semanticKind), r_string(step$replacement$statistic)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              "tz <- attr(values, \"tzone\", exact = TRUE)",
              "if (is.null(tz) || !nzchar(tz[[1L]])) tz <- \"UTC\"",
              sprintf("filled <- fill_values(values, %s, %s, tz[[1L]])",
                r_string(step$semanticKind), r_fill_replacement(step$replacement, step$semanticKind)),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          }
        }
        }
      } else if (identical(kind, "groupBy")) {
        if (!exotic && !positional) {
          keep_dt_after <- simple_direct && identical(library, "data.table")
          step_lines <- r_compile_group_by_step(step, library, source_flavor = source_flavor, dt_active = dt_active, keep_dt = keep_dt_after)
          if (keep_dt_after && any(grepl("data\\.table::as\\.data\\.table|^df <- df\\[,", step_lines, perl = TRUE))) {
            dt_active <- TRUE
            step_stays_dt <- TRUE
          }
        } else {
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          script$add_raw_helper("safe_float_midpoint", r_deparse_helper_lines(frame_contract$safe_float_midpoint, "safe_float_midpoint", "Compute an overflow-safe midpoint of two finite doubles."))
          for (nm in names(frame_contract$exact_mean_helpers)) {
            script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$exact_mean_helpers[[nm]], nm, paste0("Exact floating-point mean helper: ", nm, ".")))
          }
          for (nm in names(frame_contract$integer_sum_helpers)) {
            script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$integer_sum_helpers[[nm]], nm, paste0("Exact integer aggregation helper: ", nm, ".")))
          }
          script$add_helper("abort", "Raise an error when an exact aggregation overflows.", "abort <- function(code, message) stop(message, call. = FALSE)")
          gb <- r_sanitize_identifier_lines(r_strip_two_spaces(group_by_code_helper_lines()))
          script$add_raw_helper("group_by", c("# Group rows and compute exact per-group aggregations.", gb))
          key_specs <- vapply(step$keys, r_group_spec, character(1L))
          agg_specs <- vapply(step$aggregations, r_group_spec, character(1L), aggregation = TRUE)
          step_lines <- sprintf("df <- group_by(df, list(%s), list(%s))", paste(key_specs, collapse = ", "), paste(agg_specs, collapse = ", "))
        }
      } else if (identical(kind, "oneHotEncode")) {
        if (!exotic && !positional) {
          r_add_one_hot_helper(script)
          cols <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          step_lines <- sprintf("df <- one_hot_encode(df, %s, sep = %s, drop_original = %s)",
            cols, r_string(step$prefixSeparator), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE")
        } else {
          add_storage_length()
          add_lib_helpers()
          if (any(vapply(step$columns, function(c) identical(c$semanticsKind, "integer64"), logical(1L)))) {
            script$add_helper("integer64_is_na", "Look up bit64's native missing-value routine for integer64 encoding.", c(
              "integer64_is_na <- get(\"C_isna_integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)",
              "integer64_as_character <- get(\"C_as_character_integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)"
            ))
          }
          ch <- r_sanitize_identifier_lines(r_strip_two_spaces(categorical_code_helper_lines()))
          script$add_raw_helper("categorical_encode", c("# Encode categorical columns into binary indicator columns.", ch))
          specs <- paste(vapply(step$columns, r_categorical_spec, character(1L)), collapse = ", ")
          step_lines <- c(
            "if (!exists(\"cat_ids\", inherits = FALSE)) cat_ids <- sprintf(\"r:c:%d\", seq_len(ncol(df)) - 1L)",
            sprintf("cat_res <- categorical_encode(df, \"oneHotEncode\", list(%s), %s, NULL, NULL, %s, %dL, %dL, %dL, %dL, %dL, %dL, %dL, cat_ids, %s)",
              specs, r_string(step$prefixSeparator), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE",
              maximum_columns, maximum_name_bytes, maximum_text_bytes, maximum_payload_bytes,
              character_vector_slot_bytes, metadata_base_bytes, column_fixed_bytes, r_string(step$id)),
            "df <- cat_res$value",
            "cat_ids <- cat_res$outputIds"
          )
        }
      } else if (identical(kind, "multiLabelBinarize")) {
        if (!exotic && !positional) {
          r_add_multi_label_helper(script)
          col_nm <- step$columns[[1L]]$name
          step_lines <- sprintf("df <- multi_label_binarize(df, %s, %s, %s, drop_original = %s)",
            r_string(col_nm), r_string(step$delimiter), r_string(step$prefix), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE")
        } else {
          add_storage_length()
          add_lib_helpers()
          ch <- r_sanitize_identifier_lines(r_strip_two_spaces(categorical_code_helper_lines()))
          script$add_raw_helper("categorical_encode", c("# Encode delimited multi-label columns into binary indicator columns.", ch))
          specs <- paste(vapply(step$columns, r_categorical_spec, character(1L)), collapse = ", ")
          step_lines <- c(
            "if (!exists(\"cat_ids\", inherits = FALSE)) cat_ids <- sprintf(\"r:c:%d\", seq_len(ncol(df)) - 1L)",
            sprintf("cat_res <- categorical_encode(df, \"multiLabelBinarize\", list(%s), NULL, %s, %s, %s, %dL, %dL, %dL, %dL, %dL, %dL, %dL, cat_ids, %s)",
              specs, r_string(step$delimiter), r_string(step$prefix), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE",
              maximum_columns, maximum_name_bytes, maximum_text_bytes, maximum_payload_bytes,
              character_vector_slot_bytes, metadata_base_bytes, column_fixed_bytes, r_string(step$id)),
            "df <- cat_res$value",
            "cat_ids <- cat_res$outputIds"
          )
        }
      } else if (identical(kind, "pivotLonger")) {
        r_add_pivot_longer_helper(script, library)
        target_cols <- if (positional) {
          sprintf("c(%s)", paste(sprintf("%dL", step$positions), collapse = ", "))
        } else {
          r_character_vector(step$selectedNames)
        }
        step_lines <- sprintf("df <- pivot_longer_columns(df, %s, %s, %s)",
          target_cols, r_string(step$labelName), r_string(step$valueName))
      } else if (identical(kind, "pivotWider")) {
        r_add_select_columns_helper(script, library)
        r_add_slice_rows_helper(script, library)
        r_add_assign_column_helper(script, library)
        script$add_helper(
          "pivot_wider_columns",
          "Pivot unique identifier-and-key rows into declared output columns.",
          c(
            "pivot_wider_columns <- function(df, names_col, values_col, keys, out_names) {",
            "  names_pos <- if (is.numeric(names_col)) names_col else match(names_col, names(df))",
            "  values_pos <- if (is.numeric(values_col)) values_col else match(values_col, names(df))",
            "  retained <- setdiff(seq_len(ncol(df)), c(names_pos, values_pos))",
            "  if (any(tolower(out_names) %in% tolower(names(df)[retained])) || anyDuplicated(tolower(out_names))) stop(\"Pivot wider output names collide\", call. = FALSE)",
            "  nm_vals <- as.character(df[[names_pos]])",
            "  if (anyNA(nm_vals) || any(!nm_vals %in% keys)) stop(\"Every Pivot wider names-from value must match one declared output key\", call. = FALSE)",
            "  id_vals <- lapply(retained, function(p) { v <- df[[p]]; if (is.double(v) && !is.object(v)) v[is.nan(v)] <- NA_real_; v })",
            "  if (length(retained) == 0L) {",
            "    groups <- if (nrow(df) == 0L) integer() else rep.int(1L, nrow(df))",
            "  } else {",
            "    id_dt <- data.table::as.data.table(lapply(id_vals, function(v) if (inherits(v, \"clock_time_point\")) as.integer(vctrs::vec_group_id(v)) else v))",
            "    id_names <- paste0(\"id_\", seq_along(retained))",
            "    data.table::setnames(id_dt, id_names)",
            "    id_dt[, (\".grp\") := .GRP, by = id_names]",
            "    groups <- id_dt[[\".grp\"]]",
            "  }",
            "  first_rows <- which(!duplicated(groups))",
            "  ord <- match(nm_vals, keys)",
            "  if (anyDuplicated(paste0(groups, \":\", ord))) stop(\"Pivot wider found duplicate identifier-and-key rows\", call. = FALSE)",
            "  src <- df[[values_pos]]",
            "  is_clk <- inherits(src, \"clock_time_point\")",
            "  out_vals <- lapply(seq_along(keys), function(k) {",
            "    col <- if (is_clk) vctrs::vec_slice(src, rep.int(NA_integer_, length(first_rows))) else src[rep.int(NA_integer_, length(first_rows))]",
            "    hit <- which(ord == k)",
            "    if (length(hit) > 0L) {",
            "      if (is_clk) col <- vctrs::vec_assign(col, groups[hit], vctrs::vec_slice(src, hit)) else col[groups[hit]] <- src[hit]",
            "    }",
            "    if (!is_clk) col <- unname(col)",
            "    col",
            "  })",
            "  out <- slice_rows(select_columns(df, retained), first_rows)",
            "  for (i in seq_along(retained)) {",
            "    v <- out[[i]]",
            "    if (is.double(v) && !is.object(v) && any(is.nan(v))) {",
            "      v[is.nan(v)] <- NA_real_",
            "      if (inherits(out, \"data.table\")) data.table::set(out, j = i, value = v) else out[[i]] <- v",
            "    }",
            "  }",
            "  if (inherits(out, \"data.table\")) data.table::setkeyv(out, NULL)",
            "  for (i in seq_along(out_names)) out <- assign_column(out, out_names[[i]], out_vals[[i]])",
            "  rn_out <- if (nrow(out) == 0L) integer() else c(NA_integer_, -as.integer(nrow(out)))",
            "  if (inherits(out, \"data.table\")) data.table::setattr(out, \"row.names\", rn_out) else attr(out, \"row.names\") <- rn_out",
            "  out",
            "}"
          )
        )
        n_arg <- if (positional) sprintf("%dL", step$namesFrom$position) else r_string(step$namesFrom$name)
        v_arg <- if (positional) sprintf("%dL", step$valuesFrom$position) else r_string(step$valuesFrom$name)
        step_lines <- sprintf("df <- pivot_wider_columns(df, %s, %s, %s, %s)",
          n_arg, v_arg, r_character_vector(step$outputKeys), r_character_vector(step$outputNames))
      } else if (identical(kind, "replaceMatches")) {
        r_add_assign_column_helper(script, library)
        all_text <- !is.null(step$semanticKinds) && all(step$semanticKinds %in% c("character", "factor"))
        if (all_text) {
          r_add_replace_text_matches_helper(script)
          for (i in seq_along(step$positions)) {
            nm <- step$names[[i]]
            pos <- step$positions[[i]]
            src_expr <- r_col_expr(nm, pos, positional)
            target <- if (positional) sprintf("%dL", pos) else r_string(nm)
            step_lines <- c(
              step_lines,
              sprintf(
                "replaced <- replace_text_matches(%s, %s, %s, %s, %s, %s)",
                src_expr, r_string(step$find),
                if (isTRUE(step$matchCase)) "TRUE" else "FALSE", r_string(step$replacement),
                if (isTRUE(step$wholeCell)) "TRUE" else "FALSE",
                if (is.null(step$row)) "NULL" else sprintf("%.0f", step$row)
              ),
              if (!identical(library, "base")) "if (!inherits(df, \"tbl_df\")) replaced <- unname(replaced)",
              sprintf("df <- assign_column(df, %s, replaced)", target)
            )
          }
        } else {
          if (needs_clock) add_clock_helpers()
          helpers <- frame_contract$replace_matches_helpers
          rm_lines <- character()
          for (nm in names(helpers)) {
            rm_lines <- c(rm_lines, sprintf("%s <-", nm), deparse(helpers[[nm]], width.cutoff = 500L))
          }
          script$add_raw_helper("replace_helpers", c("# Replace matching text or formatted scalar values across columns.", rm_lines))
          for (i in seq_along(step$positions)) {
            nm <- step$names[[i]]
            pos <- step$positions[[i]]
            src_expr <- r_col_expr(nm, pos, positional)
            target <- if (positional) sprintf("%dL", pos) else r_string(nm)
            step_lines <- c(
              step_lines,
              sprintf(
                "replaced <- replace_matches_values(%s, %s, %s, %s, %s, %s, %s)",
                src_expr, r_string(nm), r_string(step$find),
                if (isTRUE(step$matchCase)) "TRUE" else "FALSE", r_string(step$replacement),
                if (isTRUE(step$wholeCell)) "TRUE" else "FALSE",
                if (is.null(step$row)) "NULL" else sprintf("%.0f", step$row)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(replaced, \"clock_time_point\")) replaced <- unname(replaced)",
              sprintf("df <- assign_column(df, %s, replaced)", target)
            )
          }
        }
      } else if (identical(kind, "castColumn")) {
        if (simple_direct && !exotic && !needs_full_cast && nzchar(step$oldName) &&
            all(cast_targets %in% c("integer", "double", "float", "logical", "boolean", "string", "character"))) {
          step_stays_dt <- identical(library, "data.table")
          ref_b <- sprintf("df[[%s]]", r_string(step$oldName))
          ref_n <- r_ident(step$oldName)
          if (step$dtype %in% c("string", "character")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.character(%s)", ref_b), sprintf("as.character(%s)", ref_n))
          } else if (step$dtype %in% c("float", "double") && step$semanticKind %in% c("integer", "double", "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.double(%s)", ref_b), sprintf("as.double(%s)", ref_n))
          } else if (identical(step$dtype, "integer") && step$semanticKind %in% c("integer", "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.integer(%s)", ref_b), sprintf("as.integer(%s)", ref_n))
          } else if (step$dtype %in% c("boolean", "logical") && identical(step$semanticKind, "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.logical(%s)", ref_b), sprintf("as.logical(%s)", ref_n))
          } else {
            r_add_compact_cast_helper(script, cast_targets)
            step_lines <- r_direct_mutate(
              step$oldName,
              sprintf("cast_values(%s, %s)", ref_b, r_string(step$dtype)),
              sprintf("cast_values(%s, %s)", ref_n, r_string(step$dtype))
            )
          }
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
          if (!positional && !needs_full_cast && all(cast_targets %in% c("integer", "double", "float", "logical", "boolean", "string", "character"))) {
            r_add_compact_cast_helper(script, cast_targets)
            step_lines <- sprintf("df <- assign_column(df, %s, cast_values(%s, %s))", target, src_expr, r_string(step$dtype))
          } else {
            if (needs_clock) add_clock_helpers()
            if (!is.null(step$inputFormat)) {
              script$add_raw_helper("cast_fixed_date_text", r_deparse_helper_lines(frame_contract$cast_fixed_date_text, "cast_fixed_date_text", "Parse date text with an explicit strftime format."))
            }
            ch <- r_sanitize_identifier_lines(r_strip_two_spaces(cast_code_helper_lines(frame_contract)))
            script$add_raw_helper("cast_values", c("# Convert a column to the requested target type.", ch))
            fmt_arg <- if (is.null(step$inputFormat)) "" else paste0(", ", r_string(step$inputFormat))
            step_lines <- sprintf("df <- assign_column(df, %s, cast_values(%s, %s%s))", target, src_expr, r_string(step$dtype), fmt_arg)
          }
        }
      } else if (identical(kind, "lookupColumns")) {
        has_i64_key <- !is.null(step$keyKinds) && any(step$keyKinds %in% c("integer64", "clock_datetime"))
        if (!positional && !needs_clock && !has_i64_key && step$file$format %in% c("csv", "tsv", "parquet", "jsonl")) {
          r_add_assign_column_helper(script, library)
          r_add_compact_lookup_helpers(script, step$file$format, library)
          key_names <- r_character_vector(vapply(step$keys, `[[`, character(1L), "name", USE.NAMES = FALSE))
          lookup_key_names <- r_character_vector(vapply(step$keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE))
          step_lines <- c(
            sprintf("lookup_df <- read_lookup(%s)", r_string(step$file$path)),
            sprintf("df <- lookup_columns(df, lookup_df, %s, %s, %s, %s)",
              key_names, lookup_key_names,
              r_character_vector(step$lookupOutputs), r_character_vector(step$newNames))
          )
        } else {
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          lh <- r_sanitize_identifier_lines(r_strip_two_spaces(lookup_code_helper_lines(frame_contract, unique(step$file$format))))
          script$add_raw_helper("lookup_helpers", c("# Read a lookup file and join matched columns by key.", lh))
          key_pos <- if (positional) {
            sprintf("c(%s)", paste(sprintf("%dL", vapply(step$keys, `[[`, integer(1L), "position")), collapse = ", "))
          } else {
            sprintf("match(%s, names(df))", r_character_vector(vapply(step$keys, `[[`, character(1L), "name", USE.NAMES = FALSE)))
          }
          reader_call <- r_sanitize_identifier_lines(lookup_reader_call(step$file, maximum_columns))
          step_lines <- c(
            sprintf("lookup_df <- lookup_helpers$read(%s, function() %s)", r_string(step$file$path), reader_call),
            sprintf("lookup_cols <- lookup_helpers$values(df, %s, lookup_df, %s, %s, %s)",
              key_pos,
              r_character_vector(vapply(step$keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE)),
              r_character_vector(step$lookupOutputs),
              r_character_vector(step$newNames)),
            sprintf("df <- lookup_helpers$append(df, lookup_cols, %s, %s)", r_character_vector(step$newNames), r_string(library))
          )
        }
      } else if (identical(kind, "joinTables")) {
        r_add_join_rows_helper(script, step$joinType)
        key_pairs <- lapply(step$keys, function(key) c(key$name, key$rightColumn))
        output_pairs <- lapply(step$outputs, function(output) c(output$rightColumn, output$newName))
        join_call <- sprintf(
          "df <- join_rows(df, right, %s, %s, %s, %s)",
          r_string(step$joinType), r_join_pairs(key_pairs), r_join_pairs(output_pairs), r_string(library)
        )
        if (!is.null(step$file)) {
          r_add_read_lookup_helper(script, step$file$format)
          step_lines <- c(
            sprintf("right <- read_lookup(%s)", r_string(step$file$path)),
            if (step$file$format %in% c("csv", "tsv")) {
              "if (nrow(right) == 0L) for (i in seq_along(right)) if (is.logical(right[[i]])) right[[i]] <- character(0)"
            } else {
              character()
            },
            join_call
          )
        } else {
          r_add_live_dataframe_helper(script)
          step_lines <- c(
            sprintf("right <- live_dataframe(%s)", r_string(step$variable)),
            join_call
          )
        }
      } else if (identical(kind, "appendFile")) {
        r_add_append_rows_helper(script)
        if (!is.null(step$file)) {
          r_add_read_lookup_helper(script, step$file$format)
          step_lines <- c(
            sprintf("right <- read_lookup(%s)", r_string(step$file$path)),
            if (step$file$format %in% c("csv", "tsv")) {
              "if (nrow(right) == 0L) for (i in seq_along(right)) if (is.logical(right[[i]])) right[[i]] <- character(0)"
            } else {
              character()
            },
            sprintf("df <- append_rows(df, right, %s)", r_string(library))
          )
        } else {
          r_add_live_dataframe_helper(script)
          step_lines <- c(
            sprintf("right <- live_dataframe(%s)", r_string(step$variable)),
            sprintf("df <- append_rows(df, right, %s)", r_string(library))
          )
        }
      } else if (identical(kind, "byExample")) {
        simple_expr <- if (!positional) r_compile_simple_by_example(step$program, step$sourceColumns, positional, script) else NULL
        if (!is.null(simple_expr) && simple_direct && !exotic && nzchar(step$newName)) {
          val_expr <- if (identical(step$resultKind, "character")) sprintf("enc2utf8(as.character(%s))", simple_expr) else simple_expr
          step_lines <- sprintf("df[[%s]] <- %s", r_string(step$newName), val_expr)
        } else if (!is.null(simple_expr)) {
          r_add_assign_column_helper(script, library)
          r_add_utf8_text_helper(script)
          step_lines <- c(
            sprintf("values <- %s", simple_expr),
            "if (length(values) == 1L && nrow(df) != 1L) values <- rep.int(values, nrow(df))",
            "nm <- attr(values, \"names\", exact = TRUE)",
            if (identical(step$resultKind, "character")) "values <- utf8_text(values)" else character(),
            "if (inherits(df, \"data.table\")) attr(values, \"names\") <- NULL else if (!is.null(nm)) { attr(values, \"names\") <- NULL; attr(values, \"names\") <- utf8_text(nm) }",
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          r_add_utf8_text_helper(script)
          bh <- r_sanitize_identifier_lines(r_strip_two_spaces(by_example_code_helper_lines()))
          script$add_raw_helper("by_example_helpers", c("# Evaluate a synthesized Column-by-Example program.", bh))
          src_list <- sprintf("list(%s)", paste(vapply(step$sourceColumns, function(c) r_col_expr(c$name, c$position, positional), character(1L)), collapse = ", "))
          step_lines <- c(
            sprintf("values <- by_example_evaluate(%s, %s)", r_bound_value(step$program), src_list),
            "if (!inherits(values, \"clock_time_point\")) { if (inherits(df, \"data.table\")) attr(values, \"names\") <- NULL else if (!is.null(attr(values, \"names\", exact = TRUE))) { nm <- utf8_text(attr(values, \"names\", exact = TRUE)); attr(values, \"names\") <- NULL; attr(values, \"names\") <- nm } }",
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "extractStructFields")) {
        r_add_extract_struct_fields_helper(script, library)
        col_expr <- if (positional) sprintf("%dL", step$position) else r_string(step$schema[[step$position]]$name)
        step_lines <- sprintf(
          "df <- extract_struct_fields(df, %s, %s, %s)",
          col_expr, r_character_vector(step$fields), r_character_vector(step$newNames)
        )
      } else if (identical(kind, "explodeList")) {
        r_add_explode_list_helper(script)
        col_expr <- if (positional) sprintf("%dL", step$position) else r_string(step$schema[[step$position]]$name)
        step_lines <- sprintf("df <- explode_list(df, %s)", col_expr)
      } else if (identical(kind, "customCode")) {
        r_add_custom_run_helper(script)
        step_lines <- if (standalone) {
          c(
            sprintf("custom_exprs <- parse(text = %s, keep.source = FALSE)", r_string(step$params$code)),
            "df <- custom_run(custom_exprs, df, environment(), \"df\", \"open_wrangler_result\")"
          )
        } else {
          c(
            sprintf("custom_exprs <- parse(text = %s, keep.source = FALSE)", r_string(step$params$code)),
            sprintf("df <- custom_run(custom_exprs, df, parent.frame(), %s, %s)", r_string(variable_name), r_string(result_name))
          )
        }
      } else {
        abort("runtime_error", "The R cleaning plan contains an unsupported operation")
      }

      if (!step_stays_dt && dt_active) {
        step_lines <- c(leave_dt(), step_lines)
      }
      if (preserve_dt_names && !kind %in% c("cloneColumn", "conditionalColumn", "expression", "denseRank", "markDuplicates", "customCode", "byExample", "extractStructFields", "explodeList")) {
        step_lines <- c("if (inherits(df, \"data.table\")) for (p in seq_len(ncol(df))) data.table::setattr(.subset2(df, p), \"names\", NULL)", step_lines)
      }
      if (preserve_dt_names && identical(kind, "byExample")) {
        step_lines <- c(step_lines, "if (inherits(df, \"data.table\")) for (p in seq_len(ncol(df))) data.table::setattr(.subset2(df, p), \"names\", NULL)")
      }
      script$add_step(kind, step_lines)
    }

    if (dt_active) {
      script$add_block(leave_dt())
    }

    if (standalone) {
      if (is.null(file_source)) abort("invalid_source", "Runnable scripts require a file source")
      code <- paste(
        c(
          script$render_standalone(preamble_lines = preamble),
          "",
          r_runnable_reader_lines(file_source, library),
          "",
          r_runnable_writer_lines(frame_contract, file_source, library, result_schema),
          ""
        ),
        collapse = "\n"
      )
    } else {
      code <- script$render(variable_name, result_name, file_read_lines = file_read_lines, preamble_lines = preamble)
    }
    if (nchar(code, type = "bytes") > maximum_generated_code_bytes) {
      abort("runtime_error", "The generated R cleaning code is too large")
    }
    code
  }

  }, envir = envir)
}
