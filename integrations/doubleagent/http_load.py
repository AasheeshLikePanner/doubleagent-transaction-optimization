"""End-to-end HTTP load test: stock DoubleAgent vs the adapter, over real TCP.

This measures **complete HTTP requests**, not internal `store.dispatch` calls. The earlier
`bench.py` numbers measure transaction-dispatch cost in-process; they must not be reported as
network latency, and this harness is what separates the two.

    cd <doubleagent>/services/github
    uv run python <repo>/integrations/doubleagent/http_load.py --json out.json

Method
------
Two real servers are started on separate ports from the same service and fixture: one stock
(`GitHub` + `SDKStore`), one adapter (`FastSnapshotMixin`/`SnapshotSkippingStoreMixin`). Each is a
real `doubleagent_sdk.server.Server` serving the real service. Runs are seeded over HTTP with the
control token, exactly as a client would.

Closed-loop client threads at 1/8/16/32/64/128 concurrency. Throughput and latency are reported
together with the offered concurrency, because a closed-loop client cannot exceed its own
concurrency and saturates by queueing. Where per-run locking serialises requests, latency grows and
throughput flattens — that is the limitation being quantified, not hidden.

Workload mixes: read-only, 95/5, 80/20, write-heavy. Worlds: 1k and 10k issues. Both git-backed and
non-git repositories. No sleeps, no artificial delays.
"""

from __future__ import annotations

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def pct(values, point):
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, int(round((point / 100) * len(ordered) + 0.5)) - 1))
    return round(ordered[idx], 3)


def scale_world(base, issues, repo):
    world = json.loads(json.dumps(base))
    bucket = world["repos"][repo].setdefault("issues", {})
    start = max([int(k) for k in bucket] or [0]) + 1
    for number in range(start, start + issues):
        bucket[str(number)] = {
            "number": number,
            "title": f"issue {number}",
            "state": "open",
            "body": f"body {number}",
            "user": {"login": "octocat"},
            "labels": [],
            "comments": [],
            "created_at": "2026-01-02T03:04:05Z",
            "updated_at": "2026-01-02T03:04:05Z",
        }
    return world


def start_server(service_cls, store_cls, object_root, git_root, control):
    from doubleagent_sdk.server import Server

    service = service_cls(Path(object_root), Path(git_root))
    store = store_cls(service, "http://127.0.0.1", control)
    server = Server(("127.0.0.1", 0), service, control_token=control)
    server.store.close()
    server.store = store
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    store.base_url = f"http://127.0.0.1:{server.server_port}"
    return server, store, thread


_local = threading.local()


def http(method, url, body=None, headers=None, timeout=30):
    """One HTTP request using a per-thread client. Upstream may close the TCP connection."""
    import http.client
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    key = (parts.hostname, parts.port)
    conn = getattr(_local, "conn", None)
    if conn is None or getattr(_local, "key", None) != key:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=timeout)
        _local.conn = conn
        _local.key = key

    path = parts.path + (f"?{parts.query}" if parts.query else "")
    payload = None if body is None else json.dumps(body).encode()
    hdrs = dict(headers or {})
    if payload is not None:
        hdrs["content-type"] = "application/json"

    start = time.perf_counter()
    try:
        conn.request(method, path, body=payload, headers=hdrs)
        response = conn.getresponse()
        data = response.read()
        return response.status, data, (time.perf_counter() - start) * 1000
    except Exception:  # noqa: BLE001  (timeouts, resets) - drop the connection and report it
        try:
            conn.close()
        except Exception:
            pass
        _local.conn = None
        return 0, b"", (time.perf_counter() - start) * 1000


def run_workload(base_url, token, control, repo, issues_path, mix, concurrency, seconds, seed_world):
    from doubleagent_sdk.server import CONTROL_HEADER, RUN_HEADER

    status, data, _ = http("POST", f"{base_url}/_doubleagent/seed", seed_world, {CONTROL_HEADER: control})
    if not 200 <= status < 300:
        raise SystemExit(f"seed failed: {status} {data[:200]!r}")
    seeded = json.loads(data)
    run_token = seeded["run_token"]
    run_id = seeded["run_id"]

    headers = {RUN_HEADER: run_token}
    issue_ids = sorted(int(k) for k in seed_world["repos"][repo]["issues"])
    target = issue_ids[0]
    latencies: list[float] = []
    statuses: dict[int, int] = {}
    lock = threading.Lock()
    stop_at = time.perf_counter() + seconds

    def worker(worker_id):
        local_lat, local_status = [], {}
        counter = worker_id
        while time.perf_counter() < stop_at:
            counter += 1
            write = (mix == "write" or (mix == "95/5" and counter % 20 == 0)
                     or (mix == "80/20" and counter % 5 == 0))
            if write:
                # Keep the number of records fixed in both columns.
                path = f"{issues_path}/{target}"
                title = f"w{worker_id}-{counter}"
                code, data, elapsed = http("PATCH", f"{base_url}/api/v3{path}", {"title": title}, headers)
            else:
                path = issues_path if mix != "read" or counter % 3 else f"{issues_path}/{issue_ids[counter % len(issue_ids)]}"
                code, data, elapsed = http("GET", f"{base_url}/api/v3{path}", headers=headers)
            if 200 <= code < 300:
                try:
                    value = json.loads(data)
                    valid = (isinstance(value, dict) and value.get("title") == title
                             and value.get("number") == target) if write else (
                             isinstance(value, list) if path == issues_path else
                             isinstance(value, dict) and value.get("number") == int(path.rsplit("/", 1)[-1]))
                    if not valid:
                        code = -1
                except (ValueError, TypeError):
                    code = -1
            local_lat.append(elapsed)
            local_status[code] = local_status.get(code, 0) + 1
        with lock:
            latencies.extend(local_lat)
            for key, value in local_status.items():
                statuses[key] = statuses.get(key, 0) + value

    started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = [pool.submit(worker, i) for i in range(concurrency)]
        for future in futures:
            future.result()
    elapsed = time.perf_counter() - started

    reset_status, _, _ = http("POST", f"{base_url}/_doubleagent/reset", {"run_id": run_id}, {CONTROL_HEADER: control})
    if not 200 <= reset_status < 300:
        raise RuntimeError(f"reset failed: {reset_status}")

    total = len(latencies)
    if total == 0 or total != sum(statuses.values()):
        raise RuntimeError("empty or inconsistent workload accounting")
    errors = sum(v for k, v in statuses.items() if not 200 <= k < 300)
    return {
        "concurrency": concurrency,
        "seconds": round(elapsed, 2),
        "requests": total,
        "rps": round((total - errors) / elapsed, 1),
        "successful": total - errors,
        "offeredRps": round(total / elapsed, 1),
        "errors": errors,
        "errorRate": round(errors / total, 4) if total else None,
        "statuses": {str(k): v for k, v in sorted(statuses.items())},
        "ms": {"p50": pct(latencies, 50), "p95": pct(latencies, 95), "p99": pct(latencies, 99)},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", default=None)
    parser.add_argument("--seconds", type=float, default=3.0)
    parser.add_argument("--concurrency", default="1,8,32,64")
    parser.add_argument("--issues", default="1000")
    parser.add_argument("--mixes", default="read,95/5,80/20,write")
    args = parser.parse_args()

    import doubleagent.github  # noqa: F401
    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Store as SDKStore

    from service import FastSnapshotMixin, SnapshotSkippingStoreMixin

    class AdapterGitHub(FastSnapshotMixin, GitHub):
        pass

    class AdapterStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    import platform
    out = {"config": vars(args), "results": [], "notes": ["Writes PATCH an existing issue; successful throughput requires a 2xx response with valid content."],
           "environment": {"platform": platform.platform(), "python": platform.python_version()}}

    with tempfile.TemporaryDirectory(prefix="bc-http-") as tmp:
        root = Path(tmp)
        (root / "build").mkdir()
        fixture = build(root / "build")
        repo = next(name for name, r in fixture["repos"].items() if r.get("issues") is not None)
        issues_path = f"/repos/{repo}/issues"
        out["fixture"] = {"repo": repo, "hasGit": "git" in fixture["repos"][repo]}

        control = "load-control"
        servers = {}
        for label, service_cls, store_cls in (
            ("stock", GitHub, SDKStore),
            ("adapter", AdapterGitHub, AdapterStore),
        ):
            server, store, thread = start_server(service_cls, store_cls, root / "build" / "objects", root / "build" / "git", control)
            servers[label] = (server, store, thread, f"http://127.0.0.1:{server.server_port}")

        try:
            for issue_count in [int(x) for x in args.issues.split(",")]:
                world = scale_world(fixture, issue_count, repo)
                for mix in args.mixes.split(","):
                    for concurrency in [int(x) for x in args.concurrency.split(",")]:
                        row = {"issues": issue_count, "mix": mix, "concurrency": concurrency}
                        for label, (_, _, _, url) in servers.items():
                            row[label] = run_workload(url, None, control, repo, issues_path, mix, concurrency, args.seconds, world)
                        s, a = row["stock"], row["adapter"]
                        row["rpsRatio"] = round(a["rps"] / s["rps"], 2) if s["rps"] else None
                        row["p50Ratio"] = round(s["ms"]["p50"] / a["ms"]["p50"], 2) if a["ms"]["p50"] else None
                        out["results"].append(row)
                        print(
                            f"issues={issue_count} mix={mix:<5} c={concurrency:<3} "
                            f"stock {s['rps']:>8.1f} rps p50={s['ms']['p50']:>7.1f}ms err={s['errorRate']}  "
                            f"adapter {a['rps']:>8.1f} rps p50={a['ms']['p50']:>7.1f}ms err={a['errorRate']}  "
                            f"x{row['rpsRatio']}",
                            flush=True,
                        )
        finally:
            for server, store, thread, _ in servers.values():
                server.shutdown()
                thread.join()
                server.server_close()
                store.close()

    if args.json:
        Path(args.json).write_text(json.dumps(out, indent=2))
    print("\n" + json.dumps({"results": len(out["results"]), "config": out["config"]}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
