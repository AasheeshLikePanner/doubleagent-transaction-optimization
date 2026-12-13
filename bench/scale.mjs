/**
 * Scale evaluation. Every number is measured here; tiers that cannot run are reported as not run
 * rather than extrapolated.
 *
 *   node bench/scale.mjs            # full sweep (includes 10^6 records)
 *   node bench/scale.mjs --quick    # skip the 10^6 tier
 */
import { VersionedStore } from '../src/core.mjs';
import { createLocalService } from '../src/local-service.mjs';
import { startService } from '../src/service.mjs';
import { mapBounded, percentiles } from '../src/scheduler.mjs';
import { runBaseline, runReference, runScenario, planScenario } from '../src/engine.mjs';

const QUICK = process.argv.includes('--quick');
const results = {
  hardware: {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpus: (await import('node:os')).cpus().length,
  },
  store: [],
  fullCopy: [],
  alternativesLocal: [],
  alternativesHttp: [],
  concurrency: [],
  dependencyEdges: [],
  notes: [],
};

const round = (value, digits = 3) => Number(value.toFixed(digits));
const rssMb = () => round(process.memoryUsage().rss / 1024 / 1024, 1);
const now = () => Number(process.hrtime.bigint()) / 1e6;
const us = (samples) => Object.fromEntries(Object.entries(percentiles(samples)).map(([k, v]) => [k, round(v * 1000, 1)]));

function makePairs(count) {
  const pairs = new Array(count);
  for (let i = 0; i < count; i += 1) pairs[i] = [`order/${String(i).padStart(7, '0')}/amount`, { amount: 100 + (i % 1000) }];
  return pairs;
}

async function section(name, fn) {
  try {
    await fn();
  } catch (error) {
    results.notes.push(`${name} failed: ${error.message}`);
  }
}

// ------------------------------------------------------------- A. store scale
await section('store', async () => {
  const sizes = QUICK ? [10_000, 100_000] : [10_000, 100_000, 1_000_000];
  for (const size of sizes) {
    const pairs = makePairs(size);
    const rssBefore = process.memoryUsage().rss;
    const buildStart = now();
    const store = VersionedStore.fromSorted(pairs);
    const buildMs = now() - buildStart;
    const rssAfter = process.memoryUsage().rss;

    const readSamples = [];
    for (let i = 0; i < 20_000; i += 1) {
      const key = pairs[Math.floor(Math.random() * size)][0];
      const start = now();
      store.get(key);
      readSamples.push(now() - start);
    }

    const writeSamples = [];
    for (let i = 0; i < 20_000; i += 1) {
      const start = now();
      store.set(`probe/${i}`, { i });
      writeSamples.push(now() - start);
    }

    const scanSamples = [];
    for (let i = 0; i < 200; i += 1) {
      const prefix = `order/${String(Math.floor(Math.random() * Math.max(1, size - 1200))).padStart(7, '0')}`;
      const start = now();
      store.scan(prefix);
      scanSamples.push(now() - start);
    }

    results.store.push({
      records: size,
      buildFromSortedMs: round(buildMs, 1),
      bytesPerRecord: round((rssAfter - rssBefore) / size, 1),
      rssMb: rssMb(),
      getUs: us(readSamples),
      setUs: us(writeSamples),
      scan1000Us: us(scanSamples),
    });
  }
});

// -------------------------------------------------- B. full-copy comparison
await section('fullCopy', async () => {
  for (const size of [10_000, 100_000]) {
    const store = VersionedStore.fromSorted(makePairs(size));
    const state = store.toObject();

    const copyStart = now();
    const copies = [];
    for (let i = 0; i < 5; i += 1) copies.push(structuredClone(state));
    const copyMs = (now() - copyStart) / copies.length;

    const structural = [];
    for (let i = 0; i < 500; i += 1) {
      const start = now();
      store.set(`probe/${i}`, { x: 1 });
      structural.push(now() - start);
    }

    results.fullCopy.push({
      records: size,
      baseline: 'structuredClone of the whole world per branch',
      branchCreateMs: round(copyMs, 2),
      copiesPerSecond: round(1000 / copyMs, 1),
      structuralBranchUs: round(percentiles(structural).p50 * 1000, 2),
      structuralPerSecond: round(1000 / (percentiles(structural).p50 || 1e-6), 0),
    });
    if (!QUICK && size === 100_000) {
      results.notes.push('full-copy at 10^6 records not run: a structuredClone of that world needs several GB');
    }
  }
});

// --------------------------------------------- C. execution alternatives
async function orderWorkflow(ops) {
  const first = await ops.read('order/0000000/amount');
  const second = await ops.read('order/0000001/amount');
  await ops.write('w/audit', { a: first.amount, b: second.amount });
  await ops.charge('charge:1', first.amount);
  await ops.write('w/receipt', { paid: first.amount });
}

const WORLD = { 'order/0000000/amount': { amount: 500 }, 'order/0000001/amount': { amount: 700 } };

const scenarioFor = (index) =>
  index % 2 === 0 ? { faults: {} } : { changedKeys: ['order/0000000/amount'], faults: { reads: { 'order/0000000/amount': { amount: 900 + index } } } };

/** Shared runner: same workflow, same scenarios, one service implementation. */
async function alternativesFor(service, reference, count) {
  const incremental = [];
  const startIncremental = now();
  for (let index = 0; index < count; index += 1) {
    const branch = service.fork ? service.fork() : service;
    const start = now();
    await runScenario(orderWorkflow, { input: {}, reference: { ...reference, service: branch }, scenario: scenarioFor(index) });
    incremental.push(now() - start);
  }
  const incrementalTotal = now() - startIncremental;

  const full = [];
  const startFull = now();
  for (let index = 0; index < count; index += 1) {
    const branch = service.fork ? service.fork() : service;
    const start = now();
    await runBaseline(orderWorkflow, { input: {}, service: branch, scenario: scenarioFor(index) });
    full.push(now() - start);
  }
  const fullTotal = now() - startFull;

  return {
    alternatives: count,
    incremental: { totalMs: round(incrementalTotal, 1), perAlternativeMs: percentiles(incremental), perSecond: round((count * 1000) / incrementalTotal, 1) },
    fullReplay: { totalMs: round(fullTotal, 1), perAlternativeMs: percentiles(full), perSecond: round((count * 1000) / fullTotal, 1) },
    speedup: round(fullTotal / incrementalTotal, 2),
  };
}

await section('alternativesLocal', async () => {
  // In-process steps cost microseconds, so replay overhead is not hidden by I/O.
  const service = createLocalService({ initial: structuredClone(WORLD) });
  const reference = await runReference(orderWorkflow, { input: {}, service });
  for (const count of QUICK ? [100, 1_000] : [100, 1_000, 10_000]) {
    results.alternativesLocal.push(await alternativesFor(service, reference, count));
  }
});

await section('alternativesHttp', async () => {
  // Real socket round trips: this is the cost model of a browser/HTTP-backed workflow.
  const service = await startService();
  try {
    for (const [key, value] of Object.entries(WORLD)) await service.write(key, value);
    const reference = await runReference(orderWorkflow, { input: {}, service });
    for (const count of [100, 1_000]) {
      results.alternativesHttp.push(await alternativesFor(service, reference, count));
    }
  } finally {
    await service.close();
  }
});

// --------------------------------------------------------- D. concurrency
await section('concurrency', async () => {
  const service = createLocalService({ initial: structuredClone(WORLD) });
  const reference = await runReference(orderWorkflow, { input: {}, service });
  for (const concurrency of QUICK ? [16, 64] : [16, 64, 128]) {
    const branches = 512;
    const rssBefore = process.memoryUsage().rss;
    const start = now();
    const { results: branchResults, peakInFlight } = await mapBounded(
      Array.from({ length: branches }, (_, index) => index),
      async (index) => {
        const branch = service.fork();
        const result = await runScenario(orderWorkflow, { input: {}, reference: { ...reference, service: branch }, scenario: scenarioFor(index) });
        const state = await branch.state();
        const ledger = await branch.ledger();
        return {
          mode: result.mode,
          hasAudit: state.state['w/audit'] !== undefined,
          effects: ledger.items.filter((item) => item.opId === 'charge:1').length,
        };
      },
      { concurrency },
    );
    const elapsed = now() - start;
    const rssAfter = process.memoryUsage().rss;

    results.concurrency.push({
      concurrency,
      branches,
      peakInFlight,
      wallMs: round(elapsed, 1),
      branchesPerSecond: round((branches * 1000) / elapsed, 1),
      rssDeltaMb: round((rssAfter - rssBefore) / 1024 / 1024, 1),
      memoryPerBranchKb: round((rssAfter - rssBefore) / branches / 1024, 1),
      allWroteOwnState: branchResults.every((result) => result.hasAudit),
      effectCounts: [...new Set(branchResults.map((result) => result.ownEffect ?? result.effects))],
    });
  }
});

// --------------------------------------------------- E. dependency edges
await section('dependencyEdges', async () => {
  // Range scans produce ~1 000 dependency edges each, so 1 000 of them reach ~10^6 edges.
  const scans = 1_000;
  const rows = 1_000;
  const initial = {};
  for (let i = 0; i < rows; i += 1) initial[`order/${String(i).padStart(4, '0')}/amount`] = { amount: 100 + i };

  const service = createLocalService({ initial });
  const workflow = async (ops) => {
    for (let i = 0; i < scans; i += 1) await ops.scan('order/');
    await ops.write('done', { at: scans });
  };
  const reference = await runReference(workflow, { input: {}, service });
  const edges = reference.trace.reduce((sum, step) => sum + (step.deps?.length ?? 0), 0);

  // First plan builds the dependency index (O(edges)); warm plans answer from it.
  const coldStart = now();
  planScenario(reference, { changedKeys: ['order/0500/amount'] });
  const coldMs = now() - coldStart;

  const warm = [];
  for (let i = 0; i < 1_000; i += 1) {
    const start = now();
    planScenario(reference, { changedKeys: [`order/${String(i % rows).padStart(4, '0')}/amount`] });
    warm.push(now() - start);
  }

  results.dependencyEdges.push({
    edges,
    scans,
    rowsPerScan: rows,
    coldPlanMs: round(coldMs, 2),
    warmPlanUs: us(warm),
    note: 'cold plan builds the dependency index; warm plans are independent of edge count',
  });
});

console.log(JSON.stringify(results, null, 2));
