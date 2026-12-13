# DoubleAgent transaction optimization

DoubleAgent's GitHub fake takes a rollback snapshot before every request. That means copying the entire world and running `git for-each-ref` for each Git-backed repo, even for a request that only reads an issue.

This adapter skips that work for four reviewed GET routes and uses a cheaper world copy for ordinary JSON trees. It keeps DoubleAgent's own transaction dispatch, run lock and rollback logic.

## Results

Real HTTP requests against upstream `c507d72`, with 1,000 added issues in a Git-backed world. Five-second runs, one client, Linux x86-64, no observed errors.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 92.8 | 328.8 | 3.54× | 11.62 → 4.07 ms |
| Writes | 121.5 | 195.1 | 1.61× | 7.97 → 4.81 ms |
| 95/5 read/write | 81.5 | 226.3 | 2.78× | 12.04 → 4.17 ms |
| 80/20 read/write | 91.3 | 225.0 | 2.46× | 11.13 → 4.08 ms |

At 64 clients sharing one run, throughput went from 86.7 to 232.1 reads/sec with backlog 256 on both servers. The run lock is unchanged.

[Raw results](bench/doubleagent_http.json) · [Benchmarks](BENCHMARKS.md) · [CI run](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493)

## How it works

```text
request -> stock dispatch -> snapshot -> handler -> response
                               |
                               +-- reviewed GET: no snapshot
                               +-- other requests: world copy + all Git refs
```

The snapshot policy belongs to one request, not a shared flag on the service. It is cleared even when dispatch fails. Only repository metadata, issue lists, individual issues and label lists can skip snapshots. Unknown routes, other HTTP methods and upstream source mismatches keep the full snapshot.

The clone falls back to `deepcopy` for shared containers, cycles and non-JSON objects.

## Testing

Tests run against the real upstream package and HTTP server, not a substitute implementation.

- Failed Git ref creation and deletion restore physical refs and world state.
- Eight HTTP workers commit 32 writes and reject 16 injected failures without leaking state into a sibling run.
- Delayed read responses, lost responses after commit, reset races and stale tokens match stock behavior.
- 51 integration checks, five concurrency tests and the live HTTP reliability suite pass.

A lost response does not undo a committed write. Retrying a POST may duplicate it, just as in stock DoubleAgent. This is not an exactly-once protocol.

[Live HTTP test](integrations/doubleagent/test_http_reliability.py) · [Safety notes](integrations/doubleagent/SAFETY.md)

## Run locally

```bash
git clone https://github.com/islo-labs/doubleagent.git
git -C doubleagent checkout c507d72b3ad07a1ac53881c129f16397108731b7
git clone https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization.git
ADAPTER="$(pwd)/doubleagent-transaction-optimization/integrations/doubleagent"
cd doubleagent/services/github
uv run --python 3.12 python "$ADAPTER/test_http_reliability.py"
uv run --python 3.12 python "$ADAPTER/http_load.py" --issues 1000 --mixes read,write,95/5,80/20 --concurrency 1 --seconds 5
```

More reproduction commands and raw artifacts are in [BENCHMARKS.md](BENCHMARKS.md). The independent Node engine in `src/` is separate and not needed for this optimization.

MIT for the original code here. No upstream code is vendored; see [third-party notices](THIRD_PARTY_NOTICES.md).
