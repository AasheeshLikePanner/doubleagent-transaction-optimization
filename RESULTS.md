# Results

The safety-corrected DoubleAgent adapter is evaluated independently of the Node engine.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 78.9 | 257.4 | 3.26× | 13.65 → 5.23 ms |
| Writes | 105.3 | 153.4 | 1.46× | 9.05 → 6.15 ms |
| 95/5 read/write | 70.9 | 173.6 | 2.45× | 13.82 → 5.52 ms |
| 80/20 read/write | 74.4 | 175.1 | 2.35× | 13.80 → 5.37 ms |

Source: [Linux CI run 49161538888](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49161538888). All single-client cells observed zero errors. See BENCHMARKS.md for methodology, ablation, diagnostic concurrency and raw artifacts.

## Verification

51 integration checks, 46 Node tests and 100,000 engine differential trials passed. The integration tests exercise upstream REST ref creation/deletion with response-stage failure and independent physical-ref comparison, rollback, classification, clone fidelity, isolation and response comparison.

## What was rejected

The old broad method/query classification and selective Git ref capture were unsound. The older headline numbers (226×, 7.95×, 3.49× and 33×) are retracted as claims about the current implementation. The four-route fast path and full Git ref rollback are the intended behavior now.

The earlier proposal to use the Node engine for DoubleAgent branching was not adopted; upstream mutates its world in place. The isolated execution engine remains an independent experiment.

## Remaining limits

The per-run lock, seed cost, upstream loose Git object handling and full snapshot cost on non-reviewed routes remain. The current evidence is short, local synthetic-fixture traffic; exhaustive handler-input fuzzing and production measurements are not claimed.

Previous experimental results are available [in Git history](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/tree/640f1f3c1aa765ab2ae091458acd7543bba8bcb4).
