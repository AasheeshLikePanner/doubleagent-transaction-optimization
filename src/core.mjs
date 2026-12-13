import { createHash } from 'node:crypto';

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function digest(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16);
}

/**
 * Persistent AVL tree, immutable and path-copying.
 *
 * The previous implementation was a linked list of write nodes, which made `get` O(number of
 * writes since the fork). That is unusable at 10^6 records: it is O(n) per read. A balanced
 * tree keeps `get`/`set`/`delete` at O(log n) and, because nodes are never mutated, a branch is
 * a single root reference — O(1) to create, O(log n) to diverge.
 */
const height = (node) => (node === null ? 0 : node.height);
const count = (node) => (node === null ? 0 : node.count);

function node(key, value, version, left, right) {
  return {
    key,
    value,
    version,
    left,
    right,
    height: 1 + Math.max(height(left), height(right)),
    count: 1 + count(left) + count(right),
  };
}

function rotateLeft(root) {
  const pivot = root.right;
  const moved = node(root.key, root.value, root.version, root.left, pivot.left);
  return node(pivot.key, pivot.value, pivot.version, moved, pivot.right);
}

function rotateRight(root) {
  const pivot = root.left;
  const moved = node(root.key, root.value, root.version, pivot.right, root.right);
  return node(pivot.key, pivot.value, pivot.version, pivot.left, moved);
}

function rebalance(root) {
  const balance = height(root.left) - height(root.right);
  if (balance > 1) {
    if (height(root.left.left) < height(root.left.right)) {
      return rotateRight(node(root.key, root.value, root.version, rotateLeft(root.left), root.right));
    }
    return rotateRight(root);
  }
  if (balance < -1) {
    if (height(root.right.right) < height(root.right.left)) {
      return rotateLeft(node(root.key, root.value, root.version, root.left, rotateRight(root.right)));
    }
    return rotateLeft(root);
  }
  return root;
}

function insert(root, key, value, version) {
  if (root === null) return { root: node(key, value, version, null, null), added: true };
  if (key === root.key) return { root: node(key, value, version, root.left, root.right), added: false };
  if (key < root.key) {
    const inserted = insert(root.left, key, value, version);
    return { root: rebalance(node(root.key, root.value, root.version, inserted.root, root.right)), added: inserted.added };
  }
  const inserted = insert(root.right, key, value, version);
  return { root: rebalance(node(root.key, root.value, root.version, root.left, inserted.root)), added: inserted.added };
}

function minimum(root) {
  let current = root;
  while (current.left !== null) current = current.left;
  return current;
}

function remove(root, key) {
  if (root === null) return { root: null, removed: false };
  if (key < root.key) {
    const result = remove(root.left, key);
    if (!result.removed) return { root, removed: false };
    return { root: rebalance(node(root.key, root.value, root.version, result.root, root.right)), removed: true };
  }
  if (key > root.key) {
    const result = remove(root.right, key);
    if (!result.removed) return { root, removed: false };
    return { root: rebalance(node(root.key, root.value, root.version, root.left, result.root)), removed: true };
  }
  if (root.left === null) return { root: root.right, removed: true };
  if (root.right === null) return { root: root.left, removed: true };
  const successor = minimum(root.right);
  const withoutSuccessor = remove(root.right, successor.key);
  return {
    root: rebalance(node(successor.key, successor.value, successor.version, root.left, withoutSuccessor.root)),
    removed: true,
  };
}

function get(root, key) {
  let current = root;
  while (current !== null) {
    if (key === current.key) return current;
    current = key < current.key ? current.left : current.right;
  }
  return null;
}

/**
 * Sorted range walk over one prefix. Descends past keys below the prefix, so the cost is
 * O(log n + k) rather than a full traversal.
 */
function scanPrefix(root, prefix, out) {
  if (root === null) return;
  if (root.key < prefix) {
    scanPrefix(root.right, prefix, out);
    return;
  }
  if (!root.key.startsWith(prefix)) {
    scanPrefix(root.left, prefix, out);
    // Keys above the prefix region cannot match; only descend while still inside it.
    if (root.key < `${prefix}\uffff`) scanPrefix(root.right, prefix, out);
    return;
  }
  scanPrefix(root.left, prefix, out);
  out.push(root);
  scanPrefix(root.right, prefix, out);
}

function inOrder(root, out) {
  if (root === null) return out;
  inOrder(root.left, out);
  out.push(root);
  inOrder(root.right, out);
  return out;
}

/**
 * Every prefix of a key, so a write bumps exactly the range indexes that contain it.
 *
 * Both forms of a separated prefix are emitted: `order` and `order/`. A range read of `order/`
 * records the version of the literal string `order/`, so omitting the separator-terminated form
 * would mean no write ever moved it and the live guard could not see a row inserted under a
 * scanned prefix.
 */
function prefixesOf(key) {
  const out = [''];
  let index = key.indexOf('/');
  while (index !== -1) {
    out.push(key.slice(0, index));
    out.push(key.slice(0, index + 1));
    index = key.indexOf('/', index + 1);
  }
  if (key.length > 0) out.push(key);
  return out;
}

export class VersionedStore {
  #root;
  #prefixes;
  #size;
  #next;

  constructor(root = null, prefixes = null, size = 0, next = 1) {
    this.#root = root;
    this.#prefixes = prefixes;
    this.#size = size;
    this.#next = next;
  }

  static empty() {
    return new VersionedStore();
  }

  static fromObject(object) {
    let store = VersionedStore.empty();
    for (const key of Object.keys(object).sort()) store = store.set(key, object[key]);
    return store;
  }

  /**
   * O(n) bulk load from sorted pairs. Building 10^6 records with repeated `set` is O(n log n)
   * and allocates ~20 nodes per insert; this allocates exactly one node per record.
   */
  static fromSorted(pairs) {
    const build = (lo, hi) => {
      if (lo >= hi) return null;
      const mid = (lo + hi) >> 1;
      const [key, value] = pairs[mid];
      return node(key, value, mid + 1, build(lo, mid), build(mid + 1, hi));
    };
    // Range indexes are created lazily by the first mutation of each prefix.
    return new VersionedStore(build(0, pairs.length), null, pairs.length, pairs.length + 1);
  }

  get size() {
    return this.#size;
  }

  get nextVersion() {
    return this.#next;
  }

  get root() {
    return this.#root;
  }

  /** O(log n). */
  get(key) {
    const found = get(this.#root, key);
    return found === null ? undefined : { value: found.value, version: found.version };
  }

  has(key) {
    return get(this.#root, key) !== null;
  }

  /** O(log n) allocation, sharing every untouched subtree with the previous root. */
  set(key, value, version = this.#next) {
    const inserted = insert(this.#root, key, value, version);
    let prefixes = this.#prefixes ?? VersionedStore.empty().#prefixes;
    let next = version + 1;
    for (const prefix of prefixesOf(key)) {
      const bumped = insert(prefixes, prefix, next++, next);
      prefixes = bumped.root;
    }
    return new VersionedStore(inserted.root, prefixes, inserted.added ? this.#size + 1 : this.#size, next);
  }

  delete(key) {
    const removed = remove(this.#root, key);
    if (!removed.removed) return this;
    let prefixes = this.#prefixes;
    let next = this.#next;
    for (const prefix of prefixesOf(key)) {
      prefixes = insert(prefixes, prefix, next++, next).root;
    }
    return new VersionedStore(removed.root, prefixes, this.#size - 1, next);
  }

  /** Version of the range index for a prefix, bumped by any insert/delete under it. */
  prefixVersion(prefix) {
    if (this.#prefixes === null) return 0;
    const found = get(this.#prefixes, prefix);
    return found === null ? 0 : found.value;
  }

  /** O(log n + k). */
  scan(prefix) {
    const out = [];
    scanPrefix(this.#root, prefix, out);
    return {
      version: this.prefixVersion(prefix),
      entries: out.map((entry) => ({ key: entry.key, value: entry.value, version: entry.version })),
    };
  }

  entries() {
    return inOrder(this.#root, []).map((entry) => [entry.key, { value: entry.value, version: entry.version }]);
  }

  toObject() {
    const out = {};
    for (const entry of inOrder(this.#root, [])) out[entry.key] = entry.value;
    return out;
  }

  versions() {
    const out = {};
    for (const entry of inOrder(this.#root, [])) out[entry.key] = entry.version;
    return out;
  }

  digest() {
    return digest(inOrder(this.#root, []).map((entry) => [entry.key, entry.version, entry.value]));
  }
}

/**
 * Append-only effect ledger as a persistent stack: append is O(1) and a snapshot is a
 * reference copy. Reading walks the stack once.
 */
class LedgerNode {
  constructor(previous, item, size) {
    this.previous = previous;
    this.item = item;
    this.size = size;
  }
}

export class EffectLedger {
  #tail;

  constructor(tail = null) {
    this.#tail = tail;
  }

  static empty() {
    return new EffectLedger(null);
  }

  get size() {
    return this.#tail === null ? 0 : this.#tail.size;
  }

  append(entry) {
    return new EffectLedger(new LedgerNode(this.#tail, entry, this.size + 1));
  }

  items() {
    const out = [];
    for (let current = this.#tail; current !== null; current = current.previous) out.push(current.item);
    return out.reverse();
  }

  digest() {
    return digest(this.items());
  }
}

/**
 * Independent oracle. Deliberately does not look at HTTP status codes: it reads the
 * committed effect log and the final state, which is what the outside world sees.
 */
export function checkInvariants({ ledger, expected }) {
  const violations = [];
  const byOp = new Map();
  for (const effect of ledger) byOp.set(effect.opId, (byOp.get(effect.opId) ?? 0) + 1);
  for (const [opId, count] of byOp) {
    if (count > 1) violations.push({ code: 'duplicate-effect', opId, count });
  }
  for (const expectedOp of expected) {
    const committed = ledger.filter((effect) => effect.opId === expectedOp.opId);
    const total = committed.reduce((sum, effect) => sum + effect.amount, 0);
    if (committed.length === 0) violations.push({ code: 'missing-effect', opId: expectedOp.opId });
    else if (committed.length === 1 && total !== expectedOp.amount) {
      violations.push({ code: 'wrong-amount', opId: expectedOp.opId, expected: expectedOp.amount, actual: total });
    }
  }
  const known = new Set(expected.map((op) => op.opId));
  for (const opId of byOp.keys()) {
    if (!known.has(opId)) violations.push({ code: 'unexpected-effect', opId });
  }
  return violations;
}
