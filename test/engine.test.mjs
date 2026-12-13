import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/service.mjs';
import { checkInvariants, VersionedStore } from '../src/core.mjs';
import {
  execute,
  planScenario,
  runBaseline,
  runReference,
  runScenario,
  readWorld,
  LostResponse,
} from '../src/engine.mjs';

const ORDER = { orderId: 'o1', amount: 500, maxAttempts: 3 };

/**
 * Reads an order, records an attempt, charges, and retries only on a transport
 * failure. This is the shape both targets describe: read state, mutate the world,
 * retry when the answer is lost.
 */
async function orderWorkflow(ops, input) {
  const order = await ops.read(`order:${input.orderId}`);
  await ops.write(`attempt:${input.orderId}`, { started: true });
  for (let attempt = 0; attempt < input.maxAttempts; attempt += 1) {
    try {
      await ops.charge(`charge:${input.orderId}`, order.amount);
      await ops.write(`receipt:${input.orderId}`, { paid: order.amount });
      return;
    } catch (error) {
      if (!(error instanceof LostResponse) && error.name !== 'InjectedFailure') throw error;
    }
  }
  await ops.write(`receipt:${input.orderId}`, { paid: false });
}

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
  await put('catalog:1', { sku: 'basic', price: 500 });
}

async function withService(fn) {
  const service = await startService();
  try {
    await seed(service);
    return await fn(service);
  } finally {
    await service.close();
  }
}

test('clean run commits exactly one effect and passes the oracle', async () => {
  await withService(async (service) => {
    const result = await runBaseline(orderWorkflow, { input: ORDER, service });
    assert.equal(result.outcome, 'completed');
    const world = await readWorld(service, EXPECTED);
    assert.deepEqual(world.violations, []);
  });
});

test('lost response after commit produces a duplicate charge the trace cannot see', async () => {
  await withService(async (service) => {
    const result = await runBaseline(orderWorkflow, {
      input: ORDER,
      service,
      scenario: { faults: { effects: ['drop-after-commit'] } },
    });
    assert.equal(result.outcome, 'completed', 'the workflow retried and finished');
    const world = await readWorld(service, EXPECTED);
    assert.equal(world.effects.length, 2, 'two committed charges');
    assert.deepEqual(world.violations.map((v) => v.code), ['duplicate-effect']);
  });
});

test('failure before commit does not duplicate the effect', async () => {
  await withService(async (service) => {
    await runBaseline(orderWorkflow, {
      input: ORDER,
      service,
      scenario: { faults: { effects: ['fail-before-commit'] } },
    });
    const world = await readWorld(service, EXPECTED);
    assert.equal(world.effects.length, 1);
    assert.deepEqual(world.violations, []);
  });
});

test('reuse is sound: same verdict and final state as a full run', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    // The charge fails before commit on the first attempt, so the workflow retries.
    // The prefix before the charge step is unaffected and must be reused.
    const scenario = { name: 'retry', faults: { effects: ['fail-before-commit'] } };

    const reused = await runScenario(orderWorkflow, { input: ORDER, reference, scenario });
    const reusedWorld = await readWorld(service, EXPECTED);

    await seed(service);
    const baseline = await runBaseline(orderWorkflow, { input: ORDER, service, scenario });
    const baselineWorld = await readWorld(service, EXPECTED);

    assert.equal(reused.mode, 'reused');
    assert.ok(reused.plan.reusableSteps > 0, 'some prefix was reused');
    assert.equal(baseline.outcome, reused.outcome);
    assert.equal(baselineWorld.digest, reusedWorld.digest, 'final state must match full execution');
    assert.deepEqual(reusedWorld.violations, baselineWorld.violations);
  });
});

test('a changed dependency invalidates the steps that read it', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    const plan = planScenario(reference, { changedKeys: ['order:o1'] });
    assert.equal(plan.firstInvalid, 0);
    assert.equal(plan.reasons[0].reason, 'changed-dependency');

    const reused = await runScenario(orderWorkflow, {
      input: ORDER,
      reference,
      scenario: { changedKeys: ['order:o1'], faults: { reads: { 'order:o1': { amount: 900 } } } },
    });
    assert.equal(reused.mode, 'full');

    await seed(service);
    const baseline = await runBaseline(orderWorkflow, {
      input: ORDER,
      service,
      scenario: { changedKeys: ['order:o1'], faults: { reads: { 'order:o1': { amount: 900 } } } },
    });
    assert.equal(baseline.outcome, reused.outcome);
    const world = await readWorld(service, [{ opId: 'charge:o1', amount: 900 }]);
    assert.deepEqual(world.violations, []);
  });
});

test('a dependency read after the change point keeps the earlier prefix reusable', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    const plan = planScenario(reference, { changedKeys: ['catalog:1'] });
    assert.equal(plan.firstInvalid, reference.trace.length, 'nothing read catalog:1');
    assert.equal(plan.reusableSteps, reference.trace.length);
  });
});

test('replay refuses a version that no longer matches', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    const stale = { ...(await service.versions()), 'order:o1': 999 };
    const result = await execute(orderWorkflow, {
      input: ORDER,
      service,
      replay: { trace: reference.trace, until: 2, versions: stale },
    });
    // The reuse proof failed; the run must report divergence, never a clean pass.
    assert.equal(result.outcome, 'diverged');
    assert.equal(result.error, 'Divergence');
  });
});

test('a faulty effect at step k is replayed up to k and no further', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, {
      input: ORDER,
      service,
      faults: { effects: ['fail-before-commit'] },
    });
    const secondEffect = reference.trace.filter((step) => step.kind === 'effect')[1];
    const plan = planScenario(reference, { faults: { effects: [null, 'drop-after-commit'] } });
    assert.equal(plan.firstInvalid, secondEffect.i);
    assert.equal(plan.reasons[0].reason, 'faulted-effect');
  });
});

test('a fault the recording never reached forces a full run instead of a vacuous pass', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    const plan = planScenario(reference, { faults: { effects: [null, 'drop-after-commit'] } });
    assert.equal(plan.firstInvalid, 0);
    assert.equal(plan.reasons[0].reason, 'fault-not-in-recording');
  });
});

test('branches are isolated from each other', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });

    const first = await runScenario(orderWorkflow, {
      input: ORDER,
      reference,
      scenario: { faults: { effects: ['fail-before-commit'] } },
    });
    const firstWorld = await readWorld(service, EXPECTED);

    const second = await runScenario(orderWorkflow, {
      input: ORDER,
      reference,
      scenario: { faults: { effects: ['drop-after-commit'] } },
    });
    const secondWorld = await readWorld(service, EXPECTED);

    assert.equal(firstWorld.effects.length, 1);
    assert.equal(secondWorld.effects.length, 2);
    // The state store ends up identical; the divergence is in the effect ledger.
    assert.notEqual(secondWorld.ledgerDigest, firstWorld.ledgerDigest);
  });
});

test('unknown dependency metadata forces a full run', async () => {
  await withService(async (service) => {
    const reference = await runReference(orderWorkflow, { input: ORDER, service });
    reference.unknown = true;
    const plan = planScenario(reference, {});
    assert.equal(plan.firstInvalid, 0);
    assert.equal(plan.reasons[0].reason, 'unknown-dependency');
  });
});

test('snapshots do not observe later writes (structural sharing, no aliasing)', () => {
  const base = VersionedStore.fromObject({ a: 1 });
  const forked = base.set('b', 2);
  const later = forked.set('a', 3);
  assert.equal(base.get('a').value, 1);
  assert.equal(forked.get('a').value, 1);
  assert.equal(later.get('a').value, 3);
  assert.equal(base.get('b'), undefined);
  assert.notEqual(base.digest(), forked.digest());
});

test('the oracle is what catches the duplicate, not the HTTP status', () => {
  const ledger = [
    { opId: 'charge:o1', amount: 500 },
    { opId: 'charge:o1', amount: 500 },
  ];
  const violations = checkInvariants({ ledger, expected: EXPECTED });
  assert.equal(violations[0].code, 'duplicate-effect');
  // Mutation check: the defect must not be visible if the oracle is blinded.
  const blinded = checkInvariants({ ledger: [], expected: [] });
  assert.deepEqual(blinded, []);
});
