# DoubleAgent transaction optimization

An experiment in making DoubleAgent's GitHub simulator spend less time taking rollback snapshots.

I noticed that the SDK takes a snapshot before every request, even when the handler just reads an issue. The GitHub service's snapshot copies the entire world and starts a Git subprocess for each Git-backed repository to enumerate its refs. Most of that work is unrelated to serving a read.

The adapter in this repo skips that snapshot for four reviewed REST GET routes. For everything else, it keeps stock transaction dispatch and full Git ref capture. It can also use a cheaper world clone for ordinary JSON trees.

## Results

Real loopback HTTP against the upstream service at `c507d72`, with 1,000 added issues in a Git-backed fixture. Both columns run the same handlers, use the same request mix and keep the number of issues fixed. Writes update an existing issue rather than growing the world.

| Workload | Stock req/s | Adapter req/s | Throughput | p50 stock → adapter |
|---|---:|---:|---:|---:|
| Reads | 78.9 | 257.4 | 3.26× | 13.65 → 5.23 ms |
| Writes | 105.3 | 153.4 | 1.46× | 9.05 → 6.15 ms |
| 95/5 read/write | 70.9 | 173.6 | 2.45× | 13.82 → 5.52 ms |
| 80/20 read/write | 74.4 | 175.1 | 2.35× | 13.80 → 5.37 ms |

Zero HTTP or transport errors were observed in these single-client runs. Each cell ran for five seconds on a GitHub-hosted Linux x86-64 runner, Python 3.12.16. These are local service measurements, not production agent-evaluation throughput.

[Raw HTTP results](bench/doubleagent_http.json) · [Independent Linux CI run](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49161538888) · [Benchmark methodology](BENCHMARKS.md)

## What changed

```text
Stock:
  request -> run.lock -> copy world + capture refs -> handler -> response

Adapter:
  reviewed GET -> run.lock -> handler -> response
  everything else -> stock transaction -> handler -> response
```

The read path is narrow on purpose: repository metadata, issue listing, individual issues and repository labels. It resolves the actual REST route, checks the audited upstream source fingerprint and rejects alternate hosts, request bodies and Git service queries. Unknown routes and source mismatches fall back to snapshots.

For writes, a specialized clone handles only unaliased trees of ordinary JSON values with string keys. Shared containers, cycles, custom objects and other key types fall back to `copy.deepcopy`. Git refs are always captured for snapshotted requests.

## What the review found

An earlier version tried to infer read-only behavior from the HTTP method or a query parameter. It also selected Git ref snapshots from routing state left by the previous request. Both assumptions were wrong: upstream initializes routing state after taking the snapshot, and REST operations can create or delete refs without a Git push.

I removed selective ref capture and narrowed the read fast path. That reduced the headline speedup, but preserved stock rollback on the paths that matter. The earlier 226×, 7.95×, 3.49× and 33× claims are superseded, not current results.

The regression suite now checks actual Git ref creation and deletion with an injected response failure, world restoration, misleading POST queries, response content, cross-run isolation, clone aliasing and source-version fallback.

- 51/51 integration checks passed against pinned upstream.
- 46/46 tests passed for the independent Node engine.
- 100,000 randomized engine differential trials completed with zero observed mismatches.

These are test results, not a proof for every possible handler input.

## Concurrency

The adapter does not remove DoubleAgent's per-run lock. In the separate same-run read diagnostic, with backlog 256 on both servers:

| Concurrent clients | Stock req/s | Adapter req/s | Ratio |
|---:|---:|---:|---:|
| 8 | 70.1 | 176.8 | 2.52× |
| 32 | 68.4 | 175.6 | 2.57× |
| 64 | 67.4 | 175.4 | 2.60× |

No errors were observed in these short Linux diagnostic cells. The severe backlog-related connection failures observed in an earlier macOS experiment did not reproduce here. Throughput flattens as concurrency rises; the improvement is less work under the lock, not parallel execution within a run. [Raw diagnostic](bench/doubleagent_concurrency_diagnosis.json)

## Run it

Requires Git, Python 3.12 via uv, and the public upstream repository.

```bash
git clone https://github.com/islo-labs/doubleagent.git
git -C doubleagent checkout c507d72b3ad07a1ac53881c129f16397108731b7
git clone https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization.git
ADAPTER="$(pwd)/doubleagent-transaction-optimization/integrations/doubleagent"
cd doubleagent/services/github
uv run --python 3.12 python "$ADAPTER/test_safety.py"
uv run --python 3.12 python "$ADAPTER/http_load.py" --issues 1000 --mixes read,write,95/5,80/20 --concurrency 1 --seconds 5 --json /tmp/da-http.json
uv run --python 3.12 python "$ADAPTER/ablation.py" --json /tmp/da-ablation.json
uv run --python 3.12 python "$ADAPTER/concurrency_diagnosis.py" --issues 1000 --concurrency 8,32,64 --seconds 2 --json /tmp/da-concurrency.json
```

The upstream source is not vendored or modified. The adapter subclasses its installed packages. See [safety notes](integrations/doubleagent/SAFETY.md) for the rollback boundary and [integration proposal](integrations/doubleagent/UPSTREAM_PATCH.md) for the reviewable changes.

## Scope

This is an independent experiment, not an official Islo or DoubleAgent release. It does not eliminate environment seeding, guarantee parallel execution, or change upstream's existing handling of loose Git objects. The separate persistent-state Node engine in `src/` did not produce the DoubleAgent results; see [DESIGN.md](DESIGN.md).

MIT for the original code here; upstream licensing and attribution are described in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
