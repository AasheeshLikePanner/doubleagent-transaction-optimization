/**
 * Workload evaluation: full execution vs incremental execution.
 *
 * Sweeps shared prefix length, number of alternatives, state size, dependency invalidation
 * rate, and snapshot/restore cost. Measures wall time, CPU, memory, requests, operations,
 * throughput and correctness. Includes cold-start cost and the cases where incremental
 * execution is slower.
 *
 * The baseline is plain full execution against the same service with the same oracle. Nothing
 * is slowed down artificially: both paths use the same HTTP service and the same workflow.
 *
 * Run: node bench/workloads.mjs > bench/workloads.json
 */
import { startService } from '../src/service.mjs';
import { runBaseline, runReference, runScenario, readWorld, LostResponse } from '../src/engine.mjs';

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const round = (value, digits = 2) => Number(value.toFixed(digits));

function cpuMs() {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

async function measure(fn, repetitions = 5) {
  const wall = [];
  const cpu = [];
  const rss = [];
  let requests = 0;
  let operations = 0;
  let last;
  for (let i = 0; i < repetitions; i += 1) {
    const rssBefore = process.memoryUsage().rss;
    const cpuBefore = cpuMs();
    const start = process.hrtime.bigint();
    last = await fn();
    wall.push(Number(process.hrtime.bigint() - start) / 1e6);
    cpu.push(cpuMs() - cpuBefore);
    rss.push(process.memoryUsage().rss - rssBefore);
    requests += last.requests ?? 0;
    operations += last.operations ?? 0;
  }
  return {
    wallMs: round(median(wall)),
    cpuMs: round(median(cpu)),
    rssDeltaMb: round(median(rss) / 1024 / 1024, 2),
    requests: round(requests / repetitions, 1),
    operations: round(operations / repetitions, 1),
    throughputPerSec: round((repetitions * 1000) / wall.reduce((a, b) => a + b, 0), 2),
    last,
  };
}

async function put(service, key, value) {
  await fetch(`${service.url}/kv/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });
}

async function seed(service, stateKeys, valueBytes) {
  await service.reset();
  const payload = 'x'.repeat(Math.max(1, valueBytes));
  for (let i = 0; i < stateKeys; i += 1) {
    await put(service, `order:${i}`, { amount: 100 + i, pad: payload });
  }
}

/** A workflow of `steps` operations over a shared prefix. Reads dominate early. */
function makeWorkflow(steps, stateKeys) {
  return async (api, input) => {
    const touched = [];
    for (let i = 0; i < steps; i += 1) {
      const key = `order:${i % stateKeys}`;
      if (i % 3 === 0) {
        const value = await api.read(key);
        touched.push(value.amount);
      } else if (i % 3 === 1) {
        await api.write(`w:${input.tag}:${i}`, { last: touched.at(-1) ?? 0 });
      } else {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await api.charge(`charge:${input.tag}:${i}`, 10 + i);
            break;
          } catch (error) {
            if (!(error instanceof LostResponse) && error.name !== 'InjectedFailure') throw error;
          }
        }
      }
    }
  };
}

/**
 * Scenario set. Invalidating scenarios change a key the workflow actually reads at step 0
 * (`order:0`), so "invalidating" means the reusable prefix really is empty. Scenarios that
 * changed keys nobody reads would not sweep invalidation at all.
 */
function makeScenarios(alternatives, invalidating, stateKeys) {
  return Array.from({ length: alternatives }, (_, index) => {
    if (index < invalidating) {
      return {
        name: `inv-${index}`,
        changedKeys: ['order:0'],
        faults: { reads: { 'order:0': { amount: 999, pad: 'changed' } } },
      };
    }
    return { name: `alt-${index}`, faults: index % 4 === 0 ? { effects: ['fail-before-commit'] } : {} };
  });
}

const service = await startService();
const results = {
  hardware: {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpus: (await import('node:os')).cpus().length,
  },
  snapshotScaling: [],
  prefixLength: [],
  alternatives: [],
  invalidationRate: [],
  worstCase: {},
  coldStart: {},
  correctness: { trials: 0, mismatches: [] },
};

try {
  // ---- A. snapshot and restore cost vs state size -------------------------
  // Structural sharing should make a snapshot O(1) regardless of world size.
  for (const stateKeys of [10, 100, 1000, 5000]) {
    await seed(service, stateKeys, 64);
    const snapMs = [];
    const restoreMs = [];
    const ids = [];
    for (let i = 0; i < 15; i += 1) {
      const start = process.hrtime.bigint();
      const snap = await service.snapshot();
      snapMs.push(Number(process.hrtime.bigint() - start) / 1e6);
      ids.push(snap.id);
    }
    for (const id of ids) {
      const start = process.hrtime.bigint();
      await service.restore(id);
      restoreMs.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    const state = await service.state();
    results.snapshotScaling.push({
      stateKeys,
      logicalStateKb: round(JSON.stringify(state.state).length / 1024, 1),
      snapshotMs: round(median(snapMs), 3),
      restoreMs: round(median(restoreMs), 3),
    });
  }

  // ---- B. shared prefix length -------------------------------------------
  for (const steps of [4, 8, 16, 32, 64]) {
    const stateKeys = 20;
    const workflow = makeWorkflow(steps, stateKeys);
    const alternatives = 4;
    const scenarios = makeScenarios(alternatives, 1, stateKeys);
    const input = { tag: 'p' };

    const baseline = await measure(async () => {
      let requests = 0;
      let operations = 0;
      let verdicts = [];
      for (const scenario of scenarios) {
        await seed(service, stateKeys, 64);
        const before = service.requests;
        const run = await runBaseline(workflow, { input, service, scenario });
        requests += service.requests - before;
        operations += run.trace.length;
        const world = await readWorld(service, []);
        verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
      }
      return { requests, operations, verdicts };
    });

    const optimized = await measure(async () => {
      let requests = 0;
      let operations = 0;
      const verdicts = [];
      await seed(service, stateKeys, 64);
      const before = service.requests;
      const reference = await runReference(workflow, { input, service });
      for (const scenario of scenarios) {
        const run = await runScenario(workflow, { input, reference, scenario });
        operations += run.executed;
        const world = await readWorld(service, []);
        verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
      }
      requests += service.requests - before;
      return { requests, operations, verdicts };
    });

    const sameVerdicts = JSON.stringify(baseline.last.verdicts) === JSON.stringify(optimized.last.verdicts);
    results.correctness.trials += 1;
    if (!sameVerdicts) {
      results.correctness.mismatches.push({ config: `prefix-${steps}`, baseline: baseline.last.verdicts, optimized: optimized.last.verdicts });
    }
    results.prefixLength.push({
      steps,
      alternatives,
      baseline: { wallMs: baseline.wallMs, cpuMs: baseline.cpuMs, requests: baseline.requests, operations: baseline.operations },
      optimized: { wallMs: optimized.wallMs, cpuMs: optimized.cpuMs, requests: optimized.requests, operations: optimized.operations },
      speedup: baseline.wallMs > 0 ? round(baseline.wallMs / optimized.wallMs) : null,
      operationReductionPct: round(100 * (1 - optimized.last.operations / Math.max(1, baseline.last.operations)), 1),
      sameVerdicts,
    });
  }

  // ---- C. number of alternatives (amortisation of the reference run) -----
  {
    const steps = 16;
    const stateKeys = 20;
    const workflow = makeWorkflow(steps, stateKeys);
    const input = { tag: 'a' };
    for (const alternatives of [1, 2, 4, 8, 16, 32]) {
      const scenarios = makeScenarios(alternatives, 1, stateKeys);
      const baseline = await measure(async () => {
        let requests = 0;
        let operations = 0;
        const verdicts = [];
        for (const scenario of scenarios) {
          await seed(service, stateKeys, 64);
          const before = service.requests;
          const run = await runBaseline(workflow, { input, service, scenario });
          requests += service.requests - before;
          operations += run.trace.length;
          const world = await readWorld(service, []);
          verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
        }
        return { requests, operations, verdicts };
      }, 3);
      const optimized = await measure(async () => {
        await seed(service, stateKeys, 64);
        const before = service.requests;
        const reference = await runReference(workflow, { input, service });
        let operations = 0;
        const verdicts = [];
        for (const scenario of scenarios) {
          const run = await runScenario(workflow, { input, reference, scenario });
          operations += run.executed;
          const world = await readWorld(service, []);
          verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
        }
        return { requests: service.requests - before, operations, verdicts };
      }, 3);

      const sameVerdicts = JSON.stringify(baseline.last.verdicts) === JSON.stringify(optimized.last.verdicts);
      results.correctness.trials += 1;
      if (!sameVerdicts) results.correctness.mismatches.push({ config: `alt-${alternatives}`, baseline: baseline.last.verdicts, optimized: optimized.last.verdicts });
      results.alternatives.push({
        alternatives,
        baselineMs: baseline.wallMs,
        optimizedMs: optimized.wallMs,
        speedup: baseline.wallMs > 0 ? round(baseline.wallMs / optimized.wallMs) : null,
        sameVerdicts,
      });
    }
  }

  // ---- D. dependency invalidation rate -----------------------------------
  {
    const steps = 16;
    const stateKeys = 20;
    const workflow = makeWorkflow(steps, stateKeys);
    const input = { tag: 'd' };
    for (const alternatives of [8]) {
      for (const invalidating of [0, 1, 2, 4, 6, 8]) {
        const scenarios = makeScenarios(alternatives, invalidating, stateKeys);
        const baseline = await measure(async () => {
          let operations = 0;
          const verdicts = [];
          for (const scenario of scenarios) {
            await seed(service, stateKeys, 64);
            const run = await runBaseline(workflow, { input, service, scenario });
            operations += run.trace.length;
            const world = await readWorld(service, []);
            verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
          }
          return { operations, verdicts, requests: 0 };
        }, 3);
        const optimized = await measure(async () => {
          await seed(service, stateKeys, 64);
          const reference = await runReference(workflow, { input, service });
          let operations = 0;
          const verdicts = [];
          for (const scenario of scenarios) {
            const run = await runScenario(workflow, { input, reference, scenario });
            operations += run.executed;
            const world = await readWorld(service, []);
            verdicts.push(`${run.outcome}:${world.violations.map((v) => v.code).sort().join('|')}`);
          }
          return { operations, verdicts, requests: 0 };
        }, 3);
        const sameVerdicts = JSON.stringify(baseline.last.verdicts) === JSON.stringify(optimized.last.verdicts);
        results.correctness.trials += 1;
        if (!sameVerdicts) results.correctness.mismatches.push({ config: `inv-${invalidating}`, baseline: baseline.last.verdicts, optimized: optimized.last.verdicts });
        const row = {
          alternatives,
          invalidating,
          invalidatingPct: round((100 * invalidating) / alternatives, 0),
          baselineMs: baseline.wallMs,
          optimizedMs: optimized.wallMs,
          speedup: baseline.wallMs > 0 ? round(baseline.wallMs / optimized.wallMs) : null,
          operationReductionPct: round(100 * (1 - optimized.last.operations / Math.max(1, baseline.last.operations)), 1),
          sameVerdicts,
        };
        results.invalidationRate.push(row);
        if (row.speedup !== null && row.speedup < 1) results.worstCase.invalidation = row;
      }
    }
  }

  // ---- E. worst case: invalidation at the first step ---------------------
  {
    const steps = 16;
    const stateKeys = 20;
    const workflow = makeWorkflow(steps, stateKeys);
    const input = { tag: 'w' };
    // Change the first key the workflow reads: nothing before it can be reused.
    const scenarios = [{ name: 'first-step-invalidation', changedKeys: ['order:0'], faults: { reads: { 'order:0': { amount: 999, pad: 'changed' } } } }];
    const baseline = await measure(async () => {
      await seed(service, stateKeys, 64);
      const run = await runBaseline(workflow, { input, service, scenario: scenarios[0] });
      return { operations: run.trace.length, requests: 0 };
    }, 5);
    const optimized = await measure(async () => {
      await seed(service, stateKeys, 64);
      const reference = await runReference(workflow, { input, service });
      const run = await runScenario(workflow, { input, reference, scenario: scenarios[0] });
      return { operations: run.executed, requests: 0 };
    }, 5);
    results.worstCase.firstStepInvalidation = {
      baselineMs: baseline.wallMs,
      optimizedMs: optimized.wallMs,
      speedup: round(baseline.wallMs / optimized.wallMs),
      note: 'optimized pays the reference run and then executes the whole workflow',
    };
  }

  // ---- F. cold start: cost of the reference recording --------------------
  {
    const steps = 16;
    const stateKeys = 20;
    const workflow = makeWorkflow(steps, stateKeys);
    const cold = await measure(async () => {
      await seed(service, stateKeys, 64);
      const before = service.requests;
      const reference = await runReference(workflow, { input: { tag: 'c' }, service });
      return { requests: service.requests - before, operations: reference.trace.length, snapshots: reference.snapshots.length };
    }, 5);
    results.coldStart = {
      referenceMs: cold.wallMs,
      requests: cold.requests,
      snapshotsPerRun: cold.last.snapshots,
      note: 'paid once per recording; amortised over the alternatives that reuse it',
    };
  }
} finally {
  await service.close();
}

results.correctness.ok = results.correctness.mismatches.length === 0;
console.log(JSON.stringify(results, null, 2));
