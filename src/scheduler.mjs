/**
 * Bounded scheduling and memory management.
 *
 * Two things this must guarantee, because the engine's correctness depends on them:
 *   - at most `concurrency` branches are in flight, so 10 000 alternatives cannot open 10 000
 *     forked worlds at once;
 *   - results come back in submission order regardless of completion order, so a run is
 *     reproducible and a p50/p99 measurement is not an artefact of scheduling luck.
 */
export class SchedulerClosed extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchedulerClosed';
  }
}

/**
 * Runs `tasks` with bounded concurrency and a bounded queue.
 *
 * Backpressure is explicit: when the queue would exceed `queueLimit`, the call rejects instead
 * of buffering without limit. Callers that want to wait can await `drain()`.
 */
export async function mapBounded(tasks, worker, { concurrency = 8, queueLimit = Infinity, signal = null } = {}) {
  const total = tasks.length;
  if (total === 0) return { results: [], peakInFlight: 0, rejected: 0 };
  if (total > queueLimit) {
    throw new SchedulerClosed(`queue limit exceeded: ${total} tasks with limit ${queueLimit}`);
  }

  const results = new Array(total);
  let next = 0;
  let peakInFlight = 0;
  let inFlight = 0;

  const run = async () => {
    for (;;) {
      if (signal && signal.aborted) throw new SchedulerClosed(signal.reason ?? 'scheduler aborted');
      const index = next++;
      if (index >= total) return;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        results[index] = await worker(tasks[index], index);
      } finally {
        inFlight -= 1;
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, run);
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((entry) => entry.status === 'rejected');
  if (failure) throw failure.reason;
  return { results, peakInFlight, rejected: 0 };
}

/**
 * Bounded snapshot retention. A reference run takes one snapshot per step; at 10 000 steps that
 * is 10 000 references held. The pool keeps only the snapshots a scenario can resume at and
 * evicts the rest in FIFO order, so memory is bounded independently of step count.
 */
export class SnapshotPool {
  #limit;
  #service;
  #held = [];
  #evicted = 0;

  constructor(service, limit) {
    this.#service = service;
    this.#limit = limit;
  }

  async take() {
    const snapshot = await this.#service.snapshot();
    this.#held.push(snapshot.id);
    while (this.#held.length > this.#limit) {
      const oldest = this.#held.shift();
      this.#service.forget?.(oldest);
      this.#evicted += 1;
    }
    return snapshot;
  }

  get evicted() {
    return this.#evicted;
  }

  get held() {
    return this.#held.length;
  }
}

/** Percentiles over a numeric sample, nearest-rank. */
export function percentiles(samples, points = [50, 95, 99]) {
  if (samples.length === 0) return Object.fromEntries(points.map((point) => [`p${point}`, null]));
  const sorted = [...samples].sort((a, b) => a - b);
  const out = {};
  for (const point of points) {
    const rank = Math.ceil((point / 100) * sorted.length) - 1;
    out[`p${point}`] = Number(sorted[Math.max(0, Math.min(sorted.length - 1, rank))].toFixed(3));
  }
  return out;
}
