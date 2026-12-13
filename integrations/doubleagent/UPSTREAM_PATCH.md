# Integration proposal

This is independently authored adapter code for review against pinned upstream `c507d72b3ad07a1ac53881c129f16397108731b7`. No upstream files are modified and no PR is open.

Two separable changes:
1. Avoid rollback snapshots for four reviewed REST GET handlers, retaining stock dispatch for everything else.
2. Clone ordinary unaliased JSON trees with a conservative deepcopy fallback. Always capture all Git refs on snapshotted requests.

The old selective-ref optimization has been removed: upstream sets route/write state after the snapshot, and REST handlers can also move refs. POST requests never skip snapshots.

The real-service tests, raw HTTP benchmark and isolated ablation are linked from README.md. The independent Node engine is not required by this proposal.

Further review should focus on the exact read-handler invariants and whether a small upstream hook can express them without duplicating the transaction fast path. No production-readiness claim. License and attribution: THIRD_PARTY_NOTICES.md.
