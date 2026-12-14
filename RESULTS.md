# Results

Linux CI against pinned DoubleAgent `c507d72`, 1,000 added issues, one client, five seconds per cell. No observed errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

At 64 clients on a single run with identical backlog 256: 86.7 → 232.1 reads/sec.

Independent local stress: 128 clients, 16 runs, 1,152 write attempts per implementation, 768 commits, 384 intentional rollbacks, 32 stale-token rejections, no observed cross-run leaks. Worker phase: 15.294s → 10.405s.

[Raw HTTP data](bench/doubleagent_http.json) · [Stress data](bench/doubleagent_live_stress_local.json) · [Benchmark CI](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493) · [Latest code CI](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49166516433)

Limitations: short benchmark runs, four optimized routes, unchanged seeding and run-lock costs, no exhaustive input fuzzing or production measurements. The independent Node engine did not produce these results.
