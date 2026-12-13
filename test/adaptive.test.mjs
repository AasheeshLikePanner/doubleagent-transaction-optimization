import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalService } from '../src/local-service.mjs';
import { startService } from '../src/service.mjs';
import { runReference, readWorld, planScenario, execute, distinctDepsOf } from '../src/engine.mjs';
import { CostModel, runAdaptive, distinctDeps } from '../src/adaptive.mjs';

const WORLD = { 'order/0/amount': { amount: 500 }, 'order/1/amount': { amount: 700 } };

async function workflow(ops) {
  const a = await ops.read('order/0/amount');
  const b = await ops.read('order/1/amount');
  await ops.write('w/audit', { a: a.amount, b: b.amount });
  await ops.charge('charge:1', a.amount);
}

const service = () => createLocalService({ initial: structuredClone(WORLD) });

test('fork() cost does not grow with the snapshots held by the parent', () => {
  const sample = (snapshots) => {
    const svc = service();
    for (let i = 0; i < snapshots; i += 1) svc.snapshot();
    for (let i = 0; i < 100; i += 1) svc.fork(); // warm
    const runs = [];
    for (let i = 0; i < 2000; i += 1) {
      const start = process.hrtime.bigint();
      svc.fork();
      runs.push(Number(process.hrtime.bigint() - start));
    }
    runs.sort((a, b) => a - b);
    return runs[Math.floor(runs.length / 2)];
  };
  const small = sample(0);
  const large = sample(5000);
  // The old implementation copied the parent's snapshot map, so this ratio grew with
  // snapshot count (0.33us -> 177us). It must now stay flat.
  assert.ok(large < small * 4 + 2000, `fork cost grew with snapshots: ${small}ns -> ${large}ns`);
});

test('a fork can resume from a checkpoint its parent took before forking', async () => {
  const svc = service();
  const reference = await runReference(workflow, { input: {}, service: svc });
  const branch = svc.fork();
  // A checkpoint in the middle of the recording must be reachable from the branch.
  await branch.restore(reference.snapshots[1].id);
  const state = await branch.state();
  assert.ok(state.size >= 1);
});

test('snapshots taken by a parent after a fork remain isolated from the branch', async () => {
  const svc = service();
  const branch = svc.fork();
  await svc.write('parent/only', { v: 1 });
  const parentState = await svc.state();
  const branchState = await branch.state();
  assert.ok(parentState.state['parent/only'], 'parent sees its own write');
  assert.equal(branchState.state['parent/only'], undefined, 'branch must not see the parent write');
});

test('adaptive picks reuse when steps are expensive and the prefix is long', async () => {
  const svc = service();
  // Simulate expensive steps: a recording whose measured duration is large per step.
  const reference = await runReference(workflow, { input: {}, service: svc });
  reference.durationMs = 500; // 125 ms/step, as a browser or network workflow would be

  const model = new CostModel();
  model.calibrate(svc, reference);
  const plan = planScenario(reference, { faults: {} });
  const estimate = model.estimate(reference, plan);
  assert.equal(model.choose(estimate, plan), 'reuse');
  assert.ok(estimate.reuse < estimate.full);
});

test('adaptive picks full when steps are cheap and nothing can be reused', async () => {
  const svc = service();
  const reference = await runReference(workflow, { input: {}, service: svc });
  reference.durationMs = 0.005; // 1 us/step: in-process work

  const model = new CostModel();
  model.calibrate(svc, reference);
  // Change the first dependency, so no step is reusable.
  const plan = planScenario(reference, { changedKeys: ['order/0/amount'], faults: { reads: { 'order/0/amount': { amount: 9 } } } });
  assert.equal(plan.reusableSteps, 0);
  const estimate = model.estimate(reference, plan);
  assert.equal(model.choose(estimate, plan), 'full', 'zero reusable steps must never choose reuse');
});

test('a wrong cost estimate changes cost, never the verdict', async () => {
  const expensive = service();
  const reference = await runReference(workflow, { input: {}, service: expensive });
  const scenario = { changedKeys: ['order/1/amount'], faults: { reads: { 'order/1/amount': { amount: 999 } } } };

  // Same recording, two deliberately wrong models: one biased to reuse, one to full.
  // Both calibrate against the recording's own service, since that is where its checkpoints live.
  const forceReuse = new CostModel({ margin: -1e9 });
  const forceFull = new CostModel({ margin: 1e9 });
  forceReuse.calibrate(expensive, reference);
  forceFull.calibrate(expensive, reference);

  reference.durationMs = 1;
  const viaReuse = await runAdaptive(workflow, { input: {}, reference, scenario, costModel: forceReuse });
  const viaFull = await runAdaptive(workflow, { input: {}, reference, scenario, costModel: forceFull });

  assert.equal(viaReuse.strategy, 'reuse');
  assert.equal(viaFull.strategy, 'full');
  assert.equal(viaReuse.outcome, viaFull.outcome, 'strategy must not change the verdict');

  const worldReuse = await readWorld(expensive, []);
  assert.equal(viaReuse.outcome, 'completed');
  assert.equal(worldReuse.effects.filter((e) => e.opId === 'charge:1').length, 1);
});

test('adaptive never reports reuse for a plan that reuses nothing', async () => {
  const svc = service();
  const reference = await runReference(workflow, { input: {}, service: svc });
  const model = new CostModel();
  model.calibrate(svc, reference);
  const plan = planScenario(reference, { changedKeys: ['order/0/amount'], faults: { reads: { 'order/0/amount': { amount: 9 } } } });
  const estimate = model.estimate(reference, plan);
  assert.equal(estimate.remaining, reference.trace.length);
  assert.equal(model.choose(estimate, plan), 'full');
});

test('batched validation agrees with individual reads and reflects changes', async () => {
  const svc = await startService();
  try {
    await svc.write('order/0/amount', { amount: 1 });
    const deps = [
      ['k:order/0/amount', { kind: 'key', key: 'order/0/amount' }],
      ['r:order/', { kind: 'range', prefix: 'order/' }],
    ];
    const batch = await svc.validateBatch(deps);
    const single = await svc.read('order/0/amount');
    assert.equal(batch.get('k:order/0/amount'), single.version, 'batch must agree with a point read');
    assert.equal(batch.get('r:order/'), await svc.prefixVersion('order/'), 'batch must agree on ranges');

    await svc.write('order/0/amount', { amount: 2 });
    const after = await svc.validateBatch(deps);
    assert.notEqual(after.get('k:order/0/amount'), batch.get('k:order/0/amount'), 'a write must move the version');
    assert.notEqual(after.get('r:order/'), batch.get('r:order/'), 'a write must move the range version');
  } finally {
    await svc.close();
  }
});

test('a batched answer that disagrees with the recording still diverges', async () => {
  // Batching only changes how the live versions are fetched; it must not weaken the check.
  const svc = service();
  const reference = await runReference(workflow, { input: {}, service: svc });
  const entries = distinctDepsOf(reference.trace, reference.trace.length);

  // Mutate after the recording, then build the "batched" answer from that mutated world.
  await svc.write('order/0/amount', { amount: 12345 });
  const live = new Map(entries.map(([id, dep]) => [id, svc.versionOf(dep)]));

  const result = await execute(workflow, {
    input: {},
    service: svc,
    replay: {
      trace: reference.trace,
      until: reference.trace.length,
      guard: (dep) => live.get(dep.kind === 'range' ? `r:${dep.prefix}` : `k:${dep.key}`),
    },
  });
  assert.equal(result.outcome, 'diverged', 'a changed dependency must not be replayed');
});
