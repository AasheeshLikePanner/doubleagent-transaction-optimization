# e2e — what the real pipeline does, and what a gate adds

## Their documented requirement

e2e records a passing `agent.act()` step as an ordered list of grammar actions so it can be
replayed without a model. From `packages/core/src/cache/trace.ts` at
[`2d9c8312ae81`](https://github.com/e2e-inc/e2e/blob/2d9c8312ae81/packages/core/src/cache/trace.ts):

> "A trace is the ordered list of grammar actions one passing `agent.act()` step performed, each
> with a durable target descriptor and secret-free, verbatim input — never model output, never
> plaintext secrets."

## What their implementation does

`packages/core/src/cache/decide.ts` reduces the replay decision to: not truncated, and either the
trace opens with a navigate or `sameRoute(trace.startPath, currentPath)`. `sameRoute` compares the
*app screen* (origin, path, query). Real entries contain UI actions and no HTTP bodies or data
identifiers.

That is a replay cache, and it is correct at that job. It is not a verification oracle, and it
does not claim to be.

## What was run

### 1. The real runner, real browser, mutable backend state

A local app serves `/orders/o1` with whatever total the backend holds. Route, DOM structure and
accessible names never change — only the data.

```bash
node examples/e2e/real/app.mjs 4173 500 &
EXPECTED_AMOUNT=500 npx e2e run tests/orders.e2e.ts --config examples/e2e/real/e2e.config.mjs
```

| Backend amount | Verdict | Wall time |
|---|---|---|
| 500 (matches assertion) | **passed** | 2 069 ms |
| 900 | **failed** — `ASSERTION_FAILED: expect.toContainText failed` | 11 641 ms |

**Their pipeline detects the data change.** An earlier version of this example claimed otherwise
after reimplementing the cache decision instead of running the product; that claim is retracted in
`RESULTS.md`.

### 2. Which steps need the model, and which do not

From `npx e2e guide`: `agent.act` goals replay with no model call; `agent.assert` always calls the
model. So a replay cache saves model calls on action steps. It does not remove the browser run, and
it does not decide whether a test needs to run at all.

### 3. What a dependency gate adds

`node examples/e2e/gate.mjs` reads the dependency the test consumed and compares it with the
recorded value:

| Case | Gate decision | Gate cost (incl. dependency read) |
|---|---|---|
| Unchanged | `reuse` — full run can be skipped | 0.605 ms |
| Changed | `invalidate` — full run required | 0.496 ms |

Same verdicts as e2e, ~3 400× cheaper than the 2 069 ms run.

## What this changes, and what it does not

**Changes:** for a suite of tests whose dependencies are unchanged, the browser runs can be
skipped. The gate is ~0.6 ms against ~2 s per test.

**Does not change:** detection. When the gate says `invalidate`, e2e must still run, and e2e is what
finds the failure. The gate is a test-selection layer whose correctness is exactly as good as the
dependency model behind it — if the model misses a dependency, a test is wrongly skipped. That risk
is inherent and is why this is presented as CI cost reduction, not as verification.

## Fixture provenance

Upstream `trace-1` entries come from `e2e-inc/e2e@2d9c8312ae81` (`apps/mobile-benchmark/.e2e/cache/`).
`repro.mjs` runs e2e's decision functions on them and shows that entries carry no data references
(`dataRefs: 0`) — a factual note about the format, not a bug report.

**These fixtures are not vendored in this repository.** e2e is Apache-2.0, and redistributing its
test data would require shipping the full licence text and notices, so `fixtures/e2e/` is
gitignored. To run `npm run example:e2e`, obtain the three `trace-1` JSON files at that revision and
place them in `fixtures/e2e/`. Note that this example covers the **NO-GO** e2e workstream and is
supporting evidence only.

## Limitations

- One test on a trivial app; browser startup dominates, so the ratio is a best case for the gate.
- Their hosted runner and any model-backed `agent.assert` path were not exercised.
- `cache.strict` was not exercised; it changes retry/replay behaviour, not the decision inputs.
