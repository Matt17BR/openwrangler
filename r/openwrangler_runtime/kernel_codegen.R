# Readable R cleaning-plan code generation attached into openwrangler_r_kernel_agent.
openwrangler_r_kernel_codegen_attach <- function(envir) {
  evalq({
  r_compile_simple_predicate <- function(predicate, spec, ref) {
    op <- predicate$operator
    sem <- spec$semanticsKind
    if (identical(op, "isNull")) {
      return(if (identical(sem, "double")) sprintf("(is.na(%s) & !is.nan(%s))", ref, ref) else sprintf("is.na(%s)", ref))
    }
    if (identical(op, "isNotNull")) {
      return(if (identical(sem, "double")) sprintf("(!is.na(%s) | is.nan(%s))", ref, ref) else sprintf("!is.na(%s)", ref))
    }
    if (identical(op, "isNaN")) {
      return(if (identical(sem, "double")) sprintf("is.nan(%s)", ref) else "rep.int(FALSE, nrow(df))")
    }
    if (identical(op, "isNotNaN")) {
      return(if (identical(sem, "double")) sprintf("!is.nan(%s)", ref) else "rep.int(TRUE, nrow(df))")
    }
    present <- sprintf("!is.na(%s)", ref)
    if (identical(op, "contains")) {
      folded <- chartr("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", predicate$valueKey)
      return(sprintf("(%s & grepl(%s, chartr(\"ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"abcdefghijklmnopqrstuvwxyz\", enc2utf8(as.character(%s))), fixed = TRUE))", present, r_string(folded), ref))
    }
    if (identical(op, "startsWith")) {
      return(sprintf("(%s & startsWith(enc2utf8(as.character(%s)), %s))", present, ref, r_string(predicate$valueKey)))
    }
    if (identical(op, "endsWith")) {
      return(sprintf("(%s & endsWith(enc2utf8(as.character(%s)), %s))", present, ref, r_string(predicate$valueKey)))
    }
    sym <- switch(op, equals = "==", notEquals = "!=", gt = ">", gte = ">=", lt = "<", lte = "<=", between = NULL)
    if (identical(sem, "integer")) {
      if (identical(op, "between")) {
        return(sprintf(
          "(%s & (if (inherits(%s, \"integer64\")) %s >= bit64::as.integer64(%s) & %s <= bit64::as.integer64(%s) else as.double(%s) >= as.double(%s) & as.double(%s) <= as.double(%s)))",
          present, ref, ref, r_string(predicate$valueKey), ref, r_string(predicate$secondValueKey),
          ref, r_string(predicate$valueKey), ref, r_string(predicate$secondValueKey)
        ))
      }
      return(sprintf(
        "(%s & (if (inherits(%s, \"integer64\")) %s %s bit64::as.integer64(%s) else as.double(%s) %s as.double(%s)))",
        present, ref, ref, sym, r_string(predicate$valueKey), ref, sym, r_string(predicate$valueKey)
      ))
    }
    if (identical(sem, "difftime")) {
      scale <- switch(spec$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
      lhs <- sprintf("as.double(%s, units = \"secs\")", ref)
      if (identical(op, "between")) {
        return(sprintf("(%s & %s >= %s & %s <= %s)", present, lhs, r_number(predicate$valueKey * scale), lhs, r_number(predicate$secondValueKey * scale)))
      }
      return(sprintf("(%s & %s %s %s)", present, lhs, sym, r_number(predicate$valueKey * scale)))
    }
    lhs <- switch(
      sem,
      character =, factor = sprintf("enc2utf8(as.character(%s))", ref),
      date =, datetime = sprintf("as.double(%s)", ref),
      ref
    )
    if (identical(op, "between")) {
      return(sprintf("(%s & %s >= %s & %s <= %s)", present, lhs, row_target(predicate$valueKey, spec), lhs, row_target(predicate$secondValueKey, spec)))
    }
    sprintf("(%s & %s %s %s)", present, lhs, sym, row_target(predicate$valueKey, spec))
  }

  r_compile_simple_filter_expr <- function(model, use_nse = FALSE) {
    if (length(model$filters) == 0L) return(NULL)
    if (any(vapply(model$filters, function(flt) {
      !nzchar(flt$name) || flt$semanticsKind %in% c("clock_datetime", "integer64", "list", "struct")
    }, logical(1L)))) {
      return(NULL)
    }
    col_exprs <- character()
    for (flt in model$filters) {
      ref <- if (use_nse) r_ident(flt$name) else sprintf("df[[%s]]", r_string(flt$name))
      sem <- flt$semanticsKind
      conds <- character()
      vf <- flt$valueFilter
      if (!is.null(vf) && (length(vf$selectedKeys) > 0L || isTRUE(vf$includeNulls) || isTRUE(vf$includeNaN))) {
        parts <- character()
        if (length(vf$selectedKeys) > 0L) {
          if (identical(sem, "difftime")) {
            scale <- switch(flt$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
            targets <- sprintf("c(%s)", paste(vapply(vf$selectedKeys, function(k) r_number(k * scale), character(1L)), collapse = ", "))
            parts <- c(parts, sprintf("(!is.na(%s) & as.double(%s, units = \"secs\") %%in%% %s)", ref, ref, targets))
          } else if (identical(sem, "integer")) {
            parts <- c(parts, sprintf(
              "(!is.na(%s) & (if (inherits(%s, \"integer64\")) %s %%in%% bit64::as.integer64(%s) else as.double(%s) %%in%% as.double(%s)))",
              ref, ref, ref, r_character_vector(vf$selectedKeys), ref, r_character_vector(vf$selectedKeys)
            ))
          } else {
            cmp <- if (sem %in% c("character", "factor")) sprintf("enc2utf8(as.character(%s))", ref) else r_sanitize_identifier_lines(row_comparable(ref, flt))
            parts <- c(parts, sprintf("(!is.na(%s) & %s %%in%% %s)", ref, cmp, row_targets(vf$selectedKeys, flt)))
          }
        }
        if (isTRUE(vf$includeNulls)) {
          parts <- c(parts, if (identical(sem, "double")) sprintf("(is.na(%s) & !is.nan(%s))", ref, ref) else sprintf("is.na(%s)", ref))
        }
        if (isTRUE(vf$includeNaN)) {
          parts <- c(parts, if (identical(sem, "double")) sprintf("is.nan(%s)", ref) else "rep.int(FALSE, nrow(df))")
        }
        conds <- c(conds, if (length(parts) == 1L) parts[[1L]] else sprintf("(%s)", paste(parts, collapse = " | ")))
      }
      for (pred in flt$predicates) {
        conds <- c(conds, r_compile_simple_predicate(pred, flt, ref))
      }
      if (length(conds) > 0L) {
        join_op <- if (identical(flt$logic, "or")) " | " else " & "
        col_exprs <- c(col_exprs, if (length(conds) == 1L) conds[[1L]] else sprintf("(%s)", paste(conds, collapse = join_op)))
      }
    }
    if (length(col_exprs) == 0L) return(NULL)
    join_op <- if (identical(model$logic, "or")) " | " else " & "
    raw <- paste(col_exprs, collapse = join_op)
    # Strip redundant outer parens when single expression.
    if (length(col_exprs) == 1L && startsWith(raw, "(") && endsWith(raw, ")")) {
      depth <- 0L
      matched_outer <- TRUE
      chars <- strsplit(raw, "", fixed = TRUE)[[1L]]
      for (i in seq_len(length(chars) - 1L)) {
        if (chars[[i]] == "(") depth <- depth + 1L
        else if (chars[[i]] == ")") depth <- depth - 1L
        if (depth == 0L) { matched_outer <- FALSE; break }
      }
      if (matched_outer) raw <- substr(raw, 2L, nchar(raw) - 1L)
    }
    raw
  }

  r_compile_filter_rows_step <- function(script, step, library, positional) {
    model <- step$filterModel
    lines <- character()
    col_masks <- character()
    for (idx in seq_along(model$filters)) {
      flt <- model$filters[[idx]]
      v <- if (length(model$filters) == 1L) "values" else sprintf("values_%d", idx)
      nl <- if (length(model$filters) == 1L) "is_null" else sprintf("is_null_%d", idx)
      nn <- if (length(model$filters) == 1L) "is_nan" else sprintf("is_nan_%d", idx)
      lines <- c(lines, sprintf("%s <- %s", v, r_col_expr(flt$name, flt$position, positional)))
      if (identical(flt$semanticsKind, "double")) {
        lines <- c(lines, sprintf("%s <- is.nan(%s)", nn, v), sprintf("%s <- is.na(%s) & !%s", nl, v, nn))
      } else if (identical(flt$semanticsKind, "clock_datetime")) {
        lines <- c(lines, sprintf("%s <- vctrs::vec_detect_missing(%s)", nl, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      } else if (flt$semanticsKind %in% c("integer", "integer64")) {
        lines <- c(lines, sprintf("%s <- if (inherits(%s, \"integer64\")) bit64::is.na.integer64(%s) else is.na(%s)", nl, v, v, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      } else {
        lines <- c(lines, sprintf("%s <- is.na(%s)", nl, v), sprintf("%s <- rep.int(FALSE, nrow(df))", nn))
      }
      conds <- character()
      vf <- flt$valueFilter
      if (!is.null(vf) && (length(vf$selectedKeys) > 0L || isTRUE(vf$includeNulls) || isTRUE(vf$includeNaN))) {
        parts <- character()
        if (length(vf$selectedKeys) > 0L) {
          if (identical(flt$semanticsKind, "difftime")) {
            scale <- switch(flt$units, secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800, 1)
            targets <- sprintf("c(%s)", paste(vapply(vf$selectedKeys, function(k) r_number(k * scale), character(1L)), collapse = ", "))
            parts <- c(parts, sprintf("((!%s & !%s) & as.double(%s, units = \"secs\") %%in%% %s)", nl, nn, v, targets))
          } else if (identical(flt$semanticsKind, "integer")) {
            parts <- c(parts, sprintf(
              "((!%s & !%s) & (if (inherits(%s, \"integer64\")) %s %%in%% bit64::as.integer64(%s) else as.double(%s) %%in%% as.double(%s)))",
              nl, nn, v, v, r_character_vector(vf$selectedKeys), v, r_character_vector(vf$selectedKeys)
            ))
          } else {
            if (flt$semanticsKind %in% c("character", "factor")) r_add_utf8_text_helper(script)
            cmp <- if (flt$semanticsKind %in% c("character", "factor")) sprintf("utf8_text(%s)", v) else row_comparable(v, flt)
            cmp <- r_sanitize_identifier_lines(cmp)
            parts <- c(parts, sprintf("((!%s & !%s) & %s %%in%% %s)", nl, nn, cmp, row_targets(vf$selectedKeys, flt)))
          }
        }
        if (isTRUE(vf$includeNulls)) parts <- c(parts, nl)
        if (isTRUE(vf$includeNaN)) parts <- c(parts, nn)
        conds <- c(conds, sprintf("(%s)", paste(parts, collapse = " | ")))
      }
      for (pred in flt$predicates) {
        conds <- c(conds, r_readable_predicate_expr(script, pred, flt, v, nl, nn))
      }
      if (length(conds) > 0L) {
        mvar <- if (length(model$filters) == 1L) "mask" else sprintf("mask_%d", idx)
        join_op <- if (identical(flt$logic, "or")) " | " else " & "
        lines <- c(lines, sprintf("%s <- %s", mvar, paste(conds, collapse = join_op)))
        col_masks <- c(col_masks, mvar)
      }
    }
    if (length(col_masks) == 0L) {
      lines <- c(lines, "rows <- seq_len(nrow(df))")
    } else if (length(col_masks) == 1L) {
      lines <- c(lines, sprintf("rows <- which(%s)", col_masks[[1L]]))
    } else {
      join_op <- if (identical(model$logic, "or")) " | " else " & "
      lines <- c(lines, sprintf("rows <- which(%s)", paste(col_masks, collapse = join_op)))
    }
    if (length(model$sort) > 0L) {
      r_add_sort_order_helper(script, library, r_sort_rules_simple(model$sort))
      for (rule in rev(model$sort)) {
        lines <- c(lines, sprintf(
          "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
          r_col_expr(rule$name, rule$position, positional),
          if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
          if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
        ))
      }
    }
    r_add_slice_rows_helper(script, library)
    lines <- c(lines, "df <- slice_rows(df, rows)")
    if (length(model$sort) > 0L) {
      lines <- c(lines, "if (inherits(df, \"data.table\")) data.table::setkey(df, NULL)")
    }
    lines
  }

  r_add_finite_numbers_helper <- function(script) {
    script$add_helper(
      "finite_numbers",
      "Convert numeric values to finite doubles while preserving missing values.",
      c(
        "finite_numbers <- function(values) {",
        "  values <- suppressWarnings(as.double(values))",
        "  values[!is.finite(values)] <- NA_real_",
        "  values",
        "}"
      )
    )
  }

  r_add_coalesce_values_helper <- function(script) {
    script$add_helper(
      "coalesce_values",
      "Choose the first present value from each typed vector argument.",
      c(
        "coalesce_values <- function(values, n = NULL) {",
        "  if (is.null(n)) n <- max(vapply(values, length, integer(1L)))",
        "  expand <- function(v) if (length(v) == 1L && n != 1L) rep.int(v, n) else v",
        "  result <- expand(values[[1L]])",
        "  if (length(values) > 1L) {",
        "    for (index in seq.int(2L, length(values))) {",
        "      missing <- is.na(result)",
        "      if (any(missing)) result[missing] <- expand(values[[index]])[missing]",
        "    }",
        "  }",
        "  result",
        "}"
      )
    )
  }

  r_add_concat_text_values_helper <- function(script) {
    script$add_helper(
      "concat_text_values",
      "Join text vectors row by row while propagating missing values.",
      c(
        "concat_text_values <- function(values, n = NULL) {",
        "  if (is.null(n)) n <- max(vapply(values, length, integer(1L)))",
        "  vals <- lapply(values, function(v) if (length(v) == 1L && n != 1L) rep.int(as.character(v), n) else as.character(v))",
        "  missing <- Reduce(`|`, lapply(vals, is.na), init = logical(n))",
        "  result <- do.call(paste0, vals)",
        "  result[missing] <- NA_character_",
        "  unname(result)",
        "}"
      )
    )
  }

  r_add_combine_skip_nulls_helper <- function(script) {
    script$add_helper(
      "combine_skip_nulls",
      "Join text columns while omitting missing values.",
      c(
        "combine_skip_nulls <- function(cols, sep) {",
        "  vals <- lapply(cols, as.character)",
        "  n <- length(vals[[1L]])",
        "  if (n == 0L) return(character())",
        "  present <- !do.call(cbind, lapply(vals, is.na))",
        "  out <- character(n)",
        "  complete <- rowSums(!present) == 0L",
        "  if (any(complete)) out[complete] <- do.call(paste, c(lapply(vals, `[`, complete), list(sep = sep)))",
        "  for (i in which(rowSums(present) > 0L & !complete)) {",
        "    parts <- vapply(vals, `[[`, character(1L), i)",
        "    out[[i]] <- paste(parts[present[i, ]], collapse = sep)",
        "  }",
        "  out",
        "}"
      )
    )
  }

  r_compile_expression_step <- function(script, step, library, positional, add_clock_helpers = NULL, direct_assign = NULL) {
    counter <- 0L
    next_name <- function(prefix) {
      counter <<- counter + 1L
      sprintf("%s_%d", prefix, counter)
    }
    lines <- character()
    add_line <- function(line) lines <<- c(lines, line)
    is_scalar_literal <- function(node) identical(node$kind, "literal")
    compile_literal <- function(node, expected, vectorize = FALSE) {
      lit <- if (is.null(node$value)) {
        switch(expected, number = "NA_real_", string = "NA_character_", boolean = "NA")
      } else if (identical(expected, "number")) {
        r_number(as.double(node$value))
      } else if (identical(expected, "string")) {
        r_string(node$value)
      } else {
        if (isTRUE(node$value)) "TRUE" else "FALSE"
      }
      if (vectorize) sprintf("rep.int(%s, nrow(df))", lit) else lit
    }
    compile_expr <- function(node, expected) {
      kind <- node$kind
      if (identical(kind, "literal")) {
        return(compile_literal(node, expected, vectorize = FALSE))
      }
      if (identical(kind, "column")) {
        source <- r_col_expr(node$name, node$position, positional)
        if (identical(expected, "number")) {
          r_add_finite_numbers_helper(script)
          return(sprintf("finite_numbers(%s)", source))
        }
        if (identical(expected, "string")) return(sprintf("as.character(%s)", source))
        return(sprintf("as.logical(%s)", source))
      }
      if (identical(kind, "condition")) {
        source <- r_col_expr(node$name, node$position, positional)
        sem <- node$semanticsKind
        if (!identical(sem, "clock_datetime") && !identical(sem, "integer64") && !positional) {
          return(r_compile_simple_predicate(node$resolvedPredicate, node, source))
        }
        column_variable <- next_name("cond_col")
        nan_variable <- next_name("cond_nan")
        null_variable <- next_name("cond_null")
        predicate_expression <- r_readable_predicate_expr(
          script,
          node$resolvedPredicate,
          node,
          column_variable,
          null_variable,
          nan_variable
        )
        needs_null <- grepl(null_variable, predicate_expression, fixed = TRUE)
        needs_nan <- grepl(nan_variable, predicate_expression, fixed = TRUE)
        if (identical(sem, "double") && needs_null) needs_nan <- TRUE
        add_line(sprintf("%s <- %s", column_variable, source))
        if (identical(sem, "double")) {
          if (needs_nan) add_line(sprintf("%s <- is.nan(%s)", nan_variable, column_variable))
          if (needs_null) add_line(sprintf("%s <- is.na(%s) & !%s", null_variable, column_variable, nan_variable))
        } else {
          if (needs_null) {
            if (identical(sem, "clock_datetime")) {
              if (is.function(add_clock_helpers)) add_clock_helpers()
              add_line(sprintf("%s <- vctrs::vec_detect_missing(%s)", null_variable, column_variable))
            } else if (identical(sem, "integer64")) {
              add_line(sprintf("%s <- bit64::is.na.integer64(%s)", null_variable, column_variable))
            } else if (identical(sem, "integer")) {
              add_line(sprintf(
                "%s <- if (inherits(%s, \"integer64\")) bit64::is.na.integer64(%s) else is.na(%s)",
                null_variable, column_variable, column_variable, column_variable
              ))
            } else {
              add_line(sprintf("%s <- is.na(%s)", null_variable, column_variable))
            }
          }
          if (needs_nan) add_line(sprintf("%s <- rep.int(FALSE, nrow(df))", nan_variable))
        }
        return(sprintf("(%s)", predicate_expression))
      }
      if (identical(kind, "binary")) {
        left <- compile_expr(node$left, "number")
        right <- compile_expr(node$right, "number")
        r_add_finite_numbers_helper(script)
        if (identical(node$operator, "modulo")) {
          lvar <- if (is_scalar_literal(node$left)) left else { v <- next_name("mod_l"); add_line(sprintf("%s <- %s", v, left)); v }
          rvar <- if (is_scalar_literal(node$right)) right else { v <- next_name("mod_r"); add_line(sprintf("%s <- %s", v, right)); v }
          return(sprintf("finite_numbers(suppressWarnings(%s - %s * floor(%s / %s)))", lvar, rvar, lvar, rvar))
        }
        expression <- switch(
          node$operator,
          add = sprintf("%s + %s", left, right),
          subtract = sprintf("%s - %s", left, right),
          multiply = sprintf("%s * %s", left, right),
          divide = sprintf("suppressWarnings(%s / %s)", left, right),
          power = sprintf("suppressWarnings((%s) ^ (%s))", left, right)
        )
        return(sprintf("finite_numbers(%s)", expression))
      }
      if (identical(kind, "call")) {
        function_name <- node[["function"]]
        arguments <- node$arguments
        if (function_name %in% c("abs", "round", "clip", "log", "sqrt")) {
          value <- compile_expr(arguments[[1L]], "number")
          r_add_finite_numbers_helper(script)
          expression <- if (identical(function_name, "abs")) {
            sprintf("abs(%s)", value)
          } else if (identical(function_name, "round")) {
            sprintf("round(%s, digits = %d)", value, as.integer(arguments[[2L]]$value))
          } else if (identical(function_name, "clip")) {
            sprintf(
              "pmin(pmax(%s, %s), %s)",
              value,
              r_number(as.double(arguments[[2L]]$value)),
              r_number(as.double(arguments[[3L]]$value))
            )
          } else if (identical(function_name, "log")) {
            sprintf("suppressWarnings(log(%s))", value)
          } else {
            sprintf("suppressWarnings(sqrt(%s))", value)
          }
          return(sprintf("finite_numbers(%s)", expression))
        }
        if (identical(function_name, "coalesce")) {
          values <- vapply(seq_along(arguments), function(index) compile_expr(arguments[[index]], expected), character(1L))
          r_add_coalesce_values_helper(script)
          return(sprintf("coalesce_values(list(%s), nrow(df))", paste(values, collapse = ", ")))
        }
        if (function_name %in% c("lower", "upper", "trim")) {
          value <- compile_expr(arguments[[1L]], "string")
          if (identical(function_name, "lower")) return(sprintf("tolower(%s)", value))
          if (identical(function_name, "upper")) return(sprintf("toupper(%s)", value))
          return(sprintf("trimws(%s, whitespace = %s)", value, r_string("[ \t\r\n\x0b\x0c]")))
        }
        if (identical(function_name, "length")) {
          value <- compile_expr(arguments[[1L]], "string")
          r_add_finite_numbers_helper(script)
          return(sprintf("finite_numbers(nchar(as.character(%s), type = \"chars\", allowNA = FALSE, keepNA = TRUE))", value))
        }
        if (identical(function_name, "concat")) {
          values <- vapply(seq_along(arguments), function(index) compile_expr(arguments[[index]], "string"), character(1L))
          r_add_concat_text_values_helper(script)
          return(sprintf("concat_text_values(list(%s), nrow(df))", paste(values, collapse = ", ")))
        }
        stop("Unsupported expression function in generated R code", call. = FALSE)
      }
      if (identical(kind, "logic")) {
        operands <- vapply(seq_along(node$operands), function(index) {
          operand <- compile_expr(node$operands[[index]], "boolean")
          sprintf("(!is.na(%s) & %s)", operand, operand)
        }, character(1L))
        if (identical(node$operator, "not")) {
          return(sprintf("(!%s)", operands[[1L]]))
        }
        joiner <- if (identical(node$operator, "and")) " & " else " | "
        return(sprintf("(%s)", paste(operands, collapse = joiner)))
      }
      if (identical(kind, "case")) {
        otherwise <- if (is_scalar_literal(node$otherwise)) {
          compile_literal(node$otherwise, expected, vectorize = TRUE)
        } else {
          compile_expr(node$otherwise, expected)
        }
        variable <- next_name("case_value")
        add_line(sprintf("%s <- %s", variable, otherwise))
        if (length(node$branches) > 0L) {
          for (index in rev(seq_along(node$branches))) {
            branch <- node$branches[[index]]
            cond_expr <- compile_expr(branch$when, "boolean")
            cond_var <- next_name("cond")
            add_line(sprintf("%s <- %s", cond_var, cond_expr))
            add_line(sprintf("%s[is.na(%s)] <- FALSE", cond_var, cond_var))
            if (is_scalar_literal(branch$then)) {
              add_line(sprintf("%s[%s] <- %s", variable, cond_var, compile_literal(branch$then, expected, vectorize = FALSE)))
            } else {
              then_expr <- compile_expr(branch$then, expected)
              then_var <- next_name("then_val")
              add_line(sprintf("%s <- %s", then_var, then_expr))
              add_line(sprintf("%s[%s] <- %s[%s]", variable, cond_var, then_var, cond_var))
            }
          }
        }
        return(variable)
      }
      stop("Unsupported expression node in generated R code", call. = FALSE)
    }
    expected <- switch(step$resultType, float = "number", string = "string", boolean = "boolean")
    result <- if (is_scalar_literal(step$expression)) {
      compile_literal(step$expression, expected, vectorize = TRUE)
    } else {
      compile_expr(step$expression, expected)
    }
    final_expr <- if (identical(step$resultType, "float")) {
      if (startsWith(result, "finite_numbers(")) result else { r_add_finite_numbers_helper(script); sprintf("finite_numbers(%s)", result) }
    } else if (identical(step$resultType, "string")) {
      sprintf("as.character(%s)", result)
    } else {
      sprintf("as.logical(%s)", result)
    }
    if (is.function(direct_assign)) {
      lines <- c(lines, direct_assign(final_expr))
    } else {
      add_line(sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), final_expr))
    }
    lines
  }

  r_compile_simple_by_example <- function(program, source_columns, positional, script) {
    kind <- program$kind
    if (identical(kind, "literal")) {
      v <- program$value
      if (is.null(v)) return("NA")
      if (is.logical(v)) return(if (isTRUE(v)) "TRUE" else "FALSE")
      if (is.integer(v)) return(sprintf("%dL", v))
      if (is.numeric(v)) return(r_number(v))
      return(r_string(v))
    }
    if (identical(kind, "column")) {
      idx <- program$`_owSourceIndex`
      if (!is.integer(idx) || length(idx) != 1L || is.na(idx) || idx < 1L || idx > length(source_columns)) return(NULL)
      if (!is.null(program$`_owSourceKind`) && !program$`_owSourceKind` %in% c("character", "integer", "double", "logical")) {
        return(NULL)
      }
      col <- source_columns[[idx]]
      return(r_col_expr(col$name, col$position, positional))
    }
    if (identical(kind, "case")) {
      inner <- r_compile_simple_by_example(program$input, source_columns, positional, script)
      if (is.null(inner)) return(NULL)
      if (identical(program$style, "upper")) return(sprintf("toupper(as.character(%s))", inner))
      if (identical(program$style, "lower")) return(sprintf("tolower(as.character(%s))", inner))
      return(NULL)
    }
    if (identical(kind, "concat")) {
      parts <- lapply(program$parts, r_compile_simple_by_example, source_columns = source_columns, positional = positional, script = script)
      if (any(vapply(parts, is.null, logical(1L)))) return(NULL)
      script$add_helper("concat_text", "Join text parts row by row, propagating missing values.", c(
        "concat_text <- function(..., n) {",
        "  parts <- lapply(list(...), function(x) if (length(x) == 1L && n != 1L) rep.int(as.character(x), n) else as.character(x))",
        "  missing <- Reduce(`|`, lapply(parts, is.na), init = logical(n))",
        "  out <- do.call(paste0, parts)",
        "  out[missing] <- NA_character_",
        "  out",
        "}"
      ))
      return(sprintf("concat_text(%s, n = nrow(df))", paste(unlist(parts, use.names = FALSE), collapse = ", ")))
    }
    NULL
  }

  r_runnable_semantics_kind <- function(column) {
    kind <- tryCatch(column$semantics$kind, error = function(error) NULL)
    if (is.null(kind) || !is.character(kind) || length(kind) != 1L) {
      kind <- tryCatch(column$type, error = function(error) "unknown")
    }
    if (is.null(kind) || !is.character(kind) || length(kind) != 1L) kind <- "unknown"
    kind
  }

  r_runnable_schema_kinds <- function(schema) {
    vapply(schema, r_runnable_semantics_kind, character(1L), USE.NAMES = FALSE)
  }

  r_runnable_csv_settings <- function(file_source) {
    fallback <- if (endsWith(tolower(file_source$path), ".tsv")) "\t" else ","
    delimiter <- if (identical(file_source$format, "csv")) file_source$delimiter else NULL
    valid_delimiter <- is.character(delimiter) && length(delimiter) == 1L && !is.na(delimiter) &&
      nchar(delimiter, type = "chars") == 1L && !delimiter %in% c("\r", "\n")
    if (!valid_delimiter || identical(delimiter, "\"")) delimiter <- fallback
    if (identical(delimiter, "\"")) delimiter <- ","
    header <- if (identical(file_source$format, "csv")) isTRUE(file_source$header) else TRUE
    list(delimiter = delimiter, header = header)
  }

  r_runnable_function_lines <- function(name, fn) {
    text <- paste(deparse(fn, width.cutoff = 100L), collapse = "\n")
    lines <- strsplit(paste0(name, " <- ", text), "\n", fixed = TRUE)[[1L]]
    r_sanitize_identifier_lines(lines)
  }

  r_runnable_clock_lines <- function(frame_contract) {
    names <- c(
      "clock_is_column", "clock_require", "clock_validate", "clock_ticks",
      "clock_identities", "clock_distinct", "clock_full_precision_text", "clock_display"
    )
    unlist(lapply(names, function(name) {
      fn <- frame_contract$clock_helpers[[name]]
      if (is.null(fn)) character() else c(r_runnable_function_lines(name, fn), "")
    }), use.names = FALSE)
  }

  r_dataset_segment_regex <- function(segment) {
    chars <- strsplit(segment, "", fixed = TRUE)[[1L]]
    parts <- character()
    index <- 1L
    while (index <= length(chars)) {
      ch <- chars[[index]]
      if (ch == "*") {
        parts <- c(parts, "[^/]*")
        index <- index + 1L
      } else if (ch == "?") {
        parts <- c(parts, "[^/]")
        index <- index + 1L
      } else if (ch == "[") {
        tail_values <- if (index < length(chars)) chars[seq.int(index + 1L, length(chars))] else character()
        close_at <- which(tail_values == "]")
        if (length(close_at)) {
          end <- index + close_at[[1L]]
          content <- chars[seq.int(index + 1L, end - 1L)]
          if (!length(content)) {
            parts <- c(parts, "\\[")
            index <- index + 1L
          } else {
            if (content[[1L]] == "!") content[[1L]] <- "^"
            else if (content[[1L]] == "^") content[[1L]] <- "\\^"
            content <- vapply(content, function(entry) if (entry == "\\") "\\\\" else entry, character(1L), USE.NAMES = FALSE)
            parts <- c(parts, paste0("[", paste(content, collapse = ""), "]"))
            index <- end + 1L
          }
        } else {
          parts <- c(parts, "\\[")
          index <- index + 1L
        }
      } else {
        escaped <- if (ch %in% c("\\", ".", "+", "(", ")", "{", "}", "^", "$", "|", "]")) paste0("\\", ch) else ch
        parts <- c(parts, escaped)
        index <- index + 1L
      }
    }
    paste(parts, collapse = "")
  }

  r_dataset_glob_regex <- function(glob) {
    segments <- strsplit(glob, "/", fixed = TRUE)[[1L]]
    parts <- vapply(seq_along(segments), function(index) {
      segment <- segments[[index]]
      if (identical(segment, "**")) return("(?:[^/]+/)*")
      piece <- r_dataset_segment_regex(segment)
      if (index < length(segments)) paste0(piece, "/") else piece
    }, character(1L))
    paste0("^", paste(parts, collapse = ""), "$")
  }

  r_dataset_read_lines <- function(path_expression, file_source, result = "source_df", indent = "  ") {
    regex <- r_dataset_glob_regex(file_source$glob)
    format_name <- r_string(file_source$datasetFormat)
    hive <- if (isTRUE(file_source$hivePartitioning)) "TRUE" else "FALSE"
    segments <- strsplit(file_source$glob, "/", fixed = TRUE)[[1L]]
    include_hidden <- any(startsWith(segments, "."))
    hidden_filter <- if (include_hidden) "" else ' & !grepl("(^|/)\\\\.", relative, perl = TRUE)'
    body <- c(
      sprintf("%s <- local({", result),
      sprintf("  base_path <- normalizePath(%s, winslash = \"/\", mustWork = TRUE)", path_expression),
      "  relative <- list.files(base_path, recursive = TRUE, full.names = FALSE, all.files = TRUE, no.. = TRUE)",
      "  relative <- relative[!dir.exists(file.path(base_path, relative))]",
      sprintf("  keep <- grepl(%s, relative, perl = TRUE)%s", r_string(regex), hidden_filter),
      "  if (!any(keep)) stop(\"No files match the R dataset glob.\", call. = FALSE)",
      "  resolved <- normalizePath(file.path(base_path, relative[keep]), winslash = \"/\", mustWork = TRUE)",
      "  if (any(!startsWith(resolved, paste0(base_path, \"/\")))) stop(\"Dataset files must remain inside the selected directory.\", call. = FALSE)",
      "  relative <- relative[keep]",
      sprintf("  format_name <- %s", format_name),
      sprintf("  hive <- %s", hive),
      "  if (hive && all(keep)) {",
      "    frame <- as.data.frame(arrow::open_dataset(base_path, format = format_name, partitioning = arrow::hive_partition()))",
      "  } else if (hive) {",
      "    frames <- lapply(seq_along(resolved), function(index) {",
      "      frame <- as.data.frame(arrow::open_dataset(resolved[[index]], format = format_name, partitioning = NULL))",
      "      segments <- strsplit(relative[[index]], \"/\", fixed = TRUE)[[1L]]",
      "      for (segment in segments[-length(segments)]) if (grepl(\"=\", segment, fixed = TRUE)) {",
      "        key <- sub(\"=.*$\", \"\", segment)",
      "        if (key %in% names(frame)) stop(sprintf(\"Dataset partition column %s collides with a data column.\", key), call. = FALSE)",
      "        frame[[key]] <- rep(sub(\"^[^=]*=\", \"\", segment), nrow(frame))",
      "      }",
      "      frame",
      "    })",
      "    frame <- do.call(rbind, frames)",
      "  } else {",
      "    frame <- as.data.frame(arrow::open_dataset(resolved, format = format_name, partitioning = NULL))",
      "  }",
      "  frame <- as.data.frame(frame)",
      "  class(frame) <- \"data.frame\"",
      "  frame",
      "})"
    )
    paste0(indent, body)
  }

  r_runnable_reader_lines <- function(file_source, library = "base") {
    suffix_line <- "  suffix <- tolower(tools::file_ext(input_path))"
    unsupported <- "  if (%s) stop(sprintf(\"Unsupported input file extension: .%%s\", suffix), call. = FALSE)"
    if (identical(file_source$format, "csv")) {
      header <- isTRUE(file_source$header)
      delimiter <- if (is.null(file_source$delimiter)) "," else file_source$delimiter
      quote_char <- if (is.null(file_source$quoteChar)) "\"" else file_source$quoteChar
      encoding <- if (is.null(file_source$encoding)) "utf-8" else as.character(file_source$encoding)
      skip_rows <- if (is.null(file_source$skipRows)) 0L else as.integer(file_source$skipRows)
      decimal_separator <- if (is.null(file_source$decimalSeparator)) "." else as.character(file_source$decimalSeparator)
      comment_prefix <- if (is.null(file_source$commentPrefix)) "" else as.character(file_source$commentPrefix)
      na_values <- if (is.null(file_source$naValues)) NULL else as.character(file_source$naValues)
      row_limit <- if (is.null(file_source$rowLimit)) -1L else as.integer(file_source$rowLimit)
      default_encoding <- tolower(encoding) %in% c("utf-8", "utf8")
      default_extended <- identical(skip_rows, 0L) && identical(decimal_separator, ".") &&
        !nzchar(comment_prefix) && is.null(na_values) && row_limit < 0L
      guard <- sprintf(unsupported, "!suffix %in% c(\"csv\", \"tsv\")")
      if (header && identical(delimiter, ",") && identical(quote_char, "\"") && default_encoding && default_extended) {
        read_lines <- paste0(
          "  return(utils::read.csv(input_path, check.names = FALSE, na.strings = c(\"\", \"NA\"), ",
          "stringsAsFactors = FALSE, numerals = \"no.loss\"))"
        )
      } else {
        na_expr <- if (is.null(na_values)) {
          "c(\"\", \"NA\")"
        } else if (length(na_values) == 0L) {
          "character()"
        } else {
          paste0("c(", paste(vapply(na_values, r_string, character(1L)), collapse = ", "), ")")
        }
        extra_args <- character()
        if (skip_rows > 0L) extra_args <- c(extra_args, sprintf("skip = %dL", skip_rows))
        if (row_limit > 0L) extra_args <- c(extra_args, sprintf("nrows = %dL", row_limit))
        extra_suffix <- if (length(extra_args) > 0L) paste0(", ", paste(extra_args, collapse = ", ")) else ""
        table_args <- sprintf(
          "header = %s, sep = %s, quote = %s, dec = %s%s, row.names = NULL, fill = FALSE, comment.char = %s, check.names = FALSE, stringsAsFactors = FALSE, blank.lines.skip = TRUE, na.strings = %s, numerals = \"no.loss\", encoding = \"UTF-8\"",
          if (header) "TRUE" else "FALSE",
          r_string(delimiter),
          r_string(quote_char),
          r_string(decimal_separator),
          extra_suffix,
          r_string(comment_prefix),
          na_expr
        )
        if (default_encoding) {
          read_lines <- sprintf("  return(utils::read.table(input_path, %s))", table_args)
        } else {
          from_encoding <- if (tolower(encoding) == "utf8-lossy") "UTF-8" else encoding
          lossy <- tolower(encoding) == "utf8-lossy"
          read_lines <- c(
            "  bytes <- readBin(input_path, \"raw\", n = file.info(input_path)$size)",
            sprintf(
              "  text <- iconv(list(bytes), from = %s, to = \"UTF-8\", sub = %s)[[1L]]",
              r_string(from_encoding),
              if (lossy) r_string("\ufffd") else "NA_character_"
            ),
            "  if (is.na(text)) stop(\"CSV input has invalid or incomplete text in the selected encoding\", call. = FALSE)",
            sprintf("  text <- sub(\"^\\ufeff\", \"\", text)"),
            sprintf("  return(utils::read.table(text = text, %s))", table_args)
          )
        }
      }
      body <- c(suffix_line, guard, read_lines)
    } else if (identical(file_source$format, "parquet")) {
      body <- c(
        suffix_line,
        sprintf(unsupported, "!identical(suffix, \"parquet\")"),
        "  return(as.data.frame(arrow::read_parquet(input_path)))"
      )
    } else if (identical(file_source$format, "jsonl")) {
      body <- c(
        suffix_line,
        sprintf(unsupported, "!suffix %in% c(\"jsonl\", \"ndjson\")"),
        "  return(as.data.frame(jsonlite::fromJSON(paste0(\"[\", paste(readLines(input_path, warn = FALSE), collapse = \",\"), \"]\"))))"
      )
    } else if (identical(file_source$format, "dataset")) {
      body <- c(
        r_dataset_read_lines("input_path", file_source, "source_df", indent = "  "),
        "  return(source_df)"
      )
    } else if (identical(file_source$format, "excel")) {
      sheet <- if ("sheetName" %in% names(file_source)) r_string(file_source$sheetName) else sprintf("%.0f", file_source$sheetIndex + 1)
      body <- c(
        suffix_line,
        sprintf(unsupported, "!suffix %in% c(\"xlsx\", \"xls\")"),
        sprintf("  return(as.data.frame(readxl::read_excel(input_path, sheet = %s, trim_ws = FALSE, .name_repair = \"minimal\")))", sheet)
      )
    } else {
      stop("Unsupported R runnable script source format", call. = FALSE)
    }
    c("read_input <- function(input_path) {", body, "}")
  }

  r_runnable_writer_lines <- function(frame_contract, file_source, library = "base", result_schema = NULL) {
    csv_settings <- r_runnable_csv_settings(file_source)
    kinds <- r_runnable_schema_kinds(result_schema)
    has_duration <- any(kinds %in% c("difftime", "duration"))
    has_clock <- any(kinds == "clock_datetime")
    simple_schema <- length(kinds) == 0L || all(kinds %in% c("integer", "double", "logical", "character", "factor"))
    duration_lines <- c(
      "duration_unit_seconds <- c(secs = 1, mins = 60, hours = 3600, days = 86400, weeks = 604800)",
      "",
      "display_duration_values <- function(values, units) {",
      "  seconds <- as.double(values) * duration_unit_seconds[[units]]",
      "  if (any(is.finite(seconds) & abs(seconds) >= 2^53)) stop(\"R duration is outside the supported duration range\", call. = FALSE)",
      "  present <- which(is.finite(seconds))",
      "  displays <- rep(NA_character_, length(seconds))",
      "  if (!length(present)) return(displays)",
      "  seconds <- seconds[present]",
      "  whole <- floor(seconds)",
      "  nanoseconds <- round((seconds - whole) * 1e9)",
      "  noisy <- which(nanoseconds %% 1000 != 0)",
      "  if (length(noisy) != 0L) {",
      "    microseconds <- round((seconds[noisy] - whole[noisy]) * 1e6)",
      "    exact <- whole[noisy] + microseconds / 1e6 == seconds[noisy]",
      "    nanoseconds[noisy[exact]] <- microseconds[exact] * 1000",
      "  }",
      "  carry <- which(nanoseconds == 1e9)",
      "  whole[carry] <- whole[carry] + 1",
      "  nanoseconds[carry] <- 0",
      "  days <- floor(whole / 86400)",
      "  clock <- whole - days * 86400",
      "  clocks <- unique(clock)",
      "  clock_text <- sprintf(\"%.0f:%02.0f:%02.0f\", clocks %/% 3600, clocks %/% 60 %% 60, clocks %% 60)[match(clock, clocks)]",
      "  day_values <- unique(days)",
      "  day_text <- ifelse(day_values == 0, \"\", sprintf(\"%.0f %s, \", day_values, ifelse(abs(day_values) == 1, \"day\", \"days\")))[match(days, day_values)]",
      "  fraction <- character(length(seconds))",
      "  micro <- which(nanoseconds != 0 & nanoseconds %% 1000 == 0)",
      "  nano <- which(nanoseconds %% 1000 != 0)",
      "  fraction[micro] <- formatC(as.integer(nanoseconds[micro] / 1000), width = 6L, flag = \"0\")",
      "  fraction[nano] <- formatC(as.integer(nanoseconds[nano]), width = 9L, flag = \"0\")",
      "  displays[present] <- paste0(day_text, clock_text, c(\"\", \".\")[1L + (nanoseconds != 0)], fraction)",
      "  displays",
      "}"
    )
    helper_lines <- character()
    if (has_duration) {
      helper_lines <- c(helper_lines, duration_lines, "")
    }
    if (has_clock) {
      helper_lines <- c(helper_lines, r_runnable_clock_lines(frame_contract), "")
    }
    delimiter <- r_string(csv_settings$delimiter)
    header <- if (isTRUE(csv_settings$header)) "TRUE" else "FALSE"
    if (has_duration || has_clock) {
      conditions <- c(
        if (has_clock) "inherits(column, \"clock_time_point\")",
        if (has_duration) "inherits(column, \"difftime\")"
      )
      prep <- c(
        "write_csv <- function(frame, path) {",
        "  frame <- as.data.frame(frame)",
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        sprintf("    if (!%s) next", paste(conditions, collapse = " && !")),
        if (has_clock) c(
          "    if (inherits(column, \"clock_time_point\")) {",
          "      clock_validate(column, \"CSV timestamp\")",
          "      column <- clock_display(column)",
          "    }"
        ),
        if (has_duration) c(
          "    if (inherits(column, \"difftime\")) {",
          "      values <- unclass(column)",
          "      attributes(values) <- NULL",
          "      units <- attr(column, \"units\", exact = TRUE)",
          "      if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "      if (any(is.nan(values))) stop(\"R duration NaN cannot be exported as CSV without becoming missing\", call. = FALSE)",
          "      if (any(abs(values) * duration_unit_seconds[[units]] >= 2^53, na.rm = TRUE)) stop(\"R durations that are infinite or 2^53 seconds or longer cannot be exported as CSV\", call. = FALSE)",
          "      column <- display_duration_values(values, units)",
          "    }"
        ),
        "    frame[[position]] <- column",
        "  }",
        sprintf("  utils::write.table(frame, path, sep = %s, eol = \"\\n\", na = \"\", dec = \".\", row.names = FALSE, col.names = %s, quote = seq_along(frame), qmethod = \"double\")", delimiter, header),
        "}"
      )
      csv_lines <- prep
    } else if (identical(library, "data.table") && simple_schema &&
      identical(csv_settings$delimiter, ",") && isTRUE(csv_settings$header)) {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  data.table::fwrite(as.data.frame(frame), path, quote = TRUE, na = \"\", eol = \"\\n\")",
        "}"
      )
    } else if (simple_schema && identical(csv_settings$delimiter, ",") && isTRUE(csv_settings$header)) {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  utils::write.csv(as.data.frame(frame), path, row.names = FALSE, na = \"\")",
        "}"
      )
    } else {
      csv_lines <- c(
        "write_csv <- function(frame, path) {",
        "  frame <- as.data.frame(frame)",
        sprintf("  utils::write.table(frame, path, sep = %s, eol = \"\\n\", na = \"\", dec = \".\", row.names = FALSE, col.names = %s, quote = seq_along(frame), qmethod = \"double\")", delimiter, header),
        "}"
      )
    }

    jsonl_lines <- c(
      "write_jsonl <- function(frame, path) {",
      "  frame <- as.data.frame(frame)",
      if (has_clock) c(
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        "    if (!inherits(column, \"clock_time_point\")) next",
        "    clock_validate(column, \"JSON Lines timestamp\")",
        "    frame[[position]] <- clock_display(column)",
        "  }"
      ),
      if (has_duration) c(
        "  for (position in seq_along(frame)) {",
        "    column <- frame[[position]]",
        "    if (!inherits(column, \"difftime\")) next",
        "    values <- unclass(column); attributes(values) <- NULL",
        "    units <- attr(column, \"units\", exact = TRUE)",
        "    if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
        "    if (any(is.nan(values))) stop(\"R duration NaN cannot be exported as JSON Lines without becoming missing\", call. = FALSE)",
        "    frame[[position]] <- display_duration_values(values, units)",
        "  }"
      ),
      "  connection <- file(path, open = \"wb\")",
      "  on.exit(close(connection), add = TRUE)",
      "  jsonlite::stream_out(frame, connection, auto_unbox = TRUE, na = \"null\", digits = NA, verbose = FALSE, POSIXt = \"ISO8601\", UTC = TRUE)",
      "}"
    )

    arrow_table_lines <- character()
    if (has_duration || has_clock) {
      arrow_table_lines <- c(
        "arrow_table <- function(frame) {",
        "  frame <- as.data.frame(frame)",
        "  columns <- lapply(seq_along(frame), function(position) {",
        "    column <- frame[[position]]",
        if (has_duration) c(
          "    if (inherits(column, \"difftime\")) {",
          "      units <- attr(column, \"units\", exact = TRUE)",
          "      if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "      return(arrow::Array$create(column, type = arrow::duration(\"ns\")))",
          "    }"
        ),
        if (has_clock) c(
          "    if (inherits(column, \"clock_time_point\")) {",
          "      clock_validate(column, sprintf(\"Arrow column %d\", position))",
          "      precision <- attr(column, \"precision\", exact = TRUE)",
          "      unit <- if (identical(precision, 8L)) \"ms\" else if (identical(precision, 9L)) \"us\" else \"ns\"",
          "      timezone <- if (identical(attr(column, \"clock\", exact = TRUE), 0L)) \"UTC\" else \"\"",
          "      return(arrow::Array$create(clock_ticks(column))$cast(arrow::int64())$cast(arrow::timestamp(unit, timezone = timezone)))",
          "    }"
        ),
        "    arrow::Array$create(column)",
        "  })",
        "  names(columns) <- paste0(\"column_\", seq_along(columns))",
        "  do.call(arrow::Table$create, columns)$RenameColumns(names(frame))",
        "}"
      )
      parquet_lines <- c(
        "write_parquet <- function(frame, path) {",
        "  arrow::write_parquet(arrow_table(frame), path)",
        "}"
      )
    } else {
      parquet_lines <- c(
        "write_parquet <- function(frame, path) {",
        "  arrow::write_parquet(as.data.frame(frame), path)",
        "}"
      )
    }

    if (has_duration || has_clock) {
      other_lines <- c(
        "write_other <- function(frame, path, extension) {",
        "  if (identical(extension, \"xlsx\")) {",
        "    frame <- as.data.frame(frame)",
        "    for (position in seq_along(frame)) {",
        "      column <- frame[[position]]",
        if (has_clock) "      if (inherits(column, \"clock_time_point\")) frame[[position]] <- clock_display(column)",
        if (has_duration) c(
          "      if (inherits(column, \"difftime\")) {",
          "        values <- unclass(column); attributes(values) <- NULL",
          "        units <- attr(column, \"units\", exact = TRUE)",
          "        if (!is.character(units) || length(units) != 1L || !units %in% names(duration_unit_seconds)) stop(\"R duration has unsupported units\", call. = FALSE)",
          "        frame[[position]] <- display_duration_values(values, units)",
          "      }"
        ),
        "    }",
        "    writexl::write_xlsx(frame, path)",
        "  } else arrow::write_ipc_file(arrow_table(frame), path)",
        "}"
      )
    } else {
      other_lines <- c(
        "write_other <- function(frame, path, extension) {",
        "  if (identical(extension, \"xlsx\")) writexl::write_xlsx(as.data.frame(frame), path)",
        "  else arrow::write_ipc_file(as.data.frame(frame), path)",
        "}"
      )
    }

    main_lines <- c(
      "main <- function() {",
      "  args <- commandArgs(trailingOnly = TRUE)",
      "  if (length(args) != 2L || !nzchar(args[[1L]]) || !nzchar(args[[2L]])) {",
      "    stop(\"Usage: Rscript script.R <input_path> <output_path>\", call. = FALSE)",
      "  }",
      "  input_path <- normalizePath(path.expand(args[[1L]]), mustWork = TRUE, winslash = \"/\")",
      "  output_path <- path.expand(args[[2L]])",
      "  output_check <- if (file.exists(output_path)) normalizePath(output_path, mustWork = TRUE, winslash = \"/\") else output_path",
      "  if (identical(input_path, output_check)) stop(\"output_path must differ from input_path\", call. = FALSE)",
      "  extension <- tolower(tools::file_ext(output_path))",
      "  if (!extension %in% c(\"csv\", \"parquet\", \"jsonl\", \"xlsx\", \"feather\", \"ipc\", \"rds\")) stop(\"output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, .ipc, or .rds\", call. = FALSE)",
      "  result <- clean_data(read_input(input_path))",
      "  if (identical(extension, \"csv\")) write_csv(result, output_path)",
      "  else if (identical(extension, \"parquet\")) write_parquet(result, output_path)",
      "  else if (identical(extension, \"jsonl\")) write_jsonl(result, output_path)",
      "  else if (identical(extension, \"rds\")) saveRDS(result, output_path)",
      "  else write_other(result, output_path, if (identical(extension, \"ipc\")) \"feather\" else extension)",
      "  invisible(NULL)",
      "}",
      "",
      "main()"
    )
    parquet_section <- if (length(arrow_table_lines) > 0L) c(arrow_table_lines, "", parquet_lines) else parquet_lines
    c(helper_lines, csv_lines, "", jsonl_lines, "", parquet_section, "", other_lines, main_lines)
  }

  r_expand_bulk_bound_plan <- function(bound_plan) {
    expanded <- list()
    for (step in bound_plan) {
      if (
        step$kind %in% c("lowerText", "upperText", "capitalizeText", "stripText", "roundNumber", "fillMissingValues", "castColumn") &&
          length(step$targets) > 1L
      ) {
        for (target in step$targets) {
          single <- target
          single$id <- step$id
          single$kind <- step$kind
          if (identical(step$kind, "stripText")) single$characters <- step$characters
          if (identical(step$kind, "roundNumber")) single$decimals <- step$decimals
          if (identical(step$kind, "castColumn")) {
            single$dtype <- step$dtype
            if ("inputFormat" %in% names(step)) single$inputFormat <- step$inputFormat
          }
          expanded[[length(expanded) + 1L]] <- single
        }
      } else {
        expanded[[length(expanded) + 1L]] <- step
      }
    }
    expanded
  }

  compile_plan <- function(variable_name, bound_plan, frame_contract, file_source = NULL, source_schema = NULL, library, standalone = FALSE, result_schema = NULL, source_flavor = NULL, source_plain = FALSE, source_exact = source_plain) {
    if (length(bound_plan) == 0L) return("")
    bound_plan <- r_expand_bulk_bound_plan(bound_plan)
    source_schema <- unclass(source_schema)
    attributes(source_schema) <- NULL
    if (is.null(result_schema)) result_schema <- source_schema
    result_schema <- unclass(result_schema)
    attributes(result_schema) <- NULL
    maximum_columns <- frame_contract$limits$columns
    maximum_factor_levels <- frame_contract$limits$factorLevels
    maximum_text_bytes <- frame_contract$limits$textBytes
    maximum_payload_bytes <- frame_contract$limits$payloadBytes
    maximum_name_bytes <- frame_contract$limits$nameBytes
    result_name <- if (identical(variable_name, "open_wrangler_result")) "open_wrangler_result_2" else "open_wrangler_result"

    positional <- r_plan_uses_positional(source_schema, bound_plan)
    clock_positions <- which(vapply(source_schema, function(column) identical(column$semantics$kind, "clock_datetime"), logical(1L)))
    lookup_formats <- unique(unlist(lapply(bound_plan, function(step) {
      if (identical(step$kind, "lookupColumns")) return(step$file$format)
      if (step$kind %in% c("appendFile", "joinTables") && !is.null(step$file)) return(step$file$format)
      NULL
    }), use.names = FALSE))
    if (standalone && any(vapply(bound_plan, function(step) {
      identical(step$kind, "appendFile") && is.null(step$file)
    }, logical(1L)))) {
      abort("invalid_request", "Runnable scripts cannot append a live notebook variable. Append a file instead.", TRUE)
    }
    if (standalone && any(vapply(bound_plan, function(step) {
      identical(step$kind, "joinTables") && is.null(step$file)
    }, logical(1L)))) {
      abort("invalid_request", "Runnable scripts cannot join a live notebook variable. Join a file instead.", TRUE)
    }
    needs_clock <- length(clock_positions) > 0L || (!is.null(file_source) && identical(file_source$format, "parquet")) ||
      "parquet" %in% lookup_formats
    cast_steps <- Filter(function(s) identical(s$kind, "castColumn"), bound_plan)
    cast_targets <- unique(vapply(cast_steps, function(s) s$dtype, character(1L), USE.NAMES = FALSE))
    needs_full_cast <- any(vapply(cast_steps, function(s) {
      !is.null(s$inputFormat) ||
        isTRUE(s$dtype %in% c("date", "datetime")) ||
        isTRUE(s$semanticKind %in% c("integer64", "clock_datetime", "POSIXct", "Date", "datetime", "date", "difftime", "duration")) ||
        (isTRUE(s$dtype %in% c("string", "character")) && isTRUE(s$semanticKind %in% c("difftime", "duration", "Date", "date", "POSIXct", "datetime", "clock_datetime", "double")))
    }, logical(1L)))

    file_read_lines <- if (standalone || is.null(file_source)) NULL else if (identical(file_source$format, "dataset")) {
      r_dataset_read_lines(r_string(file_source$path), file_source, "source_df", indent = "  ")
    } else if (identical(file_source$format, "csv")) {
      c(
        r_delimited_source_helper_lines("  "),
        sprintf(
          "  source_df <- read_delimited_source(%s, %s, %s, %s, %s)",
          r_string(file_source$path), if (file_source$header) "TRUE" else "FALSE",
          r_string(file_source$delimiter), r_string(file_source$quoteChar), r_string(file_source$encoding)
        )
      )
    } else {
      reader_name <- paste0("read_", file_source$format)
      reader <- switch(file_source$format, parquet = load_parquet_source,
        jsonl = load_jsonl_source, excel = load_excel_source)
      arguments <- r_string(file_source$path)
      if (identical(file_source$format, "excel")) {
        sheet <- if ("sheetName" %in% names(file_source)) r_string(file_source$sheetName) else sprintf("%.0f", file_source$sheetIndex + 1)
        arguments <- sprintf("%s, sheet = %s, require_readxl = require_readxl", arguments, sheet)
      } else if (identical(file_source$format, "jsonl")) {
        arguments <- paste0(arguments, ", require_package = require_package")
      } else if (identical(file_source$format, "parquet")) {
        arguments <- paste0(arguments, ", require_arrow = require_arrow, require_clock = clock_helpers$clock_require, require_nanoparquet = require_nanoparquet, require_package = require_package")
      }
      c(
        paste0("  require_package <- ", paste(deparse(frame_contract$require_package, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "excel")) paste0("  require_readxl <- ", paste(deparse(frame_contract$require_readxl, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "excel")) paste0("  excel_sheet_names <- ", paste(deparse(excel_sheet_names, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) paste0("  require_arrow <- ", paste(deparse(frame_contract$require_arrow, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) paste0("  require_nanoparquet <- ", paste(deparse(frame_contract$require_nanoparquet, width.cutoff = 100L), collapse = "\n")),
        if (identical(file_source$format, "parquet")) r_sanitize_identifier_lines(clock_code_helper_lines(frame_contract)),
        paste0("  ", reader_name, " <- ", paste(deparse(reader, width.cutoff = 100L), collapse = "\n")),
        sprintf("  source_df <- %s(%s)", reader_name, arguments)
      )
    }

    script <- new_r_script()
    script$standalone <- standalone
    script$positional <- isTRUE(positional)
    dt_parts_all <- unique(unlist(lapply(bound_plan, function(step) {
      if (identical(step$kind, "extractDatetimePart") && !identical(step$semanticKind, "clock_datetime")) {
        as.character(step$part)
      }
    })))
    script$dt_multi_part <- length(dt_parts_all) > 1L
    preamble <- character()
    is_exact_plain_df <- identical(source_flavor, "r.data.frame") && isTRUE(source_plain)
    preserve_dt_names <- !is_exact_plain_df && any(vapply(bound_plan, function(step) {
      step$kind %in% c("cloneColumn", "conditionalColumn", "expression", "denseRank", "markDuplicates", "customCode", "extractStructFields", "explodeList")
    }, logical(1L)))
    has_custom_code <- any(vapply(bound_plan, function(step) identical(step$kind, "customCode"), logical(1L)))
    script$has_clock <- isTRUE(needs_clock) || has_custom_code
    first_allocates_fresh <- length(bound_plan) > 0L &&
      identical(bound_plan[[1L]]$kind, "groupBy") &&
      !r_step_uses_exotic(bound_plan[[1L]]) &&
      !positional &&
      !standalone
    simple_direct <- !standalone && !positional && !script$has_clock && !has_custom_code &&
      is_exact_plain_df && !preserve_dt_names
    script$simple_plain_df <- simple_direct
    inline_dt_copy <- simple_direct && isTRUE(source_exact) && !first_allocates_fresh
    if (!first_allocates_fresh && !inline_dt_copy) {
      r_add_copy_frame_helper(script, preserve_dt_names = preserve_dt_names, canonical_names = !has_custom_code, standalone = standalone)
    } else if (has_custom_code) {
      r_add_copy_frame_helper(script, preserve_dt_names = preserve_dt_names, canonical_names = !has_custom_code, standalone = standalone)
    }

    dt_active <- FALSE
    enter_dt <- function() {
      if (!dt_active) {
        dt_active <<- TRUE
        return("df <- data.table::as.data.table(df)")
      }
      character()
    }
    leave_dt <- function() {
      if (dt_active) {
        dt_active <<- FALSE
        return("df <- as.data.frame(df)")
      }
      character()
    }

    r_direct_mutate <- function(target_name, expr_base, expr_nse = NULL) {
      if (identical(library, "base") || is.null(expr_nse) || !nzchar(target_name)) {
        return(c(leave_dt(), sprintf("df[[%s]] <- %s", r_string(target_name), expr_base)))
      }
      if (identical(library, "dplyr")) {
        return(sprintf("df <- dplyr::mutate(df, %s = %s)", r_ident(target_name), expr_nse))
      }
      if (identical(library, "collapse")) {
        return(sprintf("df <- collapse::fmutate(df, %s = %s)", r_ident(target_name), expr_nse))
      }
      c(
        enter_dt(),
        sprintf("df[, %s := %s]", r_ident(target_name), expr_nse)
      )
    }

    # Helper emitters for sanitized complex helpers (added only when a step needs them)
    add_clock_helpers <- function() {
      if (is.null(script$helpers[["clock_helpers"]])) {
        lines <- r_sanitize_identifier_lines(r_strip_two_spaces(clock_code_helper_lines(frame_contract)))
        script$add_raw_helper("clock_helpers", c("# Precise timestamp helpers for clock columns.", lines))
      }
    }
    add_lib_helpers <- function() {
      if (is.null(script$helpers[["library_helpers"]])) {
        lines <- r_sanitize_identifier_lines(r_strip_two_spaces(library_code_helper_lines(frame_contract, library, bound_plan)))
        script$add_raw_helper("library_helpers", c("# Library dispatch helpers for specialized R operations.", lines))
        script$add_helper("exact_integer64_text", "Format integer64 values as exact decimal text for grouping keys.",
          "exact_integer64_text <- function(values) bit64::as.character.integer64(values)")
      }
    }
    datetime_helper_dependencies <- list(
      datetime_days_from_civil = character(),
      datetime_civil_from_days = character(),
      datetime_zone_offset = "datetime_days_from_civil",
      datetime_localize_wall = "datetime_zone_offset",
      datetime_clock_precision = character(),
      datetime_clock_scale = character(),
      datetime_clock_subsecond = character(),
      datetime_clock_parse = character(),
      datetime_fields = c("datetime_days_from_civil", "datetime_civil_from_days"),
      datetime_part_clock_values = character(),
      datetime_part_standard_values = c(
        "datetime_fields", "datetime_zone_offset", "datetime_days_from_civil", "datetime_civil_from_days"
      ),
      datetime_part_values = c("datetime_part_clock_values", "datetime_part_standard_values"),
      truncate_datetime_standard_values = c(
        "datetime_days_from_civil", "datetime_civil_from_days", "datetime_fields",
        "datetime_zone_offset", "datetime_localize_wall"
      ),
      truncate_datetime_clock_values = c(
        "datetime_clock_precision", "datetime_clock_parse", "datetime_civil_from_days", "datetime_days_from_civil"
      ),
      truncate_datetime_values = c("truncate_datetime_standard_values", "truncate_datetime_clock_values"),
      datetime_add_standard_values = c(
        "datetime_days_from_civil", "datetime_civil_from_days", "datetime_fields",
        "datetime_zone_offset", "datetime_localize_wall"
      ),
      datetime_add_clock_values = c(
        "datetime_clock_precision", "datetime_clock_subsecond", "datetime_clock_parse",
        "datetime_days_from_civil", "datetime_civil_from_days"
      ),
      datetime_add_values = c("datetime_add_standard_values", "datetime_add_clock_values"),
      datetime_diff_values = "datetime_clock_scale",
      convert_timezone_values = "datetime_clock_scale"
    )
    add_datetime_helpers <- function(root_name) {
      needed <- character()
      collect <- function(helper_name) {
        if (helper_name %in% needed) return(invisible(NULL))
        for (dependency in datetime_helper_dependencies[[helper_name]]) collect(dependency)
        needed <<- c(needed, helper_name)
      }
      collect(root_name)
      for (helper_name in needed) {
        if (!is.null(script$helpers[[helper_name]])) next
        fn <- frame_contract$datetime_helpers[[helper_name]]
        script$add_raw_helper(
          helper_name,
          r_deparse_helper_lines(
            fn,
            helper_name,
            sprintf("Datetime helper: %s.", gsub("_", " ", helper_name, fixed = TRUE))
          )
        )
      }
    }
    add_storage_length <- function() {
      if (needs_clock) {
        add_clock_helpers()
        script$add_helper("storage_length", "Return the logical length of a column including clock timestamps.",
          "storage_length <- function(value) { if (clock_helpers$clock_is_column(value)) return(clock_helpers$clock_validate(value, \"column\", FALSE)); length(unclass(value)) }")
      } else {
        script$add_helper("storage_length", "Return the underlying vector length of a column.",
          "storage_length <- function(value) length(unclass(value))")
      }
    }

    n_steps <- length(bound_plan)
    copied <- first_allocates_fresh
    for (idx in seq_len(n_steps)) {
      step <- bound_plan[[idx]]
      kind <- step$kind

      if (!copied) {
        if (inline_dt_copy) {
          script$add_block("if (inherits(df, \"data.table\")) df <- data.table::copy(df)")
        } else {
          script$add_block("df <- copy_frame(df)")
        }
        copied <- TRUE
      }

      exotic <- r_step_uses_exotic(step)
      step_lines <- character()
      step_stays_dt <- FALSE

      if (identical(kind, "selectColumns")) {
        if (simple_direct && !exotic) {
          cols <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[, %s, with = FALSE]", cols))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::select(df, dplyr::all_of(%s))", cols),
              collapse = sprintf("df <- collapse::fselect(df, %s)", cols),
              sprintf("df <- df[, %s, drop = FALSE]", cols)
            )
          }
        } else {
          r_add_select_columns_helper(script, library)
          target <- if (positional) {
            sprintf("c(%s)", paste(sprintf("%dL", vapply(step$columns, `[[`, integer(1L), "position")), collapse = ", "))
          } else {
            r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          }
          step_lines <- sprintf("df <- select_columns(df, %s)", target)
        }
      } else if (identical(kind, "dropColumns")) {
        if (simple_direct && !exotic) {
          drops <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[, setdiff(names(df), %s), with = FALSE]", drops))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::select(df, -dplyr::all_of(%s))", drops),
              collapse = sprintf("df <- collapse::fselect(df, setdiff(names(df), %s))", drops),
              sprintf("df <- df[, setdiff(names(df), %s), drop = FALSE]", drops)
            )
          }
        } else {
          r_add_select_columns_helper(script, library)
          if (positional) {
            drops <- sprintf("c(%s)", paste(sprintf("%dL", vapply(step$columns, `[[`, integer(1L), "position")), collapse = ", "))
            step_lines <- c(
              sprintf("keep <- setdiff(seq_len(ncol(df)), %s)", drops),
              "df <- select_columns(df, keep)"
            )
          } else {
            drops <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
            step_lines <- c(
              sprintf("keep <- setdiff(names(df), %s)", drops),
              "df <- select_columns(df, keep)"
            )
          }
        }
      } else if (identical(kind, "renameColumn")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("data.table::setnames(df, %s, %s)", r_string(step$oldName), r_string(step$newName)))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::rename(df, %s = %s)", r_ident(step$newName), r_ident(step$oldName)),
              collapse = sprintf("df <- collapse::frename(df, %s = %s)", r_ident(step$newName), r_ident(step$oldName)),
              sprintf("names(df)[names(df) == %s] <- %s", r_string(step$oldName), r_string(step$newName))
            )
          }
        } else {
          r_add_rename_column_helper(script, library)
          old_arg <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
          step_lines <- sprintf("df <- rename_column(df, %s, %s)", old_arg, r_string(step$newName))
        }
      } else if (identical(kind, "cloneColumn")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            step$newName,
            sprintf("df[[%s]]", r_string(step$oldName)),
            r_ident(step$oldName)
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), src_expr)
        }
      } else if (identical(kind, "dropMissingRows")) {
        has_nested <- any(vapply(step$columns, function(c) c$semanticsKind %in% c("list", "struct"), logical(1L)))
        if (simple_direct && !exotic && !has_nested && length(step$columns) > 0L &&
            all(vapply(step$columns, function(c) nzchar(c$name), logical(1L)))) {
          join_op <- if (identical(step$mode, "all")) " | " else " & "
          cond_base <- paste(vapply(step$columns, function(c) sprintf("!is.na(df[[%s]])", r_string(c$name)), character(1L)), collapse = join_op)
          cond_nse <- paste(vapply(step$columns, function(c) sprintf("!is.na(%s)", r_ident(c$name)), character(1L)), collapse = join_op)
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[%s]", cond_nse))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::filter(df, %s)", cond_nse),
              collapse = sprintf("df <- collapse::fsubset(df, %s)", cond_nse),
              sprintf("df <- df[%s, , drop = FALSE]", cond_base)
            )
          }
        } else {
          r_add_slice_rows_helper(script, library)
          if (length(step$columns) == 0L) {
            step_lines <- "df <- slice_rows(df, seq_len(nrow(df)))"
          } else {
            checks <- vapply(step$columns, function(c) {
              expr <- r_col_expr(c$name, c$position, positional)
              if (c$semanticsKind %in% c("list", "struct")) {
                sprintf("!vapply(unclass(%s), is.null, logical(1L))", expr)
              } else {
                sprintf("!is.na(%s)", expr)
              }
            }, character(1L))
            join_op <- if (identical(step$mode, "all")) " | " else " & "
            step_lines <- c(
              sprintf("keep <- %s", paste(checks, collapse = join_op)),
              "df <- slice_rows(df, which(keep))"
            )
          }
        }
      } else if (identical(kind, "sortRows")) {
        all_nulls <- unique(vapply(step$rules, `[[`, character(1L), "nulls", USE.NAMES = FALSE))
        same_nulls <- length(all_nulls) == 1L
        can_direct_sort <- simple_direct && !exotic && r_sort_rules_simple(step$rules) &&
          all(vapply(step$rules, function(r) nzchar(r$name), logical(1L))) &&
          (same_nulls || identical(library, "dplyr"))
        if (can_direct_sort) {
          col_names <- vapply(step$rules, `[[`, character(1L), "name", USE.NAMES = FALSE)
          decs <- vapply(step$rules, function(r) identical(r$direction, "desc"), logical(1L))
          if (identical(library, "dplyr")) {
            args <- unlist(lapply(step$rules, function(r) {
              id <- r_ident(r$name)
              ord <- if (identical(r$direction, "desc")) sprintf("dplyr::desc(%s)", id) else id
              if (identical(r$nulls, "first")) c(sprintf("!is.na(%s)", id), ord) else ord
            }), use.names = FALSE)
            step_lines <- sprintf("df <- dplyr::arrange(df, %s, .locale = \"C\")", paste(args, collapse = ", "))
          } else {
            na_last <- if (identical(all_nulls[[1L]], "last")) "TRUE" else "FALSE"
            dec_arg <- if (length(decs) == 1L) (if (decs[[1L]]) "TRUE" else "FALSE") else sprintf("c(%s)", paste(ifelse(decs, "TRUE", "FALSE"), collapse = ", "))
            if (identical(library, "data.table")) {
              step_stays_dt <- TRUE
              has_double_sort <- any(vapply(step$rules, function(r) identical(r$semanticsKind, "double"), logical(1L)))
              if (has_double_sort) {
                ord_cols <- paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", ")
                step_lines <- c(
                  enter_dt(),
                  sprintf("df <- df[base::order(%s, decreasing = %s, na.last = %s, method = \"radix\")]", ord_cols, dec_arg, na_last)
                )
              } else {
                ord_vec <- if (length(decs) == 1L) (if (decs[[1L]]) "-1L" else "1L") else sprintf("c(%s)", paste(ifelse(decs, "-1L", "1L"), collapse = ", "))
                step_lines <- c(
                  enter_dt(),
                  sprintf("data.table::setorderv(df, %s, order = %s, na.last = %s)", r_character_vector(col_names), ord_vec, na_last)
                )
              }
            } else if (identical(library, "collapse")) {
              step_lines <- sprintf("df <- collapse::roworderv(df, cols = %s, decreasing = %s, na.last = %s)", r_character_vector(col_names), dec_arg, na_last)
            } else {
              ord_cols <- paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", ")
              step_lines <- sprintf("df <- df[order(%s, decreasing = %s, na.last = %s, method = \"radix\"), , drop = FALSE]", ord_cols, dec_arg, na_last)
            }
          }
        } else {
          r_add_sort_order_helper(script, library, r_sort_rules_simple(step$rules))
          r_add_slice_rows_helper(script, library)
          step_lines <- "rows <- seq_len(nrow(df))"
          for (rule in rev(step$rules)) {
            step_lines <- c(step_lines, sprintf(
              "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
              r_col_expr(rule$name, rule$position, positional),
              if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
              if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
            ))
          }
          step_lines <- c(
            step_lines,
            "df <- slice_rows(df, rows)",
            "if (inherits(df, \"data.table\")) data.table::setkey(df, NULL)"
          )
        }
      } else if (identical(kind, "filterRows")) {
        simple_filter_cond <- if (simple_direct && !exotic && length(step$filterModel$sort) == 0L) {
          r_compile_simple_filter_expr(step$filterModel, use_nse = !identical(library, "base"))
        } else {
          NULL
        }
        if (!is.null(simple_filter_cond)) {
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- df[%s]", simple_filter_cond))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::filter(df, %s)", simple_filter_cond),
              collapse = sprintf("df <- collapse::fsubset(df, %s)", simple_filter_cond),
              sprintf("df <- df[which(%s), , drop = FALSE]", simple_filter_cond)
            )
          }
        } else {
          if (any(vapply(c(step$filterModel$filters, step$filterModel$sort), function(x) identical(x$semanticsKind, "clock_datetime"), logical(1L)))) {
            add_clock_helpers()
          }
          step_lines <- r_compile_filter_rows_step(script, step, library, positional)
        }
      } else if (kind %in% c("dropDuplicates", "markDuplicates")) {
        mode <- if (identical(kind, "markDuplicates")) "none" else step$mode
        has_nested_or_clock <- any(vapply(step$columns, function(c) c$semanticsKind %in% c("list", "struct", "clock_datetime", "double"), logical(1L)))
        if (identical(kind, "dropDuplicates") && identical(mode, "first") && simple_direct && !exotic && !has_nested_or_clock &&
            length(step$columns) > 0L && all(vapply(step$columns, function(c) nzchar(c$name), logical(1L)))) {
          col_names <- vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
          cols_vec <- r_character_vector(col_names)
          cols_nse <- paste(vapply(col_names, r_ident, character(1L)), collapse = ", ")
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df <- unique(df, by = %s)", cols_vec))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::distinct(df, %s, .keep_all = TRUE)", cols_nse),
              collapse = sprintf("df <- collapse::funique(df, cols = %s)", cols_vec),
              sprintf("df <- df[!duplicated(df[, %s, drop = FALSE]), , drop = FALSE]", cols_vec)
            )
          }
        } else {
          r_add_duplicate_mask_helper(script)
          col_list <- if (length(step$columns) == 0L) {
            "as.list(df)"
          } else {
            sprintf("list(%s)", paste(vapply(step$columns, function(c) r_col_expr(c$name, c$position, positional), character(1L)), collapse = ", "))
          }
          if (identical(kind, "markDuplicates")) {
            r_add_assign_column_helper(script, library)
            step_lines <- sprintf("df <- assign_column(df, %s, duplicate_mask(%s, \"none\", nrow(df)))", r_string(step$newName), col_list)
          } else if (simple_direct && identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(
              enter_dt(),
              sprintf("df <- df[which(!duplicate_mask(%s, %s, nrow(df)))]", col_list, r_string(mode))
            )
          } else {
            r_add_slice_rows_helper(script, library)
            step_lines <- sprintf("df <- slice_rows(df, which(!duplicate_mask(%s, %s, nrow(df))))", col_list, r_string(mode))
          }
        }
      } else if (identical(kind, "conditionalColumn")) {
        flt <- step$condition
        pred <- flt$predicates[[1L]]
        if (identical(flt$semanticsKind, "clock_datetime")) add_clock_helpers()
        nullary <- pred$operator %in% c("isNull", "isNotNull", "isNaN", "isNotNaN")
        text_res <- identical(step$resultType, "string")
        na_lit <- if (text_res) "NA_character_" else "NA"
        arms <- vapply(step$arms, function(v) {
          if (is.null(v)) na_lit else if (text_res) r_string(v) else if (isTRUE(v)) "TRUE" else "FALSE"
        }, character(1L))
        if (simple_direct && !exotic && nzchar(flt$name) && nzchar(step$newName) &&
            !flt$semanticsKind %in% c("clock_datetime", "integer64", "list", "struct")) {
          step_stays_dt <- identical(library, "data.table")
          use_nse <- !identical(library, "base")
          ref_b <- sprintf("df[[%s]]", r_string(flt$name))
          ref_n <- r_ident(flt$name)
          pred_b <- r_compile_simple_predicate(pred, flt, ref_b)
          pred_n <- r_compile_simple_predicate(pred, flt, ref_n)
          if (nullary) {
            expr_b <- sprintf("ifelse(%s, %s, %s)", pred_b, arms[[1L]], arms[[2L]])
            expr_n <- sprintf("ifelse(%s, %s, %s)", pred_n, arms[[1L]], arms[[2L]])
          } else {
            miss_b <- sprintf("is.na(%s)", ref_b)
            miss_n <- sprintf("is.na(%s)", ref_n)
            expr_b <- sprintf("ifelse(%s, %s, ifelse(%s, %s, %s))", miss_b, arms[[3L]], pred_b, arms[[1L]], arms[[2L]])
            expr_n <- sprintf("ifelse(%s, %s, ifelse(%s, %s, %s))", miss_n, arms[[3L]], pred_n, arms[[1L]], arms[[2L]])
          }
          step_lines <- r_direct_mutate(step$newName, expr_b, expr_n)
        } else {
          r_add_assign_column_helper(script, library)
          step_lines <- c(
            sprintf("values <- %s", r_col_expr(flt$name, flt$position, positional)),
            if (identical(flt$semanticsKind, "double")) c("is_nan <- is.nan(values)", "is_null <- is.na(values) & !is_nan") else c("is_nan <- rep.int(FALSE, length(values))", "is_null <- is.na(values)"),
            sprintf("matched <- %s", r_readable_predicate_expr(script, pred, flt, "values", "is_null", "is_nan")),
            sprintf("missing <- %s", if (nullary) "rep.int(FALSE, length(values))" else "is_null | is_nan"),
            sprintf("out <- rep.int(%s, length(values))", na_lit),
            sprintf("out[matched & !missing] <- %s", arms[[1L]]),
            sprintf("out[!matched & !missing] <- %s", arms[[2L]]),
            sprintf("out[missing] <- %s", arms[[3L]]),
            sprintf("df <- assign_column(df, %s, out)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "expression")) {
        if (simple_direct && !exotic && nzchar(step$newName)) {
          step_lines <- r_compile_expression_step(
            script,
            step,
            library,
            positional,
            add_clock_helpers = add_clock_helpers,
            direct_assign = function(expr) sprintf("df[[%s]] <- %s", r_string(step$newName), expr)
          )
        } else {
          r_add_assign_column_helper(script, library)
          step_lines <- r_compile_expression_step(
            script,
            step,
            library,
            positional,
            add_clock_helpers = add_clock_helpers
          )
        }
      } else if (identical(kind, "formula")) {
        op_symbols <- c(add = "+", subtract = "-", multiply = "*", divide = "/", modulo = "%%", power = "^")
        if (!exotic && !positional) {
          terms_list <- if (!is.null(step$operator)) {
            list(list(operator = step$operator, right = step$right, value = step$value))
          } else {
            step$terms
          }
          can_nse <- simple_direct && nzchar(step$left$name) && nzchar(step$newName) &&
            all(vapply(terms_list, function(t) is.null(t$right) || nzchar(t$right$name), logical(1L)))
          if (can_nse) {
            expr_nse <- r_ident(step$left$name)
            expr_base <- r_col_expr(step$left$name, step$left$position, FALSE)
            for (term in terms_list) {
              rhs_nse <- if (is.null(term$right)) r_number(term$value) else r_ident(term$right$name)
              rhs_base <- if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, FALSE)
              sym <- unname(op_symbols[[term$operator]])
              expr_nse <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr_nse, sym, rhs_nse) else sprintf("(%s %s %s)", expr_nse, sym, rhs_nse)
              expr_base <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr_base, sym, rhs_base) else sprintf("(%s %s %s)", expr_base, sym, rhs_base)
            }
            step_stays_dt <- identical(library, "data.table")
            step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
          } else {
            expr <- r_col_expr(step$left$name, step$left$position, FALSE)
            for (term in terms_list) {
              rhs <- if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, FALSE)
              sym <- unname(op_symbols[[term$operator]])
              expr <- if (length(terms_list) == 1L) sprintf("%s %s %s", expr, sym, rhs) else sprintf("(%s %s %s)", expr, sym, rhs)
            }
            r_add_assign_column_helper(script, library)
            step_lines <- sprintf("df <- assign_column(df, %s, %s)", r_string(step$newName), expr)
          }
        } else {
          r_add_checked_formula_helper(script)
          r_add_assign_column_helper(script, library)
          left_expr <- r_col_expr(step$left$name, step$left$position, positional)
          term_right_expr <- function(term) {
            if (is.null(term$right)) r_number(term$value) else r_col_expr(term$right$name, term$right$position, positional)
          }
          if (!is.null(step$operator)) {
            right_expr <- if (is.null(step$right)) r_number(step$value) else r_col_expr(step$right$name, step$right$position, positional)
            step_lines <- sprintf("df <- assign_column(df, %s, checked_formula(%s, %s, %s))", r_string(step$newName), left_expr, right_expr, r_string(step$operator))
          } else if (length(step$terms) == 1L) {
            term <- step$terms[[1L]]
            step_lines <- sprintf(
              "df <- assign_column(df, %s, checked_formula(%s, %s, %s))",
              r_string(step$newName),
              left_expr,
              term_right_expr(term),
              r_string(term$operator)
            )
          } else {
            step_lines <- c(sprintf("formula_value <- %s", left_expr))
            for (term in step$terms) {
              step_lines <- c(
                step_lines,
                sprintf("formula_value <- checked_formula(formula_value, %s, %s)", term_right_expr(term), r_string(term$operator))
              )
            }
            step_lines <- c(step_lines, sprintf("df <- assign_column(df, %s, formula_value)", r_string(step$newName)))
          }
        }
      } else if (identical(kind, "textLength")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            step$newName,
            sprintf("nchar(as.character(df[[%s]]), type = \"chars\", keepNA = TRUE)", r_string(step$oldName)),
            sprintf("nchar(as.character(%s), type = \"chars\", keepNA = TRUE)", r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, nchar(as.character(%s), type = \"chars\", allowNA = FALSE, keepNA = TRUE))", r_string(step$newName), src_expr)
        }
      } else if (kind %in% c("lowerText", "upperText")) {
        fn <- if (identical(kind, "upperText")) "toupper" else "tolower"
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("%s(enc2utf8(as.character(df[[%s]])))", fn, r_string(step$oldName)),
            sprintf("%s(enc2utf8(as.character(%s)))", fn, r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, %s(enc2utf8(as.character(%s))))", target, fn, src_expr)
        }
      } else if (identical(kind, "capitalizeText")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          expr_base <- sprintf("{ s <- enc2utf8(as.character(df[[%s]])); ifelse(is.na(s) | !nzchar(s), s, paste0(toupper(substr(s, 1L, 1L)), tolower(substr(s, 2L, nchar(s))))) }", r_string(step$oldName))
          expr_nse <- sprintf("{ s <- enc2utf8(as.character(%s)); ifelse(is.na(s) | !nzchar(s), s, paste0(toupper(substr(s, 1L, 1L)), tolower(substr(s, 2L, nchar(s))))) }", r_ident(step$oldName))
          step_lines <- r_direct_mutate(target_name, expr_base, expr_nse)
        } else {
          r_add_capitalize_helper(script)
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, capitalize_text(%s))", target, src_expr)
        }
      } else if (identical(kind, "stripText")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && is.null(step$characters) && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("trimws(enc2utf8(as.character(df[[%s]])))", r_string(step$oldName)),
            sprintf("trimws(enc2utf8(as.character(%s)))", r_ident(step$oldName))
          )
        } else {
          r_add_strip_text_helper(script)
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          chars <- if (is.null(step$characters)) default_strip_characters else step$characters
          chars_expr <- sprintf("intToUtf8(c(%s), multiple = FALSE)", paste0(utf8ToInt(chars), "L", collapse = ", "))
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          step_lines <- sprintf("df <- assign_column(df, %s, strip_text(%s, %s))", target, src_expr, chars_expr)
        }
      } else if (identical(kind, "splitText")) {
        r_add_split_text_helper(script)
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, split_text_part(%s, %s, %dL))", target, src_expr, r_string(step$delimiter), as.integer(step$index))
      } else if (identical(kind, "findReplace")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        if (simple_direct && !exotic && !isTRUE(step$regex) && nzchar(step$find) && nzchar(step$oldName) && nzchar(target_name)) {
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(
            target_name,
            sprintf("gsub(%s, %s, enc2utf8(as.character(df[[%s]])), fixed = TRUE)", r_string(step$find), r_string(step$replacement), r_string(step$oldName)),
            sprintf("gsub(%s, %s, enc2utf8(as.character(%s)), fixed = TRUE)", r_string(step$find), r_string(step$replacement), r_ident(step$oldName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          if (isTRUE(step$regex)) {
            script$add_raw_helper("prepare_find_replace_regex", r_deparse_helper_lines(frame_contract$prepare_find_replace_regex, "prepare_find_replace_regex", "Compile a portable regex replacer for Find and Replace."))
            script$add_helper("find_replace_abort", "Raise an error when Find and Replace encounters invalid regex or oversized text.",
              "find_replace_abort <- function(code, message) stop(message, call. = FALSE)")
            step_lines <- c(
              sprintf("replacer <- prepare_find_replace_regex(%s, %s, 8192L, find_replace_abort)", r_string(step$find), r_string(step$replacement)),
              sprintf("src <- as.character(%s)", src_expr),
              "present <- !is.na(src)",
              "if (any(present)) src[present] <- vapply(enc2utf8(src[present]), replacer, character(1L), USE.NAMES = FALSE)",
              sprintf("df <- assign_column(df, %s, src)", target)
            )
          } else {
            step_lines <- c(
              sprintf("src <- as.character(%s)", src_expr),
              "present <- !is.na(src)",
              if (identical(step$find, "")) {
                c(
                  sprintf("repl_bytes <- %dL", nchar(enc2utf8(step$replacement), type = "bytes")),
                  "if (any(present)) {",
                  "  txt <- enc2utf8(src[present])",
                  "  if (any(nchar(txt, type = \"bytes\") + (nchar(txt, type = \"chars\") + 1L) * repl_bytes > 8192L)) stop(\"Find and Replace would produce text longer than 8192 UTF-8 bytes\", call. = FALSE)",
                  sprintf("  src[present] <- gsub(\"\", %s, txt, perl = TRUE)", r_string(gsub("\\", "\\\\", step$replacement, fixed = TRUE))),
                  "}"
                )
              } else {
                sprintf("if (any(present)) src[present] <- gsub(%s, %s, enc2utf8(src[present]), fixed = TRUE)", r_string(step$find), r_string(step$replacement))
              },
              sprintf("df <- assign_column(df, %s, src)", target)
            )
          }
        }
      } else if (identical(kind, "splitTextColumns")) {
        r_add_split_text_helper(script)
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        out_names <- r_character_vector(step$newNames)
        step_lines <- c(
          sprintf("out_names <- %s", out_names),
          "if (any(out_names %in% names(df))) stop(\"Split output names already exist\", call. = FALSE)",
          sprintf("src <- %s", src_expr),
          sprintf("for (i in seq_along(out_names)) df <- assign_column(df, out_names[[i]], split_text_part(src, %s, i - 1L))", r_string(step$delimiter))
        )
      } else if (identical(kind, "sliceRows")) {
        if (simple_direct && !exotic && step$mode %in% c("first", "last") && !is.null(step$count) && is.null(step$percentage)) {
          n_val <- as.integer(step$count)
          if (identical(step$mode, "first")) {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::slice_head(df, n = %dL)", n_val),
              c(sprintf("df <- utils::head(df, %dL)", n_val), "row.names(df) <- NULL")
            )
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::slice_tail(df, n = %dL)", n_val),
              c(sprintf("df <- utils::tail(df, %dL)", n_val), "row.names(df) <- NULL")
            )
          }
        } else {
          r_add_slice_rows_helper(script, library)
          script$add_raw_helper(
            "slice_row_positions",
            r_deparse_helper_lines(
              frame_contract$slice_row_positions,
              "slice_row_positions",
              "Compute first, last, or deterministic random row positions."
            )
          )
          args <- r_string(step$mode)
          if (!is.null(step$count)) args <- c(args, sprintf("count = %.0f", step$count))
          if (!is.null(step$percentage)) args <- c(args, sprintf("percentage = %s", r_number(step$percentage)))
          if (!is.null(step$seed)) args <- c(args, sprintf("seed = %.0f", step$seed))
          if (!is.null(step$stratify)) {
            args <- c(args, sprintf("strata = %s", r_col_expr(step$stratify$name, step$stratify$position, positional)))
          }
          step_lines <- c(
            sprintf("rows <- slice_row_positions(nrow(df), %s)", paste(args, collapse = ", ")),
            "df <- slice_rows(df, rows)"
          )
        }
      } else if (identical(kind, "combineColumns")) {
        if (simple_direct && !exotic && length(step$columns) >= 2L &&
            all(vapply(step$columns, function(c) nzchar(c$name), logical(1L))) && nzchar(step$newName)) {
          col_names <- vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE)
          delim <- r_string(step$delimiter)
          step_stays_dt <- identical(library, "data.table")
          if (identical(step$nullHandling, "emptyString")) {
            parts_b <- vapply(col_names, function(n) sprintf("ifelse(is.na(df[[%s]]), \"\", as.character(df[[%s]]))", r_string(n), r_string(n)), character(1L))
            parts_n <- vapply(col_names, function(n) sprintf("ifelse(is.na(%s), \"\", as.character(%s))", r_ident(n), r_ident(n)), character(1L))
            expr_b <- sprintf("paste(%s, sep = %s)", paste(parts_b, collapse = ", "), delim)
            expr_n <- sprintf("paste(%s, sep = %s)", paste(parts_n, collapse = ", "), delim)
            step_lines <- r_direct_mutate(step$newName, expr_b, expr_n)
          } else if (identical(step$nullHandling, "propagateNull")) {
            na_b <- paste(vapply(col_names, function(n) sprintf("is.na(df[[%s]])", r_string(n)), character(1L)), collapse = " | ")
            na_n <- paste(vapply(col_names, function(n) sprintf("is.na(%s)", r_ident(n)), character(1L)), collapse = " | ")
            p_b <- sprintf("paste(%s, sep = %s)", paste(vapply(col_names, function(n) sprintf("as.character(df[[%s]])", r_string(n)), character(1L)), collapse = ", "), delim)
            p_n <- sprintf("paste(%s, sep = %s)", paste(vapply(col_names, function(n) sprintf("as.character(%s)", r_ident(n)), character(1L)), collapse = ", "), delim)
            step_lines <- r_direct_mutate(step$newName, sprintf("ifelse(%s, NA_character_, %s)", na_b, p_b), sprintf("ifelse(%s, NA_character_, %s)", na_n, p_n))
          } else {
            r_add_combine_skip_nulls_helper(script)
            list_b <- sprintf("list(%s)", paste(vapply(col_names, function(n) sprintf("df[[%s]]", r_string(n)), character(1L)), collapse = ", "))
            list_n <- sprintf("list(%s)", paste(vapply(col_names, r_ident, character(1L)), collapse = ", "))
            step_lines <- r_direct_mutate(step$newName, sprintf("combine_skip_nulls(%s, %s)", list_b, delim), sprintf("combine_skip_nulls(%s, %s)", list_n, delim))
          }
        } else {
          r_add_assign_column_helper(script, library)
          script$add_raw_helper(
            "combine_text",
            r_deparse_helper_lines(
              frame_contract$combine_text_values,
              "combine_text",
              "Join text columns with an explicit missing-value rule."
            )
          )
          source_list <- sprintf(
            "list(%s)",
            paste(
              vapply(step$columns, function(column) r_col_expr(column$name, column$position, positional), character(1L)),
              collapse = ", "
            )
          )
          step_lines <- c(
            sprintf(
              "if (%s %%in%% names(df)) stop(\"Combine output name already exists\", call. = FALSE)",
              r_string(step$newName)
            ),
            sprintf("values <- combine_text(%s, %s, %s)", source_list, r_string(step$delimiter), r_string(step$nullHandling)),
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "extractRegexGroup")) {
        r_add_assign_column_helper(script, library)
        script$add_helper(
          "extract_regex_group",
          "Extract a PCRE capture group from each non-missing text value.",
          c(
            "extract_regex_group <- function(x, pattern, participation, group) {",
            "  src <- as.character(x)",
            "  out <- rep.int(NA_character_, length(src))",
            "  present <- which(!is.na(src))",
            "  if (length(present) == 0L) return(out)",
            "  txt <- enc2utf8(src[present])",
            "  m <- regexpr(pattern, txt, perl = TRUE, useBytes = FALSE)",
            "  starts <- cbind(as.integer(m), attr(m, \"capture.start\", exact = TRUE))",
            "  lens <- cbind(as.integer(attr(m, \"match.length\", exact = TRUE)), attr(m, \"capture.length\", exact = TRUE))",
            "  found <- starts[, 1L] != -1L",
            "  if (!identical(participation, pattern) && any(found)) {",
            "    cand <- which(found)",
            "    full <- substring(txt[cand], starts[cand, 1L], starts[cand, 1L] + lens[cand, 1L] - 1L)",
            "    found[cand[as.integer(regexpr(paste0(\"^(?:\", participation, \")\\\\z\"), full, perl = TRUE, useBytes = FALSE)) == -1L]] <- FALSE",
            "  }",
            "  sel <- group + 1L",
            "  if (sel <= ncol(starts)) {",
            "    chosen <- which(found & starts[, sel] >= 0L)",
            "    out[present[chosen]] <- substring(txt[chosen], starts[chosen, sel], starts[chosen, sel] + lens[chosen, sel] - 1L)",
            "  }",
            "  out",
            "}"
          )
        )
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        step_lines <- c(
          sprintf("if (%s %%in%% names(df)) stop(\"Regex output name already exists\", call. = FALSE)", r_string(step$newName)),
          sprintf("df <- assign_column(df, %s, extract_regex_group(%s, %s, %s, %dL))",
            r_string(step$newName), src_expr, r_string(step$pattern), r_string(step$participationPattern), as.integer(step$group))
        )
      } else if (kind %in% c("roundNumber", "floorNumber", "ceilNumber")) {
        target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
        is_simple_round <- simple_direct && !exotic && nzchar(step$oldName) && nzchar(target_name) &&
          !identical(step$semanticKind, "integer64") &&
          (!identical(kind, "roundNumber") || (step$decimals >= -22 && !identical(step$semanticKind, "integer")))
        if (is_simple_round) {
          expr_base <- if (identical(kind, "roundNumber")) {
            sprintf("round(df[[%s]], digits = %.0f)", r_string(step$oldName), step$decimals)
          } else if (identical(kind, "floorNumber")) {
            sprintf("floor(df[[%s]])", r_string(step$oldName))
          } else {
            sprintf("ceiling(df[[%s]])", r_string(step$oldName))
          }
          expr_nse <- if (identical(kind, "roundNumber")) {
            sprintf("round(%s, digits = %.0f)", r_ident(step$oldName), step$decimals)
          } else if (identical(kind, "floorNumber")) {
            sprintf("floor(%s)", r_ident(step$oldName))
          } else {
            sprintf("ceiling(%s)", r_ident(step$oldName))
          }
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(target_name, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
          if (identical(kind, "roundNumber")) {
            if (step$decimals < -22) {
              for (nm in names(frame_contract$round_coarse_helpers)) {
                script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$round_coarse_helpers[[nm]], nm, paste0("Coarse decimal rounding helper: ", nm, ".")))
              }
              if (identical(step$semanticKind, "integer64") || identical(step$semanticKind, "integer")) {
                ri64 <- r_sanitize_identifier_lines(r_strip_two_spaces(round_integer64_code_helper_lines()))
                script$add_raw_helper("round_integer64", c("# Round integer64 values to negative decimal places using round-half-to-even.", ri64))
                val_expr <- sprintf("if (inherits(%s, \"integer64\")) round_integer64(%s, %.0f) else round_coarse(as.double(%s), %.0f)", src_expr, src_expr, step$decimals, src_expr, step$decimals)
              } else {
                val_expr <- sprintf("round_coarse(%s, %.0f)", src_expr, step$decimals)
              }
            } else if (identical(step$semanticKind, "integer64") || identical(step$semanticKind, "integer")) {
              ri64 <- r_sanitize_identifier_lines(r_strip_two_spaces(round_integer64_code_helper_lines()))
              script$add_raw_helper("round_integer64", c("# Round integer64 values to negative decimal places using round-half-to-even.", ri64))
              val_expr <- sprintf("if (inherits(%s, \"integer64\")) round_integer64(%s, %.0f) else round(%s, digits = %.0f)", src_expr, src_expr, step$decimals, src_expr, step$decimals)
            } else {
              val_expr <- sprintf("round(%s, digits = %.0f)", src_expr, step$decimals)
            }
          } else if (identical(kind, "floorNumber")) {
            val_expr <- sprintf("if (inherits(%s, \"integer64\")) %s else floor(%s)", src_expr, src_expr, src_expr)
          } else {
            val_expr <- sprintf("if (inherits(%s, \"integer64\")) %s else ceiling(%s)", src_expr, src_expr, src_expr)
          }
          step_lines <- c(
            sprintf("values <- %s", val_expr),
            "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
            sprintf("df <- assign_column(df, %s, values)", target)
          )
        }
      } else if (identical(kind, "minMaxScale")) {
        r_add_assign_column_helper(script, library)
        mm <- r_sanitize_identifier_lines(r_strip_two_spaces(min_max_scale_code_helper_lines(identical(step$semanticKind, "integer64"))))
        script$add_raw_helper("min_max_scale", c("# Rescale numeric values linearly to the [0, 1] range.", mm))
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, min_max_scale(%s))", target, src_expr)
      } else if (identical(kind, "windowFunction")) {
        r_add_assign_column_helper(script, library)
        win_cols <- c(
          step$partitionBy,
          step$orderBy,
          if (is.null(step$column)) list() else list(step$column)
        )
        win_exotic <- any(vapply(win_cols, function(col) {
          sk <- col$semanticsKind
          is.character(sk) && length(sk) == 1L && sk %in% c("integer64", "clock_datetime")
        }, logical(1L)))
        if (win_exotic || isTRUE(script$window_exotic)) {
          script$window_exotic <- TRUE
          script$helpers[["window_function_values"]] <- NULL
          script$add_raw_helper(
            "window_function_values",
            r_deparse_helper_lines(
              frame_contract$window_function_values,
              "window_function_values",
              "Compute partitioned, ordered window values without changing row order."
            )
          )
        } else {
          r_add_window_function_helper(
            script,
            step$functionName,
            has_partition = length(step$partitionBy) > 0L,
            has_order = length(step$orderBy) > 0L
          )
        }
        partition_arg <- if (length(step$partitionBy) == 0L) {
          "list()"
        } else {
          sprintf(
            "list(%s)",
            paste(
              vapply(step$partitionBy, function(column) {
                r_col_expr(column$name, column$position, positional)
              }, character(1L), USE.NAMES = FALSE),
              collapse = ", "
            )
          )
        }
        order_arg <- if (length(step$orderBy) == 0L) {
          "list()"
        } else {
          sprintf(
            "list(%s)",
            paste(
              vapply(step$orderBy, function(rule) {
                r_col_expr(rule$name, rule$position, positional)
              }, character(1L), USE.NAMES = FALSE),
              collapse = ", "
            )
          )
        }
        directions_arg <- r_bound_value(vapply(
          step$orderBy, `[[`, character(1L), "direction", USE.NAMES = FALSE
        ))
        nulls_arg <- r_bound_value(vapply(
          step$orderBy, `[[`, character(1L), "nulls", USE.NAMES = FALSE
        ))
        value_arg <- if (is.null(step$column)) {
          "NULL"
        } else {
          r_col_expr(step$column$name, step$column$position, positional)
        }
        offset_arg <- sprintf("%dL", as.integer(step$offset))
        window_arg <- if (is.null(step$window)) "NULL" else sprintf("%dL", as.integer(step$window))
        step_lines <- c(
          sprintf(
            "if (%s %%in%% names(df)) stop(\"Window function output name already exists\", call. = FALSE)",
            r_string(step$newName)
          ),
          sprintf(
            "values <- window_function_values(%s, nrow(df), %s, %s, %s, %s, %s, %s, %s)",
            r_string(step$functionName),
            partition_arg,
            order_arg,
            directions_arg,
            nulls_arg,
            value_arg,
            offset_arg,
            window_arg
          ),
          sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
        )
      } else if (identical(kind, "denseRank")) {
        if (simple_direct && !exotic && nzchar(step$oldName) && nzchar(step$newName) &&
            !identical(step$semanticKind, "integer64") && !identical(step$semanticKind, "clock_datetime")) {
          is_desc <- identical(step$direction, "desc")
          expr_base <- sprintf(
            "match(df[[%s]], sort(unique(df[[%s]][!is.na(df[[%s]])]), decreasing = %s))",
            r_string(step$oldName), r_string(step$oldName), r_string(step$oldName), if (is_desc) "TRUE" else "FALSE"
          )
          expr_nse <- switch(
            library,
            dplyr = if (is_desc) sprintf("dplyr::dense_rank(dplyr::desc(%s))", r_ident(step$oldName)) else sprintf("dplyr::dense_rank(%s)", r_ident(step$oldName)),
            data.table = sprintf("data.table::frank(%s%s, ties.method = \"dense\", na.last = \"keep\")", if (is_desc) "-" else "", r_ident(step$oldName)),
            sprintf("match(%s, sort(unique(%s[!is.na(%s)]), decreasing = %s))", r_ident(step$oldName), r_ident(step$oldName), r_ident(step$oldName), if (is_desc) "TRUE" else "FALSE")
          )
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          script$add_raw_helper("dense_rank_values", r_deparse_helper_lines(frame_contract$dense_rank_values, "dense_rank_values", "Compute dense 1-based integer ranks with missing values preserved."))
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          step_lines <- sprintf("df <- assign_column(df, %s, dense_rank_values(%s, %s))", r_string(step$newName), src_expr, r_string(step$direction))
        }
      } else if (identical(kind, "binColumn")) {
        r_add_assign_column_helper(script, library)
        r_add_bin_column_helper(script, step$method)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        call_args <- if (identical(step$method, "equalWidth")) {
          sprintf("bin_count = %dL", as.integer(step$binCount))
        } else if (identical(step$method, "quantile")) {
          sprintf("quantile = %s", r_string(step$quantile))
        } else {
          thresholds <- vapply(step$thresholds, function(value) r_number(as.double(value)), character(1L), USE.NAMES = FALSE)
          sprintf("thresholds = c(%s)", paste(thresholds, collapse = ", "))
        }
        step_lines <- c(
          sprintf(
            "if (%s %%in%% names(df)) stop(\"Bin values output name already exists\", call. = FALSE)",
            r_string(step$newName)
          ),
          sprintf(
            "values <- bin_column_values(%s, %s, %s)",
            src_expr,
            r_string(step$method),
            call_args
          ),
          "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
          sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
        )
      } else if (identical(kind, "formatDatetime")) {
        if (needs_clock || identical(step$semanticKind, "clock_datetime")) add_clock_helpers()
        r_add_format_datetime_helper(script, has_clock = needs_clock || identical(step$semanticKind, "clock_datetime"))
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) { if (positional) sprintf("%dL", step$position) else r_string(step$oldName) } else r_string(step$newName)
        step_lines <- sprintf("df <- assign_column(df, %s, format_datetime_values(%s, %s))", target, src_expr, r_string(step$format))
      } else if (kind %in% c("extractDatetimePart", "truncateDatetime", "dateAdd", "convertTimezone")) {
        if (identical(kind, "extractDatetimePart") && simple_direct && !exotic &&
            !identical(step$semanticKind, "clock_datetime") && nzchar(step$oldName) &&
            nzchar(if (isTRUE(step$inPlace)) step$oldName else step$newName)) {
          r_add_datetime_part_helper(script, step$part)
          target_name <- if (isTRUE(step$inPlace)) step$oldName else step$newName
          call_b <- if (isTRUE(script$dt_multi_part)) {
            sprintf("extract_datetime_part(df[[%s]], %s)", r_string(step$oldName), r_string(step$part))
          } else {
            sprintf("extract_datetime_part(df[[%s]])", r_string(step$oldName))
          }
          call_n <- if (isTRUE(script$dt_multi_part)) {
            sprintf("extract_datetime_part(%s, %s)", r_ident(step$oldName), r_string(step$part))
          } else {
            sprintf("extract_datetime_part(%s)", r_ident(step$oldName))
          }
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(target_name, call_b, call_n)
        } else {
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (isTRUE(step$inPlace)) {
          if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
        } else {
          r_string(step$newName)
        }
        output_label <- switch(
          kind,
          extractDatetimePart = "Extract datetime part",
          truncateDatetime = "Truncate datetime",
          dateAdd = "Add to date",
          convertTimezone = "Convert timezone"
        )
        if (identical(kind, "extractDatetimePart")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("datetime_part_clock_values")
            value_expression <- sprintf("datetime_part_clock_values(%s, %s)", src_expr, r_string(step$part))
          } else {
            r_add_datetime_part_helper(script, step$part)
            value_expression <- if (isTRUE(script$dt_multi_part)) {
              sprintf("extract_datetime_part(%s, %s)", src_expr, r_string(step$part))
            } else {
              sprintf("extract_datetime_part(%s)", src_expr)
            }
          }
        } else if (identical(kind, "truncateDatetime")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("truncate_datetime_clock_values")
            value_expression <- sprintf("truncate_datetime_clock_values(%s, %s)", src_expr, r_string(step$part))
          } else {
            r_add_truncate_datetime_helper(script)
            value_expression <- sprintf("truncate_datetime(%s, %s)", src_expr, r_string(step$part))
          }
        } else if (identical(kind, "dateAdd")) {
          if (identical(step$semanticKind, "clock_datetime")) {
            add_datetime_helpers("datetime_add_clock_values")
            value_expression <- sprintf(
              "datetime_add_clock_values(%s, %.0f, %s)",
              src_expr,
              as.double(step$amount),
              r_string(step$unit)
            )
          } else {
            r_add_date_add_helper(script)
            value_expression <- sprintf(
              "date_add_values(%s, %.0f, %s)",
              src_expr,
              as.double(step$amount),
              r_string(step$unit)
            )
          }
        } else {
          add_datetime_helpers("convert_timezone_values")
          value_expression <- sprintf(
            "convert_timezone_values(%s, %s)",
            src_expr,
            r_string(step$targetTimezone)
          )
        }
        step_lines <- character()
        if (!isTRUE(step$inPlace)) {
          step_lines <- c(
            step_lines,
            sprintf(
              "if (%s %%in%% names(df)) stop(%s, call. = FALSE)",
              r_string(step$newName),
              r_string(sprintf("%s output name already exists", output_label))
            )
          )
        }
        step_lines <- c(
          step_lines,
          sprintf("df <- assign_column(df, %s, %s)", target, value_expression)
        )
        }
      } else if (identical(kind, "dateDiff")) {
        if (simple_direct && !exotic && step$unit %in% c("day", "days", "hour", "hours", "minute", "minutes", "second", "seconds") &&
            nzchar(step$startName) && nzchar(step$endName) && nzchar(step$newName)) {
          unit_arg <- switch(step$unit, second = "secs", seconds = "secs", minute = "mins", minutes = "mins", hour = "hours", hours = "hours", "days")
          expr_base <- sprintf("as.double(difftime(df[[%s]], df[[%s]], units = %s))", r_string(step$endName), r_string(step$startName), r_string(unit_arg))
          expr_nse <- sprintf("as.double(difftime(%s, %s, units = %s))", r_ident(step$endName), r_ident(step$startName), r_string(unit_arg))
          step_stays_dt <- identical(library, "data.table")
          step_lines <- r_direct_mutate(step$newName, expr_base, expr_nse)
        } else {
          r_add_assign_column_helper(script, library)
          add_datetime_helpers("datetime_diff_values")
          start_expr <- r_col_expr(step$startName, step$startPosition, positional)
          end_expr <- r_col_expr(step$endName, step$endPosition, positional)
          step_lines <- c(
            sprintf(
              "if (%s %%in%% names(df)) stop(\"Date difference output name already exists\", call. = FALSE)",
              r_string(step$newName)
            ),
            sprintf(
              "values <- datetime_diff_values(%s, %s, %s)",
              start_expr,
              end_expr,
              r_string(step$unit)
            ),
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "fillMissingValues")) {
        rk <- step$replacement$kind
        rv <- step$replacement$value
        can_direct_fill <- simple_direct && !exotic && nzchar(step$oldName) &&
          rk %in% c("integer", "float", "boolean", "string", "date") &&
          (!identical(rk, "integer") || {
            rv_s <- as.character(rv)
            rv_i <- suppressWarnings(as.integer(rv_s))
            !is.na(rv_i) && identical(as.character(rv_i), rv_s) && identical(step$semanticKind, "integer")
          }) &&
          (!identical(rk, "string") || identical(step$semanticKind, "character"))
        if (can_direct_fill) {
          lit <- if (identical(rk, "integer")) sprintf("%sL", as.character(rv)) else if (identical(rk, "float")) r_number(as.double(rv)) else if (identical(rk, "boolean")) { if (isTRUE(rv)) "TRUE" else "FALSE" } else if (identical(rk, "date")) sprintf("as.Date(%s)", r_string(rv)) else r_string(rv)
          na_cond_base <- if (identical(rk, "float")) sprintf("is.na(df[[%s]]) | is.nan(df[[%s]])", r_string(step$oldName), r_string(step$oldName)) else sprintf("is.na(df[[%s]])", r_string(step$oldName))
          na_cond_nse <- if (identical(rk, "float")) sprintf("is.na(%s) | is.nan(%s)", r_ident(step$oldName), r_ident(step$oldName)) else sprintf("is.na(%s)", r_ident(step$oldName))
          if (identical(library, "data.table")) {
            step_stays_dt <- TRUE
            step_lines <- c(enter_dt(), sprintf("df[%s, %s := %s]", na_cond_nse, r_ident(step$oldName), lit))
          } else {
            step_lines <- switch(
              library,
              dplyr = sprintf("df <- dplyr::mutate(df, %s = replace(%s, %s, %s))", r_ident(step$oldName), r_ident(step$oldName), na_cond_nse, lit),
              collapse = sprintf("df <- collapse::fmutate(df, %s = replace(%s, %s, %s))", r_ident(step$oldName), r_ident(step$oldName), na_cond_nse, lit),
              sprintf("df[[%s]][%s] <- %s", r_string(step$oldName), na_cond_base, lit)
            )
          }
        } else {
        r_add_assign_column_helper(script, library)
        src_expr <- r_col_expr(step$oldName, step$position, positional)
        target <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
        if (!exotic && step$replacement$kind %in% c("integer", "float", "boolean", "string", "date", "datetime")) {
          rk <- step$replacement$kind
          rv <- step$replacement$value
          if (identical(rk, "integer")) {
            rv_str <- as.character(rv)
            rv_int <- suppressWarnings(as.integer(rv_str))
            fits_int32 <- !is.na(rv_int) && identical(as.character(rv_int), rv_str)
            int_assign <- if (fits_int32) {
              sprintf("values[is.na(values)] <- %sL", rv_str)
            } else {
              sprintf("values <- bit64::as.integer64(values); values[bit64::is.na.integer64(values)] <- bit64::as.integer64(%s)", r_string(rv_str))
            }
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("if (inherits(values, \"integer64\")) values[bit64::is.na.integer64(values)] <- bit64::as.integer64(%s) else if (is.integer(values)) { %s } else values[is.na(values) | is.nan(values)] <- %s", r_string(rv_str), int_assign, r_number(as.double(rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "float")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values) | is.nan(values)] <- %s", r_number(as.double(rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "boolean")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values)] <- %s", if (isTRUE(rv)) "TRUE" else "FALSE"),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "string")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("if (anyNA(values)) { if (is.factor(values)) { lv <- %s; if (!(lv %%in%% levels(values))) levels(values) <- c(levels(values), lv) }; values[is.na(values)] <- %s }", r_string(rv), r_string(rv)),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else if (identical(rk, "date")) {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              sprintf("values[is.na(values)] <- as.Date(%s)", r_string(rv)),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          } else {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              "tz <- attr(values, \"tzone\", exact = TRUE)",
              "if (is.null(tz) || !nzchar(tz[[1L]])) tz <- \"UTC\"",
              sprintf("values[is.na(values)] <- as.POSIXct(%s, format = \"%%Y-%%m-%%dT%%H:%%M:%%OS\", tz = tz[[1L]])", r_string(sub("Z$", "", rv))),
              "if (!inherits(df, \"tbl_df\")) values <- unname(values)",
              sprintf("df <- assign_column(df, %s, values)", target)
            )
          }
        } else {
          # Complex fill strategy (statistics, fallback, directional, linearInterpolation, groupedStatistic, clock/difftime)
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          script$add_raw_helper("safe_float_midpoint", r_deparse_helper_lines(frame_contract$safe_float_midpoint, "safe_float_midpoint", "Compute an overflow-safe midpoint of two finite doubles."))
          if (identical(step$replacement$kind, "mean") || (identical(step$replacement$kind, "groupedStatistic") && identical(step$replacement$statistic, "mean"))) {
            for (nm in names(frame_contract$exact_mean_helpers)) {
              script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$exact_mean_helpers[[nm]], nm, paste0("Exact floating-point mean helper: ", nm, ".")))
            }
          }
          fh <- r_sanitize_identifier_lines(r_strip_two_spaces(fill_missing_code_helper_lines(step$replacement$kind, frame_contract$fill_directional_values, frame_contract$interpolate_subnormal_units)))
          script$add_raw_helper(paste0("fill_helpers_", step$replacement$kind), c(sprintf("# Missing-value fill helpers for %s.", step$replacement$kind), fh))
          if (identical(step$replacement$kind, "linearInterpolation")) {
            coord <- step$interpolationCoordinate
            step_lines <- c(
              sprintf(
                "filled <- fill_linear(%s, %s, %s)",
                src_expr, r_col_expr(coord$name, coord$position, positional),
                if (is.null(step$replacement$maxGap)) "NULL" else sprintf("%dL", step$replacement$maxGap)
              ),
              "if (!inherits(df, \"tbl_df\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "fallbackColumns")) {
            fb_exprs <- vapply(step$fallbackColumns, function(fb) r_col_expr(fb$oldName, fb$position, positional), character(1L))
            fb_kinds <- r_character_vector(vapply(step$fallbackColumns, `[[`, character(1L), "semanticKind"))
            step_lines <- c(
              sprintf(
                "filled <- fill_from_columns(%s, %s, list(%s), %s, %dL)",
                src_expr, r_string(step$semanticKind), paste(fb_exprs, collapse = ", "), fb_kinds, maximum_factor_levels
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "directional")) {
            r_add_sort_order_helper(script, library, r_sort_rules_simple(step$orderBy))
            step_lines <- "rows <- seq_len(nrow(df))"
            for (rule in rev(step$orderBy)) {
              step_lines <- c(step_lines, sprintf(
                "rows <- sort_order(%s, rows, decreasing = %s, nulls_first = %s)",
                r_col_expr(rule$name, rule$position, positional),
                if (identical(rule$direction, "desc")) "TRUE" else "FALSE",
                if (identical(rule$nulls, "first")) "TRUE" else "FALSE"
              ))
            }
            step_lines <- c(
              step_lines,
              sprintf(
                "filled <- fill_directional(%s, rows, %s, %s)",
                src_expr, r_string(step$replacement$direction),
                if (is.null(step$replacement$maxGap)) "NULL" else sprintf("%dL", step$replacement$maxGap)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else if (identical(step$replacement$kind, "groupedStatistic")) {
            r_add_sort_order_helper(script, library, r_sort_rules_simple(step$groupKeys))
            gk_exprs <- vapply(step$groupKeys, function(k) r_col_expr(k$name, k$position, positional), character(1L))
            step_lines <- "rows <- seq_len(nrow(df))"
            if (identical(library, "base")) {
              for (rule in rev(step$groupKeys)) {
                step_lines <- c(step_lines, sprintf("rows <- sort_order(%s, rows, decreasing = FALSE, nulls_first = FALSE)", r_col_expr(rule$name, rule$position, positional)))
              }
            }
            step_lines <- c(
              step_lines,
              sprintf(
                "filled <- fill_grouped(%s, rows, list(%s), %s, %s)",
                src_expr, paste(gk_exprs, collapse = ", "), r_string(step$semanticKind), r_string(step$replacement$statistic)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          } else {
            step_lines <- c(
              sprintf("values <- %s", src_expr),
              "tz <- attr(values, \"tzone\", exact = TRUE)",
              "if (is.null(tz) || !nzchar(tz[[1L]])) tz <- \"UTC\"",
              sprintf("filled <- fill_values(values, %s, %s, tz[[1L]])",
                r_string(step$semanticKind), r_fill_replacement(step$replacement, step$semanticKind)),
              "if (!inherits(df, \"tbl_df\") && !inherits(filled, \"clock_time_point\")) filled <- unname(filled)",
              sprintf("df <- assign_column(df, %s, filled)", target)
            )
          }
        }
        }
      } else if (identical(kind, "groupBy")) {
        if (!exotic && !positional) {
          keep_dt_after <- simple_direct && identical(library, "data.table")
          step_lines <- r_compile_group_by_step(step, library, source_flavor = source_flavor, dt_active = dt_active, keep_dt = keep_dt_after)
          if (keep_dt_after && any(grepl("data\\.table::as\\.data\\.table|^df <- df\\[,", step_lines, perl = TRUE))) {
            dt_active <- TRUE
            step_stays_dt <- TRUE
          }
        } else {
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          script$add_raw_helper("safe_float_midpoint", r_deparse_helper_lines(frame_contract$safe_float_midpoint, "safe_float_midpoint", "Compute an overflow-safe midpoint of two finite doubles."))
          for (nm in names(frame_contract$exact_mean_helpers)) {
            script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$exact_mean_helpers[[nm]], nm, paste0("Exact floating-point mean helper: ", nm, ".")))
          }
          for (nm in names(frame_contract$integer_sum_helpers)) {
            script$add_raw_helper(nm, r_deparse_helper_lines(frame_contract$integer_sum_helpers[[nm]], nm, paste0("Exact integer aggregation helper: ", nm, ".")))
          }
          script$add_helper("abort", "Raise an error when an exact aggregation overflows.", "abort <- function(code, message) stop(message, call. = FALSE)")
          gb <- r_sanitize_identifier_lines(r_strip_two_spaces(group_by_code_helper_lines()))
          script$add_raw_helper("group_by", c("# Group rows and compute exact per-group aggregations.", gb))
          key_specs <- vapply(step$keys, r_group_spec, character(1L))
          agg_specs <- vapply(step$aggregations, r_group_spec, character(1L), aggregation = TRUE)
          step_lines <- sprintf("df <- group_by(df, list(%s), list(%s))", paste(key_specs, collapse = ", "), paste(agg_specs, collapse = ", "))
        }
      } else if (identical(kind, "oneHotEncode")) {
        if (!exotic && !positional) {
          r_add_one_hot_helper(script)
          cols <- r_character_vector(vapply(step$columns, `[[`, character(1L), "name", USE.NAMES = FALSE))
          step_lines <- sprintf("df <- one_hot_encode(df, %s, sep = %s, drop_original = %s)",
            cols, r_string(step$prefixSeparator), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE")
        } else {
          add_storage_length()
          add_lib_helpers()
          if (any(vapply(step$columns, function(c) identical(c$semanticsKind, "integer64"), logical(1L)))) {
            script$add_helper("integer64_is_na", "Look up bit64's native missing-value routine for integer64 encoding.", c(
              "integer64_is_na <- get(\"C_isna_integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)",
              "integer64_as_character <- get(\"C_as_character_integer64\", envir = asNamespace(\"bit64\"), inherits = FALSE)"
            ))
          }
          ch <- r_sanitize_identifier_lines(r_strip_two_spaces(categorical_code_helper_lines()))
          script$add_raw_helper("categorical_encode", c("# Encode categorical columns into binary indicator columns.", ch))
          specs <- paste(vapply(step$columns, r_categorical_spec, character(1L)), collapse = ", ")
          step_lines <- c(
            "if (!exists(\"cat_ids\", inherits = FALSE)) cat_ids <- sprintf(\"r:c:%d\", seq_len(ncol(df)) - 1L)",
            sprintf("cat_res <- categorical_encode(df, \"oneHotEncode\", list(%s), %s, NULL, NULL, %s, %dL, %dL, %dL, %dL, %dL, %dL, %dL, cat_ids, %s)",
              specs, r_string(step$prefixSeparator), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE",
              maximum_columns, maximum_name_bytes, maximum_text_bytes, maximum_payload_bytes,
              character_vector_slot_bytes, metadata_base_bytes, column_fixed_bytes, r_string(step$id)),
            "df <- cat_res$value",
            "cat_ids <- cat_res$outputIds"
          )
        }
      } else if (identical(kind, "multiLabelBinarize")) {
        if (!exotic && !positional) {
          r_add_multi_label_helper(script)
          col_nm <- step$columns[[1L]]$name
          step_lines <- sprintf("df <- multi_label_binarize(df, %s, %s, %s, drop_original = %s)",
            r_string(col_nm), r_string(step$delimiter), r_string(step$prefix), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE")
        } else {
          add_storage_length()
          add_lib_helpers()
          ch <- r_sanitize_identifier_lines(r_strip_two_spaces(categorical_code_helper_lines()))
          script$add_raw_helper("categorical_encode", c("# Encode delimited multi-label columns into binary indicator columns.", ch))
          specs <- paste(vapply(step$columns, r_categorical_spec, character(1L)), collapse = ", ")
          step_lines <- c(
            "if (!exists(\"cat_ids\", inherits = FALSE)) cat_ids <- sprintf(\"r:c:%d\", seq_len(ncol(df)) - 1L)",
            sprintf("cat_res <- categorical_encode(df, \"multiLabelBinarize\", list(%s), NULL, %s, %s, %s, %dL, %dL, %dL, %dL, %dL, %dL, %dL, cat_ids, %s)",
              specs, r_string(step$delimiter), r_string(step$prefix), if (isTRUE(step$dropOriginal)) "TRUE" else "FALSE",
              maximum_columns, maximum_name_bytes, maximum_text_bytes, maximum_payload_bytes,
              character_vector_slot_bytes, metadata_base_bytes, column_fixed_bytes, r_string(step$id)),
            "df <- cat_res$value",
            "cat_ids <- cat_res$outputIds"
          )
        }
      } else if (identical(kind, "pivotLonger")) {
        r_add_pivot_longer_helper(script, library)
        target_cols <- if (positional) {
          sprintf("c(%s)", paste(sprintf("%dL", step$positions), collapse = ", "))
        } else {
          r_character_vector(step$selectedNames)
        }
        step_lines <- sprintf("df <- pivot_longer_columns(df, %s, %s, %s)",
          target_cols, r_string(step$labelName), r_string(step$valueName))
      } else if (identical(kind, "pivotWider")) {
        r_add_select_columns_helper(script, library)
        r_add_slice_rows_helper(script, library)
        r_add_assign_column_helper(script, library)
        script$add_helper(
          "pivot_wider_columns",
          "Pivot unique identifier-and-key rows into declared output columns.",
          c(
            "pivot_wider_columns <- function(df, names_col, values_col, keys, out_names) {",
            "  names_pos <- if (is.numeric(names_col)) names_col else match(names_col, names(df))",
            "  values_pos <- if (is.numeric(values_col)) values_col else match(values_col, names(df))",
            "  retained <- setdiff(seq_len(ncol(df)), c(names_pos, values_pos))",
            "  if (any(tolower(out_names) %in% tolower(names(df)[retained])) || anyDuplicated(tolower(out_names))) stop(\"Pivot wider output names collide\", call. = FALSE)",
            "  nm_vals <- as.character(df[[names_pos]])",
            "  if (anyNA(nm_vals) || any(!nm_vals %in% keys)) stop(\"Every Pivot wider names-from value must match one declared output key\", call. = FALSE)",
            "  id_vals <- lapply(retained, function(p) { v <- df[[p]]; if (is.double(v) && !is.object(v)) v[is.nan(v)] <- NA_real_; v })",
            "  if (length(retained) == 0L) {",
            "    groups <- if (nrow(df) == 0L) integer() else rep.int(1L, nrow(df))",
            "  } else {",
            "    id_dt <- data.table::as.data.table(lapply(id_vals, function(v) if (inherits(v, \"clock_time_point\")) as.integer(vctrs::vec_group_id(v)) else v))",
            "    id_names <- paste0(\"id_\", seq_along(retained))",
            "    data.table::setnames(id_dt, id_names)",
            "    id_dt[, (\".grp\") := .GRP, by = id_names]",
            "    groups <- id_dt[[\".grp\"]]",
            "  }",
            "  first_rows <- which(!duplicated(groups))",
            "  ord <- match(nm_vals, keys)",
            "  if (anyDuplicated(paste0(groups, \":\", ord))) stop(\"Pivot wider found duplicate identifier-and-key rows\", call. = FALSE)",
            "  src <- df[[values_pos]]",
            "  is_clk <- inherits(src, \"clock_time_point\")",
            "  out_vals <- lapply(seq_along(keys), function(k) {",
            "    col <- if (is_clk) vctrs::vec_slice(src, rep.int(NA_integer_, length(first_rows))) else src[rep.int(NA_integer_, length(first_rows))]",
            "    hit <- which(ord == k)",
            "    if (length(hit) > 0L) {",
            "      if (is_clk) col <- vctrs::vec_assign(col, groups[hit], vctrs::vec_slice(src, hit)) else col[groups[hit]] <- src[hit]",
            "    }",
            "    if (!is_clk) col <- unname(col)",
            "    col",
            "  })",
            "  out <- slice_rows(select_columns(df, retained), first_rows)",
            "  for (i in seq_along(retained)) {",
            "    v <- out[[i]]",
            "    if (is.double(v) && !is.object(v) && any(is.nan(v))) {",
            "      v[is.nan(v)] <- NA_real_",
            "      if (inherits(out, \"data.table\")) data.table::set(out, j = i, value = v) else out[[i]] <- v",
            "    }",
            "  }",
            "  if (inherits(out, \"data.table\")) data.table::setkeyv(out, NULL)",
            "  for (i in seq_along(out_names)) out <- assign_column(out, out_names[[i]], out_vals[[i]])",
            "  rn_out <- if (nrow(out) == 0L) integer() else c(NA_integer_, -as.integer(nrow(out)))",
            "  if (inherits(out, \"data.table\")) data.table::setattr(out, \"row.names\", rn_out) else attr(out, \"row.names\") <- rn_out",
            "  out",
            "}"
          )
        )
        n_arg <- if (positional) sprintf("%dL", step$namesFrom$position) else r_string(step$namesFrom$name)
        v_arg <- if (positional) sprintf("%dL", step$valuesFrom$position) else r_string(step$valuesFrom$name)
        step_lines <- sprintf("df <- pivot_wider_columns(df, %s, %s, %s, %s)",
          n_arg, v_arg, r_character_vector(step$outputKeys), r_character_vector(step$outputNames))
      } else if (identical(kind, "replaceMatches")) {
        r_add_assign_column_helper(script, library)
        all_text <- !is.null(step$semanticKinds) && all(step$semanticKinds %in% c("character", "factor"))
        if (all_text) {
          r_add_replace_text_matches_helper(script)
          for (i in seq_along(step$positions)) {
            nm <- step$names[[i]]
            pos <- step$positions[[i]]
            src_expr <- r_col_expr(nm, pos, positional)
            target <- if (positional) sprintf("%dL", pos) else r_string(nm)
            step_lines <- c(
              step_lines,
              sprintf(
                "replaced <- replace_text_matches(%s, %s, %s, %s, %s, %s)",
                src_expr, r_string(step$find),
                if (isTRUE(step$matchCase)) "TRUE" else "FALSE", r_string(step$replacement),
                if (isTRUE(step$wholeCell)) "TRUE" else "FALSE",
                if (is.null(step$row)) "NULL" else sprintf("%.0f", step$row)
              ),
              if (!identical(library, "base")) "if (!inherits(df, \"tbl_df\")) replaced <- unname(replaced)",
              sprintf("df <- assign_column(df, %s, replaced)", target)
            )
          }
        } else {
          if (needs_clock) add_clock_helpers()
          helpers <- frame_contract$replace_matches_helpers
          rm_lines <- character()
          for (nm in names(helpers)) {
            rm_lines <- c(rm_lines, sprintf("%s <-", nm), deparse(helpers[[nm]], width.cutoff = 500L))
          }
          script$add_raw_helper("replace_helpers", c("# Replace matching text or formatted scalar values across columns.", rm_lines))
          for (i in seq_along(step$positions)) {
            nm <- step$names[[i]]
            pos <- step$positions[[i]]
            src_expr <- r_col_expr(nm, pos, positional)
            target <- if (positional) sprintf("%dL", pos) else r_string(nm)
            step_lines <- c(
              step_lines,
              sprintf(
                "replaced <- replace_matches_values(%s, %s, %s, %s, %s, %s, %s)",
                src_expr, r_string(nm), r_string(step$find),
                if (isTRUE(step$matchCase)) "TRUE" else "FALSE", r_string(step$replacement),
                if (isTRUE(step$wholeCell)) "TRUE" else "FALSE",
                if (is.null(step$row)) "NULL" else sprintf("%.0f", step$row)
              ),
              "if (!inherits(df, \"tbl_df\") && !inherits(replaced, \"clock_time_point\")) replaced <- unname(replaced)",
              sprintf("df <- assign_column(df, %s, replaced)", target)
            )
          }
        }
      } else if (identical(kind, "castColumn")) {
        if (simple_direct && !exotic && !needs_full_cast && nzchar(step$oldName) &&
            all(cast_targets %in% c("integer", "double", "float", "logical", "boolean", "string", "character"))) {
          step_stays_dt <- identical(library, "data.table")
          ref_b <- sprintf("df[[%s]]", r_string(step$oldName))
          ref_n <- r_ident(step$oldName)
          if (step$dtype %in% c("string", "character")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.character(%s)", ref_b), sprintf("as.character(%s)", ref_n))
          } else if (step$dtype %in% c("float", "double") && step$semanticKind %in% c("integer", "double", "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.double(%s)", ref_b), sprintf("as.double(%s)", ref_n))
          } else if (identical(step$dtype, "integer") && step$semanticKind %in% c("integer", "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.integer(%s)", ref_b), sprintf("as.integer(%s)", ref_n))
          } else if (step$dtype %in% c("boolean", "logical") && identical(step$semanticKind, "logical")) {
            step_lines <- r_direct_mutate(step$oldName, sprintf("as.logical(%s)", ref_b), sprintf("as.logical(%s)", ref_n))
          } else {
            r_add_compact_cast_helper(script, cast_targets)
            step_lines <- r_direct_mutate(
              step$oldName,
              sprintf("cast_values(%s, %s)", ref_b, r_string(step$dtype)),
              sprintf("cast_values(%s, %s)", ref_n, r_string(step$dtype))
            )
          }
        } else {
          r_add_assign_column_helper(script, library)
          src_expr <- r_col_expr(step$oldName, step$position, positional)
          target <- if (positional) sprintf("%dL", step$position) else r_string(step$oldName)
          if (!positional && !needs_full_cast && all(cast_targets %in% c("integer", "double", "float", "logical", "boolean", "string", "character"))) {
            r_add_compact_cast_helper(script, cast_targets)
            step_lines <- sprintf("df <- assign_column(df, %s, cast_values(%s, %s))", target, src_expr, r_string(step$dtype))
          } else {
            if (needs_clock) add_clock_helpers()
            if (!is.null(step$inputFormat)) {
              script$add_raw_helper("cast_fixed_date_text", r_deparse_helper_lines(frame_contract$cast_fixed_date_text, "cast_fixed_date_text", "Parse date text with an explicit strftime format."))
            }
            ch <- r_sanitize_identifier_lines(r_strip_two_spaces(cast_code_helper_lines(frame_contract)))
            script$add_raw_helper("cast_values", c("# Convert a column to the requested target type.", ch))
            fmt_arg <- if (is.null(step$inputFormat)) "" else paste0(", ", r_string(step$inputFormat))
            step_lines <- sprintf("df <- assign_column(df, %s, cast_values(%s, %s%s))", target, src_expr, r_string(step$dtype), fmt_arg)
          }
        }
      } else if (identical(kind, "lookupColumns")) {
        has_i64_key <- !is.null(step$keyKinds) && any(step$keyKinds %in% c("integer64", "clock_datetime"))
        if (!positional && !needs_clock && !has_i64_key && step$file$format %in% c("csv", "tsv", "parquet", "jsonl")) {
          r_add_assign_column_helper(script, library)
          r_add_compact_lookup_helpers(script, step$file$format, library)
          key_names <- r_character_vector(vapply(step$keys, `[[`, character(1L), "name", USE.NAMES = FALSE))
          lookup_key_names <- r_character_vector(vapply(step$keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE))
          step_lines <- c(
            sprintf("lookup_df <- read_lookup(%s)", r_string(step$file$path)),
            sprintf("df <- lookup_columns(df, lookup_df, %s, %s, %s, %s)",
              key_names, lookup_key_names,
              r_character_vector(step$lookupOutputs), r_character_vector(step$newNames))
          )
        } else {
          if (needs_clock) add_clock_helpers()
          add_lib_helpers()
          lh <- r_sanitize_identifier_lines(r_strip_two_spaces(lookup_code_helper_lines(frame_contract, unique(step$file$format))))
          script$add_raw_helper("lookup_helpers", c("# Read a lookup file and join matched columns by key.", lh))
          key_pos <- if (positional) {
            sprintf("c(%s)", paste(sprintf("%dL", vapply(step$keys, `[[`, integer(1L), "position")), collapse = ", "))
          } else {
            sprintf("match(%s, names(df))", r_character_vector(vapply(step$keys, `[[`, character(1L), "name", USE.NAMES = FALSE)))
          }
          reader_call <- r_sanitize_identifier_lines(lookup_reader_call(step$file, maximum_columns))
          step_lines <- c(
            sprintf("lookup_df <- lookup_helpers$read(%s, function() %s)", r_string(step$file$path), reader_call),
            sprintf("lookup_cols <- lookup_helpers$values(df, %s, lookup_df, %s, %s, %s)",
              key_pos,
              r_character_vector(vapply(step$keys, `[[`, character(1L), "lookupColumn", USE.NAMES = FALSE)),
              r_character_vector(step$lookupOutputs),
              r_character_vector(step$newNames)),
            sprintf("df <- lookup_helpers$append(df, lookup_cols, %s, %s)", r_character_vector(step$newNames), r_string(library))
          )
        }
      } else if (identical(kind, "joinTables")) {
        r_add_join_rows_helper(script, step$joinType)
        key_pairs <- lapply(step$keys, function(key) c(key$name, key$rightColumn))
        output_pairs <- lapply(step$outputs, function(output) c(output$rightColumn, output$newName))
        join_call <- sprintf(
          "df <- join_rows(df, right, %s, %s, %s, %s)",
          r_string(step$joinType), r_join_pairs(key_pairs), r_join_pairs(output_pairs), r_string(library)
        )
        if (!is.null(step$file)) {
          r_add_read_lookup_helper(script, step$file$format)
          step_lines <- c(
            sprintf("right <- read_lookup(%s)", r_string(step$file$path)),
            if (step$file$format %in% c("csv", "tsv")) {
              "if (nrow(right) == 0L) for (i in seq_along(right)) if (is.logical(right[[i]])) right[[i]] <- character(0)"
            } else {
              character()
            },
            join_call
          )
        } else {
          r_add_live_dataframe_helper(script)
          step_lines <- c(
            sprintf("right <- live_dataframe(%s)", r_string(step$variable)),
            join_call
          )
        }
      } else if (identical(kind, "appendFile")) {
        r_add_append_rows_helper(script)
        if (!is.null(step$file)) {
          r_add_read_lookup_helper(script, step$file$format)
          step_lines <- c(
            sprintf("right <- read_lookup(%s)", r_string(step$file$path)),
            if (step$file$format %in% c("csv", "tsv")) {
              "if (nrow(right) == 0L) for (i in seq_along(right)) if (is.logical(right[[i]])) right[[i]] <- character(0)"
            } else {
              character()
            },
            sprintf("df <- append_rows(df, right, %s)", r_string(library))
          )
        } else {
          r_add_live_dataframe_helper(script)
          step_lines <- c(
            sprintf("right <- live_dataframe(%s)", r_string(step$variable)),
            sprintf("df <- append_rows(df, right, %s)", r_string(library))
          )
        }
      } else if (identical(kind, "byExample")) {
        simple_expr <- if (!positional) r_compile_simple_by_example(step$program, step$sourceColumns, positional, script) else NULL
        if (!is.null(simple_expr) && simple_direct && !exotic && nzchar(step$newName)) {
          val_expr <- if (identical(step$resultKind, "character")) sprintf("enc2utf8(as.character(%s))", simple_expr) else simple_expr
          step_lines <- sprintf("df[[%s]] <- %s", r_string(step$newName), val_expr)
        } else if (!is.null(simple_expr)) {
          r_add_assign_column_helper(script, library)
          r_add_utf8_text_helper(script)
          step_lines <- c(
            sprintf("values <- %s", simple_expr),
            "if (length(values) == 1L && nrow(df) != 1L) values <- rep.int(values, nrow(df))",
            "nm <- attr(values, \"names\", exact = TRUE)",
            if (identical(step$resultKind, "character")) "values <- utf8_text(values)" else character(),
            "if (inherits(df, \"data.table\")) attr(values, \"names\") <- NULL else if (!is.null(nm)) { attr(values, \"names\") <- NULL; attr(values, \"names\") <- utf8_text(nm) }",
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        } else {
          r_add_assign_column_helper(script, library)
          r_add_utf8_text_helper(script)
          bh <- r_sanitize_identifier_lines(r_strip_two_spaces(by_example_code_helper_lines()))
          script$add_raw_helper("by_example_helpers", c("# Evaluate a synthesized Column-by-Example program.", bh))
          src_list <- sprintf("list(%s)", paste(vapply(step$sourceColumns, function(c) r_col_expr(c$name, c$position, positional), character(1L)), collapse = ", "))
          step_lines <- c(
            sprintf("values <- by_example_evaluate(%s, %s)", r_bound_value(step$program), src_list),
            "if (!inherits(values, \"clock_time_point\")) { if (inherits(df, \"data.table\")) attr(values, \"names\") <- NULL else if (!is.null(attr(values, \"names\", exact = TRUE))) { nm <- utf8_text(attr(values, \"names\", exact = TRUE)); attr(values, \"names\") <- NULL; attr(values, \"names\") <- nm } }",
            sprintf("df <- assign_column(df, %s, values)", r_string(step$newName))
          )
        }
      } else if (identical(kind, "extractStructFields")) {
        r_add_extract_struct_fields_helper(script, library)
        col_expr <- if (positional) sprintf("%dL", step$position) else r_string(step$schema[[step$position]]$name)
        step_lines <- sprintf(
          "df <- extract_struct_fields(df, %s, %s, %s)",
          col_expr, r_character_vector(step$fields), r_character_vector(step$newNames)
        )
      } else if (identical(kind, "explodeList")) {
        r_add_explode_list_helper(script)
        col_expr <- if (positional) sprintf("%dL", step$position) else r_string(step$schema[[step$position]]$name)
        step_lines <- sprintf("df <- explode_list(df, %s)", col_expr)
      } else if (identical(kind, "customCode")) {
        r_add_custom_run_helper(script)
        step_lines <- if (standalone) {
          c(
            sprintf("custom_exprs <- parse(text = %s, keep.source = FALSE)", r_string(step$params$code)),
            "df <- custom_run(custom_exprs, df, environment(), \"df\", \"open_wrangler_result\")"
          )
        } else {
          c(
            sprintf("custom_exprs <- parse(text = %s, keep.source = FALSE)", r_string(step$params$code)),
            sprintf("df <- custom_run(custom_exprs, df, parent.frame(), %s, %s)", r_string(variable_name), r_string(result_name))
          )
        }
      } else {
        abort("runtime_error", "The R cleaning plan contains an unsupported operation")
      }

      if (!step_stays_dt && dt_active) {
        step_lines <- c(leave_dt(), step_lines)
      }
      if (preserve_dt_names && !kind %in% c("cloneColumn", "conditionalColumn", "expression", "denseRank", "markDuplicates", "customCode", "byExample", "extractStructFields", "explodeList")) {
        step_lines <- c("if (inherits(df, \"data.table\")) for (p in seq_len(ncol(df))) data.table::setattr(.subset2(df, p), \"names\", NULL)", step_lines)
      }
      if (preserve_dt_names && identical(kind, "byExample")) {
        step_lines <- c(step_lines, "if (inherits(df, \"data.table\")) for (p in seq_len(ncol(df))) data.table::setattr(.subset2(df, p), \"names\", NULL)")
      }
      script$add_step(kind, step_lines)
    }

    if (dt_active) {
      script$add_block(leave_dt())
    }

    if (standalone) {
      if (is.null(file_source)) abort("invalid_source", "Runnable scripts require a file source")
      code <- paste(
        c(
          script$render_standalone(preamble_lines = preamble),
          "",
          r_runnable_reader_lines(file_source, library),
          "",
          r_runnable_writer_lines(frame_contract, file_source, library, result_schema),
          ""
        ),
        collapse = "\n"
      )
    } else {
      code <- script$render(variable_name, result_name, file_read_lines = file_read_lines, preamble_lines = preamble)
    }
    if (nchar(code, type = "bytes") > maximum_generated_code_bytes) {
      abort("runtime_error", "The generated R cleaning code is too large")
    }
    code
  }

  }, envir = envir)
}
