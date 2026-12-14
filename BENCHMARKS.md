# Benchmark notes

Retained benchmark: [Linux CI run 49162692493](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493), code `09960bf109c2c2d78fa2523bd1165d10d0a18658`, upstream `c507d72b3ad07a1ac53881c129f16397108731b7`. Python 3.12.16, Linux x86-64. Raw JSON below is extracted from that run's logs. Historical larger speedups from the previous, less conservative design are not current claims.

## HTTP

`bench/doubleagent_http.json`: five-second closed-loop cells, one client, 1,000 added issues, identical Git-backed fixture. Reads are issue lists and individual issues; writes PATCH an existing issue so world size remains fixed. A successful response requires a 2xx status and expected payload checks. All cells observed zero errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

| Workload | p99 stock (ms) | p99 adapter (ms) |
|---|---:|---:|
| read | 17.127 | 4.588 |
| write | 13.441 | 12.059 |
| 95/5 | 17.849 | 6.755 |
| 80/20 | 17.236 | 10.425 |

These are short single-run measurements, not confidence intervals or production guarantees. A preceding independent run of the same snapshot policy measured 3.11× reads and 1.37× writes ([run 49162422034](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162422034)).

## Ablation

`integrations/doubleagent/ablation.json`: median in-process dispatch latency over 80 iterations. Each isolated configuration differs from stock by one optimization; "all" combines both.

| Configuration | Read median (ms) | Write median (ms) |
|---|---:|---:|
| stock | 9.617 | 7.700 |
| skip-reads | 3.533 | 7.666 |
| fast-clone | 7.615 | 5.673 |
| all | 3.597 | 5.619 |

## Concurrent reads

`bench/doubleagent_concurrency_diagnosis.json`: two-second closed-loop cells, one run per server, identical server settings for each pair. Backlog 256 in the table; the default and HTTP/1.1 diagnostic configurations remain in the raw file.

| Concurrent clients | Stock req/s | Adapter req/s | Ratio |
|---:|---:|---:|---:|
| 8 | 88.9 | 232.1 | 2.61× |
| 32 | 88.6 | 224.3 | 2.53× |
| 64 | 86.7 | 232.1 | 2.68× |

All 18 diagnostic cells observed zero failures. The earlier macOS backlog failure was not reproduced on this Linux runner. The run lock still serializes same-run requests. The diagnostic is not evidence of parallel execution or sustained production throughput.

## Live HTTP reliability

`bench/doubleagent_http_reliability.json` is the actual output from `test_http_reliability.py` against both stock and adapter. It includes a deliberately delayed response that arrives after a subsequent write, rollback after a mutation, a lost response after commit, retry behavior, eight concurrent workers, sibling isolation, reset races and stale credentials. The harness gates response delivery and injects exceptions but executes the upstream HTTP server, handlers and state operations. It verifies state through fresh HTTP reads.

## Reproduce

Run the setup in README.md, then from the same upstream service directory:

```bash
uv run --python 3.12 python "$ADAPTER/test_safety.py"
uv run --python 3.12 python "$ADAPTER/test_concurrency.py"
uv run --python 3.12 python "$ADAPTER/test_http_reliability.py"
uv run --python 3.12 python "$ADAPTER/http_load.py" --issues 1000 --mixes read,write,95/5,80/20 --concurrency 1 --seconds 5 --json /tmp/da-http.json
uv run --python 3.12 python "$ADAPTER/ablation.py" --json /tmp/da-ablation.json
uv run --python 3.12 python "$ADAPTER/concurrency_diagnosis.py" --issues 1000 --concurrency 8,32,64 --seconds 2 --json /tmp/da-concurrency.json
```

The independent engine benchmarks in `bench/` and older DoubleAgent artifacts are historical, not measurements of this adapter revision.

## Independent local multi-run stress

`bench/doubleagent_live_stress_local.json` records a fresh test of the pinned upstream service on Linux x86-64, Python 3.13.5. Same configuration for both columns (backlog 256), 16 independent runs, 8 workers per run, 9 writes per worker. The 1,152 attempted writes include 384 intentional post-mutation failures; successful writes are verified with fresh GETs and final paginated state. All 32 stale-token requests after reset/reseed were rejected. No cross-run leaks observed. Worker phase: 15.294s stock, 10.405s adapter; excludes seed, final verification and cleanup. This is a single correctness stress run, not a statistically robust throughput benchmark.

```bash
uv run --python 3.12 python "$ADAPTER/live_stress.py" --runs 16 --workers 8 --rounds 9
```

Latest code verification: [CI run 49166516433](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49166516433), commit `e5dcaa2ee1d8fcca40d3d724db6d2782413e4ab4`; integration and Node jobs passed. The tables above retain the original benchmark run rather than mixing measurements from different runs.
