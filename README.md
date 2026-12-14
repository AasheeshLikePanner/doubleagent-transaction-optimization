# DoubleAgent transaction optimization

DoubleAgent's GitHub fake copies its world state and captures Git refs before every request.
That work is unnecessary for four reviewed read-only routes.
I skip those snapshots and use a cheaper copy for ordinary JSON trees on other requests.
The adapter keeps the existing transaction, run lock and rollback behavior.

## Request path

```text
Stock:   lock -> copy world + capture refs -> handler -> commit / rollback
Adapter: lock -> reviewed read? skip : snapshot -> handler -> commit / rollback
```

Unknown routes and unverified upstream code retain stock snapshots. See [design](DESIGN.md) for the decisions.

## Results

Real HTTP against DoubleAgent `c507d72` on Linux, 1,000 added issues, one client, five-second runs. No observed errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

At 64 clients sharing one run: 86.7 → 232.1 reads/sec (same backlog, 256).

**128 clients, 16 isolated runs:** 1,152 attempted writes per implementation, 768 committed, 384 injected failures rolled back, 32 stale-token requests rejected, no observed cross-run leaks. Worker phase: 15.294s → 10.405s.

The tests also cover late replies, lost responses after commit, Git ref rollback and reset races. Per-run locking and seed cost remain unchanged.

[Benchmarks and raw data](BENCHMARKS.md) · [Safety](integrations/doubleagent/SAFETY.md) · [Passing CI](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49166516433)

## Reproduce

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

The Node engine is a separate experiment, not a dependency of this adapter. [License and upstream attribution](THIRD_PARTY_NOTICES.md).
