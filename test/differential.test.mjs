/**
 * Differential and adversarial correctness testing.
 *
 * Randomized dependency graphs: for each trial a workflow is generated from a seeded RNG,
 * executed in full (reference), then executed incrementally under a randomized perturbation.
 * The incremental verdict must be identical to a fresh full run: same outcome, same final
 * state digest, same ledger digest, same oracle violations.
 *
 * Every correctness defect found during development is pinned as an explicit regression test
 * at the bottom, so reuse can never hide a failure or produce a vacuous pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from '../src/service.mjs';
import {
  execute,
  planScenario,
  runBaseline,
  runReference,
  runScenario,
  readWorld,
  LostResponse,
} from '../src/engine.mjs';

/** Deterministic RNG so a failing trial is reproducible from its seed. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = ['order:a', 'order:b', 'order:c', 'catalog:x', 'catalog:y'];

async function seedWorld(service) {
  await service.reset();
  const put = (key, value) =>
    fetch(`${service.url}/kv/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    });
  await put('order:a', { amount: 100 });
  await put('order:b', { amount: 200 });
  await put('order:c', { amount: 300 });
  await put('catalog:x', { price: 10 });
  await put('catalog:y', { price: 20 });
}

/**
 * Builds a workflow from a random plan. Divergent execution is real: when a read value
 * carries `divert: true`, the workflow takes a different path than the plan's tail.
 */
function makeWorkflow(rng, stepCount) {
  const ops = [];
  for (let i = 0; i < stepCount; i += 1) {
    const roll = rng();
    if (roll < 0.4) ops.push({ op: 'read', key: KEYS[Math.floor(rng() * KEYS.length)] });
    else if (roll < 0.7) ops.push({ op: 'write', key: `w:${i}` });
    else ops.push({ op: 'charge', opId: `charge:${i}`, amount: 50 + i });
  }

  const workflow = async (api, input) => {
    let last = 0;
    for (const [index, step] of ops.entries()) {
      if (step.op === 'read') {
        const value = await api.read(step.key);
        last = value.amount ?? value.price ?? 0;
        if (value.divert === true) {
          // Divergent tail: different operations than the plan predicted.
          await api.write('w:diverted', { at: index });
          await api.charge('charge:diverted', 1);
          return;
        }
      } else if (step.op === 'write') {
        await api.write(step.key, { last });
      } else {
        for (let attempt = 0; attempt < input.maxAttempts; attempt += 1) {
          try {
            await api.charge(step.opId, step.amount);
            break;
          } catch (error) {
            if (error instanceof LostResponse || error.name === 'InjectedFailure') {
              if (attempt === input.maxAttempts - 1) {
                await api.write(`failed:${step.opId}`, { last });
                return;
              }
              continue;
            }
            throw error;
          }
        }
      }
    }
  };

  const expectedEffects = ops.filter((step) => step.op === 'charge').map((step) => ({ opId: step.opId, amount: step.amount }));
  return { workflow, expectedEffects, ops };
}

/** Only the charges actually reached are expected; the oracle treats extras as violations. */
function expectedFor(ledger) {
  return ledger.map((effect) => ({ opId: effect.opId, amount: effect.amount }));
}

const TRIALS = Number(process.env.DIFFERENTIAL_TRIALS ?? 120);

test(`differential: ${TRIALS} randomized trials, incremental == full`, async () => {
  const service = await startService();
  const mismatches = [];
  try {
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const rng = mulberry32(1000 + trial);
      const { workflow } = makeWorkflow(rng, 4 + Math.floor(rng() * 6));
      const input = { maxAttempts: 2 };

      await seedWorld(service);
      const reference = await runReference(workflow, { input, service });

      // Random perturbation: changed keys, an injected effect fault, or neither.
      const changedKeys = KEYS.filter(() => rng() < 0.25);
      const faultRoll = rng();
      const fault = faultRoll < 0.2 ? 'fail-before-commit' : faultRoll < 0.35 ? 'drop-after-commit' : null;
      const scenario = {
        changedKeys,
        faults: { effects: fault ? [fault] : {} },
      };
      if (changedKeys.length > 0 && rng() < 0.5) {
        scenario.faults.reads = Object.fromEntries(changedKeys.map((key) => [key, { amount: 901, price: 77 }]));
      }

      const incremental = await runScenario(workflow, { input, reference, scenario });
      const incrementalWorld = await readWorld(service, []);

      await seedWorld(service);
      const full = await runBaseline(workflow, { input, service, scenario });
      const fullWorld = await readWorld(service, []);

      // Strictest comparison: same outcome, same final state, same effect ledger, and the
      // same oracle output (with an empty expectation, every ledger entry is reported, so
      // this equality also pins the ledger contents).
      const same =
        incremental.outcome === full.outcome &&
        JSON.stringify(incrementalWorld.values) === JSON.stringify(fullWorld.values) &&
        JSON.stringify(incrementalWorld.effects) === JSON.stringify(fullWorld.effects) &&
        JSON.stringify(incrementalWorld.violations) === JSON.stringify(fullWorld.violations);

      if (!same) {
        mismatches.push({
          trial,
          mode: incremental.mode,
          reused: incremental.plan.reusableSteps,
          planReason: incremental.plan.reasons[0],
          incremental: {
            outcome: incremental.outcome,
            digest: incrementalWorld.digest,
            ledgerDigest: incrementalWorld.ledgerDigest,
            effects: incrementalWorld.effects,
            violations: incrementalWorld.violations,
          },
          full: {
            outcome: full.outcome,
            digest: fullWorld.digest,
            ledgerDigest: fullWorld.ledgerDigest,
            effects: fullWorld.effects,
            violations: fullWorld.violations,
          },
          scenario,
        });
      }
    }
    // The ledger lives on the service; read it once for the report.
    assert.deepEqual(mismatches, [], `incremental disagreed with full execution: ${JSON.stringify(mismatches.slice(0, 3), null, 2)}`);
  } finally {
    await service.close();
  }
});

test('regression: a fault the recording never reached forces a full run (no vacuous pass)', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const { workflow } = makeWorkflow(mulberry32(7), 3);
    const reference = await runReference(workflow, { input: { maxAttempts: 1 }, service });
    const plan = planScenario(reference, { faults: { effects: [null, 'drop-after-commit'] } });
    assert.equal(plan.firstInvalid, 0);
    assert.equal(plan.reasons[0].reason, 'fault-not-in-recording');
  } finally {
    await service.close();
  }
});

test('regression: reuse cannot hide a failure caused by a stale read', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    // The workflow fails when it sees amount 901. The change must invalidate the prefix,
    // so the failure is observed rather than replayed away.
    const workflow = async (api) => {
      const order = await api.read('order:a');
      await api.charge('charge:a', order.amount);
      if (order.amount > 900) await api.write('flagged', { over: true });
    };
    const reference = await runReference(workflow, { input: {}, service });
    const scenario = { changedKeys: ['order:a'], faults: { reads: { 'order:a': { amount: 901 } } } };
    const reused = await runScenario(workflow, { input: {}, reference, scenario });

    assert.equal(reused.mode, 'full', 'a changed dependency must not be reused');
    const world = await readWorld(service, [{ opId: 'charge:a', amount: 901 }]);
    assert.deepEqual(world.violations, []);
  } finally {
    await service.close();
  }
});

test('regression: an externally changed dependency after restore is caught by the version guard', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api) => {
      const order = await api.read('order:a');
      await api.write('mirror', { amount: order.amount });
      await api.write('second', { ok: true });
    };
    const reference = await runReference(workflow, { input: {}, service });

    // Restore the base, then mutate a key the replay prefix reads, without declaring it.
    await service.restore(reference.base.id);
    await fetch(`${service.url}/kv/order%3Aa`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: { amount: 999 } }),
    });

    // The planner does not know about the change, so the replay guard must catch it.
    const result = await execute(workflow, {
      input: {},
      service,
      replay: { trace: reference.trace, until: 2, versions: await service.versions() },
    });
    assert.equal(result.outcome, 'diverged', 'the stale read must not be silently replayed');
    assert.equal(result.error, 'Divergence');
  } finally {
    await service.close();
  }
});

test('regression: restore isolates a scenario from pre-existing state drift', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api) => {
      const order = await api.read('order:a');
      await api.write('mirror', { amount: order.amount });
    };
    const reference = await runReference(workflow, { input: {}, service });

    // Drift the world, then run the scenario: the restore discards the drift, so the
    // scenario sees the recorded world. Assert the documented semantics, not a wish.
    await fetch(`${service.url}/kv/order%3Aa`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: { amount: 777 } }),
    });
    const result = await runScenario(workflow, { input: {}, reference, scenario: {} });
    const state = await service.state();
    assert.equal(result.outcome, 'completed');
    assert.equal(state.state.mirror.amount, 100, 'restore must discard drift that happened before it');
  } finally {
    await service.close();
  }
});

test('regression: concurrent branches keep independent worlds', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api, input) => {
      await api.write(`branch:${input.id}`, { id: input.id });
      await api.read(`branch:${input.id}`);
    };
    const reference = await runReference(workflow, { input: { id: 'a' }, service });
    const first = await runScenario(workflow, { input: { id: 'a' }, reference, scenario: {} });
    const afterFirst = await service.state();
    const second = await runScenario(workflow, { input: { id: 'b' }, reference, scenario: {} });
    const afterSecond = await service.state();

    assert.equal(first.outcome, 'completed');
    assert.equal(second.outcome, 'completed');
    assert.ok(afterFirst.state['branch:a']);
    assert.equal(afterSecond.state['branch:a'], undefined, 'the second branch must not inherit the first');
    assert.ok(afterSecond.state['branch:b']);
  } finally {
    await service.close();
  }
});

test('regression: changed workflow input invalidates the recording', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api, input) => {
      await api.write(`branch:${input.id}`, { id: input.id });
      await api.read(`branch:${input.id}`);
    };
    const reference = await runReference(workflow, { input: { id: 'a' }, service });

    // Same trace shape, different input: the recorded actions belong to input a.
    const plan = planScenario(reference, { input: { id: 'b' } });
    assert.equal(plan.firstInvalid, 0);
    assert.equal(plan.reasons[0].reason, 'changed-input');

    const reused = await runScenario(workflow, { input: { id: 'b' }, reference, scenario: {} });
    assert.equal(reused.mode, 'full', 'a different input must not reuse the recording');
    const state = await service.state();
    assert.ok(state.state['branch:b'], 'the new input must produce its own state');
    assert.equal(state.state['branch:a'], undefined, 'the old input state must not be replayed in');
  } finally {
    await service.close();
  }
});

test('regression: missing metadata is treated as unknown, never as a hit', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api) => {
      await api.read('order:a');
      await api.charge('charge:a', 100);
    };
    const reference = await runReference(workflow, { input: {}, service });
    // Two ways metadata can be absent: an explicit flag, or a recording with no trace.
    for (const [label, mutated] of [
      ['explicit-unknown', { ...reference, unknown: true }],
      ['absent-trace', { ...reference, trace: undefined }],
    ]) {
      const plan = planScenario(mutated, {});
      assert.equal(plan.firstInvalid, 0, `metadata ${label} must force a full run`);
      assert.equal(plan.reasons[0].reason, 'unknown-dependency');
    }
  } finally {
    await service.close();
  }
});

test('regression: duplicate effect after a lost response is reported, not swallowed', async () => {
  const service = await startService();
  try {
    await seedWorld(service);
    const workflow = async (api) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await api.charge('charge:dup', 100);
          return;
        } catch (error) {
          if (!(error instanceof LostResponse)) throw error;
        }
      }
    };
    await runBaseline(workflow, { input: {}, service, scenario: { faults: { effects: ['drop-after-commit'] } } });
    const world = await readWorld(service, [{ opId: 'charge:dup', amount: 100 }]);
    assert.equal(world.effects.length, 2);
    assert.deepEqual(world.violations.map((violation) => violation.code), ['duplicate-effect']);
  } finally {
    await service.close();
  }
});
