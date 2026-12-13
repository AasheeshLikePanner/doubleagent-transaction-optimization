import { VersionedStore, EffectLedger } from './core.mjs';

export class LostResponse extends Error {
  constructor(message) {
    super(message);
    this.name = 'LostResponse';
  }
}

export class InjectedFailure extends Error {
  constructor(message) {
    super(message);
    this.name = 'InjectedFailure';
  }
}

export class Divergence extends Error {
  constructor(message) {
    super(message);
    this.name = 'Divergence';
  }
}

/**
 * In-process stateful service with the same contract as the HTTP adapter.
 *
 * The engine is transport-agnostic: it talks to this interface, so the same code runs against
 * a loopback HTTP server (product fidelity) or in-process (scale). Branching is O(1) because a
 * snapshot is a reference to an immutable root.
 */
export function createLocalService({ initial = {}, maxSnapshots = Infinity } = {}) {
  return createServiceFrom(VersionedStore.fromObject(initial), EffectLedger.empty(), maxSnapshots);
}

/**
 * A service whose world starts at an existing immutable root. Creating one is O(1) and gives
 * the branch its own snapshot space and ledger, so concurrent branches cannot see each other's
 * writes: isolation comes from immutability, not from coordination.
 */
function createServiceFrom(startStore, startLedger, maxSnapshots, inheritedLayers = null, counter = { n: 0 }) {
  let store = startStore;
  let ledger = startLedger;
  // Snapshots taken by THIS service. Inherited ones live in a parent chain rather than being
  // copied in: copying made `fork()` O(snapshots held), which is O(steps) per branch and
  // dominated every large branch family. A fork is now O(1) regardless of history depth.
  const own = new Map();
  const ownOrder = [];
  const layers = inheritedLayers;
  const stats = { reads: 0, writes: 0, deletes: 0, scans: 0, effects: 0, snapshots: 0, restores: 0 };

  const lookupSnapshot = (id) => {
    const local = own.get(id);
    if (local !== undefined) return local;
    for (let layer = layers; layer; layer = layer.prev) {
      const found = layer.map.get(id);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  const evict = () => {
    while (own.size > maxSnapshots && ownOrder.length > 0) {
      own.delete(ownOrder.shift());
    }
  };

  const service = {
    kind: 'local',

    read(key) {
      stats.reads += 1;
      return store.get(key);
    },

    write(key, value) {
      stats.writes += 1;
      store = store.set(key, value);
      return { version: store.get(key).version };
    },

    delete(key) {
      stats.deletes += 1;
      store = store.delete(key);
      return { deleted: true };
    },

    /** Range read: entries plus the range-index version that guards structural change. */
    scan(prefix) {
      stats.scans += 1;
      return store.scan(prefix);
    },

    prefixVersion(prefix) {
      return store.prefixVersion(prefix);
    },

    effect(opId, amount, fault = null) {
      stats.effects += 1;
      if (fault === 'fail-before-commit') {
        throw new InjectedFailure(`effect ${opId} rejected before commit`);
      }
      ledger = ledger.append({ opId, amount, seq: ledger.size });
      if (fault === 'drop-after-commit') {
        // Committed, then the client loses the answer. The ledger is the only witness.
        throw new LostResponse(`effect ${opId} response lost after commit`);
      }
      if (fault === 'delay') {
        throw new LostResponse(`effect ${opId} response lost after commit`);
      }
      return { committed: true, seq: ledger.size - 1 };
    },

    ledger() {
      const items = ledger.items();
      return { digest: ledger.digest(), items };
    },

    effectCount() {
      return ledger.size;
    },

    snapshot() {
      stats.snapshots += 1;
      const id = `s${counter.n++}`;
      // O(1): two references into immutable structures.
      own.set(id, { store, ledger });
      ownOrder.push(id);
      evict();
      return { id };
    },

    restore(id) {
      stats.restores += 1;
      const snapshot = lookupSnapshot(id);
      if (!snapshot) throw new Error(`unknown snapshot ${id}`);
      store = snapshot.store;
      ledger = snapshot.ledger;
      return { id };
    },

    forget(id) {
      own.delete(id);
      const index = ownOrder.indexOf(id);
      if (index !== -1) ownOrder.splice(index, 1);
    },

    /**
     * O(1) isolated branch from the current world, with its own ledger and snapshots.
     * Inherited checkpoints are shared by reference through a parent chain, so a branch can
     * resume from any recorded boundary without paying for the recording's snapshot count.
     */
    fork() {
      return createServiceFrom(store, ledger, maxSnapshots, { map: own, prev: layers }, counter);
    },

    versions() {
      return store.versions();
    },

    state() {
      return { digest: store.digest(), size: store.size, state: store.toObject() };
    },

    reset() {
      store = VersionedStore.empty();
      ledger = EffectLedger.empty();
      return { ok: true };
    },

    stats() {
      return { ...stats, snapshotsHeld: own.size, stateSize: store.size, effects: ledger.size };
    },

    /**
     * Synchronous version lookup for the replay guard. The local service is in-process, so the
     * guard does not need to cross a promise boundary; the HTTP adapter keeps the async form.
     */
    versionOf(dep) {
      return dep.kind === 'range' ? store.prefixVersion(dep.prefix) : (store.get(dep.key)?.version ?? -1);
    },
  };

  return service;
}
