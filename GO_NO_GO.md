# GO / NO-GO

## Decision (iteration 5, 2026-12-14): **GO for Islo/DoubleAgent**

Evidence from running DoubleAgent's own packages at pin `c507d72`, with
`integrations/doubleagent/service.py` as the only difference between columns.

| Result | Value |
|---|---|
| HTTP read, c=1, 0 errors | 65.1 → **517.3 req/s** = **7.95×** |
| HTTP write, c=1, 0 errors | 62.4 → **218.0 req/s** = **3.49×** |
| In-process read dispatch | 14.30 → 2.05 ms = **6.97×** |
| In-process write dispatch | 13.06 → 2.09 ms = **6.24×** |
| Route safety | 76 GET routes dispatched, **0** mutated world or refs; **45** allowlisted, **31** conservative |
| Correctness | **37/37** integration checks, incl. mutation tests that prove the suite can fail |
| License | **MIT** |

## Gate clauses

| Gate clause | Status |
|---|---|
| Verified route-level read-only safety | **Pass** — dynamic audit of every registered GET route plus static corroboration; allowlist generated from evidence only |
| Allowlist cannot go stale silently | **Pass** — bound to a SHA-256 of the audited upstream source; mismatch disables read-only skipping entirely |
| Equivalent rollback guarantees | **Pass** — failure at every point, ref rollback, 60-op differential vs stock, alias-safe clone with `deepcopy` fallback |
| Correct concurrent execution and isolation | **Pass** — sibling isolation, parent preservation, token invalidation after `reset` |
| Reproducible end-to-end HTTP performance | **Pass at c=1**; concurrency ceiling **root-caused upstream** (see below) |
| Competent stock baseline | **Pass** — same packages, fixture, requests, isolation |
| Defensible complexity claims | **Pass** — no constant-time claim; O(world) snapshot work removed, not asymptotic change |
| Clean minimal integration | **Pass** — 3 independently switchable changes + generated allowlist |
| No credential material | **Pass** — scanned |
| Independent integration tests | **Pass** — `test_safety.py`, 37 checks, exits non-zero on failure |
| Reproducible from a clean checkout | **Pass** — documented commands, pinned commit, retained artifacts |

## The concurrency ceiling is upstream, and proven

`doubleagent_sdk/server.py` sets neither `request_queue_size` (listen backlog stays at the
socketserver default **5**) nor `Handler.protocol_version` (stays **HTTP/1.0**, so `Connection: close`
and one TCP connection per request).

Under those defaults, connection errors rise to 55 % (stock) and 85 %+ (adapter) at c=32–64. Raising
**the backlog alone** to 256 takes errors to **0.0 % in every cell**, at every concurrency tested:

| Setup | Stock rps (c=8/32/64) | Adapter rps (c=8/32/64) | Errors |
|---|---|---|---|
| upstream defaults | 106.9 / 106.2 / 103.6 | 3 300 / 827 / 423 | up to 97.7 % |
| backlog 256 | 105.2 / 105.1 / 102.3 | **3 490 / 3 517 / 3 485** | **0.0 %** |

Throughput is then flat in concurrency for both columns — the signature of `run.lock` serialisation.
So the adapter does not add parallelism; it shortens the lock's critical section **~33×** under
saturation, and the remaining ceiling is upstream per-run locking. Reported to upstream as a
separate, one-line finding; not fixed here.

## What changed since the last gate

The **226×** read figure is **retracted**. It came from un-audited HTTP-method classification. With
the generated allowlist the honest numbers are 7.95× / 3.49× end to end.

Four defects were found and fixed while hardening, all of which had inflated or destabilised the
earlier result:

1. Adapter returned **500** where stock maps `Gap`/`BadRequest` to 404/400, and dropped stock's
   `json.dumps` serialisation probe.
2. Classification cost ~1.9 ms per request (regex scan); now memoised, bounded at 8192 entries.
3. Allowlist was hand-written and unbound to upstream source; now generated and hash-pinned.
4. Clone did not preserve aliasing; now detects shared containers and falls back to `deepcopy`.

Documented rather than fixed: GET handlers can write loose git objects, which stock does not roll
back either, and `GET /pulls/{n}` is not allowlisted for that reason.

## What is not claimed

- No constant-time read claim. Read latency still grows with world size.
- No claim that writes avoid copying the world — they copy it more cheaply.
- No claim of improved parallel scaling; the gain is a shorter critical section.
- Concurrency throughput is quoted only under a **diagnostic** server configuration, never as
  shipped behaviour.
- No adoption, no review, no upstream PR, no outreach.

## Other targets

- **e2e — NO-GO** (unchanged): its cost is the browser, and replaying an action still drives it.
- **Softprobe — HOLD**; **Xulux — DROP**. No new evidence; no additional startups researched.

## Founder-readiness

**Yes for the DoubleAgent optimisation, with a narrow scope statement.** It removes a provable
inefficiency from their own code at a documented hook, with rollback proven equivalent, a
fail-closed allowlist, and reproducible numbers. It is a **transaction-overhead** improvement: seed
(~147 ms) and per-run serialisation remain the real ceilings on concurrent evaluation throughput,
and neither is addressed.
