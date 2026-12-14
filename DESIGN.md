# Design

## Problem

At upstream [`c507d72`](https://github.com/islo-labs/doubleagent/tree/c507d72b3ad07a1ac53881c129f16397108731b7), [Store.dispatch](https://github.com/islo-labs/doubleagent/blob/c507d72b3ad07a1ac53881c129f16397108731b7/sdk/python/src/doubleagent_sdk/core.py) acquires the run lock and takes a snapshot before invoking a handler. [GitHub.snapshot](https://github.com/islo-labs/doubleagent/blob/c507d72b3ad07a1ac53881c129f16397108731b7/services/github/doubleagent/github/service.py) captures every Git-backed repository's refs and deep-copies the world. Reads pay that cost too.

## Implementation

```text
Store.dispatch
  |  request-local policy (ContextVar)
  +-- run.lock
        +-- snapshot()
        |     +-- reviewed GET: sentinel (no copy)
        |     +-- other request: clone world + capture all refs
        +-- upstream handler / response / serialization
        +-- failure: upstream restore (or no-op for sentinel)
```

[service.py](integrations/doubleagent/service.py) subclasses the installed SDK rather than duplicating dispatch. The snapshot policy belongs to one request, is consumed once, and is cleared in a finally block.

## Decisions

| Decision | Reason |
|---|---|
| Four reviewed GET routes only | An HTTP verb is not proof that a handler cannot mutate state. |
| Match upstream route identity and source fingerprint | An unknown route or revision must fall back to stock. |
| Keep full Git ref capture for writes | Selective capture risks missing a mutation during rollback. |
| Fast clone only for ordinary JSON trees | Aliases, cycles, subclasses and exotic values require deepcopy semantics. |
| Bound the cache at 8,192 entries and paths at 1,024 characters | Limit retained request-path memory. |
| Leave run locking and error handling alone | Avoid reimplementing existing transaction semantics. |

The four routes are repository metadata, issue list, individual issue and label list. See [SAFETY.md](integrations/doubleagent/SAFETY.md) for exclusions and tested failure cases.

## Limits

This removes snapshot work, not the run lock or seed cost. It does not change retry semantics, guarantee exactly-once writes, or make one run execute transactions in parallel.

The independent Node execution-reuse engine is outside this integration. Its [original design notes](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/blob/e5dcaa2ee1d8fcca40d3d724db6d2782413e4ab4/DESIGN.md) remain in Git history.
