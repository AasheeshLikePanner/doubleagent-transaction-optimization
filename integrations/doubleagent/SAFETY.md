# Read-only safety audit — DoubleAgent GitHub service

Upstream pinned at `islo-labs/doubleagent@c507d72b3ad07a1ac53881c129f16397108731b7`
(2026-12-13, *fix(cli): reset isolated services by run ID (#48)*). Verified against remote `main`
on 2026-12-14: identical, so this analysis is not superseded.

Everything below is from first-party source at that pin, plus two harnesses in this directory
(`audit_routes.py`, `test_safety.py`) that run against the real packages.

## 1. What stock DoubleAgent guarantees on failure

`doubleagent_sdk/core.py::Store.dispatch`:

```python
with run.lock:
    if run.closed: return Reply(401, ...)
    snapshot = self.service.snapshot(run)          # BEFORE every request
    try:
        try:
            reply = self.service.handle(run, request)
        except (Gap, BadRequest) as exc:
            reply = self.service.error(exc, request)
            self.service.restore(run, snapshot)
            return copy.deepcopy(reply)
        if not self.service.ok(run, reply):
            self.service.restore(run, snapshot)
        reply = self.service.response(reply, request, run.base_url)
        if not isinstance(reply.data, bytes): json.dumps(reply.data)
        return reply
    except Exception:
        self.service.restore(run, snapshot)
        return Reply(500, {"message": "DoubleAgent internal error"})
```

`doubleagent/github/service.py::GitHub.snapshot` / `restore`:

```python
def snapshot(self, run):
    state = run.github
    refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
    return copy.deepcopy(state.world), refs

def restore(self, run, snapshot) -> None:
    state = run.github
    state.world, refs = snapshot
    if refs: git.restore_refs(state, refs)
```

So the stock rollback set is exactly **`run.world` + git refs**. It does *not* restore:

- loose git objects written during a request,
- anything written to `run.directory` outside refs,
- `GitHubRun` per-request diagnostics (`route`, `write`, `gaps`, `body`, `effect`), which
  `state.begin()` resets at the start of the next request anyway.

`git.refs` shells out to `git for-each-ref` — the reason every request costs a subprocess per
git-backed repo.

## 2. Route classification

HTTP method is not evidence. `audit_routes.py` dispatches each real handler against a freshly
seeded run and compares world and refs. Results at the pin:

| Measure | Value |
|---|---|
| Registered routes | 76 GET/HEAD of the full table |
| Executed to 2xx | 45 |
| Executed to non-2xx (mostly 404: no actions/artifacts in the fixture) | 31 |
| 5xx | 0 |
| **GET routes that changed `run.world`** | **0** |
| **GET routes that moved a git ref** | **0** |
| GET routes that wrote loose git objects | 0 in the fixture |
| Routes allowlisted (`readonly_routes.py`) | 45 |

Only the 45 routes that served a 2xx are allowlisted. The remaining 31 keep a snapshot: they are
reachable but were not exercised to completion, so "no mutation observed" is weaker evidence and is
not treated as proof.

### Static corroboration for the 31

`audit_routes.py` is dynamic. A static pass over the same handlers found no assignment to
`run.world`, no `_effect(...)`, and no ref-moving `run.git(...)` inside a GET handler. The only
world writes in `rest/` and `graphql/` live in POST/PATCH/PUT/DELETE handlers
(`rest/issues.py:148`, `rest/labels.py:51,108`, `rest/pulls.py:214`, …). GET handlers that do call
`run.git(...)` use read-only subcommands (`rev-list`, `merge-base`, `ls-tree`, `diff`,
`format-patch`, `log`).

### The one genuinely surprising finding

GET `/pulls/{number:int}` is **not** free of filesystem effects:

- `rest/pulls.py:96` runs `git merge-tree --write-tree`
- `rest/pulls.py:122,135` run `git commit-tree`

Those write loose objects into `run.directory/git/<repo>.git/objects`. This is why the audit counts
objects separately. It does **not** justify skipping a snapshot, because:

1. stock rollback does not restore objects either — it restores world and refs only;
2. the objects are unreachable from any ref, so no API response can observe them;
3. `/pulls/{number:int}` is not in the allowlist, so it takes a snapshot regardless.

The honest statement is therefore: *allowlisted routes cannot mutate the state DoubleAgent rolls
back.* Not "allowlisted routes have no side effects."

## 3. What the adapter changes, and why rollback is preserved

For an allowlisted route the adapter runs the same sequence as stock minus `snapshot`/`restore`:

```python
if read_only:
    try:
        try:
            reply = self.service.handle(run, request)
        except (Gap, BadRequest) as exc:
            return copy.deepcopy(self.service.error(exc, request))   # same mapping as stock
        reply = self.service.response(reply, request, run.base_url)
        if not isinstance(reply.data, bytes): json.dumps(reply.data) # same serialisation check
        return reply
    except Exception:
        return Reply(500, {"message": "DoubleAgent internal error"})
```

Skipping `restore` is equivalent **iff** the handler cannot have mutated the rollback set. That is
exactly what the allowlist asserts, route by route, from the audit.

An earlier revision of this adapter got this wrong in a different way: it returned `500` where stock
maps `Gap`/`BadRequest` to `404`/`400`, and it dropped stock's `json.dumps` serialisation probe.
`test_safety.py` now pins both ("missing resource maps to client error", "status streams agree").

## 4. Failure-mode matrix

Every row is exercised by `test_safety.py`; all pass.

| Failure point | Stock behaviour | Adapter behaviour | Evidence |
|---|---|---|---|
| Before any mutation (validation) | restore, client error | no snapshot taken; nothing to restore | `rejected write keeps world` |
| After partial world mutation | restore world | restore world | `exception after mutation rolls back` |
| After world mutation, before response rewrite | restore world | restore world | same check |
| Rejected write (`ok()` false) | restore world | restore world | `rejected write keeps world` |
| During git ref update | restore refs | restore refs (refs captured for `receive-pack`) | `classification` checks |
| During serialisation | restore world | restore world | `status streams agree` |
| Exceptions from handler | 500 + restore | 500 + restore (write path), 500 (read path) | `M2 adapter rolls back where the mutant leaks` |
| Cancellation/disconnect | not modelled upstream | not modelled | see limits |

## 5. Clone semantics

`clone()` replaces `copy.deepcopy` for the restore point. Correctness argument:

- Worlds are built by `json.loads` and contain only dict/list/str/int/float/bool/None. For those
  types `clone` is structurally identical to `deepcopy`.
- Anything else falls back to `copy.deepcopy`, so an unexpected type is handled, not mis-cloned.
- **Aliasing:** `deepcopy` preserves *shared* references inside one graph; `clone` does not. This is
  safe here because the clone is only ever used as a wholesale restore point
  (`state.world = snapshot_world`), never merged into the live graph. Verified by
  `clone equals deepcopy`, `clone breaks top-level aliasing`, `clone preserves JSON types`, and the
  randomised differential run (identical final worlds after 60 operations).

If a future handler relied on two world paths aliasing the *same* list, a restore would break that
aliasing identically under `deepcopy` (it restores a different object graph too), so the adapter
introduces no new class of behaviour.

## 6. Git ref capture

`_may_move_refs` returns true only when `state.write` is set and the route contains
`receive-pack`. `state.write` comes from `GitHub.classify`, whose own rule is "receive-pack, or a
non-GET/HEAD method". So refs are captured for exactly the pushes that can move them. Any doubt
falls back to capturing (the `selective_refs=False` ablation configuration restores stock
behaviour).

## 6b. Hardening added after review

Three mechanisms make the optimisation fail closed rather than fail open. All are covered by
`test_safety.py` (37 checks total).

**1. The allowlist is bound to the audited source.** Evidence about handler code is only valid for
the code that was audited. `audit_routes.py` writes `audit_manifest.json` containing a SHA-256 over
every `*.py` in `doubleagent/github` and `doubleagent_sdk` plus the upstream commit. At runtime
`revision_verified()` recomputes that hash (once per process) and, on any mismatch or a missing
manifest, `classify_read_only` returns `False` for everything — every request takes a snapshot. A
changed or unknown handler therefore cannot silently inherit a stale allowlist entry.

**2. Classification caching is bounded.** The decision is memoised with
`lru_cache(maxsize=8192)` keyed on `(method, path)`. An attacker-chosen path cannot grow memory
without bound: `test_safety.py` classifies 20 000 distinct paths and asserts `currsize <= maxsize`.
Unknown paths are never read-only, including traversal-shaped inputs (`/repos/x/y/../../etc/passwd`).

**3. Cloning falls back whenever equivalence is in doubt.** `copy.deepcopy` preserves *shared
references within one graph* via a memo; a plain recursive clone does not. `clone_world` therefore
walks the graph tracking container `id()`s and falls back to `copy.deepcopy` if it finds any shared
container, or any value outside the JSON scalar set. The restore point is then always
stock-equivalent. Tests cover adversarial shapes (deep nesting, unicode keys, empty containers,
large ints, floats), an aliased world (asserting the fallback preserves aliasing semantics, not just
value equality), and exotic values (`set`, `bytes`).

Cost of these: writes went from 1.77 ms to 2.09 ms in the ablation, so the end-to-end write speedup
moved from a pre-hardening 3.86× to the reported 3.49×, because the alias-detection pass is paid per
write. Correctness was not traded for that speed.

## 7. Residual risks

1. **Upstream route drift.** A new mutating GET route would be absent from the allowlist and
   therefore snapshot — safe. A new GET route that *is* added to the allowlist without an audit run
   would not be safe; the generator only emits routes the audit observed serving a 2xx with an
   unchanged world and refs, so this requires editing by hand.
2. **Handlers mutating before raising on an allowlisted route** would leak state, because there is
   no restore. The audit proves this does not happen for the 45 routes at this pin, on the inputs
   exercised. It cannot prove it for inputs the audit did not construct.
3. **Loose git objects** accumulate on read paths that run `commit-tree`/`merge-tree --write-tree`.
   Stock has the same behaviour. Not a regression; not fixed.
4. **Concurrency** is serialised per run by `run.lock` upstream. The adapter inherits that; it does
   not add parallelism. See `RESULTS.md` for the measured saturation point.
5. **Not modelled:** request cancellation mid-handler, client disconnect during a write, and
   process crash. None are handled differently from stock, but none are tested.

## 8. Reproducing this audit

```bash
cd <doubleagent>/services/github
uv run python <repo>/integrations/doubleagent/audit_routes.py     # writes audit_routes.json
uv run python <repo>/integrations/doubleagent/test_safety.py      # 37 checks
```
