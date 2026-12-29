# PI runtime benchmark

Use the repository's pinned pnpm and a fixed Node release. Install from the frozen
lockfile and generate the database client before running. No database, provider
login, cloud sandbox or paid API is needed during the benchmark.

```sh
pnpm perf:pi --only text,chat-1,messages-1 --output .verify/pi/smoke
pnpm perf:pi --full --pair . --only text,chat-90,messages-90 --output .verify/pi/noise
pnpm perf:pi:compare .verify/pi/noise-a.json .verify/pi/noise-b.json
pnpm perf:pi --full --output .verify/pi/baseline
```

For a paired comparison, keep the baseline checkout and its installed dependencies
unchanged. Run from the candidate using a **trusted** baseline path. The runner
executes the benchmark worker from each checkout. It compares the suite digest,
Node, platform and CPU, and reverses order on alternate groups.

```sh
pnpm perf:pi --full --pair ../baseline --output .verify/pi/trial
pnpm perf:pi:compare .verify/pi/trial-a.json .verify/pi/trial-b.json
```

The parent serves prebuilt synthetic SSE frames over loopback. Each child runs the
actual PI runtime, transport, tool validation and a temporary file executor.
A sample ends when the runtime settles. File readback, digest validation and
report writing follow outside the timed interval. A write must happen exactly
once and its receipt must reach the following request. Message bodies, credentials
and temporary paths stay out of the JSON reports.

- `chat` and `messages` are Chat Completions and Anthropic Messages. The suffix
  gives file size in KiB. Fragments contain up to 256 Unicode code points, or 32
  for `fine`. Each fragment is one SSE delta. TCP chunk boundaries can vary.
- `mixed` runs the indicated number of concurrent 90 KiB writers and one short
  question. The last lane is the short task. CPU (user + system) is measured per
  batch. Throughput is the number of lanes divided by elapsed seconds.
- `history` grows a synthetic history over 20 requests with tool and reasoning
  changes. Prefix bytes describe serialized messages, not provider cache hits.
- `abort` cancels at a sequential tool boundary and resumes from the checkpoint.
  `silent` applies a 500 ms caller deadline to an open stream. The production
  idle watchdog has separate tests. The other fault cases cover a partial stream,
  rate limits, provider errors and fallback. Counts cover actual local requests
  and synthetic usage. They do not predict provider billing.
- Regular cases have five fresh processes with three warmups and 20 timed samples
  each. Each 256/500 KiB observation has a fresh process without a warmup.
  Compare like sizes across versions. Do not infer a warm growth curve from a
  mix of cold and warm samples. RSS is the process high-water mark in MiB,
  including startup, aggregated once per group. The optional parent RSS poll
  can miss short runs. Zero there means no sample. First text is a runtime event,
  not a rendered frame.

Keep the machine idle and on the same power profile. Investigate A/A drift above
5% for median text time or median 90 KiB CPU before interpreting small differences.
A full comparison checks the 90 KiB CPU improvement and paired win count, short
task P95, throughput and peak RSS. Retain both raw reports and the comparison
exit code. A partial run, failed calibration or an incomplete scenario cannot
establish release readiness.
