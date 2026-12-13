# RESULTS

Two independent pieces of work live in this repository:

- **A. DoubleAgent transaction-snapshot optimisation** (`integrations/doubleagent/`) — the
  contribution. Measured against DoubleAgent's own packages at `c507d72`.
- **B. A persistent-state execution engine** (`src/`) — separate work, **not** the source of any
  DoubleAgent number. Reported separately in §7.

Every number below is traceable to a file in `bench/` or `integrations/doubleagent/`. Nothing is
extrapolated.

---

# A. DoubleAgent integration

Upstream pinned at `islo-labs/doubleagent@c507d72b3ad07a1ac53881c129f16397108731b7`
(2026-12-13, *fix(cli): reset isolated services by run ID (#48)*). Re-checked against remote `main`
on 2026-12-14: identical, so the inefficiency is not already fixed upstream.

## A.0 The retraction, stated plainly

An earlier revision of this work reported **226×** on reads. It was **wrong**, and the reason
matters more than the number:

- That figure came from classifying requests by **HTTP method** — "all GET is read-only."
- HTTP method describes the request; rollback safety is a property of the **handler**. GET handlers
  in this service run `git` subprocesses, and some of those write.
- No audit backed the rule, so the retracted 226× measured a rule that was never established to be safe.

Two further defects inflated it. The un-audited path returned `500` where stock maps
`Gap`/`BadRequest` to 404/400, and it dropped stock's `json.dumps` serialisation probe — so it was
faster partly by doing less work, not just less redundant work. And the classification itself later
cost ~1.9 ms per request (a regex scan of the route table), which the memoisation removed.

**226× is retracted. The authoritative numbers are ~8× on reads and ~3.9× on writes over HTTP.**

## A.1 What the original implementation does

`doubleagent_sdk/core.py::Store.dispatch` snapshots before every request and restores on failure:

```python
snapshot = self.service.snapshot(run)
try:
    ...
except (Gap, BadRequest) as exc:
    self.service.restore(run, snapshot)
```

`doubleagent/github/service.py::GitHub.snapshot`:

```python
refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
return copy.deepcopy(state.world), refs
```

`git.refs` shells out to `git for-each-ref` (`git.py`). So **every** request — including
`GET /repos/{owner}/{repo}/issues` — pays a full deep copy of the world plus one subprocess per
git-backed repository, in order to be able to roll back a request that cannot change anything.

Stock rollback set is exactly **`run.world` + git refs**. It does not restore loose git objects,
other filesystem writes, or `GitHubRun` per-request diagnostics (which `state.begin()` resets).

## A.2 End-to-end HTTP (authoritative performance result)

Real `doubleagent_sdk.server.Server`, real TCP, keep-alive client, 1 000-issue git-backed world,
1 concurrent client, 3 s per cell, **0 errors**.
Artifact: `bench/doubleagent_http.json`.

| Workload | Stock | Adapter | Speedup |
|---|---|---|---|
| Read-only | 65.1 req/s, p50 15.5 ms | **517.3 req/s, p50 2.5 ms** | **7.95×** |
| Write-only | 62.4 req/s, p50 15.9 ms | **218.0 req/s, p50 4.5 ms** | **3.49×** |

These are **complete HTTP requests**, post-hardening (§A.7). Pre-hardening they were 8.06× and
3.86×; alias-safe cloning costs ~0.3 ms per write and the figure was lowered accordingly rather
than quoted from the faster build. They are not the in-process numbers, and must not be quoted as
network latency for any other workload.

## A.3 In-process transaction dispatch (mechanism attribution)

Median of 80 dispatches per cell, real fixture, via `store.dispatch`.
Artifact: `integrations/doubleagent/ablation.json`.

| Config | Read | Write | Read × | Write × |
|---|---|---|---|---|
| stock | 14.33 ms | 13.22 ms | 1.00 | 1.00 |
| + skip reads | 2.04 ms | 4.03 ms | 7.02 | 3.28 |
| + fast clone | 12.89 ms | 2.14 ms | 1.11 | 6.17 |
| + selective refs | 5.17 ms | 4.05 ms | 2.77 | 3.26 |
| **all three** | **2.08 ms** | **2.08 ms** | **6.88** | **6.34** |

Run-to-run variance is ~±2 %; the retained `ablation.json` is the source of truth. The qualitative
split is stable: one change drives reads, one drives writes, none is redundant.

Note the split: in-process read is 6.97× but HTTP read is 7.95×. The HTTP ratio is slightly larger
because the stock path holds `run.lock` for the whole snapshot, so the adapter also shortens lock
hold time. Both figures are real; they measure different layers.

## A.4 Route classification safety

Artifact: `integrations/doubleagent/audit_routes.json` (produced by `audit_routes.py`).

Every registered GET/HEAD route is dispatched against a freshly seeded run whose world was enriched
through the API (label, issue, comment, milestone, release, pull request) so pull-request and
git-data handlers actually execute.

| Measure | Value |
|---|---|
| GET/HEAD route entries registered | 76 |
| Distinct (method, template) pairs | 76 |
| Executed to 2xx | 45 |
| Executed to 5xx | 0 |
| Remaining responses | 404 — absent actions/artifacts in the fixture |
| **Routes that changed `run.world`** | **0** |
| **Routes that moved a git ref** | **0** |
| Routes that wrote loose git objects in the fixture | 0 |
| Allowlisted (2xx-verified only) | **45** |
| Retaining snapshot by design | **31** |

An allowlisted route with no 2xx evidence would appear in `allowlistedWithout2xxEvidence`: empty.
The allowlist and the audit agree exactly (`test_safety.py` asserts this).

**The 31 conservative routes** keep stock snapshot behaviour. "No mutation observed on a 404" is
weaker evidence than a completed handler, so it is not treated as proof.

### Why the allowlist is the fix, not a nicety

`GET /pulls/{n}` is **not** side-effect free: `rest/pulls.py:96` runs `git merge-tree --write-tree`
and `rest/pulls.py:122,135` run `git commit-tree`. Those write loose objects into the run directory.
Stock does not roll them back either. That route is not allowlisted. The defensible claim is
therefore *allowlisted routes cannot mutate the state DoubleAgent rolls back* — **not** that
allowlisted routes have no side effects. `SAFETY.md` §2 carries the full argument.

## A.5 Correctness

`integrations/doubleagent/test_safety.py` — **37/37 pass**, exits non-zero on failure.

| Group | Checks |
|---|---|
| Rollback | rejected write keeps world; successful write commits; exception after mutation rolls back; missing resource → client error; unknown repo → client error |
| Clone fidelity | equals `deepcopy`; distinct object; breaks top-level aliasing; preserves JSON types including float and non-ASCII; falls back for exotic types |
| Isolation | sibling cannot see mutation; checkpoint unchanged; reset invalidates token; other run unaffected |
| Differential | 60-operation randomised stream: status streams agree, final worlds agree |
| Classification | GET collection RO; POST collection write; unknown path write; upload-pack RO; receive-pack write; unknown git service write |
| Mutation | no-rollback mutant is detectable; adapter rolls back where the mutant leaks; isolation check is meaningful |

The mutation group exists because a suite that cannot fail proves nothing. The mutant omits rollback
and is shown to leak state; the adapter is shown not to.

## A.6 Concurrency: root cause found, and it is upstream

Artifacts: `bench/doubleagent_concurrency.json`, `bench/doubleagent_concurrency_diagnosis.json`.

Two upstream server defaults cap concurrency, both visible in `doubleagent_sdk/server.py` and
confirmed at runtime:

- `Server(ThreadingHTTPServer)` never sets `request_queue_size`, so the listen backlog is
  socketserver's default **5**.
- `Handler` never sets `protocol_version`, so it is **HTTP/1.0** and every response carries
  `Connection: close` — no persistent connections are possible.

Under upstream defaults, errors are entirely connect-time resets (`ConnectionResetError`,
`BrokenPipeError`) and rise with concurrency in **both** columns: stock 55 % at c=32 and 85 % at
c=64. No 5xx and no handler timeouts occur.

Raising the backlog to 256 — one line, nothing else — takes errors to **0.0 % in every cell**:

| Setup | Stock rps (c=8/32/64) | Adapter rps (c=8/32/64) | Errors |
|---|---|---|---|
| upstream defaults | 106.9 / 106.2 / 103.6 | 3 300 / 827 / 423 | up to 97.7 % |
| backlog 256 | 105.2 / 105.1 / 102.3 | **3 490 / 3 517 / 3 485** | **0.0 %** |
| backlog 256 + HTTP/1.1 | 104.0 / 103.6 / 103.4 | 3 500 / 3 518 / 3 496 | 0.0 % |

Two conclusions:

1. **The concurrency ceiling is a one-line upstream configuration default**, not the adapter and not
   the load generator. It is reported as a finding for Islo, not fixed here.
2. With the ceiling lifted, throughput is flat in concurrency for both columns (stock ≈105 req/s,
   adapter ≈3 490 req/s at both c=8 and c=64). That is the signature of `run.lock` serialisation.
   The adapter does not add parallelism; it shortens the lock's critical section by **~33×** under
   saturation. The remaining ceiling is upstream per-run serialisation.

Quoted as performance (§A.2) are the c=1, zero-error numbers only. Concurrency figures are labelled
as a diagnostic configuration and are never presented as shipped behaviour.


---

# B. Persistent-state execution engine (separate work)

`src/`, `test/`, `bench/` implement a Node engine for reusing verified execution prefixes in
stateful workflows. **It produced none of the DoubleAgent numbers in §A** and is not needed to
reproduce them.

## B.1 Results

Artifact: `bench/realistic.json`. Real loopback HTTP service, 24-step workflow, 60 alternatives.

| Reusable prefix | Full p50 | Reuse p50 | Speedup | Adaptive chose reuse | Regret |
|---|---|---|---|---|---|
| 0 % | 7.058 ms | 7.271 ms | **0.97×** | 0 % | 0.010 |
| 25 % | 6.512 ms | 5.425 ms | 1.19× | 100 % | −0.005 |
| 50 % | 6.566 ms | 3.763 ms | 1.75× | 100 % | 0.023 |
| 75 % | 6.344 ms | 2.380 ms | 2.67× | 100 % | −0.016 |
| 96 % | 6.108 ms | 1.362 ms | 4.48× | 100 % | −0.012 |
| 100 % | 6.025 ms | 0.506 ms | **11.89×** | 100 % | 0.032 |

Crossover sits between 0 % and 25 % reusable prefix. Worst regret 3.2 %. At 0 % reuse the engine is
3 % *slower* and the planner correctly declines it — that row is kept deliberately.

The engine loses on microsecond in-process steps (0.52×–0.59×). That is inherent: replaying a step
costs more than a 20 ns lookup, and the planner declines reuse there rather than pretending.

## B.2 Store and scale

Artifact: `bench/scale.json`.

| Records | Bulk build | Bytes/rec | RSS | `get` p50 / p99 | `scan` 1 000 rows |
|---|---|---|---|---|---|
| 10 000 | 0.6 ms | 367 | 79.9 MB | 0 µs / 1 µs | 2 µs |
| 100 000 | 15.7 ms | 181.5 | 177.3 MB | 1 µs / 2 µs | 3 µs |
| 1 000 000 | 25.4 ms | 89.2 | 499.8 MB | 1 µs / 6 µs | 4 µs |

Branch creation is O(1) in snapshots held (0.167 µs, flat — a regression test pins this). Against
`structuredClone` of the whole world: 51.76 ms per branch at 10⁵ records, i.e. ~19 branches/s vs
structural branching.

Dependency edges: 2 002 000 edges, cold plan 40.66 ms (builds the index), warm plan p50 **5 µs**.

Concurrency: 512 branches at 16/64/128 in flight, peak in-flight respected, zero observed
cross-branch contamination, exactly one effect per branch.

## B.3 Verification

- `npm test` — **46 tests pass**
- `npm run test:stress` — **100 000 randomized differential trials, 0 mismatches**
- SQLite (real `node:sqlite`): savepoint restore 0.001 ms vs database file copy 0.117 ms — **188×**.
  Savepoints share one database, so this is *not* an isolated branch and is not presented as one.

---

# Remaining limitations

1. **Concurrency above 1 client is unqualified.** Upstream serialises per run and the stock server
   refuses connections under load. Both effects are upstream; neither is fixed here.
2. **Not constant-time.** Read cost still grows with world size because the handler serialises the
   response. What was removed is a world-sized snapshot.
3. **Writes still copy the world**, more cheaply. Handlers mutate `run.world` in place.
4. **Loose git objects** accumulate from read paths that run `commit-tree`/`merge-tree --write-tree`.
   Pre-existing in stock; not fixed.
5. **Allowlist is a manual maintenance point.** A new GET route loses performance (safe), but adding
   a route to the allowlist without an audit run would be unsafe. `audit_routes.py` regenerates it
   from evidence; `test_safety.py` fails if the two disagree.
6. **License unverified.** No `LICENSE` file and no `license` field found at the pin. Distribution of
   any derivative patch is blocked until this is resolved.
7. **Measured on one machine**, darwin/arm64, Python 3.12 via `uv`, loopback only.
8. No upstream contact, no PR, no publishing, no paid infrastructure.
