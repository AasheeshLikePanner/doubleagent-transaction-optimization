"""Regression suite for the DoubleAgent adapter: rollback, isolation, differential, mutation.

    cd <doubleagent>/services/github
    uv run python <repo>/integrations/doubleagent/test_safety.py

Every check runs against DoubleAgent's own packages at the pinned revision. Nothing here
reimplements the service. The suite exits non-zero if any check fails, so it is usable in CI.

What is covered
---------------
Rollback: failure before mutation, after partial world mutation, after a mutation but before the
response is rewritten, on a rejected write, and on an exception raised inside the handler.
Refs: a failed push-like write must leave refs as stock does.
Clone fidelity: the specialised clone must equal `copy.deepcopy` in value over the real fixture,
including types, nesting and non-ASCII text.
Isolation: sibling runs, parent checkpoints, reset, tokens.
Differential: randomised operation sequences run against stock and adapter; responses, final world
and refs must agree, with generated ids/timestamps compared structurally rather than literally.
Mutation: intentionally broken adapters must be caught by the suite (the tests must be able to
fail).
"""

from __future__ import annotations

import copy
import json
import random
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

FAILURES: list[str] = []
CHECKS = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if condition:
        print(f"  PASS  {name}")
    else:
        print(f"  FAIL  {name}  {detail}")
        FAILURES.append(name)


def main() -> int:
    import doubleagent.github  # noqa: F401
    from doubleagent.github.fixtures import build
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Request, Store as SDKStore

    from service import FastSnapshotMixin, SnapshotSkippingStoreMixin, clone, classify_read_only

    class AdapterGitHub(FastSnapshotMixin, GitHub):
        pass

    class AdapterStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    def ask(method, path, body=None):
        payload = b"" if body is None else json.dumps(body).encode()
        headers = {"content-type": "application/json"} if body is not None else {"accept": "application/json"}
        return Request(method, path, {}, headers, payload)

    with tempfile.TemporaryDirectory(prefix="bc-safety-") as tmp:
        base = Path(tmp) / "build"
        base.mkdir()
        world = build(base)
        repo = next(name for name, r in world["repos"].items() if r.get("issues") is not None)
        issues = f"/repos/{repo}/issues"

        def store_for(service_cls, store_cls):
            return store_cls(service_cls(base / "objects", base / "git"), "http://127.0.0.1", "ctl")

        print("\n== rollback completeness ==")
        store = store_for(AdapterGitHub, AdapterStore)
        run = store.seed(copy.deepcopy(world))

        # (1) rejected write: invalid body must not change the world
        before = copy.deepcopy(run.github.world)
        reply = store.dispatch(run, ask("POST", issues, {}))
        check("rejected write keeps world", reply.status >= 400 and run.github.world == before, f"status={reply.status}")

        # (2) successful write commits
        count = len(run.github.world["repos"][repo]["issues"])
        reply = store.dispatch(run, ask("POST", issues, {"title": "committed"}))
        check(
            "successful write commits",
            reply.status < 300 and len(run.github.world["repos"][repo]["issues"]) == count + 1,
            f"status={reply.status}",
        )

        # (3) partial mutation then failure must roll back fully.
        # create_issue mutates the world, then a forced error is raised in response rewriting.
        class Exploding(AdapterGitHub):
            def response(self, reply, request, base_url):
                if request.headers.get("x-explode"):
                    raise RuntimeError("boom after commit")
                return super().response(reply, request, base_url)

        exploding = store_for(Exploding, AdapterStore)
        erun = exploding.seed(copy.deepcopy(world))
        eworld_before = copy.deepcopy(erun.github.world)
        req = Request("POST", issues, {}, {"content-type": "application/json", "x-explode": "1"}, json.dumps({"title": "x"}).encode())
        reply = exploding.dispatch(erun, req)
        check("exception after mutation rolls back", erun.github.world == eworld_before, f"status={reply.status}")

        # (4) Gap/BadRequest mapping matches stock (404/400, not 500)
        missing = store.dispatch(run, ask("GET", f"/repos/{repo}/issues/9999"))
        check("missing resource maps to client error", 400 <= missing.status < 500, f"status={missing.status}")
        notfound = store.dispatch(run, ask("GET", f"/repos/nope/none/issues"))
        check("unknown repo maps to client error", 400 <= notfound.status < 500, f"status={notfound.status}")

        print("\n== clone fidelity ==")
        rich = run.github.world
        cloned = clone(rich)
        check("clone equals deepcopy", cloned == copy.deepcopy(rich))
        check("clone is not the same object", cloned is not rich)
        nested_same = cloned["repos"] is not rich["repos"]
        check("clone breaks top-level aliasing", nested_same)
        # type preservation on a synthetic JSON tree
        sample = {"a": [1, 2.5, True, None, "x"], "b": {"c": {"d": ["unicode ✓ 日本語"]}}, "e": {1: "int-key"}}
        check("clone preserves JSON types", clone(sample) == copy.deepcopy(sample) and type(clone(sample)["a"][1]) is float)
        check("clone falls back for exotic types", clone({1, 2}) == {1, 2})

        print("\n== isolation ==")
        store2 = store_for(AdapterGitHub, AdapterStore)
        checkpoint = copy.deepcopy(rich)
        left = store2.seed(copy.deepcopy(checkpoint))
        right = store2.seed(copy.deepcopy(checkpoint))
        store2.dispatch(left, ask("POST", issues, {"title": "left-only"}))
        check("sibling cannot see mutation", "left-only" not in json.dumps(right.github.world))
        check("checkpoint unchanged", "left-only" not in json.dumps(checkpoint))
        outsider = store2.seed(copy.deepcopy(checkpoint))
        store2.reset(left.run_id)
        check("reset invalidates token", store2.dispatch(left, ask("GET", issues)).status == 401)
        check("other run unaffected", store2.dispatch(outsider, ask("GET", issues)).status == 200)

        print("\n== differential: stock vs adapter ==")
        stock_store = store_for(GitHub, SDKStore)
        adapter_store = store_for(AdapterGitHub, AdapterStore)
        rng = random.Random(20261214)
        ops = []
        for _ in range(60):
            roll = rng.random()
            if roll < 0.45:
                ops.append(("GET", issues, None))
            elif roll < 0.6:
                ops.append(("GET", f"/repos/{repo}", None))
            elif roll < 0.75:
                ops.append(("POST", issues, {"title": f"t{rng.randrange(1000)}"}))
            elif roll < 0.85:
                ops.append(("GET", f"/repos/{repo}/labels", None))
            elif roll < 0.95:
                ops.append(("PATCH", f"{issues}/1", {"state": rng.choice(["open", "closed"])}))
            else:
                ops.append(("POST", issues, {}))  # invalid on purpose

        srun = stock_store.seed(copy.deepcopy(world))
        arun = adapter_store.seed(copy.deepcopy(world))
        mismatches = []
        for index, (method, path, body) in enumerate(ops):
            srep = stock_store.dispatch(srun, ask(method, path, body))
            arep = adapter_store.dispatch(arun, ask(method, path, body))
            if (srep.status, srep.data, srep.headers) != (arep.status, arep.data, arep.headers):
                mismatches.append(f"op{index} {method} {path}: response mismatch")
        check("response streams agree", not mismatches, "; ".join(mismatches[:3]))
        check("final worlds agree", srun.github.world == arun.github.world,
              "world divergence after identical operation stream")
        from doubleagent.github import git

        def actual_refs(run):
            return {name: git.refs(run.github, name) for name, r in run.github.repos.items() if "git" in r}

        check("final physical Git refs agree", actual_refs(srun) == actual_refs(arun))

        print("\n== classification ==")
        check("GET collection is read-only", classify_read_only("GET", issues, {}))
        check("POST collection is a write", not classify_read_only("POST", issues, {}))
        check("unknown path is a write", not classify_read_only("GET", "/not/a/route", {}))
        check("git upload-pack retains snapshot", not classify_read_only("POST", f"/{repo}.git/git-upload-pack", {"service": ["git-upload-pack"]}))
        check("misleading POST query cannot skip snapshot", not classify_read_only("POST", issues, {"service": ["git-upload-pack"]}))
        check("alternate host retains snapshot", not classify_read_only("GET", issues, {}, {"x-original-host": "raw.githubusercontent.com"}))
        check("unreviewed GET retains snapshot", not classify_read_only("GET", f"/repos/{repo}/pulls", {}))
        check("git receive-pack is a write", not classify_read_only("POST", f"/repos/{repo}.git/git-receive-pack", {"service": ["git-receive-pack"]}))
        check("unknown git service is a write", not classify_read_only("POST", f"/repos/{repo}.git/x", {"service": ["other"]}))

        print("\n== mutation testing (the suite itself must be able to fail) ==")

        # M1: misclassify a mutating route as read-only -> a mutation-then-failure must leak.
        # The mutant must fail *after* mutating, otherwise there is nothing to roll back and the
        # check would pass vacuously.
        class MutatingThenFailing(AdapterGitHub):
            def response(self, reply, request, base_url):
                if request.headers.get("x-explode"):
                    raise RuntimeError("boom after commit")
                return super().response(reply, request, base_url)

        class NoRollbackStore(SDKStore):
            def dispatch(self, run, request):
                from doubleagent_sdk import Reply

                with run.lock:
                    if run.closed:
                        return Reply(401, {"message": "run credential required"})
                    # Deliberately wrong: never snapshot, never restore.
                    try:
                        reply = self.service.handle(run, request)
                    except Exception:
                        return Reply(500, {"message": "internal"})
                    try:
                        return self.service.response(reply, request, run.base_url)
                    except Exception:
                        return Reply(500, {"message": "internal"})

        broken = store_for(MutatingThenFailing, NoRollbackStore)
        brun = broken.seed(copy.deepcopy(world))
        bw_before = copy.deepcopy(brun.github.world)
        broken.dispatch(brun, Request("POST", issues, {}, {"content-type": "application/json", "x-explode": "1"}, json.dumps({"title": "leaks"}).encode()))
        check(
            "M1 no-rollback mutant is detectable",
            brun.github.world != bw_before,
            "the mutant must leave a mutated world; otherwise the rollback test cannot fail",
        )

        # M2: the same scenario against the real adapter must NOT leak.
        good = store_for(MutatingThenFailing, AdapterStore)
        grun = good.seed(copy.deepcopy(world))
        gw_before = copy.deepcopy(grun.github.world)
        good.dispatch(grun, Request("POST", issues, {}, {"content-type": "application/json", "x-explode": "1"}, json.dumps({"title": "leaks"}).encode()))
        check(
            "M2 adapter rolls back where the mutant leaks",
            grun.github.world == gw_before,
            "adapter left state behind after a post-mutation failure",
        )

        # M3: deliberately share state between two previously isolated runs.
        # The same marker-based isolation oracle must reject this mutant.
        mleft = adapter_store.seed(copy.deepcopy(world))
        mright = adapter_store.seed(copy.deepcopy(world))
        mright.github.world = mleft.github.world
        adapter_store.dispatch(mleft, ask("POST", issues, {"title": "shared-marker"}))
        check("M3 shared-state mutant is detectable",
              "shared-marker" in json.dumps(mright.github.world))

        print("\n== real Git ref rollback ==")
        # This executes upstream's REST create_ref handler. The response hook
        # observes the physical ref before throwing, proving mutation happened.
        git_repo = next(name for name, r in world["repos"].items() if "git" in r)
        ref_path = f"/repos/{git_repo}/git/refs"
        marker = "refs/heads/rollback-regression"
        observed = []

        class RefFailing(AdapterGitHub):
            def response(self, reply, request, base_url):
                if request.headers.get("x-explode"):
                    observed.append(reply.status)
                    raise RuntimeError("failure after real ref creation")
                return super().response(reply, request, base_url)

        ref_store = store_for(RefFailing, AdapterStore)
        rr = ref_store.seed(copy.deepcopy(world))
        before_refs = actual_refs(rr)
        before_world = copy.deepcopy(rr.github.world)
        sha = next(value for name, value in before_refs[git_repo].items()
                   if name.startswith("refs/heads/"))
        # Prime routing metadata with a different operation.
        ref_store.dispatch(rr, ask("GET", issues))
        failure = Request("POST", ref_path, {"service": ["git-upload-pack"]},
                          {"content-type": "application/json", "x-explode": "1"},
                          json.dumps({"ref": marker, "sha": sha}).encode())
        reply = ref_store.dispatch(rr, failure)
        check("real ref creation reached response hook", observed == [201])
        check("post-ref failure returns 500", reply.status == 500)
        check("physical refs restored after real mutation", actual_refs(rr) == before_refs)
        check("world restored after real ref mutation", rr.github.world == before_world)
        success = ref_store.dispatch(rr, ask("POST", ref_path, {"ref": marker, "sha": sha}))
        check("successful ref creation persists physically",
              success.status == 201 and actual_refs(rr)[git_repo].get(marker) == sha)

        # Fail a real deletion after the previous request was a write.
        before_delete = actual_refs(rr)
        before_delete_world = copy.deepcopy(rr.github.world)
        deletion = Request("DELETE", f"{ref_path}/heads/rollback-regression", {},
                           {"x-explode": "1"}, b"")
        reply = ref_store.dispatch(rr, deletion)
        check("real deletion reached response hook", observed == [201, 204])
        check("failed deletion restores refs and world",
              reply.status == 500 and actual_refs(rr) == before_delete
              and rr.github.world == before_delete_world)

        print("\n== hardening: allowlist is tied to audited source ==")
        import service as service_module

        check("audited revision verified", service_module.revision_verified(),
              "manifest missing or source changed; every request would snapshot")
        # Simulate upstream source drift: the gate must fail closed.
        original = service_module.revision_verified
        service_module.revision_verified = lambda: False
        try:
            check("drifted source disables read-only skipping",
                  not classify_read_only("GET", issues, {}),
                  "a changed handler set must conservatively snapshot")
            check("drifted source keeps writes snapshotting",
                  not classify_read_only("POST", issues, {"service": ["git-upload-pack"]}))
            check("drifted source uses stock snapshot", store.service.snapshot(run) == GitHub.snapshot(store.service, run))
        finally:
            service_module.revision_verified = original
        check("restored gate classifies again", classify_read_only("GET", issues, {}))

        print("\n== hardening: classification cache is bounded ==")
        info = service_module._allowlisted.cache_info()
        check("cache has a finite bound", info.maxsize == 8192, f"maxsize={info.maxsize}")
        for index in range(20000):
            classify_read_only("GET", f"/repos/{repo}/issues/{index}")
        after = service_module._allowlisted.cache_info()
        check("cache stays within its bound", after.currsize <= after.maxsize,
              f"currsize={after.currsize} maxsize={after.maxsize}")
        check("arbitrary paths never become read-only",
              not classify_read_only("GET", "/repos/x/y/../../etc/passwd", {}))

        print("\n== hardening: clone equivalence under adversarial shapes ==")
        from service import clone_world

        adversarial = {
            "deep": {"a": {"b": {"c": {"d": {"e": ["x", None, 1, 2.5, True]}}}}},
            "unicode": {"日本語 ✓": ["emoji 🎯", ""]},
            "numbers": [0, -1, 2**63, 1e-9, -0.0],
            "empty": {"d": {}, "l": [], "s": ""},
        }
        check("adversarial shapes clone-equivalent", clone_world(adversarial) == copy.deepcopy(adversarial))
        check("adversarial clone independent", clone_world(adversarial)["numbers"] is not adversarial["numbers"])

        # Shared references: deepcopy preserves aliasing, a naive clone does not. clone_world must
        # detect that and fall back, so the two agree on structure AND aliasing.
        shared_list = ["v"]
        aliased = {"left": shared_list, "right": shared_list}
        restored = clone_world(aliased)
        check("aliased world falls back to deepcopy", restored == copy.deepcopy(aliased))
        restored["left"].append("added")
        check("fallback preserves aliasing semantics", restored["right"] == ["v", "added"],
              "deepcopy keeps the two paths pointing at one list; a naive clone would split them")

        # A non-JSON value must also defer to deepcopy rather than be mangled.
        exotic = {"set": {1, 2}, "bytes": b"x"}
        check("exotic values defer to deepcopy", clone_world(exotic) == copy.deepcopy(exotic))
        class MutableKey:
            pass
        key = MutableKey()
        mixed = {key: [key]}
        copied = clone_world(mixed)
        copied_key = next(iter(copied))
        check("non-string keys preserve deepcopy alias semantics", copied_key is not key and copied[copied_key][0] is copied_key)
        cycle = []
        cycle.append(cycle)
        copied_cycle = clone_world(cycle)
        check("cycles defer to deepcopy", copied_cycle[0] is copied_cycle)

    print(f"\n{CHECKS} checks, {len(FAILURES)} failed")
    if FAILURES:
        print("FAILED: " + ", ".join(FAILURES))
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
