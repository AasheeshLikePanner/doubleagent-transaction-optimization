/**
 * e2e adapter reproduction.
 *
 * Baseline: e2e's own replay decision, reimplemented line-for-line from
 * packages/core/src/cache/decide.ts at commit 2d9c8312ae81, run over the real
 * trace-1 cache entries e2e checks in at apps/mobile-benchmark/.e2e/cache.
 *
 * Our engine: the same recordings, but a step is reusable only if the data it read
 * still has the recorded version.
 *
 * Run: node examples/e2e/repro.mjs
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// --- e2e's decision, from packages/core/src/cache/decide.ts -------------------

const NON_NAVIGATE = new Set(['tool', 'callTool', 'resize']);

/** A trace that does not open with a navigate carries a start-path precondition. */
export function opensWithNavigate(trace) {
  return trace.actions.find((action) => !NON_NAVIGATE.has(action.name))?.name === 'navigate';
}

/** `route` is the app screen: same origin/path/query, ids ignored (cache/route.ts). */
export function sameRoute(a, b) {
  if (a === undefined || b === undefined) return false;
  const left = new URL(a, 'http://x');
  const right = new URL(b, 'http://x');
  return left.origin === right.origin && left.pathname === right.pathname && left.search === right.search;
}

export function decideTraceReplay(trace, currentPath) {
  if (trace.truncated === true) return { action: 'miss', reason: 'truncated' };
  if (opensWithNavigate(trace)) return { action: 'replay' };
  if (trace.startPath === undefined || currentPath === undefined) return { action: 'miss', reason: 'wrong-context' };
  return sameRoute(trace.startPath, currentPath) ? { action: 'replay' } : { action: 'miss', reason: 'wrong-context' };
}

/**
 * e2e's cache key is the step (test id + prose) combined with the route. Nothing in
 * it is a function of the data the step read.
 */
export function e2eCacheKey(stepProse, pathname) {
  return `${stepProse}::${pathname}`;
}

// --- our engine's decision, on the same recording -----------------------------

import { planScenario } from '../../src/engine.mjs';

/**
 * A recording of an agent step, with the dependency it actually read: the order row
 * whose amount was rendered and asserted on screen.
 */
function recordingOfOrderStep(orderVersion) {
  return {
    trace: [
      { i: 0, kind: 'read', key: 'order:o1', deps: [{ key: 'order:o1', version: orderVersion }], value: { amount: 500 }, version: orderVersion },
      { i: 1, kind: 'write', key: 'receipt:o1', deps: [{ key: 'order:o1', version: orderVersion }], value: { paid: 500 }, version: 2 },
    ],
    snapshots: [],
    base: { id: 'base' },
  };
}

// --- the run ----------------------------------------------------------------

const cacheDir = new URL('../../fixtures/e2e/', import.meta.url).pathname;
const files = (await readdir(cacheDir)).filter((name) => name.endsWith('.json')).sort();

const rows = [];
for (const file of files) {
  const entry = JSON.parse(await readFile(join(cacheDir, file), 'utf8'));
  const trace = entry.payload;
  const startPath = trace.startPath ?? '/';
  rows.push({
    file: file.slice(0, 12),
    schema: entry.schemaVersion,
    actions: trace.actions.length,
    names: [...new Set(trace.actions.map((action) => action.name))].join(','),
    startPath,
    opensWithNavigate: opensWithNavigate(trace),
    sameScreen: decideTraceReplay(trace, startPath).action,
    otherScreen: decideTraceReplay(trace, '/somewhere/else').action,
    // Recorded entries carry no HTTP responses or data identifiers.
    dataRefs: Object.keys(trace).filter((key) => /http|response|body|data|api/i.test(key)).length,
  });
}

console.log('e2e trace-1 entries, real fixtures from e2e-inc/e2e@2d9c8312ae81');
console.table(rows);

console.log('\n--- the gap: a step whose screen is unchanged but whose data changed ---');
const stepProse = 'assert the order total reads $500.00';
const route = '/orders/o1';

const recorded = recordingOfOrderStep(1);
const keyAtRecordTime = e2eCacheKey(stepProse, route);

// External state moved on: the same order now totals 900.
const liveVersion = 2;
const keyNow = e2eCacheKey(stepProse, route);

const e2eDecision = decideTraceReplay({ actions: [{ name: 'assert' }], startPath: route }, route);
const plan = planScenario(recorded, { changedKeys: ['order:o1'] });

console.log(`cache key at record time : ${keyAtRecordTime}`);
console.log(`cache key now            : ${keyNow}`);
console.log(`keys identical           : ${keyAtRecordTime === keyNow}  <- replay is served`);
console.log(`e2e decision             : ${e2eDecision.action}${e2eDecision.reason ? ` (${e2eDecision.reason})` : ''}`);
console.log(`recorded read            : order:o1 was v1, now v${liveVersion}`);
console.log(`engine decision          : firstInvalid=${plan.firstInvalid} reason=${plan.reasons[0]?.reason ?? 'none'} reusable=${plan.reusableSteps}`);

const gapDemonstrated = keyAtRecordTime === keyNow && e2eDecision.action === 'replay' && plan.firstInvalid === 0;
console.log(`\ngap demonstrated         : ${gapDemonstrated}`);
console.log('scope note               : e2e is a replay cache, not a verification oracle. This is a');
console.log('                           capability addition (dependency-gated reuse), not a defect.');
process.exitCode = gapDemonstrated ? 0 : 1;
