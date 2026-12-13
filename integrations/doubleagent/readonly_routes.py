"""Historical route-audit candidates for the DoubleAgent GitHub service.

The active fast path is the four-route intersection in service._REVIEWED_READS.
A historical successful sample alone does not authorize snapshot skipping.

GENERATED from `audit_routes.json`, which `audit_routes.py` produces by dispatching each real
handler against a freshly seeded run and comparing `run.world` and the repository's git refs.

Why a route allowlist instead of "GET is read-only"
---------------------------------------------------
HTTP method describes the request; rollback safety is a property of the handler. In this codebase
GET handlers do run `git` subprocesses, and some of those write loose objects
(`merge-tree --write-tree`, `commit-tree`). Those object writes are not rolled back by stock
DoubleAgent either -- stock restores the world and the refs only -- but the allowlist forces the
reasoning to be explicit instead of inferred from the verb.

The failure mode is chosen deliberately: a route absent from this set takes a full transaction
snapshot. A new upstream route therefore loses a little performance until it is audited, and never
silently loses rollback. `audit_routes.py` reports any registered GET route that is not listed here
so the omission is visible; `test_safety.py` asserts it.

Only routes that executed to a 2xx with an unchanged world and unchanged refs are listed.
"""
from __future__ import annotations

# (method, route template) pairs, templates exactly as registered in
# `doubleagent.github.rest.registry.ROUTES`.
READ_ONLY_ROUTES = frozenset(
    {
        ("GET", "/meta"),
        ("GET", "/rate_limit"),
        ("GET", "/repos/{repo:repo}"),
        ("GET", "/repos/{repo:repo}/actions/artifacts"),
        ("GET", "/repos/{repo:repo}/actions/runs"),
        ("GET", "/repos/{repo:repo}/actions/workflows"),
        ("GET", "/repos/{repo:repo}/assignees"),
        ("GET", "/repos/{repo:repo}/branches"),
        ("GET", "/repos/{repo:repo}/branches/{branch:path}"),
        ("GET", "/repos/{repo:repo}/collaborators"),
        ("GET", "/repos/{repo:repo}/commits"),
        ("GET", "/repos/{repo:repo}/commits/{ref:path}"),
        ("GET", "/repos/{repo:repo}/commits/{ref:path}/check-runs"),
        ("GET", "/repos/{repo:repo}/commits/{ref:path}/pulls"),
        ("GET", "/repos/{repo:repo}/commits/{ref:path}/status"),
        ("GET", "/repos/{repo:repo}/commits/{ref:path}/statuses"),
        ("GET", "/repos/{repo:repo}/compare/{base:path}...{head:path}"),
        ("GET", "/repos/{repo:repo}/contents"),
        ("GET", "/repos/{repo:repo}/contents/{file_path:path}"),
        ("GET", "/repos/{repo:repo}/contributors"),
        ("GET", "/repos/{repo:repo}/git/commits/{ref:path}"),
        ("GET", "/repos/{repo:repo}/git/matching-refs/{ref:path}"),
        ("GET", "/repos/{repo:repo}/git/ref/{ref:path}"),
        ("GET", "/repos/{repo:repo}/git/refs/{ref:path}"),
        ("GET", "/repos/{repo:repo}/git/trees/{ref:path}"),
        ("GET", "/repos/{repo:repo}/issues"),
        ("GET", "/repos/{repo:repo}/issues/comments"),
        ("GET", "/repos/{repo:repo}/issues/{number:int}"),
        ("GET", "/repos/{repo:repo}/issues/{number:int}/comments"),
        ("GET", "/repos/{repo:repo}/issues/{number:int}/labels"),
        ("GET", "/repos/{repo:repo}/issues/{number:int}/timeline"),
        ("GET", "/repos/{repo:repo}/labels"),
        ("GET", "/repos/{repo:repo}/labels/{name:path}"),
        ("GET", "/repos/{repo:repo}/milestones"),
        ("GET", "/repos/{repo:repo}/milestones/{number:int}"),
        ("GET", "/repos/{repo:repo}/pulls"),
        ("GET", "/repos/{repo:repo}/pulls/comments"),
        ("GET", "/repos/{repo:repo}/readme"),
        ("GET", "/repos/{repo:repo}/releases"),
        ("GET", "/repos/{repo:repo}/tags"),
        ("GET", "/repos/{repo:repo}/tarball/{ref:path}"),
        ("GET", "/repos/{repo:repo}/topics"),
        ("GET", "/repos/{repo:repo}/zipball/{ref:path}"),
        ("GET", "/search/issues"),
        ("GET", "/user"),
    }
)

# Routes that look like reads but are deliberately not optimised. Empty at the pinned revision;
# any entry here must carry a reason.
KNOWN_MUTATING: dict[tuple[str, str], str] = {}

# Git smart HTTP: upload-pack only advertises and sends objects, so it never moves a ref.
# receive-pack is a push and always takes a snapshot.
READ_ONLY_GIT_SERVICES = frozenset({"git-upload-pack"})

# OPTIONS carries no handler state; HEAD is served by the GET handlers above.
READ_ONLY_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
