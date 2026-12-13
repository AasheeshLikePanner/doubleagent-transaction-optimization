"""Ablation: measure each adapter optimisation separately.

In-process `store.dispatch` timing, deliberately labelled as **transaction-dispatch cost**, not
network latency. Each configuration changes exactly one thing:

    stock            GitHub + SDKStore                          (baseline)
    skip-reads       + no snapshot on verified read-only routes
    fast-clone       + specialised world clone (all refs still captured)
    all              both changes (the shipped adapter)

If one optimisation dominated, the others would be unjustified. This shows how much each
contributes on a 1 000-issue, git-backed world.
"""

from __future__ import annotations

import json
import statistics
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def med(values):
    return round(statistics.median(values), 4) if values else None


def main():
    import doubleagent.github  # noqa: F401
    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Request, Store as SDKStore

    from service import build_components, classify_read_only

    out = {"configs": [], "note": "in-process store.dispatch cost, not HTTP latency"}

    with tempfile.TemporaryDirectory(prefix="bc-abl-") as tmp:
        base = Path(tmp) / "build"
        base.mkdir()
        world = build(base)
        repo = next(name for name, r in world["repos"].items() if r.get("issues") is not None)
        issues = f"/repos/{repo}/issues"
        bucket = world["repos"][repo].setdefault("issues", {})
        for number in range(1000, 2000):
            bucket[str(number)] = {"number": number, "title": f"i{number}", "state": "open", "body": "", "user": {"login": "octocat"}, "labels": [], "comments": []}

        def ask(method, path, body=None):
            payload = b"" if body is None else json.dumps(body).encode()
            headers = {"content-type": "application/json"} if body is not None else {"accept": "application/json"}
            return Request(method, path, {}, headers, payload)

        configs = [
            ("stock", dict(skip_reads=False, fast_clone=False, selective_refs=False), GitHub, SDKStore),
            ("skip-reads", dict(skip_reads=True, fast_clone=False, selective_refs=False), None, None),
            ("fast-clone", dict(skip_reads=False, fast_clone=True, selective_refs=False), None, None),
            ("all", dict(skip_reads=True, fast_clone=True, selective_refs=False), None, None),
        ]

        for label, flags, svc, sto in configs:
            if svc is None:
                svc, sto = build_components(**flags)
            store = sto(svc(base / "objects", base / "git"), "http://127.0.0.1", "ctl")
            run = store.seed(world)
            read_samples, write_samples = [], []
            for i in range(80):
                start = time.perf_counter()
                reply = store.dispatch(run, ask("GET", issues))
                if reply.status != 200:
                    raise RuntimeError(f"{label}: read failed with {reply.status}")
                read_samples.append((time.perf_counter() - start) * 1000)
                start = time.perf_counter()
                reply = store.dispatch(run, ask("POST", issues, {"title": f"w{i}"}))
                if reply.status != 201:
                    raise RuntimeError(f"{label}: write failed with {reply.status}")
                write_samples.append((time.perf_counter() - start) * 1000)
            out["configs"].append(
                {
                    "config": label,
                    "flags": flags,
                    "readMs": med(read_samples),
                    "writeMs": med(write_samples),
                    "readClassifiedRO": classify_read_only("GET", issues, {}),
                }
            )
            store.close()
            print(f"{label:<16} read={med(read_samples):>8.3f} ms  write={med(write_samples):>8.3f} ms", flush=True)

        stock = out["configs"][0]
        for entry in out["configs"]:
            entry["readSpeedupVsStock"] = round(stock["readMs"] / entry["readMs"], 2) if entry["readMs"] else None
            entry["writeSpeedupVsStock"] = round(stock["writeMs"] / entry["writeMs"], 2) if entry["writeMs"] else None

    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", default=None)
    args = parser.parse_args()
    if args.json:
        Path(args.json).write_text(json.dumps(out, indent=2))
    print("\n" + json.dumps(out["configs"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
