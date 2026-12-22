# Opening files and native R profiles

Local measurements of Open Wrangler's 2.8 development package in desktop VS Code on December 22, 2026.
The measured package comes from source `447a6be0d1fac9912bb3e3c559636ab629b9852b`, with VSIX SHA-256
`dcbd7d2c0d9b9ca2928e809ece649314debf8bbaaab3df1a486d6f17d3da2715`.
It is a development VSIX, not a qualified release candidate. These observations do not qualify publication.

The comparison repeats the public-UI fixtures and interaction boundaries of the
[2026-09-19 release-preparation report](../2026-09-19-release-preparation/review.md), which in turn uses the
[2026-09-17 synthetic fixtures](../2026-09-17-release-preparation/review.md#environment-and-input-data). Inputs have
100,000 or one million rows and six columns. Microsoft Data Wrangler 1.24.3 was used only through public VS Code
controls; its extension package contents were not inspected. Individual records identify input hashes, order,
versions, power conditions and cleanup.

## CSV files

All six active validations and all 18 fixed observations passed. The table shows medians of three fixed observations
per route and size. All fixed attempts are retained; none was replaced.
[Individual records and ranges](file-samples.json), including the retained validation failure described below, also
include the first amount-statistics endpoint and selection-relative intervals.

|      Rows | Route                 | Responsive grid | Three header profiles | Amount profile |
| --------: | :-------------------- | --------------: | --------------------: | -------------: |
|   100,000 | Open Wrangler, Pandas |          0.99 s |                1.13 s |         1.41 s |
|   100,000 | Open Wrangler, Polars |          0.58 s |                0.82 s |         1.04 s |
|   100,000 | Data Wrangler         |          1.20 s |                1.21 s |         1.79 s |
| 1 million | Open Wrangler, Pandas |          1.04 s |                1.30 s |         1.45 s |
| 1 million | Open Wrangler, Polars |          0.68 s |                1.40 s |         1.31 s |
| 1 million | Data Wrangler         |          1.91 s |                1.91 s |         2.43 s |

All three endpoints start immediately before clicking **Open** in the native file dialog after entering the selected
path. Responsive grid ends after a new selection of ID 1 responds. The three header profiles are `id`, `amount` and
`category`, with checked counts, ranges and completed distributions. Amount profile ends when expected statistics
are available in the rendered selected-column summary, including selecting `amount` and opening the native column
profile drawer. Data Wrangler lower statistics below the 1280 by 900 fold are excluded without scrolling; the three
measured headers are fully visible. Amount can finish before all three headers; profiles may compute during opening,
so these are display-availability measurements. Other columns may still be profiling. See the
[retained endpoint method](../2026-09-17-release-preparation/review.md#opening-csv-files-and-seeing-their-profiles).

Both Open Wrangler routes had lower medians at the reported endpoints than Data Wrangler in this cohort. The work
differs: Data Wrangler also displays quartiles, kurtosis and skew. Matching statistics on this periodic fixture do not
establish identical scan scope. Each observation used a fresh editor process with a fresh copy of the prepared
profile; source hash checks warmed file caches. Preparation and file-dialog setup before the Open click were untimed.
Fresh editor startup does not establish that all runtime preparation begins after the Open clock or that storage is
cold.

During the original `ow-polars` validation for 100,000 rows, the collector's summary check expected Pandas Null and NaN
placement and did not accept Polars displaying missing amount values as Null with NaN 0. The observation reached a
budget timeout while the collector awaited its check. The failed validation and natural cleanup remain in the
[file records](file-samples.json). The check was corrected to accept each route's observed public Null and NaN fields;
timing boundaries and deadlines were unchanged. No fixed sample had started. A separately named corrected validation
passed, followed by the other validations and all fixed observations. The file cohort ran on AC while charging from
93% to 95%, with `powersave` and `balance_performance`. All editors exited normally with code zero, no forced cleanup
or remaining owned processes; every measured source and the VSIX remained unchanged.

## Base R managed documents

Both validations and all six fixed observations completed. Medians below use the three original fixed observations
at each size; no attempt was replaced. [Individual R observations and ranges](r-samples.json) retain both endpoints.

|      Rows | Open through row selection | Select amount through profile display |
| --------: | -------------------------: | ------------------------------------: |
|   100,000 |                     0.68 s |                                0.21 s |
| 1 million |                     0.61 s |                                0.21 s |

Before each observation, **Run R Document** started a fresh R process, loaded the CSV and checked all six columns.
Opening starts at the `r_frame` picker choice and ends when selecting ID 1 responds. That interval excludes document
execution, CSV parsing and native input validation. The second interval includes selecting `amount` and revealing
its column profile, with the expected counts, numeric statistics and completed 20-bin distribution. Statistics can
compute during opening, so the second interval measures display availability, not isolated profile computation. See
the [retained method](../2026-09-17-release-preparation/review.md#opening-native-duckdb-r-and-spark-frames).

The selected-profile medians are shorter than the previous R cohort's 1.35 and 1.46 seconds. Source, power conditions
and collector changed between cohorts; this observation does not isolate a product speedup or establish a regression.
The R cohort ran on AC while charging from 95% to 96%, with `powersave` and `balance_performance`. No measured R
attempt failed. Public tab closure and **File > Exit** completed normally. The editor exited with code zero, without
forced cleanup or remaining owned processes; measured source files and the VSIX were unchanged.

This managed-document route does not exercise managed-file profile continuation or filter-membership reuse. The
separate large-file investigation and its correction are recorded in
[#1616](https://github.com/Matt17BR/openwrangler/issues/1616) and
[#1625](https://github.com/Matt17BR/openwrangler/pull/1625). Its private-input controls are not part of this public
comparison.

## Standalone runtime benchmark

The `python/benchmarks/runtime_performance.py --strict` Polars run passed its release limits for source
`447a6be0d1fac9912bb3e3c559636ab629b9852b` with Open Wrangler runtime 2.7.0, Python 3.12.13, Polars 1.44.2, Pandas
3.1.2, DuckDB 2.0.1 and PyArrow 25.0.1. It reported 86.7 ms for the cold-source CSV open round trip, 56.6 ms for the
cold-source Parquet open round trip, 69.4 ms and 38.6 ms for warm CSV and Parquet reopen medians, and 8.0 ms, 65.5 ms
and 68.7 ms for direct cached, direct cache-miss and stdio cache-miss CSV page p95 latencies. The cold-source cache
drop and same-session active-profile proofs both passed. See the [Polars raw record](runtime-polars.json).

Diagnostic [Pandas](runtime-pandas.json) and [DuckDB](runtime-duckdb.json) runs completed with the same runtime and
fixtures. Strict release limits apply only to the native Polars path, so these are diagnostic records. This benchmark
measures direct Python session and standalone protocol round trips on its own deterministic integer CSV and Parquet
fixtures; it is separate from the public-UI six-column comparison and does not measure editor or webview first paint.

## Earlier cohorts remain separate

The [2026-09-19 file and R report](../2026-09-19-release-preparation/review.md), [paired Python notebook and cleaning
results](../2026-09-17-release-preparation/review.md#opening-and-cleaning-notebook-dataframes), and
[DuckDB/Spark observations](../2026-09-17-release-preparation/review.md#opening-native-duckdb-r-and-spark-frames)
remain attributed to their original sources. They have not been refreshed here. Their original failures, output
differences, power conditions and raw observations remain in those reports and records. None contributes to the
tables or benchmark summary above.

## Environment and interpretation

The host was Ubuntu 26.04.1 LTS on an Intel Core Ultra 9 185H with 22 logical CPUs and about 61 GiB RAM, running
VS Code 1.151.1 (`5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`) on kernel 7.0.0-48-generic in a private 1280 by 900
software-rendered Xvfb display. The file cohort used Python 3.12.13, Pandas 3.1.2, Polars 1.44.2, PyArrow 25.0.1 and
Data Wrangler 1.24.3. Data Wrangler connected to the local Python interpreter through public UI setup, with untimed
runtime selection; the default CSV association was not changed. The R route used R 4.5.2, jsonlite 2.0.0, rlang
1.2.0, data.table 1.18.2.1, dplyr 1.2.1, collapse 2.1.7, Arrow 25.0.1, nanoparquet 0.5.2, clock 0.7.4 and bit64 4.8.0.
Installation, Workspace Trust and profile layout preparation were untimed. Both prepared profiles kept the primary
product view available with the secondary sidebar and bottom panel closed before launch; each observation used a
fresh private display and editor process. The full collection ran on AC while charging from 93% to 96%, with the
`powersave` governor and `balance_performance` preference.

These narrow, periodic fixtures do not establish performance on wide tables, complex strings, different value
distributions or cold storage. The 100 ms polling interval is not an accuracy bound. Three observations per route
cannot establish tail latency or scaling. Read each endpoint with its setup, work and power conditions rather than
treating the figures as a general engine ranking.
