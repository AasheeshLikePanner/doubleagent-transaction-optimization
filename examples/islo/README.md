# Islo / DoubleAgent — real integration

## Their documented requirement

From *Your agent evals are wrong* (Adam Gold, <https://islo.dev/blog/your-agent-evals-are-wrong/>):
agents "read back what they wrote, wait for state changes, retry calls, and choose the next step
from the result", and "a folder of mocked responses fell apart as soon as a run took a path we had
not predicted".

## What their implementation already does

`doubleagent v1.2.2` installs stateful, run-isolated fakes. Measured by probing the live server,
not assumed:

| Primitive | Behaviour |
|---|---|
| `POST /_doubleagent/seed {world}` | → `{run_id, run_token}`; each seed gets its own world |
| `POST /_doubleagent/reset {run_id}` | → 200 `{"status":"ok"}`; the run's token is then **rejected** (401 `"run credential required"`) |
| run credential header | `x-doubleagent-run-token`; `Authorization: Bearer` → 401 |
| snapshot / branch / fault endpoints | none |

So a seed is simultaneously a snapshot and a branch, restore means re-seeding the snapshot world,
and there is no in-place restore. This is a design choice, not a defect.

## What was run

Their own documented path — `uv sync --frozen` in `services/github`, then:

```bash
DA_CONTROL_TOKEN=$TOKEN uv run python server/main.py --host 127.0.0.1 --port 8099 \
  --git-root <dir> --object-root <dir> --base-url http://127.0.0.1:8099
DOUBLEAGENT_CONTROL_TOKEN=$TOKEN node examples/islo/branches.mjs
```

## Results

| Check | Observed |
|---|---|
| Branches seeded from one snapshot | 8 |
| Cross-branch contamination | **0 events** |
| Each branch sees only its own mutation | yes |
| Branch sizes | all 3 (snapshot 2 + own mutation) |
| Parent run unaffected by branch mutations | yes |
| Restore undoes the branch's mutation | yes, via re-seed (new `run_id`) |
| Right branch intact after left branch reset | yes |

Isolation is real and parallel-safe. What the tool does not offer is a cheap fork: every branch
pays a full seed, so prefix reuse over it saves little.

`examples/islo/probe.mjs` covers the engine on the same workflow shape: 3 scenarios, incremental
verdicts identical to full execution, requests 14 → 12.

## The limitation this addresses

To explore "the write committed but the response was lost", you must mutate the single run's world
or reset and replay the whole run: there is no snapshot to fork from and no fault primitive to
schedule the lost response. The event log is for debugging, not an invariant checker for a retried
logical operation.

The engine adds the missing layer on top of their control plane — fork by seed, restore by
re-seed, an effect ledger, a fault schedule and an invariant oracle — without modifying their
product.

## Limitations — read before claiming integration

- The branch/isolation harness drives their **real** fake over HTTP. The engine's workflow
  comparison (`probe.mjs`) runs against the controlled service, not their fake, because their fake
  has no fault-injection hooks and each scenario needs a lost response after commit.
- No full agent run was performed; no LLM was involved.
- Nothing in their repository was modified, and no upstream change is proposed.
