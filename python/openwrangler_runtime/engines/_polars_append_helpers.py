"""Polars helpers for appending rows with exact names and strict type widening."""

from __future__ import annotations


def append_rows(left, right):
    """Append rows from right after left using exact Polars column names and strict widening."""
    import polars as pl

    def family(dtype):
        """Map a Polars dtype to its append semantic family."""
        if dtype.is_integer():
            return "integer"
        if dtype.is_float():
            return "float"
        base = dtype.base_type()
        if base in (pl.String, pl.Categorical, pl.Enum):
            return "string"
        return {
            pl.Boolean: "boolean",
            pl.Date: "date",
            pl.Datetime: "datetime",
            pl.Decimal: "decimal",
            pl.Duration: "duration",
            pl.Binary: "binary",
            pl.Struct: "struct",
            pl.List: "list",
            pl.Array: "list",
        }.get(base, "unknown")

    def label(name):
        """Return one portable type label for append error messages."""
        return {"string": "text", "boolean": "Boolean"}.get(name, name)

    private_prefix = "__open_wrangler_internal_row_id_"
    left_schema = left.collect_schema() if isinstance(left, pl.LazyFrame) else left.schema
    right_schema = right.collect_schema() if isinstance(right, pl.LazyFrame) else right.schema
    left_items = [
        (name, dtype) for name, dtype in left_schema.items() if not name.casefold().startswith(private_prefix)
    ]
    right_items = [(name, dtype) for name, dtype in right_schema.items()]
    for name, _ in right_items:
        if name.casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    left_names = [name for name, _ in left_items]
    right_names = [name for name, _ in right_items]
    for names, side in ((left_names, "current data"), (right_names, "appended data")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't append rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    left_types = {name: (dtype, family(dtype)) for name, dtype in left_items}
    right_types = {name: (dtype, family(dtype)) for name, dtype in right_items}
    supported = {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
        "list",
        "struct",
    }
    ordered = [*left_names, *(name for name in right_names if name not in left_types)]
    right_empty = right.height == 0 if isinstance(right, pl.DataFrame) else right.limit(1).collect().height == 0
    if right_empty:
        expressions = [pl.col(name) for name in left_names]
        expressions.extend(
            pl.lit(None, dtype=right_types[name][0]).alias(name) for name in right_names if name not in left_types
        )
        return left.select(expressions)

    def integer_target(left_dtype, right_dtype):
        """Choose one integer dtype that holds both signed and unsigned ranges."""
        if left_dtype == right_dtype:
            return left_dtype
        widths = {
            "Int8": 8,
            "Int16": 16,
            "Int32": 32,
            "Int64": 64,
            "Int128": 128,
            "UInt8": 8,
            "UInt16": 16,
            "UInt32": 32,
            "UInt64": 64,
        }
        names = [str(left_dtype), str(right_dtype)]
        signed = any(name.startswith("Int") for name in names)
        width = max(widths[name] for name in names)
        if signed:
            unsigned_width = max((widths[name] for name in names if name.startswith("UInt")), default=0)
            width = max(width, unsigned_width + 1 if unsigned_width else 0)
            if width > 128:
                return getattr(pl, "Int128", pl.Int64)
            if width > 64:
                return getattr(pl, "Int128", pl.Int64)
            return getattr(pl, f"Int{width}", pl.Int64)
        if width > 64:
            return getattr(pl, "UInt128", pl.UInt64)
        return getattr(pl, f"UInt{width}", pl.UInt64)

    def native_target(kind, left_dtype, right_dtype):
        """Choose the native dtype used when two equal semantic types differ."""
        if left_dtype == right_dtype:
            return left_dtype
        if kind == "string":
            return pl.String
        if kind == "integer":
            return integer_target(left_dtype, right_dtype)
        if kind == "float":
            return pl.Float64
        if kind == "boolean":
            return pl.Boolean
        if kind == "date":
            return pl.Date
        if kind == "duration":
            return left_dtype
        if kind in {"datetime", "decimal", "binary", "list", "struct"}:
            return left_dtype
        return left_dtype

    left_expressions = []
    right_expressions = []
    for name in ordered:
        left_entry = left_types.get(name)
        right_entry = right_types.get(name)
        if left_entry is not None and right_entry is not None:
            left_dtype, left_kind = left_entry
            right_dtype, right_kind = right_entry
            if left_kind in supported and left_kind == right_kind:
                target = native_target(left_kind, left_dtype, right_dtype)
            elif {left_kind, right_kind} == {"integer", "float"}:
                target = pl.Float64
            else:
                raise ValueError(
                    f"Can't append column {name!r}: incompatible types "
                    f"{label(left_kind)} (current data) and {label(right_kind)} (appended data). "
                    "Convert one side to a compatible type first."
                )
        elif left_entry is not None:
            if left_entry[1] not in supported:
                raise ValueError(f"Can't append column {name!r}: unsupported column type {label(left_entry[1])}.")
            target = left_entry[0]
        else:
            right_entry = right_types[name]
            assert right_entry is not None
            target = right_entry[0]
            if right_entry[1] not in supported:
                raise ValueError(f"Can't append column {name!r}: unsupported column type {label(right_entry[1])}.")
        if left_entry is not None:
            expr = pl.col(name)
            left_expressions.append(expr.cast(target) if left_entry[0] != target else expr)
        else:
            left_expressions.append(pl.lit(None, dtype=target).alias(name))
        if right_entry is not None:
            expr = pl.col(name)
            right_expressions.append(expr.cast(target) if right_entry[0] != target else expr)
        else:
            right_expressions.append(pl.lit(None, dtype=target).alias(name))

    if isinstance(left, pl.LazyFrame):
        left_aligned = left.select(left_expressions)
        right_lazy = right if isinstance(right, pl.LazyFrame) else right.lazy()
        right_aligned = right_lazy.select(right_expressions)
        return pl.concat([left_aligned, right_aligned], how="vertical")
    left_aligned = left.select(left_expressions)
    right_ready = right.collect() if isinstance(right, pl.LazyFrame) else right
    right_aligned = right_ready.select(right_expressions)
    return pl.concat([left_aligned, right_aligned], how="vertical")
