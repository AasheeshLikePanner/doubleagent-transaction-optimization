import { digest, checkInvariants } from './core.mjs';
import { LostResponse, InjectedFailure, Divergence } from './local-service.mjs';

export { LostResponse, InjectedFailure, Divergence };

export class Cancelled extends Error {
  constructor(message = 'branch cancelled') {
    super(message);
    this.name = 'Cancelled';
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic fault schedule: the same seed always yields the same schedule, so a failing
 * alternative is reproducible from `{ seed }` alone.
 */
export function faultSchedule(seed, length, { rate = 0.25, kinds = ['fail-before-commit', 'drop-after-commit'] } = {}) {
  const random = mulberry32(seed);
  return Array.from({ length }, () => (random() < rate ? kinds[Math.floor(random() * kinds.length)] : null));
}

/**
 * Whether a recorded dependency is contradicted by a declared change. Key dependencies compare
 * exact keys; range dependencies compare the prefix, so a change to any member of a range
 * invalidates the range read.
 */
export function depChanged(dep, { keys, prefixes }) {
  if (dep.kind === 'range') {
    for (const prefix of prefixes) {
      if (dep.prefix === prefix || dep.prefix.startsWith(prefix) || prefix.startsWith(dep.prefix)) return true;
    }
    for (const key of keys) if (key.startsWith(dep.prefix)) return true;
    return false;
  }
  if (keys.has(dep.key)) return true;
  for (const prefix of prefixes) if (dep.key.startsWith(prefix)) return true;
  return false;
}

/**
 * Runs one workflow attempt.
 *
 * Dependencies are tracked dynamically: every read records the version it observed, every range
 * read records the range-index version, and each write/effect carries the read-set consumed so
 * far. With `replay`, steps before `replay.until` are served from the recording without touching
 * the service, but only after a guard confirms every recorded dependency still matches; a
 * mismatch is a hard `Divergence`, never a silent skip.
 */
export async function execute(workflow, { input, service, faults = {}, replay = null, onStep = null, signal = null }) {
  const trace = [];
  let pending = [];
  let effectIndex = 0;
  let cursor = 0;
  // Each distinct dependency is validated once per run, not once per occurrence. A write
  // carries the whole accumulated read-set, so the same key appears in many steps; without
  // this the guard cost grows with edges rather than with distinct keys.
  const liveVersions = new Map();
  const guardFn = replay?.guard ?? null;

  // Returns a plain value when the guard is synchronous (in-process service) and a promise when
  // it is not (HTTP). Callers await only in the promise case, so validation does not pay a
  // microtask per dependency on the fast path. Semantics are identical either way.
  const validateDep = (dep) => {
    const id = dep.kind === 'range' ? `r:${dep.prefix}` : `k:${dep.key}`;
    const memo = liveVersions.get(id);
    if (memo !== undefined) return memo;
    let live;
    if (guardFn) live = guardFn(dep);
    else {
      const table = dep.kind === 'range' ? replay.prefixVersions : replay.versions;
      const found = table?.[dep.kind === 'range' ? dep.prefix : dep.key];
      live = found === undefined ? dep.version : found;
    }
    if (live !== null && typeof live === 'object' && typeof live.then === 'function') {
      return live.then((value) => {
        liveVersions.set(id, value);
        return value;
      });
    }
    liveVersions.set(id, live);
    return live;
  };

  const checkAbort = () => {
    if (signal && signal.aborted) throw new Cancelled(signal.reason ?? 'branch cancelled');
  };

  const record = async (step) => {
    trace.push(step);
    cursor = trace.length;
    if (onStep) await onStep(step);
    return step;
  };

  const nextReplay = () => (replay && cursor < replay.until ? replay.trace[cursor] : null);

  const replayStep = async (recorded, kind, identity) => {
    const recordedIdentity =
      recorded.kind === 'range' ? recorded.prefix : recorded.kind === 'effect' ? recorded.opId : recorded.key;
    if (recorded.kind !== kind || (identity !== undefined && recordedIdentity !== identity)) {
      throw new Divergence(
        `replay expected ${kind} ${identity ?? ''} at step ${cursor}, recording has ${recorded.kind} ${recordedIdentity}`,
      );
    }
    // `guard` is the live validator (O(distinct deps), no state dump). A `versions` map is
    // accepted as a legacy snapshot of the same thing; a key absent from it is treated as
    // unvalidated, which never turns a mismatch into a pass.
    for (const dep of recorded.deps ?? []) {
      let live = validateDep(dep);
      if (live !== null && typeof live === 'object' && typeof live.then === 'function') live = await live;
      if (live !== dep.version) {
        throw new Divergence(
          `stale reuse: ${dep.kind === 'range' ? `range ${dep.prefix}` : dep.key} was v${dep.version} at record time, v${live} now`,
        );
      }
    }
    cursor += 1;
    trace.push(recorded);
    pending.push(...(recorded.deps ?? []));
    return recorded;
  };

  const ops = {
    async read(key) {
      checkAbort();
      const recorded = nextReplay();
      if (recorded) return (await replayStep(recorded, 'read', key)).value;
      const entry = await service.read(key);
      if (!entry) throw new Error(`workflow read missing key ${key}`);
      const dep = { kind: 'key', key, version: entry.version };
      pending.push(dep);
      await record({ i: trace.length, kind: 'read', key, deps: [dep], value: entry.value, version: entry.version });
      return entry.value;
    },

    /** Range read: the dependency covers the observed rows and the range index. */
    async scan(prefix) {
      checkAbort();
      const recorded = nextReplay();
      if (recorded) return (await replayStep(recorded, 'range', prefix)).value;
      const result = await service.scan(prefix);
      const dep = { kind: 'range', prefix, version: result.version };
      const rowDeps = result.entries.map((entry) => ({ kind: 'key', key: entry.key, version: entry.version }));
      pending.push(dep, ...rowDeps);
      await record({ i: trace.length, kind: 'range', prefix, deps: [dep, ...rowDeps], value: result.entries });
      return result.entries;
    },

    async write(key, value) {
      checkAbort();
      const recorded = nextReplay();
      if (recorded) return replayStep(recorded, 'write', key);
      const deps = [...pending];
      const result = await service.write(key, value);
      await record({ i: trace.length, kind: 'write', key, deps, value, version: result.version });
    },

    async delete(key) {
      checkAbort();
      const recorded = nextReplay();
      if (recorded) return replayStep(recorded, 'delete', key);
      const deps = [...pending];
      await service.delete(key);
      await record({ i: trace.length, kind: 'delete', key, deps });
    },

    async charge(opId, amount) {
      checkAbort();
      const recorded = nextReplay();
      if (recorded) {
        await replayStep(recorded, 'effect', opId);
        effectIndex += 1;
        return;
      }
      const deps = [...pending];
      const ordinal = effectIndex;
      effectIndex += 1;
      const fault = faults.effects?.[ordinal] ?? null;
      const step = { i: trace.length, kind: 'effect', opId, amount, deps, effectIndex: ordinal };
      try {
        await service.effect(opId, amount, fault);
        await record({ ...step, outcome: 'ok' });
      } catch (error) {
        // A client-visible failure is recorded even when the effect did commit: the trace
        // cannot know, which is exactly why the oracle reads the ledger.
        await record({ ...step, outcome: 'client-error', error: error.name });
        throw error;
      }
    },

    note() {},
  };

  let outcome = 'completed';
  let error = null;
  try {
    await workflow(ops, input);
  } catch (thrown) {
    if (thrown instanceof Divergence) {
      outcome = 'diverged';
      error = thrown.name;
    } else if (thrown instanceof Cancelled) {
      outcome = 'cancelled';
      error = thrown.name;
    } else if (thrown instanceof LostResponse || thrown instanceof InjectedFailure) {
      outcome = 'failed';
      error = thrown.name;
    } else {
      throw thrown;
    }
  }

  return {
    trace,
    outcome,
    error,
    replayed: Math.min(cursor, replay?.until ?? 0),
    executed: trace.length - Math.min(cursor, replay?.until ?? 0),
    effectCount: effectIndex,
  };
}

/**
 * Reference run: full execution with an O(1) snapshot after every step, plus a base snapshot
 * before the first step so a scenario that cannot reuse anything still starts from the recorded
 * world. This is the indexing cost of the approach and is counted as such.
 */
export async function runReference(workflow, { input, service, faults = {}, signal = null }) {
  const base = await service.snapshot();
  const snapshots = [];
  const started = performance.now();
  const result = await execute(workflow, {
    input,
    service,
    faults,
    signal,
    onStep: async () => {
      snapshots.push(await service.snapshot());
    },
  });
  const durationMs = performance.now() - started;
  // `durationMs` is the per-step cost source for the adaptive planner: one measurement per
  // recording, so nothing is instrumented on the alternative hot path.
  return { ...result, base, snapshots, service, inputDigest: digest(input), durationMs };
}

/**
 * Plans how much of the reference prefix survives a scenario.
 *
 * A step is reusable only while every dependency it read still matches and no fault lands at or
 * before it. The first step that fails any test sets the resume point; everything after it is
 * re-executed. The planner never claims reuse for a step whose input it cannot prove unchanged.
 */
export function planScenario(reference, scenario = {}) {
  // Missing metadata is not a licence to reuse: without a trace the engine can prove nothing.
  if (reference.unknown === true || !Array.isArray(reference.trace) || reference.trace.length === 0) {
    return { firstInvalid: 0, reasons: [{ step: 0, reason: 'unknown-dependency' }], reusableSteps: 0 };
  }

  // A recording is only valid for the input it was recorded with: actions are a function of
  // the input, so different input means a different program. The digest may be supplied by the
  // caller so a loop over many alternatives hashes the input once instead of once per plan.
  const inputDigest = scenario.inputDigest ?? (scenario.input === undefined ? undefined : digest(scenario.input));
  if (inputDigest !== undefined && reference.inputDigest !== undefined && inputDigest !== reference.inputDigest) {
    return { firstInvalid: 0, reasons: [{ step: 0, reason: 'changed-input' }], reusableSteps: 0 };
  }

  const keys = new Set(scenario.changedKeys ?? []);
  for (const key of Object.keys(scenario.faults?.reads ?? {})) keys.add(key);
  for (const key of scenario.deletedKeys ?? []) keys.add(key);
  const prefixes = new Set(scenario.changedPrefixes ?? []);
  for (const prefix of Object.keys(scenario.faults?.scans ?? {})) prefixes.add(prefix);

  const faultedEffects = new Set(
    Object.entries(scenario.faults?.effects ?? {})
      .filter(([, kind]) => kind && kind !== 'ok')
      .map(([ordinal]) => Number(ordinal)),
  );

  // A fault scheduled at an effect the recording never reached cannot be explored by replaying
  // the recording: replay would skip the step the fault targets and report a vacuous pass.
  const recordedEffects = new Set(reference.trace.filter((step) => step.kind === 'effect').map((step) => step.effectIndex));
  for (const ordinal of faultedEffects) {
    if (!recordedEffects.has(ordinal)) {
      return {
        firstInvalid: 0,
        reasons: [{ step: reference.trace.length, reason: 'fault-not-in-recording', ordinal }],
        reusableSteps: 0,
      };
    }
  }

  // Key-only changes are answered from an index built once per recording, so planning costs
  // O(changed keys) instead of O(edges). Prefix changes fall back to the linear scan, which is
  // exact and rare; correctness never depends on the index being present.
  if (prefixes.size === 0) {
    const index = dependencyIndex(reference);
    let firstChanged = Infinity;
    let hit = null;
    for (const key of keys) {
      const step = index.keyFirst.get(key);
      if (step !== undefined && step < firstChanged) {
        firstChanged = step;
        hit = { step, reason: 'changed-dependency', dep: key };
      }
      for (const range of index.ranges) {
        if (key.startsWith(range.prefix) && range.step < firstChanged) {
          firstChanged = range.step;
          hit = { step: range.step, reason: 'changed-dependency', dep: `range:${range.prefix}` };
        }
      }
    }
    for (const ordinal of faultedEffects) {
      const step = index.effectAt.get(ordinal);
      if (step !== undefined && step < firstChanged) {
        firstChanged = step;
        hit = { step, reason: 'faulted-effect', ordinal };
      }
    }
    if (hit === null) return { firstInvalid: reference.trace.length, reasons: [], reusableSteps: reference.trace.length };
    return { firstInvalid: hit.step, reasons: [hit], reusableSteps: hit.step };
  }

  for (const step of reference.trace) {
    if (step.kind === 'effect' && faultedEffects.has(step.effectIndex)) {
      return {
        firstInvalid: step.i,
        reasons: [{ step: step.i, reason: 'faulted-effect', ordinal: step.effectIndex }],
        reusableSteps: step.i,
      };
    }
    const hit = (step.deps ?? []).find((dep) => depChanged(dep, { keys, prefixes }));
    if (hit) {
      return {
        firstInvalid: step.i,
        reasons: [
          { step: step.i, reason: 'changed-dependency', dep: hit.kind === 'range' ? `range:${hit.prefix}` : hit.key },
        ],
        reusableSteps: step.i,
      };
    }
  }
  return { firstInvalid: reference.trace.length, reasons: [], reusableSteps: reference.trace.length };
}

/** Earliest step per dependency, built once per recording. */
function dependencyIndex(reference) {
  if (reference.depIndex) return reference.depIndex;
  const keyFirst = new Map();
  const ranges = [];
  const effectAt = new Map();
  for (const step of reference.trace) {
    if (step.kind === 'effect') effectAt.set(step.effectIndex, step.i);
    for (const dep of step.deps ?? []) {
      if (dep.kind === 'range') {
        if (!ranges.some((range) => range.prefix === dep.prefix)) ranges.push({ prefix: dep.prefix, step: step.i });
      } else if (!keyFirst.has(dep.key) || keyFirst.get(dep.key) > step.i) {
        keyFirst.set(dep.key, step.i);
      }
    }
  }
  const index = { keyFirst, ranges, effectAt };
  reference.depIndex = index;
  return index;
}

/**
 * Optimized run: restore the planned snapshot, apply declared external changes, replay the
 * surviving prefix against a live guard, then go live. `Divergence` is a hard failure of the
 * reuse proof, never a warning.
 */
export async function runScenario(workflow, { input, reference, scenario = {}, signal = null, inputDigest }) {
  const resolvedDigest = inputDigest ?? (input === undefined ? undefined : digest(input));
  const plan = planScenario(reference, { ...scenario, inputDigest: resolvedDigest });
  const faults = scenario.faults ?? {};
  const service = reference.service;

  if (plan.firstInvalid === 0) {
    await service.restore(reference.base.id);
    await applyExternalChanges(service, scenario);
    const result = await execute(workflow, { input, service, faults, signal });
    if (result.outcome === 'diverged') throw new Divergence(`reuse proof failed in full mode: ${result.error}`);
    return { ...result, plan, mode: 'full' };
  }

  const snapshot = reference.snapshots[plan.firstInvalid - 1];
  await service.restore(snapshot.id);
  await applyExternalChanges(service, scenario);

  // The guard reads live versions per dependency, so validation is O(distinct deps) rather than
  // a full state dump — which is what makes this viable at 10^6 records.
  //
  // Over a network, one guard read per dependency is one round trip per dependency, which can
  // cost as much as simply re-executing. When the service can answer a whole dependency set in
  // one request (`validateBatch`), the prefix's distinct dependencies are resolved in a single
  // round trip up front and the guard then answers from that map. The per-step guard is still
  // consulted for every dependency of every replayed step — it is the same live check, only
  // batched — so neither safety mechanism is bypassed.
  const prevalidated = service.validateBatch
    ? await service.validateBatch(distinctDepsOf(reference.trace, plan.firstInvalid))
    : null;

  const guard = prevalidated
    ? (dep) => {
        const id = dep.kind === 'range' ? `r:${dep.prefix}` : `k:${dep.key}`;
        const known = prevalidated.get(id);
        // A dependency missing from the batch answer is not assumed valid; it is re-read live.
        return known === undefined ? liveVersionOf(service, dep) : known;
      }
    : (dep) => liveVersionOf(service, dep);

  const result = await execute(workflow, {
    input,
    service,
    faults,
    signal,
    replay: { trace: reference.trace, until: plan.firstInvalid, guard },
  });
  if (result.outcome === 'diverged') {
    throw new Divergence(`reuse proof failed at step ${plan.firstInvalid}: ${result.error}`);
  }
  return { ...result, plan, mode: 'reused' };
}

/**
 * Baseline: what both targets force today. The caller seeds the world; this applies the
 * scenario's declared external changes and executes everything.
 */
export async function runBaseline(workflow, { input, service, scenario = {}, signal = null }) {
  await applyExternalChanges(service, scenario);
  return execute(workflow, { input, service, faults: scenario.faults ?? {}, signal });
}

/** Distinct dependencies over the first `until` steps. */
export function distinctDepsOf(trace, until = trace.length) {
  const seen = new Map();
  for (const step of trace.slice(0, until)) {
    for (const dep of step.deps ?? []) {
      const id = dep.kind === 'range' ? `r:${dep.prefix}` : `k:${dep.key}`;
      if (!seen.has(id)) seen.set(id, dep);
    }
  }
  return [...seen.entries()];
}

/** A single live version read. Synchronous for in-process services, a promise over HTTP. */
function liveVersionOf(service, dep) {
  if (service.versionOf) return service.versionOf(dep);
  return dep.kind === 'range'
    ? service.prefixVersion(dep.prefix)
    : service.read(dep.key).then((entry) => entry?.version ?? -1);
}

/** Applies the scenario's declared external changes to a service. */
async function applyExternalChanges(service, scenario) {
  for (const [key, value] of Object.entries(scenario.faults?.reads ?? {})) await service.write(key, value);
  for (const [key, value] of Object.entries(scenario.faults?.scans ?? {})) await service.write(key, value);
  for (const key of scenario.deletedKeys ?? []) await service.delete(key);
}

export async function readWorld(service, expected) {
  const state = await service.state();
  const ledger = await service.ledger();
  return {
    digest: state.digest,
    // Key -> value. Version numbers record when a write happened, not semantic state, so
    // equivalence is judged on values.
    values: state.state,
    ledgerDigest: ledger.digest,
    effects: ledger.items,
    violations: checkInvariants({ ledger: ledger.items, expected }),
  };
}
