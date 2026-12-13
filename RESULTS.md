# Results

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

[Linux CI run 49162692493](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493) passed the integration tests, live HTTP suite, benchmarks, all 46 Node tests and 100,000 independent engine differential trials.

The adapter retains stock transaction dispatch and selects a request-local snapshot policy. All non-reviewed operations retain stock Git ref capture. The live reliability suite compares behavior with stock after actual delayed replies, transport loss, concurrent successful and failed mutations and reset races. See BENCHMARKS.md for raw artifacts and conditions.

The previous broad read classification and selective-ref optimization were unsafe and withdrawn; their performance figures are historical. The Node engine is independent and did not produce these results.

Remaining limitations: narrow read route set, existing seed and lock costs, short local benchmark duration, no exhaustive handler-input fuzzing, no new ordering or exactly-once guarantee. The adapter preserves tested stock semantics; these experiments are not a production correctness proof.

A subsequent independent Linux/Python 3.13.5 local run verified all 51 safety checks, five concurrency tests and live HTTP reliability. The multi-run stress test passed on both implementations with 128 clients, 16 isolated runs, 768 committed writes, 384 intentional rollbacks and 32 stale-token rejections per implementation. An oversized-path cache regression was reproduced without the fix, then verified over actual HTTP after the fix. See `bench/doubleagent_live_stress_local.json`.
