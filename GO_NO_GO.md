# GO / NO-GO

**GO for a narrowly scoped DoubleAgent performance proposal.** The independently tested adapter improves real local read throughput 3.26× and mixed workloads 2.35–2.45× in the measured fixture. Write throughput improved 1.46×. It retains stock ref snapshots and uses a four-route reviewed read fast path. See RESULTS.md and BENCHMARKS.md.

**NO-GO for the earlier broad read-only and selective-ref design.** Its safety assumptions failed source review. Earlier larger numbers are superseded.

**NO-GO for claims of production readiness or parallel execution within a run.** The pinned code, short local benchmarks and regression suite provide evidence suitable for review, not universal correctness. A maintainer must review the fast-path invariants before adoption.

The independent engine and e2e experiments are separate; e2e remains a rejected target for this contribution. No upstream PR has been opened.
