# Core Slice rows and Combine columns kernel-agent contract cases.
local({
  sources <- new.env(parent = baseenv())
  source <- data.frame(
    id = 1:8,
    a = c("a1", "a2", NA_character_, "", "a5", "a6", NA_character_, "a8"),
    b = c("b1", NA_character_, "b3", NA_character_, NA_character_, "b6", NA_character_, "b8"),
    c = c("c1", "c2", "", NA_character_, NA_character_, NA_character_, "", "c8"),
    region = factor(c("west", "east", "west", NA, "east", "west", "east", NA)),
    bucket = c(1L, 2L, 1L, 2L, 1L, 1L, 2L, 2L),
    check.names = FALSE,
    row.names = paste0("row-", 1:8)
  )
  sources$source_frame <- source
  before <- serialize(source, NULL, version = 3L)
  agent <- openwrangler_r_kernel_agent$new_agent(openwrangler_r_frame_contract, sources)
  on.exit({
    agent$dispose()
    rm("source_frame", envir = sources)
  }, add = TRUE)
  session <- "dada0000-0000-4000-8000-000000000001"
  invalid_session <- "dada0000-0000-4000-8000-000000000002"
  reference <- function(position, name) list(id = sprintf("r:c:%d", position - 1L), name = name)
  slice_step <- function(id, params) list(id = id, kind = "sliceRows", params = params)
  combine_step <- function(id, columns, delimiter, null_handling, new_column) list(
    id = id,
    kind = "combineColumns",
    params = list(
      columns = columns,
      delimiter = delimiter,
      nullHandling = null_handling,
      newColumn = new_column
    )
  )
  with_column <- function(frame, name, values) {
    frame[[name]] <- values
    frame
  }
  cases <- list(
    list(
      label = "slice first",
      step = slice_step("slice-first", list(mode = "first", count = 3L)),
      expected = source[1:3, , drop = FALSE]
    ),
    list(
      label = "slice last",
      step = slice_step("slice-last", list(mode = "last", count = 3L)),
      expected = source[6:8, , drop = FALSE]
    ),
    list(
      label = "slice random count",
      step = slice_step("slice-random-count", list(mode = "random", count = 3L, seed = 7L)),
      expected = source[c(3L, 7L, 8L), , drop = FALSE]
    ),
    list(
      label = "slice random percentage",
      step = slice_step("slice-random-percent", list(mode = "random", percentage = 62.5, seed = 7L)),
      expected = source[c(1L, 3L, 6L, 7L, 8L), , drop = FALSE]
    ),
    list(
      label = "slice stratified factor",
      step = slice_step("slice-stratified-factor", list(
        mode = "random", count = 4L, seed = 42L, stratifyColumn = reference(5L, "region")
      )),
      expected = source[c(1L, 6L, 7L, 8L), , drop = FALSE]
    ),
    list(
      label = "slice stratified percentage",
      step = slice_step("slice-stratified-percent", list(
        mode = "random", percentage = 62.5, seed = 7L, stratifyColumn = reference(5L, "region")
      )),
      expected = source[c(3L, 5L, 6L, 7L, 8L), , drop = FALSE]
    ),
    list(
      label = "slice stratified integer",
      step = slice_step("slice-stratified-integer", list(
        mode = "random", count = 4L, seed = 42L, stratifyColumn = reference(6L, "bucket")
      )),
      expected = source[c(2L, 5L, 6L, 7L), , drop = FALSE]
    ),
    list(
      label = "combine skip nulls",
      step = combine_step(
        "combine-skip",
        list(reference(2L, "a"), reference(3L, "b"), reference(4L, "c")),
        " | ",
        "skipNulls",
        "joined"
      ),
      expected = with_column(source, "joined", c(
        "a1 | b1 | c1", "a2 | c2", "b3 | ", "", "a5", "a6 | b6", "", "a8 | b8 | c8"
      )),
      output_id = "c:step:combine-skip:0"
    ),
    list(
      label = "combine propagate null",
      step = combine_step(
        "combine-propagate",
        list(reference(2L, "a"), reference(3L, "b"), reference(4L, "c")),
        " | ",
        "propagateNull",
        "joined"
      ),
      expected = with_column(source, "joined", c(
        "a1 | b1 | c1", NA_character_, NA_character_, NA_character_, NA_character_, NA_character_,
        NA_character_, "a8 | b8 | c8"
      )),
      output_id = "c:step:combine-propagate:0"
    ),
    list(
      label = "combine empty string",
      step = combine_step(
        "combine-empty",
        list(reference(2L, "a"), reference(3L, "b"), reference(4L, "c")),
        " | ",
        "emptyString",
        "joined"
      ),
      expected = with_column(source, "joined", c(
        "a1 | b1 | c1", "a2 |  | c2", " | b3 | ", " |  | ", "a5 |  | ",
        "a6 | b6 | ", " |  | ", "a8 | b8 | c8"
      )),
      output_id = "c:step:combine-empty:0"
    ),
    list(
      label = "combine factor text",
      step = combine_step(
        "combine-factor",
        list(reference(5L, "region"), reference(2L, "a")),
        " / ",
        "skipNulls",
        "label"
      ),
      expected = with_column(source, "label", c(
        "west / a1", "east / a2", "west", "", "east / a5", "west / a6", "east", "a8"
      )),
      output_id = "c:step:combine-factor:0"
    )
  )

  for (library in c("base", "dplyr", "data.table", "collapse")) {
    opened <- dispatch_with(agent, "openSession", list(
      sessionId = session, variableName = "source_frame", library = library, page = page_window()
    ))
    assert_identical(opened$kind, "page", sprintf("%s slice/combine session did not open", library))
    revision <- 0L
    for (case in cases) {
      preview <- dispatch_with(agent, "previewStep", list(
        sessionId = session, revision = revision, step = case$step, page = page_window()
      ))
      assert_identical(
        preview$kind,
        "stepPreview",
        sprintf("%s %s did not preview: %s", library, case$label, if (is.null(preview$message)) "no diagnostic" else preview$message)
      )
      assert_identical(
        preview$page$page$totalRows,
        nrow(case$expected),
        sprintf("%s %s reported the wrong row count", library, case$label)
      )
      assert_identical(
        length(preview$page$schema),
        ncol(case$expected),
        sprintf("%s %s reported the wrong column count", library, case$label)
      )
      assert_identical(
        length(preview$page$page$columnIds),
        ncol(case$expected),
        sprintf("%s %s returned the wrong page width", library, case$label)
      )
      expected_removed <- if (identical(case$step$kind, "sliceRows")) nrow(source) - nrow(case$expected) else 0L
      assert_identical(
        preview$diff$removedRows,
        as.integer(expected_removed),
        sprintf("%s %s reported the wrong removed row count", library, case$label)
      )
      assert_identical(
        preview$diff$addedRows,
        0L,
        sprintf("%s %s reported added rows", library, case$label)
      )
      if (!is.null(case$output_id)) {
        assert_identical(
          preview$page$schema[[ncol(case$expected)]]$id,
          case$output_id,
          sprintf("%s %s lost its stable output identity", library, case$label)
        )
        assert_identical(
          preview$diff$addedColumns,
          list(names(case$expected)[[ncol(case$expected)]]),
          sprintf("%s %s reported the wrong added column", library, case$label)
        )
      }
      generated <- new.env(parent = baseenv())
      generated$source_frame <- source
      eval(parse(text = preview$code), envir = generated)
      assert_identical(
        generated$open_wrangler_result,
        case$expected,
        sprintf("%s %s generated output disagreed with native execution", library, case$label)
      )
      assert_identical(
        serialize(generated$source_frame, NULL, version = 3L),
        before,
        sprintf("%s %s generated code mutated its source", library, case$label)
      )
      assert_identical(
        serialize(sources$source_frame, NULL, version = 3L),
        before,
        sprintf("%s %s live execution mutated its source", library, case$label)
      )
      discarded <- dispatch_with(agent, "discardDraft", list(
        sessionId = session, revision = preview$revision, page = page_window()
      ))
      assert_identical(discarded$kind, "planUpdated", sprintf("%s %s did not discard", library, case$label))
      revision <- discarded$revision
    }
    assert_identical(
      dispatch_with(agent, "closeSession", list(sessionId = session))$kind,
      "closed",
      sprintf("%s slice/combine session did not close", library)
    )
  }

  invalid_open <- dispatch_with(agent, "openSession", list(
    sessionId = invalid_session, variableName = "source_frame", page = page_window()
  ))
  assert_identical(invalid_open$kind, "page", "slice/combine invalid-input session did not open")
  invalid_cases <- list(
    list(step = slice_step("bad-mode", list(mode = "middle", count = 1L)), code = "invalid_request"),
    list(step = slice_step("bad-missing-count", list(mode = "first")), code = "invalid_request"),
    list(step = slice_step("bad-extra-argument", list(mode = "first", count = 1L, seed = 1L)), code = "invalid_request"),
    list(step = slice_step("bad-missing-seed", list(mode = "random", count = 1L)), code = "invalid_request"),
    list(step = slice_step("bad-two-sizes", list(mode = "random", count = 1L, percentage = 50, seed = 1L)), code = "invalid_request"),
    list(step = slice_step("bad-count", list(mode = "first", count = -1L)), code = "invalid_request"),
    list(step = slice_step("bad-percentage", list(mode = "random", percentage = 0, seed = 1L)), code = "invalid_request"),
    list(step = slice_step("bad-seed", list(mode = "random", count = 1L, seed = 2147483648)), code = "invalid_request"),
    list(
      step = slice_step("bad-stratify-stale", list(
        mode = "random", count = 1L, seed = 1L, stratifyColumn = reference(99L, "region")
      )),
      code = "stale_column"
    ),
    list(
      step = combine_step("bad-count", list(reference(2L, "a")), ",", "skipNulls", "joined"),
      code = "invalid_request"
    ),
    list(
      step = combine_step("bad-duplicate", list(reference(2L, "a"), reference(2L, "a")), ",", "skipNulls", "joined"),
      code = "invalid_request"
    ),
    list(
      step = combine_step("bad-type", list(reference(2L, "a"), reference(6L, "bucket")), ",", "skipNulls", "joined"),
      code = "invalid_request"
    ),
    list(
      step = combine_step("bad-collision", list(reference(2L, "a"), reference(3L, "b")), ",", "skipNulls", "a"),
      code = "invalid_request"
    ),
    list(
      step = combine_step(
        "bad-private",
        list(reference(2L, "a"), reference(3L, "b")),
        ",",
        "skipNulls",
        "__OPEN_WRANGLER_INTERNAL_ROW_ID_bad"
      ),
      code = "invalid_request"
    ),
    list(
      step = combine_step("bad-delimiter", list(reference(2L, "a"), reference(3L, "b")), "", "skipNulls", "joined"),
      code = "invalid_request"
    ),
    list(
      step = combine_step("bad-null", list(reference(2L, "a"), reference(3L, "b")), ",", "skip", "joined"),
      code = "invalid_request"
    ),
    list(
      step = combine_step(
        "bad-stale",
        list(reference(2L, "a"), list(id = "r:c:bad", name = "b")),
        ",",
        "skipNulls",
        "joined"
      ),
      code = "stale_column"
    )
  )
  for (case in invalid_cases) {
    refused <- dispatch_with(agent, "previewStep", list(
      sessionId = invalid_session, revision = 0L, step = case$step, page = page_window()
    ))
    assert_identical(refused$kind, "error", paste(case$step$id, "was accepted"))
    assert_identical(refused$code, case$code, paste(case$step$id, "returned the wrong diagnostic code"))
  }
  assert_identical(
    serialize(sources$source_frame, NULL, version = 3L),
    before,
    "invalid slice/combine requests mutated their source"
  )
  assert_identical(
    dispatch_with(agent, "closeSession", list(sessionId = invalid_session))$kind,
    "closed",
    "slice/combine invalid-input session did not close"
  )
})
