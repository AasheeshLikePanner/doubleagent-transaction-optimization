/**
 * Islo / DoubleAgent reproduction.
 *
 * Three checks against the real installed artifact (doubleagent v1.2.2, the public
 * aarch64-apple-darwin release), plus the engine on the same workflow shape.
 *
 *   A. Does the documented `start` path work?        -> observed, reproducible
 *   B. Does the CLI expose fork/snapshot/fault?      -> observed, from --help
 *   C. Is the fake's event log reachable unauthenticated? -> observed
 *
 * Setup (once):
 *   curl -sSL .../doubleagent-1.2.2-aarch64-apple-darwin.tar.gz | tar xz
 *   ./doubleagent add github
 *
 * Run: node examples/islo/probe.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../../src/service.mjs';
import { runBaseline, runReference, runScenario, readWorld, LostResponse } from '../../src/engine.mjs';

const binary = process.env.DOUBLEAGENT_BIN;
const home = process.env.DOUBLEAGENT_HOME ?? join(homedir(), '.doubleagent');
const serviceDir = join(home, 'services', 'github');

const out = { artifact: {}, checks: {}, engine: {}, conclusion: {} };

out.artifact = {
  home,
  serviceInstalled: existsSync(serviceDir),
  binary: binary ?? '(set DOUBLEAGENT_BIN to the extracted binary)',
};

if (binary && existsSync(binary)) {
  const help = execFileSync(binary, ['--help'], { encoding: 'utf8' });
  const commands = [...help.matchAll(/^ {2}(\w+)/gm)].map((match) => match[1]);
  // B: the primitives the hypothesis needs. Their absence is the finding.
  out.checks.cliCommands = commands;
  out.checks.hasFork = commands.some((name) => /fork|snapshot|branch|checkpoint/i.test(name));
  out.checks.hasFaultInjection = /fault|chaos|latency|inject/i.test(help);
} else {
  out.checks.cliCommands = null;
  out.checks.hasFork = null;
  out.checks.hasFaultInjection = null;
  out.checks.note = 'binary not provided; CLI checks skipped';
}

if (out.artifact.serviceInstalled) {
  const manifest = readFileSync(join(serviceDir, 'service.yaml'), 'utf8');
  const declared = manifest.match(/command:\s*\[(.*?)\]/)?.[1] ?? '';
  // A: what the manifest runs vs what the published package contains.
  out.checks.serviceManifestCommand = declared;
  out.checks.manifestTargetsMainPy = declared.includes('main.py') && !declared.includes('server/main.py');
  out.checks.shippedServerPath = ['server/main.py', 'main.py'].filter((candidate) => existsSync(join(serviceDir, candidate)));
}

// C: is the running fake's event log readable without a run token?
try {
  const response = await fetch('http://localhost:8080/_doubleagent/events', { signal: AbortSignal.timeout(2000) });
  out.checks.eventsStatus = response.status;
  out.checks.eventsBody = (await response.text()).slice(0, 120);
} catch (error) {
  out.checks.eventsStatus = `unreachable (${error.name})`;
}

// --- the engine on the same workflow shape -----------------------------------
// A checkout that charges once and retries on a lost response. Steps: read order,
// write attempt, charge, write receipt.

async function checkout(ops, input) {
  const order = await ops.read(`order:${input.orderId}`);
  await ops.write(`attempt:${input.orderId}`, { started: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await ops.charge(`charge:${input.orderId}`, order.amount);
      await ops.write(`receipt:${input.orderId}`, { paid: order.amount });
      return;
    } catch (error) {
      if (!(error instanceof LostResponse) && error.name !== 'InjectedFailure') throw error;
    }
  }
}

const INPUT = { orderId: 'o1' };
const EXPECTED = [{ opId: 'charge:o1', amount: 500 }];
const service = await startService();
const put = (key, value) =>
  fetch(`${service.url}/kv/${key}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });

async function seed() {
  await service.reset();
  await put('order:o1', { amount: 500 });
}

try {
  await seed();
  const reference = await runReference(checkout, { input: INPUT, service });

  const scenarios = [
    { name: 'clean', faults: {} },
    { name: 'lost-response-after-commit', faults: { effects: ['drop-after-commit'] } },
    { name: 'failed-before-commit', faults: { effects: ['fail-before-commit'] } },
  ];

  let baselineRequests = 0;
  let optimizedRequests = 0;
  const rows = [];
  for (const scenario of scenarios) {
    await seed();
    const beforeBaseline = service.requests;
    const baseline = await runBaseline(checkout, { input: INPUT, service, scenario });
    baselineRequests += service.requests - beforeBaseline;
    const baselineWorld = await readWorld(service, EXPECTED);

    const beforeOptimized = service.requests;
    const reused = await runScenario(checkout, { input: INPUT, reference, scenario });
    optimizedRequests += service.requests - beforeOptimized;
    const reusedWorld = await readWorld(service, EXPECTED);

    rows.push({
      scenario: scenario.name,
      reusedSteps: reused.plan.reusableSteps,
      executed: reused.executed,
      sameOutcome: baseline.outcome === reused.outcome,
      sameViolations: JSON.stringify(baselineWorld.violations) === JSON.stringify(reusedWorld.violations),
      violations: baselineWorld.violations.map((v) => v.code).join(',') || 'none',
    });
  }

  out.engine = {
    rows,
    requests: { baseline: baselineRequests, optimized: optimizedRequests },
    equivalent: rows.every((row) => row.sameOutcome && row.sameViolations),
  };
} finally {
  await service.close();
}

out.conclusion = {
  noFaultPrimitive: out.checks.hasFaultInjection === false,
  noSnapshotPrimitive: out.checks.hasFork === false,
  manifestMismatch: out.checks.manifestTargetsMainPy === true,
  // The engine covers the missing primitives without touching their fake.
  engineCoversGap: out.engine.equivalent === true,
};

console.log(JSON.stringify(out, null, 2));
