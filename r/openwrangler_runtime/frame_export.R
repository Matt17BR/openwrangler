openwrangler_r_frame_export_attach <- function(envir) {
  evalq({
    parquet_export_available <- function() {
      tryCatch({ require_arrow(load_namespace = FALSE); TRUE }, error = function(error) FALSE)
    }

    excel_export_available <- function() {
      tryCatch({ require_writexl(); TRUE }, error = function(error) FALSE)
    }

    export_formats <- function() {
      formats <- "csv"
      if (parquet_export_available()) formats <- c(formats, "parquet")
      formats <- c(formats, "jsonl")
      if (parquet_export_available()) formats <- c(formats, "feather")
      if (excel_export_available()) formats <- c(formats, "xlsx")
      formats <- c(formats, "rds")
      unname(formats)
    }

    normalize_export_options <- function(options, format = NULL) {
      supported <- c("csv", "parquet", "jsonl", "xlsx", "feather", "rds")
      if (is.null(format)) {
        if (
          !is.list(options) ||
            is.object(options) ||
            is.null(names(options)) ||
            !"format" %in% names(options) ||
            !is.character(options$format) ||
            length(options$format) != 1L ||
            is.na(options$format) ||
            !options$format %in% supported
        ) {
          abort("invalid-export-options", "export options must identify CSV, Parquet, JSON Lines, Excel, Feather, or RDS")
        }
        format <- options$format
      }
      defaults <- if (identical(format, "csv")) {
        list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
      } else {
        list(format = format)
      }
      if (missing(options) || is.null(options)) options <- defaults
      required <- names(defaults)
      allowed <- if (identical(format, "parquet")) c(required, "compression") else required
      if (
        !is.list(options) ||
          is.object(options) ||
          is.null(names(options)) ||
          anyNA(names(options)) ||
          any(!nzchar(names(options))) ||
          anyDuplicated(names(options)) ||
          !all(required %in% names(options)) ||
          any(!names(options) %in% allowed)
      ) {
        abort("invalid-export-options", sprintf(
          "%s export options must contain exactly %s",
          format,
          paste(allowed, collapse = ", ")
        ))
      }
      if (!is.character(options$format) || length(options$format) != 1L || !identical(options$format, format)) {
        abort("invalid-export-options", sprintf("export format must be %s", format))
      }
      if (identical(format, "parquet")) {
        if (is.null(options$compression)) return(list(format = "parquet"))
        compression <- options$compression
        if (!is.character(compression) || length(compression) != 1L || is.na(compression) ||
            !compression %in% c("snappy", "zstd", "gzip")) {
          abort("invalid-export-options", "Parquet export compression must be snappy, zstd, or gzip")
        }
        return(list(format = "parquet", compression = compression))
      }
      if (format %in% c("jsonl", "xlsx", "feather", "rds")) return(list(format = format))

      for (field in c("delimiter", "quoteChar", "encoding")) {
        if (!is.character(options[[field]]) || length(options[[field]]) != 1L || is.na(options[[field]])) {
          abort("invalid-export-options", sprintf("CSV export %s must be text", field))
        }
      }
      delimiter <- bounded_utf8(options$delimiter, "export delimiter", 8L)
      quote_char <- bounded_utf8(options$quoteChar, "export quoteChar", 8L)
      encoding <- bounded_utf8(options$encoding, "export encoding", 64L)
      if (
        nchar(delimiter, type = "chars", allowNA = FALSE, keepNA = FALSE) != 1L ||
          delimiter %in% c("\r", "\n")
      ) {
        abort("invalid-export-options", "CSV export delimiter must contain one non-line-break Unicode code point")
      }
      if (
        nchar(quote_char, type = "chars", allowNA = FALSE, keepNA = FALSE) != 1L ||
          quote_char %in% c("\r", "\n")
      ) {
        abort("invalid-export-options", "CSV export quoteChar must contain one non-line-break Unicode code point")
      }
      if (identical(delimiter, quote_char)) {
        abort("invalid-export-options", "CSV export delimiter and quoteChar must differ")
      }
      normalized_encoding <- tolower(gsub("_", "-", encoding, fixed = TRUE))
      if (!(normalized_encoding %in% c("utf-8", "utf8"))) {
        abort("invalid-export-options", "R CSV export supports UTF-8 encoding only")
      }
      if (!identical(quote_char, "\"")) {
        abort("invalid-export-options", "R CSV export supports the double-quote character only")
      }
      if (!is.logical(options$header) || length(options$header) != 1L || is.na(options$header)) {
        abort("invalid-export-options", "CSV export header must be true or false")
      }
      list(
        format = "csv",
        delimiter = delimiter,
        quoteChar = quote_char,
        encoding = "utf-8",
        header = options$header
      )
    }
  
    validate_export_target <- function(target_path) {
      target_path <- bounded_utf8(target_path, "target_path", 32768L)
      if (
        identical(target_path, "") ||
          !(
            startsWith(target_path, "/") ||
              startsWith(target_path, "\\\\") ||
              grepl("^[A-Za-z]:[/\\\\]", target_path, perl = TRUE)
          )
      ) {
        abort("invalid-export-target", "target_path must be absolute")
      }
      if (file.exists(target_path)) {
        abort("export-target-changed", "the private R export artifact already exists")
      }
      target_path
    }
  
    write_csv <- function(capture, target_path, options = NULL) {
      validate_capture(capture)
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        abort("export-write-failed", "Extract or explode nested columns, then drop any remaining nested columns before exporting")
      }
      options <- normalize_export_options(options, "csv")
      if (capture$descriptor$shape$columns == 0L) {
        abort(
          "export-write-failed",
          "CSV export requires at least one column because CSV cannot preserve a zero-column dataframe's row count"
        )
      }
      target_path <- validate_export_target(target_path)
  
      frame <- read_capture_frame(capture, validated = TRUE)
      csv_text <- function(values, label) {
        encodings <- Encoding(values)
        if (any(encodings == "bytes")) abort("invalid-text", paste(label, "uses the bytes encoding"))
        latin1 <- encodings == "latin1"
        result <- character(length(values))
        result[latin1] <- iconv(values[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
        result[!latin1] <- iconv(values[!latin1], from = "UTF-8", to = "UTF-8", sub = NA_character_)
        if (any(!is.na(values) & is.na(result))) abort("invalid-text", paste(label, "is not valid UTF-8"))
        # The native formatter must write these validated UTF-8 bytes without locale translation.
        Encoding(result) <- "unknown"
        result
      }
      prepared <- lapply(seq_along(frame), function(index) {
        column <- frame[[index]]
        if (clock_is_column(column)) {
          clock_validate(column, "CSV timestamp")
          column <- clock_display(column)
        } else if (is.character(column)) {
          column <- csv_text(column, "CSV text")
        } else if (is.factor(column)) {
          attr(column, "levels") <- csv_text(attr(column, "levels", exact = TRUE), "CSV factor level")
        } else if (inherits(column, "difftime")) {
          values <- plain_metadata_storage(column)
          if (any(is.nan(values))) {
            abort("export-write-failed", "R duration NaN cannot be exported as CSV without becoming missing")
          }
          units <- capture$descriptor$schema[[index]]$semantics$units
          if (any(abs(values) * duration_unit_seconds[[units]] >= 2^53, na.rm = TRUE)) {
            abort("export-write-failed", "R durations that are infinite or 2^53 seconds or longer cannot be exported as CSV")
          }
          column <- display_difftime_values(values, units)
        }
        kind <- capture$descriptor$schema[[index]]$semantics$kind
        unquoted_characters <- switch(kind,
          integer = "-0123456789",
          double = ".0123456789e+-Inf",
          logical = "TRUEFALSE"
        )
        if (!is.null(unquoted_characters) && grepl(options$delimiter, unquoted_characters, fixed = TRUE)) {
          row_count <- length(column)
          if (row_count > 0L) {
            for (start in seq.int(1, row_count, by = 65536)) {
              values <- .subset(column, seq.int(start, min(start + 65535, row_count)))
              if (any(!is.na(values))) {
                abort("export-write-failed", paste0(
                  "R CSV export does not support this delimiter for non-missing ", kind,
                  " columns, even when their current values do not contain it. Choose comma, tab, semicolon or pipe."
                ))
              }
            }
          }
        }
        column
      })
      csv_names <- vapply(names(frame), bounded_utf8, character(1L),
        label = "CSV column name", maximum_bytes = maximum_name_bytes, USE.NAMES = FALSE)
      Encoding(csv_names) <- "unknown"
      attributes(prepared) <- list(
        names = csv_names,
        row.names = attr(frame, "row.names", exact = TRUE),
        class = "data.frame"
      )
      frame <- prepared
      Encoding(options$delimiter) <- "unknown"
      connection <- NULL
      created <- FALSE
      completed <- FALSE
      on.exit({
        if (!is.null(connection)) try(close(connection), silent = TRUE)
        if (created && !completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      tryCatch(
        {
          connection <- file(target_path, open = "wxb")
          created <- TRUE
          for (position in seq_along(frame)) {
            column <- frame[[position]]
            if (!inherits(column, "POSIXct")) next
            text <- as.character(column)
            row_count <- length(text)
            if (row_count > 0L) {
              for (start in seq.int(1, row_count, by = 65536)) {
                positions <- seq.int(start, min(start + 65535, row_count))
                carry <- positions[which(endsWith(.subset(text, positions), ":60"))]
                if (length(carry) > 0L) {
                  # Native rounding can leave invalid civil seconds, including across DST changes.
                  rounded <- .subset(column, carry)
                  attributes(rounded) <- NULL
                  rounded <- floor(rounded) + 1
                  attributes(rounded) <- list(
                    class = attr(column, "class", exact = TRUE),
                    tzone = attr(column, "tzone", exact = TRUE)
                  )
                  text[carry] <- as.character(rounded)
                }
              }
            }
            frame[[position]] <- text
          }
          utils::write.table(
            frame,
            file = connection,
            sep = options$delimiter,
            eol = "\n",
            na = "",
            dec = ".",
            row.names = FALSE,
            col.names = options$header,
            quote = seq_along(frame),
            qmethod = "double"
          )
          flush(connection)
          close(connection)
          connection <- NULL
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as CSV")
        }
      )
  
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 0 ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R export artifact could not be verified")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }
  
    write_parquet <- function(capture, target_path, options = NULL) {
      validate_capture(capture)
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        abort("export-write-failed", "Extract or explode nested columns, then drop any remaining nested columns before exporting")
      }
      options <- normalize_export_options(options, "parquet")
      target_path <- validate_export_target(target_path)
      require_arrow()
      compression <- options$compression
  
      frame <- read_capture_frame(capture, validated = TRUE)
      if (length(frame) == 0L) require_nanoparquet()
      completed <- FALSE
      connection <- NULL
      on.exit({
        if (!is.null(connection)) try(close(connection), silent = TRUE)
        if (!completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      for (position in seq_along(frame)) {
        column <- .subset2(frame, position)
        is_duration <- inherits(column, "difftime")
        if (!is_duration && !inherits(column, "POSIXct")) next
        unit_seconds <- if (is_duration) duration_unit_seconds[[attr(column, "units", exact = TRUE)]] else 1
        precision <- if (is_duration) 1e9 else 1e6
        row_count <- length(column)
        if (row_count == 0L) next
        for (start in seq.int(1, row_count, by = 65536)) {
          values <- plain_metadata_storage(.subset(column, seq.int(start, min(start + 65535, row_count))))
          seconds <- values * unit_seconds
          scaled <- seconds * precision
          # Check the physical integer encoding before the native writer can truncate or overflow it.
          if (
            any(is.nan(scaled)) || any(is.infinite(scaled)) ||
              any(scaled < -2^63 | scaled >= 2^63, na.rm = TRUE) ||
              any(trunc(scaled) / precision != seconds | seconds / unit_seconds != values, na.rm = TRUE)
          ) {
            label <- if (is_duration) "duration values cannot be represented exactly as Parquet nanosecond durations" else
              "datetime values cannot be represented exactly as Parquet microsecond timestamps"
            abort("export-write-failed", paste("R", label))
          }
        }
      }
      tryCatch(
        {
          if (length(frame) == 0L) {
            # Arrow drops the row count when writing a table without columns.
            if (is.null(compression)) {
              nanoparquet::write_parquet(frame, target_path)
            } else {
              nanoparquet::write_parquet(frame, target_path, compression = compression)
            }
          } else {
            columns <- lapply(seq_along(frame), function(position) {
              column <- .subset2(frame, position)
              if (inherits(column, "difftime")) return(arrow::Array$create(column, type = arrow::duration("ns")))
              if (!clock_is_column(column)) return(arrow::Array$create(column))
              clock_validate(column, sprintf("Parquet column %d", position))
              semantics <- capture$descriptor$schema[[position]]$semantics
              unit <- switch(semantics$precision, millisecond = "ms", microsecond = "us", nanosecond = "ns")
              timezone <- if (identical(semantics$clock, "sys")) "UTC" else ""
              arrow::Array$create(clock_ticks(column))$cast(arrow::int64())$cast(arrow::timestamp(unit, timezone = timezone))
            })
            # Constructor arguments must not interpret user headers such as "schema".
            names(columns) <- paste0("column_", seq_along(columns))
            table <- do.call(arrow::Table$create, columns)$RenameColumns(names(frame))
            if (is.null(compression)) {
              arrow::write_parquet(table, target_path)
            } else {
              arrow::write_parquet(table, target_path, compression = compression)
            }
          }
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as Parquet")
        }
      )
  
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 8L ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R Parquet artifact could not be verified")
      }
      connection <- file(target_path, open = "rb")
      prefix <- readBin(connection, what = "raw", n = 4L)
      seek(connection, where = -4L, origin = "end", rw = "read")
      suffix <- readBin(connection, what = "raw", n = 4L)
      close(connection)
      connection <- NULL
      parquet_magic <- charToRaw("PAR1")
      if (!identical(prefix, parquet_magic) || !identical(suffix, parquet_magic)) {
        abort("export-target-changed", "the private R Parquet artifact has invalid file markers")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }

    json_text_values <- function(values, label) {
      encodings <- Encoding(values)
      if (any(encodings == "bytes")) abort("invalid-text", paste(label, "uses the bytes encoding"))
      latin1 <- encodings == "latin1"
      result <- character(length(values))
      result[latin1] <- iconv(values[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
      result[!latin1] <- iconv(values[!latin1], from = "UTF-8", to = "UTF-8", sub = NA_character_)
      if (any(!is.na(values) & is.na(result))) abort("invalid-text", paste(label, "is not valid UTF-8"))
      Encoding(result) <- "UTF-8"
      result
    }

    write_jsonl <- function(capture, target_path, options = NULL) {
      validate_capture(capture)
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        abort("export-write-failed", "Extract or explode nested columns, then drop any remaining nested columns before exporting")
      }
      options <- normalize_export_options(options, "jsonl")
      target_path <- validate_export_target(target_path)
      if (!requireNamespace("jsonlite", quietly = TRUE)) {
        abort("missing-package", "JSON Lines export requires jsonlite in the selected R runtime. Run install.packages('jsonlite'), then restart this R runtime.")
      }
      frame <- read_capture_frame(capture, validated = TRUE)
      prepared <- lapply(seq_along(frame), function(index) {
        column <- frame[[index]]
        if (clock_is_column(column)) {
          clock_validate(column, "JSON Lines timestamp")
          column <- clock_display(column)
        } else if (is.character(column)) {
          column <- json_text_values(column, "JSON Lines text")
        } else if (is.factor(column)) {
          levels <- json_text_values(attr(column, "levels", exact = TRUE), "JSON Lines factor level")
          column <- factor(as.character(column), levels = levels, ordered = is.ordered(column))
        } else if (inherits(column, "difftime")) {
          values <- plain_metadata_storage(column)
          if (any(is.nan(values))) {
            abort("export-write-failed", "R duration NaN cannot be exported as JSON Lines without becoming missing")
          }
          units <- capture$descriptor$schema[[index]]$semantics$units
          if (any(abs(values) * duration_unit_seconds[[units]] >= 2^53, na.rm = TRUE)) {
            abort("export-write-failed", "R durations that are infinite or 2^53 seconds or longer cannot be exported as JSON Lines")
          }
          column <- display_difftime_values(values, units)
        }
        column
      })
      json_names <- vapply(names(frame), bounded_utf8, character(1L),
        label = "JSON Lines column name", maximum_bytes = maximum_name_bytes, USE.NAMES = FALSE)
      Encoding(json_names) <- "UTF-8"
      attributes(prepared) <- list(names = json_names, row.names = attr(frame, "row.names", exact = TRUE), class = "data.frame")
      frame <- prepared
      connection <- NULL
      created <- FALSE
      completed <- FALSE
      on.exit({
        if (!is.null(connection)) try(close(connection), silent = TRUE)
        if (created && !completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      tryCatch(
        {
          connection <- file(target_path, open = "wxb")
          created <- TRUE
          jsonlite::stream_out(
            frame, connection, auto_unbox = TRUE, na = "null", digits = NA, verbose = FALSE,
            POSIXt = "ISO8601", UTC = TRUE
          )
          flush(connection)
          close(connection)
          connection <- NULL
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as JSON Lines")
        }
      )
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 0L ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R JSON Lines artifact could not be verified")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }

    write_xlsx <- function(capture, target_path, options = NULL) {
      validate_capture(capture)
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        abort("export-write-failed", "Extract or explode nested columns, then drop any remaining nested columns before exporting")
      }
      options <- normalize_export_options(options, "xlsx")
      target_path <- validate_export_target(target_path)
      require_writexl()
      frame <- read_capture_frame(capture, validated = TRUE)
      if (length(frame) == 0L) {
        abort("export-write-failed", "Excel export requires at least one column")
      }
      prepared <- lapply(seq_along(frame), function(index) {
        column <- frame[[index]]
        if (clock_is_column(column)) {
          clock_validate(column, "Excel timestamp")
          return(clock_display(column))
        }
        if (is.character(column)) return(json_text_values(column, "Excel text"))
        if (is.factor(column)) {
          attr(column, "levels") <- json_text_values(attr(column, "levels", exact = TRUE), "Excel factor level")
          return(column)
        }
        if (inherits(column, "difftime")) {
          values <- plain_metadata_storage(column)
          if (any(is.nan(values))) {
            abort("export-write-failed", "R duration NaN cannot be exported to Excel without becoming missing")
          }
          units <- capture$descriptor$schema[[index]]$semantics$units
          if (any(abs(values) * duration_unit_seconds[[units]] >= 2^53, na.rm = TRUE)) {
            abort("export-write-failed", "R durations that are infinite or 2^53 seconds or longer cannot be exported to Excel")
          }
          return(display_difftime_values(values, units))
        }
        column
      })
      attributes(prepared) <- list(
        names = names(frame),
        row.names = attr(frame, "row.names", exact = TRUE),
        class = "data.frame"
      )
      frame <- prepared
      created <- FALSE
      completed <- FALSE
      on.exit({
        if (created && !completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      tryCatch(
        {
          created <- TRUE
          writexl::write_xlsx(frame, target_path)
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as an Excel workbook")
        }
      )
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 4L ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R Excel artifact could not be verified")
      }
      connection <- file(target_path, open = "rb")
      prefix <- readBin(connection, what = "raw", n = 2L)
      close(connection)
      if (!identical(prefix, charToRaw("PK"))) {
        abort("export-target-changed", "the private R Excel artifact has invalid file markers")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }

    write_feather <- function(capture, target_path, options = NULL) {
      validate_capture(capture)
      if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
        abort("export-write-failed", "Extract or explode nested columns, then drop any remaining nested columns before exporting")
      }
      options <- normalize_export_options(options, "feather")
      target_path <- validate_export_target(target_path)
      require_arrow()
      frame <- read_capture_frame(capture, validated = TRUE)
      if (length(frame) == 0L) {
        abort("export-write-failed", "Feather export requires at least one column")
      }
      completed <- FALSE
      on.exit({
        if (!completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      tryCatch(
        {
          columns <- lapply(seq_along(frame), function(position) {
            column <- .subset2(frame, position)
            if (inherits(column, "difftime")) return(arrow::Array$create(column, type = arrow::duration("ns")))
            if (!clock_is_column(column)) return(arrow::Array$create(column))
            clock_validate(column, sprintf("Feather column %d", position))
            semantics <- capture$descriptor$schema[[position]]$semantics
            unit <- switch(semantics$precision, millisecond = "ms", microsecond = "us", nanosecond = "ns")
            timezone <- if (identical(semantics$clock, "sys")) "UTC" else ""
            arrow::Array$create(clock_ticks(column))$cast(arrow::int64())$cast(arrow::timestamp(unit, timezone = timezone))
          })
          names(columns) <- paste0("column_", seq_along(columns))
          table <- do.call(arrow::Table$create, columns)$RenameColumns(names(frame))
          arrow::write_ipc_file(table, target_path)
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as Feather")
        }
      )
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 12L ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R Feather artifact could not be verified")
      }
      connection <- file(target_path, open = "rb")
      prefix <- readBin(connection, what = "raw", n = 6L)
      close(connection)
      if (!identical(prefix, charToRaw("ARROW1"))) {
        abort("export-target-changed", "the private R Feather artifact has invalid file markers")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }

    write_rds <- function(capture, target_path, options = list(format = "rds")) {
      options <- normalize_export_options(options, "rds")
      target_path <- validate_export_target(target_path)
      frame <- read_capture_frame(capture, validated = TRUE)
      completed <- FALSE
      on.exit({
        if (!completed && file.exists(target_path)) try(unlink(target_path, force = TRUE), silent = TRUE)
      }, add = TRUE)
      tryCatch(
        {
          base::saveRDS(frame, file = target_path, compress = TRUE)
        },
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) {
          abort("export-write-failed", "the R dataframe could not be written as RDS")
        }
      )
      invisible(read_capture_frame(capture, validated = TRUE))
      details <- file.info(target_path)
      if (
        nrow(details) != 1L ||
          is.na(details$size[[1L]]) ||
          !is.finite(details$size[[1L]]) ||
          details$size[[1L]] < 4L ||
          isTRUE(details$isdir[[1L]])
      ) {
        abort("export-target-changed", "the private R RDS artifact could not be verified")
      }
      connection <- file(target_path, open = "rb")
      prefix <- readBin(connection, what = "raw", n = 2L)
      close(connection)
      if (!identical(prefix, as.raw(c(0x1fL, 0x8bL)))) {
        abort("export-target-changed", "the private R RDS artifact has invalid file markers")
      }
      completed <- TRUE
      list(
        rows = capture$descriptor$shape$rows,
        columns = capture$descriptor$shape$columns,
        bytes = as.double(details$size[[1L]])
      )
    }

  }, envir = envir)
  invisible(NULL)
}
