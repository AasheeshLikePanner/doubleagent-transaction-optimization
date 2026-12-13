"""Diagnostic: is the concurrency ceiling the upstream server configuration?

Not part of the integration. This exists to prove the cause of the connection errors, so the
finding can be reported to upstream instead of guessed at.

`doubleagent_sdk/server.py` at c507d72:

    class Server(ThreadingHTTPServer):      # request_queue_size not overridden -> socketserver default 5
        daemon_threads = True

    class Handler(BaseHTTPRequestHandler):  # protocol_version not set -> HTTP/1.0
        def setup(self):
            super().setup()
            self.connection.settimeout(60)

HTTP/1.0 means `Connection: close` and one TCP connection per request; a backlog of 5 means a burst
of concurrent connects overflows the accept queue and the kernel resets them.

This script runs the same workload under three server configurations, identical for stock and
adapter:

    default   - exactly upstream
    backlog   - request_queue_size = 256, nothing else
    full      - request_queue_size = 256 + Handler.protocol_version = "HTTP/1.1" + keep-alive client

If errors disappear, the ceiling is server configuration, not the adapter and not the client.
"""

from __future__ import annotations

import argparse
import http.client
import json
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def run_cell(port, token, issues, concurrency, seconds, keep_alive):
    ok = 0
    lat = []
    failures = {}
    lock = threading.Lock()
    stop = time.perf_counter() + seconds
    from doubleagent_sdk.server import RUN_HEADER

    def worker():
        nonlocal ok
        local_ok, local_fail, local_lat = 0, {}, []
        conn = None
        while time.perf_counter() < stop:
            try:
                if conn is None:
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                start = time.perf_counter()
                conn.request("GET", f"/api/v3{issues}", headers={RUN_HEADER: token})
                r = conn.getresponse()
                data = r.read()
                elapsed = (time.perf_counter() - start) * 1000
                if r.status != 200:
                    key = f"HTTP {r.status}"
                    local_fail[key] = local_fail.get(key, 0) + 1
                else:
                    try:
                        body = json.loads(data)
                        valid = isinstance(body, list) and all(isinstance(item, dict) and "number" in item for item in body)
                    except (ValueError, TypeError):
                        valid = False
                    if valid:
                        local_ok += 1
                        local_lat.append(elapsed)
                    else:
                        local_fail["invalid response"] = local_fail.get("invalid response", 0) + 1
                if not keep_alive:
                    conn.close()
                    conn = None
            except Exception as exc:  # noqa: BLE001
                key = type(exc).__name__
                local_fail[key] = local_fail.get(key, 0) + 1
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                conn = None
        with lock:
            ok += local_ok
            lat.extend(local_lat)
            for k, v in local_fail.items():
                failures[k] = failures.get(k, 0) + v

    threads = [threading.Thread(target=worker) for _ in range(concurrency)]
    started = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    elapsed = time.perf_counter() - started
    total = ok + sum(failures.values())
    return {
        "concurrency": concurrency,
        "attempts": total,
        "ok": ok,
        "rps": round(ok / elapsed, 1),
        "errorRate": round(sum(failures.values()) / total, 4) if total else None,
        "failures": failures,
        "p50Ms": round(sorted(lat)[len(lat) // 2], 2) if lat else None,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default=None)
    ap.add_argument("--concurrency", default="8,32,64")
    ap.add_argument("--seconds", type=float, default=2.0)
    ap.add_argument("--issues", type=int, default=1000)
    args = ap.parse_args()

    import doubleagent.github  # noqa: F401
    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Store as SDKStore
    from doubleagent_sdk.server import CONTROL_HEADER, Handler, Server

    from service import FastSnapshotMixin, SnapshotSkippingStoreMixin

    class AdapterGitHub(FastSnapshotMixin, GitHub):
        pass

    class AdapterStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    class BigBacklog(Server):
        request_queue_size = 256

    import platform
    out = {"config": vars(args), "cells": [], "environment": {"platform": platform.platform(), "python": platform.python_version()}}

    original_protocol = Handler.protocol_version

    with tempfile.TemporaryDirectory(prefix="bc-diag-") as tmp:
        root = Path(tmp)
        (root / "build").mkdir()
        fixture = build(root / "build")
        repo = next(n for n, r in fixture["repos"].items() if r.get("issues") is not None)
        issues = f"/repos/{repo}/issues"
        from http_load import scale_world
        fixture = scale_world(fixture, args.issues, repo)

        setups = [
            ("default", Server, "HTTP/1.0", False),
            ("backlog", BigBacklog, "HTTP/1.0", False),
            ("full", BigBacklog, "HTTP/1.1", True),
        ]

        for name, server_cls, protocol, keep_alive in setups:
            Handler.protocol_version = protocol
            for label, svc, sto in (("stock", GitHub, SDKStore), ("adapter", AdapterGitHub, AdapterStore)):
                service = svc(root / "build" / "objects", root / "build" / "git")
                server = server_cls(("127.0.0.1", 0), service, control_token="diag")
                server.store.close()
                server.store = sto(service, "http://127.0.0.1", "diag")
                t = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
                t.start()
                port = server.server_port

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conn.request("POST", "/_doubleagent/seed", body=json.dumps(fixture).encode(),
                             headers={CONTROL_HEADER: "diag", "content-type": "application/json"})
                seeded = json.loads(conn.getresponse().read())
                conn.close()
                if "run_token" not in seeded:
                    raise RuntimeError(f"seed failed: {seeded}")

                for conc in [int(x) for x in args.concurrency.split(",")]:
                    cell = run_cell(port, seeded["run_token"], issues, conc, args.seconds, keep_alive)
                    cell.update(setup=name, label=label)
                    out["cells"].append(cell)
                    print(f"{name:<8} {label:<8} c={conc:<3} ok={cell['ok']:<6} rps={cell['rps']:<8} "
                          f"err={cell['errorRate']} {cell['failures']}", flush=True)

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conn.request("POST", "/_doubleagent/reset", body=json.dumps({"run_id": seeded["run_id"]}).encode(),
                             headers={CONTROL_HEADER: "diag", "content-type": "application/json"})
                conn.getresponse().read()
                conn.close()
                server.shutdown()
                t.join()
                server.server_close()

    Handler.protocol_version = original_protocol
    if args.json:
        Path(args.json).write_text(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
