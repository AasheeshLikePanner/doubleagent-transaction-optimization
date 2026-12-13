"""Route-level read-only safety audit for the DoubleAgent adapter.

    cd <doubleagent>/services/github
    uv run python <repo>/integrations/doubleagent/audit_routes.py

What it establishes
-------------------
1. **Coverage**: every `GET`/`HEAD` route registered in `doubleagent.github.rest.registry.ROUTES`
   is either verified read-only (`readonly_routes.READ_ONLY_ROUTES`) or explicitly recorded as
   mutating (`KNOWN_MUTATING`). An unlisted route is treated as a write at runtime — safe but
   slower — and this check makes that a visible decision rather than a silent one.
2. **Safety**: seeding a fresh run, dispatching one request, and comparing `run.world` and the
   repository's git refs shows no change for every allowlisted route.
3. **Honesty about objects**: GET handlers here run `git` subprocesses and some write loose
   objects (`merge-tree --write-tree`, `commit-tree`). Those are counted and reported separately,
   because stock DoubleAgent restores the world and refs, not objects.

The world is enriched through the API (label, issue, comment, milestone, release, pull request)
so pull-request and git-data routes reach their handlers. Routes that still cannot execute are
reported, not counted as passes.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))


def git_refs(git_dir: Path) -> dict:
    if not git_dir.exists():
        return {}
    out = subprocess.run(
        ["git", "--git-dir", str(git_dir), "for-each-ref", "--format=%(refname) %(objectname)"],
        capture_output=True,
        text=True,
    )
    return dict(line.split(" ", 1) for line in out.stdout.splitlines() if " " in line) if out.returncode == 0 else {}


def git_loose_objects(git_dir: Path) -> int:
    objects = git_dir / "objects"
    return sum(1 for _ in objects.rglob("*")) if objects.exists() else 0


PARAMS = {
    "{repo:repo}": "REPO",
    "{number:int}": "1",
    "{comment_id:int}": "1",
    "{review_id:int}": "1",
    "{milestone_number:int}": "1",
    "{release_id:int}": "1",
    "{check_run_id:int}": "1",
    "{status_id:int}": "1",
    "{run_id:int}": "1",
    "{attempt:int}": "1",
    "{artifact_id:int}": "1",
    "{job_id:int}": "1",
    "{sha}": "SHA",
    "{sha:sha}": "SHA",
    "{ref:path}": "heads/main",
    "{name:path}": "bug",
    "{key:path}": "v1",
    "{tag_name}": "v1",
    "{login}": "octocat",
    "{ref}": "main",
    "{q}": "test",
    "{path:path}": "README.md",
    "{file_path:path}": "README.md",
    "{branch:path}": "main",
    "{value:path}": "ci",
}


def concretize(template: str, repo: str, sha: str) -> str | None:
    path = template
    for key, value in PARAMS.items():
        path = path.replace(key, repo if value == "REPO" else sha if value == "SHA" else value)
    path = path.replace("{base:path}...{head:path}", "main...main")
    return None if "{" in path else path


def main() -> int:
    import doubleagent.github  # noqa: F401  (registers routes)
    from doubleagent.github.fixtures import build
    from doubleagent.github.rest.registry import ROUTES
    from doubleagent_sdk import Request, Store as SDKStore

    from readonly_routes import KNOWN_MUTATING, READ_ONLY_ROUTES
    from service import FastSnapshotMixin, SnapshotSkippingStoreMixin, classify_read_only

    class AuditGitHub(FastSnapshotMixin, __import__("doubleagent.github.service", fromlist=["GitHub"]).GitHub):
        pass

    class AuditStore(SnapshotSkippingStoreMixin, SDKStore):
        pass

    def ask(method, path, body=None):
        payload = b"" if body is None else json.dumps(body).encode()
        headers = {"content-type": "application/json"} if body is not None else {"accept": "application/json"}
        return Request(method, path, {}, headers, payload)

    out = {"summary": {}, "routes": [], "enrichment": {}, "objectWriters": []}

    with tempfile.TemporaryDirectory(prefix="bc-audit-") as tmp:
        base = Path(tmp) / "build"
        base.mkdir()
        world = build(base)
        repo = next(name for name, r in world["repos"].items() if r.get("issues") is not None)
        meta = world["repos"][repo]
        out["enrichment"].update(
            repos=list(world["repos"]),
            issues=len(meta.get("issues") or {}),
            pulls=len(meta.get("pulls") or {}),
            hasGit="git" in meta,
        )

        # Enrich through the API so more GET routes reach real handlers.
        with tempfile.TemporaryDirectory(prefix="bc-enrich-") as enrich_dir:
            store = AuditStore(AuditGitHub(base / "objects", base / "git"), "http://127.0.0.1", "ctl")
            run = store.seed(copy.deepcopy(world))
            steps = [
                ("POST", f"/repos/{repo}/labels", {"name": "bug", "color": "ff0000"}),
                ("POST", f"/repos/{repo}/issues", {"title": "audit issue"}),
                ("POST", f"/repos/{repo}/issues/1/comments", {"body": "audit comment"}),
                ("POST", f"/repos/{repo}/milestones", {"title": "audit milestone"}),
                ("POST", f"/repos/{repo}/releases", {"tag_name": "v1", "name": "v1"}),
                ("POST", f"/repos/{repo}/pulls", {"title": "audit pull", "head": "main", "base": "main"}),
            ]
            calls = []
            for method, path, body in steps:
                reply = store.dispatch(run, ask(method, path, body))
                calls.append({"path": path, "status": reply.status})
            out["enrichment"]["apiCalls"] = calls
            rich = copy.deepcopy(run.github.world)
            rich_meta = rich["repos"][repo]
            out["enrichment"]["richIssues"] = len(rich_meta.get("issues") or {})
            out["enrichment"]["richPulls"] = len(rich_meta.get("pulls") or {})
            gdir = Path(run.directory) / "git" / f"{repo}.git"
            sha = ""
            if gdir.exists():
                head = subprocess.run(["git", "--git-dir", str(gdir), "rev-parse", "HEAD"], capture_output=True, text=True)
                sha = head.stdout.strip() if head.returncode == 0 else ""
            out["enrichment"]["headSha"] = sha
            store.reset(run.run_id)
            del enrich_dir

        get_routes = [r for r in ROUTES if r.method in ("GET", "HEAD")]
        print(f"routes={len(ROUTES)} GET/HEAD={len(get_routes)} repo={repo} head={sha[:8]}\n", flush=True)
        print(f"{'route':<62} {'status':>6} {'world':>6} {'refs':>5} {'obj':>4} {'RO':>5}", flush=True)
        print("-" * 96, flush=True)

        for route in sorted(get_routes, key=lambda r: (r.template, r.method)):
            path = concretize(route.template, repo, sha)
            entry = {
                "method": route.method,
                "template": route.template,
                "handler": route.handler.__name__,
                "file": route.handler.__code__.co_filename.split("doubleagent/")[-1],
                "line": route.handler.__code__.co_firstlineno,
                "path": path,
                "inAllowlist": (route.method, route.template) in READ_ONLY_ROUTES,
                "inKnownMutating": (route.method, route.template) in KNOWN_MUTATING,
            }
            if path is None:
                entry.update(status=None, note="unresolved template")
                out["routes"].append(entry)
                print(f"{route.method} {route.template:<60} {'?-':>6}  unresolved", flush=True)
                continue

            with tempfile.TemporaryDirectory(prefix="bc-route-") as rd:
                store = AuditStore(AuditGitHub(base / "objects", base / "git"), "http://127.0.0.1", "ctl")
                run = store.seed(copy.deepcopy(rich))
                gdir = Path(run.directory) / "git" / f"{repo}.git"
                w0, r0, o0 = copy.deepcopy(run.github.world), git_refs(gdir), git_loose_objects(gdir)
                try:
                    reply = store.dispatch(run, ask(route.method, path))
                    status = reply.status
                except Exception as error:  # noqa: BLE001
                    status = f"EXC:{type(error).__name__}"
                w1, r1, o1 = run.github.world, git_refs(gdir), git_loose_objects(gdir)
                entry.update(
                    status=status,
                    worldChanged=(w0 != w1),
                    refsChanged=(r0 != r1),
                    looseObjects=o1 - o0,
                    classifiedReadOnly=classify_read_only(route.method, path, {}),
                )
                out["routes"].append(entry)
                if entry["looseObjects"]:
                    out["objectWriters"].append({"template": route.template, "added": entry["looseObjects"]})
                bad = "MUTATES" if (entry["worldChanged"] or entry["refsChanged"]) else ""
                print(
                    f"{route.method} {route.template:<60} {str(status):>6} "
                    f"{str(entry['worldChanged']):>6} {str(entry['refsChanged']):>5} "
                    f"{entry['looseObjects']:>4} {str(entry['classifiedReadOnly']):>5} {bad}",
                    flush=True,
                )
                store.reset(run.run_id)

        mutating = [r for r in out["routes"] if r.get("worldChanged") or r.get("refsChanged")]
        misclassified = [r for r in mutating if r.get("classifiedReadOnly")]
        unlisted = [
            r for r in get_routes if (r.method, r.template) not in READ_ONLY_ROUTES and (r.method, r.template) not in KNOWN_MUTATING
        ]
        # An unlisted route that actually served a 2xx is a missed optimisation and must be
        # reviewed. An unlisted route that never served (404 on absent entities) is simply
        # conservative: it keeps taking a snapshot, which is the safe default.
        unlisted_serving = [
            r
            for r in unlisted
            if any(e.get("template") == r.template and isinstance(e.get("status"), int) and e["status"] < 300 for e in out["routes"])
        ]
        # Count distinct (method, template) pairs, never per-entry: a summary that counts entries
        # can disagree with the allowlist it is describing.
        allowlisted_pairs = {(r.method, r.template) for r in get_routes if (r.method, r.template) in READ_ONLY_ROUTES}
        executed_safe = {
            (r["method"], r["template"])
            for r in out["routes"]
            if isinstance(r.get("status"), int)
            and 200 <= r["status"] < 300
            and not r["worldChanged"]
            and not r["refsChanged"]
        }
        out["summary"] = {
            "getRouteEntries": len(get_routes),
            "getRouteDistinct": len({(r.method, r.template) for r in get_routes}),
            "allowlisted": len(allowlisted_pairs),
            "allowlistedWithout2xxEvidence": sorted(allowlisted_pairs - executed_safe),
            "retainingSnapshot": len({(r.method, r.template) for r in get_routes} - allowlisted_pairs),
            "unlistedRoutes": [f"{r.method} {r.template}" for r in unlisted],
            "unresolvedTemplates": sum(1 for r in out["routes"] if r.get("status") is None),
            "executed2xx": sum(1 for r in out["routes"] if isinstance(r.get("status"), int) and 200 <= r["status"] < 300),
            "executed5xx": sum(1 for r in out["routes"] if isinstance(r.get("status"), int) and r["status"] >= 500),
            "worldOrRefsMutating": len(mutating),
            "misclassifiedMutating": len(misclassified),
            "looseObjectWriters": len(out["objectWriters"]),
        }

        print("\n" + "=" * 96)
        print(json.dumps(out["summary"], indent=2))
        if mutating:
            print("\nWORLD/REFS MUTATING GET ROUTES:")
            for e in mutating:
                print(f"  {e['method']} {e['template']} world={e['worldChanged']} refs={e['refsChanged']} RO={e['classifiedReadOnly']}")
        if out["objectWriters"]:
            print("\nGET ROUTES WRITING LOOSE GIT OBJECTS (stock does not roll these back either):")
            for e in out["objectWriters"]:
                print(f"  {e['template']} +{e['added']}")
        if unlisted_serving:
            print("\nGET ROUTES THAT SERVED 2xx BUT ARE NOT ALLOWLISTED (missed optimisation, review):")
            for r in unlisted_serving:
                print(f"  {r.method} {r.template}")
        if len(unlisted) - len(unlisted_serving):
            print(f"\n{len(unlisted) - len(unlisted_serving)} GET routes keep a snapshot by design (no 2xx evidence).")

    (HERE / "audit_routes.json").write_text(json.dumps(out, indent=2))
    print(f"\nwrote {HERE / 'audit_routes.json'}")

    # Record the upstream source fingerprint this evidence applies to. `service.py` refuses to
    # treat anything as read-only unless the imported source matches it.
    from service import _source_sha256

    import subprocess as _sp

    commit = ""
    try:
        # cwd, not HERE: this runs from the DoubleAgent checkout, which is the pinned repo.
        commit = _sp.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, cwd=Path.cwd()).stdout.strip()
    except Exception:
        pass
    manifest = {
        "sourceSha256": _source_sha256(),
        "upstreamCommit": commit or None,
        "getRouteEntries": out["summary"]["getRouteEntries"],
        "allowlisted": out["summary"]["allowlisted"],
        "retainingSnapshot": out["summary"]["retainingSnapshot"],
        "worldOrRefsMutating": out["summary"]["worldOrRefsMutating"],
        "note": "Regenerate with audit_routes.py. A mismatch makes all requests take a snapshot.",
    }
    (HERE / "audit_manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"wrote {HERE / 'audit_manifest.json'} (source sha {manifest['sourceSha256'][:12]}…)")
    if misclassified or unlisted_serving:
        print("\nFAIL: review the findings above.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
