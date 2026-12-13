"""Benchmark BranchCheck's DoubleAgent adapter against their stock transport.

Everything here uses DoubleAgent's own packages: `doubleagent_sdk` (store, run tokens, locks,
reset) and `doubleagent.github` (the GitHub service). Nothing is mocked. The only difference
between the two columns is the adapter in `service.py`.

Measures, against the real code:
  A. stock SDK store + stock GitHub service   (what DoubleAgent does today)
  D. adapter store + adapter service          (same SDK, narrowed transactions)

Phases:
  1. per-request transaction cost at increasing world size, reads vs writes
  2. alternative exploration: seed + short workflow, N alternatives
  3. correctness: parent preserved, siblings isolated, rollback equivalence, token rejection

Run with the service's own virtualenv (it has doubleagent_sdk on the path):

  cd <doubleagent>/services/github
  .venv/bin/python <repo>/integrations/doubleagent/bench.py --json out.json

No sleeps, no busy loops, no weakened baseline: both columns execute the same handler code on the
same world and the same requests.
"""

from __future__ import annotations

import argparse
import copy
import json
import statistics
import sys
import tempfile
import time
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def pct(samples, point):
    if not samples:
        return None
    ordered = sorted(samples)
    rank = max(0, min(len(ordered) - 1, int(round((point / 100) * len(ordered) + 0.5)) - 1))
    return round(ordered[rank], 4)


def med(samples):
    return round(statistics.median(samples), 4) if samples else None


def timed(fn, repeats=1):
    samples = []
    out = None
    for _ in range(repeats):
        start = time.perf_counter()
        out = fn()
        samples.append((time.perf_counter() - start) * 1000)
    return samples, out


def scale_world(base, issues, repo_name):
    """Adds `issues` issues to the fixture world, keeping its shape and validation rules."""
    world = copy.deepcopy(base)
    repo = world["repos"][repo_name]
    existing = repo.get("issues") or {}
    start = max([int(k) for k in existing] or [0]) + 1
    for index in range(start, start + issues):
        existing[str(index)] = {
            "number": index,
            "title": f"issue {index}",
            "state": "open",
            "body": f"body {index}",
            "user": {"login": "octocat"},
            "labels": [],
            "comments": [],
            "created_at": "2026-01-02T03:04:05Z",
            "updated_at": "2026-01-02T03:04:05Z",
        }
    repo["issues"] = existing
    return world


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", default=None)
    parser.add_argument("--issues", default="1000,10000,50000")
    parser.add_argument("--alternatives", type=int, default=20)
    parser.add_argument("--repeats", type=int, default=30)
    args = parser.parse_args()

    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import BadRequest, Gap, Reply, Request, Store as SDKStore

    sys.path.insert(0, str(HERE))
    from service import SnapshotSkippingStoreMixin, FastSnapshotMixin, clone, is_read_only

    results = {"phases": {}, "notes": []}

    class AdapterGitHub(FastSnapshotMixin, GitHub):
        pass

    class AdapterStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    def make_store(service_cls, store_cls, root, object_root, git_root, control="test-control"):
        # Mirrors services/github/scripts/testing.py Store.__init__ (lines 81-91): the SDK store
        # owns isolation, locks and transactions; the service owns the object/git roots.
        return store_cls(service_cls(Path(object_root), Path(git_root)), "http://127.0.0.1", control)

    def ask(method, path, body=None, query=None):
        # The service parses `request.body` as JSON bytes, so encode here exactly as a client would.
        payload = b"" if body is None else json.dumps(body).encode()
        headers = {"content-type": "application/json"} if body is not None else {}
        return Request(method, path, query or {}, headers, payload)

    # ---------------------------------------------------------------- phase 1
    # Realistic world with real git history, built by their own fixture builder.
    with tempfile.TemporaryDirectory(prefix="bc-da-") as tmp:
        base_root = Path(tmp) / "build"
        base_root.mkdir()
        started = time.perf_counter()
        world = build(base_root)
        build_ms = (time.perf_counter() - started) * 1000
        results["fixture"] = {
            "buildMs": round(build_ms, 1),
            "repos": len(world.get("repos", {})),
            "gitRepos": sum(1 for r in world["repos"].values() if "git" in r),
        }
        repo_name = next(name for name, repo in world["repos"].items() if (repo.get("issues") is not None))
        results["fixture"]["issues"] = len(world["repos"][repo_name].get("issues") or {})
        results["fixture"]["repo"] = repo_name
        issue_path = f"/repos/{repo_name}/issues"

        sizes = [int(x) for x in args.issues.split(",")]
        rows = []
        for issue_count in sizes:
            scaled = scale_world(world, issue_count, repo_name)
            row = {"issues": issue_count}
            for label, service_cls, store_cls in (
                ("stock", GitHub, SDKStore),
                ("adapter", AdapterGitHub, AdapterStore),
            ):
                with tempfile.TemporaryDirectory(prefix=f"bc-{label}-") as run_dir:
                    store = make_store(service_cls, store_cls, run_dir, base_root / "objects", base_root / "git")
                    seed_samples, run = timed(lambda: store.seed(scaled), repeats=3)
                    request = run  # core Run: ownslock/world; .github is only a view

                    read_paths = [
                        issue_path,
                        f"{issue_path}/1",
                        f"/repos/{repo_name}",
                    ]
                    read_samples = []
                    for _ in range(args.repeats):
                        for path in read_paths:
                            start = time.perf_counter()
                            reply = store.dispatch(request, ask("GET", path))
                            read_samples.append((time.perf_counter() - start) * 1000)
                            if reply.status >= 400:
                                raise SystemExit(f"{label} read {path} -> {reply.status} {reply.data}")

                    write_samples = []
                    for index in range(args.repeats):
                        start = time.perf_counter()
                        reply = store.dispatch(
                            request, ask("POST", issue_path, body={"title": f"probe {label} {index}"})
                        )
                        write_samples.append((time.perf_counter() - start) * 1000)
                        if reply.status >= 400:
                            raise SystemExit(f"{label} write -> {reply.status} {reply.data}")

                    row[label] = {
                        "seedMs": med(seed_samples),
                        "readMs": {"p50": pct(read_samples, 50), "p95": pct(read_samples, 95), "p99": pct(read_samples, 99)},
                        "writeMs": {"p50": pct(write_samples, 50), "p95": pct(write_samples, 95), "p99": pct(write_samples, 99)},
                    }
            stock_read = row["stock"]["readMs"]["p50"]
            adapter_read = row["adapter"]["readMs"]["p50"]
            row["readSpeedup"] = round(stock_read / adapter_read, 2) if adapter_read else None
            stock_write = row["stock"]["writeMs"]["p50"]
            adapter_write = row["adapter"]["writeMs"]["p50"]
            row["writeSpeedup"] = round(stock_write / adapter_write, 2) if adapter_write else None
            rows.append(row)
            print(
                f"issues={issue_count:>6}  read {stock_read:8.2f} -> {adapter_read:8.2f} ms "
                f"({row['readSpeedup']}x)   write {stock_write:8.2f} -> {adapter_write:8.2f} ms "
                f"({row['writeSpeedup']}x)",
                flush=True,
            )
        results["phases"]["perRequest"] = rows

        # ------------------------------------------------------------ phase 2
        # Alternative exploration: one prepared world, N alternatives each running the same
        # short workflow. Both columns seed from the same checkpoint world.
        checkpoint = scale_world(world, 1000, repo_name)
        alternatives = []
        for label, service_cls, store_cls in (
            ("stock", GitHub, SDKStore),
            ("adapter", AdapterGitHub, AdapterStore),
        ):
            with tempfile.TemporaryDirectory(prefix=f"bc-alt-{label}-") as run_dir:
                store = make_store(service_cls, store_cls, run_dir, base_root / "objects", base_root / "git")

                workflow_ms = []
                for index in range(args.alternatives):
                    start = time.perf_counter()
                    run = store.seed(copy.deepcopy(checkpoint))
                    request = run
                    store.dispatch(request, ask("GET", issue_path))
                    store.dispatch(request, ask("POST", issue_path, body={"title": f"alt {index}"}))
                    store.dispatch(request, ask("GET", f"{issue_path}/1"))
                    workflow_ms.append((time.perf_counter() - start) * 1000)
                    store.reset(run.run_id)
                alternatives.append({"label": label, "perAlternativeMs": {"p50": pct(workflow_ms, 50), "p95": pct(workflow_ms, 95)}})

        stock_alt = next(a for a in alternatives if a["label"] == "stock")["perAlternativeMs"]["p50"]
        adapter_alt = next(a for a in alternatives if a["label"] == "adapter")["perAlternativeMs"]["p50"]
        results["phases"]["alternatives"] = {
            "count": args.alternatives,
            "runs": alternatives,
            "speedup": round(stock_alt / adapter_alt, 2) if adapter_alt else None,
        }
        print(
            f"alternatives x{args.alternatives}: stock {stock_alt:.2f} ms -> adapter {adapter_alt:.2f} ms "
            f"({results['phases']['alternatives']['speedup']}x)",
            flush=True,
        )

        # ------------------------------------------------------------ phase 3
        # Correctness: the adapter must behave exactly like the stock service.
        checks = {}
        with tempfile.TemporaryDirectory(prefix="bc-check-") as run_dir:
            store = make_store(AdapterGitHub, AdapterStore, run_dir, base_root / "objects", base_root / "git")
            run = store.seed(scale_world(world, 50, repo_name))
            request = run

            # (a) a failed write rolls the world back
            before = copy.deepcopy(request.github.world)
            reply = store.dispatch(request, ask("POST", issue_path, body={}))
            checks["failedWriteRejected"] = reply.status >= 400
            checks["failedWriteRolledBack"] = request.github.world == before

            # (b) a successful write commits
            count_before = len(request.github.world["repos"][repo_name]["issues"])
            reply = store.dispatch(request, ask("POST", issue_path, body={"title": "committed"}))
            checks["successfulWriteCommitted"] = (
                reply.status < 400 and len(request.github.world["repos"][repo_name]["issues"]) == count_before + 1
            )

            # (c) sibling isolation: two runs from one checkpoint never see each other
            checkpoint2 = copy.deepcopy(request.github.world)
            left = store.seed(checkpoint2)
            right = store.seed(checkpoint2)
            store.dispatch(left, ask("POST", issue_path, body={"title": "left-only"}))
            titles_after = json.dumps(right.github.world)
            checks["siblingIsolated"] = "left-only" not in titles_after
            checks["parentUnchanged"] = "left-only" not in json.dumps(checkpoint2)

            # (d) tokens cannot escape their run
            outsider = store.seed(copy.deepcopy(checkpoint2))
            store.reset(left.run_id)
            rejected = store.dispatch(left, ask("GET", issue_path))
            checks["resetInvalidatesToken"] = rejected.status == 401
            checks["otherRunUnaffected"] = store.dispatch(outsider, ask("GET", issue_path)).status == 200

            # (e) snapshot equivalence: adapter clone == stock deepcopy
            world_now = store.service.snapshot(outsider)
            checks["cloneMatchesDeepcopy"] = clone(world_now[0]) == copy.deepcopy(outsider.github.world)

            # (f) read-only classification is conservative on writes
            checks["readOnlyClassification"] = (
                is_read_only("GET", issue_path, {})
                and not is_read_only("POST", issue_path, {})
                and not is_read_only("POST", f"/repos/{repo_name}.git/git-upload-pack", {})
                and not is_read_only("POST", f"/repos/{repo_name}.git/git-receive-pack", {})
            )
        results["phases"]["correctness"] = checks
        results["allChecked"] = all(checks.values())
        print("correctness:", json.dumps(checks), flush=True)

    if args.json:
        Path(args.json).write_text(json.dumps(results, indent=2))
    print("\n" + json.dumps(results, indent=2))
    # A failed correctness check must fail the run, not just print false.
    if not results["allChecked"]:
        raise SystemExit(1)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        sys.exit(1)
