# BranchCheck — DoubleAgent transaction-snapshot optimisation

## The inefficiency

DoubleAgent's SDK takes a transaction snapshot before **every** request and restores it on failure
(`doubleagent_sdk/core.py::Store.dispatch`). For the GitHub service that snapshot is:

```python
# doubleagent/github/service.py
refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
return copy.deepcopy(state.world), refs
```

`git.refs` shells out to `git for-each-ref`. So a plain `GET /repos/{owner}/{repo}/issues` pays a
full deep copy of the world **plus** one `git` subprocess per git-backed repository, in order to be
able to roll back a request that cannot change anything.

## Measured improvement

End-to-end HTTP against their real `doubleagent_sdk.server.Server`, 1 000-issue world, **1 client,
0 errors** (`bench/doubleagent_http.json`):

| Workload | Stock | Adapter | Speedup |
|---|---|---|---|
| Read-only | 65.1 req/s, p50 15.5 ms | **517.3 req/s, p50 2.5 ms** | **7.95×** |
| Write-only | 62.4 req/s, p50 15.9 ms | **218.0 req/s, p50 4.5 ms** | **3.49×** |

In-process transaction dispatch, median of 80 (`integrations/doubleagent/ablation.json`):

| Config | Read | Write |
|---|---|---|
| stock | 14.30 ms | 13.06 ms |
| + skip reads | 2.02 ms | 4.04 ms |
| + fast clone | 12.71 ms | 2.11 ms |
| + selective refs | 5.05 ms | 4.01 ms |
| **all three** | **2.05 ms** | **2.09 ms** |

Each row adds one change to the row above, so the three changes are attributable independently.

## What the fix does

Three independent changes at `Service.snapshot` / `Service.restore` / `Store.dispatch` — hooks the
SDK documents for overrides. No service handler is modified.

| Change | Mechanism |
|---|---|
| Read-only snapshot elimination | Requests resolving to an audited read-only *route* skip the snapshot |
| Specialised world clone | Writes snapshot with a JSON-shaped recursive clone, falling back to `deepcopy` |
| Selective git ref capture | Refs captured only for `git-receive-pack` (pushes) |

## Why it is safe

Full argument in `integrations/doubleagent/SAFETY.md`. In short:

- All 76 registered GET routes were dispatched against freshly seeded runs and checked for changes
  to `run.world` and to git refs: **0 mutated either**.
- The 45 routes that served a 2xx are allowlisted in `readonly_routes.py`, generated from that
  audit. The other 31 keep a snapshot — "no mutation seen on a 404" is weaker evidence.
- An unlisted route takes a snapshot, so upstream drift costs performance, never rollback.
- The allowlist is bound to a SHA-256 of the audited upstream source; a mismatch disables read-only
  skipping entirely.
- `test_safety.py` runs **37 checks**: rollback at each failure point, ref rollback, clone/deepcopy
  equivalence including aliasing and exotic types, sibling isolation, token invalidation, a
  60-operation differential against stock, and mutation tests proving the suite can fail.

Worth naming: GET handlers here are **not** side-effect free. `GET /pulls/{n}` runs
`git merge-tree --write-tree` and `commit-tree`, writing loose objects. Stock does not roll those
back either (it restores world and refs only), and that route is not allowlisted. The honest claim is
*allowlisted routes cannot mutate the state DoubleAgent rolls back* — not that they have no side
effects.

## Concurrency: two separate findings

These are different problems and are not conflated.

**1. Server configuration (upstream, not fixed here).** `doubleagent_sdk/server.py` sets neither
`request_queue_size` (backlog stays at the socketserver default **5**) nor `Handler.protocol_version`
(stays **HTTP/1.0**, so `Connection: close`, one TCP connection per request). Under those defaults
connection resets reach 55 % (stock) and 85 %+ (adapter) at c=32–64. Raising **the backlog alone** to
256 takes errors to **0.0 % at c=8, 32 and 64** with no other change.

**2. Transaction snapshot cost (this work).** With the backlog fixed, throughput is flat in
concurrency for *both* columns — stock ≈105 req/s, adapter ≈**3 490 req/s** at c=8, 32 and 64. That
flatness is `run.lock` serialisation, not a client or network limit. So this change does not add
parallelism; it shortens the lock's critical section ~33× under saturation.

The concurrency figures above are labelled diagnostic: stock and adapter always ran on the *same*
server class with the *same* backlog and protocol, so the comparison is like-for-like.

## Reproduce

```bash
cd <doubleagent>/services/github          # upstream pinned at c507d72

uv run python <repo>/integrations/doubleagent/audit_routes.py   # route safety table
uv run python <repo>/integrations/doubleagent/test_safety.py    # 37 correctness checks
uv run python <repo>/integrations/doubleagent/ablation.py       # per-change attribution
uv run python <repo>/integrations/doubleagent/http_load.py \
    --issues 1000 --mixes read,write --concurrency 1 --seconds 3 --json out.json
uv run python <repo>/integrations/doubleagent/concurrency_diagnosis.py  # backlog finding
```

`python3 integrations/doubleagent/check_docs.py` cross-checks every documented number against the
retained JSON artifacts.

## Limitations

- **No parallelism within a run.** The per-run lock is untouched; the gain is a shorter critical
  section, not concurrent execution.
- **No constant-time read claim.** Read cost still grows with world size because the handler
  serialises the response. What was removed is a world-sized snapshot.
- **Writes still copy the world**, more cheaply, and pay an alias-detection pass to stay
  `deepcopy`-equivalent.
- **Not comprehensively fuzzed.** Route safety rests on an audit of the 76 registered GET routes
  with the inputs the audit constructs, plus a 60-operation differential. It is not a proof, and it
  is not production-proven.
- **Loose git objects** from read paths accumulate, exactly as in stock.
- **License: MIT.** Stated in upstream `README.md` (`## License` → `MIT`) and declared in
  `crates/core/Cargo.toml` and `crates/cli/Cargo.toml`. Caveats: there is no standalone `LICENSE`
  file; the Python packages (`sdk/python/pyproject.toml`, `services/github/pyproject.toml`) carry no
  `license` field, so their terms come from the repository-level statement only; and the tree
  contains **no copyright holder line**, so there is no notice to reproduce. No upstream source is
  copied or redistributed here — the adapter subclasses the installed packages.
- Measured on darwin/arm64, Python 3.12 via `uv`, loopback HTTP only.

## Status

Adapter, audit, tests and benchmarks for review. No pull request opened, no upstream change made, no
outreach performed.

## Licensing

MIT — see `LICENSE`. No upstream source is copied or redistributed: the adapter subclasses the
installed DoubleAgent packages. DoubleAgent is MIT (attributed in `THIRD_PARTY_NOTICES.md`); e2e is
Apache-2.0 and its fixtures are deliberately not vendored.

---

## The rest of the repository

`src/`, `test/`, `bench/` contain a **separate** Node engine for reusing verified execution prefixes
in stateful workflows: **46/46 tests**, 100 000 randomised differential trials with zero observed
mismatches, persistent AVL store to 10⁶ records. **It did not produce the DoubleAgent numbers above**
and is not needed to reproduce them. See `DESIGN.md`, `BENCHMARKS.md`, `GO_NO_GO.md`. e2e was
evaluated and rejected.
