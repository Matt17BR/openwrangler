run_frame_contract_case("group-by", local({

# Exact integer sums retain cancellation across all native batch boundaries.
batch_values <- c(rep.int(2147483647L, 1000000L), rep.int(-2147483647L, 1000000L), 7L)
batch_source <- data.frame(group = rep.int("g", length(batch_values)), positive = batch_values, negative = -batch_values)
batch_before <- serialize(batch_source, NULL, version = 3L)
batch_result <- openwrangler_r_frame_contract$group_by_at(batch_source, 1L, "group", c(2L, 3L),
  c("positive", "negative"), c("sum", "sum"), c("positive_sum", "negative_sum"))
assert_identical(batch_result, data.frame(group = "g", positive_sum = 7L, negative_sum = -7L),
  "native integer Group By lost signed residuals across batches")
assert_identical(serialize(batch_source, NULL, version = 3L), batch_before, "batched Group By mutated its source")
rm(batch_values, batch_source, batch_before, batch_result)


group_identity_source <- data.frame(
  group = c("b", "a", "b"),
  value = c(1L, 2L, 3L),
  stringsAsFactors = FALSE,
  row.names = c("source-b-1", "source-a", "source-b-2")
)
group_identity_source_capture <- openwrangler_r_frame_contract$capture_frame(group_identity_source)
group_identity_result <- openwrangler_r_frame_contract$group_by_at(
  group_identity_source,
  1L,
  "group",
  2L,
  "value",
  "sum",
  "total"
)
group_identity_capture <- openwrangler_r_frame_contract$capture_group_result(
  group_identity_result,
  group_identity_source_capture,
  1L,
  2L,
  "sum",
  c("r:c:0", "c:step:group-identity:0")
)
group_identity_page <- openwrangler_r_frame_contract$materialize_page(
  group_identity_capture,
  row_limit = 10L,
  column_limit = 10L
)
assert_identical(
  group_identity_capture$descriptor$shape$rows,
  2L,
  "a grouped capture lost its actual row count"
)
assert_identical(
  group_identity_capture$rowOriginKind,
  "sequential",
  "grouped rows did not retain a compact sequential identity generation"
)
assert_identical(
  group_identity_capture$rowOriginOffset,
  3,
  "grouped rows reused identities from their source capture"
)
assert_identical(
  group_identity_capture$rowOrigins,
  numeric(),
  "grouped rows retained an unnecessary row-origin vector"
)
assert_identical(
  group_identity_capture$rowIdentityDomain,
  5,
  "a grouped capture did not expand the source identity domain"
)
assert_identical(
  group_identity_page$shape$rows,
  5,
  "a grouped page did not publish the expanded identity domain"
)
assert_identical(group_identity_page$page$totalRows, 2L, "a grouped page lost its actual visible row count")
assert_identical(
  vapply(group_identity_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:3", "r:r:4"),
  "grouped rows published identities from their source capture"
)
assert_identical(
  group_identity_page$frameSemantics$rowNames,
  "positional",
  "a grouped result retained source row-name semantics"
)
assert_true(
  all(vapply(group_identity_page$page$rows, function(row) is.null(row$rowLabel), logical(1L))),
  "a grouped result retained source row labels"
)
assert_identical(
  vapply(group_identity_page$page$rows, `[[`, character(1L), "id"),
  c("r:r:3", "r:r:4"),
  "a grouped page published overlapping row identities"
)

group_integer64_source <- data.frame(
  case = c("cancel", "cancel", "odd", "odd", "odd", "same", "same"),
  value = bit64::as.integer64(c(
    "9223372036854775806", "-9223372036854775805",
    "-9223372036854775805", "2", "9223372036854775806",
    "9223372036854775802", "9223372036854775806"
  )),
  stringsAsFactors = FALSE
)
group_integer64_before <- unserialize(serialize(group_integer64_source, NULL, version = 3L))
group_integer64_result <- openwrangler_r_frame_contract$group_by_at(
  group_integer64_source,
  1L,
  "case",
  c(2L, 2L),
  c("value", "value"),
  c("mean", "median"),
  c("value_mean", "value_median")
)
same_sign_midpoint <- assert_exact_warning(
  as.double(bit64::as.integer64("9223372036854775804")),
  c("simpleWarning", "warning", "condition"),
  "integer precision lost while converting to double",
  "the integer64 Group By midpoint expectation"
)
assert_identical(
  group_integer64_result$value_mean,
  c(0.5, 1, same_sign_midpoint),
  "integer64 Group By mean lost cancellation, odd-count, or same-sign precision"
)
assert_identical(
  group_integer64_result$value_median,
  c(0.5, 2, same_sign_midpoint),
  "integer64 Group By median lost cancellation, odd-count, or same-sign precision"
)
assert_identical(
  group_integer64_source,
  group_integer64_before,
  "integer64 Group By mutated its source dataframe"
)

group_integer64_sum_source <- data.frame(
  group = c("cancel", "cancel", "cancel", "limb", "limb", "wide", "wide", "missing", "negative", "negative", "negative"),
  value = bit64::as.integer64(c("9223372036854775807", "1", "-9223372036854775807",
    "-4294967297", "4294967296", "9007199254740993", "2", NA,
    "-9223372036854775807", "-1", "9223372036854775807")),
  stringsAsFactors = FALSE
)
group_integer64_sum_before <- serialize(group_integer64_sum_source, NULL, version = 3L)
for (library in c("base", "dplyr", "data.table", "collapse")) {
  group_integer64_sum_result <- openwrangler_r_frame_contract$group_by_at(
    group_integer64_sum_source, 1L, "group", 2L, "value", "sum", "value_sum", library = library
  )
  assert_identical(class(group_integer64_sum_result$value_sum), "integer64",
    "an exact R integer64 Group By sum changed output type")
  assert_identical(as.character(group_integer64_sum_result$value_sum), c("1", "-1", "9007199254740995", "0", "-1"),
    "an exact R integer64 Group By sum lost cancellation, low bits or all-missing zero")
  assert_identical(serialize(group_integer64_sum_source, NULL, version = 3L), group_integer64_sum_before,
    "an exact R integer64 Group By sum mutated its source")
}
assert_error(
  openwrangler_r_frame_contract$group_by_at(
    data.frame(
      group = c("overflow", "overflow"),
      value = bit64::as.integer64(c("9223372036854775807", "1")),
      stringsAsFactors = FALSE
    ),
    1L,
    "group",
    2L,
    "value",
    "sum",
    "value_sum"
  ),
  "outside the integer64 range"
)

}))
