"""Conservative transaction snapshot optimisation for the pinned DoubleAgent GitHub service.

Skip snapshots only for a small source-reviewed subset of REST GET handlers.
All other requests retain stock dispatch and Git reference rollback. The optional
JSON-tree clone preserves stock deepcopy semantics by falling back for other shapes.
"""
from __future__ import annotations

import copy
from contextvars import ContextVar
import re
from functools import lru_cache
import json
from pathlib import Path

try:  # imported as a package
    from .readonly_routes import READ_ONLY_ROUTES
except ImportError:  # imported as a top-level module (test/bench harnesses add this dir to sys.path)
    from readonly_routes import READ_ONLY_ROUTES


def clone(value):
    """Compatibility helper: preserve deepcopy semantics for arbitrary objects."""
    return clone_world(value)


def clone_world(world):
    """Fast copy only for an unaliased tree of ordinary JSON values and string keys."""
    seen = set()

    class NotJSONTree(Exception):
        pass

    def walk(value):
        kind = type(value)
        if kind is dict or kind is list:
            marker = id(value)
            if marker in seen:
                raise NotJSONTree
            seen.add(marker)
            if kind is dict:
                if any(type(key) is not str for key in value):
                    raise NotJSONTree
                return {key: walk(item) for key, item in value.items()}
            return [walk(item) for item in value]
        if kind in (str, int, float, bool) or value is None:
            return value
        raise NotJSONTree

    try:
        return walk(world)
    except (NotJSONTree, RecursionError):
        return copy.deepcopy(world)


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
    try:
        expected = manifest.get("sourceSha256")
        return bool(expected) and expected == _source_sha256()
    except (AttributeError, OSError, TypeError):
        return False



def _strip_api_prefix(path: str) -> str:
    if path == "/api/v3":
        return "/"
    if path.startswith("/api/v3/"):
        return path[len("/api/v3") :]
    return path


# Narrowed after source review. The broader historical dynamic audit is not proof
# that every possible input to a route leaves rollback state untouched.
_REVIEWED_READS = frozenset({
    ("GET", "/repos/{repo:repo}"),
    ("GET", "/repos/{repo:repo}/issues"),
    ("GET", "/repos/{repo:repo}/issues/{number:int}"),
    ("GET", "/repos/{repo:repo}/labels"),
})


@lru_cache(maxsize=8192)
def _allowlisted(method: str, path: str) -> bool:
    from doubleagent.github.rest.registry import match_route

    candidate = _strip_api_prefix(path)
    if not candidate.startswith("/repos/"):
        return False
    matched = match_route(method, candidate)
    if matched is None:
        return False
    route, _ = matched
    identity = (route.method, route.template)
    return identity in _REVIEWED_READS and identity in READ_ONLY_ROUTES


def classify_read_only(method: str, path: str, query: dict | None = None,
                       headers: dict | None = None) -> bool:
    """Classify only the actual audited REST surface; no POST exception."""
    # Bound retained path bytes as well as cache entries. Long paths use stock rollback.
    if method != "GET" or len(path) > 1024 or not revision_verified():
        return False
    # Upstream selects the Git transport surface before stripping /api/v3.
    if re.match(r"^/[^/]+/[^/]+\.git/", path):
        return False
    if (headers or {}).get("x-original-host") not in (None, "api.github.com"):
        return False
    if (query or {}).get("service"):
        return False
    return _allowlisted(method, path)


# Backwards-compatible name used by the benchmark and audit harnesses.
is_read_only = classify_read_only


# The decision belongs to one dispatch, not the shared service or run object.
_pending_read = ContextVar("doubleagent_pending_read", default=None)
_READ_ONLY = object()


class SnapshotPolicyMixin:
    """Skip only the next snapshot requested by stock dispatch for this run."""

    def snapshot(self, run):
        pending = _pending_read.get()
        if pending is not None and pending[0] is self and pending[1] is run:
            _pending_read.set(None)
            return _READ_ONLY
        return self._full_snapshot(run)

    def _full_snapshot(self, run):
        return super().snapshot(run)

    def restore(self, run, snapshot):
        if snapshot is not _READ_ONLY:
            return super().restore(run, snapshot)


class SnapshotSkippingStoreMixin:
    """Choose a snapshot policy; leave locking and errors to upstream dispatch."""

    def dispatch(self, run, request):
        eligible = (
            isinstance(self.service, SnapshotPolicyMixin)
            and not request.body
            and classify_read_only(request.method, request.path, request.query, request.headers)
        )
        token = _pending_read.set((self.service, run) if eligible else None)
        try:
            return super().dispatch(run, request)
        finally:
            _pending_read.reset(token)


class FastSnapshotMixin(SnapshotPolicyMixin):
    """Clone the world, retaining all stock Git reference capture."""

    def _full_snapshot(self, run):
        if not revision_verified():
            return super()._full_snapshot(run)
        from doubleagent.github import git

        state = run.github
        refs = {name: git.refs(state, name)
                for name, repo in state.repos.items() if "git" in repo}
        return clone_world(state.world), refs


def build_components(*, skip_reads=True, fast_clone=True, selective_refs=False,
                     verify=False):
    """Select independent optimisations; selective ref capture was withdrawn."""
    if selective_refs or verify:
        raise ValueError("unsupported configuration")
    from doubleagent.github.service import GitHub
    from doubleagent_sdk import Store

    policy = FastSnapshotMixin if fast_clone else SnapshotPolicyMixin if skip_reads else None
    service_cls = type("OptimisedGitHub", (policy, GitHub), {}) if policy else GitHub
    store_cls = (type("OptimisedStore", (SnapshotSkippingStoreMixin, Store), {})
                 if skip_reads else Store)
    return service_cls, store_cls
