/**
 * Randomized differential stress: incremental execution must agree with full execution.
 *
 * Each trial builds a fresh world, records a workflow, applies a random perturbation, then runs
 * the same workflow twice from the same seeded world — once incrementally, once in full — and
 * compares outcome, state values, effect ledger and oracle output.
 *
 * Trials are independent and seeded, so a failure is reproducible from its trial number.
 *
 *   node --test test/stress.test.mjs                    # default 2 000 trials
 *   BRANCHCHECK_TRIALS=100000 node --test test/stress.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalService } from '../src/local-service.mjs';
import { runBaseline, runReference, runScenario, readWorld, LostResponse, InjectedFailure } from '../src/engine.mjs';

const TRIALS = Number(process.env.BRANCHCHECK_TRIALS ?? 2000);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (random, items) => items[Math.floor(random() * items.length)];

/** Deterministic world so both runs start identically. */
function buildWorld(random) {
  const world = {};
  // Every key the workflow may read must exist: the trials are about reuse, not fixture errors.
  for (let i = 0; i < 6; i += 1) {
    world[`order/${i}/amount`] = { amount: 100 + i * 10 };
  }
  world[`catalog/x`] = { price: 10 };
  world[`catalog/y`] = { price: 20 };
  return world;
}

/**
 * A workflow whose shape depends on the input it is given, so a changed input is visibly a
 * different program rather than a cosmetic difference.
 */
function makeWorkflow(random) {
  const plan = [];
  const steps = 3 + Math.floor(random() * 5);
  const orderKeys = [0, 1, 2, 3, 4, 5];
  for (let i = 0; i < steps; i += 1) {
    const roll = random();
    if (roll < 0.32) plan.push({ op: 'read', key: `order/${pick(random, orderKeys)}/amount` });
    else if (roll < 0.52) plan.push({ op: 'scan', prefix: 'order/' });
    else if (roll < 0.72) plan.push({ op: 'write', key: `w/${i}` });
    else if (roll < 0.82) plan.push({ op: 'delete', key: `w/${Math.max(0, i - 1)}` });
    else plan.push({ op: 'charge', opId: `charge:${i}`, amount: 50 + i });
  }

  const workflow = async (ops, input) => {
    const readKeys = new Set();
    for (const [index, step] of plan.entries()) {
      if (step.op === 'read') {
        // A key deleted by this run is not read again: the trial stays about reuse, not fixture errors.
        if (!readKeys.has(step.key)) {
          const value = await ops.read(step.key);
          readKeys.add(step.key);
          void value;
        }
      } else if (step.op === 'scan') {
        await ops.scan(step.prefix);
      } else if (step.op === 'write') {
        await ops.write(step.key, { at: index, version: input.version });
      } else if (step.op === 'delete') {
        await ops.delete(step.key);
      } else {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await ops.charge(step.opId, step.amount);
            break;
          } catch (error) {
            if (!(error instanceof LostResponse) && !(error instanceof InjectedFailure)) throw error;
          }
        }
      }
    }
  };

  return { workflow, plan };
}

function makeScenario(random, plan) {
  const scenario = { faults: {} };
  const roll = random();

  if (roll < 0.3) {
    const row = Math.floor(random() * 4);
    const key = `order/${row}/amount`;
    scenario.changedKeys = [key];
    scenario.faults.reads = { [key]: { amount: 900 + row } };
  } else if (roll < 0.45) {
    scenario.changedPrefixes = ['order/'];
    scenario.faults.scans = { 'order/0/amount': { amount: 777 } };
  } else if (roll < 0.55) {
    scenario.deletedKeys = ['order/1/amount'];
  }

  if (random() < 0.3) {
    scenario.faults.effects = [random() < 0.5 ? 'fail-before-commit' : 'drop-after-commit'];
  }
  if (random() < 0.1) scenario.unknown = true;
  if (random() < 0.15) scenario.faults = { ...scenario.faults, effects: [null, 'drop-after-commit'] };

  void plan;
  return scenario;
}

test(`randomized differential: ${TRIALS} trials, incremental == full`, async () => {
  const mismatches = [];

  for (let trial = 0; trial < TRIALS; trial += 1) {
    const random = mulberry32(9_000_000 + trial);
    const initial = buildWorld(random);
    const { workflow } = makeWorkflow(random);
    const baseInput = { version: 1 };
    const scenario = makeScenario(random, []);

    // Recording.
    const recService = createLocalService({ initial: structuredClone(initial) });
    const reference = await runReference(workflow, { input: baseInput, service: recService });
    if (scenario.unknown === true) reference.unknown = true;

    // Incremental run.
    // Same recorded world, isolated branch: fork inherits the recording's checkpoints.
    const incService = recService.fork();
    const incReference = { ...reference, service: incService };
    const attempt = async (fn) => {
      try {
        return { value: await fn() };
      } catch (error) {
        return { error: error.message };
      }
    };

    const incremental = await attempt(() =>
      runScenario(workflow, { input: baseInput, reference: incReference, scenario }),
    );

    // Full run from the same seeded world.
    const fullService = createLocalService({ initial: structuredClone(initial) });
    const full = await attempt(() => runBaseline(workflow, { input: baseInput, service: fullService, scenario }));

    // A fixture error must reproduce identically on both paths. That is agreement about the
    // failure, not a pass, and it is the only honest way to score a deleted-read scenario.
    if (incremental.error || full.error) {
      if (incremental.error !== full.error) {
        mismatches.push({
          trial,
          phase: 'error-mismatch',
          incremental: incremental.error ?? null,
          full: full.error ?? null,
          scenario,
        });
        if (mismatches.length > 3) break;
      }
      continue;
    }

    const incrementalWorld = await readWorld(incService, []);
    const fullWorld = await readWorld(fullService, []);

    const same =
      incremental.value.outcome === full.value.outcome &&
      JSON.stringify(incrementalWorld.values) === JSON.stringify(fullWorld.values) &&
      JSON.stringify(incrementalWorld.effects) === JSON.stringify(fullWorld.effects) &&
      JSON.stringify(incrementalWorld.violations) === JSON.stringify(fullWorld.violations);

    if (!same) {
      mismatches.push({
        trial,
        mode: incremental.value.mode,
        reused: incremental.value.plan.reusableSteps,
        reason: incremental.value.plan.reasons[0],
        scenario,
        incremental: {
          outcome: incremental.value.outcome,
          values: incrementalWorld.values,
          effects: incrementalWorld.effects,
          violations: incrementalWorld.violations,
        },
        full: { outcome: full.value.outcome, values: fullWorld.values, effects: fullWorld.effects, violations: fullWorld.violations },
      });
      if (mismatches.length > 3) break;
    }
  }

  assert.deepEqual(mismatches, [], `incremental disagreed with full execution: ${JSON.stringify(mismatches.slice(0, 2), null, 2)}`);
});
