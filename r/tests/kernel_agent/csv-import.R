
local({
  root <- tempfile("ow-csv-loader-")
  dir.create(root)
  on.exit(unlink(root, recursive = TRUE), add = TRUE)
  load_csv <- openwrangler_r_kernel_agent$load_csv_source
  maximum_columns <- openwrangler_r_frame_contract$limits$columns
  stopifnot(is.function(load_csv))
  cases <- list(
    list(text = "id,value,flag\n1,2.5,TRUE\n2,NA,FALSE\n", expected = data.frame(id = 1:2, value = c(2.5, NA_real_), flag = c(TRUE, FALSE))),
    list(text = "id,flag\n9007199254740992,true\n9007199254740993,false\n", expected = data.frame(id = c("9007199254740992", "9007199254740993"), flag = c("true", "false"))),
    list(text = "same,same,\n1,2,3", expected = structure(list(1L, 2L, 3L), names = c("same", "same", ""), row.names = 1L, class = "data.frame")),
    list(text = "1,alpha\n2,beta", header = FALSE, expected = data.frame(V1 = 1:2, V2 = c("alpha", "beta"))),
    list(text = "id\tlabel\n1\tZürich\n2\t\"two\nlines\"\n", delimiter = "\t", expected = data.frame(id = 1:2, label = c("Zürich", "two\nlines"))),
    list(text = "\ufeffid,label\r\n1,\U0001f600\r\n", expected = data.frame(id = 1L, label = "😀")),
    list(text = "\"first\nname\",value\n1,x\n", expected = structure(list(1L, "x"), names = c("first\nname", "value"), row.names = 1L, class = "data.frame")),
    list(text = "id,value", expected = data.frame(id = logical(), value = logical())),
    list(text = "id,value\n\n1,\n2,\"NA\"\n3,\"\"\n4, \n5,text\n", expected = data.frame(id = 1:5, value = c(NA_character_, NA_character_, NA_character_, " ", "text"))),
    list(text = "id;value\n1;2\n2;3", delimiter = ";", expected = data.frame(id = 1:2, value = 2:3)),
    list(text = paste0("id,value\n", paste0(1:8, ",x", collapse = "\n")), expected = data.frame(id = 1:8, value = rep("x", 8)))
  )
  cases <- c(cases, list(
    list(text = "\"one,two\",\"double\"\"quote\"\n", header = FALSE, expected = data.frame(V1 = "one,two", V2 = 'double"quote')),
    list(text = "\ufeff1,x\n2,y", header = FALSE, expected = data.frame(V1 = 1:2, V2 = c("x", "y")))
  ))
  cases <- c(cases, list(
    list(text = "\n \n\nid,label\n1,alpha\n", expected = data.frame(id = 1L, label = "alpha")),
    list(text = "\n\n1,alpha\n", header = FALSE, expected = data.frame(V1 = 1L, V2 = "alpha")),
    list(text = "\n \n1,alpha\n2,beta", header = FALSE, expected = data.frame(V1 = 1:2, V2 = c("alpha", "beta"))),
    list(text = "a\tb\n\t\n\t", delimiter = "\t", expected = data.frame(a = c(NA, NA), b = c(NA, NA))),
    list(text = "\t\n\t", header = FALSE, delimiter = "\t", expected = data.frame(V1 = c(NA, NA), V2 = c(NA, NA)))
  ))
  for (encoding in c("utf-16le", "utf-16be", "iso-8859-1", "windows-1252")) {
    cases <- c(cases, list(
      list(text = "same;same;\r1;'  é  ';'two\nlines'\r", encoding = encoding, delimiter = ";", quote = "'",
        expected = structure(list(1L, "  é  ", "two\nlines"), names = c("same", "same", ""), class = "data.frame", row.names = .set_row_names(1L))),
      list(text = "\r \r1;'  é  '\r2;'two\nlines'\r", encoding = encoding, header = FALSE, delimiter = ";", quote = "'",
        expected = data.frame(V1 = 1:2, V2 = c("  é  ", "two\nlines")))
    ))
  }
  cases <- c(cases, list(
    list(text = "id,label\n1,€\n", encoding = "windows-1252", expected = data.frame(id = 1L, label = "€")),
    list(bytes = c(charToRaw("id,label\n1,"), as.raw(129L), charToRaw("\n")), encoding = "iso-8859-1", expected = data.frame(id = 1L, label = intToUtf8(129L))),
    list(bytes = c(charToRaw("id,label\n1,"), as.raw(c(194L, 129L)), charToRaw("\n")), expected = data.frame(id = 1L, label = intToUtf8(129L))),
    list(bytes = c(charToRaw("id,label\n1,"), as.raw(c(255L, 195L, 40L)), charToRaw("\n")), encoding = "utf8-lossy", expected = data.frame(id = 1L, label = "\ufffd\ufffd(")),
    list(text = "id;label\r1;'two\r\nlines'\r", delimiter = ";", quote = "'", expected = data.frame(id = 1L, label = "two\r\nlines"))
  ))
  for (character in c("é", "€", "😀")) for (split in seq_len(nchar(character, type = "bytes") - 1L)) {
    value <- paste0(strrep("a", 65536L - 6L - split), character)
    cases <- c(cases, list(list(text = paste0("label\n", value, "\n"), encoding = "utf8-lossy", expected = data.frame(label = value))))
  }
  for (encoding in c("utf-16le", "utf-16be")) {
    value <- paste0(strrep("a", (65536L - 12L - 2L) / 2L), "😀")
    cases <- c(cases, list(list(text = paste0("label\n", value, "\n"), encoding = encoding, expected = data.frame(label = value))))
  }
  cases <- c(cases, list(
    list(text = "\r\r\"\",\"  \"\r\n1,text\r\n", header = FALSE, expected = data.frame(V1 = c(NA_integer_, 1L), V2 = c("  ", "text"))),
    list(text = " a ,  b \n", header = FALSE, expected = data.frame(V1 = " a ", V2 = "  b ")),
    list(text = "\ufeff\n \n1,x\n", header = FALSE, expected = data.frame(V1 = 1L, V2 = "x"))
  ))
  cases <- c(cases, list(
    list(text = "value\nx\n\n \n\t\n\"\"", expected = data.frame(value = c("x", " ", "\t", NA_character_))),
    list(text = " \n\n\t\nx\n\n \n\"\"", header = FALSE, expected = data.frame(V1 = c("x", " ", NA_character_))),
    list(text = "\"\"\nx\n", header = FALSE, expected = data.frame(V1 = c(NA_character_, "x"))),
    list(text = "a b\n'one two' 3\n", delimiter = " ", quote = "'", expected = data.frame(a = "one two", b = 3L)),
    list(text = "a,b\n one,two ,x\n", quote = " ", expected = data.frame(a = "one,two", b = "x")),
    list(text = "a,b\n\tone,two\t,x\n", quote = "\t", expected = data.frame(a = "one,two", b = "x"))
  ))
  # Split multibyte text, CRLF and doubled quotes at the actual fixed native read boundary.
  for (token in c("é", "€", "😀", "\r\n", "\"\"")) for (split in seq_len(nchar(token, type = "bytes") - 1L)) {
    prefix <- strrep("x", 65536L - 7L - split)
    encoded <- paste0(prefix, token, "tail")
    value <- paste0(prefix, if (token == "\"\"") "\"" else token, "tail")
    cases <- c(cases, list(list(text = paste0("label\n\"", encoded, "\"\n"), expected = data.frame(label = value))))
  }
  wide_names <- paste0("column", seq_len(maximum_columns))
  cases <- c(cases, list(list(text = paste(wide_names, collapse = ","),
    expected = structure(rep(list(logical()), maximum_columns), names = wide_names, row.names = integer(), class = "data.frame"))))
  generated_case_index <- length(cases) + 1L
  cases <- c(cases, list(
    list(text = "  id  ,\"  quoted  \",label\r\n1,x,\"one\rtwo\r\nthree\nfour\"\r\n", encoding = "windows-1252",
      expected = structure(list(1L, "x", "one\rtwo\r\nthree\nfour"), names = c("  id  ", "  quoted  ", "label"), row.names = 1L, class = "data.frame")),
    list(text = "\"first\rname\",\"second\r\nname\"\n1,2", expected = structure(list(1L, 2L), names = c("first\rname", "second\r\nname"), row.names = 1L, class = "data.frame")),
    list(text = "\"one\rtwo\",\"three\r\nfour\"\r", header = FALSE, expected = data.frame(V1 = "one\rtwo", V2 = "three\r\nfour")),
    list(text = "id,label\n1,\"literal\\n\\t\\\\text\"\n2,\"double\"\"quote\"", expected = data.frame(id = 1:2, label = c("literal\\n\\t\\\\text", "double\"quote")))
  ))
  normalized_before <- list.files(tempdir(), pattern = "^openwrangler-csv-", full.names = TRUE)
  for (index in seq_along(cases)) {
    case <- cases[[index]]
    path <- file.path(root, sprintf("accepted-%d.csv", index))
    bytes <- if (!is.null(case$bytes)) case$bytes else if (!is.null(case$encoding) && case$encoding != "utf8-lossy") iconv(case$text, from = "UTF-8", to = case$encoding, toRaw = TRUE)[[1L]] else charToRaw(enc2utf8(case$text))
    writeBin(bytes, path)
    connections <- getAllConnections()
    arguments <- list(path, if (is.null(case$header)) TRUE else case$header, if (is.null(case$delimiter)) "," else case$delimiter)
    if (!is.null(case$encoding)) arguments$encoding <- case$encoding
    if (!is.null(case$quote)) arguments$quote_char <- case$quote
    arguments$maximum_columns <- maximum_columns
    actual <- do.call(load_csv, arguments)
    assert_identical(getAllConnections(), connections, "CSV accepted input retained a connection")
    assert_identical(actual, case$expected, sprintf("CSV accepted case %d lost native values/types/names", index))
    assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "CSV loader changed source bytes")
  }
  assert_identical(list.files(tempdir(), pattern = "^openwrangler-csv-", full.names = TRUE), normalized_before, "CSV normalization retained a private temporary file")
  rejected <- list(
    raw(), charToRaw("\n\n"), charToRaw("a,b\n1\n"), charToRaw("a,b\n1,2,3\n"),
    charToRaw("a,b\n1,x\n \n2,y\n"),
    charToRaw("a,b\n1,\"unfinished\n"), c(charToRaw("a,b\n1,"), as.raw(0L), charToRaw("x\n")),
    c(charToRaw("a,b\n1,"), as.raw(255L), charToRaw("\n")),
    c(charToRaw(paste0("a,b\n", paste0(1:8, ",x\n", collapse = ""), "9,")), as.raw(255L), charToRaw("\n")),
    charToRaw(paste0("a,b\n", paste0(1:8, ",x\n", collapse = ""), "9,x,extra\n"))
  )
  rejected <- c(rejected, list(charToRaw('"unclosed,header\n1,x\n'), charToRaw('a,b\n1,"unclosed'), charToRaw('a,b\n1,"unclosed\n2,x\n')))
  rejected <- c(rejected, list(
    charToRaw("a,b\n1,\"x\"junk\n"), charToRaw("a,b\n1,a\"b\n")
  ))
  for (invalid in list(as.raw(255L), as.raw(c(192L, 175L)), as.raw(c(237L, 160L, 128L)))) {
    rejected <- c(rejected, list(c(charToRaw("a,"), invalid, charToRaw("\n1,x\n")), c(charToRaw("a,b\n1,"), invalid, charToRaw("\n"))))
  }
  for (index in seq_along(rejected)) {
    path <- file.path(root, sprintf("refused-%d.csv", index))
    bytes <- rejected[[index]]
    writeBin(bytes, path)
    connections <- getAllConnections()
    error <- tryCatch({ load_csv(path, maximum_columns = maximum_columns); NULL }, error = identity)
    assert_identical(getAllConnections(), connections, "CSV refused input retained a connection")
    if (!inherits(error, "error")) stop(sprintf("CSV refused case %d unexpectedly accepted", index), call. = FALSE)
    assert_identical(conditionMessage(error), "CSV input has invalid text, quoting or field counts, or exceeds native R limits. Check the selected encoding, delimiter and quote character.", "CSV refusal exposed source text")
    assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "Refused CSV changed source bytes")
  }
  wide_limit <- format(maximum_columns, big.mark = ",")
  wide_header <- function(name, count) paste0(paste(rep(name, count), collapse = ","), "\n")
  for (wide in list(
    list(text = wide_header("column", maximum_columns + 1L), count = format(maximum_columns + 1L, big.mark = ",")),
    list(text = wide_header(strrep("n", 40L), maximum_columns * 3L), count = paste("more than", wide_limit))
  )) {
    path <- file.path(root, "wide.csv")
    writeLines(wide$text, path, sep = "")
    error <- tryCatch({ load_csv(path, maximum_columns = maximum_columns); NULL }, error = identity)
    assert_identical(conditionMessage(error),
      sprintf("The file has %s columns, more than the %s that Open Wrangler reads in R.", wide$count, wide_limit),
      "a CSV wider than the column limit was not refused by width")
  }
  for (encoding in c("utf-16le", "utf-16be")) {
    valid <- iconv("id,label\n1,ok\n", from = "UTF-8", to = encoding, toRaw = TRUE)[[1L]]
    high_surrogate <- if (encoding == "utf-16le") as.raw(c(0L, 216L)) else as.raw(c(216L, 0L))
    for (tail in list(as.raw(65L), high_surrogate, as.raw(c(0L, 0L)))) {
      path <- file.path(root, "invalid-encoding.csv")
      bytes <- c(valid, tail)
      writeBin(bytes, path)
      error <- tryCatch(load_csv(path, encoding = encoding, maximum_columns = maximum_columns), error = identity)
      stopifnot(inherits(error, "error"))
      assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "Failed conversion changed source bytes")
    }
    bom <- if (encoding == "utf-16le") as.raw(c(255L, 254L)) else as.raw(c(254L, 255L))
    writeBin(c(bom, valid), path)
    assert_identical(load_csv(path, encoding = encoding, maximum_columns = maximum_columns), data.frame(id = 1L, label = "ok"), "UTF16 BOM changed decoded values")
  }
  conversion_refusals <- c(list(
    list(encoding = "windows-1252", bytes = as.raw(c(194L, 129L))),
    list(encoding = "utf8-lossy", bytes = as.raw(0L))
  ), lapply(c(129L, 141L, 143L, 144L, 157L), function(byte) list(encoding = "windows-1252", bytes = as.raw(byte))))
  for (case in conversion_refusals) {
    bytes <- c(charToRaw("id,label\n1,"), case$bytes, charToRaw("\n"))
    writeBin(bytes, path)
    error <- tryCatch(load_csv(path, encoding = case$encoding, maximum_columns = maximum_columns), error = identity)
    if (!inherits(error, "error")) stop(sprintf("CSV %s unexpectedly accepted bytes %s", case$encoding, paste(format(case$bytes), collapse = " ")), call. = FALSE)
    assert_identical(conditionMessage(error), "CSV input has invalid or incomplete text in the selected encoding", "CSV conversion refusal exposed source text")
    assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "Refused conversion changed source bytes")
  }
  for (encoding in c("utf8-lossy", "windows-1252", "utf-16le", "utf-16be")) for (after_boundary in 0:1) {
    width <- if (startsWith(encoding, "utf-16")) 2L else 1L
    prefix <- paste0("label\n", strrep("x", (65536L - 6L * width) / width - 1L + after_boundary))
    from <- if (encoding == "utf8-lossy") "UTF-8" else encoding
    bytes <- c(iconv(prefix, from = "UTF-8", to = from, toRaw = TRUE)[[1L]], rep(as.raw(0L), width), iconv("private text\n", from = "UTF-8", to = from, toRaw = TRUE)[[1L]])
    writeBin(bytes, path)
    error <- tryCatch(load_csv(path, encoding = encoding, maximum_columns = maximum_columns), error = identity)
    stopifnot(inherits(error, "error"))
    assert_identical(conditionMessage(error), "CSV input has invalid or incomplete text in the selected encoding", "CSV conversion exposed input text in its diagnostic")
  }
  writeBin(charToRaw('a,b\n1,"unfinished'), path)
  stopifnot(inherits(tryCatch(load_csv(path, encoding = "windows-1252", maximum_columns = maximum_columns), error = identity), "error"))
  assert_identical(getAllConnections(), connections, "CSV conversion failure retained a connection")
  assert_identical(list.files(tempdir(), pattern = "^openwrangler-csv-", full.names = TRUE), normalized_before, "CSV conversion failure retained a private temporary file")
  case <- cases[[generated_case_index]]
  path <- file.path(root, sprintf("accepted-%d.csv", generated_case_index))
  environment <- new.env(parent = baseenv())
  environment$.ow_csv_source <- load_csv(path, encoding = case$encoding, maximum_columns = maximum_columns)
  file_agent <- openwrangler_r_kernel_agent$new_agent(
    openwrangler_r_frame_contract, environment,
    file_source = list(path = path, format = "csv", header = TRUE, delimiter = ",", encoding = case$encoding, quoteChar = "\"")
  )
  on.exit(file_agent$dispose(), add = TRUE)
  opened <- dispatch_with(file_agent, "openSession", list(sessionId = session_id, variableName = ".ow_csv_source", page = page_window()))
  assert_identical(opened$kind, "page", "CSV session did not open")
  stale <- dispatch_with(file_agent, "previewStep", list(
    sessionId = session_id, revision = 0L, page = page_window(),
    step = list(id = "csv-old-header", kind = "cloneColumn", params = list(column = list(id = "r:c:0", name = "id"), newName = "copied"))
  ))
  assert_identical(stale$code, "stale_column", "CSV preserved header whitespace silently retargeted an old column reference")
  preview <- dispatch_with(file_agent, "previewStep", list(
    sessionId = session_id, revision = 0L, page = page_window(),
    step = list(id = "csv-clone", kind = "cloneColumn", params = list(column = list(id = "r:c:0", name = "  id  "), newName = "copied"))
  ))
  assert_identical(preview$kind, "stepPreview", "CSV cleaning did not preview")
  generated <- new.env(parent = baseenv())
  eval(parse(text = preview$code), envir = generated)
  expected <- case$expected
  expected$copied <- 1L
  assert_identical(generated$open_wrangler_result, expected, "Generated CSV loader/cleaning changed expected native output")
  assert_identical(ls(generated, all.names = TRUE), "open_wrangler_result", "Generated CSV leaked loader bindings")
  assert_identical(environment$.ow_csv_source, case$expected, "CSV cleaning mutated loaded source")
  assert_identical(readBin(path, "raw", 1024L), charToRaw(case$text), "Generated CSV changed source bytes")
  for (refusal in list(
    list(bytes = charToRaw('a,b\n1,"unfinished'), message = "CSV input has invalid text, quoting or field counts, or exceeds native R limits. Check the selected encoding, delimiter and quote character."),
    list(bytes = c(charToRaw('  id  ,"  quoted  ",label\r\n1,x,"'), as.raw(129L), charToRaw('"\r\n')), message = "CSV input has invalid or incomplete text in the selected encoding")
  )) {
    bytes <- refusal$bytes
    writeBin(bytes, path)
    failed <- new.env(parent = baseenv())
    error <- tryCatch(eval(parse(text = preview$code), envir = failed), error = identity)
    stopifnot(inherits(error, "error"))
    assert_identical(conditionMessage(error), refusal$message, "Generated CSV did not reject at its reader boundary")
    assert_identical(ls(failed, all.names = TRUE), character(), "Failed generated CSV load published bindings")
    assert_identical(readBin(path, "raw", length(bytes) + 1L), bytes, "Failed generated CSV changed source bytes")
    assert_identical(getAllConnections(), connections, "Failed generated CSV retained a connection")
    assert_identical(list.files(tempdir(), pattern = "^openwrangler-csv-", full.names = TRUE), normalized_before, "Failed generated CSV retained a private temporary file")
  }
})
agent$dispose()
