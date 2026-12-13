/**
 * Cost-aware strategy selection.
 *
 * The engine can reach the same verdict two ways: reuse a validated prefix, or execute
 * everything. Neither is universally cheaper. Reuse pays a fixed cost per branch (fork, plan,
 * restore, one guard read per distinct dependency) and then saves `reusableSteps x stepCost`.
 * When a step costs microseconds, the fixed cost exceeds the saving and full execution wins.
 *
 * This module decides between them from measured costs. The decision can only affect *what it
 * costs*, never *what is claimed correct*: both paths are separately proven equivalent by the
 * differential suite, and a wrong estimate merely runs the slower of two correct paths.
 *
 * Historical per-step cost comes from the reference run itself (one measurement per recording),
 * so no instrumented timing is added to the hot path.
 */
import { planScenario, runBaseline, runScenario } from './engine.mjs';
import { digest } from './core.mjs';

const now = () => performance.now();

const median = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** Distinct dependencies in the first `until` steps; the guard validates each one once. */
export function distinctDeps(trace, until = trace.length) {
  const seen = new Map();
  for (const step of trace.slice(0, until)) {
    for (const dep of step.deps ?? []) {
      const id = dep.kind === 'range' ? `r:${dep.prefix}` : `k:${dep.key}`;
      if (!seen.has(id)) seen.set(id, dep);
    }
  }
  return [...seen.values()];
}

export class CostModel {
  /**
   * @param {object} [options]
   * @param {number} [options.margin] fractional saving required before reuse is chosen; a
   *   near-tie must not flip on measurement noise.
   * @param {number} [options.samples] calibration repetitions (default 41, ~1 ms total).
   */
  constructor({ margin = 0.05, samples = 41 } = {}) {
    this.margin = margin;
    this.samples = samples;
    this.fixed = { fork: 0, plan: 0, restore: 0, guardDep: 0 };
    this.calibrated = false;
    this.history = [];
  }

  /**
   * Measures the fixed per-branch costs against a real service and recording. Runs once.
   * Restores the service to the recording's base, which is the state every scenario starts from.
   */
  calibrate(service, reference) {
    const time = (fn) => {
      const samples = [];
      for (let i = 0; i < this.samples; i += 1) {
        const start = now();
        fn(i);
        samples.push(now() - start);
      }
      return median(samples);
    };

    // Cost of obtaining an isolated starting point: a fork when the service supports it,
    // otherwise a restore to the recording's base. Both strategies pay it, so it is counted in
    // whichever form is available.
    this.fixed.fork = service.fork ? time(() => service.fork()) : 0;
    this.fixed.restore = time(() => service.restore(reference.base.id));

    // Build the dependency index before timing the planner, so `plan` measures the warm path.
    planScenario(reference, { changedKeys: [] });
    this.fixed.plan = time(() => planScenario(reference, { changedKeys: [] }));

    const deps = distinctDeps(reference.trace);
    this.fixed.guardDep = deps.length === 0 ? 0 : time(() => guardAll(service, deps)) / deps.length;

    this.calibrated = true;
    return { ...this.fixed };
  }

  /** Per-step cost from the recording: one measurement, no per-operation instrumentation. */
  stepCost(reference) {
    const steps = Math.max(1, reference.trace.length);
    return (reference.durationMs ?? 0) / steps;
  }

  /**
   * Expected cost of each strategy for one alternative, in milliseconds.
   * `reuse` includes restoring the checkpoint and re-executing the non-reusable suffix.
   */
  estimate(reference, plan) {
    const totalSteps = reference.trace.length;
    const stepCost = this.stepCost(reference);
    const remaining = totalSteps - plan.reusableSteps;
    const deps = distinctDeps(reference.trace, plan.reusableSteps).length;

    const reuse =
      this.fixed.fork + this.fixed.plan + this.fixed.restore + deps * this.fixed.guardDep + remaining * stepCost;
    const full = totalSteps * stepCost;
    return { reuse, full, stepCost, remaining, deps };
  }

  /**
   * `reuse` only when it is expected to be cheaper by more than `margin`. A plan that cannot
   * reuse any step costs strictly extra, so it is never chosen.
   */
  choose(est, plan) {
    if (plan.reusableSteps === 0) return 'full';
    return est.reuse < est.full * (1 - this.margin) ? 'reuse' : 'full';
  }
}

function guardAll(service, deps) {
  for (const dep of deps) {
    if (service.versionOf) service.versionOf(dep);
  }
}

/**
 * Runs one alternative under the strategy the cost model expects to be cheaper, and reports
 * which it picked plus the estimate, so a benchmark can measure regret against the better one.
 */
export async function runAdaptive(workflow, { input, reference, scenario = {}, costModel, signal = null }) {
  const inputDigest = input === undefined ? undefined : digest(input);
  const plan = planScenario(reference, { ...scenario, inputDigest });
  if (!costModel.calibrated) costModel.calibrate(reference.service, reference);

  const estimate = costModel.estimate(reference, plan);
  const strategy = costModel.choose(estimate, plan);

  const start = now();
  let result;
  if (strategy === 'reuse') {
    result = await runScenario(workflow, { input, reference, scenario, signal, inputDigest });
  } else if (reference.service.fork) {
    result = await runBaseline(workflow, { input, service: reference.service.fork(), scenario, signal });
  } else {
    // No O(1) fork (a networked service): isolation still requires a restore to the base.
    await reference.service.restore(reference.base.id);
    result = await runBaseline(workflow, { input, service: reference.service, scenario, signal });
  }

  const ms = now() - start;
  const entry = { strategy, ms, estimate, reusableSteps: plan.reusableSteps, firstInvalid: plan.firstInvalid };
  costModel.history.push(entry);
  return { ...result, ...entry };
}
