run_frame_contract_case("text", local({

text_length_frame <- data.frame(
  duplicate = c("caf\u00e9", "\U0001F642", NA_character_),
  duplicate = factor(c("alpha", NA, "\u03b2eta"), levels = c("alpha", "\u03b2eta")),
  number = c(1L, 2L, 3L),
  check.names = FALSE,
  row.names = c("row-a", "row-b", "row-c")
)
text_length_before <- unserialize(serialize(text_length_frame, NULL, version = 3L))
text_length_capture <- openwrangler_r_frame_contract$capture_frame(text_length_frame)
text_length_result <- openwrangler_r_frame_contract$text_length_column_at(
  text_length_frame,
  1L,
  "duplicate",
  "character count"
)
text_length_source_positions <- c(1L, 2L, 3L, 1L)
text_length_output_ids <- c("r:c:0", "r:c:1", "r:c:2", "c:step:text-length-step:0")
text_length_result_capture <- openwrangler_r_frame_contract$capture_frame(
  text_length_result,
  nullability_source = text_length_capture,
  source_positions = text_length_source_positions,
  output_ids = text_length_output_ids,
  text_length_positions = 4L
)
assert_identical(class(text_length_result), "data.frame", "text length changed the base data.frame class")
assert_identical(
  names(text_length_result),
  c("duplicate", "duplicate", "number", "character count"),
  "text length repaired duplicate or non-syntactic names"
)
assert_identical(row.names(text_length_result), row.names(text_length_frame), "text length changed explicit row names")
assert_identical(text_length_result[[4L]], c(4L, 1L, NA_integer_), "text length lost Unicode or NA semantics")
assert_identical(
  vapply(text_length_result_capture$descriptor$schema, `[[`, character(1L), "id"),
  text_length_output_ids,
  "text length changed stable column identities"
)
assert_identical(
  text_length_result_capture$descriptor$schema[[4L]]$type,
  "integer",
  "text length did not publish an integer output"
)
assert_identical(
  text_length_result_capture$descriptor$schema[[4L]]$nullable,
  text_length_capture$descriptor$schema[[1L]]$nullable,
  "text length changed source nullability"
)
assert_identical(text_length_frame, text_length_before, "text length mutated the source data.frame")
text_length_result[[4L]][1L] <- 99L
assert_identical(text_length_frame, text_length_before, "the text length result shared storage with its source")

text_length_tibble <- tibble::as_tibble(text_length_frame, .name_repair = "minimal")
text_length_tibble_before <- unserialize(serialize(text_length_tibble, NULL, version = 3L))
text_length_tibble_result <- openwrangler_r_frame_contract$text_length_column_at(
  text_length_tibble,
  2L,
  "duplicate",
  "factor count"
)
assert_identical(
  class(text_length_tibble_result),
  c("tbl_df", "tbl", "data.frame"),
  "text length changed the tibble class"
)
assert_identical(
  text_length_tibble_result[[4L]],
  c(5L, NA_integer_, 4L),
  "tibble text length did not use factor labels"
)
assert_identical(text_length_tibble, text_length_tibble_before, "text length mutated the source tibble")

text_length_table <- data.table::data.table(primary_key = c(2L, 1L), value = c("\U0001F642", NA_character_))
data.table::setkey(text_length_table, primary_key)
text_length_table_before <- data.table::copy(text_length_table)
text_length_table_result <- openwrangler_r_frame_contract$text_length_column_at(
  text_length_table,
  2L,
  "value",
  "value count"
)
assert_identical(
  class(text_length_table_result),
  c("data.table", "data.frame"),
  "text length changed the data.table class"
)
assert_identical(data.table::key(text_length_table_result), "primary_key", "text length changed the data.table key")
assert_identical(text_length_table_result[[3L]], c(NA_integer_, 1L), "data.table text length changed row order")
assert_identical(text_length_table, text_length_table_before, "text length mutated the source data.table")

for (invalid_text_length in list(
  list(position = 3L, old_name = "number", new_name = "number count", code = "invalid-view-query"),
  list(position = 1L, old_name = "wrong", new_name = "count", code = "stale-column"),
  list(position = 1L, old_name = "duplicate", new_name = "duplicate", code = "column-name-collision"),
  list(position = 1L, old_name = "duplicate", new_name = "", code = "invalid-column-name"),
  list(
    position = 1L,
    old_name = "duplicate",
    new_name = "__OPEN_WRANGLER_INTERNAL_ROW_ID_length",
    code = "reserved-column-name"
  )
)) {
  assert_error(
    openwrangler_r_frame_contract$text_length_column_at(
      text_length_frame,
      invalid_text_length$position,
      invalid_text_length$old_name,
      invalid_text_length$new_name
    ),
    invalid_text_length$code
  )
}
private_text_length_frame <- data.frame(
  `__open_wrangler_internal_row_id_source` = "private",
  public = "public",
  check.names = FALSE
)
assert_error(
  openwrangler_r_frame_contract$text_length_column_at(
    private_text_length_frame,
    1L,
    "__open_wrangler_internal_row_id_source",
    "count"
  ),
  "reserved-column-name"
)
invalid_bytes_text <- rawToChar(as.raw(0xff))
Encoding(invalid_bytes_text) <- "bytes"
invalid_bytes_frame <- data.frame(value = invalid_bytes_text, check.names = FALSE)
invalid_bytes_before <- unserialize(serialize(invalid_bytes_frame, NULL, version = 3L))
invalid_bytes_error <- tryCatch(
  {
    openwrangler_r_frame_contract$text_length_column_at(
      invalid_bytes_frame,
      1L,
      "value",
      "count"
    )
    NULL
  },
  error = function(error) error
)
if (is.null(invalid_bytes_error)) {
  stop("R Text Length accepted a non-missing bytes-encoded string", call. = FALSE)
}
assert_identical(invalid_bytes_frame, invalid_bytes_before, "invalid text length input mutated its source")
wide_text_length_source <- as.data.frame(
  setNames(replicate(2048L, "x", simplify = FALSE), sprintf("wide_%04d", seq_len(2048L))),
  optional = TRUE
)
assert_error(
  openwrangler_r_frame_contract$text_length_column_at(
    wide_text_length_source,
    1L,
    "wide_0001",
    "count"
  ),
  "invalid-view-query"
)
assert_error(
  openwrangler_r_frame_contract$capture_frame(
    text_length_result,
    nullability_source = text_length_capture,
    source_positions = text_length_source_positions,
    output_ids = text_length_output_ids,
    text_length_positions = 1L
  ),
  "invalid text-length output"
)
assert_identical(text_length_frame, text_length_before, "a failed text length operation mutated its source")

lower_frame <- data.frame(
  duplicate = c("CAF\u00c9", "MiXeD", NA_character_),
  duplicate = factor(c("ALPHA", NA, "B\u00c9TA"), levels = c("ALPHA", "B\u00c9TA")),
  number = 1:3,
  check.names = FALSE,
  row.names = c("row-a", "row-b", "row-c")
)
lower_before <- unserialize(serialize(lower_frame, NULL, version = 3L))
lower_capture <- openwrangler_r_frame_contract$capture_frame(lower_frame)
lower_derived <- openwrangler_r_frame_contract$lower_text_column_at(
  lower_frame,
  1L,
  "duplicate",
  "lower copy"
)
lower_derived_capture <- openwrangler_r_frame_contract$capture_frame(
  lower_derived,
  nullability_source = lower_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c("r:c:0", "r:c:1", "r:c:2", "c:step:lower-step:0"),
  text_transform_positions = 4L
)
assert_identical(
  lower_derived[[4L]],
  c("caf\u00e9", "mixed", NA_character_),
  "lowerText changed accent, ASCII, or NA behavior"
)
assert_identical(row.names(lower_derived), row.names(lower_frame), "lowerText changed explicit row names")
assert_identical(
  vapply(lower_derived_capture$descriptor$schema, `[[`, character(1L), "id"),
  c("r:c:0", "r:c:1", "r:c:2", "c:step:lower-step:0"),
  "derived lowerText changed stable identities"
)
assert_identical(lower_derived_capture$descriptor$schema[[4L]]$rawType, "character", "lowerText returned the wrong type")
assert_identical(
  lower_derived_capture$descriptor$schema[[4L]]$nullable,
  lower_capture$descriptor$schema[[1L]]$nullable,
  "derived lowerText changed nullability"
)

lower_tibble <- tibble::as_tibble(lower_frame, .name_repair = "minimal")
lower_tibble_before <- unserialize(serialize(lower_tibble, NULL, version = 3L))
lower_tibble_result <- openwrangler_r_frame_contract$lower_text_column_at(
  lower_tibble,
  2L,
  "duplicate"
)
lower_tibble_capture <- openwrangler_r_frame_contract$capture_frame(
  lower_tibble_result,
  nullability_source = openwrangler_r_frame_contract$capture_frame(lower_tibble),
  source_positions = 1:3,
  text_transform_positions = 2L
)
assert_identical(class(lower_tibble_result), c("tbl_df", "tbl", "data.frame"), "lowerText changed tibble class")
assert_identical(lower_tibble_result[[2L]], c("alpha", NA_character_, "b\u00e9ta"), "lowerText did not lower factor labels")
assert_identical(lower_tibble_capture$descriptor$schema[[2L]]$id, "r:c:1", "in-place lowerText changed lineage")
assert_identical(lower_tibble_capture$descriptor$schema[[2L]]$rawType, "character", "factor lowerText did not become character")
assert_identical(lower_tibble, lower_tibble_before, "lowerText mutated its source tibble")

lower_table <- data.table::data.table(
  primary_key = c("B", "a"),
  payload = c("SECOND", "FIRST"),
  row_marker = c("row-b", "row-a")
)
data.table::setkey(lower_table, primary_key)
lower_table_before <- data.table::copy(lower_table)
lower_table_append <- openwrangler_r_frame_contract$lower_text_column_at(
  lower_table,
  1L,
  "primary_key",
  "lower key"
)
lower_table_replace <- openwrangler_r_frame_contract$lower_text_column_at(
  lower_table,
  2L,
  "payload"
)
for (result in list(lower_table_append, lower_table_replace)) {
  assert_identical(data.table::key(result), "primary_key", "lowerText changed a retained data.table key")
  assert_identical(result$row_marker, lower_table_before$row_marker, "lowerText changed physical data.table row order")
}
assert_identical(lower_table_append$`lower key`, c("b", "a"), "derived lowerText changed keyed source values")
assert_identical(lower_table_replace$payload, c("second", "first"), "in-place lowerText changed non-key values")
lower_table_key <- openwrangler_r_frame_contract$lower_text_column_at(lower_table, 1L, "primary_key")
assert_identical(lower_table_key$primary_key, c("b", "a"), "in-place lowerText did not change a data.table key column")
assert_identical(data.table::key(lower_table_key), NULL, "in-place lowerText kept a stale data.table key")
assert_identical(lower_table, lower_table_before, "lowerText mutated its source data.table")

for (invalid_lower in list(
  list(position = 3L, old_name = "number", new_name = NULL, code = "invalid-view-query"),
  list(position = 1L, old_name = "wrong", new_name = NULL, code = "stale-column"),
  list(position = 1L, old_name = "duplicate", new_name = "number", code = "column-name-collision"),
  list(position = 1L, old_name = "duplicate", new_name = "", code = "invalid-column-name"),
  list(
    position = 1L,
    old_name = "duplicate",
    new_name = "__OPEN_WRANGLER_INTERNAL_ROW_ID_lower",
    code = "reserved-column-name"
  )
)) {
  assert_error(
    openwrangler_r_frame_contract$lower_text_column_at(
      lower_frame,
      invalid_lower$position,
      invalid_lower$old_name,
      invalid_lower$new_name
    ),
    invalid_lower$code
  )
}
invalid_lower_text <- rawToChar(as.raw(0xff))
Encoding(invalid_lower_text) <- "bytes"
invalid_lower_frame <- data.frame(value = invalid_lower_text, check.names = FALSE)
invalid_lower_before <- unserialize(serialize(invalid_lower_frame, NULL, version = 3L))
assert_error(
  openwrangler_r_frame_contract$lower_text_column_at(
    invalid_lower_frame,
    1L,
    "value"
  ),
  "invalid-text"
)
assert_identical(invalid_lower_frame, invalid_lower_before, "failed lowerText mutated invalid source text")
assert_identical(lower_frame, lower_before, "lowerText mutated its source data.frame")

upper_result <- openwrangler_r_frame_contract$upper_text_column_at(
  lower_frame,
  1L,
  "duplicate",
  "upper copy"
)
upper_capture <- openwrangler_r_frame_contract$capture_frame(
  upper_result,
  nullability_source = lower_capture,
  source_positions = c(1L, 2L, 3L, 1L),
  output_ids = c("r:c:0", "r:c:1", "r:c:2", "c:step:upper-step:0"),
  text_transform_positions = 4L
)
assert_identical(
  upper_result[[4L]],
  c("CAFÉ", "MIXED", NA_character_),
  "upperText changed Unicode or NA behavior"
)
assert_identical(row.names(upper_result), row.names(lower_frame), "upperText changed explicit row names")
assert_identical(upper_capture$descriptor$schema[[4L]]$id, "c:step:upper-step:0", "upperText lost output lineage")
assert_identical(upper_capture$descriptor$schema[[4L]]$rawType, "character", "upperText returned the wrong type")

local({
  latin1 <- rawToChar(as.raw(c(0x43, 0x41, 0x46, 0xc9)))
  Encoding(latin1) <- "latin1"
  unmarked <- enc2utf8("MiXÉd")
  Encoding(unmarked) <- "unknown"
  values <- rep(c("ALPHA", latin1, unmarked, NA_character_, ""), length.out = 2051L)
  frame <- data.frame(value = values, row.names = paste0("case-", seq_along(values)))
  before <- serialize(frame, NULL, version = 3L)
  conversion_widths <- integer()
  assign("iconv", function(x, ...) {
    conversion_widths <<- c(conversion_widths, length(x))
    base::iconv(x, ...)
  }, envir = contract_environment)
  on.exit(rm("iconv", envir = contract_environment), add = TRUE)
  for (operation in c("lower", "upper")) {
    owner <- openwrangler_r_frame_contract[[paste0(operation, "_text_column_at")]]
    transform <- if (operation == "lower") base::tolower else base::toupper
    expected <- vapply(seq_along(values), function(index) {
      if (is.na(values[[index]])) return(NA_character_)
      text <- get("bounded_utf8", contract_environment)(values[[index]], "test text")
      get("bounded_operation_output", contract_environment)(transform(text), "test case")
    }, character(1L), USE.NAMES = FALSE)
    conversion_widths <- integer()
    result <- owner(frame, 1L, "value")
    assert_identical(result$value, expected, paste(operation, "changed normalized text or missing values"))
    assert_identical(Encoding(result$value), Encoding(expected), paste(operation, "changed UTF-8 normalization"))
    assert_identical(row.names(result), row.names(frame), paste(operation, "changed row labels"))
    assert_identical(serialize(frame, NULL, version = 3L), before, paste(operation, "changed its source"))
    assert_true(any(conversion_widths > 1L), paste(operation, "still validates every text value separately"))
    assert_true(all(conversion_widths <= 1024L), paste(operation, "exceeded the text operation batch bound"))
    for (empty_values in list(character(), rep(NA_character_, 1025L))) {
      empty <- data.frame(value = empty_values)
      assert_identical(owner(empty, 1L, "value")$value, empty_values, paste(operation, "changed empty or all-missing text"))
    }
  }
})

local({
  invalid <- rawToChar(as.raw(0xff))
  Encoding(invalid) <- "bytes"
  malformed <- rawToChar(as.raw(c(0xc3, 0x28)))
  Encoding(malformed) <- "UTF-8"
  old_locale <- Sys.getlocale("LC_CTYPE")
  on.exit(Sys.setlocale("LC_CTYPE", old_locale), add = TRUE)
  for (locale in unique(c(old_locale, "C"))) {
    Sys.setlocale("LC_CTYPE", locale)
    for (operation in c("lower", "upper")) {
      owner <- openwrangler_r_frame_contract[[paste0(operation, "_text_column_at")]]
      transform <- if (operation == "lower") base::tolower else base::toupper
      operation_name <- if (operation == "lower") "Lowercase" else "Uppercase"
      expanding <- strrep(if (operation == "lower") "\u023a" else "\u023f", 4096L)
      cases <- list(
        exact_limit = c(strrep("A", 8192L), NA_character_),
        input_limit = c(strrep("A", 8193L), invalid),
        output_before_bad_input = c(expanding, invalid),
        bad_input_before_output = c(invalid, expanding),
        malformed = c("OK", malformed),
        batch_boundary = c(rep("OK", 1024L), NA_character_, invalid)
      )
      for (label in names(cases)) {
        values <- cases[[label]]
        frame <- data.frame(value = values)
        before <- serialize(frame, NULL, version = 3L)
        expected <- tryCatch(vapply(seq_along(values), function(index) {
          if (is.na(values[[index]])) return(NA_character_)
          text <- get("bounded_utf8", contract_environment)(values[[index]], sprintf("%sText value %d", operation, index))
          get("bounded_operation_output", contract_environment)(transform(text), operation_name)
        }, character(1L), USE.NAMES = FALSE), error = identity)
        actual <- tryCatch(owner(frame, 1L, "value")$value, error = identity)
        if (inherits(expected, "error")) {
          assert_true(inherits(actual, "openwrangler_r_frame_error"), paste(operation, label, "lost its typed refusal"))
          assert_identical(actual$code, expected$code, paste(operation, label, "changed refusal code"))
          assert_identical(conditionMessage(actual), conditionMessage(expected), paste(operation, label, "changed first-error order or row label"))
        } else {
          assert_identical(actual, expected, paste(operation, label, "changed locale or byte-bound behavior"))
        }
        assert_identical(serialize(frame, NULL, version = 3L), before, paste(operation, label, "mutated its source"))
      }
    }
  }
})

text_tools_frame <- data.frame(
  text = c("  hÉLLO world  ", "..[MiXeD]..", "left||||right", "tail||", NA_character_),
  category = factor(c("fIRST", "sECOND", NA, "", "éLAN"), levels = c("fIRST", "sECOND", "", "éLAN")),
  row.names = paste0("tool-", seq_len(5L)),
  check.names = FALSE
)
text_tools_before <- unserialize(serialize(text_tools_frame, NULL, version = 3L))
capitalized <- openwrangler_r_frame_contract$capitalize_text_column_at(
  text_tools_frame,
  2L,
  "category",
  "capitalized"
)
assert_identical(
  capitalized$capitalized,
  c("First", "Second", NA_character_, "", "Élan"),
  "capitalizeText changed Unicode, empty, factor, or NA behavior"
)
assert_identical(typeof(capitalized$capitalized), "character", "capitalizeText retained factor storage")
assert_identical(row.names(capitalized), row.names(text_tools_frame), "capitalizeText changed row names")

default_stripped <- openwrangler_r_frame_contract$strip_text_column_at(
  text_tools_frame,
  1L,
  "text"
)
assert_identical(
  default_stripped$text,
  c("hÉLLO world", "..[MiXeD]..", "left||||right", "tail||", NA_character_),
  "stripText changed the shared default whitespace behavior"
)
literal_stripped <- openwrangler_r_frame_contract$strip_text_column_at(
  text_tools_frame,
  1L,
  "text",
  ".[]",
  "literal strip"
)
assert_identical(
  literal_stripped$`literal strip`,
  c("  hÉLLO world  ", "MiXeD", "left||||right", "tail||", NA_character_),
  "stripText treated regex metacharacters as an expression"
)

split_empty <- openwrangler_r_frame_contract$split_text_column_at(
  text_tools_frame,
  1L,
  "text",
  "||",
  1L,
  "middle"
)
assert_identical(
  split_empty$middle,
  c(NA_character_, NA_character_, "", "", NA_character_),
  "splitText did not preserve empty fields or NA out-of-range values"
)
split_tail <- openwrangler_r_frame_contract$split_text_column_at(
  text_tools_frame,
  1L,
  "text",
  "||",
  2L,
  "tail"
)
assert_identical(
  split_tail$tail,
  c(NA_character_, NA_character_, "right", NA_character_, NA_character_),
  "splitText changed literal multi-character delimiter behavior"
)
split_columns <- openwrangler_r_frame_contract$split_text_columns_at(
  data.frame(value = c("a||b||c||ignored", "left||||tail", "plain", NA_character_), check.names = FALSE),
  1L,
  "value",
  "||",
  c("first", "second", "third")
)
assert_identical(split_columns$value, c("a||b||c||ignored", "left||||tail", "plain", NA_character_), "splitTextColumns changed its source")
assert_identical(split_columns$first, c("a", "left", "plain", NA_character_), "splitTextColumns changed first parts")
assert_identical(split_columns$second, c("b", "", NA_character_, NA_character_), "splitTextColumns changed empty or missing parts")
assert_identical(split_columns$third, c("c", "tail", NA_character_, NA_character_), "splitTextColumns changed extra-part truncation")
regex_source <- data.frame(
  value = c("ba", "a", "x", "", NA_character_, "😀éé"),
  check.names = FALSE,
  stringsAsFactors = FALSE
)
regex_optional <- openwrangler_r_frame_contract$extract_regex_group_at(
  regex_source, 1L, "value", "(a)?", 1L, "optional", "(a)"
)
assert_identical(
  regex_optional$optional,
  c(NA_character_, "a", NA_character_, NA_character_, NA_character_, NA_character_),
  "Regex extraction confused an unmatched optional capture with a later or empty match"
)
regex_empty <- openwrangler_r_frame_contract$extract_regex_group_at(regex_source, 1L, "value", "()", 1L, "empty")
assert_identical(
  regex_empty$empty,
  c("", "", "", "", NA_character_, ""),
  "Regex extraction lost a participating empty capture"
)
regex_group_zero <- openwrangler_r_frame_contract$extract_regex_group_at(
  data.frame(value = c("AB-12", "none", NA_character_), check.names = FALSE),
  1L,
  "value",
  "([A-Z]{2})-([0-9]{2})",
  0L,
  "full"
)
assert_identical(
  regex_group_zero$full,
  c("AB-12", NA_character_, NA_character_),
  "Regex extraction changed group-zero or no-match semantics"
)
regex_group_nine <- openwrangler_r_frame_contract$extract_regex_group_at(
  data.frame(value = c("abcdefghi", "none"), check.names = FALSE),
  1L,
  "value",
  "(a)(b)(c)(d)(e)(f)(g)(h)(i)",
  9L,
  "ninth"
)
assert_identical(regex_group_nine$ninth, c("i", NA_character_), "Regex extraction changed capture-group nine")
regex_literal_class_punctuation <- openwrangler_r_frame_contract$extract_regex_group_at(
  data.frame(value = c("a&~b", "none"), check.names = FALSE),
  1L,
  "value",
  "([a&~b]+)",
  1L,
  "punctuation"
)
assert_identical(
  regex_literal_class_punctuation$punctuation,
  c("a&~b", NA_character_),
  "Regex extraction changed literal single class-punctuation semantics"
)
assert_error(
  openwrangler_r_frame_contract$extract_regex_group_at(
    data.frame(value = "abcdefghij", check.names = FALSE),
    1L,
    "value",
    "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)",
    10L,
    "tenth"
  ),
  "invalid-range"
)
assert_error(
  openwrangler_r_frame_contract$extract_regex_group_at(
    data.frame(value = "alpha", check.names = FALSE),
    1L,
    "value",
    "([a-z]+)",
    1L,
    "first\nsecond"
  ),
  "invalid-column-name"
)
regex_astral_boundary <- openwrangler_r_frame_contract$extract_regex_group_at(
  data.frame(value = intToUtf8(rep.int(0x1f600L, 2048L)), check.names = FALSE),
  1L,
  "value",
  "(😀{2})",
  1L,
  "astral"
)
assert_identical(regex_astral_boundary$astral, "😀😀", "Regex extraction changed astral Unicode semantics")
assert_error(
  openwrangler_r_frame_contract$extract_regex_group_at(
    data.frame(value = intToUtf8(rep.int(0x1f600L, 2049L)), check.names = FALSE),
    1L,
    "value",
    "(😀{2})",
    1L,
    "astral"
  ),
  "invalid-view-query"
)
regex_limit_error <- tryCatch(
  {
    openwrangler_r_frame_contract$extract_regex_group_at(
      data.frame(value = paste0(rep.int("a", 8193L), collapse = ""), check.names = FALSE),
      1L,
      "value",
      "(a+)",
      1L,
      "oversized"
    )
    NULL
  },
  error = function(error) error
)
assert_identical(
  conditionMessage(regex_limit_error),
  "Regex extraction source values must contain at most 8,192 Unicode scalar values and 8,192 UTF-8 bytes.",
  "Regex extraction changed its portable source-limit diagnostic"
)
assert_error(
  openwrangler_r_frame_contract$split_text_columns_at(
    data.frame(value = "a||b", second = "keep", check.names = FALSE),
    1L,
    "value",
    "||",
    c("first", "second")
  ),
  "column-name-collision"
)
assert_error(
  openwrangler_r_frame_contract$split_text_columns_at(
    data.frame(value = "a||b", check.names = FALSE),
    1L,
    "value",
    "||",
    c("first", "__open_wrangler_internal_row_id_0")
  ),
  "reserved-column-name"
)
non_nullable_split_source <- data.frame(text = c("plain", "also plain"), check.names = FALSE)
non_nullable_split_capture <- openwrangler_r_frame_contract$capture_frame(non_nullable_split_source)
non_nullable_split_result <- openwrangler_r_frame_contract$split_text_column_at(
  non_nullable_split_source,
  1L,
  "text",
  "||",
  1L,
  "part"
)
non_nullable_split_result_capture <- openwrangler_r_frame_contract$capture_frame(
  non_nullable_split_result,
  nullability_source = non_nullable_split_capture,
  source_positions = c(1L, 1L),
  output_ids = c("r:c:0", "c:step:split-nullable:0"),
  text_transform_positions = 2L
)
assert_identical(
  non_nullable_split_result_capture$descriptor$schema[[2L]]$nullable,
  TRUE,
  "splitText hid out-of-range NA values behind non-null source metadata"
)

text_tools_tibble <- tibble::as_tibble(text_tools_frame)
text_tools_tibble_before <- unserialize(serialize(text_tools_tibble, NULL, version = 3L))
text_tools_tibble_result <- openwrangler_r_frame_contract$capitalize_text_column_at(
  text_tools_tibble,
  2L,
  "category"
)
assert_identical(
  class(text_tools_tibble_result),
  c("tbl_df", "tbl", "data.frame"),
  "capitalizeText changed the tibble class"
)
assert_identical(text_tools_tibble_result[[2L]], c("First", "Second", NA_character_, "", "Élan"), "tibble capitalizeText changed values")
assert_identical(text_tools_tibble, text_tools_tibble_before, "text tools mutated their source tibble")

text_tools_table <- data.table::data.table(primary_key = c(" [B] ", " [a] "), payload = c("ONE||", "TWO||tail"))
data.table::setkey(text_tools_table, primary_key)
text_tools_table_before <- data.table::copy(text_tools_table)
for (text_tool in list(
  openwrangler_r_frame_contract$capitalize_text_column_at,
  openwrangler_r_frame_contract$strip_text_column_at
)) {
  keyed_result <- text_tool(text_tools_table, 1L, "primary_key")
  unkeyed_result <- text_tool(as.data.frame(text_tools_table), 1L, "primary_key")
  assert_identical(keyed_result$primary_key, unkeyed_result$primary_key, "an in-place text tool changed a key column differently")
  assert_identical(data.table::key(keyed_result), NULL, "an in-place text tool kept a stale data.table key")
}
text_tools_table_result <- openwrangler_r_frame_contract$split_text_column_at(
  text_tools_table,
  2L,
  "payload",
  "||",
  1L,
  "suffix"
)
assert_identical(class(text_tools_table_result), c("data.table", "data.frame"), "splitText changed data.table class")
assert_identical(data.table::key(text_tools_table_result), "primary_key", "splitText lost the data.table key")
assert_identical(text_tools_table_result$suffix, c("", "tail"), "splitText changed keyed data.table row order")
assert_identical(text_tools_table, text_tools_table_before, "text tools mutated their source data.table")

for (invalid_text_tool in list(
  list(code = "invalid-view-query", run = function() openwrangler_r_frame_contract$strip_text_column_at(
    text_tools_frame,
    1L,
    "text",
    ""
  )),
  list(code = "invalid-view-query", run = function() openwrangler_r_frame_contract$split_text_column_at(
    text_tools_frame,
    1L,
    "text",
    "",
    0L,
    "part"
  )),
  list(code = "invalid-range", run = function() openwrangler_r_frame_contract$split_text_column_at(
    text_tools_frame,
    1L,
    "text",
    "||",
    -1L,
    "part"
  )),
  list(code = "invalid-column-name", run = function() openwrangler_r_frame_contract$split_text_column_at(
    text_tools_frame,
    1L,
    "text",
    "||",
    0L,
    "text"
  ))
)) {
  assert_error(invalid_text_tool$run(), invalid_text_tool$code)
}
assert_identical(text_tools_frame, text_tools_before, "text tools mutated their source data.frame")

text_cleanup_frame <- data.frame(
  text = c("alpha-12", "béta-34", NA_character_, ""),
  category = factor(c("alpha", NA, "béta", "alpha"), levels = c("alpha", "béta")),
  check.names = FALSE,
  row.names = c("row-a", "row-b", "row-c", "row-d")
)
text_cleanup_before <- unserialize(serialize(text_cleanup_frame, NULL, version = 3L))
literal_replaced <- openwrangler_r_frame_contract$find_replace_column_at(
  text_cleanup_frame,
  1L,
  "text",
  "-",
  "/"
)
assert_identical(
  literal_replaced$text,
  c("alpha/12", "béta/34", NA_character_, ""),
  "literal findReplace returned the wrong values"
)
regex_replaced <- openwrangler_r_frame_contract$find_replace_column_at(
  text_cleanup_frame,
  1L,
  "text",
  "^(.+)-([0-9]+)$",
  "\\2:\\1",
  TRUE,
  "regex result"
)
assert_identical(
  regex_replaced$`regex result`,
  c("12:alpha", "34:béta", NA_character_, ""),
  "regex findReplace lost captures, Unicode, or NA"
)
assert_identical(row.names(regex_replaced), row.names(text_cleanup_frame), "findReplace changed explicit row names")
factor_replaced <- openwrangler_r_frame_contract$find_replace_column_at(
  text_cleanup_frame,
  2L,
  "category",
  "a",
  "A",
  FALSE,
  "category result"
)
assert_identical(
  factor_replaced$`category result`,
  c("AlphA", NA_character_, "bétA", "AlphA"),
  "findReplace did not convert factor labels to character"
)
assert_identical(typeof(factor_replaced$`category result`), "character", "findReplace retained factor storage")

blank_replaced <- openwrangler_r_frame_contract$find_replace_column_at(
  data.frame(text = c("ab", "", NA_character_)),
  1L,
  "text",
  "",
  "\\1"
)
assert_identical(
  blank_replaced$text,
  c("\\1a\\1b\\1", "\\1", NA_character_),
  "literal blank findReplace did not preserve replacement text at character boundaries"
)
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    text_cleanup_frame,
    1L,
    "text",
    "(",
    "x",
    TRUE
  ),
  "could not apply"
)
regex_warning_error <- tryCatch(
  withCallingHandlers(
    openwrangler_r_frame_contract$find_replace_column_at(
      data.frame(text = paste0(strrep("a", 100L), "b")),
      1L,
      "text",
      "(*LIMIT_MATCH=1)(a+)+$",
      "x",
      TRUE
    ),
    warning = function(warning) stop("a raw regex warning escaped the R frame contract", call. = FALSE)
  ),
  error = identity
)
assert_identical(
  regex_warning_error$code,
  "invalid-view-query",
  "a regex resource warning did not fail the R draft as an invalid request"
)
assert_identical(
  conditionMessage(regex_warning_error),
  "Find and Replace could not apply the requested regular expression",
  "the R regex-warning diagnostic exposed engine details"
)
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    data.frame(text = paste(rep("x", 8192L), collapse = "")),
    1L,
    "text",
    "",
    "x"
  ),
  "operation-output-too-large"
)
for (escaped_replacement in c("\\\\1", "\\\\U", "\\\\L")) {
  escaped_result <- openwrangler_r_frame_contract$find_replace_column_at(
    data.frame(text = strrep("a", 4000L)),
    1L,
    "text",
    "(a)",
    escaped_replacement,
    TRUE
  )
  assert_identical(
    as.integer(nchar(escaped_result$text, type = "bytes")),
    8000L,
    "an escaped literal replacement was misclassified as a backreference or case directive"
  )
}
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    data.frame(text = strrep("a", 4096L)),
    1L,
    "text",
    "a",
    "xxx"
  ),
  "operation-output-too-large"
)
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    data.frame(text = strrep("a", 2700L)),
    1L,
    "text",
    "(?=(a+))",
    "\\1",
    TRUE
  ),
  "operation-output-too-large"
)
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    data.frame(text = strrep("a", 4096L)),
    1L,
    "text",
    "(a)",
    "\\1\\1\\1",
    TRUE
  ),
  "operation-output-too-large"
)
assert_error(
  openwrangler_r_frame_contract$find_replace_column_at(
    text_cleanup_frame,
    1L,
    "text",
    "alpha",
    "omega",
    FALSE,
    "category"
  ),
  "column-name-collision"
)

text_cleanup_table <- data.table::data.table(primary_key = c("b", "a"), payload = c("old-2", "old-1"))
data.table::setkey(text_cleanup_table, primary_key)
text_cleanup_table_before <- data.table::copy(text_cleanup_table)
table_upper_key <- openwrangler_r_frame_contract$upper_text_column_at(text_cleanup_table, 1L, "primary_key")
assert_identical(table_upper_key$primary_key, c("A", "B"), "in-place upperText did not change a data.table key column")
assert_identical(data.table::key(table_upper_key), NULL, "in-place upperText kept a stale data.table key")
table_replaced_key <- openwrangler_r_frame_contract$find_replace_column_at(text_cleanup_table, 1L, "primary_key", "a", "A")
assert_identical(table_replaced_key$primary_key, c("A", "b"), "in-place findReplace did not change a data.table key column")
assert_identical(data.table::key(table_replaced_key), NULL, "in-place findReplace kept a stale data.table key")
table_replaced <- openwrangler_r_frame_contract$find_replace_column_at(
  text_cleanup_table,
  1L,
  "primary_key",
  "a",
  "A",
  FALSE,
  "clean key"
)
assert_identical(data.table::key(table_replaced), "primary_key", "derived findReplace lost a data.table key")
assert_identical(table_replaced$`clean key`, c("A", "b"), "derived findReplace changed keyed source order")
assert_identical(text_cleanup_table, text_cleanup_table_before, "text transforms mutated their source data.table")
assert_identical(text_cleanup_frame, text_cleanup_before, "text transforms mutated their source data.frame")

}))
