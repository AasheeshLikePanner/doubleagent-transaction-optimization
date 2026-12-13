import { startService } from '../src/service.mjs';
import { runBaseline, runReference, runScenario, readWorld, LostResponse } from '../src/engine.mjs';

/**
 * A longer workflow so prefix reuse has something to reuse: two reads, two writes,
 * one external charge, one reconciliation read. The charge retries on a lost
 * response, which is the case both targets describe.
 */
async function checkoutWorkflow(ops, input) {
  const order = await ops.read(`order:${input.orderId}`);
  const catalog = await ops.read(`catalog:${input.sku}`);
  await ops.write(`audit:${input.orderId}`, { seen: order.amount, sku: catalog.sku });
  await ops.write(`attempt:${input.orderId}`, { started: true });
  for (let attempt = 0; attempt < input.maxAttempts; attempt += 1) {
    try {
      await ops.charge(`charge:${input.orderId}`, order.amount);
      await ops.write(`receipt:${input.orderId}`, { paid: order.amount });
      break;
    } catch (error) {
      if (!(error instanceof LostResponse) && error.name !== 'InjectedFailure') throw error;
    }
  }
  await ops.read(`receipt:${input.orderId}`);
}

const INPUT = { orderId: 'o1', sku: 'basic', amount: 500, maxAttempts: 3 };
const EXPECTED = [{ opId: 'charge:o1', amount: 500 }];

async function seed(service) {
  await service.reset();
  const put = (key, value) =>
    fetch(`${service.url}/kv/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    });
  await put('order:o1', { amount: 500 });
  await put('catalog:basic', { sku: 'basic', price: 500 });
}

function scenarios() {
  // Each scenario moves the invalidation point, so the reusable prefix varies from
  // all of the recording to none of it. Workflow steps: 0 read order, 1 read catalog,
  // 2 write audit, 3 write attempt, 4 charge, 5 write receipt, 6 read receipt.
  return [
    { name: 'clean', faults: {} },
    { name: 'retry-before-commit', faults: { effects: ['fail-before-commit'] } },
    { name: 'retry-lost-response', faults: { effects: ['drop-after-commit'] } },
    { name: 'changed-catalog', changedKeys: ['catalog:basic'], faults: { reads: { 'catalog:basic': { sku: 'basic', price: 900 } } } },
    { name: 'changed-order', changedKeys: ['order:o1'], faults: { reads: { 'order:o1': { amount: 900 } } } },
    { name: 'fault-on-unrecorded-effect', faults: { effects: [null, 'drop-after-commit'] } },
  ];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

async function measure(fn, repetitions) {
  const samples = [];
  let last;
  for (let i = 0; i < repetitions; i += 1) {
    const start = process.hrtime.bigint();
    last = await fn();
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  return { medianMs: Number(median(samples).toFixed(2)), samples: samples.map((v) => Number(v.toFixed(2))), last };
}

export async function runBenchmark({ repetitions = 7 } = {}) {
  const service = await startService();
  const plan = scenarios();
  const results = { scenarioCount: plan.length, repetitions, workflows: [], baseline: {}, optimized: {} };
  try {
    // ---- baseline: every scenario pays a reset and a full execution ----
    const baselineRuns = [];
    let baselineRequests = 0;
    const baselineStart = process.hrtime.bigint();
    for (const scenario of plan) {
      await seed(service);
      const before = service.requests;
      const run = await runBaseline(checkoutWorkflow, { input: INPUT, service, scenario });
      baselineRequests += service.requests - before;
      const world = await readWorld(service, EXPECTED);
      baselineRuns.push({ scenario: scenario.name, outcome: run.outcome, violations: world.violations, steps: run.trace.length });
    }
    results.baseline = {
      totalMs: Number((Number(process.hrtime.bigint() - baselineStart) / 1e6).toFixed(2)),
      requests: baselineRequests,
      operations: baselineRuns.reduce((sum, run) => sum + run.steps, 0),
      verdicts: baselineRuns,
    };

    // ---- optimized: one reference run (indexed) + reuse per scenario ----
    await seed(service);
    const referenceBefore = service.requests;
    const referenceStart = process.hrtime.bigint();
    const reference = await runReference(checkoutWorkflow, { input: INPUT, service });
    const referenceMs = Number((Number(process.hrtime.bigint() - referenceStart) / 1e6).toFixed(2));
    const referenceRequests = service.requests - referenceBefore;
    reference.service = service;

    let reusedRequests = 0;
    let executed = 0;
    let replayed = 0;
    const optimizedRuns = [];
    const reuseStart = process.hrtime.bigint();
    for (const scenario of plan) {
      const before = service.requests;
      const run = await runScenario(checkoutWorkflow, { input: INPUT, reference, scenario });
      reusedRequests += service.requests - before;
      executed += run.executed;
      replayed += run.replayed;
      const world = await readWorld(service, EXPECTED);
      optimizedRuns.push({
        scenario: scenario.name,
        mode: run.mode,
        outcome: run.outcome,
        reusedSteps: run.plan.reusableSteps,
        executed: run.executed,
        violations: world.violations,
        digest: world.digest,
        ledgerDigest: world.ledgerDigest,
      });
    }
    const reuseMs = Number((Number(process.hrtime.bigint() - reuseStart) / 1e6).toFixed(2));

    results.optimized = {
      referenceMs,
      referenceRequests,
      referenceSteps: reference.trace.length,
      scenariosMs: reuseMs,
      totalMs: Number((referenceMs + reuseMs).toFixed(2)),
      requests: referenceRequests + reusedRequests,
      operations: executed,
      replayedSteps: replayed,
      verdicts: optimizedRuns,
    };

    // ---- equivalence: same verdicts, same final state, same violations ----
    results.equivalence = baselineRuns.map((base, index) => ({
      scenario: base.scenario,
      sameOutcome: base.outcome === optimizedRuns[index].outcome,
      sameViolations: JSON.stringify(base.violations) === JSON.stringify(optimizedRuns[index].violations),
      baselineViolations: base.violations.map((v) => v.code),
      optimizedViolations: optimizedRuns[index].violations.map((v) => v.code),
      reusedSteps: optimizedRuns[index].reusedSteps,
      executed: optimizedRuns[index].executed,
    }));

    results.equivalenceHolds = results.equivalence.every((row) => row.sameOutcome && row.sameViolations);
    results.savings = {
      requestsPct: Number((100 * (1 - results.optimized.requests / results.baseline.requests)).toFixed(1)),
      operationsPct: Number((100 * (1 - results.optimized.operations / results.baseline.operations)).toFixed(1)),
      wallMsPct: Number((100 * (1 - results.optimized.totalMs / results.baseline.totalMs)).toFixed(1)),
    };

    // ---- timing, separated from the equivalence bookkeeping above ----
    results.timing = {
      baseline: await measure(async () => {
        for (const scenario of plan) {
          await seed(service);
          await runBaseline(checkoutWorkflow, { input: INPUT, service, scenario });
        }
      }, repetitions),
      optimized: await measure(async () => {
        await seed(service);
        const ref = await runReference(checkoutWorkflow, { input: INPUT, service });
        ref.service = service;
        for (const scenario of plan) await runScenario(checkoutWorkflow, { input: INPUT, reference: ref, scenario });
      }, repetitions),
    };
    results.timing.speedup = Number((results.timing.baseline.medianMs / results.timing.optimized.medianMs).toFixed(2));
    results.hardware = {
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpus: (await import('node:os')).cpus().length,
    };
    return results;
  } finally {
    await service.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = await runBenchmark();
  console.log(JSON.stringify(results, null, 2));
}
