"""BranchCheck adapter for DoubleAgent.

This is a thin layer over the real `doubleagent_sdk` + `doubleagent.github` packages. It does not
reimplement the service, the store, authentication, lock ownership or reset semantics: those stay
exactly where DoubleAgent put them.

Why this boundary
-----------------
`doubleagent_sdk.core.Store.dispatch` takes a transaction snapshot before *every* request:

    snapshot = self.service.snapshot(run)
    ...
    except ...: self.service.restore(run, snapshot)

and `doubleagent.github.service.GitHub.snapshot` implements that as:

    refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
    return copy.deepcopy(state.world), refs

`git.refs` shells out to `git for-each-ref`. So every request pays a full deep copy of the world
*plus* one subprocess per git-backed repository — including requests that cannot commit anything.
`Service.snapshot` / `Service.restore` are documented override hooks ("Override hooks for vendor
errors, logical failures or private resources"), which is why this is an adapter and not a fork.

Three independent, separately measurable changes
------------------------------------------------
1. `SnapshotSkippingStoreMixin` — no transaction snapshot for requests whose *route* is verified
   read-only (see `readonly_routes.py` and `SAFETY.md`). Unknown routes always snapshot.
2. `FastSnapshotMixin.snapshot` — a specialised clone instead of `copy.deepcopy` for write
   requests. Falls back to `deepcopy` for anything that is not a plain JSON tree.
3. `FastSnapshotMixin.snapshot` — git refs are captured only for requests that can move a ref
   (`git-receive-pack`). Other writes cannot change refs, so capturing them is pure overhead.

Each can be disabled independently (`build_components`) so the ablation in `bench.py` measures
them one at a time.

What this deliberately does not change
-------------------------------------
Run tokens, per-run locks, run directories, `reset` teardown, seed validation, error mapping,
response rewriting and the JSON serialisation check are all inherited or reproduced exactly from
the stock `dispatch`.
"""

from __future__ import annotations

import copy
from functools import lru_cache
import json
from pathlib import Path

try:  # imported as a package
    from .readonly_routes import KNOWN_MUTATING, READ_ONLY_GIT_SERVICES, READ_ONLY_METHODS, READ_ONLY_ROUTES
except ImportError:  # imported as a top-level module (test/bench harnesses add this dir to sys.path)
    from readonly_routes import KNOWN_MUTATING, READ_ONLY_GIT_SERVICES, READ_ONLY_METHODS, READ_ONLY_ROUTES


def clone(value):
    """Deep copy specialised for the JSON-shaped worlds DoubleAgent stores.

    `copy.deepcopy` pays memo bookkeeping and `__deepcopy__` dispatch per object. Worlds arrive
    from `json.loads`, so they are plain dict/list/str/int/float/bool/None trees, and a direct
    recursive clone is equivalent. Anything else falls back to `deepcopy`, so an unexpected type
    is handled correctly rather than silently mis-cloned.

    Aliasing: `copy.deepcopy` preserves shared references *within* one graph (it keeps a memo of
    objects already copied); a naive recursive clone does not. That difference is only safe while
    no container is shared, so `clone_world` detects sharing and falls back to `deepcopy` when it
    finds any. `clone` alone is therefore only for values already known to be unshared.
    """
    kind = type(value)
    if kind is dict:
        return {key: clone(item) for key, item in value.items()}
    if kind is list:
        return [clone(item) for item in value]
    if kind is str or value is None or kind is int or kind is float or kind is bool:
        return value
    return copy.deepcopy(value)


def clone_world(world):
    """Clone a restore point, falling back to `deepcopy` whenever equivalence is in doubt.

    Equivalence with `copy.deepcopy` is only claimed for a graph of unshared JSON containers. Two
    conditions break that claim, and both are checked rather than assumed:

      * a container appearing twice (shared reference) -> aliasing would be lost;
      * a value outside the JSON scalar set -> `deepcopy` semantics are not reproduced here.

    On either, the whole world is deep-copied, so the restore point is always stock-equivalent.
    Measured cost of the detection is one `id()` set over the containers actually visited.
    """
    seen = set()
    shared = False

    def walk_and_copy(value):
        nonlocal shared
        kind = type(value)
        if kind is dict:
            marker = id(value)
            if marker in seen:
                shared = True
                return None
            seen.add(marker)
            return {key: walk_and_copy(item) for key, item in value.items()}
        if kind is list:
            marker = id(value)
            if marker in seen:
                shared = True
                return None
            seen.add(marker)
            return [walk_and_copy(item) for item in value]
        if kind is str or value is None or kind is int or kind is float or kind is bool:
            return value
        shared = True  # unknown type: defer to deepcopy
        return None

    copied = walk_and_copy(world)
    if shared:
        return copy.deepcopy(world)
    return copied


def _source_sha256() -> str:
    """Fingerprint of the upstream service and SDK source this process actually imported.

    The allowlist is evidence about *specific handler code*. If the installed source differs from
    the revision that was audited, that evidence no longer applies, so classification must fail
    closed. Hashing the files is cheap and is done once per process.
    """
    import hashlib

    import doubleagent.github
    import doubleagent_sdk

    digest = hashlib.sha256()
    for package in (doubleagent.github, doubleagent_sdk):
        root = Path(package.__file__).parent
        for path in sorted(root.rglob("*.py")):
            digest.update(path.relative_to(root).as_posix().encode())
            digest.update(b"\0")
            digest.update(path.read_bytes())
            digest.update(b"\0")
    return digest.hexdigest()


@lru_cache(maxsize=1)
def revision_verified() -> bool:
    """Whether the imported upstream source matches the audited fingerprint.

    A missing manifest means the audit was never run against this checkout, so nothing is verified
    and every request takes a snapshot. That is slower and always correct.
    """
    manifest_path = Path(__file__).with_name("audit_manifest.json")
    if not manifest_path.exists():
        return False
    try:
        manifest = json.loads(manifest_path.read_text())
    except Exception:
        return False
    expected = manifest.get("sourceSha256")
    return bool(expected) and expected == _source_sha256()



def _strip_api_prefix(path: str) -> str:
    if path == "/api/v3":
        return "/"
    if path.startswith("/api/v3/"):
        return path[len("/api/v3") :]
    return path


_ROUTE_TABLE = None


def _routes():
    """The registered REST route table, imported once."""
    global _ROUTE_TABLE
    if _ROUTE_TABLE is None:
        from doubleagent.github.rest.registry import ROUTES

        _ROUTE_TABLE = ROUTES
    return _ROUTE_TABLE


@lru_cache(maxsize=8192)
def _allowlisted(method: str, path: str) -> bool:
    """Route lookup and allowlist test, memoised.

    Without this cache the classification costs a regex scan over the whole route table on every
    request — measured at ~1.9 ms, which would have dwarfed the 12 ms snapshot it removes. Paths
    repeat heavily in evaluation traffic, so the cache is highly effective; it is keyed on the
    exact method and path, so it cannot conflate two different requests.
    """
    route = _match_route(method, _strip_api_prefix(path))
    if route is None:
        return False
    if (route.method, route.template) in KNOWN_MUTATING:
        return False
    return (route.method, route.template) in READ_ONLY_ROUTES


def _match_route(method: str, path: str):
    """The registered REST route for this request, or None."""
    candidate = path.rstrip("/") or "/"
    for route in _routes():
        if route.method != method:
            continue
        if route.pattern.fullmatch(candidate):
            return route
    return None


def classify_read_only(method: str, path: str, query: dict | None = None) -> bool:
    """Whether skipping the transaction snapshot is safe for this request.

    Operation-level, not verb-level: the request is resolved to a registered route and that route
    must appear in the audited `READ_ONLY_ROUTES` set. Anything unrecognised returns False, so a
    new upstream route loses a little performance instead of silently losing rollback.
    """
    query = query or {}

    # Git smart HTTP: upload-pack is a fetch. receive-pack is a push and never appears read-only.
    if method == "POST":
        return (query.get("service") or [""])[0] in READ_ONLY_GIT_SERVICES

    if method not in READ_ONLY_METHODS:
        return False

    # Evidence about handler code only holds for the code that was audited.
    if not revision_verified():
        return False

    return _allowlisted(method, path)


# Backwards-compatible name used by the benchmark and audit harnesses.
is_read_only = classify_read_only


class SnapshotSkippingStoreMixin:
    """`Store.dispatch` with the transaction snapshot made conditional.

    The write path is byte-for-byte the stock sequence: snapshot, handle, map `Gap`/`BadRequest`
    through `service.error`, restore when `ok()` is false, rewrite the response, and verify the
    reply serialises. The only difference is that verified read-only routes skip the snapshot and
    the restore, because there is nothing they can roll back.
    """

    def dispatch(self, run, request):
        from doubleagent_sdk import BadRequest, Gap, Reply

        read_only = classify_read_only(request.method, request.path, request.query)
        with run.lock:
            if run.closed:
                return Reply(401, {"message": "run credential required"})

            if read_only:
                try:
                    try:
                        reply = self.service.handle(run, request)
                    except (Gap, BadRequest) as exc:
                        # Same error mapping as stock, just without a restore to perform.
                        return copy.deepcopy(self.service.error(exc, request))
                    reply = self.service.response(reply, request, run.base_url)
                    if not isinstance(reply.data, bytes):
                        json.dumps(reply.data)
                    return reply
                except Exception:
                    return Reply(500, {"message": "DoubleAgent internal error"})

            snapshot = self.service.snapshot(run)
            try:
                try:
                    reply = self.service.handle(run, request)
                except (Gap, BadRequest) as exc:
                    reply = self.service.error(exc, request)
                    self.service.restore(run, snapshot)
                    return copy.deepcopy(reply)
                if not self.service.ok(run, reply):
                    self.service.restore(run, snapshot)
                reply = self.service.response(reply, request, run.base_url)
                # Detect serialization failures inside the transaction as well.
                if not isinstance(reply.data, bytes):
                    json.dumps(reply.data)
                return reply
            except Exception:
                self.service.restore(run, snapshot)
                return Reply(500, {"message": "DoubleAgent internal error"})


class FastSnapshotMixin:
    """Replaces the world deep copy and the per-request git ref capture.

    `snapshot`/`restore` keep the exact stock shape — a `(world, refs)` pair — so the SDK's
    dispatch logic needs no changes.
    """

    def snapshot(self, run):
        state = run.github
        refs = None
        if self._may_move_refs(state):
            from doubleagent.github import git

            refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
        # clone_world falls back to copy.deepcopy whenever equivalence cannot be established.
        return clone_world(state.world), refs

    def restore(self, run, snapshot) -> None:
        state = run.github
        state.world, refs = snapshot
        if refs:
            from doubleagent.github import git

            git.restore_refs(state, refs)

    @staticmethod
    def _may_move_refs(state) -> bool:
        # Only git-receive-pack (a push) moves a ref. Nothing else needs refs captured.
        route = getattr(state, "route", None) or ""
        return bool(getattr(state, "write", False)) and "receive-pack" in route


class EagerSnapshotMixin:
    """Stock snapshot behaviour, kept for ablation: deep copy plus refs on every write."""

    def snapshot(self, run):
        state = run.github
        refs = {name: self._refs(state, name) for name, repo in state.repos.items() if "git" in repo}
        return copy.deepcopy(state.world), refs

    @staticmethod
    def _refs(state, name):
        from doubleagent.github import git

        return git.refs(state, name)

    def restore(self, run, snapshot) -> None:
        state = run.github
        state.world, refs = snapshot
        if refs:
            from doubleagent.github import git

            git.restore_refs(state, refs)


def build_components(*, skip_reads: bool = True, fast_clone: bool = True, selective_refs: bool = True, verify: bool = False):
    """Returns (Service, Store) classes wired to the real GitHub service.

    The three flags select the individual optimisations so the ablation can measure each one
    alone:
      skip_reads      - no transaction snapshot on verified read-only routes
      fast_clone      - specialised world clone instead of copy.deepcopy on writes
      selective_refs  - capture git refs only when the request can move one
    """
    from doubleagent.github.service import GitHub
    from doubleagent.github.rest.registry import ROUTES  # noqa: F401  (ensures routes are registered)
    from doubleagent_sdk import Store as SDKStore

    capture_refs_on_all_writes = not selective_refs
    use_deepcopy = not fast_clone

    class Configured(FastSnapshotMixin, GitHub):
        if capture_refs_on_all_writes:
            @staticmethod
            def _may_move_refs(state):
                return bool(getattr(state, "write", False))

        if use_deepcopy:
            def snapshot(self, run):
                state = run.github
                refs = None
                if self._may_move_refs(state):
                    from doubleagent.github import git
                    refs = {name: git.refs(state, name) for name, repo in state.repos.items() if "git" in repo}
                return copy.deepcopy(state.world), refs

    service_cls = type("BranchCheckGitHub", (Configured,), {})
    if verify:
        service_cls = _VerifyingService(service_cls)

    store_bases = (SnapshotSkippingStoreMixin, SDKStore) if skip_reads else (SDKStore,)
    store_cls = type("BranchCheckStore", store_bases, {})
    return service_cls, store_cls


class _VerifyingService:
    """Wraps a service so every snapshot is cross-checked against stock `copy.deepcopy`.

    Test-only. Raises if the adapter's restore point differs in value from the stock one.
    """

    def __init__(self, inner_cls):
        self.inner = inner_cls()
        self.inner_cls = inner_cls
        self.checked = 0

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def snapshot(self, run):
        eager = copy.deepcopy(run.github.world)
        taken = self.inner.snapshot(run)
        if clone_world(taken[0]) != eager:
            raise AssertionError("adapter snapshot does not match copy.deepcopy(world)")
        self.checked += 1
        return taken

    def restore(self, run, snapshot):
        self.inner.restore(run, snapshot)
