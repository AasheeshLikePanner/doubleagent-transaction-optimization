# Faster DoubleAgent

DoubleAgent creates simulated GitHub environments where AI agents can work without touching real repositories.
Before every request, it saves a copy of the environment so failed operations can be undone.
I removed unnecessary copying for four read-only operations and made copying faster for other requests.
The existing transaction, locking and rollback logic stays intact.

## Results

Real HTTP requests against DoubleAgent `c507d72` on Linux, with 1,000 added issues, one client and five-second runs. No observed errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

At 64 concurrent clients, read throughput increased from 86.7 to 232.1 requests/sec (2.68×), with the same server settings.

## How it works

```text
Before: request -> copy environment -> execute
After:  request -> reviewed read? -> skip copy -> execute
                                no -> copy -> execute
```

Only four reviewed read routes skip the snapshot. Other requests retain rollback protection, including Git references. Unrecognized routes and unverified upstream versions fall back to the original behavior.

## Reliability

Tested both implementations against the actual HTTP server with 128 clients across 16 isolated environments. Per implementation:

- 1,152 write attempts: 768 committed, 384 injected failures rolled back.
- 32 stale-token requests rejected; no observed cross-environment leaks.
- Worker phase: 15.294s → 10.405s (excludes setup and cleanup).

Also tested delayed responses, lost replies after commit, Git reference rollback and resets during active requests. Environment setup, per-run locking and retry semantics remain unchanged.

[Design](DESIGN.md) · [Benchmarks and raw data](BENCHMARKS.md) · [Safety](integrations/doubleagent/SAFETY.md) · [Passing CI](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49166516433)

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
