# Decision

GO for a narrowly scoped DoubleAgent performance proposal: 3.54× read throughput, 1.61× writes and 2.46–2.78× mixed traffic in the latest local HTTP comparison. The live reliability suite passes against stock and adapter.

NO-GO for claims of production readiness, universal correctness, exactly-once retries, or parallel execution within one run. The old broad route classification and selective ref capture remain withdrawn.

The Node engine and e2e experiments are separate. No upstream PR has been opened. See README.md, BENCHMARKS.md and SAFETY.md.
