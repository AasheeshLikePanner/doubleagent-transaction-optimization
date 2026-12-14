# Research notes

The target is transaction overhead in DoubleAgent's GitHub simulator, not a new simulation engine.

| Reference | Decision |
|---|---|
| [DoubleAgent SDK](https://github.com/islo-labs/doubleagent/blob/c507d72b3ad07a1ac53881c129f16397108731b7/sdk/python/src/doubleagent_sdk/core.py) | Reuse the snapshot/restore hooks and stock dispatch. |
| [GitHub service](https://github.com/islo-labs/doubleagent/blob/c507d72b3ad07a1ac53881c129f16397108731b7/services/github/doubleagent/github/service.py) | Remove world and Git-ref capture only from reviewed read paths. |
| [RFC 9110, safe methods](https://www.rfc-editor.org/rfc/rfc9110.html#name-safe-methods) | Reject broad GET-based classification; handlers can have side effects. |
| [Python copy](https://docs.python.org/3/library/copy.html) | Fall back to deepcopy for non-tree state. |
| [Git update-ref](https://git-scm.com/docs/git-update-ref) | Preserve full ref rollback on writes. |

An initial broad GET classification and selective ref capture were withdrawn after safety review. Their speedups are not current results. The historical route audit sampled 76 GET routes; 45 were candidates, but only four are enabled after source review.

Persistent-state branching was not adopted here: upstream handlers mutate world objects in place. The e2e execution-reuse experiment also failed to establish a product-specific advantage. Neither contributes to the current benchmarks.

[Design](DESIGN.md) · [Measured results](BENCHMARKS.md) · [Full historical research](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/blob/e5dcaa2ee1d8fcca40d3d724db6d2782413e4ab4/RESEARCH.md)
