ARG OPEN_WRANGLER_REMOTE_R_BASE_IMAGE
FROM ${OPEN_WRANGLER_REMOTE_R_BASE_IMAGE}

RUN Rscript --vanilla -e ' \
  options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(), paste(getRversion(), R.version["platform"], R.version["arch"], R.version["os"]))); \
  repo <- Sys.getenv("CRAN"); \
  if (!nzchar(repo)) { \
    codename <- sub("^VERSION_CODENAME=", "", grep("^VERSION_CODENAME=", readLines("/etc/os-release", warn = FALSE), value = TRUE)[[1L]]); \
    repo <- sprintf("https://p3m.dev/cran/__linux__/%s/latest", gsub("\"", "", codename, fixed = TRUE)); \
  }; \
  packages <- c("IRkernel", "jsonlite", "rlang", "tibble", "data.table", "collapse", "nanoparquet", "arrow", "clock"); \
  install.packages(packages, repos = repo, Ncpus = 2L); \
  stopifnot(getRversion() >= "4.4.0"); \
  min_versions <- c(IRkernel = "1.3.2", jsonlite = "2.0.0", rlang = "1.1.0", tibble = "3.2.0", data.table = "1.16.0", collapse = "2.1.7", nanoparquet = "0.5.0", arrow = "20.0.0", clock = "0.7.0"); \
  for (pkg in names(min_versions)) { \
    stopifnot(requireNamespace(pkg, quietly = TRUE), utils::packageVersion(pkg) >= min_versions[[pkg]]); \
  }; \
  IRkernel::installspec(user = FALSE, prefix = "/opt/openwrangler/venv", name = "openwrangler-r-remote-acceptance", displayname = "R (Open Wrangler Remote)")'

COPY inject-token.py server.py /opt/openwrangler/
RUN chmod 0555 /opt/openwrangler/inject-token.py /opt/openwrangler/server.py \
    && test -r /opt/openwrangler/requirements.r.txt

USER 65532:65532
WORKDIR /home/openwrangler
EXPOSE 8888/tcp
ENTRYPOINT ["python", "-I", "/opt/openwrangler/server.py"]
