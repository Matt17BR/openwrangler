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
      cache$unsortedRows <- NULL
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

  load_sibling_module("openwrangler_r_frame_contract_views_attach", "frame_contract_views.R")(environment())
  load_sibling_module("openwrangler_r_frame_transforms_attach", "frame_transforms.R")(environment())
  load_sibling_module("openwrangler_r_frame_transforms_reshape_attach", "frame_transforms_reshape.R")(environment())
  load_sibling_module("openwrangler_r_frame_contract_operations_attach", "frame_contract_operations.R")(environment())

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
    write_rds = write_rds,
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
