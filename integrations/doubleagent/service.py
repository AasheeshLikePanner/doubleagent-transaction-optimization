"""Conservative transaction snapshot optimisation for the pinned DoubleAgent GitHub service.

Skip snapshots only for a small source-reviewed subset of REST GET handlers.
All other requests retain stock dispatch and Git reference rollback. The optional
JSON-tree clone preserves stock deepcopy semantics by falling back for other shapes.
"""
from __future__ import annotations

import copy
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
    if method != "GET" or not revision_verified():
        return False
    if (headers or {}).get("x-original-host") not in (None, "api.github.com"):
        return False
    if (query or {}).get("service"):
        return False
    return _allowlisted(method, path)


# Backwards-compatible name used by the benchmark and audit harnesses.
is_read_only = classify_read_only


class SnapshotSkippingStoreMixin:
    """Use stock dispatch for everything except the reviewed GET fast path."""

    def dispatch(self, run, request):
        from doubleagent_sdk import BadRequest, Gap, Reply

        if request.body or not classify_read_only(
            request.method, request.path, request.query, request.headers
        ):
            return super().dispatch(run, request)

        with run.lock:
            if run.closed:
                return Reply(401, {"message": "run credential required"})
            try:
                try:
                    reply = self.service.handle(run, request)
                except (Gap, BadRequest) as exc:
                    return copy.deepcopy(self.service.error(exc, request))
                self.service.ok(run, reply)
                reply = self.service.response(reply, request, run.base_url)
                if not isinstance(reply.data, bytes):
                    json.dumps(reply.data)
                return reply
            except Exception:
                return Reply(500, {"message": "DoubleAgent internal error"})


class FastSnapshotMixin:
    """Optimise the world clone, but always capture refs for snapshotted requests.

    Upstream initialises route/write state inside handle(), AFTER snapshot().
    Reading that state here would classify the previous request. REST operations
    can also move refs, not only Git pushes, so retain stock ref capture.
    """

    def snapshot(self, run):
        if not revision_verified():
            return super().snapshot(run)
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

    service_cls = (type("OptimisedGitHub", (FastSnapshotMixin, GitHub), {})
                   if fast_clone else GitHub)
    store_cls = (type("OptimisedStore", (SnapshotSkippingStoreMixin, Store), {})
                 if skip_reads else Store)
    return service_cls, store_cls
