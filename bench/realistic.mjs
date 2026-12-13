/**
 * Realistic expensive workloads. No sleeps, no busy loops, no weakened baseline.
 *
 * Two workload families whose step cost arises from real work:
 *
 *   1. HTTP  - a stateful service over loopback TCP. Every read/write/effect is a real round
 *              trip with request parsing and JSON serialisation. This is the shape of the
 *              DoubleAgent/Islo integration: a workflow driving a real service API.
 *   2. SQLite - real transactions through node:sqlite. Measures what branching a real database
 *              costs (savepoint restore vs copying the database file), which is the question a
 *              copy-on-write state engine has to answer for a storage-backed target.
 *
 * Each alternative is compared three ways against the same workflow and assertions:
 *   - always full execution        (the baseline a competent tool does today)
 *   - always incremental reuse
 *   - adaptive                     (the cost model decides)
 *
 *   node bench/realistic.mjs
 */
import { startService } from '../src/service.mjs';
import { createLocalService } from '../src/local-service.mjs';
import { runReference, runBaseline, runScenario, readWorld } from '../src/engine.mjs';
import { CostModel, runAdaptive } from '../src/adaptive.mjs';
import { percentiles } from '../src/scheduler.mjs';

const med = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
};
const round = (v, d = 3) => (v === null ? null : Number(v.toFixed(d)));
const STEPS = Number(process.env.STEPS ?? 24);
const ALTERNATIVES = Number(process.env.ALTERNATIVES ?? 60);

const out = {
  hardware: { node: process.version, platform: `${process.platform}/${process.arch}` },
  config: { steps: STEPS, alternatives: ALTERNATIVES },
  http: null,
  sqlite: null,
  notes: [],
};

/** Workflow used for both transports: a long chain of reads, so reuse has a prefix to save. */
const chainWorkflow = async (ops) => {
  let last = 0;
  for (let i = 0; i < STEPS; i += 1) {
    const row = await ops.read(`order/${i}/amount`);
    last = row.amount;
    if (i % 6 === 5) await ops.write(`w/${i}`, { last });
  }
  await ops.charge('charge:final', last);
};

const seededWorld = () => {
  const world = {};
  for (let i = 0; i < STEPS; i += 1) world[`order/${i}/amount`] = { amount: 100 + i };
  return world;
};

/** Change the dependency read at step `cut`, so exactly `cut` steps stay reusable. */
const invalidationAt = (cut) => ({
  changedKeys: [`order/${cut}/amount`],
  faults: { reads: { [`order/${cut}/amount`]: { amount: 9999 } } },
});

// ------------------------------------------------------------------ HTTP
async function httpSection() {
  const service = await startService();
  const workflow = chainWorkflow;
  try {
    for (const [key, value] of Object.entries(seededWorld())) await service.write(key, value);
    const reference = await runReference(workflow, { input: {}, service });
    const avgStepMs = reference.durationMs / Math.max(1, reference.trace.length);

    const costModel = new CostModel();
    const calibration = costModel.calibrate(service, reference);

    const cuts = [0, 6, 12, 18, STEPS - 1, null];
    const rows = [];
    let baselineRequests = 0;
    let reuseRequests = 0;

    for (const cut of cuts) {
      const scenario = cut === null ? { faults: {} } : invalidationAt(cut);
      const full = [];
      const reuse = [];
      const adaptive = [];
      let strategyReuse = 0;
      for (let i = 0; i < ALTERNATIVES; i += 1) {
        // full - the timer includes the restore that isolation requires, so the baseline is
        // not given a free starting state that the reuse path has to pay for.
        let t = performance.now();
        await service.restore(reference.base.id);
        const r0 = service.requests;
        await runBaseline(workflow, { input: {}, service, scenario });
        full.push(performance.now() - t);
        baselineRequests += service.requests - r0;

        // reuse
        t = performance.now();
        const r1 = service.requests;
        await runScenario(workflow, { input: {}, reference, scenario });
        reuse.push(performance.now() - t);
        reuseRequests += service.requests - r1;

        // adaptive
        t = performance.now();
        const decided = await runAdaptive(workflow, { input: {}, reference, scenario, costModel });
        adaptive.push(performance.now() - t);
        if (decided.strategy === 'reuse') strategyReuse += 1;
      }

      const fullMed = med(full);
      const reuseMed = med(reuse);
      const adaptiveMed = med(adaptive);
      rows.push({
        changeAtStep: cut,
        reusablePrefixPct: cut === null ? 100 : round((100 * cut) / STEPS, 0),
        fullMs: percentiles(full),
        reuseMs: percentiles(reuse),
        adaptiveMs: percentiles(adaptive),
        speedupReuseVsFull: round(fullMed / reuseMed, 2),
        speedupAdaptiveVsFull: round(fullMed / adaptiveMed, 2),
        // Regret: how much slower the adaptive choice was than the better of the two.
        regretVsBest: round(adaptiveMed / Math.min(fullMed, reuseMed) - 1, 3),
        adaptiveChoseReusePct: round((100 * strategyReuse) / ALTERNATIVES, 0),
      });
    }

    out.http = {
      stepCostMs: round(avgStepMs, 3),
      referenceRunMs: round(reference.durationMs, 1),
      calibrationMs: Object.fromEntries(Object.entries(calibration).map(([k, v]) => [k, round(v, 4)])),
      requests: {
        fullPerAlternative: round(baselineRequests / (ALTERNATIVES * cuts.length), 1),
        reusePerAlternative: round(reuseRequests / (ALTERNATIVES * cuts.length), 1),
      },
      rows,
    };
  } finally {
    await service.close();
  }
}

// ---------------------------------------------------------------- SQLite
async function sqliteSection() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (error) {
    out.notes.push(`node:sqlite unavailable (${error.message}); SQLite section not run`);
    return;
  }
  const { mkdtempSync, copyFileSync, statSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'branchcheck-sqlite-'));
  const dbPath = join(dir, 'state.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF;');
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER NOT NULL);');
    db.exec('CREATE TABLE effects (id INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL, amount REAL NOT NULL);');
    const insert = db.prepare('INSERT INTO kv (key, value, version) VALUES (?, ?, ?)');
    const setStmt = db.prepare('UPDATE kv SET value = ?, version = ? WHERE key = ?');
    const getStmt = db.prepare('SELECT value, version FROM kv WHERE key = ?');
    const getEffect = db.prepare('SELECT COUNT(*) AS n FROM effects WHERE op_id = ?');
    const insEffect = db.prepare('INSERT INTO effects (op_id, amount) VALUES (?, ?)');
    let versionSeq = 0;

    db.exec('BEGIN');
    for (let i = 0; i < STEPS; i += 1) insert.run(`order/${i}/amount`, JSON.stringify({ amount: 100 + i }), ++versionSeq);
    db.exec('COMMIT');

    /** A real transaction batch: reads, updates and an external effect, all durable. */
    const runSteps = (count) => {
      db.exec('BEGIN');
      for (let i = 0; i < count; i += 1) {
        const row = getStmt.get(`order/${i}/amount`);
        const value = JSON.parse(row.value);
        if (i % 6 === 5) setStmt.run(JSON.stringify({ last: value.amount }), ++versionSeq, `w/${i}`);
      }
      insEffect.run('charge:final', 1);
      db.exec('COMMIT');
    };

    const time = (fn, reps = 200) => {
      const samples = [];
      for (let i = 0; i < reps; i += 1) {
        const t = performance.now();
        fn(i);
        samples.push(performance.now() - t);
      }
      return samples;
    };

    const fullRun = time(() => runSteps(STEPS));
    const savepointRestore = time(() => {
      db.exec('SAVEPOINT branch');
      db.exec('ROLLBACK TO SAVEPOINT branch');
      db.exec('RELEASE SAVEPOINT branch');
    });
    const fileCopy = time(() => {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      copyFileSync(dbPath, join(dir, 'branch-copy.db'));
    }, 20);

    out.sqlite = {
      records: STEPS,
      dbBytes: statSync(dbPath).size,
      fullWorkflowMs: percentiles(fullRun),
      savepointOpenRollbackMs: percentiles(savepointRestore),
      fileCopyPerBranchMs: percentiles(fileCopy),
      branchCostRatio: round(med(fileCopy) / med(savepointRestore), 1),
      note:
        'A real DB gives cheap savepoint restore but no isolated branch: N branches sharing one ' +
        'database would contaminate each other, so isolation today costs a database file copy. ' +
        'O(1) branching requires a copy-on-write storage engine, which SQLite does not provide.',
    };
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await httpSection();
await sqliteSection();
console.log(JSON.stringify(out, null, 2));
