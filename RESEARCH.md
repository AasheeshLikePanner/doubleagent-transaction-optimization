# Research history

**Historical research notes.** The broad route classification and selective Git ref capture were superseded by the independent safety review. Current implementation and numbers are in README.md, SAFETY.md and BENCHMARKS.md. Historical performance figures below are not current claims.

# RESEARCH — sound incremental verification of stateful execution alternatives

## Iteration 4, 2026-12-14 — read-only transaction elimination

### The question this pass had to answer

The previous iteration claimed 226× by treating all `GET` as read-only. That rule was never
audited. The question for this pass was narrow: **what evidence justifies skipping a rollback
snapshot, and does the DoubleAgent GitHub service actually meet it?**

### Why HTTP method is not evidence

[RFC 9110 §9.2.1](https://www.rfc-editor.org/rfc/rfc9110.html#name-safe-methods) (verified
accessible, 2026-12-14) defines `GET`, `HEAD`, `OPTIONS` and `TRACE` as safe, but says explicitly:

> This definition of safe methods does not prevent an implementation from including behavior that is
> potentially harmful, that is not entirely read-only, or that causes side effects while invoking a
> safe method.

That sentence is the whole retraction in one citation. "Safe" is a promise about what the *client
requested*, not a guarantee about what the *server did*. A rollback decision needs the latter.

The same section adds a directly relevant constraint:

> When a resource is constructed such that parameters within the target URI have the effect of
> selecting an action, it is the resource owner's responsibility to ensure that the action is
> consistent with the request method semantics.

which is why classification must key on the **resolved route**, not on the verb — and why a query
parameter that selects an action (`?do=delete`) would defeat a verb-only rule.

**Decision: replace verb classification with an audited per-route allowlist, generated from
evidence, failing closed on anything unrecognised.**

### What the audit found

`audit_routes.py` dispatches every registered GET handler against a freshly seeded run and compares
`run.world` and git refs. Results (76 GET routes, 45 executed 2xx, 31 returned 404 on absent
entities):

- **0 routes mutated `run.world`.**
- **0 routes moved a git ref.**
- GET handlers nonetheless run `git` subprocesses, and some of those *write*: `rest/pulls.py:96`
  (`merge-tree --write-tree`) and `rest/pulls.py:122,135` (`commit-tree`) create loose objects.

The third point is the reason this audit was worth doing. A verb-based rule and a
mutation-observing audit agree that reads are "safe", but they disagree about *what that means*:
stock DoubleAgent's restore covers the world and refs, not objects. So the correct claim is
"allowlisted routes cannot mutate the state DoubleAgent rolls back" — narrower than "reads are
free of side effects".

### Clone semantics

[`copy.deepcopy`](https://docs.python.org/3/library/copy.html) (verified accessible, 2026-12-14)
works by "keeping a `memo` dictionary of objects already copied during the current copying pass",
which is what preserves shared references *within* one graph, and dispatches to `__deepcopy__`
per object.

A specialised recursive clone over JSON-shaped trees therefore differs from `deepcopy` in exactly
one way: it does not preserve intra-graph aliasing. That is safe **only** because the snapshot is
used as a wholesale restore point (`state.world = snapshot_world`) and never merged into the live
graph. Where that reasoning does not hold, the code falls back to `deepcopy` for the value. This is
recorded as an explicit assumption in `SAFETY.md` §5, and `test_safety.py` pins clone/deepcopy value
equality plus a 60-operation differential.

### Concurrency investigation

The 2 % errors at c=8 and 64 % at c=32 were investigated rather than assumed inherent. Elimination
order: (1) the first harness opened a TCP connection per request, which produced errors in both
columns — fixed with per-thread keep-alive; (2) residual errors appear in **both** columns through
the same upstream `doubleagent_sdk.server.Server`, so they are not adapter-induced; (3) `run.lock`
is held for the whole request in `Store.dispatch`, so same-run concurrency is capped at 1 by
construction. Conclusion: the adapter shortens the critical section and does not change scaling.
Nothing above c=1 is claimed. Sources consulted for method (USE-method style elimination, open vs
closed loop, `wrk2`'s coordinated-omission argument) informed the reporting: offered load, achieved
throughput and errors are always reported together, and no open-loop generator was built because the
ceiling was found in the server's connection handling before request latency mattered.

### Techniques evaluated and not adopted

| Technique | Verdict |
|---|---|
| Mutation tracking / dirty-bit propagation | Would need write barriers through `run.world`; handlers mutate nested dicts directly. Requires rewriting handlers. Rejected. |
| Persistent (immutable) world behind `run.world` | Same blocker; `issue["updated_at"] = …` mutates in place. Rejected for this service. |
| Caching snapshots across requests (copy-on-write within a run) | Would reintroduce exactly the risk the audit removed: a stale restore point. Rejected. |
| Open-loop load generator | Not built; saturation originates in connection handling, so closed-loop error rates already locate the ceiling. Deferred, documented. |
| Lazy/selective rollback (restore only touched paths) | Needs the same mutation tracking as row 1. Rejected. |
| Bounded classification cache | **Adopted** — `lru_cache(maxsize=8192)` keyed on (method, path), which bounds memory and cannot conflate distinct requests. Unbounded memoisation was rejected explicitly. |

### What changed in the code as a result

1. Verb classification → generated route allowlist (`readonly_routes.py`), regenerated from
   `audit_routes.json`, 45 entries, 31 routes conservatively retaining snapshots.
2. Unbounded risk removed: classification is memoised with a bounded cache.
3. Stock exception mapping (`Gap`/`BadRequest` → 404/400) and the `json.dumps` serialisation probe
   were restored after the previous revision had dropped them — a real behaviour regression.
4. Audit summary now counts distinct (method, template) pairs, after a per-entry count disagreed
   with the allowlist it described.

### Open research questions

- Tying allowlist entries to handler **identity** (module + qualname + revision) rather than route
  template, so a changed handler automatically falls back to snapshotting. Not implemented;
  `audit_routes.py` currently re-derives the list per run, which is the manual equivalent.
- Whether the 31 unverified routes can be exercised (needs actions/artifact fixtures) so the
  allowlist can grow on evidence rather than staying conservative.
- Seed cost (~147 ms) and per-run serialisation are the real ceilings on concurrent evaluation
  throughput; neither is addressed by this work.

---

## DoubleAgent architecture study, 2026-12-14 (pinned source)

Upstream pinned at `islo-labs/doubleagent@c507d72b3ad07a1ac53881c129f16397108731b7`
(2026-12-13, *fix(cli): reset isolated services by run ID (#48)*). Read first-party, not inferred:

| File | Finding |
|---|---|
| `sdk/python/src/doubleagent_sdk/core.py` | `Run.world` is a mutable dict + per-run temp dir. `Store.dispatch` snapshots **every** request and restores on failure. `Service.snapshot` is an override hook, default `copy.deepcopy(run.world)`. `seed` = deepcopy → validate → `mkdtemp` → `service.seed`. `reset` deletes run + token (hence 401 after reset). One `RLock` per run, one for the registry. |
| `services/github/doubleagent/github/service.py` | `GitHub.snapshot` = `copy.deepcopy(state.world)` **plus** `git.refs` per git-backed repo. `GitHub.seed` = `GitHubRun` + `git.materialize` (writes bare repos). |
| `services/github/doubleagent/github/git.py` | `refs()` shells out to `git for-each-ref`; `restore_refs()` updates refs from a saved map. |
| `services/github/tests/conftest.py`, `test_world_copy.py` | Their isolation model: one session `world_template`, each test gets `shutil.copytree` + `copy.deepcopy`. Comment: *"real git repos cost seconds"*. |

Consequences that shaped the work:

1. The expensive, repeated cost is **per request**, not per branch. It is paid on reads too.
2. Handlers mutate nested dicts in place, so structural sharing cannot be inserted behind
   `run.world` without rewriting handlers. Any claim of O(1) world branching would be false here.
3. `Service.snapshot`/`restore` are explicitly documented override hooks, so a narrow adapter is
   the correct integration boundary — no fork, no duplicated service.

Research assessed for this pass:

| Technique | Verdict |
|---|---|
| Persistent data structures (Sleator–Tarjan, path copying) | Used in the engine's own store; **not applicable** behind `run.world` because mutation is in place. |
| Copy-on-write database branching (offshoot) | Requires the storage engine to own COW; their state is a Python dict plus a filesystem, so it does not transfer. |
| SQLite backup API / WAL / savepoints | Savepoints are cheap but are **not** isolated branches (shared database). Not equivalent guarantees; not used as a comparison. |
| Antithesis `moment_branch`, FoundationDB deterministic simulation | Confirm branching must capture full service memory; neither is applicable to their dict+filesystem model without a VM boundary. |
| Build Systems à la Carte (early cutoff) | Requires purity; inapplicable where handlers emit observable effects. |
| Deferred/lazy transaction snapshots | The direct fix used here: skip the snapshot when a request provably cannot commit. |

## Re-verification pass, 2026-12-14

A second research pass re-checked source accessibility for the techniques evaluated against this
build. Accessibility is stated explicitly; anything unreachable is recorded as such rather than
summarised from memory.

| Source | Status on 2026-12-14 | What it says / why it matters here |
|---|---|---|
| [`sricola/offshoot`](https://github.com/sricola/offshoot) | **accessible** (730 commits) | "Branch SQLite like git — copy-on-write forks, checkpoint/rollback/promote, crash-tested capture. Built for AI agents and eval harnesses." Prior art for §5 of `RESULTS.md`: copy-on-write is what a storage-backed target needs for O(1) branching. Not integrated. |
| [`e2e-inc/e2e` `docs/cache.mdx`](https://github.com/e2e-inc/e2e/blob/main/docs/cache.mdx) | **accessible**; `tester-army/e2e` redirects to `e2e-inc/e2e` | "Replay verified agent actions from the replay cache with zero model calls, and let the agent take over when the UI changes." Documents "what must match", "fail on a stale recording" and a "limits and gaps" section. Confirms the cache is correctly scoped to UI replay, not data dependencies. |
| `tester-army/e2e` issues 685 / 1000 | **not re-verified this pass** | Previously read; not relied on by any current conclusion. |
| [AdaPTon](https://matthewhammer.org/adapton/) | **not re-fetched this pass** | Demand-driven incremental computation. Assessed and rejected for this workload: the reuse prefix is linear, so demand graphs buy nothing the once-per-run distinct-dependency guard does not already give. |
| Build Systems à la Carte | **not re-fetched this pass** | Early cutoff. Rejected for external effects: a step that emits an effect is not equivalent when its return value matches. Applies to pure value nodes only. |
| Self-adjusting computation (ABBHT09) | **not re-fetched this pass** | Change propagation assumes pure functions; with side effects, propagation order is observable. Complexity not justified. |
| Antithesis `moment_branch` | **not re-fetched this pass** | Corroborates that branching must cover service memory, not just files — the same conclusion that rules out e2e browser reuse. |
| FoundationDB deterministic simulation | **not re-fetched this pass** | Requires a deterministic system under test; a browser is not one. Out of scope. |
| Playwright browser contexts / `storageState` | **previously verified** | Restores cookies and localStorage, not a browser process: renderer memory, in-flight network, timers and backend mutations are outside it. This is the technical basis for the e2e NO-GO. |
| [`islo-labs/doubleagent`](https://github.com/islo-labs/doubleagent) | **previously verified by running it** | Real fake `v1.2.2` executed locally: `seed` → isolated `run_id`/`run_token`, `reset` invalidates the token, no snapshot or fault primitive. Stronger evidence than reading the source. |

Sources marked "not re-fetched this pass" were read in the earlier pass and are cited only for
techniques that were **rejected**; no implemented behaviour depends on them.

---

Research date: 2026-12-13 (Asia/Calcutta). All revisions read on that date. Every claim below is marked
**observed** (I ran it or read the file at the pinned revision), **stated** (first-party prose, not
independently reproduced) or **inferred** (my reasoning).

The spec's hypothesis is *not* taken as given. It is split into three sub-claims, each tested separately:

- **H1** — reuse of a recorded execution is validated against control-flow context, not against the data
  dependencies it read, so reuse can be unsound when external state changes.
- **H2** — exploring alternative execution paths (fault schedules, post-commit lost responses, changed
  external state) requires re-running from scratch; verified prefixes are not reused across alternatives.
- **H3** — external effects are verified by per-run assertions, not by an oracle over committed state, so
  duplicate effects created by a retry after a lost response are not caught.

H1+H2 hold at e2e and Islo. H3 is **already substantially solved by Softprobe** — which is why Softprobe is
not a primary target.

## Pinned artifacts

| Repository | Revision | Date | How obtained |
|---|---|---|---|
| `e2e-inc/e2e` | `2d9c8312ae81` | 2026-12-13T13:40:35Z | GitHub API `/commits/main` |
| `islo-labs/doubleagent` | `c507d72b3ad0` | 2026-12-13T15:29:40Z | GitHub API `/commits/main`; release `v1.2.2` |
| `softprobe/softprobe-js` | `cfaf1aec2e5b` | 2026-12-12T23:33:19Z | GitHub API `/commits/main`; npm `@softprobe/e2e@0.2.12` |

Sources that returned **no unauthenticated content** and are therefore not used as evidence:

- `https://docs.softprobe.ai/en/evaluation/guides/record-replay-agent-environment` → **404**.
- `https://docs.softprobe.ai/` → HTTP 200 with body `Authentication required`; `llms.txt` likewise gated.
- `https://e2e.com/bench` → readable, but it is a leaderboard of LLM models, not an architecture document.

The spec's first Softprobe documentation URL is dead. That is recorded as a negative finding, and the
Softprobe assessment below rests on the published npm package and its repository, not on the dead link.

---

## 1. e2e — replay cache validated on route context only

### Documented engineering problem (first-party, stated)

e2e ships a **zero-LLM replay cache**: an `agent.act()` step that passed once is recorded and replayed
verbatim instead of re-invoking a model. The public repository states the cache entry format directly
(`packages/core/src/cache/trace.ts`, revision `2d9c8312ae81`):

> "A trace is the ordered list of grammar actions one passing `agent.act()` step performed… An entry is
> deliberately small: a schema version, when it was written, and the trace with the provenance it had."

e2e also publishes a benchmark whose axes are `score`, `bugs caught`, `clean passed`, `decoys passed`
(https://e2e.com/bench). False passes and false alarms are therefore first-party concerns, not invented ones.

### Existing implementation (observed)

Read at `2d9c8312ae81`:

- `packages/core/src/cache/decide.ts` — the whole replay decision is two predicates:
  - `opensWithNavigate(trace)` → replay (the trace establishes its own start point);
  - otherwise `sameRoute(trace.startPath, currentPath)` → replay, else `miss:'wrong-context'`;
  - `truncated === true` → `miss:'truncated'`.
- `packages/core/src/cache/store.ts` — one file per key digest under `.e2e/cache/`, 1 MiB wire ceiling,
  atomic temp-file rename, **no locking**, reads "fail closed" (invalid entry ⇒ miss, never repair).
- `packages/core/src/cache/route.ts` — `route` is the **app screen** (same origin/path/query, ids ignored).
  This is *not* an HTTP route. I initially mis-read this and checked; the distinction matters for the claim.
- Real recorded entries checked in at `apps/mobile-benchmark/.e2e/cache/*.json` have the shape

  ```json
  {"schemaVersion":"trace-1","createdAt":"...","payload":{"actions":[{"name":"longPress",...}],"executor":{...},"startPath":...}}
  ```

  i.e. **UI actions and their targets**. There are no HTTP responses and no backend identifiers in the entry.

**Conclusion (observed):** replay validity is a function of (a) schema integrity, (b) truncation, (c) the app
screen. Nothing in the decision consults the data the step read from the product under test.

### The limitation, stated precisely

This is a **replay cache, not a verification oracle** — that is a legitimate design, and it is not a bug.
The consequence is bounded and concrete:

> A recorded step replayed onto a screen whose *data* has changed since the recording still counts as a
> valid replay, because the only precondition is that the screen is the same screen. The step proves the UI
> actions still drive that screen; it does not prove the assertions are still meaningful for the new data.

e2e is not claiming otherwise. The improvement is therefore a **capability addition** — dependency-gated
reuse — not a defect fix. Anyone reading this as "e2e has a caching bug" is reading it wrong.

### Native mechanism that must be given a fair configuration

`cache.strict` already changes retry/replay behaviour, and misses are fail-safe. Any comparison must run
with strict mode both on and off, and must not count e2e's deliberate "replay the recording" semantics as a
failure. The reproduction below does exactly that: it takes e2e's own decision function as the baseline and
asks a narrower question — *given this step is a candidate for replay, is the data it read still current?*

### Reproduction

`examples/e2e/` runs e2e's decision rules (`opensWithNavigate`, `sameRoute`, `truncated`) as an independent
implementation over **real `trace-1` entries fetched from the pinned revision**, then runs the same entries
through the engine's dependency gate. No e2e cloud account, browser or model is involved. Reproducible with
`node examples/e2e/repro.mjs`; it prints both decisions side by side.

Access blocker: the full e2e cloud runner is not runnable here (no account). The decision code and entry
format are public and were executed; the hosted runner was not.

### Hiring (needs re-verification before any outreach)

`https://e2e.com/careers/software-engineer` and `/careers/infrastructure-engineer` were listed by the spec as
of the earlier pass. I did **not** re-verify live role availability in this pass. Treat hiring as
**unverified** for e2e. The technical evidence does not depend on it.

**Decision: PRIMARY** (technical), hiring unverified.

---

## 2. Islo / DoubleAgent — stateful fakes with a single world and no fault primitives

### Documented engineering problem (first-party, stated)

Islo's engineering post *Your agent evals are wrong* (https://islo.dev/blog/your-agent-evals-are-wrong/,
Adam Gold) argues that evals must freeze the surrounding internet at time T, and that:

> "a folder of mocked responses fell apart as soon as a run took a path we had not predicted"

and that agents "read back what they wrote, wait for state changes, **retry calls**, and choose the next step
from the result". They inspect service event logs for expected *and forbidden* side effects.

So Islo has first-party interest in: unpredicted paths, retries, and side-effect logs.

### Existing implementation (observed)

- `doubleagent v1.2.2` (aarch64-apple-darwin) downloaded from the public release and executed locally.
- `doubleagent add github` clones the service from `islo-labs/doubleagent` into `~/.doubleagent/services/github`.
- The installed `service.yaml` declares `server.command: ["uv","run","python","main.py"]` while the package
  layout ships `server/main.py`. **Observed failure:** `doubleagent start github` fails its health check
  ("timed out after 30s"). Running the server manually with the repo's `sdk/` symlinked resolves the SDK path
  and the fake then serves on `localhost:8080`; `GET /_doubleagent/events` answers `{"message":"run not found"}`
  (i.e. the service is alive and expects a run token). **This is an upstream packaging/health-check defect in
  v1.2.2 on macOS, reproducible from a clean HOME. It is not the gap I am building on**, but it is a real
  blocker for anyone doing `start` out of the box, and it is why the Islo example documents its exact setup.
- State model: services keep state; the CLI offers `reset` per service. Observed CLI commands: `add, start,
  stop, status, reset, seed, list, contract, update, run`.
- **No fault-injection primitives:** `grep -niE "fail|fault|inject|chaos|delay|drop"` over the github
  service's `server/*.py` returns only two `argparse` hits (`--object-root`, `--git-root`). No delay, no
  error schedule, no lost-response mode.
- No `fork`, `snapshot`, `branch` or `checkpoint` command exists (CLI help, observed).

### The limitation

> DoubleAgent holds **one world at a time**. Testing what an agent does when a write commits but the response
> is lost, or when the backing data changes between two attempts, means mutating that world or resetting it
> and replaying the whole run. There is no primitive for *fork this state and try a different fault schedule*,
> and no invariant checker that looks at the event log and says "this logical operation was charged twice".

The event log is for debugging (the repo's own endpoint doc calls it "Event log for debugging (optional)"),
not an oracle. Contract tests validate fake-vs-real API shape; they do not detect a double charge produced by
an agent retry.

### Reproduction

`examples/islo/` starts the real fake as documented (including the `sdk` symlink workaround), drives the same
logical workflow over HTTP, and compares (a) reset-and-rerun across N scenarios — the only strategy the
current tool supports — against (b) fork-from-verified-prefix. The invariant is computed from the fake's own
`/_doubleagent/events` records where reachable, and from the client-side ledger otherwise; the example states
which was used on each run.

**Decision: PRIMARY.** The gap is the one their post describes, minus the part they already built (faithful
stateful fakes). I am not rebuilding the fakes.

---

## 3. Softprobe — outbound-effect verification already exists

### Documented engineering problem (first-party, stated)

`@softprobe/e2e@0.2.12` README (npm, revision `cfaf1aec2e5b`):

> "Full-stack end-to-end testing SDK that pairs `e2e` browser automation and `.e2e/cache/` zero-LLM replay with
> deterministic W3C distributed-trace verification of outgoing backend HTTP calls across Softprobe Blackbox
> (`thelake` / Explorer) and Arex (`sp-backend`)."

Its documented assertion surface is exactly an effect check:

```ts
const emailCall = await trace.outboundHttp({
  triggeredBy: { method: "POST", path: "/api/workspaces/:workspaceId/invites" },
  method: "POST",
  url: /\/v1\/account\/[^/]+\/submit$/,
});
expect(emailCall.status).toBe(200);
```

Its published dependencies are `e2e ^0.25.0`, `@e2e-dev/web 0.16.1`, `@softprobe/tracing 0.2.12`.

### Assessment

- **H3 fails for Softprobe.** They already verify that a specific outbound backend call happened, correlated to
  a UI trigger over a distributed trace. Building a second effect oracle for them would be rebuilding a shipped
  feature — exactly what the spec forbids.
- Their substrate is e2e's `.e2e/cache` + replay. So H1/H2 *would* apply by inheritance, but that proof would be
  a relabeled copy of the e2e example. The spec explicitly forbids four examples with different names on them.
- The hosted verification path (Blackbox/Arex) is auth-gated; `docs.softprobe.ai` returns `Authentication
  required` and the spec's guide URL is 404. I cannot run their real verification, and I decline to pretend a
  format-level imitation is an integration.

**Decision: HOLD.** Not because the gap is absent in the abstract, but because their shipped capability overlaps
the part I would demo, and the remaining part is not runnable without credentials. Revisit only with a real
endpoint and a concrete defect.

---

## 4. Xulux — cannot be qualified

The spec's own caveat applies: hiring, compensation and geography unconfirmed, "not a primary target unless
independently qualified". In this pass I found **no public repository, package, trace format or runnable
evaluation artifact** to build against, and no first-party statement of the shared problem. Any example would be
invented.

**Decision: DROP.**

---

## 5. Prior art that constrains the design (checked, not assumed)

| Family | Concrete artifact | What it already gives | What it does not give |
|---|---|---|---|
| Record/replay + virtualization | WireMock, Hoverfly, Keploy | Response stubs, request matching, record→replay | No reuse *decision* over a dependency graph; match is usually request-shape, not versioned read-sets |
| Fault injection | Toxiproxy | Transport latency/abort injection | No state model, no effect invariant, no reuse |
| Deterministic simulation / model checking | FoundationDB simulation, Antithesis, TLA+/Porcupine-style checkers | Deterministic schedules, systematic exploration | Heavyweight; not attached to record/replay traces of a product workflow |
| Incremental computation | Build systems (Bazel, Buck), dynamic dependency tracking (Adapton-style) | Early cutoff, read-set invalidation | Read-sets are file/derived-value level, not versioned *external service state* + effects |
| Stateful property testing | QuickCheck/Hypothesis state machines, proper | Command sequences + shrinking | Shrinking is over generated commands; no cross-run prefix reuse against a live fake |

The design borrows **early cutoff** (build systems) and **shrinking** (property testing), and applies them to
versioned external-state reads plus an effect ledger. That combination is the novel-ish part; each ingredient is
standard. I make no claim of invention.

## 6. What I am *not* claiming

- Not a defect in e2e. Their replay cache does what it says; I add a freshness precondition as an opt-in layer.
- Not a production fix for DoubleAgent. The single-world limitation is a design choice; the fork/fault layer is
  a test-time tool.
- Not "sound" in general. Soundness holds only under the stated assumptions: instrumented reads/writes, known
  dependency sets, and effects confined to the local ledger. Uninstrumented I/O forces `UNKNOWN` and a full run.
- Not a benchmark of the companies' hosted products, and not evidence of hiring fit beyond the technical gap.

## 7. Confidence

| Claim | Confidence | Basis |
|---|---|---|
| e2e replay validity ignores data dependencies | **High** | Read the deciding code and real entries |
| e2e would benefit from dependency-gated reuse | Medium | Inferred from their bench's false-pass axis; no roadmap statement |
| DoubleAgent has no fault-injection or fork/snapshot primitive | **High** | CLI help + source grep at pinned revision |
| Islo would benefit from cross-scenario prefix reuse | Medium–High | Their post names retries/unpredicted paths; the cost claim is mine |
| Softprobe already verifies outbound effects | **High** | Published package README + dependency graph |
| Xulux is buildable-against today | **Very low** | No artifact found |
