# DoubleAgent transaction optimization

DoubleAgent's GitHub fake copies the entire world and captures Git refs before every request, including reads.
I removed that work for four reviewed GET routes and made the world copy cheaper for ordinary JSON trees.
The adapter uses DoubleAgent's existing transaction, lock and rollback code. Unknown routes and unverified upstream versions retain the stock snapshot.

## Results

Real HTTP on Linux, pinned DoubleAgent `c507d72`, 1,000 added issues, one client, five-second runs. No observed errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

64 clients sharing one run: 86.7 → 232.1 reads/sec with the same backlog (256). The run lock is unchanged.

[Raw benchmark results](bench/doubleagent_http.json) · [Benchmark notes](BENCHMARKS.md) · [CI run](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493)

## Reliability

I ran the same workloads against stock and the adapter over real HTTP. In a separate local stress test, 128 clients across 16 runs attempted 1,152 writes per implementation: 768 committed, 384 injected failures rolled back, 32 stale-token requests rejected, and no observed cross-run leaks. The worker phase took 15.294s stock and 10.405s with the adapter (seed, final verification and cleanup excluded).

The live tests also cover out-of-order replies, lost responses after commit, real Git ref rollback and resets during an active transaction. Oversized request paths fall back to stock snapshots rather than growing the route cache. Retrying a non-idempotent POST can still duplicate a committed operation, as in stock.

[Local stress results](bench/doubleagent_live_stress_local.json) · [Safety boundary](integrations/doubleagent/SAFETY.md)

## Run it

```bash
git clone https://github.com/islo-labs/doubleagent.git
git -C doubleagent checkout c507d72b3ad07a1ac53881c129f16397108731b7
git clone https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization.git
ADAPTER="$(pwd)/doubleagent-transaction-optimization/integrations/doubleagent"
cd doubleagent/services/github
uv run --python 3.12 python "$ADAPTER/test_http_reliability.py"
uv run --python 3.12 python "$ADAPTER/live_stress.py" --runs 16 --workers 8 --rounds 9
uv run --python 3.12 python "$ADAPTER/http_load.py" --issues 1000 --mixes read,write,95/5,80/20 --concurrency 1 --seconds 5
```

The Node engine in `src/` is separate and is not used by this optimization. MIT for original code; [third-party notices](THIRD_PARTY_NOTICES.md).
