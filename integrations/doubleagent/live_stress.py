"""Concurrent isolated runs over the real DoubleAgent HTTP server."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import http.client
import json
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
from threading import Barrier, Thread
from time import perf_counter

from doubleagent.github.fixtures import build
from doubleagent.github.service import GitHub
from doubleagent_sdk import Store
from doubleagent_sdk.server import CONTROL_HEADER, RUN_HEADER, Server
from service import FastSnapshotMixin, SnapshotSkippingStoreMixin, _allowlisted, revision_verified


class Faults:
    def response(self, reply, request, base_url):
        if request.headers.get("x-test-fail") == "1" and reply.status == 201:
            raise RuntimeError("injected after mutation")
        return super().response(reply, request, base_url)


class Stock(Faults, GitHub):
    pass


class Adapter(Faults, FastSnapshotMixin, GitHub):
    pass


class AdapterStore(SnapshotSkippingStoreMixin, Store):
    pass


class StressServer(Server):
    request_queue_size = 256


def exercise(root, world, repo, runs, workers, rounds, optimized):
    control = secrets.token_urlsafe(24)
    service = (Adapter if optimized else Stock)(root / "objects", root / "git")
    server = StressServer(("127.0.0.1", 0), service, control_token=control)
    if optimized:
        server.store.close()
        server.store = AdapterStore(service, server.base_url, control)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    path = f"/api/v3/repos/{repo}/issues"
    number = min(map(int, world["repos"][repo]["issues"]))
    detail = f"{path}/{number}"
    original = world["repos"][repo]["issues"][str(number)]["title"]

    def call(method, route, token=None, body=None, expected=200, fail=False, admin=False):
        headers = {CONTROL_HEADER: control} if admin else {RUN_HEADER: token}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if fail:
            headers["X-Test-Fail"] = "1"
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=60)
        try:
            conn.request(method, route, None if body is None else json.dumps(body), headers)
            response = conn.getresponse()
            data = response.read()
            if response.status != expected:
                raise AssertionError(f"{method} {route[:100]}: expected {expected}, got {response.status}")
            return json.loads(data) if data else None
        finally:
            conn.close()

    def seed():
        result = call("POST", "/_doubleagent/seed", body=world, expected=201, admin=True)
        return result["run_id"], result["run_token"]

    def reset(run_id):
        call("POST", "/_doubleagent/reset", body={"run_id": run_id}, admin=True)

    def verify_titles(token, expected):
        found = []
        for page in range(1, 1000):
            data = call("GET", f"{path}?state=all&per_page=100&page={page}", token)
            found.extend(item["title"] for item in data if item["title"].startswith("stress-"))
            if len(data) < 100:
                break
        else:
            raise AssertionError("pagination did not terminate")
        assert len(found) == len(expected) and set(found) == expected, (len(found), len(expected))

    try:
        seeded = [seed() for _ in range(runs)]
        # Real HTTP requests with large, distinct invalid paths must not fill the classifier cache.
        before = _allowlisted.cache_info()
        for i in range(32):
            call("GET", path + "/" + str(i) + "x" * 4096, seeded[0][1], expected=404)
        after = _allowlisted.cache_info()
        assert after.misses == before.misses and after.currsize == before.currsize
        gate = Barrier(runs * workers)
        def worker(index):
            run, worker_id = divmod(index, workers)
            token = seeded[run][1]
            gate.wait(timeout=60)
            expected = set()
            for step in range(rounds):
                title = f"stress-{run}-{worker_id}-{step}"
                fail = step % 3 == 0
                result = call("POST", path, token, {"title": title}, 500 if fail else 201, fail)
                if not fail:
                    assert result["title"] == title
                    created = call("GET", f"{path}/{result['number']}", token)
                    assert created["title"] == title
                    expected.add(title)
                assert call("GET", detail, token)["title"] == original
            return run, expected

        started = perf_counter()
        with ThreadPoolExecutor(max_workers=runs * workers) as pool:
            results = list(pool.map(worker, range(runs * workers)))
        elapsed = perf_counter() - started
        expected = [set() for _ in seeded]
        for index, titles in results:
            expected[index].update(titles)
        for (_, token), titles in zip(seeded, expected):
            verify_titles(token, titles)

        def recycle(pair):
            run_id, token = pair
            reset(run_id)
            new_id, new_token = seed()
            call("GET", detail, token, expected=401)
            call("POST", path, token, {"title": "stress-stale"}, expected=401)
            assert new_token != token
            assert call("GET", detail, new_token)["title"] == original
            verify_titles(new_token, set())
            reset(new_id)
        with ThreadPoolExecutor(max_workers=runs) as pool:
            list(pool.map(recycle, seeded))
        assert not server.store.runs and not server.store.tokens
        return {"runs": runs, "clients": runs * workers, "attempted_writes": runs * workers * rounds,
                "committed_writes": sum(map(len, expected)),
                "rolled_back_writes": runs * workers * rounds - sum(map(len, expected)),
                "stale_tokens_rejected": 2 * runs, "cross_run_leaks": 0, "oversized_paths_rejected": 32,
                "elapsed_workload_seconds": round(elapsed, 3)}
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=4)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--rounds", type=int, default=6)
    args = parser.parse_args()
    if min(args.runs, args.workers, args.rounds) < 1 or args.runs * args.workers > 128:
        parser.error("positive counts required; at most 128 clients")
    assert revision_verified(), "upstream fingerprint does not match"
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        world = build(root)
        repo = next(name for name, data in world["repos"].items() if data.get("issues"))
        results = {label: exercise(root, copy.deepcopy(world), repo, args.runs, args.workers, args.rounds, optimized)
                   for label, optimized in (("stock", False), ("adapter", True))}
        assert {k: v for k, v in results["stock"].items() if k != "elapsed_workload_seconds"} == {
            k: v for k, v in results["adapter"].items() if k != "elapsed_workload_seconds"}
        print(json.dumps(results, indent=2))
        print("LIVE MULTI-RUN STRESS PASS")


if __name__ == "__main__":
    main()
