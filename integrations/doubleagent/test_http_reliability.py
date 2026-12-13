"""Exercise the installed DoubleAgent HTTP server with controlled network and transaction failures.

Run from the pinned upstream services/github directory. No external network.
The server-side gates control ordering, not the API implementation or its state.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import copy
import http.client
import json
import secrets
import socket
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event, Thread
from urllib.parse import urlencode

from doubleagent.github.fixtures import build
from doubleagent.github.service import GitHub
from doubleagent_sdk import Store
from doubleagent_sdk.server import CONTROL_HEADER, RUN_HEADER, Handler, Server
from service import FastSnapshotMixin, SnapshotSkippingStoreMixin


def require(condition, message):
    if not condition:
        raise AssertionError(message)


class Gates:
    def __init__(self):
        self.read_ready = Event()
        self.release_read = Event()
        self.write_ready = Event()
        self.release_write = Event()
        self.reset_entered = Event()
        self.reset_done = Event()


def exercise(root, world, repo, optimized):
    gates = Gates()
    control = secrets.token_urlsafe(24)
    issue_path = f"/api/v3/repos/{repo}/issues"
    number = min(int(key) for key in world["repos"][repo]["issues"])
    detail = f"{issue_path}/{number}"

    class FaultHandler(Handler):
        def send_reply(self, reply):
            # This hook is after stock Store.dispatch releases its run lock.
            if self.headers.get("X-Test-Delay-Reply") == "1":
                gates.read_ready.set()
                require(gates.release_read.wait(10), "reply gate timed out")
            if self.headers.get("X-Test-Drop-Reply") == "1":
                self.close_connection = True
                self.connection.shutdown(socket.SHUT_RDWR)
                return
            return super().send_reply(reply)

    class ServiceFaults:
        def response(self, reply, request, base_url):
            if request.headers.get("x-test-fail") == "1":
                require(reply.status == 201, "failure did not reach create handler")
                raise RuntimeError("injected after successful mutation")
            if request.headers.get("x-test-block-write") == "1":
                require(reply.status == 201, "blocked operation did not mutate")
                gates.write_ready.set()
                require(gates.release_write.wait(10), "write gate timed out")
            return super().response(reply, request, base_url)

    class StockService(ServiceFaults, GitHub):
        pass

    class AdapterService(ServiceFaults, FastSnapshotMixin, GitHub):
        pass

    class ResetObserver:
        def reset(self, run_id):
            gates.reset_entered.set()
            super().reset(run_id)
            gates.reset_done.set()

    class StockStore(ResetObserver, Store):
        pass

    class AdapterStore(ResetObserver, SnapshotSkippingStoreMixin, Store):
        pass

    service = (AdapterService if optimized else StockService)(root / "objects", root / "git")
    store_cls = AdapterStore if optimized else StockStore
    server = Server(("127.0.0.1", 0), service, control_token=control)
    server.RequestHandlerClass = FaultHandler
    server.store.close()
    server.store = store_cls(service, server.base_url, control)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def call(method, path, body=None, token=None, extra=None, admin=False):
        headers = {**(extra or {})}
        if token is not None:
            headers[RUN_HEADER] = token
        if admin:
            headers[CONTROL_HEADER] = control
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=12)
        try:
            conn.request(method, path, None if body is None else json.dumps(body).encode(), headers)
            response = conn.getresponse()
            data = response.read()
            return response.status, json.loads(data) if data else None
        finally:
            conn.close()

    def seed():
        status, body = call("POST", "/_doubleagent/seed", world, admin=True)
        require(status == 201, "seed failed")
        return body["run_id"], body["run_token"]

    def get(path, token):
        status, body = call("GET", path, token=token)
        require(status == 200, f"read failed: {status}")
        return body

    def titles(token):
        result = []
        for page in range(1, 100):
            batch = get(issue_path + "?" + urlencode({"state": "all", "per_page": 100, "page": page}), token)
            result.extend(item["title"] for item in batch)
            if len(batch) < 100:
                return result
        raise AssertionError("pagination did not terminate")

    try:
        run_id, token = seed()
        sibling_id, sibling = seed()
        original = get(detail, token)["title"]
        sibling_original = get(detail, sibling)["title"]

        # A read takes its response snapshot, then arrives at the client AFTER
        # a later write and read. A stale in-flight reply is legitimate; the next
        # new request must still observe the committed state.
        with ThreadPoolExecutor(max_workers=3) as pool:
            old_read = pool.submit(call, "GET", detail, token=token, extra={"X-Test-Delay-Reply": "1"})
            try:
                require(gates.read_ready.wait(5), "read never reached send_reply")
                status, body = call("PATCH", detail, {"title": "new-title"}, token)
                require(status == 200 and body["title"] == "new-title", "write did not commit")
                require(get(detail, token)["title"] == "new-title", "fresh read is stale")
                require(not old_read.done(), "delayed reply arrived too early")
            finally:
                gates.release_read.set()
            status, body = old_read.result(timeout=5)
            require(status == 200 and body["title"] == original, "old reply changed after dispatch")
        require(get(detail, sibling)["title"] == sibling_original, "sibling saw write")
        require(get(detail, token)["title"] == "new-title", "late response rolled state back")

        # An application response failure happens INSIDE the stock transaction.
        # A transport loss happens AFTER commit: retrying POST may duplicate the
        # effect, which is stock behavior, not an exactly-once guarantee.
        status, _ = call("POST", issue_path, {"title": "must-rollback"}, token, {"X-Test-Fail": "1"})
        require(status == 500 and "must-rollback" not in titles(token), "failed mutation leaked")
        try:
            call("POST", issue_path, {"title": "lost-response"}, token, {"X-Test-Drop-Reply": "1"})
        except (http.client.RemoteDisconnected, ConnectionResetError):
            pass
        else:
            raise AssertionError("expected transport loss")
        require(titles(token).count("lost-response") == 1, "lost reply did not preserve commit")
        require(call("POST", issue_path, {"title": "lost-response"}, token)[0] == 201, "retry failed")
        require(titles(token).count("lost-response") == 2, "retry semantics differ from stock")

        # Mixed live HTTP traffic, with known failures, against a shared run.
        # Eight independent workers plus an independent sibling read path.
        barrier = Barrier(8)
        def worker(i):
            barrier.wait(timeout=10)
            expected = []
            for j in range(6):
                title = f"worker-{i}-{j}"
                fail = j % 3 == 0
                status, body = call("POST", issue_path, {"title": title}, token, {"X-Test-Fail": "1"} if fail else {})
                require(status == (500 if fail else 201), "unexpected concurrent write status")
                if not fail:
                    require(body["title"] == title, "response belongs to another write")
                    expected.append(title)
                require(get(detail, token)["title"] == "new-title", "committed title regressed")
                require(get(detail, sibling)["title"] == sibling_original, "cross-run mutation")
            return expected

        with ThreadPoolExecutor(max_workers=8) as pool:
            expected = set(sum(list(pool.map(worker, range(8))), []))
        actual = [title for title in titles(token) if title.startswith("worker-")]
        require(len(actual) == len(expected) == 32 and set(actual) == expected, "lost or leaked concurrent writes")
        require(not any(title.startswith("worker-") for title in titles(sibling)), "sibling contaminated")

        # Reset waits for the in-flight transaction, revokes the old token,
        # and leaves the independent run available.
        gates.reset_entered.clear()
        gates.reset_done.clear()
        with ThreadPoolExecutor(max_workers=3) as pool:
            write = pool.submit(call, "POST", issue_path, {"title": "before-reset"}, token, {"X-Test-Block-Write": "1"})
            try:
                require(gates.write_ready.wait(5), "write never reached transaction response")
                reset = pool.submit(call, "POST", "/_doubleagent/reset", {"run_id": run_id}, admin=True)
                require(gates.reset_entered.wait(5), "reset never entered server")
                require(not gates.reset_done.is_set(), "reset bypassed active transaction")
                require(get(detail, sibling)["title"] == sibling_original, "independent run blocked")
            finally:
                gates.release_write.set()
            require(write.result(timeout=5)[0] == 201, "active write failed unexpectedly")
            require(reset.result(timeout=5)[0] == 200, "reset failed")
        require(call("GET", detail, token=token)[0] == 401, "stale token accepted")
        require(call("POST", issue_path, {"title": "stale-write"}, token)[0] == 401, "stale write accepted")
        replacement_id, replacement = seed()
        require(replacement != token and get(detail, replacement)["title"] == original, "new run inherited stale state")
        require(call("GET", detail, token=token)[0] == 401, "old token revived")
        require("stale-write" not in titles(replacement), "stale write contaminated new run")
        require(call("POST", "/_doubleagent/reset", {"run_id": sibling_id}, admin=True)[0] == 200, "sibling cleanup failed")
        require(call("POST", "/_doubleagent/reset", {"run_id": replacement_id}, admin=True)[0] == 200, "replacement cleanup failed")
        return {"late_reply": True, "post_mutation_rollback": True, "lost_response_commit": True,
                "retry_duplicates_as_stock": True, "concurrent_committed_writes": len(actual),
                "concurrent_rejected_writes": 16, "sibling_isolation": True, "reset_race": True,
                "stale_token_rejected": True}
    finally:
        gates.release_read.set()
        gates.release_write.set()
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def main():
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        world = build(root)
        repo = next(name for name, value in world["repos"].items() if value.get("issues"))
        results = {label: exercise(root, copy.deepcopy(world), repo, enabled)
                   for label, enabled in (("stock", False), ("adapter", True))}
        require(results["stock"] == results["adapter"], "HTTP behavior differs")
        print(json.dumps(results, indent=2))
        print("LIVE HTTP RELIABILITY PASS")


if __name__ == "__main__":
    main()
