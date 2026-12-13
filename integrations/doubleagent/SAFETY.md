# Safety boundary

Pinned upstream: `c507d72b3ad07a1ac53881c129f16397108731b7`.

Stock DoubleAgent takes a world and Git-ref snapshot inside the run lock. It restores on rejection or exception. Loose Git objects and call bookkeeping are outside that rollback boundary.

## Request-scoped policy

The store classifies a request, then delegates to upstream `Store.dispatch`. A ContextVar carries the service/run identity to the first snapshot call. The policy is consumed there and reset in a finally block. No shared mutable read-only flag is placed on a run or service. The sentinel for an omitted snapshot is recognized by restore; all other restores delegate to upstream.

The four reviewed GET routes are repository metadata, issue list, individual issue and label list. The classifier uses the upstream REST matcher, excludes Git transport paths, alternate hosts, request bodies and Git-service queries, and requires the committed upstream source fingerprint. The bounded cache has 8,192 entries and accepts only paths of at most 1,024 characters. Longer paths retain stock snapshots without entering the cache. Unknown routes use snapshots. The source fingerprint is checked once per process; installed code is assumed immutable for that process.

The historical 76-route fixture audit is supporting evidence, not an authorization to widen this set. Its 45 candidates are not the active policy.

## Snapshotted requests

Every Git-backed repository's refs are captured. The world clone handles exact dict/list trees, string keys and primitive JSON values; shared containers, cycles, subclasses and other objects use deepcopy. Source mismatch uses stock snapshot behavior. Upstream owns lock acquisition, error mapping, response serialization and rollback in both paths.

## Tested failure modes

- Real ref creation/deletion with failure after mutation and independent ref comparison.
- Same-run concurrent success and failure, independent-run progress, adversarial query inputs.
- Actual HTTP responses reordered after dispatch, followed by fresh reads of committed state.
- Socket closed after commit; retry behavior compared with stock.
- Reset during an active write and rejection of stale run tokens, including after a new run is seeded.

[CI evidence](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49162692493) includes 51 integration checks, five concurrent dispatch scenarios and a real HTTP suite for both implementations.

A response can arrive late and contain an earlier valid state. A transport failure after commit does not undo it. Retrying a non-idempotent POST may duplicate an effect. This is unchanged upstream behavior, not an ordering or exactly-once guarantee.

The tests do not establish safety for every possible seed shape, query, custom handler or external effect. The optimization is intentionally scoped to the audited service revision and reviewed routes.

The local multi-run HTTP stress test uses 128 clients across 16 independently seeded runs. It checks each successful write with a fresh GET, reconciles all created issue titles after the workload, rejects old credentials after concurrent reset/reseed, and confirms the run/token tables are empty after cleanup. Thirty-two distinct oversized HTTP paths must not enter the cache; removing the length guard reproduced a failing test. See [raw local results](../../bench/doubleagent_live_stress_local.json).
