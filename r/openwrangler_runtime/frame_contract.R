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
        !package_name %in% c("arrow", "nanoparquet", "clock", "readxl", "bit64", "dplyr", "data.table", "collapse")) {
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

  # Structural operations, and operations that replace or add whole columns, never write into an existing column, so
  # they may share the immutable vectors of a captured frame. A data.table changes its own container by reference, and
  # setDT strips element names from the columns it converts, so those cases keep a private copy.
  structural_snapshot <- function(value, flavor, library) {
    named_columns <- identical(library, "data.table") && any(vapply(unclass(value), function(column) {
      !clock_is_column(column) && !is.null(attr(column, "names", exact = TRUE))
    }, logical(1L)))
    if (identical(flavor, "r.data.table") || named_columns) isolated_snapshot(value, flavor) else value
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
    if (base::identical(library, "data.table") && !base::inherits(owned, "data.table")) data.table::setDT(owned)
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
    text_length_positions = NULL,
    text_transform_positions = NULL,
    numeric_transform_positions = NULL,
    min_max_scale_positions = NULL,
    dense_rank_positions = NULL,
    mark_duplicate_positions = NULL,
    conditional_output = NULL,
    datetime_format_positions = NULL,
    fill_missing_positions = NULL,
    fallback_fill_positions = NULL,
    replace_positions = NULL,
    lookup_positions = NULL,
    cast_positions = NULL,
    cast_dtypes = NULL,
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
            !is.null(text_length_positions) ||
            !is.null(text_transform_positions) ||
            !is.null(numeric_transform_positions) ||
            !is.null(min_max_scale_positions) ||
            !is.null(dense_rank_positions) ||
            !is.null(mark_duplicate_positions) ||
            !is.null(conditional_output) ||
            !is.null(datetime_format_positions) ||
            !is.null(fill_missing_positions) ||
            !is.null(fallback_fill_positions) ||
            !is.null(replace_positions) ||
            !is.null(lookup_positions) ||
            !is.null(cast_positions) ||
            !is.null(cast_dtypes)
        )
    ) {
      abort("internal-error", "derived R column mappings require a source R capture")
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
    if (!is.null(dense_rank_positions) && (is.null(source_positions) || is.null(output_ids))) {
      abort("internal-error", "R dense-rank outputs require explicit source mappings and identities")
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
      if (length(mapping) == storage_length(value) && is.numeric(mapping) && !anyNA(mapping) &&
          all(mapping >= 1L & mapping <= length(source_schema) & mapping == floor(mapping))) {
        expected_schema <- lapply(mapping, function(position) .subset2(source_schema, position))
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
    # An owned value is an operation result built from the operation's own copy or new vectors. Captured frames are
    # never modified in place, so it needs no second copy unless element names are restored below. data.table::copy
    # also drops column element names, so a data.table that has them keeps the copy.
    copy_drops_names <- identical(flavor, "r.data.table") && any(vapply(unclass(value), function(column) {
      !is.null(attr(column, "names", exact = TRUE))
    }, logical(1L)))
    snapshot <- if (owned && is.null(source_element_names) && !copy_drops_names) {
      value
    } else {
      isolated_snapshot(value, flavor)
    }
    if (!is.null(source_element_names)) {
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
    row_identity_domain <- if (is.null(nullability_source)) {
      row_count
    } else {
      nullability_source$rowIdentityDomain
    }
    inherited_row_origins <- !is.null(nullability_source) && is.null(source_row_positions)
    if (inherited_row_origins && row_count != nullability_source$descriptor$shape$rows) {
      abort("internal-error", "a derived R frame changed height without a source-row mapping")
    }
    row_origins <- if (is.null(nullability_source) || inherited_row_origins) {
      NULL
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
      if (
        !is.numeric(source_positions) ||
          anyNA(source_positions) ||
          any(!is.finite(source_positions)) ||
          any(source_positions != floor(source_positions)) ||
          length(source_positions) != length(output_schema) ||
          any(source_positions < 1L) ||
          any(source_positions > length(source_schema)) ||
          (is.null(output_ids) && anyDuplicated(source_positions))
      ) {
        abort("internal-error", "a derived R frame has an invalid source-column mapping")
      }
      source_positions <- as.integer(source_positions)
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
        mark_duplicate_positions,
        conditional_position,
        datetime_format_positions,
        fill_missing_positions,
        fallback_fill_positions,
        replace_positions,
        lookup_positions,
        cast_positions
      )
      if (anyDuplicated(transformed_positions)) {
        abort("internal-error", "an R output cannot have more than one transformed-column mapping")
      }
      source_nullable <- vapply(source_positions, function(position) {
        value <- source_schema[[position]]$nullable
        if (length(value) != 1L || !is.logical(value) || is.na(value)) {
          abort("internal-error", "an R capture retained invalid nullability metadata")
        }
        value
      }, logical(1L), USE.NAMES = FALSE)

      generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
      mapped_source_ids <- vapply(source_positions, function(position) {
        source_schema[[position]]$id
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
          source_id <- source_ids[[source_position]]
          if (!identical(output_ids[[index]], source_id)) {
            if (index %in% categorical_positions) next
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
        source_column <- source_schema[[source_positions[[index]]]]
        output_column <- output_schema[[index]]
        if (index %in% categorical_positions) {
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
          formula_right_position <- formula_right_source_positions[[formula_index]]
          formula_right_column <- if (formula_right_position == 0L) {
            NULL
          } else {
            source_schema[[formula_right_position]]
          }
          source_frame <- read_capture_frame(nullability_source, validated = TRUE)
          left_values <- source_frame[[source_positions[[index]]]]
          right_values <- if (formula_right_position == 0L) NULL else source_frame[[formula_right_position]]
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
          if (!is.null(right_values)) {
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
              (!is.null(formula_right_column) &&
                !formula_right_column$semantics$kind %in% c("integer", "double", "integer64")) ||
              !output_column$semantics$kind %in% c("integer", "double", "integer64") ||
              identical(output_ids[[index]], mapped_source_ids[[index]]) ||
              any(output_nan & !input_nan) ||
              any(output_infinite & !input_infinite) ||
              any(output_missing & !input_missing)
          ) {
            abort("internal-error", "a derived R frame has an invalid formula output")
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
        } else if (index %in% c(by_example_positions, dense_rank_positions)) {
          column_has_missing(snapshot[[index]], output_column$semantics)
        } else if (index %in% formula_positions) {
          formula_index <- match(index, formula_positions)
          formula_right_position <- formula_right_source_positions[[formula_index]]
          isTRUE(source_nullable[[index]]) ||
            (formula_right_position != 0L && isTRUE(source_schema[[formula_right_position]]$nullable)) ||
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

  validate_categorical_result <- function(result, source_capture) {
    validate_capture(source_capture)
    expected_fields <- base::sort.int(c(
      "categoricalPositions",
      "generatedNames",
      "guard",
      "sourcePositions",
      "sourceSignature",
      "value"
    ), method = "radix")
    if (
      !is.environment(result) ||
        !identical(class(result), "openwrangler_r_categorical_result") ||
        !environmentIsLocked(result) ||
        !identical(parent.env(result), emptyenv()) ||
        !identical(base::sort.int(ls(envir = result, all.names = TRUE), method = "radix"), expected_fields) ||
        any(vapply(expected_fields, bindingIsActive, logical(1L), env = result)) ||
        !identical(result$guard, categorical_result_guard)
    ) {
      abort("internal-error", "capture_categorical_result received an invalid categorical result")
    }
    if (!is.data.frame(result$value)) {
      abort("internal-error", "an R categorical result has an invalid output frame")
    }
    validate_frame_structure(result$value)
    output_count <- storage_length(result$value)
    source_count <- source_capture$descriptor$shape$columns
    source_positions <- result$sourcePositions
    categorical_positions <- result$categoricalPositions
    generated_names <- result$generatedNames
    if (
      !is.integer(source_positions) ||
        !is.null(attributes(source_positions)) ||
        length(source_positions) != output_count ||
        anyNA(source_positions) ||
        any(source_positions < 1L) ||
        any(source_positions > source_count)
    ) {
      abort("internal-error", "an R categorical result has invalid source-column mappings")
    }
    if (
      !is.integer(categorical_positions) ||
        !is.null(attributes(categorical_positions)) ||
        length(categorical_positions) == 0L ||
        anyNA(categorical_positions) ||
        any(categorical_positions < 1L) ||
        any(categorical_positions > output_count) ||
        anyDuplicated(categorical_positions)
    ) {
      abort("internal-error", "an R categorical result has invalid generated-column positions")
    }
    expected_categorical_positions <- if (length(categorical_positions) == 0L) {
      integer()
    } else {
      seq.int(output_count - length(categorical_positions) + 1L, output_count)
    }
    if (!identical(categorical_positions, as.integer(expected_categorical_positions))) {
      abort("internal-error", "an R categorical result did not append its generated columns")
    }
    if (
      !is.character(generated_names) ||
        !is.null(attributes(generated_names)) ||
        anyNA(generated_names) ||
        length(generated_names) != length(categorical_positions)
    ) {
      abort("internal-error", "an R categorical result has invalid generated-column names")
    }
    generated_names <- vapply(seq_along(generated_names), function(index) {
      bounded_utf8(
        generated_names[[index]],
        sprintf("categorical generated name %d", index),
        maximum_name_bytes
      )
    }, character(1L), USE.NAMES = FALSE)
    output_names <- attr(result$value, "names", exact = TRUE)
    if (
      !identical(.subset(output_names, categorical_positions), generated_names) ||
        any(generated_names == "") ||
        anyDuplicated(generated_names) ||
        any(vapply(generated_names, is_private_column_name, logical(1L), USE.NAMES = FALSE)) ||
        !identical(categorical_utf8_order(generated_names), seq_along(generated_names))
    ) {
      abort("internal-error", "an R categorical result has inconsistent generated-column names")
    }
    retained_positions <- without_values(seq_len(output_count), categorical_positions)
    if (
      anyDuplicated(source_positions[retained_positions]) ||
        any(generated_names %in% output_names[retained_positions])
    ) {
      abort("internal-error", "an R categorical result has conflicting output mappings")
    }
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    for (output_position in retained_positions) {
      source_position <- source_positions[[output_position]]
      if (!identical(output_names[[output_position]], source_schema[[source_position]]$name)) {
        abort("internal-error", "an R categorical result changed a retained source-column name")
      }
    }
    if (!identical(result$sourceSignature, categorical_source_signature(source_capture$descriptor))) {
      abort("internal-error", "an R categorical result does not match its source capture")
    }
    invisible(result)
  }

  capture_categorical_result <- function(result, source_capture, output_ids) {
    validate_categorical_result(result, source_capture)
    capture_frame(
      result$value,
      nullability_source = source_capture,
      source_positions = result$sourcePositions,
      output_ids = output_ids,
      categorical_positions = result$categoricalPositions,
      owned = TRUE
    )
  }

  capture_live_frame <- function(source_reader) {
    if (!is.function(source_reader)) {
      abort("invalid-source-reader", "source_reader must be a function")
    }
    metrics <- new_capture_metrics()
    value <- normalize_supported_frame(source_reader())
    add_metric(metrics, "sourceReads")
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = metrics
    )
    capture <- new.env(parent = emptyenv())
    capture$mode <- "live"
    capture$snapshot <- NULL
    capture$sourceReader <- source_reader
    capture$liveState <- new.env(parent = emptyenv())
    capture$liveState$hasInitialFrame <- TRUE
    capture$liveState$initialFrame <- value
    capture$descriptor <- inspected$descriptor
    set_sequential_row_origins(
      capture,
      inspected$descriptor$shape$rows,
      inspected$descriptor$shape$rows
    )
    capture$metadataBytes <- inspected$metadataBytes
    capture$metrics <- metrics
    capture$sortCache <- new_sort_cache()
    finish_capture(capture)
  }

  # A managed file frame is private to its R process, so its first edit may share the loaded vectors.
  isolate_capture <- function(capture, owned = FALSE) {
    capture_frame(
      read_capture_frame(capture),
      nullability_source = capture,
      preserve_data_table_element_names = TRUE,
      owned = owned
    )
  }

  isolate_custom_code_input <- function(capture) {
    validate_capture(capture)
    source <- read_capture_frame(capture, validated = TRUE)
    flavor <- capture$descriptor$dataframeFlavor
    if (any(vapply(plain_metadata_storage(capture$descriptor$schema), function(column) nested_kind(column$semantics), logical(1L)))) {
      preflight_nested_source_columns(source, capture$descriptor$schema)
    }
    element_names <- if (identical(flavor, "r.data.table")) {
      lapply(seq_len(storage_length(source)), function(position) {
        attr(.subset2(source, position), "names", exact = TRUE)
      })
    } else {
      NULL
    }
    result <- isolated_snapshot(source, flavor)
    if (!is.null(element_names)) {
      for (position in seq_along(element_names)) {
        if (!is.null(element_names[[position]])) {
          data.table::setattr(.subset2(result, position), "names", element_names[[position]])
        }
      }
    }
    result
  }

  rename_column_at <- function(value, position, old_name, new_name, library = "base") {
    metrics <- new_capture_metrics()
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = metrics
    )
    position <- whole_number(position, "column position", inspected$descriptor$shape$columns)
    if (position < 1L || position > inspected$descriptor$shape$columns) {
      abort("stale-column", "the rename column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    if (!identical(inspected$descriptor$schema[[position]]$name, old_name)) {
      abort("stale-column", "the rename column name no longer matches the R dataframe")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, "")) {
      abort("invalid-column-name", "new_name must not be empty")
    }
    if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }

    column_names <- names(value)
    collisions <- which(column_names == new_name & seq_along(column_names) != position)
    if (length(collisions) != 0L) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      result <- library_rename(result, position, new_name, library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::setnames(result, old = position, new = new_name)
    } else {
      result_names <- names(result)
      result_names[[position]] <- new_name
      names(result) <- result_names
    }

    renamed <- inspect_frame(
      result,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    source_ids <- vapply(inspected$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    renamed_ids <- vapply(renamed$descriptor$schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    if (!identical(source_ids, renamed_ids)) {
      abort("internal-error", "renaming a column changed its stable identity")
    }
    result
  }

  clone_column_at <- function(value, position, old_name, new_name, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the clone column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    inspected_schema <- unclass(inspected$descriptor$schema)
    attributes(inspected_schema) <- NULL
    inspected_column <- .subset2(inspected_schema, position)
    if (!identical(.subset2(inspected_column, "name"), old_name)) {
      abort("stale-column", "the clone column name no longer matches the R dataframe")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, "")) {
      abort("invalid-column-name", "new_name must not be empty")
    }
    if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    frame_names <- unclass(attr(value, "names", exact = TRUE))
    attributes(frame_names) <- NULL
    if (any(frame_names == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (column_count >= maximum_columns) {
      abort("invalid-view-query", "cloneColumn exceeds the supported R column limit")
    }

    source_element_names <- if (identical(inspected$flavor, "r.data.table")) {
      lapply(seq_len(column_count), function(source_position) {
        attr(.subset2(value, source_position), "names", exact = TRUE)
      })
    } else {
      NULL
    }
    result <- structural_snapshot(value, inspected$flavor, library)
    if (!is.null(source_element_names)) {
      for (source_position in seq_along(source_element_names)) {
        if (!is.null(source_element_names[[source_position]])) {
          data.table::setattr(
            .subset2(result, source_position),
            "names",
            source_element_names[[source_position]]
          )
        }
      }
    }
    cloned_element_names <- attr(.subset2(result, position), "names", exact = TRUE)
    if (!identical(library, "base")) {
      result <- library_assign(result, column_count + 1L, list(.subset2(result, position)), c(frame_names, new_name), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::setattr(result, "names", frame_names)
      data.table::set(result, j = new_name, value = .subset2(result, position))
      if (!is.null(cloned_element_names)) {
        data.table::setattr(.subset2(result, storage_length(result)), "names", cloned_element_names)
      }
    } else {
      columns <- unclass(result)
      columns[[storage_length(columns) + 1L]] <- .subset2(columns, position)
      result <- structure(columns, names = c(frame_names, new_name), row.names = .row_names_info(result, type = 0L), class = class(result))
    }
    result
  }

  conditional_column <- function(capture, condition, new_name, result_type, arms, library = "base") {
    validate_capture(capture)
    result_type <- scalar_choice(result_type, c("string", "boolean"), "conditional result type")
    arms <- exact_named_list(arms, c("trueValue", "falseValue", "missingValue"), "conditional arms")
    arms <- arms[c("trueValue", "falseValue", "missingValue")]
    for (name in names(arms)) {
      value <- arms[[name]]
      if (is.null(value)) next
      if (identical(result_type, "string")) {
        arms[name] <- list(bounded_utf8(value, paste0("conditional ", name)))
      } else if (!is.logical(value) || length(value) != 1L || is.na(value) || !is.null(attributes(value))) {
        abort("invalid-view-query", "conditional Boolean arms must be true, false or null")
      }
    }
    resolved <- resolve_view_query(list(filters = list(condition), sorts = list()), capture$descriptor)
    filter <- resolved$filters[[1L]]
    if (length(filter$predicates) != 1L || !is.null(filter$valueFilter)) {
      abort("invalid-view-query", "Conditional Column requires exactly one predicate")
    }
    descriptor <- capture$descriptor$schema[[filter$position]]
    source <- read_capture_frame(capture, validated = TRUE)
    column <- source[[filter$position]]
    predicate <- filter$predicates[[1L]]
    matched <- predicate_mask(column, descriptor, predicate)
    nullary <- predicate$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
    missing <- if (nullary) rep.int(FALSE, storage_length(column)) else {
      masks <- profile_missing_masks(column, descriptor$semantics)
      masks$null | masks$nan
    }
    for (index in seq_along(arms)) {
      if (identical(result_type, "string") && !is.null(arms[[index]])) bounded_operation_output(arms[[index]], "Conditional Column")
    }
    missing_scalar <- if (identical(result_type, "string")) NA_character_ else NA
    values <- rep.int(missing_scalar, length(matched))
    if (!is.null(arms$trueValue)) values[matched & !missing] <- arms$trueValue
    if (!is.null(arms$falseValue)) values[!matched & !missing] <- arms$falseValue
    if (!is.null(arms$missingValue)) values[missing] <- arms$missingValue
    result <- clone_column_at(source, filter$position, descriptor$name, new_name, library)
    if (!identical(library, "base")) {
      result <- library_assign(result, storage_length(result), list(values), names(result), library)
    } else if (identical(frame_flavor(result), "r.data.table")) {
      data.table::set(result, j = new_name, value = values)
    } else {
      columns <- unclass(result)
      columns[[storage_length(columns)]] <- values
      result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
    }
    list(frame = result, filter = filter,
      nullable = is.null(arms$trueValue) || is.null(arms$falseValue) || (!nullary && is.null(arms$missingValue)))
  }

  dense_rank_values <- function(values, direction) {
    integer64 <- base::is.double(values) && base::identical(base::class(values), "integer64")
    if (!integer64 && !((base::is.integer(values) || base::is.double(values)) && !base::is.object(values))) {
      base::stop("Dense Rank requires a supported numeric column", call. = FALSE)
    }
    if (!base::identical(direction, "asc") && !base::identical(direction, "desc")) {
      base::stop("Dense Rank direction must be asc or desc", call. = FALSE)
    }
    # Serialized integer64 sources need their native methods before missing detection.
    if (integer64 && !base::requireNamespace("bit64", quietly = TRUE)) {
      base::stop("Dense Rank integer64 requires bit64", call. = FALSE)
    }
    result <- base::rep.int(NA_integer_, base::length(values))
    present <- base::which(!base::is.na(values))
    if (base::length(present) != 0L) {
      levels <- base::sort(base::unique(values[present]), decreasing = base::identical(direction, "desc"), na.last = NA, method = "radix")
      result[present] <- base::match(values[present], levels)
    }
    result
  }

  dense_rank_column_at <- function(value, position, old_name, new_name, direction, library = "base") {
    result <- clone_column_at(value, position, old_name, new_name, library)
    ranks <- dense_rank_values(.subset2(result, position), direction)
    if (!identical(library, "base")) {
      result <- library_assign(result, storage_length(result), list(ranks), names(result), library)
    } else if (identical(frame_flavor(result), "r.data.table")) {
      data.table::set(result, j = new_name, value = ranks)
    } else {
      columns <- unclass(result)
      columns[[storage_length(columns)]] <- ranks
      result <- structure(columns, names = names(result), row.names = .row_names_info(result, type = 0L), class = class(result))
    }
    result
  }

  by_example_column_at <- function(value, positions, expected_names, new_name, result_kind, evaluator, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    row_count <- inspected$descriptor$shape$rows
    if (
      !is.numeric(positions) ||
        anyNA(positions) ||
        any(!is.finite(positions)) ||
        any(positions != floor(positions)) ||
        length(positions) == 0L ||
        length(positions) > 16L ||
        any(positions < 1L) ||
        any(positions > column_count) ||
        anyDuplicated(positions)
    ) {
      abort("stale-column", "the by-example source positions no longer match the R dataframe")
    }
    positions <- as.integer(positions)
    if (
      !is.character(expected_names) ||
        anyNA(expected_names) ||
        length(expected_names) != length(positions)
    ) {
      abort("stale-column", "the by-example source names no longer match the R dataframe")
    }
    expected_names <- vapply(seq_along(expected_names), function(index) {
      bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
    }, character(1L), USE.NAMES = FALSE)
    source_schema <- plain_metadata_storage(inspected$descriptor$schema)
    source_names <- vapply(source_schema, `[[`, character(1L), "name", USE.NAMES = FALSE)
    actual_names <- source_names[positions]
    if (!identical(actual_names, expected_names)) {
      abort("stale-column", "the by-example source names no longer match the R dataframe")
    }
    if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
    if (is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (new_name %in% source_names) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (column_count >= maximum_columns) {
      abort("invalid-view-query", "byExample exceeds the supported R column limit")
    }
    if (
      !is.character(result_kind) || length(result_kind) != 1L || is.na(result_kind) ||
        !result_kind %in% c(
          "character", "factor", "integer", "integer64", "double", "logical",
          "date", "datetime", "clock_datetime", "difftime"
        )
    ) {
      abort("internal-error", "the by-example result kind is invalid")
    }
    clock_result <- identical(result_kind, "clock_datetime")
    if (!is.function(evaluator)) abort("internal-error", "the by-example evaluator must be a function")

    operation_budget <- new_payload_budget()

    source_element_names <- if (identical(inspected$flavor, "r.data.table")) {
      lapply(seq_len(column_count), function(position) {
        attr(.subset2(value, position), "names", exact = TRUE)
      })
    } else {
      NULL
    }
    result <- isolated_snapshot(value, inspected$flavor)
    if (!is.null(source_element_names)) {
      for (position in seq_len(column_count)) {
        if (!is.null(source_element_names[[position]])) {
          data.table::setattr(.subset2(result, position), "names", source_element_names[[position]])
        }
      }
    }
    output_matches_kind <- function(output) {
      switch(
        result_kind,
        character = is.character(output) && !is.object(output),
        factor = typeof(output) == "integer" &&
          (identical(class(output), "factor") || identical(class(output), c("ordered", "factor"))),
        integer = is.integer(output) && !is.object(output),
        integer64 = typeof(output) == "double" && identical(class(output), "integer64"),
        double = is.double(output) && !is.object(output),
        logical = is.logical(output) && !is.object(output),
        date = typeof(output) == "double" && identical(class(output), "Date"),
        datetime = typeof(output) == "double" && identical(class(output), c("POSIXct", "POSIXt")),
        difftime = typeof(output) == "double" && identical(class(output), "difftime"),
        FALSE
      )
    }
    output_attributes_are_bounded <- function(output_attributes) {
      fields <- names(output_attributes)
      switch(
        result_kind,
        factor = length(fields) == 2L && all(fields %in% c("levels", "class")),
        integer64 = identical(fields, "class"),
        date = identical(fields, "class"),
        datetime = identical(fields, "class") ||
          (length(fields) == 2L && all(fields %in% c("class", "tzone"))),
        difftime = length(fields) == 2L && all(fields %in% c("class", "units")),
        character = length(fields) == 0L,
        integer = length(fields) == 0L,
        double = length(fields) == 0L,
        logical = length(fields) == 0L,
        FALSE
      )
    }
    charge_metadata_text <- function(value, label, maximum_bytes, allow_asis = FALSE) {
      metadata_attributes <- attributes(value)
      if (!is.null(metadata_attributes)) {
        if (
          !isTRUE(allow_asis) ||
            !identical(names(metadata_attributes), "class") ||
            !identical(metadata_attributes$class, "AsIs") ||
            !is.null(attributes(metadata_attributes$class))
        ) {
          abort("invalid-view-query", sprintf("%s has unsupported nested attributes", label))
        }
        spend_operation_output_budget(
          operation_budget,
          character_vector_slot_bytes + nchar("AsIs", type = "bytes"),
          label
        )
      }
      plain <- plain_metadata_storage(value)
      if (!is.character(plain) || anyNA(plain)) {
        abort("invalid-view-query", sprintf("%s must contain non-missing text", label))
      }
      spend_operation_output_budget(
        operation_budget,
        as.double(storage_length(plain)) * character_vector_slot_bytes,
        label
      )
      for (index in seq_along(plain)) {
        item <- bounded_utf8(plain[[index]], sprintf("%s %d", label, index), maximum_bytes)
        spend_operation_output_budget(operation_budget, nchar(item, type = "bytes"), label)
      }
      plain
    }
    transformed_storage <- switch(
      result_kind,
      character = rep.int(NA_character_, row_count),
      factor = rep.int(NA_integer_, row_count),
      integer = rep.int(NA_integer_, row_count),
      logical = rep.int(NA, row_count),
      clock_datetime = NULL,
      rep.int(NA_real_, row_count)
    )
    transformed_attributes <- NULL
    transformed_names <- NULL
    output_has_names <- NULL
    # The evaluator chunks and deduplicates rows itself, so the columns are evaluated in one pass.
    ranges <- list(seq_len(row_count))
    if (clock_result) {
      # Only a column copy yields a clock result, so it is evaluated once on the whole columns.
      clock_output <- tryCatch(
        evaluator(lapply(positions, function(position) .subset2(result, position))),
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) abort("invalid-view-query", "the by-example program could not be evaluated")
      )
      if (!clock_is_column(clock_output) || vctrs::vec_size(clock_output) != row_count) {
        abort("invalid-view-query", "the by-example program returned an invalid R column")
      }
      ranges <- list()
    }
    for (row_positions in ranges) {
      transformed_chunk <- tryCatch(
        evaluator(lapply(positions, function(position) .subset2(result, position))),
        openwrangler_r_frame_error = function(error) stop(error),
        error = function(error) abort("invalid-view-query", "the by-example program could not be evaluated")
      )
      if (
        is.null(transformed_chunk) ||
          is.data.frame(transformed_chunk) ||
          is.list(transformed_chunk) ||
          is.matrix(transformed_chunk) ||
          !is.atomic(transformed_chunk) ||
          storage_length(transformed_chunk) != length(row_positions) ||
          is.raw(transformed_chunk) ||
          is.complex(transformed_chunk) ||
          !output_matches_kind(transformed_chunk)
      ) {
        abort("invalid-view-query", "the by-example program returned an invalid R column")
      }
      chunk_attributes <- attributes(transformed_chunk)
      chunk_names <- plain_metadata_storage(chunk_attributes$names)
      if (!is.null(chunk_attributes)) chunk_attributes$names <- NULL
      if (!output_attributes_are_bounded(chunk_attributes %||% list())) {
        abort("invalid-view-query", "the by-example program returned unsupported R column attributes")
      }
      if (
        is.null(transformed_attributes) &&
          result_kind %in% c("factor", "integer64", "date", "datetime", "difftime")
      ) {
        output_class <- charge_metadata_text(
          attr(transformed_chunk, "class", exact = TRUE),
          "byExample output class",
          maximum_name_bytes
        )
        if (!identical(output_class, class(transformed_chunk))) {
          abort("invalid-view-query", "the by-example program returned invalid class metadata")
        }
      }
      if (identical(result_kind, "factor")) {
        raw_factor_levels <- attr(transformed_chunk, "levels", exact = TRUE)
        factor_levels <- plain_metadata_storage(raw_factor_levels)
        factor_codes <- unclass(transformed_chunk)
        if (
          !is.integer(factor_codes) ||
            any(!is.na(factor_codes) & (factor_codes < 1L | factor_codes > length(factor_levels)))
        ) {
          abort("invalid-view-query", "the by-example program returned invalid factor codes")
        }
        if (is.null(transformed_attributes)) {
          factor_levels <- charge_metadata_text(
            raw_factor_levels,
            "byExample factor levels",
            maximum_text_bytes,
            allow_asis = TRUE
          )
          if (
            !is.character(factor_levels) || anyNA(factor_levels) ||
              anyDuplicated(factor_levels) || length(factor_levels) > maximum_factor_levels
          ) {
            abort("invalid-view-query", "the by-example program returned invalid factor levels")
          }
        }
      }
      if (is.null(transformed_attributes) && identical(result_kind, "datetime")) {
        raw_timezone <- attr(transformed_chunk, "tzone", exact = TRUE)
        if (!is.null(raw_timezone)) {
          timezone <- charge_metadata_text(
            raw_timezone,
            "byExample datetime timezone",
            maximum_name_bytes,
            allow_asis = TRUE
          )
          if (storage_length(timezone) != 1L) {
            abort("invalid-view-query", "the by-example program returned an invalid datetime timezone")
          }
        }
      }
      if (is.null(transformed_attributes) && identical(result_kind, "difftime")) {
        units <- charge_metadata_text(
          attr(transformed_chunk, "units", exact = TRUE),
          "byExample difftime units",
          maximum_name_bytes,
          allow_asis = TRUE
        )
        if (
          storage_length(units) != 1L ||
            !units[[1L]] %in% c("secs", "mins", "hours", "days", "weeks")
        ) {
          abort("invalid-view-query", "the by-example program returned invalid difftime units")
        }
      }
      if (is.null(transformed_attributes)) {
        transformed_attributes <- chunk_attributes %||% list()
        output_has_names <- !is.null(chunk_names)
        if (isTRUE(output_has_names)) transformed_names <- rep.int(NA_character_, row_count)
      } else if (
        !identical(transformed_attributes, chunk_attributes %||% list()) ||
          !identical(output_has_names, !is.null(chunk_names))
      ) {
        abort("invalid-view-query", "the by-example program returned inconsistent chunk attributes")
      }
      if (isTRUE(output_has_names)) {
        if (!is.character(chunk_names) || length(chunk_names) != length(row_positions)) {
          abort("invalid-view-query", "the by-example program returned invalid output names")
        }
        transformed_names[row_positions] <- bounded_utf8_column(chunk_names, function(item, index) {
          bounded_utf8(item, sprintf("byExample output name row %d", row_positions[[index]]), maximum_text_bytes)
        })
      }
      if (identical(result_kind, "character")) {
        transformed_chunk <- bounded_utf8_column(transformed_chunk, function(item, index) {
          bounded_utf8(item, sprintf("byExample output row %d", row_positions[[index]]), maximum_text_bytes)
        })
      }
      transformed_storage[row_positions] <- unclass(transformed_chunk)
    }
    transformed <- if (clock_result) clock_output else transformed_storage
    final_attributes <- transformed_attributes %||% list()
    if (isTRUE(output_has_names)) final_attributes$names <- transformed_names
    if (length(final_attributes) > 0L) attributes(transformed) <- final_attributes

    transformed_names <- if (clock_result) NULL else attr(transformed, "names", exact = TRUE)
    if (!identical(library, "base")) {
      result <- library_assign(result, column_count + 1L, list(transformed), c(names(result), new_name), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = transformed)
      result <- repair_data_table_self_reference(result)
      for (position in seq_len(column_count)) {
        if (!is.null(source_element_names[[position]])) {
          data.table::setattr(.subset2(result, position), "names", source_element_names[[position]])
        }
      }
      if (!is.null(transformed_names)) {
        data.table::setattr(.subset2(result, column_count + 1L), "names", transformed_names)
      }
    } else {
      result_classes <- class(result)
      class(result) <- NULL
      result[[storage_length(result) + 1L]] <- transformed
      attr(result, "names") <- c(source_names, new_name)
      if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
      class(result) <- result_classes
    }

    appended <- inspect_frame(
      result,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    retained_schema <- plain_metadata_storage(appended$descriptor$schema)[seq_len(column_count)]
    if (
      !identical(appended$flavor, inspected$flavor) ||
        appended$descriptor$shape$rows != row_count ||
        appended$descriptor$shape$columns != column_count + 1L ||
        !identical(retained_schema, source_schema) ||
        !identical(
          plain_metadata_storage(appended$descriptor$frameSemantics$classes),
          plain_metadata_storage(inspected$descriptor$frameSemantics$classes)
        ) ||
        !identical(
          appended$descriptor$frameSemantics$rowNames,
          inspected$descriptor$frameSemantics$rowNames
        ) ||
        !identical(
          plain_metadata_storage(appended$descriptor$frameSemantics$keyColumnIds),
          plain_metadata_storage(inspected$descriptor$frameSemantics$keyColumnIds)
        )
    ) {
      abort("internal-error", "the by-example transform changed retained R frame semantics")
    }
    result
  }

  categorical_result_guard <- new.env(parent = emptyenv())
  lockEnvironment(categorical_result_guard, bindings = TRUE)

  categorical_source_signature <- function(descriptor) {
    schema <- plain_metadata_storage(descriptor$schema)
    schema_ids <- vapply(schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    key_ids <- plain_metadata_storage(descriptor$frameSemantics$keyColumnIds)
    key_positions <- match(key_ids, schema_ids)
    if (anyNA(key_positions)) {
      abort("internal-error", "an R categorical source has invalid data.table key metadata")
    }
    frame_classes <- unclass(descriptor$frameSemantics$classes)
    attributes(frame_classes) <- NULL
    list(
      dataframeFlavor = descriptor$dataframeFlavor,
      shape = descriptor$shape,
      frameClasses = frame_classes,
      rowNames = descriptor$frameSemantics$rowNames,
      keyPositions = as.integer(key_positions),
      columns = lapply(schema, function(column) {
        list(
          name = column$name,
          rawType = column$rawType,
          type = column$type,
          semantics = column$semantics
        )
      })
    )
  }

  new_categorical_result <- function(
    value,
    source_positions,
    categorical_positions,
    generated_names,
    source_descriptor
  ) {
    result <- new.env(parent = emptyenv())
    result$value <- value
    result$sourcePositions <- as.integer(source_positions)
    result$categoricalPositions <- as.integer(categorical_positions)
    result$generatedNames <- unname(generated_names)
    result$sourceSignature <- categorical_source_signature(source_descriptor)
    result$guard <- categorical_result_guard
    class(result) <- "openwrangler_r_categorical_result"
    lockEnvironment(result, bindings = TRUE)
    result
  }

  plain_atomic_storage <- function(value) {
    result <- unclass(value)
    attributes(result) <- NULL
    result
  }

  categorical_utf8_order <- function(values) {
    if (length(values) == 0L) return(integer())
    keys <- vapply(values, function(value) {
      paste(sprintf("%02x", as.integer(charToRaw(value))), collapse = "")
    }, character(1L), USE.NAMES = FALSE)
    base::order(keys, seq_along(keys), method = "radix")
  }

  validate_categorical_flags <- function(drop_original, operation) {
    if (!is.logical(drop_original) || length(drop_original) != 1L || is.na(drop_original)) {
      abort("invalid-view-query", sprintf("%s.dropOriginal must be TRUE or FALSE", operation))
    }
    drop_original
  }

  resolve_categorical_columns_at <- function(value, positions, expected_names, operation) {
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
        length(positions) == 0L ||
        any(positions < 1L) ||
        any(positions > column_count) ||
        anyDuplicated(positions)
    ) {
      abort("stale-column", sprintf("the %s column positions no longer match the R dataframe", operation))
    }
    positions <- as.integer(positions)
    if (!is.character(expected_names) || anyNA(expected_names) || length(expected_names) != length(positions)) {
      abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
    }
    expected_names <- vapply(seq_along(expected_names), function(index) {
      bounded_utf8(.subset2(expected_names, index), sprintf("old_names[[%d]]", index), maximum_name_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (!identical(attr(value, "names", exact = TRUE)[positions], expected_names)) {
      abort("stale-column", sprintf("the %s column names no longer match the R dataframe", operation))
    }
    if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    list(inspected = inspected, positions = positions, names = expected_names)
  }

  one_hot_domain <- function(column, semantics, label) {
    kind <- semantics$kind
    value_count <- storage_length(column)
    if (identical(kind, "integer64")) {
      missing <- integer64_missing_mask(column, ensure_integer64_bindings())
      storage <- integer64_as_character(column)
      attributes(storage) <- NULL
      categories <- base::unique.default(.subset(storage, which(!missing)))
      codes <- match(storage, categories, nomatch = 0L)
      codes[missing] <- 0L
      return(list(codes = codes, categories = categories, labels = categories))
    }

    if (identical(kind, "character")) {
      storage <- bounded_utf8_column(plain_atomic_storage(column), function(item, index) {
        bounded_utf8(item, indexed_value_label(label, index, value_count))
      })
      missing <- is.na(storage)
      categories <- base::unique.default(.subset(storage, which(!missing)))
      labels <- categories
    } else if (identical(kind, "factor")) {
      storage <- plain_atomic_storage(column)
      missing <- is.na(storage)
      categories <- base::unique.default(.subset(storage, which(!missing)))
      source_levels <- plain_metadata_storage(attr(column, "levels", exact = TRUE))
      labels <- vapply(seq_along(categories), function(index) {
        bounded_utf8(
          .subset2(source_levels, categories[[index]]),
          sprintf("%s level %d", label, categories[[index]])
        )
      }, character(1L), USE.NAMES = FALSE)
    } else {
      storage <- plain_atomic_storage(column)
      if (kind %in% c("date", "datetime", "difftime")) {
        nan <- is.nan(storage)
        if (any(nan)) {
          abort("unsupported-cell", sprintf("%s contains a classed NaN", label))
        }
        missing <- is.na(storage)
        invalid <- which(!missing & !is.finite(storage))
        if (length(invalid) != 0L) {
          abort("unsupported-cell", sprintf("%s[%d] is not finite", label, invalid[[1L]]))
        }
        if (identical(kind, "date")) {
          fractional <- which(!missing & storage != floor(storage))
          if (length(fractional) != 0L) {
            abort("unsupported-cell", sprintf("%s[%d] is a fractional Date", label, fractional[[1L]]))
          }
        }
      } else {
        missing <- is.na(storage)
      }
      categories <- base::unique.default(.subset(storage, which(!missing)))
      labels <- switch(
        kind,
        logical = ifelse(categories, "TRUE", "FALSE"),
        integer = sprintf("%d", categories),
        double = vapply(categories, category_double_label, character(1L), USE.NAMES = FALSE),
        date = display_date_values(structure(categories, class = "Date"), label),
        datetime = {
          datetime_values <- categories
          attributes(datetime_values) <- if (is.null(semantics$timezone)) {
            list(class = c("POSIXct", "POSIXt"))
          } else {
            list(class = c("POSIXct", "POSIXt"), tzone = semantics$timezone)
          }
          display_datetime_values(datetime_values, semantics$timezone, label, stable_category_labels = TRUE)
        },
        difftime = display_difftime_values(categories, semantics$units, label),
        abort("internal-error", "oneHotEncode received an unsupported R scalar kind")
      )
    }

    labels <- vapply(seq_along(labels), function(index) {
      bounded_utf8(labels[[index]], sprintf("%s category %d", label, index))
    }, character(1L), USE.NAMES = FALSE)
    keep <- labels != ""
    categories <- .subset(categories, which(keep))
    # Each row's position among the kept categories, or 0, so each indicator compares integers instead of values.
    codes <- match(storage, categories, nomatch = 0L)
    codes[missing] <- 0L
    list(codes = codes, categories = categories, labels = .subset(labels, which(keep)))
  }

  one_hot_indicator <- function(domain, category_index) {
    as.integer(domain$codes == category_index)
  }

  categorical_text_storage <- function(column, semantics, label) {
    value_count <- storage_length(column)
    if (identical(semantics$kind, "character")) {
      return(bounded_utf8_column(plain_atomic_storage(column), function(item, index) {
        bounded_utf8(item, indexed_value_label(label, index, value_count))
      }))
    }
    if (!identical(semantics$kind, "factor")) {
      abort("invalid-view-query", "multiLabelBinarize requires a character or factor column")
    }
    codes <- plain_atomic_storage(column)
    source_levels <- plain_metadata_storage(attr(column, "levels", exact = TRUE))
    levels <- vapply(seq_len(storage_length(source_levels)), function(index) {
      bounded_utf8(.subset2(source_levels, index), sprintf("%s level %d", label, index))
    }, character(1L), USE.NAMES = FALSE)
    result <- rep.int(NA_character_, value_count)
    present <- which(!is.na(codes))
    if (length(present) != 0L) result[present] <- levels[codes[present]]
    result
  }

  validate_generated_categorical_names <- function(generated_names, retained_names, operation, budget) {
    generated_names <- vapply(seq_along(generated_names), function(index) {
      name <- bounded_utf8(
        generated_names[[index]],
        sprintf("%s generated column %d", operation, index),
        maximum_name_bytes
      )
      spend_payload_budget(budget, column_fixed_bytes, sprintf("%s generated column %d", operation, index))
      spend_json_string(budget, name, sprintf("%s generated column %d", operation, index))
      name
    }, character(1L), USE.NAMES = FALSE)
    if (any(generated_names == "")) {
      abort("invalid-column-name", sprintf("%s would create an empty column name", operation))
    }
    if (any(vapply(generated_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort(
        "reserved-column-name",
        sprintf("%s would create Open Wrangler's reserved private row-identity column", operation)
      )
    }
    collisions <- base::unique.default(c(
      generated_names[base::duplicated.default(generated_names)],
      generated_names[generated_names %in% retained_names]
    ))
    if (length(collisions) != 0L) {
      collisions <- collisions[categorical_utf8_order(collisions)]
      abort(
        "column-name-collision",
        sprintf("%s would create duplicate column names: %s", operation, paste(collisions, collapse = ", "))
      )
    }
    generated_names
  }

  assemble_categorical_frame <- function(
    value,
    inspected,
    retained_positions,
    generated_names,
    generated_columns,
    library = "base"
  ) {
    generated_count <- length(generated_names)
    if (generated_count != length(generated_columns)) {
      abort("internal-error", "an R categorical operation produced inconsistent generated columns")
    }
    if (generated_count == 0L) {
      abort("invalid-view-query", "an R categorical encoder must produce at least one indicator column")
    }
    result_names <- c(
      .subset(attr(value, "names", exact = TRUE), retained_positions),
      generated_names
    )
    if (!identical(library, "base")) {
      result <- structural_snapshot(value, inspected$flavor, library)
      source_count <- storage_length(result)
      generated_positions <- source_count + seq_along(generated_columns)
      result <- library_assign(result, generated_positions, generated_columns, c(names(result), generated_names), library)
      return(library_columns(result, c(retained_positions, generated_positions), library))
    }
    if (identical(inspected$flavor, "r.data.table")) {
      result <- isolated_snapshot(value, inspected$flavor)
      result_row_names <- .row_names_info(result, type = 0L)
      dropped <- without_values(seq_len(inspected$descriptor$shape$columns), retained_positions)
      if (length(dropped) != 0L) data.table::set(result, j = dropped, value = NULL)
      result_classes <- class(result)
      class(result) <- NULL
      retained_names <- attr(result, "names", exact = TRUE)
      for (index in seq_along(generated_names)) {
        result[[storage_length(result) + 1L]] <- generated_columns[[index]]
      }
      attr(result, "names") <- c(retained_names, generated_names)
      attr(result, "row.names") <- result_row_names
      class(result) <- result_classes
      if (!identical(attr(result, "names", exact = TRUE), result_names)) {
        abort("internal-error", "an R data.table categorical operation changed output order")
      }
      source_keys <- data_table_key_names(value)
      retained_names <- .subset(attr(value, "names", exact = TRUE), retained_positions)
      retained_key_count <- 0L
      for (key in source_keys) {
        if (!key %in% retained_names) break
        retained_key_count <- retained_key_count + 1L
      }
      expected_keys <- if (retained_key_count == 0L) {
        character()
      } else {
        .subset(source_keys, seq_len(retained_key_count))
      }
      data.table::setattr(result, "sorted", if (retained_key_count == 0L) NULL else expected_keys)
      result <- repair_data_table_self_reference(result)
      if (!identical(data_table_key_names(result), expected_keys)) {
        abort("internal-error", "an R categorical operation changed a retained data.table key")
      }
      return(result)
    }

    snapshot <- structural_snapshot(value, inspected$flavor, library)
    retained_columns <- lapply(retained_positions, function(position) .subset2(snapshot, position))
    result <- c(retained_columns, generated_columns)
    attr(result, "names") <- result_names
    attr(result, "row.names") <- attr(snapshot, "row.names", exact = TRUE)
    attr(result, "class") <- class(snapshot)
    result
  }

  build_categorical_result <- function(
    value,
    inspected,
    selected_positions,
    generated_source_positions,
    generated_names,
    generated_columns,
    drop_original,
    library = "base"
  ) {
    retained_positions <- if (drop_original) {
      without_values(seq_len(inspected$descriptor$shape$columns), selected_positions)
    } else {
      seq_len(inspected$descriptor$shape$columns)
    }
    result_value <- assemble_categorical_frame(
      value,
      inspected,
      retained_positions,
      generated_names,
      generated_columns,
      library
    )
    categorical_positions <- if (length(generated_names) == 0L) {
      integer()
    } else {
      seq.int(length(retained_positions) + 1L, length(retained_positions) + length(generated_names))
    }
    new_categorical_result(
      result_value,
      c(retained_positions, generated_source_positions),
      categorical_positions,
      generated_names,
      inspected$descriptor
    )
  }

  one_hot_encode_columns_at <- function(
    value,
    positions,
    old_names,
    prefix_separator = "_",
    drop_original = TRUE,
    library = "base"
  ) {
    resolved <- resolve_categorical_columns_at(value, positions, old_names, "oneHotEncode")
    positions <- resolved$positions
    old_names <- resolved$names
    inspected <- resolved$inspected
    prefix_separator <- bounded_utf8(prefix_separator, "prefix_separator")
    drop_original <- validate_categorical_flags(drop_original, "oneHotEncode")
    retained_count <- inspected$descriptor$shape$columns - if (drop_original) length(positions) else 0L
    maximum_generated <- maximum_columns - retained_count
    domains <- lapply(seq_along(positions), function(index) {
      position <- positions[[index]]
      one_hot_domain(
        .subset2(value, position),
        .subset2(inspected$descriptor$schema, position)$semantics,
        sprintf("oneHotEncode column %d", position)
      )
    })
    generated <- list()
    for (source_index in seq_along(domains)) {
      domain <- domains[[source_index]]
      for (category_index in seq_along(domain$categories)) {
        if (length(generated) >= maximum_generated) {
          abort(
            "operation-output-too-large",
            sprintf(
              paste(
                "One-hot encoding would give the result more than %s columns, the most every engine supports.",
                "Choose columns with fewer distinct values."
              ),
              format(maximum_columns, big.mark = ",")
            )
          )
        }
        generated[[length(generated) + 1L]] <- list(
          sourceIndex = source_index,
          categoryIndex = category_index,
          sourcePosition = positions[[source_index]],
          name = paste0(old_names[[source_index]], prefix_separator, domain$labels[[category_index]])
        )
      }
    }
    generated_names <- vapply(generated, `[[`, character(1L), "name", USE.NAMES = FALSE)
    retained_positions <- if (drop_original) without_values(seq_len(inspected$descriptor$shape$columns), positions) else {
      seq_len(inspected$descriptor$shape$columns)
    }
    metadata_budget <- new_payload_budget()
    generated_names <- validate_generated_categorical_names(
      generated_names,
      .subset(attr(value, "names", exact = TRUE), retained_positions),
      "One-hot encoding",
      metadata_budget
    )
    if (length(generated) != 0L) {
      generated_order <- categorical_utf8_order(generated_names)
      generated <- generated[generated_order]
      generated_names <- generated_names[generated_order]
    }
    generated_columns <- lapply(generated, function(item) {
      one_hot_indicator(domains[[item$sourceIndex]], item$categoryIndex)
    })
    build_categorical_result(
      value,
      inspected,
      positions,
      vapply(generated, `[[`, integer(1L), "sourcePosition", USE.NAMES = FALSE),
      generated_names,
      generated_columns,
      drop_original,
      library
    )
  }

  multi_label_binarize_column_at <- function(
    value,
    position,
    old_name,
    delimiter,
    prefix = NULL,
    drop_original = FALSE,
    library = "base"
  ) {
    resolved <- resolve_categorical_columns_at(value, position, old_name, "multiLabelBinarize")
    position <- resolved$positions[[1L]]
    old_name <- resolved$names[[1L]]
    inspected <- resolved$inspected
    semantics <- .subset2(inspected$descriptor$schema, position)$semantics
    if (!semantics$kind %in% c("character", "factor")) {
      abort("invalid-view-query", "multiLabelBinarize requires a character or factor column")
    }
    delimiter <- bounded_utf8(delimiter, "delimiter")
    if (identical(delimiter, "")) {
      abort("invalid-view-query", "multiLabelBinarize.delimiter must be a non-empty string")
    }
    if (is.null(prefix)) {
      prefix <- paste0(old_name, "_")
    } else {
      prefix <- bounded_utf8(prefix, "prefix")
    }
    drop_original <- validate_categorical_flags(drop_original, "multiLabelBinarize")
    source_values <- categorical_text_storage(
      .subset2(value, position),
      semantics,
      sprintf("multiLabelBinarize column %d", position)
    )
    # Each distinct value is tokenized once at its first row, which keeps the label order and failing rows.
    distinct <- distinct_text_rows(source_values)
    tokens_by_value <- vector("list", length(distinct$first_rows))
    labels <- character()
    retained_count <- inspected$descriptor$shape$columns - if (drop_original) 1L else 0L
    maximum_generated <- maximum_columns - retained_count
    for (value_index in seq_along(distinct$first_rows)) {
      row_index <- distinct$first_rows[[value_index]]
      source <- source_values[[row_index]]
      if (is.na(source) || identical(source, "")) next
      parts <- base::strsplit(source, delimiter, fixed = TRUE, useBytes = FALSE)[[1L]]
      if (length(parts) == 0L) next
      parts <- parts[parts != ""]
      if (length(parts) == 0L) next
      parts <- base::unique.default(parts)
      for (part_index in seq_along(parts)) {
        parts[[part_index]] <- bounded_utf8(
          parts[[part_index]],
          sprintf("multiLabelBinarize row %d token %d", row_index, part_index)
        )
      }
      tokens_by_value[[value_index]] <- parts
      unseen <- parts[is.na(match(parts, labels))]
      if (length(unseen) != 0L) labels <- c(labels, unseen)
      if (length(labels) > maximum_generated) {
        abort(
          "operation-output-too-large",
          sprintf(
            paste(
              "Multi-label binarization would give the result more than %s columns, the most every engine supports.",
              "Choose a column or delimiter with fewer distinct labels."
            ),
            format(maximum_columns, big.mark = ",")
          )
        )
      }
    }
    generated_names <- if (length(labels) == 0L) character() else paste0(prefix, labels)
    retained_positions <- if (drop_original) {
      without_values(seq_len(inspected$descriptor$shape$columns), position)
    } else {
      seq_len(inspected$descriptor$shape$columns)
    }
    metadata_budget <- new_payload_budget()
    generated_names <- validate_generated_categorical_names(
      generated_names,
      .subset(attr(value, "names", exact = TRUE), retained_positions),
      "Multi-label binarization",
      metadata_budget
    )
    if (length(labels) != 0L) {
      generated_order <- categorical_utf8_order(generated_names)
      labels <- labels[generated_order]
      generated_names <- generated_names[generated_order]
    }
    token_values <- rep.int(seq_along(tokens_by_value), lengths(tokens_by_value))
    token_labels <- match(unlist(tokens_by_value, use.names = FALSE), labels)
    label_counts <- tabulate(token_labels, nbins = length(labels))
    label_offsets <- cumsum(label_counts) - label_counts
    values_by_label <- token_values[order(token_labels)]
    generated_columns <- lapply(seq_along(labels), function(label_index) {
      indicator <- integer(length(tokens_by_value))
      indicator[values_by_label[label_offsets[[label_index]] + seq_len(label_counts[[label_index]])]] <- 1L
      indicator[distinct$keys]
    })
    build_categorical_result(
      value,
      inspected,
      position,
      rep.int(position, length(labels)),
      generated_names,
      generated_columns,
      drop_original,
      library
    )
  }

  formula_column_at <- function(
    value,
    left_position,
    left_name,
    operator,
    new_name,
    right_position = NULL,
    right_name = NULL,
    right_value = NULL,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    left_position <- whole_number(left_position, "left column position", column_count)
    if (left_position < 1L || left_position > column_count) {
      abort("stale-column", "the formula left-column position no longer matches the R dataframe")
    }
    left_position <- as.integer(left_position)
    left_name <- bounded_utf8(left_name, "left_name", maximum_name_bytes)
    left_column <- inspected$descriptor$schema[[left_position]]
    if (!identical(left_column$name, left_name)) {
      abort("stale-column", "the formula left-column name no longer matches the R dataframe")
    }
    if (is_private_column_name(left_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!left_column$semantics$kind %in% c("integer", "double", "integer64")) {
      abort("invalid-view-query", "formula requires numeric R columns")
    }

    operator <- bounded_utf8(operator, "operator", maximum_name_bytes)
    if (!operator %in% c("add", "subtract", "multiply", "divide", "modulo", "power")) {
      abort("invalid-view-query", "formula.operator is not supported")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, "")) {
      abort("invalid-column-name", "new_name must not be empty")
    }
    if (is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (any(attr(value, "names", exact = TRUE) == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (column_count >= maximum_columns) {
      abort("invalid-view-query", "formula exceeds the supported R column limit")
    }

    has_right_column <- !is.null(right_position) || !is.null(right_name)
    has_right_value <- !is.null(right_value)
    if (has_right_column == has_right_value) {
      abort("invalid-view-query", "formula requires exactly one of a right column or numeric value")
    }

    right_column <- NULL
    if (has_right_column) {
      if (is.null(right_position) || is.null(right_name)) {
        abort("invalid-view-query", "formula right-column position and name must be provided together")
      }
      right_position <- whole_number(right_position, "right column position", column_count)
      if (right_position < 1L || right_position > column_count) {
        abort("stale-column", "the formula right-column position no longer matches the R dataframe")
      }
      right_position <- as.integer(right_position)
      right_name <- bounded_utf8(right_name, "right_name", maximum_name_bytes)
      right_column <- inspected$descriptor$schema[[right_position]]
      if (!identical(right_column$name, right_name)) {
        abort("stale-column", "the formula right-column name no longer matches the R dataframe")
      }
      if (is_private_column_name(right_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!right_column$semantics$kind %in% c("integer", "double", "integer64")) {
        abort("invalid-view-query", "formula requires numeric R columns")
      }
    } else if (
      !is.numeric(right_value) ||
        is.object(right_value) ||
        length(right_value) != 1L ||
        is.na(right_value) ||
        !is.finite(right_value)
    ) {
      abort("invalid-view-query", "formula numeric value must be one finite scalar")
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    left_values <- result[[left_position]]
    right_values <- if (has_right_column) result[[right_position]] else right_value
    left_length <- storage_length(left_values)
    left_nan <- if (inherits(left_values, "integer64")) rep.int(FALSE, left_length) else is.nan(left_values)
    left_infinite <- if (inherits(left_values, "integer64")) {
      rep.int(FALSE, left_length)
    } else {
      is.infinite(left_values)
    }
    integer64_bindings <- if (identical(left_column$semantics$kind, "integer64") ||
      (!is.null(right_column) && identical(right_column$semantics$kind, "integer64"))) {
      ensure_integer64_bindings()
    } else {
      NULL
    }
    left_missing <- if (inherits(left_values, "integer64")) {
      integer64_missing_mask(left_values, integer64_bindings)
    } else {
      is.na(left_values) & !left_nan
    }
    right_nan <- if (!has_right_column || inherits(right_values, "integer64")) {
      rep.int(FALSE, left_length)
    } else {
      is.nan(right_values)
    }
    right_infinite <- if (!has_right_column || inherits(right_values, "integer64")) {
      rep.int(FALSE, left_length)
    } else {
      is.infinite(right_values)
    }
    right_missing <- if (has_right_column) {
      if (inherits(right_values, "integer64")) {
        integer64_missing_mask(right_values, integer64_bindings)
      } else {
        is.na(right_values) & !right_nan
      }
    } else {
      rep.int(FALSE, left_length)
    }
    left_kind <- left_column$semantics$kind
    right_kind <- if (has_right_column) {
      right_column$semantics$kind
    } else if (is.integer(right_value)) {
      "integer"
    } else {
      "double"
    }
    has_integer64 <- identical(left_kind, "integer64") || identical(right_kind, "integer64")
    has_double <- identical(left_kind, "double") || identical(right_kind, "double")
    force_double <- operator %in% c("divide", "power") || (has_integer64 && has_double)
    if (force_double) {
      if (identical(left_kind, "integer64")) {
        left_values <- suppressWarnings(integer64_as_double(left_values, integer64_bindings))
      }
      if (identical(right_kind, "integer64")) {
        right_values <- suppressWarnings(integer64_as_double(right_values, integer64_bindings))
      }
    }

    transformed <- tryCatch(
      withCallingHandlers(
        if (has_integer64 && !force_double) {
          integer64_binary(operator, left_values, right_values, integer64_bindings)
        } else switch(
          operator,
          add = left_values + right_values,
          subtract = left_values - right_values,
          multiply = left_values * right_values,
          divide = left_values / right_values,
          modulo = left_values %% right_values,
          power = left_values ^ right_values
        ),
        warning = function(warning) invokeRestart("muffleWarning")
      ),
      error = function(error) {
        abort("invalid-view-query", "formula could not apply the requested numeric operation")
      }
    )
    input_missing <- left_missing | right_missing
    if (any(input_missing)) {
      if (inherits(transformed, "integer64")) {
        transformed <- integer64_force_missing(transformed, input_missing, integer64_bindings)
      } else if (is.integer(transformed)) {
        transformed[input_missing] <- NA_integer_
      } else {
        transformed[input_missing] <- NA_real_
      }
    }
    if (
      storage_length(transformed) != inspected$descriptor$shape$rows ||
        !(is.integer(transformed) || is.double(transformed) || inherits(transformed, "integer64"))
    ) {
      abort("internal-error", "formula returned an invalid R numeric result")
    }
    output_nan <- if (inherits(transformed, "integer64")) {
      rep.int(FALSE, storage_length(transformed))
    } else {
      is.nan(transformed)
    }
    output_infinite <- if (inherits(transformed, "integer64")) {
      rep.int(FALSE, storage_length(transformed))
    } else {
      is.infinite(transformed)
    }
    output_missing <- if (inherits(transformed, "integer64")) {
      integer64_missing_mask(transformed, integer64_bindings)
    } else {
      is.na(transformed) & !output_nan
    }
    if (
      any(output_nan & !(left_nan | right_nan)) ||
        any(output_infinite & !(left_infinite | right_infinite)) ||
        any(output_missing & !(left_missing | right_missing))
    ) {
      abort("operation-output-too-large", "formula produced a non-finite or overflowing numeric result")
    }

    transformed_names <- attr(transformed, "names", exact = TRUE)
    if (!identical(library, "base")) {
      result <- library_assign(result, column_count + 1L, list(transformed), c(names(result), new_name), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      result_classes <- class(result)
      class(result) <- NULL
      result_names <- attr(result, "names", exact = TRUE)
      result[[storage_length(result) + 1L]] <- transformed
      attr(result, "names") <- c(result_names, new_name)
      if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
      class(result) <- result_classes
      result <- repair_data_table_self_reference(result)
    } else {
      result_classes <- class(result)
      class(result) <- NULL
      original_names <- attr(result, "names", exact = TRUE)
      result[[storage_length(result) + 1L]] <- transformed
      attr(result, "names") <- c(original_names, new_name)
      if (!is.null(transformed_names)) attr(result[[storage_length(result)]], "names") <- transformed_names
      class(result) <- result_classes
    }
    result
  }

  text_length_column_at <- function(value, position, old_name, new_name, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the text length column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the text length column name no longer matches the R dataframe")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, "")) {
      abort("invalid-column-name", "new_name must not be empty")
    }
    if (is_private_column_name(old_name) || is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!source_column$semantics$kind %in% c("character", "factor")) {
      abort("invalid-view-query", "textLength requires a character or factor column")
    }
    if (any(names(value) == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (column_count >= maximum_columns) {
      abort("invalid-view-query", "textLength exceeds the supported R column limit")
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    lengths <- nchar(
      as.character(result[[position]]),
      type = "chars",
      allowNA = FALSE,
      keepNA = TRUE
    )
    if (!identical(library, "base")) {
      result <- library_assign(result, column_count + 1L, list(lengths), c(names(result), new_name), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = lengths)
    } else {
      original_names <- names(result)
      result[[length(result) + 1L]] <- lengths
      names(result) <- c(original_names, new_name)
    }
    result
  }

  case_text_values <- function(values, operation) {
    transform <- switch(
      operation,
      lowerText = base::tolower,
      upperText = base::toupper,
      abort("internal-error", "the R case transform is unsupported")
    )
    operation_name <- if (identical(operation, "lowerText")) "Lowercase" else "Uppercase"
    # Each distinct value is converted once, in first-row order, so failures still name the earliest row.
    first_rows <- which(!duplicated.default(values))
    distinct <- values[first_rows]
    transformed <- rep(NA_character_, length(distinct))
    start <- 1
    while (start <= length(distinct)) {
      count <- min(maximum_operation_output_chunk_rows, length(distinct) - start + 1L)
      selected <- seq.int(start, length.out = count)
      present <- selected[!is.na(distinct[selected])]
      if (length(present) > 0L) {
        converted <- tryCatch({
          normalized <- profile_text_values(distinct[present], first_rows[present], paste0(operation, " value"))
          output <- transform(normalized)
          if (anyNA(output)) NULL else profile_text_values(output, first_rows[present])
        }, openwrangler_r_frame_error = function(error) {
          if (error$code %in% c("invalid-text", "text-too-large")) NULL else stop(error)
        })
        if (is.null(converted)) {
          # Replay this batch in row order: an earlier output failure precedes a later input failure.
          converted <- vapply(present, function(index) {
            text <- bounded_utf8(distinct[[index]], sprintf("%s value %d", operation, first_rows[[index]]))
            bounded_operation_output(transform(text), operation_name)
          }, character(1L), USE.NAMES = FALSE)
        }
        transformed[present] <- converted
      }
      start <- start + count
    }
    transformed[match(values, distinct)]
  }

  # Text transforms depend only on the value, so each distinct value is evaluated once, at its first row. Evaluating
  # in first-row order reports the same failing row as a row-by-row pass.
  distinct_text_rows <- function(values) {
    first_rows <- which(!duplicated.default(values))
    list(first_rows = first_rows, keys = match(values, values[first_rows]))
  }

  map_distinct_text <- function(distinct, evaluate) {
    vapply(distinct$first_rows, evaluate, character(1L), USE.NAMES = FALSE)[distinct$keys]
  }

  transform_text_column_at <- function(value, position, old_name, new_name, operation, transform, library = "base") {
    operation_name <- switch(
      operation,
      lowerText = "Lowercase",
      upperText = "Uppercase",
      capitalizeText = "Capitalize",
      stripText = "Strip text",
      splitText = "Split text",
      findReplace = "Find and Replace",
      abort("internal-error", "the R text transform is unsupported")
    )
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", sprintf("the %s column position no longer matches the R dataframe", operation))
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", sprintf("the %s column name no longer matches the R dataframe", operation))
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!source_column$semantics$kind %in% c("character", "factor")) {
      abort("invalid-view-query", sprintf("%s requires a character or factor column", operation))
    }

    in_place <- is.null(new_name)
    if (!in_place) {
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) {
        abort("invalid-column-name", "new_name must not be empty")
      }
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      in_place <- identical(new_name, old_name)
    }
    if (!in_place && any(attr(value, "names", exact = TRUE) == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (!in_place && column_count >= maximum_columns) {
      abort("invalid-view-query", sprintf("%s exceeds the supported R column limit", operation))
    }
    result <- structural_snapshot(value, inspected$flavor, library)
    source_values <- as.character(result[[position]])
    transformed <- if (operation %in% c("lowerText", "upperText")) {
      case_text_values(source_values, operation)
    } else {
      map_distinct_text(distinct_text_rows(source_values), function(index) {
        if (is.na(source_values[[index]])) return(NA_character_)
        source_value <- bounded_utf8(source_values[[index]], sprintf("%s value %d", operation, index))
        output <- transform(source_value)
        if (
          identical(operation, "splitText") &&
            is.character(output) &&
            length(output) == 1L &&
            is.na(output)
        ) {
          return(NA_character_)
        }
        bounded_operation_output(output, operation_name)
      })
    }
    if (!identical(library, "base")) {
      result <- library_assign(result, if (in_place) position else column_count + 1L, list(transformed),
        if (in_place) names(result) else c(names(result), new_name), library)
    } else if (in_place) {
      if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = transformed)
      } else {
        result[[position]] <- transformed
      }
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = transformed)
    } else {
      original_names <- names(result)
      result[[length(result) + 1L]] <- transformed
      names(result) <- c(original_names, new_name)
    }
    result
  }

  lower_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_text_column_at(value, position, old_name, new_name, "lowerText", tolower, library)
  }

  upper_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_text_column_at(value, position, old_name, new_name, "upperText", toupper, library)
  }

  capitalize_text_value <- function(value) {
    characters <- strsplit(value, "", fixed = TRUE)[[1L]]
    if (length(characters) == 0L) return("")
    paste0(
      toupper(characters[[1L]]),
      if (length(characters) == 1L) "" else tolower(paste0(characters[-1L], collapse = ""))
    )
  }

  capitalize_text_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_text_column_at(value, position, old_name, new_name, "capitalizeText", capitalize_text_value, library)
  }

  strip_text_column_at <- function(value, position, old_name, characters = NULL, new_name = NULL, library = "base") {
    if (is.null(characters)) {
      characters <- default_strip_characters
    } else {
      characters <- bounded_utf8(characters, "characters")
      if (identical(characters, "")) {
        abort("invalid-view-query", "stripText.characters must be a non-empty string or null")
      }
    }
    strip_characters <- unique(strsplit(characters, "", fixed = TRUE)[[1L]])
    strip_value <- function(source) {
      source_characters <- strsplit(source, "", fixed = TRUE)[[1L]]
      retained <- which(!source_characters %in% strip_characters)
      if (length(retained) == 0L) return("")
      paste0(source_characters[seq.int(retained[[1L]], retained[[length(retained)]])], collapse = "")
    }
    transform_text_column_at(value, position, old_name, new_name, "stripText", strip_value, library)
  }

  split_text_value <- function(value, delimiter, index) {
    matches <- gregexpr(delimiter, value, fixed = TRUE)[[1L]]
    if (length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)) {
      return(if (index == 0) value else NA_character_)
    }
    part_count <- length(matches) + 1L
    if (index >= part_count) return(NA_character_)
    part <- as.integer(index) + 1L
    match_lengths <- attr(matches, "match.length", exact = TRUE)
    start <- if (part == 1L) 1L else matches[[part - 1L]] + match_lengths[[part - 1L]]
    end <- if (part <= length(matches)) matches[[part]] - 1L else nchar(value, type = "chars")
    if (start > end) "" else substr(value, start, end)
  }

  split_text_column_at <- function(value, position, old_name, delimiter, index, new_name, library = "base") {
    delimiter <- bounded_utf8(delimiter, "delimiter")
    if (identical(delimiter, "")) {
      abort("invalid-view-query", "splitText.delimiter must be a non-empty string")
    }
    index <- whole_number(index, "index", .Machine$integer.max)
    if (is.null(new_name)) {
      abort("invalid-column-name", "splitText requires a new output column")
    }
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (identical(new_name, old_name)) {
      abort("invalid-column-name", "splitText requires a new output column")
    }
    transform_text_column_at(
      value,
      position,
      old_name,
      new_name,
      "splitText",
      function(source) split_text_value(source, delimiter, index),
      library
    )
  }

  split_text_columns_at <- function(value, position, old_name, delimiter, new_names, library = "base") {
    delimiter <- bounded_utf8(delimiter, "delimiter")
    if (identical(delimiter, "")) {
      abort("invalid-view-query", "splitTextColumns.delimiter must be a non-empty literal string")
    }
    if (!is.character(new_names) || length(new_names) < 2L || length(new_names) > 64L || anyNA(new_names)) {
      abort("invalid-column-name", "splitTextColumns requires 2 to 64 output column names")
    }
    new_names <- vapply(seq_along(new_names), function(index) {
      name <- bounded_utf8(new_names[[index]], sprintf("new_names[%d]", index), maximum_name_bytes)
      if (identical(name, "")) abort("invalid-column-name", "splitTextColumns output names must not be empty")
      if (is_private_column_name(name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      name
    }, character(1L), USE.NAMES = FALSE)
    if (anyDuplicated(new_names)) {
      abort("column-name-collision", "splitTextColumns output names must be unique")
    }

    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the splitTextColumns column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the splitTextColumns column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!source_column$semantics$kind %in% c("character", "factor")) {
      abort("invalid-view-query", "Split text into columns requires a character or factor column")
    }
    collisions <- intersect(attr(value, "names", exact = TRUE), new_names)
    if (length(collisions) > 0L) {
      abort("column-name-collision", sprintf("output columns already exist: %s", paste(collisions, collapse = ", ")))
    }
    if (column_count + length(new_names) > maximum_columns) {
      abort("invalid-view-query", "splitTextColumns exceeds the supported R column limit")
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    source_values <- as.character(result[[position]])
    distinct <- distinct_text_rows(source_values)
    for (output_index in seq_along(new_names)) {
      transformed <- map_distinct_text(distinct, function(row_index) {
        if (is.na(source_values[[row_index]])) return(NA_character_)
        source <- bounded_utf8(source_values[[row_index]], sprintf("Split text value %d", row_index))
        output <- split_text_value(source, delimiter, output_index - 1L)
        if (is.na(output)) return(NA_character_)
        bounded_operation_output(output, "Split text into columns")
      })
      if (!identical(library, "base")) {
        result <- library_assign(result, length(result) + 1L, list(transformed), c(names(result), new_names[[output_index]]), library)
      } else if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = new_names[[output_index]], value = transformed)
      } else {
        original_names <- names(result)
        result[[length(result) + 1L]] <- transformed
        names(result) <- c(original_names, new_names[[output_index]])
      }
    }
    result
  }

  capture_pivot_longer_at <- function(
    value,
    source_capture,
    positions,
    old_names,
    label_name,
    value_name,
    output_ids,
    library = "base"
  ) {
    validate_capture(source_capture)
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    schema <- plain_metadata_storage(inspected$descriptor$schema)
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    column_count <- inspected$descriptor$shape$columns
    row_count <- as.double(inspected$descriptor$shape$rows)
    if (
      length(source_schema) != length(schema) ||
        any(!vapply(seq_along(schema), function(position) {
          source_column <- source_schema[[position]]
          inspected_column <- schema[[position]]
          identical(source_column$name, inspected_column$name) &&
            identical(source_column$position, inspected_column$position) &&
            identical(source_column$rawType, inspected_column$rawType) &&
            identical(source_column$type, inspected_column$type) &&
            identical(source_column$semantics, inspected_column$semantics)
        }, logical(1L), USE.NAMES = FALSE))
    ) {
      abort("stale-column", "Pivot longer source metadata no longer matches the confirmed R capture")
    }
    if (
      !is.numeric(positions) || anyNA(positions) || any(!is.finite(positions)) ||
        any(positions != floor(positions)) || length(positions) < 2L || length(positions) > 64L ||
        any(positions < 1L) || any(positions > column_count) || anyDuplicated(positions)
    ) {
      abort("invalid-view-query", "Pivot longer requires 2 to 64 unique column positions")
    }
    positions <- as.integer(positions)
    if (
      !is.character(old_names) || length(old_names) != length(positions) || anyNA(old_names) ||
        !identical(vapply(schema[positions], `[[`, character(1L), "name", USE.NAMES = FALSE), old_names)
    ) {
      abort("stale-column", "Pivot longer column names no longer match the R dataframe")
    }
    selected_semantics <- lapply(schema[positions], `[[`, "semantics")
    if (!all(vapply(selected_semantics, identical, logical(1L), selected_semantics[[1L]]))) {
      abort("invalid-view-query", "Pivot longer requires exact R scalar metadata")
    }
    if (!selected_semantics[[1L]]$kind %in% c(
      "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
    )) {
      abort("invalid-view-query", "Pivot longer requires portable scalar R columns")
    }
    label_name <- bounded_utf8(label_name, "label_name", maximum_name_bytes)
    value_name <- bounded_utf8(value_name, "value_name", maximum_name_bytes)
    if (
      identical(label_name, "") || identical(value_name, "") || identical(label_name, value_name) ||
        is_private_column_name(label_name) || is_private_column_name(value_name)
    ) {
      abort("invalid-column-name", "Pivot-longer output names are invalid or reserved")
    }
    source_names <- attr(value, "names", exact = TRUE)
    if (label_name %in% source_names || value_name %in% source_names) {
      abort("column-name-collision", "Pivot-longer output names already exist")
    }
    if (!is.character(output_ids) || length(output_ids) != 2L || anyNA(output_ids) || anyDuplicated(output_ids)) {
      abort("internal-error", "Pivot longer output identities are invalid")
    }
    output_rows <- row_count * length(positions)
    if (!is.finite(output_rows) || output_rows > maximum_rows) {
      abort("operation-output-too-large", "Pivot longer would exceed the portable 2,147,483,647-row limit")
    }

    # Base R builds every result column as a new vector, so it reads a plain captured frame without a private copy.
    # The library helpers and data.table may change a frame by reference.
    snapshot <- if (identical(library, "base") && !identical(inspected$flavor, "r.data.table")) {
      value
    } else {
      isolated_snapshot(value, inspected$flavor)
    }
    retained_positions <- setdiff(seq_along(schema), positions)
    if (!identical(library, "base")) {
      result <- library_pivot_longer(snapshot, retained_positions, positions, label_name, value_name, library)
    } else {
      row_indices <- if (row_count == 0) integer() else rep.int(seq_len(as.integer(row_count)), length(positions))
      if (identical(inspected$flavor, "r.data.table")) {
        result <- snapshot[row_indices, retained_positions, with = FALSE]
        data.table::setkeyv(result, NULL)
      } else if (identical(oldClass(snapshot), "data.frame") && !any(vapply(retained_positions, function(position) {
        !is.null(attr(.subset2(snapshot, position), "dim", exact = TRUE))
      }, logical(1L)))) {
        # Subsets each column as `[.data.frame` does, without making the repeated row names unique.
        result <- snapshot[retained_positions]
        result_attributes <- attributes(result)
        result_attributes$row.names <- if (output_rows == 0) integer() else c(NA_integer_, -as.integer(output_rows))
        result <- lapply(unclass(result), function(column) column[row_indices])
        attributes(result) <- result_attributes
      } else {
        result <- snapshot[row_indices, retained_positions, drop = FALSE]
      }
      selected_values <- lapply(positions, function(position) snapshot[[position]])
      semantics <- selected_semantics[[1L]]
      if (identical(semantics$kind, "clock_datetime")) {
        pivot_values <- do.call(vctrs::vec_c, unname(selected_values))
      } else {
        selected_storage <- lapply(selected_values, function(column) {
          attributes(column) <- NULL
          column
        })
        storage_type <- typeof(selected_storage[[1L]])
        if (any(!vapply(selected_storage, function(column) identical(typeof(column), storage_type), logical(1L)))) {
          abort("internal-error", "Pivot longer selected columns have incompatible R storage")
        }
        pivot_values <- vector(storage_type, as.integer(output_rows))
        cursor <- 1L
        for (column in selected_storage) {
          next_cursor <- cursor + length(column)
          if (length(column) != 0L) pivot_values[cursor:(next_cursor - 1L)] <- column
          cursor <- next_cursor
        }
        first_selected <- selected_values[[1L]]
        if (identical(semantics$kind, "factor")) {
          attr(pivot_values, "levels") <- levels(first_selected)
          attr(pivot_values, "class") <- class(first_selected)
        } else if (identical(semantics$kind, "datetime")) {
          attr(pivot_values, "class") <- class(first_selected)
          timezone <- attr(first_selected, "tzone", exact = TRUE)
          if (!is.null(timezone)) attr(pivot_values, "tzone") <- timezone
        } else if (identical(semantics$kind, "difftime")) {
          attr(pivot_values, "class") <- class(first_selected)
          attr(pivot_values, "units") <- attr(first_selected, "units", exact = TRUE)
        } else if (identical(semantics$kind, "date")) {
          attr(pivot_values, "class") <- class(first_selected)
        } else if (identical(semantics$kind, "integer64")) {
          attr(pivot_values, "class") <- class(first_selected)
        }
      }
      pivot_labels <- rep(old_names, each = as.integer(row_count))
      if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = label_name, value = pivot_labels)
        data.table::set(result, j = value_name, value = pivot_values)
      } else {
        result_names <- names(result)
        result[[length(result) + 1L]] <- pivot_labels
        result[[length(result) + 1L]] <- pivot_values
        names(result) <- c(result_names, label_name, value_name)
      }
      attr(result, "row.names") <- if (output_rows == 0) integer() else c(NA_integer_, -as.integer(output_rows))
    }

    captured <- capture_frame(result, preserve_data_table_element_names = TRUE, owned = TRUE)
    output_schema <- plain_metadata_storage(captured$descriptor$schema)
    label_position <- length(output_schema) - 1L
    value_position <- length(output_schema)
    if (
      !identical(output_schema[[label_position]]$semantics$kind, "character") ||
        !identical(output_schema[[value_position]]$semantics, selected_semantics[[1L]]) ||
        length(plain_metadata_storage(captured$descriptor$frameSemantics$keyColumnIds)) != 0L
    ) {
      abort("internal-error", "Pivot longer changed R scalar or key metadata")
    }
    source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    assigned_ids <- c(source_ids[retained_positions], output_ids)
    generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    for (position in seq_along(output_schema)) {
      output_schema[[position]]$id <- assigned_ids[[position]]
      output_schema[[position]]$position <- position - 1L
      if (position <= length(retained_positions)) {
        source_column <- source_schema[[retained_positions[[position]]]]
        output_column <- output_schema[[position]]
        if (
          !identical(output_column$rawType, source_column$rawType) ||
            !identical(output_column$type, source_column$type) ||
            !identical(output_column$semantics, source_column$semantics)
        ) {
          abort("internal-error", "Pivot longer changed retained R column metadata")
        }
        output_schema[[position]]$nullable <- source_column$nullable
      }
    }
    output_schema[[label_position]]$nullable <- FALSE
    output_schema[[value_position]]$nullable <- any(vapply(source_schema[positions], `[[`, logical(1L), "nullable"))
    descriptor <- captured$descriptor
    descriptor$schema <- json_array(output_schema)
    descriptor$frameSemantics$keyColumnIds <- json_array(character())
    old_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_bytes <- sum(vapply(assigned_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    metadata_bytes <- captured$metadataBytes
    if (new_bytes > old_bytes) {
      budget <- new_payload_budget(metadata_bytes)
      spend_payload_budget(budget, new_bytes - old_bytes, "Pivot longer output identities")
      metadata_bytes <- budget$used
    }
    capture <- new.env(parent = emptyenv())
    capture$mode <- "isolated"
    capture$snapshot <- captured$snapshot
    capture$sourceReader <- NULL
    capture$descriptor <- descriptor
    set_sequential_row_origins(capture, output_rows, output_rows)
    capture$metadataBytes <- metadata_bytes
    capture$metrics <- captured$metrics
    capture$sortCache <- new_sort_cache()
    finish_capture(capture)
  }

  capture_pivot_wider_at <- function(
    value,
    source_capture,
    names_position,
    names_old_name,
    values_position,
    values_old_name,
    output_keys,
    output_names,
    output_ids,
    library = "base"
  ) {
    validate_capture(source_capture)
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    schema <- plain_metadata_storage(inspected$descriptor$schema)
    source_schema <- plain_metadata_storage(source_capture$descriptor$schema)
    column_count <- inspected$descriptor$shape$columns
    row_count <- as.integer(inspected$descriptor$shape$rows)
    positions <- c(names_position, values_position)
    if (
      length(source_schema) != length(schema) ||
        any(!vapply(seq_along(schema), function(position) {
          source_column <- source_schema[[position]]
          inspected_column <- schema[[position]]
          identical(source_column$name, inspected_column$name) &&
            identical(source_column$position, inspected_column$position) &&
            identical(source_column$rawType, inspected_column$rawType) &&
            identical(source_column$type, inspected_column$type) &&
            identical(source_column$semantics, inspected_column$semantics)
        }, logical(1L), USE.NAMES = FALSE))
    ) {
      abort("stale-column", "Pivot wider source metadata no longer matches the confirmed R capture")
    }
    if (
      any(!is.numeric(positions)) || anyNA(positions) || any(!is.finite(positions)) ||
        any(positions != floor(positions)) || any(positions < 1L) || any(positions > column_count) ||
        identical(names_position, values_position)
    ) {
      abort("invalid-view-query", "Pivot wider requires distinct current source positions")
    }
    positions <- as.integer(positions)
    if (!identical(vapply(schema[positions], `[[`, character(1L), "name", USE.NAMES = FALSE), c(names_old_name, values_old_name))) {
      abort("stale-column", "Pivot wider column names no longer match the R dataframe")
    }
    names_semantics <- schema[[positions[[1L]]]]$semantics
    value_semantics <- schema[[positions[[2L]]]]$semantics
    supported <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
    retained_positions <- setdiff(seq_along(schema), positions)
    if (
      !names_semantics$kind %in% c("character", "factor") ||
        !value_semantics$kind %in% supported ||
        any(!vapply(schema[retained_positions], function(column) column$semantics$kind %in% supported, logical(1L)))
    ) {
      abort("invalid-view-query", "Pivot wider requires portable scalar R source columns")
    }
    if (
      !is.character(output_keys) || !is.character(output_names) || !is.character(output_ids) ||
        length(output_keys) < 2L || length(output_keys) > 64L ||
        length(output_names) != length(output_keys) || length(output_ids) != length(output_keys) ||
        anyNA(output_keys) || anyNA(output_names) || anyNA(output_ids) ||
        anyDuplicated(output_keys) || anyDuplicated(output_names) || anyDuplicated(output_ids)
    ) {
      abort("invalid-view-query", "Pivot wider requires 2 to 64 unique fixed outputs")
    }
    if (length(retained_positions) + length(output_names) > maximum_columns) {
      abort("operation-output-too-large", "Pivot wider would exceed the portable 2,048-column limit")
    }
    source_names <- attr(value, "names", exact = TRUE)
    retained_names <- source_names[retained_positions]
    portable_name_key <- function(name) paste0(vapply(
      utf8ToInt(enc2utf8(name)),
      function(point) if (point >= 65L && point <= 90L) intToUtf8(point + 32L) else if (point %in% c(223L, 7838L)) "ss" else intToUtf8(point),
      character(1L),
      USE.NAMES = FALSE
    ), collapse = "")
    retained_keys <- vapply(retained_names, portable_name_key, character(1L), USE.NAMES = FALSE)
    output_name_keys <- vapply(output_names, portable_name_key, character(1L), USE.NAMES = FALSE)
    if (
      any(output_names == "") || any(vapply(output_names, is_private_column_name, logical(1L), USE.NAMES = FALSE)) ||
        anyDuplicated(output_name_keys) || any(output_name_keys %in% retained_keys)
    ) {
      abort("column-name-collision", "Pivot-wider output names are invalid, reserved, or collide")
    }

    snapshot <- isolated_snapshot(value, inspected$flavor)
    if (!identical(library, "base")) {
      result <- library_pivot_wider(snapshot, retained_positions, positions[[1L]], positions[[2L]],
        list(keys = output_keys, names = output_names), library, integer64_as_character)
      group_count <- nrow(result)
    } else {
      names_values <- as.character(snapshot[[positions[[1L]]]])
      if (anyNA(names_values) || any(!names_values %in% output_keys)) {
        abort("invalid-view-value", "Every Pivot wider names-from value must match one declared output key")
      }
      if (!requireNamespace("data.table", quietly = TRUE)) {
        abort("missing-package", "Pivot wider requires the data.table package")
      }
      identifier_values <- lapply(retained_positions, function(position) {
        column <- snapshot[[position]]
        semantics <- schema[[position]]$semantics
        if (identical(semantics$kind, "double") && is.double(column) && !is.object(column)) {
          column[is.nan(column)] <- NA_real_
        }
        column
      })
      if (length(retained_positions) == 0L) {
        group_ids <- if (row_count == 0L) integer() else rep.int(1L, row_count)
      } else {
        identifiers <- data.table::as.data.table(lapply(identifier_values, function(column) {
          if (clock_is_column(column)) as.integer(vctrs::vec_group_id(column)) else column
        }))
        identifier_names <- paste0("ow_identifier_", seq_along(retained_positions))
        data.table::setnames(identifiers, identifier_names)
        group_column <- "__open_wrangler_internal_row_id_pivot_wider_group"
        identifiers[, (group_column) := .GRP, by = identifier_names]
        group_ids <- identifiers[[group_column]]
      }
      group_rows <- which(!duplicated(group_ids))
      group_count <- length(group_rows)
      key_ordinals <- match(names_values, output_keys)
      pair_keys <- paste0(group_ids, ":", key_ordinals)
      if (anyDuplicated(pair_keys)) {
        abort("invalid-view-value", "Pivot wider found duplicate identifier-and-key rows")
      }

      value_source <- snapshot[[positions[[2L]]]]
      value_storage <- value_source
      attributes(value_storage) <- NULL
      restore_value_semantics <- function(storage) {
        if (identical(value_semantics$kind, "factor")) {
          attr(storage, "levels") <- levels(value_source)
          attr(storage, "class") <- class(value_source)
        } else if (identical(value_semantics$kind, "datetime")) {
          attr(storage, "class") <- class(value_source)
          timezone <- attr(value_source, "tzone", exact = TRUE)
          if (!is.null(timezone)) attr(storage, "tzone") <- timezone
        } else if (identical(value_semantics$kind, "difftime")) {
          attr(storage, "class") <- class(value_source)
          attr(storage, "units") <- attr(value_source, "units", exact = TRUE)
        } else if (value_semantics$kind %in% c("date", "integer64")) {
          attr(storage, "class") <- class(value_source)
        }
        storage
      }
      missing_storage <- function(size) {
        result <- vector(typeof(value_storage), size)
        if (size != 0L) {
          if (identical(value_semantics$kind, "integer64")) {
            result[] <- unclass(bit64::as.integer64(NA_character_))[[1L]]
          } else if (typeof(result) == "integer") {
            result[] <- NA_integer_
          } else if (typeof(result) == "logical") {
            result[] <- NA
          } else if (typeof(result) == "character") {
            result[] <- NA_character_
          } else {
            result[] <- NA_real_
          }
        }
        result
      }
      output_values <- if (identical(value_semantics$kind, "clock_datetime")) lapply(seq_along(output_keys), function(output_index) {
        storage <- vctrs::vec_slice(value_source, rep.int(NA_integer_, group_count))
        matching_rows <- which(key_ordinals == output_index)
        if (length(matching_rows) != 0L) storage[group_ids[matching_rows]] <- value_source[matching_rows]
        storage
      }) else lapply(seq_along(output_keys), function(output_index) {
        storage <- missing_storage(group_count)
        matching_rows <- which(key_ordinals == output_index)
        if (length(matching_rows) != 0L) storage[group_ids[matching_rows]] <- value_storage[matching_rows]
        restore_value_semantics(storage)
      })
      if (identical(inspected$flavor, "r.data.table")) {
        result <- snapshot[group_rows, retained_positions, with = FALSE]
        data.table::setkeyv(result, NULL)
        for (identifier_index in seq_along(identifier_values)) {
          data.table::set(
            result,
            j = identifier_index,
            value = identifier_values[[identifier_index]][group_rows]
          )
        }
        for (output_index in seq_along(output_names)) {
          data.table::set(result, j = output_names[[output_index]], value = output_values[[output_index]])
        }
      } else {
        result <- snapshot[group_rows, retained_positions, drop = FALSE]
        # [[<-.data.frame drops element names; the unclassed frame keeps each group's first labels.
        result_classes <- class(result)
        class(result) <- NULL
        for (identifier_index in seq_along(identifier_values)) {
          result[[identifier_index]] <- identifier_values[[identifier_index]][group_rows]
        }
        class(result) <- result_classes
        original_names <- names(result)
        for (output_index in seq_along(output_names)) result[[length(result) + 1L]] <- output_values[[output_index]]
        names(result) <- c(original_names, output_names)
      }
      attr(result, "row.names") <- if (group_count == 0L) integer() else c(NA_integer_, -as.integer(group_count))
    }

    captured <- capture_frame(result, preserve_data_table_element_names = TRUE, owned = TRUE)
    output_schema <- plain_metadata_storage(captured$descriptor$schema)
    output_positions <- seq.int(length(retained_positions) + 1L, length(retained_positions) + length(output_names))
    if (
      any(!vapply(output_schema[output_positions], function(column) identical(column$semantics, value_semantics), logical(1L))) ||
        length(plain_metadata_storage(captured$descriptor$frameSemantics$keyColumnIds)) != 0L
    ) {
      abort("internal-error", "Pivot wider changed R scalar or key metadata")
    }
    source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    assigned_ids <- c(source_ids[retained_positions], output_ids)
    generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    for (position in seq_along(output_schema)) {
      output_schema[[position]]$id <- assigned_ids[[position]]
      output_schema[[position]]$position <- position - 1L
      if (position <= length(retained_positions)) {
        source_column <- source_schema[[retained_positions[[position]]]]
        output_column <- output_schema[[position]]
        if (
          !identical(output_column$rawType, source_column$rawType) ||
            !identical(output_column$type, source_column$type) ||
            !identical(output_column$semantics, source_column$semantics)
        ) {
          abort("internal-error", "Pivot wider changed retained R column metadata")
        }
        output_schema[[position]]$nullable <- source_column$nullable
      } else {
        output_schema[[position]]$nullable <- TRUE
      }
    }
    descriptor <- captured$descriptor
    descriptor$schema <- json_array(output_schema)
    descriptor$frameSemantics$keyColumnIds <- json_array(character())
    old_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_bytes <- sum(vapply(assigned_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    metadata_bytes <- captured$metadataBytes
    if (new_bytes > old_bytes) {
      budget <- new_payload_budget(metadata_bytes)
      spend_payload_budget(budget, new_bytes - old_bytes, "Pivot wider output identities")
      metadata_bytes <- budget$used
    }
    capture <- new.env(parent = emptyenv())
    capture$mode <- "isolated"
    capture$snapshot <- captured$snapshot
    capture$sourceReader <- NULL
    capture$descriptor <- descriptor
    set_sequential_row_origins(capture, group_count, group_count)
    capture$metadataBytes <- metadata_bytes
    capture$metrics <- captured$metrics
    capture$sortCache <- new_sort_cache()
    finish_capture(capture)
  }

  portable_regex_text_limit_message <- paste0(
    "Regex extraction source values must contain at most 8,192 Unicode scalar values ",
    "and 8,192 UTF-8 bytes."
  )

  # regexec(perl = TRUE) reshapes one regexpr(perl = TRUE) call per value, so a single call over the distinct values
  # gives the same match and group positions. Returns the first invalid row instead when a source value fails the
  # UTF-8 or portable length checks, and NULL when the regex engine warns.
  extract_regex_values <- function(values, pattern, group, participation_pattern) {
    distinct <- unique.default(values)
    rows <- match(values, distinct)
    present <- which(!is.na(distinct))
    text <- distinct[present]
    encodings <- Encoding(text)
    utf8 <- rep.int(NA_character_, length(text))
    latin1 <- encodings == "latin1"
    other <- !latin1 & encodings != "bytes"
    utf8[latin1] <- iconv(text[latin1], from = "latin1", to = "UTF-8", sub = NA_character_)
    utf8[other] <- iconv(text[other], from = "UTF-8", to = "UTF-8", sub = NA_character_)
    bad <- is.na(utf8)
    bad[!bad] <- nchar(utf8[!bad], type = "chars") > 8192L | nchar(utf8[!bad], type = "bytes") > 8192L
    if (any(bad)) {
      flagged <- logical(length(distinct))
      flagged[present[bad]] <- TRUE
      return(list(invalid_row = which(flagged[rows])[[1L]]))
    }
    matched <- tryCatch(
      withCallingHandlers(
        regexpr(pattern, utf8, perl = TRUE, useBytes = FALSE),
        warning = function(warning) stop("regex evaluation failed", call. = FALSE)
      ),
      error = function(error) NULL
    )
    if (is.null(matched)) return(NULL)
    starts <- cbind(as.integer(matched), attr(matched, "capture.start", exact = TRUE))
    lengths <- cbind(as.integer(attr(matched, "match.length", exact = TRUE)), attr(matched, "capture.length", exact = TRUE))
    found <- starts[, 1L] != -1L
    if (!identical(participation_pattern, pattern) && any(found)) {
      candidates <- which(found)
      full <- substring(utf8[candidates], starts[candidates, 1L], starts[candidates, 1L] + lengths[candidates, 1L] - 1L)
      participation <- regexpr(paste0("^(?:", participation_pattern, ")\\z"), full, perl = TRUE, useBytes = FALSE)
      found[candidates[as.integer(participation) == -1L]] <- FALSE
    }
    output <- rep.int(NA_character_, length(distinct))
    selected <- group + 1L
    if (selected <= ncol(starts)) {
      chosen <- which(found & starts[, selected] >= 0L)
      output[present[chosen]] <- substring(utf8[chosen], starts[chosen, selected], starts[chosen, selected] + lengths[chosen, selected] - 1L)
    }
    list(values = output[rows])
  }

  extract_regex_group_at <- function(
    value,
    position,
    old_name,
    pattern,
    group,
    new_name,
    participation_pattern = pattern,
    library = "base"
  ) {
    pattern <- bounded_utf8(pattern, "pattern", 16384L)
    if (
      identical(pattern, "") || nchar(pattern, type = "chars") > 4096L ||
        any(utf8ToInt(pattern) == 0L) || grepl("[\r\n]", pattern, perl = TRUE)
    ) {
      abort("invalid-view-query", "Regex extraction pattern exceeds the portable scalar or UTF-8 limit")
    }
    group <- whole_number(group, "group", 9L)
    participation_pattern <- bounded_utf8(participation_pattern, "participation_pattern", 16384L)
    new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
    if (
      identical(new_name, "") || any(utf8ToInt(new_name) == 0L) ||
        grepl("[\r\n]", new_name, perl = TRUE)
    ) {
      abort("invalid-column-name", "Regex extraction output name is invalid")
    }
    if (is_private_column_name(new_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the regex-extraction column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the regex-extraction column name no longer matches the R dataframe")
    }
    if (!source_column$semantics$kind %in% c("character", "factor")) {
      abort("invalid-view-query", "Regex extraction requires a character or factor column")
    }
    if (new_name %in% attr(value, "names", exact = TRUE)) {
      abort("column-name-collision", "Regex extraction output column already exists")
    }
    if (column_count + 1L > maximum_columns) abort("invalid-view-query", "Regex extraction exceeds the R column limit")

    result <- structural_snapshot(value, inspected$flavor, library)
    source_values <- as.character(result[[position]])
    extract_row <- function(row_index) {
      source <- source_values[[row_index]]
      if (is.na(source)) return(NA_character_)
      source <- bounded_utf8(
        source,
        sprintf("Regex extraction source value %d", row_index),
        maximum_operation_output_bytes
      )
      if (nchar(source, type = "chars") > 8192L || nchar(source, type = "bytes") > 8192L) {
        abort("invalid-view-query", portable_regex_text_limit_message)
      }
      match <- tryCatch(
        withCallingHandlers(
          regexec(pattern, source, perl = TRUE, useBytes = FALSE)[[1L]],
          warning = function(warning) stop("regex evaluation failed", call. = FALSE)
        ),
        error = function(error) abort("invalid-view-query", "Regex extraction could not apply the portable pattern")
      )
      if (length(match) == 1L && identical(as.integer(match[[1L]]), -1L)) return(NA_character_)
      selected <- group + 1L
      starts <- as.integer(match)
      lengths <- as.integer(attr(match, "match.length", exact = TRUE))
      if (!identical(participation_pattern, pattern)) {
        full_match <- if (lengths[[1L]] == 0L) "" else substr(source, starts[[1L]], starts[[1L]] + lengths[[1L]] - 1L)
        participation <- regexec(
          paste0("^(?:", participation_pattern, ")\\z"),
          full_match,
          perl = TRUE,
          useBytes = FALSE
        )[[1L]]
        if (length(participation) == 1L && identical(as.integer(participation[[1L]]), -1L)) {
          return(NA_character_)
        }
      }
      if (selected > length(starts) || starts[[selected]] < 0L) return(NA_character_)
      if (lengths[[selected]] == 0L) return("")
      output <- substr(source, starts[[selected]], starts[[selected]] + lengths[[selected]] - 1L)
      bounded_operation_output(output, "Regex extraction")
    }
    extracted <- extract_regex_values(source_values, pattern, group, participation_pattern)
    if (!is.null(extracted$invalid_row)) extract_row(extracted$invalid_row)
    transformed <- if (is.null(extracted$values)) {
      vapply(seq_along(source_values), extract_row, character(1L), USE.NAMES = FALSE)
    } else {
      extracted$values
    }
    if (!identical(library, "base")) {
      result <- library_assign(result, length(result) + 1L, list(transformed), c(names(result), new_name), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = transformed)
    } else {
      original_names <- names(result)
      result[[length(result) + 1L]] <- transformed
      names(result) <- c(original_names, new_name)
    }
    result
  }

  prepare_find_replace_regex <- function(find, replacement, maximum_text_bytes, abort) {
    force(find)
    force(replacement)
    force(maximum_text_bytes)
    force(abort)
    operation_name <- "Find and Replace"
    reject_oversized_output <- function() {
      abort(
        "operation-output-too-large",
        sprintf("%s would produce text longer than %d UTF-8 bytes", operation_name, maximum_text_bytes)
      )
    }
    require_bounded_size <- function(bytes) {
      if (!is.finite(bytes) || bytes > maximum_text_bytes) reject_oversized_output()
    }
    checked_regex <- function(expression) {
      tryCatch(
        withCallingHandlers(
          force(expression),
          warning = function(warning) stop("regex evaluation failed", call. = FALSE)
        ),
        error = function(error) {
          abort("invalid-view-query", "Find and Replace could not apply the requested regular expression")
        }
      )
    }
    parse_regex_replacement <- function(value) {
      characters <- strsplit(value, "", fixed = TRUE)[[1L]]
      plain_literal_bytes <- 0
      case_literal_bytes <- 0
      plain_references <- integer(9L)
      case_references <- integer(9L)
      case_conversion <- FALSE
      add_literal <- function(character) {
        bytes <- as.double(nchar(character, type = "bytes"))
        if (case_conversion) {
          case_literal_bytes <<- case_literal_bytes + bytes
        } else {
          plain_literal_bytes <<- plain_literal_bytes + bytes
        }
      }
      index <- 1L
      while (index <= length(characters)) {
        character <- characters[[index]]
        if (!identical(character, "\\")) {
          add_literal(character)
          index <- index + 1L
          next
        }
        if (index == length(characters)) {
          add_literal("\\")
          break
        }
        escaped <- characters[[index + 1L]]
        if (identical(escaped, "\\")) {
          add_literal("\\")
        } else if (escaped %in% as.character(seq_len(9L))) {
          reference <- as.integer(escaped)
          if (case_conversion) {
            case_references[[reference]] <- case_references[[reference]] + 1L
          } else {
            plain_references[[reference]] <- plain_references[[reference]] + 1L
          }
        } else if (escaped %in% c("U", "L")) {
          case_conversion <- TRUE
        } else if (identical(escaped, "E")) {
          case_conversion <- FALSE
        } else {
          add_literal("\\")
          add_literal(escaped)
        }
        index <- index + 2L
      }
      list(
        plainLiteralBytes = plain_literal_bytes,
        caseLiteralBytes = case_literal_bytes,
        plainReferences = plain_references,
        caseReferences = case_references
      )
    }
    capture_bytes <- function(match_vector, capture_index, byte_prefix) {
      starts <- attr(match_vector, "capture.start", exact = TRUE)
      lengths <- attr(match_vector, "capture.length", exact = TRUE)
      if (
        is.null(starts) ||
          is.null(lengths) ||
          !is.matrix(starts) ||
          !is.matrix(lengths) ||
          ncol(starts) < capture_index ||
          ncol(lengths) < capture_index
      ) {
        return(0)
      }
      capture_starts <- starts[, capture_index]
      capture_lengths <- lengths[, capture_index]
      if (isTRUE(attr(match_vector, "useBytes", exact = TRUE))) {
        return(sum(as.double(capture_lengths[capture_starts >= 0L & capture_lengths > 0L])))
      }
      sum(vapply(seq_along(capture_starts), function(index) {
        start <- capture_starts[[index]]
        capture_length <- capture_lengths[[index]]
        if (start < 0L || capture_length <= 0L) return(0)
        end <- start + capture_length
        if (start < 1L || end > length(byte_prefix)) return(as.double(maximum_text_bytes))
        byte_prefix[[end]] - byte_prefix[[start]]
      }, numeric(1L), USE.NAMES = FALSE))
    }
    parsed_regex_replacement <- parse_regex_replacement(replacement)
    function(value) {
      input_bytes <- as.double(nchar(value, type = "bytes"))
      matches <- checked_regex(gregexpr(find, value, perl = TRUE))
      positions <- matches[[1L]]
      if (length(positions) == 1L && identical(as.integer(positions[[1L]]), -1L)) return(value)
      matched_values <- regmatches(value, matches)[[1L]]
      matched_bytes <- sum(as.double(nchar(matched_values, type = "bytes")))
      capture_byte_prefix <- if (isTRUE(attr(positions, "useBytes", exact = TRUE))) {
        NULL
      } else {
        c(0, cumsum(as.double(nchar(strsplit(value, "", fixed = TRUE)[[1L]], type = "bytes"))))
      }
      replacement_bound <- length(matched_values) * (
        parsed_regex_replacement$plainLiteralBytes +
          parsed_regex_replacement$caseLiteralBytes * 16
      )
      for (capture_index in seq_len(9L)) {
        capture_size <- capture_bytes(positions, capture_index, capture_byte_prefix)
        replacement_bound <- replacement_bound +
          parsed_regex_replacement$plainReferences[[capture_index]] * capture_size +
          parsed_regex_replacement$caseReferences[[capture_index]] * capture_size * 16
      }
      require_bounded_size(input_bytes - matched_bytes + replacement_bound)
      return(checked_regex(gsub(find, replacement, value, perl = TRUE)))
    }
  }

  find_replace_column_at <- function(
    value,
    position,
    old_name,
    find,
    replacement,
    regex = FALSE,
    new_name = NULL,
    library = "base"
  ) {
    find <- bounded_utf8(find, "find")
    replacement <- bounded_utf8(replacement, "replacement")
    if (!is.logical(regex) || length(regex) != 1L || is.na(regex)) {
      abort("invalid-view-query", "findReplace.regex must be TRUE or FALSE")
    }
    replace_value <- if (isTRUE(regex)) {
      prepare_find_replace_regex(find, replacement, maximum_text_bytes, abort)
    } else {
      reject_oversized_output <- function() {
        abort(
          "operation-output-too-large",
          sprintf("Find and Replace would produce text longer than %d UTF-8 bytes", maximum_text_bytes)
        )
      }
      require_bounded_size <- function(bytes) {
        if (!is.finite(bytes) || bytes > maximum_text_bytes) reject_oversized_output()
      }
      function(value) {
        input_bytes <- as.double(nchar(value, type = "bytes"))
        replacement_bytes <- as.double(nchar(replacement, type = "bytes"))
        if (identical(find, "")) {
          require_bounded_size(input_bytes + (nchar(value, type = "chars") + 1) * replacement_bytes)
          literal_replacement <- gsub("\\", "\\\\", replacement, fixed = TRUE)
          return(gsub("", literal_replacement, value, perl = TRUE))
        }
        matches <- gregexpr(find, value, fixed = TRUE)[[1L]]
        match_count <- if (
          length(matches) == 1L && identical(as.integer(matches[[1L]]), -1L)
        ) 0 else length(matches)
        require_bounded_size(
          input_bytes + match_count * (replacement_bytes - nchar(find, type = "bytes"))
        )
        if (match_count == 0L) return(value)
        gsub(find, replacement, value, fixed = TRUE)
      }
    }
    transform_text_column_at(
      value,
      position,
      old_name,
      new_name,
      "findReplace",
      replace_value,
      library
    )
  }

  round_integer64_values <- function(values, digits) {
    if (!requireNamespace("bit64", quietly = TRUE)) {
      abort("missing-package", "bit64 is required to round an integer64 column")
    }
    if (digits >= 0) return(values)

    places <- -digits
    present <- !is.na(values)
    if (!any(present)) return(values)
    zero <- bit64::as.integer64(0L)
    magnitude <- abs(values[present])
    if (places > 19) {
      rounded <- rep(zero, length(magnitude))
    } else if (places == 19) {
      half <- bit64::as.integer64("5000000000000000000")
      if (any(magnitude > half)) {
        abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
      }
      rounded <- rep(zero, length(magnitude))
    } else {
      unit <- bit64::as.integer64(paste0("1", strrep("0", as.integer(places))))
      quotient <- magnitude %/% unit
      remainder <- magnitude %% unit
      half <- unit %/% bit64::as.integer64(2L)
      round_up <- remainder > half |
        (remainder == half & quotient %% bit64::as.integer64(2L) == bit64::as.integer64(1L))
      maximum_quotient <- bit64::as.integer64("9223372036854775807") %/% unit
      if (any(round_up & quotient >= maximum_quotient)) {
        abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
      }
      quotient[round_up] <- quotient[round_up] + bit64::as.integer64(1L)
      rounded <- quotient * unit
    }
    rounded[values[present] < zero] <- -rounded[values[present] < zero]
    if (anyNA(rounded)) {
      abort("operation-output-too-large", "Round would produce a value outside the integer64 range")
    }
    result <- values
    result[present] <- rounded
    result
  }

  round_coarse_double_values <- function(values, digits) {
    result <- values * 1.0
    finite <- is.finite(values)
    if (digits <= -309) {
      result[finite] <- values[finite] * 0
      return(result)
    }

    # Beyond 22 places the decimal unit is no longer an exact double.
    # Every affected value is an integer, so compare its exact decimal digits.
    places <- -digits
    unit <- 10^places
    small <- finite & abs(values) < unit / 4
    result[small] <- values[small] * 0
    eligible <- which(finite & !small & abs(values) < unit * 2^54)
    if (!length(eligible)) return(result)

    text <- sprintf("%.0f", abs(values[eligible]))
    width <- nchar(text)
    split <- pmax(width - places, 0L)
    quotient <- ifelse(split > 0, substr(text, 1L, split), "0")
    remainder <- paste0(strrep("0", pmax(places - width, 0L)), substr(text, split + 1L, width))
    half <- paste0("5", strrep("0", places - 1L))
    odd <- as.integer(substr(quotient, nchar(quotient), nchar(quotient))) %% 2L == 1L
    up <- which(remainder > half | (remainder == half & odd))
    if (length(up)) {
      increment <- as.double(quotient[up])
      safe <- increment < 2^53
      quotient[up[safe]] <- sprintf("%.0f", increment[safe] + 1)
      for (index in up[!safe]) quotient[[index]] <- add_unsigned_decimal(quotient[[index]], "1")
    }
    rounded <- as.double(paste0(quotient, strrep("0", places)))
    result[eligible] <- ifelse(values[eligible] < 0, -rounded, rounded)
    result
  }

  min_max_scale_values <- function(values) {
    if (inherits(values, "integer64")) {
      present <- !is.na(values)
      scaled <- rep.int(NA_real_, length(values))
      if (!any(present)) return(scaled)

      present_values <- values[present]
      minimum <- min(present_values)
      maximum <- max(present_values)
      if (isTRUE(minimum == maximum)) {
        scaled[present] <- 0
        return(scaled)
      }

      # A 2^32 limb keeps every quotient and remainder exactly representable
      # as a double. The final addition is therefore the only rounding step.
      limb_base_double <- 4294967296
      limb_base <- bit64::as.integer64("4294967296")
      quotients <- present_values %/% limb_base
      remainders <- present_values %% limb_base
      minimum_quotient <- minimum %/% limb_base
      minimum_remainder <- minimum %% limb_base
      maximum_quotient <- maximum %/% limb_base
      maximum_remainder <- maximum %% limb_base
      deltas <-
        (as.double(quotients) - as.double(minimum_quotient)) * limb_base_double +
        (as.double(remainders) - as.double(minimum_remainder))
      span <-
        (as.double(maximum_quotient) - as.double(minimum_quotient)) * limb_base_double +
        (as.double(maximum_remainder) - as.double(minimum_remainder))
      if (!is.finite(span) || span <= 0) {
        abort("internal-error", "R integer64 min-max scaling produced an invalid range")
      }
      present_scaled <- pmin(1, pmax(0, deltas / span))
      present_scaled[present_values == minimum] <- 0
      present_scaled[present_values == maximum] <- 1
      scaled[present] <- present_scaled
      return(scaled)
    }

    numeric_values <- suppressWarnings(as.double(values))
    finite <- is.finite(numeric_values)
    scaled <- rep.int(NA_real_, length(numeric_values))
    if (!any(finite)) return(scaled)

    finite_values <- numeric_values[finite]
    minimum <- min(finite_values)
    maximum <- max(finite_values)
    if (maximum == minimum) {
      scaled[finite] <- 0
    } else {
      span <- maximum - minimum
      scaled[finite] <- if (is.finite(span)) {
        (finite_values - minimum) / span
      } else {
        (finite_values / 2 - minimum / 2) / (maximum / 2 - minimum / 2)
      }
    }
    scaled[!is.finite(scaled)] <- NA_real_
    scaled
  }

  transform_numeric_column_at <- function(
    value,
    position,
    old_name,
    operation,
    digits = 0,
    new_name = NULL,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the numeric column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the numeric column name no longer matches the R dataframe")
    }
    if (!source_column$semantics$kind %in% c("integer", "double", "integer64")) {
      abort("invalid-view-query", sprintf("%s requires a numeric R column", operation))
    }
    if (!operation %in% c("minMaxScale", "roundNumber", "floorNumber", "ceilNumber")) {
      abort("internal-error", "the R numeric transform is unsupported")
    }
    digits <- signed_whole_number(digits, "digits", Inf)
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!is.null(new_name)) {
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
    }
    in_place <- is.null(new_name) || identical(new_name, old_name)
    if (!in_place && any(names(value) == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (!in_place && column_count >= maximum_columns) {
      abort("invalid-view-query", sprintf("%s exceeds the supported R column limit", operation))
    }
    result <- structural_snapshot(value, inspected$flavor, library)
    source_values <- result[[position]]
    transformed <- if (identical(operation, "minMaxScale")) {
      min_max_scale_values(source_values)
    } else if (identical(source_column$semantics$kind, "integer64")) {
      if (identical(operation, "roundNumber")) round_integer64_values(source_values, digits) else source_values
    } else {
      switch(
        operation,
        roundNumber = if (digits < -22) {
          round_coarse_double_values(source_values, digits)
        } else {
          base::round(source_values, digits = digits)
        },
        floorNumber = base::floor(source_values),
        ceilNumber = base::ceiling(source_values)
      )
    }
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) transformed <- unname(transformed)
      result <- library_assign(result, if (in_place) position else column_count + 1L, list(transformed),
        if (in_place) names(result) else c(names(result), new_name), library)
    } else if (in_place) {
      if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = transformed)
      } else {
        result[[position]] <- transformed
      }
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = new_name, value = transformed)
    } else {
      original_names <- names(result)
      result[[length(result) + 1L]] <- transformed
      names(result) <- c(original_names, new_name)
    }
    result
  }

  round_number_column_at <- function(value, position, old_name, digits = 0, new_name = NULL, library = "base") {
    transform_numeric_column_at(value, position, old_name, "roundNumber", digits, new_name, library)
  }

  min_max_scale_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_numeric_column_at(value, position, old_name, "minMaxScale", 0, new_name, library)
  }

  floor_number_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_numeric_column_at(value, position, old_name, "floorNumber", 0, new_name, library)
  }

  ceil_number_column_at <- function(value, position, old_name, new_name = NULL, library = "base") {
    transform_numeric_column_at(value, position, old_name, "ceilNumber", 0, new_name, library)
  }

  format_datetime_column_at <- function(value, position, old_name, format, new_name = NULL, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the formatDatetime column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the formatDatetime column name no longer matches the R dataframe")
    }
    if (!source_column$semantics$kind %in% c("date", "datetime", "clock_datetime")) {
      abort("invalid-view-query", "formatDatetime requires a Date, POSIXct or clock timestamp R column")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    format <- bounded_utf8(format, "format")
    if (identical(format, "")) {
      abort("invalid-view-query", "formatDatetime.format must be a non-empty string")
    }

    if (!is.null(new_name)) {
      new_name <- bounded_utf8(new_name, "new_name", maximum_name_bytes)
      if (identical(new_name, "")) abort("invalid-column-name", "new_name must not be empty")
      if (is_private_column_name(new_name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
    }
    in_place <- is.null(new_name) || identical(new_name, old_name)
    if (!in_place && any(attr(value, "names", exact = TRUE) == new_name)) {
      abort("column-name-collision", sprintf("new_name collides with an existing column: %s", new_name))
    }
    if (!in_place && column_count >= maximum_columns) {
      abort("invalid-view-query", "formatDatetime exceeds the supported R column limit")
    }
    result <- structural_snapshot(value, inspected$flavor, library)
    source_values <- result[[position]]
    check_output <- function(item, index) bounded_operation_output(item, "Format datetime")
    distinct_keys <- NULL
    start <- 1L
    if (identical(source_column$semantics$kind, "clock_datetime")) {
      transformed <- bounded_utf8_column(clock_format(source_values, format), check_output)
      format_count <- 0L
    } else {
      source_storage <- unique.default(unclass(source_values))
      distinct_keys <- match(unclass(source_values), source_storage)
      format_count <- length(source_storage)
      transformed <- rep.int(NA_character_, format_count)
    }
    while (start <= format_count) {
      end <- min(format_count, start + maximum_operation_output_chunk_rows - 1L)
      positions <- seq.int(start, end)
      numeric_chunk <- source_storage[positions]
      source_chunk <- if (identical(source_column$semantics$kind, "date")) {
        structure(numeric_chunk, class = "Date")
      } else {
        timezone <- source_column$semantics$timezone
        attributes(numeric_chunk) <- if (is.null(timezone)) {
          list(class = c("POSIXct", "POSIXt"))
        } else {
          list(class = c("POSIXct", "POSIXt"), tzone = timezone)
        }
        numeric_chunk
      }
      if (any(is.nan(numeric_chunk)) || any(!is.na(numeric_chunk) & !is.finite(numeric_chunk))) {
        abort("unsupported-cell", "formatDatetime cannot format a non-finite Date or POSIXct value")
      }
      present <- !is.na(numeric_chunk)
      if (
        identical(source_column$semantics$kind, "date") &&
          any(present & numeric_chunk != floor(numeric_chunk))
      ) {
        abort("unsupported-cell", "formatDatetime cannot format a fractional Date")
      }
      if (any(present)) {
        present_numeric <- numeric_chunk[present]
        present_source <- if (identical(source_column$semantics$kind, "date")) {
          structure(present_numeric, class = "Date")
        } else {
          timezone <- source_column$semantics$timezone
          attributes(present_numeric) <- if (is.null(timezone)) {
            list(class = c("POSIXct", "POSIXt"))
          } else {
            list(class = c("POSIXct", "POSIXt"), tzone = timezone)
          }
          present_numeric
        }
        if (identical(source_column$semantics$kind, "date")) {
          invisible(display_date_values(present_source, "formatDatetime source"))
        } else {
          invisible(
            display_datetime_values(
              present_source,
              source_column$semantics$timezone,
              "formatDatetime source"
            )
          )
        }
      }
      transformed_chunk <- tryCatch(
        if (identical(source_column$semantics$kind, "date")) {
          base::format.Date(source_chunk, format = format)
        } else {
          timezone <- source_column$semantics$timezone
          if (is.null(timezone) || identical(timezone, "")) timezone <- "UTC"
          base::format.POSIXct(source_chunk, format = format, tz = timezone, usetz = FALSE)
        },
        error = function(error) {
          abort("invalid-view-query", "formatDatetime could not apply the requested strftime format")
        }
      )
      if (!is.character(transformed_chunk) || length(transformed_chunk) != storage_length(source_chunk)) {
        abort("internal-error", "formatDatetime returned an invalid R text result")
      }
      if (any(present & is.na(transformed_chunk))) {
        abort("invalid-view-query", "formatDatetime returned a missing result for a present datetime")
      }
      transformed_chunk[!present] <- NA_character_
      transformed[positions] <- bounded_utf8_column(transformed_chunk, check_output)
      start <- end + 1L
    }
    if (!is.null(distinct_keys)) transformed <- transformed[distinct_keys]

    if (!identical(library, "base")) {
      target <- if (in_place) position else length(result) + 1L
      result <- library_assign(result, target, list(transformed), if (in_place) names(result) else c(names(result), new_name), library)
    } else if (in_place) {
      if (identical(inspected$flavor, "r.data.table")) {
        data.table::set(result, j = position, value = transformed)
      } else {
        result[[position]] <- transformed
      }
    } else if (identical(inspected$flavor, "r.data.table")) {
      result_classes <- class(result)
      class(result) <- NULL
      result_names <- attr(result, "names", exact = TRUE)
      result[[storage_length(result) + 1L]] <- transformed
      attr(result, "names") <- c(result_names, new_name)
      class(result) <- result_classes
      result <- repair_data_table_self_reference(result)
    } else {
      original_names <- attr(result, "names", exact = TRUE)
      result[[storage_length(result) + 1L]] <- transformed
      attr(result, "names") <- c(original_names, new_name)
    }
    result
  }

  integer64_fill_value <- function(text, label) {
    if (!requireNamespace("bit64", quietly = TRUE)) {
      abort("missing-package", "bit64 is required to fill an integer64 column")
    }
    parsed <- suppressWarnings(bit64::as.integer64(validate_integer64_text(text, label)))
    if (is.na(parsed)) {
      abort("invalid-view-value", sprintf("%s is not representable by bit64", label))
    }
    parsed
  }

  exact_integer64_median <- function(values) {
    if (!requireNamespace("bit64", quietly = TRUE)) {
      abort("missing-package", "bit64 is required to calculate an integer64 median")
    }
    ordered <- sort(values)
    count <- length(ordered)
    lower <- ordered[[(count + 1L) %/% 2L]]
    upper <- ordered[[(count + 2L) %/% 2L]]
    if (count %% 2L == 1L) return(lower)
    zero <- bit64::as.integer64(0L)
    two <- bit64::as.integer64(2L)
    midpoint <- if ((lower < zero && upper < zero) || (lower >= zero && upper >= zero)) {
      difference <- upper - lower
      if (!identical(as.character(difference %% two), "0")) {
        abort("invalid-view-value", "the integer64 median is not an integer")
      }
      lower + difference %/% two
    } else {
      total <- lower + upper
      if (!identical(as.character(total %% two), "0")) {
        abort("invalid-view-value", "the integer64 median is not an integer")
      }
      total %/% two
    }
    if (is.na(midpoint)) abort("invalid-view-value", "the integer64 median is outside the supported range")
    midpoint
  }

  safe_float_midpoint <- function(lower, upper) {
    if (lower == upper) return(lower)
    if (is.finite(lower) && is.finite(upper)) {
      return(base::mean.default(base::c(lower, upper)))
    }
    (lower + upper) / 2
  }

  fill_missing_value <- function(column, descriptor, replacement) {
    replacement <- exact_named_list_optional(
      replacement,
      "kind",
      "value",
      "replacement"
    )
    kind <- scalar_choice(
      replacement$kind,
      c("mean", "median", "mostFrequent", "string", "integer", "float", "decimal", "boolean", "date", "datetime"),
      "replacement$kind"
    )
    if (kind %in% c("mean", "median", "mostFrequent")) {
      if (!identical(names(replacement), "kind")) {
        abort("invalid-view-query", "a calculated replacement may not contain a value")
      }
    } else if (!setequal(names(replacement), c("kind", "value"))) {
      abort("invalid-view-query", "a typed replacement requires exactly one value")
    }

    semantic_kind <- descriptor$semantics$kind
    compatible <- switch(
      semantic_kind,
      character = kind %in% c("mostFrequent", "string"),
      factor = kind %in% c("mostFrequent", "string"),
      integer = kind %in% c("median", "integer"),
      integer64 = kind %in% c("median", "integer"),
      double = kind %in% c("mean", "median", "integer", "float"),
      logical = kind %in% c("mostFrequent", "boolean"),
      date = identical(kind, "date"),
      datetime = identical(kind, "datetime"),
      clock_datetime = identical(kind, "datetime"),
      FALSE
    )
    if (!compatible) {
      abort("invalid-view-query", "the replacement is incompatible with the selected R column")
    }

    missing <- is.na(column)
    if (kind %in% c("mean", "median", "mostFrequent") && !any(missing)) {
      return(list(column = column, addedFactorLevel = FALSE))
    }
    if (identical(kind, "mean")) {
      present <- column[!missing]
      if (length(present) == 0L) {
        abort("invalid-view-value", "the mean is unavailable because the selected column has no present values")
      }
      has_positive_infinity <- any(is.infinite(present) & present > 0)
      has_negative_infinity <- any(is.infinite(present) & present < 0)
      if (has_positive_infinity && has_negative_infinity) {
        abort("invalid-view-value", "the selected column has no usable numeric mean")
      }
      if (has_positive_infinity) {
        fill <- Inf
      } else if (has_negative_infinity) {
        fill <- -Inf
      } else {
        fill <- exact_binary64_mean(present)
      }
      result <- column
      result[missing] <- fill
      return(list(column = result, addedFactorLevel = FALSE))
    }
    if (identical(kind, "median")) {
      present <- column[!missing]
      if (length(present) == 0L) {
        abort("invalid-view-value", "the median is unavailable because the selected column has no present values")
      }
      fill <- if (identical(semantic_kind, "integer64")) {
        exact_integer64_median(present)
      } else {
        ordered <- sort(present)
        count <- length(ordered)
        lower <- ordered[[(count + 1L) %/% 2L]]
        upper <- ordered[[(count + 2L) %/% 2L]]
        midpoint <- safe_float_midpoint(as.double(lower), as.double(upper))
        if (is.nan(midpoint)) {
          abort("invalid-view-value", "the selected column has no usable numeric median")
        }
        if (identical(semantic_kind, "integer")) {
          if (!is.finite(midpoint) || midpoint != floor(midpoint)) {
            abort("invalid-view-value", "the integer median is not an integer")
          }
          midpoint <- as.integer(midpoint)
          if (is.na(midpoint)) abort("invalid-view-value", "the integer median is outside the R integer range")
        }
        midpoint
      }
      result <- column
      result[missing] <- fill
      return(list(column = result, addedFactorLevel = FALSE))
    }
    if (identical(kind, "mostFrequent")) {
      present <- column[!missing]
      if (length(present) == 0L) {
        abort(
          "invalid-view-value",
          "This column has no non-missing values. Choose a specific value."
        )
      }
      candidates <- unique(present)
      counts <- tabulate(match(present, candidates), nbins = length(candidates))
      winners <- which(counts == max(counts))
      if (length(winners) != 1L) {
        abort(
          "invalid-view-value",
          sprintf(
            "This column has no single most common value: %d values are tied. Choose a specific value.",
            length(winners)
          )
        )
      }
      result <- column
      result[missing] <- candidates[[winners[[1L]]]]
      return(list(column = result, addedFactorLevel = FALSE))
    }

    value <- replacement$value
    if (identical(semantic_kind, "character")) {
      fill <- bounded_utf8(value, "replacement$value")
      result <- column
      result[missing] <- fill
      return(list(column = result, addedFactorLevel = FALSE))
    }
    if (identical(semantic_kind, "factor")) {
      fill <- bounded_utf8(value, "replacement$value")
      if (!any(missing)) return(list(column = column, addedFactorLevel = FALSE))
      source_levels <- levels(column)
      added <- !fill %in% source_levels
      target_levels <- if (added) c(source_levels, fill) else source_levels
      result <- factor(as.character(column), levels = target_levels, ordered = is.ordered(column))
      result[missing] <- fill
      return(list(column = result, addedFactorLevel = added))
    }
    if (identical(semantic_kind, "integer")) {
      text <- normalize_integer_text(value, "replacement$value")
      numeric_value <- suppressWarnings(as.double(text))
      if (!is.finite(numeric_value) || numeric_value < -2147483647 || numeric_value > 2147483647) {
        abort("invalid-view-value", "replacement$value is outside the R integer range")
      }
      fill <- as.integer(numeric_value)
    } else if (identical(semantic_kind, "integer64")) {
      text <- normalize_integer_text(value, "replacement$value")
      fill <- integer64_fill_value(text, "replacement$value")
    } else if (identical(semantic_kind, "double")) {
      fill <- parse_finite_number(value, "replacement$value")
    } else if (identical(semantic_kind, "logical")) {
      fill <- parse_boolean(value, "replacement$value")
    } else if (identical(semantic_kind, "date")) {
      fill <- as.Date(as.double(parse_date_key(value, "replacement$value")), origin = "1970-01-01")
    } else if (identical(semantic_kind, "datetime")) {
      fill <- as.double(parse_datetime_key(value, descriptor$semantics, "replacement$value"))
    } else if (identical(semantic_kind, "clock_datetime")) {
      fill <- clock_parse_value(value, descriptor$semantics, "replacement$value")
    } else {
      abort("invalid-view-query", "the selected R column cannot be filled")
    }
    result <- column
    result[missing] <- fill
    list(column = result, addedFactorLevel = FALSE)
  }

  fill_missing_column_at <- function(value, position, old_name, replacement, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    descriptor <- inspected$descriptor$schema[[position]]
    if (!identical(descriptor$name, old_name)) {
      abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    filled <- fill_missing_value(value[[position]], descriptor, replacement)
    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) filled$column <- unname(filled$column)
      result <- library_assign(result, position, list(filled$column), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = filled$column)
    } else {
      result[[position]] <- filled$column
    }
    result
  }

  fill_missing_from_fallback_columns_at <- function(
    value,
    position,
    old_name,
    fallback_positions,
    fallback_names,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    target_descriptor <- inspected$descriptor$schema[[position]]
    if (!identical(target_descriptor$name, old_name)) {
      abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (
      !is.numeric(fallback_positions) ||
        anyNA(fallback_positions) ||
        any(!is.finite(fallback_positions)) ||
        any(fallback_positions != floor(fallback_positions)) ||
        length(fallback_positions) == 0L ||
        length(fallback_positions) > maximum_fill_fallback_columns ||
        any(fallback_positions < 1L) ||
        any(fallback_positions > column_count) ||
        anyDuplicated(fallback_positions) ||
        any(fallback_positions == position) ||
        !is.character(fallback_names) ||
        anyNA(fallback_names) ||
        length(fallback_names) != length(fallback_positions)
    ) {
      abort("invalid-view-query", "the fallback-column selection is invalid")
    }
    fallback_positions <- as.integer(fallback_positions)
    fallback_names <- vapply(seq_along(fallback_names), function(index) {
      name <- bounded_utf8(fallback_names[[index]], sprintf("fallback_names[[%d]]", index), maximum_name_bytes)
      if (is_private_column_name(name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      if (!identical(inspected$descriptor$schema[[fallback_positions[[index]]]]$name, name)) {
        abort("stale-column", "a fallback column name no longer matches the R dataframe")
      }
      name
    }, character(1L), USE.NAMES = FALSE)

    target_kind <- target_descriptor$semantics$kind
    compatible_fallback_kind <- function(fallback_kind) {
      if (target_kind %in% c("character", "factor")) return(fallback_kind %in% c("character", "factor"))
      if (target_kind %in% c("integer", "integer64")) return(fallback_kind %in% c("integer", "integer64"))
      identical(fallback_kind, target_kind) && target_kind %in% c("double", "logical", "date", "datetime", "clock_datetime")
    }
    fallback_descriptors <- lapply(fallback_positions, function(fallback_position) {
      descriptor <- inspected$descriptor$schema[[fallback_position]]
      if (
        !compatible_fallback_kind(descriptor$semantics$kind) ||
          (identical(target_kind, "clock_datetime") &&
            (!identical(descriptor$semantics$clock, target_descriptor$semantics$clock) ||
              !identical(descriptor$semantics$precision, target_descriptor$semantics$precision)))
      ) {
        abort(
          "invalid-view-query",
          sprintf("fallback column %s is incompatible with the selected R column", descriptor$name)
        )
      }
      descriptor
    })

    result_values <- value[[position]]
    if (identical(target_kind, "factor")) {
      result_text <- as.character(result_values)
      target_levels <- levels(result_values)
      for (index in seq_along(fallback_positions)) {
        fallback_text <- as.character(value[[fallback_positions[[index]]]])
        use <- is.na(result_text) & !is.na(fallback_text)
        if (!any(use)) next
        additions <- unique(fallback_text[use])
        additions <- additions[!additions %in% target_levels]
        if (length(target_levels) + length(additions) > maximum_factor_levels) {
          abort("factor-levels-too-large", sprintf("the filled factor has more than %d levels", maximum_factor_levels))
        }
        target_levels <- c(target_levels, additions)
        result_text[use] <- fallback_text[use]
      }
      result_values <- factor(result_text, levels = target_levels, ordered = is.ordered(result_values))
    } else {
      for (index in seq_along(fallback_positions)) {
        fallback_values <- value[[fallback_positions[[index]]]]
        use <- is.na(result_values) & !is.na(fallback_values)
        if (!any(use)) next
        fallback_kind <- fallback_descriptors[[index]]$semantics$kind
        converted <- if (identical(target_kind, "character")) {
          as.character(fallback_values[use])
        } else if (identical(target_kind, "integer") && identical(fallback_kind, "integer64")) {
          if (!requireNamespace("bit64", quietly = TRUE)) {
            abort("missing-package", "bit64 is required to fill an integer column from integer64")
          }
          selected <- fallback_values[use]
          minimum <- bit64::as.integer64("-2147483647")
          maximum <- bit64::as.integer64("2147483647")
          if (any(selected < minimum | selected > maximum)) {
            abort("invalid-view-value", "a fallback integer64 value is outside the R integer range")
          }
          as.integer(as.character(selected))
        } else if (identical(target_kind, "integer64") && identical(fallback_kind, "integer")) {
          if (!requireNamespace("bit64", quietly = TRUE)) {
            abort("missing-package", "bit64 is required to fill an integer64 column")
          }
          bit64::as.integer64(fallback_values[use])
        } else {
          fallback_values[use]
        }
        result_values[use] <- converted
      }
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
      result <- library_assign(result, position, list(result_values), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = result_values)
    } else {
      result[[position]] <- result_values
    }
    result
  }

  fill_directional_values <- function(values, row_positions, direction, max_gap = NULL) {
    if (!direction %in% c("forward", "backward")) {
      stop("Open Wrangler received an invalid directional fill", call. = FALSE)
    }
    if (
      !is.null(max_gap) && (
        length(max_gap) != 1L || !is.numeric(max_gap) || is.na(max_gap) ||
          !is.finite(max_gap) || max_gap < 1 || max_gap > 1000000 || max_gap != floor(max_gap)
      )
    ) {
      stop("Open Wrangler received an invalid maximum gap", call. = FALSE)
    }
    result_values <- values
    ordered_missing <- is.na(result_values[row_positions])
    if (length(ordered_missing) > 0L && any(ordered_missing)) {
      runs <- rle(ordered_missing)
      run_ends <- cumsum(runs$lengths)
      run_starts <- run_ends - runs$lengths + 1L
      missing_runs <- which(runs$values)
      for (run_index in missing_runs) {
        run_length <- runs$lengths[[run_index]]
        if (!is.null(max_gap) && run_length > max_gap) next
        start <- run_starts[[run_index]]
        end <- run_ends[[run_index]]
        donor <- if (identical(direction, "forward")) start - 1L else end + 1L
        if (donor < 1L || donor > length(row_positions)) next
        donor_position <- row_positions[[donor]]
        if (is.na(result_values[donor_position])) next
        result_values[row_positions[start:end]] <- result_values[donor_position]
      }
    }
    result_values
  }

  fill_missing_directional_at <- function(
    value,
    position,
    old_name,
    order_positions,
    order_names,
    order_directions,
    order_nulls,
    direction,
    max_gap = NULL,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    target_descriptor <- inspected$descriptor$schema[[position]]
    if (!identical(target_descriptor$name, old_name)) {
      abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (
      !is.numeric(order_positions) ||
        anyNA(order_positions) ||
        any(!is.finite(order_positions)) ||
        any(order_positions != floor(order_positions)) ||
        length(order_positions) == 0L ||
        length(order_positions) > min(maximum_sort_rules, column_count) ||
        any(order_positions < 1L) ||
        any(order_positions > column_count) ||
        anyDuplicated(order_positions) ||
        any(order_positions == position) ||
        !is.character(order_names) ||
        anyNA(order_names) ||
        length(order_names) != length(order_positions) ||
        !is.character(order_directions) ||
        anyNA(order_directions) ||
        length(order_directions) != length(order_positions) ||
        any(!order_directions %in% c("asc", "desc")) ||
        !is.character(order_nulls) ||
        anyNA(order_nulls) ||
        length(order_nulls) != length(order_positions) ||
        any(!order_nulls %in% c("first", "last"))
    ) {
      abort("invalid-view-query", "the directional ordering selection is invalid")
    }
    order_positions <- as.integer(order_positions)
    order_names <- vapply(seq_along(order_names), function(index) {
      name <- bounded_utf8(order_names[[index]], sprintf("order_names[[%d]]", index), maximum_name_bytes)
      if (!identical(inspected$descriptor$schema[[order_positions[[index]]]]$name, name)) {
        abort("stale-column", "a directional ordering column no longer matches the R dataframe")
      }
      name
    }, character(1L), USE.NAMES = FALSE)
    direction <- scalar_choice(direction, c("forward", "backward"), "direction")
    if (!is.null(max_gap)) {
      max_gap <- whole_number(max_gap, "max_gap", maximum_fill_directional_gap)
      if (max_gap < 1L) abort("invalid-range", "max_gap must be positive")
      max_gap <- as.integer(max_gap)
    }

    if (!identical(library, "base")) {
      keys <- list()
      directions <- integer()
      for (index in seq_along(order_positions)) {
        column <- value[[order_positions[[index]]]]
        missing <- is.na(column)
        keys <- c(keys, list(if (identical(order_nulls[[index]], "first")) !missing else missing, column))
        directions <- c(directions, 1L, if (identical(order_directions[[index]], "desc")) -1L else 1L)
      }
      row_positions <- library_order(keys, directions, library, integer64_as_character)
    } else {
      row_positions <- seq_len(inspected$descriptor$shape$rows)
      for (rule_index in rev(seq_along(order_positions))) {
        rule_position <- order_positions[[rule_index]]
        column <- value[[rule_position]][row_positions]
        missing <- is.na(column)
        missing_positions <- row_positions[missing]
        present_positions <- which(!missing)
        present_order <- order_present_values(
          column[present_positions],
          inspected$descriptor$schema[[rule_position]]$semantics,
          identical(order_directions[[rule_index]], "desc")
        )
        ordered_present <- row_positions[present_positions[present_order]]
        row_positions <- if (identical(order_nulls[[rule_index]], "first")) {
          c(missing_positions, ordered_present)
        } else {
          c(ordered_present, missing_positions)
        }
      }
    }

    result_values <- fill_directional_values(value[[position]], row_positions, direction, max_gap)

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
      result <- library_assign(result, position, list(result_values), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = result_values)
    } else {
      result[[position]] <- result_values
    }
    result
  }

  interpolate_subnormal_units <- function(anchor, difference, weight, unit) {
    # Existing gap owner supplies exact subnormal units and the original binary64 weight.
    direction <- if (difference < 0) -1 else 1
    magnitude <- abs(difference)
    product <- magnitude * weight
    if (product < 0.5) {
      if (anchor == 0) return(if (direction < 0) -abs(anchor) else abs(anchor))
      return(anchor * unit)
    }

    # Dekker's splitter is 2^27 + 1; unequal subnormal anchors give |difference| < 2^53.
    # Here product >= 0.5 implies weight >= 2^-54, keeping nonzero product-residual intermediates normal.
    split <- 134217729 * magnitude
    high_magnitude <- split - (split - magnitude)
    low_magnitude <- magnitude - high_magnitude
    split <- 134217729 * weight
    high_weight <- split - (split - weight)
    low_weight <- weight - high_weight
    error <- low_magnitude * low_weight -
      (((product - high_magnitude * high_weight) - low_magnitude * high_weight) -
        high_magnitude * low_weight)

    nearest <- round(product)
    retained <- anchor + direction * nearest
    fraction <- product - nearest
    # Keep the multiplication residual separate at either half-unit boundary.
    above <- (fraction - 0.5) + error
    below <- (fraction + 0.5) + error
    negative <- retained < 0 ||
      (retained == 0 && direction * (fraction + error) < 0)
    if (above > 0 || (above == 0 && retained %% 2 != 0)) {
      retained <- retained + direction
    } else if (below < 0 || (below == 0 && retained %% 2 != 0)) {
      retained <- retained - direction
    }
    if (retained == 0) return(if (negative) -abs(retained) else abs(retained))
    retained * unit
  }

  fill_missing_linear_interpolation_at <- function(
    value,
    position,
    old_name,
    coordinate_position,
    coordinate_name,
    max_gap = NULL,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    coordinate_position <- whole_number(coordinate_position, "coordinate column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
    }
    if (coordinate_position < 1L || coordinate_position > column_count) {
      abort("stale-column", "the interpolation coordinate position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    coordinate_position <- as.integer(coordinate_position)
    if (identical(position, coordinate_position)) {
      abort("invalid-view-query", "the fill target cannot also be the interpolation coordinate")
    }
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    coordinate_name <- bounded_utf8(coordinate_name, "coordinate_name", maximum_name_bytes)
    target_descriptor <- inspected$descriptor$schema[[position]]
    coordinate_descriptor <- inspected$descriptor$schema[[coordinate_position]]
    if (!identical(target_descriptor$name, old_name)) {
      abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
    }
    if (!identical(coordinate_descriptor$name, coordinate_name)) {
      abort("stale-column", "the interpolation coordinate name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name) || is_private_column_name(coordinate_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (!identical(target_descriptor$semantics$kind, "double")) {
      abort("invalid-view-query", "linear interpolation requires a floating-point R target column")
    }
    coordinate_kind <- coordinate_descriptor$semantics$kind
    if (!coordinate_kind %in% c("integer", "double", "date", "datetime", "clock_datetime")) {
      abort("invalid-view-query", "linear interpolation requires a numeric, Date, POSIXct or clock timestamp coordinate column")
    }
    if (!is.null(max_gap)) {
      max_gap <- whole_number(max_gap, "max_gap", maximum_fill_directional_gap)
      if (max_gap < 1L) abort("invalid-range", "max_gap must be positive")
      max_gap <- as.integer(max_gap)
    }

    coordinate_values <- if (identical(coordinate_kind, "clock_datetime")) {
      clock_offsets(value[[coordinate_position]])
    } else {
      as.double(value[[coordinate_position]])
    }
    if (anyNA(coordinate_values) || any(!is.finite(coordinate_values))) {
      abort("invalid-view-value", "every interpolation coordinate must be present and finite")
    }
    if (anyDuplicated(coordinate_values)) {
      abort("invalid-view-value", "interpolation coordinates must be unique")
    }
    row_positions <- if (identical(library, "base")) order(coordinate_values, method = "radix") else {
      library_order(list(coordinate_values), 1L, library, integer64_as_character)
    }
    result_values <- value[[position]]
    ordered_values <- result_values[row_positions]
    ordered_missing <- is.na(ordered_values)
    if (length(ordered_missing) > 0L && any(ordered_missing)) {
      runs <- rle(ordered_missing)
      run_ends <- cumsum(runs$lengths)
      run_starts <- run_ends - runs$lengths + 1L
      for (run_index in which(runs$values)) {
        run_length <- runs$lengths[[run_index]]
        if (!is.null(max_gap) && run_length > max_gap) next
        start <- run_starts[[run_index]]
        end <- run_ends[[run_index]]
        left <- start - 1L
        right <- end + 1L
        if (left < 1L || right > length(row_positions)) next
        left_value <- ordered_values[[left]]
        right_value <- ordered_values[[right]]
        if (!is.finite(left_value) || !is.finite(right_value)) next
        subnormal_gap <- abs(left_value) < .Machine$double.xmin &&
          abs(right_value) < .Machine$double.xmin && left_value != right_value
        if (subnormal_gap) {
          subnormal_unit <- .Machine$double.xmin * .Machine$double.eps
          subnormal_anchor <- left_value / subnormal_unit
          subnormal_difference <- right_value / subnormal_unit - subnormal_anchor
        }

        left_coordinate <- coordinate_values[[row_positions[[left]]]]
        right_coordinate <- coordinate_values[[row_positions[[right]]]]
        coordinate_width <- right_coordinate - left_coordinate
        scaled <- !is.finite(coordinate_width)
        if (scaled) {
          coordinate_scale <- max(abs(left_coordinate), abs(right_coordinate))
          scaled_left <- left_coordinate / coordinate_scale
          scaled_right <- right_coordinate / coordinate_scale
          coordinate_width <- scaled_right - scaled_left
        }
        if (!is.finite(coordinate_width) || coordinate_width <= 0) {
          abort("invalid-view-value", "interpolation coordinates cannot be represented safely")
        }
        for (ordered_index in start:end) {
          coordinate <- coordinate_values[[row_positions[[ordered_index]]]]
          weight <- if (scaled) {
            (coordinate / coordinate_scale - scaled_left) / coordinate_width
          } else {
            (coordinate - left_coordinate) / coordinate_width
          }
          if (!is.finite(weight) || weight <= 0 || weight >= 1) {
            abort("invalid-view-value", "interpolation coordinates cannot be represented safely")
          }
          interpolated <- if (weight == 0.5) {
            safe_float_midpoint(left_value, right_value)
          } else if (subnormal_gap) {
            interpolate_subnormal_units(subnormal_anchor, subnormal_difference, weight, subnormal_unit)
          } else if (sign(left_value) == sign(right_value)) {
            left_value + (right_value - left_value) * weight
          } else {
            left_value * (1 - weight) + right_value * weight
          }
          if (!is.finite(interpolated)) {
            abort("invalid-view-value", "linear interpolation produced a non-finite value")
          }
          result_values[[row_positions[[ordered_index]]]] <- interpolated
        }
      }
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
      result <- library_assign(result, position, list(result_values), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = result_values)
    } else {
      result[[position]] <- result_values
    }
    result
  }

  fill_missing_grouped_statistic_at <- function(
    value,
    position,
    old_name,
    key_positions,
    key_names,
    statistic,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the fill-missing column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    target_descriptor <- inspected$descriptor$schema[[position]]
    if (!identical(target_descriptor$name, old_name)) {
      abort("stale-column", "the fill-missing column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (
      !is.numeric(key_positions) ||
        anyNA(key_positions) ||
        any(!is.finite(key_positions)) ||
        any(key_positions != floor(key_positions)) ||
        length(key_positions) == 0L ||
        length(key_positions) > column_count ||
        any(key_positions < 1L) ||
        any(key_positions > column_count) ||
        anyDuplicated(key_positions) ||
        any(key_positions == position) ||
        !is.character(key_names) ||
        anyNA(key_names) ||
        length(key_names) != length(key_positions)
    ) {
      abort("invalid-view-query", "the grouped-fill key selection is invalid")
    }
    key_positions <- as.integer(key_positions)
    supported_key_kinds <- c(
      "character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime"
    )
    key_names <- vapply(seq_along(key_names), function(index) {
      name <- bounded_utf8(key_names[[index]], sprintf("key_names[[%d]]", index), maximum_name_bytes)
      if (is_private_column_name(name)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      descriptor <- inspected$descriptor$schema[[key_positions[[index]]]]
      if (!identical(descriptor$name, name)) {
        abort("stale-column", "a grouped-fill key no longer matches the R dataframe")
      }
      if (!descriptor$semantics$kind %in% supported_key_kinds) {
        abort("invalid-view-query", sprintf("R %s columns cannot be used as grouped-fill keys", descriptor$semantics$kind))
      }
      name
    }, character(1L), USE.NAMES = FALSE)
    statistic <- scalar_choice(statistic, c("median", "mean", "mostFrequent"), "statistic")
    target_kind <- target_descriptor$semantics$kind
    compatible <- switch(
      statistic,
      mean = identical(target_kind, "double"),
      median = target_kind %in% c("integer", "integer64", "double"),
      mostFrequent = target_kind %in% c("character", "factor", "logical"),
      FALSE
    )
    if (!compatible) {
      abort("invalid-view-query", "the grouped statistic is incompatible with the selected R column")
    }

    result_values <- value[[position]]
    if (length(result_values) > 0L && anyNA(result_values)) {
      evaluate_group <- function(group_rows) {
        missing_rows <- group_rows[is.na(result_values[group_rows])]
        if (length(missing_rows) == 0L) return(NULL)
        present <- result_values[group_rows[!is.na(result_values[group_rows])]]
        if (length(present) == 0L) return(NULL)

        fill <- NULL
        if (identical(statistic, "mean")) {
          has_positive_infinity <- any(is.infinite(present) & present > 0)
          has_negative_infinity <- any(is.infinite(present) & present < 0)
          if (has_positive_infinity && has_negative_infinity) return(NULL)
          if (has_positive_infinity) {
            fill <- Inf
          } else if (has_negative_infinity) {
            fill <- -Inf
          } else {
            fill <- exact_binary64_mean(present)
          }
        } else if (identical(statistic, "median")) {
          fill <- if (identical(target_kind, "integer64")) {
            exact_integer64_median(present)
          } else {
            ordered <- sort(present)
            count <- length(ordered)
            lower <- ordered[[(count + 1L) %/% 2L]]
            upper <- ordered[[(count + 2L) %/% 2L]]
            midpoint <- if (count %% 2L == 1L) {
              lower
            } else if (identical(target_kind, "double")) {
              safe_float_midpoint(lower, upper)
            } else {
              lower / 2 + upper / 2
            }
            if (is.nan(midpoint)) return(NULL)
            if (identical(target_kind, "integer")) {
              if (!is.finite(midpoint) || midpoint != floor(midpoint)) {
                abort("invalid-view-value", "a grouped integer median is not an integer")
              }
              midpoint <- as.integer(midpoint)
              if (is.na(midpoint)) {
                abort("invalid-view-value", "a grouped integer median is outside the R integer range")
              }
            }
            midpoint
          }
        } else {
          candidates <- unique(present)
          counts <- tabulate(match(present, candidates), nbins = length(candidates))
          winners <- which(counts == max(counts))
          if (length(winners) != 1L) return(NULL)
          fill <- candidates[[winners[[1L]]]]
        }
        list(rows = missing_rows, value = fill)
      }
      fills <- if (identical(library, "base")) {
        semantics <- lapply(key_positions, function(index) inspected$descriptor$schema[[index]]$semantics)
        lapply(group_rows(value, key_positions, semantics), evaluate_group)
      } else {
        library_group_apply(lapply(key_positions, function(index) value[[index]]), library, evaluate_group, integer64_as_character)
      }
      for (fill in fills) if (!is.null(fill)) result_values[fill$rows] <- fill$value
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      if (!identical(inspected$flavor, "r.tibble")) result_values <- unname(result_values)
      result <- library_assign(result, position, list(result_values), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = result_values)
    } else {
      result[[position]] <- result_values
    }
    result
  }

  cast_text_source <- function(column, kind, label) {
    values <- if (identical(kind, "factor")) as.character(column) else column
    if (!is.character(values)) {
      abort("internal-error", sprintf("%s did not resolve to text", label))
    }
    bounded_utf8_column(values, function(item, index) bounded_utf8(item, sprintf("%s value %d", label, index)))
  }

  cast_string_values <- function(column, semantics, label) {
    kind <- semantics$kind
    values <- if (kind %in% c("character", "factor")) {
      cast_text_source(column, kind, label)
    } else if (identical(kind, "logical")) {
      ifelse(is.na(column), NA_character_, ifelse(column, "TRUE", "FALSE"))
    } else if (identical(kind, "integer")) {
      as.character(column)
    } else if (identical(kind, "integer64")) {
      as.character(column)
    } else if (identical(kind, "double")) {
      vapply(seq_along(column), function(index) {
        value <- column[[index]]
        if (is.nan(value)) return("NaN")
        if (is.na(value)) return(NA_character_)
        if (is.infinite(value)) return(if (value < 0) "-Inf" else "Inf")
        exact_double(value)
      }, character(1L), USE.NAMES = FALSE)
    } else if (identical(kind, "date")) {
      pad_iso_years(format(column, format = "%Y-%m-%d"))
    } else if (identical(kind, "datetime")) {
      format_iso_datetime(column, "UTC", utc_suffix = TRUE)
    } else if (identical(kind, "clock_datetime")) {
      clock_display(column)
    } else if (identical(kind, "difftime")) {
      display_difftime_values(unclass(column), semantics$units, label)
    } else {
      abort("internal-error", "castColumn encountered an unknown R source kind")
    }
    bounded_utf8_column(values, function(item, index) bounded_utf8(item, sprintf("%s result %d", label, index)))
  }

  cast_date_text <- function(values) {
    result <- structure(rep(NA_real_, length(values)), class = "Date")
    valid <- !is.na(values) & grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", values, perl = TRUE)
    if (any(valid)) {
      result[valid] <- suppressWarnings(as.Date(values[valid], format = "%Y-%m-%d"))
    }
    cast_canonical_dates(result)
  }

  cast_fixed_date_text <- function(values, input_format) {
    native_format <- switch(input_format,
      "DD/MM/YYYY" = "%d/%m/%Y",
      "MM/DD/YYYY" = "%m/%d/%Y",
      "YYYY-MM-DD" = "%Y-%m-%d"
    )
    iso <- identical(input_format, "YYYY-MM-DD")
    pattern <- if (iso) "^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z" else "^[0-9]{2}/[0-9]{2}/[0-9]{4}\\z"
    positive_year <- if (iso) !startsWith(values, "0000-") else !endsWith(values, "/0000")
    valid <- !is.na(values) & nchar(values, type = "bytes") == 10L &
      grepl(pattern, values, perl = TRUE) & positive_year
    result <- structure(rep(NA_real_, length(values)), class = "Date")
    if (any(valid)) {
      parsed <- suppressWarnings(as.Date(values[valid], format = native_format))
      # Components keep four-digit years, which glibc strftime does not pad before 1000.
      parts <- as.POSIXlt(parsed)
      year <- parts$year + 1900L
      month <- parts$mon + 1L
      rendered <- switch(input_format,
        "DD/MM/YYYY" = sprintf("%02d/%02d/%04d", parts$mday, month, year),
        "MM/DD/YYYY" = sprintf("%02d/%02d/%04d", month, parts$mday, year),
        "YYYY-MM-DD" = sprintf("%04d-%02d-%02d", year, month, parts$mday)
      )
      matches <- !is.na(parsed) & rendered == values[valid]
      parsed[!matches] <- as.Date(NA_character_)
      result[valid] <- parsed
    }
    result
  }

  cast_canonical_dates <- function(values) {
    result <- values
    present <- !is.na(result)
    if (!any(present)) return(result)
    days <- as.double(unclass(result[present]))
    distinct <- unique.default(days)
    dates <- structure(distinct, class = "Date")
    rendered <- pad_iso_years(format(dates, format = "%Y-%m-%d"))
    canonical <- grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", rendered, perl = TRUE) &
      !startsWith(rendered, "0000-")
    if (any(canonical)) {
      reparsed <- suppressWarnings(as.Date(rendered[canonical], format = "%Y-%m-%d"))
      canonical[canonical] <- !is.na(reparsed) & reparsed == dates[canonical]
    }
    result[which(present)[!canonical[match(days, distinct)]]] <- as.Date(NA_character_)
    result
  }

  cast_canonical_datetimes <- function(values) {
    result <- values
    present <- !is.na(result)
    if (!any(present)) return(result)
    rendered <- pad_iso_years(format(result[present], tz = "UTC", format = "%Y-%m-%dT%H:%M:%OS6", usetz = FALSE))
    canonical <- grepl(
      "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{6}\\z",
      rendered,
      perl = TRUE
    ) & !startsWith(rendered, "0000-")
    result[which(present)[!canonical]] <- as.POSIXct(NA_real_, origin = "1970-01-01", tz = "UTC")
    result
  }

  cast_datetime_text <- function(values) {
    result <- structure(
      rep(NA_real_, length(values)),
      class = c("POSIXct", "POSIXt"),
      tzone = "UTC"
    )
    date_values <- !is.na(values) & grepl("^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z", values, perl = TRUE)
    if (any(date_values)) {
      parsed_dates <- suppressWarnings(as.Date(values[date_values], format = "%Y-%m-%d"))
      result[date_values] <- as.POSIXct(parsed_dates, tz = "UTC")
    }
    datetime_values <- !is.na(values) & grepl(
      "^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,6})?Z?\\z",
      values,
      perl = TRUE
    )
    if (any(datetime_values)) {
      normalized <- sub(" ", "T", values[datetime_values], fixed = TRUE)
      normalized <- sub("Z$", "", normalized, perl = TRUE)
      parsed <- suppressWarnings(strptime(normalized, format = "%Y-%m-%dT%H:%M:%OS", tz = "UTC"))
      result[datetime_values] <- as.POSIXct(parsed, tz = "UTC")
    }
    cast_canonical_datetimes(result)
  }

  cast_number_sources <- c("logical", "integer", "integer64", "double", "character", "factor")
  cast_calendar_sources <- c("character", "factor", "date", "datetime", "clock_datetime")
  cast_source_labels <- c(
    logical = "Boolean", integer = "Integer", integer64 = "Integer", double = "Float", character = "Text",
    factor = "Text", date = "Date", datetime = "Datetime", clock_datetime = "Datetime", difftime = "Duration"
  )
  cast_target_labels <- c(
    string = "Text", integer = "Integer", float = "Float", boolean = "Boolean", date = "Date", datetime = "Datetime"
  )

  cast_trimmed_text <- function(column, kind, label) {
    trimws(cast_text_source(column, kind, label), whitespace = "[ \t\r\n]")
  }

  cast_column_values <- function(column, semantics, raw_type, dtype, label, input_format = NULL) {
    source_kind <- semantics$kind
    supported_sources <- switch(
      dtype,
      string = c(union(cast_number_sources, cast_calendar_sources), "difftime"),
      integer = cast_number_sources,
      float = cast_number_sources,
      boolean = cast_number_sources,
      date = cast_calendar_sources,
      datetime = cast_calendar_sources
    )
    if (!source_kind %in% supported_sources) {
      source_label <- cast_source_labels[source_kind]
      abort(
        "invalid-view-query",
        sprintf(
          "Convert type cannot turn %s into %s.",
          if (is.na(source_label)) "values of this column type" else paste(source_label, "values"),
          cast_target_labels[[dtype]]
        )
      )
    }

    if (!is.null(input_format)) {
      dates <- cast_fixed_date_text(cast_text_source(column, source_kind, label), input_format)
      return(cast_canonical_datetimes(as.POSIXct(dates, tz = "UTC")))
    }

    if (identical(dtype, "string")) return(cast_string_values(column, semantics, label))
    if (identical(dtype, "integer")) {
      if (identical(source_kind, "integer64") || identical(source_kind, "integer")) return(column)
      if (identical(source_kind, "logical") || identical(source_kind, "double")) {
        return(suppressWarnings(as.integer(column)))
      }
      text <- cast_trimmed_text(column, source_kind, label)
      result <- rep.int(NA_integer_, length(text))
      valid <- grepl("^[+-]?[0-9]+\\z", text, perl = TRUE)
      result[valid] <- suppressWarnings(as.integer(text[valid]))
      return(result)
    }
    if (identical(dtype, "float")) {
      if (identical(source_kind, "double")) return(column)
      if (source_kind %in% c("logical", "integer")) return(as.double(column))
      if (identical(source_kind, "integer64")) return(suppressWarnings(integer64_as_double(column, ensure_integer64_bindings())))
      text <- cast_trimmed_text(column, source_kind, label)
      result <- rep.int(NA_real_, length(text))
      valid <- grepl("^[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?\\z", text, perl = TRUE)
      result[valid] <- as.double(text[valid])
      result[!is.finite(result)] <- NA_real_
      return(result)
    }
    if (identical(dtype, "boolean")) {
      if (identical(source_kind, "logical")) return(column)
      if (source_kind %in% c("integer", "double")) return(as.logical(column))
      if (identical(source_kind, "integer64")) return(as.logical(suppressWarnings(integer64_as_double(column, ensure_integer64_bindings()))))
      text <- cast_trimmed_text(column, source_kind, label)
      result <- rep.int(NA, length(text))
      result[grepl("^[Tt][Rr][Uu][Ee]\\z", text, perl = TRUE)] <- TRUE
      result[grepl("^[Ff][Aa][Ll][Ss][Ee]\\z", text, perl = TRUE)] <- FALSE
      return(result)
    }
    if (identical(dtype, "date")) {
      if (identical(source_kind, "date")) return(cast_canonical_dates(column))
      if (identical(source_kind, "datetime")) return(cast_canonical_dates(as.Date(column, tz = "UTC")))
      if (identical(source_kind, "clock_datetime")) return(cast_canonical_dates(clock::as_date(column)))
      return(cast_date_text(cast_text_source(column, source_kind, label)))
    }
    if (identical(dtype, "datetime")) {
      if (identical(source_kind, "clock_datetime")) return(column)
      if (identical(source_kind, "datetime")) {
        return(cast_canonical_datetimes(
          structure(as.double(column), class = c("POSIXct", "POSIXt"), tzone = "UTC")
        ))
      }
      if (identical(source_kind, "date")) {
        return(cast_canonical_datetimes(as.POSIXct(cast_canonical_dates(column), tz = "UTC")))
      }
      return(cast_datetime_text(cast_text_source(column, source_kind, label)))
    }
    abort("internal-error", "castColumn encountered an unknown target dtype")
  }

  cast_column_at <- function(value, position, old_name, dtype, input_format = NULL, library = "base") {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    position <- whole_number(position, "column position", column_count)
    if (position < 1L || position > column_count) {
      abort("stale-column", "the cast column position no longer matches the R dataframe")
    }
    position <- as.integer(position)
    old_name <- bounded_utf8(old_name, "old_name", maximum_name_bytes)
    source_column <- inspected$descriptor$schema[[position]]
    if (!identical(source_column$name, old_name)) {
      abort("stale-column", "the cast column name no longer matches the R dataframe")
    }
    if (is_private_column_name(old_name)) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (
      !is.character(dtype) ||
        length(dtype) != 1L ||
        is.na(dtype) ||
        !dtype %in% c("string", "integer", "float", "boolean", "date", "datetime")
    ) {
      abort("invalid-view-query", "dtype must be one of: boolean, date, datetime, float, integer, string")
    }
    if (!is.null(input_format)) {
      if (!identical(dtype, "datetime") || !is.character(input_format) ||
          length(input_format) != 1L || is.na(input_format) ||
          !input_format %in% c("DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD")) {
        abort("invalid-view-query", "inputFormat requires Datetime and a supported fixed date layout")
      }
      if (!identical(source_column$semantics$kind, "character")) {
        abort("invalid-view-query", "castColumn inputFormat requires a character source column")
      }
    }
    source_key <- if (identical(inspected$flavor, "r.data.table")) {
      data.table::key(value) %||% character()
    } else {
      character()
    }
    retained_key <- source_key[seq_len(match(old_name, source_key, nomatch = length(source_key) + 1L) - 1L)]

    result <- structural_snapshot(value, inspected$flavor, library)
    converted <- cast_column_values(
      result[[position]],
      source_column$semantics,
      source_column$rawType,
      dtype,
      "castColumn",
      input_format
    )
    if (!identical(library, "base")) {
      result <- library_assign(result, position, list(converted), names(result), library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      data.table::set(result, j = position, value = converted)
      if (!identical(data.table::key(result) %||% character(), retained_key)) {
        abort("internal-error", "castColumn changed a retained data.table key")
      }
    } else {
      result[[position]] <- converted
    }
    result
  }

  drop_columns_at <- function(value, positions, expected_names, library = "base") {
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
        length(positions) == 0L ||
        any(positions < 1L) ||
        any(positions > column_count) ||
        anyDuplicated(positions)
    ) {
      abort("stale-column", "the drop column positions no longer match the R dataframe")
    }
    positions <- as.integer(positions)
    if (!is.character(expected_names) || length(expected_names) != length(positions) || anyNA(expected_names)) {
      abort("stale-column", "the drop column names no longer match the R dataframe")
    }
    expected_names <- vapply(seq_along(expected_names), function(index) {
      bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (!identical(names(value)[positions], expected_names)) {
      abort("stale-column", "the drop column names no longer match the R dataframe")
    }
    if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }
    if (length(positions) >= column_count) {
      abort("invalid-view-query", "dropColumns must leave at least one visible column")
    }

    keep_positions <- without_values(seq_len(column_count), positions)
    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      result <- library_columns(result, keep_positions, library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      result <- result[, keep_positions, with = FALSE]
    } else {
      for (position in sort(positions, decreasing = TRUE)) result[[position]] <- NULL
    }
    result
  }

  select_columns_at <- function(value, positions, expected_names, library = "base") {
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
        length(positions) == 0L ||
        any(positions < 1L) ||
        any(positions > column_count) ||
        anyDuplicated(positions)
    ) {
      abort("stale-column", "the selected column positions no longer match the R dataframe")
    }
    positions <- as.integer(positions)
    if (!is.character(expected_names) || length(expected_names) != length(positions) || anyNA(expected_names)) {
      abort("stale-column", "the selected column names no longer match the R dataframe")
    }
    expected_names <- vapply(seq_along(expected_names), function(index) {
      bounded_utf8(expected_names[[index]], sprintf("expected_names[[%d]]", index), maximum_name_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (!identical(names(value)[positions], expected_names)) {
      abort("stale-column", "the selected column names no longer match the R dataframe")
    }
    if (any(vapply(expected_names, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
      abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
    }

    result <- structural_snapshot(value, inspected$flavor, library)
    if (!identical(library, "base")) {
      result <- library_columns(result, positions, library)
    } else if (identical(inspected$flavor, "r.data.table")) {
      result <- result[, positions, with = FALSE]
    } else {
      result <- result[positions]
      names(result) <- expected_names
    }
    result
  }

  compare_unsigned_decimal <- function(left, right) {
    left <- sub("^0+(?=.)", "", left, perl = TRUE)
    right <- sub("^0+(?=.)", "", right, perl = TRUE)
    if (nchar(left, type = "bytes") != nchar(right, type = "bytes")) {
      return(sign(nchar(left, type = "bytes") - nchar(right, type = "bytes")))
    }
    if (identical(left, right)) return(0L)
    if (left < right) -1L else 1L
  }

  add_unsigned_decimal <- function(left, right) {
    left_digits <- rev(utf8ToInt(left) - utf8ToInt("0"))
    right_digits <- rev(utf8ToInt(right) - utf8ToInt("0"))
    width <- max(length(left_digits), length(right_digits))
    length(left_digits) <- width
    length(right_digits) <- width
    left_digits[is.na(left_digits)] <- 0L
    right_digits[is.na(right_digits)] <- 0L
    output <- integer(width + 1L)
    carry <- 0L
    for (index in seq_len(width)) {
      total <- left_digits[[index]] + right_digits[[index]] + carry
      output[[index]] <- total %% 10L
      carry <- total %/% 10L
    }
    output[[width + 1L]] <- carry
    while (length(output) > 1L && output[[length(output)]] == 0L) {
      output <- output[-length(output)]
    }
    intToUtf8(rev(output) + utf8ToInt("0"), multiple = FALSE)
  }

  subtract_unsigned_decimal <- function(left, right) {
    if (compare_unsigned_decimal(left, right) < 0L) {
      abort("internal-error", "unsigned decimal subtraction underflowed")
    }
    left_digits <- rev(utf8ToInt(left) - utf8ToInt("0"))
    right_digits <- rev(utf8ToInt(right) - utf8ToInt("0"))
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
    if (borrow != 0L) abort("internal-error", "unsigned decimal subtraction underflowed")
    while (length(output) > 1L && output[[length(output)]] == 0L) {
      output <- output[-length(output)]
    }
    intToUtf8(rev(output) + utf8ToInt("0"), multiple = FALSE)
  }

  add_signed_decimal <- function(left, right) {
    split_sign <- function(value) {
      negative <- startsWith(value, "-")
      magnitude <- if (negative) substring(value, 2L) else value
      magnitude <- sub("^0+(?=.)", "", magnitude, perl = TRUE)
      list(negative = negative && !identical(magnitude, "0"), magnitude = magnitude)
    }
    left_parts <- split_sign(left)
    right_parts <- split_sign(right)
    if (identical(left_parts$negative, right_parts$negative)) {
      magnitude <- add_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
      return(if (left_parts$negative && !identical(magnitude, "0")) paste0("-", magnitude) else magnitude)
    }
    comparison <- compare_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
    if (comparison == 0L) return("0")
    if (comparison > 0L) {
      magnitude <- subtract_unsigned_decimal(left_parts$magnitude, right_parts$magnitude)
      negative <- left_parts$negative
    } else {
      magnitude <- subtract_unsigned_decimal(right_parts$magnitude, left_parts$magnitude)
      negative <- right_parts$negative
    }
    if (negative) paste0("-", magnitude) else magnitude
  }

  exact_integer_sum_text <- function(values, kind) {
    total <- "0"
    if (length(values) == 0L) return(total)
    if (identical(kind, "integer")) {
      # Each batch stays below 2^53, so its double sum is still an exact
      # integer. Only the small set of batch totals needs decimal folding.
      batch_size <- 1000000L
      starts <- seq.int(1L, length(values), by = batch_size)
      for (start in starts) {
        end <- min(length(values), start + batch_size - 1L)
        batch <- sum(as.double(values[start:end]))
        total <- add_signed_decimal(total, sprintf("%.0f", batch))
      }
      return(total)
    }
    namespace <- asNamespace("bit64")
    divide <- get("%/%.integer64", envir = namespace, inherits = FALSE)
    modulo <- get("%%.integer64", envir = namespace, inherits = FALSE)
    to_double <- get("as.double.integer64", envir = namespace, inherits = FALSE)
    subset <- get("[.integer64", envir = namespace, inherits = FALSE)
    limb_base <- get("as.integer64.character", envir = namespace, inherits = FALSE)("4294967296")
    # Native floor quotient/remainder preserve every bit. These batches keep
    # both limb totals below 2^48; scaling the high limb by 2^32 is exact.
    batch_size <- 65536L
    for (start in seq.int(1L, length(values), by = batch_size)) {
      end <- min(length(values), start + batch_size - 1L)
      batch <- subset(values, seq.int(start, end))
      high <- sum(to_double(divide(batch, limb_base)))
      low <- sum(to_double(modulo(batch, limb_base)))
      batch_total <- add_signed_decimal(sprintf("%.0f", high * 4294967296), sprintf("%.0f", low))
      total <- add_signed_decimal(total, batch_total)
    }
    total
  }

  fold_profile_exact_sum <- function(state) {
    if (state$exact_sum_pending == 0) return(invisible(NULL))
    if (state$kind == "integer" && !is.null(state$numeric_exact_mean)) {
      state$numeric_exact_mean <- exact_mean_accumulate(
        c(state$exact_sum_high * 134217728, state$exact_sum_low),
        state$numeric_exact_mean
      )
      state$numeric_exact_mean$count <- state$numeric_exact_mean$count + state$exact_sum_pending
    }
    pending <- add_signed_decimal(sprintf("%.0f", state$exact_sum_high * 134217728), sprintf("%.0f", state$exact_sum_low))
    state$exact_sum <- add_signed_decimal(state$exact_sum, pending)
    state$exact_sum_high <- 0
    state$exact_sum_low <- 0
    state$exact_sum_pending <- 0
    invisible(NULL)
  }

  signed_decimal_in_range <- function(value, minimum, maximum) {
    compare_integer_text(value, minimum) >= 0L && compare_integer_text(value, maximum) <= 0L
  }

  group_rows <- function(value, key_positions, key_semantics) {
    row_positions <- seq_len(nrow(value))
    if (length(row_positions) == 0L) return(list())
    for (key_index in rev(seq_along(key_positions))) {
      key_position <- key_positions[[key_index]]
      key_values <- value[[key_position]][row_positions]
      missing <- is.na(key_values)
      present_positions <- which(!missing)
      present_order <- order_present_values(
        key_values[present_positions],
        key_semantics[[key_index]],
        FALSE
      )
      row_positions <- c(row_positions[missing], row_positions[present_positions[present_order]])
    }

    same_group <- rep(TRUE, max(0L, length(row_positions) - 1L))
    if (length(row_positions) > 1L) {
      left_rows <- row_positions[-length(row_positions)]
      right_rows <- row_positions[-1L]
      for (key_position in key_positions) {
        left <- value[[key_position]][left_rows]
        right <- value[[key_position]][right_rows]
        left_missing <- is.na(left)
        right_missing <- is.na(right)
        equal <- (left_missing & right_missing) | (!left_missing & !right_missing & left == right)
        equal[is.na(equal)] <- FALSE
        same_group <- same_group & equal
      }
    }
    starts <- c(1L, which(!same_group) + 1L)
    ends <- c(starts[-1L] - 1L, length(row_positions))
    groups <- lapply(seq_along(starts), function(index) {
      sort(row_positions[starts[[index]]:ends[[index]]], method = "radix")
    })
    first_rows <- vapply(groups, `[[`, integer(1L), 1L, USE.NAMES = FALSE)
    groups[order(first_rows, method = "radix")]
  }

  safe_group_mean <- function(values, semantics) {
    if (identical(semantics$kind, "integer64")) {
      total <- exact_integer_sum_text(values, semantics$kind)
      return(suppressWarnings(as.double(total)) / length(values))
    }
    values <- suppressWarnings(as.double(values))
    positive_infinity <- any(is.infinite(values) & values > 0)
    negative_infinity <- any(is.infinite(values) & values < 0)
    if (positive_infinity && negative_infinity) return(NaN)
    if (positive_infinity) return(Inf)
    if (negative_infinity) return(-Inf)
    exact_binary64_mean(values)
  }

  safe_group_median <- function(values, semantics) {
    if (identical(semantics$kind, "integer64")) {
      ordered <- values[order_integer64(values, FALSE)]
      count <- length(ordered)
      lower <- suppressWarnings(as.double(ordered[[(count + 1L) %/% 2L]]))
      if (count %% 2L == 1L) return(lower)
      total <- exact_integer_sum_text(
        ordered[c((count + 1L) %/% 2L, (count + 2L) %/% 2L)],
        semantics$kind
      )
      return(suppressWarnings(as.double(total)) / 2)
    }
    ordered <- sort(as.double(values), method = "radix")
    count <- length(ordered)
    lower <- ordered[[(count + 1L) %/% 2L]]
    if (count %% 2L == 1L) return(lower)
    safe_float_midpoint(lower, ordered[[(count + 2L) %/% 2L]])
  }

  aggregate_group_column <- function(column, semantics, groups, operation, alias) {
    group_count <- length(groups)
    output <- if (operation %in% c("count", "nUnique")) {
      integer(group_count)
    } else if (operation %in% c("mean", "median")) {
      rep(NA_real_, group_count)
    } else if (operation %in% c("min", "max") && identical(semantics$kind, "factor") && !semantics$ordered) {
      rep(NA_character_, group_count)
    } else if (identical(operation, "sum") && identical(semantics$kind, "integer")) {
      integer(group_count)
    } else if (identical(operation, "sum") && identical(semantics$kind, "integer64")) {
      if (!requireNamespace("bit64", quietly = TRUE)) {
        abort("missing-package", "bit64 is required to sum an integer64 column")
      }
      rep(bit64::as.integer64(0L), group_count)
    } else if (identical(operation, "sum")) {
      numeric(group_count)
    } else {
      column[rep(NA_integer_, group_count)]
    }

    for (group_index in seq_along(groups)) {
      rows <- groups[[group_index]]
      present_rows <- rows[!is.na(column[rows])]
      if (identical(operation, "count")) {
        output[[group_index]] <- as.integer(length(present_rows))
        next
      }
      if (identical(operation, "nUnique")) {
        output[[group_index]] <- as.integer(length(unique(column[present_rows])))
        next
      }
      if (length(present_rows) == 0L) {
        if (identical(operation, "sum")) {
          if (identical(semantics$kind, "integer64")) {
            output[[group_index]] <- bit64::as.integer64(0L)
          } else if (identical(semantics$kind, "integer")) {
            output[[group_index]] <- 0L
          } else {
            output[[group_index]] <- 0
          }
        }
        next
      }
      present <- column[present_rows]
      if (identical(operation, "sum")) {
        if (identical(semantics$kind, "integer")) {
          total <- exact_integer_sum_text(present, semantics$kind)
          if (!signed_decimal_in_range(total, "-2147483647", "2147483647")) {
            abort(
              "operation-output-too-large",
              sprintf("Group By sum for %s is outside R's integer range", alias)
            )
          }
          output[[group_index]] <- as.integer(total)
        } else if (identical(semantics$kind, "integer64")) {
          total <- exact_integer_sum_text(present, semantics$kind)
          if (!signed_decimal_in_range(total, "-9223372036854775807", "9223372036854775807")) {
            abort(
              "operation-output-too-large",
              sprintf("Group By sum for %s is outside the integer64 range", alias)
            )
          }
          output[[group_index]] <- bit64::as.integer64(total)
        } else {
          output[[group_index]] <- sum(present)
        }
      } else if (identical(operation, "mean")) {
        output[[group_index]] <- safe_group_mean(present, semantics)
      } else if (identical(operation, "median")) {
        output[[group_index]] <- safe_group_median(present, semantics)
      } else if (operation %in% c("min", "max")) {
        if (identical(semantics$kind, "factor") && !semantics$ordered) {
          reducer <- if (identical(operation, "min")) base::min else base::max
          output[[group_index]] <- reducer(as.character(present))
        } else if (identical(semantics$kind, "logical")) {
          reducer <- if (identical(operation, "min")) base::min else base::max
          output[[group_index]] <- as.logical(reducer(present))
        } else if (identical(semantics$kind, "integer64")) {
          ordered <- present[order_integer64(present, identical(operation, "max"))]
          output[[group_index]] <- ordered[[1L]]
        } else {
          reducer <- if (identical(operation, "min")) base::min else base::max
          output[[group_index]] <- reducer(present)
        }
      } else if (identical(operation, "first")) {
        output[[group_index]] <- present[[1L]]
      } else if (identical(operation, "last")) {
        output[[group_index]] <- present[[length(present)]]
      } else {
        abort("internal-error", "unknown R Group By aggregation")
      }
    }
    output
  }

  group_by_at <- function(
    value,
    key_positions,
    key_names,
    aggregation_positions,
    aggregation_names,
    operations,
    aliases,
    library = "base"
  ) {
    inspected <- inspect_frame(
      value,
      conservative_nullable = TRUE,
      validate_values = FALSE,
      metrics = new_capture_metrics()
    )
    column_count <- inspected$descriptor$shape$columns
    valid_positions <- function(positions, allow_duplicates) {
      is.numeric(positions) &&
        !anyNA(positions) &&
        all(is.finite(positions)) &&
        all(positions == floor(positions)) &&
        length(positions) > 0L &&
        all(positions >= 1L) &&
        all(positions <= column_count) &&
        (allow_duplicates || !anyDuplicated(positions))
    }
    if (!valid_positions(key_positions, FALSE)) {
      abort("stale-column", "the Group By key positions no longer match the R dataframe")
    }
    if (!valid_positions(aggregation_positions, TRUE)) {
      abort("stale-column", "the Group By aggregation positions no longer match the R dataframe")
    }
    key_positions <- as.integer(key_positions)
    aggregation_positions <- as.integer(aggregation_positions)
    validate_names <- function(values, positions, label) {
      if (!is.character(values) || anyNA(values) || length(values) != length(positions)) {
        abort("stale-column", sprintf("the Group By %s names no longer match the R dataframe", label))
      }
      values <- vapply(seq_along(values), function(index) {
        bounded_utf8(values[[index]], sprintf("%s_names[[%d]]", label, index), maximum_name_bytes)
      }, character(1L), USE.NAMES = FALSE)
      if (!identical(names(value)[positions], values)) {
        abort("stale-column", sprintf("the Group By %s names no longer match the R dataframe", label))
      }
      if (any(vapply(values, is_private_column_name, logical(1L), USE.NAMES = FALSE))) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      values
    }
    key_names <- validate_names(key_names, key_positions, "key")
    aggregation_names <- validate_names(aggregation_names, aggregation_positions, "aggregation")
    allowed_operations <- c("sum", "mean", "median", "min", "max", "count", "nUnique", "first", "last")
    if (
      !is.character(operations) ||
        anyNA(operations) ||
        length(operations) != length(aggregation_positions) ||
        any(!operations %in% allowed_operations)
    ) {
      abort("invalid-view-query", "the Group By aggregation operations are invalid")
    }
    if (!is.character(aliases) || anyNA(aliases) || length(aliases) != length(aggregation_positions)) {
      abort("invalid-view-query", "the Group By aliases are invalid")
    }
    aliases <- vapply(seq_along(aliases), function(index) {
      alias <- bounded_utf8(aliases[[index]], sprintf("aliases[[%d]]", index), maximum_name_bytes)
      if (identical(alias, "")) abort("invalid-column-name", "Group By aliases must not be empty")
      if (is_private_column_name(alias)) {
        abort("reserved-column-name", "Open Wrangler's private row-identity prefix is reserved")
      }
      alias
    }, character(1L), USE.NAMES = FALSE)
    if (anyDuplicated(aliases) || any(aliases %in% key_names)) {
      abort("column-name-collision", "Group By aliases must be unique and must not collide with key columns")
    }
    if (length(key_positions) + length(aggregation_positions) > maximum_columns) {
      abort("operation-output-too-large", sprintf("Group By may produce at most %d columns", maximum_columns))
    }

    supported_kinds <- c("character", "factor", "integer", "integer64", "double", "logical", "date", "datetime", "clock_datetime", "difftime")
    key_semantics <- lapply(key_positions, function(position) inspected$descriptor$schema[[position]]$semantics)
    if (any(!vapply(key_semantics, function(semantics) semantics$kind %in% supported_kinds, logical(1L)))) {
      abort("invalid-view-query", "an R Group By key uses an unsupported type")
    }
    aggregation_semantics <- lapply(
      aggregation_positions,
      function(position) inspected$descriptor$schema[[position]]$semantics
    )
    for (index in seq_along(aggregation_semantics)) {
      kind <- aggregation_semantics[[index]]$kind
      operation <- operations[[index]]
      compatible <- kind %in% supported_kinds && (
        operation %in% c("count", "nUnique", "first", "last", "min", "max") ||
          (operation %in% c("sum", "mean", "median") && kind %in% c("integer", "integer64", "double"))
      )
      if (!compatible) {
        abort(
          "invalid-view-query",
          sprintf("R %s columns do not support the %s Group By aggregation", if (identical(kind, "clock_datetime")) "datetime" else kind, operation)
        )
      }
    }

    if (!identical(library, "base")) {
      grouped <- library_group_apply(lapply(key_positions, function(index) value[[index]]), library, function(rows) {
        list(first = rows[[1L]], columns = lapply(seq_along(aggregation_positions), function(index) {
          aggregate_group_column(value[[aggregation_positions[[index]]]], aggregation_semantics[[index]],
            list(rows), operations[[index]], aliases[[index]])
        }))
      }, integer64_as_character)
      first_rows <- vapply(grouped, `[[`, integer(1L), "first")
      aggregation_columns <- lapply(seq_along(aggregation_positions), function(index) {
        prototype <- aggregate_group_column(value[[aggregation_positions[[index]]]], aggregation_semantics[[index]],
          list(), operations[[index]], aliases[[index]])
        column <- prototype[rep(NA_integer_, length(grouped))]
        for (group_index in seq_along(grouped)) column[group_index] <- grouped[[group_index]]$columns[[index]]
        column
      })
    } else {
      groups <- group_rows(value, key_positions, key_semantics)
      first_rows <- if (length(groups) == 0L) integer() else {
        vapply(groups, `[[`, integer(1L), 1L, USE.NAMES = FALSE)
      }
      aggregation_columns <- lapply(seq_along(aggregation_positions), function(index) {
        aggregate_group_column(
          value[[aggregation_positions[[index]]]],
          aggregation_semantics[[index]],
          groups,
          operations[[index]],
          aliases[[index]]
        )
      })
    }
    key_columns <- lapply(key_positions, function(position) {
      column <- value[[position]][first_rows]
      if (is.double(column) && !is.object(column)) column[is.na(column)] <- NA_real_
      column
    })
    result_columns <- c(key_columns, aggregation_columns)
    result_names <- c(key_names, aliases)
    names(result_columns) <- result_names
    result <- as.data.frame(result_columns, optional = TRUE, stringsAsFactors = FALSE)
    names(result) <- result_names
    row.names(result) <- NULL
    if (identical(inspected$flavor, "r.tibble")) {
      if (!requireNamespace("tibble", quietly = TRUE)) {
        abort("missing-package", "tibble is required to preserve an R tibble")
      }
      result <- tibble::as_tibble(result, .name_repair = "minimal")
    } else if (identical(inspected$flavor, "r.data.table")) {
      if (!requireNamespace("data.table", quietly = TRUE)) {
        abort("missing-package", "data.table is required to preserve an R data.table")
      }
      result <- data.table::as.data.table(result)
      data.table::setkeyv(result, NULL)
    }
    result
  }

  capture_group_result <- function(
    value,
    source_capture,
    key_positions,
    aggregation_positions,
    aggregation_operations,
    output_ids
  ) {
    validate_capture(source_capture)
    source_schema <- source_capture$descriptor$schema
    source_column_count <- length(source_schema)
    validate_positions <- function(positions, allow_duplicates, label) {
      if (
        !is.numeric(positions) ||
          anyNA(positions) ||
          any(!is.finite(positions)) ||
          any(positions != floor(positions)) ||
          length(positions) == 0L ||
          any(positions < 1L) ||
          any(positions > source_column_count) ||
          (!allow_duplicates && anyDuplicated(positions))
      ) {
        abort("internal-error", sprintf("a grouped R frame has invalid %s positions", label))
      }
      as.integer(positions)
    }
    key_positions <- validate_positions(key_positions, FALSE, "key")
    aggregation_positions <- validate_positions(aggregation_positions, TRUE, "aggregation")
    if (
      !is.character(aggregation_operations) ||
        anyNA(aggregation_operations) ||
        length(aggregation_operations) != length(aggregation_positions) ||
        any(!aggregation_operations %in% c("sum", "mean", "median", "min", "max", "count", "nUnique", "first", "last"))
    ) {
      abort("internal-error", "a grouped R frame has invalid aggregation operations")
    }
    expected_columns <- length(key_positions) + length(aggregation_positions)
    if (!is.character(output_ids) || anyNA(output_ids) || length(output_ids) != expected_columns) {
      abort("internal-error", "a grouped R frame has invalid output identities")
    }
    output_ids <- vapply(seq_along(output_ids), function(index) {
      bounded_utf8(output_ids[[index]], sprintf("output_ids[[%d]]", index), maximum_column_id_bytes)
    }, character(1L), USE.NAMES = FALSE)
    if (
      any(output_ids == "") ||
        anyDuplicated(output_ids) ||
        !all(vapply(output_ids, is_canonical_column_id, logical(1L), USE.NAMES = FALSE))
    ) {
      abort("internal-error", "a grouped R frame has invalid output identities")
    }
    expected_key_ids <- vapply(key_positions, function(position) source_schema[[position]]$id, character(1L))
    if (!identical(output_ids[seq_along(key_positions)], expected_key_ids)) {
      abort("internal-error", "a grouped R frame changed a key column identity")
    }
    source_ids <- vapply(source_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    aggregation_ids <- output_ids[length(key_positions) + seq_along(aggregation_positions)]
    if (any(aggregation_ids %in% source_ids)) {
      abort("internal-error", "a grouped R frame reused a source identity for an aggregation")
    }

    captured <- capture_frame(value, owned = TRUE)
    if (
      !identical(captured$descriptor$dataframeFlavor, source_capture$descriptor$dataframeFlavor) ||
        captured$descriptor$shape$columns != expected_columns
    ) {
      abort("internal-error", "a grouped R frame changed dataframe family or width")
    }
    output_schema <- captured$descriptor$schema
    expected_key_names <- vapply(key_positions, function(position) source_schema[[position]]$name, character(1L))
    if (!identical(vapply(output_schema[seq_along(key_positions)], `[[`, character(1L), "name"), expected_key_names)) {
      abort("internal-error", "a grouped R frame changed a key column name")
    }
    for (index in seq_along(key_positions)) {
      source_column <- source_schema[[key_positions[[index]]]]
      output_column <- output_schema[[index]]
      if (
        !identical(output_column$rawType, source_column$rawType) ||
          !identical(output_column$type, source_column$type) ||
          !identical(output_column$semantics, source_column$semantics)
      ) {
        abort("internal-error", "a grouped R frame changed key column type metadata")
      }
      output_schema[[index]]$nullable <- source_column$nullable
    }
    for (aggregation_index in seq_along(aggregation_positions)) {
      output_index <- length(key_positions) + aggregation_index
      source_column <- source_schema[[aggregation_positions[[aggregation_index]]]]
      output_column <- output_schema[[output_index]]
      operation <- aggregation_operations[[aggregation_index]]
      expected_kind <- if (operation %in% c("count", "nUnique")) {
        "integer"
      } else if (operation %in% c("mean", "median")) {
        "double"
      } else if (
        operation %in% c("min", "max") &&
          identical(source_column$semantics$kind, "factor") &&
          !source_column$semantics$ordered
      ) {
        "character"
      } else {
        source_column$semantics$kind
      }
      if (!identical(output_column$semantics$kind, expected_kind)) {
        abort("internal-error", "a grouped R frame produced an invalid aggregation type")
      }
      if (
        expected_kind == source_column$semantics$kind &&
          !identical(output_column$semantics, source_column$semantics)
      ) {
        abort("internal-error", "a grouped R frame changed aggregation type metadata")
      }
      output_schema[[output_index]]$nullable <- if (operation %in% c("sum", "count", "nUnique")) {
        FALSE
      } else {
        source_column$nullable
      }
    }
    generated_ids <- vapply(output_schema, `[[`, character(1L), "id", USE.NAMES = FALSE)
    for (index in seq_along(output_schema)) {
      output_schema[[index]]$id <- output_ids[[index]]
      output_schema[[index]]$position <- index - 1L
    }
    descriptor <- captured$descriptor
    descriptor$schema <- json_array(output_schema)
    descriptor$frameSemantics$keyColumnIds <- json_array(character())
    old_id_bytes <- sum(vapply(generated_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    new_id_bytes <- sum(vapply(output_ids, json_string_bytes, double(1L), USE.NAMES = FALSE))
    metadata_bytes <- captured$metadataBytes
    if (new_id_bytes > old_id_bytes) {
      budget <- new_payload_budget(metadata_bytes)
      spend_payload_budget(budget, new_id_bytes - old_id_bytes, "grouped R column identities")
      metadata_bytes <- budget$used
    }

    group_count <- as.double(descriptor$shape$rows)
    source_identity_domain <- as.double(source_capture$rowIdentityDomain)
    row_identity_domain <- source_identity_domain + group_count
    if (!is.finite(row_identity_domain) || row_identity_domain > maximum_rows) {
      abort(
        "operation-output-too-large",
        sprintf("Group By cannot expand the R row-identity domain beyond %s rows", format(maximum_rows))
      )
    }
    result <- new.env(parent = emptyenv())
    result$mode <- "isolated"
    result$snapshot <- captured$snapshot
    result$sourceReader <- NULL
    result$descriptor <- descriptor
    set_sequential_row_origins(result, group_count, row_identity_domain, source_identity_domain)
    result$metadataBytes <- metadata_bytes
    result$metrics <- captured$metrics
    result$sortCache <- new_sort_cache()
    finish_capture(result)
  }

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

  parquet_export_available <- function() {
    tryCatch({ require_arrow(load_namespace = FALSE); TRUE }, error = function(error) FALSE)
  }

  export_formats <- function() {
    formats <- "csv"
    if (parquet_export_available()) formats <- c(formats, "parquet")
    unname(formats)
  }

  normalize_export_options <- function(options, format = NULL) {
    if (is.null(format)) {
      if (
        !is.list(options) ||
          is.object(options) ||
          is.null(names(options)) ||
          !"format" %in% names(options) ||
          !is.character(options$format) ||
          length(options$format) != 1L ||
          is.na(options$format) ||
          !options$format %in% c("csv", "parquet")
      ) {
        abort("invalid-export-options", "export options must identify CSV or Parquet")
      }
      format <- options$format
    }
    defaults <- if (identical(format, "csv")) {
      list(format = "csv", delimiter = ",", quoteChar = "\"", encoding = "utf-8", header = TRUE)
    } else {
      list(format = "parquet")
    }
    if (missing(options) || is.null(options)) options <- defaults
    required <- names(defaults)
    if (
      !is.list(options) ||
        is.object(options) ||
        is.null(names(options)) ||
        anyNA(names(options)) ||
        any(!nzchar(names(options))) ||
        anyDuplicated(names(options)) ||
        !setequal(names(options), required)
    ) {
      abort("invalid-export-options", sprintf("%s export options must contain exactly %s", format, paste(required, collapse = ", ")))
    }
    if (!is.character(options$format) || length(options$format) != 1L || !identical(options$format, format)) {
      abort("invalid-export-options", sprintf("export format must be %s", format))
    }
    if (identical(format, "parquet")) return(list(format = "parquet"))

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
          nanoparquet::write_parquet(frame, target_path)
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
          arrow::write_parquet(table, target_path)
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

  list(
    format_iso_datetime = format_iso_datetime,
    require_package = require_package,
    require_arrow = require_arrow,
    require_nanoparquet = require_nanoparquet,
    require_readxl = require_readxl,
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
    dense_rank_values = dense_rank_values,
    duplicate_row_mask = duplicate_row_mask,
    mark_duplicate_rows_at = mark_duplicate_rows_at,
    dense_rank_column_at = dense_rank_column_at,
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
