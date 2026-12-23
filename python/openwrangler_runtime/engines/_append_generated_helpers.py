"""Shared readable helpers embedded in generated Python cleaning code."""

from __future__ import annotations


def _open_wrangler_live_dataframe(name):
    """Resolve one live notebook dataframe variable by name."""
    namespace = globals()
    if name in namespace:
        return namespace[name]
    import sys

    main = sys.modules.get("__main__")
    if main is not None and hasattr(main, name):
        return getattr(main, name)
    raise ValueError(f"Live dataframe {name!r} is not available. Run the cell that defines it, then try again.")
