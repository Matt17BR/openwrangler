# File source readers and lookup-file caching attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_file_io_attach <- function(envir) {
  evalq({
  load_csv_source <- function(
    path,
    header = TRUE,
    delimiter = ",",
    encoding = "utf-8",
    quote_char = "\"",
    maximum_columns,
    skip_rows = 0L,
    decimal_separator = ".",
    na_values = NULL,
    comment_prefix = "",
    row_limit = -1L
  ) {
    fail <- function() base::stop("CSV input has invalid text, quoting or field counts, or exceeds native R limits. Check the selected encoding, delimiter and quote character.", call. = FALSE)
    encoding_fail <- function() base::stop("CSV input has invalid or incomplete text in the selected encoding", call. = FALSE)
    too_wide <- function(count) base::stop(base::errorCondition(base::sprintf("The file has %s columns, more than the %s that Open Wrangler reads in R.", count, base::format(maximum_columns, big.mark = ",")), class = "openwrangler_csv_too_wide"))
    file_size <- base::file.info(path)$size
    if (base::is.na(file_size)) base::readBin(path, "raw", n = 1L)
    if (file_size <= 0) fail()
    if (file_size >= 2147483647) {
      if (!(encoding %in% c("utf-8", "utf8"))) encoding_fail()
      na_tokens <- if (base::is.null(na_values)) base::c("", "NA") else base::as.character(na_values)
      return(base::tryCatch({
        first_width <- base::length(base::scan(
          path, what = base::character(), sep = delimiter, quote = quote_char,
          comment.char = comment_prefix, skip = skip_rows, nlines = 1L, quiet = TRUE, multi.line = TRUE,
          blank.lines.skip = TRUE, na.strings = base::character(), encoding = "UTF-8"
        ))
        if (first_width > maximum_columns) too_wide(base::format(first_width, big.mark = ","))
        df <- utils::read.table(
          path, header = header, sep = delimiter, quote = quote_char, dec = decimal_separator,
          skip = skip_rows, nrows = row_limit,
          row.names = NULL, fill = FALSE, comment.char = comment_prefix, check.names = FALSE, stringsAsFactors = FALSE,
          blank.lines.skip = TRUE, na.strings = na_tokens, numerals = "no.loss", encoding = "UTF-8"
        )
        if (base::ncol(df) > maximum_columns) too_wide(base::format(base::ncol(df), big.mark = ","))
        if (base::ncol(df) != first_width) fail()
        df
      }, error = function(error) {
        if (base::inherits(error, "openwrangler_csv_too_wide")) base::stop(error) else fail()
      }))
    }
    raw_bytes <- base::readBin(path, "raw", n = base::as.integer(file_size) + 1L)
    if (!base::length(raw_bytes)) fail()

    needs_temp <- FALSE
    if (!encoding %in% c("utf-8", "utf8")) {
      if (encoding == "windows-1252" && base::any(base::as.integer(raw_bytes) %in% base::c(129L, 141L, 143L, 144L, 157L))) {
        encoding_fail()
      }
      if (encoding %in% c("utf-16le", "utf-16be") && (base::length(raw_bytes) %% 2L != 0L)) {
        encoding_fail()
      }
      if (encoding == "utf8-lossy" && base::any(raw_bytes == base::as.raw(0L))) {
        encoding_fail()
      }
      text <- base::tryCatch(
        base::iconv(list(raw_bytes), from = if (encoding == "utf8-lossy") "UTF-8" else encoding,
          to = "UTF-8", sub = if (encoding == "utf8-lossy") "\ufffd" else NA_character_)[[1L]],
        error = function(error) NA_character_
      )
      if (base::is.na(text)) encoding_fail()
      raw_bytes <- base::charToRaw(text)
      if (base::any(raw_bytes == base::as.raw(0L))) encoding_fail()
      needs_temp <- TRUE
    } else {
      if (base::any(raw_bytes == base::as.raw(0L))) fail()
      if (!base::validUTF8(base::rawToChar(raw_bytes))) fail()
    }

    if (base::length(raw_bytes) >= 3L && base::identical(raw_bytes[1:3], base::as.raw(base::c(239L, 187L, 191L)))) {
      raw_bytes <- raw_bytes[-base::seq_len(3L)]
      needs_temp <- TRUE
    }
    if (!base::length(raw_bytes)) fail()

    # Strip leading blank or whitespace-only lines when delimiter is not whitespace and skip_rows == 0.
    if (skip_rows == 0L && !(delimiter %in% c(" ", "\t")) && raw_bytes[[1L]] %in% base::as.raw(c(9L, 10L, 13L, 32L))) {
      text <- base::rawToChar(raw_bytes)
      trimmed <- base::sub("^(?:[ \t]*(?:\r\n|\r|\n))+", "", text, perl = TRUE)
      if (!base::identical(trimmed, text)) {
        raw_bytes <- base::charToRaw(trimmed)
        needs_temp <- TRUE
      }
    }
    if (!base::length(raw_bytes)) fail()

    if (skip_rows == 0L && !base::nzchar(comment_prefix) && base::nzchar(quote_char) && (base::sum(raw_bytes == base::charToRaw(quote_char)) %% 2L != 0L)) {
      fail()
    }
    prepared <- openwrangler_r_frame_contract$csv_preserve_quoted_cr(raw_bytes, quote_char)
    raw_bytes <- prepared$bytes
    marker <- prepared$marker
    if (!base::is.null(marker)) {
      needs_temp <- TRUE
    }

    read_path <- path
    if (needs_temp) {
      read_path <- base::tempfile("openwrangler-csv-", tmpdir = base::tempdir(), fileext = ".csv")
      base::on.exit(base::unlink(read_path), add = TRUE)
      base::writeBin(raw_bytes, read_path)
    }

    base::tryCatch(base::withCallingHandlers({
      # Reject files wider than maximum_columns before reading the full body.
      first_width <- base::length(base::scan(
        read_path, what = base::character(), sep = delimiter, quote = quote_char,
        comment.char = comment_prefix, skip = skip_rows, nlines = 1L, quiet = TRUE, multi.line = TRUE,
        blank.lines.skip = TRUE, na.strings = base::character(), encoding = "UTF-8"
      ))
      if (first_width > maximum_columns) too_wide(base::format(first_width, big.mark = ","))
      na_tokens <- if (base::is.null(na_values)) base::c("", "NA") else base::as.character(na_values)
      df <- utils::read.table(
        read_path, header = header, sep = delimiter, quote = quote_char, dec = decimal_separator,
        skip = skip_rows, nrows = row_limit,
        row.names = NULL, fill = FALSE, comment.char = comment_prefix, check.names = FALSE, stringsAsFactors = FALSE,
        blank.lines.skip = TRUE, na.strings = na_tokens, numerals = "no.loss", encoding = "UTF-8"
      )
      if (base::ncol(df) > maximum_columns) too_wide(base::format(base::ncol(df), big.mark = ","))
      if (base::ncol(df) != first_width) fail()
      openwrangler_r_frame_contract$csv_restore_quoted_cr(df, marker)
    }, warning = function(warning) {
      if (base::grepl("incomplete final line", base::conditionMessage(warning), fixed = TRUE)) {
        base::invokeRestart("muffleWarning")
      }
      fail()
    }), error = function(error) {
      if (base::inherits(error, "openwrangler_csv_too_wide")) base::stop(error) else fail()
    })
  }

  load_parquet_source <- function(path, require_arrow = openwrangler_r_frame_contract$require_arrow,
      require_clock = openwrangler_r_frame_contract$clock_helpers$clock_require,
      require_nanoparquet = openwrangler_r_frame_contract$require_nanoparquet,
      require_package = openwrangler_r_frame_contract$require_package) {
    require_arrow()
    require_nanoparquet()
    naive_time_from_ticks <- function(ticks, unit, refuse) {
      per_second <- c(ms = 1000, us = 1000000, ns = 1000000000)[[unit]]
      floor_divide <- function(values, divisor) {
        divisor <- arrow::Scalar$create(divisor, arrow::int64())
        quotient <- arrow::call_function("divide", values, divisor)
        remainder <- arrow::call_function("subtract", values, arrow::call_function("multiply", quotient, divisor))
        negative <- arrow::call_function("less", remainder, arrow::Scalar$create(0L, arrow::int64()))
        base::list(
          quotient = arrow::call_function("if_else", negative,
            arrow::call_function("subtract", quotient, arrow::Scalar$create(1L, arrow::int64())), quotient),
          remainder = arrow::call_function("if_else", negative, arrow::call_function("add", remainder, divisor), remainder)
        )
      }
      seconds <- floor_divide(ticks, per_second)
      second_values <- seconds$quotient$cast(arrow::float64(), safe = FALSE)$as_vector()
      calendar <- base::as.integer(clock::as_duration(clock::as_naive_time(
        clock::year_month_day(c(0L, 9999L), c(1L, 12L), c(1L, 31L))
      )))
      if (base::any(second_values < 86400 * calendar[[1L]] | second_values >= 86400 * (calendar[[2L]] + 1), na.rm = TRUE)) {
        refuse("timestamps exceed the supported native calendar range")
      }
      subsecond <- seconds$remainder$cast(arrow::int32())$as_vector()
      subsecond <- base::switch(unit, ms = clock::duration_milliseconds(subsecond),
        us = clock::duration_microseconds(subsecond), ns = clock::duration_nanoseconds(subsecond))
      # Clock durations take 32-bit counts, so only 1901-2038 seconds fit in one.
      whole_seconds <- if (base::all(base::is.na(second_values) | base::abs(second_values) <= .Machine$integer.max)) {
        clock::duration_seconds(base::as.integer(second_values))
      } else {
        days <- base::floor(second_values / 86400)
        clock::duration_days(base::as.integer(days)) + clock::duration_seconds(base::as.integer(second_values - 86400 * days))
      }
      clock::as_naive_time(whole_seconds + subsecond)
    }
    metadata <- nanoparquet::read_parquet_metadata(path)
    schema <- metadata$schema
    if (base::nrow(schema) < 1L || base::is.na(schema$num_children[[1L]]) ||
        schema$num_children[[1L]] != base::nrow(schema) - 1L ||
        base::any(!base::is.na(schema$num_children[-1L])) ||
        base::any(!schema$repetition_type[-1L] %in% c("REQUIRED", "OPTIONAL"))) {
      base::stop("R Parquet input requires flat scalar columns; nested and repeated fields are unsupported", call. = FALSE)
    }
    fields <- schema[-1L, , drop = FALSE]
    refuse_field <- function(index, reason) {
      logical <- fields$logical_type[[index]]
      annotation <- if (base::is.null(logical)) "none" else logical$type
      if (base::identical(annotation, "INT")) {
        annotation <- base::sprintf("INT(bitWidth=%s, isSigned=%s)", logical$bit_width, logical$is_signed)
      } else if (annotation %in% c("TIMESTAMP", "TIME")) {
        annotation <- base::sprintf("%s(isAdjustedToUTC=%s, unit=%s)", annotation, logical$is_adjusted_to_utc, logical$unit)
      }
      converted <- fields$converted_type[[index]]
      name <- base::encodeString(base::substr(fields$name[[index]], 1L, 128L), quote = "\"")
      base::stop(base::sprintf("R Parquet column %d %s (physical=%s, logical=%s, converted=%s): %s. Select a compatible Python engine, or explicitly convert this field before opening it in R.",
        index, name, fields$type[[index]], annotation, if (base::is.na(converted)) "none" else converted, reason), call. = FALSE)
    }
    kinds <- base::vapply(base::seq_len(base::nrow(fields)), function(index) {
      physical <- fields$type[[index]]
      logical <- fields$logical_type[[index]]
      annotation <- if (base::is.null(logical)) "" else logical$type
      converted <- fields$converted_type[[index]]
      # ConvertedType is a compatibility annotation only when LogicalType is absent.
      legacy_integer <- base::is.null(logical) && !base::is.na(converted) &&
        base::grepl("^(U?INT)_(8|16|32|64)$", converted)
      if (base::identical(annotation, "STRING") || (base::is.null(logical) && base::identical(converted, "UTF8"))) {
        if (physical == "BYTE_ARRAY") return("text")
        refuse_field(index, "STRING requires physical BYTE_ARRAY")
      } else if (base::identical(annotation, "DATE") || (base::is.null(logical) && base::identical(converted, "DATE"))) {
        if (physical == "INT32") return("date")
        refuse_field(index, "DATE requires physical INT32")
      } else if (base::identical(annotation, "TIMESTAMP")) {
        if (physical != "INT64") refuse_field(index, "TIMESTAMP requires physical INT64")
        if (!logical$unit %in% c("MILLIS", "MICROS", "NANOS")) refuse_field(index, "timestamp unit must be MILLIS, MICROS or NANOS")
        return(base::paste0("timestamp-", logical$unit))
      } else if (base::identical(annotation, "INT") || legacy_integer) {
        width <- if (legacy_integer) base::as.integer(base::sub("^U?INT_", "", converted)) else logical$bit_width
        signed <- if (legacy_integer) !base::startsWith(converted, "U") else logical$is_signed
        if (base::length(width) != 1L || !width %in% c(8L, 16L, 32L, 64L) ||
            !(base::identical(signed, TRUE) || base::identical(signed, FALSE))) {
          refuse_field(index, "integer annotation requires bit width 8, 16, 32 or 64 and a Boolean sign")
        }
        expected <- if (width == 64L) "INT64" else "INT32"
        if (physical != expected) refuse_field(index, base::paste0("integer bit width ", width, " requires physical ", expected))
        return(base::paste0(if (signed) "" else "u", base::tolower(physical)))
      } else if (base::is.null(logical) && base::is.na(converted)) {
        if (physical %in% c("BOOLEAN", "INT32", "INT64", "FLOAT", "DOUBLE")) return(base::tolower(physical))
        refuse_field(index, "unannotated physical type is not supported by the native reader")
      }
      refuse_field(index, "annotation is not supported by the native reader")
    }, character(1L), USE.NAMES = FALSE)
    # Low-cardinality text reads as dictionary codes, so each distinct string becomes an R string once. The
    # first row group decides, and only when it is bounded; unique text reads faster as plain strings.
    dictionary_text <- base::integer()
    group_rows <- metadata$row_groups$num_rows
    candidates <- base::which(kinds == "text")
    if (base::length(candidates) != 0L && base::length(group_rows) != 0L &&
        group_rows[[1L]] >= 65536 && group_rows[[1L]] <= 1048576) {
      dictionary_text <- base::tryCatch({
        stored <- arrow::ParquetFileReader$create(path)$GetSchema()
        candidates <- candidates[base::vapply(candidates, function(index) {
          base::identical(stored[[index]]$type$ToString(), "string")
        }, base::logical(1L))]
        probe_properties <- arrow::ParquetArrowReaderProperties$create()
        for (index in candidates) probe_properties$set_read_dictionary(index - 1L, TRUE)
        probe <- arrow::ParquetFileReader$create(path, props = probe_properties)$ReadRowGroup(0L, candidates - 1L)
        sizes <- base::vapply(base::seq_along(candidates), function(position) {
          column <- probe[[position]]
          base::sum(base::vapply(base::seq_len(column$num_chunks) - 1L, function(chunk) {
            base::as.double(column$chunk(chunk)$dictionary()$length())
          }, base::numeric(1L)))
        }, base::numeric(1L))
        candidates[sizes * 8 <= group_rows[[1L]]]
      }, error = function(error) base::integer())
    }
    properties <- arrow::ParquetArrowReaderProperties$create()
    for (index in dictionary_text) properties$set_read_dictionary(index - 1L, TRUE)
    table <- base::tryCatch(arrow::read_parquet(path, as_data_frame = FALSE, props = properties), error = function(error) {
      base::stop("R Parquet input could not be decoded by Arrow. Check that the file is a valid Parquet file.", call. = FALSE)
    })
    if (!base::identical(base::names(table), fields$name) || table$num_rows != metadata$file_meta_data$num_rows[[1L]]) {
      base::stop("R Parquet reader changed the source schema or row count", call. = FALSE)
    }
    if (table$num_rows > .Machine$integer.max) base::stop("R Parquet input exceeds the native row limit", call. = FALSE)
    result <- base::vector("list", table$num_columns)
    base::names(result) <- base::names(table)
    # Arrow's lazy vectors convert element by element on every access, which slows each later full scan.
    altrep <- base::options(arrow.use_altrep = FALSE)
    base::on.exit(base::options(altrep), add = TRUE)
    for (index in base::seq_along(result)) {
      column <- table[[index]]
      type <- column$type
      kind <- type$ToString()
      refuse <- function(reason) refuse_field(index, reason)
      # Arrow nulls always convert to R missing values, so equal counts mean no present value became missing.
      null_count <- column$null_count
      value <- if (base::inherits(type, "Timestamp")) {
        unit <- c("s", "ms", "us", "ns")[[type$unit() + 1L]]
        if (!unit %in% c("ms", "us", "ns")) refuse("timestamp unit must be milliseconds, microseconds or nanoseconds")
        adjusted <- base::isTRUE(fields$logical_type[[index]]$is_adjusted_to_utc)
        if (!base::startsWith(kinds[[index]], "timestamp-") ||
            !base::identical(base::nzchar(type$timezone()), adjusted)) refuse("Arrow timestamp metadata disagrees with the Parquet annotation")
        ticks <- column$cast(arrow::int64())
        # Keep existing exactly representable UTC timestamps as POSIXct. Other
        # timestamps need a native clock type before any conversion to double.
        seconds <- NULL
        if (adjusted && unit %in% c("ms", "us")) {
          # This lossy cast only probes the conservative POSIXct bound. Values
          # outside it are constructed from the original exact ticks below.
          raw <- ticks$cast(arrow::float64(), safe = FALSE)$as_vector()
          scale <- if (unit == "ms") 1000 else 1000000
          candidate <- raw / scale
          if (base::all(base::is.na(raw) | (base::abs(raw) < 2251799813685248 & base::round(candidate * scale) == raw))) seconds <- candidate
        }
        if (!base::is.null(seconds)) {
          zone <- type$timezone()
          base::structure(seconds, class = c("POSIXct", "POSIXt"), tzone = if (zone %in% base::OlsonNames()) zone else "UTC")
        } else {
          require_clock()
          parsed <- naive_time_from_ticks(ticks, unit, refuse)
          if (base::sum(base::is.na(parsed)) != null_count) {
            refuse("timestamps cannot be represented exactly by the native clock type")
          }
          if (adjusted) clock::as_sys_time(parsed) else parsed
        }
      } else if (base::inherits(type, "DurationType")) {
        unit <- c("s", "ms", "us", "ns")[[type$unit() + 1L]]
        scale <- c(s = 1, ms = 1000, us = 1000000, ns = 1000000000)[[unit]]
        ticks <- column$cast(arrow::int64())$cast(arrow::float64(), safe = FALSE)$as_vector()
        seconds <- ticks / scale
        if (base::any(base::abs(ticks) >= 2251799813685248 | base::round(seconds * scale) != ticks, na.rm = TRUE)) {
          refuse("duration ticks exceed the exact native reader range")
        }
        base::structure(seconds, class = "difftime", units = "secs")
      } else if (kind %in% c("int64", "uint64")) {
        require_package("bit64", message = "R Parquet integer64 input requires bit64. Run install.packages('bit64') in the selected R runtime, then reopen the file.")
        downcast <- base::options(arrow.int64_downcast = FALSE)
        native <- base::tryCatch(column$cast(arrow::int64())$as_vector(),
          error = function(error) refuse("unsigned values exceed the native signed integer range"), finally = base::options(downcast))
        if (!base::inherits(native, "integer64")) native <- bit64::as.integer64(native)
        if (base::sum(base::is.na(native)) != null_count) refuse("native integer missing sentinels are present source values")
        native
      } else if (kind %in% c("int8", "int16", "int32", "uint8", "uint16", "uint32")) {
        native <- column$as_vector()
        if (base::sum(base::is.na(native)) != null_count) refuse("native integer missing sentinels are present source values")
        if (base::any(native < -.Machine$integer.max | native > .Machine$integer.max, na.rm = TRUE)) refuse("integer values exceed the native signed integer range")
        base::as.integer(native)
      } else if (kind %in% c("date32[day]", "date64[ms]")) {
        native <- column$as_vector()
        if (!base::inherits(native, "Date") || base::sum(base::is.na(native)) != null_count) refuse("dates cannot be represented exactly by the native reader")
        base::structure(base::as.double(native), class = "Date")
      } else if (index %in% dictionary_text && base::inherits(type, "DictionaryType") && type$value_type$ToString() == "string") {
        codes <- column$as_vector()
        if (!base::is.factor(codes)) refuse("dictionary values are not a supported native factor")
        levels <- base::attr(codes, "levels", exact = TRUE)
        base::attributes(codes) <- NULL
        levels[codes]
      } else if (base::inherits(type, "DictionaryType") && type$value_type$ToString() == "string") {
        native <- column$as_vector()
        if (!base::is.factor(native)) refuse("dictionary values are not a supported native factor")
        native
      } else if (kind %in% c("string", "bool", "float", "double")) {
        column$as_vector()
      } else {
        refuse("only supported flat scalar columns can be opened in native R")
      }
      result[[index]] <- value
    }
    base::structure(result, class = "data.frame", row.names = base::.set_row_names(table$num_rows))
  }

  load_jsonl_source <- function(path, require_package = openwrangler_r_frame_contract$require_package) {
    if (!base::requireNamespace("jsonlite", quietly = TRUE)) {
      base::stop("R JSONL input requires jsonlite. Run install.packages('jsonlite') in the selected R runtime, then reopen the file.", call. = FALSE)
    }
    connection <- base::file(path, open = "rt", encoding = "UTF-8")
    base::on.exit(base::close(connection), add = TRUE)
    chunks <- list()
    line_number <- 0
    repeat {
      lines <- base::withCallingHandlers(base::readLines(connection, n = 1024L, warn = FALSE),
        warning = function(warning) base::stop(base::conditionMessage(warning), call. = FALSE))
      if (!base::length(lines)) break
      line_positions <- base::which(base::nzchar(base::trimws(lines)))
      text <- lines[line_positions]
      if (!base::length(text)) {
        line_number <- line_number + base::length(lines)
        next
      }
      escapes <- base::gsub(r"{\\\\}", "", text, perl = TRUE)
      invalid <- !base::validUTF8(text) | !base::grepl("^[[:space:]]*\\{", text) |
        base::grepl(r"{\\[uU]0000|\\u[dD][89aAbB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<!\\u[dD][89aAbB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}}", escapes, perl = TRUE)
      if (base::any(invalid)) base::stop(base::sprintf("JSONL line %.0f must be a JSON object with valid Unicode and no NUL text", line_number + line_positions[[base::which(invalid)[[1L]]]]), call. = FALSE)
      invalid_block <- function() {
        invalid <- base::which(!base::vapply(text, jsonlite::validate, logical(1L)))
        position <- if (base::length(invalid)) invalid[[1L]] else 1L
        base::stop(base::sprintf("JSONL line %.0f is not one valid JSON object", line_number + line_positions[[position]]), call. = FALSE)
      }
      records <- base::tryCatch(jsonlite::fromJSON(base::paste0("[", base::paste(text, collapse = ","), "]"), simplifyVector = FALSE), error = function(error) invalid_block())
      if (base::length(records) != base::length(text)) invalid_block()
      tokens <- base::regmatches(text, base::gregexpr(r"{"(?:[^"\\]|\\.)*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?}", text, perl = TRUE))
      records <- base::lapply(base::seq_along(records), function(index) {
        record <- records[[index]]
        if (!base::is.list(record) || base::anyDuplicated(base::names(record))) {
          base::stop(base::sprintf("JSONL line %.0f has duplicate or unsupported fields", line_number + line_positions[[index]]), call. = FALSE)
        }
        kinds <- base::vapply(record, base::typeof, character(1L), USE.NAMES = FALSE)
        if (base::any(!kinds %in% c("NULL", "integer", "double", "character", "logical") | (kinds != "NULL" & base::lengths(record) != 1L))) base::stop(base::sprintf("JSONL line %.0f contains nested values; native R requires scalar columns", line_number + line_positions[[index]]), call. = FALSE)
        kinds[kinds == "NULL"] <- "missing"
        kinds[kinds %in% c("integer", "double")] <- "number"
        # Retain numeric lexemes before JSON parsing can round integers or erase negative zero.
        numbers <- tokens[[index]][!base::startsWith(tokens[[index]], '"')]
        numeric_fields <- base::which(kinds == "number")
        if (base::length(numbers) != base::length(numeric_fields)) base::stop("JSONL contains an unsupported numeric literal", call. = FALSE)
        record[numeric_fields] <- numbers
        base::attr(record, "json_kinds") <- kinds
        record
      })
      names <- base::unique(base::unlist(base::lapply(records, base::names), use.names = FALSE))
      positions <- base::lapply(records, function(record) base::match(names, base::names(record)))
      kind_rows <- base::lapply(base::seq_along(records), function(row) {
        kinds <- base::attr(records[[row]], "json_kinds")[positions[[row]]]
        kinds[base::is.na(kinds)] <- "missing"
        kinds
      })
      kind_matrix <- base::do.call(base::rbind, kind_rows)
      value_matrix <- base::do.call(base::rbind, base::lapply(base::seq_along(records), function(row) {
        values <- records[[row]][positions[[row]]]
        values[kind_rows[[row]] == "missing"] <- list(NA)
        values
      }))
      chunk_kinds <- character(base::length(names))
      chunk <- base::lapply(base::seq_along(names), function(column) {
        kinds <- kind_matrix[, column]
        present <- base::unique(kinds[kinds != "missing"])
        if (base::length(present) > 1L) base::stop("JSONL column contains mixed scalar types; native R requires one scalar type per column", call. = FALSE)
        chunk_kinds[[column]] <<- if (base::length(present)) present else "missing"
        base::unlist(value_matrix[, column], use.names = FALSE)
      })
      chunks[[base::length(chunks) + 1L]] <- base::structure(chunk, names = names, json_kinds = chunk_kinds, rows = base::length(records))
      line_number <- line_number + base::length(lines)
    }
    row_count <- base::sum(base::vapply(chunks, base::attr, integer(1L), "rows"))
    names <- base::unique(base::unlist(base::lapply(chunks, base::names), use.names = FALSE))
    columns <- base::lapply(names, function(name) {
      positions <- base::vapply(chunks, function(chunk) base::match(name, base::names(chunk)), integer(1L))
      kinds <- base::vapply(base::seq_along(chunks), function(index) {
        if (base::is.na(positions[[index]])) "missing" else base::attr(chunks[[index]], "json_kinds")[[positions[[index]]]]
      }, character(1L))
      present <- base::unique(kinds[kinds != "missing"])
      if (base::length(present) > 1L) base::stop("JSONL column contains mixed scalar types; native R requires one scalar type per column", call. = FALSE)
      if (!base::length(present)) return(base::rep(NA, row_count))
      values <- base::unlist(base::lapply(base::seq_along(chunks), function(index) {
        if (base::is.na(positions[[index]])) base::rep(NA, base::attr(chunks[[index]], "rows")) else chunks[[index]][[positions[[index]]]]
      }), use.names = FALSE)
      if (present != "number") return(values)
      text <- values
      numbers <- base::as.double(text)
      if (base::any(!base::is.finite(numbers) & !base::is.na(text))) base::stop("JSONL number is outside the finite native R range", call. = FALSE)
      if (base::any(numbers == 0 & !base::grepl("^-?0(\\.0+)?([eE][+-]?[0-9]+)?$", text), na.rm = TRUE)) base::stop("JSONL number underflows the native R range", call. = FALSE)
      integer_text <- base::is.na(text) | base::grepl("^-?[0-9]+$", text)
      if (base::any(integer_text & base::abs(numbers) > 9007199254740991, na.rm = TRUE)) {
        if (!base::all(integer_text) || base::any(text == "-0", na.rm = TRUE)) base::stop("JSONL cannot mix large exact integers with floating-point values or negative zero in one native R column", call. = FALSE)
        require_package("bit64", message = "R JSONL integer64 input requires bit64. Run install.packages('bit64') in the selected R runtime, then reopen the file.")
        integers <- base::suppressWarnings(bit64::as.integer64(text))
        canonical <- base::sub("^-0$", "0", text)
        if (base::any((base::is.na(integers) | base::as.character(integers) != canonical) & !base::is.na(text))) base::stop("JSONL integer cannot be represented exactly as native integer64", call. = FALSE)
        return(integers)
      }
      if (base::all(integer_text) && !base::any(text == "-0", na.rm = TRUE) &&
          base::all(numbers >= -.Machine$integer.max & numbers <= .Machine$integer.max, na.rm = TRUE)) return(base::as.integer(numbers))
      numbers
    })
    base::structure(columns, names = if (base::is.null(names)) character() else names, class = "data.frame", row.names = base::.set_row_names(row_count))
  }

  excel_sheet_names <- function(path, require_readxl = openwrangler_r_frame_contract$require_readxl) {
    require_readxl()
    sheets <- readxl::excel_sheets(path)
    if (!base::is.character(sheets) || !base::length(sheets) || base::length(sheets) > 4096L ||
        base::anyNA(sheets) || base::any(!base::validUTF8(sheets)) || base::any(!base::nzchar(sheets)) ||
        base::anyDuplicated(sheets) || base::sum(base::nchar(sheets, type = "bytes")) > 65536L ||
        base::any(base::vapply(sheets, function(name) base::sum(1L + (base::utf8ToInt(name) > 65535L)), integer(1L)) > 1024L)) {
      base::stop("Excel sheet names exceed the supported metadata bounds", call. = FALSE)
    }
    sheets
  }

  load_excel_source <- function(path, sheet = 1, require_readxl = openwrangler_r_frame_contract$require_readxl) {
    sheets <- excel_sheet_names(path, require_readxl)
    if (base::is.character(sheet)) {
      if (base::length(sheet) != 1L || base::is.na(sheet) || !sheet %in% sheets) base::stop("The selected Excel sheet is unavailable", call. = FALSE)
    } else if (!base::is.numeric(sheet) || base::length(sheet) != 1L || base::is.na(sheet) || sheet < 1 || sheet > base::length(sheets) || sheet != base::floor(sheet)) {
      base::stop("The selected Excel sheet index is unavailable", call. = FALSE)
    }
    cells <- base::withCallingHandlers(
      readxl::read_excel(path, sheet = sheet, col_types = "list", na = "", trim_ws = FALSE,
        progress = FALSE, .name_repair = "minimal"),
      warning = function(warning) base::stop(base::conditionMessage(warning), call. = FALSE)
    )
    columns <- base::lapply(base::seq_along(cells), function(position) {
      values <- cells[[position]]
      kinds <- base::vapply(values, function(value) {
        if (base::length(value) != 1L || base::is.list(value)) base::stop("Excel contains an unsupported cell", call. = FALSE)
        if (base::is.na(value)) return("missing")
        if (base::identical(base::class(value), c("POSIXct", "POSIXt"))) return("datetime")
        if (base::is.object(value)) base::stop("Excel contains an unsupported cell class", call. = FALSE)
        if (base::is.numeric(value)) return("number")
        if (base::is.logical(value)) return("logical")
        if (base::is.character(value)) return("text")
        base::stop("Excel contains an unsupported cell type", call. = FALSE)
      }, character(1L), USE.NAMES = FALSE)
      present <- base::unique(kinds[kinds != "missing"])
      if (base::length(present) > 1L) base::stop(base::sprintf("Excel column %d contains mixed cell types; native R requires one scalar type per column", position), call. = FALSE)
      if (!base::length(present)) return(base::rep(NA, base::length(values)))
      if (present == "text") return(base::vapply(values, function(value) if (base::is.na(value)) NA_character_ else value, character(1L), USE.NAMES = FALSE))
      if (present == "logical") return(base::vapply(values, function(value) if (base::is.na(value)) NA else value, logical(1L), USE.NAMES = FALSE))
      numbers <- base::vapply(values, function(value) if (base::is.na(value)) NA_real_ else base::as.double(value), double(1L), USE.NAMES = FALSE)
      if (present == "datetime") return(base::structure(numbers, class = c("POSIXct", "POSIXt"), tzone = "UTC"))
      numbers
    })
    base::structure(columns, names = base::names(cells), class = "data.frame", row.names = base::.set_row_names(base::nrow(cells)))
  }

  strip_ecosystem_column_metadata <- function(column) {
    for (attribute in c("format.spss", "format.stata", "format.sas", "display_width", "width", "label", "format", "na_values", "na_range")) {
      if (!base::is.null(base::attr(column, attribute, exact = TRUE))) base::attr(column, attribute) <- NULL
    }
    if (!base::is.list(column) && !base::is.null(base::names(column))) base::names(column) <- NULL
    column
  }

  normalize_ecosystem_frame <- function(value, label, maximum_columns) {
    if (!base::is.data.frame(value)) {
      base::stop(base::sprintf("%s did not contain a data frame.", label), call. = FALSE)
    }
    frame <- base::as.data.frame(value, stringsAsFactors = FALSE, optional = TRUE)
    if (base::ncol(frame) > maximum_columns) {
      base::stop(base::sprintf("%s has %s columns, more than the %s that Open Wrangler reads in R.",
        label, base::ncol(frame), base::format(maximum_columns, big.mark = ",")), call. = FALSE)
    }
    columns <- base::vector("list", base::ncol(frame))
    base::names(columns) <- base::names(frame)
    for (index in base::seq_along(frame)) {
      column <- frame[[index]]
      if (base::inherits(column, "haven_labelled") || base::inherits(column, "haven_labelled_spss")) {
        if (!base::requireNamespace("haven", quietly = TRUE)) {
          base::stop("Labelled input columns require the haven package. Run install.packages('haven') in the selected R runtime, then reopen the file.", call. = FALSE)
        }
        labels <- base::attr(column, "labels", exact = TRUE)
        if (!base::is.null(labels) && base::length(labels) > 0L && !base::anyDuplicated(labels)) {
          column <- haven::as_factor(column, levels = "labels")
        } else {
          column <- haven::zap_labels(column)
        }
      }
      columns[[index]] <- strip_ecosystem_column_metadata(column)
    }
    base::structure(
      columns,
      class = "data.frame",
      row.names = base::.set_row_names(base::nrow(frame))
    )
  }

  load_rds_source <- function(path, maximum_columns) {
    value <- tryCatch(base::readRDS(path), error = function(error) {
      base::stop("R could not read the RDS file.", call. = FALSE)
    })
    normalize_ecosystem_frame(value, "RDS input", maximum_columns)
  }

  load_rdata_source <- function(path, maximum_columns) {
    environment <- base::new.env(parent = base::baseenv())
    loaded <- tryCatch(base::load(path, envir = environment), error = function(error) {
      base::stop("R could not read the RData file.", call. = FALSE)
    })
    if (base::length(loaded) != 1L) {
      base::stop("RData input must contain exactly one data frame. Save the data frame as an RDS file or use an RData file with one object.", call. = FALSE)
    }
    normalize_ecosystem_frame(base::get(loaded[[1L]], envir = environment, inherits = FALSE), "RData input", maximum_columns)
  }

  load_haven_source <- function(path, haven_format, maximum_columns,
      require_package = openwrangler_r_frame_contract$require_package) {
    require_package("haven", message = "SPSS, Stata and SAS input requires haven. Run install.packages('haven') in the selected R runtime, then reopen the file.")
    value <- tryCatch(base::switch(haven_format,
      sav = haven::read_sav(path),
      dta = haven::read_dta(path),
      sas7bdat = haven::read_sas(path)
    ), error = function(error) {
      base::stop(base::sprintf("R could not read the %s file.",
        base::switch(haven_format, sav = "SPSS", dta = "Stata", sas7bdat = "SAS")), call. = FALSE)
    })
    normalize_ecosystem_frame(value, "Haven input", maximum_columns)
  }

  load_sqlite_source <- function(path, sqlite_table, maximum_columns,
      require_package = openwrangler_r_frame_contract$require_package) {
    require_package("RSQLite", message = "SQLite input requires RSQLite. Run install.packages('RSQLite') in the selected R runtime, then reopen the file.")
    if (!base::file.exists(path) || base::dir.exists(path)) {
      base::stop("The SQLite database file is not available.", call. = FALSE)
    }
    if (!base::is.character(sqlite_table) || base::length(sqlite_table) != 1L || base::is.na(sqlite_table) ||
        !base::nzchar(sqlite_table) || base::nchar(sqlite_table, type = "chars") > 1024L ||
        base::grepl("[\\x00-\\x1f]", sqlite_table, perl = TRUE)) {
      base::stop("SQLite table names must be bounded non-empty strings without control characters.", call. = FALSE)
    }
    if (base::startsWith(base::tolower(sqlite_table), "sqlite_")) {
      base::stop("SQLite internal tables cannot be opened.", call. = FALSE)
    }
    read_only_flags <- base::tryCatch(
      base::get("SQLITE_RO", envir = base::asNamespace("RSQLite"), inherits = FALSE),
      error = function(error) 1L
    )
    connection <- tryCatch(DBI::dbConnect(RSQLite::SQLite(), dbname = path, flags = base::as.integer(read_only_flags)),
      error = function(error) {
        base::stop("R could not open the SQLite database read-only.", call. = FALSE)
      })
    base::on.exit(base::suppressWarnings(DBI::dbDisconnect(connection)), add = TRUE)
    tryCatch({
      DBI::dbExecute(connection, "PRAGMA query_only = ON")
      literal <- DBI::dbQuoteString(connection, sqlite_table)
      found <- DBI::dbGetQuery(connection,
        base::paste0("SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ", literal))
      if (base::nrow(found) != 1L) {
        base::stop(base::sprintf("SQLite table or view %s is not available in the selected database.",
          base::encodeString(sqlite_table, quote = "\"")), call. = FALSE)
      }
      value <- DBI::dbGetQuery(connection,
        base::paste0("SELECT * FROM ", DBI::dbQuoteIdentifier(connection, sqlite_table)))
    }, openwrangler_sqlite_error = function(error) base::stop(error))
    normalize_ecosystem_frame(value, "SQLite table input", maximum_columns)
  }

  is_absolute_local_path <- function(path) {
    if (.Platform$OS.type == "windows") {
      grepl("^[A-Za-z]:[/\\\\]", path, perl = TRUE) ||
        (grepl("^[/\\\\]{2}[^/\\\\]+[/\\\\][^/\\\\]+(?:[/\\\\]|\\z)", path, perl = TRUE) &&
          !grepl("^[/\\\\]{2}[?.][/\\\\]", path, perl = TRUE))
    } else startsWith(path, "/")
  }

  validate_file_source <- function(source) {
    source <- exact_record(
      source,
      c("path", "format"),
      "file source",
      c("header", "delimiter", "encoding", "quoteChar", "skipRows", "decimalSeparator", "naValues", "commentPrefix", "rowLimit", "sheetName", "sheetIndex", "datasetFormat", "glob", "hivePartitioning", "havenFormat", "sqliteTable")
    )
    source$path <- bounded_text(source$path, "file source.path", 65536L)
    if (!is_absolute_local_path(source$path) || grepl("[\r\n]", source$path)) abort("invalid_source", "R files require an absolute local path")
    source$format <- bounded_text(source$format, "file source.format", 16L)
    if (identical(source$format, "csv")) {
      source <- exact_record(
        source,
        c("path", "format", "header", "delimiter", "encoding", "quoteChar"),
        "CSV file source",
        c("skipRows", "decimalSeparator", "naValues", "commentPrefix", "rowLimit")
      )
      if (!is.logical(source$header) || length(source$header) != 1L || is.na(source$header)) abort("invalid_source", "R CSV header must be logical")
      source$delimiter <- bounded_text(source$delimiter, "file source.delimiter", 1L)
      source$quoteChar <- bounded_text(source$quoteChar, "file source.quoteChar", 1L)
      source$encoding <- bounded_text(source$encoding, "file source.encoding", 16L)
      if (!source$encoding %in% c("utf-8", "utf8-lossy", "utf-16le", "utf-16be", "iso-8859-1", "windows-1252")) abort("invalid_source", "R CSV encoding is unsupported")
      if (!grepl("^[\\t -~]\\z", source$delimiter, perl = TRUE) || !grepl("^[\\t -~]\\z", source$quoteChar, perl = TRUE) || source$delimiter == source$quoteChar) abort("invalid_source", "R CSV requires different ASCII delimiter and quote characters, without record endings")
      if ("skipRows" %in% names(source)) {
        if (!is.numeric(source$skipRows) || length(source$skipRows) != 1L || is.na(source$skipRows) || source$skipRows < 0 || source$skipRows > 1000000 || source$skipRows != floor(source$skipRows)) abort("invalid_source", "R CSV skipRows must be an integer between 0 and 1,000,000")
        source$skipRows <- as.integer(source$skipRows)
      }
      if ("decimalSeparator" %in% names(source)) {
        if (!is.character(source$decimalSeparator) || length(source$decimalSeparator) != 1L || !source$decimalSeparator %in% c(".", ",")) abort("invalid_source", "R CSV decimalSeparator must be '.' or ','")
      }
      if ("commentPrefix" %in% names(source)) {
        source$commentPrefix <- bounded_text(source$commentPrefix, "file source.commentPrefix", 1L)
        if (!grepl("^[\\t -~]\\z", source$commentPrefix, perl = TRUE)) abort("invalid_source", "R CSV commentPrefix must be a single ASCII character")
      }
      if ("naValues" %in% names(source)) {
        na_vals <- if (is.list(source$naValues)) unlist(source$naValues, use.names = FALSE) else source$naValues
        if (length(na_vals) == 0L) {
          source$naValues <- character()
        } else if (!is.character(na_vals) || anyNA(na_vals) || length(na_vals) > 32L || any(nchar(na_vals, type = "chars") > 64L)) {
          abort("invalid_source", "R CSV naValues must be up to 32 bounded strings")
        } else {
          source$naValues <- as.character(na_vals)
        }
      }
      if ("rowLimit" %in% names(source)) {
        if (!is.numeric(source$rowLimit) || length(source$rowLimit) != 1L || is.na(source$rowLimit) || source$rowLimit < 1 || source$rowLimit > 10000000 || source$rowLimit != floor(source$rowLimit)) abort("invalid_source", "R CSV rowLimit must be an integer between 1 and 10,000,000")
        source$rowLimit <- as.integer(source$rowLimit)
      }
    } else if (source$format %in% c("parquet", "jsonl")) {
      source <- exact_record(source, c("path", "format"), "file source")
    } else if (identical(source$format, "dataset")) {
      source <- exact_record(source, c("path", "format", "datasetFormat", "glob", "hivePartitioning"), "dataset file source")
      source$datasetFormat <- bounded_text(source$datasetFormat, "dataset file source.datasetFormat", 16L)
      if (!source$datasetFormat %in% c("parquet", "csv", "tsv")) abort("invalid_source", "R dataset format must be parquet, csv or tsv")
      source$glob <- bounded_text(source$glob, "dataset file source.glob", 1024L)
      if (!nzchar(source$glob) || startsWith(source$glob, "/") || grepl("^[A-Za-z]:", source$glob) ||
          endsWith(source$glob, "/") || grepl("[\r\n\\\\]", source$glob, perl = TRUE) ||
          any(charToRaw(source$glob) == as.raw(0L))) {
        abort("invalid_source", "R dataset glob must be a portable relative file pattern")
      }
      segments <- strsplit(source$glob, "/", fixed = TRUE)[[1L]]
      if (any(!nzchar(segments) | segments %in% c(".", ".."))) abort("invalid_source", "R dataset glob must use portable path segments")
      extension <- switch(source$datasetFormat, parquet = ".parquet", csv = ".csv", tsv = ".tsv")
      if (!endsWith(tolower(source$glob), extension)) abort("invalid_source", "R dataset glob must match its dataset format")
      if (!is.logical(source$hivePartitioning) || length(source$hivePartitioning) != 1L || is.na(source$hivePartitioning)) {
        abort("invalid_source", "R dataset hivePartitioning must be logical")
      }
      if (isTRUE(source$hivePartitioning) && !identical(source$datasetFormat, "parquet")) {
        abort("invalid_source", "R Hive partitioning is supported for Parquet datasets only")
      }
    } else if (identical(source$format, "excel")) {
      if (identical("sheetName" %in% names(source), "sheetIndex" %in% names(source))) abort("invalid_source", "R Excel requires exactly one sheet name or index")
      if ("sheetName" %in% names(source)) {
        source <- exact_record(source, c("path", "format", "sheetName"), "Excel file source")
        source$sheetName <- bounded_text(source$sheetName, "file source.sheetName", 65536L)
        if (identical(source$sheetName, "")) abort("invalid_source", "R Excel sheet name must not be empty")
      } else {
        source <- exact_record(source, c("path", "format", "sheetIndex"), "Excel file source")
        source$sheetIndex <- whole_number(source$sheetIndex, "file source.sheetIndex", 9007199254740991)
      }
    } else if (source$format %in% c("rds", "rdata")) {
      source <- exact_record(source, c("path", "format"), "R ecosystem file source")
      extension <- tolower(sub("^.*\\.", "", basename(source$path)))
      expected <- if (identical(source$format, "rds")) "rds" else c("rda", "rdata")
      if (!extension %in% expected) abort("invalid_source", if (identical(source$format, "rds")) "RDS files must end in .rds" else "RData files must end in .rda or .RData")
    } else if (identical(source$format, "haven")) {
      source <- exact_record(source, c("path", "format", "havenFormat"), "Haven file source")
      source$havenFormat <- bounded_text(source$havenFormat, "Haven file source.havenFormat", 16L)
      if (!source$havenFormat %in% c("sav", "dta", "sas7bdat")) abort("invalid_source", "Haven format must be sav, dta or sas7bdat")
      extension <- tolower(sub("^.*\\.", "", basename(source$path)))
      if (!identical(extension, source$havenFormat)) abort("invalid_source", "Haven file extension does not match the selected format")
    } else if (identical(source$format, "sqlite")) {
      source <- exact_record(source, c("path", "format", "sqliteTable"), "SQLite file source")
      source$sqliteTable <- bounded_text(source$sqliteTable, "SQLite file source.sqliteTable", 1024L)
      if (!nzchar(source$sqliteTable) || grepl("[\\x00-\\x1f]", source$sqliteTable, perl = TRUE)) {
        abort("invalid_source", "SQLite table names must be non-empty and contain no control characters")
      }
      extension <- tolower(sub("^.*\\.", "", basename(source$path)))
      if (!extension %in% c("sqlite", "db")) abort("invalid_source", "SQLite files must end in .sqlite or .db")
    } else {
      abort("invalid_source", "R file format is unsupported")
    }
    source
  }

  is_symlink_path <- function(path) {
    link <- Sys.readlink(path)
    !is.na(link) && nzchar(link)
  }

  resolve_dataset_source_files <- function(source) {
    base <- normalizePath(source$path, winslash = "/", mustWork = TRUE)
    if (!dir.exists(base)) stop("The R dataset path is not a directory.", call. = FALSE)
    segments <- strsplit(source$glob, "/", fixed = TRUE)[[1L]]
    matches <- character()
    walk <- function(relative_dir, pattern_index) {
      dir_path <- if (nzchar(relative_dir)) file.path(base, relative_dir) else base
      entries <- list.files(dir_path, all.files = TRUE, no.. = TRUE)
      entries <- sort(entries, method = "radix")
      segment <- segments[[pattern_index]]
      last <- pattern_index == length(segments)
      entry_regex <- utils::glob2rx(segment, trim.head = FALSE, trim.tail = FALSE)
      if (last) {
        for (name in entries) {
          if (startsWith(name, ".") && !startsWith(segment, ".")) next
          if (!grepl(entry_regex, name, perl = TRUE)) next
          full <- file.path(dir_path, name)
          if (dir.exists(full) || !file.exists(full)) next
          matches[[length(matches) + 1L]] <<- if (nzchar(relative_dir)) paste0(relative_dir, "/", name) else name
        }
        return(invisible(NULL))
      }
      if (identical(segment, "**")) {
        walk(relative_dir, pattern_index + 1L)
        for (name in entries) {
          if (startsWith(name, ".")) next
          full <- file.path(dir_path, name)
          if (dir.exists(full) && !is_symlink_path(full)) {
            walk(if (nzchar(relative_dir)) paste0(relative_dir, "/", name) else name, pattern_index)
          }
        }
        return(invisible(NULL))
      }
      for (name in entries) {
        if (startsWith(name, ".") && !startsWith(segment, ".")) next
        if (!grepl(entry_regex, name, perl = TRUE)) next
        full <- file.path(dir_path, name)
        if (dir.exists(full) && !is_symlink_path(full)) {
          walk(if (nzchar(relative_dir)) paste0(relative_dir, "/", name) else name, pattern_index + 1L)
        }
      }
      invisible(NULL)
    }
    walk("", 1L)
    if (!length(matches)) stop(sprintf("No files match %s in the selected R dataset directory.", source$glob), call. = FALSE)
    matches <- sort(matches, method = "radix")
    prefix <- paste0(base, "/")
    paths <- vapply(matches, function(relative) {
      requested <- file.path(base, relative)
      resolved <- tryCatch(normalizePath(requested, winslash = "/", mustWork = TRUE), error = function(error) NA_character_)
      if (is.na(resolved) || !startsWith(resolved, prefix) || dir.exists(resolved) || !file.exists(resolved)) {
        stop(sprintf("Dataset file %s is unavailable or resolves outside the selected directory.", relative), call. = FALSE)
      }
      resolved
    }, character(1L), USE.NAMES = FALSE)
    list(base = base, paths = unname(paths), relative = unname(matches))
  }

  arrow_dataset_format <- function(dataset_format) {
    switch(dataset_format, parquet = "parquet", csv = "csv", tsv = "tsv")
  }

  load_dataset_source <- function(source, maximum_columns) {
    openwrangler_r_frame_contract$require_arrow()
    resolved <- resolve_dataset_source_files(source)
    base <- resolved$base
    paths <- resolved$paths
    format_name <- arrow_dataset_format(source$datasetFormat)
    all_files <- list.files(base, recursive = TRUE, all.files = TRUE, no.. = TRUE, full.names = TRUE)
    if (length(all_files)) all_files <- all_files[!dir.exists(all_files)]
    all_normalized <- if (length(all_files)) normalizePath(all_files, winslash = "/", mustWork = TRUE) else character()
    full_directory <- length(all_files) == length(paths) && setequal(all_normalized, paths)
    strip_tibble <- function(frame) {
      frame <- base::as.data.frame(frame)
      base::class(frame) <- "data.frame"
      frame
    }
    if (full_directory) {
      dataset <- arrow::open_dataset(
        base,
        format = format_name,
        partitioning = if (isTRUE(source$hivePartitioning)) arrow::hive_partition() else NULL
      )
      frame <- strip_tibble(as.data.frame(dataset))
    } else if (isTRUE(source$hivePartitioning)) {
      relative <- setNames(resolved$relative, paths)
      keys <- character()
      values_by_file <- list()
      for (path in paths) {
        segments <- strsplit(relative[[path]], "/", fixed = TRUE)[[1L]]
        segments <- segments[-length(segments)]
        values <- list()
        for (segment in segments) {
          if (!grepl("=", segment, fixed = TRUE)) next
          key <- sub("=.*$", "", segment)
          value <- sub("^[^=]*=", "", segment)
          if (!nzchar(key)) next
          if (!key %in% keys) keys <- c(keys, key)
          values[[key]] <- value
        }
        values_by_file[[path]] <- values
      }
      frames <- lapply(paths, function(path) {
        part <- strip_tibble(as.data.frame(arrow::open_dataset(path, format = format_name, partitioning = NULL)))
        for (key in keys) {
          if (key %in% names(part)) stop(sprintf("Dataset partition column %s collides with a data column.", key), call. = FALSE)
          value <- values_by_file[[path]][[key]]
          part[[key]] <- rep(if (is.null(value)) NA_character_ else value, nrow(part))
        }
        part
      })
      if (length(keys)) {
        for (key in keys) {
          column_values <- unlist(lapply(frames, function(frame) as.character(frame[[key]])), use.names = FALSE)
          present <- column_values[!is.na(column_values)]
          if (length(present) && all(grepl("^-?[0-9]+$", present))) {
            numbers <- suppressWarnings(as.numeric(present))
            if (all(is.finite(numbers)) && all(numbers == floor(numbers)) && all(abs(numbers) <= .Machine$integer.max)) {
              for (index in seq_along(frames)) frames[[index]][[key]] <- as.integer(frames[[index]][[key]])
              next
            }
            if (length(present) && all(grepl("^-?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)$", present))) {
              for (index in seq_along(frames)) frames[[index]][[key]] <- as.numeric(frames[[index]][[key]])
              next
            }
          }
          for (index in seq_along(frames)) frames[[index]][[key]] <- as.character(frames[[index]][[key]])
        }
      }
      frame <- do.call(rbind, lapply(frames, strip_tibble))
      row.names(frame) <- NULL
    } else {
      dataset <- arrow::open_dataset(paths, format = format_name, partitioning = NULL)
      frame <- strip_tibble(as.data.frame(dataset))
    }
    if (ncol(frame) > maximum_columns) {
      stop(sprintf("The dataset has %s columns, more than the %s that Open Wrangler reads in R.",
        ncol(frame), format(maximum_columns, big.mark = ",")), call. = FALSE)
    }
    frame
  }

  load_file_source <- function(source, maximum_columns) {
    source <- validate_file_source(source)
    switch(source$format,
      csv = load_csv_source(
        source$path,
        source$header,
        source$delimiter,
        source$encoding,
        source$quoteChar,
        maximum_columns,
        skip_rows = if ("skipRows" %in% names(source)) source$skipRows else 0L,
        decimal_separator = if ("decimalSeparator" %in% names(source)) source$decimalSeparator else ".",
        na_values = if ("naValues" %in% names(source)) source$naValues else NULL,
        comment_prefix = if ("commentPrefix" %in% names(source)) source$commentPrefix else "",
        row_limit = if ("rowLimit" %in% names(source)) source$rowLimit else -1L
      ),
      parquet = load_parquet_source(source$path),
      jsonl = load_jsonl_source(source$path),
      excel = load_excel_source(source$path, if ("sheetName" %in% names(source)) source$sheetName else source$sheetIndex + 1),
      dataset = load_dataset_source(source, maximum_columns),
      rds = load_rds_source(source$path, maximum_columns),
      rdata = load_rdata_source(source$path, maximum_columns),
      haven = load_haven_source(source$path, source$havenFormat, maximum_columns),
      sqlite = load_sqlite_source(source$path, source$sqliteTable, maximum_columns)
    )
  }

  decode_lookup_file <- function(value, label) {
    file <- exact_record(value, c("path", "format"), label)
    format <- bounded_text(file$format, paste0(label, ".format"), 16L)
    extensions <- list(csv = ".csv", tsv = ".tsv", parquet = ".parquet", jsonl = c(".jsonl", ".ndjson"))
    if (!format %in% names(extensions)) abort("invalid_request", sprintf("%s.format must be csv, tsv, parquet or jsonl.", label))
    path <- bounded_text(file$path, paste0(label, ".path"), 16384L)
    if (identical(path, "") || nchar(path, type = "chars") > 4096L) {
      abort("invalid_request", sprintf("%s.path must be a non-empty path of at most 4,096 characters.", label))
    }
    if (!is_absolute_local_path(path)) abort("invalid_request", sprintf("%s.path must be absolute.", label))
    if (!any(endsWith(tolower(path), extensions[[format]]))) {
      abort("invalid_request", sprintf("%s.path must end in %s.", label, paste(extensions[[format]], collapse = " or ")))
    }
    list(path = path, format = format)
  }

  lookup_files <- new.env(parent = emptyenv())
  lookup_files$entries <- list()

  lookup_file_version <- function(path) {
    info <- file.info(path, extra_cols = FALSE)
    if (is.na(info$size) || isTRUE(info$isdir)) return(NULL)
    c(info$size, as.double(info$mtime), as.double(info$ctime))
  }

  # Sessions reuse the two most recent lookup files while each keeps its size and timestamps.
  read_lookup_file <- function(file, frame_contract) {
    key <- paste0(file$format, ":", file$path)
    before <- lookup_file_version(file$path)
    entry <- lookup_files$entries[[key]]
    if (!is.null(entry) && !is.null(before) && identical(entry$version, before)) return(entry$value)
    value <- frame_contract$lookup_columns_helpers$lookup_columns_read(file$path, function() switch(file$format,
      csv = load_csv_source(file$path, TRUE, ",", "utf-8", "\"", frame_contract$limits$columns),
      tsv = load_csv_source(file$path, TRUE, "\t", "utf-8", "\"", frame_contract$limits$columns),
      parquet = load_parquet_source(file$path),
      jsonl = load_jsonl_source(file$path)
    ))
    if (!is.null(before) && identical(lookup_file_version(file$path), before)) {
      entries <- lookup_files$entries[names(lookup_files$entries) != key]
      entries[[key]] <- list(version = before, value = value)
      lookup_files$entries <- utils::tail(entries, 2L)
    }
    value
  }

  }, envir = envir)
}
