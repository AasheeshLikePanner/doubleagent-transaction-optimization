import { createServer } from 'node:http';
import { VersionedStore, EffectLedger } from './core.mjs';
import { LostResponse, InjectedFailure } from './local-service.mjs';

const JSON_HEADERS = { 'content-type': 'application/json', connection: 'close' };

/** Live version for one dependency descriptor. */
function readVersion(store, dep) {
  return dep.kind === 'range' ? store.prefixVersion(dep.prefix) : (store.get(dep.key)?.version ?? -1);
}

/**
 * HTTP adapter: the same service contract as `createLocalService`, over a loopback server with
 * real sockets. Used for product-fidelity demonstrations; the engine never imports it, so the
 * same engine code also runs in-process at scale.
 *
 * Fault injection is real: `drop-after-commit` commits the effect and then destroys the socket,
 * so the client sees a network error for a write that did happen.
 */
export async function startService() {
  let store = VersionedStore.empty();
  let ledger = EffectLedger.empty();
  const snapshots = new Map();
  let nextSnapshot = 0;
  let requests = 0;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests += 1;
      let body = {};
      if (chunks.length > 0) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, JSON_HEADERS).end('bad json');
          return;
        }
      }
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const json = (status, payload) => res.writeHead(status, JSON_HEADERS).end(JSON.stringify(payload));

      if (req.method === 'GET' && path === '/_state') {
        json(200, { digest: store.digest(), size: store.size, versions: store.versions(), state: store.toObject() });
        return;
      }
      if (req.method === 'GET' && path === '/_versions') {
        json(200, { versions: store.versions() });
        return;
      }
      if (req.method === 'GET' && path === '/_ledger') {
        json(200, { digest: ledger.digest(), items: ledger.items() });
        return;
      }
      if (req.method === 'GET' && path === '/_prefix-version') {
        json(200, { version: store.prefixVersion(url.searchParams.get('prefix') ?? '') });
        return;
      }
      /**
       * Batched dependency validation. Over a network, one version read per dependency is one
       * round trip per dependency; a replayed prefix with 30 dependencies would cost 30 round
       * trips, which can exceed the cost of simply re-executing. This answers the whole set in
       * one request. It is a read-only query: it cannot change state.
       */
      if (req.method === 'POST' && path === '/_validate-batch') {
        const versions = {};
        for (const dep of body.deps ?? []) {
          versions[dep.id] = readVersion(store, dep);
        }
        json(200, { versions });
        return;
      }
      if (req.method === 'POST' && path === '/_snapshot') {
        const id = `s${nextSnapshot++}`;
        // O(1): two references into immutable structures. No digest is computed here, so
        // snapshot cost does not grow with world size.
        snapshots.set(id, { store, ledger });
        json(200, { id });
        return;
      }
      if (req.method === 'POST' && path === '/_restore') {
        const snapshot = snapshots.get(body.id);
        if (!snapshot) {
          json(404, { error: `unknown snapshot ${body.id}` });
          return;
        }
        store = snapshot.store;
        ledger = snapshot.ledger;
        json(200, { id: body.id });
        return;
      }
      if (req.method === 'POST' && path === '/_reset') {
        store = VersionedStore.empty();
        ledger = EffectLedger.empty();
        json(200, { ok: true });
        return;
      }
      if (req.method === 'GET' && path === '/kv') {
        const result = store.scan(url.searchParams.get('prefix') ?? '');
        json(200, { version: result.version, entries: result.entries });
        return;
      }
      if (req.method === 'GET' && path.startsWith('/kv/')) {
        const key = decodeURIComponent(path.slice('/kv/'.length));
        const entry = store.get(key);
        if (!entry) {
          json(404, { error: `missing key ${key}`, version: -1 });
          return;
        }
        json(200, { key, value: entry.value, version: entry.version });
        return;
      }
      if (req.method === 'PUT' && path.startsWith('/kv/')) {
        const key = decodeURIComponent(path.slice('/kv/'.length));
        store = store.set(key, body.value);
        json(200, { key, version: store.get(key).version });
        return;
      }
      if (req.method === 'DELETE' && path.startsWith('/kv/')) {
        const key = decodeURIComponent(path.slice('/kv/'.length));
        store = store.delete(key);
        json(200, { deleted: true });
        return;
      }
      if (req.method === 'POST' && path === '/effects') {
        const fault = req.headers['x-fault'];
        if (fault === 'fail-before-commit') {
          // The inverse of the lost response: rejected before anything is durable.
          json(500, { error: 'injected failure' });
          return;
        }
        ledger = ledger.append({ opId: body.opId, amount: body.amount, seq: ledger.size });
        if (fault === 'drop-after-commit') {
          // The write is durable; the client never learns that.
          req.socket.destroy();
          return;
        }
        json(200, { committed: true, seq: ledger.size - 1 });
        return;
      }
      json(404, { error: `unknown route ${req.method} ${path}` });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const getJson = async (path) => (await fetch(`${base}${path}`)).json();

  return {
    kind: 'http',
    url: base,
    get requests() {
      return requests;
    },
    async read(key) {
      const response = await fetch(`${base}/kv/${encodeURIComponent(key)}`);
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`kv read ${key} failed: ${response.status}`);
      const body = await response.json();
      return { value: body.value, version: body.version };
    },
    async write(key, value) {
      const response = await fetch(`${base}/kv/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      if (!response.ok) throw new Error(`kv write ${key} failed: ${response.status}`);
      return response.json();
    },
    async delete(key) {
      const response = await fetch(`${base}/kv/${encodeURIComponent(key)}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`kv delete ${key} failed: ${response.status}`);
      return response.json();
    },
    async scan(prefix) {
      return getJson(`/kv?prefix=${encodeURIComponent(prefix)}`);
    },
    async prefixVersion(prefix) {
      return (await getJson(`/_prefix-version?prefix=${encodeURIComponent(prefix)}`)).version;
    },
    /** One round trip for a whole dependency set. Returns a Map of dependency id -> version. */
    async validateBatch(entries) {
      const response = await fetch(`${base}/_validate-batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deps: entries.map(([id, dep]) => ({ id, kind: dep.kind, key: dep.key, prefix: dep.prefix })),
        }),
      });
      if (!response.ok) throw new Error(`batch validation failed: ${response.status}`);
      const body = await response.json();
      return new Map(Object.entries(body.versions));
    },
    async effect(opId, amount, fault = null) {
      const headers = fault
        ? { 'content-type': 'application/json', 'x-fault': fault }
        : { 'content-type': 'application/json' };
      let response;
      try {
        response = await fetch(`${base}/effects`, { method: 'POST', headers, body: JSON.stringify({ opId, amount }) });
      } catch (error) {
        // The commit may or may not have happened; the client cannot tell.
        throw new LostResponse(`effect ${opId} transport failure: ${error.message}`);
      }
      if (response.status === 500) throw new InjectedFailure(`effect ${opId} rejected before commit`);
      if (!response.ok) throw new Error(`effect ${opId} failed: ${response.status}`);
      return response.json();
    },
    async ledger() {
      return getJson('/_ledger');
    },
    async snapshot() {
      const response = await fetch(`${base}/_snapshot`, { method: 'POST', body: '{}' });
      return response.json();
    },
    async restore(id) {
      const response = await fetch(`${base}/_restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) throw new Error(`restore ${id} failed: ${response.status}`);
      return response.json();
    },
    async versions() {
      return (await getJson('/_versions')).versions;
    },
    async state() {
      return getJson('/_state');
    },
    async reset() {
      const response = await fetch(`${base}/_reset`, { method: 'POST', body: '{}' });
      return response.json();
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
