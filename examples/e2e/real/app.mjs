/**
 * A local application with mutable backend state, for running the real e2e runner.
 *
 * The same route, /orders/o1, renders whatever the backend currently holds. Nothing
 * about the route, the DOM structure or the accessible names changes when the amount
 * does — only the data the page displays.
 */
import { createServer } from 'node:http';

export async function startApp({ port = 0, amount = 500 } = {}) {
  const state = { amount };

  const page = () => `<!doctype html>
<html><head><meta charset="utf-8"><title>Orders</title></head>
<body>
  <h1>Order o1</h1>
  <p role="status">Total: $${state.amount}.00</p>
  <dl>
    <dt>Order</dt><dd>o1</dd>
    <dt>Status</dt><dd>awaiting payment</dd>
  </dl>
  <a href="/">Back</a>
</body></html>`;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/orders/o1') {
      res.writeHead(200, { 'content-type': 'text/html', connection: 'close' }).end(page());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html', connection: 'close' })
        .end('<!doctype html><html><body><a href="/orders/o1">Order o1</a></body></html>');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/_admin/amount') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        .end(JSON.stringify(state));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/_admin/amount') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        state.amount = JSON.parse(Buffer.concat(chunks).toString('utf8')).amount;
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
          .end(JSON.stringify(state));
      });
      return;
    }
    res.writeHead(404, { connection: 'close' }).end('not found');
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`,
    get amount() {
      return state.amount;
    },
    async setAmount(next) {
      state.amount = next;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? 4173);
  const amount = Number(process.argv[3] ?? 500);
  const app = await startApp({ port, amount });
  console.log(`app listening on ${app.url} with amount ${app.amount}`);
}
