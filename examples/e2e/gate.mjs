/**
 * e2e efficiency measurement.
 *
 * The real e2e pipeline detects a data change by re-running the browser test (verified:
 * `orders.e2e.ts` fails with ASSERTION_FAILED when the backend amount moves). That is
 * correct but costs a full browser run every time.
 *
 * This script measures what a dependency gate decides, and how fast, on the same app.
 * It is a *test-selection* layer: it can skip a full run when nothing the test read has
 * changed. It cannot replace the run when something has, and it is only as sound as the
 * dependency model — stated as a limitation, not hidden.
 *
 * Run (app already listening):
 *   APP_URL=http://127.0.0.1:4173 RECORDED_AMOUNT=500 node examples/e2e/gate.mjs
 */
const APP = process.env.APP_URL ?? 'http://127.0.0.1:4173';
const RECORDED = Number(process.env.RECORDED_AMOUNT ?? 500);

async function readDependency() {
  const response = await fetch(`${APP}/_admin/amount`);
  if (!response.ok) throw new Error(`dependency read failed: ${response.status}`);
  return response.json();
}

/** The gate: reuse only if every recorded dependency still matches. */
function decide(recorded, current) {
  if (recorded.amount !== current.amount) {
    return { decision: 'invalidate', reason: `order total changed: recorded ${recorded.amount}, now ${current.amount}` };
  }
  return { decision: 'reuse', reason: 'all recorded dependencies unchanged' };
}

const current = await readDependency();
const outcome = decide({ amount: RECORDED }, current);

// Cost of the decision alone, without the browser.
const samples = [];
for (let i = 0; i < 200; i += 1) {
  const start = process.hrtime.bigint();
  const live = await readDependency();
  decide({ amount: RECORDED }, live);
  samples.push(Number(process.hrtime.bigint() - start) / 1e6);
}
samples.sort((a, b) => a - b);
const medianMs = Number(samples[Math.floor(samples.length / 2)].toFixed(3));

console.log(
  JSON.stringify(
    {
      app: APP,
      recorded: { amount: RECORDED },
      current,
      ...outcome,
      decisionCostMs: medianMs,
      decisionCostIncludesDependencyRead: true,
      e2eFullRunMs: Number(process.env.E2E_RUN_MS ?? 0) || null,
      note:
        outcome.decision === 'reuse'
          ? 'nothing the test read changed: a full browser run can be skipped'
          : 'a dependency changed: the full run is required, and e2e will report the failure',
    },
    null,
    2,
  ),
);
