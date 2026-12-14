# Decision

Keep the DoubleAgent adapter: the measured HTTP gains are 3.54× reads, 1.61× writes and 2.46–2.78× mixed traffic in the retained Linux CI benchmark. The live HTTP reliability tests pass against stock and adapter.

Do not widen snapshot skipping without handler review. Keep full Git ref capture on writes. Do not claim production readiness, exactly-once retries, or parallel execution inside one run.

The independent Node engine and e2e experiments are not part of this contribution. No upstream PR has been opened.

[Design](DESIGN.md) · [Benchmarks](BENCHMARKS.md) · [Safety](integrations/doubleagent/SAFETY.md)
