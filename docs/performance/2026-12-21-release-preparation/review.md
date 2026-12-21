# Release preparation runtime benchmarks (2026-12-21)

Local runtime measurements collected on December 21, 2026 ahead of Open Wrangler 2.8.0.
The development package built from source `447a6be0d1fac9912bb3e3c559636ab629b9852b` has VSIX SHA-256
`dcbd7d2c0d9b9ca2928e809ece649314debf8bbaaab3df1a486d6f17d3da2715` (98 archive entries verified).
The Python runtime JSON records were collected immediately prior at `7160e00989b6548ad8e0562628e8db32fd690541`
(same runtime source; squash-merged as `447a6be0`). This is a development package, not a qualified release candidate.

## Python runtime protocol benchmarks

All three Python editing backends ran `python/benchmarks/runtime_performance.py` against deterministic synthetic integer
fixtures: a 100,000-row by 50-column CSV and a 1,000,000-row by 20-column Parquet file. Polars ran with `--strict`
and passed every release gate. Raw observations and cache-drop proofs live in
[runtime-performance-polars.json](runtime-performance-polars.json),
[runtime-performance-pandas.json](runtime-performance-pandas.json), and
[runtime-performance-duckdb.json](runtime-performance-duckdb.json).

| Format  |     Shape | Backend | Cold open | Warm open median | First profile | Cached page p95 | Cache-miss p95 (direct) | Cache-miss p95 (stdio) | Contended page |
| :------ | --------: | :------ | --------: | ---------------: | ------------: | --------------: | ----------------------: | ---------------------: | -------------: |
| CSV     | 100K x 50 | Polars  |   92.6 ms |          62.7 ms |      257.0 ms |          6.6 ms |                 64.6 ms |                74.0 ms |        72.1 ms |
| CSV     | 100K x 50 | Pandas  |   77.5 ms |          61.6 ms |       44.5 ms |          6.6 ms |                 35.9 ms |                44.1 ms |        44.7 ms |
| CSV     | 100K x 50 | DuckDB  |  385.2 ms |         338.5 ms |     1001.5 ms |          9.2 ms |                122.8 ms |               145.4 ms |        81.7 ms |
| Parquet |   1M x 20 | Polars  |   55.7 ms |          51.3 ms |     1517.0 ms |          7.7 ms |                 56.4 ms |                61.1 ms |        25.2 ms |
| Parquet |   1M x 20 | Pandas  |  118.1 ms |          63.5 ms |      537.9 ms |          7.0 ms |                 37.1 ms |                46.9 ms |        16.9 ms |
| Parquet |   1M x 20 | DuckDB  |  120.8 ms |         104.8 ms |      422.9 ms |          8.4 ms |                 71.9 ms |                80.6 ms |        41.4 ms |

These measurements cover direct Python `SessionManager` calls and standalone protocol-v4 stdio round trips. They
exclude VS Code startup, webview rendering, and desktop interaction latency. Cold open uses Linux
`posix_fadvise(POSIX_FADV_DONTNEED)` before measuring the first open.

## Native R CSV load and profile benchmarks

Two deterministic synthetic six-column UTF-8 CSV fixtures (`id,amount,category,flag,event_date,event_ts`) were loaded
directly with `load_csv_source` in R 4.5.2, followed by three fixed open/profile/close cycles via
`openwrangler_r_kernel_agent`. Raw records live in [r-samples.json](r-samples.json).

- `100,000 x 6` CSV (5,114,559 bytes, SHA-256 `eadb1ca6787ede3fa1d16aae47209e815e2e5d85574f6c55ff709a29cafe36fe`).
- `1,000,000 x 6` CSV (52,145,245 bytes, SHA-256 `28e57d4435a6aa374d2b424bcc9a60ad4946d9dc0e28c149c7fdc9e5ec419c8e`).

|      Rows | Columns | CSV load | Session open median | Amount profile median |
| --------: | ------: | -------: | ------------------: | --------------------: |
|   100,000 |       6 |  0.282 s |             20.0 ms |               20.0 ms |
| 1,000,000 |       6 |  3.402 s |             18.0 ms |               41.0 ms |

## Desktop Data Wrangler comparison remains separate

The earlier [2026-09-19 desktop VS Code comparison](../2026-09-19-release-preparation/review.md) remains preserved and
attributed to its original development package and host conditions. Zero-window headless Ozone VS Code probes on this
machine did not open the custom editor webview cleanly (two attempts fell through to the built-in text editor), so no
new desktop Data Wrangler comparison rows were added in this report.

## Environment and limitations

- OS and kernel: Ubuntu 26.04.1 LTS (`Linux 7.0.0-48-generic`, `x86_64`)
- CPU and memory: Intel Core Ultra 9 185H (22 logical CPUs), 61 GiB RAM
- Power: AC online, charging at 61%, `powersave` governor, `balance_performance` energy performance preference
- Python: CPython `3.12.13`, `polars 1.44.2`, `pandas 3.1.2`, `duckdb 2.0.1`, `pyarrow 25.0.1`
- R: `R version 4.5.2 (2025-10-31)`, `jsonlite 2.0.0`, `rlang 1.2.0`, `arrow 25.0.1`, `data.table 1.18.2.1`, `dplyr 1.2.1`, `collapse 2.1.7`, `clock 0.7.4`

Synthetic integer and periodic six-column fixtures do not represent wide mixed-string datasets, cold disk storage, or
full editor UI rendering latency. Read each row alongside its measurement boundary above.
