# Opening files, native R profiles, and heavy-load checks

Local measurements of Open Wrangler's 2.9 development package in desktop VS Code on December 24, 2026.
The measured package comes from source `e177be3eccba8a970b68a75a9a6282df7b6fde11`, with VSIX SHA-256
`6ccd191a92b479346446c454bfddf85f4d5c57dcf2be7a3ac1afb84bdde02df5`.
It is a development VSIX, not a qualified release candidate. These observations do not qualify publication.

The comparison repeats the public-UI CSV and native R fixtures and interaction boundaries of the
[2026-12-22 release-preparation report](../2026-12-22-release-preparation/review.md), which in turn uses the
[2026-09-19 report](../2026-09-19-release-preparation/review.md) and the
[2026-09-17 synthetic fixtures](../2026-09-17-release-preparation/review.md#environment-and-input-data). The CSV
inputs have 100,000 or one million rows and six columns. Microsoft Data Wrangler 1.24.3 was used only through public
VS Code controls; its extension package contents were not inspected. Individual records identify input hashes,
order, versions, power conditions and cleanup. A separate heavy-load cohort uses one 11,674,495-row, 15-column
Parquet source with the same public-UI rules.

## CSV files

All six route validations and all 18 fixed observations passed. The table shows medians of three fixed observations
per route and size. All fixed attempts are retained; none was replaced.
[Individual records and ranges](file-samples.json) also include the first amount-statistics endpoint and
selection-relative intervals.

|      Rows | Route                 | Grid ready | Row click | Three header profiles | Amount profile |
| --------: | :-------------------- | ---------: | --------: | --------------------: | -------------: |
|   100,000 | Open Wrangler, Pandas |     0.98 s |    1.16 s |                1.14 s |         1.34 s |
|   100,000 | Open Wrangler, Polars |     0.59 s |    0.83 s |                0.81 s |         1.00 s |
|   100,000 | Data Wrangler         |     1.10 s |    1.29 s |                1.11 s |         1.70 s |
| 1 million | Open Wrangler, Pandas |     1.01 s |    1.23 s |                1.29 s |         1.40 s |
| 1 million | Open Wrangler, Polars |     0.67 s |    0.89 s |                1.40 s |         1.34 s |
| 1 million | Data Wrangler         |     1.70 s |    1.85 s |                1.71 s |         2.22 s |

All endpoints start immediately before clicking **Open** in the native file dialog after entering the selected
path. **Grid ready** ends when the active product tab exposes the expected full shape, engine indication,
unfiltered rows and located first rows. **Row click** ends when a new click on ID 1 selects that cell. **Three
header profiles** are `id`, `amount` and `category`, with checked counts, ranges and completed distributions.
**Amount profile** ends when expected statistics are available in the rendered selected-column summary, including
selecting `amount` and opening the native column profile drawer. Data Wrangler lower statistics below the 1280 by
900 fold are excluded without scrolling; the three measured headers are fully visible. Amount can finish before all
three headers; profiles may compute during opening, so these are display-availability measurements. Other columns
may still be profiling. See the
[retained endpoint method](../2026-09-17-release-preparation/review.md#opening-csv-files-and-seeing-their-profiles).

Open Wrangler Polars had the lowest median at every reported endpoint. Open Wrangler Pandas had lower medians than
Data Wrangler for grid readiness, row-click response and the amount profile at both sizes; its 100,000-row
three-header median was 1.14 seconds versus 1.11 seconds for Data Wrangler. The work differs: Data Wrangler also
displays quartiles, kurtosis and skew. Matching statistics on this periodic fixture do not establish identical scan
scope. Each observation used a fresh editor process with a fresh copy of the prepared profile; source hash checks
warmed file caches. Preparation and file-dialog setup before the Open click were untimed. Fresh editor startup does
not establish that all runtime preparation begins after the Open clock or that storage is cold.

An initial preflight attempt of the 1 million-row Data Wrangler validation passed its timing checks but stopped on
the collector's owned-process settlement check when one process was still exiting after two seconds. The collector
now waits five seconds and records any remaining command lines; no fixed observation had started. The restarted
cohort below passed all six route validations and 18 fixed observations. The file cohort ran on AC at 89% battery
while not charging, with `powersave` and `performance`. All editors exited normally with code zero, no forced
cleanup or remaining owned processes; every measured source and the VSIX remained unchanged.

## Base R managed documents

Both validations and all six fixed observations completed. Medians below use the three original fixed observations
at each size; no attempt was replaced. [Individual R observations and ranges](r-samples.json) retain both endpoints.

|      Rows | Open through row selection | Select amount through profile display |
| --------: | -------------------------: | ------------------------------------: |
|   100,000 |                     0.70 s |                                0.20 s |
| 1 million |                     0.71 s |                                0.19 s |

Before each observation, **Run R Document** started a fresh R process, loaded the CSV and checked all six columns.
Opening starts at the `r_frame` picker choice and ends when selecting ID 1 responds. That interval excludes document
execution, CSV parsing and native input validation. The second interval includes selecting `amount` and revealing
its column profile, with the expected counts, numeric statistics and completed 20-bin distribution. Statistics can
compute during opening, so the second interval measures display availability, not isolated profile computation. See
the [retained method](../2026-09-17-release-preparation/review.md#opening-native-duckdb-r-and-spark-frames).

The R cohort ran on AC at 89% battery while not charging, with `powersave` and `performance`. No measured R attempt
failed. Public tab closure and **File > Exit** completed normally. The editor exited with code zero, without forced
cleanup or remaining owned processes; measured source files and the VSIX were unchanged.

This managed-document route does not exercise managed-file profile continuation or filter-membership reuse. The
separate large-file investigation and its correction are recorded in
[#1616](https://github.com/Matt17BR/openwrangler/issues/1616) and
[#1625](https://github.com/Matt17BR/openwrangler/pull/1625). Its private-input controls are not part of this public
comparison.

## Heavy-load 11.7M-row Parquet

The heavy-load cohort opens the same 11,674,495-row, 15-column Parquet source on every engine through **Open
Wrangler: Open File Path** with that engine selected. The source is 141,906,831 bytes with SHA-256
`2c6ec1b79ba71c06a47635d4ee9f6dcad33dd7b33e6e89b1489a0d71f36e786b`. It was unmodified before and after collection.
All four route validations and all 12 fixed observations passed. The table shows medians of three fixed
observations per engine and maximum sampled memory. [Individual records, ranges, displayed values and process
samples](heavy-samples.json) retain every observation.

| Engine                | Open to grid | Open to row 1 | Selected profile | Bounded Compare | Data Health | Peak owned RSS | Runtime RSS |
| :-------------------- | -----------: | ------------: | ---------------: | --------------: | ----------: | -------------: | ----------: |
| Open Wrangler, Polars |       0.69 s |        1.04 s |           0.31 s |          0.26 s |      3.55 s |       3.59 GiB |    2.51 GiB |
| Open Wrangler, DuckDB |       0.73 s |        0.93 s |           0.70 s |          0.30 s |      4.56 s |       2.27 GiB |    1.20 GiB |
| Open Wrangler, Pandas |       2.09 s |        2.23 s |           0.91 s |          0.20 s |      7.15 s |       8.43 GiB |    7.43 GiB |
| R base                |       4.49 s |        4.66 s |           1.43 s |     Not exposed | Not exposed |       4.95 GiB |    3.90 GiB |

Open to grid starts immediately before the native dialog Open click and ends when the grid exposes 11,674,495
rows, 15 columns, the expected engine, seven rendered headers and checked first-row identities. Open to row 1 ends
when a new pointer click selects row 1. Selected profile moves six columns with the keyboard to `ext_sum_dur_sec`,
opens **Column profiles** and waits for exact counts, range, set of summary statistics and 20-bin distribution over
all 11,674,495 rows. Bounded Compare changes the second selector to `trans_sum_dur_sec` against `ext_sum_dur_sec`
and waits for the rendered binned scatter, sample note and statistics. Data Health clicks the Health tab and waits
for the completed scan response, scanned row count, findings and bounded sample note. After analytics or the R
profile view settled, every observation clicked row 2 and selected it in 0.05 to 0.09 seconds across fixed samples.

All three Python engines displayed identical selected-column statistics: Rows 11,674,495, Null 0, NaN 0, Distinct
96,671, Min -406,851, Max 141,004,662, Sum 23,305,582,956, Mean 1,996.2819, Median 0, Std. deviation 68,092.4209
and a 20-bin distribution. Every Python Compare card showed the same bounded result: Pairs 50,000, Pearson r 0.047,
Spearman rho 0.162, 19 populated scatter cells and the note that pair statistics use a bounded sample of 50,000
rows from the current view. Every Python Health view showed 10 findings across 11,674,495 rows, 10 warnings and the
note that value-pattern checks use bounded samples of up to 10,000 non-missing values per column; all findings were
extreme-outlier warnings with example values and draft-stage actions. Native R displayed the same selected-column
statistics from the direct Parquet read and omitted Compare and Health from its summary tabs, with no error
notification. That matches the native R session capabilities, which do not advertise those analytics.

Peak owned RSS reports the maximum sampled resident memory for all processes owned by an observation, including the
editor, extension host, webviews and engine runtime. Runtime RSS reports the maximum sampled resident memory for the
engine runtime processes. The sampler read procfs about every 150 ms. These sampled peaks describe whole
observations and are not allocation bounds for a single operation. No observation hit its 120-second budget, showed
an error notification, or left a frozen grid; every editor closed its tab and exited normally with code zero, no
forced cleanup or remaining owned processes. The VSIX and source hash were unchanged. Native R and Pandas load the
whole file into memory; Polars and DuckDB scan lazily.

Two preflight heavy-load attempts stopped before any fixed sample: the first failed the collector's grid readiness
predicate because it referenced test constants outside the page context; the second timed out clicking a column
that horizontal scrolling had removed from the rendered window. Both were collector checks. After those corrections,
the complete cohort above passed every validation and fixed observation. Validation observations ran before fixed
observations for each engine, so the source Parquet was in page cache for the measured fixed samples; storage is not
cold. The 50 ms poll interval is not an accuracy bound, and three fixed observations per engine cannot establish
tail latency or scaling.

## Standalone runtime benchmark

The `python/benchmarks/runtime_performance.py --strict` Polars run passed its release limits for source
`e177be3eccba8a970b68a75a9a6282df7b6fde11` with Open Wrangler runtime 2.8.0, Python 3.12.13, Polars 1.44.2, Pandas
3.1.2, DuckDB 2.0.1 and PyArrow 25.0.1. It reported 88.5 ms for the cold-source CSV open round trip, 56.5 ms for the
cold-source Parquet open round trip, 67.3 ms and 39.2 ms for warm CSV and Parquet reopen medians, and 7.0 ms, 62.0
ms and 67.0 ms for direct cached, direct cache-miss and stdio cache-miss CSV page p95 latencies. The cold-source
cache drop and same-session active-profile proofs both passed. See the [Polars raw record](runtime-polars.json).

Diagnostic [Pandas](runtime-pandas.json) and [DuckDB](runtime-duckdb.json) runs completed with the same runtime and
fixtures. Strict release limits apply only to the native Polars path, so these are diagnostic records. This
benchmark measures direct Python session and standalone protocol round trips on its own deterministic integer CSV
and Parquet fixtures; it is separate from the public-UI six-column comparison and heavy-load cohort and does not
measure editor or webview first paint.

## Earlier cohorts remain separate

The [2026-12-22 report](../2026-12-22-release-preparation/review.md), the
[2026-09-19 file and R report](../2026-09-19-release-preparation/review.md), the
[paired Python notebook and cleaning results](../2026-09-17-release-preparation/review.md#opening-and-cleaning-notebook-dataframes),
and the [DuckDB/R observations](../2026-09-17-release-preparation/review.md#opening-native-duckdb-r-and-spark-frames)
remain attributed to their original sources. They have not been refreshed here. Their original failures, output
differences, power conditions and raw observations remain in those reports and records. None contributes to the
tables or benchmark summaries above.

## Environment and interpretation

The host was Ubuntu 26.04.1 LTS on an Intel Core Ultra 9 185H with 22 logical CPUs and about 61 GiB RAM, running
VS Code 1.151.1 (`5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`) on kernel 7.0.0-48-generic in a private 1280 by 900
software-rendered Xvfb display. The Python cohorts used Python 3.12.13, Pandas 3.1.2, Polars 1.44.2, DuckDB 2.0.1
and PyArrow 25.0.1. Data Wrangler 1.24.3 connected to the local Python interpreter through public UI setup, with
untimed runtime selection; its prepared profile retained that connection and received Workspace Trust for the new
inputs path through the public Manage flow before collection. The default CSV association was not changed. The R
routes used R 4.5.2, jsonlite 2.0.0, rlang 1.2.0, data.table 1.18.2.1, dplyr 1.2.1, collapse 2.1.7, Arrow 25.0.1,
nanoparquet 0.5.2, clock 0.7.4 and bit64 4.8.0. Installation, Workspace Trust and profile layout preparation were
untimed. Prepared profiles kept the primary product view available with the secondary sidebar and bottom panel
closed before launch; each observation used a fresh private display, fresh editor process and fresh copies of the
prepared profile. Both measured cohorts ran on AC at 89% battery while not charging, with the `powersave` governor
and `performance` energy preference.

These fixtures do not establish performance on wide tables generally, complex strings, different value distributions
or cold storage. The periodic six-column inputs and the single 11.7M-row Parquet do not generalize to every
dataframe. The heavy-load cohort measures one selected profile, one numeric column pair and one full-column health
scan on the same source. Read each endpoint with its setup, work and power conditions rather than treating the
figures as a general engine ranking.
