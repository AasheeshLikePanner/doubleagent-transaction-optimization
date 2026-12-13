# BENCHMARKS

Methodology, raw numbers and reproduction commands for both pieces of work.

Hardware for every measurement: darwin/arm64, 10 CPUs, Node v24.11.1, Python 3.12 (via `uv`),
loopback networking only. Upstream DoubleAgent pinned at `c507d72b3ad07a1ac53881c129f16397108731b7`.

Artifacts (all retained, none edited by hand):

| File | Produced by |
|---|---|
| `bench/doubleagent_http.json` | `integrations/doubleagent/http_load.py` |
| `integrations/doubleagent/ablation.json` | `integrations/doubleagent/ablation.py` |
| `integrations/doubleagent/audit_routes.json` | `integrations/doubleagent/audit_routes.py` |
| `bench/doubleagent.json` | `integrations/doubleagent/bench.py` (in-process, earlier harness) |
| `bench/realistic.json` | `bench/realistic.mjs` |
| `bench/scale.json` | `bench/scale.mjs` |
| `bench/workloads.json` | `bench/workloads.mjs` (earlier sweep; superseded by `realistic.json`) |

---

## 1. DoubleAgent — end-to-end HTTP (authoritative)

```bash
cd <doubleagent>/services/github
uv run python <repo>/integrations/doubleagent/http_load.py \
  --issues 1000 --mixes read,write --concurrency 1 --seconds 3 --json out.json
```

Two real `doubleagent_sdk.server.Server` instances on separate ports, identical fixture, identical
requests, identical isolation. Client uses one keep-alive connection per worker thread.

| Workload | Stock req/s | p50 | Adapter req/s | p50 | Speedup | Errors |
|---|---|---|---|---|---|---|
| read | 65.1 | 15.5 ms | **517.3** | 2.5 ms | **7.95×** | 0 / 0 |
| write | 62.4 | 15.9 ms | **218.0** | 4.5 ms | **3.49×** | 0 / 0 |

World: 1 000 issues, one git-backed repo (`acme/widgets`). 3 s per cell. Post-hardening figures; the
pre-hardening build measured 8.06× / 3.86× and the write figure was lowered rather than quoted from
the faster build.

**These are complete HTTP requests.** They are not internal dispatch timings and must not be quoted
as such.

## 2. DoubleAgent — in-process transaction dispatch

```bash
uv run python <repo>/integrations/doubleagent/ablation.py
```

Median of 80 `store.dispatch` calls per cell, 1 000-issue world, each configuration changing exactly
one thing.

| Config | skip_reads | fast_clone | selective_refs | Read | Write |
|---|---|---|---|---|---|
| stock | – | – | – | 14.33 ms | 13.22 ms |
| skip-reads | ✓ | – | – | 2.04 ms | 4.03 ms |
| fast-clone | – | ✓ | – | 12.89 ms | 2.14 ms |
| selective-refs | – | – | ✓ | 5.17 ms | 4.05 ms |
| all | ✓ | ✓ | ✓ | **2.08 ms** | **2.08 ms** |

| Config | Read × | Write × |
|---|---|---|
| skip-reads | 7.02 | 3.28 |
| fast-clone | 1.11 | 6.17 |
| selective-refs | 2.77 | 3.26 |
| all | **6.88** | **6.34** |

Reading the ablation: skip-reads is the read optimisation (14.33 → 2.04 ms). fast-clone is the write
optimisation (13.22 → 2.14 ms). selective-refs helps both because ref capture was paid on every
write. They are independent; none is redundant. The write column includes the alias-detection pass
that makes `clone_world` stock-equivalent.

These are single-process timings on a shared machine and vary by roughly ±2 % between runs; the
retained `ablation.json` is the source of truth. The qualitative conclusion — one change drives
reads, one drives writes, none is redundant — is stable across runs.

## 3. DoubleAgent — route safety audit

```bash
uv run python <repo>/integrations/doubleagent/audit_routes.py
```

World enriched through the API first (label, issue, comment, milestone, release, pull request → 4
issues, 2 pulls) so pull-request and git-data handlers reach real code.

| Measure | Value |
|---|---|
| GET/HEAD entries registered | 76 |
| Distinct pairs | 76 |
| Executed 2xx | 45 |
| Executed 5xx | 0 |
| World mutated | **0** |
| Refs moved | **0** |
| Loose-object writers (fixture) | 0 |
| Allowlisted | **45** |
| Retaining snapshot | **31** |

Per-route rows, handler names, source file and line are in `audit_routes.json`.

## 4. DoubleAgent — concurrency ceiling, root-caused

Artifacts: `bench/doubleagent_concurrency.json` (probe), `bench/doubleagent_concurrency_diagnosis.json`
(controlled experiment). Harnesses: `concurrency_probe.py`, `concurrency_diagnosis.py`.

### 4.1 What the server actually is (source, `doubleagent_sdk/server.py` at c507d72)

```python
class Server(ThreadingHTTPServer):       # request_queue_size NOT overridden
    daemon_threads = True                # -> socketserver default backlog = 5
class Handler(BaseHTTPRequestHandler):
    server_version = "DoubleAgentSDK/0.1"
    def setup(self):
        super().setup()
        self.connection.settimeout(60)   # protocol_version NOT set -> HTTP/1.0
```

Measured at runtime: `request_queue_size = 5`, `Handler.protocol_version = "HTTP/1.0"`, and every
response carries `Connection: close`.

Consequence 1: **no persistent connections.** An HTTP/1.0 server closes after each response, so a
"keep-alive" client silently reconnects on every request. The earlier harness's keep-alive was an
illusion; `http.client` reconnected transparently. Every request therefore costs a TCP connection.

Consequence 2: **the accept queue holds 5.** A burst of concurrent connects overflows it and the
kernel resets them, which is the `ConnectionResetError` in the data below.

### 4.2 Errors by concurrency, upstream defaults

| Concurrency | Stock rps | Stock errors | Adapter rps | Adapter errors |
|---|---|---|---|---|
| 8 | 106.9 | 0.45 % | 3 300.2 | 24.8 % |
| 32 | 106.2 | **55.3 %** | 827.0 | **94.8 %** |
| 64 | 103.6 | **84.5 %** | 422.8 | **97.7 %** |

Failure taxonomy is exclusively connect-time: `ConnectionResetError`, `BrokenPipeError`, `OSError`.
No handler timeouts, no 5xx. The adapter shows *more* errors because it completes requests faster,
so it opens more connections per second into the same 5-deep queue.

### 4.3 Controlled experiment: which change removes the errors?

Three server configurations, identical for both columns, c=8/32/64, 2 s each:

| Setup | Change | Stock rps | Adapter rps | Errors (both) |
|---|---|---|---|---|
| default | none (upstream) | 106.9 / 106.2 / 103.6 | 3 300 / 827 / 423 | up to 97.7 % |
| **backlog** | `request_queue_size = 256` only | 105.2 / 105.1 / 102.3 | **3 490 / 3 517 / 3 485** | **0.0 %** |
| full | backlog + `protocol_version = "HTTP/1.1"` | 104.0 / 103.6 / 103.4 | 3 500 / 3 518 / 3 496 | 0.0 % |

**Every error disappears when the listen backlog alone is raised.** HTTP/1.1 keep-alive adds no
measurable throughput at these sizes, because per-request work dominates. The ceiling is a
one-line upstream server configuration default, not the adapter and not the client.

### 4.4 What remains: the per-run lock

With the backlog fixed, throughput is *flat* in concurrency for both columns:

- stock ≈ 105 req/s at c=8, 32 and 64 — exactly the signature of `run.lock` serialisation
  (a request holding the lock for a 14 ms snapshot caps out near 71–105 req/s).
- adapter ≈ 3 490 req/s, also flat — the same lock, held for a shorter critical section.

So the adapter's gain is not extra parallelism. It is a **~33× shorter critical section** under
saturated same-run concurrency, and the remaining ceiling is upstream per-run serialisation.

### 4.5 Reporting rules adopted

- c=1 numbers are quoted as performance (§1), because they are error-free under upstream defaults.
- Concurrency numbers are quoted **only with the backlog fixed** and labelled as a diagnostic
  configuration, never as shipped behaviour.
- No open-loop generator was built: saturation originates in accept-queue overflow and per-run
  locking, both of which a closed-loop client already exposes. Offered concurrency, achieved
  throughput and error rate are always reported together.


## 5. Engine — realistic HTTP and SQLite

```bash
npm run bench:realistic        # -> bench/realistic.json
```

| Reusable prefix | Full p50 | Reuse p50 | × | Adaptive chose reuse | Regret |
|---|---|---|---|---|---|
| 0 % | 7.058 ms | 7.271 ms | 0.97 | 0 % | 0.010 |
| 25 % | 6.512 ms | 5.425 ms | 1.19 | 100 % | −0.005 |
| 50 % | 6.566 ms | 3.763 ms | 1.75 | 100 % | 0.023 |
| 75 % | 6.344 ms | 2.380 ms | 2.67 | 100 % | −0.016 |
| 96 % | 6.108 ms | 1.362 ms | 4.48 | 100 % | −0.012 |
| 100 % | 6.025 ms | 0.506 ms | 11.89 | 100 % | 0.032 |

Step cost 1.42 ms; reference recording 41.2 ms. Worst regret 3.2 %. Negative regret means adaptive
beat both fixed strategies on that run.

SQLite (`node:sqlite`, WAL): full 24-step transactional workflow p50 0.041 ms; savepoint open +
rollback p50 0.001 ms; database file copy p50 0.117 ms (**188×**). A savepoint shares one database
and is therefore **not** an isolated branch — the comparison is reported to bound what a storage-backed
target would need, not as an equivalent.

## 6. Engine — store, edges, concurrency

```bash
npm run bench                  # --quick supported -> bench/scale.json
```

| Records | Bulk build | Bytes/rec | RSS | `get` p50/p99 | `set` p50/p99 | `scan` 1 k |
|---|---|---|---|---|---|---|
| 10 000 | 0.6 ms | 367 | 79.9 MB | 0/1 µs | 0/1 µs | 2 µs |
| 100 000 | 15.7 ms | 181.5 | 177.3 MB | 1/2 µs | 0/4 µs | 3 µs |
| 1 000 000 | 25.4 ms | 89.2 | 499.8 MB | 1/6 µs | 0/5 µs | 4 µs |

Timer resolution is 1 µs, so sub-microsecond values appear as 0; they are not reported as speedups.

Full-copy baseline: `structuredClone` per branch costs 6.15 ms at 10⁴ records and 51.76 ms at 10⁵
(162.5 and ~19 copies/s). Structural branch creation is 0.167 µs and flat in snapshots held.

| Concurrency | Branches | Peak in flight | Branches/s | Contamination | Effects/branch |
|---|---|---|---|---|---|
| 16 | 512 | 16 | 109 824 | 0 | 1 |
| 64 | 512 | 64 | 83 759 | 0 | 1 |
| 128 | 512 | 128 | 123 087 | 0 | 1 |

Memory per branch from RSS deltas (0–4 KB) is GC-noisy and directional only.

Dependency edges: 2 002 000 across 1 000 scans of 1 000 rows; cold plan 40.66 ms (index build), warm
plan p50 5 µs / p99 7 µs. Warm planning is independent of edge count.

## 7. Integrity notes

- **Warm-up and repetition**: HTTP cells run 3 s after seeding; in-process cells take the median of
  80 dispatches. Percentiles are nearest-rank over all samples.
- **Closed vs open loop**: the client is closed-loop, so a cell cannot exceed its own concurrency and
  saturates by queueing. This is why error rates are reported alongside throughput, and why c=1 is
  the only cell quoted as a performance result.
- **No artificial delays, no sleeps, no weakened baseline.** Both columns execute identical handler
  code on identical fixtures with identical requests.
- **Losing results kept**: 0 % reuse (0.97×), in-process microsecond steps (0.52×–0.59×), and every
  concurrency cell with errors.
- **Retracted**: the earlier 226× read figure, produced by un-audited HTTP-method classification.
  It appears in this repository only with that label.
- **Not measured**: any browser or model step, WAN latency, multi-host coordination, or the hosted
  DoubleAgent product.
