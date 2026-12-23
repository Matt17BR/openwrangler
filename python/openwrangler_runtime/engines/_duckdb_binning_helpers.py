"""DuckDB binning SQL construction shared by live and generated code.

The generated compiler embeds these functions directly, so they use only Python builtins and have a one-line
docstring.
"""

from __future__ import annotations

from ._binning_helpers import bin_cut_values, bin_number


def bin_column_expression(columns, types, column, method, params, fetch):
    """Build a DuckDB SQL expression that assigns 1-based integer bins."""
    import re
    from fractions import Fraction

    columns, types = [str(name) for name in columns], [str(raw) for raw in types]
    if len(columns) != len(types):
        raise ValueError("Bin values column metadata is inconsistent.")
    if column not in columns:
        raise ValueError(f"Bin values references an unavailable column: {column}")
    raw_type = types[columns.index(column)]
    upper_type = raw_type.upper()
    base_type = upper_type.split("(", 1)[0].strip()
    integer_types = {
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
        "UHUGEINT",
        "INT1",
        "INT2",
        "INT4",
        "INT8",
    }
    is_float = base_type in {"FLOAT", "DOUBLE", "REAL", "FLOAT4", "FLOAT8"}
    is_decimal = base_type == "DECIMAL"
    is_integer = base_type in integer_types or (base_type.startswith("INT") and base_type[3:].isdigit())
    if not (is_float or is_decimal or is_integer):
        raise ValueError(f"Bin values requires a numeric column, not DuckDB type {raw_type}.")
    exact = not is_float
    quoted = '"' + str(column).replace('"', '""') + '"'
    valid = f"({quoted} IS NOT NULL AND isfinite({quoted}))" if is_float else f"{quoted} IS NOT NULL"
    if method == "custom":
        raw_thresholds = params.get("thresholds")
        if not isinstance(raw_thresholds, list) or not raw_thresholds:
            raise ValueError("Custom bins require at least one finite threshold.")
        cuts = []
        for threshold in raw_thresholds:
            if exact:
                value = (
                    Fraction(threshold)
                    if isinstance(threshold, int) and not isinstance(threshold, bool)
                    else Fraction(str(float(threshold)))
                )
            else:
                value = bin_number(threshold, False)
            if value is None:
                raise ValueError("Custom bin thresholds must be finite numbers.")
            cuts.append(value)
    elif method == "equalWidth":
        low, high = fetch(f"SELECT min({quoted}), max({quoted}) FROM ow WHERE {valid}")[0]
        cuts = [] if low is None or high is None else bin_cut_values([low, high], method, params, exact)
    elif method == "quantile":
        count = int(fetch(f"SELECT count(*) FROM ow WHERE {valid}")[0][0])
        if count == 0:
            cuts = []
        else:
            bins_count = 4 if params.get("quantile") == "quartiles" else 10
            positions = []
            for index in range(1, bins_count):
                pos = Fraction((count - 1) * index, bins_count)
                lower = pos.numerator // pos.denominator
                positions.append((lower, pos - lower))
            wanted = sorted(
                {
                    index
                    for lower, remainder in positions
                    for index in ((lower,) if remainder == 0 else (lower, lower + 1))
                }
            )
            placeholders = ", ".join(str(index) for index in wanted)
            rows = fetch(
                f"WITH ordered AS (SELECT {quoted} AS value, row_number() OVER (ORDER BY {quoted}) - 1 AS idx "
                f"FROM ow WHERE {valid}) SELECT idx, value FROM ordered WHERE idx IN ({placeholders})"
            )
            values = {int(row[0]): row[1] for row in rows}
            cuts = []
            for lower, remainder in positions:
                first = bin_number(values[lower], exact)
                second = first if remainder == 0 else bin_number(values[lower + 1], exact)
                if first is None or second is None:
                    raise ValueError("Quantile bin input contains an unsupported numeric value.")
                if remainder == 0:
                    cuts.append(first)
                elif exact:
                    cuts.append(first + (second - first) * remainder)
                else:
                    fraction = float(remainder)
                    cuts.append(first * (1.0 - fraction) + second * fraction)
    else:
        raise ValueError("Unsupported binning method.")
    cuts = [] if cuts is None else cuts
    if exact:
        scale = 0
        if is_decimal:
            match = re.match(r"DECIMAL\(\s*\d+\s*,\s*(\d+)\s*\)", raw_type, re.IGNORECASE)
            if match is None:
                raise ValueError("Unsupported DuckDB decimal type for binning.")
            scale = int(match.group(1))
        conditions = []
        for cut in cuts:
            numeric = bin_number(cut, True)
            if not isinstance(numeric, Fraction):
                raise ValueError("Bin thresholds must be finite numbers.")
            scaled = numeric if is_integer else numeric * (10**scale)
            threshold = scaled.numerator // scaled.denominator
            left = (
                f"CAST({quoted} AS BIGNUM)"
                if is_integer
                else f"CAST(replace(CAST({quoted} AS VARCHAR), '.', '') AS BIGNUM)"
            )
            conditions.append(f"({left} > CAST('{threshold}' AS BIGNUM))")
    else:
        conditions = []
        for cut in cuts:
            number = float(cut)
            if number != number or number in (float("inf"), float("-inf")):
                raise ValueError("Bin thresholds must be finite numbers.")
            conditions.append(f"({quoted} > CAST({number!r} AS DOUBLE))")
    body = "1 + " + " + ".join(f"CAST(({condition}) AS BIGINT)" for condition in conditions) if conditions else "1"
    return f"CAST(CASE WHEN {valid} THEN {body} ELSE NULL END AS BIGINT)"
