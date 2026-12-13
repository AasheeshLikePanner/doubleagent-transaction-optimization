"""Concurrency diagnosis: is the error rate the client's fault or the server's?

Run against their real Server:

    cd <doubleagent>/services/github
    uv run python <repo>/integrations/doubleagent/concurrency_probe.py --json out.json

Three measurements, each answering one question:

  A. Does the server support persistent connections? Send a request, then try a second request on
     the same socket. `BaseHTTPRequestHandler.protocol_version` defaults to "HTTP/1.0", which closes
     the connection after each response, so a keep-alive client cannot work.
  B. Where do failures occur — at connect time, or after the request was sent? A refused/reset
     connection before any bytes are written is the accept queue; a timeout after sending is the
     handler. The distinction decides whether this is the client's fault.
  C. Does the error rate depend on concurrency in both columns identically? If stock and adapter
     degrade the same way, the limit is upstream, not the adapter.

No sleeps beyond the measurement window. Both columns use identical client code and identical worlds.
"""

from __future__ import annotations

import argparse
import http.client
import json
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def classify(exc: BaseException) -> str:
    if isinstance(exc, ConnectionRefusedError):
        return "connect-refused"
    if isinstance(exc, (ConnectionResetError, BrokenPipeError)):
        return "connect-reset"
    if isinstance(exc, socket.timeout):
        return "timeout"
    if isinstance(exc, http.client.RemoteDisconnected):
        return "remote-disconnected"
    return f"other:{type(exc).__name__}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default=None)
    ap.add_argument("--concurrency", default="1,4,8,16,32,64")
    ap.add_argument("--seconds", type=float, default=2.0)
    args = ap.parse_args()

    import doubleagent.github  # noqa: F401
    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Store as SDKStore
    from doubleagent_sdk.server import CONTROL_HEADER, RUN_HEADER, Server

    from service import FastSnapshotMixin, SnapshotSkippingStoreMixin

    class AdapterGitHub(FastSnapshotMixin, GitHub):
        pass

    class AdapterStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    out = {"config": vars(args), "server": {}, "keepAlive": {}, "failures": [], "notes": []}

    with tempfile.TemporaryDirectory(prefix="bc-conc-") as tmp:
        root = Path(tmp)
        (root / "build").mkdir()
        fixture = build(root / "build")
        repo = next(n for n, r in fixture["repos"].items() if r.get("issues") is not None)
        issues = f"/repos/{repo}/issues"
        control = "probe-control"

        servers = {}
        for label, svc, sto in (("stock", GitHub, SDKStore), ("adapter", AdapterGitHub, AdapterStore)):
            service = svc(root / "build" / "objects", root / "build" / "git")
            server = Server(("127.0.0.1", 0), service, control_token=control)
            server.store.close()
            server.store = sto(service, "http://127.0.0.1", control)
            t = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
            t.start()
            server.store.base_url = f"http://127.0.0.1:{server.server_port}"
            servers[label] = (server, t)

        # What the server actually is, from its own attributes.
        server = servers["stock"][0]
        from doubleagent_sdk.server import Handler
        out["server"] = {
            "class": type(server).__mro__[1].__name__,
            "daemonThreads": getattr(server, "daemon_threads", None),
            "requestQueueSize": getattr(server, "request_queue_size", None),
            "handlerProtocolVersion": Handler.protocol_version,
            "socketTimeoutSeconds": 60,
        }

        # A. persistent connections?
        for label, (srv, _t) in servers.items():
            host, port = "127.0.0.1", srv.server_port
            conn = http.client.HTTPConnection(host, port, timeout=10)
            conn.request("POST", "/_doubleagent/seed", body=json.dumps(fixture).encode(),
                         headers={CONTROL_HEADER: control, "content-type": "application/json"})
            seeded = json.loads(conn.getresponse().read())
            conn.close()

            conn = http.client.HTTPConnection(host, port, timeout=10)
            conn.request("GET", f"/api/v3{issues}", headers={RUN_HEADER: seeded["run_token"]})
            r1 = conn.getresponse()
            version, conn_hdr = r1.version, r1.getheader("Connection")
            r1.read()
            second = None
            try:
                conn.request("GET", f"/api/v3{issues}", headers={RUN_HEADER: seeded["run_token"]})
                r2 = conn.getresponse()
                r2.read()
                second = f"ok:{r2.status}"
            except Exception as exc:  # noqa: BLE001
                second = f"failed:{type(exc).__name__}"
            conn.close()
            out["keepAlive"][label] = {
                "httpVersion": f"1.{version - 10}" if version else None,
                "responseConnectionHeader": conn_hdr,
                "secondRequestOnSameSocket": second,
            }
            print(f"{label}: HTTP/{version - 10 if version else '?'} Connection={conn_hdr!r} reuse={second}", flush=True)

        # B & C. Where failures occur, per concurrency level.
        for label, (srv, _t) in servers.items():
            base = f"http://127.0.0.1:{srv.server_port}"
            # one seed per run, reused by all workers (single run = same-run concurrency)
            conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=10)
            conn.request("POST", "/_doubleagent/seed", body=json.dumps(fixture).encode(),
                         headers={CONTROL_HEADER: control, "content-type": "application/json"})
            seeded = json.loads(conn.getresponse().read())
            conn.close()
            token = seeded["run_token"]

            for conc in [int(x) for x in args.concurrency.split(",")]:
                counts = {}
                ok = 0
                lat = []
                lock = threading.Lock()
                stop = time.perf_counter() + args.seconds

                def worker():
                    nonlocal ok
                    local_ok, local_counts, local_lat = 0, {}, []
                    while time.perf_counter() < stop:
                        c = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=10)
                        start = time.perf_counter()
                        try:
                            c.request("GET", f"/api/v3{issues}", headers={RUN_HEADER: token})
                            r = c.getresponse()
                            r.read()
                            local_ok += 1
                            local_lat.append((time.perf_counter() - start) * 1000)
                        except Exception as exc:  # noqa: BLE001
                            local_counts[classify(exc)] = local_counts.get(classify(exc), 0) + 1
                        finally:
                            c.close()
                    with lock:
                        nonlocal ok
                        ok += local_ok
                        lat.extend(local_lat)
                        for k, v in local_counts.items():
                            counts[k] = counts.get(k, 0) + v

                threads = [threading.Thread(target=worker) for _ in range(conc)]
                started = time.perf_counter()
                for th in threads:
                    th.start()
                for th in threads:
                    th.join()
                elapsed = time.perf_counter() - started
                total = ok + sum(counts.values())
                row = {
                    "label": label,
                    "concurrency": conc,
                    "attempts": total,
                    "ok": ok,
                    "rps": round(ok / elapsed, 1),
                    "errorRate": round(sum(counts.values()) / total, 4) if total else None,
                    "failures": counts,
                    "p50Ms": round(sorted(lat)[len(lat) // 2], 2) if lat else None,
                }
                out["failures"].append(row)
                print(f"  {label:<8} c={conc:<3} ok={ok:<5} rps={row['rps']:<8} err={row['errorRate']} {counts}", flush=True)

            conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=10)
            conn.request("POST", "/_doubleagent/reset", body=json.dumps({"run_id": seeded["run_id"]}).encode(),
                         headers={CONTROL_HEADER: control, "content-type": "application/json"})
            conn.getresponse().read()
            conn.close()

        for srv, t in servers.values():
            srv.shutdown()
            t.join()
            srv.server_close()

    if args.json:
        Path(args.json).write_text(json.dumps(out, indent=2))
    print("\nserver attributes: " + json.dumps(out["server"]))
    print("keep-alive: " + json.dumps(out["keepAlive"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
