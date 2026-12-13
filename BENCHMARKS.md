# Benchmark notes

The current DoubleAgent results were produced by [CI run 49161538888](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49161538888), commit `f7ec4579c1243912a36267754964ebaba180dc51`, upstream `c507d72b3ad07a1ac53881c129f16397108731b7`, Linux x86-64, Python 3.12.16. The JSON files are the values printed by that job. Historical experiments are retained in [the previous commit](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/tree/640f1f3c1aa765ab2ae091458acd7543bba8bcb4); they must not be combined with these results.

## HTTP

`bench/doubleagent_http.json`: five-second closed-loop cells, one client, 1,000 added issues, identical Git-backed fixture. Reads are issue lists and individual issues; writes PATCH an existing issue, not a growing dataset. Both servers use the same workload. A request counts as successful only if its response status and expected payload checks pass. All cells observed zero errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 78.9 | 257.4 | 3.26× | 13.65 → 5.23 ms |
| Writes | 105.3 | 153.4 | 1.46× | 9.05 → 6.15 ms |
| 95/5 read/write | 70.9 | 173.6 | 2.45× | 13.82 → 5.52 ms |
| 80/20 read/write | 74.4 | 175.1 | 2.35× | 13.80 → 5.37 ms |

| Workload | p99 stock (ms) | p99 adapter (ms) |
|---|---:|---:|
| read | 21.316 | 6.273 |
| write | 16.318 | 13.990 |
| 95/5 | 21.634 | 8.320 |
| 80/20 | 21.382 | 12.300 |

These are short single-run samples, not confidence intervals or production guarantees.

## Ablation

`integrations/doubleagent/ablation.json`: median in-process dispatch latency, 80 iterations. Each isolated configuration changes one mechanism from stock; "all" combines both. Selective ref capture has been withdrawn.

| Configuration | Read median (ms) | Write median (ms) |
|---|---:|---:|
| stock | 12.443 | 10.072 |
| skip-reads | 4.724 | 10.279 |
| fast-clone | 9.872 | 7.412 |
| all | 4.788 | 7.585 |

## Concurrent read diagnostic

`bench/doubleagent_concurrency_diagnosis.json`: two-second closed-loop cells against one seeded run per server. Same server settings for each pair. Backlog 256 in the table below; default and HTTP/1.1 cells remain in the raw file.

| Concurrent clients | Stock req/s | Adapter req/s | Ratio |
|---:|---:|---:|---:|
| 8 | 70.1 | 176.8 | 2.52× |
| 32 | 68.4 | 175.6 | 2.57× |
| 64 | 67.4 | 175.4 | 2.60× |

All diagnostic cells observed zero failures. The previous macOS connection-error finding did not reproduce on this Linux runner. No claim of a 33× critical-section reduction is made. The per-run lock is unchanged.

## Reproduction

See README.md. Independent engine benchmarks under bench/ are separate research, not measurements of DoubleAgent. Some older raw JSON files in that directory predate the safety correction and are historical; the three named artifacts above are the current DoubleAgent evidence.
