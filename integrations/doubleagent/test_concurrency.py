"""Deterministic concurrency regressions against pinned DoubleAgent, no timing benchmarks."""
from concurrent.futures import ThreadPoolExecutor
import copy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event
import unittest

from doubleagent.github.fixtures import build
from doubleagent.github.service import GitHub
from doubleagent.github import git
from doubleagent_sdk import Request, Store
from service import FastSnapshotMixin, SnapshotSkippingStoreMixin, classify_read_only, _pending_read


def request(method, path, body=None, headers=None, query=None):
    return Request(method, path, query or {}, {
        "content-type": "application/json", **(headers or {}),
    }, b"" if body is None else json.dumps(body).encode())


class AdapterGitHub(FastSnapshotMixin, GitHub):
    pass


class AdapterStore(SnapshotSkippingStoreMixin, Store):
    pass


class ConcurrencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.world = build(self.root)
        self.repo = next(name for name, value in self.world["repos"].items() if value.get("issues"))
        self.path = f"/repos/{self.repo}/issues"

    def store(self, service_cls=AdapterGitHub, store_cls=AdapterStore):
        store = store_cls(service_cls(self.root / "objects", self.root / "git"), "http://127.0.0.1", "test-control")
        self.addCleanup(store.close)
        return store

    def refs(self, run):
        return {name: git.refs(run.github, name) for name, value in run.github.repos.items() if "git" in value}

    def test_mixed_failures_same_run(self):
        # Every worker performs successful and deliberately failed writes while
        # reading the same world. The final title set is an independent oracle.
        class Failing(AdapterGitHub):
            def response(self, reply, request, base_url):
                if request.headers.get("x-fail"):
                    if reply.status != 201:
                        raise AssertionError("failure injection did not reach create")
                    raise RuntimeError("after mutation")
                return super().response(reply, request, base_url)

        store = self.store(Failing)
        run = store.seed(self.world)
        before = copy.deepcopy(run.github.world)
        refs = self.refs(run)
        barrier = Barrier(8)

        def worker(worker_id):
            barrier.wait(timeout=10)
            expected = []
            for i in range(8):
                title = f"worker-{worker_id}-{i}"
                fail = i % 3 == 0
                reply = store.dispatch(run, request("POST", self.path, {"title": title}, {"x-fail": "1"} if fail else {}))
                self.assertEqual(reply.status, 500 if fail else 201)
                if not fail:
                    self.assertEqual(reply.data["title"], title)
                    expected.append(title)
                read = store.dispatch(run, request("GET", self.path))
                self.assertEqual(read.status, 200)
                self.assertIsInstance(read.data, list)
                self.assertIsNone(_pending_read.get())
            return expected

        with ThreadPoolExecutor(max_workers=8) as pool:
            titles = set(sum(list(pool.map(worker, range(8))), []))
        old = before["repos"][self.repo]["issues"]
        new = run.github.world["repos"][self.repo]["issues"]
        added = [item["title"] for key, item in new.items() if key not in old]
        self.assertEqual(len(added), len(titles))
        self.assertEqual(set(added), titles)
        self.assertEqual(len(titles), 40)
        self.assertEqual(self.refs(run), refs)

    def test_reset_waits_and_other_run_progresses(self):
        entered, release, reset_started = Event(), Event(), Event()

        class Blocking(AdapterGitHub):
            blocked = None

            def handle(self, run, req):
                if run is self.blocked and req.headers.get("x-block"):
                    entered.set()
                    if not release.wait(timeout=10):
                        raise RuntimeError("test timed out")
                return super().handle(run, req)

        store = self.store(Blocking)
        left, right = store.seed(self.world), store.seed(self.world)
        store.service.blocked = left
        right_before = copy.deepcopy(right.github.world)

        def reset():
            reset_started.set()
            store.reset(left.run_id)

        with ThreadPoolExecutor(max_workers=3) as pool:
            active = pool.submit(store.dispatch, left, request("GET", self.path, headers={"x-block": "1"}))
            try:
                self.assertTrue(entered.wait(timeout=5))
                closing = pool.submit(reset)
                self.assertTrue(reset_started.wait(timeout=5))
                independent = pool.submit(store.dispatch, right, request("GET", self.path))
                self.assertEqual(independent.result(timeout=5).status, 200)
                self.assertFalse(closing.done())
                self.assertFalse(left.closed)
            finally:
                release.set()
            self.assertEqual(active.result(timeout=5).status, 200)
            closing.result(timeout=5)
        self.assertTrue(left.closed)
        self.assertIsNone(store.authenticate(left.token))
        self.assertEqual(store.dispatch(left, request("GET", self.path)).status, 401)
        self.assertIsNone(_pending_read.get())
        self.assertEqual(right.github.world, right_before)
        self.assertEqual(store.dispatch(right, request("GET", self.path)).status, 200)

    def test_simultaneous_independent_runs(self):
        store = self.store()
        runs = [store.seed(self.world) for _ in range(8)]
        barrier = Barrier(len(runs))

        def worker(i):
            run = runs[i]
            barrier.wait(timeout=10)
            for j in range(5):
                r = store.dispatch(run, request("POST", self.path, {"title": f"run-{i}-only-{j}"}))
                self.assertEqual(r.status, 201)
                self.assertEqual(store.dispatch(run, request("GET", self.path)).status, 200)
                self.assertIsNone(_pending_read.get())

        with ThreadPoolExecutor(max_workers=len(runs)) as pool:
            list(pool.map(worker, range(len(runs))))
        for i, run in enumerate(runs):
            issues = run.github.world["repos"][self.repo]["issues"]
            titles = {item["title"] for item in issues.values() if item["title"].startswith("run-")}
            self.assertEqual(titles, {f"run-{i}-only-{j}" for j in range(5)})

    def test_adversarial_read_queries_match_stock(self):
        stock, adapter = self.store(GitHub, Store), self.store()
        baseline, candidate = stock.seed(self.world), adapter.seed(self.world)
        before = copy.deepcopy(candidate.github.world)
        refs = self.refs(candidate)
        cases = [
            (self.path, {"page": ["invalid"]}),
            (self.path, {"per_page": ["-1"], "state": ["all"]}),
            (self.path, {"sort": ["comments"], "direction": ["asc"]}),
            (self.path, {"labels": ["nonexistent"]}),
            (self.path, {"page": ["9999999999999999999"]}),
            (self.path + "/999999", {}),
            (self.path + "/1/", {}),
            (self.path.replace("/issues", "/issues%2f1"), {}),
            (f"/repos/{self.repo}/labels", {}),
        ]
        for path, query in cases:
            with self.subTest(path=path, query=query):
                req = request("GET", path, query=query)
                a, b = stock.dispatch(baseline, req), adapter.dispatch(candidate, req)
                self.assertEqual((a.status, a.data, a.headers), (b.status, b.data, b.headers))
                self.assertEqual(candidate.github.world, before)
                self.assertEqual(self.refs(candidate), refs)
                self.assertIsNone(_pending_read.get())

    def test_git_surface_not_rest(self):
        # A .git path segment can match a REST template but upstream routes it
        # to Git transport before consulting that registry.
        self.assertFalse(classify_read_only("GET", "/repos/owner.git/issues"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
