# R kernel agent session lifecycle and request dispatch attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_session_attach <- function(envir) {
  evalq({
  new_agent <- function(frame_contract, source_environment = .GlobalEnv, export_root = NULL, file_source = NULL) {
    if (!is.null(file_source)) file_source <- validate_file_source(file_source)
    if (
      !is.list(frame_contract) ||
        !is.list(frame_contract$limits)
    ) {
      stop("Open Wrangler received an invalid R frame contract.", call. = FALSE)
    }
    if (!is.environment(source_environment)) {
      stop("Open Wrangler received an invalid R source environment.", call. = FALSE)
    }
    construction_complete <- FALSE
    export_lifecycle <- NULL
    on.exit({
      if (!construction_complete && !is.null(export_lifecycle)) try(export_lifecycle$dispose(), silent = TRUE)
    }, add = TRUE)
    if (
      !exists("openwrangler_r_kernel_exports", inherits = TRUE) ||
        !is.list(openwrangler_r_kernel_exports) ||
        !is.function(openwrangler_r_kernel_exports$new_lifecycle)
    ) {
      stop("Open Wrangler received an incomplete R export runtime.", call. = FALSE)
    }
    export_lifecycle <- openwrangler_r_kernel_exports$new_lifecycle(frame_contract, export_root, abort)

    sessions <- new.env(hash = TRUE, parent = emptyenv())
    pending_summaries <- new.env(hash = TRUE, parent = emptyenv())
    pending_stats <- new.env(hash = TRUE, parent = emptyenv())
    find_caches <- new.env(hash = TRUE, parent = emptyenv())
    filter_cache <- if (is.null(file_source)) NULL else frame_contract$new_file_filter_cache()
    disposed <- FALSE

    close_session_reads <- function(session_id = NULL) {
      for (records in list(pending_summaries, pending_stats)) {
        for (id in ls(records, all.names = TRUE)) {
          owner <- get(id, records, inherits = FALSE)
          if (is.null(session_id) || identical(owner$sessionId, session_id)) rm(list = id, envir = records)
        }
      }
      cached <- if (is.null(session_id)) ls(find_caches, all.names = TRUE) else intersect(session_id, ls(find_caches, all.names = TRUE))
      rm(list = cached, envir = find_caches)
      lookup_files$entries <- list()
      invisible(NULL)
    }

    dispose <- function() {
      disposed <<- TRUE
      frame_contract$clear_file_filter_cache(filter_cache)
      close_session_reads()
      rm(list = ls(sessions, all.names = TRUE), envir = sessions)
      export_lifecycle$dispose()
    }

    dispatch <- function(request, cleanup_receipt) {
      if (disposed) abort("runtime_error", "The R session agent is disposed")
      envelope <- exact_record(request, c("protocolVersion", "requestId", "priority", "request"), "request")
      if (!identical(envelope$protocolVersion, protocol_version)) {
        abort("invalid_request", "request.protocolVersion is unsupported")
      }
      priority <- bounded_text(envelope$priority, "request.priority", 16L)
      if (!priority %in% c("interactive", "background")) {
        abort("invalid_request", "request.priority is unsupported")
      }
      request_id <- identifier(envelope$requestId, "request.requestId")
      body <- envelope$request
      if (!is.list(body) || is.object(body) || is.null(names(body))) {
        abort("invalid_request", "request.request must be an object")
      }
      kind <- bounded_text(body$kind, "request.request.kind", 32L)
      payload <- body
      payload$kind <- NULL

      if (!is.null(file_source) && identical(file_source$format, "sqlite") &&
          kind %in% c("previewStep", "redoStep", "undoStep", "inspectStepInfo", "inspectStepPage",
            "applyDraft", "discardDraft", "exportData", "generateRunnableScript")) {
        abort("unsupported_source", "SQLite table sessions are read-only; cleaning steps and exports are unavailable.", TRUE)
      }

      # A library-switch candidate shares this private source with the session it
      # replaces. Replay and inspection can execute Custom Code, so source-reaching
      # changes wait across all sessions.
      if (kind %in% c("previewStep", "redoStep", "undoStep", "inspectStepPage", "applyDraft", "discardDraft")) {
        if (length(ls(pending_summaries, all.names = TRUE)) != 0L || length(ls(pending_stats, all.names = TRUE)) != 0L) {
          abort("read_in_progress", "Finish or cancel pending R profiles before changing the source", TRUE)
        }
        frame_contract$clear_file_filter_cache(filter_cache)
      }

      if (identical(kind, "openSession")) {
        payload <- exact_record(
          payload,
          c("sessionId", "variableName", "page", "library"),
          "request.payload",
          optional_fields = c("cloneFromSessionId", "cloneFromRevision")
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        library <- bounded_text(payload$library, "request.payload.library", 10L)
        if (!library %in% c("base", "dplyr", "data.table", "collapse")) {
          abort("invalid_request", "request.payload.library is unsupported")
        }
        frame_contract$require_r_library(library)
        variable_name <- bounded_text(
          payload$variableName,
          "request.payload.variableName",
          maximum_variable_name_bytes
        )
        if (!is.null(file_source) && !identical(variable_name, ".ow_csv_source")) {
          abort("invalid_source", "The managed CSV source binding cannot change")
        }
        if (identical(variable_name, "")) {
          abort("invalid_request", "request.payload.variableName may not be empty")
        }
        if (exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("duplicate_session", "The requested R session identity is already in use")
        }
        page <- decode_page(payload$page, frame_contract$limits)
        has_clone_session <- "cloneFromSessionId" %in% names(payload)
        has_clone_revision <- "cloneFromRevision" %in% names(payload)
        if (!identical(has_clone_session, has_clone_revision)) {
          abort("invalid_request", "R clone source fields must be provided together")
        }
        source_plain <- FALSE
        source_exact <- FALSE
        source_capture <- if (has_clone_session) {
          clone_session_id <- identifier(payload$cloneFromSessionId, "request.payload.cloneFromSessionId")
          clone_revision <- whole_number(
            payload$cloneFromRevision,
            "request.payload.cloneFromRevision",
            .Machine$integer.max
          )
          if (!exists(clone_session_id, envir = sessions, inherits = FALSE)) {
            abort("unknown_session", "The confirmed R clone source is no longer available", TRUE)
          }
          clone_session <- get(clone_session_id, envir = sessions, inherits = FALSE)
          if (!identical(clone_session$revision, as.integer(clone_revision))) {
            abort("stale_revision", "The confirmed R clone source revision changed", TRUE)
          }
          if (!identical(clone_session$variableName, variable_name)) {
            abort("invalid_request", "The confirmed R clone source variable changed", TRUE)
          }
          source_plain <- isTRUE(clone_session$sourcePlain)
          source_exact <- isTRUE(clone_session$sourceExact)
          confirmed_capture <- if (is.null(clone_session$original)) clone_session$source else clone_session$original
          frame_contract$isolate_capture(confirmed_capture)
        } else {
          if (!exists(variable_name, envir = source_environment, inherits = FALSE)) {
            abort("unknown_variable", "The selected R dataframe variable no longer exists", TRUE)
          }
          source_reader <- local({
            source_name <- variable_name
            source <- source_environment
            function() {
              if (
                !exists(source_name, envir = source, inherits = FALSE) ||
                  bindingIsActive(source_name, source)
              ) {
                return(NULL)
              }
              val <- get(source_name, envir = source, inherits = FALSE)
              an <- base::names(base::attributes(val))
              is_ordinary_df <- base::is.data.frame(val) &&
                !base::inherits(val, "tbl_df") &&
                !base::inherits(val, "data.table")
              rn0 <- base::.row_names_info(val, 0L)
              positional_rn <- base::.row_names_info(val, 1L) <= 0L ||
                (base::is.integer(rn0) && base::length(rn0) == 2L && base::is.na(rn0[[1L]]))
              plain_rows_and_names <- is_ordinary_df &&
                !base::is.object(base::attr(val, "names", exact = TRUE)) &&
                positional_rn &&
                !base::any(base::Encoding(base::names(val)) == "latin1") &&
                !base::any(base::vapply(base::unclass(val), function(col) !base::is.null(base::attr(col, "names", exact = TRUE)), logical(1L)))
              source_plain <<- plain_rows_and_names
              source_exact <<- plain_rows_and_names &&
                base::.row_names_info(val, 1L) <= 0L &&
                base::identical(base::class(val), "data.frame") &&
                base::length(an) == 3L &&
                base::all(base::match(an, c("class", "names", "row.names"), nomatch = 0L) > 0L)
              val
            }
          })
          frame_contract$capture_live_frame(source_reader)
        }
        result <- materialize(frame_contract, source_capture, page)
        session <- list(
          variableName = variable_name,
          library = library,
          fileSource = file_source,
          source = source_capture,
          sourcePlain = source_plain,
          sourceExact = source_exact,
          original = NULL,
          committed = NULL,
          draft = NULL,
          draftStep = NULL,
          draftBound = NULL,
          replaceStepId = NULL,
          plan = list(),
          redoPlan = list(),
          boundPlan = list(),
          inspectionBoundary = NULL,
          revision = 0L,
          editing = FALSE
        )
        response <- list(
          kind = "page",
          sessionId = session_id,
          exportFormats = I(export_lifecycle$formats()),
          library = library,
          page = result
        )
        preflight_response(request_id, response)
        assign(session_id, session, envir = sessions)
        return(response)
      }

      if (identical(kind, "listExcelSheets")) {
        payload <- exact_record(payload, c("sessionId"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        if (is.null(file_source) || !identical(file_source$format, "excel")) {
          abort("invalid_source", "Excel sheet discovery requires the retained Excel file source")
        }
        sheets <- tryCatch(excel_sheet_names(file_source$path),
          error = function(error) abort("runtime_error", diagnostic_message(error, "Excel sheet discovery failed"), TRUE))
        return(list(
          kind = "excelSheets", sessionId = session_id, sheets = I(sheets)))
      }

      if (identical(kind, "getPage")) {
        payload <- exact_record(payload, c("sessionId", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        session <- get(session_id, envir = sessions, inherits = FALSE)
        return(list(
          kind = "page",
          sessionId = session_id,
          page = materialize(frame_contract, active_capture(session), page, filter_cache)
        ))
      }

      if (kind %in% c("beginSummary", "continueSummary", "closeSummary", "beginDatasetStats", "continueDatasetStats", "closeDatasetStats")) {
        if (is.null(file_source)) abort("invalid_request", "Continued R profiles require a managed file source")
        is_summary <- kind %in% c("beginSummary", "continueSummary", "closeSummary")
        beginning <- kind %in% c("beginSummary", "beginDatasetStats")
        closing <- kind %in% c("closeSummary", "closeDatasetStats")
        id_field <- if (is_summary) "summaryId" else "statsId"
        payload <- exact_record(payload,
          c("sessionId", id_field, if (beginning) c(if (is_summary) "columns", "view") else if (!closing) "revision"),
          "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        id <- identifier(payload[[id_field]], paste0("request.payload.", id_field))
        records <- if (is_summary) pending_summaries else pending_stats
        owner <- if (exists(id, records, inherits = FALSE)) get(id, records, inherits = FALSE) else NULL
        if (!is.null(owner) && !identical(owner$sessionId, session_id)) {
          abort("invalid_request", "The pending R profile belongs to another session", TRUE)
        }
        response <- list(
          kind = if (is_summary) "summaryClosed" else "datasetStatsClosed", sessionId = session_id)
        response[[id_field]] <- id
        if (closing) {
          if (!is.null(owner)) rm(list = id, envir = records)
          return(response)
        }
        if (!exists(session_id, sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, sessions, inherits = FALSE)
        if (beginning) {
          if (exists(id, pending_summaries, inherits = FALSE) || exists(id, pending_stats, inherits = FALSE)) {
            abort("invalid_request", "The requested R profile identity is already in use", TRUE)
          }
          active_count <- sum(vapply(c(as.list(pending_summaries), as.list(pending_stats)), function(record)
            identical(record$sessionId, session_id), logical(1L)))
          if (active_count >= 2L) abort("read_in_progress", "This R session already has two pending profiles", TRUE)
          view <- decode_view(payload$view, frame_contract$limits)
          columns <- if (is_summary) decode_column_references(payload$columns, frame_contract$limits) else NULL
          if (is_summary && length(columns) != 1L) abort("invalid_request", "A continued R profile requires one column")
          owner <- new.env(parent = emptyenv())
          owner$sessionId <- session_id
          owner$revision <- session$revision
          owner$capture <- active_capture(session)
          owner$calculation <- if (is_summary) frame_contract$begin_summary(owner$capture, columns, view, filter_cache) else
            frame_contract$begin_dataset_stats(owner$capture, view, filter_cache)
          assign(id, owner, envir = records)
        } else {
          revision <- whole_number(payload$revision, "request.payload.revision", maximum_revision)
          if (is.null(owner)) abort("unknown_profile", "The requested R profile is no longer available", TRUE)
          if (!identical(owner$revision, as.integer(revision))) {
            abort("stale_revision", "The pending R profile revision does not match", TRUE)
          }
          if (!identical(session$revision, owner$revision) || !identical(active_capture(session), owner$capture)) {
            rm(list = id, envir = records)
            abort("stale_revision", "The R profile source changed", TRUE)
          }
        }
        # Only a successfully admitted owner may be retired by dispatch/encoding
        # failure. A rejected duplicate or mismatched receipt preserves its job.
        cleanup_receipt$records <- records
        cleanup_receipt$id <- id
        cleanup_receipt$owner <- owner
        result <- if (is_summary) frame_contract$advance_summary(owner$calculation, 64L, 0.1) else
          frame_contract$advance_dataset_stats(owner$calculation, 64L, 0.1)
        response$revision <- owner$revision
        response$kind <- if (is_summary) "summaryPending" else "datasetStatsPending"
        if (!is.null(result)) {
          rm(list = id, envir = records)
          response$kind <- if (is_summary) "summaryComplete" else "datasetStatsComplete"
          if (is_summary) response$summaries <- I(list(result)) else {
            result <- validate_dataset_stats_result(result, frame_contract$limits)
            response$totalRows <- result$totalRows
            response$stats <- result$stats
          }
        }
        return(response)
      }

      if (identical(kind, "getSummary")) {
        payload <- exact_record(payload, c("sessionId", "columns", "view"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        columns <- decode_column_references(payload$columns, frame_contract$limits)
        view <- decode_view(payload$view, frame_contract$limits)
        session <- get(session_id, envir = sessions, inherits = FALSE)
        return(list(
          kind = "summary",
          sessionId = session_id,
          summaries = frame_contract$materialize_summaries(active_capture(session), columns, view, filter_cache)
        ))
      }

      if (identical(kind, "getDatasetStats")) {
        payload <- exact_record(payload, c("sessionId", "view"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        view <- decode_view(payload$view, frame_contract$limits)
        result <- validate_dataset_stats_result(
          frame_contract$materialize_dataset_stats(active_capture(session), view, filter_cache),
          frame_contract$limits
        )
        return(list(
          kind = "datasetStats",
          sessionId = session_id,
          totalRows = result$totalRows,
          stats = result$stats
        ))
      }

      if (identical(kind, "getColumnValues")) {
        payload <- exact_record(
          payload,
          c("sessionId", "column", "view", "search", "limit"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        column <- decode_column_reference(
          payload$column,
          "request.payload.column",
          frame_contract$limits$columnIdBytes
        )
        view <- decode_view(payload$view, frame_contract$limits)
        search <- if (is.null(payload$search)) {
          NULL
        } else {
          bounded_text(payload$search, "request.payload.search", frame_contract$limits$textBytes)
        }
        limit <- whole_number(payload$limit, "request.payload.limit", 10000L)
        if (limit < 1L) abort("invalid_request", "request.payload.limit must be positive")
        session <- get(session_id, envir = sessions, inherits = FALSE)
        result <- frame_contract$materialize_column_values(active_capture(session), column, view, search, limit,
          if (length(view$filters) == 0L) NULL else filter_cache)
        response <- list(
          kind = "columnValues",
          sessionId = session_id,
          column = result$column,
          values = result$values,
          hasMore = result$hasMore
        )
        return(response)
      }

      if (identical(kind, "describeLookupFile")) {
        payload <- exact_record(payload, c("sessionId", "file"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        lookup <- read_lookup_file(decode_lookup_file(payload$file, "request.payload.file"), frame_contract)
        helpers <- frame_contract$lookup_columns_helpers
        names <- names(lookup)
        if (length(names) > frame_contract$limits$columns) {
          abort("runtime_error", sprintf(
            "The lookup file has %s columns; Look up columns reads files with at most %s.",
            format(length(names), big.mark = ","), format(frame_contract$limits$columns, big.mark = ",")
          ))
        }
        columns <- lapply(seq_along(names), function(index) {
          column <- .subset2(lookup, index)
          list(name = names[[index]], rawType = helpers$lookup_columns_raw_type(column), type = helpers$lookup_columns_type(column))
        })
        return(list(
          kind = "lookupFileDescribed",
          sessionId = session_id,
          columns = columns,
          rowCount = as.double(nrow(lookup))
        ))
      }

      if (identical(kind, "findCells")) {
        payload <- exact_record(
          payload,
          c("sessionId", "view", "query", "matchCase", "wholeCell", "direction", "columns", "from", "includeFrom", "includePosition"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        view <- decode_view(payload$view, frame_contract$limits)
        text <- bounded_text(payload$query, "request.payload.query", 4096L)
        if (!nzchar(text) || nchar(text, type = "chars") > 1024L) {
          abort("invalid_request", "request.payload.query must contain 1 to 1,024 characters")
        }
        for (field in c("matchCase", "wholeCell", "includeFrom", "includePosition")) {
          value <- payload[[field]]
          if (!is.logical(value) || length(value) != 1L || is.na(value)) {
            abort("invalid_request", sprintf("request.payload.%s must be a boolean", field))
          }
        }
        if (!identical(payload$direction, "next") && !identical(payload$direction, "previous")) {
          abort("invalid_request", "request.payload.direction must be next or previous")
        }
        columns <- if (is.null(payload$columns)) NULL else {
          if (!is.list(payload$columns) || is.object(payload$columns) || length(payload$columns) == 0L ||
              length(payload$columns) > frame_contract$limits$columns) {
            abort("invalid_request", "request.payload.columns must be a bounded non-empty array")
          }
          references <- lapply(seq_along(payload$columns), function(index) {
            decode_column_reference(payload$columns[[index]], sprintf("columns[%d]", index), frame_contract$limits$columnIdBytes)
          })
          if (anyDuplicated(vapply(references, `[[`, character(1L), "id", USE.NAMES = FALSE))) {
            abort("invalid_request", "request.payload.columns contains a repeated column identity")
          }
          references
        }
        from <- if (is.null(payload$from)) NULL else {
          origin <- exact_record(payload$from, c("row", "column"), "request.payload.from")
          list(
            row = whole_number(origin$row, "request.payload.from.row", frame_contract$limits$rows),
            column = decode_column_reference(origin$column, "request.payload.from.column", frame_contract$limits$columnIdBytes)
          )
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        if (!exists(session_id, envir = find_caches, inherits = FALSE)) {
          assign(session_id, new.env(parent = emptyenv()), envir = find_caches)
        }
        result <- frame_contract$find_cells(
          active_capture(session),
          view,
          list(text = text, matchCase = payload$matchCase, wholeCell = payload$wholeCell),
          columns,
          from,
          payload$includeFrom,
          identical(payload$direction, "previous"),
          filter_cache,
          get(session_id, envir = find_caches, inherits = FALSE),
          payload$includePosition
        )
        response <- list(
          kind = "cellsFound",
          sessionId = session_id,
          matchCount = result$matchCount
        )
        if (!is.null(result$match)) response$match <- result$match
        return(response)
      }

      if (kind %in% c("previewStep", "redoStep")) {
        is_redo <- identical(kind, "redoStep")
        payload <- exact_record(
          payload,
          c("sessionId", "revision", if (is_redo) "expectedStepId" else "step", "page"),
          "request.payload",
          optional_fields = if (is_redo) character() else "replaceStepId"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before previewing another step", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        step <- if (is_redo) {
          expected_step_id <- bounded_text(
            payload$expectedStepId,
            "request.payload.expectedStepId",
            maximum_step_id_bytes
          )
          if (identical(expected_step_id, "")) {
            abort("invalid_request", "request.payload.expectedStepId may not be empty")
          }
          if (length(session$redoPlan) == 0L) {
            abort("redo_unavailable", "There is no R step to redo in this session", TRUE)
          }
          saved <- session$redoPlan[[length(session$redoPlan)]]
          if (!identical(saved$id, expected_step_id)) {
            abort("invalid_request", "The requested R redo step does not match this session", TRUE)
          }
          saved
        } else {
          decode_transform_step(payload$step, frame_contract$limits, frame_contract$parse_finite_number)
        }
        replace_step_id <- if ("replaceStepId" %in% names(payload)) {
          value <- bounded_text(payload$replaceStepId, "request.payload.replaceStepId", maximum_step_id_bytes)
          if (identical(value, "")) abort("invalid_request", "request.payload.replaceStepId may not be empty")
          value
        } else {
          NULL
        }

        session <- begin_editing(frame_contract, session)
        view_schema_base <- session$committed

        retained_plan <- session$plan
        retained_bound_plan <- session$boundPlan
        base <- session$committed
        diff_before <- session$committed
        if (!is.null(replace_step_id)) {
          replace_indexes <- which(vapply(
            session$plan,
            function(applied) identical(applied$id, replace_step_id),
            logical(1L)
          ))
          if (length(replace_indexes) == 0L) {
            abort("invalid_request", "The selected applied R step no longer exists", TRUE)
          }
          if (length(replace_indexes) != 1L) {
            abort("invalid_request", "Applied R step IDs must be unique", TRUE)
          }
          if (!identical(step$id, replace_step_id)) {
            abort("invalid_request", "An edited R step must retain its applied step ID", TRUE)
          }
          replace_index <- replace_indexes[[1L]]
          retained_plan <- if (replace_index > 1L) session$plan[seq_len(replace_index - 1L)] else list()
          replayed <- replay_plan(
            frame_contract,
            session$original,
            retained_plan,
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )
          base <- replayed$capture
          retained_bound_plan <- replayed$boundPlan
          original_selected <- apply_step(
            frame_contract,
            base,
            session$plan[[replace_index]],
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )
          diff_before <- original_selected$capture
        }
        if (length(retained_plan) >= frame_contract$limits$columns) {
          abort("invalid_request", "The R cleaning plan has reached its supported step limit", TRUE)
        }
        if (any(vapply(retained_plan, function(applied) identical(applied$id, step$id), logical(1L)))) {
          abort("invalid_request", "Applied R step IDs must be unique", TRUE)
        }

        preflight_custom_code <- if (identical(step$kind, "customCode")) {
          compile_plan(
            session$variableName,
            c(retained_bound_plan, list(list(
              id = step$id,
              kind = step$kind,
              params = list(code = step$params$code)
            ))),
            frame_contract,
            session$fileSource,
            session$source$descriptor$schema,
            session$library,
            source_flavor = session$source$descriptor$dataframeFlavor,
            source_plain = isTRUE(session$sourcePlain),
            source_exact = isTRUE(session$sourceExact)
          )
        } else {
          NULL
        }

        applied <- apply_step(
          frame_contract,
          base,
          step,
          source_environment,
          session$variableName,
          session$library,
          session$fileSource
        )
        candidate <- session
        candidate$draft <- applied$capture
        candidate$draftStep <- step
        candidate$draftBound <- applied$bound
        candidate$replaceStepId <- replace_step_id
        candidate$editing <- TRUE
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        candidate_bound_plan <- c(retained_bound_plan, list(applied$bound))
        is_custom_code <- identical(applied$bound$kind, "customCode")
        effective_view <- reconcile_step_view(page$view, view_schema_base, candidate$draft, require_same_name = is_custom_code)
        effective_page <- page
        effective_page$view <- effective_view
        draft_page <- materialize(frame_contract, candidate$draft, effective_page)
        response <- list(
          kind = "stepPreview",
          sessionId = session_id,
          revision = candidate$revision,
          page = draft_page,
          diff = step_diff(
            applied$bound,
            frame_contract,
            diff_before,
            applied$capture,
            effective_page,
            after_page = draft_page
          ),
          code = if (!is.null(preflight_custom_code)) preflight_custom_code else compile_plan(
            candidate$variableName,
            candidate_bound_plan,
            frame_contract,
            candidate$fileSource,
            candidate$source$descriptor$schema,
            candidate$library,
            source_flavor = candidate$source$descriptor$dataframeFlavor,
            source_plain = isTRUE(candidate$sourcePlain),
            source_exact = isTRUE(candidate$sourceExact)
          )
        )
        if (is_custom_code) response$effectiveView <- effective_view
        if (identical(applied$bound$kind, "fillMissingValues")) {
          response$remainingMissingCells <- max(vapply(applied$bound$targets, function(target) {
            frame_contract$count_missing_at(
              candidate$draft,
              target$position,
              target$oldName
            )
          }, integer(1L), USE.NAMES = FALSE))
        }
        if (identical(applied$bound$kind, "byExample")) {
          retained_step <- list(id = step$id, kind = step$kind, params = step$params)
          retained_step$params$warnings <- I(step$params$warnings)
          response$retainedStep <- retained_step
        }
        if (!is.null(applied$warnings)) {
          response$warnings <- I(as.character(applied$warnings))
        }
        if (is_redo) {
          candidate$plan <- c(retained_plan, list(step))
          candidate$boundPlan <- candidate_bound_plan
          candidate$committed <- applied$capture
          candidate$draft <- NULL
          candidate$draftStep <- NULL
          candidate$draftBound <- NULL
          candidate$replaceStepId <- NULL
          candidate$redoPlan <- session$redoPlan[-length(session$redoPlan)]
          response$kind <- "planUpdated"
          response$action <- "redo"
        }
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (kind %in% c("inspectStepInfo", "inspectStepPage")) {
        payload <- if (identical(kind, "inspectStepInfo")) {
          exact_record(payload, c("sessionId", "revision", "stepId"), "request.payload")
        } else {
          exact_record(
            payload,
            c("sessionId", "revision", "stepId", "side", "page"),
            "request.payload"
          )
        }
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        step_id <- bounded_text(payload$stepId, "request.payload.stepId", maximum_step_id_bytes)
        if (identical(step_id, "")) abort("invalid_request", "request.payload.stepId may not be empty")
        matches <- which(vapply(session$plan, function(step) identical(step$id, step_id), logical(1L)))
        if (length(matches) != 1L) {
          abort("invalid_request", sprintf("Unknown or repeated applied R step: %s", step_id), TRUE)
        }
        step_index <- matches[[1L]]
        if (identical(kind, "inspectStepInfo")) {
          return(list(
            kind = "stepInspectionInfo",
            sessionId = session_id,
            revision = session$revision,
            stepId = step_id,
            stepIndex = as.integer(step_index - 1L),
            code = compile_plan(
              session$variableName,
              utils::head(session$boundPlan, step_index),
              frame_contract,
              session$fileSource,
              session$source$descriptor$schema,
              session$library,
              source_flavor = session$source$descriptor$dataframeFlavor,
              source_plain = isTRUE(session$sourcePlain),
            source_exact = isTRUE(session$sourceExact)
            )
          ))
        }
        side <- bounded_text(payload$side, "request.payload.side", 6L)
        if (!side %in% c("input", "output")) {
          abort("invalid_request", "request.payload.side must be input or output")
        }
        page <- decode_page(payload$page, frame_contract$limits)
        prefix <- utils::head(session$plan, step_index)
        boundary <- session$inspectionBoundary
        if (any(vapply(prefix, function(step) identical(step$kind, "customCode"), logical(1L)))) {
          if (is.null(boundary) || !identical(boundary$revision, session$revision) ||
            !identical(boundary$stepId, step_id)) {
            input <- replay_plan(
              frame_contract,
              session$original,
              utils::head(prefix, step_index - 1L),
              source_environment,
              session$variableName,
              session$library,
              session$fileSource
            )$capture
            output <- apply_step(
              frame_contract,
              input,
              prefix[[step_index]],
              source_environment,
              session$variableName,
              session$library,
              session$fileSource
            )$capture
            boundary <- list(revision = session$revision, stepId = step_id, input = input, output = output)
          }
          inspected_capture <- boundary[[side]]
        } else {
          inspected_capture <- replay_plan(
            frame_contract,
            session$original,
            utils::head(prefix, step_index - if (identical(side, "input")) 1L else 0L),
            source_environment,
            session$variableName,
            session$library,
            session$fileSource
          )$capture
          boundary <- NULL
        }
        inspection_page <- materialize(
          frame_contract,
          inspected_capture,
          page
        )
        inspection_page$schema <- NULL
        response <- list(
          kind = "stepInspectionPage",
          sessionId = session_id,
          revision = session$revision,
          stepId = step_id,
          stepIndex = as.integer(step_index - 1L),
          side = side,
          page = inspection_page
        )
        if (!identical(boundary, session$inspectionBoundary)) {
          preflight_response(request_id, response)
          session$inspectionBoundary <- boundary
          assign(session_id, session, envir = sessions)
        }
        return(response)
      }

      if (identical(kind, "applyDraft")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (is.null(session$draft) || is.null(session$draftStep) || is.null(session$draftBound)) {
          abort("invalid_request", "There is no R draft step to apply", TRUE)
        }
        if (
          !is.null(session$replaceStepId) &&
            (length(session$plan) == 0L ||
              !identical(session$plan[[length(session$plan)]]$id, session$replaceStepId))
        ) {
          abort(
            "invalid_request",
            "An earlier R step must be applied through the host plan-rewrite transaction",
            TRUE
          )
        }
        page <- decode_page(payload$page, frame_contract$limits)
        candidate <- session
        if (is.null(session$replaceStepId)) {
          candidate$plan <- c(session$plan, list(session$draftStep))
          candidate$boundPlan <- c(session$boundPlan, list(session$draftBound))
        } else {
          candidate$plan[[length(candidate$plan)]] <- session$draftStep
          candidate$boundPlan[[length(candidate$boundPlan)]] <- session$draftBound
        }
        candidate$committed <- session$draft
        candidate$redoPlan <- list()
        candidate$draft <- NULL
        candidate$draftStep <- NULL
        candidate$draftBound <- NULL
        candidate$replaceStepId <- NULL
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "apply", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "discardDraft")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (is.null(session$draft)) abort("invalid_request", "There is no R draft step to discard", TRUE)
        page <- decode_page(payload$page, frame_contract$limits)
        candidate <- session
        candidate$draft <- NULL
        candidate$draftStep <- NULL
        candidate$draftBound <- NULL
        candidate$replaceStepId <- NULL
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "discard", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "undoStep")) {
        payload <- exact_record(payload, c("sessionId", "revision", "page"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Discard the R draft before undoing an applied step", TRUE)
        }
        if (length(session$plan) == 0L) {
          abort("invalid_request", "There is no applied R step to undo", TRUE)
        }
        page <- decode_page(payload$page, frame_contract$limits)
        retained_plan <- session$plan[-length(session$plan)]
        replayed <- replay_plan(
          frame_contract,
          session$original,
          retained_plan,
          source_environment,
          session$variableName,
          session$library,
          session$fileSource
        )
        candidate <- session
        candidate$plan <- retained_plan
        candidate$redoPlan <- c(session$redoPlan, session$plan[length(session$plan)])
        candidate$boundPlan <- replayed$boundPlan
        candidate$committed <- replayed$capture
        candidate$editing <- TRUE
        candidate$revision <- next_revision(session)
        candidate$inspectionBoundary <- NULL
        response <- plan_response(session_id, "undo", candidate, page, frame_contract)
        preflight_response(request_id, response)
        assign(session_id, candidate, envir = sessions)
        return(response)
      }

      if (identical(kind, "generateRunnableScript")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before exporting a runnable script", TRUE)
        }
        if (is.null(session$fileSource)) {
          abort(
            "unsupported_source",
            "Runnable scripts require a file source. Notebook, document, and live R variable sessions cannot be exported as standalone scripts.",
            TRUE
          )
        }
        if (!session$fileSource$format %in% c("csv", "parquet", "jsonl", "dataset", "excel")) {
          abort(
            "unsupported_source",
            "Runnable scripts do not support R ecosystem files or SQLite tables. Open a CSV, TSV, Parquet, JSON Lines, or Excel file.",
            TRUE
          )
        }
        if (length(session$boundPlan) == 0L) {
          abort("invalid_request", "Add a cleaning step before exporting a runnable script", TRUE)
        }
        response <- list(
          kind = "runnableScript",
          sessionId = session_id,
          revision = session$revision,
          code = compile_plan(
            "df",
            session$boundPlan,
            frame_contract,
            session$fileSource,
            session$source$descriptor$schema,
            session$library,
            standalone = TRUE,
            result_schema = if (is.null(session$committed)) NULL else session$committed$descriptor$schema,
            source_flavor = session$source$descriptor$dataframeFlavor,
            source_plain = isTRUE(session$sourcePlain),
            source_exact = isTRUE(session$sourceExact)
          )
        )
        preflight_response(request_id, response)
        return(response)
      }

      if (identical(kind, "exportData")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId", "options"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        if (!is.null(session$draft)) {
          abort("invalid_request", "Apply or discard the current R draft before exporting data", TRUE)
        }
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        capture <- if (isTRUE(session$editing)) session$committed else session$source
        if (is.null(capture)) {
          abort("runtime_error", "The committed R dataframe is no longer available")
        }
        return(export_lifecycle$create(
          session_id,
          session$revision,
          export_id,
          capture,
          payload$options,
          function(exported) {
            response <- list(
              kind = "dataExported",
              sessionId = session_id,
              revision = session$revision,
              exportId = export_id,
              format = exported$format,
              rows = exported$rows,
              columns = exported$columns,
              bytes = exported$bytes
            )
            preflight_response(request_id, response)
            response
          }
        ))
      }

      if (identical(kind, "readDataExport")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId", "offset", "limit"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is no longer available", TRUE)
        }
        session <- get(session_id, envir = sessions, inherits = FALSE)
        assert_revision(session, payload$revision)
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        chunk <- export_lifecycle$read(
          session_id,
          session$revision,
          export_id,
          payload$offset,
          payload$limit
        )
        response <- list(
          kind = "dataExportChunk",
          sessionId = session_id,
          revision = session$revision,
          exportId = export_id,
          offset = chunk$offset,
          bytes = chunk$bytes,
          data = chunk$data
        )
        preflight_response(request_id, response)
        return(response)
      }

      if (identical(kind, "closeDataExport")) {
        payload <- exact_record(
          payload,
          c("sessionId", "revision", "exportId"),
          "request.payload"
        )
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        revision <- whole_number(payload$revision, "request.payload.revision", maximum_revision)
        export_id <- identifier(payload$exportId, "request.payload.exportId")
        export_lifecycle$close(session_id, revision, export_id)
        return(list(
          kind = "dataExportClosed",
          sessionId = session_id,
          revision = revision,
          exportId = export_id
        ))
      }

      if (identical(kind, "closeSession")) {
        payload <- exact_record(payload, c("sessionId"), "request.payload")
        session_id <- identifier(payload$sessionId, "request.payload.sessionId")
        if (!exists(session_id, envir = sessions, inherits = FALSE)) {
          abort("unknown_session", "The requested R session is already closed", TRUE)
        }
        frame_contract$clear_file_filter_cache(filter_cache)
        response <- list(
          kind = "closed",
          sessionId = session_id
        )
        preflight_response(request_id, response)
        export_lifecycle$close_session(session_id)
        close_session_reads(session_id)
        rm(list = session_id, envir = sessions)
        return(response)
      }

      abort("invalid_request", "request.kind is unsupported")
    }

    dispatch_json <- function(payload) {
      caller_jit <- compiler::enableJIT(0L)
      jit_state$caller <- caller_jit
      on.exit({
        jit_state$caller <- NULL
        compiler::enableJIT(caller_jit)
      }, add = TRUE)
      request_id <- ""
      cleanup_receipt <- new.env(parent = emptyenv())
      encoded <- FALSE
      on.exit({
        if (!encoded && !is.null(cleanup_receipt$owner) &&
            exists(cleanup_receipt$id, cleanup_receipt$records, inherits = FALSE) &&
            identical(get(cleanup_receipt$id, cleanup_receipt$records, inherits = FALSE), cleanup_receipt$owner)) {
          rm(list = cleanup_receipt$id, envir = cleanup_receipt$records)
        }
      }, add = TRUE)
      tryCatch(
        {
          if (!requireNamespace("jsonlite", quietly = TRUE)) {
            abort("missing_package", "The selected R kernel requires the jsonlite package")
          }
          payload <- bounded_text(payload, "request JSON", maximum_response_bytes)
          raw_request_id <- regexec(
            "\"requestId\"[[:space:]]*:[[:space:]]*\"([0-9a-f-]{36})\"",
            payload,
            perl = TRUE
          )[[1L]]
          if (!(length(raw_request_id) == 1L && identical(as.integer(raw_request_id[[1L]]), -1L))) {
            raw_fields <- regmatches(payload, list(raw_request_id))[[1L]]
            if (length(raw_fields) == 2L && grepl(identifier_pattern, raw_fields[[2L]], perl = TRUE)) {
              request_id <- raw_fields[[2L]]
            }
          }
          request <- jsonlite::fromJSON(payload, simplifyVector = FALSE)
          if (
            is.list(request) && is.character(request$requestId) &&
              length(request$requestId) == 1L && !is.na(request$requestId) &&
              grepl(identifier_pattern, request$requestId, perl = TRUE)
          ) {
            request_id <- request$requestId
          }
          reject_json_nul_escape(payload)
          if (
            is.list(request) && is.list(request$request) && identical(request$request$kind, "previewStep") &&
              is.list(request$request$step) && is.list(request$request$step$params) &&
              identical(request$request$step$kind, "byExample") &&
              json_has_negative_zero_number(payload)
          ) {
            abort("invalid_request", "R by-example requests cannot contain negative zero")
          }
          response <- dispatch(request, cleanup_receipt)
          result <- encode_response(wrap_wire_response(request_id, response))
          encoded <- TRUE
          result
        },
        openwrangler_r_kernel_error = function(error) {
          message <- diagnostic_message(error, "The R runtime request failed")
          encode_response(wrap_wire_response(request_id, list(
            kind = "error",
            code = error$code,
            message = message,
            recoverable = isTRUE(error$recoverable)
          )))
        },
        openwrangler_r_frame_error = function(error) {
          diagnostic <- frame_diagnostic(error)
          encode_response(wrap_wire_response(request_id, c(list(kind = "error"), diagnostic)))
        },
        error = function(error) {
          message <- diagnostic_message(error, "The R runtime request failed")
          encode_response(wrap_wire_response(request_id, list(
            kind = "error",
            code = "runtime_error",
            message = message,
            recoverable = FALSE
          )))
        }
      )
    }

    environment(dispatch_json) <- environment()
    construction_complete <- TRUE
    list(dispatch_json = dispatch_json, dispose = dispose)
  }

  }, envir = envir)
}
