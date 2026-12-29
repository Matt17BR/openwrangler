openwrangler_r_frame_contract <- local({
  contract_version <- 7L
  maximum_rows <- .Machine$integer.max
  maximum_columns <- 2048L
  maximum_page_rows <- 1000L
  maximum_page_columns <- 256L
  maximum_page_cells <- 100000L
  maximum_filters <- 64L
  maximum_predicates_per_filter <- 64L
  maximum_selected_values_per_filter <- 10000L
  maximum_sort_rules <- 64L
  maximum_fill_fallback_columns <- 64L
  maximum_fill_directional_gap <- 1000000L
  maximum_profile_columns <- 64L
  maximum_direct_profile_rows <- 100000L
  maximum_profile_chunk_rows <- 65536L
  maximum_top_values <- 10L
  maximum_chart_categories <- 6L
  maximum_histogram_bins <- 20L
  maximum_cached_sort_columns <- 4L
  maximum_sort_cache_bytes <- 32L * 1024L * 1024L
  maximum_file_filter_cache_bytes <- 64L * 1024L * 1024L
  maximum_factor_levels <- 100000L
  maximum_text_bytes <- 8192L
  maximum_operation_output_bytes <- 64L * 1024L * 1024L
  maximum_operation_output_chunk_rows <- 1024L
  character_vector_slot_bytes <- 8L
  native_vector_header_bytes <- 48L
  default_strip_characters <- paste0(
    " \t\n\r\v\f",
    "\u001c\u001d\u001e\u001f",
    "\u0085\u00a0\u1680",
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a",
    "\u2028\u2029\u202f\u205f\u3000"
  )
  maximum_name_bytes <- 1024L
  maximum_step_id_bytes <- 1024L
  maximum_column_id_bytes <- 2048L
  maximum_payload_bytes <- 16L * 1024L * 1024L
  private_row_id_prefix <- "__open_wrangler_internal_row_id_"
  metadata_base_bytes <- 1024L
  column_fixed_bytes <- 512L
  page_base_bytes <- 1024L
  row_fixed_bytes <- 96L
  cell_fixed_bytes <- 96L
  summary_fixed_bytes <- 1024L

  storage_length <- function(value) {
    if (is.list(value) && inherits(value, "clock_time_point")) {
      fields <- unclass(value)
      if (length(fields) != 2L) abort("unsupported-column-storage", "a clock timestamp must have two fields")
      return(length(.subset2(fields, 1L)))
    }
    length(unclass(value))
  }

  require_package <- function(package_name, minimum_version = NULL, message, load_namespace = TRUE) {
    if (!base::is.character(package_name) || base::length(package_name) != 1L || base::is.na(package_name) ||
        !package_name %in% c("arrow", "nanoparquet", "clock", "readxl", "bit64", "dplyr", "data.table", "collapse", "writexl", "haven", "RSQLite")) {
      base::stop("Unknown native R dependency", call. = FALSE)
    }
    namespace_available <- if (base::isTRUE(load_namespace)) {
      base::tryCatch(base::requireNamespace(package_name, quietly = TRUE), error = function(error) FALSE)
    } else base::isNamespaceLoaded(package_name)
    version <- base::tryCatch({
      if (base::isNamespaceLoaded(package_name)) base::getNamespaceVersion(package_name) else utils::packageVersion(package_name)
    }, error = function(error) NULL)
    compatible <- !base::is.null(version) && (base::is.null(minimum_version) ||
      utils::compareVersion(base::as.character(version), minimum_version) >= 0L)
    if ((!base::isTRUE(load_namespace) || namespace_available) && compatible) return(base::invisible(NULL))
    requirement <- base::list(packageName = package_name)
    if (!base::is.null(minimum_version)) requirement$minimumVersion <- minimum_version
    if (!base::is.null(version)) {
      observed <- base::as.character(version)
      if (base::length(observed) == 1L && !base::is.na(observed) && base::nchar(observed, type = "bytes") <= 64L &&
          base::grepl("^[0-9][0-9A-Za-z.+-]*$", observed)) requirement$observedVersion <- observed
    }
    requirement$namespaceAvailable <- base::isTRUE(namespace_available)
    base::stop(base::structure(
      base::list(message = message, call = NULL, code = "missing-package", requirements = base::list(requirement)),
      class = c("openwrangler_native_r_dependency_error", "openwrangler_r_frame_error", "error", "condition")
    ))
  }

  require_arrow <- function(load_namespace = TRUE) {
    require_package("arrow", "23.0.1.1",
      "Native R Parquet requires arrow >= 23.0.1.1. Install or update it with install.packages(\"arrow\"), then restart this R runtime and reopen.",
      load_namespace = load_namespace)
  }

  require_nanoparquet <- function() {
    require_package("nanoparquet", "0.5.1",
      "Native R Parquet metadata and zero-column exports require nanoparquet >= 0.5.1. Install or update it with install.packages(\"nanoparquet\"), then restart this R runtime and reopen.")
  }

  require_readxl <- function() {
    require_package("readxl", "1.4.5",
      "R Excel input requires readxl 1.4.5 or newer. Run install.packages('readxl') in the selected R runtime, then reopen the file.")
  }

  require_writexl <- function() {
    require_package("writexl", "1.5.1",
      "R Excel export requires writexl 1.5.1 or newer. Run install.packages('writexl') in the selected R runtime, then restart this R runtime and reopen.")
  }

  clock_is_column <- function(column) base::inherits(column, "clock_time_point")

  clock_require <- function() {
    require_package("clock", "0.7.4",
      "Exact R timestamps require clock >= 0.7.4. Install or update it with install.packages(\"clock\"), then restart this R runtime and reopen.")
  }

  clock_validate <- function(column, label, validate_values = TRUE) {
    metadata <- base::attributes(column)
    clock <- base::attr(column, "clock", exact = TRUE)
    precision <- base::attr(column, "precision", exact = TRUE)
    expected <- c(if (base::identical(clock, 1L)) "clock_naive_time" else "clock_sys_time",
      "clock_time_point", "clock_rcrd", "vctrs_rcrd", "vctrs_vctr")
    if (!base::is.list(column) || !base::identical(base::class(column), expected) ||
        !base::is.null(base::attributes(metadata$class)) ||
        !(base::identical(clock, 0L) || base::identical(clock, 1L)) ||
        !(base::identical(precision, 8L) || base::identical(precision, 9L) || base::identical(precision, 10L)) ||
        !base::setequal(base::names(metadata), c("names", "class", "precision", "clock")) ||
        base::length(metadata) != 4L ||
        !base::identical(base::attr(column, "names", exact = TRUE), c("lower", "upper"))) {
      abort("unsupported-column-attributes", base::sprintf("%s has unsupported clock timestamp metadata", label))
    }
    fields <- base::unclass(column)
    if (base::length(fields) != 2L ||
        !base::all(base::vapply(fields, function(field) base::is.double(field) && base::is.null(base::attributes(field)), base::logical(1L))) ||
        base::length(fields[[1L]]) != base::length(fields[[2L]])) {
      abort("unsupported-column-storage", base::sprintf("%s has malformed clock timestamp fields", label))
    }
    clock_require()
    if (base::isTRUE(validate_values)) {
      bounds <- if (precision != 10L) {
        digits <- if (precision == 8L) 3L else 6L
        bound <- clock::naive_time_parse(c("0000-01-01T00:00:00",
          base::paste0("9999-12-31T23:59:59.", base::strrep("9", digits))),
          precision = if (precision == 8L) "millisecond" else "microsecond")
        if (clock == 0L) clock::as_sys_time(bound) else bound
      } else NULL
      count <- base::length(fields[[1L]])
      if (count > 0L) for (start in base::seq.int(1, count, by = 65536)) {
        rows <- base::seq.int(start, base::min(start + 65535, count))
        lower <- fields[[1L]][rows]
        upper <- fields[[2L]][rows]
        if (base::any(base::is.na(lower) != base::is.na(upper)) ||
            base::any(base::is.nan(lower) | base::is.nan(upper)) ||
            base::any(!base::is.na(lower) & (!base::is.finite(lower) | lower != base::floor(lower) | lower < 0 | lower > 4294967295)) ||
            base::any(!base::is.na(upper) & (!base::is.finite(upper) | upper != base::floor(upper) | upper < 0 | upper > 4294967295))) {
          abort("unsupported-cell", base::sprintf("%s has invalid clock timestamp storage", label))
        }
        if (!base::is.null(bounds)) {
          values <- column[rows]
          if (base::any(vctrs::vec_compare(values, bounds[1L]) < 0L, na.rm = TRUE) ||
              base::any(vctrs::vec_compare(values, bounds[2L]) > 0L, na.rm = TRUE)) {
            abort("unsupported-cell", base::sprintf("%s has clock timestamps outside supported ISO years 0000 through 9999", label))
          }
        }
      }
    }
    base::invisible(base::length(fields[[1L]]))
  }

  clock_ticks <- function(column) {
    namespace <- base::asNamespace("clock")
    duration <- base::get("as_duration.clock_time_point", namespace, inherits = FALSE)(column)
    base::get("format.clock_duration", namespace, inherits = FALSE)(duration)
  }

  # Both halves of a clock time point are exact doubles, so a complex pair hashes each instant exactly.
  clock_identities <- function(column) {
    fields <- base::unclass(column)
    base::complex(real = fields$lower, imaginary = fields$upper)
  }

  # Formats each distinct instant once, then maps the text back to every row.
  clock_distinct <- function(column, evaluate) {
    identities <- clock_identities(column)
    first <- base::which(!base::duplicated.default(identities))
    if (base::length(first) == base::length(identities)) return(evaluate(column))
    evaluate(vctrs::vec_slice(column, first))[base::match(identities, identities[first])]
  }

  clock_display <- function(column) clock_distinct(column, clock_full_precision_text)

  clock_full_precision_text <- function(column) {
    text <- base::get("format.clock_time_point", base::asNamespace("clock"), inherits = FALSE)(column)
    if (base::identical(base::attr(column, "clock", exact = TRUE), 0L)) {
      text[!base::is.na(text)] <- base::paste0(text[!base::is.na(text)], "Z")
    }
    text
  }

  # Grid and value labels follow Python's isoformat: no zero fraction, microseconds unless nanoseconds are nonzero,
  # and an explicit offset for instants.
  trim_iso_fraction <- function(text) {
    text <- base::sub("\\.(0{3}|0{6}|0{9})$", "", text)
    text <- base::sub("^(.*\\.[0-9]{6})000$", "\\1", text)
    base::sub("^(.*\\.[0-9]{3})$", "\\1000", text)
  }

  clock_display_values <- function(column) {
    text <- trim_iso_fraction(base::get("format.clock_time_point", base::asNamespace("clock"), inherits = FALSE)(column))
    if (base::identical(base::attr(column, "clock", exact = TRUE), 0L)) {
      text[!base::is.na(text)] <- base::paste0(text[!base::is.na(text)], "+00:00")
    }
    text
  }

  # strftime formats exact whole UTC seconds, so %S never rounds up, and %OSn
  # prints n exact fraction digits where base R would truncate a double.
  clock_format <- function(column, format) {
    clock_require()
    clock_distinct(column, function(values) clock_format_values(values, format))
  }

  clock_format_values <- function(column, format) {
    seconds <- clock::time_point_floor(column, "second")
    whole <- base::as.POSIXct(clock::as_sys_time(clock::time_point_cast(seconds, "second")), tz = "UTC")
    digits <- base::switch(base::as.character(base::attr(column, "precision", exact = TRUE)), `8` = 3L, `9` = 6L, `10` = 9L)
    fraction <- base::as.integer(clock::as_duration(column) - clock::as_duration(seconds))
    fraction <- base::paste0(base::formatC(fraction, width = digits, flag = "0", format = "d"), base::strrep("0", 9L - digits))
    part <- function(text) {
      if (base::identical(text, "")) return(base::rep.int("", base::length(whole)))
      base::format.POSIXct(whole, format = text, tz = "UTC", usetz = FALSE)
    }
    tokens <- base::gregexpr("%%|%OS[0-9]", format, perl = TRUE)
    matches <- base::regmatches(format, tokens)[[1L]]
    pieces <- base::regmatches(format, tokens, invert = TRUE)[[1L]]
    result <- base::rep.int("", base::length(whole))
    pending <- pieces[[1L]]
    for (index in base::seq_along(matches)) {
      if (base::identical(matches[[index]], "%%")) {
        pending <- base::paste0(pending, "%%", pieces[[index + 1L]])
        next
      }
      places <- base::as.integer(base::substr(matches[[index]], 4L, 4L))
      subsecond <- if (places == 0L) "" else base::paste0(".", base::substr(fraction, 1L, places))
      result <- base::paste0(result, part(pending), part("%S"), subsecond)
      pending <- pieces[[index + 1L]]
    }
    result <- base::paste0(result, part(pending))
    result[base::is.na(column)] <- NA_character_
    result
  }

  # Offsets from the earliest instant keep nanosecond differences exact in a double for spans up to about 104 days.
  clock_offsets <- function(column) {
    if (base::length(column) == 0L) return(base::double())
    durations <- clock::as_duration(column)
    base::as.double(durations - base::min(durations))
  }

  clock_parse <- function(value, semantics, label) clock_ticks(clock_parse_value(value, semantics, label))[[1L]]

  clock_parse_value <- function(value, semantics, label) {
    clock_require()
    if (!base::is.character(value) || base::length(value) != 1L || base::is.na(value)) {
      abort("invalid-view-value", base::sprintf("%s must be an ISO datetime", label))
    }
    matched <- base::regexec("^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]{1,9})?(Z|[+-][0-9]{2}:?[0-9]{2})?\\z", value, perl = TRUE)
    parts <- base::regmatches(value, matched)[[1L]]
    digits <- base::switch(semantics$precision, millisecond = 3L, microsecond = 6L, nanosecond = 9L)
    if (base::length(parts) == 0L || base::nchar(parts[[4L]]) > digits + 1L ||
        (base::identical(semantics$clock, "naive") && parts[[5L]] != "")) {
      abort("invalid-view-value", base::sprintf("%s must match the timestamp's precision and timezone meaning", label))
    }
    text <- base::paste0(parts[[2L]], "T", parts[[3L]], parts[[4L]])
    parsed <- base::tryCatch({
      if (base::identical(semantics$clock, "naive")) {
        clock::naive_time_parse(text, format = "%Y-%m-%dT%H:%M:%S", precision = semantics$precision)
      } else {
        offset <- if (parts[[5L]] %in% c("", "Z")) "+0000" else base::gsub(":", "", parts[[5L]], fixed = TRUE)
        clock::sys_time_parse(base::paste0(text, offset), format = "%Y-%m-%dT%H:%M:%S%z", precision = semantics$precision)
      }
    }, warning = function(error) NULL, error = function(error) NULL)
    if (base::is.null(parsed) || base::anyNA(parsed)) abort("invalid-view-value", base::sprintf("%s is not a valid datetime", label))
    parsed
  }

  plain_metadata_storage <- function(value) {
    result <- unclass(value)
    attributes(result) <- NULL
    result
  }

  integer64_formula_bindings <- function() {
    if (!requireNamespace("bit64", quietly = TRUE)) {
      abort("missing-package", "bit64 is required for integer64 Formula")
    }
    namespace <- asNamespace("bit64")
    binding_names <- c(
      as_integer = "C_as_integer64_integer",
      as_double = "C_as_double_integer64",
      as_character = "C_as_character_integer64",
      is_na = "C_isna_integer64",
      add = "C_plus_integer64",
      subtract = "C_minus_integer64",
      multiply = "C_times_integer64_integer64",
      modulo = "C_mod_integer64"
    )
    parameter_counts <- c(
      as_integer = 2L,
      as_double = 2L,
      as_character = 2L,
      is_na = 2L,
      add = 3L,
      subtract = 3L,
      multiply = 3L,
      modulo = 3L
    )
    namespace_dlls <- getNamespaceInfo(namespace, "DLLs")
    namespace_routines <- getNamespaceInfo(namespace, "nativeRoutines")
    if (
      !is.list(namespace_dlls) || length(namespace_dlls) != 1L ||
        !is.list(namespace_routines) || length(namespace_routines) != 1L
    ) {
      abort("runtime-error", "bit64 has invalid integer64 Formula native registration metadata")
    }
    dll <- namespace_dlls[[1L]]
    routine_map <- namespace_routines[[1L]]
    dll_fields <- unclass(dll)
    if (
      !inherits(dll, "DLLInfo") || !identical(.subset2(dll_fields, "name"), "bit64") ||
        !identical(.subset2(dll_fields, "dynamicLookup"), FALSE) || !identical(.subset2(dll_fields, "forceSymbols"), TRUE) ||
        !is.character(routine_map) || is.null(names(routine_map))
    ) {
      abort("runtime-error", "bit64 has invalid integer64 Formula native registration metadata")
    }
    native_addresses <- list()
    for (native_binding_name in names(routine_map)) {
      if (
        !exists(native_binding_name, envir = namespace, inherits = FALSE) ||
          bindingIsActive(native_binding_name, namespace)
      ) {
        next
      }
      native_registration <- get(native_binding_name, envir = namespace, inherits = FALSE)
      if (is.list(native_registration) && !is.null(.subset2(unclass(native_registration), "address"))) {
        native_addresses[[native_binding_name]] <- .subset2(unclass(native_registration), "address")
      }
    }
    registrations <- lapply(names(binding_names), function(key) {
      binding_name <- binding_names[[key]]
      native_name <- sub("^C_", "", binding_name)
      if (
        !exists(binding_name, envir = namespace, inherits = FALSE) ||
          bindingIsActive(binding_name, namespace) ||
          !bindingIsLocked(binding_name, namespace)
      ) {
        abort("runtime-error", "bit64 has unavailable or mutable integer64 Formula primitives")
      }
      registration <- get(binding_name, envir = namespace, inherits = FALSE)
      canonical_address <- tryCatch(
        getNativeSymbolInfo(native_name, PACKAGE = .subset2(dll_fields, "info"), withRegistrationInfo = FALSE),
        error = function(error) NULL
      )
      if (
        !identical(.subset2(routine_map, binding_name), native_name) ||
          !identical(class(registration), c("CallRoutine", "NativeSymbolInfo")) ||
          !identical(attr(registration, "names", exact = TRUE), c("name", "address", "dll", "numParameters")) ||
          !identical(.subset2(unclass(registration), "name"), native_name) ||
          !identical(.subset2(unclass(registration), "numParameters"), parameter_counts[[key]]) ||
          !inherits(.subset2(unclass(registration), "address"), "RegisteredNativeSymbol") ||
          !identical(.subset2(unclass(registration), "dll"), dll) ||
          is.null(canonical_address) ||
          !identical(class(canonical_address), c("CallRoutine", "NativeSymbolInfo")) ||
          !identical(.subset2(unclass(canonical_address), "name"), native_name) ||
          !identical(.subset2(unclass(canonical_address), "numParameters"), parameter_counts[[key]]) ||
          !identical(.subset2(unclass(canonical_address), "dll"), dll) ||
          !inherits(.subset2(unclass(canonical_address), "address"), "NativeSymbol")
      ) {
        abort("runtime-error", "bit64 has invalid integer64 Formula primitives")
      }
      other_addresses <- native_addresses[names(native_addresses) != binding_name]
      if (any(vapply(other_addresses, identical, logical(1L), .subset2(unclass(registration), "address")))) {
        abort("runtime-error", "bit64 has replaced integer64 Formula primitive addresses")
      }
      canonical_address
    })
    names(registrations) <- names(binding_names)
    registrations
  }

  integer64_from_integer <- function(values, bindings) {
    result <- .Call(bindings$as_integer, values, double(storage_length(values)))
    value_names <- attr(values, "names", exact = TRUE)
    attributes(result) <- if (is.null(value_names)) {
      list(class = "integer64")
    } else {
      list(class = "integer64", names = value_names)
    }
    result
  }

  integer64_binary <- function(operator, left, right, bindings) {
    left <- if (inherits(left, "integer64")) left else integer64_from_integer(left, bindings)
    right <- if (inherits(right, "integer64")) right else integer64_from_integer(right, bindings)
    left_length <- storage_length(left)
    right_length <- storage_length(right)
    output_length <- if (left_length == 0L || right_length == 0L) 0L else max(left_length, right_length)
    result <- .Call(bindings[[operator]], left, right, double(output_length))
    output_names <- if (left_length == output_length && !is.null(attr(left, "names", exact = TRUE))) {
      attr(left, "names", exact = TRUE)
    } else if (right_length == output_length && !is.null(attr(right, "names", exact = TRUE))) {
      attr(right, "names", exact = TRUE)
    } else {
      NULL
    }
    attributes(result) <- if (is.null(output_names)) {
      list(class = "integer64")
    } else {
      list(class = "integer64", names = output_names)
    }
    result
  }

  integer64_as_double <- function(values, bindings) {
    result <- .Call(bindings$as_double, values, double(storage_length(values)))
    value_names <- attr(values, "names", exact = TRUE)
    if (!is.null(value_names)) attr(result, "names") <- value_names
    result
  }

  integer64_as_character <- function(values, bindings = NULL) {
    if (is.null(bindings)) bindings <- ensure_integer64_bindings()
    .Call(bindings$as_character, values, rep.int(NA_character_, storage_length(values)))
  }

  integer64_subset <- function(values, indices) {
    storage <- unclass(values)
    subset <- storage[indices]
    attributes(subset) <- list(class = "integer64")
    subset
  }

  integer64_missing <- function(bindings) {
    integer64_from_integer(NA_integer_, bindings)
  }

  integer64_force_missing <- function(values, missing, bindings) {
    storage <- unclass(values)
    storage[missing] <- unclass(integer64_missing(bindings))[[1L]]
    value_names <- attr(values, "names", exact = TRUE)
    attributes(storage) <- if (is.null(value_names)) {
      list(class = "integer64")
    } else {
      list(class = "integer64", names = value_names)
    }
    storage
  }

  ensure_integer64_bindings <- function() {
    bindings <- integer64_formula_bindings()
    if (storage_length(integer64_missing(bindings)) != 1L) {
      abort("runtime-error", "bit64 has an invalid integer64 missing value")
    }
    bindings
  }

  integer64_missing_mask <- function(values, bindings = NULL) {
    if (is.null(bindings)) bindings <- integer64_formula_bindings()
    .Call(bindings$is_na, values, logical(storage_length(values)))
  }

  data_table_alloccol_binding <- function() {
    if (!requireNamespace("data.table", quietly = TRUE)) {
      abort("missing-package", "data.table is required")
    }
    namespace <- asNamespace("data.table")
    binding_name <- "Calloccolwrapper"
    native_name <- "Calloccolwrapper"
    namespace_dlls <- getNamespaceInfo(namespace, "DLLs")
    namespace_routines <- getNamespaceInfo(namespace, "nativeRoutines")
    if (
      !is.list(namespace_dlls) || length(namespace_dlls) != 1L ||
        !is.list(namespace_routines) || length(namespace_routines) != 1L ||
        !exists(binding_name, envir = namespace, inherits = FALSE) ||
        bindingIsActive(binding_name, namespace) ||
        !bindingIsLocked(binding_name, namespace)
    ) {
      abort("runtime-error", "data.table has unavailable or mutable append primitives")
    }
    dll <- namespace_dlls[[1L]]
    routine_map <- namespace_routines[[1L]]
    binding <- get(binding_name, envir = namespace, inherits = FALSE)
    dll_fields <- unclass(dll)
    canonical <- tryCatch(
      getNativeSymbolInfo(native_name, PACKAGE = .subset2(dll_fields, "info"), withRegistrationInfo = FALSE),
      error = function(error) NULL
    )
    if (
      !inherits(dll, "DLLInfo") || !identical(.subset2(dll_fields, "name"), "data_table") ||
        !identical(.subset2(dll_fields, "dynamicLookup"), FALSE) ||
        !is.character(routine_map) || !identical(.subset2(routine_map, binding_name), native_name) ||
        !identical(class(binding), c("CallRoutine", "NativeSymbolInfo")) ||
        !identical(attr(binding, "names", exact = TRUE), c("name", "address", "dll", "numParameters")) ||
        !identical(.subset2(unclass(binding), "name"), native_name) || !identical(.subset2(unclass(binding), "numParameters"), -1L) ||
        !identical(.subset2(unclass(binding), "dll"), dll) || !inherits(.subset2(unclass(binding), "address"), "RegisteredNativeSymbol") ||
        is.null(canonical) || !identical(.subset2(unclass(canonical), "name"), native_name) ||
        !identical(.subset2(unclass(canonical), "numParameters"), -1L) || !identical(.subset2(unclass(canonical), "dll"), dll) ||
        !inherits(.subset2(unclass(canonical), "address"), "NativeSymbol")
    ) {
      abort("runtime-error", "data.table has invalid append primitives")
    }
    canonical
  }

  repair_data_table_self_reference <- function(value) {
    .Call(data_table_alloccol_binding(), value, 1024L, FALSE)
  }

  abort <- function(code, message) {
    condition <- structure(
      list(message = message, call = NULL, code = code),
      class = c("openwrangler_r_frame_error", "error", "condition")
    )
    stop(condition)
  }

  json_array <- function(value) {
    I(unname(value))
  }

  new_payload_budget <- function(used = 0) {
    budget <- new.env(parent = emptyenv())
    budget$used <- as.double(used)
    budget
  }

  spend_payload_budget <- function(budget, bytes, label) {
    next_used <- budget$used + as.double(bytes)
    if (!is.finite(next_used) || next_used > maximum_payload_bytes) {
      abort("payload-too-large", sprintf("%s exceeds the %d-byte encoded payload budget", label, maximum_payload_bytes))
    }
    budget$used <- next_used
  }

  spend_operation_output_budget <- function(budget, bytes, label) {
    next_used <- budget$used + as.double(bytes)
    if (!is.finite(next_used) || next_used > maximum_operation_output_bytes) {
      abort(
        "operation-output-too-large",
        sprintf("%s exceeds the %d-byte R operation output budget", label, maximum_operation_output_bytes)
      )
    }
    budget$used <- next_used
  }

  json_string_bytes <- function(value) {
    bytes <- as.integer(charToRaw(value))
    html_slash <- logical(length(bytes))
    if (length(bytes) > 1L) {
      html_slash[-1L] <- bytes[-1L] == 47L & bytes[-length(bytes)] == 60L
    }
    escaped <- sum(ifelse(
      bytes %in% c(8L, 9L, 10L, 12L, 13L, 34L, 92L) | html_slash,
      2L,
      ifelse(bytes < 32L, 6L, 1L)
    ))
    as.double(escaped + 2L)
  }

  spend_json_string <- function(budget, value, label, copies = 1L) {
    spend_payload_budget(budget, json_string_bytes(value) * copies, label)
  }

  json_string_bytes_values <- function(values) {
    bytes <- as.double(nchar(values, type = "bytes")) + 2
    escaped <- is.na(values) | grepl("[\\x00-\\x1F\"\\\\]|</", values, perl = TRUE, useBytes = TRUE)
    bytes[escaped] <- vapply(values[escaped], json_string_bytes, double(1L), USE.NAMES = FALSE)
    bytes
  }

  bounded_utf8 <- function(value, label, maximum_bytes = maximum_text_bytes) {
    if (typeof(value) != "character" || storage_length(value) != 1L) {
      abort("invalid-text", sprintf("%s must be one non-missing string", label))
    }
    value <- .subset2(value, 1L)
    if (is.na(value)) {
      abort("invalid-text", sprintf("%s must be one non-missing string", label))
    }
    encoding <- Encoding(value)
    if (identical(encoding, "bytes")) {
      abort("invalid-text", sprintf("%s uses the bytes encoding", label))
    }
    source_encoding <- if (identical(encoding, "latin1")) "latin1" else "UTF-8"
    converted <- iconv(value, from = source_encoding, to = "UTF-8", sub = NA_character_)
    if (is.na(converted)) {
      abort("invalid-text", sprintf("%s is not valid UTF-8", label))
    }
    if (nchar(converted, type = "bytes") > maximum_bytes) {
      abort("text-too-large", sprintf("%s exceeds %d UTF-8 bytes", label, maximum_bytes))
    }
    converted
  }

  # Converts present values as `check(value, index)` would, converting each distinct value once. When a value is
  # rejected, `check` runs on each distinct value at its first position, so the error names the earliest one.
  bounded_utf8_column <- function(values, check, maximum_bytes = maximum_text_bytes) {
    present <- which(!is.na(values))
    distinct <- unique.default(values[present])
    converted <- bounded_utf8_values(distinct, maximum_bytes)
    if (is.null(converted)) {
      first_positions <- present[match(distinct, values[present])]
      converted <- vapply(seq_along(distinct), function(index) {
        check(distinct[[index]], first_positions[[index]])
      }, character(1L), USE.NAMES = FALSE)
    }
    result <- rep.int(NA_character_, length(values))
    result[present] <- converted[match(values[present], distinct)]
    result
  }

  # NULL when bounded_utf8 would reject any value.
  bounded_utf8_values <- function(values, maximum_bytes = maximum_text_bytes) {
    if (typeof(values) != "character" || anyNA(values)) return(NULL)
    encodings <- Encoding(values)
    if (any(encodings == "bytes")) return(NULL)
    latin1 <- encodings == "latin1"
    converted <- character(length(values))
    converted[latin1] <- iconv(values[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
    converted[!latin1] <- iconv(values[!latin1], from = "UTF-8", to = "UTF-8", sub = NA_character_)
    if (anyNA(converted) || any(nchar(converted, type = "bytes") > maximum_bytes)) return(NULL)
    converted
  }

  bounded_operation_output <- function(value, operation_name) {
    if (!is.character(value) || length(value) != 1L || is.na(value)) {
      abort("internal-error", sprintf("%s returned an invalid R text result", operation_name))
    }
    encoding <- Encoding(value)
    if (identical(encoding, "bytes")) {
      abort("invalid-view-query", sprintf("%s produced invalid UTF-8 text", operation_name))
    }
    source_encoding <- if (identical(encoding, "latin1")) "latin1" else "UTF-8"
    converted <- iconv(value, from = source_encoding, to = "UTF-8", sub = NA_character_)
    if (is.na(converted)) {
      abort("invalid-view-query", sprintf("%s produced invalid UTF-8 text", operation_name))
    }
    if (nchar(converted, type = "bytes") > maximum_text_bytes) {
      abort(
        "operation-output-too-large",
        sprintf("%s would produce text longer than %d UTF-8 bytes", operation_name, maximum_text_bytes)
      )
    }
    converted
  }

  is_canonical_column_id <- function(value) {
    source_match <- regexec("^r:c:(0|[1-9][0-9]*)\\z", value, perl = TRUE)
    source_parts <- regmatches(value, source_match)[[1L]]
    if (length(source_parts) != 0L) {
      ordinal <- suppressWarnings(as.double(source_parts[[2L]]))
      return(is.finite(ordinal) && ordinal < maximum_columns)
    }

    derived_match <- regexec(
      "^c:step:([^\\x00]+):(0|[1-9][0-9]*)\\z",
      value,
      perl = TRUE
    )
    derived_parts <- regmatches(value, derived_match)[[1L]]
    if (length(derived_parts) == 0L) return(FALSE)
    ordinal <- suppressWarnings(as.double(derived_parts[[3L]]))
    nchar(derived_parts[[2L]], type = "bytes") <= maximum_step_id_bytes &&
      is.finite(ordinal) &&
      ordinal < maximum_columns
  }

  bounded_text_array <- function(values, label, maximum_bytes = maximum_text_bytes, budget = NULL) {
    if (typeof(values) != "character") {
      abort("invalid-text", sprintf("%s must be a character vector", label))
    }
    converted <- vapply(seq_len(storage_length(values)), function(index) {
      item_label <- sprintf("%s[%d]", label, index)
      item <- bounded_utf8(.subset2(values, index), item_label, maximum_bytes)
      if (!is.null(budget)) {
        spend_json_string(budget, item, item_label)
        spend_payload_budget(budget, 1L, label)
      }
      item
    }, character(1L), USE.NAMES = FALSE)
    json_array(converted)
  }

  without_values <- function(values, removed) {
    matched <- base::match(values, removed, nomatch = 0L)
    .subset(values, base::which(matched == 0L))
  }

  anyDuplicated <- function(value) {
    base::anyDuplicated.default(value)
  }

  assert_attributes <- function(column, allowed, label) {
    attribute_names <- names(attributes(column)) %||% character()
    if (anyNA(attribute_names) || any(attribute_names == "") || anyDuplicated(attribute_names)) {
      abort("unsupported-column-attributes", sprintf("%s has malformed attribute names", label))
    }
    if ("names" %in% attribute_names) {
      column_names <- attr(column, "names", exact = TRUE)
      if (
        !is.character(column_names) ||
          is.object(column_names) ||
          !is.null(attributes(column_names)) ||
          length(column_names) != storage_length(column)
      ) {
        abort("unsupported-column-attributes", sprintf("%s has a malformed names attribute", label))
      }
      attribute_names <- without_values(attribute_names, "names")
    }
    extras <- without_values(attribute_names, allowed)
    if (length(extras) != 0L) {
      abort(
        "unsupported-column-attributes",
        sprintf("%s has unsupported attributes: %s", label, paste(extras, collapse = ", "))
      )
    }
  }

  `%||%` <- function(value, fallback) {
    if (is.null(value)) fallback else value
  }

  assert_frame_attributes <- function(value, flavor) {
    allowed <- frame_attribute_names(flavor)
    attribute_names <- names(attributes(value)) %||% character()
    if (anyNA(attribute_names) || any(attribute_names == "") || anyDuplicated(attribute_names)) {
      abort("unsupported-frame-attributes", "the dataframe has malformed attribute names")
    }
    extras <- without_values(attribute_names, allowed)
    if (length(extras) != 0L) {
      abort(
        "unsupported-frame-attributes",
        sprintf("the dataframe has unsupported attributes: %s", paste(extras, collapse = ", "))
      )
    }
    if (flavor == "r.data.table") {
      self_reference <- attr(value, ".internal.selfref", exact = TRUE)
      if (!is.null(self_reference) && typeof(self_reference) != "externalptr") {
        abort("unsupported-frame-attributes", "the data.table has an invalid internal self-reference")
      }
      sorted <- attr(value, "sorted", exact = TRUE)
      if (!is.null(sorted)) {
        if (typeof(sorted) != "character") {
          abort("unsupported-frame-attributes", "the data.table has invalid key metadata")
        }
        sorted <- plain_metadata_storage(sorted)
        if (anyNA(sorted) || any(sorted == "") || anyDuplicated(sorted)) {
          abort("unsupported-frame-attributes", "the data.table has invalid key metadata")
        }
      }
    }
  }

  data_table_key_names <- function(value) {
    keys <- attr(value, "sorted", exact = TRUE)
    if (is.null(keys)) character() else plain_metadata_storage(keys)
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
      abort("invalid-range", sprintf("%s must be a whole number from 0 through %s", label, format(maximum)))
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
      abort("invalid-view-query", sprintf("%s is outside its supported range", label))
    }
    as.double(value)
  }

  exact_double <- function(value) {
    sprintf("%.17g", as.double(value))
  }

  canonical_double_key <- function(value) {
    numeric_value <- as.double(value)
    exact_double(if (!is.na(numeric_value) && numeric_value == 0) 0 else numeric_value)
  }

  # One Hot labels are persistent column names, shared with saved generated plans.
  category_double_label <- function(value) {
    base::format.default(value, digits = 15L, trim = TRUE, scientific = FALSE, decimal.mark = ".")
  }

  # Python's float repr: the shortest round-trip digits, in fixed notation for decimal exponents -4..15.
  display_double_values <- function(values) {
    values <- as.double(values)
    displays <- ifelse(is.nan(values), "NaN", "NA")
    displays[values %in% Inf] <- "Infinity"
    displays[values %in% -Inf] <- "-Infinity"
    finite <- which(is.finite(values))
    if (length(finite) == 0L) return(displays)
    x <- values[finite]
    magnitude <- abs(x)
    significant <- rep.int(17L, length(x))
    exponent <- floor(log10(magnitude))
    significant[magnitude == 0] <- 1L
    exponent[magnitude == 0] <- 0
    # Scaling by an exact power of ten rounds once, so these products and quotients are correctly rounded.
    scaled <- function(value, power) ifelse(power >= 0, value * 10^power, value / 10^(-power))
    fast <- which(magnitude >= 2.2250738585072014e-308 & exponent >= -6 & exponent <= 35)
    if (length(fast) != 0L) {
      m <- magnitude[fast]
      e <- exponent[fast]
      probe <- scaled(m, 15 - e)
      e <- e + (probe >= 1e16) - (probe < 1e15)
      digits <- rep.int(17L, length(m))
      decimal_exponent <- e
      # The correctly rounded 15-digit candidate equals this rounding whenever it can round-trip.
      candidate <- round(scaled(m, 14 - e))
      exact <- scaled(candidate, e - 14) == m
      carried <- exact & candidate == 1e15
      candidate[carried] <- 1e14
      decimal_exponent[carried] <- e[carried] + 1
      digits[exact] <- 15L
      repeat {
        zero <- which(exact & digits > 1L & candidate %% 10 == 0)
        if (length(zero) == 0L) break
        candidate[zero] <- candidate[zero] / 10
        digits[zero] <- digits[zero] - 1L
      }
      # Above 2^53 the nearest 16-digit candidate is always within half an ulp; below it one neighbor is proven.
      pending <- which(!exact)
      candidate <- round(scaled(m[pending], 15 - e[pending]))
      found <- candidate >= 2^53
      for (offset in c(-1, 0, 1)) {
        found <- found | scaled(candidate + offset, e[pending] - 15) == m[pending]
      }
      digits[pending[found]] <- 16L
      significant[fast] <- digits
      exponent[fast] <- decimal_exponent
    }
    # R's parser is not correctly rounded, so other magnitudes prove round trips from the exact 25-digit expansion.
    normal <- which(magnitude >= 2.2250738585072014e-308 & !(exponent >= -6 & exponent <= 35))
    if (length(normal) != 0L) {
      m <- magnitude[normal]
      expansion <- sprintf("%.24e", m)
      mantissa <- paste0(substr(expansion, 1L, 1L), substr(expansion, 3L, 26L))
      scale <- 24L - as.integer(substring(expansion, 28L))
      binary_exponent <- floor(log2(m))
      binary_exponent <- binary_exponent - (2^binary_exponent > m) + (2^(binary_exponent + 1) <= m)
      # Half an ulp in units of the 25th significant decimal digit.
      half_ulp <- exp((binary_exponent - 53) * log(2) + scale * log(10))
      power_of_two <- 2^binary_exponent == m
      even <- (m / 2^(binary_exponent - 52)) %% 2 == 0
      shown <- sprintf("%.16e", m)
      for (precision in c(16L, 15L)) {
        candidate <- sprintf(paste0("%.", precision - 1L, "e"), m)
        rounded_up <- paste0(substr(candidate, 1L, 1L), substr(candidate, 3L, precision + 1L)) !=
          substr(mantissa, 1L, precision)
        tail <- as.double(substring(mantissa, precision + 1L))
        distance <- ifelse(rounded_up, 10^(25L - precision) - tail, tail)
        # Below an exact power of two the next double down is only a quarter ulp away.
        bound <- ifelse(power_of_two & !rounded_up, half_ulp / 2, half_ulp)
        exact <- distance < bound | (distance == bound & even)
        shown[exact] <- candidate[exact]
      }
      digits <- sub("0+$", "", paste0(substr(shown, 1L, 1L), sub("e.*$", "", substring(shown, 3L))))
      significant[normal] <- pmax(1L, nchar(digits))
      exponent[normal] <- as.integer(sub("^[^e]*e", "", shown))
    }
    # Subnormals have fewer significant bits, so their shortest form may need fewer than 15 digits.
    for (index in which(magnitude != 0 & magnitude < 2.2250738585072014e-308)) {
      for (precision in 0:16) {
        candidate <- sprintf(paste0("%.", precision, "e"), magnitude[[index]])
        if (as.double(candidate) == magnitude[[index]]) {
          significant[[index]] <- precision + 1L
          exponent[[index]] <- as.integer(sub("^[^e]*e", "", candidate))
          break
        }
      }
    }
    fixed <- exponent >= -4 & exponent < 16
    shown <- character(length(x))
    shown[fixed] <- sprintf("%.*f", as.integer(pmax(1, significant[fixed] - 1 - exponent[fixed])), x[fixed])
    shown[!fixed] <- sprintf("%.*e", significant[!fixed] - 1L, x[!fixed])
    displays[finite] <- shown
    displays
  }

  # Python's timedelta text, which every engine shows: signed whole days, then the clock with
  # microseconds, or nanoseconds when they remain. Missing and non-finite values have no text.
  display_difftime_values <- function(values, units, label = "R duration") {
    seconds <- as.double(values) * duration_unit_seconds[[units]]
    # From 2^53 seconds, about 285 million years, a double no longer holds every whole second of the clock.
    too_long <- which(is.finite(seconds) & abs(seconds) >= 2^53)
    if (length(too_long) != 0L) {
      abort("unsupported-cell", sprintf(
        "%s is outside the supported duration range", indexed_value_label(label, too_long[[1L]], length(seconds))
      ))
    }
    present <- which(is.finite(seconds))
    displays <- rep(NA_character_, length(seconds))
    if (length(present) == 0L) return(displays)
    seconds <- seconds[present]
    whole <- floor(seconds)
    nanoseconds <- round((seconds - whole) * 1e9)
    # Microseconds whenever they read back as the same double, so binary noise never shows as nanoseconds.
    noisy <- which(nanoseconds %% 1000 != 0)
    if (length(noisy) != 0L) {
      microseconds <- round((seconds[noisy] - whole[noisy]) * 1e6)
      exact <- whole[noisy] + microseconds / 1e6 == seconds[noisy]
      nanoseconds[noisy[exact]] <- microseconds[exact] * 1000
    }
    carry <- which(nanoseconds == 1e9)
    whole[carry] <- whole[carry] + 1
    nanoseconds[carry] <- 0
    days <- floor(whole / 86400)
    clock <- whole - days * 86400
    # Each distinct day count and clock is formatted once, so a value allocates only its digits and its text.
    clocks <- unique(clock)
    clock_text <- sprintf("%.0f:%02.0f:%02.0f", clocks %/% 3600, clocks %/% 60 %% 60, clocks %% 60)[match(clock, clocks)]
    day_values <- unique(days)
    day_text <- ifelse(
      day_values == 0, "", sprintf("%.0f %s, ", day_values, ifelse(abs(day_values) == 1, "day", "days"))
    )[match(days, day_values)]
    fraction <- character(length(seconds))
    micro <- which(nanoseconds != 0 & nanoseconds %% 1000 == 0)
    nano <- which(nanoseconds %% 1000 != 0)
    fraction[micro] <- formatC(as.integer(nanoseconds[micro] / 1000), width = 6L, flag = "0")
    fraction[nano] <- formatC(as.integer(nanoseconds[nano]), width = 9L, flag = "0")
    displays[present] <- paste0(day_text, clock_text, c("", ".")[1L + (nanoseconds != 0)], fraction)
    displays
  }

  indexed_value_label <- function(label, index, count) {
    if (count == 1L) label else sprintf("%s[%d]", label, index)
  }

  # glibc strftime omits the leading zeros of years before 1000.
  pad_iso_years <- function(text) {
    short <- base::which(base::grepl("^[0-9]{1,3}-", text))
    text[short] <- base::paste0(base::strrep("0", 5L - base::regexpr("-", text[short], fixed = TRUE)), text[short])
    text
  }

  display_date_values <- function(values, label) {
    displays <- tryCatch(
      pad_iso_years(base::format.Date(values, format = "%Y-%m-%d")),
      error = function(error) NULL
    )
    value_count <- storage_length(values)
    invalid <- if (!is.character(displays) || length(displays) != value_count) {
      1L
    } else {
      which(is.na(displays) | !grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", displays))
    }
    if (length(invalid) != 0L) {
      abort(
        "unsupported-cell",
        sprintf(
          "%s is outside the supported ISO date range",
          indexed_value_label(label, invalid[[1L]], value_count)
        )
      )
    }
    unname(displays)
  }

  format_iso_datetime <- function(values, timezone, utc_suffix = FALSE) {
    seconds <- base::unclass(values)
    base::attributes(seconds) <- NULL
    whole <- base::trunc(seconds)
    # Round the signed fraction before normalizing negative seconds and carries.
    micros <- base::round(base::round(seconds - whole, digits = 6L) * 1e6)
    carry <- base::floor(micros / 1e6)
    finite <- base::is.finite(seconds)
    carry[!finite] <- 0
    whole <- whole + carry
    micros <- micros - carry * 1e6
    text <- base::format.POSIXct(
      base::structure(whole, class = c("POSIXct", "POSIXt")),
      tz = timezone,
      format = "%Y-%m-%dT%H:%M:%S",
      usetz = FALSE
    )
    # Generated code deparses this function, so it pads years before 1000 inline.
    short <- base::which(base::grepl("^[0-9]{1,3}-", text))
    text[short] <- base::paste0(base::strrep("0", 5L - base::regexpr("-", text[short], fixed = TRUE)), text[short])
    present <- finite & !base::is.na(text)
    text[present] <- base::paste0(text[present], ".", base::sprintf("%06.0f", micros[present]), if (utc_suffix) "Z" else "")
    text
  }

  # Offsets belong to the displayed microsecond, so a rounding carry across a transition uses the later offset.
  iso_offsets <- function(values, timezone) {
    instants <- base::structure(round(unclass(values) * 1e6) / 1e6, class = c("POSIXct", "POSIXt"))
    local <- base::as.POSIXlt(instants, tz = timezone)
    offsets <- local$gmtoff
    if (is.null(offsets)) offsets <- rep(NA_real_, length(instants))
    unknown <- is.na(offsets)
    if (any(unknown)) {
      wall <- base::ISOdatetime(local$year + 1900, local$mon + 1, local$mday, local$hour, local$min, floor(local$sec), tz = "UTC")
      offsets[unknown] <- (as.double(wall) - floor(as.double(instants)))[unknown]
    }
    magnitude <- abs(as.integer(round(offsets)))
    seconds <- magnitude %% 60L
    text <- paste0(
      ifelse(offsets < 0, "-", "+"),
      sprintf("%02d:%02d", magnitude %/% 3600L, magnitude %% 3600L %/% 60L),
      ifelse(seconds == 0L, "", sprintf(":%02d", seconds))
    )
    text[is.na(offsets)] <- NA_character_
    text
  }

  display_datetime_values <- function(values, timezone, label, stable_category_labels = FALSE) {
    display_timezone <- timezone
    if (is.null(display_timezone) || identical(display_timezone, "")) display_timezone <- "UTC"
    displays <- tryCatch(
      if (stable_category_labels) {
        # One Hot labels are persistent column names, shared with saved generated plans.
        pad_iso_years(base::format.POSIXct(values, tz = display_timezone, format = "%Y-%m-%dT%H:%M:%OS6", usetz = FALSE))
      } else {
        text <- format_iso_datetime(values, display_timezone)
        present <- which(!is.na(text))
        offsets <- iso_offsets(values[present], display_timezone)
        text[present] <- ifelse(is.na(offsets), NA_character_, paste0(trim_iso_fraction(text[present]), offsets))
        text
      },
      error = function(error) NULL
    )
    value_count <- storage_length(values)
    if (!is.character(displays) || length(displays) != value_count || anyNA(displays)) {
      invalid <- if (is.character(displays) && length(displays) == value_count && anyNA(displays)) {
        which(is.na(displays))[[1L]]
      } else {
        1L
      }
      abort(
        "unsupported-cell",
        sprintf(
          "%s is outside the supported datetime range",
          indexed_value_label(label, invalid, value_count)
        )
      )
    }
    vapply(seq_along(displays), function(index) {
      bounded_utf8(displays[[index]], indexed_value_label(label, index, value_count))
    }, character(1L), USE.NAMES = FALSE)
  }

  cell_missing <- function() {
    list(kind = "null", raw = NULL, display = "NA", isNull = TRUE, isNaN = FALSE)
  }

  cell_nan <- function() {
    list(kind = "nan", raw = NULL, display = "NaN", isNull = FALSE, isNaN = TRUE)
  }

  cell_infinity <- function(value) {
    list(
      kind = "infinity",
      raw = NULL,
      display = if (value < 0) "-Inf" else "Inf",
      isNull = FALSE,
      isNaN = FALSE,
      sign = if (value < 0) -1L else 1L
    )
  }

  ordinary_cell <- function(kind, raw, display) {
    list(kind = kind, raw = raw, display = display, isNull = FALSE, isNaN = FALSE)
  }

  nested_kind <- function(semantics) semantics$kind %in% c("list", "struct")

  nested_leaf_semantics <- function(value, label, validate_values = FALSE, budget = new_payload_budget()) {
    if (is.null(value) || is.list(value)) {
      abort("unsupported-column", sprintf("%s must be an atomic vector; nested lists and NULL record fields are unsupported", label))
    }
    # A scalar attribute may not conceal a reference object or another container.
    for (name in names(attributes(value))) {
      attribute <- attr(value, name, exact = TRUE)
      if (!is.character(attribute) || !is.null(attributes(attribute))) {
        abort("unsupported-column-attributes", sprintf("%s has unsupported nested attribute metadata", label))
      }
    }
    column_semantics(value, label, budget, validate_values)
  }

  nested_cell_prototype <- function(value, label, validate_values = FALSE, budget = new_payload_budget()) {
    if (is.null(value) || (is.list(value) && storage_length(value) == 0L && (is.null(attributes(value)) || identical(attributes(value), list(names = character()))))) return(NULL)
    if (!is.list(value)) return(list(kind = "list", element = nested_leaf_semantics(value, label, validate_values, budget)))
    if (!identical(class(value), "list") || !identical(names(attributes(value)), "names")) {
      abort("unsupported-column", sprintf("%s must be a flat named record or an atomic vector", label))
    }
    spend_payload_budget(budget, as.double(storage_length(value)) * column_fixed_bytes, paste0(label, " record metadata"))
    field_names <- attr(value, "names", exact = TRUE)
    if (!is.character(field_names) || !is.null(attributes(field_names)) || length(field_names) != storage_length(value) ||
        anyNA(field_names) || any(field_names == "") || anyDuplicated(field_names)) {
      abort("unsupported-column", sprintf("%s must have unique nonempty record field names", label))
    }
    fields <- lapply(seq_along(field_names), function(index) {
      field <- bounded_utf8(field_names[[index]], paste0(label, " field name"), maximum_name_bytes)
      if (grepl("[\r\n]", field)) abort("unsupported-column", sprintf("%s has a multiline record field name", label))
      spend_json_string(budget, field, label)
      child <- .subset2(value, index)
      semantics <- nested_leaf_semantics(child, paste0(label, "$", field), validate_values, budget)
      if (storage_length(child) != 1L) abort("unsupported-column", sprintf("%s$%s must be a scalar", label, field))
      list(name = field, semantics = semantics)
    })
    list(kind = "struct", fields = json_array(fields))
  }

  match_nested_prototype <- function(actual, expected, label) {
    if (is.null(actual)) {
      if (identical(expected$kind, "struct")) abort("unsupported-column", sprintf("%s is an empty list, not a record with the captured fields", label))
      return(invisible(NULL))
    }
    if (!identical(actual$kind, expected$kind)) abort("unsupported-column", sprintf("%s mixes sequences and records", label))
    if (identical(actual$kind, "list")) {
      if (!identical(actual$element, expected$element)) abort("unsupported-column", sprintf("%s mixes atomic list element types or metadata", label))
    } else {
      actual_names <- vapply(plain_metadata_storage(actual$fields), `[[`, character(1L), "name")
      expected_names <- vapply(plain_metadata_storage(expected$fields), `[[`, character(1L), "name")
      positions <- match(expected_names, actual_names)
      if (length(actual_names) != length(expected_names) || anyNA(positions)) {
        abort("unsupported-column", sprintf("%s has missing or extra record fields", label))
      }
      for (index in seq_along(positions)) {
        if (!identical(.subset2(actual$fields, positions[[index]])$semantics, .subset2(expected$fields, index)$semantics)) {
          abort("unsupported-column", sprintf("%s$%s changes the captured field type or metadata", label, expected_names[[index]]))
        }
      }
    }
    invisible(NULL)
  }

  charge_nested_metadata <- function(semantics, budget, label) {
    charge_leaf <- function(leaf) {
      for (field in c("classes", "levels")) for (text in leaf[[field]]) {
        spend_json_string(budget, text, label)
        spend_payload_budget(budget, 1L, label)
      }
      for (field in c("timezone", "units")) if (!is.null(leaf[[field]])) spend_json_string(budget, leaf[[field]], label)
    }
    for (text in semantics$classes) {
      spend_json_string(budget, text, label)
      spend_payload_budget(budget, 1L, label)
    }
    if (identical(semantics$kind, "list")) {
      if (!is.null(semantics$element)) charge_leaf(semantics$element)
    } else {
      spend_payload_budget(budget, as.double(length(semantics$fields)) * column_fixed_bytes, label)
      for (field in semantics$fields) {
        spend_json_string(budget, field$name, label)
        charge_leaf(field$semantics)
      }
    }
    invisible(NULL)
  }

  same_native_atomic_metadata <- function(value, representative) {
    identical(typeof(value), typeof(representative)) &&
      identical(attributes(value), attributes(representative)) &&
      (is.null(attr(value, "names", exact = TRUE)) ||
        storage_length(attr(value, "names", exact = TRUE)) == storage_length(value))
  }

  nested_column_semantics <- function(column, label, budget, validate_values = FALSE, expected = NULL) {
    classes <- class(column)
    if (!(identical(classes, "list") || identical(classes, "AsIs"))) {
      abort("unsupported-column-class", sprintf("%s has unsupported list column classes", label))
    }
    assert_attributes(column, if (identical(classes, "AsIs")) "class" else character(), label)
    if (!is.null(expected)) {
      if (!nested_kind(expected) || !identical(classes, plain_metadata_storage(expected$classes))) source_changed()
      # Live pages validate projected cells against this captured prototype.
      charge_nested_metadata(expected, budget, label)
      return(expected)
    }
    prototype <- NULL
    prototype_bytes <- 0
    representative <- NULL
    for (index in seq_len(storage_length(column))) {
      value <- .subset2(column, index)
      if (is.null(value)) next
      # Repeated native atomic metadata needs no repeated JSON conversion. The
      # first representative has already passed the scalar attribute validator;
      # exact attributes include names and their own attributes. Full captures
      # still validate each cell's factor codes and temporal values.
      if (!is.null(representative) && !is.list(value) &&
          same_native_atomic_metadata(value, representative)) {
        if (validate_values) validate_native_atomic_values(value, prototype$element)
        next
      }
      cell_budget <- new_payload_budget()
      actual <- nested_cell_prototype(value, sprintf("%s row %d", label, index), validate_values, cell_budget)
      if (is.null(actual)) next
      if (is.null(prototype)) {
        prototype <- actual
        prototype_bytes <- cell_budget$used
        if (!is.list(value)) representative <- value
      } else match_nested_prototype(actual, prototype, label)
    }
    if (is.null(prototype)) prototype <- list(kind = "list", element = NULL)
    if (identical(prototype$kind, "struct")) {
      # An empty list is present, but cannot stand in for a record's required fields.
      for (index in seq_len(storage_length(column))) {
        value <- .subset2(column, index)
        if (!is.null(value) && storage_length(value) == 0L) match_nested_prototype(NULL, prototype, label)
      }
    }
    semantics <- c(list(kind = prototype$kind, storageMode = "list",
      classes = bounded_text_array(classes, paste0(label, ".classes"), budget = budget)), prototype[-1L])
    spend_payload_budget(budget, prototype_bytes, paste0(label, " nested metadata"))
    semantics
  }

  encode_nested_value <- function(column, semantics, index, label, budget) {
    value <- .subset2(column, index)
    if (is.null(value)) return(cell_missing())
    count <- storage_length(value)
    if (as.double(count) * 3 > maximum_text_bytes + 1) abort("text-too-large", sprintf("%s exceeds the bounded nested display size; select other columns or reduce the native cell", label))
    prototype <- nested_cell_prototype(value, label, FALSE)
    match_nested_prototype(prototype, semantics, label)
    is_record <- identical(semantics$kind, "struct")
    # Charge child envelopes before constructing any child array.
    spend_payload_budget(budget, as.double(count) * cell_fixed_bytes, paste0(label, " nested children"))
    children <- vector("list", count)
    displays <- character(count)
    display_bytes <- 2
    value_names <- if (is_record) vapply(plain_metadata_storage(semantics$fields), `[[`, character(1L), "name") else attr(value, "names", exact = TRUE)
    if (!is.null(value_names)) {
      for (name in value_names) if (!is.na(name)) {
        bounded_utf8(name, paste0(label, " element name"), maximum_name_bytes)
        spend_json_string(budget, name, label)
      }
    }
    for (child_index in seq_len(count)) {
      if (is_record) {
        field <- .subset2(semantics$fields, child_index)
        child <- .subset2(value, match(field$name, names(value)))
        child_semantics <- field$semantics
        child_position <- 1L
      } else {
        child <- value
        child_semantics <- semantics$element
        child_position <- child_index
      }
      children[[child_index]] <- encode_value(child, child_semantics, child_position, label, budget)
      display <- children[[child_index]]$display
      if (identical(children[[child_index]]$kind, "string")) display <- encodeString(display, quote = '"')
      if (!is.null(value_names)) display <- paste0(if (is.na(value_names[[child_index]])) "NA" else encodeString(value_names[[child_index]], quote = '"'), " = ", display)
      display_bytes <- display_bytes + nchar(display, type = "bytes") + if (child_index > 1L) 2 else 0
      if (display_bytes > maximum_text_bytes) abort("text-too-large", sprintf("%s exceeds the bounded nested display size; select other columns or reduce the native cell", label))
      displays[[child_index]] <- display
    }
    display <- paste0(if (is_record) "{" else "[", paste(displays, collapse = ", "), if (is_record) "}" else "]")
    spend_json_string(budget, display, label)
    result <- ordinary_cell(semantics$kind, json_array(children), display)
    if (!is_record && !is.null(value_names)) result$names <- json_array(value_names)
    result
  }

  column_semantics <- function(column, label, budget, validate_values = TRUE, expected = NULL, integer64_bindings = NULL) {
    if (is.matrix(column) || is.array(column)) {
      abort("unsupported-column", sprintf("%s is a matrix or array column", label))
    }
    if (clock_is_column(column)) {
      clock_validate(column, label, validate_values)
      return(list(kind = "clock_datetime", storageMode = "list",
        classes = bounded_text_array(class(column), paste0(label, ".classes"), budget = budget),
        clock = if (identical(attr(column, "clock", exact = TRUE), 1L)) "naive" else "sys",
        precision = c("millisecond", "microsecond", "nanosecond")[[attr(column, "precision", exact = TRUE) - 7L]]))
    }
    if (is.list(column)) {
      return(nested_column_semantics(column, label, budget, validate_values, expected))
    }
    if (is.raw(column) || is.complex(column)) {
      abort("unsupported-column", sprintf("%s uses an unsupported atomic type", label))
    }

    classes <- class(column)
    common <- function(kind, storage_mode, expected_classes) {
      if (!identical(classes, expected_classes)) {
        abort("unsupported-column-class", sprintf("%s has unsupported classes", label))
      }
      if (!identical(typeof(column), storage_mode)) {
        abort("unsupported-column-storage", sprintf("%s has storage incompatible with its classes", label))
      }
      list(
        kind = kind,
        storageMode = storage_mode,
        classes = bounded_text_array(classes, paste0(label, ".classes"), budget = budget)
      )
    }

    if (inherits(column, "integer64")) {
      if (is.null(integer64_bindings)) ensure_integer64_bindings()
      assert_attributes(column, "class", label)
      return(common("integer64", "double", "integer64"))
    }
    if (inherits(column, "Date")) {
      assert_attributes(column, "class", label)
      return(common("date", "double", "Date"))
    }
    if (inherits(column, "POSIXct")) {
      assert_attributes(column, c("class", "tzone"), label)
      semantics <- common("datetime", "double", c("POSIXct", "POSIXt"))
      timezone <- attr(column, "tzone", exact = TRUE)
      if (!is.null(timezone)) {
        if (typeof(timezone) != "character" || storage_length(timezone) != 1L) {
          abort("unsupported-timezone", sprintf("%s has an unsupported tzone attribute", label))
        }
        timezone <- .subset2(timezone, 1L)
        if (is.na(timezone)) {
          abort("unsupported-timezone", sprintf("%s has an unsupported tzone attribute", label))
        }
        timezone <- bounded_utf8(timezone, paste0(label, ".timezone"), maximum_name_bytes)
        spend_json_string(budget, timezone, paste0(label, ".timezone"))
      }
      semantics["timezone"] <- list(timezone)
      return(semantics)
    }
    if (inherits(column, "difftime")) {
      assert_attributes(column, c("class", "units"), label)
      semantics <- common("difftime", "double", "difftime")
      units <- attr(column, "units", exact = TRUE)
      allowed_units <- c("secs", "mins", "hours", "days", "weeks")
      if (typeof(units) != "character" || storage_length(units) != 1L) {
        abort("unsupported-duration-units", sprintf("%s has unsupported difftime units", label))
      }
      units <- .subset2(units, 1L)
      if (is.na(units) || !units %in% allowed_units) {
        abort("unsupported-duration-units", sprintf("%s has unsupported difftime units", label))
      }
      spend_json_string(budget, units, paste0(label, ".units"))
      semantics$units <- units
      return(semantics)
    }
    if (is.factor(column)) {
      assert_attributes(column, c("levels", "class"), label)
      ordered <- is.ordered(column)
      expected_classes <- if (ordered) c("ordered", "factor") else "factor"
      semantics <- common("factor", "integer", expected_classes)
      levels <- plain_metadata_storage(attr(column, "levels", exact = TRUE))
      if (anyDuplicated(levels)) {
        abort("invalid-factor", sprintf("%s has duplicate factor levels", label))
      }
      if (length(levels) > maximum_factor_levels) {
        abort(
          "factor-levels-too-large",
          sprintf("%s has more than %d factor levels", label, maximum_factor_levels)
        )
      }
      semantics$levels <- bounded_text_array(levels, paste0(label, ".levels"), budget = budget)
      semantics$ordered <- ordered
      if (isTRUE(validate_values)) {
        codes <- unclass(column)
        if (any(!is.na(codes) & (codes < 1L | codes > length(levels)))) {
          abort("invalid-factor", sprintf("%s contains an invalid factor code", label))
        }
      }
      return(semantics)
    }
    if (is.logical(column)) {
      assert_attributes(column, character(), label)
      return(common("logical", "logical", "logical"))
    }
    if (is.integer(column)) {
      assert_attributes(column, character(), label)
      return(common("integer", "integer", "integer"))
    }
    if (is.double(column)) {
      assert_attributes(column, character(), label)
      return(common("double", "double", "numeric"))
    }
    if (is.character(column)) {
      assert_attributes(column, character(), label)
      return(common("character", "character", "character"))
    }
    abort("unsupported-column", sprintf("%s has an unsupported R type", label))
  }

  public_column_type <- function(kind) {
    switch(
      kind,
      logical = "boolean",
      integer = "integer",
      double = "float",
      character = "string",
      factor = "string",
      date = "date",
      datetime = "datetime",
      clock_datetime = "datetime",
      difftime = "duration",
      integer64 = "integer",
      list = "list",
      struct = "struct",
      abort("internal-error", "unknown R column kind")
    )
  }

  raw_column_type <- function(semantics) {
    switch(
      semantics$kind,
      logical = "logical",
      integer = "integer",
      double = "double",
      character = "character",
      factor = if (semantics$ordered) "ordered factor" else "factor",
      date = "Date",
      datetime = "POSIXct",
      clock_datetime = paste0("clock_", semantics$clock, "_time[", switch(semantics$precision, millisecond = "ms", microsecond = "us", nanosecond = "ns"), "]"),
      difftime = "difftime",
      integer64 = "integer64",
      list = "list",
      struct = "list",
      abort("internal-error", "unknown R column kind")
    )
  }

  column_has_missing <- function(column, semantics, integer64_bindings = NULL) {
    if (nested_kind(semantics)) return(any(vapply(plain_metadata_storage(column), is.null, logical(1L))))
    kind <- semantics$kind
    if (kind == "integer64") {
      return(any(integer64_missing_mask(column, integer64_bindings %||% ensure_integer64_bindings())))
    }
    if (kind %in% c("factor", "date", "datetime", "difftime")) {
      return(anyNA(unclass(column)))
    }
    anyNA(column)
  }

  encode_value <- function(column, semantics, index, label, budget, integer64_bindings = NULL, double_display = NULL) {
    spend_payload_budget(budget, cell_fixed_bytes, label)
    kind <- semantics$kind
    if (nested_kind(semantics)) return(encode_nested_value(column, semantics, index, label, budget))
    if (kind == "clock_datetime") {
      value <- column[index]
      clock_validate(value, label)
      exact <- clock_ticks(value)[[1L]]
      if (is.na(exact)) return(cell_missing())
      display <- clock_display_values(value)[[1L]]
      if (is.na(display)) abort("unsupported-cell", sprintf("%s is outside clock's calendar display range", label))
      spend_json_string(budget, exact, label)
      spend_json_string(budget, display, label)
      return(ordinary_cell("datetime", exact, display))
    }

    if (kind == "integer64") {
      if (is.null(integer64_bindings)) integer64_bindings <- ensure_integer64_bindings()
      value <- integer64_subset(column, index)
      if (integer64_missing_mask(value, integer64_bindings)[[1L]]) return(cell_missing())
      exact <- integer64_as_character(value, integer64_bindings)[[1L]]
      spend_json_string(budget, exact, label, copies = 2L)
      return(ordinary_cell("integer", exact, exact))
    }

    if (kind %in% c("date", "datetime", "difftime")) {
      numeric_value <- unclass(column)[[index]]
      if (is.nan(numeric_value)) {
        abort("unsupported-cell", sprintf("%s is a classed NaN", label))
      }
      if (is.na(numeric_value)) return(cell_missing())
      if (!is.finite(numeric_value)) {
        abort("unsupported-cell", sprintf("%s is not finite", label))
      }
      if (kind == "date" && numeric_value != floor(numeric_value)) {
        abort("unsupported-cell", sprintf("%s is a fractional Date", label))
      }
      value <- if (kind == "date") {
        structure(numeric_value, class = "Date")
      } else if (kind == "datetime") {
        timezone <- semantics$timezone
        attributes(numeric_value) <- if (is.null(timezone)) {
          list(class = c("POSIXct", "POSIXt"))
        } else {
          list(class = c("POSIXct", "POSIXt"), tzone = timezone)
        }
        numeric_value
      } else {
        structure(numeric_value, class = "difftime", units = semantics$units)
      }
    } else if (kind == "factor") {
      code <- unclass(column)[[index]]
      if (is.na(code)) return(cell_missing())
      factor_levels <- plain_metadata_storage(semantics$levels)
      if (code < 1L || code > length(factor_levels)) {
        abort("invalid-factor", sprintf("%s contains an invalid factor code", label))
      }
      text <- bounded_utf8(.subset2(factor_levels, code), label)
      spend_json_string(budget, text, label, copies = 2L)
      return(ordinary_cell("string", text, text))
    } else {
      value <- unname(column[index])
    }
    if (kind == "double" && is.nan(value)) return(cell_nan())
    # Temporal missingness was already decided from the unclassed scalar
    # above. Rechecking the reconstructed Date/POSIXct/difftime object through
    # is.na() would reopen caller-registered S3 dispatch while materializing a
    # preview page.
    if (!(kind %in% c("date", "datetime", "difftime")) && is.na(value)) return(cell_missing())
    if (kind == "double" && is.infinite(value)) return(cell_infinity(value))

    if (kind == "logical") {
      return(ordinary_cell("boolean", isTRUE(value), if (isTRUE(value)) "TRUE" else "FALSE"))
    }
    if (kind == "integer") {
      exact <- as.character(value)
      spend_json_string(budget, exact, label, copies = 2L)
      return(ordinary_cell("integer", exact, exact))
    }
    if (kind == "double") {
      exact <- exact_double(value)
      display <- double_display %||% display_double_values(value)
      spend_json_string(budget, exact, label)
      spend_json_string(budget, display, label)
      return(ordinary_cell("number", exact, display))
    }
    if (kind == "character") {
      text <- bounded_utf8(value, label)
      spend_json_string(budget, text, label, copies = 2L)
      return(ordinary_cell("string", text, text))
    }
    if (kind == "date") {
      text <- display_date_values(value, label)[[1L]]
      spend_json_string(budget, text, label, copies = 2L)
      return(ordinary_cell("date", text, text))
    }
    if (kind == "datetime") {
      exact <- exact_double(unclass(value))
      display <- display_datetime_values(value, semantics$timezone, label)[[1L]]
      spend_json_string(budget, exact, label)
      spend_json_string(budget, display, label)
      return(ordinary_cell("datetime", exact, display))
    }
    if (kind == "difftime") {
      exact <- exact_double(numeric_value)
      display <- display_difftime_values(numeric_value, semantics$units, label)
      spend_json_string(budget, exact, label)
      spend_json_string(budget, display, label)
      return(ordinary_cell("duration", exact, display))
    }
    abort("internal-error", "unknown R column kind")
  }

  # The cells and payload bytes encode_value produces for these rows, computed a column at a time.
  # NULL when a cell would be rejected or the kind is nested, so the caller can take the per-cell
  # path and report the same first failure.
  prepare_page_column <- function(column, semantics, rows, integer64_bindings) {
    kind <- semantics$kind
    count <- length(rows)
    cells <- vector("list", count)
    bytes <- rep.int(as.double(cell_fixed_bytes), count)
    cells[] <- list(cell_missing())
    fill <- function(present, cell_kind, exact, display = exact) {
      cells[present] <<- .mapply(function(raw, shown) ordinary_cell(cell_kind, raw, shown), list(exact, display), NULL)
      bytes[present] <<- bytes[present] + json_string_bytes_values(exact) + json_string_bytes_values(display)
    }
    prepared <- tryCatch({
      if (kind == "clock_datetime") {
        values <- column[rows]
        clock_validate(values, "page column")
        exact <- clock_ticks(values)
        display <- clock_display_values(values)
        present <- !is.na(exact)
        if (anyNA(display[present])) return(NULL)
        fill(present, "datetime", exact[present], display[present])
      } else if (kind == "integer64") {
        values <- integer64_subset(column, rows)
        present <- !integer64_missing_mask(values, integer64_bindings)
        fill(present, "integer", integer64_as_character(values, integer64_bindings)[present])
      } else if (kind %in% c("date", "datetime", "difftime")) {
        numeric_values <- unclass(column)[rows]
        present <- !is.na(numeric_values)
        finite <- numeric_values[present]
        if (any(is.nan(numeric_values)) || !all(is.finite(finite))) return(NULL)
        if (kind == "date") {
          if (any(finite != floor(finite))) return(NULL)
          fill(present, "date", display_date_values(structure(finite, class = "Date"), "page column"))
        } else if (kind == "datetime") {
          attributes(finite) <- if (is.null(semantics$timezone)) {
            list(class = c("POSIXct", "POSIXt"))
          } else {
            list(class = c("POSIXct", "POSIXt"), tzone = semantics$timezone)
          }
          fill(present, "datetime", exact_double(unclass(finite)),
            display_datetime_values(finite, semantics$timezone, "page column"))
        } else {
          fill(present, "duration", exact_double(finite), display_difftime_values(finite, semantics$units))
        }
      } else if (kind == "factor") {
        codes <- unclass(column)[rows]
        present <- !is.na(codes)
        factor_levels <- plain_metadata_storage(semantics$levels)
        if (any(codes[present] < 1L | codes[present] > length(factor_levels))) return(NULL)
        texts <- bounded_utf8_values(factor_levels[codes[present]])
        if (is.null(texts)) return(NULL)
        fill(present, "string", texts)
      } else if (kind %in% c("logical", "integer", "double", "character")) {
        values <- unname(column[rows])
        present <- !is.na(values)
        if (kind == "logical") {
          cells[present] <- list(ordinary_cell("boolean", FALSE, "FALSE"), ordinary_cell("boolean", TRUE, "TRUE"))[values[present] + 1L]
        } else if (kind == "integer") {
          fill(present, "integer", as.character(values[present]))
        } else if (kind == "character") {
          texts <- bounded_utf8_values(values[present])
          if (is.null(texts)) return(NULL)
          fill(present, "string", texts)
        } else {
          nan <- is.nan(values)
          infinite <- is.infinite(values)
          cells[nan] <- list(cell_nan())
          cells[infinite] <- lapply(values[infinite], cell_infinity)
          finite <- present & !infinite
          fill(finite, "number", exact_double(values[finite]), display_double_values(values[finite]))
        }
      } else {
        return(NULL)
      }
      TRUE
    }, error = function(error) NULL)
    if (is.null(prepared)) return(NULL)
    list(cells = cells, bytes = bytes)
  }

  frame_flavor <- function(value) {
    if (inherits(value, "data.table")) return("r.data.table")
    if (inherits(value, "tbl_df")) return("r.tibble")
    "r.data.frame"
  }

  frame_flavor_classes <- list(
    r.data.frame = "data.frame",
    r.tibble = c("tbl_df", "tbl", "data.frame"),
    r.data.table = c("data.table", "data.frame")
  )

  frame_attribute_names <- function(flavor) {
    c("names", "row.names", "class", if (identical(flavor, "r.data.table")) c(".internal.selfref", "sorted"))
  }

  # Every data.frame opens as the closest of data.table, tibble and data.frame.
  # Other classes and frame attributes, such as dplyr groups, readr specs and
  # data.table secondary indices, are not part of the opened or cleaned frame.
  # collapse indexed frames also index each column, so they are unindexed.
  normalize_supported_frame <- function(value) {
    if (inherits(value, "indexed_frame")) {
      if (!requireNamespace("collapse", quietly = TRUE)) {
        abort("unsupported-frame", "Opening a collapse indexed frame requires the collapse package")
      }
      value <- collapse::unindex(value)
    }
    flavor <- frame_flavor(value)
    classes <- frame_flavor_classes[[flavor]]
    extras <- without_values(names(attributes(value)) %||% character(), frame_attribute_names(flavor))
    if (identical(class(value), classes) && length(extras) == 0L) return(value)
    normalized <- value
    for (name in extras) attr(normalized, name) <- NULL
    class(normalized) <- classes
    normalized
  }

  # Whole numbers already known to lie in 1..bound are checked by counting, which is far faster than hashing a large
  # vector. A sparse or huge range falls back to hashing.
  duplicated_positions <- function(positions, bound) {
    if (length(positions) < 2L) return(FALSE)
    if (bound > 4 * length(positions) + 65536 || bound > .Machine$integer.max) return(anyDuplicated(positions) > 0L)
    max(tabulate(positions, bound)) > 1L
  }

  # TRUE unless positions are distinct whole numbers from 1 to bound. Mapped captures check their row identities on
  # every page, so integer positions are checked without full-length temporaries.
  invalid_row_positions <- function(positions, bound) {
    if (!is.numeric(positions) || anyNA(positions)) return(TRUE)
    if (is.double(positions) && (any(!is.finite(positions)) || any(positions != floor(positions)))) return(TRUE)
    if (length(positions) == 0L) return(FALSE)
    limits <- range(positions)
    limits[[1L]] < 1 || limits[[2L]] > bound || duplicated_positions(positions, bound)
  }

  validate_frame_structure <- function(value) {
    row_names <- tryCatch(.row_names_info(value, type = 0L), error = function(error) error)
    if (inherits(row_names, "error") || (!is.integer(row_names) && !is.character(row_names))) {
      abort("unsupported-frame", "the dataframe has malformed row names")
    }
    row_names <- plain_metadata_storage(row_names)
    compact <- is.integer(row_names) && length(row_names) == 2L && is.na(row_names[[1L]])
    if (compact) {
      if (is.na(row_names[[2L]])) {
        abort("unsupported-frame", "the dataframe has malformed row names")
      }
      row_count <- abs(as.double(row_names[[2L]]))
    } else {
      row_count <- as.double(length(row_names))
      positional_labels <- is.integer(row_names) && length(row_names) > 0L && !anyNA(row_names) && min(row_names) >= 1L
      if (anyNA(row_names) || (if (positional_labels) duplicated_positions(row_names, max(row_names)) else anyDuplicated(row_names))) {
        abort("unsupported-frame", "the dataframe has malformed row names")
      }
    }
    if (!is.finite(row_count) || row_count != floor(row_count) || row_count > maximum_rows) {
      abort("unsupported-frame", "the dataframe has malformed row names")
    }
    columns <- unclass(value)
    if (!is.list(columns) || length(columns) != storage_length(value)) {
      abort("unsupported-frame", "the dataframe has a malformed column payload")
    }
    for (index in seq_along(columns)) {
      # Matrix/array columns are rejected by the column contract below. Their
      # vector length includes every cell, so leave that established diagnostic
      # intact while rejecting malformed ordinary columns here.
      if (is.null(dim(columns[[index]])) && storage_length(columns[[index]]) != row_count) {
        abort(
          "unsupported-frame",
          sprintf("dataframe column %d does not match the row count", index)
        )
      }
    }
    invisible(row_count)
  }

  copy_atomic_vector <- function(value) {
    copied <- c(unclass(value))
    attributes(copied) <- lapply(attributes(value), copy_attribute_value)
    copied
  }

  copy_attribute_value <- function(value) {
    if (is.atomic(value) && !isS4(value)) copy_atomic_vector(value) else unserialize(serialize(value, NULL, version = 3L))
  }

  copy_frame_column <- function(column) {
    if (isS4(column)) return(unserialize(serialize(column, NULL, version = 3L)))
    if (is.atomic(column)) return(copy_atomic_vector(column))
    if (clock_is_column(column)) {
      copied <- lapply(seq_len(length(unclass(column))), function(index) copy_atomic_vector(.subset2(column, index)))
      attributes(copied) <- lapply(attributes(column), copy_attribute_value)
      return(copied)
    }
    unserialize(serialize(column, NULL, version = 3L))
  }

  # Copying each atomic column is several times faster than serializing a large frame, which encodes every string.
  # List columns and other objects keep the serialized copy. Raw row names keep their compact form.
  isolated_snapshot <- function(value, flavor) {
    if (flavor == "r.data.table") {
      if (!requireNamespace("data.table", quietly = TRUE)) {
        abort("missing-package", "data.table is required to copy a data.table")
      }
      return(data.table::copy(value))
    }
    if (isS4(value) || !identical(typeof(value), "list")) return(unserialize(serialize(value, NULL, version = 3L)))
    copied <- lapply(seq_len(length(unclass(value))), function(position) copy_frame_column(.subset2(value, position)))
    for (name in names(attributes(value))) {
      attr(copied, name) <- copy_attribute_value(
        if (identical(name, "row.names")) .row_names_info(value, type = 0L) else attr(value, name, exact = TRUE)
      )
    }
    copied
  }

  # Copy only the data.table list container and frame-level attributes while sharing unmodified
  # column vectors copy-on-write. Named columns are detached individually because data.table::setDT
  # and setattr can strip or restore element names by reference.
  shallow_data_table <- function(value) {
    if (!requireNamespace("data.table", quietly = TRUE)) {
      abort("missing-package", "data.table is required to copy a data.table")
    }
    n <- length(unclass(value))
    columns <- vector("list", n)
    for (i in seq_len(n)) {
      column <- .subset2(value, i)
      columns[[i]] <- if (!clock_is_column(column) && !is.null(attr(column, "names", exact = TRUE))) {
        copy_frame_column(column)
      } else {
        column
      }
    }
    attrs <- attributes(value)
    for (name in names(attrs)) {
      if (identical(name, ".internal.selfref")) next
      attr(columns, name) <- copy_attribute_value(
        if (identical(name, "row.names")) .row_names_info(value, type = 0L) else attrs[[name]]
      )
    }
    data.table::setalloccol(columns)
  }

  # Structural operations, and operations that replace or add whole columns, never write into an existing column, so
  # they share immutable vectors of a captured frame. A data.table mutates its own container by reference, so it
  # receives a shallow container copy with a fresh selfref; only columns with element names are detached individually.
  structural_snapshot <- function(value, flavor, library) {
    if (identical(flavor, "r.data.table")) {
      return(shallow_data_table(value))
    }
    if (identical(library, "data.table")) {
      named <- vapply(unclass(value), function(column) {
        !clock_is_column(column) && !is.null(attr(column, "names", exact = TRUE))
      }, logical(1L))
      if (any(named)) {
        columns <- unclass(value)
        for (i in which(named)) {
          columns[[i]] <- copy_frame_column(columns[[i]])
        }
        attributes(columns) <- attributes(value)
        return(columns)
      }
    }
    value
  }

  require_r_library <- function(library) {
    if (!base::is.character(library) || base::length(library) != 1L || base::is.na(library) ||
        !library %in% c("base", "dplyr", "data.table", "collapse")) {
      abort("invalid-library", "Choose base, dplyr, data.table, or collapse for native R cleaning")
    }
    if (base::identical(library, "base")) return(base::invisible(NULL))
    minimum <- base::switch(library, dplyr = "1.2.1", data.table = "1.18.2.1", collapse = "2.1.7")
    require_package(library, minimum, base::sprintf(
      "Native R %s cleaning requires %s >= %s in this R runtime. Install or update it with install.packages(\"%s\"), then restart this R runtime and reopen.",
      library, library, minimum, library
    ))
  }

  library_frame_metadata <- function(value) {
    base::list(
      names = base::names(value)[base::seq_along(value)], class = base::class(value),
      row.names = base::.row_names_info(value, 0L),
      key = base::attr(value, "sorted", exact = TRUE)[],
      element_names = base::lapply(base::seq_along(value), function(i) if (base::inherits(value[[i]], "clock_time_point")) NULL else base::attr(value[[i]], "names", exact = TRUE))
    )
  }

  # data.table and collapse store each column as one plain vector, so a clock
  # record column, whose storage is a list of tick fields, enters their verbs as
  # its row positions under its alias. library_restore rebuilds the exact values.
  library_clock_standins <- function(frame, library) {
    clock <- base::list()
    if (!library %in% c("data.table", "collapse")) return(base::list(frame = frame, clock = clock))
    positions <- base::which(base::vapply(frame, function(column) base::inherits(column, "clock_time_point"), base::logical(1L)))
    if (base::length(positions) == 0L) return(base::list(frame = frame, clock = clock))
    aliases <- base::paste0("ow_c", base::seq_along(frame))
    rows <- base::seq_len(base::nrow(frame))
    for (position in positions) {
      clock[[aliases[[position]]]] <- frame[[position]]
      frame[[position]] <- rows
    }
    base::names(frame) <- aliases
    base::list(frame = frame, clock = clock)
  }

  # Mutating verbs receive an isolated frame. Aliases exist only during a package
  # verb; scalar values and their types are untouched.
  library_prepare <- function(owned, library) {
    metadata <- library_frame_metadata(owned)
    aliases <- base::paste0("ow_c", base::seq_along(owned))
    if (base::inherits(owned, "data.table")) data.table::setnames(owned, aliases) else base::names(owned) <- aliases
    standins <- library_clock_standins(owned, library)
    owned <- standins$frame
    metadata$clock <- standins$clock
    if (base::identical(library, "data.table") && !base::inherits(owned, "data.table")) {
      columns <- base::lapply(base::seq_along(owned), function(i) {
        column <- owned[[i]]
        if (base::is.null(metadata$element_names[[i]])) column else base::unname(column)
      })
      base::names(columns) <- base::names(owned)
      data.table::setDT(columns)
      owned <- columns
    }
    base::list(frame = owned, metadata = metadata)
  }

  library_restore <- function(actual, metadata) {
    if (!base::is.data.frame(actual)) base::stop("The selected R library did not return a dataframe", call. = FALSE)
    wanted <- base::length(metadata$names)
    if (wanted != 0L && base::length(actual) != wanted) base::stop("The selected R library changed the expected column count", call. = FALSE)
    result_names <- base::names(actual)
    columns <- if (wanted == 0L) base::list() else base::unclass(actual)
    base::attributes(columns) <- NULL
    for (alias in base::names(metadata$clock)) {
      values <- metadata$clock[[alias]]
      for (position in base::which(result_names == alias)) {
        rows <- columns[[position]]
        columns[[position]] <- if (base::identical(rows, base::seq_len(vctrs::vec_size(values)))) values else vctrs::vec_slice(values, rows)
      }
    }
    if (base::identical(metadata$class, c("data.table", "data.frame"))) {
      base::names(columns) <- metadata$names
      data.table::setDT(columns)
      data.table::setnames(columns, metadata$names)
      data.table::setattr(columns, "row.names", metadata$row.names)
      data.table::setattr(columns, "sorted", metadata$key)
      for (i in base::seq_along(columns)) data.table::setattr(columns[[i]], "names", metadata$element_names[[i]])
    } else {
      # [[<-.data.frame removes element names. Work on the owned container so
      # legitimate labels survive without replacing any package-produced data.
      # Assigning an attribute duplicates a shared vector, so unchanged labels are left alone.
      for (i in base::seq_along(columns)) {
        if (!base::inherits(columns[[i]], "clock_time_point") &&
            !base::identical(base::attr(columns[[i]], "names", exact = TRUE), metadata$element_names[[i]])) {
          base::attr(columns[[i]], "names") <- metadata$element_names[[i]]
        }
      }
      base::attributes(columns) <- base::list(names = metadata$names, row.names = metadata$row.names, class = metadata$class)
    }
    columns
  }

  library_rows <- function(owned, rows, library) {
    base::force(rows)
    if (base::length(owned) == 0L && base::identical(rows, base::seq_len(base::nrow(owned)))) return(owned)
    metadata <- library_frame_metadata(owned)
    standins <- library_clock_standins(owned, library)
    owned <- standins$frame
    metadata$clock <- standins$clock
    labels <- metadata$row.names
    if (base::is.integer(labels) && base::length(labels) == 2L && base::is.na(labels[[1L]])) labels <- base::seq_len(base::abs(labels[[2L]]))
    metadata$row.names <- if (!base::identical(metadata$class, "data.frame") || base::anyDuplicated(rows)) base::.set_row_names(base::length(rows)) else labels[rows]
    metadata$element_names <- base::lapply(metadata$element_names, function(labels) if (base::is.null(labels)) NULL else labels[rows])
    if (base::is.unsorted(rows)) metadata$key <- NULL
    result <- base::switch(library,
      dplyr = dplyr::dplyr_row_slice(owned, rows),
      data.table = {
        # setDT removes element names by reference. Detach only those vectors;
        # the other input columns stay read-only until the native row selection.
        columns <- base::lapply(base::seq_along(owned), function(i) {
          column <- owned[[i]]
          if (base::is.null(metadata$element_names[[i]])) column else base::unname(column)
        })
        base::names(columns) <- base::names(owned)
        data.table::setDT(columns)
        columns[rows]
      },
      collapse = collapse::ss(owned, rows),
      base::stop("Unsupported selected R library", call. = FALSE))
    library_restore(result, metadata)
  }

  library_columns <- function(owned, positions, library) {
    base::force(positions)
    prepared <- library_prepare(owned, library)
    metadata <- prepared$metadata
    metadata$names <- metadata$names[positions]
    metadata$element_names <- metadata$element_names[positions]
    if (!base::is.null(metadata$key)) {
      retained <- metadata$key %in% metadata$names
      prefix <- if (base::all(retained)) base::length(retained) else base::which(!retained)[[1L]] - 1L
      metadata$key <- if (prefix == 0L) NULL else metadata$key[base::seq_len(prefix)]
    }
    result <- base::switch(library,
      dplyr = dplyr::select(prepared$frame, dplyr::all_of(base::names(prepared$frame)[positions])),
      data.table = prepared$frame[, positions, with = FALSE],
      collapse = collapse::ss(prepared$frame, j = positions),
      base::stop("Unsupported selected R library", call. = FALSE))
    library_restore(result, metadata)
  }

  library_rename <- function(owned, position, new_name, library) {
    base::force(position)
    base::force(new_name)
    prepared <- library_prepare(owned, library)
    metadata <- prepared$metadata
    old_name <- metadata$names[[position]]
    metadata$names[[position]] <- new_name
    if (base::length(metadata$clock)) base::names(metadata$clock)[base::names(metadata$clock) == base::paste0("ow_c", position)] <- "ow_renamed"
    if (!base::is.null(metadata$key)) metadata$key[metadata$key == old_name] <- new_name
    result <- base::switch(library,
      dplyr = base::do.call(dplyr::rename, c(base::list(.data = prepared$frame), stats::setNames(base::list(position), "ow_renamed"))),
      data.table = { data.table::setnames(prepared$frame, position, "ow_renamed"); prepared$frame },
      collapse = collapse::frename(prepared$frame, "ow_renamed", cols = position, .nse = FALSE),
      base::stop("Unsupported selected R library", call. = FALSE))
    library_restore(result, metadata)
  }

  library_assign <- function(owned, positions, columns, output_names, library) {
    base::force(positions)
    base::force(columns)
    output_names <- output_names[base::seq_along(output_names)]
    column_names <- base::lapply(columns, function(column) if (base::inherits(column, "clock_time_point")) NULL else base::attr(column, "names", exact = TRUE))
    prepared <- library_prepare(owned, library)
    metadata <- prepared$metadata
    previous_names <- metadata$names
    metadata$names <- output_names
    base::length(metadata$element_names) <- base::length(output_names)
    for (i in base::seq_along(positions)) metadata$element_names[positions[[i]]] <- column_names[i]
    if (!base::is.null(metadata$key)) {
      replaced <- metadata$key %in% previous_names[positions[positions <= base::length(previous_names)]]
      prefix <- if (base::any(replaced)) base::which(replaced)[[1L]] - 1L else base::length(replaced)
      metadata$key <- if (prefix == 0L) NULL else metadata$key[base::seq_len(prefix)]
    }
    values <- stats::setNames(columns, base::paste0("ow_c", positions))
    if (library %in% c("data.table", "collapse")) {
      for (i in base::seq_along(values)) {
        alias <- base::names(values)[[i]]
        metadata$clock[[alias]] <- NULL
        if (base::inherits(values[[i]], "clock_time_point")) {
          metadata$clock[[alias]] <- values[[i]]
          values[[i]] <- base::seq_len(vctrs::vec_size(values[[i]]))
        }
      }
    }
    result <- base::switch(library,
      dplyr = dplyr::mutate(prepared$frame, !!!values),
      data.table = { for (i in base::seq_along(positions)) data.table::set(prepared$frame, j = base::names(values)[[i]], value = values[[i]]); prepared$frame },
      collapse = collapse::`ftransform<-`(prepared$frame, value = values),
      base::stop("Unsupported selected R library", call. = FALSE))
    library_restore(result, metadata)
  }

  library_comparison_keys <- function(keys, exact = FALSE, missing_equal = FALSE, integer64_text = NULL) {
    row_count <- if (base::is.data.frame(keys)) base::nrow(keys) else if (base::length(keys) == 0L) 0L else base::length(keys[[1L]])
    columns <- base::lapply(base::seq_along(keys), function(i) {
      column <- if (base::inherits(keys[[i]], "clock_time_point")) keys[[i]] else base::unname(keys[[i]])
      if (base::identical(base::class(column), "integer64")) {
        if (!base::is.function(integer64_text)) base::stop("Native R comparison requires its exact integer64 converter", call. = FALSE)
        return(integer64_text(column))
      }
      if (base::inherits(column, "clock_time_point")) return(clock_ticks(column))
      if (exact && base::is.double(column)) {
        values <- base::unclass(column)
        values[!base::is.na(values) & values == 0] <- 0
        text <- base::sprintf("%.17g", values)
        text[base::is.na(values)] <- NA_character_
        return(text)
      }
      if (missing_equal && base::is.double(column)) column[base::is.nan(column)] <- NA_real_
      column
    })
    base::attributes(columns) <- base::list(
      names = base::paste0("ow_key", base::seq_along(columns)),
      class = "data.frame", row.names = base::.set_row_names(row_count))
    columns
  }

  library_order <- function(keys, directions, library, integer64_text = NULL) {
    row_count <- if (base::is.data.frame(keys)) base::nrow(keys) else if (base::length(keys) == 0L) 0L else base::length(keys[[1L]])
    expanded <- base::list()
    ordering <- base::integer()
    for (i in base::seq_along(keys)) {
      column <- if (base::inherits(keys[[i]], "clock_time_point")) keys[[i]] else base::unname(keys[[i]])
      if (base::identical(base::class(column), "integer64")) {
        if (!base::is.function(integer64_text)) base::stop("Native R ordering requires its exact integer64 converter", call. = FALSE)
        text <- integer64_text(column)
        text[base::is.na(text)] <- "0"
        negative <- base::startsWith(text, "-")
        digits <- base::ifelse(negative, base::substring(text, 2L), text)
        padded <- base::paste0(base::strrep("0", 19L - base::nchar(digits)), digits)
        signed <- base::ifelse(negative, base::chartr("0123456789", "9876543210", padded), padded)
        expanded <- c(expanded, base::list(base::as.integer(!negative), signed))
        ordering <- c(ordering, base::rep.int(directions[[i]], 2L))
      } else if (base::inherits(column, "clock_time_point")) {
        proxy <- vctrs::vec_proxy_order(column)
        parts <- base::lapply(proxy, function(values) { values[base::is.na(values)] <- 0; values })
        expanded <- c(expanded, parts)
        ordering <- c(ordering, base::rep.int(directions[[i]], base::length(parts)))
      } else {
        if (base::is.factor(column)) column <- base::as.integer(column)
        if (base::is.object(column)) column <- base::unclass(column)
        column[base::is.na(column)] <- if (base::is.character(column)) "" else 0
        expanded <- c(expanded, base::list(column))
        ordering <- c(ordering, directions[[i]])
      }
    }
    expanded[[base::length(expanded) + 1L]] <- base::seq_len(row_count)
    ordering <- c(ordering, 1L)
    base::attributes(expanded) <- base::list(names = base::paste0("ow_order", base::seq_along(expanded)), class = "data.frame", row.names = base::.set_row_names(row_count))
    fields <- base::names(expanded)
    ordered <- base::switch(library,
      dplyr = {
        expressions <- base::lapply(base::seq_along(fields), function(i) {
          field <- base::as.name(fields[[i]])
          if (ordering[[i]] == 1L) field else base::substitute(dplyr::desc(column), base::list(column = field))
        })
        dplyr::arrange(expanded, !!!expressions, .locale = "C")
      },
      data.table = {
        previous_rounding <- data.table::getNumericRounding()
        base::on.exit(data.table::setNumericRounding(previous_rounding), add = TRUE)
        data.table::setNumericRounding(0L)
        data.table::setDT(expanded)
        data.table::setorderv(expanded, fields, ordering)
        expanded
      },
      collapse = collapse::roworderv(expanded, cols = fields, decreasing = ordering == -1L),
      base::stop("Unsupported selected R library", call. = FALSE))
    ordered[[base::length(ordered)]]
  }

  library_duplicates <- function(keys, keep, library, integer64_text = NULL) {
    if (base::any(base::vapply(base::seq_along(keys), function(position) base::is.list(base::.subset2(keys, position)) && !base::inherits(base::.subset2(keys, position), "clock_time_point"), base::logical(1L)))) {
      base::stop("Duplicate comparison requires scalar columns; extract or explode the selected nested columns first", call. = FALSE)
    }
    keys <- library_comparison_keys(keys, integer64_text = integer64_text)
    duplicate_direction <- function(from_last) base::switch(library,
      dplyr = {
        rows <- base::seq_len(base::nrow(keys))
        if (from_last) rows <- base::rev(rows)
        compared <- dplyr::slice(keys, .env$rows)
        fields <- base::names(compared)
        compared <- dplyr::mutate(compared, ow_row = .env$rows)
        retained <- dplyr::distinct(compared, dplyr::across(dplyr::all_of(fields)), .keep_all = TRUE)$ow_row
        !base::seq_len(base::nrow(keys)) %in% retained
      },
      data.table = { data.table::setDT(keys); base::duplicated(keys, fromLast = from_last) },
      collapse = if (from_last) {
        reversed <- collapse::ss(keys, base::rev(base::seq_len(base::nrow(keys))))
        base::rev(collapse::fduplicated(reversed))
      } else collapse::fduplicated(keys),
      base::stop("Unsupported selected R library", call. = FALSE))
    if (base::identical(keep, "first")) return(duplicate_direction(FALSE))
    if (base::identical(keep, "last")) return(duplicate_direction(TRUE))
    duplicate_direction(FALSE) | duplicate_direction(TRUE)
  }

  library_group_apply <- function(keys, library, evaluate_rows, integer64_text = NULL) {
    keys <- library_comparison_keys(keys, exact = TRUE, missing_equal = TRUE, integer64_text = integer64_text)
    if (base::nrow(keys) == 0L) return(base::list())
    fields <- base::names(keys)
    evaluate <- function(rows) base::list(rows = base::as.integer(rows), result = evaluate_rows(base::as.integer(rows)))
    groups <- base::switch(library,
      dplyr = {
        keys <- dplyr::mutate(keys, ow_row = base::seq_len(base::nrow(keys)))
        grouped <- dplyr::group_by(keys, dplyr::across(dplyr::all_of(fields)), .drop = TRUE)
        dplyr::group_map(grouped, function(.x, .y) evaluate(.x$ow_row))
      },
      data.table = {
        data.table::setDT(keys)
        keys[, base::list(ow_group = base::list(evaluate(.I))), by = fields]$ow_group
      },
      collapse = collapse::BY(base::seq_len(base::nrow(keys)), collapse::GRP(keys, sort = FALSE),
        evaluate, return = "list", use.g.names = FALSE),
      base::stop("Unsupported selected R library", call. = FALSE))
    ordered <- groups[base::order(base::vapply(groups, function(group) group$rows[[1L]], base::integer(1L)))]
    base::lapply(ordered, `[[`, "result")
  }

  library_helpers_for <- function(requested) {
    dependencies <- list(
      abort = character(), require_package = character(), require_r_library = c("abort", "require_package"), library_frame_metadata = character(),
      library_clock_standins = character(),
      library_prepare = c("library_frame_metadata", "library_clock_standins"), library_restore = character(),
      library_rows = c("library_frame_metadata", "library_clock_standins", "library_restore"),
      library_columns = c("library_prepare", "library_restore"),
      library_rename = c("library_prepare", "library_restore"),
      library_assign = c("library_prepare", "library_restore"),
      clock_ticks = character(), library_comparison_keys = "clock_ticks", library_order = character(),
      library_duplicates = "library_comparison_keys",
      library_group_apply = "library_comparison_keys",
      library_pivot_longer = c("abort", "library_prepare", "library_restore", "library_rows", "library_columns", "library_assign"),
      library_pivot_wider = c("abort", "library_prepare", "library_restore", "library_rows", "library_columns", "library_assign", "library_group_apply")
    )
    required <- unique(requested)
    if (any(!required %in% names(dependencies))) stop("Unknown native R library helper", call. = FALSE)
    repeat {
      expanded <- unique(c(unlist(dependencies[required], use.names = FALSE), required))
      if (identical(expanded, required)) break
      required <- expanded
    }
    stats::setNames(lapply(required, get, envir = environment(library_helpers_for), inherits = FALSE), required)
  }

  library_pivot_longer <- function(owned, id_positions, value_positions, variable_name, value_name, library) {
    base::force(id_positions)
    base::force(value_positions)
    base::force(variable_name)
    base::force(value_name)
    row_count <- base::nrow(owned)
    rows <- base::rep.int(base::seq_len(row_count), base::length(value_positions))
    prepared <- library_prepare(owned, library)
    metadata <- prepared$metadata
    source_names <- metadata$names
    metadata$names <- c(source_names[id_positions], variable_name, value_name)
    metadata$row.names <- base::.set_row_names(base::length(rows))
    metadata$key <- NULL
    metadata$element_names <- c(base::lapply(metadata$element_names[id_positions], function(labels) if (base::is.null(labels)) NULL else labels[rows]), base::list(NULL, NULL))
    labels <- base::rep(source_names[value_positions], each = row_count)
    working <- prepared$frame
    clock_aliases <- base::paste0("ow_c", value_positions)
    if (base::all(clock_aliases %in% base::names(metadata$clock))) {
      # Distinct stand-ins per input column let the reshaped rows index the stacked clock values.
      metadata$clock$ow_value <- base::do.call(vctrs::vec_c, base::unname(metadata$clock[clock_aliases]))
      for (index in base::seq_along(value_positions)) {
        placeholders <- (index - 1L) * row_count + base::seq_len(row_count)
        if (base::inherits(working, "data.table")) data.table::set(working, j = value_positions[[index]], value = placeholders) else working[[value_positions[[index]]]] <- placeholders
      }
    }
    result <- base::switch(library,
      dplyr = {
        # dplyr has no reshape verb. Its slice/select/mutate operations construct
        # the actual output while this bounded vector kernel preserves types.
        first <- working[[value_positions[[1L]]]]
        if (base::inherits(first, "clock_time_point")) {
          values <- base::do.call(vctrs::vec_c, base::unname(base::lapply(value_positions, function(position) working[[position]])))
        } else {
          values <- base::vector(base::typeof(first), base::length(rows))
          cursor <- 0L
          for (position in value_positions) {
            storage <- base::unclass(working[[position]])
            base::attributes(storage) <- NULL
            if (row_count != 0L) values[cursor + base::seq_len(row_count)] <- storage
            cursor <- cursor + row_count
          }
          attrs <- base::attributes(first)
          attrs$names <- NULL
          base::attributes(values) <- attrs
        }
        retained <- if (base::length(id_positions)) id_positions else value_positions[[1L]]
        selected <- library_rows(library_columns(working, retained, library), rows, library)
        if (base::length(id_positions)) {
          outputs <- base::length(selected) + 1:2
          selected <- library_assign(selected, outputs, base::list(labels, values),
            c(base::names(selected), "ow_variable", "ow_value"), library)
          selected
        } else {
          # With no identifiers, replace the one sliced value column instead
          # of expanding every input value column only to discard them.
          selected <- library_assign(selected, 1:2, base::list(values, labels),
            c("ow_value", "ow_variable"), library)
          library_columns(selected, 2:1, library)
        }
      },
      data.table = {
        prototype <- working[[value_positions[[1L]]]]
        reshaped <- data.table::melt(working, id.vars = base::names(working)[id_positions],
          measure.vars = base::names(working)[value_positions], variable.name = "ow_variable", value.name = "ow_value",
          variable.factor = FALSE, value.factor = base::is.factor(prototype))
        if (base::is.factor(prototype)) {
          source_levels <- base::attr(prototype, "levels", exact = TRUE)
          plain_levels <- source_levels
          base::attributes(plain_levels) <- NULL
          actual_levels <- base::attr(reshaped$ow_value, "levels", exact = TRUE)
          base::attributes(actual_levels) <- NULL
          if (!base::identical(base::typeof(reshaped$ow_value), base::typeof(prototype)) ||
              !base::identical(base::class(reshaped$ow_value), base::class(prototype)) ||
              !base::identical(actual_levels, plain_levels)) abort("internal-error", "The selected R library changed Pivot longer factor metadata")
          # melt rebuilds the same level domain without its admitted AsIs
          # wrapper. Preserve that metadata after checking the native domain.
          data.table::setattr(reshaped$ow_value, "levels", source_levels)
        }
        reshaped
      },
      collapse = collapse::pivot(working, ids = base::names(working)[id_positions],
        values = base::names(working)[value_positions], names = base::list("ow_variable", "ow_value"),
        factor = base::character(), na.rm = FALSE),
      base::stop("Unsupported selected R library", call. = FALSE))
    if (!base::identical(library, "dplyr")) {
      result <- library_assign(result, base::length(id_positions) + 1L, base::list(labels), base::names(result), library)
    }
    library_restore(result, metadata)
  }

  library_pivot_wider <- function(owned, id_positions, names_position, value_position, domain, library, integer64_text = NULL) {
    base::force(id_positions)
    base::force(names_position)
    base::force(value_position)
    base::force(domain)
    names_column <- owned[[names_position]]
    labels <- if (base::is.factor(names_column)) base::attr(names_column, "levels", exact = TRUE)[base::unclass(names_column)] else base::unclass(names_column)
    if (base::anyNA(labels) || base::any(!labels %in% domain$keys)) abort("invalid-view-value", "Every Pivot wider names-from value must match one declared output key")
    row_count <- base::nrow(owned)
    groups <- if (base::length(id_positions) == 0L) {
      if (row_count == 0L) base::list() else base::list(base::seq_len(row_count))
    } else library_group_apply(base::lapply(id_positions, function(i) owned[[i]]), library, function(rows) rows, integer64_text)
    group_count <- base::length(groups)
    group_ids <- base::integer(row_count)
    first_rows <- base::integer(group_count)
    for (i in base::seq_along(groups)) {
      group_ids[groups[[i]]] <- i
      first_rows[[i]] <- groups[[i]][[1L]]
    }
    ordinals <- base::match(labels, domain$keys)
    if (base::anyDuplicated(base::paste(group_ids, ordinals, sep = ":"))) abort("invalid-view-value", "Pivot wider found duplicate identifier-and-key rows")
    source <- owned[[value_position]]
    clock_values <- base::inherits(source, "clock_time_point")
    missing_values <- function(count) {
      if (clock_values) return(vctrs::vec_slice(source, base::rep.int(NA_integer_, count)))
      storage <- base::vector(base::typeof(source), count)
      if (base::identical(base::class(source), "integer64")) {
        storage[] <- base::unclass(bit64::NA_integer64_)[[1L]]
      } else storage[] <- NA
      attrs <- base::attributes(source)
      attrs$names <- NULL
      base::attributes(storage) <- attrs
      storage
    }
    output_aliases <- base::paste0("ow_value", base::seq_along(domain$keys))
    pivot_source <- base::structure(base::list(ow_group = group_ids, ow_name = output_aliases[ordinals], ow_value = if (clock_values) base::seq_len(row_count) else source),
      class = "data.frame", row.names = base::.set_row_names(row_count))
    output_columns <- if (group_count == 0L) {
      # There are no groups to reshape; collapse::pivot refuses an empty wider
      # result. The selected assignment/selection verbs still create its schema.
      base::lapply(domain$keys, function(key) missing_values(0L))
    } else if (base::identical(library, "dplyr")) {
      base::lapply(base::seq_along(domain$keys), function(i) {
        values <- missing_values(group_count)
        selected <- base::which(ordinals == i)
        if (clock_values) {
          values[group_ids[selected]] <- source[selected]
          return(values)
        }
        storage <- base::unclass(values)
        base::attributes(storage) <- NULL
        source_storage <- base::unclass(source)
        base::attributes(source_storage) <- NULL
        storage[group_ids[selected]] <- source_storage[selected]
        base::attributes(storage) <- base::attributes(values)
        storage
      })
    } else {
      reshaped <- base::switch(library,
        data.table = { data.table::setDT(pivot_source); data.table::dcast(pivot_source, ow_group ~ ow_name, value.var = "ow_value") },
        collapse = collapse::pivot(pivot_source, ids = "ow_group", names = "ow_name", values = "ow_value", how = "wider", check.dups = FALSE, sort = FALSE),
        base::stop("Unsupported selected R library", call. = FALSE))
      if (group_count != 0L) reshaped <- library_rows(reshaped, base::match(base::seq_len(group_count), reshaped[[1L]]), library)
      base::lapply(output_aliases, function(name) {
        if (!name %in% base::names(reshaped)) return(missing_values(group_count))
        if (clock_values) vctrs::vec_slice(source, reshaped[[name]]) else reshaped[[name]]
      })
    }
    result <- library_rows(owned, first_rows, library)
    # Group keys share the established NA/NaN equality and visible missing value.
    normalized <- base::lapply(id_positions, function(i) {
      column <- result[[i]]
      if (base::is.double(column) && !base::is.object(column)) column[base::is.na(column)] <- NA_real_
      column
    })
    if (base::length(normalized)) result <- library_assign(result, id_positions, normalized, base::names(result), library)
    outputs <- base::length(result) + base::seq_along(domain$keys)
    result <- library_assign(result, outputs, output_columns,
      c(base::names(result), domain$names), library)
    result <- library_columns(result, c(id_positions, outputs), library)
    if (base::inherits(result, "data.table")) {
      data.table::setattr(result, "sorted", NULL)
      data.table::setattr(result, "row.names", base::.set_row_names(group_count))
    } else base::attr(result, "row.names") <- base::.set_row_names(group_count)
    result
  }

  key_column_ids <- function(snapshot, flavor, names, budget) {
    if (flavor != "r.data.table") return(json_array(character()))
    keys <- data_table_key_names(snapshot)
    ids <- vapply(keys, function(key) {
      positions <- which(names == key)
      if (length(positions) != 1L) {
        abort("invalid-data-table-key", "a data.table key does not identify exactly one column")
      }
      sprintf("r:c:%d", positions[[1L]] - 1L)
    }, character(1L), USE.NAMES = FALSE)
    for (index in seq_along(ids)) {
      spend_json_string(budget, ids[[index]], sprintf("key column %d", index))
      spend_payload_budget(budget, 1L, "data.table key metadata")
    }
    json_array(ids)
  }

  exact_named_list <- function(value, fields, label) {
    if (!is.list(value) || is.object(value)) {
      abort("invalid-view-query", sprintf("%s must be a plain named list", label))
    }
    attribute_names <- names(attributes(value)) %||% character()
    if (!identical(attribute_names, "names")) {
      abort("invalid-view-query", sprintf("%s has unsupported attributes", label))
    }
    field_names <- names(value)
    if (
      length(field_names) != length(fields) ||
        anyNA(field_names) ||
        any(field_names == "") ||
        anyDuplicated(field_names) ||
        !setequal(field_names, fields)
    ) {
      abort("invalid-view-query", sprintf("%s has missing or unknown fields", label))
    }
    value
  }

  scalar_choice <- function(value, choices, label) {
    if (!is.character(value) || length(value) != 1L || is.na(value) || !value %in% choices) {
      abort("invalid-view-query", sprintf("%s must be one of: %s", label, paste(choices, collapse = ", ")))
    }
    value
  }

  resolve_sort_rules <- function(sort_rules, descriptor) {
    maximum_rules_for_frame <- min(maximum_sort_rules, descriptor$shape$columns)
    if (
      !is.list(sort_rules) ||
        is.object(sort_rules) ||
        !is.null(attributes(sort_rules)) ||
        length(sort_rules) > maximum_rules_for_frame
    ) {
      abort(
        "invalid-view-query",
        sprintf("sort_rules must be an unnamed list of no more than %d rules", maximum_rules_for_frame)
      )
    }

    resolved <- lapply(seq_along(sort_rules), function(index) {
      label <- sprintf("sort_rules[[%d]]", index)
      rule <- exact_named_list(sort_rules[[index]], c("column", "direction", "nulls"), label)
      reference <- exact_named_list(rule$column, c("id", "name"), paste0(label, "$column"))
      column_id <- bounded_utf8(reference$id, paste0(label, "$column$id"), maximum_column_id_bytes)
      column_name <- bounded_utf8(reference$name, paste0(label, "$column$name"), maximum_name_bytes)
      schema_ids <- vapply(descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      position <- match(column_id, schema_ids)
      if (is.na(position) || !identical(descriptor$schema[[position]]$name, column_name)) {
        abort("stale-column", sprintf("%s does not match the captured schema", paste0(label, "$column")))
      }
      if (nested_kind(descriptor$schema[[position]]$semantics)) abort("invalid-view-query", "Extract or explode nested columns before sorting them")
      list(
        position = position,
        columnId = column_id,
        direction = scalar_choice(rule$direction, c("asc", "desc"), paste0(label, "$direction")),
        nulls = scalar_choice(rule$nulls, c("first", "last"), paste0(label, "$nulls"))
      )
    })
    column_ids <- vapply(resolved, `[[`, character(1L), "columnId", USE.NAMES = FALSE)
    if (anyDuplicated(column_ids)) {
      abort("invalid-view-query", "sort_rules may address each column only once")
    }
    resolved
  }

  exact_named_list_optional <- function(value, required, optional, label) {
    if (!is.list(value) || is.object(value)) {
      abort("invalid-view-query", sprintf("%s must be a plain named list", label))
    }
    attribute_names <- names(attributes(value)) %||% character()
    if (!identical(attribute_names, "names")) {
      abort("invalid-view-query", sprintf("%s has unsupported attributes", label))
    }
    field_names <- names(value)
    if (
      anyNA(field_names) ||
        any(field_names == "") ||
        anyDuplicated(field_names) ||
        !all(required %in% field_names) ||
        any(!field_names %in% c(required, optional))
    ) {
      abort("invalid-view-query", sprintf("%s has missing or unknown fields", label))
    }
    value
  }

  resolve_column_reference <- function(reference, descriptor, label) {
    reference <- exact_named_list(reference, c("id", "name"), label)
    column_id <- bounded_utf8(reference$id, paste0(label, "$id"), maximum_column_id_bytes)
    column_name <- bounded_utf8(reference$name, paste0(label, "$name"), maximum_name_bytes)
    schema_ids <- vapply(descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    position <- match(column_id, schema_ids)
    if (is.na(position) || !identical(descriptor$schema[[position]]$name, column_name)) {
      abort("stale-column", sprintf("%s does not match the captured schema", label))
    }
    list(position = position, columnId = column_id, name = column_name)
  }

  is_private_column_name <- function(value) {
    folded <- chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", value)
    startsWith(folded, private_row_id_prefix)
  }

  predicate_operators <- list(
    string = c(
      "contains", "startsWith", "endsWith", "equals", "notEquals", "gt", "gte", "lt", "lte", "between",
      "isNull", "isNotNull"
    ),
    integer = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
    float = c(
      "equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull", "isNaN",
      "isNotNaN"
    ),
    boolean = c("equals", "notEquals", "isNull", "isNotNull"),
    datetime = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
    date = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
    duration = c("equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"),
    list = c("isNull", "isNotNull"),
    struct = c("isNull", "isNotNull")
  )

  normalize_integer_text <- function(value, label) {
    text <- if (is.character(value) && length(value) == 1L && !is.na(value)) {
      value
    } else if (is.numeric(value) && length(value) == 1L && is.finite(value) && value == floor(value)) {
      format(value, scientific = FALSE, trim = TRUE)
    } else {
      abort("invalid-view-value", sprintf("%s must be a decimal integer", label))
    }
    if (!grepl("^[+-]?[0-9]+\\z", text, perl = TRUE)) {
      abort("invalid-view-value", sprintf("%s must be a decimal integer", label))
    }
    negative <- startsWith(text, "-")
    digits <- sub("^[+-]", "", text)
    digits <- sub("^0+(?=[0-9])", "", digits, perl = TRUE)
    if (identical(digits, "0")) negative <- FALSE
    paste0(if (negative) "-" else "", digits)
  }

  compare_integer_text <- function(left, right) {
    left <- normalize_integer_text(left, "left integer comparison value")
    right <- normalize_integer_text(right, "right integer comparison value")
    if (identical(left, right)) return(0L)
    left_negative <- startsWith(left, "-")
    right_negative <- startsWith(right, "-")
    if (left_negative != right_negative) return(if (left_negative) -1L else 1L)
    left_digits <- if (left_negative) substring(left, 2L) else left
    right_digits <- if (right_negative) substring(right, 2L) else right
    left_length <- nchar(left_digits, type = "bytes")
    right_length <- nchar(right_digits, type = "bytes")
    if (left_length != right_length) {
      magnitude <- if (left_length < right_length) -1L else 1L
      return(if (left_negative) -magnitude else magnitude)
    }
    left_codes <- utf8ToInt(left_digits)
    right_codes <- utf8ToInt(right_digits)
    first_difference <- which(left_codes != right_codes)[[1L]]
    magnitude <- if (left_codes[[first_difference]] < right_codes[[first_difference]]) -1L else 1L
    if (left_negative) -magnitude else magnitude
  }

  validate_integer64_text <- function(text, label) {
    if (
      compare_integer_text(text, "-9223372036854775808") < 0L ||
        compare_integer_text(text, "9223372036854775807") > 0L
    ) {
      abort("invalid-view-value", sprintf("%s is outside the signed 64-bit range", label))
    }
    text
  }

  parse_finite_number <- function(value, label, allow_infinity = FALSE) {
    if (
      (is.integer(value) || is.double(value)) && !is.object(value) &&
        length(value) == 1L && !is.na(value) && is.finite(value)
    ) {
      return(as.double(value))
    }
    text <- if (is.character(value) && length(value) == 1L && !is.na(value)) {
      value
    } else if (is.numeric(value) && length(value) == 1L && !is.na(value)) {
      as.character(value)
    } else {
      abort("invalid-view-value", sprintf("%s must be a decimal number", label))
    }
    if (allow_infinity && grepl("^(?:[+-]?Infinity|-?inf)\\z", text, perl = TRUE)) {
      return(if (startsWith(text, "-")) -Inf else Inf)
    }
    if (!grepl("^[+-]?(?:(?:[0-9]+(?:\\.[0-9]*)?)|(?:\\.[0-9]+))(?:[eE][+-]?[0-9]+)?\\z", text, perl = TRUE)) {
      abort("invalid-view-value", sprintf("%s must be a decimal number", label))
    }
    if (!requireNamespace("jsonlite", quietly = TRUE)) {
      abort("missing-package", "jsonlite is required to parse an R numeric value")
    }
    parts <- strsplit(text, "[eE]", perl = TRUE)[[1L]]
    mantissa <- sub("^\\+", "", parts[[1L]])
    mantissa <- sub("^(-?)0+(?=[0-9])", "\\1", mantissa, perl = TRUE)
    mantissa <- sub("^\\.", "0.", mantissa)
    mantissa <- sub("^-\\.", "-0.", mantissa)
    if (!grepl(".", mantissa, fixed = TRUE)) {
      mantissa <- paste0(mantissa, ".0")
    } else if (endsWith(mantissa, ".")) {
      mantissa <- paste0(mantissa, "0")
    }
    normalized <- paste0(mantissa, if (length(parts) == 2L) paste0("e", parts[[2L]]) else "")
    number <- jsonlite::parse_json(normalized)
    if (!is.finite(number)) abort("invalid-view-value", sprintf("%s is outside the finite numeric range", label))
    number
  }

  parse_boolean <- function(value, label) {
    if (is.logical(value) && length(value) == 1L && !is.na(value)) return(value)
    if (!is.character(value) || length(value) != 1L || is.na(value)) {
      abort("invalid-view-value", sprintf("%s must be true or false", label))
    }
    normalized <- tolower(trimws(value))
    if (!normalized %in% c("true", "false")) {
      abort("invalid-view-value", sprintf("%s must be true or false", label))
    }
    identical(normalized, "true")
  }

  parse_date_key <- function(value, label) {
    text <- bounded_utf8(as.character(value), label)
    if (!grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", text, perl = TRUE)) {
      abort("invalid-view-value", sprintf("%s must use YYYY-MM-DD", label))
    }
    if (identical(substring(text, 1L, 4L), "0000")) {
      abort("invalid-view-value", sprintf("%s is outside the supported date range", label))
    }
    parsed <- suppressWarnings(as.Date(text, format = "%Y-%m-%d"))
    if (is.na(parsed)) abort("invalid-view-value", sprintf("%s is not a valid date", label))
    exact_double(as.double(parsed))
  }

  parse_datetime_key <- function(value, semantics, label) {
    text <- bounded_utf8(as.character(value), label)
    match <- regexec(
      "^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(\\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:?[0-9]{2})?\\z",
      text,
      perl = TRUE
    )
    parts <- regmatches(text, match)[[1L]]
    if (length(parts) == 0L) {
      abort("invalid-view-value", sprintf("%s must be an ISO datetime", label))
    }
    if (identical(substring(parts[[2L]], 1L, 4L), "0000")) {
      abort("invalid-view-value", sprintf("%s is outside the supported datetime range", label))
    }
    hours <- as.integer(parts[[3L]])
    minutes <- as.integer(parts[[4L]])
    seconds <- if (identical(parts[[5L]], "")) 0L else as.integer(parts[[5L]])
    zone <- parts[[7L]]
    if (hours > 23L || minutes > 59L || seconds > 59L) {
      abort("invalid-view-value", sprintf("%s has invalid time fields", label))
    }
    has_zone <- !identical(zone, "")
    if (has_zone && !identical(zone, "Z")) {
      zone_digits <- gsub(":", "", substring(zone, 2L), fixed = TRUE)
      if (as.integer(substring(zone_digits, 1L, 2L)) > 23L || as.integer(substring(zone_digits, 3L, 4L)) > 59L) {
        abort("invalid-view-value", sprintf("%s has invalid timezone fields", label))
      }
    }
    timezone <- if (has_zone) "UTC" else (semantics$timezone %||% "UTC")
    if (identical(timezone, "")) timezone <- "UTC"
    fraction <- parts[[6L]]
    normalized_zone <- if (!has_zone) "" else if (identical(zone, "Z")) "+0000" else gsub(":", "", zone, fixed = TRUE)
    normalized <- sprintf(
      "%sT%02d:%02d:%02d%s%s",
      parts[[2L]],
      hours,
      minutes,
      seconds,
      fraction,
      normalized_zone
    )
    format <- if (has_zone) "%Y-%m-%dT%H:%M:%OS%z" else "%Y-%m-%dT%H:%M:%OS"
    parsed <- suppressWarnings(as.POSIXct(strptime(normalized, format = format, tz = timezone)))
    if (length(parsed) != 1L || is.na(parsed)) {
      abort("invalid-view-value", sprintf("%s is not a valid datetime", label))
    }
    if (!has_zone) {
      local <- as.POSIXlt(parsed, tz = timezone)
      expected_seconds <- seconds + if (identical(fraction, "")) 0 else as.double(fraction)
      expected_date <- as.integer(strsplit(parts[[2L]], "-", fixed = TRUE)[[1L]])
      if (
        local$year + 1900L != expected_date[[1L]] ||
          local$mon + 1L != expected_date[[2L]] ||
          local$mday != expected_date[[3L]] ||
          local$hour != hours ||
          local$min != minutes ||
          abs(local$sec - expected_seconds) > 1e-6
      ) {
        abort("invalid-view-value", sprintf("%s is not a valid local datetime in %s", label, timezone))
      }
    }
    as.double(parsed)
  }

  load_sibling_module <- function(attach_name, filename) {
    if (exists(attach_name, inherits = TRUE)) return(get(attach_name, inherits = TRUE))
    source_path <- NULL
    for (idx in rev(seq_len(sys.nframe()))) {
      frame <- sys.frame(idx)
      for (var_name in c("ofile", "file")) {
        candidate <- tryCatch(get(var_name, envir = frame, inherits = FALSE), error = function(e) NULL)
        if (is.character(candidate) && length(candidate) == 1L && nzchar(candidate) && grepl("frame_contract\\.R$", candidate)) {
          source_path <- candidate
          break
        }
      }
      if (!is.null(source_path)) break
    }
    if (is.null(source_path)) {
      stop(sprintf("Open Wrangler requires %s before frame_contract.R.", filename), call. = FALSE)
    }
    sibling_env <- new.env(parent = baseenv())
    sys.source(file.path(dirname(source_path), filename), envir = sibling_env, keep.source = FALSE)
    get(attach_name, envir = sibling_env, inherits = FALSE)
  }
  load_sibling_module("openwrangler_r_operation_catalog_attach", "operation_catalog_generated.R")(environment())
  load_sibling_module("openwrangler_r_expression_ir_attach", "expression_ir.R")(environment())
  load_sibling_module("openwrangler_r_frame_profiling_attach", "frame_profiling.R")(environment())
  new_capture_metrics <- function() {
    metrics <- new.env(parent = emptyenv())
    metrics$nullableScans <- 0
    metrics$sourceReads <- 0
    metrics$directPageSlices <- 0
    metrics$directRowPositions <- 0
    metrics$sortOrderBuilds <- 0
    metrics$sortOrderRows <- 0
    metrics$sortColumnSnapshots <- 0
    metrics$profileColumns <- 0
    metrics$datasetProfiles <- 0
    metrics
  }

  add_metric <- function(metrics, name, amount = 1) {
    metrics[[name]] <- metrics[[name]] + as.double(amount)
  }

  inspect_frame <- function(value, conservative_nullable, validate_values, metrics, expected_schema = NULL, validated_columns = NULL) {
    if (!is.data.frame(value)) {
      abort("unsupported-frame", "the value is not an R dataframe")
    }
    row_count <- as.integer(validate_frame_structure(value))
    value <- normalize_supported_frame(value)
    flavor <- frame_flavor(value)
    assert_frame_attributes(value, flavor)
    column_count <- storage_length(value)
    whole_number(row_count, "row count", maximum_rows)
    whole_number(column_count, "column count", maximum_columns)
    metadata_budget <- new_payload_budget()
    spend_payload_budget(metadata_budget, metadata_base_bytes, "R frame metadata")
    column_names <- attr(value, "names", exact = TRUE)
    if (!is.character(column_names) || storage_length(column_names) != column_count) {
      abort("invalid-schema", "the dataframe does not have one name per column")
    }
    column_names <- plain_metadata_storage(column_names)
    column_names <- vapply(
      seq_along(column_names),
      function(index) bounded_utf8(
        .subset2(column_names, index),
        sprintf("column name %d", index),
        maximum_name_bytes
      ),
      character(1L),
      USE.NAMES = FALSE
    )
    for (index in seq_along(column_names)) {
      spend_json_string(
        metadata_budget,
        .subset2(column_names, index),
        sprintf("column name %d", index)
      )
    }

    integer64_bindings <- NULL
    schema <- lapply(seq_len(column_count), function(index) {
      spend_payload_budget(metadata_budget, column_fixed_bytes, sprintf("column %d metadata", index))
      column <- .subset2(value, index)
      # Only clock, factor, and nested values are scanned. A column identical to one an isolated capture already
      # validated would pass the same checks, so unchanged columns are not rescanned by every derived frame.
      already_validated <- !is.null(validated_columns) && index <= length(validated_columns) &&
        (clock_is_column(column) || is.factor(column) || is.list(column)) &&
        identical(column, .subset2(validated_columns, index))
      if (is.null(integer64_bindings) && inherits(column, "integer64")) {
        integer64_bindings <<- ensure_integer64_bindings()
      }
      semantics <- column_semantics(
        column,
        sprintf("column %d", index),
        metadata_budget,
        validate_values = validate_values && !already_validated,
        expected = if (!is.null(expected_schema) && index <= length(expected_schema) && !is.null(.subset2(expected_schema, index)) && nested_kind(.subset2(expected_schema, index)$semantics)) .subset2(expected_schema, index)$semantics else NULL,
        integer64_bindings = integer64_bindings
      )
      nullable <- if (isTRUE(conservative_nullable)) {
        TRUE
      } else {
        add_metric(metrics, "nullableScans")
        column_has_missing(.subset2(value, index), semantics, integer64_bindings)
      }
      list(
        id = sprintf("r:c:%d", index - 1L),
        name = .subset2(column_names, index),
        position = index - 1L,
        rawType = raw_column_type(semantics),
        type = public_column_type(semantics$kind),
        nullable = nullable,
        semantics = semantics
      )
    })

    if (identical(flavor, "r.data.table") && any(vapply(schema, function(column) identical(column$semantics$kind, "clock_datetime"), logical(1L)))) {
      abort("unsupported-frame", "Exact clock timestamps require a data.frame or tibble")
    }
    descriptor <- list(
      contractVersion = contract_version,
      dataframeFlavor = flavor,
      shape = list(rows = row_count, columns = column_count),
      frameSemantics = list(
        classes = bounded_text_array(class(value), "frame classes", maximum_name_bytes, metadata_budget),
        rowNames = if (.row_names_info(value, type = 1L) > 0L) "explicit" else "positional",
        keyColumnIds = key_column_ids(value, flavor, column_names, metadata_budget)
      ),
      schema = json_array(schema)
    )
    list(descriptor = descriptor, metadataBytes = metadata_budget$used, flavor = flavor)
  }

  new_sort_cache <- function() {
    cache <- new.env(parent = emptyenv())
    cache$valid <- FALSE
    cache$rules <- list()
    cache$rowPositions <- integer()
    cache$columns <- list()
    cache$bytes <- 0
    cache
  }

  clear_sort_cache <- function(cache) {
    cache$valid <- FALSE
    cache$rules <- list()
    cache$rowPositions <- integer()
    cache$columns <- list()
    cache$bytes <- 0
    invisible(NULL)
  }

  clear_file_filter_cache <- function(cache) {
    if (!is.null(cache)) {
      cache$capture <- NULL
      cache$key <- NULL
      cache$rows <- integer()
      cache$sorts <- NULL
    }
    invisible(NULL)
  }

  new_file_filter_cache <- function() {
    cache <- new.env(parent = emptyenv())
    clear_file_filter_cache(cache)
    cache
  }

  set_sequential_row_origins <- function(capture, row_count, row_identity_domain, offset = 0L) {
    if (
      !is.numeric(row_count) || !is.null(attributes(row_count)) ||
        length(row_count) != 1L || is.na(row_count) ||
        !is.finite(row_count) || row_count < 0 || row_count != floor(row_count) ||
        !is.numeric(row_identity_domain) || length(row_identity_domain) != 1L ||
        !is.null(attributes(row_identity_domain)) ||
        is.na(row_identity_domain) || !is.finite(row_identity_domain) ||
        row_identity_domain < row_count || row_identity_domain != floor(row_identity_domain) ||
        !is.numeric(offset) || !is.null(attributes(offset)) ||
        length(offset) != 1L || is.na(offset) ||
        !is.finite(offset) || offset < 0 || offset != floor(offset) ||
        as.double(offset) + as.double(row_count) > as.double(row_identity_domain)
    ) {
      abort("internal-error", "an R capture has invalid sequential row identities")
    }
    capture$rowOriginKind <- "sequential"
    capture$rowOriginOffset <- offset
    capture$rowOrigins <- numeric()
    capture$rowIdentityDomain <- row_identity_domain
    invisible(NULL)
  }

  set_row_origins <- function(capture, row_origins, row_identity_domain, row_count) {
    if (
      !is.numeric(row_count) || !is.null(attributes(row_count)) ||
        length(row_count) != 1L || is.na(row_count) || !is.finite(row_count) ||
        row_count < 0 || row_count != floor(row_count) ||
        !is.numeric(row_origins) || !is.null(attributes(row_origins)) ||
        !is.numeric(row_identity_domain) || length(row_identity_domain) != 1L ||
        !is.null(attributes(row_identity_domain)) ||
        is.na(row_identity_domain) || !is.finite(row_identity_domain) ||
        row_identity_domain < row_count || row_identity_domain != floor(row_identity_domain) ||
        length(row_origins) != row_count ||
        invalid_row_positions(row_origins, row_identity_domain)
    ) {
      abort("internal-error", "an R capture has invalid stable row identities")
    }
    if (row_count == 0L) {
      set_sequential_row_origins(capture, row_count, row_identity_domain)
      return(invisible(NULL))
    }
    offset <- if (is.integer(row_origins)) row_origins[[1L]] - 1L else row_origins[[1L]] - 1
    expected <- seq.int(offset + 1, length.out = row_count)
    sequential <- if (is.integer(row_origins)) {
      identical(row_origins, expected)
    } else {
      identical(row_origins, as.double(expected))
    }
    if (sequential) {
      set_sequential_row_origins(capture, row_count, row_identity_domain, offset)
      return(invisible(NULL))
    }
    capture$rowOriginKind <- "mapped"
    capture$rowOriginOffset <- 0
    capture$rowOrigins <- row_origins
    capture$rowIdentityDomain <- row_identity_domain
    invisible(NULL)
  }

  # A row-preserving derived frame keeps the source capture's already validated identities.
  inherit_row_origins <- function(capture, source) {
    if (identical(source$rowOriginKind, "sequential")) {
      set_sequential_row_origins(capture, source$descriptor$shape$rows, source$rowIdentityDomain, source$rowOriginOffset)
      return(invisible(NULL))
    }
    capture$rowOriginKind <- "mapped"
    capture$rowOriginOffset <- 0
    capture$rowOrigins <- source$rowOrigins
    capture$rowIdentityDomain <- source$rowIdentityDomain
    invisible(NULL)
  }

  capture_row_origins_at <- function(capture, positions) {
    if (identical(capture$rowOriginKind, "sequential")) {
      return(capture$rowOriginOffset + positions)
    }
    capture$rowOrigins[positions]
  }

  capture_row_origin_at <- function(capture, position) {
    if (identical(capture$rowOriginKind, "sequential")) {
      return(capture$rowOriginOffset + position)
    }
    capture$rowOrigins[[position]]
  }

  finish_capture <- function(capture) {
    class(capture) <- "openwrangler_r_frame_capture"
    lockEnvironment(capture, bindings = TRUE)
    capture
  }

  capture_frame <- function(
    value,
    nullability_source = NULL,
    source_positions = NULL,
    source_row_positions = NULL,
    output_ids = NULL,
    categorical_positions = NULL,
    by_example_positions = NULL,
    by_example_kinds = NULL,
    formula_positions = NULL,
    formula_right_source_positions = NULL,
    formula_operand_source_positions = NULL,
    text_length_positions = NULL,
    text_transform_positions = NULL,
    numeric_transform_positions = NULL,
    min_max_scale_positions = NULL,
    dense_rank_positions = NULL,
    bin_positions = NULL,
    window_output = NULL,
    mark_duplicate_positions = NULL,
    conditional_output = NULL,
    expression_output = NULL,
    datetime_format_positions = NULL,
    datetime_transform_specs = NULL,
    fill_missing_positions = NULL,
    fallback_fill_positions = NULL,
    replace_positions = NULL,
    lookup_positions = NULL,
    cast_positions = NULL,
    cast_dtypes = NULL,
    append_positions = NULL,
    append_row_count = NULL,
    preserve_data_table_element_names = FALSE,
    expected_schema = NULL,
    validated_columns = NULL,
    owned = FALSE
  ) {
    if (!is.data.frame(value)) {
      abort("unsupported-frame", "the value is not an R dataframe")
    }
    validate_frame_structure(value)
    if (
      !is.logical(preserve_data_table_element_names) ||
        length(preserve_data_table_element_names) != 1L ||
        is.na(preserve_data_table_element_names)
    ) {
      abort("internal-error", "the data.table element-name preservation flag is invalid")
    }
    if (!is.logical(owned) || length(owned) != 1L || is.na(owned)) {
      abort("internal-error", "the owned-frame flag is invalid")
    }
    if (!is.null(validated_columns) && !is.list(validated_columns)) {
      abort("internal-error", "the validated columns are invalid")
    }
    if (!is.null(nullability_source)) validate_capture(nullability_source)
    if (
      is.null(nullability_source) &&
        (
          !is.null(source_positions) ||
            !is.null(source_row_positions) ||
            !is.null(output_ids) ||
            !is.null(categorical_positions) ||
            !is.null(by_example_positions) ||
            !is.null(by_example_kinds) ||
            !is.null(formula_positions) ||
            !is.null(formula_right_source_positions) ||
            !is.null(formula_operand_source_positions) ||
            !is.null(text_length_positions) ||
            !is.null(text_transform_positions) ||
            !is.null(numeric_transform_positions) ||
            !is.null(min_max_scale_positions) ||
            !is.null(dense_rank_positions) ||
            !is.null(bin_positions) ||
            !is.null(window_output) ||
            !is.null(mark_duplicate_positions) ||
            !is.null(conditional_output) ||
            !is.null(expression_output) ||
            !is.null(datetime_format_positions) ||
            !is.null(datetime_transform_specs) ||
            !is.null(fill_missing_positions) ||
            !is.null(fallback_fill_positions) ||
            !is.null(replace_positions) ||
            !is.null(lookup_positions) ||
            !is.null(cast_positions) ||
            !is.null(cast_dtypes) ||
            !is.null(append_positions) ||
            !is.null(append_row_count)
        )
    ) {
      abort("internal-error", "derived R column mappings require a source R capture")
    }
    if (xor(is.null(append_positions), is.null(append_row_count))) {
      abort("internal-error", "R append outputs require output positions and an appended row count together")
    }
    if (!is.null(append_row_count)) {
      if (
        !is.numeric(append_row_count) || length(append_row_count) != 1L ||
          is.na(append_row_count) || !is.finite(append_row_count) ||
          append_row_count < 0 || append_row_count != floor(append_row_count)
      ) {
        abort("internal-error", "an R appended frame has an invalid appended row count")
      }
      if (!is.null(source_row_positions)) {
        abort("internal-error", "an R appended frame cannot also map source rows")
      }
    }
    if (!is.null(output_ids) && is.null(source_positions)) {
      abort("internal-error", "explicit R output IDs require a source-column mapping")
    }
    if (!is.null(categorical_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R categorical outputs require explicit source mappings and identities")
    }
    if (xor(is.null(by_example_positions), is.null(by_example_kinds))) {
      abort("internal-error", "R by-example outputs require positions and semantic kinds together")
    }
    if (!is.null(by_example_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R by-example outputs require explicit source mappings and identities")
    }
    if (!is.null(formula_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R formula outputs require explicit source mappings and identities")
    }
    if (!is.null(formula_right_source_positions) && is.null(formula_positions)) {
      abort("internal-error", "R formula right operands require formula output positions")
    }
    if (!is.null(formula_operand_source_positions) && is.null(formula_positions)) {
      abort("internal-error", "R formula operand mappings require formula output positions")
    }
    if (!is.null(dense_rank_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R dense-rank outputs require explicit source mappings and identities")
    }
    if (!is.null(bin_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R bin outputs require explicit source mappings and identities")
    }
    if (!is.null(window_output) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R window outputs require explicit source mappings and identities")
    }
    if (!is.null(mark_duplicate_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R mark-duplicate outputs require explicit source mappings and identities")
    }
    if (!is.null(conditional_output) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R conditional outputs require explicit source mappings and identities")
    }
    if (!is.null(text_length_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R text-length outputs require explicit source mappings and identities")
    }
    if (!is.null(text_transform_positions) && is.null(source_positions)) {
      abort("internal-error", "R text-transform outputs require explicit source mappings")
    }
    if (!is.null(numeric_transform_positions) && is.null(source_positions)) {
      abort("internal-error", "R numeric-transform outputs require explicit source mappings")
    }
    if (!is.null(min_max_scale_positions) && is.null(source_positions)) {
      abort("internal-error", "R min-max scale outputs require explicit source mappings")
    }
    if (!is.null(datetime_format_positions) && is.null(source_positions)) {
      abort("internal-error", "R datetime-format outputs require explicit source mappings")
    }
    if (!is.null(datetime_transform_specs) && is.null(source_positions)) {
      abort("internal-error", "R datetime-transform outputs require explicit source mappings")
    }
    if (!is.null(fill_missing_positions) && is.null(source_positions)) {
      abort("internal-error", "R fill-missing outputs require explicit source mappings")
    }
    if (!is.null(fallback_fill_positions) && is.null(source_positions)) {
      abort("internal-error", "R fallback-fill outputs require explicit source mappings")
    }
    if (!is.null(replace_positions) && is.null(source_positions)) {
      abort("internal-error", "R Replace outputs require explicit source mappings")
    }
    if (!is.null(lookup_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R lookup outputs require explicit source mappings and identities")
    }
    if (xor(is.null(cast_positions), is.null(cast_dtypes))) {
      abort("internal-error", "R cast outputs require positions and target dtypes together")
    }
    if (!is.null(cast_positions) && is.null(source_positions)) {
      abort("internal-error", "R cast outputs require explicit source mappings")
    }
    if (!is.null(nullability_source)) {
      mapping <- if (is.null(source_positions)) seq_len(storage_length(value)) else source_positions
      source_schema <- plain_metadata_storage(nullability_source$descriptor$schema)
      minimum_position <- if (is.null(append_row_count)) 1L else 0L
      if (length(mapping) == storage_length(value) && is.numeric(mapping) && !anyNA(mapping) &&
          all(mapping >= minimum_position & mapping <= length(source_schema) & mapping == floor(mapping))) {
        expected_schema <- lapply(mapping, function(position) {
          if (position == 0L) NULL else .subset2(source_schema, position)
        })
      }
    }
    value <- normalize_supported_frame(value)
    flavor <- frame_flavor(value)
    source_element_names <- if (
      isTRUE(preserve_data_table_element_names) &&
        identical(flavor, "r.data.table")
    ) {
      lapply(seq_len(storage_length(value)), function(position) {
        attr(.subset2(value, position), "names", exact = TRUE)
      })
    } else {
      NULL
    }
    if (any(vapply(unclass(value), is.list, logical(1L)))) {
      expected_schema <- preflight_nested_source_columns(value, expected_schema)
    }
    # An owned value is an operation result built from the operation's own container or new vectors. Captured frames
    # are never modified in place, so an owned value needs no second deep copy unless data.table element names must
    # be stripped (preserve_data_table_element_names = FALSE).
    has_data_table_element_names <- identical(flavor, "r.data.table") && any(vapply(unclass(value), function(column) {
      !is.null(attr(column, "names", exact = TRUE))
    }, logical(1L)))
    snapshot <- if (owned && (isTRUE(preserve_data_table_element_names) || !has_data_table_element_names)) {
      value
    } else {
      isolated_snapshot(value, flavor)
    }
    if (!owned && !is.null(source_element_names)) {
      for (position in seq_along(source_element_names)) {
        if (!is.null(source_element_names[[position]])) {
          data.table::setattr(.subset2(snapshot, position), "names", source_element_names[[position]])
        }
      }
    }
    assert_frame_attributes(snapshot, flavor)
    metrics <- new_capture_metrics()
    if (is.null(validated_columns) && !is.null(nullability_source) && identical(nullability_source$mode, "isolated")) {
      validated_frame <- nullability_source$snapshot
      mapping <- if (is.null(source_positions)) seq_len(storage_length(snapshot)) else source_positions
      validated_columns <- lapply(seq_len(storage_length(snapshot)), function(index) {
        position <- if (index <= length(mapping)) mapping[[index]] else NA
        if (is.numeric(position) && length(position) == 1L && !is.na(position) && position >= 1L &&
            position <= storage_length(validated_frame) && position == floor(position)) {
          .subset2(validated_frame, position)
        }
      })
      # A row selection holds its source columns' values at the selected rows. Selecting those rows again costs less
      # than rescanning clock and plain list values. The mapping itself is validated below.
      if (!is.null(source_row_positions) && is.numeric(source_row_positions) && !anyNA(source_row_positions)) {
        limits <- range(source_row_positions, 1)
        if (limits[[1L]] >= 1 && limits[[2L]] <= nullability_source$descriptor$shape$rows) {
          validated_columns <- lapply(validated_columns, function(column) {
            if (clock_is_column(column) || (is.list(column) && !is.object(column))) column[source_row_positions] else column
          })
        }
      }
    }
    inspected <- inspect_frame(
      snapshot,
      conservative_nullable = !is.null(nullability_source),
      validate_values = TRUE,
      metrics = metrics,
      expected_schema = expected_schema,
      validated_columns = validated_columns
    )
    row_count <- inspected$descriptor$shape$rows
    if (!is.null(nullability_source) && row_count == 0L) {
      # An empty derived base data.frame has no row.names payload from which R
      # can recover whether the source used automatic or explicit row names.
      # The source capture remains authoritative until rows exist again.
      inspected$descriptor$frameSemantics$rowNames <-
        nullability_source$descriptor$frameSemantics$rowNames
    }
    append_rows <- if (is.null(append_row_count)) 0 else as.double(append_row_count)
    row_identity_domain <- if (is.null(nullability_source)) {
      row_count
    } else {
      nullability_source$rowIdentityDomain + append_rows
    }
    if (!is.null(nullability_source) && !is.null(append_row_count)) {
      source_rows_expected <- as.double(nullability_source$descriptor$shape$rows)
      if (source_rows_expected + append_rows != as.double(row_count)) {
        abort("internal-error", "an R appended frame has an invalid appended row count")
      }
      if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
        abort("operation-output-too-large", "Append rows exceeds the supported R row identity range")
      }
    }
    inherited_row_origins <- !is.null(nullability_source) && is.null(source_row_positions) &&
      is.null(append_row_count)
    if (inherited_row_origins && row_count != nullability_source$descriptor$shape$rows) {
      abort("internal-error", "a derived R frame changed height without a source-row mapping")
    }
    row_origins <- if (is.null(nullability_source) || inherited_row_origins) {
      NULL
    } else if (!is.null(append_row_count)) {
      source_rows <- nullability_source$descriptor$shape$rows
      source_origins <- capture_row_origins_at(nullability_source, seq_len(source_rows))
      c(source_origins, nullability_source$rowIdentityDomain + seq_len(append_row_count))
    } else {
      source_row_count <- nullability_source$descriptor$shape$rows
      if (
        length(source_row_positions) != row_count ||
          invalid_row_positions(source_row_positions, source_row_count)
      ) {
        abort("internal-error", "a derived R frame has an invalid source-row mapping")
      }
      capture_row_origins_at(nullability_source, as.integer(source_row_positions))
    }
    if (!is.null(nullability_source)) {
      source_schema <- plain_metadata_storage(nullability_source$descriptor$schema)
      output_schema <- plain_metadata_storage(inspected$descriptor$schema)
      if (is.null(source_positions)) {
        if (length(source_schema) != length(output_schema)) {
          abort("internal-error", "a derived R frame changed width without a source-column mapping")
        }
        source_positions <- seq_along(source_schema)
      }
      if (is.null(append_positions)) {
        append_positions <- integer()
      } else {
        if (
          !is.numeric(append_positions) ||
            anyNA(append_positions) ||
            any(!is.finite(append_positions)) ||
            any(append_positions != floor(append_positions)) ||
            any(append_positions < 1L) ||
            any(append_positions > length(output_schema)) ||
            anyDuplicated(append_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid appended output positions")
        }
        append_positions <- as.integer(append_positions)
      }
      if (
        !is.numeric(source_positions) ||
          anyNA(source_positions) ||
          any(!is.finite(source_positions)) ||
          any(source_positions != floor(source_positions)) ||
          length(source_positions) != length(output_schema) ||
          any(source_positions < minimum_position) ||
          any(source_positions > length(source_schema)) ||
          (is.null(output_ids) && anyDuplicated(source_positions))
      ) {
        abort("internal-error", "a derived R frame has an invalid source-column mapping")
      }
      source_positions <- as.integer(source_positions)
      if (any(source_positions == 0L) && any(!which(source_positions == 0L) %in% append_positions)) {
        abort("internal-error", "a derived R frame has an invalid source-column mapping")
      }
      if (is.null(categorical_positions)) {
        categorical_positions <- integer()
      } else {
        if (
          !is.numeric(categorical_positions) ||
            anyNA(categorical_positions) ||
            any(!is.finite(categorical_positions)) ||
            any(categorical_positions != floor(categorical_positions)) ||
            any(categorical_positions < 1L) ||
            any(categorical_positions > length(output_schema)) ||
            anyDuplicated(categorical_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid categorical output positions")
        }
        categorical_positions <- as.integer(categorical_positions)
      }
      if (is.null(by_example_positions)) {
        by_example_positions <- integer()
        by_example_kinds <- character()
      } else {
        if (
          !is.numeric(by_example_positions) ||
            anyNA(by_example_positions) ||
            any(!is.finite(by_example_positions)) ||
            any(by_example_positions != floor(by_example_positions)) ||
            any(by_example_positions < 1L) ||
            any(by_example_positions > length(output_schema)) ||
            anyDuplicated(by_example_positions) ||
            !is.character(by_example_kinds) ||
            anyNA(by_example_kinds) ||
            length(by_example_kinds) != length(by_example_positions) ||
            any(!by_example_kinds %in% c(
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
            ))
        ) {
          abort("internal-error", "a derived R frame has invalid by-example output metadata")
        }
        by_example_positions <- as.integer(by_example_positions)
      }
      if (is.null(formula_positions)) {
        formula_positions <- integer()
      } else {
        if (
          !is.numeric(formula_positions) ||
            anyNA(formula_positions) ||
            any(!is.finite(formula_positions)) ||
            any(formula_positions != floor(formula_positions)) ||
            any(formula_positions < 1L) ||
            any(formula_positions > length(output_schema)) ||
            anyDuplicated(formula_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid formula output positions")
        }
        formula_positions <- as.integer(formula_positions)
      }
      if (is.null(formula_right_source_positions)) {
        formula_right_source_positions <- rep.int(0L, length(formula_positions))
      } else {
        if (
          !is.numeric(formula_right_source_positions) ||
            anyNA(formula_right_source_positions) ||
            any(!is.finite(formula_right_source_positions)) ||
            any(formula_right_source_positions != floor(formula_right_source_positions)) ||
            length(formula_right_source_positions) != length(formula_positions) ||
            any(formula_right_source_positions < 0L) ||
            any(formula_right_source_positions > length(source_schema))
        ) {
          abort("internal-error", "a derived R frame has invalid formula right-operand mappings")
        }
        formula_right_source_positions <- as.integer(formula_right_source_positions)
      }
      if (is.null(formula_operand_source_positions)) {
        formula_operand_source_positions <- lapply(formula_right_source_positions, function(position) {
          if (position == 0L) integer() else as.integer(position)
        })
      } else {
        if (
          !is.list(formula_operand_source_positions) ||
            is.object(formula_operand_source_positions) ||
            length(formula_operand_source_positions) != length(formula_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid formula operand mappings")
        }
        formula_operand_source_positions <- lapply(formula_operand_source_positions, function(positions) {
          if (
            !is.numeric(positions) ||
              anyNA(positions) ||
              any(!is.finite(positions)) ||
              any(positions != floor(positions)) ||
              any(positions < 0L) ||
              any(positions > length(source_schema))
          ) {
            abort("internal-error", "a derived R frame has invalid formula operand mappings")
          }
          as.integer(positions[positions != 0L])
        })
      }
      if (is.null(dense_rank_positions)) {
        dense_rank_positions <- integer()
      } else {
        if (
          !is.numeric(dense_rank_positions) ||
            anyNA(dense_rank_positions) ||
            any(!is.finite(dense_rank_positions)) ||
            any(dense_rank_positions != floor(dense_rank_positions)) ||
            any(dense_rank_positions < 1L) ||
            any(dense_rank_positions > length(output_schema)) ||
            anyDuplicated(dense_rank_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid dense-rank output positions")
        }
        dense_rank_positions <- as.integer(dense_rank_positions)
      }
      if (is.null(bin_positions)) {
        bin_positions <- integer()
      } else {
        if (
          !is.numeric(bin_positions) ||
            anyNA(bin_positions) ||
            any(!is.finite(bin_positions)) ||
            any(bin_positions != floor(bin_positions)) ||
            any(bin_positions < 1L) ||
            any(bin_positions > length(output_schema)) ||
            anyDuplicated(bin_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid bin output positions")
        }
        bin_positions <- as.integer(bin_positions)
      }
      window_position <- integer()
      if (!is.null(window_output)) {
        window_output <- exact_named_list(window_output, c("position", "mode"), "window output")
        window_position <- whole_number(window_output$position, "window output position", length(output_schema))
        window_output$mode <- scalar_choice(
          window_output$mode,
          c("integer", "double", "source"),
          "window output mode"
        )
        if (window_position < 1L) abort("internal-error", "a derived R frame has an invalid window output position")
        window_position <- as.integer(window_position)
      }
      if (is.null(mark_duplicate_positions)) {
        mark_duplicate_positions <- integer()
      } else {
        if (
          !is.numeric(mark_duplicate_positions) ||
            anyNA(mark_duplicate_positions) ||
            any(!is.finite(mark_duplicate_positions)) ||
            any(mark_duplicate_positions != floor(mark_duplicate_positions)) ||
            any(mark_duplicate_positions < 1L) ||
            any(mark_duplicate_positions > length(output_schema)) ||
            anyDuplicated(mark_duplicate_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid mark-duplicate output positions")
        }
        mark_duplicate_positions <- as.integer(mark_duplicate_positions)
      }
      conditional_position <- integer()
      if (!is.null(conditional_output)) {
        conditional_output <- exact_named_list(conditional_output, c("position", "kind", "nullable"), "conditional output")
        conditional_position <- whole_number(conditional_output$position, "conditional output position", length(output_schema))
        conditional_output$kind <- scalar_choice(conditional_output$kind, c("character", "logical"), "conditional output kind")
        if (conditional_position < 1L ||
            !is.logical(conditional_output$nullable) || length(conditional_output$nullable) != 1L ||
            is.na(conditional_output$nullable)) {
          abort("internal-error", "a derived R frame has invalid conditional output metadata")
        }
      }
      expression_position <- integer()
      if (!is.null(expression_output)) {
        expression_output <- exact_named_list(expression_output, c("position", "kind", "nullable"), "expression output")
        expression_position <- whole_number(expression_output$position, "expression output position", length(output_schema))
        expression_output$kind <- scalar_choice(
          expression_output$kind,
          c("double", "character", "logical"),
          "expression output kind"
        )
        if (expression_position < 1L ||
            !is.logical(expression_output$nullable) || length(expression_output$nullable) != 1L ||
            is.na(expression_output$nullable)) {
          abort("internal-error", "a derived R frame has invalid expression output metadata")
        }
      }
      if (is.null(text_length_positions)) {
        text_length_positions <- integer()
      } else {
        if (
          !is.numeric(text_length_positions) ||
            anyNA(text_length_positions) ||
            any(!is.finite(text_length_positions)) ||
            any(text_length_positions != floor(text_length_positions)) ||
            any(text_length_positions < 1L) ||
            any(text_length_positions > length(output_schema)) ||
            anyDuplicated(text_length_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid text-length output positions")
        }
        text_length_positions <- as.integer(text_length_positions)
      }
      if (is.null(text_transform_positions)) {
        text_transform_positions <- integer()
      } else {
        if (
          !is.numeric(text_transform_positions) ||
            anyNA(text_transform_positions) ||
            any(!is.finite(text_transform_positions)) ||
            any(text_transform_positions != floor(text_transform_positions)) ||
            any(text_transform_positions < 1L) ||
            any(text_transform_positions > length(output_schema)) ||
            anyDuplicated(text_transform_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid text-transform output positions")
        }
        text_transform_positions <- as.integer(text_transform_positions)
      }
      if (is.null(numeric_transform_positions)) {
        numeric_transform_positions <- integer()
      } else {
        if (
          !is.numeric(numeric_transform_positions) ||
            anyNA(numeric_transform_positions) ||
            any(!is.finite(numeric_transform_positions)) ||
            any(numeric_transform_positions != floor(numeric_transform_positions)) ||
            any(numeric_transform_positions < 1L) ||
            any(numeric_transform_positions > length(output_schema)) ||
            anyDuplicated(numeric_transform_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid numeric-transform output positions")
        }
        numeric_transform_positions <- as.integer(numeric_transform_positions)
      }
      if (is.null(min_max_scale_positions)) {
        min_max_scale_positions <- integer()
      } else {
        if (
          !is.numeric(min_max_scale_positions) ||
            anyNA(min_max_scale_positions) ||
            any(!is.finite(min_max_scale_positions)) ||
            any(min_max_scale_positions != floor(min_max_scale_positions)) ||
            any(min_max_scale_positions < 1L) ||
            any(min_max_scale_positions > length(output_schema)) ||
            anyDuplicated(min_max_scale_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid min-max scale output positions")
        }
        min_max_scale_positions <- as.integer(min_max_scale_positions)
      }
      if (is.null(datetime_format_positions)) {
        datetime_format_positions <- integer()
      } else {
        if (
          !is.numeric(datetime_format_positions) ||
            anyNA(datetime_format_positions) ||
            any(!is.finite(datetime_format_positions)) ||
            any(datetime_format_positions != floor(datetime_format_positions)) ||
            any(datetime_format_positions < 1L) ||
            any(datetime_format_positions > length(output_schema)) ||
            anyDuplicated(datetime_format_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid datetime-format output positions")
        }
        datetime_format_positions <- as.integer(datetime_format_positions)
      }
      if (is.null(datetime_transform_specs)) {
        datetime_transform_specs <- list()
      } else {
        if (
          !is.list(datetime_transform_specs) ||
            is.object(datetime_transform_specs) ||
            is.data.frame(datetime_transform_specs)
        ) {
          abort("internal-error", "a derived R frame has invalid datetime-transform output metadata")
        }
        expected_fields <- c(
          "position", "operation", "sourcePosition", "sourcePosition2", "parameter", "timezone"
        )
        datetime_transform_specs <- lapply(seq_along(datetime_transform_specs), function(index) {
          spec <- .subset2(datetime_transform_specs, index)
          label <- sprintf("a derived R frame has invalid datetime-transform output metadata at index %d", index)
          if (
            !is.list(spec) ||
              is.object(spec) ||
              is.null(names(spec)) ||
              anyNA(names(spec)) ||
              any(names(spec) == "") ||
              anyDuplicated(names(spec)) ||
              !setequal(names(spec), expected_fields) ||
              length(spec) != length(expected_fields)
          ) {
            abort("internal-error", label)
          }
          numeric_field <- function(value, minimum, maximum) {
            if (
              !is.numeric(value) ||
                length(value) != 1L ||
                is.na(value) ||
                !is.finite(value) ||
                value != floor(value) ||
                value < minimum ||
                value > maximum
            ) {
              abort("internal-error", label)
            }
            as.integer(value)
          }
          position <- numeric_field(spec$position, 1, length(output_schema))
          source_position <- numeric_field(spec$sourcePosition, 1, length(source_schema))
          source_position2 <- numeric_field(spec$sourcePosition2, 0, length(source_schema))
          operation <- spec$operation
          if (
            !is.character(operation) ||
              length(operation) != 1L ||
              is.na(operation) ||
              !operation %in% c(
                "extractDatetimePart", "truncateDatetime", "dateDiff", "dateAdd", "convertTimezone"
              )
          ) {
            abort("internal-error", label)
          }
          parameter <- spec$parameter
          timezone <- spec$timezone
          if (
            !is.character(parameter) ||
              length(parameter) != 1L ||
              is.na(parameter) ||
              nchar(parameter, type = "bytes") > maximum_text_bytes ||
              !is.character(timezone) ||
              length(timezone) != 1L ||
              is.na(timezone) ||
              nchar(timezone, type = "bytes") > maximum_text_bytes
          ) {
            abort("internal-error", label)
          }
          if (identical(operation, "dateDiff")) {
            if (source_position2 == 0L || source_position2 == source_position || !parameter %in% c("day", "hour", "second")) {
              abort("internal-error", label)
            }
          } else if (source_position2 != 0L) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "extractDatetimePart") &&
              !parameter %in% c("year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "truncateDatetime") &&
              !parameter %in% c("year", "month", "week", "day", "hour", "minute")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "dateAdd") &&
              !parameter %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")
          ) {
            abort("internal-error", label)
          }
          if (
            identical(operation, "convertTimezone") &&
              (!nzchar(timezone) ||
                nchar(timezone, type = "bytes") > 255L ||
                !grepl("^[A-Za-z][A-Za-z0-9_+./-]*$", timezone, perl = TRUE) ||
                nzchar(parameter))
          ) {
            abort("internal-error", label)
          }
          if (!identical(operation, "convertTimezone") && nzchar(timezone)) {
            abort("internal-error", label)
          }
          list(
            position = position,
            operation = operation,
            sourcePosition = source_position,
            sourcePosition2 = source_position2,
            parameter = parameter,
            timezone = timezone
          )
        })
      }
      datetime_transform_positions <- if (length(datetime_transform_specs) == 0L) {
        integer()
      } else {
        vapply(datetime_transform_specs, `[[`, integer(1L), "position", USE.NAMES = FALSE)
      }
      if (anyDuplicated(datetime_transform_positions)) {
        abort("internal-error", "a derived R frame has duplicate datetime-transform output positions")
      }
      if (is.null(cast_positions)) {
        cast_positions <- integer()
        cast_dtypes <- character()
      } else {
        if (
          !is.numeric(cast_positions) ||
            anyNA(cast_positions) ||
            any(!is.finite(cast_positions)) ||
            any(cast_positions != floor(cast_positions)) ||
            any(cast_positions < 1L) ||
            any(cast_positions > length(output_schema)) ||
            anyDuplicated(cast_positions) ||
            !is.character(cast_dtypes) ||
            anyNA(cast_dtypes) ||
            length(cast_dtypes) != length(cast_positions) ||
            any(!cast_dtypes %in% c("string", "integer", "float", "boolean", "date", "datetime"))
        ) {
          abort("internal-error", "a derived R frame has invalid cast output metadata")
        }
        cast_positions <- as.integer(cast_positions)
      }
      if (is.null(fill_missing_positions)) {
        fill_missing_positions <- integer()
      } else {
        if (
          !is.numeric(fill_missing_positions) ||
            anyNA(fill_missing_positions) ||
            any(!is.finite(fill_missing_positions)) ||
            any(fill_missing_positions != floor(fill_missing_positions)) ||
            any(fill_missing_positions < 1L) ||
            any(fill_missing_positions > length(output_schema)) ||
            anyDuplicated(fill_missing_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid fill-missing output positions")
        }
        fill_missing_positions <- as.integer(fill_missing_positions)
      }
      if (is.null(fallback_fill_positions)) {
        fallback_fill_positions <- integer()
      } else {
        if (
          !is.numeric(fallback_fill_positions) ||
            anyNA(fallback_fill_positions) ||
            any(!is.finite(fallback_fill_positions)) ||
            any(fallback_fill_positions != floor(fallback_fill_positions)) ||
            any(fallback_fill_positions < 1L) ||
            any(fallback_fill_positions > length(output_schema)) ||
            anyDuplicated(fallback_fill_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid fallback-fill output positions")
        }
        fallback_fill_positions <- as.integer(fallback_fill_positions)
      }
      if (is.null(replace_positions)) {
        replace_positions <- integer()
      } else {
        if (
          !is.numeric(replace_positions) ||
            anyNA(replace_positions) ||
            any(!is.finite(replace_positions)) ||
            any(replace_positions != floor(replace_positions)) ||
            any(replace_positions < 1L) ||
            any(replace_positions > length(output_schema)) ||
            anyDuplicated(replace_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid Replace output positions")
        }
        replace_positions <- as.integer(replace_positions)
      }
      if (is.null(lookup_positions)) {
        lookup_positions <- integer()
      } else {
        if (
          !is.numeric(lookup_positions) ||
            anyNA(lookup_positions) ||
            any(!is.finite(lookup_positions)) ||
            any(lookup_positions != floor(lookup_positions)) ||
            any(lookup_positions < 1L) ||
            any(lookup_positions > length(output_schema)) ||
            anyDuplicated(lookup_positions)
        ) {
          abort("internal-error", "a derived R frame has invalid lookup output positions")
        }
        lookup_positions <- as.integer(lookup_positions)
      }
      transformed_positions <- c(
        categorical_positions,
        by_example_positions,
        formula_positions,
        text_length_positions,
        text_transform_positions,
        numeric_transform_positions,
        min_max_scale_positions,
        dense_rank_positions,
        bin_positions,
        window_position,
        mark_duplicate_positions,
        conditional_position,
        datetime_format_positions,
        datetime_transform_positions,
        fill_missing_positions,
        fallback_fill_positions,
        replace_positions,
        lookup_positions,
        cast_positions
      )
      if (anyDuplicated(transformed_positions)) {
        abort("internal-error", "an R output cannot have more than one transformed-column mapping")
      }
      if (length(append_positions) > 0L && any(append_positions %in% transformed_positions)) {
        abort("internal-error", "an R appended output cannot also have a transformed-column mapping")
      }
      source_nullable <- vapply(seq_along(source_positions), function(index) {
        position <- source_positions[[index]]
        if (position == 0L) return(FALSE)
        value <- source_schema[[position]]$nullable
        if (length(value) != 1L || !is.logical(value) || is.na(value)) {
          abort("internal-error", "an R capture retained invalid nullability metadata")
        }
        value
      }, logical(1L), USE.NAMES = FALSE)

      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      mapped_source_ids <- vapply(seq_along(source_positions), function(index) {
        position <- source_positions[[index]]
        if (position == 0L) "" else source_schema[[position]]$id
      }, character(1L), USE.NAMES = FALSE)
      if (is.null(output_ids)) {
        output_ids <- mapped_source_ids
      } else {
        if (!is.character(output_ids) || length(output_ids) != length(output_schema) || anyNA(output_ids)) {
          abort("internal-error", "a derived R frame has invalid explicit output identities")
        }
        output_ids <- vapply(seq_along(output_ids), function(index) {
          bounded_utf8(output_ids[[index]], sprintf("output_ids[[%d]]", index), maximum_column_id_bytes)
        }, character(1L), USE.NAMES = FALSE)
        if (
          any(output_ids == "") ||
            anyDuplicated(output_ids) ||
            !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
        ) {
          abort("internal-error", "a derived R frame has invalid explicit output identities")
        }
        source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
        for (index in seq_along(output_ids)) {
          existing_position <- match(output_ids[[index]], source_ids)
          if (!is.na(existing_position) && existing_position != source_positions[[index]]) {
            abort("internal-error", "a derived R frame remapped an existing column identity")
          }
        }
        for (index in seq_along(output_ids)) {
          source_position <- source_positions[[index]]
          source_id <- if (source_position == 0L) "" else source_ids[[source_position]]
          if (!identical(output_ids[[index]], source_id)) {
            if (index %in% categorical_positions) next
            if (index %in% append_positions) next
            prior_indices <- seq_len(index - 1L)
            if (
              length(prior_indices) == 0L ||
                !any(
                  source_positions[prior_indices] == source_position &
                    output_ids[prior_indices] == source_id
                )
            ) {
              abort("internal-error", "a derived R frame replaced a retained source identity")
            }
          }
        }
      }
      for (index in seq_along(output_schema)) {
        source_position <- source_positions[[index]]
        source_column <- if (source_position == 0L) NULL else source_schema[[source_position]]
        output_column <- output_schema[[index]]
        if (index %in% append_positions) {
          if (!is.null(source_column)) {
            if (!identical(output_ids[[index]], mapped_source_ids[[index]])) {
              abort("internal-error", "a derived R frame replaced a retained source identity")
            }
          } else if (!nzchar(output_ids[[index]])) {
            abort("internal-error", "a derived R frame appended an unidentified output")
          }
        } else if (index %in% categorical_positions) {
          output_values <- snapshot[[index]]
          if (
            !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              anyNA(output_values) ||
              length(output_values) != 0L && (min(output_values) < 0L || max(output_values) > 1L)
          ) {
            abort("internal-error", "a derived R frame has an invalid categorical output")
          }
        } else if (index %in% by_example_positions) {
          by_example_index <- match(index, by_example_positions)
          if (
            identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$semantics$kind, by_example_kinds[[by_example_index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid by-example output")
          }
        } else if (index %in% formula_positions) {
          formula_index <- match(index, formula_positions)
          formula_operand_positions <- formula_operand_source_positions[[formula_index]]
          formula_operand_columns <- lapply(
            formula_operand_positions,
            function(position) source_schema[[position]]
          )
          source_frame <- read_capture_frame(nullability_source, validated = TRUE)
          left_values <- source_frame[[source_positions[[index]]]]
          output_values <- snapshot[[index]]
          output_nan <- if (inherits(output_values, "integer64")) {
            rep.int(FALSE, storage_length(output_values))
          } else {
            is.nan(output_values)
          }
          output_infinite <- if (inherits(output_values, "integer64")) {
            rep.int(FALSE, storage_length(output_values))
          } else {
            is.infinite(output_values)
          }
          input_nan <- if (inherits(left_values, "integer64")) {
            rep.int(FALSE, storage_length(left_values))
          } else {
            is.nan(left_values)
          }
          input_infinite <- if (inherits(left_values, "integer64")) {
            rep.int(FALSE, storage_length(left_values))
          } else {
            is.infinite(left_values)
          }
          input_missing <- if (inherits(left_values, "integer64")) {
            integer64_missing_mask(left_values)
          } else {
            is.na(left_values) & !input_nan
          }
          for (formula_operand_position in formula_operand_positions) {
            right_values <- source_frame[[formula_operand_position]]
            right_nan <- if (inherits(right_values, "integer64")) {
              rep.int(FALSE, storage_length(right_values))
            } else {
              is.nan(right_values)
            }
            right_infinite <- if (inherits(right_values, "integer64")) {
              rep.int(FALSE, storage_length(right_values))
            } else {
              is.infinite(right_values)
            }
            input_nan <- input_nan | right_nan
            input_infinite <- input_infinite | right_infinite
            input_missing <- input_missing | if (inherits(right_values, "integer64")) {
              integer64_missing_mask(right_values)
            } else {
              is.na(right_values) & !right_nan
            }
          }
          output_missing <- if (inherits(output_values, "integer64")) {
            integer64_missing_mask(output_values)
          } else {
            is.na(output_values) & !output_nan
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              any(!vapply(
                formula_operand_columns,
                function(column) column$semantics$kind %in% c("integer", "double", "integer64"),
                logical(1L)
              )) ||
              !output_column$semantics$kind %in% c("integer", "double", "integer64") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              any(output_nan & !input_nan) ||
              any(output_infinite & !input_infinite) ||
              any(output_missing & !input_missing)
          ) {
            abort("internal-error", "a derived R frame has an invalid formula output")
          }
        } else if (index %in% expression_position) {
          output_values <- snapshot[[index]]
          if (!identical(output_column$semantics$kind, expression_output$kind) ||
              !is.null(attributes(output_values)) ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              (!expression_output$nullable && anyNA(output_values))) {
            abort("internal-error", "a derived R frame has an invalid expression output")
          }
        } else if (index %in% conditional_position) {
          output_values <- snapshot[[index]]
          if (!identical(output_column$semantics$kind, conditional_output$kind) ||
              !is.null(attributes(output_values)) ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              (!conditional_output$nullable && anyNA(output_values))) {
            abort("internal-error", "a derived R frame has an invalid conditional output")
          }
        } else if (index %in% mark_duplicate_positions) {
          output_values <- snapshot[[index]]
          if (
            !identical(output_column$semantics$kind, "logical") ||
              !is.logical(output_values) || !is.null(attributes(output_values)) ||
              anyNA(output_values) ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid mark-duplicate output")
          }
        } else if (index %in% bin_positions) {
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid bin output")
          }
        } else if (index %in% dense_rank_positions) {
          input_values <- read_capture_frame(nullability_source, validated = TRUE)[[source_positions[[index]]]]
          output_values <- snapshot[[index]]
          input_missing <- if (identical(source_column$semantics$kind, "integer64")) {
            integer64_missing_mask(input_values)
          } else {
            is.na(input_values)
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(unname(is.na(output_values)), unname(input_missing)) ||
              any(output_values[!input_missing] < 1L | output_values[!input_missing] > storage_length(output_values))
          ) {
            abort("internal-error", "a derived R frame has an invalid dense-rank output")
          }
        } else if (index %in% window_position) {
          if (
            identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              nested_kind(output_column$semantics) ||
              (identical(window_output$mode, "integer") && !identical(output_column$semantics$kind, "integer")) ||
              (identical(window_output$mode, "double") && !identical(output_column$semantics$kind, "double")) ||
              (identical(window_output$mode, "source") && (
                !identical(output_column$rawType, source_column$rawType) ||
                  !identical(output_column$type, source_column$type) ||
                  !identical(output_column$semantics, source_column$semantics)
              ))
          ) {
            abort("internal-error", "a derived R frame has an invalid window output")
          }
        } else if (index %in% text_length_positions) {
          if (
            !source_column$semantics$kind %in% c("character", "factor") ||
              !identical(output_column$semantics$kind, "integer") ||
              identical(output_ids[[index]], mapped_source_ids[[index]])
          ) {
            abort("internal-error", "a derived R frame has an invalid text-length output")
          }
        } else if (index %in% text_transform_positions) {
          if (
            !source_column$semantics$kind %in% c("character", "factor") ||
              !identical(output_column$semantics$kind, "character")
          ) {
            abort("internal-error", "a derived R frame has an invalid text-transform output")
          }
        } else if (index %in% numeric_transform_positions) {
          expected_kind <- if (identical(source_column$semantics$kind, "integer64")) {
            "integer64"
          } else {
            "double"
          }
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, expected_kind)
          ) {
            abort("internal-error", "a derived R frame has an invalid numeric-transform output")
          }
        } else if (index %in% min_max_scale_positions) {
          if (
            !source_column$semantics$kind %in% c("integer", "double", "integer64") ||
              !identical(output_column$semantics$kind, "double")
          ) {
            abort("internal-error", "a derived R frame has an invalid min-max scale output")
          }
        } else if (index %in% datetime_format_positions) {
          if (
            !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
              !identical(output_column$semantics$kind, "character")
          ) {
            abort("internal-error", "a derived R frame has an invalid datetime-format output")
          }
        } else if (index %in% datetime_transform_positions) {
          spec <- datetime_transform_specs[[match(index, datetime_transform_positions)]]
          source_column <- source_schema[[spec$sourcePosition]]
          semantics_aware <- function(semantics) {
            if (identical(semantics$kind, "clock_datetime")) return(identical(semantics$clock, "sys"))
            if (identical(semantics$kind, "datetime")) {
              timezone <- semantics$timezone
              return(!is.null(timezone) && nzchar(timezone[[1L]]))
            }
            FALSE
          }
          if (identical(spec$operation, "extractDatetimePart")) {
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !identical(output_column$semantics$kind, "integer")
            ) {
              abort("internal-error", "a derived R frame has an invalid datetime-part output")
            }
          } else if (identical(spec$operation, "truncateDatetime")) {
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !identical(output_column$semantics, source_column$semantics)
            ) {
              abort("internal-error", "a derived R frame has an invalid datetime-truncation output")
            }
          } else if (identical(spec$operation, "dateDiff")) {
            source_column2 <- source_schema[[spec$sourcePosition2]]
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !source_column2$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                semantics_aware(source_column$semantics) != semantics_aware(source_column2$semantics) ||
                !identical(output_column$semantics$kind, "double") ||
                identical(output_ids[[index]], mapped_source_ids[[index]])
            ) {
              abort("internal-error", "a derived R frame has an invalid date-difference output")
            }
          } else if (identical(spec$operation, "dateAdd")) {
            promoted <- identical(source_column$semantics$kind, "date") &&
              spec$parameter %in% c("hour", "minute", "second")
            expected <- if (promoted) {
              identical(output_column$semantics$kind, "datetime") &&
                identical(output_column$semantics$storageMode, "double") &&
                is.null(output_column$semantics$timezone)
            } else {
              identical(output_column$semantics, source_column$semantics)
            }
            if (
              !source_column$semantics$kind %in% c("date", "datetime", "clock_datetime") ||
                !expected
            ) {
              abort("internal-error", "a derived R frame has an invalid date-add output")
            }
          } else {
            if (
              !source_column$semantics$kind %in% c("datetime", "clock_datetime") ||
                !identical(output_column$semantics$kind, "datetime") ||
                !identical(output_column$semantics$storageMode, "double") ||
                !identical(output_column$semantics$timezone, spec$timezone)
            ) {
              abort("internal-error", "a derived R frame has an invalid timezone-conversion output")
            }
          }
        } else if (index %in% cast_positions) {
          cast_index <- match(index, cast_positions)
          dtype <- cast_dtypes[[cast_index]]
          expected_kind <- switch(
            dtype,
            string = "character",
            integer = if (identical(source_column$semantics$kind, "integer64")) "integer64" else "integer",
            float = "double",
            boolean = "logical",
            date = "date",
            datetime = if (identical(source_column$semantics$kind, "clock_datetime")) "clock_datetime" else "datetime"
          )
          if (
            !identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$semantics$kind, expected_kind) ||
              (identical(expected_kind, "datetime") &&
                !identical(output_column$semantics$timezone, "UTC"))
          ) {
            abort("internal-error", "a derived R frame has an invalid cast output")
          }
        } else if (index %in% lookup_positions) {
          # A looked-up column takes its type from the lookup file, so only its new identity is checked.
          if (identical(output_ids[[index]], mapped_source_ids[[index]]) || nested_kind(output_column$semantics)) {
            abort("internal-error", "a derived R frame has an invalid lookup output")
          }
        } else if (index %in% c(fill_missing_positions, fallback_fill_positions, replace_positions)) {
          source_semantics <- source_column$semantics
          output_semantics <- output_column$semantics
          factor_semantics_match <- FALSE
          if (
            identical(source_semantics$kind, "factor") &&
              identical(output_semantics$kind, "factor")
          ) {
            source_levels <- source_semantics$levels
            output_levels <- output_semantics$levels
            source_without_levels <- source_semantics
            output_without_levels <- output_semantics
            source_without_levels$levels <- NULL
            output_without_levels$levels <- NULL
            factor_semantics_match <-
              identical(source_without_levels, output_without_levels) &&
                length(output_levels) >= length(source_levels) &&
                (
                  index %in% c(fallback_fill_positions, replace_positions) ||
                    length(output_levels) <= length(source_levels) + 1L
                ) &&
                identical(output_levels[seq_along(source_levels)], source_levels)
          }
          if (
            !identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              (!identical(output_semantics, source_semantics) && !factor_semantics_match)
          ) {
            abort("internal-error", "a derived R frame has an invalid fill-missing output")
          }
        } else {
          if (
            !identical(output_column$rawType, source_column$rawType) ||
              !identical(output_column$type, source_column$type) ||
              !identical(output_column$semantics, source_column$semantics)
          ) {
            abort("internal-error", "a derived R frame changed retained column type metadata")
          }
        }
        output_schema[[index]]$id <- output_ids[[index]]
        output_schema[[index]]$nullable <- if (index %in% c(categorical_positions, mark_duplicate_positions)) {
          FALSE
        } else if (index %in% conditional_position) {
          conditional_output$nullable
        } else if (index %in% expression_position) {
          expression_output$nullable
        } else if (index %in% c(by_example_positions, dense_rank_positions)) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% formula_positions) {
          formula_index <- match(index, formula_positions)
          formula_operand_positions <- formula_operand_source_positions[[formula_index]]
          isTRUE(source_nullable[[index]]) ||
            any(vapply(
              formula_operand_positions,
              function(position) isTRUE(source_schema[[position]]$nullable),
              logical(1L)
            )) ||
            column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% fill_missing_positions) {
          FALSE
        } else if (index %in% fallback_fill_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% replace_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% lookup_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% cast_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% text_transform_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% numeric_transform_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% min_max_scale_positions) {
          TRUE
        } else if (index %in% datetime_format_positions) {
          isTRUE(source_nullable[[index]]) || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% datetime_transform_positions) {
          spec <- datetime_transform_specs[[match(index, datetime_transform_positions)]]
          nullable <- isTRUE(source_schema[[spec$sourcePosition]]$nullable)
          if (identical(spec$operation, "dateDiff")) {
            nullable <- nullable || isTRUE(source_schema[[spec$sourcePosition2]]$nullable)
          }
          nullable || column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% bin_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% window_position) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% append_positions) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else {
          source_nullable[[index]]
        }
      }
      inspected$descriptor$schema <- json_array(output_schema)

      old_id_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      new_id_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
      if (new_id_bytes > old_id_bytes) {
        budget <- new_payload_budget(inspected$metadataBytes)
        spend_payload_budget(budget, new_id_bytes - old_id_bytes, "derived R column identities")
        inspected$metadataBytes <- budget$used
      }

      generated_key_ids <- plain_metadata_storage(inspected$descriptor$frameSemantics$keyColumnIds)
      if (length(generated_key_ids) != 0L) {
        key_positions <- match(generated_key_ids, generated_ids)
        if (anyNA(key_positions)) {
          abort("internal-error", "a derived R frame retained an invalid data.table key")
        }
        retained_key_ids <- output_ids[key_positions]
        old_key_bytes <- sum(vapply(generated_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
        new_key_bytes <- sum(vapply(retained_key_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
        if (new_key_bytes > old_key_bytes) {
          budget <- new_payload_budget(inspected$metadataBytes)
          spend_payload_budget(budget, new_key_bytes - old_key_bytes, "derived data.table key metadata")
          inspected$metadataBytes <- budget$used
        }
        inspected$descriptor$frameSemantics$keyColumnIds <- json_array(retained_key_ids)
      }
    }
    capture <- new.env(parent = emptyenv())
    capture$mode <- "isolated"
    capture$snapshot <- snapshot
    capture$sourceReader <- NULL
    capture$descriptor <- inspected$descriptor
    if (inherited_row_origins) {
      inherit_row_origins(capture, nullability_source)
    } else if (is.null(row_origins)) {
      set_sequential_row_origins(capture, row_count, row_identity_domain)
    } else {
      set_row_origins(capture, row_origins, row_identity_domain, row_count)
    }
    capture$metadataBytes <- inspected$metadataBytes
    capture$metrics <- metrics
    capture$sortCache <- new_sort_cache()
    finish_capture(capture)
  }

    datetime_days_from_civil <- function(year, month, day) {
      year <- year - (month <= 2)
      era <- floor(year / 400)
      yoe <- year - era * 400
      doy <- floor((153 * (month + ifelse(month > 2, -3, 9)) + 2) / 5) + day - 1
      doe <- yoe * 365 + floor(yoe / 4) - floor(yoe / 100) + doy
      era * 146097 + doe - 719468
    }

    datetime_civil_from_days <- function(days) {
      z <- floor(days) + 719468
      era <- floor(z / 146097)
      doe <- z - era * 146097
      yoe <- floor((doe - floor(doe / 1460) + floor(doe / 36524) - floor(doe / 146096)) / 365)
      year <- yoe + era * 400
      doy <- doe - (365 * yoe + floor(yoe / 4) - floor(yoe / 100))
      month_part <- floor((5 * doy + 2) / 153)
      day <- doy - floor((153 * month_part + 2) / 5) + 1
      month <- month_part + ifelse(month_part < 10, 3, -9)
      list(year = year + (month <= 2), month = month, day = day)
    }

    datetime_zone_offset <- function(seconds, timezone) {
      offset <- rep(NA_real_, length(seconds))
      present <- !is.na(seconds)
      if (!any(present)) return(offset)
      whole <- floor(seconds[present])
      parts <- base::as.POSIXlt(whole, origin = "1970-01-01", tz = timezone)
      local <- datetime_days_from_civil(parts$year + 1900, parts$mon + 1, parts$mday) * 86400 +
        parts$hour * 3600 + parts$min * 60 + floor(parts$sec)
      offset[present] <- local - whole
      offset
    }

    datetime_localize_wall <- function(wall, timezone) {
      result <- rep(NA_real_, length(wall))
      present <- !is.na(wall)
      if (!any(present)) return(result)
      values <- wall[present]
      whole <- floor(values)
      fraction <- values - whole
      offsets <- cbind(
        datetime_zone_offset(whole - 86400, timezone),
        datetime_zone_offset(whole, timezone),
        datetime_zone_offset(whole + 86400, timezone),
        datetime_zone_offset(whole - 21600, timezone),
        datetime_zone_offset(whole + 21600, timezone)
      )
      best <- rep(NA_real_, length(whole))
      for (index in seq_len(ncol(offsets))) {
        offset <- offsets[, index]
        instant <- whole - offset
        valid <- !is.na(offset) & !is.na(datetime_zone_offset(instant, timezone)) &
          datetime_zone_offset(instant, timezone) == offset
        better <- valid & (is.na(best) | instant < best)
        best[better] <- instant[better]
      }
      missing <- is.na(best)
      if (any(missing)) {
        best[missing] <- whole[missing] - datetime_zone_offset(whole[missing] - 2 * 86400, timezone)
      }
      result[present] <- best + fraction
      result
    }

    datetime_clock_precision <- function(value) {
      base::switch(
        base::as.character(base::attr(value, "precision", exact = TRUE)),
        `8` = "millisecond",
        `9` = "microsecond",
        `10` = "nanosecond",
        base::stop("Open Wrangler datetime requires a supported clock precision", call. = FALSE)
      )
    }

    datetime_clock_scale <- function(value) {
      base::switch(
        base::as.character(base::attr(value, "precision", exact = TRUE)),
        `8` = 1000,
        `9` = 1e6,
        `10` = 1e9,
        base::stop("Open Wrangler datetime requires a supported clock precision", call. = FALSE)
      )
    }

    datetime_clock_subsecond <- function(ymd, precision) {
      base::switch(
        precision,
        millisecond = clock::get_millisecond(ymd),
        microsecond = clock::get_microsecond(ymd),
        nanosecond = clock::get_nanosecond(ymd)
      )
    }

    datetime_clock_parse <- function(text, precision, sys) {
      parsed <- clock::naive_time_parse(text, format = "%Y-%m-%dT%H:%M:%S", precision = precision)
      if (isTRUE(sys)) clock::as_sys_time(parsed) else parsed
    }

    datetime_fields <- function(seconds) {
      whole <- floor(seconds)
      fraction <- seconds - whole
      day <- floor(whole / 86400)
      clock_second <- whole - day * 86400
      civil <- datetime_civil_from_days(day)
      hour <- floor(clock_second / 3600)
      minute <- floor((clock_second - hour * 3600) / 60)
      list(
        day = day,
        year = civil$year,
        month = civil$month,
        mday = civil$day,
        hour = hour,
        minute = minute,
        second = clock_second - minute * 60 - hour * 3600,
        fraction = fraction
      )
    }

    datetime_part_clock_values <- function(value, part) {
      missing <- vctrs::vec_detect_missing(value)
      if (all(missing)) return(rep.int(NA_integer_, length(missing)))
      ymd <- clock::as_year_month_day(value)
      if (part %in% c("week", "weekday")) {
        iso <- clock::as_iso_year_week_day(value)
        result <- if (part == "week") clock::get_week(iso) else clock::get_day(iso)
      } else {
        result <- switch(
          part,
          year = clock::get_year(ymd),
          quarter = (clock::get_month(ymd) - 1) %/% 3 + 1,
          month = clock::get_month(ymd),
          day = clock::get_day(ymd),
          hour = clock::get_hour(ymd),
          minute = clock::get_minute(ymd),
          second = clock::get_second(ymd),
          stop("Open Wrangler Extract datetime part received an unknown part", call. = FALSE)
        )
      }
      result <- as.integer(result)
      result[missing] <- NA_integer_
      result
    }

    datetime_part_standard_values <- function(value, part) {
      if (inherits(value, "Date")) {
        seconds <- as.double(unclass(value)) * 86400
      } else if (inherits(value, "POSIXct")) {
        seconds <- as.double(unclass(value))
        timezone <- attr(value, "tzone", exact = TRUE)
        if (!is.null(timezone) && nzchar(timezone[[1L]])) {
          seconds <- seconds + datetime_zone_offset(floor(seconds), timezone[[1L]])
        }
      } else {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      missing <- is.na(seconds)
      result <- rep.int(NA_integer_, length(seconds))
      if (all(missing)) return(result)
      fields <- datetime_fields(seconds[!missing])
      weekday <- as.integer((fields$day + 3) %% 7 + 1)
      varies <- switch(
        part,
        year = as.integer(fields$year),
        quarter = as.integer(floor((fields$month - 1) / 3) + 1),
        month = as.integer(fields$month),
        day = as.integer(fields$mday),
        weekday = weekday,
        week = {
          thursday <- fields$day - (weekday - 4)
          iso_year <- datetime_civil_from_days(thursday)$year
          first <- datetime_days_from_civil(iso_year, 1, 1)
          as.integer(floor((thursday - first) / 7) + 1)
        },
        hour = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(fields$hour),
        minute = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(fields$minute),
        second = if (inherits(value, "Date")) rep.int(0L, length(fields$day)) else as.integer(floor(fields$second)),
        stop("Open Wrangler Extract datetime part received an unknown part", call. = FALSE)
      )
      result[!missing] <- varies
      result
    }

    datetime_part_values <- function(value, part) {
      if (inherits(value, "clock_time_point")) {
        datetime_part_clock_values(value, part)
      } else {
        datetime_part_standard_values(value, part)
      }
    }

    truncate_datetime_clock_values <- function(value, part) {
      if (!part %in% c("year", "month", "week", "day", "hour", "minute")) {
        stop("Open Wrangler Truncate datetime received an unknown part", call. = FALSE)
      }
      missing <- vctrs::vec_detect_missing(value)
      precision <- datetime_clock_precision(value)
      sys <- identical(attr(value, "clock", exact = TRUE), 0L)
      ymd <- clock::as_year_month_day(value)
      year <- clock::get_year(ymd)
      month <- clock::get_month(ymd)
      day <- clock::get_day(ymd)
      hour <- clock::get_hour(ymd)
      minute <- clock::get_minute(ymd)
      if (part == "week") {
        iso <- clock::as_iso_year_week_day(value)
        civil <- datetime_civil_from_days(
          datetime_days_from_civil(year, month, day) - (clock::get_day(iso) - 1)
        )
        year <- civil$year
        month <- civil$month
        day <- civil$day
      }
      if (part %in% c("year", "month", "week", "day")) {
        if (part == "year") {
          month <- rep.int(1, length(month))
          day <- rep.int(1, length(day))
        }
        if (part == "month") day <- rep.int(1, length(day))
        hour <- rep.int(0, length(hour))
        minute <- rep.int(0, length(minute))
      } else if (part == "hour") {
        minute <- rep.int(0, length(minute))
      }
      text <- ifelse(
        missing,
        NA_character_,
        sprintf("%04.0f-%02.0f-%02.0fT%02.0f:%02.0f:00", year, month, day, hour, minute)
      )
      datetime_clock_parse(text, precision, sys)
    }

    truncate_datetime_standard_values <- function(value, part) {
      if (!part %in% c("year", "month", "week", "day", "hour", "minute")) {
        stop("Open Wrangler Truncate datetime received an unknown part", call. = FALSE)
      }
      if (inherits(value, "Date")) {
        if (part %in% c("hour", "minute")) return(value)
        fields <- datetime_fields(as.double(unclass(value)) * 86400)
        target <- if (part == "year") {
          datetime_days_from_civil(fields$year, 1, 1)
        } else if (part == "month") {
          datetime_days_from_civil(fields$year, fields$month, 1)
        } else if (part == "week") {
          fields$day - ((fields$day + 3) %% 7)
        } else {
          fields$day
        }
        return(structure(as.double(target), class = "Date"))
      }
      if (!inherits(value, "POSIXct")) {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      seconds <- as.double(unclass(value))
      timezone <- attr(value, "tzone", exact = TRUE)
      aware <- !is.null(timezone) && nzchar(timezone[[1L]])
      wall <- if (aware) seconds + datetime_zone_offset(floor(seconds), timezone[[1L]]) else seconds
      missing <- is.na(wall)
      result <- rep.int(NA_real_, length(wall))
      if (any(!missing)) {
        fields <- datetime_fields(wall[!missing])
        target_day <- if (part == "year") {
          datetime_days_from_civil(fields$year, 1, 1)
        } else if (part == "month") {
          datetime_days_from_civil(fields$year, fields$month, 1)
        } else if (part == "week") {
          fields$day - ((fields$day + 3) %% 7)
        } else {
          fields$day
        }
        hour <- if (part %in% c("year", "month", "week", "day")) rep.int(0, length(fields$day)) else fields$hour
        minute <- if (part %in% c("year", "month", "week", "day", "hour")) rep.int(0, length(fields$day)) else fields$minute
        target_wall <- target_day * 86400 + hour * 3600 + minute * 60
        result[!missing] <- if (aware) datetime_localize_wall(target_wall, timezone[[1L]]) else target_wall
      }
      output <- structure(result, class = c("POSIXct", "POSIXt"))
      if (!is.null(timezone)) attr(output, "tzone") <- timezone
      output
    }

    truncate_datetime_values <- function(value, part) {
      if (inherits(value, "clock_time_point")) truncate_datetime_clock_values(value, part)
      else truncate_datetime_standard_values(value, part)
    }

    datetime_add_clock_values <- function(value, amount, unit) {
      if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
        stop("Open Wrangler Add to date received an unknown unit", call. = FALSE)
      }
      missing <- vctrs::vec_detect_missing(value)
      precision <- datetime_clock_precision(value)
      sys <- identical(attr(value, "clock", exact = TRUE), 0L)
      if (unit %in% c("hour", "minute", "second")) {
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        return(value + clock::duration_seconds(amount * multiplier))
      }
      ymd <- clock::as_year_month_day(value)
      year <- clock::get_year(ymd)
      month <- clock::get_month(ymd)
      day <- clock::get_day(ymd)
      hour <- clock::get_hour(ymd)
      minute <- clock::get_minute(ymd)
      second <- clock::get_second(ymd)
      subsecond <- datetime_clock_subsecond(ymd, precision)
      if (unit %in% c("year", "quarter", "month")) {
        month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
        total <- year * 12 + (month - 1) + month_delta
        new_year <- floor(total / 12)
        new_month <- total - new_year * 12 + 1
        days_in_month <- datetime_days_from_civil(new_year, new_month + 1, 1) -
          datetime_days_from_civil(new_year, new_month, 1)
        year <- new_year
        month <- new_month
        day <- pmin(day, days_in_month)
      } else {
        day_delta <- amount * switch(unit, week = 7, day = 1)
        civil <- datetime_civil_from_days(datetime_days_from_civil(year, month, day) + day_delta)
        year <- civil$year
        month <- civil$month
        day <- civil$day
      }
      digits <- switch(precision, millisecond = 3, microsecond = 6, nanosecond = 9)
      fraction <- sprintf(paste0("%0", digits, ".0f"), subsecond)
      text <- ifelse(
        missing,
        NA_character_,
        sprintf("%04.0f-%02.0f-%02.0fT%02.0f:%02.0f:%02.0f.%s", year, month, day, hour, minute, second, fraction)
      )
      datetime_clock_parse(text, precision, sys)
    }

    datetime_add_standard_values <- function(value, amount, unit) {
      if (!unit %in% c("year", "quarter", "month", "week", "day", "hour", "minute", "second")) {
        stop("Open Wrangler Add to date received an unknown unit", call. = FALSE)
      }
      shift_month <- function(year, month, day, delta) {
        total <- year * 12 + (month - 1) + delta
        new_year <- floor(total / 12)
        new_month <- total - new_year * 12 + 1
        days_in_month <- datetime_days_from_civil(new_year, new_month + 1, 1) -
          datetime_days_from_civil(new_year, new_month, 1)
        datetime_days_from_civil(new_year, new_month, pmin(day, days_in_month))
      }
      if (inherits(value, "Date")) {
        days <- as.double(unclass(value))
        if (unit %in% c("year", "quarter", "month", "week", "day")) {
          if (unit %in% c("week", "day")) {
            target <- days + amount * if (unit == "week") 7 else 1
          } else {
            fields <- datetime_fields(days * 86400)
            month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
            target <- shift_month(fields$year, fields$month, fields$mday, month_delta)
          }
          return(structure(as.double(target), class = "Date"))
        }
        if (any(!is.na(days) & days != floor(days))) {
          stop("Open Wrangler datetime cannot use a fractional Date", call. = FALSE)
        }
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        return(structure(days * 86400 + amount * multiplier, class = c("POSIXct", "POSIXt")))
      }
      if (!inherits(value, "POSIXct")) {
        stop("Open Wrangler datetime operations require a Date, POSIXct, or clock column", call. = FALSE)
      }
      seconds <- as.double(unclass(value))
      timezone <- attr(value, "tzone", exact = TRUE)
      aware <- !is.null(timezone) && nzchar(timezone[[1L]])
      if (unit %in% c("hour", "minute", "second")) {
        multiplier <- switch(unit, hour = 3600, minute = 60, second = 1)
        output <- structure(seconds + amount * multiplier, class = c("POSIXct", "POSIXt"))
        if (!is.null(timezone)) attr(output, "tzone") <- timezone
        return(output)
      }
      wall <- if (aware) seconds + datetime_zone_offset(floor(seconds), timezone[[1L]]) else seconds
      missing <- is.na(wall)
      result <- rep.int(NA_real_, length(wall))
      if (any(!missing)) {
        fields <- datetime_fields(wall[!missing])
        if (unit %in% c("year", "quarter", "month")) {
          month_delta <- amount * switch(unit, year = 12, quarter = 3, month = 1)
          target_day <- shift_month(fields$year, fields$month, fields$mday, month_delta)
        } else {
          target_day <- fields$day + amount * if (unit == "week") 7 else 1
        }
        target_wall <- target_day * 86400 + fields$hour * 3600 + fields$minute * 60 +
          fields$second + fields$fraction
        result[!missing] <- if (aware) datetime_localize_wall(target_wall, timezone[[1L]]) else target_wall
      }
      output <- structure(result, class = c("POSIXct", "POSIXt"))
      if (!is.null(timezone)) attr(output, "tzone") <- timezone
      output
    }

    datetime_add_values <- function(value, amount, unit) {
      if (inherits(value, "clock_time_point")) datetime_add_clock_values(value, amount, unit)
      else datetime_add_standard_values(value, amount, unit)
    }

    datetime_diff_values <- function(start, end, unit) {
      if (!unit %in% c("day", "hour", "second")) {
        stop("Open Wrangler Date difference requires day, hour, or second", call. = FALSE)
      }
      aware_of <- function(value) {
        if (inherits(value, "clock_time_point")) return(identical(attr(value, "clock", exact = TRUE), 0L))
        if (inherits(value, "POSIXct")) {
          timezone <- attr(value, "tzone", exact = TRUE)
          return(!is.null(timezone) && nzchar(timezone[[1L]]))
        }
        FALSE
      }
      if (aware_of(start) != aware_of(end)) {
        stop(
          "Date difference requires columns with matching timezone awareness; date and naive values cannot mix with timezone-aware datetimes.",
          call. = FALSE
        )
      }
      missing <- (if (inherits(start, "clock_time_point")) vctrs::vec_detect_missing(start) else is.na(start)) |
        (if (inherits(end, "clock_time_point")) vctrs::vec_detect_missing(end) else is.na(end))
      if (inherits(start, "clock_time_point") && inherits(end, "clock_time_point")) {
        first <- clock::time_point_cast(start, "nanosecond")
        second <- clock::time_point_cast(end, "nanosecond")
        delta <- as.double(clock::as_duration(second) - clock::as_duration(first)) / 1e9
      } else {
        seconds_of <- function(value) {
          if (inherits(value, "Date")) return(as.double(unclass(value)) * 86400)
          if (inherits(value, "POSIXct")) return(as.double(unclass(value)))
          if (inherits(value, "clock_time_point")) {
            return(as.double(clock::as_duration(value)) / datetime_clock_scale(value))
          }
          stop("Open Wrangler Date difference requires Date, POSIXct, or clock columns", call. = FALSE)
        }
        delta <- seconds_of(end) - seconds_of(start)
      }
      divisor <- switch(unit, day = 86400, hour = 3600, second = 1)
      result <- delta / divisor
      result[missing] <- NA_real_
      result
    }

    convert_timezone_values <- function(value, timezone) {
      if (inherits(value, "Date")) stop("Timezone conversion requires a datetime column.", call. = FALSE)
      if (inherits(value, "POSIXct")) {
        seconds <- as.double(unclass(value))
      } else if (inherits(value, "clock_time_point")) {
        seconds <- as.double(clock::as_duration(value)) / datetime_clock_scale(value)
      } else {
        stop("Timezone conversion requires a datetime column.", call. = FALSE)
      }
      structure(seconds, class = c("POSIXct", "POSIXt"), tzone = timezone)
    }

  load_sibling_module("openwrangler_r_frame_transforms_attach", "frame_transforms.R")(environment())
  load_sibling_module("openwrangler_r_frame_transforms_reshape_attach", "frame_transforms_reshape.R")(environment())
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
      row_positions <- filter_cache$rows
      if (length(filter_cache$sorts) != 0L) row_positions <- sort.int(row_positions, method = "radix")
    } else {
      clear_file_filter_cache(filter_cache)
      row_positions <- filter_row_positions(frame, capture$descriptor, resolved)
      if (!is.null(filter_key)) {
        cache_bytes <- as.double(utils::object.size(row_positions)) + as.double(utils::object.size(filter_key))
        if (cache_bytes <= maximum_file_filter_cache_bytes) {
          filter_cache$capture <- capture
          filter_cache$key <- filter_key
          filter_cache$rows <- row_positions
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
            filter_cache$sorts <- resolved$sorts
          }
        } else if (
          identical(filter_cache$capture, capture) && identical(filter_cache$key, filter_key) &&
            cache_bytes <= maximum_file_filter_cache_bytes
        ) {
          filter_cache$rows <- row_positions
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

  list(
    format_iso_datetime = format_iso_datetime,
    csv_preserve_quoted_cr = csv_preserve_quoted_cr,
    csv_restore_quoted_cr = csv_restore_quoted_cr,
    require_package = require_package,
    require_arrow = require_arrow,
    require_nanoparquet = require_nanoparquet,
    require_readxl = require_readxl,
    require_writexl = require_writexl,
    clock_helpers = list(
      abort = abort,
      require_package = require_package,
      clock_is_column = clock_is_column,
      clock_require = clock_require,
      clock_validate = clock_validate,
      clock_ticks = clock_ticks,
      clock_identities = clock_identities,
      clock_distinct = clock_distinct,
      clock_display = clock_display,
      clock_full_precision_text = clock_full_precision_text,
      clock_format = clock_format,
      clock_format_values = clock_format_values,
      clock_parse = clock_parse,
      clock_parse_value = clock_parse_value,
      clock_offsets = clock_offsets,
      normalize_integer_text = normalize_integer_text,
      compare_integer_text = compare_integer_text,
      compare_integer_keys = compare_integer_keys
    ),
    text_case_helpers = list(
      case_text_values = case_text_values,
      profile_text_values = profile_text_values,
      bounded_utf8 = bounded_utf8,
      bounded_operation_output = bounded_operation_output,
      abort = abort,
      storage_length = storage_length,
      maximum_text_bytes = maximum_text_bytes,
      maximum_profile_chunk_rows = maximum_profile_chunk_rows,
      maximum_operation_output_chunk_rows = maximum_operation_output_chunk_rows
    ),
    nested_operation_helpers = list(
      isolated_snapshot = isolated_snapshot,
      copy_atomic_vector = copy_atomic_vector,
      copy_attribute_value = copy_attribute_value,
      copy_frame_column = copy_frame_column,
      nested_scalar_vector = nested_scalar_vector,
      charge_repeated_native_column = charge_repeated_native_column,
      charge_flat_nested_output = charge_flat_nested_output,
      flatten_native_cells = flatten_native_cells,
      nested_operation_frame = nested_operation_frame,
      maximum_columns = maximum_columns, maximum_rows = maximum_rows
    ),
    nested_column_helpers = list(
      `%||%` = `%||%`,
      `abort` = `abort`,
      `anyDuplicated` = `anyDuplicated`,
      `assert_attributes` = `assert_attributes`,
      `bounded_text_array` = `bounded_text_array`,
      `bounded_utf8` = `bounded_utf8`,
      `bounded_utf8_column` = `bounded_utf8_column`,
      `bounded_utf8_values` = `bounded_utf8_values`,
      `character_vector_slot_bytes` = `character_vector_slot_bytes`,
      `charge_native_column` = `charge_native_column`,
      `charge_native_text` = `charge_native_text`,
      `charge_nested_metadata` = `charge_nested_metadata`,
      `column_fixed_bytes` = `column_fixed_bytes`,
      `column_semantics` = `column_semantics`,
      `clock_is_column` = `clock_is_column`,
      `clock_require` = `clock_require`,
      `clock_validate` = `clock_validate`,
      `require_package` = `require_package`,
      `ensure_integer64_bindings` = `ensure_integer64_bindings`,
      `integer64_formula_bindings` = `integer64_formula_bindings`,
      `integer64_from_integer` = `integer64_from_integer`,
      `integer64_missing` = `integer64_missing`,
      `json_array` = `json_array`,
      `json_string_bytes` = `json_string_bytes`,
      `match_nested_prototype` = `match_nested_prototype`,
      `maximum_factor_levels` = `maximum_factor_levels`,
      `maximum_name_bytes` = `maximum_name_bytes`,
      `maximum_operation_output_bytes` = `maximum_operation_output_bytes`,
      `maximum_payload_bytes` = `maximum_payload_bytes`,
      `maximum_text_bytes` = `maximum_text_bytes`,
      `native_vector_header_bytes` = `native_vector_header_bytes`,
      `nested_cell_prototype` = `nested_cell_prototype`,
      `nested_column_semantics` = `nested_column_semantics`,
      `nested_kind` = `nested_kind`,
      `nested_leaf_semantics` = `nested_leaf_semantics`,
      `new_payload_budget` = `new_payload_budget`,
      `plain_metadata_storage` = `plain_metadata_storage`,
      `source_changed` = `source_changed`,
      `same_native_atomic_metadata` = `same_native_atomic_metadata`,
      `spend_json_string` = `spend_json_string`,
      `spend_operation_output_budget` = `spend_operation_output_budget`,
      `spend_payload_budget` = `spend_payload_budget`,
      `storage_length` = `storage_length`,
      `validate_native_text_attributes` = `validate_native_text_attributes`,
      `validate_native_atomic_values` = `validate_native_atomic_values`,
      `without_values` = `without_values`
    ),
    require_r_library = require_r_library,
    library_helpers_for = library_helpers_for,
    capture_frame = capture_frame,
    capture_categorical_result = capture_categorical_result,
    capture_custom_code_result = capture_custom_code_result,
    nested_operation_frame = nested_operation_frame,
    capture_nested_result = capture_nested_result,
    capture_live_frame = capture_live_frame,
    new_file_filter_cache = new_file_filter_cache,
    clear_file_filter_cache = clear_file_filter_cache,
    isolate_capture = isolate_capture,
    isolate_custom_code_input = isolate_custom_code_input,
    rename_column_at = rename_column_at,
    clone_column_at = clone_column_at,
    conditional_column = conditional_column,
    expression_column_at = expression_column_at,
    resolve_expression_condition = resolve_expression_condition,
    dense_rank_values = dense_rank_values,
    bin_column_values = bin_column_values,
    bin_column_at = bin_column_at,
    duplicate_row_mask = duplicate_row_mask,
    mark_duplicate_rows_at = mark_duplicate_rows_at,
    dense_rank_column_at = dense_rank_column_at,
    window_function_values = window_function_values,
    window_function_column_at = window_function_column_at,
    slice_row_positions = slice_row_positions,
    slice_rows_at = slice_rows_at,
    combine_text_values = combine_text_values,
    combine_columns_at = combine_columns_at,
    by_example_column_at = by_example_column_at,
    one_hot_encode_columns_at = one_hot_encode_columns_at,
    multi_label_binarize_column_at = multi_label_binarize_column_at,
    formula_column_at = formula_column_at,
    text_length_column_at = text_length_column_at,
    lower_text_column_at = lower_text_column_at,
    upper_text_column_at = upper_text_column_at,
    capitalize_text_column_at = capitalize_text_column_at,
    strip_text_column_at = strip_text_column_at,
    split_text_column_at = split_text_column_at,
    split_text_columns_at = split_text_columns_at,
    capture_pivot_longer_at = capture_pivot_longer_at,
    capture_pivot_wider_at = capture_pivot_wider_at,
    extract_regex_group_at = extract_regex_group_at,
    prepare_find_replace_regex = prepare_find_replace_regex,
    find_replace_column_at = find_replace_column_at,
    min_max_scale_column_at = min_max_scale_column_at,
    round_number_column_at = round_number_column_at,
    round_coarse_helpers = list(
      .ow_round_coarse = round_coarse_double_values,
      add_unsigned_decimal = add_unsigned_decimal
    ),
    floor_number_column_at = floor_number_column_at,
    ceil_number_column_at = ceil_number_column_at,
    format_datetime_column_at = format_datetime_column_at,
    extract_datetime_part_column_at = extract_datetime_part_column_at,
    truncate_datetime_column_at = truncate_datetime_column_at,
    add_to_date_column_at = add_to_date_column_at,
    convert_timezone_column_at = convert_timezone_column_at,
    date_diff_columns_at = date_diff_columns_at,
    datetime_helpers = list(
      datetime_days_from_civil = datetime_days_from_civil,
      datetime_civil_from_days = datetime_civil_from_days,
      datetime_zone_offset = datetime_zone_offset,
      datetime_localize_wall = datetime_localize_wall,
      datetime_clock_precision = datetime_clock_precision,
      datetime_clock_scale = datetime_clock_scale,
      datetime_clock_subsecond = datetime_clock_subsecond,
      datetime_clock_parse = datetime_clock_parse,
      datetime_fields = datetime_fields,
      datetime_part_values = datetime_part_values,
      datetime_part_standard_values = datetime_part_standard_values,
      datetime_part_clock_values = datetime_part_clock_values,
      truncate_datetime_values = truncate_datetime_values,
      truncate_datetime_standard_values = truncate_datetime_standard_values,
      truncate_datetime_clock_values = truncate_datetime_clock_values,
      datetime_add_values = datetime_add_values,
      datetime_add_standard_values = datetime_add_standard_values,
      datetime_add_clock_values = datetime_add_clock_values,
      datetime_diff_values = datetime_diff_values,
      convert_timezone_values = convert_timezone_values
    ),
    parse_finite_number = parse_finite_number,
    fill_missing_column_at = fill_missing_column_at,
    fill_missing_from_fallback_columns_at = fill_missing_from_fallback_columns_at,
    fill_missing_directional_at = fill_missing_directional_at,
    fill_directional_values = fill_directional_values,
    interpolate_subnormal_units = interpolate_subnormal_units,
    fill_missing_linear_interpolation_at = fill_missing_linear_interpolation_at,
    fill_missing_grouped_statistic_at = fill_missing_grouped_statistic_at,
    cast_column_at = cast_column_at,
    cast_fixed_date_text = cast_fixed_date_text,
    drop_columns_at = drop_columns_at,
    select_columns_at = select_columns_at,
    group_by_at = group_by_at,
    exact_mean_helpers = list(exact_mean_new = exact_mean_new, exact_mean_add = exact_mean_add, exact_mean_accumulate = exact_mean_accumulate,
      exact_mean_finish = exact_mean_finish, exact_binary64_mean = exact_binary64_mean),
    integer_sum_helpers = list(
      compare_unsigned_decimal = compare_unsigned_decimal,
      add_unsigned_decimal = add_unsigned_decimal,
      subtract_unsigned_decimal = subtract_unsigned_decimal,
      add_signed_decimal = add_signed_decimal,
      exact_integer_sum_text = exact_integer_sum_text
    ),
    safe_float_midpoint = safe_float_midpoint,
    capture_group_result = capture_group_result,
    drop_missing_rows_at = drop_missing_rows_at,
    drop_duplicate_rows_at = drop_duplicate_rows_at,
    transform_rows = transform_rows,
    parquet_export_available = parquet_export_available,
    export_formats = export_formats,
    normalize_export_options = normalize_export_options,
    write_csv = write_csv,
    write_parquet = write_parquet,
    write_jsonl = write_jsonl,
    write_xlsx = write_xlsx,
    write_feather = write_feather,
    capture_metrics = capture_metrics,
    materialize_page = materialize_page,
    materialize_view_page = materialize_view_page,
    count_missing_at = count_missing_at,
    materialize_summaries = materialize_summaries,
    begin_summary = begin_summary,
    advance_summary = advance_column_summary,
    begin_dataset_stats = begin_dataset_stats,
    advance_dataset_stats = advance_dataset_stats,
    materialize_dataset_stats = materialize_dataset_stats,
    materialize_column_values = materialize_column_values,
    find_cells = find_cells,
    replace_matches_at = replace_matches_at,
    lookup_columns_at = lookup_columns_at,
    append_rows_at = append_rows_at,
    append_helpers = list(append_rows = append_rows_frame),
    join_rows_at = join_rows_at,
    join_helpers = list(join_rows = join_rows_frame),
    capture_join_result = capture_join_result,
    lookup_columns_helpers = list(
      abort = abort,
      replace_matches_quote = replace_matches_quote,
      lookup_columns_type = lookup_columns_type,
      lookup_columns_raw_type = lookup_columns_raw_type,
      lookup_columns_read = lookup_columns_read,
      lookup_columns_values = lookup_columns_values,
      lookup_columns_append = lookup_columns_append
    ),
    replace_matches_helpers = list(
      abort = abort,
      storage_length = storage_length,
      bounded_utf8 = bounded_utf8,
      indexed_value_label = indexed_value_label,
      maximum_text_bytes = maximum_text_bytes,
      display_double_values = display_double_values,
      pad_iso_years = pad_iso_years,
      format_iso_datetime = format_iso_datetime,
      iso_offsets = iso_offsets,
      trim_iso_fraction = trim_iso_fraction,
      display_datetime_values = display_datetime_values,
      clock_display_values = clock_display_values,
      normalize_integer_text = normalize_integer_text,
      compare_integer_text = compare_integer_text,
      replace_matches_pattern = replace_matches_pattern,
      replace_matches_quote = replace_matches_quote,
      replace_matches_values = replace_matches_values
    ),
    encode_page = encode_page,
    encode_view_page = encode_view_page,
    limits = list(
      rows = maximum_rows,
      columns = maximum_columns,
      pageRows = maximum_page_rows,
      pageColumns = maximum_page_columns,
      pageCells = maximum_page_cells,
      filters = maximum_filters,
      predicatesPerFilter = maximum_predicates_per_filter,
      selectedValuesPerFilter = maximum_selected_values_per_filter,
      sortRules = maximum_sort_rules,
      fillFallbackColumns = maximum_fill_fallback_columns,
      profileColumns = maximum_profile_columns,
      profileChunkRows = maximum_profile_chunk_rows,
      topValues = maximum_top_values,
      chartCategories = maximum_chart_categories,
      histogramBins = maximum_histogram_bins,
      cachedSortColumns = maximum_cached_sort_columns,
      sortCacheBytes = maximum_sort_cache_bytes,
      factorLevels = maximum_factor_levels,
      textBytes = maximum_text_bytes,
      operationOutputBytes = maximum_operation_output_bytes,
      nameBytes = maximum_name_bytes,
      columnIdBytes = maximum_column_id_bytes,
      payloadBytes = maximum_payload_bytes
    )
  )
})
