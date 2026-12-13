import { startService } from '../src/service.mjs';
import { runBaseline, runReference, runScenario, LostResponse } from '../src/engine.mjs';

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
const put = (service, key, value) =>
  fetch(`${service.url}/kv/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });

async function seed(service) {
  await service.reset();
  await put(service, 'order:o1', { amount: 500 });
  await put(service, 'catalog:basic', { sku: 'basic', price: 500 });
}

const med = (v) => {
  const s = [...v].sort((a, b) => a - b);
  return { median: +s[Math.floor(s.length / 2)].toFixed(2), min: +s[0].toFixed(2), max: +s.at(-1).toFixed(2) };
};

async function timeIt(fn, reps = 25) {
  const samples = [];
  let requests = 0;
  for (let i = 0; i < reps; i += 1) {
    const before = globalThis.__service.requests;
    const start = process.hrtime.bigint();
    await fn();
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    requests += globalThis.__service.requests - before;
  }
  return { ...med(samples), requestsPerRep: +(requests / reps).toFixed(1) };
}

const service = await startService();
globalThis.__service = service;

const out = {};
out.seedOnly = await timeIt(() => seed(service));
out.baselineClean = await timeIt(async () => {
  await seed(service);
  await runBaseline(checkoutWorkflow, { input: INPUT, service, scenario: { faults: {} } });
});
out.referenceOnce = await timeIt(async () => {
  await seed(service);
  await runReference(checkoutWorkflow, { input: INPUT, service });
});

await seed(service);
let ref = await runReference(checkoutWorkflow, { input: INPUT, service });
ref.service = service;

out.reusedClean = await timeIt(() => runScenario(checkoutWorkflow, { input: INPUT, reference: ref, scenario: { faults: {} } }));
out.fullModeChanged = await timeIt(() =>
  runScenario(checkoutWorkflow, { input: INPUT, reference: ref, scenario: { changedKeys: ['catalog:basic'], faults: { reads: { 'catalog:basic': { price: 900 } } } } }),
);
out.baselineRetry = await timeIt(async () => {
  await seed(service);
  await runBaseline(checkoutWorkflow, { input: INPUT, service, scenario: { faults: { effects: ['fail-before-commit'] } } });
});
out.reusedRetry = await timeIt(() =>
  runScenario(checkoutWorkflow, { input: INPUT, reference: ref, scenario: { faults: { effects: ['fail-before-commit'] } } }),
);

console.log(JSON.stringify(out, null, 2));
await service.close();
