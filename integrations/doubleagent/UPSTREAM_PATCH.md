# Upstream patch proposal

A reviewable change set for `islo-labs/doubleagent`, split so each part can be accepted or rejected
independently. No pull request has been opened and no upstream file has been modified.

Pinned against `c507d72b3ad07a1ac53881c129f16397108731b7`. Verified against remote `main` on
2026-12-14: identical, so nothing here is already fixed upstream.

## Files in this directory

| File | Role |
|---|---|
| `readonly_routes.py` | Generated allowlist of verified read-only routes |
| `service.py` | The three changes, each independently switchable |
| `audit_routes.py` | Produces the route safety table (`audit_routes.json`) |
| `test_safety.py` | 37 correctness checks, including mutation tests |
| `ablation.py` | Per-change attribution (`ablation.json`) |
| `http_load.py` | End-to-end HTTP load test (`bench/doubleagent_http.json`) |
| `SAFETY.md` | The audit argument and residual risks |

## Proposed commits

### 1. `feat(github): skip the transaction snapshot for read-only routes`

- **Where:** `doubleagent_sdk/core.py` — one hook, plus `doubleagent/github/service.py`.
- **Change:** let a service declare a request read-only; `Store.dispatch` then skips
  `snapshot`/`restore` for that request, keeping the `Gap`/`BadRequest` mapping, `ok()` check,
  response rewrite and JSON serialisation probe exactly as they are today.
- **Suggested shape:** `Service.is_read_only(run, request) -> bool`, defaulting to `False`. The
  GitHub service overrides it with the route allowlist.
- **Why a hook rather than a hard-coded rule:** the safety property is per-service, not per-SDK.
  Only the service knows which of its handlers can mutate.
- **Behaviour change:** none for any request the service does not declare read-only.
- **Cost:** ~60 lines including the allowlist.

### 2. `perf(github): clone the world without copy.deepcopy`

- **Where:** `doubleagent/github/service.py::GitHub.snapshot`.
- **Change:** replace `copy.deepcopy(state.world)` with a recursive clone specialised for the
  JSON-shaped trees the world already is, falling back to `deepcopy` for anything else.
- **Behaviour change:** byte-identical restore points; verified by value equality against
  `copy.deepcopy` over the real fixture and by a 60-operation differential.
- **Caveat to review:** `deepcopy` preserves shared references *within* one graph; the clone does
  not. This is safe because the snapshot is only ever assigned back wholesale. If maintainers would
  rather not reason about aliasing, this commit can be dropped — the read win mostly comes from
  commit 1 (ablation: 14.10 → 2.02 ms read, 12.34 ms with clone alone).

### 3. `perf(github): capture git refs only for ref-moving requests`

- **Where:** `doubleagent/github/service.py::GitHub.snapshot`.
- **Change:** capture refs only when the request can move one (`receive-pack`), instead of on every
  request.
- **Why safe:** refs are only mutated by pushes; `restore_refs` is a no-op when refs are unchanged.
- **Ablation:** read 14.10 → 5.08 ms on its own; combined with the others, 1.99 → 1.78 ms write.
- **Reviewability:** smallest of the three; can land first.

### 4. `test(github): route read-only safety + rollback regression suite`

- `audit_routes.py` as a maintained check that every registered GET route is either allowlisted or
  explicitly declared mutating. It fails when a new GET route is added without a decision.
- `test_safety.py` as pytest-compatible checks for rollback at each failure point, clone fidelity,
  isolation, and mutation tests that prove the suite can fail.

## Evidence

- Route audit: 76 GET routes, 45 allowlisted from 2xx-verified evidence, **0** world or ref
  mutations, **0** misclassifications, **0** loose-object writers in the fixture.
- Correctness: 37/37 checks pass, including "adapter rolls back where a mutant leaks".
- End-to-end HTTP at 1 client, 0 errors: read 65.1 → 517.3 req/s (7.95×), write 62.4 → 218.0 req/s
  (3.49×).
- Ablation separates the three changes so a reviewer can accept them one at a time.

## What this patch does not do

- It does not parallelise anything. `run.lock` stays exactly as it is.
- It does not make reads constant-time; the snapshot removal is O(world) work removed, not a change
  in asymptotic behaviour of the handler.
- It does not fix loose-object accumulation on read paths (`merge-tree --write-tree`,
  `commit-tree`), which is pre-existing.
- It does not touch seed cost, which dominates alternative exploration (147 → 141 ms, no claim).

## Checks before submission

| Check | Status |
|---|---|
| Pinned to a specific commit | ✅ `c507d72` |
| Upstream `main` re-checked for an existing fix | ✅ identical, no fix present |
| Full test suite re-run after each change | ✅ 37/37 |
| Benchmark and audit artifacts retained | ✅ `audit_routes.json`, `audit_manifest.json`, `ablation.json`, `bench/doubleagent_http.json`, `bench/doubleagent_concurrency*.json` |
| Regression tests can actually fail | ✅ mutation checks M1–M3 |
| Allowlist tied to audited source | ✅ `audit_manifest.json` + `revision_verified()` |
| Credentials removed | ✅ control token is injected by the harness; none committed |
| License compatibility | ✅ **MIT**, with caveats. Upstream `README.md` states `## License` → `MIT`; `crates/core/Cargo.toml` and `crates/cli/Cargo.toml` declare `license = "MIT"`. There is **no standalone `LICENSE` file**, the Python packages carry **no `license` field**, and the tree contains **no copyright holder line** — so there is no notice to reproduce. Since this patch would be contributed *into* their MIT repository, it would be covered by those terms. No upstream source is copied or redistributed by this work. |
| Upstream contact / PR opened | ❌ out of scope this iteration; no outreach performed |

## Separately authored vs upstream

Everything in this directory is independently written. No upstream file is copied or patched in
place: the adapter subclasses `GitHub`, `Store` and `Server` from the installed packages. Upstream
source is read, not redistributed — so the patch below is a description of intended changes, not a
bundled diff of DoubleAgent code.

## Additional finding for upstream (not part of this patch)

`doubleagent_sdk/server.py` sets neither `request_queue_size` nor `Handler.protocol_version`:

- listen backlog defaults to **5**, so concurrent connects are reset above ~8 clients;
- protocol defaults to **HTTP/1.0**, so `Connection: close` and one TCP connection per request.

Raising `request_queue_size` to 256 took connection errors from 55–98 % to **0.0 %** at c=8/32/64
with no other change. Evidence: `bench/doubleagent_concurrency_diagnosis.json`. This is unrelated to
the snapshot optimisation and is reported for their consideration.

