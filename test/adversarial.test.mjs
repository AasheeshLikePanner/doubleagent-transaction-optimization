import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalService } from '../src/local-service.mjs';
import { VersionedStore, checkInvariants } from '../src/core.mjs';
import { mapBounded, SchedulerClosed, SnapshotPool } from '../src/scheduler.mjs';
import {
  execute,
  planScenario,
  runBaseline,
  runReference,
  runScenario,
  readWorld,
  faultSchedule,
  Divergence,
  LostResponse,
} from '../src/engine.mjs';

const ORDER = { amount: 500, maxAttempts: 2 };

async function orderWorkflow(ops, input) {
  const order = await ops.read(`order/${input.id ?? 'o1'}`);
  await ops.write(`attempt/${input.id ?? 'o1'}`, { started: true });
  for (let attempt = 0; attempt < (input.maxAttempts ?? 2); attempt += 1) {
    try {
      await ops.charge(`charge:${input.id ?? 'o1'}`, order.amount);
      await ops.write(`receipt/${input.id ?? 'o1'}`, { paid: order.amount });
      return;
    } catch (error) {
      if (!(error instanceof LostResponse) && error.name !== 'InjectedFailure') throw error;
    }
  }
}

const world = (id = 'o1') => ({ [`order/${id}`]: { amount: 500 } });

test('concurrent forked branches cannot contaminate each other', async () => {
  const base = createLocalService({ initial: world() });
  const reference = await runReference(orderWorkflow, { input: { id: 'o1' }, service: base });
  const root = await base.snapshot();

  const branches = 32;
  const tasks = Array.from({ length: branches }, (_, index) => index);

  // Each branch forks the immutable root: its own store head, ledger and snapshots.
  const { results, peakInFlight } = await mapBounded(
    tasks,
    async (index) => {
      const branch = base.fork();
      await branch.restore(root.id);
      await branch.write(`branch/${index}`, { index });
      await branch.effect(`charge:branch-${index}`, 10 + index, null);
      const state = await branch.state();
      const ledger = await branch.ledger();
      return { index, keys: Object.keys(state.state), opIds: ledger.items.map((item) => item.opId) };
    },
    { concurrency: 8 },
  );

  assert.ok(peakInFlight <= 8, `peak in flight ${peakInFlight} must respect the bound`);

  for (const result of results) {
    // Sees its own marker plus the shared base world, and nothing from any sibling.
    const foreign = result.keys.filter((key) => key.startsWith('branch/') && key !== `branch/${result.index}`);
    assert.deepEqual(foreign, [], `branch ${result.index} saw foreign state: ${foreign.join(',')}`);
    assert.ok(result.keys.includes('order/o1'), 'branch must see the shared snapshot');
    assert.ok(result.keys.includes(`branch/${result.index}`), 'branch must see its own write');
    const ownEffects = result.opIds.filter((opId) => opId.startsWith('charge:branch-'));
    assert.deepEqual(ownEffects, [`charge:branch-${result.index}`], 'branch ledger holds only its own effect');
  }

  // The parent world is untouched by every branch: no branch marker may appear in it.
  const parentState = await base.state();
  assert.deepEqual(
    Object.keys(parentState.state).filter((key) => key.startsWith('branch/')),
    [],
    'no branch state may leak into the parent',
  );
  const parentOps = (await base.ledger()).items.map((item) => item.opId);
  assert.deepEqual(
    parentOps.filter((opId) => opId.startsWith('charge:branch-')),
    [],
    'no branch effect may leak to the parent',
  );
});

test('backpressure rejects work that exceeds the queue limit', async () => {
  await assert.rejects(
    () => mapBounded(Array.from({ length: 10 }, (_, index) => index), async () => 1, { concurrency: 2, queueLimit: 5 }),
    SchedulerClosed,
  );
});

test('snapshot pool bounds retained memory independently of step count', async () => {
  const service = createLocalService({ initial: world() });
  const pool = new SnapshotPool(service, 4);
  for (let step = 0; step < 40; step += 1) {
    await service.write(`w/${step}`, { step });
    await pool.take();
  }
  assert.equal(pool.held, 4);
  assert.equal(pool.evicted, 36);
});

test('range reads record a prefix dependency and invalidate on member change', async () => {
  const service = createLocalService({
    initial: { 'order/a': { amount: 1 }, 'order/b': { amount: 2 }, 'other/c': { amount: 3 } },
  });
  const workflow = async (ops) => {
    const rows = await ops.scan('order/');
    await ops.write('summary', { count: rows.length });
  };
  const reference = await runReference(workflow, { input: {}, service });
  assert.equal(reference.outcome, 'completed');

  // A change to a member of the scanned range invalidates at the scan.
  const memberChange = planScenario(reference, { changedKeys: ['order/b'] });
  assert.equal(memberChange.firstInvalid, 0);
  assert.equal(memberChange.reasons[0].reason, 'changed-dependency');
  // The invalidation is attributed to the changed row or the range over it; both are precise.
  assert.match(memberChange.reasons[0].dep, /^(range:)?order\//);
  // And the recording really does carry a range dependency for the scanned prefix.
  assert.ok(
    reference.trace.some((step) => (step.deps ?? []).some((dep) => dep.kind === 'range' && dep.prefix === 'order/')),
    'the scan must record a range dependency',
  );

  // An unrelated key does not.
  const unrelated = planScenario(reference, { changedKeys: ['other/c'] });
  assert.equal(unrelated.firstInvalid, reference.trace.length);

  // A new row under the prefix changes the range index, so it invalidates too.
  const inserted = planScenario(reference, { changedKeys: ['order/z'] });
  assert.equal(inserted.firstInvalid, 0);
});

test('a deleted record invalidates a range read and is visible to the run', async () => {
  const service = createLocalService({
    initial: { 'order/a': { amount: 1 }, 'order/b': { amount: 2 } },
  });
  const workflow = async (ops) => {
    const rows = await ops.scan('order/');
    await ops.write('summary', { count: rows.length, keys: rows.map((row) => row.key) });
  };
  const reference = await runReference(workflow, { input: {}, service });
  const plan = planScenario(reference, { deletedKeys: ['order/a'] });
  assert.equal(plan.firstInvalid, 0, 'a deletion must not be reused past');

  const result = await runScenario(workflow, { input: {}, reference, scenario: { deletedKeys: ['order/a'] } });
  const state = await service.state();
  assert.equal(result.mode, 'full');
  assert.equal(state.state.summary.count, 1);
  assert.deepEqual(state.state.summary.keys, ['order/b']);
});

test('reading a deleted record fails loudly rather than silently reusing', async () => {
  const service = createLocalService({ initial: world() });
  const workflow = async (ops) => {
    const order = await ops.read('order/o1');
    await ops.write('mirror', { amount: order.amount });
  };
  const reference = await runReference(workflow, { input: {}, service });
  await assert.rejects(
    async () => {
      await service.restore(reference.base.id);
      await service.delete('order/o1');
      await execute(workflow, { input: {}, service });
    },
    /missing key order\/o1/,
  );
});

test('interrupted execution is cancelled, not partially committed to a sibling', async () => {
  const base = createLocalService({ initial: world() });
  const reference = await runReference(orderWorkflow, { input: { id: 'o1' }, service: base });
  const root = await base.snapshot();

  const controller = new AbortController();
  const branch = base.fork();
  await branch.restore(root.id);

  const interrupt = async (ops, input) => {
    await ops.read('order/o1');
    controller.abort('operator cancelled');
    await ops.write('never', { reached: true });
    return orderWorkflow(ops, input);
  };

  const result = await execute(interrupt, { input: { id: 'o1' }, service: branch, signal: controller.signal });
  assert.equal(result.outcome, 'cancelled');
  const state = await branch.state();
  assert.equal(state.state.never, undefined, 'nothing after the abort may commit');

  // The sibling and the parent are untouched.
  const sibling = base.fork();
  await sibling.restore(root.id);
  assert.equal((await sibling.state()).state.never, undefined);
  assert.equal((await base.state()).state.never, undefined);
  assert.ok(reference.trace.length > 0);
});

test('an unprovable reuse is a hard divergence, never a silent skip', async () => {
  const service = createLocalService({ initial: world() });
  const workflow = async (ops) => {
    const order = await ops.read('order/o1');
    await ops.write('mirror', { amount: order.amount });
  };
  const reference = await runReference(workflow, { input: {}, service });

  await service.restore(reference.base.id);
  await service.write('order/o1', { amount: 999 });

  const result = await execute(workflow, {
    input: {},
    service,
    replay: {
      trace: reference.trace,
      until: 2,
      guard: async (dep) => ((await service.read(dep.key))?.version ?? -1),
    },
  });
  assert.equal(result.outcome, 'diverged');
  assert.equal(result.error, 'Divergence');
});

test('a fault at a previously unreached effect point forces a full run that really injects it', async () => {
  const service = createLocalService({ initial: world() });
  const single = async (ops) => {
    const order = await ops.read('order/o1');
    await ops.charge('charge:o1', order.amount);
  };
  const reference = await runReference(single, { input: {}, service });

  // The recording reached effect 0 only; a fault at effect 1 must not be "reused away".
  const plan = planScenario(reference, { faults: { effects: [null, 'drop-after-commit'] } });
  assert.equal(plan.firstInvalid, 0);
  assert.equal(plan.reasons[0].reason, 'fault-not-in-recording');

  const scenario = { faults: { effects: [null, 'drop-after-commit'] } };
  const fresh = createLocalService({ initial: world() });
  const baseline = await runBaseline(orderWorkflow, { input: { id: 'o1' }, service: fresh, scenario });
  assert.equal(baseline.outcome, 'completed', 'the retry succeeds');

  const world1 = await readWorld(fresh, [{ opId: 'charge:o1', amount: 500 }]);
  assert.equal(world1.effects.length, 1, 'the injected fault lands on the second attempt only');
});

test('deterministic fault schedules reproduce from the seed alone', async () => {
  const first = faultSchedule(4242, 32, { rate: 0.4 });
  const second = faultSchedule(4242, 32, { rate: 0.4 });
  const third = faultSchedule(4243, 32, { rate: 0.4 });
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, third);
  assert.ok(first.some((entry) => entry !== null), 'a 40% rate over 32 slots must fire');
});

test('the store is immutable: a fork never observes later writes', () => {
  const base = VersionedStore.fromObject({ a: 1, b: 2 });
  const forked = base.set('c', 3);
  const later = forked.set('a', 9);

  assert.equal(base.get('a').value, 1);
  assert.equal(base.get('c'), undefined);
  assert.equal(forked.get('a').value, 1);
  assert.equal(forked.get('c').value, 3);
  assert.equal(later.get('a').value, 9);
  assert.equal(forked.get('a').value, 1);

  // Deletion is also non-destructive.
  const deleted = base.delete('a');
  assert.equal(base.has('a'), true);
  assert.equal(deleted.has('a'), false);
});

test('range scan agrees with a brute-force filter over randomized keys', () => {
  const random = (() => {
    let seed = 12345;
    return () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
  })();

  const segments = ['a', 'b', 'c', 'd'];
  let store = VersionedStore.empty();
  const mirror = new Map();

  for (let i = 0; i < 2000; i += 1) {
    const key = `${segments[Math.floor(random() * segments.length)]}/${Math.floor(random() * 50)}/${i % 7}`;
    store = store.set(key, { i });
    mirror.set(key, { i });
  }
  // Delete a fifth of them.
  for (const key of [...mirror.keys()].filter((_, index) => index % 5 === 0)) {
    store = store.delete(key);
    mirror.delete(key);
  }

  assert.equal(store.size, mirror.size);
  for (const prefix of ['a/', 'b/', 'a/1', 'c/4', 'd/', 'b/2'] ) {
    const expected = [...mirror.keys()].filter((key) => key.startsWith(prefix)).sort();
    const actual = store.scan(prefix).entries.map((entry) => entry.key).sort();
    assert.deepEqual(actual, expected, `scan(${prefix}) disagreed with brute force`);
  }
  for (const [key, value] of mirror) assert.deepEqual(store.get(key).value, value);
});

test('mutation: a weakened invalidation rule cannot turn a stale read into a pass', async () => {
  const service = createLocalService({ initial: world() });
  const seen = [];
  const workflow = async (ops) => {
    const order = await ops.read('order/o1');
    seen.push(order.amount);
    await ops.write('mirror', { amount: order.amount });
  };
  const reference = await runReference(workflow, { input: {}, service });

  // Mutant planner: "changes never matter". It would happily reuse a recording whose
  // dependency moved; the live guard is the second line of defence.
  const mutantUntil = reference.trace.length; // reuse the whole recording
  const guardLive = async (dep) => ((await service.read(dep.key))?.version ?? -1);

  seen.length = 0;
  await service.restore(reference.base.id);
  await service.write('order/o1', { amount: 999 });

  const guarded = await execute(workflow, {
    input: {},
    service,
    replay: { trace: reference.trace, until: mutantUntil, guard: guardLive },
  });
  assert.equal(guarded.outcome, 'diverged');
  assert.deepEqual(seen, [], 'the guard stops the stale read before it produces a value');

  // With the guard disabled the stale value is replayed while the live world holds 999.
  seen.length = 0;
  await service.restore(reference.base.id);
  await service.write('order/o1', { amount: 999 });
  const unguarded = await execute(workflow, {
    input: {},
    service,
    replay: { trace: reference.trace, until: mutantUntil, guard: async (dep) => dep.version },
  });
  assert.equal(unguarded.outcome, 'completed');
  assert.deepEqual(seen, [500], 'the stale recording replays the old value against a changed world');
});

test('mutation: blinded oracle hides a duplicate effect, restored oracle finds it', async () => {
  const service = createLocalService({ initial: world() });
  const scenario = { faults: { effects: ['drop-after-commit'] } };
  await runBaseline(orderWorkflow, { input: { id: 'o1' }, service, scenario });

  const withOracle = await readWorld(service, [{ opId: 'charge:o1', amount: 500 }]);
  assert.equal(withOracle.effects.length, 2);
  assert.deepEqual(withOracle.violations.map((violation) => violation.code), ['duplicate-effect']);

  // The mutation is "the oracle stops reading the ledger": then nothing is found at all.
  assert.deepEqual(checkInvariants({ ledger: [], expected: [] }), []);
});
