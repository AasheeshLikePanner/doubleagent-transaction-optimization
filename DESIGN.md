# DESIGN

## The invariant

> At most one **effective** external effect per logical operation; every committed effect
> reconciled exactly once; no effect on a branch that claims to have aborted.

Everything else exists to make reuse safe with respect to that invariant. It is not a cache that
optimises for hit rate.

## The reuse rule

A recorded step may be reused only when every versioned dependency it read still matches. These
conditions force a **full execution** instead, and none can produce a `REUSED` verdict:

| Condition | Reason code |
|---|---|
| Recording flagged unknown, or has no trace | `unknown-dependency` |
| Workflow input differs from the recording's | `changed-input` |
| A dependency change lands on this step or earlier | `changed-dependency` |
| An effect the recording reached has a fault scheduled | `faulted-effect` |
| A fault targets an effect the recording never reached | `fault-not-in-recording` |

Two independent mechanisms enforce this, and both are load-bearing:

- **Planner** — decides the resume point from declared changes, before execution.
- **Live guard** — revalidates every recorded dependency against the actual world during replay.

The guard exists because the planner only knows *declared* changes. A mutation test disables the
guard and shows a stale recording replaying an old value against a changed world; the guarded path
raises `Divergence`. Neither mechanism is redundant.

## Components

```
core.mjs            persistent AVL store, prefix versions, persistent effect ledger, oracle
local-service.mjs   in-process service: O(1) fork, isolated ledgers, snapshots, fault injection
service.mjs         HTTP adapter: same contract over real sockets, plus batched validation
engine.mjs          read-set tracing, planner, guarded replay, baseline
adaptive.mjs        cost model that chooses between reuse and full execution
scheduler.mjs       bounded concurrency, backpressure, bounded snapshot pool
```

The engine talks to a service *interface*, not a transport, so identical engine code runs in-process
at scale and over loopback HTTP for product-fidelity measurement.

## Storage: persistent AVL tree

The first implementation stored the world as a linked list of write nodes, making `get` O(writes since
fork) — O(n) per read at 10⁶ records. It was replaced with an immutable AVL tree.

| Operation | Cost | Why it matters |
|---|---|---|
| `get` / `set` / `delete` | O(log n), path copying | reads stay microseconds at 10⁶ records |
| `fromSorted` bulk load | O(n) | 10⁶ records in ~25 ms, one node per record |
| `scan(prefix)` | O(log n + k) | descends past keys below the prefix; no full traversal |
| fork | O(1) | a branch is a reference to a root |

Nodes are never mutated, so a snapshot is two references (store root + ledger tail).

### Range dependencies and prefix versions

A range read is not a set of point reads: rows can be inserted or deleted under a prefix without any
observed row changing. Each mutation bumps a **per-prefix structural version** for every prefix of the
key; a scan records the version of its prefix.

Both forms of each separated prefix are bumped — `order` **and** `order/`. Omitting the
separator-terminated form was a real defect: a scan of `order/` recorded a version no write ever
moved, so an *inserted* row under the scanned prefix was invisible to the live guard. Found by a test
written for the batched-validation path; fixed in `prefixesOf`.

### Dependency index

Planning was a linear scan over every edge (O(edges), ~40 ms at 2×10⁶). It now builds a
`key → first-step` index once per recording; warm planning is 5 µs at 2,002,000 edges. Prefix changes
still use the exact linear scan.

## Fork is O(1) — the hard way

`fork()` originally copied the parent's snapshot map to give each branch its own registry. That made
branching O(snapshots held): 177 µs per fork at 5 000 snapshots, and a reference run takes one
snapshot per step, so a 1 000-step recording forked 10 000 times paid seconds of pure copying.

Inherited checkpoints now live in a parent chain (`{ map, prev }`), shared by reference. A branch's
own snapshots go in its own map; lookups walk the chain. Fork is flat at 0.167 µs regardless of
history depth, and a regression test asserts it does not grow with snapshots held.

## Dependency tracking

Capture is dynamic, not declared. Every `read` records the version it observed; every `scan` records
its prefix version plus each returned row; every `write`, `delete` and `charge` carries the
accumulated read-set. The read-set is cumulative rather than reset per write — a conservative
over-approximation, so it may invalidate when it need not, never the reverse.

During replay each **distinct** dependency is validated once per run, not once per occurrence.
Without that, a prefix of *n* steps carrying cumulative read-sets costs O(n²) guard reads.

### Validation without the network tax

One guard read per dependency is one round trip per dependency. A 24-dependency prefix meant 24 round
trips — roughly the cost of simply re-executing, which is why HTTP measured ~1.0× before the fix.

`POST /_validate-batch` answers a whole dependency set in one round trip. The engine resolves the
planned prefix's distinct dependencies up front and answers the per-step guard from that map. Every
dependency of every replayed step is still checked against live state — batching changes *how* the
versions are fetched, not *whether* they are checked, and a test asserts a batched answer that
disagrees with the recording still diverges. In-process services skip batching: their guard is
synchronous and already cheap, so they take a sync fast path with no promise boundary.

## Adaptive execution

Reuse is not always cheaper. It pays a fixed cost per branch (fork, plan, restore, one guard read per
distinct dependency) and saves `reusableSteps × stepCost`. `adaptive.mjs` measures the fixed costs
once per recording and derives per-step cost from the reference run's own duration — one measurement,
no instrumentation on the alternative hot path.

`reuse` is chosen only when its estimate is below `full` by a margin, and never when the plan reuses
zero steps. **A wrong estimate can only pick the slower of two correct paths**: a test forces both
strategies onto one scenario and asserts identical verdicts, and the differential suite proves the
paths equivalent independently.

Measured behaviour: `full` at 0 % reuse, `reuse` from 25 % upward, worst regret 3.2 % (`BENCHMARKS.md` §1).

## Snapshot semantics

A snapshot is an O(1) reference copy of the immutable store and ledger. A reference run takes one per
step so any later scenario can resume at an arbitrary boundary; `SnapshotPool` bounds retention in
FIFO order so memory does not grow with step count.

Restore is O(1) and discards drift that happened before it: a scenario starts from the recorded world,
not from whatever the previous scenario left. One consequence, stated rather than hidden: when an
external change is injected *after* a mid-run restore, version counters swap order relative to a full
run. Values, ledger and verdicts are identical; only version numbers differ, so equivalence is judged
on values and never on digests.

## Concurrency and isolation

`mapBounded` runs up to `concurrency` branches in flight with a bounded queue; exceeding the queue
limit rejects with `SchedulerClosed` rather than buffering without limit. Results return in
submission order regardless of completion order, so runs are reproducible and tail latencies are not
artefacts of scheduling luck.

Isolation comes from immutability, not coordination: no branch can mutate a node another branch holds.
Measured at 16/64/128 in flight over 512 branches — peak in-flight respected, zero contamination,
exactly one effect per branch.

## Faults and the oracle

Faults are scheduled deterministically from a seed, so a failing alternative is reproducible from
`{ seed, alternatives }`. Two modes are modelled where they differ observably:

- `fail-before-commit` — the effect never becomes durable.
- `drop-after-commit` — the effect **is** durable, then the socket dies.

The oracle reads committed state and the ledger, never HTTP status. That is the only way to catch the
second case: the trace shows two client errors and a workflow that "succeeded", while the ledger shows
two commits. A mutation test confirms blinding the oracle hides duplicate effects entirely.

## Soundness argument, and where it stops

Reuse is sound if (a) every read is instrumented and versioned, (b) external changes appear as version
bumps, (c) effects are confined to the ledger, and (d) the replayed prefix is deterministic given the
recorded values. Under those, an unchanged-dependency prefix produces the same values, so the suffix
runs from an equivalent world.

It stops where the assumptions break: uninstrumented I/O, wall-clock or random reads, effects outside
the ledger, and a version bump that does not change the consumed value (the engine invalidates anyway
— correct, not minimal). `REUSED` is never a claim of universal soundness.

## Performance: what the design does and does not buy

Delivered: O(1) branching, strict isolation, bounded memory, rigorous invalidation, and a measured
1.19×–11.89× on real service-shaped workflows.

Not delivered: any win on microsecond in-process steps. Reuse replaces a step with a guard check plus
dispatch; when the step is a 20 ns lookup, that substitution costs more than it saves. The adaptive
planner declines reuse there instead of pretending otherwise.

## Language choice

Node ESM; the engine has zero runtime dependencies. Both products are TypeScript/Python; the e2e
adapter consumes their `trace-1` JSON, so JS removes a format boundary for the one target whose
artifacts run directly. Nothing measured is CPU-bound beyond the store, which is O(log n).

## Provenance

The DoubleAgent workstream was narrowed after source review. Only four reviewed GET routes skip snapshots through a request-local policy; stock dispatch and full Git ref capture are retained. Current results are in BENCHMARKS.md. The rest of this document describes the independent Node engine.

Two independent workstreams, deliberately separated. Neither depends on the other.

**A. DoubleAgent transaction-snapshot optimisation** (`integrations/doubleagent/`) — the contribution
described in `RESULTS.md` §A. Not produced by this engine.

| Piece | Provenance |
|---|---|
| DoubleAgent SDK + GitHub service, server, `seed`/`reset`, tokens, locks | upstream `islo-labs/doubleagent@c507d72`, unmodified |
| Integration point (`Service.snapshot`/`restore`, `Store.dispatch` override) | documented SDK override hooks |
| Active read fast path | four source-reviewed templates in `service.py`; historical audit candidates in `readonly_routes.py` |
| Route audit, safety tests, ablation, HTTP load harness | mine |
| DoubleAgent fake CLI probe (`examples/islo/probe.mjs`) | real CLI `v1.2.2`, earlier iteration |

**B. Persistent-state execution engine** (`src/`) — separate workstream, gated in `GO_NO_GO.md`.

| Piece | Provenance |
|---|---|
| e2e `trace-1` entries | real files from `e2e-inc/e2e@2d9c8312ae81` |
| e2e decision functions | reimplemented from `packages/core/src/cache/decide.ts` at that commit |
| e2e runner + browser | real `e2e@0.25.0`, real Chromium, local app |
| Store, services, engine, adaptive planner, scheduler, benchmarks | mine |

## Deliberate non-goals

No browser or LLM inside the engine, no agent runtime, no dashboard, no database, no RPC layer, no
partial-order reduction (correctness not justifiable here), no exactly-once delivery claim to
arbitrary external services, no modification of either product.

The engine is **not** claimed as the cause of the DoubleAgent improvement: branching a
`run.world` dict would require persistent structural sharing, which the service cannot use because
its handlers mutate the world in place. The DoubleAgent win comes from removing a redundant
world-sized snapshot, which is a transaction-cost change.

