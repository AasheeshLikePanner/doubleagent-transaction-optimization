# Integration proposal

Independent adapter for upstream `c507d72b3ad07a1ac53881c129f16397108731b7`. No upstream file is changed.

Two separable optimizations:
- Carry a request-local snapshot policy into the stock transaction for four reviewed GET routes.
- Use an ordinary JSON-tree clone with conservative deepcopy fallback; retain full Git ref capture.

The adapter no longer implements transaction execution itself. The original broad read classification and selective Git ref capture were withdrawn after review. Upstream dispatch, rollback and lock ownership remain intact.

Review the exact handler invariants and the snapshot hook in service.py. Tests and raw performance evidence are linked in README.md; limitations are in SAFETY.md. The separate Node engine is not part of this proposal.
