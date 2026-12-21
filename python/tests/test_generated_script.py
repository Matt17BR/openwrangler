from __future__ import annotations

import pytest
from generated_code_test_support import assert_readable_python

from openwrangler_runtime.engines._generated_script import GeneratedScript


def test_render_places_imports_helpers_and_steps_in_order():
    script = GeneratedScript()
    script.add_helper(
        "clean_text",
        [
            "def clean_text(column):",
            '    """Uppercase text values."""',
            "    return column.str.upper()",
        ],
    )
    script.add_step("upperText", ['df = df.assign(name=clean_text(df["name"]))'])

    code = script.render()

    assert code == (
        "def clean_data(df):\n"
        "    def clean_text(column):\n"
        '        """Uppercase text values."""\n'
        "        return column.str.upper()\n"
        "\n"
        "    # Uppercase\n"
        '    df = df.assign(name=clean_text(df["name"]))\n'
        "\n"
        "    return df\n"
    )
    plan = [{"id": "s1", "kind": "upperText", "params": {}}]
    assert_readable_python(code, plan)


def test_helper_must_start_with_its_def_line():
    with pytest.raises(ValueError, match="is_text"):
        GeneratedScript().add_helper("is_text", ["def other(column):"])


def test_prune_unused_helpers_and_imports():
    script = GeneratedScript()
    script.add_import("import pandas as pd")
    script.add_import("import numpy as np")
    script.add_helper("used", ["def used(x):", '    """Return x."""', "    return x"])
    script.add_helper("unused", ["def unused(x):", '    """Return array."""', "    return np.asarray(x)"])
    script.add_step("upperText", ['df = df.assign(name=used(df["name"]))'])

    script.prune_unused_helpers()
    script.prune_unused_imports()
    code = script.render()

    assert "def used(" in code
    assert "def unused(" not in code
    assert "import numpy" not in code
    assert "import pandas" not in code
